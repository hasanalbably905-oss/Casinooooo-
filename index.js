'use strict';
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { Probot } = require('discord-probot-transfer');
const {
  Client, GatewayIntentBits, Partials, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder,
  ChannelType, PermissionsBitField,
} = require('discord.js');
const { handleGoldenCatalog } = require('./golden-catalog');
const { handleGoldenSocial } = require('./golden-social');
const { handleGoldenUtilities } = require('./golden-utilities');
const { handleGoldenExtras } = require('./golden-extras');
const { handleAdminCommands } = require('./admin-commands');
const { handleGoldenOwnerCommands } = require('./golden-owner-commands');
const { rpsWinner, xoWinner, xoIsDraw } = require('./golden-game-rules');

const CFG = {
  owners: (process.env.OWNER_IDS || '1483368871032520704,1244772188662403176').split(',').map(x => x.trim()).filter(Boolean),
  owner: process.env.OWNER_ID || '1483368871032520704',
  creditRecipient: process.env.CREDIT_RECIPIENT_ID || '1483368871032520704',
  guild: process.env.GUILD_ID || '1501507950492127234',
  gameRooms: (process.env.GAME_CHANNEL_IDS || '1575119362363490455,1575119427349913630,1575119396232232990').split(',').map(x => x.trim()).filter(Boolean),
  rentalRoom: process.env.RENTAL_ROOM_ID || '1575329123830730845',
  tournamentRoom: process.env.TOURNAMENT_ROOM_ID || '1575330966472360016',
  rentPrice: Number(process.env.PRIVATE_ROOM_PRICE || 999999),
  rentDurationMs: 12 * 60 * 60 * 1000,
  challengeRoom: process.env.CHALLENGE_ROOM_ID || '1575332710283747519',
  withdrawRoom: process.env.WITHDRAW_PANEL_CHANNEL_ID || '1575119654534381699',
  requestsRoom: process.env.WITHDRAW_REQUESTS_CHANNEL_ID || '1575119873875517540',
  admins: (process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean),
  probotId: process.env.PROBOT_ID || '282859044593598464',
  minWithdraw: 4000000, maxWithdraw: 10000000000, fee: 0.04,
  inviteMs: 40000, gameMs: 90000,
};

const DIR = path.join(__dirname, 'data');
const FILE = path.join(DIR, 'store.json');
fs.mkdirSync(DIR, { recursive: true });

/*
 * GitHub backup is separate from main so data commits never trigger a bot redeploy.
 * Required EuizHost variable: GITHUB_TOKEN (Contents: Read and write).
 */
const GH_REPO = process.env.GITHUB_REPOSITORY || 'hasanalbably905-oss/Casinooooo-';
const GH_BRANCH = process.env.GITHUB_DATA_BRANCH || 'bot-data';
const GH_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const GH_FILE_PATH = 'data/store.json';
let githubFileSha = null;
let githubDataBlocked = false;

function githubRequest(method, apiPath, payload) {
  if (!GH_TOKEN) return Promise.reject(new Error('Missing GITHUB_TOKEN environment variable.'));
  return new Promise((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : null;
    const req = https.request({
      hostname: 'api.github.com',
      path: apiPath,
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + GH_TOKEN,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Batoot-Casino-Bot',
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
      },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(data);
        const error = new Error('GitHub API ' + res.statusCode + ': ' + (data.message || raw || 'Unknown error'));
        error.statusCode = res.statusCode;
        reject(error);
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('GitHub API request timed out.')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const githubContentPath = '/repos/' + GH_REPO + '/contents/' + GH_FILE_PATH + '?ref=' + encodeURIComponent(GH_BRANCH);
async function loadGitHubData() {
  if (!GH_TOKEN) {
    console.warn('GitHub backup disabled: GITHUB_TOKEN is not configured.');
    return false;
  }
  try {
    const remote = await githubRequest('GET', githubContentPath);
    if (!remote.content || !remote.sha) throw new Error('GitHub data file has no content or SHA.');
    const parsed = JSON.parse(Buffer.from(remote.content.replace(/\\s/g, ''), 'base64').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.users || typeof parsed.users !== 'object') {
      throw new Error('Invalid GitHub data format; refusing to overwrite data.');
    }
    // Remote data is authoritative for existing users; retain local-only users and
    // import every persisted collection so newly added features survive restarts.
    const remoteUsers = parsed.users;
    const localUsers = db.users && typeof db.users === 'object' ? db.users : {};
    db.users = { ...localUsers, ...remoteUsers };
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'users') continue;
      if (key === 'settings') db.settings = { ...(db.settings || {}), ...(value || {}) };
      else db[key] = value;
    }
    githubFileSha = remote.sha;
    await fs.promises.writeFile(FILE, JSON.stringify(db, null, 2), 'utf8');
    console.log('Loaded casino data from GitHub.');
    return true;
  } catch (error) {
    if (error.statusCode === 404) {
      console.log('No GitHub backup exists yet; local data will be uploaded on first save.');
      return false;
    }
    githubDataBlocked = true;
    console.error('GitHub read failed; remote writes disabled to protect existing data:', error);
    return false;
  }
}

let githubBranchReady = false;
async function ensureGitHubDataBranch() {
  if (githubBranchReady) return true;
  const repository = await githubRequest('GET', '/repos/' + GH_REPO);
  if (repository.private !== true) {
    githubDataBlocked = true;
    throw new Error('Refusing to store user balances in a public GitHub repository. Configure GITHUB_REPOSITORY to a private repository.');
  }
  const branchRefPath = '/repos/' + GH_REPO + '/git/ref/heads/' + encodeURIComponent(GH_BRANCH);
  try {
    await githubRequest('GET', branchRefPath);
    githubBranchReady = true;
    return true;
  } catch (error) {
    if (error.statusCode !== 404) throw error;
  }
  const baseBranch = process.env.GITHUB_BASE_BRANCH || 'main';
  const base = await githubRequest('GET', '/repos/' + GH_REPO + '/git/ref/heads/' + encodeURIComponent(baseBranch));
  if (!base.object || !base.object.sha) throw new Error('Could not find base branch SHA for data backup.');
  try {
    await githubRequest('POST', '/repos/' + GH_REPO + '/git/refs', {
      ref: 'refs/heads/' + GH_BRANCH,
      sha: base.object.sha,
    });
  } catch (error) {
    if (error.statusCode !== 422) throw error;
    await githubRequest('GET', branchRefPath);
  }
  githubBranchReady = true;
  console.log('Created GitHub data backup branch:', GH_BRANCH);
  return true;
}

async function pushGitHubData(content) {
  if (!GH_TOKEN || githubDataBlocked) return;
  await ensureGitHubDataBranch();
  const payload = {
    message: 'Update Batoot Casino data',
    content: Buffer.from(content, 'utf8').toString('base64'),
    ...(githubFileSha ? { sha: githubFileSha } : {}),
    branch: GH_BRANCH,
  };
  try {
    const result = await githubRequest('PUT', '/repos/' + GH_REPO + '/contents/' + GH_FILE_PATH, payload);
    githubFileSha = result.content && result.content.sha ? result.content.sha : githubFileSha;
  } catch (error) {
    if (error.statusCode === 409 || error.statusCode === 422) {
      githubDataBlocked = true;
      console.error('GitHub backup conflict: remote data was not overwritten. Backups paused until reviewed.', error);
      return;
    }
    throw error;
  }
}


function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function importOldUsers() {
  const paths = [path.join(DIR, 'databaseusers.json'), path.join(__dirname, 'db.json')];
  for (const file of paths) {
    const rows = readJson(file, []);
    if (!Array.isArray(rows) || !rows.length) continue;
    const users = {};
    for (const row of rows) {
      if (!row || !row.id) continue;
      const coins = Number(row.coins);
      users[String(row.id)] = { coins: Number.isSafeInteger(coins) && coins > 0 ? coins : 0 };
    }
    if (Object.keys(users).length) return users;
  }
  return {};
}
const old = readJson(FILE, null);
const db = old && typeof old === 'object'
  ? { liveBets: Array.isArray(old.liveBets) ? old.liveBets : [], users: old.users || importOldUsers(), games: old.games || {}, withdrawals: old.withdrawals || {}, processedTransfers: old.processedTransfers || {}, pendingRecharges: old.pendingRecharges || {}, creditReviews: old.creditReviews || {}, transfers: old.transfers || {}, linkRequests: old.linkRequests || {}, linkedAccounts: old.linkedAccounts || {}, linkCooldowns: old.linkCooldowns || {}, linkedWithdrawals: old.linkedWithdrawals || {}, tournaments: old.tournaments || {}, privateRooms: old.privateRooms || {}, blackjack: old.blackjack || {}, wheel: old.wheel || {}, botChallenges: old.botChallenges || {}, settings: old.settings || {}, adminLogs: old.adminLogs || [] }
  : { liveBets: [], users: importOldUsers(), games: {}, withdrawals: {}, processedTransfers: {}, pendingRecharges: {}, creditReviews: {}, transfers: {}, linkRequests: {}, linkedAccounts: {}, linkCooldowns: {}, linkedWithdrawals: {}, tournaments: {}, privateRooms: {}, blackjack: {}, wheel: {}, botChallenges: {}, settings: {}, adminLogs: [] };

let writeChain = Promise.resolve();

// GitHub is a backup target, never part of the live command response path.
// Local writes stay serialized; remote backups are debounced and coalesced.
let githubBackupTimer = null;
let githubBackupRunning = false;
let githubBackupPending = false;
let latestBackupContent = null;
function scheduleGitHubBackup(content) {
  if (!GH_TOKEN || githubDataBlocked) return;
  latestBackupContent = content;
  githubBackupPending = true;
  if (githubBackupTimer) clearTimeout(githubBackupTimer);
  githubBackupTimer = setTimeout(() => {
    githubBackupTimer = null;
    runGitHubBackup().catch(error => {
      console.error('GitHub backup failed; local data is safe:', error);
    });
  }, 5000);
  if (typeof githubBackupTimer.unref === 'function') githubBackupTimer.unref();
}
async function runGitHubBackup() {
  if (githubBackupRunning || !githubBackupPending || !latestBackupContent || githubDataBlocked) return;
  githubBackupRunning = true;
  try {
    while (githubBackupPending && !githubDataBlocked) {
      const content = latestBackupContent;
      githubBackupPending = false;
      await pushGitHubData(content);
    }
  } finally {
    githubBackupRunning = false;
    if (githubBackupPending && !githubBackupTimer) {
      githubBackupTimer = setTimeout(() => {
        githubBackupTimer = null;
        runGitHubBackup().catch(error => console.error('GitHub backup failed; local data is safe:', error));
      }, 1000);
      if (typeof githubBackupTimer.unref === 'function') githubBackupTimer.unref();
    }
  }
}

// Serialize mutations that touch the same wallet or request. This prevents
// two rapid Discord interactions from spending or settling the same balance twice.
const mutationLocks = new Map();
async function withLock(key, task) {
  const lockKey = String(key);
  const previous = mutationLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  mutationLocks.set(lockKey, current);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (mutationLocks.get(lockKey) === current) mutationLocks.delete(lockKey);
  }
}
function save() {
  const operation = writeChain.catch(() => {}).then(async () => {
    const content = JSON.stringify(db);
    const temp = FILE + '.tmp';
    await fs.promises.writeFile(temp, content, 'utf8');
    await fs.promises.rename(temp, FILE);
    scheduleGitHubBackup(content);
  });
  writeChain = operation;
  return operation;
}
function account(id) {
  const key = String(id);
  if (!db.users[key]) db.users[key] = { id: key, coins: 0, friends: [], blocked: [] };
  const n = Number(db.users[key].coins);
  db.users[key].coins = Number.isSafeInteger(n) && n >= 0 ? n : 0;
  db.users[key].id = key;
  if (!Array.isArray(db.users[key].friends)) db.users[key].friends = [];
  if (!Array.isArray(db.users[key].blocked)) db.users[key].blocked = [];
  return db.users[key];
}
function canAddCoins(data, amount) {
  return Number.isSafeInteger(amount) && amount > 0 &&
    Number.isSafeInteger(data.coins) && data.coins >= 0 &&
    data.coins <= Number.MAX_SAFE_INTEGER - amount;
}
function recordMember(member) {
  const data = account(member.id);
  const user = member.user || member;
  data.username = user.username || data.username || String(member.id);
  data.tag = user.tag || data.tag || data.username;
  data.guildId = member.guild ? member.guild.id : CFG.guild;
  data.isMember = true;
  if (member.joinedTimestamp) data.joinedAt = member.joinedTimestamp;
  data.lastSeenAt = Date.now();
  delete data.leftAt;
  return data;
}

const inviteUseCache = new Map();
const INVITE_REWARD = 30000000;
const INVITE_LOG_CHANNEL_ID = '1575612010043801741';

async function refreshInviteSnapshot(guild) {
  try {
    const invites = await guild.invites.fetch();
    const snapshot = new Map();
    for (const invite of invites.values()) snapshot.set(invite.code, Number(invite.uses || 0));
    inviteUseCache.set(guild.id, snapshot);
    return snapshot;
  } catch (error) {
    console.error('Invite snapshot fetch failed. Check Manage Server permission:', error.message);
    return null;
  }
}

async function processInviteJoin(member) {
  if (!db.settings || db.settings.invitesEnabled !== true || member.user.bot) return;
  const guild = member.guild;
  const previous = inviteUseCache.get(guild.id);
  const currentInvites = await guild.invites.fetch().catch(error => {
    console.error('Could not fetch invites after member joined:', error.message);
    return null;
  });
  if (!currentInvites) return;

  let usedInvite = null;
  for (const invite of currentInvites.values()) {
    const oldUses = previous && previous.has(invite.code) ? previous.get(invite.code) : 0;
    if (Number(invite.uses || 0) > oldUses) {
      usedInvite = invite;
      break;
    }
  }

  const nextSnapshot = new Map();
  for (const invite of currentInvites.values()) nextSnapshot.set(invite.code, Number(invite.uses || 0));
  inviteUseCache.set(guild.id, nextSnapshot);

  if (!usedInvite || !usedInvite.inviter || usedInvite.inviter.bot) return;
  db.settings.inviteRewards = db.settings.inviteRewards || {};
  if (db.settings.inviteRewards[member.id]) return;

  const inviterId = usedInvite.inviter.id;
  const inviterAccount = account(inviterId);
  if (!canAddCoins(inviterAccount, INVITE_REWARD)) {
    console.warn('Invite reward skipped: inviter balance reached safe limit.', inviterId);
    return;
  }

  inviterAccount.coins += INVITE_REWARD;
  db.settings.inviteRewards[member.id] = {
    inviterId,
    joinedAt: Date.now(),
    inviteCode: usedInvite.code,
    reward: INVITE_REWARD,
  };
  await save();

  const logChannel = await client.channels.fetch(INVITE_LOG_CHANNEL_ID).catch(() => null);
  if (logChannel && logChannel.isTextBased()) {
    await logChannel.send(
      '<@' + member.id + '> تم اضافتك من قبل <@' + inviterId + '> وحصل على **' +
      fmt(INVITE_REWARD) + '** عملة ✅'
    ).catch(error => console.error('Could not send invite reward log:', error));
  }
}

function amountOf(input) {
  if (!input) return null;
  const m = String(input).trim().toLowerCase().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*(k|m|b)?$/);
  if (!m) return null;
  const factor = m[2] === 'k' ? 1e3 : m[2] === 'm' ? 1e6 : m[2] === 'b' ? 1e9 : 1;
  const n = Number(m[1]) * factor;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
const fmt = n => Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('en-US');
function activeRechargeBonus() {
  const event = db.settings && db.settings.rechargeBonus;
  if (!event || !event.active || Date.now() >= event.endsAt) return null;
  return event;
}
function calculateRechargeBonus(amount) {
  const event = activeRechargeBonus();
  if (!event) return { percent: 0, bonus: 0 };
  const percent = crypto.randomInt(event.minPercent, event.maxPercent + 1);
  return { percent, bonus: Math.floor(amount * percent / 100) };
}
function parseBonusDuration(value) {
  const match = String(value || '').toLowerCase().match(/^(\d+)(s|m|h|d)$/);
  if (!match) return null;
  const duration = Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]]);
  return Number.isSafeInteger(duration) && duration > 0 && duration <= 7 * 86400000 ? duration : null;
}
const admin = id => CFG.owners.includes(String(id)) || CFG.admins.includes(String(id));
function active(id, excludeId) {
  return Object.values(db.games).some(g => g && g.id !== excludeId && ['pending', 'awaiting_accept', 'selecting', 'selecting_subtype', 'playing'].includes(g.status) && (g.p1 === id || g.p2 === id));
}
const makeEmbed = (title, description) => new EmbedBuilder().setColor(0xB71C1C).setTitle('🎄 ' + title + ' ❄️').setDescription(description || '').setFooter({ text: '🎅 Batoot Casino • Merry Christmas • ❄️' }).setTimestamp();
const greenEmbed = (title, description) => new EmbedBuilder()
  .setColor(0x1B7F3A)
  .setTitle('🎄 ' + title + ' ❄️')
  .setDescription(description || '')
  .setFooter({ text: '🎅 BAToot CASINO • MERRY CHRISTMAS • 🎁' })
  .setTimestamp();
const btn = (id, label, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMembers, GatewayIntentBits.MessageContent],
  partials: [Partials.Channel],
});
client.probot = Probot(client, {
  fetchGuilds: true,
  data: [{
    fetchMembers: true,
    guildId: CFG.guild,
    probotId: CFG.probotId,
    // Credits are accepted only when sent to the configured bot owner account.
    owners: [CFG.creditRecipient],
  }],
});

// The npm package is legacy. Log its transfer event for diagnostics only;
// wallet credit remains exclusively in the per-request collect() flow to
// prevent a global event from crediting the wrong pending player or twice.
if (client.probot && typeof client.probot.on === 'function') {
  client.probot.on('transfered', (guild, data, err) => {
    if (err) {
      console.error('[PROBOT TRANSFER EVENT] error:', err);
      return;
    }
    console.log('[PROBOT TRANSFER EVENT] received (diagnostic only):', {
      guildId: guild && guild.id,
      memberId: data && data.member && data.member.id,
      price: data && data.price,
      fullPrice: data && data.fullPrice,
      receiverId: data && data.receiver && (data.receiver.id || data.receiver),
      owner: data && data.owner,
      at: new Date().toISOString(),
    });
  });
}

// ProBot confirmations are matched to a saved recharge request by gross amount,
// recipient, guild and channel. Only ProBot-authored messages can trigger credit.
function probotConfirmationText(message) {
  const parts = [message.content || ''];
  for (const embed of message.embeds || []) {
    parts.push(embed.title || '', embed.description || '');
    for (const field of embed.fields || []) parts.push(field.name || '', field.value || '');
  }
  return parts.join('\n');
}
async function handleProBotRechargeConfirmation(message) {
  if (!message || message.author?.id !== CFG.probotId) return;
  if (!message.guild || message.guild.id !== CFG.guild) return;
  const text = probotConfirmationText(message);
  const match = text.match(/Sent\s+\*\*(\d[\d,]*)\*\*\s+Credits\s+to\s+<@!?(\d+)>[\s\S]*?received\s+\*\*(\d[\d,]*)\*\*[\s\S]*?5%\s+tax/i);
  if (!match) return;
  const grossAmount = Number(match[1].replace(/,/g, ''));
  const receiverId = match[2];
  const netAmount = Number(match[3].replace(/,/g, ''));
  if (receiverId !== CFG.creditRecipient || !Number.isSafeInteger(grossAmount) ||
      !Number.isSafeInteger(netAmount) || grossAmount <= 0 || netAmount <= 0 ||
      netAmount !== Math.floor(grossAmount * 0.95)) return;
  return withLock('probot-confirmation:' + message.id, async () => {
    const receiptId = 'probot-message:' + message.id;
    if (db.processedTransfers[receiptId]) return;
    const matches = Object.values(db.pendingRecharges || {}).filter(req =>
      req && req.status === 'pending' &&
      req.guildId === message.guild.id &&
      req.channelId === message.channel.id &&
      req.grossAmount === grossAmount &&
      req.expectedNet === netAmount &&
      req.receiverId === receiverId
    );
    if (matches.length !== 1) {
      console.warn('[PROBOT RECHARGE] Confirmation ignored: expected exactly one matching pending request.', {
        messageId: message.id, grossAmount, receiverId, matches: matches.length,
      });
      return;
    }
    const request = matches[0];
    const wallet = account(request.userId);
    const bonus = calculateRechargeBonus(netAmount);
    const total = netAmount + bonus.bonus;
    if (!canAddCoins(wallet, total)) {
      await queueCreditReview(request.userId, netAmount, message.guild, {
        channel: message.channel, message,
      }, 'تم تأكيد تحويل ProBot لكن إضافة المبلغ ستتجاوز الحد الآمن للرصيد.');
      request.status = 'review';
      request.confirmationMessageId = message.id;
      db.processedTransfers[receiptId] = Date.now();
      await save();
      const reviewChannel = await client.channels.fetch(CFG.requestsRoom).catch(() => null);
      if (reviewChannel && reviewChannel.isTextBased()) {
        await reviewChannel.send('⚠️ تم تأكيد شحن <@' + request.userId + '> بمبلغ صافٍ **' + fmt(netAmount) + '**، لكنه يحتاج مراجعة بسبب حد الرصيد.');
      }
      return;
    }
    wallet.coins += total;
    request.status = 'completed';
    request.confirmationMessageId = message.id;
    request.netAmount = netAmount;
    request.bonus = bonus.bonus;
    request.bonusPercent = bonus.percent;
    request.completedAt = Date.now();
    db.processedTransfers[receiptId] = Date.now();
    await save();
    const user = await client.users.fetch(request.userId).catch(() => null);
    if (user) {
      await user.send({ embeds: [new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle('✅ تم الشحن بنجاح')
        .addFields(
          { name: 'المبلغ الصافي بعد الضريبة', value: '**' + fmt(netAmount) + '**' },
          ...(bonus.bonus > 0 ? [{ name: 'بونص الشحن', value: '**+' + fmt(bonus.bonus) + '** (' + bonus.percent + '%)' }] : []),
          { name: 'الرصيد الحالي', value: '**' + fmt(wallet.coins) + '**' },
        )
        .setFooter({ text: 'Batoot Casino • Secure Wallet' })
        .setTimestamp()] }).catch(() => {});
    }
    const sourceChannel = await client.channels.fetch(request.channelId).catch(() => null);
    if (sourceChannel && sourceChannel.isTextBased()) {
      await sourceChannel.send('✅ <@' + request.userId + '> تم تأكيد شحنك وإضافة **' + fmt(netAmount) + '** إلى محفظتك.' +
        (bonus.bonus > 0 ? ' بونص: **+' + fmt(bonus.bonus) + '**.' : '')).catch(() => {});
    }
    console.log('[PROBOT RECHARGE] credited', {
      userId: request.userId, grossAmount, netAmount, bonus: bonus.bonus,
      confirmationMessageId: message.id, balance: wallet.coins,
    });
  });
}
client.on('messageCreate', message => {
  handleProBotRechargeConfirmation(message).catch(error =>
    console.error('[PROBOT RECHARGE] message handler failed:', error));
});
client.on('messageUpdate', (oldMessage, newMessage) => {
  handleProBotRechargeConfirmation(newMessage).catch(error =>
    console.error('[PROBOT RECHARGE] edited-message handler failed:', error));
});

async function queueCreditReview(memberId, amount, guild, data, reason) {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const review = db.creditReviews[id] = {
    id, memberId, amount, status: 'pending', reason,
    guildId: (guild && guild.id) || CFG.guild,
    channelId: (data && data.channel && data.channel.id) || null,
    sourceMessageId: (data && data.message && data.message.id) || null,
    createdAt: Date.now(),
  };
  await save();
  const channel = await client.channels.fetch(CFG.requestsRoom).catch(() => null);
  if (channel && channel.isTextBased()) {
    const msg = await channel.send({
      embeds: [makeEmbed('مراجعة شحن مطلوبة', 'تعذر التحقق آلياً من رقم عملية فريد أو من إمكانية إضافة المبلغ بأمان.\n\nالعضو: <@' + memberId + '>\nالمبلغ: **' + fmt(amount) + '**\nالسبب: ' + reason + '\nرقم المراجعة: `' + id + '`')],
      components: [new ActionRowBuilder().addComponents(
        btn('c:approve:' + id, 'اعتماد الشحن', ButtonStyle.Success),
        btn('c:reject:' + id, 'رفض', ButtonStyle.Danger),
      )],
    }).catch(err => {
      console.error('Could not publish credit review:', err);
      return null;
    });
    if (msg) {
      review.message = msg.id;
      review.messageChannel = channel.id;
      await save();
    }
  }
  return review;
}
async function recoverCreditReviews() {
  const channel = await client.channels.fetch(CFG.requestsRoom).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    console.error('Credit review recovery skipped: requests channel is unavailable.');
    return;
  }
  for (const review of Object.values(db.creditReviews)) {
    if (!review || review.status !== 'pending') continue;
    if (review.message) {
      const existing = await channel.messages.fetch(review.message).catch(() => null);
      if (existing) continue;
    }
    const msg = await channel.send({
      embeds: [makeEmbed('مراجعة شحن — استعادة تلقائية', 'العضو: <@' + review.memberId + '>\nالمبلغ: **' + fmt(review.amount) + '**\nالسبب: ' + review.reason + '\nرقم المراجعة: `' + review.id + '`')],
      components: [new ActionRowBuilder().addComponents(
        btn('c:approve:' + review.id, 'اعتماد الشحن', ButtonStyle.Success),
        btn('c:reject:' + review.id, 'رفض', ButtonStyle.Danger),
      )],
    }).catch(error => {
      console.error('Could not restore credit review ' + review.id + ':', error);
      return null;
    });
    if (msg) {
      review.message = msg.id;
      review.messageChannel = channel.id;
      await save();
    }
  }
}
async function creditReviewButton(i, parts) {
  if (!admin(i.user.id)) return ephemeral(i, 'اعتماد عمليات الشحن للإدارة فقط.');
  const review = db.creditReviews[parts[2]];
  if (!review || review.status !== 'pending') return ephemeral(i, 'تمت معالجة هذه المراجعة مسبقاً أو أنها غير موجودة.');
  if (parts[1] === 'approve') {
    const wallet = account(review.memberId);
    if (!canAddCoins(wallet, review.amount)) return ephemeral(i, 'لا يمكن إضافة هذا المبلغ بأمان بسبب حد الرصيد. راجع الحساب يدوياً.');
    const bonus = calculateRechargeBonus(review.amount);
    const totalCredit = review.amount + bonus.bonus;
    if (!canAddCoins(wallet, totalCredit)) return ephemeral(i, 'لا يمكن إضافة مبلغ الشحن والبونص بسبب حد الرصيد. راجع الحساب يدوياً.');
    wallet.coins += totalCredit;
    review.bonus = bonus.bonus;
    review.bonusPercent = bonus.percent;
    review.status = 'approved';
    review.balanceAfter = wallet.coins;
  } else if (parts[1] === 'reject') {
    review.status = 'rejected';
  } else return;
  review.reviewedBy = i.user.id;
  review.reviewedAt = Date.now();
  await save();
  return i.update({
    embeds: [makeEmbed(review.status === 'approved' ? 'تم اعتماد الشحن' : 'تم رفض الشحن',
      'العضو: <@' + review.memberId + '>\nالمبلغ: **' + fmt(review.amount) + '**\nالحالة: ' + (review.status === 'approved' ? 'تمت الإضافة إلى الرصيد' : 'مرفوض') + '\nبواسطة: <@' + i.user.id + '>')],
    components: [],
  });
}
// ProBot transfers are credited only through collect() in the `شحن` command.
// This binds each successful transfer to the original command author and avoids
// a second automatic credit from the global transfer event.


// ProBot recharge is handled by collect() inside the شحن command.
// Do not also credit from the global transfered event, which could double-credit.

