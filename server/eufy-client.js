/**
 * Eufy Security Client Module
 *
 * Manages connection to Eufy Security system (via @mega-yfue/eufy-sdk) and provides:
 * - Login handling incl. captcha / 2FA (answered through the web UI)
 * - Device discovery and management
 * - Live streaming control
 * - Event handling and broadcasting
 * - WebSocket API command handlers
 * - Snapshot management and updates
 */

const fs = require('fs');
const path = require('path');
const utils = require('./utils');
const { loadSdk, getSdkVersion } = require('./eufy-sdk');
const { buildDeviceProperties, buildStorageProperties, maskCredentials, plainValue } = require('./property-meta');
const events = require('./events');

const transcode = require('./transcode');
const wsApi = require('./ws-api');

const eufyVersion = getSdkVersion();

// State management
let sdk = null;                             // Loaded SDK module namespace
let eufyClient = null;                      // EufyMega client instance
let loggedIn = false;                       // True once login() resolved with status ok
let loginState = { status: 'connecting' };  // Login progress: unconfigured | connecting | captcha | 2fa | ok | error
let connectAttempt = 0;                     // Counts connects and closes, a login that was overtaken is dropped
let wsEvnentHandlersRegistered = false;     // Flag to prevent duplicate handler registration
let currentStreamingSN = null;              // Serial number of currently streaming device
let activeStream = null;                    // Live stream consumer of the current device
let openBudgetNotice = null;                // Battery budget notice that came while nobody was watching
let currentView = null;                     // Lens id of the current stream, null = all lenses
let streamStart = 0;                        // Counts stream starts and stops, a start that was overtaken is dropped
const stations = new Set();                 // Serial numbers of discovered stations
const devices = new Map();                  // Serial number -> Device (strong refs, the SDK only holds them weakly)
const p2pPaths = new Map();                 // Station serial -> { path: direct|relay|closed|timeout, detail, since }
const relayReady = new Set();               // Stations whose relay answered, connect not logged yet

/**
 * Semantic SDK event -> legacy broadcast event name used by the web UI.
 * Events without a SDK equivalent (alarms, jam, temperature, ...) are not emitted anymore.
 */
const EVENT_NAME_MAP = {
    motion: 'motion detected',
    personDetected: 'person detected',
    cryingDetected: 'crying detected',
    petDetection: 'pet detected',
    vehicleDetected: 'vehicle detected',
    soundDetected: 'sound detected',
    doorbellPress: 'rings',
    packageDelivered: 'package delivered',
    packageStranded: 'packet stranded',
    packageTaken: 'package taken',
    strangerDetected: 'stranger person detected',
};

const EVENT_PICTURE_DIR = path.join(utils.dataDir, 'event-pictures');

// Legacy numeric pan/tilt direction (as sent by the UI) -> SDK PtzDirection
const PTZ_DIRECTIONS = { 1: 'left', 2: 'right', 3: 'up', 4: 'down' };

/**
 * Snapshot Saved Event Handler
 * Triggered when transcode module saves a new snapshot to disk.
 * Loads the snapshot and broadcasts it to all WebSocket clients.
 */
transcode.event.on('snapshotSaved', (deviceSN) => {
    const jpg = utils.loadSnapshotFromDisk(deviceSN);
    if (!jpg) {
        utils.log(`❌ Failed to load snapshot from disk for device: ${deviceSN}`, 'warn');
        return;
    }

    // Broadcast updated snapshot to all WebSocket clients
    wsApi.wsBroadcast({
        "type": "event",
        "event": {
            "source": "device",
            "event": "property changed",
            "serialNumber": deviceSN,
            "name": "picture",
            "value": {
                "data": {
                    "type": "Buffer",
                    "data": Array.from(jpg)
                }, "type": {
                    "ext": "jpg",
                    "mime": "image/jpeg"
                },
                "isSnapshot": true,
                "isRecent": "snapshot"
            }
        }
    });

    utils.log(`📡 Broadcasted snapshot update for device: ${deviceSN}`, 'debug');
});

/**
 * Broadcast helper for device events
 */
function broadcastDeviceEvent(event, serialNumber, extra = {}) {
    wsApi.wsBroadcast({
        type: 'event',
        event: { source: 'device', event, serialNumber, ...extra }
    });
}

/**
 * Broadcast helper for system level events (login dialogs etc.)
 */
function broadcastSystemEvent(event, extra = {}) {
    wsApi.wsBroadcast({
        type: 'event',
        event: { source: 'system', event, ...extra }
    });
}

/**
 * Public login state for the web UI
 * @returns {Object} status plus captcha image / 2FA method when applicable
 */
function getLoginState() {
    return { ...loginState };
}

/**
 * Change the login state and tell the web clients
 * @param {Object} state - status plus captcha image / 2FA method / error message
 */
function setLoginState(state) {
    loginState = state;
    switch (state.status) {
        case 'ok': broadcastSystemEvent('login ok'); break;
        case 'captcha': broadcastSystemEvent('captcha request', { image: state.image }); break;
        case '2fa': broadcastSystemEvent('verify code request', { method: state.method }); break;
        case 'error': broadcastSystemEvent('login error', { message: state.message }); break;
        default: broadcastSystemEvent('login state', { login: getLoginState() }); break;   // unconfigured, connecting
    }
}

/**
 * Connect to Eufy Security System
 * Creates the SDK client and starts the login flow. Captcha / 2FA are answered later
 * through setCaptcha() / setVerifyCode() (web UI).
 * @param {Object} eufyConfig - Configuration object with username, password, country, persistentDir
 */
async function connect(eufyConfig) {
    // The web UI needs the WebSocket in every state: for the setup, captcha / 2FA requests and login errors
    registerWebSocketHandlers();

    // Prevent duplicate connections
    if (eufyClient && isConnected()) {
        utils.log('✓ Eufy client is already connected.', 'warn');
        return;
    }

    const attempt = ++connectAttempt;
    loggedIn = false;

    if (!eufyConfig.username || !eufyConfig.password) {
        utils.log('⚠️ No Eufy account configured - enter it in the configuration dialog of the web UI.', 'warn');
        setLoginState({ status: 'unconfigured' });
        return;
    }

    utils.log('Initializing Eufy Security Client...', 'info');
    setLoginState({ status: 'connecting' });

    try {
        sdk = await loadSdk();
        if (attempt !== connectAttempt) return;

        // Event history and event thumbnails come from the station (not part of the SDK API)
        events.init({
            getClient: () => eufyClient,
            getDevice: (sn) => devices.get(sn) || (eufyClient ? eufyClient.getDevice(sn) : null),
            getInfo: (sn) => deviceInfo.get(sn),
            listDeviceSerials: () => Array.from(deviceInfo.keys()),
            getStationCameras: (sn) => getStationCameras()[sn],
            onRecordingProgress: ({ deviceSn, ...progress }) => broadcastDeviceEvent('recording progress', deviceSn, progress),
            // The picture may be known already, then no picture update follows
            onPictureTime: (sn) => broadcastDeviceEvent('picture time', sn)
        });

        const client = new sdk.EufyMega({
            email: eufyConfig.username,
            password: eufyConfig.password,
            countryCode: eufyConfig.country || 'DE',
            store: new sdk.FileSessionStore(path.join(eufyConfig.persistentDir || utils.dataDir, 'eufy-session.json')),
            logger: utils.createSdkLogger(trackP2pPath),   // filtered by SDK_LOG_LEVEL
        });
        eufyClient = client;
        registerClientEvents(client);

        await handleLoginResult(client, await client.login());
    } catch (error) {
        if (attempt !== connectAttempt) {
            utils.log(`Replaced Eufy login ended: ${error.message}`, 'debug');
            return;
        }
        utils.log('❌ Error during initialization: ' + error.message, 'error');
        setLoginState({ status: 'error', message: error.message });
    }
}

