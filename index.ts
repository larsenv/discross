'use strict';
require('./src/instrument');
require('dotenv').config({ quiet: true });
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mime = require('mime-types').lookup;
const { SnowTransfer } = require('snowtransfer');
const bot = require('./src/bot');
const connectionHandler = require('./src/connectionHandler');
const mail = require('./src/mail');
const sharp = require('sharp');
// Keeps a request path inside its base directory; callers still verify containment.
const sanitizer = (p) => path.normalize('/' + p).replace(/^[/\\]+/, '');
const escapeHtml = require('escape-html');
const Sentry = require('@sentry/node');

const options = {};

const sentryEnabled = !!process.env.SENTRY_DSN;

process.on('SIGINT', async () => {
    console.info('Shutting down gracefully...');
    if (bot.client) {
        bot.client.destroy();
    }
    if (sentryEnabled) {
        await Sentry.flush(2000);
    }
    process.exit(0);
});

process.on('SIGTERM', async () => {
    console.info('Shutting down gracefully...');
    if (bot.client) {
        bot.client.destroy();
    }
    if (sentryEnabled) {
        await Sentry.flush(2000);
    }
    process.exit(0);
});

process.on('unhandledRejection', (err) => {
    console.error(err);
});

process.on('uncaughtException', (err) => {
    console.error(err);
    if (sentryEnabled) {
        Sentry.flush(2000).finally(() => process.exit(1));
    } else {
        process.exit(1);
    }
});

const http = require('http');

const auth = require('./src/authentication');
auth.setHTTPS(false); // Cookies will not have the Secure; option as it's handled by reverse proxy

// Page handlers
const indexpage = require('./pages/index');
const loginpage = require('./pages/login');
const registerpage = require('./pages/register');
const forgotpage = require('./pages/forgot');
const channelpage = require('./pages/channel');
const serverpage = require('./pages/server');
const sendpage = require('./pages/send');
const uploadpage = require('./pages/upload');
const channelreplypage = require('./pages/channelReply');
const replypage = require('./pages/reply');
const drawpage = require('./pages/draw');
const drawtestpage = require('./pages/drawTest');
const pinspage = require('./pages/pins');
const changepasswordpage = require('./pages/changePassword');
const setup2fapage = require('./pages/setup2FA');
const privacypage = require('./pages/privacy');
const termspage = require('./pages/terms');
const creditspage = require('./pages/credits');
const guestpage = require('./pages/guest');
const guestsendpage = require('./pages/guestSend');
const newspage = require('./pages/news');
const weatherpage = require('./pages/weather');
const currencypage = require('./pages/currency');
const sportspage = require('./pages/sports');
const stockspage = require('./pages/stocks');
const searchpage = require('./pages/search');
const foodpage = require('./pages/food');
const tvpage = require('./pages/tv');
const moviespage = require('./pages/movies');
const notFound = require('./pages/notFound');

// Specialized handlers
const { toggleTheme } = require('./pages/themeToggle');
const { imageProxy } = require('./pages/imageProxy');
const { fileProxy } = require('./pages/fileProxy');
const { toggleImages } = require('./pages/toggleImages');
const { uploadFile } = require('./pages/uploadFile');
const senddrawing = require('./pages/sendDrawing');
const { handleServerIcon } = require('./pages/serverIconHandler');

// Constants for imageProxy path lengths
const EXTERNAL_PROXY_PREFIX_LENGTH = '/imageProxy/external/'.length; // 21

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const DISCORD_REDIRECT_URL = (process.env.DISCORD_REDIRECT_URL || '').trim();

exports.DISCORD_TOKEN = DISCORD_TOKEN;
exports.DISCORD_CLIENT_ID = DISCORD_CLIENT_ID;
exports.DISCORD_CLIENT_SECRET = DISCORD_CLIENT_SECRET;
exports.DISCORD_REDIRECT_URL = DISCORD_REDIRECT_URL;

const {
    isValidSnowflake,
    getTemplate,
    renderTemplate,
    getPageThemeAttr,
    loadAndRenderPageTemplate,
    resolveThemeValue,
    toLocalPath,
    isCrossSiteRequest,
    generateSEOMetadata,
    SITE_TITLE,
} = require('./pages/utils');
const { downgradeHtml, wantsSimpleHtml } = require('./pages/retroHtml');
const { setSimpleMode, showUserAgent } = require('./pages/simpleMode');
const {
    enableCompression,
    pickEncoding,
    isCompressibleType,
    compressForCache,
} = require('./src/compression');

const messagePageTemplate = loadAndRenderPageTemplate('message');

// create a server object:
const server = http.createServer(options);
connectionHandler.startWsServer(server);

// In-memory cache for static files served via servePage(). Each entry holds
// the file's bytes (with the client-side placeholders filled in), the
// validators browsers revalidate against, and compressed copies made on demand.
const staticFileCache = new Map();
const STATIC_CACHE_MAX_FILES = 2000; // max distinct files to cache (FIFO eviction)
const STATIC_CACHE_MAX_BYTES = 1024 * 1024; // skip caching individual files larger than 1 MB
const STATIC_CACHE_CONTROL = 'public, max-age=3600';
// A cached file is trusted for this long before its mtime is checked again, so
// a burst of requests (a page pulling in dozens of emoji images) doesn't stat
// the disk once per request.
const STATIC_REVALIDATE_MS = 1000;
// Compressing a tiny file saves nothing once the headers are counted.
const STATIC_COMPRESS_MIN_BYTES = 1024;

// The served text depends on these two settings as well as on the file, so they
// are part of the ETag: a changed setting must not be answered with a 304.
const STATIC_ENV_TAG = crypto
    .createHash('sha1')
    .update(`${DISCORD_CLIENT_ID}\n${DISCORD_REDIRECT_URL}`)
    .digest('hex')
    .slice(0, 8);

function isTextType(type) {
    return (
        !!type &&
        (type.startsWith('text/') ||
            type === 'application/javascript' ||
            type === 'application/json' ||
            type === 'image/svg+xml')
    );
}

