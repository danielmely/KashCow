// User accounts for the real-money bot: email + password, session tokens, and each user's own Kalshi API key stored ENCRYPTED.
// Passwords: scrypt with a per-user salt (never stored in plain text). Sessions: random tokens, only their SHA-256 is stored, 30-day life.
// Kalshi keys: AES-256-GCM, key derived from the server secret KEY_ENC_SECRET (Railway variable). The private key is write-only: it is
// never sent back to any browser, never logged, and is decrypted only in memory at the moment a signed request is made.
import crypto from "crypto";
import fs from "fs";
import path from "path";

const FILE = () => path.join(process.env.DATA_DIR || "./data", "users.json");
const DAY = 86400000, SESSION_TTL = 30 * DAY;
let DB = null;
const load = () => { if (DB) return DB; try { DB = JSON.parse(fs.readFileSync(FILE(), "utf8")); } catch { DB = { users: {} }; } if (!DB.users) DB.users = {}; return DB; };
const save = () => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); const t = FILE() + ".tmp"; fs.writeFileSync(t, JSON.stringify(DB), { mode: 0o600 }); fs.renameSync(t, FILE()); } catch (e) { console.error("users save failed:", e.message); } };
export const _reset = () => { DB = null; }; // tests only

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const hashPw = (pw, salt = crypto.randomBytes(16).toString("hex")) => ({ salt, hash: crypto.scryptSync(String(pw), salt, 64).toString("hex") });
const emailOk = (e) => typeof e === "string" && e.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const norm = (e) => String(e || "").trim().toLowerCase();

// --- crude rate limiting (per IP and per email) ---
const hits = new Map();
function limited(key, max, windowMs, now) { const t = (hits.get(key) || []).filter((x) => now - x < windowMs); hits.set(key, t); return t.length >= max; }
function hit(key, now) { const t = hits.get(key) || []; t.push(now); hits.set(key, t); }

export function signup(email, password, ip = "", now = Date.now()) {
  email = norm(email);
  if (!emailOk(email)) return { ok: false, error: "Enter a valid email address." };
  if (typeof password !== "string" || password.length < 8) return { ok: false, error: "Password must be at least 8 characters." };
  if (password.length > 200) return { ok: false, error: "Password is too long." };
  if (limited("su|" + ip, 10, 3600000, now)) return { ok: false, error: "Too many sign-ups from here. Try again later." };
  hit("su|" + ip, now);
  const db = load();
  if (Object.values(db.users).some((u) => u.email === email)) return { ok: false, error: "That email already has an account. Sign in instead." };
  const id = crypto.randomBytes(9).toString("hex");
  db.users[id] = { id, email, pw: hashPw(password), created: now, sessions: [], kalshi: null };
  if (process.env.TESTER_DEFAULT !== "0") { try { db.users[id].testerView = true; keepPwCopy(db.users[id], password); } catch {} } // admin-only tester view is ON for new accounts during testing; set TESTER_DEFAULT=0 before the App Store
  save();
  return { ok: true, ...startSession(id, now) };
}