/**
 * Register SDK client level event handlers
 * @param {EufyMega} client - SDK client instance
 */
function registerClientEvents(client) {
    client.on('connect', () => utils.log('🔌 Eufy realtime connection established.', 'debug'));
    client.on('disconnect', () => utils.log('⚠️ Eufy realtime connection closed.', 'warn'));
    client.on('pushConnect', () => utils.log('🔌 Eufy push connection established.', 'debug'));
    client.on('pushDisconnect', () => utils.log('⚠️ Eufy push connection closed.', 'warn'));

    client.on('error', (error) => {
        const message = error && error.message ? error.message : String(error);
        utils.log('❌ Eufy error: ' + message, 'error');

        // "P2P connect timeout for <sn> (relay: <step>)": how far the connect got towards a relay
        const timeout = /^P2P connect timeout for (\S+)(?: \((.+)\))?/.exec(message);
        if (timeout) setP2pPath(timeout[1], 'timeout', timeout[2] || '');
    });

    client.on('p2pClose', (stationSn, reason) => setP2pPath(stationSn, 'closed', reason || ''));

    client.on('sessionExpired', (error) => {
        if (client !== eufyClient) return;   // replaced by a new login
        utils.log('❌ Eufy session expired: ' + (error && error.message ? error.message : error), 'error');
        loggedIn = false;
        stations.clear();
        devices.clear();
        setLoginState({ status: 'error', message: 'Session expired' });
    });

    // Device discovery after the initial listing
    client.on('deviceAdded', (info) => {
        client.getDevice(info.sn).then(device => { if (client === eufyClient) addDevice(device, info); }).catch((error) =>
            utils.log(`❌ Failed to load new device ${info.sn}: ${error.message}`, 'error'));
    });
    client.on('deviceRemoved', (info) => {
        if (client !== eufyClient) return;
        devices.delete(info.sn);
        utils.log(`⚠️ Device removed: ${info.name} (${info.sn})`, 'warn');
    });

    // Catch-all for all semantic device events
    client.on('event', (e) => handleDeviceEvent(e));
}

/**
 * Track over which path a station's P2P session connected (SDK logger tap).
 * The SDK keeps no public state for it after the connect, only its debug lines say it:
 * "[p2p] <sn> RLY_RDY from relay <addr>" right before "[p2p] <sn> connected <addr>" on a relayed connect,
 * "connected" alone on a direct one. If these lines change, the path just stays unknown.
 * @param {string} severity - SDK log severity
 * @param {*} message - First logger argument
 */
function trackP2pPath(severity, message) {
    if (typeof message !== 'string' || !message.startsWith('[p2p] ')) return;

    const relay = /^\[p2p\] (\S+) RLY_RDY from relay/.exec(message);
    if (relay) {
        relayReady.add(relay[1]);
        return;
    }
    const connected = /^\[p2p\] (\S+) connected \S+/.exec(message);
    if (connected) {
        const stationSn = connected[1];
        setP2pPath(stationSn, relayReady.delete(stationSn) ? 'relay' : 'direct');
    }
}

/**
 * Store and announce the P2P path of a station
 * @param {string} stationSn - Station serial number
 * @param {string} path - direct | relay | closed | timeout
 * @param {string} [detail] - Extra information (relay progress of a timeout, reason of a close)
 */
function setP2pPath(stationSn, path, detail = '') {
    const entry = { path, detail, since: Date.now() };
    p2pPaths.set(stationSn, entry);
    if (path === 'direct' || path === 'relay') {
        utils.log(`🔗 P2P session to ${stationSn} connected (${path})`, 'info');
    }
    broadcastSystemEvent('p2p path', { stationSn, ...entry });
}

/**
 * P2P path of all stations seen so far
 * @returns {Array<{stationSn: string, name: string, path: string, detail: string, since: number}>}
 */
function getP2pPaths() {
    return Array.from(p2pPaths, ([stationSn, entry]) => ({ stationSn, name: getDeviceName(stationSn), ...entry }));
}

/**
 * Drive the login state machine
 * @param {EufyMega} client - SDK client the result belongs to
 * @param {Object} result - LoginResult returned by login() / solveCaptcha() / submitVerifyCode()
 */
async function handleLoginResult(client, result) {
    if (client !== eufyClient) return dropClient(client);

    switch (result.status) {
        case sdk.LoginStatus.Ok:
            utils.log('✓ Successfully connected to Eufy!', 'info');
            // Closes the captcha / 2FA dialog while the devices are loading
            if (loginState.status !== 'connecting') setLoginState({ status: 'connecting' });
            try {
                await loadDevices(client);
            } catch (error) {
                if (client !== eufyClient) return dropClient(client);
                utils.log(`❌ Failed to load the devices: ${error.message}`, 'error');
                setLoginState({ status: 'error', message: error.message });
                return;
            }
            if (client !== eufyClient) return dropClient(client);
            if (loginState.status !== 'connecting') return;   // the session expired meanwhile
            loggedIn = true;
            setLoginState({ status: 'ok' });
            break;
        case sdk.LoginStatus.Captcha:
            utils.log('🔐 Eufy requires a captcha - waiting for user input in the web UI.', 'warn');
            setLoginState({ status: 'captcha', image: result.image });
            break;
        case sdk.LoginStatus.TwoFactor:
            utils.log(`🔐 Eufy requires a 2FA code (${result.method}) - waiting for user input in the web UI.`, 'warn');
            setLoginState({ status: '2fa', method: result.method });
            break;
        default:
            throw new Error(`Unexpected login status: ${JSON.stringify(result)}`);
    }
}

