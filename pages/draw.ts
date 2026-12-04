'use strict';
const escape = require('escape-html');
const fs = require('fs');
const { normalizeWeirdUnicode } = require('./unicodeUtils');
const notFound = require('./notFound');
const {
    renderTemplate,
    render,
    isBotReady,
    isValidSnowflake,
    parseCookies,
    resolveTheme,
    buildSessionParam,
    loadAndRenderPageTemplate,
    getTemplate,
    generateSEOMetadata,
    RANDOM_EMOJIS,
    buildEmojiToggleUrl,
    buildEmojiExpandUrl,
} = require('./utils');
const channel_template = loadAndRenderPageTemplate('draw');

// The Wii uses the SAME draw template as everyone else; the only differences are
// injected via tokens (see the isWii branch below): an extra <style> block of
// Opera-9 layout overrides, no emoji picker, and inline styles on the
// message/Send inputs. Keeping one template avoids the two files silently
// drifting apart. draw-wii-head.html holds the Wii-only <style> block.
const WII_EXTRA_HEAD = getTemplate('draw-wii-head', 'partials');
const WII_MSG_INPUT_STYLE_ATTR =
    " style=\"box-sizing: border-box; width: 100%; color: #dcddde; background: transparent; border: none; outline: none; height: 40px; padding: 9px 16px; font-family: 'rodin', Whitney, 'Helvetica Neue', Helvetica, Arial, sans-serif; font-size: 16px; line-height: 20px;\"";
const WII_SEND_BTN_STYLE_ATTR =
    " style=\"-webkit-appearance: none; -moz-appearance: none; appearance: none; box-sizing: border-box; background: #5865f2; border: none; border-radius: 4px; color: white; padding: 0 16px; cursor: pointer; font-family: 'rodin', Whitney, 'Helvetica Neue', Helvetica, Arial, sans-serif; font-size: 14px; font-weight: 500; height: 40px; line-height: 40px; white-space: nowrap; margin-right: 8px; display: block; width: 82px;\"";

// Standard no-store headers for a page that must always reflect the current
// draw.js/template. Pragma/Expires are included for the HTTP/1.0 semantics these
// legacy browsers honor. NOTE: this file used to claim Wii/DSi Opera 9 caches
// "extremely aggressively" and re-serves stale draw pages. That claim was never
// substantiated and actively misled a long debugging session — the real cause of
// the tool appearing stale/dead on Wii was an ES5 trailing comma making draw.js
// unparseable on Opera 9 (pre-ES5), which killed the whole script. Don't reach
// for "it's the cache" here without evidence.
const NO_CACHE_HTML_HEADERS = {
    'Content-Type': 'text/html',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    Pragma: 'no-cache',
    Expires: '0',
};

