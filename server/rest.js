/**
 * REST API Server Module
 * 
 * Provides HTTP endpoints for:
 * - Live video streaming via fMP4 format
 * - Configuration management (GET/POST)
 * - Health status monitoring
 * - Static file serving for web UI
 * - WebSocket API integration
 */

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const path = require('path');

const utils = require('./utils');
const eufy = require('./eufy-client');
const transcode = require('./transcode');
const cache = require('./cache');
const diskUsage = require('./disk-usage');
const wsApi = require('./ws-api');
const access = require('./access');

// Directory for static files (HTML, CSS, JS)
const STATIC_DIR = process.env.STATIC_DIR || path.join(require.main.path, 'public');

const app = express();
const PORT = 3001;
const STREAM_START_TIMEOUT_MS = 30000;   // longer than the SDK's own live start deadline (25 s), which reports the reason

const MAX_STREAM_BACKLOG_BYTES = 16 * 1024 * 1024;   // unsent video per client; a client that is further behind is dropped

// Currently active streaming device (only one device can stream at a time)
let currentDevice = null;

const STREAM_STOP_DELAY_MS = 5000;      // time for a quick reconnect after the last viewer has left
const DEVICE_RELEASE_DELAY_MS = 2000;   // additional time until another device can be streamed
let streamStopTimer = null;
let deviceReleaseTimer = null;
let streamLimitTimer = null;            // LIVE_MAX_MINUTES, shared by all viewers of the stream

/**
 * Keep the stream and its device: somebody is watching (again)
 */
function cancelStreamStop() {
    clearTimeout(streamStopTimer);
    clearTimeout(deviceReleaseTimer);
}

/**
 * Stop the stream and release the device a little later, unless a new viewer comes first
 * @param {string} serialNumber - Device that has lost its last viewer
 */
function scheduleStreamStop(serialNumber) {
    cancelStreamStop();
    streamStopTimer = setTimeout(() => {
        stopStreaming(serialNumber);
        deviceReleaseTimer = setTimeout(() => {
            utils.log(`📹 Device released: ${currentDevice}`, 'info');
            currentDevice = null;
        }, DEVICE_RELEASE_DELAY_MS);
    }, STREAM_STOP_DELAY_MS);
}

function stopStreaming(serialNumber) {
    clearTimeout(streamLimitTimer);
    streamLimitTimer = null;
    eufy.stopStreamForDevice(serialNumber);
    transcode.stopTranscoding();
}

/**
 * Start the time limit of a stream. Further viewers and quick reconnects do not extend it.
 * @param {string} serialNumber - Streaming device
 */
function startStreamLimit(serialNumber) {
    if (streamLimitTimer) return;
    const minutes = utils.parseLiveLimit(utils.loadConfig().LIVE_MAX_MINUTES, utils.DEFAULT_LIVE_MAX_MINUTES);
    if (minutes === 0) return;

    streamLimitTimer = setTimeout(() => {
        utils.log(`⏱️ Livestream of ${serialNumber} reached the limit of ${minutes} min`, 'info');
        // Tell the web clients first, otherwise they reconnect when the stream ends
        wsApi.wsBroadcast({ type: 'event', event: { source: 'system', event: 'stream_time_limit', serialNumber, minutes } });

        const clients = [...utils.getActiveStreamClients()];
        stopStreaming(serialNumber);
        // Without a running transcoder nobody has ended the responses. Their close event releases the device.
        for (const { response } of clients) {
            if (!response.writableEnded) response.end();
        }
    }, minutes * 60000);
}

/**
 * Initialize REST API Server
 * Sets up all HTTP endpoints, middleware, and WebSocket integration
 */
