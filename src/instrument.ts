'use strict';
require('dotenv').config({ quiet: true });
const Sentry = require('@sentry/node');

if (process.env.SENTRY_DSN) {
    Sentry.init({
        dsn: process.env.SENTRY_DSN,
        // Send default PII data (e.g. IP address) with error reports
        sendDefaultPii: true,
        integrations: [
            Sentry.captureConsoleIntegration({
                levels: ['error'],
            }),
        ],
        beforeSend(event, hint) {
            const error = hint && hint.originalException;
            const message = (event.message || (error && error.message) || '').toString();

            // Ignore expected operational 404s when upstream content or scrapers hit missing pages
            if (error && error.statusCode === 404) {
                return null;
            }
            if (message.includes('HTTP 404 fetching')) {
                return null;
            }

            // Ignore transient port binding issues during process restart / hot-reload
            if (error && error.code === 'EADDRINUSE') {
                return null;
            }

            // Ignore normal OAuth exchange invalid_grant errors caused by cancelled/expired flows
            if (message.includes('invalid_grant')) {
                return null;
            }

            // Ignore transient third-party upload provider (x0.at) errors (5xx, timeouts, DNS)
            const extraStr = event.extra ? JSON.stringify(event.extra) : '';
            const exceptionText = (event.exception?.values || [])
                .map((v: any) => `${v.type || ''} ${v.value || ''}`)
                .join(' ');
            if (
                message.includes('x0.at') ||
                extraStr.includes('x0.at') ||
                exceptionText.includes('x0.at') ||
                message.includes('Upload failed with status') ||
                extraStr.includes('Upload failed with status') ||
                exceptionText.includes('Upload failed with status') ||
                message.includes('Upload timeout - file may be too large') ||
                extraStr.includes('Upload timeout - file may be too large') ||
                exceptionText.includes('Upload timeout - file may be too large') ||
                message.includes('Error uploading to x0.at') ||
                extraStr.includes('Error uploading to x0.at')
            ) {
                return null;
            }

            // Ignore expected Discord API rate limit responses
            if (
                message.includes('rate limited') ||
                message.includes('limitate') ||
                message.includes('limitadas') ||
                (error &&
                    (error.status === 429 || error.httpStatus === 429 || error.code === 429)) ||
                (error && error.code === 20028)
            ) {
                return null;
            }

            // Ignore aborted HTTP requests (e.g. client aborted / timeout on Discord sends)
            if (
                (error && error.name === 'AbortError') ||
                message.includes('AbortError') ||
                message.includes('This operation was aborted')
            ) {
                return null;
            }

            // Ignore transient Discord connection timeouts and undici fetch timeouts
            const messageHasDiscordHost = (text: string): boolean => {
                if (!text) {
                    return false;
                }

                const urlCandidates = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
                for (const candidate of urlCandidates) {
                    try {
                        const host = new URL(candidate).hostname.toLowerCase();
                        if (host === 'discord.com' || host.endsWith('.discord.com')) {
                            return true;
                        }
                    } catch {
                        // Ignore non-URL tokens in message text.
                    }
                }

                return false;
            };

            const cause = error && error.cause;
            const causeMessage = (cause && (cause.message || cause.toString())) || '';
            if (
                (error &&
                    (error.name === 'ConnectTimeoutError' ||
                        error.code === 'UND_ERR_CONNECT_TIMEOUT')) ||
                (cause &&
                    (cause.name === 'ConnectTimeoutError' ||
                        cause.code === 'UND_ERR_CONNECT_TIMEOUT')) ||
                message.includes('Connect Timeout Error') ||
                causeMessage.includes('Connect Timeout Error') ||
                message.includes('getaddrinfo EAI_AGAIN discord.com') ||
                causeMessage.includes('getaddrinfo EAI_AGAIN discord.com') ||
                (message.includes('fetch failed') &&
                    (causeMessage.includes('timeout') || messageHasDiscordHost(causeMessage)))
            ) {
                return null;
            }

            // Ignore expected Discord DM failures (user closed DMs, bot has no mutual guilds)
            if (
                (error && (error.code === 50278 || error.code === 50007)) ||
                message.includes('50278') ||
                message.includes('50007') ||
                message.includes('no mutual guilds') ||
                message.includes('Cannot send messages to this user')
            ) {
                return null;
            }

            // Ignore upstream 403 or timeouts when scraping external news (AP News)
            const messageHasApNewsHost = (text: string): boolean => {
                if (!text) {
                    return false;
                }

                const allowedHosts = new Set(['apnews.com', 'www.apnews.com']);
                const urlCandidates = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];

                for (const candidate of urlCandidates) {
                    try {
                        const host = new URL(candidate).hostname.toLowerCase();
                        if (allowedHosts.has(host) || host.endsWith('.apnews.com')) {
                            return true;
                        }
                    } catch {
                        // Ignore non-URL tokens in message text.
                    }
                }

                return false;
            };

            if (messageHasApNewsHost(message) || messageHasApNewsHost(error?.message)) {
                return null;
            }

            // Ignore revoked or invalid user Discord OAuth tokens (user deauthorized or invalid)
            if (
                message.includes('401: Unauthorized') ||
                (error && error.message && error.message.includes('401: Unauthorized'))
            ) {
                return null;
            }

            // Ignore empty message submission errors from Discord API
            if (
                (error && error.code === 50006) ||
                message.includes('50006') ||
                message.includes('Cannot send an empty message')
            ) {
                return null;
            }

            // Ignore expired Discord interaction errors
            if (
                (error && (error.code === 10062 || error.code === 40060)) ||
                message.includes('10062') ||
                message.includes('Unknown interaction')
            ) {
                return null;
            }

            // Ignore Resend send-only API key permission errors on inbound webhook polling
            if (
                message.includes('restricted to only send emails') ||
                message.includes('Failed to retrieve received email from Resend API') ||
                message.includes('[Resend API Error]')
            ) {
                return null;
            }

            return event;
        },
    });
}
