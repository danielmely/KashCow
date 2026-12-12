// Chart screener (admin). Scans 5m, 10m and 15m candles every minute for signal candles and only alerts on setups that have been proven:
//  1) a year of 5-minute candles per coin is archived (10m and 15m are built from them);
//  2) every pattern is tested on the older 70% of that history and checked again on the newest 30% it never saw, with context filters
//     (at a recent high/low, volume spike, normal size, with/against the 1h trend, US hours) and scored on real Kalshi prices where we have them;
//  3) before alerting, the live Kalshi price must not be worse than what the history assumed;
//  4) every alert is graded afterwards and the live record is kept.
import fs from "fs";
import path from "path";
import { simulate, SLIP } from "./strategy.js";
export const TFS = [5, 10, 15];
const DIR = () => path.join(process.env.DATA_DIR || "./data", "screener");
const FILE = () => path.join(process.env.DATA_DIR || "./data", "screener.json");
const VARS = ["any", "extreme", "volume", "size", "with1h", "against1h", "usHours"];
export const VAR_TEXT = { any: "", extreme: "at a recent high/low", volume: "on a volume spike", size: "normal-size candle", with1h: "with the 1h trend", against1h: "against the 1h trend", usHours: "US trading hours" };
const YEAR = 365 * 86400;
let db = null, cfg = { products: {}, series: {}, samples: () => [], notify: () => {} };
const load = () => { if (db) return db; try { db = JSON.parse(fs.readFileSync(FILE(), "utf8")) || {}; } catch { db = {}; } db.signals ||= []; db.seen ||= {}; db.set ||= { tg: true, min: "any" }; db.fwd ||= {}; return db; };
const save = () => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(db)); } catch {} };
export const settings = () => ({ ...load().set });
export function setSettings(b) { const s = load().set; if (typeof b.tg === "boolean") s.tg = b.tg; if (["any", "med", "high"].includes(b.min)) s.min = b.min; save(); return { ...s }; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const watch = {}, stat = { at: 0, scanned: 0, errors: 0 }, bf = { coin: "", busy: false }, V = { at: 0, tested: 0, valid: {}, list: [], building: false, coinDays: {} };

// ---- patterns ----
export function detect(c, i) {
  const out = [], x = c[i]; if (!x || i < 3) return out;
  const R = x.h - x.l; if (!(R > 0)) return out;
  const body = Math.abs(x.c - x.o), top = Math.max(x.o, x.c), bot = Math.min(x.o, x.c), uw = x.h - top, lw = bot - x.l;
  let atr = 0, n = 0; for (let k = Math.max(0, i - 14); k < i; k++) { atr += c[k].h - c[k].l; n++; } atr = n ? atr / n : R; if (!(atr > 0)) return out;
  const tr = (c[i - 1].c - c[i - 3].o) / atr, down = tr <= -0.5, up = tr >= 0.5;
  const p = c[i - 1], pb = Math.abs(p.c - p.o), pTop = Math.max(p.o, p.c), pBot = Math.min(p.o, p.c), green = x.c > x.o, red = x.c < x.o, pg = p.c > p.o, pr = p.c < p.o;
  const add = (pat, dir) => out.push({ pat, dir });
  if (body <= 0.1 * R) {
    if (lw >= 0.6 * R && uw <= 0.1 * R) { if (!up) add("Dragonfly doji", "up"); }
    else if (uw >= 0.6 * R && lw <= 0.1 * R) { if (!down) add("Gravestone doji", "down"); }
    else if (down) add("Doji", "up"); else if (up) add("Doji", "down");
  } else {
    if (lw >= 2 * body && uw <= Math.max(0.1 * R, 0.5 * body)) { if (down) add("Hammer", "up"); else if (up) add("Hanging man", "down"); }
    if (uw >= 2 * body && lw <= Math.max(0.1 * R, 0.5 * body)) { if (down) add("Inverted hammer", "up"); else if (up) add("Shooting star", "down"); }
    if (green && pr && pb > 0 && x.c >= pTop && x.o <= pBot && body >= pb && down) add("Bullish engulfing", "up");
    if (red && pg && pb > 0 && x.c <= pBot && x.o >= pTop && body >= pb && up) add("Bearish engulfing", "down");
    if (green && pr && pb >= 0.25 * atr && x.o < p.c && x.c > (p.o + p.c) / 2 && x.c < p.o && down) add("Piercing line", "up");
    if (red && pg && pb >= 0.25 * atr && x.o > p.c && x.c < (p.o + p.c) / 2 && x.c > p.o && up) add("Dark cloud cover", "down");
  }
  const a = c[i - 2], ab = Math.abs(a.c - a.o);
  if (ab >= 0.5 * atr && pb <= 0.4 * ab && Math.max(p.o, p.c) < Math.max(a.o, a.c) && a.c < a.o && green && x.c > (a.o + a.c) / 2 && down) add("Morning star", "up");
  if (ab >= 0.5 * atr && pb <= 0.4 * ab && Math.min(p.o, p.c) > Math.min(a.o, a.c) && a.c > a.o && red && x.c < (a.o + a.c) / 2 && up) add("Evening star", "down");
  return out;
}
const etHour = (sec) => Number(new Date(sec * 1000).toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: "America/New_York" })) % 24;
// context filters for a signal on candle i (which of VARS it satisfies)
export function feats(c, i, dir, tf) {
  const x = c[i], R = x.h - x.l; let atr = 0, n = 0, lo = Infinity, hi = -Infinity, vs = 0, vn = 0;
  for (let k = Math.max(0, i - 14); k < i; k++) { atr += c[k].h - c[k].l; n++; } atr = n ? atr / n : R;
  for (let k = Math.max(0, i - 24); k < i; k++) { lo = Math.min(lo, c[k].l); hi = Math.max(hi, c[k].h); }
  for (let k = Math.max(0, i - 20); k < i; k++) if (c[k].v > 0) { vs += c[k].v; vn++; }
  const tol = 0.25 * atr, n1 = { 5: 12, 10: 6, 15: 4 }[tf], mv = i - n1 >= 0 ? x.c - c[i - n1].c : 0, withT = dir === "up" ? mv > 0 : mv < 0;
  const h = etHour(x.t + tf * 60);
  return { any: true, extreme: dir === "up" ? x.l <= lo + tol : x.h >= hi - tol, volume: vn > 5 && x.v >= 1.3 * (vs / vn), size: R >= 0.8 * atr && R <= 3 * atr, with1h: withT && Math.abs(mv) > 0, against1h: !withT && Math.abs(mv) > 0, usHours: h >= 9 && h < 16 };
}