async function ephemeral(i, content) {
  const payload = { content, ephemeral: true };
  if (i.deferred || i.replied) return i.followUp(payload).catch(() => {});
  return i.reply(payload).catch(() => {});
}
async function targetUser(message, token) {
  const mentioned = message.mentions.users.first();
  if (mentioned) return mentioned;
  const id = String(token || '').replace(/[<@!>]/g, '');
  if (!/^\d{17,20}$/.test(id)) return null;
  return client.users.fetch(id).catch(() => null);
}
async function createMemberTransfer(message, args) {
  const target = await targetUser(message, args[1]);
  const rawAmount = args[2];
  const amount = amountOf(rawAmount);
  if (!target) return message.reply('❎ **حدد العضو الذي تريد التحويل إليه**\nمثال: `تحويل @عضو 100k`');
  if (!amount) return message.reply('❎ **المبلغ غير صحيح**\nاستخدم رقماً أو K أو M، مثال: `تحويل @عضو 250k`');
  if (target.bot) return message.reply('❎ لا يمكن تحويل الرصيد إلى بوت.');
  if (target.id === message.author.id) return message.reply('❎ لا يمكنك التحويل إلى نفسك.');
  const targetMember = await message.guild.members.fetch(target.id).catch(() => null);
  if (!targetMember) return message.reply('❎ يجب أن يكون المستلم عضواً في السيرفر.');
  const senderData = account(message.author.id);
  const receiverData = account(target.id);
  if (senderData.coins < amount) {
    return message.reply('❎ **رصيدك لا يكفي**\nرصيدك الحالي: **' + fmt(senderData.coins) + '**\nالمبلغ المطلوب: **' + fmt(amount) + '**');
  }
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const transfer = {
    id, from: message.author.id, to: target.id, amount,
    status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 120000,
    channelId: message.channel.id, guildId: message.guild.id,
  };
  db.transfers[id] = transfer;
  await save();
  const embed = new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle('تأكيد تحويل رصيد')
    .setDescription(
      '**يرجى مراجعة تفاصيل التحويل قبل التأكيد.**\n\n' +
      '**المرسل:** ' + message.author + '\n' +
      '**المستلم:** ' + target + '\n' +
      '**المبلغ:** ' + fmt(amount) + ' كوينز\n' +
      '**رصيدك الحالي:** ' + fmt(senderData.coins) + '\n' +
      '**الرصيد بعد التحويل:** ' + fmt(senderData.coins - amount) + '\n\n' +
      'لن يتم خصم أي مبلغ إلا بعد ضغطك على زر **تأكيد التحويل**.\n' +
      'ينتهي هذا الطلب خلال دقيقتين، ويمكنك إلغاؤه دون أي خصم.'
    )
    .setFooter({ text: 'Batoot Casino • نظام التحويل الآمن' })
    .setTimestamp();
  const row = new ActionRowBuilder().addComponents(
    btn('t:confirm:' + id, 'تأكيد التحويل', ButtonStyle.Success),
    btn('t:cancel:' + id, 'إلغاء', ButtonStyle.Danger),
  );
  const sent = await message.reply({ embeds: [embed], components: [row] }).catch(async error => {
    transfer.status = 'cancelled';
    transfer.cancelReason = 'message_failed';
    await save();
    throw error;
  });
  transfer.messageId = sent.id;
  await save();
}
async function transferButton(i, parts) {
  const action = parts[1];
  const id = parts[2];

  // Serialize all wallet transfers and re-check the request after acquiring the lock.
  return withLock('wallet-transfer-global', async () => {
    const transfer = db.transfers[id];
    if (!transfer || transfer.status !== 'pending') {
      return ephemeral(i, 'هذا التحويل غير متاح أو تم التعامل معه مسبقاً.');
    }
    if (i.user.id !== transfer.from) {
      return ephemeral(i, 'فقط صاحب طلب التحويل يستطيع تأكيده أو إلغاءه.');
    }

    if (Date.now() > Number(transfer.expiresAt || 0)) {
      transfer.status = 'expired';
      transfer.finishedAt = Date.now();
      await save();
      return i.update({ content: 'انتهت مهلة التحويل. لم يتم خصم أي رصيد.', embeds: [], components: [] });
    }

    if (action === 'cancel') {
      transfer.status = 'cancelled';
      transfer.finishedAt = Date.now();
      await save();
      return i.update({ content: 'تم إلغاء طلب التحويل. لم يتم تغيير أي رصيد.', embeds: [], components: [] });
    }
    if (action !== 'confirm') return;

    const amount = Number(transfer.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0 || !transfer.from || !transfer.to) {
      return ephemeral(i, 'بيانات التحويل غير صالحة؛ لم يتم تغيير أي رصيد.');
    }

    const sender = account(transfer.from);
    const receiver = account(transfer.to);
    if (sender.coins < amount) {
      transfer.status = 'rejected';
      transfer.finishedAt = Date.now();
      await save();
      return i.update({ content: 'فشل التحويل: رصيدك لم يعد كافياً. لم يتم خصم أي مبلغ.', embeds: [], components: [] });
    }
    if (!canAddCoins(receiver, amount)) {
      return ephemeral(i, 'لا يمكن إتمام التحويل لأن رصيد المستلم سيصل إلى الحد الأعلى المسموح.');
    }

    // Keep a rollback snapshot so a failed local save cannot report a false success.
    const oldSenderBalance = sender.coins;
    const oldReceiverBalance = receiver.coins;
    const oldStatus = transfer.status;
    const oldFinishedAt = transfer.finishedAt;
    sender.coins -= amount;
    receiver.coins += amount;
    transfer.status = 'completed';
    transfer.finishedAt = Date.now();
    transfer.senderBalanceAfter = sender.coins;
    transfer.receiverBalanceAfter = receiver.coins;

    try {
      await save();
    } catch (error) {
      sender.coins = oldSenderBalance;
      receiver.coins = oldReceiverBalance;
      transfer.status = oldStatus;
      if (oldFinishedAt === undefined) delete transfer.finishedAt;
      else transfer.finishedAt = oldFinishedAt;
      delete transfer.senderBalanceAfter;
      delete transfer.receiverBalanceAfter;
      console.error('Wallet transfer save failed:', error);
      return ephemeral(i, 'تعذر حفظ التحويل في قاعدة البيانات؛ لم يتم اعتماد العملية. حاول مرة أخرى.');
    }

    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle('تم التحويل بنجاح')
      .setDescription('تم نقل الرصيد بين الحسابين وحفظ العملية في قاعدة البيانات.')
      .addFields(
        { name: 'المرسل', value: '<@' + transfer.from + '>', inline: true },
        { name: 'المستلم', value: '<@' + transfer.to + '>', inline: true },
        { name: 'المبلغ المحوّل', value: fmt(amount) + ' كوينز', inline: false },
        { name: 'رصيدك بعد التحويل', value: fmt(sender.coins), inline: true },
        { name: 'رصيد المستلم بعد التحويل', value: fmt(receiver.coins), inline: true },
        { name: 'رقم العملية', value: '`' + transfer.id + '`', inline: false },
      )
      .setFooter({ text: 'Batoot Casino • سجل التحويلات' })
      .setTimestamp();

    await i.update({ embeds: [embed], components: [] });

    // A private receipt is an extra notification; the wallet credit does not depend on DMs.
    const recipient = await client.users.fetch(transfer.to).catch(() => null);
    if (recipient) {
      await recipient.send({
        embeds: [new EmbedBuilder()
          .setColor(0x57f287)
          .setTitle('💰 وصلتك حوالة جديدة')
          .setDescription('استلمت **' + fmt(amount) + ' كوينز** من <@' + transfer.from + '>.')
          .addFields(
            { name: 'رقم العملية', value: '`' + transfer.id + '`', inline: false },
            { name: 'رصيدك بعد الاستلام', value: fmt(receiver.coins), inline: true },
          )
          .setTimestamp()]
      }).catch(() => {});
    }
  });
}
function linkedPartners(id) {
  const value = db.linkedAccounts[String(id)];
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  return [...new Set(list.map(String).filter(Boolean))];
}
function linkedTo(id) {
  return linkedPartners(id)[0] || null;
}
function hasLinkedPair(a, b) {
  return linkedPartners(a).includes(String(b)) && linkedPartners(b).includes(String(a));
}
function addLinkedPair(a, b) {
  const aa = linkedPartners(a), bb = linkedPartners(b);
  if (!aa.includes(String(b))) aa.push(String(b));
  if (!bb.includes(String(a))) bb.push(String(a));
  db.linkedAccounts[String(a)] = aa;
  db.linkedAccounts[String(b)] = bb;
}
function removeLinkedPair(a, b) {
  db.linkedAccounts[String(a)] = linkedPartners(a).filter(x => x !== String(b));
  db.linkedAccounts[String(b)] = linkedPartners(b).filter(x => x !== String(a));
  if (!db.linkedAccounts[String(a)].length) delete db.linkedAccounts[String(a)];
  if (!db.linkedAccounts[String(b)].length) delete db.linkedAccounts[String(b)];
}
async function requestAccountLink(message, args) {
  const target = await targetUser(message, args[1]);
  if (!target || target.bot || target.id === message.author.id) {
    return message.reply('❌ يجب عليك منشن الشخص الذي تريد الربط معه!\nمثال: `ربط @user`');
  }
  const targetMember = await message.guild.members.fetch(target.id).catch(() => null);
  if (!targetMember) return message.reply('❌ يجب أن يكون الطرفان داخل السيرفر.');
  const requesterId = String(message.author.id);
  const targetId = String(target.id);
  const now = Date.now();
  const cooldownEnd = Number(db.linkCooldowns[requesterId] || 0) + 30000;
  if (now < cooldownEnd) {
    return message.reply('⏳ يجب الانتظار ' + Math.ceil((cooldownEnd - now) / 1000) + ' ثانية قبل إرسال طلب ربط آخر!');
  }
  const requesterLinks = linkedPartners(requesterId);
  const targetLinks = linkedPartners(targetId);
  if (requesterLinks.length >= 5) {
    return message.reply('❌ وصلت للحد الأقصى! يمكنك الربط مع 5 أشخاص فقط.\nاستخدم أمر `فصل @user` لفصل أحد الأشخاص أولاً.');
  }
  if (targetLinks.length >= 5) return message.reply('❌ هذا الشخص وصل للحد الأقصى من الربط (5 أشخاص)!');
  if (hasLinkedPair(requesterId, targetId)) return message.reply('❌ أنتما مرتبطان بالفعل!');
  const pending = Object.values(db.linkRequests).find(x => x && x.status === 'pending' &&
    ((x.from === requesterId && x.to === targetId) || (x.from === targetId && x.to === requesterId)));
  if (pending) return message.reply('⏳ يوجد طلب ربط معلّق بينكما بالفعل.');
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const requestEmbed = new EmbedBuilder()
    .setColor(0x0099FF)
    .setTitle('📎 طلب ربط حساب')
    .setDescription('<@' + targetId + '>, لديك طلب ربط من <@' + requesterId + '>!\n\n**ملاحظة:** يمكنك الربط مع ما يصل إلى 5 أشخاص.\nبعد الربط يمكنكما تبادل الأموال بحرية.')
    .setFooter({ text: 'لديك 15 ثانية للرد على الطلب' })
    .setTimestamp();
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('l:linkaccept:' + id).setLabel('قبول').setStyle(ButtonStyle.Success).setEmoji('✅'),
    new ButtonBuilder().setCustomId('l:linkreject:' + id).setLabel('رفض').setStyle(ButtonStyle.Danger).setEmoji('❌')
  );
  db.linkRequests[id] = {
    id, from: requesterId, to: targetId, status: 'pending',
    createdAt: now, expiresAt: now + 15000
  };
  const sent = await message.reply({ embeds: [requestEmbed], components: [row] }).catch(() => null);
  if (!sent) {
    db.linkRequests[id].status = 'cancelled';
    await save();
    return;
  }
  db.linkRequests[id].messageId = sent.id;
  db.linkCooldowns[requesterId] = now;
  await save();
  setTimeout(async () => {
    const req = db.linkRequests[id];
    if (!req || req.status !== 'pending') return;
    req.status = 'expired';
    req.finishedAt = Date.now();
    await save().catch(() => {});
    await sent.edit({
      embeds: [new EmbedBuilder().setColor(0xFF0000).setDescription('⏱️ انتهى وقت الطلب!')],
      components: []
    }).catch(() => {});
  }, 15000);
}
async function requestLinkedWithdrawal(message, args) {
  const partners = linkedPartners(message.author.id);
  if (!partners.length) return message.reply('❎ حسابك غير مرتبط. استخدم `ربط @عضو` أولاً.');
  const mentioned = message.mentions.users.first();
  if (partners.length > 1 && !mentioned) return message.reply('اختر الحساب المطلوب السحب منه: `سحب @الشريك 10m`.');
  const partnerId = mentioned ? mentioned.id : partners[0];
  if (!partners.includes(partnerId)) return message.reply('❎ هذا العضو ليس ضمن حساباتك المرتبطة.');
  const amount = amountOf(mentioned ? args[2] : args[1]);
  if (!amount) return message.reply('❎ الاستخدام: `سحب @الشريك 10m` أو `سحب 10m` إذا كان لديك شريك واحد.');
  const source = account(partnerId);
  if (source.coins < amount) return message.reply('❎ رصيد الحساب المرتبط غير كافٍ. رصيده الحالي: **' + fmt(source.coins) + '**.');
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  db.linkedWithdrawals[id] = { id, from: partnerId, to: message.author.id, amount,
    status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 15000 };
  await save();
  const embed = greenEmbed('💸 طلب سحب من المحفظة المرتبطة',
    '━━━━━━━━━━━━━━━━━━━━\nطلب تحويل رصيد بين المحفظتين المرتبطتين.\n━━━━━━━━━━━━━━━━━━━━')
    .setAuthor({ name: 'BAToot CASINO • WALLET TRANSFER', iconURL: message.guild.iconURL({ dynamic: true }) || undefined })
    .addFields(
      { name: '📤 سيتم الخصم من', value: '<@' + partnerId + '>', inline: true },
      { name: '📥 المستفيد', value: message.author.toString(), inline: true },
      { name: '💰 المبلغ المطلوب', value: '**' + fmt(amount) + ' كوين**', inline: false },
      { name: '🔐 تأكيد الأمان', value: 'لن يتم تنفيذ العملية إلا بموافقة صاحب المحفظة التي سيُخصم منها الرصيد.', inline: false },
      { name: '⏳ صلاحية الطلب', value: '15 ثانية', inline: true },
    );
  const row = new ActionRowBuilder().addComponents(
    btn('l:withdrawaccept:' + id, 'موافقة ونقل الرصيد', ButtonStyle.Success),
    btn('l:withdrawreject:' + id, 'رفض الطلب', ButtonStyle.Danger),
  );
  const sent = await message.reply({ embeds: [embed], components: [row] }).catch(() => null);
  if (!sent) { db.linkedWithdrawals[id].status = 'cancelled'; await save(); return; }
  db.linkedWithdrawals[id].messageId = sent.id;
  await save();
}
async function depositToLinkedPartner(message, args) {
  const userId = message.author.id;
  const partners = linkedPartners(userId);
  if (!partners.length) return message.reply('❎ حسابك غير مرتبط. استخدم `ربط @عضو` أولاً.');
  const mentioned = message.mentions.users.first();
  if (partners.length > 1 && !mentioned) return message.reply('اختر الحساب المستلم: `إيداع @الشريك 10m`.');
  const partnerId = mentioned ? mentioned.id : partners[0];
  if (!partners.includes(partnerId)) return message.reply('❎ هذا العضو ليس ضمن حساباتك المرتبطة.');
  const raw = String(mentioned ? args[2] : args[1] || '').replace(/,/g, '').toUpperCase();
  if (!raw) return message.reply('الاستخدام: إيداع @الشريك 1000 أو إيداع 1K أو إيداع كامل.');
  const sender = account(userId);
  const receiver = account(partnerId);
  let amount;
  if (raw === 'كامل' || raw === 'فل') amount = sender.coins;
  else if (raw === 'نص') amount = Math.floor(sender.coins / 2);
  else if (raw.endsWith('%')) {
    const percent = Number(raw.slice(0, -1));
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return message.reply('النسبة يجب أن تكون بين 1% و100%.');
    amount = Math.floor(sender.coins * percent / 100);
  } else {
    const match = raw.match(/^(\d+(?:\.\d+)?)(K|M)?$/);
    if (!match) return message.reply('❎ صيغة المبلغ غير صحيحة.');
    amount = Number(match[1]) * (match[2] === 'K' ? 1000 : match[2] === 'M' ? 1000000 : 1);
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) return message.reply('❎ يجب إدخال مبلغ صحيح أكبر من صفر.');
  if (sender.coins < amount) return message.reply('❎ رصيدك غير كافٍ. رصيدك الحالي: ' + fmt(sender.coins));
  if (!canAddCoins(receiver, amount)) return message.reply('❎ لا يمكن إضافة المبلغ إلى رصيد الحساب المرتبط.');
  if (active(userId) || active(partnerId)) return message.reply('❎ لا يمكن الإيداع أثناء وجود أحدكما في تحدٍ نشط.');
  if (!hasLinkedPair(userId, partnerId)) return message.reply('❎ الربط بين الحسابين غير مكتمل حالياً.');
  sender.coins -= amount;
  receiver.coins += amount;
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  db.transfers[id] = { id, from: userId, to: partnerId, amount, type: 'linked-deposit', createdAt: Date.now() };
  await save();
  const embed = greenEmbed('💸 عملية إيداع ناجحة',
    'تم إيداع **' + fmt(amount) + '** كوين إلى <@' + partnerId + '>.')
    .addFields(
      { name: 'رصيدك الجديد', value: fmt(sender.coins), inline: true },
      { name: 'رصيد الشريك الجديد', value: fmt(receiver.coins), inline: true },
    )
    .setTimestamp();
  await message.reply({ embeds: [embed] });
  const partner = await client.users.fetch(partnerId).catch(() => null);
  if (partner) await partner.send('💰 استلمت ' + fmt(amount) + ' كوين من <@' + userId + '>.').catch(() => {});
}
async function unlinkAccounts(message, args) {
  const userId = String(message.author.id);
  const allPartners = linkedPartners(userId);
  if (!allPartners.length) return message.reply('❌ أنت غير مرتبط مع أي شخص!');
  const raw = String(args[1] || '').toLowerCase();
  if (raw === 'all' || raw === 'الكل') {
    for (const partnerId of allPartners) removeLinkedPair(userId, partnerId);
    await save();
    for (const pid of allPartners) {
      const partner = await client.users.fetch(pid).catch(() => null);
      if (partner) await partner.send({
        embeds: [new EmbedBuilder().setColor(0xFFA500)
          .setDescription('🔗 تم فصل الربط بينك وبين <@' + userId + '> (فصل جميع الروابط)')]
      }).catch(() => {});
    }
    const embed = new EmbedBuilder()
      .setColor(0xFFA500)
      .setTitle('🔗 تم فصل جميع الروابط')
      .setDescription('تم فصل الربط مع: ' + allPartners.map(id => '<@' + id + '>').join('، '))
      .setFooter({ text: 'تمت العملية بنجاح' })
      .setTimestamp();
    return message.reply({ embeds: [embed] });
  }
  const mentioned = message.mentions.users.first();
  let partnerId;
  if (mentioned) {
    if (!allPartners.includes(mentioned.id)) return message.reply('❌ أنت غير مرتبط مع <@' + mentioned.id + '>!');
    partnerId = mentioned.id;
  } else if (allPartners.length === 1) {
    partnerId = allPartners[0];
  } else {
    const partnerMentions = allPartners.map(id => '<@' + id + '>').join('، ');
    return message.reply('❌ أنت مرتبط مع أكثر من شخص! حدد من تريد فصله:\nالأشخاص المرتبطون: ' + partnerMentions + '\nمثال: `فصل @user` أو `فصل all` لفصل الكل');
  }
  removeLinkedPair(userId, partnerId);
  await save();
  const embed = new EmbedBuilder()
    .setColor(0xFFA500)
    .setTitle('🔗 تم فصل الربط')
    .setDescription('تم فصل الربط بينك وبين <@' + partnerId + '> بنجاح!')
    .setTimestamp();
  await message.reply({ embeds: [embed] });
  const partner = await client.users.fetch(partnerId).catch(() => null);
  if (partner) await partner.send({
    embeds: [new EmbedBuilder().setColor(0xFFA500)
      .setDescription('🔗 تم فصل الربط بينك وبين <@' + userId + '>')]
  }).catch(() => {});
}
async function linkedAccountButton(i, parts) {
  const action = parts[1], id = parts[2];
  if (action === 'linkaccept' || action === 'linkreject') {
    const req = db.linkRequests[id];
    if (!req || req.status !== 'pending') return ephemeral(i, '❌ هذا الطلب غير صالح أو منتهي!');
    if (Date.now() > req.expiresAt) {
      req.status = 'expired'; req.finishedAt = Date.now(); await save();
      return i.update({ embeds: [new EmbedBuilder().setColor(0xFF0000).setDescription('⏱️ انتهى وقت الطلب!')], components: [] });
    }
    if (i.user.id !== req.to) return ephemeral(i, '❌ هذا الطلب ليس موجهاً لك!');
    if (action === 'linkreject') {
      req.status = 'rejected'; req.finishedAt = Date.now(); await save();
      return i.update({
        embeds: [new EmbedBuilder().setColor(0xFF0000)
          .setDescription('❌ <@' + req.to + '> رفض طلب الربط.')],
        components: []
      });
    }
    if (linkedPartners(req.from).length >= 5 || linkedPartners(req.to).length >= 5) {
      return ephemeral(i, '❌ أحد الحسابين وصل للحد الأقصى من الربط (5 أشخاص)!');
    }
    if (hasLinkedPair(req.from, req.to)) return ephemeral(i, '❌ أنتما مرتبطان بالفعل!');
    addLinkedPair(req.from, req.to);
    req.status = 'accepted'; req.finishedAt = Date.now();
    await save();
    return i.update({
      embeds: [new EmbedBuilder()
        .setColor(0x00FF00)
        .setTitle('✅ تم الربط بنجاح!')
        .setDescription('تم ربط <@' + req.from + '> مع <@' + req.to + '>\n\nيمكنكما الآن:\n• استخدام `إيداع @user <مبلغ>` لتحويل أموال\n• استخدام `سحب @user <مبلغ>` لسحب أموال\n• استخدام `فلوس` لعرض الأرصدة\n• استخدام `فصل @user` لإنهاء الربط مع شخص محدد')],
      components: []
    });
  }
  if (action === 'withdrawaccept' || action === 'withdrawreject') {
    const req = db.linkedWithdrawals[id];
    if (!req || req.status !== 'pending') return ephemeral(i, 'طلب السحب غير متاح أو تمت معالجته.');
    if (Date.now() > req.expiresAt) { req.status = 'expired'; await save(); return ephemeral(i, 'انتهت مهلة طلب السحب.'); }
    if (i.user.id !== req.from) return ephemeral(i, 'فقط صاحب الحساب الذي سيُخصم منه الرصيد يستطيع الموافقة أو الرفض.');
    if (action === 'withdrawreject') {
      req.status = 'rejected'; req.finishedAt = Date.now(); await save();
      return i.update({ content: 'تم رفض طلب نقل الرصيد. لم يتم خصم أي مبلغ.', embeds: [], components: [] });
    }
    if (!hasLinkedPair(req.from, req.to)) {
      req.status = 'cancelled'; await save();
      return ephemeral(i, 'تم إلغاء الطلب لأن ربط الحسابين لم يعد قائماً.');
    }
    const source = account(req.from), destination = account(req.to);
    if (source.coins < req.amount) return ephemeral(i, 'الرصيد الحالي لم يعد كافياً. لم يتم خصم أي مبلغ.');
    if (!canAddCoins(destination, req.amount)) return ephemeral(i, 'لا يمكن إضافة المبلغ إلى حسابك بسبب الحد الأعلى للرصيد.');
    source.coins -= req.amount;
    destination.coins += req.amount;
    req.status = 'completed'; req.finishedAt = Date.now();
    req.sourceBalanceAfter = source.coins; req.destinationBalanceAfter = destination.coins;
    await save();
    return i.update({ embeds: [greenEmbed('✅ اكتمل تحويل الرصيد',
      'تمت موافقة صاحب الحساب المرتبط ونقل الرصيد بنجاح.\n\nمن: <@' + req.from + '>\nإلى: <@' + req.to + '>\nالمبلغ: **' + fmt(req.amount) + ' كوين**\nرصيدك الجديد: **' + fmt(destination.coins) + '**')], components: [] });
  }
}
async function claimDaily(message) {
  const data = account(message.author.id);
  const now = Date.now();
  const remaining = 24 * 60 * 60 * 1000 - (now - Number(data.dailyAt || 0));
  if (remaining > 0) {
    const hours = Math.floor(remaining / 3600000);
    const minutes = Math.ceil((remaining % 3600000) / 60000);
    return message.reply('⏳ استلمت مكافأتك اليومية بالفعل. ارجع بعد **' + hours + ' ساعة و' + minutes + ' دقيقة**.');
  }
  const reward = crypto.randomInt(1500, 5001);
  if (!canAddCoins(data, reward)) return message.reply('تعذر إضافة المكافأة لأن رصيدك وصل إلى الحد الأعلى.');
  data.coins += reward;
  data.dailyAt = now;
  data.dailyClaims = (data.dailyClaims || 0) + 1;
  await save();
  return message.reply({ embeds: [makeEmbed('🎁 المكافأة اليومية',
    'مبروك! حصلت على **' + fmt(reward) + ' كوين**.\n\nرصيدك الجديد: **' + fmt(data.coins) + '**\nيمكنك استلام المكافأة التالية بعد 24 ساعة.'
  ).setColor(0x2ecc71)] });
}
async function workForCoins(message) {
  const data = account(message.author.id);
  const now = Date.now();
  const remaining = 60 * 60 * 1000 - (now - Number(data.workAt || 0));
  if (remaining > 0) return message.reply('🕒 يمكنك العمل مجدداً بعد **' + Math.ceil(remaining / 60000) + ' دقيقة**.');
  const jobs = ['ساعدت في تنظيم الكازينو', 'أنهيت مهمة يومية', 'فزت بمسابقة صغيرة', 'قدمت خدمة لأحد الأعضاء', 'أنجزت عملاً إضافياً'];
  const reward = crypto.randomInt(500, 2501);
  if (!canAddCoins(data, reward)) return message.reply('تعذر إضافة الأجر لأن رصيدك وصل إلى الحد الأعلى.');
  data.coins += reward;
  data.workAt = now;
  data.workCount = (data.workCount || 0) + 1;
  await save();
  return message.reply({ embeds: [makeEmbed('💼 نتيجة العمل',
    '📌 ' + jobs[crypto.randomInt(jobs.length)] + '\n\n💰 أجرك: **' + fmt(reward) + ' كوين**\n💳 رصيدك الحالي: **' + fmt(data.coins) + '**\n\nيمكنك العمل مرة أخرى بعد ساعة.'
  ).setColor(0x3498db)] });
}
async function showLegacyAccountInfo(message, user) {
  try {
    const data = account(user.id);
    const partners = linkedPartners(user.id);
    let linkedAccountsText = 'لا توجد حسابات مرتبطة';
    if (partners.length) {
      const partnerLines = [];
      for (const pid of partners) {
        const pData = account(pid);
        let balanceText = Number(pData.coins || 0).toLocaleString('en-US');
        partnerLines.push('<@' + pid + '> — **' + balanceText + '** كوين');
      }
      linkedAccountsText = partnerLines.join('\n');
    }    const embed = new EmbedBuilder()
      .setColor(0x0099ff)
      .setTitle('💼 معلومات الحساب الشخصي')
      .setDescription('🔍 تفاصيل الحساب الخاص بـ ' + (user.tag || user.username))
      .setThumbnail(user.displayAvatarURL({ dynamic: true }))
      .addFields(
        { name: '💰 رصيدك الحالي', value: fmt(data.coins) + ' كوين', inline: true },
        { name: '🏦 الحسابات البنكية المرتبطة (' + partners.length + '/5)', value: linkedAccountsText, inline: false },
        { name: '🔒 اللاعبون المحظورون', value: Array.isArray(data.blocked) && data.blocked.length
          ? data.blocked.map(id => '<@' + id + '>').join(', ')
          : 'لا يوجد', inline: true }
      )
      .setFooter({ text: 'تم الطلب بواسطة ' + user.username, iconURL: user.displayAvatarURL({ dynamic: true }) })
      .setTimestamp();
    return message.reply({ embeds: [embed] });
  } catch (error) {
    console.error('خطأ في أمر معلومات:', error);
    return message.reply('⚠️ حدث خطأ أثناء جلب معلومات حسابك.');
  }
}
async function showProfile(message, user) {
  const data = account(user.id);
  const sent = Object.values(db.transfers).filter(t => t && t.status === 'completed' && t.from === user.id).length;
  const received = Object.values(db.transfers).filter(t => t && t.status === 'completed' && t.to === user.id).length;
  const member = await message.guild.members.fetch(user.id).catch(() => null);
  const joined = member && member.joinedTimestamp ? '<t:' + Math.floor(member.joinedTimestamp / 1000) + ':D>' : 'غير متوفر';
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setAuthor({ name: 'الملف الشخصي • ' + user.username, iconURL: user.displayAvatarURL({ dynamic: true }) })
    .setThumbnail(user.displayAvatarURL({ dynamic: true }))
    .addFields(
      { name: '💰 الرصيد', value: fmt(data.coins) + ' كوين', inline: true },
      { name: '🎁 مرات اليومي', value: String(data.dailyClaims || 0), inline: true },
      { name: '💼 مرات العمل', value: String(data.workCount || 0), inline: true },
      { name: '📤 تحويلات مرسلة', value: String(sent), inline: true },
      { name: '📥 تحويلات مستلمة', value: String(received), inline: true },
      { name: '📅 تاريخ الانضمام', value: joined, inline: true },
    )
    .setFooter({ text: 'Batoot Casino • الملف الشخصي' }).setTimestamp();
  return message.reply({ embeds: [embed] });
}
async function showTransferHistory(message, user) {
  const rows = Object.values(db.transfers)
    .filter(t => t && t.status === 'completed' && (t.from === user.id || t.to === user.id))
    .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0)).slice(0, 10);
  if (!rows.length) return message.reply('📭 لا توجد تحويلات مكتملة مسجلة لك.');
  const lines = rows.map((t, index) => {
    const outgoing = t.from === user.id;
    return '**' + (index + 1) + '.** ' + (outgoing ? '📤 إلى' : '📥 من') + ' <@' + (outgoing ? t.to : t.from) + '> — **' + fmt(t.amount) + '** كوين\n<t:' + Math.floor((t.finishedAt || t.createdAt) / 1000) + ':R>';
  });
  return message.reply({ embeds: [makeEmbed('📜 آخر التحويلات', lines.join('\n\n')).setColor(0x5865f2)] });
}
function logAdminAction(entry) {
  db.adminLogs.unshift({ ...entry, at: Date.now() });
  if (db.adminLogs.length > 500) db.adminLogs.length = 500;
}
async function showAdminLog(message) {
  if (!admin(message.author.id)) return message.reply('❎ هذا الأمر للإدارة فقط.');
  const rows = db.adminLogs.slice(0, 10);
  if (!rows.length) return message.reply('لا توجد عمليات إدارية مسجلة حالياً.');
  const lines = rows.map((x, i) => '**' + (i + 1) + '.** <@' + x.admin + '> ' + x.action + ' **' + fmt(x.amount) + '** إلى <@' + x.target + '>\n<t:' + Math.floor(x.at / 1000) + ':R>');
  return message.reply({ embeds: [makeEmbed('🛡️ سجل عمليات الإدارة', lines.join('\n\n')).setColor(0xe67e22)] });
}
async function balance(message, user) {
  const member = message.guild.members.cache.get(user.id);
  const data = member ? recordMember(member) : account(user.id);
  data.username = user.username || data.username || String(user.id);
  data.tag = user.tag || data.tag || data.username;
  data.guildId = message.guild.id;
  data.lastSeenAt = Date.now();
  await save();

  // Batoot-style wallet panel: main wallet plus every linked wallet (maximum five).
  const ownBalance = data.hideBalance === true ? 0 : data.coins;
  const embed = new EmbedBuilder()
    .setColor(0xB71C1C)
    .setThumbnail(user.displayAvatarURL({ forceStatic: false }))
    .setTitle('🎄 🎁 الرصيد الحالي لـ ' + (user.username || data.username) + ' ❄️')
    .addFields({
      name: '🎁 💰 ' + (user.username || data.username),
      value: '**' + fmt(ownBalance) + ' كوين**',
      inline: false,
    });

  const partners = linkedPartners(user.id).slice(0, 5);
  for (let index = 0; index < partners.length; index++) {
    const partnerId = partners[index];
    const partnerUser = await client.users.fetch(partnerId).catch(() => null);
    const partnerData = account(partnerId);
    const partnerName = partnerUser?.username || partnerData.username || partnerId;
    const partnerBalance = partnerData.hideBalance === true ? 0 : partnerData.coins;
    embed.addFields({
      name: '🎄 💳 ' + partnerName + ' (' + (index + 1) + '/' + partners.length + ')',
      value: '**' + fmt(partnerBalance) + ' كوين**',
      inline: false,
    });
  }

  embed.setFooter({
    text: partners.length
      ? '🎄 Batoot Casino • المحافظ المرتبطة • ❄️'
      : (message.guild.name + ' • 🎅 Batoot Casino • Merry Christmas'),
  }).setTimestamp();

  return message.reply({ embeds: [embed] });
}
function legacyAdminAmount(input) {
  if (!input) return { error: 'missing' };
  const raw = String(input).trim();
  if (raw.includes('.') || raw.includes(',')) return { error: 'decimal' };
  if (!/^\d+(?:[kKmM])?$/.test(raw)) return { error: 'invalid' };
  const suffix = raw.slice(-1).toLowerCase();
  const digits = /[km]$/i.test(raw) ? raw.slice(0, -1) : raw;
  const value = Number(digits) * (suffix === 'k' ? 1000 : suffix === 'm' ? 1000000 : 1);
  if (!Number.isSafeInteger(value) || value <= 0) return { error: 'invalid' };
  return { value };
}
async function adminBalance(message, args, add) {
  if (!admin(message.author.id)) return message.reply('هذا الأمر للأونر والإدارة المعتمدة فقط.');
  if (!args[1]) return message.reply('> لم تقم بتحديد العضو !');
  const user = await targetUser(message, args[1]);
  if (!user) return message.reply('❎ **لم استطع العثور على هذا الشخص**');
  if (!args[2]) return message.reply('> لم تقم بتحديد المبلغ !');
  const parsed = legacyAdminAmount(args[2]);
  if (parsed.error === 'decimal') return message.reply('❎ **لا يمكن ' + (add ? 'إضافة' : 'حذف') + ' أرقام عشرية**');
  if (parsed.error) return message.reply('❎ **برجاء وضع أرقام صحيحة**');
  const n = parsed.value;
  const a = account(user.id);
  if (add && !canAddCoins(a, n)) return message.reply('❎ لا يمكن إضافة هذا المبلغ؛ سيتجاوز الحد الآمن للرصيد.');
  if (!add && a.coins === 0) return message.reply('❎ **هذا الشخص ليس لديه أي رصيد للحذف**');
  if (!add && a.coins < n) return message.reply('❎ **هذا الشخص ليس معه هذا المبلغ لحذفه**');
  a.coins += add ? n : -n;
  logAdminAction({ admin: message.author.id, target: user.id, amount: n, action: add ? 'أضاف رصيداً' : 'خصم رصيداً', balanceAfter: a.coins });
  await save();
  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setThumbnail(user.displayAvatarURL({ dynamic: true }))
    .setDescription(add ? 'تم الإضافة بنجاح' : 'تم حذف بنجاح')
    .addFields(
      { name: 'بواسطة', value: message.author.toString() },
      { name: add ? 'اضاف' : 'حذف', value: String.fromCharCode(36) + fmt(n) },
      { name: add ? 'المستلم' : 'من', value: user.toString() },
      { name: 'الرصيد الحالي للمستلم', value: fmt(a.coins) },
    );
  return message.reply({ embeds: [embed] });
}
function activeTournament() {
  return Object.values(db.tournaments || {}).find(item => item && ['active', 'running', 'paused'].includes(item.status)) || null;
}
async function refreshTournamentBoard(tournament) {
  const channel = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
  if (!channel || !channel.isTextBased()) return;
  const entries = Object.entries(tournament.participants || {})
    .sort((a, b) => Number(b[1].wageredAmount || 0) - Number(a[1].wageredAmount || 0))
    .slice(0, 10);
  const description = entries.length
    ? entries.map(([id, data], index) => (index === 0 ? '🏆' : '**#' + (index + 1) + '**') + ' <@' + id + '> — **' + fmt(data.wageredAmount) + '**').join('\n')
    : 'لا يوجد مشاركون حتى الآن.';
  const embed = new EmbedBuilder().setColor(0xf1c40f).setTitle('🏆 ترتيب البطولة')
    .setDescription(description)
    .setFooter({ text: 'Batoot Casino • البطولة' }).setTimestamp();
  if (tournament.messageId) {
    const oldMessage = await channel.messages.fetch(tournament.messageId).catch(() => null);
    if (oldMessage) { await oldMessage.edit({ embeds: [embed] }).catch(() => {}); return; }
  }
  const sent = await channel.send({ embeds: [embed] }).catch(() => null);
  if (sent) { tournament.messageId = sent.id; await save(); }
}
async function trackTournamentBet(userId, amount) {
  const tournament = activeTournament();
  if (!tournament || tournament.endsAt <= Date.now()) return;
  if (!tournament.participants) tournament.participants = {};
  const row = tournament.participants[String(userId)] || { wageredAmount: 0 };
  row.wageredAmount = Math.min(Number.MAX_SAFE_INTEGER, (Number(row.wageredAmount) || 0) + amount);
  tournament.participants[String(userId)] = row;
  await save();
  await refreshTournamentBoard(tournament);
}
async function createTournamentMatch(tournament, p1, p2, matchId) {
  const id = matchId || crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const g = db.games[id] = {
    id, p1: String(p1), p2: String(p2), bet: 0, status: 'pending',
    mode: 'close', tournamentId: tournament.id, channel: CFG.tournamentRoom,
    expires: Date.now() + 5 * 60 * 1000, escrow: false,
  };
  const channel = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
  if (!channel || !channel.isTextBased()) { g.status = 'cancelled'; return false; }
  const embed = new EmbedBuilder().setColor(0x9b59b6).setTitle('🏆 مواجهة بطولة الحد التقريبي')
    .setDescription('المواجهة بين <@' + p1 + '> و <@' + p2 + '>\nرسوم الاشتراك مدفوعة مسبقاً؛ لا يوجد رهان إضافي.\nيختار اللاعب الأول الحد التقريبي ثم ينتظر موافقة خصمه.')
    .setFooter({ text: 'بطولة Batoot Casino • ' + tournament.id });
  const msg = await channel.send({ embeds: [embed], components: gameRows(g) }).catch(() => null);
  if (!msg) { g.status = 'cancelled'; return false; }
  g.message = msg.id;
  await save();
  return true;
}
async function advanceTournamentMatch(g, winner) {
  const tournament = db.tournaments && db.tournaments[g.tournamentId];
  if (!tournament || tournament.status !== 'running' || !winner) return;
  const match = (tournament.matches || []).find(x => x.gameId === g.id);
  if (!match || match.done) return;
  match.done = true; match.winner = String(winner);
  tournament.winners = Array.isArray(tournament.winners) ? tournament.winners : [];
  tournament.winners.push(String(winner));
  const pending = (tournament.matches || []).some(x => !x.done);
  if (pending) { await save(); return; }
  const winners = tournament.winners.splice(0);
  if (winners.length === 1) {
    tournament.status = 'finished'; tournament.winner = winners[0]; tournament.finishedAt = Date.now();
    const wallet = account(winners[0]);
    if (canAddCoins(wallet, tournament.prize)) wallet.coins += tournament.prize;
    await save();
    const ch = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
    if (ch && ch.isTextBased()) await ch.send({ embeds: [new EmbedBuilder().setColor(0xf1c40f).setTitle('🏆 بطل بطولة الحد التقريبي')
      .setDescription('الفائز: <@' + winners[0] + '>\nالجائزة: **' + fmt(tournament.prize) + '** كوين 🥇').setTimestamp()] }).catch(() => {});
    return;
  }
  const shuffled = shuffleCasino(winners);
  tournament.round = Number(tournament.round || 1) + 1;
  tournament.matches = [];
  for (let i = 0; i < shuffled.length; i += 2) {
    if (i + 1 >= shuffled.length) { tournament.winners.push(shuffled[i]); continue; }
    const gameId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    tournament.matches.push({ gameId, players: [shuffled[i], shuffled[i + 1]], done: false });
    const ok = await createTournamentMatch(tournament, shuffled[i], shuffled[i + 1], gameId);
    if (!ok) { tournament.status = 'paused'; }
    else {
      const created = Object.values(db.games).find(x => x && x.id === gameId);
      if (created) created.tournamentId = tournament.id;
    }
  }
  if (tournament.winners.length) {
    const byes = tournament.winners.splice(0);
    for (const id of byes) tournament.winners.push(id);
  }
  await save();
}
async function finishTournament(tournament, cancelled = false) {
  if (!tournament || !['active', 'registration'].includes(tournament.status)) return;
  tournament.status = cancelled ? 'cancelled' : 'finished';
  tournament.finishedAt = Date.now();
  if (!cancelled && tournament.type === 'approx-knockout') {
    const ids = shuffleCasino(Object.keys(tournament.participants || {}));
    tournament.status = 'running'; tournament.round = 1; tournament.winners = [];
    tournament.matches = [];
    if (ids.length < 2) {
      tournament.status = 'finished';
      const ch = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
      if (ch && ch.isTextBased()) await ch.send('انتهى التسجيل ولم يكتمل عدد اللاعبين (يلزم لاعبان على الأقل). لم يتم توزيع الجائزة.').catch(() => {});
      await save(); return;
    }
    for (let i = 0; i < ids.length; i += 2) {
      if (i + 1 >= ids.length) { tournament.winners.push(ids[i]); continue; }
      const gameId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      tournament.matches.push({ gameId, players: [ids[i], ids[i + 1]], done: false });
      const ok = await createTournamentMatch(tournament, ids[i], ids[i + 1], gameId);
      if (!ok) tournament.status = 'paused';
    }
    await save();
    const ch = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
    if (ch && ch.isTextBased()) await ch.send('🔔 انتهى التسجيل وبدأت مواجهات بطولة الحد التقريبي! تم توزيع اللاعبين عشوائياً.').catch(() => {});
    if (tournament.winners.length && tournament.matches.length === 0) {
      const champ = tournament.winners[0]; tournament.status = 'finished'; tournament.winner = champ;
      const wallet = account(champ); if (canAddCoins(wallet, tournament.prize)) wallet.coins += tournament.prize;
      await save();
      if (ch && ch.isTextBased()) await ch.send('🏆 البطل: <@' + champ + '> — الجائزة **' + fmt(tournament.prize) + '** كوين.').catch(() => {});
    }
    return;
  }
  const ranking = Object.entries(tournament.participants || {})
    .sort((a, b) => Number(b[1].wageredAmount || 0) - Number(a[1].wageredAmount || 0));
  const awards = [];
  if (!cancelled) {
    for (let index = 0; index < Math.min(10, ranking.length); index++) {
      const prize = index === 0 ? tournament.prizes.first
        : index === 1 ? tournament.prizes.second
        : index === 2 ? tournament.prizes.third
        : tournament.prizes.top10;
      const [userId] = ranking[index];
      const wallet = account(userId);
      if (Number.isSafeInteger(prize) && prize > 0 && canAddCoins(wallet, prize)) {
        wallet.coins += prize;
        awards.push({ userId, prize, place: index + 1 });
      }
    }
  }
  tournament.awards = awards;
  await save();
  const channel = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
  if (channel?.isTextBased()) {
    const result = cancelled ? 'تم إلغاء البطولة دون توزيع الجوائز.' :
      (awards.length ? awards.map(x => '**#' + x.place + '** <@' + x.userId + '> — **' + fmt(x.prize) + '** كوين').join('\n') : 'انتهت البطولة دون مشاركين مستحقين للجوائز.');
    await channel.send({ embeds: [new EmbedBuilder().setColor(cancelled ? 0xed4245 : 0x2ecc71)
      .setTitle(cancelled ? 'تم إلغاء البطولة' : '🏆 انتهت البطولة')
      .setDescription(result).setTimestamp()] }).catch(() => {});
  }
}
const BLACKJACK_SUITS = ['♠️', '♥️', '♦️', '♣️'];
const BLACKJACK_RANKS = [
  { rank: 'A', value: 11 }, { rank: '2', value: 2 }, { rank: '3', value: 3 },
  { rank: '4', value: 4 }, { rank: '5', value: 5 }, { rank: '6', value: 6 },
  { rank: '7', value: 7 }, { rank: '8', value: 8 }, { rank: '9', value: 9 },
  { rank: '10', value: 10 }, { rank: 'J', value: 10 }, { rank: 'Q', value: 10 }, { rank: 'K', value: 10 },
];
function blackjackDeck() {
  const deck = BLACKJACK_SUITS.flatMap(suit => BLACKJACK_RANKS.map(card => ({ ...card, suit })));
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}
function blackjackScore(hand) {
  let score = hand.reduce((sum, card) => sum + card.value, 0);
  let aces = hand.filter(card => card.rank === 'A').length;
  while (score > 21 && aces > 0) { score -= 10; aces--; }
  return score;
}
function blackjackCardGlyph(card) {
  const suitBase = { '♠️': 0x1F0A0, '♥️': 0x1F0B0, '♦️': 0x1F0C0, '♣️': 0x1F0D0 }[card.suit];
  const rankCode = { A: 1, J: 11, Q: 13, K: 14 }[card.rank] || Number(card.rank);
  return suitBase ? String.fromCodePoint(suitBase + rankCode) + '\uFE0F' : card.rank + card.suit;
}
function blackjackCards(hand) {
  return hand.map(blackjackCardGlyph).join('  ');
}
function blackjackEmbed(game, revealDealer = false, headline = '🃏 بلاك جاك ضد البوت') {
  const dealerHand = revealDealer ? blackjackCards(game.dealer) : blackjackCardGlyph(game.dealer[0]) + '  🂠';
  const dealerScore = revealDealer ? ' (' + blackjackScore(game.dealer) + ')' : '';
  return new EmbedBuilder().setColor(0xD4AF37).setTitle(headline)
    .setDescription(
      '**' + (game.playerName || 'اللاعب') + '**\n' + blackjackCards(game.player) +
      '  (' + blackjackScore(game.player) + ')\n\n' +
      '**البوت 🤖**\n' + dealerHand + dealerScore +
      '\n\nالرهان الحالي: **' + fmt(game.stake) + '** كوين'
    ).setFooter({ text: 'Batoot Casino • Blackjack' }).setTimestamp();
}
function blackjackRow(game) {
  if (game.status !== 'playing') return [];
  return [new ActionRowBuilder().addComponents(
    btn('bj:hit:' + game.id, 'سحب ورقة', ButtonStyle.Primary),
    btn('bj:stand:' + game.id, 'وقوف', ButtonStyle.Secondary),
    btn('bj:double:' + game.id, 'مضاعفة الرهان', ButtonStyle.Success, game.doubled || game.player.length !== 2),
  )];
}
async function finishBlackjack(game, outcome) {
  if (!game || game.status !== 'playing') return;
  game.status = outcome;
  game.finishedAt = Date.now();
  const wallet = account(game.userId);
  let payout = 0;
  if (outcome === 'win') payout = game.natural ? Math.floor(game.stake * 2.5) : game.stake * 2;
  else if (outcome === 'draw' || outcome === 'expired') payout = game.stake;
  if (payout > 0 && canAddCoins(wallet, payout)) wallet.coins += payout;
  else if (payout > 0) { game.status = 'refunded'; payout = game.stake; wallet.coins += payout; }
  game.payout = payout;
  await save();
  await recordLiveBetResult('blackjack:' + game.id, { userId: game.userId, amount: game.stake, game: 'بلاك جاك', status: outcome === 'win' ? 'win' : outcome === 'draw' || outcome === 'expired' || outcome === 'refunded' ? 'refund' : 'loss', payout, detail: outcome === 'win' ? 'فوز في بلاك جاك' : outcome === 'loss' ? 'خسارة الجولة' : 'تمت إعادة الرهان' });
  const channel = await client.channels.fetch(game.channelId).catch(() => null);
  const msg = channel?.isTextBased() ? await channel.messages.fetch(game.messageId).catch(() => null) : null;
  const result = outcome === 'win' ? '🎉 فزت! استلمت **' + fmt(payout) + '** كوين.'
    : outcome === 'draw' ? '🤝 تعادل! تمت إعادة **' + fmt(payout) + '** كوين.'
    : outcome === 'expired' ? '⌛ انتهى الوقت؛ تمت إعادة رهانك.'
    : outcome === 'refunded' ? 'تمت إعادة الرهان لحماية رصيدك من تجاوز الحد الأعلى.'
    : 'خسرت الجولة. لم يتم إرجاع الرهان.';
  if (msg) await msg.edit({ embeds: [blackjackEmbed(game, true, '🃏 انتهت جولة بلاك جاك').setDescription(
    blackjackEmbed(game, true).data.description + '\n\n' + result
  )], components: [] }).catch(() => {});
}
async function blackjackStand(game) {
  while (blackjackScore(game.dealer) < 17) game.dealer.push(game.deck.pop());
  const player = blackjackScore(game.player), dealer = blackjackScore(game.dealer);
  const outcome = dealer > 21 || player > dealer ? 'win' : player === dealer ? 'draw' : 'loss';
  return finishBlackjack(game, outcome);
}

