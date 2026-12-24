const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, "public");
const DB_PATH = path.join(__dirname, "db.json");

const ADMIN_PASS = process.env.ADMIN_PASS || "mohanadd01";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const G2BULK_BASE_URL = process.env.G2BULK_BASE_URL || "";
const G2BULK_API_KEY = process.env.G2BULK_API_KEY || "";

const SHAMCASH_ADDRESS = "eea0e19846534af31fec90feae6da7bb";

app.use(express.json({ limit: "1mb" }));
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
      { id: "ff-110", name: "110 جوهرة Free Fire", diamonds: 110, price: 1.5, tag: "الأكثر طلباً" },
      { id: "ff-231", name: "231 جوهرة Free Fire", diamonds: 231, price: 3.0, tag: "توفير" },
      { id: "ff-583", name: "583 جوهرة Free Fire", diamonds: 583, price: 7.2, tag: "مميز" },
      { id: "ff-1188", name: "1188 جوهرة Free Fire", diamonds: 1188, price: 14.0, tag: "VIP" },
      { id: "ff-pass", name: "عضوية أسبوعية / تصريح", diamonds: 0, price: 2.8, tag: "عضوية" }
    ],
    users: [],
    depositRequests: [],
    orders: []
  };
}

function readDb() {
  if (!fs.existsSync(DB_PATH)) {
    const initial = defaultDb();
    writeDb(initial);
    return initial;
  }
  const raw = fs.readFileSync(DB_PATH, "utf8");
  const data = JSON.parse(raw || "{}");
  const base = defaultDb();
  return {
    packages: Array.isArray(data.packages) && data.packages.length ? data.packages : base.packages,
    users: Array.isArray(data.users) ? data.users : [],
    depositRequests: Array.isArray(data.depositRequests) ? data.depositRequests : [],
    orders: Array.isArray(data.orders) ? data.orders : []
  };
}

function writeDb(data) {
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), "utf8");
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

