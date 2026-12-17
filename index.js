// PlayHour to'lov serveri (Cloudflare Worker)
// Sirlar (Secrets): POLAR_TOKEN, POLAR_WEBHOOK_SECRET, FB_BOT_EMAIL, FB_BOT_PASSWORD
// Oddiy o'zgaruvchilar (Variables): POLAR_API (https://sandbox-api.polar.sh yoki https://api.polar.sh)
const DB = 'https://bilyard-pro-default-rtdb.europe-west1.firebasedatabase.app';
const FB_KEY = 'AIzaSyCNmmb43jKVwFPBV2nHG01xInXqV1YMkus';
const ORIGIN = 'https://janobali.github.io';
const SUCCESS_URL = 'https://janobali.github.io/Bilyard-app/?paid=1';
// Paketlar: [eng ko'p stol, bir oylik narx (sent)]
const TIER_DEFS = [[5, 599], [10, 1199], [15, 1799], [20, 2399], [25, 2999], [30, 3599], [35, 4199], [40, 4799], [45, 5399], [50, 5999]];
// Muddatlar: [oy, chegirma %]
const DURATIONS = [[1, 0], [3, 5], [6, 10], [12, 20]];
// Eski (sinov) mahsulotlar: faqat maxTables ni aniqlash uchun
// Haqiqiy Polar. (Sinov uchun: 'https://sandbox-api.polar.sh', lekin token ham sandbox tokeni bo'lishi kerak.)
const POLAR_BASE = 'https://api.polar.sh';
const TG_BOT_NAME = 'PlayHourSupportBot';
const LEGACY = { '3b5ad6dd-f267-48d1-af4c-83989131c100': 5, 'c52035e9-12df-40cd-b128-914f3a6e742e': 10, '7a5ac988-e931-44b3-b423-8fb3fa092ff7': 20 };
function planAmount(monthly, months, disc) { const total = monthly * months * (100 - disc) / 100; return months === 1 ? monthly : Math.round(total / 100) * 100 - 1; }

const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', ...cors } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    try {
      if (url.pathname === '/checkout' && req.method === 'POST') return await checkout(req, env);
      if (url.pathname === '/plans' && (req.method === 'POST' || (req.method === 'GET' && url.searchParams.get('code')))) return await plans(req, env, url);
      if (url.pathname === '/change' && req.method === 'POST') return await change(req, env);
      if (url.pathname === '/portal' && req.method === 'POST') return await portal(req, env);
      if (url.pathname === '/switch' && req.method === 'POST') return await switchTerm(req, env);
      if (url.pathname === '/setup') return await setup(req, env, url);
      if (url.pathname === '/tg' && req.method === 'POST') return await tgWebhook(req, env);
      if (url.pathname === '/tg-setup') return await tgSetup(req, env, url);
      if (url.pathname === '/webhook' && req.method === 'POST') return await webhook(req, env);
      if (url.pathname === '/') return new Response('PlayHour pay OK');
    } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
    return json({ error: 'not found' }, 404);
  },
};

