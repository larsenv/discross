'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const auth = require('../src/authentication');
const { formidable } = require('formidable');
const {
    isBotReady,
    isValidSnowflake,
    render,
    sanitizeWebhookUsername,
    canSendInChannel,
    buildAllowedMentions,
} = require('./utils');
const { getOrCreateWebhook, sendWithWebhook } = require('./webhookCache');
const { checkSlowMode, recordSend } = require('./slowMode');
const mime = require('mime-types');

// The message lands inside an inline <script>, so emit it as a JS string
// literal rather than splicing raw text into quotes.
function renderAlertBack({ MESSAGE }) {
    return render('misc/script-alert-back', {
        MESSAGE: JSON.stringify(String(MESSAGE)).replace(/</g, '\\u003c'),
    });
}

const UPLOAD_MAX_RETRIES = 3;
const RETRYABLE_STATUSES = [429, 500, 502, 503, 504];
const RETRYABLE_CODES = ['EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_FAIL', 'EPIPE'];

async function getValidatedUploadPath(rawFilePath, uploadRoot) {
    if (!rawFilePath || typeof rawFilePath !== 'string') {
        throw new Error('Invalid upload file path');
    }
    const resolvedRoot = path.resolve(uploadRoot);
    const resolvedFile = path.resolve(rawFilePath);

    let realRoot;
    let realFile;
    try {
        realRoot = await fs.promises.realpath(resolvedRoot);
    } catch (_) {
        realRoot = resolvedRoot;
    }
    realFile = await fs.promises.realpath(resolvedFile);

    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
        throw new Error('Invalid upload file path');
    }

    return realFile;
}

// One attempt at posting the file to x0.at. The file is streamed from disk
// rather than read into memory: uploads can be up to 498 MB, and a few of them
// in flight at once used to be enough to exhaust the process.
function uploadAttempt(filePath, fileSize, head, tail, boundary) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const settle = (fn, value) => {
            if (settled) return;
            settled = true;
            fn(value);
        };

        const options = {
            hostname: 'x0.at',
            port: 443,
            path: '/',
            method: 'POST',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': head.length + fileSize + tail.length,
                'User-Agent': 'Discross/1.0',
                Accept: '*/*',
            },
            // Set a high timeout for large files (30 minutes)
            timeout: 30 * 60 * 1000,
        };

        const req = https.request(options, (res) => {
            let data = '';
            // A connection dropped mid-reply never reaches 'end'; without this the
            // promise stayed pending and kept the user's upload lock for good.
            res.on('error', (err: any) => {
                err.retryable = RETRYABLE_CODES.includes(err.code);
                settle(reject, err);
            });
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                // The reply is a short URL; anything bigger is not a reply we want.
                if (data.length < 4096) data += chunk;
            });
            res.on('end', () => {
                if (res.statusCode === 200) {
                    const x0Url = data.trim();
                    // Validate that the response is a valid URL
                    if (!x0Url || !x0Url.startsWith('https://x0.at/')) {
                        settle(reject, new Error(`Invalid URL received from x0.at: ${x0Url}`));
                        return;
                    }
                    settle(resolve, x0Url);
                } else {
                    const err: any = new Error(
                        `Upload failed with status ${res.statusCode}: ${data}`
                    );
                    err.retryable = RETRYABLE_STATUSES.includes(res.statusCode);
                    settle(reject, err);
                }
            });
        });

        req.on('error', (err: any) => {
            // Transient DNS / network errors are retried (fixes DISCROS-3Y: EAI_AGAIN)
            err.retryable = RETRYABLE_CODES.includes(err.code);
            settle(reject, err);
        });

        req.on('timeout', () => {
            req.destroy();
            // Retry on timeout (fixes DISCROS-43: Upload timeout)
            const err: any = new Error('Upload timeout - file may be too large');
            err.retryable = true;
            settle(reject, err);
        });

        req.write(head);
        const stream = fs.createReadStream(filePath);
        // Free the file handle however the attempt ends (early reply, timeout, error).
        req.on('close', () => stream.destroy());
        stream.on('error', (err) => {
            req.destroy();
            settle(reject, new Error(`Failed to read file: ${err.message}`));
        });
        stream.on('end', () => req.end(tail));
        stream.pipe(req, { end: false });
    });
}

