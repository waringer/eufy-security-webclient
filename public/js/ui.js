/**
 * UI Controller Module
 * 
 * Manages all user interface interactions, DOM manipulations, and event handlers.
 * Coordinates between WebSocket client, video player, and REST API.
 * 
 * Features:
 * - Device selection and property display
 * - Video streaming controls
 * - PTZ camera controls (presets, pan/tilt)
 * - Browser notifications
 * - Keyboard shortcuts
 * - Status indicators and debug logging
 * 
 * Dependencies: ws-client.js, video.js, main.js
 */

// Global UI state
let presetButtons = null;   // Number of preset position buttons to display
const narrowLayout = window.matchMedia('(max-width: 768px), (max-height: 480px)');   // same condition as in styles.css
const PTZ_REPEAT_MS = 500;  // Time between two steps while a pan / tilt button is held
let ptzRepeatTimer = null;  // Runs while a pan / tilt button is held
let lastDeviceInfo = null   // Last displayed device properties serial number
const localStorageKeyLastDevice = 'eufyWebClientLastDevice';   // Device selected last time

// ============================================================================
// Debug and Initialization
// ============================================================================

/**
 * Initialize UI
 * Sets up all event listeners and initializes UI components
 * Called once on DOMContentLoaded from main.js
 * 
 * Initializes:
 * - Debug tab (based on debug mode)
 * - Keyboard shortcuts (arrow keys, numpad)
 * - Browser notification support check
 * - Connect/config/notification button handlers
 * - Status bar collapse/expand toggle
 * - Device dropdown change handler
 * - Update device button handler
 * - Video start/stop button handler
 */
function uiInit() {
    // Debug tab (client and server log)
    uiInitDebugPanel();
    uiInitKeyboardShortcuts();
    uiConfigInit();
    uiInitPtzPad();
    uiCheckNotificationsSupport();
    themeInit();

    // Connect button: toggle WebSocket connection
    document.getElementById('connect-btn').onclick = function () {
        wsToggleConnection();
    };

    // Config button: open configuration modal
    document.getElementById('config-btn').onclick = function () {
        restGetConfig(uiConfigOpen);
    }

    // Notification button: request browser notification permission
    document.getElementById('notification-btn').onclick = function () {
        uiInitNotifiactions();
    }

    // Device dropdown: load device properties on selection change
    const select = document.getElementById('device-select');
    if (select) {
        select.addEventListener('change', function () {
            const deviceSn = select.value;
            if (deviceSn) {
                // Remember the device for the next start
                try { localStorage.setItem(localStorageKeyLastDevice, deviceSn); } catch (e) { /* storage not available */ }

                // Hide buttons until properties are loaded
                document.getElementById('device-update-btn').style.display = "none";
                document.getElementById('device-video-btn').hidden = true;
                uiChangePositionPresetError(null);

                // Drop the previous device's picture (it must not be reused as event picture)
                uiCleanupDevicePicture();
                document.getElementById('device-picture').replaceChildren();

                // A station shows its cameras instead
                uiOverviewOnDeviceChange(deviceSn);
                uiUpdateBackButton();

                // Event list belongs to the device
                if (typeof uiEventsOnDeviceChange === 'function') uiEventsOnDeviceChange(deviceSn);

                // Fetch device properties and available commands
                eufyDeviceGetProperties(deviceSn);
                eufyDeviceGetCommands(deviceSn);
            }
        });
    }

    // Update device button: refresh device properties
    document.getElementById('device-update-btn').addEventListener('click', function () {
        document.getElementById('device-select').dispatchEvent(new Event('change'));
    });

    // Video button: start/stop livestream
    document.getElementById('device-video-btn').addEventListener('click', function () {
        const videoBtn = document.getElementById('device-video-btn');

        if (videoBtn.className === 'connect') {
            // Start video stream
            uiUpdateDeviceVideo();
            videoStartStream(transcodeServerUrl, document.getElementById('device-select').value, uiGetLensView());
        } else {
            // Stop video stream
            videoStopStream();
            document.getElementById('device-select').dispatchEvent(new Event('change'));
        }
    });
}

/**
 * Initialize Keyboard Shortcuts
 * Sets up keyboard event listeners for PTZ camera control
 * 
 * Shortcuts:
 * - Arrow Keys: Pan/Tilt camera direction
 * - Home: Return to home position
 * - Numpad 1-6: Preset positions
 * 
 * Disabled while a dialog is open (configuration, event popup, login)
 */
