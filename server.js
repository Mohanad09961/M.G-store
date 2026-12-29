const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, "public");
const DB_PATH = path.join(__dirname, "db.json");

// لا تكتب كلمة السر هنا أبداً — ضعها في Render > Environment
const ADMIN_PASS = process.env.ADMIN_PASS || "";
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, "");
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const SESSION_SECRET = process.env.SESSION_SECRET || UPSTASH_TOKEN || crypto.randomBytes(32).toString("hex");
const DB_KEY = "mgstore:db";
const VER_KEY = "mgstore:ver";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const G2BULK_BASE_URL = (process.env.G2BULK_BASE_URL || "https://api.g2bulk.com").replace(/\/+$/, "");
const G2BULK_API_KEY = process.env.G2BULK_API_KEY || "";

// ===== Donaport: مزود فري فاير فقط =====
const DONAPORT_BASE_URL = (process.env.DONAPORT_BASE_URL || "https://donaport.com/api/v1").replace(/\/+$/, "");
// مفتاح Donaport التجريبي (dk_test_) بيرجع "تم" بدون شحن حقيقي، فممنوع على الموقع
const DP_TEST_KEY = Boolean(process.env.RENDER) && /^dk_test_/.test(process.env.DONAPORT_API_KEY || "");
const DONAPORT_API_KEY = DP_TEST_KEY ? "" : process.env.DONAPORT_API_KEY || "";
const DP_GROUP = "d:freefire-mena"; // الشرق الأوسط (السيرفر الأساسي)
const isDp = (id) => String(id).startsWith("d:freefire-"); // كل سيرفرات Donaport
const DP_REGION = new RegExp(process.env.DONAPORT_REGION || "mena|middle[ _-]?east|north africa", "i");

// ===== إشعارات تلغرام لصاحب المتجر: التوكن ورقم المحادثة من Render > Environment =====
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TG_CHAT = (process.env.TELEGRAM_CHAT_ID || "").trim();
const TG_BASE = process.env.TELEGRAM_API_URL || "https://api.telegram.org";
// ما منستنى الرد: إذا تلغرام تعطل، الشراء والإيداع بيكملوا عادي
function notify(message) {
  if (!TG_TOKEN || !TG_CHAT) return;
  fetch(`${TG_BASE}/bot${TG_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TG_CHAT, text: message }),
    signal: AbortSignal.timeout(10000)
  }).then((r) => { if (!r.ok) console.error("Telegram:", r.status); }, (err) => console.error("Telegram:", err.name));
}

const SHAMCASH_ADDRESS = "eea0e19846534af31fec90feae6da7bb";

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin",
    "Strict-Transport-Security": "max-age=31536000",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  });
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "100kb" }));
app.use(express.static(PUBLIC_DIR));

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), s, 64).toString("hex");
  return `${s}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, key] = stored.split(":");
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(key, "hex");
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

// ===== الكتالوج: كل ما هو موجود عند G2Bulk، وفقط ما هو موجود =====
const DEFAULT_MARGIN = 4; // % ربح فوق الكلفة
const ceil2 = (x) => Math.ceil(x * 100 - 1e-7) / 100;
const autoPrice = (cost, margin) => ceil2(cost * (1 + margin / 100));
const SECTIONS = [
  { id: "games", name: "قسم الألعاب" },
  { id: "apps", name: "قسم شحن التطبيقات" },
  { id: "ai", name: "أدوات الذكاء الاصطناعي" },
  { id: "cards", name: "بطاقات رقمية" }
];
const AI_RE = /chatgpt|openai|claude|anthropic|gemini|midjourney|perplexity|cursor|copilot|\bgrok\b|elevenlabs|runway/i;
const APP_GAME_RE = /telegram|bigo|\bimo\b|likee|poppo|tiktok|\blive\b|chat/i;
const APP_CARD_RE = /telegram|discord|twitch|tango|\bimo\b|yalla live|exitlag|tiktok|spotify|youtube/i;
const POPULAR = [/free ?fire.*middle east/i, /^pubg mobile$/i, /^mobile legends$/i, /free ?fire/i];
const rank = (g) => { const i = POPULAR.findIndex((re) => re.test(g.name)); return i < 0 ? POPULAR.length : i; };

let cat = { groups: [], syncedAt: null };
let byId = new Map();
function setCatalog(next) {
  next.groups.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  cat = next;
  byId = new Map(cat.groups.flatMap((group) => group.packages.map((item) => [item.id, { group, item }])));
}

// لكل مزود نسبة ربح لحاله
const marginOf = (db, id) => (String(id).startsWith("d:") && db.dpMargin) || db.margin;

// السعر: اليدوي إذا كان فوق الكلفة، وإلا الكلفة + نسبة الربح
function priceOf(db, item) {
  const manual = Number(db.manual[item.id] || 0);
  return manual > item.cost ? manual : autoPrice(item.cost, marginOf(db, item.id));
}
// ===== المناسب لسوريا فقط: الشرق الأوسط أو عالمي، ومتوفر بالمخزون =====
// نسخ وبطاقات بلدان ومناطق تانية بتنخفى تلقائياً (والأدمن بيقدر يظهرها)
const FOREIGN_WORDS = /\b(usa?\b|united states|united kingdom|united arab|emirates|uae|saudi|ksa|turkey|turkiye|brazil|latam|europe|indonesia|malaysia|singapore|philippines|thailand|vietnam|cambodia|taiwan|hong ?kong|japan|korea|china|india|russia|cis|bangladesh|pakistan|mexico|south africa|americas?|asia|sea|sgmy|garena|egypt|kuwait|qatar|bahrain|oman|lebanon|jordan|iraq|canada|australia|germany|france|italy|spain|poland|argentina|colombia|chile|peru)\b/i;
const FOREIGN_CODES = /\b(ID|PH|SG|MY|KR|US|UK|TH|VN|BR|TW|JP|RU|TR|IN|EU|SA|AE|IDR|INR|BRL|MXN|SAR|AED|MYR|THB|VND|TWD|HKD|SGD|KRW|ZAR|PHP|TRY|EUR|GBP)\b/;
const MENA_RE = /middle[\s_-]?east|\bmena\b/i;
const baseName = (name) => name.replace(MENA_RE, "").replace(/[()\-]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

function fitsSyria(group, item, ffSource) {
  const text = group.kind === "voucher" ? `${group.name} ${item.name}` : group.name;
  // إذا فري فاير متوفر من Donaport منخفي نسخة G2Bulk (الأدمن بيقدر يظهرها)
  if (DONAPORT_API_KEY && ffSource !== "g2" && group.id !== DP_GROUP && group.kind === "topup" && /free ?fire/i.test(text) && MENA_RE.test(text)
      && cat.groups.some((g) => g.id === DP_GROUP)) return false;
  if (MENA_RE.test(text)) return true;
  if (FOREIGN_WORDS.test(text) || FOREIGN_CODES.test(text)) return false;
  if (/free ?fire/i.test(text) && group.kind === "topup") return false; // حسابات سوريا على سيرفر الميدل ايست
  if (/mobile legends (exclusive|special)/i.test(text)) return false;
  if (/valorant riot \d+\$/i.test(item.name)) return false; // بطاقات أمريكية
  // إذا في نسخة MENA من نفس اللعبة منعرضها هي بس
  return !(group.kind === "topup" && cat.groups.some((g) => g !== group && MENA_RE.test(g.name) && baseName(g.name) === baseName(group.name)));
}

function sellable(db, group) {
  if (group.id === DP_GROUP && db.ffSource === "g2") return [];
  if (!(isDp(group.id) ? DONAPORT_API_KEY : G2BULK_API_KEY) || db.hidden[group.id] === true) return [];
  return group.packages.filter((item) => item.stock !== 0 && (db.hidden[group.id] === false || fitsSyria(group, item, db.ffSource)));
}
const visibleGroups = (db) => cat.groups.map((g) => ({ ...g, packages: sellable(db, g) })).filter((g) => g.packages.length);
const findItem = (db, id) => {
  const found = byId.get(String(id));
  return found && sellable(db, found.group).includes(found.item) ? found : null;
};

function defaultDb() {
  return { rate: Number(process.env.SYP_RATE) || 0, users: [], depositRequests: [], orders: [] };
}

// ===== التخزين: Upstash Redis (دائم) — وملف db.json للتجربة على جهازك فقط =====
let cache = null;
let queue = Promise.resolve();

async function redis(command) {
  const resp = await fetch(UPSTASH_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(10000)
  });
  const json = await resp.json();
  if (!resp.ok || json.error) throw new Error("Upstash: " + (json.error || resp.status));
  return json.result;
}

function normalize(data) {
  return {
    manual: data.manual && typeof data.manual === "object" ? data.manual : {},
    margin: Number(data.margin) >= 1 ? Number(data.margin) : DEFAULT_MARGIN,
    hidden: data.hidden || {},
    dpMargin: Number(data.dpMargin) >= 1 ? Number(data.dpMargin) : null,
    ffSource: data.ffSource === "g2" ? "g2" : "dp", // من وين بينشحن فري فاير
    codes: data.codes || {}, // أكواد قديمة محفوظة، لا تحذف
    rate: Number(data.rate) > 0 ? Number(data.rate) : defaultDb().rate,
    users: Array.isArray(data.users) ? data.users : [],
    depositRequests: Array.isArray(data.depositRequests) ? data.depositRequests : [],
    orders: Array.isArray(data.orders) ? data.orders : []
  };
}

// الكتالوج بينحفظ بمفتاح لحاله حتى ما تنكتب آلاف الباقات مع كل طلب
const CATALOG_KEY = "mgstore:catalog";
const CATALOG_PATH = path.join(__dirname, "catalog.json");
async function loadCatalog() {
  try {
    const raw = UPSTASH_URL ? await redis(["GET", CATALOG_KEY]) : fs.existsSync(CATALOG_PATH) && fs.readFileSync(CATALOG_PATH, "utf8");
    if (raw) setCatalog(JSON.parse(raw));
  } catch (err) { console.error("catalog:", err.message); }
}
async function saveCatalog() {
  if (UPSTASH_URL) await redis(["SET", CATALOG_KEY, JSON.stringify(cat)]);
  else fs.writeFileSync(CATALOG_PATH, JSON.stringify(cat), "utf8");
}

function readFileDb() {
  if (!fs.existsSync(DB_PATH)) return defaultDb();
  return JSON.parse(fs.readFileSync(DB_PATH, "utf8") || "{}");
}

// بيكتب بس إذا ما حدا غيّر البيانات من بعد ما قريناها
const SAVE_IF_SAME = "if (redis.call('GET',KEYS[2]) or '0') ~= ARGV[2] then return 0 end redis.call('SET',KEYS[1],ARGV[1]) redis.call('INCR',KEYS[2]) return 1";
let version = "0";

async function persist(data) {
  if (!UPSTASH_URL) { fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), "utf8"); return true; }
  const saved = await redis(["EVAL", SAVE_IF_SAME, "2", DB_KEY, VER_KEY, JSON.stringify(data), version]);
  if (saved !== 1) return false;
  version = String(Number(version) + 1);
  return true;
}