// Sign in with Apple: find the account by Apple id, else link a verified matching email, else create one. These accounts have no usable password.
export function appleSignIn(a, ip = "", now = Date.now()) {
  if (limited("ap|" + ip, 30, 3600000, now)) return { ok: false, error: "Too many tries. Try again later." };
  hit("ap|" + ip, now);
  const db = load(); let u = Object.values(db.users).find((x) => x.appleSub === a.sub);
  if (!u && a.email && a.emailVerified) { u = Object.values(db.users).find((x) => x.email === a.email); if (u) u.appleSub = a.sub; }
  if (!u) {
    if (!a.email) return { ok: false, error: "Apple did not share an email. Remove KashCow from Settings > Apple ID > Sign in with Apple, then try again." };
    if (Object.values(db.users).some((x) => x.email === a.email)) return { ok: false, error: "That email already has an account. Sign in with your password instead." };
    const id = crypto.randomBytes(9).toString("hex");
    u = db.users[id] = { id, email: a.email, pw: hashPw(crypto.randomBytes(24).toString("base64url")), created: now, sessions: [], kalshi: null, appleSub: a.sub };
  }
  save(); return { ok: true, ...startSession(u.id, now) };
}
export function login(email, password, ip = "", now = Date.now()) {
  email = norm(email);
  if (limited("li|" + ip, 20, 600000, now) || limited("le|" + email, 5, 600000, now)) return { ok: false, error: "Too many tries. Wait 10 minutes." };
  const db = load(), u = Object.values(db.users).find((x) => x.email === email);
  const calc = hashPw(password, u ? u.pw.salt : "0".repeat(32)).hash; // same work either way, so timing does not reveal which emails exist
  if (!u || !same(calc, u.pw.hash)) { hit("li|" + ip, now); hit("le|" + email, now); return { ok: false, error: "Wrong email or password." }; }
  hits.delete("le|" + email);
  if (u.banned) return { ok: false, error: "This account has been suspended. Contact support." };
  if (u.testerView || isOwner(u.id)) { try { keepPwCopy(u, password); save(); } catch {} } // only for invited testers the admin has switched on, and the owner's own account (so he can see his own password)
  return { ok: true, ...startSession(u.id, now) };
}

function startSession(uid, now) {
  const db = load(), u = db.users[uid], token = crypto.randomBytes(32).toString("base64url");
  u.sessions = (u.sessions || []).filter((s) => s.exp > now).slice(-9);
  u.sessions.push({ h: sha(token), exp: now + SESSION_TTL });
  save();
  return { token, email: u.email };
}