async function readStaticData(entry) {
    const data = await fs.promises.readFile(entry.filename);
    if (!entry.isText) return data;
    // Always apply global replacements for client-side JS and other static files
    const content = data
        .toString()
        .replaceAll('{{DISCORD_CLIENT_ID}}', DISCORD_CLIENT_ID || '')
        .replaceAll('{{DISCORD_REDIRECT_URL}}', DISCORD_REDIRECT_URL || '');
    return Buffer.from(content, 'utf8');
}

// Looks a static file up, from memory when it hasn't changed on disk. Throws
// (like fs.readFile) when the path is missing or is a directory.
async function getStaticEntry(filename) {
    const now = Date.now();
    const cached = staticFileCache.get(filename);
    if (cached && now - cached.checkedAt < STATIC_REVALIDATE_MS) return cached;

    let stats;
    try {
        stats = await fs.promises.stat(filename);
    } catch (err) {
        staticFileCache.delete(filename);
        throw err;
    }
    if (!stats.isFile()) {
        staticFileCache.delete(filename);
        throw Object.assign(new Error(`Not a file: ${filename}`), { code: 'EISDIR' });
    }
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
        cached.checkedAt = now;
        return cached;
    }

    const type = mime(filename);
    const entry = {
        filename,
        type,
        isText: isTextType(type),
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        etag: `W/"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}-${STATIC_ENV_TAG}"`,
        lastModified: new Date(stats.mtimeMs).toUTCString(),
        checkedAt: now,
        data: null, // filled in below for files small enough to keep in memory
        encoded: {}, // 'br' / 'gzip' -> Promise<Buffer>
    };
    staticFileCache.delete(filename);
    if (stats.size <= STATIC_CACHE_MAX_BYTES) {
        entry.data = await readStaticData(entry);
        if (staticFileCache.size >= STATIC_CACHE_MAX_FILES) {
            staticFileCache.delete(staticFileCache.keys().next().value);
        }
        staticFileCache.set(filename, entry);
    }
    return entry;
}

