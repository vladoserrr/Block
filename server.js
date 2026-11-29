import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const BOT_USERNAME = (process.env.BOT_USERNAME || "").replace(/^@/, "");
const ADMIN_USERNAME = "vladubrat7";
const CHANNEL_URL = "https://t.me/+cB3iJtgVuoBjZjBi";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const DATA_FILE = path.join(DATA_DIR, "store.json");
const DISTRICTS = ["Центр","ВИЗ","Уралмаш","Эльмаш","Академический","ЖБИ","Сортировка","Пионерский","Уктус","Химмаш","Вторчермет","Компрессорный","Широкая Речка","Синие Камни","Юго-Западный"];
const upgradeCost = level => Math.round(0.5 * Math.pow(1.55, level) * 100) / 100;
const sha = value => crypto.createHash("sha256").update(value).digest("hex");
const now = () => Date.now();
const emptyStore = () => ({ version: 1, users: {}, promos: {}, bonusLinks: {}, apiKeys: {}, games: {}, merchantRequests: [], broadcasts: [], transfers: [], pendingPayments: {}, processedPayments: {} });
const PACKAGES = { pack1:{title:"Пакет #1",description:"3000 E",coins:3000,stars:200,style:null}, pack2:{title:"Пакет #2",description:"7000 E и неоновый ник",coins:7000,stars:550,style:"neon"}, pack3:{title:"Пакет #3",description:"15000 E и золотой ник",coins:15000,stars:900,style:"gold"} };
const PAYMENT_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || BOT_TOKEN;
let store = emptyStore();
let writeQueue = Promise.resolve();