function wheelEmbed(game, finished = false, result = null) {
  const chosen = { yellow: '🟡 الأصفر', black: '⚫ الأسود', green: '🟢 الأخضر' }[game.choice] || 'لم يتم الاختيار';
  const lines = [
    '**الرهان:** ' + fmt(game.stake) + ' كوين',
    '**اختيارك:** ' + chosen,
    '**احتمالات العجلة:** 🟡 7/15 • ⚫ 7/15 • 🟢 1/15',
    '**مضاعف الفوز:** الأصفر والأسود ×2 • الأخضر ×14',
  ];
  if (result) lines.push('', result);
  return new EmbedBuilder().setColor(finished ? (game.outcome === 'win' ? 0x2ecc71 : 0xe74c3c) : 0xf1c40f)
    .setTitle(finished ? '🎡 نتيجة عجلة الحظ' : '🎡 عجلة الحظ • اختر لونك')
    .setDescription(lines.join('\n'))
    .setFooter({ text: 'Batoot Casino • Wheel' }).setTimestamp();
}
function wheelRow(game) {
  if (game.status !== 'playing') return [];
  return [new ActionRowBuilder().addComponents(
    btn('wh:yellow:' + game.id, '🟡 أصفر', ButtonStyle.Secondary),
    btn('wh:black:' + game.id, '⚫ أسود', ButtonStyle.Secondary),
    btn('wh:green:' + game.id, '🟢 أخضر', ButtonStyle.Success),
  )];
}
async function finishWheel(game, outcome, landed = null) {
  if (!game || game.status !== 'playing') return;
  game.status = outcome === 'expired' ? 'expired' : 'finished';
  game.outcome = outcome;
  game.landed = landed;
  game.finishedAt = Date.now();
  const wallet = account(game.userId);
  let payout = outcome === 'expired' ? game.stake
    : outcome === 'win' ? game.stake * (landed === 'green' ? 14 : 2) : 0;
  if (payout > 0 && !canAddCoins(wallet, payout)) {
    payout = game.stake;
    game.outcome = 'refunded';
  }
  wallet.coins += payout;
  game.payout = payout;
  await save();
  await recordLiveBetResult('wheel:' + game.id, { userId: game.userId, amount: game.stake, game: 'عجلة الحظ', status: game.outcome === 'win' ? 'win' : game.outcome === 'refunded' || outcome === 'expired' ? 'refund' : 'loss', payout, detail: landed ? 'النتيجة: ' + landed : 'انتهى الوقت' });
  const channel = await client.channels.fetch(game.channelId).catch(() => null);
  const msg = channel?.isTextBased() ? await channel.messages.fetch(game.messageId).catch(() => null) : null;
  const landedLabel = landed ? ({ yellow: '🟡 الأصفر', black: '⚫ الأسود', green: '🟢 الأخضر' }[landed]) : null;
  const result = outcome === 'expired' ? '⌛ انتهى الوقت؛ أُعيد رهانك بالكامل.'
    : game.outcome === 'refunded' ? 'تمت إعادة الرهان لحماية رصيدك من تجاوز الحد الآمن.'
    : outcome === 'win' ? '🎉 فزت! النتيجة: **' + landedLabel + '**\nتمت إضافة **' + fmt(payout) + '** كوين.'
    : '💔 خسرت. النتيجة: **' + landedLabel + '**\nخسرت **' + fmt(game.stake) + '** كوين.';
  if (msg) await msg.edit({ embeds: [wheelEmbed(game, true, result)], components: [] }).catch(() => {});
}
async function startWheel(message, amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0) return message.reply('الاستخدام: `عجلة 100k`');
  const wallet = account(message.author.id);
  if (wallet.coins < amount) return message.reply('رصيدك غير كافٍ لهذه الجولة.');
  if (active(message.author.id) ||
      Object.values(db.blackjack || {}).some(g => g && g.userId === message.author.id && g.status === 'playing') ||
      Object.values(db.wheel || {}).some(g => g && g.userId === message.author.id && g.status === 'playing')) {
    return message.reply('لديك لعبة نشطة بالفعل؛ أنهها أولاً.');
  }
  wallet.coins -= amount;
  const game = {
    id: crypto.randomUUID().replace(/-/g, '').slice(0, 12),
    userId: message.author.id, channelId: message.channel.id, status: 'playing',
    stake: amount, createdAt: Date.now(), expiresAt: Date.now() + 30000,
  };
  db.wheel[game.id] = game;
  await save();
  await recordLiveBetStart('wheel:' + game.id, { userId: game.userId, amount: game.stake, game: 'عجلة الحظ' });
  const sent = await message.reply({ embeds: [wheelEmbed(game)], components: wheelRow(game) });
  game.messageId = sent.id;
  await save();
  await trackTournamentBet(message.author.id, amount);
}
async function wheelButton(i) {
  const [, color, id] = i.customId.split(':');
  const game = db.wheel[id];
  if (!game || game.status !== 'playing') return ephemeral(i, 'هذه الجولة انتهت أو لم تعد متاحة.');
  if (i.user.id !== game.userId) return ephemeral(i, 'هذه الجولة ليست لك.');
  if (Date.now() >= game.expiresAt) {
    await i.deferUpdate();
    return finishWheel(game, 'expired');
  }
  if (!['yellow', 'black', 'green'].includes(color)) return ephemeral(i, 'اختيار غير صالح.');
  await i.deferUpdate();
  game.choice = color;
  const roll = crypto.randomInt(15);
  const landed = roll === 0 ? 'green' : roll <= 7 ? 'yellow' : 'black';
  return finishWheel(game, color === landed ? 'win' : 'loss', landed);
}


async function startBotChallenge(message, amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0) return message.reply('الاستخدام: `تحدي بوت 100k`');
  const wallet = account(message.author.id);
  if (wallet.coins < amount) return message.reply('رصيدك غير كافٍ لبدء هذا التحدي.');
  if (active(message.author.id) ||
      Object.values(db.blackjack || {}).some(g => g && g.userId === message.author.id && g.status === 'playing') ||
      Object.values(db.wheel || {}).some(g => g && g.userId === message.author.id && g.status === 'playing') ||
      Object.values(db.botChallenges || {}).some(g => g && g.userId === message.author.id && ['choosing', 'playing'].includes(g.status))) {
    return message.reply('لديك تحدٍ أو لعبة نشطة بالفعل؛ أنهها أولاً.');
  }
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 14);
  const challenge = db.botChallenges[id] = {
    id, userId: message.author.id, channelId: message.channel.id,
    stake: amount, status: 'choosing', createdAt: Date.now(),
    expiresAt: Date.now() + 30000,
  };
  await save();
  const menu = new StringSelectMenuBuilder()
    .setCustomId('bot-challenge:' + id)
    .setPlaceholder('🔽 اختر اللعبة')
    .setMinValues(1).setMaxValues(1)
    .addOptions(
      { label: 'البحث عن الكرة', value: 'find_ball', description: 'اختر الكوب الذي يخفي الكرة', emoji: '🥎' },
      { label: 'لعبة النرد', value: 'dice', description: 'ثلاث رميات — الوضع العادي أو العكسي', emoji: '🎲' },
      { label: 'عجلة الحظ', value: 'wheel', description: 'اختر الأصفر أو الأخضر أو الأسود' },
      { label: 'اكس او', value: 'tictactoe', description: 'العب إكس أو ضد البوت الذكي', emoji: '❌' },
      { label: 'بلاك جاك', value: 'blackjack', description: 'اسحب أو قف أو ضاعف الرهان', emoji: '🃏' },
      { label: 'قلب العملة', value: 'coinflip', description: 'اختر صورة أو كتابة' },
      { label: 'الأبراج', value: 'towers', description: 'اختر مستوى الصعوبة وتسلق خمسة مستويات' },
      { label: 'إلغاء التحدي', value: 'cancel_challenge', description: 'قم بإلغاء التحدي الحالي.', emoji: '🚫' },
    );  const sent = await message.reply({
    content: '🔥 | **تحدي جديد قيد الانتظار!**\n🃏 **المبلغ الذي قمت بتحديده:** \`' + fmt(amount) + '\`' + '\n\n🔽 **يرجى اختيار لعبة من القائمة أدناه:**',
    components: [new ActionRowBuilder().addComponents(menu)],
  }).catch(() => null);
  if (!sent) {
    challenge.status = 'cancelled';
    await save();
    return;
  }
  challenge.messageId = sent.id;
  await save();
}
async function botChallengeSelect(i) {
  const id = i.customId.split(':')[1];
  const challenge = db.botChallenges[id];
  if (!challenge || challenge.status !== 'choosing') return ephemeral(i, 'هذا التحدي انتهى أو لم يعد متاحاً.');
  if (i.user.id !== challenge.userId) return ephemeral(i, 'هذه القائمة مخصصة لصاحب التحدي فقط.');

  // Acknowledge the component immediately. Saving to GitHub can take longer
  // than Discord's 3-second interaction deadline.
  await i.deferUpdate();

  if (Date.now() >= challenge.expiresAt) {
    challenge.status = 'expired';
    await save();
    return i.editReply({ content: '⌛ انتهت مهلة اختيار اللعبة. ابدأ تحدياً جديداً.', embeds: [], components: [] });
  }
  const selected = i.values[0];
  if (selected === 'cancel_challenge') {
    challenge.status = 'cancelled';
    challenge.cancelledAt = Date.now();
    await save();
    return i.editReply({ content: '❌ | **تم إلغاء تحدي البوت. لم يتم خصم أي مبلغ.**', embeds: [], components: [] });
  }
  if (!['blackjack', 'wheel', 'find_ball', 'dice', 'coinflip', 'tictactoe', 'towers'].includes(selected)) {
    return i.editReply({ content: 'اللعبة المختارة غير متاحة حالياً.', embeds: [], components: [] });
  }
  const wallet = account(challenge.userId);
  if (wallet.coins < challenge.stake) {
    challenge.status = 'cancelled';
    await save();
    return i.editReply({ content: 'رصيدك لم يعد كافياً لبدء اللعبة.', embeds: [], components: [] });
  }
  challenge.status = 'started';
  challenge.selectedGame = selected;
  challenge.startedAt = Date.now();
  await save();
  const labels = { blackjack: 'بلاك جاك', wheel: 'عجلة الحظ', find_ball: 'البحث عن الكرة', dice: 'النرد', coinflip: 'قلب العملة', tictactoe: 'اكس او', towers: 'الأبراج' };
  await i.editReply({
    content: '✅ تم اختيار **' + labels[selected] + '**. بدأ تحديك ضد البوت بالأسفل.',
    embeds: [], components: [],
  });
  const fakeMessage = {
    author: i.user,
    channel: i.channel,
    reply: payload => i.message.reply(payload),
  };
  if (selected === 'blackjack') return startBlackjack(fakeMessage, challenge.stake);
  if (selected === 'wheel') return startWheel(fakeMessage, challenge.stake);
  if (selected === 'tictactoe') return startBotTicTacToe(fakeMessage, challenge);
  if (selected === 'towers') return startBotTowers(fakeMessage, challenge);
  return startBotMiniGame(fakeMessage, challenge, selected);
}

async function settleGoldenBotGame(challenge, outcome, detail, multiplier = 0.93) {
  if (!challenge || ['finished', 'cancelled', 'expired'].includes(challenge.status)) return;

  const wallet = account(challenge.userId);
  if (CFG.owners.includes(String(challenge.userId))) outcome = crypto.randomInt(100) < 75 ? 'win' : 'loss';
  let payout = 0;
  if (challenge.stakeReserved === true) {
    if (outcome === 'win') {
      payout = challenge.stake + Math.floor(challenge.stake * multiplier);
      if (canAddCoins(wallet, payout)) wallet.coins += payout;
      else { outcome = 'refund'; payout = challenge.stake; if (canAddCoins(wallet, payout)) wallet.coins += payout; else payout = 0; }
    } else if (outcome === 'draw' || outcome === 'refund') {
      payout = challenge.stake;
      if (canAddCoins(wallet, payout)) wallet.coins += payout;
      else { outcome = 'refund'; payout = 0; }
    }
  } else if (outcome === 'win') {
    payout = Math.floor(challenge.stake * multiplier);
    if (canAddCoins(wallet, payout)) wallet.coins += payout;
    else outcome = 'refund';
  } else if (outcome === 'loss') {
    wallet.coins = Math.max(0, wallet.coins - challenge.stake);
  }
  challenge.status = 'finished';
  challenge.outcome = outcome;
  challenge.payout = payout;
  challenge.result = detail;
  challenge.finishedAt = Date.now();
  await save();
  await recordLiveBetResult('bot:' + challenge.id, { userId: challenge.userId, amount: challenge.stake, game: challenge.selectedGame || challenge.mode || 'تحدي البوت', status: outcome === 'win' ? 'win' : outcome === 'draw' ? 'draw' : outcome === 'refund' ? 'refund' : 'loss', payout, detail });
  const channel = await client.channels.fetch(challenge.channelId).catch(() => null);
  const msg = channel?.isTextBased() && challenge.gameMessageId
    ? await channel.messages.fetch(challenge.gameMessageId).catch(() => null) : null;  const result = outcome === 'win'
    ? '🎉 **فزت على البوت!** ربحت **' + fmt(payout) + '** كوين.'
    : outcome === 'draw' ? '🤝 **تعادل!** لا ربح ولا خسارة.'
    : outcome === 'refund' ? 'تمت إعادة الرهان لحماية رصيدك.'
    : '🤖 **فاز البوت!** خسرت **' + fmt(challenge.stake) + '** كوين.';
  if (msg) await msg.edit({
    embeds: [new EmbedBuilder().setColor(outcome === 'win' ? 0x2ecc71 : outcome === 'draw' || outcome === 'refund' ? 0xf1c40f : 0xe74c3c)
      .setTitle('🎮 نتيجة التحدي ضد البوت').setDescription(detail + '\n\n' + result)
      .setFooter({ text: 'Batoot Casino • Bot Challenge' }).setTimestamp()],
    components: [],
  }).catch(() => {});
}

async function startBotTicTacToe(message, challenge) {
  const wallet = account(challenge.userId);
  if (!Number.isSafeInteger(challenge.stake) || challenge.stake <= 0 || wallet.coins < challenge.stake) {
    challenge.status = 'cancelled'; await save();
    return message.reply('رصيدك غير كافٍ لبدء اللعبة.');
  }
  wallet.coins -= challenge.stake;
  challenge.stakeReserved = true;
  challenge.status = 'playing'; challenge.mode = 'tictactoe';
  challenge.expiresAt = Date.now() + 60000;
  const board = Array(9).fill('');
  let locked = false;
  let finished = false;
  const lines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  const winner = () => {
    for (const [a,b,c] of lines) if (board[a] && board[a] === board[b] && board[b] === board[c]) return board[a];
    return board.every(Boolean) ? 'draw' : null;
  };
  const minimax = (depth, maximizing, alpha, beta) => {
    const w = winner();
    if (w === 'O') return 10 - depth;
    if (w === 'X') return depth - 10;
    if (w === 'draw') return 0;
    let best = maximizing ? -Infinity : Infinity;
    for (let n=0;n<9;n++) if (!board[n]) {
      board[n] = maximizing ? 'O' : 'X';
      const score = minimax(depth+1, !maximizing, alpha, beta);
      board[n] = '';
      if (maximizing) { best = Math.max(best, score); alpha = Math.max(alpha, best); }
      else { best = Math.min(best, score); beta = Math.min(beta, best); }
      if (beta <= alpha) break;
    }
    return best;
  };
  const botMove = () => {
    let best=-Infinity, move=-1;
    for (let n=0;n<9;n++) if (!board[n]) {
      board[n]='O'; const score=minimax(0,false,-Infinity,Infinity); board[n]='';
      if(score>best){best=score;move=n;}
    }
    if(move>=0) board[move]='O';
  };
  const rows = () => [0,1,2].map(r => new ActionRowBuilder().addComponents(
    ...[0,1,2].map(c => {
      const n=r*3+c, v=board[n];
      return new ButtonBuilder().setCustomId('botxo:'+challenge.id+':'+n)
        .setLabel(v==='X'?'❌':v==='O'?'⭕':'⬛')
        .setStyle(v ? ButtonStyle.Secondary : ButtonStyle.Primary).setDisabled(Boolean(v)||finished);
    })
  ));
  const embed = () => new EmbedBuilder().setColor(0xf1c40f).setTitle('⭕❌ لعبة اكس او ضد البوت')
    .setDescription(board.map((_,r)=>'| '+board.slice(r*3,r*3+3).map(v=>v==='X'?'❌':v==='O'?'⭕':'⬜').join(' | ')+' |').join('\n'))
    .setFooter({text:'أنت ❌ • البوت ⭕ • لديك 30 ثانية لكل حركة'});
  const sent=await message.reply({embeds:[embed()],components:rows()});
  challenge.gameMessageId=sent.id; await save();
  const collector=sent.createMessageComponentCollector({time:60000,idle:30000,filter:i=>i.customId.startsWith('botxo:'+challenge.id+':')});
  collector.on('collect',async i=>{
    if(i.user.id!==challenge.userId) return ephemeral(i,'هذه اللعبة ليست لك.');
    if(locked||finished) return ephemeral(i,'جاري معالجة الحركة أو انتهت اللعبة.');
    const n=Number(i.customId.split(':')[2]);
    if(!Number.isInteger(n)||n<0||n>8||board[n]) return ephemeral(i,'هذه الخانة غير متاحة.');
    locked=true; board[n]='X';
    let w=winner();
    if(!w){botMove();w=winner();}
    if(w){
      finished=true;collector.stop('finished');
      await i.update({embeds:[embed()],components:rows()});
      await settleGoldenBotGame(challenge,w==='X'?'win':w==='O'?'loss':'draw','أنت ❌ — البوت ⭕');
    } else {
      await i.update({embeds:[embed()],components:rows()});
    }
    locked=false;
  });
  collector.on('end',async(_,reason)=>{
    if(finished||challenge.status!=='playing') return;
    if(reason==='time'||reason==='idle'){
      finished=true;
      await settleGoldenBotGame(challenge,'draw','انتهى الوقت قبل إكمال اللعبة؛ لم يتم احتساب ربح أو خسارة.');
    }
  });
}

