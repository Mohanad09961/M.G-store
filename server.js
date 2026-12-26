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
const PRICE_VERSION = 9; // أسعار الشرق الأوسط حسب كلفة G2Bulk (كانون الأول 2026)
// باقات قديمة من db.json السابق (مو من باقات الشرق الأوسط) بتنشال عند الترقية
const OBSOLETE_IDS = ["ff-341", "ff-572", "ff-1166", "ff-weekly"];
// الأسعار يلي بتتحدث مرة وحدة على قاعدة البيانات الموجودة
const REPRICED_IDS = ["ff-110", "ff-231", "ff-583", "ff-1188", "ff-2420", "ff-week", "ff-month", "pubg-60", "pubg-325", "pubg-660", "pubg-1800", "card-apple-5", "card-apple-10", "card-apple-25", "card-apple-50", "card-apple-100", "dc-nitro-basic-1m"];
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const G2BULK_BASE_URL = (process.env.G2BULK_BASE_URL || "https://api.g2bulk.com").replace(/\/+$/, "");
const G2BULK_API_KEY = process.env.G2BULK_API_KEY || "";

const SHAMCASH_ADDRESS = "eea0e19846534af31fec90feae6da7bb";

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin",
    "Strict-Transport-Security": "max-age=31536000",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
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

function defaultCategories() {
  return [
    { id: "games", name: "قسم الألعاب", icon: "🎮", tag: "GAMES" },
    { id: "apps", name: "قسم شحن التطبيقات", icon: "📱", tag: "APPS" },
    { id: "ai", name: "أدوات الذكاء الاصطناعي", icon: "🤖", tag: "AI TOOLS" },
    { id: "cards", name: "بطاقات رقمية", icon: "🎁", tag: "GIFT CARDS" }
  ];
}

