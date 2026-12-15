require("dotenv").config();
const fs = require("node:fs");
const path = require("node:path");
const {
  Client, GatewayIntentBits, Events, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle
} = require("discord.js");

const TOKEN = (process.env.DISCORD_TOKEN || "").trim();
const WALLET_CHANNEL_ID = process.env.WALLET_CHANNEL_ID || "1582200866008600576";
const GAMES_CHANNEL_ID = process.env.GAMES_CHANNEL_ID || "1582200694608236769";
const ADMIN_ROLE_ID = "1581271220320731196";
const OWNER_IDS = new Set((process.env.OWNER_IDS || "").split(",").map(v => v.trim()).filter(Boolean));
const DB_FILE = path.join(__dirname, "data", "database.json");
const GREEN = 0x35D65B, RED = 0xD94343;
const activeGames = new Map();

if (!TOKEN) {
  console.error("Missing DISCORD_TOKEN. Copy .env.example to .env.");
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.on("error", error => console.error("Discord client error:", error));

function loadDB() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify({ users: {}, topups: [], withdrawals: [] }, null, 2));
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.users || typeof parsed.users !== "object" || !Array.isArray(parsed.topups)) {
      throw new Error("Invalid database structure");
    }
    if (!Array.isArray(parsed.withdrawals)) parsed.withdrawals = [];
    return parsed;
  } catch (e) {
    console.error("Database parse/structure error:", e);
    const backup = DB_FILE + ".corrupt-" + Date.now();
    try { fs.copyFileSync(DB_FILE, backup); } catch {}
    const fresh = { users: {}, topups: [], withdrawals: [] };
    fs.writeFileSync(DB_FILE, JSON.stringify(fresh, null, 2));
    return fresh;
  }
}
const db = loadDB();
function saveDB() {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function account(id) {
  if (!db.users[id]) db.users[id] = { coins: 0, wins: 0, losses: 0, games: 0 };
  return db.users[id];
}
function fmt(n) { return "$" + (Number(n) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function amountOf(v, allowZero = false) {
  const raw = String(v).replace(/[$,\s]/g, "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null;
  const n = Math.round(Number(raw) * 100);
  return Number.isSafeInteger(n) && (allowZero ? n >= 0 : n > 0) && n <= 100000000000000 ? n : null;
}
function isAdmin(interaction) {
  return Boolean(interaction.inGuild() && interaction.member?.roles?.cache?.has(ADMIN_ROLE_ID));
}
function panel(title, description, color = GREEN) {
  return new EmbedBuilder().setColor(color).setTitle(title).setDescription(description)
    .setFooter({ text: "Batoot Casino • USD Virtual Balance" }).setTimestamp();
}
function walletEmbed() {
  return new EmbedBuilder().setColor(GREEN).setTitle("💰 Your Batoot Wallet")
    .setDescription("View the Litecoin deposit address.\n\n🔒 **Your wallet is private** — Only you can see your balance when you press Balance.")
    .setFooter({ text: "Batoot Casino • Private Wallet" });
}
function walletRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("wallet_deposit").setLabel("📥 Deposit").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("wallet_withdraw").setLabel("📤 Withdraw").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("wallet_balance").setLabel("💰 Balance").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("wallet_admin").setLabel("⚙️ Admin").setStyle(ButtonStyle.Secondary)
  );
}
function gamesEmbed() {
  return panel("🎮 Batoot Casino • Games",
    "Choose a game using the buttons below. All games use your wallet balance.\n\n" +
    "💎 Find the Diamond — Pick one of 16 tiles.\n🎲 Dice — Test your luck with the dice.\n" +
    "🃏 Blackjack — Hit or stand.\n🗼 Towers — Choose the safe door.\n🎡 Wheel of Luck — Try your luck on the wheel.");
}
function gamesRows() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("game_diamond").setLabel("💎 Find the Diamond").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("game_dice").setLabel("🎲 Dice").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("game_blackjack").setLabel("🃏 Blackjack").setStyle(ButtonStyle.Primary)
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("game_towers").setLabel("🗼 Towers").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("game_wheel").setLabel("🎡 Wheel of Luck").setStyle(ButtonStyle.Primary)
    )
  ];
}
async function publish(channelId, title, embeds, components) {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || !channel.messages) {
    console.error("Cannot access panel channel:", channelId);
    return;
  }
  const recent = await channel.messages.fetch({ limit: 30 }).catch(() => null);
  const previous = recent?.find(m => m.author.id === client.user.id && m.embeds[0]?.title === title);
  if (previous) await previous.edit({ embeds, components });
  else await channel.send({ embeds, components });
}
function betModal(game) {
  const modal = new ModalBuilder().setCustomId("bet_" + game).setTitle("🎰 Set Your Bet");
  const input = new TextInputBuilder().setCustomId("amount").setLabel("Bet Amount (USD)")
    .setPlaceholder("Example: 10.50").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}