function uiInitKeyboardShortcuts() {
    document.addEventListener('keydown', function (event) {
        // Keys belong to an open dialog, e.g. digits typed on the numpad
        if (document.querySelector('dialog[open]')) return;

        switch (event.code) {
            case 'ArrowUp':     // Pan up
                eufyPanAndTilt(uiGetDeviceSn(), 3);
                event.preventDefault();
                break;
            case 'ArrowDown':   // Pan down
                eufyPanAndTilt(uiGetDeviceSn(), 4);
                event.preventDefault();
                break;
            case 'ArrowLeft':   // Pan left
                eufyPanAndTilt(uiGetDeviceSn(), 1);
                event.preventDefault();
                break;
            case 'ArrowRight':  // Pan right
                eufyPanAndTilt(uiGetDeviceSn(), 2);
                event.preventDefault();
                break;
            case 'Home':        // Start Guard/Patrol Mode
                eufyPanAndTilt(uiGetDeviceSn(), 0);
                event.preventDefault();
                break;
            case 'Numpad1':     // Preset position 1
                eufyPresetPosition(uiGetDeviceSn(), 0);
                event.preventDefault();
                break;
            case 'Numpad2':     // Preset position 2
                eufyPresetPosition(uiGetDeviceSn(), 1);
                event.preventDefault();
                break;
            case 'Numpad3':     // Preset position 3
                eufyPresetPosition(uiGetDeviceSn(), 2);
                event.preventDefault();
                break;
            case 'Numpad4':     // Preset position 4
                eufyPresetPosition(uiGetDeviceSn(), 3);
                event.preventDefault();
                break;
            case 'Numpad5':     // Preset position 5
                eufyPresetPosition(uiGetDeviceSn(), 4);
                event.preventDefault();
                break;
            case 'Numpad6':     // Preset position 6
                eufyPresetPosition(uiGetDeviceSn(), 5);
                event.preventDefault();
                break;
        }
    });
}

/**
 * Check Notifications Support
 * Checks browser notification support and permission status
 * Hides notification button if not supported or already granted/denied
 */
function uiCheckNotificationsSupport() {
    const notificationBtn = document.getElementById('notification-btn');

    // Check if browser supports notifications API
    if (!("Notification" in window)) {
        notificationBtn.style.display = 'none';
        return;
    }

    // Hide button based on current permission status
    switch (Notification.permission) {
        case "granted":   // User already granted permission
            notificationBtn.style.display = 'none';
            break;
        case "denied":    // User denied permission
            notificationBtn.style.display = 'none';
            break;
        case "default":   // Permission not yet requested
            notificationBtn.style.display = 'block';
            break;
    }
}

/**
 * Initialize Notifications
 * Requests browser notification permission from user
 * Called when user clicks notification button
 */
function uiInitNotifiactions() {
    // Check if browser supports notifications
    if ("Notification" in window) {
        // Request permission from user
        Notification.requestPermission().then(permission => {
            if (permission === "granted") {
                debugConsoleLog("Notifications permission granted");
            } else if (permission === "denied") {
                debugConsoleLog("Notifications permission denied");
            }

            // Update button visibility
            uiCheckNotificationsSupport();
        });
    }
}

// ============================================================================
// UI State Management
// ============================================================================

/**
 * Reset UI
 * Resets all UI elements to default/empty state
 * Called on connection lost or disconnect
 */
function uiReset() {
    document.getElementById('ws-version').textContent = '';
    document.getElementById('station-sn').textContent = '';
    uiClearDevice();
    uiUpdateConnectButtonState();
    uiShowConfigButton(!!transcodeConfig);
}

/**
 * Clear Device
 * Removes everything that belongs to the selected device
 */
function uiClearDevice() {
    uiOverviewClear();
    document.getElementById('station-version').textContent = '';
    document.getElementById('device-info').replaceChildren();
    document.getElementById('device-picture').replaceChildren();
    document.getElementById('device-select-container').style.display = "none"
    document.getElementById('device-update-btn').style.display = "none"
    document.getElementById('device-video-btn').hidden = true;
    uiUpdateDeviceToolBar(false);
    uiChangePositionPresetError(null);
    lastDeviceInfo = null;
}

/**
 * Show Login Notice
 * Tells above the content why there are no devices, with a button for the next step
 * @param {Object|null} login - Login state { status, message? }; other states than the ones below hide the notice
 */
function uiShowLoginNotice(login) {
    const notices = {
        unconfigured: { text: 'No Eufy account is configured yet.', button: 'Open configuration', action: () => restGetConfig(uiConfigOpen) },
        connecting: { text: 'Connecting to Eufy...' },
        captcha: { text: 'Eufy requires a captcha.', button: 'Enter captcha', action: () => loginShowDialog(login) },
        '2fa': { text: 'Eufy requires a verification code.', button: 'Enter code', action: () => loginShowDialog(login) },
        error: { text: `Eufy login failed: ${(login && login.message) || 'unknown error'}`, button: 'Retry login', action: eufyRetryLogin }
    };
    const notice = login && notices[login.status];
    const button = document.getElementById('login-notice-btn');

    document.getElementById('login-notice').hidden = !notice;
    document.getElementById('login-notice').classList.toggle('error', !!login && login.status === 'error');
    document.getElementById('login-notice-text').textContent = notice ? notice.text : '';
    button.hidden = !notice || !notice.button;
    button.textContent = (notice && notice.button) || '';
    button.onclick = (notice && notice.action) || null;
}

