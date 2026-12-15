'use strict';
const escape = require('escape-html');
const { PermissionFlagsBits } = require('discord.js');
const { getDisplayName } = require('./memberUtils');
const { getTimezoneFromIP } = require('../src/timezoneUtils');
const {
    buildMessagesHtml,
    flattenPreviewMarkup,
    hasNonTextContent,
    REPLY_ATTACHMENT_ICON_CODE,
} = require('./messageRenderer');
const { normalizeWeirdUnicode } = require('./unicodeUtils');
const {
    getSkinToneSelectorHTML,
    getQuickEmojiHTML,
    getExpandedEmojiHTML,
    processUnicodeEmojiInText,
    sanitizeSkinTone,
} = require('./emojiUtils');
const notFound = require('./notFound');

function formatAuthorName(name) {
    if (!name) return '';
    return processUnicodeEmojiInText(escape(name), 16, '1em');
}
const {
    renderTemplate,
    render,
    isBotReady,
    parseCookies,
    resolveTheme,
    RANDOM_EMOJIS,
    buildSessionParam,
    buildEmojiToggleUrl,
    buildEmojiExpandUrl,
    getTemplate,
    generateSEOMetadata,
    isValidSnowflake,
} = require('./utils');

// Templates for viewing messages in a channel (Reply Context)
const channel_reply_bar_template = getTemplate('channel-reply-bar', 'partials');

// Reply-specific message wrapper templates
const message_template = getTemplate('message-reply', 'message');
const message_forwarded_template = getTemplate('forwarded-message-reply', 'message');
const message_mentioned_template = getTemplate('message-reply-mentioned', 'message');
const message_forwarded_mentioned_template = getTemplate(
    'forwarded-message-reply-mentioned',
    'message'
);

// Shared templates (same as channel.js)
const first_message_content_template = getTemplate('first-message-content', 'message');
const merged_message_content_template = getTemplate('merged-message-content', 'message');
const mention_template = getTemplate('mention', 'message').trim();
const input_template = getTemplate('input', 'channel');
const input_disabled_template = getTemplate('input-disabled', 'channel');
const no_message_history_template = getTemplate('no-message-history', 'channel');
const file_download_template = getTemplate('file-download', 'channel');
const reactions_template = getTemplate('reactions', 'message');
const reaction_template = getTemplate('reaction', 'message');
const date_separator_template = getTemplate('date-separator', 'message');
const REPLY_PREVIEW_MAX_LENGTH = 120;

function buildReplyPreviewContent(message) {
    // Attachments get the same picture glyph as the in-channel reply indicator,
    // appended after the text (or standing in for it when there is none).
    const attachmentIcon = hasNonTextContent(message)
        ? render('channel/reply-attachment-icon', { CODE: REPLY_ATTACHMENT_ICON_CODE })
        : '';

    const flattened = flattenPreviewMarkup(message.content.replace(/\s+/g, ' ').trim()).trim();
    let preview = flattened;

    message.mentions?.users?.forEach((user) => {
        if (!user) return;
        const member = message.mentions?.members?.get(user.id);
        const mentionName =
            '@' +
            normalizeWeirdUnicode(
                member
                    ? getDisplayName(member, user)
                    : (user.displayName ?? user.globalName ?? user.username)
            );
        preview = preview.replace(new RegExp(`<@!?${user.id}>`, 'g'), mentionName);
    });

    const chars = Array.from(preview);
    if (chars.length > REPLY_PREVIEW_MAX_LENGTH) {
        preview = chars.slice(0, REPLY_PREVIEW_MAX_LENGTH).join('') + '...';
    }
    if (!preview)
        return attachmentIcon
            ? getTemplate('reply-attachment-only', 'channel') + attachmentIcon
            : ''; // Prevent empty <br>
    return escape(preview) + attachmentIcon;
}