function adminModal(action) {
  const modal = new ModalBuilder().setCustomId("admin_" + action).setTitle("⚙️ Manage USD Balance");
  const uid = new TextInputBuilder().setCustomId("uid").setLabel("Discord User ID")
    .setPlaceholder("Member Discord ID").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20);
  const amount = new TextInputBuilder().setCustomId("amount").setLabel("Amount in USD")
    .setPlaceholder("Example: 50.00").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
  modal.addComponents(new ActionRowBuilder().addComponents(uid), new ActionRowBuilder().addComponents(amount));
  return modal;
}
function withdrawModal() {
  const modal = new ModalBuilder().setCustomId("withdraw_request").setTitle("📤 USD Withdrawal Request");
  const amount = new TextInputBuilder().setCustomId("amount").setLabel("Amount in USD")
    .setPlaceholder("Example: 50.00").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
  modal.addComponents(new ActionRowBuilder().addComponents(amount));
  return modal;
}
function ltcDepositRow() {
  return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("deposit_ltc").setLabel("Litecoin (LTC)").setStyle(ButtonStyle.Success));
}
function withdrawReviewRow(id) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("withdraw_approve_" + id).setLabel("Approve").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("withdraw_reject_" + id).setLabel("Reject").setStyle(ButtonStyle.Danger)
  );
}
function adminRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("admin_add").setLabel("➕ Add USD").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("admin_remove").setLabel("➖ Remove USD").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId("admin_set").setLabel("🔄 Set USD Balance").setStyle(ButtonStyle.Primary)
  );
}
function record(id, won) {
  const u = account(id); u.games++;
  if (won) u.wins++; else u.losses++;
  saveDB();
}
function credit(id, n) { account(id).coins += n; saveDB(); }
function betResult(bet, payout, id) {
  const outcome = payout > bet ? "🏆 Payout" : payout === bet ? "↩️ Refund" : "💸 Loss";
  const value = payout > bet ? payout : bet - payout;
  return "💰 Bet: **" + fmt(bet) + " USD**\n" + outcome + ": **" + fmt(value) +
    " USD**\n💎 Your balance: **" + fmt(account(id).coins) + " USD**";
}
async function beginGame(i, game, bet) {
  const allowedGames = new Set(["diamond", "towers", "blackjack", "dice", "wheel"]);
  if (!allowedGames.has(game)) return i.reply({ content: "Unknown game.", ephemeral: true });
  const id = i.user.id;
  if (activeGames.has(id)) return i.reply({ content: "You already have an active game. Finish it first.", ephemeral: true });
  if (!Number.isSafeInteger(bet) || bet <= 0) return i.reply({ content: "Invalid bet amount.", ephemeral: true });
  if (account(id).coins < bet) return i.reply({ content: "❌ Insufficient balance. Your balance: " + fmt(account(id).coins) + " USD", ephemeral: true });
  account(id).coins -= bet; saveDB();

  if (game === "diamond") {
    const diamond = Math.floor(Math.random() * 16);
    activeGames.set(id, { game, bet, diamond });
    const rows = [];
    for (let r = 0; r < 4; r++) {
      const row = new ActionRowBuilder();
      for (let c = 0; c < 4; c++) row.addComponents(new ButtonBuilder()
        .setCustomId("diamond_" + id + "_" + (r * 4 + c)).setLabel(String(r * 4 + c + 1)).setStyle(ButtonStyle.Success));
      rows.push(row);
    }
    return i.reply({ embeds: [panel("💎 Find the Diamond", "Pick one of the 16 tiles. One hidden diamond is waiting!\nYour bet: **" + fmt(bet) + " USD**")], components: rows, ephemeral: true });
  }
  if (game === "towers") {
    const safe = Math.floor(Math.random() * 3);
    activeGames.set(id, { game, bet, safe });
    const row = new ActionRowBuilder().addComponents(...[0,1,2].map(n =>
      new ButtonBuilder().setCustomId("tower_" + id + "_" + n).setLabel("Door " + (n + 1)).setStyle(ButtonStyle.Success)));
    return i.reply({ embeds: [panel("🗼 Towers", "Choose one door. Only one door is safe!\nYour bet: **" + fmt(bet) + " USD**")], components: [row], ephemeral: true });
  }
  if (game === "blackjack") {
    const draw = () => 2 + Math.floor(Math.random() * 10);
    const s = { game, bet, player: [draw(), draw()], dealer: [draw(), draw()] };
    activeGames.set(id, s);
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("bj_hit").setLabel("Hit").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("bj_stand").setLabel("Stand").setStyle(ButtonStyle.Primary));
    return i.reply({ embeds: [panel("🃏 Blackjack", "Your cards: **" + s.player.join(" + ") + " = " + s.player.reduce((a,b)=>a+b,0) +
      "**\nDealer's cards: **" + s.dealer[0] + " + ?**\nBet: **" + fmt(bet) + " USD**")], components: [row], ephemeral: true });
  }
  if (game === "dice") {
    const p = 1 + Math.floor(Math.random() * 6), d = 1 + Math.floor(Math.random() * 6);
    const payout = p > d ? bet * 2 : p === d ? bet : 0;
    if (payout) credit(id, payout);
    record(id, p > d);
    return i.reply({ embeds: [panel(p > d ? "🎲 You won!" : p === d ? "🎲 It's a tie" : "🎲 You lost",
      "Your roll: **" + p + "**\nOpponent's roll: **" + d + "**\n\n" + betResult(bet, payout, id), p > d ? GREEN : RED)], ephemeral: true });
  }
  if (game === "wheel") {
    const mults = [0, 0, 0.5, 1, 1.5, 2, 3, 5], multiplier = mults[Math.floor(Math.random() * mults.length)];
    const payout = Math.floor(bet * multiplier);
    if (payout) credit(id, payout);
    record(id, payout > bet);
    return i.reply({ embeds: [panel("🎡 Wheel of Luck", "The wheel landed on **x" + multiplier + "**\n\n" + betResult(bet, payout, id), payout > bet ? GREEN : RED)], ephemeral: true });
  }
}
client.once(Events.ClientReady, async c => {
  console.log("Batoot Casino V3 online as " + c.user.tag);
  await publish(WALLET_CHANNEL_ID, "💰 Your Batoot Wallet", [walletEmbed()], [walletRow()]);
  await publish(GAMES_CHANNEL_ID, "🎮 Batoot Casino • Games", [gamesEmbed()], gamesRows());
});