/**
 * Send Browser Notification
 * Shows browser notification if permission is granted
 * @param {string} title - Notification title
 * @param {string} body - Notification body text
 */
function uiSendNotification(title, body) {
    if ("Notification" in window && Notification.permission === "granted") {
        try {
            new Notification(title, {
                body: body,
                requireInteraction: false,
                icon: 'favicon.ico'
            });
            debugConsoleLog("Notification sent:", title, body);
        } catch (e) {
            // Chrome on Android only allows notifications of a service worker
            debugConsoleLog("Notification not possible:", e.message);
        }
    }
}

// ============================================================================
// Status and Connection Info Updates
// ============================================================================

/**
 * Update Eufy WebSocket Version
 * Displays client and server version info in status bar
 * @param {string} clientVersion - @mega-yfue/eufy-sdk version
 * @param {string} serverVersion - webclient server version
 */
function uiUpdateEufyWSVersion(clientVersion, serverVersion) {
    document.getElementById('ws-version').textContent = `Eufy-SDK: ${clientVersion}, Server: ${serverVersion}`;
};

/**
 * Update Station Serial Number
 * Displays station SN in status bar
 * @param {string} stationSn - Station serial number or null to clear
 */
function uiUpdateStationSn(stationSn) {
    document.getElementById('station-sn').textContent = stationSn ? `Station SN: ${stationSn}` : '';
}

/**
 * Update Station Info
 * Displays detailed station information in status bar
 * Shows: Name, Model, IP (the SDK reports no HW/SW version or MAC for stations)
 * @param {Object} props - Station properties object
 */
function uiUpdateStationInfo(props) {
    // Calculate HDD free space percentage
    let hddFreePercent = '';
    if (props.storageInfoHdd && props.storageInfoHdd.disk_size && props.storageInfoHdd.disk_used) {
        const free = props.storageInfoHdd.disk_size - props.storageInfoHdd.disk_used;
        hddFreePercent = Math.round((free / props.storageInfoHdd.disk_size) * 100);
    }

    // Build status line with station details (fields the server does not know are omitted)
    const parts = [
        ['Name', props['$name']],
        ['Model', props['$model']],
        ['IP', props.ipAddress],
        ['HDD free', hddFreePercent !== '' ? hddFreePercent + '%' : ''],
    ].filter(([, value]) => value !== undefined && value !== null && value !== '')
     .map(([label, value]) => `${label}: ${value}`);

    document.getElementById('station-version').textContent = parts.length ? ' | ' + parts.join(' | ') : '';
}

/**
 * Update Connect Button State
 * Changes button text and style based on WebSocket connection status
 */
function uiUpdateConnectButtonState() {
    const connectBtn = document.getElementById('connect-btn');
    const connected = eufyws && eufyws.readyState === WebSocket.OPEN;

    // The button is an icon; the state is shown by its color (class) and tooltip
    if (connected) {
        connectBtn.title = 'Connected - click to disconnect';
        connectBtn.className = 'disconnect';
    } else {
        if (isAutoReconnecting) {
            connectBtn.title = 'Reconnecting...';
            connectBtn.className = 'reconnect';
        } else {
            if (eufyws && eufyws.readyState === WebSocket.CONNECTING) {
                connectBtn.title = 'Connecting...';
                connectBtn.className = 'connecting';
            } else {
                connectBtn.title = 'Disconnected - click to connect';
                connectBtn.className = 'connect';
            }
        }
    }
};

/**
 * Show Config Button
 * Shows or hides configuration button based on config availability
 * @param {boolean} show - True to show button, false to hide
 */
function uiShowConfigButton(show) {
    document.getElementById('config-btn').style.display = show ? 'block' : 'none';
}

/**
 * Update Connection Status
 * Updates status text and color in UI
 * @param {string} text - Status message to display
 * @param {string} color - CSS color for status text (red|orange|darkseagreen|black)
 */
function uiUpdateStatus(text, color = 'black') {
    const statusEl = document.getElementById('connection-status');

    statusEl.textContent = text;
    statusEl.style.color = color;
}

// ============================================================================
// Device Info Display
// ============================================================================

/**
 * Update Device Info Table
 * Replaces device info table with new properties
 * @param {Object} props - Device properties (SDK names, plus '$' device information)
 * @param {Object} meta - Description of the properties (groups, labels, units)
 */
function uiUpdateDeviceInfoTable(props, meta) {
    const current = props['$serialNumber'];
    if (document.getElementById('device-info').children.length === 0 || !current || lastDeviceInfo !== current) {
        // New device (or first load): the table layout comes from the server's description of this device
        lastDeviceInfo = current;
        uiCreatePropertyTable('device-info', meta);
        uiUpdateDeviceProperties(props, true);
    } else {
        uiUpdateDeviceProperties(props, false);
    }
}