async function pull() {
  const [raw, ver] = await redis(["MGET", DB_KEY, VER_KEY]);
  version = ver || "0";
  return raw ? normalize(JSON.parse(raw)) : null;
}

async function loadDb() {
  if (!UPSTASH_URL) {
    if (process.env.RENDER) throw new Error("اضبط UPSTASH_REDIS_REST_URL و UPSTASH_REDIS_REST_TOKEN في Render");
    cache = normalize(readFileDb());
    return;
  }
  cache = await pull();
  if (!cache) {
    cache = normalize(readFileDb());
    if (!(await persist(cache))) cache = await pull();
  }
}

function readDb() {
  return cache;
}

// إذا نسخة تانية من السيرفر غيّرت البيانات (وقت التحديث) منقرا الجديد
function refresh() {
  const run = queue.then(async () => {
    if (UPSTASH_URL && ((await redis(["GET", VER_KEY])) || "0") !== version) cache = (await pull()) || cache;
  });
  queue = run.catch(() => {});
  return run;
}

// كل تعديل ينفذ بالدور، ولا يعتمد إلا بعد حفظه بنجاح
function commit(change) {
  const run = queue.then(async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const draft = structuredClone(cache);
      const result = change(draft);
      if (await persist(draft)) {
        cache = draft;
        return result;
      }
      cache = (await pull()) || cache; // تغيرت من برا: منقرا الجديد ومنعيد
    }
    throw new Error("تعذر حفظ البيانات");
  });
  queue = run.catch(() => {});
  return run;
}

// ===== الجلسات: توكن موقّع بدل اسم المستخدم =====
function sign(payload) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
}