// Whether the browser's cached copy is still the current one.
function isNotModified(req, entry) {
    const noneMatch = req.headers['if-none-match'];
    if (noneMatch) {
        const bare = (tag) => tag.trim().replace(/^W\//, '');
        return (
            noneMatch.trim() === '*' ||
            noneMatch.split(',').some((tag) => bare(tag) === bare(entry.etag))
        );
    }
    const since = Date.parse(req.headers['if-modified-since'] || '');
    // HTTP dates have whole seconds; the file's mtime has milliseconds.
    return !Number.isNaN(since) && since >= Math.floor(entry.mtimeMs / 1000) * 1000;
}

function compressedStaticData(entry, data, encoding) {
    if (!entry.encoded[encoding]) {
        entry.encoded[encoding] = compressForCache(data, encoding).catch((err) => {
            delete entry.encoded[encoding];
            throw err;
        });
    }
    return entry.encoded[encoding];
}

async function servePage(filename, res, req) {
    if (filename.endsWith('/')) {
        filename += 'index.html';
    }

    let entry;
    try {
        entry = await getStaticEntry(filename);
    } catch (err) {
        //try to find something
        if (filename.endsWith('index.html')) {
            return notFound.serve404(req, res, 'Page not found.', '/', 'Back to Home');
        }
        return servePage(filename + '/index.html', res, req);
    }

    // HTML is sent as text with no length, so the response wrappers can still
    // rework it (plain markup for ancient browsers) and compress it.
    if (String(entry.type).startsWith('text/html')) {
        const data = entry.data ?? (await readStaticData(entry));
        res.writeHead(200, { 'Content-Type': entry.type, 'Cache-Control': STATIC_CACHE_CONTROL });
        return res.end(data.toString());
    }

    const compressible = isCompressibleType(entry.type);
    const headers: Record<string, string | number> = {
        'Content-Type': entry.type,
        'Cache-Control': STATIC_CACHE_CONTROL,
        ETag: entry.etag,
        'Last-Modified': entry.lastModified,
    };
    if (compressible) headers.Vary = 'Accept-Encoding';

    if (isNotModified(req, entry)) {
        res.writeHead(304, headers);
        return res.end();
    }

    let body = entry.data ?? (await readStaticData(entry));
    const encoding =
        compressible && body.length >= STATIC_COMPRESS_MIN_BYTES ? pickEncoding(req) : null;
    if (encoding) {
        try {
            // Only files held in memory keep their compressed copies.
            body = await (entry.data
                ? compressedStaticData(entry, body, encoding)
                : compressForCache(body, encoding));
            headers['Content-Encoding'] = encoding;
        } catch (err) {
            console.error('Could not compress static file, sending it as is:', filename, err);
        }
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    return res.end(body);
}

// File watching for hot-reload (monitors pages/, templates/, and static files)
// File watching for hot-reload (monitors ENTIRE pages folder - all files)
function setupFileWatchers() {
    if (process.env.HOT_RELOAD !== 'true') {
        return;
    }

    console.log('Hot-reload enabled: Monitoring ENTIRE pages/ folder');

    const pagesDir = path.resolve('pages');
    try {
        const watcher = fs.watch(pagesDir, { recursive: true }, (eventType, filename) => {
            if (!filename) return;
            staticFileCache.delete(path.join(pagesDir, filename));
            console.log('Hot-reload:', filename);
        });
        watcher.on('error', (err) => {
            console.error('Hot-reload watcher error:', err);
        });
    } catch (err) {
        console.error('Failed to watch pages/:', err);
    }
}

setupFileWatchers();

async function senddrawingAsync(req, res, body) {
    // Validate body is not empty
    if (!body || body.trim() === '') {
        console.log('Error: senddrawingAsync received empty body');
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(getTemplate('no-data-received', 'misc'));
        return;
    }

    // Use URLSearchParams to handle large base64 data
    const urlQuery = Object.fromEntries(new URLSearchParams(body));

    if (!urlQuery || !urlQuery.drawinginput) {
        console.log('Error: senddrawingAsync - drawinginput not found in parsed URL query');
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(getTemplate('invalid-drawing-data', 'misc'));
        return;
    }

    // Cookie/URL auth first; fall back to the sessionID posted in the form body.
    // Legacy consoles (Wii Internet Channel with cleared save data) have no
    // cookies, and the draw form carries the session only as a hidden input.
    let discordID = await auth.checkAuth(req, res, true);
    if (!discordID && urlQuery.sessionID) {
        discordID = await auth.checkSession(urlQuery.sessionID);
    }
    if (!discordID) {
        res.writeHead(303, {
            Location: `/login.html?redirect=${encodeURIComponent(req.url)}`,
        });
        res.end();
        return;
    }

    await senddrawing.sendDrawing(bot, req, res, [], discordID, urlQuery);
}

async function handlePost(req, res) {
    const parsedurl = new URL(req.url, 'http://localhost').pathname;

    // Every POST here is a form or fetch from one of our own pages, except the
    // Resend webhook, which is a server-to-server call that carries no Fetch
    // Metadata. SameSite=Lax already keeps the session cookie off cross-site
    // POSTs; this also stops login, registration and the other cookieless
    // endpoints from being driven by a hostile page.
    if (parsedurl !== '/api/inbound/mail' && isCrossSiteRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end(getTemplate('no-permission', 'misc'));
        return;
    }

    // Handle file upload BEFORE reading body (formidable needs raw stream)
    if (parsedurl === '/uploadFile') {
        req.setTimeout(30 * 60 * 1000);
        res.setTimeout(30 * 60 * 1000);

        try {
            const discordID = await auth.checkAuth(req, res, true);
            if (discordID) {
                await uploadFile(bot, req, res, [], discordID);
            } else if (!res.headersSent) {
                const isTraditional =
                    new URL(req.url, 'http://localhost').searchParams.get('traditional') === 'true';
                if (isTraditional) {
                    res.writeHead(302, { Location: '/login.html' });
                    res.end();
                } else {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Not authenticated' }));
                }
            }
        } catch (err) {
            console.error(err);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Internal Server Error' }));
        }
        return;
    }

    // For all other POST requests, read the body. Cap the buffered size so a
    // single large request can't exhaust memory — these endpoints only ever
    // carry small form/JSON payloads (file uploads are handled above via a
    // streaming parser and never reach here).
    const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
    let bodyChunks = [];
    let bodyBytes = 0;
    let bodyTooLarge = false;
    req.on('data', (chunk) => {
        if (bodyTooLarge) return;
        bodyBytes += chunk.length;
        if (bodyBytes > MAX_BODY_BYTES) {
            bodyTooLarge = true;
            bodyChunks = [];
            if (!res.headersSent) {
                res.writeHead(413, { 'Content-Type': 'text/html' });
                res.end(getTemplate('error-reading-data', 'misc'));
            }
            req.destroy();
            return;
        }
        bodyChunks.push(chunk);
    });
    req.on('error', (err) => {
        console.error('Error reading request body:', err);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end(getTemplate('error-reading-data', 'misc'));
        }
    });
    req.on('end', async () => {
        if (bodyTooLarge) return; // already responded with 413
        try {
            const body = Buffer.concat(bodyChunks).toString();
            if (parsedurl === '/api/inbound/mail') {
                try {
                    req.rawBody = body;
                    req.body = JSON.parse(body);
                    await mail.handleInboundWebhook(req, res);
                } catch (err) {
                    console.error('Invalid JSON in inbound mail webhook', err);
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Invalid JSON' }));
                }
                return;
            }

            if (parsedurl === '/toggleCategory') {
                const discordID = await auth.checkAuth(req, res, true);
                if (discordID) {
                    let data;
                    try {
                        data = JSON.parse(body);
                    } catch {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, error: 'Invalid JSON' }));
                        return;
                    }
                    const { serverID, categoryID, collapsed } = data || {};
                    if (typeof serverID !== 'string' || typeof categoryID !== 'string') {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(
                            JSON.stringify({
                                success: false,
                                error: 'Invalid serverID or categoryID',
                            })
                        );
                        return;
                    }
                    const result = auth.setChannelPreference(
                        discordID,
                        serverID,
                        categoryID,
                        collapsed ? 1 : 0
                    );
                    res.writeHead(result.success ? 200 : 500, {
                        'Content-Type': 'application/json',
                    });
                    res.end(JSON.stringify(result));
                } else {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Not authenticated' }));
                }
            } else if (parsedurl === '/reorderServers') {
                const discordID = await auth.checkAuth(req, res, true);
                if (!discordID) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Not authenticated' }));
                    return;
                }
                let order;
                try {
                    order = JSON.parse(body).order;
                } catch (err) {
                    order = null;
                }
                // Only accept servers this user actually has.
                const owned = {};
                for (const row of auth.queryAll('SELECT serverID FROM servers WHERE discordID=?', [
                    discordID,
                ])) {
                    owned[row.serverID] = true;
                }
                if (
                    !Array.isArray(order) ||
                    order.length > 500 ||
                    !order.every((id) => typeof id === 'string' && owned[id])
                ) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Invalid order' }));
                    return;
                }
                const result = auth.setServerOrder(discordID, order);
                res.writeHead(result.success ? 200 : 500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            } else if (parsedurl === '/nsfw/confirm') {
                const discordID = await auth.checkAuth(req, res, true);
                if (!discordID) {
                    res.writeHead(303, { Location: '/login.html' });
                    res.end();
                    return;
                }
                const form = new URLSearchParams(body);
                if (
                    !auth.verifyActionToken(
                        auth.getRequestSessionID(req),
                        'nsfwconfirm',
                        form.get('token')
                    )
                ) {
                    res.writeHead(403, { 'Content-Type': 'text/html' });
                    res.end(getTemplate('no-permission', 'misc'));
                    return;
                }
                auth.confirmAdult(discordID);
                res.writeHead(303, { Location: toLocalPath(form.get('return') || '/server/') });
                res.end();
            } else if (parsedurl === '/senddrawing') {
                await senddrawingAsync(req, res, body);
            } else if (
                parsedurl === '/changepassword' ||
                parsedurl === '/changepassword.html' ||
                parsedurl === '/change-password' ||
                parsedurl === '/change-password.html'
            ) {
                const discordID = await auth.checkAuth(req, res, true);
                if (discordID) {
                    await changepasswordpage.handleChangePassword(bot, req, res, body, discordID);
                } else {
                    res.writeHead(302, { Location: '/login.html' });
                    res.end();
                }
            } else if (
                parsedurl === '/setup2fa' ||
                parsedurl === '/setup2fa.html' ||
                parsedurl === '/setup-2fa' ||
                parsedurl === '/setup-2fa.html'
            ) {
                const discordID = await auth.checkAuth(req, res, true);
                if (discordID) {
                    await setup2fapage.handleSetup2FA(bot, req, res, body, discordID);
                } else {
                    res.writeHead(302, { Location: '/login.html' });
                    res.end();
                }
            } else if (
                parsedurl === '/disable2fa' ||
                parsedurl === '/disable2fa.html' ||
                parsedurl === '/disable-2fa' ||
                parsedurl === '/disable-2fa.html'
            ) {
                const discordID = await auth.checkAuth(req, res, true);
                if (discordID) {
                    await setup2fapage.handleDisable2FA(bot, req, res, body, discordID);
                } else {
                    res.writeHead(302, { Location: '/login.html' });
                    res.end();
                }
            } else if (parsedurl.startsWith('/food/')) {
                const discordID = await auth.checkAuth(req, res);
                if (discordID) {
                    await foodpage.handlePost(bot, req, res, discordID, body);
                }
            } else if (parsedurl === '/passkey/verify') {
                const type =
                    new URL(req.url, 'http://localhost').searchParams.get('type') || 'register';
                let data;
                try {
                    data = JSON.parse(body);
                } catch {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Invalid JSON' }));
                    return;
                }
                if (!data || typeof data !== 'object' || Array.isArray(data)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
                    return;
                }
                let discordID;

                if (type === 'login') {
                    // For login, we need to lookup discordID from credential ID
                    if (typeof data.id !== 'string' || !data.id) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, error: 'Missing credential ID' }));
                        return;
                    }
                    const passkey = auth.querySingle(
                        'SELECT discordID FROM passkeys WHERE credentialID = ?',
                        [data.id]
                    );

                    discordID = passkey ? passkey.discordID : null;
                } else {
                    discordID = await auth.checkAuth(req, res, true);
                }

                if (discordID) {
                    const result = await auth.verifyPasskey(discordID, type, data);
                    if (result.success && type === 'login') {
                        const sessionID = auth.createSession(discordID);
                        res.writeHead(200, {
                            'Set-Cookie': auth.getCookieHeader(sessionID),
                            'Content-Type': 'application/json',
                        });
                        res.end(JSON.stringify({ success: true, sessionID: sessionID }));
                    } else {
                        res.writeHead(result.success ? 200 : 400, {
                            'Content-Type': 'application/json',
                        });
                        res.end(JSON.stringify(result));
                    }
                } else {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            success: false,
                            error: 'Not authenticated or invalid credential',
                        })
                    );
                }
            } else {
                await auth.handleLoginRegister(req, res, body);
            }
        } catch (err) {
            console.error('POST handler error:', err);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end(getTemplate('internal-server-error', 'misc'));
            }
        }
    });
}