// ============================================================================
// Device Selection and Control
// ============================================================================

/**
 * Make Device List
 * Populates device dropdown and auto-selects first device
 * @param {string[]} devices - Array of device serial numbers
 */
function uiMakeDeviceList(devices, names = {}) {
    const selectContainer = document.getElementById('device-select-container');
    const select = document.getElementById('device-select');

    // Clear and rebuild dropdown options (server sends them in a stable order)
    select.replaceChildren();
    devices.forEach(dev => {
        const opt = document.createElement('option');
        opt.value = dev;
        opt.textContent = names[dev] || dev;
        opt.title = dev;
        select.appendChild(opt);
    });

    if (devices.length > 0) {
        selectContainer.style.display = null;

        // Select the device used last time, the first one otherwise, and load it
        let lastDevice = null;
        try { lastDevice = localStorage.getItem(localStorageKeyLastDevice); } catch (e) { /* storage not available */ }
        select.selectedIndex = Math.max(0, devices.indexOf(lastDevice));
        select.dispatchEvent(new Event('change'));
    } else {
        selectContainer.style.display = 'none';
    }
}

/**
 * Select Device
 * Same as choosing the device in the dropdown
 * @param {string} deviceSn - Device serial number
 * @param {boolean} [startLive] - Also start the live video
 */
function uiSelectDevice(deviceSn, startLive = false) {
    const select = document.getElementById('device-select');
    if (select.disabled || !Array.from(select.options).some(option => option.value === deviceSn)) return;
    select.value = deviceSn;
    select.dispatchEvent(new Event('change'));

    // Do not wait for the answer with the commands: reading the presets of a camera can take many seconds.
    // The toolbar is completed when it arrives.
    if (startLive) {
        uiUpdateDeviceToolBar(false);
        uiShowVideoButton(true);
        const videoBtn = document.getElementById('device-video-btn');
        if (videoBtn.className === 'connect') videoBtn.click();
    }
}

/**
 * Button back to the overview of the station, first in the toolbar of every camera an overview shows
 */
function uiUpdateBackButton() {
    document.getElementById('toolbar-back')?.remove();
    const stationSn = uiOverviewStationOf(uiGetDeviceSn());
    if (!stationSn) return;

    const btn = document.createElement('button');
    btn.id = 'toolbar-back';
    btn.type = 'button';
    btn.textContent = '\u2039 Overview';
    btn.title = 'Back to all cameras of the station';
    btn.disabled = document.getElementById('device-select').disabled;
    btn.addEventListener('click', () => {
        uiSetView('live');   // the overview belongs to this view
        uiSelectDevice(stationSn);
    });
    document.getElementById('device-toolbar').prepend(btn);
}

/**
 * Lock Device List
 * Disables device dropdown and refresh button during video streaming
 * (a refresh clears the picture area and rebuilds the toolbar, which would kill the running video)
 * @param {boolean} lock - True to disable, false to enable
 */
function uiLockDeviceList(lock) {
    document.getElementById('device-select').disabled = lock;
    document.getElementById('device-update-btn').disabled = lock;
    const backBtn = document.getElementById('toolbar-back');
    if (backBtn) backBtn.disabled = lock;
}

/**
 * Update Video Button
 * Changes button text and style based on streaming state
 * @param {boolean} playing - True if video is streaming
 */
function uiUpdateVideoButton(playing) {
    const videoBtn = document.getElementById('device-video-btn');
    videoBtn.textContent = playing ? 'Stop Video' : 'Start Video';
    videoBtn.className = playing ? 'disconnect' : 'connect';
}

/**
 * Update Device WiFi RSSI
 * Updates live WiFi signal strength for selected device
 * @param {string} deviceSn - Device serial number
 * @param {number} rssi - WiFi RSSI value in dBm
 */
function uiUpdateDeviceWifiRssi(deviceSn, rssi) {
    if (deviceSn === uiGetDeviceSn()) {
        uiUpdateDeviceProperties({ wifiRssi: rssi }, false);
    }
}

/**
 * Update Device WiFi Signal Level
 * Updates live WiFi signal level (0-4 scale) for selected device
 * @param {string} deviceSn - Device serial number
 * @param {number} signalLevel - WiFi signal level (0-4)
 */
function uiUpdateDeviceWifiSignalLevel(deviceSn, signalLevel) {
    if (deviceSn === uiGetDeviceSn()) {
        uiUpdateDeviceProperties({ wifiSignalLevel: signalLevel }, false);
    }
}

// ============================================================================
// Device Image and Video Display
// ============================================================================

/**
 * Cleanup Device Picture
 * Revokes all blob URLs in device picture container to prevent memory leaks
 * Should be called before replacing image content
 */
