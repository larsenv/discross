'use strict';
const Discord = require('discord.js');
const dns = require('dns').promises;
const https = require('https');

const auth = require('./authentication');
const connectionHandler = require('./connectionHandler');
const mail = require('./mail');
const {
    forgetMissingMember,
    forgetMissingChannel,
    forgetThreadMembership,
    forgetActiveThreads,
} = require('../pages/discordLookups');

// Cooldown between verification emails for the mail registration form.
const MAIL_VERIFICATION_COOLDOWN_MS = 2 * 60 * 1000;
const mailVerificationSentAt = new Map(); // discordID -> timestamp
setInterval(
    () => {
        const cutoff = Date.now() - MAIL_VERIFICATION_COOLDOWN_MS;
        for (const [key, at] of mailVerificationSentAt) {
            if (at < cutoff) mailVerificationSentAt.delete(key);
        }
    },
    10 * 60 * 1000
).unref();

const cachelength = 100; // Length of message history
const msghistory = new Map();
const MSGHISTORY_MAX_CHANNELS = 100; // Max number of channels to keep in history cache

// Messages fetched one at a time (reply and forward targets), keyed by message
// ID. discord.js's own message cache is disabled, so without this every reply
// on a page refetched its target from Discord on every load.
const refMessages = new Map();
const REF_MESSAGES_MAX = 2000;
const REF_MESSAGE_TTL_MS = 10 * 60 * 1000;
// A target Discord says is gone (deleted, or in a channel the bot can't read)
// is remembered too, for a shorter time: a reply to a deleted message would
// otherwise be looked up again, and fail again, on every page load.
const REF_MESSAGE_MISS_TTL_MS = 5 * 60 * 1000;
const refMessageFetches = new Map(); // in-flight fetches, so concurrent loads share one request

async function safeReply(msg, content) {
    try {
        return await msg.reply(content);
    } catch (err) {
        if (err && (err.code === 160002 || err.code === 50013)) {
            try {
                return await msg.channel.send(content);
            } catch (e) {
                // Ignore if cannot send in channel either
            }
        }
        throw err;
    }
}

// Optionally enable Guild Members Intent for automatic server sync
const guildMembersIntentEnabled = process.env.GUILD_MEMBERS_INTENT === 'true';
const intentsArray = [
    Discord.GatewayIntentBits.Guilds,
    Discord.GatewayIntentBits.GuildMessages,
    Discord.GatewayIntentBits.MessageContent,
    Discord.GatewayIntentBits.DirectMessages,
];
if (guildMembersIntentEnabled) {
    intentsArray.push(Discord.GatewayIntentBits.GuildMembers);
}

// Without explicit cache limits, discord.js caches every user, member, channel,
// and message it ever sees or fetches for the life of the process. Messages are
// already tracked ourselves in msghistory (bounded, see above), so the built-in
// message cache is disabled; members/users are capped with an eviction guard
// that always keeps the bot's own member/user entries so permission checks
// (e.g. channel.guild.members.me) keep working.
const keepClientEntry = (value, key) => key === client.user?.id;

const client = new Discord.Client({
    partials: [Discord.Partials.Message, Discord.Partials.Channel, Discord.Partials.Reaction],
    shards: 'auto',
    intents: intentsArray,
    presence: {
        activities: [
            {
                name: 'Custom Status',
                type: Discord.ActivityType.Custom,
                state: 'https://discross.net/',
            },
        ],
    },
    makeCache: Discord.Options.cacheWithLimits({
        ...Discord.Options.DefaultMakeCacheSettings,
        MessageManager: 0,
        // Shared by every guild: too small a cap and each page load refetches
        // the authors it renders. A cached member is a few KB, so this stays small.
        GuildMemberManager: { maxSize: 2000, keepOverLimit: keepClientEntry },
        UserManager: { maxSize: 2000, keepOverLimit: keepClientEntry },
        // Reactions are rendered from message.reactions.cache, so it can't be zero:
        // a size-0 cache stores nothing and every reaction disappears. Discord
        // allows at most 20 distinct reactions per message, so 25 is already bounded.
        ReactionManager: 25,
        ReactionUserManager: 0,
        PresenceManager: 0,
    }),
});

client.on('error', (err) => {
    console.error('Discord client error:', err);
});

