require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
    Client, GatewayIntentBits, Partials, EmbedBuilder,
    PermissionsBitField, AuditLogEvent, SlashCommandBuilder,
    REST, Routes, ChannelType, ActivityType
} = require('discord.js');
const { joinVoiceChannel, VoiceConnectionStatus, entersState } = require('@discordjs/voice');

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildBans,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildWebhooks,
        GatewayIntentBits.GuildInvites
    ],
    partials: [Partials.Channel, Partials.Message, Partials.GuildMember]
});

const DB_FILE = path.join(__dirname, 'security_data.json');
const DARK_COLOR = 0x0B0C0E;

function loadDB() {
    if (!fs.existsSync(DB_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return {}; }
}

function saveDB(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function getGuildConfig(guildId) {
    const db = loadDB();
    if (!db[guildId]) {
        db[guildId] = {
            enabled: true,
            logChannelId: null,
            voiceChannelId: null,
            whitelist: [],
            antiNukeLimit: 2,
            antiSpam: true,
            antiLink: true,
            antiBot: true
        };
        saveDB(db);
    }
    return db[guildId];
}

const actionTracker = new Map();
const msgTracker = new Map();

function secEmbed(title, desc, fields = []) {
    const emb = new EmbedBuilder()
        .setColor(DARK_COLOR)
        .setTitle(`🛡️ ${title}`)
        .setDescription(desc)
        .setTimestamp()
        .setFooter({ text: 'Security System • Developed by 3mora' });
    if (fields.length) emb.addFields(fields);
    return emb;
}

async function sendLog(guild, title, desc, fields = []) {
    const cfg = getGuildConfig(guild.id);
    if (!cfg.logChannelId) return;
    const ch = guild.channels.cache.get(cfg.logChannelId);
    if (ch) ch.send({ embeds: [secEmbed(title, desc, fields)] }).catch(() => {});
}

// Immediate Punishment for Raiders / Nukers
async function punishExecutor(guild, executorId, reason) {
    if (!executorId || executorId === client.user.id || executorId === guild.ownerId) return;
    const cfg = getGuildConfig(guild.id);
    if (cfg.whitelist.includes(executorId)) return;

    const member = await guild.members.fetch(executorId).catch(() => null);
    if (!member) return;

    const safeRoles = member.roles.cache.filter(r =>
        !r.permissions.has(PermissionsBitField.Flags.Administrator) &&
        !r.permissions.has(PermissionsBitField.Flags.ManageChannels) &&
        !r.permissions.has(PermissionsBitField.Flags.ManageRoles) &&
        !r.permissions.has(PermissionsBitField.Flags.BanMembers) &&
        !r.permissions.has(PermissionsBitField.Flags.KickMembers) &&
        !r.permissions.has(PermissionsBitField.Flags.ManageGuild)
    );

    await member.roles.set(safeRoles, `Anti-Nuke Triggered: ${reason}`).catch(() => {});
    await member.timeout(24 * 60 * 60 * 1000, `Security Alert: ${reason}`).catch(() => {});

    await sendLog(guild, 'Anti-Nuke Triggered', 'All dangerous permissions have been stripped and the user has been timed out for 24 hours.', [
        { name: 'Executor', value: `<@${executorId}> (\`${executorId}\`)`, inline: true },
        { name: 'Reason', value: reason, inline: true }
    ]);
}

// Track Rapid Dangerous Actions
async function trackDangerousAction(guild, auditType, reasonText) {
    const cfg = getGuildConfig(guild.id);
    if (!cfg.enabled) return;

    const logs = await guild.fetchAuditLogs({ limit: 1, type: auditType }).catch(() => null);
    const entry = logs?.entries.first();
    if (!entry || Date.now() - entry.createdTimestamp > 5000) return;

    const executorId = entry.executor?.id;
    if (!executorId || executorId === client.user.id || executorId === guild.ownerId || cfg.whitelist.includes(executorId)) return;

    const key = `${guild.id}-${executorId}`;
    const now = Date.now();
    const record = actionTracker.get(key) || { count: 0, firstTime: now };

    if (now - record.firstTime > 10000) {
        record.count = 1;
        record.firstTime = now;
    } else {
        record.count += 1;
    }
    actionTracker.set(key, record);

    if (record.count >= cfg.antiNukeLimit) {
        actionTracker.delete(key);
        await punishExecutor(guild, executorId, reasonText);
    }
}

// 24/7 Persistent Voice Connection with Auto-Rejoin
function connectToVoice247(guild, channelId) {
    if (!channelId) return;
    const channel = guild.channels.cache.get(channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) return;

    const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: false
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
            await Promise.race([
                entersState(connection, VoiceConnectionStatus.Signalling, 5000),
                entersState(connection, VoiceConnectionStatus.Connecting, 5000),
            ]);
        } catch {
            try { connection.destroy(); } catch {}
            setTimeout(() => {
                const latestCfg = getGuildConfig(guild.id);
                if (latestCfg.voiceChannelId) connectToVoice247(guild, latestCfg.voiceChannelId);
            }, 3000);
        }
    });
}

