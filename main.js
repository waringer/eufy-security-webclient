/**
 * Eufy Security Webclient - Streaming Proxy Server
 * 
 * Main entry point for the streaming proxy server that handles:
 * - Connection to Eufy Security devices
 * - Video stream transcoding
 * - REST API for client communication
 */

// Import required modules
const utils = require('./server/utils');
const transcode = require('./server/transcode');
const cache = require('./server/cache');
const eufy = require('./server/eufy-client');
const restServer = require('./server/rest');

// Load configuration from config file
let CONFIG = utils.loadConfig();

// Initialize server components
cache.init(CONFIG);                        // Clean up the event cache (before any download starts)
eufy.connect(CONFIG.EUFY_CONFIG);          // Connect to Eufy Security system
transcode.initTranscode();                 // Initialize video transcoding service
restServer.initRestServer();               // Start REST API server

utils.log('🚀 Eufy Security Webclient streaming proxy started', 'info');

// Longest wait for a clean shutdown; stays below the 10 s after which Docker kills the container
const SHUTDOWN_TIMEOUT_MS = 5000;
let shuttingDown = false;

/**
 * Graceful shutdown handler
 * Cleanly stops all services on SIGINT (Ctrl+C) and SIGTERM (docker stop).
 * A second signal exits immediately.
 * @param {string} signal - Name of the received signal
 */
async function shutdown(signal) {
    if (shuttingDown) {
        process.exit(1);
    }
    shuttingDown = true;
    utils.log(`🛑 ${signal} received, shutting down...`, 'warn');

    setTimeout(() => {
        utils.log('⚠️ Shutdown timed out, exiting anyway.', 'warn');
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    try {
        transcode.stopTranscoding();       // Stop all active transcoding processes
        await eufy.close();                // Close Eufy connection gracefully
    } catch (error) {
        utils.log(`❌ Error during shutdown: ${error.message}`, 'error');
        process.exit(1);
    }
    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/**
 * Global exception handler
 * Catches unhandled exceptions to prevent server crashes
 * Some exceptions (EPIPE, ECONNRESET, EOF) are expected during normal operation
 * and are safely ignored to maintain server stability
 */
process.on('uncaughtException', (err) => {
    // EPIPE: Broken pipe - occurs when a client disconnects unexpectedly
    if (err.code === 'EPIPE') {
        utils.log('ℹ️ EPIPE uncaught exception. Ignored.', 'debug');
        return;
    }

    // ECONNRESET: Connection reset - occurs when a connection is forcibly closed
    if (err.code === 'ECONNRESET') {
        utils.log('ℹ️ ECONNRESET uncaught exception. Ignored.', 'debug');
        return;
    }

    // EOF Error: End of file - occurs during stream termination
    if (err.code === 'EOF Error') {
        utils.log('ℹ️ EOF Error uncaught exception. Ignored.', 'debug');
        return;
    }

    // Log and exit for all other uncaught exceptions
    utils.log(`❌ Uncaught exception: ${err.code} ${err}`, 'error');
    console.error(err);
    process.exit(1);
});
