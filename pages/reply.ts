'use strict';
const escapeHtml = require('escape-html');
const auth = require('../src/authentication');
const { convertEmoji } = require('./emojiConvert');
const { getOrCreateWebhook, sendWithWebhook } = require('./webhookCache');
const {
    isBotReady,
    isValidSnowflake,
    isCrossSiteRequest,
    resolveMentions,
    resolveNameMentions,
    mentionsToReadableText,
    buildAllowedMentions,
    canMentionEveryoneIn,
    sanitizeWebhookUsername,
    getTemplate,
    render,
    canSendInChannel,
} = require('./utils');
const { checkAndMarkNonce, releaseNonce } = require('./messageDedup');
const { checkSlowMode, recordSend } = require('./slowMode');

exports.replyMessage = async function replyMessage(bot, req, res, args, discordID) {
    let claimedNonce = null;
    let delivered = false;
    try {
        // Reject cross-site initiated replies (CSRF); see isCrossSiteRequest.
        if (isCrossSiteRequest(req)) {
            res.writeHead(403, { 'Content-Type': 'text/html' });
            res.end(
                render('misc/error-text', { MESSAGE: 'Request blocked for security reasons.' })
            );
            return;
        }
        const parsedurl = new URL(req.url, 'http://localhost');
        const channelId = parsedurl.searchParams.get('channel') || '';
        const sessionID = parsedurl.searchParams.get('sessionID') || '';
        const sessionPart = sessionID ? `?sessionID=${encodeURIComponent(sessionID)}` : '';

        if (!isValidSnowflake(channelId)) {
            res.writeHead(404, { 'Content-Type': 'text/html' });
            res.end(getTemplate('channel-not-found', 'misc'));
            return;
        }

        if (
            parsedurl.searchParams.get('message') !== null &&
            parsedurl.searchParams.get('message') !== ''
        ) {
            const nonce = parsedurl.searchParams.get('nonce') || '';
            if (checkAndMarkNonce(nonce)) {
                res.writeHead(302, { Location: `/channels/${channelId}${sessionPart}#end` });
                res.end();
                return;
            }
            claimedNonce = nonce;

            // Check if bot is connected
            if (!isBotReady(bot)) {
                res.writeHead(503, { 'Content-Type': 'text/html' });
                res.end(getTemplate('bot-not-connected', 'misc'));
                return;
            }

            const channel = await bot.client.channels.fetch(channelId).catch(() => null);
            if (!channel || !channel.guild) {
                res.writeHead(404, { 'Content-Type': 'text/html' });
                res.end(getTemplate('channel-not-found', 'misc'));
                return;
            }

            const member = await channel.guild.members.fetch(discordID).catch((err) => {
                console.error('Failed to fetch member:', err);
                return null;
            });
            if (!member) {
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end(
                    render('misc/error-text', {
                        MESSAGE:
                            'Failed to verify user permissions. Please ensure you have access to this channel or try again later.',
                    })
                );
                return;
            }

            if (!(await canSendInChannel(member, channel, discordID))) {
                res.writeHead(403, { 'Content-Type': 'text/html' });
                res.end(
                    render('misc/error-text', {
                        MESSAGE: "You don't have permission to do that!",
                    })
                );
                return;
            }

            // Webhook sends bypass Discord's own slow mode, so enforce it here.
            const slowModeCheck = checkSlowMode(channel, discordID, member);
            if (!slowModeCheck.allowed) {
                res.writeHead(429, { 'Content-Type': 'text/html' });
                res.end(
                    render('misc/error-text', {
                        MESSAGE: `This channel is in slow mode. Please wait ${slowModeCheck.retryAfterSeconds}s before sending another message.`,
                    })
                );
                return;
            }

            const webhook = await getOrCreateWebhook(channel, channel.guild.id);

            const canPingEveryone = canMentionEveryoneIn(member, channel);
            const resolvedMsg = resolveNameMentions(
                await resolveMentions(
                    convertEmoji(parsedurl.searchParams.get('message') || ''),
                    channel.guild
                ),
                channel.guild,
                canPingEveryone
            );

            const replyMessageId = parsedurl.searchParams.get('reply_message_id') || '';
            const reply_message = isValidSnowflake(replyMessageId)
                ? await channel.messages.fetch(replyMessageId).catch(() => null)
                : null;
            if (!reply_message) {
                res.writeHead(404, { 'Content-Type': 'text/html' });
                res.end(
                    render('misc/error-text', {
                        MESSAGE: 'Reply target message not found.',
                    })
                );
                return;
            }
            // Verify the reply message belongs to the channel to prevent reply spoofing
            if (reply_message.channelId !== channel.id) {
                res.writeHead(400, { 'Content-Type': 'text/html' });
                res.end(
                    render('misc/error-text', {
                        MESSAGE: 'Reply message does not belong to this channel',
                    })
                );
                return;
            }
            // Resolve mentions to readable names (falling back to generic
            // labels) so the quote never shows raw markup or a half-cut tag.
            const rawReplyContent = mentionsToReadableText(reply_message.content, channel.guild);
            // #38: Escape mentions in reply content to prevent ping issues
            const reply_message_content =
                rawReplyContent.length > 30
                    ? rawReplyContent.substring(0, 30) + '...'
                    : rawReplyContent;

            // #39: Get proper member name for reply
            const author_name = await channel.guild.members
                .fetch(reply_message.author.id)
                .then((m) => m.displayName || m.user.username)
                .catch(() => reply_message.author.username);

            const rawProcessedMessage = `> Replying to ${reply_message_content} from ${author_name}: [jump](https://discord.com/channels/${channel.guild.id}/${channel.id}/${reply_message.id})\n${resolvedMsg}`;
            const processedmessage =
                rawProcessedMessage.length > 2000
                    ? rawProcessedMessage.substring(0, 2000)
                    : rawProcessedMessage;

            const sendOptions: any = {
                content: processedmessage,
                username: sanitizeWebhookUsername(member.displayName || member.user.tag),
                avatarURL: member.user.avatarURL() || member.user.defaultAvatarURL,
                // Webhooks bypass the member's own mention permissions, so every
                // ping is re-checked against what this member could do natively.
                // (`disableEveryone` was the discord.js v11 option and is
                // silently ignored by v14.)
                allowedMentions: buildAllowedMentions(processedmessage, member, channel),
            };

            if (channel.isThread()) {
                sendOptions.threadId = channel.id;
            }

            const message = await sendWithWebhook(webhook, channel, channel.guild.id, sendOptions);
            delivered = true;
            recordSend(channel, discordID);

            const userAgentStr = req.headers['user-agent'];
            if (userAgentStr && message && message.id) {
                auth.queryRun(
                    'INSERT OR REPLACE INTO message_user_agents (messageID, userAgent) VALUES (?, ?)',
                    [message.id, userAgentStr]
                );
            }

            bot.addToCache(message);
        }

        res.writeHead(302, { Location: `/channels/${channelId}${sessionPart}#end` });
        res.end();
    } catch (err: any) {
        if (
            err.name === 'AbortError' ||
            (err.message && err.message.includes('This operation was aborted'))
        ) {
            console.warn(
                'Reply send request aborted (client cancelled or timed out):',
                err.message
            );
        } else {
            console.error('Error sending message:', err);
        }
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(
            getTemplate('generic-error', 'misc').replace(
                '{{ERROR_DETAILS}}',
                escapeHtml((err as Error).message || 'Unknown error occurred while replying.')
            )
        );
    } finally {
        if (claimedNonce && !delivered) {
            releaseNonce(claimedNonce);
        }
    }
};
