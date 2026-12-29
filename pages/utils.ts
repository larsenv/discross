'use strict';
/**
 * Shared utility functions used across multiple page modules.
 */

const https = require('https');
const fs = require('fs');

/**
 * Cache-busting token for the stylesheet, derived from main.css's mtime.
 *
 * Legacy console browsers (DSi/3DS Opera, PS3, etc.) cache /css/main.css very
 * aggressively — max-age=3600 with no version param means they can serve a
 * stale stylesheet for an hour or more and won't revalidate on reload. That
 * makes CSS fixes appear not to take effect on the device. Appending ?v=<mtime>
 * forces a re-fetch whenever the file changes, while unrelated deploys (which
 * don't touch main.css) keep the same token and the cache stays warm.
 */
const CSS_VERSION = (function () {
    try {
        return String(Math.trunc(fs.statSync('pages/static/css/main.css').mtimeMs));
    } catch (err) {
        // If the file can't be stat'd, fall back to process start time.
        return String(Date.now());
    }
})();

/**
 * Cache-busting token for draw.js, derived from its mtime.
 *
 * The Wii Internet Channel (Opera 9) caches /js/draw.js extremely aggressively.
 * Without a version query string, the Wii won't re-fetch the script even after
 * server-side fixes are deployed, making all JS changes invisible to the device.
 */
function getDrawJsVersion() {
    return getFileVersion('pages/static/js/draw.js');
}

function getChannelJsVersion() {
    return getFileVersion('pages/static/js/channel.js');
}

// mtime tokens and processed templates, kept in memory so rendering a page
// doesn't hit the disk once per template. Both are dropped whenever anything
// under pages/templates or pages/static/js changes (see watchTemplateFiles).
const fileVersionCache = new Map();
const templateCache = new Map();

function getFileVersion(filePath) {
    let version = fileVersionCache.get(filePath);
    if (version === undefined) {
        try {
            version = String(Math.trunc(fs.statSync(filePath).mtimeMs));
        } catch (err) {
            version = String(Date.now());
        }
        fileVersionCache.set(filePath, version);
    }
    return version;
}

function clearTemplateCache() {
    templateCache.clear();
    fileVersionCache.clear();
}

function watchTemplateFiles() {
    for (const dir of ['pages/templates', 'pages/static/js']) {
        try {
            const watcher = fs.watch(
                dir,
                { recursive: true, persistent: false },
                clearTemplateCache
            );
            watcher.on('error', (err) => {
                console.error(`Template watcher error for ${dir}:`, err);
            });
        } catch (err) {
            console.error(`Failed to watch ${dir} for template changes:`, err);
        }
    }
}

watchTemplateFiles();

/**
 * Loads a component template from the pages/templates folder.
 *
 * @param {string} name - The name of the template file (without .html).
 * @param {string} [folder="channel"] - The subfolder within pages/templates.
 * @returns {string} The template content.
 */
function getTemplate(name, folder = 'channel') {
    const folderPath = folder ? `${folder}/` : '';
    const filePath = `pages/templates/${folderPath}${name}.html`;
    const cached = templateCache.get(filePath);
    if (cached !== undefined) return cached;
    try {
        let content = fs.readFileSync(filePath, 'utf-8');
        // Cache-bust the stylesheet so legacy browsers re-fetch it when it changes.
        content = content.replace('/css/main.css', `/css/main.css?v=${CSS_VERSION}`);
        content = content.replace('/js/draw.js"', `/js/draw.js?v=${getDrawJsVersion()}"`);
        content = content.replace('/js/channel.js"', `/js/channel.js?v=${getChannelJsVersion()}"`);
        templateCache.set(filePath, content);
        return content;
    } catch (err) {
        console.error(`Failed to load template ${filePath}:`, err);
        return '';
    }
}

/**
 * Loads and renders a full page template, including the common head partial.
 *
 * @param {string} name - The name of the template file (without .html).
 * @param {string} [folder=""] - The subfolder within pages/templates.
 * @param {object} [data={}] - A map of placeholder keys to replacement values.
 * @returns {string} The rendered page content.
 */
function loadAndRenderPageTemplate(name, folder = '', data = {}) {
    const path = folder ? `${folder}/${name}` : `/${name}`;
    return render(path, data);
}

/**
 * Escapes page-title text for <title>. The unfilled {$PAGE_TITLE} placeholder
 * survives untouched so templates can be rendered in two passes.
 *
 * @param {string} text - Plain-text title.
 * @returns {string}
 */
function titleText(text) {
    return escapeHtml(String(text));
}

/**
 * Stops text from being treated as a template placeholder.
 *
 * renderTemplate resolves placeholders by plain text search, in order, over the
 * whole page, so Discord-controlled text containing a literal "{$SESSION_ID}"
 * (a message, an embed's url, a username) would be swapped for the viewer's real
 * session ID by the page-level render, and a link built from it would leak the
 * session. Apply this to HTML built from outside text before a page template
 * receives it. The entity renders as the same character in the browser.
 *
 * @param {string} html - HTML (or text) that may contain "{$".
 * @returns {string}
 */
