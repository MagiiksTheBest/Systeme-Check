require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  PermissionsBitField,
  EmbedBuilder,
  SlashCommandBuilder,
  REST,
  Routes,
  ActivityType,
  AuditLogEvent
} = require('discord.js');
const {
  joinVoiceChannel,
  getVoiceConnection,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  entersState,
  VoiceConnectionStatus
} = require('@discordjs/voice');
const googleTTS = require('google-tts-api');
const { GoogleGenAI } = require('@google/genai');
const config = require('./config.json');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildBans,
    GatewayIntentBits.GuildMessageReactions
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});

// ==========================================
// PERSISTANCE LOCALE (TEMPBANS)
// ==========================================
const DB_PATH = path.join(__dirname, 'bot-db.json');

function loadDB() {
  if (!fs.existsSync(DB_PATH)) {
    const initial = { tempBans: {} };
    fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2));
    return initial;
  }
  return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
}

function saveDB(data) {
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2));
}

const db = loadDB();
const activeBdaChannels = new Map();

// File d'attente vocale + arrêt instantané si le joueur quitte
const ttsQueue = [];
let isSpeakingTts = false;
let currentTtsSession = null;

function getBdaStaffRoleIds() {
  return Array.isArray(config.bdaStaffRoleIds) ? config.bdaStaffRoleIds : [];
}

function getDiscordCommandRoleIds() {
  return Array.isArray(config.discordCommandRoleIds) ? config.discordCommandRoleIds : [];
}

function getIgCommandRoleIds() {
  return Array.isArray(config.igCommandRoleIds) ? config.igCommandRoleIds : [];
}

function truncateText(text, max = 1000) {
  if (!text) return '*Contenu indisponible ou vide*';
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

// ==========================================
// EMBED DU RÈGLEMENT (MODIFIABLE ICI)
// ==========================================
function buildRulesEmbed(guild) {
  const emoji = config.rulesReactionEmoji || '✅';

  return new EmbedBuilder()
    .setColor('#E74C3C')
    .setTitle('📜 Règlement Discord — FastLife PvP')
    .setDescription(
      'Bienvenue sur le Discord officiel du serveur. Afin de garantir une bonne ambiance et une expérience de jeu saine pour tous, merci de respecter l\'ensemble des règles ci-dessous.'
    )
    .addFields(
      {
        name: '1️⃣ Respect & Comportement',
        value: '• Le respect envers tous les joueurs et membres du staff est obligatoire.\n• Tout propos raciste, homophobe, sexiste, harcèlement ou menace IRL entraînera un bannissement définitif.'
      },
      {
        name: '2️⃣ Utilisation des Salons & Vocaux',
        value: '• Respectez le thème de chaque salon textuel et vocal.\n• Le spam, le flood, les mentions abusives et les soundboards/modificateurs de voix nuisibles sont interdits.'
      },
      {
        name: '3️⃣ Publicité & Liens Externes',
        value: '• Toute publicité (serveurs FiveM, Discord, réseaux, liens suspects) en salon ou en message privé est strictement interdite.'
      },
      {
        name: '4️⃣ Fair-Play & Triche (FiveM)',
        value: '• L\'utilisation de logiciels tiers (cheats, macros, exploits, usebug) est formellement interdite.\n• Tout problème ou litige en jeu doit être réglé calmement via un **ticket** ou en **Besoin d\'aide**.'
      },
      {
        name: '5️⃣ Décisions du Staff',
        value: '• L\'équipe de modération se réserve le droit de sanctionner tout comportement nuisible, même s\'il n\'est pas explicitement listé ici.'
      },
      {
        name: '✅ Validation du Règlement',
        value: `Clique sur la réaction ${emoji} juste en dessous pour confirmer avoir lu et accepté le règlement et accéder au reste du serveur.`
      }
    )
    .setFooter({ text: `${guild.name} • Règlement Discord`, iconURL: guild.iconURL() })
    .setTimestamp();
}

// Helper logs commandes Discord & BDA
async function sendLog(guild, title, description, color = '#5865F2', fields = []) {
  if (!config.logChannelId) return;
  const logChannel = guild.channels.cache.get(config.logChannelId) || await guild.channels.fetch(config.logChannelId).catch(() => null);
  if (!logChannel) return;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .addFields(fields)
    .setTimestamp();

  await logChannel.send({ embeds: [embed] }).catch(() => {});
}

// Helper logs commandes FiveM In-Game (salon séparé)
async function sendIgLog(guild, title, description, color = '#E67E22', fields = []) {
  const channelId = config.igLogChannelId || config.logChannelId;
  if (!channelId) return;
  const logChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
  if (!logChannel) return;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .addFields(fields)
    .setTimestamp();

  await logChannel.send({ embeds: [embed] }).catch(() => {});
}

// Helper logs changements de profil
async function sendProfileLog(guild, user, title, fields = [], thumbnailUrl = null, imageUrl = null) {
  const channelId = config.profileLogChannelId || config.logChannelId;
  if (!channelId) return;
  const logChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
  if (!logChannel) return;

  const embed = new EmbedBuilder()
    .setColor('#9B59B6')
    .setAuthor({ name: `${user.tag}`, iconURL: user.displayAvatarURL({ size: 256 }) })
    .setTitle(title)
    .setDescription(`Membre : ${user}`)
    .addFields(fields)
    .setFooter({ text: `ID: ${user.id}` })
    .setTimestamp();

  if (thumbnailUrl) embed.setThumbnail(thumbnailUrl);
  if (imageUrl) embed.setImage(imageUrl);

  await logChannel.send({ embeds: [embed] }).catch(() => {});
}

// Helper logs messages (suppression / modification)
async function sendMessageLog(guild, title, color, fields = [], authorUser = null) {
  const channelId = config.messageLogChannelId || config.logChannelId;
  if (!channelId) return;
  const logChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
  if (!logChannel) return;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .addFields(fields)
    .setTimestamp();

  if (authorUser) {
    embed.setAuthor({ name: authorUser.tag, iconURL: authorUser.displayAvatarURL({ size: 256 }) });
    embed.setFooter({ text: `ID: ${authorUser.id}` });
  }

  await logChannel.send({ embeds: [embed] }).catch(() => {});
}

// Helper logs vocaux
async function sendVoiceLog(guild, member, title, color, fields = []) {
  const channelId = config.voiceLogChannelId || config.logChannelId;
  if (!channelId) return;
  const logChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
  if (!logChannel) return;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: member.user.tag, iconURL: member.user.displayAvatarURL({ size: 256 }) })
    .setTitle(title)
    .setDescription(`Membre : ${member}`)
    .addFields(fields)
    .setFooter({ text: `ID: ${member.id}` })
    .setTimestamp();

  await logChannel.send({ embeds: [embed] }).catch(() => {});
}