async function polar(env, method, path, body) {
  const r = await fetch(POLAR_BASE + path, { method, headers: { Authorization: 'Bearer ' + env.POLAR_TOKEN, 'Content-Type': 'application/json', 'Polar-Version': '2026-10' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
async function listProducts(env) {
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const r = await polar(env, 'GET', '/v1/products/?is_archived=false&limit=100&page=' + page);
    if (!r.ok) throw new Error('polar list ' + r.status);
    const items = r.j.items || [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}
function findProduct(products, tier, months) {
  return products.find(p => p.metadata && Number(p.metadata.tier) === tier && Number(p.metadata.months) === months);
}
async function clubInfo(code) {
  if (!/^[A-Za-z0-9-]{4,24}$/.test(code)) return null;
  const r = await fetch(`${DB}/clubs/${encodeURIComponent(code)}.json`);
  const club = r.ok ? await r.json() : null;
  if (!club || club.status !== 'active') return null;
  const tables = Object.values(club.tables || {}).reduce((a, n) => a + (Number(n) || 0), 0);
  return { club, tables, tier: (TIER_DEFS.find(t => tables <= t[0]) || [0])[0] };
}

// Mijozga: shu klub uchun paket va muddatlar (narxlari bilan)
async function plans(req, env, url) {
  const b = req.method === 'GET' ? { code: url.searchParams.get('code') } : await req.json().catch(() => ({}));
  const ci = await clubInfo(String(b.code || ''));
  if (!ci) return json({ error: 'club not found' }, 404);
  if (!ci.tier) return json({ error: 'too many tables', tables: ci.tables }, 400);
  let sub = null, subDebug = ci.club.subId ? 'subId bor' : 'klubda subId yoq (webhook yozmagan)';
  if (ci.club.subId) {
    const sr = await polar(env, 'GET', '/v1/subscriptions/' + encodeURIComponent(ci.club.subId));
    subDebug = sr.ok ? 'polar ' + sr.j.status : 'polar xato ' + sr.status + ' ' + JSON.stringify(sr.j).slice(0, 160);
    if (sr.ok && (sr.j.status === 'active' || sr.j.status === 'trialing')) sub = { status: sr.j.status, cancelAtEnd: !!sr.j.cancel_at_period_end, end: Date.parse(sr.j.current_period_end) || null };
  }
  // Faol obunada: paket hozirgi maxTables va stollar sonidan kattasiga qarab; aks holda faqat stollar soniga qarab
  const need = sub ? Math.max(ci.tables, Number(ci.club.maxTables) || 0) : ci.tables;
  const tier = (TIER_DEFS.find(t => need <= t[0]) || [0])[0];
  const products = await listProducts(env);
  const options = [];
  for (const [months, disc] of DURATIONS) {
    const p = findProduct(products, tier, months);
    const pr = p && (p.prices || [])[0];
    if (pr && typeof pr.price_amount === 'number') options.push({ months, amount: pr.price_amount, discount: disc });
  }
  return json({ tables: ci.tables, tier, options, sub, maxTables: ci.club.maxTables || null, planMonths: ci.club.planMonths || null, subDebug });
}

// Firebase ID token -> uid (klub egasini tekshirish)
async function authUid(idToken) {
  if (!idToken) return null;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FB_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) });
  if (!r.ok) return null;
  const j = await r.json();
  return (j.users && j.users[0] && j.users[0].localId) || null;
}
async function ownerClub(b) {
  const code = String(b.code || '');
  const ci = await clubInfo(code);
  if (!ci) return { err: json({ error: 'club not found' }, 404) };
  const uid = await authUid(String(b.idToken || ''));
  if (!uid || !ci.club.owner || ci.club.owner !== uid) return { err: json({ error: 'not owner' }, 403) };
  return { code, ci };
}
// Mavjud obunani yuqoriroq paketga o'tkazish (farqi darhol to'lanadi)
async function change(req, env) {
  const b = await req.json().catch(() => ({}));
  const o = await ownerClub(b);
  if (o.err) return o.err;
  const { code, ci } = o;
  const want = Math.floor(Number(b.tables) || 0);
  const tier = (TIER_DEFS.find(t => want <= t[0]) || [0])[0];
  if (!want || !tier) return json({ error: 'too many tables' }, 400);
  if (!ci.club.subId) return json({ error: 'no subscription' }, 400);
  const months = Number(ci.club.planMonths) || 1;
  const prod = findProduct(await listProducts(env), tier, months);
  if (!prod) return json({ error: 'plan not found' }, 404);
  const cur = Number(ci.club.maxTables) || 0;
  if (tier <= cur) return json({ ok: true, tier, unchanged: true });
  const r = await polar(env, 'PATCH', '/v1/subscriptions/' + encodeURIComponent(ci.club.subId), { product_id: prod.id, proration_behavior: 'invoice' });
  if (!r.ok) return json({ error: 'polar', status: r.status, detail: r.j }, r.status === 402 ? 402 : 502);
  const tok = await fbToken(env);
  const w = await fetch(`${DB}/clubs/${encodeURIComponent(code)}/maxTables.json?auth=${encodeURIComponent(tok)}`, { method: 'PUT', body: JSON.stringify(tier) });
  if (!w.ok) throw new Error('firebase write maxTables ' + w.status);
  return json({ ok: true, tier });
}
// Mijoz kabineti (karta, bekor qilish): bir martalik havola
async function portal(req, env) {
  const b = await req.json().catch(() => ({}));
  const o = await ownerClub(b);
  if (o.err) return o.err;
  const subId = o.ci.club.subId;
  if (!subId) return json({ error: 'no subscription' }, 400);
  const sr = await polar(env, 'GET', '/v1/subscriptions/' + encodeURIComponent(subId));
  if (!sr.ok || !sr.j.customer_id) return json({ error: 'polar' }, 502);
  const cs = await polar(env, 'POST', '/v1/customer-sessions/', { customer_id: sr.j.customer_id });
  const link = cs.j && (cs.j.customer_portal_url || cs.j.url);
  if (!cs.ok || !link) return json({ error: 'polar', detail: cs.j }, 502);
  return json({ url: link });
}

async function makeCheckout(env, code, ci, months, email) {
  const prod = findProduct(await listProducts(env), ci.tier, months);
  if (!prod) return { err: json({ error: 'plan not found', tier: ci.tier, months }, 404) };
  const body = { products: [prod.id], success_url: SUCCESS_URL, metadata: { club_code: code } };
  if (typeof email === 'string' && /^\S+@\S+\.\S+$/.test(email)) body.customer_email = email;
  const pr = await polar(env, 'POST', '/v1/checkouts/', body);
  if (!pr.ok || !pr.j.url) return { err: json({ error: 'polar', detail: pr.j }, 502) };
  return { url: pr.j.url };
}
async function checkout(req, env) {
  const b = await req.json().catch(() => ({}));
  const code = String(b.code || '');
  const months = Number(b.months) || 1;
  const ci = await clubInfo(code);
  if (!ci) return json({ error: 'club not found' }, 404);
  if (!ci.tier) return json({ error: 'too many tables', tables: ci.tables }, 400);
  const r = await makeCheckout(env, code, ci, months, b.email);
  if (r.err) return r.err;
  return json({ url: r.url, tables: ci.tables, tier: ci.tier, months });
}
// Faol obunani to'xtatib, uzoqroq muddat uchun yangi to'lov sahifasi. Qolgan kunlar saqlanadi (paidThrough ustiga qo'shiladi).
async function switchTerm(req, env) {
  const b = await req.json().catch(() => ({}));
  const o = await ownerClub(b);
  if (o.err) return o.err;
  const { code, ci } = o;
  const months = Number(b.months) || 0;
  if (![1, 3, 6, 12].includes(months)) return json({ error: 'bad months' }, 400);
  // paket: hozirgi maxTables va haqiqiy stollar sonidan kattasi
  const need = Math.max(ci.tables, Number(ci.club.maxTables) || 0);
  const tier = (TIER_DEFS.find(t => need <= t[0]) || [0])[0];
  if (!tier) return json({ error: 'too many tables' }, 400);
  const ci2 = Object.assign({}, ci, { tier });
  const prod = findProduct(await listProducts(env), tier, months);
  if (!prod) return json({ error: 'plan not found' }, 404);
  if (ci.club.subId) {
    const sr = await polar(env, 'GET', '/v1/subscriptions/' + encodeURIComponent(ci.club.subId));
    if (sr.ok && (sr.j.status === 'active' || sr.j.status === 'trialing')) {
      const rv = await polar(env, 'DELETE', '/v1/subscriptions/' + encodeURIComponent(ci.club.subId));
      if (!rv.ok) return json({ error: 'polar revoke', status: rv.status, detail: rv.j }, 502);
    }
  }
  const r = await makeCheckout(env, code, ci2, months, b.email);
  if (r.err) return r.err;
  return json({ url: r.url, tier, months });
}

// Bir martalik: barcha mahsulotlarni Polar'da yaratadi (yo'q bo'lganlarini). Kalit: SETUP_KEY
async function setup(req, env, url) {
  if (!env.SETUP_KEY || url.searchParams.get('key') !== env.SETUP_KEY) return json({ error: 'forbidden' }, 403);
  const have = await listProducts(env);
  const report = [];
  for (const [maxT, monthly] of TIER_DEFS) {
    const lo = TIER_DEFS[TIER_DEFS.indexOf(TIER_DEFS.find(t => t[0] === maxT)) - 1];
    const from = lo ? lo[0] + 1 : 1;
    for (const [months, disc] of DURATIONS) {
      if (findProduct(have, maxT, months)) { report.push(`bor: ${maxT}/${months}`); continue; }
      const amount = planAmount(monthly, months, disc);
      const body = {
        name: `PlayHour ${from}-${maxT} tables, ${months} mo`,
        recurring_interval: months === 12 ? 'year' : 'month',
        recurring_interval_count: months === 12 ? 1 : months,
        prices: [{ amount_type: 'fixed', price_amount: amount, price_currency: 'usd' }],
        metadata: { tier: maxT, months },
      };
      const r = await polar(env, 'POST', '/v1/products/', body);
      report.push(r.ok ? `yaratildi: ${maxT}/${months} $${(amount / 100).toFixed(2)}` : `XATO ${maxT}/${months}: ${r.status} ${JSON.stringify(r.j).slice(0, 200)}`);
    }
  }
  return json({ report });
}

async function hmacB64(keyBytes, msg) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
  let s = ''; for (const c of mac) s += String.fromCharCode(c);
  return btoa(s);
}
function b64Bytes(s) { try { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; } catch (e) { return null; } }
async function verifySig(env, raw, h) {
  const id = h.get('webhook-id'), ts = h.get('webhook-timestamp'), sig = h.get('webhook-signature');
  if (!id || !ts || !sig) return 'headers yo\'q';
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return 'vaqt farqi';
  const sec = String(env.POLAR_WEBHOOK_SECRET || '').trim();
  if (!sec) return 'secret yo\'q (POLAR_WEBHOOK_SECRET topilmadi)';
  const cands = [new TextEncoder().encode(sec)];
  const stripped = sec.replace(/^whsec_/, '');
  const d = b64Bytes(stripped); if (d) cands.push(d);
  const msg = `${id}.${ts}.${raw}`;
  const given = sig.split(' ').map(p => p.split(',')[1]);
  for (const k of cands) { const e = await hmacB64(k, msg); if (given.includes(e)) return true; }
  return 'imzo mos emas (secret uzunligi ' + sec.length + ')';
}

let fbTok = null, fbExp = 0;
async function fbToken(env) {
  if (fbTok && Date.now() < fbExp) return fbTok;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + FB_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: env.FB_BOT_EMAIL, password: env.FB_BOT_PASSWORD, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('firebase login: ' + JSON.stringify(j.error || j));
  fbTok = j.idToken; fbExp = Date.now() + 50 * 60 * 1000;
  return fbTok;
}

async function webhook(req, env) {
  const raw = await req.text();
  const vs = await verifySig(env, raw, req.headers);
  if (vs !== true) return new Response('bad signature: ' + vs, { status: 401 });
  const ev = JSON.parse(raw);
  const type = ev.type, d = ev.data || {};
  // Faqat bitta to'lovga bitta marta ishlaymiz: order.created (to'langan)
  if (type !== 'order.created' && type !== 'order.paid') return json({ ok: true, ignored: type });
  if (!(d.paid === true || d.status === 'paid')) return json({ ok: true, ignored: 'not paid' });
  if (d.billing_reason !== 'subscription_create' && d.billing_reason !== 'subscription_cycle') return json({ ok: true, ignored: d.billing_reason });
  const sub = d.subscription || {};
  const meta = Object.assign({}, d.metadata || {}, sub.metadata || {});
  const code = String(meta.club_code || '');
  if (!/^[A-Za-z0-9-]{4,24}$/.test(code)) return json({ ok: true, ignored: 'no club_code' });
  const start = Date.parse(sub.current_period_start), end = Date.parse(sub.current_period_end);
  if (!start || !end || end <= start) return json({ ok: true, ignored: 'no period' });
  const tok = await fbToken(env);
  const base = `${DB}/clubs/${encodeURIComponent(code)}`;
  const cr = await fetch(base + '.json?shallow=false');
  const club = cr.ok ? await cr.json() : null;
  if (!club || !club.status) return json({ ok: true, ignored: 'club missing' });
  if (club.lastOrder === d.id) return json({ ok: true, ignored: 'duplicate' });   // qayta yuborilgan xabar
  const now = Date.now();
  // Qolgan muddat yo'qolmaydi: yangi davr uning ustiga qo'shiladi
  const prev = typeof club.paidThrough === 'number' ? club.paidThrough : (typeof club.paidUntil === 'number' ? club.paidUntil : 0);
  const through = Math.max(prev, now) + (end - start);
  const paidUntil = through;
  const tierMax = Number((d.product && d.product.metadata && d.product.metadata.tier) || LEGACY[d.product_id] || 0);
  // Har maydon alohida yoziladi (Firebase qoidalari maydon bo'yicha). lastOrder eng oxirida: xato bo'lsa Polar qayta yuboradi.
  const writes = [['paidThrough', through], ['subId', d.subscription_id || sub.id || null], ['paidUntil', paidUntil], ['lastOrder', d.id]];
  if (tierMax) writes.unshift(['maxTables', Math.max(tierMax, Number(club.maxTables) || 0)]);   // admin bergan kattaroq limit saqlanadi
  const pm = Number(d.product && d.product.metadata && d.product.metadata.months) || 0;
  if (pm) writes.unshift(['planMonths', pm]);
  for (const [k, v] of writes) {
    if (v === null) continue;
    const w = await fetch(`${base}/${k}.json?auth=${encodeURIComponent(tok)}`, { method: 'PUT', body: JSON.stringify(v) });
    if (!w.ok) throw new Error('firebase write ' + k + ' ' + w.status);
  }
  return json({ ok: true, code, paidUntil });
}


// ---- Telegram bot: mijoz -> bot -> sizga; sizning "Reply" javobingiz -> bot -> mijozga ----
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json().catch(() => ({}));
}
const TG_ACK = {
  uz: "✅ Xabaringiz qabul qilindi. Tez orada javob beramiz.",
  ru: "✅ Сообщение получено. Скоро ответим.",
  en: "✅ Message received. We will reply soon.",
};
const TG_HELLO = {
  uz: "👋 Salom! Bu PlayHour yordam xizmati.\n\nQuyidagi tugmalardan mavzuni tanlang yoki savolingizni shu yerga yozing: operator javob beradi.",
  ru: "👋 Здравствуйте! Это поддержка PlayHour.\n\nВыберите тему кнопкой ниже или напишите вопрос сюда — оператор ответит.",
  en: "👋 Hello! This is PlayHour support.\n\nPick a topic below or write your question here — an operator will reply.",
};
const TG_MENU = {
  uz: [['price', "💰 Narxlar"], ['pay', "💳 To'lov qanday qilinadi"], ['pass', "🔑 Parolni tiklash"], ['tables', "🎱 Stol qo'shish / paket"], ['cancel', "❌ Obunani bekor qilish"], ['human', "👤 Operator bilan gaplashish"]],
  ru: [['price', "💰 Цены"], ['pay', "💳 Как оплатить"], ['pass', "🔑 Восстановить пароль"], ['tables', "🎱 Добавить столы / пакет"], ['cancel', "❌ Отменить подписку"], ['human', "👤 Связаться с оператором"]],
  en: [['price', "💰 Pricing"], ['pay', "💳 How to pay"], ['pass', "🔑 Reset password"], ['tables', "🎱 Add tables / plan"], ['cancel', "❌ Cancel subscription"], ['human', "👤 Talk to an operator"]],
};
const TG_FAQ = {
  uz: {
    price: "💰 Narxlar\n\n14 kun BEPUL sinov (karta shart emas).\nKeyin oyiga:\n1–5 stol — $5.99\n6–10 — $11.99\n11–15 — $17.99\n16–20 — $23.99\n21–25 — $29.99\n26–30 — $35.99\n31–35 — $41.99\n36–40 — $47.99\n41–45 — $53.99\n46–50 — $59.99\n\nUzoqroq muddatga chegirma: 3 oy −5%, 6 oy −10%, 1 yil −20%.",
    pay: "💳 To'lov\n\nIlovada: Sozlamalar → «To'lash». Muddatni (1, 3, 6 yoki 12 oy) tanlang va karta bilan to'lang. Obuna har oy avtomatik yangilanadi, istalgan vaqtda bekor qilish mumkin.",
    pass: "🔑 Parolni tiklash\n\nKirish ekranida «Parolni unutdim» ni bosing, emailingizni kiriting. Xatdagi havola orqali yangi parol yarating. Xat kelmasa, Spam papkasini tekshiring.",
    tables: "🎱 Stollar\n\nSozlamalar → stollar soni. Paketingizdan oshib ketsa, ilova paketni yangilashni taklif qiladi, farqi kartangizdan darhol yechiladi.",
    cancel: "❌ Bekor qilish\n\nSozlamalar → «To'lash» → «Obunani boshqarish» → bekor qilish. To'langan muddat oxirigacha ilova ishlayveradi.",
    human: "👤 Savolingizni shu yerga yozing (rasm ham yuborishingiz mumkin). Operator imkon qadar tez javob beradi.",
  },
  ru: {
    price: "💰 Цены\n\n14 дней БЕСПЛАТНО (карта не нужна).\nДалее в месяц:\n1–5 столов — $5.99\n6–10 — $11.99\n11–15 — $17.99\n16–20 — $23.99\n21–25 — $29.99\n26–30 — $35.99\n31–35 — $41.99\n36–40 — $47.99\n41–45 — $53.99\n46–50 — $59.99\n\nСкидки: 3 мес −5%, 6 мес −10%, 1 год −20%.",
    pay: "💳 Оплата\n\nВ приложении: Настройки → «Оплатить». Выберите срок (1, 3, 6 или 12 мес.) и оплатите картой. Подписка продлевается автоматически каждый месяц, отменить можно в любой момент.",
    pass: "🔑 Восстановление пароля\n\nНа экране входа нажмите «Забыли пароль», введите email и создайте новый пароль по ссылке из письма. Если письма нет, проверьте папку «Спам».",
    tables: "🎱 Столы\n\nНастройки → количество столов. Если превысите пакет, приложение предложит обновить пакет — разница спишется с карты сразу.",
    cancel: "❌ Отмена\n\nНастройки → «Оплатить» → «Управление подпиской» → отмена. Приложение работает до конца оплаченного срока.",
    human: "👤 Напишите вопрос сюда (можно прислать фото). Оператор ответит как можно скорее.",
  },
  en: {
    price: "💰 Pricing\n\n14 days FREE trial (no card needed).\nThen per month:\n1–5 tables — $5.99\n6–10 — $11.99\n11–15 — $17.99\n16–20 — $23.99\n21–25 — $29.99\n26–30 — $35.99\n31–35 — $41.99\n36–40 — $47.99\n41–45 — $53.99\n46–50 — $59.99\n\nDiscounts: 3 months −5%, 6 months −10%, 1 year −20%.",
    pay: "💳 Payment\n\nIn the app: Settings → «Pay». Choose a term (1, 3, 6 or 12 months) and pay by card. The subscription renews automatically each month; cancel any time.",
    pass: "🔑 Reset password\n\nOn the sign-in screen tap «Forgot password», enter your email and create a new password via the link in the email. If it doesn't arrive, check Spam.",
    tables: "🎱 Tables\n\nSettings → number of tables. If you exceed your plan, the app offers an upgrade and the difference is charged to your card right away.",
    cancel: "❌ Cancel\n\nSettings → «Pay» → «Manage subscription» → cancel. The app keeps working until the end of the paid period.",
    human: "👤 Write your question here (photos are fine). An operator will reply as soon as possible.",
  },
};
function tgLang(from) { const lc = String((from && from.language_code) || 'en').slice(0, 2); return lc === 'uz' || lc === 'ru' ? lc : 'en'; }
function tgKeyboard(lang) { return { inline_keyboard: TG_MENU[lang].map(([k, t]) => [{ text: t, callback_data: 'faq:' + k }]) }; }
async function tgWebhook(req, env) {
  if (!env.TG_SECRET || req.headers.get('x-telegram-bot-api-secret-token') !== env.TG_SECRET) return new Response('forbidden', { status: 403 });
  const up = await req.json().catch(() => ({}));
  if (up.callback_query) {
    const cq = up.callback_query;
    const lang = tgLang(cq.from);
    const key = String(cq.data || '').replace(/^faq:/, '');
    const text = (TG_FAQ[lang] || TG_FAQ.en)[key];
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    if (text && cq.message && cq.message.chat) await tg(env, 'sendMessage', { chat_id: cq.message.chat.id, text, reply_markup: key === 'human' ? undefined : tgKeyboard(lang) });
    return json({ ok: true });
  }
  const m = up.message;
  if (!m || !m.chat || m.chat.type !== 'private') return json({ ok: true });
  const chatId = String(m.chat.id);
  const admin = String(env.ADMIN_CHAT_ID || '');
  if (chatId === admin) {
    // Sizning javobingiz: faqat "Reply" qilingan xabarga
    const rt = m.reply_to_message && (m.reply_to_message.text || m.reply_to_message.caption);
    const mm = rt && /#id(\d+)/.exec(rt);
    if (!mm) { await tg(env, 'sendMessage', { chat_id: chatId, text: "Javob berish uchun mijoz xabariga \"Reply\" (javob) qiling." }); return json({ ok: true }); }
    await tg(env, 'copyMessage', { chat_id: mm[1], from_chat_id: chatId, message_id: m.message_id });
    return json({ ok: true });
  }
  const lang = tgLang(m.from);
  const text = typeof m.text === 'string' ? m.text : '';
  const start = /^\/start(?:\s+(\S+))?/.exec(text);
  const who = [m.from && m.from.first_name, m.from && m.from.last_name].filter(Boolean).join(' ') + (m.from && m.from.username ? ' @' + m.from.username : '');
  const club = start && start[1] ? '\nKlub kodi: ' + start[1].slice(0, 30) : '';
  const head = `👤 ${who || 'Mijoz'}${club}\n#id${chatId}`;
  if (/^\/(help|menu)\b/.test(text)) { await tg(env, 'sendMessage', { chat_id: chatId, text: TG_HELLO[lang], reply_markup: tgKeyboard(lang) }); return json({ ok: true }); }
  if (start) {
    await tg(env, 'sendMessage', { chat_id: chatId, text: TG_HELLO[lang], reply_markup: tgKeyboard(lang) });
    await tg(env, 'sendMessage', { chat_id: admin, text: head + '\n(botni ochdi)' });
    return json({ ok: true });
  }
  if (text) await tg(env, 'sendMessage', { chat_id: admin, text: head + '\n\n' + text.slice(0, 3000) });
  else { await tg(env, 'sendMessage', { chat_id: admin, text: head + '\n(rasm/fayl quyida)' }); await tg(env, 'copyMessage', { chat_id: admin, from_chat_id: chatId, message_id: m.message_id }); }
  await tg(env, 'sendMessage', { chat_id: chatId, text: TG_ACK[lang] });
  return json({ ok: true });
}
async function tgSetup(req, env, url) {
  if (!env.SETUP_KEY || url.searchParams.get('key') !== env.SETUP_KEY) return json({ error: 'forbidden' }, 403);
  const out = {};
  out.webhook = await tg(env, 'setWebhook', { url: url.origin + '/tg', secret_token: env.TG_SECRET, allowed_updates: ['message', 'callback_query'] });
  const D = {
    '': ["PlayHour yordam xizmati: bilyard, PlayStation va o'yin klublari uchun taymer va hisob-kitob ilovasi. Savolingizni yozing, tez orada javob beramiz.", 'PlayHour support', 'Support for the PlayHour club timer & billing app. Write your question and we will reply soon.'],
    uz: ["PlayHour yordam xizmati: bilyard, PlayStation va o'yin klublari uchun taymer va hisob-kitob ilovasi. Savolingizni yozing, tez orada javob beramiz.", "PlayHour yordam xizmati", ''],
    ru: ["Поддержка PlayHour: приложение-таймер и учёт для бильярдных, PlayStation и игровых клубов. Напишите вопрос — скоро ответим.", "Поддержка PlayHour", ''],
  };
  for (const [lc, v] of Object.entries(D)) {
    const base = lc ? { language_code: lc } : {};
    const desc = lc === '' ? v[2] : v[0];
    out['desc' + lc] = (await tg(env, 'setMyDescription', { ...base, description: desc })).ok;
    out['short' + lc] = (await tg(env, 'setMyShortDescription', { ...base, short_description: lc === '' ? v[1] : v[1] })).ok;
  }
  const cmds = { '': [['start', 'Start / Menu'], ['help', 'Help']], uz: [['start', 'Boshlash / Menyu'], ['help', 'Yordam']], ru: [['start', 'Начать / Меню'], ['help', 'Помощь']] };
  for (const [lc, c] of Object.entries(cmds)) out['cmd' + lc] = (await tg(env, 'setMyCommands', { ...(lc ? { language_code: lc } : {}), commands: c.map(([command, description]) => ({ command, description })) })).ok;
  return json(out);
}
