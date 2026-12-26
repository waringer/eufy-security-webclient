/**
 * Utility Module
 * 
 * Provides shared utility functions for:
 * - Configuration management (load/save)
 * - Logging with severity levels
 * - Active stream client tracking
 * - Snapshot and picture hash persistence
 * - File system operations
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const util = require('util');
const EventEmitter = require('events');

// Development mode flag (enables additional debug features)
const isDev = process.env.NODE_ENV === 'development' || process.env.DEV === 'true';

// Directory for persistent data (config, snapshots, hashes)
const DATA_DIR = process.env.DATA_DIR || path.join(require.main.path, 'data');
const SNAPSHOT_DIR = path.join(DATA_DIR, 'snapshots');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const PICTURE_HASH_FILE = path.join(DATA_DIR, 'picture-hashes.json');
// Server log levels (index = numeric level): 0=error, 1=warn, 2=info, 3=debug, 4=trace
const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'];
// Eufy SDK log levels ('off' = SDK stays silent)
const SDK_LOG_LEVELS = ['off', 'error', 'warn', 'info', 'debug'];
// ffmpeg -loglevel values
const FFMPEG_LOG_LEVELS = ['quiet', 'panic', 'fatal', 'error', 'warning', 'info', 'verbose', 'debug', 'trace'];

// Encoder presets of libx264
const TRANSCODING_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo'];

// Transcoding options that end up in the ffmpeg arguments: values used when the configured one is not valid
const SAFE_TRANSCODING_VALUES = {
    TRANSCODING_PRESET: 'ultrafast',
    TRANSCODING_CRF: '23',
    VIDEO_SCALE: '1280:-2',
    FFMPEG_THREADS: '4',
    FFMPEG_SHORT_KEYFRAMES: false,
    RECORDING_PRESET: 'veryfast',
    RECORDING_SCALE: '1280:-2',
    RECORDING_CRF: '23'
};
const warnedValues = new Set();   // options already reported as invalid (the configuration is loaded often)

// Size limit of the event cache in MB
const DEFAULT_CACHE_MAX_MB = 1024;
const MIN_CACHE_MAX_MB = 100;
const MAX_CACHE_MAX_MB = 1000000;

// Time limit of a live stream in minutes (0 = no limit)
const DEFAULT_LIVE_MAX_MINUTES = 15;
const MAX_LIVE_MAX_MINUTES = 1440;

// Current levels; start with the environment, replaced by the configuration below
let logLevel = parseLogLevel(process.env.LOGGINGLEVEL, 2);
let sdkLogLevel = 'off';

// Last log entries for the web UI (debug tab) and live listeners
const LOG_BUFFER_SIZE = 1000;
const logBuffer = [];
const logEmitter = new EventEmitter();

/**
 * Default Configuration
 * Can be overridden by config.json or environment variables
 */
const DEFAULT_CONFIG = {
    EUFY_CONFIG: {
        username: '',              // Eufy account username/email
        password: '',              // Eufy account password
        persistentDir: DATA_DIR,   // Directory for Eufy client persistent data
        country: 'DE'              // Country code for Eufy API
    },
    TRANSCODING_PRESET: process.env.TRANSCODING_PRESET || 'ultrafast',  // FFmpeg encoding speed
    TRANSCODING_CRF: process.env.TRANSCODING_CRF || '23',              // Constant Rate Factor (quality)
    VIDEO_SCALE: process.env.VIDEO_SCALE || '1280:-2',                // Video resolution scaling
    FFMPEG_THREADS: process.env.FFMPEG_THREADS || '4',                // Number of encoding threads
    FFMPEG_SHORT_KEYFRAMES: process.env.FFMPEG_SHORT_KEYFRAMES === 'true' || false,  // Use shorter GOP
    LIVE_MAX_MINUTES: parseLiveLimit(process.env.LIVE_MAX_MINUTES, DEFAULT_LIVE_MAX_MINUTES),  // Time limit of a live stream (0 = none)
    HWACCEL: process.env.HWACCEL || 'none',                                          // Hardware acceleration ('none' | 'vaapi')
    HWACCEL_DEVICE: process.env.HWACCEL_DEVICE || '/dev/dri/renderD128',             // VAAPI render device
    RECORDING_HWACCEL: process.env.RECORDING_HWACCEL || 'none',                      // The same for the conversion of event recordings
    RECORDING_PRESET: process.env.RECORDING_PRESET || 'veryfast',                    // libx264 preset for event recordings
    RECORDING_SCALE: process.env.RECORDING_SCALE ?? '1280:-2',                       // Video scaling of converted recordings (empty = original size)
    RECORDING_CRF: process.env.RECORDING_CRF || '23',                                // Quality of converted recordings (CRF / QP)
    LOG_LEVEL: parseLogLevel(process.env.LOGGINGLEVEL, 2),                           // Server log level (0-4)
    FFMPEG_LOG_LEVEL: process.env.FFMPEG_MINLOGLEVEL || 'warning',                   // ffmpeg log level
    SDK_LOG_LEVEL: 'off',                                                            // Eufy SDK log level
    CACHE_MAX_MB: parseCacheLimit(process.env.CACHE_MAX_MB, DEFAULT_CACHE_MAX_MB),   // Size limit of the event cache (MB)
};

