'use strict';
const { Resend } = require('resend');
const TurndownService = require('turndown');
const { emojify } = require('discord-emoji-converter');
const auth = require('./authentication');
const bot = require('./bot');
const Discord = require('discord.js');
const escapeHtml = require('escape-html');
const crypto = require('crypto');

// Resend signs inbound webhooks with Svix. We verify the signature so that only
// Resend can trigger DMs to users; without this, anyone who can POST to
// /api/inbound/mail could forge an email from any sender to any registered
// prefix. Set RESEND_WEBHOOK_SECRET (the "whsec_..." value from the Resend
// dashboard) to enable inbound mail.
const WEBHOOK_SECRET = process.env.RESEND_WEBHOOK_SECRET || '';
if (!WEBHOOK_SECRET) {
    console.warn(
        'RESEND_WEBHOOK_SECRET is not set — inbound mail webhook is DISABLED (all requests rejected). ' +
            'Set it to the whsec_... value from the Resend dashboard to enable inbound mail.'
    );
}

// Verify a Svix-signed webhook. Returns true only for a valid signature.
// Fails closed: if no secret is configured, verification can never pass, so a
// misconfiguration disables the endpoint rather than silently accepting forged
// requests.
function verifyWebhookSignature(req) {
    if (!WEBHOOK_SECRET) return false; // fail closed — no secret means no trust

    const id = req.headers['svix-id'];
    const timestamp = req.headers['svix-timestamp'];
    const signatureHeader = req.headers['svix-signature'];
    if (!id || !timestamp || !signatureHeader || typeof req.rawBody !== 'string') {
        return false;
    }

    // Reject stale timestamps (>5 min skew) to limit replay.
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 5 * 60) {
        return false;
    }

    const secretBytes = Buffer.from(WEBHOOK_SECRET.replace(/^whsec_/, ''), 'base64');
    const signedContent = `${id}.${timestamp}.${req.rawBody}`;
    const expected = crypto
        .createHmac('sha256', secretBytes)
        .update(signedContent)
        .digest('base64');

    // The header is a space-separated list of "v1,<signature>" entries.
    const expectedBuf = Buffer.from(expected);
    return signatureHeader.split(' ').some((part) => {
        const sig = part.split(',')[1];
        if (!sig) return false;
        const sigBuf = Buffer.from(sig);
        return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
    });
}

let resend = null;
if (process.env.RESEND_API_KEY) {
    resend = new Resend(process.env.RESEND_API_KEY);
}
const turndownService = new TurndownService();

const EMAIL_DOMAIN = process.env.EMAIL_DOMAIN || 'mail.discross.net';

// Sends a verification code via email (like pictocard)
exports.sendVerificationEmail = async function (recipientEmail, code, displayName) {
    const html = `
    <div style="background:#1A1A1E;color:#DCDCDF;font-family:'rodin',Helvetica,sans-serif;padding:40px;border-radius:8px;max-width:480px;margin:auto;">
      <h2 style="color:#5865f2;margin-top:0;">Discross Mail Verification</h2>
      <p>Hi ${escapeHtml(displayName)},</p>
      <p>Use the code below to verify your email and setup your Discross mail account. It expires in <strong>10 minutes</strong>.</p>
      <div style="background:#222327;border-radius:6px;padding:20px;text-align:center;font-size:36px;letter-spacing:12px;font-weight:bold;color:#5865f2;margin:24px 0;">
        ${escapeHtml(code)}
      </div>
      <p style="color:#6C6D76;font-size:13px;">If you did not request this, you can safely ignore this email.</p>
    </div>
  `;

    try {
        if (!resend) {
            return {
                success: false,
                error: 'Email sending is disabled because RESEND_API_KEY is not set.',
            };
        }
        const data = await resend.emails.send({
            from: `Discross <noreply@${EMAIL_DOMAIN}>`,
            to: recipientEmail,
            subject: `${code} is your Discross Mail verification code`,
            html: html,
        });
        return { success: true, data };
    } catch (error) {
        console.error('Resend Verification Error:', error);
        return { success: false, error: error.message };
    }
};