async function persist() {
  // Serialize snapshots inside the queue to prevent stale writes overwriting newer data.
  writeQueue = writeQueue.catch(() => {}).then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const snapshot = JSON.stringify(store, null, 2);
    const temp = DATA_FILE + ".tmp";
    const handle = await fs.open(temp, "w");
    try { await handle.writeFile(snapshot, "utf8"); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temp, DATA_FILE);
  });
  return writeQueue;
}
async function loadStore() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const parsed = JSON.parse(await fs.readFile(DATA_FILE, "utf8"));
    store = { ...emptyStore(), ...parsed };
    for (const key of ["users","promos","bonusLinks","apiKeys","games"]) if (!store[key] || typeof store[key] !== "object") store[key] = {};
    for (const key of ["merchantRequests","broadcasts","transfers"]) if (!Array.isArray(store[key])) store[key] = [];
    if (!store.pendingPayments || typeof store.pendingPayments !== "object") store.pendingPayments = {};
    if (!store.processedPayments || typeof store.processedPayments !== "object") store.processedPayments = {};
    for (const game of Object.values(store.games)) if (game?.status === "playing" && !Number.isSafeInteger(game.stake)) game.status = "cancelled";
  } catch (error) {
    if (error.code !== "ENOENT") {
      const backup = DATA_FILE + ".corrupt-" + Date.now();
      await fs.rename(DATA_FILE, backup).catch(() => {});
      console.error("Damaged JSON store moved to", backup, error.message);
    }
    store = emptyStore();
    await persist();
  }
}
function verifyInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
    params.delete("hash");
    const check = [...params.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => k + "=" + v).join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const expected = crypto.createHmac("sha256", secret).update(check).digest("hex");
    const a = Buffer.from(hash, "hex"), b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a,b)) return null;
    const authDate = Number(params.get("auth_date") || 0);
    if (!authDate || now()/1000 - authDate > 86400 || authDate > now()/1000 + 60) return null;
    return JSON.parse(params.get("user") || "null");
  } catch { return null; }
}
const isAdmin = user => (user?.username || "").toLowerCase() === ADMIN_USERNAME;
function normalizeUser(user) {
  const id = String(user.id);
  if (!store.users[id]) {
    store.users[id] = {
      id, username: user.username || null, firstName: user.first_name || "Игрок",
      photoUrl: user.photo_url || null, balance: 0, energy: 100, energyAt: now(),
      totalClicks: 0, level: 0, clickPower: 0.01, blocked: false,
      createdAt: now(), referralCode: "EKB" + crypto.randomBytes(4).toString("hex").toUpperCase(),
      activatedCode: null, promoUsed: false, fastTapProgress: 0
    };
  } else {
    const saved = store.users[id];
    saved.username = user.username || saved.username || null;
    saved.firstName = user.first_name || saved.firstName || "Игрок";
    saved.photoUrl = user.photo_url || saved.photoUrl || null;
  }
  return store.users[id];
}
function regen(user) {
  const elapsed = Math.max(0, now() - Number(user.energyAt || now()));
  const add = Math.floor(elapsed / 3000);
  if (add > 0) {
    user.energy = Math.min(100, Number(user.energy) + add);
    user.energyAt = user.energy === 100 ? now() : Number(user.energyAt) + add * 3000;
  }
  return user;
}
function profile(user) {
  regen(user);
  const all = Object.values(store.users).filter(u => !u.blocked);
  const rank = 1 + all.filter(u => Number(u.balance) > Number(user.balance)).length;
  const invited = Object.values(store.users).filter(u => u.activatedCode === user.referralCode).length;
  return {
    id:user.id, username:user.username, firstName:user.firstName, photoUrl:user.photoUrl,
    balance:Number(user.balance), energy:Number(user.energy), energyAt:Number(user.energyAt),
    clickPower:Number(user.clickPower), level:Number(user.level), totalClicks:Number(user.totalClicks),
    rank, upgradeName:DISTRICTS[Math.min(user.level,DISTRICTS.length-1)],
    nextUpgradeName:DISTRICTS[Math.min(user.level+1,DISTRICTS.length-1)],
    upgradeCost:upgradeCost(user.level), referralCode:user.referralCode, invited, isAdmin:isAdmin(user)
  };
}
function auth(req,res,next) {
  const telegramUser = verifyInitData(req.get("x-telegram-init-data"));
  if (!telegramUser?.id) return res.status(401).json({error: BOT_TOKEN ? "Открой приложение через Telegram-бота." : "На сервере не настроен BOT_TOKEN. Добавь токен бота в переменные окружения Railway."});
  const user = normalizeUser(telegramUser);
  if (user.blocked) return res.status(403).json({error:"Аккаунт заблокирован."});
  req.user = user;
  persist().catch(error => console.error("Save user failed:", error));
  next();
}
const requireAdmin = (req,res,next) => isAdmin(req.user) ? next() : res.status(403).json({error:"Доступ запрещён."});
function card() { const ranks=["A","2","3","4","5","6","7","8","9","10","J","Q","K"]; return ranks[Math.floor(Math.random()*ranks.length)]; }
function points(cards) {
  let total=cards.reduce((sum,c)=>sum+(c==="A"?11:["J","Q","K"].includes(c)?10:Number(c)),0);
  let aces=cards.filter(c=>c==="A").length;
  while(total>21&&aces>0){total-=10;aces--;}
  return total;
}
function findByUsername(username) {
  const name=String(username||"").trim().replace(/^@/,"").toLowerCase();
  return store.users[name] || Object.values(store.users).find(u=>(u.username||"").toLowerCase()===name);
}
async function telegram(method,payload) {
  if (!BOT_TOKEN) throw new Error("BOT_TOKEN не настроен.");
  const response=await fetch("https://api.telegram.org/bot"+BOT_TOKEN+"/"+method,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)
  });
  const data=await response.json();
  if(!data.ok) throw new Error(data.description||"Telegram API error");
  return data.result;
}
const send = (res,status,body) => res.status(status).json(body);