// Set of currently active streaming HTTP clients
let activeStreamClients = new Set();

// Ensure data directory exists on module load
checkDataDir();

// Log levels from the saved configuration (fall back to the environment)
applyLogConfig(loadConfig());

log('🔧 Utils module initialized', 'debug');
log(`🔧 Development mode: ${isDev}`, 'info');

/**
 * Ensure Data Directory Exists
 * Creates the data directory if it doesn't exist
 */
function checkDataDir() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        log(`📁 Created directory: ${DATA_DIR}`, 'debug');
    }
}

/**
 * Load Configuration
 * Loads configuration from config.json if exists, otherwise returns defaults
 * @returns {Object} Merged configuration (defaults + saved values)
 */
function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const savedConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            log(`📋 Configuration loaded from ${CONFIG_FILE}`, 'info');

            // 'language' belonged to the former Eufy client and is not used anymore
            if (savedConfig.EUFY_CONFIG && 'language' in savedConfig.EUFY_CONFIG) {
                const { language, ...eufyConfig } = savedConfig.EUFY_CONFIG;
                savedConfig.EUFY_CONFIG = eufyConfig;
            }
            return checkTranscodingValues({ ...DEFAULT_CONFIG, ...savedConfig });
        }
    } catch (err) {
        log(`⚠️ Failed to load config from ${CONFIG_FILE}: ${err.message}`, 'warn');
    }
    return checkTranscodingValues({ ...DEFAULT_CONFIG });
}

/**
 * Replace invalid transcoding values of a loaded configuration (config.json or environment)
 * @param {Object} config - Configuration, changed in place
 * @returns {Object} The same configuration
 */
function checkTranscodingValues(config) {
    for (const [key, fallback] of Object.entries(SAFE_TRANSCODING_VALUES)) {
        const value = parseTranscodingValue(key, config[key]);
        if (value === undefined && !warnedValues.has(key)) {
            warnedValues.add(key);
            log(`⚠️ Invalid value for ${key} in the configuration, using ${fallback}`, 'warn');
        }
        config[key] = value === undefined ? fallback : value;
    }
    return config;
}

/**
 * Save Configuration
 * Persists configuration to config.json file
 * @param {Object} config - Configuration object to save
 * @returns {boolean} True if save was successful
 */
function saveConfig(config) {
    try {
        checkDataDir();
        // Contains the Eufy password: readable for the owner only
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
        try {
            fs.chmodSync(CONFIG_FILE, 0o600);   // the mode above does not apply to an existing file
        } catch (err) {
            log(`Permissions of ${CONFIG_FILE} not changed: ${err.message}`, 'debug');
        }
        log(`💾 Configuration saved to ${CONFIG_FILE}`, 'debug');
        return true;
    } catch (err) {
        log(`❌ Failed to save config to ${CONFIG_FILE}: ${err.message}`, 'error');
        return false;
    }
}

/**
 * Load Snapshot From Disk
 * Retrieves a saved device snapshot image from disk
 * @param {string} deviceSN - Device serial number
 * @returns {Buffer|null} Image buffer or null if not found
 */
function loadSnapshotFromDisk(deviceSN) {
    const snapshotPath = path.join(SNAPSHOT_DIR, `${deviceSN}.jpg`);
    try {
        if (fs.existsSync(snapshotPath)) {
            const buffer = fs.readFileSync(snapshotPath);
            log(`✅ Snapshot loaded from disk: ${snapshotPath} (${buffer.length} bytes)`, 'debug');
            return buffer;
        }
    } catch (err) {
        log(`❌ Snapshot load error: ${err}`, 'error');
        console.error(err);
        return null;
    }
}

/**
 * Add Active Stream Client
 * Registers a new HTTP client connection for stream tracking
 * @param {Object} client - Client object containing response stream and metadata
 */
function addActiveStreamClient(client) {
    activeStreamClients.add(client);
}

