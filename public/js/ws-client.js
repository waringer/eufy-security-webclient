/**
 * WebSocket Client for Eufy Security
 * 
 * Manages bidirectional WebSocket communication with Eufy Security WebSocket server.
 * Handles device discovery, property queries, command execution, and real-time events.
 * 
 * The message format (start_listening, device.*, station.*, event messages) follows eufy-security-ws
 * (https://github.com/bropat/eufy-security-ws/). This project's own server (server/eufy-client.js) implements
 * the subset it needs and adds device.get_events and the driver.* login commands.
 * 
 * Dependencies: ui.js, main.js
 */

// WebSocket connection state
let eufywsUrl;                      // WebSocket server URL (set from main.js)
let eufyws;                         // Active WebSocket connection instance
let stationSn = null;               // Currently connected station serial number
let lastPreset = null;              // Last executed preset position number
let pathToDeviceSnMap = [];         // Cache for image path to device SN mapping
let pendingImageRequest = null;     // Queued image request awaiting database query
let userDisconnectedWs = false;     // Flag to prevent auto-reconnect after manual disconnect
let isAutoReconnecting = false;     // Flag indicating if auto-reconnect is in progress
let wsOpened = false;               // True once the current connection was established
let wsFailures = 0;                 // Reconnect waits since the last working connection
let wsCheckedRetry = false;         // The server answered the check, but refused the connection right after it
let wsReconnectTimer = null;        // Countdown to the next attempt
let wsReconnectRun = 0;             // Counts attempts, the answer to an overtaken server check is dropped

const WS_RECONNECT_MIN_S = 5;       // First wait, doubled with every failure
const WS_RECONNECT_MAX_S = 60;

// ============================================================================
// General WebSocket Functions
// ============================================================================

/**
 * Toggle WebSocket Connection
 * Connects if disconnected, disconnects if connected, cancels a running auto-reconnect
 */
function wsToggleConnection() {
    if (isAutoReconnecting || (eufyws && eufyws.readyState === WebSocket.OPEN)) {
        debugConsoleLog('Disconnecting WebSocket as per user request...');
        wsDisconnect();
    } else if (!eufyws) {
        debugConsoleLog('Connecting WebSocket as per user request...');
        wsFailures = 0;
        wsConnect();
    } else {
        debugConsoleLog('WebSocket is connecting or closing, please wait...');
    }
}

/**
 * Establish WebSocket Connection
 * Creates new WebSocket instance and attaches event handlers
 */
function wsConnect() {
    wsStopReconnect();
    userDisconnectedWs = false;
    wsOpened = false;
    eufyws = new WebSocket(eufywsUrl);

    // Attach WebSocket lifecycle handlers
    eufyws.onopen = wsConnected;
    eufyws.onmessage = wsMessage;
    eufyws.onclose = wsDisconnected;
    eufyws.onerror = wsError;

    uiUpdateStatus('Connecting...', 'orange');
    uiUpdateConnectButtonState();
}

/**
 * Disconnect WebSocket
 * Closes the connection or cancels the auto-reconnect, and stops any active video stream
 */
function wsDisconnect() {
    userDisconnectedWs = true;  // Prevent auto-reconnect
    isAutoReconnecting = false;
    wsStopReconnect();
    if (eufyws) eufyws.close();
    else uiUpdateStatus('Not connected', 'red');
    videoStopStream();          // Stop livestream if active
    uiUpdateConnectButtonState();
}

/**
 * Drop the countdown and a running server check
 */
function wsStopReconnect() {
    wsReconnectRun++;
    clearInterval(wsReconnectTimer);
    wsReconnectTimer = null;
}

/**
 * Connect again after a wait, with a countdown in the status bar
 * @param {string} reason - Why there is no connection
 * @param {number} [seconds] - Wait, by default 5 s, doubled with every failure up to 60 s
 */
