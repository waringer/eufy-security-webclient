/**
 * Video Transcoding Module
 * 
 * Handles real-time video transcoding from Eufy devices:
 * - H.264/H.265 to H.264 conversion via FFmpeg
 * - fMP4 container for HTTP streaming
 * - Init segment management for fragmented MP4
 * - Keyframe detection and snapshot extraction
 * - Low-latency streaming optimization
 */

const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const fs = require('fs');
const readline = require('readline');
const path = require('path');
const eventEmitter = require('events');

const utils = require('./utils');
const ffmpegReport = require('./ffmpeg-report');

const ev = new eventEmitter();

// Transcoding state
let CONFIG = utils.loadConfig();
let ffmpegProcess = null;              // FFmpeg process instance
let inputStream = null;                // Video input stream (H.264/H.265)
let aacInputStream = null;             // Audio input stream (AAC)
let outputStream = null;               // fMP4 output stream
let isTranscoding = false;             // Transcoding active flag
let videoMetadata = null;              // Video codec, resolution, FPS
let audioMetadata = null;              // Audio codec info
let currentDevice = 'unknown';         // Currently streaming device serial

// fMP4 segment management
let initSegment = null;                // fMP4 init segment (ftyp + moov)
let isCapturingInit = true;            // Flag for init segment capture
let lastKeyframeSegment = null;        // Latest keyframe segment (moof + mdat)

// Snapshot management
let lastSnapshotBuffer = null;         // In-memory snapshot buffer
let segmentCounter = 0;                // Segment counter for keyframe detection
let segmentSizes = [];                 // Track segment sizes for adaptive threshold
let largestSegmentSize = 0;            // Largest segment size seen
let segmentIsKeyframe = null;          // Keyframe flag of the current moof (null = unknown)

const VIDEO_TRACK_ID = 1;              // Video is mapped first in the ffmpeg arguments
const SAMPLE_IS_NON_SYNC = 0x00010000; // sample_is_non_sync_sample bit of the ISO BMFF sample flags

function initTranscode() {
    CONFIG = utils.loadConfig();
    utils.log('🎬 Transcode module initialized', 'info');
}

/**
 * Handle Video Data
 * Receives H.264/H.265 video data from Eufy device and forwards to FFmpeg
 * Stores metadata on first frame and starts transcoding if needed
 * @param {Buffer} buffer - Video data buffer
 * @param {Object} metadata - Video metadata (codec, resolution, FPS)
 */
function handleVideoData(buffer, metadata) {
    utils.log(`📹 Video chunk received - Size: ${buffer.length} bytes`, 'trace');

    // Store metadata on first frame received
    if (!videoMetadata && metadata) {
        videoMetadata = metadata;
        utils.log(`📹 Video: ${metadata.videoCodec} ${metadata.videoWidth}x${metadata.videoHeight} @ ${metadata.videoFPS}fps`, 'info');
    } else if (metadata && (videoMetadata.videoWidth !== metadata.videoWidth || videoMetadata.videoHeight !== metadata.videoHeight)) {
        // Resolution changed mid-stream!
        utils.log(`🔄 Video resolution changed: ${videoMetadata.videoWidth}x${videoMetadata.videoHeight} => ${metadata.videoWidth}x${metadata.videoHeight}`, 'warn');
        videoMetadata = metadata;
    }

    // Initialize transcoding on first video data
    if (!isTranscoding) {
        startTranscoding();
    }

    // Forward H.264/H.265 data to FFmpeg input stream
    if (inputStream && buffer) {
        try {
            inputStream.write(buffer);
        } catch (e) {
            utils.log(`Video stream write error: ${e}`, 'error');
        }
    }
}

/**
 * Handle Audio Data
 * Receives AAC audio data from Eufy device and forwards to FFmpeg
 * Stores metadata on first audio frame and starts transcoding if needed
 * @param {Buffer} buffer - Audio data buffer
 * @param {Object} metadata - Audio metadata (codec)
 */