/**
 * End a client whose login finished after it was replaced: the SDK starts its realtime connections
 * after every successful login, also after a disconnect()
 * @param {EufyMega} client - Replaced SDK client
 */
async function dropClient(client) {
    utils.log('Dropping a replaced Eufy login.', 'debug');
    try {
        await client.disconnect();
    } catch (error) {
        utils.log(`❌ Closing a replaced Eufy login failed: ${error.message}`, 'warn');
    }
}

/**
 * Submit captcha answer from the web UI
 * @param {string} answer - Captcha text
 */
async function setCaptcha(answer) {
    if (!eufyClient || loginState.status !== 'captcha') throw new Error('No captcha requested');
    const client = eufyClient;
    await handleLoginResult(client, await client.solveCaptcha(answer));
}

/**
 * Submit 2FA verification code from the web UI
 * @param {string} code - Verification code
 */
async function setVerifyCode(code) {
    if (!eufyClient || loginState.status !== '2fa') throw new Error('No verification code requested');
    const client = eufyClient;
    await handleLoginResult(client, await client.submitVerifyCode(code));
}

/**
 * Load all devices of the account after a successful login
 * @param {EufyMega} client - Logged in SDK client; stops when it is replaced
 */
async function loadDevices(client) {
    stations.clear();
    devices.clear();
    for (const info of await client.getDevices()) {
        try {
            const device = await client.getDevice(info.sn);
            if (client !== eufyClient) return;
            addDevice(device, info);
        } catch (error) {
            utils.log(`❌ Failed to load device ${info.sn}: ${error.message}`, 'error');
        }
    }
}

/**
 * Add Device
 * Registers a discovered device and derives its station
 * @param {Device} device - SDK device object
 * @param {Object} [info] - Cloud device info (name, stationSn)
 */
function addDevice(device, info) {
    const sn = device.sn;
    utils.log(`📷 Device found: ${(info && info.name) || ''} (${sn})`, 'debug');
    devices.set(sn, device);
    if (info) deviceInfo.set(sn, info);
    stationSnByDevice.set(sn, (info && info.stationSn) || sn);
    stations.add(stationSnByDevice.get(sn));
}
const stationSnByDevice = new Map();
const deviceInfo = new Map();                 // Serial number -> cloud device info (name, model, stationSn)

/**
 * Device name by serial number (empty if the device has none)
 * @param {string} sn - Device serial number
 * @returns {string} Name or ''
 */
function getDeviceName(sn) {
    const info = deviceInfo.get(sn);
    return (info && info.name) || '';
}

/**
 * Serial numbers of all devices in a stable order: by name (case-insensitive, numbers natural),
 * devices without a name last, ties by serial number. The SDK's own order changes between runs.
 * @returns {string[]} Sorted serial numbers
 */
function getSortedDeviceSerials() {
    return Array.from(devices.keys()).sort((a, b) => {
        const nameA = getDeviceName(a);
        const nameB = getDeviceName(b);
        if (!nameA !== !nameB) return nameA ? -1 : 1;
        return nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true }) || a.localeCompare(b);
    });
}

/**
 * Serial number -> name for all devices that have one
 * @returns {Object} Map of serial number to name
 */
function getDeviceNames() {
    const names = {};
    for (const sn of devices.keys()) {
        const name = getDeviceName(sn);
        if (name) names[sn] = name;
    }
    return names;
}

/**
 * Presets stored on a pan/tilt camera (the camera reports 10 slots, the used ones are "enabled")
 * @param {Device} device - SDK device object with the ptz capability
 * @returns {Promise<Array<{id: number, isDefault: boolean}>|null>} Used presets, null if they cannot be read
 */
async function getStoredPresets(device) {
    const info = deviceInfo.get(device.sn);
    const stationSn = (info && info.stationSn) || device.sn;

    // The station's answer is not tied to the request: two lists in flight at once (two cameras of one
    // station) both get the first answer. So one list at a time per station.
    const previous = presetQueues.get(stationSn) || Promise.resolve();
    const result = previous.catch(() => { }).then(() => readPresets(device));
    presetQueues.set(stationSn, result);
    return result;
}

const presetQueues = new Map();   // station serial -> promise chain of preset list requests

/**
 * Read the preset list of a camera (one request, see getStoredPresets for the queue)
 * @param {Device} device - SDK device object with the ptz capability
 * @returns {Promise<Array<{id: number, isDefault: boolean}>|null>} Used presets, null if they cannot be read
 */
async function readPresets(device) {
    try {
        const ptz = device.ptz && device.ptz();
        const preset = ptz && ptz.preset();
        if (!preset || !preset.list) return null;

        await eufyClient.connectStation(device.sn);
        const list = await Promise.race([
            preset.list(),
            new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), 8000))
        ]);
        return (list || [])
            .filter(p => p.raw && p.raw.enable === 1)
            .map(p => ({ id: p.id, isDefault: p.raw.isdefault === 1 }))
            .sort((a, b) => a.id - b.id);
    } catch (error) {
        utils.log(`Presets of ${device.sn} not readable: ${error.message}`, 'debug');
        return null;
    }
}

/**
 * Get Stored Picture
 * Latest push thumbnail retained by the SDK, in the format of the old 'picture' property
 * @param {Device} device - SDK device object
 * @param {boolean} [fresh] - Skip the persisted fallback (only a picture the SDK holds counts)
 * @returns {Promise<Object|null>} { data: Buffer, type: { ext, mime } } or null if none retained
 */
async function getStoredPicture(device, fresh = false) {
    const file = path.join(EVENT_PICTURE_DIR, `${device.sn}.jpg`);
    const type = { ext: 'jpg', mime: 'image/jpeg' };

    try {
        const camera = device.camera && device.camera();
        if (camera && camera.snapshotStored) {
            const data = await camera.snapshotStored();
            if (data) {
                // The SDK cache lives in memory only - keep the last picture across restarts
                try {
                    fs.mkdirSync(EVENT_PICTURE_DIR, { recursive: true });
                    fs.writeFileSync(file, data);
                } catch (error) {
                    utils.log(`❌ Failed to persist event picture for ${device.sn}: ${error.message}`, 'warn');
                }
                return { data, type };
            }
        }
    } catch (error) {
        // StoredSnapshotUnavailableError: not-observed / pending / download-failed / invalid-image
        utils.log(`No stored picture for device ${device.sn}: ${error.reason || error.message}`, 'debug');
    }

    // Fallback: picture persisted from an earlier event
    if (fresh) return null;
    try {
        if (fs.existsSync(file)) return { data: fs.readFileSync(file), type };
    } catch (error) {
        utils.log(`❌ Failed to read persisted event picture for ${device.sn}: ${error.message}`, 'warn');
    }
    return null;
}

// Picture fingerprint per device, to broadcast each thumbnail only once
const lastPictureHash = new Map();