function defaultDb() {
  return {
    categories: defaultCategories(),
    packages: [
      // 1. Free Fire
      { id: "ff-110", name: "110 جوهرة Free Fire", diamonds: 110, price: 1.00, category: "games", game: "freefire", type: "id_topup" },
      { id: "ff-231", name: "231 جوهرة Free Fire", diamonds: 231, price: 1.99, category: "games", game: "freefire", type: "id_topup" },
      { id: "ff-583", name: "583 جوهرة Free Fire", diamonds: 583, price: 4.99, category: "games", game: "freefire", type: "id_topup" },
      { id: "ff-1188", name: "1188 جوهرة Free Fire", diamonds: 1188, price: 9.99, category: "games", game: "freefire", type: "id_topup" },
      { id: "ff-2420", name: "2420 جوهرة Free Fire", diamonds: 2420, price: 19.75, category: "games", game: "freefire", type: "id_topup" },
      { id: "ff-week", name: "العضوية الأسبوعية Free Fire", diamonds: 0, price: 2.05, category: "games", game: "freefire", type: "id_topup" },
      { id: "ff-month", name: "العضوية الشهرية Free Fire", diamonds: 0, price: 9.99, category: "games", game: "freefire", type: "id_topup" },

      // 2. PUBG Mobile
      { id: "pubg-60", name: "60 UC PUBG Mobile", diamonds: 0, price: 1.00, category: "games", game: "pubg", type: "id_topup" },
      { id: "pubg-180", name: "180 UC PUBG Mobile", diamonds: 0, price: 3.65, category: "games", game: "pubg", type: "id_topup" },
      { id: "pubg-325", name: "325 UC PUBG Mobile", diamonds: 0, price: 4.99, category: "games", game: "pubg", type: "id_topup" },
      { id: "pubg-660", name: "660 UC PUBG Mobile", diamonds: 0, price: 9.99, category: "games", game: "pubg", type: "id_topup" },
      { id: "pubg-1800", name: "1800 UC PUBG Mobile", diamonds: 0, price: 24.99, category: "games", game: "pubg", type: "id_topup" },

      // 3. Mobile Legends
      { id: "mlbb-86", name: "86 Diamonds MLBB", diamonds: 0, price: 1.85, category: "games", game: "mlbb", type: "id_topup" },
      { id: "mlbb-172", name: "172 Diamonds MLBB", diamonds: 0, price: 3.65, category: "games", game: "mlbb", type: "id_topup" },
      { id: "mlbb-257", name: "257 Diamonds MLBB", diamonds: 0, price: 5.35, category: "games", game: "mlbb", type: "id_topup" },
      { id: "mlbb-706", name: "706 Diamonds MLBB", diamonds: 0, price: 14.20, category: "games", game: "mlbb", type: "id_topup" },

      // 4. COD Mobile
      { id: "codm-80", name: "80 CP COD Mobile", diamonds: 0, price: 1.45, category: "games", game: "codm", type: "id_topup" },
      { id: "codm-420", name: "420 CP COD Mobile", diamonds: 0, price: 6.40, category: "games", game: "codm", type: "id_topup" },
      { id: "codm-880", name: "880 CP COD Mobile", diamonds: 0, price: 12.60, category: "games", game: "codm", type: "id_topup" },
      { id: "codm-2400", name: "2400 CP COD Mobile", diamonds: 0, price: 31.00, category: "games", game: "codm", type: "id_topup" },

      // 5. Roblox
      { id: "rbx-400", name: "400 Robux", diamonds: 0, price: 6.20, category: "games", game: "roblox", type: "code_delivery" },
      { id: "rbx-800", name: "800 Robux", diamonds: 0, price: 11.90, category: "games", game: "roblox", type: "code_delivery" },
      { id: "rbx-1700", name: "1700 Robux", diamonds: 0, price: 23.50, category: "games", game: "roblox", type: "code_delivery" },

      // 6. eFootball
      { id: "ef-130", name: "130 Coins eFootball", diamonds: 0, price: 1.60, category: "games", game: "efootball", type: "manual" },
      { id: "ef-550", name: "550 Coins eFootball", diamonds: 0, price: 6.30, category: "games", game: "efootball", type: "manual" },
      { id: "ef-1040", name: "1040 Coins eFootball", diamonds: 0, price: 11.60, category: "games", game: "efootball", type: "manual" },

      // 7. Genshin Impact
      { id: "gi-60", name: "60 Genesis Crystals", diamonds: 0, price: 1.35, category: "games", game: "genshin", type: "id_topup" },
      { id: "gi-330", name: "330 Genesis Crystals", diamonds: 0, price: 6.20, category: "games", game: "genshin", type: "id_topup" },
      { id: "gi-1090", name: "1090 Genesis Crystals", diamonds: 0, price: 18.20, category: "games", game: "genshin", type: "id_topup" },

      // 8. Valorant
      { id: "val-475", name: "475 VP Valorant", diamonds: 0, price: 6.10, category: "games", game: "valorant", type: "code_delivery" },
      { id: "val-1000", name: "1000 VP Valorant", diamonds: 0, price: 12.20, category: "games", game: "valorant", type: "code_delivery" },
      { id: "val-2050", name: "2050 VP Valorant", diamonds: 0, price: 24.10, category: "games", game: "valorant", type: "code_delivery" },

      // 9. Fortnite
      { id: "fn-1000", name: "1000 V-Bucks Fortnite", diamonds: 0, price: 10.50, category: "games", game: "fortnite", type: "code_delivery" },
      { id: "fn-2800", name: "2800 V-Bucks Fortnite", diamonds: 0, price: 26.50, category: "games", game: "fortnite", type: "code_delivery" },

      // 10. Brawl Stars
      { id: "bs-30", name: "30 Gems Brawl Stars", diamonds: 0, price: 2.60, category: "games", game: "brawlstars", type: "manual" },
      { id: "bs-80", name: "80 Gems Brawl Stars", diamonds: 0, price: 6.20, category: "games", game: "brawlstars", type: "manual" },
      { id: "bs-170", name: "170 Gems Brawl Stars", diamonds: 0, price: 12.20, category: "games", game: "brawlstars", type: "manual" },

      // 11. Clash of Clans
      { id: "coc-80", name: "80 Gems Clash of Clans", diamonds: 0, price: 1.45, category: "games", game: "coc", type: "manual" },
      { id: "coc-500", name: "500 Gems Clash of Clans", diamonds: 0, price: 6.10, category: "games", game: "coc", type: "manual" },
      { id: "coc-1200", name: "1200 Gems Clash of Clans", diamonds: 0, price: 12.20, category: "games", game: "coc", type: "manual" },

      // 12. FC Mobile
      { id: "fcm-100", name: "100 FC Points", diamonds: 0, price: 1.45, category: "games", game: "fcmobile", type: "manual" },
      { id: "fcm-520", name: "520 FC Points", diamonds: 0, price: 6.20, category: "games", game: "fcmobile", type: "manual" },
      { id: "fcm-1070", name: "1070 FC Points", diamonds: 0, price: 12.20, category: "games", game: "fcmobile", type: "manual" },

      // Apps (موسّع: تيليغرام، تيك توك، ديسكورد، سبوتيفاي، نتفليكس، يوتيوب، سناب، إكس، إنستا، كانفا، كاب كات)
      { id: "tg-stars-50", name: "50 نجمة Telegram", diamonds: 0, price: 1.40, category: "apps", type: "manual" },
      { id: "tg-stars-100", name: "100 نجمة Telegram", diamonds: 0, price: 2.60, category: "apps", type: "manual" },
      { id: "tg-stars-250", name: "250 نجمة Telegram", diamonds: 0, price: 6.30, category: "apps", type: "manual" },
      { id: "tg-stars-500", name: "500 نجمة Telegram", diamonds: 0, price: 12.20, category: "apps", type: "manual" },
      { id: "tg-stars-1000", name: "1000 نجمة Telegram", diamonds: 0, price: 23.80, category: "apps", type: "manual" },
      { id: "tg-premium-1m", name: "Telegram Premium (شهر)", diamonds: 0, price: 6.50, category: "apps", type: "manual" },
      { id: "tg-premium-3m", name: "Telegram Premium (3 أشهر)", diamonds: 0, price: 17.50, category: "apps", type: "manual" },
      { id: "tg-premium-12m", name: "Telegram Premium (سنة)", diamonds: 0, price: 42.00, category: "apps", type: "manual" },

      { id: "tt-coins-100", name: "100 عملة TikTok", diamonds: 0, price: 1.65, category: "apps", type: "manual" },
      { id: "tt-coins-350", name: "350 عملة TikTok", diamonds: 0, price: 5.50, category: "apps", type: "manual" },
      { id: "tt-coins-700", name: "700 عملة TikTok", diamonds: 0, price: 10.80, category: "apps", type: "manual" },
      { id: "tt-coins-1400", name: "1400 عملة TikTok", diamonds: 0, price: 21.20, category: "apps", type: "manual" },
      { id: "tt-coins-3500", name: "3500 عملة TikTok", diamonds: 0, price: 52.00, category: "apps", type: "manual" },

      { id: "dc-nitro-basic-1m", name: "Discord Nitro Basic (شهر)", diamonds: 0, price: 4.70, category: "apps", type: "manual" },
      { id: "dc-nitro-1m", name: "Discord Nitro (شهر)", diamonds: 0, price: 12.20, category: "apps", type: "manual" },
      { id: "dc-nitro-12m", name: "Discord Nitro (سنة)", diamonds: 0, price: 118.00, category: "apps", type: "manual" },

      { id: "spot-1m", name: "Spotify Premium (شهر)", diamonds: 0, price: 4.50, category: "apps", type: "manual" },
      { id: "spot-3m", name: "Spotify Premium (3 أشهر)", diamonds: 0, price: 12.50, category: "apps", type: "manual" },

      { id: "yt-1m", name: "YouTube Premium (شهر)", diamonds: 0, price: 4.80, category: "apps", type: "manual" },
      { id: "nf-1m", name: "Netflix UHD (شهر)", diamonds: 0, price: 8.50, category: "apps", type: "manual" },

      { id: "snap-plus-1m", name: "Snapchat+ (شهر)", diamonds: 0, price: 5.20, category: "apps", type: "manual" },
      { id: "x-prem-1m", name: "X Premium (شهر)", diamonds: 0, price: 10.50, category: "apps", type: "manual" },
      { id: "ig-meta-1m", name: "Meta Verified (شهر)", diamonds: 0, price: 14.50, category: "apps", type: "manual" },
      { id: "canva-pro-1m", name: "Canva Pro (شهر)", diamonds: 0, price: 4.90, category: "apps", type: "manual" },
      { id: "capcut-pro-1m", name: "CapCut Pro (شهر)", diamonds: 0, price: 7.50, category: "apps", type: "manual" },
      { id: "capcut-pro-12m", name: "CapCut Pro (سنة)", diamonds: 0, price: 68.00, category: "apps", type: "manual" },
      { id: "zoom-pro-1m", name: "Zoom Pro (شهر)", diamonds: 0, price: 17.50, category: "apps", type: "manual" },
      { id: "linkedin-prem-1m", name: "LinkedIn Premium Career (شهر)", diamonds: 0, price: 34.00, category: "apps", type: "manual" },
      { id: "duolingo-super-1m", name: "Duolingo Super (شهر)", diamonds: 0, price: 8.50, category: "apps", type: "manual" },
      { id: "twitch-sub-1m", name: "Twitch Subscription (شهر)", diamonds: 0, price: 6.20, category: "apps", type: "manual" },

      // AI Tools (موسّع لأقصى حد: ChatGPT، Claude، Gemini، Perplexity، Midjourney، Cursor، GitHub Copilot، Runway، ElevenLabs، Grok، Notion AI، Poe)
      { id: "ai-chatgpt-go", name: "ChatGPT Go (شهر)", diamonds: 0, price: 9.50, category: "ai", type: "manual" },
      { id: "ai-chatgpt-plus", name: "ChatGPT Plus (شهر)", diamonds: 0, price: 24.00, category: "ai", type: "manual" },
      { id: "ai-chatgpt-team", name: "ChatGPT Team (شهر)", diamonds: 0, price: 34.00, category: "ai", type: "manual" },
      { id: "ai-chatgpt-pro", name: "ChatGPT Pro (شهر)", diamonds: 0, price: 225.00, category: "ai", type: "manual" },

      { id: "ai-claude-pro", name: "Claude Pro (شهر)", diamonds: 0, price: 24.50, category: "ai", type: "manual" },
      { id: "ai-claude-max-5x", name: "Claude Max 5x (شهر)", diamonds: 0, price: 115.00, category: "ai", type: "manual" },
      { id: "ai-claude-max-20x", name: "Claude Max 20x (شهر)", diamonds: 0, price: 225.00, category: "ai", type: "manual" },

      { id: "ai-gemini-pro", name: "Gemini Pro / AI Studio (شهر)", diamonds: 0, price: 23.00, category: "ai", type: "manual" },
      { id: "ai-gemini-ultra", name: "Gemini Ultra (شهر)", diamonds: 0, price: 265.00, category: "ai", type: "manual" },

      { id: "ai-perplexity-pro", name: "Perplexity Pro (شهر)", diamonds: 0, price: 23.50, category: "ai", type: "manual" },
      { id: "ai-perplexity-1y", name: "Perplexity Pro (سنة)", diamonds: 0, price: 220.00, category: "ai", type: "manual" },

      { id: "ai-midjourney-basic", name: "Midjourney Basic (شهر)", diamonds: 0, price: 12.50, category: "ai", type: "manual" },
      { id: "ai-midjourney-std", name: "Midjourney Standard (شهر)", diamonds: 0, price: 34.00, category: "ai", type: "manual" },
      { id: "ai-midjourney-pro", name: "Midjourney Pro (شهر)", diamonds: 0, price: 68.00, category: "ai", type: "manual" },

      { id: "ai-cursor-pro", name: "Cursor Pro (شهر)", diamonds: 0, price: 23.50, category: "ai", type: "manual" },
      { id: "ai-cursor-biz", name: "Cursor Business (شهر)", diamonds: 0, price: 46.00, category: "ai", type: "manual" },
      { id: "ai-copilot-pro", name: "GitHub Copilot Pro (شهر)", diamonds: 0, price: 12.50, category: "ai", type: "manual" },

      { id: "ai-runway-std", name: "Runway Standard (شهر)", diamonds: 0, price: 16.50, category: "ai", type: "manual" },
      { id: "ai-runway-pro", name: "Runway Pro (شهر)", diamonds: 0, price: 39.00, category: "ai", type: "manual" },
      { id: "ai-eleven-starter", name: "ElevenLabs Starter (شهر)", diamonds: 0, price: 6.90, category: "ai", type: "manual" },
      { id: "ai-eleven-creator", name: "ElevenLabs Creator (شهر)", diamonds: 0, price: 25.00, category: "ai", type: "manual" },
      { id: "ai-grok-super", name: "SuperGrok (شهر)", diamonds: 0, price: 34.00, category: "ai", type: "manual" },
      { id: "ai-notion-ai", name: "Notion AI (شهر)", diamonds: 0, price: 12.50, category: "ai", type: "manual" },
      { id: "ai-poe-sub", name: "Poe Subscription (شهر)", diamonds: 0, price: 23.00, category: "ai", type: "manual" },

      // Gift Cards (موسّع لأقصى حد: Apple، Google Play، PlayStation، Xbox، Steam، Amazon، Netflix، Spotify)
      { id: "card-apple-5", name: "بطاقة Apple iTunes $5", diamonds: 0, price: 6.90, category: "cards", type: "code_delivery" },
      { id: "card-apple-10", name: "بطاقة Apple iTunes $10", diamonds: 0, price: 13.50, category: "cards", type: "code_delivery" },
      { id: "card-apple-25", name: "بطاقة Apple iTunes $25", diamonds: 0, price: 33.90, category: "cards", type: "code_delivery" },
      { id: "card-apple-50", name: "بطاقة Apple iTunes $50", diamonds: 0, price: 59.90, category: "cards", type: "code_delivery" },
      { id: "card-apple-100", name: "بطاقة Apple iTunes $100", diamonds: 0, price: 115.00, category: "cards", type: "code_delivery" },

      { id: "card-google-5", name: "بطاقة Google Play $5", diamonds: 0, price: 6.10, category: "cards", type: "code_delivery" },
      { id: "card-google-10", name: "بطاقة Google Play $10", diamonds: 0, price: 11.80, category: "cards", type: "code_delivery" },
      { id: "card-google-25", name: "بطاقة Google Play $25", diamonds: 0, price: 28.50, category: "cards", type: "code_delivery" },
      { id: "card-google-50", name: "بطاقة Google Play $50", diamonds: 0, price: 56.00, category: "cards", type: "code_delivery" },

      { id: "card-psn-10", name: "بطاقة PlayStation $10", diamonds: 0, price: 11.90, category: "cards", type: "code_delivery" },
      { id: "card-psn-25", name: "بطاقة PlayStation $25", diamonds: 0, price: 28.80, category: "cards", type: "code_delivery" },
      { id: "card-psn-50", name: "بطاقة PlayStation $50", diamonds: 0, price: 56.50, category: "cards", type: "code_delivery" },
      { id: "card-psn-100", name: "بطاقة PlayStation $100", diamonds: 0, price: 111.00, category: "cards", type: "code_delivery" },

      { id: "card-xbox-10", name: "بطاقة Xbox $10", diamonds: 0, price: 11.80, category: "cards", type: "code_delivery" },
      { id: "card-xbox-25", name: "بطاقة Xbox $25", diamonds: 0, price: 28.50, category: "cards", type: "code_delivery" },
      { id: "card-xbox-50", name: "بطاقة Xbox $50", diamonds: 0, price: 56.00, category: "cards", type: "code_delivery" },

      { id: "card-steam-5", name: "بطاقة Steam $5", diamonds: 0, price: 6.20, category: "cards", type: "code_delivery" },
      { id: "card-steam-10", name: "بطاقة Steam $10", diamonds: 0, price: 11.90, category: "cards", type: "code_delivery" },
      { id: "card-steam-20", name: "بطاقة Steam $20", diamonds: 0, price: 23.20, category: "cards", type: "code_delivery" },
      { id: "card-steam-50", name: "بطاقة Steam $50", diamonds: 0, price: 56.50, category: "cards", type: "code_delivery" },

      { id: "card-amazon-10", name: "بطاقة Amazon $10", diamonds: 0, price: 11.80, category: "cards", type: "code_delivery" },
      { id: "card-amazon-25", name: "بطاقة Amazon $25", diamonds: 0, price: 28.50, category: "cards", type: "code_delivery" },
      { id: "card-amazon-50", name: "بطاقة Amazon $50", diamonds: 0, price: 56.00, category: "cards", type: "code_delivery" },
      { id: "card-netflix-25", name: "بطاقة Netflix $25", diamonds: 0, price: 28.90, category: "cards", type: "code_delivery" },
      { id: "card-spotify-30", name: "بطاقة Spotify $30", diamonds: 0, price: 34.50, category: "cards", type: "code_delivery" }
    ],
    codes: {},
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
  const upgrading = data.priceVersion !== PRICE_VERSION;
  const prices = { ...(data.prices || {}) };
  if (upgrading) for (const id of REPRICED_IDS) delete prices[id];
  const allowedCats = new Set(base.categories.map((c) => c.id));
  const savedPkgs = Array.isArray(data.packages)
    ? data.packages.filter((p) => allowedCats.has(p.category || "games") && !(upgrading && OBSOLETE_IDS.includes(p.id)))
    : [];
  if (upgrading) {
    for (const p of savedPkgs) {
      if (REPRICED_IDS.includes(p.id)) p.price = base.packages.find((b) => b.id === p.id).price;
    }
  }
  const existingIds = new Set(savedPkgs.map((p) => p.id));
  // الباقات المحفوظة بدون game/category بتاخدها من الافتراضي، وبترتيب الافتراضي
  const byId = new Map(savedPkgs.map((p) => [p.id, p]));
  const baseIds = new Set(base.packages.map((p) => p.id));
  const mergedPkgs = [
    ...base.packages.map((p) => (existingIds.has(p.id) ? { ...p, ...byId.get(p.id) } : p)),
    ...savedPkgs.filter((p) => !baseIds.has(p.id))
  ];
  const packages = mergedPkgs.map((p) => ({
    ...p,
    category: p.category || "games",
    type: ["id_topup", "code_delivery", "manual"].includes(p.type) ? p.type : "id_topup",
    price: Number(prices[p.id]) > 0 ? Number(prices[p.id]) : Number(p.price || 1)
  }));
  return {
    categories: (() => {
      const allowed = new Set(base.categories.map((c) => c.id));
      const list = Array.isArray(data.categories) ? data.categories.filter((c) => allowed.has(c.id)) : [];
      return list.length === base.categories.length ? list : base.categories;
    })(),
    packages,
    codes: data.codes && typeof data.codes === "object" ? data.codes : {},
    prices,
    priceVersion: PRICE_VERSION,
    g2: { game: data.g2?.game || "", games: data.g2?.games || {}, names: data.g2?.names || {}, map: data.g2?.map || {}, vouchers: data.g2?.vouchers || {} },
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

function session(user) {
  return { ...safeUser(user), id: createToken(user) };
}

function clean(value, max) {
  return String(value || "").replace(/[<>"'`&\\]/g, "").trim().slice(0, max);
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

// كل لعبة بالموقع ترتبط بلعبتها فقط عند G2Bulk. الألعاب التي تحتاج Server ID تبقى يدوية
const LINKABLE = { freefire: /free[\s_-]?fire/i, pubg: /pubg/i, codm: /codm|call[\s_-]?of[\s_-]?duty/i };
const localGame = (pkg) => pkg.game || (String(pkg.id).startsWith("ff-") ? "freefire" : "");
const fitsGame = (local, x) => LINKABLE[local].test(x.code + " " + (x.name || ""));
function gameCode(db, pkg) {
  const local = localGame(pkg);
  const code = db.g2.games?.[local] || (local === "freefire" ? db.g2.game : "");
  return code && LINKABLE[local]?.test(code + " " + (db.g2.names?.[local] || "")) ? code : "";
}

// ===== ربط تلقائي: منطقة الشرق الأوسط + مطابقة الباقات مع كتالوج G2Bulk =====
// يعبّي الناقص فقط (ما بيمسح اختيارات الأدمن). الأكواد (بطاقات/اشتراكات) تبقى يدوية لأنها تختلف بالبلد والقيمة
const ME_RE = /middle[\s_-]?east|mena|saudi|(^|[^a-z])(me|sa|ksa)([^a-z]|$)/i;
function suggestCatalogue(p, list) {
  if (p.id === "ff-week" || p.id === "ff-month") {
    const re = p.id === "ff-week" ? /^weekly membership$/i : /^monthly membership$/i;
    return list.find((c) => re.test(String(c.name).trim()))?.name;
  }
  const amount = p.diamonds || String(p.name).match(/^\d+/)?.[0];
  return amount && list.find((c) => new RegExp(`^${amount}\\s*(UC|CP|Diamonds)?$`, "i").test(String(c.name).replace(/,/g, "").trim()))?.name;
}
function pickMiddleEast(local, candidates) {
  const me = candidates.filter((x) => ME_RE.test(`${x.code} ${x.name || ""}`));
  if (me.length === 1) return me[0];
  if (me.length > 1) return me.find((x) => /middle[\s_-]?east/i.test(`${x.code} ${x.name || ""}`)) || null;
  // PUBG وCODM غالباً نسخة عالمية وحيدة. Free Fire لازم تكون ميدل ايست صريحة
  return local !== "freefire" && candidates.length === 1 ? candidates[0] : null;
}
let autoLinking = false;
async function autoLinkG2() {
  const report = { games: {}, mapped: 0, skipped: [], notes: [] };
  if (!G2BULK_API_KEY || autoLinking) return report;
  autoLinking = true;
  try {
    const all = (await g2("/v1/games")).games || [];
    const db0 = readDb();
    const picks = {};
    for (const local of Object.keys(LINKABLE)) {
      let code = db0.g2.games?.[local] || (local === "freefire" ? db0.g2.game : "");
      let found = code && all.find((x) => x.code === code && fitsGame(local, x));
      if (!found) {
        found = pickMiddleEast(local, all.filter((x) => fitsGame(local, x)));
        if (!found) { report.notes.push(`${local}: ما لقيت لعبة ميدل ايست عند G2Bulk، اختارها يدوياً`); continue; }
        const info = (await g2("/v1/games/fields", { body: { game: found.code } })).info;
        if ((info?.fields || []).some((x) => /server|char/i.test(x))) { report.notes.push(`${found.name || found.code} تحتاج Server ID: تُركت يدوية`); continue; }
      }
      const catalogue = (await g2(`/v1/games/${encodeURIComponent(found.code)}/catalogue`)).catalogues || [];
      picks[local] = { found, catalogue };
      report.games[local] = found.code;
    }
    await commit((db) => {
      for (const [local, { found, catalogue }] of Object.entries(picks)) {
        db.g2.games = { ...(db.g2.games || {}), [local]: found.code };
        db.g2.names = { ...(db.g2.names || {}), [local]: String(found.name || "").slice(0, 120) };
        if (local === "freefire") db.g2.game = found.code;
        for (const p of db.packages) {
          if (p.type !== "id_topup" || localGame(p) !== local || db.g2.map[p.id]) continue;
          const name = suggestCatalogue(p, catalogue);
          if (!name) { report.skipped.push(`${p.name}: ما في باقة مطابقة`); continue; }
          const cost = Number(catalogue.find((c) => c.name === name)?.amount);
          if (cost > p.price) { report.skipped.push(`${p.name}: الكلفة $${cost.toFixed(2)} أعلى من سعر البيع $${Number(p.price).toFixed(2)}`); continue; }
          db.g2.map[p.id] = name;
          report.mapped++;
        }
      }
    });
  } catch (err) {
    report.notes.push("تعذر الربط التلقائي: " + err.message);
  } finally {
    autoLinking = false;
  }
  return report;
}

function refund(db, order) {
  const user = db.users.find((u) => u.id === order.userId);
  if (!user) throw new HttpError(404, "المستخدم غير موجود");
  user.balance = Number((Number(user.balance || 0) + Number(order.price)).toFixed(2));
  order.status = "refunded";
}

async function sendToG2Bulk(order) {
  let result;
  try {
    // لا ترسل طلباً كلفته أعلى من سعر البيع أو لا يمكن معرفة كلفته
    const list = (await g2(`/v1/games/${encodeURIComponent(order.g2.game)}/catalogue`)).catalogues || [];
    const cost = Number(list.find((c) => c.name === order.g2.catalogue)?.amount);
    if (!(cost > 0)) throw new Error("لم يُرسل: الباقة غير موجودة عند G2Bulk");
    if (cost >= Number(order.price)) throw new Error(`لم يُرسل: الكلفة $${cost} أعلى من أو تساوي سعر البيع، عدّل السعر`);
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

// ===== أكواد G2Bulk: لا يُشترى أي كود إلا بعد طلب زبون =====
const voucherId = (db, pkg) => (G2BULK_API_KEY && pkg.type !== "id_topup" && db.g2.vouchers?.[pkg.id]) || null;
const ownStock = (db, pkg) => (Array.isArray(db.codes?.[pkg.id]) ? db.codes[pkg.id].length : 0);

function publicPackage(db, p) {
  const stock = ownStock(db, p);
  if (voucherId(db, p) && !(p.type === "code_delivery" && stock)) return { ...p, type: "code_delivery", auto: true, stockCount: 10 };
  return { ...p, stockCount: stock };
}

async function finishVoucher(id, change) {
  await commit((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (o && (o.status === "sending" || o.status === "processing")) change(db, o);
  });
}

async function buyVoucher(order) {
  const refundIt = (note) => finishVoucher(order.id, (db, o) => { refund(db, o); o.note = note; });
  let product;
  try {
    product = (await g2(`/v1/products/${order.g2.productId}`)).product;
  } catch (err) {
    return refundIt("تعذر الوصول للمورد وتم الاسترجاع");
  }
  // قبل الشراء: لا شيء انخصم من المورد، فالاسترجاع آمن
  if (!(product?.stock >= 1)) return refundIt("الكود غير متوفر عند المورد وتم الاسترجاع");
  if (!(Number(product.unit_price) > 0 && Number(product.unit_price) < Number(order.price))) return refundIt("سعر المورد تغير وتم الاسترجاع");
  try {
    const json = await g2(`/v1/products/${order.g2.productId}/purchase`, {
      body: { quantity: 1, description: order.id },
      headers: { "X-Idempotency-Key": order.g2.key }
    });
    const items = json.delivery_items || [];
    if (!items.length && !json.order_id) throw new Error("رد غير مفهوم من G2Bulk");
    await finishVoucher(order.id, (db, o) => {
      if (json.order_id) o.g2.orderId = json.order_id;
      if (items.length) { o.deliveredCode = items.join(" | "); o.status = "done"; }
      else o.status = "processing";
    });
  } catch (err) {
    // رفض صريح = لم يتم الشراء. أي شيء آخر (انقطاع/خطأ خادم) = مراجعة يدوية
    if ([400, 401, 402, 403, 404, 422].includes(err.code)) return refundIt("رفض المورد الطلب وتم الاسترجاع");
    await finishVoucher(order.id, (db, o) => { o.status = "review"; o.note = err.message; });
  }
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
async function pollOrders() {
  if (polling || !G2BULK_API_KEY) return;
  polling = true;
  try {
    for (const order of readDb().orders.filter((o) => o.status === "processing" && o.g2?.orderId)) {
      try {
        if (order.g2.productId) { await pollVoucher(order); continue; }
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
  const user = userFromToken(db, (req.get("authorization") || "").replace(/^Bearer /, ""));
  if (!user) return res.status(401).json({ error: "يجب تسجيل الدخول أولاً" });

  const hasQr = fs.existsSync(path.join(PUBLIC_DIR, "shamcash-qr.png"));
  res.json({
    categories: db.categories,
    packages: db.packages.map((p) => publicPackage(db, p)),
    user: safeUser(user),
    customImages: fs.existsSync(path.join(PUBLIC_DIR, "img", "custom"))
      ? fs.readdirSync(path.join(PUBLIC_DIR, "img", "custom")).filter((f) => f.endsWith(".jpg")).map((f) => f.slice(0, -4))
      : [],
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
  const { userId, playerId, packageId } = req.body || {};
  const db = readDb();
  if (!userFromToken(db, userId)) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
  if (!/^\d{5,20}$/.test(String(playerId || ""))) throw new HttpError(400, "Player ID غير صحيح");
  const pkg = db.packages.find((p) => p.id === packageId);
  // ID لعبة أخرى لا يُفحص على لعبة G2Bulk المختارة
  const code = gameCode(db, pkg || { game: "freefire" });
  if (!code) return res.json({ ok: true, name: null });
  let result = null;
  try {
    result = await g2("/v1/games/checkPlayerId", { body: { game: code, user_id: String(playerId) } });
  } catch (err) {
    if (err.code === 400) throw new HttpError(400, "Player ID غير موجود");
    console.error("G2Bulk check:", err.message);
  }
  if (result && result.valid !== "valid") throw new HttpError(400, "Player ID غير موجود");
  res.json({ ok: true, name: result?.name || null });
}));

app.post("/api/orders", limit(60), route(async (req, res) => {
  const { userId, packageId, playerId, targetAccount, quantity, price } = req.body || {};
  const qty = Math.max(1, Math.min(50, parseInt(quantity || 1, 10) || 1));

  const { orders, balance, deliveredCodes } = await commit((db) => {
    const user = userFromToken(db, userId);
    if (!user) throw new HttpError(401, "يجب تسجيل الدخول أولاً");
    const pkg = db.packages.find((p) => p.id === packageId);
    if (!pkg) throw new HttpError(404, "الباقة غير موجودة");
    if (Number(price) !== pkg.price) throw new HttpError(409, "تغير السعر، راجع السعر الجديد وأكد مرة ثانية");

    const voucher = voucherId(db, pkg) && !(pkg.type === "code_delivery" && ownStock(db, pkg) >= qty) ? voucherId(db, pkg) : null;
    if (voucher && qty > 10) throw new HttpError(400, "الحد الأقصى 10 أكواد بالطلب");
    const type = voucher ? "voucher" : pkg.type || "id_topup";
    let cleanPlayerId = "";
    let cleanTarget = "";

    if (type === "id_topup") {
      cleanPlayerId = String(playerId || "").trim();
      if (!/^\d{5,20}$/.test(cleanPlayerId)) throw new HttpError(400, "Player ID يجب أن يكون أرقاماً فقط");
    } else if (type === "manual") {
      cleanTarget = clean(targetAccount, 120);
      if (!cleanTarget) throw new HttpError(400, "يرجى إدخال البريد الإلكتروني أو الحساب المطلوب تفعيله");
    } else if (type === "code_delivery") {
      const stock = Array.isArray(db.codes?.[pkg.id]) ? db.codes[pkg.id] : [];
      if (stock.length < qty) {
        throw new HttpError(400, `المخزون غير كافٍ. المتوفر حالياً: ${stock.length}`);
      }
    }

    const current = Number(user.balance || 0);
    const total = Number((pkg.price * qty).toFixed(2));
    if (current < total) {
      throw new HttpError(400, `رصيدك غير كافٍ (${current.toFixed(2)}). الإجمالي المطلوب ${total.toFixed(2)}. اشحن محفظتك عبر شام كاش أولاً.`);
    }
    user.balance = Number((current - total).toFixed(2));

    let pulledCodes = [];
    if (type === "code_delivery") {
      pulledCodes = db.codes[pkg.id].splice(0, qty);
    }

    const code = gameCode(db, pkg);
    const catalogue = type === "id_topup" && G2BULK_API_KEY && code && db.g2.map[pkg.id];
    const created = Array.from({ length: qty }, (_, idx) => ({
      id: "ORD-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex"),
      userId: user.id,
      playerId: cleanPlayerId,
      targetAccount: cleanTarget,
      deliveredCode: type === "code_delivery" ? pulledCodes[idx] : null,
      packageId: pkg.id,
      packageName: pkg.name,
      quantity: 1,
      price: pkg.price,
      status: type === "code_delivery" ? "done" : (catalogue || voucher ? "sending" : "paid_from_wallet"),
      g2: voucher ? { productId: voucher, key: crypto.randomUUID() } : catalogue ? { game: code, catalogue, key: crypto.randomUUID() } : null,
      createdAt: new Date().toISOString()
    }));
    db.orders.unshift(...created);
    return { orders: created, balance: user.balance, deliveredCodes: pulledCodes };
  });

  if (orders[0].g2?.productId) {
    for (const order of orders) await buyVoucher(order).catch((err) => console.error(err));
    const now = readDb().orders.filter((o) => orders.some((x) => x.id === o.id));
    if (now.every((o) => o.status === "refunded")) throw new HttpError(409, "تعذر شراء الكود، رجع المبلغ لرصيدك");
    const user = readDb().users.find((u) => u.id === orders[0].userId);
    return res.json({ ok: true, balance: user.balance, order: now[0], deliveredCodes: now.map((o) => o.deliveredCode).filter(Boolean) });
  }

  res.json({ ok: true, balance, order: orders[0], deliveredCodes });

  for (const order of orders.filter((o) => o.g2)) {
    await sendToG2Bulk(order).catch((err) => console.error(err));
  }
}));

app.get("/api/admin/g2bulk", checkAdminPass, route(async (req, res) => {
  const hasPick = Object.keys(LINKABLE).some((l) => req.query[l] !== undefined);
  const auto = G2BULK_API_KEY && !hasPick ? await autoLinkG2() : null;
  const db = readDb();
  const out = { configured: Boolean(G2BULK_API_KEY), saved: db.g2, balance: null, games: {}, catalogues: {}, error: null, auto };
  if (!out.configured) return res.json(out);
  try {
    out.balance = (await g2("/v1/getMe")).balance ?? null;
    const all = (await g2("/v1/games")).games || [];
    for (const local of Object.keys(LINKABLE)) {
      out.games[local] = all.filter((x) => fitsGame(local, x)).map((x) => ({ code: x.code, name: x.name }));
      const code = req.query[local] !== undefined ? String(req.query[local]) : db.g2.games?.[local] || (local === "freefire" ? db.g2.game : "");
      if (out.games[local].some((x) => x.code === code)) {
        out.catalogues[local] = (await g2(`/v1/games/${encodeURIComponent(code)}/catalogue`)).catalogues || [];
      }
    }
  } catch (err) {
    out.error = err.message;
  }
  res.json(out);
}));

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
    categories: db.categories,
    packages: db.packages.map((p) => ({
      ...p,
      stockCount: Array.isArray(db.codes?.[p.id]) ? db.codes[p.id].length : 0
    })),
    rate: db.rate || null,
    auto: Boolean(G2BULK_API_KEY && (db.g2.game || Object.values(db.g2.games || {}).some(Boolean)))
  });
});

app.get("/api/admin/vouchers", checkAdminPass, route(async (req, res) => {
  const db = readDb();
  if (!G2BULK_API_KEY) return res.json({ configured: false });
  let list;
  try { list = (await g2("/v1/products")).products || []; }
  catch (err) { throw new HttpError(502, "G2Bulk: " + err.message); }
  res.json({
    configured: true,
    saved: db.g2.vouchers || {},
    products: list.map((x) => ({ id: x.id, title: x.title, category: x.category_title || "", price: Number(x.unit_price), stock: x.stock }))
  });
}));

app.post("/api/admin/vouchers", checkAdminPass, route(async (req, res) => {
  const map = req.body?.map || {};
  await commit((db) => {
    const out = {};
    for (const p of db.packages) {
      const id = Number(map[p.id]);
      if (p.type !== "id_topup" && Number.isInteger(id) && id > 0) out[p.id] = id;
    }
    db.g2.vouchers = out;
  });
  res.json({ ok: true });
}));

// إضافة أو تحديث منتج/قسم/نوع تسليم
app.post("/api/admin/catalog", checkAdminPass, route(async (req, res) => {
  const { id, name, price, category, type, diamonds } = req.body || {};
  const cleanName = clean(name, 80);
  const numPrice = Number(Number(price).toFixed(2));
  const allowedTypes = ["id_topup", "code_delivery", "manual"];
  if (!cleanName) throw new HttpError(400, "اسم المنتج مطلوب");
  if (!(numPrice > 0 && numPrice <= 10000)) throw new HttpError(400, "السعر غير صحيح");
  if (!allowedTypes.includes(type)) throw new HttpError(400, "نوع التسليم غير صحيح");

  const pkg = await commit((db) => {
    const cleanCat = clean(category, 40) || "games";
    const pkgId = clean(id, 60) || ("prd-" + Date.now());
    let existing = db.packages.find((p) => p.id === pkgId);
    if (existing) {
      existing.name = cleanName;
      existing.price = numPrice;
      existing.category = cleanCat;
      existing.type = type;
      if (diamonds !== undefined) existing.diamonds = Number(diamonds) || 0;
    } else {
      existing = { id: pkgId, name: cleanName, diamonds: Number(diamonds) || 0, price: numPrice, category: cleanCat, type };
      db.packages.push(existing);
    }
    db.prices[existing.id] = numPrice;
    return existing;
  });
  res.json({ ok: true, product: pkg });
}));

// إضافة أكواد إلى مخزون منتج معيّن
app.post("/api/admin/codes", checkAdminPass, route(async (req, res) => {
  const { packageId, codesText } = req.body || {};
  const lines = String(codesText || "")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!packageId || !lines.length) throw new HttpError(400, "أدخل الأكواد (كود في كل سطر)");

  const count = await commit((db) => {
    const pkg = db.packages.find((p) => p.id === packageId);
    if (!pkg) throw new HttpError(404, "المنتج غير موجود");
    if (!db.codes) db.codes = {};
    if (!Array.isArray(db.codes[packageId])) db.codes[packageId] = [];
    const existingSet = new Set(db.codes[packageId]);
    for (const code of lines) {
      if (!existingSet.has(code)) {
        db.codes[packageId].push(code);
        existingSet.add(code);
      }
    }
    return db.codes[packageId].length;
  });
  res.json({ ok: true, stockCount: count });
}));

app.post("/api/admin/settings", checkAdminPass, route(async (req, res) => {
  const { rate, prices, g2: link } = req.body || {};
  const newRate = Number(rate);
  if (!(newRate >= 1 && newRate <= 1e9)) throw new HttpError(400, "سعر الصرف غير صحيح");
  // تحقق من الألعاب المختارة قبل الحفظ
  let linked = null;
  if (link) {
    linked = { game: "", games: {}, names: {} };
    const chosen = Object.entries(link.games || {}).filter(([local, code]) => LINKABLE[local] && code);
    if (chosen.length) {
      let all;
      try { all = (await g2("/v1/games")).games || []; }
      catch (err) { throw new HttpError(502, "G2Bulk: " + err.message); }
      for (const [local, code] of chosen) {
        const found = all.find((x) => x.code === code && fitsGame(local, x));
        if (!found) throw new HttpError(400, "لعبة G2Bulk لا تطابق: " + local);
        let info;
        try { info = (await g2("/v1/games/fields", { body: { game: found.code } })).info; }
        catch (err) { throw new HttpError(502, "G2Bulk: " + err.message); }
        if ((info?.fields || []).some((x) => /server|char/i.test(x))) {
          throw new HttpError(400, `${found.name || found.code} تحتاج Server ID والموقع لا يطلبه: اتركها يدوية`);
        }
        linked.games[local] = found.code;
        linked.names[local] = String(found.name || "").slice(0, 120);
      }
      linked.game = linked.games.freefire || "";
    }
  }
  await commit((db) => {
    for (const p of db.packages) {
      const price = Number(Number(prices?.[p.id]).toFixed(2));
      if (!(price > 0 && price <= 10000)) throw new HttpError(400, "سعر غير صحيح: " + p.name);
      p.price = price;
      db.prices[p.id] = price;
    }
    db.rate = newRate;
    if (linked) {
      db.g2 = { ...linked, map: {}, vouchers: db.g2.vouchers || {} };
      for (const p of db.packages) {
        if (link.map?.[p.id] && gameCode(db, p)) db.g2.map[p.id] = String(link.map[p.id]).slice(0, 120);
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
      if (status === "refunded" && order.status === "processing" && req.body?.force !== true) {
        throw new HttpError(409, "الطلب لسا قيد الشحن عند المزود. تأكد من G2Bulk قبل الاسترجاع");
      }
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
  .then(() => app.listen(PORT, () => console.log(`M.G Store v8 running on http://localhost:${PORT}`)))
  .then(() => autoLinkG2().then((r) => console.log("ربط تلقائي G2Bulk:", JSON.stringify(r))).catch((e) => console.error(e.message)))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