function handleAudioData(buffer, metadata) {
    utils.log(`🎵 Audio chunk received - Size: ${buffer.length} bytes`, 'trace');

    // Store metadata on first audio frame received
    if (!audioMetadata && metadata) {
        audioMetadata = metadata;
        utils.log(`🔊 Audio: ${metadata.audioCodec}`, 'info');
    }

    // Initialize transcoding on first audio data
    if (!isTranscoding) {
        startTranscoding();
    }

    // Forward AAC data to FFmpeg audio input stream
    if (aacInputStream && buffer) {
        try {
            aacInputStream.write(buffer);
        } catch (e) {
            utils.log(`Audio stream write error: ${e}`, 'error');
        }
    }
}

/**
 * Start Transcoding
 * Initializes FFmpeg process with optimized settings for low-latency streaming
 * Sets up input/output streams and MP4 box parsing for fMP4 segments
 */
function startTranscoding() {
    // Prevent duplicate transcoding processes
    if (isTranscoding) return;

    // Require video metadata before starting
    if (!videoMetadata || !videoMetadata.videoCodec) {
        utils.log('❌ Cannot start transcoding - missing video metadata', 'warn');
        return;
    }

    utils.log('🎬 Starting ffmpeg transcoding...', 'debug');
    isTranscoding = true;

    // Reset segment tracking for new transcoding session
    initSegment = null;
    isCapturingInit = true;
    lastKeyframeSegment = null;
    lastSnapshotBuffer = null;   // may still hold a picture of the previous camera
    segmentCounter = 0;
    segmentSizes = [];
    largestSegmentSize = 0;

    // Create pass-through streams for FFmpeg
    inputStream = new PassThrough();        // Video input
    aacInputStream = new PassThrough();     // Audio input
    outputStream = new PassThrough();       // fMP4 output

    const useVaapi = CONFIG.HWACCEL === 'vaapi';
    const gopSize = CONFIG.FFMPEG_SHORT_KEYFRAMES ? '15' : '30';
    utils.log(`🎬 Encoder: ${useVaapi ? 'h264_vaapi' : 'libx264'}`, 'info');

    // VAAPI: decode, scale and encode on the GPU (frames stay in GPU memory)
    const [scaleWidth, scaleHeight] = (CONFIG.VIDEO_SCALE || '').split(':');
    const vaapiInputArgs = [
        '-hwaccel', 'vaapi',
        '-hwaccel_device', CONFIG.HWACCEL_DEVICE,
        '-hwaccel_output_format', 'vaapi',
    ];
    const vaapiVideoArgs = [
        '-c:v', 'h264_vaapi',              // H.264 hardware encoder
        '-vf', scaleWidth ? `scale_vaapi=w=${scaleWidth}:h=${scaleHeight || -2}` : 'scale_vaapi=format=nv12',
        '-noautoscale',                    // No software scaler after a resolution change (cannot take GPU frames)
        '-rc_mode', 'CQP',                 // Constant quantizer (closest to CRF)
        '-qp', CONFIG.TRANSCODING_CRF,
        '-bf', '0',                        // No B-frames for low latency
        '-profile:v', 'main',              // H.264 profile
        '-g', gopSize,                     // GOP size (keyframe interval)
        '-keyint_min', gopSize,
    ];

    // Software: libx264, optimized for low CPU usage and latency
    const x264VideoArgs = [
        '-c:v', 'libx264',                 // H.264 encoder
        ...(CONFIG.VIDEO_SCALE ? ['-vf', `scale=${CONFIG.VIDEO_SCALE}`] : []),  // Optional scaling
        '-preset', CONFIG.TRANSCODING_PRESET,  // Encoding speed preset
        '-tune', 'zerolatency',            // Zero-latency tuning
        '-crf', CONFIG.TRANSCODING_CRF,    // Constant Rate Factor (quality)
        '-profile:v', 'main',              // H.264 profile
        '-level', '3.1',                   // H.264 level
        '-g', gopSize,                     // GOP size (keyframe interval)
        '-keyint_min', gopSize,
        '-sc_threshold', '0',              // Disable scene change detection
        '-pix_fmt', 'yuv420p',             // Pixel format for compatibility
        '-x264-params', 'force-cfr=1',     // Constant frame rate
        '-threads', CONFIG.FFMPEG_THREADS, // Encoding threads
    ];

    // Server log level trace: ffmpeg writes debug output, which goes to the size limited report file
    const consoleLevel = CONFIG.FFMPEG_LOG_LEVEL || 'warning';
    const report = utils.logLevel >= 4 ? ffmpegReport.createReport(consoleLevel) : null;

    /**
     * FFmpeg Arguments
     * Configured for low-latency live streaming with fMP4 output
     */
    const ffmpegArgs = [
        // Logging level from the configuration, or the more detailed one of the report
        '-loglevel', report ? report.loglevel : consoleLevel,

        // Video input configuration (pipe:0 = stdin)
        ...(useVaapi ? vaapiInputArgs : []),
        '-f', (videoMetadata.videoCodec === 'H264' ? 'h264' : 'hevc'),  // Input format
        // No 'nobuffer' here: it drops the packets read while probing, i.e. the leading IDR (HEVC "Could not find ref" errors)
        '-fflags', 'discardcorrupt',       // Drop corrupt packets
        '-flags', 'low_delay',             // Minimize buffering
        '-probesize', '32',                // Minimal probing for faster startup
        '-analyzeduration', '0',           // No analysis delay
        // No -thread_queue_size: current ffmpeg only knows it as muxer option and exits with 234 on inputs
        '-i', 'pipe:0',                    // Read from stdin

        // Audio input configuration (pipe:3 = file descriptor 3)
        '-f', 'aac',                       // AAC audio format (ADTS)
        '-fflags', 'nobuffer',             // Low latency
        '-probesize', '32',                // Minimal probing: every ADTS header states the format,
        '-analyzeduration', '0',           // otherwise ffmpeg waits ~3s before it starts the output
        '-i', 'pipe:3',                    // Read from fd 3

        // Map both inputs to output
        '-map', '0:v',                     // Video from first input
        '-map', '1:a',                     // Audio from second input

        // Video encoding settings - optimized for low-latency streaming
        ...(useVaapi ? vaapiVideoArgs : x264VideoArgs),

        // Audio encoding settings
        '-c:a', 'aac',                     // AAC audio codec
        '-ac', '1',                        // Mono audio

        // fMP4 container configuration for live streaming
        '-f', 'mp4',                       // MP4 container
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof+faststart',  // Fragmented MP4
        '-frag_duration', CONFIG.FFMPEG_SHORT_KEYFRAMES ? '500000' : '1000000',  // Fragment duration
        // No -min_frag_duration: with jittering input timestamps it suppresses the cut at a keyframe right after a
        // duration cut, so keyframes end up inside fragments (no keyframe fragments for MSE and snapshots)
        '-muxdelay', '0',                  // No mux delay
        '-muxpreload', '0',                // No preload

        'pipe:1'                           // Output to stdout
    ];

    if (report) report.start(ffmpegArgs);

    // Spawn FFmpeg process with 4 file descriptors
    // stdio[0] = stdin (video), stdio[1] = stdout (output), stdio[2] = stderr, stdio[3] = audio
    ffmpegProcess = spawn('ffmpeg', ffmpegArgs, {
        stdio: ['pipe', 'pipe', 'pipe', 'pipe']
    });

    // Session-local references: handlers of a stopped/replaced ffmpeg process must not touch the current session
    const proc = ffmpegProcess;
    const out = outputStream;

    // Connect video stream to stdin (pipe:0)
    inputStream.pipe(ffmpegProcess.stdio[0]);

    // Connect audio stream to file descriptor 3 (pipe:3)
    aacInputStream.pipe(ffmpegProcess.stdio[3]);

    /**
     * MP4 Box Parsing
     * Parse stdout to extract fMP4 boxes (ftyp, moov, moof, mdat)
     * Handles init segment capture and keyframe detection
     */
    let chunkBuffer = Buffer.alloc(0);

    ffmpegProcess.stdout.on('data', (chunk) => {
        // Chunks may still arrive after stopTranscoding() killed the process
        if (ffmpegProcess !== proc || out.writableEnded) return;

        utils.log(`📦 ffmpeg output chunk received - Size: ${chunk.length} bytes`, 'trace');

        // Accumulate incoming data
        chunkBuffer = Buffer.concat([chunkBuffer, chunk]);

        // Process all complete MP4 boxes in buffer
        while (chunkBuffer.length >= 8) {  // Minimum box header size
            const boxSize = chunkBuffer.readUInt32BE(0);     // Read box size (4 bytes)
            const boxType = chunkBuffer.slice(4, 8).toString('ascii');  // Read box type (4 bytes)

            // Wait for more data if box is incomplete
            if (chunkBuffer.length < boxSize) {
                break;
            }

            // Extract complete box and update buffer
            const box = chunkBuffer.slice(0, boxSize);
            chunkBuffer = chunkBuffer.slice(boxSize);

            /**
             * Init Segment Capture
             * Capture ftyp and moov boxes to build init segment
             * Init segment is required before streaming any media data
             */
            if (isCapturingInit) {
                if (boxType === 'ftyp') {
                    initSegment = box; // Start with ftyp
                    utils.log(`📦 Captured ftyp box: ${boxSize} bytes`, 'debug');
                } else if (boxType === 'moov' && initSegment) {
                    initSegment = Buffer.concat([initSegment, box]); // Add moov
                    isCapturingInit = false;
                    utils.log(`✅ Init segment complete: ${initSegment.length} bytes (ftyp + moov)`, 'info');

                    // Send to all clients waiting for init
                    utils.getActiveStreamClients().forEach(client => {
                        if (client.active && !client.hasReceivedInit && !client.response.writableEnded) {
                            try {
                                client.response.write(initSegment);
                                client.hasReceivedInit = true;
                                utils.log(`📤 Sent init to client`, 'debug');
                            } catch (e) {
                                utils.log(`Init segment send error: ${e}`, 'error');
                                client.active = false;
                            }
                        }
                    });
                }
            } else {
                /**
                 * Media Segment Processing
                 * After init segment: process moof/mdat boxes for keyframe detection
                 * Forward all boxes to output stream for live playback
                 */

                // Capture keyframe segments for snapshot generation
                captureSnapshot(boxType, box);

                // Forward media data to all active streaming clients
                out.write(box);
            }
        }
    });

    /**
     * FFmpeg Error Output Handler
     * Logs FFmpeg stderr (limited by FFMPEG_LOG_LEVEL); progress lines only at debug level
     */
    const logLine = (line) => {
        let text = line.trim();
        if (text && report) text = report.line(text);
        if (!text) return;
        const isProgress = text.includes('frame=') || text.includes('speed=');
        utils.log(`ffmpeg: ${text}`, isProgress ? 'debug' : 'info');
    };
    let partialLine = '';   // a chunk can end within a line
    ffmpegProcess.stderr.setEncoding('utf8');
    ffmpegProcess.stderr.on('data', (data) => {
        const lines = (partialLine + data).split(/[\r\n]+/);
        partialLine = lines.pop();
        lines.forEach(logLine);
    });
    ffmpegProcess.stderr.on('end', () => logLine(partialLine));

    /**
     * FFmpeg Error Handler
     * Logs errors and stops transcoding on failure
     */
    ffmpegProcess.on('error', (err) => {
        utils.log(`❌ ffmpeg error: ${err}`, 'error');
        if (ffmpegProcess !== proc) return;
        currentDevice = 'unknown';
        stopTranscoding();
    });

    /**
     * FFmpeg Exit Handler
     * Saves final snapshot to disk when stream ends
     * Cleans up transcoding state
     */
    ffmpegProcess.on('close', (code) => {
        utils.log(`ℹ️ ffmpeg exited with code ${code}`, 'info');

        // A newer transcoding session is already running - leave its state alone
        if (ffmpegProcess && ffmpegProcess !== proc) return;

        // Save final snapshot before cleanup
        if (lastSnapshotBuffer && currentDevice && currentDevice !== 'unknown') {
            saveSnapshotToDisk();
        } else {
            utils.log(`⚠️ No snapshot saved - ${lastSnapshotBuffer ? 'no device' : 'no keyframe segment captured'}`, 'warn');
        }

        // Reset state
        currentDevice = 'unknown';
        lastSnapshotBuffer = null;
        stopTranscoding();
    });

    utils.log('✅ ffmpeg ready', 'info');
}

