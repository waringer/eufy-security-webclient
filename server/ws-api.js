/**
 * WebSocket API Server Module
 * 
 * Provides real-time bidirectional communication via WebSocket for:
 * - JSON-based API commands
 * - Event broadcasting to all connected clients
 * - Dynamic message handler registration
 * - Client connection management
 * 
 * WebSocket endpoint: ws://localhost:PORT/api
 */

const http = require('http');

const utils = require('./utils');
const access = require('./access');

const { WebSocketServer } = require('ws');
const eufyVersion = require('./eufy-sdk').getSdkVersion();
const serverVersion = require('../package.json').version;

const MAX_MESSAGE_BYTES = 64 * 1024;     // Commands are small, larger messages close the connection

let wss = null;                          // WebSocket Server instance
const wsClients = new Set();             // Set of connected WebSocket clients
const messageHandlers = new Map();       // Map of command -> handler function

/**
 * Initialize WebSocket Server
 * Sets up WebSocket server for real-time JSON-based API communication
 * @param {http.Server} httpServer - HTTP server instance to attach WebSocket server to
 * @param {number} port - Port number for logging purposes
 */
function initWebSocketServer(httpServer, port) {
    wss = new WebSocketServer({
        noServer: true,        // Manual upgrade handling for path filtering
        path: '/api',          // WebSocket endpoint path
        maxPayload: MAX_MESSAGE_BYTES
    });

    // Handle WebSocket upgrade requests
    httpServer.on('upgrade', (request, socket, head) => {
        // An exception here would end the server: nothing of the request is trusted to be well-formed
        try {
            // Only upgrade connections to /api endpoint
            if (request.url.split('?')[0] !== '/api') return rejectUpgrade(socket, 404);

            // Browsers do not restrict WebSockets to the same origin, the server has to
            if (!access.isAllowedOrigin(request)) {
                utils.log(`❌ WebSocket connection from foreign origin refused: ${request.headers.origin}`, 'warn');
                return rejectUpgrade(socket, 403);
            }
            const login = access.authenticate(request);
            if (!login.ok) return rejectUpgrade(socket, login.status);

            wss.handleUpgrade(request, socket, head, (ws) => {
                wss.emit('connection', ws, request);
            });
        } catch (error) {
            utils.log(`❌ WebSocket upgrade failed: ${error.message}`, 'warn');
            socket.destroy();
        }
    });

    /**
     * Handle new WebSocket client connections
     */
    wss.on('connection', (ws, request) => {
        const clientIp = request.socket.remoteAddress;
        utils.log(`🔌 WebSocket API client connected from ${clientIp}`, 'info');

        // Register new client
        wsClients.add(ws);

        // Ensure handlers are registered before accepting connections
        if (messageHandlers.size === 0) {
            utils.log('⚠️ No WebSocket message handlers registered! Closing connection.', 'warn');
            ws.close();
            return;
        }

        // Send version information as welcome message
        wsSendToClient(ws, {
            type: 'version',
            serverVersion: serverVersion,
            clientVersion: eufyVersion,
        });

        /**
         * Handle incoming messages from client
         * Parses JSON and dispatches to registered handlers
         */
        ws.on('message', (data) => {
            try {
                const message = JSON.parse(data.toString());
                handleWebSocketMessage(ws, message);
            } catch (error) {
                utils.log(`❌ WebSocket API parsing error: ${error.message}`, 'error');
                // Notify client about invalid JSON
                wsSendToClient(ws, {
                    type: 'error',
                    error: 'Invalid JSON format',
                    message: error.message
                });
            }
        });

        /**
         * Handle client disconnection
         * Cleanup and remove from active clients
         */
        ws.on('close', () => {
            wsClients.delete(ws);
            utils.log(`🔌 WebSocket API client disconnected (${wsClients.size} remaining)`, 'info');
        });

        /**
         * Handle WebSocket errors
         * Log and cleanup connection
         */
        ws.on('error', (error) => {
            utils.log(`❌ WebSocket API error: ${error.message}`, 'error');
            wsClients.delete(ws);
        });
    });

    // Forward new log entries to the clients that show the server log (debug tab)
    utils.onLog(entry => {
        const messageStr = JSON.stringify({ type: 'log', entries: [entry] });
        wsClients.forEach(client => {
            if (client.logSubscribed && client.readyState === client.OPEN) {
                // No utils.log on failure: it would end up here again
                try { client.send(messageStr); } catch (error) { /* client is going away */ }
            }
        });
    });

    utils.log(`🔌 WebSocket API server initialized at ws://localhost:${port}/api`, 'info');
}

/**
 * Refuse a WebSocket handshake with an HTTP status
 * @param {net.Socket} socket - Socket of the upgrade request
 * @param {number} status - HTTP status code
 */
