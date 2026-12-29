'use strict';
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { getTemplate } = require('./utils');
const { isSafePublicUrl, safeLookup } = require('./imageProxy');

const { PROXIED_UPLOAD_HOSTS } = require('../src/uploadHost');
const ALLOWED_FILE_PROXY_HOSTS = new Set(['cdn.discordapp.com', ...PROXIED_UPLOAD_HOSTS]);

// Proxied files are user uploads served from this origin. Anything a browser
// would execute (HTML, SVG, XML, scripts) is downgraded to plain text, and the
// sandbox CSP stops it running even if a browser sniffs it anyway.
const ACTIVE_CONTENT_TYPE =
    /^(text\/html|application\/xhtml|image\/svg|text\/xml|application\/xml|[a-z]+\/(x-)?(java|ecma)script)/i;

function safeContentType(upstreamType) {
    const type = upstreamType || 'application/octet-stream';
    return ACTIVE_CONTENT_TYPE.test(type.trim()) ? 'text/plain; charset=utf-8' : type;
}

// Idle time allowed on the upstream socket. Media streams keep data flowing, so
// this only trips on stalled connections that would otherwise pin a socket.
const UPSTREAM_IDLE_TIMEOUT_MS = 30 * 1000;

exports.fileProxy = async function fileProxy(res, urlStr, req, redirects = 0) {
    if (redirects > 5) {
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end(getTemplate('generic-error', 'misc'));
        }
        return;
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(urlStr);
    } catch (e) {
        if (!res.headersSent) {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end(getTemplate('no-permission', 'misc'));
        }
        return;
    }

    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        if (!res.headersSent) {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end(getTemplate('no-permission', 'misc'));
        }
        return;
    }

    if (!ALLOWED_FILE_PROXY_HOSTS.has(parsedUrl.hostname)) {
        if (!res.headersSent) {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end(getTemplate('no-permission', 'misc'));
        }
        return;
    }

    const normalizedUrl = parsedUrl.href;
    if (!(await isSafePublicUrl(normalizedUrl))) {
        if (!res.headersSent) {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end(getTemplate('no-permission', 'misc'));
        }
        return;
    }

    // Basically image proxy but without image-specific stuff.
    // Forwards Range headers so audio/video seeking works in <audio>/<video> elements.
    const reqHeaders = {};
    if (req && req.headers && req.headers['range']) {
        reqHeaders['Range'] = req.headers['range'];
    }
    reqHeaders['User-Agent'] = 'Discross/1.0';

    const client = normalizedUrl.startsWith('http:') ? http : https;
    let onClose = () => {};
    const upstream = client.get(
        normalizedUrl,
        { headers: reqHeaders, lookup: safeLookup, timeout: UPSTREAM_IDLE_TIMEOUT_MS },
        (proxyRes) => {
            if (
                [301, 302, 303, 307, 308].includes(proxyRes.statusCode) &&
                proxyRes.headers['location']
            ) {
                res.removeListener('close', onClose);
                proxyRes.destroy();
                try {
                    const nextUrl = new URL(proxyRes.headers['location'], normalizedUrl).href;
                    return exports.fileProxy(res, nextUrl, req, redirects + 1);
                } catch (e) {
                    if (!res.headersSent) {
                        res.writeHead(502, { 'Content-Type': 'text/html' });
                        res.end(getTemplate('generic-error', 'misc'));
                    }
                    return;
                }
            }

            const responseHeaders = {
                'Content-Type': safeContentType(proxyRes.headers['content-type']),
                'Content-Security-Policy': "default-src 'none'; sandbox",
                'X-Content-Type-Options': 'nosniff',
            };
            // Forward headers that matter for streaming / seeking
            if (proxyRes.headers['content-length'])
                responseHeaders['Content-Length'] = proxyRes.headers['content-length'];
            if (proxyRes.headers['content-disposition'])
                responseHeaders['Content-Disposition'] = proxyRes.headers['content-disposition'];
            if (proxyRes.headers['content-range'])
                responseHeaders['Content-Range'] = proxyRes.headers['content-range'];
            if (proxyRes.headers['accept-ranges'])
                responseHeaders['Accept-Ranges'] = proxyRes.headers['accept-ranges'];

            res.writeHead(proxyRes.statusCode, responseHeaders);
            // A body that dies part-way can't be repaired once headers are out;
            // dropping the connection tells the browser it was cut short.
            proxyRes.on('error', () => res.destroy());
            proxyRes.pipe(res);
        }
    );

    // Stop pulling from the origin as soon as the visitor goes away (a seek in
    // a video, a closed tab) or the origin stalls.
    onClose = () => upstream.destroy();
    res.on('close', onClose);
    upstream.on('timeout', () => upstream.destroy(new Error('Upstream file request timed out')));
    upstream.on('error', (err) => {
        console.error('Error fetching file:', err);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/html' });
            if ((err.message || err).toString().includes('error reading from remote stream')) {
                res.end(getTemplate('proxy-timeout-error', 'misc'));
            } else {
                res.end(getTemplate('generic-error', 'misc'));
            }
        } else {
            res.destroy();
        }
    });
};
