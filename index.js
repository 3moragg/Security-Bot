require("dotenv").config();
const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");
const {
Client,
GatewayIntentBits,
SlashCommandBuilder,
REST,
Routes,
PermissionFlagsBits,
ChannelType,
EmbedBuilder,
  ActivityType
} = require("discord.js");
const { joinVoiceChannel, getVoiceConnection } = require("@discordjs/voice");

const BOT_DIR = __dirname;
const CONFIG_PATH = path.join(BOT_DIR, "security-config.json");

function loadConfig() {
const defaults = {
logChannelId: "",
antiBotChannelIds: [],
trapChannelId: "",
trapAction: "ban",
whitelistedUserIds: [],
whitelistedRoleIds: [],
autoBackupIntervalMinutes: 360,
maxBackupsToKeep: 20,
backupsFolder: "./backups"
};

if (!fs.existsSync(CONFIG_PATH)) {
fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaults, null, 2), "utf8");
return defaults;
}

const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
return { ...defaults, ...raw };
}

function getBackupsDir(config) {
const dir = path.resolve(BOT_DIR, config.backupsFolder || "./backups");
if (!fs.existsSync(dir)) {
fs.mkdirSync(dir, { recursive: true });
}
return dir;
}

function pruneOldBackups(config) {
const dir = getBackupsDir(config);
const maxKeep = Number(config.maxBackupsToKeep) || 20;
const files = fs
.readdirSync(dir)
.filter((f) => f.endsWith(".zip") || f.endsWith(".json"))
.map((name) => {
  const fullPath = path.join(dir, name);
  return { name, fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
})
.sort((a, b) => b.mtimeMs - a.mtimeMs);

if (files.length > maxKeep) {
for (const old of files.slice(maxKeep)) {
  fs.unlinkSync(old.fullPath);
}
}
}

async function sendLog(guild, config, title, description, color = 0x2b2d31) {
if (!config.logChannelId) return;
const ch =
guild.channels.cache.get(config.logChannelId) ||
(await guild.channels.fetch(config.logChannelId).catch(() => null));
if (!ch || !ch.isTextBased()) return;

const embed = new EmbedBuilder()
.setTitle(title)
.setDescription(description)
.setColor(color)
.setTimestamp();

await ch.send({ embeds: [embed] }).catch(() => null);
}

function serializeRole(role, guild) {
const channelOverwrites = [];
for (const [, channel] of guild.channels.cache) {
if (!channel.permissionOverwrites) continue;
const ow = channel.permissionOverwrites.cache.get(role.id);
if (ow) {
  channelOverwrites.push({
    channelId: channel.id,
    channelName: channel.name,
    allow: ow.allow.bitfield.toString(),
    deny: ow.deny.bitfield.toString()
  });
}
}

return {
id: role.id,
name: role.name,
color: role.color,
hoist: role.hoist,
position: role.rawPosition,
permissions: role.permissions.bitfield.toString(),
mentionable: role.mentionable,
members: [...role.members.keys()],
channelOverwrites
};
}

async function createFullBackup(guild, reason = "manual") {
const config = loadConfig();
await guild.members.fetch().catch(() => null);
await guild.roles.fetch().catch(() => null);

const rolesData = [...guild.roles.cache.values()]
.filter((r) => !r.managed && r.id !== guild.id)
.sort((a, b) => a.rawPosition - b.rawPosition)
.map((r) => serializeRole(r, guild));

const payload = {
createdAt: new Date().toISOString(),
reason,
guildId: guild.id,
guildName: guild.name,
roles: rolesData
};

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = getBackupsDir(config);
const zipName = `roles-backup-${stamp}.zip`;
const zipPath = path.join(dir, zipName);

const zip = new AdmZip();
zip.addFile("backup.json", Buffer.from(JSON.stringify(payload, null, 2), "utf8"));
for (const r of rolesData) {
const safeName = `${r.name.replace(/[^a-zA-Z0-9_-]/g, "_")}-${r.id}.json`;
zip.addFile(`roles/${safeName}`, Buffer.from(JSON.stringify(r, null, 2), "utf8"));
}
zip.writeZip(zipPath);

pruneOldBackups(config);
return { zipPath, zipName, rolesCount: rolesData.length };
}

async function applyRoleData(guild, roleData) {
await guild.members.fetch().catch(() => null);
let targetRole =
guild.roles.cache.get(roleData.id) ||
guild.roles.cache.find((r) => r.name === roleData.name);

if (!targetRole) {
targetRole = await guild.roles.create({
  name: roleData.name,
  color: roleData.color,
  hoist: roleData.hoist,
  permissions: BigInt(roleData.permissions || "0"),
  mentionable: roleData.mentionable
});
} else {
await targetRole
  .edit({
    name: roleData.name,
    color: roleData.color,
    hoist: roleData.hoist,
    permissions: BigInt(roleData.permissions || "0"),
    mentionable: roleData.mentionable
  })
  .catch(() => null);
}

for (const ow of roleData.channelOverwrites || []) {
const ch =
  guild.channels.cache.get(ow.channelId) ||
  guild.channels.cache.find((c) => c.name === ow.channelName);
if (ch && ch.permissionOverwrites) {
  await ch.permissionOverwrites
    .edit(targetRole, {
      allow: BigInt(ow.allow || "0"),
      deny: BigInt(ow.deny || "0")
    })
    .catch(() => null);
}
}

for (const memberId of roleData.members || []) {
const member =
  guild.members.cache.get(memberId) ||
  (await guild.members.fetch(memberId).catch(() => null));
if (member && !member.roles.cache.has(targetRole.id)) {
  await member.roles.add(targetRole).catch(() => null);
}
}

return targetRole;
}

const commands = [
  new SlashCommandBuilder()
.setName("guild-save")
.setDescription("حفظ نسخة من رتب ورومات السيرفر الحالي بالـ ID")
.setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
new SlashCommandBuilder()
.setName("guild-copy")
.setDescription("نسخ وتطبيق بنية سيرفر أو قالب محفوظ عبر ID")
.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
.addStringOption((opt) =>
  opt
    .setName("guild-id")
    .setDescription("معرف ID السيرفر أو القالب المحفوظ")
    .setRequired(true)
),
  new SlashCommandBuilder()
.setName("247")
.setDescription("تثبيت البوت في روم صوتي 24/7 أو إيقافه")
.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
.addChannelOption((opt) =>
  opt
    .setName("channel")
    .setDescription("الروم الصوتي المطلوب البقاء فيه")
    .addChannelTypes(ChannelType.GuildVoice)
    .setRequired(false)
)
.addBooleanOption((opt) =>
  opt
    .setName("disable")
    .setDescription("إيقاف وضع 24/7 والخروج من الروم الصوتي")
    .setRequired(false)
),
new SlashCommandBuilder()
.setName("backup")
.setDescription("حفظ نسخة احتياطية فورية لكل الرتب والأعضاء والصلاحيات")
.setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
new SlashCommandBuilder()
.setName("restore-role")
.setDescription("استرجاع رتبة محددة عبر ملف JSON مرفق")
.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
.addAttachmentOption((opt) =>
  opt.setName("file").setDescription("ملف JSON الخاص بالرتبة").setRequired(true)
),
new SlashCommandBuilder()
.setName("restore-all")
.setDescription("استرجاع كل الرتب دفعة واحدة عبر ملف ZIP مرفق")
.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
.addAttachmentOption((opt) =>
  opt.setName("file").setDescription("ملف ZIP الخاص بالنسخة الكاملة").setRequired(true)
),
new SlashCommandBuilder()
.setName("set-trap")
.setDescription("تحديد روم الفخ وعقوبة من يكتب فيه تلقائياً")
.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
.addChannelOption((opt) =>
  opt
    .setName("channel")
    .setDescription("الروم المخصص ليكون فخاً")
    .addChannelTypes(ChannelType.GuildText)
    .setRequired(true)
)
.addStringOption((opt) =>
  opt
    .setName("action")
    .setDescription("العقوبة عند الكتابة في الفخ")
    .setRequired(false)
    .addChoices(
      { name: "Ban (حظر)", value: "ban" },
      { name: "Kick (طرد)", value: "kick" },
      { name: "Timeout (إسكات 24 ساعة)", value: "timeout" }
    )
)
].map((c) => c.toJSON());

const client = new Client({
intents: [
GatewayIntentBits.Guilds,
GatewayIntentBits.GuildMembers,
GatewayIntentBits.GuildMessages,
GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates
]
});

let backupTimer = null;

client.once("ready", async () => {

async function connectSavedVoice247() {
const cfg = typeof loadConfig === "function" ? loadConfig() : {};
if (!cfg.voiceChannelId) return;
const vCh = client.channels.cache.get(cfg.voiceChannelId) || (await client.channels.fetch(cfg.voiceChannelId).catch(() => null));
if (vCh && vCh.guild && vCh.type === ChannelType.GuildVoice) {
  joinVoiceChannel({
    channelId: vCh.id,
    guildId: vCh.guild.id,
    adapterCreator: vCh.guild.voiceAdapterCreator,
    selfDeaf: true
  });
}
}
await connectSavedVoice247();

const config = loadConfig();
const token = process.env.TOKEN || process.env.DISCORD_TOKEN;
if (token && client.application?.id) {
const rest = new REST({ version: "10" }).setToken(token);
await rest
  .put(Routes.applicationCommands(client.application.id), { body: commands })
  .catch(console.error);
}

const intervalMs = Math.max(5, Number(config.autoBackupIntervalMinutes) || 360) * 60 * 1000;
if (backupTimer) clearInterval(backupTimer);
backupTimer = setInterval(async () => {
const currentConfig = loadConfig();
for (const [, guild] of client.guilds.cache) {
  const res = await createFullBackup(guild, "auto");
  await sendLog(
    guild,
    currentConfig,
    "نسخة احتياطية تلقائية للرتب",
    `تم حفظ **${res.zipName}** ويضم **${res.rolesCount}** رتبة (الاحتفاظ بأحدث ${currentConfig.maxBackupsToKeep} نسخ).`
  );
}
}, intervalMs);

client.user.setPresence({
    activities: [
      {
        name: "3mora Security | 24/7",
        type: ActivityType.Streaming,
        url: "https://www.twitch.tv/discord"
      }
    ],
    status: "online"
  });
  console.log(`Security-Bot ready as ${client.user.tag}`);
});

client.on("guildMemberAdd", async (member) => {
if (!member.user.bot) return;
const config = loadConfig();
const antiBotChannels = config.antiBotChannelIds || [];
const isWhitelisted = (config.whitelistedUserIds || []).includes(member.id);

if (antiBotChannels.length > 0 && !isWhitelisted) {
await member.kick("Anti Bot Channel: Bots are blocked").catch(() => null);
await sendLog(
  member.guild,
  config,
  "حظر بوت تلقائي (Anti Bot Channel)",
  `تم طرد البوت **${member.user.tag}** (\`${member.id}\`) تلقائياً لعدم وجوده في قائمة الموثوقين.`,
  0xed4245
);
}
});

client.on("messageCreate", async (message) => {
if (!message.guild) return;
const currentConfig = loadConfig();

if (message.author.bot) {
const antiBotChannels = currentConfig.antiBotChannelIds || [];
const isBotWhitelisted = (currentConfig.whitelistedUserIds || []).includes(message.author.id);

if (antiBotChannels.includes(message.channel.id) && !isBotWhitelisted) {
  await message.delete().catch(() => null);
  const member =
    message.member ||
    (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (member && member.kickable) {
    await member.kick("Anti Bot Channel").catch(() => null);
  }
  await sendLog(
    message.guild,
    currentConfig,
    "رصد بوت في قناة محظورة",
    `تم حذف رسالة البوت **${message.author.tag}** في <#${message.channel.id}> وطرده تلقائياً.`,
    0xed4245
  );
}
return;
}

if (currentConfig.trapChannelId && message.channel.id === currentConfig.trapChannelId) {
const member =
  message.member ||
  (await message.guild.members.fetch(message.author.id).catch(() => null));
const userWhitelisted = (currentConfig.whitelistedUserIds || []).includes(message.author.id);
const roleWhitelisted = member
  ? member.roles.cache.some((r) => (currentConfig.whitelistedRoleIds || []).includes(r.id))
  : false;

if (userWhitelisted || roleWhitelisted || !member) return;

await message.delete().catch(() => null);
const action = currentConfig.trapAction || "ban";
let punishmentText = "لم يتم تنفيذ عقوبة (تحقق من صلاحيات البوت)";

if (action === "ban" && member.bannable) {
  await member.ban({ reason: "Trap channel triggered" }).catch(() => null);
  punishmentText = "حظر نهائي (Ban)";
} else if (action === "kick" && member.kickable) {
  await member.kick("Trap channel triggered").catch(() => null);
  punishmentText = "طرد من السيرفر (Kick)";
} else if (action === "timeout" && member.moderatable) {
  await member.timeout(24 * 60 * 60 * 1000, "Trap channel triggered").catch(() => null);
  punishmentText = "إسكات لمدة 24 ساعة (Timeout)";
}

await sendLog(
  message.guild,
  currentConfig,
  "تفعيل روم الفخ (Trap Triggered)",
  `كتب <@${message.author.id}> (\`${message.author.id}\`) في روم الفخ <#${message.channel.id}>.\n**العقوبة:** ${punishmentText}`,
  0xed4245
);
}
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.guild) return;
  if (interaction.commandName === "247") {
const voiceChannel = interaction.options.getChannel("channel");
const disable = interaction.options.getBoolean("disable") || false;
const currentCfg = typeof loadConfig === "function" ? loadConfig() : {};

if (disable) {
  const conn = getVoiceConnection(interaction.guild.id);
  if (conn) conn.destroy();
  if (typeof CONFIG_PATH !== "undefined") {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...currentCfg, voiceChannelId: "" }, null, 2), "utf8");
  }
  await interaction.reply({ content: "تم إيقاف وضع 24/7 والخروج من الروم الصوتي.", ephemeral: true });
  return;
}

const targetVoice = voiceChannel || interaction.member?.voice?.channel;
if (!targetVoice || targetVoice.type !== ChannelType.GuildVoice) {
  await interaction.reply({ content: "اختر روماً صوتياً أو ادخل إلى روم صوتي أولاً.", ephemeral: true });
  return;
}

joinVoiceChannel({
  channelId: targetVoice.id,
  guildId: interaction.guild.id,
  adapterCreator: interaction.guild.voiceAdapterCreator,
  selfDeaf: true
});

if (typeof CONFIG_PATH !== "undefined") {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...currentCfg, voiceChannelId: targetVoice.id }, null, 2), "utf8");
}