function wsScheduleReconnect(reason, seconds) {
    wsStopReconnect();
    let countdown = seconds || Math.min(WS_RECONNECT_MIN_S * 2 ** wsFailures, WS_RECONNECT_MAX_S);
    wsFailures++;

    const show = () => uiUpdateStatus(`${reason} - reconnecting in ${countdown} seconds...`, 'orange');
    show();
    wsReconnectTimer = setInterval(() => {
        countdown--;
        if (countdown > 0) show();
        else wsConnect();
    }, 1000);
}

/**
 * The connection was not established. Browsers do not tell why, so ask the server over HTTP and decide
 * whether another attempt makes sense. With a login the request also renews the session cookie, which a
 * restart of the server makes invalid.
 */
async function wsCheckServer() {
    wsStopReconnect();
    const run = wsReconnectRun;
    uiUpdateStatus('Connecting...', 'orange');

    let status = 0;
    try {
        status = (await fetch(restUrl('/config'), { cache: 'no-store' })).status;
    } catch (err) {
        debugConsoleLog('Server check failed:', err);
    }
    if (run !== wsReconnectRun) return;   // the user connected or cancelled meanwhile

    if (status === 200 && !wsCheckedRetry) {
        wsCheckedRetry = true;
        return wsConnect();
    }
    if (status !== 200) wsCheckedRetry = false;

    switch (status) {
        case 200:
            uiDebugLog('The server answers, but the WebSocket connection is refused. Behind a reverse proxy: forward WebSockets and the Host header, or set ALLOWED_ORIGINS.');
            wsScheduleReconnect('WebSocket refused (check reverse proxy / ALLOWED_ORIGINS)');
            break;
        case 401:   // Trying again would only be refused again
            isAutoReconnecting = false;
            uiUpdateStatus('Login required - click \u23FB to try again', 'red');
            uiUpdateConnectButtonState();
            break;
        case 429:
            wsScheduleReconnect('Too many failed logins', WS_RECONNECT_MAX_S);
            break;
        default:
            wsScheduleReconnect(status ? `Server error (HTTP ${status})` : 'Server not reachable');
            break;
    }
}

/**
 * Send WebSocket Message
 * Sends data if connection is open, otherwise silently fails
 * @param {string} data - JSON string to send
 */
function wsSend(data) {
    if (eufyws && eufyws.readyState === WebSocket.OPEN) {
        eufyws.send(data);
    }
}

/**
 * WebSocket Connected Handler
 * Called when connection is successfully established
 */
function wsConnected() {
    wsOpened = true;
    isAutoReconnecting = false;
    if (!transcodeConfig && wsFailures > 0) restGetConfig();   // the server was not reachable when the page was loaded
    uiUpdateStatus('Connected', 'orange');
    uiReset();
    uiDebugOnConnect();   // re-subscribe to the server log if the debug tab is open
}

/**
 * WebSocket Disconnected Handler
 * Implements auto-reconnect logic for unintended disconnects
 */
function wsDisconnected() {
    eufyws = null;
    stationSn = null;
    isAutoReconnecting = !userDisconnectedWs;
    loginUpdate(null);    // an answer to a captcha / 2FA request could not be sent
    uiReset();
    if (typeof uiEventsOnDisconnect === 'function') uiEventsOnDisconnect();

    if (userDisconnectedWs) uiUpdateStatus('Not connected', 'red');
    else if (wsOpened) wsScheduleReconnect('Connection lost');
    else wsCheckServer();
}

/**
 * WebSocket Error Handler
 * The browser gives no details; the close event that always follows decides what to do
 * @param {Event} err - Error event from WebSocket
 */
function wsError(err) {
    uiDebugLog('WebSocket connection error');
    debugConsoleLog('WebSocket error:', err);
}

/**
 * WebSocket Message Handler
 * Parses incoming messages and dispatches to appropriate handlers
 * @param {MessageEvent} event - Message event with JSON data
 */