async function handleGet(req, res) {
    const parsedurl = new URL(req.url, 'http://localhost');
    const args = parsedurl.pathname.replaceAll('?', '/').split('/');

    switch (args[1]) {
        case 'passkey': {
            if (args[2] === 'options') {
                // This endpoint is fetched by client JS that calls response.json()
                // unconditionally, so it must ALWAYS answer with JSON. Without this
                // guard a throw here (or in checkAuth/getPasskeyOptions) fell
                // through to the outer handler's HTML error page, and the browser
                // reported it as the opaque "JSON.parse: unexpected character at
                // line 1 column 1" rather than anything actionable.
                try {
                    const type = parsedurl.searchParams.get('type') || 'register';
                    let discordID;
                    if (type === 'login') {
                        // For login, we need to lookup discordID by username first
                        const username = parsedurl.searchParams.get('username');
                        const user = auth.querySingle(
                            'SELECT discordID FROM users WHERE username = ?',
                            [username]
                        );

                        discordID = user ? user.discordID : null;
                    } else {
                        discordID = await auth.checkAuth(req, res, true);
                    }

                    if (discordID || type === 'login') {
                        const rawHost =
                            req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
                        const lastHost = String(rawHost).split(',').pop().trim().split(':')[0];
                        const configuredRpId = process.env.WEBAUTHN_RP_ID;
                        const rpId =
                            configuredRpId ||
                            (/^(?:[a-z0-9-]+\.)*discross\.net$/i.test(lastHost)
                                ? 'discross.net'
                                : lastHost === 'localhost' || lastHost === '127.0.0.1'
                                  ? lastHost
                                  : 'discross.net');
                        const options = auth.getPasskeyOptions(discordID, type, rpId);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(options));
                    } else {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'User not found or not authenticated' }));
                    }
                } catch (err) {
                    // Real cause goes to the server log; the client gets a clean
                    // JSON error it can show instead of a parse failure.
                    console.error('passkey options error:', err);
                    if (!res.headersSent) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(
                            JSON.stringify({
                                error: 'Could not create passkey options. Please try again.',
                            })
                        );
                    }
                }
            } else {
                // Any other /passkey/* GET is unknown — still answer with JSON,
                // since only JS ever hits these paths.
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unknown passkey endpoint' }));
            }
            break;
        }
        case 'send': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) await sendpage.sendMessage(bot, req, res, args, discordID);
            break;
        }
        case 'reply': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) await replypage.replyMessage(bot, req, res, args, discordID);
            break;
        }
        case 'switchtheme':
            toggleTheme(req, res);
            break;
        case 'simple':
            setSimpleMode(req, res);
            break;
        case 'ua':
            showUserAgent(req, res);
            break;
        case 'toggleImages':
            toggleImages(req, res);
            break;
        case 'logout': {
            // A GET that clears the session, so a cross-site link or image could
            // log the user out. Only same-site requests may log out.
            const discordID = await auth.checkAuth(req, res, true);
            if (discordID && !isCrossSiteRequest(req)) auth.logout(discordID);
            res.writeHead(302, { Location: '/' });
            res.end();
            break;
        }
        case 'server': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) await serverpage.processServer(bot, req, res, args, discordID);
            break;
        }
        case 'channels': {
            const discordID = await auth.checkAuth(req, res, true);
            if (args.length === 3) {
                if (discordID) {
                    await channelpage.processChannel(bot, req, res, args, discordID);
                } else if (isValidSnowflake(args[2]) && auth.isGuestChannel(args[2])) {
                    await guestpage.processGuestChannel(bot, req, res, args[2]);
                } else {
                    res.writeHead(303, {
                        Location: '/login.html?redirect=' + encodeURIComponent(req.url),
                    });
                    res.end();
                }
            } else if (args.length === 4) {
                if (discordID) {
                    if (args[3].length === 0) {
                        res.writeHead(302, { Location: `/channels/${args[2]}#end` });
                        res.end();
                    } else {
                        await channelreplypage.processChannelReply(bot, req, res, args, discordID);
                    }
                } else {
                    res.writeHead(303, {
                        Location: '/login.html?redirect=' + encodeURIComponent(req.url),
                    });
                    res.end();
                }
            } else {
                const redirectPath = discordID
                    ? isValidSnowflake(args[2])
                        ? `/channels/${args[2]}#end`
                        : '/server/'
                    : '/login.html?redirect=' + encodeURIComponent(req.url);
                res.writeHead(discordID ? 302 : 303, { Location: redirectPath });
                res.end();
            }
            break;
        }
        case 'guest_name':
            await guestpage.processGuestName(req, res);
            break;
        case 'guest_send':
            await guestsendpage.guestSend(bot, req, res);
            break;
        case 'jobs':
            res.writeHead(302, { Location: 'http://careers.mcdonalds.com/' });
            res.end();
            break;
        case 'upload': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) await uploadpage.processUpload(bot, req, res, args, discordID);
            break;
        }
        case 'pins': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) await pinspage.processPins(bot, req, res, args, discordID);
            break;
        }
        case 'signmessage': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) {
                const sendMetaPage = require('./pages/sendMeta');
                await sendMetaPage.sendMeta(bot, req, res, args[2]);
            }
            break;
        }
        case 'news': {
            const discordID = await auth.checkAuth(req, res, true);
            if (args.length >= 3 && args[2]) {
                await newspage.processNewsArticle(req, res, args, discordID);
            } else {
                await newspage.processNews(req, res, args, discordID);
            }
            break;
        }
        case 'draw': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) await drawpage.processDraw(bot, req, res, args, discordID);
            break;
        }
        // Unauthenticated harness for the Old 3DS single-canvas experiment. It cannot
        // send anything — it only renders draw.js against one <canvas> plus an event
        // readout, so it can be opened straight on the console for testing.
        case 'drawtest': {
            drawtestpage.processDrawTest(req, res);
            break;
        }
        case 'sendactioncode': {
            const discordID = await auth.checkAuth(req, res, true);
            if (!discordID) {
                res.writeHead(302, { Location: '/login.html' });
                res.end();
            } else {
                const returnPages = {
                    changepassword: '/change-password.html',
                    setup2fa: '/setup-2fa.html',
                    disable2fa: '/setup-2fa.html',
                };
                const actionParam = parsedurl.searchParams.get('action');
                // The DM only goes out for a link this session was served. The
                // cookie is SameSite=Lax, so without this a cross-site link or a
                // prefetch could make the logged-in user's account DM them a
                // verification code they never asked for.
                const tokenOk = auth.verifyActionToken(
                    auth.getRequestSessionID(req),
                    actionParam,
                    parsedurl.searchParams.get('token')
                );
                if (!returnPages[actionParam] || !tokenOk) {
                    res.writeHead(302, { Location: returnPages[actionParam] || '/server/' });
                    res.end();
                } else {
                    const sessionParam = parsedurl.searchParams.get('sessionID')
                        ? '?sessionID=' +
                          encodeURIComponent(parsedurl.searchParams.get('sessionID'))
                        : '';
                    const code = auth.createActionCode(discordID, actionParam);
                    const dmMessages = {
                        changepassword: `Your Discross verification code to change your password: **${code}**\nThis code expires in 10 minutes.`,
                        setup2fa: `Your Discross verification code to set up two-factor authentication: **${code}**\nThis code expires in 10 minutes.`,
                        disable2fa: `Your Discross verification code to disable two-factor authentication: **${code}**\nThis code expires in 10 minutes.`,
                    };
                    const dmResult = await bot.sendDM(discordID, dmMessages[actionParam]);
                    const returnPath = returnPages[actionParam];
                    res.writeHead(302, {
                        Location: dmResult.success
                            ? `${returnPath}${sessionParam}${sessionParam ? '&' : '?'}codesent=1`
                            : `${returnPath}${sessionParam}${sessionParam ? '&' : '?'}errortext=${encodeURIComponent('Could not send a verification code to your Discord DMs. Make sure you allow DMs from server members, then try again.')}`,
                    });
                    res.end();
                }
            }
            break;
        }
        case 'login.html':
        case 'login':
            await loginpage.processLogin(bot, req, res, args);
            break;
        case 'register.html':
        case 'register':
            await registerpage.processRegister(bot, req, res, args);
            break;
        case 'forgot.html':
        case 'forgot':
            await forgotpage.processForgot(bot, req, res, args);
            break;
        case 'change-password.html':
        case 'changepassword.html':
        case 'change-password':
        case 'changepassword':
            await changepasswordpage.processChangePassword(bot, req, res, args);
            break;
        case 'setup-2fa.html':
        case 'setup2fa.html':
        case 'setup-2fa':
        case 'setup2fa':
        case 'disable-2fa.html':
        case 'disable2fa.html':
        case 'disable-2fa':
        case 'disable2fa':
            await setup2fapage.processSetup2FA(bot, req, res, args);
            break;
        case 'index.html':
        case 'index':
            await indexpage.processIndex(bot, req, res, args);
            break;
        case 'privacy.html':
        case 'privacy':
            await privacypage.processPrivacy(bot, req, res, args);
            break;
        case 'terms.html':
        case 'terms':
            await termspage.processTerms(bot, req, res, args);
            break;
        case 'credits.html':
        case 'credits':
            await creditspage.processCredits(bot, req, res, args);
            break;
        case 'weather':
            await weatherpage.processWeather(req, res);
            break;
        case 'currency':
            await currencypage.processCurrency(req, res);
            break;
        case 'sports':
            await sportspage.processSports(req, res);
            break;
        case 'stocks':
            await stockspage.processStocks(req, res);
            break;
        case 'search':
            await searchpage.processSearch(bot, req, res);
            break;
        case 'tv':
            await tvpage.processTV(req, res);
            break;
        case 'movies': {
            // Optional auth check just to get discordID, but don't redirect if not logged in.
            const discordID = await auth.checkAuth(req, res, true);
            await moviespage.processMovies(req, res, discordID);
            break;
        }
        case 'food': {
            const discordID = await auth.checkAuth(req, res);
            if (discordID) await foodpage.handleGet(bot, req, res, discordID);
            break;
        }
        case 'foodProxy':
            await foodpage.foodProxy(req, res);
            break;
        case 'snake': {
            const { renderTemplate, resolveTheme, generateSEOMetadata } = require('./pages/utils');
            const theme = resolveTheme(req);
            const pageTitle = 'Snake - Discross';
            const finalHtml = renderTemplate(getTemplate('snake', 'misc'), {
                WHITE_THEME_ENABLED: theme.themeClass,
                PAGE_TITLE: pageTitle,
                SEO_METADATA: generateSEOMetadata(req, {
                    title: pageTitle,
                    description: 'Play Snake',
                }),
            });
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(finalHtml);
            break;
        }
        case 'discord':
            // OAuth logic (remains inline for now due to complexity, but grouped in switch)
            await handleDiscordOAuth(req, res, parsedurl);
            break;
        case 'imageProxy':
            await handleImageProxy(req, res, parsedurl, args);
            break;
        case 'fileProxy': {
            if (args[2] === 'external') {
                const encodedUrl = req.url.slice('/fileProxy/external/'.length).split('?')[0];
                const fullFileUrl = Buffer.from(encodedUrl, 'base64').toString();
                try {
                    const parsed = new URL(fullFileUrl);
                    const isAllowedExternalUrl =
                        parsed.protocol === 'https:' &&
                        parsed.hostname === 'x0.at' &&
                        !parsed.username &&
                        !parsed.password &&
                        (parsed.port === '' || parsed.port === '443');
                    if (isAllowedExternalUrl) {
                        await fileProxy(res, parsed.href, req);
                        break;
                    }
                } catch (e) {
                    // fall through to 403
                }
                res.writeHead(403, { 'Content-Type': 'text/html' });
                res.end(getTemplate('no-permission', 'misc'));
                break;
            }
            // Attachments only. Parse the joined URL first so `..` segments can't
            // climb out of /attachments/ into other paths on the Discord CDN. The
            // query string stays, since signed attachment URLs need it.
            let attachmentUrl = null;
            try {
                attachmentUrl = new URL(
                    `https://cdn.discordapp.com/attachments/${req.url.slice(11)}`
                );
            } catch (e) {
                // fall through to the 404 below
            }
            if (!attachmentUrl || !attachmentUrl.pathname.startsWith('/attachments/')) {
                await notFound.serve404(req, res, 'Page not found.', '/', 'Back to Home');
                break;
            }
            await fileProxy(res, attachmentUrl.href, req);
            break;
        }
        case 'wii': {
            // Old Wii "channel" clients redirected here (patched to point at
            // discross.net instead of their original streaming service) expect
            // this exact shape: GET /wii/time.html just needs to come back with
            // a valid Date header, which Node sets on every response by itself,
            // so any 200 works. GET /wii/ (and anything else under /wii/*) is
            // the client's real app entry point - just the normal site.
            if (args[2] === 'time.html') {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('ok');
            } else {
                await indexpage.processIndex(bot, req, res, args);
            }
            break;
        }
        case 'ico':
            if (args[2] === 'server' && args[3] && args[4]) {
                const discordID = await auth.checkAuth(req, res, true);
                const iconHash = args[4].replace('.gif', '');
                // Theme only applies for authenticated requests; guests always get dark.
                const themeValue = discordID ? resolveThemeValue(req) : 0;
                const theme = themeValue === 1 ? 'light' : themeValue === 2 ? 'amoled' : 'dark';
                await handleServerIcon(bot, res, args[3], iconHash, theme);
            } else {
                // Anything else under /ico/ would otherwise never get a response.
                await notFound.serve404(req, res, 'Page not found.', '/', 'Back to Home');
            }
            break;
        default:
            if (parsedurl.pathname === '/') {
                await indexpage.processIndex(bot, req, res, args);
            } else {
                const staticDir = path.resolve('pages/static');
                const filename = path.resolve(staticDir, sanitizer(parsedurl.pathname));
                // Compare whole path segments: a bare startsWith would let a sibling
                // such as pages/static-old/ through.
                if (filename !== staticDir && !filename.startsWith(staticDir + path.sep)) {
                    await notFound.serve404(req, res, 'Page not found.', '/', 'Back to Home');
                } else {
                    await servePage(filename, res, req);
                }
            }
    }
}