/**
 * Stop Transcoding
 * Gracefully stops FFmpeg process and cleans up all resources
 * Closes active client connections and resets state
 */
function stopTranscoding() {
    if (!isTranscoding) return;

    utils.log('ℹ️ Stopping transcoding...', 'debug');

    // Close all active HTTP streaming clients
    utils.getActiveStreamClients().forEach(client => {
        if (client.active && !client.response.writableEnded) {
            try {
                client.response.end();
            } catch (e) {
                // Ignore errors during cleanup
            }
        }
    });
    utils.clearActiveStreamClients();

    // Terminate FFmpeg process
    if (ffmpegProcess) {
        ffmpegProcess.kill('SIGKILL');
        ffmpegProcess = null;
    }

    // Close and cleanup all streams
    if (inputStream) {
        inputStream.end();
        inputStream = null;
    }

    if (aacInputStream) {
        aacInputStream.end();
        aacInputStream = null;
    }

    if (outputStream) {
        outputStream.end();
        outputStream = null;
    }

    // Reset state variables
    isTranscoding = false;
    videoMetadata = null;
    audioMetadata = null;
    initSegment = null;
    lastKeyframeSegment = null;
}

/**
 * Capture Snapshot
 * Detects keyframe segments (moof + mdat pairs) using adaptive size thresholding
 * Stores complete keyframe segments for snapshot extraction
 * @param {string} boxType - MP4 box type ('moof' or 'mdat')
 * @param {Buffer} box - MP4 box data
 */