/**
 * Remove Active Stream Client
 * Unregisters a disconnected HTTP client
 * @param {Object} client - Client object to remove
 */
function removeActiveStreamClient(client) {
    activeStreamClients.delete(client);
}

/**
 * Get Active Stream Clients
 * @returns {Set} Set of currently active streaming clients
 */
function getActiveStreamClients() {
    return activeStreamClients;
}

/**
 * Clear Active Stream Clients
 * Removes all active clients (used during shutdown)
 */
function clearActiveStreamClients() {
    activeStreamClients.clear();
}

/**
 * Parse Log Level
 * @param {*} value - Numeric level (number or string)
 * @param {number} fallback - Level used when value is not a valid level
 * @returns {number} Level 0-4
 */
function parseLogLevel(value, fallback) {
    const level = parseInt(value, 10);
    return Number.isInteger(level) && level >= 0 && level < LOG_LEVELS.length ? level : fallback;
}

/**
 * Parse Cache Limit
 * @param {*} value - Size limit of the event cache in MB (number or string)
 * @param {*} fallback - Returned when value is not a whole number within the allowed range
 * @returns {*} Limit in MB or the fallback
 */
function parseCacheLimit(value, fallback) {
    const limit = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
    return Number.isInteger(limit) && limit >= MIN_CACHE_MAX_MB && limit <= MAX_CACHE_MAX_MB ? limit : fallback;
}

/**
 * Parse Live Limit
 * @param {*} value - Time limit of a live stream in minutes (number or string), 0 = no limit
 * @param {*} fallback - Returned when value is not a whole number within the allowed range
 * @returns {*} Limit in minutes or the fallback
 */
function parseLiveLimit(value, fallback) {
    // An empty text must not become 0, which removes the limit
    const limit = /^\d+$/.test(String(value).trim()) ? Number(value) : NaN;
    return limit <= MAX_LIVE_MAX_MINUTES ? limit : fallback;
}

/**
 * Parse Transcoding Value
 * Checks an option that is passed to ffmpeg. A scale becomes part of a filter graph, where anything but plain
 * numbers could add further filters (which can read and write files).
 * @param {string} key - Key of SAFE_TRANSCODING_VALUES
 * @param {*} value - Configured value
 * @returns {string|boolean|undefined} Normalized value, undefined if it is not valid
 */
function parseTranscodingValue(key, value) {
    if (key === 'FFMPEG_SHORT_KEYFRAMES') {
        return value === true || value === 'true' ? true : value === false || value === 'false' ? false : undefined;
    }
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;

    const text = String(value).trim();
    const isNumber = (max) => /^\d{1,2}$/.test(text) && Number(text) <= max;
    switch (key) {
        case 'VIDEO_SCALE':
        case 'RECORDING_SCALE': return /^(-?\d{1,5}(:-?\d{1,5})?)?$/.test(text) ? text : undefined;   // empty = no scaling
        case 'TRANSCODING_PRESET':
        case 'RECORDING_PRESET': return TRANSCODING_PRESETS.includes(text) ? text : undefined;
        case 'TRANSCODING_CRF':
        case 'RECORDING_CRF': return isNumber(51) ? text : undefined;
        case 'FFMPEG_THREADS': return isNumber(64) ? text : undefined;                             // 0 = automatic
        default: return undefined;
    }
}

/**
 * Apply Log Configuration
 * Takes the log levels of a configuration object (server and SDK level; ffmpeg reads its level on start)
 * @param {Object} config - Configuration with LOG_LEVEL / SDK_LOG_LEVEL
 */
function applyLogConfig(config) {
    logLevel = parseLogLevel(config.LOG_LEVEL, logLevel);
    sdkLogLevel = SDK_LOG_LEVELS.includes(config.SDK_LOG_LEVEL) ? config.SDK_LOG_LEVEL : sdkLogLevel;
}

/**
 * Write Log Entry
 * Writes an entry to the console, the log buffer and the live listeners (no level check)
 * @param {string} severity - 'error', 'warn', 'info', 'debug' or 'trace'
 * @param {string} message - Log message
 */
function writeLog(severity, message) {
    const now = new Date();
    const entry = { time: now.toISOString(), level: severity, message: String(message) };

    logBuffer.push(entry);
    if (logBuffer.length > LOG_BUFFER_SIZE) logBuffer.shift();

    // Local time for the console, the browser formats the ISO time itself
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
    const line = `${time} [${severity.toUpperCase()}] ${entry.message}`;

    // Route to appropriate console method based on severity
    if (severity === 'error') {
        console.error(line);
    } else if (severity === 'warn') {
        console.warn(line);
    } else {
        console.log(line);
    }

    logEmitter.emit('log', entry);
}

