import express from "express";
import pg from "pg";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { Pool } = pg;
const app = express();
app.use(express.json({ limit: "1mb" }));
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const CHANNEL_ID = process.env.CHANNEL_ID || "";
const BOT_USERNAME = (process.env.BOT_USERNAME || "").replace(/^@/,"");
const ADMIN_USERNAME = "vladubrat7";
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
}) : null;

const schema = `
CREATE TABLE IF NOT EXISTS users (
  telegram_id BIGINT PRIMARY KEY, username TEXT, first_name TEXT, photo_url TEXT,
  balance NUMERIC(24,2) NOT NULL DEFAULT 0, energy INTEGER NOT NULL DEFAULT 100,
  energy_at BIGINT NOT NULL DEFAULT 0, total_clicks BIGINT NOT NULL DEFAULT 0,
  upgrade_level INTEGER NOT NULL DEFAULT 0, click_power NUMERIC(12,2) NOT NULL DEFAULT 0.01,
  blocked BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  referral_code TEXT UNIQUE, activated_code TEXT
);
CREATE TABLE IF NOT EXISTS promo_codes (
  code TEXT PRIMARY KEY, kind TEXT NOT NULL, reward BIGINT NOT NULL DEFAULT 0,
  uses_limit INTEGER NOT NULL DEFAULT 1, uses_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS promo_uses (
  telegram_id BIGINT PRIMARY KEY, code TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS api_keys (
  id BIGSERIAL PRIMARY KEY, telegram_id BIGINT NOT NULL REFERENCES users(telegram_id),
  key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS merchant_requests (
  id BIGSERIAL PRIMARY KEY, telegram_id BIGINT NOT NULL REFERENCES users(telegram_id),
  status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS bonus_links (
  code TEXT PRIMARY KEY, reward BIGINT NOT NULL, uses_limit INTEGER NOT NULL,
  uses_count INTEGER NOT NULL DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS game_sessions (telegram_id BIGINT PRIMARY KEY REFERENCES users(telegram_id) ON DELETE CASCADE, player_cards JSONB NOT NULL, dealer_cards JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'playing', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS coin_transfers (id BIGSERIAL PRIMARY KEY, from_id BIGINT NOT NULL, to_id BIGINT NOT NULL, amount NUMERIC(24,2) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS broadcasts (id BIGSERIAL PRIMARY KEY, message TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
`;