function captureSnapshot(boxType, box) {
    if (boxType === 'moof') {
        // Start collecting new segment (moof header)
        lastKeyframeSegment = box;
        segmentIsKeyframe = isKeyframeMoof(box);
        segmentCounter++;
    } else if (boxType === 'mdat' && lastKeyframeSegment) {
        // Complete segment by adding mdat (media data)
        lastKeyframeSegment = Buffer.concat([lastKeyframeSegment, box]);
        const segmentSize = lastKeyframeSegment.length;

        // Track segment sizes for adaptive keyframe detection
        segmentSizes.push(segmentSize);
        if (segmentSizes.length > 20) segmentSizes.shift();  // Keep sliding window of last 20

        // Update largest segment size seen
        if (segmentSize > largestSegmentSize) {
            largestSegmentSize = segmentSize;
        }

        /**
         * Adaptive Keyframe Detection
         * Keyframes contain I-frames and are significantly larger than P/B-frames
         * Initial phase: Use fixed 300KB threshold
         * After calibration: Use 70% of largest segment as threshold
         */
        let isLikelyKeyframe = false;
        if (segmentIsKeyframe !== null) {
            // Sample flags from the moof are authoritative
            isLikelyKeyframe = segmentIsKeyframe;
        } else if (segmentSizes.length < 5) {
            // Initial phase: simple threshold (300KB minimum)
            isLikelyKeyframe = segmentSize > 300000;
        } else {
            // Adaptive phase: keyframe is 70%+ of largest segment
            const threshold = largestSegmentSize * 0.7;
            isLikelyKeyframe = segmentSize >= threshold;
        }

        const detection = segmentIsKeyframe !== null ? 'sample flags'
            : `threshold: ${segmentSizes.length < 5 ? '300KB' : Math.round(largestSegmentSize * 0.7 / 1024) + 'KB'}`;

        if (isLikelyKeyframe) {
            utils.log(`🔑 Keyframe segment #${segmentCounter}: ${segmentSize} bytes (${detection})`, 'debug');

            // Store keyframe segment with init segment for complete playable snapshot
            lastSnapshotBuffer = Buffer.concat([initSegment, lastKeyframeSegment]);
        } else {
            utils.log(`⏭️ Skipping non-keyframe segment #${segmentCounter}: ${segmentSize} bytes (${detection})`, 'debug');
        }
    }
}