// Slash Commands (100% English)
const commands = [
    new SlashCommandBuilder()
        .setName('securitysetup')
        .setDescription('Configure the security system, log channel, and 24/7 voice channel')
        .addChannelOption(o => o.setName('log_channel').setDescription('Channel for security logs and alerts').addChannelTypes(ChannelType.GuildText).setRequired(true))
        .addChannelOption(o => o.setName('voice_channel').setDescription('Voice channel for 24/7 presence').addChannelTypes(ChannelType.GuildVoice).setRequired(false)),

    new SlashCommandBuilder()
        .setName('whitelist')
        .setDescription('Add or remove a trusted user from the whitelist (Server Owner only)')
        .addStringOption(o => o.setName('action').setDescription('Choose add or remove').setRequired(true).addChoices(
            { name: 'Add User', value: 'add' },
            { name: 'Remove User', value: 'remove' }
        ))
        .addUserOption(o => o.setName('user').setDescription('Target user').setRequired(true)),

    new SlashCommandBuilder()
        .setName('247')
        .setDescription('Lock the security bot into a voice channel 24/7')
        .addChannelOption(o => o.setName('channel').setDescription('Target voice channel').addChannelTypes(ChannelType.GuildVoice).setRequired(true)),

    new SlashCommandBuilder()
        .setName('lockdown')
        .setDescription('Immediately lock or unlock the current channel during a raid')
        .addStringOption(o => o.setName('state').setDescription('Lock or unlock channel').setRequired(true).addChoices(
            { name: 'Lock Channel', value: 'lock' },
            { name: 'Unlock Channel', value: 'unlock' }
        )),

    new SlashCommandBuilder()
        .setName('securitystatus')
        .setDescription('View the active status of all server security modules')
].map(c => c.toJSON());

client.once('ready', async () => {
    console.log(`🛡️ Security Bot Logged in as ${client.user.tag}`);
    client.user.setActivity('Server Security 24/7', {
        type: ActivityType.Streaming,
        url: 'https://www.twitch.tv/3mora'
    });

    const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);
    await rest.put(Routes.applicationCommands(client.user.id), { body: commands }).catch(console.error);

    // Auto-Rejoin Saved Voice Channels Immediately on Startup / Reconnect
    const db = loadDB();
    for (const [guildId, cfg] of Object.entries(db)) {
        if (cfg.voiceChannelId) {
            const guild = client.guilds.cache.get(guildId);
            if (guild) {
                setTimeout(() => connectToVoice247(guild, cfg.voiceChannelId), 2000);
            }
        }
    }
});

// Auto-Rejoin if Bot is Disconnected, Kicked, or Moved from the Saved Voice Channel
client.on('voiceStateUpdate', (oldState, newState) => {
    if (oldState.member?.id !== client.user.id) return;
    const cfg = getGuildConfig(oldState.guild.id);
    if (cfg.voiceChannelId && newState.channelId !== cfg.voiceChannelId) {
        setTimeout(() => connectToVoice247(oldState.guild, cfg.voiceChannelId), 2000);
    }
});