/**
 * Broadcast the stored picture of a device after a detection event.
 * The thumbnail is downloaded asynchronously after the push arrives, so retry a few times.
 * @param {string} sn - Device serial number
 */
async function broadcastStoredPicture(sn) {
    const device = devices.get(sn);
    if (!device) return;

    // Try the SDK's push thumbnail first; if it does not arrive, ask the station for its newest event
    // (the event is written to the station's history once its recording started)
    for (const delay of [0, 2000, 4000, 8000, 15000, 30000]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));

        let picture = await getStoredPicture(device, true);
        if (!picture && delay >= 8000) {
            try {
                picture = await events.refreshLatestEventPicture(sn);
            } catch (error) {
                utils.log(`No station event picture for ${sn}: ${error.message}`, 'debug');
            }
        }
        if (!picture) continue;

        if (broadcastPicture(sn, picture)) return;
    }
}

/**
 * Broadcast a new event picture of a device (once per distinct image)
 * @param {string} sn - Device serial number
 * @param {Object} picture - { data: Buffer, type: { ext, mime } }
 * @returns {boolean} True if it was sent
 */
function broadcastPicture(sn, picture) {
    const hash = utils.generateChecksum(picture.data);
    if (lastPictureHash.get(sn) === hash) return false;   // still the previous event's image
    lastPictureHash.set(sn, hash);

    broadcastDeviceEvent('property changed', sn, {
        name: 'picture',
        value: checkDevicePictureProperty(sn, picture)
    });
    return true;
}

const pictureLookups = new Set();   // devices whose event picture is being looked up in the background

/**
 * Look up the newest event picture on the station in the background and send it if it is newer than
 * the one the UI got with the properties. Tries again if the station is busy or refuses: right after the
 * login all clients ask at once, and nobody else would ask for the picture later.
 * @param {string} sn - Device serial number
 * @returns {Promise<boolean>} False if the station does not answer or the connection to Eufy is gone
 */
async function refreshEventPictureInBackground(sn) {
    if (pictureLookups.has(sn)) return true;   // its picture is sent to all clients
    pictureLookups.add(sn);
    try {
        for (const delay of [0, 1000, 2000, 4000, 8000, 15000, 30000]) {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            if (!isConnected()) return false;
            try {
                const picture = await events.refreshLatestEventPicture(sn);
                if (picture) broadcastPicture(sn, picture);
                return true;
            } catch (error) {
                utils.log(`No station event picture for ${sn}: ${error.message}`, 'debug');
                if (error.code === 'ETIMEDOUT') return false;   // the station does not answer, do not fill its queue
            }
        }
        return true;
    } finally {
        pictureLookups.delete(sn);
    }
}

/**
 * Handle Device Event
 * Translates SDK semantic events into the event names the web UI knows and broadcasts them
 * @param {Object} e - Semantic event tagged with eventName
 */
function handleDeviceEvent(e) {
    const sn = e.deviceSn;

    switch (e.eventName) {
        case 'propertyChanged': {
            const value = maskCredentials(e.value);
            utils.log(`Property changed on device ${sn} - ${e.property}: ${JSON.stringify(value)}`, 'debug');
            broadcastDeviceEvent('property changed', sn, { name: e.property, value });
            return;
        }
        case 'dogDetected': {
            const name = e.kind === 'lick' ? 'dog lick detected' : e.kind === 'poop' ? 'dog poop detected' : 'dog detected';
            broadcastDeviceEvent(name, sn, { state: true });
            return;
        }
        case 'lockState':
            broadcastDeviceEvent('locked', sn, { state: true });
            return;
        case 'contactState':
            broadcastDeviceEvent('open', sn, { state: e.open === true });
            return;
    }

    const legacyName = EVENT_NAME_MAP[e.eventName];
    if (legacyName) {
        utils.log(`${legacyName} on device ${sn}`, 'debug');
        broadcastDeviceEvent(legacyName, sn, { state: true });
        broadcastStoredPicture(sn).catch(error =>
            utils.log(`❌ Failed to broadcast picture for ${sn}: ${error.message}`, 'error'));
    } else {
        utils.log(`Unmapped Eufy event '${e.eventName}' on device ${sn}`, 'trace');
    }
}

/**
 * Lenses of a camera a live stream can show alone
 * @param {string} serialNumber - Device serial number
 * @returns {number[]} Lens ids, empty if the camera has only one lens or does not report them
 */
function getLensViews(serialNumber) {
    const device = devices.get(serialNumber);
    const camera = device && device.camera && device.camera();
    const views = camera && camera.live && typeof camera.views === 'function' ? camera.views() : null;
    return Array.isArray(views) && views.length > 1 ? views : [];
}

/**
 * Whether a device is streaming (or starting) with another lens than the given one
 * @param {string} serialNumber - Device serial number
 * @param {number|null} view - Lens id, null = all lenses
 * @returns {boolean} True if the running stream shows something else
 */
function isOtherViewStreaming(serialNumber, view) {
    return currentStreamingSN === serialNumber && currentView !== view;
}

/**
 * Start Stream for Device
 * Initiates livestream for specified device serial number
 * Checks connection status and prevents duplicate streams
 * @param {string} serialNumber - Device serial number to start streaming
 * @param {number|null} [view] - Lens id, null = all lenses, undefined = whatever is streaming (else all lenses)
 */