function wsMessage(event) {
    try {
        const data = JSON.parse(event.data);
        // Server log lines go to the debug tab only, not additionally to the console
        if (data.type !== 'log') debugConsoleLog('Message received:', event.data);

        // Route message by type to specialized handlers
        switch (data.type) {
            case 'log':
                uiDebugServerLog(data.entries, data.reset);  // Server log (debug tab)
                break;
            case 'version':
                eufyParseVersionMessage(data);  // Server version info
                break;
            case 'result':
                eufyParseResultMessage(data);   // Command responses
                break;
            case 'event':
                eufyParseEventMessage(data);    // Real-time events
                break;
            default:
                debugConsoleLog('Unknown message type:', data.type);
                uiDebugLog('Unknown message type:' + data.type);
                uiDebugLog(JSON.stringify(data, null, 2));
        }
    } catch (e) {
        console.error('Error processing message:', e);
        uiDebugLog('Internal Error while processing messsage:');
        uiDebugLog(event.data);
        uiDebugLog(e.toString());
    }
}

// ============================================================================
// Eufy Protocol Message Handlers
// ============================================================================

/**
 * Parse Version Message
 * Handles initial version handshake and starts listening
 * @param {Object} data - Version message with client/server versions
 */
function eufyParseVersionMessage(data) {
    wsFailures = 0;             // the connection works
    wsCheckedRetry = false;
    uiUpdateEufyWSVersion(data.clientVersion, data.serverVersion, 0, 0);
    eufyStartListening();  // Begin receiving device events
}

/**
 * Parse Result Message
 * Handles responses to client commands (get_properties, preset_position, etc.)
 * @param {Object} message - Result message with messageId and success/error fields
 */
