/**
 * Access Control Module
 *
 * Decides who may talk to the server, for HTTP requests and WebSocket handshakes alike:
 * - Origin check: a browser page of another site gets no access, unless its origin is listed in ALLOWED_ORIGINS.
 *   Clients without an Origin header (VLC, curl, home automation) are not affected.
 * - Optional login (HTTP Basic), active when AUTH_USER and AUTH_PASSWORD are set.
 *
 * Only settable by environment, not by the config API.
 */

const crypto = require('crypto');
const { ipKeyGenerator } = require('express-rate-limit');
const utils = require('./utils');

const AUTH_USER = process.env.AUTH_USER || '';
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const authEnabled = !!(AUTH_USER && AUTH_PASSWORD);

// Not every browser sends the Basic credentials with a WebSocket handshake, so a login also sets this cookie.
// The token changes with every server start; the browser then logs in again with the credentials it remembers.
const COOKIE_NAME = 'eufy-webclient-session';
const sessionToken = crypto.randomBytes(32).toString('hex');

// Wrong passwords per client, to slow down guessing. An IPv6 client can use any address of its network,
// so these are counted per /56 subnet (default of ipKeyGenerator, as for the recording limit in rest.js)
const MAX_FAILURES = 20;
const FAILURE_WINDOW_MS = 60 * 1000;
const MAX_TRACKED_CLIENTS = 10000;
const failures = new Map();             // IPv4 address or IPv6 subnet -> { count, until }

const allowedOrigins = parseOrigins(process.env.ALLOWED_ORIGINS);

/**
 * Check the settings and log them. Ends the process on an incomplete login configuration:
 * a server that was meant to be protected must not run open.
 */
function init() {
    if (!!AUTH_USER !== !!AUTH_PASSWORD || AUTH_USER.includes(':')) {
        utils.log('❌ Login not usable: set both AUTH_USER and AUTH_PASSWORD, AUTH_USER without a colon.', 'error');
        process.exit(1);
    }
    if (authEnabled) {
        utils.log('🔒 Login required (AUTH_USER / AUTH_PASSWORD)', 'info');
    } else {
        utils.log('⚠️ No login configured: everybody who can reach this server can use the cameras. Set AUTH_USER and AUTH_PASSWORD.', 'warn');
    }
    if (allowedOrigins.size > 0) utils.log(`🌍 Allowed origins: ${[...allowedOrigins].join(', ')}`, 'info');
}

/**
 * Origins of a comma separated list; invalid entries are skipped with a warning
 */
function parseOrigins(list) {
    const origins = new Set();
    for (const entry of (list || '').split(',').map(text => text.trim()).filter(Boolean)) {
        const url = URL.parse(entry);
        if (url && /^https?:$/.test(url.protocol)) origins.add(url.origin);
        else utils.log(`⚠️ Ignoring invalid entry "${entry}" in ALLOWED_ORIGINS (expected e.g. https://example.com)`, 'warn');
    }
    return origins;
}

/**
 * Whether the request comes from an origin listed in ALLOWED_ORIGINS
 * @param {http.IncomingMessage} req
 */
function isListedOrigin(req) {
    return allowedOrigins.has(req.headers.origin);
}

/**
 * Whether the request comes from this server's own pages, a listed origin or no browser page at all
 * @param {http.IncomingMessage} req
 */
function isAllowedOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined || isListedOrigin(req)) return true;
    const url = URL.parse(origin);          // null for "null" and malformed values
    return !!url && url.host !== '' && url.host === String(req.headers.host).toLowerCase();
}

/**
 * Check the login of a request
 * @param {http.IncomingMessage} req
 * @returns {{ok: boolean, status?: number, setCookie?: string}} status: HTTP status of a refusal;
 *          setCookie: cookie to send after a login with user and password
 */
function authenticate(req) {
    if (!authEnabled || hasSessionCookie(req)) return { ok: true };

    const credentials = parseBasic(req.headers.authorization);
    if (!credentials) return { ok: false, status: 401 };

    const client = ipKeyGenerator(req.socket.remoteAddress);
    const failed = failures.get(client);
    if (failed && failed.until <= Date.now()) failures.delete(client);
    else if (failed && failed.count >= MAX_FAILURES) return { ok: false, status: 429 };

    const userOk = safeEqual(credentials.user, AUTH_USER);
    const passwordOk = safeEqual(credentials.password, AUTH_PASSWORD);
    if (userOk && passwordOk) {
        return { ok: true, setCookie: `${COOKIE_NAME}=${sessionToken}; Path=/; HttpOnly; SameSite=Strict` };
    }

    countFailure(client);
    return { ok: false, status: 401 };
}

function countFailure(client) {
    const entry = failures.get(client);
    if (entry) {
        entry.count++;
    } else {
        if (failures.size >= MAX_TRACKED_CLIENTS) failures.clear();
        failures.set(client, { count: 1, until: Date.now() + FAILURE_WINDOW_MS });
    }
    if (failures.get(client).count === MAX_FAILURES) {
        utils.log(`⚠️ Too many failed logins from ${client}, blocked for up to a minute`, 'warn');
    }
}

function hasSessionCookie(req) {
    return (req.headers.cookie || '').split(';').some(part => {
        const [name, value] = part.trim().split('=');
        return name === COOKIE_NAME && safeEqual(value || '', sessionToken);
    });
}

/**
 * User and password of a Basic authorization header
 * @returns {{user: string, password: string}|null}
 */
function parseBasic(header) {
    const match = /^Basic +([A-Za-z0-9+/=]+)$/i.exec(header || '');
    if (!match) return null;
    const text = Buffer.from(match[1], 'base64').toString('utf8');
    const colon = text.indexOf(':');
    return colon < 0 ? null : { user: text.slice(0, colon), password: text.slice(colon + 1) };
}

/**
 * Compare two strings without telling by the duration how much of them matches
 */
function safeEqual(a, b) {
    const hash = (text) => crypto.createHash('sha256').update(text).digest();
    return crypto.timingSafeEqual(hash(a), hash(b));
}

module.exports = {
    init,
    isAllowedOrigin,
    isListedOrigin,
    authenticate,
    get allowedOrigins() { return [...allowedOrigins]; }
};