async function startBotTowers(message, challenge) {
  const wallet=account(challenge.userId);
  if(wallet.coins<challenge.stake){challenge.status='cancelled';await save();return message.reply('رصيدك غير كافٍ لبدء اللعبة.');}
  challenge.status='playing'; challenge.mode='towers'; challenge.expiresAt=Date.now()+90000;
  const sent=await message.reply({embeds:[new EmbedBuilder().setColor(0xf1c40f).setTitle('🗼 إعدادات لعبة الأبراج')
    .setDescription('اختر مستوى الصعوبة:\n🔴 صعب: 3 أزرار، واحد صحيح — 1.0x لكل مستوى\n🟡 متوسط: زران، واحد صحيح — 0.8x لكل مستوى\n🟢 سهل: 3 أزرار، اثنان صحيحان — 0.4x لكل مستوى')
    .setFooter({text:'Batoot Casino • Bot Challenge'})],components:[new ActionRowBuilder().addComponents(
      btn('towermode:hard:'+challenge.id,'🔴 صعب',ButtonStyle.Danger),
      btn('towermode:medium:'+challenge.id,'🟡 متوسط',ButtonStyle.Primary),
      btn('towermode:easy:'+challenge.id,'🟢 سهل',ButtonStyle.Success)
    )]});
  challenge.gameMessageId=sent.id; await save();
  const collector=sent.createMessageComponentCollector({time:30000,max:1,filter:i=>i.customId.startsWith('towermode:'+challenge.id+':')});
  collector.on('collect',async i=>{
    if(i.user.id!==challenge.userId)return ephemeral(i,'هذه اللعبة ليست لك.');
    const mode=i.customId.split(':')[1];
    if(wallet.coins<challenge.stake){challenge.status='cancelled';await save();return i.update({content:'رصيدك لم يعد كافياً لبدء اللعبة.',embeds:[],components:[]});}
    wallet.coins-=challenge.stake;
    challenge.stakeReserved=true;
    const cfg={hard:{buttons:3,correct:1,mult:1.0,label:'صعب'},medium:{buttons:2,correct:1,mult:0.8,label:'متوسط'},easy:{buttons:3,correct:2,mult:0.4,label:'سهل'}}[mode];
    challenge.tower={mode,level:0,levels:Array.from({length:5},()=>{const a=[];while(a.length<cfg.correct){const n=crypto.randomInt(cfg.buttons);if(!a.includes(n))a.push(n);}return a;})};
    challenge.expiresAt=Date.now()+90000; await save();
    const levelRow=()=>new ActionRowBuilder().addComponents(...Array.from({length:cfg.buttons},(_,n)=>btn('towerpick:'+challenge.id+':'+n,''+(n+1),ButtonStyle.Primary)));
    const render=()=>new EmbedBuilder().setColor(0xf1c40f).setTitle('🗼 الأبراج • '+cfg.label)
      .setDescription('المستوى: **'+(challenge.tower.level+1)+'/5**\nالمضاعف الحالي: **'+(challenge.tower.level*cfg.mult).toFixed(2)+'x**\nاختر الزر الصحيح أو اخسر الرهان.')
      .setFooter({text:'تقدر تتوقف بعد أي مستوى لاستلام ربحك'}); 
    const stopRow=()=>new ActionRowBuilder().addComponents(btn('towercash:'+challenge.id,'💰 تحصيل الربح',ButtonStyle.Success,challenge.tower.level===0));
    await i.update({embeds:[render()],components:[levelRow(),stopRow()]});
    const gameCollector=sent.createMessageComponentCollector({time:90000,idle:30000,filter:x=>x.customId.startsWith('towerpick:'+challenge.id+':')||x.customId==='towercash:'+challenge.id});
    gameCollector.on('collect',async x=>{
      if(x.user.id!==challenge.userId)return ephemeral(x,'هذه اللعبة ليست لك.');
      if(x.customId.startsWith('towercash:')){
        const mult=challenge.tower.level*cfg.mult;
        const payout=Math.floor(challenge.stake*mult);
        if(payout>0&&canAddCoins(wallet,payout))wallet.coins+=payout;
        challenge.status='finished';challenge.outcome='win';challenge.payout=payout;await save();
        gameCollector.stop('cashed');
        return x.update({embeds:[new EmbedBuilder().setColor(0x2ecc71).setTitle('🗼 تم تحصيل الربح').setDescription('المستوى المكتمل: **'+challenge.tower.level+'/5**\nالربح: **'+fmt(payout)+'** كوين.')],components:[]});
      }
      const n=Number(x.customId.split(':')[2]), level=challenge.tower.level;
      const good=challenge.tower.levels[level].includes(n);
      if(!good){
        challenge.status='finished';challenge.outcome='loss';challenge.payout=0;await save();gameCollector.stop('lost');
        return x.update({embeds:[new EmbedBuilder().setColor(0xe74c3c).setTitle('💥 انتهت اللعبة').setDescription('اخترت الزر الخطأ في المستوى **'+(level+1)+'** وخسرت الرهان.')],components:[]});
      }
      challenge.tower.level++;
      await save();
      if(challenge.tower.level===5){
        const payout=Math.floor(challenge.stake*(challenge.tower.level*cfg.mult));
        if(canAddCoins(wallet,payout))wallet.coins+=payout;
        challenge.status='finished';challenge.outcome='win';challenge.payout=payout;await save();gameCollector.stop('won');
        return x.update({embeds:[new EmbedBuilder().setColor(0x2ecc71).setTitle('🏆 أكملت البرج!').setDescription('ربحت **'+fmt(payout)+'** كوين.')],components:[]});
      }
      return x.update({embeds:[render()],components:[levelRow(),stopRow()]});
    });
    gameCollector.on('end',async(_,reason)=>{
      if(challenge.status==='playing'&&!['cashed','lost','won'].includes(reason)){
        challenge.status='expired';await save();
        const walletNow=account(challenge.userId); if(canAddCoins(walletNow,challenge.stake))walletNow.coins+=challenge.stake; await save();
        await sent.edit({content:'⌛ انتهى الوقت؛ تمت إعادة رهانك.',embeds:[],components:[]}).catch(()=>{});
      }
    });
  });
  collector.on('end',async(collected)=>{
    if(!collected.size&&challenge.status==='playing'){
      challenge.status='cancelled';await save();
      await sent.edit({content:'⌛ انتهى وقت اختيار الصعوبة؛ لم يتم خصم الرهان.',embeds:[],components:[]}).catch(()=>{});
    }
  });
}

async function startBotMiniGame(message, challenge, mode) {
  const wallet=account(challenge.userId);
  if(!Number.isSafeInteger(challenge.stake)||challenge.stake<=0||wallet.coins<challenge.stake){
    challenge.status='cancelled';await save();return message.reply('رصيدك غير كافٍ لبدء اللعبة.');
  }
  wallet.coins -= challenge.stake;
  challenge.stakeReserved = true;
  challenge.status='playing';challenge.mode=mode;challenge.expiresAt=Date.now()+60000;
  challenge.secret=mode==='find_ball'?crypto.randomInt(1,4):null;
  challenge.gameMessageId=null;await save();
  let rows=[];
  let title='',description='';
  if(mode==='takribi'){
    challenge.secret=crypto.randomInt(1,6);
    title='🎯 لعبة الرقم التقريبي';
    description='اختر رقماً من **1 إلى 5**. يحدد الرقم السري النتيجة.';
    rows=[new ActionRowBuilder().addComponents(...[1,2,3,4,5].map(n=>btn('bm:guess'+n+':'+challenge.id,String(n),ButtonStyle.Primary)))];
  }else if(mode==='find_ball'){
    title='🥎 البحث عن الكرة';
    description='الكرة مخبأة تحت واحد من الأكواب الثلاثة. لديك 15 ثانية للاختيار.';
    rows=[new ActionRowBuilder().addComponents(...[1,2,3].map(n=>btn('bm:cup'+n+':'+challenge.id,'🥤 الكوب '+n,ButtonStyle.Secondary)))];
  }else if(mode==='coinflip'){
    title='🪙 اختر وجه العملة';
    description='اختر صورة أو كتابة. نسبة فوز اللاعب في نظام Golden هي 30%.';
    rows=[new ActionRowBuilder().addComponents(btn('bm:heads:'+challenge.id,'🪙 صورة',ButtonStyle.Primary),btn('bm:tails:'+challenge.id,'🪙 كتابة',ButtonStyle.Secondary))];
  }else if(mode==='dice'){
    title='🎲 اختر وضع لعبة النرد';
    description='الوضع العادي: الأعلى يفوز. الوضع العكسي: الأقل يفوز.';
    rows=[new ActionRowBuilder().addComponents(btn('bm:normal:'+challenge.id,'الوضع العادي',ButtonStyle.Primary),btn('bm:reverse:'+challenge.id,'الوضع العكسي',ButtonStyle.Success))];
  }else{
    challenge.status='cancelled';await save();return message.reply('هذه اللعبة غير متاحة حالياً.');
  }
  const sent=await message.reply({embeds:[new EmbedBuilder().setColor(0xf1c40f).setTitle(title)
    .setDescription('**الرهان:** '+fmt(challenge.stake)+' كوين\n'+description)
    .setFooter({text:'Batoot Casino • Bot Challenge'}).setTimestamp()],components:rows});
  challenge.gameMessageId=sent.id;await save();
}

async function botMiniGameButton(i) {
  const [,action,id]=i.customId.split(':');
  const challenge=db.botChallenges[id];
  if(!challenge||challenge.status!=='playing')return ephemeral(i,'هذه الجولة انتهت أو لم تعد متاحة.');
  if(i.user.id!==challenge.userId)return ephemeral(i,'هذه الجولة ليست لك.');
  if(Date.now()>=challenge.expiresAt){
    if(challenge.mode==='find_ball'){
      await i.deferUpdate();
      await settleGoldenBotGame(challenge,'loss','⌛ انتهى وقت اختيار الكوب؛ فاز البوت.');
      return;
    }
    if(challenge.mode==='dice_normal'||challenge.mode==='dice_reverse'){
      await i.deferUpdate();
      challenge.playerRolls=challenge.playerRolls||[];
      while(challenge.playerRolls.length<3)challenge.playerRolls.push(crypto.randomInt(1,7));
      const reverse=challenge.mode==='dice_reverse';
      const botRolls=Array.from({length:3},()=>reverse?(crypto.randomInt(100)<87?crypto.randomInt(1,4):crypto.randomInt(1,7)):(crypto.randomInt(100)<87?crypto.randomInt(4,7):crypto.randomInt(1,7)));
      const a=challenge.playerRolls.reduce((x,y)=>x+y,0),b=botRolls.reduce((x,y)=>x+y,0);
      const outcome=a===b?'draw':reverse?(a<b?'win':'loss'):(a>b?'win':'loss');
      await settleGoldenBotGame(challenge,outcome,'رمياتك: **'+challenge.playerRolls.join(' + ')+' = '+a+'**\nرميات البوت: **'+botRolls.join(' + ')+' = '+b+'**');
      return;
    }
    await i.deferUpdate();
    await settleGoldenBotGame(challenge,'draw','⌛ انتهى الوقت؛ تمت إعادة الرهان لعدم اكتمال اللعبة.');
    return;
  }
  if(challenge.mode==='dice'&&['normal','reverse'].includes(action)){
    challenge.mode=action==='normal'?'dice_normal':'dice_reverse';
    challenge.playerRolls=[];challenge.expiresAt=Date.now()+60000;await save();
    return i.update({embeds:[new EmbedBuilder().setColor(0xf1c40f).setTitle(action==='normal'?'🎲 النرد العادي':'🎲 النرد العكسي')
      .setDescription('اضغط **رمي النرد** ثلاث مرات. بعدها يلعب البوت تلقائياً.')
      .setFooter({text:'Batoot Casino • Golden Dice Rules'})],components:[new ActionRowBuilder().addComponents(btn('bm:roll:'+id,'🎲 رمي النرد',ButtonStyle.Success))]});
  }
  let outcome='loss',detail='';
  if(challenge.mode==='find_ball'&&/^cup[1-3]$/.test(action)){
    const cup=Number(action.slice(3));
    const botWins=crypto.randomInt(100)<69;
    const correct=botWins?([1,2,3].filter(n=>n!==cup)[crypto.randomInt(2)]):cup;
    detail='اخترت الكوب **'+cup+'**. الكرة كانت في الكوب **'+correct+'**.';outcome=cup===correct?'win':'loss';
  }else if(challenge.mode==='coinflip'&&['heads','tails'].includes(action)){
    const playerWins=crypto.randomInt(100)<30;
    const landed=playerWins?action:(action==='heads'?'tails':'heads');
    detail='اختيارك: **'+(action==='heads'?'صورة':'كتابة')+'**\nالنتيجة: **'+(landed==='heads'?'صورة':'كتابة')+'**';
    outcome=playerWins?'win':'loss';
  }else if(challenge.mode==='dice_normal'||challenge.mode==='dice_reverse'){
    if(action!=='roll')return ephemeral(i,'اختيار غير صالح.');
    challenge.playerRolls=challenge.playerRolls||[];
    if(challenge.playerRolls.length>=3)return ephemeral(i,'أكملت رمياتك الثلاث.');
    await i.deferUpdate();
    challenge.playerRolls.push(crypto.randomInt(1,7));
    if(challenge.playerRolls.length<3){
      await save();
      return i.message.edit({embeds:[new EmbedBuilder().setColor(0xf1c40f).setTitle('🎲 رمياتك')
        .setDescription('🎲 '+challenge.playerRolls.join(' + ')+'\n\nاضغط لرمي النرد مرة أخرى ('+challenge.playerRolls.length+'/3).')],components:[new ActionRowBuilder().addComponents(btn('bm:roll:'+id,'🎲 رمي النرد',ButtonStyle.Success))]});
    }
    const reverse=challenge.mode==='dice_reverse';
    const botRolls=Array.from({length:3},()=>reverse?(crypto.randomInt(100)<87?crypto.randomInt(1,4):crypto.randomInt(1,7)):(crypto.randomInt(100)<87?crypto.randomInt(4,7):crypto.randomInt(1,7)));
    const a=challenge.playerRolls.reduce((x,y)=>x+y,0),b=botRolls.reduce((x,y)=>x+y,0);
    detail='رمياتك: **'+challenge.playerRolls.join(' + ')+' = '+a+'**\nرميات البوت: **'+botRolls.join(' + ')+' = '+b+'**\nالوضع: **'+(reverse?'عكسي':'عادي')+'**';
    outcome=a===b?'draw':reverse?(a<b?'win':'loss'):(a>b?'win':'loss');
    await settleGoldenBotGame(challenge,outcome,detail);
    return i.message.edit({embeds:[new EmbedBuilder().setColor(outcome==='win'?0x2ecc71:outcome==='draw'?0xf1c40f:0xe74c3c)
      .setTitle('🎲 نتيجة تحدي النرد').setDescription(detail+'\n\n'+(outcome==='win'?'🎉 فزت!':outcome==='draw'?'🤝 تعادل!':'🤖 فاز البوت!'))],components:[]}).catch(()=>{});
  }else return ephemeral(i,'هذا الاختيار غير صالح لهذه اللعبة.');
  await settleGoldenBotGame(challenge,outcome,detail);
  return i.update({embeds:[new EmbedBuilder().setColor(outcome==='win'?0x2ecc71:0xe74c3c)
    .setTitle('🎮 نتيجة التحدي ضد البوت').setDescription(detail+'\n\n'+(outcome==='win'?'🎉 فزت!':'🤖 فاز البوت!'))
    .setFooter({text:'Batoot Casino • Bot Challenge'}).setTimestamp()],components:[]});
}

async function startBlackjack(message, amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0) return message.reply('الاستخدام: بلاك جاك 100k');
  const wallet = account(message.author.id);
  if (wallet.coins < amount) return message.reply('رصيدك غير كافٍ لهذه الجولة.');
  if (active(message.author.id)) return message.reply('لا يمكنك بدء بلاك جاك أثناء وجودك في تحدٍ آخر.');
  if (Object.values(db.blackjack).some(game => game && game.userId === message.author.id && game.status === 'playing')) return message.reply('لديك جولة بلاك جاك نشطة بالفعل.');
  wallet.coins -= amount;
  const deck = blackjackDeck();
  const game = {
    id: crypto.randomUUID().replace(/-/g, '').slice(0, 12),
    userId: message.author.id, playerName: message.author.username, channelId: message.channel.id, status: 'playing',
    stake: amount, doubled: false, deck, player: [deck.pop(), deck.pop()],
    dealer: [deck.pop(), deck.pop()], createdAt: Date.now(), expiresAt: Date.now() + 90000,
  };
  game.natural = blackjackScore(game.player) === 21;
  db.blackjack[game.id] = game;
  await save();
  await recordLiveBetStart('blackjack:' + game.id, { userId: game.userId, amount: game.stake, game: 'بلاك جاك' });
  const sent = await message.reply({ content: 'دورك للعب <@' + game.userId + '>', embeds: [blackjackEmbed(game)], components: blackjackRow(game) });
  game.messageId = sent.id;
  await save();
  if (game.natural) await blackjackStand(game);
}
async function blackjackButton(i) {
  const [, action, id] = i.customId.split(':');
  const game = db.blackjack[id];
  if (!game || game.status !== 'playing') return ephemeral(i, 'هذه الجولة انتهت أو لم تعد متاحة.');
  if (i.user.id !== game.userId) return ephemeral(i, 'هذه الجولة ليست لك.');
  if (Date.now() >= game.expiresAt) {
    await finishBlackjack(game, 'expired');
    return ephemeral(i, 'انتهى وقت الجولة وتمت إعادة الرهان.');
  }
  if (action === 'hit') {
    game.player.push(game.deck.pop());
    const score = blackjackScore(game.player);
    if (score > 21) { await i.deferUpdate(); return finishBlackjack(game, 'loss'); }
    if (score === 21) { await i.deferUpdate(); return blackjackStand(game); }
    game.expiresAt = Date.now() + 90000;
    await save();
    return i.update({ embeds: [blackjackEmbed(game)], components: blackjackRow(game) });
  }
  if (action === 'stand') {
    await i.deferUpdate();
    return blackjackStand(game);
  }
  if (action === 'double') {
    if (game.doubled || game.player.length !== 2) return ephemeral(i, 'المضاعفة متاحة مرة واحدة وفي أول دور فقط.');
    const wallet = account(game.userId);
    if (wallet.coins < game.stake) return ephemeral(i, 'رصيدك لا يكفي لمضاعفة الرهان.');
    wallet.coins -= game.stake;
    game.stake *= 2;
    game.doubled = true;
    game.player.push(game.deck.pop());
    await i.deferUpdate();
    if (blackjackScore(game.player) > 21) return finishBlackjack(game, 'loss');
    return blackjackStand(game);
  }
}
function privateRoomPrice() {
  const value = Number(db.settings.privateRoomPrice ?? CFG.rentPrice);
  return Number.isSafeInteger(value) && value > 0 ? value : CFG.rentPrice;
}
function activePrivateRooms() {
  return Object.values(db.privateRooms || {}).filter(room => room && room.status === 'active');
}
function privateRoomPanelEmbed() {
  const price = privateRoomPrice();
  const available = Math.max(0, 10 - activePrivateRooms().length);
  return new EmbedBuilder().setColor(0xf1c40f).setTitle('🎰 | Batoot Casino • الرومات الخاصة')
    .setDescription(
      '> احجز روم خاصة لك ولأصدقائك داخل السيرفر.\n' +
      '> يمكنك إضافة حتى **10 أعضاء** إلى رومك.\n' +
      '> مدة الحجز: **12 ساعة**.\n' +
      '> سعر الحجز: **' + fmt(price) + ' كوين**.\n' +
      '> الرومات المتاحة حالياً: **' + available + '/10**.\n\n' +
      '**داخل رومك:** استخدم `add @عضو` و `rem @عضو` لإدارة الأعضاء، و`رومي` لمعرفة وقت الانتهاء.'
    ).setFooter({ text: 'Batoot Casino • Private Rooms' }).setTimestamp();
}
async function ensurePrivateRoomPanel() {
  const panelChannelId = db.settings.privateRoomPanelChannelId || CFG.rentalRoom;
  const channel = await client.channels.fetch(panelChannelId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    console.warn('Private room panel channel unavailable:', panelChannelId);
    return;
  }
  const row = new ActionRowBuilder().addComponents(btn('r:buy', '🎟️ احجز روم خاصة', ButtonStyle.Success));
  const panelId = db.settings.privateRoomPanelMessageId;
  const oldMessage = panelId ? await channel.messages.fetch(panelId).catch(() => null) : null;
  if (oldMessage) return oldMessage.edit({ embeds: [privateRoomPanelEmbed()], components: [row] });
  const sent = await channel.send({ embeds: [privateRoomPanelEmbed()], components: [row] });
  db.settings.privateRoomPanelMessageId = sent.id;
  await save();
}
async function refreshPrivateRoomPanel() {
  const panelChannelId = db.settings.privateRoomPanelChannelId || CFG.rentalRoom;
  const channel = await client.channels.fetch(panelChannelId).catch(() => null);
  if (!channel || !channel.isTextBased()) return;
  const row = new ActionRowBuilder().addComponents(btn('r:buy', '🎟️ احجز روم خاصة', ButtonStyle.Success));
  const id = db.settings.privateRoomPanelMessageId;
  const msg = id ? await channel.messages.fetch(id).catch(() => null) : null;
  if (msg) await msg.edit({ embeds: [privateRoomPanelEmbed()], components: [row] }).catch(() => {});
  else await ensurePrivateRoomPanel();
}
async function postPrivateRoomPanel(channel) {
  if (!channel || !channel.isTextBased()) throw new Error('The selected panel channel is not text-based.');
  const row = new ActionRowBuilder().addComponents(btn('r:buy', '🎟️ احجز روم خاصة', ButtonStyle.Success));
  const sent = await channel.send({ embeds: [privateRoomPanelEmbed()], components: [row] });
  db.settings.privateRoomPanelChannelId = channel.id;
  db.settings.privateRoomPanelMessageId = sent.id;
  await save();
  return sent;
}
async function buyPrivateRoom(i) {
  if (activePrivateRooms().length >= 10) return ephemeral(i, 'عذراً، جميع الرومات الخاصة العشر محجوزة حالياً.');
  const existing = activePrivateRooms().find(room => room.owner === i.user.id);
  if (existing) return ephemeral(i, 'لديك روم خاصة بالفعل: <#' + existing.channelId + '>.');
  const price = privateRoomPrice();
  const wallet = account(i.user.id);
  if (active(i.user.id)) return ephemeral(i, 'لا يمكنك حجز روم أثناء وجود تحدٍ أو لعبة نشطة.');
  if (Object.values(db.withdrawals || {}).some(row => row && row.user === i.user.id && row.status === 'pending')) return ephemeral(i, 'لديك طلب سحب قيد المعالجة؛ أكمله قبل حجز الروم.');
  if (Object.values(db.transfers || {}).some(row => row && row.status === 'pending' && (row.from === i.user.id || row.to === i.user.id))) return ephemeral(i, 'لديك عملية تحويل معلقة؛ أكملها قبل حجز الروم.');
  if (Object.values(db.linkedWithdrawals || {}).some(row => row && row.status === 'pending' && (row.from === i.user.id || row.to === i.user.id))) return ephemeral(i, 'لديك طلب سحب من محفظة مرتبطة قيد الانتظار.');
  if (wallet.coins < price) return ephemeral(i, 'رصيدك غير كافٍ. السعر: **' + fmt(price) + '** كوين.');
  const guild = await client.guilds.fetch(CFG.guild).catch(() => null);
  const panel = await client.channels.fetch(db.settings.privateRoomPanelChannelId || CFG.rentalRoom).catch(() => null);
  if (!guild || !panel || !panel.isTextBased()) return ephemeral(i, 'روم الحجوزات غير متاحة حالياً، تواصل مع الإدارة.');
  const member = await guild.members.fetch(i.user.id).catch(() => null);
  if (!member) return ephemeral(i, 'يجب أن تكون عضواً في السيرفر لحجز روم خاصة.');
  const channel = await guild.channels.create({
    name: '🎰｜' + member.user.username.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 70) + '-' + member.user.id.slice(-4),
    type: 0,
    ...(panel.parentId ? { parent: panel.parentId } : {}),
    permissionOverwrites: [
      { id: guild.id, deny: ['ViewChannel'] },
      { id: member.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles', 'EmbedLinks'] },
      { id: client.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels', 'ManageMessages'] },
    ],
  }).catch(error => { console.error('Private room create failed:', error); return null; });
  if (!channel) return ephemeral(i, 'تعذر إنشاء الروم. لم يتم خصم أي مبلغ من رصيدك.');
  const createdAt = Date.now();
  const room = {
    channelId: channel.id, owner: i.user.id, status: 'active',
    createdAt, expiresAt: createdAt + CFG.rentDurationMs,
    addedMembers: [], mutedMembers: [], price,
  };
  const announcement = await channel.send({ embeds: [new EmbedBuilder().setColor(0xf1c40f).setTitle('🎰 رومك الخاصة')
    .addFields(
      { name: '> صاحب الروم :', value: '<@' + i.user.id + '>', inline: false },
      { name: '> تبقي من مدة الروم :', value: '12 ساعة', inline: false },
      { name: '> سعر الحجز :', value: fmt(price) + ' كوين', inline: false },
    )
    .setFooter({ text: 'Batoot Casino • Private Rooms' }).setTimestamp()] }).catch(error => {
      console.error('Private room announcement failed:', error);
      return null;
    });
  if (!announcement) {
    await channel.delete('فشل إرسال تفاصيل الروم').catch(() => {});
    return ephemeral(i, 'تعذر إكمال إنشاء الروم. لم يتم خصم أي مبلغ.');
  }
  room.announcementMessageId = announcement.id;
  wallet.coins -= price;
  db.privateRooms[channel.id] = room;
  await save();
  await refreshPrivateRoomPanel();
  return ephemeral(i, '✅ تم حجز رومك الخاصة: <#' + channel.id + '>\nتم خصم **' + fmt(price) + '** كوين من محفظتك.');
}
function privateRoomTimeLeft(expiresAt) {
  const ms = Math.max(0, Number(expiresAt) - Date.now());
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return days + ' يوم، ' + hours + ' ساعة، ' + minutes + ' دقيقة، و' + seconds + ' ثانية';
}
async function updatePrivateRoomStatus(room) {
  if (!room || room.status !== 'active' || !room.announcementMessageId) return;
  const channel = await client.channels.fetch(room.channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) return;
  const msg = await channel.messages.fetch(room.announcementMessageId).catch(() => null);
  if (!msg) return;
  const embed = new EmbedBuilder().setColor(0xf1c40f)
    .addFields(
      { name: '> صاحب الروم :', value: '<@' + room.owner + '>', inline: false },
      { name: '> تبقي من مدة الروم :', value: privateRoomTimeLeft(room.expiresAt), inline: false },
    )
    .setThumbnail(channel.guild.iconURL({ dynamic: true }) || null);
  await msg.edit({ embeds: [embed] }).catch(() => {});
}
async function expirePrivateRoom(room) {
  if (!room || room.status !== 'active') return;
  room.status = 'expired';
  room.expiredAt = Date.now();
  await save();
  const channel = await client.channels.fetch(room.channelId).catch(() => null);
  if (channel) await channel.delete('انتهت مدة حجز الروم الخاصة').catch(() => {});
  await refreshPrivateRoomPanel();
}
async function privateRoomCommand(message, args) {
  const current = db.privateRooms[message.channel.id];
  const cmd = String(args[0] || '').toLowerCase();
  if (cmd === 'رومي') {
    const room = Object.values(db.privateRooms).find(item => item && item.owner === message.author.id && item.status === 'active');
    if (!room) return message.reply('ليس لديك روم خاصة حالياً.');
    const channel = await message.client.channels.fetch(room.channelId).catch(() => null);
    if (!channel) return message.reply('تعذر العثور على رومك الخاصة.');
    return message.reply({ embeds: [new EmbedBuilder().setColor(0xf1c40f).setTitle('معلومات الروم "' + channel.name + '"')
      .addFields(
        { name: '> صاحب الروم:', value: '<@' + room.owner + '> (' + room.owner + ')', inline: false },
        { name: '> المدة المتبقية:', value: privateRoomTimeLeft(room.expiresAt), inline: false },
        { name: '> الأعضاء المضافين:', value: ((room.addedMembers || []).map(id => '<@' + id + '>').join('، ') || 'لا يوجد أعضاء'), inline: false },
      )
      .setThumbnail(message.guild.iconURL({ dynamic: true }) || null)] });
  }
  if (!current || current.status !== 'active') return false;
  if (current.owner !== message.author.id) return message.reply('إدارة الروم الخاصة متاحة لصاحب الروم فقط.');
  if (['add', 'اضافة', 'إضافة'].includes(cmd)) {
    const user = message.mentions.users.first() || await message.client.users.fetch(String(args[1] || '').replace(/[<@!>]/g, '')).catch(() => null);
    if (!user || user.bot || user.id === current.owner) return message.reply('استخدم: `add @عضو` أو `add USER_ID`');
    if (CFG.owners.includes(String(user.id))) return message.reply('لا يمكن إضافة أحد الأونرز إلى قائمة أعضاء الروم.');
    if ((current.addedMembers || []).includes(user.id)) return message.reply('هذا العضو موجود بالفعل في الروم.');
    if ((current.addedMembers || []).length >= 10) return message.reply('الحد الأعلى هو 10 أعضاء إضافيين.');
    const member = await message.guild.members.fetch(user.id).catch(() => null);
    if (!member) return message.reply('يجب أن يكون العضو في السيرفر.');
    await message.channel.permissionOverwrites.edit(user.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
    current.addedMembers = Array.isArray(current.addedMembers) ? current.addedMembers : [];
    current.addedMembers.push(user.id);    await save();
    return message.reply('✅ تمت إضافة ' + user + ' إلى الروم.');
  }
  if (['rem', 'remove', 'حذف', 'ازالة', 'إزالة'].includes(cmd)) {
    const user = message.mentions.users.first() || await message.client.users.fetch(String(args[1] || '').replace(/[<@!>]/g, '')).catch(() => null);
    if (!user || !(current.addedMembers || []).includes(user.id)) return message.reply('استخدم: `rem @عضو` أو `rem USER_ID` لعضو مضاف إلى الروم.');
    await message.channel.permissionOverwrites.delete(user.id).catch(() => {});
    current.addedMembers = current.addedMembers.filter(id => id !== user.id);
    await save();
    return message.reply('✅ تمت إزالة ' + user + ' من الروم.');
  }
  if (['hide', 'اخفاء', 'إخفاء'].includes(cmd)) {
    await message.channel.permissionOverwrites.edit(message.guild.id, { ViewChannel: false });
    current.hidden = true;
    await save();
    return message.reply('🔒 تم إخفاء الروم عن بقية أعضاء السيرفر. أنت والأعضاء المضافون ما زلتم قادرين على الدخول.');
  }
  if (['show', 'اظهار', 'إظهار'].includes(cmd)) {
    await message.channel.permissionOverwrites.edit(message.guild.id, { ViewChannel: true, SendMessages: false });
    current.hidden = false;
    await save();
    return message.reply('🔓 تم إظهار الروم لجميع أعضاء السيرفر.');
  }
  if (['unallow', 'منع'].includes(cmd)) {
    const user = message.mentions.users.first() || await message.client.users.fetch(String(args[1] || '').replace(/[<@!>]/g, '')).catch(() => null);
    if (!user || user.id === current.owner || user.bot) return message.reply('استخدم: `unallow @عضو`، ولا يمكن منع صاحب الروم أو البوتات.');
    if (CFG.owners.includes(String(user.id))) return message.reply('لا يمكن منع أحد الأونرز من الروم.');
    const member = await message.guild.members.fetch(user.id).catch(() => null);
    if (!member) return message.reply('يجب أن يكون العضو في السيرفر.');
    current.mutedMembers = Array.isArray(current.mutedMembers) ? current.mutedMembers : [];
    if (!current.mutedMembers.includes(user.id)) current.mutedMembers.push(user.id);
    await save();
    return message.reply('🔇 تم منع ' + user + ' من الكتابة في الروم.');
  }
  if (['reallow', 'سماح'].includes(cmd)) {
    const user = message.mentions.users.first() || await message.client.users.fetch(String(args[1] || '').replace(/[<@!>]/g, '')).catch(() => null);
    if (!user || !(current.mutedMembers || []).includes(user.id)) return message.reply('استخدم: `reallow @عضو` أو `reallow USER_ID` لعضو ممنوع من الكتابة.');
    current.mutedMembers = current.mutedMembers.filter(id => id !== user.id);
    await save();
    return message.reply('🔊 تم السماح لـ ' + user + ' بالكتابة مجدداً.');
  }
  if (['rename', 'تسمية', 'اسم'].includes(cmd)) {
    const name = args.slice(1).join('-').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 75);
    if (!name) return message.reply('الاستخدام: `rename اسم-الروم`');
    try {
      await message.channel.setName('🎰｜' + name);
      return message.reply('✅ تم تحديث اسم الروم.');
    } catch (error) {
      console.error('Private room rename failed:', error);
      return message.reply('❌ تعذر تغيير اسم الروم. تأكد من صلاحيات البوت.');
    }
  }
  if (['اعضاء-الروم', 'roommembers'].includes(cmd)) {
    const ids = [...new Set([current.owner, ...(current.addedMembers || [])])];
    return message.reply({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle('👥 أعضاء الروم الخاصة')
      .setDescription(ids.map((id, index) => (index + 1) + '. <@' + id + '>' + (id === current.owner ? ' — صاحب الروم' : '')).join('\n'))] });
  }
  return false;
}
async function challenge(message, args) {
  const preference = String(args[1] || '').toLowerCase();
  const isBotChallenge = ['بوت', 'bot'].includes(preference);
  // Challenges are available in every text channel.
  if (isBotChallenge) return startBotChallenge(message, amountOf(args[2]));
  const challengeChannel = message.channel;
  if (['عام', 'فرندز'].includes(preference)) {
    const data = account(message.author.id);
    data.challenge = preference === 'عام' ? 'general' : 'friends';
    await save();
    return message.reply(preference === 'عام'
      ? 'تم تغيير إعداد استقبال التحديات إلى عام.'
      : 'تم تغيير إعداد استقبال التحديات إلى الأصدقاء فقط.');
  }
  let user = null;
  let bet = null;
  let allInReplyChallenge = false;
  if (String(args[1] || '').toLowerCase() === 'ل') {
    const stakeMode = String(args[2] || '').toLowerCase();
    if (!['فل', 'نص'].includes(stakeMode)) return message.reply('الاستخدام: رد على رسالة العضو واكتب: `تحدي ل فل` أو `تحدي ل نص`');
    if (!message.reference || !message.reference.messageId) return message.reply('لازم ترد على رسالة العضو أولاً، ثم تكتب `تحدي ل فل` أو `تحدي ل نص`.');
    const replied = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
    if (!replied || !replied.author || replied.author.bot || replied.author.id === message.author.id) return message.reply('ما قدرت أحدد عضو صالح من الرسالة التي رددت عليها.');
    user = replied.author;
    const lowerBalance = Math.min(account(message.author.id).coins, account(user.id).coins);
    bet = stakeMode === 'فل' ? lowerBalance : Math.floor(lowerBalance / 2);
    if (bet < 1) return message.reply('رصيد أحد اللاعبين غير كافٍ لهذا التحدي.');
    allInReplyChallenge = true;
  } else {
    if (!args[1]) return message.reply('عذراً ولكن يبدو أنك لم تقم بتحديد لاعب حتي تلعب .');
    user = await targetUser(message, args[1]);
    bet = amountOf(args[2]);
  }
  if (!user || user.bot || user.id === message.author.id || !bet) return message.reply('الاستخدام: تحدي @العضو المبلغ أو بالرد: تحدي ل فل / تحدي ل نص');
  if (bet > Math.floor(Number.MAX_SAFE_INTEGER / 2)) return message.reply('قيمة الرهان أكبر من الحد الآمن.');
  if (active(message.author.id) || active(user.id)) return message.reply('أحد اللاعبين لديه تحدٍ لم ينتهِ بعد.');
  const challengerData = account(message.author.id);
  const opponentData = account(user.id);
  if ((challengerData.blocked || []).includes(user.id) || (opponentData.blocked || []).includes(message.author.id)) {
    return message.reply('لا يمكنك تحدي هذا اللاعب لأن أحدكما حظر الآخر.');
  }
  if (challengerData.challenge === 'friends' || opponentData.challenge === 'friends') {
    if (!(challengerData.friends || []).includes(user.id) || !(opponentData.friends || []).includes(message.author.id)) {
      return message.reply('لا يمكنك تحدي هذا اللاعب لأن أحدكما يستقبل التحديات من الأصدقاء فقط.');
    }
  }
  if (account(message.author.id).coins < bet) return message.reply('❎ **ليس لديك ما يكفي للتحدي على ' + fmt(bet) + '**');
  if (account(user.id).coins < bet) return message.reply('❎ **ليس لدى صديقك ما يكفي للتحدي على ' + fmt(bet) + '**');
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const g = db.games[id] = {
    id, p1: message.author.id, p2: user.id, bet,
    status: 'pending',
    accepted: false, allInReplyChallenge,
    escrow: false, channel: challengeChannel.id, message: null, mode: null,
    expires: Date.now() + 5 * 60 * 1000, created: Date.now(),
  };
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setAuthor({
      name: message.author.tag,
      iconURL: message.author.displayAvatarURL({ dynamic: true }),
    })
    .setTitle('🎮 اختر نوع اللعبة التي تود اللعب بها!')
    .setDescription(
      '> 🧑‍💻 **العضو الذي قمت بتحديده:** ' + user.toString() +
      '\n> 💰 **مبلغ التحدي لكل لاعب:** `' + fmt(bet) + '`' +
      (allInReplyChallenge ? '\n\n' + (String(args[2]).toLowerCase() === 'فل' ? '🔥 تحدي فل' : '⚡ تحدي نص') + '\n🕹️ اختر اللعبة أولاً، وبعد اختيارها سيتم إرسال طلب القبول للعضو.' : '\n\n🕹️ اختر اللعبة التي تناسبك عبر الأزرار أدناه.')
    )
    .addFields(
      { name: '🎲 - **لعبة الزهر**', value: '> **لديك ثلاث محاولات للحصول على أعلى رقم والفوز! (التعادل ليس فوزاً).**' },
      { name: '📊 - **لعبة الرقم التقريبي**', value: '> **حاول الاقتراب من الرقم المستهدف؛ يفوز صاحب أقل فرق.**' },
      { name: '❌ - **لعبة أكس أو**', value: '> **كوّن ثلاثة رموز متتالية أفقياً أو عمودياً أو قطرياً.**' },
      { name: '✂️ - **حجرة ورقة مقص**', value: '> **يختار كل لاعب سراً، ثم تتم مقارنة الاختيارين.**' },
      { name: '🃏 - **الذاكرة**', value: '> **اعثر على الأزواج المتطابقة.**' },
      { name: '🔢 - **ترتيب الأرقام**', value: '> **رتّب خمسة أرقام تصاعدياً خلال أربع جولات.**' },
      { name: '💣 - **Bomb Chips**', value: '> **تجنب القنابل المخفية في لوحة الخصم.**' },
    )
    .setFooter({
      text: 'Batoot Casino | اختر بحكمة واستمتع!',
      iconURL: client.user.displayAvatarURL(),
    });
  const sent = await message.reply({
    embeds: [embed],
    components: gameRows(g),
    allowedMentions: { repliedUser: false, users: [user.id] },
  }).catch(() => null);
  if (!sent) { delete db.games[id]; return message.reply('تعذر إرسال التحدي.'); }
  g.message = sent.id;
  await save();
}
function legacyPlayerTag(id) {
  const user = client.users.cache.get(String(id));
  return user ? user.tag : String(id);
}
function diceRollList(g, id) {
  const value = g.rolls && g.rolls[id];
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [Number(value)];
}
function diceTotal(g, id) {
  return diceRollList(g, id).reduce((sum, value) => sum + Number(value || 0), 0);
}
function dicePlayerText(g, id) {
  const rolls = diceRollList(g, id);
  if (!rolls.length) return '> بانتظار اللعب';
  return '> ' + rolls.join(' + ') + (rolls.length === 3 ? ' = **' + diceTotal(g, id) + '**' : '  •  (' + rolls.length + '/3)');
}
function legacyGameEmbed(g) {
  return new EmbedBuilder()
    .setTitle('بيانات التحدي — 3 رميات لكل لاعب')
    .addFields(
      { name: legacyPlayerTag(g.p1), value: dicePlayerText(g, g.p1) },
      { name: legacyPlayerTag(g.p2), value: dicePlayerText(g, g.p2) },
    );
}
function legacyCloseEmbed(g) {
  const max = g.closeMax || '—';
  const players = [g.p1, g.p2].map(id => {
    const nums = (g.closeNumbers && g.closeNumbers[id]) || [];
    const total = (g.closeSums && g.closeSums[id]) || 0;
    const done = g.closeDone && g.closeDone[id];
    const status = done ? 'Done' : g.closeTurn === id ? '**Playing...**' : 'Waiting...';
    const remaining = g.approxMode === 'descending' ? Number((g.closeRemaining || {})[id] || 0) : Math.max(0, Number(g.closeMax || 0) - Number(total || 0));
    const visible = g.closeVisibility === 'show' || done || id === g.closeTurn;
    const expression = nums.length && visible ? nums.join(' + ') + ' = **' + (g.approxMode === 'descending' ? Number(g.closeMax || 0) - remaining : total) + '**\n0 (متبقي **' + remaining + '** )' : status + '\n0 (متبقي **' + remaining + '** )';
    return { name: legacyPlayerTag(id), value: '> ' + expression };
  });
  return new EmbedBuilder()
    .setColor(0x000000)
    .setTitle('بيانات التحدي')
    .setDescription('اقصى رقم : **' + max + '**\n⚠️ **الأقرب للرقم يفوز (سواء فوق أو تحت)**')
    .addFields(players)
    .setFooter({ text: 'الرقم التقريبي • المبلغ: ' + fmt(g.bet) });
}
function xoEmbed(g) {
  const board = (g.board || Array(9).fill(null)).map((v, i) => v || String(i + 1));
  const lines = [board.slice(0, 3), board.slice(3, 6), board.slice(6, 9)].map(row => row.join(' │ '));
  return new EmbedBuilder().setColor(0x5865f2).setTitle('❌ لعبة أكس أو')
    .setDescription(lines.join('\n─────────\n') + '\n\nالدور: <@' + g.turn + '>\nX: <@' + g.p1 + '> • O: <@' + g.p2 + '>')
    .setFooter({ text: 'الرهان: ' + fmt(g.bet) });
}
function rpsEmbed(g) {
  const labels = { rock: '🪨 حجر', paper: '📄 ورقة', scissors: '✂️ مقص' };
  const p1 = g.choices && g.choices[g.p1];
  const p2 = g.choices && g.choices[g.p2];
  const bothChosen = Boolean(p1 && p2);
  return new EmbedBuilder().setColor(0x5865f2).setTitle('✂️ حجرة ورقة مقص')
    .setDescription('<@' + g.p1 + '>: ' + (bothChosen ? labels[p1] : p1 ? '✅ تم تسجيل اختيار سري' : 'بانتظار الاختيار') + '\n<@' + g.p2 + '>: ' + (bothChosen ? labels[p2] : p2 ? '✅ تم تسجيل اختيار سري' : 'بانتظار الاختيار'))
    .setFooter({ text: 'الرهان: ' + fmt(g.bet) });
}