function checkAdminPass(req, res, next) {
  const pass = req.headers["x-admin-pass"] || req.query.pass || (req.body && req.body.password) || "";
  if (String(pass) !== String(ADMIN_PASS)) {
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
app.post("/api/auth/register", (req, res) => {
  const { username, password, contact } = req.body || {};
  const cleanName = String(username || "").trim().slice(0, 40);
  const cleanPass = String(password || "");
  if (!cleanName) return res.status(400).json({ error: "يرجى إدخال اسم المستخدم" });
  if (cleanPass.length < 4) return res.status(400).json({ error: "كلمة المرور يجب أن تكون 4 أحرف على الأقل" });

  const db = readDb();
  const exists = db.users.some((u) => u.id.toLowerCase() === cleanName.toLowerCase());
  if (exists) return res.status(409).json({ error: "هذا الاسم مسجل مسبقاً. استخدم تبويب تسجيل الدخول." });

  const user = {
    id: cleanName,
    name: cleanName,
    contact: String(contact || "").trim().slice(0, 60),
    provider: "local",
    passwordHash: hashPassword(cleanPass),
    balance: 0,
    createdAt: new Date().toISOString()
  };
  db.users.push(user);
  writeDb(db);
  res.json({ ok: true, user: safeUser(user) });
});

// تسجيل دخول لحساب موجود فقط بالاسم وكلمة المرور
app.post("/api/auth/login", (req, res) => {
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

  res.json({ ok: true, user: safeUser(user) });
});

// إكمال الدخول عبر غوغل
app.post("/api/auth/google", async (req, res) => {
  const { credential } = req.body || {};
  if (!GOOGLE_CLIENT_ID) {
    return res.status(400).json({ error: "لم يتم ضبط GOOGLE_CLIENT_ID على السيرفر بعد." });
  }
  try {
    const payload = await verifyGoogleCredential(credential);
    const db = readDb();
    const googleId = `google_${payload.sub}`;
    let user = db.users.find((u) => u.googleSub === payload.sub || u.id === googleId);

    if (!user) {
      user = {
        id: googleId,
        googleSub: payload.sub,
        name: String(payload.name || payload.email || "مستخدم غوغل").trim().slice(0, 50),
        contact: String(payload.email || "").trim().slice(0, 80),
        provider: "google",
        passwordHash: null,
        balance: 0,
        createdAt: new Date().toISOString()
      };
      db.users.push(user);
      writeDb(db);
    }
    res.json({ ok: true, user: safeUser(user) });
  } catch (err) {
    res.status(401).json({ error: err.message || "فشل تسجيل الدخول عبر غوغل" });
  }
});

app.get("/api/bootstrap", (req, res) => {
  const userId = String(req.query.userId || "").trim();
  const db = readDb();
  const user = db.users.find((u) => u.id.toLowerCase() === userId.toLowerCase());
  if (!user) return res.status(401).json({ error: "يجب تسجيل الدخول أولاً" });

  const hasQr = fs.existsSync(path.join(PUBLIC_DIR, "shamcash-qr.png"));
  res.json({
    packages: db.packages,
    user: safeUser(user),
    payment: {
      method: "ShamCash",
      address: SHAMCASH_ADDRESS,
      qrUrl: hasQr ? "/shamcash-qr.png" : null
    },
    myDeposits: db.depositRequests.filter((d) => d.userId === user.id).slice(0, 20),
    myOrders: db.orders.filter((o) => o.userId === user.id).slice(0, 20)
  });
});

app.post("/api/deposits", (req, res) => {
  const { userId, amount, txRef, note } = req.body || {};
  const numAmount = Number(amount);
  if (!userId || !Number.isFinite(numAmount) || numAmount <= 0) {
    return res.status(400).json({ error: "يرجى إدخال مبلغ صحيح أكبر من 0" });
  }
  const cleanRef = String(txRef || note || "").trim();
  if (!cleanRef) {
    return res.status(400).json({ error: "يرجى إدخال رقم العملية أو ملاحظة التحويل" });
  }

  const db = readDb();
  const user = db.users.find((u) => u.id.toLowerCase() === String(userId).trim().toLowerCase());
  if (!user) return res.status(401).json({ error: "الحساب غير موجود" });

  const item = {
    id: "DEP-" + Date.now(),
    userId: user.id,
    userName: user.name,
    amount: Number(numAmount.toFixed(2)),
    txRef: cleanRef.slice(0, 120),
    status: "pending",
    createdAt: new Date().toISOString(),
    approvedAt: null
  };
  db.depositRequests.unshift(item);
  writeDb(db);
  res.json({ ok: true, request: item });
});

app.post("/api/orders", async (req, res) => {
  const { userId, packageId, playerId, quantity } = req.body || {};
  const cleanPlayerId = String(playerId || "").trim();
  if (!cleanPlayerId) {
    return res.status(400).json({ error: "يرجى إدخال Player ID الخاص بـ Free Fire" });
  }
  const qty = Math.max(1, Math.min(50, parseInt(quantity || 1, 10) || 1));

  const db = readDb();
  const user = db.users.find((u) => u.id.toLowerCase() === String(userId || "").trim().toLowerCase());
  if (!user) return res.status(401).json({ error: "يجب تسجيل الدخول أولاً" });

  const pkg = db.packages.find((p) => p.id === packageId);
  if (!pkg) return res.status(404).json({ error: "الباقة غير موجودة" });

  const balance = Number(user.balance || 0);
  const totalPrice = Number((Number(pkg.price) * qty).toFixed(2));
  if (balance < totalPrice) {
    return res.status(400).json({
      error: `رصيدك غير كافٍ (${balance.toFixed(2)}). الإجمالي المطلوب ${totalPrice.toFixed(2)}. اشحن محفظتك عبر شام كاش أولاً.`
    });
  }

  user.balance = Number((balance - totalPrice).toFixed(2));
  const totalDiamonds = (Number(pkg.diamonds) || 0) * qty;

  const order = {
    id: "ORD-" + Date.now(),
    userId: user.id,
    playerId: cleanPlayerId.slice(0, 30),
    packageId: pkg.id,
    packageName: pkg.name,
    quantity: qty,
    totalDiamonds,
    price: totalPrice,
    status: "paid_from_wallet",
    provider: null,
    createdAt: new Date().toISOString()
  };

  db.orders.unshift(order);
  writeDb(db);

  try {
    order.provider = await dispatchToG2Bulk(order);
    const freshDb = readDb();
    const stored = freshDb.orders.find((o) => o.id === order.id);
    if (stored) stored.provider = order.provider;
    writeDb(freshDb);
  } catch (err) {
    order.provider = { mode: "live", status: "dispatch_failed", error: err.message };
  }

  res.json({ ok: true, balance: user.balance, order });
});

app.get("/api/admin/overview", checkAdminPass, (req, res) => {
  const db = readDb();
  res.json({
    users: db.users.map(safeUser),
    depositRequests: db.depositRequests,
    orders: db.orders,
    g2bulkConfigured: Boolean(G2BULK_BASE_URL && G2BULK_API_KEY)
  });
});

app.post("/api/admin/deposits/:id/approve", checkAdminPass, (req, res) => {
  const db = readDb();
  const dep = db.depositRequests.find((d) => d.id === req.params.id);
  if (!dep) return res.status(404).json({ error: "طلب الإيداع غير موجود" });
  if (dep.status !== "pending") {
    return res.status(400).json({ error: "تمت معالجة هذا الطلب مسبقاً" });
  }

  const user = db.users.find((u) => u.id === dep.userId);
  if (!user) return res.status(404).json({ error: "المستخدم غير موجود" });

  user.balance = Number((Number(user.balance || 0) + Number(dep.amount)).toFixed(2));
  dep.status = "approved";
  dep.approvedAt = new Date().toISOString();

  writeDb(db);
  res.json({ ok: true, balance: user.balance, request: dep });
});

app.post("/api/admin/deposits/:id/reject", checkAdminPass, (req, res) => {
  const db = readDb();
  const dep = db.depositRequests.find((d) => d.id === req.params.id);
  if (!dep) return res.status(404).json({ error: "طلب الإيداع غير موجود" });
  if (dep.status !== "pending") {
    return res.status(400).json({ error: "تمت معالجة هذا الطلب مسبقاً" });
  }
  dep.status = "rejected";
  dep.approvedAt = new Date().toISOString();
  writeDb(db);
  res.json({ ok: true, request: dep });
});

app.listen(PORT, () => {
  console.log(`NexusTopUp v4.2 running on http://localhost:${PORT}`);
});
