/**
 * FFmpeg Report Module
 *
 * Detailed ffmpeg log for server log level trace. ffmpeg's own report file (-report) grows as long as the stream
 * runs and cannot be limited, so the server writes the debug output of ffmpeg itself: to data/ffmpeg-logs/ffmpeg.log,
 * rotated by size (ffmpeg.1.log is the previous file). All transcoding sessions share these files.
 */

const fs = require('fs');
const path = require('path');
const utils = require('./utils');

const REPORT_DIR = path.join(utils.dataDir, 'ffmpeg-logs');
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 5;            // current file included: at most 50 MB

// "[hevc @ 0x55d0] [debug] text": ffmpeg adds the level with "-loglevel level+..."
const LINE = new RegExp(`^((?:\\[[^\\]]* @ [^\\]]*\\] )*)\\[(${utils.FFMPEG_LOG_LEVELS.join('|')})\\] ?(.*)$`);

/**
 * Start the report of an ffmpeg process
 * @param {string} consoleLevel - Configured ffmpeg log level, applies to the server log only
 * @returns {{loglevel: string, start: Function, line: Function}} loglevel: value for -loglevel;
 *          start(args): write the session header; line(text): write a line to the report, returns the text
 *          for the server log or null if the line is below consoleLevel
 */
function createReport(consoleLevel) {
    const levels = utils.FFMPEG_LOG_LEVELS;
    const maxLevel = levels.indexOf(consoleLevel);
    const reportLevel = levels[Math.max(maxLevel, levels.indexOf('debug'))];
    let level = levels.indexOf('info');   // a line without a level continues the one before

    return {
        loglevel: `level+${reportLevel}`,
        start: (args) => write(`===== ${new Date().toISOString()} ffmpeg ${args.join(' ')}`),
        line: (text) => {
            write(text);
            const match = LINE.exec(text);
            if (match) level = levels.indexOf(match[2]);
            if (level > maxLevel) return null;
            return match ? match[1] + match[3] : text;
        }
    };
}

/**
 * Append a line to the report file. A report that cannot be written must not disturb the stream.
 */
function write(text) {
    try {
        const file = reportFile(0);
        const line = `${text}\n`;
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat) fs.mkdirSync(REPORT_DIR, { recursive: true });
        else if (stat.size + Buffer.byteLength(line) > MAX_FILE_BYTES) rotate();
        fs.appendFileSync(file, line);
    } catch (error) {
        utils.log(`⚠️ Writing the ffmpeg report failed: ${error.message}`, 'trace');
    }
}

/**
 * Shift the files by one; the oldest is overwritten
 */
function rotate() {
    for (let i = MAX_FILES - 2; i >= 0; i--) {
        if (fs.existsSync(reportFile(i))) fs.renameSync(reportFile(i), reportFile(i + 1));
    }
}

function reportFile(index) {
    return path.join(REPORT_DIR, index === 0 ? 'ffmpeg.log' : `ffmpeg.${index}.log`);
}

module.exports = { createReport, REPORT_DIR, MAX_TOTAL_BYTES: MAX_FILE_BYTES * MAX_FILES };
