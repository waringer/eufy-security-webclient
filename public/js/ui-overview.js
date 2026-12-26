// Overview of a station: a tile with the current picture of every camera behind it.
// A click on the picture opens the camera, the play button also starts its live video.

let overviewStations = {};              // Station serial -> serials of its cameras (from start_listening)
let overviewStationSn = null;           // Station whose overview is shown, null = another device is selected
const overviewTiles = new Map();        // Camera serial -> { element, camera, ... }, see uiOverviewCreateTile
let overviewReloadTimer = null;         // Collects several picture updates into one request
let overviewAgeTimer = null;            // Updates the age of the pictures

const OVERVIEW_RELOAD_DELAY_MS = 500;
const OVERVIEW_AGE_INTERVAL_MS = 30000;
const OVERVIEW_HIGHLIGHT_MS = 3000;
const OVERVIEW_LOW_BATTERY = 20;        // percent

/**
 * Set the stations that have an overview
 * @param {Object} stations - Station serial -> serials of its cameras
 */
function uiOverviewSetStations(stations) {
    overviewStations = stations;
}

/**
 * Station whose overview shows a camera
 * @param {string} cameraSn - Camera serial number
 * @returns {string|null} Station serial number or null
 */
function uiOverviewStationOf(cameraSn) {
    return Object.keys(overviewStations).find(stationSn => overviewStations[stationSn].includes(cameraSn)) || null;
}

/**
 * The selected device changed (or is refreshed): show the overview for a station, the device picture otherwise
 * @param {string|null} deviceSn - Serial number of the selected device
 */
function uiOverviewOnDeviceChange(deviceSn) {
    const stationSn = deviceSn && overviewStations[deviceSn] ? deviceSn : null;
    if (stationSn !== overviewStationSn) {
        overviewTiles.clear();
        document.getElementById('station-overview').replaceChildren();
    }

    overviewStationSn = stationSn;
    document.getElementById('station-overview').hidden = !stationSn;
    document.getElementById('device-picture').hidden = !!stationSn;

    clearTimeout(overviewReloadTimer);
    clearInterval(overviewAgeTimer);
    if (stationSn) {
        overviewAgeTimer = setInterval(() => overviewTiles.forEach(uiOverviewUpdateAge), OVERVIEW_AGE_INTERVAL_MS);
        eufyStationGetCameras(stationSn);
    }
}

/**
 * Forget the stations and remove the overview (no connection or no login)
 */
function uiOverviewClear() {
    overviewStations = {};
    uiOverviewOnDeviceChange(null);
}

/**
 * Show the answer of station.get_cameras
 * @param {Object} message - Result message { success, errorCode, result: { serialNumber, cameras } }
 */
function uiOverviewShow(message) {
    const result = message.result || {};
    if (!overviewStationSn || result.serialNumber !== overviewStationSn) return;   // another device was selected meanwhile

    const container = document.getElementById('station-overview');
    if (!message.success) {
        uiDebugLog(`Cameras of the station not available: ${message.errorCode}`);
        if (overviewTiles.size > 0) return;   // keep what is shown
        const text = document.createElement('div');
        text.className = 'events-message';
        text.textContent = `Cameras not available: ${message.errorCode || 'unknown error'}`;
        container.replaceChildren(text);
        return;
    }

    const elements = result.cameras.map(camera => {
        const sn = camera.serialNumber;
        if (!overviewTiles.has(sn)) overviewTiles.set(sn, uiOverviewCreateTile(sn));
        const tile = overviewTiles.get(sn);
        uiOverviewUpdateTile(tile, camera);
        return tile.element;
    });

    // Only touch the container if the tiles changed, otherwise a focused button would lose the focus
    if (elements.length !== container.children.length || elements.some((element, i) => element !== container.children[i])) {
        container.replaceChildren(...elements);
    }
}

/**
 * Create the empty tile of a camera
 * @param {string} sn - Camera serial number
 * @returns {Object} Tile { element, open, name, age, play, battery, wifi, camera }
 */
function uiOverviewCreateTile(sn) {
    const create = (tag, className) => {
        const element = document.createElement(tag);
        element.className = className;
        return element;
    };

    const element = create('div', 'event-item camera-tile');

    const open = create('button', 'event-thumb no-thumb');
    open.type = 'button';
    open.addEventListener('click', () => uiSelectDevice(sn));

    const play = create('button', 'camera-play');
    play.type = 'button';
    play.textContent = '\u25B6\uFE0E';   // text style, not the emoji
    play.addEventListener('click', () => uiSelectDevice(sn, true));

    const name = create('div', 'camera-name');

    const info = create('div', 'camera-info');
    const age = create('span', 'camera-age');
    const battery = create('span', 'camera-battery');
    const wifi = create('span', 'camera-wifi');
    info.append(age, battery, wifi);

    element.append(open, play, name, info);
    return { element, open, name, age, play, battery, wifi, camera: null };
}

/**
 * Show the current data of a camera on its tile
 * @param {Object} tile - Tile
 * @param {Object} camera - Entry of station.get_cameras
 */