await interaction.reply({ content: "تم تفعيل وضع 24/7 في <#" + targetVoice.id + "> بنجاح وسيعود إليه تلقائياً عند التشغيل.", ephemeral: true });
return;
}
if (!interaction.isChatInputCommand() || !interaction.guild) return;
const config = loadConfig();

if (interaction.commandName === "backup") {
await interaction.deferReply({ ephemeral: true });
const res = await createFullBackup(interaction.guild, "slash-backup");
await interaction.editReply({
  content: `تم إنشاء النسخة الاحتياطية **${res.zipName}** بنجاح (عدد الرتب: **${res.rolesCount}**).`,
  files: [res.zipPath]
});
await sendLog(
  interaction.guild,
  config,
  "نسخة احتياطية يدوية (/backup)",
  `قام <@${interaction.user.id}> بحفظ **${res.zipName}** (${res.rolesCount} رتبة).`,
  0x57f287
);
}

if (interaction.commandName === "restore-role") {
await interaction.deferReply({ ephemeral: true });
const attachment = interaction.options.getAttachment("file", true);
const response = await fetch(attachment.url);
const text = await response.text();
const roleData = JSON.parse(text);
const restored = await applyRoleData(interaction.guild, roleData);
await interaction.editReply(
  `تم استرجاع الرتبة **${restored.name}** مع الصلاحيات والأعضاء بنجاح.`
);
await sendLog(
  interaction.guild,
  config,
  "استرجاع رتبة (/restore-role)",
  `قام <@${interaction.user.id}> باسترجاع الرتبة **${restored.name}** من الملف \`${attachment.name}\`.`,
  0x5865f2
);
}