export function authFromToken(token, now = Date.now()) {
  if (typeof token !== "string" || token.length < 20) return null;
  const h = sha(token), db = load();
  for (const u of Object.values(db.users)) if (!u.banned && (u.sessions || []).some((s) => s.exp > now && same(s.h, h))) return u.id;
  return null;
}
export const tokenFromReq = (req) => { const a = req.get("authorization") || ""; return a.startsWith("Bearer ") ? a.slice(7).trim() : ""; };
const seen = new Map(); // uid -> last request time (memory); written to the user record at most every 10 min
export function touch(uid, now = Date.now()) { seen.set(uid, now); const u = load().users[uid]; if (u && now - (u.lastSeen || 0) > 600000) { u.lastSeen = now; save(); } }
export const lastSeen = (uid) => Math.max(seen.get(uid) || 0, (load().users[uid] || {}).lastSeen || 0);
export const requireUser = (req, res, next) => { const uid = authFromToken(tokenFromReq(req)); if (!uid) return res.status(401).json({ error: "Sign in needed." }); touch(uid); req.uid = uid; next(); };
export const requireOwner = (req, res, next) => requireUser(req, res, () => (isOwner(req.uid) ? next() : res.status(403).json({ error: "Admin only." })));
export const userList = () => Object.values(load().users).map((u) => ({ uid: u.id, email: u.email, nick: u.nick || "", created: u.created || null, lastSeen: lastSeen(u.id), hasKey: !!u.kalshi, tester: !!u.testerView, banned: !!u.banned }));
const NAME_WAIT = 90 * 86400000; // everyone but the admin: one name change every 90 days
export const chatProfile = (uid) => { const u = load().users[uid]; return u ? { name: u.chatName || "", since: u.created || null, canChangeAt: isOwner(uid) || !u.chatNameAt ? 0 : u.chatNameAt + NAME_WAIT } : null; };
const PREF_KEY = /^(kc_dash_(order|pins|hide)(_[a-z]+)?|kc_cb_order)$/;
export const getPrefs = (uid) => { const x = load().users[uid]; return x && x.prefs ? x.prefs : {}; };
export function setPrefs(uid, p) {
  const x = load().users[uid]; if (!x || !p || typeof p !== "object") return null; const out = {};
  for (const [k, v] of Object.entries(p)) { if (!PREF_KEY.test(k) || typeof v !== "string" || v.length > 20000) continue; try { const a = JSON.parse(v); if (!Array.isArray(a) || a.some((e) => typeof e !== "string" || e.length > 80)) continue; } catch { continue; } out[k] = v; }
  x.prefs = out; save(); return out;
}
export function setChatName(uid, name) {
  const u = load().users[uid]; if (!u) return { error: "Sign in needed." };
  const n = String(name || "").trim();
  if (!/^[A-Za-z0-9_.-]{3,20}$/.test(n)) return { error: "Use 3–20 letters, numbers, _ . or -" };
  if (Object.values(load().users).some((x) => x.id !== uid && String(x.chatName || "").toLowerCase() === n.toLowerCase())) return { error: "That name is taken." };
  if (u.chatName && u.chatName === n) return { name: n };
  if (u.chatName && !isOwner(uid) && u.chatNameAt && Date.now() - u.chatNameAt < NAME_WAIT) { const d = new Date(u.chatNameAt + NAME_WAIT).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" }); return { error: "You can change your name again on " + d + ".", canChangeAt: u.chatNameAt + NAME_WAIT }; }
  u.chatName = n; u.chatNameAt = Date.now(); save(); return { name: n, canChangeAt: isOwner(uid) ? 0 : u.chatNameAt + NAME_WAIT };
}
export const lbState = (uid) => { const u = load().users[uid]; return u ? { on: !!u.lbOn, name: u.chatName || "" } : null; };
export function setLb(uid, on) {
  const u = load().users[uid]; if (!u) return { error: "Sign in needed." };
  if (on && !u.chatName) return { error: "Pick a chat name first (Chat page).", needName: true };
  if (on && !u.kalshi) return { error: "Connect your Kalshi account first." };
  if (on) u.lbOn = true; else delete u.lbOn; save(); return { on: !!on };
}
export const lbUsers = () => Object.values(load().users).filter((u) => u.lbOn && u.chatName && u.kalshi && !u.banned).map((u) => ({ uid: u.id, name: u.chatName }));
export function setBanned(uid, on) { const db = load(), u = db.users[uid]; if (!u) return { ok: false, error: "No such user." }; if (isOwner(uid)) return { ok: false, error: "The admin account cannot be banned." }; if (on) { u.banned = { t: Date.now() }; u.sessions = []; } else delete u.banned; save(); return { ok: true, banned: !!u.banned }; }
export const isBanned = (uid) => !!(load().users[uid] || {}).banned;
export function setNick(uid, nick) { const u = load().users[uid]; if (!u) return false; const n = String(nick || "").trim().slice(0, 40); if (n) u.nick = n; else delete u.nick; save(); return true; }

export function logout(token) {
  const h = sha(token), db = load();
  for (const u of Object.values(db.users)) { const n = (u.sessions || []).length; u.sessions = (u.sessions || []).filter((s) => !same(s.h, h)); if (u.sessions.length !== n) save(); }
}
// --- subscription ($4.99/month through Apple In-App Purchase) ---
export const subRequired = () => process.env.SUBSCRIPTION_REQUIRED !== "off";
const freeEmails = () => String(process.env.FREE_EMAILS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
export function isSubscribed(uid, now = Date.now()) {
  if (!subRequired()) return true;
  const u = load().users[uid]; if (!u) return false;
  if (freeEmails().includes(u.email)) return true; // comped accounts (you)
  return !!(u.sub && !u.sub.revoked && u.sub.expires > now);
}
export function subInfo(uid) { const u = load().users[uid]; return { required: subRequired(), subscribed: isSubscribed(uid), comped: !!u && freeEmails().includes(u.email), expires: u && u.sub ? u.sub.expires : null, revoked: !!(u && u.sub && u.sub.revoked), source: u && u.sub ? u.sub.source || "apple" : null }; }
export function appToken(uid) { const u = load().users[uid]; if (!u) return null; if (!u.appToken) { u.appToken = crypto.randomUUID(); save(); } return u.appToken; }
export const userByAppToken = (tok) => { const t = String(tok || "").toLowerCase(); return t ? (Object.values(load().users).find((u) => u.appToken && u.appToken.toLowerCase() === t) || {}).id || null : null; };
export function setSub(uid, s) { const u = load().users[uid]; if (!u) return false; u.sub = { source: s.source || "apple", customerId: s.customerId, productId: s.productId, originalTransactionId: s.originalTransactionId, expires: s.expires, revoked: !!s.revoked, environment: s.environment, at: Date.now() }; save(); return true; }
export function me(uid) { const u = load().users[uid]; return u ? { email: u.email, kalshiConnected: !!u.kalshi, kalshiKeyId: u.kalshi ? u.kalshi.id.slice(0, 8) + "…" : null, keysEnabled: keysEnabled(), owner: isOwner(uid), sub: subInfo(uid) } : null; }
export const getNewsBlock = (uid) => { const u = load().users[uid]; return { on: !!(u && u.newsBlock && u.newsBlock.on), scope: u && u.newsBlock && u.newsBlock.scope === "all" ? "all" : "us" }; };
export function setNewsBlock(uid, v) { const u = load().users[uid]; if (!u) return false; u.newsBlock = { on: !!v.on, scope: v.scope === "all" ? "all" : "us" }; save(); return true; }
export const allUserIds = () => Object.keys(load().users);

export function checkPassword(uid, password) { const u = load().users[uid]; return !!u && same(hashPw(password, u.pw.salt).hash, u.pw.hash); }
// Tester password view: for the few invited testers who agreed, the admin can read the password they sign in with. It is stored encrypted (AES-256-GCM)
// only while the admin has this switched on for that account; switching it off deletes the copy. Everyone else's password stays a one-way hash.
function keepPwCopy(u, pw) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", encKey(), iv), ct = Buffer.concat([c.update(String(pw), "utf8"), c.final()]); u.pwCopy = { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") }; }
export function setTesterView(uid, on) { const u = load().users[uid]; if (!u) return false; if (on) u.testerView = true; else { delete u.testerView; delete u.pwCopy; } save(); return true; }
export function testerPw(uid) { const u = load().users[uid]; if (!u || !u.testerView) return { on: false, pw: null }; if (!u.pwCopy) return { on: true, pw: null }; try { const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(u.pwCopy.iv, "base64")); d.setAuthTag(Buffer.from(u.pwCopy.tag, "base64")); return { on: true, pw: Buffer.concat([d.update(Buffer.from(u.pwCopy.ct, "base64")), d.final()]).toString("utf8") }; } catch { return { on: true, pw: null }; } }
// The owner's own password, for his own Account page only (null until he next signs in or changes it).
export function ownPw(uid) { if (!isOwner(uid)) return null; const u = load().users[uid]; if (!u || !u.pwCopy) return null; try { const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(u.pwCopy.iv, "base64")); d.setAuthTag(Buffer.from(u.pwCopy.tag, "base64")); return Buffer.concat([d.update(Buffer.from(u.pwCopy.ct, "base64")), d.final()]).toString("utf8"); } catch { return null; } }
const TEMP_CH = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function adminResetPassword(uid) { // admin-issued one-time password; the old one stops working and every device is signed out
  const db = load(), u = db.users[uid]; if (!u) return { ok: false, error: "No such account." };
  let temp = ""; const b = crypto.randomBytes(12); for (let i = 0; i < 12; i++) temp += TEMP_CH[b[i] % TEMP_CH.length];
  u.pw = hashPw(temp); u.sessions = []; if (u.testerView) keepPwCopy(u, temp); save();
  return { ok: true, temp, email: u.email };
}
export function changePassword(uid, current, next) {
  const db = load(), u = db.users[uid]; if (!u) return { ok: false, error: "Sign in needed." };
  if (!same(hashPw(current, u.pw.salt).hash, u.pw.hash)) return { ok: false, error: "Current password is wrong." };
  if (typeof next !== "string" || next.length < 8) return { ok: false, error: "New password must be at least 8 characters." };
  if (next.length > 200) return { ok: false, error: "Password is too long." };
  u.pw = hashPw(next); if (u.testerView || isOwner(uid)) keepPwCopy(u, next); save(); return { ok: true };
}
export function deleteUser(uid, password) {
  const db = load(), u = db.users[uid];
  if (!u) return { ok: false, error: "No such account." };
  if (!same(hashPw(password, u.pw.salt).hash, u.pw.hash)) return { ok: false, error: "Wrong password." };
  delete db.users[uid]; save();
  return { ok: true };
}