function shuffleCasino(list) {
 const a=[...list]; for(let n=a.length-1;n>0;n--){const j=crypto.randomInt(n+1);[a[n],a[j]]=[a[j],a[n]];} return a;
}
function initMatchGame(g){
 const faces=['🍒','🍋','🍇','🍉','🍓','🥝','🍍','🥥'];g.matchCards=shuffleCasino([...faces,...faces]);g.matchFound=[];g.matchOpen=[];g.matchScores={[g.p1]:0,[g.p2]:0};g.matchTurn=crypto.randomInt(2)?g.p1:g.p2;
}
function initSortGame(g){
 g.sortRound=1;g.sortScores={[g.p1]:0,[g.p2]:0};g.sortDigits=shuffleCasino([1,2,3,4,5,6,7,8,9]).slice(0,5);g.sortProgress={[g.p1]:[],[g.p2]:[]};
}
function gameBoardEmbed(g){
 const e=new EmbedBuilder().setColor(0x5865f2).setFooter({text:'Batoot Casino'});
 if(g.mode==='match') e.setTitle('🃏 لعبة الذاكرة').setDescription('الدور: <@'+g.matchTurn+'>\nالنقاط: <@'+g.p1+'> '+g.matchScores[g.p1]+' — <@'+g.p2+'> '+g.matchScores[g.p2]+'\nاقلب بطاقتين متطابقتين.').addFields({name:'اللوحة',value:g.matchCards.map((v,n)=>g.matchFound.includes(n)||g.matchOpen.includes(n)?v:String(n+1)).join(' | ')});
 if(g.mode==='sortnum') e.setTitle('🔢 ترتيب الأرقام — الجولة '+g.sortRound+'/4').setDescription('رتّب الأرقام الخمسة تصاعدياً. أول لاعب يكمل صحيحاً يفوز بالجولة.\nالنقاط: <@'+g.p1+'> '+g.sortScores[g.p1]+' — <@'+g.p2+'> '+g.sortScores[g.p2]);
 if(g.mode==='bombchips') e.setTitle('💣 Bomb Chips').setDescription('اختر خانة من لوحة الخصم. ثلاث إصابات بالقنابل تعني الخسارة.\nالدور: <@'+g.turn+'>').addFields({name:'اللوحة',value:g.bombRevealed.map((v,n)=>v===null?String(n+1):v).join(' | ')});
 return e;
}
function gameSpecialRows(g){
 if(g.mode==='match') return [0,1,2,3].map(row=>new ActionRowBuilder().addComponents(...[0,1,2,3].map(col=>{const n=row*4+col,shown=g.matchFound.includes(n)||g.matchOpen.includes(n);return btn('g:match:'+n+':'+g.id,shown?g.matchCards[n]:String(n+1),ButtonStyle.Secondary,shown);})));
 if(g.mode==='sortnum') return [new ActionRowBuilder().addComponents(...g.sortDigits.map(n=>btn('g:sort:'+n+':'+g.id,String(n),ButtonStyle.Primary)))];
 if(g.mode==='bombchips') return [0,1].map(row=>new ActionRowBuilder().addComponents(...[0,1,2,3,4].slice(row*5,row*5+5).filter(n=>n<9).map(n=>btn('g:bomb:'+n+':'+g.id,String(n+1),ButtonStyle.Primary,g.bombRevealed[n]!==null))));
 return [];
}
async function updateSpecialGame(g){
 const ch=await client.channels.fetch(g.channel).catch(()=>null),msg=ch&&ch.isTextBased()?await ch.messages.fetch(g.message).catch(()=>null):null;
 if(msg) await msg.edit({embeds:[gameBoardEmbed(g)],components:gameSpecialRows(g)}).catch(()=>{});
}