app.get("/api/health",(req,res)=>res.json({ok:true,storage:"json-file",database:false,users:Object.keys(store.users).length}));
app.get("/api/bootstrap",auth,async(req,res)=>{
  await persist();
  res.json({profile:profile(req.user),clickCost:50,channelUrl:CHANNEL_URL});
});
app.post("/api/click",auth,async(req,res)=>{
  const count=Math.max(1,Math.min(50,Math.floor(Number(req.body?.count)||1)));
  const user=regen(req.user);
  if(user.energy<count) return send(res,400,{error:"Недостаточно энергии для этих кликов."});
  user.energy-=count; user.balance=Number((user.balance+user.clickPower*count).toFixed(2)); user.totalClicks+=count;
  const fastCount=Math.max(0,Math.min(count,Math.floor(Number(req.body?.fastCount)||0)));
  user.fastTapProgress=Math.max(0,Number(user.fastTapProgress)||0)+fastCount;
  const bonuses=Math.floor(user.fastTapProgress/30);
  if(bonuses>0){user.fastTapProgress%=30;user.energy=Math.min(100,user.energy+bonuses*4);user.energyAt=now();}
  await persist(); res.json({profile:profile(user),accepted:count,energyBonus:bonuses*4});
});
app.post("/api/upgrade",auth,async(req,res)=>{
  const cost=upgradeCost(req.user.level);
  if(req.user.balance+1e-9<cost) return send(res,400,{error:"Недостаточно E для улучшения."});
  const district=DISTRICTS[Math.min(req.user.level,DISTRICTS.length-1)];
  req.user.balance=Number((req.user.balance-cost).toFixed(2)); req.user.level++; req.user.clickPower=Number((req.user.clickPower+0.01).toFixed(2));
  await persist(); res.json({profile:profile(req.user),district});
});

app.post("/api/packs/invoice",auth,async(req,res)=>{
 const packId=String(req.body?.packId||"");const pack=PACKAGES[packId];
 if(!pack)return send(res,400,{error:"Неизвестный пакет."});
 if(!BOT_TOKEN)return send(res,503,{error:"Оплата Telegram Stars не настроена: отсутствует BOT_TOKEN."});
 const payload="ekbcoin:"+packId+":"+req.user.id+":"+crypto.randomBytes(18).toString("hex");
 store.pendingPayments[payload]={userId:String(req.user.id),packId,createdAt:now(),status:"pending"};await persist();
 try{const url=await telegram("createInvoiceLink",{title:pack.title,description:pack.description,payload,provider_token:"",currency:"XTR",prices:[{label:pack.title,amount:pack.stars}]});res.json({url,pack:{title:pack.title,coins:pack.coins,stars:pack.stars}});}
 catch(error){delete store.pendingPayments[payload];await persist();console.error("Create Stars invoice failed:",error.message);send(res,502,{error:"Не удалось создать счёт Telegram Stars. Попробуй позже."});}
});
app.post("/api/internal/telegram-payment",async(req,res)=>{
 if(!PAYMENT_SECRET||req.get("x-payment-secret")!==PAYMENT_SECRET)return send(res,403,{error:"Forbidden"});
 const {payload,currency,total_amount,telegram_payment_charge_id,provider_payment_charge_id}=req.body||{};
 if(currency!=="XTR"||!telegram_payment_charge_id)return send(res,400,{error:"Некорректные данные платежа."});
 if(store.processedPayments[telegram_payment_charge_id])return res.json({ok:true,duplicate:true});
 const pending=store.pendingPayments[String(payload||"")];if(!pending||pending.status!=="pending")return send(res,404,{error:"Счёт не найден или уже обработан."});
 const pack=PACKAGES[pending.packId];if(!pack||Number(total_amount)!==pack.stars)return send(res,400,{error:"Сумма платежа не совпадает с пакетом."});
 const user=store.users[String(pending.userId)];if(!user)return send(res,404,{error:"Пользователь не найден."});
 user.balance=Number((Number(user.balance||0)+pack.coins).toFixed(2));
 if(pack.style==="gold"||(!user.nicknameStyle&&pack.style==="neon"))user.nicknameStyle=pack.style;
 pending.status="paid";pending.paidAt=now();pending.chargeId=telegram_payment_charge_id;
 store.processedPayments[telegram_payment_charge_id]={userId:user.id,packId:pending.packId,coins:pack.coins,stars:pack.stars,providerChargeId:provider_payment_charge_id||null,createdAt:now()};
 await persist();res.json({ok:true,userId:user.id,coins:pack.coins,style:user.nicknameStyle||null});
});