/**
 * Central Logging Function
 * Provides severity-based logging with configurable levels
 * @param {string} message - Log message to output
 * @param {string} severity - Log level: 'error', 'warn', 'info', 'debug', 'trace'
 */
function log(message, severity = 'info') {
    const msgLevel = LOG_LEVELS.indexOf(severity);
    // Only log if message severity is at or below configured level
    if (msgLevel === -1 || msgLevel > logLevel) return;

    writeLog(severity, message);
}

/**
 * Create SDK Logger
 * Logger object for the Eufy SDK; its lines are prefixed with [SDK] and filtered by the SDK log level only
 * (checked on every call, so a level change needs no client restart)
 * @param {Function} [tap] - Called with (severity, message) for every SDK message, before the level filter
 * @returns {Object} Logger with debug/info/warn/error methods
 */
function createSdkLogger(tap) {
    const write = (severity) => (message, ...args) => {
        if (tap) {
            try { tap(severity, message); } catch (e) { /* a tap must never break SDK logging */ }
        }
        if (sdkLogLevel === 'off' || SDK_LOG_LEVELS.indexOf(severity) > SDK_LOG_LEVELS.indexOf(sdkLogLevel)) return;
        const extra = args.map(arg => typeof arg === 'string' ? arg : util.inspect(arg, { depth: 3, breakLength: Infinity }));
        writeLog(severity, ['[SDK]', message, ...extra].join(' '));
    };
    return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') };
}

/**
 * Get Log Buffer
 * @returns {Object[]} Copy of the last log entries ({ time, level, message })
 */
function getLogBuffer() {
    return logBuffer.slice();
}

/**
 * Listen to Log Entries
 * @param {Function} listener - Called with every new log entry ({ time, level, message })
 */
function onLog(listener) {
    logEmitter.on('log', listener);
}

/**
 * Generate Checksum
 * Creates MD5 hash of data for change detection
 * @param {Buffer|string} data - Data to hash
 * @returns {string} MD5 hash in hexadecimal format
 */
function generateChecksum(data) {
    return crypto.createHash('md5').update(data).digest('hex');
}

/**
 * Save Picture Hash
 * Stores MD5 hash of a device snapshot for change detection
 * Preserves existing fields like snapshotDatetime
 * @param {string} deviceSN - Device serial number
 * @param {string} hash - MD5 hash of the picture
 */
function savePictureHash(deviceSN, hash) {
    let hashes = {};

    // Load existing hashes from disk
    try {
        if (fs.existsSync(PICTURE_HASH_FILE)) {
            hashes = JSON.parse(fs.readFileSync(PICTURE_HASH_FILE, 'utf8'));
        }
    } catch (err) {
        log(`⚠️ Failed to load picture hashes: ${err.message}`, 'warn');
    }

    // Update hash for this device while preserving other fields
    hashes[deviceSN] = {
        ...hashes[deviceSN],  // Preserve existing fields (e.g., snapshotDatetime)
        hash: hash,
        datetime: new Date().toISOString()
    };

    // Persist updated hashes to disk
    try {
        fs.writeFileSync(PICTURE_HASH_FILE, JSON.stringify(hashes, null, 2), 'utf8');
        log(`💾 Picture hash saved for device ${deviceSN}`, 'debug');
    } catch (err) {
        log(`❌ Failed to save picture hash: ${err.message}`, 'error');
    }

    return {
        hash: hashes[deviceSN].hash,
        datetime: hashes[deviceSN].datetime
    };
}

/**
 * Load Picture Hash
 * Retrieves stored MD5 hash and timestamp for a device snapshot
 * @param {string} deviceSN - Device serial number
 * @returns {Object|null} Object with hash and datetime, or null if not found
 */
function loadPictureHash(deviceSN) {
    try {
        if (fs.existsSync(PICTURE_HASH_FILE)) {
            const hashes = JSON.parse(fs.readFileSync(PICTURE_HASH_FILE, 'utf8'));
            if (hashes[deviceSN]) {
                return {
                    hash: hashes[deviceSN].hash,
                    datetime: hashes[deviceSN].datetime
                };
            }
        }
    } catch (err) {
        log(`❌ Failed to load picture hash: ${err.message}`, 'error');
    }

    return null;
}

/**
 * Save Picture Event Start
 * Remembers when the event of a picture started; valid only for the picture with this hash
 * @param {string} deviceSN - Device serial number
 * @param {string} hash - MD5 hash of the picture
 * @param {string} start - Start as reported by the station (its local time, without time zone)
 */