if (interaction.commandName === "restore-all") {
await interaction.deferReply({ ephemeral: true });
const attachment = interaction.options.getAttachment("file", true);
const response = await fetch(attachment.url);
const buffer = Buffer.from(await response.arrayBuffer());
const zip = new AdmZip(buffer);
const jsonEntry = zip.getEntry("backup.json");
if (!jsonEntry) {
  await interaction.editReply("ملف ZIP لا يحتوي على backup.json صالح.");
  return;
}
const backupData = JSON.parse(jsonEntry.getData().toString("utf8"));
let count = 0;
for (const r of backupData.roles || []) {
  await applyRoleData(interaction.guild, r);
  count++;
}
await interaction.editReply(
  `تم استرجاع **${count}** رتبة بنجاح من الملف \`${attachment.name}\`.`
);
await sendLog(
  interaction.guild,
  config,
  "استرجاع كل الرتب (/restore-all)",
  `قام <@${interaction.user.id}> باسترجاع **${count}** رتبة من \`${attachment.name}\`.`,
  0x5865f2
);
}

if (interaction.commandName === "set-trap") {
const targetChannel = interaction.options.getChannel("channel", true);
const chosenAction =
  interaction.options.getString("action") || config.trapAction || "ban";
const updatedConfig = {
  ...config,
  trapChannelId: targetChannel.id,
  trapAction: chosenAction
};
fs.writeFileSync(CONFIG_PATH, JSON.stringify(updatedConfig, null, 2), "utf8");

await interaction.reply({
  content: `تم تعيين <#${targetChannel.id}> كروم فخ بنجاح، والعقوبة المضبوطة هي: **${chosenAction}**.`,
  ephemeral: true
});
await sendLog(
  interaction.guild,
  updatedConfig,
  "تحديث روم الفخ (/set-trap)",
  `قام <@${interaction.user.id}> بتعيين <#${targetChannel.id}> كروم فخ بعقوبة \`${chosenAction}\`.`,
  0xfee75c
);
}
});