function initRestServer() {
    access.init();
    utils.log(`📺 Stream URL: http://localhost:${PORT}/<SERIAL_NUMBER>.mp4`, 'info');
    utils.log(`📁 Static files from: ${STATIC_DIR}`, 'info');

    app.disable('x-powered-by');
    app.use(setSecurityHeaders);
    app.use(checkAccess);

    // Enable JSON body parsing for POST requests (after the access check: strangers cannot send bodies)
    app.use(express.json());

    /**
     * fMP4 Live Stream Endpoint
     * Route: GET /:serialNumber.mp4
     * 
     * Streams live video from a Eufy device in fMP4 format.
     * Only one device can stream at a time to prevent resource conflicts.
     */
    /**
     * Event Thumbnail Endpoint
     * Route: GET /event-thumb/:recordId
     *
     * JPEG thumbnail of an event from the station's history (fetched over P2P, cached on disk).
     * Only record ids of event lists this server delivered are known.
     */
    app.get('/event-thumb/:recordId', async (req, res) => {
        const recordId = req.params.recordId;
        if (!/^\d{1,20}$/.test(recordId)) {
            return res.status(400).send('Invalid record id');
        }

        try {
            const jpeg = await eufy.getEventThumbnail(recordId);
            if (!jpeg) return res.status(404).send('Unknown event');

            res.set('Content-Type', 'image/jpeg');
            res.set('Cache-Control', 'private, max-age=86400, immutable');   // a record id never changes its image
            res.send(jpeg);
        } catch (error) {
            utils.log(`❌ Event thumbnail ${recordId}: ${error.message}`, 'warn');
            res.status(502).send('Thumbnail not available');
        }
    });

    /**
     * Device Picture Endpoint
     * Route: GET /device-picture/:serialNumber
     *
     * Current JPEG of a camera: its latest event picture or video snapshot, whichever is newer.
     */
    app.get('/device-picture/:serialNumber', async (req, res) => {
        const serialNumber = req.params.serialNumber;
        if (!/^[A-Z0-9]+$/i.test(serialNumber)) {
            return res.status(400).send('Invalid serial number');
        }

        try {
            const jpeg = await eufy.getDevicePicture(serialNumber);
            if (!jpeg) return res.status(404).send('No picture');

            res.set('Content-Type', 'image/jpeg');
            res.set('Cache-Control', 'private, no-cache');   // the picture changes, the ETag saves the transfer
            res.send(jpeg);
        } catch (error) {
            utils.log(`❌ Picture of ${serialNumber}: ${error.message}`, 'warn');
            res.status(500).send('Picture not available');
        }
    });

    /**
     * Event Detection Picture Endpoint
     * Route: GET /event-crop/:pictureId
     *
     * JPEG of what the station's AI detected in an event (fetched over P2P, cached on disk).
     * Only picture ids of event lists this server delivered are known.
     */
    app.get('/event-crop/:pictureId', async (req, res) => {
        const pictureId = req.params.pictureId;
        if (!/^\d{1,20}$/.test(pictureId)) {
            return res.status(400).send('Invalid picture id');
        }

        try {
            const jpeg = await eufy.getEventCropPicture(pictureId);
            if (!jpeg) return res.status(404).send('Unknown picture');

            res.set('Content-Type', 'image/jpeg');
            res.set('Cache-Control', 'private, max-age=86400, immutable');   // a picture id never changes its image
            res.send(jpeg);
        } catch (error) {
            utils.log(`❌ Event detection picture ${pictureId}: ${error.message}`, 'warn');
            res.status(502).send('Picture not available');
        }
    });

    /**
     * Event Recording Endpoint
     * Route: GET /event-video/:recordId
     *
     * MP4 of an event recording stored on the station (HomeBase 2 / 3, downloaded over P2P, cached on disk).
     * H.264 for the browser, with ?original the video as the camera recorded it (H.265 is not converted).
     * The first request waits for the download; Range requests (seeking) are answered from the cached file.
     * Only record ids of event lists this server delivered are known.
     */
    // Each uncached recording costs a station download of up to minutes: limit requests per client.
    // Generous enough for seeking, which sends a Range request per jump. Only settable by environment,
    // not by the (unauthenticated) config API.
    const recordingLimit = parseRateLimit(process.env.RECORDING_RATE_LIMIT, 120);
    utils.log(`🎞️ Recording requests per minute and client: ${recordingLimit || 'unlimited'}`, 'info');
    const recordingLimiter = recordingLimit === 0 ? (req, res, next) => next() : rateLimit({
        windowMs: 60 * 1000,
        limit: recordingLimit,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        message: 'Too many recording requests, try again in a minute'
    });

    app.get('/event-video/:recordId', recordingLimiter, async (req, res) => {
        const recordId = req.params.recordId;
        if (!/^\d{1,20}$/.test(recordId)) {
            return res.status(400).send('Invalid record id');
        }

        try {
            const file = await eufy.getEventRecording(recordId, req.query.original !== undefined);
            if (!file) return res.status(404).send('No recording for this event');

            res.set('Cache-Control', 'private, max-age=86400, immutable');   // a record id never changes its recording
            res.type('video/mp4');
            // ?download=<name>: save as file instead of playing (name reduced to safe characters)
            if (req.query.download !== undefined) {
                const name = String(req.query.download).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || `event-${recordId}`;
                res.attachment(`${name}.mp4`);
            }
            res.sendFile(file, { dotfiles: 'allow' }, (error) => {
                if (error && !res.headersSent) res.status(500).send('Recording not readable');
            });
        } catch (error) {
            const reason = error && error.reason;
            utils.log(`❌ Event recording ${recordId}: ${error.message}${reason ? ` (${reason})` : ''}`, 'warn');
            const notThere = reason === 'no-data' || reason === 'invalid-recording';
            res.status(notThere ? 404 : 502).send(reason || 'Recording not available');
        }
    });

    app.get('/:serialNumber.mp4', (req, res) => {
        const requestedDevice = req.params.serialNumber;

        // Validate serial number format (must be alphanumeric)
        if (!/^[A-Z0-9]+$/i.test(requestedDevice)) {
            return res.status(400).json({
                error: 'Invalid serial number format',
                message: 'Serial number must be alphanumeric'
            });
        }

        // Prevent multiple simultaneous streams (resource limitation)
        if (currentDevice && currentDevice !== requestedDevice) {
            utils.log(`❌ Request for ${requestedDevice} denied - ${currentDevice} is already streaming`, 'warn');
            return res.status(409).json({
                error: 'Device already streaming',
                message: `Another device (${currentDevice}) is currently streaming. Please wait until it's finished.`,
                currentDevice: currentDevice,
                requestedDevice: requestedDevice
            });
        }

        // Lens of a multi-lens camera: absent = join the running stream (or all lenses), 'all' or a lens id
        let view;
        if (req.query.view !== undefined) {
            view = req.query.view === 'all' ? null : Number(req.query.view);
            if (view !== null && !eufy.getLensViews(requestedDevice).includes(view)) {
                return res.status(400).json({
                    error: 'Invalid view',
                    message: 'The camera has no such lens'
                });
            }

            // One transcoder for all clients: a client cannot take the lens away from the others
            if (utils.getActiveStreamClients().size > 0 && eufy.isOtherViewStreaming(requestedDevice, view)) {
                return res.status(409).json({
                    error: 'Other lens streaming',
                    message: 'Another client is watching a different lens of this camera',
                    currentDevice: currentDevice,
                    requestedDevice: requestedDevice
                });
            }
        }

        utils.log(`👁️ New stream client for ${requestedDevice} (${utils.getActiveStreamClients().size + 1} active)`, 'info');

        // Set HTTP headers optimized for live fMP4 streaming
        res.writeHead(200, {
            'Content-Type': 'video/mp4',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Connection': 'keep-alive',
            'Transfer-Encoding': 'chunked'
        });

        // Set this device as the active streaming device
        if (!currentDevice) {
            currentDevice = requestedDevice;
            utils.log(`📹 Device set: ${currentDevice}`, 'info');
        }

        cancelStreamStop();
        startStreamLimit(requestedDevice);

        // Initialize Eufy stream and transcoding for this device
        // (before the client is registered: switching the lens ends all registered clients)
        eufy.startStreamForDevice(requestedDevice, view);
        transcode.currentDevice = requestedDevice;

        // Create client stream object to track this connection
        const clientStream = {
            response: res,
            active: true,
            device: requestedDevice,
            hasReceivedInit: false,
            listenerRegistered: false
        };
        utils.addActiveStreamClient(clientStream);

        /**
         * Stream data handler
         * Forwards transcoded video chunks to the HTTP client.
         * Registered immediately to ensure no data is missed.
         */
        const streamDataHandler = (chunk) => {
            if (clientStream.active && !res.writableEnded && clientStream.hasReceivedInit) {
                // Live video cannot wait for a slow client, and unsent data stays in memory
                if (res.writableLength > MAX_STREAM_BACKLOG_BYTES) {
                    utils.log('⚠️ Stream client is too slow, closing its connection', 'warn');
                    clientStream.active = false;
                    res.destroy();
                    return;
                }
                try {
                    res.write(chunk);
                } catch (e) {
                    utils.log(`Stream write error: ${e}`, 'error');
                    clientStream.active = false;
                }
            }
        };

        /**
         * Wait for transcoding to start and init segment to be ready
         * The init segment contains essential fMP4 metadata that must be
         * sent before any media data
         */
        const waitForStream = setInterval(() => {
            const outputStream = transcode.getOutputStream;
            if (outputStream && transcode.isTranscoding) {
                // Register stream listener (only once per client)
                if (!clientStream.listenerRegistered) {
                    outputStream.on('data', streamDataHandler);
                    clientStream.listenerRegistered = true;
                    utils.log(`🎧 Registered stream listener for client`, 'debug');
                }

                // Send fMP4 init segment to client (contains codec info, timescale, etc.)
                const initSegment = transcode.getInitSegment;
                if (initSegment && !clientStream.hasReceivedInit) {
                    utils.log(`📦 Sending init segment to client (${initSegment.length} bytes)`, 'debug');
                    try {
                        res.write(initSegment);
                        clientStream.hasReceivedInit = true;
                        clearInterval(waitForStream);
                    } catch (e) {
                        utils.log(`Init segment write error: ${e}`, 'error');
                        clientStream.active = false;
                        clearInterval(waitForStream);
                    }
                } else if (!initSegment) {
                    utils.log(`⏳ Waiting for init segment...`, 'debug');
                }
            }
        }, 100);

        // End the response if the stream does not start (the headers are already sent, so no error status)
        const startTimeout = setTimeout(() => {
            clearInterval(waitForStream);
            if (!clientStream.hasReceivedInit && !res.writableEnded) {
                utils.log(`❌ No video of ${requestedDevice} within ${STREAM_START_TIMEOUT_MS / 1000}s, closing the stream client`, 'warn');
                res.end();
            }
        }, STREAM_START_TIMEOUT_MS);

        /**
         * Handle client disconnection
         * Cleanup resources and stop streaming if no clients remain
         */
        req.on('close', () => {
            clearInterval(waitForStream);
            clearTimeout(startTimeout);

            // Cleanup stream listener to prevent memory leaks
            const outputStream = transcode.getOutputStream;
            if (clientStream.listenerRegistered && outputStream) {
                outputStream.removeListener('data', streamDataHandler);
            }

            // Remove this client from active clients list
            for (let client of utils.getActiveStreamClients()) {
                if (client.response === res) {
                    client.active = false;
                    utils.removeActiveStreamClient(client);
                    break;
                }
            }

            utils.log(`👁️ Stream client lost (${utils.getActiveStreamClients().size} active)`, 'info');

            // Stop streaming if all clients have disconnected (with grace period)
            if (utils.getActiveStreamClients().size === 0) scheduleStreamStop(requestedDevice);
        });
    });

    /**
     * Configuration GET Endpoint
     * Route: GET /config
     * Returns current server configuration (without the Eufy password)
     */
    app.get('/config', (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json(publicConfig(utils.loadConfig()));
    });

    /**
     * Configuration POST Endpoint
     * Route: POST /config
     * Updates server configuration dynamically
     * Restarts affected services automatically
     */
    app.post('/config', (req, res) => {
        const newConfig = req.body || {};   // Express 5: undefined without a JSON body
        // Never write the password into the log (the log is visible in the web UI)
        utils.log(`📝 Config update requested: ${JSON.stringify(newConfig, (key, value) => key === 'password' ? '***' : value)}`, 'debug');

        // Whitelist of allowed configuration keys for security
        const allowedKeys = ['EUFY_CONFIG', 'TRANSCODING_PRESET', 'TRANSCODING_CRF', 'VIDEO_SCALE', 'FFMPEG_THREADS', 'FFMPEG_SHORT_KEYFRAMES',
            'HWACCEL', 'RECORDING_HWACCEL', 'RECORDING_PRESET', 'RECORDING_SCALE', 'RECORDING_CRF', 'LOG_LEVEL', 'FFMPEG_LOG_LEVEL', 'SDK_LOG_LEVEL', 'CACHE_MAX_MB', 'LIVE_MAX_MINUTES'];
        // Log levels and hardware acceleration must be one of the known values
        const validValues = {
            HWACCEL: ['none', 'vaapi'],
            RECORDING_HWACCEL: ['none', 'vaapi'],
            LOG_LEVEL: utils.LOG_LEVELS.map((_, level) => level),
            FFMPEG_LOG_LEVEL: utils.FFMPEG_LOG_LEVELS,
            SDK_LOG_LEVEL: utils.SDK_LOG_LEVELS
        };
        if ('LOG_LEVEL' in newConfig) newConfig.LOG_LEVEL = parseInt(newConfig.LOG_LEVEL, 10);
        const invalid = Object.keys(validValues).filter(key => key in newConfig && !validValues[key].includes(newConfig[key]));
        if ('CACHE_MAX_MB' in newConfig) {
            newConfig.CACHE_MAX_MB = utils.parseCacheLimit(newConfig.CACHE_MAX_MB, null);
            if (newConfig.CACHE_MAX_MB === null) invalid.push('CACHE_MAX_MB');
        }
        if ('LIVE_MAX_MINUTES' in newConfig) {
            newConfig.LIVE_MAX_MINUTES = utils.parseLiveLimit(newConfig.LIVE_MAX_MINUTES, null);
            if (newConfig.LIVE_MAX_MINUTES === null) invalid.push('LIVE_MAX_MINUTES');
        }
        for (const key of ['TRANSCODING_PRESET', 'TRANSCODING_CRF', 'VIDEO_SCALE', 'FFMPEG_THREADS', 'FFMPEG_SHORT_KEYFRAMES',
            'RECORDING_PRESET', 'RECORDING_SCALE', 'RECORDING_CRF']) {
            if (!(key in newConfig)) continue;
            newConfig[key] = utils.parseTranscodingValue(key, newConfig[key]);
            if (newConfig[key] === undefined) invalid.push(key);
        }
        if ('EUFY_CONFIG' in newConfig) {
            newConfig.EUFY_CONFIG = parseEufyConfig(newConfig.EUFY_CONFIG);
            if (!newConfig.EUFY_CONFIG) invalid.push('EUFY_CONFIG');
        }
        if (invalid.length > 0) {
            return res.status(400).json({
                success: false,
                message: `Invalid value for ${invalid.join(', ')}`,
                invalidFields: invalid
            });
        }

        if (!Object.keys(newConfig).some(key => allowedKeys.includes(key))) {
            return res.status(400).json({
                success: false,
                message: 'No valid configuration fields provided',
                allowedFields: allowedKeys
            });
        }

        const updatedFields = [];

        let CONFIG = utils.loadConfig();
        for (const key of Object.keys(newConfig)) {
            if (allowedKeys.includes(key)) {
                // Track only fields that actually changed (avoid unnecessary restarts).
                // EUFY_CONFIG is merged first: not every subfield is sent (unchanged password, persistentDir)
                const next = key === 'EUFY_CONFIG' ? { ...CONFIG[key], ...newConfig[key] } : newConfig[key];
                if (JSON.stringify(CONFIG[key]) !== JSON.stringify(next)) {
                    CONFIG[key] = next;
                    updatedFields.push(key);
                }
            }
        }

        if (updatedFields.length > 0) {
            utils.log(`✅ Config updated: ${updatedFields.join(', ')}`, 'debug');

            // Persist configuration changes to disk
            if (!utils.saveConfig(CONFIG)) {
                return res.status(500).json({
                    success: false,
                    message: 'Configuration could not be saved (see server log)'
                });
            }

            // Determine which services need to be restarted based on changed fields
            const transcodingFields = ['TRANSCODING_PRESET', 'TRANSCODING_CRF', 'VIDEO_SCALE', 'FFMPEG_THREADS', 'FFMPEG_SHORT_KEYFRAMES', 'HWACCEL', 'FFMPEG_LOG_LEVEL'];
            const eufyFields = ['EUFY_CONFIG'];

            const needsTranscodeRestart = updatedFields.some(field => transcodingFields.includes(field));
            const needsEufyRestart = updatedFields.some(field => eufyFields.includes(field));

            // Server and SDK log level apply at once, no restart needed
            utils.applyLogConfig(CONFIG);

            // A smaller event cache is cleaned up at once
            if (updatedFields.includes('CACHE_MAX_MB')) cache.applyConfig(CONFIG);

            // Options of the event recordings apply to the next one, the live stream goes on
            transcode.applyRecordingConfig(CONFIG);

            if (needsTranscodeRestart) {
                utils.log('🔄 Restarting transcoding due to config changes', 'debug');
                transcode.stopTranscoding();
                transcode.initTranscode();
            }

            if (needsEufyRestart) {
                utils.log('🔄 Restarting Eufy client due to config changes', 'debug');
                eufy.close().catch(error => utils.log(`❌ Closing the Eufy connection failed: ${error.message}`, 'warn'));
                eufy.connect(CONFIG.EUFY_CONFIG);
            }

            res.json({
                success: true,
                message: 'Configuration updated successfully',
                updatedFields: updatedFields,
                saved: true,
                config: publicConfig(CONFIG)
            });
        } else {
            // Valid fields, but nothing changed: not an error
            res.json({
                success: true,
                message: 'Configuration unchanged',
                updatedFields: [],
                saved: true,
                config: publicConfig(CONFIG)
            });
        }
    });

    /**
     * Server Log Download
     * Route: GET /logs
     * Returns the buffered server log (last entries) as text file
     */
    app.get('/logs', (req, res) => {
        const text = utils.getLogBuffer()
            .map(entry => `${entry.time} [${entry.level.toUpperCase()}] ${entry.message}`)
            .join('\n');
        // Log lines can carry request data (e.g. serial numbers from URLs): plain text, never sniffed as HTML
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="eufy-server.log"');
        res.send(text + '\n');
    });

    /**
     * Disk Usage Endpoint
     * Route: GET /disk-usage
     * Returns the usage of the data directory and the free space of its disk (bytes)
     */
    app.get('/disk-usage', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await diskUsage.getDiskUsage());
        } catch (error) {
            utils.log(`❌ Disk usage: ${error.message}`, 'warn');
            res.status(500).json({ error: 'Disk usage not available' });
        }
    });

    /**
     * Health Check Endpoint
     * Route: GET /health
     * Returns current server status and streaming information.
     * Open without login for health checks, which then only get the status.
     */
    app.get('/health', (req, res) => {
        if (!res.locals.authenticated) return res.json({ status: 'ok' });
        res.json({
            status: 'ok',
            eufyConnected: eufy.isConnected(),
            eufyVideo: transcode.videoMetadata,
            eufyAudio: transcode.audioMetadata,
            streamClients: utils.getActiveStreamClients().size,
            transcoding: transcode.isTranscoding,
            currentDevice: currentDevice,
            transcodeScale: transcode.videoScale,
            hasInitSegment: transcode.hasInitSegment,
            hasKeyframeSegment: transcode.hasKeyframeSegment
        });
    });

    // Serve static files (HTML, CSS, JS) for the web UI
    app.use(express.static(STATIC_DIR, {
        index: 'index.html',
        extensions: ['html', 'htm'],
        // Always revalidate (ETag): the UI files change with the server, a stale cached script talks
        // the old protocol to the new server
        setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache')
    }));

    // Errors (e.g. an unreadable JSON body): no details or stack traces to the client
    app.use((error, req, res, next) => {
        const status = error.status >= 400 && error.status < 500 ? error.status : 500;
        utils.log(`❌ ${req.method} ${req.path}: ${error.message}`, status === 500 ? 'error' : 'warn');
        if (res.headersSent) return res.destroy();
        res.status(status).json({ success: false, message: status === 500 ? 'Internal error (see server log)' : 'Invalid request' });
    });

    const server = app.listen(PORT, () => {
        utils.log(`🌐 HTTP server running at http://localhost:${PORT}`, 'info');
        utils.log(`📺 Stream format: http://localhost:${PORT}/<SERIAL_NUMBER>.mp4`, 'info');
    });

    // Initialize WebSocket API on /api path for real-time communication
    wsApi.initWebSocketServer(server, PORT);
}

