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
const PRICE_VERSION = 2; // باقات الشرق الأوسط
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const G2BULK_BASE_URL = (process.env.G2BULK_BASE_URL || "https://api.g2bulk.com").replace(/\/+$/, "");
const G2BULK_API_KEY = process.env.G2BULK_API_KEY || "";

const SHAMCASH_ADDRESS = "eea0e19846534af31fec90feae6da7bb";

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" });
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

function defaultDb() {
  return {
    packages: [
      { id: "ff-110", name: "110 جوهرة Free Fire", diamonds: 110, price: 0.98 },
      { id: "ff-231", name: "231 جوهرة Free Fire", diamonds: 231, price: 2 },
      { id: "ff-583", name: "583 جوهرة Free Fire", diamonds: 583, price: 4.99 },
      { id: "ff-1188", name: "1188 جوهرة Free Fire", diamonds: 1188, price: 9.95 },
      { id: "ff-2420", name: "2420 جوهرة Free Fire", diamonds: 2420, price: 19.7 },
      { id: "ff-week", name: "العضوية الأسبوعية Free Fire", diamonds: 0, price: 2.05 },
      { id: "ff-month", name: "العضوية الشهرية Free Fire", diamonds: 0, price: 9.9 }
    ],
    rate: Number(process.env.SYP_RATE) || 0, // ليرة لكل 1$ — يضبطه الأدمن
    g2: { game: "", map: {} },
    users: [],
    depositRequests: [],
    orders: []
  };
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
  const base = defaultDb();
  // أول تشغيل بعد التحديث: نتجاهل الأسعار القديمة مرة واحدة
  const prices = data.priceVersion === PRICE_VERSION ? data.prices || {} : {};
  return {
    packages: base.packages.map((p) => ({ ...p, price: Number(prices[p.id]) > 0 ? Number(prices[p.id]) : p.price })),
    prices,
    priceVersion: PRICE_VERSION,
    g2: { game: data.g2?.game || "", map: data.g2?.map || {} },
    rate: Number(data.rate) > 0 ? Number(data.rate) : base.rate,
    users: Array.isArray(data.users) ? data.users : [],
    depositRequests: Array.isArray(data.depositRequests) ? data.depositRequests : [],
    orders: Array.isArray(data.orders) ? data.orders : []
  };
}

function readFileDb() {
  if (!fs.existsSync(DB_PATH)) return defaultDb();
  return JSON.parse(fs.readFileSync(DB_PATH, "utf8") || "{}");
}

async function persist(data) {
  if (UPSTASH_URL) await redis(["SET", DB_KEY, JSON.stringify(data)]);
  else fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), "utf8");
}

async function loadDb() {
  if (!UPSTASH_URL) {
    if (process.env.RENDER) throw new Error("اضبط UPSTASH_REDIS_REST_URL و UPSTASH_REDIS_REST_TOKEN في Render");
    cache = normalize(readFileDb());
    return;
  }
  const raw = await redis(["GET", DB_KEY]);
  if (raw) cache = normalize(JSON.parse(raw));
  else {
    cache = normalize(readFileDb());
    await persist(cache);
  }
}

function readDb() {
  return cache;
}