// 1. Anti-Nuke Protection
client.on('channelDelete', ch => ch.guild && trackDangerousAction(ch.guild, AuditLogEvent.ChannelDelete, 'Mass Channel Deletion'));
client.on('channelCreate', ch => ch.guild && trackDangerousAction(ch.guild, AuditLogEvent.ChannelCreate, 'Mass Channel Creation'));
client.on('roleDelete', role => trackDangerousAction(role.guild, AuditLogEvent.RoleDelete, 'Mass Role Deletion'));
client.on('guildBanAdd', ban => trackDangerousAction(ban.guild, AuditLogEvent.MemberBanAdd, 'Mass Member Banning'));
client.on('webhooksUpdate', ch => trackDangerousAction(ch.guild, AuditLogEvent.WebhookCreate, 'Unauthorized Webhook Activity'));

// 2. Anti-Bot Protection
client.on('guildMemberAdd', async member => {
    if (!member.user.bot) return;
    const cfg = getGuildConfig(member.guild.id);
    if (!cfg.enabled || !cfg.antiBot) return;

    const logs = await member.guild.fetchAuditLogs({ limit: 1, type: AuditLogEvent.BotAdd }).catch(() => null);
    const entry = logs?.entries.first();
    const adderId = entry?.executor?.id;

    if (adderId && adderId !== member.guild.ownerId && !cfg.whitelist.includes(adderId)) {
        await member.kick('Anti-Bot: Unauthorized bot added').catch(() => {});
        await punishExecutor(member.guild, adderId, `Added unauthorized bot (${member.user.tag})`);
    }
});

// 3. Chat Auto-Mod (Anti-Link, Anti-MassMention, Anti-Spam)
client.on('messageCreate', async msg => {
    if (!msg.guild || msg.author.bot) return;
    const cfg = getGuildConfig(msg.guild.id);
    if (!cfg.enabled) return;
    if (msg.author.id === msg.guild.ownerId || cfg.whitelist.includes(msg.author.id)) return;
    if (msg.member?.permissions.has(PermissionsBitField.Flags.Administrator)) return;

    if (cfg.antiLink && /(discord\.gg\/|discord\.com\/invite\/|https?:\/\/)/i.test(msg.content)) {
        await msg.delete().catch(() => {});
        const warn = await msg.channel.send({ embeds: [secEmbed('Anti-Link Protection', `<@${msg.author.id}>, sending external links or invites is not allowed.`)] });
        setTimeout(() => warn.delete().catch(() => {}), 4000);
        return;
    }

    if (msg.mentions.everyone || msg.mentions.users.size >= 4) {
        await msg.delete().catch(() => {});
        await msg.member.timeout(10 * 60 * 1000, 'Anti-MassMention Protection').catch(() => {});
        await sendLog(msg.guild, 'Mass Mention Blocked', `Deleted message and timed out <@${msg.author.id}> for 10 minutes in <#${msg.channel.id}>.`);
        return;
    }

    if (cfg.antiSpam) {
        const key = `${msg.guild.id}-${msg.author.id}`;
        const now = Date.now();
        const data = msgTracker.get(key) || { count: 0, time: now };
        if (now - data.time > 4000) {
            data.count = 1;
            data.time = now;
        } else {
            data.count += 1;
        }
        msgTracker.set(key, data);

        if (data.count >= 5) {
            msgTracker.delete(key);
            await msg.member.timeout(5 * 60 * 1000, 'Anti-Spam Protection').catch(() => {});
            await msg.channel.bulkDelete(5, true).catch(() => {});
            await sendLog(msg.guild, 'Spam Blocked', `Timed out <@${msg.author.id}> for 5 minutes due to message flooding.`);
        }
    }
});

