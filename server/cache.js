/**
 * Event Cache Module
 *
 * Keeps the event files cached in the data directory (thumbnails, detection pictures, recordings) within
 * the size limit CACHE_MAX_MB. Pictures and recordings have a fixed share each, so a few large recordings
 * cannot push out all pictures. When an area exceeds its share, its oldest files are deleted; they are
 * read from the station again when needed.
 */

const fs = require('fs');
const path = require('path');
const utils = require('./utils');

const MB = 1024 * 1024;
const PRUNE_TARGET = 0.9;   // prune down to this part of the limit, so that not every new file starts a scan

// Left behind when the server was stopped while writing
const TEMP_FILE = /^\d+\.(video\.tmp|audio\.tmp|tmp\.mp4|jpg\.tmp)$/;

const THUMB_DIR = path.join(utils.dataDir, 'event-thumbs');
const CROP_DIR = path.join(utils.dataDir, 'event-crops');
const RECORDING_DIR = path.join(utils.dataDir, 'event-recordings');

// "bytes" is counted along and corrected by every scan
const areas = {
    images: { dirs: [THUMB_DIR, CROP_DIR], pattern: /^\d+\.jpg$/, share: 0.25, limit: Infinity, bytes: 0 },
    recordings: { dirs: [RECORDING_DIR], pattern: /^\d+(\.h26[45])?\.mp4$/, share: 0.75, limit: Infinity, bytes: 0 }
};

/**
 * Remove leftover temporary files and apply the configured limit.
 * Only call once at startup: a running download has temporary files, too.
 * @param {Object} config - Configuration with CACHE_MAX_MB
 */
function init(config) {
    for (const area of Object.values(areas)) {
        for (const { file } of listFiles(area.dirs, TEMP_FILE)) {
            if (removeFile(file)) utils.log(`🧹 Removed leftover temporary file ${file}`, 'debug');
        }
    }
    applyConfig(config);
}

/**
 * Take the size limit of a configuration and prune at once
 * @param {Object} config - Configuration with CACHE_MAX_MB
 */
function applyConfig(config) {
    const maxMb = utils.parseCacheLimit(config.CACHE_MAX_MB, utils.DEFAULT_CACHE_MAX_MB);
    for (const [name, area] of Object.entries(areas)) {
        area.limit = maxMb * MB * area.share;
        prune(name);
    }
    utils.log(`🧹 Event cache: ${formatMb(areas.images.bytes)} pictures, ${formatMb(areas.recordings.bytes)} recordings, limit ${maxMb} MB`, 'info');
}

/**
 * Size limits in bytes
 * @returns {{images: number, recordings: number}}
 */
function getLimits() {
    return { images: areas.images.limit, recordings: areas.recordings.limit };
}

/**
 * Account for a new cache file; prunes the area if it exceeds its share
 * @param {string} name - 'images' or 'recordings'
 * @param {number} bytes - Size of the new file
 */
function added(name, bytes) {
    const area = areas[name];
    area.bytes += bytes;
    if (area.bytes > area.limit) prune(name);
}

/**
 * Measure an area and delete its oldest files if it exceeds its share. The newest file always stays,
 * it is the one being delivered. The age is the time of caching: updating it on access would change the
 * ETag of a recording and break seeking.
 */
function prune(name) {
    const area = areas[name];
    const files = listFiles(area.dirs, area.pattern).sort((a, b) => b.mtime - a.mtime);
    area.bytes = files.reduce((sum, { size }) => sum + size, 0);
    if (area.bytes <= area.limit) return;

    const before = area.bytes;
    let count = 0;
    while (files.length > 1 && area.bytes > area.limit * PRUNE_TARGET) {
        const { file, size } = files.pop();
        if (!removeFile(file)) continue;
        area.bytes -= size;
        count++;
    }
    if (count > 0) utils.log(`🧹 Event cache: ${count} old ${name} deleted (${formatMb(before - area.bytes)})`, 'info');
}

/**
 * Files of the directories whose name matches the pattern
 * @returns {Array<{file: string, size: number, mtime: number}>}
 */
function listFiles(dirs, pattern) {
    const files = [];
    for (const dir of dirs) {
        try {
            if (!fs.existsSync(dir)) continue;
            for (const name of fs.readdirSync(dir)) {
                if (!pattern.test(name)) continue;
                const file = path.join(dir, name);
                const stat = fs.statSync(file, { throwIfNoEntry: false });
                if (stat && stat.isFile()) files.push({ file, size: stat.size, mtime: stat.mtimeMs });
            }
        } catch (error) {
            utils.log(`⚠️ Reading the event cache ${dir} failed: ${error.message}`, 'warn');
        }
    }
    return files;
}

/**
 * Delete a cache file
 * @returns {boolean} True if the file is gone
 */
function removeFile(file) {
    try {
        fs.rmSync(file, { force: true });
        return true;
    } catch (error) {
        utils.log(`⚠️ Deleting ${file} from the event cache failed: ${error.message}`, 'warn');
        return false;
    }
}

function formatMb(bytes) {
    return `${(bytes / MB).toFixed(1)} MB`;
}

module.exports = { init, applyConfig, getLimits, added, THUMB_DIR, CROP_DIR, RECORDING_DIR };