function createToken(user) {
  const payload = Buffer.from(JSON.stringify({ u: user.id, c: user.createdAt, v: user.sv || 0, e: Date.now() + 30 * 24 * 3600 * 1000 })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// أي قيمة غير نص أو رقم بتنحسب فاضية
const text = (v) => (typeof v === "string" || typeof v === "number" ? String(v) : "");

function userFromToken(db, token) {
  const [payload, sig] = text(token).split(".");
  if (!payload || !sig || !safeEqual(sig, sign(payload))) return null;
  const { u, c, v, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (Date.now() > e) return null;
  // v = رقم الجلسة: كل ما زاد بتبطل كل التوكنات القديمة
  return db.users.find((x) => x.id === u && x.createdAt === c && (x.sv || 0) === (v || 0)) || null;
}

const endSessions = (user) => { user.sv = (user.sv || 0) + 1; };

function session(user) {
  return { ...safeUser(user), id: createToken(user) };
}

function clean(value, max) {
  return String(typeof value === "string" || typeof value === "number" ? value : "").replace(/[<>"'`&\\]/g, "").trim().slice(0, max);
}

// حماية من تخمين كلمات السر
const hits = new Map();
setInterval(() => {
  for (const [key, h] of hits) if (Date.now() > h.reset) hits.delete(key);
}, 10 * 60 * 1000).unref();
function limit(max) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.route.path}`;
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now > h.reset) h = { count: 0, reset: now + 10 * 60 * 1000 };
    hits.set(key, h);
    if (++h.count > max) return res.status(429).json({ error: "محاولات كثيرة، انتظر 10 دقائق" });
    next();
  };
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// اللي بيوصل للزبون: بدون بيانات المزود ولا الملاحظات الداخلية
function publicOrder({ g2, note, userId, claim, sentAt, ...order }) {
  return order;
}

function safeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    contact: user.contact || "",
    provider: user.provider || "local",
    balance: Number(user.balance || 0),
    createdAt: user.createdAt
  };
}

const adminFails = new Map();
function checkAdminPass(req, res, next) {
  const now = Date.now();
  let f = adminFails.get(req.ip);
  if (!f || now > f.reset) f = { count: 0, reset: now + 10 * 60 * 1000 };
  if (f.count >= 10) return res.status(429).json({ error: "محاولات كثيرة، انتظر 10 دقائق" });
  if (!ADMIN_PASS || !safeEqual(req.headers["x-admin-pass"] || "", ADMIN_PASS)) {
    f.count++;
    adminFails.set(req.ip, f);
    return res.status(401).json({ error: "كلمة مرور الأدمن غير صحيحة" });
  }
  next();
}

async function verifyGoogleCredential(credential) {
  if (!credential) throw new Error("رمز غوغل مفقود");
  const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!resp.ok) throw new Error("فشل التحقق من حساب غوغل");
  const payload = await resp.json();
  if (GOOGLE_CLIENT_ID && payload.aud !== GOOGLE_CLIENT_ID) {
    throw new Error("معرف عميل غوغل غير مطابق");
  }
  if (!payload.sub) throw new Error("بيانات حساب غوغل غير مكتملة");
  return payload;
}

// ===== G2Bulk =====
async function g2(pathname, { body, headers, tries = 0 } = {}) {
  const resp = await fetch(G2BULK_BASE_URL + pathname, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", "X-API-Key": G2BULK_API_KEY, ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  if (resp.status === 429 && tries < 4) {
    const wait = Math.min(30, Number(resp.headers.get("retry-after")) || 2 ** tries);
    await new Promise((r) => setTimeout(r, wait * 1000));
    return g2(pathname, { body, headers, tries: tries + 1 });
  }
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.success === false) {
    const e = new Error(String(json.message || json.detail?.message || `G2Bulk ${resp.status}`).slice(0, 200));
    e.code = resp.status;
    throw e;
  }
  return json;
}

// ===== Donaport =====
async function dp(pathname, body) {
  const resp = await fetch(DONAPORT_BASE_URL + pathname, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", "X-API-Key": DONAPORT_API_KEY },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60000)
  });
  const json = await resp.json().catch(() => null);
  if (!resp.ok || !json) {
    const e = new Error(String(json?.error?.message || `Donaport ${resp.status}`).slice(0, 200));
    e.code = resp.status;
    e.reason = json?.error?.code;
    throw e;
  }
  return json;
}

// اسم الباقة للزبون: "100 جوهرة" بدل اسم المزود
function dpName(x) {
  const raw = String(x.name_en || x.name).replace(/donaport/ig, "").trim();
  const gems = raw.match(/^([\d,. ]+)(?:\([\d,.+ ]+\)\s*)?(?:diamonds?)?$/i) || raw.match(/^([\d,]+)[^a-z]*diamonds?\b/i) || raw.match(/diamonds?\D*?([\d,]+)$/i);
  return gems ? `${gems[1].trim()} جوهرة` : raw;
}

let dpCache = { at: 0, list: [] };
async function dpProducts() {
  if (Date.now() - dpCache.at > 30000) {
    const json = await dp("/products");
    dpCache = { at: Date.now(), list: Array.isArray(json) ? json : json.products || json.data || [] };
  }
  return dpCache.list;
}

async function loadDonaport() {
  dpCache.at = 0;
  const all = await dpProducts();
  const ff = all.filter((x) => x.game === "freefire");
  // مجموعة لكل سيرفر. غير الشرق الأوسط بيضل مخفي لحتى الأدمن يظهره
  const regions = new Map();
  for (const x of ff) {
    const region = String(x.region || "").trim();
    if (!region || !(Number(x.price) > 0)) continue;
    const mena = DP_REGION.test(region);
    const id = mena ? DP_GROUP : "d:freefire-" + region.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    if (!regions.has(id)) {
      regions.set(id, { id, kind: "topup", name: `Free Fire (${mena ? "Middle East" : clean(region, 40)})`, needsServer: false, servers: null, section: "games", image: null, packages: [] });
    }
    regions.get(id).packages.push({ id: "d:" + x.sku, ref: x.sku, name: dpName(x), cost: Number(x.price) });
  }
  if (!regions.size) throw new Error("ما في باقات فري فاير حالياً");
  for (const g of regions.values()) g.packages.sort((a, b) => a.cost - b.cost);
  return [...regions.values()];
}

// ===== المزامنة: سحب كل الألعاب والبطاقات من G2Bulk =====
let syncing = null;
let syncNotes = [];
const SUPPORTED_FIELDS = /^(user_?id|player_?id|server_?id|server)$/i;
function syncG2() {
  if (!G2BULK_API_KEY) return Promise.resolve();
  if (!syncing) syncing = doSync().catch((err) => { syncNotes = ["تعذرت المزامنة: " + err.message]; }).finally(() => { syncing = null; });
  return syncing;
}

async function loadGame(game) {
  const fields = (await g2("/v1/games/fields", { body: { game: game.code } })).info?.fields || [];
  // ألعاب تطلب كلمة سر أو اسم شخصية ما منبيعها
  if (/login/i.test(game.name) || fields.some((f) => !SUPPORTED_FIELDS.test(f))) return null;
  const needsServer = fields.some((f) => /server/i.test(f));
  let servers = null;
  if (needsServer) {
    try { servers = (await g2("/v1/games/servers", { body: { game: game.code } })).servers || null; }
    catch (err) { if (![400, 403, 404].includes(err.code)) throw err; }
  }
  const list = (await g2(`/v1/games/${encodeURIComponent(game.code)}/catalogue`)).catalogues || [];
  const name = String(game.name || game.code).slice(0, 80);
  return {
    id: "g:" + game.code, kind: "topup", code: game.code, name, needsServer, servers,
    section: AI_RE.test(name) ? "ai" : APP_GAME_RE.test(name) ? "apps" : "games",
    image: game.image_url || null,
    packages: list.filter((c) => Number(c.amount) > 0).map((c) => ({ id: `g:${game.code}:${c.name}`, ref: c.name, name: String(c.name), cost: Number(c.amount) }))
  };
}

async function doSync() {
  const notes = [];
  const previous = new Map(cat.groups.map((g) => [g.id, g]));
  const groups = [];

  try {
    const games = (await g2("/v1/games")).games || [];
    let next = 0, failed = 0, skipped = 0;
    const worker = async () => {
      while (next < games.length) {
        const game = games[next++];
        try {
          const group = await loadGame(game);
          if (group) groups.push(group); else skipped++;
        } catch (err) {
          failed++;
          const old = previous.get("g:" + game.code); // نبقي النسخة السابقة
          if (old) groups.push(old);
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    if (failed) notes.push(`${failed} لعبة تعذر تحديثها، جرّب المزامنة مرة ثانية`);
    if (skipped) notes.push(`${skipped} لعبة تحتاج بيانات دخول أو اسم شخصية، ما انضافت`);
  } catch (err) {
    notes.push("تعذر جلب الألعاب: " + err.message);
    groups.push(...cat.groups.filter((g) => g.kind === "topup" && !isDp(g.id)));
  }

  try {
    const products = (await g2("/v1/products")).products || [];
    const cards = new Map();
    for (const x of products) {
      if (!(Number(x.unit_price) > 0)) continue;
      const name = String(x.category_title || "بطاقات أخرى").slice(0, 80);
      const id = "v:" + name;
      if (!cards.has(id)) {
        cards.set(id, { id, kind: "voucher", name, image: x.image_url || null, packages: [],
          section: AI_RE.test(name) ? "ai" : APP_CARD_RE.test(name) ? "apps" : "cards" });
      }
      cards.get(id).packages.push({ id: "v:" + x.id, ref: x.id, name: String(x.title), cost: Number(x.unit_price), stock: Number(x.stock) });
    }
    for (const g of cards.values()) { g.packages.sort((a, b) => a.cost - b.cost); groups.push(g); }
  } catch (err) {
    notes.push("تعذر جلب البطاقات: " + err.message);
    groups.push(...cat.groups.filter((g) => g.kind === "voucher"));
  }

  if (DONAPORT_API_KEY) {
    try { groups.push(...await loadDonaport()); }
    catch (err) {
      notes.push("Donaport: " + err.message);
      groups.push(...cat.groups.filter((g) => isDp(g.id)));
    }
  }
  // نفس صورة واسم فري فاير اللي كانوا قبل (من G2Bulk)
  const mine = groups.find((g) => g.id === DP_GROUP);
  const twin = mine && groups.find((g) => g !== mine && g.kind === "topup" && /free ?fire/i.test(g.name) && MENA_RE.test(g.name));
  if (twin) { mine.name = twin.name; mine.image = twin.image; }

  // مجموعة Donaport القديمة ما لازم تتكرر مع مجموعات G2Bulk المحفوظة
  const unique = [...new Map(groups.map((g) => [g.id, g])).values()];

  setCatalog({ groups: unique, syncedAt: new Date().toISOString() });
  await saveCatalog();
  syncNotes = notes;
}

function refund(db, order) {
  if (order.status === "refunded") return; // ما بيرجع المبلغ مرتين
  const user = db.users.find((u) => u.id === order.userId);
  if (!user) throw new HttpError(404, "المستخدم غير موجود");
  user.balance = Number((Number(user.balance || 0) + Number(order.price)).toFixed(2));
  order.status = "refunded";
  order.refundedAt = new Date().toISOString();
  order.refundAfter = user.balance;
}

const OPEN_SEND = ["sending", "review"]; // نتيجة متأخرة من المورد بتنقبل حتى لو انتقل الطلب للمراجعة

// ما منبعت شي للمورد قبل ما نسجل إنو انبعت. إذا الطلب انسكر أو استرجع، ما بينبعت
async function claim(id) {
  try {
    return await commit((db) => {
      const o = db.orders.find((x) => x.id === id);
      if (!o || o.status !== "sending" || o.sentAt) return false;
      o.sentAt = new Date().toISOString();
      return true;
    });
  } catch (err) {
    console.error("claim:", id, err.message);
    return false; // ما انبعت شي، والفحص الدوري بيرجع المبلغ
  }
}

// المورد ردّ: لازم الرد ينحفظ حتى لو قاعدة البيانات تعثرت
const RETRY_MS = Number(process.env.RETRY_MS) || 2000;
async function record(label, change) {
  for (let i = 0; ; i++) {
    try { return await commit(change); }
    catch (err) {
      if (err.status || i >= 6) { console.error("!! ما انحفظت نتيجة المورد:", label, err.message); throw err; }
      await new Promise((r) => setTimeout(r, RETRY_MS * 2 ** i));
    }
  }
}

// طلبات علقت "قيد الإرسال" (السيرفر وقف بنصها)
const STUCK_MS = Number(process.env.STUCK_MS) || 15 * 60 * 1000;
async function sweepStuck() {
  const old = (o) => o.status === "sending" && Date.now() - Date.parse(o.sentAt || o.createdAt) > STUCK_MS;
  if (!readDb().orders.some(old)) return;
  await commit((db) => {
    for (const o of db.orders.filter(old)) {
      if (o.claim && !o.sentAt) { refund(db, o); o.note = "ما انبعت للمورد وتم استرجاع المبلغ"; }
      else { o.status = "review"; o.note = "توقف السيرفر أثناء الإرسال"; }
    }
  });
}

async function sendToG2Bulk(order) {
  if (!(await claim(order.id))) return;
  let result;
  let posted = false;
  try {
    // لا ترسل طلباً كلفته أعلى من سعر البيع أو لا يمكن معرفة كلفته
    const list = (await g2(`/v1/games/${encodeURIComponent(order.g2.game)}/catalogue`)).catalogues || [];
    const cost = Number(list.find((c) => c.name === order.g2.catalogue)?.amount);
    if (!(cost > 0)) throw new Error("الباقة غير متوفرة عند المورد");
    if (cost >= Number(order.price)) throw new Error("سعر المورد تغير");
    posted = true;
    const json = await g2(`/v1/games/${encodeURIComponent(order.g2.game)}/order`, {
      body: { catalogue_name: order.g2.catalogue, player_id: order.playerId, server_id: order.serverId || undefined, remark: order.id },
      headers: { "X-Idempotency-Key": order.g2.key }
    });
    if (!json.order?.order_id) throw new Error("رد غير مفهوم من G2Bulk");
    result = { status: "processing", orderId: json.order.order_id };
  } catch (err) {
    // ما انشرى شي (قبل الإرسال أو رفض صريح) = استرجاع تلقائي. غير هيك (انقطاع) = مراجعة
    const safe = !posted || [400, 401, 402, 403, 404, 422].includes(err.code);
    result = safe ? { status: "refunded", note: "تعذر الشحن وتم استرجاع المبلغ: " + err.message } : { status: "review", note: err.message };
  }
  await record(`${order.id} ${JSON.stringify(result)}`, (db) => {
    const o = db.orders.find((x) => x.id === order.id);
    if (!o || !OPEN_SEND.includes(o.status)) return;
    if (result.status === "refunded") refund(db, o);
    else o.status = result.status;
    if (result.orderId) o.g2.orderId = result.orderId;
    if (result.note) o.note = result.note;
  });
}

// حالة Donaport: completed / refunded / processing
async function applyDonaport(id, json, from) {
  await record(`${id} Donaport ${json.order_id} ${json.status}`, (db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o || !from.includes(o.status)) return;
    o.g2.orderId = json.order_id;
    if (json.status === "completed") { o.status = "done"; delete o.note; }
    else if (json.status === "refunded") { refund(db, o); o.note = "فشل الشحن عند المزود وتم الاسترجاع تلقائياً"; }
    else o.status = "processing";
  });
}

async function sendToDonaport(order) {
  if (!(await claim(order.id))) return;
  let posted = false, json = null, failure = null;
  try {
    const list = await dpProducts();
    const cost = Number(list.find((x) => x.sku === order.g2.dp)?.price);
    if (!(cost > 0)) throw new Error("الباقة غير متوفرة عند المورد");
    if (cost >= Number(order.price)) throw new Error("سعر المورد تغير");
    posted = true;
    json = await dp("/order", { external_id: order.id, sku: order.g2.dp, uid: order.playerId });
    if (!json.order_id) throw new Error("رد غير مفهوم من Donaport");
  } catch (err) {
    failure = err;
    json = null;
  }
  if (json) return applyDonaport(order.id, json, OPEN_SEND);
  let safe = !posted || [400, 401, 402, 403, 404, 422, 429].includes(failure.code);
  if (!safe) {
    // انقطاع أو خطأ خادم: منسأل المزود إذا الطلب انعمل
    let found = null;
    try { found = await dp(`/order/${order.id}?by=external`); }
    catch (e) { safe = e.code === 404 && ["product_unavailable", "service_unavailable"].includes(failure.reason); }
    if (found) return applyDonaport(order.id, found, OPEN_SEND);
  }
  await record(`${order.id} Donaport failed`, (db) => {
    const o = db.orders.find((x) => x.id === order.id);
    if (!o || !OPEN_SEND.includes(o.status)) return;
    if (safe) { refund(db, o); o.note = "تعذر الشحن وتم استرجاع المبلغ: " + failure.message; }
    else { o.status = "review"; o.note = "تأكد من Donaport: " + failure.message; }
  });
}

// ===== أكواد G2Bulk: لا يُشترى أي كود إلا بعد طلب زبون =====
async function finishVoucher(id, change, label = id) {
  await record(label, (db) => {
    const o = db.orders.find((x) => x.id === id);
    if (o && ["sending", "processing", "review"].includes(o.status)) change(db, o);
  });
}

async function buyVoucher(order) {
  if (!(await claim(order.id))) return;
  const refundIt = (note) => finishVoucher(order.id, (db, o) => { refund(db, o); o.note = note; });
  let product;
  try {
    product = (await g2(`/v1/products/${order.g2.productId}`)).product;
  } catch (err) {
    return refundIt("تعذر الوصول للمورد وتم الاسترجاع");
  }
  // قبل الشراء: لا شيء انخصم من المورد، فالاسترجاع آمن
  if (!(product?.stock >= 1 || product?.stock === -1)) return refundIt("الكود غير متوفر عند المورد وتم الاسترجاع");
  if (!(Number(product.unit_price) > 0 && Number(product.unit_price) < Number(order.price))) return refundIt("سعر المورد تغير وتم الاسترجاع");
  let json, items;
  try {
    json = await g2(`/v1/products/${order.g2.productId}/purchase`, {
      body: { quantity: 1, description: order.id },
      headers: { "X-Idempotency-Key": order.g2.key }
    });
    items = json.delivery_items || [];
    if (!items.length && !json.order_id) throw new Error("رد غير مفهوم من G2Bulk");
  } catch (err) {
    // رفض صريح = لم يتم الشراء. أي شيء آخر (انقطاع/خطأ خادم) = مراجعة يدوية
    if ([400, 401, 402, 403, 404, 422].includes(err.code)) return refundIt("رفض المورد الطلب وتم الاسترجاع");
    return finishVoucher(order.id, (db, o) => { o.status = "review"; o.note = err.message; });
  }
  // انشرى: الحفظ برا الـ try حتى ما يضيع الكود إذا تعثرت قاعدة البيانات
  await finishVoucher(order.id, (db, o) => {
    if (json.order_id) o.g2.orderId = json.order_id;
    if (items.length) { o.deliveredCode = items.join(" | "); o.status = "done"; delete o.note; }
    else o.status = "processing";
  }, `${order.id} G2Bulk ${json.order_id} ${items.join(" | ")}`);
}

async function pollVoucher(order) {
  let json;
  try {
    json = await g2(`/v1/orders/${order.g2.orderId}/delivery`);
  } catch (err) {
    if (err.code !== 410) throw err;
    return finishVoucher(order.id, (db, o) => { o.status = "review"; o.note = "فشل التسليم عند G2Bulk، تأكد من استرجاع المبلغ هناك"; });
  }
  const items = json.delivery_items || [];
  if (items.length) await finishVoucher(order.id, (db, o) => { o.deliveredCode = items.join(" | "); o.status = "done"; });
}

let polling = false;
let reviewAt = 0;
async function pollOrders() {
  if (polling) return;
  polling = true;
  try {
    await refresh().catch((err) => console.error("refresh:", err.message));
    await sweepStuck().catch((err) => console.error("sweep:", err.message));
    if (!(G2BULK_API_KEY || DONAPORT_API_KEY)) return;
    // 20 بكل دورة، بالتناوب حتى ما تنتسى الطلبات القديمة
    const reviews = readDb().orders.filter((o) => o.status === "review" && o.g2?.dp && DONAPORT_API_KEY);
    if (reviewAt >= reviews.length) reviewAt = 0;
    const batch = reviews.slice(reviewAt, reviewAt + 20);
    reviewAt += 20;
    for (const order of batch) {
      try { await applyDonaport(order.id, await dp(`/order/${order.id}?by=external`), ["review"]); }
      catch (err) { if (err.code !== 404) console.error("Donaport review:", order.id, err.message); }
    }
    for (const order of readDb().orders.filter((o) => o.status === "processing" && o.g2?.orderId)) {
      try {
        if (order.g2.dp) { await applyDonaport(order.id, await dp(`/order/${order.g2.orderId}`), ["processing"]); continue; }
        if (order.g2.productId) { await pollVoucher(order); continue; }
        const json = await g2("/v1/games/order/status", { body: { order_id: order.g2.orderId, game: order.g2.game } });
        const status = String(json.order?.status || "").toUpperCase();
        if (status === "REFUNDED" || status === "CANCELLED") {
          await commit((db) => {
            const o = db.orders.find((x) => x.id === order.id);
            if (o?.status === "processing") { o.status = "review"; o.note = `G2Bulk: ${status}، تأكد هناك قبل الاسترجاع`; }
          });
          continue;
        }
        if (status !== "COMPLETED" && status !== "FAILED") continue;
        await commit((db) => {
          const o = db.orders.find((x) => x.id === order.id);
          if (!o || o.status !== "processing") return;
          if (status === "COMPLETED") o.status = "done";
          else { refund(db, o); o.note = "فشل من G2Bulk وتم الاسترجاع تلقائياً"; }
        });
      } catch (err) {
        console.error("G2Bulk status:", order.id, err.message);
      }
    }
  } finally {
    polling = false;
  }
}

app.get("/api/config", (req, res) => {
  res.json({
    googleClientId: GOOGLE_CLIENT_ID,
    googleEnabled: Boolean(GOOGLE_CLIENT_ID)
  });
});

app.get("/admin", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "admin.html"));
});

app.post("/api/auth/register", limit(10), route(async (req, res) => {
  const { username, password, contact } = req.body || {};
  const cleanName = clean(username, 40);
  const cleanPass = text(password);
  if (!cleanName) throw new HttpError(400, "يرجى إدخال اسم المستخدم");
  if (cleanPass.length < 8 || cleanPass.length > 128) throw new HttpError(400, "كلمة المرور يجب أن تكون 8 أحرف على الأقل");
  if (/^(google_|deleted:)|^\.+$/i.test(cleanName)) throw new HttpError(400, "اسم المستخدم غير مسموح");

  const user = await commit((db) => {
    const exists = db.users.some((u) => u.id.toLowerCase() === cleanName.toLowerCase());
    if (exists) throw new HttpError(409, "هذا الاسم مسجل مسبقاً. استخدم تبويب تسجيل الدخول.");
    const created = {
      id: cleanName,
      name: cleanName,
      contact: clean(contact, 60),
      provider: "local",
      passwordHash: hashPassword(cleanPass),
      balance: 0,
      createdAt: new Date().toISOString()
    };
    db.users.push(created);
    return created;
  });
  res.json({ ok: true, user: session(user) });
}));

app.post("/api/auth/login", limit(20), (req, res) => {
  const { username, password } = req.body || {};
  const cleanName = clean(username, 40);
  const cleanPass = text(password).slice(0, 128);
  if (!cleanName || !cleanPass) {
    return res.status(400).json({ error: "يرجى إدخال اسم المستخدم وكلمة المرور" });
  }

  const db = readDb();
  const user = db.users.find((u) => u.id.toLowerCase() === cleanName.toLowerCase());
  if (!user) {
    return res.status(401).json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" });
  }
  if (!user.passwordHash || !verifyPassword(cleanPass, user.passwordHash)) {
    return res.status(401).json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" });
  }

  res.json({ ok: true, user: session(user) });
});

app.post("/api/auth/google", limit(20), async (req, res) => {
  const { credential } = req.body || {};
  if (!GOOGLE_CLIENT_ID) {
    return res.status(400).json({ error: "لم يتم ضبط GOOGLE_CLIENT_ID على السيرفر بعد." });
  }
  try {
    const payload = await verifyGoogleCredential(credential);
    const googleId = `google_${payload.sub}`;
    const user = await commit((db) => {
      let found = db.users.find((u) => u.googleSub === payload.sub || u.id === googleId);
      if (!found) {
        found = {
          id: googleId,
          googleSub: payload.sub,
          name: clean(payload.name || payload.email || "مستخدم غوغل", 50),
          contact: clean(payload.email, 80),
          provider: "google",
          passwordHash: null,
          balance: 0,
          createdAt: new Date().toISOString()
        };
        db.users.push(found);
      }
      return found;
    });
    res.json({ ok: true, user: session(user) });
  } catch (err) {
    res.status(401).json({ error: err.message || "فشل تسجيل الدخول عبر غوغل" });
  }
});

// تسجيل الخروج بيبطل الدخول على كل الأجهزة، حتى لو حدا ناسخ التوكن
app.post("/api/auth/logout", limit(30), route(async (req, res) => {
  const { userId } = req.body || {};
  await commit((db) => {
    const user = userFromToken(db, userId);
    if (user) endSessions(user);
  });
  res.json({ ok: true });
}));

app.post("/api/auth/password", limit(10), route(async (req, res) => {
  const { userId, current, next } = req.body || {};
  const fresh = text(next);
  if (fresh.length < 8 || fresh.length > 128) throw new HttpError(400, "كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل");
  const user = await commit((db) => {
    const found = userFromToken(db, userId);
    if (!found) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    if (!found.passwordHash) throw new HttpError(400, "حسابك بيدخل عبر غوغل، ما إلو كلمة مرور هون");
    // 400 مو 401: الغلط بكلمة المرور ما لازم يطلع الزبون من حسابه
    if (!verifyPassword(text(current).slice(0, 128), found.passwordHash)) throw new HttpError(400, "كلمة المرور الحالية غلط");
    found.passwordHash = hashPassword(fresh);
    endSessions(found);
    return found;
  });
  res.json({ ok: true, user: session(user) });
}));

app.get("/api/bootstrap", route(async (req, res) => {
  // بعد انقطاع وقت الشراء الزبون لازم يشوف أحدث نسخة من طلباته
  const token = (req.get("authorization") || "").replace(/^Bearer /, "");
  if (req.query.fresh && userFromToken(readDb(), token)) await refresh();
  const db = readDb();
  const user = userFromToken(db, token);
  if (!user) return res.status(401).json({ error: "يجب تسجيل الدخول أولاً" });

  const hasQr = fs.existsSync(path.join(PUBLIC_DIR, "shamcash-qr.png"));
  res.json({
    categories: SECTIONS,
    groups: visibleGroups(db).map((g) => ({ id: g.id, section: g.section, name: g.name, image: g.image, count: g.packages.length })),
    user: safeUser(user),
    payment: {
      method: "ShamCash",
      address: SHAMCASH_ADDRESS,
      rate: db.rate,
      qrUrl: hasQr ? "/shamcash-qr.png" : null
    },
    myDeposits: db.depositRequests.filter((d) => d.userId === user.id).slice(0, 20),
    // 100 مو 20: الكود المشترى ما لازم يختفي من (طلباتي) بعد كم طلب
    myOrders: db.orders.filter((o) => o.userId === user.id).slice(0, 100).map(publicOrder)
  });
}));

// سجل المحفظة: كل حركة على رصيد الزبون. الرصيد قبل/بعد بيطلع بس للحركات يلي انحفظ رصيدها وقتها
app.get("/api/wallet", (req, res) => {
  const db = readDb();
  const user = userFromToken(db, (req.get("authorization") || "").replace(/^Bearer /, ""));
  if (!user) return res.status(401).json({ error: "يجب تسجيل الدخول أولاً" });
  const items = [];
  for (const o of db.orders.filter((x) => x.userId === user.id)) {
    items.push({ type: "order", title: o.packageName, amount: -Number(o.price), after: o.balanceAfter ?? null, at: o.createdAt });
    if (o.status === "refunded") items.push({ type: "refund", title: o.packageName, amount: Number(o.price), after: o.refundAfter ?? null, at: o.refundedAt || o.createdAt });
  }
  for (const d of db.depositRequests.filter((x) => x.userId === user.id && x.status === "approved")) {
    items.push({ type: "pay", title: "إيداع شام كاش", amount: Number(d.amount), after: d.balanceAfter ?? null, at: d.approvedAt || d.createdAt });
  }
  for (const a of user.adjustments || []) items.push({ type: "pay", title: "تعديل من الإدارة", amount: a.amount, after: a.balanceAfter, at: a.at });
  items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({ balance: Number(user.balance || 0), items });
});

app.get("/api/packages", (req, res) => {
  const db = readDb();
  if (!userFromToken(db, (req.get("authorization") || "").replace(/^Bearer /, ""))) return res.status(401).json({ error: "يجب تسجيل الدخول أولاً" });
  const group = visibleGroups(db).find((g) => g.id === req.query.group);
  if (!group) return res.status(404).json({ error: "غير متوفر حالياً" });
  res.json({
    packages: group.packages.map((item) => ({
      id: item.id,
      name: item.name,
      price: priceOf(db, item),
      type: group.kind === "topup" ? "id_topup" : "code_delivery",
      stockCount: group.kind === "voucher" ? (item.stock === -1 ? 10 : Math.max(0, Math.min(10, item.stock || 0))) : null,
      serverNeeded: Boolean(group.needsServer),
      servers: group.servers || null,
      group: group.id
    }))
  });
});

app.post("/api/deposits", limit(20), route(async (req, res) => {
  const { userId, amount, txRef, rate } = req.body || {};
  const amountSyp = Math.round(Number(amount));
  if (!Number.isFinite(amountSyp) || amountSyp <= 0) throw new HttpError(400, "يرجى إدخال مبلغ صحيح أكبر من 0");
  const cleanRef = clean(txRef, 120);
  if (!cleanRef) throw new HttpError(400, "يرجى إدخال رقم العملية");

  const refKey = (v) => String(v).replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 1632).replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 1776).replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
  if (!refKey(cleanRef)) throw new HttpError(400, "يرجى إدخال رقم العملية");
  const item = await commit((db) => {
    const user = userFromToken(db, userId);
    if (!user) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    if (!(db.rate > 0)) throw new HttpError(400, "الإيداع متوقف مؤقتاً (لم يحدد سعر الصرف)");
    if (Number(rate) !== db.rate) throw new HttpError(409, "تغير سعر الصرف، حدّث الصفحة");
    const usd = Math.floor((amountSyp * 100) / db.rate) / 100;
    if (usd < 0.01 || usd > 10000) throw new HttpError(400, "المبلغ خارج الحدود المسموحة");
    if (db.depositRequests.some((d) => d.status !== "rejected" && refKey(d.txRef) === refKey(cleanRef))) {
      throw new HttpError(409, "رقم العملية مستخدم مسبقاً");
    }
    if (db.depositRequests.filter((d) => d.userId === user.id && d.status === "pending").length >= 5) {
      throw new HttpError(429, "لديك طلبات كثيرة قيد المراجعة");
    }
    const created = {
      id: "DEP-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex"),
      userId: user.id,
      userName: user.name,
      amount: usd,
      amountSyp,
      rate: db.rate,
      txRef: cleanRef,
      status: "pending",
      createdAt: new Date().toISOString(),
      approvedAt: null
    };
    db.depositRequests.unshift(created);
    return created;
  });
  notify(`💰 إيداع جديد بانتظار موافقتك\nالزبون: ${item.userName}\nالمبلغ: ${item.amountSyp.toLocaleString("en-US")} ل.س ($${item.amount.toFixed(2)})\nرقم العملية: ${item.txRef}`);
  res.json({ ok: true, request: item });
}));

// ألعاب الآيدي فيها أرقام فقط، والباقي ممكن يكون اسم مستخدم
const NUMERIC_RE = /free ?fire|pubg mobile|mobile legends|genshin/i;
const validPlayer = (group, id) => (NUMERIC_RE.test(group.name) ? /^\d{5,20}$/.test(id) : /^[^<>"'`&\\]{3,60}$/.test(id));

app.post("/api/check-player", limit(120), route(async (req, res) => {
  const { userId, playerId, packageId, serverId } = req.body || {};
  const db = readDb();
  if (!userFromToken(db, userId)) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
  const found = findItem(db, packageId);
  if (!found || found.group.kind !== "topup") return res.json({ ok: true, name: null });
  const id = text(playerId).trim();
  if (!validPlayer(found.group, id) || (isDp(found.group.id) && !/^\d{6,15}$/.test(id))) throw new HttpError(400, "Player ID غير صحيح");
  // الرفض القاطع فقط للألعاب المعروف أن فحصها موثوق
  const strict = NUMERIC_RE.test(found.group.name);
  if (isDp(found.group.id)) {
    let check = null;
    try { check = await dp("/validate", { sku: found.item.ref, uid: id }); }
    catch (err) { console.error("Donaport check:", err.message); }
    if (check && !check.valid && ["invalid_uid", "region_unsupported"].includes(check.code)) {
      throw new HttpError(400, check.code === "region_unsupported" ? "الحساب مو على هالسيرفر" : "Player ID غير موجود");
    }
    const name = check?.player_name || null;
    return res.json({ ok: true, name });
  }
  let result = null;
  try {
    result = await g2("/v1/games/checkPlayerId", { body: { game: found.group.code, user_id: id, server_id: clean(serverId, 40) || undefined } });
  } catch (err) {
    if (err.code === 400 && strict) throw new HttpError(400, "Player ID غير موجود");
    console.error("G2Bulk check:", err.message);
  }
  if (result && result.valid !== "valid") {
    if (strict) throw new HttpError(400, "Player ID غير موجود");
    result = null;
  }
  res.json({ ok: true, name: result?.name || null });
}));

app.post("/api/orders", limit(60), route(async (req, res) => {
  const { userId, packageId, playerId, serverId, quantity, price } = req.body || {};
  const qty = Math.max(1, Math.min(50, parseInt(quantity || 1, 10) || 1));

  // رقم فريد من المتصفح: نفس الرقم = نفس الشراء، ما بينخصم مرتين
  const requestId = /^[A-Za-z0-9-]{16,64}$/.test(req.body?.requestId) ? req.body.requestId : undefined;

  const { orders, balance, duplicate } = await commit((db) => {
    const user = userFromToken(db, userId);
    if (!user) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    const same = requestId ? db.orders.filter((o) => o.userId === user.id && o.requestId === requestId) : [];
    if (same.length) return { orders: same, balance: Number(user.balance || 0), duplicate: true };
    const found = findItem(db, packageId);
    if (!found) throw new HttpError(404, "الباقة غير متوفرة حالياً");
    const { group, item } = found;
    const unit = priceOf(db, item);
    if (Number(price) !== unit) throw new HttpError(409, "تغير السعر، راجع السعر الجديد وأكد مرة ثانية");

    const voucher = group.kind === "voucher";
    if (voucher && qty > 10) throw new HttpError(400, "الحد الأقصى 10 أكواد بالطلب");
    let cleanPlayerId = "";
    let cleanServer = "";
    if (!voucher) {
      cleanPlayerId = text(playerId).trim();
      if (!validPlayer(group, cleanPlayerId) || (isDp(group.id) && !/^\d{6,15}$/.test(cleanPlayerId))) throw new HttpError(400, "Player ID غير صحيح");
      if (group.needsServer) {
        cleanServer = clean(serverId, 40);
        const valid = group.servers ? Object.values(group.servers).map(String).includes(cleanServer) : cleanServer.length > 0;
        if (!valid) throw new HttpError(400, "يرجى إدخال السيرفر الصحيح");
      }
    }

    const current = Number(user.balance || 0);
    const total = Number((unit * qty).toFixed(2));
    if (current < total) {
      throw new HttpError(400, `رصيدك غير كافٍ (${current.toFixed(2)}). الإجمالي المطلوب ${total.toFixed(2)}. اشحن محفظتك عبر شام كاش أولاً.`);
    }
    user.balance = Number((current - total).toFixed(2));

    const created = Array.from({ length: qty }, (_, i) => ({
      id: "ORD-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex"),
      userId: user.id,
      playerId: cleanPlayerId,
      serverId: cleanServer,
      deliveredCode: null,
      packageId: item.id,
      packageName: `${item.name} — ${group.name}`,
      quantity: 1,
      price: unit,
      balanceAfter: Number((current - unit * (i + 1)).toFixed(2)),
      status: "sending",
      claim: true,
      requestId,
      g2: isDp(group.id) ? { dp: item.ref } : voucher ? { productId: item.ref, key: crypto.randomUUID() } : { game: group.code, catalogue: item.ref, key: crypto.randomUUID() },
      createdAt: new Date().toISOString()
    }));
    db.orders.unshift(...created);
    return { orders: created, balance: user.balance };
  });

  if (duplicate) {
    if (orders.every((o) => o.status === "refunded")) throw new HttpError(409, "الطلب السابق فشل ورجع المبلغ لرصيدك");
    return res.json({ ok: true, duplicate: true, balance, order: publicOrder(orders[0]), deliveredCodes: orders.map((o) => o.deliveredCode).filter(Boolean) });
  }

  const first = orders[0];
  notify(`🛒 طلب جديد\nالزبون: ${first.userId}\nالباقة: ${first.packageName}\nالكمية: ${orders.length}\nالمجموع: $${(first.price * orders.length).toFixed(2)}${first.playerId ? "\nID: " + first.playerId : ""}`);

  if (orders[0].g2?.productId) {
    for (const order of orders) await buyVoucher(order).catch((err) => console.error(err));
    const now = readDb().orders.filter((o) => orders.some((x) => x.id === o.id));
    if (now.every((o) => o.status === "refunded")) throw new HttpError(409, "تعذر شراء الكود، رجع المبلغ لرصيدك");
    const user = readDb().users.find((u) => u.id === orders[0].userId);
    return res.json({ ok: true, balance: user.balance, order: publicOrder(now[0]), deliveredCodes: now.map((o) => o.deliveredCode).filter(Boolean) });
  }

  res.json({ ok: true, balance, order: publicOrder(orders[0]), deliveredCodes: [] });

  for (const order of orders) {
    await (order.g2.dp ? sendToDonaport : sendToG2Bulk)(order).catch((err) => console.error(err));
  }
}));

app.post("/api/admin/sync", checkAdminPass, (req, res) => {
  syncG2(); // بتشتغل بالخلفية لأنها ممكن تاخد دقايق
  res.json({ ok: true });
});

app.post("/api/admin/check-id", checkAdminPass, route(async (req, res) => {
  const playerId = text(req.body?.playerId).trim();
  if (!/^\d{5,20}$/.test(playerId)) throw new HttpError(400, "Player ID يجب أن يكون أرقاماً");
  if (!G2BULK_API_KEY) throw new HttpError(400, "مفتاح G2Bulk غير موجود في Render");
  let games;
  try {
    games = ((await g2("/v1/games")).games || []).filter((x) => /^free_?fire/i.test(x.code));
  } catch (err) {
    throw new HttpError(502, "G2Bulk: " + err.message);
  }
  const results = await Promise.all(games.map(async (game) => {
    try {
      const r = await g2("/v1/games/checkPlayerId", { body: { game: game.code, user_id: playerId } });
      return { code: game.code, ok: r.valid === "valid", info: r.name || r.valid || "" };
    } catch (err) {
      return { code: game.code, ok: false, info: (err.code || "") + " " + err.message };
    }
  }));
  res.json({ results });
}));

app.get("/api/admin/overview", checkAdminPass, route(async (req, res) => {
  const db = readDb();
  let g2Balance = null;
  if (G2BULK_API_KEY) g2Balance = await g2("/v1/getMe").then((r) => r.balance ?? null, () => null);
  res.json({
    users: db.users.map(safeUser),
    depositRequests: db.depositRequests,
    orders: db.orders,
    categories: SECTIONS,
    groups: cat.groups.map((g) => ({ id: g.id, section: g.section, name: g.name, count: g.packages.length, hidden: !sellable(db, g).length, provider: isDp(g.id) ? "dp" : "g2", freefire: g.kind === "topup" && /free ?fire/i.test(g.name), ff: g.kind === "topup" && /free ?fire/i.test(g.name) && MENA_RE.test(g.name) })),
    rate: db.rate || null,
    margin: db.margin,
    dpMargin: db.dpMargin || db.margin,
    ffSource: db.ffSource,
    dpConfigured: Boolean(DONAPORT_API_KEY),
    configured: Boolean(G2BULK_API_KEY),
    g2Balance,
    yourIp: req.ip,
    dpBalance: DONAPORT_API_KEY ? await dp("/balance").then((r) => r.balance ?? null, () => null) : undefined,
    syncedAt: cat.syncedAt,
    syncing: Boolean(syncing),
    syncNotes: DP_TEST_KEY ? ["Donaport: المفتاح تجريبي (dk_test_)، فري فاير متوقف. حط المفتاح الحقيقي بـ Render", ...syncNotes] : syncNotes
  });
}));

app.get("/api/admin/group", checkAdminPass, (req, res) => {
  const db = readDb();
  const group = cat.groups.find((g) => g.id === req.query.id);
  if (!group) return res.status(404).json({ error: "غير موجود" });
  res.json({
    hidden: !sellable(db, group).length,
    packages: group.packages.map((item) => ({
      id: item.id, name: item.name, cost: item.cost, price: priceOf(db, item),
      manual: Number(db.manual[item.id] || 0), stock: item.stock ?? null
    }))
  });
});

app.post("/api/admin/hide", checkAdminPass, route(async (req, res) => {
  const { id, hidden } = req.body || {};
  if (!cat.groups.some((g) => g.id === id)) throw new HttpError(404, "غير موجود");
  await commit((db) => { db.hidden[id] = Boolean(hidden); }); // false = إظهار حتى لو مو مناسب تلقائياً
  res.json({ ok: true });
}));

// كل قسم بالأدمن بيحفظ شغلته بس: اللي ما انبعت ما بيتغير
app.post("/api/admin/settings", checkAdminPass, route(async (req, res) => {
  const { rate, margin, dpMargin, manual } = req.body || {};
  const percent = (v) => {
    const n = Number(v);
    if (!(n >= 1 && n <= 200)) throw new HttpError(400, "نسبة الربح لازم تكون بين 1 و200");
    return n;
  };
  await commit((db) => {
    if (rate !== undefined) {
      if (!(Number(rate) >= 1 && Number(rate) <= 1e9)) throw new HttpError(400, "سعر الصرف غير صحيح");
      db.rate = Number(rate);
    }
    if (margin !== undefined) {
      if (!db.dpMargin) db.dpMargin = db.margin; // تغيير ربح G2Bulk ما يغيّر ربح Donaport
      db.margin = percent(margin);
    }
    if (dpMargin !== undefined) db.dpMargin = percent(dpMargin);
    // فقط المنتجات المرسلة، والفاضي يرجع للسعر التلقائي
    for (const [id, raw] of Object.entries(manual || {})) {
      const item = byId.get(id)?.item;
      if (!item) throw new HttpError(409, "تغيرت قائمة المنتجات، حدّث الصفحة وأعد الحفظ");
      if (raw === "" || raw === null) { delete db.manual[id]; continue; }
      const price = Number(Number(raw).toFixed(2));
      if (!(price > 0 && price <= 100000)) throw new HttpError(400, "سعر غير صحيح: " + item.name);
      if (price <= item.cost) throw new HttpError(400, `${item.name}: السعر $${price} تحت الكلفة $${item.cost}`);
      db.manual[id] = price;
    }
  });
  res.json({ ok: true });
}));

app.post("/api/admin/ffsource", checkAdminPass, route(async (req, res) => {
  const source = req.body?.source;
  if (!["dp", "g2"].includes(source)) throw new HttpError(400, "اختيار غير صحيح");
  const ff = cat.groups.filter((g) => g.kind === "topup" && /free ?fire/i.test(g.name) && MENA_RE.test(g.name));
  if (!ff.some((g) => (g.id === DP_GROUP) === (source === "dp")) || (source === "dp" && !DONAPORT_API_KEY)) {
    throw new HttpError(400, "فري فاير مو متوفر عند هالمزود حالياً، اعمل مزامنة أول");
  }
  await commit((db) => {
    db.ffSource = source;
    for (const g of ff) delete db.hidden[g.id];
  });
  res.json({ ok: true });
}));

function findUser(db, id) {
  const user = db.users.find((u) => u.id === id);
  if (!user) throw new HttpError(404, "المستخدم غير موجود");
  return user;
}

app.post("/api/admin/users/:id/balance", checkAdminPass, route(async (req, res) => {
  const { balance, expected } = req.body || {};
  const value = typeof balance === "number" ? Number(balance.toFixed(2)) : NaN;
  if (!(value >= 0 && value <= 100000)) throw new HttpError(400, "رصيد غير صحيح");
  await commit((db) => {
    const user = findUser(db, req.params.id);
    if (Number(user.balance || 0) !== Number(expected)) throw new HttpError(409, "تغير رصيد الزبون، اضغط تحديث وأعد المحاولة");
    console.log(`ADMIN balance ${user.id}: ${user.balance} -> ${value}`);
    const change = Number((value - Number(user.balance || 0)).toFixed(2));
    if (change) (user.adjustments ||= []).push({ amount: change, balanceAfter: value, at: new Date().toISOString() });
    user.balance = value;
  });
  res.json({ ok: true });
}));

app.post("/api/admin/users/:id/logout", checkAdminPass, route(async (req, res) => {
  await commit((db) => endSessions(findUser(db, req.params.id)));
  res.json({ ok: true });
}));

app.delete("/api/admin/users/:id", checkAdminPass, route(async (req, res) => {
  await commit((db) => {
    const user = findUser(db, req.params.id);
    if (db.orders.some((o) => o.userId === user.id && !["done", "refunded"].includes(o.status))) {
      throw new HttpError(400, "لديه طلبات مفتوحة: أنهها أو استرجعها أولاً");
    }
    if (db.depositRequests.some((d) => d.userId === user.id && d.status === "pending")) {
      throw new HttpError(400, "لديه إيداع قيد المراجعة: اقبله أو ارفضه أولاً");
    }
    const ghost = `deleted:${user.id}:${Date.now()}`;
    for (const d of db.depositRequests.filter((x) => x.userId === user.id)) {
      d.userId = ghost;
    }
    for (const o of db.orders.filter((x) => x.userId === user.id)) o.userId = ghost;
    db.users = db.users.filter((u) => u !== user);
    console.log(`ADMIN deleted user ${user.id} (balance ${user.balance})`);
  });
  res.json({ ok: true });
}));

function closeOrder(status) {
  return route(async (req, res) => {
    await commit((db) => {
      const order = db.orders.find((o) => o.id === req.params.id);
      if (!order) throw new HttpError(404, "الطلب غير موجود");
      if (["done", "refunded"].includes(order.status)) throw new HttpError(400, "تمت معالجة هذا الطلب مسبقاً");
      if (order.status === "sending") throw new HttpError(409, "الطلب قيد الإرسال، اضغط تحديث بعد قليل");
      if (status === "refunded" && ["processing", "review"].includes(order.status) && req.body?.force !== true) {
        throw new HttpError(409, "الطلب ممكن يكون وصل أو لسا قيد الشحن. تأكد من المزود قبل الاسترجاع");
      }
      if (status === "refunded") refund(db, order);
      else {
        // كود ما وصل: ما منسكر الطلب "تم" إلا إذا الأدمن كتب الكود، حتى ما يدفع الزبون عالفاضي
        if (order.g2?.productId && !order.deliveredCode) {
          const code = clean(req.body?.code, 500);
          if (!code) throw new HttpError(400, "اكتب الكود حتى يوصل للزبون، أو استرجع المبلغ");
          order.deliveredCode = code;
        }
        order.status = status;
      }
    });
    res.json({ ok: true });
  });
}
app.post("/api/admin/orders/:id/done", checkAdminPass, closeOrder("done"));
app.post("/api/admin/orders/:id/refund", checkAdminPass, closeOrder("refunded"));

function pendingDeposit(db, id) {
  const dep = db.depositRequests.find((d) => d.id === id);
  if (!dep) throw new HttpError(404, "طلب الإيداع غير موجود");
  if (dep.status !== "pending") throw new HttpError(400, "تمت معالجة هذا الطلب مسبقاً");
  return dep;
}

app.post("/api/admin/deposits/:id/approve", checkAdminPass, route(async (req, res) => {
  const result = await commit((db) => {
    const dep = pendingDeposit(db, req.params.id);
    const user = db.users.find((u) => u.id === dep.userId);
    if (!user) throw new HttpError(404, "المستخدم غير موجود");
    user.balance = Number((Number(user.balance || 0) + Number(dep.amount)).toFixed(2));
    dep.status = "approved";
    dep.balanceAfter = user.balance;
    dep.approvedAt = new Date().toISOString();
    return { balance: user.balance, request: dep };
  });
  res.json({ ok: true, ...result });
}));

app.post("/api/admin/deposits/:id/reject", checkAdminPass, route(async (req, res) => {
  const request = await commit((db) => {
    const dep = pendingDeposit(db, req.params.id);
    dep.status = "rejected";
    dep.approvedAt = new Date().toISOString();
    return dep;
  });
  res.json({ ok: true, request });
}));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  const message = status === 500 ? "حدث خطأ، حاول مرة أخرى" : err.type ? "طلب غير صالح" : err.message;
  res.status(status).json({ error: message });
});

loadDb()
  .then(loadCatalog)
  .then(() => sweepStuck()) // ما منلمس الطلبات الجديدة: ممكن نسخة تانية عم تبعتها هلق
  .then(() => setInterval(pollOrders, Number(process.env.POLL_MS) || 60000).unref())
  .then(() => setInterval(() => syncG2().catch((e) => console.error(e.message)), Number(process.env.SYNC_MS) || 60 * 60 * 1000).unref())
  .then(() => app.listen(PORT, () => console.log(`M.G Store v17 running on http://localhost:${PORT}`)))
  .then(() => syncG2()?.then(() => console.log("مزامنة G2Bulk تمت", syncNotes.join(" | "))).catch((e) => console.error(e.message)))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
