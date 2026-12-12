// Candlestick pattern reader (admin): one setup per time frame (5m, 10m, 15m) built from the patterns the screener has proven,
// read against a live crypto price feed to decide YES or NO on the current Kalshi 15-minute market, with its own risk rules per time frame.
// Suggest-only: it never places orders. Every decision is recorded as a paper trade and graded when the market settles.
// The same rules run in the back test over the saved candle history and real Kalshi prices.
import fs from "fs";
import path from "path";
import * as sc from "./screener.js";
import { detect, feats, TFS } from "./screener.js";
import { feeC, SLIP } from "./strategy.js";
const FILE = () => path.join(process.env.DATA_DIR || "./data", "reader.json");
const MISSING = 255;
export const DEF = {
  5: { on: true, top: 3, bet: 5, maxAsk: 58, minPct: 55, stopC: 15, tpC: 10, dayLoss: 20, maxBets: 8, cool: 2, moveMax: 0.4 },
  10: { on: true, top: 3, bet: 10, maxAsk: 60, minPct: 55, stopC: 20, tpC: 15, dayLoss: 30, maxBets: 6, cool: 1, moveMax: 0.4 },
  15: { on: true, top: 3, bet: 15, maxAsk: 62, minPct: 55, stopC: 0, tpC: 0, dayLoss: 45, maxBets: 4, cool: 1, moveMax: 0.4 },
};
const LIM = { top: [1, 10], bet: [1, 1000], maxAsk: [10, 90], minPct: [50, 90], stopC: [0, 60], tpC: [0, 60], dayLoss: [1, 5000], maxBets: [1, 50], cool: [0, 12], moveMax: [0, 3] };
let db = null, live = {}, kal = {}, dec = {}, feed = { at: 0, err: 0 };
const load = () => { if (db) return db; try { db = JSON.parse(fs.readFileSync(FILE(), "utf8")) || {}; } catch { db = {}; } db.risk ||= {}; for (const tf of TFS) db.risk[tf] = { ...DEF[tf], ...(db.risk[tf] || {}) }; db.trades ||= []; db.tg ??= true; return db; };
const save = () => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(db)); } catch {} };
export function setRisk(tf, b) {
  tf = Number(tf); if (!TFS.includes(tf)) throw new Error("Pick 5, 10 or 15."); const r = load().risk[tf];
  for (const [k, [lo, hi]] of Object.entries(LIM)) if (b[k] !== undefined) { const v = Number(b[k]); if (!Number.isFinite(v)) throw new Error("Bad number for " + k); r[k] = Math.min(hi, Math.max(lo, k === "top" || k === "maxBets" || k === "cool" ? Math.round(v) : v)); }
  if (typeof b.on === "boolean") r.on = b.on; if (typeof b.reset === "boolean" && b.reset) Object.assign(r, DEF[tf]); save(); return { ...r };
}
export const muted = (tf) => { try { return !!load().risk[tf].on; } catch { return false; } };
export function setTg(v) { load().tg = !!v; save(); return db.tg; }
const etDay = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const setupRows = (tf, top) => sc.proven().filter((r) => r.key.startsWith(tf + "|")).slice(0, top);
const atrOf = (c, i) => { let a = 0, n = 0; for (let k = Math.max(0, i - 14); k < i; k++) { a += c[k].h - c[k].l; n++; } return n ? a / n : c[i].h - c[i].l; };
// one trade's result under the time frame's risk rules (entry at the signal candle's close, on the Kalshi 15-minute market that is open then)
function rsim(s, k, side, R) {
  const y = s.p[k]; if (y == null || y === MISSING) return null; const sp = side === "yes" ? y : 100 - y; if (sp < 3 || sp > 97) return null;
  if (R.maxAsk && sp > R.maxAsk) return { skip: "price" }; const c = sp + SLIP; if (c >= 99) return null; const cost = c + feeC(c), win = side === "yes" ? s.won : !s.won, sl = R.stopC > 0 ? c - R.stopC : 0, tp = R.tpC > 0 ? c + R.tpC : 0;
  if (sl || tp) for (let j = k - 1; j >= 1; j--) {
    if (s.p[j] === MISSING || s.p[j] == null) continue; const sj = side === "yes" ? s.p[j] : 100 - s.p[j];
    if (sl && sj <= sl) { const e = Math.max(1, sj - SLIP); return { r: (e - feeC(e) - cost) / cost, how: "stop", c }; }
    if (tp && sj >= tp) { const e = sj - SLIP; return { r: (e - feeC(e) - cost) / cost, how: "tp", c }; }
  }
  return { r: ((win ? 100 : 0) - cost) / cost, how: "settle", c };
}
const BT = new Map();
export async function backtest(tf, over) {
  tf = Number(tf); if (!TFS.includes(tf)) throw new Error("Pick 5, 10 or 15."); const R = { ...load().risk[tf], ...(over || {}) }, rows = setupRows(tf, R.top).filter((r) => sc.ratePct(r) >= R.minPct);
  const ck = JSON.stringify([tf, R, rows.map((r) => r.key), Object.keys(sc.getCfg().products).length]), hit = BT.get(ck); if (hit && Date.now() - hit.at < 600000) return hit.out;
  if (!rows.length) return { tf, setups: 0, note: "No proven setup on this time frame yet." };
  const rank = new Map(rows.map((r, i) => [r.key, i])), all = []; let signals = 0, unpriced = 0, tooPricey = 0;
  for (const coin of Object.keys(sc.getCfg().products)) {
    const c = sc.candlesOf(coin, tf), sm = new Map(); for (const s of sc.getCfg().samples(coin) || []) sm.set(s.close, s);
    for (let i = 25; i < c.length - 1; i++) {
      const ds = detect(c, i); if (!ds.length) continue; let best = null;
      for (const d of ds) { const f = feats(c, i, d.dir, tf); for (const vr of ["any", "extreme", "volume", "size", "with1h", "against1h", "usHours"]) { if (!f[vr]) continue; const key = `${tf}|${d.pat}|${d.dir}|${vr}`, rk = rank.get(key); if (rk != null && (!best || rk < best.rk)) best = { rk, dir: d.dir }; } }
      if (!best) continue; signals++; const T = c[i].t + tf * 60, Cc = (Math.floor(T / 900) + 1) * 900, s = sm.get(Cc); let o = null;
      if (s) for (const k of [(Cc - T) / 60, (Cc - T) / 60 - 1]) { if (k >= 1 && k <= 15) { o = rsim(s, k, best.dir === "up" ? "yes" : "no", R); break; } }
      if (!o) { unpriced++; continue; } if (o.skip) { tooPricey++; continue; } all.push({ T, coin, r: o.r, how: o.how, c: o.c });
    }
    await new Promise((r) => setImmediate(r));
  }
  all.sort((a, b) => a.T - b.T); const taken = [], last = {}; let day = "", dn = 0, dp = 0;
  for (const t of all) { // the risk rules, applied in time order across every coin
    const d = etDay(t.T); if (d !== day) { day = d; dn = 0; dp = 0; } if (dn >= R.maxBets || dp <= -R.dayLoss) continue; if (last[t.coin] && t.T - last[t.coin] < R.cool * tf * 60) continue;
    last[t.coin] = t.T; dn++; const pnl = R.bet * t.r; dp += pnl; taken.push({ ...t, pnl, day: d });
  }
  const now = Math.floor(Date.now() / 1000), stats = (from, to) => {
    const a = taken.filter((t) => t.T >= from && t.T < to), n = a.length, w = a.filter((t) => t.r > 0).length, usd = a.reduce((x, t) => x + t.pnl, 0); let cum = 0, pk = 0, dd = 0; const days = {}, how = { stop: 0, tp: 0, settle: 0 };
    for (const t of a) { cum += t.pnl; pk = Math.max(pk, cum); dd = Math.max(dd, pk - cum); days[t.day] = (days[t.day] || 0) + t.pnl; how[t.how]++; }
    const dv = Object.values(days); return { bets: n, win: n ? Math.round((w / n) * 1000) / 10 : null, usd: Math.round(usd * 100) / 100, roi: n ? Math.round((usd / (n * R.bet)) * 1000) / 10 : null, maxDrop: Math.round(dd * 100) / 100, worstDay: dv.length ? Math.round(Math.min(...dv) * 100) / 100 : 0, bestDay: dv.length ? Math.round(Math.max(...dv) * 100) / 100 : 0, avgCost: n ? Math.round(a.reduce((x, t) => x + t.c, 0) / n) : null, how };
  };
  const wins = {}; for (const d of [30, 90, 180, 365]) wins[d] = stats(now - d * 86400, now + 1);
  const first = taken.length ? taken[0].T : now, mid = first + (now - first) / 2, byCoin = {}; for (const t of taken) { const b = byCoin[t.coin] || (byCoin[t.coin] = { bets: 0, usd: 0 }); b.bets++; b.usd += t.pnl; } for (const b of Object.values(byCoin)) b.usd = Math.round(b.usd * 100) / 100;
  const out = { tf, risk: R, setups: rows.length, rows: rows.map((r) => ({ key: r.key, pct: sc.ratePct(r) })), signals, unpriced, tooPricey, wins, older: stats(0, mid), newer: stats(mid, now + 1), byCoin, at: Date.now() };
  BT.set(ck, { at: Date.now(), out }); if (BT.size > 40) BT.delete(BT.keys().next().value); return out;
}