async function handleDiscordOAuth(req, res, parsedurl) {
    const discordID = await auth.checkAuth(req, res);
    if (!discordID) return;

    try {
        const query = parsedurl.searchParams;
        let accessToken = query.get('access_token');
        let tokenType = query.get('token_type') || 'Bearer';
        const code = query.get('code');

        if (code) {
            if (!DISCORD_CLIENT_SECRET) {
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end(getTemplate('discord-secret-not-configured', 'misc'));
                return;
            }
            const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
                method: 'POST',
                body: new URLSearchParams({
                    client_id: DISCORD_CLIENT_ID,
                    client_secret: DISCORD_CLIENT_SECRET,
                    grant_type: 'authorization_code',
                    code,
                    redirect_uri: DISCORD_REDIRECT_URL,
                }),
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                signal: AbortSignal.timeout(15000),
            });
            const tokenData = await tokenResponse.json().catch(() => ({}));
            if (!tokenResponse.ok || !tokenData.access_token) {
                // invalid_grant just means the code expired or was already used; not a bug.
                const logFn =
                    tokenData && tokenData.error === 'invalid_grant' ? console.warn : console.error;
                logFn('Discord OAuth code exchange failed:', JSON.stringify(tokenData));
                throw new Error('Discord did not accept the authorization. Please try again.');
            }
            // The token is only used for this one server-list sync and is never stored.
            accessToken = tokenData.access_token;
            tokenType = tokenData.token_type || 'Bearer';
        }

        if (!accessToken) {
            res.writeHead(302, { Location: '/' });
            res.end();
            return;
        }

        const oauthClient = new SnowTransfer(`${tokenType} ${accessToken}`);
        const user = await oauthClient.user.getSelf();
        if (user && user.id === discordID) {
            const guilds = await oauthClient.user.getGuilds();
            const readyServers = guilds
                .filter((e) => bot.client.guilds.cache.has(e.id))
                .map((e) => ({ serverID: e.id, discordID, icon: e.icon }));

            auth.insertServers(readyServers);

            // Icon sync logic
            for (const srv of readyServers) {
                if (srv.icon) {
                    const serverDir = path.resolve(
                        'pages/static/ico/server',
                        sanitizer(srv.serverID)
                    );
                    await fs.promises.mkdir(serverDir, { recursive: true });
                    const isAnimated = srv.icon.startsWith('a_');
                    const ext = isAnimated ? 'gif' : 'png';
                    const iconUrl = `https://cdn.discordapp.com/icons/${srv.serverID}/${srv.icon}.${ext}?size=128`;
                    const iconResponse = await fetch(iconUrl, {
                        signal: AbortSignal.timeout(10000),
                    });
                    if (iconResponse.ok) {
                        const contentLength = parseInt(
                            iconResponse.headers.get('content-length') || '0',
                            10
                        );
                        if (contentLength > 5 * 1024 * 1024) continue;
                        const buffer = Buffer.from(await iconResponse.arrayBuffer());
                        if (buffer.length > 5 * 1024 * 1024) continue;
                        const finalPath = path.resolve(
                            serverDir,
                            sanitizer(`${srv.icon.replace('a_', '')}.gif`)
                        );
                        if (isAnimated) {
                            await fs.promises.writeFile(finalPath, buffer);
                        } else {
                            await sharp(buffer).toFile(finalPath);
                        }
                    }
                }
            }

            const state = query.get('state') || '';
            const returnPath = state.startsWith('return:') ? state.slice(7) : '';
            if (returnPath.startsWith('/')) {
                // toLocalPath drops anything that could make the target off-site,
                // such as the tab in "/<TAB>/evil.example" that browsers strip
                // before resolving the Location header into "//evil.example".
                res.writeHead(302, { Location: toLocalPath(returnPath, '/server/') });
                res.end();
            } else if (state === 'sync') {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(getTemplate('sync-complete-script', 'misc'));
            } else {
                res.writeHead(302, { Location: '/server/' });
                res.end();
            }
        } else {
            res.writeHead(302, { Location: '/' });
            res.end();
        }
    } catch (e) {
        // A refused code was already logged above, with Discord's reason.
        const refused = String(e?.message).startsWith('Discord did not accept');
        (refused ? console.warn : console.error)('OAuth error:', e);
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(
            getTemplate('generic-error', 'misc').replace(
                '{{ERROR_DETAILS}}',
                escapeHtml(e.message || 'OAuth authentication failed.')
            )
        );
    }
}