/**
 * Middleware: headers that limit what a browser does with the responses
 */
function setSecurityHeaders(req, res, next) {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': [
            "default-src 'self'",
            "img-src 'self' blob: data:",       // pictures from the WebSocket, captcha
            "media-src 'self' blob:",           // live stream (MediaSource)
            "connect-src 'self' blob:",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'self'",
            ["frame-ancestors 'self'", ...access.allowedOrigins].join(' ')
        ].join('; ')
    });
    next();
}

/**
 * Middleware: CORS for the origins in ALLOWED_ORIGINS, no changes from foreign origins, login
 */
function checkAccess(req, res, next) {
    res.vary('Origin');
    if (access.isListedOrigin(req)) {
        res.set({
            'Access-Control-Allow-Origin': req.headers.origin,
            'Access-Control-Allow-Credentials': 'true',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Range, Authorization'
        });
    }
    if (req.method === 'OPTIONS') return res.status(204).end();   // a preflight never carries credentials

    // Other origins cannot read responses, but a request that changes something must not even be processed
    if (!['GET', 'HEAD'].includes(req.method) && !access.isAllowedOrigin(req)) {
        return res.status(403).json({ success: false, message: 'Origin not allowed' });
    }

    const login = access.authenticate(req);
    res.locals.authenticated = login.ok;
    if (login.setCookie) res.set('Set-Cookie', login.setCookie);
    if (login.ok || req.path === '/health') return next();

    if (login.status === 401) res.set('WWW-Authenticate', 'Basic realm="Eufy Security Web Client", charset="UTF-8"');
    res.status(login.status).send(login.status === 429 ? 'Too many failed logins, try again in a minute' : 'Login required');
}