function neutralizePlaceholders(html) {
    return String(html ?? '').replace(/\{\$/g, '{&#36;');
}

/**
 * Replaces multiple template placeholders in a string.
 *
 * @param {string} template - The template string with {$PLACEHOLDER} tags.
 * @param {Object.<string, string>} data - A map of placeholder keys to replacement values.
 * @returns {string} The rendered template.
 */
function renderTemplate(template, data) {
    if (!template) return '';
    if (!data) data = {};
    // Nothing to fill in. This runs for every mention, emoji and message on a
    // page, mostly on small fragments, so skip the work below when it can't
    // change anything.
    if (!template.includes('{$')) return template;

    // Without a title, leave the placeholder so a later pass (or the response
    // wrapper in index.ts) supplies it; filling a default here would bake it
    // in before the page knows its real name. The raw title never reaches the
    // page: it lands in <title>, and callers pass plain text that can include
    // server names and query strings.
    const pageTitle = titleText(data.PAGE_TITLE ?? '{$PAGE_TITLE}');

    let result = template;
    const fill = (key, value) => {
        // Normalize key: remove surrounding {$$} if present
        let normalizedKey = key;
        if (normalizedKey.startsWith('{$') && normalizedKey.endsWith('}')) {
            normalizedKey = normalizedKey.slice(2, -1);
        }
        const placeholder = `{$${normalizedKey}}`;
        if (!result.includes(placeholder)) return;
        result = result.split(placeholder).join(value ?? '');
    };

    // Global template variables first, then the caller's, in the order given.
    // A value the caller provides takes precedence over the global one.
    const globals = getGlobalTemplateData();
    for (const key of GLOBAL_TEMPLATE_KEYS) {
        if (key === 'PAGE_TITLE') {
            fill(key, pageTitle);
        } else if (Object.prototype.hasOwnProperty.call(data, key)) {
            fill(key, data[key]);
        } else if (key === 'COMMON_HEAD') {
            // Only looked up when the template includes the shared head.
            if (result.includes('{$COMMON_HEAD}')) fill(key, getTemplate('head', 'partials'));
        } else {
            fill(key, globals[key]);
        }
    }
    for (const key of Object.keys(data)) {
        if (!GLOBAL_TEMPLATE_KEY_SET.has(key)) fill(key, data[key]);
    }

    // Secondary pass for global templates that might have injected more placeholders
    if (result.includes('{$PAGE_TITLE}') && data.PAGE_TITLE !== undefined) {
        result = result.split('{$PAGE_TITLE}').join(pageTitle);
    }
    if (result.includes('{$SEO_METADATA}') && data.SEO_METADATA !== undefined) {
        result = result.split('{$SEO_METADATA}').join(data.SEO_METADATA);
    }

    return result;
}

const GLOBAL_TEMPLATE_KEYS = [
    'DISCORD_CLIENT_ID',
    'DISCORD_REDIRECT_URL',
    'DISCORD_REDIRECT_URL_ENCODED',
    'PAGE_TITLE',
    'SEO_METADATA',
    'COMMON_HEAD',
];
const GLOBAL_TEMPLATE_KEY_SET = new Set(GLOBAL_TEMPLATE_KEYS);

// The values behind the global placeholders. They come from the environment,
// which is read on every call (it can be filled in after this module loads),
// but only re-derived when it actually changed.
let globalTemplateData = null;
let globalTemplateEnv = [undefined, undefined];

function getGlobalTemplateData() {
    const clientId = process.env.DISCORD_CLIENT_ID;
    const rawRedirectUrl = process.env.DISCORD_REDIRECT_URL;
    if (
        !globalTemplateData ||
        globalTemplateEnv[0] !== clientId ||
        globalTemplateEnv[1] !== rawRedirectUrl
    ) {
        const redirectUrl = (rawRedirectUrl || '').trim();
        globalTemplateEnv = [clientId, rawRedirectUrl];
        globalTemplateData = {
            DISCORD_CLIENT_ID: clientId,
            DISCORD_REDIRECT_URL: redirectUrl,
            DISCORD_REDIRECT_URL_ENCODED: encodeURIComponent(redirectUrl),
            // Leaves the placeholder in place for the secondary pass above.
            SEO_METADATA: '{$SEO_METADATA}',
        };
    }
    return globalTemplateData;
}

/**
 * Returns true if `id` is a plausible Discord snowflake (16-20 decimal digits).
 *
 * @param {string} id
 * @returns {boolean}
 */
function isValidSnowflake(id) {
    return typeof id === 'string' && /^[0-9]{16,20}$/.test(id);
}

/**
 * Returns true if the Discord bot client is ready to serve requests.
 *
 * @param {object} bot - The bot module object.
 * @returns {boolean}
 */
function isBotReady(bot) {
    return (
        bot !== null &&
        bot !== undefined &&
        bot.client !== null &&
        bot.client !== undefined &&
        (typeof bot.client.isReady === 'function' ? bot.client.isReady() : !!bot.client.uptime)
    );
}

/**
 * Constructs the base URL (scheme + host) from an incoming HTTP request.
 *
 * @param {object} req - Node.js IncomingMessage.
 * @returns {string}
 */
/**
 * Reduces a URL (absolute, relative or a Referer) to a path on this site.
 *
 * Only the path, query and hash are kept, and leading slashes/backslashes are
 * collapsed so the result can never be a protocol-relative `//evil.example`
 * that browsers would treat as an off-site redirect.
 *
 * @param {string} target - URL or path supplied by the client.
 * @param {string} [fallback='/'] - Returned when the target can't be parsed.
 * @returns {string}
 */
function toLocalPath(target, fallback = '/') {
    try {
        const url = new URL(String(target ?? ''), 'http://localhost');
        return '/' + url.pathname.replace(/^[/\\]+/, '') + url.search + url.hash;
    } catch {
        return fallback;
    }
}

/**
 * The address this request came in on, for redirects. Old devices stay on http:
 * most of them can't open the https site at all.
 */
function getBaseUrl(req) {
    const scheme = req.socket && req.socket.encrypted ? 'https' : 'http';
    const host =
        lastHeaderValue(req.headers['x-forwarded-host']) || req.headers.host || 'localhost';
    return scheme + '://' + host;
}

// A proxy may append to these headers, so only the last value is sure to be ours:
// the ones before it can come from the client.
function lastHeaderValue(value) {
    return (
        String(value || '')
            .split(',')
            .pop() ?? ''
    ).trim();
}

/**
 * The site address to give search engines and link previews. Use it for metadata
 * only, never for redirects or links (see getBaseUrl).
 *
 * discross.net answers on both http and https, and a reverse proxy ends the TLS
 * connection before it gets here, so the connection's own scheme is always http.
 * discross.net is therefore always named as https.
 *
 * @param {object} req - Node.js IncomingMessage.
 * @returns {string}
 */
function getPublicUrl(req) {
    const host =
        lastHeaderValue(req.headers['x-forwarded-host']) || req.headers.host || 'localhost';
    if (/^(?:[a-z0-9-]+\.)*discross\.net(?::\d+)?$/i.test(host)) return 'https://discross.net';

    const isHttps =
        req.socket?.encrypted ||
        lastHeaderValue(req.headers['x-forwarded-proto']).toLowerCase() === 'https';
    return (isHttps ? 'https://' : 'http://') + host;
}

// Public pages that answer on more than one path, by first path segment, and the
// one address search engines should list. These match the paths in sitemap.xml.
const CANONICAL_PATHS = new Map([
    ['', '/'],
    ['index', '/'],
    ['index.html', '/'],
    ['wii', '/'],
    ['login', '/login.html'],
    ['login.html', '/login.html'],
    ['register', '/register.html'],
    ['register.html', '/register.html'],
    ['privacy', '/privacy.html'],
    ['privacy.html', '/privacy.html'],
    ['terms', '/terms.html'],
    ['terms.html', '/terms.html'],
    ['credits', '/credits.html'],
    ['credits.html', '/credits.html'],
    ['weather', '/weather'],
    ['sports', '/sports'],
    ['stocks', '/stocks'],
    ['currency', '/currency'],
    ['tv', '/tv'],
    ['movies', '/movies'],
    ['search', '/search'],
]);

function getCanonicalPath(req) {
    const { pathname } = new URL(req.url, 'http://localhost');
    return CANONICAL_PATHS.get(pathname.split('/')[1]) || pathname.replace(/\/+$/, '') || '/';
}

const SITE_TITLE = 'Discross - Use Discord on Old Browsers and Retro Consoles';
const SITE_DESCRIPTION =
    'Discross lets you use Discord in almost any web browser, including Nintendo 3DS, DSi, Wii, PSP, PS3, Dreamcast, Kindle and Windows 95, 98 and XP. Free and open source.';

/**
 * Generates SEO metadata HTML (meta tags, JSON-LD, canonical).
 *
 * @param {object} req - Node.js IncomingMessage.
 * @param {object} options - SEO options (title, description, type, image, noindex).
 * @returns {string}
 */
function generateSEOMetadata(
    req,
    options: {
        title?: string;
        description?: string;
        type?: string;
        image?: string;
        noindex?: boolean;
    } = {}
) {
    const baseUrl = getPublicUrl(req);
    const path = getCanonicalPath(req);
    const url = baseUrl + path;

    const title = options.title || SITE_TITLE;
    const description = options.description || SITE_DESCRIPTION;
    const type = options.type || 'website';
    const image = options.image || baseUrl + '/resources/logo_full.png';
    const siteName = 'Discross';

    let html = `
    <meta name="description" content="${escapeHtml(description)}" />
    <link rel="canonical" href="${escapeHtml(url)}" />
    ${options.noindex ? '<meta name="robots" content="noindex" />' : ''}

    <!-- Open Graph -->
    <meta property="og:type" content="${escapeHtml(type)}" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:image" content="${escapeHtml(image)}" />
    <meta property="og:url" content="${escapeHtml(url)}" />
    <meta property="og:site_name" content="${escapeHtml(siteName)}" />

    <!-- Twitter Card -->
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(title)}" />
    <meta name="twitter:description" content="${escapeHtml(description)}" />
    <meta name="twitter:image" content="${escapeHtml(image)}" />
    `;

    // JSON-LD structured data: the home page describes the site and the app, and
    // every other page describes itself as a part of that site.
    const homeUrl = baseUrl + '/';
    const website = {
        '@type': 'WebSite',
        '@id': homeUrl + '#website',
        name: siteName,
        url: homeUrl,
    };
    const jsonLd =
        path === '/'
            ? {
                  '@context': 'https://schema.org',
                  '@graph': [
                      website,
                      {
                          '@type': 'WebApplication',
                          name: siteName,
                          url: homeUrl,
                          description,
                          image,
                          applicationCategory: 'CommunicationApplication',
                          operatingSystem: 'Any with a web browser',
                          offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
                      },
                  ],
              }
            : {
                  '@context': 'https://schema.org',
                  '@type': 'WebPage',
                  name: title,
                  url,
                  description,
                  isPartOf: website,
              };

    // The page's own query string (e.g. a weather city) reaches this JSON, so keep
    // '</script>' and HTML comments from ending the block early.
    const jsonLdText = JSON.stringify(jsonLd)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    html += `\n    <script type="application/ld+json">${jsonLdText}</script>`;

    return html;
}

/**
 * The title and SEO tags a page passes to renderTemplate.
 *
 * @param {object} req - Node.js IncomingMessage.
 * @param {string} title - Plain-text page title.
 * @param {string} description - Plain-text description.
 * @param {object} [extra] - Extra generateSEOMetadata options (e.g. { noindex: true }).
 * @returns {{PAGE_TITLE: string, SEO_METADATA: string}}
 */
function pageMeta(req, title, description, extra = {}) {
    return {
        PAGE_TITLE: title,
        SEO_METADATA: generateSEOMetadata(req, { title, description, ...extra }),
    };
}

function escapeHtml(text) {
    if (!text) return '';
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * Parses the Cookie header of a request into a plain object.
 *
 * @param {object} req - Node.js IncomingMessage.
 * @returns {Record<string, string>}
 */
function parseCookies(req) {
    const result = {};
    const raw = req?.headers?.cookie;
    if (!raw) return result;
    raw.split(';').forEach((cookie) => {
        const parts = cookie.split('=');
        const key = parts.shift().trim();
        const val = parts.join('=');
        try {
            result[key] = decodeURIComponent(val);
        } catch (e) {
            result[key] = val; // Fallback to raw value if decoding fails
        }
    });
    return result;
}

/**
 * Theme configuration for dark (0), light (1), and AMOLED (2) themes.
 */
const THEME_CONFIG = {
    0: {
        boxColor: '#222327',
        authorText: '#ffffff',
        replyText: '#b5bac1',
        barColor: '#808080',
    },
    1: {
        boxColor: '#ffffff',
        authorText: '#000000',
        replyText: '#000000',
        barColor: '#808080',
        themeClass: 'class="light-theme"',
    },
    2: {
        boxColor: '#141416',
        authorText: '#ffffff',
        replyText: '#b5bac1',
        barColor: '#808080',
        themeClass: 'class="amoled-theme"',
    },
};

/** Random emoji codepoints used in the channel input area. */
const RANDOM_EMOJIS = ['1f62d', '1f480', '2764-fe0f', '1f44d', '1f64f', '1f389', '1f642'];

/**
 * Resolves the active theme index (0=dark, 1=light, 2=amoled) from a request,
 * reading the `theme` URL param first and falling back to the `whiteThemeCookie`
 * cookie. Unrecognized or absent values resolve to 0 (dark). Single source of
 * truth shared by getPageThemeAttr() and resolveTheme().
 *
 * @param {object} req - Node.js IncomingMessage.
 * @returns {number}
 */
function resolveThemeValue(req) {
    let urlTheme = null;
    try {
        urlTheme = new URL(req.url, 'http://localhost').searchParams.get('theme');
    } catch {
        // Malformed request URL (e.g. "//"): fall through to the cookie / default theme.
    }
    if (urlTheme !== null) {
        const n = parseInt(urlTheme, 10);
        return Number.isNaN(n) ? 0 : n;
    }
    const cookieEntry = (req.headers.cookie || '')
        .split(';')
        .map((c) => c.trim())
        .find((c) => c.startsWith('whiteThemeCookie='));
    if (cookieEntry) {
        const n = parseInt(cookieEntry.slice('whiteThemeCookie='.length), 10);
        return Number.isNaN(n) ? 0 : n;
    }
    return 0;
}

/**
 * Resolves the HTML attribute value for the `{$WHITE_THEME_ENABLED}` template placeholder,
 * reading the `theme` URL param first, then the `whiteThemeCookie` cookie as fallback.
 * Returns `class="light-theme"` (1), `class="amoled-theme"` (2), or `bgcolor="303338"` (dark/default).
 *
 * Used by simple/auth pages (login, register, forgot, terms, privacy, index, notFound, food).
 *
 * @param {object} req - Node.js IncomingMessage.
 * @returns {string}
 */
function getPageThemeAttr(req) {
    const theme = resolveThemeValue(req);
    if (theme === 1) return 'class="light-theme"';
    if (theme === 2) return 'class="amoled-theme"';
    return 'bgcolor="#303338"';
}

/**
 * Resolves the active theme config entry from URL params + cookies.
 * Returns the full THEME_CONFIG entry (boxColor, authorText, replyText, themeClass)
 * for the active theme: URL `?theme=` takes priority over `whiteThemeCookie` cookie.
 *
 * Used by channel, channelReply, draw, guest, pins, and news page handlers.
 *
 * @param {object} req - Node.js IncomingMessage.
 * @returns {{ boxColor: string, authorText: string, replyText: string, themeClass: string }}
 */
function resolveTheme(req) {
    const themeValue = resolveThemeValue(req);
    return { ...(THEME_CONFIG[themeValue] ?? THEME_CONFIG[0]), themeValue };
}

/**
 * Builds the combined URL query string for session/theme/images/skinTone link params.
 * Preference params (theme/images/skinTone) are only included when the browser has not
 * set the corresponding cookie (i.e. the browser does not support cookies).
 *
 * @param {string} urlSessionID - Session ID from URL params.
 * @param {string|null} urlTheme - Theme value from URL params (null if absent).
 * @param {string|undefined} cookieTheme - whiteThemeCookie value (undefined if absent).
 * @param {string|null} urlImages - Images preference from URL params (null if absent).
 * @param {string|undefined} cookieImages - images cookie value (undefined if absent).
 * @param {string|null} urlSkinTone - Skin tone preference from URL params (null if absent).
 * @returns {string} Query string (e.g. "?sessionID=abc&theme=1") or empty string.
 */
function buildSessionParam(
    urlSessionID,
    urlTheme,
    cookieTheme,
    urlImages,
    cookieImages,
    urlSkinTone = null
) {
    const parts = [];
    if (urlSessionID) parts.push('sessionID=' + encodeURIComponent(urlSessionID));
    if (urlTheme !== null && cookieTheme === undefined)
        parts.push('theme=' + encodeURIComponent(urlTheme));
    if (urlImages !== null && cookieImages === undefined)
        parts.push('images=' + encodeURIComponent(urlImages));
    // Always include skinTone in URL if provided, to ensure refreshes work correctly
    if (urlSkinTone) parts.push('skinTone=' + encodeURIComponent(urlSkinTone));
    return parts.length ? '?' + parts.join('&') : '';
}

/**
 * Builds a URL that toggles the emoji picker open/closed while preserving other
 * query parameters (session, theme, images, skinTone).
 *
 * @param {string} baseUrl - Relative URL of the current page (e.g. channel ID).
 * @param {boolean} emojiOpen - Whether the emoji picker is currently open.
 * @param {string} sessionParam - Existing session/preference query string (from buildSessionParam).
 * @returns {string} URL with `emoji=1` added (to open) or removed (to close).
 */
function buildEmojiToggleUrl(baseUrl, emojiOpen, sessionParam) {
    if (emojiOpen) {
        return baseUrl + sessionParam;
    }
    return baseUrl + (sessionParam ? sessionParam + '&emoji=1' : '?emoji=1');
}

/**
 * Builds a URL that expands the emoji picker while preserving other
 * query parameters (session, theme, images, skinTone, emoji).
 *
 * @param {string} baseUrl - Relative URL of the current page (e.g. channel ID).
 * @param {boolean} expanded - Whether the emoji picker is currently expanded.
 * @param {string} sessionParam - Existing session/preference query string (from buildSessionParam).
 * @returns {string} URL with `expanded=1` added (to expand) or removed (to collapse).
 */
function buildEmojiExpandUrl(baseUrl, expanded, sessionParam) {
    const base = baseUrl + (sessionParam || '');

    // Ensure emoji=1 is present
    let url = base;
    if (!url.includes('emoji=1')) {
        url += (url.includes('?') ? '&' : '?') + 'emoji=1';
    }

    if (expanded) {
        // Already expanded, so the button should collapse it (remove expanded=1)
        return url.replace(/[&?]expanded=1/, '').replace('?&', '?');
    }
    // Not expanded, so the button should expand it
    return url + (url.includes('?') ? '&' : '?') + 'expanded=1';
}

/**
 * Strips non-printable / potentially dangerous characters from a Discord guest name.
 *
 * @param {string} name - Raw input name.
 * @returns {string} Sanitized name (max 32 chars, only printable Unicode).
 */
function sanitizeGuestName(name) {
    if (!name || typeof name !== 'string') return '';
    return name
        .replace(/[^\p{L}\p{N}\p{P}\p{Z}]/gu, '')
        .trim()
        .slice(0, 32);
}

/**
 * Format percentage change for display (e.g., "+1.23%" or "-4.56%")
 * @param {number|null} pct - Percentage change value
 * @returns {string} Formatted percentage string
 */
function formatChangePct(pct) {
    if (pct === null) return '--';
    const sign = pct >= 0 ? '+' : '';
    return sign + pct.toFixed(2) + '%';
}

/**
 * Get color based on positive/negative change
 * @param {number|null} change - Change value
 * @returns {string} Color hex code (green for positive, red for negative, gray for null)
 */
function changeColor(change) {
    if (change === null) return '#72767d';
    return change >= 0 ? '#57f287' : '#ed4245';
}

/**
 * Resolves @User#1234 mention tags in a message to proper Discord <@id> mentions.
 * Falls back gracefully (skips unresolvable mentions) and never throws.
 *
 * @param {string} text - Message text (after emoji conversion).
 * @param {import('discord.js').Guild} guild - The Discord guild to resolve members in.
 * @returns {Promise<string>} Text with @User#1234 patterns replaced by <@id> mention syntax.
 */
async function resolveMentions(text, guild) {
    const regex = /@([^#]{2,32}#\d{4})/g;
    let result = text;
    const matches = [...result.matchAll(regex)];
    if (matches.length === 0) return result;

    // Deduplicate the tags to resolve, then satisfy as many as possible from the
    // member cache. Only fall back to a (potentially expensive) full member fetch
    // if some tags remain — and do it exactly once for the whole message rather
    // than once per mention as the previous implementation did.
    const tags = [...new Set(matches.map((m) => m[1]))];
    const resolved = new Map(); // tag -> member id
    const unresolved = [];
    for (const tag of tags) {
        const cached = guild.members.cache.find((member) => member.user.tag === tag);
        if (cached) resolved.set(tag, cached.id);
        else unresolved.push(tag);
    }

    if (unresolved.length > 0) {
        try {
            const members = await guild.members.fetch();
            for (const tag of unresolved) {
                const found = members.find((member) => member.user.tag === tag);
                if (found) resolved.set(tag, found.id);
            }
        } catch (err) {
            console.error('Failed to fetch members for mention:', err);
        }
    }

    // Unresolvable mentions are left untouched (graceful fallback).
    for (const [tag, id] of resolved) {
        result = result.replaceAll(`@${tag}`, `<@${id}>`);
    }
    return result;
}

/**
 * Whether a member holds the Mention Everyone permission in a channel.
 *
 * That single permission is what Discord checks for @everyone, @here and for
 * pinging roles that aren't marked mentionable.
 *
 * @param {import('discord.js').GuildMember} member - The member to check.
 * @param {object} channel - The channel the message is going to.
 * @returns {boolean} True if the member may ping everyone/here and any role.
 */
function canMentionEveryoneIn(member, channel) {
    const { PermissionFlagsBits } = require('discord.js');
    try {
        return member.permissionsIn(channel).has(PermissionFlagsBits.MentionEveryone);
    } catch (err) {
        console.error('Failed to check MentionEveryone permission:', err);
        return false;
    }
}

/**
 * Resolves plain @Name mention tags — both members and roles — into real
 * <@id> / <@&id> mention syntax.
 *
 * This is what makes clicking an author's name work: the message box is a plain
 * textarea, so the click inserts the human-readable "@Display Name" the user
 * sees rather than raw "<@123>" markup, and the name is turned back into a real
 * mention here.
 *
 * Members match on their displayed name (nickname > global name > username) or
 * their raw username. Roles are only converted when the sender may actually
 * ping them: mentionable, or any role if they hold Mention Everyone.
 *
 * Candidates are tried longest-name-first so "@Mod Team" isn't partially eaten
 * by a "@Mod" role, and a match must end on a word boundary so "@Mod" doesn't
 * chop up "@Moderators". Everything is cache-only — unresolvable names are left
 * as-is, which is exactly how they'd render anyway.
 *
 * @param {string} text - Message text (after @User#1234 resolution).
 * @param {import('discord.js').Guild} guild - Guild whose members/roles to resolve.
 * @param {boolean} canMentionEveryone - Whether the sender has Mention Everyone here.
 * @returns {string} Text with @Name patterns replaced by mention syntax.
 */
function resolveNameMentions(text, guild, canMentionEveryone) {
    if (!text || !text.includes('@') || !guild) return text;

    const { getDisplayName } = require('./memberUtils');

    // name -> mention markup. A single map keeps members and roles in one
    // longest-first ordering, so neither can shadow a longer name in the other.
    const candidates = new Map();
    const add = (name, markup) => {
        if (name && !candidates.has(name)) candidates.set(name, markup);
    };

    for (const member of guild.members?.cache?.values() ?? []) {
        // The displayed name is what the click inserts; the raw username is
        // accepted too since that's what a user is most likely to type.
        add(getDisplayName(member, member.user), `<@${member.id}>`);
        add(member.user?.username, `<@${member.id}>`);
    }

    for (const role of guild.roles?.cache?.values() ?? []) {
        if (role.name === '@everyone') continue;
        if (!canMentionEveryone && !role.mentionable) continue;
        add(role.name, `<@&${role.id}>`);
    }

    let result = text;
    for (const [name, markup] of [...candidates].sort((a, b) => b[0].length - a[0].length)) {
        if (!result.includes(`@${name}`)) continue;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        result = result.replace(new RegExp(`@${escaped}(?![\\w-])`, 'g'), markup);
    }
    return result;
}

/**
 * Turns raw mention markup into readable @Name / #channel text.
 *
 * Used for the quoted line of a reply, where "<@123>" would otherwise either
 * show up as literal markup or get truncated into garbage mid-tag. Names are
 * resolved from cache; anything unresolvable falls back to a generic label so
 * the quote never leaks raw IDs.
 *
 * The result is plain text, so it never pings on its own.
 *
 * @param {string} text - Message content containing mention markup.
 * @param {import('discord.js').Guild} guild - Guild to resolve names against.
 * @returns {string} Text with mentions replaced by readable names.
 */
function mentionsToReadableText(text, guild) {
    if (!text) return text;

    const { getDisplayName } = require('./memberUtils');

    return String(text)
        .replace(/<@!?(\d+)>/g, (match, id) => {
            const member = guild?.members?.cache?.get(id);
            return member ? `@${getDisplayName(member, member.user)}` : '@user';
        })
        .replace(/<@&(\d+)>/g, (match, id) => {
            const role = guild?.roles?.cache?.get(id);
            return role ? `@${role.name}` : '@role';
        })
        .replace(/<#(\d+)>/g, (match, id) => {
            const channel = guild?.channels?.cache?.get(id);
            return channel ? `#${channel.name}` : '#channel';
        });
}

/**
 * Sanitizes a username for Discord webhooks.
 * Discord webhooks reject usernames containing substrings like "wumpus", "discord", "clyde"
 * (case-insensitive) with error 50035 USERNAME_INVALID_CONTAINS.
 * They also require length between 1 and 80 characters.
 *
 * @param {string} raw - The raw username/display name.
 * @returns {string} Sanitized username acceptable to Discord webhook API.
 */
function sanitizeWebhookUsername(raw) {
    const { normalizeWeirdUnicode } = require('./unicodeUtils');
    let name = normalizeWeirdUnicode(raw || '').trim();

    // Replace prohibited substrings (case-insensitive) that Discord disallows in webhook usernames
    name = name
        .replace(/wumpus/gi, 'wump')
        .replace(/discord/gi, 'discr')
        .replace(/clyde/gi, 'clyd');

    name = name.trim();
    if (!name) {
        name = 'User';
    }
    if (name.length > 80) {
        name = name.slice(0, 80).trim();
    }
    return name;
}

/**
 * Builds the `allowedMentions` payload for a webhook send.
 *
 * Webhooks bypass the sending member's own permissions, so every ping a message
 * contains has to be re-checked here against what the member could do natively:
 *
 * - user mentions: always allowed (same as Discord).
 * - @everyone / @here: only with the Mention Everyone permission in the channel.
 * - role mentions: mentionable roles are always allowed; non-mentionable ones
 *   only with Mention Everyone. Roles are listed explicitly rather than using
 *   `parse: ['roles']`, which would ping every role in the message.
 *
 * @param {string} content - The final message content being sent.
 * @param {import('discord.js').GuildMember} member - The member sending it.
 * @param {object} channel - The channel the message is going to.
 * @returns {object} An allowedMentions object for webhook.send().
 */
function buildAllowedMentions(content, member, channel) {
    const canMentionEveryone = canMentionEveryoneIn(member, channel);
    const text = String(content);

    // Enumerate the user IDs the message literally contains as `<@id>` markup and
    // ping only those, rather than trusting `parse: ['users']` to re-scan the
    // content. Both ultimately ping the same people, but an explicit, deduped,
    // capped list is the safer of the two: it can never resolve to a user the
    // text doesn't actually name, and it stays within Discord's 100-mention cap.
    // (This hardens the payload; it does not change which mentions are allowed.)
    const users = [...new Set([...text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))].slice(0, 100);

    if (canMentionEveryone) {
        return { parse: ['roles', 'everyone'], users };
    }

    // Without the permission, allow only the mentionable roles actually named in
    // the message — and no @everyone/@here.
    const guild = channel.guild;
    const mentionedRoles = [...text.matchAll(/<@&(\d+)>/g)].map((m) => m[1]);
    const roles = [...new Set(mentionedRoles)].filter(
        (id) => guild?.roles?.cache?.get(id)?.mentionable
    );

    return { parse: [], users, roles };
}

/**
 * Make an HTTPS GET request following up to `maxRedirects` redirects.
 * Resolves with `{ statusCode, body }` on success; rejects on network errors.
 *
 * @param {object} options - Node.js https.request options
 * @param {number} maxRedirects - Maximum number of redirects to follow
 * @returns {Promise<{statusCode: number, body: string}>}
 */
function httpsGet(options, maxRedirects) {
    const MAX_BODY_BYTES = 5 * 1024 * 1024;
    const TIMEOUT_MS = 15000;
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            const status = res.statusCode;
            if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
                res.resume(); // Discard body
                const newLoc = (() => {
                    try {
                        const loc = new URL(res.headers.location);
                        return Object.assign({}, options, {
                            hostname: loc.hostname,
                            path: loc.pathname + loc.search,
                        });
                    } catch (e) {
                        // Relative redirect — keep existing hostname
                        return Object.assign({}, options, { path: res.headers.location });
                    }
                })();
                return httpsGet(newLoc, maxRedirects - 1)
                    .then(resolve)
                    .catch(reject);
            }
            const chunks = [];
            let received = 0;
            res.on('data', (chunk) => {
                received += chunk.length;
                if (received > MAX_BODY_BYTES) {
                    res.destroy(new Error('Response body too large'));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('error', reject);
            res.on('end', () =>
                resolve({ statusCode: status, body: Buffer.concat(chunks).toString('utf8') })
            );
        });
        req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('Request timed out')));
        req.on('error', reject);
        req.end();
    });
}