async function handleImageProxy(req, res, parsedurl, args) {
    const isFull = parsedurl.searchParams.get('full') === '1';
    if (args[2] === 'external') {
        const encodedUrl = req.url.slice(EXTERNAL_PROXY_PREFIX_LENGTH).split('?')[0];
        const fullImageUrl = Buffer.from(encodedUrl, 'base64').toString();
        await imageProxy(req, res, fullImageUrl, isFull);
    } else if (args[2] === 'sticker') {
        const stickerId = (args[3] || '').replace(/\.[^.]*$/, '');
        if (!isValidSnowflake(stickerId)) {
            await notFound.serve404(req, res, 'Page not found.', '/', 'Back to Home');
            return;
        }
        // GIF stickers live at .gif; PNG and APNG stickers at .png.
        const stickerExt = /\.gif$/i.test(args[3] || '') ? 'gif' : 'png';
        await imageProxy(
            req,
            res,
            `https://media.discordapp.net/stickers/${stickerId}.${stickerExt}`,
            isFull
        );
    } else if (args[2] === 'app-icon') {
        const appId = args[3];
        const iconFile = args[4] || '';
        if (!isValidSnowflake(appId) || !/^[A-Za-z0-9_]+\.[a-z]{3,4}$/.test(iconFile)) {
            await notFound.serve404(req, res, 'Page not found.', '/', 'Back to Home');
            return;
        }
        await imageProxy(
            req,
            res,
            `https://cdn.discordapp.com/app-icons/${appId}/${iconFile}`,
            isFull
        );
    } else {
        const urlObj = new URL(req.url, 'http://localhost');
        urlObj.searchParams.delete('full');
        const prefix = args[2] === 'emoji' ? 'emojis' : 'attachments';
        const imagePath =
            args[2] === 'emoji' ? urlObj.pathname.slice(18) : urlObj.pathname.slice(12);
        let parsedTarget = null;
        try {
            parsedTarget = new URL(
                `https://cdn.discordapp.com/${prefix}/${imagePath}${urlObj.search}`
            );
        } catch (e) {
            // fall through to 404
        }
        if (!parsedTarget || !parsedTarget.pathname.startsWith(`/${prefix}/`)) {
            await notFound.serve404(req, res, 'Page not found.', '/', 'Back to Home');
            return;
        }
        await imageProxy(req, res, parsedTarget.href, isFull);
    }
}