/**
 * Configuration as sent to clients: tells whether a password is set, but not which
 * @param {Object} config - Server configuration
 * @returns {Object} Copy without the password
 */
function publicConfig(config) {
    const { password, ...eufyConfig } = config.EUFY_CONFIG || {};
    return { ...config, EUFY_CONFIG: { ...eufyConfig, passwordSet: !!password } };
}

/**
 * Account settings of a config request. Other fields are dropped: persistentDir decides where the
 * login tokens are written and can only be set in config.json.
 * @param {*} value - EUFY_CONFIG of the request
 * @returns {Object|null} { username?, password?, country? } (no password = unchanged), null if invalid
 */
function parseEufyConfig(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

    const result = {};
    for (const key of ['username', 'password', 'country']) {
        if (value[key] === undefined) continue;
        if (typeof value[key] !== 'string') return null;
        result[key] = value[key];
    }
    if (!result.password) delete result.password;
    if (result.country !== undefined) {
        result.country = result.country.trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(result.country)) return null;
    }
    return result;
}

/**
 * Requests per minute from an environment value; 0 turns the limit off
 * @param {string|undefined} value - Environment value
 * @param {number} fallback - Used when the value is missing or not a whole number >= 0
 * @returns {number}
 */
function parseRateLimit(value, fallback) {
    if (value === undefined || value === '') return fallback;
    const limit = Number(value);
    if (Number.isInteger(limit) && limit >= 0) return limit;
    utils.log(`⚠️ Invalid rate limit "${value}", using ${fallback}`, 'warn');
    return fallback;
}

module.exports = {
    initRestServer
};