// Helper appel API HTTP vers FiveM (Standalone)
async function callFiveMBridge(payload) {
  if (!process.env.FIVEM_API_URL) {
    throw new Error('FIVEM_API_URL non configurée dans .env');
  }

  let response;
  try {
    response = await fetch(process.env.FIVEM_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.FIVEM_API_SECRET || ''
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    const code = err?.cause?.code || err?.code || err?.name || 'NETWORK_ERROR';
    throw new Error(`${err.message} (${code} → ${process.env.FIVEM_API_URL})`);
  }

  const data = await response.json();
  if (!response.ok || !data.ok) {
    throw new Error(data.error || `Erreur HTTP ${response.status}`);
  }
  return data;
}

// Helper appel Gemini avec tentatives automatiques en cas de surcharge (503 / 429)
async function generateAiReplyWithRetry(prompt, systemInstruction, maxRetries = 3) {
  const modelsToTry = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const model = modelsToTry[Math.min(attempt - 1, modelsToTry.length - 1)];
    try {
      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: { systemInstruction }
      });
      if (response.text) return response.text;
    } catch (err) {
      const isTemporary = err?.status === 503 || err?.status === 429 || err?.status === 500;
      if (!isTemporary || attempt === maxRetries) {
        throw err;
      }
      const delayMs = attempt * 1500;
      console.warn(`⚠️ Gemini surchargé (${err.status}), nouvel essai ${attempt}/${maxRetries} dans ${delayMs}ms...`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

function parseDuration(str) {
  if (!str) return null;
  const match = str.trim().match(/^(\d+)\s*(s|m|h|d)$/i);
  if (!match) return null;
  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return value * multipliers[unit];
}

// ==========================================
// 1. COMMANDES SLASH (STAFF DISCORD + STAFF IG)
// ==========================================
const commands = [
  new SlashCommandBuilder()
    .setName('setup-reglement')
    .setDescription('[STAFF] Envoyer l\'embed du règlement et ajouter la réaction'),

  new SlashCommandBuilder()
    .setName('reactionrole-add')
    .setDescription('[STAFF] Lier une réaction à un rôle sur un message (persistant)')
    .addStringOption(opt => opt.setName('message_id').setDescription('ID du message').setRequired(true))
    .addStringOption(opt => opt.setName('emoji').setDescription('Emoji (ex: 🔔 ou <:nom:id>)').setRequired(true))
    .addRoleOption(opt => opt.setName('role').setDescription('Rôle à donner').setRequired(true))
    .addChannelOption(opt => opt.setName('salon').setDescription('Salon du message (par défaut : salon actuel)').setRequired(false)),

  new SlashCommandBuilder()
    .setName('reactionrole-del')
    .setDescription('[STAFF] Supprimer un reaction-role d\'un message')
    .addStringOption(opt => opt.setName('message_id').setDescription('ID du message').setRequired(true))
    .addStringOption(opt => opt.setName('emoji').setDescription('Emoji à retirer').setRequired(true)),

  new SlashCommandBuilder()
    .setName('check-staff')
    .setDescription('[STAFF] Vérifier un candidat staff (ancienneté, rôles, statut)')
    .addUserOption(opt =>
      opt.setName('membre')
        .setDescription('Le membre à auditer')
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('tempban')
    .setDescription('[STAFF] Bannir temporairement un membre')
    .addUserOption(opt => opt.setName('membre').setDescription('Le membre à bannir').setRequired(true))
    .addStringOption(opt => opt.setName('duree').setDescription('Durée (ex: 30m, 12h, 7d)').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du ban temporaire').setRequired(true)),

  new SlashCommandBuilder()
    .setName('unban')
    .setDescription('[STAFF] Débannir un membre du serveur Discord')
    .addStringOption(opt => opt.setName('id_membre').setDescription('L\'ID Discord du membre à débannir').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du débannissement').setRequired(true)),

  new SlashCommandBuilder()
    .setName('kick')
    .setDescription('[STAFF] Expulser un membre du serveur')
    .addUserOption(opt => opt.setName('membre').setDescription('Le joueur à expulser').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison de l\'expulsion').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('[STAFF] Bannir définitivement un membre du serveur')
    .addUserOption(opt => opt.setName('membre').setDescription('Le joueur à bannir').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du bannissement').setRequired(true)),

  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('[STAFF] Supprimer un nombre de messages')
    .addIntegerOption(opt => opt.setName('nombre').setDescription('Entre 1 et 100').setRequired(true)),

  new SlashCommandBuilder()
    .setName('close-bda')
    .setDescription('[STAFF] Fermer le salon vocal BDA actuel'),

  new SlashCommandBuilder()
    .setName('ig-players')
    .setDescription('[STAFF IG] Voir la liste des joueurs connectés sur FiveM'),

  new SlashCommandBuilder()
    .setName('ig-revive')
    .setDescription('[STAFF IG] Réanimer un joueur en jeu')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID serveur du joueur en jeu').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-tp')
    .setDescription('[STAFF IG] Téléporter un joueur sur un autre joueur en jeu')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID du joueur à téléporter').setRequired(true))
    .addIntegerOption(opt => opt.setName('vers_id').setDescription('ID du joueur de destination').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-setgroup')
    .setDescription('[STAFF IG] Changer le groupe ACE d\'un joueur en jeu')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID serveur du joueur').setRequired(true))
    .addStringOption(opt => opt.setName('groupe').setDescription('Nom du groupe ACE (ex: user, mod, admin)').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-kick')
    .setDescription('[STAFF IG] Expulser un joueur du serveur FiveM')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID serveur du joueur').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du kick').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-ban')
    .setDescription('[STAFF IG] Bannir un joueur du serveur FiveM')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID serveur du joueur').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du ban').setRequired(true))
    .addStringOption(opt => opt.setName('duree').setDescription('Durée (ex: 0 pour perm, 7j, 2m)')),

  new SlashCommandBuilder()
    .setName('ig-banoff')
    .setDescription('[STAFF IG] Bannir un joueur hors-ligne par license')
    .addStringOption(opt => opt.setName('license').setDescription('License du joueur (ex: license:xxxx)').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du ban').setRequired(true))
    .addStringOption(opt => opt.setName('duree').setDescription('Durée (ex: 0 pour perm, 7j, 2m)')),

  new SlashCommandBuilder()
    .setName('ig-unban')
    .setDescription('[STAFF IG] Débannir un ban Staff (FL-XXXXX) ou Anti-Cheat (AC-XXXX)')
    .addStringOption(opt => opt.setName('id_ban').setDescription('ID du ban (ex: FL-12345 ou AC-1001)').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-givefastcoin')
    .setDescription('[STAFF IG] Donner des FastCoins à un joueur (ID ou license)')
    .addStringOption(opt => opt.setName('cible').setDescription('ID serveur du joueur (ex: 1) ou license (ex: license:xxxx)').setRequired(true))
    .addIntegerOption(opt => opt.setName('montant').setDescription('Montant de FastCoins à donner').setRequired(true).setMinValue(1)),

  new SlashCommandBuilder()
    .setName('ig-jail')
    .setDescription('[STAFF IG] Mettre un joueur en jail en jeu')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID serveur du joueur').setRequired(true))
    .addIntegerOption(opt => opt.setName('minutes').setDescription('Durée en minutes (1 à 120)').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du jail').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-unjail')
    .setDescription('[STAFF IG] Libérer un joueur du jail en jeu')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID serveur du joueur').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-warn')
    .setDescription('[STAFF IG] Mettre un avertissement (warn) à un joueur en jeu')
    .addIntegerOption(opt => opt.setName('id').setDescription('ID serveur du joueur').setRequired(true))
    .addStringOption(opt => opt.setName('raison').setDescription('Raison du warn').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ig-checkban')
    .setDescription('[STAFF IG] Consulter les infos d\'un ban Staff (FL-XXXXX)')
    .addStringOption(opt => opt.setName('id_ban').setDescription('ID du ban (ex: FL-12345)').setRequired(true)),

  new SlashCommandBuilder()
    .setName('wl-add')
    .setDescription('[STAFF IG] Ajouter un joueur Discord à la Whitelist FiveM')
    .addUserOption(opt => opt.setName('membre').setDescription('Le membre Discord à whitelist').setRequired(true)),

  new SlashCommandBuilder()
    .setName('wl-remove')
    .setDescription('[STAFF IG] Retirer un joueur Discord de la Whitelist FiveM')
    .addUserOption(opt => opt.setName('membre').setDescription('Le membre Discord à retirer').setRequired(true)),

  new SlashCommandBuilder()
    .setName('wl-toggle')
    .setDescription('[STAFF IG] Activer ou désactiver la Whitelist FiveM (session test)')
    .addStringOption(opt =>
      opt.setName('etat')
        .setDescription('Activer (on) ou désactiver (off) la Whitelist')
        .setRequired(true)
        .addChoices(
          { name: 'Activer la Whitelist (ON)', value: 'on' },
          { name: 'Désactiver la Whitelist (OFF)', value: 'off' }
        )
    ),

  new SlashCommandBuilder()
    .setName('wl-list')
    .setDescription('[STAFF IG] Voir le statut et la liste des joueurs Whitelist')
].map(cmd => cmd.toJSON());

async function checkExpiredTempBans() {
  const now = Date.now();
  let changed = false;

  for (const [userId, banInfo] of Object.entries(db.tempBans)) {
    if (now >= banInfo.expiresAt) {
      const guild = client.guilds.cache.get(banInfo.guildId);
      if (guild) {
        await guild.bans.remove(userId, 'Fin du bannissement temporaire').catch(() => {});
        await sendLog(
          guild,
          '⏳ Fin de TempBan',
          `Le bannissement temporaire de <@${userId}> (\`${userId}\`) a expiré.`,
          '#2ECC71',
          [{ name: 'Raison initiale', value: banInfo.reason || 'Non précisée', inline: true }]
        );
      }
      delete db.tempBans[userId];
      changed = true;
    }
  }

  if (changed) saveDB(db);
}

async function updateBotPlayerPresence() {
  if (!client.user) return;
  let count = null;
  let maxClients = 48;

  if (process.env.FIVEM_API_URL) {
    try {
      const origin = new URL(process.env.FIVEM_API_URL).origin;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(`${origin}/dynamic.json`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (typeof data?.clients === 'number') {
          count = data.clients;
        }
        if (data?.sv_maxclients) {
          maxClients = parseInt(data.sv_maxclients, 10) || maxClients;
        }
      }
    } catch {}

    if (count === null) {
      try {
        const res = await callFiveMBridge({ action: 'players', staffName: 'StatusBot' });
        if (Array.isArray(res?.players)) count = res.players.length;
      } catch {}
    }
  }

  if (count === null) {
    client.user.setPresence({
      activities: [{ name: 'FastLife PvP (Hors ligne)', type: ActivityType.Watching }],
      status: 'idle'
    });
    return;
  }

  const label = count <= 1
    ? `${count}/${maxClients} joueur sur FastLife PvP`
    : `${count}/${maxClients} joueurs sur FastLife PvP`;

  client.user.setPresence({
    activities: [{ name: label, type: ActivityType.Watching }],
    status: 'online'
  });
}

client.once('clientReady', async () => {
  console.log(`✅ Bot connecté en tant que ${client.user.tag}`);

  await updateBotPlayerPresence();
  setInterval(updateBotPlayerPresence, 30000);

  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  try {
    await rest.put(
      Routes.applicationGuildCommands(client.user.id, config.guildId),
      { body: commands }
    );
    console.log('✅ Commandes Slash enregistrées.');
  } catch (error) {
    console.error('Erreur enregistrement commandes:', error);
  }

  await checkExpiredTempBans();
  setInterval(checkExpiredTempBans, 60_000);

  // Synchronisation automatique du règlement (création ou mise à jour si modifié dans le code)
  if (config.rulesChannelId && !config.rulesChannelId.startsWith('ID_')) {
    try {
      const rulesChannel =
        client.channels.cache.get(config.rulesChannelId) ||
        await client.channels.fetch(config.rulesChannelId).catch(() => null);

      if (rulesChannel && rulesChannel.isTextBased()) {
        const emoji = config.rulesReactionEmoji || '✅';
        const rulesEmbed = buildRulesEmbed(rulesChannel.guild);
        let existingMessage = null;

        if (config.rulesMessageId && !config.rulesMessageId.startsWith('ID_')) {
          existingMessage = await rulesChannel.messages.fetch(config.rulesMessageId).catch(() => null);
        }

        if (existingMessage) {
          await existingMessage.edit({ embeds: [rulesEmbed] });
          await existingMessage.react(emoji).catch(() => {});
          console.log(`✅ Règlement mis à jour dans #${rulesChannel.name} (ID: ${existingMessage.id})`);
        } else {
          const sentMessage = await rulesChannel.send({ embeds: [rulesEmbed] });
          await sentMessage.react(emoji).catch(() => {});

          config.rulesMessageId = sentMessage.id;
          fs.writeFileSync(path.join(__dirname, 'config.json'), JSON.stringify(config, null, 2));
          console.log(`✅ Règlement envoyé dans #${rulesChannel.name} (ID: ${sentMessage.id})`);
        }
      }
    } catch (err) {
      console.error('❌ Erreur synchronisation du règlement:', err);
    }
  }
});

// ==========================================
// 2. RÔLE PAR RÉACTION — SALON DE RÈGLEMENT
// ==========================================
function matchesRulesReaction(reaction) {
  if (!config.rulesChannelId || !config.rulesMessageId || !config.rulesRoleId) return false;
  if (reaction.message.channelId !== config.rulesChannelId) return false;
  if (reaction.message.id !== config.rulesMessageId) return false;

  const expectedEmoji = config.rulesReactionEmoji || '✅';
  const emojiIdentifier = reaction.emoji.id || reaction.emoji.name;
  return emojiIdentifier === expectedEmoji || reaction.emoji.name === expectedEmoji;
}

function normalizeEmojiKey(raw) {
  const s = String(raw || '').trim();
  const custom = s.match(/^<a?:[^:]+:(\d+)>$/);
  return custom ? custom[1] : s;
}

function getCustomReactionRoleId(reaction) {
  const msgId = reaction.message.id;
  const msgMap = (db.reactionRoles && db.reactionRoles[msgId]) || (config.reactionRoles && config.reactionRoles[msgId]);
  if (!msgMap) return null;
  const key = reaction.emoji.id || reaction.emoji.name;
  return msgMap[key] || msgMap[reaction.emoji.name] || null;
}

client.on('messageReactionAdd', async (reaction, user) => {
  if (user.bot) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();

    const guild = reaction.message.guild;
    if (!guild || guild.id !== config.guildId) return;

    const isRules = matchesRulesReaction(reaction);
    const customRoleId = getCustomReactionRoleId(reaction);
    if (!isRules && !customRoleId) return;

    const member = await guild.members.fetch(user.id).catch(() => null);
    if (!member) return;

    if (isRules && config.rulesRoleId) {
      await member.roles.add(config.rulesRoleId, 'Validation du règlement par réaction');
    }
    if (customRoleId) {
      await member.roles.add(customRoleId, 'Reaction-Role automatique');
    }
  } catch (error) {
    console.error('❌ Erreur ajout rôle réaction:', error);
  }
});

client.on('messageReactionRemove', async (reaction, user) => {
  if (user.bot) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();

    const guild = reaction.message.guild;
    if (!guild || guild.id !== config.guildId) return;

    const isRules = matchesRulesReaction(reaction);
    const customRoleId = getCustomReactionRoleId(reaction);
    if (!isRules && !customRoleId) return;

    const member = await guild.members.fetch(user.id).catch(() => null);
    if (!member) return;

    if (isRules && config.rulesRoleId) {
      await member.roles.remove(config.rulesRoleId, 'Retrait de la réaction du règlement');
    }
    if (customRoleId) {
      await member.roles.remove(customRoleId, 'Retrait Reaction-Role automatique');
    }
  } catch (error) {
    console.error('❌ Erreur retrait rôle réaction:', error);
  }
});

// ==========================================
// 3. LOGS MESSAGES (SUPPRESSION & MODIFICATION)
// ==========================================
client.on('messageDelete', async (message) => {
  if (!message.guild || message.guild.id !== config.guildId) return;
  if (message.author?.bot) return;

  const targetLogChannelId = config.messageLogChannelId || config.logChannelId;
  if (message.channel.id === targetLogChannelId) return;

  const attachmentsList = message.attachments.size
    ? message.attachments.map(a => `[${a.name}](${a.url})`).join(', ')
    : null;

  const fields = [
    { name: 'Salon', value: `${message.channel} (\`${message.channel.id}\`)`, inline: true },
    { name: 'Auteur', value: message.author ? `${message.author}` : '*Auteur inconnu*', inline: true },
    { name: 'Message supprimé', value: truncateText(message.content), inline: false }
  ];

  if (attachmentsList) {
    fields.push({ name: 'Pièces jointes', value: truncateText(attachmentsList), inline: false });
  }

  await sendMessageLog(message.guild, '🗑️ Message Supprimé', '#E74C3C', fields, message.author);
});

client.on('messageDeleteBulk', async (messages) => {
  const first = messages.first();
  if (!first || !first.guild || first.guild.id !== config.guildId) return;

  await sendMessageLog(
    first.guild,
    '🧹 Suppression en Masse de Messages',
    '#E67E22',
    [
      { name: 'Salon', value: `${first.channel} (\`${first.channel.id}\`)`, inline: true },
      { name: 'Nombre de messages', value: `${messages.size}`, inline: true }
    ]
  );
});

client.on('messageUpdate', async (oldMessage, newMessage) => {
  if (!newMessage.guild || newMessage.guild.id !== config.guildId) return;
  if (newMessage.author?.bot) return;

  const targetLogChannelId = config.messageLogChannelId || config.logChannelId;
  if (newMessage.channel.id === targetLogChannelId) return;

  if (oldMessage.content === newMessage.content) return;

  await sendMessageLog(
    newMessage.guild,
    '✏️ Message Modifié',
    '#F1C40F',
    [
      { name: 'Salon', value: `${newMessage.channel} (\`${newMessage.channel.id}\`)`, inline: true },
      { name: 'Lien du message', value: `[Aller au message](${newMessage.url})`, inline: true },
      { name: 'Avant', value: truncateText(oldMessage.content), inline: false },
      { name: 'Après', value: truncateText(newMessage.content), inline: false }
    ],
    newMessage.author
  );
});

// ==========================================
// 4. LOGS CHANGEMENTS DE PROFIL (NOM, PHOTO, BANNIÈRE, STATUT)
// ==========================================
client.on('userUpdate', async (oldUser, newUser) => {
  if (newUser.bot) return;
  const guild = client.guilds.cache.get(config.guildId);
  if (!guild) return;

  const isMember = guild.members.cache.has(newUser.id) || await guild.members.fetch(newUser.id).catch(() => null);
  if (!isMember) return;

  const changes = [];
  let newAvatarUrl = null;
  let newBannerUrl = null;

  if (oldUser.username !== newUser.username) {
    changes.push({ name: 'Nom d\'utilisateur (@)', value: `\`${oldUser.username}\` ➔ \`${newUser.username}\``, inline: false });
  }

  if (oldUser.globalName !== newUser.globalName) {
    changes.push({
      name: 'Nom d\'affichage global',
      value: `\`${oldUser.globalName || 'Aucun'}\` ➔ \`${newUser.globalName || 'Aucun'}\``,
      inline: false
    });
  }

  if (oldUser.avatar !== newUser.avatar) {
    const oldUrl = oldUser.displayAvatarURL({ size: 512 });
    newAvatarUrl = newUser.displayAvatarURL({ size: 512 });
    changes.push({
      name: 'Photo de profil (Avatar global)',
      value: `[Ancien avatar](${oldUrl}) ➔ [Nouvel avatar](${newAvatarUrl})`,
      inline: false
    });
  }

  if (oldUser.banner !== newUser.banner) {
    const fetchedNew = await newUser.fetch(true).catch(() => newUser);
    newBannerUrl = fetchedNew.bannerURL({ size: 1024 });
    changes.push({
      name: 'Bannière de profil',
      value: newBannerUrl ? `[Nouvelle bannière](${newBannerUrl})` : 'Bannière supprimée',
      inline: false
    });
  }

  if (changes.length > 0) {
    await sendProfileLog(
      guild,
      newUser,
      '🪪 Modification de Profil Discord',
      changes,
      newAvatarUrl,
      newBannerUrl
    );
  }
});

client.on('guildMemberUpdate', async (oldMember, newMember) => {
  if (newMember.user.bot || newMember.guild.id !== config.guildId) return;

  const changes = [];
  let newServerAvatar = null;

  if (oldMember.nickname !== newMember.nickname) {
    changes.push({
      name: 'Surnom serveur (Nickname)',
      value: `\`${oldMember.nickname || 'Aucun'}\` ➔ \`${newMember.nickname || 'Aucun'}\``,
      inline: false
    });
  }

  if (oldMember.avatar !== newMember.avatar) {
    newServerAvatar = newMember.displayAvatarURL({ size: 512 });
    changes.push({
      name: 'Avatar spécifique au serveur',
      value: newMember.avatar ? `[Nouvel avatar serveur](${newServerAvatar})` : 'Avatar serveur retiré',
      inline: false
    });
  }

  if (changes.length > 0) {
    await sendProfileLog(
      newMember.guild,
      newMember.user,
      '🏷️ Modification Profil Serveur',
      changes,
      newServerAvatar
    );
  }
});

client.on('presenceUpdate', async (oldPresence, newPresence) => {
  if (!newPresence || !newPresence.user || newPresence.user.bot) return;
  if (newPresence.guild?.id !== config.guildId) return;

  const getCustomStatus = (presence) => {
    const custom = presence?.activities?.find(a => a.type === ActivityType.Custom);
    if (!custom) return null;
    return [custom.emoji?.name, custom.state].filter(Boolean).join(' ').trim() || null;
  };

  const oldStatus = getCustomStatus(oldPresence);
  const newStatus = getCustomStatus(newPresence);

  if (oldStatus !== newStatus) {
    await sendProfileLog(
      newPresence.guild,
      newPresence.user,
      '💬 Modification du Statut Personnalisé',
      [
        {
          name: 'Statut personnalisé',
          value: `\`${oldStatus || 'Aucun'}\` ➔ \`${newStatus || 'Aucun'}\``,
          inline: false
        }
      ]
    );
  }
});

// ==========================================
// 4B. ANTI-BOT & ANTI-SPAM MULTI-SALONS
// ==========================================
const crossChannelTracker = new Map(); // userId -> [{ channelId, messageId, createdAt, content }]
const antiSpamCooldown = new Map();    // userId -> timestamp

client.on('guildMemberAdd', async (member) => {
  try {
    if (!member.user?.bot) return;
    if (member.id === client.user?.id) return;
    const allowedBots = Array.isArray(config.allowedBotIds) ? config.allowedBotIds : [];
    if (allowedBots.includes(member.id)) return;

    let inviterText = 'Inconnu';
    try {
      const logs = await member.guild.fetchAuditLogs({ type: AuditLogEvent.BotAdd, limit: 3 });
      const entry = logs.entries.find(e => e.target?.id === member.id && (Date.now() - e.createdTimestamp) < 15000);
      if (entry?.executor) {
        inviterText = `${entry.executor.tag} (<@${entry.executor.id}>)`;
      }
    } catch {}

    await member.kick('Anti-Bot FastLife : aucun bot non autorisé ne peut rejoindre le serveur.').catch(() => {});

    await sendLog(
      member.guild,
      '🤖 Bot non autorisé expulsé',
      `Le bot **${member.user.tag}** (\`${member.id}\`) a été automatiquement expulsé à son arrivée.`,
      '#EF4444',
      [
        { name: 'Bot', value: `${member.user.tag} (\`${member.id}\`)`, inline: true },
        { name: 'Ajouté par', value: inviterText, inline: true }
      ]
    );
  } catch (err) {
    console.error('Erreur Anti-Bot guildMemberAdd:', err);
  }
});

async function checkCrossChannelSpam(message) {
  if (!message.guild || message.author.bot) return false;
  const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
  if (!member) return false;

  // Ignorer le propriétaire, les admins et les rôles staff autorisés
  if (
    member.id === message.guild.ownerId ||
    member.permissions.has(PermissionsBitField.Flags.Administrator) ||
    member.permissions.has(PermissionsBitField.Flags.ManageMessages)
  ) {
    return false;
  }

  const now = Date.now();
  const windowMs = 10000; // Fenêtre de 10 secondes
  const userId = message.author.id;

  const list = (crossChannelTracker.get(userId) || []).filter(item => (now - item.createdAt) <= windowMs);
  list.push({
    channelId: message.channel.id,
    messageId: message.id,
    createdAt: now,
    content: (message.content || '').trim().toLowerCase()
  });
  crossChannelTracker.set(userId, list);

  const distinctChannels = new Set(list.map(i => i.channelId));
  const hasIdenticalCrossChannel = list.length >= 2 && distinctChannels.size >= 2 && list[0].content.length >= 6 &&
    list.filter(i => i.content === list[list.length - 1].content).length >= 2 &&
    new Set(list.filter(i => i.content === list[list.length - 1].content).map(i => i.channelId)).size >= 2;

  const isMultiChannelFlood = distinctChannels.size >= 3;

  if (!isMultiChannelFlood && !hasIdenticalCrossChannel) {
    return false;
  }

  // Supprimer tous les messages récents de cet utilisateur dans les salons touchés
  crossChannelTracker.delete(userId);
  for (const item of list) {
    const ch = message.guild.channels.cache.get(item.channelId);
    if (ch && ch.isTextBased()) {
      ch.messages.delete(item.messageId).catch(() => {});
    }
  }
  await message.delete().catch(() => {});

  // Timeout 10 minutes pour stopper net le spam dans tous les salons
  if (member.moderatable) {
    await member.timeout(10 * 60 * 1000, 'Anti-Spam Multi-Salons automatique').catch(() => {});
  }

  const lastLog = antiSpamCooldown.get(userId) || 0;
  if ((now - lastLog) > 15000) {
    antiSpamCooldown.set(userId, now);
    const channelMentions = Array.from(distinctChannels).slice(0, 6).map(id => `<#${id}>`).join(', ');
    await sendLog(
      message.guild,
      '🚨 Anti-Spam Multi-Salons',
      `**${message.author.tag}** (<@${userId}>) a envoyé des messages simultanés dans **${distinctChannels.size} salons**.`,
      '#F59E0B',
      [
        { name: 'Salons touchés', value: channelMentions || 'N/A', inline: false },
        { name: 'Extrait', value: (message.content || '*Pièce jointe / Embed*').slice(0, 300), inline: false },
        { name: 'Sanction', value: 'Messages supprimés + Timeout 10 min', inline: true }
      ]
    );
  }

  return true;
}

// ==========================================
// 5. IA DANS UN SALON SPÉCIFIQUE (FIL PUBLIC OUVERT À TOUS)
// ==========================================
client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  if (await checkCrossChannelSpam(message)) return;

  const systemInstruction = `Tu es l'assistant officiel d'un serveur FiveM. Réponds de manière claire, polie et concise en français aux questions des joueurs en te basant UNIQUEMENT sur ces informations du serveur : ${config.serverContext}. Si la réponse n'est pas dans ces informations, invite le joueur à rejoindre le salon vocal "Besoin d'aide" pour parler à un membre du staff.`;

  if (message.channel.id === config.aiChannelId) {
    try {
      const threadName = `Question de ${message.member?.displayName || message.author.username}`.slice(0, 95);
      const thread = await message.channel.threads.create({
        name: threadName,
        type: ChannelType.PublicThread,
        startMessage: message,
        autoArchiveDuration: 1440
      });

      await thread.sendTyping();

      const replyText = await generateAiReplyWithRetry(message.content, systemInstruction);
      await thread.send(replyText || '❌ Aucune réponse générée.');
    } catch (error) {
      console.error('Erreur IA Fil:', error);
      await message.reply('❌ Le service IA est momentanément surchargé. Réessaie dans quelques instants ou rejoins le vocal "Besoin d\'aide".');
    }
    return;
  }

  // Suite de conversation dans un fil public créé depuis le salon IA
  if (message.channel.isThread() && message.channel.parentId === config.aiChannelId) {
    try {
      await message.channel.sendTyping();

      const recent = await message.channel.messages.fetch({ limit: 12 }).catch(() => null);
      const historyText = recent
        ? Array.from(recent.values())
            .reverse()
            .filter(m => m.content && m.content.trim().length > 0)
            .map(m => `${m.author.bot ? 'Assistant IA' : m.author.username}: ${m.content}`)
            .join('\n')
        : `Joueur: ${message.content}`;

      const promptWithHistory = `Historique de la discussion dans ce fil :\n${historyText}\n\nRéponds directement au dernier message du joueur en français, de manière concise et utile.`;
      const replyText = await generateAiReplyWithRetry(promptWithHistory, systemInstruction);
      await message.channel.send(replyText || '❌ Aucune réponse générée.');
    } catch (error) {
      console.error('Erreur IA Suite Fil:', error);
      await message.reply('❌ Le service IA est momentanément surchargé. Réessaie dans quelques instants ou rejoins le vocal "Besoin d\'aide".');
    }
  }
});

// ==========================================
// 6. GESTION VOCAL "BESOIN D'AIDE" (BDA) + LOGS VOCAUX
// ==========================================
client.on('voiceStateUpdate', async (oldState, newState) => {
  const guild = newState.guild;
  const member = newState.member || oldState.member;

  if (member && !member.user.bot && guild.id === config.guildId) {
    if (!oldState.channelId && newState.channelId) {
      await sendVoiceLog(
        guild,
        member,
        '🎙️ Connexion Vocale',
        '#2ECC71',
        [{ name: 'Salon rejoint', value: `${newState.channel} (\`${newState.channelId}\`)`, inline: true }]
      );
    } else if (oldState.channelId && !newState.channelId) {
      await sendVoiceLog(
        guild,
        member,
        '🔇 Déconnexion Vocale',
        '#E74C3C',
        [{ name: 'Salon quitté', value: `${oldState.channel} (\`${oldState.channelId}\`)`, inline: true }]
      );
    } else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
      await sendVoiceLog(
        guild,
        member,
        '🔀 Changement de Salon Vocal',
        '#3498DB',
        [
          { name: 'Ancien salon', value: `${oldState.channel} (\`${oldState.channelId}\`)`, inline: true },
          { name: 'Nouveau salon', value: `${newState.channel} (\`${newState.channelId}\`)`, inline: true }
        ]
      );
    }
  }

  // Création du salon BDA quand un joueur rejoint le déclencheur
  if (newState.channelId === config.bdaTriggerChannelId && oldState.channelId !== config.bdaTriggerChannelId) {
    if (!member || member.user.bot) return;

    try {
      const estimatedWait = calculateWaitTime(guild);
      const bdaStaffRoleIds = getBdaStaffRoleIds();

      const staffOverwrites = bdaStaffRoleIds.map(roleId => ({
        id: roleId,
        allow: [
          PermissionsBitField.Flags.ViewChannel,
          PermissionsBitField.Flags.Connect,
          PermissionsBitField.Flags.Speak,
          PermissionsBitField.Flags.SendMessages,
          PermissionsBitField.Flags.ReadMessageHistory,
          PermissionsBitField.Flags.MoveMembers
        ]
      }));

      const bdaChannel = await guild.channels.create({
        name: `bda de ${member.displayName}`,
        type: ChannelType.GuildVoice,
        parent: config.bdaCategoryId,
        permissionOverwrites: [
          {
            id: guild.roles.everyone.id,
            deny: [
              PermissionsBitField.Flags.ViewChannel,
              PermissionsBitField.Flags.Connect,
              PermissionsBitField.Flags.SendMessages
            ]
          },
          {
            id: member.id,
            allow: [
              PermissionsBitField.Flags.ViewChannel,
              PermissionsBitField.Flags.Connect,
              PermissionsBitField.Flags.Speak,
              PermissionsBitField.Flags.SendMessages,
              PermissionsBitField.Flags.ReadMessageHistory
            ]
          },
          {
            id: client.user.id,
            allow: [
              PermissionsBitField.Flags.ViewChannel,
              PermissionsBitField.Flags.Connect,
              PermissionsBitField.Flags.Speak,
              PermissionsBitField.Flags.SendMessages
            ]
          },
          ...staffOverwrites
        ]
      });

      activeBdaChannels.set(bdaChannel.id, member.id);
      await member.voice.setChannel(bdaChannel);

      const embed = new EmbedBuilder()
        .setColor('#2B2D31')
        .setTitle('🎧 Support Staff - Besoin d\'aide')
        .setDescription(
          `Bonjour ${member}, ta demande d'aide a bien été prise en compte.\n\n` +
          `⏳ **Temps d'attente estimé :** \`${estimatedWait}\`\n` +
          `🛡️ **Accès :** Uniquement toi et l'équipe Staff.\n\n` +
          `*Merci de préparer ton ID en jeu et d'expliquer brièvement ton problème ici en attendant qu'un membre du staff te rejoigne.*`
        )
        .setTimestamp();

      await bdaChannel.send({
        content: `${member}`,
        embeds: [embed]
      });

      await sendLog(
        guild,
        '🎧 Ouverture Salon BDA',
        `Salon **${bdaChannel.name}** créé pour ${member} (\`${member.id}\`).`,
        '#3498DB',
        [{ name: 'Temps estimé', value: estimatedWait, inline: true }]
      );

      enqueueVoiceAnnouncement(
        bdaChannel,
        `Bonjour ${member.displayName}. Bienvenue dans ton salon besoin d'aide. Le temps d'attente estimé est de ${estimatedWait}. Un membre du staff va bientôt te prendre en charge.`
      );
    } catch (error) {
      console.error('Erreur création BDA:', error);
    }
  }

  // Si le joueur quitte le salon BDA : on coupe l'IA immédiatement + on supprime le salon
  if (oldState.channelId && activeBdaChannels.has(oldState.channelId)) {
    const channel = oldState.channel;
    if (channel) {
      const humanMembers = channel.members.filter(m => !m.user.bot);
      if (humanMembers.size === 0) {
        activeBdaChannels.delete(channel.id);

        for (let i = ttsQueue.length - 1; i >= 0; i--) {
          if (ttsQueue[i].channel.id === channel.id) {
            ttsQueue.splice(i, 1);
          }
        }

        if (currentTtsSession && currentTtsSession.channelId === channel.id) {
          currentTtsSession.stop();
        } else {
          const existingConn = getVoiceConnection(channel.guild.id);
          if (existingConn && existingConn.joinConfig.channelId === channel.id) {
            existingConn.destroy();
          }
        }

        await channel.delete('Salon BDA vide').catch(() => {});
      }
    }
  }
});

function calculateWaitTime(guild) {
  const queueCount = activeBdaChannels.size;
  const bdaStaffRoleIds = getBdaStaffRoleIds();
  const onlineStaffIds = new Set();

  for (const roleId of bdaStaffRoleIds) {
    const role = guild.roles.cache.get(roleId);
    if (!role) continue;
    for (const [memberId, member] of role.members) {
      if (!member.user.bot && member.presence && member.presence.status !== 'offline') {
        onlineStaffIds.add(memberId);
      }
    }
  }

  const onlineStaff = onlineStaffIds.size;
  if (onlineStaff === 0) return '15 à 30 minutes (peu de staff en ligne)';
  const minutes = Math.max(2, Math.round(((queueCount + 1) * 4) / onlineStaff));
  return `${minutes} minutes`;
}

// File d'attente : le bot finit son annonce dans le 1er BDA avant d'aller dans le 2e BDA
function enqueueVoiceAnnouncement(channel, text) {
  ttsQueue.push({ channel, text });
  processTtsQueue();
}

async function processTtsQueue() {
  if (isSpeakingTts || ttsQueue.length === 0) return;
  isSpeakingTts = true;

  try {
    while (ttsQueue.length > 0) {
      const { channel, text } = ttsQueue.shift();

      const freshChannel = await channel.guild.channels.fetch(channel.id).catch(() => null);
      if (!freshChannel) continue;

      const humanMembers = freshChannel.members.filter(m => !m.user.bot);
      if (humanMembers.size === 0) continue;

      await speakInVoiceChannel(freshChannel, text);
    }
  } finally {
    isSpeakingTts = false;
  }
}

function speakInVoiceChannel(channel, text) {
  return new Promise(async (resolve) => {
    let connection = null;
    let player = null;
    let finished = false;
    const tempFilePath = path.join(__dirname, `tts-${channel.id}-${Date.now()}.mp3`);

    const cleanupFile = async () => {
      await fs.promises.unlink(tempFilePath).catch(() => {});
    };

    const finish = async () => {
      if (finished) return;
      finished = true;
      clearTimeout(safetyTimer);
      if (currentTtsSession && currentTtsSession.channelId === channel.id) {
        currentTtsSession = null;
      }
      try {
        if (player) player.stop(true);
      } catch {}
      try {
        if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
          connection.destroy();
        }
      } catch {}
      await cleanupFile();
      resolve();
    };

    currentTtsSession = {
      channelId: channel.id,
      stop: finish
    };

    const safetyTimer = setTimeout(() => {
      finish();
    }, 20_000);

    try {
      const url = googleTTS.getAudioUrl(text, {
        lang: 'fr',
        slow: false,
        host: 'https://translate.google.com',
      });

      const res = await fetch(url);
      if (!res.ok) throw new Error(`Échec téléchargement Google TTS (${res.status})`);
      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.length < 200) throw new Error('Fichier audio Google TTS vide');
      await fs.promises.writeFile(tempFilePath, buffer);

      connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild.id,
        adapterCreator: channel.guild.voiceAdapterCreator,
      });

      connection.on(VoiceConnectionStatus.Destroyed, finish);

      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          if (!finished) await finish();
        }
      });

      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

      if (finished) return;

      player = createAudioPlayer();
      const resource = createAudioResource(tempFilePath);

      connection.subscribe(player);
      player.play(resource);

      player.on(AudioPlayerStatus.Idle, finish);

      player.on('error', (err) => {
        console.error('Erreur lecteur audio:', err);
        finish();
      });
    } catch (error) {
      console.error('Erreur TTS Vocal:', error);
      finish();
    }
  });
}