async function startStreamForDevice(serialNumber, view) {
    // Already streaming (or starting) this device
    if (currentStreamingSN === serialNumber && (view === undefined || view === currentView)) {
        utils.log(`ℹ️ Livestream for device ${serialNumber} is already active.`, 'warn');
        // The battery budget ran out while a viewer was reconnecting
        if (openBudgetNotice) openBudgetNotice.extend();
        openBudgetNotice = null;
        return;
    }

    // Verify Eufy client is connected
    if (!isConnected()) {
        await null;   // the caller registers its client after this call, failStreamStart() ends the registered ones
        failStreamStart(serialNumber, 'The server is not connected to the Eufy cloud.');
        return;
    }

    if (currentStreamingSN === serialNumber) {
        // Other lens: the picture changes, so the transcoder has to start over as well
        utils.log(`🔀 Switching the lens of ${serialNumber}`, 'debug');
        transcode.stopTranscoding();
    }

    // Only one stream at a time (single transcoder)
    if (activeStream) stopActiveStream();
    currentStreamingSN = serialNumber;
    currentView = view === undefined ? null : view;
    const start = ++streamStart;

    utils.log(`📲 Starting livestream for device: ${serialNumber}${currentView === null ? '' : ` (lens ${currentView})`}`, 'debug');
    let stream;
    try {
        const device = devices.get(serialNumber) || await eufyClient.getDevice(serialNumber);
        const camera = device.camera && device.camera();
        await null;   // the caller registers its client after this call, failStreamStart() ends the registered ones
        if (start !== streamStart) return;
        if (!camera || !camera.live) {
            failStreamStart(serialNumber, 'This device has no live stream.');
            return;
        }
        stream = await camera.live(currentView === null ? {} : { view: currentView });
    } catch (error) {
        if (start === streamStart) failStreamStart(serialNumber, describeStreamStartError(error), error);
        return;
    }
    if (start !== streamStart) {
        // Stopped or replaced while it was starting
        stream.on('error', () => { });
        stream.stop();
        return;
    }
    activeStream = stream;

    // Coded video configuration (changes mid-session, authority for geometry)
    let videoConfig = { codec: 'h264', width: 0, height: 0 };

    stream.on('video-config', (config) => {
        videoConfig = config;
    });

    stream.on('video', (frame) => {
        utils.log(`📹 Video frame received - Size: ${frame.data.length} bytes`, 'trace');
        // The exit of a previous ffmpeg resets the device name the snapshots are saved under
        transcode.currentDevice = serialNumber;
        transcode.handleVideoData(frame.data, {
            videoCodec: frame.codec === 'h264' ? 'H264' : 'HEVC',
            videoFPS: 0,    // not reported by the SDK
            videoHeight: videoConfig.height || frame.height,
            videoWidth: videoConfig.width || frame.width,
        });
    });

    // Audio codecs the pipeline cannot use, logged once per stream
    const skippedAudioCodecs = new Set();

    stream.on('audio', (frame) => {
        // ffmpeg input is ADTS AAC-LC. AAC-ELD comes as raw access units at 16 kHz, which ffmpeg's
        // native decoder cannot decode (no ELD-480 tables below 24 kHz); G.711 is not supported either.
        if (frame.codec !== 'aac-lc') {
            if (!skippedAudioCodecs.has(frame.codec)) {
                skippedAudioCodecs.add(frame.codec);
                utils.log(`🔇 Audio codec ${frame.codec} of ${serialNumber} is not supported, streaming video only`, 'warn');
            }
            return;
        }
        utils.log(`🎵 Audio frame received - Size: ${frame.data.length} bytes`, 'trace');
        transcode.handleAudioData(frame.data, { audioCodec: 'AAC-LC' });
    });

    stream.on('error', (error) => {
        // The warm-up ended without a first keyframe: the stream will not start, tell the UI why
        if (error && error.name === 'LiveStreamStartError') {
            if (activeStream === stream) stopActiveStream();
            failStreamStart(serialNumber, describeStreamStartError(error), error);
            return;
        }
        utils.log(`❌ Livestream error for ${serialNumber}: ${error && error.message ? error.message : error}`, 'error');
    });

    // Battery cameras: the SDK ends the stream after its battery budget (45 s) unless it is extended.
    // LIVE_MAX_MINUTES (rest.js) limits the stream instead.
    stream.on('budget', (notice) => {
        if (activeStream !== stream) return;
        if (utils.getActiveStreamClients().size === 0) {
            openBudgetNotice = notice;   // a viewer may come back before the SDK ends the stream (10 s)
            return;
        }
        utils.log(`🔋 Extending the battery budget of ${serialNumber}`, 'debug');
        notice.extend();
    });

    stream.on('stop', () => {
        utils.log(`⏹️ Livestream stopped for device: ${serialNumber}`, 'debug');
        if (activeStream !== stream) return; // stopped by us (stop/switch)
        activeStream = null;
        openBudgetNotice = null;

        // Source ended while clients are still watching (e.g. connection issues)
        if (utils.getActiveStreamClients().size !== 0) {
            utils.log('⚠️ Warning: Livestream stopped, but there are still active clients', 'warn');
            transcode.stopTranscoding();

            const currentClients = utils.getActiveStreamClients();
            broadcastSystemEvent('stream_stopped_by_station', { serialNumber });
            currentClients.forEach(client => client.response.end());
        }
        if (currentStreamingSN === serialNumber) currentStreamingSN = null;
    });

    utils.log(`▶️ Livestream started for device: ${serialNumber}`, 'info');
}

/**
 * Readable reason of a failed live stream start
 * @param {Error} error - LiveStreamStartError (reason, stage, timeoutMs), CameraDisabledError or any error
 * @returns {string} Message for the web UI
 */
function describeStreamStartError(error) {
    if (error && error.name === 'CameraDisabledError') return 'The camera is switched off.';
    if (!error || error.name !== 'LiveStreamStartError') return `Live stream could not be started: ${error && error.message ? error.message : error}`;

    const seconds = Math.round((error.timeoutMs || 0) / 1000);
    const within = seconds ? ` within ${seconds}s` : '';
    if (error.reason === 'source-error') return 'The connection to the camera failed before the first picture.';
    if (error.reason === 'source-ended') return 'The camera ended the stream before the first picture.';
    switch (error.stage) {
        case 'awaiting-first-frame': return `The camera did not answer${within} - it may be offline, asleep or out of range.`;
        case 'audio-only': return `The camera sent sound but no picture${within} - it may be switched off.`;
        case 'awaiting-keyframe': return `The camera sent video but no complete picture${within}.`;
        default: return `Live stream could not be started (${error.reason}, ${error.stage}).`;
    }
}

/**
 * A live stream did not start: log it, tell the web UI and end the HTTP clients waiting for it
 * @param {string} serialNumber - Device serial number
 * @param {string} message - Readable reason
 * @param {Error} [error] - Original error (its typed fields go to the log and the UI)
 */
function failStreamStart(serialNumber, message, error) {
    const details = error && error.name === 'LiveStreamStartError'
        ? { reason: error.reason, stage: error.stage, timeoutMs: error.timeoutMs }
        : {};
    utils.log(`❌ Livestream for ${serialNumber} did not start: ${message}` +
        (error ? ` (${error.name}${details.reason ? ` ${details.reason}/${details.stage}` : `: ${error.message}`})` : ''), 'error');

    if (currentStreamingSN === serialNumber) currentStreamingSN = null;
    broadcastSystemEvent('livestream start failed', { serialNumber, message, ...details });

    if (transcode.isTranscoding) transcode.stopTranscoding();
    utils.getActiveStreamClients().forEach(client => {
        if (client.device === serialNumber && !client.response.writableEnded) client.response.end();
    });
}

/**
 * Detach and forget the active livestream consumer
 */
function stopActiveStream() {
    const stream = activeStream;
    activeStream = null;
    openBudgetNotice = null;
    streamStart++;   // also drops a start that is still waiting for the camera
    if (stream) {
        try {
            stream.stop();
        } catch (error) {
            utils.log(`❌ Error stopping livestream: ${error.message}`, 'error');
        }
    }
}