function uiCleanupDevicePicture() {
    const picDiv = document.getElementById('device-picture');
    const oldImgs = picDiv.querySelectorAll('img');
    oldImgs.forEach(img => {
        if (img.src.startsWith('blob:')) {
            URL.revokeObjectURL(img.src);
        }
    });
}

/**
 * Extract Event Picture from Existing Blob
 * Attempts to retrieve existing event image data from DOM for reuse
 * Checks both flip-card back side and standalone images
 * @returns {Promise<{data: Array, mime: string}|null>} Event picture object or null if not found
 */
async function uiExtractEventPictureFromBlob() {
    const picDiv = document.getElementById('device-picture');

    // Try to get event image from existing flip card back side OR standalone image
    let existingEventImg = picDiv.querySelector('.flip-card-back img');
    if (!existingEventImg) {
        // No flip card found, try to get standalone event image.
        // A standalone snapshot is not an event image and must not be reused as one.
        existingEventImg = picDiv.querySelector('.device-picture-img[alt="Event Image"]');
    }

    if (existingEventImg && existingEventImg.src.startsWith('blob:')) {
        // Fetch blob data from existing image
        try {
            const response = await fetch(existingEventImg.src);
            const blob = await response.blob();
            const arrayBuffer = await blob.arrayBuffer();
            const eventPicture = {
                data: Array.from(new Uint8Array(arrayBuffer)),
                mime: blob.type || 'image/jpeg'
            };
            debugConsoleLog('Successfully extracted event image from existing blob.');
            return eventPicture;
        } catch (e) {
            debugConsoleLog('Failed to extract event image from blob: ' + e.message);
            return null;
        }
    } else {
        debugConsoleLog('No existing event image blob found.');
        return null;
    }
}

/**
 * Show Picture
 * Displays device picture if available, otherwise requests latest from station
 * Only updates when video is not streaming
 * @param {Object} picture - Picture object with binary data
 */
function uiShowPicture(picture) {
    const videoBtn = document.getElementById('device-video-btn');

    // Only update image when not streaming video
    if (videoBtn.className === 'connect') {
        if (picture) {
            uiUpdateDevicePicture(picture);
        } else {
            // No picture in properties, request latest from station database
            if (stationSn)
                eufyStationDatabaseQueryLatestInfo(stationSn);
        }
    }

    // Show update button
    document.getElementById('device-update-btn').style.display = "block";
}

/**
 * Update Device Picture
 * Converts binary image data to blob URL and displays in UI
 * 
 * Security:
 * - XSS protection: only allows safe image MIME types
 * - Memory management: revokes old blob URLs to prevent leaks
 * 
 * @param {Object} message - Image data object with type and binary data
 */
async function uiUpdateDevicePicture(message) {
    if (message && message.data.data && Array.isArray(message.data.data)) {
        const videoBtn = document.getElementById('device-video-btn');

        // Only update picture when not streaming video
        if (videoBtn.className === 'connect') {
            const pictureMime = uiParseMimeType(message.type);
            const picDiv = document.getElementById('device-picture');

            let eventPicture = null;
            let eventMime = null;
            if (message.isSnapshot) {
                if (!message.eventData) {
                    debugConsoleLog('Snapshot image received without event data, attempting to extract from existing blob.');
                    const extracted = await uiExtractEventPictureFromBlob();
                    if (extracted) {
                        eventPicture = { data: extracted.data };
                        eventMime = extracted.mime;
                    }
                } else {
                    eventPicture = message.eventData;
                    eventMime = uiParseMimeType(message.eventType);
                }
            }

            // Revoke old blob URLs to prevent memory leak
            uiCleanupDevicePicture();

            if (message.isSnapshot) {
                if (eventPicture) {
                    const eventMime = uiParseMimeType(message.eventType);
                    const flipCard = uiShowSnapshot(message.data, eventPicture, pictureMime, eventMime, message.isRecent === 'event');
                    picDiv.replaceChildren(flipCard);
                } else {
                    // Single snapshot image (no event picture available)
                    const eventText = document.createElement('div');
                    eventText.className = 'device-picture-text';
                    eventText.textContent = 'Snapshot Image';

                    const img = document.createElement('img');
                    img.src = URL.createObjectURL(new Blob([new Uint8Array(message.data.data)], { type: pictureMime }));
                    img.alt = 'Snapshot Image';
                    img.className = 'device-picture-img';

                    picDiv.replaceChildren(eventText, img);
                }
            } else {
                // Single event image (no snapshot available)
                const eventText = document.createElement('div');
                eventText.className = 'device-picture-text';
                eventText.textContent = 'Event Image';

                const img = document.createElement('img');
                img.src = URL.createObjectURL(new Blob([new Uint8Array(message.data.data)], { type: pictureMime }));
                img.alt = 'Event Image';
                img.className = 'device-picture-img';

                picDiv.replaceChildren(eventText, img);
            }

        } else {
            // Skip picture update while video is streaming
            debugConsoleLog('Skipping picture update while video is streaming.');
        }
    }
}