/**
 * Verifies if a user has permission to view a channel, including thread membership check
 * and restricting discussion-based channels (Forum/Media).
 *
 * @param {import('discord.js').GuildMember} member - The user member.
 * @param {import('discord.js').GuildMember} botMember - The bot member.
 * @param {import('discord.js').BaseGuildTextChannel|import('discord.js').AnyThreadChannel} chnl - The channel.
 * @returns {Promise<boolean>} True if viewable, false otherwise.
 */
async function canViewChannel(member, botMember, chnl, discordID, { skipAgeGate = false } = {}) {
    const { PermissionFlagsBits, ChannelType } = require('discord.js');

    if (!botMember || !chnl) return false;

    // Bot must always be able to view
    if (!botMember.permissionsIn(chnl).has(PermissionFlagsBits.ViewChannel, true)) return false;

    // If a member is provided, they must also be able to view
    if (member && !member.permissionsIn(chnl).has(PermissionFlagsBits.ViewChannel, true))
        return false;

    // Discussion based channels (Forum/Media) are not directly viewable in this app
    if (chnl.type === ChannelType.GuildForum || chnl.type === ChannelType.GuildMedia) {
        return false;
    }

    // Age-restricted channels need a confirmed adult; anonymous guests never qualify.
    // Page routes pass skipAgeGate so they can run the 18+ prompt themselves.
    const { isNsfwBlocked } = require('./nsfwUtils');
    if (!skipAgeGate && isNsfwBlocked(chnl, discordID)) return false;

    // Public threads are readable by anyone who can see the parent channel; private
    // threads need membership (or Manage Threads, as in Discord).
    if (chnl.isThread() && member && chnl.type === ChannelType.PrivateThread) {
        if (member.permissionsIn(chnl).has(PermissionFlagsBits.ManageThreads, true)) return true;
        const { isThreadMember } = require('./discordLookups');
        return isThreadMember(chnl, member.id);
    }

    return true;
}