client.on('clientReady', async () => {
    console.info(`Logged in as ${client.user.tag}!`);
    client.user?.setPresence({
        activities: [
            {
                name: 'Custom Status',
                type: Discord.ActivityType.Custom,
                state: 'https://discross.net/',
            },
        ],
    });
    try {
        await client.application.commands.set([
            {
                name: 'connect',
                description: 'Link your Discord account to Discross',
            },
            {
                name: 'guest',
                description:
                    'Toggle guest access for this channel (requires Manage Channel permission)',
            },
            {
                name: 'help',
                description: 'Show the help message',
            },
            {
                name: 'mail',
                description: 'Manage your Discross DM-based email account',
            },
        ]);
        console.info('Successfully registered global slash commands.');
    } catch (error) {
        console.error('Failed to register global slash commands:', error);
    }
});

client.on('interactionCreate', async (interaction) => {
    try {
        if (interaction.isChatInputCommand()) {
            const { commandName } = interaction;

            if (commandName === 'connect') {
                if (!(await shouldSendDM())) {
                    return;
                }
                try {
                    await interaction.user.send(
                        `Verification code:\n\`${await auth.createVerificationCode(interaction.user.id)}\``
                    );
                    await interaction.reply({
                        content: 'You have been sent a direct message with your verification code.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                } catch (e) {
                    await interaction.reply({
                        content:
                            'Your verification code could not be sent. Please make sure you have direct messages enabled and try again.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
            } else if (commandName === 'help') {
                await interaction.reply({
                    content:
                        '**Discross Bot Commands:**\n`^connect` or `/connect` - Link your Discord account to Discross\n`^guest` or `/guest` - Toggle guest access for this channel (requires Manage Channel permission)\n`^help` or `/help` - Show this help message',
                });
            } else if (commandName === 'guest') {
                if (!interaction.guild) {
                    await interaction.reply({
                        content: 'This command can only be used in a server channel.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                    return;
                }
                try {
                    // memberPermissions is resolved by Discord for this channel, so
                    // it works even when the member isn't in the bot's cache.
                    if (
                        !interaction.memberPermissions?.has(
                            Discord.PermissionFlagsBits.ManageChannels
                        )
                    ) {
                        await interaction.reply({
                            content: 'You need the Manage Channel permission to use this command.',
                            flags: Discord.MessageFlags.Ephemeral,
                        });
                        return;
                    }
                    const enabled = auth.toggleGuestChannel(interaction.channelId);
                    await interaction.reply({
                        content: `Guest access for this channel has been **${enabled ? 'enabled' : 'disabled'}**.`,
                    });
                } catch (e) {
                    await interaction.reply({
                        content: 'An error occurred while toggling guest access.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
            } else if (commandName === 'mail') {
                if (interaction.guild) {
                    return interaction.reply({
                        content: 'This command can only be used in DMs with the bot.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                const row = new Discord.ActionRowBuilder().addComponents(
                    new Discord.ButtonBuilder()
                        .setCustomId('mail_register')
                        .setLabel('Register Email')
                        .setStyle(Discord.ButtonStyle.Primary),
                    new Discord.ButtonBuilder()
                        .setCustomId('mail_verify')
                        .setLabel('Verify Code')
                        .setStyle(Discord.ButtonStyle.Success),
                    new Discord.ButtonBuilder()
                        .setCustomId('mail_toggle')
                        .setLabel('Toggle Opt-In/Out')
                        .setStyle(Discord.ButtonStyle.Secondary),
                    new Discord.ButtonBuilder()
                        .setCustomId('mail_send')
                        .setLabel('Send Email')
                        .setStyle(Discord.ButtonStyle.Primary)
                );
                await interaction.reply({
                    content:
                        '**Discross Mail System**\nUse the buttons below to manage your email account.',
                    components: [row],
                    flags: Discord.MessageFlags.Ephemeral,
                });
            }
        }

        if (interaction.isButton()) {
            const { customId } = interaction;
            if (customId === 'mail_register') {
                const user = auth.getMailUser(interaction.user.id);
                if (user) {
                    return interaction.reply({
                        content: `You are already registered with \`${user.email_prefix}@mail.discross.net\`. Email prefix cannot be changed.`,
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                const modal = new Discord.ModalBuilder()
                    .setCustomId('mail_register_modal')
                    .setTitle('Register Email');
                modal.addComponents(
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('prefix')
                            .setLabel('Desired Email Prefix (before @)')
                            .setStyle(Discord.TextInputStyle.Short)
                            .setMinLength(5)
                            .setMaxLength(32)
                            .setRequired(true)
                    ),
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('backup')
                            .setLabel('Backup Email (for verification)')
                            .setStyle(Discord.TextInputStyle.Short)
                            .setRequired(true)
                    )
                );
                await interaction.showModal(modal);
            } else if (customId === 'mail_verify') {
                const modal = new Discord.ModalBuilder()
                    .setCustomId('mail_verify_modal')
                    .setTitle('Verify Email');
                modal.addComponents(
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('code')
                            .setLabel('6-Digit Verification Code')
                            .setStyle(Discord.TextInputStyle.Short)
                            .setMinLength(6)
                            .setMaxLength(6)
                            .setRequired(true)
                    )
                );
                await interaction.showModal(modal);
            } else if (customId === 'mail_toggle') {
                const res = auth.toggleMailOptOut(interaction.user.id);
                if (!res.success) {
                    return interaction.reply({
                        content: res.error,
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                return interaction.reply({
                    content: `Your email account is now **${res.active ? 'Active' : 'Disabled (Opted Out)'}**.`,
                    flags: Discord.MessageFlags.Ephemeral,
                });
            } else if (customId.startsWith('mail_block:')) {
                const blockEmail = customId.split(':').slice(1).join(':');
                const alreadyBlocked = auth.isMailBlocked(interaction.user.id, blockEmail);

                if (alreadyBlocked) {
                    auth.removeMailBlock(interaction.user.id, blockEmail);
                } else {
                    auth.addMailBlock(interaction.user.id, blockEmail);
                }
                const nowBlocked = !alreadyBlocked;

                const rows = interaction.message.components.map((row) =>
                    new Discord.ActionRowBuilder().addComponents(
                        row.components.map((component) => {
                            const builder = Discord.ButtonBuilder.from(component);
                            if (component.customId === customId) {
                                builder
                                    .setLabel(nowBlocked ? 'Unblock Sender' : 'Block Sender')
                                    .setStyle(
                                        nowBlocked
                                            ? Discord.ButtonStyle.Secondary
                                            : Discord.ButtonStyle.Danger
                                    );
                            }
                            return builder;
                        })
                    )
                );
                await interaction.update({ components: rows }).catch(() => {});

                return interaction.followUp({
                    content: nowBlocked
                        ? `Successfully blocked \`${blockEmail}\`.`
                        : `Successfully unblocked \`${blockEmail}\`.`,
                    flags: Discord.MessageFlags.Ephemeral,
                });
            } else if (customId === 'mail_delete') {
                await interaction.deferUpdate().catch(() => {});
                await interaction.message.delete().catch(() => {});
            } else if (customId === 'mail_send') {
                const user = auth.getMailUser(interaction.user.id);
                if (!user || !user.active) {
                    return interaction.reply({
                        content:
                            'You need to register and verify your email account first before you can send emails.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                const modal = new Discord.ModalBuilder()
                    .setCustomId('mail_send_modal')
                    .setTitle('Send New Email');
                modal.addComponents(
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('to')
                            .setLabel('To (Recipient Email Address)')
                            .setStyle(Discord.TextInputStyle.Short)
                            .setPlaceholder('recipient@example.com')
                            .setRequired(true)
                    ),
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('subject')
                            .setLabel('Subject')
                            .setStyle(Discord.TextInputStyle.Short)
                            .setPlaceholder('Enter subject')
                            .setRequired(false)
                    ),
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('body')
                            .setLabel('Message Body')
                            .setStyle(Discord.TextInputStyle.Paragraph)
                            .setPlaceholder('Write your message here...')
                            .setRequired(true)
                    )
                );
                await interaction.showModal(modal);
            } else if (customId.startsWith('mail_reply:')) {
                const replyTo = customId.split(':').slice(1).join(':');
                if (!replyTo || replyTo.length > 83) {
                    return interaction.reply({
                        content:
                            'Cannot reply via button: sender address is too long. Reply directly to this DM instead.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                const modal = new Discord.ModalBuilder()
                    .setCustomId(`mail_reply_modal:${replyTo}`)
                    .setTitle(`Reply to ${replyTo.substring(0, 20)}`);
                modal.addComponents(
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('subject')
                            .setLabel('Subject')
                            .setStyle(Discord.TextInputStyle.Short)
                            .setRequired(false)
                    ),
                    new Discord.ActionRowBuilder().addComponents(
                        new Discord.TextInputBuilder()
                            .setCustomId('body')
                            .setLabel('Message Body')
                            .setStyle(Discord.TextInputStyle.Paragraph)
                            .setRequired(true)
                    )
                );
                await interaction.showModal(modal);
            }
        }

        if (interaction.isModalSubmit()) {
            if (interaction.customId === 'mail_register_modal') {
                const prefix = interaction.fields.getTextInputValue('prefix').toLowerCase();
                const backup = interaction.fields.getTextInputValue('backup');

                if (!/^[a-z0-9._-]+$/.test(prefix)) {
                    return interaction.reply({
                        content:
                            'Invalid prefix. Use only alphanumeric characters, dots, underscores, or dashes.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                if (auth.getMailUserByEmail(prefix)) {
                    return interaction.reply({
                        content: `The email prefix \`${prefix}\` is already taken.`,
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }

                if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(backup) || backup.length > 254) {
                    return interaction.reply({
                        content: 'Please enter a valid backup email address.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }

                // Each click would otherwise email the typed address again, so
                // the form could be used to bomb somebody's inbox.
                const lastSent = mailVerificationSentAt.get(interaction.user.id) || 0;
                if (Date.now() - lastSent < MAIL_VERIFICATION_COOLDOWN_MS) {
                    return interaction.reply({
                        content:
                            'A verification email was sent recently. Please check your inbox (and spam folder) and wait a couple of minutes before requesting another one.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                mailVerificationSentAt.set(interaction.user.id, Date.now());

                const code = auth.createMailVerificationCode(interaction.user.id, prefix, backup);
                const sent = await mail.sendVerificationEmail(
                    backup,
                    code,
                    interaction.user.username
                );
                if (!sent.success) {
                    return interaction.reply({
                        content:
                            'The verification email could not be sent. Please try again later.',
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }

                await interaction.reply({
                    content: `A verification code has been sent to \`${backup}\`! Click the "Verify Code" button to enter it.`,
                    flags: Discord.MessageFlags.Ephemeral,
                });
            } else if (interaction.customId === 'mail_verify_modal') {
                const code = interaction.fields.getTextInputValue('code');
                const res = auth.verifyMailCode(interaction.user.id, code);
                if (!res.success) {
                    return interaction.reply({
                        content: res.error,
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                const saved = auth.setMailUser(interaction.user.id, res.email_prefix, 1);
                if (!saved.success) {
                    return interaction.reply({
                        content: `The email prefix \`${res.email_prefix}\` was taken before you finished. Please register again with another one.`,
                        flags: Discord.MessageFlags.Ephemeral,
                    });
                }
                await interaction.reply({
                    content: `Successfully registered \`${res.email_prefix}@mail.discross.net\`! You are now opted in to receive emails.`,
                    flags: Discord.MessageFlags.Ephemeral,
                });
            } else if (interaction.customId === 'mail_send_modal') {
                const toAddress = interaction.fields.getTextInputValue('to');
                const subject = interaction.fields.getTextInputValue('subject') || 'No Subject';
                const body = interaction.fields.getTextInputValue('body');

                await interaction.deferReply({ flags: Discord.MessageFlags.Ephemeral });
                const res = await mail.sendEmail(interaction.user.id, toAddress, subject, body);
                if (res.success) {
                    await interaction.editReply({
                        content: `Successfully sent email to \`${toAddress}\`!`,
                    });
                } else {
                    await interaction.editReply({ content: `Failed to send email: ${res.error}` });
                }
            } else if (interaction.customId.startsWith('mail_reply_modal:')) {
                const replyTo = interaction.customId.split(':').slice(1).join(':');
                const subject = interaction.fields.getTextInputValue('subject') || 'Re: ';
                const body = interaction.fields.getTextInputValue('body');

                await interaction.deferReply({ flags: Discord.MessageFlags.Ephemeral });
                const res = await mail.sendEmail(interaction.user.id, replyTo, subject, body);
                if (res.success) {
                    await interaction.editReply({
                        content: `Successfully replied to \`${replyTo}\`!`,
                    });
                } else {
                    await interaction.editReply({ content: `Failed to send reply: ${res.error}` });
                }
            }
        }
    } catch (err) {
        if (
            err.code === 10062 ||
            err.code === 40060 ||
            (err.message &&
                (err.message.includes('10062') || err.message.includes('Unknown interaction')))
        ) {
            console.warn('Interaction expired or already handled:', err.message);
            return;
        }
        console.error('Error handling interaction:', err);
    }
});

client.on('messageCreate', async function (msg) {
    if (msghistory.has(msg.channel.id) && !msghistory.get(msg.channel.id).get(msg.id)) {
        msghistory.get(msg.channel.id).set(msg.id, msg);

        if (msghistory.get(msg.channel.id).size > cachelength) {
            // Delete the oldest entry (Maps preserve insertion order)
            msghistory
                .get(msg.channel.id)
                .delete(msghistory.get(msg.channel.id).keys().next().value);
        }
    }

    if (!msg.content) return;

    if (msg.webhookId) {
        // TODO: Do properly
        await connectionHandler.sendToAll(msg.content, msg.channel.id);
        return;
    }

    if (msg.content === '^connect') {
        if (!(await shouldSendDM())) {
            // Don't reply if not the primary server to avoid multiple replies from different instances
            return;
        }
        try {
            await msg.author.send(
                `Verification code:\n\`${await auth.createVerificationCode(msg.author.id)}\``
            );
            await safeReply(
                msg,
                'You have been sent a direct message with your verification code.'
            );
        } catch (e) {
            await safeReply(
                msg,
                'Your verification code could not be sent. Please make sure you have direct messages enabled and try again.'
            );
        }
    } else if (msg.content === '^help') {
        await safeReply(
            msg,
            '**Discross Bot Commands:**\n`^connect` or `/connect` - Link your Discord account to Discross\n`^guest` or `/guest` - Toggle guest access for this channel (requires Manage Channel permission)\n`^help` or `/help` - Show this help message'
        );
    } else if (msg.content === '^guest') {
        if (!msg.guild) {
            await safeReply(msg, 'This command can only be used in a server channel.');
            return;
        }
        try {
            const member = await msg.guild.members.fetch(msg.author.id);
            if (
                !member.permissionsIn(msg.channel).has(Discord.PermissionFlagsBits.ManageChannels)
            ) {
                await safeReply(msg, 'You need the Manage Channel permission to use this command.');
                return;
            }
            const enabled = auth.toggleGuestChannel(msg.channel.id);
            await safeReply(
                msg,
                `Guest access for this channel has been **${enabled ? 'enabled' : 'disabled'}**.`
            );
        } catch (e) {
            await safeReply(msg, 'An error occurred while toggling guest access.');
        }
    } else if (msg.content === '^mail') {
        if (msg.guild) {
            return safeReply(msg, 'This command can only be used in DMs with the bot.');
        }
        const row = new Discord.ActionRowBuilder().addComponents(
            new Discord.ButtonBuilder()
                .setCustomId('mail_register')
                .setLabel('Register Email')
                .setStyle(Discord.ButtonStyle.Primary),
            new Discord.ButtonBuilder()
                .setCustomId('mail_verify')
                .setLabel('Verify Code')
                .setStyle(Discord.ButtonStyle.Success),
            new Discord.ButtonBuilder()
                .setCustomId('mail_toggle')
                .setLabel('Toggle Opt-In/Out')
                .setStyle(Discord.ButtonStyle.Secondary),
            new Discord.ButtonBuilder()
                .setCustomId('mail_send')
                .setLabel('Send Email')
                .setStyle(Discord.ButtonStyle.Primary)
        );
        await safeReply(msg, {
            content:
                '**Discross Mail System**\nUse the buttons below to manage your email account.',
            components: [row],
        });
    }

    // Handle Discord native replies to emails via DM
    if (!msg.guild && msg.reference && msg.reference.messageId) {
        try {
            const referencedMessage = await msg.channel.messages.fetch(msg.reference.messageId);
            if (
                referencedMessage &&
                referencedMessage.author.id === client.user.id &&
                referencedMessage.embeds.length > 0
            ) {
                const embed = referencedMessage.embeds[0];
                const footerText = embed.footer ? embed.footer.text : '';
                if (footerText.startsWith('To: ') && embed.author?.name) {
                    const replyTo = embed.author.name;
                    const subject = `Re: ${embed.title || 'Email'}`;
                    const body = msg.content;
                    const attachments = [];
                    msg.attachments.forEach((att) => {
                        attachments.push({ filename: att.name, path: att.url });
                    });

                    const res = await mail.sendEmail(
                        msg.author.id,
                        replyTo,
                        subject,
                        body,
                        attachments
                    );
                    if (res.success) {
                        await safeReply(msg, 'Email reply sent successfully!');
                    } else {
                        await safeReply(msg, `Failed to send email: ${res.error}`);
                    }
                    return; // Stop processing further for native email replies
                }
            }
        } catch (e) {
            console.error('Error processing native reply', e);
        }
    }

    // TODO: Do properly
    await connectionHandler.sendToAll(msg.content, msg.channel.id);

    // Auto-sync server membership when a registered user sends a message
    // This ensures active servers are added to the user's list without manual sync.
    if (msg.guild && msg.author && !msg.author.bot) {
        const user = auth.querySingle('SELECT discordID FROM users WHERE discordID=?', [
            msg.author.id,
        ]);
        if (user) {
            auth.insertServers([
                { serverID: msg.guild.id, discordID: msg.author.id, icon: msg.guild.icon },
            ]);
        }
    }
});

client.on('messageUpdate', async function (oldMsg, newMsg) {
    if (newMsg.partial) {
        try {
            await newMsg.fetch();
        } catch (error) {
            return;
        }
    }
    if (
        newMsg.channel &&
        msghistory.has(newMsg.channel.id) &&
        msghistory.get(newMsg.channel.id).has(newMsg.id)
    ) {
        msghistory.get(newMsg.channel.id).set(newMsg.id, newMsg);
    }
    if (refMessages.has(newMsg.id)) {
        refMessages.set(newMsg.id, { msg: newMsg, at: Date.now() });
    }
});

// Lookups that came back empty are remembered for a few minutes (see
// pages/discordLookups). When Discord tells us the answer changed, drop the
// remembered miss so the next page load sees it straight away.
client.on('channelCreate', (channel) => forgetMissingChannel(channel.id));
client.on('threadCreate', (thread) => {
    forgetMissingChannel(thread.id);
    forgetActiveThreads(thread.guildId);
});
client.on('threadDelete', (thread) => forgetActiveThreads(thread.guildId));
client.on('threadUpdate', (oldThread, newThread) => forgetActiveThreads(newThread.guildId));
client.on('threadListSync', (threads, guild) => forgetActiveThreads(guild.id));
client.on('threadMembersUpdate', (addedMembers, removedMembers, thread) => {
    addedMembers.forEach((threadMember) => forgetThreadMembership(thread.id, threadMember.id));
});

client.on('messageDelete', async function (msg) {
    if (msg.channel && msghistory.has(msg.channel.id)) {
        msghistory.get(msg.channel.id).delete(msg.id);
    }
    refMessages.delete(msg.id);
});

client.on('messageDeleteBulk', async function (messages) {
    messages.forEach((msg) => {
        if (msg.channel && msghistory.has(msg.channel.id)) {
            msghistory.get(msg.channel.id).delete(msg.id);
        }
        refMessages.delete(msg.id);
    });
});

// Auto-sync server membership when GuildMembers intent is enabled
if (guildMembersIntentEnabled) {
    client.on('guildMemberAdd', (member) => {
        forgetMissingMember(member.guild.id, member.user.id);
        // Only add the server if the user is a registered Discross user
        const user = auth.querySingle('SELECT discordID FROM users WHERE discordID=?', [
            member.user.id,
        ]);
        if (user) {
            auth.insertServers([
                { serverID: member.guild.id, discordID: member.user.id, icon: member.guild.icon },
            ]);
        }
    });

    client.on('guildMemberRemove', (member) => {
        auth.queryRun('DELETE FROM servers WHERE serverID=? AND discordID=?', [
            member.guild.id,
            member.user.id,
        ]);
    });
}

exports.startBot = async function () {
    const token = process.env.DISCORD_TOKEN;
    if (token) {
        return new Promise((resolve, reject) => {
            client.once('clientReady', () => {
                resolve(client);
            });
            client.once('error', (err) => {
                reject(err);
            });
            client.login(token).catch(reject);
        });
    } else {
        console.error(
            'No token found! Please set the DISCORD_TOKEN environment variable to your bot token.'
        );
        process.exit(1);
    }
};

exports.addToCache = function (msg) {
    if (msghistory.has(msg.channel.id)) {
        msghistory.get(msg.channel.id).set(msg.id, msg);
    }
};

// Fetches any messages older than what's currently cached for a channel, up
// to cachelength total, without blocking the caller. Used to top up a cache
// that was seeded with a smaller-than-cachelength initial fetch (see
// getHistoryCached) so later requests for that channel still see full history.
async function backfillHistory(chnl, alreadyFetched) {
    if (alreadyFetched >= cachelength) return;

    const collection = msghistory.get(chnl.id);
    if (!collection || collection.size === 0) return;
    const oldestId = collection.first().id;

    try {
        const older = await chnl.messages.fetch({
            limit: cachelength - alreadyFetched,
            before: oldestId,
        });

        // The channel may have been evicted from the cache while this fetch was in flight.
        const current = msghistory.get(chnl.id);
        if (!current) return;

        for (const [id, msg] of older) {
            if (!current.has(id)) current.set(id, msg);
        }
        msghistory.set(
            chnl.id,
            current.sort(
                (messageA, messageB) => messageA.createdTimestamp - messageB.createdTimestamp
            )
        );
    } catch (err) {
        console.error(`Failed to backfill messages for channel ${chnl.id}:`, err);
    }
}

exports.getHistoryCached = async function (chnl, desiredLimit, beforeId, aroundId) {
    if (typeof chnl === 'string') {
        chnl =
            client.channels.cache.get(chnl) ||
            (await client.channels.fetch(chnl).catch(() => null));
    }
    // A category has no messages. Opening its ID as a channel used to throw
    // here and log a stack trace on every load.
    if (!chnl || !chnl.id || !chnl.messages) {
        return [];
    }

    if (aroundId) {
        try {
            const messagearray = await chnl.messages.fetch({
                limit: Math.min(desiredLimit != null ? desiredLimit : 50, 100),
                around: aroundId,
            });
            return (Array.from(messagearray.values()) as any[]).sort(
                (messageA, messageB) => messageA.createdTimestamp - messageB.createdTimestamp
            );
        } catch (err) {
            console.error(
                `Failed to fetch messages for channel ${chnl.id} around ${aroundId}:`,
                err
            );
            return [];
        }
    }

    if (beforeId) {
        try {
            const fetchLimit = desiredLimit != null ? desiredLimit + 1 : 26;
            const messagearray = await chnl.messages.fetch({
                limit: Math.min(fetchLimit, 100),
                before: beforeId,
            });
            return (Array.from(messagearray.values()) as any[]).sort(
                (messageA, messageB) => messageA.createdTimestamp - messageB.createdTimestamp
            );
        } catch (err) {
            console.error(
                `Failed to fetch paginated messages for channel ${chnl.id} before ${beforeId}:`,
                err
            );
            return [];
        }
    }

    if (!msghistory.has(chnl.id)) {
        try {
            // FIFO eviction for channels
            if (msghistory.size >= MSGHISTORY_MAX_CHANNELS) {
                msghistory.delete(msghistory.keys().next().value);
            }

            // Only fetch as many messages as this request actually needs so we
            // don't hold up the response fetching messages a legacy client is
            // just going to slice off anyway. Discord.js will try to populate
            // member data automatically if available in cache.
            const initialLimit =
                desiredLimit != null ? Math.min(desiredLimit + 1, cachelength) : cachelength;
            const messagearray = await chnl.messages.fetch({ limit: initialLimit });
            msghistory.set(
                chnl.id,
                messagearray.sort(
                    (messageA, messageB) => messageA.createdTimestamp - messageB.createdTimestamp
                )
            );

            // Top up the rest of the shared cache in the background so a
            // later, non-legacy request to this channel isn't stuck with only
            // the smaller slice a previous legacy client asked for.
            if (initialLimit < cachelength) {
                backfillHistory(chnl, initialLimit);
            }
        } catch (err) {
            console.error(`Failed to fetch messages for channel ${chnl.id}:`, err);
            return [];
        }
    }
    return Array.from(msghistory.get(chnl.id).values());
};

// Fetches one message the way Message#fetchReference does, but answers from
// the channel history or the recent-reference cache when it can. Throws like
// fetchReference when the channel or message can't be reached.
exports.getMessageCached = async function (channelId, messageId) {
    const fromHistory = msghistory.get(channelId)?.get(messageId);
    if (fromHistory) return fromHistory;

    const cached = refMessages.get(messageId);
    if (cached) {
        const age = Date.now() - cached.at;
        if (cached.error) {
            if (age < REF_MESSAGE_MISS_TTL_MS) throw cached.error;
        } else if (age < REF_MESSAGE_TTL_MS) {
            return cached.msg;
        }
    }

    const pending = refMessageFetches.get(messageId);
    if (pending) return pending;

    const remember = (entry) => {
        refMessages.delete(messageId);
        if (refMessages.size >= REF_MESSAGES_MAX) {
            refMessages.delete(refMessages.keys().next().value);
        }
        refMessages.set(messageId, { ...entry, at: Date.now() });
    };

    const fetchPromise = (async () => {
        const channel = client.channels.resolve(channelId);
        if (!channel) throw new Error(`Channel ${channelId} is not available`);
        try {
            const msg = await channel.messages.fetch(messageId);
            remember({ msg });
            return msg;
        } catch (err) {
            // Only a definite "not there / not allowed" is kept; a timeout or
            // rate limit is retried on the next page load.
            if (err && (err.status === 404 || err.status === 403)) remember({ error: err });
            throw err;
        }
    })();
    refMessageFetches.set(messageId, fetchPromise);
    try {
        return await fetchPromise;
    } finally {
        refMessageFetches.delete(messageId);
    }
};

// Discord's message search (GET /guilds/{id}/messages/search) isn't part of
// the official documented API, so discord.js has no typed wrapper for it —
// call it directly through the low-level REST manager. Requires the
// MESSAGE_CONTENT intent (already enabled above) and READ_MESSAGE_HISTORY in
// the searched channels.
exports.searchGuildMessages = async function (guildId, { content, channelIds, limit, offset }) {
    const query = new URLSearchParams();
    if (content) query.set('content', content);
    for (const id of channelIds || []) query.append('channel_id', id);
    query.set('limit', String(Math.min(limit || 25, 25)));
    if (offset) query.set('offset', String(offset));

    const data: any = await client.rest.get(`/guilds/${guildId}/messages/search`, { query });

    // While the guild's search index is still being built, Discord returns a
    // 200/202 with no messages array and a retry_after hint instead of an
    // error — retry once after that delay rather than reporting zero results.
    if (!data.messages && data.retry_after != null) {
        await new Promise((resolve) =>
            setTimeout(resolve, Math.min(data.retry_after * 1000, 5000))
        );
        return client.rest.get(`/guilds/${guildId}/messages/search`, { query });
    }

    return data;
};

exports.client = client;

let cachedCheck = null;
let lastCheckTime = 0;
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function shouldSendDM() {
    if (process.env.ALLOW_ALL_DMS === 'true') {
        return true;
    }
    const now = Date.now();
    if (cachedCheck !== null && now - lastCheckTime < CACHE_TTL) {
        return cachedCheck;
    }

    try {
        // 1. Get IP of discross.net
        const discrossIps = await dns.resolve4('discross.net');
        const targetIp = discrossIps[0];

        // 2. Get public IP of this server
        const myIp = await new Promise((resolve, reject) => {
            https
                .get('https://api.ipify.org', (res) => {
                    let data = '';
                    res.on('data', (chunk) => (data += chunk));
                    res.on('end', () => resolve(data.trim()));
                })
                .on('error', reject);
        });

        cachedCheck = targetIp === myIp;
        lastCheckTime = now;
        if (!cachedCheck) {
            console.info(
                `DM suppressed: Server IP (${myIp}) does not match discross.net (${targetIp})`
            );
        }
        return cachedCheck;
    } catch (err) {
        console.error('Error in shouldSendDM IP check:', err);
        // On error, default to true to avoid breaking functionality
        return true;
    }
}

exports.sendDM = async function (discordID, message) {
    if (!(await shouldSendDM())) {
        return { success: false, error: 'DM suppressed: This instance is not the primary server.' };
    }
    try {
        const user = await client.users.fetch(discordID);
        await user.send(message);
        return { success: true };
    } catch (err) {
        if (
            err &&
            (err.code === 50278 ||
                err.code === 50007 ||
                (err.message &&
                    (err.message.includes('no mutual guilds') ||
                        err.message.includes('Cannot send messages to this user'))))
        ) {
            console.warn(
                `Could not send DM to ${discordID}: user DMs disabled or no mutual guilds (${err.code || err.message})`
            );
        } else {
            console.error('Failed to send DM to', discordID, ':', err);
        }
        return { success: false, error: err.message || 'Failed to send Discord DM.' };
    }
};

/**
 * Sends a 6-digit verification code to the user for a pizza order.
 * @param {string} discordID
 * @param {string} code
 * @returns {Promise<boolean>} True if sent successfully
 */
exports.sendPizzaVerification = async function (discordID, code) {
    const message = `**Your Discross Pizza verification code is:**\n\n# \`${code}\`\n\nIf you did not request this code, please ignore this message.`;
    const result = await exports.sendDM(discordID, message);
    return result.success;
};