exports.processChannelReply = async function processChannelReply(bot, req, res, args, discordID) {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const urlSessionID = parsedUrl.searchParams.get('sessionID') || '';
    const urlTheme = parsedUrl.searchParams.get('theme');
    const urlImages = parsedUrl.searchParams.get('images');
    const urlEmoji = parsedUrl.searchParams.get('emoji');
    const urlExpanded = parsedUrl.searchParams.get('expanded');

    const {
        whiteThemeCookie,
        images: imagesCookieValue,
        emojiSkinTone: cookieSkinTone,
    } = parseCookies(req);

    // Handle Skin Tone
    const rawQuerySkinTone = parsedUrl.searchParams.get('skinTone');
    const querySkinTone = rawQuerySkinTone !== null ? sanitizeSkinTone(rawQuerySkinTone) : null;
    const skinTone =
        querySkinTone !== null ? querySkinTone : sanitizeSkinTone(cookieSkinTone || '');

    if (querySkinTone !== null) {
        res.setHeader('Set-Cookie', `emojiSkinTone=${querySkinTone}; Path=/; Max-Age=31536000`);
    }

    // Build combined URL params for links
    const sessionParam = buildSessionParam(
        urlSessionID,
        urlTheme,
        whiteThemeCookie,
        urlImages,
        imagesCookieValue,
        querySkinTone
    );

    const themeObj = resolveTheme(req);
    const { authorText, replyText, themeClass, boxColor } = themeObj;

    const imagesCookie =
        urlImages !== null
            ? parseInt(urlImages, 10)
            : imagesCookieValue !== undefined
              ? parseInt(imagesCookieValue, 10)
              : 1;

    const clientTimezone = getTimezoneFromIP(req);

    const emojiDisplay = urlEmoji === '1' ? '' : 'display: none;';
    // args[3] is the reply message ID
    const emojiToggleUrl = buildEmojiToggleUrl(args[3], urlEmoji === '1', sessionParam);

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
                res.end(getTemplate('no-permission', 'misc'));
                return;
            }

            // Checked after the view test so the gate never names a channel the caller
            // can't open.
            if (require('./nsfwUtils').sendAgeGateIfNeeded(req, res, chnl, discordID)) return;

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

            const channelDisplayName =
                (chnl.isThread() ? '' : '#') + normalizeWeirdUnicode(chnl.name);
            const serverName = chnl.guild.name;
            const normalizedServerName = normalizeWeirdUnicode(serverName);
            const pageTitle = `Discross - Reply in ${channelDisplayName} - ${normalizedServerName}`;
            const seoDescription = `Reply to a message in ${channelDisplayName} on ${normalizedServerName} using Discross, the universal Discord client.`;
            const seoMetadata = generateSEOMetadata(req, {
                title: pageTitle,
                description: seoDescription,
            });

            const baseTemplate = render('/channel', {
                WHITE_THEME_ENABLED: themeClass,
                COMMON_HEAD: getTemplate('head', 'partials'),
                PAGE_CLASS: 'page-channel-reply',
                CONTENT_EXTRA_PADDING: '',
                EMOJI_BUTTON: getTemplate('emoji-picker-button', 'partials'),
                REPLY_MESSAGE_ID_INPUT: getTemplate('reply-message-id-input', 'channel'),
                SERVER_ID: chnl.guild.id,
                CHANNEL_ID: chnl.id,
                PAGE_TITLE: pageTitle,
                SEO_METADATA: seoMetadata,
                EMOJI_PICKER: render('partials/emoji-picker', {
                    SERVER_EMOJIS_JSON: serverEmojisJSON,
                    SKINTONE_SELECTOR_HTML: getSkinToneSelectorHTML(
                        args[3],
                        urlEmoji === '1',
                        urlExpanded === '1',
                        sessionParam
                    ),
                    SKIN_TONE: skinTone,
                    EMOJI_OPEN: urlExpanded === '1' ? 'open' : '',
                    EMOJI_EXPAND_URL: buildEmojiExpandUrl(
                        args[3],
                        urlExpanded === '1',
                        sessionParam
                    ),
                    EMOJI_QUICK_HTML: getQuickEmojiHTML(skinTone),
                    EMOJI_EXPANDED_HTML:
                        urlExpanded === '1' ? getExpandedEmojiHTML(skinTone, serverEmojis) : '',
                }),
            });

            if (!member.permissionsIn(chnl).has(PermissionFlagsBits.ReadMessageHistory, true)) {
                const final = renderTemplate(baseTemplate, {
                    SERVER_ID: chnl.guild.id,
                    CHANNEL_ID: chnl.id,
                    CHANNEL_REPLY: '',
                    INPUT: member.permissionsIn(chnl).has(PermissionFlagsBits.SendMessages, true)
                        ? input_template
                        : input_disabled_template,
                    COLOR: boxColor,
                    MESSAGES: no_message_history_template,
                    SESSION_ID: escape(urlSessionID),
                    SESSION_PARAM: sessionParam,
                    EMOJI_DISPLAY: emojiDisplay,
                    EMOJI_TOGGLE_URL: emojiToggleUrl,
                });
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(final);
                return;
            }

            const response = await buildMessagesHtml({
                bot,
                chnl,
                member,
                discordID,
                req,
                imagesCookie,
                authorText,
                replyText,
                clientTimezone,
                channelId: null, // no reply links in reply context
                templates: {
                    message: message_template,
                    messageForwarded: message_forwarded_template,
                    messageMentioned: message_mentioned_template,
                    messageForwardedMentioned: message_forwarded_mentioned_template,
                    firstMessageContent: first_message_content_template,
                    mergedMessageContent: merged_message_content_template,
                    mention: mention_template,
                    fileDownload: file_download_template,
                    reactions: reactions_template,
                    reaction: reaction_template,
                    dateSeparator: date_separator_template,
                },
            });

            const template = renderTemplate(baseTemplate, {
                SERVER_ID: chnl.guild.id,
                CHANNEL_ID: chnl.id,
                REFRESH_URL:
                    chnl.id +
                    '?random=' +
                    Math.random() +
                    (urlSessionID ? '&sessionID=' + encodeURIComponent(urlSessionID) : '') +
                    '#end',
            });
            const noWebhooks = !botMember
                .permissionsIn(chnl)
                .has(PermissionFlagsBits.ManageWebhooks, true);
            const canSend = member.permissionsIn(chnl).has(PermissionFlagsBits.SendMessages, true);
            const inputTpl = noWebhooks || !canSend ? input_disabled_template : input_template;
            const templateWithInput = renderTemplate(template, {
                INPUT: inputTpl,
                COLOR: boxColor,
            });
            const afterWebhookCheck = noWebhooks
                ? templateWithInput.replace(
                      "You don't have permission to send messages in this channel.",
                      "Discross bot doesn't have the Manage Webhooks permission"
                  )
                : templateWithInput;

            // Reply context: fetch and display the message being replied to
            const reply_message_id = args[3];
            if (!isValidSnowflake(reply_message_id)) {
                return notFound.serve404(
                    req,
                    res,
                    'Invalid message to reply to.',
                    '/',
                    'Back to Home'
                );
            }
            try {
                const message = await chnl.messages.fetch(reply_message_id);
                const message_content = buildReplyPreviewContent(message);

                const author = await chnl.guild.members
                    .fetch(message.author.id)
                    .then((replyMember) => getDisplayName(replyMember, message.author))
                    .catch(() => getDisplayName(null, message.author));

                const randomEmoji = RANDOM_EMOJIS[Math.floor(Math.random() * RANDOM_EMOJIS.length)];
                const replyBar = renderTemplate(channel_reply_bar_template, {
                    REPLY_MESSAGE_AUTHOR: formatAuthorName(author),
                    REPLY_MESSAGE_CONTENT: message_content,
                });
                const final = renderTemplate(afterWebhookCheck, {
                    CHANNEL_REPLY: replyBar,
                    REPLY_MESSAGE_ID: escape(reply_message_id),
                    RANDOM_EMOJI: randomEmoji,
                    CHANNEL_NAME: escape(normalizeWeirdUnicode(chnl.name)),
                    MESSAGES: response,
                    SESSION_ID: escape(urlSessionID),
                    SESSION_PARAM: sessionParam,
                    EMOJI_DISPLAY: emojiDisplay,
                    EMOJI_TOGGLE_URL: emojiToggleUrl,
                });
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(final);
            } catch (err) {
                return notFound.serve404(
                    req,
                    res,
                    'Invalid message to reply to.',
                    '/',
                    'Back to Home'
                );
            }
        } else {
            return notFound.serve404(req, res, 'Invalid channel.', '/', 'Back to Home');
        }
    } catch (error) {
        console.error(error);
        res.writeHead(500, { 'Content-Type': 'text/html' });
        if (
            error.message &&
            error.message.toString().includes('error reading from remote stream')
        ) {
            res.end(getTemplate('proxy-timeout-error', 'misc'));
        } else {
            res.end(getTemplate('generic-error', 'misc'));
        }
    }
};