/**
 * Whether a member may post in a channel through Discross.
 *
 * discord.js doesn't apply Discord's implicit rule that a member who can't view
 * a channel can't send in it either, and private channels usually only deny
 * View Channel. So this checks the right send permission *and* the full view
 * check, which every send path must pass.
 *
 * @param {import('discord.js').GuildMember} member
 * @param {import('discord.js').GuildTextBasedChannel} chnl
 * @param {string} discordID
 * @returns {Promise<boolean>}
 */
async function canSendInChannel(member, chnl, discordID) {
    const { PermissionFlagsBits } = require('discord.js');
    if (!member || !chnl || !chnl.guild) return false;
    const sendPermission =
        typeof chnl.isThread === 'function' && chnl.isThread()
            ? PermissionFlagsBits.SendMessagesInThreads
            : PermissionFlagsBits.SendMessages;
    if (!member.permissionsIn(chnl).has(sendPermission)) return false;
    return canViewChannel(member, chnl.guild.members.me, chnl, discordID);
}

/**
 * Loads and renders a template in one call.
 *
 * @param {string} path - Template path (e.g. 'channel/input' or 'input'). Defaults to 'channel/' if no folder specified.
 * @param {object} [data={}] - Data to inject into the template.
 * @returns {string} The rendered HTML.
 */