function eufyParseResultMessage(message) {
    switch (message.messageId) {
        case 'start_listening':  // Initial connection established
            if (message.success && message.result && message.result.state) {
                uiDebugLog('Listening started successfully.');

                // The devices follow with the event 'login ok' if the login is not finished on the server
                loginUpdate(message.result.state.login);
                if (message.result.state.login?.status !== 'ok') break;

                // Extract station SN (assumes single station setup)
                const stations = message.result.state.stations;
                stationSn = Array.isArray(stations) && stations.length > 0 ? stations[0] : '';
                uiUpdateStationSn(stationSn);

                // Load station properties automatically
                if (stationSn)
                    eufyStationGetProperties(stationSn);

                uiOverviewSetStations(message.result.state.stationCameras || {});

                // Populate device dropdown with discovered devices
                uiMakeDeviceList(message.result.state.devices || [], message.result.state.deviceNames || {});
            } else {
                // Connection failed
                uiUpdateStatus('Listening error', 'red');
                uiDebugLog('Listening error: ' + (message.error || ''));
                uiUpdateStationSn(null);
                uiMakeDeviceList([]);
            }
            break;
        case 'driver.set_captcha':      // Captcha / 2FA answers
        case 'driver.set_verify_code':
            if (message.success) {
                loginUpdate(message.result && message.result.login);
            } else {
                document.getElementById('login-error').textContent = message.errorCode || 'Unknown error';
            }
            break;

        case 'driver.connect':  // New login after an error, its progress is sent as events
            break;

        case 'device.get_properties':  // Device property response
            if (!message.result || !message.result.properties) {
                uiDebugLog(`Properties not available: ${message.errorCode || message.error}`);
                break;
            }
            if (message.result && message.result.properties &&
                message.result.serialNumber === uiGetDeviceSn()) {
                const props = message.result.properties;

                // Update UI with device properties
                uiUpdateDeviceInfoTable(props, message.result.meta);
                uiShowPicture(props.picture);

                // The storage report is read from the station, its values follow when it answered
                if (message.result.meta && message.result.meta.groups.some(group => group.id === 'homebase-storage')) {
                    eufyStationGetStorage(message.result.serialNumber);
                }
            }

            // Hide binary data from debug log to prevent flooding.
            // Log a copy: the picture is processed asynchronously and must keep its data.
            const logResult = { ...message.result, properties: { ...message.result.properties } };
            const logPicture = logResult.properties.picture;
            if (logPicture) {
                logResult.properties.picture = { ...logPicture };
                if (logPicture.data)
                    logResult.properties.picture.data = { ...logPicture.data, data: '[Binary Data Hidden]' };
                if (logPicture.eventData)
                    logResult.properties.picture.eventData = { ...logPicture.eventData, data: '[Binary Data Hidden]' };
            }

            uiDebugLog(`Properties for device ${message.result.serialNumber}:`);
            uiDebugLog(JSON.stringify(logResult, null, 2));
            break;

        case 'device.get_events':  // Events of one day from the station's history
            uiEventsShow(message);
            break;

        case 'driver.get_p2p_status':  // P2P path of all stations (debug tab)
            if (message.success && message.result) uiDebugShowP2pPaths(message.result.stations);
            break;

        case 'device.get_commands':  // Available device commands
            if (message.result && message.result.serialNumber === uiGetDeviceSn()) {
                if (Array.isArray(message.result.commands)) {
                    // Show/hide UI controls based on device capabilities
                    uiShowVideoButton(message.result.commands.includes('deviceStartLivestream'));
                    uiUpdateDeviceToolBar(message.result.commands.includes('devicePresetPosition'), message.result.presets, {
                        views: message.result.views,
                        calibrate: message.result.commands.includes('deviceCalibrate')
                    });
                }
            }
            break;

        case 'station.get_properties':  // Station property response
            if (message.result && message.result.properties)
                uiUpdateStationInfo(message.result.properties);

            uiDebugLog(`Properties for station ${message.result.serialNumber}:`);
            uiDebugLog(JSON.stringify(message.result, null, 2));
            break;

        case 'station.get_cameras':  // Cameras of the station overview
            uiOverviewShow(message);
            break;

        case 'station.get_storage':  // Storage report of the HomeBase
            if (!message.success) {
                uiDebugLog(`Storage report not available: ${message.errorCode}`);
            } else if (message.result.serialNumber === uiGetDeviceSn()) {
                uiUpdateDeviceProperties(message.result.properties);
            }
            break;

        case 'station.database_query_latest_info':  // Database query result
            // Handled via event message 'database query latest'
            break;

        case 'station.download_image':  // Image download result
            // Handled via event message 'image downloaded'
            break;

        case 'device.preset_position':  // Preset position command result  // Preset position command result
            if (message.success) {
                uiChangePositionPresetError(null);
                uiDebugLog('Preset position command sent successfully.');
            } else {
                uiChangePositionPresetError(message.errorCode || 'Unknown error');
                uiDebugLog(`Error sending preset position command. Error: ${message.errorCode}`);
            }
            break;

        case 'device.calibrate':  // Pan/tilt calibration result
            if (message.result && message.result.serialNumber === uiGetDeviceSn()) {
                uiCalibrateResult(message.success ? null : message.errorCode || 'Unknown error');
            }
            uiDebugLog(message.success ? 'Calibration command sent successfully.' : `Calibration failed: ${message.errorCode}`);
            break;

        case 'device.pan_and_tilt':  // Pan/tilt command result
            uiPtzError(message.success ? null : message.errorCode || 'unknown error');
            break;

        default:
            debugConsoleLog('Unknown result messageId:', message.messageId);
            break;
    }
}

/**
 * Parse Event Message
 * Handles real-time events from devices/stations (motion detection, images, etc.)
 * @param {Object} message - Event message with event type and data
 */