// ---- live ----
async function ticks() {
  const cf = sc.getCfg(); let err = 0;
  await Promise.all(Object.entries(cf.products).map(async ([coin, p]) => { try { const r = await fetch(`https://api.exchange.coinbase.com/products/${p}/ticker`, { signal: AbortSignal.timeout(4000), headers: { "user-agent": "kashcow" } }); if (!r.ok) throw 0; const j = await r.json(), v = parseFloat(j.price); if (v > 0) live[coin] = { price: v, at: Date.now() }; } catch { err++; } }));
  feed = { at: Date.now(), err };
}
async function market(coin) {
  const ser = sc.getCfg().series[coin]; if (!ser) return null; const k = kal[coin]; if (k && Date.now() - k.at < 8000) return k.m;
  try { const r = await fetch(`https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=${ser}&status=open&limit=6`, { signal: AbortSignal.timeout(6000) }); if (!r.ok) return k ? k.m : null; const ms = ((await r.json()).markets || []).filter((m) => Date.parse(m.close_time) > Date.now()).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time)); kal[coin] = { at: Date.now(), m: ms[0] || null }; return ms[0] || null; } catch { return k ? k.m : null; }
}
const cents = (v) => { v = parseFloat(v); return Number.isFinite(v) && v > 0 && v < 1 ? Math.round(v * 100) : null; };
const mine = (tf) => load().trades.filter((t) => t.tf === tf), today = (tf) => { const d = etDay(Date.now() / 1000), a = mine(tf).filter((t) => etDay(t.t / 1000) === d); return { n: a.length, pnl: a.reduce((x, t) => x + (t.pnl || 0), 0) }; };
async function decide(coin, tf, R, rows) {
  const now = Date.now(), c = sc.recentCandles(coin, tf), i = c.length - 1, lv = live[coin]; const out = { state: "none", reason: [], price: lv ? lv.price : null };
  if (i < 4) return out; const closeT = c[i].t + tf * 60; out.age = Math.round(now / 1000 - closeT); if (!lv || now - lv.at > 30000) { out.state = "wait"; out.reason.push("live price feed is stale"); return out; }
  let best = null; for (const d of detect(c, i)) { const f = feats(c, i, d.dir, tf); for (const vr of ["any", "extreme", "volume", "size", "with1h", "against1h", "usHours"]) { if (!f[vr]) continue; const idx = rows.findIndex((r) => r.key === `${tf}|${d.pat}|${d.dir}|${vr}`); if (idx >= 0 && (!best || idx < best.idx)) best = { idx, ...d, vr, row: rows[idx] }; } }
  if (!best) return out; Object.assign(out, { pat: best.pat, dir: best.dir, vr: best.vr, pct: sc.ratePct(best.row), side: best.dir === "up" ? "YES" : "NO", closeT });
  const why = []; if (out.age > 150) why.push("signal is " + Math.round(out.age / 60) + " min old"); if (out.pct < R.minPct) why.push("hit rate " + out.pct + "% is under your " + R.minPct + "%");
  const atr = atrOf(c, i), mv = ((lv.price - c[i].c) / atr) * (best.dir === "up" ? 1 : -1); out.move = Math.round(mv * 100) / 100;
  if (mv < -R.moveMax) why.push("chart already moved against it (" + Math.abs(out.move) + " candles' worth)"); else if (mv > 1) why.push("chart already ran " + out.move + " candles' worth");
  const m = await market(coin); if (!m) why.push("no open Kalshi market"); else {
    const ask = cents(best.dir === "up" ? m.yes_ask_dollars : m.no_ask_dollars), left = (Date.parse(m.close_time) - now) / 60000; out.ask = ask; out.ticker = m.ticker; out.closeTs = Date.parse(m.close_time); out.left = Math.round(left * 10) / 10;
    if (ask == null) why.push("no Kalshi ask"); else if (ask > R.maxAsk) why.push("ask " + ask + "¢ is over your " + R.maxAsk + "¢ limit"); if (left < 2) why.push("under 2 minutes left");
    if (ask != null) { out.stopAt = R.stopC > 0 ? Math.max(1, ask - R.stopC) : null; out.sellAt = R.tpC > 0 ? Math.min(99, ask + R.tpC) : null; }
  }
  const t = today(tf), key = `${coin}|${tf}|${closeT}`; if (t.n >= R.maxBets) why.push("today's " + R.maxBets + " bets used"); if (t.pnl <= -R.dayLoss) why.push("today's loss limit hit");
  const lastT = mine(tf).find((x) => x.coin === coin); if (lastT && lastT.closeT && closeT - lastT.closeT < R.cool * tf * 60 && lastT.key !== key) why.push("cooling down after the last " + coin + " bet");
  out.key = key; if (why.length) { out.state = "wait"; out.reason = why; } else { out.state = "bet"; out.reason = ["all risk checks passed"]; } return out;
}
let tfLast = {};
export async function loop() {
  if (loop.busy) return; loop.busy = true; const d = load();
  try {
    await ticks(); const now = Date.now() / 1000;
    for (const tf of TFS) { const R = d.risk[tf]; const rows = setupRows(tf, R.top); dec[tf] = {}; if (!R.on) continue;
      for (const coin of Object.keys(sc.getCfg().products)) { const x = await decide(coin, tf, R, rows); dec[tf][coin] = x;
        if (x.state === "bet" && !d.trades.some((t) => t.key === x.key)) {
          const tr = { id: Date.now() + coin + tf, t: Date.now(), key: x.key, coin, tf, pat: x.pat, vr: x.vr, side: x.side, ask: x.ask, ticker: x.ticker, closeTs: x.closeTs, closeT: x.closeT, bet: R.bet, pct: x.pct, stopAt: x.stopAt, sellAt: x.sellAt };
          d.trades.unshift(tr); d.trades.length = Math.min(d.trades.length, 400); save();
          if (d.tg) { try { sc.getCfg().notify({ _reader: true, text: `🕯️ ${coin} · ${tf}m ${x.pat}\nBet ${x.side} (${x.dir === "up" ? "up" : "down"}) · Kalshi ask ${x.ask}¢ · stake $${R.bet}\n${x.stopAt ? "Exit if it falls to " + x.stopAt + "¢. " : "Hold to the end. "}${x.sellAt ? "Sell at " + x.sellAt + "¢." : ""}\nHit rate ${x.pct}% · chart move ${x.move}` }); } catch {} }
        } }
    }
    for (const t of d.trades) { // grade finished markets
      if (t.res || !t.closeTs || Date.now() < t.closeTs + 45000) continue;
      try { const r = await fetch(`https://external-api.kalshi.com/trade-api/v2/markets/${t.ticker}`, { signal: AbortSignal.timeout(6000) }); if (!r.ok) continue; const m = (await r.json()).market, res = m && m.result; if (res === "yes" || res === "no") { const win = (res === "yes") === (t.side === "YES"), cost = t.ask + SLIP + feeC(t.ask + SLIP); t.res = win ? "win" : "loss"; t.pnl = Math.round(t.bet * (((win ? 100 : 0) - cost) / cost) * 100) / 100; save(); } else if (Date.now() > t.closeTs + 7200000) { t.res = "n/a"; t.pnl = 0; save(); } } catch {}
    }
  } finally { loop.busy = false; }
}
export function start() {
  load(); setInterval(() => loop().catch(() => {}), 5000);
  const refreshAt = async () => { for (const coin of Object.keys(sc.getCfg().products)) { try { await sc.refresh(coin); } catch {} } };
  setInterval(() => { const s = Math.floor(Date.now() / 1000), sec = s % 300; const k = Math.floor(s / 5); if ((sec === 3 || sec === 13) && tfLast.k !== k) { tfLast.k = k; refreshAt().catch(() => {}); } }, 1000);
}
export function view() {
  const d = load(), res = d.trades.filter((t) => t.res === "win" || t.res === "loss");
  const tfs = {}; for (const tf of TFS) { const r = res.filter((t) => t.tf === tf), w = r.filter((t) => t.res === "win").length, rows = setupRows(tf, d.risk[tf].top);
    tfs[tf] = { risk: { ...d.risk[tf] }, defaults: DEF[tf], setups: rows.map((x) => ({ key: x.key, pct: sc.ratePct(x), tr: x.tr, te: x.te, ev: x.ev, level: x.level })), live: dec[tf] || {}, today: today(tf), record: { n: r.length, w, usd: Math.round(r.reduce((a, t) => a + (t.pnl || 0), 0) * 100) / 100 } }; }
  return { tfs, tg: d.tg, feed: { ...feed, coins: Object.fromEntries(Object.entries(live).map(([c, v]) => [c, v.price])) }, trades: d.trades.slice(0, 30) };
}
