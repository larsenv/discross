'use strict';
const escapeHtml = require('escape-html');
const auth = require('../src/authentication');
const { convertEmoji } = require('./emojiConvert');
const { getOrCreateWebhook, sendWithWebhook } = require('./webhookCache');
const {
    isValidSnowflake,
    isBotReady,
    isCrossSiteRequest,
    getBaseUrl,
    resolveMentions,
    resolveNameMentions,
    mentionsToReadableText,
    buildAllowedMentions,
    canMentionEveryoneIn,
    sanitizeWebhookUsername,
    render,
    getTemplate,
    canSendInChannel,
} = require('./utils');
const { checkAndMarkNonce, releaseNonce } = require('./messageDedup');
const { checkSlowMode, recordSend } = require('./slowMode');

exports.sendMessage = async function sendMessage(bot, req, req_res, args, discordID) {
    const baseUrl = getBaseUrl(req);
    let claimedNonce = null;
    let delivered = false;
    try {
        // Reject cross-site initiated sends (CSRF): the Lax session cookie would
        // otherwise let a hostile page make a logged-in user post on their behalf.
        if (isCrossSiteRequest(req)) {
            req_res.writeHead(403, { 'Content-Type': 'text/html' });
            req_res.end(
                render('misc/error-text', {
                    MESSAGE: 'Request blocked for security reasons.',
                })
            );
            return;
        }

        const parsedurl = new URL(req.url, 'http://localhost');
        const query = Object.fromEntries(parsedurl.searchParams);

        // Ensure message exists and is a non-empty string
        if (typeof query.message === 'string' && query.message.trim() !== '') {
            // Deduplicate: if this nonce was already processed, skip sending
            if (checkAndMarkNonce(query.nonce)) {
                const rawRedirectChannel = parsedurl.searchParams.get('channel') || args?.[2] || '';
                const sessionID = parsedurl.searchParams.get('sessionID') || '';
                const sessionPart = sessionID ? `?sessionID=${encodeURIComponent(sessionID)}` : '';
                const location = isValidSnowflake(rawRedirectChannel)
                    ? `${baseUrl}/channels/${rawRedirectChannel}${sessionPart}#end`
                    : `${baseUrl}/server/${sessionPart}`;
                req_res.writeHead(302, { Location: location });
                req_res.end();
                return;
            }
            claimedNonce = query.nonce;

            const channelId = query.channel || query.channel_id || args?.[2];

            // Check if bot is connected
            if (!isBotReady(bot)) {
                req_res.writeHead(503, { 'Content-Type': 'text/html' });
                req_res.end(getTemplate('bot-not-connected', 'misc'));
                return;
            }

            // Validate channel id format early
            if (!channelId || !isValidSnowflake(channelId)) {
                req_res.writeHead(404, { 'Content-Type': 'text/html' });
                req_res.end(getTemplate('invalid-channel', 'misc'));
                return;
            }

            // Attempt to fetch channel, handle failures gracefully
            const channel = await bot.client.channels.fetch(channelId).catch((err) => {
                console.error('Channel fetch error:', err);
                return null;
            });

            if (!channel || !channel.guild) {
                req_res.writeHead(404, { 'Content-Type': 'text/html' });
                req_res.end(getTemplate('invalid-channel', 'misc'));
                return;
            }

            // Attempt to fetch member and check permissions
            const member = await channel.guild.members.fetch(discordID).catch((err) => {
                console.error('Member fetch error:', err);
                return null;
            });

            if (!(await canSendInChannel(member, channel, discordID))) {
                req_res.writeHead(403, { 'Content-Type': 'text/html' });
                req_res.end(
                    render('misc/error-text', {
                        MESSAGE: "You don't have permission to do that!",
                    })
                );
                return;
            }

            // Webhook sends bypass Discord's own slow mode, so enforce it here.
            const slowModeCheck = checkSlowMode(channel, discordID, member);
            if (!slowModeCheck.allowed) {
                req_res.writeHead(429, { 'Content-Type': 'text/html' });
                req_res.end(
                    render('misc/error-text', {
                        MESSAGE: `This channel is in slow mode. Please wait ${slowModeCheck.retryAfterSeconds}s before sending another message.`,
                    })
                );
                return;
            }

            const webhook = await getOrCreateWebhook(channel, channel.guild.id);

            const canPingEveryone = canMentionEveryoneIn(member, channel);
            const resolvedMsg = resolveNameMentions(
                await resolveMentions(convertEmoji(query.message || ''), channel.guild),
                channel.guild,
                canPingEveryone
            );

            // Handle reply if reply_message_id is present
            const replyInfo =
                query.reply_message_id && isValidSnowflake(query.reply_message_id)
                    ? await (async () => {
                          try {
                              const reply_message = await channel.messages.fetch(
                                  query.reply_message_id
                              );
                              if (reply_message.channelId !== channel.id) {
                                  throw new Error('Reply message does not belong to this channel');
                              }
                              // Resolve mentions to readable names before
                              // truncating — otherwise the quote either shows raw
                              // "<@123>" markup or gets cut mid-tag.
                              const rawReplyContent = mentionsToReadableText(
                                  reply_message.content,
                                  channel.guild
                              );
                              const reply_message_content =
                                  rawReplyContent.length > 30
                                      ? `${rawReplyContent.substring(0, 30)}...`
                                      : rawReplyContent;
                              const author_id = reply_message.author.id;
                              const author_mention =
                                  author_id === discordID
                                      ? reply_message.author.username
                                      : `<@${author_id}>`;
                              return `> Replying to "${reply_message_content}" from ${author_mention}: [jump](https://discord.com/channels/${channel.guild.id}/${channel.id}/${reply_message.id})\n`;
                          } catch (err) {
                              console.error('Failed to fetch reply info:', err);
                              return '';
                          }
                      })()
                    : '';
            const userAgentStr = req.headers['user-agent'];

            // Reverted to plain content sending by default
            // Cap at 2000 characters (Discord max message length)
            const rawMessage = replyInfo + resolvedMsg;
            const finalMessage =
                rawMessage.length > 2000 ? rawMessage.substring(0, 2000) : rawMessage;

            if (!finalMessage || !finalMessage.trim()) {
                const rawRedirectChannel = parsedurl.searchParams.get('channel') || args?.[2] || '';
                const sessionID = parsedurl.searchParams.get('sessionID') || '';
                const sessionPart = sessionID ? `?sessionID=${encodeURIComponent(sessionID)}` : '';
                const location = isValidSnowflake(rawRedirectChannel)
                    ? `${baseUrl}/channels/${rawRedirectChannel}${sessionPart}#end`
                    : `${baseUrl}/server/${sessionPart}`;
                req_res.writeHead(302, { Location: location });
                req_res.end();
                return;
            }

            const sendOptions: any = {
                content: finalMessage,
                username: sanitizeWebhookUsername(member.displayName || member.user.tag),
                avatarURL: member.user.avatarURL() || member.user.defaultAvatarURL,
                // Webhooks bypass the member's own mention permissions, so every
                // ping is re-checked against what this member could do natively.
                // (`disableEveryone` was the discord.js v11 option and is
                // silently ignored by v14.)
                allowedMentions: buildAllowedMentions(finalMessage, member, channel),
            };

            if (channel.isThread()) {
                sendOptions.threadId = channel.id;
            }

            const message = await sendWithWebhook(webhook, channel, channel.guild.id, sendOptions);
            delivered = true;
            recordSend(channel, discordID);

            if (userAgentStr && message && message.id) {
                auth.queryRun(
                    'INSERT OR REPLACE INTO message_user_agents (messageID, userAgent) VALUES (?, ?)',
                    [message.id, userAgentStr]
                );
            }

            bot.addToCache(message);
        }

        // redirect back to the channel
        const rawRedirectChannel = parsedurl.searchParams.get('channel') || args?.[2] || '';
        const sessionID = parsedurl.searchParams.get('sessionID') || '';
        const sessionPart = sessionID ? `?sessionID=${encodeURIComponent(sessionID)}` : '';
        const location = isValidSnowflake(rawRedirectChannel)
            ? `${baseUrl}/channels/${rawRedirectChannel}${sessionPart}#end`
            : `${baseUrl}/server/${sessionPart}`;
        req_res.writeHead(302, { Location: location });
        req_res.end();
    } catch (err: any) {
        if (
            err.code === 50006 ||
            (err.message && err.message.includes('Cannot send an empty message'))
        ) {
            console.warn('Attempted to send empty message:', err.message);
        } else if (
            err.name === 'AbortError' ||
            (err.message && err.message.includes('This operation was aborted'))
        ) {
            console.warn(
                'Message send request aborted (client cancelled or timed out):',
                err.message
            );
        } else {
            console.error('Error sending message:', err);
        }
        req_res.writeHead(500, { 'Content-Type': 'text/html' });
        req_res.end(
            getTemplate('generic-error', 'misc').replace(
                '{{ERROR_DETAILS}}',
                escapeHtml(err.message || 'Unknown error occurred while sending message.')
            )
        );
    } finally {
        // Nothing was posted: free the nonce so the user's retry isn't dropped as a duplicate.
        if (claimedNonce && !delivered) {
            releaseNonce(claimedNonce);
        }
    }
};