function eufyParseEventMessage(message) {
    switch (message.event.event) {
        case 'database query latest': {  // Latest image metadata from station database
            // Cache path-to-deviceSn mapping for image download matching
            if (Array.isArray(message.event.data)) {
                pathToDeviceSnMap = message.event.data.map(d => ({
                    deviceSn: d.device_sn,
                    cropLocalPath: d.crop_local_path
                }));
            }

            // Process pending image request if waiting for database query
            if (pendingImageRequest) {
                console.log('Processing pending image request after database query.');
                eufyHandleImageDonloadedEvent(pendingImageRequest, true);
                pendingImageRequest = null;
            } else {
                // Auto-download latest image for currently selected device
                console.log('No pending image request to process after database query.');
                const selectedDeviceSn = uiGetDeviceSn();
                if (selectedDeviceSn && Array.isArray(message.event.data)) {
                    const found = message.event.data.find(d => d.device_sn === selectedDeviceSn);
                    if (found && found.crop_local_path) {
                        if (stationSn)
                            eufyStationDownloadImage(stationSn, found.crop_local_path);
                    } else {
                        debugConsoleLog('No crop_local_path found for the selected device.');
                    }
                }
            }
            break;
        }
        case 'image downloaded':  // Image binary data received
            eufyHandleImageDonloadedEvent(message.event);
            break;

        case 'property changed':  // Device/station property update
            switch (message.event.source) {
                case 'device':
                    uiOverviewOnProperty(message.event.serialNumber, message.event.name, message.event.value);
                    switch (message.event.name) {
                        case 'picture':  // Device thumbnail updated
                            if (message.event.serialNumber === uiGetDeviceSn())
                                uiUpdateDevicePicture(message.event.value);
                            uiOverviewOnPicture(message.event.serialNumber);
                            uiEventsOnLiveEvent(message.event.serialNumber);   // a new event picture means a new event
                            break;
                        case 'wifiRssi':  // WiFi signal strength (dBm)
                            uiUpdateDeviceWifiRssi(message.event.serialNumber, message.event.value);
                            break;
                        case 'wifiSignalLevel':  // WiFi signal level (0-4)
                            uiUpdateDeviceWifiSignalLevel(message.event.serialNumber, message.event.value);
                            break;
                        default:  // Any other property: refresh the info table of the selected device
                            if (message.event.serialNumber === uiGetDeviceSn())
                                uiUpdateDeviceProperties({ [message.event.name]: message.event.value }, false);
                            break;
                    }
                    break;
            }
            break;
        case 'livestream video data':  // Raw H.264/H.265 video frames
        case 'livestream audio data':  // Raw audio frames
            // Handled by video.js and transcode server WebSocket
            break;

        case 'motion detected':     // Motion sensor triggered
        case 'person detected':     // Person AI detection
        case 'stranger detected':   // Unknown person detected
        case 'sound detected':      // Audio detection
        case 'pet detected':        // Pet AI detection
        case 'verhicle detected':   // Vehicle AI detection (typo in original API)
        case 'vehicle detected':            // Names the server sends since the SDK change
        case 'stranger person detected':
        case 'crying detected':
            // Show browser notification on detection event
            if (message.event.state === true) {
                uiSendNotification(`Eufy Event: ${message.event.event}`, `Device SN: ${message.event.serialNumber}`);
                uiEventsOnLiveEvent(message.event.serialNumber);
            }
            break;

        case 'command result':  // Generic command execution result
            // Additional processing can be added here
            break;

        case 'captcha request':     // Eufy login needs a captcha answer
            loginUpdate({ status: 'captcha', image: message.event.image });
            break;

        case 'verify code request': // Eufy login needs a 2FA code
            loginUpdate({ status: '2fa', method: message.event.method });
            break;

        case 'login ok':            // Login finished - reload devices
            loginUpdate({ status: 'ok' });
            eufyStartListening();
            break;

        case 'login error':
            loginUpdate({ status: 'error', message: message.event.message });
            break;

        case 'login state':         // No account configured or login running
            loginUpdate(message.event.login);
            break;

        case 'livestream start failed':  // Live stream did not start (reason from the SDK)
            uiDebugLog(`Livestream start failed for ${message.event.serialNumber}: ${message.event.message}` +
                (message.event.reason ? ` (${message.event.reason}, ${message.event.stage})` : ''));
            if (message.event.serialNumber === uiGetDeviceSn()) videoOnStartFailed(message.event.message);
            break;

        case 'stream_time_limit':  // The server has ended the live stream after LIVE_MAX_MINUTES
            if (message.event.serialNumber === uiGetDeviceSn()) videoOnTimeLimit(message.event.minutes);
            break;

        case 'p2p path':  // A station's P2P session connected (direct / relay), closed or timed out
            uiDebugUpdateP2pPath(message.event);
            break;

        case 'picture time':  // The time of a camera's event picture is known now
            uiOverviewOnPicture(message.event.serialNumber);
            break;

        case 'recording progress':  // Server fetches or converts the recording of an event
            uiEventsOnRecordingProgress(message.event);
            break;

        case 'stream_stopped_by_station':  // Livestream stopped by station
            // Handle livestream stopped by station (e.g., resolution change)
            if (message.event.serialNumber === uiGetDeviceSn()) {
                debugConsoleLog(`Livestream for device ${message.event.serialNumber} stopped by station.`);
                uiDebugLog(`Livestream for device ${message.event.serialNumber} stopped by station.`);
                videoShowError('Livestream stopped by station. Please restart the livestream.');
            }
            break;

        default:
            debugConsoleLog('Unknown event type:', message.event.event);
            break;
    }
}