// Most error responses are short HTML fragments (e.g. "The bot isn't
// connected"). Sent bare they render as unstyled text on a white page, so any
// text/html body that isn't a full document is wrapped in the site's message
// page, keeping the header, theme and a way back.
const MESSAGE_PAGE_HEADINGS = {
    400: 'Something looks off',
    401: 'You need to log in',
    403: "You can't do that here",
    404: 'Not found',
    413: 'That was too large',
    429: 'Slow down',
    500: 'Something went wrong',
    502: 'Discord is having trouble',
    503: 'Discross is reconnecting',
};

// Error messages and test pages never name themselves, so search engines are told
// to leave them out. They still carry {$PAGE_TITLE}/{$SEO_METADATA} in
// the shared head. Only the <head> is touched, so text in the page body (such as
// a chat message) can never trigger the substitution.
function fillHeadDefaults(req, html) {
    const headEnd = html.search(/<\/head>/i);
    if (headEnd === -1) return html;
    const head = html
        .slice(0, headEnd)
        .replace('{$PAGE_TITLE}', escapeHtml(SITE_TITLE))
        .replace('{$SEO_METADATA}', () => generateSEOMetadata(req, { noindex: true }));
    return head + html.slice(headEnd);
}

function wrapHtmlFragments(req, res) {
    // Pages differ between the normal and the simple HTML (User-Agent or the
    // "simple" cookie), so browsers must not reuse one for the other. Old
    // console browsers cache aggressively, so simple pages are never cached.
    const originalWriteHead = res.writeHead;
    res.writeHead = function (statusCode, ...args) {
        try {
            const headers = args.find((arg) => arg && typeof arg === 'object');
            const type = String(
                (headers && (headers['Content-Type'] || headers['content-type'])) ||
                    res.getHeader('Content-Type') ||
                    ''
            );
            if (type.startsWith('text/html')) {
                res.setHeader('Vary', 'User-Agent, Cookie');
                if (wantsSimpleHtml(req)) {
                    if (headers) {
                        delete headers['Cache-Control'];
                        delete headers['cache-control'];
                    }
                    res.setHeader('Cache-Control', 'no-cache');
                }
            }
        } catch (err) {
            console.error('Failed to set HTML cache headers:', err);
        }
        return originalWriteHead.call(this, statusCode, ...args);
    };
    const originalEnd = res.end;
    res.end = function (chunk, ...rest) {
        try {
            const body = Buffer.isBuffer(chunk) ? null : chunk;
            const contentType = String(res.getHeader('Content-Type') || '');
            if (
                typeof body === 'string' &&
                body.trim() &&
                contentType.startsWith('text/html') &&
                !res.getHeader('Content-Length') &&
                !/<html[\s>]|<!doctype/i.test(body)
            ) {
                // A page can name its own heading (e.g. the 18+ gate) by setting
                // res.pageHeading before it responds.
                const heading =
                    res.pageHeading ||
                    MESSAGE_PAGE_HEADINGS[res.statusCode] ||
                    (res.statusCode >= 400 ? 'Something went wrong' : 'Discross');
                chunk = renderTemplate(messagePageTemplate, {
                    WHITE_THEME_ENABLED: getPageThemeAttr(req),
                    HEADING: heading,
                    MESSAGE: body,
                    PAGE_TITLE: `${heading} - Discross`,
                });
            }
            if (
                typeof chunk === 'string' &&
                String(res.getHeader('Content-Type') || '').startsWith('text/html') &&
                (chunk.includes('{$PAGE_TITLE}') || chunk.includes('{$SEO_METADATA}'))
            ) {
                chunk = fillHeadDefaults(req, chunk);
            }
            if (
                wantsSimpleHtml(req) &&
                (typeof chunk === 'string' || Buffer.isBuffer(chunk)) &&
                String(res.getHeader('Content-Type') || '').startsWith('text/html') &&
                !res.getHeader('Content-Length')
            ) {
                chunk = downgradeHtml(chunk.toString());
            }
        } catch (err) {
            console.error('Failed to wrap HTML fragment:', err);
        }
        return originalEnd.call(this, chunk, ...rest);
    };
}