// كل تعديل ينفذ بالدور، ولا يعتمد إلا بعد حفظه بنجاح
function commit(change) {
  const run = queue.then(async () => {
    const draft = structuredClone(cache);
    const result = change(draft);
    await persist(draft);
    cache = draft;
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

// ===== الجلسات: توكن موقّع بدل اسم المستخدم =====
function sign(payload) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
}

function createToken(user) {
  const payload = Buffer.from(JSON.stringify({ u: user.id, c: user.createdAt, e: Date.now() + 30 * 24 * 3600 * 1000 })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function userFromToken(db, token) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig || !safeEqual(sig, sign(payload))) return null;
  const { u, c, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (Date.now() > e) return null;
  return db.users.find((x) => x.id === u && x.createdAt === c) || null;
}

// الواجهة تخزن "id" وترسله مع كل طلب، لذلك نعطيها التوكن مكانه
function session(user) {
  return { ...safeUser(user), id: createToken(user) };
}

function clean(value, max) {
  return String(value || "").replace(/[<>"'`&\\]/g, "").trim().slice(0, max);
}

// حماية من تخمين كلمات السر
const hits = new Map();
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
  const resp = await fetch(url);
  if (!resp.ok) throw new Error("فشل التحقق من حساب غوغل");
  const payload = await resp.json();
  if (GOOGLE_CLIENT_ID && payload.aud !== GOOGLE_CLIENT_ID) {
    throw new Error("معرف عميل غوغل غير مطابق");
  }
  if (!payload.sub) throw new Error("بيانات حساب غوغل غير مكتملة");
  return payload;
}

// ===== G2Bulk =====
async function g2(pathname, { body, headers } = {}) {
  const resp = await fetch(G2BULK_BASE_URL + pathname, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", "X-API-Key": G2BULK_API_KEY, ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.success === false) {
    const e = new Error(String(json.message || json.detail?.message || `G2Bulk ${resp.status}`).slice(0, 200));
    e.code = resp.status;
    throw e;
  }
  return json;
}

function refund(db, order) {
  const user = db.users.find((u) => u.id === order.userId);
  if (!user) throw new HttpError(404, "المستخدم غير موجود");
  user.balance = Number((Number(user.balance || 0) + Number(order.price)).toFixed(2));
  order.status = "refunded";
}

// أي خطأ أو انقطاع = "بحاجة للمراجعة" (لا استرجاع تلقائي لأن الطلب ربما وصل)
async function sendToG2Bulk(order) {
  let result;
  try {
    const json = await g2(`/v1/games/${encodeURIComponent(order.g2.game)}/order`, {
      body: { catalogue_name: order.g2.catalogue, player_id: order.playerId, remark: order.id },
      headers: { "X-Idempotency-Key": order.g2.key }
    });
    if (!json.order?.order_id) throw new Error("رد غير مفهوم من G2Bulk");
    result = { status: "processing", orderId: json.order.order_id };
  } catch (err) {
    result = { status: "review", note: err.message };
  }
  await commit((db) => {
    const o = db.orders.find((x) => x.id === order.id);
    if (!o || o.status !== "sending") return;
    o.status = result.status;
    if (result.orderId) o.g2.orderId = result.orderId;
    if (result.note) o.note = result.note;
  });
}

let polling = false;
async function pollOrders() {
  if (polling || !G2BULK_API_KEY) return;
  polling = true;
  try {
    for (const order of readDb().orders.filter((o) => o.status === "processing" && o.g2?.orderId)) {
      try {
        const json = await g2("/v1/games/order/status", { body: { order_id: order.g2.orderId, game: order.g2.game } });
        const status = String(json.order?.status || "").toUpperCase();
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

// إنشاء حساب جديد بالاسم وكلمة المرور
app.post("/api/auth/register", limit(10), route(async (req, res) => {
  const { username, password, contact } = req.body || {};
  const cleanName = clean(username, 40);
  const cleanPass = String(password || "");
  if (!cleanName) throw new HttpError(400, "يرجى إدخال اسم المستخدم");
  if (cleanPass.length < 8 || cleanPass.length > 128) throw new HttpError(400, "كلمة المرور يجب أن تكون 8 أحرف على الأقل");
  if (/^(google_|deleted:)/i.test(cleanName)) throw new HttpError(400, "اسم المستخدم غير مسموح");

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

// تسجيل دخول لحساب موجود فقط بالاسم وكلمة المرور
app.post("/api/auth/login", limit(20), (req, res) => {
  const { username, password } = req.body || {};
  const cleanName = clean(username, 40);
  const cleanPass = String(password || "").slice(0, 128);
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

// إكمال الدخول عبر غوغل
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

app.get("/api/bootstrap", (req, res) => {
  const db = readDb();
  const user = userFromToken(db, req.query.userId);
  if (!user) return res.status(401).json({ error: "يجب تسجيل الدخول أولاً" });

  const hasQr = fs.existsSync(path.join(PUBLIC_DIR, "shamcash-qr.png"));
  res.json({
    packages: db.packages,
    user: safeUser(user),
    payment: {
      method: "ShamCash",
      address: SHAMCASH_ADDRESS,
      rate: db.rate,
      qrUrl: hasQr ? "/shamcash-qr.png" : null
    },
    myDeposits: db.depositRequests.filter((d) => d.userId === user.id).slice(0, 20),
    myOrders: db.orders.filter((o) => o.userId === user.id).slice(0, 20)
  });
});

app.post("/api/deposits", limit(20), route(async (req, res) => {
  const { userId, amount, txRef, rate } = req.body || {};
  const amountSyp = Math.round(Number(amount));
  if (!Number.isFinite(amountSyp) || amountSyp <= 0) throw new HttpError(400, "يرجى إدخال مبلغ صحيح أكبر من 0");
  const cleanRef = clean(txRef, 120);
  if (!cleanRef) throw new HttpError(400, "يرجى إدخال رقم العملية");

  const item = await commit((db) => {
    const user = userFromToken(db, userId);
    if (!user) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    if (!(db.rate > 0)) throw new HttpError(400, "الإيداع متوقف مؤقتاً (لم يحدد سعر الصرف)");
    if (Number(rate) !== db.rate) throw new HttpError(409, "تغير سعر الصرف، حدّث الصفحة");
    const usd = Math.floor((amountSyp * 100) / db.rate) / 100;
    if (usd < 0.01 || usd > 10000) throw new HttpError(400, "المبلغ خارج الحدود المسموحة");
    if (db.depositRequests.some((d) => d.status !== "rejected" && String(d.txRef).toLowerCase() === cleanRef.toLowerCase())) {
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
  res.json({ ok: true, request: item });
}));

app.post("/api/check-player", limit(120), route(async (req, res) => {
  const { userId, playerId } = req.body || {};
  const db = readDb();
  if (!userFromToken(db, userId)) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
  if (!/^\d{5,20}$/.test(String(playerId || ""))) throw new HttpError(400, "Player ID غير صحيح");
  if (!db.g2.game) return res.json({ ok: true, name: null });
  let result = null;
  try {
    result = await g2("/v1/games/checkPlayerId", { body: { game: db.g2.game, user_id: String(playerId) } });
  } catch (err) {
    if (err.code === 400) throw new HttpError(400, "Player ID غير موجود");
    console.error("G2Bulk check:", err.message);
  }
  if (result && result.valid !== "valid") throw new HttpError(400, "Player ID غير موجود");
  res.json({ ok: true, name: result?.name || null });
}));

app.post("/api/orders", limit(60), route(async (req, res) => {
  const { userId, packageId, playerId, quantity, price } = req.body || {};
  const cleanPlayerId = String(playerId || "").trim();
  if (!/^\d{5,20}$/.test(cleanPlayerId)) throw new HttpError(400, "Player ID يجب أن يكون أرقاماً فقط");
  const qty = Math.max(1, Math.min(50, parseInt(quantity || 1, 10) || 1));

  const { orders, balance } = await commit((db) => {
    const user = userFromToken(db, userId);
    if (!user) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    const pkg = db.packages.find((p) => p.id === packageId);
    if (!pkg) throw new HttpError(404, "الباقة غير موجودة");
    // إذا غيّر الأدمن السعر والصفحة مفتوحة: لا نخصم قبل أن يرى الزبون السعر الجديد
    if (Number(price) !== pkg.price) throw new HttpError(409, "تغير السعر، راجع السعر الجديد وأكد مرة ثانية");

    const current = Number(user.balance || 0);
    const total = Number((pkg.price * qty).toFixed(2));
    if (current < total) {
      throw new HttpError(400, `رصيدك غير كافٍ (${current.toFixed(2)}). الإجمالي المطلوب ${total.toFixed(2)}. اشحن محفظتك عبر شام كاش أولاً.`);
    }
    user.balance = Number((current - total).toFixed(2));

    const catalogue = G2BULK_API_KEY && db.g2.game && db.g2.map[pkg.id];
    // كل قطعة طلب مستقل، لأن G2Bulk يشحن باقة واحدة في كل طلب
    const created = Array.from({ length: qty }, () => ({
      id: "ORD-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex"),
      userId: user.id,
      playerId: cleanPlayerId,
      packageId: pkg.id,
      packageName: pkg.name,
      quantity: 1,
      price: pkg.price,
      status: catalogue ? "sending" : "paid_from_wallet",
      g2: catalogue ? { game: db.g2.game, catalogue, key: crypto.randomUUID() } : null,
      createdAt: new Date().toISOString()
    }));
    db.orders.unshift(...created);
    return { orders: created, balance: user.balance };
  });

  res.json({ ok: true, balance, order: orders[0] });

  for (const order of orders.filter((o) => o.g2)) {
    await sendToG2Bulk(order).catch((err) => console.error(err));
  }
}));

app.get("/api/admin/g2bulk", checkAdminPass, route(async (req, res) => {
  const db = readDb();
  const out = { configured: Boolean(G2BULK_API_KEY), saved: db.g2, balance: null, games: [], catalogues: [], error: null };
  if (!out.configured) return res.json(out);
  try {
    out.balance = (await g2("/v1/getMe")).balance ?? null;
    out.games = ((await g2("/v1/games")).games || []).map((x) => ({ code: x.code, name: x.name }));
    const game = String(req.query.game || db.g2.game);
    if (game) out.catalogues = (await g2(`/v1/games/${encodeURIComponent(game)}/catalogue`)).catalogues || [];
  } catch (err) {
    out.error = err.message;
  }
  res.json(out);
}));

// فحص ID على كل مناطق Free Fire — فحص فقط، لا يشتري ولا يخصم شيئاً
app.post("/api/admin/check-id", checkAdminPass, route(async (req, res) => {
  const playerId = String(req.body?.playerId || "").trim();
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

app.get("/api/admin/overview", checkAdminPass, (req, res) => {
  const db = readDb();
  res.json({
    users: db.users.map(safeUser),
    depositRequests: db.depositRequests,
    orders: db.orders,
    packages: db.packages,
    rate: db.rate || null,
    auto: Boolean(G2BULK_API_KEY && db.g2.game)
  });
});

app.post("/api/admin/settings", checkAdminPass, route(async (req, res) => {
  const { rate, prices, g2: link } = req.body || {};
  const newRate = Number(rate);
  if (!(newRate >= 1 && newRate <= 1e9)) throw new HttpError(400, "سعر الصرف غير صحيح");
  await commit((db) => {
    for (const p of db.packages) {
      const price = Number(Number(prices?.[p.id]).toFixed(2));
      if (!(price > 0 && price <= 10000)) throw new HttpError(400, "سعر غير صحيح: " + p.name);
      p.price = price;
      db.prices[p.id] = price;
    }
    db.rate = newRate;
    if (link) {
      db.g2 = { game: String(link.game || "").slice(0, 80), map: {} };
      for (const p of db.packages) {
        if (link.map?.[p.id]) db.g2.map[p.id] = String(link.map[p.id]).slice(0, 120);
      }
    }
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
    user.balance = value;
  });
  res.json({ ok: true });
}));

app.delete("/api/admin/users/:id", checkAdminPass, route(async (req, res) => {
  await commit((db) => {
    const user = findUser(db, req.params.id);
    if (db.orders.some((o) => o.userId === user.id && !["done", "refunded"].includes(o.status))) {
      throw new HttpError(400, "لديه طلبات مفتوحة: أنهها أو استرجعها أولاً");
    }
    // نحتفظ بالسجل، لكن نفصله عن الاسم حتى لا يرثه حساب جديد بنفس الاسم
    const ghost = `deleted:${user.id}:${Date.now()}`;
    for (const d of db.depositRequests.filter((x) => x.userId === user.id)) {
      d.userId = ghost;
      if (d.status === "pending") d.status = "rejected";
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
      if (status === "refunded") refund(db, order);
      else order.status = status;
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
  res.status(status).json({ error: status === 500 ? "حدث خطأ، حاول مرة أخرى" : err.message });
});

loadDb()
  .then(() => commit((db) => {
    for (const o of db.orders) if (o.status === "sending") { o.status = "review"; o.note = "توقف السيرفر أثناء الإرسال"; }
  }))
  .then(() => setInterval(pollOrders, Number(process.env.POLL_MS) || 60000).unref())
  .then(() => app.listen(PORT, () => console.log(`M.G Store v5 running on http://localhost:${PORT}`)))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