/**
 * Handle Image Downloaded Event
 * Matches downloaded image to device and updates UI
 * Uses cached path-to-device mapping to resolve device SN
 * @param {Object} event - Image downloaded event with file path and binary data
 * @param {boolean} isPendingRequest - True if resolving queued request after DB query
 */
function eufyHandleImageDonloadedEvent(event, isPendingRequest = false) {
    // Match image file path to device using cached mapping
    const mapping = pathToDeviceSnMap.find(m => m.cropLocalPath === event.file);
    if (mapping) {
        pendingImageRequest = null;

        // Update UI only if image belongs to currently selected device
        if (mapping.deviceSn === uiGetDeviceSn()) {
            uiUpdateDevicePicture(event.image);
        } else {
            debugConsoleLog('Downloaded image does not match the selected device.');
        }
    }
    else {
        // Mapping not found - query database to refresh cache
        if (isPendingRequest) {
            // Already tried querying, give up
            debugConsoleLog('Downloaded image does not match the selected device, even after querying latest info.');
            pendingImageRequest = null;
        } else {
            // Queue request and refresh database cache
            debugConsoleLog('Downloaded image does not match the selected device, querying latest info.');
            pendingImageRequest = event;
            eufyStationDatabaseQueryLatestInfo(stationSn);
        }
    }
}

// ============================================================================
// Eufy Command Functions
// ============================================================================

/**
 * Start Listening
 * Begins receiving events and device/station state from server
 */
function eufyStartListening() {
    wsSend(JSON.stringify({
        messageId: 'start_listening',
        command: 'start_listening'
    }));
}

/**
 * Starts or stops receiving the server log (buffered entries first, then live)
 * @param {boolean} subscribe - True to receive the log, false to stop
 */
function eufyLogSubscribe(subscribe) {
    wsSend(JSON.stringify({
        messageId: subscribe ? 'log.subscribe' : 'log.unsubscribe',
        command: subscribe ? 'log.subscribe' : 'log.unsubscribe'
    }));
}

/**
 * Request the P2P path (direct / relay) of all stations (debug tab)
 */
function eufyGetP2pStatus() {
    wsSend(JSON.stringify({
        messageId: 'driver.get_p2p_status',
        command: 'driver.get_p2p_status'
    }));
}

/**
 * Requests properties for a station.
 * @param {string} stationSn - The serial number of the station.
 */
function eufyStationGetProperties(stationSn) {
    wsSend(JSON.stringify({
        messageId: 'station.get_properties',
        command: 'station.get_properties',
        serialNumber: stationSn
    }));
    uiDebugLog(`Requested properties for station ${stationSn}.`);
}

/**
 * Requests the cameras of a station for its overview.
 * @param {string} stationSn - The serial number of the station.
 */
function eufyStationGetCameras(stationSn) {
    wsSend(JSON.stringify({
        messageId: 'station.get_cameras',
        command: 'station.get_cameras',
        serialNumber: stationSn
    }));
}

/**
 * Requests the storage report of the HomeBase a device belongs to.
 * @param {string} deviceSn - Serial number of the HomeBase or of a device behind it
 */
function eufyStationGetStorage(deviceSn) {
    wsSend(JSON.stringify({
        messageId: 'station.get_storage',
        command: 'station.get_storage',
        serialNumber: deviceSn
    }));
}

/**
 * Requests the latest info from the station database.
 * @param {string} stationSn - The serial number of the station.
 */
