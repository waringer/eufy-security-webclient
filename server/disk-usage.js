/**
 * Disk Usage Module
 *
 * Usage of the data directory and free space of its disk, for the debug tab of the web UI.
 */

const fs = require('fs/promises');
const path = require('path');
const utils = require('./utils');
const cache = require('./cache');
const ffmpegReport = require('./ffmpeg-report');

const REUSE_MS = 5000;   // how long a result is reused: every request would read all cache directories

let last = null;         // { time, usage: Promise }

/**
 * Disk usage, at most REUSE_MS old
 * @returns {Promise<{disk: {total: number, free: number}|null, areas: Array}>} Sizes in bytes;
 *          areas: [{ name, bytes, files, limit }], limit is null if the area has none
 */
function getDiskUsage() {
    if (last && Date.now() - last.time < REUSE_MS) return last.usage;

    const entry = { time: Date.now(), usage: measure() };
    last = entry;
    entry.usage.catch(() => { if (last === entry) last = null; });
    return entry.usage;
}

async function measure() {
    const limits = cache.getLimits();
    const pictures = { name: 'Event pictures', bytes: 0, files: 0, limit: limits.images };
    const recordings = { name: 'Event recordings', bytes: 0, files: 0, limit: limits.recordings };
    const report = { name: 'ffmpeg trace log', bytes: 0, files: 0, limit: ffmpegReport.MAX_TOTAL_BYTES };
    const other = { name: 'Other', bytes: 0, files: 0, limit: null };
    const areaOf = new Map([
        [cache.THUMB_DIR, pictures],
        [cache.CROP_DIR, pictures],
        [cache.RECORDING_DIR, recordings],
        [ffmpegReport.REPORT_DIR, report]
    ]);

    await addDirectory(utils.dataDir, other, areaOf);
    return { disk: await readDisk(), areas: [pictures, recordings, report, other] };
}

/**
 * Add the files below a directory to an area; directories in areaOf count for their own area
 */
async function addDirectory(dir, area, areaOf) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        try {
            if (entry.isDirectory()) {
                await addDirectory(file, areaOf.get(file) || area, areaOf);
            } else if (entry.isFile()) {
                area.bytes += (await fs.stat(file)).size;
                area.files++;
            }
        } catch (error) {
            // Deleted since the directory was read, or not readable
            if (error.code !== 'ENOENT') utils.log(`Disk usage of ${file} not available: ${error.message}`, 'debug');
        }
    }
}

/**
 * Size and free space of the disk with the data directory
 */
async function readDisk() {
    try {
        const stat = await fs.statfs(utils.dataDir);
        return { total: stat.blocks * stat.bsize, free: stat.bavail * stat.bsize };
    } catch (error) {
        utils.log(`Free disk space not available: ${error.message}`, 'debug');
        return null;
    }
}

module.exports = { getDiskUsage };