// Process inbound webhooks from Resend
exports.handleInboundWebhook = async function (req, res) {
    if (!verifyWebhookSignature(req)) {
        console.warn('Rejected inbound mail webhook: invalid or missing signature.');
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid signature' }));
    }

    const payload = req.body;
    if (!payload) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid payload' }));
    }

    let emailData = null;
    const emailId = payload.data ? payload.data.email_id || payload.data.id : null;

    if (payload.type === 'email.received' && emailId) {
        if (!resend) {
            console.error('Resend client not initialized, cannot fetch email body');
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Resend API key not configured' }));
        }
        try {
            const { data, error } = await resend.emails.receiving.get(emailId);
            if (error) {
                const errMsg =
                    error.message ||
                    (typeof error === 'object' ? JSON.stringify(error) : String(error));
                if (error.statusCode === 401 || errMsg.includes('restricted to only send')) {
                    console.warn(
                        'Resend API key is restricted to send-only; cannot fetch inbound email body:',
                        errMsg
                    );
                } else {
                    console.error('Failed to retrieve received email from Resend API:', errMsg);
                }
                res.writeHead(500, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Failed to retrieve email content' }));
            }
            emailData = data;
        } catch (err) {
            const errMsg =
                err.message || (typeof err === 'object' ? JSON.stringify(err) : String(err));
            if (err.statusCode === 401 || errMsg.includes('restricted to only send')) {
                console.warn(
                    'Resend API key is restricted to send-only; cannot fetch inbound email body:',
                    errMsg
                );
            } else {
                console.error('Failed to retrieve received email from Resend API:', errMsg);
            }
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Failed to retrieve email content' }));
        }
    } else {
        // Fallback if the payload already contains to/from directly
        emailData = payload;
    }

    // Extract fields robustly from root or nested data object
    const to = emailData ? emailData.to || (emailData.data && emailData.data.to) : null;
    const from = emailData ? emailData.from || (emailData.data && emailData.data.from) : null;
    const subject = emailData
        ? emailData.subject || (emailData.data && emailData.data.subject)
        : null;
    const text = emailData ? emailData.text || (emailData.data && emailData.data.text) : null;
    const html = emailData ? emailData.html || (emailData.data && emailData.data.html) : null;

    if (!emailData || !to || !from) {
        console.warn(
            'Invalid email payload received or fetched:',
            JSON.stringify(emailData || payload, null, 2)
        );
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid payload: missing to/from' }));
    }

    const toAddresses = Array.isArray(to) ? to : [to];

    for (const toAddress of toAddresses) {
        // "Name <prefix@domain>" and mixed-case addresses are both normal.
        const [prefix, domain] = auth.bareEmail(toAddress).split('@');

        if (domain !== EMAIL_DOMAIN.toLowerCase()) continue;

        const user = auth.getMailUserByEmail(prefix);
        if (!user) {
            console.log(`Received email for unregistered prefix: ${prefix}`);
            continue; // Ignore unregistered emails
        }

        if (!user.active) {
            console.log(`Received email for opted-out user: ${prefix}`);
            continue; // User opted out
        }

        if (auth.isMailBlocked(user.discordID, auth.bareEmail(from))) {
            console.log(`Email from ${from} is blocked by user ${prefix}`);
            continue;
        }

        // Convert HTML to Discord Markdown if possible, fallback to text
        let content = text || 'No content';
        if (html) {
            try {
                content = turndownService.turndown(html);
            } catch (e) {
                console.error('HTML to Markdown conversion failed', e);
            }
        }

        // Convert emojis back to Discord format if applicable, or just rely on unicode
        try {
            content = emojify(content);
        } catch (e) {}

        // Truncate if too long for Discord (2000 chars limit per message)
        let description = content;
        if (description.length > 4000) {
            description = description.substring(0, 3995) + '...';
        }

        const embed = new Discord.EmbedBuilder()
            .setTitle(subject ? subject.substring(0, 256) : 'No Subject')
            .setAuthor({ name: String(from).substring(0, 256) })
            .setDescription(description || 'No content')
            .setColor('#5865F2')
            .setFooter({ text: `To: ${toAddress}` })
            .setTimestamp();

        // Discord customId is capped at 100 chars (longest prefix here is "mail_reply_modal:" = 17 chars).
        const rawFrom = String(from);
        const angleMatch = rawFrom.match(/<([^<>\s]+@[^<>\s]+)>/);
        const actionAddr = angleMatch ? angleMatch[1] : rawFrom.trim();

        const row = new Discord.ActionRowBuilder();
        if (actionAddr && actionAddr.length <= 83) {
            row.addComponents(
                new Discord.ButtonBuilder()
                    .setCustomId(`mail_reply:${actionAddr}`)
                    .setLabel('Reply')
                    .setStyle(Discord.ButtonStyle.Primary),
                new Discord.ButtonBuilder()
                    .setCustomId(`mail_block:${actionAddr}`)
                    .setLabel('Block Sender')
                    .setStyle(Discord.ButtonStyle.Danger)
            );
        }
        row.addComponents(
            new Discord.ButtonBuilder()
                .setCustomId(`mail_delete`)
                .setLabel('Delete')
                .setStyle(Discord.ButtonStyle.Secondary)
        );

        try {
            const discordUser = await bot.client.users.fetch(user.discordID);
            if (discordUser) {
                await discordUser.send({ embeds: [embed], components: [row] });
            }
        } catch (e) {
            console.error(`Failed to send email DM to ${user.discordID}`, e);
        }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
};

// Outbound mail goes out from this domain's reputation, so every account gets
// a daily send allowance. Counted in memory; a restart resets it, which errs on
// the side of letting people send.
const MAIL_DAILY_LIMIT = 50;
const MAIL_WINDOW_MS = 24 * 60 * 60 * 1000;
const _sendCounts = new Map(); // discordID -> { count, resetAt }

function takeSendAllowance(discordID) {
    const now = Date.now();
    const bucket = _sendCounts.get(discordID);
    if (!bucket || bucket.resetAt <= now) {
        _sendCounts.set(discordID, { count: 1, resetAt: now + MAIL_WINDOW_MS });
        return true;
    }
    if (bucket.count >= MAIL_DAILY_LIMIT) return false;
    bucket.count += 1;
    return true;
}

setInterval(
    () => {
        const now = Date.now();
        for (const [key, bucket] of _sendCounts) {
            if (bucket.resetAt <= now) _sendCounts.delete(key);
        }
    },
    60 * 60 * 1000
).unref();

// Send an outbound email (Reply)
exports.sendEmail = async function (discordID, toAddress, subject, textContent, attachments = []) {
    const user = auth.getMailUser(discordID);
    if (!user || !user.active) {
        return { success: false, error: 'You do not have an active mail account.' };
    }
    if (!takeSendAllowance(discordID)) {
        return {
            success: false,
            error: `You have reached the limit of ${MAIL_DAILY_LIMIT} emails per day. Please try again tomorrow.`,
        };
    }

    // Convert markdown to HTML basic formatting
    // For a fully robust solution, use markdown-it, but a simple replace works for now
    let htmlContent = escapeHtml(textContent)
        .replace(/\n/g, '<br>')
        .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
        .replace(/\*(.*?)\*/g, '<em>$1</em>');

    try {
        htmlContent = emojify(htmlContent);
    } catch (e) {}

    try {
        if (!resend) {
            return {
                success: false,
                error: 'Email sending is disabled because RESEND_API_KEY is not set.',
            };
        }
        const data = await resend.emails.send({
            from: `${user.email_prefix} <${user.email_prefix}@${EMAIL_DOMAIN}>`,
            to: toAddress,
            subject: subject,
            html: htmlContent,
            text: textContent,
            attachments: attachments,
        });
        return { success: true, data };
    } catch (error) {
        console.error('Resend Send Error:', error);
        return { success: false, error: error.message };
    }
};