function eufyStationDatabaseQueryLatestInfo(stationSn) {
    wsSend(JSON.stringify({
        messageId: 'station.database_query_latest_info',
        command: 'station.database_query_latest_info',
        serialNumber: stationSn
    }));
}

/**
 * Requests to download an image from the station.
 * @param {string} stationSn - The serial number of the station.
 * @param {string} imagePath - The path to the image file.
 */
function eufyStationDownloadImage(stationSn, imagePath) {
    wsSend(JSON.stringify({
        messageId: 'station.download_image',
        command: 'station.download_image',
        serialNumber: stationSn,
        file: imagePath
    }));
}

/**
 * Get Device Events
 * Requests the events of one day from the station's history
 * @param {string} deviceSn - Device serial number
 * @param {string} date - Day as YYYYMMDD
 */
function eufyDeviceGetEvents(deviceSn, date) {
    wsSend(JSON.stringify({
        messageId: 'device.get_events',
        command: 'device.get_events',
        serialNumber: deviceSn,
        date: date
    }));

    uiDebugLog(`Requested events of device ${deviceSn} for ${date}.`);
}

/**
 * Get Device Properties
 * Requests all properties for a device (name, model, battery, WiFi, capabilities, etc.)
 * @param {string} deviceSn - Device serial number
 */
function eufyDeviceGetProperties(deviceSn) {
    wsSend(JSON.stringify({
        messageId: 'device.get_properties',
        command: 'device.get_properties',
        serialNumber: deviceSn
    }));

    uiDebugLog(`Requested properties for device ${deviceSn}.`);
}

/**
 * Get Device Commands
 * Requests list of available commands for device (livestream, preset, pan/tilt, etc.)
 * @param {string} deviceSn - Device serial number
 */
function eufyDeviceGetCommands(deviceSn) {
    wsSend(JSON.stringify({
        messageId: 'device.get_commands',
        command: 'device.get_commands',
        serialNumber: deviceSn
    }));

    uiDebugLog(`Requested commands for device ${deviceSn}.`);
}

/**
 * Execute Preset Position
 * Moves PTZ camera to saved preset position
 * @param {string} deviceSn - Device serial number
 * @param {number} presetNumber - Preset position (1-8)
 */
function eufyPresetPosition(deviceSn, presetNumber) {
    lastPreset = presetNumber;
    wsSend(JSON.stringify({
        messageId: 'device.preset_position',
        command: 'device.preset_position',
        serialNumber: deviceSn,
        position: presetNumber
    }));
    uiDebugLog(`Sent preset position ${presetNumber} command to device ${deviceSn}.`);
}

/**
 * Calibrate the pan and tilt motors of a PTZ camera
 * @param {string} deviceSn - Device serial number
 */
function eufyCalibrate(deviceSn) {
    wsSend(JSON.stringify({
        messageId: 'device.calibrate',
        command: 'device.calibrate',
        serialNumber: deviceSn
    }));
    uiDebugLog(`Sent calibration command to device ${deviceSn}.`);
}

/**
 * Pan and Tilt Control
 * Manual PTZ camera movement control
 * @param {string} deviceSn - Device serial number
 * @param {number} panDirection - Direction code (implementation specific)
 */
function eufyPanAndTilt(deviceSn, panDirection) {
    wsSend(JSON.stringify({
        messageId: 'device.pan_and_tilt',
        command: 'device.pan_and_tilt',
        serialNumber: deviceSn,
        direction: panDirection
    }));
    uiDebugLog(`Sent pan and tilt command to device ${deviceSn}: panDirection ${panDirection}.`);
}

// function eufyUpdateProperty(deviceSn, name, value) {
//     wsSend(JSON.stringify({
//         messageId: 'device.updateProperty',
//         command: 'device.updateProperty',
//         serialNumber: deviceSn,
//         name: name,
//         value: value
//     }));
//     uiDebugLog(`Sent update property command to device ${deviceSn}: ${name} = ${value}.`);
// }

// ============================================================================
// Eufy Login (state, captcha / 2FA dialog)
// ============================================================================

let loginDialogStatus = null;   // 'captcha' | '2fa' | null
let loginSetupShown = false;    // The configuration dialog opens by itself only once per page