const TEMPLATES_FILE = path.join(__dirname, "server-templates.json");

function loadGuildTemplates() {
if (!fs.existsSync(TEMPLATES_FILE)) return { templates: {} };
const raw = fs.readFileSync(TEMPLATES_FILE, "utf8").replace(/^\uFEFF/, "").trim();
return raw ? JSON.parse(raw) : { templates: {} };
}

function saveGuildTemplates(data) {
fs.writeFileSync(TEMPLATES_FILE, JSON.stringify(data, null, 2), "utf8");
}

function canManageServerCopy(guild) {
const me = guild.members.me;
if (!me) return false;
return (
me.permissions.has(PermissionFlagsBits.Administrator) ||
(me.permissions.has(PermissionFlagsBits.ManageChannels) && me.permissions.has(PermissionFlagsBits.ManageRoles))
);
}

async function captureGuildStructure(guild) {
await guild.roles.fetch().catch(() => null);
await guild.channels.fetch().catch(() => null);

const roles = [...guild.roles.cache.values()]
.filter((r) => !r.managed && r.id !== guild.id)
.sort((a, b) => a.position - b.position)
.map((r) => ({
  name: r.name,
  color: r.color,
  hoist: r.hoist,
  mentionable: r.mentionable,
  permissions: r.permissions.bitfield.toString()
}));

const categories = [...guild.channels.cache.values()]
.filter((c) => c.type === ChannelType.GuildCategory)
.sort((a, b) => a.position - b.position)
.map((c) => ({ key: c.id, name: c.name }));

const channels = [...guild.channels.cache.values()]
.filter((c) => c.type !== ChannelType.GuildCategory)
.sort((a, b) => a.position - b.position)
.map((c) => ({
  name: c.name,
  type: c.type,
  parentKey: c.parentId || null,
  topic: c.topic || null,
  nsfw: Boolean(c.nsfw),
  bitrate: c.bitrate || null,
  userLimit: c.userLimit || null
}));

return {
sourceGuildId: guild.id,
sourceGuildName: guild.name,
savedAt: new Date().toISOString(),
roles,
categories,
channels
};
}