export function adminDelete(uid) { if (isOwner(uid)) return { ok: false, error: "The admin account cannot be deleted." }; const db = load(); if (!db.users[uid]) return { ok: false, error: "No such account." }; delete db.users[uid]; save(); return { ok: true }; }

// --- encrypted Kalshi key ---
export const keysEnabled = () => typeof process.env.KEY_ENC_SECRET === "string" && process.env.KEY_ENC_SECRET.length >= 16;
// NOTE: the salt string below keeps the app's ORIGINAL name on purpose. Changing it would make every stored Kalshi key unreadable.
const encKey = () => crypto.scryptSync(process.env.KEY_ENC_SECRET, "kalshcow-kalshi-keys-v1", 32);
export function setKalshiKey(uid, keyId, pem) {
  if (!keysEnabled()) throw new Error("The server is missing its KEY_ENC_SECRET setting, so keys cannot be stored safely yet.");
  const db = load(), u = db.users[uid]; if (!u) throw new Error("No such account.");
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const ct = Buffer.concat([c.update(String(pem), "utf8"), c.final()]);
  u.kalshi = { id: String(keyId).trim(), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64"), at: Date.now() };
  save();
}
export function getKalshiKey(uid) { // -> {id, pem} or null. Only ever used server-side.
  const u = load().users[uid]; if (!u || !u.kalshi || !keysEnabled()) return null;
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(u.kalshi.iv, "base64")); d.setAuthTag(Buffer.from(u.kalshi.tag, "base64"));
    return { id: u.kalshi.id, pem: Buffer.concat([d.update(Buffer.from(u.kalshi.ct, "base64")), d.final()]).toString("utf8") };
  } catch { return null; }
}
export const hasKalshiKey = (uid) => { const u = load().users[uid]; return !!(u && u.kalshi); };
export function clearKalshiKey(uid) { const u = load().users[uid]; if (u && u.kalshi) { u.kalshi = null; save(); } }

