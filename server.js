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
// سعر الدولار بالليرة السورية — غيّره من Render > Environment (USD_RATE)
const USD_RATE = Number(process.env.USD_RATE) > 0 ? Number(process.env.USD_RATE) : 150;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const G2BULK_BASE_URL = process.env.G2BULK_BASE_URL || "";
const G2BULK_API_KEY = process.env.G2BULK_API_KEY || "";

const SHAMCASH_ADDRESS = "eea0e19846534af31fec90feae6da7bb";

app.set("trust proxy", 1);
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
      { id: "ff-110", name: "110 جوهرة Free Fire", diamonds: 110, price: 0.9 },
      { id: "ff-341", name: "341 جوهرة Free Fire", diamonds: 341, price: 2.65 },
      { id: "ff-572", name: "572 جوهرة Free Fire", diamonds: 572, price: 4.3 },
      { id: "ff-1166", name: "1166 جوهرة Free Fire", diamonds: 1166, price: 8.55 },
      { id: "ff-week", name: "العضوية الأسبوعية Free Fire", diamonds: 0, price: 1.75 },
      { id: "ff-month", name: "العضوية الشهرية Free Fire", diamonds: 0, price: 6.15 }
    ],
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

// السعر وسعر الصرف المعدّلان من لوحة الأدمن يُحفظان في قاعدة البيانات
function normalize(data) {
  const prices = data.prices || {};
  return {
    prices,
    rate: Number(data.rate) > 0 ? Number(data.rate) : USD_RATE,
    packages: defaultDb().packages.map((p) => ({ ...p, price: Number(prices[p.id]) > 0 ? Number(prices[p.id]) : p.price })),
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

function createToken(userId) {
  const payload = Buffer.from(JSON.stringify({ u: userId, e: Date.now() + 30 * 24 * 3600 * 1000 })).toString("base64url");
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
  const { u, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (Date.now() > e) return null;
  return db.users.find((x) => x.id === u) || null;
}

// الواجهة تخزن "id" وترسله مع كل طلب، لذلك نعطيها التوكن مكانه
function session(user) {
  return { ...safeUser(user), id: createToken(user.id) };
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

function checkAdminPass(req, res, next) {
  const pass = req.headers["x-admin-pass"] || req.query.pass || (req.body && req.body.password) || "";
  if (!ADMIN_PASS || !safeEqual(pass, ADMIN_PASS)) {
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

async function dispatchToG2Bulk(order) {
  if (!G2BULK_BASE_URL || !G2BULK_API_KEY) {
    return { mode: "simulated", status: "queued_manual", providerRef: "SIM-" + Date.now() };
  }
  const endpoint = `${G2BULK_BASE_URL.replace(/\/+$/g, "")}/v1/orders`;
  const resp = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${G2BULK_API_KEY}`
    },
    body: JSON.stringify({
      external_order_id: order.id,
      product_id: order.packageId,
      player_id: order.playerId,
      quantity: order.quantity || 1
    })
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    return { mode: "live", status: "provider_error", error: json.message || "G2Bulk error" };
  }
  return { mode: "live", status: "processing", providerRef: json.id || json.order_id || null };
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
  if (cleanPass.length < 4) throw new HttpError(400, "كلمة المرور يجب أن تكون 4 أحرف على الأقل");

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
  const cleanName = String(username || "").trim();
  const cleanPass = String(password || "");
  if (!cleanName || !cleanPass) {
    return res.status(400).json({ error: "يرجى إدخال اسم المستخدم وكلمة المرور" });
  }

  const db = readDb();
  const user = db.users.find((u) => u.id.toLowerCase() === cleanName.toLowerCase());
  if (!user) {
    return res.status(404).json({ error: "الحساب غير موجود. أنشئ حساباً جديداً أولاً." });
  }
  if (!user.passwordHash || !verifyPassword(cleanPass, user.passwordHash)) {
    return res.status(401).json({ error: "كلمة المرور غير صحيحة" });
  }

  res.json({ ok: true, user: session(user) });
});

// إكمال الدخول عبر غوغل
app.post("/api/auth/google", async (req, res) => {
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
    myDeposits: db.depositRequests.filter((d) => d.userId === user.id).slice(0, 50),
    myOrders: db.orders.filter((o) => o.userId === user.id).slice(0, 20)
  });
});

app.post("/api/deposits", limit(20), route(async (req, res) => {
  const { userId, amount, txRef, note, rate } = req.body || {};
  // الزبون يرسل المبلغ بالليرة، والرصيد يحسب بالدولار (تقريب للأسفل لأقرب سنت)
  const amountSyp = Math.round(Number(amount));
  const current = readDb().rate;
  if (rate && Number(rate) !== current) throw new HttpError(409, "تغيّر سعر الصرف، حدّث الصفحة وتأكد من المبلغ");
  const numAmount = Math.floor((amountSyp * 100) / current) / 100;
  if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000) {
    throw new HttpError(400, "يرجى إدخال مبلغ صحيح بالليرة السورية");
  }
  const cleanRef = clean(txRef || note, 120);
  if (!cleanRef) throw new HttpError(400, "يرجى إدخال رقم العملية أو ملاحظة التحويل");

  const item = await commit((db) => {
    const user = userFromToken(db, userId);
    if (!user) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    const created = {
      id: "DEP-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex"),
      userId: user.id,
      userName: user.name,
      amount: numAmount,
      amountSyp,
      rate: current,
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

app.post("/api/orders", route(async (req, res) => {
  const { userId, packageId, playerId, quantity } = req.body || {};
  const cleanPlayerId = String(playerId || "").trim();
  if (!/^\d{5,20}$/.test(cleanPlayerId)) throw new HttpError(400, "Player ID يجب أن يكون أرقاماً فقط");
  const qty = Math.max(1, Math.min(50, parseInt(quantity || 1, 10) || 1));

  const { order, balance } = await commit((db) => {
    const user = userFromToken(db, userId);
    if (!user) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    const pkg = db.packages.find((p) => p.id === packageId);
    if (!pkg) throw new HttpError(404, "الباقة غير موجودة");

    const current = Number(user.balance || 0);
    const totalPrice = Number((Number(pkg.price) * qty).toFixed(2));
    if (current < totalPrice) {
      throw new HttpError(400, `رصيدك غير كافٍ (${current.toFixed(2)}). الإجمالي المطلوب ${totalPrice.toFixed(2)}. اشحن محفظتك عبر شام كاش أولاً.`);
    }
    user.balance = Number((current - totalPrice).toFixed(2));

    const created = {
      id: "ORD-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex"),
      userId: user.id,
      playerId: cleanPlayerId,
      packageId: pkg.id,
      packageName: pkg.name,
      quantity: qty,
      totalDiamonds: (Number(pkg.diamonds) || 0) * qty,
      price: totalPrice,
      status: "paid_from_wallet",
      provider: null,
      createdAt: new Date().toISOString()
    };
    db.orders.unshift(created);
    return { order: created, balance: user.balance };
  });

  try {
    order.provider = await dispatchToG2Bulk(order);
  } catch (err) {
    order.provider = { mode: "live", status: "dispatch_failed", error: err.message };
  }
  await commit((db) => {
    const stored = db.orders.find((o) => o.id === order.id);
    if (stored) stored.provider = order.provider;
  }).catch((err) => console.error(err));

  res.json({ ok: true, balance, order });
}));

app.get("/api/admin/overview", limit(120), checkAdminPass, (req, res) => {
  const db = readDb();
  res.json({
    users: db.users.map(safeUser),
    rate: db.rate,
    packages: db.packages,
    depositRequests: db.depositRequests,
    orders: db.orders,
    g2bulkConfigured: Boolean(G2BULK_BASE_URL && G2BULK_API_KEY)
  });
});

app.post("/api/admin/settings", limit(120), checkAdminPass, route(async (req, res) => {
  const rate = Number(req.body?.rate);
  const prices = req.body?.prices || {};
  const valid = (n, max) => Number.isFinite(n) && n > 0 && n <= max;
  if (!valid(rate, 1000000)) throw new HttpError(400, "سعر الصرف غير صحيح");
  await commit((db) => {
    db.rate = rate;
    for (const pkg of db.packages) {
      const price = Number(Number(prices[pkg.id]).toFixed(2));
      if (!valid(price, 1000)) throw new HttpError(400, "سعر غير صحيح: " + pkg.name);
      pkg.price = price;
      db.prices[pkg.id] = price;
    }
  });
  res.json({ ok: true });
}));

function pendingDeposit(db, id) {
  const dep = db.depositRequests.find((d) => d.id === id);
  if (!dep) throw new HttpError(404, "طلب الإيداع غير موجود");
  if (dep.status !== "pending") throw new HttpError(400, "تمت معالجة هذا الطلب مسبقاً");
  return dep;
}

app.post("/api/admin/deposits/:id/approve", limit(120), checkAdminPass, route(async (req, res) => {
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

app.post("/api/admin/deposits/:id/reject", limit(120), checkAdminPass, route(async (req, res) => {
  const request = await commit((db) => {
    const dep = pendingDeposit(db, req.params.id);
    dep.status = "rejected";
    dep.approvedAt = new Date().toISOString();
    return dep;
  });
  res.json({ ok: true, request });
}));

function openOrder(db, id) {
  const order = db.orders.find((o) => o.id === id);
  if (!order) throw new HttpError(404, "الطلب غير موجود");
  if (order.status !== "paid_from_wallet") throw new HttpError(400, "تمت معالجة هذا الطلب مسبقاً");
  return order;
}

app.post("/api/admin/orders/:id/done", limit(120), checkAdminPass, route(async (req, res) => {
  await commit((db) => { openOrder(db, req.params.id).status = "done"; });
  res.json({ ok: true });
}));

app.post("/api/admin/orders/:id/refund", limit(120), checkAdminPass, route(async (req, res) => {
  await commit((db) => {
    const order = openOrder(db, req.params.id);
    const user = db.users.find((u) => u.id === order.userId);
    if (!user) throw new HttpError(404, "المستخدم غير موجود");
    user.balance = Number((Number(user.balance || 0) + Number(order.price)).toFixed(2));
    order.status = "refunded";
  });
  res.json({ ok: true });
}));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? "حدث خطأ، حاول مرة أخرى" : err.message });
});

loadDb()
  .then(() => app.listen(PORT, () => console.log(`M.G Store running on http://localhost:${PORT}`)))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