/**
 * Parse MIME Type
 * Validates and returns safe image MIME type from type object
 * 
 * Security:
 * - Whitelist validation to prevent XSS attacks
 * - Falls back to 'image/jpeg' if type is invalid or unsafe
 * 
 * @param {Object} type - Type object with mime property
 * @returns {string} Safe MIME type string (e.g., 'image/jpeg')
 */
function uiParseMimeType(type) {
    // Whitelist safe image MIME types to prevent XSS
    let mime = 'image/jpeg';
    if (type && typeof type.mime === 'string') {
        const safeMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/bmp', 'image/webp'];
        if (safeMimes.includes(type.mime.trim().toLowerCase())) {
            mime = type.mime.trim().toLowerCase();
        }
    }
    return mime;
}

/**
 * Show Snapshot with Flip Card
 * Creates interactive flip card UI element displaying snapshot and event images
 * 
 * Features:
 * - 3D flip animation on click
 * - Front side: Video snapshot
 * - Back side: Event image
 * - Converts binary data to blob URLs for display
 * 
 * @param {Object} picture - Snapshot image data object with data array
 * @param {Object} eventData - Event image data object with data array
 * @param {string} pictureType - MIME type for snapshot image
 * @param {string} eventType - MIME type for event image
 * @returns {HTMLElement} Flip card container element ready to append to DOM
 */
function uiShowSnapshot(picture, eventData, pictureType, eventType, isPictureRecent = false) {
    // Create flip card container for snapshot + event image
    const flipCard = document.createElement('div');
    flipCard.className = 'flip-card';

    const flipCardInner = document.createElement('div');
    flipCardInner.className = 'flip-card-inner';

    // Front side: Video Snapshot
    const flipCardFront = document.createElement('div');
    flipCardFront.className = 'flip-card-front';

    const snapshotText = document.createElement('div');
    snapshotText.className = 'device-picture-text';
    snapshotText.textContent = 'Video Snapshot';

    const snapshotImg = document.createElement('img');
    snapshotImg.src = URL.createObjectURL(new Blob([new Uint8Array(picture.data)], { type: pictureType }));
    snapshotImg.alt = 'Video Snapshot';
    snapshotImg.className = 'device-picture-img';

    flipCardFront.appendChild(snapshotText);
    flipCardFront.appendChild(snapshotImg);

    // Back side: Event Image
    const flipCardBack = document.createElement('div');
    flipCardBack.className = 'flip-card-back';

    const eventText = document.createElement('div');
    eventText.className = 'device-picture-text';
    eventText.textContent = 'Event Image';

    const eventImg = document.createElement('img');
    eventImg.src = URL.createObjectURL(new Blob([new Uint8Array(eventData.data)], { type: eventType }));
    eventImg.alt = 'Event Image';
    eventImg.className = 'device-picture-img';

    flipCardBack.appendChild(eventText);
    flipCardBack.appendChild(eventImg);

    // Assemble flip card
    flipCardInner.appendChild(flipCardFront);
    flipCardInner.appendChild(flipCardBack);
    flipCard.appendChild(flipCardInner);

    // Click handler to flip card
    flipCard.addEventListener('click', function () {
        flipCardInner.classList.toggle('flipped');
    });

    if (isPictureRecent) {
        flipCardInner.classList.toggle('flipped');
    }

    return flipCard;
}

/**
 * Update Device Video
 * Creates video element with buffer display for livestream playback
 * Replaces static image with video player interface
 */
function uiUpdateDeviceVideo() {
    const picDiv = document.getElementById('device-picture');

    // The video is shown in the live view
    uiSetView('live');

    // Revoke old blob URLs to prevent memory leak
    uiCleanupDevicePicture();

    // Create video element with controls
    const video = document.createElement('video');
    video.id = 'device-video-video';
    video.controls = true;
    video.autoplay = true;

    // Create buffer size display
    const p = document.getElementById('toolbar-text')
    const strong = document.createElement('strong');
    strong.textContent = 'Buffer:';
    const bufferSpan = document.createElement('span');
    bufferSpan.id = 'device-video-buffer';
    bufferSpan.textContent = '0s';
    p.replaceChildren(strong);
    p.appendChild(bufferSpan);

    // Create error message overlay
    const errorDiv = document.createElement('div');
    errorDiv.id = 'device-video-errorMessage';

    // Replace image with video player interface
    picDiv.replaceChildren(errorDiv, video);
}

// ============================================================================
// PTZ Camera Controls
// ============================================================================

/**
 * Show Video Button
 * Shows or hides livestream start/stop button
 * @param {boolean} show - True to show button, false to hide
 */
function uiShowVideoButton(show) {
    document.getElementById('device-video-btn').hidden = !show;
}