exports.processDraw = async function processDraw(bot, req, res, args, discordID) {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const urlSessionID = parsedUrl.searchParams.get('sessionID') || '';
    const urlTheme = parsedUrl.searchParams.get('theme');
    const urlImages = parsedUrl.searchParams.get('images');
    const urlEmoji = parsedUrl.searchParams.get('emoji');
    const urlExpanded = parsedUrl.searchParams.get('expanded');
    const { sanitizeSkinTone } = require('./emojiUtils');
    const rawQuerySkinTone = parsedUrl.searchParams.get('skinTone');
    const querySkinTone = rawQuerySkinTone !== null ? sanitizeSkinTone(rawQuerySkinTone) : null;

    const {
        whiteThemeCookie,
        images: imagesCookieForParam,
        skinTone: cookieSkinTone,
    } = parseCookies(req);
    const skinTone =
        querySkinTone !== null ? querySkinTone : sanitizeSkinTone(cookieSkinTone || '');

    // Build combined URL params for links — only include preference params when the
    // corresponding cookie is absent (i.e. the browser doesn't support cookies)
    const sessionParam = buildSessionParam(
        urlSessionID,
        urlTheme,
        whiteThemeCookie,
        urlImages,
        imagesCookieForParam
    );

    const { boxColor, themeClass } = resolveTheme(req);
    const baseTemplate = renderTemplate(channel_template, {
        WHITE_THEME_ENABLED: themeClass,
        COLOR: boxColor,
    });

    // Inline draw.js into a template so Wii/DSi Opera 9 executes it AFTER the DOM is
    // parsed. An external <script src> on Wii Opera 9 can fire before the canvas and
    // toolbar elements exist, breaking getElementById and leaving the tool dead.
    const inlineDrawJs = (html) => {
        try {
            const drawJs = fs.readFileSync('pages/static/js/draw.js', 'utf-8');
            return html.replace(
                /<script src="\/js\/draw\.js[^"]*"><\/script>/,
                '<script>\n' + drawJs + '\n</script>'
            );
        } catch (ex) {
            return html;
        }
    };
    try {
        if (!isBotReady(bot)) {
            res.writeHead(503, { 'Content-Type': 'text/html' });
            res.end(getTemplate('bot-not-connected', 'misc'));
            return;
        }

        const chnl = isValidSnowflake(args[2])
            ? await bot.client.channels.fetch(args[2]).catch(() => undefined)
            : undefined;

        if (chnl && chnl.guild) {
            const botMember = await chnl.guild.members.fetch(bot.client.user.id).catch(() => null);
            if (!botMember) {
                res.writeHead(503, { 'Content-Type': 'text/html' });
                res.end(getTemplate('not-in-server', 'misc'));
                return;
            }
            const member = await chnl.guild.members.fetch(discordID).catch(() => null);
            if (!member) {
                res.writeHead(403, { 'Content-Type': 'text/html' });
                res.end(getTemplate('join-server-to-view', 'misc'));
                return;
            }

            const canView = await require('./utils').canViewChannel(
                member,
                botMember,
                chnl,
                discordID,
                { skipAgeGate: true }
            );
            if (!canView) {
                res.writeHead(403, { 'Content-Type': 'text/html' });
                res.end(getTemplate('draw-permission-error', 'misc'));
                return;
            }

            // Checked after the view test so the gate never names a channel the caller
            // can't open.
            if (require('./nsfwUtils').sendAgeGateIfNeeded(req, res, chnl, discordID)) return;

            const userAgentStr = req.headers['user-agent'] || '';
            const isWii =
                (userAgentStr.toLowerCase().indexOf('nintendo wii') !== -1 ||
                    userAgentStr.toLowerCase().indexOf('wii') !== -1) &&
                userAgentStr.toLowerCase().indexOf('wiiu') === -1;

            const channelName = (chnl.isThread() ? '' : '#') + normalizeWeirdUnicode(chnl.name);
            const pageTitle = `Draw in ${channelName} - Discross`;

            // Wii: same shared draw template as everyone else, but with the Wii-only
            // tokens filled — the Opera-9 <style> overrides in the head, no emoji
            // picker, and inline styles on the message/Send inputs. draw.js detects
            // the Wii UA and uses immediate strokes while skipping the getImageData
            // undo history that freezes Wii Opera.
            if (isWii) {
                const wiiTemplate = renderTemplate(baseTemplate, {
                    CHANNEL_ID: chnl.id,
                    CHANNEL_NAME: escape(channelName),
                    SESSION_ID: escape(urlSessionID),
                    SESSION_PARAM: sessionParam,
                    // Wii-only tokens (empty for every other client).
                    EXTRA_HEAD: WII_EXTRA_HEAD,
                    MSG_INPUT_STYLE_ATTR: WII_MSG_INPUT_STYLE_ATTR,
                    SEND_BTN_STYLE_ATTR: WII_SEND_BTN_STYLE_ATTR,
                    // The Wii layout has no emoji picker; clear the tokens so they
                    // don't render as literal "{$EMOJI_PICKER}" text on the page.
                    EMOJI_PICKER: '',
                    EMOJI_BUTTON: '',
                });
                res.writeHead(200, NO_CACHE_HTML_HEADERS);
                res.end(inlineDrawJs(wiiTemplate));
                return;
            }

            // Fetch server emojis
            let serverEmojis = [];
            let serverEmojisJSON = '[]';
            if (chnl.guild && chnl.guild.emojis && chnl.guild.emojis.cache) {
                serverEmojis = chnl.guild.emojis.cache.map((e) => ({
                    id: e.id,
                    name: e.name,
                    animated: e.animated,
                    url: e.imageURL(),
                }));
                // Lands inside an inline <script>, so keep '</script>' from closing it.
                serverEmojisJSON = JSON.stringify(serverEmojis).replace(/</g, '\\u003c');
            }

            const {
                getQuickEmojiHTML,
                getExpandedEmojiHTML,
                getSkinToneSelectorHTML,
            } = require('./emojiUtils');
            const isLegacy = require('./userAgentUtils').isLegacyClient(req.headers['user-agent']);

            const emojiPickerHTML = render(
                isLegacy ? 'partials/emoji-picker-lite' : 'partials/emoji-picker',
                {
                    SERVER_EMOJIS_JSON: serverEmojisJSON,
                    SKINTONE_SELECTOR_HTML: getSkinToneSelectorHTML(
                        chnl.id,
                        urlEmoji === '1',
                        urlExpanded === '1',
                        sessionParam
                    ),
                    SKIN_TONE: skinTone,
                    EMOJI_OPEN: urlExpanded === '1' ? 'open' : '',
                    EMOJI_EXPAND_URL: buildEmojiExpandUrl(
                        chnl.id,
                        urlExpanded === '1',
                        sessionParam
                    ),
                    EMOJI_QUICK_HTML: getQuickEmojiHTML(skinTone),
                    EMOJI_EXPANDED_HTML:
                        urlExpanded === '1' ? getExpandedEmojiHTML(skinTone, serverEmojis) : '',
                    EMOJI_DISPLAY: urlEmoji === '1' ? '' : 'display: none;',
                }
            );

            const seoDescription = `Draw and send sketches to ${channelName} on Discross, the universal Discord client.`;

            let finalTemplate = renderTemplate(baseTemplate, {
                SERVER_ID: chnl.guild.id,
                CHANNEL_ID: chnl.id,
                CHANNEL_NAME: escape(channelName),
                SESSION_ID: escape(urlSessionID),
                SESSION_PARAM: sessionParam,
                EMOJI_PICKER: emojiPickerHTML,
                EMOJI_BUTTON: getTemplate('emoji-picker-button', 'partials'),
                RANDOM_EMOJI: RANDOM_EMOJIS[Math.floor(Math.random() * RANDOM_EMOJIS.length)],
                EMOJI_TOGGLE_URL: buildEmojiToggleUrl(chnl.id, urlEmoji === '1', sessionParam),
                PAGE_TITLE: pageTitle,
                SEO_METADATA: generateSEOMetadata(req, {
                    title: pageTitle,
                    description: seoDescription,
                }),
                // Wii-only tokens — empty for the standard layout.
                EXTRA_HEAD: '',
                MSG_INPUT_STYLE_ATTR: '',
                SEND_BTN_STYLE_ATTR: '',
            });
            // Inline draw.js so the script runs after the DOM is parsed (see inlineDrawJs).
            finalTemplate = inlineDrawJs(finalTemplate);
            res.writeHead(200, NO_CACHE_HTML_HEADERS);
            res.end(finalTemplate);
        } else {
            return notFound.serve404(req, res, 'Invalid channel.', '/', 'Back to Home');
        }
    } catch (error) {
        console.error(error);
        res.writeHead(500, { 'Content-Type': 'text/html' });
        if ((error.message || error).toString().includes('error reading from remote stream')) {
            res.end(getTemplate('proxy-timeout-error', 'misc'));
        } else {
            res.end(getTemplate('generic-error', 'misc'));
        }
    }
};
