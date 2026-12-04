'use strict';

const auth = require('../src/authentication');
const { convertEmoji } = require('./emojiConvert');
const { getOrCreateWebhook, sendWithWebhook } = require('./webhookCache');
const {
    isValidSnowflake,
    isBotReady,
    isCrossSiteRequest,
    parseCookies,
    sanitizeGuestName,
    sanitizeWebhookUsername,
    getTemplate,
} = require('./utils');
const { checkAndMarkNonce, releaseNonce } = require('./messageDedup');
const { verifyCaptchaPass } = require('./guestCaptcha');
const { isNsfwChannel } = require('./nsfwUtils');
const { checkSlowMode, recordSend } = require('./slowMode');
const { getClientIP } = require('../src/timezoneUtils');

exports.guestSend = async function guestSend(bot, req, res) {
    // Reject cross-site initiated guest sends (CSRF): the guest_name /
    // guest_captcha cookies are ambient, so a hostile page could otherwise post
    // as a visitor who has a guest session in a guest-enabled channel.
    if (isCrossSiteRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end('Request blocked for security reasons.');
        return;
    }
    const parsedUrl = new URL(req.url, 'http://localhost');
    const channelId = parsedUrl.searchParams.get('channel');
    const rawMessage = parsedUrl.searchParams.get('message') || '';
    const cookies = parseCookies(req);
    const rawName = parsedUrl.searchParams.get('guest_name') || cookies.guest_name || '';
    const guestName = sanitizeGuestName(rawName);

    // Validate channel id
    if (!isValidSnowflake(channelId)) {
        res.writeHead(302, { Location: '/' });
        res.end();
        return;
    }

    // Check guest mode is enabled for this channel
    if (!auth.isGuestChannel(channelId)) {
        res.writeHead(302, { Location: '/' });
        res.end();
        return;
    }

    // Validate guest name and the signed anti-spam captcha pass. The cookie is
    // HMAC-signed at issue time (see guestCaptcha.issueCaptchaPass), so a client
    // can't skip the captcha by setting a static value by hand.
    if (!guestName || !verifyCaptchaPass(cookies.guest_captcha)) {
        res.writeHead(302, { Location: '/channels/' + channelId });
        res.end();
        return;
    }

    // Check bot is ready
    if (!isBotReady(bot)) {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end(getTemplate('bot-not-connected', 'misc'));
        return;
    }

    // Fetch channel
    const channel = await bot.client.channels.fetch(channelId).catch(() => null);
    if (!channel) {
        res.writeHead(302, { Location: '/' });
        res.end();
        return;
    }

    // Anonymous guests can never post in age-restricted channels, whatever
    // the guest-channel setting.
    if (isNsfwChannel(channel)) {
        res.writeHead(302, { Location: '/channels/' + channelId });
        res.end();
        return;
    }

    // Only send non-empty messages
    if (typeof rawMessage === 'string' && rawMessage.trim() !== '') {
        // Deduplicate: if this nonce was already processed, skip sending
        const nonce = parsedUrl.searchParams.get('nonce') || '';
        if (checkAndMarkNonce(nonce)) {
            res.writeHead(302, { Location: '/channels/' + channelId });
            res.end();
            return;
        }

        let delivered = false;
        try {
            // Webhook sends bypass Discord's own slow mode, so enforce it here.
            // Guests have no Discord account, so key by client IP instead.
            const guestSenderKey = `guest:${getClientIP(req)}`;
            const slowModeCheck = checkSlowMode(channel, guestSenderKey, null);
            if (!slowModeCheck.allowed) {
                res.writeHead(429, { 'Content-Type': 'text/html' });
                res.end(
                    `This channel is in slow mode. Please wait ${slowModeCheck.retryAfterSeconds}s before sending another message.`
                );
                return;
            }

            const convertedMessage = convertEmoji(rawMessage);
            const processedMessage =
                convertedMessage.length > 2000
                    ? convertedMessage.substring(0, 2000)
                    : convertedMessage;
            const webhook = await getOrCreateWebhook(channel, channel.guild.id);

            // Use the bot's avatar as the guest profile picture
            const avatarURL = bot.client.user.displayAvatarURL({ extension: 'png', size: 128 });

            const sendOptions: any = {
                content: processedMessage,
                username: sanitizeWebhookUsername((guestName || 'Guest') + ' (guest)'),
                avatarURL: avatarURL,
                // Guests are unauthenticated, so block ALL pings (users, roles,
                // @everyone/@here). (`disableEveryone` was the discord.js v11 option
                // and is silently ignored by v14.)
                allowedMentions: { parse: [] },
            };
            if (channel.isThread()) {
                sendOptions.threadId = channel.id;
            }
            const message = await sendWithWebhook(webhook, channel, channel.guild.id, sendOptions);
            delivered = true;
            recordSend(channel, guestSenderKey);

            const userAgent = req.headers['user-agent'];
            if (userAgent && message && message.id) {
                auth.queryRun(
                    'INSERT OR REPLACE INTO message_user_agents (messageID, userAgent) VALUES (?, ?)',
                    [message.id, userAgent]
                );
            }

            bot.addToCache(message);
        } catch (err) {
            console.error('Error sending guest message:', err);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end(getTemplate('generic-error', 'misc'));
            }
            return;
        } finally {
            if (nonce && !delivered) {
                releaseNonce(nonce);
            }
        }
    }

    res.writeHead(302, { Location: '/channels/' + channelId });
    res.end();
};