// Upload file to x0.at and return the URL
async function uploadToTransfer(filePath, filename) {
    const contentType = mime.lookup(filename) || 'application/octet-stream';
    const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const { size: fileSize } = await fs.promises.stat(filePath);

    // Build the multipart/form-data framing; the file body itself is streamed.
    const boundary = '----X0Boundary' + Date.now().toString(16);
    const head = Buffer.from(
        `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="keep_name"\r\n\r\n` +
            `1\r\n` +
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="${sanitizedFilename}"\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);

    for (let attempt = 1; ; attempt++) {
        try {
            return await uploadAttempt(filePath, fileSize, head, tail, boundary);
        } catch (err) {
            if (attempt >= UPLOAD_MAX_RETRIES || !err.retryable) throw err;
            const delay = Math.pow(2, attempt) * 1000; // 2s, 4s, ...
            console.warn(
                `Upload attempt ${attempt} failed (${err.message}), retrying in ${delay}ms...`
            );
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}

const AsyncLock = require('async-lock');
const lock = new AsyncLock();

exports.uploadFile = async function uploadFile(bot, req, res, args, discordID) {
    try {
        await lock.acquire(discordID, async () => {
            // Detect if this is a traditional form submission (for older browsers like 3DS)
            // Check for explicit query parameter
            const parsedUrl = new URL(req.url, 'http://localhost');
            const isTraditionalSubmission = parsedUrl.searchParams.get('traditional') === 'true';

            if (!isBotReady(bot)) {
                if (isTraditionalSubmission) {
                    res.writeHead(503, { 'Content-Type': 'text/html' });
                    res.end(
                        renderAlertBack({
                            MESSAGE: 'Bot is not connected',
                        })
                    );
                } else {
                    res.writeHead(503, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: "Bot isn't connected" }));
                }
                return;
            }

            const form = formidable({
                maxFileSize: 498 * 1024 * 1024,
                allowEmptyFiles: false,
            });

            // Wrap form.parse in a Promise so the Lock actually waits for the upload to finish
            await new Promise<void>((resolve, reject) => {
                form.parse(req, async (err, fields, files) => {
                    if (err) {
                        console.log('Error parsing form:', err.message || err);
                        if (isTraditionalSubmission) {
                            res.writeHead(400, { 'Content-Type': 'text/html' });
                            res.end(
                                renderAlertBack({
                                    MESSAGE: 'Failed to parse upload',
                                })
                            );
                        } else {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(
                                JSON.stringify({ success: false, error: 'Failed to parse upload' })
                            );
                        }
                        resolve(); // Resolve lock
                        return;
                    }

                    // Rejected requests (bad channel, empty file, extra fields) must not
                    // leave their temp files behind: each can be hundreds of MB.
                    const tempPaths: string[] = Object.values(files || {})
                        .flat()
                        .map((f: any) => f?.filepath || f?.path)
                        .filter(Boolean);
                    try {
                        const channelId = Array.isArray(fields.channel)
                            ? fields.channel[0]
                            : fields.channel;
                        if (!isValidSnowflake(channelId)) {
                            if (isTraditionalSubmission) {
                                res.writeHead(400, { 'Content-Type': 'text/html' });
                                res.end(
                                    renderAlertBack({
                                        MESSAGE: 'Invalid channel',
                                    })
                                );
                            } else {
                                res.writeHead(400, { 'Content-Type': 'application/json' });
                                res.end(
                                    JSON.stringify({ success: false, error: 'Invalid channel' })
                                );
                            }
                            resolve();
                            return;
                        }

                        // Get the file object safely
                        const fileObj = files.file || Object.values(files)[0]; // Fallback if input name isn't 'file'
                        const file = Array.isArray(fileObj) ? fileObj[0] : fileObj;

                        if (!file || file.size === 0) {
                            const errorMsg = !file ? 'No file provided' : 'Uploaded file is empty';
                            console.log(`Upload error: ${errorMsg}`);
                            if (isTraditionalSubmission) {
                                res.writeHead(400, { 'Content-Type': 'text/html' });
                                res.end(
                                    renderAlertBack({
                                        MESSAGE: errorMsg,
                                    })
                                );
                            } else {
                                res.writeHead(400, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, error: errorMsg }));
                            }
                            resolve();
                            return;
                        }

                        const originalFilename =
                            file.originalFilename || file.name || 'uploaded_file';
                        const isMKV = originalFilename.toLowerCase().endsWith('.mkv');

                        const messageText = Array.isArray(fields.message)
                            ? fields.message[0]
                            : fields.message;
                        const rawSessionId =
                            (Array.isArray(fields.sessionID)
                                ? fields.sessionID[0]
                                : fields.sessionID) || '';
                        // Validate sessionID to prevent open redirect; allow alphanumeric, hyphens, underscores (covers UUIDs and other session formats)
                        const sessionId = /^[a-zA-Z0-9_-]{1,128}$/.test(rawSessionId)
                            ? rawSessionId
                            : '';

                        // Log upload start
                        console.log(
                            `Starting upload to transfer service: ${originalFilename} (${file.size} bytes)`
                        );

                        // Basic sanity check for common file types
                        if (isMKV && file.size < 1024 * 50) {
                            // MKV headers alone are usually a few KB, but 50KB is a very safe "is this even a video" floor
                            console.warn(
                                `Warning: MKV file ${originalFilename} is suspiciously small (${file.size} bytes).`
                            );
                        }

                        // SUPPORT BOTH VERSIONS OF FORMIDABLE (v1 uses .path, v2/v3 uses .filepath)
                        const rawFilePath = file.filepath || file.path;
                        const filePath = await getValidatedUploadPath(
                            rawFilePath,
                            process.env.UPLOAD_DIR || '/tmp'
                        );

                        const channel = await bot.client.channels
                            .fetch(channelId)
                            .catch(() => null);
                        const member = channel?.guild
                            ? await channel.guild.members.fetch(discordID).catch(() => null)
                            : null;

                        if (!member || !(await canSendInChannel(member, channel, discordID))) {
                            if (isTraditionalSubmission) {
                                res.writeHead(403, { 'Content-Type': 'text/html' });
                                res.end(
                                    renderAlertBack({
                                        MESSAGE: 'No permission to send messages',
                                    })
                                );
                            } else {
                                res.writeHead(403, { 'Content-Type': 'application/json' });
                                res.end(
                                    JSON.stringify({
                                        success: false,
                                        error: 'No permission to send messages',
                                    })
                                );
                            }
                            resolve();
                            return;
                        }

                        // Webhook sends bypass Discord's own slow mode, so enforce it here
                        // (before we spend time uploading the file to the transfer host).
                        const slowModeCheck = checkSlowMode(channel, discordID, member);
                        if (!slowModeCheck.allowed) {
                            const message = `This channel is in slow mode. Please wait ${slowModeCheck.retryAfterSeconds}s before sending another message.`;
                            if (isTraditionalSubmission) {
                                res.writeHead(429, { 'Content-Type': 'text/html' });
                                res.end(renderAlertBack({ MESSAGE: message }));
                            } else {
                                res.writeHead(429, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, error: message }));
                            }
                            resolve();
                            return;
                        }

                        let webhook;
                        try {
                            webhook = await getOrCreateWebhook(channel, channel.guild.id);
                            if (!channel.isThread() && webhook.channelId !== channel.id) {
                                await webhook.edit({ channel: channel.id });
                            }
                        } catch (err) {
                            console.log('Webhook error:', err.message || err);
                            if (isTraditionalSubmission) {
                                res.writeHead(403, { 'Content-Type': 'text/html' });
                                res.end(
                                    renderAlertBack({
                                        MESSAGE:
                                            'Failed to send message. Discross needs "Manage Webhooks" permission.',
                                    })
                                );
                            } else {
                                res.writeHead(403, { 'Content-Type': 'application/json' });
                                res.end(
                                    JSON.stringify({
                                        success: false,
                                        error: 'Failed to send message. Discross needs "Manage Webhooks" permission.',
                                    })
                                );
                            }
                            resolve();
                            return;
                        }

                        const cleanMessage = messageText
                            ? messageText.replace(/\[Uploading:.*?\]/g, '').trim()
                            : '';

                        // Upload file to x0.at
                        const transferUrl = await uploadToTransfer(
                            filePath,
                            file.originalFilename || file.name || 'uploaded_file'
                        ).catch((uploadError) => {
                            console.warn('Error uploading to x0.at:', uploadError);
                            if (isTraditionalSubmission) {
                                res.writeHead(500, { 'Content-Type': 'text/html' });
                                res.end(
                                    renderAlertBack({
                                        MESSAGE: 'Failed to upload file: ' + uploadError.message,
                                    })
                                );
                            } else {
                                res.writeHead(500, { 'Content-Type': 'application/json' });
                                res.end(
                                    JSON.stringify({
                                        success: false,
                                        error: 'Failed to upload file: ' + uploadError.message,
                                    })
                                );
                            }
                            resolve();
                            return undefined;
                        });
                        if (transferUrl === undefined) return;

                        // Send any text typed alongside the file, then the x0.at link.
                        // Trim the text (never the link) to fit Discord's 2000 limit.
                        const link = String(transferUrl);
                        const maxTextLength = Math.max(0, 2000 - link.length - 1);
                        const content = cleanMessage
                            ? `${cleanMessage.slice(0, maxTextLength)}\n${link}`
                            : link;
                        const sendOptions: any = {
                            content,
                            allowedMentions: buildAllowedMentions(content, member, channel),
                            username: sanitizeWebhookUsername(
                                member.displayName || member.user.tag
                            ),
                            avatarURL: member.user.avatarURL() || member.user.defaultAvatarURL,
                        };
                        if (channel.isThread()) {
                            sendOptions.threadId = channel.id;
                        }
                        const message = await sendWithWebhook(
                            webhook,
                            channel,
                            channel.guild.id,
                            sendOptions
                        );
                        recordSend(channel, discordID);

                        const userAgentStr = req.headers['user-agent'];
                        if (userAgentStr && message && message.id) {
                            auth.queryRun(
                                'INSERT OR REPLACE INTO message_user_agents (messageID, userAgent) VALUES (?, ?)',
                                [message.id, userAgentStr]
                            );
                        }

                        bot.addToCache(message);

                        // Return response based on submission type
                        if (isTraditionalSubmission) {
                            // Redirect back to the channel for traditional submissions
                            const redirectPath = sessionId
                                ? `/channels/${channelId}?sessionID=${encodeURIComponent(sessionId)}#end`
                                : `/channels/${channelId}#end`;
                            res.writeHead(302, { Location: redirectPath });
                            res.end();
                        } else {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true, messageId: message.id }));
                        }
                        resolve();
                    } catch (error) {
                        console.error('Error uploading file:', error);
                        // Only send headers if not already sent
                        if (!res.headersSent) {
                            if (isTraditionalSubmission) {
                                res.writeHead(500, { 'Content-Type': 'text/html' });
                                res.end(
                                    renderAlertBack({
                                        MESSAGE: 'Something went wrong while uploading.',
                                    })
                                );
                            } else {
                                res.writeHead(500, { 'Content-Type': 'application/json' });
                                res.end(
                                    JSON.stringify({
                                        success: false,
                                        error: 'Something went wrong while uploading.',
                                    })
                                );
                            }
                        }
                        resolve();
                    } finally {
                        for (const tempPath of tempPaths) {
                            fs.unlink(tempPath, (err) => {
                                if (err && err.code !== 'ENOENT')
                                    console.warn(`Failed to delete temp file ${tempPath}:`, err);
                            });
                        }
                    }
                });
            });
        });
    } catch (err) {
        console.error('Error in uploadFile:', err);
        if (!res.headersSent) {
            // Re-parse URL to check for traditional submission flag
            const parsedUrl = new URL(req.url, 'http://localhost');
            const isTraditionalSubmission = parsedUrl.searchParams.get('traditional') === 'true';
            if (isTraditionalSubmission) {
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end(
                    renderAlertBack({
                        MESSAGE: 'Internal Server Error',
                    })
                );
            } else {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Internal Server Error' }));
            }
        }
    }
};