app.get("/api/top",auth,async(req,res)=>{
  const users=Object.values(store.users).filter(u=>!u.blocked).sort((a,b)=>b.balance-a.balance||a.createdAt-b.createdAt).slice(0,100);
  res.json({users:users.map((u,i)=>({rank:i+1,id:u.id,username:u.username,name:u.firstName||u.username||"Игрок",photoUrl:u.photoUrl,balance:Number(u.balance),level:u.level,nicknameStyle:u.nicknameStyle||null}))});
});
app.get("/api/user/:id",auth,(req,res)=>{
  const user=store.users[String(req.params.id)];
  if(!user||user.blocked)return send(res,404,{error:"Пользователь не найден."});
  const invited=Object.values(store.users).filter(u=>u.activatedCode===user.referralCode).length;
  res.json({user:{id:user.id,username:user.username,name:user.firstName||user.username||"Игрок",balance:Number(user.balance)||0,invited}});
});
app.post("/api/promo/activate",auth,async(req,res)=>{
  const code=String(req.body?.code||"").trim().toUpperCase();
  if(!code) return send(res,400,{error:"Введи промокод."});
  if(req.user.promoUsed) return send(res,400,{error:"Ты уже активировал промокод. Один аккаунт может использовать только один код."});
  const promo=store.promos[code], bonus=store.bonusLinks[code];
  if(promo?.active && promo.usesCount<promo.usesLimit){
    if(promo.kind==="referral"){
      const owner=store.users[promo.ownerId];
      if(!owner||owner.id===req.user.id) return send(res,400,{error:"Нельзя активировать собственный или недействительный код."});
      owner.balance=Number((owner.balance+200).toFixed(2)); req.user.activatedCode=code;
      promo.usesCount++;
      req.user.promoUsed=true; await persist();
      return res.json({message:"Код друга активирован! Ему начислено 200 E.",reward:0});
    }
    req.user.balance=Number((req.user.balance+promo.reward).toFixed(2)); promo.usesCount++; req.user.promoUsed=true;
    await persist(); return res.json({message:"Начислено +"+promo.reward+" E!",reward:promo.reward});
  }
  if(bonus?.active && bonus.usesCount<bonus.usesLimit){
    req.user.balance=Number((req.user.balance+bonus.reward).toFixed(2)); bonus.usesCount++; req.user.promoUsed=true;
    await persist(); return res.json({message:"Бонус получен: +"+bonus.reward+" E!",reward:bonus.reward});
  }
  const owner=Object.values(store.users).find(u=>u.referralCode===code);
  if(owner && owner.id!==req.user.id){
    owner.balance=Number((owner.balance+200).toFixed(2)); req.user.activatedCode=code; req.user.promoUsed=true;
    await persist(); return res.json({message:"Код друга активирован! Ему начислено 200 E.",reward:0});
  }
  return send(res,400,{error:"Промокод не найден или лимит активаций исчерпан."});
});
app.get("/api/admin",auth,requireAdmin,(req,res)=>{
  const promos=Object.values(store.promos).sort((a,b)=>b.createdAt-a.createdAt).slice(0,30);
  res.json({users:Object.keys(store.users).length,promos});
});
app.post("/api/admin/promo",auth,requireAdmin,async(req,res)=>{
  const code=String(req.body.code||("EKB"+crypto.randomBytes(4).toString("hex"))).toUpperCase().replace(/[^A-Z0-9_-]/g,"").slice(0,32);
  if(!code||store.promos[code]||store.bonusLinks[code]) return send(res,400,{error:"Такой промокод уже существует."});
  const reward=Math.max(0,Math.floor(Number(req.body.reward)||0)),uses=Math.max(1,Math.floor(Number(req.body.uses)||1));
  store.promos[code]={code,kind:"bonus",reward,usesLimit:uses,usesCount:0,createdAt:now(),active:true};
  await persist(); res.json({code});
});
app.post("/api/admin/bonus-link",auth,requireAdmin,async(req,res)=>{
  let code="BONUS"+crypto.randomBytes(4).toString("hex").toUpperCase();
  const reward=Math.max(1,Math.floor(Number(req.body.reward)||100)),uses=Math.max(1,Math.floor(Number(req.body.uses)||100));
  store.bonusLinks[code]={code,reward,usesLimit:uses,usesCount:0,active:true,createdAt:now()};
  await persist(); res.json({code,reward,uses,url:BOT_USERNAME?"https://t.me/"+BOT_USERNAME+"?startapp="+code:null});
});
app.post("/api/admin/broadcast",auth,requireAdmin,async(req,res)=>{
  const message=String(req.body.message||"").trim();
  if(!message) return send(res,400,{error:"Напиши текст рассылки."});
  store.broadcasts.push({message,createdAt:now(),by:req.user.id});
  await persist();
  if(!BOT_TOKEN) return send(res,503,{error:"Рассылка сохранена, но для отправки сообщений нужен BOT_TOKEN."});
  const users=Object.values(store.users).filter(u=>!u.blocked);
  let sent=0;
  for(const user of users){try{await telegram("sendMessage",{chat_id:user.id,text:message});sent++;}catch{}}
  res.json({sent,total:users.length});
});
app.post("/api/admin/user",auth,requireAdmin,async(req,res)=>{
  const action=req.body.action,username=String(req.body.username||req.body.id||"").trim().replace(/^@/,"");
  if(!["block","unblock","add","take"].includes(action)||!username) return send(res,400,{error:"Укажи username и действие."});
  const target=findByUsername(username);
  if(!target) return send(res,404,{error:"Пользователь не найден. Он должен хотя бы раз открыть приложение."});
  if(action==="block"||action==="unblock") target.blocked=action==="block";
  else {
    const amount=Number(req.body.amount);
    if(!Number.isFinite(amount)||amount<=0) return send(res,400,{error:"Укажи сумму больше нуля."});
    target.balance=Number(Math.max(0,target.balance+(action==="add"?amount:-amount)).toFixed(2));
  }
  await persist(); res.json({ok:true});
});
app.post("/api/transfer",auth,async(req,res)=>{
  const username=String(req.body.username||"").trim().replace(/^@/,""),amount=Number(req.body.amount);
  if(!username||!Number.isFinite(amount)||amount<=0) return send(res,400,{error:"Укажи username и сумму больше нуля."});
  const target=findByUsername(username);
  if(!target||target.blocked) return send(res,404,{error:"Получатель не найден."});
  if(target.id===req.user.id) return send(res,400,{error:"Нельзя переводить монеты самому себе."});
  if(req.user.balance<amount) return send(res,400,{error:"Недостаточно монет."});
  req.user.balance=Number((req.user.balance-amount).toFixed(2)); target.balance=Number((target.balance+amount).toFixed(2));
  store.transfers.push({from:req.user.id,to:target.id,amount,createdAt:now()});
  await persist(); res.json({ok:true,message:"Переведено "+amount.toFixed(2)+" E пользователю @"+username});
});
app.get("/api/game/21/current",auth,(req,res)=>{
  const game=store.games[req.user.id];
  if(!game||game.status!=="playing"||!Number.isSafeInteger(game.stake)) return res.json({active:false});
  res.json({active:true,player:game.player,dealer:[game.dealer[0],"?"] ,points:points(game.player),stake:game.stake,status:game.status});
});
app.post("/api/game/21/start",auth,async(req,res)=>{
  const stake = Math.floor(Number(req.body?.stake));
  if (!Number.isSafeInteger(stake) || stake < 1) return send(res,400,{error:"Минимальная ставка — 1 монета."});
  if (req.user.balance < stake) return send(res,400,{error:"Недостаточно монет для этой ставки."});
  const previous = store.games[req.user.id];
  if (previous?.status === "playing") return send(res,409,{error:"Сначала закончи текущую партию."});
  req.user.balance = Number((req.user.balance - stake).toFixed(2));
  const player=[card(),card()],dealer=[card(),card()];
  store.games[req.user.id]={player,dealer,stake,status:"playing",createdAt:now()};
  await persist();
  res.json({player,dealer:[dealer[0],"?"] ,points:points(player),stake,status:"playing",profile:profile(req.user)});
});
app.post("/api/game/21/hit",auth,async(req,res)=>{
  const game=store.games[req.user.id];
  if(!game||game.status!=="playing"||!Number.isSafeInteger(game.stake)) return send(res,400,{error:"Сначала начни новую игру со ставкой."});
  game.player.push(card()); const score=points(game.player);
  if(score>21) game.status="lose";
  await persist();
  res.json({player:game.player,dealer:game.status==="lose"?game.dealer:[game.dealer[0],"?"] ,points:score,status:game.status,stake:game.stake,message:game.status==="lose"?"Перебор! Ставка проиграна.":undefined,profile:profile(req.user)});
});
app.post("/api/game/21/stand",auth,async(req,res)=>{
  const game=store.games[req.user.id];
  if(!game||game.status!=="playing"||!Number.isSafeInteger(game.stake)) return send(res,400,{error:"Сначала начни новую игру со ставкой."});
  while(points(game.dealer)<17) game.dealer.push(card());
  const ps=points(game.player),ds=points(game.dealer);
  const status=ps>21?"lose":ds>21||ps>ds?"win":ps===ds?"draw":"lose";
  const payout=status==="win"?game.stake*2:status==="draw"?game.stake:0;
  req.user.balance=Number((req.user.balance+payout).toFixed(2));
  game.status=status; game.payout=payout; game.finishedAt=now();
  await persist();
  res.json({player:game.player,dealer:game.dealer,points:ps,dealerPoints:ds,status,stake:game.stake,payout,net:status==="win"?game.stake:status==="lose"?-game.stake:0,profile:profile(req.user)});
});
app.post("/api/merchant",auth,async(req,res)=>{
  const old=store.merchantRequests.find(r=>r.userId===req.user.id&&r.status==="pending");
  if(old) return res.json({message:"Заявка уже отправлена."});
  store.merchantRequests.push({userId:req.user.id,username:req.user.username,status:"pending",createdAt:now()});
  await persist(); res.json({message:"Заявка на получение мерчанта отправлена администратору."});
});
app.post("/api/api-key",auth,async(req,res)=>{
  const raw="ekb_live_"+crypto.randomBytes(28).toString("hex");
  store.apiKeys[sha(raw)]={userId:req.user.id,prefix:raw.slice(0,15),createdAt:now()};
  await persist(); res.json({key:raw,warning:"Сохрани ключ сейчас. Повторно показать его нельзя."});
});
app.get("/api/v1/balance",(req,res)=>{
  const token=(req.get("authorization")||"").replace(/^Bearer\s+/i,"");
  if(!token) return send(res,401,{error:"Bearer API key required"});
  const key=store.apiKeys[sha(token)];
  if(!key) return send(res,403,{error:"Invalid API key"});
  const user=store.users[key.userId];
  res.json({balance:Number(user?.balance||0),currency:"E"});
});
app.get("/api/docs",auth,(req,res)=>res.json({
  title:"ЕКБcoin API",baseUrl:"/api/v1",authentication:"Authorization: Bearer YOUR_API_KEY",
  endpoints:[{method:"GET",path:"/balance",description:"Баланс E"}],
  install:"1. Получи API-ключ в разделе Ещё. 2. Храни его только на сервере. 3. Отправляй ключ в заголовке Authorization. Не помещай ключ во frontend или публичный репозиторий."
}));
app.use(express.static(path.join(__dirname,"dist")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"dist","index.html")));
app.use((error,req,res,next)=>{console.error(error);if(res.headersSent)return next(error);res.status(500).json({error:"Внутренняя ошибка сервера."});});

await loadStore();
app.listen(PORT,()=>console.log("ЕКБcoin server listening on "+PORT+"; JSON storage: "+DATA_FILE));