// Slash Command Handlers
client.on('interactionCreate', async i => {
    if (!i.isChatInputCommand()) return;
    const db = loadDB();
    const cfg = getGuildConfig(i.guild.id);

    if (i.commandName === 'securitysetup') {
        if (!i.member.permissions.has(PermissionsBitField.Flags.Administrator)) {
            return i.reply({ content: '❌ Administrator permission is required.', ephemeral: true });
        }
        const logCh = i.options.getChannel('log_channel');
        const voiceCh = i.options.getChannel('voice_channel');

        db[i.guild.id].logChannelId = logCh.id;
        db[i.guild.id].enabled = true;
        if (voiceCh) {
            db[i.guild.id].voiceChannelId = voiceCh.id;
            connectToVoice247(i.guild, voiceCh.id);
        }
        saveDB(db);

        return i.reply({
            embeds: [secEmbed('Security System Activated', 'All protection modules are now active 24/7.', [
                { name: 'Log Channel', value: `<#${logCh.id}>`, inline: true },
                { name: '24/7 Voice Channel', value: voiceCh ? `<#${voiceCh.id}>` : 'Not set', inline: true }
            ])]
        });
    }

    if (i.commandName === 'whitelist') {
        if (i.user.id !== i.guild.ownerId) {
            return i.reply({ content: '❌ Only the Server Owner can manage the whitelist.', ephemeral: true });
        }
        const action = i.options.getString('action');
        const target = i.options.getUser('user');

        if (action === 'add') {
            if (!db[i.guild.id].whitelist.includes(target.id)) db[i.guild.id].whitelist.push(target.id);
            saveDB(db);
            return i.reply({ embeds: [secEmbed('Whitelist Updated', `✅ Added <@${target.id}> to the trusted whitelist.`)] });
        } else {
            db[i.guild.id].whitelist = db[i.guild.id].whitelist.filter(id => id !== target.id);
            saveDB(db);
            return i.reply({ embeds: [secEmbed('Whitelist Updated', `🗑️ Removed <@${target.id}> from the trusted whitelist.`)] });
        }
    }

    if (i.commandName === '247') {
        if (!i.member.permissions.has(PermissionsBitField.Flags.Administrator)) {
            return i.reply({ content: '❌ Administrator permission is required.', ephemeral: true });
        }
        const ch = i.options.getChannel('channel');
        db[i.guild.id].voiceChannelId = ch.id;
        saveDB(db);
        connectToVoice247(i.guild, ch.id);
        return i.reply({ embeds: [secEmbed('24/7 Voice Enabled', `🔊 Connected to <#${ch.id}>. The bot will automatically rejoin this channel on disconnect or restart.`)] });
    }

    if (i.commandName === 'lockdown') {
        if (!i.member.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
            return i.reply({ content: '❌ Manage Channels permission is required.', ephemeral: true });
        }
        const state = i.options.getString('state');
        const isLock = state === 'lock';
        await i.channel.permissionOverwrites.edit(i.guild.roles.everyone, { SendMessages: !isLock }).catch(() => {});
        return i.reply({
            embeds: [secEmbed(isLock ? 'Channel Locked' : 'Channel Unlocked', isLock ? '🔒 Sending messages has been disabled in this channel.' : '🔓 Sending messages has been restored.')]
        });
    }

    if (i.commandName === 'securitystatus') {
        return i.reply({
            embeds: [secEmbed('Security System Status', 'All protection modules are online:', [
                { name: 'Anti-Nuke (Channels / Roles / Bans / Webhooks)', value: '✅ Active (Instant role strip + 24h timeout)', inline: false },
                { name: 'Anti-Bot (Unauthorized Bot Blocker)', value: '✅ Active', inline: true },
                { name: 'Anti-Spam & Anti-Link', value: '✅ Active', inline: true },
                { name: '24/7 Voice Presence', value: cfg.voiceChannelId ? `✅ Connected to <#${cfg.voiceChannelId}>` : '⚠️ Not configured (use `/247`)', inline: false },
                { name: 'Whitelisted Users', value: cfg.whitelist.length ? cfg.whitelist.map(id => `<@${id}>`).join(', ') : 'Server Owner only', inline: false }
            ])]
        });
    }
});

client.login(process.env.TOKEN);