'use strict';

const auth = require('../src/authentication');
const { getOrCreateWebhook, sendWithWebhook } = require('./webhookCache');
const { parseUserAgent } = require('./userAgentUtils');

const {
    getTemplate,
    render,
    sanitizeWebhookUsername,
    canSendInChannel,
    isBotReady,
    isCrossSiteRequest,
    isValidSnowflake,
} = require('./utils');
const { checkSlowMode, recordSend } = require('./slowMode');

exports.sendMeta = async function (bot, req, res, channelId) {
    if (isCrossSiteRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end(render('misc/error-text', { MESSAGE: 'Request blocked for security reasons.' }));
        return;
    }

    const discordID = await auth.checkAuth(req, res);
    if (!discordID) return;

    if (!isBotReady(bot)) {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end(getTemplate('bot-not-connected', 'misc'));
        return;
    }

    const chnl = isValidSnowflake(channelId)
        ? await bot.client.channels.fetch(channelId).catch(() => undefined)
        : undefined;
    if (!chnl || !chnl.guild) {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end(getTemplate('channel-not-found', 'misc'));
        return;
    }

    try {
        const parsedurl = new URL(req.url, 'http://localhost');
        const query = Object.fromEntries(parsedurl.searchParams);
        const resolvedMsg = query.message;

        const member = await chnl.guild.members.fetch(discordID).catch(() => null);
        if (!(await canSendInChannel(member, chnl, discordID))) {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end(
                render('misc/error-text', {
                    MESSAGE: "You don't have permission to do that!",
                })
            );
            return;
        }

        // Webhook sends bypass Discord's own slow mode, so enforce it here.
        const slowModeCheck = checkSlowMode(chnl, discordID, member);
        if (!slowModeCheck.allowed) {
            res.writeHead(429, { 'Content-Type': 'text/html' });
            res.end(
                render('misc/error-text', {
                    MESSAGE: `This channel is in slow mode. Please wait ${slowModeCheck.retryAfterSeconds}s before sending another message.`,
                })
            );
            return;
        }

        const webhook = await getOrCreateWebhook(chnl, chnl.guild.id);

        const userAgentStr = req.headers['user-agent'];
        const client = parseUserAgent(userAgentStr);

        // Use discross.net as fallback if host is local or not provided,
        // to help Discord's proxy fetch the icons.
        let baseUrl = 'http://discross.net';
        const host = req.headers.host;
        if (host && !host.includes('localhost') && !host.includes('127.0.0.1')) {
            const proto = req.headers['x-forwarded-proto'] || 'http';
            baseUrl = `${proto}://${host}`;
        }

        const clientIcon = client
            ? `${baseUrl}/resources/images/clients/${client.id}.png`
            : `${baseUrl}/favicon.ico`;

        const footerText = client ? `Sent from ${client.name}` : 'Sent using Discross';

        const payload: any = {
            username: sanitizeWebhookUsername(member.displayName || member.user.tag),
            avatarURL: member.user.avatarURL() || member.user.defaultAvatarURL,
            embeds: [
                {
                    color: 0x5865f2,
                    title: 'Discross',
                    url: 'http://discross.net/',
                    description: resolvedMsg ? String(resolvedMsg).slice(0, 4096) : '\u200b',
                    footer: {
                        text: footerText,
                        icon_url: clientIcon,
                    },
                },
            ],
        };

        if (chnl.isThread()) {
            payload.threadId = chnl.id;
        }

        const message = await sendWithWebhook(webhook, chnl, chnl.guild.id, payload);
        recordSend(chnl, discordID);

        if (userAgentStr && message && message.id) {
            auth.queryRun(
                'INSERT OR REPLACE INTO message_user_agents (messageID, userAgent) VALUES (?, ?)',
                [message.id, userAgentStr]
            );
        }

        const urlSessionID = parsedurl.searchParams.get('sessionID') || '';
        const sessionParam = urlSessionID ? '?sessionID=' + encodeURIComponent(urlSessionID) : '';

        res.writeHead(302, {
            Location: `/channels/${channelId}${sessionParam}#end`,
        });
        res.end();
    } catch (err) {
        console.error('Error sending meta webhook:', err);
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(getTemplate('generic-error', 'misc'));
    }
};