/**
 * Show Position Preset Controls
 * Creates and displays preset position buttons for PTZ camera
 * The buttons are the presets stored on the camera ([{ id, isDefault }]); if the camera did not report them
 * the global presetButtons count is used
 * @param {boolean} showPresets - True to show controls, false to hide
 * @param {Object[]|null} [presets] - Presets stored on the camera
 * @param {Object} [options] - { views: lens ids that can be shown alone, calibrate: the camera can calibrate its motors }
 */
function uiUpdateDeviceToolBar(showPresets, presets, { views = [], calibrate = false } = {}) {
    const toolbarContainer = document.getElementById('device-toolbar');

    // A running video shows its buffer there
    const runningText = isStreaming ? document.getElementById('toolbar-text') : null;

    // The presets may be outside the toolbar (narrow layout), so they are not removed with its content
    uiStopPtz();
    uiPtzError(null);
    document.getElementById('toolbar-presets')?.remove();
    document.getElementById('ptz-panel').hidden = !showPresets;

    // Switch between live view / picture and event list comes first, the video button (static element, keeps its state) next to it
    const videoBtn = document.getElementById('device-video-btn');
    toolbarContainer.replaceChildren(uiCreateViewSwitch(), videoBtn);
    uiUpdateBackButton();

    if (views && views.length > 1) toolbarContainer.appendChild(uiCreateLensSelect(views));

    if (showPresets) {
        // Presets only make sense for the live view, they are hidden in the event list
        const presetBox = document.createElement('div');
        presetBox.id = 'toolbar-presets';
        toolbarContainer.appendChild(presetBox);

        // Add label
        const presetsLabel = document.createElement('span');
        presetsLabel.className = 'preset-label';
        presetsLabel.textContent = 'Preset Position:';
        presetBox.appendChild(presetsLabel);

        // One button per stored preset; without the camera's list the default count is shown
        const known = Array.isArray(presets);
        const entries = known
            ? presets
            : Array.from({ length: presetButtons || 0 }, (_, i) => ({ id: i, isDefault: false }));

        if (known && entries.length === 0) presetsLabel.textContent = 'No presets stored';

        for (const entry of entries) {
            const btn = document.createElement('button');
            btn.value = entry.id;
            btn.textContent = entry.id + 1;  // Display 1-based numbering
            btn.className = 'preset-btn';
            if (entry.isDefault) btn.title = 'Default position';

            // Execute preset position on click
            btn.addEventListener('click', function () {
                const deviceSn = uiGetDeviceSn();
                if (deviceSn && btn.value) {
                    eufyPresetPosition(deviceSn, parseInt(btn.value));
                }
            });

            presetBox.appendChild(btn);
        }
        uiPlacePresets();
    }

    if (calibrate) toolbarContainer.appendChild(uiCreateCalibrateButton());

    const toolbarText = runningText || document.createElement('span');
    toolbarText.id = 'toolbar-text';
    toolbarContainer.appendChild(toolbarText);

    const wifi = document.createElement('div');
    wifi.id = 'device-wifi';
    toolbarContainer.appendChild(wifi);

    const wifiLabel = document.createElement('span');
    wifiLabel.textContent = 'WiFi:';
    wifi.appendChild(wifiLabel);

    const wifiBars = document.createElement('div');
    wifiBars.id = 'device-wifi-bars';
    wifi.appendChild(wifiBars);

    uiUpdateWifiBars();
}

/**
 * Put the presets next to the pan / tilt buttons in the narrow layout, into the toolbar otherwise
 */
function uiPlacePresets() {
    const presetBox = document.getElementById('toolbar-presets');
    if (!presetBox) return;
    if (narrowLayout.matches) document.getElementById('ptz-panel').appendChild(presetBox);
    else (document.getElementById('toolbar-lens') || document.getElementById('device-video-btn')).after(presetBox);
}

/**
 * Pan / tilt buttons of the narrow layout: a tap moves the camera one step, holding repeats the step.
 * The camera only knows steps, so there is nothing to stop on release.
 */
