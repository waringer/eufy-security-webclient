/**
 * Main Client Entry Point
 * 
 * Initializes the Eufy Security web client application.
 * Handles configuration loading, health checks, and bootstraps the UI.
 * 
 * Dependencies: ui.js, ui-config.js, ws-client.js, video.js
 */

// Debug mode (console logging and debug tab), set per browser in the configuration dialog
const localStorageKeyDebugMode = 'eufyWebClientDebugMode';
let debugMode = false;
try { debugMode = localStorage.getItem(localStorageKeyDebugMode) === 'true'; } catch (e) { /* storage not available */ }

/**
 * Set Debug Mode
 * Stores the setting for this browser and shows / hides the debug tab
 * @param {boolean} enabled - True to enable debug mode
 */
function setDebugMode(enabled) {
    debugMode = enabled;
    try { localStorage.setItem(localStorageKeyDebugMode, String(enabled)); } catch (e) { /* storage not available */ }
    uiUpdateDebugAvailability();
}

// Global configuration state
let transcodeConfig = null;

/**
 * Debug Console Log
 * Conditional logging utility that respects debugMode setting
 * @param {...*} args - Arguments to log
 */
function debugConsoleLog(...args) {
    if (debugMode) console.log(...args);
}

/**
 * URL of a REST endpoint. Absolute, because fetch() refuses relative URLs when the page was opened
 * with a login in its address (http://user:password@host).
 * @param {string} path - Path of the endpoint
 */
function restUrl(path) {
    return document.location.origin + path;
}

/**
 * REST API: Get Configuration
 * Fetches transcode configuration from server
 * @param {Function} callback - Optional callback with config data
 */
function restGetConfig(callback) {
    fetch(restUrl('/config'))
        .then(response => response.json())
        .then(data => {
            debugConsoleLog('Config data received:', data);
            transcodeConfig = data;
            uiShowConfigButton(true);

            if (callback) callback(data);
        })
        .catch(err => {
            debugConsoleLog('Error fetching config:', err);
            transcodeConfig = null;
            uiShowConfigButton(false);
        });
}

/**
 * REST API: Post Configuration
 * Saves updated transcode configuration to server
 * @param {Object} newConfig - New configuration object
 * @returns {Promise<{message: string, invalidFields: string[]}|undefined>} Error or undefined on success
 */
function restPostConfig(newConfig) {
    // Send POST request to save config
    return fetch(restUrl('/config'), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(newConfig)
    })
        .then(response => response.json())
        .then(data => {
            if (data.success) {
                transcodeConfig = data.config;
                return;
            } else {
                debugConsoleLog('Error saving config:', data.message);
                return { message: data.message || 'Unknown error', invalidFields: data.invalidFields || [] };
            }
        })
        .catch(err => {
            debugConsoleLog('Error in POST /config:', err);
            return { message: err.message || String(err), invalidFields: [] };
        });
}

/**
 * Application Initialization
 * Bootstraps the client application on DOM ready
 * 
 * Workflow:
 * 1. Check server health and connectivity
 * 2. Initialize WebSocket URL from server origin
 * 3. Bootstrap UI components
 * 4. Load configuration
 * 5. Establish WebSocket connection
 */
document.addEventListener('DOMContentLoaded', function () {
    fetch(restUrl('/health'))
        .then(response => response.json())
        .then(data => {
            console.log('eufywsUrl from /health:', data.eufyConnected);
            
            // Build WebSocket URL from current origin
            eufywsUrl = document.location.origin.replace(/^http/, 'ws') + '/api';
            transcodeServerUrl = document.location.origin;
            presetButtons = 4;
            
            // Initialize UI and establish connection
            uiInit();
            restGetConfig();
            wsToggleConnection();
        })
        .catch(err => {
            console.log('Error fetching /health:', err);
            console.log('Falling back to default URLs.');
            
            // Fallback to localhost for development
            eufywsUrl = 'ws://localhost:3001/api';
            transcodeServerUrl = 'http://localhost:3001';
            presetButtons = 4;
            uiInit();
        });
});