function savePictureEventStart(deviceSN, hash, start) {
    try {
        const hashes = fs.existsSync(PICTURE_HASH_FILE) ? JSON.parse(fs.readFileSync(PICTURE_HASH_FILE, 'utf8')) : {};
        hashes[deviceSN] = { ...hashes[deviceSN], eventStart: start, eventStartHash: hash };
        fs.writeFileSync(PICTURE_HASH_FILE, JSON.stringify(hashes, null, 2), 'utf8');
    } catch (err) {
        log(`⚠️ Failed to save the event time of ${deviceSN}: ${err.message}`, 'warn');
    }
}

/**
 * Load Picture Event Start
 * @param {string} deviceSN - Device serial number
 * @param {string} hash - MD5 hash of the picture
 * @returns {string|null} Start of the picture's event (local time of the station), null if unknown
 */
function loadPictureEventStart(deviceSN, hash) {
    try {
        const entry = fs.existsSync(PICTURE_HASH_FILE) && JSON.parse(fs.readFileSync(PICTURE_HASH_FILE, 'utf8'))[deviceSN];
        return entry && entry.eventStartHash === hash && entry.eventStart ? entry.eventStart : null;
    } catch (err) {
        log(`⚠️ Failed to load the event time of ${deviceSN}: ${err.message}`, 'warn');
        return null;
    }
}

/**
 * Save Snapshot Datetime
 * Records the timestamp when a snapshot was taken
 * Preserves existing hash and datetime fields
 * @param {string} deviceSN - Device serial number
 */
function saveSnapshotDatetime(deviceSN) {
    let hashes = {};

    // Load existing hashes from disk
    try {
        if (fs.existsSync(PICTURE_HASH_FILE)) {
            hashes = JSON.parse(fs.readFileSync(PICTURE_HASH_FILE, 'utf8'));
        }
    } catch (err) {
        log(`⚠️ Failed to load picture hashes: ${err.message}`, 'warn');
    }

    // Update snapshotDatetime while preserving other fields
    hashes[deviceSN] = {
        ...hashes[deviceSN],  // Preserve existing fields (e.g., hash, datetime)
        snapshotDatetime: new Date().toISOString()
    };

    // Persist updated data to disk
    try {
        fs.writeFileSync(PICTURE_HASH_FILE, JSON.stringify(hashes, null, 2), 'utf8');
        log(`💾 Snapshot datetime saved for device ${deviceSN}`, 'debug');
    } catch (err) {
        log(`❌ Failed to save snapshot datetime: ${err.message}`, 'error');
    }
}

/**
 * Load Snapshot Datetime
 * Retrieves the timestamp of when a snapshot was taken
 * @param {string} deviceSN - Device serial number
 * @returns {string|null} ISO datetime string or null if not found
 */
function loadSnapshotDatetime(deviceSN) {
    try {
        if (fs.existsSync(PICTURE_HASH_FILE)) {
            const hashes = JSON.parse(fs.readFileSync(PICTURE_HASH_FILE, 'utf8'));
            if (hashes[deviceSN] && hashes[deviceSN].snapshotDatetime) {
                return hashes[deviceSN].snapshotDatetime;
            }
        }
    } catch (err) {
        log(`❌ Failed to load snapshot datetime: ${err.message}`, 'error');
    }

    return null;
}

/**
 * Module Exports
 * Exposes utility functions and read-only properties
 */
module.exports = {
    // Configuration management
    loadConfig,
    saveConfig,
    parseCacheLimit,
    parseTranscodingValue,
    DEFAULT_CACHE_MAX_MB,
    parseLiveLimit,
    DEFAULT_LIVE_MAX_MINUTES,

    // Snapshot and hash management
    loadSnapshotFromDisk,
    generateChecksum,
    savePictureHash,
    loadPictureHash,
    savePictureEventStart,
    loadPictureEventStart,
    saveSnapshotDatetime,
    loadSnapshotDatetime,

    // Stream client tracking
    addActiveStreamClient,
    removeActiveStreamClient,
    clearActiveStreamClients,
    getActiveStreamClients,

    // Read-only properties
    get isDev() { return isDev; },
    get dataDir() { return DATA_DIR; },
    get snapshotDir() { return SNAPSHOT_DIR; },
    get logLevel() { return logLevel; },

    // Logging
    log,
    applyLogConfig,
    createSdkLogger,
    getLogBuffer,
    onLog,
    LOG_LEVELS,
    SDK_LOG_LEVELS,
    FFMPEG_LOG_LEVELS
};