async function initDb() {
  if (!pool) return;
  await pool.query(schema);
  await pool.query("ALTER TABLE users ALTER COLUMN balance TYPE NUMERIC(24,2) USING balance::numeric(24,2)");
  await pool.query("ALTER TABLE users ALTER COLUMN click_power TYPE NUMERIC(12,2) USING click_power::numeric(12,2)");
  await pool.query("ALTER TABLE users ALTER COLUMN click_power SET DEFAULT 0.01");
  await pool.query("UPDATE users SET click_power=0.01 WHERE upgrade_level=0 AND click_power=1");
  await pool.query("INSERT INTO app_settings(key,value) VALUES ('click_cost','50') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO app_settings(key,value) VALUES ('upgrade_power','0.01') ON CONFLICT DO NOTHING");
}
const q = (sql, params=[]) => pool.query(sql, params);
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
function verifyInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheck = [...params.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const expected = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected))) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now()/1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get("user") || "null"); } catch { return null; }
}
async function auth(req,res,next) {
  const user = verifyInitData(req.get("x-telegram-init-data"));
  if (!user?.id) return res.status(401).json({error:"Открой приложение через Telegram-бота."});
  try {
    const result = await q(`INSERT INTO users(telegram_id,username,first_name,photo_url,energy_at)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(telegram_id) DO UPDATE SET username=EXCLUDED.username, first_name=EXCLUDED.first_name,
      photo_url=COALESCE(EXCLUDED.photo_url,users.photo_url)
      RETURNING *`, [user.id,user.username||null,user.first_name||"Игрок",user.photo_url||null,Date.now()]);
    req.user = result.rows[0];
    if (req.user.blocked) return res.status(403).json({error:"Аккаунт заблокирован."});
    next();
  } catch(e) { console.error(e); res.status(500).json({error:"Ошибка базы данных."}); }
}
const DISTRICTS = ["Центр","ВИЗ","Уралмаш","Эльмаш","Академический","ЖБИ","Сортировка","Пионерский","Уктус","Химмаш","Вторчермет","Компрессорный","Широкая Речка","Синие Камни","Юго-Западный"];
const upgradeCost = level => Math.round(0.5*Math.pow(1.55,level)*100)/100;
function card(){const ranks=["A","2","3","4","5","6","7","8","9","10","J","Q","K"];return ranks[Math.floor(Math.random()*ranks.length)];}
function points(cards){let total=cards.reduce((sum,c)=>sum+(c==="A"?11:["J","Q","K"].includes(c)?10:Number(c)),0),aces=cards.filter(c=>c==="A").length;while(total>21&&aces>0){total-=10;aces--;}return total;}
const isAdmin = (u) => (u?.username || "").toLowerCase() === ADMIN_USERNAME;
async function regen(user) {
  const now=Date.now(), elapsed=Math.max(0,now-Number(user.energy_at||now));
  const add=Math.floor(elapsed/30000);
  if (add>0) {
    const energy=Math.min(100,Number(user.energy)+add);
    const energyAt=energy===100?now:Number(user.energy_at)+add*30000;
    const r=await q("UPDATE users SET energy=$1,energy_at=$2 WHERE telegram_id=$3 RETURNING *",[energy,energyAt,user.telegram_id]);
    return r.rows[0];
  }
  return user;
}
async function profile(user) {
  const fresh=await regen(user);
  const top=await q("SELECT COUNT(*)::int AS rank FROM users WHERE balance>$1 AND blocked=false",[fresh.balance]);
  const invited=await q("SELECT COUNT(*)::int AS n FROM users WHERE activated_code=$1",[fresh.referral_code]);
  return {id:String(fresh.telegram_id),username:fresh.username,firstName:fresh.first_name,photoUrl:fresh.photo_url,
    balance:Number(fresh.balance),energy:fresh.energy,energyAt:Number(fresh.energy_at),clickPower:Number(fresh.click_power),
    level:fresh.upgrade_level,totalClicks:Number(fresh.total_clicks),rank:top.rows[0].rank+1,
    upgradeName:DISTRICTS[Math.min(fresh.upgrade_level,DISTRICTS.length-1)],nextUpgradeName:DISTRICTS[Math.min(fresh.upgrade_level+1,DISTRICTS.length-1)],
    upgradeCost:upgradeCost(fresh.upgrade_level),referralCode:fresh.referral_code,invited:Number(invited.rows[0].n),isAdmin:isAdmin(fresh)};
}
app.get("/api/bootstrap",auth,async(req,res)=>{
  try {
    let code=req.user.referral_code;
    if(!code){code="EKB"+crypto.randomBytes(4).toString("hex").toUpperCase(); await q("UPDATE users SET referral_code=$1 WHERE telegram_id=$2",[code,req.user.telegram_id]);}
    const user=(await q("SELECT * FROM users WHERE telegram_id=$1",[req.user.telegram_id])).rows[0];
    res.json({profile:await profile(user),clickCost:50,channelUrl:"https://t.me/+cB3iJtgVuoBjZjBi"});
  } catch(e){console.error(e);res.status(500).json({error:"Не удалось загрузить профиль."});}
});
app.post("/api/click",auth,async(req,res)=>{
  try{
    const count=Math.max(1,Math.min(50,Math.floor(Number(req.body?.count)||1)));
    const u=await regen(req.user);
    if(u.energy<count) return res.status(400).json({error:"Недостаточно энергии для этих кликов."});
    const r=await q("UPDATE users SET energy=energy-$1,balance=balance+click_power*$1,total_clicks=total_clicks+$1 WHERE telegram_id=$2 AND energy >= $1 RETURNING *",[count,u.telegram_id]);
    if(!r.rowCount)return res.status(400).json({error:"Энергия закончилась. Подожди восстановления."});
    res.json({profile:await profile(r.rows[0]),accepted:count});
  }catch(e){console.error(e);res.status(500).json({error:"Не удалось начислить монеты."});}
});
app.post("/api/upgrade",auth,async(req,res)=>{
  try{
    const cost=upgradeCost(req.user.upgrade_level);
    const r=await q("UPDATE users SET balance=balance-$1,upgrade_level=upgrade_level+1,click_power=click_power+0.01 WHERE telegram_id=$2 AND balance >= $1 RETURNING *",[cost,req.user.telegram_id]);
    if(!r.rowCount)return res.status(400).json({error:"Недостаточно E для улучшения."});
    res.json({profile:await profile(r.rows[0]),district:DISTRICTS[Math.min(req.user.upgrade_level,DISTRICTS.length-1)]});
  }catch(e){console.error(e);res.status(500).json({error:"Ошибка улучшения."});}
});
app.post("/api/channel-check",auth,async(req,res)=>{
  if(!BOT_TOKEN || !CHANNEL_ID) return res.status(503).json({error:"Для проверки подписки добавь CHANNEL_ID в Railway, а бота назначь администратором канала."});
  try {
    const response=await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(CHANNEL_ID)}&user_id=${encodeURIComponent(req.user.telegram_id)}`);
    const data=await response.json();
    if(!data.ok) return res.status(502).json({error:"Telegram не смог проверить подписку. Проверь CHANNEL_ID и права бота."});
    const status=data.result.status;
    const member=["creator","administrator","member"].includes(status) || (status==="restricted" && data.result.is_member);
    if(!member) return res.status(403).json({error:"Подписка не найдена. Подпишись на канал и нажми проверку ещё раз."});
    res.json({ok:true});
  } catch(e){res.status(502).json({error:"Не удалось проверить подписку."});}
});
app.get("/api/v1/balance",async(req,res)=>{
  const token=(req.get("authorization")||"").replace(/^Bearer\\s+/i,"");
  if(!token) return res.status(401).json({error:"Bearer API key required"});
  const key=await q("SELECT telegram_id FROM api_keys WHERE key_hash=$1",[sha(token)]);
  if(!key.rowCount) return res.status(403).json({error:"Invalid API key"});
  const user=await q("SELECT balance FROM users WHERE telegram_id=$1",[key.rows[0].telegram_id]);
  res.json({balance:Number(user.rows[0]?.balance||0),currency:"E"});
});
app.get("/api/top",auth,async(req,res)=>{
  const r=await q("SELECT telegram_id,username,first_name,photo_url,balance,upgrade_level FROM users WHERE blocked=false ORDER BY balance DESC,created_at ASC LIMIT 100");
  res.json({users:r.rows.map((u,i)=>({rank:i+1,id:String(u.telegram_id),username:u.username,name:u.first_name||u.username||"Игрок",photoUrl:u.photo_url,balance:Number(u.balance),level:u.upgrade_level}))});
});
app.post("/api/promo/activate",auth,async(req,res)=>{
  const code=String(req.body.code||"").trim().toUpperCase();
  if(!code)return res.status(400).json({error:"Введи промокод."});
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const already=await client.query("SELECT 1 FROM promo_uses WHERE telegram_id=$1",[req.user.telegram_id]);
    if(already.rowCount)throw new Error("Ты уже активировал промокод. Один аккаунт может использовать только один код.");
    const p=await client.query("SELECT * FROM promo_codes WHERE code=$1 AND active=true FOR UPDATE",[code]);
    const b=await client.query("SELECT * FROM bonus_links WHERE code=$1 AND active=true FOR UPDATE",[code]);
    const own=await client.query("SELECT * FROM users WHERE referral_code=$1",[code]);
    if(p.rowCount && p.rows[0].uses_count<p.rows[0].uses_limit){
      const promo=p.rows[0];
      if(promo.kind==="referral"){
        if(String(req.user.telegram_id)===String(promo.owner_id))throw new Error("Нельзя активировать собственный код.");
        const owner=await client.query("SELECT telegram_id FROM users WHERE referral_code=$1",[code]);
        if(!owner.rowCount)throw new Error("Владелец кода не найден.");
        await client.query("UPDATE users SET balance=balance+200 WHERE telegram_id=$1",[owner.rows[0].telegram_id]);
        await client.query("UPDATE users SET activated_code=$1 WHERE telegram_id=$2",[code,req.user.telegram_id]);
        await client.query("UPDATE promo_codes SET uses_count=uses_count+1 WHERE code=$1",[code]);
        await client.query("INSERT INTO promo_uses(telegram_id,code) VALUES($1,$2)",[req.user.telegram_id,code]);
        await client.query("COMMIT");
        return res.json({message:"Промокод активирован! Владельцу начислено 200 E.",reward:0});
      }
      await client.query("UPDATE users SET balance=balance+$1 WHERE telegram_id=$2",[promo.reward,req.user.telegram_id]);
      await client.query("UPDATE promo_codes SET uses_count=uses_count+1 WHERE code=$1",[code]);
      await client.query("INSERT INTO promo_uses(telegram_id,code) VALUES($1,$2)",[req.user.telegram_id,code]);
      await client.query("COMMIT"); return res.json({message:`Начислено +${promo.reward} E!`,reward:Number(promo.reward)});
    }
    if(b.rowCount && b.rows[0].uses_count<b.rows[0].uses_limit){
      const bonus=b.rows[0];
      await client.query("UPDATE users SET balance=balance+$1 WHERE telegram_id=$2",[bonus.reward,req.user.telegram_id]);
      await client.query("UPDATE bonus_links SET uses_count=uses_count+1 WHERE code=$1",[code]);
      await client.query("INSERT INTO promo_uses(telegram_id,code) VALUES($1,$2)",[req.user.telegram_id,code]);
      await client.query("COMMIT"); return res.json({message:`Бонус получен: +${bonus.reward} E!`,reward:Number(bonus.reward)});
    }
    if(own.rowCount){
      const owner=own.rows[0];
      if(String(owner.telegram_id)===String(req.user.telegram_id))throw new Error("Нельзя активировать собственный код.");
      await client.query("UPDATE users SET balance=balance+200 WHERE telegram_id=$1",[owner.telegram_id]);
      await client.query("UPDATE users SET activated_code=$1 WHERE telegram_id=$2",[code,req.user.telegram_id]);
      await client.query("INSERT INTO promo_uses(telegram_id,code) VALUES($1,$2)",[req.user.telegram_id,code]);
      await client.query("COMMIT");return res.json({message:"Код друга активирован! Ему начислено 200 E.",reward:0});
    }
    throw new Error("Промокод не найден или лимит активаций исчерпан.");
  }catch(e){await client.query("ROLLBACK");res.status(400).json({error:e.message});}
  finally{client.release();}
});
app.get("/api/admin",auth,async(req,res)=>{
  if(!isAdmin(req.user))return res.status(403).json({error:"Доступ запрещён."});
  const [users,promos]=await Promise.all([q("SELECT COUNT(*)::int AS n FROM users"),q("SELECT code,kind,reward,uses_count,uses_limit,active FROM promo_codes ORDER BY created_at DESC LIMIT 30")]);
  res.json({users:users.rows[0].n,promos:promos.rows});
});
app.post("/api/admin/promo",auth,async(req,res)=>{
  if(!isAdmin(req.user))return res.status(403).json({error:"Доступ запрещён."});
  const code=String(req.body.code||("EKB"+crypto.randomBytes(4).toString("hex"))).toUpperCase().replace(/[^A-Z0-9_-]/g,"").slice(0,32);
  const reward=Math.max(0,Math.floor(Number(req.body.reward)||0)),uses=Math.max(1,Math.floor(Number(req.body.uses)||1));
  try{await q("INSERT INTO promo_codes(code,kind,reward,uses_limit) VALUES($1,'bonus',$2,$3)",[code,reward,uses]);res.json({code});}
  catch(e){res.status(400).json({error:"Такой промокод уже существует."});}
});
app.post("/api/admin/bonus-link",auth,async(req,res)=>{
  if(!isAdmin(req.user))return res.status(403).json({error:"Доступ запрещён."});
  const code=("BONUS"+crypto.randomBytes(4).toString("hex")).toUpperCase(),reward=Math.max(1,Math.floor(Number(req.body.reward)||100)),uses=Math.max(1,Math.floor(Number(req.body.uses)||100));
  await q("INSERT INTO bonus_links(code,reward,uses_limit) VALUES($1,$2,$3)",[code,reward,uses]);
  res.json({code,reward,uses,url:BOT_USERNAME ? "https://t.me/" + BOT_USERNAME + "?startapp=" + code : null});
});
app.post("/api/admin/broadcast",auth,async(req,res)=>{
  if(!isAdmin(req.user))return res.status(403).json({error:"Доступ запрещён."});
  const message=String(req.body.message||"").trim();if(!message)return res.status(400).json({error:"Напиши текст рассылки."});
  await q("INSERT INTO broadcasts(message) VALUES($1)",[message]);
  if(!BOT_TOKEN)return res.status(503).json({error:"Добавь BOT_TOKEN в Railway для отправки рассылки."});
  const users=await q("SELECT telegram_id FROM users WHERE blocked=false");
  let sent=0;for(const u of users.rows){try{const r=await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:u.telegram_id,text:message})});if(r.ok)sent++;}catch{}}
  res.json({sent,total:users.rowCount});
});
app.post("/api/admin/user",auth,async(req,res)=>{
  if(!isAdmin(req.user))return res.status(403).json({error:"Доступ запрещён."});
  const id=String(req.body.id||"").trim(),action=req.body.action;
  if(!["block","unblock","add","take"].includes(action))return res.status(400).json({error:"Проверь username и действие."});
  const username=String(req.body.username||req.body.id||"").trim().replace(/^@/,"");
  if(!username)return res.status(400).json({error:"Укажи username пользователя."});
  const target=await q("SELECT telegram_id FROM users WHERE LOWER(username)=LOWER($1)",[username]);
  if(!target.rowCount)return res.status(404).json({error:"Пользователь не найден. Он должен хотя бы раз открыть приложение."});
  if(action==="block"||action==="unblock")await q("UPDATE users SET blocked=$1 WHERE telegram_id=$2",[action==="block",target.rows[0].telegram_id]);
  else {const amount=Math.round(Number(req.body.amount)*100)/100;if(!Number.isFinite(amount)||amount<=0)return res.status(400).json({error:"Укажи сумму больше нуля."});if(action==="add")await q("UPDATE users SET balance=balance+$1 WHERE telegram_id=$2",[amount,target.rows[0].telegram_id]);else await q("UPDATE users SET balance=GREATEST(0,balance-$1) WHERE telegram_id=$2",[amount,target.rows[0].telegram_id]);}
  res.json({ok:true});
});

app.post("/api/transfer",auth,async(req,res)=>{
  const username=String(req.body.username||"").trim().replace(/^@/,"");
  const amount=Math.round(Number(req.body.amount)*100)/100;
  if(!username||!Number.isFinite(amount)||amount<=0)return res.status(400).json({error:"Укажи username и сумму больше нуля."});
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const target=await client.query("SELECT telegram_id FROM users WHERE LOWER(username)=LOWER($1) AND blocked=false FOR UPDATE",[username]);
    if(!target.rowCount)throw new Error("Получатель не найден.");
    if(String(target.rows[0].telegram_id)===String(req.user.telegram_id))throw new Error("Нельзя переводить монеты самому себе.");
    const sender=await client.query("UPDATE users SET balance=balance-$1 WHERE telegram_id=$2 AND balance >= $1 RETURNING balance",[amount,req.user.telegram_id]);
    if(!sender.rowCount)throw new Error("Недостаточно монет.");
    await client.query("UPDATE users SET balance=balance+$1 WHERE telegram_id=$2",[amount,target.rows[0].telegram_id]);
    await client.query("INSERT INTO coin_transfers(from_id,to_id,amount) VALUES($1,$2,$3)",[req.user.telegram_id,target.rows[0].telegram_id,amount]);
    await client.query("COMMIT");res.json({ok:true,message:"Переведено "+amount.toFixed(2)+" E пользователю @"+username});
  }catch(e){await client.query("ROLLBACK");res.status(400).json({error:e.message});}finally{client.release();}
});
app.post("/api/game/21/start",auth,async(req,res)=>{
  const player=[card(),card()],dealer=[card(),card()];
  await q("INSERT INTO game_sessions(telegram_id,player_cards,dealer_cards,status) VALUES($1,$2,$3,'playing') ON CONFLICT(telegram_id) DO UPDATE SET player_cards=EXCLUDED.player_cards,dealer_cards=EXCLUDED.dealer_cards,status='playing',created_at=NOW()",[req.user.telegram_id,JSON.stringify(player),JSON.stringify(dealer)]);
  res.json({player,dealer:[dealer[0],"?"],points:points(player),status:"playing"});
});
app.post("/api/game/21/hit",auth,async(req,res)=>{
  const r=await q("SELECT * FROM game_sessions WHERE telegram_id=$1 AND status='playing'",[req.user.telegram_id]);
  if(!r.rowCount)return res.status(400).json({error:"Сначала начни новую игру."});
  const player=[...r.rows[0].player_cards,card()],score=points(player),status=score>21?"lose":"playing";
  await q("UPDATE game_sessions SET player_cards=$1,status=$2 WHERE telegram_id=$3",[JSON.stringify(player),status,req.user.telegram_id]);
  if(status==="lose")return res.json({player,dealer:r.rows[0].dealer_cards,points:score,status,message:"Перебор! Попробуй ещё раз."});
  res.json({player,dealer:[r.rows[0].dealer_cards[0],"?"],points:score,status});
});
app.post("/api/game/21/stand",auth,async(req,res)=>{
  const r=await q("SELECT * FROM game_sessions WHERE telegram_id=$1 AND status='playing'",[req.user.telegram_id]);
  if(!r.rowCount)return res.status(400).json({error:"Сначала начни новую игру."});
  const player=r.rows[0].player_cards;let dealer=[...r.rows[0].dealer_cards];
  while(points(dealer)<17)dealer.push(card());
  const ps=points(player),ds=points(dealer),status=ps>21?"lose":ds>21||ps>ds?"win":ps===ds?"draw":"lose";
  if(status==="win")await q("UPDATE users SET balance=balance+0.10 WHERE telegram_id=$1",[req.user.telegram_id]);
  if(status==="draw")await q("UPDATE users SET balance=balance+0.02 WHERE telegram_id=$1",[req.user.telegram_id]);
  await q("UPDATE game_sessions SET dealer_cards=$1,status=$2 WHERE telegram_id=$3",[JSON.stringify(dealer),status,req.user.telegram_id]);
  const user=(await q("SELECT * FROM users WHERE telegram_id=$1",[req.user.telegram_id])).rows[0];
  res.json({player,dealer,points:ps,dealerPoints:ds,status,reward:status==="win"?0.10:status==="draw"?0.02:0,profile:await profile(user)});
});

app.post("/api/merchant",auth,async(req,res)=>{
  const old=await q("SELECT id FROM merchant_requests WHERE telegram_id=$1 AND status='pending'",[req.user.telegram_id]);
  if(old.rowCount)return res.json({message:"Заявка уже отправлена."});
  await q("INSERT INTO merchant_requests(telegram_id) VALUES($1)",[req.user.telegram_id]);
  res.json({message:"Заявка на получение мерчанта отправлена администратору."});
});
app.post("/api/api-key",auth,async(req,res)=>{
  const raw="ekb_live_"+crypto.randomBytes(28).toString("hex");
  await q("INSERT INTO api_keys(telegram_id,key_hash,key_prefix) VALUES($1,$2,$3)",[req.user.telegram_id,sha(raw),raw.slice(0,15)]);
  res.json({key:raw,warning:"Сохрани ключ сейчас. Повторно показать его нельзя."});
});
app.get("/api/docs",auth,(req,res)=>res.json({title:"ЕКБcoin API",baseUrl:"/api/v1",authentication:"Authorization: Bearer YOUR_API_KEY",endpoints:[{method:"GET",path:"/balance",description:"Баланс E"},{method:"POST",path:"/credit",description:"Начисление E доступно только доверенным интеграциям после согласования"}],install:"1. Получи API-ключ в разделе Ещё. 2. Храни его только на сервере. 3. Отправляй ключ в заголовке Authorization. Не помещай ключ во frontend или публичный репозиторий."}));
app.get("/api/health",(req,res)=>res.json({ok:true,database:Boolean(pool)}));

const __dirname=path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname,"dist")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"dist","index.html")));
if(!pool)console.warn("DATABASE_URL is missing: API is disabled until PostgreSQL is configured.");
app.listen(PORT,()=>console.log("ЕКБcoin server listening on "+PORT));
initDb().then(()=>console.log("Database initialized")).catch(e=>{console.error("Database initialization failed; web interface remains available:",e?.message||e);});