/**
 * Show the state of the Eufy login: status bar, notice above the content, captcha / 2FA dialog.
 * Without a login the server knows no devices, so the shown one is removed.
 * @param {Object|null} login - Login state { status, image?, method?, message? }, null = no connection to the server
 */
function loginUpdate(login) {
    const status = login && login.status;

    loginShowDialog(login);
    uiShowLoginNotice(login);
    if (!status) return;

    if (status === 'ok') {
        uiUpdateStatus('Listening started', 'darkseagreen');
        return;
    }

    if (isStreaming || reconnectTimeout) videoStopStream();
    stationSn = null;
    uiUpdateStationSn(null);
    uiClearDevice();
    uiMakeDeviceList([]);
    uiEventsOnDisconnect();

    switch (status) {
        case 'unconfigured':
            uiUpdateStatus('No Eufy account configured', 'orange');
            if (!loginSetupShown && !document.querySelector('dialog[open]')) {
                loginSetupShown = true;
                restGetConfig(uiConfigOpen);
            }
            break;
        case 'error':
            uiUpdateStatus('Eufy login error', 'red');
            break;
        case 'connecting':
            uiUpdateStatus('Connecting to Eufy...', 'orange');
            break;
        default:
            uiUpdateStatus('Eufy login needs your input', 'orange');
            break;
    }
}

/**
 * Ask the server to start the Eufy login over (after an error, or for a new captcha / 2FA code)
 */
function eufyRetryLogin() {
    wsSend(JSON.stringify({ messageId: 'driver.connect', command: 'driver.connect' }));
}

/**
 * Show or hide the login dialog depending on the server's login state
 * @param {Object} login - Login state { status, image?, method? }
 */
function loginShowDialog(login) {
    const modal = document.getElementById('login-modal');
    const status = login && login.status;

    if (status !== 'captcha' && status !== '2fa') {
        loginDialogStatus = null;
        modal.close();
        return;
    }

    const image = document.getElementById('login-captcha');
    const input = document.getElementById('login-input');
    document.getElementById('login-error').textContent = '';
    input.value = '';

    if (status === 'captcha') {
        document.getElementById('login-text').textContent = 'Eufy requires a captcha. Enter the characters shown:';
        // The captcha is always a base64 data URL - never load anything else into the image
        const isDataImage = typeof login.image === 'string' && /^data:image\/(png|jpeg|gif);base64,[A-Za-z0-9+/=]+$/.test(login.image);
        image.src = isDataImage ? login.image : '';
        image.style.display = isDataImage ? '' : 'none';
    } else {
        document.getElementById('login-text').textContent = `Eufy sent a verification code${login.method ? ' (' + login.method + ')' : ''}. Enter it:`;
        image.style.display = 'none';
    }

    document.getElementById('login-restart-btn').textContent = status === 'captcha' ? 'New captcha' : 'Send new code';

    loginDialogStatus = status;
    if (!modal.open) modal.showModal();
    input.focus();
}

/**
 * Send the entered captcha / verification code to the server
 */
function loginSubmit() {
    const value = document.getElementById('login-input').value.trim();
    if (!value || !loginDialogStatus) return;

    if (loginDialogStatus === 'captcha') {
        wsSend(JSON.stringify({ messageId: 'driver.set_captcha', command: 'driver.set_captcha', captcha: value }));
    } else {
        wsSend(JSON.stringify({ messageId: 'driver.set_verify_code', command: 'driver.set_verify_code', verifyCode: value }));
    }
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('login-submit-btn').addEventListener('click', loginSubmit);

    document.getElementById('login-restart-btn').addEventListener('click', eufyRetryLogin);

    // The login can be answered later: the notice above the content opens the dialog again
    const modal = document.getElementById('login-modal');
    document.getElementById('login-close-btn').addEventListener('click', () => modal.close());
    document.getElementById('login-account-btn').addEventListener('click', () => {
        modal.close();
        restGetConfig(uiConfigOpen);
    });
    document.getElementById('login-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') loginSubmit();
    });
});