async function applyGuildStructure(targetGuild, snap) {
const catMap = new Map();

for (const r of snap.roles || []) {
await targetGuild.roles.create({
  name: r.name,
  color: r.color,
  hoist: r.hoist,
  mentionable: r.mentionable,
  permissions: BigInt(r.permissions || "0")
}).catch(() => null);
}

for (const cat of snap.categories || []) {
const created = await targetGuild.channels.create({
  name: cat.name,
  type: ChannelType.GuildCategory
}).catch(() => null);
if (created) catMap.set(cat.key, created.id);
}

for (const ch of snap.channels || []) {
const opts = {
  name: ch.name,
  type: ch.type,
  parent: ch.parentKey ? catMap.get(ch.parentKey) || null : null
};
if (ch.type === ChannelType.GuildText) {
  if (ch.topic) opts.topic = ch.topic;
  opts.nsfw = ch.nsfw;
}
if (ch.type === ChannelType.GuildVoice) {
  if (ch.bitrate) opts.bitrate = Math.min(ch.bitrate, targetGuild.maximumBitrate || 96000);
  if (ch.userLimit) opts.userLimit = ch.userLimit;
}
await targetGuild.channels.create(opts).catch(() => null);
}
}

client.on("interactionCreate", async (interaction) => {
if (!interaction.isChatInputCommand() || !interaction.guild) return;

if (interaction.commandName === "guild-save") {
if (!canManageServerCopy(interaction.guild)) {
  return interaction.reply({
    content: "البوت يحتاج صلاحية Administrator أو (ManageChannels + ManageRoles).",
    ephemeral: true
  });
}
await interaction.deferReply({ ephemeral: true });
const snap = await captureGuildStructure(interaction.guild);
const db = loadGuildTemplates();
db.templates[interaction.guild.id] = snap;
saveGuildTemplates(db);
return interaction.editReply({
  content: `تم حفظ القالب بالمعرف ID: \`${interaction.guild.id}\` (${snap.roles.length} رتبة، ${snap.categories.length} قسم، ${snap.channels.length} روم).`
});
}

if (interaction.commandName === "guild-copy") {
if (!canManageServerCopy(interaction.guild)) {
  return interaction.reply({
    content: "البوت يحتاج صلاحية Administrator أو (ManageChannels + ManageRoles) لتطبيق النسخة.",
    ephemeral: true
  });
}
const targetId = interaction.options.getString("guild-id", true).trim();
await interaction.deferReply({ ephemeral: true });

const db = loadGuildTemplates();
let snap = db.templates[targetId] || null;

if (!snap) {
  const src = client.guilds.cache.get(targetId) || (await client.guilds.fetch(targetId).catch(() => null));
  if (!src) {
    return interaction.editReply({
      content: `لم يتم العثور على قالب محفوظ للمعرف \`${targetId}\` وال بوت غير موجود في السيرفر. عبر Discord API الرسمي لا يمكن سحب سيرفر خارجي لا يضم البوت.`
    });
  }
  snap = await captureGuildStructure(src);
  db.templates[targetId] = snap;
  saveGuildTemplates(db);
}

await applyGuildStructure(interaction.guild, snap);
return interaction.editReply({
  content: `تم تطبيق نسخة المعرف \`${targetId}\` (${snap.sourceGuildName}) على السيرفر الحالي بنجاح.`
});
}
});


client.login(process.env.TOKEN || process.env.DISCORD_TOKEN);

client.on("voiceStateUpdate", async (oldState, newState) => {
if (!client.user || oldState.member?.id !== client.user.id) return;
const cfg = typeof loadConfig === "function" ? loadConfig() : {};
if (!cfg.voiceChannelId) return;
if (oldState.channelId === cfg.voiceChannelId && newState.channelId !== cfg.voiceChannelId) {
const vCh = client.channels.cache.get(cfg.voiceChannelId) || (await client.channels.fetch(cfg.voiceChannelId).catch(() => null));
if (vCh && vCh.guild && vCh.type === ChannelType.GuildVoice) {
  joinVoiceChannel({
    channelId: vCh.id,
    guildId: vCh.guild.id,
    adapterCreator: vCh.guild.voiceAdapterCreator,
    selfDeaf: true
  });
}
}
});