/**
 * Is Keyframe Moof
 * Reads the sample flags of the first video sample in a moof box (ISO BMFF tfhd/trun)
 * @param {Buffer} moof - Complete moof box
 * @returns {boolean|null} true if the fragment starts with a sync sample, null if undeterminable
 */
function isKeyframeMoof(moof) {
    try {
        let offset = 8;
        while (offset + 8 <= moof.length) {
            const size = moof.readUInt32BE(offset);
            if (size < 8 || offset + size > moof.length) break;
            if (moof.toString('ascii', offset + 4, offset + 8) === 'traf') {
                const result = parseVideoTraf(moof, offset + 8, offset + size);
                if (result !== undefined) return result;
            }
            offset += size;
        }
    } catch (e) {
        utils.log(`⚠️ moof parse error: ${e}`, 'debug');
    }
    return null;
}

/**
 * Parse Video Traf
 * @returns {boolean|null|undefined} keyframe flag, null if undeterminable, undefined if not the video track
 */
function parseVideoTraf(buf, start, end) {
    let defaultFlags = null;
    let offset = start;
    while (offset + 8 <= end) {
        const size = buf.readUInt32BE(offset);
        if (size < 8 || offset + size > end) break;
        const type = buf.toString('ascii', offset + 4, offset + 8);
        const flags = buf.readUInt32BE(offset + 8) & 0xffffff;
        let pos = offset + 12;

        if (type === 'tfhd') {
            if (buf.readUInt32BE(pos) !== VIDEO_TRACK_ID) return undefined;
            pos += 4;
            if (flags & 0x01) pos += 8;    // base_data_offset
            if (flags & 0x02) pos += 4;    // sample_description_index
            if (flags & 0x08) pos += 4;    // default_sample_duration
            if (flags & 0x10) pos += 4;    // default_sample_size
            if (flags & 0x20) defaultFlags = buf.readUInt32BE(pos);
        } else if (type === 'trun') {
            const sampleCount = buf.readUInt32BE(pos);
            pos += 4;
            if (flags & 0x01) pos += 4;    // data_offset
            let sampleFlags = defaultFlags;
            if (flags & 0x04) {
                sampleFlags = buf.readUInt32BE(pos);   // first_sample_flags
            } else if ((flags & 0x400) && sampleCount > 0) {
                if (flags & 0x100) pos += 4;           // sample_duration
                if (flags & 0x200) pos += 4;           // sample_size
                sampleFlags = buf.readUInt32BE(pos);   // sample_flags of first sample
            }
            return sampleFlags === null ? null : !(sampleFlags & SAMPLE_IS_NON_SYNC);
        }
        offset += size;
    }
    return null;
}

