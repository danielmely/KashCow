// Chat lobbies: North America, Europe and Asia, text only. Messages are kept in memory and in a small file per lobby.
import fs from "fs";
import path from "path";
import crypto from "crypto";
export const ROOMS = [["help", "Help & Questions", "🙋"], ["na", "North America", "🌎"], ["eu", "Europe", "🌍"], ["as", "Asia", "🌏"]];
const KEEP = 200, MAXLEN = 300;
const dir = () => process.env.DATA_DIR || "./data";
const rooms = Object.fromEntries(ROOMS.map((r) => [r[0], []]));
let seq = 1;
const idHash = (uid) => crypto.createHash("sha256").update("chat|" + uid).digest("hex").slice(0, 10);
const file = (r) => path.join(dir(), "chat-" + r + ".jsonl");
export function load() {
  for (const [r] of ROOMS) { try { for (const l of fs.readFileSync(file(r), "utf8").split("\n").slice(-KEEP * 2)) if (l) { const m = JSON.parse(l); if (m.del) { const i = rooms[r].findIndex((x) => x.id === m.del); if (i >= 0) rooms[r].splice(i, 1); } else if (m.lk) { const x = rooms[r].find((y) => y.id === m.lk); if (x) { x.lk = (x.lk || []).filter((h) => h !== m.h); if (m.on) x.lk.push(m.h); } } else { rooms[r].push(m); seq = Math.max(seq, m.id + 1); } } rooms[r] = rooms[r].slice(-KEEP); } catch {} }
}
const append = (r, o) => { try { fs.mkdirSync(dir(), { recursive: true }); fs.appendFileSync(file(r), JSON.stringify(o) + "\n"); } catch (e) { console.error("chat:", e.message); } };
// No links, websites, emails or invite handles in chat (text only; there is no photo/video upload at all).
const TLD = "com|net|org|io|co|me|app|xyz|info|biz|us|uk|ly|gg|tv|to|link|site|online|ai|dev|ru|cn|de|fr|es|it|nl|ca|au|in|jp|br|mx|top|club|shop|store|live|vip|cc|ws|fm|sh|so|gl|gd|bit|click|page|cloud|tech|fun|pro|world|today|news|win|bet";
export const hasLink = (t) => { const x = String(t).normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "").toLowerCase();
  return /(https?|ftp|mailto|data|file|tg|ws)\s*:/.test(x) || /\bwww\s*\./.test(x) || /\/\//.test(x) || /@[a-z0-9_]{3,}/.test(x) || new RegExp("[a-z0-9-]\\s{0,2}(\\.|\\(dot\\)|\\[dot\\]|\\bdot\\b)\\s{0,2}(" + TLD + ")\\b").test(x) || /\b(t\.me|bit\.ly|discord\.gg)\b/.test(x); };