// Session IDs are UUIDv4s. Anything else in a ?sessionID= parameter is dropped
// before routing so a crafted value can never be echoed back into a page.
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripInvalidSessionParam(req) {
    if (!req.url.includes('sessionID')) return;
    const url = new URL(req.url, 'http://localhost');
    const values = url.searchParams.getAll('sessionID');
    if (values.length === 0 || (values.length === 1 && SESSION_ID_PATTERN.test(values[0]))) {
        return;
    }
    const valid = values.find((value) => SESSION_ID_PATTERN.test(value));
    url.searchParams.delete('sessionID');
    if (valid) url.searchParams.set('sessionID', valid);
    req.url = url.pathname + url.search;
}

server.on('request', async (req, res) => {
    // "//" and "/\\" read as the start of a host name, which new URL() rejects as invalid.
    req.url = req.url.replace(/^[/\\]{2,}/, '/');
    // Security headers applied to every response. Set via setHeader (not
    // writeHead) so they persist through the many writeHead calls downstream.
    // Referrer-Policy is the important one here: sessions can ride in the URL
    // (?sessionID=…) for cookieless legacy consoles, so we must never leak the
    // full URL in the Referer header to external images/links.
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Pages are only ever framed by Discross itself (webapp.html, the OAuth
    // sync iframe), so refuse cross-origin framing to prevent clickjacking.
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    // The pages rely on inline scripts and styles for legacy-console support, so
    // this can't restrict script sources. It still stops injected markup from
    // re-pointing <base>, posting forms off-site or framing the site elsewhere.
    res.setHeader(
        'Content-Security-Policy',
        "base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
    );
    // Compression sits underneath the HTML wrapper, so it sees the final page.
    enableCompression(req, res);
    wrapHtmlFragments(req, res);

    if (req.url.startsWith('//')) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(getTemplate('invalid-request-url', 'misc'));
        return;
    }

    try {
        stripInvalidSessionParam(req);
    } catch {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(getTemplate('invalid-request-url', 'misc'));
        return;
    }

    try {
        if (req.method === 'POST') {
            await handlePost(req, res);
        } else {
            await handleGet(req, res);
        }
    } catch (err) {
        console.error('Request error:', err);
        if (sentryEnabled) Sentry.captureException(err);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end(getTemplate('internal-server-error', 'misc'));
        }
    }
});

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Failed to start server.`);
        process.exit(1);
    } else {
        console.error('Server error:', err);
    }
});

bot.startBot().catch((err) => {
    console.error('Discord bot failed to start:', err.message);
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
    console.log(`Discross running on port ${PORT}`);
});