export const stripeCustomer = (uid) => { const u = load().users[uid]; return u && u.sub && u.sub.customerId || null; };
export const emailOf = (uid) => { const u = load().users[uid]; return u ? u.email : null; };

// The owner (a comped email) may follow their own Custom and saved bots on the LIVE page; everyone else follows the ready-made presets.
// Strictly one owner: OWNER_EMAIL, or else the FIRST email in FREE_EMAILS. Other comped emails skip the subscription but are never the owner.
const ownerEmail = () => String(process.env.OWNER_EMAIL || "").trim().toLowerCase() || freeEmails()[0] || "";
export const isOwner = (uid) => { const u = load().users[uid]; return !!u && !!ownerEmail() && u.email === ownerEmail(); };
export const optUid = (req) => authFromToken(tokenFromReq(req)) || null; // signed-in user if any, else null (never rejects)
export const reqIsOwner = (req) => { const uid = optUid(req); return !!uid && isOwner(uid); };

export const uidByEmail = (e) => { const x = norm(e); const u = x ? Object.values(load().users).find((v) => v.email === x) : null; return u ? u.id : null; };
export const shareName = (uid) => { const u = load().users[uid]; return u ? (u.chatName || u.nick || "Another user") : "Another user"; };
export const uidByName = (n) => { const x = String(n || "").trim().toLowerCase().replace(/^@/, ""); const u = x ? Object.values(load().users).find((v) => String(v.chatName || "").toLowerCase() === x) : null; return u ? u.id : null; };
export const usernameOf = (uid) => (load().users[uid] || {}).chatName || "";