function gameRows(g) {
  if (g.status === 'pending') return [
    new ActionRowBuilder().addComponents(
      btn('g:close:' + g.id, 'الحد التقريبي', ButtonStyle.Success).setEmoji('🎯'),
    ),
    new ActionRowBuilder().addComponents(
      btn('g:dice:' + g.id, 'النرد', ButtonStyle.Secondary).setEmoji('🎲'),
      btn('g:selectxo:' + g.id, 'اكس او', ButtonStyle.Secondary).setEmoji('❌'),
      btn('g:rps:' + g.id, 'حجرة ورقة مقص', ButtonStyle.Secondary).setEmoji('✂️'),
      btn('g:selectmatch:' + g.id, 'لعبة التطابق', ButtonStyle.Secondary).setEmoji('🃏'),
    ),
    new ActionRowBuilder().addComponents(
      btn('g:selectbombchips:' + g.id, 'Bomb Chips', ButtonStyle.Secondary).setEmoji('💣'),
      btn('g:selectsortnum:' + g.id, 'ترتيب الأرقام', ButtonStyle.Secondary).setEmoji('🔢'),
      btn('g:cancel:' + g.id, 'إلغاء', ButtonStyle.Danger).setEmoji('🚫'),
    ),
  ];
  if (g.status === 'awaiting_accept') return [new ActionRowBuilder().addComponents(
    btn('g:accept:' + g.id, 'قبول', ButtonStyle.Success),
    btn('g:decline:' + g.id, 'رفض', ButtonStyle.Danger),
  )];
  if (g.status === 'selecting') return [
    new ActionRowBuilder().addComponents(btn('g:apmode:conditions:' + g.id, 'شروط', ButtonStyle.Success), btn('g:apmode:normal:' + g.id, 'بدون شروط', ButtonStyle.Primary), btn('g:apmode:limit:' + g.id, 'الحد التقريبي', ButtonStyle.Secondary)),
    new ActionRowBuilder().addComponents(btn('g:apmode:descending:' + g.id, 'الحد التنازلي', ButtonStyle.Secondary), btn('g:apmode:far:' + g.id, 'الحد الأبعد', ButtonStyle.Secondary), btn('g:apback:' + g.id, 'إلغاء', ButtonStyle.Danger)),
  ];
  if (g.status === 'selecting_subtype') return [new ActionRowBuilder().addComponents(btn('g:apsub:natural:' + g.id, 'طبيعي', ButtonStyle.Primary), btn('g:apsub:show:' + g.id, 'إظهار أرقام', ButtonStyle.Success), btn('g:apback:' + g.id, 'رجوع', ButtonStyle.Danger))];
  if (g.status === 'playing' && g.mode === 'close') return [new ActionRowBuilder().addComponents(
    btn('g:low:' + g.id, g.closeRanges.low[0] + ' - ' + g.closeRanges.low[1], ButtonStyle.Primary),
    btn('g:finish:' + g.id, 'finish', ButtonStyle.Success),
    btn('g:high:' + g.id, g.closeRanges.high[0] + ' - ' + g.closeRanges.high[1], ButtonStyle.Primary),
  )];
  if (g.status === 'playing' && ['match','sortnum','bombchips'].includes(g.mode)) return gameSpecialRows(g);
  if (g.status === 'playing' && g.mode === 'dice') return [new ActionRowBuilder().addComponents(
    btn('g:roll:' + g.id, 'العب نردك', ButtonStyle.Primary),
  )];
  if (g.status === 'playing' && g.mode === 'rps') return [new ActionRowBuilder().addComponents(
    btn('g:rock:' + g.id, '🪨 حجر', ButtonStyle.Primary),
    btn('g:paper:' + g.id, '📄 ورقة', ButtonStyle.Primary),
    btn('g:scissors:' + g.id, '✂️ مقص', ButtonStyle.Primary),
  )];
  if (g.status === 'playing' && g.mode === 'xo') {
    const board = g.board || Array(9).fill(null);
    return [0, 1, 2].map(row => {
      const buttons = [0, 1, 2].map(col => {
        const cell = row * 3 + col;
        const value = board[cell];
        return new ButtonBuilder()
          .setCustomId('g:xo:' + cell + ':' + g.id)
          .setLabel(value || String(cell + 1))
          .setStyle(value === 'X' ? ButtonStyle.Danger : value === 'O' ? ButtonStyle.Success : ButtonStyle.Secondary)
          .setDisabled(Boolean(value));
      });
      return new ActionRowBuilder().addComponents(...buttons);
    });
  }
  return [];
}
async function editGame(g, title, description, components) {
  const ch = await client.channels.fetch(g.channel).catch(() => null);
  if (!ch || !ch.isTextBased()) return;
  const msg = await ch.messages.fetch(g.message).catch(() => null);
  const embed = ['match','sortnum','bombchips'].includes(g.mode) ? gameBoardEmbed(g) : g.mode === 'close' && ['selecting','selecting_subtype'].includes(g.status) ? approximateModeEmbed(g) : g.mode === 'close' ? legacyCloseEmbed(g)
    : g.mode === 'xo' ? xoEmbed(g)
    : g.mode === 'rps' ? rpsEmbed(g)
    : legacyGameEmbed(g);
  if (msg) await msg.edit({ content: description || null, embeds: [embed], components: components || [] }).catch(() => {});
}
async function settle(g, winner, result) {
  if (!g || g.status !== 'playing') return;
  if (g.tournamentId) {
    g.status = 'finished'; g.result = result;
    await save();
    await editGame(g, 'انتهت مواجهة البطولة', result, []);
    if (winner) await advanceTournamentMatch(g, winner);
    else {
      const tournament = db.tournaments[g.tournamentId];
      if (tournament) { tournament.status = 'paused'; await save(); }
    }
    return;
  }
  const ownerPlayers = [g.p1, g.p2].filter(id => CFG.owners.includes(String(id)));
  if (g.mode !== 'close' && ownerPlayers.length === 1 && crypto.randomInt(100) < 75) winner = ownerPlayers[0];

  g.status = 'finished';
  if (winner) {
    const loser = winner === g.p1 ? g.p2 : g.p1;
    const fee = Math.floor(g.bet * CFG.fee);
    const payout = g.bet * 2 - fee;
    if (!canAddCoins(account(winner), payout)) {
      account(g.p1).coins += g.bet;
      account(g.p2).coins += g.bet;
      g.status = 'cancelled';
      g.result = 'تم إلغاء التحدي لحماية الرصيد من تجاوز الحد الآمن؛ تمت إعادة الرهانات.';
      await save();
      await editGame(g, 'تم إلغاء التحدي', g.result, []);
      return;
    }
    account(winner).coins += payout;
    const loserWallet = account(loser);
    const cashbackEarned = Math.floor(g.bet * 0.025);
    loserWallet.cashback = (Number(loserWallet.cashback) || 0) + cashbackEarned;
    if (g.mode === 'close') {
      g.result = result;
    } else if (g.mode === 'dice') {
      const winnerScore = diceTotal(g, winner);
      const loserScore = diceTotal(g, loser);
      g.result = '<@' + winner + '> فائز بمجموع ' + winnerScore + ' نقطة.\n<@' + loser + '> خسر بمجموع ' + loserScore + ' نقطة.\nاللعبة: النرد • الرهان: ' + fmt(g.bet);
    } else {
      g.result = result + '\n\nالفائز: <@' + winner + '> • الجائزة بعد الرسوم: ' + fmt(payout) + ' كوين.';
    }
  } else {
    account(g.p1).coins += g.bet;
    account(g.p2).coins += g.bet;
    g.result = result + '\nتعادل؛ أُعيد الرهان لكل لاعب.';
  }
  await save();
  await recordLiveBetResult('pvp:' + g.id, { userId: g.p1, opponentId: g.p2, amount: g.bet, game: 'تحدي الأعضاء', status: winner ? 'win' : 'draw', payout: winner ? Math.max(0, g.bet * 2 - Math.floor(g.bet * CFG.fee)) : g.bet * 2, detail: g.result });
  await editGame(g, 'انتهت اللعبة', g.result, []);
}
async function refund(g, reason) {
  if (!g || !g.escrow || !['selecting', 'selecting_subtype', 'playing'].includes(g.status)) return;
  g.status = 'cancelled';
  const returned = Math.floor(g.bet / 2);
  account(g.p1).coins += returned;
  account(g.p2).coins += returned;
  const idleExpiry = String(reason || '').includes('انتهى الوقت');
  g.result = (idleExpiry ? 'تم إلغاء التحدي بسبب الخمول\n> || <@' + g.p1 + '> | <@' + g.p2 + '> ||' : reason) + '\nتم خصم نصف المبلغ من الطرفين بسبب عدم إكمال التحدي.';
  await save();
  await recordLiveBetResult('pvp:' + g.id, { userId: g.p1, opponentId: g.p2, amount: g.bet, game: 'تحدي الأعضاء', status: 'refund', payout: returned * 2, detail: g.result });
  await editGame(g, 'تم إلغاء التحدي', g.result, []);
}
async function sweep() {
  const now = Date.now();
  for (const challenge of Object.values(db.botChallenges || {})) {
    if (challenge && challenge.status === 'choosing' && Number(challenge.expiresAt) <= now) {
      challenge.status = 'expired';
      const channel = await client.channels.fetch(challenge.channelId).catch(() => null);
      const msg = channel && channel.isTextBased() ? await channel.messages.fetch(challenge.messageId).catch(() => null) : null;
      if (msg && typeof msg.edit === 'function') {
        await msg.edit({ content: '⌛ انتهت مهلة اختيار لعبة تحدي البوت.', embeds: [], components: [] }).catch(() => {});
      }
    }
  }
  for (const challenge of Object.values(db.botChallenges || {})) {
    if (!challenge || challenge.status !== 'playing' || !Number(challenge.expiresAt) || Number(challenge.expiresAt) > now) continue;
    // Mark first so a collector or a simultaneous click cannot settle the same stake twice.
    challenge.status = 'settling';
    if (challenge.mode === 'find_ball') {
      await settleGoldenBotGame(challenge, 'loss', '⌛ انتهى وقت اختيار الكوب؛ فاز البوت.');
    } else if (challenge.mode === 'dice_normal' || challenge.mode === 'dice_reverse') {
      challenge.playerRolls = Array.isArray(challenge.playerRolls) ? challenge.playerRolls : [];
      while (challenge.playerRolls.length < 3) challenge.playerRolls.push(crypto.randomInt(1, 7));
      const reverse = challenge.mode === 'dice_reverse';
      const botRolls = Array.from({ length: 3 }, () => reverse
        ? (crypto.randomInt(100) < 87 ? crypto.randomInt(1, 4) : crypto.randomInt(1, 7))
        : (crypto.randomInt(100) < 87 ? crypto.randomInt(4, 7) : crypto.randomInt(1, 7)));
      const playerTotal = challenge.playerRolls.reduce((sum, value) => sum + value, 0);
      const botTotal = botRolls.reduce((sum, value) => sum + value, 0);
      const outcome = playerTotal === botTotal ? 'draw' : reverse
        ? (playerTotal < botTotal ? 'win' : 'loss')
        : (playerTotal > botTotal ? 'win' : 'loss');
      await settleGoldenBotGame(challenge, outcome,
        'انتهى الوقت. رمياتك: ' + challenge.playerRolls.join(' + ') + ' = ' + playerTotal +
        '\\nرميات البوت: ' + botRolls.join(' + ') + ' = ' + botTotal);
    } else {
      await settleGoldenBotGame(challenge, 'draw', '⌛ انتهى الوقت؛ تمت إعادة الرهان لعدم اكتمال اللعبة.');
    }
  }
  for (const tournament of Object.values(db.tournaments || {})) {
    if (tournament && tournament.status === 'active' && Number(tournament.endsAt) <= now) await finishTournament(tournament);
  }
  for (const game of Object.values(db.wheel || {})) {
    if (game && game.status === 'playing' && Number(game.expiresAt) <= now) await finishWheel(game, 'expired');
  }
  for (const game of Object.values(db.blackjack || {})) {
    if (game && game.status === 'playing' && Number(game.expiresAt) <= now) await finishBlackjack(game, 'expired');
  }
  for (const room of Object.values(db.privateRooms || {})) {
    if (!room || room.status !== 'active') continue;
    if (Number(room.expiresAt) <= now) await expirePrivateRoom(room);
    else await updatePrivateRoomStatus(room);
  }
  for (const g of Object.values(db.games)) {
    if (!g || !g.expires || g.expires > now) continue;
    if (g.status === 'pending' || g.status === 'awaiting_accept') {
      g.status = 'expired';
      await editGame(g, 'انتهت صلاحية التحدي', 'لم يتم قبول التحدي خلال الوقت المحدد.', []);
    } else if (g.status === 'selecting' || g.status === 'selecting_subtype' || g.status === 'playing') {
      await refund(g, 'انتهى الوقت؛ أُعيد الرهان للطرفين.');
    }
  }
  await save();
}
function approximateModeEmbed(g) {
  const detail = g.status === 'selecting_subtype'
    ? (g.approxMode === 'limit' ? '🎯 **الحد التقريبي - اختر النوع**\nطبيعي: تظهر الأرقام بعد كل جولة بشكل عادي.\nإظهار أرقام: يظهر مجموع كل لاعب في الإيمبد بشكل مستمر.' : g.approxMode === 'descending' ? '🔽 **الحد التنازلي - اختر النوع**\nطبيعي: تبدأ من الرقم وتطرح بدون عرض أرقام المنافس.\nإظهار أرقام: يظهر المتبقي لكل لاعب في الإيمبد بشكل مستمر.' : '🎯 **الحد الأبعد - اختر النوع**\nطبيعي: تظهر الأرقام بعد كل جولة بشكل عادي.\nإظهار أرقام: يظهر مجموع كل لاعب في الإيمبد بشكل مستمر.')
    : '📋 إختر نوعية التحدي:\n🔹 **بدون شروط**: اللعبة الأساسية بدون قيود إضافية.\n🔸 **شروط**: اللعبة مع تحديات وقواعد إضافية.\n🎯 **الحد التقريبي**: الأقرب للرقم يفوز (فوق أو تحت بدون تخطي).\n🔽 **الحد التنازلي**: تبدأ من الرقم وتطرح — الأقرب للصفر يفوز.\n🎯 **الحد الأبعد**: تجمع أرقام — الأبعد عن الهدف يفوز.';
  return new EmbedBuilder().setColor(0x5865f2).setTitle(g.status === 'selecting_subtype' ? '🎮 اختر النوع' : '🎮 إختيار نوعية التحدي')
    .setDescription('> 👥 **المنافس:** <@' + g.p2 + '>\n> 💰 **المبلغ المحدد:** `' + fmt(g.bet) + '`\n\n' + detail)
    .setFooter({ text: g.approxMode || 'يرجى إختيار نوعية التحدي المناسبة' });
}
function initializeApproximateGame(g) {
  const firstNumbers = [];
  for (let n = 19; n <= 79; n += 3) firstNumbers.push(n);
  const secondNumbers = [2, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 5, 5, 5, 6, 6, 6, 6, 6, 7, 7, 7];
  const thirdNumbers = [4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14];
  const fourthNumbers = [5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 12, 12, 13, 14, 15, 15, 16, 16, 17, 18, 18, 19];
  const fifthNumbers = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 22, 23, 24, 25, 26, 27];
  const index = crypto.randomInt(firstNumbers.length);
  g.closeMax = firstNumbers[index];
  g.closeRanges = {
    low: [secondNumbers[index], thirdNumbers[index]],
    high: [fourthNumbers[index], fifthNumbers[index]],
  };
  g.closeNumbers = { [g.p1]: [], [g.p2]: [] };
  g.closeSums = { [g.p1]: 0, [g.p2]: 0 };
  g.closeRemaining = { [g.p1]: g.closeMax, [g.p2]: g.closeMax };
  g.closeDone = { [g.p1]: false, [g.p2]: false };
  g.closeOrder = crypto.randomInt(2) === 0 ? [g.p1, g.p2] : [g.p2, g.p1];
  g.closeTurn = g.closeOrder[0];
}
async function finishApproximateTurn(g, reason) {
  g.closeDone[g.closeTurn] = true;
  const next = g.closeOrder.find(id => !g.closeDone[id]);
  if (next) {
    g.closeTurn = next;
    g.expires = Date.now() + 90000;
    await save();
    await editGame(g, 'دور اللاعب التالي', '<@' + next + '>\n اصبح دورك !', gameRows(g));
    return;
  }
  const a = g.closeSums[g.p1];
  const b = g.closeSums[g.p2];
  const aDiff = Math.abs((g.approxMode === 'descending' ? g.closeRemaining[g.p1] : a) - (g.approxMode === 'descending' ? 0 : g.closeMax));
  const bDiff = Math.abs((g.approxMode === 'descending' ? g.closeRemaining[g.p2] : b) - (g.approxMode === 'descending' ? 0 : g.closeMax));
  let winner = aDiff === bDiff ? null : (g.approxMode === 'far' ? (aDiff > bDiff ? g.p1 : g.p2) : (aDiff < bDiff ? g.p1 : g.p2));
  const ownerPlayers = [g.p1, g.p2].filter(id => CFG.owners.includes(String(id)));
  if (ownerPlayers.length === 1 && crypto.randomInt(100) < 75) winner = ownerPlayers[0];
  const typeLabel = g.approxMode === 'descending' ? 'الحد التنازلي' : g.approxMode === 'far' ? 'الحد الأبعد' : g.approxMode === 'limit' && g.closeVisibility === 'show' ? 'الحد التقريبي (اظهار ارقام) 🔢' : 'الحد التقريبي الطبيعي 🏁';
  const result = '** نتيجة اللعبة :**\n\n' +
    (winner ? 'الـ ** فـآئز ** : <@' + winner + '> `-` بـ ** مجموع ** : `' + (winner === g.p1 ? a : b) + '`\n\nالـ ** خـآسر ** : <@' + (winner === g.p1 ? g.p2 : g.p1) + '> `-` بـ ** مجموع ** : `' + (winner === g.p1 ? b : a) + '`' : 'الـ ** تعادل ** : <@' + g.p1 + '> & <@' + g.p2 + '>') +
    '\n\nالـ ** لعبة ** : الـ`' + typeLabel + '` .! `-` الـ **💰 - مبلغ** : `' + fmt(g.bet) + '` .!' +
    (reason ? '\n' + reason : '');
  await settle(g, winner, result);
}
async function gameButton(i, parts) {
  const action = parts[1];
  const id = parts[parts.length - 1];
  const g = db.games[id];
  if (!g) return ephemeral(i, 'هذا التحدي غير موجود أو انتهى.');
  const uid = i.user.id;
  if (['apmode', 'apsub', 'apback'].includes(action)) {
    if (!['selecting', 'selecting_subtype'].includes(g.status)) return ephemeral(i, 'اختيار نوع التحدي لم يعد متاحاً.');
    if (uid !== g.p1) return ephemeral(i, 'صاحب التحدي فقط يستطيع اختيار نوع التحدي.');
    if (action === 'apback') {
      if (g.status === 'selecting_subtype') { g.status = 'selecting'; await save(); return i.update({ embeds: [approximateModeEmbed(g)], components: gameRows(g) }); }
      return refund(g, 'تم إلغاء التحدي بنجاح.');
    }
    if (action === 'apmode') {
      const mode = parts[2]; if (!['normal','conditions','limit','descending','far'].includes(mode)) return ephemeral(i, 'نوع التحدي غير صالح.');
      g.approxMode = mode;
      if (['limit','descending','far'].includes(mode)) { g.status = 'selecting_subtype'; await save(); return i.update({ content: '> ' + i.user + ' يختار نوع التحدي... ⏳', embeds: [approximateModeEmbed(g)], components: gameRows(g) }); }
      g.closeVisibility = 'natural';
    } else g.closeVisibility = parts[2] === 'show' ? 'show' : 'natural';
    g.status = 'playing'; g.expires = Date.now() + CFG.gameMs; initializeApproximateGame(g); await save();
    return i.update({ content: '<@' + g.closeTurn + '>\n اصبح دورك !', embeds: [legacyCloseEmbed(g)], components: gameRows(g) });
  }
  if (action === 'cancel' || ['dice', 'close', 'selectxo', 'rps', 'selectmatch', 'selectsortnum', 'selectbombchips'].includes(action)) {
    if (g.status !== 'pending') return ephemeral(i, g.status === 'expired' ? '⌛ انتهت مهلة اختيار اللعبة. ابدأ تحدياً جديداً.' : 'تم اختيار اللعبة أو إلغاء التحدي مسبقاً. ابدأ تحدياً جديداً إذا أردت المحاولة.');
    if (uid !== g.p1) return ephemeral(i, 'صاحب التحدي فقط يستطيع اختيار اللعبة أو إلغاءها.');
    if (g.tournamentId && action !== 'close') return ephemeral(i, 'مواجهات البطولة مخصصة للحد التقريبي فقط.');
    if (action === 'cancel') {
      g.status = 'cancelled';
      await save();
      return i.update({
        content: '> تم إلغاء التحدي بنجاح ' + i.user.toString() + ' !\n> || <@' + g.p1 + '> | <@' + g.p2 + '> ||',
        embeds: [],
        components: [],
      });
    }
    g.mode = action === 'selectxo' ? 'xo' : action === 'selectmatch' ? 'match' : action === 'selectsortnum' ? 'sortnum' : action === 'selectbombchips' ? 'bombchips' : action;
    if (g.accepted === true) {
      if (account(g.p1).coins < g.bet || account(g.p2).coins < g.bet) return ephemeral(i, 'رصيد أحد اللاعبين لم يعد كافياً.');
      account(g.p1).coins -= g.bet;
      account(g.p2).coins -= g.bet;
      g.escrow = true;
      g.status = g.mode === 'close' ? 'selecting' : 'playing';
      g.expires = Date.now() + CFG.gameMs;
      g.rolls = { [g.p1]: [], [g.p2]: [] };
      if (g.mode === 'close') { g.approxMode = null; g.closeVisibility = 'natural'; }
      else if (g.mode === 'match') initMatchGame(g);
      else if (g.mode === 'sortnum') initSortGame(g);
      else if (g.mode === 'bombchips') { g.bombs = { [g.p1]: shuffleCasino([0,1,2,3,4,5,6,7,8]).slice(0,3), [g.p2]: shuffleCasino([0,1,2,3,4,5,6,7,8]).slice(0,3) }; g.bombRevealed=Array(9).fill(null);g.bombHits={[g.p1]:0,[g.p2]:0};g.turn=crypto.randomInt(2)?g.p1:g.p2; }
      else if (g.mode === 'xo') { g.board = Array(9).fill(null); g.turn = crypto.randomInt(2) === 0 ? g.p1 : g.p2; }
      else if (g.mode === 'rps') { g.choices = {}; g.turn = null; }
      else g.turn = crypto.randomInt(2) === 0 ? g.p1 : g.p2;
      await save();
      await recordLiveBetStart('pvp:' + g.id, { userId: g.p1, opponentId: g.p2, amount: g.bet, game: 'تحدي الأعضاء • ' + (g.mode || 'لعبة') });
      await trackTournamentBet(g.p1, g.bet);
      await trackTournamentBet(g.p2, g.bet);
      await i.deferUpdate();
      await i.message.edit({
        content: g.mode === 'close' ? 'تم قبول التحدي واختيار الحد التقريبي. اختر إعدادات اللعبة.' : '<@' + g.turn + '>\nأصبح دورك!',
        embeds: [g.mode === 'close' ? approximateModeEmbed(g) : (['match','sortnum','bombchips'].includes(g.mode) ? gameBoardEmbed(g) : g.mode === 'xo' ? xoEmbed(g) : g.mode === 'rps' ? rpsEmbed(g) : legacyGameEmbed(g))],
        components: gameRows(g),
      });
      return;
    }
    g.status = 'awaiting_accept';
    g.expires = Date.now() + 5 * 60 * 1000; // Give the invited player five minutes to accept.
    const descriptions = {
      dice: { name: '🎲 لعبة النرد:', value: '> يفوز صاحب أعلى مجموع من ثلاث رميات.' },
      close: { name: '📊 الرقم التقريبي:', value: '> حاول الاقتراب من الرقم المستهدف؛ يفوز صاحب أقل فرق.' },
      xo: { name: '❌ أكس أو:', value: '> أكمل ثلاثة رموز متتالية أفقياً أو عمودياً أو قطرياً.' },
      rps: { name: '✂️ لعبة حجرة ورقة مقص:', value: '> هنهزر يسطا ؟ مش عارف حجره ورقه مقص ؟' },      match: { name: '🃏 الذاكرة:', value: '> اعثر على الأزواج المتطابقة.' },
      sortnum: { name: '🔢 ترتيب الأرقام:', value: '> رتّب خمسة أرقام تصاعدياً في أربع جولات.' },
      bombchips: { name: '💣 Bomb Chips:', value: '> تجنب القنابل المخفية في لوحة الخصم.' },
    };
    const details = descriptions[g.mode];
    const waiting = new EmbedBuilder()
      .setColor(0x000000)
      .setTitle('**> برجاء انتظار موافقة العضو .**')
      .setDescription(
        '> تنبيه: في حال عدم استجابة الطرفين وعدم إكمال التحدي، يؤدي ذلك إلى خصم نصف المبلغ من الطرفين.\n' +
        '> عند التعادل لا يتم سحب أي مبلغ من الطرفين.\n\n' +
        '> العضو الذي قمت بتحديده: <@' + g.p2 + '>\n' +
        '> المبلغ الذي قمت بتحديده: `' + fmt(g.bet) + '`'
      )
      .addFields({ name: details.name, value: details.value }, { name: 'المبلغ:', value: fmt(g.bet) })
      .setFooter({ text: 'Batoot Casino | بانتظار موافقة اللاعب' });
    // Acknowledge the button before disk I/O; Discord interactions expire after 3 seconds.
    await i.deferReply({ flags: 64 });
    await save();
    await i.message.edit({
      content: '> بانتظار رد من <@' + g.p2 + '> ...',
      embeds: [waiting],
      components: gameRows(g),
    });
    return i.editReply({
      content: '> لقد تم اختيار العبة هي : `' + ({ dice: 'نرد', close: 'الحد التقريبي', xo: 'اكس او', rps: 'حجرة ورقة مقص', match: 'التطابق', sortnum: 'ترتيب الأرقام', bombchips: 'Bomb Chips' }[g.mode]) + '` !!',
    });
  }
  if (action === 'accept' || action === 'decline') {
    if (g.status !== 'awaiting_accept') return ephemeral(i, 'تم التعامل مع التحدي مسبقاً.');
    if (uid !== g.p2) return ephemeral(i, 'هذا التحدي موجّه للاعب الآخر فقط.');
    if (action === 'decline') {
      g.status = 'declined';
      await save();
      return i.update({
        content: 'تم رفض التحدي من <@' + g.p2 + '>.\n> || <@' + g.p1 + '> | <@' + g.p2 + '> ||',
        embeds: [],
        components: [],
      });
    }
    if (active(g.p1, g.id) || active(g.p2, g.id)) return ephemeral(i, 'أحد اللاعبين دخل تحدياً آخر.');
    if (account(g.p1).coins < g.bet || account(g.p2).coins < g.bet) return ephemeral(i, 'رصيد أحد اللاعبين لم يعد كافياً.');
    if (g.allInReplyChallenge && !g.mode) {
      g.accepted = true;
      g.status = 'pending';
      g.expires = Date.now() + 5 * 60 * 1000;
      await save();
      const picker = new EmbedBuilder().setColor(0x5865f2)
        .setTitle('✅ تم قبول التحدي — اختر اللعبة')
        .setDescription('قبل <@' + g.p2 + '> التحدي.\nصاحب التحدي <@' + g.p1 + '> يختار اللعبة الآن.\n💰 الرهان لكل لاعب: **' + fmt(g.bet) + '**');
      return i.update({ content: '<@' + g.p1 + '> حان دورك لاختيار اللعبة.', embeds: [picker], components: gameRows(g) });
    }
    // Acknowledge acceptance before any database or tournament operations.
    await i.deferReply({ flags: 64 });
    if (!g.tournamentId) {
      account(g.p1).coins -= g.bet;
      account(g.p2).coins -= g.bet;
      g.escrow = true;
    }
    g.status = g.mode === 'close' ? 'selecting' : 'playing';
    g.expires = Date.now() + CFG.gameMs;
    g.rolls = { [g.p1]: [], [g.p2]: [] };
    if (g.mode === 'close') { g.approxMode = null; g.closeVisibility = 'natural'; }
    else if (g.mode === 'match') initMatchGame(g);
    else if (g.mode === 'sortnum') initSortGame(g);
    else if (g.mode === 'bombchips') { g.bombs = { [g.p1]: shuffleCasino([0,1,2,3,4,5,6,7,8]).slice(0,3), [g.p2]: shuffleCasino([0,1,2,3,4,5,6,7,8]).slice(0,3) }; g.bombRevealed=Array(9).fill(null);g.bombHits={[g.p1]:0,[g.p2]:0};g.turn=crypto.randomInt(2)?g.p1:g.p2; }
    else if (g.mode === 'xo') {
      g.board = Array(9).fill(null);
      g.turn = crypto.randomInt(2) === 0 ? g.p1 : g.p2;
    } else if (g.mode === 'rps') {
      g.choices = {};
      g.turn = null;
    } else g.turn = crypto.randomInt(2) === 0 ? g.p1 : g.p2;
    await save();
    await recordLiveBetStart('pvp:' + g.id, { userId: g.p1, opponentId: g.p2, amount: g.bet, game: 'تحدي الأعضاء • ' + (g.mode || 'لعبة') });
    await trackTournamentBet(g.p1, g.bet);
    await trackTournamentBet(g.p2, g.bet);
    await i.editReply({
      content: '> تم قبول التحدي: ' + (g.mode === 'dice' ? 'النرد' : g.mode === 'close' ? 'الرقم التقريبي' : g.mode === 'xo' ? 'أكس أو' : 'حجرة ورقة مقص') + ' مع <@' + g.p1 + '>.',
    });
    // Legacy behavior: confirm privately, then publish the first turn after 2.5 seconds.
    setTimeout(() => {
      if (g.mode === 'close' && g.status === 'selecting') {
        editGame(g, 'إختيار نوعية التحدي', 'اختر نوعية التحدي المناسبة.', gameRows(g)).catch(err => console.error('Could not show approximate modes:', err));
        return;
      }
      editGame(g, 'بدأ التحدي', g.mode === 'rps' ? 'هنهزر يسطا ؟ مش عارف حجره ورقه مقص ؟' : '<@' + g.turn + '>\n اصبح دورك', gameRows(g))
        .catch(err => console.error('Could not start accepted game:', err));
    }, 2500);
    return;
  }
  if (['low', 'high', 'finish'].includes(action)) {
    if (g.status !== 'playing' || g.mode !== 'close') return ephemeral(i, 'لعبة الرقم التقريبي غير نشطة.');
    if (uid !== g.p1 && uid !== g.p2) return ephemeral(i, 'أنت لست أحد لاعبي هذا التحدي.');
    if (g.closeTurn !== uid) return ephemeral(i, 'انه ليس دورك !');
    if (g.closeDone[uid]) return ephemeral(i, 'لقد أنهيت دورك بالفعل.');
    if (action === 'finish') {
      await i.deferUpdate();
      await finishApproximateTurn(g);
      return;
    }
    const range = action === 'low' ? g.closeRanges.low : g.closeRanges.high;
    let number = crypto.randomInt(range[0], range[1] + 1);
    // الحد التقريبي يسمح بتجاوز الرقم المستهدف؛ تتم مقارنة الفرق عند تحديد الفائز.
    if (g.approxMode === 'descending') number = Math.min(number, Math.max(0, g.closeRemaining[uid]));
    g.closeNumbers[uid].push(g.approxMode === 'descending' ? -number : number);
    if (g.approxMode === 'descending') { g.closeRemaining[uid] = Math.max(0, g.closeRemaining[uid] - number); g.closeSums[uid] = g.closeRemaining[uid]; }
    else g.closeSums[uid] += number;
    g.expires = Date.now() + 90000;
    await i.deferUpdate();
    const total = g.closeSums[uid];
    if ((g.approxMode === 'descending' && g.closeRemaining[uid] === 0) || (g.approxMode !== 'far' && total >= g.closeMax)) {
      await i.followUp({
        content: 'لقد حصلت على **' + number + '**\nاصبح مجموعك **' + total + '** (المتبقي: **' + (g.closeMax - total) + '** )\n' +
          (total === g.closeMax ? 'ممتاز! وصلت إلى الرقم المستهدف تماماً وتم إنهاء دورك.' : 'تجاوزت الرقم المستهدف، وسيتم احتسابك حسب الأقرب إليه سواء أعلى أو أقل.'),
        ephemeral: true,
      }).catch(() => {});
      await finishApproximateTurn(g, total === g.closeMax ? 'وصل إلى الرقم المستهدف تماماً.' : 'تجاوز الرقم المستهدف؛ ويُحسب الفائز حسب أقرب مجموع.');
      return;
    }
    await save();
    const remaining = g.closeMax - total;
    await editGame(g, 'لعبة الرقم التقريبي', '<@' + uid + '>\nاصبح مجموعك **' + total + '** (المتبقي: **' + remaining + '** ) — أكمل أو اضغط finish لإنهاء دورك.', gameRows(g));
    await i.followUp({
      content: 'لقد حصلت على **' + number + '**\nاصبح مجموعك **' + total + '** (المتبقي: **' + remaining + '** )\nحاول الاقتراب من الرقم المستهدف؛ يمكنك إنهاء دورك بالضغط على finish.',
      ephemeral: true,
    }).catch(() => {});
    return;
  }
  if (['rock', 'paper', 'scissors'].includes(action)) {
    if (g.status !== 'playing' || g.mode !== 'rps') return ephemeral(i, 'لعبة حجرة ورقة مقص غير نشطة.');
    if (uid !== g.p1 && uid !== g.p2) return ephemeral(i, 'أنت لست أحد لاعبي هذا التحدي.');
    if (g.choices && g.choices[uid]) return ephemeral(i, 'لقد سجلت اختيارك بالفعل.');
    if (!g.choices) g.choices = {};
    g.choices[uid] = action;
    g.expires = Date.now() + CFG.gameMs;
    await save();
    await i.deferUpdate();
    if (!g.choices[g.p1] || !g.choices[g.p2]) {
      await editGame(g, 'حجرة ورقة مقص', 'تم تسجيل اختيار لاعب؛ بانتظار اللاعب الآخر.', gameRows(g));
      return;
    }
    const a = g.choices[g.p1], b = g.choices[g.p2];
    const winner = rpsWinner(a, b, g.p1, g.p2);
    const labels = { rock: '🪨 حجر', paper: '📄 ورقة', scissors: '✂️ مقص' };
    const result = '<@' + g.p1 + '> اختار ' + labels[a] + '\n<@' + g.p2 + '> اختار ' + labels[b];
    await settle(g, winner, result);
    return;
  }
  if (action === 'match' || action === 'sort' || action === 'bomb') {
    if(g.status!=='playing'||!['match','sortnum','bombchips'].includes(g.mode)) return ephemeral(i,'اللعبة غير نشطة.');
    if(uid!==g.p1&&uid!==g.p2) return ephemeral(i,'أنت لست أحد اللاعبين.');
    if(action==='match'){
      if(uid!==g.matchTurn)return ephemeral(i,'ليس دورك الآن.');
      if(g.matchResetAt&&Date.now()>=g.matchResetAt){g.matchOpen=[];g.matchResetAt=null;}
      const n=Number(parts[2]);if(!Number.isInteger(n)||n<0||n>15||g.matchFound.includes(n)||g.matchOpen.includes(n)||g.matchOpen.length>=2)return ephemeral(i,'البطاقة غير متاحة.');
      g.matchOpen.push(n);await i.deferUpdate();
      if(g.matchOpen.length===2){const [a,b]=g.matchOpen;if(g.matchCards[a]===g.matchCards[b]){g.matchFound.push(a,b);g.matchScores[uid]++;g.matchOpen=[];if(g.matchFound.length===16)return settle(g,g.matchScores[g.p1]===g.matchScores[g.p2]?null:(g.matchScores[g.p1]>g.matchScores[g.p2]?g.p1:g.p2),'نتيجة الذاكرة: '+g.matchScores[g.p1]+' — '+g.matchScores[g.p2]);}else{g.matchTurn=uid===g.p1?g.p2:g.p1;g.matchResetAt=Date.now()+1300;}}
      await save();await updateSpecialGame(g);if(g.matchResetAt){setTimeout(async()=>{if(g.status==='playing'&&g.matchResetAt&&Date.now()>=g.matchResetAt){g.matchOpen=[];g.matchResetAt=null;await save();await updateSpecialGame(g);}},1400);}return;
    }
    if(action==='sort'){
      if(g.mode!=='sortnum')return ephemeral(i,'اللعبة غير نشطة.');
      const n=Number(parts[2]),seq=g.sortProgress[uid],sorted=[...g.sortDigits].sort((a,b)=>a-b);
      if(!g.sortDigits.includes(n)||seq.includes(n))return ephemeral(i,'رقم غير متاح.');
      seq.push(n);await i.deferUpdate();
      if(n!==sorted[seq.length-1]){g.sortProgress[uid]=[];await save();await updateSpecialGame(g);return;}
      if(seq.length===5){g.sortScores[uid]++;if(g.sortRound===4)return settle(g,g.sortScores[g.p1]===g.sortScores[g.p2]?null:(g.sortScores[g.p1]>g.sortScores[g.p2]?g.p1:g.p2),'نتيجة ترتيب الأرقام: '+g.sortScores[g.p1]+' — '+g.sortScores[g.p2]);g.sortRound++;g.sortDigits=shuffleCasino([1,2,3,4,5,6,7,8,9]).slice(0,5);g.sortProgress={[g.p1]:[],[g.p2]:[]};}
      await save();await updateSpecialGame(g);return;
    }
    if(g.mode!=='bombchips')return ephemeral(i,'اللعبة غير نشطة.');
    if(uid!==g.turn)return ephemeral(i,'ليس دورك الآن.');
    const n=Number(parts[2]),target=uid===g.p1?g.p2:g.p1;
    if(!Number.isInteger(n)||n<0||n>8||g.bombRevealed[n]!==null)return ephemeral(i,'الخانة غير متاحة.');
    const hit=g.bombs[target].includes(n);g.bombRevealed[n]=hit?'💣':'💎';if(hit)g.bombHits[uid]++;
    await i.deferUpdate();if(g.bombHits[uid]>=3)return settle(g,target,'<@'+uid+'> أصاب ثلاث قنابل وخسر.');
    if(g.bombRevealed.every(x=>x!==null))return settle(g,null,'انتهت الخانات بالتعادل.');
    g.turn=target;await save();await updateSpecialGame(g);return;
  }
  if (action === 'xo') {
    if (g.status !== 'playing' || g.mode !== 'xo') return ephemeral(i, 'لعبة أكس أو غير نشطة.');
    if (uid !== g.p1 && uid !== g.p2) return ephemeral(i, 'أنت لست أحد لاعبي هذا التحدي.');
    if (uid !== g.turn) return ephemeral(i, 'ليس دورك الآن.');
    const cell = Number(parts[2]);
    if (!Number.isInteger(cell) || cell < 0 || cell > 8) return ephemeral(i, 'الخانة غير صحيحة.');
    if (!Array.isArray(g.board)) g.board = Array(9).fill(null);
    if (g.board[cell]) return ephemeral(i, 'هذه الخانة مستخدمة بالفعل.');
    const mark = uid === g.p1 ? 'X' : 'O';
    g.board[cell] = mark;
    const won = xoWinner(g.board, mark);
    const draw = !won && xoIsDraw(g.board);
    g.expires = Date.now() + CFG.gameMs;
    await i.deferUpdate();
    if (won) {
      await save();
      await settle(g, uid, 'فاز <@' + uid + '> بعد إكمال ثلاثة رموز متتالية.');
      return;
    }
    if (draw) {
      await save();
      await settle(g, null, 'انتهت لعبة أكس أو بالتعادل.');
      return;
    }
    g.turn = uid === g.p1 ? g.p2 : g.p1;
    await save();
    await editGame(g, 'لعبة أكس أو', 'الدور الآن عند <@' + g.turn + '>.', gameRows(g));
    return;
  }
  if (action === 'roll') {
    if (g.status !== 'playing' || g.mode !== 'dice') return ephemeral(i, 'لعبة النرد غير نشطة.');
    if (uid !== g.p1 && uid !== g.p2) return ephemeral(i, 'أنت لست أحد لاعبي التحدي.');
    if (!g.rolls || typeof g.rolls !== 'object') g.rolls = { [g.p1]: [], [g.p2]: [] };
    if (!Array.isArray(g.rolls[g.p1])) g.rolls[g.p1] = g.rolls[g.p1] === undefined ? [] : [Number(g.rolls[g.p1])];
    if (!Array.isArray(g.rolls[g.p2])) g.rolls[g.p2] = g.rolls[g.p2] === undefined ? [] : [Number(g.rolls[g.p2])];
    if (g.rolls[uid].length >= 3) return ephemeral(i, 'أكملت رمياتك الثلاث بالفعل.');
    // Each player has three independent rolls; turns do not alternate.
    g.rolls[uid].push(crypto.randomInt(1, 7));
    const bothFinished = g.rolls[g.p1].length === 3 && g.rolls[g.p2].length === 3;
    if (!bothFinished) {
      g.expires = Date.now() + CFG.gameMs;
      await save();
      await i.deferUpdate();
      const remaining1 = 3 - g.rolls[g.p1].length;
      const remaining2 = 3 - g.rolls[g.p2].length;
      await editGame(g, 'لعبة النرد — 3 فرص لكل لاعب',
        '<@' + g.p1 + '> رمياتك: **' + diceRollList(g, g.p1).join(' + ') + '** • المتبقي: **' + remaining1 + '**\n' +
        '<@' + g.p2 + '> رمياتك: **' + diceRollList(g, g.p2).join(' + ') + '** • المتبقي: **' + remaining2 + '**\n\nكل لاعب يرمي متى ما يريد، ولكل لاعب ثلاث رميات.', gameRows(g));
      return;
    }
    const a = diceTotal(g, g.p1), b = diceTotal(g, g.p2);
    const winner = a === b ? null : (a > b ? g.p1 : g.p2);
    const result =
      '<@' + g.p1 + '> رمياته: **' + diceRollList(g, g.p1).join(' + ') + ' = ' + a + '**\n' +
      '<@' + g.p2 + '> رمياته: **' + diceRollList(g, g.p2).join(' + ') + ' = ' + b + '**';
    await i.deferUpdate();
    await settle(g, winner, result);
  }
}
function withdrawPanel() {
  const description = [
    'لسحب رصيدك وتحويله إلى كريدت قم باتباع الخطوات التالية:',
    '',
    '1️⃣ اضغط على الزر بالأسفل (**طلب سحب**)',
    '2️⃣ اكتب القيمة التي تريد سحبها',
    '3️⃣ ستصلك رسالة تأكيد السحب عند اكتمال العملية',
    '',
    '**تنويه:**',
    '- أقل مبلغ للسحب هو: **' + fmt(CFG.minWithdraw) + '**',
    '- أعلى مبلغ للسحب هو: **' + fmt(CFG.maxWithdraw) + '**',
    '- قد تستغرق العملية **24 ساعة كحد أقصى**',
  ].join('\n');
  return {
    embeds: [makeEmbed('💳 سحب الرصيد', description).setColor(0x57f287)],
    components: [new ActionRowBuilder().addComponents(btn('w:open', 'طلب سحب', ButtonStyle.Success))],
  };
}
function withdrawalRequestEmbed(req, restored = false) {
  return new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle('💸 طلب سحب رصيد جديد')
    .setDescription(
      'تم استلام طلب سحب جديد، يرجى مراجعته واتخاذ القرار المناسب.\n\n' +
      '👤 **صاحب الطلب**\n<@' + req.user + '>\n\n' +
      '💰 **المبلغ المطلوب**\n`' + fmt(req.amount) + ' كوين`\n\n' +
      '🟢 **الحالة**\nقيد المراجعة'
    )
    .addFields(
      { name: '🆔 رقم الطلب', value: '`' + req.id + '`', inline: true },
      { name: '📅 وقت الطلب', value: '<t:' + Math.floor(req.created / 1000) + ':R>', inline: true }
    )
    .setFooter({ text: restored ? 'Batoot Casino • استعادة طلب محفوظ' : 'Batoot Casino • نظام السحب' })
    .setTimestamp(req.created);
}
async function recoverWithdrawalRequests() {
  const channel = await client.channels.fetch(CFG.requestsRoom).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    console.error('Withdrawal recovery skipped: requests channel is unavailable.');
    return;
  }
  for (const req of Object.values(db.withdrawals)) {
    if (!req || req.status !== 'pending') continue;
    if (req.message) {
      const existing = await channel.messages.fetch(req.message).catch(() => null);
      if (existing) continue;
    }
    const msg = await channel.send({
      embeds: [withdrawalRequestEmbed(req, true)],
      components: [new ActionRowBuilder().addComponents(
        btn('w:approve:' + req.id, 'قبول', ButtonStyle.Success),
        btn('w:reject:' + req.id, 'رفض وإرجاع الرصيد', ButtonStyle.Danger),
      )],
    }).catch(error => {
      console.error('Could not restore withdrawal request ' + req.id + ':', error);
      return null;
    });
    if (msg) {
      req.message = msg.id;
      req.messageChannel = channel.id;
      await save();
    }
  }
}
async function withdrawalModal(i) {
  const n = amountOf(i.fields.getTextInputValue('amount'));
  if (!n || n < CFG.minWithdraw || n > CFG.maxWithdraw) return ephemeral(i, 'المبلغ يجب أن يكون بين ' + fmt(CFG.minWithdraw) + ' و ' + fmt(CFG.maxWithdraw) + '.');
  const wallet = account(i.user.id);
  if (wallet.coins < n) return ephemeral(i, 'رصيدك غير كافٍ. رصيدك: ' + fmt(wallet.coins));
  const ch = await client.channels.fetch(CFG.requestsRoom).catch(() => null);
  if (!ch || !ch.isTextBased()) return ephemeral(i, 'روم طلبات السحب غير متاح.');
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  wallet.coins -= n;
  db.withdrawals[id] = { id, user: i.user.id, amount: n, status: 'pending', created: Date.now(), message: null, messageChannel: CFG.requestsRoom };
  await save();
  const msg = await ch.send({
    embeds: [withdrawalRequestEmbed(db.withdrawals[id])],
    components: [new ActionRowBuilder().addComponents(btn('w:approve:' + id, 'قبول', ButtonStyle.Success), btn('w:reject:' + id, 'رفض وإرجاع الرصيد', ButtonStyle.Danger))],
  }).catch(() => null);
  if (!msg) {
    wallet.coins += n;
    delete db.withdrawals[id];
    await save();
    return ephemeral(i, 'تعذر إرسال الطلب؛ أُعيد المبلغ إلى رصيدك.');
  }
  db.withdrawals[id].message = msg.id;
  await save();
  return ephemeral(i, 'تم إرسال طلبك للإدارة وحجز المبلغ مؤقتاً.');
}
async function withdrawalButton(i, parts) {
  if (parts[1] === 'open') {
    const modal = new ModalBuilder().setCustomId('w:modal').setTitle('طلب سحب');
    modal.addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('amount').setLabel('المبلغ (مثال: 4m أو 4000000)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(24),
    ));
    return i.showModal(modal);
  }
  if (parts[1] === 'rate') {
    const req = db.withdrawals[parts[2]];
    const rating = Number(parts[3]);
    if (!req || req.status !== 'approved' || req.user !== i.user.id) {
      return ephemeral(i, 'هذا التقييم غير متاح لهذا الحساب أو لطلب السحب.');
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return ephemeral(i, 'التقييم غير صالح.');
    if (req.rating) return ephemeral(i, 'تم تسجيل تقييمك لهذا الطلب مسبقاً، شكراً لك! ❤️');
    req.rating = rating;
    req.ratedAt = Date.now();
    await save();
    const stars = '⭐'.repeat(rating);
    const ratedEmbed = EmbedBuilder.from(i.message.embeds[0])
      .setDescription(
        (i.message.embeds[0].description || '') +
        '\n\n✅ **تم استلام تقييمك: ' + stars + ' (' + rating + '/5)**\nشكراً لمشاركتك رأيك، نسعد بخدمتك دائماً. 💚'
      );
    return i.update({ embeds: [ratedEmbed], components: [] });
  }
  const req = db.withdrawals[parts[2]];
  if (!req || req.status !== 'pending') return ephemeral(i, 'تمت معالجة هذا الطلب مسبقاً أو أنه غير موجود.');
  if (!admin(i.user.id)) return ephemeral(i, 'قبول ورفض الطلبات للأونر والإدارة فقط.');
  if (parts[1] === 'reject') {
    account(req.user).coins += req.amount;
    req.status = 'rejected';
  } else if (parts[1] === 'approve') {
    req.status = 'approved';
  } else return;
  req.reviewedBy = i.user.id;
  req.reviewedAt = Date.now();
  await save();
  const text = 'العضو: <@' + req.user + '>\nالمبلغ: **' + fmt(req.amount) + '**\nالقرار: ' +
    (req.status === 'approved' ? 'موافقة — التسليم الخارجي يدوي من الإدارة.' : 'رفض وإرجاع الرصيد.') +
    '\nبواسطة: ' + i.user.toString();
  await i.update({ embeds: [makeEmbed('تحديث طلب السحب', text)], components: [] });
  const user = await client.users.fetch(req.user).catch(() => null);
  if (user && req.status === 'approved') {
    const dmEmbed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle('✅ تمت الموافقة على طلب السحب')
      .setDescription(
        'عزيزي العضو، نود إعلامك بأنه تمت الموافقة على طلب السحب الخاص بك بنجاح.\n\n' +
        '💰 **المبلغ المعتمد:** ' + fmt(req.amount) + ' كوين\n' +
        '📦 **حالة التسليم:** التسليم — إن وجد — يتم يدوياً من قِبل الإدارة.\n\n' +
        '⭐ نرجو منك تقييم تجربتك مع خدمة السحب بالضغط على أحد الخيارات أدناه.'
      )
      .setFooter({ text: 'Batoot Casino • خدمة السحب' })
      .setTimestamp();
    const ratingRow = new ActionRowBuilder().addComponents(
      btn('w:rate:' + req.id + ':1', '⭐ 1', ButtonStyle.Secondary),
      btn('w:rate:' + req.id + ':2', '⭐ 2', ButtonStyle.Secondary),
      btn('w:rate:' + req.id + ':3', '⭐ 3', ButtonStyle.Secondary),
      btn('w:rate:' + req.id + ':4', '⭐ 4', ButtonStyle.Secondary),
      btn('w:rate:' + req.id + ':5', '⭐ 5', ButtonStyle.Success),
    );
    await user.send({ embeds: [dmEmbed], components: [ratingRow] }).catch(err => {
      console.warn('Could not DM withdrawal approval:', err.message);
    });
  } else if (user) {
    const dmEmbed = new EmbedBuilder()
      .setColor(0xed4245)
      .setTitle('❌ تم رفض طلب السحب')
      .setDescription(
        'نأسف لإبلاغك بأنه تم رفض طلب السحب الخاص بك.\n' +
        '💰 **المبلغ المُعاد إلى رصيدك:** ' + fmt(req.amount) + ' كوين\n' +
        'تمت إعادة المبلغ إلى محفظتك داخل البوت.'
      )
      .setFooter({ text: 'Batoot Casino • خدمة السحب' })
      .setTimestamp();
    await user.send({ embeds: [dmEmbed] }).catch(err => {
      console.warn('Could not DM withdrawal rejection:', err.message);
    });
  }
}

