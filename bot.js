const BOT_TOKEN = process.env.BOT_TOKEN;
const APP_URL = "https://block-production-056a278e.up.railway.app";
const PAYMENT_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || BOT_TOKEN;

if (!BOT_TOKEN) {
  console.error("BOT_TOKEN is required. Add it as a Railway environment variable.");
  process.exit(1);
}

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;

async function telegram(method, payload = {}) {
  const response = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!data.ok) throw new Error(data.description || `Telegram API error: ${method}`);
  return data.result;
}


async function handleUpdate(update) {
 if(update.pre_checkout_query){
  const q=update.pre_checkout_query,match=String(q.invoice_payload||"").match(/^ekbcoin:(pack1|pack2|pack3):(\d+):[a-f0-9]{36}$/),amounts={pack1:200,pack2:550,pack3:900};
  const valid=!!match&&String(q.from.id)===match[2]&&q.currency==="XTR"&&q.total_amount===amounts[match[1]];
  await telegram("answerPreCheckoutQuery",{pre_checkout_query_id:q.id,ok:valid,error_message:valid?undefined:"Счёт недействителен. Открой магазин и создай новый счёт."});return;
 }
 const message=update.message;
 if(message?.successful_payment){
  const payment=message.successful_payment;if(!PAYMENT_SECRET){console.error("PAYMENT_WEBHOOK_SECRET is missing; cannot credit Telegram Stars payment.");return;}
  const response=await fetch(APP_URL+"/api/internal/telegram-payment",{method:"POST",headers:{"content-type":"application/json","x-payment-secret":PAYMENT_SECRET},body:JSON.stringify({payload:payment.invoice_payload,currency:payment.currency,total_amount:payment.total_amount,telegram_payment_charge_id:payment.telegram_payment_charge_id,provider_payment_charge_id:payment.provider_payment_charge_id})});
  const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||"Payment credit failed");
  await telegram("sendMessage",{chat_id:message.chat.id,text:data.duplicate?"Этот платёж уже был обработан.":"Оплата прошла успешно! Начислено "+data.coins+" E. Спасибо за покупку! ✨"});return;
 }
 if(!message?.text)return;
 if(/^\/start(?:@\w+)?(?:\s|$)/i.test(message.text)){
  await telegram("sendMessage",{chat_id:message.chat.id,text:"Привет! 👋\nДобро пожаловать в ЕКБcoin!\n\nЧтобы открыть приложение и начать пользоваться им, нажми на кнопку ниже:",reply_markup:{inline_keyboard:[[{text:"🚀 Открыть приложение",web_app:{url:APP_URL}}]]}});
 }
}

async function poll() {
  let offset = 0;
  console.log("BLOCK Telegram bot is polling for updates...");
  while (true) {
    try {
      const updates = await telegram("getUpdates", {
        offset,
        timeout: 50,
        allowed_updates: ["message","pre_checkout_query"],
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          await handleUpdate(update);
        } catch (error) {
          console.error("Failed to handle update:", error.message);
        }
      }
    } catch (error) {
      console.error("Polling error:", error.message);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

poll();