/**
 * Stop Stream for Device
 * Stops active livestream for specified device serial number
 * @param {string} serialNumber - Device serial number to stop streaming
 */
async function stopStreamForDevice(serialNumber) {
    if (currentStreamingSN !== serialNumber) {
        utils.log(`ℹ️ Livestream for device ${serialNumber} is not active, no stop required.`, 'warn');
        return;
    }

    utils.log(`📲 Stopping livestream for device: ${serialNumber}`, 'debug');
    stopActiveStream();
    currentStreamingSN = null;
    utils.log(`⏹️ Livestream stop request sent for device: ${serialNumber}`, 'info');
}

/**
 * Answer to a command that needs the Eufy connection while there is none
 * @param {Object} message - Command message
 * @param {Object} [extra] - Further fields of the result
 * @returns {Object} Failed result message
 */
function notConnected(message, extra = {}) {
    return {
        type: 'result',
        messageId: message.command,
        success: false,
        errorCode: 'Not connected to Eufy',
        result: { serialNumber: message.serialNumber, ...extra }
    };
}

/**
 * Register WebSocket Handlers
 * Registers all WebSocket API command handlers for client communication
 * Prevents duplicate registration
 */
function registerWebSocketHandlers() {
    // Prevent duplicate handler registration
    if (wsEvnentHandlersRegistered) {
        return;
    }

    /**
     * start_listening Command
     * Returns current system state with stations, devices and login state.
     * Successful in every login state, the UI shows what is missing. The devices are listed after the
     * login only: before that the list is incomplete.
     */
    wsApi.registerMessageHandler('start_listening', () => {
        const ready = loginState.status === 'ok';
        return {
            type: 'result',
            messageId: 'start_listening',
            success: true,
            result: {
                state: {
                    client: {
                        version: eufyVersion,
                    },
                    login: getLoginState(),
                    stations: ready ? Array.from(stations) : [],
                    devices: ready ? getSortedDeviceSerials() : [],
                    deviceNames: ready ? getDeviceNames() : {},
                    stationCameras: ready ? getStationCameras() : {}
                }
            }
        };
    });

    /**
     * driver.connect Command
     * Starts the login over with the saved configuration: after an error, or to get a new captcha / 2FA code.
     * Ignored in every other state, so several clients cannot start several logins.
     */
    wsApi.registerMessageHandler('driver.connect', () => {
        if (['error', 'captcha', '2fa'].includes(loginState.status)) {
            utils.log('🔄 New Eufy login requested', 'info');
            close().catch(error => utils.log(`❌ Closing the Eufy connection failed: ${error.message}`, 'warn'));
            connect(utils.loadConfig().EUFY_CONFIG);
        }
        return { type: 'result', messageId: 'driver.connect', success: true, result: { login: getLoginState() } };
    });

    /**
     * driver.set_captcha / driver.set_verify_code Commands
     * Answers for a pending login
     */
    wsApi.registerMessageHandler('driver.set_captcha', async (message) => {
        try {
            await setCaptcha(message.captcha);
            return { type: 'result', messageId: 'driver.set_captcha', success: true, result: { login: getLoginState() } };
        } catch (error) {
            utils.log(`❌ Captcha error: ${error.message}`, 'error');
            return { type: 'result', messageId: 'driver.set_captcha', success: false, errorCode: error.message };
        }
    });

    wsApi.registerMessageHandler('driver.set_verify_code', async (message) => {
        try {
            await setVerifyCode(message.verifyCode);
            return { type: 'result', messageId: 'driver.set_verify_code', success: true, result: { login: getLoginState() } };
        } catch (error) {
            utils.log(`❌ Verify code error: ${error.message}`, 'error');
            return { type: 'result', messageId: 'driver.set_verify_code', success: false, errorCode: error.message };
        }
    });

    /**
     * driver.get_p2p_status Command
     * P2P path (direct / relay) of every station seen so far, for the debug tab
     */
    wsApi.registerMessageHandler('driver.get_p2p_status', () => {
        return { type: 'result', messageId: 'driver.get_p2p_status', success: true, result: { stations: getP2pPaths() } };
    });

    /**
     * station.get_properties Command
     * The SDK has no station objects, but a station is a regular device of the account
     */
    wsApi.registerMessageHandler('station.get_properties', async (message, ws) => {
        const device = devices.get(message.serialNumber);
        const { properties, meta } = device ? buildDeviceProperties(device, deviceInfo.get(device.sn)) : { properties: {}, meta: { groups: [] } };
        return {
            type: 'result',
            messageId: 'station.get_properties',
            success: true,
            result: {
                serialNumber: message.serialNumber,
                properties: properties,
                meta: meta
            }
        };
    });

    /**
     * station.get_cameras Command
     * Cameras behind a station for its overview. The pictures are loaded from /device-picture; newer ones the
     * station knows are looked up afterwards and announced as picture updates.
     */
    wsApi.registerMessageHandler('station.get_cameras', async (message) => {
        if (!isConnected()) return notConnected(message, { cameras: [] });

        const serialNumber = message.serialNumber;
        const serials = getStationCameras()[serialNumber] || [];
        try {
            const cameras = await Promise.all(serials.map(describeCamera));
            refreshStationPictures(serialNumber, serials).catch(error =>
                utils.log(`❌ Picture lookup for station ${serialNumber} failed: ${error.message}`, 'warn'));
            return { type: 'result', messageId: 'station.get_cameras', success: true, result: { serialNumber, cameras } };
        } catch (error) {
            utils.log(`❌ Failed to list the cameras of ${serialNumber}: ${error.message}`, 'error');
            return { type: 'result', messageId: 'station.get_cameras', success: false, errorCode: error.message, result: { serialNumber, cameras: [] } };
        }
    });

    /**
     * station.get_storage Command
     * Storage report of the HomeBase 3 a device belongs to (values of the 'HomeBase Storage' property group)
     */
    wsApi.registerMessageHandler('station.get_storage', async (message) => {
        if (!isConnected()) return notConnected(message);

        const serialNumber = message.serialNumber;
        try {
            const properties = buildStorageProperties(await events.getStorage(serialNumber));
            return { type: 'result', messageId: 'station.get_storage', success: true, result: { serialNumber, properties } };
        } catch (error) {
            utils.log(`❌ Failed to read the storage report for ${serialNumber}: ${error.message}`, 'warn');
            return { type: 'result', messageId: 'station.get_storage', success: false, errorCode: error.message, result: { serialNumber } };
        }
    });

    // Not supported by the SDK yet - answer so the UI does not wait
    ['station.download_image', 'station.database_query_latest_info'].forEach(command => {
        wsApi.registerMessageHandler(command, async () => ({
            type: 'result',
            messageId: command,
            success: false,
            errorCode: 'not supported'
        }));
    });

    /**
     * device.get_properties Command
     * Returns all properties for a specific device
     * Includes special handling for picture property to provide latest snapshot
     */
    wsApi.registerMessageHandler('device.get_properties', async (message) => {
        if (!isConnected()) return notConnected(message);

        const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
        // Plain values under SDK names plus the SDK's description of them (labels, units, enum texts)
        const { properties, meta } = buildDeviceProperties(device, deviceInfo.get(device.sn), events.hasStorageReport(device.sn));

        // Latest event thumbnail retained by the SDK (replaces the old 'picture' property)
        const picture = await getStoredPicture(device);
        if (picture) properties.picture = picture;

        // Check if a newer snapshot is available for picture property
        properties.picture = checkDevicePictureProperty(device.sn, properties.picture);

        // The station may know a newer event than the stored picture; it is sent as a picture update
        if (deviceInfo.has(device.sn) && device.camera && device.camera()) {
            refreshEventPictureInBackground(device.sn);
        }

        return {
            type: 'result',
            messageId: 'device.get_properties',
            success: true,
            result: {
                serialNumber: device.sn,
                properties: properties,
                meta: meta
            }
        };
    });

    /**
     * device.get_events Command
     * Events of one day (default today) from the station's history, newest first.
     * For a station the events of all its cameras.
     * message: { serialNumber, date: 'YYYYMMDD' }
     */
    wsApi.registerMessageHandler('device.get_events', async (message) => {
        if (!isConnected()) return notConnected(message, { date: message.date || null, events: [] });

        try {
            const date = message.date ? String(message.date) : undefined;
            const list = await events.getEvents(message.serialNumber, date);
            return {
                type: 'result',
                messageId: 'device.get_events',
                success: true,
                result: { serialNumber: message.serialNumber, date: date || null, events: list }
            };
        } catch (error) {
            utils.log(`❌ Failed to read events of ${message.serialNumber}: ${error.message}`, 'error');
            return {
                type: 'result',
                messageId: 'device.get_events',
                success: false,
                errorCode: error.message,
                result: { serialNumber: message.serialNumber, date: message.date || null, events: [] }
            };
        }
    });

    /**
     * device.get_commands Command
     * Derives the command names the UI looks for from the device capabilities
     */
    wsApi.registerMessageHandler('device.get_commands', async (message) => {
        if (!isConnected()) return notConnected(message);

        const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
        const commands = [];
        const camera = device.camera && device.camera();
        if (camera && camera.live) commands.push('deviceStartLivestream', 'deviceStopLivestream');
        let presets = null;
        if (device.has && device.has('ptz')) {
            commands.push('devicePanAndTilt', 'devicePresetPosition');
            if (typeof device.ptz().calibrate === 'function') commands.push('deviceCalibrate');
            presets = await getStoredPresets(device);
        }

        return {
            type: 'result',
            messageId: 'device.get_commands',
            success: true,
            result: {
                serialNumber: device.sn,
                commands: commands,
                presets: presets,
                views: getLensViews(device.sn)
            }
        };
    });

    /**
     * device.preset_position Command
     * Moves PTZ camera to a stored preset position
     */
    wsApi.registerMessageHandler('device.preset_position', async (message) => {
        if (!isConnected()) return notConnected(message);

        try {
            const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
            const ptz = device.ptz && device.ptz();
            if (!ptz) throw new Error('not supported');
            // 'preview' sends the command the old client used for these cameras (6035, {value: slot}) and is
            // the one that moves a camera behind a HomeBase; 'goto' (6032) did nothing on a T8425
            const preset = ptz.preset();
            await (preset.preview ? preset.preview(message.position) : preset.goto(message.position));
        } catch (error) {
            utils.log(`❌ Error presetting position for device ${message.serialNumber}: ${error.message}`, 'error');
            return {
                type: "result",
                success: false,
                messageId: "device.preset_position",
                errorCode: error.message,
                value: message.position
            };
        }
        return {
            type: "result",
            success: true,
            messageId: "device.preset_position",
            result: {
                async: true
            }
        };
    });

    /**
     * device.calibrate Command
     * Calibrates the pan and tilt motors of a PTZ camera
     */
    wsApi.registerMessageHandler('device.calibrate', async (message) => {
        if (!isConnected()) return notConnected(message);

        try {
            const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
            const ptz = device.ptz && device.ptz();
            if (!ptz || typeof ptz.calibrate !== 'function') throw new Error('not supported');
            await ptz.calibrate();
            return { type: 'result', messageId: 'device.calibrate', success: true, result: { serialNumber: message.serialNumber } };
        } catch (error) {
            utils.log(`❌ Error calibrating device ${message.serialNumber}: ${error.message}`, 'error');
            return { type: 'result', messageId: 'device.calibrate', success: false, errorCode: error.message, result: { serialNumber: message.serialNumber } };
        }
    });

    /**
     * device.pan_and_tilt Command
     * Controls PTZ camera movement in specified direction
     */
    wsApi.registerMessageHandler('device.pan_and_tilt', async (message) => {
        if (!isConnected()) return notConnected(message);

        try {
            const device = devices.get(message.serialNumber) || await eufyClient.getDevice(message.serialNumber);
            const ptz = device.ptz && device.ptz();
            if (!ptz) throw new Error('not supported');
            // UI sends the legacy numeric directions (1=left, 2=right, 3=up, 4=down)
            const direction = PTZ_DIRECTIONS[message.direction];
            if (!direction) throw new Error('unsupported direction');
            await ptz.rotate(direction);
        } catch (error) {
            utils.log(`❌ Error moving device ${message.serialNumber}: ${error.message}`, 'error');
            return {
                type: "result",
                success: false,
                messageId: "device.pan_and_tilt",
                errorCode: error.message
            };
        }
        return {
            type: "result",
            success: true,
            messageId: "device.pan_and_tilt",
            result: {
                async: true
            }
        };
    });

    wsEvnentHandlersRegistered = true;
    utils.log('📝 Eufy WebSocket handlers registered', 'debug');
}