client.on('guildMemberAdd', async member => {
  recordMember(member);
  await save().catch(error => console.error('Could not save new member:', error));
  await processInviteJoin(member).catch(error => console.error('Invite reward processing failed:', error));
});
client.on('guildMemberRemove', member => {
  const data = account(member.id);
  data.username = member.user.username || data.username || String(member.id);
  data.tag = member.user.tag || data.tag || data.username;
  data.guildId = member.guild.id;
  data.isMember = false;
  data.leftAt = Date.now();
  save().catch(error => console.error('Could not save departed member:', error));
});

async function publishRedeemCode(message, args) {
  if (!admin(message.author.id)) return message.reply('هذا الأمر مخصص للإدارة فقط.');
  const code = String(args[1] || '').trim().toUpperCase();
  const reward = amountOf(args[2]);
  const maxUses = Number(args[3]);
  const durationMinutes = Number(args[4] || 0);
  if (!/^[A-Z0-9_-]{3,40}$/.test(code) || !reward || !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 100000 || !Number.isSafeInteger(durationMinutes) || durationMinutes < 0 || durationMinutes > 525600) {
    return message.reply('صيغة الأمر: نشر-كود CODE REWARD MAX_USES MINUTES\nمثال: نشر-كود BATOOT2026 500k 100 60\nاجعل الدقائق 0 إذا أردت كوداً بلا انتهاء زمني.');
  }
  db.redeemCodes = db.redeemCodes || {};
  if (db.redeemCodes[code] && db.redeemCodes[code].active && db.redeemCodes[code].uses < db.redeemCodes[code].maxUses) return message.reply('يوجد كود نشط بهذا الاسم بالفعل.');
  const now = Date.now();
  db.redeemCodes[code] = { code, reward, maxUses, uses: 0, createdBy: message.author.id, createdAt: now, expiresAt: durationMinutes > 0 ? now + durationMinutes * 60000 : null, active: true, redeemedBy: [] };
  await save();
  const expiryText = durationMinutes > 0 ? 'ينتهي بعد **' + durationMinutes + '** دقيقة.' : 'بدون انتهاء زمني.';
  return message.reply({ embeds: [new EmbedBuilder().setColor(0x22C55E).setTitle('✅ تم نشر كود استرداد جديد').setDescription('**الكود:** ' + code + '\n**الجائزة:** ' + fmt(reward) + ' كوين\n**عدد الاستخدامات:** ' + maxUses + '\n**الصلاحية:** ' + expiryText).setFooter({ text: 'Batoot Casino • Redeem System' }).setTimestamp()] });
}

async function redeemCodeSubmit(i) {
  const code = String(i.fields.getTextInputValue('code') || '').trim().toUpperCase();
  const entry = db.redeemCodes && db.redeemCodes[code];
  if (!entry || entry.active !== true) return i.editReply('❌ **هذا الكود غير صحيح أو غير متاح.**');
  if (entry.expiresAt && Date.now() >= entry.expiresAt) { entry.active = false; await save(); return i.editReply('⌛ **انتهت صلاحية هذا الكود.**'); }
  if (entry.uses >= entry.maxUses) { entry.active = false; await save(); return i.editReply('🚫 **اكتمل الحد الأقصى لاستخدام هذا الكود.**'); }
  entry.redeemedBy = Array.isArray(entry.redeemedBy) ? entry.redeemedBy : [];
  if (entry.redeemedBy.includes(i.user.id)) return i.editReply('⚠️ **لقد استخدمت هذا الكود مسبقاً.**');
  const wallet = account(i.user.id);
  if (!canAddCoins(wallet, entry.reward)) return i.editReply('تعذر إضافة الجائزة بسبب تجاوز الحد الآمن للرصيد.');
  wallet.coins += entry.reward; entry.uses += 1; entry.redeemedBy.push(i.user.id);
  if (entry.uses >= entry.maxUses) entry.active = false;
  await save();
  return i.editReply('🎉 **تم استرداد الكود بنجاح!**\nتمت إضافة **' + fmt(entry.reward) + '** كوين إلى رصيدك.');
}
const pendingDeleteAllRooms = new Map();

client.on('messageCreate', async message => {
  if (!message.guild || message.author.bot) return;
  if (CFG.guild && message.guild.id !== CFG.guild) return;
  const text = message.content.trim();
  if (!text) return;
  const roomState = db.privateRooms[message.channel.id];
  if (roomState && roomState.status === 'active' && Array.isArray(roomState.mutedMembers) && roomState.mutedMembers.includes(message.author.id)) {
    await message.delete().catch(() => {});
    return;
  }
  const args = text.split(/\s+/);
  const cmd = args[0].toLowerCase();
  const normalizedCommand = text.replace(/\s+/g, '-').toLowerCase();
  try {
    if (['خط', 'الخط', 'line'].includes(normalizedCommand)) {
      const bannerPath = path.join(__dirname, 'assets', 'line-banner.webp');
      if (!fs.existsSync(bannerPath)) return message.reply('❌ صورة الخط غير موجودة. أضف الملف assets/line-banner.webp إلى ملفات البوت.');
      return message.reply({ files: [{ attachment: bannerPath, name: 'line-banner.webp' }] });
    }
    if (['مسح-جميع-الرومات', 'مسح_جميع_الرومات'].includes(normalizedCommand)) {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر مخصص للأونرز فقط.');
      const channels = await message.guild.channels.fetch().catch(() => null);
      if (!channels) return message.reply('❌ تعذر جلب قائمة الرومات. تأكد من صلاحيات البوت.');
      pendingDeleteAllRooms.set(message.author.id, { guildId: message.guild.id, channelId: message.channel.id, expiresAt: Date.now() + 30000 });
      return message.reply('⚠️ **تحذير: سيتم حذف جميع قنوات السيرفر، بما فيها الرومات الصوتية والتصنيفات.**\nللتأكيد خلال 30 ثانية اكتب: `تأكيد-مسح-الرومات`\nلإلغاء العملية، لا تكتب أمر التأكيد.');
    }

    if (['تأكيد-مسح-الرومات', 'تأكيد_مسح_الرومات', 'تأكيد-مسح-الرومات'].includes(normalizedCommand)) {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر مخصص للأونرز فقط.');
      const pending = pendingDeleteAllRooms.get(message.author.id);
      if (!pending || pending.guildId !== message.guild.id || pending.channelId !== message.channel.id || Date.now() > pending.expiresAt) {
        pendingDeleteAllRooms.delete(message.author.id);
        return message.reply('❌ لا توجد عملية حذف معلقة. اكتب `مسح-جميع-الرومات` أولاً.');
      }
      pendingDeleteAllRooms.delete(message.author.id);
      const channels = await message.guild.channels.fetch().catch(() => null);
      if (!channels) return message.reply('❌ تعذر جلب الرومات. لم يتم حذف أي روم.');
      const ordered = [...channels.values()].filter(channel => channel && typeof channel.delete === 'function' && channel.type !== null && channel.type !== undefined).sort((a, b) => Number(a.type === ChannelType.GuildCategory) - Number(b.type === ChannelType.GuildCategory));
      let deleted = 0;
      let failed = 0;
      for (const channel of ordered) {
        try { await channel.delete('Mass channel deletion confirmed by server owner'); deleted += 1; }
        catch (error) { failed += 1; console.error('Could not delete channel ' + channel.id + ':', error.message); }
      }
      const report = '✅ انتهت العملية. تم حذف **' + deleted + '** روم.' + (failed ? '\n⚠️ تعذر حذف **' + failed + '** روم بسبب الصلاحيات أو قيود Discord.' : '');
      await message.author.send(report).catch(() => {});
      return;
    }
    if (['te', 'تعديل-الحد', 'تعديل-رقم-الحد'].includes(cmd)) {
      if (!admin(message.author.id)) return message.reply('❌ هذا الأمر للإدارة فقط.');
      const target = message.mentions.users.first();
      const expression = args[2] || '';
      const addedNumbers = expression.split('+').map(value => value.trim());
      if (!target || !/^\\d+(?:\\+\\d+)*$/.test(expression) || addedNumbers.some(value => !Number.isSafeInteger(Number(value)) || Number(value) < 0 || Number(value) > 1000000)) {
        return message.reply('الاستخدام: `te @اللاعب رقم+رقم+رقم`\nمثال: `te @Ahmed 10+8+5`');
      }
      const game = Object.values(db.games || {}).find(g =>
        g && g.mode === 'close' && g.status === 'playing' &&
        g.channel === message.channel.id && [String(g.p1), String(g.p2)].includes(target.id)
      );
      if (!game) return message.reply('❌ ما لقيت لعبة حد تقريبي نشطة لهذا اللاعب في هذا الروم.');
      game.closeNumbers = game.closeNumbers || {};
      game.closeSums = game.closeSums || {};
      game.closeRemaining = game.closeRemaining || {};
      const numbers = addedNumbers.map(Number);
      const currentNumbers = Array.isArray(game.closeNumbers[target.id]) ? game.closeNumbers[target.id] : [];
      const addedTotal = numbers.reduce((sum, number) => sum + number, 0);
      const currentTotal = Number(game.closeSums[target.id] || 0);
      const newTotal = currentTotal + addedTotal;
      if (!Number.isSafeInteger(newTotal)) return message.reply('❌ مجموع الأرقام أكبر من الحد المسموح.');
      game.closeNumbers[target.id] = currentNumbers.concat(numbers);
      game.closeSums[target.id] = newTotal;
      game.closeRemaining[target.id] = Math.max(0, Number(game.closeMax || 0) - newTotal);
      await save();
      await editGame(game, 'تمت إضافة أرقام اللاعب', null, gameRows(game));
      return message.reply('✅ تمت إضافة **' + numbers.join(' + ') + '** إلى أرقام <@' + target.id + '>.\nالمجموع الجديد: **' + newTotal + '**.');
    }

    if (['bonus', '.bonus', 'بونص'].includes(cmd)) {
      if (!admin(message.author.id)) return message.reply('❌ هذا الأمر للإدارة فقط.');
      const range = String(args[1] || '').match(/^(\d{1,3})-(\d{1,3})%?$/);
      const duration = parseBonusDuration(args[2]);
      if (!range || !duration) return message.reply('❎ الصيغة: `.bonus 1-100% 5m`\nالنسبة من 1 إلى 100، والمدة مثل 5m أو 2h أو 1d.');
      const minPercent = Number(range[1]), maxPercent = Number(range[2]);
      if (minPercent < 1 || maxPercent > 100 || minPercent > maxPercent) return message.reply('❎ النسبة غير صحيحة. استخدم نطاقاً من 1% إلى 100%.');
      const now = Date.now();
      db.settings.rechargeBonus = { active: true, minPercent, maxPercent, startedAt: now, endsAt: now + duration, startedBy: message.author.id };
      await save();
      return message.channel.send({ content: args.slice(3).includes('@everyone') ? '@everyone' : undefined, allowedMentions: { parse: args.slice(3).includes('@everyone') ? ['everyone'] : [] }, embeds: [new EmbedBuilder().setColor(0xf1c40f)
        .setTitle('🎁 تفعيل بونص شحن عشوائي!')
        .setDescription('تم تفعيل بونص الشحن بنجاح!\n\n🎲 كل عضو يشحن يحصل على نسبة عشوائية خلال مدة الحدث.\n🔒 يُضاف البونص تلقائياً إلى رصيد العضو.')
        .addFields(
          { name: '📊 نطاق النسبة', value: minPercent + '% - ' + maxPercent + '%', inline: true },
          { name: '⏱️ مدة الحدث', value: args[2], inline: true },
        ).setFooter({ text: 'Batoot Casino' }).setTimestamp()] });
    }
    if (['bonusoff', '.bonusoff', 'إيقاف-البونص'].includes(cmd)) {
      if (!admin(message.author.id)) return message.reply('❌ هذا الأمر للإدارة فقط.');
      if (db.settings.rechargeBonus) db.settings.rechargeBonus.active = false;
      await save();
      return message.reply('⛔ تم إيقاف بونص الشحن.');
    }
    if (['backup', 'باكاب', 'باك-اب', 'نسخة-احتياطية'].includes(cmd)) {
      if (!CFG.owners.includes(String(message.author.id))) {
        return message.reply('❌ هذا الأمر مخصص للأونرز فقط.');
      }
      if (!GH_TOKEN) {
        return message.reply('❌ النسخ الاحتياطي غير جاهز: متغير GITHUB_TOKEN غير موجود.');
      }
      if (githubDataBlocked) {
        return message.reply('❌ النسخ الاحتياطي متوقف لحماية البيانات. تحقق من إعداد المستودع الخاص وصلاحيات التوكن.');
      }

      // Wait for any queued save, then write the latest local database and upload it.
      await writeChain.catch(() => {});
      const backupContent = JSON.stringify(db, null, 2);
      const tempPath = FILE + '.tmp';
      await fs.promises.writeFile(tempPath, backupContent, 'utf8');
      await fs.promises.rename(tempPath, FILE);
      await pushGitHubData(backupContent);
      if (!githubFileSha || githubDataBlocked) {
        return message.reply('❌ لم يتم تأكيد النسخ الاحتياطي. راجع سجلات البوت.');
      }
      return message.reply('✅ **تم إنشاء النسخة الاحتياطية بنجاح!**\n📦 تم حفظ بيانات المستخدمين والأرصدة في مستودع GitHub الخاص.');
    }

    if (cmd === 'setoninvite') {
      if (!CFG.owners.includes(message.author.id)) return message.reply('هذا الأمر مخصص للأونرات فقط.');
      db.settings = db.settings || {};
      db.settings.invitesEnabled = !db.settings.invitesEnabled;
      if (db.settings.invitesEnabled) await refreshInviteSnapshot(message.guild);
      await save();
      return message.reply(db.settings.invitesEnabled
        ? '✅ تم تشغيل نظام الانفايت. كل عضو جديد عبر دعوتك يمنحك **30,000,000** عملة.'
        : '⛔ تم إيقاف نظام الانفايت.');
    }
    if (await handleGoldenOwnerCommands(message, { db, save, ownerIds: CFG.owners, adminIds: CFG.admins, finishTournament, refreshTournamentBoard })) return;
    if (await handleAdminCommands(message, { isAdmin: admin, db, save })) return;
    if (await handleGoldenUtilities(message, { isAdmin: admin })) return;
    if (await handleGoldenExtras(message, { account, save, premiumRoleId: process.env.GOLDEN_PREMIUM_ROLE_ID || '', suggestionChannelId: process.env.SUGGESTION_CHANNEL_ID || '' })) return;
    if (await handleGoldenSocial(message, { account, save, premiumRoleId: process.env.GOLDEN_PREMIUM_ROLE_ID || '' })) return;
    if (await handleGoldenCatalog(message, { ownerId: CFG.owner, ownerIds: CFG.owners })) return;
    if (cmd === 'ربط') return withLock('link-request:' + message.author.id, () => requestAccountLink(message, args));
    if (cmd === 'سحب') return withLock('linked-withdraw:' + message.author.id, () => requestLinkedWithdrawal(message, args));
    if (cmd === 'إيداع' || cmd === 'ايداع') {
      const partnerId = linkedTo(message.author.id);
      const lockKey = 'linked-deposit:' + [message.author.id, partnerId || 'none'].sort().join(':');
      return withLock(lockKey, () => depositToLinkedPartner(message, args));
    }
    if (cmd === 'فصل') return withLock('link-unlink:' + message.author.id, () => unlinkAccounts(message, args));
    if (['نشر-كود', 'انشاء-كود'].includes(cmd)) return publishRedeemCode(message, args);
    if (['تحويل', 'transfer', 'pay'].includes(cmd)) return createMemberTransfer(message, args);
    if (cmd === 'شحن') {
      const parsed = legacyAdminAmount(args[1]);
      if (parsed.error || !Number.isSafeInteger(parsed.value) || parsed.value <= 0) {
        return message.reply('❎ **صيغة الشحن غير صحيحة**\\nمثال: `شحن 10m`');
      }
      db.pendingRecharges = db.pendingRecharges || {};
      const duplicateAmount = Object.values(db.pendingRecharges).find(req =>
        req && req.status === 'pending' &&
        req.guildId === message.guild.id &&
        req.channelId === message.channel.id &&
        req.grossAmount === parsed.value
      );
      if (duplicateAmount) {
        return message.reply('⏳ يوجد طلب شحن بنفس المبلغ لم يصل تأكيده بعد. انتظر تأكيد ProBot ثم أعد الشحن.');
      }
      const expectedNet = Math.floor(parsed.value * 0.95);
      if (!Number.isSafeInteger(expectedNet) || expectedNet <= 0) {
        return message.reply('❎ المبلغ صغير جداً بعد احتساب ضريبة ProBot.');
      }
      const requestId = crypto.randomUUID().replace(/-/g, '');
      const request = db.pendingRecharges[requestId] = {
        id: requestId,
        userId: message.author.id,
        guildId: message.guild.id,
        channelId: message.channel.id,
        receiverId: CFG.creditRecipient,
        grossAmount: parsed.value,
        expectedNet,
        status: 'pending',
        createdAt: Date.now(),
        commandMessageId: message.id,
      };
      await save();
      try {
        const sent = await message.channel.send('#credit ' + CFG.creditRecipient + ' ' + String(parsed.value));
        request.creditCommandMessageId = sent.id;
        await save();
      } catch (error) {
        request.status = 'send_failed';
        request.failedAt = Date.now();
        await save();
        console.error('[PROBOT RECHARGE] failed to send credit command:', error);
        return message.reply('❎ تعذر إرسال طلب التحويل إلى ProBot. لم تتم إضافة رصيد.');
      }
      return message.reply('✅ تم إنشاء طلب الشحن بمبلغ **' + fmt(parsed.value) +
        '**. بمجرد تأكيد ProBot للتحويل، سيُضاف المبلغ الصافي تلقائياً إلى محفظتك. لا تحتاج لإعادة الأمر.');
    }
    if (cmd === 'withdraw' && message.channel.id === CFG.withdrawRoom) return message.channel.send(withdrawPanel());
    if (['فلوس', 'money', 'رصيدي', 'balance'].includes(cmd)) return balance(message, message.mentions.users.first() || message.author);
    if (['يومي', 'دايلي', 'daily'].includes(cmd)) return withLock('daily:' + message.author.id, () => claimDaily(message));
    if (['عمل', 'work'].includes(cmd)) return withLock('work:' + message.author.id, () => workForCoins(message));
    if (['ملف', 'معلومات', 'ملفي', 'profile', 'بروفايل'].includes(cmd)) return showLegacyAccountInfo(message, message.mentions.users.first() || message.author);
    if (['تحويلاتي', 'history'].includes(cmd)) return showTransferHistory(message, message.author);
    if (['سجل-اداري', 'adminlog'].includes(cmd)) return showAdminLog(message);
    if (['توب', 'top'].includes(cmd)) {
      await message.guild.members.fetch().catch(() => {});
      const ranked = Object.entries(db.users)
        .filter(([id, data]) => message.guild.members.cache.has(id) && data.hideBalance !== true)
        .sort((a, b) => b[1].coins - a[1].coins)
        .slice(0, 10);
      const lines = ranked.map(([id, data], i) =>
        '**#' + (i + 1) + '. ' + (client.users.cache.get(id) || message.guild.members.cache.get(id).user).toString() + '** - `' + fmt(data.coins) + '`'
      );
      const embed = new EmbedBuilder()
        .setAuthor({ name: 'توب رصيد' })
        .setThumbnail(client.user.displayAvatarURL({ dynamic: true }))
        .setColor(0x3498db)
        .setDescription(lines.length ? lines.join('\n') : 'لا توجد أرصدة مسجلة.')
        .setFooter({ text: message.guild.name })
        .setTimestamp();
      return message.reply({ embeds: [embed] });
    }
    if (['hideme', 'اخفاء-رصيدي'].includes(cmd)) {
      const wallet = account(message.author.id);
      if (wallet.hideBalance === true) return message.reply('🔒 رصيدك مخفي بالفعل. استخدم `unhideme` لإظهاره.');
      wallet.hideBalance = true;
      await save();
      return message.reply('🔒 تم إخفاء رصيدك من أمر فلوس والترتيب. رصيدك الحقيقي لم يتغير.');
    }
    if (['unhideme', 'اظهار-رصيدي'].includes(cmd)) {
      const wallet = account(message.author.id);
      if (wallet.hideBalance !== true) return message.reply('رصيدك ظاهر بالفعل.');
      wallet.hideBalance = false;
      await save();
      return message.reply('🔓 تم إظهار رصيدك مجدداً.');
    }
    if (cmd === 'كاش') {
      const wallet = account(message.author.id);
      const amount = Math.max(0, Number(wallet.cashback) || 0);
      const embed = makeEmbed('💸 رصيد الكاش باك',
        'رصيدك المتاح: **' + fmt(amount) + '** كوين\nتحصل على 2.5% من قيمة الرهان عند الخسارة في التحديات.')
        .setColor(0x2ecc71);
      const row = new ActionRowBuilder().addComponents(btn('cash:withdraw', 'سحب الكاش باك', ButtonStyle.Success));
      return message.reply({ embeds: [embed], components: [row] });
    }
    if (['tax', 'ضريبة', 'ضريبه'].includes(cmd)) {
      const amount = amountOf(args.slice(1).join(''));
      if (!amount) return message.reply('الاستخدام: `tax 1m` أو `ضريبة 500k`');
      const total = Math.floor(amount * 20 / 19 + 1);
      const tax = total - amount;
      return message.reply({ embeds: [makeEmbed('🧾 حاسبة الضريبة',
        'المبلغ الصافي: **' + fmt(amount) + '** كوين\nالضريبة: **' + fmt(tax) + '** كوين\nالمبلغ المطلوب إرساله: **' + fmt(total) + '** كوين').setColor(0x3498db)] });
    }
    if (['totalcoins', 'مجموع-الفلوس'].includes(cmd)) {
      if (!admin(message.author.id)) return message.reply('هذا الأمر للإدارة فقط.');
      const total = Object.values(db.users).reduce((sum, user) => sum + (Number.isSafeInteger(Number(user.coins)) && Number(user.coins) > 0 ? Number(user.coins) : 0), 0);
      return message.reply({ embeds: [makeEmbed('💰 مجموع أرصدة الأعضاء', 'الإجمالي: **' + fmt(total) + '** كوين\nعدد الحسابات: **' + fmt(Object.keys(db.users).length) + '**').setColor(0x2ecc71)] });
    }
    if (['totalwithdraw', 'مجموع-السحوبات'].includes(cmd)) {
      if (!admin(message.author.id)) return message.reply('هذا الأمر للإدارة فقط.');
      const rows = Object.values(db.withdrawals || {});
      const approved = rows.filter(row => row && row.status === 'approved');
      const total = approved.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      return message.reply({ embeds: [makeEmbed('📤 إحصائيات السحوبات',
        'إجمالي السحوبات المقبولة والمسجلة: **' + fmt(total) + '** كوين\nعدد الطلبات المقبولة: **' + fmt(approved.length) + '**\nالطلبات المعلقة: **' + fmt(rows.filter(row => row && row.status === 'pending').length) + '**').setColor(0x3498db)] });
    }
    if (cmd === 'رومي' || ['add', 'اضافة', 'إضافة', 'rem', 'remove', 'حذف', 'ازالة', 'إزالة', 'hide', 'اخفاء', 'إخفاء', 'show', 'اظهار', 'إظهار', 'unallow', 'منع', 'reallow', 'سماح', 'rename', 'تسمية', 'اسم', 'اعضاء-الروم', 'roommembers'].includes(cmd)) {
      const handled = await privateRoomCommand(message, args);
      if (handled !== false) return handled;
    }
    if (['!post', '!roompanel'].includes(cmd)) {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('هذا الأمر للأونرز فقط.');
      await postPrivateRoomPanel(message.channel);
      return message.reply('✅ تم نشر لوحة حجز الرومات في هذه القناة.');
    }
    if (['!setpr', '!سعر-الروم'].includes(cmd)) {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('هذا الأمر للأونرز فقط.');
      const price = amountOf(args[1]);
      if (!price) return message.reply('الاستخدام: `!setpr 5000000` أو `سعر-الروم 5m`');
      db.settings.privateRoomPrice = price;
      await save();
      await refreshPrivateRoomPanel();
      return message.reply('✅ تم تغيير سعر الروم إلى **' + fmt(price) + '** كوين وتحديث اللوحة.');
    }
    if (['!rstroomhere', '!حذف-رومي'].includes(cmd)) {
      const room = db.privateRooms[message.channel.id];
      if (!room || room.status !== 'active') return message.reply('هذا الأمر يعمل داخل روم خاصة نشطة فقط.');
      if (room.owner !== message.author.id && !CFG.owners.includes(String(message.author.id))) return message.reply('هذا الأمر لصاحب الروم أو الأونرز فقط.');
      await expirePrivateRoom(room);
      await message.author.send('✅ تم إنهاء الروم الخاصة وتحرير الحجز.').catch(() => {});
      return;
    }
    if (cmd === '!rooms' || cmd === 'الرومات') {
      if (!admin(message.author.id)) return message.reply('هذا الأمر للإدارة فقط.');
      const rooms = activePrivateRooms();
      const body = rooms.length ? rooms.map((room, index) => (index + 1) + '. <#' + room.channelId + '> — <@' + room.owner + '> — تنتهي <t:' + Math.floor(room.expiresAt / 1000) + ':R>').join('\n') : 'لا توجد رومات محجوزة حالياً.';
      return message.reply({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle('🏠 الرومات الخاصة النشطة')
        .setDescription(body + '\n\nالسعر الحالي: **' + fmt(privateRoomPrice()) + '** كوين\nالمتاح: **' + Math.max(0, 10 - rooms.length) + '/10**')] });
    }
    if (cmd === '!rstroom') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('هذا الأمر للأونرز فقط.');
      const rooms = activePrivateRooms();
      for (const room of rooms) await expirePrivateRoom(room);
      await refreshPrivateRoomPanel();
      return message.reply('✅ تم إنهاء ' + rooms.length + ' روم خاصة وتحديث لوحة الحجز.');
    }
    if (cmd === 'سعر-الروم') {
      if (!CFG.owners.includes(message.author.id)) return message.reply('هذا الأمر للأونرز فقط.');
      const price = amountOf(args[1]);
      if (!price) return message.reply('الاستخدام: `سعر-الروم 1m`');
      db.settings.privateRoomPrice = price;
      await save();
      await refreshPrivateRoomPanel();
      return message.reply('تم تحديث سعر حجز الروم إلى **' + fmt(price) + '** كوين.');
    }
    if (cmd === '!حذف-جميع-الرتب' || cmd === 'حذف-جميع-الرتب') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر للأونرز فقط.');
      if (args[1] !== 'تأكيد') {
        return message.reply('⚠️ هذا الأمر سيحذف **كل الرتب القابلة للحذف** في السيرفر. سيُبقي رتبة @everyone والرتب المُدارة من البوتات والتكاملات والرتب الأعلى من رتبة البوت. قد تتأثر صلاحيات الأعضاء والوصول إلى القنوات.\nللتأكيد اكتب: `!حذف-جميع-الرتب تأكيد`');
      }
      if (!message.guild) return message.reply('❌ استخدم الأمر داخل السيرفر.');
      const me = message.guild.members.me;
      if (!me || !me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        return message.reply('❌ البوت يحتاج صلاحية Manage Roles لحذف الرتب.');
      }
      const notice = await message.channel.send('🗑️ بدأ حذف الرتب القابلة للإدارة بناءً على طلب الأونر...');
      const roles = await message.guild.roles.fetch();
      const deletableRoles = [...roles.values()]
        .filter(role => role && role.id !== message.guild.id && !role.managed && role.editable)
        .sort((a, b) => b.position - a.position);
      let deleted = 0, failed = 0;
      for (const role of deletableRoles) {
        try {
          await role.delete('Mass role deletion requested by server owner');
          deleted++;
        } catch (error) {
          failed++;
          console.error('Role deletion failed:', role.id, error);
        }
      }
      try {
        await notice.edit('✅ انتهت العملية. تم حذف **' + deleted + '** رتبة، وتعذر حذف **' + failed + '** رتبة بسبب الصلاحيات أو قيود Discord. تم الإبقاء على @everyone والرتب المُدارة.');
      } catch {}
      return;
    }
    if (cmd === '!حذف-جميع-الرومات' || cmd === 'حذف-جميع-الرومات') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر للأونرز فقط.');
      if (args[1] !== 'تأكيد') {
        return message.reply('⚠️ هذا الأمر سيحذف **كل قنوات السيرفر** بما فيها المخفية والتصنيفات والرومات الصوتية.\nللتأكيد اكتب: `!حذف-جميع-الرومات تأكيد`');
      }
      if (!message.guild) return message.reply('❌ استخدم الأمر داخل السيرفر.');
      const me = message.guild.members.me;
      if (!me || !me.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
        return message.reply('❌ البوت يحتاج صلاحية Manage Channels لحذف الرومات.');
      }
      const notice = await message.channel.send('🗑️ بدأ حذف جميع قنوات السيرفر بناءً على طلب الأونر...');
      const channels = await message.guild.channels.fetch();
      const ordered = [...channels.values()].filter(ch => ch && ch.deletable)
        .sort((a, b) => (a.type === ChannelType.GuildCategory ? 1 : 0) - (b.type === ChannelType.GuildCategory ? 1 : 0));
      let deleted = 0, failed = 0;
      for (const channel of ordered) {
        try { await channel.delete('Mass channel deletion requested by server owner'); deleted++; }
        catch (error) { failed++; console.error('Channel deletion failed:', channel.id, error); }
      }
      try {
        await notice.edit('✅ انتهت العملية. تم حذف **' + deleted + '** روم، وتعذر حذف **' + failed + '** روم بسبب الصلاحيات أو أخطاء Discord.');
      } catch {}
      return;
    }
    if (cmd === '!انتهاء-البطولة' || cmd === 'انتهاء-البطولة') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر للأونرز فقط.');
      const tournament = activeTournament();
      if (!tournament) return message.reply('لا توجد بطولة نشطة حالياً.');
      tournament.status = 'finished';
      tournament.finishedAt = Date.now();
      await save();
      return message.reply('✅ تم إنهاء البطولة. لم يتم توزيع جوائز أو استرجاع رسوم أو بدء أي مواجهات.');
    }
    if (cmd === '!بطولة' || cmd === '!competition') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر للأونرز فقط.');
      if (activeTournament()) return message.reply('توجد بطولة نشطة بالفعل. أنهِها أو ألغها أولاً.');
      const entryFee = amountOf(args[1]), prize = amountOf(args[2]), duration = parseBonusDuration(args[3]);
      if (!entryFee || !prize || !duration) return message.reply('الاستخدام: `!بطولة رسوم-الدخول الجائزة المدة`\nمثال: `!بطولة 10m 500m 24h`');
      const tournament = {
        id: crypto.randomUUID().replace(/-/g, '').slice(0, 16), type: 'approx-knockout',
        status: 'active', startsAt: Date.now(), endsAt: Date.now() + duration,
        entryFee, prize, participants: {}, matches: [], round: 0, winners: [],
      };
      db.tournaments[tournament.id] = tournament;
      const channel = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
      if (!channel || !channel.isTextBased()) { delete db.tournaments[tournament.id]; return message.reply('روم البطولات غير متاح.'); }
      const row = new ActionRowBuilder().addComponents(btn('tour:join:' + tournament.id, 'اشتراك بالبطولة', ButtonStyle.Success));
      const announcement = await channel.send({ embeds: [new EmbedBuilder().setColor(0xf1c40f).setTitle('🏆 بطولة الحد التقريبي')
        .setDescription('💰 رسوم الدخول: **' + fmt(entryFee) + '** كوين\n🥇 جائزة البطل: **' + fmt(prize) + '** كوين\n⏳ يغلق التسجيل <t:' + Math.floor(tournament.endsAt / 1000) + ':R>\n\nاضغط زر الاشتراك للمشاركة. بعد انتهاء التسجيل يوزع البوت اللاعبين عشوائياً، والفائز يتأهل حتى يتحدد البطل.')
        .setFooter({ text: 'Batoot Casino • خروج المغلوب' })], components: [row] }).catch(() => null);
      if (!announcement) { delete db.tournaments[tournament.id]; return message.reply('تعذر نشر إعلان البطولة.'); }
      tournament.announcementId = announcement.id;
      await save();
      return message.reply('✅ تم إنشاء بطولة الحد التقريبي ونشر زر الاشتراك في روم البطولات.');
    }
    if (cmd === '!cancelcompetition') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر للأونرز فقط.');
      if (activeTournament()) return message.reply('توجد بطولة نشطة بالفعل. ألغها أولاً باستخدام `!cancelcompetition`.');
      const days = Number(String(args[1] || '').replace(/[^0-9]/g, ''));
      const top10 = amountOf(args[2]), first = amountOf(args[3]), second = amountOf(args[4]), third = amountOf(args[5]);
      if (!Number.isInteger(days) || days < 1 || days > 30 || !top10 || !first || !second || !third) {
        return message.reply('الاستخدام: `!competition 2d 100m 500m 1000m 3000m`\nالترتيب: مدة البطولة، جائزة المراكز 4-10، الأول، الثاني، الثالث.');
      }
      const tournament = {
        id: crypto.randomUUID().replace(/-/g, '').slice(0, 16),
        status: 'active', startsAt: Date.now(), endsAt: Date.now() + days * 86400000,
        prizes: { top10, first, second, third }, participants: {}, messageId: null,
      };
      db.tournaments[tournament.id] = tournament;
      const channel = await client.channels.fetch(CFG.tournamentRoom).catch(() => null);
      if (!channel || !channel.isTextBased()) { delete db.tournaments[tournament.id]; return message.reply('روم البطولة غير متاح. تحقق من TOURNAMENT_ROOM_ID.'); }
      const embed = new EmbedBuilder().setColor(0xf1c40f).setTitle('🏆 بطولة Batoot Casino')
        .setDescription('**المدة:** ' + days + ' يوم\n**المركز الأول:** ' + fmt(first) + '\n**المركز الثاني:** ' + fmt(second) +
          '\n**المركز الثالث:** ' + fmt(third) + '\n**المراكز 4-10:** ' + fmt(top10) + ' لكل مركز\n\nتنتهي <t:' + Math.floor(tournament.endsAt / 1000) + ':R>.')
        .setFooter({ text: 'يتم احتساب نقاط البطولة من رهانات التحديات المقبولة.' }).setTimestamp();
      const announcement = await channel.send({ embeds: [embed] }).catch(() => null);
      if (!announcement) { delete db.tournaments[tournament.id]; return message.reply('تعذر نشر إعلان البطولة.'); }
      tournament.announcementId = announcement.id;
      await save();
      await refreshTournamentBoard(tournament);
      return message.reply('✅ تم إنشاء البطولة ونشرها في روم البطولات.');
    }
    if (cmd === '!cancelcompetition') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('❌ هذا الأمر للأونرز فقط.');
      const tournament = activeTournament();
      if (!tournament) return message.reply('لا توجد بطولة نشطة حالياً.');
      await finishTournament(tournament, true);
      return message.reply('تم إلغاء البطولة.');
    }
    if (cmd === 'توب-البطولة') {
      const tournament = activeTournament();
      if (!tournament) return message.reply('لا توجد بطولة نشطة حالياً.');
      await refreshTournamentBoard(tournament);
      return message.reply('تم تحديث ترتيب البطولة في روم البطولات.');
    }
    if (cmd === 'setmoney') {
      if (!CFG.owners.includes(String(message.author.id))) return message.reply('هذا الأمر للأونرز فقط.');
      const target = await targetUser(message, args[1]);
      const amount = amountOf(args[2]);
      if (!target || !amount) return message.reply('الاستخدام: `setmoney @عضو 500k`');
      const wallet = account(target.id);
      const previous = wallet.coins;
      wallet.coins = amount;
      logAdminAction({ admin: message.author.id, target: target.id, amount, action: 'تعيين الرصيد (كان ' + fmt(previous) + ')', balanceAfter: amount });
      await save();
      return message.reply('✅ تم تعيين رصيد ' + target + ' إلى **' + fmt(amount) + '** كوين.');
    }
    if (['add', 'اضافة', 'إضافة'].includes(cmd)) return adminBalance(message, args, true);
    if (['rmv', 'remove', 'ازالة', 'إزالة'].includes(cmd)) return adminBalance(message, args, false);
    if (['بلاك_جاك', 'blackjack', 'بلاكجاك'].includes(cmd)) {
      const amount = amountOf(args[1]);
      return withLock('blackjack-start:' + message.author.id, () => startBlackjack(message, amount));
    }
    if (['عجلة', 'wheel', 'roulette'].includes(cmd)) {
      const amount = amountOf(args[1]);
      return withLock('wheel-start:' + message.author.id, () => startWheel(message, amount));
    }
    if (['تحدي', 'challenge'].includes(cmd)) return challenge(message, args);
    if (['مساعدة', 'help'].includes(cmd)) {
      return message.reply({ embeds: [makeEmbed('أوامر Batoot Casino',
        'فلوس @عضو — عرض الرصيد\nيومي — مكافأة كل 24 ساعة\nعمل — عمل كل ساعة\nملفي — عرض ملفك وإحصائياتك\nتحويل @عضو مبلغ — تحويل مع تأكيد\nربط @عضو — ربط محفظتين بموافقة الطرف الثاني\nإيداع مبلغ / سحب مبلغ — نقل رصيد بين المحفظتين المرتبطتين\nفك @عضو — فصل الحساب المرتبط\ntax مبلغ / ضريبة مبلغ — حساب الضريبة\nhideme / unhideme — إخفاء أو إظهار رصيدك\nتحويلاتي — سجل تحويلاتك\nتوب — أعلى الأرصدة الظاهرة\nadd / اضافة @عضو مبلغ — إضافة رصيد للإدارة\nrmv / ازالة @عضو مبلغ — خصم رصيد للإدارة\nsetmoney @عضو مبلغ — تعيين الرصيد (الأونر فقط)\ntotalcoins / totalwithdraw — إحصائيات مالية للإدارة\nشحن مبلغ — شحن عبر ProBot\nwithdraw — لوحة طلب السحب\nسجل-اداري — سجل عمليات الإدارة\nحجز روم — من لوحة الرومات الخاصة في روم الحجوزات\nرومي — تفاصيل رومك الخاصة\nadd @عضو / rem @عضو — إدارة أعضاء رومك\nسعر-الروم مبلغ — تغيير سعر الحجز (الأونرز فقط)').setColor(0x9B59B6)] });
    }
  } catch (error) {
    console.error('messageCreate:', error);
    await message.reply('حدث خطأ غير متوقع. حاول مرة أخرى أو تواصل مع الإدارة.').catch(() => {});
  }
});