const likeT = new Map();
const last = new Map(); // uid -> recent send times
// Win sharing: a member can switch on "share my wins" and each winning real-money bet is posted to the lobby they chose as a small card.
let U = null; const shareFile = () => path.join(dir(), "chat-share.json"); let share = {}; try { share = JSON.parse(fs.readFileSync(shareFile(), "utf8")); } catch {}
const saveShare = () => { try { fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(shareFile(), JSON.stringify(share)); } catch (e) { console.error("chat:", e.message); } };
const shared = new Map(); // uid -> {last, tickers}
const WIN_LINES = ["small wins = bigger equity", "slowly but surely 📈", "not bad when all i had to do was look at my app once all day...", "another one in the books 🙏🏼", "the bot did the work, i did the vibes", "stacking dubs, no stress", "consistency > luck", "boring is profitable", "set it and forget it 😎", "green day loading...", "compound interest says hi", "no bs, just dubs", "patience pays 💰", "let the bot cook 🍳", "tiny wins add up fast", "trust the process", "one more for the stack", "easy money? no, steady money", "back to doing literally anything else", "the cow is milking today 🐮", "quiet dubs are the best dubs", "not financial advice, just a nice little dub", "W after W after W", "slow and green wins the race", "i blinked and it hit 👀"];
const pickComment = (st) => { let t; do { t = WIN_LINES[Math.floor(Math.random() * WIN_LINES.length)]; } while (t === st.lastLine && WIN_LINES.length > 1); st.lastLine = t; return t; };
export function postWin(uid, w) {
  const s = share[uid]; if (!s || !s.on || !U || !U.isOwner(uid)) return false;
  const pr = U.chatProfile(uid); if (!pr || !pr.name) return false;
  const coin = String((w && w.coin) || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8), side = w && w.side === "no" ? "no" : w && w.side === "yes" ? "yes" : null;
  const cost = Number(w && w.cost), paid = Number(w && w.paid), chance = Math.round(Number(w && w.chance) * 10) / 10;
  if (!coin || !side || !(cost > 0) || !(paid > cost) || !(chance > 0 && chance < 100)) return false;
  const now = Date.now(), st = shared.get(uid) || { last: 0, tickers: [] }; if (w.ticker && st.tickers.includes(w.ticker)) return false; if (w.placedAt && now - w.placedAt > 45 * 60000) return false;
  st.last = now; if (w.ticker) { st.tickers.push(w.ticker); if (st.tickers.length > 50) st.tickers.shift(); } shared.set(uid, st);
  const room = rooms[s.room] ? s.room : "na", r = rooms[room];
  const m = { id: seq++, t: now, room, uid, h: idHash(uid), name: pr.name, since: pr.since, admin: U.isOwner(uid), text: pickComment(st), lk: [], win: { coin, side, chance, cost: Math.round(cost * 100) / 100, paid: Math.round(paid * 100) / 100 } };
  r.push(m); if (r.length > KEEP) r.shift(); append(room, m); return true;
}
// Ready-to-paste line for a winning bet (for posting by hand on Kalshi Social). Null for losses.
export function winText(w) {
  const cost = Number(w && w.cost), paid = Number(w && w.paid); if (!(cost > 0) || !(paid > cost)) return null;
  const tk = String((w && (w.ticker || w.coin)) || "").slice(0, 40), c = Math.round(Number(w.chance) || 0);
  return `🏆 Win +$${(paid - cost).toFixed(2)} on ${tk} (${String(w.side || "").toUpperCase()}${c ? ", bot called " + c + "%" : ""}). Cost $${cost.toFixed(2)}, paid $${paid.toFixed(2)}. Bot did the work.`;
}
export function mount(app, users, wrap) {
  load(); U = users;
  app.get("/api/chat/share", users.requireOwner, (req, res) => { const s = share[req.uid] || {}; res.json({ on: !!s.on, room: rooms[s.room] ? s.room : "na" }); });
  app.post("/api/chat/share", users.requireOwner, (req, res) => {
    const b = req.body || {}, on = !!b.on, room = rooms[b.room] && b.room !== "help" ? b.room : "na";
    if (on) { const pr = users.chatProfile(req.uid); if (!pr || !pr.name) return res.status(400).json({ error: "Pick a chat name first." }); }
    share[req.uid] = { on, room }; saveShare(); res.json({ ok: true, on, room });
  });
  const pub = (m) => ({ id: m.id, t: m.t, name: m.name, since: m.since, h: m.h, admin: !!m.admin, text: m.text, lk: (m.lk || []).length, re: m.re || null, win: m.win || null });
  app.get("/api/chat/rooms", users.requireUser, (req, res) => {
    const now = Date.now();
    res.json({ profile: users.chatProfile(req.uid), rooms: ROOMS.map(([id, name, emoji]) => ({ id, name, emoji, active: new Set(rooms[id].filter((m) => now - m.t < 3600e3).map((m) => m.h)).size, last: rooms[id].length ? rooms[id][rooms[id].length - 1].t : null })) });
  });
  app.post("/api/chat/name", users.requireUser, (req, res) => { const r = users.setChatName(req.uid, req.body && req.body.name); res.status(r.error ? 400 : 200).json(r); });
  app.get("/api/chat/room/:room", users.requireUser, (req, res) => {
    const r = rooms[req.params.room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const after = Number(req.query.after) || 0;
    const me = idHash(req.uid), lk = {}; for (const m of r.slice(-100)) if (m.lk && m.lk.length) lk[m.id] = [m.lk.length, m.lk.includes(me) ? 1 : 0];
    res.json({ me, msgs: r.filter((m) => m.id > after).slice(-100).map(pub), lk });
  });
  app.post("/api/chat/room/:room", users.requireUser, (req, res) => {
    const room = req.params.room, r = rooms[room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const pr = users.chatProfile(req.uid); if (!pr || !pr.name) return res.status(400).json({ error: "Pick a chat name first.", needName: true });
    const text = String((req.body && req.body.text) || "").replace(/\s+/g, " ").trim().slice(0, MAXLEN);
    if (!text) return res.status(400).json({ error: "Type a message." });
    if (hasLink(text)) return res.status(400).json({ error: "Links and websites aren't allowed in chat." });
    const now = Date.now(), a = (last.get(req.uid) || []).filter((t) => now - t < 60000);
    if (a.length && now - a[a.length - 1] < 2000) return res.status(429).json({ error: "Slow down a little." });
    if (a.length >= 15) return res.status(429).json({ error: "Too many messages. Wait a minute." });
    a.push(now); last.set(req.uid, a);
    const m = { id: seq++, t: now, room, uid: req.uid, h: idHash(req.uid), name: pr.name, since: pr.since, admin: users.isOwner(req.uid), text, lk: [] };
    const rid = Number(req.body && req.body.reply), q = rid && r.find((x) => x.id === rid); if (q) m.re = { id: q.id, name: q.name, text: q.text.slice(0, 80) };
    r.push(m); if (r.length > KEEP) r.shift(); append(room, m);
    res.json({ ok: true, msg: pub(m) });
  });
  app.post("/api/chat/like", users.requireUser, (req, res) => {
    const b = req.body || {}, r = rooms[b.room], m = r && r.find((x) => x.id === Number(b.id)); if (!m) return res.status(404).json({ error: "Message not found." });
    const h = idHash(req.uid), now = Date.now(), a = (likeT.get(req.uid) || []).filter((t) => now - t < 10000); if (a.length >= 12) return res.status(429).json({ error: "Slow down a little." }); a.push(now); likeT.set(req.uid, a);
    m.lk = m.lk || []; const on = !m.lk.includes(h); m.lk = m.lk.filter((x) => x !== h); if (on) m.lk.push(h);
    append(b.room, { lk: m.id, h, on }); res.json({ ok: true, n: m.lk.length, on });
  });
  app.post("/api/chat/report", users.requireUser, (req, res) => {
    const b = req.body || {}, r = rooms[b.room], m = r && r.find((x) => x.id === Number(b.id)); if (!m) return res.status(404).json({ error: "Message not found." });
    try { fs.mkdirSync(dir(), { recursive: true }); fs.appendFileSync(path.join(dir(), "chat-reports.jsonl"), JSON.stringify({ t: Date.now(), by: req.uid, room: b.room, msg: m }) + "\n"); } catch {}
    res.json({ ok: true });
  });
  app.post("/api/chat/delete", users.requireOwner, (req, res) => {
    const b = req.body || {}, r = rooms[b.room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const i = r.findIndex((x) => x.id === Number(b.id)); if (i >= 0) { r.splice(i, 1); append(b.room, { del: Number(b.id) }); }
    res.json({ ok: true });
  });
}
export const dropUser = (uid) => { for (const [r] of ROOMS) { const n = rooms[r].length; rooms[r] = rooms[r].filter((m) => m.uid !== uid); if (rooms[r].length !== n) { try { fs.writeFileSync(file(r), rooms[r].map((m) => JSON.stringify(m)).join("\n") + "\n"); } catch {} } } };