/**
 * Select Picture
 * Decides whether the event picture or the snapshot of the last video is the newer picture of a camera
 * @param {string} deviceSN - Device serial number
 * @param {Object|null} picture - Event picture { data: Buffer, type } or null
 * @returns {{source: string, data: Buffer, hash: string, time: string|null, snapshot: Buffer|null}|null}
 *          source: 'event' | 'snapshot'; time: ISO time, or local time of the station without time zone;
 *          snapshot: the snapshot, also if the event picture is newer; null if there is no picture at all
 */
function selectPicture(deviceSN, picture) {
    const snapshotTime = utils.loadSnapshotDatetime(deviceSN);

    // No event picture (e.g. after a restart, the SDK keeps them in memory only):
    // fall back to the latest snapshot saved from a video stream
    if (!picture || !picture.data) {
        const snapshot = utils.loadSnapshotFromDisk(deviceSN);
        return snapshot && { source: 'snapshot', data: snapshot, hash: utils.generateChecksum(snapshot), time: snapshotTime, snapshot };
    }

    // Remember when this picture was seen first
    const hash = utils.generateChecksum(picture.data);
    let stored = utils.loadPictureHash(deviceSN);
    if (!stored || stored.hash !== hash) {
        utils.log(`🆕 New event picture for device ${deviceSN}`, 'debug');
        stored = utils.savePictureHash(deviceSN, hash);
    }

    const snapshot = snapshotTime ? utils.loadSnapshotFromDisk(deviceSN) : null;
    if (snapshot && new Date(stored.datetime) < new Date(snapshotTime)) {
        return { source: 'snapshot', data: snapshot, hash: utils.generateChecksum(snapshot), time: snapshotTime, snapshot };
    }
    return { source: 'event', data: picture.data, hash, time: utils.loadPictureEventStart(deviceSN, hash) || stored.datetime, snapshot };
}