// ---- candle archive: 5-minute candles per coin, as columns [t,o,h,l,c,v] ----
const AR = {};
const arOf = (coin) => AR[coin] || (AR[coin] = { a: new Float64Array(0), n: 0, dirty: false });
function arLoad(coin) { try { const b = fs.readFileSync(path.join(DIR(), coin + ".bin")), len = Math.floor(b.length / 8 / 6) * 6, a = new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + len * 8)); AR[coin] = { a, n: a.length / 6, dirty: false }; } catch { arOf(coin); } }
function arSave(coin) { const A = arOf(coin); if (!A.dirty) return; try { fs.mkdirSync(DIR(), { recursive: true }); fs.writeFileSync(path.join(DIR(), coin + ".bin"), Buffer.from(A.a.buffer, A.a.byteOffset, A.n * 6 * 8)); A.dirty = false; } catch {} }
function arMerge(coin, rows) { // rows: [[t,o,h,l,c,v]...] any order; newer data wins on equal t
  if (!rows.length) return; const A = arOf(coin), add = [...rows].sort((p, q) => p[0] - q[0]), out = new Float64Array((A.n + add.length) * 6); let i = 0, j = 0, n = 0;
  const put = (src, k, isArr) => { if (isArr) for (let m = 0; m < 6; m++) out[n * 6 + m] = src[k][m]; else for (let m = 0; m < 6; m++) out[n * 6 + m] = src[k * 6 + m]; n++; };
  while (i < A.n || j < add.length) {
    const ta = i < A.n ? A.a[i * 6] : Infinity, tb = j < add.length ? add[j][0] : Infinity;
    if (ta < tb) { put(A.a, i++, false); } else if (tb < ta) { put(add, j++, true); } else { put(add, j++, true); i++; }
  }
  A.a = out.slice(0, n * 6); A.n = n; A.dirty = true;
}
const rowsOf = (j) => (Array.isArray(j) ? j : []).filter((a) => a[4] > 0).map((a) => [a[0], a[3], a[2], a[1], a[4], a[5] || 0]); // coinbase: [t,low,high,open,close,vol] -> [t,o,h,l,c,v]
async function cb(product, startSec, endSec) {
  const q = startSec ? `&start=${new Date(startSec * 1000).toISOString()}&end=${new Date(endSec * 1000).toISOString()}` : "";
  const r = await fetch(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=300${q}`, { signal: AbortSignal.timeout(10000), headers: { "user-agent": "kashcow" } });
  if (r.status === 429) { await sleep(5000); throw new Error("rate limited"); } if (!r.ok) throw new Error("HTTP " + r.status);
  return rowsOf(await r.json());
}
export async function backfill() {
  if (bf.busy) return; bf.busy = true;
  try {
    const target = Math.floor(Date.now() / 1000) - YEAR;
    for (const [coin, product] of Object.entries(cfg.products)) {
      bf.coin = coin; const A = arOf(coin); let cursor = A.n ? A.a[0] : Math.floor(Date.now() / 1000), empty = 0, chunks = 0, fails = 0, pend = [];
      if (A.n && A.a[0] <= target + 86400) continue;
      while (cursor > target && empty < 3) {
        const start = cursor - 300 * 300; let rows = [];
        try { rows = await cb(product, start, cursor); fails = 0; } catch { if (++fails >= 6) break; await sleep(1500); continue; }
        if (!rows.length) empty++; else { empty = 0; pend.push(...rows); }
        cursor = start; chunks++;
        if (pend.length > 6000) { arMerge(coin, pend); pend = []; }
        if (chunks % 40 === 0) { if (pend.length) { arMerge(coin, pend); pend = []; } arSave(coin); }
        await sleep(260);
      }
      if (pend.length) arMerge(coin, pend); arSave(coin);
    }
  } finally { bf.busy = false; bf.coin = ""; }
}
const aggTo = (A, tf, from) => { // closed candles of the given time frame built from 5m rows, starting at row index `from`
  const out = [], per = tf / 5, span = tf * 60, now = Math.floor(Date.now() / 1000);
  for (let i = Math.max(0, from); i < A.n; i++) {
    const t = A.a[i * 6]; if (per === 1) { if (t + 300 <= now) out.push({ t, o: A.a[i * 6 + 1], h: A.a[i * 6 + 2], l: A.a[i * 6 + 3], c: A.a[i * 6 + 4], v: A.a[i * 6 + 5] }); continue; }
    if (t % span !== 0 || i + per > A.n || A.a[(i + per - 1) * 6] !== t + span - 300 || t + span > now) continue;
    let h = -Infinity, l = Infinity, v = 0; for (let k = 0; k < per; k++) { h = Math.max(h, A.a[(i + k) * 6 + 2]); l = Math.min(l, A.a[(i + k) * 6 + 3]); v += A.a[(i + k) * 6 + 5]; }
    out.push({ t, o: A.a[i * 6 + 1], h, l, c: A.a[(i + per - 1) * 6 + 4], v });
  }
  return out;
};

// ---- validation: train on the older 70%, confirm on the newest 30% ----
const zOf = (w, n) => (n ? (w / n - 0.5) / Math.sqrt(0.25 / n) : 0);
export async function rebuild() {
  if (V.building) return; V.building = true;
  try {
    const R = {}, coinDays = {}; let tested = 0;
    for (const coin of Object.keys(cfg.products)) {
      const A = arOf(coin); if (A.n < 2000) continue; coinDays[coin] = Math.round((A.a[(A.n - 1) * 6] - A.a[0]) / 86400);
      const split = A.a[0] + 0.7 * (A.a[(A.n - 1) * 6] - A.a[0]), sm = new Map(); for (const s of cfg.samples(coin) || []) sm.set(s.close, s);
      for (const tf of TFS) {
        const c = aggTo(A, tf, 0);
        for (let i = 25; i < c.length - 1; i++) {
          const ds = detect(c, i); if (!ds.length) continue; const T = c[i].t + tf * 60, train = T < split;
          for (const d of ds) {
            const f = feats(c, i, d.dir, tf), win = d.dir === "up" ? c[i + 1].c > c[i].c : c[i + 1].c < c[i].c; let ev = null;
            const Cc = (Math.floor(T / 900) + 1) * 900, s = sm.get(Cc);
            if (s) for (const k of [(Cc - T) / 60, (Cc - T) / 60 - 1]) { if (k >= 1 && k <= 15 && s.p[k] !== 255) { const o = simulate(s, k, d.dir === "up" ? "yes" : "no", { id: "hold" }); if (o) { ev = { r: o.r, e: d.dir === "up" ? s.p[k] : 100 - s.p[k] }; } break; } }
            for (const vr of VARS) {
              if (!f[vr]) continue; const key = `${tf}|${d.pat}|${d.dir}|${vr}`, g = R[key] || (R[key] = { tr: { n: 0, w: 0 }, te: { n: 0, w: 0 }, ev: { n: 0, r: 0, e: 0 } }), b = train ? g.tr : g.te; b.n++; if (win) b.w++;
              if (ev) { g.ev.n++; g.ev.r += ev.r; g.ev.e += ev.e; }
            }
          }
        }
        await new Promise((r) => setImmediate(r));
      }
    }
    const valid = {}, list = [];
    for (const [key, g] of Object.entries(R)) {
      tested++; const ztr = zOf(g.tr.w, g.tr.n), zte = zOf(g.te.w, g.te.n), evm = g.ev.n ? g.ev.r / g.ev.n : null;
      const ok = g.tr.n >= 60 && g.te.n >= 25 && ztr >= 2.5 && zte >= 1 && g.te.w / g.te.n > 0.505 && (g.ev.n < 40 || evm > 0);
      const row = { key, tr: g.tr, te: g.te, ev: { n: g.ev.n, mean: evm, entry: g.ev.n ? g.ev.e / g.ev.n : null }, ztr, zte, ok, level: ok && ztr >= 4 && zte >= 2 && g.ev.n >= 40 && evm > 0.02 ? "High" : "Medium" };
      if (ok) { valid[key] = row; list.push(row); }
    }
    list.sort((a, b) => b.ztr + b.zte - (a.ztr + a.zte)); Object.assign(V, { at: Date.now(), tested, valid, list, coinDays });
  } finally { V.building = false; }
}
const pctOf = (row) => { const w = row.tr.w + row.te.w, n = row.tr.n + row.te.n; return Math.round(((w + 10) / (n + 20)) * 1000) / 10; };

// ---- live ----
async function liveAsk(coin, dir) {
  const ser = cfg.series[coin]; if (!ser) return null;
  try {
    const r = await fetch(`https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=${ser}&status=open&limit=6`, { signal: AbortSignal.timeout(6000) }); if (!r.ok) return null;
    const ms = ((await r.json()).markets || []).filter((m) => Date.parse(m.close_time) > Date.now()).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time)); const m = ms[0]; if (!m) return null;
    const v = parseFloat(dir === "up" ? m.yes_ask_dollars : m.no_ask_dollars); return Number.isFinite(v) && v > 0 && v < 1 ? Math.round(v * 100) : null;
  } catch { return null; }
}
export function start(opts) { cfg = { ...cfg, ...opts }; for (const c of Object.keys(cfg.products)) arLoad(c);
  setTimeout(() => { backfill().catch(() => {}); setInterval(() => backfill().catch(() => {}), 3600000); }, 30000);
  setTimeout(() => { rebuild().catch(() => {}); setInterval(() => rebuild().catch(() => {}), 1800000); }, 60000);
  setTimeout(() => { scan().catch(() => {}); setInterval(() => scan().catch(() => {}), 60000); }, 25000);
  setInterval(() => { for (const c of Object.keys(AR)) arSave(c); }, 600000); }
export async function scan() {
  if (scan.busy) return; scan.busy = true; const d = load(), now = Math.floor(Date.now() / 1000); let err = 0, got = 0; const fresh = [];
  try {
    for (const [coin, product] of Object.entries(cfg.products)) {
      try { arMerge(coin, await cb(product)); got++; } catch { err++; }
      const A = arOf(coin); if (A.n < 40) continue; watch[coin] = {};
      for (const tf of TFS) {
        const c = aggTo(A, tf, A.n - 40 * (tf / 5) - 2), i = c.length - 1; if (i < 4) continue;
        const closeT = c[i].t + tf * 60, found = [];
        for (const x of detect(c, i)) {
          const f = feats(c, i, x.dir, tf); let best = null;
          for (const vr of VARS) { if (!f[vr]) continue; const row = V.valid[`${tf}|${x.pat}|${x.dir}|${vr}`]; if (row && (!best || row.ztr + row.zte > best.ztr + best.zte)) best = { ...row, vr }; }
          found.push({ pat: x.pat, dir: x.dir, valid: !!best, vr: best ? best.vr : null, level: best ? best.level : null, pct: best ? pctOf(best) : null });
          if (!best || now - closeT > 150) continue;
          const key = `${coin}|${tf}|${x.pat}|${closeT}`; if (d.seen[key]) continue; d.seen[key] = closeT;
          fresh.push({ t: Date.now(), coin, tf, pat: x.pat, dir: x.dir, price: c[i].c, closeT, vr: best.vr, level: best.level, pct: pctOf(best), trN: best.tr.n, teN: best.te.n, tePct: Math.round((best.te.w / best.te.n) * 1000) / 10, evMean: best.ev.mean, evN: best.ev.n, evEntry: best.ev.entry, key: `${tf}|${x.pat}|${x.dir}|${best.vr}` });
        }
        watch[coin][tf] = { closeT, price: c[i].c, found };
      }
    }
    for (const s of fresh) { // forward record of this exact setup refines the rating, then the live price decides whether it is worth sending
      const fw = d.fwd[s.key]; if (fw && fw.n >= 20) { const p = (fw.w + 20 * (s.pct / 100)) / (fw.n + 20); s.pct = Math.round(p * 1000) / 10; s.live = { n: fw.n, w: fw.w }; }
      const al = fresh.filter((o) => o !== s && o.coin === s.coin && o.dir === s.dir && o.tf !== s.tf).map((o) => o.tf + "m"); s.agree = [...new Set(al)]; if (s.agree.length && s.level === "Medium") s.level = "High";
      s.ask = await liveAsk(s.coin, s.dir);
      if (s.ask != null) { const room = s.evEntry != null && s.evN >= 20 ? s.evEntry + 3 : s.pct - 8; if (s.ask > room) s.skip = `price ${s.ask}¢ is above ${Math.round(room)}¢`; } // history assumed about this price; paying more removes the edge
    }
    for (const s of d.signals) { // grade earlier alerts once the next candle has closed
      if (s.res || !s.closeT || now < s.closeT + s.tf * 60 + 30) continue; const c = aggTo(arOf(s.coin), s.tf, Math.max(0, arOf(s.coin).n - 400)), nx = c.find((q) => q.t === s.closeT);
      if (!nx) { if (now > s.closeT + s.tf * 60 + 3600) s.res = "n/a"; continue; } const win = s.dir === "up" ? nx.c > s.price : nx.c < s.price; s.res = win ? "win" : "loss";
      if (!s.skip) { const f = d.fwd[s.key] || (d.fwd[s.key] = { n: 0, w: 0 }); f.n++; if (win) f.w++; }
    }
    for (const k of Object.keys(d.seen)) if (now - d.seen[k] > 7200) delete d.seen[k];
    if (fresh.length) { d.signals.unshift(...fresh); d.signals.length = Math.min(d.signals.length, 300); }
    save(); Object.assign(stat, { at: Date.now(), scanned: got, errors: err });
    const RANK = { Medium: 1, High: 2 }, set = d.set;
    for (const s of fresh) if (set.tg && !s.skip && !(cfg.mute && cfg.mute(s)) && RANK[s.level] >= (set.min === "high" ? 2 : set.min === "med" ? 1 : 0)) { try { cfg.notify(s); } catch {} }
  } finally { scan.busy = false; }
}
export function view() {
  const d = load(), done = d.signals.filter((s) => !s.skip && (s.res === "win" || s.res === "loss")), w = done.filter((s) => s.res === "win").length, n = done.length;
  const days = Object.fromEntries(Object.keys(cfg.products).map((c) => { const A = arOf(c); return [c, A.n ? Math.round((A.a[(A.n - 1) * 6] - A.a[0]) / 86400) : 0]; }));
  return { signals: d.signals.slice(0, 80), watch, settings: { ...d.set }, at: stat.at, scanned: stat.scanned, errors: stat.errors, coins: Object.keys(cfg.products), days, backfill: bf.busy ? bf.coin : "", valid: V.list.slice(0, 25), validCount: V.list.length, tested: V.tested, validatedAt: V.at, record: { n, w } };
}
export const _setProven = (l) => { V.list = l; V.valid = Object.fromEntries(l.map((r) => [r.key, r])); };
export const getCfg = () => cfg, proven = () => V.list, ratePct = pctOf;
export const candlesOf = (coin, tf) => aggTo(arOf(coin), tf, 0);
export const recentCandles = (coin, tf) => { const A = arOf(coin); return aggTo(A, tf, Math.max(0, A.n - 40 * (tf / 5) - 2)); };
export async function refresh(coin) { const p = cfg.products[coin]; if (p) arMerge(coin, await cb(p)); }
export const rawLast = (coin) => { const A = arOf(coin); return A.n ? { t: A.a[(A.n - 1) * 6], o: A.a[(A.n - 1) * 6 + 1], h: A.a[(A.n - 1) * 6 + 2], l: A.a[(A.n - 1) * 6 + 3], c: A.a[(A.n - 1) * 6 + 4] } : null; };
export const message = (s) => `🕯️ ${s.coin} · ${s.tf}m ${s.pat}${s.vr && s.vr !== "any" ? " (" + VAR_TEXT[s.vr] + ")" : ""}\nBet: ${s.dir === "up" ? "UP (Yes)" : "DOWN (No)"}${s.ask != null ? " · Kalshi ask " + s.ask + "¢" : ""}\nConfidence: ${s.level} · ${s.pct}% hit rate (held up on newer data too, ${s.trN + s.teN} setups)${s.evMean != null && s.evN >= 20 ? " · avg " + (s.evMean >= 0 ? "+" : "") + (s.evMean * 100).toFixed(1) + "% per bet after fees" : ""}${s.live ? "\nLive record of this setup: " + s.live.w + "/" + s.live.n : ""}${s.agree && s.agree.length ? "\nAlso pointing " + s.dir + " on " + s.agree.join(", ") : ""}`;