function uiInitPtzPad() {
    const pad = document.getElementById('ptz-pad');

    pad.addEventListener('pointerdown', (e) => {
        const button = e.target.closest('button');
        if (!button || !e.isPrimary || e.button !== 0) return;

        const deviceSn = uiGetDeviceSn();
        const direction = parseInt(button.dataset.direction, 10);
        button.setPointerCapture(e.pointerId);   // the release counts wherever the finger is by then
        uiStopPtz();
        eufyPanAndTilt(deviceSn, direction);
        ptzRepeatTimer = setInterval(() => eufyPanAndTilt(deviceSn, direction), PTZ_REPEAT_MS);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) pad.addEventListener(type, uiStopPtz);
    window.addEventListener('blur', uiStopPtz);
    document.addEventListener('visibilitychange', uiStopPtz);

    // Keyboard and screen readers click without a pointer (detail 0)
    pad.addEventListener('click', (e) => {
        const button = e.target.closest('button');
        if (button && e.detail === 0) eufyPanAndTilt(uiGetDeviceSn(), parseInt(button.dataset.direction, 10));
    });
    pad.addEventListener('contextmenu', (e) => e.preventDefault());   // long press on a phone

    narrowLayout.addEventListener('change', () => {
        uiStopPtz();
        uiPlacePresets();
    });
}

/**
 * Stop repeating the pan / tilt step
 */
function uiStopPtz() {
    clearInterval(ptzRepeatTimer);
    ptzRepeatTimer = null;
}

/**
 * Show whether the last pan / tilt command failed
 * @param {string|null} errorMessage - Error message, or null for success
 */
function uiPtzError(errorMessage) {
    const pad = document.getElementById('ptz-pad');
    pad.classList.toggle('error', !!errorMessage);
    pad.title = errorMessage ? `Moving the camera failed: ${errorMessage}` : '';
    if (errorMessage) uiStopPtz();
}

const lensViews = new Map();    // Device serial -> selected lens ('all' or a lens id)

/**
 * Lens selected for the current device
 * @returns {string|undefined} 'all' or a lens id, undefined if the camera offers no choice (or it is not known yet)
 */
function uiGetLensView() {
    const select = document.getElementById('toolbar-lens-select');
    return select ? select.value : lensViews.get(uiGetDeviceSn());
}

/**
 * Lens selection of a multi-lens camera; a running video restarts with the selected lens
 * @param {number[]} views - Lens ids
 * @returns {HTMLElement} Label with the selection
 */
function uiCreateLensSelect(views) {
    const label = document.createElement('label');
    label.id = 'toolbar-lens';
    label.textContent = 'Lens:';

    const select = document.createElement('select');
    select.id = 'toolbar-lens-select';
    select.add(new Option('All', 'all'));
    views.forEach((id, index) => select.add(new Option(String(index + 1), String(id))));

    const known = lensViews.get(uiGetDeviceSn());
    if (known && Array.from(select.options).some(option => option.value === known)) select.value = known;

    select.addEventListener('change', () => {
        const deviceSn = uiGetDeviceSn();
        lensViews.set(deviceSn, select.value);
        if (!isStreaming) return;

        // Give the server a moment to notice that this client left the old stream
        const view = select.value;
        videoStopStream();
        select.disabled = true;
        setTimeout(() => {
            select.disabled = false;
            if (uiGetDeviceSn() === deviceSn && !isStreaming) videoStartStream(transcodeServerUrl, deviceSn, view);
        }, 1000);
    });

    label.appendChild(select);
    return label;
}

/**
 * Button that calibrates the pan and tilt motors (asks first, the camera moves through its whole range)
 * @returns {HTMLElement} Button
 */
function uiCreateCalibrateButton() {
    const btn = document.createElement('button');
    btn.id = 'toolbar-calibrate';
    btn.textContent = 'Calibrate';
    btn.title = 'Calibrate the pan and tilt motors';
    btn.addEventListener('click', () => {
        const deviceSn = uiGetDeviceSn();
        if (!deviceSn || !confirm('Calibrate the pan and tilt motors? The camera moves while it calibrates.')) return;
        btn.disabled = true;
        eufyCalibrate(deviceSn);
    });
    return btn;
}

/**
 * Result of a calibration command
 * @param {string|null} errorMessage - Error message, or null for success
 */
function uiCalibrateResult(errorMessage) {
    const btn = document.getElementById('toolbar-calibrate');
    if (!btn) return;
    btn.disabled = false;
    btn.classList.toggle('error', !!errorMessage);
    btn.title = errorMessage ? `Calibration failed: ${errorMessage}` : 'Calibrate the pan and tilt motors';
}

/**
 * Change Position Preset Error
 * Updates visual state of preset button to show success/error
 * @param {string|null} errorMessage - Error message to display as tooltip, or null for success
 */
function uiChangePositionPresetError(errorMessage) {
    const isError = !!errorMessage;
    const btn = document.querySelector(`.preset-btn[value="${lastPreset}"]`);
    if (btn) {
        btn.className = isError ? 'preset-btn error' : 'preset-btn';
        btn.title = isError ? errorMessage : '';
    }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Name of a device as shown in the device list
 * @param {string} deviceSn - Device serial number
 * @returns {string} Name, or the serial number if the device is not listed
 */
function uiGetDeviceName(deviceSn) {
    const option = Array.from(document.getElementById('device-select').options).find(entry => entry.value === deviceSn);
    return option ? option.textContent : deviceSn;
}

/**
 * Get Device Serial Number
 * Returns currently selected device SN from dropdown
 * @returns {string|null} Device serial number or null
 */
function uiGetDeviceSn() {
    const select = document.getElementById('device-select');
    return select ? select.value : null;
}