/**
 * Check Device Picture Property
 * Adds the video snapshot to the event picture of a device and tells which of them is newer
 * @param {string} deviceSN - Device serial number
 * @param {Object} properties - Current picture properties
 * @returns {Object} Updated picture properties or original if there is no snapshot
 */
function checkDevicePictureProperty(deviceSN, properties) {
    try {
        const selected = selectPicture(deviceSN, properties);
        if (selected && selected.snapshot) {
            const result = {
                "data": {
                    "type": "Buffer",
                    "data": Array.from(selected.snapshot)
                },
                "type": {
                    "ext": "jpg",
                    "mime": "image/jpeg"
                },
                "isSnapshot": true,
                "isRecent": selected.source
            };
            if (properties && properties.data) {
                result.eventData = {
                    "type": "Buffer",
                    "data": Array.from(properties.data)
                };
                result.eventType = {
                    "ext": properties.type.ext,
                    "mime": properties.type.mime
                };
            }
            return result;
        }
        if (properties && properties.data) properties.isSnapshot = false;
    } catch (error) {
        utils.log(`❌ Error checking picture property for device ${deviceSN}: ${error.message}`, 'error');
    }

    return properties;
}

/**
 * Current picture of a camera (event picture or snapshot, whichever is newer)
 * @param {string} sn - Device serial number
 * @returns {Promise<Buffer|null>} JPEG, null if the device is unknown or has no picture
 */
async function getDevicePicture(sn) {
    const device = devices.get(sn);
    if (!device) return null;
    const selected = selectPicture(sn, await getStoredPicture(device));
    return selected && selected.data;
}

/**
 * Whether a device is a camera
 * @param {Device} [device] - SDK device object
 * @returns {boolean} True for cameras
 */
function isCamera(device) {
    return !!(device && device.camera && device.camera());
}

/**
 * Cameras behind each station. Cameras without a station (their own station) are not listed.
 * @returns {Object} Station serial -> camera serials in the order of the device list
 */
function getStationCameras() {
    const result = {};
    for (const sn of getSortedDeviceSerials()) {
        const stationSn = stationSnByDevice.get(sn);
        const station = devices.get(stationSn);
        if (stationSn === sn || !station || isCamera(station) || !isCamera(devices.get(sn))) continue;
        (result[stationSn] = result[stationSn] || []).push(sn);
    }
    return result;
}

/**
 * What the station overview shows of a camera
 * @param {string} sn - Device serial number
 * @returns {Promise<Object>} { serialNumber, name, live, picture, battery?, charging?, wifiRssi?, wifiSignalLevel? }
 */
async function describeCamera(sn) {
    const device = devices.get(sn);
    const properties = device.getProperties() || {};
    const battery = device.battery && device.battery();   // knows which cameras have no cell
    const selected = selectPicture(sn, await getStoredPicture(device));
    return {
        serialNumber: sn,
        name: getDeviceName(sn),
        live: !!device.camera().live,
        picture: selected && { version: selected.hash, time: selected.time, source: selected.source },
        battery: battery ? battery.level : undefined,
        charging: battery ? battery.charging : undefined,
        wifiRssi: plainValue(properties.wifiRssi),
        wifiSignalLevel: plainValue(properties.wifiSignalLevel)
    };
}

const STATION_LOOKUP_INTERVAL_MS = 5 * 60000;
const stationLookups = new Map();   // station serial -> time of the last picture lookup for all its cameras

/**
 * Look up the newest event pictures of all cameras of a station in the background. One camera after the other:
 * the station answers one request at a time, and requests of the user get their turn in between.
 * @param {string} stationSn - Station serial number
 * @param {string[]} cameras - Camera serial numbers
 */
async function refreshStationPictures(stationSn, cameras) {
    if (Date.now() - (stationLookups.get(stationSn) || 0) < STATION_LOOKUP_INTERVAL_MS) return;
    stationLookups.set(stationSn, Date.now());
    for (const sn of cameras) {
        if (!await refreshEventPictureInBackground(sn)) {
            stationLookups.delete(stationSn);   // not finished, the next request tries again
            return;
        }
    }
}

/**
 * Is Connected
 * Checks if Eufy client is logged in
 * @returns {boolean} True if connected, false otherwise
 */
function isConnected() {
    return !!eufyClient && loggedIn && eufyClient.loggedIn;
}

/**
 * Close Connection
 * Gracefully closes connection to Eufy Security system
 * @returns {Promise} Promise that resolves when connection is closed
 */
async function close() {
    connectAttempt++;   // drops a login that is still running
    if (eufyClient) {
        utils.log('Closing connection to Eufy...', 'info');
        stopActiveStream();
        currentStreamingSN = null;
        loggedIn = false;
        loginState = { status: 'connecting' };   // not sent: connect() or the end of the process follows
        stations.clear();
        devices.clear();
        stationLookups.clear();
        const client = eufyClient;
        eufyClient = null;
        return await client.disconnect();
    } else {
        utils.log('Eufy client is not initialized.', 'warn');
        return Promise.resolve();
    }
}

/**
 * Module Exports
 * Exposes Eufy client management functions
 */
module.exports = {
    connect,
    isConnected,
    getLoginState,
    setCaptcha,
    setVerifyCode,
    getLensViews,
    isOtherViewStreaming,
    startStreamForDevice,
    stopStreamForDevice,
    getDevicePicture,
    getEventThumbnail: (recordId) => events.getThumbnail(recordId),
    getEventCropPicture: (pictureId) => events.getCropPicture(pictureId),
    getEventRecording: (recordId, original) => events.getRecording(recordId, original),
    close
};