client.on(Events.InteractionCreate, async i => {
  try {
    if (i.isButton()) {
      if (i.customId === "wallet_balance")
        return i.reply({ embeds: [panel("💰 Your Batoot Balance", "Your current balance:\n## " + fmt(account(i.user.id).coins) + " USD")], ephemeral: true });
      if (i.customId === "wallet_deposit") return i.reply({ content: "Choose a deposit method:", components: [ltcDepositRow()], ephemeral: true });
      if (i.customId === "deposit_ltc")
        return i.reply({ embeds: [panel("Ł Litecoin (LTC) • Transfer Address", "Address:\n\n`LZsvVfsmkYuf9eNKRaBHd91efTd5Jmtshy`\n\nDeposit requests are not available through the bot.", GREEN)], ephemeral: true });
      if (i.customId === "wallet_withdraw") return i.showModal(withdrawModal());
      if (i.customId === "wallet_admin") {
        if (!isAdmin(i)) return i.reply({ content: "❌ This admin panel is restricted to authorized staff.", ephemeral: true });
        return i.reply({ content: "⚙️ **USD Balance Control Panel**", components: [adminRow()], ephemeral: true });
      }
      if (["admin_add","admin_remove","admin_set"].includes(i.customId)) {
        if (!isAdmin(i)) return i.reply({ content: "You are not authorized.", ephemeral: true });
        return i.showModal(adminModal(i.customId.slice(6)));
      }
      if (i.customId.startsWith("withdraw_approve_") || i.customId.startsWith("withdraw_reject_")) {
        if (!isAdmin(i) && !OWNER_IDS.has(i.user.id)) return i.reply({ content: "❌ This action is for administrators only.", ephemeral: true });
        const approve = i.customId.startsWith("withdraw_approve_");
        const requestId = i.customId.slice(approve ? 17 : 16);
        const request = db.withdrawals.find(x => x.id === requestId);
        if (!request || request.status !== "pending") return i.reply({ content: "This request does not exist or has already been processed.", ephemeral: true });
        if (approve) {
          const u = account(request.userId);
          if (u.coins < request.amount) return i.reply({ content: "❌ The member no longer has enough balance. The request was not approved.", ephemeral: true });
          u.coins -= request.amount;
          request.status = "approved";
          request.reviewedBy = i.user.id;
          request.reviewedAt = new Date().toISOString();
          saveDB();
          const user = await client.users.fetch(request.userId).catch(() => null);
          if (user) await user.send("✅ Your virtual withdrawal request for " + fmt(request.amount) + " USD has been approved and deducted from your balance.").catch(() => {});
          return i.update({ content: "✅ Request #" + request.id + " has been approved and deducted from the member's virtual balance.", embeds: [], components: [] });
        }
        request.status = "rejected";
        request.reviewedBy = i.user.id;
        request.reviewedAt = new Date().toISOString();
        saveDB();
        const user = await client.users.fetch(request.userId).catch(() => null);
        if (user) await user.send("❌ Your withdrawal request for " + fmt(request.amount) + " USD was rejected. No amount was deducted from your balance.").catch(() => {});
        return i.update({ content: "❌ Request #" + request.id + ". was rejected. No balance was deducted.", embeds: [], components: [] });
      }
      if (i.customId.startsWith("game_")) {
        const game = i.customId.slice(5);
        if (!["diamond", "dice", "blackjack", "towers", "wheel"].includes(game))
          return i.reply({ content: "This game is unavailable.", ephemeral: true });
        return i.showModal(betModal(game));
      }

      if (i.customId.startsWith("diamond_")) {
        const [, uid, choiceText] = i.customId.split("_");
        if (uid !== i.user.id) return i.reply({ content: "This game is not yours.", ephemeral: true });
        const s = activeGames.get(uid);
        if (!s || s.game !== "diamond") return i.reply({ content: "This game has already ended.", ephemeral: true });
        activeGames.delete(uid);
        const choice = Number(choiceText);
        if (!Number.isInteger(choice) || choice < 0 || choice > 15) return i.reply({ content: "Invalid selection.", ephemeral: true });
        const win = choice === s.diamond, payout = win ? s.bet * 10 : 0;
        if (payout) credit(uid, payout);
        record(uid, win);
        const rows = [];
        for (let r=0;r<4;r++) {
          const row = new ActionRowBuilder();
          for (let c=0;c<4;c++) {
            const n=r*4+c, b=new ButtonBuilder().setCustomId("diamond_done_"+n).setDisabled(true);
            if (n===s.diamond) b.setLabel("💎").setStyle(ButtonStyle.Success);
            else if (n===choice) b.setLabel("❌").setStyle(ButtonStyle.Danger);
            else b.setLabel("🟩").setStyle(ButtonStyle.Secondary);
            row.addComponents(b);
          }
          rows.push(row);
        }
        return i.update({ embeds: [panel(win ? "💎 You found the diamond!" : "💥 You missed the diamond",
          (win ? "🏆 You won **" + fmt(payout) + " USD** (10x)" : "You lost **" + fmt(s.bet) + " USD**") +
          "\n💰 Your balance: **" + fmt(account(uid).coins) + " USD**", win ? GREEN : RED)], components: rows });
      }

      if (i.customId.startsWith("tower_")) {
        const [, uid, choiceText] = i.customId.split("_");
        if (uid !== i.user.id) return i.reply({ content: "This game is not yours.", ephemeral: true });
        const s = activeGames.get(uid);
        if (!s || s.game !== "towers") return i.reply({ content: "This game has already ended.", ephemeral: true });
        activeGames.delete(uid);
        const choice=Number(choiceText);
        if (!Number.isInteger(choice) || choice < 0 || choice > 2) return i.reply({ content: "Invalid selection.", ephemeral: true });
        const win=choice===s.safe, payout=win?Math.floor(s.bet*2.5):0;
        if (payout) credit(uid,payout);
        record(uid,win);
        const row=new ActionRowBuilder().addComponents(...[0,1,2].map(n =>
          new ButtonBuilder().setCustomId("tower_done_"+n).setLabel(n===s.safe?"🟢 Safe":"💥")
            .setStyle(n===s.safe?ButtonStyle.Success:ButtonStyle.Danger).setDisabled(true)));
        return i.update({ embeds: [panel(win?"🗼 You survived!":"💥 Wrong door",
          (win?"🏆 Payout: **"+fmt(payout)+" USD**":"You lost **"+fmt(s.bet)+" USD**")+
          "\n💰 Your balance: **"+fmt(account(uid).coins)+" USD**",win?GREEN:RED)],components:[row] });
      }

      if (i.customId === "bj_hit" || i.customId === "bj_stand") {
        const uid=i.user.id, s=activeGames.get(uid);
        if(!s || s.game!=="blackjack") return i.reply({content:"This game has already ended.",ephemeral:true});
        const total=a=>a.reduce((x,y)=>x+y,0), draw=()=>2+Math.floor(Math.random()*10);
        if(i.customId==="bj_hit") {
          s.player.push(draw());
          if(total(s.player)>21) {
            activeGames.delete(uid); record(uid,false);
            return i.update({embeds:[panel("💥 Bust! You went over 21","Your cards: **"+s.player.join(" + ")+" = "+total(s.player)+
              "**\nYou lost **"+fmt(s.bet)+" USD**\nYour balance: **"+fmt(account(uid).coins)+" USD**",RED)],components:[]});
          }
          const row=new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId("bj_hit").setLabel("Hit").setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId("bj_stand").setLabel("Stand").setStyle(ButtonStyle.Primary));
          return i.update({embeds:[panel("🃏 Blackjack","Your cards: **"+s.player.join(" + ")+" = "+total(s.player)+
            "**\nDealer's cards: **"+s.dealer[0]+" + ?**")],components:[row]});
        }
        while(total(s.dealer)<17) s.dealer.push(draw());
        activeGames.delete(uid);
        const p=total(s.player), d=total(s.dealer), payout=(d>21||p>d)?s.bet*2:p===d?s.bet:0;
        if(payout) credit(uid,payout);
        record(uid,payout>s.bet);
        return i.update({embeds:[panel(payout>s.bet?"🏆 Blackjack • You won":payout===s.bet?"🤝 Blackjack • Push":"💀 Blackjack • You lost",
          "You: **"+p+"** — Dealer: **"+d+"**\n"+
          (payout>s.bet?"Payout: **"+fmt(payout)+" USD**":payout===s.bet?"Your bet has been refunded.":"You lost **"+fmt(s.bet)+" USD**")+
          "\n💰 Your balance: **"+fmt(account(uid).coins)+" USD**",payout>s.bet?GREEN:RED)],components:[]});
      }
    }

    if (i.isModalSubmit() && i.customId.startsWith("bet_")) {
      const game=i.customId.slice(4), bet=amountOf(i.fields.getTextInputValue("amount"));
      if(!bet) return i.reply({content:"Enter a valid amount greater than zero.",ephemeral:true});
      return beginGame(i,game,bet);
    }
    if (i.isModalSubmit() && i.customId === "withdraw_request") {
      const amount = amountOf(i.fields.getTextInputValue("amount"));
      if (!amount) return i.reply({ content: "Enter a valid amount greater than zero.", ephemeral: true });
      const balance = account(i.user.id).coins;
      if (balance < amount) return i.reply({ content: "❌ Insufficient balance. Your current balance: " + fmt(balance) + " USD.", ephemeral: true });
      await i.deferReply({ ephemeral: true });
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      db.withdrawals.unshift({ id, userId: i.user.id, amount, status: "pending", createdAt: new Date().toISOString() });
      db.withdrawals = db.withdrawals.slice(0, 300);
      saveDB();
      const notice = "📤 New withdrawal request\nMember: " + i.user.tag + " (" + i.user.id + ")\nAmount: " + fmt(amount) + " USD\nBalance: " + fmt(balance) + " USD\nStatus: Pending review\nNo actual Litecoin transfer is made.";
      let notified = false;
      for (const adminId of OWNER_IDS) {
        const admin = await client.users.fetch(adminId).catch(() => null);
        if (admin) await admin.send({ content: notice, components: [withdrawReviewRow(id)] }).then(() => { notified = true; }).catch(() => {});
      }
      return i.editReply({ content: notified ? "✅ Your request has been submitted to the staff. No funds have been deducted yet." : "⚠️ Your request was recorded, but staff could not be notified. Please contact them directly." });
    }
    if (i.isModalSubmit() && i.customId.startsWith("admin_")) {
      if(!isAdmin(i)) return i.reply({content:"You are not authorized.",ephemeral:true});
      await i.deferReply({ ephemeral: true });
      const action=i.customId.slice(6), uid=i.fields.getTextInputValue("uid").trim(), amount=amountOf(i.fields.getTextInputValue("amount"));
      if(!/^\d{17,20}$/.test(uid)||!amount) return i.editReply({content:"Please check the member ID and amount."});
      const target=await client.users.fetch(uid).catch(()=>null);
      if(!target) return i.editReply({content:"User not found."});
      const u=account(uid);
      if(action==="add") u.coins+=amount;
      else if(action==="remove") u.coins=Math.max(0,u.coins-amount);
      else if(action==="set") u.coins=amount;
      else return i.editReply({content:"Unknown admin action."});
      saveDB();
      return i.editReply({content:"✅ Wallet updated for "+target.tag+"\nCurrent balance: **"+fmt(u.coins)+" USD**"});
    }
  } catch(e) {
    console.error("Interaction error:",e);
    if(i.deferred||i.replied) i.followUp({content:"An error occurred while processing this action.",ephemeral:true}).catch(()=>{});
    else i.reply({content:"An error occurred while processing this action.",ephemeral:true}).catch(()=>{});
  }
});

client.login(TOKEN).catch(error => {
  console.error("Discord login failed. Check the DISCORD_TOKEN environment variable in your hosting panel.", error?.message || error);
  process.exitCode = 1;
});
