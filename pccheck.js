const http = require('http');
const {
  EmbedBuilder,
  SlashCommandBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require('discord.js');

const pccheckCommand = new SlashCommandBuilder()
  .setName('pccheck')
  .setDescription('[STAFF] Générer un code PIN de session PC Check pour un joueur')
  .addUserOption(opt =>
    opt.setName('membre')
      .setDescription('Le joueur à contrôler')
      .setRequired(true)
  );

const pccheckHistoryCommand = new SlashCommandBuilder()
  .setName('pccheck-history')
  .setDescription('[STAFF] Voir l\'historique des PC Checks d\'un joueur')
  .addUserOption(opt =>
    opt.setName('membre')
      .setDescription('Le joueur à consulter')
      .setRequired(true)
  );

function generatePin() {
  const num = Math.floor(100000 + Math.random() * 900000);
  return `FL-${num}`;
}

function parseReportSummary(reportText) {
  const text = String(reportText || '');
  const alertsMatch = text.match(/ALERTES\s*\((\d+)\)/i);
  const alertsCount = alertsMatch ? parseInt(alertsMatch[1], 10) : 0;

  const sysMainMatch = text.match(/SysMain\s*:\s*(.+)/i);
  const prefetchMatch = text.match(/Prefetch\s*:\s*(.+)/i);
  const recycleMatch = text.match(/Corbeille\s*:\s*(.+)/i);
  const machineMatch = text.match(/Machine\s*:\s*(.+)/i);
  const usbMatch = text.match(/USBSTOR\s*:\s*(.+)/i);
  const hashMatch = text.match(/SHA256\s*:\s*([A-Fa-f0-9]+)/i);

  const alertLines = [];
  const alertSection = text.match(/={5,}\s*ALERTES.*?\n([\s\S]*?)\n={5,}/i);
  if (alertSection && alertSection[1]) {
    for (const line of alertSection[1].split('\n')) {
      const clean = line.trim();
      if (clean && !clean.startsWith('Aucune alerte')) {
        alertLines.push(clean);
      }
    }
  }

  let verdict = '🟢 CLEAN';
  let color = '#2ECC71';
  if (
    alertsCount >= 2 ||
    alertLines.some(l => l.includes('[BAM]') || l.includes('[CLEANER]') || l.includes('[USB]'))
  ) {
    verdict = '🔴 SUSPECT';
    color = '#E74C3C';
  } else if (alertsCount === 1) {
    verdict = '🟠 À VÉRIFIER';
    color = '#F39C12';
  }

  return {
    alertsCount,
    verdict,
    color,
    sysMain: sysMainMatch ? sysMainMatch[1].trim() : 'Inconnu',
    prefetch: prefetchMatch ? prefetchMatch[1].trim() : 'Inconnu',
    recycle: recycleMatch ? recycleMatch[1].trim() : 'Inconnu',
    machine: machineMatch ? machineMatch[1].trim() : 'Inconnu',
    usb: usbMatch ? usbMatch[1].trim() : 'Inconnu',
    sha256: hashMatch ? hashMatch[1].slice(0, 16) + '...' : 'N/A',
    alertLines
  };
}

function registerPcCheck({ client, config, db, saveDB, commands, canUseStaff }) {
  commands.push(pccheckCommand.toJSON());
  commands.push(pccheckHistoryCommand.toJSON());

  let serverStarted = false;

  // Anti-flood : max 5 requêtes par minute par IP
  const rateLimitMap = new Map();
  const RATE_LIMIT_MAX = 5;
  const RATE_LIMIT_WINDOW_MS = 60 * 1000;

  function isRateLimited(ip) {
    const now = Date.now();
    const record = rateLimitMap.get(ip);

    if (!record || now - record.start > RATE_LIMIT_WINDOW_MS) {
      rateLimitMap.set(ip, { count: 1, start: now });
      return false;
    }

    record.count += 1;
    return record.count > RATE_LIMIT_MAX;
  }

  // Nettoyage automatique de la mémoire toutes les 5 minutes
  setInterval(() => {
    const now = Date.now();
    for (const [ip, record] of rateLimitMap.entries()) {
      if (now - record.start > RATE_LIMIT_WINDOW_MS) {
        rateLimitMap.delete(ip);
      }
    }
  }, 5 * 60 * 1000);

  function startHttpServer() {
    if (serverStarted) return;
    serverStarted = true;

    const port = parseInt(process.env.PCCHECK_PORT || config.pcCheckPort || '3099', 10);
    const apiSecret = process.env.PCCHECK_SECRET || config.pcCheckSecret || '';

    const server = http.createServer((req, res) => {
      const clientIp =
        req.headers['cf-connecting-ip'] ||
        (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
        req.socket.remoteAddress ||
        'unknown';

      if (isRateLimited(clientIp)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Trop de requêtes. Réessaie dans 1 minute.' }));
      }

      if (req.method !== 'POST' || req.url !== '/api/pccheck') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      }

      if (apiSecret && req.headers['x-pccheck-key'] !== apiSecret) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      }

      let rawBody = '';
      const maxBytes = 2 * 1024 * 1024; // 2 Mo max

      req.on('data', chunk => {
        rawBody += chunk.toString('utf8');
        if (rawBody.length > maxBytes) {
          req.destroy();
        }
      });

      req.on('end', async () => {
        try {
          const payload = JSON.parse(rawBody || '{}');
          const pin = String(payload.pin || '').trim().toUpperCase();
          const report = String(payload.report || '');

          if (!pin || !report) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'PIN ou rapport manquant' }));
          }

          db.pcCheckSessions = db.pcCheckSessions || {};
          const session = db.pcCheckSessions[pin];

          if (!session) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'PIN inconnu ou déjà utilisé' }));
          }

          if (Date.now() > session.expiresAt) {
            delete db.pcCheckSessions[pin];
            saveDB(db);
            res.writeHead(410, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'PIN expiré' }));
          }

          // Consomme le PIN à usage unique
          delete db.pcCheckSessions[pin];
          const summary = parseReportSummary(report);

          // Sauvegarde dans l'historique du joueur
          db.pcCheckHistory = db.pcCheckHistory || {};
          db.pcCheckHistory[session.targetUserId] = db.pcCheckHistory[session.targetUserId] || [];
          db.pcCheckHistory[session.targetUserId].unshift({
            pin,
            staffId: session.staffId,
            date: Date.now(),
            verdict: summary.verdict,
            alertsCount: summary.alertsCount,
            machine: summary.machine,
            sha256: summary.sha256
          });
          if (db.pcCheckHistory[session.targetUserId].length > 25) {
            db.pcCheckHistory[session.targetUserId] = db.pcCheckHistory[session.targetUserId].slice(0, 25);
          }
          saveDB(db);

          const guild = client.guilds.cache.get(session.guildId);
          const logChannelId = config.pcCheckLogChannelId || config.logChannelId;
          const logChannel = guild && logChannelId
            ? (guild.channels.cache.get(logChannelId) || await guild.channels.fetch(logChannelId).catch(() => null))
            : null;

          const embed = new EmbedBuilder()
            .setColor(summary.color)
            .setTitle(`FASTLIFE PVP — Rapport PC Check ${summary.verdict}`)
            .addFields(
              { name: 'Session PIN', value: `\`${pin}\``, inline: true },
              { name: 'Joueur', value: `<@${session.targetUserId}> (\`${session.targetUserId}\`)`, inline: true },
              { name: 'Staff', value: `<@${session.staffId}>`, inline: true },
              { name: 'Machine', value: `\`${summary.machine}\``, inline: false },
              { name: 'SysMain', value: `\`${summary.sysMain}\``, inline: true },
              { name: 'Prefetch', value: `\`${summary.prefetch}\``, inline: true },
              { name: 'USBSTOR', value: `\`${summary.usb}\``, inline: true },
              { name: 'Corbeille', value: `\`${summary.recycle}\``, inline: true },
              { name: 'SHA-256', value: `\`${summary.sha256}\``, inline: true },
              {
                name: `Alertes (${summary.alertsCount})`,
                value: summary.alertLines.length
                  ? summary.alertLines.slice(0, 10).map(l => `• ${l}`).join('\n').slice(0, 1000)
                  : 'Aucune alerte critique détectée.',
                inline: false
              }
            )
            .setTimestamp();

          const file = new AttachmentBuilder(Buffer.from(report, 'utf8'), {
            name: `FastLife_Check_${pin}.txt`
          });

          if (logChannel && logChannel.isTextBased()) {
            await logChannel.send({ embeds: [embed], files: [file] });
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, verdict: summary.verdict, alerts: summary.alertsCount }));
        } catch (err) {
          console.error('Erreur POST /api/pccheck:', err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Erreur interne' }));
        }
      });
    });

    server.listen(port, '0.0.0.0', () => {
      console.log(`🛡️ PC Check API V3 en écoute sur le port ${port} (/api/pccheck)`);
    });
  }

  async function handleInteraction(interaction) {
    if (!interaction.isChatInputCommand()) return false;
    if (interaction.commandName !== 'pccheck' && interaction.commandName !== 'pccheck-history') {
      return false;
    }

    if (!canUseStaff(interaction)) {
      await interaction.reply({
        content: '❌ Tu n\'as pas le rôle requis pour cette commande.',
        ephemeral: true
      });
      return true;
    }

    if (interaction.commandName === 'pccheck') {
      const targetUser = interaction.options.getUser('membre', true);
      const pin = generatePin();
      const expiresAt = Date.now() + 30 * 60 * 1000;
      const downloadUrl =
        process.env.PCCHECK_DOWNLOAD_URL ||
        config.pcCheckDownloadUrl ||
        'https://github.com/TON_USER/FastLife-PCCheck/releases/latest/download/FastLife_PCCheck.exe';

      db.pcCheckSessions = db.pcCheckSessions || {};
      db.pcCheckSessions[pin] = {
        guildId: interaction.guildId,
        targetUserId: targetUser.id,
        staffId: interaction.user.id,
        createdAt: Date.now(),
        expiresAt
      };
      saveDB(db);

      const embed = new EmbedBuilder()
        .setColor('#c27c0e')
        .setTitle('🛡️ Demande de Vérification PC (PC Check) — FastLife PvP')
        .setDescription(
          `Session ouverte pour ${targetUser} (\`${targetUser.id}\`).\n\n` +
          `🔑 **Code PIN :** \`${pin}\`\n` +
          `⏳ **Expiration :** <t:${Math.floor(expiresAt / 1000)}:R>\n` +
          `📥 **Outil :** [Télécharger FastLife_PCCheck.exe](${downloadUrl})\n\n` +
          `Dans le cadre d'un contrôle anti-triche, l'équipe staff souhaite effectuer une vérification sur ton PC via notre outil open-source.\n\n` +
          `**Ce que l'outil analyse uniquement :**\n` +
          `• Processus actifs et services système liés à la sécurité (\`SysMain\`, \`EventLog\`, etc.)\n` +
          `• Historique d'exécution récent (\`Prefetch\`, \`BAM\`, \`UserAssist\`)\n` +
          `• Dossiers \`mods\` / \`plugins\` de FiveM et périphériques USB récents\n\n` +
          `**Ce que l'outil NE lit PAS :**\n` +
          `• Aucun mot de passe, navigateur, historique web, message privé ni fichier personnel.\n\n` +
          `Le rapport généré est visible **uniquement** par le haut-staff et supprimé après traitement du ticket. Le contrôle reste strictement **volontaire** (en cas de refus, la sanction prévue par le règlement du serveur s'applique).\n\n` +
          `👉 **En téléchargeant et en lançant le fichier sans nous indiquer ton refus dans ce ticket, tu confirmes accepter ce contrôle.** Si tu refuses, merci de le préciser directement ici.`
        )
        .setFooter({ text: 'FastLife PvP • Lance l\'outil en Administrateur puis saisis le PIN ci-dessus.' })
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel('Télécharger FastLife_PCCheck.exe')
          .setStyle(ButtonStyle.Link)
          .setURL(downloadUrl)
          .setEmoji('📥')
      );

      await interaction.reply({ content: `${targetUser}`, embeds: [embed], components: [row] });
      return true;
    }

    if (interaction.commandName === 'pccheck-history') {
      const targetUser = interaction.options.getUser('membre', true);
      const history = (db.pcCheckHistory && db.pcCheckHistory[targetUser.id]) || [];

      if (history.length === 0) {
        await interaction.reply({
          content: `ℹ️ Aucun PC Check enregistré pour **${targetUser.tag}**.`,
          ephemeral: true
        });
        return true;
      }

      const lines = history.slice(0, 10).map(item => {
        const ts = Math.floor(item.date / 1000);
        return `• **${item.verdict}** — \`${item.pin}\` (<t:${ts}:d> <t:${ts}:t>)\n  └ Staff : <@${item.staffId}> • Alertes : \`${item.alertsCount}\` • PC : \`${item.machine}\``;
      });

      const embed = new EmbedBuilder()
        .setColor('#c27c0e')
        .setTitle(`📋 Historique PC Check — ${targetUser.tag} (${history.length})`)
        .setThumbnail(targetUser.displayAvatarURL())
        .setDescription(lines.join('\n').slice(0, 3900))
        .setTimestamp();

      await interaction.reply({ embeds: [embed], ephemeral: true });
      return true;
    }

    return false;
  }

  return { startHttpServer, handleInteraction };
}

module.exports = { registerPcCheck };