/**
 * Save Snapshot to Disk
 * Extracts first frame from fMP4 buffer and saves as JPEG
 * Uses FFmpeg to decode video and extract single frame
 * Emits 'snapshotSaved' event on success
 */
function saveSnapshotToDisk() {
    // Validate prerequisites
    if (!lastSnapshotBuffer || !currentDevice || currentDevice === 'unknown') {
        utils.log('⚠️ Cannot save snapshot - no buffer or device name', 'warn');
        return;
    }

    const snapshotPath = path.join(utils.snapshotDir, `${currentDevice}.jpg`);

    // Ensure snapshots directory exists
    if (!fs.existsSync(utils.snapshotDir)) {
        fs.mkdirSync(utils.snapshotDir, { recursive: true });
    }

    try {
        // Store device SN for async callback
        const deviceSN = currentDevice;

        /**
         * FFmpeg Snapshot Extraction
         * Decodes fMP4 buffer and extracts first frame as high-quality JPEG
         */
        const ffmpeg = spawn('ffmpeg', [
            '-y',                           // Overwrite output file
            '-f', 'mp4',                    // Input format
            '-i', 'pipe:0',                 // Read from stdin
            '-vframes', '1',                // Extract only first frame
            '-update', '1',                 // Single image file, not an image sequence
            '-pix_fmt', 'yuvj420p',         // Full-range YUV for JPEG
            '-q:v', '2',                    // High quality JPEG (2-5 is best)
            snapshotPath
        ]);

        // Write fMP4 buffer to FFmpeg stdin
        ffmpeg.stdin.write(lastSnapshotBuffer, (err) => {
            if (err) {
                utils.log(`⚠️ Error writing to FFmpeg stdin: ${err}`, 'warn');
            }
            ffmpeg.stdin.end();
        });

        // Log FFmpeg output for debugging
        ffmpeg.stderr.on('data', (data) => {
            utils.log(`FFmpeg snapshot: ${data.toString().trim()}`, 'debug');
        });

        // Handle successful snapshot extraction
        ffmpeg.on('close', (code) => {
            if (code === 0) {
                utils.log(`✅ Snapshot saved to disk: ${snapshotPath}`, 'debug');
                // Update snapshot timestamp and emit event
                utils.saveSnapshotDatetime(deviceSN);
                ev.emit('snapshotSaved', deviceSN);
            } else {
                utils.log(`❌ Snapshot save failed with code ${code}`, 'error');
            }
        });

        // Handle FFmpeg errors
        ffmpeg.on('error', (err) => {
            utils.log(`❌ Snapshot save error: ${err}`, 'error');
        });
    } catch (err) {
        utils.log(`❌ Snapshot write error: ${err}`, 'error');
    }
}