function uiOverviewUpdateTile(tile, camera) {
    const known = tile.camera;
    const label = camera.name || camera.serialNumber;
    tile.camera = camera;

    tile.name.textContent = label;
    tile.name.title = label;
    tile.open.title = `Open ${label}`;
    tile.open.setAttribute('aria-label', tile.open.title);
    tile.play.title = `Start live video of ${label}`;
    tile.play.setAttribute('aria-label', tile.play.title);
    tile.play.hidden = !camera.live;

    const version = camera.picture ? camera.picture.version : null;
    const shown = known && known.picture ? known.picture.version : null;
    if (version !== shown) {
        uiOverviewLoadPicture(tile, camera);
        if (known) uiOverviewHighlight(tile);
    }

    uiOverviewUpdateAge(tile);
    uiOverviewUpdateStatus(tile);
}

/**
 * Load the picture of a camera; the old one stays until the new one is there
 */
function uiOverviewLoadPicture(tile, camera) {
    if (!camera.picture) {
        tile.open.replaceChildren();
        tile.open.classList.add('no-thumb');
        return;
    }

    const version = camera.picture.version;
    const isCurrent = () => tile.camera.picture && tile.camera.picture.version === version;
    const img = document.createElement('img');
    img.alt = '';
    img.addEventListener('load', () => {
        if (!isCurrent()) return;
        tile.open.classList.remove('no-thumb');
        tile.open.replaceChildren(img);
    });
    img.addEventListener('error', () => {
        if (!isCurrent()) return;
        tile.camera.picture = null;   // the next answer tries again
        tile.open.replaceChildren();
        tile.open.classList.add('no-thumb');
        uiOverviewUpdateAge(tile);
    });
    img.src = restUrl(`/device-picture/${encodeURIComponent(camera.serialNumber)}?v=${encodeURIComponent(version)}`);
}

/**
 * Mark a tile for a moment: its picture is new
 */
function uiOverviewHighlight(tile) {
    clearTimeout(tile.highlightTimer);
    tile.element.classList.add('updated');
    tile.highlightTimer = setTimeout(() => tile.element.classList.remove('updated'), OVERVIEW_HIGHLIGHT_MS);
}

/**
 * Show how old the picture of a tile is
 */
function uiOverviewUpdateAge(tile) {
    const picture = tile.camera && tile.camera.picture;
    // The station reports "YYYY-MM-DD HH:MM:SS" in its local time, which is taken as the browser's one
    const time = picture && picture.time ? new Date(picture.time.replace(' ', 'T')) : null;
    const valid = !!time && !isNaN(time);

    tile.age.textContent = valid ? uiOverviewFormatAge(Date.now() - time.getTime()) : '';
    tile.age.title = valid ? `${picture.source === 'snapshot' ? 'Video snapshot' : 'Event'}: ${time.toLocaleString()}` : '';
}

/**
 * Age as text, e.g. "5 min ago"
 * @param {number} ms - Age in milliseconds
 */
function uiOverviewFormatAge(ms) {
    const minutes = Math.floor(ms / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
}

/**
 * Show battery and WiFi of a tile, as far as the camera reports them
 */
function uiOverviewUpdateStatus(tile) {
    const { battery, charging, wifiRssi, wifiSignalLevel } = tile.camera;

    const hasBattery = typeof battery === 'number';
    tile.battery.hidden = !hasBattery;
    tile.battery.textContent = hasBattery ? `${charging ? '\u26A1' : '\uD83D\uDD0B'} ${battery}%` : '';
    tile.battery.title = charging ? 'Battery (charging)' : 'Battery';
    tile.battery.classList.toggle('low', hasBattery && battery < OVERVIEW_LOW_BATTERY);

    const isKnown = (value) => value !== undefined && value !== null;
    tile.wifi.hidden = !isKnown(wifiRssi) && !isKnown(wifiSignalLevel);
    tile.wifi.innerHTML = tile.wifi.hidden ? '' : uiMakeWifiBars(wifiSignalLevel, wifiRssi);
    tile.wifi.title = isKnown(wifiRssi) ? `WiFi: ${wifiRssi} dBm` : 'WiFi';
}

/**
 * A camera has a new picture: load the list again if its tile is shown
 * @param {string} deviceSn - Camera serial number
 */
function uiOverviewOnPicture(deviceSn) {
    if (!overviewStationSn || !overviewStations[overviewStationSn].includes(deviceSn)) return;
    clearTimeout(overviewReloadTimer);
    overviewReloadTimer = setTimeout(() => eufyStationGetCameras(overviewStationSn), OVERVIEW_RELOAD_DELAY_MS);
}

/**
 * A property of a device changed: update its tile. Only values the camera had before: the server leaves
 * out the battery of cameras without one, but they may still report a value.
 * @param {string} deviceSn - Device serial number
 * @param {string} name - SDK property name
 * @param {*} value - New value
 */
function uiOverviewOnProperty(deviceSn, name, value) {
    const tile = overviewTiles.get(deviceSn);
    if (!tile || !['battery', 'charging', 'wifiRssi', 'wifiSignalLevel'].includes(name)) return;
    if (tile.camera[name] === undefined) return;
    tile.camera[name] = value;
    uiOverviewUpdateStatus(tile);
}