client.on('interactionCreate', async i => {
  try {
    if (i.isModalSubmit() && i.customId === 'redeem:modal') {
      await i.deferReply({ ephemeral: true });
      return withLock('redeem:' + i.user.id, () => redeemCodeSubmit(i));
    }
    if (i.isModalSubmit() && i.customId === 'w:modal') {
      await i.deferReply({ ephemeral: true });
      return withLock('withdrawal-modal:' + i.user.id, () => withdrawalModal(i));
    }
    if (i.isStringSelectMenu() && i.customId.startsWith('bot-challenge:')) {
      return withLock('bot-challenge:' + i.customId.split(':')[1], () => botChallengeSelect(i));
    }
    if (!i.isButton()) return;
    if (i.customId.startsWith('tour:join:')) {
      const tournamentId = i.customId.split(':')[2];
      return withLock('tournament:' + tournamentId, async () => {
        const tournament = db.tournaments && db.tournaments[tournamentId];
        if (!tournament || tournament.status !== 'active' || Date.now() >= tournament.endsAt) return ephemeral(i, 'انتهى التسجيل أو البطولة غير متاحة.');
        if (tournament.participants && tournament.participants[i.user.id]) return ephemeral(i, 'أنت مشترك بالفعل في البطولة.');
        const wallet = account(i.user.id);
        if (wallet.coins < tournament.entryFee) return ephemeral(i, 'رصيدك غير كافٍ. رسوم الدخول: ' + fmt(tournament.entryFee));
        wallet.coins -= tournament.entryFee;
        tournament.participants = tournament.participants || {};
        tournament.participants[i.user.id] = { joinedAt: Date.now(), paid: tournament.entryFee };
        await save();
        const count = Object.keys(tournament.participants).length;
        const updated = new EmbedBuilder().setColor(0xf1c40f).setTitle('🏆 بطولة الحد التقريبي')
          .setDescription('💰 رسوم الدخول: **' + fmt(tournament.entryFee) + '** كوين\n🥇 جائزة البطل: **' + fmt(tournament.prize) + '** كوين\n👥 المشتركين: **' + count + '**\n⏳ يغلق التسجيل <t:' + Math.floor(tournament.endsAt / 1000) + ':R>\n\nاضغط زر الاشتراك للمشاركة.');
        await i.message.edit({ embeds: [updated], components: i.message.components }).catch(() => {});
        return ephemeral(i, '✅ تم اشتراكك بالبطولة وخصم **' + fmt(tournament.entryFee) + '** كوين.');
      });
    }
    if (i.customId === 'redeem:open') {
      const modal = new ModalBuilder().setCustomId('redeem:modal').setTitle('Redeem Code');
      const codeInput = new TextInputBuilder().setCustomId('code').setLabel('أدخل كود الاسترداد').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40).setPlaceholder('مثال: BATOOT2026');
      modal.addComponents(new ActionRowBuilder().addComponents(codeInput));
      return i.showModal(modal);
    }
    if (i.customId === 'cash:withdraw') {
      return withLock('cashback:' + i.user.id, async () => {
        const wallet = account(i.user.id);
        const base = Math.floor(Number(wallet.cashback) || 0);
        if (base <= 0) return ephemeral(i, 'ليس لديك رصيد كاش باك للسحب.');
        const expiry = typeof wallet.primeExpires === 'number' ? wallet.primeExpires : (Date.parse(wallet.primeExpires) || 0);
        const isPrime = expiry > Date.now();
        const payout = isPrime ? base * 2 : base;
        if (!Number.isSafeInteger(payout) || !canAddCoins(wallet, payout)) return ephemeral(i, 'تعذر سحب الكاش باك بسبب تجاوز الحد الآمن للرصيد.');
        wallet.cashback = 0;
        wallet.coins += payout;
        await save();
        const embed = makeEmbed('✅ تم سحب الكاش باك',
          'تمت إضافة **' + fmt(payout) + '** كوين إلى محفظتك.' + (isPrime ? '\n👑 تمت مضاعفة المكافأة بسبب Prime.' : ''))
          .setColor(0x2ecc71);
        return i.update({ embeds: [embed], components: [] });
      });
    }
    const parts = i.customId.split(':');
    const family = parts[0];
    if (i.customId === 'r:buy') return withLock('private-room-buy:global', () => buyPrivateRoom(i));
    if (i.customId.startsWith('bmt:')) return withLock('bot-mini:' + i.customId.split(':')[2], () => botMiniGameButton(i));
    if (i.customId.startsWith('bm:')) return withLock('bot-mini:' + i.customId.split(':')[2], () => botMiniGameButton(i));
    if (i.customId.startsWith('bj:')) return withLock('blackjack:' + i.customId.split(':')[2], () => blackjackButton(i));
    if (i.customId.startsWith('wh:')) return withLock('wheel:' + i.customId.split(':')[2], () => wheelButton(i));
    if (!['t', 'c', 'g', 'w', 'l'].includes(family)) return;
    // Lock by the underlying request/game ID, not by button action. A confirm,
    // reject, roll, or duplicate click on the same object cannot race another.
    const resourceId = family === 'w' && parts[1] === 'open'
      ? 'open:' + i.user.id
      : (family === 'w' && parts[1] === 'rate' ? parts[2] : parts[parts.length - 1]);
    return withLock(family + ':' + resourceId, async () => {
      if (family === 't') return transferButton(i, parts);
      if (family === 'c') return creditReviewButton(i, parts);
      if (family === 'g') return gameButton(i, parts);
      if (family === 'w') return withdrawalButton(i, parts);
      if (family === 'l') return linkedAccountButton(i, parts);
    });
  } catch (error) {
    console.error('interactionCreate:', error);
    await ephemeral(i, 'حدث خطأ أثناء تنفيذ العملية. تواصل مع الإدارة إذا لاحظت تغييراً في رصيدك.');
  }
});

const LIVE_BETS_CHANNEL_ID = '1575332710283747519';
function liveBetLabel(status) {
  return status === 'pending' ? '⏳ جارٍ اللعب' :
    status === 'win' ? '🟢 فوز' :
    status === 'loss' ? '🔴 خسارة' :
    status === 'draw' ? '🟡 تعادل' :
    status === 'refund' ? '↩️ إعادة الرهان' : '⚪ انتهت';
}
async function updateLiveBetsBoard() {
  db.liveBets = Array.isArray(db.liveBets) ? db.liveBets : [];
  db.settings = db.settings || {};
  const channel = await client.channels.fetch(LIVE_BETS_CHANNEL_ID).catch(error => {
    console.error('Live Bets channel fetch failed:', error);
    return null;
  });
  if (!channel || !channel.isTextBased() || !channel.messages || typeof channel.send !== 'function') {
    console.warn('Live Bets channel unavailable:', LIVE_BETS_CHANNEL_ID);
    return;
  }
  const rows = db.liveBets.slice(-12).reverse();
  const description = rows.length ? rows.map((bet, index) =>
    '**' + (index + 1) + '. ' + (bet.game || 'لعبة') + '** — ' + liveBetLabel(bet.status) +
    '\n👤 ' + (bet.userId ? '<@' + bet.userId + '>' : 'لاعب') +
    (bet.opponentId ? ' ضد <@' + bet.opponentId + '>' : '') +
    '\n💰 الرهان: **' + fmt(Number(bet.amount) || 0) + '**' +
    (bet.payout > 0 ? ' • الجائزة: **' + fmt(bet.payout) + '**' : '') +
    (bet.detail ? '\n_' + String(bet.detail).slice(0, 140) + '_' : '')
  ).join('\n\n') : 'لا توجد رهانات مسجلة حتى الآن.';
  const embed = new EmbedBuilder().setColor(0x22C55E)
    .setAuthor({ name: 'BATOOT CASINO • LIVE BETS', iconURL: client.user.displayAvatarURL() })
    .setTitle('🎰 سجل الرهانات المباشر')
    .setDescription(description)
    .setFooter({ text: 'يتم تحديث هذه الرسالة تلقائياً • Batoot Casino' })
    .setTimestamp();
  let message = db.settings.liveBetsMessageId
    ? await channel.messages.fetch(db.settings.liveBetsMessageId).catch(() => null) : null;
  if (!message) {
    const recent = await channel.messages.fetch({ limit: 50 }).catch(() => null);
    message = recent && recent.find(m => m.author && m.author.id === client.user.id &&
      m.embeds && m.embeds.some(e => e.title === '🎰 سجل الرهانات المباشر'));
  }
  if (message) {
    db.settings.liveBetsMessageId = message.id;
    await message.edit({ embeds: [embed], components: [] });
  } else {
    message = await channel.send({ embeds: [embed] });
    db.settings.liveBetsMessageId = message.id;
  }
  await save();
}
async function recordLiveBetStart(id, data) {
  db.liveBets = Array.isArray(db.liveBets) ? db.liveBets : [];
  let row = db.liveBets.find(item => item && item.id === String(id));
  if (!row) {
    row = { id: String(id), createdAt: Date.now(), status: 'pending' };
    db.liveBets.push(row);
  }
  Object.assign(row, data, { id: String(id), status: 'pending' });
  db.liveBets = db.liveBets.slice(-100);
  await save();
  await updateLiveBetsBoard().catch(error => console.error('Live Bets update failed:', error));
}
async function recordLiveBetResult(id, data) {
  db.liveBets = Array.isArray(db.liveBets) ? db.liveBets : [];
  let row = db.liveBets.find(item => item && item.id === String(id));
  if (!row) {
    row = { id: String(id), createdAt: Date.now() };
    db.liveBets.push(row);
  }
  Object.assign(row, data, { id: String(id), finishedAt: Date.now() });
  db.liveBets = db.liveBets.slice(-100);
  await save();
  await updateLiveBetsBoard().catch(error => console.error('Live Bets result update failed:', error));
}

async function ensureRulesEmbed() {
  const channelId = '1575333584967831643';
  const channel = await client.channels.fetch(channelId).catch(error => {
    console.error('Could not fetch rules channel:', error);
    return null;
  });
  if (!channel || !channel.isTextBased() || typeof channel.send !== 'function') {
    console.error('Rules channel is unavailable or is not a text channel:', channelId);
    return;
  }

  const embed = new EmbedBuilder()
    .setColor(0xD4AF37)
    .setAuthor({ name: 'BATOOT CASINO • OFFICIAL RULEBOOK', iconURL: client.user.displayAvatarURL() })
    .setTitle('📜 قوانين وأنظمة Batoot Casino')
    .setDescription([
      'أهلاً بك في **Batoot Casino** 🎲',
      'يرجى قراءة القوانين التالية والالتزام بها للحفاظ على بيئة منظمة وعادلة للجميع.',
      '',
      '━━━━━━━━━━━━━━━━━━━━'
    ].join('\n'))
    .addFields(
      {
        name: '📌・القواعد العامة',
        value: [
          '• التواصل مع الإدارة يكون عبر التذاكر فقط، ويُمنع التواصل الإداري بالخاص.',
          '• الاحترام المتبادل واجب بين جميع الأعضاء.',
          '• يجب الالتزام بتوجيهات الطاقم الإداري.',
          '• تطبق هذه القوانين على الجميع دون استثناء.',
          '• للاستفسارات والشكاوى والمشاكل، يرجى فتح تذكرة.'
        ].join('\n')
      },
      {
        name: '🚫・المخالفات الممنوعة',
        value: [
          '• يمنع الإعلان أو الترويج لسيرفرات أو جهات خارجية.',
          '• يمنع نشر المحتوى المسيء أو غير اللائق.',
          '• يمنع طلب الرتب أو الصلاحيات الإدارية دون إذن.',
          '• يمنع تكرار المنشن أو الإزعاج والسبام بجميع أشكاله.',
          '• يمنع الاعتراض على القرارات الإدارية في الشات العام.',
          '• يمنع تداول عملة البوت خارج القنوات والطرق المعتمدة.',
          '• يمنع طلب الأموال أو الكريدت من اللاعبين.',
          '• جميع عمليات الشحن تتم عبر التكت حصراً.',
          '• يمنع الإقراض أو الاستدانة بين الأعضاء؛ والإدارة لا تتحمل مسؤولية ذلك.',
          '• يمنع التلاعب بأرصدة اللاعبين أو العبث بها.'
        ].join('\n')
      },
      {
        name: '⚠️・الثغرات والتلاعب',
        value: 'أي عضو يثبت استغلاله لثغرة أو تلاعبه بأنظمة البوت قد يتعرض لتصفير رصيده، والإضافة إلى القائمة السوداء، والتحقيق الإداري.'
      },
      {
        name: '📎・تنبيهات مهمة',
        value: [
          '• اللعب بالكريدت المشترى واستخدامه مسؤولية اللاعب الشخصية.',
          '• لا تتحمل إدارة Batoot Casino مسؤولية الخسائر أو نتائج اللعب.',
          '• مخالفة أي بند تعرض العضو للعقوبة التي تراها الإدارة مناسبة.',
          '• يحق للإدارة تحديث القوانين أو إضافة بنود جديدة عند الحاجة.'
        ].join('\n')
      }
    )
    .addFields({
      name: '🤝・إقرار العضو',
      value: 'بدخولك ومشاركتك في السيرفر، فأنت توافق على الالتزام بجميع الأنظمة والتعليمات المذكورة أعلاه.'
    })
    .setFooter({ text: 'BATOOT CASINO • PLAY FAIR • RESPECT EVERYONE' })
    .setTimestamp();

  const previousId = db.settings && db.settings.rulesMessageId;
  if (previousId) {
    const previous = await channel.messages.fetch(previousId).catch(() => null);
    if (previous) {
      await previous.edit({ embeds: [embed] });
      console.log('Rules embed updated in channel:', channelId);
      return;
    }
  }

  const sent = await channel.send({ embeds: [embed] });
  db.settings = db.settings || {};
  db.settings.rulesMessageId = sent.id;
  await save();
  console.log('Rules embed sent to channel:', channelId);
}

async function ensureRedeemInfoEmbed() {
  const channelId = '1575333471449260032';
  const channel = await client.channels.fetch(channelId).catch(error => {
    console.error('Could not fetch redeem info channel:', error);
    return null;
  });
  if (!channel || !channel.isTextBased() || typeof channel.send !== 'function') {
    console.error('Redeem info channel is unavailable or is not a text channel:', channelId);
    return;
  }

  const embed = new EmbedBuilder()
    .setColor(0x22C55E)
    .setAuthor({ name: 'BATOOT CASINO • REDEEM CENTER', iconURL: client.user.displayAvatarURL() })
    .setTitle('🎁 أكواد الاسترداد | Redeem Codes')
    .setDescription([
      '**مرحباً بك في مركز استرداد أكواد Batoot Casino!**',
      '**أدخل الأكواد الصحيحة لتحصل على مكافآتك قبل نفادها.**',
      '',
      '**━━━━━━━━━━━━━━━━━━━━**'
    ].join('\n'))
    .addFields(
      { name: '**⚡・السرعة تصنع الفرق**', value: '**الأسبقية لمن يسترد الكود أولاً، فكن سريعاً!**' },
      { name: '**⏳・مدة الصلاحية**', value: '**بعض الأكواد محدودة بوقت معين؛ استخدمها قبل انتهاء صلاحيتها.**' },
      { name: '**🎉・المكافآت**', value: '**كل كود يمنح جائزة محددة عند نجاح عملية الاسترداد.**' },
      { name: '**🚫・حد الاستخدام**', value: '**عند اكتمال عدد مرات الاستخدام المسموح به، يتوقف الكود تلقائياً.**' }
    )
    .setFooter({ text: 'BATOOT CASINO • GOOD LUCK & ENJOY' })
    .setTimestamp();
  const redeemRow = new ActionRowBuilder().addComponents(
    btn('redeem:open', 'Redeem Code', ButtonStyle.Success)
  );

  db.settings = db.settings || {};
  const previousId = db.settings.redeemInfoMessageId;
  if (previousId) {
    const previous = await channel.messages.fetch(previousId).catch(() => null);
    if (previous) {
      await previous.edit({ embeds: [embed], components: [redeemRow] });
      console.log('Redeem info embed updated in channel:', channelId);
      return;
    }
  }

  const sent = await channel.send({ embeds: [embed], components: [redeemRow] });
  db.settings.redeemInfoMessageId = sent.id;
  await save();  console.log('Redeem info embed sent to channel:', channelId);
}

client.once('ready', async () => {
  console.log('Batoot Casino ready: ' + client.user.tag);
  const missingSettings = [];
  if (!GH_TOKEN) missingSettings.push('GITHUB_TOKEN');
  if (!process.env.GITHUB_REPOSITORY) missingSettings.push('GITHUB_REPOSITORY (must point to a PRIVATE data repository)');
  if (!process.env.GOLDEN_PREMIUM_ROLE_ID) missingSettings.push('GOLDEN_PREMIUM_ROLE_ID (Premium-only commands disabled)');
  if (!process.env.SUGGESTION_CHANNEL_ID) missingSettings.push('SUGGESTION_CHANNEL_ID (suggestion command disabled)');
  if (missingSettings.length) console.warn('[CONFIG] Missing optional/persistence settings:', missingSettings.join(', '));
  try {
    const probotPackage = require('discord-probot-transfer/package.json');
    console.warn('[PROBOT] Using legacy discord-probot-transfer ' + probotPackage.version + '. Verify recharge logs after deployment; no wallet credit is made from diagnostic message/event logs.');
  } catch (error) {
    console.warn('[PROBOT] Could not read installed package version:', error.message);
  }
  await ensureRulesEmbed().catch(error => console.error('Rules embed setup failed:', error));
  await ensureRedeemInfoEmbed().catch(error => console.error('Redeem info embed setup failed:', error));
  await updateLiveBetsBoard().catch(error => console.error('Live Bets board setup failed:', error));
  const guild = await client.guilds.fetch(CFG.guild).catch(() => null);
  if (guild) {
    if (db.settings && db.settings.invitesEnabled === true) {
      await refreshInviteSnapshot(guild);
    }
    const members = await guild.members.fetch().catch(error => {
      console.error('Could not fetch server members; check Server Members Intent:', error);
      return null;
    });
    if (members) {
      for (const data of Object.values(db.users)) if (data && typeof data === 'object') data.isMember = false;
      for (const member of members.values()) recordMember(member);
      console.log('Member records refreshed:', members.size);
    }
  }
  await save();
  console.log(GH_TOKEN && !githubDataBlocked
    ? 'GitHub backup configured; check earlier load/push logs for repository access status.'
    : 'WARNING: GitHub backup is not active. Local data may be lost if the host filesystem is reset.');
  const autosave = setInterval(() => save().catch(error => console.error('Periodic data save failed:', error)), 60000);
  if (typeof autosave.unref === 'function') autosave.unref();
  await recoverCreditReviews().catch(console.error);
  await recoverWithdrawalRequests().catch(console.error);
  await ensurePrivateRoomPanel().catch(console.error);
  await sweep().catch(console.error);
  setInterval(() => sweep().catch(console.error), 30000);
});
client.on('error', error => console.error('Discord client error:', error));

process.on('unhandledRejection', error => console.error('Unhandled rejection:', error));

if (!process.env.DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}
(async () => {
  await loadGitHubData();
  await client.login(process.env.DISCORD_TOKEN);
})().catch(error => {
  console.error('Startup storage error:', error);
  client.login(process.env.DISCORD_TOKEN);
});