function rejectUpgrade(socket, status) {
    socket.on('error', () => { /* client is already gone */ });
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        () => socket.destroy());
}

/**
 * Handle Log Subscription Commands
 * 'log.subscribe' sends the buffered server log and then every new entry, 'log.unsubscribe' stops that
 * @param {WebSocket} ws - Client WebSocket connection
 * @param {Object} message - Parsed JSON message object
 * @returns {boolean} True if the message was a log command
 */
function handleLogCommand(ws, message) {
    switch (message.command) {
        case 'log.subscribe':
            ws.logSubscribed = true;
            wsSendToClient(ws, { type: 'log', entries: utils.getLogBuffer(), reset: true });
            return true;
        case 'log.unsubscribe':
            ws.logSubscribed = false;
            return true;
        default:
            return false;
    }
}

/**
 * Handle WebSocket Message
 * Processes incoming messages and dispatches to appropriate handlers
 * Supports both synchronous and asynchronous (Promise-based) handlers
 * @param {WebSocket} ws - Client WebSocket connection
 * @param {Object} message - Parsed JSON message object
 */
function handleWebSocketMessage(ws, message) {
    // Not the whole message: it can hold a captcha answer or 2FA code
    const shown = (value) => String(value).slice(0, 64);
    utils.log(`📨 WebSocket API message: ${shown(message.command)}${message.serialNumber ? ` (${shown(message.serialNumber)})` : ''}`, 'debug');

    // Server log subscription is handled here, independent of the Eufy handlers
    if (handleLogCommand(ws, message)) return;

    // Validate message has required command field
    if (!message.command) {
        wsSendToClient(ws, {
            type: 'error',
            error: 'Missing message type',
            message: 'Message must have a "type" field'
        });
        return;
    }

    // Dispatch to registered handler if available
    if (messageHandlers.has(message.command)) {
        const handler = messageHandlers.get(message.command);
        try {
            const result = handler(message, ws);
            // Handle async handlers (Promise-based)
            if (result && typeof result.then === 'function') {
                result
                    .then((response) => {
                        // Send response if handler returns data
                        if (response) {
                            wsSendToClient(ws, response);
                        }
                    })
                    .catch((error) => {
                        wsSendToClient(ws, {
                            type: 'error',
                            error: 'Handler error',
                            message: error.message,
                            originalType: message.command
                        });
                    });
            } else if (result) {
                // Handle synchronous result from handler
                wsSendToClient(ws, result);
            }
        } catch (error) {
            utils.log(`❌ Error in message handler for ${message.command}: ${error.message}`, 'error');
            wsSendToClient(ws, {
                type: 'result',
                error: 'Handler error',
                message: error.message,
                messageId: message.command
            });
        }
    } else {
        // Command not registered - notify client
        wsSendToClient(ws, {
            type: 'result',
            error: 'Unknown command',
            messageId: message.command,
            timestamp: new Date().toISOString()
        });
    }
}

/**
 * Send Message to Client
 * Sends JSON message to a specific WebSocket client
 * Only sends if connection is open
 * @param {WebSocket} ws - Client WebSocket connection
 * @param {Object} message - Message object to serialize and send
 */
function wsSendToClient(ws, message) {
    if (ws.readyState === ws.OPEN) {
        try {
            ws.send(JSON.stringify(message));
        } catch (error) {
            utils.log(`❌ Error sending to WebSocket client: ${error.message}`, 'error');
        }
    }
}

/**
 * Broadcast Message
 * Sends JSON message to all connected WebSocket clients
 * Useful for event notifications that all clients should receive
 * @param {Object} message - Message object to broadcast
 */
function wsBroadcast(message) {
    const messageStr = JSON.stringify(message);
    wsClients.forEach(client => {
        if (client.readyState === client.OPEN) {
            try {
                client.send(messageStr);
            } catch (error) {
                utils.log(`❌ Error broadcasting to client: ${error.message}`, 'error');
            }
        }
    });
}

/**
 * Register Message Handler
 * Registers a handler function for a specific command type
 * Handlers can be synchronous or return Promises for async operations
 * @param {string} messageType - Command type to handle (e.g., 'start_stream')
 * @param {Function} handler - Handler function (message, ws) => response|Promise<response>
 * @throws {Error} If handler is not a function
 */
function registerMessageHandler(messageType, handler) {
    if (typeof handler !== 'function') {
        throw new Error('Handler must be a function');
    }
    messageHandlers.set(messageType, handler);
    utils.log(`📝 Registered message handler for: ${messageType}`, 'debug');
}

/**
 * Module Exports
 * Exposes WebSocket server management and communication functions
 */
module.exports = {
    initWebSocketServer,
    wsBroadcast,
    registerMessageHandler
};