/**
 * Module Exports
 * Exposes transcoding functions, getters, and event emitter
 */
/**
 * Pack the elementary streams of a downloaded station recording into an MP4 file, video and audio unchanged
 * @param {Object} opts
 * @param {string} opts.videoFile - Annex-B video file
 * @param {string} [opts.codec] - 'h264' | 'h265' (default h264)
 * @param {string} [opts.audioFile] - ADTS AAC file, omitted when the recording has no audio
 * @param {number} [opts.fps] - Frame rate from the camera's stamps
 * @param {string} opts.outFile - MP4 file to write
 * @returns {Promise<void>} Resolves when ffmpeg exited with 0
 */
function packRecording({ videoFile, codec, audioFile, fps, outFile }) {
    const hevc = codec === 'h265';
    const rate = fps > 0 && fps <= 120 ? String(Math.round(fps * 100) / 100) : '15';
    return runRecordingFfmpeg([
        '-r', rate,                        // the rate must come before -i, ffmpeg ignores -framerate here
        '-f', hevc ? 'hevc' : 'h264',
        '-i', videoFile,
        ...(audioFile ? ['-f', 'aac', '-i', audioFile] : []),
        '-map', '0:v',
        ...(audioFile ? ['-map', '1:a?'] : []),
        '-c', 'copy',
        ...(hevc ? ['-tag:v', 'hev1'] : []),   // the SDK reports decode errors with hvc1
        ...(audioFile ? ['-bsf:a', 'aac_adtstoasc'] : []),
    ], outFile);
}

/**
 * Convert a packed H.265 recording to H.264, because browsers play HEVC in MP4 only partly. The audio is copied.
 * Size and quality are RECORDING_SCALE and RECORDING_CRF.
 * With RECORDING_HWACCEL = vaapi the GPU converts the video; if that fails (no GPU, unsupported
 * profile or size) libx264 does it.
 * @param {Object} opts
 * @param {string} opts.inFile - MP4 file of packRecording()
 * @param {string} opts.outFile - MP4 file to write
 * @param {number} [opts.durationMs] - Length of the recording, needed for onProgress
 * @param {Function} [opts.onProgress] - Called with the percentage done
 * @returns {Promise<string>} Encoder that was used: 'h264_vaapi' or 'libx264'
 */