function render(path, data = {}) {
    let parts;
    const isAbsolute = path.startsWith('/');

    if (isAbsolute) {
        parts = path.substring(1).split('/');
    } else {
        parts = path.split('/');
    }

    if (parts.length === 1 && !isAbsolute) {
        // Default to 'channel' folder for simple paths like 'input'
        return renderTemplate(getTemplate(parts[0], 'channel'), data);
    }

    // Last part is the filename, everything before is the folder path
    const name = parts.pop();
    const folder = parts.join('/');

    // If absolute, folder can be empty (top-level). If relative, default to 'channel'.
    const finalFolder = isAbsolute ? folder : folder || 'channel';
    return renderTemplate(getTemplate(name, finalFolder), data);
}

/**
 * Cross-site (CSRF) guard for state-changing GET/POST endpoints.
 *
 * Session auth rides on a `SameSite=Lax` cookie, which browsers still attach to
 * top-level cross-site navigations — so a link/redirect to an action URL like
 * `/send?...` would otherwise let an attacker act as a logged-in victim. Modern
 * browsers advertise the request initiator via `Sec-Fetch-Site`; a genuine
 * cross-site initiator is the CSRF case and is rejected.
 *
 * Kept deliberately narrow to preserve legacy-console support:
 *  - Legacy clients don't send `Sec-Fetch-Site` at all → allowed (can't tell).
 *  - `same-origin` / `same-site` / `none` (typed URL, bookmark) → allowed.
 *
 * A `?sessionID=` in the URL is NOT an exemption. checkAuth prefers the cookie,
 * so an attacker can add any sessionID value to a cross-site link and the
 * victim's cookie still authenticates the request.
 *
 * @param {object} req - Node.js IncomingMessage.
 * @returns {boolean} True if the request should be rejected as cross-site.
 */
function isCrossSiteRequest(req) {
    const site = req.headers && req.headers['sec-fetch-site'];
    return site === 'cross-site';
}

module.exports = {
    getTemplate,
    renderTemplate,
    neutralizePlaceholders,
    isCrossSiteRequest,
    render,
    loadAndRenderPageTemplate,
    generateSEOMetadata,
    pageMeta,
    isValidSnowflake,
    isBotReady,
    getBaseUrl,
    SITE_TITLE,
    SITE_DESCRIPTION,
    toLocalPath,
    parseCookies,
    getPageThemeAttr,
    resolveTheme,
    resolveThemeValue,
    THEME_CONFIG,
    RANDOM_EMOJIS,
    buildSessionParam,
    buildEmojiToggleUrl,
    buildEmojiExpandUrl,
    sanitizeGuestName,
    sanitizeWebhookUsername,
    resolveMentions,
    resolveNameMentions,
    mentionsToReadableText,
    buildAllowedMentions,
    canMentionEveryoneIn,
    httpsGet,
    formatChangePct,
    changeColor,
    canViewChannel,
    canSendInChannel,
};
