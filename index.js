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
  const raw = String(v).replace(/[$,\\s]/g, "").trim();
  if (!/^\\d+(?:\\.\\d{1,2})?$/.test(raw)) return null;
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
    .setDescription("اشحن رصيدك الافتراضي بالدولار من إدارة Batoot، واستخدمه في جميع الألعاب.\n\n🔒 **محفظتك خاصة** — رصيدك يظهر لك وحدك عند الضغط على Balance.")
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
    "اختر اللعبة من الأزرار بالأسفل. كل الألعاب تستخدم رصيد محفظتك نفسه.\n\n" +
    "💎 Find the Diamond — اختر خانة من 16.\n🎲 Dice — تحدَّ الحظ بالنرد.\n" +
    "🃏 Blackjack — اسحب أو قف.\n🗼 Towers — اختر الباب الآمن.\n🎡 Wheel of Luck — جرّب العجلة.");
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
  const modal = new ModalBuilder().setCustomId("bet_" + game).setTitle("🎰 تحديد الرهان");
  const input = new TextInputBuilder().setCustomId("amount").setLabel("قيمة الرهان بالدولار (USD)")
    .setPlaceholder("مثال: 10.50").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}
function adminModal(action) {
  const modal = new ModalBuilder().setCustomId("admin_" + action).setTitle("⚙️ إدارة الرصيد بالدولار");
  const uid = new TextInputBuilder().setCustomId("uid").setLabel("Discord User ID")
    .setPlaceholder("آيدي العضو").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20);
  const amount = new TextInputBuilder().setCustomId("amount").setLabel("Amount in USD")
    .setPlaceholder("مثال: 50.00").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
  modal.addComponents(new ActionRowBuilder().addComponents(uid), new ActionRowBuilder().addComponents(amount));
  return modal;
}
function topupModal() {
  const modal = new ModalBuilder().setCustomId("topup_request").setTitle("📥 طلب شحن بالدولار");
  const amount = new TextInputBuilder().setCustomId("amount").setLabel("المبلغ بالدولار (USD)")
    .setPlaceholder("مثال: 50.00").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
  modal.addComponents(new ActionRowBuilder().addComponents(amount));
  return modal;
}
function withdrawModal() {
  const modal = new ModalBuilder().setCustomId("withdraw_request").setTitle("📤 طلب سحب بالدولار الافتراضي");
  const amount = new TextInputBuilder().setCustomId("amount").setLabel("المبلغ بالدولار (USD)")
    .setPlaceholder("مثال: 50.00").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(16);
  modal.addComponents(new ActionRowBuilder().addComponents(amount));
  return modal;
}
function ltcDepositRow() {
  return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("deposit_ltc").setLabel("Litecoin (LTC)").setStyle(ButtonStyle.Success));
}
function depositContinueRow() {
  return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("deposit_continue").setLabel("إرسال طلب شحن").setStyle(ButtonStyle.Primary));
}
function withdrawReviewRow(id) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("withdraw_approve_" + id).setLabel("موافقة").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("withdraw_reject_" + id).setLabel("رفض").setStyle(ButtonStyle.Danger)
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
  const outcome = payout > bet ? "🏆 العائد" : payout === bet ? "↩️ المسترجع" : "💸 الخسارة";
  const value = payout > bet ? payout : bet - payout;
  return "💰 الرهان: **" + fmt(bet) + " USD**\n" + outcome + ": **" + fmt(value) +
    " USD**\n💎 رصيدك: **" + fmt(account(id).coins) + " USD**";
}
async function beginGame(i, game, bet) {
  const allowedGames = new Set(["diamond", "towers", "blackjack", "dice", "wheel"]);
  if (!allowedGames.has(game)) return i.reply({ content: "اللعبة غير معروفة.", ephemeral: true });
  const id = i.user.id;
  if (activeGames.has(id)) return i.reply({ content: "عندك جولة فعالة بالفعل. أكملها أولاً.", ephemeral: true });
  if (!Number.isSafeInteger(bet) || bet <= 0) return i.reply({ content: "قيمة الرهان غير صالحة.", ephemeral: true });
  if (account(id).coins < bet) return i.reply({ content: "❌ رصيدك غير كافٍ. رصيدك: " + fmt(account(id).coins) + " USD", ephemeral: true });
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
    return i.reply({ embeds: [panel("💎 Find the Diamond", "اختر خانة واحدة من أصل 16. توجد ماسة واحدة مخفية!\nرهانك: **" + fmt(bet) + " USD**")], components: rows, ephemeral: true });
  }
  if (game === "towers") {
    const safe = Math.floor(Math.random() * 3);
    activeGames.set(id, { game, bet, safe });
    const row = new ActionRowBuilder().addComponents(...[0,1,2].map(n =>
      new ButtonBuilder().setCustomId("tower_" + id + "_" + n).setLabel("الباب " + (n + 1)).setStyle(ButtonStyle.Success)));
    return i.reply({ embeds: [panel("🗼 Towers", "اختر باباً واحداً. باب واحد آمن!\nرهانك: **" + fmt(bet) + " USD**")], components: [row], ephemeral: true });
  }
  if (game === "blackjack") {
    const draw = () => 2 + Math.floor(Math.random() * 10);
    const s = { game, bet, player: [draw(), draw()], dealer: [draw(), draw()] };
    activeGames.set(id, s);
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("bj_hit").setLabel("Hit • اسحب").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId("bj_stand").setLabel("Stand • قف").setStyle(ButtonStyle.Primary));
    return i.reply({ embeds: [panel("🃏 Blackjack", "أوراقك: **" + s.player.join(" + ") + " = " + s.player.reduce((a,b)=>a+b,0) +
      "**\nورقة الموزع: **" + s.dealer[0] + " + ؟**\nالرهان: **" + fmt(bet) + " USD**")], components: [row], ephemeral: true });
  }
  if (game === "dice") {
    const p = 1 + Math.floor(Math.random() * 6), d = 1 + Math.floor(Math.random() * 6);
    const payout = p > d ? bet * 2 : p === d ? bet : 0;
    if (payout) credit(id, payout);
    record(id, p > d);
    return i.reply({ embeds: [panel(p > d ? "🎲 فزت!" : p === d ? "🎲 تعادل" : "🎲 خسرت",
      "نتيجتك: **" + p + "**\nنتيجة الحظ: **" + d + "**\n\n" + betResult(bet, payout, id), p > d ? GREEN : RED)], ephemeral: true });
  }
  if (game === "wheel") {
    const mults = [0, 0, 0.5, 1, 1.5, 2, 3, 5], multiplier = mults[Math.floor(Math.random() * mults.length)];
    const payout = Math.floor(bet * multiplier);
    if (payout) credit(id, payout);
    record(id, payout > bet);
    return i.reply({ embeds: [panel("🎡 Wheel of Luck", "العجلة توقفت على **x" + multiplier + "**\n\n" + betResult(bet, payout, id), payout > bet ? GREEN : RED)], ephemeral: true });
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
        return i.reply({ embeds: [panel("💰 Your Batoot Balance", "رصيدك الحالي:\n## " + fmt(account(i.user.id).coins) + " USD")], ephemeral: true });
      if (i.customId === "wallet_deposit") return i.reply({ content: "اختر طريقة الإيداع التجريبية:", components: [ltcDepositRow()], ephemeral: true });
      if (i.customId === "deposit_ltc")
        return i.reply({ embeds: [panel("Ł Litecoin (LTC) • عنوان تجريبي", "العنوان التجريبي:\n\n`LZsvVfsmkYuf9eNKRaBHd91efTd5Jmtshy`\n\n⚠️ هذا عنوان تجريبي للعرض فقط. لا ترسل إليه أي عملة حقيقية؛ ليس محفظة فعلية ولا يستقبل تحويلات.")], components: [depositContinueRow()], ephemeral: true });
      if (i.customId === "deposit_continue") return i.showModal(topupModal());
      if (i.customId === "wallet_withdraw") return i.showModal(withdrawModal());
      if (i.customId === "wallet_admin") {
        if (!isAdmin(i)) return i.reply({ content: "❌ لوحة الإدارة للمخولين فقط.", ephemeral: true });
        return i.reply({ content: "⚙️ **USD Balance Control Panel**", components: [adminRow()], ephemeral: true });
      }
      if (["admin_add","admin_remove","admin_set"].includes(i.customId)) {
        if (!isAdmin(i)) return i.reply({ content: "غير مصرح لك.", ephemeral: true });
        return i.showModal(adminModal(i.customId.slice(6)));
      }
      if (i.customId.startsWith("withdraw_approve_") || i.customId.startsWith("withdraw_reject_")) {
        if (!isAdmin(i) && !OWNER_IDS.has(i.user.id)) return i.reply({ content: "❌ هذا الإجراء للإدارة فقط.", ephemeral: true });
        const approve = i.customId.startsWith("withdraw_approve_");
        const requestId = i.customId.slice(approve ? 17 : 16);
        const request = db.withdrawals.find(x => x.id === requestId);
        if (!request || request.status !== "pending") return i.reply({ content: "هذا الطلب غير موجود أو تمت معالجته مسبقاً.", ephemeral: true });
        if (approve) {
          const u = account(request.userId);
          if (u.coins < request.amount) return i.reply({ content: "❌ رصيد العضو لم يعد كافياً. لم يتم اعتماد الطلب.", ephemeral: true });
          u.coins -= request.amount;
          request.status = "approved";
          request.reviewedBy = i.user.id;
          request.reviewedAt = new Date().toISOString();
          saveDB();
          const user = await client.users.fetch(request.userId).catch(() => null);
          if (user) await user.send("✅ تمت الموافقة على طلبك الافتراضي بقيمة " + fmt(request.amount) + " USD. تم خصمها من رصيد ألعابك؛ لا يوجد تحويل مالي حقيقي.").catch(() => {});
          return i.update({ content: "✅ تمت الموافقة على الطلب #" + request.id + " وخصم الرصيد الافتراضي من رصيد العضو.", embeds: [], components: [] });
        }
        request.status = "rejected";
        request.reviewedBy = i.user.id;
        request.reviewedAt = new Date().toISOString();
        saveDB();
        const user = await client.users.fetch(request.userId).catch(() => null);
        if (user) await user.send("❌ تم رفض طلب السحب الافتراضي بقيمة " + fmt(request.amount) + " USD. لم يتم خصم أي مبلغ من رصيدك.").catch(() => {});
        return i.update({ content: "❌ تم رفض الطلب #" + request.id + ". لم يتم خصم رصيد العضو.", embeds: [], components: [] });
      }
      if (i.customId.startsWith("game_")) {
        const game = i.customId.slice(5);
        if (!["diamond", "dice", "blackjack", "towers", "wheel"].includes(game))
          return i.reply({ content: "اللعبة غير متاحة.", ephemeral: true });
        return i.showModal(betModal(game));
      }

      if (i.customId.startsWith("diamond_")) {
        const [, uid, choiceText] = i.customId.split("_");
        if (uid !== i.user.id) return i.reply({ content: "هذه الجولة ليست لك.", ephemeral: true });
        const s = activeGames.get(uid);
        if (!s || s.game !== "diamond") return i.reply({ content: "انتهت الجولة بالفعل.", ephemeral: true });
        activeGames.delete(uid);
        const choice = Number(choiceText);
        if (!Number.isInteger(choice) || choice < 0 || choice > 15) return i.reply({ content: "اختيار غير صالح.", ephemeral: true });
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
        return i.update({ embeds: [panel(win ? "💎 عثرت على الماسة!" : "💥 لم تجد الماسة",
          (win ? "🏆 ربحت **" + fmt(payout) + " USD** (10x)" : "خسرت **" + fmt(s.bet) + " USD**") +
          "\n💰 رصيدك: **" + fmt(account(uid).coins) + " USD**", win ? GREEN : RED)], components: rows });
      }

      if (i.customId.startsWith("tower_")) {
        const [, uid, choiceText] = i.customId.split("_");
        if (uid !== i.user.id) return i.reply({ content: "هذه الجولة ليست لك.", ephemeral: true });
        const s = activeGames.get(uid);
        if (!s || s.game !== "towers") return i.reply({ content: "انتهت الجولة بالفعل.", ephemeral: true });
        activeGames.delete(uid);
        const choice=Number(choiceText);
        if (!Number.isInteger(choice) || choice < 0 || choice > 2) return i.reply({ content: "اختيار غير صالح.", ephemeral: true });
        const win=choice===s.safe, payout=win?Math.floor(s.bet*2.5):0;
        if (payout) credit(uid,payout);
        record(uid,win);
        const row=new ActionRowBuilder().addComponents(...[0,1,2].map(n =>
          new ButtonBuilder().setCustomId("tower_done_"+n).setLabel(n===s.safe?"🟢 آمن":"💥")
            .setStyle(n===s.safe?ButtonStyle.Success:ButtonStyle.Danger).setDisabled(true)));
        return i.update({ embeds: [panel(win?"🗼 نجوت!":"💥 باب خاطئ",
          (win?"🏆 العائد: **"+fmt(payout)+" USD**":"خسرت **"+fmt(s.bet)+" USD**")+
          "\n💰 رصيدك: **"+fmt(account(uid).coins)+" USD**",win?GREEN:RED)],components:[row] });
      }

      if (i.customId === "bj_hit" || i.customId === "bj_stand") {
        const uid=i.user.id, s=activeGames.get(uid);
        if(!s || s.game!=="blackjack") return i.reply({content:"انتهت الجولة بالفعل.",ephemeral:true});
        const total=a=>a.reduce((x,y)=>x+y,0), draw=()=>2+Math.floor(Math.random()*10);
        if(i.customId==="bj_hit") {
          s.player.push(draw());
          if(total(s.player)>21) {
            activeGames.delete(uid); record(uid,false);
            return i.update({embeds:[panel("💥 تجاوزت 21","أوراقك: **"+s.player.join(" + ")+" = "+total(s.player)+
              "**\nخسرت **"+fmt(s.bet)+" USD**\nرصيدك: **"+fmt(account(uid).coins)+" USD**",RED)],components:[]});
          }
          const row=new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId("bj_hit").setLabel("Hit • اسحب").setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId("bj_stand").setLabel("Stand • قف").setStyle(ButtonStyle.Primary));
          return i.update({embeds:[panel("🃏 Blackjack","أوراقك: **"+s.player.join(" + ")+" = "+total(s.player)+
            "**\nورقة الموزع: **"+s.dealer[0]+" + ؟**")],components:[row]});
        }
        while(total(s.dealer)<17) s.dealer.push(draw());
        activeGames.delete(uid);
        const p=total(s.player), d=total(s.dealer), payout=(d>21||p>d)?s.bet*2:p===d?s.bet:0;
        if(payout) credit(uid,payout);
        record(uid,payout>s.bet);
        return i.update({embeds:[panel(payout>s.bet?"🏆 Blackjack • فزت":payout===s.bet?"🤝 Blackjack • تعادل":"💀 Blackjack • خسرت",
          "أنت: **"+p+"** — الموزع: **"+d+"**\n"+
          (payout>s.bet?"العائد: **"+fmt(payout)+" USD**":payout===s.bet?"تم إرجاع الرهان.":"خسرت **"+fmt(s.bet)+" USD**")+
          "\n💰 رصيدك: **"+fmt(account(uid).coins)+" USD**",payout>s.bet?GREEN:RED)],components:[]});
      }
    }

    if (i.isModalSubmit() && i.customId.startsWith("bet_")) {
      const game=i.customId.slice(4), bet=amountOf(i.fields.getTextInputValue("amount"));
      if(!bet) return i.reply({content:"أدخل مبلغاً صحيحاً أكبر من صفر.",ephemeral:true});
      return beginGame(i,game,bet);
    }
    if (i.isModalSubmit() && i.customId === "topup_request") {
      const amount=amountOf(i.fields.getTextInputValue("amount"));
      if(!amount) return i.reply({content:"أدخل مبلغاً صحيحاً.",ephemeral:true});
      await i.deferReply({ ephemeral: true });
      db.topups.unshift({userId:i.user.id,amount,status:"pending",createdAt:new Date().toISOString()});
      db.topups=db.topups.slice(0,300); saveDB();
      for (const adminId of OWNER_IDS) {
        const admin=await client.users.fetch(adminId).catch(()=>null);
        if(admin) await admin.send("📥 طلب شحن بالدولار من "+i.user.tag+" ("+i.user.id+")\nالمبلغ: "+fmt(amount)+" USD\nأضف الرصيد من لوحة Admin بعد المراجعة.").catch(()=>{});
      }
      return i.editReply({content:"✅ تم تسجيل طلب الشحن وإبلاغ الإدارة. الرصيد بالدولار افتراضي ويضاف بعد موافقة الإدارة."});
    }
    if (i.isModalSubmit() && i.customId === "withdraw_request") {
      const amount = amountOf(i.fields.getTextInputValue("amount"));
      if (!amount) return i.reply({ content: "أدخل مبلغاً صحيحاً أكبر من صفر.", ephemeral: true });
      const balance = account(i.user.id).coins;
      if (balance < amount) return i.reply({ content: "❌ رصيدك غير كافٍ. رصيدك الحالي: " + fmt(balance) + " USD.", ephemeral: true });
      await i.deferReply({ ephemeral: true });
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      db.withdrawals.unshift({ id, userId: i.user.id, amount, status: "pending", createdAt: new Date().toISOString() });
      db.withdrawals = db.withdrawals.slice(0, 300);
      saveDB();
      const notice = "📤 طلب سحب افتراضي جديد\nالعضو: " + i.user.tag + " (" + i.user.id + ")\nالمبلغ: " + fmt(amount) + " USD\nالرصيد: " + fmt(balance) + " USD\nالحالة: قيد المراجعة\nلا يوجد تحويل Litecoin حقيقي.";
      let notified = false;
      for (const adminId of OWNER_IDS) {
        const admin = await client.users.fetch(adminId).catch(() => null);
        if (admin) await admin.send({ content: notice, components: [withdrawReviewRow(id)] }).then(() => { notified = true; }).catch(() => {});
      }
      return i.editReply({ content: notified ? "✅ تم تسجيل طلبك وإرساله للإدارة. لم يتم خصم الدولار بعد." : "⚠️ تم تسجيل طلبك، لكن تعذر إرسال إشعار للإدارة. تواصل معهم مباشرة." });
    }
    if (i.isModalSubmit() && i.customId.startsWith("admin_")) {
      if(!isAdmin(i)) return i.reply({content:"غير مصرح لك.",ephemeral:true});
      await i.deferReply({ ephemeral: true });
      const action=i.customId.slice(6), uid=i.fields.getTextInputValue("uid").trim(), amount=amountOf(i.fields.getTextInputValue("amount"));
      if(!/^\d{17,20}$/.test(uid)||!amount) return i.reply({content:"تحقق من آيدي العضو والمبلغ.",ephemeral:true});
      const target=await client.users.fetch(uid).catch(()=>null);
      if(!target) return i.editReply({content:"لم أجد هذا المستخدم."});
      const u=account(uid);
      if(action==="add") u.coins+=amount;
      else if(action==="remove") u.coins=Math.max(0,u.coins-amount);
      else if(action==="set") u.coins=amount;
      else return i.editReply({content:"إجراء إداري غير معروف."});
      saveDB();
      return i.editReply({content:"✅ تم تحديث محفظة "+target.tag+"\nالرصيد الحالي: **"+fmt(u.coins)+" USD**"});
    }
  } catch(e) {
    console.error("Interaction error:",e);
    if(i.deferred||i.replied) i.followUp({content:"حدث خطأ أثناء تنفيذ العملية.",ephemeral:true}).catch(()=>{});
    else i.reply({content:"حدث خطأ أثناء تنفيذ العملية.",ephemeral:true}).catch(()=>{});
  }
});

client.login(TOKEN).catch(error => {
  console.error("Discord login failed. Check the DISCORD_TOKEN environment variable in your hosting panel.", error?.message || error);
  process.exitCode = 1;
});