// ==========================================
// 7. VÉRIF STAFF & COMMANDES (DISCORD + FIVEM)
// ==========================================
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const canUseDiscordCommands = getDiscordCommandRoleIds().some(roleId => interaction.member.roles.cache.has(roleId));
  const canUseIgCommands = getIgCommandRoleIds().some(roleId => interaction.member.roles.cache.has(roleId));

  const logChannel = interaction.guild.channels.cache.get(config.logChannelId);

  // ==========================================
  // A. COMMANDES STAFF IN-GAME (RÔLES IG SPÉCIFIQUES)
  // ==========================================
  if (interaction.commandName.startsWith('ig-') || interaction.commandName.startsWith('wl-')) {
    if (!canUseIgCommands) {
      return interaction.reply({
        content: '❌ Tu n\'as pas le rôle requis pour exécuter des commandes en jeu.',
        ephemeral: true
      });
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      if (interaction.commandName === 'ig-players') {
        const result = await callFiveMBridge({ action: 'players', staffName: interaction.user.tag });
        const formatted = result.players.length
          ? result.players.map(p => `• **[${p.id}]** ${p.name} (\`${p.ping}ms\`)`).join('\n').slice(0, 3900)
          : '*Aucun joueur connecté actuellement.*';

        const embed = new EmbedBuilder()
          .setColor('#2ECC71')
          .setTitle(`🎮 Joueurs en ligne (${result.count})`)
          .setDescription(formatted)
          .setTimestamp();

        return interaction.editReply({ embeds: [embed] });
      }

      if (interaction.commandName === 'ig-revive') {
        const id = interaction.options.getInteger('id');
        const result = await callFiveMBridge({ action: 'revive', targetId: id, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '💉 [IG-REVIVE]',
          `${interaction.user} (\`${interaction.user.id}\`) a réanimé un joueur en jeu.`,
          '#2ECC71',
          [{ name: 'ID Serveur', value: `\`${id}\``, inline: true }]
        );
        return;
      }

      if (interaction.commandName === 'ig-tp') {
        const id = interaction.options.getInteger('id');
        const destPlayerId = interaction.options.getInteger('vers_id');
        const result = await callFiveMBridge({ action: 'tp', targetId: id, destPlayerId, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '🌀 [IG-TP]',
          `${interaction.user} (\`${interaction.user.id}\`) a effectué une téléportation en jeu.`,
          '#3498DB',
          [
            { name: 'Joueur déplacé', value: `ID \`${id}\``, inline: true },
            { name: 'Destination', value: `ID \`${destPlayerId}\``, inline: true }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-setgroup') {
        const id = interaction.options.getInteger('id');
        const group = interaction.options.getString('groupe');
        const result = await callFiveMBridge({ action: 'setgroup', targetId: id, group, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '🛡️ [IG-SETGROUP]',
          `${interaction.user} (\`${interaction.user.id}\`) a modifié le groupe ACE d'un joueur en jeu.`,
          '#9B59B6',
          [
            { name: 'ID Serveur', value: `\`${id}\``, inline: true },
            { name: 'Nouveau groupe', value: `\`${group}\``, inline: true }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-kick') {
        const id = interaction.options.getInteger('id');
        const reason = interaction.options.getString('raison') || 'Expulsé via Discord Staff';
        const result = await callFiveMBridge({ action: 'kick', targetId: id, reason, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '👢 [IG-KICK]',
          `${interaction.user} (\`${interaction.user.id}\`) a expulsé un joueur du serveur FiveM.`,
          '#E67E22',
          [
            { name: 'ID Serveur', value: `\`${id}\``, inline: true },
            { name: 'Raison', value: reason, inline: false }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-ban') {
        const id = interaction.options.getInteger('id');
        const reason = interaction.options.getString('raison');
        const duration = interaction.options.getString('duree') || '0';
        const result = await callFiveMBridge({ action: 'ban', targetId: id, reason, duration, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '🔨 [IG-BAN]',
          `${interaction.user} (\`${interaction.user.id}\`) a banni un joueur du serveur FiveM.`,
          '#E74C3C',
          [
            { name: 'ID Serveur', value: `\`${id}\``, inline: true },
            { name: 'Durée', value: duration === '0' ? 'Permanent' : duration, inline: true },
            { name: 'ID Ban', value: `\`${result.banId || 'N/A'}\``, inline: true },
            { name: 'Raison', value: reason, inline: false }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-banoff') {
        const license = interaction.options.getString('license').trim();
        const reason = interaction.options.getString('raison');
        const duration = interaction.options.getString('duree') || '0';
        const result = await callFiveMBridge({ action: 'banoff', license, reason, duration, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '🔨 [IG-BANOFF]',
          `${interaction.user} (\`${interaction.user.id}\`) a appliqué un ban hors-ligne.`,
          '#C0392B',
          [
            { name: 'License', value: `\`${license}\``, inline: true },
            { name: 'Durée', value: duration === '0' ? 'Permanent' : duration, inline: true },
            { name: 'ID Ban', value: `\`${result.banId || 'N/A'}\``, inline: true },
            { name: 'Raison', value: reason, inline: false }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-unban') {
        const banId = interaction.options.getString('id_ban').trim();
        const result = await callFiveMBridge({ action: 'unban', banId, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '🔓 [IG-UNBAN]',
          `${interaction.user} (\`${interaction.user.id}\`) a levé un bannissement FiveM.`,
          '#2ECC71',
          [{ name: 'ID Ban', value: `\`${banId.toUpperCase()}\``, inline: true }]
        );
        return;
      }

      if (interaction.commandName === 'ig-givefastcoin') {
        const target = interaction.options.getString('cible').trim();
        const amount = interaction.options.getInteger('montant');
        const result = await callFiveMBridge({ action: 'givefastcoin', target, amount, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '🪙 [IG-GIVEFASTCOIN]',
          `${interaction.user} (\`${interaction.user.id}\`) a attribué des FastCoins.`,
          '#F1C40F',
          [
            { name: 'Cible', value: `\`${target}\``, inline: true },
            { name: 'Montant', value: `\`+${amount} FC\``, inline: true }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-jail') {
        const id = interaction.options.getInteger('id');
        const minutes = interaction.options.getInteger('minutes');
        const reason = interaction.options.getString('raison');
        const result = await callFiveMBridge({ action: 'jail', targetId: id, minutes, reason, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '⛓️ [IG-JAIL]',
          `${interaction.user} (\`${interaction.user.id}\`) a mis un joueur en jail.`,
          '#E67E22',
          [
            { name: 'ID Serveur', value: `\`${id}\``, inline: true },
            { name: 'Durée', value: `${minutes} min`, inline: true },
            { name: 'Raison', value: reason, inline: false }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-unjail') {
        const id = interaction.options.getInteger('id');
        const result = await callFiveMBridge({ action: 'unjail', targetId: id, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '🔓 [IG-UNJAIL]',
          `${interaction.user} (\`${interaction.user.id}\`) a libéré un joueur du jail.`,
          '#2ECC71',
          [{ name: 'ID Serveur', value: `\`${id}\``, inline: true }]
        );
        return;
      }

      if (interaction.commandName === 'ig-warn') {
        const id = interaction.options.getInteger('id');
        const reason = interaction.options.getString('raison');
        const result = await callFiveMBridge({ action: 'warn', targetId: id, reason, staffName: interaction.user.tag });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '⚠️ [IG-WARN]',
          `${interaction.user} (\`${interaction.user.id}\`) a averti un joueur en jeu.`,
          '#F1C40F',
          [
            { name: 'ID Serveur', value: `\`${id}\``, inline: true },
            { name: 'Raison', value: reason, inline: false }
          ]
        );
        return;
      }

      if (interaction.commandName === 'ig-checkban') {
        const banId = interaction.options.getString('id_ban').trim();
        const result = await callFiveMBridge({ action: 'checkban', banId, staffName: interaction.user.tag });
        const b = result.ban;
        const embed = new EmbedBuilder()
          .setColor(b.active ? '#E74C3C' : '#95A5A6')
          .setTitle(`🔍 Ban ${b.id} — ${b.active ? '🟢 ACTIF' : '⚫ EXPIRÉ'}`)
          .addFields(
            { name: 'Joueur', value: b.name, inline: true },
            { name: 'Banni par', value: `${b.admin} (${b.created})`, inline: true },
            { name: 'Expiration', value: b.expire, inline: true },
            { name: 'Empreinte', value: `${b.idsCount} id(s) • ${b.tokensCount} token(s) HWID`, inline: true },
            { name: 'Raison', value: b.reason, inline: false }
          )
          .setTimestamp();
        return interaction.editReply({ embeds: [embed] });
      }

      if (interaction.commandName === 'wl-add') {
        const targetUser = interaction.options.getUser('membre');
        const result = await callFiveMBridge({
          action: 'wl_add',
          discordId: targetUser.id,
          targetName: targetUser.tag,
          staffName: interaction.user.tag
        });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '✅ [WL-ADD]',
          `${interaction.user} a ajouté ${targetUser} (\`${targetUser.id}\`) à la Whitelist FiveM.`,
          '#2ECC71'
        );
        return;
      }

      if (interaction.commandName === 'wl-remove') {
        const targetUser = interaction.options.getUser('membre');
        const result = await callFiveMBridge({
          action: 'wl_remove',
          discordId: targetUser.id,
          staffName: interaction.user.tag
        });
        await interaction.editReply(`✅ ${result.message}`);
        await sendIgLog(
          interaction.guild,
          '❌ [WL-REMOVE]',
          `${interaction.user} a retiré ${targetUser} (\`${targetUser.id}\`) de la Whitelist FiveM.`,
          '#E67E22'
        );
        return;
      }

      if (interaction.commandName === 'wl-toggle') {
        const etat = interaction.options.getString('etat');
        const enabled = etat === 'on';
        const result = await callFiveMBridge({
          action: 'wl_toggle',
          enabled,
          staffName: interaction.user.tag
        });
        await interaction.editReply(result.message);
        await sendIgLog(
          interaction.guild,
          enabled ? '🔒 [WL-ON]' : '🔓 [WL-OFF]',
          `${interaction.user} a **${enabled ? 'activé' : 'désactivé'}** la Whitelist FiveM.`,
          enabled ? '#E74C3C' : '#2ECC71'
        );
        return;
      }

      if (interaction.commandName === 'wl-list') {
        const result = await callFiveMBridge({ action: 'wl_list', staffName: interaction.user.tag });
        const listText = result.users.length
          ? result.users.map(u => `• <@${u.discordId}> (**${u.name}**) — par *${u.addedBy}*`).join('\n').slice(0, 3900)
          : '*Aucun joueur dans la Whitelist pour le moment.*';

        const embed = new EmbedBuilder()
          .setColor(result.enabled ? '#2ECC71' : '#95A5A6')
          .setTitle(`📋 Whitelist FiveM — ${result.enabled ? '🔒 ACTIVÉE' : '🔓 DÉSACTIVÉE'} (${result.count})`)
          .setDescription(listText)
          .setTimestamp();
        return interaction.editReply({ embeds: [embed] });
      }
    } catch (error) {
      return interaction.editReply(`❌ Échec de la commande FiveM : **${error.message}**`);
    }
  }

  // ==========================================
  // B. COMMANDES STAFF DISCORD (RÔLES COMMANDES DISCORD)
  // ==========================================
  if (!canUseDiscordCommands) {
    return interaction.reply({ content: '❌ Tu n\'as pas le rôle requis pour utiliser cette commande.', ephemeral: true });
  }

  if (interaction.commandName === 'setup-reglement') {
    const rulesChannel = interaction.guild.channels.cache.get(config.rulesChannelId)
      || await interaction.guild.channels.fetch(config.rulesChannelId).catch(() => null);

    if (!rulesChannel) {
      return interaction.reply({
        content: '❌ Le salon `rulesChannelId` est introuvable dans `config.json`.',
        ephemeral: true
      });
    }

    const emoji = config.rulesReactionEmoji || '✅';
    const rulesEmbed = buildRulesEmbed(interaction.guild);

    const sentMessage = await rulesChannel.send({ embeds: [rulesEmbed] });
    await sentMessage.react(emoji).catch(() => {});

    config.rulesMessageId = sentMessage.id;
    try {
      fs.writeFileSync(path.join(__dirname, 'config.json'), JSON.stringify(config, null, 2));
    } catch {}

    return interaction.reply({
      content: `✅ Règlement envoyé dans ${rulesChannel} et enregistré automatiquement (\`rulesMessageId: ${sentMessage.id}\`) !`,
      ephemeral: true
    });
  }

  if (interaction.commandName === 'reactionrole-add') {
    const messageId = interaction.options.getString('message_id', true).trim();
    const rawEmoji = interaction.options.getString('emoji', true).trim();
    const role = interaction.options.getRole('role', true);
    const channel = interaction.options.getChannel('salon') || interaction.channel;

    const targetMsg = await channel.messages.fetch(messageId).catch(() => null);
    if (!targetMsg) {
      return interaction.reply({ content: `❌ Message \`${messageId}\` introuvable dans ${channel}.`, ephemeral: true });
    }

    await targetMsg.react(rawEmoji).catch(() => {});
    const key = normalizeEmojiKey(rawEmoji);
    db.reactionRoles = db.reactionRoles || {};
    db.reactionRoles[messageId] = db.reactionRoles[messageId] || {};
    db.reactionRoles[messageId][key] = role.id;
    saveDB(db);

    return interaction.reply({
      content: `✅ Reaction-Role enregistré (persistant) : ${rawEmoji} → <@&${role.id}> sur le message \`${messageId}\`.`,
      ephemeral: true
    });
  }

  if (interaction.commandName === 'reactionrole-del') {
    const messageId = interaction.options.getString('message_id', true).trim();
    const key = normalizeEmojiKey(interaction.options.getString('emoji', true));
    if (db.reactionRoles?.[messageId]?.[key]) {
      delete db.reactionRoles[messageId][key];
      if (Object.keys(db.reactionRoles[messageId]).length === 0) {
        delete db.reactionRoles[messageId];
      }
      saveDB(db);
      return interaction.reply({ content: `✅ Reaction-Role supprimé pour \`${messageId}\`.`, ephemeral: true });
    }
    return interaction.reply({ content: `❌ Aucun Reaction-Role trouvé pour cet emoji sur \`${messageId}\`.`, ephemeral: true });
  }

  if (interaction.commandName === 'check-staff') {
    const targetUser = interaction.options.getUser('membre');
    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    const activeTempBan = db.tempBans[targetUser.id];

    const presenceStatus = targetMember?.presence?.status || 'offline / masqué';
    const activities = targetMember?.presence?.activities?.map(a => `${a.name} (${a.type})`).join(', ') || 'Aucune activité visible';
    const accountAgeDays = Math.floor((Date.now() - targetUser.createdTimestamp) / 86_400_000);
    const joinedDays = targetMember?.joinedTimestamp
      ? Math.floor((Date.now() - targetMember.joinedTimestamp) / 86_400_000)
      : 'N/A';

    const memberRoles = targetMember
      ? targetMember.roles.cache
          .filter(r => r.id !== interaction.guild.id)
          .map(r => `<@&${r.id}>`)
          .join(', ') || 'Aucun rôle'
      : 'Membre absent du serveur';

    const embed = new EmbedBuilder()
      .setColor('#E67E22')
      .setTitle(`🕵️ Audit Candidat Staff — ${targetUser.tag}`)
      .setThumbnail(targetUser.displayAvatarURL())
      .addFields(
        { name: 'ID Discord', value: `\`${targetUser.id}\``, inline: true },
        { name: 'Ancienneté compte', value: `${accountAgeDays} jours`, inline: true },
        { name: 'Sur le serveur depuis', value: `${joinedDays} jours`, inline: true },
        { name: 'Rôles actuels', value: memberRoles, inline: false },
        { name: 'Statut & Activité', value: `Statut : \`${presenceStatus}\`\nActivités : ${activities}`, inline: false },
        {
          name: 'TempBan actif',
          value: activeTempBan ? `Oui (expire <t:${Math.floor(activeTempBan.expiresAt / 1000)}:R>)` : 'Non',
          inline: true
        }
      )
      .setTimestamp();

    await interaction.reply({ embeds: [embed], ephemeral: true });

    await sendLog(
      interaction.guild,
      '🕵️ Vérification Candidat Staff',
      `${interaction.user} a exécuté \`/check-staff\` sur ${targetUser} (\`${targetUser.id}\`).`,
      '#E67E22'
    );
    return;
  }

  if (interaction.commandName === 'tempban') {
    const targetUser = interaction.options.getUser('membre');
    const durationStr = interaction.options.getString('duree');
    const reason = interaction.options.getString('raison') || 'Aucune raison fournie';
    const durationMs = parseDuration(durationStr);

    if (!durationMs) {
      return interaction.reply({
        content: '❌ Format de durée invalide. Utilise par exemple `30m`, `2h` ou `7d`.',
        ephemeral: true
      });
    }

    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (targetMember && !targetMember.bannable) {
      return interaction.reply({ content: '❌ Impossible de bannir ce membre.', ephemeral: true });
    }

    const expiresAt = Date.now() + durationMs;
    await interaction.guild.members.ban(targetUser.id, { reason: `[TEMPBAN ${durationStr}] ${reason}` });

    db.tempBans[targetUser.id] = {
      guildId: interaction.guild.id,
      reason,
      moderatorId: interaction.user.id,
      expiresAt
    };
    saveDB(db);

    await interaction.reply(
      `⏳ **${targetUser.tag}** a été banni temporairement pendant **${durationStr}** (expire <t:${Math.floor(expiresAt / 1000)}:R>). Raison : *${reason}*`
    );

    await sendLog(
      interaction.guild,
      '⏳ [TEMPBAN]',
      `${interaction.user} (\`${interaction.user.id}\`) a banni temporairement ${targetUser} (\`${targetUser.id}\`).`,
      '#E74C3C',
      [
        { name: 'Durée', value: durationStr, inline: true },
        { name: 'Expiration', value: `<t:${Math.floor(expiresAt / 1000)}:F>`, inline: true },
        { name: 'Raison', value: reason, inline: false }
      ]
    );
    return;
  }

  if (interaction.commandName === 'unban') {
    const userId = interaction.options.getString('id_membre').trim();
    const reason = interaction.options.getString('raison') || 'Aucune raison fournie';

    try {
      const banEntry = await interaction.guild.bans.fetch(userId).catch(() => null);
      if (!banEntry) {
        return interaction.reply({ content: '❌ Aucun bannissement actif trouvé pour cet ID Discord.', ephemeral: true });
      }

      await interaction.guild.bans.remove(userId, `[UNBAN par ${interaction.user.tag}] ${reason}`);

      if (db.tempBans[userId]) {
        delete db.tempBans[userId];
        saveDB(db);
      }

      await interaction.reply(`🔓 **${banEntry.user.tag}** (\`${userId}\`) a été débanni. Raison : *${reason}*`);

      await sendLog(
        interaction.guild,
        '🔓 [UNBAN]',
        `${interaction.user} (\`${interaction.user.id}\`) a débanni **${banEntry.user.tag}** (\`${userId}\`).`,
        '#2ECC71',
        [{ name: 'Raison', value: reason, inline: false }]
      );
    } catch (error) {
      console.error('Erreur unban:', error);
      await interaction.reply({ content: '❌ Impossible de débannir cet utilisateur.', ephemeral: true });
    }
    return;
  }

  if (interaction.commandName === 'kick') {
    const target = interaction.options.getMember('membre');
    const reason = interaction.options.getString('raison') || 'Aucune raison fournie';
    if (!target || !target.kickable) return interaction.reply({ content: '❌ Impossible d\'expulser ce membre.', ephemeral: true });

    await target.kick(reason);
    await interaction.reply(`✅ **${target.user.tag}** a été expulsé. Raison : *${reason}*`);
    if (logChannel) logChannel.send(`🔨 **[KICK]** ${interaction.user.tag} a expulsé ${target.user.tag} | Raison : ${reason}`);
  }

  if (interaction.commandName === 'ban') {
    const target = interaction.options.getMember('membre');
    const reason = interaction.options.getString('raison') || 'Aucune raison fournie';
    if (!target || !target.bannable) return interaction.reply({ content: '❌ Impossible de bannir ce membre.', ephemeral: true });

    await target.ban({ reason });
    await interaction.reply(`✅ **${target.user.tag}** a été banni. Raison : *${reason}*`);
    if (logChannel) logChannel.send(`⛔ **[BAN]** ${interaction.user.tag} a banni ${target.user.tag} | Raison : ${reason}`);
  }

  if (interaction.commandName === 'clear') {
    const amount = interaction.options.getInteger('nombre');
    if (amount < 1 || amount > 100) return interaction.reply({ content: '❌ Choisis un nombre entre 1 et 100.', ephemeral: true });

    await interaction.channel.bulkDelete(amount, true);
    await interaction.reply({ content: `🧹 **${amount}** messages supprimés.`, ephemeral: true });
    if (logChannel) logChannel.send(`🧹 **[CLEAR]** ${interaction.user.tag} a supprimé ${amount} messages dans ${interaction.channel}`);
  }

  if (interaction.commandName === 'close-bda') {
    if (!activeBdaChannels.has(interaction.channel.id)) {
      return interaction.reply({ content: '❌ Cette commande ne peut être utilisée que dans un salon BDA actif.', ephemeral: true });
    }
    await interaction.reply('🔒 Fermeture du salon BDA dans 3 secondes...');
    if (logChannel) {
      logChannel.send(`🔒 **[CLOSE-BDA]** ${interaction.user.tag} a fermé le salon **${interaction.channel.name}**.`);
    }
    setTimeout(() => {
      activeBdaChannels.delete(interaction.channel.id);
      interaction.channel.delete().catch(() => {});
    }, 3000);
  }
});

client.login(process.env.DISCORD_TOKEN);