async function convertRecording({ inFile, outFile, durationMs, onProgress }) {
    const progress = onProgress && durationMs > 0 ? (timeMs) => onProgress(timeMs * 100 / durationMs) : undefined;
    const [width, height = '-2'] = CONFIG.RECORDING_SCALE.split(':');   // empty = original size
    const streams = ['-i', inFile, '-map', '0:v', '-map', '0:a?', '-c:a', 'copy'];

    if (CONFIG.RECORDING_HWACCEL === 'vaapi') {
        try {
            // Decode, convert and encode on the GPU, as for the live stream
            await runRecordingFfmpeg([
                '-hwaccel', 'vaapi', '-hwaccel_device', CONFIG.HWACCEL_DEVICE, '-hwaccel_output_format', 'vaapi',
                ...streams,
                '-c:v', 'h264_vaapi', '-vf', `scale_vaapi=${width ? `w=${width}:h=${height}:` : ''}format=nv12`, '-noautoscale',
                '-rc_mode', 'CQP', '-qp', CONFIG.RECORDING_CRF, '-bf', '0', '-profile:v', 'main'
            ], outFile, progress);
            return 'h264_vaapi';
        } catch (error) {
            utils.log(`⚠️ VAAPI could not convert the recording, using libx264: ${error.message}`, 'warn');
        }
    }
    await runRecordingFfmpeg([
        ...streams,
        ...(width ? ['-vf', `scale=${width}:${height}`] : []),
        '-c:v', 'libx264', '-preset', CONFIG.RECORDING_PRESET, '-crf', CONFIG.RECORDING_CRF, '-pix_fmt', 'yuv420p',
        '-threads', String(CONFIG.FFMPEG_THREADS || 0)
    ], outFile, progress);
    return 'libx264';
}

/**
 * Run ffmpeg to write the MP4 file of a recording
 * @param {string[]} args - Input and codec arguments
 * @param {string} outFile - MP4 file to write
 * @param {Function} [onTime] - Called with the position in the recording (ms) while it is written
 * @returns {Promise<void>} Rejects with the output of ffmpeg if it fails
 */
function runRecordingFfmpeg(args, outFile, onTime) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', [
            '-loglevel', 'error',
            ...(onTime ? ['-nostats', '-progress', 'pipe:1'] : []),
            '-y',
            ...args,
            '-movflags', '+faststart',
            '-f', 'mp4',
            outFile
        ], { stdio: ['ignore', onTime ? 'pipe' : 'ignore', 'pipe'] });
        if (onTime) {
            // Lines "key=value"; the time is "N/A" until the first frame is written
            readline.createInterface({ input: proc.stdout }).on('line', (line) => {
                const match = /^out_time_us=(\d+)$/.exec(line.trim());
                if (match) onTime(Number(match[1]) / 1000);
            });
        }
        let stderr = '';
        proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) return resolve();
            reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim()}`));
        });
    });
}

/**
 * Take over the options for recordings of a changed configuration. They apply to the next recording,
 * a running live stream is not restarted.
 * @param {Object} config - Configuration with the RECORDING_* options
 */
function applyRecordingConfig(config) {
    for (const key of ['RECORDING_HWACCEL', 'RECORDING_PRESET', 'RECORDING_SCALE', 'RECORDING_CRF']) CONFIG[key] = config[key];
}

module.exports = {
    // Core functions
    initTranscode,
    packRecording,
    convertRecording,
    applyRecordingConfig,
    startTranscoding,
    stopTranscoding,
    handleVideoData,
    handleAudioData,

    // Event emitter for snapshot notifications
    event: ev,

    // Read-only property getters
    get videoMetadata() { return videoMetadata; },
    get audioMetadata() { return audioMetadata; },
    get getOutputStream() { return outputStream; },
    get getInitSegment() { return isCapturingInit ? null : initSegment; },
    get videoScale() { return CONFIG.VIDEO_SCALE; },
    get isTranscoding() { return isTranscoding; },
    get hasInitSegment() { return !isCapturingInit && initSegment !== null; },
    get hasKeyframeSegment() { return lastKeyframeSegment !== null; },

    // Writable property setter
    set currentDevice(name) { currentDevice = name; },
};