// PlayHour to'lov serveri (Cloudflare Worker)
// Sirlar (Secrets): POLAR_TOKEN, POLAR_WEBHOOK_SECRET, FB_BOT_EMAIL, FB_BOT_PASSWORD
// Oddiy o'zgaruvchilar (Variables): POLAR_API (https://sandbox-api.polar.sh yoki https://api.polar.sh)
const DB = 'https://bilyard-pro-default-rtdb.europe-west1.firebasedatabase.app';
const FB_KEY = 'AIzaSyCNmmb43jKVwFPBV2nHG01xInXqV1YMkus';
const ORIGIN = 'https://janobali.github.io';
const SUCCESS_URL = 'https://janobali.github.io/Bilyard-app/?paid=1';
// Paketlar: [eng ko'p stol, bir oylik narx (sent)]
const TIER_DEFS = [[5, 599], [10, 1199], [15, 1799], [20, 2399]];
// Muddatlar: [oy, chegirma %]
const DURATIONS = [[1, 0], [3, 5], [6, 10], [12, 20]];
// Eski (sinov) mahsulotlar: faqat maxTables ni aniqlash uchun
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
      if (url.pathname === '/plans' && req.method === 'POST') return await plans(req, env);
      if (url.pathname === '/setup') return await setup(req, env, url);
      if (url.pathname === '/webhook' && req.method === 'POST') return await webhook(req, env);
      if (url.pathname === '/') return new Response('PlayHour pay OK');
    } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
    return json({ error: 'not found' }, 404);
  },
};

async function polar(env, method, path, body) {
  const r = await fetch(env.POLAR_API + path, { method, headers: { Authorization: 'Bearer ' + env.POLAR_TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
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
async function plans(req, env) {
  const b = await req.json().catch(() => ({}));
  const ci = await clubInfo(String(b.code || ''));
  if (!ci) return json({ error: 'club not found' }, 404);
  if (!ci.tier) return json({ error: 'too many tables', tables: ci.tables }, 400);
  const products = await listProducts(env);
  const options = [];
  for (const [months, disc] of DURATIONS) {
    const p = findProduct(products, ci.tier, months);
    const pr = p && (p.prices || [])[0];
    if (pr && typeof pr.price_amount === 'number') options.push({ months, amount: pr.price_amount, discount: disc });
  }
  return json({ tables: ci.tables, tier: ci.tier, options, active: !!ci.club.subId });
}

async function checkout(req, env) {
  const b = await req.json().catch(() => ({}));
  const code = String(b.code || '');
  const months = Number(b.months) || 1;
  const ci = await clubInfo(code);
  if (!ci) return json({ error: 'club not found' }, 404);
  if (!ci.tier) return json({ error: 'too many tables', tables: ci.tables }, 400);
  const prod = findProduct(await listProducts(env), ci.tier, months);
  if (!prod) return json({ error: 'plan not found', tier: ci.tier, months }, 404);
  const body = { products: [prod.id], success_url: SUCCESS_URL, metadata: { club_code: code } };
  if (typeof b.email === 'string' && /^\S+@\S+\.\S+$/.test(b.email)) body.customer_email = b.email;
  const pr = await polar(env, 'POST', '/v1/checkouts/', body);
  if (!pr.ok || !pr.j.url) return json({ error: 'polar', detail: pr.j }, 502);
  return json({ url: pr.j.url, tables: ci.tables, tier: ci.tier, months });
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
  const paidUntil = through + 86400000;   // 1 kun ortiqcha (to'lov kechikishi uchun), keyingi qo'shishda hisobga olinmaydi
  const tierMax = Number((d.product && d.product.metadata && d.product.metadata.tier) || LEGACY[d.product_id] || 0);
  // Har maydon alohida yoziladi (Firebase qoidalari maydon bo'yicha). lastOrder eng oxirida: xato bo'lsa Polar qayta yuboradi.
  const writes = [['paidThrough', through], ['subId', d.subscription_id || sub.id || null], ['paidUntil', paidUntil], ['lastOrder', d.id]];
  if (tierMax) writes.unshift(['maxTables', tierMax]);
  for (const [k, v] of writes) {
    if (v === null) continue;
    const w = await fetch(`${base}/${k}.json?auth=${encodeURIComponent(tok)}`, { method: 'PUT', body: JSON.stringify(v) });
    if (!w.ok) throw new Error('firebase write ' + k + ' ' + w.status);
  }
  return json({ ok: true, code, paidUntil });
}
