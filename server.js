import "./env.js";
import express from "express";
import compression from "compression";
import crypto from "crypto";
import WS from "ws";
try { const u = await import("undici"); u.setGlobalDispatcher(new u.Agent({ keepAliveTimeout: 60000, keepAliveMaxTimeout: 600000, connections: 32, pipelining: 1 })); } catch (e) { console.error("keep-alive agent not available:", String(e.message || e).slice(0, 100)); } // keep connections to Kalshi/Coinbase open so an order never pays for a new TLS handshake; the app runs fine without it
import * as botmod from "./bot.js";
import * as hist from "./history.js";
import * as extras from "./extras.js";
import * as sports from "./sports.js";
const samplesWith = (c) => { const a = hist.samplesFor(c); try { extras.attach(c, a); } catch {} return a; }; // stored samples plus volume/level data where it has been built
import * as strat from "./strategy.js";
import * as users from "./users.js";
import * as stripe from "./stripe.js";
import * as apple from "./apple.js";
import * as cal from "./calendar.js";
import { createLive, loadLive, BUCKETS, bucketOf, hourET, sumPnl } from "./live.js";
import fs from "fs";
import { fileURLToPath } from "url";
import path from "path";
import v8 from "v8";
import vm from "vm";

const app = express();
app.use(compression({ threshold: 1024, filter: (req, res) => (req.path === "/api/stream" || req.headers["x-no-compression"] ? false : compression.filter(req, res)) })); // gzip the JSON and page responses; the live price stream is left as is so it keeps updating instantly
cal.load();
const BASE = process.env.KALSHI_BASE || "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KashCow/1.0", Accept: "application/json" };
const cents = (s) => { const v = Number(s); return Number.isFinite(v) ? Math.round(v * 100) : null; };

// ---- Live Kalshi markets (public, no key): used only to show bets that fit the strategy right now ----
// keepExtremes: a market where one side is nearly certain often has no ask on the other side (or an ask of 100¢). The live Bitcoin market
// must still show then, so fall back to the opposite bid, then the last trade, and clamp to 1–99¢.
export function flatten(events, { keepExtremes = false } = {}) {
  const out = [];
  for (const ev of events) for (const m of ev.markets || []) {
    if (m.status !== "active") continue;
    let yes = cents(m.yes_ask_dollars), no = cents(m.no_ask_dollars);
    const bad = (v) => v === null || v <= 0 || v >= 100;
    if (keepExtremes && (bad(yes) || bad(no))) {
      const yb = cents(m.yes_bid_dollars), nb = cents(m.no_bid_dollars), lp = cents(m.last_price_dollars);
      if (bad(yes)) yes = nb !== null && nb > 0 && nb < 100 ? 100 - nb : yb !== null && yb > 0 && yb < 100 ? yb : lp !== null && lp > 0 && lp < 100 ? lp : null;
      if (bad(no)) no = yb !== null && yb > 0 && yb < 100 ? 100 - yb : nb !== null && nb > 0 && nb < 100 ? nb : lp !== null && lp > 0 && lp < 100 ? 100 - lp : null;
      if (yes === null && no !== null) yes = 100 - no; if (no === null && yes !== null) no = 100 - yes;
      if (yes === null || no === null) { const f = m.floor_strike != null; if (!f) continue; yes = yes ?? 50; no = no ?? 50; }
      yes = Math.min(99, Math.max(1, yes)); no = Math.min(99, Math.max(1, no));
    }
    if (yes === null || no === null || yes <= 0 || yes >= 100 || no <= 0 || no >= 100) continue;
    out.push({ category: ev.category || "Other", event: ev.title || ev.event_ticker, ticker: m.ticker, title: m.title || m.yes_sub_title || m.ticker, yes, no, vol24: Number(m.volume_24h_fp) || 0, close: m.close_time || null, stype: m.strike_type || null, floor: m.floor_strike ?? null, cap: m.cap_strike ?? null });
  }
  return out;
}
let live = { ts: 0, markets: [], done: false, err: null };
let cryptoSeries = [], seriesAt = 0;
async function crawlOnce() {
  cryptoSeries = [hist.activeSeries()]; // only the token we are working with
  const all = []; let i = 0, fails = 0, lastE = "";
  const worker = async () => {
    while (i < cryptoSeries.length) {
      const t = cryptoSeries[i++];
      try {
        const u = new URL(BASE + "/events");
        u.searchParams.set("series_ticker", t); u.searchParams.set("status", "open"); u.searchParams.set("with_nested_markets", "true"); u.searchParams.set("limit", "50");
        let j;
        if (process.env.KALSHI_KEY_ID && process.env.KALSHI_PRIVATE_KEY) { // a signed request is limited per account instead of per shared server address
          try { j = await kalshiGet("/events" + u.search); } catch (e2) { j = null; }
        }
        if (!j) j = await getJson(u.toString());
        for (const ev of j.events || []) ev.category = hist.CATEGORY;
        all.push(...flatten(j.events || []));
      } catch (e) { fails++; lastE = String((e && e.message) || e).slice(0, 120); }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (!all.length && fails) throw new Error("Kalshi unreachable (" + fails + " series failed: " + lastE + ")");
  live = { ts: Date.now(), markets: all, done: true, err: null };
}
async function crawlLoop() {
  for (;;) {
    try { await crawlOnce(); } catch (e) { live.err = String(e.message || e); console.error("crawl failed:", live.err); hist.yieldToLive(90000); if (/429/.test(live.err)) await new Promise((r) => setTimeout(r, 45000)); }
    await new Promise((r) => setTimeout(r, 15000));
  }
}

// Rolling record (about 30 min) of Bitcoin price and the open market's YES price, for the live chart.
// How long the server's event loop stalls (anything over ~250 ms makes the live feed hiccup for everyone).
export const loopLag = { max: 0, over250: 0, since: Date.now(), worst: 0 };
{ let last = Date.now(); setInterval(() => { const n = Date.now(), d = n - last - 100; last = n; if (d > loopLag.max) loopLag.max = d; if (d > 250) { loopLag.over250++; if (d > loopLag.worst) loopLag.worst = d; } if (n - loopLag.since > 300000) { loopLag.max = 0; loopLag.over250 = 0; loopLag.worst = 0; loopLag.since = n; } }, 100).unref(); }
export const trace = [];
const pushTrace = (t, spot, yes) => { trace.push({ t, spot, yes }); if (trace.length > 1700) trace.splice(0, trace.length - 1700); };
async function seedTrace() {
  try { // backfill spot from Coinbase 1-minute candles so the chart isn't empty after a restart
    const c = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60");
    const rows = c.map((x) => ({ t: (x[0] + 60) * 1000, spot: x[4], yes: null })).sort((a, b) => a.t - b.t).filter((r) => r.t > Date.now() - 66 * 60000);
    const first = trace.length ? trace[0].t : Infinity;
    trace.unshift(...rows.filter((r) => r.t < first));
  } catch {}
}
// Fast refresh (3s) of just the open 15-minute Bitcoin markets, so the live panel prices stay fresh.
const COMM_ONLY = new Set(["WTI", "BRENT", "NATGAS", "COPPER", "PLATINUM", "PALLADIUM"]), COMM_SIDE = new Set(["WTI", "BRENT", "NATGAS", "COPPER", "PLATINUM", "PALLADIUM", "GOLD", "SILVER"]); // commodity-only markets (admin Commodities mode)
const ALT = ["ETH", "SOL", "XRP", "DOGE", "BNB", "NEAR", "GOLD", "SILVER", "WTI", "BRENT", "NATGAS", "COPPER", "PLATINUM", "PALLADIUM"]; // coins besides Bitcoin
const pastC = Object.fromEntries(ALT.map((a) => [a, []]));
async function pastLoop() {
  for (;;) {
    try {
      const u = new URL(BASE + "/markets");
      u.searchParams.set("series_ticker", "KXBTC15M"); u.searchParams.set("status", "settled"); u.searchParams.set("limit", "8");
      u.searchParams.set("min_close_ts", String(Math.floor(Date.now() / 1000) - 3 * 3600));
      const j = await getJson(u.toString()); // newest first
      const rows = (j.markets || []).filter((m) => m.result === "yes" || m.result === "no").map((m) => ({ ticker: m.ticker, close: Date.parse(m.close_time), result: m.result })).sort((a, b) => a.close - b.close);
      if (rows.length) { past.length = 0; past.push(...rows.slice(-6)); }
    } catch {}
    for (const a of ALT) { // the same recent-results strip for the other coins
      try {
        const u = new URL(BASE + "/markets");
        u.searchParams.set("series_ticker", "KX" + a + "15M"); u.searchParams.set("status", "settled"); u.searchParams.set("limit", "8");
        u.searchParams.set("min_close_ts", String(Math.floor(Date.now() / 1000) - 3 * 3600));
        const j = await getJson(u.toString());
        const rows = (j.markets || []).filter((m) => m.result === "yes" || m.result === "no").map((m) => ({ ticker: m.ticker, close: Date.parse(m.close_time), result: m.result })).sort((x, y) => x.close - y.close);
        if (rows.length) pastC[a] = rows.slice(-6);
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 20000));
  }
}
// Other 15-minute crypto markets on Kalshi (read-only list for the Markets menu)
const C15 = [["ETH","Ethereum","KXETH15M"],["SOL","Solana","KXSOL15M"],["XRP","XRP","KXXRP15M"],["DOGE","Dogecoin","KXDOGE15M"],["BNB","BNB","KXBNB15M"],["HYPE","Hyperliquid","KXHYPE15M"],["ADA","Cardano","KXADA15M"],["BCH","Bitcoin Cash","KXBCH15M"],["ZEC","Zcash","KXZEC15M"],["TON","Toncoin","KXTON15M"],["NEAR","NEAR","KXNEAR15M"]];
let c15 = { ts: 0, items: [] };
async function crypto15Loop() {
  for (;;) {
    try {
      const out = await Promise.all(C15.map(async ([sym, name, series]) => {
        try {
          const j = await getJson(BASE + "/markets?series_ticker=" + series + "&status=open&limit=5");
          const m = (j.markets || []).filter((x) => x.close_time && Date.parse(x.close_time) > Date.now()).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time))[0];
          if (!m) return { sym, name, series, open: false };
          const bid = Math.round(parseFloat(m.yes_bid_dollars) * 100), ask = Math.round(parseFloat(m.yes_ask_dollars) * 100);
          return { sym, name, series, open: true, ticker: m.ticker, target: m.floor_strike, yesBid: Number.isFinite(bid) ? bid : null, yesAsk: Number.isFinite(ask) ? ask : null, close: m.close_time };
        } catch (e) { return { sym, name, series, open: false }; }
      }));
      c15 = { ts: Date.now(), items: out };
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 10000));
  }
}
// ---- Charts page: the three live Kalshi crypto 15-minute markets (Bitcoin, Ethereum, Solana) ----
const CHART_COINS = { BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana", XRP: "XRP", DOGE: "Dogecoin", BNB: "BNB", NEAR: "NEAR", GOLD: "Gold", SILVER: "Silver", WTI: "WTI Oil", BRENT: "Brent Oil" };
function chartData(coin, { trace = true, since = 65 * 60000 } = {}) {
  const now = Date.now();
  if (coin === "BTC") {
    const j = liveBtc({ withTrace: trace }), m = j.market;
    return { coin, name: CHART_COINS.BTC, now, src: j.src, spot: j.spot, spotTs: j.spotTs, vol: j.vol, past: j.past || [], trace: (j.trace || []).filter((p) => p[0] >= now - since),
      market: m ? { ticker: m.ticker, title: m.title, target: m.target, close: m.close, secondsLeft: Math.max(0, Math.round((Date.parse(m.close) - now) / 1000)), yes: m.yes, no: m.no, fairYes: m.fairYes, vol24: m.vol24, avgSoFar: m.avgSoFar, settling: !!m.settling } : null };
  }
  const f = feedsC[coin], mk = f.mk && now - f.mkTs < 15000 && f.mk.close > now ? f.mk : null;
  let fair = null;
  if (mk && f.spot) { const fy = strat.fairYes(f.spot, f.vol, (mk.close - now) / 3600000, { stype: "greater", floor: mk.target }, null); if (fy !== null) fair = Math.round(fy * 100); }
  return { coin, name: CHART_COINS[coin], now, src: "Coinbase", spot: f.spot, spotTs: f.ts, vol: f.vol, past: pastC[coin] || [],
    trace: trace ? traceC[coin].filter((p) => p.t >= now - since).map((p) => [p.t, p.spot, p.yes]) : [],
    market: mk ? { ticker: mk.ticker, target: mk.target, close: new Date(mk.close).toISOString(), secondsLeft: Math.max(0, Math.round((mk.close - now) / 1000)), yes: mk.yesAsk, no: mk.noAsk, fairYes: fair } : null };
}
app.get("/api/charts", (_req, res) => res.json({ now: Date.now(), coins: Object.fromEntries(Object.keys(CHART_COINS).map((c) => [c, chartData(c, { since: 16 * 60000 })])) }));
app.get("/api/charts/:coin", (req, res) => { const c = String(req.params.coin).toUpperCase(); if (!CHART_COINS[c]) return res.status(404).json({ error: "Unknown coin." }); res.json(chartData(c, { trace: req.query.trace !== "0" })); });
// Kalshi-style market combo (admin): for chosen legs (coin:side), how often did every leg win together in history, versus if they were independent?
// Markets of different coins close at the same moment, so they line up by close time. Optional px = each leg's live price (cents): then only past markets priced within 8¢ of it count.
app.get("/api/admin/kcombo", users.requireUser, (req, res) => {
  const legs = String(req.query.legs || "").split(",").map((x) => x.split(":")).filter((x) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(x[0]) && ["yes", "no"].includes(x[1])).slice(0, 6);
  if (legs.length < 2 || new Set(legs.map((l) => l[0])).size !== legs.length) return res.status(400).json({ error: "Pick 2 or more different markets." });
  const k = Math.max(1, Math.min(14, Math.round(Number(req.query.k)) || 7)), px = String(req.query.px || "").split(",").map(Number), TOL = 8;
  const maps = legs.map(([c]) => { const m = new Map(); for (const s of samplesWith(c) || []) m.set(s.close, s); return m; });
  let n = 0, hit = 0, np = 0, hitP = 0; const w = legs.map(() => 0), wp = legs.map(() => 0);
  for (const [close, s0] of maps[0]) {
    const ss = [s0]; let ok = true; for (let i = 1; i < legs.length; i++) { const s = maps[i].get(close); if (!s) { ok = false; break; } ss.push(s); } if (!ok) continue;
    const won = ss.map((s, i) => (legs[i][1] === "yes" ? s.won : !s.won)), all = won.every(Boolean);
    n++; if (all) hit++; won.forEach((x, i) => { if (x) w[i]++; });
    const pr = ss.map((s, i) => { const y = s.p[k]; return y == null || y === hist.MISSING || y <= 0 || y >= 100 ? null : legs[i][1] === "yes" ? y : 100 - y; });
    if (pr.every((p, i) => p != null && (!Number.isFinite(px[i]) || Math.abs(p - px[i]) <= TOL))) { np++; if (all) hitP++; won.forEach((x, i) => { if (x) wp[i]++; }); }
  }
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null), prod = (arr, d) => (d ? Math.round(arr.reduce((a, x) => a * (x / d), 1) * 1000) / 10 : null);
  res.json({ legs: legs.map((l) => l.join(":")), k, n, joint: pct(hit, n), indep: prod(w, n), near: { n: np, joint: pct(hitP, np), indep: prod(wp, np) } });
});
// Back test for a market combo (admin): buy the combo at the multiplied price k minutes before close in every past market where the chosen coins all closed together, hold to the end.
// markup = extra % on the multiplied price (a stand-in for the market makers' margin); the fee uses the same formula as one contract at the combined price. near=1 keeps only markets priced within 8¢ of px (live prices).
// Late parlay study: at k minutes left, take the N surest 15-minute outcomes across coins (each at or above T cents) as one combo and hold to the end.
async function parlayStudy16() {
  const t0 = Date.now(), coins = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"], by = new Map();
  for (const c of coins) for (const s of samplesWith(c) || []) { let o = by.get(s.close); if (!o) by.set(s.close, (o = [])); o.push(s); }
  const closes = [...by.keys()].sort((a, b) => a - b), nowS = Date.now() / 1000, wins = { y365: [nowS - 365 * 86400, nowS + 1], d180: [nowS - 180 * 86400, nowS + 1], older: [nowS - 365 * 86400, nowS - 182 * 86400] };
  const rows = [];
  for (const k of [1, 2, 3, 4]) for (const T of [80, 85, 90, 93, 95]) for (const N of [1, 2, 3, 4, 5, 6]) {
    const ev = [];
    for (const cl of closes) {
      const lg = []; for (const s of by.get(cl)) { const y = s.p && s.p[k]; if (y == null || y === hist.MISSING || y <= 0 || y >= 100) continue; const fav = y >= 50, px = fav ? y : 100 - y; if (px >= T && px <= 99) lg.push({ px, win: fav ? !!s.won : !s.won }); }
      if (lg.length < N) continue; lg.sort((a, b) => b.px - a.px); const u = lg.slice(0, N);
      ev.push({ close: cl, p: u.reduce((a, x) => a * x.px / 100, 1) * 100, win: u.every((x) => x.win) });
    }
    const one = (w, mk) => { let n = 0, wn = 0, usd = 0, risk = 0; for (const e of ev) { if (e.close < w[0] || e.close > w[1]) continue; const c = e.p * (1 + mk / 100) + 1; if (!(c >= 1 && c < 99)) continue; const cost = c + strat.feeC(c); n++; risk += cost; if (e.win) { wn++; usd += 100 - cost; } else usd -= cost; } return { n, win: n ? Math.round(wn / n * 1000) / 10 : 0, roi: risk ? Math.round(usd / risk * 1000) / 10 : null }; };
    for (const mk of [0, 3, 6]) rows.push({ k, T, N, mk, y: one(wins.y365, mk), h: one(wins.d180, mk), o: one(wins.older, mk) });
    await new Promise((r) => setImmediate(r));
  }
  console.log("PARLAY " + JSON.stringify({ closes: closes.length, rows: rows.length, secs: Math.round((Date.now() - t0) / 1000) }));
  const good = rows.filter((r) => r.y.n >= 100 && r.y.roi > 0 && r.h.roi > 0 && r.o.roi > 0).sort((a, b) => Math.min(b.h.roi, b.o.roi) - Math.min(a.h.roi, a.o.roi));
  console.log("PARLAY-GOOD " + JSON.stringify({ n: good.length, of: rows.length }));
  for (const r of good.slice(0, 15)) console.log("PARLAY-ROW " + JSON.stringify(r));
  for (const N of [1, 2, 3, 4, 5, 6]) { const g = rows.filter((r) => r.N === N && r.mk === 0 && r.y.n >= 100), b = g.sort((x, y) => y.y.roi - x.y.roi)[0]; console.log("PARLAY-BYN " + JSON.stringify({ N, cfgs: g.length, avgRoi: g.length ? Math.round(g.reduce((a, r) => a + r.y.roi, 0) / g.length * 10) / 10 : null, best: b || null })); }
  console.log("PARLAY-DONE");
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "parlay-v16.done"); const t = setTimeout(() => { if (fs.existsSync(flag)) return; try { fs.writeFileSync(flag, "1"); } catch {} parlayStudy16().catch((e) => console.log("PARLAY failed " + e.message)); }, 130000); if (t.unref) t.unref(); }
// Combo bot back test: in the last few minutes, bet combos of the surest outcomes across coins (every leg at or above a minimum), hold to the end.
const comboRuleBy = (coins) => { const by = new Map(); for (const c of coins) for (const s of samplesWith(c) || []) { let o = by.get(s.close); if (!o) by.set(s.close, (o = [])); o.push({ c, s }); } return by; };
function comboRuleRun(P, by, raw) { // one combo rule over the saved history: results for the last 30, 90, 180 and 365 days
  const { n, kmin, kmax, minLeg, minCombo, markup, bet, all, maxCombos } = P;
  const closes = [...by.keys()].sort((a, b) => a - b), nowS = Date.now() / 1000, bets = [];
  const subsets = (arr, r) => { const out = []; const rec = (i, cur) => { if (cur.length === r) { out.push(cur.slice()); return; } for (let j = i; j < arr.length; j++) { cur.push(arr[j]); rec(j + 1, cur); cur.pop(); } }; rec(0, []); return out; };
  for (const cl of closes) {
    const items = by.get(cl); if (items.length < n) continue;
    for (let k = kmax; k >= kmin; k--) {
      const lg = []; for (const { c, s } of items) { const y = s.p && s.p[k]; if (y == null || y === hist.MISSING || y <= 0 || y >= 100) continue; const fav = y >= 50, px = fav ? y : 100 - y; if (px >= minLeg && px <= 99) lg.push({ c, px, win: fav ? !!s.won : !s.won }); }
      if (lg.length < n) continue; lg.sort((a, b) => b.px - a.px);
      let combos = all ? subsets(lg.slice(0, 7), n) : [lg.slice(0, n)];
      combos = combos.map((u) => ({ u, p: u.reduce((a, x) => a * x.px / 100, 1) * 100 })).filter((x) => x.p >= minCombo).sort((a, b) => b.p - a.p).slice(0, all ? maxCombos : 1);
      if (!combos.length) continue;
      for (const { u, p } of combos) { const c = p * (1 + markup / 100) + 1; if (!(c >= 1 && c < 99)) continue; const cost = c + strat.feeC(c), win = u.every((x) => x.win); bets.push({ close: cl, k, cost, win, p, usd: win ? bet * (100 - cost) / cost : -bet, legs: u.map((x) => x.c).join("+") }); }
      break;
    }
  }
  const one = (days) => { const lo = nowS - days * 86400, b = bets.filter((x) => x.close >= lo); let usd = 0, w = 0, cs = 0, peak = 0, dd = 0; const day = {}; for (const x of b) { usd += x.usd; if (x.win) w++; cs += x.cost; if (usd > peak) peak = usd; dd = Math.max(dd, peak - usd); const d = Math.floor(x.close / 86400); day[d] = (day[d] || 0) + x.usd; } const dv = Object.values(day);
    return { days, bets: b.length, windows: new Set(b.map((x) => x.close)).size, win: b.length ? Math.round(w / b.length * 1000) / 10 : null, usd: Math.round(usd * 100) / 100, roi: b.length ? Math.round(usd / (b.length * bet) * 1000) / 10 : null, avgPrice: b.length ? Math.round(cs / b.length * 10) / 10 : null, maxDrop: Math.round(dd * 100) / 100, worstDay: dv.length ? Math.round(Math.min(...dv) * 100) / 100 : null, bestDay: dv.length ? Math.round(Math.max(...dv) * 100) / 100 : null }; };
  if (raw) return bets; // read-only analysis wants every simulated bet
  return [30, 60, 90, 180, 365].map(one);
}
const cbRealStats = () => { const d = []; for (const b of cbLoad()) { if (b.mode !== "live") continue; for (const x of b.bets || []) if (x.mode === "live" && x.status === "done" && x.cost > 0 && Number.isFinite(x.pnl)) d.push(x); } const n = d.length, w = d.filter((x) => x.win).length, cost = d.reduce((a, x) => a + x.cost, 0), pnl = d.reduce((a, x) => a + x.pnl, 0); return n ? { n, win: Math.round(w / n * 1000) / 10, roi: cost ? Math.round(pnl / cost * 1000) / 10 : null, usd: Math.round(pnl * 100) / 100 } : { n: 0 }; };
// Back-test realism: the real bots only take combos at or above the account's minimum chance, and the real price runs about 3% over the multiplied leg prices, so the back test applies both as floors.
const CB_MARKUP_FLOOR = 3;
app.get("/api/admin/kcombo/rule", users.requireUser, (req, res) => {
  if (!cbBusyOk(req, res)) return;
  const q = req.query, num = (v, d, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d));
  const coins = String(q.coins || "BTC,ETH,SOL,XRP,DOGE,NEAR").split(",").filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)), n = Math.round(num(q.n, 3, 2, 6));
  if (coins.length < n) return res.status(400).json({ error: "Pick at least " + n + " coins." });
  let kmin = Math.round(num(q.kmin, 2, 1, 14)), kmax = Math.round(num(q.kmax, 4, 1, 14)); if (kmin > kmax) [kmin, kmax] = [kmax, kmin];
  const minLeg = num(q.minLeg, 85, 50, 99), minCombo = num(q.minCombo, 0, 0, 99), markup = num(q.markup, 0, 0, 100), bet = num(q.bet, 10, 1, 100000), all = q.mode === "all", maxCombos = Math.round(num(q.maxCombos, 5, 1, 20));
  const rk = cbRisk(req.uid), minC = Math.max(minCombo, Number(rk.minCombo) || 0), mk = Math.max(markup, CB_MARKUP_FLOOR);
  res.json({ params: { coins, n, kmin, kmax, minLeg, minCombo: minC, markup: mk, bet, mode: all ? "all" : "top", maxCombos }, floors: { minCombo: minC !== minCombo ? minC : null, markup: mk !== markup ? mk : null }, real: cbRealStats(), wins: comboRuleRun({ n, kmin, kmax, minLeg, minCombo: minC, markup: mk, bet, all, maxCombos }, comboRuleBy(coins)) });
});
// Find best combination: tries many leg counts, time windows and minimum-price levels on the saved history and returns the steadiest few (the lower of the 90-day and 365-day return, so one hot stretch cannot win).
app.get("/api/admin/kcombo/best", users.requireOwner, (req, res) => { (async () => {
  const q = req.query, num = (v, d, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d));
  const coins = String(q.coins || "BTC,ETH,SOL,XRP,DOGE,NEAR").split(",").filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)), markup = Math.max(num(q.markup, 3, 0, 100), CB_MARKUP_FLOOR), bet = num(q.bet, 10, 1, 100000), minFloor = Number(cbRisk().minCombo) || 0;
  if (coins.length < 3) return res.status(400).json({ error: "Pick at least 3 coins." });
  const by = comboRuleBy(coins), out = []; let tried = 0;
  for (const n of [3, 4, 5, 6]) { if (n > coins.length) continue;
    for (const [kmin, kmax] of [[3, 3], [2, 4], [1, 6], [5, 10], [10, 14]]) for (const minLeg of [67, 75, 80, 85, 90]) {
      await new Promise((r) => setImmediate(r)); tried++;
      const w = comboRuleRun({ n, kmin, kmax, minLeg, minCombo: minFloor, markup, bet, all: false, maxCombos: 5 }, by), d = Object.fromEntries(w.map((x) => [x.days, x]));
      if (!(d[365].bets >= 100 && d[90].bets >= 50 && d[60].bets >= 30 && d[30].bets >= 15 && d[30].roi != null && d[60].roi != null && d[90].roi != null)) continue;
      out.push({ rule: { coins, n, kmin, kmax, minLeg, mode: "top" }, score: Math.min(d[30].roi, d[60].roi, d[90].roi), wins: w });
    } }
  out.sort((a, b) => b.score - a.score);
  const picked = []; for (const n of [3, 4, 5, 6]) picked.push(...out.filter((x) => x.rule.n === n).slice(0, 2)); out.length = 0; out.push(...picked);
  res.json({ tried, markup, bet, minCombo: minFloor, real: cbRealStats(), best: out });
  })().catch((e) => res.status(500).json({ error: String(e.message || e).slice(0, 200) })); });
app.get("/api/admin/kcombo/test", users.requireUser, (req, res) => {
  if (!cbBusyOk(req, res)) return;
  const legs = String(req.query.legs || "").split(",").map((x) => x.split(":")).filter((x) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(x[0]) && ["yes", "no"].includes(x[1])).slice(0, 6);
  if (legs.length < 2 || new Set(legs.map((l) => l[0])).size !== legs.length) return res.status(400).json({ error: "Pick 2 or more different markets." });
  const k = Math.max(1, Math.min(14, Math.round(Number(req.query.k)) || 7)), markup = Math.max(0, Math.min(200, Number(req.query.markup) || 0)), bet = Math.max(1, Math.min(100000, Number(req.query.bet) || 10)), near = req.query.near === "1", px = String(req.query.px || "").split(",").map(Number);
  const maps = legs.map(([c]) => { const m = new Map(); for (const s of samplesWith(c) || []) m.set(s.close, s); return m; }), rows = [];
  for (const [close, s0] of maps[0]) {
    const ss = [s0]; let ok = true; for (let i = 1; i < legs.length; i++) { const s = maps[i].get(close); if (!s) { ok = false; break; } ss.push(s); } if (!ok) continue;
    const pr = ss.map((s, i) => { const y = s.p[k]; return y == null || y === hist.MISSING || y <= 0 || y >= 100 ? null : legs[i][1] === "yes" ? y : 100 - y; }); if (pr.some((p) => p == null)) continue;
    if (near && !pr.every((p, i) => !Number.isFinite(px[i]) || Math.abs(p - px[i]) <= 8)) continue;
    rows.push({ close, p: pr.reduce((a, x) => a * (x / 100), 1) * 100, win: ss.every((s, i) => (legs[i][1] === "yes" ? s.won : !s.won)) });
  }
  const nowS = Date.now() / 1000, one = (days, mk) => { let n = 0, w = 0, usd = 0, cs = 0; for (const r of rows) { if (r.close < nowS - days * 86400) continue; const c = r.p * (1 + mk / 100) + 1; if (!(c >= 1 && c < 99)) continue; const cost = c + strat.feeC(c); n++; cs += c; if (r.win) w++; usd += bet * (((r.win ? 100 : 0) - cost) / cost); } return { n, win: n ? Math.round((w / n) * 1000) / 10 : null, avgPrice: n ? Math.round((cs / n) * 10) / 10 : null, usd: Math.round(usd * 100) / 100, roi: n ? Math.round((usd / (n * bet)) * 1000) / 10 : null }; };
  const wins = [30, 90, 180, 365].map((d) => ({ days: d, ...one(d, markup) }));
  let be = null; for (let m = 0; m <= 60; m += 0.5) { if (one(365, m).usd >= 0) be = m; else break; }
  res.json({ legs: legs.map((l) => l.join(":")), k, markup, bet, near, markets: rows.length, wins, breakEvenMarkup: wins[3].n && one(365, 0).usd >= 0 ? be : null });
});
app.get("/api/crypto15", (req, res) => res.json({ ...c15, feeds: Object.fromEntries(Object.entries(feedsC).map(([k, f]) => [k, { spot: f.spot, vol: f.vol, spotAgoMs: f.ts ? Date.now() - f.ts : null, market: f.mk ? { ticker: f.mk.ticker, yesAsk: f.mk.yesAsk, noAsk: f.mk.noAsk, target: f.mk.target } : null }])) }));
async function btcMarketLoop() {
  for (;;) {
    try {
      const j = await getJson(BASE + "/markets?series_ticker=KXBTC15M&status=open&limit=5");
      const fresh = flatten([{ category: hist.CATEGORY, title: "BTC 15 min", markets: j.markets || [] }], { keepExtremes: true });
      live = { ...live, markets: live.markets.filter((m) => !/^KXBTC15M/.test(m.ticker)).concat(fresh), ts: Date.now(), err: null };
      const cur = live.markets.filter((m) => /^KXBTC15M/.test(m.ticker) && Date.parse(m.close) > Date.now()).sort((a, b) => Date.parse(a.close) - Date.parse(b.close))[0];
      if (btc.spot) pushTrace(Date.now(), btc.spot, cur ? cur.yes : null);
    } catch (e) { live.err = String(e.message || e); }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// ---- Bitcoin spot + volatility from Coinbase, an independent check on crypto bets ----
let btc = { src: "Coinbase", spot: null, vol: 0.5, volSource: "assumed 50%", ts: 0 };
async function getJson(url) { const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000) }); if (!r.ok) { let b = ""; try { b = (await r.text()).slice(0, 80).replace(/\s+/g, " "); } catch {} throw new Error("HTTP " + r.status + " " + b + " " + url.replace(/^https?:\/\/[^/]+/, "")); } return r.json(); }
// ---- Kalshi's CF Benchmarks feed: the actual BRTI index that Kalshi settles on (needs your Kalshi API key) ----
// Set on Railway (never in code): KALSHI_KEY_ID and KALSHI_PRIVATE_KEY (the PEM text; \n escapes are fine).
const brti = { on: false, ts: 0, err: null, msgs: 0 };
// Raw tick history of each price feed (last 90 s), used by the feed comparison panel.
const cbTicks = [], brTicks = [];
// Coinbase minus Kalshi index, smoothed: Coinbase reads a few dollars high, which matters close to the target.
let biasEma = null;
const biasNow = (now = Date.now()) => { const lc = cbTicks[cbTicks.length - 1], lb = brTicks[brTicks.length - 1]; if (lc && lb && now - lc[0] < 1500 && now - lb[0] < 1500) { const d = lc[1] - lb[1]; if (Math.abs(d) < 200) biasEma = biasEma === null ? d : biasEma + (d - biasEma) * 0.0007; } };
export const getBias = () => biasEma;
// when only Coinbase is available, remove the measured bias so distances to the target line up with Kalshi's index
export const adjBtc = (b) => (b && b.src === "Coinbase" && biasEma !== null && b.spot ? { ...b, spot: b.spot - biasEma } : b);
const pushTick = (arr, p) => { const t = Date.now(); arr.push([t, p]); while (arr.length > 800 || (arr.length && t - arr[0][0] > 90000)) arr.shift(); };
const rateOf = (arr, now) => arr.filter((x) => now - x[0] <= 10000).length / 10;
function holdGrid(arr, t0, t1, step) { const out = []; let i = 0, last = null; for (let t = t0; t <= t1; t += step) { while (i < arr.length && arr[i][0] <= t) last = arr[i++][1]; out.push(last); } return out; }
// how many milliseconds the Kalshi index trails Coinbase (positive) or leads it (negative), by sliding one 250 ms price-change series against the other
export function lagMs(cb, br, now = Date.now()) {
  const step = 250, t1 = now, t0 = now - 60000; if (cb.length < 20 || br.length < 20) return null;
  const a = holdGrid(cb, t0, t1, step), b = holdGrid(br, t0, t1, step), da = [], db = [];
  for (let i = 1; i < a.length; i++) if (a[i] != null && a[i - 1] != null && b[i] != null && b[i - 1] != null) { da.push(a[i] - a[i - 1]); db.push(b[i] - b[i - 1]); } else { da.push(null); db.push(null); }
  let best = null;
  for (let s = -12; s <= 12; s++) { // b shifted s steps later than a
    let sxy = 0, sxx = 0, syy = 0, n = 0;
    for (let i = 0; i < da.length; i++) { const j = i + s; if (j < 0 || j >= db.length || da[i] == null || db[j] == null) continue; sxy += da[i] * db[j]; sxx += da[i] * da[i]; syy += db[j] * db[j]; n++; }
    if (n < 80 || sxx === 0 || syy === 0) continue;
    const c = sxy / Math.sqrt(sxx * syy); if (!best || c > best.c) best = { c, s };
  }
  return best && best.c > 0.15 ? { ms: best.s * step, corr: best.c } : null;
}
export const _ticks = { cbTicks, brTicks };
const clamp01 = (x) => Math.max(0, Math.min(1, x));
function feedStats(a, secs) {
  const n = a.length, rate = n / secs;
  if (n < 3) return { n, rate, meanGap: null, p95Gap: null, maxGap: null, stalls: null, changes: null, score: n ? Math.round(clamp01(rate / 10) * 40) : 0 };
  const gaps = []; let changes = 0; for (let i = 1; i < n; i++) { gaps.push(a[i][0] - a[i - 1][0]); if (a[i][1] !== a[i - 1][1]) changes++; }
  const sorted = gaps.slice().sort((x, y) => x - y), meanGap = gaps.reduce((x, y) => x + y, 0) / gaps.length, p95Gap = sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))], maxGap = sorted[sorted.length - 1];
  const score = Math.round(40 * clamp01(rate / 10) + 30 * clamp01(1 - (p95Gap - 250) / 1750) + 30 * clamp01(1 - (maxGap - 1000) / 4000)); // speed 40, smoothness 30, no long stalls 30
  return { n, rate, meanGap, p95Gap, maxGap, stalls: gaps.filter((g) => g > 1000).length, changes, score };
}
// Full results for the last `secs` seconds: per-feed health scores, how closely Coinbase tracks the Kalshi index, and who moves first.
export function compareResult(secs = 30, now = Date.now()) {
  secs = Math.max(10, Math.min(85, Number(secs) || 30)); const t0 = now - secs * 1000;
  const cb = cbTicks.filter((x) => x[0] >= t0), br = brTicks.filter((x) => x[0] >= t0), A = feedStats(cb, secs), B = feedStats(br, secs);
  const a = holdGrid(cbTicks, t0, now, 250), b = holdGrid(brTicks, t0, now, 250), diff = [];
  for (let i = 0; i < a.length; i++) if (a[i] != null && b[i] != null && cb.length && br.length) diff.push([t0 + i * 250 - now, a[i] - b[i]]);
  let pair = null;
  if (diff.length >= 20) {
    const ab = diff.map((d) => Math.abs(d[1])).sort((x, y) => x - y), meanAbs = ab.reduce((x, y) => x + y, 0) / ab.length, bias = diff.reduce((x, y) => x + y[1], 0) / diff.length;
    const spot = a[a.length - 1] || b[b.length - 1] || 0, v = btc.vol30 || btc.vol || 0.4, perMin = (spot * v) / Math.sqrt(525600), lag = lagMs(cbTicks, brTicks, now);
    pair = { meanAbs, bias, maxAbs: ab[ab.length - 1], p95Abs: ab[Math.floor(0.95 * (ab.length - 1))], lag, perMin, track: Math.round(100 * clamp01(1 - meanAbs / Math.max(1, perMin))) };
  }
  const f = (x) => "$" + x.toFixed(2);
  let verdict;
  if (!B.n) verdict = "The Kalshi index feed sent nothing during the test, so the two could not be compared. Only Coinbase's own health score is meaningful.";
  else if (!pair) verdict = "Not enough overlapping data yet. Run the test a little longer.";
  else {
    const lead = pair.lag ? (pair.lag.ms > 0 ? `Coinbase moved first, about ${pair.lag.ms} ms ahead of the Kalshi index.` : pair.lag.ms < 0 ? `The Kalshi index moved first, about ${-pair.lag.ms} ms ahead of Coinbase.` : "Both moved together with no measurable delay.") : "The delay could not be measured (the market was too calm).";
    verdict = `${lead} On average they were ${f(pair.meanAbs)} apart (worst ${f(pair.maxAbs)}). ` + (pair.track >= 85 ? "Coinbase is a close stand-in for Kalshi's index right now." : pair.track >= 60 ? "Coinbase is a rough guide; expect a few dollars of difference at the settlement price." : "Coinbase is drifting well away from Kalshi's index; trust the blue (Kalshi) line.");
  }
  const dec = (arr) => { const k = Math.max(1, Math.ceil(arr.length / 240)); return arr.filter((_, i) => i % k === 0 || i === arr.length - 1).map((x) => [x[0] - now, x[1]]); };
  return { secs, cb: A, br: B, pair, verdict, series: { cb: dec(cb), br: dec(br), diff } };
}
export function compareData(now = Date.now()) {
  const dec = (arr) => { const o = arr.filter((x) => now - x[0] <= 60000), k = Math.max(1, Math.ceil(o.length / 160)); return o.filter((_, i) => i % k === 0 || i === o.length - 1).map((x) => [x[0] - now, x[1]]); };
  const lc = cbTicks.length ? cbTicks[cbTicks.length - 1] : null, lb = brTicks.length ? brTicks[brTicks.length - 1] : null;
  return { now, cb: { p: lc && lc[1], age: lc ? now - lc[0] : null, rate: rateOf(cbTicks, now), on: !!lc && now - lc[0] < 5000 },
    br: { p: lb && lb[1], age: lb ? now - lb[0] : null, rate: rateOf(brTicks, now), on: !!lb && now - lb[0] < 5000, err: brti.err },
    diff: lc && lb && now - lc[0] < 5000 && now - lb[0] < 5000 ? lc[1] - lb[1] : null, bias: biasEma, lag: lagMs(cbTicks, brTicks, now), series: { cb: dec(cbTicks), br: dec(brTicks) } };
}
const brtiFresh = () => Date.now() - brti.ts < 3000;
// Railway/phone pastes often mangle a PEM (quotes, literal \n, spaces instead of line breaks, missing header). Rebuild it cleanly.
export function normalizePem(raw) {
  let s = String(raw || "").trim().replace(/^["']|["']$/g, "").replace(/\\n/g, "\n").replace(/\r/g, "");
  const m = s.match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/);
  let label = m ? m[1] : "PRIVATE KEY", body = (m ? m[2] : s).replace(/\s+/g, "");
  if (!m && /^[A-Za-z0-9+/=]+$/.test(body) && Buffer.from(body, "base64").toString("latin1").startsWith("-----BEGIN")) return normalizePem(Buffer.from(body, "base64").toString("utf8")); // whole PEM base64-encoded
  return "-----BEGIN " + label + "-----\n" + (body.match(/.{1,64}/g) || []).join("\n") + "\n-----END " + label + "-----\n";
}
export function loadKey(raw) {
  const pem = normalizePem(raw), m = pem.match(/-----BEGIN ([A-Z0-9 ]+)-----/), body = pem.replace(/-----[A-Z0-9 ]+-----|\s/g, "");
  const tries = [pem]; // as given, then the other common labels for the same bytes
  for (const l of ["PRIVATE KEY", "RSA PRIVATE KEY"]) if (!m || m[1] !== l) tries.push("-----BEGIN " + l + "-----\n" + (body.match(/.{1,64}/g) || []).join("\n") + "\n-----END " + l + "-----\n");
  let err; for (const t of tries) { try { return crypto.createPrivateKey(t); } catch (e) { err = err || e; } }
  throw err;
}
export function signKalshi(pem, text) {
  const key = loadKey(pem), msg = Buffer.from(text, "utf8");
  const sig = key.asymmetricKeyType === "ed25519" ? crypto.sign(null, msg, key)
    : crypto.sign("sha256", msg, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST });
  return sig.toString("base64");
}
// ---- Kalshi account (READ ONLY): balance and open positions, signed with the same key as the price feed. No order code exists in this app. ----
if (process.env.KALSHI_KEY_ID && process.env.KALSHI_PRIVATE_KEY) hist.auth.sign = (u) => { try { const ts = String(Date.now()), pth = new URL(u).pathname; return { "KALSHI-ACCESS-KEY": String(process.env.KALSHI_KEY_ID).trim().replace(/^["']|["']$/g, "").trim(), "KALSHI-ACCESS-SIGNATURE": signKalshi(process.env.KALSHI_PRIVATE_KEY, ts + "GET" + pth), "KALSHI-ACCESS-TIMESTAMP": ts }; } catch { return {}; } }; // history downloads use the signed per-account limit
export async function kalshiGet(pathAndQuery, { id = process.env.KALSHI_KEY_ID, pem = process.env.KALSHI_PRIVATE_KEY, fetchFn = fetch, base = BASE } = {}) {
  id = String(id || "").trim().replace(/^["']|["']$/g, "").trim(); // Railway pastes often add quotes or a trailing line break
  if (!id || !pem) throw new Error("no Kalshi key set");
  const url = new URL(base + pathAndQuery), ts = String(Date.now());
  const r = await fetchFn(url.toString(), { headers: { ...HEADERS, "KALSHI-ACCESS-KEY": id, "KALSHI-ACCESS-SIGNATURE": signKalshi(pem, ts + "GET" + url.pathname), "KALSHI-ACCESS-TIMESTAMP": ts }, signal: AbortSignal.timeout(10000) });
  const text = await r.text();
  if (r.status === 429) hist.yieldToLive(120000); // live trading comes first: downloads pause when Kalshi pushes back on the account
  if (!r.ok) throw new Error("Kalshi said HTTP " + r.status + (r.status === 401 || r.status === 403 ? " (the key may not be allowed to read the account)" : "") + " " + text.slice(0, 100));
  return JSON.parse(text);
}
const dol = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
export function parseAccount(bal, pos) {
  const balance = bal && Number.isFinite(Number(bal.balance)) ? Number(bal.balance) / 100 : dol(bal && bal.balance_dollars);
  const pv = bal && Number.isFinite(Number(bal.portfolio_value)) ? Number(bal.portfolio_value) / 100 : null;
  const positions = ((pos && pos.market_positions) || []).map((p) => { const n = dol(p.position_fp ?? p.position); return { ticker: p.ticker, side: n > 0 ? "yes" : "no", contracts: Math.abs(n || 0), cost: dol(p.market_exposure_dollars) ?? (p.market_exposure != null ? Number(p.market_exposure) / 100 : null), pnl: dol(p.realized_pnl_dollars) }; }).filter((p) => p.contracts > 0);
  return { balance, portfolioValue: pv, positions };
}
export const account = { on: false, err: "no Kalshi key set", at: 0, balance: null, portfolioValue: null, positions: [] };
export async function refreshAccount(opts) {
  try {
    const bal = await kalshiGet("/portfolio/balance", opts), pos = await kalshiGet("/portfolio/positions?limit=100&count_filter=position", opts).catch(() => ({ market_positions: [] }));
    Object.assign(account, parseAccount(bal, pos), { on: true, err: null, at: Date.now() });
  } catch (e) { Object.assign(account, { on: false, err: String(e.message || e).slice(0, 200) }); }
  return account;
}
async function accountLoop() { for (;;) { await refreshAccount(); await new Promise((r) => setTimeout(r, account.on ? 20000 : 60000)); } }
// Live Kalshi quotes (ticker channel) for the current 15-minute markets. They overlay the once-a-second REST poll whenever they are newer.
const qt = {}; // ticker -> { ya, na, ts } in cents
let qWs = null, qSid = null, qSubbed = false; const qWanted = new Set();
export function parseTicker(raw) {
  try {
    const d = JSON.parse(raw);
    if (d.type === "subscribed" && d.msg && d.msg.channel === "ticker") return { sid: d.msg.sid };
    if (d.type !== "ticker" || !d.msg || !d.msg.market_ticker) return null;
    const m = d.msg, ya = Math.round(parseFloat(m.yes_ask_dollars) * 100), yb = Math.round(parseFloat(m.yes_bid_dollars) * 100);
    if (!(ya > 0 && ya < 100 && yb > 0 && yb < 100)) return { ticker: m.market_ticker, skip: true };
    return { ticker: m.market_ticker, ya, na: 100 - yb };
  } catch { return null; }
}
export function qNote(t) { if (t && t.ticker && !t.skip) { qt[t.ticker] = { ya: t.ya, na: t.na, ts: Date.now() }; return true; } return false; }
function qWatch(ticker) {
  if (!ticker || qWanted.has(ticker)) return; qWanted.add(ticker);
  while (qWanted.size > 8) qWanted.delete(qWanted.values().next().value); // only the markets that are current now or were a moment ago
  if (!qWs || qWs.readyState !== 1) return;
  try { qWs.send(JSON.stringify(qSid ? { id: Date.now() % 1e9, cmd: "update_subscription", params: { sids: [qSid], market_tickers: [ticker], action: "add_markets" } } : { id: 2, cmd: "subscribe", params: { channels: ["ticker"], market_tickers: [...qWanted] } })); } catch {}
}
// A quote from the stream wins over the REST poll only if it arrived after that poll.
const qOver = (ticker, yes, no, restTs) => { const q = qt[ticker]; return q && q.ts > restTs && Date.now() - q.ts < 15000 ? { yes: q.ya, no: q.na } : { yes, no }; };
export function parseBrti(raw) {
  try { const d = JSON.parse(raw); if (d.type === "cfbenchmarks_value_5hz" && d.msg && d.msg.index_id === "BRTI") { const v = Number(d.msg.value_usd); if (v > 0) return v; } if (d.type === "error") return { error: JSON.stringify(d.msg || d).slice(0, 200) }; } catch {}
  return null;
}
export function _startBrti() { return startBrti(); }
function startBrti() {
  const id = process.env.KALSHI_KEY_ID, pemRaw = process.env.KALSHI_PRIVATE_KEY;
  if (!id || !pemRaw) { brti.err = "no Kalshi key set"; return; }
  const pem = pemRaw, url = process.env.KALSHI_WS_URL || "wss://external-api-ws.kalshi.com/trade-api/ws/v2";
  let ws;
  try {
    const ts = String(Date.now()), path = new URL(url).pathname;
    ws = new WS(url, { headers: { "KALSHI-ACCESS-KEY": id, "KALSHI-ACCESS-SIGNATURE": signKalshi(pem, ts + "GET" + path), "KALSHI-ACCESS-TIMESTAMP": ts } });
  } catch (e) { brti.err = "key problem: " + String(e.message).slice(0, 120) + " (the value of KALSHI_PRIVATE_KEY is not a readable private key; length " + String(pemRaw).length + ")"; return; }
  ws.on("open", () => { brti.on = true; brti.err = null; qWs = ws; qSid = null; ws.send(JSON.stringify({ id: 1, cmd: "subscribe", params: { channels: ["cfbenchmarks_value_5hz"], index_ids: ["BRTI"] } })); if (qWanted.size) ws.send(JSON.stringify({ id: 2, cmd: "subscribe", params: { channels: ["ticker"], market_tickers: [...qWanted] } })); });
  ws.on("message", (raw) => {
    { const tk = parseTicker(String(raw)); if (tk) { if (tk.sid) qSid = tk.sid; else if (qNote(tk)) kickBots(); return; } }
    const v = parseBrti(String(raw));
    if (typeof v === "number") { brti.ts = Date.now(); brti.msgs++; kickBots(); pushTick(brTicks, v); hist.noteBrti(v); biasNow(); btc = { ...btc, spot: v, ts: brti.ts, src: "Kalshi index (BRTI)" }; }
    else if (v && v.error) brti.err = v.error;
  });
  const again = () => { brti.on = false; setTimeout(startBrti, brti.err && /401|403|key/i.test(brti.err) ? 60000 : 3000); };
  ws.on("close", again); ws.on("error", (e) => { brti.err = String(e.message || e).slice(0, 160); try { ws.close(); } catch {} });
}

// Real-time Coinbase ticker over WebSocket (many updates per second). The REST poll below is only a fallback.
let feedAlive = false;
let feedLast = 0, feedErr = null;
export function _startFeed() { return startFeed(); }
function startFeed() {
  let ws;
  try { ws = new WS(process.env.COINBASE_WS_URL || "wss://ws-feed.exchange.coinbase.com"); } catch (e) { feedErr = String(e.message || e).slice(0, 120); return setTimeout(startFeed, 5000); }
  ws.on("open", () => { feedErr = null; feedLast = Date.now(); ws.send(JSON.stringify({ type: "subscribe", product_ids: ["BTC-USD", ...Object.values(feedsC).filter((f) => !f.pyth).map((f) => f.product)], channels: ["ticker"] })); });
  ws.on("message", (raw) => {
    feedLast = Date.now();
    try { const d = JSON.parse(String(raw)); const p = Number(d.price); if (d.type === "ticker" && p > 0 && d.product_id && d.product_id !== "BTC-USD") { const f = feedsC[d.product_id.split("-")[0]]; if (f) { f.spot = p; f.ts = Date.now(); kickBots(); } } else if (d.type === "ticker" && p > 0) { feedAlive = true; pushTick(cbTicks, p); biasNow(); kickBots(); if (!brtiFresh()) btc = { ...btc, spot: p, ts: Date.now(), src: "Coinbase" }; } } catch {}
  });
  const wd = setInterval(() => { if (Date.now() - feedLast > 10000) { try { ws.terminate(); } catch {} } }, 3000); // silent connection: reconnect
  let done = false;
  const again = () => { if (done) return; done = true; clearInterval(wd); feedAlive = false; setTimeout(startFeed, 2000); };
  ws.on("close", again); ws.on("error", (e) => { feedErr = String(e.message || e).slice(0, 120); try { ws.terminate(); } catch {} again(); });
}
async function btcLoop() {
  let lastVol = 0;
  for (;;) {
    if (Date.now() - btc.ts > 4000) { try { const s = Number((await getJson("https://api.coinbase.com/v2/prices/BTC-USD/spot")).data.amount); if (s > 0) btc = { ...btc, spot: s, ts: Date.now(), src: "Coinbase" }; } catch {} }
    if (Date.now() - lastVol > 120000) {
      try {
        const c = (await getJson("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60")).map((x) => x[4]).reverse();
        const rets = []; for (let i = 1; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
        const mean = rets.reduce((a, b) => a + b, 0) / rets.length, sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1)), ann = sd * Math.sqrt(60 * 24 * 365);
        const r30 = rets.slice(-30), m30 = r30.reduce((a, b) => a + b, 0) / r30.length, v30 = Math.sqrt(r30.reduce((a, b) => a + (b - m30) ** 2, 0) / (r30.length - 1)) * Math.sqrt(60 * 24 * 365); // same 30-minute window the history uses
        if (ann > 0.05 && ann < 5) { btc = { ...btc, vol: ann, vol30: v30 > 0.05 && v30 < 5 ? v30 : ann, volSource: "Coinbase, last " + rets.length + " minutes" }; lastVol = Date.now(); }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

export const _setBtc = (o) => { btc = { ...btc, ...o }; }; // test hook
// ---- Paper bot (no real money): decisions use live prices, fills are simulated ----
// "custom" is the bot you tune yourself; then one bot per ready-made preset; then one per bot you saved from the Custom Bot page.
const SAVED_FILE = path.join(process.env.DATA_DIR || "./data", "saved.json");
export let saved = (() => { try { const j = JSON.parse(fs.readFileSync(SAVED_FILE, "utf8")); return Array.isArray(j) ? j : []; } catch { return []; } })();
const saveSaved = () => { try { fs.mkdirSync(path.dirname(SAVED_FILE), { recursive: true }); fs.writeFileSync(SAVED_FILE, JSON.stringify(saved)); } catch {} };
export const botIds = () => ["custom", ...Object.keys(botmod.PRESETS), ...saved.map((s) => s.id), ...Object.keys(bots).filter((k) => k.startsWith("c_") || k.startsWith("pp_"))];
export const bots = {};
const lives = new Map(); // userId -> that user's real-money controller (live.js)
export function fanOut(botId, e) { const cm = COMM_SIDE.has(assetFor(botId)); for (const [k, c] of lives) { const isC = String(k).endsWith("~comm"); if (isC !== cm) continue; /* the admin's commodity bots only trade through the commodities engine, and crypto bots through the crypto one */ if (c.state.armed && (c.state.botIds || [c.state.botId]).includes(botId)) c.onEntry(botId, e).catch(() => {}); } }
// Every closed preset trade is also appended to a file that is never trimmed, so Reports can cover any length of time (the live state keeps only the latest 500).
const REPORT_DIR = () => path.join(process.env.DATA_DIR || "./data", "reports");
const tkey = (x) => [x.ticker, x.part, x.side, x.contracts, x.entry, Math.round((x.pnl || 0) * 100)].join("|"); // no time: the same bet settled twice (after a restart) counts once
const archiveTrade = (id, tr) => { try { fs.mkdirSync(REPORT_DIR(), { recursive: true }); fs.appendFileSync(path.join(REPORT_DIR(), id + ".ndjson"), JSON.stringify(tr) + "\n"); } catch {} };
const fakeFill = (x) => Math.round(x.entry) === 50; // paper fills at exactly 50¢ came from the feed's no-quote stand-in, not a real price: they never count toward a bot's record
const rtMemo = new Map(); // bot id -> { sig, out }: the parsed trade list is reused until the archive file or the bot's own trades change (reading and parsing it on every page load made the live page slow)
function readTrades(id) {
  let sig = "none"; try { const st = fs.statSync(path.join(REPORT_DIR(), id + ".ndjson")); sig = st.size + ":" + st.mtimeMs; } catch {}
  sig += "|" + (((bots[id] && bots[id].state.trades) || []).length);
  const m = rtMemo.get(id); if (m && m.sig === sig) return m.out;
  const out = readTradesRaw(id); rtMemo.set(id, { sig, out }); return out;
}
function readTradesRaw(id) {
  const seen = new Set(), out = [];
  const add = (x) => { if (!x || !Number.isFinite(x.t)) return; const k = tkey(x); if (seen.has(k)) return; seen.add(k); out.push(x); };
  try { for (const line of fs.readFileSync(path.join(REPORT_DIR(), id + ".ndjson"), "utf8").split("\n")) { if (line) { try { add(JSON.parse(line)); } catch {} } } } catch {}
  for (const x of (bots[id] && bots[id].state.trades) || []) add(x); // trades from before the archive existed
  return out.sort((a, b) => a.t - b.t);
}
process.on("SIGTERM", () => { for (const id of Object.keys(bots)) { try { botmod.flushState(bots[id].state, id); } catch {} } try { if (typeof lbSave === "function" && lbots) lbSave(); } catch {} process.exit(0); }); // a deploy restarts the app: save every bot first so settled bets are never settled twice
const NEWS_FILE = () => path.join(process.env.DATA_DIR || "./data", "newsblock.json");
let newsGlobal = (() => { try { const j = JSON.parse(fs.readFileSync(NEWS_FILE(), "utf8")); return { on: !!j.on, scope: j.scope === "all" ? "all" : "us" }; } catch { return { on: false, scope: "us" }; } })();
const ppMeta = {}; // private paper copies of the preset bots: id -> preset key
const learnMemo = new Map(); // coin -> { n, v }: the Learner model trained on that coin's saved history, rebuilt when new markets arrive
const learnOf = (coin) => { try { const S = samplesWith(coin), e = learnMemo.get(coin); if (e && e.n === S.length) return e.v; const all = usable(S).sort((a, b) => a.close - b.close), L = learner.walk(all); learner.advance(L, Infinity); const v = { M: L.M, markets: L.markets }; learnMemo.set(coin, { n: S.length, v }); return v; } catch { return null; } };
const mkBot = (id, state, uid) => (bots[id] = botmod.createBot({ learnOf, adminOk: () => !uid || users.isOwner(uid), canTrade: () => (botmod.PRESETS[ppMeta[id] || id] ? null : cal.newsReason(uid && !users.isOwner(uid) ? users.getNewsBlock(uid) : newsGlobal)), recFor: (n) => strat.recommend(hist.getSamples(), { minutes: n, cat: hist.CATEGORY }), state, onTrade: (tr) => archiveTrade(id, tr), onChange: () => botmod.saveState(bots[id].state, id), onEntry: (e) => { fanOut(id, e); } }));
for (const id of ["custom", ...Object.keys(botmod.PRESETS)]) mkBot(id, botmod.loadState(id));
for (const id of Object.keys(botmod.PRESETS)) { // one-time: save the trades the bot already holds into the never-trimmed archive
  try { const have = new Set(); try { for (const l of fs.readFileSync(path.join(REPORT_DIR(), id + ".ndjson"), "utf8").split("\n")) if (l) have.add(tkey(JSON.parse(l))); } catch {} for (const x of [...bots[id].state.trades].reverse()) if (!have.has(tkey(x))) archiveTrade(id, x); } catch {}
}
const mkSaved = (m) => {
  const st = botmod.loadState(m.id); st.mode = "preset"; st.preset = null; st.cfg = botmod.cleanCfg(m.tester, {}); const b = mkBot(m.id, st, m.uid);
  const c = (m.tester && m.tester.coin) || "BTC"; // gold, silver and the commodity coins are admin-only now: a standard user's older bot on one of them is switched off and cannot be switched back on
  if (m.blocked && COMM_SIDE.has(c)) { m.name = String(m.name || "My bot").replace(/ \([A-Z]+ not available\)$/, ""); delete m.blocked; try { saveSaved(); } catch {} } // commodities are open to everyone now: bots that were switched off for it are released
  return b;
}; // a saved bot always runs exactly what was saved
for (const m of saved) mkSaved(m);
// Everyone has their own private Custom paper bot and saved bots. The owner keeps the original "custom" bot and the saved bots made before accounts owned them (no uid).
// Preset bots are shared signal engines (they also drive everyone's live bot), and only the owner sees them. Every other person gets a private paper copy of each preset: it starts empty and only collects data once they switch it on.
const ppSafe = (uid) => String(uid).replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
const ppId = (uid, key) => "pp_" + ppSafe(uid) + "_" + key;
const ensurePreset = (uid, key) => { if (!botmod.PRESETS[key]) return null; if (users.isOwner(uid)) return key; const id = ppId(uid, key); if (!bots[id]) { ppMeta[id] = key; mkBot(id, botmod.loadState(id, key), uid); } return id; };
const ppIdsFor = (uid) => Object.keys(bots).filter((k) => k.startsWith("pp_" + ppSafe(uid) + "_"));
const anonBots = {}; const anonBot = (key) => anonBots[key] || (anonBots[key] = botmod.createBot({ recFor: () => null, state: botmod.newState(100, key), canTrade: () => null }));
try { for (const f of fs.readdirSync(process.env.DATA_DIR || "./data")) { const m = /^bot-(pp_[a-zA-Z0-9]+_([a-zA-Z0-9]+))\.json$/.exec(f); if (m && botmod.PRESETS[m[2]] && !bots[m[1]]) { ppMeta[m[1]] = m[2]; mkBot(m[1], botmod.loadState(m[1], m[2]), null); } } } catch {} // bring back everyone's private preset copies after a restart
const savedOwned = (m, uid) => !!uid && (m.uid ? m.uid === uid : users.isOwner(uid));
const customIid = (uid) => (users.isOwner(uid) ? "custom" : "c_" + String(uid).replace(/[^a-zA-Z0-9]/g, "").slice(0, 32));
const ensureCustom = (uid) => { const id = customIid(uid); if (!bots[id]) mkBot(id, botmod.loadState(id), uid); return id; };
for (const uid of users.allUserIds()) { const id = customIid(uid); if (id !== "custom" && fs.existsSync(path.join(process.env.DATA_DIR || "./data", "bot-" + id + ".json"))) ensureCustom(uid); } // bring back running custom bots after a restart
export const bot = bots.custom;
const botResults = {}, botAsked = {};
export function currentBtcMarket(now = Date.now(), markets = live.markets) {
  const m = markets.filter((x) => /^KXBTC15M/.test(x.ticker) && x.close && Date.parse(x.close) > now).sort((a, b) => Date.parse(a.close) - Date.parse(b.close))[0];
  if (m) qWatch(m.ticker);
  const q = m ? qOver(m.ticker, m.yes, m.no, live.ts) : null;
  return m ? { ticker: m.ticker, close: Date.parse(m.close), yesAsk: q.yes, noAsk: q.no, target: m.floor, spot: adjBtc(btc).spot, vol: btc.vol30 || btc.vol } : null;
}
// Other coins (ETH, SOL): each has its own spot price, 30-minute volatility and current 15-minute market, for the paper bots that trade them
const feedsC = Object.fromEntries([["ETH", "ETH-USD", 0.6], ["SOL", "SOL-USD", 0.8], ["XRP", "XRP-USD", 0.9], ["DOGE", "DOGE-USD", 1.0], ["BNB", "BNB-USD", 0.5], ["NEAR", "NEAR-USD", 1.1], ["GOLD", "Metal.XAU/USD", 0.15], ["SILVER", "Metal.XAG/USD", 0.35], ["WTI", "Commodities.Index.PYTHOIL/USD", 0.25], ["BRENT", "Commodities.Index.BRENT/USD", 0.25], ["NATGAS", "Commodities.Index.NATGAS/USD", 0.5], ["COPPER", "Commodities.Index.COPPER/USD", 0.2], ["PLATINUM", "Metal.XPT/USD", 0.3], ["PALLADIUM", "Metal.XPD/USD", 0.45]].map(([a, p, vol]) => [a, { series: "KX" + a + "15M", pyth: /^(Metal|Commodities)\./.test(p), product: p, spot: null, vol, ts: 0, mk: null, mkTs: 0 }]));
const traceC = Object.fromEntries(ALT.map((a) => [a, []]));
// Gold and silver prices come from Pyth (the source Kalshi settles on): live price from Hermes, recent minutes from Benchmarks.
const pythIds = {};
// Pyth now needs a paid API key. With PYTH_API_KEY set the exact Pyth feed is used; without it gold uses the free PAXG-USD stand-in on Coinbase, scaled by the ratio learned from Kalshi's settled markets (hist.proxyInfo).
async function pythFetch(url) { const r = await fetch(url, { headers: { ...HEADERS, Authorization: "Bearer " + process.env.PYTH_API_KEY }, signal: AbortSignal.timeout(10000) }); if (!r.ok) throw new Error("Pyth HTTP " + r.status); return r.json(); }
async function pythSpot(f) {
  if (process.env.PYTH_API_KEY) {
    try {
      if (!pythIds[f.product]) { const base = f.product.split("/")[0].split(".").pop(); const j = await pythFetch("https://pyth.dourolabs.app/hermes/v2/price_feeds?query=" + encodeURIComponent(base)); const m = (Array.isArray(j) ? j : []).find((x) => x.attributes && x.attributes.symbol === f.product); if (m) pythIds[f.product] = m.id; }
      const id = pythIds[f.product];
      if (id) { const j = await pythFetch("https://pyth.dourolabs.app/hermes/v2/updates/price/latest?parsed=true&ids[]=" + id), p = j && j.parsed && j.parsed[0] && j.parsed[0].price; if (p) return Number(p.price) * Math.pow(10, Number(p.expo)); }
    } catch {}
  }
  const st = hist.PROXY[f.product]; if (!st || st.startsWith("kraken:")) return 0; // silver's stand-in is only used for history downloads
  const j = await getJson("https://api.exchange.coinbase.com/products/" + st + "/ticker"), v = Number(j.price);
  return v > 0 ? v * (hist.proxyInfo.ratio || 1) : 0;
}
async function pythCloses(symbol) {
  const st = hist.PROXY[symbol]; if (!st || st.startsWith("kraken:")) return [];
  const rows = await getJson("https://api.exchange.coinbase.com/products/" + st + "/candles?granularity=60");
  return (Array.isArray(rows) ? rows : []).map((x) => x[4]).filter((x) => x > 0).reverse();
}
async function coinLoop(a) {
  const f = feedsC[a]; let lastVol = 0, lastMk = 0;
  for (;;) {
    try { let s = 0; if (Date.now() - f.ts > 3000) { if (f.pyth) s = await pythSpot(f); else { try { s = Number((await getJson("https://api.exchange.coinbase.com/products/" + f.product + "/ticker")).price); } catch {} if (!(s > 0)) s = Number((await getJson("https://api.coinbase.com/v2/prices/" + f.product + "/spot")).data.amount); } if (s > 0) { f.spot = s; f.ts = Date.now(); } } if (f.spot > 0 && Date.now() - f.ts < 15000) { const tr = traceC[a], now0 = Date.now(); if (!tr.length || now0 - tr[tr.length - 1].t >= 900) tr.push({ t: now0, spot: f.spot, yes: f.mk ? f.mk.yesAsk : null }); if (tr.length > 4000) tr.splice(0, tr.length - 4000); } } catch {} // spot normally arrives over the WebSocket; REST is only the fallback
    if (Date.now() - lastVol > 60000) {
      try {
        const c = f.pyth ? await pythCloses(f.product) : (await getJson("https://api.exchange.coinbase.com/products/" + f.product + "/candles?granularity=60")).map((x) => x[4]).reverse();
        const r = []; for (let i = 1; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]));
        const r30 = r.slice(-30), m = r30.reduce((p, x) => p + x, 0) / r30.length, vv = Math.sqrt(r30.reduce((p, x) => p + (x - m) ** 2, 0) / (r30.length - 1)) * Math.sqrt(60 * 24 * 365);
        if (vv > 0.05 && vv < 5) { f.vol = vv; lastVol = Date.now(); }
      } catch {}
    }
    if (Date.now() - lastMk > 900) {
      try {
        const j = await getJson(BASE + "/markets?series_ticker=" + f.series + "&status=open&limit=5");
        const m = (j.markets || []).filter((x) => x.close_time && Date.parse(x.close_time) > Date.now()).sort((x, y) => Date.parse(x.close_time) - Date.parse(y.close_time))[0];
        const ya = m ? Math.round(parseFloat(m.yes_ask_dollars) * 100) : NaN, na = m ? Math.round(parseFloat(m.no_ask_dollars) * 100) : NaN;
        f.mk = m && ya > 0 && ya < 100 && na > 0 && na < 100 ? { ticker: m.ticker, close: Date.parse(m.close_time), yesAsk: ya, noAsk: na, target: Number(m.floor_strike) } : null; f.mkTs = Date.now(); lastMk = Date.now();
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
export function currentCoinMarket(a, now = Date.now()) {
  const f = feedsC[a]; if (!f) return null;
  const m = f.mk;
  if (m) qWatch(m.ticker);
  const q = m ? qOver(m.ticker, m.yesAsk, m.noAsk, f.mkTs) : null;
  return m && now - f.mkTs < 15000 && now - f.ts < 15000 && f.spot && m.close > now ? { ...m, yesAsk: q.yes, noAsk: q.no, spot: f.spot, vol: f.vol } : null;
}
const assetFor = (id0) => { const id = ppMeta[id0] || id0; return botmod.assetOf(id) !== "BTC" ? botmod.assetOf(id) : ((saved.find((s) => s.id === id) || {}).tester || {}).coin || "BTC"; };
const assetForOld = (id) => botmod.assetOf(id) !== "BTC" ? botmod.assetOf(id) : ((saved.find((s) => s.id === id) || {}).tester || {}).coin || "BTC";
// Reset every paper bot (preset, custom, saved, per-user copies): balance, bets and profit start over, settings and on/off state are kept. The old per-trade reports are moved aside, not deleted.
function resetAllPaper() {
  const ids = Object.keys(bots); let n = 0;
  for (const id of ids) { const b = bots[id]; if (!b || !b.reset) continue; const was = !!b.state.enabled; b.reset(b.state.startBalance || 100); if (was) b.setEnabled(true); try { botmod.flushState(b.state, id); } catch {} n++; }
  try { const d = REPORT_DIR(); if (fs.existsSync(d)) fs.renameSync(d, d + "-before-reset-" + new Date().toISOString().slice(0, 10) + "-" + Date.now()); } catch (e) { console.error("report archive:", e.message || e); }
  return n;
}
// Cash-out study (admin): the same bots tested holding to settlement vs selling once the price reaches 95-99 cents, with fees and slippage counted.
function cashoutStudy() {
  const out = [];
  for (const [key, pr] of Object.entries(botmod.PRESETS)) {
    const coin = pr.asset && hist.coinOk(pr.asset) ? pr.asset : "BTC", base = { ...pr.cfg, coin, days: 365, amount: 1000 }, rows = [];
    for (const ex of [0, 95, 97, 98, 99]) {
      try { const r = backtest(samplesWith(coin), { ...base, tpAbs: ex || 0 }); rows.push({ sell: ex || "hold", trades: r.trades, win: Math.round(r.winRate * 1000) / 10, ret: Math.round(r.ret * 1000) / 10, drop: Math.round((r.maxDrawdown || 0) * 1000) / 10 }); } catch (e) { rows.push({ sell: ex || "hold", err: String(e.message || e) }); }
    }
    out.push({ bot: key, rows });
  }
  return out;
}
app.get("/api/admin/cashout", users.requireOwner, (_req, res) => res.json(cashoutStudy()));
{ const flag = path.join(process.env.DATA_DIR || "./data", "cashout-study-v1.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; const o = cashoutStudy(); for (const b of o) console.log("CASHOUT-STUDY " + JSON.stringify(b)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("CASHOUT-STUDY failed " + e.message); } }, 240000); if (t.unref) t.unref(); }
function cashoutStudy2() {
  const out = [];
  for (const [key, pr] of Object.entries(botmod.PRESETS)) {
    const coin = pr.asset && hist.coinOk(pr.asset) ? pr.asset : "BTC", base = { ...pr.cfg, coin, days: 365, amount: 1000 }, rows = [];
    for (const [name, o] of [["hold", {}], ["sell99", { tpAbs: 99 }], ["sell99 no slip", { tpAbs: 99, _slip: 0 }], ["hold no slip", { _slip: 0 }]]) {
      try { const r = backtest(samplesWith(coin), { ...base, ...o }); rows.push({ run: name, trades: r.trades, win: Math.round(r.winRate * 1000) / 10, ret: Math.round(r.ret * 1000) / 10, drop: Math.round((r.maxDrawdown || 0) * 1000) / 10 }); } catch (e) { rows.push({ run: name, err: String(e.message || e) }); }
    }
    out.push({ bot: key, rows });
  }
  return out;
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "cashout-study-v2.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; for (const b of cashoutStudy2()) console.log("CASHOUT-STUDY2 " + JSON.stringify(b)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("CASHOUT-STUDY2 failed " + e.message); } }, 240000); if (t.unref) t.unref(); }
function cashoutStudy3() {
  const seen = new Set(), list = [];
  const add = (name, cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || (cfg.combo && cfg.combo.on)) return; const c = hist.coinOk(coin) ? coin : "BTC", key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.sizeMode, cfg.fixed, cfg.pct, cfg.maxBet, cfg.stack, cfg.sl, cfg.tp]); if (seen.has(key) || list.length >= 250) return; seen.add(key); list.push({ name, cfg, coin: c }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add("preset " + pr.label, pr.cfg, pr.asset || "BTC");
  for (const m of saved) add("saved " + m.name, m.tester, (m.tester || {}).coin);
  for (const [id, b] of Object.entries(bots)) if (!botmod.PRESETS[id] && !ppMeta[id] && !saved.some((m) => m.id === id)) add("custom " + id.slice(0, 8), b.state.cfg, assetFor(id));
  const out = []; let better = 0, worse = 0;
  for (const x of list) {
    try {
      const base = { ...x.cfg, coin: x.coin, days: 365, amount: 1000, tpAbs: 0, flip: 0 }, smp = samplesWith(x.coin);
      const h = backtest(smp, base), s9 = backtest(smp, { ...base, tpAbs: 99, _xslip: 0 });
      if (!h.trades) continue;
      const f = (r) => ({ n: r.trades, win: Math.round(r.winRate * 1000) / 10, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10 });
      const a = f(h), b = f(s9); if (b.ret > a.ret) better++; else worse++;
      out.push({ bot: x.name, coin: x.coin, hold: a, sell99: b });
    } catch (e) { out.push({ bot: x.name, err: String(e.message || e).slice(0, 80) }); }
  }
  return { out, better, worse };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "cashout-study-v3.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; const r = cashoutStudy3(); for (const b of r.out) console.log("CASHOUT-STUDY3 " + JSON.stringify(b)); console.log("CASHOUT-STUDY3-SUMMARY " + JSON.stringify({ bots: r.out.length, sell99Better: r.better, holdBetterOrEqual: r.worse })); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("CASHOUT-STUDY3 failed " + e.message); } }, 240000); if (t.unref) t.unref(); }

function stopStudy4() {
  const seen = new Set(), list = [];
  const add = (name, cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || (cfg.combo && cfg.combo.on)) return; const c = hist.coinOk(coin) ? coin : "BTC", key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.sizeMode, cfg.fixed, cfg.pct, cfg.maxBet, cfg.stack, cfg.sl, cfg.tp]); if (seen.has(key) || list.length >= 250) return; seen.add(key); list.push({ name, cfg, coin: c }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add("preset " + pr.label, pr.cfg, pr.asset || "BTC");
  for (const m of saved) add("saved " + m.name, m.tester, (m.tester || {}).coin);
  for (const [id, b] of Object.entries(bots)) if (!botmod.PRESETS[id] && !ppMeta[id] && !saved.some((m) => m.id === id)) add("custom " + id.slice(0, 8), b.state.cfg, assetFor(id));
  const V = [["P10", { profitUsd: 10 }], ["P25", { profitUsd: 25 }], ["P50", { profitUsd: 50 }], ["P100", { profitUsd: 100 }], ["L10", { lossUsd: 10 }], ["L25", { lossUsd: 25 }], ["L50", { lossUsd: 50 }], ["L100", { lossUsd: 100 }], ["P50L25", { profitUsd: 50, lossUsd: 25 }], ["P25L25", { profitUsd: 25, lossUsd: 25 }], ["P100L50", { profitUsd: 100, lossUsd: 50 }]];
  const out = [], agg = Object.fromEntries(V.map(([k]) => [k, { n: 0, better: 0, dRet: 0, dDd: 0, ddBetter: 0 }]));
  const f = (r) => ({ n: r.trades, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10, win: Math.round(r.winRate * 1000) / 10 });
  for (const x of list) {
    try {
      const base = { ...x.cfg, coin: x.coin, days: 365, amount: 1000, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }, smp = samplesWith(x.coin), h = backtest(smp, base); if (!h.trades) continue;
      const a = f(h), row = { bot: x.name, coin: x.coin, base: a, v: {} };
      for (const [k, o] of V) { const r = f(backtest(smp, { ...base, ...o })); row.v[k] = { n: r.n, ret: r.ret, dd: r.dd }; const g = agg[k]; g.n++; g.dRet += r.ret - a.ret; g.dDd += r.dd - a.dd; if (r.ret > a.ret) g.better++; if (r.dd < a.dd) g.ddBetter++; }
      out.push(row);
    } catch (e) { out.push({ bot: x.name, err: String(e.message || e).slice(0, 80) }); }
  }
  const sum = Object.fromEntries(Object.entries(agg).map(([k, g]) => [k, { bots: g.n, retBetter: g.better, avgRetChangePts: g.n ? Math.round((g.dRet / g.n) * 10) / 10 : 0, ddBetter: g.ddBetter, avgDrawdownChangePts: g.n ? Math.round((g.dDd / g.n) * 10) / 10 : 0 }]));
  return { out, sum };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "stop-study-v4.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; const r = stopStudy4(); for (const b of r.out) console.log("STOP-STUDY4 " + JSON.stringify(b)); console.log("STOP-STUDY4-SUMMARY " + JSON.stringify(r.sum)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("STOP-STUDY4 failed " + e.message); } }, 200000); if (t.unref) t.unref(); }

function flipStudy5() {
  const seen = new Set(), list = [];
  const add = (name, cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || (cfg.combo && cfg.combo.on)) return; const c = hist.coinOk(coin) ? coin : "BTC", key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.sizeMode, cfg.fixed, cfg.pct, cfg.maxBet, cfg.stack, cfg.sl, cfg.tp]); if (seen.has(key) || list.length >= 250) return; seen.add(key); list.push({ name, cfg, coin: c }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add("preset " + pr.label, pr.cfg, pr.asset || "BTC");
  for (const m of saved) add("saved " + m.name, m.tester, (m.tester || {}).coin);
  for (const [id, b] of Object.entries(bots)) if (!botmod.PRESETS[id] && !ppMeta[id] && !saved.some((m) => m.id === id)) add("custom " + id.slice(0, 8), b.state.cfg, assetFor(id));
  const V = [["F25", { flip: 0.25 }], ["F50", { flip: 0.5 }], ["F100", { flip: 1 }], ["F300", { flip: 3 }]];
  const out = [], agg = Object.fromEntries(V.map(([k]) => [k, { n: 0, better: 0, worse: 0, dRet: 0, dDd: 0 }]));
  const f = (r) => ({ n: r.trades, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10, win: Math.round(r.winRate * 1000) / 10 });
  for (const x of list) {
    try {
      const base = { ...x.cfg, coin: x.coin, days: 365, amount: 1000, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }, smp = samplesWith(x.coin), h = backtest(smp, base); if (!h.trades) continue;
      const a = f(h), row = { bot: x.name, coin: x.coin, base: a, v: {} };
      for (const [k, o] of V) { const r = f(backtest(smp, { ...base, ...o })); row.v[k] = { win: r.win, ret: r.ret, dd: r.dd }; const g = agg[k]; g.n++; g.dRet += r.ret - a.ret; g.dDd += r.dd - a.dd; if (r.ret > a.ret + 0.05) g.better++; else if (r.ret < a.ret - 0.05) g.worse++; }
      out.push(row);
    } catch (e) { out.push({ bot: x.name, err: String(e.message || e).slice(0, 80) }); }
  }
  const sum = Object.fromEntries(Object.entries(agg).map(([k, g]) => [k, { bots: g.n, better: g.better, worse: g.worse, same: g.n - g.better - g.worse, avgRetChangePts: g.n ? Math.round((g.dRet / g.n) * 10) / 10 : 0, avgDrawdownChangePts: g.n ? Math.round((g.dDd / g.n) * 10) / 10 : 0 }]));
  return { out, sum };
}
// One-time study: would a stop-loss (sell once the bet has lost N cents) help each bot? Results are logged as STOP-STUDY lines. Runs a bot at a time so the live feed is not stalled.
async function stopStudy() {
  const seen = new Set(), list = [];
  const add = (name, cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || (cfg.combo && cfg.combo.on)) return; const c = hist.coinOk(coin) ? coin : "BTC", key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.sizeMode, cfg.fixed, cfg.pct, cfg.maxBet, cfg.stack, cfg.tp]); if (seen.has(key) || list.length >= 80) return; seen.add(key); list.push({ name, cfg, coin: c }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add("preset " + pr.label, pr.cfg, pr.asset || "BTC");
  for (const m of saved) add("saved " + m.name, m.tester, (m.tester || {}).coin);
  for (const [id, b] of Object.entries(bots)) if (!botmod.PRESETS[id] && !ppMeta[id] && !saved.some((m) => m.id === id)) add("custom " + id.slice(0, 8), b.state.cfg, assetFor(id));
  const V = [15, 20, 25, 30, 35, 40, 50, 60];
  const out = [], agg = Object.fromEntries(V.map((k) => [k, { n: 0, better: 0, worse: 0, dRet: 0, dDd: 0 }]));
  const f = (r) => ({ n: r.trades, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10, win: Math.round(r.winRate * 1000) / 10 });
  for (const x of list) {
    await new Promise((r) => setImmediate(r));
    try {
      const base = { ...x.cfg, coin: x.coin, days: 365, amount: 1000, tpAbs: 0, flip: 0, sl: 0, slUsd: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }, smp = samplesWith(x.coin), h = backtest(smp, base); if (!h.trades) continue;
      const a = f(h), row = { bot: x.name, coin: x.coin, base: a, v: {} };
      for (const k of V) { await new Promise((r) => setImmediate(r)); const r = f(backtest(smp, { ...base, sl: k })); row.v["S" + k] = { win: r.win, ret: r.ret, dd: r.dd }; const g = agg[k]; g.n++; g.dRet += r.ret - a.ret; g.dDd += r.dd - a.dd; if (r.ret > a.ret + 0.05) g.better++; else if (r.ret < a.ret - 0.05) g.worse++; }
      out.push(row);
    } catch (e) { out.push({ bot: x.name, err: String(e.message || e).slice(0, 80) }); }
  }
  const sum = Object.fromEntries(Object.entries(agg).map(([k, g]) => ["S" + k, { bots: g.n, better: g.better, worse: g.worse, same: g.n - g.better - g.worse, avgRetChangePts: g.n ? Math.round((g.dRet / g.n) * 10) / 10 : 0, avgDrawdownChangePts: g.n ? Math.round((g.dDd / g.n) * 10) / 10 : 0 }]));
  return { out, sum };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "stop-study-v1.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; const r = await stopStudy(); for (const b of r.out) console.log("STOP-STUDY " + JSON.stringify(b)); console.log("STOP-STUDY-SUMMARY " + JSON.stringify(r.sum)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("STOP-STUDY failed " + e.message); } }, 240000); if (t.unref) t.unref(); }
// One-time study: skip bets when the index is closer to the target than N standard deviations (the entry cushion). Logged as CUSHION-STUDY lines.
async function cushionStudy() {
  const seen = new Set(), list = [];
  const add = (name, cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || (cfg.combo && cfg.combo.on)) return; const c = hist.coinOk(coin) ? coin : "BTC", key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.sizeMode, cfg.fixed, cfg.pct, cfg.maxBet, cfg.stack, cfg.tp]); if (seen.has(key) || list.length >= 80) return; seen.add(key); list.push({ name, cfg, coin: c }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add("preset " + pr.label, pr.cfg, pr.asset || "BTC");
  for (const m of saved) add("saved " + m.name, m.tester, (m.tester || {}).coin);
  for (const [id, b] of Object.entries(bots)) if (!botmod.PRESETS[id] && !ppMeta[id] && !saved.some((m) => m.id === id)) add("custom " + id.slice(0, 8), b.state.cfg, assetFor(id));
  const V = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
  const out = [], agg = Object.fromEntries(V.map((k) => [k, { n: 0, better: 0, worse: 0, dRet: 0, dDd: 0, dN: 0 }]));
  const f = (r) => ({ n: r.trades, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10, win: Math.round(r.winRate * 1000) / 10 });
  for (const x of list) {
    await new Promise((r) => setImmediate(r));
    try {
      const base = { ...x.cfg, coin: x.coin, days: 365, amount: 1000, tpAbs: 0, flip: 0, minZ: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }, smp = samplesWith(x.coin), h = backtest(smp, base); if (!h.trades) continue;
      const a = f(h), row = { bot: x.name, coin: x.coin, base: a, v: {} };
      for (const k of V) { await new Promise((r) => setImmediate(r)); const r = f(backtest(smp, { ...base, minZ: k })); row.v["Z" + k] = { n: r.n, win: r.win, ret: r.ret, dd: r.dd }; const g = agg[k]; g.n++; g.dRet += r.ret - a.ret; g.dDd += r.dd - a.dd; g.dN += a.n ? (r.n - a.n) / a.n : 0; if (r.ret > a.ret + 0.05) g.better++; else if (r.ret < a.ret - 0.05) g.worse++; }
      out.push(row);
    } catch (e) { out.push({ bot: x.name, err: String(e.message || e).slice(0, 80) }); }
  }
  const sum = Object.fromEntries(Object.entries(agg).map(([k, g]) => ["Z" + k, { bots: g.n, better: g.better, worse: g.worse, same: g.n - g.better - g.worse, avgRetChangePts: g.n ? Math.round((g.dRet / g.n) * 10) / 10 : 0, avgDrawdownChangePts: g.n ? Math.round((g.dDd / g.n) * 10) / 10 : 0, avgTradesChangePct: g.n ? Math.round((g.dN / g.n) * 100) : 0 }]));
  return { out, sum };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "cushion-study-v1.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; const r = await cushionStudy(); for (const b of r.out) console.log("CUSHION-STUDY " + JSON.stringify(b)); console.log("CUSHION-STUDY-SUMMARY " + JSON.stringify(r.sum)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("CUSHION-STUDY failed " + e.message); } }, 260000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "execaudit-v1.done"); const t = setTimeout(() => { // one-time, read-only: what real orders actually cost versus the price seen (slippage, partial fills, misses, speed). Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, j = (o) => JSON.stringify(o), r2 = (x) => Math.round(x * 100) / 100, st = S.slipStat || { n: 0, sum: 0, by: {} }, od = (S.orders || []).filter((o) => o && o.wanted > 0), pct = (a, p) => (a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : null);
    console.log("EXEC-0 " + j({ slipSetting: S.slip, contractsSince: st.n, avgSlipCents: st.n ? r2(st.sum / st.n) : null, byCoin: Object.fromEntries(Object.entries(st.by || {}).map(([k, v]) => [k, { n: v.n, avg: v.n ? r2(v.sum / v.n) : null }])), slipSkips: S.slipSkips || 0, depthTrims: S.depthTrims || 0, pxSkips: S.pxSkips || 0, recentOrders: od.length }));
    const fills = od.filter((o) => o.filled > 0 && o.cost), miss = od.filter((o) => !(o.filled > 0)); console.log("EXEC-1 " + j({ orders: od.length, filled: fills.length, missed: miss.length, partial: fills.filter((o) => o.filled < o.wanted).length, contractsWanted: od.reduce((a, o) => a + o.wanted, 0), contractsFilled: fills.reduce((a, o) => a + o.filled, 0), prepMsMedian: pct(od.map((o) => o.prepMs).filter(Number.isFinite), 0.5), prepMsP90: pct(od.map((o) => o.prepMs).filter(Number.isFinite), 0.9), orderMsMedian: pct(od.map((o) => o.orderMs).filter(Number.isFinite), 0.5), orderMsP90: pct(od.map((o) => o.orderMs).filter(Number.isFinite), 0.9) }));
    const bk = (lo, hi) => { const a = fills.filter((o) => o.saw >= lo && o.saw <= hi); return { n: a.length, avgSlip: a.length ? r2(a.reduce((x, o) => x + (o.cost / o.filled - o.saw), 0) / a.length) : null, atOrBelowSeen: a.filter((o) => o.cost / o.filled <= o.saw + 0.001).length }; };
    for (const [lo, hi] of [[1, 70], [71, 85], [86, 90], [91, 93], [94, 95], [96, 99]]) console.log("EXEC-PRICE " + j({ saw: lo + "-" + hi, ...bk(lo, hi) }));
    const why = {}; for (const o of miss) { const k = String((o.miss && o.miss.why) || o.status || "unknown").replace(/\d+/g, "#").slice(0, 60); why[k] = (why[k] || 0) + 1; } console.log("EXEC-MISSES " + j(why));
    console.log("EXEC-DONE");
  } catch (e) { console.log("EXEC failed " + e.message); } }, 100000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "cushion-study-v2.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const r = await cushionStudy(); for (const b of r.out) console.log("CUSHION2-BOT " + JSON.stringify(b)); console.log("CUSHION2-SUMMARY " + JSON.stringify(r.sum)); } catch (e) { console.log("CUSHION2 failed " + e.message); } }, 150000); if (t.unref) t.unref(); } // one-time re-run, read-only: how much does "only bet when the price is a few standard deviations from the target" change each bot (the first run's results have aged out of the logs)
{ const flag = path.join(process.env.DATA_DIR || "./data", "eth4m-cap-v1.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; const m = saved.find((x) => /^ETH Trend 1\.5x 4m$/i.test(String(x.name || "").trim())); if (!m) { console.log("ETH4M-CAP bot not found"); return; } const nt = { ...(m.tester || {}), maxPx: 95 }; if (botBusy(m.id)) { m.pending = nt; saveSaved(); } else applySaved(m, nt); console.log("ETH4M-CAP set 95 on " + m.id + (botBusy(m.id) ? " (pending)" : "")); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("ETH4M-CAP failed " + e.message); } }, 30000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "combo-rule-study-v1.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const h = app._router.stack.find((l) => l.route && l.route.path === "/api/admin/kcombo/rule"), fn = h.route.stack[h.route.stack.length - 1].handle; const run = (q) => { let o = null; fn({ query: q }, { status() { return this; }, json(j) { o = j; } }); return o; };
  for (const b of cbLoad()) { const R = b.rule || {}, live = (b.bets || []).filter((x) => x.status === "done"), row = { bot: b.name, mode: b.mode, maxExtra: b.maxExtra, rule: { coins: (R.coins || []).join("+"), n: R.n, k: [R.kmin, R.kmax], minLeg: R.minLeg, minCombo: R.minCombo, mode: R.mode }, actual: { bets: live.length, wins: live.filter((x) => x.pnl > 0).length, pnl: Math.round(live.reduce((a, x) => a + (x.pnl || 0), 0) * 100) / 100 }, test: {} };
    for (const mk of [0, Number(b.maxExtra) || 3]) { const j = run({ coins: (R.coins || []).join(","), n: R.n, kmin: R.kmin, kmax: R.kmax, minLeg: R.minLeg, minCombo: R.minCombo, markup: mk, bet: 10, mode: R.mode, maxCombos: R.maxCombos }); row.test["m" + mk] = j && j.wins ? j.wins.filter((w) => w.days === 90 || w.days === 365).map((w) => ({ d: w.days, bets: w.bets, win: w.win, roi: w.roi, avgPx: w.avgPrice, drop: w.maxDrop })) : j; }
    console.log("COMBO-RULE-STUDY " + JSON.stringify(row)); } } catch (e) { console.log("COMBO-RULE-STUDY failed " + e.message); } }, 200000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "combo-fwd-test-v1.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; for (const b of cbLoad()) if (b.rule) b.rule.bet = 1; cbSave(); fs.writeFileSync(flag, "1"); console.log("COMBO-FWD-TEST every combo bot set to $1, stop at 50 bets"); } catch (e) { console.log("COMBO-FWD-TEST failed " + e.message); } }, 20000); if (t.unref) t.unref(); }
// One-time study: what a maximum entry price would have done for the bots the live accounts follow, plus the live combo bets so far. Logged as PRICECAP-STUDY lines.
async function priceCapStudy() {
  const ids = new Set(); for (const uid of users.allUserIds()) { try { const L = liveFor(uid).state; for (const id of L.botIds || []) ids.add(id); } catch {} }
  const list = [], seen = new Set(), V = [0, 98, 96, 95, 93, 90];
  for (const id0 of ids) {
    const id = ppMeta[id0] || id0, pr = botmod.PRESETS[id], sv = saved.find((m) => m.id === id), cfg = pr ? pr.cfg : sv ? sv.tester : bots[id0] && bots[id0].state ? bots[id0].state.cfg : null, coin0 = assetFor(id0);
    if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || (cfg.combo && cfg.combo.on) || seen.has(id)) continue; seen.add(id);
    list.push({ name: (pr ? pr.label : sv ? sv.name : id0.slice(0, 8)), cfg, coin: hist.coinOk(coin0) ? coin0 : "BTC" });
  }
  const f = (r) => ({ n: r.trades, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10, win: Math.round(r.winRate * 1000) / 10 }), out = [];
  for (const x of list) {
    await new Promise((r) => setImmediate(r));
    try { const base = { ...x.cfg, coin: x.coin, days: 365, amount: 1000, tpAbs: 0, flip: 0, minZ: 0, maxPx: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }, smp = samplesWith(x.coin), row = { bot: x.name, coin: x.coin, v: {} }; for (const c of V) { const r = backtest(smp, { ...base, maxPx: c }); if (!r.trades && !c) throw new Error("no trades"); row.v["P" + c] = f(r); } out.push(row); } catch (e) { out.push({ bot: x.name, err: String(e.message || e).slice(0, 80) }); }
  }
  const combo = {}; for (const c of V) combo["P" + c] = { bets: 0, wins: 0, pnl: 0 };
  for (const b of cbLoad()) for (const x of b.bets || []) { if (x.mode !== "live" || x.status !== "done") continue; for (const c of V) if (!c || x.askCents <= c) { const g = combo["P" + c]; g.bets++; if (x.pnl > 0) g.wins++; g.pnl = Math.round((g.pnl + (x.pnl || 0)) * 100) / 100; } }
  return { out, combo };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "pricecap-study-v1.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; const r = await priceCapStudy(); for (const b of r.out) console.log("PRICECAP-STUDY " + JSON.stringify(b)); console.log("PRICECAP-STUDY-COMBOS " + JSON.stringify(r.combo)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("PRICECAP-STUDY failed " + e.message); } }, 240000); if (t.unref) t.unref(); }
// One-time study: sell once the index is back down to the target line (within a few dollars) with 1, 2 or 3 minutes left. Logged as TARGET-EXIT-STUDY lines.
async function targetExitStudy() {
  const seen = new Set(), list = [];
  const add = (name, cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || (cfg.combo && cfg.combo.on)) return; const c = hist.coinOk(coin) ? coin : "BTC", key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.sizeMode, cfg.fixed, cfg.pct, cfg.maxBet, cfg.stack, cfg.tp]); if (seen.has(key) || list.length >= 80) return; seen.add(key); list.push({ name, cfg, coin: c }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add("preset " + pr.label, pr.cfg, pr.asset || "BTC");
  for (const m of saved) add("saved " + m.name, m.tester, (m.tester || {}).coin);
  for (const [id, b] of Object.entries(bots)) if (!botmod.PRESETS[id] && !ppMeta[id] && !saved.some((m) => m.id === id)) add("custom " + id.slice(0, 8), b.state.cfg, assetFor(id));
  const V = [["T1", { xg: 1, xgap: 0.01 }], ["T2", { xg: 2, xgap: 0.01 }], ["T3", { xg: 3, xgap: 0.01 }], ["T1w", { xg: 1, xgap: 10 }], ["T2w", { xg: 2, xgap: 10 }], ["T3w", { xg: 3, xgap: 10 }]];
  const out = [], agg = Object.fromEntries(V.map(([k]) => [k, { n: 0, better: 0, worse: 0, dRet: 0, dDd: 0, dN: 0 }]));
  const f = (r) => ({ n: r.trades, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10, win: Math.round(r.winRate * 1000) / 10 });
  for (const x of list) {
    await new Promise((r) => setImmediate(r));
    try {
      const base = { ...x.cfg, coin: x.coin, days: 365, amount: 1000, tpAbs: 0, flip: 0, xg: 0, minZ: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }, smp = samplesWith(x.coin), h = backtest(smp, base); if (!h.trades) continue;
      const a = f(h), row = { bot: x.name, coin: x.coin, base: a, v: {} };
      for (const [k, o] of V) { await new Promise((r) => setImmediate(r)); const r = f(backtest(smp, { ...base, ...o })); row.v[k] = { n: r.n, win: r.win, ret: r.ret, dd: r.dd }; const g = agg[k]; g.n++; g.dRet += r.ret - a.ret; g.dDd += r.dd - a.dd; g.dN += a.n ? (r.n - a.n) / a.n : 0; if (r.ret > a.ret + 0.05) g.better++; else if (r.ret < a.ret - 0.05) g.worse++; }
      out.push(row);
    } catch (e) { out.push({ bot: x.name, err: String(e.message || e).slice(0, 80) }); }
  }
  const sum = Object.fromEntries(Object.entries(agg).map(([k, g]) => [k, { bots: g.n, better: g.better, worse: g.worse, same: g.n - g.better - g.worse, avgRetChangePts: g.n ? Math.round((g.dRet / g.n) * 10) / 10 : 0, avgDrawdownChangePts: g.n ? Math.round((g.dDd / g.n) * 10) / 10 : 0, avgTradesChangePct: g.n ? Math.round((g.dN / g.n) * 100) : 0 }]));
  return { out, sum };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "target-exit-study-v1.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; const r = await targetExitStudy(); for (const b of r.out) console.log("TARGET-EXIT-STUDY " + JSON.stringify(b)); console.log("TARGET-EXIT-STUDY-SUMMARY " + JSON.stringify(r.sum)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("TARGET-EXIT-STUDY failed " + e.message); } }, 280000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "flip-study-v5.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; const r = flipStudy5(); for (const b of r.out) console.log("FLIP-STUDY5 " + JSON.stringify(b)); console.log("FLIP-STUDY5-SUMMARY " + JSON.stringify(r.sum)); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("FLIP-STUDY5 failed " + e.message); } }, 200000); if (t.unref) t.unref(); }

async function flipSearch6() {
  const smp = samplesWith("BTC"), kinds = Object.keys(KINDS).filter((k) => !["learner", "flip"].includes(k) && DEF[k]), mins = [2, 3, 4, 5, 6, 8, 10, 12], t0 = Date.now(), rows = [];
  const f = (r) => ({ n: r.trades, ret: Math.round(r.ret * 1000) / 10, dd: Math.round((r.maxDrawdown || 0) * 1000) / 10, win: Math.round(r.winRate * 1000) / 10 });
  const DAY = 86400000, half = (o) => [f(backtest(smp, { ...o, days: 182, now: Date.now() - 182 * DAY })), f(backtest(smp, { ...o, days: 182 }))];
  for (const k of kinds) {
    const d = DEF[k], vars = [{}]; if (d.lo !== undefined && d.hi !== undefined) vars.push({ lo: Math.min(d.lo + 10, 90) }, { hi: Math.max(d.hi - 10, 10) }, { lo: Math.min(d.lo + 10, 90), hi: Math.max(d.hi - 10, 10) });
    for (const v of vars) for (const m of mins) {
      if (Date.now() - t0 > 12 * 60000) break;
      const cfg = { kinds: [k], minutes: [m], kp: { [k]: { ...d, ...v } }, sides: "both", sizeMode: "pct", pct: 5, maxBet: 250, coin: "BTC", days: 365, amount: 1000, tpAbs: 0, dayStop: 0, ddStop: 0 };
      try {
        const b = backtest(smp, { ...cfg, flip: 0 }); if (b.trades < 150) continue; const a = f(b), res = {};
        for (const fl of [0.25, 0.5, 1, 3]) res[fl] = f(backtest(smp, { ...cfg, flip: fl }));
        let best = 0.25; for (const fl of [0.5, 1, 3]) if (res[fl].ret > res[best].ret) best = fl;
        rows.push({ k, m, v, a, best, r: res[best], d: Math.round((res[best].ret - a.ret) * 10) / 10, cfg });
      } catch {}
      await new Promise((r) => setImmediate(r));
    }
  }
  rows.sort((x, y) => y.d - x.d); const top = rows.slice(0, 30).map((x) => { const h0 = half({ ...x.cfg, flip: 0 }), h1 = half({ ...x.cfg, flip: x.best }); return { kind: x.k, minute: x.m, range: x.v, flip: x.best, base: x.a, withFlip: x.r, delta: x.d, olderHalf: { base: h0[0].ret, flip: h1[0].ret, n: h0[0].n }, newerHalf: { base: h0[1].ret, flip: h1[1].ret, n: h0[1].n } }; });
  return { tested: rows.length, big: rows.filter((x) => x.d >= 20).length, top, secs: Math.round((Date.now() - t0) / 1000) };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "flip-search-v6.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; const r = await flipSearch6(); for (const b of r.top) console.log("FLIP-SEARCH6 " + JSON.stringify(b)); console.log("FLIP-SEARCH6-SUMMARY " + JSON.stringify({ tested: r.tested, deltaAtLeast20: r.big, secs: r.secs })); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("FLIP-SEARCH6 failed " + e.message); } }, 220000); if (t.unref) t.unref(); }
app.post("/api/admin/paper/reset", users.requireOwner, (req, res) => res.json({ ok: true, reset: resetAllPaper() }));
(() => { // one-time, on the first start after this update: the paper bots now use realistic fills, so their old profit and loss no longer compares
  const flag = path.join(process.env.DATA_DIR || "./data", "paper-realistic-reset-v1.done");
  try { if (fs.existsSync(flag)) return; if (!users.allUserIds().some((u) => users.isOwner(u))) return; const n = resetAllPaper(); fs.writeFileSync(flag, new Date().toISOString() + " reset " + n + " paper bots\n"); console.log("paper reset: restarted " + n + " paper bots"); } catch (e) { console.error("paper reset failed:", e.message || e); }
})();
// One-time wipe (flag file): paper data collected before preset bots became private per user is deleted for everyone except the owner, and their paper accounts restart fresh (settings and on/off state kept).
// Skipped until an owner exists, so a missing OWNER_EMAIL/FREE_EMAILS can never wipe the owner's own bots.
(() => {
  const flag = path.join(process.env.DATA_DIR || "./data", "paper-private-reset-v1.done");
  try {
    if (fs.existsSync(flag)) return;
    const all = users.allUserIds(); if (!all.some((u) => users.isOwner(u))) return;
    const ids = new Set(), drop = (id) => { const b = bots[id]; if (!b) return; const was = !!b.state.enabled; b.reset(b.state.startBalance || 100); if (was) b.setEnabled(true); try { botmod.saveState(b.state, id); } catch {} try { fs.rmSync(path.join(REPORT_DIR(), id + ".ndjson"), { force: true }); } catch {} ids.add(id); };
    for (const uid of all) if (!users.isOwner(uid)) { drop(customIid(uid)); for (const id of ppIdsFor(uid)) drop(id); }
    for (const m of saved) if (m.uid && !users.isOwner(m.uid)) drop(m.id);
    fs.writeFileSync(flag, new Date().toISOString() + " reset " + ids.size + " paper bots\n"); console.log("paper reset: restarted " + ids.size + " non-owner paper bots");
  } catch (e) { console.error("paper reset failed:", e.message || e); }
})();
// The bots check for entries on every price update (Coinbase, Kalshi index, Kalshi quotes), at most ~25 times a second, and at least four times a second even when the feeds are quiet.
let lastStepAt = 0, stepTimer = 0;
const stepTs = []; let lastStepMs = 0;
function botStepNow() {
  lastStepAt = Date.now(); stepTs.push(lastStepAt); if (stepTs.length > 300) stepTs.shift();
  try {
    const now = lastStepAt;
    const lots = botIds().flatMap((id) => bots[id].state.lots);
    for (const l of lots) { // ask Kalshi who won, for markets that have closed (in the background, so it never delays an entry)
      if (now < l.close + 3000 || botResults[l.ticker] || now - (botAsked[l.ticker] || 0) < 5000) continue;
      botAsked[l.ticker] = now;
      getJson(BASE + "/markets/" + encodeURIComponent(l.ticker)).then((j) => { const r = j.market && j.market.result; if (r === "yes" || r === "no") botResults[l.ticker] = r; }).catch(() => {});
    }
    const mkts = { BTC: live.ts && now - live.ts < 15000 ? currentBtcMarket(now) : null, ...Object.fromEntries(ALT.map((a) => [a, currentCoinMarket(a, now)])) };
    for (const c of lives.values()) { try { if (c.state.armed && c.state.flipGuard) c.flipCheck(mkts, now); } catch {} } // account-wide flip guard on real bets
    try { lbStep(now, mkts); } catch {} // Live Limit Bots (paper forward test)
    try { tickRec(now, mkts); } catch {} // second-by-second price recorder (read-only study data)
    try { commRec(now, mkts); } catch {} // last-90-seconds recorder for gold, silver and the oils (read-only study data)
    for (const id of botIds()) {
      const mkt = mkts[assetFor(id)];
      const b = bots[id], sig = () => b.state.trades.length + b.state.lots.length + b.state.log.length + b.state.cash + (b.state.realized || 0) + (b.state.trades[0] ? b.state.trades[0].t : 0), before = sig(); // a lost bet changes none of the counts or the cash, so it needs its own signs or it is never saved and settles again after a restart
      b.step(now, mkt, botResults);
      if (sig() !== before) botmod.saveState(b.state, id);
    }
  } catch (e) { console.error("bot:", e.message || e); }
  lastStepMs = Date.now() - lastStepAt;
}
function kickBots() {
  const d = Date.now() - lastStepAt;
  if (d >= 40) botStepNow(); else if (!stepTimer) stepTimer = setTimeout(() => { stepTimer = 0; botStepNow(); }, 40 - d);
}
async function botLoop() {
  for (;;) { botStepNow(); await new Promise((r) => setTimeout(r, 250)); }
}
app.use((req, res, next) => (req.path === "/api/backtest/import" || req.path === "/api/stripe/webhook" ? next() : express.json()(req, res, next)));
import { backtest, KINDS, DEF, usable } from "./backtest.js";
import * as dayrule from "./dayrule.js";
import * as learner from "./learner.js";
import { EXTRA_KINDS } from "./strategy.js";
const btCache = new Map(); // identical settings on identical history give the identical answer (for the same minute)
app.get("/api/backtest", (req, res) => {
  let o = {}; try { o = JSON.parse(String(req.query.p || "{}")) || {}; } catch {}
  { const u = users.optUid(req); if (!u || !users.isOwner(u)) o.kinds = (Array.isArray(o.kinds) ? o.kinds : []).filter((k) => !(KINDS[k] && KINDS[k].admin)); } // admin-only kinds stay out of everyone else's tester
  { const u = users.optUid(req); if (!u || !users.isOwner(u)) delete o.combo; if (!u || !users.isOwner(u)) delete o.flip; delete o.minZ; if (!u || !users.isOwner(u)) { delete o.lossUsd; delete o.profitUsd; } } // combos, the flip guard and the dollar day stops are admin only
  const coin = coinFor(o.coin, users.optUid(req)), samples = samplesWith(coin), d = hist.deepInfoFor(coin), key = coin + JSON.stringify(o) + "|" + samples.length + "|" + d.finished + "|" + Math.floor(Date.now() / 60000);
  let r = btCache.get(key);
  if (!r) { const sc = o.news === "all" ? "all" : o.news === "us" ? "us" : null, dm = new Map(); r = backtest(samples, { ...o, skipDay: sc ? (t) => { const d = cal.todayET(t * 1000); if (!dm.has(d)) dm.set(d, cal.highEvents(d, sc).length > 0); return dm.get(d); } : null }); btCache.set(key, r); if (btCache.size > 60) btCache.delete(btCache.keys().next().value); }
  const needs = (Array.isArray(o.kinds) ? o.kinds : []).some((k) => EXTRA_KINDS.includes(k)), have = needs ? samples.filter((x) => x.v).length : 0;
  res.json({ ...r, deep: d, kindInfo: KINDS, ...(needs && have < 200 ? { warn: `Volume and level data has not been built for ${hist.COINS[coin].label} yet, so these bet types place no bets. The owner builds it from the Strategy sweep page (Build volume & levels data).` } : {}) });
});
// Sports mode (admin only)
app.get("/api/sports", users.requireOwner, async (_req, res) => { try { res.json({ ...(await sports.live()), history: sports.summary() }); } catch (e) { res.status(502).json({ error: "Could not load sports markets." }); } });
app.post("/api/sports/backtest", users.requireOwner, (req, res) => res.json(sports.backtest(req.body || {})));
app.post("/api/sports/sweep", users.requireOwner, (req, res) => res.json(sports.sweep(req.body || {})));
app.post("/api/sports/history", users.requireOwner, (_req, res) => { if (process.env.SPORTS_ON !== "1") return res.status(410).json({ error: "Sports is paused." }); sports.run(365); res.json(sports.summary()); });
app.get("/api/admin/extras", users.requireOwner, (_req, res) => res.json(Object.fromEntries(Object.keys(hist.COINS).map((c) => [c, { label: hist.COINS[c].label, markets: hist.samplesFor(c).length, ...extras.info(c) }]))));
app.post("/api/admin/extras/build", users.requireOwner, (req, res) => { const c = String((req.body || {}).coin || "BTC"); if (!hist.coinOk(c)) return res.status(400).json({ error: "Unknown coin." }); extras.build(c, hist.samplesFor(c)); res.json({ ok: true }); });
import { POSTS as REDDIT } from "./reddit.js";
app.get("/api/admin/reddit", users.requireOwner, (_req, res) => res.json(REDDIT.map((p) => { let text = ""; try { text = fs.readFileSync(path.join(process.cwd(), p.file), "utf8"); } catch {} return { ...p, text }; })));
import { runSweep } from "./sweep.js";
let SWEEP = { running: false, p: 0, res: null, err: null };
try { SWEEP.res = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR || "./data", "sweep.json"), "utf8")); } catch {}
const COMM_SW = ["WTI", "BRENT", "GOLD", "SILVER"], swMode = (q) => (q === "comm" ? "comm" : "crypto");
const STKW = { running: false, p: 0, res: null, err: null }; // the 15-minute streak test (own file, own button on the Streaks page)
try { STKW.res = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR || "./data", "sweep-streak.json"), "utf8")); } catch {}
const SWK = { crypto: SWEEP, comm: { running: false, p: 0, res: null, err: null } };
try { SWK.comm.res = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR || "./data", "sweep-comm.json"), "utf8")); } catch {}
function startSweep(mode) {
  const W = SWK[mode]; if (W.running) return; W.running = true; W.p = 0; W.err = null;
  setTimeout(async () => { try { const coins = Object.keys(hist.COINS).filter((c) => hist.samplesFor(c).length > 200 && (mode === "comm" ? COMM_SW.includes(c) : !COMM_SW.includes(c))); const r = await runSweep(samplesWith, coins, { days: 365, onProgress: (p) => { W.p = p; } }); W.res = r; try { fs.mkdirSync(process.env.DATA_DIR || "./data", { recursive: true }); fs.writeFileSync(path.join(process.env.DATA_DIR || "./data", mode === "comm" ? "sweep-comm.json" : "sweep.json"), JSON.stringify(r)); } catch {} } catch (e) { W.err = String(e && e.message || e); } W.running = false; }, 10);
}
// Profit Calculator: every user can look up the crypto sweep (it is built on first use and refreshed daily) to find the strategy closest to their numbers
// Strategies page for everyone: the same crypto sweep, read only (the owner runs and rebuilds it); admin-only bet kinds and commodity coins stay out for standard users
app.get("/api/strategies", users.requireUser, (req, res) => {
  const W = SWK.crypto, r = W.res, own = users.isOwner(req.uid), ok = r && r.all && r.all.some((x) => x.awr != null && x.oos != null);
  if (!W.running && (!ok || Date.now() - r.at > 24 * 3600 * 1000)) startSweep("crypto"); // built on first use and refreshed daily, same as the Profit Calculator
  const all = ok ? r.all.filter((x) => own || (!(KINDS[x.kind] && KINDS[x.kind].admin) && !COMM_SIDE.has(x.coin))).map((x) => ({ coin: x.coin, kind: x.kind, label: x.label, side: x.side, min: x.min, trades: x.trades, win: x.win, roi: x.roi, pnl: x.pnl, older: x.older, recent: x.recent, holds: x.holds, oos: x.oos })) : [];
  res.json({ running: W.running, p: W.p, err: W.err, res: ok ? { all, tested: all.length, days: r.days, profitable: all.filter((x) => x.pnl > 0).length, holds: all.filter((x) => x.holds).length, at: r.at } : null });
});
app.get("/api/calc/match", users.requireUser, (req, res) => {
  const W = SWK.crypto, r = W.res;
  if (!W.running && (!r || !r.all || !r.all.some((x) => x.oos != null) || Date.now() - r.at > 24 * 3600 * 1000)) startSweep("crypto");
  const ok = r && r.all && r.all.some((x) => x.awr != null && x.oos != null);
  res.json({ running: W.running, p: W.p, err: W.err, at: r ? r.at : 0, rows: ok ? r.all.filter((x) => x.awr != null && x.oos != null && (users.isOwner(req.uid) || (!(KINDS[x.kind] && KINDS[x.kind].admin) && !COMM_SIDE.has(x.coin)))).map((x) => ({ coin: x.coin, kind: x.kind, label: x.label, side: x.side, min: x.min, trades: x.trades, win: x.win, awr: x.awr, ddb: x.ddb, ab: x.ab, aw: x.aw, roi: x.roi, holds: x.holds, oos: x.oos, oosN: x.oosN })) : [] });
});
app.post("/api/admin/sweep", users.requireOwner, (req, res) => { // one sweep per app side: crypto coins on the crypto side, commodities on the commodities side
  const mode = swMode((req.body || {}).mode || req.query.mode), W = SWK[mode];
  if (W.running) return res.json({ running: true, p: W.p });
  startSweep(mode);
  res.json({ running: true, p: 0 });
});
app.get("/api/admin/sweep", users.requireOwner, (req, res) => { const W = SWK[swMode(req.query.mode)]; res.json({ running: W.running, p: W.p, err: W.err, res: W.res }); });
// Signed request of any kind, used only by the real-money bot (live.js). Orders go to the trading host in KALSHI_TRADE_BASE.
const TRADE_BASE = process.env.KALSHI_TRADE_BASE || process.env.KALSHI_BASE || "https://api.elections.kalshi.com/trade-api/v2";
async function kalshiSend(method, pathAndQuery, body, { id = process.env.KALSHI_KEY_ID, pem = process.env.KALSHI_PRIVATE_KEY, fetchFn = fetch } = {}) {
  if (!id || !pem) throw new Error("no Kalshi key set");
  const url = new URL(TRADE_BASE + pathAndQuery), ts = String(Date.now());
  const r = await fetchFn(url.toString(), { method, headers: { ...HEADERS, "Content-Type": "application/json", "KALSHI-ACCESS-KEY": id, "KALSHI-ACCESS-SIGNATURE": signKalshi(pem, ts + method + url.pathname), "KALSHI-ACCESS-TIMESTAMP": ts }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  const text = await r.text();
  if (r.status === 429) hist.yieldToLive(120000); // live trading comes first: downloads pause when Kalshi pushes back on the account
  if (!r.ok) throw new Error("Kalshi said HTTP " + r.status + " " + text.slice(0, 160));
  return text ? JSON.parse(text) : {};
}
// Reads go to the same host the account loop already uses, fall back to the trading host, and wait out a 429 (rate limit) instead of failing.
async function kalshiRead(p) {
  let last;
  for (let i = 0; i < 4; i++) {
    for (const f of [() => kalshiGet(p), () => kalshiSend("GET", p)]) {
      try { return await f(); } catch (e) { last = e; if (!/HTTP 429/.test(String(e.message))) { if (/HTTP (401|403)/.test(String(e.message))) throw e; } }
    }
    await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
  throw last;
}
// Read with the user's own key: tries the main host, then the trading host, and waits out a 429 (rate limit).
async function kalshiReadWith(opts, p) {
  let last;
  for (let i = 0; i < 4; i++) {
    for (const f of [() => kalshiGet(p, opts), () => kalshiSend("GET", p, undefined, opts)]) {
      try { return await f(); } catch (e) { last = e; if (/HTTP (401|403)/.test(String(e.message))) throw e; }
    }
    await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
  throw last;
}
// Every real order is also appended to a permanent ledger (live-orders.jsonl) so the admin can download all of them, not just each user's latest 100.
const LEDGER = () => path.join(process.env.DATA_DIR || "./data", "live-orders.jsonl");
const SKIPS = () => path.join(process.env.DATA_DIR || "./data", "live-skips.jsonl"); // signals that never became an order (with the reason), kept apart so order statistics stay clean
const ledgerMemo = { sig: "", rows: [] }; const ledgerRows = () => { try { const st = fs.statSync(LEDGER()), sig = st.size + ":" + st.mtimeMs; if (ledgerMemo.sig !== sig) { const rows = []; for (const ln of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (!ln) continue; try { rows.push(JSON.parse(ln)); } catch {} } ledgerMemo.sig = sig; ledgerMemo.rows = rows; } return ledgerMemo.rows; } catch { return []; } }; // every real order, parsed once and reused until the file changes
const ledgerAdd = (uid, rec) => { try { const f = rec.skipped ? SKIPS() : LEDGER(); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify({ uid, ...rec }) + "\n"); } catch (e) { console.error("ledger:", e.message); } };
const LIVE_DIR = () => path.join(process.env.DATA_DIR || "./data", "live");
// Platform protections shared by every user's real bot: (1) a cap on the total money open across all users, (2) a pause on new entries while Kalshi is returning errors.
const GLOBAL_MAX_OPEN = process.env.GLOBAL_MAX_OPEN === undefined ? 5000 : Number(process.env.GLOBAL_MAX_OPEN) || 0; // dollars; 0 turns the cap off
const breaker = { fails: 0, first: 0, until: 0 };
const kalshiNote = (err) => {
  const now = Date.now();
  if (!err) { breaker.fails = 0; return; }
  if (!/HTTP (5\d\d|429)|timeout|network|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND/i.test(String(err.message || err))) return; // user-side problems (bad key, 4xx) do not count
  if (!breaker.fails || now - breaker.first > 120000) { breaker.fails = 0; breaker.first = now; }
  if (++breaker.fails >= 6) { breaker.until = now + 5 * 60000; breaker.fails = 0; console.error("Kalshi error breaker: pausing new real orders for 5 minutes"); }
};
const totalOpenCents = () => { let t = 0; for (const c of lives.values()) t += c.openCents(); return t; };
const guard = { check: (costCents) => {
  if (Date.now() < breaker.until) return "Kalshi is returning errors, so new real orders are paused for a few minutes";
  if (GLOBAL_MAX_OPEN > 0 && totalOpenCents() + costCents > GLOBAL_MAX_OPEN * 100) return "the platform-wide limit on open money has been reached";
  return null;
} };
const noted = (p) => p.then((r) => { kalshiNote(null); return r; }, (e) => { kalshiNote(e); throw e; });
// The commodities side has its own real-money engine (own followed bots, switch, limits and kill switch), kept under "<uid>~comm". Each engine only sees the markets of its own side (admin account).
function commPrefixes() { return [...COMM_SIDE].map((k) => String((hist.COINS[k] || {}).series || "").replace(/15M$/, "")).filter(Boolean); }
const isCommTicker = (tk) => commPrefixes().some((q) => String(tk || "").startsWith(q));
const liveSide = (req) => (req.query && req.query.side === "comm" ? "comm" : "");
const liveOf = (req) => liveFor(req.uid, liveSide(req));
const liveSides = (uid) => { const l = [liveFor(uid)], c = lives.get(uid + "~comm"); if (c) l.push(c); return l; };
function liveFor(uid, side) {
  const comm = side === "comm", key = comm ? uid + "~comm" : uid; let c = lives.get(key);
  if (!c) {
    const file = path.join(LIVE_DIR(), key + ".json"), keyOf = () => { const k = users.getKalshiKey(uid); if (!k) throw new Error("No Kalshi key connected."); return { id: k.id, pem: k.pem }; };
    c = createLive({ ping: () => kalshiSend("GET", "/exchange/status", undefined, keyOf()), onWin: (w) => shareWin(uid, w), tell: (kind, text0) => { const text = comm ? "🛢️ Commodities · " + text0 : text0; try { feed.add(uid, kind, text); } catch {} tg.send(uid, kind, text); if (kind === "start" && !users.isOwner(uid)) ownerTg(`${text} · ${(users.userList().find((u) => u.uid === uid) || {}).email || "a user"}`); }, botTickers: () => new Set((botOrdersByUser().get(uid) || []).map((o) => o.ticker).filter((t) => (comm ? isCommTicker(t) : !isCommTicker(t)))), ledger: (rec) => ledgerAdd(uid, rec), guard, newsBlocked: () => cal.newsReason(users.getNewsBlock(uid)), entitled: () => users.isSubscribed(uid), state: loadLive(file), persist: (st) => { try { fs.mkdirSync(LIVE_DIR(), { recursive: true }); fs.writeFileSync(file, JSON.stringify(st), { mode: 0o600 }); } catch {} }, getKeySet: () => users.hasKalshiKey(uid) && !!users.getKalshiKey(uid),
      api: { get: (p) => noted(kalshiReadWith(keyOf(), p)), post: (p, b) => noted(kalshiSend("POST", p, b, keyOf())), del: (p) => noted(kalshiSend("DELETE", p, undefined, keyOf())) } });
    lives.set(key, c);
  }
  return c;
}
for (const uid of users.allUserIds()) liveFor(uid); // bring back everyone's saved real-bot state after a restart
for (const uid of users.allUserIds()) { try { if (fs.existsSync(path.join(LIVE_DIR(), uid + "~comm.json"))) liveFor(uid, "comm"); } catch {} } // bring back everyone's saved commodities engine after a restart
{ const flag = path.join(process.env.DATA_DIR || "./data", "commlive-v1.done"); const t = setTimeout(() => { // one-time: commodity bots the admin followed on the crypto live page move to the commodities live page (switched off there)
  try { if (fs.existsSync(flag)) return; const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; fs.writeFileSync(flag, "1"); const L = liveFor(ow.uid), M = liveFor(ow.uid, "comm"), ids = L.state.botIds || [], cm = ids.filter((id) => COMM_SIDE.has(assetFor(id)));
    if (cm.length) { L.config({ botIds: ids.filter((id) => !cm.includes(id)) }); M.config({ botIds: cm, perBetCap: L.state.perBetCap, maxOpen: L.state.maxOpen, slip: L.state.slip }); console.log("COMMLIVE moved " + cm.length + " commodity bot(s) to the commodities live page"); } } catch (e) { console.log("COMMLIVE failed " + e.message); } }, 30000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "stackrules-v1.done"); const t = setTimeout(() => { // one-time, admin account only: slippage allowance 5c, skip 98-99c entries, half size at 91-93c (from the decay and slippage study)
  try { if (fs.existsSync(flag)) return; const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; fs.writeFileSync(flag, "1"); liveFor(ow.uid).config({ slip: 5, skip98: true, half91: true }); console.log("STACKRULES applied: slip 5c, skip 98-99c, half size at 91-93c"); } catch (e) { console.log("STACKRULES failed " + e.message); } }, 25000); if (t.unref) t.unref(); }
// Weather bots (admin only): real orders on Kalshi daily high-temperature markets, run with the owner's own key.
import { createWeather, loadWeather, mergeRainReport } from "./weather.js";
import { createRainBot, loadRainBot } from "./rainbot.js";
// Weather and rain bots: one engine per account, each on that account's own Kalshi key (admin keeps the original files). New accounts start OFF with small stakes.
// Public data (forecasts, station readings, open markets) is shared and cached so many accounts do not multiply the outside calls.
const wxEng = new Map(), rainEng = new Map(), sharedJ = new Map(), sharedK = new Map(), WXUA = { "User-Agent": "KashCow/1.0 (weather)", Accept: "application/json" };
function sharedCached(map, key, ttl, fetcher) { const c = map.get(key); if (c && Date.now() - c.t < ttl) return c.p; const p = Promise.resolve().then(fetcher); map.set(key, { t: Date.now(), p }); p.catch(() => { if (map.get(key) && map.get(key).p === p) map.delete(key); }); if (map.size > 600) for (const [k, v] of map) if (Date.now() - v.t > ttl) map.delete(k); return p; }
const sharedJson = (url) => sharedCached(sharedJ, url, 170000, async () => { const r = await fetch(url, { headers: WXUA, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(url.split("?")[0].slice(-40) + " " + r.status); return r.json(); });
const wxOwnerUid = () => { const ow = users.userList().find((u) => users.isOwner(u.uid)); return ow ? ow.uid : null; };
function wxParts(uid) {
  const own = users.isOwner(uid), keyOf = () => { const k = users.getKalshiKey(uid); if (!k) throw new Error("No Kalshi key connected."); return { id: k.id, pem: k.pem }; };
  const readKey = () => { const o = wxOwnerUid(), k = o && users.getKalshiKey(o); return k ? { id: k.id, pem: k.pem } : keyOf(); };
  const api = { get: (p) => noted(sharedCached(sharedK, p, 30000, () => kalshiReadWith(readKey(), p))), post: (p, b) => { if (!own && !users.isSubscribed(uid)) return Promise.reject(new Error("HTTP 403 an active subscription is needed for real weather orders")); return noted(kalshiSend("POST", p, b, keyOf())); } };
  const tell = (kind, text) => { try { feed.add(uid, kind, text); } catch {} try { tg.send(uid, kind, text); } catch {} };
  const file = (pre) => path.join(process.env.DATA_DIR || "./data", pre + "-" + uid + ".json"), save = (pre) => (st) => { try { fs.mkdirSync(path.dirname(file(pre)), { recursive: true }); fs.writeFileSync(file(pre), JSON.stringify(st)); } catch {} };
  return { own, api, tell, file, save };
}
function wxFor(uid) {
  if (!uid) return null; let w = wxEng.get(uid); if (w) return w;
  const P = wxParts(uid), opts = { api: P.api, tell: P.tell, getJson: sharedJson, onWin: (w) => shareWin(uid, w) };
  if (!P.own) { const st = loadWeather(P.file("weather")); if (!fs.existsSync(P.file("weather"))) Object.assign(st, { armed: false, stake: 1, cityDay: 3, maxOpen: 10, dayLoss: 5 }); opts.state = st; opts.persist = P.save("weather"); }
  w = createWeather(opts); wxEng.set(uid, w); return w;
}
function rainFor(uid) {
  if (!uid) return null; let r = rainEng.get(uid); if (r) return r;
  const P = wxParts(uid), opts = { api: P.api, tell: P.tell, getJson: sharedJson, onWin: (w) => shareWin(uid, w) };
  if (!P.own) { opts.state = loadRainBot(P.file("rainbot")); opts.persist = P.save("rainbot"); }
  r = createRainBot(opts); rainEng.set(uid, r); return r;
}
const wxStarted = new Set();
function wxEnsure(uid) { if (!uid || wxStarted.has(uid)) return; wxStarted.add(uid); try { wxFor(uid).start(); } catch (e) { console.log("WEATHER start failed " + e.message); } try { rainFor(uid).start(); } catch (e) { console.log("RAINBOT start failed " + e.message); } }
const wxGet = () => wxFor(wxOwnerUid()), rainGet = () => rainFor(wxOwnerUid());
{ const t = setTimeout(() => { try { const o = wxOwnerUid(); if (o) wxEnsure(o); let i = 0; for (const uid of users.allUserIds()) if (uid !== o && users.getKalshiKey(uid)) setTimeout(() => wxEnsure(uid), 20000 + 4000 * ++i).unref?.(); } catch (e) { console.log("WEATHER start failed " + e.message); } }, 20000); if (t.unref) t.unref(); }
const wxNeedKey = (uid) => !users.getKalshiKey(uid), wxArmCheck = (uid, c) => (c && c.armed === true ? (wxNeedKey(uid) ? "Connect your Kalshi key first." : !users.isOwner(uid) && !users.isSubscribed(uid) ? "Real weather orders need an active subscription." : null) : null);
app.get("/api/rainbot", users.requireUser, (req, res) => { wxEnsure(req.uid); res.json({ ...rainFor(req.uid).view(), needKey: wxNeedKey(req.uid) }); });
app.post("/api/rainbot/config", users.requireUser, express.json(), (req, res) => { const e = wxArmCheck(req.uid, req.body); if (e) return res.json({ error: e }); wxEnsure(req.uid); res.json(rainFor(req.uid).config(req.body || {})); });
app.get("/api/weather", users.requireUser, (req, res) => { wxEnsure(req.uid); const v = wxFor(req.uid).view(req.query.bot); try { const r = rainFor(req.uid).view(), t = v.total || {}, add = (x, y) => Math.round(((Number(x) || 0) + (Number(y) || 0)) * 100) / 100; v.total = { ...t, today: add(t.today, r.today), pnl: add(t.pnl, r.pnl), open: add(t.open, r.open) }; } catch {} try { if (v.report) v.report = mergeRainReport(v.report, rainFor(req.uid).state.bets); } catch {} res.json({ ...v, needKey: wxNeedKey(req.uid) }); }); // the side menu totals include the rain bot
import * as wbt from "./weatherbt.js";
import { CITIES_LOW } from "./weather.js";
import * as rbt from "./rainbt.js";
import { wxCompare } from "./wxcmp.js";
import { profitStopSim, dayStats } from "./pstop.js";
import { wxComboSim } from "./wxcombo.js";
import { compareBot } from "./fwdstudy.js";
import { addResults, readResults, forwardSummary, toCsv as resultsCsv } from "./results.js";
import { sizeSim, sizeBoot } from "./sizestudy.js";
import { dowTable, dowWalk, dowAgree } from "./dowstudy.js";
import { botRow, botWalk } from "./botstudy.js";
import { hourTable, hourWalk, trailSize } from "./planstudy.js";
import { consensusTable, consensusRule, timingTable, regimeTable, wxAudit } from "./ideastudy.js";
const wxKind = (req) => (String((req.query && req.query.kind) || (req.body && req.body.kind) || "") === "low" ? { low: true, list: CITIES_LOW, tag: "-low" } : { low: false, list: undefined, tag: "" });
{ const flag = path.join(process.env.DATA_DIR || "./data", "wxsweep-v2.done"); const t = setTimeout(async () => { // one-time: full weather settings search on the downloaded history; logs the winners and saves them for the Weather screen. Places no orders.
  try { if (fs.existsSync(flag)) return; const info = wbt.histInfo(); console.log("WXSWEEP-0 " + JSON.stringify({ cityDays: info.total, cities: Object.values(info.cities).map((c) => c.name + ":" + c.days + (c.from ? " " + c.from + ".." + c.to : "")) })); if (!info.total) return; fs.writeFileSync(flag, "1"); wxSweeping = true; let r; try { r = await wbt.sweepFull(wbt.loadAll()); } finally { wxSweeping = false; }
    console.log("WXSWEEP-1 " + JSON.stringify({ tried: r.tested, of: r.grid, positiveBothHalves: r.positiveBothHalves, avgPnl: r.avgPnl, byHourAvg: r.byHour, current: { bets: r.base.bets, winRate: r.base.winRate, pnl: r.base.pnl, older: r.base.older, newer: r.base.newer } }));
    r.top.forEach((x, i) => console.log("WXSWEEP-TOP-" + (i + 1) + " " + JSON.stringify({ p: x.params, bets: x.bets, winRate: x.winRate, pnl: x.pnl, roi: x.roi, older: x.older, newer: x.newer }))); console.log("WXSWEEP-CITY " + JSON.stringify(r.top[0] ? r.top[0].city : {})); console.log("WXSWEEP-DONE");
  } catch (e) { wxSweeping = false; console.log("WXSWEEP failed " + e.message); } }, 60000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "wxlow-v3.done"); const t = setTimeout(async () => { // one-time: download the daily-low history, then search settings on it. Logs LOWSWEEP lines; places no orders.
  try { if (fs.existsSync(flag)) return; while (wbt.dlState.running) await new Promise((r) => setTimeout(r, 5000)); // the flag is written only when everything finished, so a restart resumes the download (saved days are skipped)
    console.log("LOWSWEEP-START"); { const thin = CITIES_LOW.filter((c) => ((wbt.histInfo(CITIES_LOW).cities[c[0]] || {}).days || 0) < 30); if (thin.length) wbt.download(60, thin, true); await new Promise((r) => setTimeout(r, 3000)); while (wbt.dlState.running) await new Promise((r) => setTimeout(r, 5000)); } // history already saved: go straight to the search
    const info = wbt.histInfo(CITIES_LOW); console.log("LOWSWEEP-0 " + JSON.stringify({ cityDays: info.total, cities: Object.values(info.cities).map((c) => c.name + ":" + c.days + (c.from ? " " + c.from + ".." + c.to : "")), log: wbt.dlState.log })); if (!info.total) return; fs.writeFileSync(flag, "1");
    wxSweeping = true; let r; try { r = await wbt.sweepFull(wbt.loadAll(CITIES_LOW), 25, undefined, undefined, CITIES_LOW, "-low"); } finally { wxSweeping = false; }
    console.log("LOWSWEEP-1 " + JSON.stringify({ tried: r.tested, of: r.grid, positiveBothHalves: r.positiveBothHalves, avgPnl: r.avgPnl, byHourAvg: r.byHour, current: { bets: r.base.bets, winRate: r.base.winRate, pnl: r.base.pnl, older: r.base.older, newer: r.base.newer } }));
    r.top.forEach((x, i) => console.log("LOWSWEEP-TOP-" + (i + 1) + " " + JSON.stringify({ p: x.params, bets: x.bets, winRate: x.winRate, pnl: x.pnl, roi: x.roi, older: x.older, newer: x.newer }))); console.log("LOWSWEEP-CITY " + JSON.stringify(r.top[0] ? r.top[0].city : {})); console.log("LOWSWEEP-DONE");
  } catch (e) { wxSweeping = false; console.log("LOWSWEEP failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "wxrain-v2.done"); const t = setTimeout(async () => { // one-time rain study: download settled rain markets with prices and rain data, then search settings out of sample. Logs RAINDL / RAINSWEEP lines; places no orders.
  try { if (fs.existsSync(flag)) return; while (wbt.dlState.running) await new Promise((r) => setTimeout(r, 5000));
    console.log("RAINSWEEP-START"); rbt.rainDownload(60); await new Promise((r) => setTimeout(r, 3000)); while (rbt.rainState.running) await new Promise((r) => setTimeout(r, 5000));
    const info = rbt.rainInfo(); console.log("RAINSWEEP-0 " + JSON.stringify({ cityDays: info.total, cities: Object.values(info.cities).filter((c) => c.days).map((c) => c.name + ":" + c.days) })); if (!info.total) return; fs.writeFileSync(flag, "1");
    const r = await rbt.rainSweep(rbt.loadRain());
    console.log("RAINSWEEP-1 " + JSON.stringify({ tried: r.tested, of: r.of, positiveBothHalves: r.positiveBothHalves, avgPnl: r.avgPnl, current: { days: r.base.days, bets: r.base.bets, winRate: r.base.winRate, pnl: r.base.pnl, older: r.base.older, newer: r.base.newer } }));
    r.top.forEach((x, i) => console.log("RAINSWEEP-TOP-" + (i + 1) + " " + JSON.stringify({ p: x.params, bets: x.bets, winRate: x.winRate, pnl: x.pnl, roi: x.roi, older: x.older, newer: x.newer }))); if (r.top[0]) console.log("RAINSWEEP-CITY " + JSON.stringify(r.top[0].city)); console.log("RAINSWEEP-DONE");
  } catch (e) { console.log("RAINSWEEP failed " + e.message); } }, 240000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "wxcmp-v2.done"); const t = setTimeout(async () => { // one-time, read-only: how far the readings the bot uses are from the high Kalshi settled on. Logs WXCMP lines; places no orders.
  try { if (fs.existsSync(flag)) return; console.log("WXCMP-START"); await wxCompare(); fs.writeFileSync(flag, "1"); console.log("WXCMP-DONE"); } catch (e) { console.log("WXCMP failed " + e.message); } }, 150000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "plan-v1.done"); const t = setTimeout(async () => { // one-time, read-only: hours of the day and bet size that follows the bots' own recent results, on the followed bots' de-duplicated trades. Logs PLAN lines; places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, M = liveFor(ow.uid, "comm").state, skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), now = Date.now() / 1000, cache = {}, all = new Map();
    for (const id of [...new Set([...(S.botIds || []), ...(M.botIds || [])])]) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const isC = COMM_SIDE.has(coin), c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: undefined, onTrade: (cl, pnl, cost, k0, side, rp) => { const k = c + ":" + cl; if (!all.has(k) && cost > 0) all.set(k, { close: cl, r: rp / cost, side: isC ? "comm" : "crypto" }); } }); } catch {} await new Promise((r) => setImmediate(r)); }
    const A = [...all.values()]; console.log("PLAN-START " + JSON.stringify({ trades: A.length, note: "no skip-hours applied so every hour is visible" }));
    for (const [nm, side] of [["all", null], ["crypto", "crypto"], ["comm", "comm"]]) { const tr = A.filter((t) => !side || t.side === side); if (tr.length < 200) continue; console.log("PLAN-HOURS-" + nm + " " + JSON.stringify({ trades: tr.length, table: hourTable(tr, 5), walk3: hourWalk(tr, 3, 5), walk6: hourWalk(tr, 6, 5) })); await new Promise((r) => setImmediate(r)); }
    const rules = [["flat $5", { flat: 5 }], ["flat $3", { flat: 3 }], ["30d: $5 if up, else $2", { days: 30, min: 0, hi: 5, lo: 2 }], ["14d: $5 if up, else $2", { days: 14, min: 0, hi: 5, lo: 2 }], ["30d: $5 if up, else $0", { days: 30, min: 0, hi: 5, lo: 0 }]];
    for (const [nm, from] of [["365", 365], ["180", 180], ["90", 90]]) { const tr = A.filter((t) => t.close >= now - from * 86400); console.log("PLAN-SIZE-" + nm + " " + JSON.stringify({ trades: tr.length, results: rules.map(([n, r]) => ({ rule: n, ...trailSize(A.filter((t) => t.close >= now - (from + 40) * 86400), r, now - from * 86400) })).map((x) => x) , note: "history before the window is used only to warm the trailing figure" })); }
    console.log("PLAN-DONE");
  } catch (e) { console.log("PLAN failed " + e.message); } }, 330000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "plan-v2.done"); const t = setTimeout(async () => { // one-time, read-only: bet size that follows recent results, crypto and commodities apart. Logs PLAN2 lines; places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, M = liveFor(ow.uid, "comm").state, skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), now = Date.now() / 1000, cache = {}, all = new Map();
    for (const id of [...new Set([...(S.botIds || []), ...(M.botIds || [])])]) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const isC = COMM_SIDE.has(coin), c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: undefined, onTrade: (cl, pnl, cost, k0, side, rp) => { const k = c + ":" + cl; if (!all.has(k) && cost > 0) all.set(k, { close: cl, r: rp / cost, side: isC ? "comm" : "crypto" }); } }); } catch {} await new Promise((r) => setImmediate(r)); }
    const A = [...all.values()]; console.log("PLAN2-START " + JSON.stringify({ trades: A.length }));
    const rules = [["flat $5", { flat: 5 }], ["flat $3", { flat: 3 }], ["30d: $5 if up, else $2", { days: 30, min: 0, hi: 5, lo: 2 }], ["14d: $5 if up, else $2", { days: 14, min: 0, hi: 5, lo: 2 }], ["7d: $5 if up, else $2", { days: 7, min: 0, hi: 5, lo: 2 }], ["30d: $5 if up, else $0", { days: 30, min: 0, hi: 5, lo: 0 }]];
    for (const [sd, side] of [["crypto", "crypto"], ["comm", "comm"]]) { const A2 = A.filter((t) => t.side === side); for (const [nm, from] of [["365", 365], ["180", 180], ["90", 90]]) { const tr = A2.filter((t) => t.close >= now - from * 86400); console.log("PLAN2-SIZE-" + sd + "-" + nm + " " + JSON.stringify({ trades: tr.length, results: rules.map(([n, r]) => ({ rule: n, ...trailSize(A2.filter((t) => t.close >= now - (from + 40) * 86400), r, now - from * 86400) })) })); await new Promise((r) => setImmediate(r)); } }
    console.log("PLAN2-DONE");
  } catch (e) { console.log("PLAN2 failed " + e.message); } }, 360000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "ideas-v1.done"); const t = setTimeout(async () => { // one-time, read-only: do bots agreeing, entry minute or a choppy hour predict better bets? Plus a weather audit and real commodity fills against the backtest. Logs IDEAS lines; places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const Lc = liveFor(ow.uid), Mc = liveFor(ow.uid, "comm"), S = Lc.state, M = Mc.state, skipC = new Set(S.skipCoins || []), now = Date.now() / 1000, cache = {}, groups = new Map(), volMap = {};
    const vol = (c) => volMap[c] || (volMap[c] = (() => { const a = (cache[c] || (cache[c] = samplesWith(c))).filter((x) => x.b && x.tg > 0).sort((x, y) => x.close - y.close), rng = a.map((x) => { const v = x.b.filter((y) => y > 0); return v.length ? (Math.max(...v) - Math.min(...v)) / x.tg : null; }), m = new Map(); for (let i = 4; i < a.length; i++) { const w = []; for (let j = i - 4; j < i; j++) if (rng[j] != null && a[i].close - a[j].close <= 4500) w.push(rng[j]); if (w.length >= 3) m.set(a[i].close, w.reduce((u, v) => u + v, 0) / w.length); } return m; })());
    for (const id of [...new Set([...(S.botIds || []), ...(M.botIds || [])])]) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const isC = COMM_SIDE.has(coin), c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: undefined, onTrade: (cl, pnl, cost, k0, side, rp) => { if (!(cost > 0)) return; const key = c + ":" + cl + ":" + side, g = groups.get(key); if (g) g.agree++; else groups.set(key, { close: cl, r: rp / cost, k: k0, agree: 1, coin: c, side, isC, vol: undefined }); } }); } catch {} await new Promise((r) => setImmediate(r)); }
    const A = [...groups.values()]; for (const g of A) { const v = vol(g.coin).get(g.close); if (v != null) g.vol = v; }
    console.log("IDEAS-START " + JSON.stringify({ marketBets: A.length, note: "one row per market and side; agree = bots making the same bet" }));
    for (const [nm, side] of [["all", null], ["crypto", false], ["comm", true]]) { const G = A.filter((g) => side === null || g.isC === side); if (G.length < 200) continue; console.log("IDEAS-CONSENSUS-" + nm + " " + JSON.stringify({ table: consensusTable(G), rule: consensusRule(G, 5), note: "rule = $5 x (1 for one bot, 1.5 for two, 2 for three or more) against a flat bet staking the same total" })); console.log("IDEAS-TIMING-" + nm + " " + JSON.stringify(timingTable(G))); console.log("IDEAS-REGIME-" + nm + " " + JSON.stringify(regimeTable(G))); await new Promise((r) => setImmediate(r)); }
    try { console.log("IDEAS-WEATHER " + JSON.stringify(wxAudit(wxFor(ow.uid).state, rainFor(ow.uid).state))); } catch (e) { console.log("IDEAS-WEATHER failed " + e.message); }
    try { const ords = (M.orders || []).filter((o) => o.filled > 0), t0 = ords.length ? Math.min(...ords.map((o) => o.t)) / 1000 : null, rows = await Mc.settled(), num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; }, real = rows.filter((r) => /^KX(GOLD|SILVER|WTI|BRENT)/.test(r.ticker || "") && (num(r.total_traded_dollars) || num(r.realized_pnl_dollars))), cost = real.reduce((a, r) => a + num(r.total_traded_dollars), 0), pnl = real.reduce((a, r) => a + num(r.realized_pnl_dollars) - num(r.fees_paid_dollars), 0), bt = t0 ? A.filter((g) => g.isC && g.close >= t0) : [], btM = bt.length ? bt.reduce((a, g) => a + g.r, 0) / bt.length : null;
      console.log("IDEAS-COMMREAL " + JSON.stringify({ firstRealOrder: t0 ? new Date(t0 * 1000).toISOString() : null, realSettled: real.length, realWins: real.filter((r) => num(r.realized_pnl_dollars) - num(r.fees_paid_dollars) > 0).length, realCost: +cost.toFixed(2), realPnl: +pnl.toFixed(2), realPerDollar: cost ? +(pnl / cost).toFixed(3) : null, backtestBetsSameWindow: bt.length, backtestPerDollar: btM == null ? null : +btM.toFixed(3), backtestWinRate: bt.length ? +(100 * bt.filter((g) => g.r > 0).length / bt.length).toFixed(1) : null, slip: M.slipStat && M.slipStat.n ? +(M.slipStat.sum / M.slipStat.n).toFixed(2) : null })); } catch (e) { console.log("IDEAS-COMMREAL failed " + e.message); }
    console.log("IDEAS-DONE");
  } catch (e) { console.log("IDEAS failed " + e.message); } }, 390000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "botaudit-v1.done"); const t = setTimeout(async () => { // one-time, read-only: every followed bot's profit over the last year / 180 / 90 / 30 days with a walk-forward check, plus the real slippage the live engines measured. Logs BOTAUDIT lines; places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const Lc = liveFor(ow.uid), Mc = liveFor(ow.uid, "comm"), S = Lc.state, M = Mc.state, skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), now = Date.now() / 1000, cache = {}, byBot = {}, rows = [];
    const ids = [...new Set([...(S.botIds || []), ...(M.botIds || [])])];
    console.log("BOTAUDIT-SLIP " + JSON.stringify({ assumedCents: 2, crypto: { setting: S.slip, avg: S.slipStat && S.slipStat.n ? +(S.slipStat.sum / S.slipStat.n).toFixed(2) : null, contracts: S.slipStat ? S.slipStat.n : 0, by: Object.fromEntries(Object.entries((S.slipStat || {}).by || {}).map(([k, v]) => [k, { n: v.n, avg: v.n ? +(v.sum / v.n).toFixed(2) : null }])) }, comm: { setting: M.slip, avg: M.slipStat && M.slipStat.n ? +(M.slipStat.sum / M.slipStat.n).toFixed(2) : null, contracts: M.slipStat ? M.slipStat.n : 0, by: Object.fromEntries(Object.entries((M.slipStat || {}).by || {}).map(([k, v]) => [k, { n: v.n, avg: v.n ? +(v.sum / v.n).toFixed(2) : null }])) } }));
    for (const id of ids) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c)), T = [];
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: skipH.size ? (cl) => skipH.has(hourET(cl * 1000)) : undefined, onTrade: (cl, pnl, cost, k0, side, rp) => { if (cost > 0) T.push({ close: cl, r: rp / cost }); } }); } catch {} byBot[id] = T; if (T.length >= 20) rows.push(botRow(id, coin, T, now, 5)); await new Promise((r) => setImmediate(r)); }
    rows.sort((a, b) => a.p90 - b.p90); console.log("BOTAUDIT-ROWS " + JSON.stringify({ bet: 5, note: "per bot, not de-duplicated across bots; q = profit by 90-day block oldest to newest", rows }));
    console.log("BOTAUDIT-WALK " + JSON.stringify(botWalk(byBot, now, 5))); console.log("BOTAUDIT-DONE");
  } catch (e) { console.log("BOTAUDIT failed " + e.message); } }, 300000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "dow-v1.done"); const t = setTimeout(async () => { // one-time, read-only: profit by weekday for the followed bots (crypto and commodities), fees and slippage in. Logs DOW lines; places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, M = liveFor(ow.uid, "comm").state, skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), now = Date.now() / 1000, cache = {}, all = new Map();
    const ids = [...new Set([...(S.botIds || []), ...(M.botIds || [])])]; console.log("DOW-START " + JSON.stringify({ bots: ids.length }));
    for (const id of ids) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const isC = COMM_SIDE.has(coin), c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: skipH.size ? (cl) => skipH.has(hourET(cl * 1000)) : undefined, onTrade: (cl, pnl, cost, k0, side, rp) => { const k = c + ":" + cl; if (!all.has(k) && cost > 0) all.set(k, { close: cl, r: rp / cost, side: isC ? "comm" : "crypto" }); } }); } catch {} await new Promise((r) => setImmediate(r)); }
    const A = [...all.values()]; for (const [nm, from, side] of [["365", 365, null], ["180", 180, null], ["90", 90, null], ["365-crypto", 365, "crypto"], ["365-comm", 365, "comm"]]) { const tr = A.filter((t) => t.close >= now - from * 86400 && (!side || t.side === side)); if (tr.length < 20) { console.log("DOW-" + nm + " too few trades " + tr.length); continue; }
      console.log("DOW-" + nm + " " + JSON.stringify({ trades: tr.length, bet: 5, table: dowTable(tr, 5), walk: dowWalk(tr, 5), agree: dowAgree(tr, 5) })); await new Promise((r) => setImmediate(r)); }
    console.log("DOW-DONE");
  } catch (e) { console.log("DOW failed " + e.message); } }, 270000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "sizing-v2.done"); const t = setTimeout(async () => { // one-time, read-only: the followed stack's real market stream replayed with $5 flat, 2.5% and 5% of the balance (shared cash, fees and slippage in). Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), DAY = 86400, now = Date.now() / 1000, cache = {}, all = new Map(), start = +process.env.SIZING_BAL || 390;
    const settle = (id) => { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id]; return { cfg: pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin: assetFor(id) }; };
    console.log("SIZING2-START " + JSON.stringify({ bots: (S.botIds || []).length, startBalance: start, perBetNow: S.perBetCap || 0 }));
    for (const id of S.botIds || []) { const { cfg, coin } = settle(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: skipH.size ? (cl) => skipH.has(hourET(cl * 1000)) : undefined, onTrade: (cl, pnl, cost, k0, side, rp) => { const k = c + ":" + cl; if (!all.has(k) && cost > 0) all.set(k, { enter: cl - 600, close: cl, r: rp / cost }); } }); } catch {} await new Promise((r) => setImmediate(r)); }
    const rules = [["$2 flat", { usd: 2 }], ["$3 flat", { usd: 3 }], ["$4 flat", { usd: 4 }], ["$5 flat", { usd: 5 }]], etDayOf = (t) => etDay(t * 1000);
    for (const win of [365, 90, 30]) { const from = now - win * DAY, tr = [...all.values()].filter((t) => t.close >= from); if (tr.length < 20) { console.log("SIZING2-" + win + " too few trades " + tr.length); continue; }
      console.log("SIZING2-" + win + " " + JSON.stringify({ days: win, trades: tr.length, results: rules.map(([n, r]) => ({ rule: n, ...sizeSim(tr, start, r, etDayOf) })) })); await new Promise((r) => setImmediate(r)); }
    const tr365 = [...all.values()].filter((t) => t.close >= now - 365 * DAY), tr90 = [...all.values()].filter((t) => t.close >= now - 90 * DAY);
    console.log("SIZING2-RANGE " + JSON.stringify({ note: "60 random days from the last 365 / last 90, 300 draws", all365: rules.map(([n, r]) => ({ rule: n, ...sizeBoot(tr365, start, r, 300, 60, etDayOf) })), last90: rules.map(([n, r]) => ({ rule: n, ...sizeBoot(tr90, start, r, 300, 60, etDayOf) })) }));
    console.log("SIZING2-DONE");
  } catch (e) { console.log("SIZING2 failed " + e.message); } }, 240000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "pstop-v1.done"); const t = setTimeout(async () => { // one-time, read-only: what a daily profit stop of $5 to $50 would have done to the followed stack. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), per = Math.max(1, S.perBetCap || 2), DAY = 86400, now = Date.now() / 1000, cache = {}, all = new Map();
    const settle = (id) => { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id]; return { cfg: pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin: assetFor(id) }; };
    console.log("PSTOP-START " + JSON.stringify({ bots: (S.botIds || []).length, perBet: per, dailyLoss: S.dailyLossLimit || 0, profitStopNow: S.profitOn ? S.profitGoal || 0 : 0 }));
    for (const id of S.botIds || []) { const { cfg, coin } = settle(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: skipH.size ? (cl) => skipH.has(hourET(cl * 1000)) : undefined, onTrade: (cl, pnl) => { const k = c + ":" + cl; if (!all.has(k)) all.set(k, { enter: cl - 600, close: cl, pnl }); } }); } catch {} await new Promise((r) => setImmediate(r)); }
    const etDayOf = (t) => etDay(t * 1000), X = [0]; for (let v = 5; v <= 50; v++) X.push(v);
    for (const win of [365, 90, 30]) { const from = now - win * DAY, tr = [...all.values()].filter((t) => t.close >= from), rows = X.map((x) => { const r = profitStopSim(tr, x, 0, etDayOf); return [x, r.trades, r.pnl, r.stopDays, r.maxDrawdown]; });
      console.log("PSTOP-" + win + " " + JSON.stringify({ days: win, trades: tr.length, cols: "stop,trades,pnl,stopDays,maxDD", rows })); }
    console.log("PSTOP-DONE");
  } catch (e) { console.log("PSTOP failed " + e.message); } }, 150000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "pstop-v2.done"); const t = setTimeout(async () => { // one-time, read-only: a daily profit stop from $10 to $150 on the crypto and commodity bots together at $5 a bet (each bot's bets counted, as live), older half against newer half. Places no orders. Logs PSTOP2 lines.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, M = liveFor(ow.uid, "comm").state, skipC = new Set(S.skipCoins || []), DAY = 86400, now = Date.now() / 1000, cache = {}, all = new Map();
    for (const id of [...new Set([...(S.botIds || []), ...(M.botIds || [])])]) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: undefined, onTrade: (cl, pnl) => { const k = c + ":" + id + ":" + cl; if (!all.has(k)) all.set(k, { enter: cl - 600, close: cl, pnl }); } }); } catch {} await new Promise((r) => setImmediate(r)); }
    const etDayOf = (t) => etDay(t * 1000), X = [0, 10, 20, 30, 40, 50, 60, 70, 80, 100, 150], T = [...all.values()], mid = now - 182 * DAY, cut = now - 365 * DAY;
    const sets = [["year", T.filter((t) => t.close >= cut)], ["older half", T.filter((t) => t.close >= cut && t.close < mid)], ["newer half", T.filter((t) => t.close >= mid)], ["last 90 days", T.filter((t) => t.close >= now - 90 * DAY)]];
    console.log("PSTOP2-START " + JSON.stringify({ bets: T.length, note: "each bot's bet counted; $5 flat; fees and 2c slippage in the backtest; cols stop,trades,pnl,stopDays,worstDay,maxDD" }));
    for (const [nm, tr] of sets) { if (tr.length < 50) continue; console.log("PSTOP2-DAYS " + JSON.stringify({ set: nm, ...dayStats(tr, [10, 20, 30, 50, 70, 100], etDayOf) })); console.log("PSTOP2-" + nm.replace(/ /g, "_") + " " + JSON.stringify({ trades: tr.length, rows: X.map((x) => { const r = profitStopSim(tr, x, 0, etDayOf); return [x, r.trades, r.pnl, r.stopDays, r.worstDay, r.maxDrawdown]; }) })); await new Promise((r) => setImmediate(r)); }
    console.log("PSTOP2-DONE");
  } catch (e) { console.log("PSTOP2 failed " + e.message); } }, 200000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "size-v1.done"); const t = setTimeout(async () => { // one-time, read-only: the same crypto and commodity bots at $5, $7.50 and $10 a bet over the past year (each bot's bets counted, as live). Places no orders. Logs SIZE lines.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, M = liveFor(ow.uid, "comm").state, skipC = new Set(S.skipCoins || []), DAY = 86400, now = Date.now() / 1000, cache = {}, SZ = [5, 7.5, 10], T = { 5: [], 7.5: [], 10: [] }, etDayOf = (x) => etDay(x * 1000);
    for (const id of [...new Set([...(S.botIds || []), ...(M.botIds || [])])]) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || skipC.has(coin)) continue; const isC = COMM_SIDE.has(coin), c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c));
      for (const z of SZ) { try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: z, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: undefined, onTrade: (cl, pnl, cost, k0, side, rp, n) => { T[z].push({ enter: cl - 600, close: cl, pnl, n: Number(n) || 0, m: isC ? "commodities" : "crypto" }); } }); } catch {} await new Promise((r) => setImmediate(r)); } }
    const win = { year: (x) => x.close >= now - 365 * DAY, "older half": (x) => x.close >= now - 365 * DAY && x.close < now - 182 * DAY, "newer half": (x) => x.close >= now - 182 * DAY, "last 90 days": (x) => x.close >= now - 90 * DAY }, r2 = (x) => Math.round(x * 100) / 100;
    for (const z of SZ) for (const [wn, f] of Object.entries(win)) for (const mk of ["all", "crypto", "commodities"]) { const tr = T[z].filter((x) => f(x) && (mk === "all" || x.m === mk)); if (!tr.length) continue; const r = profitStopSim(tr, 0, 0, etDayOf), by = {}; for (const x of tr) { const d = etDayOf(x.close); by[d] = (by[d] || 0) + x.pnl; } const dv = Object.values(by), cn = tr.reduce((a, x) => a + x.n, 0) / tr.length;
      console.log("SIZE " + JSON.stringify({ bet: z, window: wn, market: mk, bets: tr.length, pnl: r2(r.pnl), worstDay: r2(Math.min(...dv)), bestDay: r2(Math.max(...dv)), daysBelowNeg60: dv.filter((v) => v <= -60).length, maxDrop: r2(r.maxDrawdown), avgContracts: r2(cn), extraSlip05: z > 5 ? r2(-tr.reduce((a, x) => a + x.n, 0) * 0.005) : 0, extraSlip10: z > 5 ? r2(-tr.reduce((a, x) => a + x.n, 0) * 0.01) : 0 })); }
    console.log("SIZE-DONE");
  } catch (e) { console.log("SIZE failed " + e.message); } }, 200000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "commsettings-v1.done"); const t = setTimeout(async () => { // one-time, read only: every live setting on and off in every combination on the commodity bots (COMMSET-* lines in the log)
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const cs = await import("./commstudy.js"), per = 5, cache = {}, t0 = Date.now(), pool = { A: new Map(), B: new Map() }, sellP = { A: new Map(), B: new Map() }, S = liveFor(ow.uid, "comm").state;
    const base = (cfg, c, tp, onT) => backtest(cache[c] || (cache[c] = samplesWith(c)), { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: tp, _xslip: tp ? 0 : undefined, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, onTrade: onT });
    const feed = async (name, id, cfg, c) => { const mk = (tp, map) => base(cfg, c, tp, (cl, pnl, cost, k, side, pc, n, win) => { const key = c + ":" + id + ":" + cl; if (!map.has(key)) map.set(key, cs.mkTrade(c, id, cl, k, cost, pc, win)); }); try { mk(0, pool[name]); mk(99, sellP[name]); } catch {} await new Promise((r) => setImmediate(r)); };
    for (const id of S.botIds || []) { const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : null, coin = assetFor(id); if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner") || !COMM_SW.includes(coin) || !hist.coinOk(coin)) continue; await feed("A", id, cfg, coin); }
    for (const c of COMM_SW) { if (!hist.coinOk(c) || (hist.samplesFor(c) || []).length < 200) continue; for (const k of Object.keys(KINDS).filter((x) => !["learner", "flip", "combo"].includes(x) && !(KINDS[x] && KINDS[x].admin) && DEF[x])) { if (Date.now() - t0 > 12 * 60000) break; await feed("B", "g_" + k, { kinds: [k], minutes: [6, 5, 4], kp: { [k]: { ...DEF[k] } }, sides: "both" }, c); } }
    const info = {}; for (const c of COMM_SW) info[c] = (hist.samplesFor(c) || []).length; console.log("COMMSET-START " + JSON.stringify({ perBet: per, samples: info, tradesA: pool.A.size, tradesB: pool.B.size, secs: Math.round((Date.now() - t0) / 1000) }));
    const run = async (label, hold, sell, extra) => { if (hold.length < 30) { console.log("COMMSET-" + label + " " + JSON.stringify({ trades: hold.length, note: "too few trades" })); return; } const cl = hold.map((x) => x.close).sort((a, b) => a - b), cut = cl[Math.floor(cl.length / 2)], f = await cs.factorial(hold, sell, per, cut, extra); console.log("COMMSET-" + label + " " + JSON.stringify({ trades: hold.length, from: new Date(cl[0] * 1000).toISOString().slice(0, 10), to: new Date(cl[cl.length - 1] * 1000).toISOString().slice(0, 10), extraSlip: extra, ...f })); };
    for (const nm of ["A", "B"]) { let H = [...pool[nm].values()]; if (H.length > 30000) { const m = Math.ceil(H.length / 30000); H = H.filter((x, i) => (Math.floor(x.close / 900) + x.bot.length) % m === 0); } const Sx = H.map((h) => sellP[nm].get(h.coin + ":" + (h.bot) + ":" + h.close) || h);
      await run(nm + "-ALL-x0", H, Sx, 0); await run(nm + "-ALL-x2", H, Sx, 2);
      for (const c of COMM_SW) { const hc = H.filter((x) => x.coin === c); await run(nm + "-" + c + "-x0", hc, hc.map((h) => sellP[nm].get(h.coin + ":" + h.bot + ":" + h.close) || h), 0); }
      if (H.length >= 30) { const cl = H.map((x) => x.close).sort((a, b) => a - b), cut = cl[Math.floor(cl.length / 2)]; console.log("COMMSET-" + nm + "-SLIP " + JSON.stringify(cs.slipTable(H, per, cut))); console.log("COMMSET-" + nm + "-SIZE " + JSON.stringify(cs.sizeTable(H, cut))); } }
    console.log("COMMSET-DONE " + Math.round((Date.now() - t0) / 1000) + "s");
  } catch (e) { console.log("COMMSET failed " + (e.stack || e.message).slice(0, 400)); } }, Number(process.env.COMMSET_DELAY) || 200000); if (t.unref) t.unref(); }
const rainBestFile = () => path.join(process.env.DATA_DIR || "./data", "weatherhist", "best-rain.json"), rainSw = { running: false, pct: 0, error: null };
const loadRainBest = () => { try { return JSON.parse(fs.readFileSync(rainBestFile(), "utf8")); } catch { return null; } };
app.get("/api/rain/bt", users.requireUser, (req, res) => res.json({ info: rbt.rainInfo(), dl: rbt.rainState, sw: rainSw, defaults: rbt.RAIN_DEFAULTS, best: loadRainBest() }));
app.post("/api/rain/bt/download", users.requireOwner, (req, res) => { rbt.rainDownload(60); res.json({ info: rbt.rainInfo(), dl: rbt.rainState }); });
app.post("/api/rain/bt/run", users.requireUser, express.json(), (req, res) => { try { if (!rbt.rainInfo().total) return res.json({ error: "Download the history first." }); res.json({ result: rbt.rainSimulate(rbt.loadRain(), (req.body || {}).params || {}) }); } catch (e) { res.status(500).json({ error: String(e.message).slice(0, 100) }); } });
app.post("/api/rain/bt/best", users.requireUser, express.json(), (req, res) => { const cs = (req.body || {}).cities; if (!rbt.rainInfo().total) return res.json({ error: "Download the history first." }); if (rainSw.running) return res.json({ error: "A search is already running." }); Object.assign(rainSw, { running: true, pct: 0, error: null }); (async () => { try { const r = await rbt.rainSweep(rbt.loadRain(), 25, (p) => { rainSw.pct = p; }, undefined, Array.isArray(cs) ? cs : null); try { fs.mkdirSync(path.dirname(rainBestFile()), { recursive: true }); fs.writeFileSync(rainBestFile(), JSON.stringify(r)); } catch {} } catch (e) { rainSw.error = String(e.message).slice(0, 100); } finally { rainSw.running = false; rainSw.pct = 100; } })(); res.json({ sw: rainSw }); });
app.get("/api/weather/bt", users.requireUser, (req, res) => { const k = wxKind(req); res.json({ info: wbt.histInfo(k.list), dl: wbt.dlState, defaults: wbt.DEFAULTS, best: wbt.loadBest(k.tag), kind: k.low ? "low" : "high" }); });
app.post("/api/weather/bt/download", users.requireOwner, (req, res) => { const k = wxKind(req); wbt.download(Math.min(120, Math.max(7, Number((req.body || {}).days) || 45)), k.list, k.low); res.json({ info: wbt.histInfo(k.list), dl: wbt.dlState }); });
app.post("/api/weather/bt/run", users.requireUser, (req, res) => { try { const k = wxKind(req), d = wbt.loadAll(k.list); if (!wbt.histInfo(k.list).total) return res.json({ error: "Download the history first." }); res.json({ result: wbt.simulate(d, (req.body || {}).params || {}, null, k.list) }); } catch (e) { res.status(500).json({ error: String(e.message).slice(0, 100) }); } });
let wxSweeping = false;
app.post("/api/weather/bt/best", users.requireUser, async (req, res) => { try { const k = wxKind(req); if (!wbt.histInfo(k.list).total) return res.json({ error: "Download the history first." }); if (wxSweeping) return res.json({ error: "A search is already running." }); wxSweeping = true; try { res.json({ best: await wbt.sweepFull(wbt.loadAll(k.list), 25, undefined, undefined, k.list, k.tag) }); } finally { wxSweeping = false; } } catch (e) { res.status(500).json({ error: String(e.message).slice(0, 100) }); } });
app.post("/api/weather/config", users.requireUser, express.json(), (req, res) => { const e = wxArmCheck(req.uid, req.body); if (e) return res.json({ error: e }); wxEnsure(req.uid); res.json(wxFor(req.uid).config(req.body || {})); });
import { createCopy } from "./copy.js";
const copyT = createCopy({ liveFor }); copyT.start();
const cw = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (e) { res.status(400).json({ error: String(e.message || e) }); } };
app.get("/api/admin/copy", users.requireOwner, cw((req) => copyT.state(req.uid)));
app.post("/api/admin/copy/follow", users.requireOwner, cw(async (req) => { await copyT.follow(req.uid, (req.body || {}).nick); return copyT.state(req.uid); }));
app.post("/api/admin/copy/unfollow", users.requireOwner, cw((req) => { copyT.unfollow(req.uid, (req.body || {}).nick); return copyT.state(req.uid); }));
app.post("/api/admin/copy/config", users.requireOwner, cw((req) => { copyT.config(req.uid, (req.body || {}).nick, req.body || {}); return copyT.state(req.uid); }));
app.post("/api/admin/copy/on", users.requireOwner, cw((req) => { copyT.setOn(req.uid, (req.body || {}).on); return copyT.state(req.uid); }));
app.post("/api/admin/copy/refresh", users.requireOwner, cw(async (req) => { await copyT.refresh(req.uid, (req.body || {}).nick); return copyT.state(req.uid); }));
app.get("/api/admin/copy/probe", users.requireOwner, cw((req) => copyT.probe(String(req.query.nick || ""))));

const liveBots = (uid) => [
  ...Object.keys(botmod.PRESETS).map((id) => ({ id, label: botmod.PRESETS[id].label || id, coin: assetFor(id) })),
  ...(uid ? [{ id: ensureCustom(uid), label: "My Custom bot", coin: assetFor(customIid(uid)) }, ...saved.filter((m) => savedOwned(m, uid)).map((m) => ({ id: m.id, label: "Saved: " + m.name, coin: assetFor(m.id) }))] : []), // everyone may follow their own Custom and saved bots; arming still needs a subscription
];
const followable = (uid, id) => !!botmod.PRESETS[id] || (!!uid && (id === customIid(uid) || saved.some((m) => m.id === id && savedOwned(m, uid))));
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(409).json({ error: String(e.message || e).slice(0, 200) }); } };
// ---- Live combo bet (admin): ask Kalshi market makers for a price on the picked combo, then buy it if the owner confirms ----
let comboCollName = null; const comboPending = new Map();
const comboSend = (uid) => { const k = users.getKalshiKey(uid); if (!k) throw new Error("Add your Kalshi key first."); return (m, p, b) => kalshiSend(m, p, b, { id: k.id, pem: k.pem }); };
async function comboCollFind(send) {
  if (comboCollName) return comboCollName;
  const j = await send("GET", "/multivariate_event_collections?limit=200"), list = j.multivariate_contracts || j.collections || j.multivariate_event_collections || [];
  const pick = list.find((c) => /^KXMVECROSSCATEGORY(-SHARD\d+)?-R$/.test(c.collection_ticker || c.ticker || "") && Number(c.allowed_leg_misses || 0) === 0 && /15M/.test(JSON.stringify(c)));
  if (!pick) throw new Error("Kalshi has no combo for these markets right now.");
  return (comboCollName = pick.collection_ticker || pick.ticker);
}
let comboLastQ = 0;
async function comboDoQuote(uid, legsIn, dollarsIn) {
  { const gap = comboLastQ + 1500 - Date.now(); comboLastQ = Math.max(Date.now(), comboLastQ) + (gap > 0 ? 1500 : 0); if (gap > 0) await new Promise((r) => setTimeout(r, gap)); }
  const legs = (Array.isArray(legsIn) ? legsIn : []).filter((l) => l && ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(l.coin) && ["yes", "no"].includes(l.side)).slice(0, 6), dollars = Math.max(1, Math.min(50, Number(dollarsIn) || 5));
  if (legs.length < 2 || new Set(legs.map((l) => l.coin)).size !== legs.length) throw new Error("Pick 2 or more different markets.");
  const send = comboSend(uid), coll = await comboCollFind(send), sel = [], mult = []; let minSecs = 9999;
  for (const l of legs) {
    const d = chartData(l.coin, { trace: false }), m = d && d.market; if (!m || !(m.secondsLeft >= 45)) throw new Error(l.coin + " closes too soon to bet.");
    const px = l.side === "yes" ? m.yes : m.no; if (px == null) throw new Error(l.coin + " has no price right now.");
    minSecs = Math.min(minSecs, m.secondsLeft); mult.push(px / 100); const mk = (await send("GET", "/markets/" + encodeURIComponent(m.ticker))).market || {}; sel.push({ market_ticker: m.ticker, event_ticker: mk.event_ticker, side: l.side });
  }
  const multP = mult.reduce((a, x) => a * x, 1), contracts = Math.max(1, Math.floor(dollars / Math.max(0.05, multP)));
  const cr = await send("POST", "/multivariate_event_collections/" + encodeURIComponent(coll), { selected_markets: sel, with_market_payload: false });
  const clearRfqs = async () => { for (const [tk, v] of [...comboPending]) if (v.uid === uid) { comboPending.delete(tk); try { await send("DELETE", "/communications/rfqs/" + encodeURIComponent(tk)); } catch {} } try { const l = await send("GET", "/communications/rfqs?status=open"); for (const r of l.rfqs || []) { const rid = r.id || r.rfq_id; if (rid) { try { await send("DELETE", "/communications/rfqs/" + encodeURIComponent(rid)); } catch {} } } } catch {} };
  await clearRfqs();
  let rfq = null, err = ""; for (let round = 0; round < 4 && !rfq; round++) { if (round) { if (/429|too_many/i.test(err)) await new Promise((r) => setTimeout(r, 2500 * round)); else await clearRfqs(); } for (const body of [{ market_ticker: cr.market_ticker, contracts_fp: contracts.toFixed(2), rest_remainder: false }, { market_ticker: cr.market_ticker, contracts, rest_remainder: false }]) { try { rfq = await send("POST", "/communications/rfqs", body); break; } catch (e) { err = String(e.message || e).slice(0, 160); } } }
  const id = rfq && (rfq.id || rfq.rfq_id || (rfq.rfq && rfq.rfq.id)); if (!id) throw new Error("Kalshi would not take the price request. " + err);
  let best = null;
  for (let i = 0; i < 8 && !best; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try { const q = await send("GET", "/communications/quotes?rfq_user_filter=self&rfq_id=" + encodeURIComponent(id)); for (const x of q.quotes || []) { const nb = Number(x.no_bid_dollars ?? x.no_bid), qid = x.id || x.quote_id; if (qid && Number.isFinite(nb) && nb > 0 && nb < 1 && (!best || 1 - nb < best.ask)) best = { qid, ask: 1 - nb }; } } catch {}
  }
  if (!best) { try { await send("DELETE", "/communications/rfqs/" + encodeURIComponent(id)); } catch {} throw new Error("No market maker priced it. Try again in a moment."); }
  const cost = Math.round(best.ask * contracts * 100) / 100, token = String(id);
  comboPending.set(token, { uid: uid, qid: best.qid, ask: best.ask, contracts, legs, combo: cr.market_ticker, exp: Date.now() + 20000, closeAt: Date.now() + minSecs * 1000 });
  setTimeout(async () => { if (comboPending.has(token)) { comboPending.delete(token); try { await send("DELETE", "/communications/rfqs/" + encodeURIComponent(token)); } catch {} } }, 23000);
  return ({ token, askCents: Math.round(best.ask * 1000) / 10, multCents: Math.round(multP * 1000) / 10, extraPct: Math.round((best.ask / multP - 1) * 1000) / 10, contracts, cost, payout: contracts, secs: 20, mult: multP, closeAt: Date.now() + minSecs * 1000 });

}
async function comboDoBet(uid, token) {
  const t = String(token || ""), q = comboPending.get(t); comboPending.delete(t);
  if (!q || q.uid !== uid) throw new Error("That price is gone. Get a new one.");
  const send = comboSend(uid);
  if (Date.now() > q.exp) { try { await send("DELETE", "/communications/rfqs/" + encodeURIComponent(t)); } catch {} throw new Error("That price timed out. Get a new one."); }
  let done = false, err = "";
  for (const ep of ["/communications/rfqs/" + encodeURIComponent(t) + "/quotes/" + encodeURIComponent(q.qid) + "/accept", "/communications/quotes/" + encodeURIComponent(q.qid) + "/accept"]) { try { await send("PUT", ep, { accepted_side: "no" }); done = true; err = ""; break; } catch (e) { err = String(e.message || e).slice(0, 160); } }
  const rec = { t: Date.now(), legs: q.legs.map((l) => l.coin + ":" + l.side), closeAt: q.closeAt, cost: Math.round(q.ask * q.contracts * 100) / 100, combo: q.combo, askCents: Math.round(q.ask * 1000) / 10, contracts: q.contracts, ok: done, err };
  console.log("COMBO-BET " + JSON.stringify(rec)); try { fs.appendFileSync(path.join(process.env.DATA_DIR || "./data", "combo-bets.jsonl"), JSON.stringify(rec) + "\n"); } catch {}
  if (!done) throw new Error("Kalshi did not accept: " + err);
  return ({ ok: true, contracts: q.contracts, cost: Math.round(q.ask * q.contracts * 100) / 100, combo: q.combo, closeAt: q.closeAt, legs: rec.legs });

}
app.post("/api/admin/kcombo/quote", users.requireOwner, wrap(async (req, res) => { const b = req.body || {}; res.json(await comboDoQuote(req.uid, b.legs, b.dollars)); }));
app.post("/api/admin/kcombo/bet", users.requireOwner, wrap(async (req, res) => { res.json(await comboDoBet(req.uid, (req.body || {}).token)); }));
// ---- Combo bots (admin): saved rules from the combo back test that bet in the last minutes of each window, on paper or with real money ----
const CBOT_FILE = () => path.join(process.env.DATA_DIR || "./data", "combo-bots.json");
// Kalshi charges a fee on every real fill (about 0.7 cents on a 98c contract, more near 50c). Real combo bets were recorded without it, which made every live combo bot look a little better than it is.
const cbFee = (n, costUsd) => (n > 0 && costUsd > 0 && costUsd / n < 1 ? Math.round(n * strat.feeC(costUsd / n * 100) * 100) / 10000 : 0); // dollars, to 4 decimals like Kalshi
let cbots = null; const cbLoad = () => { if (!cbots) { try { cbots = JSON.parse(fs.readFileSync(CBOT_FILE(), "utf8")); } catch { cbots = []; }
  let fixed = 0; for (const b of cbots) for (const x of b.bets || []) if (x.mode === "live" && x.status === "done" && x.fee === undefined && Number.isFinite(x.pnl)) { x.fee = cbFee(Number(x.contracts), Number(x.cost)); x.pnl = Math.round((x.pnl - x.fee) * 10000) / 10000; fixed++; } // one time: take the fee off the bets already settled
  if (fixed) { console.log("COMBO-FEES applied to " + fixed + " settled live bets"); try { fs.writeFileSync(CBOT_FILE(), JSON.stringify(cbots)); } catch {} } }
  return cbots; };
const cbSave = () => { try { fs.writeFileSync(CBOT_FILE(), JSON.stringify(cbots)); } catch {} };
const cbClean = (r) => { const num = (v, d, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d)); let kmin = Math.round(num(r.kmin, 2, 1, 14)), kmax = Math.round(num(r.kmax, 4, 1, 14)); if (kmin > kmax) [kmin, kmax] = [kmax, kmin]; return { coins: (Array.isArray(r.coins) ? r.coins : []).filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)), n: Math.round(num(r.n, 3, 2, 6)), kmin, kmax, minLeg: num(r.minLeg, 85, 50, 99), minCombo: num(r.minCombo, 0, 0, 99), markup: num(r.markup, 0, 0, 100), bet: num(r.bet, 10, 1, 1000), mode: r.mode === "all" ? "all" : "top", maxCombos: Math.round(num(r.maxCombos, 5, 1, 20)) }; };
{ const flag = path.join(process.env.DATA_DIR || "./data", "claudebot2.done"); setTimeout(() => { try { if (fs.existsSync(flag)) return; const L = cbLoad(); if (!L.some((b) => b.name === "claude bot 2")) { const ref = L.find((b) => b.mode === "live") || L[0]; if (ref) { L.push({ id: "cb" + Date.now().toString(36), uid: ref.uid, name: "claude bot 2", mode: "live", on: false, rule: cbClean({ coins: ["BTC", "ETH", "SOL", "XRP"], n: 4, kmin: 5, kmax: 14, minLeg: 85, minCombo: 70, markup: 3, bet: 1, mode: "top", maxCombos: 1 }), maxExtra: ref.maxExtra != null ? ref.maxExtra : 3, dailyCap: ref.dailyCap || 20, created: Date.now(), bets: [], fired: {}, spent: {}, skips: 0 }); cbSave(); console.log("CLAUDEBOT2 created (off)"); } } fs.writeFileSync(flag, "1"); } catch (e) { console.log("CLAUDEBOT2 failed " + e.message); } }, 20000); } // one time: add the best-proven combo rule as a live combo bot that starts switched off at $1
{ const flag = path.join(process.env.DATA_DIR || "./data", "stackbest-v1.done"); const t = setTimeout(async () => { // one-time, read-only: the best 3-bot stacks of Bitcoin and Ethereum bots, picked on the older 200 days and proven on the newest 100. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, per = 10, DAY = 86400, now = Date.now() / 1000, cut = now - 100 * DAY, t0 = Date.now(), r1 = (x) => Math.round(x * 10) / 10, HC = 4;
    const pool = []; for (const id of Object.keys(botmod.PRESETS)) pool.push({ id, cfg: botmod.PRESETS[id].cfg, coin: botmod.PRESETS[id].asset || assetFor(id), name: botmod.PRESETS[id].name || id }); for (const m of saved) if (m.tester && (!m.uid || m.uid === ow.uid || users.isOwner(m.uid))) pool.push({ id: m.id, cfg: m.tester, coin: m.tester.coin, name: m.name || m.id });
    const cache = {}, bots = []; for (const p of pool) { if (Date.now() - t0 > 9 * 60000) break; if (!p.cfg || !(p.cfg.kinds || []).length || p.cfg.kinds.includes("learner")) continue; const c = hist.coinOk(p.coin) ? p.coin : null; if (c !== "BTC" && c !== "ETH") continue; const smp = cache[c] || (cache[c] = samplesWith(c)), m = new Map(); let n = 0;
      try { backtest(smp, { ...p.cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, onTrade: (cl, pnl, cost) => { const k = c + ":" + cl; if (!m.has(k)) { m.set(k, [cl, pnl, cost]); n++; } } }); } catch { continue; }
      { let sp = 0, sc = 0, sn = 0; for (const q of m.values()) if (q[0] < cut) { sn++; sp += q[1]; sc += q[2] > 0 ? q[2] : per; } if (sn >= 80 && sp > 0 && sc > 0) bots.push({ id: p.id, name: p.name, coin: c, m, n }); } if (process.memoryUsage().heapUsed > 1.1e9) break; await new Promise((r) => setImmediate(r)); }
    const ev = (list, from, to) => { const seen = new Set(); let n = 0, w = 0, pnl = 0, cost = 0; for (const b of list) for (const [k, q] of b.m) { if (q[0] < from || q[0] >= to || seen.has(k)) continue; seen.add(k); n++; pnl += q[1]; cost += q[2] > 0 ? q[2] : per; if (q[1] > 0) w++; } return { n, win: n ? r1(w / n * 100) : null, roi: cost ? r1(pnl / cost * 100) : null, pnl: Math.round(pnl) }; };
    const single = bots.map((b) => ({ b, sel: ev([b], 0, cut), hold: ev([b], cut, 1e12) })).filter((x) => x.sel.n >= 80 && x.sel.roi > 0).sort((a, b) => b.sel.roi - a.sel.roi); console.log("STACKBEST-0 " + JSON.stringify({ pool: pool.length, btcEthBots: bots.length, positiveOnSelection: single.length, per, cutDaysAgo: 100 }));
    const top = single.slice(0, 22).map((x) => x.b), res = []; let tested = 0;
    for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) for (let k = j + 1; k < top.length; k++) { const L = [top[i], top[j], top[k]]; if (new Set(L.map((b) => b.coin)).size < 2) continue; const sel = ev(L, 0, cut); tested++; if (sel.n >= 150 && sel.roi > 0) res.push({ L, sel }); if (tested % 100 === 0) await new Promise((r) => setImmediate(r)); }
    res.sort((a, b) => b.sel.roi - a.sel.roi); const hold = res.map((r) => ev(r.L, cut, 1e12)), avgHold = hold.length ? r1(hold.reduce((q, h) => q + (h.roi || 0), 0) / hold.length) : null, avgSel = res.length ? r1(res.reduce((q, r) => q + r.sel.roi, 0) / res.length) : null;
    console.log("STACKBEST-BASE " + JSON.stringify({ stacksTested: tested, qualifying: res.length, avgSelRoi: avgSel, avgHoldRoi: avgHold, pctHoldPositive: hold.length ? r1(hold.filter((h) => h.roi > 0).length / hold.length * 100) : null }));
    const pick = [], used = new Set(); for (let i = 0; i < res.length && pick.length < 3; i++) { const key = res[i].L.map((b) => b.id).sort().join("|"), overlap = pick.some((p) => res[i].L.filter((b) => p.L.includes(b)).length >= 2); if (used.has(key) || overlap || (hold[i].n < 60)) continue; used.add(key); pick.push({ ...res[i], hold: hold[i], idx: i }); }
    for (const [n, p] of pick.entries()) console.log("STACKBEST-PICK-" + (n + 1) + " " + JSON.stringify({ bots: p.L.map((b) => b.coin + " " + b.name + " [" + b.id + "]"), selection: p.sel, holdout: p.hold, d30: ev(p.L, now - 30 * DAY, 1e12), d60: ev(p.L, now - 60 * DAY, 1e12), d90: ev(p.L, now - 90 * DAY, 1e12), d180: ev(p.L, now - 180 * DAY, 1e12), expectedRealRoi: r1((p.hold.roi || 0) - HC) }));
    console.log("STACKBEST-CUR " + JSON.stringify({ current: bots.filter((b) => (S.botIds || []).includes(b.id)).map((b) => b.name), sel: ev(bots.filter((b) => (S.botIds || []).includes(b.id)), 0, cut), hold: ev(bots.filter((b) => (S.botIds || []).includes(b.id)), cut, 1e12) }));
  } catch (e) { console.log("STACKBEST failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "btcstack-v1.done"); const t = setTimeout(async () => { // one-time, read-only: BUILD new Bitcoin stacks (3 new bots each) from every rule type, picked on the older 200 days and proven on the newest 100. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const per = 10, DAY = 86400, now = Date.now() / 1000, cut = now - 100 * DAY, t0 = Date.now(), r1 = (x) => Math.round(x * 10) / 10, HC = 4, smp = samplesWith("BTC");
    const kinds = Object.keys(KINDS).filter((k) => !["learner", "flip", "combo"].includes(k) && !(KINDS[k] && KINDS[k].admin) && DEF[k]), cands = [], seen = new Set();
    for (const k of kinds) { const d = DEF[k], vars = [{}]; if (d.lo !== undefined && d.hi !== undefined) vars.push({ lo: Math.min(d.lo + 10, 90) }, { hi: Math.max(d.hi - 10, 10) }, { lo: Math.min(d.lo + 10, 90), hi: Math.max(d.hi - 10, 10) }, { lo: Math.min(d.lo + 20, 90) }); for (const v of vars) for (const sd of ["both", "yes", "no"]) for (let m = 1; m <= 14; m++) { const cfg = { kinds: [k], minutes: [m], kp: { [k]: { ...d, ...v } }, sides: sd }, key = JSON.stringify([k, v, m, sd]); if (!seen.has(key)) { seen.add(key); cands.push({ cfg, k, v, m, sd }); } } }
    let seed = 5; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296; for (let i = cands.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [cands[i], cands[j]] = [cands[j], cands[i]]; }
    const ev = (list, from, to) => { const sn = new Set(); let n = 0, w = 0, pnl = 0, cost = 0; for (const b of list) for (const [cl, q] of b.tr) { if (q[0] < from || q[0] >= to || sn.has(cl)) continue; sn.add(cl); n++; pnl += q[1]; cost += q[2] > 0 ? q[2] : per; if (q[1] > 0) w++; } return { n, win: n ? r1(w / n * 100) : null, roi: cost ? r1(pnl / cost * 100) : null, pnl: Math.round(pnl) }; };
    const rows = []; let tested = 0; for (const x of cands) { if (Date.now() - t0 > 11 * 60000) break; const tr = new Map(); try { backtest(smp, { ...x.cfg, coin: "BTC", days: 400, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, onTrade: (cl, pnl, cost) => { if (!tr.has(cl)) tr.set(cl, [cl, pnl, cost]); } }); } catch { continue; } tested++; const b = { x, tr }, sel = ev([b], 0, cut); if (sel.n >= 80 && sel.roi > 0.5) { b.sel = sel; rows.push(b); } if (tested % 5 === 0) { await new Promise((r) => setImmediate(r)); if (process.memoryUsage().heapUsed > 1.1e9) break; } }
    console.log("BTCSTACK-0 " + JSON.stringify({ candidates: cands.length, tested, positiveOnSelection: rows.length, per, cutDaysAgo: 100 }));
    const nm = (b) => ({ kind: b.x.k, label: KINDS[b.x.k].label, kp: b.x.cfg.kp, minutes: b.x.m, sides: b.x.sd }); rows.sort((a, b) => b.sel.roi - a.sel.roi); const pool = rows.slice(0, 120), used = new Set(), stacks = [];
    for (let s3 = 0; s3 < 3; s3++) { const L = []; for (let step = 0; step < 3; step++) { let best = null, bs = null; for (const b of pool) { if (L.includes(b) || used.has(b.x.k + "|" + b.x.m)) continue; const e = ev([...L, b], 0, cut); if (e.roi < 0.5) continue; if (L.length && e.pnl <= ev(L, 0, cut).pnl) continue; if (!best || e.pnl > bs.pnl) { best = b; bs = e; } } if (!best) break; L.push(best); } if (!L.length) break; for (const b of L) used.add(b.x.k + "|" + b.x.m); stacks.push(L); await new Promise((r) => setImmediate(r)); }
    stacks.forEach((L, i) => console.log("BTCSTACK-" + (i + 1) + " " + JSON.stringify({ bots: L.map(nm), selection: ev(L, 0, cut), holdout: ev(L, cut, 1e12), d30: ev(L, now - 30 * DAY, 1e12), d60: ev(L, now - 60 * DAY, 1e12), d90: ev(L, now - 90 * DAY, 1e12), d180: ev(L, now - 180 * DAY, 1e12), expectedRealRoi: r1((ev(L, cut, 1e12).roi || 0) - HC), singles: L.map((b) => ({ sel: ev([b], 0, cut), hold: ev([b], cut, 1e12) })) })));
    console.log("BTCSTACK-DONE " + JSON.stringify({ secs: Math.round((Date.now() - t0) / 1000), avgSingleHold: rows.length ? r1(rows.slice(0, 120).reduce((a, b) => a + (ev([b], cut, 1e12).roi || 0), 0) / Math.min(120, rows.length)) : null }));
  } catch (e) { console.log("BTCSTACK failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "edgescan-v1.done"); const t = setTimeout(async () => { // one-time, read-only: a wide scan for different kinds of edge (price calibration, model value, volatility, hour of day, cross-coin lead, previous window) over every coin's saved history. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const t0 = Date.now(), r1 = (x) => Math.round(x * 10) / 10, r2 = (x) => Math.round(x * 100) / 100, coins = Object.keys(hist.COINS).filter((c) => hist.coinOk(c) && hist.samplesFor(c).length > 500), A = new Map(), SL = 1;
    const btcBy = new Map(); for (const x of samplesWith("BTC")) btcBy.set(x.close, x);
    const add = (key, coin, half, cost, win) => { const pnl = (win ? 100 : 0) - cost; let a = A.get(key); if (!a) A.set(key, a = { n: 0, s: 0, s2: 0, c: 0, w: 0, h: [{ n: 0, s: 0, c: 0 }, { n: 0, s: 0, c: 0 }], by: {} }); a.n++; a.s += pnl; a.s2 += pnl * pnl; a.c += cost; if (win) a.w++; const h = a.h[half]; h.n++; h.s += pnl; h.c += cost; const b = a.by[coin] || (a.by[coin] = { n: 0, s: 0, c: 0 }); b.n++; b.s += pnl; b.c += cost; };
    const bk = (x) => Math.min(19, Math.max(0, Math.floor(x / 5))), KS = [1, 2, 3, 5, 8, 11, 14], hrOf = (cl) => Math.floor((((cl * 1000 - 5 * 3600000) % 86400000) + 86400000) % 86400000 / 3600000), wdOf = (cl) => new Date(cl * 1000 - 5 * 3600000).getUTCDay();
    let seen = 0; for (const coin of coins) { const S = samplesWith(coin), sorted = S.map((x) => x.close).sort((a, b) => a - b), mid = sorted[Math.floor(sorted.length / 2)], volAvg = {}; let vsum = 0, vn = 0; const prevBy = new Map(); for (const x of S) prevBy.set(x.close, x);
      for (const x of S) { if (!x.p || !x.tg) continue; const half = x.close < mid ? 0 : 1, won = x.won, hr = hrOf(x.close), wd = wdOf(x.close), prev = prevBy.get(x.close - 900), grp = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR", "BNB"].includes(coin) ? "crypto" : "comm";
        for (const k of KS) { const py = x.p[k]; if (!(py < 100) || py < 1) continue; const q = [["yes", py], ["no", 100 - py]]; let ctx = null, vz = null; if (x.b && x.b[k] > 0) { vz = strat.volFromB(x.b, k); ctx = vz ? strat.ctxOf(x.b[k], x.tg, vz, k) : null; }
          for (const [side, pc] of q) { const ask = Math.min(99, pc + SL), cost = ask + strat.feeC(ask), win = side === "yes" ? won : !won; if (pc < 5 || pc > 97) continue;
            add("E1|" + grp + "|k" + k + "|" + side + "|px" + bk(pc) * 5, coin, half, cost, win); add("E1all|" + grp + "|k" + k + "|px" + bk(pc) * 5, coin, half, cost, win);
            if (ctx) { const fair = side === "yes" ? ctx.fair : 100 - ctx.fair, edge = fair - cost, eb = edge < 0 ? "neg" : edge < 4 ? "0-4" : edge < 8 ? "4-8" : edge < 12 ? "8-12" : edge < 18 ? "12-18" : "18+"; add("E2|" + grp + "|k" + k + "|edge" + eb, coin, half, cost, win);
              if (pc >= 80) { const dz = side === "yes" ? ctx.d : -ctx.d, zb = dz < 0.5 ? "<.5" : dz < 1 ? ".5-1" : dz < 1.5 ? "1-1.5" : dz < 2 ? "1.5-2" : "2+", vr = vz > 0 ? vz : 0; add("E3|" + grp + "|k" + k + "|fav|z" + zb, coin, half, cost, win); } }
            if (pc >= 85 && k >= 2 && k <= 8) { add("E4h|" + grp + "|hr" + hr, coin, half, cost, win); add("E4d|" + grp + "|wd" + wd, coin, half, cost, win); }
            if (pc >= 85 && k >= 2 && k <= 8 && prev && prev.won !== undefined) add("E6|" + grp + "|prev" + (prev.won ? "up" : "dn") + "|" + side, coin, half, cost, win);
            if (coin !== "BTC" && grp === "crypto" && x.b && x.b[k + 3] > 0 && x.b[k] > 0) { const bx = btcBy.get(x.close); if (bx && bx.b && bx.b[k + 3] > 0 && bx.b[k] > 0) { const rb = Math.log(bx.b[k] / bx.b[k + 3]), ra = Math.log(x.b[k] / x.b[k + 3]), sd = (vz || 0.5) * Math.sqrt(3 / 525600), lag = (rb - ra) / sd, dir = side === "yes" ? lag : -lag, lb = dir < -1 ? "against<-1" : dir < 0 ? "against" : dir < 1 ? "with" : dir < 2 ? "with1-2" : "with2+"; if (pc >= 30 && pc <= 90) add("E5|k" + k + "|btcLead|" + lb, coin, half, cost, win); } } } }
        if (++seen % 3000 === 0) await new Promise((r) => setImmediate(r)); if (Date.now() - t0 > 18 * 60000) break; }
      if (Date.now() - t0 > 18 * 60000) break; }
    const rows = []; for (const [key, a] of A) { if (a.n < 250 || key.startsWith("E1all")) continue; const mean = a.s / a.n, sd = Math.sqrt(Math.max(1e-9, a.s2 / a.n - mean * mean)), z = mean / (sd / Math.sqrt(a.n)), h0 = a.h[0], h1 = a.h[1], roi = (v) => (v.c ? r1(v.s / v.c * 100) : null), cs = Object.values(a.by).filter((v) => v.n >= 30), pos = cs.filter((v) => v.s > 0).length; rows.push({ key, n: a.n, win: r1(a.w / a.n * 100), roi: r1(a.s / a.c * 100), z: r1(z), first: roi(h0), firstN: h0.n, second: roi(h1), secondN: h1.n, coinsPos: pos + "/" + cs.length }); }
    const modules = ["E1", "E2", "E3", "E4h", "E4d", "E5", "E6"], expected = rows.filter((r) => r.z > 2.5).length, chance = r1(rows.length * 0.0062);
    console.log("EDGE-0 " + JSON.stringify({ coins, cells: A.size, cellsScored: rows.length, withZover2_5: expected, expectedByChanceAlone: chance, secs: Math.round((Date.now() - t0) / 1000) }));
    for (const m of modules) { const L = rows.filter((r) => r.key.split("|")[0] === m), good = L.filter((r) => r.roi > 0 && r.first > 0 && r.second > 0 && r.z > 2), top = [...L].sort((a, b) => b.z - a.z).slice(0, 8); console.log("EDGE-" + m + "-SUMMARY " + JSON.stringify({ cells: L.length, positiveBothHalvesZ2: good.length, avgRoi: L.length ? r1(L.reduce((q, r) => q + r.roi, 0) / L.length) : null })); console.log("EDGE-" + m + "-TOP " + JSON.stringify(top)); console.log("EDGE-" + m + "-BOTHHALVES " + JSON.stringify(good.sort((a, b) => b.z - a.z).slice(0, 10))); }
    const byCoin = {}; for (const [key, a] of A) if (key.startsWith("E1all|") && key.includes("|k3|") ) for (const [c, v] of Object.entries(a.by)) { const o = byCoin[c] || (byCoin[c] = { n: 0, s: 0, c: 0 }); o.n += v.n; o.s += v.s; o.c += v.c; } console.log("EDGE-COINS-K3 " + JSON.stringify(Object.fromEntries(Object.entries(byCoin).map(([c, v]) => [c, { n: v.n, roiAllPrices: r1(v.s / v.c * 100) }]))));
  } catch (e) { console.log("EDGE failed " + e.message); } }, 1800000); if (t.unref) t.unref(); }
// ---- Live Limit Bots (admin): bots that rest a buy order BELOW the current price and only pay if the price comes down to it (maker orders, lower fee, no crossing the spread). Paper forward test on the real live quotes; the same rule can be back tested. ----
const LBOT_FILE = () => path.join(process.env.DATA_DIR || "./data", "limit-bots.json");
let lbots = null; const lbLoad = () => { if (!lbots) { try { lbots = JSON.parse(fs.readFileSync(LBOT_FILE(), "utf8")); } catch { lbots = []; } } return lbots; };
const lbWantResult = (o, now) => { if (!(now > o.close + 3000) || botResults[o.ticker] || now - (botAsked[o.ticker] || 0) < 5000) return; botAsked[o.ticker] = now; getJson(BASE + "/markets/" + encodeURIComponent(o.ticker)).then((j) => { const r = j.market && j.market.result; if (r === "yes" || r === "no") botResults[o.ticker] = r; }).catch(() => {}); }; // ask Kalshi who won for markets a limit order was filled in
let lbDirty = false; const lbSave = () => { lbDirty = false; try { fs.writeFileSync(LBOT_FILE(), JSON.stringify(lbots || [])); } catch {} };
const lbClean = (r = {}) => { let e1 = Math.round(xsNum(r.e1, 12, 2, 14)), e2 = Math.round(xsNum(r.e2, 8, 1, 13)); if (e2 >= e1) e2 = Math.max(1, e1 - 1); return { coins: (Array.isArray(r.coins) ? r.coins : []).filter((c) => XS_COINS.includes(c)), side: ["yes", "no", "fav", "both"].includes(r.side) ? r.side : "both", e1, e2, pmin: xsNum(r.pmin, 35, 2, 98), pmax: xsNum(r.pmax, 65, 3, 99), off: xsNum(r.off, 2, 0, 20), thru: xsNum(r.thru, 1, 0, 10), gap: xsNum(r.gap, 0, 0, 50), minz: xsNum(r.minz, 0, 0, 5), mfee: xsNum(r.mfee, 25, 0, 100), bet: xsNum(r.bet, 10, 1, 1000) }; };
function lbStep(now, mkts) {
  const L = lbLoad(); let chg = false;
  for (const b of L) {
    if (b.on) for (const coin of b.rule.coins) {
      const m = mkts[coin]; if (!m || !m.ticker || !(m.close > now) || botmod.noQuote(m) || m.yesAsk == null || m.noAsk == null) continue; const R = b.rule, left = (m.close - now) / 60000;
      for (const o of b.orders) if (o.ticker === m.ticker && o.status === "open") { const a = o.side === "yes" ? m.yesAsk : m.noAsk; if (a < o.minAsk) { o.minAsk = a; chg = true; } if (left <= R.e2) { o.status = "cancelled"; chg = true; } else if (a <= o.lim - R.thru) { o.status = "filled"; o.fillT = now; o.fillMin = Math.round(left * 10) / 10; chg = true; } }
      if (left > R.e1 || left <= R.e2 || left < R.e1 - 1.5) continue;
      for (const side of ["yes", "no"]) {
        if (R.side === "yes" || R.side === "no") { if (side !== R.side) continue; } else if (R.side === "fav") { if ((side === "yes") !== (m.yesAsk >= m.noAsk)) continue; }
        if (b.orders.some((o) => o.ticker === m.ticker && o.side === side)) continue; const ask = side === "yes" ? m.yesAsk : m.noAsk; if (ask < R.pmin || ask > R.pmax) continue; const lim = ask - R.off; if (lim < 1) continue;
        if (R.gap > 0 || R.minz > 0) { const cx = strat.ctxOf(m.spot, m.target, m.vol, left); if (!cx) continue; const fairS = side === "yes" ? cx.fair : 100 - cx.fair, dz = side === "yes" ? cx.d : -cx.d; if (fairS - lim < R.gap || dz < R.minz) continue; }
        b.orders.unshift({ id: now + side, t: now, ticker: m.ticker, coin, side, lim, askAtPost: ask, minAsk: ask, close: m.close, status: b.mode === "live" ? "posting" : "open", live: b.mode === "live" || undefined }); chg = true; if (b.orders.length > 500) b.orders.length = 500;
      }
    }
    for (const o of b.orders) { // expire and settle
      if (o.status === "open" && now > o.close) { o.status = "cancelled"; chg = true; }
      if (o.status === "filled" && o.pnl === undefined) lbWantResult(o, now);
      if (!o.live && o.status === "filled" && o.pnl === undefined && now > o.close + 3000 && botResults[o.ticker]) { const R = b.rule, cost = o.lim + strat.feeC(o.lim) * (R.mfee / 100), n = Math.max(1, Math.floor(R.bet * 100 / cost)), win = botResults[o.ticker] === o.side; o.win = win; o.cost = Math.round(cost * 100) / 100; o.n = n; o.stake = Math.round(n * cost) / 100; o.pnl = Math.round(n * ((win ? 100 : 0) - cost)) / 100; o.status = "settled"; chg = true; }
    }
  }
  if (chg) lbDirty = true;
}
setInterval(() => { if (lbDirty) lbSave(); }, 10000).unref();
const lbPend = (o) => o.status === "open" || o.status === "posting" || o.status === "resting"; const lbStats = (b) => { const O = b.orders.filter((o) => o.status !== "skipped" && o.status !== "rejected"), filled = O.filter((o) => o.status === "filled" || o.status === "settled"), st = O.filter((o) => o.status === "settled"), ex = O.filter((o) => o.status === "cancelled" || o.status === "expired"), pnl = st.reduce((q, o) => q + o.pnl, 0), staked = st.reduce((q, o) => q + (o.stake || 0), 0), w = st.filter((o) => o.win).length, done = O.filter((o) => !lbPend(o)).length; return { posted: O.length, rejected: b.orders.filter((o) => o.status === "rejected").length, skipped: b.orders.filter((o) => o.status === "skipped").length, filled: filled.length, expired: ex.length, touched: ex.filter((o) => o.minAsk <= o.lim).length, fillPct: done > 0 ? Math.round(filled.length / done * 1000) / 10 : null, settled: st.length, win: st.length ? Math.round(w / st.length * 1000) / 10 : null, pnl: Math.round(pnl * 100) / 100, roi: staked ? Math.round(pnl / staked * 1000) / 10 : null }; };
const LBRISK_FILE = () => path.join(process.env.DATA_DIR || "./data", "limit-risk.json");
const lbRisk = () => { let r = {}; try { r = JSON.parse(fs.readFileSync(LBRISK_FILE(), "utf8")); } catch {} return { perBetCap: xsNum(r.perBetCap, 5, 1, 1000), maxOpen: xsNum(r.maxOpen, 25, 1, 100000), dailyLoss: xsNum(r.dailyLoss, 20, 1, 100000) }; };
const lbDay = (ms) => new Date(ms - 5 * 3600000).toISOString().slice(0, 10);
function lbLiveToday(L, now) { const td = lbDay(now); let pnl = 0, open = 0; for (const b of L) if (b.mode === "live") for (const o of b.orders) { if (o.live && o.status === "settled" && lbDay(o.close) === td) pnl += o.pnl; if (o.live && (o.status === "resting" || o.status === "filled")) open += (o.filledN || o.n || 0) * (o.avg || o.lim) / 100; } return { pnl, open }; }
let lbLiveBusy = false, lbPollAt = {};
async function lbLiveTick(now = Date.now(), sendFor = comboSend, results = botResults) {
  if (lbLiveBusy) return; lbLiveBusy = true; let chg = false;
  try {
    const L = lbLoad(), rk = lbRisk();
    for (const b of L) { if (b.mode !== "live") continue; let send; try { send = sendFor(b.uid); } catch { continue; } const R = b.rule;
      for (const o of b.orders) { if (!o.live) continue;
        const expMs = o.close - R.e2 * 60000;
        if (o.status === "posting") {
          const lt = lbLiveToday(L, now), cost = o.lim + strat.feeC(o.lim) * (R.mfee / 100), stake = Math.min(R.bet, rk.perBetCap), n = Math.max(1, Math.floor(stake * 100 / cost));
          const skip = (why) => { o.status = "skipped"; o.why = why; chg = true; };
          if (!b.on) { skip("off"); continue; } if (lt.pnl <= -rk.dailyLoss) { skip("dailyLossLimit"); continue; } if (dsHitToday()) { skip("dailyProfitStop"); continue; } if (lt.open + n * o.lim / 100 > rk.maxOpen) { skip("maxOpen"); continue; } if (expMs < now + 8000) { skip("tooLate"); continue; }
          const price = o.side === "yes" ? o.lim : 100 - o.lim, body = { ticker: o.ticker, client_order_id: ("kc_lim_" + o.ticker + "_" + o.side).slice(0, 64), side: o.side === "yes" ? "bid" : "ask", count: String(n), price: (price / 100).toFixed(2), time_in_force: "good_till_canceled", expiration_time: Math.floor(expMs / 1000), post_only: true, self_trade_prevention_type: "taker_at_cross" };
          o.status = "resting"; o.n = n; chg = true; // mark first so a slow reply is never posted twice
          try { const r = (await send("POST", "/portfolio/events/orders", body)) || {}; o.orderId = r.order_id; o.postedAt = now; o.filledN = Number(r.fill_count) || 0; console.log("LIMIT-BOT posted " + JSON.stringify({ bot: b.name, ticker: o.ticker, side: o.side, lim: o.lim, n })); }
          catch (e) { o.status = "rejected"; o.why = String(e.message || e).slice(0, 120); console.log("LIMIT-BOT rejected " + o.why); }
        } else if (o.status === "resting" && !o.orderId) { if (now > expMs + 15000) { o.status = "rejected"; o.why = "no reply from Kalshi (check the account)"; chg = true; }
        } else if (o.status === "resting" && o.orderId) {
          if (now - (lbPollAt[o.orderId] || 0) < 6000 && now < expMs + 3000) continue; lbPollAt[o.orderId] = now;
          try { const j = (await send("GET", "/portfolio/fills?ticker=" + encodeURIComponent(o.ticker) + "&order_id=" + encodeURIComponent(o.orderId) + "&limit=100")) || {}, fl = j.fills || []; let cnt = 0, val = 0, fee = 0; for (const f of fl) { const c = Number(f.count_fp ?? f.count) || 0, px = Number(o.side === "yes" ? f.yes_price_dollars : f.no_price_dollars) * 100; if (c > 0 && Number.isFinite(px)) { cnt += c; val += c * px; } fee += Number(f.fee_cost) || 0; }
            if (cnt !== (o.filledN || 0)) chg = true; o.filledN = cnt; o.avg = cnt ? val / cnt : undefined; o.fees = fee; if (cnt >= o.n) o.status = "filled"; }
          catch (e) { o.pollErr = String(e.message || e).slice(0, 80); }
          if (o.status === "resting" && now > expMs + 15000) { try { await send("DELETE", "/portfolio/events/orders/" + encodeURIComponent(o.orderId) + "?market_ticker=" + encodeURIComponent(o.ticker)); } catch {} o.status = (o.filledN || 0) > 0 ? "filled" : "expired"; chg = true; }
          else if (o.status === "resting" && now > expMs + 3000 && (o.filledN || 0) === 0 && !o.pollErr) { o.status = "expired"; chg = true; }
          else if (o.status === "resting" && now > expMs + 3000 && (o.filledN || 0) > 0) { o.status = "filled"; chg = true; }
        }
        if (o.status === "filled" && o.pnl === undefined && results === botResults) lbWantResult(o, now);
        if (o.status === "filled" && o.pnl === undefined && now > o.close + 3000 && results[o.ticker] && o.filledN > 0) { const win = results[o.ticker] === o.side, avg = o.avg != null ? o.avg : o.lim, stake = o.filledN * avg / 100 + (o.fees || 0); o.win = win; o.stake = Math.round(stake * 100) / 100; o.pnl = Math.round((o.filledN * (win ? 100 : 0) / 100 - stake) * 100) / 100; o.status = "settled"; chg = true; console.log("LIMIT-BOT settled " + JSON.stringify({ bot: b.name, ticker: o.ticker, win, pnl: o.pnl })); }
      }
    }
  } finally { lbLiveBusy = false; if (chg) lbDirty = true; }
}
setInterval(() => { lbLiveTick().catch(() => {}); }, 2000).unref();
async function lbKill(uid) { const L = lbLoad(); let cancelled = 0, failed = 0; for (const b of L) { if (b.mode === "live") b.on = false; for (const o of b.orders) if (o.live && (o.status === "resting" || o.status === "posting")) { if (o.orderId) { try { await comboSend(b.uid)("DELETE", "/portfolio/events/orders/" + encodeURIComponent(o.orderId) + "?market_ticker=" + encodeURIComponent(o.ticker)); cancelled++; } catch { failed++; } } o.status = (o.filledN || 0) > 0 ? "filled" : "cancelled"; } } lbSave(); return { cancelled, failed }; }
app.get("/api/admin/lbots/risk", users.requireOwner, (_req, res) => res.json(lbRisk()));
app.post("/api/admin/lbots/risk", users.requireOwner, wrap(async (req, res) => { const b = req.body || {}, r = { perBetCap: xsNum(b.perBetCap, 5, 1, 1000), maxOpen: xsNum(b.maxOpen, 25, 1, 100000), dailyLoss: xsNum(b.dailyLoss, 20, 1, 100000) }; fs.writeFileSync(LBRISK_FILE(), JSON.stringify(r)); res.json({ ok: true, ...r }); }));
app.post("/api/admin/lbots/kill", users.requireOwner, wrap(async (req, res) => res.json({ ok: true, ...(await lbKill(req.uid)) })));
app.get("/api/admin/lbots", users.requireOwner, (_req, res) => res.json({ bots: lbLoad().map((b) => ({ id: b.id, name: b.name, on: b.on, mode: b.mode, rule: b.rule, created: b.created, stats: lbStats(b), orders: b.orders.slice(0, 12) })) }));
app.post("/api/admin/lbots", users.requireOwner, wrap(async (req, res) => {
  const b = req.body || {}, L = lbLoad();
  if (b.action === "create") { const rule = lbClean(b.rule); if (!rule.coins.length) throw new Error("Pick at least one coin."); if (L.length >= 25) throw new Error("Too many limit bots. Delete one first."); const live = b.mode === "live"; if (live && !b.liveOk) throw new Error("Confirm live betting first."); if (live && !users.getKalshiKey(req.uid)) throw new Error("Add your Kalshi key first."); L.push({ id: "lb" + Date.now().toString(36), uid: req.uid, name: String(b.name || "Limit bot").slice(0, 40), mode: live ? "live" : "paper", on: !live, rule, created: Date.now(), orders: [] }); }
  else { const i = L.findIndex((x) => x.id === b.id); if (i < 0) throw new Error("No such bot."); if (b.action === "toggle") { if (!L[i].on && L[i].mode === "live" && !b.liveOk) throw new Error("Confirm live betting first."); L[i].on = !L[i].on; if (!L[i].on && L[i].mode === "live") { for (const o of L[i].orders) if (o.live && o.status === "resting" && o.orderId) { try { await comboSend(L[i].uid)("DELETE", "/portfolio/events/orders/" + encodeURIComponent(o.orderId) + "?market_ticker=" + encodeURIComponent(o.ticker)); o.status = (o.filledN || 0) > 0 ? "filled" : "cancelled"; } catch {} } } } else if (b.action === "delete") { if (L[i].mode === "live" && L[i].orders.some((o) => o.live && (o.status === "resting" || o.status === "filled"))) throw new Error("Turn the bot off and let its open orders finish first."); L.splice(i, 1); } else if (b.action === "clear") { if (L[i].mode === "live") throw new Error("A live bot's history is kept."); L[i].orders = []; } }
  lbSave(); res.json({ ok: true });
}));
const etPeriods = (now = Date.now()) => { const f = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), day = f(now), dt = new Date(day + "T12:00:00Z"), back = (dt.getUTCDay() + 6) % 7, wk = new Date(dt.getTime() - back * 86400000).toISOString().slice(0, 10); return { f, day, wk, mo: day.slice(0, 7) }; }; // Eastern calendar day, week (Monday start) and month, for the per-bot Today / Week / Month / All totals
const CB_RECENT = new Map(); // bot id -> { at, bt: { 30, 90, 180, 365: { n, roi } } }: the back test of each live combo bot by period, with the same price floors as the real bets
async function cbRecentRefresh() { try { const risk = cbRisk(), mc = risk.minCombo || 0, DAY = 86400, now = Date.now() / 1000, byCache = {}, r1 = (x) => Math.round(x * 10) / 10;
  for (const b of cbLoad()) { if (b.mode !== "live" || !b.rule) continue; const R = b.rule, coins = (R.coins || []).filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)); if (coins.length < (R.n || 3)) continue; const ck = coins.join(","), by = byCache[ck] || (byCache[ck] = comboRuleBy(coins));
    const bets = comboRuleRun({ n: R.n, kmin: R.kmin, kmax: R.kmax, minLeg: R.minLeg, minCombo: Math.max(R.minCombo || 0, mc), bet: 1, all: R.mode === "all", maxCombos: R.maxCombos || 5, markup: Math.max(R.markup || 0, CB_MARKUP_FLOOR) }, by, true).map((x) => ({ cost: x.cost, pnl: x.win ? 100 - x.cost : -x.cost, c: x.close })), bt = {};
    for (const d of [30, 90, 180, 365]) { const a = bets.filter((x) => x.c >= now - d * DAY), cost = a.reduce((q, x) => q + x.cost, 0); bt[d] = { n: a.length, roi: cost ? r1(a.reduce((q, x) => q + x.pnl, 0) / cost * 100) : null }; }
    CB_RECENT.set(b.id, { at: Date.now(), bt }); await new Promise((r) => setImmediate(r)); } } catch (e) { console.log("CBRECENT failed " + e.message); } }
{ const t1 = setTimeout(cbRecentRefresh, 180000), t2 = setInterval(cbRecentRefresh, 6 * 3600000); if (t1.unref) t1.unref(); if (t2.unref) t2.unref(); }
const cbStats = (b) => { const d = b.bets.filter((x) => x.status === "done"), cs = d.reduce((a, x) => a + (x.cost > 0 ? x.cost : 0), 0), roi = cs ? Math.round(d.reduce((a, x) => a + (x.cost > 0 ? x.pnl || 0 : 0), 0) / cs * 1000) / 10 : null, pn = d.filter((x) => x.p > 0), avgP = pn.length ? Math.round(pn.reduce((a, x) => a + x.p, 0) / pn.length * 10) / 10 : null; return { roi, avgP, bets: d.length, open: b.bets.filter((x) => x.status === "open").length, win: d.length ? Math.round(d.filter((x) => x.win).length / d.length * 1000) / 10 : null, pnl: Math.round(d.reduce((a, x) => a + (x.pnl || 0), 0) * 100) / 100, ...(() => { const P = etPeriods(), o = { today: 0, week: 0, month: 0 }; for (const x of d) { if (!x.closeAt) continue; const k = P.f(x.closeAt); if (k === P.day) o.today += x.pnl || 0; if (k >= P.wk) o.week += x.pnl || 0; if (k.slice(0, 7) === P.mo) o.month += x.pnl || 0; } for (const k of Object.keys(o)) o[k] = Math.round(o[k] * 100) / 100; return o; })(), skipped: b.skips || 0, why: b.why || {}, ...(() => { const rc = CB_RECENT.get(b.id); if (!rc) return {}; const rr = cs ? d.reduce((a, x) => a + (x.cost > 0 ? x.pnl || 0 : 0), 0) / cs * 100 : null; return { bt: rc.bt, pause: dayrule.pauseFlag({ realBets: d.length, realRoi: rr, bt30: rc.bt[30] && rc.bt[30].roi, bt30n: rc.bt[30] && rc.bt[30].n }) }; })() }; };
app.get("/api/admin/kcombo/bots", users.requireUser, (req, res) => res.json({ bots: cbLoad().filter((b) => cbMine(b, req.uid)).map((b) => ({ id: b.id, name: b.name, mode: b.mode, on: b.on, rule: b.rule, maxExtra: b.maxExtra, dailyCap: b.dailyCap, stats: cbStats(b), recent: b.bets.slice(-12).reverse() })) }));
app.post("/api/admin/kcombo/bots", users.requireUser, wrap(async (req, res) => {
  const b = req.body || {}, L = cbLoad(), own = cbIsOwn(req.uid), subOk = () => { if (!own && !users.isSubscribed(req.uid)) throw new Error("Live combo bots need an active subscription."); if (!users.hasKalshiKey(req.uid)) throw new Error("Add your Kalshi key first."); };
  if (b.action === "create") {
    const rule = cbClean(b.rule || {}); if (rule.coins.length < rule.n) throw new Error("Pick at least " + rule.n + " coins.");
    const live = b.mode === "live"; if (live && !b.liveOk) throw new Error("Confirm live betting first."); if (live) subOk();
    if (L.filter((x) => cbMine(x, req.uid)).length >= (own ? 25 : 5)) throw new Error("Too many combo bots. Delete one first.");
    L.push({ id: "cb" + Date.now().toString(36), uid: req.uid, name: String(b.name || "Combo bot").slice(0, 40), mode: live ? "live" : "paper", on: true, rule, maxExtra: Math.max(0, Math.min(50, Number(b.maxExtra) || 3)), dailyCap: Math.max(1, Math.min(500, Number(b.dailyCap) || 20)), created: Date.now(), bets: [], fired: {}, spent: {}, skips: 0 });
  } else if (b.action === "update") {
    const i = L.findIndex((x) => x.id === b.id && cbMine(x, req.uid)); if (i < 0) throw new Error("No such bot."); const o = L[i], rule = cbClean({ ...o.rule, ...(b.rule || {}) });
    if (rule.coins.length < rule.n) throw new Error("Pick at least " + rule.n + " coins.");
    o.rule = rule; if (b.name != null) o.name = String(b.name || o.name).slice(0, 40);
    if (b.maxExtra != null && b.maxExtra !== "") o.maxExtra = Math.max(0, Math.min(50, Number(b.maxExtra) || 0));
    if (b.dailyCap != null && b.dailyCap !== "") o.dailyCap = Math.max(1, Math.min(500, Number(b.dailyCap) || 20));
  } else { const i = L.findIndex((x) => x.id === b.id && cbMine(x, req.uid)); if (i < 0) throw new Error("No such bot."); if (b.action === "toggle") { if (!L[i].on && L[i].mode === "live" && !b.liveOk) throw new Error("Confirm live betting first."); if (!L[i].on && L[i].mode === "live") subOk(); L[i].on = !L[i].on; } else if (b.action === "delete") L.splice(i, 1); }
  cbSave(); res.json({ ok: true });
}));
// ---- Strategy labs (admin): buy early and sell later, overshoot fade, Bitcoin lead-lag, maker sim, cross-market gap. Paper/backtest only. ----
const XS_COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"];
const xsNum = (v, d, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d));
function xsRun(q, kind, ctx) {
  const src = (c) => (ctx && ctx.S ? ctx.S[c] || [] : samplesWith(c) || []);
  const coins = String(q.coins || XS_COINS.join(",")).split(",").filter((c) => XS_COINS.includes(c)), bet = xsNum(q.bet, 10, 1, 100000);
  let e1 = Math.round(xsNum(q.e1, 12, 2, 14)), e2 = Math.round(xsNum(q.e2, 8, 1, 14)); if (e2 > e1) [e1, e2] = [e2, e1];
  const pmin = xsNum(q.pmin, 35, 2, 98), pmax = xsNum(q.pmax, 65, 3, 99), thr = xsNum(q.thr, 0.15, 0, 20), lb = Math.round(xsNum(q.lb, 3, 1, 15)), tp = xsNum(q.tp, 10, 1, 60), stop = xsNum(q.stop, 0, 0, 90), xmin = Math.round(xsNum(q.xmin, 3, 0, 13)), slip = xsNum(q.slip, 1, 0, 10), hi = xsNum(q.hi, 90, 70, 99), off = xsNum(q.off, 2, 0, 20), thru = xsNum(q.thru, 1, 0, 10), mfee = xsNum(q.mfee, 25, 0, 100) / 100, lag = xsNum(q.lag, 50, 0, 100) / 100; const sideF = ["yes", "no", "fav"].includes(q.side) ? q.side : "both", gapQ = xsNum(q.gap, 0, 0, 50), minzQ = xsNum(q.minz, 0, 0, 5), postT = [], hold = kind === "limit";
  const ok = (y) => y != null && y !== hist.MISSING && y > 0 && y < 100, sidePx = (s, j, side) => { const y = s.p && s.p[j]; if (!ok(y)) return null; return side === "yes" ? y : 100 - y; };
  const mv = (s, k, L) => (s.b && s.b[k] > 0 && s.b[k + L] > 0 ? (s.b[k] / s.b[k + L] - 1) * 100 : null);
  const btcBy = ctx && ctx.btcBy ? ctx.btcBy : new Map(); if (kind === "leadlag" && !btcBy.size) for (const s of src("BTC")) btcBy.set(s.close, s);
  const fee = (c) => strat.feeC(c), trades = [];
  const finish = (s, coin, side, k, cost, exitFn) => { // cost = what we paid (cents), exitFn decides the exit
    const f0 = fee(cost) * (exitFn.maker ? mfee : 1), win = side === "yes" ? !!s.won : !s.won; let sell = null, how = "", f1 = 0;
    for (let j = hold ? -1 : exitFn.start; j >= Math.max(xmin, 0) && j >= 0; j--) { const px = sidePx(s, j, side); if (px == null) continue;
      if (exitFn.maker) { if (px >= cost + tp + thru) { sell = cost + tp; how = "tp"; f1 = fee(sell) * mfee; break; } } else if (px - slip >= cost + tp) { sell = px - slip; how = "tp"; f1 = fee(sell); break; }
      if (stop > 0 && px - slip <= cost - stop) { sell = px - slip; how = "stop"; f1 = fee(Math.max(1, sell)); break; }
      if (j === xmin && xmin > 0) { sell = px - slip; how = "time"; f1 = fee(Math.max(1, sell)); break; } }
    if (sell == null) { sell = win ? 100 : 0; how = "settle"; f1 = 0; }
    sell = Math.max(0, Math.min(100, sell)); const stake = cost + f0, pnlC = sell - f1 - stake, n = bet / (stake / 100);
    trades.push({ close: s.close, coin, side, k, cost: stake, usd: n * pnlC / 100, how, win: pnlC > 0 });
  };
  for (const coin of coins) for (const s of src(coin)) {
    if (!s.p) continue;
    if (kind === "maker" || kind === "limit") {
      for (const side of ["yes", "no"]) { if (sideF === "yes" || sideF === "no") { if (side !== sideF) continue; } else if (sideF === "fav") { const y0 = s.p[e1]; if (!ok(y0) || (side === "yes") !== (y0 >= 50)) continue; }
        const p0 = sidePx(s, e1, side); if (p0 == null || p0 < pmin || p0 > pmax) continue; const lim = p0 - off; if (lim < 1) continue;
        if (kind === "limit" && (gapQ > 0 || minzQ > 0)) { const vz = s.b && s.b[e1] > 0 ? strat.volFromB(s.b, e1) : null, cx = vz ? strat.ctxOf(s.b[e1], s.tg, vz, e1) : null; if (!cx) continue; const fairS = side === "yes" ? cx.fair : 100 - cx.fair, dz = side === "yes" ? cx.d : -cx.d; if (fairS - lim < gapQ || dz < minzQ) continue; }
        postT.push(s.close); let fk = null;
        for (let j = e1 - 1; j >= Math.max(e2, 0); j--) { const px = sidePx(s, j, side); if (px != null && px <= lim - thru) { fk = j; break; } }
        if (fk != null) finish(s, coin, side, fk, lim, { maker: true, start: fk - 1 }); }
      continue; }
    for (let k = e1; k >= e2; k--) {
      let side = null;
      if (kind === "momentum") { const m = mv(s, k, lb); if (m != null && Math.abs(m) >= thr) side = m > 0 ? "yes" : "no"; }
      else if (kind === "fade") { const y = s.p[k]; if (ok(y)) { if (y >= hi) side = "no"; else if (y <= 100 - hi) side = "yes"; } }
      else if (kind === "leadlag") { if (coin === "BTC") break; const bt = btcBy.get(s.close), mb = bt ? mv(bt, k, lb) : null, ma = mv(s, k, lb); if (mb != null && ma != null && Math.abs(mb) >= thr && Math.abs(ma) <= Math.abs(mb) * lag && (ma * mb >= 0)) side = mb > 0 ? "yes" : "no"; }
      if (!side) continue; const px = sidePx(s, k, side); if (px == null) continue; const cost = px + slip; if (px < pmin || px > pmax || cost >= 99) continue;
      finish(s, coin, side, k, cost, { start: k - 1 }); break;
    }
  }
  const nowS = Date.now() / 1000;
  const one = (days) => { const lo = nowS - days * 86400, b = trades.filter((x) => x.close >= lo); let usd = 0, w = 0, cs = 0, peak = 0, dd = 0; const day = {}, how = { tp: 0, stop: 0, time: 0, settle: 0 }; for (const x of b) { usd += x.usd; if (x.win) w++; cs += x.cost; how[x.how]++; if (usd > peak) peak = usd; dd = Math.max(dd, peak - usd); const d = Math.floor(x.close / 86400); day[d] = (day[d] || 0) + x.usd; } const dv = Object.values(day);
    const posts = postT.filter((c) => c >= lo).length; return { days, posts, fillPct: posts ? Math.round(b.length / posts * 1000) / 10 : null, bets: b.length, win: b.length ? Math.round(w / b.length * 1000) / 10 : null, usd: Math.round(usd * 100) / 100, roi: b.length ? Math.round(usd / (b.length * bet) * 1000) / 10 : null, avgCost: b.length ? Math.round(cs / b.length * 10) / 10 : null, maxDrop: Math.round(dd * 100) / 100, worstDay: dv.length ? Math.round(Math.min(...dv) * 100) / 100 : null, bestDay: dv.length ? Math.round(Math.max(...dv) * 100) / 100 : null, how }; };
  const yr = trades.filter((x) => x.close >= nowS - 365 * 86400), byCoin = {}; for (const x of yr) { const o = byCoin[x.coin] || (byCoin[x.coin] = { bets: 0, usd: 0 }); o.bets++; o.usd += x.usd; } for (const c of Object.keys(byCoin)) { byCoin[c].usd = Math.round(byCoin[c].usd * 100) / 100; byCoin[c].roi = Math.round(byCoin[c].usd / (byCoin[c].bets * bet) * 1000) / 10; }
  const half = (a, b2) => { const x = trades.filter((t) => t.close >= nowS - a * 86400 && t.close < nowS - b2 * 86400); const u = x.reduce((p, t) => p + t.usd, 0); return { roi: x.length ? Math.round(u / (x.length * bet) * 1000) / 10 : null, n: x.length }; }, ho = half(365, 182), hn = half(182, 0);
  return { kind, wins: [30, 90, 180, 365].map(one), byCoin, olderHalfRoi: ho.roi, newerHalfRoi: hn.roi, olderN: ho.n, newerN: hn.n };
}
for (const kind of ["momentum", "fade", "leadlag", "maker", "limit"]) app.get("/api/admin/xs/" + kind, users.requireOwner, wrap(async (req, res) => { res.json(xsRun(req.query, kind)); }));
{ const flag = path.join(process.env.DATA_DIR || "./data", "xs-study-v1.done"); const t = setTimeout(() => { if (fs.existsSync(flag)) return; try { fs.writeFileSync(flag, "1"); } catch {}
  const runs = [["momentum", {}], ["momentum", { thr: 0.3, tp: 15, lb: 2 }], ["momentum", { e1: 14, e2: 10, tp: 6, xmin: 6 }], ["fade", {}], ["fade", { hi: 85, pmin: 8, pmax: 30, tp: 10 }], ["leadlag", {}], ["leadlag", { thr: 0.3, lag: 30, tp: 10 }], ["maker", {}], ["maker", { off: 3, tp: 6 }]];
  for (const [kind, q] of runs) { try { const r = xsRun(q, kind), y = r.wins[3], n = r.wins[0]; console.log("XS-STUDY " + JSON.stringify({ kind, q, y365: { bets: y.bets, win: y.win, roi: y.roi, usd: y.usd, avgCost: y.avgCost, how: y.how }, d30: { bets: n.bets, roi: n.roi }, d90: { bets: r.wins[1].bets, roi: r.wins[1].roi }, older: r.olderHalfRoi, newer: r.newerHalfRoi, byCoin: r.byCoin })); } catch (e) { console.log("XS-STUDY failed " + kind + " " + e.message); } }
  console.log("XS-STUDY-DONE"); }, 150000); if (t.unref) t.unref(); }
// ---- Find best combination: tests every value of every box, one at a time and all together, for each coin and for all coins ----
const XS_DEF = { momentum: { e1: 12, e2: 8, pmin: 35, pmax: 65, thr: 0.15, lb: 3, tp: 10, stop: 0, xmin: 3 }, fade: { e1: 12, e2: 8, hi: 85, pmin: 8, pmax: 30, tp: 10, stop: 0, xmin: 3 }, leadlag: { e1: 12, e2: 6, thr: 0.15, lb: 2, lag: 50, pmin: 30, pmax: 70, tp: 8, stop: 0, xmin: 2 }, maker: { e1: 12, e2: 4, pmin: 30, pmax: 70, off: 2, thru: 1, tp: 4, xmin: 2 } };
const XS_GRID = {
  full: { momentum: { e1: [10, 12, 14], e2: [6, 8, 10], pmin: [25, 35, 45], pmax: [55, 65, 75], thr: [0.05, 0.15, 0.3, 0.5], lb: [2, 3, 5], tp: [5, 10, 15, 20], stop: [0, 10, 20], xmin: [0, 2, 4, 6] }, fade: { e1: [10, 12, 14], e2: [6, 8, 10], hi: [80, 85, 90, 95], pmin: [2, 5, 10], pmax: [15, 25, 35], tp: [4, 8, 12], stop: [0, 10], xmin: [0, 3, 6] }, leadlag: { e1: [10, 12, 14], e2: [4, 6, 8], thr: [0.05, 0.15, 0.3, 0.5], lb: [1, 2, 3, 5], lag: [25, 50, 75], pmin: [25, 35], pmax: [65, 75], tp: [4, 8, 12], stop: [0, 10], xmin: [0, 2, 4] }, maker: { e1: [10, 12, 14], e2: [2, 4, 6], pmin: [25, 35], pmax: [65, 75], off: [1, 2, 3, 5], thru: [0, 1, 2], tp: [3, 5, 8], xmin: [0, 2, 4] } },
  quick: { momentum: { e1: [10, 14], e2: [6, 10], pmin: [30, 45], pmax: [55, 70], thr: [0.1, 0.3], lb: [2, 4], tp: [6, 12, 20], stop: [0, 15], xmin: [0, 4] }, fade: { e1: [10, 14], e2: [6, 10], hi: [85, 92], pmin: [3, 8], pmax: [20, 35], tp: [5, 10], stop: [0, 12], xmin: [0, 5] }, leadlag: { e1: [10, 14], e2: [4, 8], thr: [0.1, 0.3], lb: [1, 3], lag: [30, 60], pmin: [30, 40], pmax: [60, 70], tp: [5, 10], stop: [0, 12], xmin: [0, 3] }, maker: { e1: [10, 14], e2: [2, 6], pmin: [30, 40], pmax: [60, 70], off: [1, 3], thru: [0, 2], tp: [3, 6], xmin: [0, 3] } } };
const XS_JOB_FILE = () => path.join(process.env.DATA_DIR || "./data", "xs-search.json");
let xsJob = null, xsLoopOn = false;
const xsSave = () => { try { if (xsJob) fs.writeFileSync(XS_JOB_FILE(), JSON.stringify(xsJob)); } catch {} };
const xsPick = (r) => ({ bets: r.wins[3].bets, win: r.wins[3].win, roi: r.wins[3].roi, usd: r.wins[3].usd, older: r.olderHalfRoi, newer: r.newerHalfRoi, olderN: r.olderN, newerN: r.newerN, d30: r.wins[0].roi });
async function xsSearchLoop() {
  if (xsLoopOn) return; xsLoopOn = true;
  try {
    const job = xsJob, kind = job.kind, grid = XS_GRID[job.level][kind], keys = Object.keys(grid), radix = keys.map((k) => grid[k].length), N = radix.reduce((a, b) => a * b, 1);
    const allCoins = kind === "leadlag" ? XS_COINS.filter((c) => c !== "BTC") : XS_COINS, ctx = { S: {}, btcBy: new Map() };
    for (const c of new Set([...allCoins, "BTC"])) ctx.S[c] = samplesWith(c) || [];
    for (const s of ctx.S.BTC) ctx.btcBy.set(s.close, s);
    const sets = ["ALL", ...allCoins], fixed = { slip: job.slip, mfee: job.mfee, bet: 10 }, setCoins = (n) => (n === "ALL" ? job.coins.join(",") : n);
    job.total = sets.length * N; job.sets = sets;
    // part 1: every box on its own (others stay at their starting values)
    if (!job.sweeps) { job.sweeps = {}; for (const k of keys) { job.sweeps[k] = []; for (const v of grid[k]) { const q = { ...fixed, ...XS_DEF[kind], [k]: v, coins: setCoins("ALL") }; if (+q.e2 > +q.e1 || +q.pmin >= +q.pmax) continue; const r = xsRun(q, kind, ctx); job.sweeps[k].push({ v, ...xsPick(r) }); await new Promise((r2) => setTimeout(r2, 5)); } } xsSave(); }
    // part 2: every value of every box together
    let lastSave = Date.now();
    while (job.status === "running" && job.setIdx < sets.length) {
      const t0 = Date.now(), name = sets[job.setIdx], res = (job.results[name] = job.results[name] || []);
      while (Date.now() - t0 < 25 && job.status === "running" && job.comboIdx < N) {
        let i = job.comboIdx++, q = { ...fixed, coins: setCoins(name) }; for (let a = 0; a < keys.length; a++) { q[keys[a]] = grid[keys[a]][i % radix[a]]; i = Math.floor(i / radix[a]); }
        job.done++; if (+q.e2 > +q.e1 || +q.pmin >= +q.pmax) continue;
        const r = xsRun(q, kind, ctx), p = xsPick(r); job.tested++;
        if (p.bets < 150 || p.olderN < 60 || p.newerN < 60 || p.older == null || p.newer == null) continue;
        if (p.older > 0) { job.olderPos++; if (p.newer > 0) job.bothPos++; }
        if (res.length < 10 || p.older > res[res.length - 1].older) { const o = { q: Object.fromEntries(keys.map((k) => [k, q[k]])), ...p }; res.push(o); res.sort((x, y) => y.older - x.older); if (res.length > 10) res.length = 10; }
      }
      if (job.comboIdx >= N) { job.setIdx++; job.comboIdx = 0; }
      if (Date.now() - lastSave > 30000) { xsSave(); lastSave = Date.now(); }
      await new Promise((r2) => setTimeout(r2, Math.max(30, (Date.now() - t0) * 2.5))); // work about a quarter of the time so the live bots stay responsive
    }
    if (job.status === "running") { job.status = "done"; job.finished = Date.now(); }
    xsSave();
  } catch (e) { if (xsJob) { xsJob.status = "error"; xsJob.error = String(e.message || e).slice(0, 200); xsSave(); } }
  xsLoopOn = false;
}
const xsView = () => { if (!xsJob) return { status: "none" }; const j = xsJob, el = ((j.finished || Date.now()) - j.started) / 1000; return { status: j.status, kind: j.kind, level: j.level, done: j.done, total: j.total, set: j.sets ? j.sets[Math.min(j.setIdx, j.sets.length - 1)] : null, elapsed: Math.round(el), eta: j.status === "running" && j.done ? Math.round(el / j.done * (j.total - j.done)) : null, tested: j.tested, olderPos: j.olderPos, bothPos: j.bothPos, results: j.results, sweeps: j.sweeps, coins: j.coins, slip: j.slip, error: j.error || null }; };
app.post("/api/admin/xs/search/start", users.requireOwner, wrap(async (req, res) => {
  const b = req.body || {}, kind = b.kind; if (!XS_DEF[kind]) throw new Error("Pick a lab first.");
  if (xsJob && xsJob.status === "running") throw new Error("A search is already running (" + xsJob.kind + "). Stop it first.");
  const coins = String(b.coins || "").split(",").filter((c) => XS_COINS.includes(c) && (kind !== "leadlag" || c !== "BTC")); if (!coins.length) throw new Error("Pick at least one coin.");
  xsJob = { kind, level: b.level === "quick" ? "quick" : "full", status: "running", started: Date.now(), coins, slip: xsNum(b.slip, 1, 0, 10), mfee: xsNum(b.mfee, 25, 0, 100), setIdx: 0, comboIdx: 0, done: 0, total: 0, tested: 0, olderPos: 0, bothPos: 0, results: {}, sweeps: null };
  xsSave(); xsSearchLoop(); res.json(xsView());
}));
app.post("/api/admin/xs/search/stop", users.requireOwner, wrap(async (_req, res) => { if (xsJob && xsJob.status === "running") { xsJob.status = "stopped"; xsSave(); } res.json(xsView()); }));
app.get("/api/admin/xs/search/status", users.requireOwner, wrap(async (_req, res) => res.json(xsView())));
try { xsJob = JSON.parse(fs.readFileSync(XS_JOB_FILE(), "utf8")); } catch {}
{ const t = setTimeout(() => { if (xsJob && xsJob.status === "running") xsSearchLoop(); }, 90000); if (t.unref) t.unref(); } // a restart picks the search back up where it stopped
{ const flag = path.join(process.env.DATA_DIR || "./data", "limitsweep-v1.done"); const t = setTimeout(async () => { // one-time, read-only: full sweep of resting-limit-order rules, picked on the older 200 days and proven on the newest 100. Places no orders.
  try {
    if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const t0 = Date.now();
    const ctx = { S: {}, btcBy: new Map() }; for (const c of XS_COINS) ctx.S[c] = samplesWith(c) || [];
    const G = { e1: [6, 8, 10, 12, 14], e2: [1, 2, 4, 6, 8], side: ["yes", "no", "fav", "both"], band: [[2, 98], [15, 85], [25, 75], [35, 65], [40, 60]], off: [0, 1, 2, 3, 5], thru: [0, 1, 2], gap: [0, 4, 8] };
    const keys = Object.keys(G), radix = keys.map((k) => G[k].length), N = radix.reduce((a, b) => a * b, 1), good = [];
    let tested = 0, olderPos = 0, bothPos = 0, skipped = 0, lastLog = Date.now();
    const mk = (i, mfee, coins) => { const q = { mfee, bet: 10, coins: coins || XS_COINS.join(",") }; for (let a = 0; a < keys.length; a++) { const v = G[keys[a]][i % radix[a]]; i = Math.floor(i / radix[a]); if (keys[a] === "band") { q.pmin = v[0]; q.pmax = v[1]; } else q[keys[a]] = v; } return q; };
    const pick = (r) => { const y = r.wins[3]; return { bets: y.bets, fill: y.fillPct, win: y.win, roi: y.roi, usd: y.usd, older: r.olderHalfRoi, newer: r.newerHalfRoi, olderN: r.olderN, newerN: r.newerN, d30: r.wins[0].roi, d90: r.wins[1].roi }; };
    for (let i = 0; i < N; i++) {
      const q = mk(i, 25); if (+q.e2 >= +q.e1) { skipped++; continue; }
      const p = pick(xsRun(q, "limit", ctx)); tested++;
      if (p.bets >= 300 && p.olderN >= 100 && p.newerN >= 100 && p.older != null && p.newer != null) { if (p.older > 0) { olderPos++; if (p.newer > 0) bothPos++; } good.push({ i, q: Object.fromEntries(keys.map((k) => [k, k === "band" ? q.pmin + "-" + q.pmax : q[k]])), ...p }); }
      if (tested % 20 === 0) await new Promise((r) => setTimeout(r, 40));
      if (Date.now() - lastLog > 120000) { lastLog = Date.now(); console.log("LIMITSWEEP progress " + tested + "/" + (N - skipped)); }
    }
    const byOlder = good.slice().sort((a, b) => b.older - a.older), byMin = good.slice().sort((a, b) => Math.min(b.older, b.newer) - Math.min(a.older, a.newer));
    console.log("LIMITSWEEP-SUMMARY " + JSON.stringify({ tested, qualified: good.length, olderPos, bothPos, expectedBothByChance: Math.round(olderPos / 2), avgRoi: Math.round(good.reduce((s, x) => s + x.roi, 0) / Math.max(1, good.length) * 100) / 100, avgNewer: Math.round(good.reduce((s, x) => s + x.newer, 0) / Math.max(1, good.length) * 100) / 100, secs: Math.round((Date.now() - t0) / 1000) }));
    for (const x of byOlder.slice(0, 12)) console.log("LIMITSWEEP-TOP-OLDER " + JSON.stringify(x));
    for (const x of byMin.slice(0, 12)) console.log("LIMITSWEEP-TOP-BOTH " + JSON.stringify(x));
    // the best 8 by weakest half, re-run with the worst-case maker fee (full taker fee) and per coin
    for (const x of byMin.slice(0, 8)) {
      const r100 = pick(xsRun(mk(x.i, 100), "limit", ctx)), perCoin = {};
      for (const c of XS_COINS) { const r = xsRun(mk(x.i, 25, c), "limit", ctx), y = r.wins[3]; perCoin[c] = { bets: y.bets, roi: y.roi, older: r.olderHalfRoi, newer: r.newerHalfRoi }; }
      console.log("LIMITSWEEP-CHECK " + JSON.stringify({ q: x.q, fee25: { older: x.older, newer: x.newer, roi: x.roi }, fee100: { older: r100.older, newer: r100.newer, roi: r100.roi }, perCoin }));
    }
    console.log("LIMITSWEEP done");
  } catch (e) { console.log("LIMITSWEEP failed " + e.message); }
}, 150000); if (t.unref) t.unref(); }
// Commodities mode (admin only): live Kalshi commodity markets, 15-minute and hourly.
const COMM = [["GOLD", "Gold", "🥇"], ["SILVER", "Silver", "🥈"], ["WTI", "WTI Oil", "🛢️", "KXWTI"], ["BRENT", "Brent Oil", "🛢️"]]; // gold, silver and the two oils; the 4th item is a daily series that does not follow the usual KX<coin>D name
let commCache = { t: 0, j: null };
const commCents = (d) => (d == null || d === "" ? null : Math.round(Number(d) * 100));
async function commLoad() {
  const get = async (series, n) => { for (let i = 0; i < 2; i++) { try { return (await getJson(`${BASE}/markets?series_ticker=${series}&status=open&limit=${n}`)).markets || []; } catch { await new Promise((r) => setTimeout(r, 400)); } } return null; };
  const items = await Promise.all(COMM.map(async ([k, name, icon, dser]) => {
    const [m15, mh, md] = await Promise.all([get("KX" + k + "15M", 5), get("KX" + k + "H", 200), get(dser || "KX" + k + "D", 200)]);
    const m = (m15 || []).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time))[0];
    let hr = null;
    if (mh && mh.length) { const t0 = Math.min(...mh.map((x) => Date.parse(x.close_time))); const grp = mh.filter((x) => Date.parse(x.close_time) === t0); const mid = grp.map((x) => ({ x, a: commCents(x.yes_ask_dollars), b: commCents(x.yes_bid_dollars) })).filter((o) => o.a != null && o.b != null && o.a < 100 && o.b > 0).sort((p, q) => Math.abs((p.a + p.b) / 2 - 50) - Math.abs((q.a + q.b) / 2 - 50))[0]; hr = { close: grp[0].close_time, strikes: grp.length, target: mid ? mid.x.floor_strike : null, yesBid: mid ? mid.b : null, yesAsk: mid ? mid.a : null }; }
    let dl = null;
    if (md && md.length) { const t0 = Math.min(...md.map((x) => Date.parse(x.close_time))); const grp = md.filter((x) => Date.parse(x.close_time) === t0); const mid = grp.map((x) => ({ x, a: commCents(x.yes_ask_dollars), b: commCents(x.yes_bid_dollars) })).filter((o) => o.a != null && o.b != null && o.a < 100 && o.b > 0).sort((p, q) => Math.abs((p.a + p.b) / 2 - 50) - Math.abs((q.a + q.b) / 2 - 50))[0]; dl = { close: grp[0].close_time, strikes: grp.length, target: mid ? mid.x.floor_strike : null, yesBid: mid ? mid.b : null, yesAsk: mid ? mid.a : null }; }
    return { key: k, name, icon, open: !!m, daily: dl, ticker: m && m.ticker, target: m && m.floor_strike, yesBid: m ? commCents(m.yes_bid_dollars) : null, yesAsk: m ? commCents(m.yes_ask_dollars) : null, close: m && m.close_time, vol: m ? Number(m.volume_fp || 0) : 0, hourly: hr, err: m15 === null };
  }));
  return { now: Date.now(), items };
}
app.get("/api/commodities", users.requireUser, async (_req, res) => {
  try { if (!commCache.j || Date.now() - commCache.t > 8000) commCache = { t: Date.now(), j: await commLoad() }; res.json(commCache.j); } catch (e) { res.status(502).json({ error: "Could not load commodity markets." }); }
});
// ---- Limit bot back test page: "Find best combo". Background search over resting-limit rules for the coins and fee picked on the page, chosen on the older half of the saved days and shown with the newer half as the proof. Read-only; it places no orders.
const LB_BEST_FILE = () => path.join(process.env.DATA_DIR || "./data", "limit-best.json");
let lbJob = null; try { lbJob = JSON.parse(fs.readFileSync(LB_BEST_FILE(), "utf8")); if (lbJob && lbJob.status === "running") lbJob.status = "stopped"; } catch {}
const LB_G = { e1: [8, 10, 12, 14], e2: [1, 2, 4, 6], side: ["yes", "no", "fav", "both"], band: [[2, 98], [15, 85], [25, 75], [35, 65], [40, 60]], off: [0, 1, 2, 3], thru: [0, 1, 2], gap: [0, 4, 8] };
const lbView = () => (lbJob ? { status: lbJob.status, done: lbJob.done, total: lbJob.total, tested: lbJob.tested, olderPos: lbJob.olderPos, bothPos: lbJob.bothPos, coins: lbJob.coins, mfee: lbJob.mfee, bet: lbJob.bet, at: lbJob.finished || lbJob.started, secs: Math.round(((lbJob.finished || Date.now()) - lbJob.started) / 1000), rows: lbJob.rows || [], err: lbJob.err || "" } : { status: "none", rows: [] });
async function lbBestLoop(job) {
  try {
    const ctx = { S: {}, btcBy: new Map() }; for (const c of XS_COINS) ctx.S[c] = samplesWith(c) || [];
    const keys = Object.keys(LB_G), radix = keys.map((k) => LB_G[k].length), N = radix.reduce((a, b) => a * b, 1), good = []; job.total = N;
    for (let i0 = 0; i0 < N && job.status === "running"; i0++) {
      let i = i0; const q = { mfee: job.mfee, bet: job.bet, coins: job.coins.join(",") }; for (let a = 0; a < keys.length; a++) { const v = LB_G[keys[a]][i % radix[a]]; i = Math.floor(i / radix[a]); if (keys[a] === "band") { q.pmin = v[0]; q.pmax = v[1]; } else q[keys[a]] = v; }
      job.done++; if (+q.e2 >= +q.e1) continue;
      const r = xsRun(q, "limit", ctx), y = r.wins[3]; job.tested++;
      if (y.bets >= 300 && r.olderN >= 100 && r.newerN >= 100 && r.olderHalfRoi != null && r.newerHalfRoi != null) {
        if (r.olderHalfRoi > 0) { job.olderPos++; if (r.newerHalfRoi > 0) job.bothPos++; }
        good.push({ q: { e1: q.e1, e2: q.e2, side: q.side, pmin: q.pmin, pmax: q.pmax, off: q.off, thru: q.thru, gap: q.gap }, bets: y.bets, fill: y.fillPct, win: y.win, roi: y.roi, usd: y.usd, older: r.olderHalfRoi, newer: r.newerHalfRoi, olderN: r.olderN, newerN: r.newerN });
        good.sort((a, b) => b.older - a.older); if (good.length > 8) good.length = 8; job.rows = good;
      }
      if (job.tested % 5 === 0) { await new Promise((r2) => setTimeout(r2, 25)); try { fs.writeFileSync(LB_BEST_FILE(), JSON.stringify(job)); } catch {} }
    }
    if (job.status === "running") job.status = "done";
  } catch (e) { job.status = "error"; job.err = String(e.message || e).slice(0, 200); }
  job.finished = Date.now(); try { fs.writeFileSync(LB_BEST_FILE(), JSON.stringify(job)); } catch {}
}
app.post("/api/admin/xs/limit/best", users.requireOwner, wrap(async (req, res) => {
  const b = req.body || {}; if (lbJob && lbJob.status === "running") return res.json(lbView());
  const coins = String(b.coins || "").split(",").filter((c) => XS_COINS.includes(c)); if (!coins.length) throw new Error("Pick at least one coin.");
  lbJob = { status: "running", started: Date.now(), coins, mfee: xsNum(b.mfee, 25, 0, 100), bet: 10, done: 0, total: 0, tested: 0, olderPos: 0, bothPos: 0, rows: [] }; lbBestLoop(lbJob); res.json(lbView());
}));
app.post("/api/admin/xs/limit/best/stop", users.requireOwner, wrap(async (_req, res) => { if (lbJob && lbJob.status === "running") lbJob.status = "stopped"; res.json(lbView()); }));
app.get("/api/admin/xs/limit/best", users.requireOwner, wrap(async (_req, res) => res.json(lbView())));
// ---- Second-by-second recorder: once a second, every coin's current 15-minute market (yes/no ask) and spot price go to a daily file. Read-only study data; it never trades.
const TICK_DIR = () => path.join(process.env.DATA_DIR || "./data", "ticks");
let tickLast = 0, tickBuf = [], tickSeen = new Map(), tickBytes = null, tickFlushAt = 0, tickOk = true;
// Order-book snapshots (read-only study data): the top of the book at 10, 5 and 2 minutes before each close, so book size and imbalance can later be checked against who won. B lines in the same daily file.
const bookSeen = new Set();
function bookRec(ts, c, m) {
  const left = Math.round(m.close / 1000) - ts; for (const B of [600, 300, 120]) { if (left > B || left <= B - 5) continue; const key = m.ticker + "|" + B; if (bookSeen.has(key)) return; bookSeen.add(key); if (bookSeen.size > 600) for (const k of [...bookSeen].slice(0, 200)) bookSeen.delete(k);
    getJson(BASE + "/markets/" + encodeURIComponent(m.ticker)).then((j) => { const k = j.market || {}, g = (x) => (x == null || x === "" ? "" : String(Number(x))); tickBuf.push("B," + ts + "," + m.ticker + "," + B + "," + [k.yes_bid_dollars, k.yes_bid_size_fp ?? k.yes_bid_size, k.yes_ask_dollars, k.yes_ask_size_fp ?? k.yes_ask_size, k.no_bid_dollars, k.no_bid_size_fp ?? k.no_bid_size, k.no_ask_dollars, k.no_ask_size_fp ?? k.no_ask_size, k.volume_fp ?? k.volume, k.open_interest_fp ?? k.open_interest, k.liquidity_dollars ?? k.liquidity].map(g).join(",")); }).catch(() => {}); return; }
}
let commLast = 0, commBuf = [], commFlush = 0, commSeen = new Set(), commPruned = "";
function commRec(now, mkts) { // read-only: once a second, only in the last 90 seconds of each commodity market, so a late-exit rule can be tested on real second-by-second prices
  if (now - commLast < 1000) return; commLast = now; const ts = Math.floor(now / 1000);
  for (const c of COMM_SW) { const m = mkts[c]; if (!m || !m.ticker || !m.close || !(m.spot > 0)) continue; const left = (m.close - now) / 1000; if (!(left > 0 && left <= 90)) continue;
    if (!commSeen.has(m.ticker)) { commSeen.add(m.ticker); if (commSeen.size > 200) commSeen.delete(commSeen.values().next().value); commBuf.push("M," + c + "," + m.ticker + "," + m.close + "," + (m.target != null ? m.target : "")); }
    commBuf.push("T," + ts + "," + m.ticker + "," + (m.yesAsk != null ? m.yesAsk : "") + "," + (m.noAsk != null ? m.noAsk : "") + "," + m.spot); }
  if (now - commFlush > 5000 && commBuf.length) { commFlush = now; const txt = commBuf.join("\n") + "\n"; commBuf = [];
    try { fs.mkdirSync(TICK_DIR(), { recursive: true }); const d = new Date(now).toISOString().slice(0, 10).replace(/-/g, ""); fs.appendFile(path.join(TICK_DIR(), "comm90-" + d + ".csv"), txt, () => {});
      if (commPruned !== d) { commPruned = d; for (const f of fs.readdirSync(TICK_DIR())) { const mm = /^comm90-(\d{4})(\d{2})(\d{2})\.csv$/.exec(f); if (mm && now - Date.parse(mm[1] + "-" + mm[2] + "-" + mm[3]) > 45 * 86400000) { try { fs.unlinkSync(path.join(TICK_DIR(), f)); } catch {} } } }
    } catch {} }
}
function tickRec(now, mkts) {
  if (!tickOk || now - tickLast < 1000) return; tickLast = now; const ts = Math.floor(now / 1000);
  for (const c of XS_COINS) { const m = mkts[c]; if (!m || !m.ticker || !m.close || !(m.spot > 0)) continue;
    const key = m.ticker + "|" + (m.target || ""); if (!tickSeen.has(key)) { tickSeen.set(key, ts); tickBuf.push("M," + c + "," + m.ticker + "," + m.close + "," + (m.target != null ? m.target : "")); }
    bookRec(ts, c, m);
    tickBuf.push("T," + ts + "," + m.ticker + "," + (m.yesAsk != null ? m.yesAsk : "") + "," + (m.noAsk != null ? m.noAsk : "") + "," + m.spot); }
  if (tickSeen.size > 400) for (const [k, v] of tickSeen) if (ts - v > 7200) tickSeen.delete(k);
  if (now - tickFlushAt > 5000 && tickBuf.length) { tickFlushAt = now; const txt = tickBuf.join("\n") + "\n"; tickBuf = [];
    try { fs.mkdirSync(TICK_DIR(), { recursive: true }); const d = new Date(now).toISOString().slice(0, 10).replace(/-/g, ""); fs.appendFile(path.join(TICK_DIR(), "ticks-" + d + ".csv"), txt, () => {});
      if (tickBytes == null || Math.random() < 0.01) { let tot = 0; const files = fs.readdirSync(TICK_DIR()).filter((f) => /^ticks-\d{8}\.csv$/.test(f)).sort(); for (const f of files) tot += fs.statSync(path.join(TICK_DIR(), f)).size; tickBytes = tot; for (const f of files) if (Date.now() - Date.parse(f.slice(6, 10) + "-" + f.slice(10, 12) + "-" + f.slice(12, 14)) > 16 * 86400000) { try { fs.unlinkSync(path.join(TICK_DIR(), f)); } catch {} }
        if (tot > 600e6) { tickOk = false; console.log("TICKS recorder stopped: files over 600 MB"); } }
    } catch {} }
}
const normCdf = (z) => { const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; };
async function tickReport() {
  const dir = TICK_DIR(), files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^ticks-\d{8}\.csv$/.test(f)).sort() : [], meta = new Map(), tk = new Map(); let lines = 0, t0 = Infinity, t1 = 0;
  for (const f of files) for (const ln of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) { lines++;
    if (ln[0] === "M") { const p = ln.split(","); meta.set(p[2], { coin: p[1], close: +p[3] / 1000, target: p[4] === "" ? null : +p[4] }); }
    else if (ln[0] === "T") { const p = ln.split(","), t = +p[1], m = meta.get(p[2]); if (!m || t < m.close - 400 || t > m.close + 1) continue; if (t < t0) t0 = t; if (t > t1) t1 = t; let a = tk.get(p[2]); if (!a) tk.set(p[2], a = []); a.push([t, p[3] === "" ? null : +p[3], p[4] === "" ? null : +p[4], +p[5]]); } }
  const wins = []; for (const [tkr, a] of tk) { const m = meta.get(tkr); if (m.target == null || a.length < 120) continue; a.sort((x, y) => x[0] - y[0]); wins.push({ tkr, ...m, a }); }
  console.log("TICKS-REPORT-COVERAGE " + JSON.stringify({ files: files.length, lines, windows: wins.length, days: Math.round((t1 - t0) / 864) / 100, medianTicks: wins.length ? wins.map((w) => w.a.length).sort((x, y) => x - y)[wins.length >> 1] : 0 }));
  // who won each market, from Kalshi (a few at a time)
  const res = {}; let idx = 0; await Promise.all([0, 1, 2, 3].map(async () => { while (idx < wins.length) { const w = wins[idx++]; if (w.close * 1000 > Date.now() - 20000) continue; for (let tr = 0; tr < 2 && !res[w.tkr]; tr++) { try { const j = await getJson(BASE + "/markets/" + encodeURIComponent(w.tkr)), r = j.market && j.market.result; if (r === "yes" || r === "no") res[w.tkr] = r; } catch {} await new Promise((r2) => setTimeout(r2, 150)); } } }));
  const SECS = [45, 30, 20, 10, 5], THR = [3, 6, 10, 15], cells = {}, cal = {}, midT = t0 + (t1 - t0) / 2, byCoin = {};
  for (const w of wins) { const r = res[w.tkr]; if (!r) continue; const won = r === "yes", a = w.a;
    const rets = []; for (let i = 1; i < a.length; i++) if (a[i][0] <= w.close - 60 && a[i][0] - a[i - 1][0] <= 2 && a[i][3] > 0 && a[i - 1][3] > 0) rets.push(Math.log(a[i][3] / a[i - 1][3]) / Math.sqrt(a[i][0] - a[i - 1][0]));
    if (rets.length < 60) continue; const mu = rets.reduce((x, y) => x + y, 0) / rets.length, sig = Math.sqrt(rets.reduce((x, y) => x + (y - mu) * (y - mu), 0) / rets.length) || 1e-6;
    for (const s of SECS) { const cut = w.close - s; let k = -1; for (let i = a.length - 1; i >= 0; i--) if (a[i][0] <= cut) { k = i; break; } if (k < 0 || cut - a[k][0] > 2) continue;
      const seg = a.filter((x) => x[0] >= w.close - 60 && x[0] <= cut); if (seg.length < 0.6 * (60 - s)) continue;
      const A = seg.reduce((x, y) => x + y[3], 0) / seg.length, spot = a[k][3], rr = s / 60, E = A * (1 - rr) + spot * rr, sd = Math.max(1e-9 * spot, rr * spot * sig * Math.sqrt(s / 3)), fair = Math.min(0.999, Math.max(0.001, normCdf((E - w.target) / sd)));
      const yes = a[k][1], no = a[k][2]; const half = w.close < midT ? "o" : "n";
      if (s === 10) { const b = Math.min(9, Math.floor(fair * 10)), c = cal[b] || (cal[b] = { n: 0, yes: 0, fair: 0, ask: 0, na: 0 }); c.n++; if (won) c.yes++; c.fair += fair; if (yes != null) { c.ask += yes; c.na++; } }
      for (const [side, ask, pf] of [["yes", yes, fair], ["no", no, 1 - fair]]) { if (ask == null || ask >= 98 || ask < 1) continue; const cost = ask + 1 + strat.feeC(ask + 1); const edge = pf * 100 - cost;
        for (const th of THR) { if (edge < th) continue; const win = side === "yes" ? won : !won, pnl = ((win ? 100 : 0) - cost) / cost * 100, key = s + "|" + th, c = cells[key] || (cells[key] = { s, th, n: 0, w: 0, p: 0, e: 0, on: 0, op: 0, nn: 0, np: 0 }); c.n++; if (win) c.w++; c.p += pnl; c.e += edge; if (half === "o") { c.on++; c.op += pnl; } else { c.nn++; c.np += pnl; }
          if (s === 10 && th === 6) { const b = byCoin[w.coin] || (byCoin[w.coin] = { n: 0, p: 0 }); b.n++; b.p += pnl; } } } } }
  const r1 = (x) => Math.round(x * 10) / 10;
  for (const c of Object.values(cells).sort((x, y) => x.s - y.s || x.th - y.th)) console.log("TICKS-REPORT-CELL " + JSON.stringify({ secsLeft: c.s, minEdge: c.th, bets: c.n, win: r1(c.w / c.n * 100), roi: r1(c.p / c.n), avgEdge: r1(c.e / c.n), firstHalf: c.on ? { n: c.on, roi: r1(c.op / c.on) } : null, secondHalf: c.nn ? { n: c.nn, roi: r1(c.np / c.nn) } : null }));
  for (const b of Object.keys(cal).sort()) { const c = cal[b]; console.log("TICKS-REPORT-CAL10s " + JSON.stringify({ fairBucket: b * 10 + "-" + (b * 10 + 10), n: c.n, actualYes: r1(c.yes / c.n * 100), modelYes: r1(c.fair / c.n * 100), avgYesAsk: c.na ? r1(c.ask / c.na) : null })); }
  console.log("TICKS-REPORT-COIN10s6 " + JSON.stringify(Object.fromEntries(Object.entries(byCoin).map(([k, v]) => [k, { n: v.n, roi: r1(v.p / v.n) }]))));
  console.log("TICKS-REPORT done resolved=" + Object.keys(res).length + "/" + wins.length);
}
{ const REPORT_AT = Date.parse("2026-12-24T19:45:00-05:00"), flag = path.join(process.env.DATA_DIR || "./data", "tickreport-v1.done"); const iv = setInterval(() => { try { if (Date.now() < REPORT_AT || fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); tickReport().catch((e) => console.log("TICKS-REPORT failed " + e.message)); } catch {} }, 60000); if (iv.unref) iv.unref(); }
app.get("/api/admin/ticks/report", users.requireOwner, wrap(async (_req, res) => { res.json({ started: true }); tickReport().catch((e) => console.log("TICKS-REPORT failed " + e.message)); })); // run the study on whatever has been recorded so far (results go to the log)
// Order-book study (read-only): does bid-vs-ask size at 10/5/2 minutes before close predict who wins, beyond the price itself? Results go to the log as BOOK-REPORT lines.
async function bookReport() {
  const dir = TICK_DIR(), files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^ticks-\d{8}\.csv$/.test(f)).sort() : [], rows = [], num = (x) => (x === "" || x == null ? null : Number(x));
  for (const f of files) for (const ln of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) { if (ln[0] !== "B") continue; const p = ln.split(","); if (p.length < 12) continue;
    rows.push({ t: +p[1], tkr: p[2], B: +p[3], yb: num(p[4]), ybs: num(p[5]), ya: num(p[6]), yas: num(p[7]), nb: num(p[8]), nbs: num(p[9]), na: num(p[10]), nas: num(p[11]) }); }
  const tickers = [...new Set(rows.map((r) => r.tkr))], res = {}; let idx = 0;
  await Promise.all([0, 1, 2, 3].map(async () => { while (idx < tickers.length) { const t = tickers[idx++]; for (let tr = 0; tr < 2 && !res[t]; tr++) { try { const j = await getJson(BASE + "/markets/" + encodeURIComponent(t)), r = j.market && j.market.result; if (r === "yes" || r === "no") res[t] = r; } catch {} await new Promise((x) => setTimeout(x, 150)); } } }));
  const t0 = Math.min(...rows.map((r) => r.t)), t1 = Math.max(...rows.map((r) => r.t)), mid = (t0 + t1) / 2, r1 = (x) => Math.round(x * 10) / 10;
  console.log("BOOK-REPORT-COVERAGE " + JSON.stringify({ files: files.length, snapshots: rows.length, markets: tickers.length, resolved: Object.keys(res).length, days: rows.length ? Math.round((t1 - t0) / 864) / 100 : 0 }));
  const use = rows.filter((r) => res[r.tkr] && r.ybs != null && r.yas != null && r.ybs + r.yas > 0 && r.yb != null && r.ya != null).map((r) => ({ ...r, imb: (r.ybs - r.yas) / (r.ybs + r.yas), yes: res[r.tkr] === "yes", m: (r.yb + r.ya) / 2 * 100, half: r.t < mid ? "o" : "n" }));
  const BK = [[-1.01, -0.5], [-0.5, -0.15], [-0.15, 0.15], [0.15, 0.5], [0.5, 1.01]];
  for (const B of [600, 300, 120]) for (const [lo, hi] of BK) { const a = use.filter((r) => r.B === B && r.imb >= lo && r.imb < hi); if (a.length < 5) continue;
    console.log("BOOK-REPORT-CAL " + JSON.stringify({ secsLeft: B, imb: lo.toFixed(2) + ".." + hi.toFixed(2), n: a.length, actualYes: r1(a.filter((r) => r.yes).length / a.length * 100), midYes: r1(a.reduce((x, r) => x + r.m, 0) / a.length) })); }
  const cells = {};
  for (const r of use) for (const th of [0.2, 0.4, 0.6]) { if (Math.abs(r.imb) < th) continue; for (const mode of ["follow", "fade"]) {
    const sideYes = (r.imb > 0) === (mode === "follow"), ask = sideYes ? r.ya * 100 : r.na * 100; if (!(ask >= 5 && ask <= 95)) continue;
    const cost = ask + 1 + strat.feeC(ask + 1), win = sideYes ? r.yes : !r.yes, pnl = ((win ? 100 : 0) - cost) / cost * 100, key = r.B + "|" + th + "|" + mode, c = cells[key] || (cells[key] = { B: r.B, th, mode, n: 0, w: 0, p: 0, on: 0, op: 0, nn: 0, np: 0 });
    c.n++; if (win) c.w++; c.p += pnl; if (r.half === "o") { c.on++; c.op += pnl; } else { c.nn++; c.np += pnl; } } }
  for (const c of Object.values(cells).sort((a, b) => b.B - a.B || a.th - b.th || (a.mode < b.mode ? -1 : 1))) console.log("BOOK-REPORT-CELL " + JSON.stringify({ secsLeft: c.B, minImb: c.th, mode: c.mode, bets: c.n, win: r1(c.w / c.n * 100), roi: r1(c.p / c.n), firstHalf: c.on ? { n: c.on, roi: r1(c.op / c.on) } : null, secondHalf: c.nn ? { n: c.nn, roi: r1(c.np / c.nn) } : null }));
  console.log("BOOK-REPORT done");
}
app.get("/api/admin/book/report", users.requireOwner, wrap(async (_req, res) => { res.json({ started: true }); bookReport().catch((e) => console.log("BOOK-REPORT failed " + e.message)); })); // results go to the log
// Gold IFVG study (read-only, owner): a Reddit trader's gold futures rules tested on past gold prices; results go to the log as GOLDIFVG-* lines and are saved.
let goldRun = false;
app.post("/api/admin/goldifvg/run", users.requireOwner, wrap(async (req, res) => { if (goldRun) return res.json({ started: false, running: true }); goldRun = true; res.json({ started: true }); try { const gs = await import("./goldifvg.js"); await gs.goldStudy(Math.max(30, Math.min(365, Math.round(Number(req.query.days) || 180)))); } catch (e) { console.log("GOLDIFVG failed " + e.message); } goldRun = false; }));
app.get("/api/admin/goldifvg", users.requireOwner, wrap(async (_req, res) => { const gs = await import("./goldifvg.js"); res.json({ running: goldRun, last: gs.lastStudy() }); }));
// One-time runs of the two read-only studies (flag files stop repeats): the gold rules study, then the order-book study.
{ const flag = (n) => path.join(process.env.DATA_DIR || "./data", n), t = setTimeout(async () => { try {
  if (!fs.existsSync(flag("goldifvg-v2.done"))) { fs.writeFileSync(flag("goldifvg-v2.done"), "1"); goldRun = true; try { const gs = await import("./goldifvg.js"); await gs.goldStudy(180); } finally { goldRun = false; } }
  if (!fs.existsSync(flag("bookreport-v3.done"))) { fs.writeFileSync(flag("bookreport-v3.done"), "1"); await bookReport(); }
} catch (e) { console.log("STUDIES failed " + e.message); } }, 240000); if (t.unref) t.unref(); }
// Cross-market gap: the 15-minute market against the hourly price ladder that closes at the same moment.
const XM_SERIES = [["BTC", "KXBTC15M", "KXBTC"], ["ETH", "KXETH15M", "KXETH"]];
const xmD = (v) => { const x = Number(v); return Number.isFinite(x) ? x * 100 : null; };
async function xmScan() {
  const out = [];
  for (const [coin, s15, sH] of XM_SERIES) {
    let ev15 = [], evH = []; try { ev15 = (await getJson(BASE + "/events?series_ticker=" + s15 + "&status=open&with_nested_markets=true&limit=10")).events || []; evH = (await getJson(BASE + "/events?series_ticker=" + sH + "&status=open&with_nested_markets=true&limit=6")).events || []; } catch { continue; }
    const hourly = new Map(); for (const e of evH) { const ms = e.markets || []; if (ms[0]) hourly.set(Date.parse(ms[0].close_time), ms); }
    for (const e of ev15) for (const m of e.markets || []) {
      const ct = Date.parse(m.close_time), lad = hourly.get(ct), tg = Number(m.floor_strike); if (!lad || !(tg > 0)) continue;
      const bk = []; let tot = 0; for (const h of lad) { const b = xmD(h.yes_bid_dollars), a = xmD(h.yes_ask_dollars); if (b == null || a == null || a <= 0 || a > 100) continue; const mid = (b + a) / 2, lo = h.strike_type === "less" ? -Infinity : Number(h.floor_strike), hi2 = h.strike_type === "greater" ? Infinity : Number(h.cap_strike); if (!(lo < hi2)) continue; bk.push({ lo, hi: hi2, p: mid }); tot += mid; }
      if (bk.length < 6 || tot < 60 || tot > 160) continue;
      let above = 0; for (const b of bk) { if (b.lo >= tg) above += b.p; else if (b.hi > tg && isFinite(b.lo) && isFinite(b.hi)) above += b.p * (b.hi - tg) / (b.hi - b.lo); else if (b.hi > tg && !isFinite(b.lo)) { /* lower tail is entirely below */ } else if (b.hi === Infinity && b.lo < tg) above += b.p; }
      const implied = Math.max(1, Math.min(99, above / tot * 100)), yb = xmD(m.yes_bid_dollars), ya = xmD(m.yes_ask_dollars); if (yb == null || ya == null || ya <= 0 || ya > 100) continue;
      const yes = (yb + ya) / 2, buyYes = implied - ya - strat.feeC(ya), buyNo = (100 - implied) - (100 - yb) - strat.feeC(100 - yb), side = buyYes >= buyNo ? "yes" : "no";
      out.push({ coin, ticker: m.ticker, close: ct / 1000, target: tg, yes: Math.round(yes * 10) / 10, implied: Math.round(implied * 10) / 10, gap: Math.round((implied - yes) * 10) / 10, side, edge: Math.round(Math.max(buyYes, buyNo) * 10) / 10, ask: Math.round((side === "yes" ? ya : 100 - yb) * 10) / 10 });
    }
  }
  return out;
}
const XM_FILE = () => path.join(process.env.DATA_DIR || "./data", "xmarket.jsonl"), xmRes = new Map();
{ const last = new Map(); const t = setInterval(async () => { try { const r = await xmScan(); let add = ""; for (const x of r) { if (x.edge < 2) continue; const k = x.ticker, n = Date.now(); if (last.get(k) && n - last.get(k) < 120000) continue; last.set(k, n); add += JSON.stringify({ t: n, ...x }) + "\n"; } if (add) { fs.appendFileSync(XM_FILE(), add); try { const st = fs.statSync(XM_FILE()); if (st.size > 2000000) { const ls = fs.readFileSync(XM_FILE(), "utf8").trim().split("\n"); fs.writeFileSync(XM_FILE(), ls.slice(-4000).join("\n") + "\n"); } } catch {} } } catch {} }, 60000); if (t.unref) t.unref(); }
app.get("/api/admin/xs/xmarket", users.requireOwner, wrap(async (_req, res) => {
  const now = await xmScan(); let recs = []; try { recs = fs.readFileSync(XM_FILE(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch {}
  let calls = 0; for (const r of recs.slice(-300).reverse()) { if (r.close * 1000 + 120000 > Date.now() || xmRes.has(r.ticker) || calls >= 25) continue; calls++; try { const m = (await getJson(BASE + "/markets/" + r.ticker)).market; if (m && (m.result === "yes" || m.result === "no")) xmRes.set(r.ticker, m.result); } catch {} }
  const done = recs.filter((r) => xmRes.has(r.ticker)), seen = new Set(), uniq = done.filter((r) => (seen.has(r.ticker) ? false : seen.add(r.ticker)));
  let usd = 0, w = 0; for (const r of uniq) { const win = xmRes.get(r.ticker) === r.side, c = r.ask + strat.feeC(r.ask); if (win) w++; usd += (win ? 100 - c : -c) / c; }
  res.json({ now: now.sort((a, b) => b.edge - a.edge), logged: recs.length, settled: uniq.length, win: uniq.length ? Math.round(w / uniq.length * 1000) / 10 : null, roi: uniq.length ? Math.round(usd / uniq.length * 1000) / 10 : null, recent: recs.slice(-8).reverse().map((r) => ({ t: r.t, coin: r.coin, side: r.side, edge: r.edge, gap: r.gap, res: xmRes.get(r.ticker) || null })) });
}));
// ---- Analyst Picks scanner (admin; paper only, no orders) ----
// Kalshi's API has no analyst ratings, so the Buy % and analyst counts are kept in a small editable table (first filled from the app's Analyst picks list).
const AP_FILE = () => path.join(process.env.DATA_DIR || "./data", "analyst-picks.json");
const AP_SEED = { ANET: [100, 28], AMZN: [95, 58], BLK: [95, 20], APH: [95, 19], ADI: [94, 32], ASML: [93, 27], MSFT: [92, 52], BA: [90, 29], GOOGL: [89, 55], MA: [89, 45], TSM: [89, 19], META: [88, 57] };
const apLoad = () => { try { return JSON.parse(fs.readFileSync(AP_FILE(), "utf8")); } catch { const rows = {}; for (const [k, [pct, n]] of Object.entries(AP_SEED)) rows[k] = { pct, n }; return { rows, upd: 0 }; } };
const apNum = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const apMean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const apStd = (a) => { const m = apMean(a); return Math.sqrt(apMean(a.map((x) => (x - m) * (x - m)))); };
const apCorr = (a, b) => { const n = Math.min(a.length, b.length); if (n < 15) return 0; const x = a.slice(-n), y = b.slice(-n), mx = apMean(x), my = apMean(y); let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; } return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0; };
async function apOne(sym, row) {
  const ticker = "KX" + sym + "PERP", r = { sym, ticker, pct: row.pct, n: row.n, why: [], ok: false };
  let m; try { m = (await getJson(BASE + "/margin/markets/" + ticker)).market; } catch { r.why.push("No Kalshi perp for this stock"); return r; }
  const bid = apNum(m.bid), ask = apNum(m.ask), last = apNum(m.price), validAsk = ask != null && ask < 1e6 && ask > 0, validBid = bid != null && bid > 0;
  r.price = last; r.leverage = apNum(m.leverage_estimate); r.open = !!(m.schedule && m.schedule.is_open); r.vol24 = apNum(m.volume_24h_notional_value_dollars); r.oi = apNum(m.open_interest_notional_value_dollars);
  r.spreadPct = validAsk && validBid ? Math.round((ask - bid) / ((ask + bid) / 2) * 10000) / 100 : null;
  try { const f = await getJson(BASE + "/margin/funding_rates/estimate?ticker=" + ticker); r.funding = apNum(f.funding_rate); } catch { r.funding = null; }
  let cs = []; try { const now = Math.floor(Date.now() / 1000); cs = ((await getJson(BASE + "/margin/markets/" + ticker + "/candlesticks?start_ts=" + (now - 90 * 86400) + "&end_ts=" + now + "&period_interval=1440")).candlesticks || []).map((c) => apNum(c.price && c.price.close)).filter((x) => x > 0); } catch {}
  r.days = cs.length;
  if (cs.length >= 25) {
    const c = cs, last = c[c.length - 1], ma20 = apMean(c.slice(-20)), rets = []; for (let i = 1; i < c.length; i++) rets.push(c[i] / c[i - 1] - 1);
    r.ret5 = Math.round((last / c[c.length - 6] - 1) * 1000) / 10; r.ret20 = Math.round((last / c[c.length - 21] - 1) * 1000) / 10; r.aboveMa = last > ma20; r.volD = Math.round(apStd(rets.slice(-20)) * 1000) / 10; r.rets = rets;
    let n = 0, w = 0, sum = 0; for (let i = 20; i + 5 < c.length; i++) { if (c[i] > apMean(c.slice(i - 19, i + 1)) && c[i] / c[i - 20] > 1) { n++; const f = c[i + 5] / c[i] - 1; sum += f; if (f > 0) w++; } }
    r.rule = { n, win: n ? Math.round(w / n * 100) : null, avg: n ? Math.round(sum / n * 1000) / 10 : null };
  }
  // go / no-go
  if (row.pct < 85) r.why.push("Analyst Buy " + row.pct + "% is under 85%"); if (row.n < 15) r.why.push("Only " + row.n + " analysts");
  if (r.days < 25) r.why.push("Not enough price history"); else { if (!r.aboveMa) r.why.push("Price is below its 20-day average"); if (!(r.ret20 > 0)) r.why.push("Down over 20 days"); if (r.rule && r.rule.n >= 8 && r.rule.win < 50) r.why.push("That trend rule won only " + r.rule.win + "% of the time"); }
  if (!r.open) r.note = "Market closed, so the spread is not checked yet"; else if (r.spreadPct == null) r.why.push("No two-sided market (empty book)"); else if (r.spreadPct > 1) r.why.push("Spread is " + r.spreadPct + "% (costly to enter)");
  if (r.funding != null && r.funding > 0.0005) r.why.push("Longs pay high funding");
  if (r.vol24 != null && r.vol24 < 100000) r.why.push("Thin volume");
  r.ok = r.why.length === 0;
  r.score = Math.round((row.pct - 80) + Math.min(20, row.n / 3) + (r.ret20 > 0 ? Math.min(15, r.ret20) : 0) + (r.aboveMa ? 5 : 0) - (!r.open ? 0 : r.spreadPct == null ? 15 : Math.min(15, r.spreadPct * 3)) - (r.volD > 3 ? 5 : 0));
  return r;
}
app.get("/api/admin/analyst/picks", users.requireOwner, (_req, res) => { const d = apLoad(); res.json({ rows: Object.entries(d.rows).map(([sym, v]) => ({ sym, pct: v.pct, n: v.n })), upd: d.upd }); });
app.post("/api/admin/analyst/picks", users.requireOwner, wrap(async (req, res) => {
  const lines = String((req.body && req.body.text) || "").split(/\n+/), rows = {};
  for (const ln of lines) { const m = ln.trim().match(/^([A-Za-z.]{1,6})[\s,:=]+(\d{1,3})(?:\s*%)?(?:[\s,:]+(\d{1,3}))?/); if (m) rows[m[1].toUpperCase()] = { pct: Math.min(100, Number(m[2])), n: Number(m[3]) || 0 }; }
  if (!Object.keys(rows).length) throw new Error("Use one per line: SYMBOL buy% analysts, like AMZN 95 58.");
  if (Object.keys(rows).length > 60) throw new Error("Up to 60 stocks.");
  fs.writeFileSync(AP_FILE(), JSON.stringify({ rows, upd: Date.now() })); res.json({ ok: true, count: Object.keys(rows).length });
}));
app.get("/api/admin/analyst/scan", users.requireOwner, wrap(async (req, res) => {
  const d = apLoad(), syms = Object.keys(d.rows), out = [], risk = Math.max(1, Math.min(10000, Number(req.query.risk) || 10)), maxN = Math.max(1, Math.min(6, Math.round(Number(req.query.n) || 4)));
  let i = 0; await Promise.all([0, 1, 2].map(async () => { while (i < syms.length) { const s = syms[i++]; try { out.push(await apOne(s, d.rows[s])); } catch (e) { out.push({ sym: s, ok: false, why: ["Scan error: " + String(e.message || e).slice(0, 80)], score: -99 }); } } }));
  out.sort((a, b) => (b.ok - a.ok) || ((b.score || -99) - (a.score || -99)));
  // basket: best passing picks that do not move together (60-day daily return correlation under 0.7)
  const basket = []; for (const r of out) { if (!r.ok || basket.length >= maxN) continue; if (basket.every((b) => apCorr(b.rets || [], r.rets || []) < 0.7)) basket.push(r); }
  const per = basket.length ? risk / basket.length : 0;
  const plan = basket.map((r) => { const stopPct = Math.max(2, Math.round(r.volD * 2 * 10) / 10), notional = Math.round(per / (stopPct / 100) * 100) / 100, lev = r.leverage || 1; return { sym: r.sym, stopPct, notional, margin: Math.round(notional / Math.min(lev, 2) * 100) / 100, riskUsd: Math.round(per * 100) / 100 }; });
  for (const r of out) delete r.rets;
  res.json({ at: Date.now(), ratingsUpd: d.upd, total: out.length, passing: out.filter((r) => r.ok).length, picks: out, basket: basket.map((r) => r.sym), plan, risk });
}));
const CRISK_FILE = () => path.join(process.env.DATA_DIR || "./data", "combo-risk.json");
let crisk = null; const etDay = (t) => new Date(t || Date.now()).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const cbHeavy = new Map(), cbBusyOk = (req, res) => { if (cbIsOwn(req.uid)) return true; const t = Date.now(), last = cbHeavy.get(req.uid) || 0; if (t - last < 6000) { res.status(429).json({ error: "One moment, then try again." }); return false; } cbHeavy.set(req.uid, t); return true; }; // other accounts get one history check every few seconds
const cbIsOwn = (uid) => !uid || users.isOwner(uid), cbMine = (b, uid) => (cbIsOwn(uid) ? !b.uid || users.isOwner(b.uid) : b.uid === uid); // the owner keeps every older bot
const cbRisk = (uid) => { if (!crisk) { try { crisk = JSON.parse(fs.readFileSync(CRISK_FILE(), "utf8")); } catch { crisk = {}; } crisk = { perBetCap: 5, maxOpen: 25, dailyLoss: 20, profitGoal: 0, minCombo: 70, maxPrice: 0, ...crisk }; } if (!uid || users.isOwner(uid)) return crisk; /* every other account has its own, smaller limits */ if (!crisk.users) crisk.users = {}; return (crisk.users[uid] = { perBetCap: 2, maxOpen: 10, dailyLoss: 10, profitGoal: 0, minCombo: 70, maxPrice: 0, ...crisk.users[uid] }); };
const cbRiskSave = () => { try { fs.writeFileSync(CRISK_FILE(), JSON.stringify(crisk)); } catch {} };
// Combined daily profit stop: one dollar target for the owner's real stack bots and real combo bots together (today's settled profit minus losses). Once reached, every bot stops placing bets until tomorrow (ET). Raising or clearing the target resumes them.
const DAYSTOP_FILE = () => path.join(process.env.DATA_DIR || "./data", "day-stop.json");
let dayStop = null; const dsLoad = () => { if (!dayStop) { try { dayStop = JSON.parse(fs.readFileSync(DAYSTOP_FILE(), "utf8")); } catch { dayStop = {}; } if (!dayStop || typeof dayStop !== "object") dayStop = {}; } return dayStop; };
const dsSave = () => { try { fs.writeFileSync(DAYSTOP_FILE(), JSON.stringify(dsLoad())); } catch {} };
const dsHitToday = () => { const d = dsLoad(); return !!((d.target > 0 || d.loss > 0) && d.hit && d.hit.day === etDay()); };
const dsOwner = () => { const o = users.userList().find((u) => users.isOwner(u.uid)); return o ? o.uid : null; };
async function dsToday() { let stack = 0, weather = 0; const ow = dsOwner(); if (ow) { try { const p = await liveFor(ow).pnl(40000); if (p && Number.isFinite(p.day)) stack = p.day; } catch {} try { const w = wxGet(); if (w) weather = w.pnlToday(); } catch {} try { const r = rainGet(); if (r) weather += r.pnlToday(); } catch {} } const combo = cbLiveToday().pnl; let comm = 0, commBot = 0; if (ow) { try { const c = await liveFor(ow, "comm").dayByPrefix(commPrefixes()); comm = c.all; commBot = c.bot; } catch {} } const r2 = (x) => Math.round(x * 100) / 100; return { stack: r2(stack), combo, weather: r2(weather), comm: r2(comm), combined: r2(stack + commBot + combo + weather), all: r2(stack + combo + weather + comm) }; } // "combined" drives the daily stops (bots only); "all" is the side-menu total across crypto, weather and commodities
const wxStop = (on) => { try { const w = wxGet(); if (w) w.setDayStop(on); } catch {} };
let dsBusy = false;
async function dsCheck() {
  if (dsBusy) return; dsBusy = true;
  try {
    const d = dsLoad(), ow = dsOwner(); if (!ow) return; const LS = liveSides(ow), un = () => { d.hit = null; dsSave(); for (const x of LS) { try { x.setDayStop(false); } catch {} } wxStop(false); };
    if (!(d.target > 0) && !(d.loss > 0)) { if (d.hit) un(); return; }
    const t = await dsToday(), day = etDay();
    if (d.hit && d.hit.day !== day) un(); // a new day starts fresh
    if (d.hit) { const h = d.hit; // a stop stays on for the day, unless its own limit was changed to one that today's total has not reached
      if (h.kind === "loss" ? (!(d.loss > 0) || (h.limit !== d.loss && t.combined > -d.loss)) : (!(d.target > 0) || (h.limit !== d.target && t.combined < d.target))) { un(); console.log("DAYSTOP resumed: limit changed"); } else return; }
    const kind = d.target > 0 && t.combined >= d.target ? "profit" : d.loss > 0 && t.combined <= -d.loss ? "loss" : null;
    if (kind) { d.hit = { day, at: Date.now(), combined: t.combined, kind, limit: kind === "loss" ? d.loss : d.target }; dsSave(); for (const x of LS) { try { x.setDayStop(true); } catch {} } wxStop(true); console.log("DAYSTOP hit " + JSON.stringify({ kind, target: d.target, loss: d.loss, ...t })); }
  } catch {} finally { dsBusy = false; }
}
{ const t = setInterval(() => { dsCheck(); }, 10000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "daystop-migrate-v1.done"); const t = setTimeout(() => { // the per-page daily loss and profit stops are gone for the owner (the side menu now holds the only ones): clear the old values so nothing keeps acting unseen
  try { if (fs.existsSync(flag)) return; const ow = dsOwner(); if (!ow) return; fs.writeFileSync(flag, "1"); try { liveFor(ow).config({ dailyLossLimit: 0, profitOn: false }); } catch (e) { console.log("DAYSTOP-MIGRATE stack " + e.message); } const rk = cbRisk(); rk.dailyLoss = 0; rk.profitGoal = 0; cbRiskSave(); console.log("DAYSTOP-MIGRATE cleared the old per-page daily stops"); } catch {}
}, 30000); if (t.unref) t.unref(); }
app.get("/api/admin/daystop", users.requireOwner, wrap(async (_req, res) => { const d = dsLoad(); res.json({ target: d.target || 0, loss: d.loss || 0, hit: dsHitToday() ? d.hit : null, today: await dsToday() }); }));
app.post("/api/admin/daystop", users.requireOwner, wrap(async (req, res) => { const d = dsLoad(), b = req.body || {}, fx = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(1e7, Math.round(n * 100) / 100) : 0; }; if (b.target !== undefined) d.target = fx(b.target); if (b.loss !== undefined) d.loss = fx(b.loss); dsSave(); await dsCheck(); const t = await dsToday(); res.json({ target: d.target || 0, loss: d.loss || 0, hit: dsHitToday() ? d.hit : null, today: t }); }));
const cbLiveToday = (uid) => { let pnl = 0, open = 0, n = 0; const d = etDay(); for (const b of cbLoad()) { if (!cbMine(b, uid)) continue; for (const x of b.bets) { if (x.mode !== "live") continue; if (x.status === "open") open += x.cost || 0; if (x.status === "done" && etDay(x.closeAt) === d) { pnl += x.pnl || 0; n++; } } } const rk = cbRisk(uid); return { pnl: Math.round(pnl * 100) / 100, open: Math.round(open * 100) / 100, n, halt: rk.dailyLoss > 0 && pnl <= -rk.dailyLoss ? "loss" : cbIsOwn(uid) && dsHitToday() ? "profit" : rk.profitGoal > 0 && pnl >= rk.profitGoal ? "profit" : "" }; };
app.get("/api/admin/kcombo/risk", users.requireUser, (req, res) => res.json({ risk: { ...cbRisk(req.uid), users: undefined }, today: cbLiveToday(req.uid), on: cbLoad().filter((b) => cbMine(b, req.uid) && b.mode === "live" && b.on).length }));
app.post("/api/admin/kcombo/risk", users.requireUser, wrap(async (req, res) => {
  const b = req.body || {}, rk = cbRisk(req.uid), own = cbIsOwn(req.uid);
  if (b.action === "kill") { for (const x of cbLoad()) if (x.mode === "live" && cbMine(x, req.uid)) x.on = false; cbSave(); try { const send = comboSend(req.uid), l = await send("GET", "/communications/rfqs?status=open"); for (const r of l.rfqs || []) { try { await send("DELETE", "/communications/rfqs/" + encodeURIComponent(r.id || r.rfq_id)); } catch {} } } catch {} console.log("COMBO-BOT kill switch"); return res.json({ ok: true }); }
  const n = (v, d, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d));
  rk.perBetCap = n(b.perBetCap, rk.perBetCap, 1, 500); rk.maxOpen = n(b.maxOpen, rk.maxOpen, 1, 5000); rk.dailyLoss = n(b.dailyLoss, rk.dailyLoss, 0, 5000); rk.profitGoal = n(b.profitGoal, rk.profitGoal, 0, 5000); rk.minCombo = n(b.minCombo, rk.minCombo, 0, 99); rk.maxPrice = n(b.maxPrice, rk.maxPrice, 0, 99);
  if (!own) { rk.perBetCap = Math.min(rk.perBetCap, 25); rk.maxOpen = Math.min(rk.maxOpen, 250); rk.dailyLoss = Math.max(1, Math.min(rk.dailyLoss || 10, 500)); rk.minCombo = Math.max(50, rk.minCombo); } // other accounts always keep a daily loss limit
  cbRiskSave(); res.json({ ok: true, risk: { ...rk, users: undefined } });
}));
// 30-day combo report: once every live combo bot (the set that existed when this was switched on) has finished 30 full Eastern days, one full data report is sent to the owner's inbox and Telegram. The CSV stays downloadable from the combo page.
const cbRepFile = (n) => path.join(process.env.DATA_DIR || "./data", n);
function cbReport(bots) {
  const mm = (v) => (v < 0 ? "-$" : "$") + Math.abs(v).toFixed(2), f2 = (v) => Math.round(v * 100) / 100, rows = [], csv = ["bot,time_utc,legs,ask_cents,contracts,cost,win,pnl"], daily = {}; let T = { bets: 0, wins: 0, pnl: 0, cost: 0 };
  for (const b of bots) {
    const done = (b.bets || []).filter((x) => x.mode === "live" && x.status === "done").sort((p, q) => p.t - q.t), days = {};
    let cum = 0, peak = 0, dd = 0, win = 0, pnl = 0, cost = 0, px = 0, best = -1e9, worst = 1e9;
    for (const x of done) { const p = Number(x.pnl) || 0; cum += p; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); pnl += p; cost += Number(x.cost) || 0; px += Number(x.askCents) || 0; if (x.win) win++; best = Math.max(best, p); worst = Math.min(worst, p); const d = etDay(x.closeAt || x.t); days[d] = (days[d] || 0) + p; daily[d] = (daily[d] || 0) + p; csv.push([JSON.stringify(b.name), new Date(x.t).toISOString(), (x.legs || []).map((l) => (l.coin ? l.coin + ":" + l.side : l)).join("+"), x.askCents ?? "", x.contracts ?? "", x.cost ?? "", x.win ? 1 : 0, f2(p)].join(",")); }
    const dv = Object.values(days), R = b.rule || {};
    rows.push({ name: b.name, rule: R.n + "L/" + R.kmax + "-" + R.kmin + "m/" + R.minLeg + "%", created: etDay(b.created), bets: done.length, wins: win, winPct: done.length ? Math.round(win / done.length * 1000) / 10 : 0, pnl: f2(pnl), roi: cost ? Math.round(pnl / cost * 1000) / 10 : 0, avgPx: done.length ? Math.round(px / done.length * 10) / 10 : 0, maxDD: f2(dd), best: done.length ? f2(best) : 0, worst: done.length ? f2(worst) : 0, greenDays: dv.filter((v) => v > 0).length, redDays: dv.filter((v) => v < 0).length, skips: b.skips || 0 });
    T.bets += done.length; T.wins += win; T.pnl += pnl; T.cost += cost;
  }
  rows.sort((a, b) => b.pnl - a.pnl);
  const lines = ["KashCow live combo bots: 30-day report", ...rows.map((r, i) => `${i + 1}. ${r.name} (${r.rule}) ${r.bets} bets, ${r.winPct}% wins, ${r.pnl >= 0 ? "+" : "-"}$${Math.abs(r.pnl).toFixed(2)} (${r.roi}% ROI), avg ${r.avgPx}¢, max drop $${r.maxDD.toFixed(2)}, best ${mm(r.best)}, worst ${mm(r.worst)}, ${r.greenDays} green/${r.redDays} red days`), `All bots: ${T.bets} bets, ${T.bets ? Math.round(T.wins / T.bets * 1000) / 10 : 0}% wins, ${T.pnl >= 0 ? "+" : "-"}$${Math.abs(T.pnl).toFixed(2)}${T.cost ? " (" + Math.round(T.pnl / T.cost * 1000) / 10 + "% ROI)" : ""}`];
  return { rows, total: { ...T, pnl: f2(T.pnl) }, text: lines.join("\n"), csv: csv.join("\n") };
}
function cbReportCheck() {
  try {
    const doneF = cbRepFile("combo-30d-report.done"); if (fs.existsSync(doneF)) return;
    const setF = cbRepFile("combo-30d-set.json"), L = cbLoad(), live = L.filter((b) => b.mode === "live"); let ids;
    try { ids = JSON.parse(fs.readFileSync(setF, "utf8")); } catch { ids = live.map((b) => b.id); fs.mkdirSync(path.dirname(setF), { recursive: true }); fs.writeFileSync(setF, JSON.stringify(ids)); console.log("COMBO-30D-REPORT watching " + JSON.stringify(live.map((b) => ({ n: b.name, since: etDay(b.created) })))); }
    const bots = live.filter((b) => ids.includes(b.id)); if (!bots.length) return;
    const today = etDay(), full = (b) => Math.floor((Date.parse(today + "T12:00:00Z") - Date.parse(etDay(b.created) + "T12:00:00Z")) / 86400000) - 1; // completed Eastern days since the creation day
    if (!bots.every((b) => full(b) >= 30)) return;
    const r = cbReport(bots); fs.writeFileSync(cbRepFile("combo-30d-report.csv"), r.csv); fs.writeFileSync(cbRepFile("combo-30d-report.txt"), r.text); fs.writeFileSync(doneF, new Date().toISOString());
    console.log("COMBO-30D-REPORT " + JSON.stringify({ total: r.total, rows: r.rows }));
    for (const uid of new Set(bots.map((b) => b.uid))) { try { feed.add(uid, "report", r.text); } catch {} try { tg.send(uid, "report", r.text); } catch {} }
  } catch (e) { console.log("COMBO-30D-REPORT failed " + e.message); }
}
setInterval(cbReportCheck, 30 * 60000).unref?.(); setTimeout(cbReportCheck, 45000).unref?.();
app.get("/api/admin/kcombo/report.csv", users.requireOwner, (req, res) => { try { const f = cbRepFile("combo-30d-report.csv"); const csv = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : cbReport(cbLoad().filter((b) => b.mode === "live")).csv; res.setHeader("Content-Type", "text/csv"); res.send(csv); } catch (e) { res.status(500).json({ error: "Could not build the report." }); } });
let cbBusy = false;
const why = (bot, k) => { bot.skips = (bot.skips || 0) + 1; bot.why = bot.why || {}; bot.why[k] = (bot.why[k] || 0) + 1; };
// Shadow log: every combo signal a live bot skipped (with the reason, model chance, and Kalshi's price when it had one) is recorded and settled later, so we can see whether the skips were right. Places no orders.
const SHADOW = () => path.join(process.env.DATA_DIR || "./data", "combo-shadow.json");
let shadow = null, shKeys = null, shDirty = false; const shRes = new Map();
const shLoad = () => { if (!shadow) { try { shadow = JSON.parse(fs.readFileSync(SHADOW(), "utf8")); } catch { shadow = []; } if (!Array.isArray(shadow)) shadow = []; shKeys = new Set(shadow.map((x) => x.k)); } return shadow; };
const shAdd = (bot, why, legs, p, ask, closeAt) => { try { const L = shLoad(), k = bot.id + "|" + closeAt + "|" + legs.map((l) => l.ticker + l.side).join(","); if (shKeys.has(k)) return; shKeys.add(k); L.push({ k, t: Date.now(), bot: bot.name, why, closeAt, legs: legs.map((l) => ({ ticker: l.ticker, side: l.side, px: l.px })), p: Math.round(p * 10) / 10, ask: ask || null }); if (L.length > 8000) { for (const x of L.splice(0, 800)) shKeys.delete(x.k); } shDirty = true; } catch {} };
async function shSettle() { try { const L = shLoad(), now = Date.now(); let fetched = 0; for (const x of L) { if (x.done || now < x.closeAt + 90000) continue; const rs = []; for (const l of x.legs) { let r = shRes.get(l.ticker); if (!r && fetched < 6) { fetched++; try { r = ((await getJson(BASE + "/markets/" + encodeURIComponent(l.ticker))).market || {}).result; if (r === "yes" || r === "no") shRes.set(l.ticker, r); } catch {} } rs.push(r); } if (rs.every((r) => r === "yes" || r === "no")) { x.win = x.legs.every((l, i) => rs[i] === l.side); x.done = 1; shDirty = true; } else if (now > x.closeAt + 6 * 3600000) { x.done = 2; shDirty = true; } if (fetched >= 6) break; } if (shRes.size > 400) shRes.clear(); if (shDirty) { shDirty = false; fs.writeFileSync(SHADOW(), JSON.stringify(shLoad())); } } catch {} }
{ const t = setInterval(() => { shSettle(); }, 60000); if (t.unref) t.unref(); const t2 = setInterval(() => { try { const r = dayrule.shadowSummary(shLoad(), strat.feeC); if (r.settled) console.log("COMBOSHADOW-SUM " + JSON.stringify(r)); } catch {} }, 3600000); if (t2.unref) t2.unref(); }
const wxComboNow = () => { const ow = dsOwner(); if (!ow) return null; const w = wxGet(), r = rainGet(); return wxComboSim([...(w ? w.state.bets || [] : []), ...(r ? r.state.bets || [] : [])], strat.feeC); };
{ const t = setInterval(() => { try { const x = wxComboNow(); if (x && x.singles >= 20) console.log("WXCOMBO-SIM " + JSON.stringify(x)); } catch {} }, 6 * 3600000); if (t.unref) t.unref(); } // read-only weather combo what-if, every 6 hours once there are 20 settled weather bets
app.get("/api/admin/wxcombo", users.requireOwner, (_req, res) => res.json(wxComboNow() || {}));
// Permanent results ledger (results.jsonl): every settled bet in every market, swept every 30 minutes and filled backwards from whatever Kalshi and the app still hold.
async function resultsSweep() {
  let added = 0;
  for (const u of users.userList()) { const uid = u.uid; if (!uid) continue;
    try { if (users.hasKalshiKey(uid)) for (const mode of ["crypto", "comm"]) { const rep = await reportFor({ uidOverride: uid, query: { from: 0, to: Date.now() + 86400000, tz: 0, show: "live", mode }, headers: {} });
      added += addResults(rep.trades.map((x) => ({ uid, market: mode === "comm" ? "commodities" : (x.coin && COMM_SIDE.has(x.coin) ? "commodities" : "crypto"), bot: String(x.id || "").replace(/^live:/, ""), label: String(x.label || "").replace(/ \(live\)$/, ""), ticker: x.ticker, side: x.side, n: x.contracts, entry: x.entry, cost: x.cost, pnl: x.pnl, won: x.pnl > 0, t: x.t, src: "kalshi" }))); } } catch (e) { console.log("RESULTS sweep failed " + mode0(e)); }
    try { const sets = users.isOwner(uid) ? [["weather", wxGet()], ["rain", rainGet()]] : []; for (const [market, eng] of sets) { if (!eng) continue; added += addResults((eng.state.bets || []).filter((b) => b.status === "settled" && b.filled > 0 && Number.isFinite(b.pnl)).map((b) => ({ uid, market, bot: b.bot || market, label: b.bot || market, ticker: b.ticker, side: b.side, n: b.filled, entry: b.filled ? Math.round(b.cost / b.filled) : null, cost: Math.round(b.cost) / 100, pnl: Math.round(b.pnl) / 100, won: !!b.won, t: b.settledAt || b.t, src: "app" }))); } } catch {}
    try { for (const b of cbLoad()) { if (!cbMine(b, uid)) continue; added += addResults((b.bets || []).filter((x) => x.mode === "live" && x.status === "done" && Number.isFinite(x.pnl)).map((x) => ({ uid, market: "combo", bot: String(b.id), label: b.name || String(b.id), ticker: "combo:" + (x.id || x.closeAt || x.t), side: "combo", n: x.contracts, entry: null, cost: Number(x.cost) || 0, pnl: x.pnl, won: x.pnl > 0, t: Number(x.closeAt) || Number(x.t) || 0, src: "app" }))); } } catch {}
  }
  if (added) console.log("RESULTS added " + added);
}
const mode0 = (e) => (e && e.message) || String(e);
{ const t0 = setTimeout(() => resultsSweep().catch(() => {}), 120000), t = setInterval(() => resultsSweep().catch(() => {}), 1800000); if (t0.unref) t0.unref(); if (t.unref) t.unref(); }
app.get("/api/admin/results.csv", users.requireOwner, (_req, res) => { res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="kashcow-results.csv"' }); res.send(resultsCsv(readResults())); });
app.get("/api/admin/forward", users.requireOwner, (req, res) => res.json(forwardSummary(readResults(), Number(req.query.since) || 0)));
// Forward test vs backtest per bot (read-only): computed at boot+15 min and then daily, saved to forward-report.json
const FWD_FILE = () => path.join(process.env.DATA_DIR || "./data", "forward-report.json"); let fwdBusy = false;
async function fwdBuild() { if (fwdBusy) return; fwdBusy = true; try {
  const ow = wxOwnerUid(); if (!ow) return; const rows = readResults().filter((r) => r.uid === ow && (r.market === "crypto" || r.market === "commodities")), S = liveFor(ow).state, M = liveFor(ow, "comm").state, cache = {}, out = { built: Date.now(), bots: [] };
  for (const id of [...new Set([...(S.botIds || []), ...(M.botIds || []), ...rows.map((r) => r.bot)])]) { if (!id || id === "_other") continue; const mine = rows.filter((r) => r.bot === id); if (!mine.length) continue;
    const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : null, coin = assetFor(id); const label = (pr && pr.label) || (sv && sv.name) || id; if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner")) { out.bots.push({ id, label, market: mine[0].market, ...compareBot(mine, []) }); continue; }
    const c = hist.coinOk(coin) ? coin : "BTC", smp = cache[c] || (cache[c] = samplesWith(c)), bt = [], seen = new Set();
    try { backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: undefined, onTrade: (cl, pnl, cost, k0, side, rp) => { if (cost > 0 && !seen.has(cl)) { seen.add(cl); bt.push({ close: cl, r: rp / cost }); } } }); } catch {}
    out.bots.push({ id, label, market: mine[0].market, ...compareBot(mine, bt) }); await new Promise((r) => setImmediate(r)); }
  out.bots.sort((a, b) => (b.liveN || 0) - (a.liveN || 0)); fs.writeFileSync(FWD_FILE(), JSON.stringify(out)); console.log("FWD-REPORT " + JSON.stringify(out.bots.filter((b) => b.liveN >= 20).map((b) => ({ l: b.label, n: b.liveN, live: b.liveRoi, bt: b.btRoi, z: b.z, v: b.verdict }))));
} catch (e) { console.log("FWD-REPORT failed " + mode0(e)); } finally { fwdBusy = false; } }
{ const t0 = setTimeout(() => fwdBuild(), 900000), t = setInterval(() => fwdBuild(), 86400000); if (t0.unref) t0.unref(); if (t.unref) t.unref(); }
app.get("/api/admin/forward-vs-backtest", users.requireOwner, (req, res) => { if (req.query.refresh === "1") fwdBuild(); try { res.json(JSON.parse(fs.readFileSync(FWD_FILE(), "utf8"))); } catch { res.json({ built: 0, bots: [], note: "not built yet" }); } });
app.get("/api/admin/kcombo/shadow", users.requireOwner, (_req, res) => res.json(dayrule.shadowSummary(shLoad(), strat.feeC)));
// Price check on skipped low-chance combos: asks Kalshi's market makers what they would charge and stores it next to the combo's later result. It never accepts a quote and places no orders.
const lqQueue = [], lqSeen = new Set(), lqPer = new Map(), lqStat = { quoted: 0, none: 0, err: 0, extraSum: 0 };
function lqEnqueue(bot, legs, closeAt) {
  const k = closeAt + "|" + legs.map((l) => l.ticker + l.side).sort().join(","); if (lqSeen.has(k)) return; lqSeen.add(k);
  if (lqSeen.size > 3000) { let i = 0; for (const x of lqSeen) { lqSeen.delete(x); if (++i > 1500) break; } }
  const n = lqPer.get(closeAt) || 0; if (n >= 4) return; lqPer.set(closeAt, n + 1); if (lqPer.size > 50) lqPer.delete(lqPer.keys().next().value);
  lqQueue.push({ uid: bot.uid, botId: bot.id, botName: bot.name, closeAt, legs: legs.map((l) => ({ coin: l.coin, side: l.side, ticker: l.ticker })), key: bot.id + "|" + closeAt + "|" + legs.map((l) => l.ticker + l.side).join(",") });
  if (lqQueue.length > 30) lqQueue.splice(0, lqQueue.length - 30);
}
async function lqDrain() {
  try {
    const now = Date.now(); while (lqQueue.length && lqQueue[0].closeAt - now < 120000) lqQueue.shift(); if (!lqQueue.length) return;
    const it = lqQueue[0]; for (const [, v] of comboPending) if (v.uid === it.uid) return; // never step on a price the person is looking at
    lqQueue.shift(); const row = shLoad().find((x) => x.k === it.key); if (!row || row.ask) return;
    try { const q = await comboDoQuote(it.uid, it.legs.map((l) => ({ coin: l.coin, side: l.side })), 5); row.ask = q.askCents; row.mult = q.multCents; shDirty = true; lqStat.quoted++; lqStat.extraSum += q.extraPct; comboPending.delete(q.token); try { await comboSend(it.uid)("DELETE", "/communications/rfqs/" + encodeURIComponent(q.token)); } catch {} }
    catch (e) { if (/No market maker/.test(String(e.message))) { row.nq = 1; lqStat.none++; } else lqStat.err++; shDirty = true; }
  } catch {}
}
{ const t = setInterval(() => { if (lqStat.quoted + lqStat.none + lqStat.err) console.log("COMBOLOW-STAT " + JSON.stringify({ quoted: lqStat.quoted, noQuote: lqStat.none, errors: lqStat.err, avgExtraPct: lqStat.quoted ? Math.round(lqStat.extraSum / lqStat.quoted * 10) / 10 : null })); }, 3600000); if (t.unref) t.unref(); }
async function cbTick() {
  if (cbBusy) return; cbBusy = true;
  try {
    const L = cbLoad(), now = Date.now(), day = etDay(); let touched = false, settled = 0;
    for (const bot of L) {
      for (const bt of bot.bets) { if (bt.status !== "open" || now < bt.closeAt + 60000 || settled >= 3) continue; settled++;
        try { const rs = []; for (const l of bt.legs) rs.push(((await getJson(BASE + "/markets/" + encodeURIComponent(l.ticker))).market || {}).result); if (rs.every((x) => x === "yes" || x === "no")) { bt.win = bt.legs.every((l, i) => rs[i] === l.side); bt.status = "done"; bt.fee = bt.mode === "live" ? cbFee(bt.contracts, bt.cost) : undefined; bt.pnl = bt.mode === "live" ? (bt.win ? bt.contracts - bt.cost : -bt.cost) - bt.fee : (bt.win ? bt.stake * (100 - bt.cost) / bt.cost : -bt.stake); bt.pnl = Math.round(bt.pnl * (bt.mode === "live" ? 10000 : 100)) / (bt.mode === "live" ? 10000 : 100); touched = true; } else if (now > bt.closeAt + 1500000) { bt.status = "void"; touched = true; } } catch {} }
      if (!bot.on) continue; const R = bot.rule, ms = {};
      for (const c of R.coins) { const d = chartData(c, { trace: false }); if (d && d.market && d.market.yes != null && d.market.no != null) ms[c] = d.market; }
      const first = Object.values(ms)[0]; if (!first) continue;
      const secs = first.secondsLeft, key = Math.round((now / 1000 + secs) / 900) * 900;
      if (bot.fired[key] || secs > R.kmax * 60 || secs < Math.max(R.kmin * 60, 40)) { if (!bot.fired[key] && secs < Math.max(R.kmin * 60, 40) && secs > 0) { bot.fired[key] = 1; (bot.why || (bot.why = {})).noSetup = ((bot.why || {}).noSetup || 0) + 1; touched = true; } continue; }
      const lg = []; for (const [c, m] of Object.entries(ms)) { const side = m.yes >= m.no ? "yes" : "no", px = side === "yes" ? m.yes : m.no; if (px >= R.minLeg && px <= 99) lg.push({ coin: c, side, px, ticker: m.ticker }); }
      if (lg.length < R.n) continue; lg.sort((a, b) => b.px - a.px);
      const subs = (arr, r) => { const out = []; const rec = (i, cur) => { if (cur.length === r) { out.push(cur.slice()); return; } for (let j = i; j < arr.length; j++) { cur.push(arr[j]); rec(j + 1, cur); cur.pop(); } }; rec(0, []); return out; };
      let combos = (R.mode === "all" ? subs(lg.slice(0, 7), R.n) : [lg.slice(0, R.n)]).map((u) => ({ u, p: u.reduce((a, x) => a * x.px / 100, 1) * 100 })).filter((x) => x.p >= R.minCombo).sort((a, b) => b.p - a.p).slice(0, R.mode === "all" ? R.maxCombos : 1);
      bot.fired[key] = 1; touched = true; let retry = false; for (const k of Object.keys(bot.fired)) if (Number(k) < key - 7200) delete bot.fired[k];
      for (const { u, p } of combos) {
        const legs = u.map((x) => ({ coin: x.coin, side: x.side, px: x.px, ticker: x.ticker }));
        if (bot.mode === "paper") { const c = p * (1 + R.markup / 100) + 1; if (!(c >= 1 && c < 99)) continue; bot.bets.push({ t: now, closeAt: key * 1000, legs, p: Math.round(p * 10) / 10, cost: Math.round((c + strat.feeC(c)) * 100) / 100, stake: R.bet, mode: "paper", status: "open" }); continue; }
        try {
          const rk = cbRisk(bot.uid), lt = cbLiveToday(bot.uid), stake = Math.min(R.bet, rk.perBetCap);
          if (!cbIsOwn(bot.uid) && !users.isSubscribed(bot.uid)) { why(bot, "error"); continue; } // live combos for other accounts need an active subscription
          if (p < rk.minCombo) { why(bot, "lowChance"); shAdd(bot, "lowChance", legs, p, null, key * 1000); lqEnqueue(bot, legs, key * 1000); continue; }
          if (lt.halt) { why(bot, "stoppedForDay"); continue; }
          if (lt.open + stake > rk.maxOpen) { why(bot, "maxOpen"); continue; }
          if ((bot.spent[day] || 0) + stake > bot.dailyCap) { why(bot, "dailyCap"); continue; }
          const q = await comboDoQuote(bot.uid, legs.map((l) => ({ coin: l.coin, side: l.side })), stake);
          if (rk.maxPrice > 0 && q.askCents > rk.maxPrice) { retry = true; why(bot, "priceCap"); shAdd(bot, "priceCap", legs, p, q.askCents, key * 1000); console.log("COMBO-BOT skip over max price " + JSON.stringify({ bot: bot.name, ask: q.askCents, max: rk.maxPrice })); continue; }
          if (q.askCents > q.multCents * (1 + bot.maxExtra / 100) || q.cost + (bot.spent[day] || 0) > bot.dailyCap || q.cost + lt.open > rk.maxOpen) { retry = true; why(bot, "priceTooHigh"); shAdd(bot, "priceTooHigh", legs, p, q.askCents, key * 1000); console.log("COMBO-BOT skip " + JSON.stringify({ bot: bot.name, ask: q.askCents, mult: q.multCents, max: bot.maxExtra })); continue; }
          const r = await comboDoBet(bot.uid, q.token); bot.spent[day] = (bot.spent[day] || 0) + r.cost;
          bot.bets.push({ t: now, closeAt: r.closeAt, legs, p: Math.round(p * 10) / 10, cost: r.cost, contracts: r.contracts, askCents: q.askCents, mode: "live", status: "open" }); console.log("COMBO-BOT live " + JSON.stringify({ bot: bot.name, ask: q.askCents, cost: r.cost }));
        } catch (e) { retry = true; why(bot, /No market maker/.test(String(e.message)) ? "noQuote" : "error"); console.log("COMBO-BOT live failed " + String(e.message || e).slice(0, 160)); }
      }
      if (retry) { bot.tries = bot.tries || {}; bot.tries[key] = (bot.tries[key] || 0) + 1; if (bot.tries[key] < 3) delete bot.fired[key]; for (const k of Object.keys(bot.tries)) if (Number(k) < key - 7200) delete bot.tries[k]; }
      if (bot.bets.length > 400) bot.bets = bot.bets.slice(-300); touched = true;
    }
    await lqDrain(); // read-only price check of skipped low-chance combos (one per tick, never bought)
    if (touched) cbSave();
  } catch (e) { console.log("COMBO-BOT tick " + String(e.message || e).slice(0, 160)); }
  cbBusy = false;
}
{ const t = setInterval(() => { cbTick().catch(() => { cbBusy = false; }); }, 5000); if (t.unref) t.unref(); }
app.get("/api/admin/kcombo/bets", users.requireOwner, (_req, res) => { let out = []; try { out = fs.readFileSync(path.join(process.env.DATA_DIR || "./data", "combo-bets.jsonl"), "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x)).filter((r) => r.ok && r.closeAt > Date.now()); } catch {} res.json({ bets: out.slice(-20) }); });
app.get("/api/live/estimate", users.requireUser, wrap(async (req, res) => { // combined estimate for the chosen bots: what their past trades would have made per day if every bet were the live per-bet amount
  const ids = String(req.query.ids || "").split(",").filter((id) => id && followable(req.uid, id)).slice(0, 25), amt = Math.min(1e6, Math.max(1, Number(req.query.amt) || 5)), days = 30, from = Date.now() - days * 86400000;
  const et = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const tr = ids.flatMap((id) => readTrades(id).map((x) => ({ ...x, bot: id }))).filter((x) => x.t >= from && Number.isFinite(x.ret) && !fakeFill(x)).sort((a, b) => a.t - b.t);
  if (!tr.length) return res.json({ ok: true, bots: ids.length, trades: 0 });
  // Fill rate: of the markets a bot traded on paper since this account's first real order, the share where a real order actually filled. Real orders skip or miss many signals, so paper profit is scaled by it.
  const fr = {}, allMk = new Set(), fillMk = new Set(); let t0 = Infinity; const ords = [];
  for (const r of ledgerRows()) if (r.uid === req.uid && r.bot) { ords.push(r); if (r.t < t0) t0 = r.t; }
  if (ords.length) {
    const fl = new Set(ords.filter((o) => Number(o.filled) > 0).map((o) => o.bot + "|" + o.ticker)), pm = {};
    for (const x of tr) if (x.t >= t0) { const k = x.bot + "|" + x.ticker; (pm[x.bot] || (pm[x.bot] = new Set())).add(k); allMk.add(k); if (fl.has(k)) fillMk.add(k); }
    for (const id of ids) { const m = pm[id]; if (m && m.size >= 8) fr[id] = Math.min(1, [...m].filter((k) => fl.has(k)).length / m.size); }
  }
  const fAll = allMk.size >= 8 ? Math.min(1, fillMk.size / allMk.size) : 1, fOf = (id) => (fr[id] != null ? fr[id] : fAll);
  const byDay = {}; for (const x of tr) (byDay[et(x.t)] || (byDay[et(x.t)] = [])).push(x);
  const first = tr[0].t, span = Math.max(1, Math.min(days, Math.ceil((Date.now() - first) / 86400000))), out = []; let tot = 0, ptot = 0, ddSum = 0, ddWorst = 0;
  for (const [d, l] of Object.entries(byDay)) { let c = 0, pc = 0, pk = 0, dd = 0; for (const x of l) { c += x.ret * amt * fOf(x.bot); pk = Math.max(pk, c); dd = Math.max(dd, pk - c); pc += x.ret * amt; } tot += c; ptot += pc; ddSum += dd; ddWorst = Math.max(ddWorst, dd); out.push({ d, pnl: c, dd }); }
  const today = byDay[et(Date.now())] ? out.find((o) => o.d === et(Date.now())) : null;
  let real = null; // what this account really made over the same days (settled markets, after fees), so the estimate can be checked against it
  if (users.hasKalshiKey(req.uid)) { try { const rows = await liveFor(req.uid).settled(), num = (x) => Number(x) || 0, td = et(Date.now()); let sum = 0, n = 0, tdp = 0; for (const r of rows) { const t = Date.parse(r.last_updated_ts || r.settled_time); if (!(t >= first) || num(r.market_exposure_dollars) !== 0) continue; const p = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars); sum += p; n++; if (et(t) === td) tdp += p; } real = { perDay: sum / span, today: tdp, n }; } catch {} }
  res.json({ ok: true, bots: ids.length, trades: tr.length, span, perDay: tot / span, ddPerDay: ddSum / span, worstDD: ddWorst, today: today ? { pnl: today.pnl, dd: today.dd } : { pnl: 0, dd: 0 }, amt, real, paperPerDay: ptot / span, fill: ords.length ? Math.round(fAll * 100) : null, thin: tr.length < 150 || span < 7 });
}));
// Last three 5-minute candles of a coin (for the live page): downloaded every 15 seconds per coin, the newest one follows the live price in between
const cand5 = new Map();
app.get("/api/live/candles", users.requireUser, wrap(async (req, res) => {
  const coin = String(req.query.coin || "").toUpperCase(), prod = coin === "BTC" ? "BTC-USD" : feedsC[coin] && feedsC[coin].product;
  if (!prod || /^(Metal|Commodities)\./.test(prod)) return res.json({ coin, c: [] });
  let hit = cand5.get(coin);
  if (!hit || Date.now() - hit.t > 15000) {
    const rows = await getJson("https://api.exchange.coinbase.com/products/" + prod + "/candles?granularity=300");
    hit = { t: Date.now(), c: (Array.isArray(rows) ? rows : []).slice(0, 3).reverse().map((x) => ({ t: x[0], l: x[1], h: x[2], o: x[3], c: x[4] })) }; cand5.set(coin, hit);
  }
  // between downloads the newest candle follows the live price, and a new candle starts on the 5-minute mark
  let c = hit.c.map((x) => ({ ...x })); const sp = Number(chartData(coin, { trace: false }).spot), nowS = Math.floor(Date.now() / 1000);
  if (c.length && sp > 0) {
    const last = c[c.length - 1], slot = nowS - (nowS % 300);
    if (slot > last.t) c = [...c.slice(-2), { t: slot, o: last.c, h: Math.max(last.c, sp), l: Math.min(last.c, sp), c: sp }];
    else { last.c = sp; last.h = Math.max(last.h, sp); last.l = Math.min(last.l, sp); }
  }
  res.json({ coin, c });
}));
const markRest = new Map(); // ticker -> { t, v }: bids read from Kalshi's market page when the quote stream has been quiet (a quiet market sends no updates, so its price would otherwise go missing)
app.get("/api/live/marks", users.requireUser, wrap(async (req, res) => { // live sell prices (bids) of the markets a user has open, from the real-time Kalshi quote feed
  // Long poll: if the caller already holds the current prices (its signature `s`), wait up to 8 seconds for a change before answering, so an unchanged price costs nothing
  const cn = (x) => { const n = Math.round(parseFloat(x) * 100); return Number.isFinite(n) ? n : null; }, tks = String(req.query.t || "").split(",").filter((x) => /^[A-Z0-9.-]{3,60}$/.test(x)).slice(0, 10);
  const sigOf = (o) => Object.keys(o).sort().map((k) => k + ":" + o[k].yb + ":" + o[k].nb).join("|");
  const compute = async () => {
    const out = {};
    for (const t of tks) {
      qWatch(t); const q = qt[t];
      if (q && Date.now() - q.ts < 8000) { out[t] = { yb: 100 - q.na, nb: 100 - q.ya, age: Date.now() - q.ts }; continue; }
      let r = markRest.get(t);
      if (!r || Date.now() - r.t > 2500) { try { const m = ((await getJson(BASE + "/markets/" + encodeURIComponent(t))) || {}).market || {}, yb = cn(m.yes_bid_dollars), nb = cn(m.no_bid_dollars); r = { t: Date.now(), v: yb != null && nb != null ? { yb, nb, age: 0 } : null }; markRest.set(t, r); } catch { r = r || null; } }
      if (r && r.v) out[t] = r.v; else if (q && Date.now() - q.ts < 60000) out[t] = { yb: 100 - q.na, nb: 100 - q.ya, age: Date.now() - q.ts };
    }
    return out;
  };
  let gone = false; req.on("close", () => { gone = true; });
  const had = String(req.query.s || ""), end = Date.now() + 8000; let out = await compute(), sig = sigOf(out);
  while (had && sig === had && Date.now() < end && !gone) { await new Promise((r) => setTimeout(r, 100)); out = await compute(); sig = sigOf(out); }
  if (!gone) res.json({ ...out, _s: sig });
}));
// Real-money results of each preset bot (joined from the order ledger and Kalshi's settled markets), shown next to the bot's simulated numbers
const botLedgerMemo = { sig: "", by: new Map() };
function botsByTicker(uid) { // uid -> ticker -> Set(bot ids)
  try {
    const st = fs.statSync(LEDGER()), sig = st.size + ":" + st.mtimeMs;
    if (botLedgerMemo.sig !== sig) { const by = new Map(); for (const ln of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (!ln) continue; let r; try { r = JSON.parse(ln); } catch { continue; } if (!r.uid || !r.ticker || !r.bot) continue; if (!by.has(r.uid)) by.set(r.uid, new Map()); const m = by.get(r.uid); if (!m.has(r.ticker)) m.set(r.ticker, new Set()); m.get(r.ticker).add(r.bot); } botLedgerMemo.sig = sig; botLedgerMemo.by = by; }
  } catch { return new Map(); }
  return botLedgerMemo.by.get(uid) || new Map();
}
app.get("/api/live/compare", users.requireUser, wrap(async (req, res) => { // why paper and real results differ today: every paper trade of the followed bots is matched to what really happened with that signal
  const ids = (liveOf(req).state.botIds || []).slice(0, 25), amt = Math.min(1e6, Math.max(1, Number(req.query.amt) || 5)), et = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), td = et(Date.now()), nm = botNames(req.uid);
  const rd = (f) => { const o = []; try { for (const ln of fs.readFileSync(f, "utf8").split("\n")) { if (!ln) continue; try { const r = JSON.parse(ln); if (r.uid === req.uid && et(r.t) === td) o.push(r); } catch {} } } catch {} return o; };
  const orders = rd(LEDGER()), skips = rd(SKIPS()), num = (x) => Number(x) || 0, out = [], tot = { n: 0, paper: 0, real: 0 };
  for (const id of ids) {
    const paper = readTrades(id).filter((x) => et(x.t) === td && Number.isFinite(x.ret)), by = new Map();
    for (const x of paper) { const g = by.get(x.ticker) || { paper: 0, n: 0 }; g.paper += x.ret * amt; g.n++; by.set(x.ticker, g); }
    const cat = {}, add = (k, g) => { const c = cat[k] || (cat[k] = { markets: 0, paper: 0 }); c.markets++; c.paper += g.paper; };
    for (const [tk, g] of by) {
      const os = orders.filter((o) => o.bot === id && o.ticker === tk), sk = skips.filter((o) => o.bot === id && o.ticker === tk);
      if (os.some((o) => num(o.filled) > 0)) add(os.every((o) => num(o.filled) >= num(o.wanted)) ? "Bought" : "Bought (partly)", g);
      else if (os.length) add(os.some((o) => o.status === "duplicate") ? "Duplicate order" : o2(os[0]), g);
      else if (sk.length) add("Skipped: " + sk[0].skipped, g);
      else add("No order attempted", g);
    }
    function o2(o) { return o.status === "error" ? "Order failed" : "Missed (no fill)"; }
    const p = paper.reduce((a, x) => a + x.ret * amt, 0); tot.n += paper.length; tot.paper += p;
    out.push({ id, label: nm[id] || id, trades: paper.length, paper: p, cat: Object.entries(cat).map(([k, v]) => ({ k, markets: v.markets, paper: v.paper })).sort((a, b) => b.paper - a.paper) });
  }
  const real = { orders: orders.length, filled: orders.filter((o) => num(o.filled) > 0).length, spent: orders.reduce((a, o) => a + num(o.cost), 0) / 100 };
  res.json({ day: td, amt, bots: out, paper: tot, real });
}));
const bybotH = async (req, res) => {
  if (!users.hasKalshiKey(req.uid)) return res.json({ bots: {} });
  let rows = []; try { rows = await liveFor(req.uid).settled(); } catch {}
  const tk = botsByTicker(req.uid), live = liveFor(req.uid).state, num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; }, out = {};
  const botOf = new Map(); for (const o of live.orders || []) if (o.ticker && o.bot && !botOf.has(o.ticker)) botOf.set(o.ticker, new Set([o.bot]));
  for (const r of rows) {
    if (!(num(r.fees_paid_dollars) || num(r.realized_pnl_dollars) || num(r.total_traded_dollars))) continue;
    const bs = tk.get(r.ticker) || botOf.get(r.ticker); if (!bs || !bs.size) continue;
    const pnl = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars), share = 1 / bs.size;
    for (const b of bs) { const x = out[b] || (out[b] = { n: 0, wins: 0, pnl: 0 }); x.n += share; if (pnl > 0) x.wins += share; x.pnl += pnl * share; }
  }
  const ex = {}; // planned vs actual per bot, from the order ledger: price seen when the signal fired vs the price paid, and how much of the wanted size filled
  try { for (const ln of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (!ln) continue; let r; try { r = JSON.parse(ln); } catch { continue; } if (r.uid !== req.uid || !r.bot) continue; const e = ex[r.bot] || (ex[r.bot] = { o: 0, miss: 0, want: 0, fill: 0, sl: 0, sn: 0, cost: 0 }); e.o++; e.want += num(r.wanted); e.fill += num(r.filled); if (!num(r.filled)) e.miss++; else if (r.cost && r.saw != null) { e.sl += (num(r.cost) / num(r.filled) - num(r.saw)) * num(r.filled); e.sn += num(r.filled); e.cost += num(r.cost); } } } catch {}
  for (const [id, e] of Object.entries(ex)) { const x = out[id] || (out[id] = { n: 0, wins: 0, pnl: 0 }); x.orders = e.o; x.missed = e.miss; x.fillPct = e.want ? Math.round(e.fill / e.want * 100) : null; x.slip = e.sn ? Math.round(e.sl / e.sn * 10) / 10 : null; x.entry = e.sn ? Math.round(e.cost / e.sn * 10) / 10 : null; }
  try { // paper vs real since this account's first order: markets the bot traded on paper, how many really filled, and what paper made on the same markets
    let t0 = Infinity; const fl = new Set();
    for (const ln of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (!ln) continue; let r; try { r = JSON.parse(ln); } catch { continue; } if (r.uid !== req.uid || !r.bot) continue; if (r.t < t0) t0 = r.t; if (num(r.filled) > 0) fl.add(r.bot + "|" + r.ticker); }
    for (const id of Object.keys(out)) { const mk = new Map(); for (const x of readTrades(id)) if (x.t >= t0 && x.ticker) mk.set(x.ticker, (mk.get(x.ticker) || 0) + num(x.pnl)); if (mk.size < 5) continue; let f = 0, pp = 0; for (const [tk, p] of mk) { pp += p; if (fl.has(id + "|" + tk)) f++; } out[id].sig = mk.size; out[id].fillMk = f; out[id].paperPnl = Math.round(pp * 100) / 100; }
  } catch {}
  for (const b of Object.keys(out)) { out[b].n = Math.round(out[b].n); out[b].wins = Math.round(out[b].wins); out[b].pnl = Math.round(out[b].pnl * 100) / 100; }
  res.json({ bots: out });
};
const COMMREC_FILE = () => path.join(process.env.DATA_DIR || "./data", "comm-record-from.json");
function commRecFrom(uid) { let j = {}; try { j = JSON.parse(fs.readFileSync(COMMREC_FILE(), "utf8")); } catch {} if (!j[uid]) { j[uid] = Date.now(); try { fs.mkdirSync(path.dirname(COMMREC_FILE()), { recursive: true }); fs.writeFileSync(COMMREC_FILE(), JSON.stringify(j)); } catch {} } return j[uid]; }
app.get("/api/live/botstats", users.requireUser, wrap(async (req, res) => { // each followed bot's own record from its saved trades, scaled to the live bet amount
  const ids = String(req.query.ids || "").split(",").filter((id) => id && followable(req.uid, id)).slice(0, 25), amt = Math.min(1e6, Math.max(1, Number(req.query.amt) || 5)), et = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), list = liveBots(req.uid), out = {};
  const recFrom = liveSide(req) === "comm" ? commRecFrom(req.uid) : 0; // the commodities page counts a bot's record only from the day it went live, so earlier paper trades do not show
  const ords = []; let t0 = Infinity; // real orders: what share of each bot's paper signals really filled on this account
  for (const r of ledgerRows()) if (r.uid === req.uid && r.bot) { ords.push(r); if (r.t < t0) t0 = r.t; }
  const fl = new Set(ords.filter((o) => Number(o.filled) > 0).map((o) => o.bot + "|" + o.ticker)), mkOf = {}, allMk = new Set(), fillMk = new Set();
  for (const id of ids) { const m = new Set(); for (const x of readTrades(id)) if (x.t >= t0 && x.ticker && !fakeFill(x)) { m.add(id + "|" + x.ticker); allMk.add(id + "|" + x.ticker); if (fl.has(id + "|" + x.ticker)) fillMk.add(id + "|" + x.ticker); } mkOf[id] = m; }
  const fAll = allMk.size >= 8 ? Math.min(1, fillMk.size / allMk.size) : 1, fOf = (id) => { const m = mkOf[id]; return m && m.size >= 8 ? Math.min(1, [...m].filter((k) => fl.has(k)).length / m.size) : fAll; };
  for (const id of ids) {
    const f = ords.length ? fOf(id) : 1, tr = readTrades(id).filter((x) => Number.isFinite(x.ret) && !fakeFill(x) && x.t >= recFrom), fake = readTrades(id).filter(fakeFill).length, meta = list.find((b) => b.id === id) || {}; let cum = 0, pk = 0, dd = 0, w = 0, ws = 0, ls = 0, run = 0, bw = -Infinity, bl = Infinity; const days = {}, from30 = Date.now() - 30 * 86400000; let p30 = 0, n30 = 0, w30 = 0; const PP = etPeriods(); let pw = 0, pm = 0;
    for (const x of tr) { const p = x.ret * amt * f; cum += p; pk = Math.max(pk, cum); dd = Math.max(dd, pk - cum); if (x.ret > 0) { w++; run = run > 0 ? run + 1 : 1; ws = Math.max(ws, run); } else { run = run < 0 ? run - 1 : -1; ls = Math.max(ls, -run); } const d = et(x.t); days[d] = (days[d] || 0) + p; if (d >= PP.wk) pw += p; if (d.slice(0, 7) === PP.mo) pm += p; bw = Math.max(bw, p); bl = Math.min(bl, p); if (x.t >= from30) { p30 += p; n30++; if (x.ret > 0) w30++; } }
    const dv = Object.values(days), td = days[et(Date.now())] || 0, r2 = (v) => Math.round(v * 100) / 100, n = tr.length;
    out[id] = { id, label: meta.label || id, coin: meta.coin || "", fill: ords.length ? Math.round(f * 100) : null, n, wins: w, losses: n - w, win: n ? Math.round((w / n) * 1000) / 10 : null, pnl: r2(cum), maxDrop: r2(dd), worstDay: dv.length ? r2(Math.min(...dv)) : 0, bestDay: dv.length ? r2(Math.max(...dv)) : 0, today: r2(td), week: r2(pw), month: r2(pm), days: dv.length, avg: n ? r2(cum / n) : 0, bestBet: n ? r2(bw) : 0, worstBet: n ? r2(bl) : 0, winStreak: ws, loseStreak: ls, fake, d30: { n: n30, wins: w30, pnl: r2(p30) }, since: n ? tr[0].t : null };
  }
  res.json({ ok: true, amt, bots: out, order: ids });
}));
app.get("/api/live/bybot", users.requireUser, wrap(bybotH));
app.get("/api/me/prefs", users.requireUser, (req, res) => res.json({ prefs: users.getPrefs(req.uid) }));
app.post("/api/me/prefs", users.requireUser, (req, res) => { const p = users.setPrefs(req.uid, (req.body || {}).prefs); if (!p) return res.status(400).json({ error: "Could not save." }); res.json({ ok: true }); });
app.get("/api/live", users.requireUser, wrap(async (req, res) => res.json({ ...(await liveOf(req).view()), bots: liveBots(req.uid).filter((b) => liveSide(req) === "comm" ? COMM_SIDE.has(b.coin) : !COMM_SIDE.has(b.coin)), keysEnabled: users.keysEnabled(), sub: { ...users.subInfo(req.uid), appToken: users.appToken(req.uid), price: "$4.99", period: "month", stripe: stripe.enabled() } })));
const newsView = (uid) => { const c = users.getNewsBlock(uid); return { ...c, owner: users.isOwner(uid), paid: users.isSubscribed(uid), today: cal.todayET(), reason: cal.newsReason({ on: true, scope: c.scope }), blockedNow: !!(c.on && cal.newsReason(c)) }; };
app.get("/api/me/newsblock", users.requireUser, (req, res) => res.json(newsView(req.uid)));
app.post("/api/me/newsblock", users.requireUser, (req, res) => {
  if (!users.isSubscribed(req.uid)) return res.status(403).json({ error: "The news-day pause is for subscribers." });
  const b = req.body || {}, v = { on: !!b.on, scope: b.scope === "all" ? "all" : "us" };
  users.setNewsBlock(req.uid, v);
  if (users.isOwner(req.uid)) { newsGlobal = v; try { fs.mkdirSync(path.dirname(NEWS_FILE()), { recursive: true }); fs.writeFileSync(NEWS_FILE(), JSON.stringify(v)); } catch {} } // the owner's choice also covers the owner-only Custom and saved bots
  res.json(newsView(req.uid));
});
app.post("/api/me/ping", users.requireUser, (req, res) => res.json({ ok: true })); // heartbeat so the admin page can show who is online
const paperRunning = (uid) => [customIid(uid), ...saved.filter((m) => savedOwned(m, uid)).map((m) => m.id), ...ppIdsFor(uid)].some((id) => bots[id] && bots[id].state && bots[id].state.enabled);
const adminStatus = (uid, seen) => { // what the admin sees next to each user
  const ago = Date.now() - (seen || 0), liveOn = (() => { try { return !!liveFor(uid).state.armed; } catch { return false; } })();
  const paperOn = paperRunning(uid);
  const MIN = 60000;
  if (liveOn) return { key: ago <= 5 * MIN ? "online" : "live", liveOn, paperOn };
  if (paperOn) return { key: ago <= 5 * MIN ? "paper_on" : "paper_off", liveOn, paperOn };
  return { key: ago <= 5 * MIN ? "online" : "offline", liveOn, paperOn }; // nothing running: Online if they are in the app, otherwise Offline
};
const botNames = (uid) => { const o = {}; for (const b of liveBots(uid)) o[b.id] = b.label; return o; };
const runningBots = (uid) => { // names of the bots this user has running: followed live bots (if armed) and their own paper bots that are switched on
  const nm = botNames(uid), out = { live: [], paper: [] };
  try { const st = liveFor(uid).state; if (st.armed) out.live = (st.botIds || []).map((id) => nm[id] || id); } catch {}
  for (const id of [customIid(uid), ...saved.filter((m) => savedOwned(m, uid)).map((m) => m.id), ...ppIdsFor(uid)]) if (bots[id] && bots[id].state && bots[id].state.enabled) out.paper.push(nm[id] || (ppMeta[id] && botmod.PRESETS[ppMeta[id]].label) || id);
  return out;
};
// Admin P&L counts only what the bot did: markets the real bot actually bought into (filled orders in its log) after the account was created.
let ledgerCache = { t: 0, by: new Map() };
function botOrdersByUser() {
  if (Date.now() - ledgerCache.t < 20000) return ledgerCache.by;
  const by = new Map(), seen = new Set(), add = (r) => { if (!r || !r.uid || !(r.filled > 0) || !r.ticker || !r.t) return; const k = [r.uid, r.t, r.ticker, r.tier].join("|"); if (seen.has(k)) return; seen.add(k); if (!by.has(r.uid)) by.set(r.uid, []); by.get(r.uid).push({ t: r.t, ticker: r.ticker }); };
  try { for (const line of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (line) try { add(JSON.parse(line)); } catch {} } } catch {}
  for (const [k, c] of lives) { const uid = String(k).split("~")[0]; for (const o of c.state.orders || []) add({ uid, ...o }); }
  ledgerCache = { t: Date.now(), by }; return by;
}
function botOnlyPnl(uid, created, rows) {
  const tk = new Set((botOrdersByUser().get(uid) || []).filter((o) => !created || o.t >= created).map((o) => o.ticker)), out = { pnl: 0, wins: 0, losses: 0, n: 0 };
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
  for (const r of rows) { if (!tk.has(r.ticker)) continue; const p = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars); out.pnl += p; out.n++; if (p > 0.005) out.wins++; else if (p < -0.005) out.losses++; }
  out.pnl = Math.round(out.pnl * 100) / 100; return out;
}
const adminRow = async (m) => {
  const row = { tester: !!m.tester, banned: !!m.banned, rtt: ((speedCache.get(m.uid) || {}).v || {}).rttMs ?? null, bots: runningBots(m.uid), uid: m.uid, email: m.email, nick: m.nick, status: adminStatus(m.uid, m.lastSeen).key, liveOn: adminStatus(m.uid, m.lastSeen).liveOn, paperOn: adminStatus(m.uid, m.lastSeen).paperOn, lastSeen: m.lastSeen || null, joined: m.created, connected: m.hasKey, sub: users.subInfo(m.uid), subKey: (() => { const i = users.subInfo(m.uid) || {}; return i.comped ? "free" : i.subscribed ? "sub" : "none"; })(), balance: null, wins: 0, losses: 0, trades: 0, pnl: 0 };
  if (!m.hasKey || m.banned) return row;
  try { const c = liveFor(m.uid), [v, p] = await Promise.all([c.view(), c.pnl(120000).catch(() => null)]); row.balance = v.balance ?? null; row.armed = !!v.armed; if (p) { const b = botOnlyPnl(m.uid, m.created, await c.settled().catch(() => [])); row.wins = b.wins; row.losses = b.losses; row.trades = b.n; row.pnl = b.pnl; } } catch (e) { row.error = String(e.message || e).slice(0, 80); }
  return row;
};
app.get("/api/admin/users", users.requireOwner, wrap(async (req, res) => {
  const list = users.userList().filter((m) => m.uid !== req.uid).sort((a, b) => a.email.localeCompare(b.email));
  res.json({ users: await Promise.all(list.map(adminRow)), at: Date.now(), protect: { openCap: GLOBAL_MAX_OPEN, totalOpen: Math.round(totalOpenCents()) / 100, paused: Date.now() < breaker.until, pausedUntil: breaker.until || null } });
}));
app.post("/api/admin/delete", users.requireOwner, wrap(async (req, res) => {
  const uid = String((req.body || {}).uid || ""), c = lives.get(uid);
  if (uid === req.uid) return res.status(400).json({ error: "You cannot delete your own account here." });
  if (c) { try { await c.kill(); } catch {} } // stop their real bot and close its positions first
  const cid = customIid(uid), mine = saved.filter((m) => m.uid === uid).map((m) => m.id);
  const r = users.adminDelete(uid); if (r.ok) { chat.dropUser(uid); dm.drop(uid); tg.unlink(uid); feed.drop(uid); support.dropUser(uid); } if (!r.ok) return res.status(400).json(r);
  lives.delete(uid);
  if (cid !== "custom") { delete bots[cid]; botmod.forgetState(cid); }
  for (const id of ppIdsFor(uid)) { delete bots[id]; delete ppMeta[id]; botmod.forgetState(id); try { fs.rmSync(path.join(REPORT_DIR(), id + ".ndjson"), { force: true }); } catch {} }
  for (const id of mine) { const i = saved.findIndex((m) => m.id === id); if (i >= 0) saved.splice(i, 1); delete bots[id]; botmod.forgetState(id); }
  if (mine.length) saveSaved();
  try { fs.rmSync(path.join(LIVE_DIR(), uid + ".json"), { force: true }); fs.rmSync(path.join(LIVE_DIR(), uid + "~comm.json"), { force: true }); } catch {}
  res.json({ ok: true });
}));
app.get("/api/admin/orders", users.requireOwner, (req, res) => { // all live orders of all users, as CSV
  const rows = new Map(), mail = Object.fromEntries(users.userList().map((u) => [u.uid, u.email]));
  const only = req.query.uid ? String(req.query.uid) : null, add = (r) => { if (r && r.t && (!only || r.uid === only)) rows.set([r.uid, r.t, r.ticker, r.tier].join("|"), r); };
  try { for (const line of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (line) try { add(JSON.parse(line)); } catch {} } } catch {}
  for (const [k, c] of lives) { const uid = String(k).split("~")[0]; for (const o of c.state.orders || []) add({ uid, ...o }); } // orders from before the ledger existed
  const q = (v) => { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const head = ["time", "user", "bot", "ticker", "side", "tier", "wanted", "limit_cents", "status", "filled", "cost_cents", "error", "order_id"];
  const out = [head.join(",")]; for (const r of [...rows.values()].sort((a, b) => a.t - b.t)) out.push([new Date(r.t).toISOString(), mail[r.uid] || "(deleted user)", r.bot, r.ticker, r.side, r.tier, r.wanted, r.limit, r.status, r.filled, r.cost, r.error, r.id].map(q).join(","));
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="kashsniper-live-orders.csv"' }); res.send(out.join("\n") + "\n");
});
import * as chat from "./chat.js";
import * as dm from "./dm.js";
import * as tg from "./tg.js";
import * as screener from "./screener.js";
import * as reader from "./reader.js";
import * as feed from "./feed.js";
import * as support from "./support.js";
import { buildPdf, weatherSets, sumTotals, summaryWindow } from "./summary.js";
chat.mount(app, users, wrap);
const keepErrAt = {};
hist.setOnKeep((r) => {
  const text = r.ok ? `✅ ${r.label} history ready: ${r.count} markets (a year of backtesting data).` : `⚠️ ${r.label} history download failed: ${String(r.error).slice(0, 100)}. It retries every hour.`;
  if (!r.ok) { if (Date.now() - (keepErrAt[r.coin] || 0) < 6 * 3600e3) return; keepErrAt[r.coin] = Date.now(); }
  for (const o of users.userList()) if (users.isOwner(o.uid)) { dm.send(o.uid, text, { from: "System", quiet: true }); tg.send(o.uid, null, text); }
});
// Telegram alerts to the owner account(s) only: new accounts, referral-code copies and live bots started by other people
// ---- 15-minute streak alerts (admin only): a note when a coin's last N windows all went the same way ----
import * as stk from "./streak.js";
const SA_FILE = () => path.join(process.env.DATA_DIR || "./data", "streakalert.json");
let SA = { on: true, n: 5, coins: ["BTC", "ETH"], sent: {}, log: [] };
try { SA = { ...SA, ...JSON.parse(fs.readFileSync(SA_FILE(), "utf8")) }; } catch {}
const saSave = () => { try { fs.mkdirSync(path.dirname(SA_FILE()), { recursive: true }); fs.writeFileSync(SA_FILE(), JSON.stringify(SA)); } catch {} };
const saNow = () => Object.keys(hist.COINS).map((c) => { const r = stk.streakNow((t) => stk.resultOf(c, t), stk.nextClose()); return { coin: c, label: hist.COINS[c].label, len: r.len, dir: r.dir }; });
async function streakTick() {
  await stk.refreshLive();
  return; // streak alerts are retired: the newest results still refresh for streak bets, but no notification is sent
  const nc = stk.nextClose(), get = (c) => (t) => stk.resultOf(c, t);
  for (const c of SA.coins) {
    if (!hist.coinOk(c)) continue; const r = stk.streakNow(get(c), nc); if (r.len < SA.n) continue;
    const key = c + r.dir + r.len + ":" + nc; if (SA.sent[key]) continue; SA.sent[key] = 1;
    const st = stk.contStats(c, r.dir, r.len), up = r.dir === "up", close = new Date(nc * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
    const text = `${hist.COINS[c].label}: ${r.len} straight ${up ? "ups 🟢" : "downs 🔻"}${r.len >= 7 ? " 🔥" : ""}\nThe next 15-minute market closes at ${close} ET.` + (st.n >= 20 ? `\nSaved history: after ${r.len}+ ${up ? "ups" : "downs"} in a row the next window ${up ? "went up" : "went down"} ${Math.round(st.cont * 100)}% of the time (${st.n} times).` : "");
    (SA.log || (SA.log = [])).push({ t: Date.now(), coin: c, dir: r.dir, len: r.len }); if (SA.log.length > 40) SA.log.splice(0, SA.log.length - 40);
    for (const o of users.userList()) if (users.isOwner(o.uid)) { dm.send(o.uid, text, { from: "Streak alert", quiet: true }); tg.send(o.uid, null, text); }
  }
  const ks = Object.keys(SA.sent); if (ks.length > 300) for (const k of ks.slice(0, ks.length - 200)) delete SA.sent[k]; saSave();
}
app.post("/api/admin/streak/test", users.requireOwner, (req, res) => {
  if (!STKW.running) { STKW.running = true; STKW.p = 0; STKW.err = null;
    setTimeout(async () => { try { const coins = Object.keys(hist.COINS).filter((c) => !COMM_SIDE.has(c) && hist.samplesFor(c).length > 200); if (!coins.length) throw new Error("Not enough saved history yet. Let the price history finish downloading first."); const r = await runSweep(samplesWith, coins, { days: 365, kinds: ["wstreak"], onProgress: (p) => { STKW.p = p; } }); STKW.res = r; try { fs.mkdirSync(process.env.DATA_DIR || "./data", { recursive: true }); fs.writeFileSync(path.join(process.env.DATA_DIR || "./data", "sweep-streak.json"), JSON.stringify(r)); } catch {} } catch (e) { STKW.err = String(e.message || e).slice(0, 160); } STKW.running = false; }, 0); }
  res.json({ running: true });
});
// Combos "Run all" (admin only): tests every combination of 2..N bet kinds on one coin in the background, one combo at a time so the server stays responsive.
const RA = { msPerDay: 0.1, running: false, cancel: false, done: 0, total: 0, err: null, res: null, t0: 0, cfg: null };
const RA_SKIP = new Set(["learner", "wstreak", "volspike", "vwap", "flow", "hourlvl", "daylvl"]); // these need volume/level data
app.post("/api/admin/combos/runall", users.requireOwner, (req, res) => {
  const b = req.body || {};
  if (b.cancel) { RA.cancel = true; return res.json({ ok: true }); }
  if (RA.running) return res.json({ running: true });
  const size = Math.max(2, Math.min(4, Math.round(Number(b.size)) || 3)), arr = (v) => (Array.isArray(v) ? v : []);
  const coins = [...new Set(arr(b.coins))].filter((c) => hist.coinOk(c) && !COMM_SIDE.has(c)), mins = [...new Set(arr(b.mins).map((x) => Math.round(Number(x))))].filter((x) => x >= 1 && x <= 14), sides = [...new Set(arr(b.sides))].filter((x) => ["both", "yes", "no"].includes(x)), dayz = [...new Set(arr(b.dayz).map((x) => Math.round(Number(x))))].filter((x) => x >= 1 && x <= 365);
  if (!coins.length || !mins.length || !sides.length || !dayz.length) return res.json({ error: "Pick at least one coin, minute, side and period." });
  const ok = (k) => KINDS[k] && !RA_SKIP.has(k), kinds = Array.isArray(b.kinds) && b.kinds.length ? [...new Set(b.kinds)].filter(ok) : Object.keys(KINDS).filter(ok), combos = [];
  if (kinds.length < 2) return res.json({ error: "Pick at least 2 kinds of bet." });
  const rec = (start, cur) => { if (cur.length >= 2) combos.push(cur.slice()); if (cur.length >= size) return; for (let i = start; i < kinds.length; i++) { cur.push(kinds[i]); rec(i + 1, cur); cur.pop(); } };
  rec(0, []);
  const sts = []; for (const coin of coins) for (const days of dayz) for (const min of mins) for (const side of sides) sts.push({ coin, days, min, side });
  if (sts.length * combos.length > 1000000) return res.json({ error: `That is ${sts.length * combos.length} tests, over the 1,000,000 limit. Pick fewer kinds, coins, minutes, sides or periods.` });
  const kp = { wstreak: { lo: 20, hi: 80, n: Number(b.n) || 3, mode: b.mode === 1 ? 1 : 0 } };
  Object.assign(RA, { work: 0, running: true, cancel: false, done: 0, total: sts.length * combos.length, err: null, res: null, t0: Date.now(), cfg: { size, nk: kinds.length, settings: sts.length } });
  setTimeout(async () => {
    try {
      const top = []; let ran = 0;
      for (const st of sts) {
        if (RA.cancel) break;
        const samples = samplesWith(st.coin); if (samples.length < 200) { RA.done += combos.length; continue; } // a coin without saved history is skipped
        const base = { coin: st.coin, days: st.days, amount: 1000, minutes: [st.min], pct: 5, sides: st.side, sizeMode: "fixed", fixed: 5, maxBet: 250, sl: 0, tp: null, kp, stack: { on: false } };
        for (const ks of combos) {
          if (RA.cancel) break;
          const r = backtest(samples, { ...base, kinds: [], combo: { on: true, kinds: ks } });
          RA.done++; ran++; RA.work += st.days; if (ran % 25 === 0) { const el = Date.now() - RA.t0; if (RA.work > 0 && el > 500) RA.msPerDay = el / RA.work; }
          if (r.trades >= 20) { const c = r.curve || []; let oos = null; if (c.length > 2) { const cut = c[0][0] + 0.7 * (c[c.length - 1][0] - c[0][0]); let bl = c[0][1]; for (const x of c) if (x[0] <= cut) bl = x[1]; oos = r.end - bl; } top.push({ k: ks, coin: st.coin, min: st.min, side: st.side, days: st.days, trades: r.trades, win: r.winRate, pnl: r.pnl, oos }); if (top.length > 600) { top.sort((a, c2) => c2.pnl - a.pnl); top.length = 300; } }
          if (RA.done % 5 === 0) await new Promise((r2) => setImmediate(r2));
        }
      }
      if (!ran && !RA.cancel) throw new Error("Not enough saved history yet for these coins.");
      top.sort((a, c) => c.pnl - a.pnl); RA.res = { at: Date.now(), cancelled: RA.cancel, tested: ran, rows: top.slice(0, 300) };
    } catch (e) { RA.err = String(e.message || e); }
    RA.running = false;
  }, 50);
  res.json({ running: true, total: sts.length * combos.length });
});
app.get("/api/admin/combos/runall", users.requireOwner, (_req, res) => res.json({ msPerDay: RA.msPerDay, running: RA.running, done: RA.done, total: RA.total, err: RA.err, cfg: RA.cfg, secs: RA.t0 ? Math.round(((RA.running ? Date.now() : (RA.res ? RA.res.at : Date.now())) - RA.t0) / 1000) : 0, res: RA.res }));
// Saved combos (admin only): combos the admin chose to keep on the Combos page, with their settings and the results when saved.
const CS_FILE = () => path.join(process.env.DATA_DIR || "./data", "combos-saved.json");
let CS = []; try { CS = JSON.parse(fs.readFileSync(CS_FILE(), "utf8")); if (!Array.isArray(CS)) CS = []; } catch {}
const csSave = () => { try { fs.mkdirSync(path.dirname(CS_FILE()), { recursive: true }); fs.writeFileSync(CS_FILE(), JSON.stringify(CS)); } catch {} };
app.get("/api/admin/combos/saved", users.requireOwner, (_req, res) => res.json({ list: CS }));
app.post("/api/admin/combos/saved", users.requireOwner, (req, res) => {
  const b = req.body || {}, k = [...new Set(Array.isArray(b.k) ? b.k : [])].filter((x) => KINDS[x] && x !== "wstreak").slice(0, 4);
  if (k.length < 2 || !hist.coinOk(b.coin) || !["both", "yes", "no"].includes(b.side)) return res.status(400).json({ error: "Not a valid combo." });
  const e = { id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), k, coin: b.coin, min: Math.max(1, Math.min(14, Math.round(Number(b.min)) || 5)), side: b.side, days: Math.max(1, Math.min(365, Math.round(Number(b.days)) || 90)), trades: Number(b.trades) || 0, win: b.win == null ? null : Number(b.win), pnl: Number(b.pnl) || 0, oos: b.oos == null ? null : Number(b.oos), at: Date.now() };
  const key = (x) => [...x.k].sort().join("+") + "|" + x.coin + "|" + x.min + "|" + x.side + "|" + x.days;
  CS = CS.filter((x) => key(x) !== key(e)); CS.unshift(e); if (CS.length > 200) CS.length = 200; csSave(); res.json({ list: CS });
});
app.post("/api/admin/combos/saved/delete", users.requireOwner, (req, res) => { CS = CS.filter((x) => x.id !== (req.body && req.body.id)); csSave(); res.json({ list: CS }); });
// Admin: cancel every price-history download in progress and pause the automatic ones until resumed
const dlStatus = () => { const run = []; for (const c of ["BTC", ...ALT]) { const d = hist.deepInfoFor(c), k = hist.keep[c]; if (d.status === "running" || (k && k.status === "running") || (c === "BTC" && hist.state.status === "running")) run.push(c); } return { paused: hist.downloadsPaused(), running: run }; };
app.get("/api/admin/downloads", users.requireOwner, (_req, res) => res.json(dlStatus()));
app.post("/api/admin/downloads/cancel", users.requireOwner, (_req, res) => { hist.cancelDownloads(); res.json(dlStatus()); });
app.post("/api/admin/downloads/resume", users.requireOwner, (_req, res) => { hist.resumeDownloads(); res.json(dlStatus()); });
// Admin Downloads page: one market type at a time ("crypto", "comm" or "sports"). Each page lists and controls only its own downloads.
const SPORTS_ON = process.env.SPORTS_ON === "1";
const dlMode = (m) => (m === "comm" || (m === "sports" && SPORTS_ON) ? m : "crypto");
const COMM_DL = new Set(COMM.map((x) => x[0]));
const dlCoins = (mode) => (mode === "sports" ? sports.SPORTS.map((x) => "SPORTS:" + x) : ["BTC", ...ALT].filter((c) => hist.COINS[c] && hist.grp(c) === (mode === "comm" ? "comm" : "crypto") && (mode !== "comm" || COMM_DL.has(c))));
const dlQ = []; let dlBusy = false; // started downloads run one at a time, to stay inside Kalshi's rate limit
const dlJob = (c) => (c.startsWith("SPORTS:") ? sports.run(365, 2500, true, c.slice(7)) : c === "BTC" ? hist.keepBtc(true) : hist.keepCoin(c, true));
const anyDl = () => ["BTC", ...ALT].some((c) => { const d = hist.deepInfoFor(c), k = hist.keep[c]; return d.status === "running" || (k && k.status === "running") || (c === "BTC" && hist.state.status === "running"); }) || sports.state.status === "running";
async function dlPump() { if (dlBusy) return; dlBusy = true; try { while (dlQ.length) { for (let i = 0; i < 360 && anyDl(); i++) await new Promise((r) => setTimeout(r, 5000)); if (!dlQ.length) break; const c = dlQ.shift(); try { await dlJob(c); } catch (e) { console.error("download", c, e.message || e); } } } finally { dlBusy = false; } }
const dlEnqueue = (c) => { if (hist.grp(c) === "comm" && !COMM_DL.has(c)) return; /* only the coins on the commodities page are downloaded */ if (!c.startsWith("SPORTS:")) hist.forceDeepFor(c); if (!dlQ.includes(c)) dlQ.push(c); dlPump(); };
const dlRows = (mode) => {
  const D = 86400000, dayStart = Math.floor((Date.now() - 5 * 3600000) / D) * D + 5 * 3600000, rows = [];
  for (const c of dlCoins(mode)) {
    if (c.startsWith("SPORTS:")) { const sp = c.slice(7), q = sports.state, inf = sports.sportInfo(sp), run = q.status === "running" && (q.cur === sp || (!q.cur && false)); rows.push({ coin: c, label: sp, running: run, queued: dlQ.includes(c), phase: run ? q.phase || "" : "", p: run && q.total ? Math.min(1, (q.done + (q.sub || 0)) / q.total) : null, count: inf.count, newest: inf.newest, needs: !inf.count ? "everything (first download)" : !inf.finished || inf.finished < dayStart ? "the latest games" : null, last: inf.took, started: run ? q.started : 0, leagues: inf.leagues, error: run ? q.error || null : null }); continue; }
    const d = hist.deepInfoFor(c), k = hist.keep[c], sm = hist.samplesFor(c) || []; let newest = 0; for (const x of sm) if (x.close > newest) newest = x.close;
    const run = d.status === "running" || (k && k.status === "running") || (c === "BTC" && hist.state.status === "running"), behind = newest ? Math.max(0, Math.floor((Date.now() / 1000 - newest) / 86400)) : null;
    const total = sm.length, needs = !total ? "everything (first download)" : (d.days || 0) < 365 ? "the rest of the year" : !d.finished || (d.finished < dayStart && !(k && k.lastCheck > Date.now() - 2 * 3600000 && d.finished > Date.now() - 36 * 3600000)) ? "today's new markets" : null; // the hourly top-up already saves the last few days, so a recent check counts as up to date
    rows.push({ coin: c, label: hist.COINS[c].label, running: !!run, queued: dlQ.includes(c), phase: (k && k.phase) || d.phase || "", p: d.total && run ? Math.min(1, d.done / d.total) : null, count: total, days: d.days || 0, newest: newest ? newest * 1000 : null, behind, needs, last: d.finished && d.started && d.finished > d.started ? (d.finished - d.started) / 1000 : null, started: d.started || 0, error: (k && k.error) || d.error || null });
  }
  const full = rows.filter((x) => x.last && (x.days || 0) >= 365).map((x) => x.last), avg = full.length ? full.reduce((a, b) => a + b, 0) / full.length : 2400;
  for (const x of rows) x.eta = x.running ? (x.p > 0.02 && x.started ? Math.round(((Date.now() - x.started) / 1000 / x.p) * (1 - x.p)) : null) : !x.needs ? 0 : x.coin.startsWith("SPORTS:") ? Math.round(x.last || (x.leagues || 3) * 120) : /everything/.test(x.needs) ? Math.round(avg) : /rest of the year/.test(x.needs) ? Math.max(120, Math.round(avg * (1 - (x.days || 0) / 365))) : Math.min(1800, 180 + (x.behind || 0) * 30);
  return rows;
};
const dlInfo = (mode) => { const rows = dlRows(mode); return { mode, paused: mode === "sports" ? sports.isPaused() : hist.downloadsPaused(mode === "comm" ? "comm" : "crypto"), rows, running: rows.filter((x) => x.running).map((x) => x.label), at: Date.now() }; };
app.get("/api/admin/downloads/info", users.requireOwner, (req, res) => res.json(dlInfo(dlMode(req.query.mode))));
app.post("/api/admin/downloads/pause", users.requireOwner, (req, res) => { const m = dlMode(req.body && req.body.mode); if (m === "sports") sports.pause(); else hist.pauseDownloads(m); res.json(dlInfo(m)); });
app.post("/api/admin/downloads/stop", users.requireOwner, (req, res) => { const m = dlMode(req.body && req.body.mode), mine = new Set(dlCoins(m)); for (let i = dlQ.length - 1; i >= 0; i--) if (mine.has(dlQ[i])) dlQ.splice(i, 1); if (m === "sports") sports.cancel(); else hist.cancelDownloads(m); res.json(dlInfo(m)); });
app.post("/api/admin/downloads/start", users.requireOwner, (req, res) => { // body: { mode, coin? }: one download, or (no coin) everything on this page that needs it
  const m = dlMode(req.body && req.body.mode), coin = req.body && req.body.coin, list = dlCoins(m);
  if (coin) { if (!list.includes(coin)) return res.status(400).json({ error: "That download is not part of this page." }); dlEnqueue(coin); }
  else { if (m === "sports") sports.resume(); else hist.resumeDownloads(m); for (const x of dlRows(m)) if (x.needs && !x.running) dlEnqueue(x.coin); }
  res.json(dlInfo(m));
});
app.get("/api/admin/streak/data", users.requireOwner, (req, res) => {
  const nc = stk.nextClose(), codes = Object.keys(hist.COINS).filter((c) => !COMM_SIDE.has(c));
  res.json({ nc, alerts: { on: SA.on, n: SA.n, coins: SA.coins }, log: (SA.log || []).slice(-15).reverse(),
    coins: codes.map((c) => { const r = stk.streakNow((t) => stk.resultOf(c, t), nc, 20); return { code: c, label: hist.COINS[c].label, len: r.len, dir: r.dir, last: stk.lastWindows(c, 24, nc), stats: stk.runStats(c) }; }),
    test: { running: STKW.running, p: STKW.p, err: STKW.err, at: STKW.res ? STKW.res.at : 0, days: STKW.res ? STKW.res.days : 0, tested: STKW.res ? STKW.res.tested : 0, rows: STKW.res ? STKW.res.all.map((x) => ({ coin: x.coin, n: x.vr ? x.vr.n : 0, mode: x.vr ? x.vr.mode : 0, side: x.side, min: x.min, trades: x.trades, win: x.win, pnl: x.pnl, roi: x.roi, oos: x.oos, holds: x.holds })).sort((a, b) => (b.holds - a.holds) || (b.pnl - a.pnl)).slice(0, 800) : [] } });
});
// ---- admin: strategy and profit sweep (Live page). Tests every preset, saved bot and a grid of single-pattern bots on each coin at the live bet size; keeps only ones profitable in every window and in both halves of the year.
const LSW_FILES = { crypto: path.join(process.env.DATA_DIR || "./data", "live-sweep.json"), comm: path.join(process.env.DATA_DIR || "./data", "live-sweep-comm.json") }, lswMode = (q) => (q === "comm" ? "comm" : "crypto");
const lswRunM = { crypto: { running: false, done: 0, total: 0, startedAt: null, note: "" }, comm: { running: false, done: 0, total: 0, startedAt: null, note: "" } }, lswResM = { crypto: null, comm: null };
for (const m of ["crypto", "comm"]) { try { lswResM[m] = JSON.parse(fs.readFileSync(LSW_FILES[m], "utf8")); } catch {} }
async function lswJob(uid, mode = "crypto") {
  const lswRun = lswRunM[mode], LCOINS = mode === "comm" ? COMM_SW : ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"];
  const S = liveFor(uid).state, per = Math.max(1, S.perBetCap || 5), skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), DAY = 86400000, t0 = Date.now(), cands = [], seen = new Set();
  const add = (name, cfg, coin, src) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner")) return; const c = hist.coinOk(coin) ? coin : "BTC"; if (skipC.has(c) || !LCOINS.includes(c)) return; const key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.stack, cfg.sl, cfg.tp, cfg.combo]); if (seen.has(key)) return; seen.add(key); cands.push({ name, cfg, coin: c, src }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add(pr.label, pr.cfg, pr.asset || assetFor(k), "preset");
  for (const m of saved) if (savedOwned(m, uid)) add("Saved: " + m.name, m.tester, (m.tester || {}).coin, "saved");
  const kinds = Object.keys(KINDS).filter((k) => !["learner", "flip", "combo"].includes(k) && !(KINDS[k] && KINDS[k].admin) && DEF[k]), mins = [2, 3, 4, 5, 6, 8, 10, 12];
  for (const coin of LCOINS) for (const k of kinds) {
    const d = DEF[k], vars = [{}]; if (d.lo !== undefined && d.hi !== undefined) vars.push({ lo: Math.min(d.lo + 10, 90) }, { hi: Math.max(d.hi - 10, 10) }, { lo: Math.min(d.lo + 10, 90), hi: Math.max(d.hi - 10, 10) });
    for (const v of vars) for (const m of mins) add((KINDS[k].label || k) + " " + m + "m", { kinds: [k], minutes: [m], kp: { [k]: { ...d, ...v } }, sides: "both", sizeMode: "pct", pct: 5, maxBet: 250 }, coin, "grid");
    if (mode === "comm") for (const v of vars) for (const ms of [[6, 5, 4], [10, 8, 6], [5, 4, 3]]) add((KINDS[k].label || k) + " " + ms.join("/") + "m", { kinds: [k], minutes: ms, kp: { [k]: { ...d, ...v } }, sides: "both", sizeMode: "pct", pct: 5, maxBet: 250 }, coin, "grid"); // commodities also try the staggered minute sets a stacked bot uses
  }
  Object.assign(lswRun, { running: true, done: 0, total: cands.length, startedAt: t0, note: "" });
  const run = (smp, cfg, coin, days, endAgo) => { const b = backtest(smp, { ...cfg, coin, days, now: Date.now() - (endAgo || 0) * DAY, amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: skipH.size ? (c) => skipH.has(hourET(c * 1000)) : undefined }); const r = { n: b.trades, win: Math.round((b.winRate || 0) * 1000) / 10, usd: Math.round(b.pnl), dd: Math.round((b.maxDrawdown || 0) * 10000) };
    if (days === 365 && !endAgo) { const dl = b.daily || [], mp = new Map(dl.map((x) => [x[0], x[1]])); if (dl.length) { const lo = dl[0][0], hi = dl[dl.length - 1][0], v = []; for (let k = lo; k <= hi; k++) v.push(mp.get(k) || 0); const worst = (w) => { let cur = 0, mn = 0; for (let i = 0; i < v.length; i++) { cur += v[i]; if (i >= w) cur -= v[i - w]; if (i >= w - 1 && cur < mn) mn = cur; } if (v.length < w) mn = Math.min(0, v.reduce((a, c) => a + c, 0)); return Math.round(-mn * 100) / 100; }; r.wd = worst(1); r.ww = worst(7); r.wm = worst(30); } }
    return r; };
  const rows = [], cache = {}, diag = {}, near = [];
  for (const x of cands) {
    if (Date.now() - t0 > 14 * 60000) { lswRun.note = "Stopped at the time limit; showing what was found."; break; }
    try {
      const smp = cache[x.coin] || (cache[x.coin] = samplesWith(x.coin)), a = run(smp, x.cfg, x.coin, 365), g = diag[x.coin] || (diag[x.coin] = { samples: smp.length, tried: 0, enough: 0, profit: 0, pass: 0 });
      g.tried++; if (a.n >= 100) g.enough++; if (a.n >= 100 && a.usd > 0) g.profit++;
      if (a.n >= 100 && a.usd > 0) {
        const b = run(smp, x.cfg, x.coin, 180), c = run(smp, x.cfg, x.coin, 90), d = run(smp, x.cfg, x.coin, 30), old = run(smp, x.cfg, x.coin, 182, 182);
        if (!(b.usd > 0 && c.usd > 0 && d.usd > 0 && old.usd > 0 && c.n >= 15)) near.push({ name: x.name, coin: x.coin, y: a.usd, n: a.n, fails: [b.usd <= 0 && '6 months', c.usd <= 0 || c.n < 15 ? '3 months' : '', d.usd <= 0 && 'last month', old.usd <= 0 && 'older half'].filter(Boolean) });
        if (b.usd > 0 && c.usd > 0 && d.usd > 0 && old.usd > 0 && c.n >= 15) { g.pass++; const est = Math.round((c.usd / 3) * 10) / 10; rows.push({ name: x.name, coin: x.coin, src: x.src, cfg: x.cfg, d365: a, d180: b, d90: c, d30: d, older: old, est30: est, score: Math.round((est / (a.dd + 10)) * 1000) / 1000 }); }
      }
    } catch {}
    lswRun.done++; if (lswRun.done % 3 === 0) await new Promise((r) => setImmediate(r));
  }
  rows.sort((p, q) => q.score - p.score);
  lswResM[mode] = { at: Date.now(), secs: Math.round((Date.now() - t0) / 1000), tested: lswRun.done, perBet: per, found: rows.length, diag, near: (() => { const by = {}; for (const n of near.sort((p2, q2) => q2.y - p2.y)) (by[n.coin] = by[n.coin] || []).push(n); return Object.values(by).flatMap((l) => l.slice(0, 10)).sort((p2, q2) => q2.y - p2.y); })(), rows: (() => { const pick = new Set(); const top = (f) => rows.slice().sort(f).slice(0, 30).forEach((r) => pick.add(r)); top((a, b) => b.score - a.score); top((a, b) => b.d365.win - a.d365.win); top((a, b) => b.est30 - a.est30); top((a, b) => a.d365.dd - b.d365.dd); return [...pick].sort((a, b) => b.score - a.score).map((r, i) => ({ id: i, ...r })); })(), note: lswRun.note };
  try { fs.writeFileSync(LSW_FILES[mode], JSON.stringify(lswResM[mode])); } catch {}
  lswRun.running = false;
}
const lswView = (mode = "crypto") => { const lswRun = lswRunM[mode], lswRes = lswResM[mode]; return { run: { running: lswRun.running, done: lswRun.done, total: lswRun.total, startedAt: lswRun.startedAt }, res: lswRes ? { at: lswRes.at, secs: lswRes.secs, tested: lswRes.tested, perBet: lswRes.perBet, found: lswRes.found, note: lswRes.note, diag: lswRes.diag, near: lswRes.near, rows: lswRes.rows.map((r) => ({ id: r.id, name: r.name, coin: r.coin, src: r.src, est30: r.est30, d365: r.d365, d180: r.d180, d90: r.d90, d30: r.d30, older: r.older.usd })) } : null }; };
app.get("/api/admin/live-sweep", users.requireOwner, (req, res) => res.json(lswView(lswMode(req.query.mode))));
app.post("/api/admin/live-sweep/start", users.requireOwner, (req, res) => { const mode = lswMode((req.body && req.body.mode) || req.query.mode), lswRun = lswRunM[mode]; if (lswRun.running) return res.json({ ok: true, already: true }); lswJob(req.uid, mode).catch((e) => { lswRun.running = false; lswRun.note = "Failed: " + String(e.message || e).slice(0, 80); }); res.json({ ok: true }); });
app.post("/api/admin/live-sweep/add", users.requireOwner, (req, res) => {
  const lswRes = lswResM[lswMode(req.body && req.body.mode)], r = lswRes && lswRes.rows.find((x) => x.id === Number(req.body && req.body.id)); if (!r) return res.status(404).json({ error: "Run a sweep first." });
  if (saved.filter((m) => savedOwned(m, req.uid)).length >= 100) return res.status(400).json({ error: "You can keep up to 100 saved bots. Delete one first." });
  const cfg = botmod.cleanCfg(r.cfg, {}), nm = cleanName(r.name.replace(/^Saved: /, "") + " · " + r.coin + " (sweep)") || "Sweep bot", m = { id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: nm, tester: { ...r.cfg, coin: r.coin, days: 30, amount: 1000 }, created: Date.now(), uid: req.uid };
  if (!cfg.kinds.length) return res.status(400).json({ error: "That bot has no rules." });
  m.test = testSummary(m.tester); saved.push(m); saveSaved(); mkSaved(m);
  const lv = liveFor(req.uid), cur = lv.state.botIds || []; let live = false, note = "Saved to your bots.";
  if (lv.state.armed) note = "Saved to your bots. Switch the live bot off to add it to the live list.";
  else if (cur.length >= 10) note = "Saved to your bots. The live list is full (10); remove one first.";
  else { try { lv.config({ botIds: [...cur, m.id] }); live = true; note = "Added to your live bots."; } catch (e) { note = "Saved to your bots. " + String(e.message || e).slice(0, 80); } }
  res.json({ ok: true, id: m.id, live, note });
});
app.get("/api/admin/flip-log", users.requireOwner, (req, res) => {
  const T = {}, by = {}, recent = [];
  for (const [id, b] of Object.entries(bots)) for (const e of (b.state.flipLog || [])) {
    const name = (botmod.PRESETS[id] && botmod.PRESETS[id].label) || ((saved.find((m) => m.id === id) || {}).name) || id.slice(0, 8);
    for (const [thr, v] of Object.entries(e.w || {})) { const t = T[thr] || (T[thr] = { n: 0, held: 0, sold: 0, better: 0, worse: 0 }); t.n++; t.held += e.held; t.sold += v.pnl; if (v.pnl > e.held + 0.005) t.better++; else if (v.pnl < e.held - 0.005) t.worse++; const g = ((by[name] ||= {})[thr] ||= { n: 0, delta: 0 }); g.n++; g.delta += v.pnl - e.held; }
    recent.push({ t: e.t, bot: name, kind: e.kind, side: e.side, entry: e.entry, n: e.n, held: e.held, w: e.w });
  }
  recent.sort((a, b) => b.t - a.t);
  const r2 = (x) => Math.round(x * 100) / 100;
  res.json({ totals: Object.fromEntries(Object.entries(T).map(([k, v]) => [k, { ...v, held: r2(v.held), sold: r2(v.sold), delta: r2(v.sold - v.held) }])), bots: Object.fromEntries(Object.entries(by).map(([n, o]) => [n, Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { n: v.n, delta: r2(v.delta) }]))])), recent: recent.slice(0, 40) });
});
app.get("/api/admin/screener", users.requireOwner, (req, res) => res.json(screener.view()));
app.get("/api/admin/reader", users.requireOwner, (req, res) => res.json(reader.view()));
app.post("/api/admin/reader/risk", users.requireOwner, (req, res) => { try { res.json({ risk: reader.setRisk(req.body && req.body.tf, req.body || {}) }); } catch (e) { res.status(400).json({ error: String(e.message || e) }); } });
app.post("/api/admin/reader/tg", users.requireOwner, (req, res) => res.json({ tg: reader.setTg(req.body && req.body.tg) }));
app.post("/api/admin/reader/backtest", users.requireOwner, async (req, res) => { try { res.json(await reader.backtest(req.body && req.body.tf, req.body && req.body.risk)); } catch (e) { res.status(400).json({ error: String(e.message || e) }); } });
app.post("/api/admin/screener", users.requireOwner, (req, res) => res.json({ settings: screener.setSettings(req.body || {}) }));
app.get("/api/admin/streak", users.requireOwner, (req, res) => res.json({ on: SA.on, n: SA.n, coins: SA.coins, all: Object.entries(hist.COINS).map(([k, v]) => ({ code: k, label: v.label })), now: saNow() }));
app.post("/api/admin/streak", users.requireOwner, (req, res) => { const b = req.body || {}; if (typeof b.on === "boolean") SA.on = b.on; if (b.n !== undefined) SA.n = Math.max(2, Math.min(10, Math.round(Number(b.n)) || 5)); if (Array.isArray(b.coins)) SA.coins = b.coins.filter((c) => hist.coinOk(c)); saSave(); res.json({ ok: true, on: SA.on, n: SA.n, coins: SA.coins }); });
// A winning bet: posts the chat card (if on) and, for the owner, sends a ready-to-paste line to Telegram and the app feed so it can be posted on Kalshi Social by hand.
function shareWin(uid, w) {
  try { chat.postWin(uid, w); } catch {}
  try {
    if (!users.isOwner(uid)) return;
    const text = chat.winText(w); if (!text) return;
    feed.add(uid, "win", text); tg.send(uid, "win", text);
  } catch {}
}
function ownerTg(text) { try { for (const o of users.userList()) if (users.isOwner(o.uid)) tg.send(o.uid, null, text); } catch {} }
function newAcct(before, how) { try { const l = users.userList(); if (l.length > before) { const n = l.reduce((a, b) => ((b.created || 0) > (a.created || 0) ? b : a)); ownerTg(`🆕 New account${how}: ${n.email}`); } } catch {} }
const refSeen = new Map();
app.post("/api/ref/copied", (req, res) => { const uid = users.optUid(req), k = uid || "ip|" + req.ip, t = Date.now(); if (!(t - (refSeen.get(k) || 0) < 86400000)) { refSeen.set(k, t); const em = uid ? (users.userList().find((u) => u.uid === uid) || {}).email : null; ownerTg(`🎟️ ${em || "A visitor (not signed in)"} copied your Kalshi referral code`); } res.json({ ok: true }); });
support.mount(app, users, wrap, {
  toAdmin: (text, kind) => { for (const o of users.userList()) if (users.isOwner(o.uid)) { feed.add(o.uid, "support", text.split("\n")[0]); tg.send(o.uid, kind === "ticket" ? "ticket" : "support", text); } }, // admin only: only owner accounts are ever notified
  toUser: (uid, text) => { dm.send(uid, "💬 " + text, { from: "Support" }); tg.send(uid, "support", "💬 Support replied: " + text.slice(0, 120)); },
});

app.post("/api/admin/tester", users.requireOwner, (req, res) => { const b = req.body || {}; if (b.all) { let n = 0; for (const m of users.userList()) if (m.uid !== req.uid && users.setTesterView(m.uid, !!b.on)) n++; return res.json({ ok: true, count: n }); } if (String(b.uid) === req.uid) return res.status(400).json({ error: "Not for your own account." }); res.json({ ok: users.setTesterView(String(b.uid), !!b.on) }); });
app.post("/api/admin/resetpw", users.requireOwner, (req, res) => {
  const uid = String(req.body && req.body.uid || ""); if (uid === req.uid) return res.status(400).json({ error: "Use Change password on your Account page for your own login." });
  const r = users.adminResetPassword(uid); if (!r.ok) return res.status(400).json(r);
  for (const c of liveSides(uid)) { try { c.disarm("password reset by admin"); } catch {} }
  res.json(r);
});
app.post("/api/me/password", users.requireUser, (req, res) => { const b = req.body || {}, r = users.changePassword(req.uid, b.current, b.next); res.status(r.ok ? 200 : 400).json(r); });
// ---- speed checks: Kalshi round trip per user (re-measured at most every 60 s) and a full server check for the admin ----
const speedCache = new Map();
const median = (a) => { const x = [...a].sort((p, q) => p - q); return x.length ? x[Math.floor(x.length / 2)] : null; };
async function pingKalshi(key, n = 3) {
  const ms = [];
  for (let i = 0; i < n; i++) { const t = Date.now(); try { await kalshiGet("/portfolio/balance", { id: key.id, pem: key.pem }); ms.push(Date.now() - t); } catch (e) { return { ms, error: String(e.message || e).slice(0, 100) }; } }
  return { ms };
}
async function speedFor(uid, n = 3, maxAge = 55000) {
  const c = speedCache.get(uid); if (c && Date.now() - c.t < maxAge) return c.v;
  const v = { t: Date.now(), connected: users.hasKalshiKey(uid) }, S = liveFor(uid).state, lo = (S.orders || []).find((o) => o.orderMs != null);
  if (lo) v.lastOrder = { t: lo.t, prepMs: lo.prepMs, orderMs: lo.orderMs, cached: !!lo.cached };
  if (v.connected) { const key = users.getKalshiKey(uid); const r = key ? await pingKalshi(key, n) : { ms: [], error: "no key" }; if (r.ms.length) { v.rttMs = median(r.ms); v.minMs = Math.min(...r.ms); } if (r.error && /HTTP 429/.test(r.error)) { v.busy = true; const p = c && c.v; if (p && p.rttMs != null) { v.rttMs = p.rttMs; v.minMs = p.minMs; } } else if (r.error) v.error = r.error; }
  speedCache.set(uid, { t: Date.now() + (v.busy ? 120000 : 0), v }); return v; // rate-limited: keep the last good reading and look again in ~3 minutes instead of hammering Kalshi
}
// Admin alerts: once a minute every connected, active account is checked (the same measurement as the Speed card) and problems are listed for the admin.
const alertsNow = new Map(), slowStreak = new Map(), keyStreak = new Map();
async function alertLoop() {
  for (;;) {
    try {
      const seen = new Set();
      for (const m of users.userList()) {
        if (!m.hasKey || m.banned) continue;
        const v = await speedFor(m.uid, 1, 240000).catch(() => null); if (!v) continue;
        const add = (kind, text) => { const k = m.uid + "|" + kind; seen.add(k); if (!alertsNow.has(k)) { alertsNow.set(k, { uid: m.uid, email: m.email, nick: m.nick || "", kind, text, since: Date.now() }); for (const o of users.userList()) if (users.isOwner(o.uid)) { feed.add(o.uid, "key", "⚠️ " + (m.nick || m.email) + ": " + text.slice(0, 80)); tg.send(o.uid, "key", "⚠️ " + (m.nick || m.email) + ": " + text.slice(0, 80)); } if (kind === "key") { feed.add(m.uid, "key", "⚠️ Kalshi key problem"); tg.send(m.uid, "key", "⚠️ Kalshi key problem"); } } else alertsNow.get(k).text = text; };
        const bad = v.error && !v.rttMs && !/HTTP 429|timeout|network|fetch failed|ECONN/i.test(v.error); keyStreak.set(m.uid, bad ? (keyStreak.get(m.uid) || 0) + 1 : 0); if (keyStreak.get(m.uid) >= 2) add("key", "Kalshi key problem: " + v.error);
        const sl = v.rttMs != null && v.rttMs > 700; slowStreak.set(m.uid, sl ? (slowStreak.get(m.uid) || 0) + 1 : 0);
        if (slowStreak.get(m.uid) >= 2) add("slow", "Slow connection to Kalshi: " + Math.round(v.rttMs) + " ms");
      }
      for (const k of [...alertsNow.keys()]) if (!seen.has(k)) alertsNow.delete(k);
    } catch (e) { console.error("alerts:", e.message || e); }
    await new Promise((r) => setTimeout(r, 300000));
  }
}
app.get("/api/admin/alerts", users.requireOwner, (_req, res) => res.json({ at: Date.now(), alerts: [...alertsNow.values()].sort((a, b) => a.since - b.since) }));
app.post("/api/admin/speedcheck", users.requireOwner, wrap(async (req, res) => {
  const time = async (f) => { const t = Date.now(); try { await f(); return Date.now() - t; } catch { return null; } };
  const kal = [], cbs = [], now = Date.now();
  for (let i = 0; i < 3; i++) kal.push(await time(() => getJson(BASE + "/markets?series_ticker=KXBTC15M&status=open&limit=1")));
  for (let i = 0; i < 3; i++) cbs.push(await time(() => getJson("https://api.exchange.coinbase.com/products/BTC-USD/ticker")));
  const key = users.getKalshiKey(req.uid), mine = key ? await pingKalshi(key, 3) : null;
  const lagT = Date.now(); await new Promise((r) => setImmediate(r)); const lag = Date.now() - lagT;
  const lastCb = cbTicks.length ? cbTicks[cbTicks.length - 1][0] : 0, qNew = Math.max(0, ...Object.values(qt).map((q) => q.ts));
  const recent = stepTs.filter((t) => now - t < 5000).length;
  res.json({ t: now, kalshiMs: median(kal.filter((x) => x !== null)), coinbaseMs: median(cbs.filter((x) => x !== null)), yourKalshiMs: mine && mine.ms.length ? median(mine.ms) : null, yourKalshiError: mine ? mine.error || null : "no Kalshi key connected for this account",
    feeds: { coinbaseStreamAgeMs: lastCb ? now - lastCb : null, indexAgeMs: brti.ts ? now - brti.ts : null, indexOn: !!brti.on, quoteStream: !!(qWs && qWs.readyState === 1), quoteAgeMs: qNew ? now - qNew : null, quoteMarkets: qWanted.size,
      ethSpotAgeMs: feedsC.ETH.ts ? now - feedsC.ETH.ts : null, solSpotAgeMs: feedsC.SOL.ts ? now - feedsC.SOL.ts : null, xrpSpotAgeMs: feedsC.XRP.ts ? now - feedsC.XRP.ts : null, dogeSpotAgeMs: feedsC.DOGE.ts ? now - feedsC.DOGE.ts : null, restQuoteAgeMs: live.ts ? now - live.ts : null },
    bots: { stepsPerSec: Math.round((recent / 5) * 10) / 10, stepMs: lastStepMs, count: botIds().length }, eventLoopLagMs: lag });
}));
app.get("/api/admin/user/:uid", users.requireOwner, wrap(async (req, res) => {
  const uid = String(req.params.uid), m = users.userList().find((u) => u.uid === uid);
  if (!m) return res.status(404).json({ error: "No such user." });
  const row = await adminRow(m), c = liveFor(uid), S = c.state, nm = botNames(uid), rows = new Map();
  const add = (r) => { if (r && r.t) rows.set([r.t, r.ticker, r.tier].join("|"), r); };
  try { for (const line of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (line) try { const r = JSON.parse(line); if (r.uid === uid) add(r); } catch {} } } catch {}
  for (const o of S.orders || []) add({ uid, ...o });
  const paper = [customIid(uid), ...saved.filter((x) => savedOwned(x, uid)).map((x) => x.id), ...ppIdsFor(uid)].filter((id) => bots[id]).map((id) => { const st = bots[id].state; return { id, label: nm[id] || (ppMeta[id] && botmod.PRESETS[ppMeta[id]].label) || id, enabled: !!st.enabled, startBalance: st.startBalance, cash: st.cash, realized: st.realized, openLots: (st.lots || []).length, trades: (st.trades || []).slice(0, 100), log: (st.log || []).slice(0, 40) }; });
  res.json({ ...row, dms: dm.list(uid, 10), speed: await speedFor(uid), tester: users.testerPw(uid), me: users.me(uid), live: { armed: !!S.armed, endAfter: !!S.endAfter, stopNote: S.stopNote || null, botIds: S.botIds || [], botNames: (S.botIds || []).map((id) => nm[id] || id), perBetCap: S.perBetCap, dailyLossLimit: S.dailyLossLimit, maxOpen: S.maxOpen, events: (S.events || []).slice(0, 60) },
    orders: [...rows.values()].sort((a, b) => b.t - a.t).slice(0, 500), paper });
}));
app.post("/api/admin/ban", users.requireOwner, wrap(async (req, res) => {
  const b = req.body || {}, uid = String(b.uid || ""), on = !!b.on, r = users.setBanned(uid, on);
  if (!r.ok) return res.status(400).json(r);
  if (on) { // stop everything the account is doing; nothing is deleted
    for (const c of liveSides(uid)) { try { await c.disarm("account suspended by the admin"); } catch {} }
    for (const id of [customIid(uid), ...saved.filter((x) => savedOwned(x, uid)).map((x) => x.id), ...ppIdsFor(uid)]) { try { if (bots[id]) { bots[id].setEnabled(false); botmod.saveState(bots[id].state, id); } } catch {} }
  }
  res.json(r);
}));
app.post("/api/admin/broadcast", users.requireOwner, (req, res) => { // one text to every user's inbox
  const text = String((req.body || {}).text || ""); if (!text.trim()) return res.status(400).json({ error: "Type a message first." });
  let n = 0; for (const u of users.userList()) if (dm.send(u.uid, text).ok) n++; res.json({ ok: true, count: n });
});
app.post("/api/admin/dm", users.requireOwner, (req, res) => {
  const b = req.body || {}, uid = String(b.uid || ""); if (!users.userList().some((u) => u.uid === uid)) return res.status(404).json({ error: "No such user." });
  const r = dm.send(uid, b.text); if (!r.ok) return res.status(400).json(r); res.json({ ok: true, dms: dm.list(uid, 10) });
});
app.get("/api/me/telegram", users.requireUser, (req, res) => res.json(tg.status(req.uid)));
app.post("/api/me/telegram/link", users.requireUser, (req, res) => { const r = tg.makeCode(req.uid); res.status(r.ok ? 200 : 400).json(r); });
app.post("/api/me/telegram/unlink", users.requireUser, (req, res) => { tg.unlink(req.uid); res.json(tg.status(req.uid)); });
app.post("/api/me/telegram/prefs", users.requireUser, (req, res) => { const r = tg.setPrefs(req.uid, req.body || {}); res.status(r.ok ? 200 : 400).json({ ...r, ...tg.status(req.uid) }); });
app.post("/api/me/telegram/test", users.requireUser, wrap(async (req, res) => { const ok = await tg.send(req.uid, null, "🐮 Test OK"); res.json({ ok }); }));
// When Railway deploys a new version, every user gets ONE short sentence in their inbox: when it went live and what it is for. No names, no other data.
const deployFile = () => path.join(process.env.DATA_DIR || "./data", "deploy.json");
const lastUpdateText = () => { try { return JSON.parse(fs.readFileSync(deployFile(), "utf8")).text || ""; } catch { return ""; } };
function oneSentence(msg) {
  const lines = String(msg || "").split("\n"), subject = (lines[0] || "").trim(), why = (lines.find((l) => /^why:/i.test(l.trim())) || "").replace(/^why:\s*/i, "").trim();
  let t = [why, subject].find((x) => x && !/danny|\bowner\b|\badmin\b|co-authored|claude|https?:|[a-f0-9]{7,}/i.test(x)) || "";
  t = t.replace(/\s+/g, " ").replace(/^[a-z]/, (c) => c.toUpperCase()); const m = t.match(/^.*?[.!?](?=\s|$)/); if (m) t = m[0]; t = t.slice(0, 160).replace(/[.!?]+$/, "");
  return t ? t + "." : "Improvements and fixes.";
}
function deployNote() {
  try {
    const E = process.env, id = E.RAILWAY_DEPLOYMENT_ID || E.RAILWAY_GIT_COMMIT_SHA; if (!id) return;
    const f = deployFile(); let last = {}; try { last = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    if (last.id === id) return;
    const sameCode = last.sha && last.sha === (E.RAILWAY_GIT_COMMIT_SHA || "");
    const when = new Date().toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
    const text = sameCode ? last.text || "" : `🚀 Updated ${when}: ${oneSentence(E.RAILWAY_GIT_COMMIT_MESSAGE)}`;
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ id, sha: E.RAILWAY_GIT_COMMIT_SHA || "", t: Date.now(), text }));
    if (!last.id || sameCode || !text) return; // first run on a fresh data folder, or a redeploy of the same code: nothing new to say
    for (const u of users.userList()) dm.send(u.uid, text, { from: "Updates", quiet: true });
  } catch (e) { console.error("deploy note:", e.message || e); }
}
// One-time check on the connection-warming change: this Friday night (9 PM ET) the owner gets the order timing before vs after it went live.
function timingCheck() {
  try {
    const D = process.env.DATA_DIR || "./data", f = path.join(D, "timing-check.json"); let st = {}; try { st = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    if (!st.split) { st = { split: Date.now(), done: false }; fs.mkdirSync(D, { recursive: true }); fs.writeFileSync(f, JSON.stringify(st)); }
    if (st.done) return;
    const et = (t) => ({ d: new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), h: Number(new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false })) % 24 });
    const tick = () => {
      try {
        const n = et(Date.now()), sp = et(st.split); let target = null; // the first Friday (9 PM ET) on or after the change
        for (let i = 0; i < 8 && !target; i++) { const t = st.split + i * 86400000, dow = new Date(t).toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "short" }); if (dow === "Fri" && (i > 0 || sp.h < 21)) target = et(t).d; }
        if (!target || !(n.d > target || (n.d === target && n.h >= 21))) return;
        const rows = []; try { for (const line of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (line) try { rows.push(JSON.parse(line)); } catch {} } } catch {}
        const ok = rows.filter((r) => Number.isFinite(r.orderMs) && r.t), wk = st.split - 7 * 86400000;
        const med = (a) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
        const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null), f1 = (v) => (v == null ? "n/a" : Math.round(v) + " ms");
        const bef = ok.filter((r) => r.t >= wk && r.t < st.split), aft = ok.filter((r) => r.t >= st.split);
        const line = (nm, l) => `${nm}: ${l.length} orders · order ${f1(med(l.map((r) => r.orderMs)))} typical, ${f1(avg(l.map((r) => r.orderMs)))} average · check ${f1(med(l.filter((r) => Number.isFinite(r.prepMs)).map((r) => r.prepMs)))} typical`;
        const text = `⏱️ Order speed after keeping the connection warm\n${line("Before (prior 7 days)", bef)}\n${line("After (since the change)", aft)}${aft.length < 8 ? "\nOnly a few orders since the change, so this is a rough picture." : ""}`;
        for (const o of users.userList()) if (users.isOwner(o.uid)) { dm.send(o.uid, text, { from: "System", quiet: true, long: true }); tg.send(o.uid, null, text); }
        st.done = true; fs.writeFileSync(f, JSON.stringify(st)); clearInterval(iv);
      } catch (e) { console.error("timing check:", e.message || e); }
    };
    const iv = setInterval(tick, 600000); if (iv.unref) iv.unref(); setTimeout(tick, 30000);
  } catch (e) { console.error("timing check:", e.message || e); }
}
// One-time clean slate: every old inbox message is removed (all users), then the latest update line is the only thing anyone sees.
function inboxReset() {
  try {
    const f = path.join(process.env.DATA_DIR || "./data", "inbox-reset.json"); if (fs.existsSync(f)) return;
    dm.clearAll(); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ t: Date.now() }));
    const text = lastUpdateText(); if (text) for (const u of users.userList()) dm.send(u.uid, text, { from: "Updates", quiet: true });
  } catch (e) { console.error("inbox reset:", e.message || e); }
}
// Telegram: a short result message for the day that just ended (US Eastern), sent a minute after midnight to linked users who have it on.
const tgPeriod = async (title, from, to, only) => { // one result message per linked user for a span of US Eastern days: live stack bots (crypto), live combos, weather and commodities; paper bots are not included
  const money = (v) => `${v < 0 ? "-" : "+"}$${Math.abs(v).toFixed(2)}`, pre = commPrefixes();
  for (const uid of tg.linkedUids()) {
    if (only && uid !== only) continue;
    try {
      if (tg.status(uid).prefs.daily === false) continue;
      let L = "", K = "", W = "";
      if (users.hasKalshiKey(uid)) {
        const rep = await reportFor({ uidOverride: uid, query: { from, to, tz: 300, show: "live" }, headers: {} }), tr = rep.trades.filter((x) => !pre.some((q) => String(x.ticker || "").startsWith(q))); // commodity bot trades are reported on their own line
        if (tr.length) { const w = tr.filter((x) => x.pnl > 0).length; L = `💵 Crypto: ${money(tr.reduce((a, x) => a + x.pnl, 0))} · ${tr.length} trades (${w}W ${tr.length - w}L)`; }
        try { const c = await liveFor(uid).spanByPrefix(pre, from, to); if (c.n) K = `🛢️ Commodities: ${money(c.pnl)} · ${c.n} trades (${c.wins}W ${c.losses}L)`; } catch {}
      }
      { const bets = []; for (const e of [wxEng.get(uid), rainEng.get(uid)]) if (e) for (const b of e.state.bets || []) if (b.status === "settled" && Number.isFinite(b.pnl) && b.settledAt >= from && b.settledAt <= to) bets.push(b.pnl / 100); // weather and rain bot bets that settled in the span
        if (bets.length) W = `🌦️ Weather: ${money(bets.reduce((a, v) => a + v, 0))} · ${bets.length} bets (${bets.filter((v) => v > 0).length}W ${bets.filter((v) => v <= 0).length}L)`; }
      const cb = []; for (const b of cbLoad()) if (b.uid === uid && b.mode === "live") for (const x of b.bets || []) if (x.status === "done" && x.closeAt >= from && x.closeAt <= to && Number.isFinite(Number(x.pnl))) cb.push(Number(x.pnl)); // live combo bets that settled in the span
      const sum = cb.reduce((a, v) => a + v, 0), C = cb.length ? `🎰 Combos: ${money(sum)} · ${cb.length} bets (${cb.filter((v) => v > 0).length}W ${cb.filter((v) => v <= 0).length}L)` : "";
      if (!L && !K && !W && !C) continue;
      await tg.send(uid, "daily", title + "\n" + [L, C, W, K].filter(Boolean).join("\n"));
    } catch {}
  }
};
const etStart = () => { const D = 86400000; return Math.floor((Date.now() - 5 * 3600000) / D) * D + 5 * 3600000; }; // today's Eastern midnight
const etLabel = (t) => new Date(t - 5 * 3600000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const tgDaily = (only) => { const D = 86400000, st = etStart(); return tgPeriod("📊 Yesterday", st - D, st - 1, only); };
const tgWeekly = (only) => { const D = 86400000, st = etStart(); return tgPeriod(`📅 Last week (${etLabel(st - 7 * D)} – ${etLabel(st - D)})`, st - 7 * D, st - 1, only); }; // runs on Mondays: the 7 Eastern days before
const tgMonthly = (only) => { const D = 86400000, st = etStart(), d = new Date(st - D - 5 * 3600000), ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) + 5 * 3600000; return tgPeriod("🗓️ " + new Date(ms).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }), ms, st - 1, only); }; // runs on the 1st: the whole month that just ended
{ const flag = path.join(process.env.DATA_DIR || "./data", "daily-resend-v2.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); for (const u of users.userList()) if (users.isOwner(u.uid)) await tgDaily(u.uid); console.log("DAILY-RESEND sent"); } catch (e) { console.log("DAILY-RESEND failed " + e.message); } }, 60000); if (t.unref) t.unref(); } // one-time: send yesterday's summary again with the new combo line, to the owner only
const dayTrades = async (skipRe) => { // read-only: the followed bots replayed over a year at the live bet size, one list of [closeSeconds, pnl$]
  const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return null; const S = liveFor(ow.uid).state, per = Math.max(1, S.perBetCap || 5), skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), DAYMS = 86400000, seen = new Set(), all = [], used = [], cache = {};
    for (const id of S.botIds || []) { let cfg = null, coin = null; if (botmod.PRESETS[id]) { cfg = botmod.PRESETS[id].cfg; coin = botmod.PRESETS[id].asset || assetFor(id); } else { const m = saved.find((x) => x.id === id); if (m) { cfg = m.tester; coin = (m.tester || {}).coin; } } if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner")) continue; const c = hist.coinOk(coin) ? coin : "BTC"; if (skipC.has(c)) continue; if (skipRe) { const m2 = saved.find((x) => x.id === id), nm = (botmod.PRESETS[id] && botmod.PRESETS[id].name) || (m2 && m2.name) || id; if (skipRe.test(nm)) continue; }
      const smp = cache[c] || (cache[c] = samplesWith(c)), n0 = all.length; backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: skipH.size ? (cl) => skipH.has(hourET(cl * 1000)) : undefined, onTrade: (cl, pnl, cost, mk, sd) => { const k = c + ":" + cl; if (seen.has(k)) return; seen.add(k); all.push([cl, pnl, cost, mk, sd, c, id]); } }); used.push(id + ":" + (all.length - n0)); await new Promise((r) => setImmediate(r)); }
    return { all, per, used };
};
{ const flag = path.join(process.env.DATA_DIR || "./data", "daypattern-v1.done"); const t = setTimeout(async () => { // one-time, read-only: does a losing start to the day carry on? Reads saved history only, places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, per = Math.max(1, S.perBetCap || 5), skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), DAYMS = 86400000, seen = new Set(), all = [], used = [], cache = {};
    for (const id of S.botIds || []) { let cfg = null, coin = null; if (botmod.PRESETS[id]) { cfg = botmod.PRESETS[id].cfg; coin = botmod.PRESETS[id].asset || assetFor(id); } else { const m = saved.find((x) => x.id === id); if (m) { cfg = m.tester; coin = (m.tester || {}).coin; } } if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner")) continue; const c = hist.coinOk(coin) ? coin : "BTC"; if (skipC.has(c)) continue;
      const smp = cache[c] || (cache[c] = samplesWith(c)), n0 = all.length; backtest(smp, { ...cfg, coin: c, days: 365, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, skipDay: skipH.size ? (cl) => skipH.has(hourET(cl * 1000)) : undefined, onTrade: (cl, pnl) => { const k = c + ":" + cl; if (seen.has(k)) return; seen.add(k); all.push([cl, pnl]); } }); used.push(id + ":" + (all.length - n0)); await new Promise((r) => setImmediate(r)); }
    const rep = dayrule.analyze(all, per); rep.bots = used; rep.note = "Bets followed in the order set on the Live page; a second bot on the same coin and market is skipped, like the live duplicate check. Backtest at the live bet size, no daily stop."; try { fs.writeFileSync(path.join(process.env.DATA_DIR || "./data", "daypattern.json"), JSON.stringify(rep)); } catch {}
    console.log("DAYPATTERN-1 " + JSON.stringify({ days: rep.days, trades: rep.trades, total: rep.total, per: rep.per, bots: rep.bots, dayShare: rep.dayShare, worstWeek: rep.worstWeek })); console.log("DAYPATTERN-2 start " + JSON.stringify(rep.start)); console.log("DAYPATTERN-3 next " + JSON.stringify(rep.next)); console.log("DAYPATTERN-4 nextDay " + JSON.stringify(rep.nextDay)); console.log("DAYPATTERN-5 rules " + JSON.stringify(rep.rules));
  } catch (e) { console.log("DAYPATTERN failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const mb = (x) => Math.round(x / 1048576), snap = () => { const m = process.memoryUsage(); return { rssMB: mb(m.rss), heapUsedMB: mb(m.heapUsed), heapTotalMB: mb(m.heapTotal), externalMB: mb(m.external), arrayBuffersMB: mb(m.arrayBuffers) }; }; // read-only memory diagnostics: shows whether the ~1 GB is real data or just garbage Node has not collected yet
  const t = setTimeout(() => { try { const per = {}; let total = 0; for (const c of ["BTC", ...ALT]) { if (c !== "BTC" && !hist.coinOk(c)) continue; try { const n = hist.samplesFor(c).length; per[c] = n; total += n; } catch {} }
    const before = snap(); let after = null; try { v8.setFlagsFromString("--expose_gc"); const gc = vm.runInNewContext("gc"); gc(); gc(); after = snap(); } catch (e) { after = { err: String(e.message || e) }; }
    console.log("MEMREPORT " + JSON.stringify({ before, afterForcedGC: after, samplesTotal: total, samplesPerCoin: per, heapLimitMB: mb(v8.getHeapStatistics().heap_size_limit), brtiMinutes: hist.brtiMin.size, uptimeMin: Math.round(process.uptime() / 60) })); } catch (e) { console.log("MEMREPORT failed " + e.message); }
    const iv = setInterval(() => { try { console.log("MEM " + JSON.stringify(snap())); } catch {} }, 30 * 60000); if (iv.unref) iv.unref(); }, 240000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "combodd-v1.done"); const t = setTimeout(() => { // one-time, read-only: Adaptive Sizing and Drawdown Pause replayed on every settled live combo bet on file. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const j = (o) => JSON.stringify(o), r2 = (x) => Math.round(x * 100) / 100, bots = cbLoad().filter((b) => b.mode === "live"), all = [], per = {};
    for (const b of bots) { const a = (b.bets || []).filter((x) => x.mode === "live" && x.status === "done" && x.cost > 0 && Number.isFinite(Number(x.pnl)) && x.closeAt > 0); per[b.name] = a; for (const x of a) all.push(x); }
    const costs = all.map((x) => x.cost).sort((a, b) => a - b), base = costs.length ? costs[Math.floor(costs.length / 2)] : 5, tr = (a) => a.map((x) => [x.closeAt / 1000, Number(x.pnl) / x.cost * base]); // every bet scaled to one normal bet size
    console.log("COMBODD-0 " + j({ bots: bots.map((b) => ({ name: b.name, n: per[b.name].length })), totalBets: all.length, normalBet: r2(base), firstBet: all.length ? new Date(Math.min(...all.map((x) => x.closeAt))).toISOString().slice(0, 10) : null, note: "real settled live combo bets, each scaled to one normal bet; skipped bets keep counting in the record, like the stack study" }));
    const run = (name, a) => { if (a.length < 30) { console.log("COMBODD-SKIP " + j({ set: name, n: a.length, why: "fewer than 30 bets" })); return; } const t = tr(a), both = (r) => Math.min(r.timingOld, r.timingNew);
      const A = dayrule.adaptGrid(t, base), G = dayrule.ddGrid(t, base); console.log("COMBODD-FLAT " + j({ set: name, n: a.length, days: A.days, flatTotal: A.flatTotal, ddFlat: G.flatRow }));
      console.log("COMBODD-ADAPT-LIVE " + j({ set: name, row: A.live })); A.rows.slice().sort((x, y) => both(y) - both(x)).slice(0, 3).forEach((r, k) => console.log("COMBODD-ADAPT-TOP-" + (k + 1) + " " + j({ set: name, ...r })));
      console.log("COMBODD-ADAPT-LUCK " + j({ set: name, cells: A.rows.length, positiveBothHalves: A.rows.filter((x) => x.timingOld > 0 && x.timingNew > 0).length }));
      const std = G.rows.find((x) => x.peakDays === 0 && x.downBets === 5 && x.resumeAt === 0.5 && x.cutTo === 0); console.log("COMBODD-DD-STD " + j({ set: name, row: std }));
      G.rows.slice().sort((x, y) => both(y) - both(x)).slice(0, 3).forEach((r, k) => console.log("COMBODD-DD-TOP-" + (k + 1) + " " + j({ set: name, ...r })));
      console.log("COMBODD-DD-LUCK " + j({ set: name, cells: G.rows.length, positiveBothHalves: G.rows.filter((x) => x.timingOld > 0 && x.timingNew > 0).length })); };
    run("ALL-BOTS", all); for (const b of bots) if (per[b.name].length >= 30) run(b.name, per[b.name]); console.log("COMBODD-DONE");
  } catch (e) { console.log("COMBODD failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "exits-v1.done"); const t = setTimeout(async () => { // one-time, read-only: exits for favorite-side bets (hold, stop-loss, target-cross, take-profit, take-profit then re-enter). Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const { exitStudy } = await import("./exitstudy.js"), coins = Object.keys(hist.COINS).filter((c) => !COMM_SIDE.has(c) && (hist.samplesFor(c) || []).length > 200), btc = hist.samplesFor("BTC") || [], all = []; for (const c of coins) for (const s of hist.samplesFor(c)) all.push(s);
    const rows = [...exitStudy([{ name: "BTC", samples: btc }, { name: "ALL-CRYPTO", samples: all }], [10, 5], [90, 94]), ...exitStudy([{ name: "BTC", samples: btc }], [10], [85, 89])];
    console.log("EXIT-0 " + JSON.stringify({ coins, btcMarkets: btc.length, allMarkets: all.length, note: "favorite-side entry, $25 bet, 1-minute price paths, fees and 2c slippage each way; older = first 2/3 of history, newer = last 1/3" }));
    for (const r of rows) console.log("EXIT-ROW " + JSON.stringify(r)); console.log("EXIT-DONE");
  } catch (e) { console.log("EXIT failed " + e.message); } }, 150000); if (t.unref) t.unref(); }
const ownerLive = () => { try { const ow = users.userList().find((u) => users.isOwner(u.uid)); return ow ? liveFor(ow.uid) : null; } catch { return null; } };
{ const flag = path.join(process.env.DATA_DIR || "./data", "decayslip-v1.done"); const t = setTimeout(async () => { // one-time, read-only: which followed bots and price ranges are fading, and what each price range really nets after fees and measured slippage. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d || !d.all.length) { console.log("DECAY no trades"); return; } const { decayStudy, slipStudy } = await import("./decaystudy.js"), j = (o) => JSON.stringify(o);
    const D = decayStudy(d.all, bucketOf, BUCKETS); console.log("DECAY-0 " + j({ span: D.span, thirdsProfit: D.thirds, bots: D.bots, fadingBots: D.fadingBots, note: "replay at the live bet size, no fees or slippage; thirds are oldest to newest; fading = made money in the older two thirds, lost in the newest" }));
    D.worstNewest.forEach((b, i) => console.log("DECAY-WORST-" + (i + 1) + " " + j(b))); D.bestNewest.forEach((b, i) => console.log("DECAY-BEST-" + (i + 1) + " " + j(b)));
    D.bucketsByThird.forEach((b) => console.log("DECAY-PRICE " + j(b))); for (const L of [30, 60, 90]) console.log("DECAY-WALK-" + L + " " + j({ lookbackDays: L, ...D.walkForward[L], note: "follow a bot only on days its previous N days were positive; scored over the last 180 days" }));
    const real = BUCKETS.map(([a, b]) => { const m = (a + b) / 2; return m <= 70 ? 0.7 : m <= 85 ? 3.6 : m <= 90 ? 2.0 : m <= 93 ? 1.25 : m <= 95 ? -0.5 : 0.0; });
    slipStudy(d.all, d.per, bucketOf, BUCKETS, real).forEach((r) => console.log("SLIP-NET " + j(r)));
    const lv = ownerLive(); const od = lv ? (lv.state.orders || []).filter((o) => o && o.filled > 0 && o.cost) : []; const sl = od.map((o) => o.cost / o.filled - o.saw).sort((a, b) => a - b), q = (p) => (sl.length ? Math.round(sl[Math.min(sl.length - 1, Math.floor(sl.length * p))] * 10) / 10 : null);
    console.log("SLIP-DIST " + j({ fills: sl.length, p10: q(0.1), median: q(0.5), p90: q(0.9), over3c: sl.filter((x) => x > 3).length, over5c: sl.filter((x) => x > 5).length, allowance: lv ? lv.state.slip : null }));
    console.log("DECAY-DONE");
  } catch (e) { console.log("DECAY failed " + e.message); } }, 130000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "ddprice-v1.done"); const t = setTimeout(async () => { // one-time, read-only: sizing by drawdown and sizing by entry price, on the followed bots replayed over a year. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d || !d.all.length) { console.log("DDPRICE no trades"); return; }
    const j = (o) => JSON.stringify(o), both = (r) => Math.min(r.timingOld, r.timingNew), G = dayrule.ddGrid(d.all.map((x) => [x[0], x[1]]), d.per), Pz = dayrule.priceGrid(d.all, d.per, bucketOf, BUCKETS);
    console.log("DD-0 " + j({ per: d.per, trades: G.trades, days: G.days, flat: G.flatRow, note: "backtest at the live bet size, no fees or slippage; timing = what the rule made beyond betting its average size all the time" }));
    G.rows.slice().sort((a, b) => both(b) - both(a)).slice(0, 8).forEach((r, i) => console.log("DD-TOP-" + (i + 1) + " " + j(r)));
    G.rows.filter((r) => r.total >= G.flatRow.total * 0.9).sort((a, b) => a.maxDD - b.maxDD).slice(0, 5).forEach((r, i) => console.log("DD-SAFE-" + (i + 1) + " (keeps 90%+ of flat profit, lowest drawdown) " + j(r)));
    for (const D of [3, 5, 10, 20]) { const r = G.rows.find((x) => x.peakDays === 0 && x.downBets === D && x.cutTo === 0.5 && x.resumeAt === 0.5); console.log("DD-STD-" + D + " (half size, whole-year peak) " + j(r)); }
    console.log("DD-LUCK " + j({ cells: G.rows.length, timingPositiveBothHalves: G.rows.filter((x) => x.timingOld > 0 && x.timingNew > 0).length, avgTiming: Math.round(G.rows.reduce((a, x) => a + x.timing, 0) / G.rows.length * 100) / 100 }));
    console.log("PRICE-0 " + j({ trades: Pz.trades, flat: Pz.flatRow, scoredBuckets: Pz.scoredBuckets, persistCorrOldVsNewPerBet: Pz.persistCorr, note: "persist corr near 0 = a price range's past record does not predict its future" }));
    Pz.stat.forEach((s) => console.log("PRICE-BUCKET " + j(s))); Pz.tiers.forEach((s) => console.log("PRICE-TIER " + j(s))); Pz.walk.forEach((s) => console.log("PRICE-WALK " + j(s)));
    Pz.rolling.slice().sort((a, b) => both(b) - both(a)).slice(0, 6).forEach((r, i) => console.log("PRICE-ROLL-TOP-" + (i + 1) + " " + j(r)));
    console.log("PRICE-ROLL-LUCK " + j({ cells: Pz.rolling.length, timingPositiveBothHalves: Pz.rolling.filter((x) => x.timingOld > 0 && x.timingNew > 0).length, avgTiming: Math.round(Pz.rolling.reduce((a, x) => a + x.timing, 0) / Pz.rolling.length * 100) / 100 }));
    console.log("DDPRICE-DONE");
  } catch (e) { console.log("DDPRICE failed " + e.message); } }, 90000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "adaptsize-v1.done"); const t = setTimeout(async () => { // one-time, read-only: Adaptive Sizing looked at by how many past bets it uses (5-50) and by each bot's own record. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d || !d.all.length) { console.log("ADAPT no trades"); return; }
    const j = (o) => JSON.stringify(o), A = dayrule.adaptGrid(d.all.map((x) => [x[0], x[1]]), d.per), B = dayrule.botGrid(d.all, d.per), both = (r) => Math.min(r.timingOld, r.timingNew);
    console.log("ADAPT-0 " + j({ bots: d.used, per: d.per, trades: A.trades, days: A.days, flatTotal: A.flatTotal, note: "backtest at the live bet size, no fees or slippage; timing = what the rule made beyond betting its average size all the time" }));
    console.log("ADAPT-LIVE (last 20, 2 bets, 1.5x / 0.5x) " + j(A.live)); console.log("ADAPT-STATES-5bets " + j(A.states5));
    for (const N of [5, 10, 20, 30, 40, 50]) { const r = A.rows.filter((x) => x.N === N), std = r.find((x) => x.T === 2 && x.up === 1.5 && x.down === 0.5), best = r.slice().sort((a, b) => both(b) - both(a))[0]; console.log("ADAPT-WINDOW-" + N + " standardRule " + j(std) + " bestByBothHalves " + j(best) + " cellsPositiveBothHalves " + r.filter((x) => x.timingOld > 0 && x.timingNew > 0).length + "/" + r.length); }
    A.rows.slice().sort((a, b) => both(b) - both(a)).slice(0, 8).forEach((r, i) => console.log("ADAPT-TOP-" + (i + 1) + " " + j(r)));
    console.log("ADAPT-LUCK " + j({ cells: A.rows.length, timingPositiveBothHalves: A.rows.filter((x) => x.timingOld > 0 && x.timingNew > 0 && (x.up !== 1 || x.down !== 1)).length, avgTiming: Math.round(A.rows.reduce((a, x) => a + x.timing, 0) / A.rows.length * 100) / 100 }));
    console.log("BOT-0 " + j({ bots: B.bots, trades: B.trades, scoredBots: B.scoredBots, persistCorrOldVsNewPerBet: B.persistCorr, note: "persist corr near 0 = a bot's past record does not predict its future" }));
    B.tiers.forEach((x) => console.log("BOT-TIER " + j(x))); B.walk.forEach((x) => console.log("BOT-WALK " + j(x)));
    B.rolling.slice().sort((a, b) => both(b) - both(a)).slice(0, 8).forEach((r, i) => console.log("BOT-ROLL-TOP-" + (i + 1) + " " + j(r)));
    console.log("BOT-ROLL-LUCK " + j({ cells: B.rolling.length, timingPositiveBothHalves: B.rolling.filter((x) => x.timingOld > 0 && x.timingNew > 0).length, avgTiming: Math.round(B.rolling.reduce((a, x) => a + x.timing, 0) / B.rolling.length * 100) / 100 }));
    console.log("ADAPT-DONE");
  } catch (e) { console.log("ADAPT failed " + e.message); } }, 90000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "stopgrid-v1.done"); const t = setTimeout(async () => { // one-time, read-only: the followed stack bots replayed over a year at the live bet size with every daily loss-stop / profit-stop pair. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d || !d.all.length) { console.log("STOPGRID no trades"); return; }
    const LS = [0, 5, 10, 15, 20, 30, 40, 50, 75, 100, 150, 250], PS = [0, 5, 10, 15, 20, 30, 50, 75, 100, 150, 250, 500], g = dayrule.stopGrid(d.all.map((x) => [x[0], x[1]]), LS, PS), R = g.rows, base = R.find((r) => !r.loss && !r.profit), j = (o) => JSON.stringify(o);
    console.log("STOPGRID-0 " + j({ bots: d.used, per: d.per, trades: d.all.length, days: g.days, olderDays: g.olderDays, newerDays: g.newerDays, note: "stack bots only, settled P&L by Eastern day, no fees or slippage; combo bots cannot be replayed" }));
    console.log("STOPGRID-BASE no stops " + j(base));
    const row = (r) => ({ loss: r.loss, profit: r.profit, all: r.all, older: r.older, newer: r.newer });
    console.log("STOPGRID-LOSSONLY " + j(R.filter((r) => !r.profit).map((r) => [r.loss, r.all.total, r.all.worstDay, r.all.maxDrawdown, r.all.stoppedDays, r.older.total, r.newer.total])) + " cols=loss,total,worstDay,maxDD,stoppedDays,olderTotal,newerTotal");
    console.log("STOPGRID-PROFITONLY " + j(R.filter((r) => !r.loss).map((r) => [r.profit, r.all.total, r.all.worstDay, r.all.maxDrawdown, r.all.stoppedDays, r.older.total, r.newer.total])) + " cols=profit,total,worstDay,maxDD,stoppedDays,olderTotal,newerTotal");
    const byOld = R.slice().sort((a, b) => b.older.total - a.older.total); byOld.slice(0, 6).forEach((r, i) => console.log("STOPGRID-PICKOLD-" + (i + 1) + " (picked on the older 2/3, tested on the newest 1/3) " + j(row(r))));
    const byAll = R.slice().sort((a, b) => b.all.total - a.all.total); byAll.slice(0, 5).forEach((r, i) => console.log("STOPGRID-BESTTOTAL-" + (i + 1) + " " + j(row(r))));
    const ratio = (r) => (r.all.maxDrawdown > 0 ? r.all.total / r.all.maxDrawdown : -1e9), byDd = R.filter((r) => r.all.total >= base.all.total * 0.5 || base.all.total <= 0).sort((a, b) => ratio(b) - ratio(a)); byDd.slice(0, 5).forEach((r, i) => console.log("STOPGRID-BESTRISK-" + (i + 1) + " " + j(row(r))));
    const better = R.filter((r) => (r.loss || r.profit) && r.older.total > base.older.total && r.newer.total > base.newer.total).length; console.log("STOPGRID-LUCK " + j({ cells: R.length - 1, betterThanNoStopInBothHalves: better, noStopOlder: base.older.total, noStopNewer: base.newer.total }));
    console.log("STOPGRID-DONE");
  } catch (e) { console.log("STOPGRID failed " + e.message); } }, 90000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "daysizing-v1.done"); const t = setTimeout(async () => { // one-time, read-only: would betting more on good days and less on bad days have helped? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d) return; const rows = dayrule.sizing(d.all, d.per); try { fs.writeFileSync(path.join(process.env.DATA_DIR || "./data", "daysizing.json"), JSON.stringify(rows)); } catch {}
    console.log("DAYSIZING-1 " + JSON.stringify({ trades: d.all.length, per: d.per })); rows.forEach((r, i) => console.log("DAYSIZING-R" + (i + 2) + " " + JSON.stringify(r)));
  } catch (e) { console.log("DAYSIZING failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "combosizing-v1.done"); const t = setTimeout(async () => { // one-time, read-only: the same day-pattern and sizing tests on the live combo bots. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const lo = Date.now() / 1000 - 365 * 86400, all = [], per = [], byCache = {};
    for (const b of cbLoad()) { if (b.mode !== "live" || !b.rule) continue; const R = b.rule, coins = (R.coins || []).filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)); if (coins.length < (R.n || 3)) continue; const ck = coins.join(","), by = byCache[ck] || (byCache[ck] = comboRuleBy(coins));
      const bets = comboRuleRun({ n: R.n, kmin: R.kmin, kmax: R.kmax, minLeg: R.minLeg, minCombo: R.minCombo || 0, markup: Number(b.maxExtra) || 3, bet: 1, all: R.mode === "all", maxCombos: R.maxCombos || 5 }, by, true).filter((x) => x.close >= lo);
      for (const x of bets) all.push([x.close, x.usd]); per.push({ bot: b.name, bets: bets.length, usd: Math.round(bets.reduce((a, x) => a + x.usd, 0) * 100) / 100, win: bets.length ? Math.round(bets.filter((x) => x.win).length / bets.length * 1000) / 10 : null }); await new Promise((r) => setImmediate(r)); }
    const rep = dayrule.analyze(all, 1), rows = dayrule.sizing(all, 1); try { fs.writeFileSync(path.join(process.env.DATA_DIR || "./data", "combosizing.json"), JSON.stringify({ rep, rows, per })); } catch {}
    console.log("COMBOPATTERN-1 " + JSON.stringify({ days: rep.days, bets: rep.trades, total: rep.total, bet: 1, dayShare: rep.dayShare, worstWeek: rep.worstWeek, bots: per })); console.log("COMBOPATTERN-2 start " + JSON.stringify(rep.start)); console.log("COMBOPATTERN-3 next " + JSON.stringify(rep.next)); console.log("COMBOPATTERN-4 nextDay " + JSON.stringify(rep.nextDay)); console.log("COMBOPATTERN-5 rules " + JSON.stringify(rep.rules)); rows.forEach((r, i) => console.log("COMBOSIZING-R" + (i + 1) + " " + JSON.stringify(r)));
  } catch (e) { console.log("COMBOPATTERN failed " + e.message); } }, 150000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "paper50-v1.done"); const t = setTimeout(async () => { // one-time, read-only: how many paper bets were entered at exactly 50 cents (the feed's stand-in for no quote)? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const rows = []; let all = 0, a50 = 0, p50 = 0, pAll = 0, w50 = 0, byPx = {};
    for (const f of fs.existsSync(REPORT_DIR()) ? fs.readdirSync(REPORT_DIR()).filter((x) => x.endsWith(".ndjson")) : []) { const id = f.replace(/\.ndjson$/, ""), tr = readTrades(id); let n = 0, n50 = 0, pn50 = 0, pn = 0;
      for (const x of tr) { n++; pn += x.pnl || 0; const e = Math.round(x.entry); byPx[e] = (byPx[e] || 0) + 1; if (e === 50) { n50++; pn50 += x.pnl || 0; if ((x.pnl || 0) > 0) w50++; } }
      all += n; a50 += n50; p50 += pn50; pAll += pn; if (n50) rows.push({ bot: id, bets: n, at50: n50, pct: Math.round(n50 / n * 1000) / 10, pnlAt50: Math.round(pn50 * 100) / 100, pnlAll: Math.round(pn * 100) / 100 }); await new Promise((r) => setImmediate(r)); }
    const near = {}; for (const k of [48, 49, 50, 51, 52]) near[k] = byPx[k] || 0;
    console.log("PAPER50-1 " + JSON.stringify({ bets: all, at50: a50, pct: all ? Math.round(a50 / all * 1000) / 10 : 0, pnlAt50: Math.round(p50 * 100) / 100, pnlAll: Math.round(pAll * 100) / 100, winsAt50: w50, nearBy: near })); rows.sort((a, b) => b.at50 - a.at50).slice(0, 12).forEach((r, i) => console.log("PAPER50-" + (i + 2) + " " + JSON.stringify(r)));
  } catch (e) { console.log("PAPER50 failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "botgap-v1.done"); const t = setTimeout(async () => { // one-time, read-only: why do the live results of the saved XRP 5% Stack (Guarded) bot differ from its back test? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const r1 = (x) => Math.round(x * 10) / 10, et = (ms) => new Date(ms - 5 * 3600000).toISOString().slice(0, 10);
    const agg = (a) => { const n = a.length, w = a.filter((x) => x.pnl > 0).length; return n ? { n, win: r1(w / n * 100), avgEntry: r1(a.reduce((q, x) => q + (x.entry || 0), 0) / n), pnl: Math.round(a.reduce((q, x) => q + x.pnl, 0) * 100) / 100 } : { n: 0 }; };
    for (const m of saved.filter((x) => /5% Stack \(Guarded\)/.test(x.name || "") && x.tester && /XRP/.test(x.tester.coin || x.name))) {
      const tr = readTrades(m.id); console.log("BOTGAP-LIVE " + JSON.stringify({ id: m.id, name: m.name, uid: m.uid ? "u" : "owner", test: m.test, live: agg(tr), first: tr.length ? et(tr[0].t) : null, last: tr.length ? et(tr[tr.length - 1].t) : null }));
      const by = (f) => { const o = {}; for (const x of tr) (o[f(x)] ||= []).push(x); return Object.fromEntries(Object.entries(o).sort().map(([k, v]) => [k, agg(v)])); };
      console.log("BOTGAP-BYPART " + JSON.stringify(by((x) => "part" + x.part + "/min" + x.minute)));
      console.log("BOTGAP-BYPX " + JSON.stringify(by((x) => x.entry < 85 ? "<85" : x.entry < 90 ? "85-89" : x.entry < 95 ? "90-94" : "95+")));
      console.log("BOTGAP-BYDAY " + JSON.stringify(by((x) => et(x.t))));
      console.log("BOTGAP-LOSSES " + JSON.stringify(tr.filter((x) => x.pnl <= 0).slice(-12).map((x) => ({ d: new Date(x.t - 5 * 3600000).toISOString().slice(5, 16), part: x.part, min: x.minute, entry: Math.round(x.entry), side: x.side, res: x.result, reason: x.reason }))));
      const coin = hist.coinOk(m.tester.coin) ? m.tester.coin : "XRP";
      for (const d of [7, 14, 30, 90, 365]) { const got = []; const r = backtest(samplesWith(coin), { ...m.tester, days: d, onTrade: (cl, pnl, cost) => got.push({ pnl, entry: 0, cost }) }); const w = got.filter((x) => x.pnl > 0).length; console.log("BOTGAP-BT " + d + "d " + JSON.stringify({ n: got.length, win: got.length ? r1(w / got.length * 100) : 0, ret: r1((r.ret || 0) * 100), drop: r1((r.maxDrawdown || 0) * 100), span: Math.round(r.coverage.spanDays), markets: r.coverage.markets })); await new Promise((q) => setImmediate(q)); }
      console.log("BOTGAP-CFG " + JSON.stringify(m.tester));
    }
  } catch (e) { console.log("BOTGAP failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "filters-v1.done"); const t = setTimeout(async () => { // one-time, read-only: would skipping bets when other coins disagree, in bad hours, or in the last minute help the live stack? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d || !d.all.length) return; const T = d.all, per = d.per, r2 = (x) => Math.round(x * 100) / 100;
    const stat = (a) => { const n = a.length, w = a.filter((x) => x[1] > 0).length, pnl = a.reduce((q, x) => q + x[1], 0); return n ? { n, win: r2(w / n * 100), pnl: r2(pnl), perStake: r2(pnl / (n * per)) } : { n: 0, pnl: 0, perStake: 0 }; };
    const mid = T.map((x) => x[0]).sort((a, b) => a - b)[Math.floor(T.length / 2)], H1 = T.filter((x) => x[0] < mid), H2 = T.filter((x) => x[0] >= mid);
    console.log("FILT-0 " + JSON.stringify({ per, all: stat(T), firstHalf: stat(H1), secondHalf: stat(H2) }));
    // 1) entry minute
    const byK = {}; for (const x of T) (byK[x[3]] ||= []).push(x); console.log("FILT-MIN " + JSON.stringify(Object.fromEntries(Object.entries(byK).sort((a, b) => a[0] - b[0]).map(([k, v]) => [k + "m", stat(v)]))));
    for (const lim of [1, 2]) { const keep = T.filter((x) => !(x[3] <= lim)), k1 = H1.filter((x) => !(x[3] <= lim)), k2 = H2.filter((x) => !(x[3] <= lim)); console.log("FILT-MIN-SKIP<=" + lim + " " + JSON.stringify({ kept: stat(keep), firstHalf: stat(k1), secondHalf: stat(k2) })); }
    // 2) hours: pick the losing hours in the first half only, then judge them on the second half
    const hrs = (a) => { const o = {}; for (const x of a) (o[hourET(x[0] * 1000)] ||= []).push(x); return o; }, h1 = hrs(H1), hAll = hrs(T), bad = Object.keys(h1).filter((h) => h1[h].length >= 40 && stat(h1[h]).pnl < 0).map(Number);
    console.log("FILT-HOUR-ALL " + JSON.stringify(Object.fromEntries(Object.keys(hAll).sort((a, b) => a - b).map((h) => [h, stat(hAll[h])]))));
    const keep2 = H2.filter((x) => !bad.includes(hourET(x[0] * 1000))); console.log("FILT-HOUR-WALKFWD " + JSON.stringify({ badHoursFromFirstHalf: bad, secondHalfBefore: stat(H2), secondHalfAfter: stat(keep2) }));
    // 3) other coins disagree: lean of BTC / ETH / SOL at the same market and minute, taken from the same moment (no look-ahead)
    const maps = {}; for (const c of ["BTC", "ETH", "SOL"]) { if (!hist.coinOk(c)) continue; const m = new Map(); for (const s of usable(samplesWith(c))) m.set(s.close, s); maps[c] = m; }
    const lean = (c, cl, k) => { const s = maps[c] && maps[c].get(cl); if (!s) return null; const v = strat.volFromB(s.b, k), cx = v ? strat.ctxOf(s.b[k], s.tg, v, k) : null; return cx ? cx.d : null; };
    const opp = (x, thr) => { let o = 0, ag = 0, nref = 0; for (const c of Object.keys(maps)) { if (c === x[5]) continue; const dd = lean(c, x[0], x[3]); if (dd == null) continue; nref++; const l = dd >= 0 ? "yes" : "no"; if (Math.abs(dd) >= thr) { if (l === x[4]) ag++; else o++; } } return { o, ag, nref }; };
    for (const thr of [0.3, 1]) { const ann = T.map((x) => ({ x, ...opp(x, thr) })), known = ann.filter((a) => a.nref > 0), keep = known.filter((a) => a.o === 0).map((a) => a.x), drop = known.filter((a) => a.o > 0).map((a) => a.x);
      console.log("FILT-XC thr" + thr + " " + JSON.stringify({ withRefs: known.length, noOpposition: stat(keep), someOpposes: stat(drop), baselineSameBets: stat(known.map((a) => a.x)), keepFirst: stat(keep.filter((x) => x[0] < mid)), keepSecond: stat(keep.filter((x) => x[0] >= mid)), allSecond: stat(known.map((a) => a.x).filter((x) => x[0] >= mid)) })); }
  } catch (e) { console.log("FILT failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "filters-v2.done"); const t = setTimeout(async () => { // one-time, read-only: would dropping the low-win entry minutes help, and which followed bots stopped earning? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d || !d.all.length) return; const T = d.all, per = d.per, r2 = (x) => Math.round(x * 100) / 100, DAY = 86400, now = Date.now() / 1000;
    const stat = (a) => { const n = a.length, w = a.filter((x) => x[1] > 0).length, pnl = a.reduce((q, x) => q + x[1], 0); return n ? { n, win: r2(w / n * 100), pnl: r2(pnl), perStake: r2(pnl / (n * per)) } : { n: 0, pnl: 0, perStake: 0 }; };
    const mid = T.map((x) => x[0]).sort((a, b) => a - b)[Math.floor(T.length / 2)], half = (a, h) => a.filter((x) => (h === 1 ? x[0] < mid : x[0] >= mid));
    const byK = {}; for (const x of T) (byK[x[3]] ||= []).push(x); console.log("FILT2-MIN-HALVES " + JSON.stringify(Object.fromEntries(Object.entries(byK).sort((a, b) => a[0] - b[0]).map(([k, v]) => [k + "m", { first: stat(half(v, 1)), second: stat(half(v, 2)), last60d: stat(v.filter((x) => x[0] >= now - 60 * DAY)) }]))));
    const sets = { "drop 8m": [8], "drop 3m": [3], "drop 3m+8m": [3, 8], "keep only 1m,4m,5m,6m,10m": [3, 7, 8] };
    for (const [nm, drop] of Object.entries(sets)) { const keep = T.filter((x) => !drop.includes(x[3])); console.log("FILT2-DROP " + nm + " " + JSON.stringify({ all: stat(keep), first: stat(half(keep, 1)), second: stat(half(keep, 2)), last60d: stat(keep.filter((x) => x[0] >= now - 60 * DAY)), baselineLast60d: stat(T.filter((x) => x[0] >= now - 60 * DAY)) })); }
    const nameOf = (id) => { const m = saved.find((x) => x.id === id); return (botmod.PRESETS[id] && botmod.PRESETS[id].name) || (m && m.name) || id; };
    const byB = {}; for (const x of T) (byB[x[6]] ||= []).push(x);
    Object.entries(byB).sort((a, b) => stat(b[1]).pnl - stat(a[1]).pnl).forEach(([id, v], i) => console.log("FILT2-BOT-" + (i + 1) + " " + JSON.stringify({ bot: nameOf(id), all: stat(v), first: stat(half(v, 1)), second: stat(half(v, 2)), last30d: stat(v.filter((x) => x[0] >= now - 30 * DAY)), mins: Object.fromEntries(Object.entries(v.reduce((o, x) => ((o[x[3]] = (o[x[3]] || 0) + 1), o), {}))) })));
  } catch (e) { console.log("FILT2 failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "filters-v3.done"); const t = setTimeout(async () => { // one-time, read-only: the live stack with the BTC Candle Streak bot left out, replayed the same way. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const full = await dayTrades(), d = await dayTrades(/Candle Streak/i); if (!d || !d.all.length) return; const per = d.per, r2 = (x) => Math.round(x * 100) / 100, DAY = 86400, now = Date.now() / 1000;
    const stat = (a) => { const n = a.length, w = a.filter((x) => x[1] > 0).length, pnl = a.reduce((q, x) => q + x[1], 0); return n ? { n, win: r2(w / n * 100), pnl: r2(pnl), perStake: r2(pnl / (n * per)) } : { n: 0, pnl: 0, perStake: 0 }; };
    const mid = full.all.map((x) => x[0]).sort((a, b) => a - b)[Math.floor(full.all.length / 2)], rep = (T) => ({ all: stat(T), first: stat(T.filter((x) => x[0] < mid)), second: stat(T.filter((x) => x[0] >= mid)), last60d: stat(T.filter((x) => x[0] >= now - 60 * DAY)), last30d: stat(T.filter((x) => x[0] >= now - 30 * DAY)) });
    console.log("FILT3-WITH " + JSON.stringify(rep(full.all))); console.log("FILT3-WITHOUT " + JSON.stringify(rep(d.all)));
    const drop = d.all.filter((x) => x[3] !== 8), drop2 = d.all.filter((x) => x[3] !== 8 && x[3] !== 3); console.log("FILT3-WITHOUT-no8m " + JSON.stringify(rep(drop))); console.log("FILT3-WITHOUT-no3m8m " + JSON.stringify(rep(drop2)));
    let mx = 0, peak = 0, cum = 0; for (const x of d.all.slice().sort((a, b) => a[0] - b[0])) { cum += x[1]; peak = Math.max(peak, cum); mx = Math.max(mx, peak - cum); } let mx0 = 0, pk0 = 0, c0 = 0; for (const x of full.all.slice().sort((a, b) => a[0] - b[0])) { c0 += x[1]; pk0 = Math.max(pk0, c0); mx0 = Math.max(mx0, pk0 - c0); } console.log("FILT3-DRAWDOWN " + JSON.stringify({ withBot: r2(mx0), withoutBot: r2(mx) }));
  } catch (e) { console.log("FILT3 failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "walkfwd-v1.done"); const t = setTimeout(async () => { // one-time, read-only: do bots picked on the last 180 days (or 90) keep earning better than bots picked on all the history? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const ow = users.userList().find((u) => users.isOwner(u.uid)); if (!ow) return; const S = liveFor(ow.uid).state, per = Math.max(1, S.perBetCap || 5), DAY = 86400, now = Date.now() / 1000, t0 = Date.now(), r2 = (x) => Math.round(x * 100) / 100, LC = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].filter((c) => hist.coinOk(c));
    const cands = [], seen = new Set(), add = (cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner")) return; const key = JSON.stringify([coin, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides]); if (seen.has(key)) return; seen.add(key); cands.push({ cfg, coin }); };
    const kinds = Object.keys(KINDS).filter((k) => !["learner", "flip", "combo"].includes(k) && !(KINDS[k] && KINDS[k].admin) && DEF[k]), mins = [2, 3, 4, 5, 6, 8, 10, 12];
    for (const coin of LC) for (const k of kinds) { const d = DEF[k], vars = [{}]; if (d.lo !== undefined && d.hi !== undefined) vars.push({ lo: Math.min(d.lo + 10, 90) }, { hi: Math.max(d.hi - 10, 10) }, { lo: Math.min(d.lo + 10, 90), hi: Math.max(d.hi - 10, 10) }); for (const v of vars) for (const m of mins) add({ kinds: [k], minutes: [m], kp: { [k]: { ...d, ...v } }, sides: "both" }, coin); }
    const rows = []; for (const x of cands) { if (Date.now() - t0 > 12 * 60000) break; const tr = []; try { backtest(samplesWith(x.coin), { ...x.cfg, coin: x.coin, days: 400, now: Date.now(), amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0, onTrade: (cl, pnl) => tr.push([cl, pnl]) }); } catch { continue; } if (tr.length >= 40) rows.push({ x, tr }); await new Promise((r) => setImmediate(r)); }
    const win = (tr, a, b) => { let n = 0, p = 0; for (const q of tr) if (q[0] >= a && q[0] < b) { n++; p += q[1]; } return { n, p, roi: n ? p / (n * per) : 0 }; };
    console.log("WF-0 " + JSON.stringify({ candidates: cands.length, withBets: rows.length, per }));
    const methods = { "all history": (tr, T) => { const a = win(tr, 0, T); return a.n >= 100 && a.roi > 0 ? a.roi : null; }, "last 180d": (tr, T) => { const a = win(tr, T - 180 * DAY, T); return a.n >= 60 && a.roi > 0 ? a.roi : null; }, "last 90d": (tr, T) => { const a = win(tr, T - 90 * DAY, T); return a.n >= 30 && a.roi > 0 ? a.roi : null; }, "180d + last 30d green": (tr, T) => { const a = win(tr, T - 180 * DAY, T), b = win(tr, T - 30 * DAY, T); return a.n >= 60 && a.roi > 0 && b.n >= 8 && b.roi > 0 ? a.roi : null; }, "180d+90d+30d all green": (tr, T) => { const a = win(tr, T - 180 * DAY, T), b = win(tr, T - 90 * DAY, T), c = win(tr, T - 30 * DAY, T); return a.n >= 60 && a.roi > 0 && b.n >= 30 && b.roi > 0 && c.n >= 8 && c.roi > 0 ? a.roi : null; } };
    const tot = {}; for (const ago of [30, 60, 90, 120]) { const T = now - ago * DAY, line = {}; const base = rows.map((r) => ({ r, f: win(r.tr, T, now + 1) })).filter((q) => q.f.n >= 10), bp = base.reduce((a, q) => a + q.f.p, 0), bn = base.reduce((a, q) => a + q.f.n, 0); line["everything"] = { picks: base.length, forwardRoi: r2(bn ? bp / (bn * per) : 0), pctPositive: r2(base.filter((q) => q.f.p > 0).length / (base.length || 1) * 100) };
      for (const [nm, sc] of Object.entries(methods)) for (const K of [10, 25]) { const el = rows.map((r) => ({ r, s: sc(r.tr, T) })).filter((q) => q.s != null).sort((a, b) => b.s - a.s).slice(0, K), fw = el.map((q) => win(q.r.tr, T, now + 1)).filter((f) => f.n >= 10), pp = fw.reduce((a, f) => a + f.p, 0), pn = fw.reduce((a, f) => a + f.n, 0); line[nm + " top" + K] = { eligible: rows.filter((r) => sc(r.tr, T) != null).length, picks: fw.length, forwardRoi: r2(pn ? pp / (pn * per) : 0), forwardUsd: r2(pp), pctPositive: r2(fw.filter((f) => f.p > 0).length / (fw.length || 1) * 100) }; }
      console.log("WF-" + ago + "d-ago " + JSON.stringify(line)); }
  } catch (e) { console.log("WF failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "combohalves-v1.done"); const t = setTimeout(async () => { // one-time, read-only: which live combo bots are still earning in the recent months, in the back test and in real bets? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const r2 = (x) => Math.round(x * 100) / 100, DAY = 86400, now = Date.now() / 1000, byCache = {}, risk = cbRisk(), mc = risk.minCombo || 0;
    const agg = (a) => { const n = a.length, w = a.filter((x) => x.win).length, cost = a.reduce((q, x) => q + x.cost, 0), pnl = a.reduce((q, x) => q + x.pnl, 0); return n ? { n, win: r2(w / n * 100), roi: r2(pnl / cost * 100) } : { n: 0 }; };
    for (const b of cbLoad()) { if (b.mode !== "live" || !b.rule) continue; const R = b.rule, coins = (R.coins || []).filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)); if (coins.length < (R.n || 3)) continue; const ck = coins.join(","), by = byCache[ck] || (byCache[ck] = comboRuleBy(coins));
      const base = { n: R.n, kmin: R.kmin, kmax: R.kmax, minLeg: R.minLeg, minCombo: Math.max(R.minCombo || 0, mc), bet: 1, all: R.mode === "all", maxCombos: R.maxCombos || 5, markup: Math.max(R.markup || 0, CB_MARKUP_FLOOR) };
      const bt = comboRuleRun(base, by, true).map((x) => ({ win: x.win, cost: x.cost, pnl: x.win ? 100 - x.cost : -x.cost, c: x.close })).filter((x) => x.c >= now - 365 * DAY), A = (d) => agg(bt.filter((x) => x.c >= now - d * DAY));
      const real = (b.bets || []).filter((x) => x.mode === "live" && x.status === "done" && x.cost > 0 && Number.isFinite(x.pnl)).map((x) => ({ win: !!x.win, cost: x.cost, pnl: x.pnl, c: Math.round((x.closeAt > 1e12 ? x.closeAt / 1000 : x.closeAt) || 0) })).sort((a, b2) => a.c - b2.c), h = Math.floor(real.length / 2);
      console.log("COMBOHALVES " + JSON.stringify({ bot: b.name, legs: R.n, mins: R.kmin + "-" + R.kmax, bt365: A(365), bt180: A(180), bt90: A(90), bt30: A(30), real: agg(real), realFirstHalf: agg(real.slice(0, h)), realSecondHalf: agg(real.slice(h)) })); await new Promise((r) => setImmediate(r)); }
  } catch (e) { console.log("COMBOHALVES failed " + e.message); } }, 150000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "bestcombo-v2.done"); const t = setTimeout(async () => { // one-time, read-only: search combo rules on the older 200 days, then prove the best ones on the newest 100 days they never saw. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const t0 = Date.now(), r1 = (x) => Math.round(x * 10) / 10, DAY = 86400, now = Date.now() / 1000, cut = now - 100 * DAY, HC = 4, risk = cbRisk(), mcFloor = Math.max(70, risk.minCombo || 0);
    const sets = { all6: ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"], majors4: ["BTC", "ETH", "SOL", "XRP"], top3: ["BTC", "ETH", "SOL"] }, byOf = {}; for (const [k, v] of Object.entries(sets)) { const cs = v.filter((c) => hist.coinOk(c)); byOf[k] = { cs, by: comboRuleBy(cs) }; await new Promise((r) => setImmediate(r)); }
    const grid = []; for (const cs of Object.keys(sets)) for (const n of [2, 3, 4]) for (const minLeg of [70, 75, 80, 85, 90]) for (const minCombo of [mcFloor, 80, 85, 90]) for (const kmin of [3, 4, 5]) for (const kmax of [6, 8, 10, 12, 14]) for (const all of [false, true]) { if (minCombo < mcFloor || kmax <= kmin || minCombo < minLeg * 0 ) continue; grid.push({ cs, n, minLeg, minCombo, kmin, kmax, all }); }
    let seed = 7; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296; for (let i = grid.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [grid[i], grid[j]] = [grid[j], grid[i]]; }
    const stat = (b) => { const n = b.length; if (!n) return { n: 0, roi: null, win: null }; let cost = 0, pnl = 0, w = 0; for (const x of b) { cost += x.cost; pnl += x.win ? 100 - x.cost : -x.cost; if (x.win) w++; } return { n, win: r1(w / n * 100), roi: r1(pnl / cost * 100) }; };
    const out = []; let tested = 0; for (const g of grid) { if (Date.now() - t0 > 13 * 60000) break; const bets = comboRuleRun({ n: g.n, kmin: g.kmin, kmax: g.kmax, minLeg: g.minLeg, minCombo: g.minCombo, markup: CB_MARKUP_FLOOR, bet: 1, all: g.all, maxCombos: g.all ? 3 : 1 }, byOf[g.cs].by, true); tested++;
      const sel = stat(bets.filter((x) => x.close < cut)), hold = stat(bets.filter((x) => x.close >= cut)); if (sel.n >= 100 && hold.n >= 30) out.push({ g, sel, hold }); if (tested % 20 === 0) { await new Promise((r) => setImmediate(r)); if (process.memoryUsage().heapUsed > 1.2e9) break; } }
    const ok = out.filter((x) => x.sel.n >= 100 && x.hold.n >= 30), mean = (a) => a.length ? r1(a.reduce((q, x) => q + x, 0) / a.length) : null;
    console.log("BESTCOMBO-0 " + JSON.stringify({ grid: grid.length, tested, withEnoughBets: ok.length, secs: Math.round((Date.now() - t0) / 1000), cutDaysAgo: 100, haircutPts: HC, minComboFloor: mcFloor }));
    console.log("BESTCOMBO-BASE " + JSON.stringify({ avgSelRoi: mean(ok.map((x) => x.sel.roi)), avgHoldRoi: mean(ok.map((x) => x.hold.roi)), pctHoldPositive: ok.length ? r1(ok.filter((x) => x.hold.roi > 0).length / ok.length * 100) : null, pctHoldBeatsHaircut: ok.length ? r1(ok.filter((x) => x.hold.roi > HC).length / ok.length * 100) : null }));
    const topSel = ok.slice().sort((a, b) => b.sel.roi - a.sel.roi).slice(0, 20); console.log("BESTCOMBO-TOPSEL " + JSON.stringify({ avgSelRoi: mean(topSel.map((x) => x.sel.roi)), avgHoldRoi: mean(topSel.map((x) => x.hold.roi)), pctHoldPositive: r1(topSel.filter((x) => x.hold.roi > 0).length / (topSel.length || 1) * 100) }));
    const full = (b) => ({ d30: stat(b.filter((x) => x.close >= now - 30 * DAY)), d60: stat(b.filter((x) => x.close >= now - 60 * DAY)), d90: stat(b.filter((x) => x.close >= now - 90 * DAY)), d180: stat(b.filter((x) => x.close >= now - 180 * DAY)), all: stat(b) });
    const rob = ok.filter((x) => x.sel.roi > HC && x.hold.roi > HC).sort((a, b) => Math.min(b.sel.roi, b.hold.roi) - Math.min(a.sel.roi, a.hold.roi)).slice(0, 8);
    rob.forEach((x, i) => { const bets = comboRuleRun({ n: x.g.n, kmin: x.g.kmin, kmax: x.g.kmax, minLeg: x.g.minLeg, minCombo: x.g.minCombo, markup: CB_MARKUP_FLOOR, bet: 1, all: x.g.all, maxCombos: x.g.all ? 3 : 1 }, byOf[x.g.cs].by, true), f = full(bets); console.log("BESTCOMBO-PICK-" + (i + 1) + " " + JSON.stringify({ params: { ...x.g, markup: CB_MARKUP_FLOOR, maxCombos: x.g.all ? 3 : 1, coins: sets[x.g.cs] }, selection: x.sel, holdout: x.hold, ...f, expectedRealAll: f.all.roi == null ? null : r1(f.all.roi - HC), expectedRealHold: r1(x.hold.roi - HC) })); });
    const near = ok.filter((x) => !(x.sel.roi > HC && x.hold.roi > HC)).sort((a, b) => Math.min(b.sel.roi, b.hold.roi) - Math.min(a.sel.roi, a.hold.roi)).slice(0, 3); near.forEach((x, i) => console.log("BESTCOMBO-NEAR-" + (i + 1) + " " + JSON.stringify({ params: x.g, selection: x.sel, holdout: x.hold })));
    const byN = {}; for (const x of ok) { const k = "n" + x.g.n; (byN[k] ||= []).push(x); } console.log("BESTCOMBO-BYLEGS " + JSON.stringify(Object.fromEntries(Object.entries(byN).map(([k, a]) => [k, { configs: a.length, avgSel: mean(a.map((x) => x.sel.roi)), avgHold: mean(a.map((x) => x.hold.roi)) }]))));
  } catch (e) { console.log("BESTCOMBO failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "btcompare-v1.done"); const t = setTimeout(async () => { // one-time, read-only: why is the combo back test far more optimistic than the real combo bets? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const r2 = (x) => Math.round(x * 100) / 100, byCache = {}, win15 = (ms) => Math.round((ms > 1e12 ? ms / 1000 : ms) / 900) * 900;
    const agg = (arr, bet) => { const n = arr.length, w = arr.filter((x) => x.win).length, cost = arr.reduce((a, x) => a + x.cost, 0), pnl = arr.reduce((a, x) => a + x.pnl, 0); return n ? { n, win: r2(w / n * 100), avgP: r2(arr.reduce((a, x) => a + x.p, 0) / n), avgCostC: r2(cost / n), roi: r2(pnl / cost * 100) } : { n: 0 }; };
    const tot = { real: [], btReal: [], bt0: [], bt6: [] };
    for (const b of cbLoad()) { if (b.mode !== "live" || !b.rule) continue; const R = b.rule, coins = (R.coins || []).filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)); if (coins.length < (R.n || 3)) continue; const ck = coins.join(","), by = byCache[ck] || (byCache[ck] = comboRuleBy(coins));
      const real = (b.bets || []).filter((x) => x.mode === "live" && x.status === "done" && x.cost > 0 && Number.isFinite(x.pnl) && x.p > 0).map((x) => ({ win: !!x.win, p: x.p, cost: x.cost / Math.max(1, x.contracts || 1) * 100, pnl: x.pnl / Math.max(1, x.contracts || 1) * 100, w: win15(x.closeAt) })); if (!real.length) continue;
      const lo = Math.min(...real.map((x) => x.w)), base = { n: R.n, kmin: R.kmin, kmax: R.kmax, minLeg: R.minLeg, minCombo: R.minCombo || 0, bet: 1, all: R.mode === "all", maxCombos: R.maxCombos || 5 };
      const mk = (m) => comboRuleRun({ ...base, markup: m }, by, true).filter((x) => x.close >= lo).map((x) => ({ win: x.win, p: x.p, cost: x.cost, pnl: x.win ? 100 - x.cost : -x.cost, w: x.close }));
      const bt0 = mk(0), bt6 = mk(6), rw = new Set(real.map((x) => x.w)), btWin = new Set(bt0.map((x) => x.w)), both = real.filter((x) => btWin.has(x.w)), btBoth = bt0.filter((x) => rw.has(x.w));
      real.forEach((x) => tot.real.push(x)); bt0.forEach((x) => tot.bt0.push(x)); bt6.forEach((x) => tot.bt6.push(x)); btBoth.forEach((x) => tot.btReal.push(x));
      console.log("BTCMP-BOT " + JSON.stringify({ bot: b.name, real: agg(real), bt_markup0: agg(bt0), bt_markup6: agg(bt6), sameWindows: { real: agg(both), bt0: agg(btBoth) }, onlyReal: real.filter((x) => !btWin.has(x.w)).length, onlyBt: bt0.filter((x) => !rw.has(x.w)).length })); await new Promise((r) => setImmediate(r)); }
    console.log("BTCMP-ALL " + JSON.stringify({ real: agg(tot.real), bt_markup0: agg(tot.bt0), bt_markup6: agg(tot.bt6), btOnRealWindows: agg(tot.btReal) }));
    // is the saved history itself calibrated? favourite legs by price bucket and minutes left: how often they really won
    const cal = {}; for (const c of ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"]) for (const sm of samplesWith(c) || []) for (const k of [2, 4, 6, 10]) { const y = sm.p && sm.p[k]; if (y == null || y === hist.MISSING || y <= 0 || y >= 100) continue; const fav = y >= 50, px = fav ? y : 100 - y; if (px < 70 || px > 99) continue; const bk = k + "m " + (px < 80 ? "70-79" : px < 85 ? "80-84" : px < 90 ? "85-89" : px < 95 ? "90-94" : "95-99"); const a = (cal[bk] ||= { n: 0, w: 0, px: 0 }); a.n++; a.px += px; if (fav ? sm.won : !sm.won) a.w++; }
    Object.keys(cal).sort().forEach((k) => console.log("BTCMP-CAL " + k + " " + JSON.stringify({ n: cal[k].n, avgPx: r2(cal[k].px / cal[k].n), win: r2(cal[k].w / cal[k].n * 100) })));
  } catch (e) { console.log("BTCMP failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "btcompare-v2.done"); const t = setTimeout(async () => { // one-time, read-only: why is the combo back test far more optimistic than the real combo bets? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const r2 = (x) => Math.round(x * 100) / 100, byCache = {}, win15 = (ms) => Math.round((ms > 1e12 ? ms / 1000 : ms) / 900) * 900;
    const agg = (arr, bet) => { const n = arr.length, w = arr.filter((x) => x.win).length, cost = arr.reduce((a, x) => a + x.cost, 0), pnl = arr.reduce((a, x) => a + x.pnl, 0); return n ? { n, win: r2(w / n * 100), avgP: r2(arr.reduce((a, x) => a + x.p, 0) / n), avgCostC: r2(cost / n), roi: r2(pnl / cost * 100) } : { n: 0 }; };
    const tot = { real: [], btReal: [], bt0: [], bt6: [] };
    for (const b of cbLoad()) { if (b.mode !== "live" || !b.rule) continue; const R = b.rule, coins = (R.coins || []).filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)); if (coins.length < (R.n || 3)) continue; const ck = coins.join(","), by = byCache[ck] || (byCache[ck] = comboRuleBy(coins));
      const real = (b.bets || []).filter((x) => x.mode === "live" && x.status === "done" && x.cost > 0 && Number.isFinite(x.pnl) && x.p > 0).map((x) => ({ win: !!x.win, p: x.p, cost: x.cost / Math.max(1, x.contracts || 1) * 100, pnl: x.pnl / Math.max(1, x.contracts || 1) * 100, w: win15(x.closeAt) })); if (!real.length) continue;
      const lo = Math.min(...real.map((x) => x.w)), base = { n: R.n, kmin: R.kmin, kmax: R.kmax, minLeg: R.minLeg, minCombo: Math.max(R.minCombo || 0, Number(cbRisk().minCombo) || 0), bet: 1, all: R.mode === "all", maxCombos: R.maxCombos || 5 };
      const mk = (m) => comboRuleRun({ ...base, markup: m }, by, true).filter((x) => x.close >= lo).map((x) => ({ win: x.win, p: x.p, cost: x.cost, pnl: x.win ? 100 - x.cost : -x.cost, w: x.close }));
      const bt0 = mk(CB_MARKUP_FLOOR), bt6 = mk(6), rw = new Set(real.map((x) => x.w)), btWin = new Set(bt0.map((x) => x.w)), both = real.filter((x) => btWin.has(x.w)), btBoth = bt0.filter((x) => rw.has(x.w));
      real.forEach((x) => tot.real.push(x)); bt0.forEach((x) => tot.bt0.push(x)); bt6.forEach((x) => tot.bt6.push(x)); btBoth.forEach((x) => tot.btReal.push(x));
      console.log("BTCMP2-BOT " + JSON.stringify({ bot: b.name, real: agg(real), bt_markup0: agg(bt0), bt_markup6: agg(bt6), sameWindows: { real: agg(both), bt0: agg(btBoth) }, onlyReal: real.filter((x) => !btWin.has(x.w)).length, onlyBt: bt0.filter((x) => !rw.has(x.w)).length })); await new Promise((r) => setImmediate(r)); }
    console.log("BTCMP2-ALL " + JSON.stringify({ real: agg(tot.real), bt_markup0: agg(tot.bt0), bt_markup6: agg(tot.bt6), btOnRealWindows: agg(tot.btReal) }));
  } catch (e) { console.log("BTCMP2 failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "comboaudit-v1.done"); const t = setTimeout(async () => { // one-time, read-only: how have the live combo bots really done, by price paid and chance? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const r2 = (x) => Math.round(x * 100) / 100, rows = [], all = [];
    const agg = (arr) => { const n = arr.length, w = arr.filter((x) => x.win).length, cost = arr.reduce((a, x) => a + x.cost, 0), pnl = arr.reduce((a, x) => a + x.pnl, 0); return n ? { n, win: r2(w / n * 100), pnl: r2(pnl), roi: cost ? r2(pnl / cost * 100) : 0, avgCostC: r2(cost / n * 100), avgP: r2(arr.reduce((a, x) => a + x.p, 0) / n), avgMarkup: r2(arr.reduce((a, x) => a + x.mk, 0) / n) } : { n: 0 }; };
    for (const b of cbLoad()) { if (b.mode !== "live" || !b.rule) continue; const d = (b.bets || []).filter((x) => x.mode === "live" && x.status === "done" && x.cost > 0 && Number.isFinite(x.pnl) && x.p > 0).map((x) => ({ win: !!x.win, cost: x.cost / Math.max(1, x.contracts || 1), pnl: x.pnl / Math.max(1, x.contracts || 1), p: x.p, mk: x.askCents && x.p ? (x.askCents / x.p - 1) * 100 : 0, legs: (x.legs || []).length, ml: x.closeAt && x.t ? (x.closeAt - x.t) / 60000 : null, hr: new Date(x.t - 5 * 3600000).getUTCHours() })); d.forEach((x) => all.push(x));
      rows.push({ bot: b.name, rule: b.rule.n + "L/" + b.rule.kmax + "-" + b.rule.kmin + "m/" + b.rule.minLeg + "%", minCombo: b.rule.minCombo, maxExtra: b.maxExtra, bet: b.rule.bet, why: b.why || {}, ...agg(d) }); }
    const rk = cbRisk(); console.log("COMBOAUDIT-0 " + JSON.stringify({ risk: rk, liveBots: rows.length, bets: all.length, all: agg(all) }));
    rows.sort((a, b) => (a.pnl || 0) - (b.pnl || 0)).forEach((r, i) => console.log("COMBOAUDIT-BOT" + (i + 1) + " " + JSON.stringify(r)));
    const bucket = (name, fn, labels) => labels.forEach((lb) => console.log("COMBOAUDIT-" + name + " " + lb + " " + JSON.stringify(agg(all.filter((x) => fn(x) === lb)))));
    bucket("MARKUP", (x) => (x.mk < 0 ? "<0%" : x.mk < 2 ? "0-2%" : x.mk < 4 ? "2-4%" : x.mk < 6 ? "4-6%" : x.mk < 10 ? "6-10%" : "10%+"), ["<0%", "0-2%", "2-4%", "4-6%", "6-10%", "10%+"]);
    bucket("CHANCE", (x) => (x.p < 60 ? "<60" : x.p < 70 ? "60-70" : x.p < 80 ? "70-80" : x.p < 90 ? "80-90" : "90+"), ["<60", "60-70", "70-80", "80-90", "90+"]);
    bucket("LEGS", (x) => String(x.legs), ["2", "3", "4", "5"]);
    bucket("MINSLEFT", (x) => (x.ml == null ? "?" : x.ml < 3 ? "<3" : x.ml < 5 ? "3-5" : x.ml < 8 ? "5-8" : "8+"), ["<3", "3-5", "5-8", "8+", "?"]);
    bucket("HOUR", (x) => (x.hr < 6 ? "0-5" : x.hr < 12 ? "6-11" : x.hr < 18 ? "12-17" : "18-23"), ["0-5", "6-11", "12-17", "18-23"]);
  } catch (e) { console.log("COMBOAUDIT failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "pricetoggles-v1.done"); const t = setTimeout(async () => { // one-time, read-only: do "skip bets priced above X" and "skip price ranges that are losing money" help on the live stack? Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (!d) return; const rep = dayrule.priceTests(d.all, bucketOf, BUCKETS);
    console.log("PRICETOG-0 " + JSON.stringify({ trades: d.all.length, per: d.per })); console.log("PRICETOG-1 buckets " + JSON.stringify(rep.buckets)); rep.maxPx.forEach((r, i) => console.log("PRICETOG-" + (i + 2) + " " + JSON.stringify(r))); console.log("PRICETOG-9 needEdge " + JSON.stringify(rep.needEdge));
  } catch (e) { console.log("PRICETOG failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "thresholds-v1.done"); const t = setTimeout(async () => { // one-time, read-only: how big a lead should the day have before betting more? Stack and combos. Places no orders.
  try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); const d = await dayTrades(); if (d) { const rows = dayrule.sizing2(d.all, d.per); console.log("THRESH-STACK-0 " + JSON.stringify({ trades: d.all.length, per: d.per })); rows.forEach((r, i) => console.log("THRESH-STACK-" + (i + 1) + " " + JSON.stringify(r))); }
    const lo = Date.now() / 1000 - 365 * 86400, all = [], byCache = {};
    for (const b of cbLoad()) { if (b.mode !== "live" || !b.rule) continue; const R = b.rule, coins = (R.coins || []).filter((c) => ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"].includes(c)); if (coins.length < (R.n || 3)) continue; const ck = coins.join(","), by = byCache[ck] || (byCache[ck] = comboRuleBy(coins));
      const bets = comboRuleRun({ n: R.n, kmin: R.kmin, kmax: R.kmax, minLeg: R.minLeg, minCombo: R.minCombo || 0, markup: Number(b.maxExtra) || 3, bet: 1, all: R.mode === "all", maxCombos: R.maxCombos || 5 }, by, true).filter((x) => x.close >= lo);
      for (const x of bets) all.push([x.close, x.usd]); await new Promise((r) => setImmediate(r)); }
    const rows = dayrule.sizing2(all, 1); console.log("THRESH-COMBO-0 " + JSON.stringify({ bets: all.length })); rows.forEach((r, i) => console.log("THRESH-COMBO-" + (i + 1) + " " + JSON.stringify(r)));
  } catch (e) { console.log("THRESH failed " + e.message); } }, 120000); if (t.unref) t.unref(); }
{ const flag = path.join(process.env.DATA_DIR || "./data", "weekly-monthly-demo-v1.done"); const t = setTimeout(async () => { try { if (fs.existsSync(flag)) return; fs.writeFileSync(flag, "1"); for (const u of users.userList()) if (users.isOwner(u.uid)) { await tgWeekly(u.uid); await tgMonthly(u.uid); } console.log("WEEKLY-MONTHLY-DEMO sent"); } catch (e) { console.log("WEEKLY-MONTHLY-DEMO failed " + e.message); } }, 70000); if (t.unref) t.unref(); } // one-time: send the owner an example of the new weekly and monthly messages
const tgDailyTimer = () => { const D = 86400000, n = Date.now(), nxt = Math.ceil((n - 5 * 3600000) / D) * D + 5 * 3600000 + 90000; const tm = setTimeout(async () => { try { await tgDaily(); const et = new Date(Date.now() - 5 * 3600000); if (et.getUTCDay() === 1) await tgWeekly(); if (et.getUTCDate() === 1) await tgMonthly(); } catch {} tgDailyTimer(); }, nxt - n); if (tm.unref) tm.unref(); };
app.get("/api/me/mail", users.requireUser, (req, res) => { dm.seedOnce(req.uid, lastUpdateText()); const a = dm.unreadDirect(req.uid), b = feed.unread(req.uid) + dm.unreadQuiet(req.uid); res.json({ inbox: a, app: b, unread: a }); });
let liveCtCache = { t: 0, n: 0 };
app.get("/api/stats/live", users.requireUser, (_req, res) => { // how many accounts have Kalshi connected for live trading (the real count)
  if (Date.now() - liveCtCache.t > 60000) liveCtCache = { t: Date.now(), n: users.userList().filter((u) => u.hasKey && !u.banned).length };
  res.json({ n: liveCtCache.n });
});
app.get("/api/me/feed", users.requireUser, (req, res) => { dm.seedOnce(req.uid, lastUpdateText()); // the App tab holds the app's own notices: trades and results, plus every update note
  const upd = dm.listQuiet(req.uid, 100).map((m) => ({ id: "u" + m.id, t: m.t, kind: "update", text: m.text, read: !!m.read }));
  res.json({ unread: feed.unread(req.uid) + dm.unreadQuiet(req.uid), msgs: [...feed.list(req.uid, 100), ...upd].sort((x, y) => y.t - x.t).slice(0, 150) }); });
app.post("/api/me/feed/read", users.requireUser, (req, res) => res.json({ ok: true, marked: feed.markRead(req.uid) + dm.markReadQuiet(req.uid) }));
// Daily Summary: today / last 7 days / last 30 days (US Eastern days, the same as the P/L tiles) for the signed-in user's bots, paper and live.
function wxSummarySets(uid) { if (!uid || !users.hasKalshiKey(uid)) return []; let w = null, r = null; try { w = wxFor(uid).state; } catch {} try { r = rainFor(uid).state; } catch {} return weatherSets(w, r); }
async function summaryData(req) { // paper (pretend money) and live (real money) are always kept apart; every market's bots are included: crypto, commodities and weather (weather bets are all real money)
  const D = 86400000, now = Date.now(), start = Math.floor((now - 5 * 3600000) / D) * D + 5 * 3600000, tz = 300, uid = req.uid, qy = req.query || {}, win = summaryWindow(qy.from, qy.to, now);
  const run = (from, to, show, mode) => reportFor(Object.create(req, { query: { value: { from, to, tz, show, mode } } }));
  const defs = [{ label: "Today", from: start, to: now + 1000 }, { label: "Last 7 days", from: start - 6 * D, to: now + 1000 }, { label: "Last 30 days", from: start - 29 * D, to: now + 1000 }]; if (win) defs.push({ label: win.label, from: win.from, to: win.to, range: true }); for (const [lab, days] of [["Last 3 months", 90], ["Last 6 months", 180], ["Last year", 365]]) defs.push({ label: lab, from: start - (days - 1) * D, to: now + 1000, long: true }); defs.push({ label: "All time", from: 0, to: now + 1000, all: true, long: true });
  const rs = await Promise.all(defs.flatMap((d) => [run(d.from, d.to, "paper", "crypto"), run(d.from, d.to, "live", "crypto"), run(d.from, d.to, "paper", "comm"), run(d.from, d.to, "live", "comm")])); // per window: crypto paper, crypto live, commodities paper, commodities live
  const cbSets = () => { const t = []; try { for (const b of cbLoad()) { if (!cbMine(b, uid)) continue; for (const x of b.bets || []) if (x.mode === "live" && x.status === "done" && Number.isFinite(x.pnl)) t.push({ t: (() => { const v = Number(x.closeAt) || Number(x.t) || 0; return v && v < 1e12 ? v * 1000 : v; })(), ticker: "Combo " + ((x.legs || []).length || "") + " legs", side: "combo", contracts: x.contracts, entry: null, cost: Number(x.cost) || 0, pnl: x.pnl, ret: x.cost ? x.pnl / x.cost : 0, result: x.pnl > 0 ? "won" : "lost", id: "cb:" + b.id, label: "Combo bots (live)", coin: "COMBO" }); } } catch {} return t.length ? [{ id: "cb", label: "Combo bots", t }] : []; };
  const wx = [...wxSummarySets(uid), ...cbSets()], wxIn = (from, to) => wx.map((w) => { const t = w.t.filter((x) => x.t >= from && x.t <= to), wins = t.filter((x) => x.pnl > 0), pnl = t.reduce((a, x) => a + x.pnl, 0), cost = t.reduce((a, x) => a + x.cost, 0); return { id: w.id, label: w.label + " (live)", trades: t.length, wins: wins.length, losses: t.length - wins.length, winRate: t.length ? wins.length / t.length : null, avgWin: wins.length ? wins.reduce((a, x) => a + x.pnl, 0) / wins.length : null, pnl, wagered: cost, t }; });
  const tag = (list, m, mk) => list.filter((b) => b.trades).map((b) => ({ ...b, label: (mk ? mk + ": " : "") + (b.label || b.id) + " (" + m + ")" }));
  const periods = defs.map((d, i) => { const [cp, cl, mp, ml] = rs.slice(i * 4, i * 4 + 4), w = wxIn(d.from, d.to), wt = sumTotals(w.filter((x) => x.id !== "cb")), cbt = sumTotals(w.filter((x) => x.id === "cb"));
    return { label: d.label, range: !!d.range, all: !!d.all, long: !!d.long, paper: sumTotals([cp.totals, mp.totals]), live: sumTotals([cl.totals, ml.totals, wt, cbt]), markets: [["Crypto", cp.totals, sumTotals([cl.totals, cbt])], ["Commodities", mp.totals, ml.totals], ["Weather", null, wt]], bots: [...tag(cp.bots, "paper"), ...tag(cl.bots, "live"), ...tag(mp.bots, "paper", "Commodities"), ...tag(ml.bots, "live", "Commodities"), ...w.filter((b) => b.trades)] }; });
  const di = win ? 3 : 2, by = {}, add = (date, k, trades, pnl) => { const d = by[date] || (by[date] = { date, paper: { trades: 0, pnl: 0 }, live: { trades: 0, pnl: 0 } }); d[k].trades += trades; d[k].pnl += pnl; };
  [[rs[di * 4], "paper"], [rs[di * 4 + 1], "live"], [rs[di * 4 + 2], "paper"], [rs[di * 4 + 3], "live"]].forEach(([m, k]) => { for (const x of m.daily) add(x.date, k, x.trades, x.pnl); });
  const dayOf = (t) => new Date(t - tz * 60000).toISOString().slice(0, 10); for (const w of wx) for (const x of w.t) if (x.t >= defs[di].from && x.t <= defs[di].to) add(dayOf(x.t), "live", 1, x.pnl);
  const lab = (x, k, pre) => ({ ...x, label: (pre ? pre + ": " : "") + (x.label || x.id) + " (" + k + ")" });
  const tradesOf = (i) => { const [cp, cl, mp, ml] = rs.slice(i * 4, i * 4 + 4); return [...cp.trades.map((x) => lab(x, "paper")), ...cl.trades.map((x) => lab(x, "live")), ...mp.trades.map((x) => lab(x, "paper", "Commodities")), ...ml.trades.map((x) => lab(x, "live", "Commodities")), ...wx.flatMap((w) => w.t.filter((x) => x.t >= defs[i].from && x.t <= defs[i].to))].sort((x, y) => x.t - y.t); };
  const today = tradesOf(0), listAll = win ? tradesOf(3) : today, CAP = 2500, listed = listAll.length > CAP ? listAll.slice(-CAP) : listAll; // a very long window lists its newest trades
  return { date: new Date(now - 5 * 3600000).toISOString().slice(0, 10), tz, periods, today, listed, listTotal: listAll.length, range: win ? win.label : null, daily: Object.values(by).sort((a, b) => b.date.localeCompare(a.date)) };
}
app.get("/api/me/summary", users.requireUser, wrap(async (req, res) => { const s = await summaryData(req); res.json({ date: s.date, range: s.range, periods: s.periods.map((p) => ({ label: p.label, range: p.range, paper: p.paper, live: p.live, markets: p.markets.map(([n, a, b]) => ({ name: n, paper: a, live: b })) })), trades: s.today.length }); }));
app.get("/api/me/summary.pdf", users.requireUser, wrap(async (req, res) => {
  const s = await summaryData(req), me = users.me(req.uid) || {};
  const kind = req.query.kind === "live" || req.query.kind === "paper" ? req.query.kind : null;
  res.setHeader("Content-Type", "application/pdf"); res.setHeader("Content-Disposition", `attachment; filename="kashcow-${kind ? kind + "-" : ""}summary-${s.date}.pdf"`);
  buildPdf(res, { name: me.nick || me.email || "KashCow", date: s.date, periods: s.periods, today: s.listed, daily: s.daily, tz: s.tz, range: s.range, listTotal: s.listTotal, kind });
}));
app.get("/api/me/inbox", users.requireUser, (req, res) => (dm.seedOnce(req.uid, lastUpdateText()), res.json({ unread: dm.unreadDirect(req.uid), msgs: dm.listDirect(req.uid, 30) })));
app.post("/api/me/inbox/read", users.requireUser, (req, res) => res.json({ ok: true, marked: dm.markReadDirect(req.uid) }));
app.post("/api/admin/nick", users.requireOwner, (req, res) => { const b = req.body || {}; if (!users.setNick(String(b.uid || ""), b.nick)) return res.status(404).json({ error: "No such user." }); res.json({ ok: true }); });
app.get("/api/me/balance", users.requireUser, wrap(async (req, res) => { // live balance + settled P&L for the menu; $0 until a Kalshi key is connected
  const since = (users.chatProfile(req.uid) || {}).since || null; // account start, used for the one-time Support tip
  if (!users.hasKalshiKey(req.uid)) return res.json({ since, connected: false, botId: null, balance: 0, owner: users.isOwner(req.uid), live: false, paper: paperRunning(req.uid) });
  const cmS = liveSide(req) === "comm", c = liveOf(req), v = await c.view();
  let p = null; try { p = await c.pnl(); } catch (e) { p = null; }
  if (!cmS) try { // the menu's profit adds this person's settled live combo bets to their live stack bets
    const rows = []; for (const b of cbLoad()) if (b.uid === req.uid && b.mode === "live") for (const x of b.bets || []) if (x.status === "done" && Number.isFinite(Number(x.pnl)) && x.closeAt) rows.push({ last_updated_ts: new Date(x.closeAt).toISOString(), realized_pnl_dollars: x.pnl, fees_paid_dollars: 0 });
    if (rows.length) { const cp = sumPnl(rows, Date.now()); p = p || { day: 0, cweek: 0, week: 0, month: 0, year: 0, all: 0, n: 0, wins: 0, losses: 0 }; p = { ...p }; for (const k of Object.keys(cp)) p[k] = Math.round(((Number(p[k]) || 0) + cp[k]) * 100) / 100; }
  } catch (e) { /* keep the stack-bot figure */ }
  if (!cmS) try { // admin only: settled weather bets count in the menu's profit too
    { const w = wxFor(req.uid), rb = rainFor(req.uid), rows = [...(w ? w.settledRows() : []), ...(rb ? rb.settledRows() : [])]; if (rows.length) { const wp = sumPnl(rows, Date.now()); p = p || { day: 0, cweek: 0, week: 0, month: 0, year: 0, all: 0, n: 0, wins: 0, losses: 0 }; p = { ...p }; for (const k of Object.keys(wp)) p[k] = Math.round(((Number(p[k]) || 0) + wp[k]) * 100) / 100; } }
  } catch (e) { /* keep the figure without weather */ }
  res.json({ since, connected: true, owner: users.isOwner(req.uid), live: !!v.armed, inTrade: !!v.armed && Number(v.openCost) > 0 && !v.settling, settling: !!v.armed && !!v.settling, paper: paperRunning(req.uid), botId: v.botId || null, botIds: v.botIds || [], armed: !!v.armed, balance: v.balance, stale: !!v.stale, error: v.error || null, pnl: p, fills: (v.orders || []).filter((o) => o.filled > 0).slice(0, 10).map((o) => ({ t: o.t, ticker: o.ticker, side: o.side, filled: o.filled, bot: o.bot })) });
}));
app.post("/api/live/config", users.requireUser, wrap((req, res) => { const b = req.body || {}; for (const id of [...(Array.isArray(b.botIds) ? b.botIds : []), ...(b.botId ? [b.botId] : [])]) if (id && !followable(req.uid, id)) throw new Error("Pick only bots from the list."); const cmS = liveSide(req) === "comm"; for (const id of [...(Array.isArray(b.botIds) ? b.botIds : []), ...(b.botId ? [b.botId] : [])]) if (id && COMM_SIDE.has(assetFor(id)) !== cmS) throw new Error(cmS ? "Only commodity bots can be followed here." : "Commodity bots are followed on the Commodities live page."); if (!users.isOwner(req.uid)) { delete b.flipGuard; delete b.ddPause; delete b.skip98; delete b.half91; } liveOf(req).config(b); res.json({ ok: true }); }));
app.post("/api/live/arm", users.requireUser, wrap(async (req, res) => {
  const c = liveOf(req);
  if (req.body && req.body.armed === false) { c.disarm("switched off by you"); return res.json({ ok: true }); }
  await c.arm(req.body && req.body.confirm);
  for (const id of c.state.botIds) { const b = bots[id]; if (b && !b.state.enabled) { b.setEnabled(true); botmod.saveState(b.state, id); } } // each followed preset must be running to signal buys
  res.json({ ok: true });
}));
app.post("/api/live/endafter", users.requireUser, wrap(async (req, res) => res.json({ ok: true, ...(await liveOf(req).endAfter(!!(req.body && req.body.on))) })));
app.post("/api/live/kill", users.requireUser, wrap(async (req, res) => res.json({ ok: true, ...(await liveOf(req).kill()) })));
// ---- subscription: Apple In-App Purchase, $4.99/month. The app sends the signed transaction; Apple also notifies us of renewals/refunds. ----
app.post("/api/sub/apple", users.requireUser, wrap((req, res) => {
  let sub; try { sub = apple.subscriptionFromTransaction(req.body && req.body.signedTransaction); } catch (e) { throw new Error("Could not verify that purchase: " + String(e.message || e).slice(0, 80)); }
  if (!sub.appToken || sub.appToken !== String(users.appToken(req.uid)).toLowerCase()) throw new Error("That purchase belongs to a different account.");
  users.setSub(req.uid, sub);
  res.json({ ok: true, ...users.subInfo(req.uid) });
}));
// ---- subscription via Stripe (for testing before the App Store): pays out to the bank account on your Stripe account ----
const originOf = (req) => process.env.PUBLIC_URL || `${req.get("x-forwarded-proto") || req.protocol}://${req.get("host")}`;
app.post("/api/sub/checkout", users.requireUser, wrap(async (req, res) => { if (!stripe.enabled()) throw new Error("Payments are not set up yet."); res.json({ url: await stripe.checkoutUrl({ uid: req.uid, email: users.emailOf(req.uid), origin: originOf(req) }) }); }));
app.post("/api/sub/portal", users.requireUser, wrap(async (req, res) => { const c = users.stripeCustomer(req.uid); if (!stripe.enabled() || !c) throw new Error("No Stripe subscription found."); res.json({ url: await stripe.portalUrl({ customerId: c, origin: originOf(req) }) }); }));
app.post("/api/stripe/webhook", express.raw({ type: "*/*", limit: "1mb" }), (req, res) => {
  let ev; try { ev = stripe.verifyWebhook(req.body.toString("utf8"), req.get("stripe-signature")); } catch (e) { return res.status(400).json({ error: "invalid" }); }
  if (/^customer\.subscription\.(created|updated|deleted)$/.test(ev.type)) {
    const r = stripe.subFromStripe(ev.data.object);
    if (r) { if (ev.type.endsWith("deleted")) r.sub.revoked = true; users.setSub(r.uid, r.sub); for (const c of [lives.get(r.uid), lives.get(r.uid + "~comm")]) if (c && !users.isSubscribed(r.uid)) c.disarm("your subscription is not active"); }
  }
  res.json({ received: true });
});
app.post("/api/apple/notify", (req, res) => { // App Store Server Notifications V2 (set this URL in App Store Connect)
  try {
    const n = apple.subscriptionFromNotification(req.body && req.body.signedPayload), uid = n.sub && users.userByAppToken(n.sub.appToken);
    if (uid) { users.setSub(uid, { ...n.sub, revoked: n.sub.revoked || ["REFUND", "REVOKE"].includes(n.type) }); for (const c of [lives.get(uid), lives.get(uid + "~comm")]) if (c && !users.isSubscribed(uid)) c.disarm("your subscription is not active"); }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: "invalid" }); }
});
// ---- accounts ----
app.post("/api/auth/signup", (req, res) => { const n0 = users.userList().length, r = users.signup(req.body && req.body.email, req.body && req.body.password, req.ip); if (r.ok) newAcct(n0, ""); res.status(r.ok ? 200 : 400).json(r); });
import { verifyIdentityToken } from "./appleauth.js";
app.post("/api/auth/apple", wrap(async (req, res) => {
  const b = req.body || {}, v = await verifyIdentityToken(b.identityToken, { nonce: b.nonce });
  if (!v.ok) return res.status(401).json(v);
  const n0 = users.userList().length, r = users.appleSignIn(v, req.ip); if (r.ok) newAcct(n0, " (Apple)"); res.status(r.ok ? 200 : 400).json(r);
}));
app.post("/api/auth/login", (req, res) => { const r = users.login(req.body && req.body.email, req.body && req.body.password, req.ip); res.status(r.ok ? 200 : 401).json(r); });
app.post("/api/auth/logout", (req, res) => { users.logout(users.tokenFromReq(req)); res.json({ ok: true }); });
app.get("/api/auth/me", users.requireUser, (req, res) => { const m = users.me(req.uid), p = users.ownPw(req.uid); res.json(p ? { ...m, ownPw: p } : m); });
app.post("/api/auth/delete", users.requireUser, wrap(async (req, res) => {
  const c = lives.get(req.uid);
  if (!users.checkPassword(req.uid, req.body && req.body.password)) return res.status(401).json({ error: "Wrong password." });
  if (c) { try { await c.kill(); } catch {} lives.delete(req.uid); }
  { const cm = lives.get(req.uid + "~comm"); if (cm) { try { await cm.kill(); } catch {} lives.delete(req.uid + "~comm"); } }
  const cid = customIid(req.uid), mine = saved.filter((m) => m.uid === req.uid).map((m) => m.id); // erase this person's own paper bots and saved strategies with the account
  const r = users.deleteUser(req.uid, req.body && req.body.password); if (!r.ok) return res.status(401).json(r);
  if (cid !== "custom") { delete bots[cid]; botmod.forgetState(cid); }
  for (const id of ppIdsFor(req.uid)) { delete bots[id]; delete ppMeta[id]; botmod.forgetState(id); try { fs.rmSync(path.join(REPORT_DIR(), id + ".ndjson"), { force: true }); } catch {} }
  for (const id of mine) { const i = saved.findIndex((m) => m.id === id); if (i >= 0) saved.splice(i, 1); delete bots[id]; botmod.forgetState(id); }
  if (mine.length) saveSaved();
  try { fs.rmSync(path.join(LIVE_DIR(), req.uid + ".json"), { force: true }); fs.rmSync(path.join(LIVE_DIR(), req.uid + "~comm.json"), { force: true }); } catch {}
  dm.drop(req.uid); tg.unlink(req.uid); feed.drop(req.uid); support.dropUser(req.uid);
  res.json({ ok: true });
}));
// Connect / disconnect the user's own Kalshi API key. The key is tested against Kalshi first, stored encrypted, and never returned.
app.post("/api/kalshi/connect", users.requireUser, wrap(async (req, res) => {
  const b = req.body || {}, keyId = String(b.keyId || "").trim(), pem = String(b.privateKey || "").trim();
  if (b.agree !== true) throw new Error("Tick the box to confirm you understand.");
  if (!users.keysEnabled()) throw new Error("This server is not set up to store keys yet (the owner must set KEY_ENC_SECRET).");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(keyId)) throw new Error("That Key ID does not look right. It is a short code like 1a2b3c4d-....");
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem)) throw new Error("The private key must include the -----BEGIN ... PRIVATE KEY----- line.");
  try { signKalshi(pem, "test"); } catch { throw new Error("That private key could not be read. Paste the whole thing, BEGIN and END lines included."); }
  let bal; try { bal = await kalshiGet("/portfolio/balance", { id: keyId, pem }); } catch (e) { throw new Error("Kalshi did not accept that key: " + String(e.message || e).slice(0, 120)); }
  users.setKalshiKey(req.uid, keyId, pem);
  res.json({ ok: true });
}));
app.delete("/api/kalshi/connect", users.requireUser, wrap(async (req, res) => {
  for (const c of liveSides(req.uid)) { try { await c.kill(); } catch {} } // switch off and cancel resting orders while the key still works
  users.clearKalshiKey(req.uid); res.json({ ok: true });
}));
const coinFor = (c, uid) => (hist.coinOk(c) ? c : "BTC"); // gold, silver and the commodity coins are open to every account
const coinOf = (req) => coinFor(String((req.query && req.query.coin) || (req.body && req.body.coin) || "BTC"), users.optUid(req));
app.post("/api/backtest/history", (req, res) => { const c = coinOf(req); hist.deepRunFor(c, Number(req.body && req.body.days) || 30); res.json(hist.deepInfoFor(c)); });
// Runs on the server, so it keeps going after the app is closed: a full year of history for all three coins, one coin at a time, skipping any coin already fully up to date today.
let syncAll = null;
async function syncHistoryAll() {
  if (syncAll) return syncAll;
  syncAll = (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), D = 86400000, dayStart = Math.floor((Date.now() - 5 * 3600000) / D) * D + 5 * 3600000;
    for (const c of ["BTC", ...ALT]) {
      try {
        for (let i = 0; i < 720; i++) { const d = hist.deepInfoFor(c), k = hist.keep[c]; if (d.status !== "running" && !(k && k.status === "running") && !(c === "BTC" && hist.state.status === "running")) break; await sleep(5000); }
        const d = hist.deepInfoFor(c); if (hist.downloadsPaused(hist.grp(c)) || (d.count && (d.days || 0) >= 365 && d.finished && d.finished >= dayStart)) continue;
        const q = hist.quickDays(c); await (c === "BTC" ? hist.deepRun(365, 12, q) : hist.deepRunFor(c, 365, 12, false, q));
      } catch (e) { console.error("history sync", c, e.message || e); }
    }
  })().finally(() => { syncAll = null; });
  return syncAll;
}
app.post("/api/backtest/sync-all", (_req, res) => { syncHistoryAll(); res.json({ started: true }); });
app.get("/api/backtest/history", (req, res) => res.json(hist.deepInfoFor(coinOf(req))));
app.get("/api/backtest/export", (req, res) => res.json(hist.deepExportFor(coinOf(req))));
app.post("/api/backtest/import", express.json({ limit: "25mb" }), (req, res) => { const c = coinOf(req); res.json({ imported: hist.deepImportFor(c, req.body), ...hist.deepInfoFor(c) }); });
// Custom and saved bots hold one person's strategies, and every bot's controls act on shared state, so only the owner may see Custom/saved bots or change any bot.
// What the client calls "custom" is the caller's own private bot; saved bots are visible only to who made them; preset bots are shared, so only the owner may change them.
const botFor = (req, write = false) => {
  const key = String((req.query && req.query.b) || (req.body && req.body.b) || "custom"), uid = users.optUid(req);
  if (key === "custom") return uid ? { id: key, iid: ensureCustom(uid), b: bots[ensureCustom(uid)] } : null;
  if (botmod.PRESETS[key]) { if (!uid) return write ? null : { id: key, iid: key, b: anonBot(key) }; const iid = ensurePreset(uid, key); return { id: key, iid, b: bots[iid] }; }
  const m = saved.find((x) => x.id === key);
  return m && bots[key] && savedOwned(m, uid) ? { id: key, iid: key, b: bots[key] } : null;
};
const botOut = (b, id) => { const a = assetFor(id), m = a === "BTC" ? currentBtcMarket() : currentCoinMarket(a), o = b.summary(Date.now(), m && m.ticker), s = saved.find((x) => x.id === id); if (s) o.meta = { saved: true, name: s.name, tester: s.tester, test: s.test, created: s.created, pending: !!s.pending }; return o; };
// ---- Reports: totals and every trade for the preset bots over any date range ----
async function reportFor(req) {
  const from = Number(req.query.from) || 0, to = Number(req.query.to) || Date.now() + 86400000, tz = Number(req.query.tz) || 0; // tz = minutes behind UTC, like Date.getTimezoneOffset()
  const day = (t) => new Date(t - tz * 60000).toISOString().slice(0, 10);
  const out = { from, to, generated: Date.now(), bots: [], totals: null, daily: [], trades: [] }, dmap = {};
  const show = ["paper", "live", "both"].includes(req.query.show) ? req.query.show : "paper", uid = req.uidOverride || users.optUid(req);
  const sets = [], mode = ["crypto", "comm", ...(process.env.SPORTS_ON === "1" ? ["sports"] : [])].includes(req.query.mode) ? req.query.mode : "crypto", owner = !!uid && users.isOwner(uid);
  // each app side only reports its own markets: crypto (gold and silver stay with crypto for non-admin accounts), commodities, sports
  const inSide = (c) => mode === "sports" ? false : mode === "comm" ? COMM_SIDE.has(c) : !COMM_SIDE.has(c);
  if (show !== "live") if (uid) for (const id of Object.keys(botmod.PRESETS)) { const c = assetFor(id); if (inSide(c)) sets.push({ id, label: botmod.PRESETS[id].label || id, coin: c, t: readTrades(owner ? id : ppId(uid, id)) }); }
  if (show !== "live" && uid && mode === "comm") for (const m of saved) if (savedOwned(m, uid)) { const c = (m.tester && m.tester.coin) || "BTC"; if (inSide(c)) sets.push({ id: m.id, label: m.name || m.id, coin: c, t: readTrades(m.id) }); }
  if (show !== "paper" && uid && (mode === "crypto" || mode === "comm") && users.hasKalshiKey(uid)) {
    const LV = liveFor(uid, mode === "comm" ? "comm" : undefined); // the commodities page reports its own live engine
    let rows = []; try { rows = await LV.settled(); } catch {}
    const by = {}; for (const o of LV.state.orders || []) if (o.filled > 0 && !by[o.ticker]) by[o.ticker] = o; const ent = LV.state.ent || {};
    const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
    const coinOf = (tk) => /^KXETH/.test(tk) ? "ETH" : /^KXSOL/.test(tk) ? "SOL" : /^KXXRP/.test(tk) ? "XRP" : /^KXDOGE/.test(tk) ? "DOGE" : /^KXBNB/.test(tk) ? "BNB" : /^KXNEAR/.test(tk) ? "NEAR" : /^KXBTC/.test(tk) ? "BTC" : /^KXGOLD/.test(tk) ? "GOLD" : /^KXSILVER/.test(tk) ? "SILVER" : /^KXWTI/.test(tk) ? "WTI" : /^KXBRENT/.test(tk) ? "BRENT" : "";
    const t = rows.filter((r) => num(r.fees_paid_dollars) || num(r.realized_pnl_dollars) || num(r.total_traded_dollars)).map((r) => { const o = by[r.ticker], pnl = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars), cost = num(r.total_traded_dollars); return { t: Date.parse(r.last_updated_ts || r.settled_time) || 0, ticker: r.ticker, side: o ? o.side : "", minute: null, part: 0, contracts: o ? o.filled : (ent[r.ticker] ? ent[r.ticker].n : null), entry: o && o.cost && o.filled ? Math.round(o.cost / o.filled) : (ent[r.ticker] ? ent[r.ticker].c : null), cost, pnl, ret: cost ? pnl / cost : 0, reason: "", result: pnl > 0 ? "won" : "lost", coinX: coinOf(r.ticker) }; });
    { // split real-money trades by the bot that placed them (recorded per ticker; older ones are matched to a followed bot's paper trade on the same market)
      const L = LV, lab = (id) => (botmod.PRESETS[id] && botmod.PRESETS[id].label) || ((saved.find((m) => m.id === id) || {}).name) || id, tk = {};
      for (const id of L.state.botIds || []) { try { for (const x of readTrades(owner ? id : ppId(uid, id))) if (x.ticker && !tk[x.ticker]) tk[x.ticker] = id; } catch {} }
      const g = {}; for (const x of t) { const id = (ent[x.ticker] && ent[x.ticker].b) || (by[x.ticker] && by[x.ticker].bot) || tk[x.ticker] || "_other"; (g[id] ||= []).push(x); }
      for (const id of L.state.botIds || []) if (!g[id]) g[id] = []; // followed bots with no real trades yet still get a card (zero trades)
      for (const [id, arr] of Object.entries(g)) sets.push({ id: "live:" + id, label: id === "_other" ? "Live, earlier trades (bot not recorded)" : lab(id) + " (live)", coin: "", t: arr, live: true, hidden: id === "_other" }); // hidden = not shown as its own card in the report, but its trades still count in the totals, charts and downloads
    }
  }
  for (const { id, label, coin: coin0, t: all, hidden } of sets) {
    const t = all.filter((x) => x.t >= from && x.t <= to), coin = coin0;
    const wins = t.filter((x) => x.pnl > 0), loss = t.filter((x) => x.pnl <= 0), pnl = t.reduce((a, x) => a + x.pnl, 0), cost = t.reduce((a, x) => a + x.cost, 0);
    const sum = (a) => a.reduce((q, x) => q + x.pnl, 0);
    const ex = (() => { const tt = t.map((x) => x.t).filter(Boolean), f = tt.length ? Math.min(...tt) : 0, l = tt.length ? Math.max(...tt) : 0, span = f ? Math.max(1, (l - f) / 86400000) : 0, en = t.filter((x) => x.entry != null && Number(x.entry) > 0).map((x) => { const e = Number(x.entry); return e <= 1 ? e * 100 : e; }), need = en.length ? en.reduce((a, b) => a + b, 0) / en.length / 100 : null; return { firstT: f, lastT: l, liveDays: span, needWin: need, proj30: span ? Math.round((pnl / span) * 30 * 100) / 100 : null, perDay: span ? Math.round((pnl / span) * 100) / 100 : null }; })();
    out.bots.push({ ...ex, id, label, coin, hidden: !!hidden, trades: t.length, wins: wins.length, losses: loss.length, winRate: t.length ? wins.length / t.length : null, pnl, wagered: cost, roi: cost ? pnl / cost : null, avgWin: wins.length ? sum(wins) / wins.length : null, avgLoss: loss.length ? sum(loss) / loss.length : null, best: t.length ? Math.max(...t.map((x) => x.pnl)) : null, worst: t.length ? Math.min(...t.map((x) => x.pnl)) : null, first: t.length ? t[0].t : null, last: t.length ? t[t.length - 1].t : null });
    for (const x of t) {
      const k = day(x.t) + "|" + id, d = dmap[k] || (dmap[k] = { date: day(x.t), id, label, coin, trades: 0, wins: 0, pnl: 0 });
      d.trades++; if (x.pnl > 0) d.wins++; d.pnl += x.pnl;
      out.trades.push({ ...x, id, label, coin: coin || x.coinX || "" });
    }
  }
  { // where the money is won and lost: by entry price (win rate vs the win rate needed to break even), by coin and by hour (US Eastern)
    const toC = (e) => { const n = Number(e); return Number.isFinite(n) && n > 0 ? (n <= 1 ? n * 100 : n) : null; }, E = BUCKETS.map(([, , label]) => ({ label, n: 0, wins: 0, pnl: 0, sumEntry: 0 })), C = {}, H = {}; let noEntry = 0;
    for (const x of out.trades) {
      const c = toC(x.entry), b = c == null ? -1 : bucketOf(Math.round(c)); if (b >= 0) { const q = E[b]; q.n++; if (x.pnl > 0) q.wins++; q.pnl += x.pnl; q.sumEntry += c; } else noEntry++;
      const cn = x.coin || ""; if (cn) { const q = C[cn] || (C[cn] = { label: cn, n: 0, wins: 0, pnl: 0 }); q.n++; if (x.pnl > 0) q.wins++; q.pnl += x.pnl; }
      if (x.t) { const h = hourET(x.t), q = H[h] || (H[h] = { label: h, n: 0, wins: 0, pnl: 0 }); q.n++; if (x.pnl > 0) q.wins++; q.pnl += x.pnl; }
    }
    const rd = (q) => ({ ...q, pnl: Math.round(q.pnl * 100) / 100 });
    out.edge = { buckets: E.filter((q) => q.n).map((q) => ({ ...rd(q), avgEntry: q.sumEntry / q.n })), noEntry, byCoin: Object.values(C).map(rd).sort((a, b) => a.pnl - b.pnl), byHour: Object.values(H).map(rd).sort((a, b) => a.label - b.label) };
  }
  out.show = show; out.liveNeedsKey = show !== "paper" && !(uid && users.hasKalshiKey(uid));
  out.daily = Object.values(dmap).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  out.trades.sort((a, b) => a.t - b.t);
  const B = out.bots, n = B.reduce((a, b) => a + b.trades, 0), w = B.reduce((a, b) => a + b.wins, 0), c = B.reduce((a, b) => a + b.wagered, 0), p = B.reduce((a, b) => a + b.pnl, 0);
  out.totals = { trades: n, wins: w, losses: n - w, winRate: n ? w / n : null, pnl: p, wagered: c, roi: c ? p / c : null };
  return out;
}
app.get("/api/report", wrap(async (req, res) => res.json(await reportFor(req))));
app.get("/api/bots", (req, res) => {
  const uid = users.optUid(req), out = {};
  if (uid) { out.custom = botOut(bots[ensureCustom(uid)], customIid(uid)); out.custom.mine = true; out.custom.isOwner = users.isOwner(uid); }
  for (const id of Object.keys(botmod.PRESETS)) { out[id] = botOut(uid ? bots[ensurePreset(uid, id)] : anonBot(id), id); if (uid && !users.isOwner(uid)) out[id].mine = true; } // a person's own private copy: they can switch it on and change its settings
  for (const m of saved) if (savedOwned(m, uid)) { out[m.id] = botOut(bots[m.id], m.id); out[m.id].mine = true; }
  res.json(out);
});
app.get("/api/bot", (req, res) => { const x = botFor(req); if (!x) return res.status(404).json({}); res.json(botOut(x.b, x.iid)); });
app.post("/api/bot/toggle", (req, res) => { const x = botFor(req, true); if (!x) return res.status(404).json({}); x.b.setEnabled(!!(req.body && req.body.enabled)); res.json(botOut(x.b, x.iid)); });
app.post("/api/bot/settings", (req, res) => { const x = botFor(req, true); if (!x) return res.status(404).json({}); const b = req.body || {}; x.b.setSettings({ startBalance: Number(b.startBalance), dailyLossPct: Number(b.dailyLossPct) }); res.json(botOut(x.b, x.iid)); });
app.post("/api/bot/strategy", (req, res) => { const x = botFor(req, true); if (!x || x.id !== "custom") return res.status(x ? 403 : 404).json({}); const b = req.body || {}; x.b.setStrategy({ mode: b.mode, preset: b.preset, cfg: b.cfg }); res.json(botOut(x.b, x.iid)); }); // preset bots are fixed
app.post("/api/bot/duration", (req, res) => { const x = botFor(req, true); if (!x) return res.status(404).json({}); x.b.setDuration(req.body && req.body.days); res.json(botOut(x.b, x.iid)); });
app.post("/api/bot/reset", (req, res) => { const x = botFor(req, true); if (!x) return res.status(404).json({}); x.b.reset(Number(req.body && req.body.startBalance)); res.json(botOut(x.b, x.iid)); });

// ---- saved bots: whatever was set in the Custom Bot tester, kept under a name and run as its own paper bot ----
const cleanName = (n) => String(n ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40);
const testSummary = (t) => { try { const r = backtest(samplesWith(hist.coinOk(t.coin) ? t.coin : "BTC"), t); return r.trades ? { days: r.days, span: Math.round(r.coverage.spanDays), trades: r.trades, win: Math.round(r.winRate * 1000) / 10, ret: Math.round(r.ret * 1000) / 10, drop: Math.round(r.maxDrawdown * 1000) / 10 } : null; } catch { return null; } };
const mySaved = (req, res, next) => { const uid = users.optUid(req); if (!uid) return res.status(401).json({ error: "Sign in needed." }); req.uid = uid; next(); };
app.post("/api/saved", mySaved, (req, res) => {
  if (saved.filter((m) => savedOwned(m, req.uid)).length >= 100) return res.status(400).json({ error: "You can keep up to 100 saved bots. Delete one first." });
  const t = (req.body && req.body.tester) || {}; if (!users.isOwner(req.uid)) { delete t.combo; delete t.flip; delete t.minZ; delete t.lossUsd; delete t.profitUsd; } if (!users.isOwner(req.uid)) t.kinds = (Array.isArray(t.kinds) ? t.kinds : []).filter((k) => !(KINDS[k] && KINDS[k].admin));
  const cfg = botmod.cleanCfg(t, {});
  if (!cfg.kinds.length) return res.status(400).json({ error: "Pick at least one kind of bet first." });
  const m = { id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: cleanName(req.body.name) || "My bot", tester: { ...t, coin: coinFor(t.coin, req.uid), days: Math.round(Number(t.days)) || 30, amount: Number(t.amount) || 100 }, created: Date.now(), uid: req.uid };
  m.test = testSummary(m.tester);
  saved.push(m); saveSaved(); mkSaved(m);
  res.json({ id: m.id, name: m.name });
});
// Replace a saved bot's settings with what is now in the tester. The bot keeps its id, so a live bot following it keeps following. If it is in a bet right now (or about to be), the new settings wait and apply the moment that bet settles.
const botBusy = (id) => { const b = bots[id]; return !!b && ((b.state.lots || []).length > 0 || (b.state.pend || []).length > 0); };
const applySaved = (m, t) => { m.tester = t; delete m.pending; m.test = testSummary(t); saveSaved(); const b = bots[m.id]; if (b) b.setStrategy({ cfg: botmod.cleanCfg(t, {}) }); };
app.post("/api/saved/replace", mySaved, (req, res) => {
  const m = saved.find((x) => x.id === (req.body && req.body.id) && savedOwned(x, req.uid)); if (!m) return res.status(404).json({ error: "That saved bot was not found." });
  const t = (req.body && req.body.tester) || {}; if (!users.isOwner(req.uid)) { delete t.combo; delete t.flip; delete t.minZ; delete t.lossUsd; delete t.profitUsd; } if (!users.isOwner(req.uid)) t.kinds = (Array.isArray(t.kinds) ? t.kinds : []).filter((k) => !(KINDS[k] && KINDS[k].admin));
  if (!botmod.cleanCfg(t, {}).kinds.length) return res.status(400).json({ error: "Pick at least one kind of bet first." });
  if (m.blocked) return res.status(400).json({ error: "This bot cannot be changed." });
  const nt = { ...t, coin: coinFor(t.coin, req.uid), days: Math.round(Number(t.days)) || 30, amount: Number(t.amount) || 100 };
  if (botBusy(m.id)) { m.pending = nt; saveSaved(); return res.json({ id: m.id, name: m.name, pending: true }); }
  applySaved(m, nt); res.json({ id: m.id, name: m.name, applied: true });
});
{ const iv = setInterval(() => { for (const m of saved) if (m.pending && !botBusy(m.id)) { try { applySaved(m, m.pending); } catch {} } }, 2000); if (iv.unref) iv.unref(); }
app.post("/api/saved/rename", mySaved, (req, res) => { const m = saved.find((x) => x.id === (req.body && req.body.id) && savedOwned(x, req.uid)), n = cleanName(req.body && req.body.name); if (!m || !n) return res.status(400).json({}); m.name = n; saveSaved(); res.json({ id: m.id, name: m.name }); });
app.post("/api/saved/duplicate", mySaved, (req, res) => {
  const m0 = saved.find((x) => x.id === (req.body && req.body.id) && savedOwned(x, req.uid)); if (!m0) return res.status(404).json({});
  if (saved.filter((m) => savedOwned(m, req.uid)).length >= 100) return res.status(400).json({ error: "You can keep up to 100 saved bots. Delete one first." });
  const m = { ...JSON.parse(JSON.stringify(m0)), id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: cleanName("Copy of " + m0.name) || "Copy", created: Date.now(), uid: req.uid }; m.tester = { ...m.tester, coin: coinFor(m.tester && m.tester.coin, req.uid) }; delete m.blocked;
  saved.push(m); saveSaved(); mkSaved(m); res.json({ id: m.id, name: m.name });
});
app.post("/api/saved/delete", mySaved, (req, res) => { const i = saved.findIndex((x) => x.id === (req.body && req.body.id) && savedOwned(x, req.uid)); if (i < 0) return res.status(404).json({}); const [m] = saved.splice(i, 1); delete bots[m.id]; botmod.forgetState(m.id); saveSaved(); res.json({ ok: true }); });

// ---- sharing: send a saved bot's settings to another user. They see it in Presets and choose to add it (a copy), or decline. ----
const SHARE_FILE = path.join(process.env.DATA_DIR || "./data", "shares.json");
let shares = (() => { try { const j = JSON.parse(fs.readFileSync(SHARE_FILE, "utf8")); return j && typeof j === "object" ? j : {}; } catch { return {}; } })();
const saveShares = () => { try { fs.mkdirSync(path.dirname(SHARE_FILE), { recursive: true }); fs.writeFileSync(SHARE_FILE, JSON.stringify(shares)); } catch {} };
const shareSent = new Map();
app.post("/api/saved/share", mySaved, (req, res) => {
  const m = saved.find((x) => x.id === (req.body && req.body.id) && savedOwned(x, req.uid)); if (!m) return res.status(404).json({ error: "That saved bot was not found." });
  const now = Date.now(), L = (shareSent.get(req.uid) || []).filter((t) => now - t < 3600000); if (L.length >= 20) return res.status(429).json({ error: "You have shared a lot of bots in the last hour. Try again later." });
  if (!users.usernameOf(req.uid)) return res.status(400).json({ error: "Pick a username first." });
  const who = String((req.body && (req.body.to || req.body.email)) || "").trim().replace(/^@/, ""), to = who.includes("@") ? users.uidByEmail(who) : users.uidByName(who), okMsg = { ok: true, message: "Sent to @" + (to ? users.usernameOf(to) || who : who) + "." };
  if (!to) return res.status(404).json({ error: "No one has that username." });
  if (to === req.uid) return res.status(400).json({ error: "That is your own username." });
  L.push(now); shareSent.set(req.uid, L);
  const box = shares[to] || (shares[to] = []);
  console.log("SHARE " + JSON.stringify({ from: users.usernameOf(req.uid), to: users.usernameOf(to), bot: m.name, pending: box.length }));
  const dup = box.findIndex((x) => x.from === req.uid && x.src === m.id);
  if (dup >= 0) box.splice(dup, 1); // sending the same bot again replaces the one still waiting, so it shows up as new
  if (box.filter((x) => !x.declined).length >= 20) return res.status(409).json({ error: "Their inbox is full. Ask them to answer the ones waiting." });
  box.push({ id: "h" + now.toString(36) + Math.random().toString(36).slice(2, 5), from: req.uid, by: users.shareName(req.uid), src: m.id, name: m.name, tester: JSON.parse(JSON.stringify(m.tester || {})), test: m.test || null, t: now }); saveShares();
  try { dm.send(to, `@${users.shareName(req.uid)} sent you a bot: "${m.name}". Open Presets, then Shared with you, to add it.`, { quiet: true, from: users.shareName(req.uid) }); } catch {}
  res.json(okMsg);
});
app.get("/api/me/username", mySaved, (req, res) => res.json({ name: users.usernameOf(req.uid) }));
app.get("/api/saved/inbox", mySaved, (req, res) => { const box = shares[req.uid]; if (box) { const keep = box.filter((x) => !x.declined || Date.now() - (x.dt || x.t) < 30 * 86400000); if (keep.length !== box.length) { shares[req.uid] = keep; if (!keep.length) delete shares[req.uid]; saveShares(); } } res.json({ items: (shares[req.uid] || []).map((x) => ({ id: x.id, by: x.by, name: x.name, t: x.t, test: x.test, declined: !!x.declined })) }); }); // declined ones stay for 30 days so they can still be added later
app.post("/api/saved/inbox/accept", mySaved, (req, res) => {
  const box = shares[req.uid] || [], i = box.findIndex((x) => x.id === (req.body && req.body.id)); if (i < 0) return res.status(404).json({ error: "That shared bot is no longer there." });
  if (saved.filter((m) => savedOwned(m, req.uid)).length >= 100) return res.status(400).json({ error: "You can keep up to 100 saved bots. Delete one first." });
  const t = JSON.parse(JSON.stringify(box[i].tester || {})); if (!users.isOwner(req.uid)) { delete t.combo; delete t.flip; delete t.minZ; delete t.lossUsd; delete t.profitUsd; t.kinds = (Array.isArray(t.kinds) ? t.kinds : []).filter((k) => !(KINDS[k] && KINDS[k].admin)); }
  if (!botmod.cleanCfg(t, {}).kinds.length) { box.splice(i, 1); saveShares(); return res.status(400).json({ error: "That bot has no bets this account can use." }); }
  const m = { id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: cleanName(box[i].name) || "Shared bot", tester: { ...t, coin: coinFor(t.coin, req.uid), days: Math.round(Number(t.days)) || 30, amount: Number(t.amount) || 100 }, created: Date.now(), uid: req.uid };
  m.test = testSummary(m.tester); saved.push(m); saveSaved(); mkSaved(m); box.splice(i, 1); if (!box.length) delete shares[req.uid]; saveShares();
  res.json({ id: m.id, name: m.name });
});
app.post("/api/saved/inbox/decline", mySaved, (req, res) => { const box = shares[req.uid] || [], i = box.findIndex((x) => x.id === (req.body && req.body.id)); if (i >= 0) { box[i].declined = true; box[i].dt = Date.now(); saveShares(); } res.json({ ok: true }); }); // kept (marked declined) so it can still be added from Presets

// ---- API ----
const asNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
// How fast Bitcoin is moving right now, in dollars, and where it stands against the open market's target.
export function pace(minutes, rec, btcInfo, markets, now) {
  const v = btcInfo.vol30 || btcInfo.vol, spot = btcInfo.spot;
  if (!(spot > 0 && v > 0)) return null;
  const perMin = (spot * v) / Math.sqrt(525600), over = perMin * Math.sqrt(minutes), out = { spot, perMin, over, minutes, target: null, gap: null, typical: null, need: null, met: null };
  const m = markets.filter((x) => /^KXBTC15M/.test(x.ticker) && x.close && Date.parse(x.close) > now && x.floor > 0).sort((a, b) => Date.parse(a.close) - Date.parse(b.close))[0];
  if (m) { out.target = m.floor; out.gap = spot - m.floor; out.typical = out.gap / (spot * v * Math.sqrt(Math.max(0.5, (Date.parse(m.close) - now) / 60000) / 525600)); }
  const f = rec && rec.filter;
  if (f && f.id === "far") out.need = f.z * over;
  if (f && f.id !== "any" && m) { const c = strat.ctxOf(spot, m.floor, v, Math.max(0.5, (Date.parse(m.close) - now) / 60000)); out.met = strat.passes(f, rec.side, c, (rec.side === "yes" ? m.yes : m.no) - strat.SLIP); }
  return out;
}
export function strategyFor(query, { samples = hist.getSamples(), markets = live.markets, btcInfo = btc, now = Date.now() } = {}) {
  const money = asNum(query.money), minutes = Math.round(asNum(query.minutes)), cat = hist.CATEGORY;
  if (!(money >= 1 && money <= 1e7)) return { error: "Enter an amount between $1 and $10,000,000." };
  if (!(minutes >= 1 && minutes <= 14)) return { error: "Pick between 1 and 14 minutes left." };
  const rec = strat.recommend(samples, { minutes, cat });
  if (!rec.ok) return { money, minutes, rec, pace: pace(minutes, null, adjBtc(btcInfo), markets, now) };
  const stake = money * rec.fraction;
  const ab = adjBtc(btcInfo), picks = strat.matchLive(markets, rec, { stake, btc: ab.spot ? ab : null, now });
  const oneContract = rec.tier === "none" ? null : (() => { const mid = (rec.band[0] + rec.band[1]) / 2 + strat.SLIP; return (mid + strat.feeC(mid)) / 100; })();
  return { money, minutes, cat, rec, pace: pace(minutes, rec, ab, markets, now), stake, tooSmall: oneContract !== null && stake > 0 && stake < oneContract, picks };
}
app.get("/api/strategy", (req, res) => {
  const out = strategyFor(req.query);
  if (out.error) return res.status(400).json(out);
  res.json({ ...out, progress: progress() });
});
function progress() {
  const s = hist.state;
  return { status: s.status, used: s.used, sampled: s.sampled, seriesDone: s.seriesDone, seriesTotal: s.seriesTotal, total: hist.getSamples().length, finished: s.finished, error: s.error, warn: s.warn, liveMarkets: live.markets.length, liveTs: live.ts, liveDone: live.done, btc: btc.spot ? { spot: btc.spot, vol: btc.vol, volSource: btc.volSource, src: btc.src } : null, feed: { coinbaseWs: feedAlive, lastMsgAgoMs: feedLast ? Date.now() - feedLast : null, err: feedErr, node: process.version, spotAgoMs: btc.ts ? Date.now() - btc.ts : null }, loop: { ...loopLag, windowSec: Math.round((Date.now() - loopLag.since) / 1000) }, brti: { on: brti.on, fresh: brtiFresh(), msgs: brti.msgs, err: brti.err, bias: biasEma, savedMinutes: hist.brtiMin.size } };
}
// The currently open 15-minute Bitcoin market: target, time left, prices, and Coinbase's view of it.
export const past = []; // results of the last few 15-minute Bitcoin markets, oldest first
// Average price so far inside the final-60-seconds settlement window (Kalshi index when connected), from the live trace.
export function settleAvg(closeMs, now = Date.now(), points = trace) {
  const t0 = closeMs - 60000; if (now < t0) return { avg: null, n: 0 };
  let s = 0, n = 0; for (const p of points) if (p.t >= t0 && p.t <= now && p.spot > 0) { s += p.spot; n++; }
  return n >= 3 ? { avg: s / n, n } : { avg: null, n };
}
let lastLive = null; // the market that just closed, kept for a moment so the screen does not blank while the next one opens
export function liveBtc({ markets = live.markets, btcInfo = btc, now = Date.now(), points = trace, withTrace = true } = {}) {
  const cands = markets.filter((m) => /^KXBTC15M/.test(m.ticker) && m.close && Date.parse(m.close) > now).sort((a, b) => Date.parse(a.close) - Date.parse(b.close));
  const m = cands[0] || null;
  let market = null;
  if (m) {
    const left = (Date.parse(m.close) - now) / 1000;
    let fair = null;
    const sa = settleAvg(Date.parse(m.close), now, points);
    if (btcInfo.spot) { const fy = strat.fairYes(btcInfo.spot, btcInfo.vol, left / 3600, m, sa.avg); if (fy !== null) fair = Math.round(fy * 100); }
    market = { ticker: m.ticker, title: m.title, target: m.floor, yes: m.yes, no: m.no, vol24: m.vol24, close: m.close, secondsLeft: Math.round(left), fairYes: fair, avgSoFar: sa.avg, avgN: sa.n };
  }
  if (m) lastLive = { market, closeMs: Date.parse(m.close) };
  else if (lastLive && now - lastLive.closeMs < 150000 && now >= lastLive.closeMs - 2000) market = { ...lastLive.market, secondsLeft: 0, settling: true };
  const openMs = m ? Date.parse(m.close) - 15 * 60000 : market ? Date.parse(market.close) - 15 * 60000 : null;
  // last 65 minutes: full detail for the newest 20, every 5th sample before that
  const recent = now - 20 * 60000, since = now - 65 * 60000;
  let lastB = -1;
  const pts = withTrace ? points.filter((p) => { if (p.t < since || p.t > now) return false; if (p.t >= recent) return true; const bk = Math.floor(p.t / 1500); if (bk === lastB) return false; lastB = bk; return true; }).map((p) => [p.t, p.spot, p.yes]) : undefined; // older part: one point per 1.5 s bucket, so it does not shimmer between refreshes
  return { now, src: btcInfo.src, openMs, past: past.slice(-4), trace: pts, spot: btcInfo.spot, spotTs: btcInfo.ts, vol: btcInfo.vol, market, liveTs: live.ts, err: live.err };
}
// Server-sent events: pushes the newest Bitcoin price up to 4 times a second.
app.get("/api/stream", (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders?.();
  try { req.socket.setNoDelay(true); req.socket.setKeepAlive(true, 10000); } catch {}
  res.write("retry: 1000\n: " + " ".repeat(2048) + "\n\n"); // padding defeats proxy buffering; short retry
  let lastTs = 0;
  let lastSend = 0;
  const send = () => { if (btc.spot && (btc.ts !== lastTs || Date.now() - lastSend > 1000)) { lastTs = btc.ts; lastSend = Date.now(); res.write("data: " + JSON.stringify({ spot: btc.spot, ts: btc.ts, now: Date.now(), src: btc.src }) + "\n\n"); } };
  const iv = setInterval(send, 250), hb = setInterval(() => res.write(": hb\n\n"), 15000);
  send(); req.on("close", () => { clearInterval(iv); clearInterval(hb); });
});
app.get("/api/compare/result", (req, res) => res.json(compareResult(req.query.secs)));
app.get("/api/compare", (req, res) => res.json(compareData()));
app.get("/api/live", (req, res) => res.json(liveBtc({ withTrace: req.query.trace === "1" })));
// Verdict for every minute-left option, so the screen can show which times have a strategy at all.
export function overview(samples = hist.getSamples()) {
  const out = {};
  for (let m = 1; m <= 14; m++) {
    const r = strat.recommend(samples, { minutes: m, cat: hist.CATEGORY });
    out[m] = r.ok ? { tier: r.tier, n: r.n, test: r.test ? r.test.avgReturn : null } : { tier: r.learning ? "learning" : "nodata", reason: r.reason };
  }
  return out;
}
app.get("/api/overview", (_req, res) => res.json({ total: hist.getSamples().length, minutes: overview() }));
app.get("/api/account", (_req, res) => res.json({ ...account, keySet: !!(process.env.KALSHI_KEY_ID && process.env.KALSHI_PRIVATE_KEY) }));
app.get("/api/status", (_req, res) => res.json({ ...progress() }));
app.get("/api/dl", (req, res) => { // everything that is downloading right now, for the bar at the top of the home page
  { const u = users.optUid(req); if (!u || !users.isOwner(u)) return res.json({ items: [] }); } // only the admin sees download progress
  const items = [], st = hist.state, mode = String(req.query.mode || "crypto"), COMM_MODE = new Set(["WTI", "BRENT", "GOLD", "SILVER"]);
  if (mode === "sports") { const q = sports.state; if (q.status === "running") items.push({ k: "sports", t: "Downloading the past year of sports results" + (q.phase ? " · " + q.phase : ""), p: q.total ? Math.min(1, (q.done + (q.sub || 0)) / q.total) : 0 }); return res.json({ items }); }
  if (mode !== "comm" && st.status === "running" && hist.getSamples().length < 150) items.push({ k: "learn", t: "Learning from past Kalshi markets", p: st.sampled ? Math.min(1, st.used / st.sampled) : 0 });
  for (const c of Object.keys(hist.COINS).filter((x) => (mode === "comm" ? COMM_MODE.has(x) : !COMM_ONLY.has(x)))) { const d = hist.deepInfoFor(c); if (d && d.status === "running" && d.total >= 300) items.push({ k: "hist:" + c, t: "Downloading " + hist.COINS[c].label + " price history", p: d.total ? Math.min(1, d.done / d.total) : 0 }); }
  for (const j of extras.runningJobs().filter((x) => (mode === "comm" ? COMM_MODE.has(x.coin) : !COMM_ONLY.has(x.coin)))) items.push({ k: "x:" + j.coin, t: "Downloading " + hist.COINS[j.coin].label + " volume and price levels", p: j.p });
  res.json({ items });
});
// ---- legal pages (Terms and Privacy): fill COMPANY_NAME, SUPPORT_EMAIL in the environment ----
const legalPage = (name) => (req, res) => {
  let body; try { body = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "legal", name + ".html"), "utf8"); } catch { return res.status(404).end(); }
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  body = body.replace(/\{\{COMPANY\}\}/g, esc(process.env.COMPANY_NAME || "[Company name]")).replace(/\{\{EMAIL\}\}/g, esc(process.env.SUPPORT_EMAIL || "[support email]")).replace(/\{\{DATE\}\}/g, esc(process.env.LEGAL_DATE || "December 4, 2026"));
  res.set("Cache-Control", "no-cache");
  if (req.query.bare) return res.type("html").send(body);
  res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KashCow</title><style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:720px;margin:0 auto;padding:20px;color:#111}h1{font-size:26px}h2{font-size:18px;margin-top:22px}.d{color:#666}@media(prefers-color-scheme:dark){body{background:#101114;color:#eee}.d{color:#999}}</style></head><body>${body}</body></html>`);
};
app.get("/terms", legalPage("terms"));
app.get("/privacy", legalPage("privacy"));
app.use(express.static("public", { maxAge: 0, setHeaders: (res) => res.set("Cache-Control", "no-cache, must-revalidate") })); // always fetch the newest page, never a cached copy

// ---- health: which settings are in place (yes/no only, never the values) ----
function storageCheck() {
  const dir = process.env.DATA_DIR || "./data";
  try { fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, ".write-test"); fs.writeFileSync(f, String(Date.now())); fs.unlinkSync(f); let onRoot = false; try { onRoot = fs.statSync(dir).dev === fs.statSync("/").dev; } catch {} return { dir, writable: true, onRoot }; } catch (e) { return { dir, writable: false, error: String(e.code || e.message).slice(0, 40) }; }
}
let kHealth = { at: 0, v: null };
async function kalshiKeyHealth() {
  const id = String(process.env.KALSHI_KEY_ID || "").trim().replace(/^["']|["']$/g, "").trim(), raw = process.env.KALSHI_PRIVATE_KEY;
  if (!id || !raw) return { set: false };
  if (Date.now() - kHealth.at < 60000 && kHealth.v) return kHealth.v;
  const v = { set: true, idLooksRight: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id), keyParses: false, accepted: false };
  try { loadKey(raw); v.keyParses = true; } catch (e) { v.error = "the private key text is not readable"; }
  if (v.keyParses) { try { await kalshiGet("/portfolio/balance"); v.accepted = true; } catch (e) { v.error = String(e.message).slice(0, 90); } }
  kHealth = { at: Date.now(), v }; return v;
}
app.get("/api/calendar", (req, res) => { const ym = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? String(req.query.month) : new Date().toISOString().slice(0, 7); res.json({ month: ym, ...cal.month(ym) }); });
app.get("/api/health", wrap(async (_req, res) => {
  const st = storageCheck();
  const problems = [];
  const kk = await kalshiKeyHealth();
  if (!kk.set) problems.push("KALSHI_KEY_ID / KALSHI_PRIVATE_KEY are not set: the Balance page and live price feed are off.");
  else if (!kk.keyParses) problems.push("KALSHI_PRIVATE_KEY is not a readable private key (re-paste the whole key, including the BEGIN and END lines).");
  else if (!kk.accepted) problems.push("Kalshi rejects the server's own key (" + (kk.error || "unknown") + "): check that KALSHI_KEY_ID is the Key ID that goes with KALSHI_PRIVATE_KEY, and that the key still exists on Kalshi" + (kk.idLooksRight ? "." : " (the Key ID does not look like the usual xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx format)."));
  if (!process.env.DATA_DIR) problems.push("DATA_DIR is not set: saved data is lost on every redeploy (set it to your Volume path, e.g. /data).");
  if (!st.writable) problems.push("The data folder is not writable (" + st.error + "). If you use a Volume, add the variable RAILWAY_RUN_UID=0.");
  if (!users.keysEnabled()) problems.push("KEY_ENC_SECRET is missing or shorter than 16 characters: Kalshi keys cannot be saved.");
  if (!stripe.enabled()) problems.push("STRIPE_SECRET_KEY is not set: the Subscribe button will not work.");
  if (!process.env.STRIPE_WEBHOOK_SECRET) problems.push("STRIPE_WEBHOOK_SECRET is not set: payments will not unlock accounts.");
  if (!process.env.COMPANY_NAME || !process.env.SUPPORT_EMAIL) problems.push("COMPANY_NAME / SUPPORT_EMAIL are not set: Terms and Privacy show placeholders.");
  if (!process.env.FREE_EMAILS) problems.push("FREE_EMAILS is not set: nobody is exempt from the subscription (including you).");
  res.json({ ok: problems.length === 0, kalshiKey: { set: kk.set, parses: !!kk.keyParses, accepted: !!kk.accepted }, persistent: !!process.env.DATA_DIR && st.writable, storageWritable: st.writable, keysEnabled: users.keysEnabled(), stripeKey: stripe.enabled(), stripeWebhook: !!process.env.STRIPE_WEBHOOK_SECRET, legalInfo: !!(process.env.COMPANY_NAME && process.env.SUPPORT_EMAIL), freeEmails: !!process.env.FREE_EMAILS, subscriptionRequired: users.subRequired(), problems });
}));
// ---- Boot ----
export { app };
if (process.argv[1]?.endsWith("server.js")) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log("KashCow on " + PORT));
  { const st = storageCheck(); console.log("data folder:", st.dir, st.writable ? "(writable)" + (st.onRoot ? " WARNING: this looks like temporary storage, so history, accounts and bots are lost on every deploy; attach a volume and set DATA_DIR to it" : "") : "NOT WRITABLE " + st.error, "| keys:", users.keysEnabled(), "| stripe:", stripe.enabled(), "| subscription required:", users.subRequired()); }
  cal.start();
  const loaded = hist.load();
  console.log("history from disk:", loaded);
  // Download the crypto history once, right after the app starts, and keep it in memory until the app closes. If a download is cut short
  // (for example Kalshi answers "too many requests"), try again until it completes.
  const loadHistory = async () => { if (hist.downloadsPaused("crypto")) { setTimeout(loadHistory, 60000); return; } await hist.run(); if (!hist.state.finished) setTimeout(loadHistory, 60000); };
  setTimeout(loadHistory, 3000);
  timingCheck();
  // sports is paused for now; set SPORTS_ON=1 on Railway to bring back its history download
  if (process.env.SPORTS_ON === "1") { sports.load(); setTimeout(() => { sports.run(365).catch(() => {}); setInterval(() => { sports.run(365).catch(() => {}); }, 24 * 3600 * 1000); }, 120000); }
  hist.loadDeep(); hist.loadRecentBtc(); hist.loadBrti(); setInterval(() => { hist.saveBrti(); if (biasEma !== null) hist.setBtcBias(biasEma); }, 60000); startFeed(); startBrti(); accountLoop(); botLoop(); pastLoop(); crawlLoop(); btcLoop(); btcMarketLoop(); crypto15Loop(); for (const a of ALT) { coinLoop(a); hist.loadDeepFor(a); } seedTrace();
  // Ethereum and Solana get the same history as Bitcoin (60 days of every market + a year sampled), downloaded once and saved in DATA_DIR. After Bitcoin has loaded, one coin at a time
  // (to stay inside Kalshi's rate limit); then every hour the new markets are added, and once a day the new days of the year.
  const keeper = async () => { for (const c of ["BTC", ...ALT]) { try { await (c === "BTC" ? hist.keepBtc() : hist.keepCoin(c)); } catch (e) { console.error("keeper", c, e.message || e); } } };
  setInterval(() => { for (const c of lives.values()) c.tick().catch(() => {}); }, 15000);
  setTimeout(() => { streakTick().catch(() => {}); setInterval(() => streakTick().catch(() => {}), 30000); }, 20000); // keep the newest 15-minute results fresh (for streak bets) and send streak alerts
  setInterval(() => { for (const c of lives.values()) c.warm().catch(() => {}); }, 5000); // armed accounts: keep balance/open money fresh in memory and the Kalshi connection warm // finish "end session" requests once the open trade has settled
  const startKeeper = () => { if (!hist.state.finished && hist.state.status !== "done") return setTimeout(startKeeper, 30000); const nextRun = () => { const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date()), g = (t) => Number((f.find((x) => x.type === t) || {}).value) % 24, sec = g("hour") * 3600 + g("minute") * 60 + g("second"); let d = 23 * 3600 - sec; if (d <= 5) d += 86400; return d * 1000; }; // daily at 11 pm Eastern, while most people sleep
    const sched = () => { const t = setTimeout(() => { keeper().catch(() => {}); sched(); }, nextRun()); if (t.unref) t.unref(); }; sched(); };
  setTimeout(startKeeper, 20000);
  setTimeout(alertLoop, 30000);
  { const cl = ["BTC", ...ALT].filter((c) => hist.COINS[c] && /^[A-Z]+-USD$/.test(hist.COINS[c].product || "")); screener.start({ products: Object.fromEntries(cl.map((c) => [c, hist.COINS[c].product])), series: Object.fromEntries(cl.map((c) => [c, hist.COINS[c].series])), samples: (c) => hist.samplesFor(c), notify: (sg) => ownerTg(sg._reader ? sg.text : screener.message(sg)), mute: (sg) => reader.muted(sg.tf) }); reader.start(); }
  setTimeout(() => { inboxReset(); deployNote(); }, 15000);
  tgDailyTimer();
  tg.poll();
  // Every day just after midnight (US Eastern, same day boundary as the P/L tiles) look for the new day's markets and add them to the year of history for all three coins.
  const midnightKeeper = () => { const D = 86400000, n = Date.now(), nxt = Math.ceil((n - 5 * 3600000) / D) * D + 5 * 3600000 + 60000; setTimeout(() => { try { hist.forceDeepCheck(); } catch {} keeper(); midnightKeeper(); }, Math.max(60000, nxt - n)); };
  midnightKeeper();
}

function liveEst7() {
  const dir = LIVE_DIR(), out = [];
  let files = []; try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch {}
  for (const f of files) {
    const uid = f.slice(0, -5); if (!users.isOwner(uid)) continue;
    const S = loadLive(path.join(dir, f)); if (!(S.botIds || []).length) continue;
    const skipC = new Set(S.skipCoins || []), skipH = new Set(S.skipHours || []), per = Math.max(1, S.perBetCap || 2);
    const set = { perBet: per, dailyStop: S.dailyLossLimit || 0, profitStop: S.profitOn ? S.profitGoal || 0 : 0, skipCoins: [...skipC], skipHours: [...skipH], armed: !!S.armed, bots: S.botIds.length };
    const rows = [];
    for (const id of S.botIds) {
      try {
        const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : (bots[id] || { state: {} }).state.cfg, coin = assetFor(id), name = pr ? pr.label : sv ? sv.name : id.slice(0, 8);
        if (!cfg || !(cfg.kinds || []).length) { rows.push({ bot: name, err: "no rules" }); continue; }
        if (skipC.has(coin)) { rows.push({ bot: name, coin, skipped: "coin skipped in live settings" }); continue; }
        if (cfg.kinds.includes("learner")) { rows.push({ bot: name, coin, err: "learner not tested" }); continue; }
        const smp = samplesWith(coin), r = { bot: name, coin };
        for (const d of [365, 90, 30]) {
          const o = { ...cfg, coin, days: d, amount: 10000, sizeMode: "fixed", fixed: per, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: set.dailyStop, profitUsd: set.profitStop, skipDay: skipH.size ? (c) => skipH.has(hourET(c * 1000)) : undefined };
          const b = backtest(smp, o); r["d" + d] = { n: b.trades, win: Math.round((b.winRate || 0) * 1000) / 10, usd: Math.round(b.pnl), dd: Math.round((b.maxDrawdown || 0) * 1000) / 10 };
        }
        rows.push(r);
      } catch (e) { rows.push({ bot: id, err: String(e.message || e).slice(0, 80) }); }
    }
    out.push({ uid: uid.slice(0, 6), set, rows });
  }
  return out;
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "live-est-v7.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; for (const o of liveEst7()) { console.log("LIVE-EST7-SET " + JSON.stringify(o.set)); for (const r of o.rows) console.log("LIVE-EST7 " + JSON.stringify(r)); } console.log("LIVE-EST7-DONE"); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("LIVE-EST7 failed " + e.message); } }, 90000); if (t.unref) t.unref(); }

function bestTen8() {
  const seen = new Set(), list = [];
  const add = (name, cfg, coin) => { if (!cfg || !(cfg.kinds || []).length || cfg.kinds.includes("learner")) return; const c = hist.coinOk(coin) ? coin : "BTC", key = JSON.stringify([c, cfg.kinds, cfg.minutes, cfg.kp, cfg.sides, cfg.sizeMode, cfg.fixed, cfg.pct, cfg.maxBet, cfg.stack, cfg.sl, cfg.tp, cfg.combo]); if (seen.has(key) || list.length >= 300) return; seen.add(key); list.push({ name, cfg, coin: c }); };
  for (const [k, pr] of Object.entries(botmod.PRESETS)) add(pr.label, pr.cfg, pr.asset || assetFor(k));
  for (const m of saved) add("saved " + m.name, m.tester, (m.tester || {}).coin);
  const out = [];
  for (const x of list) {
    try {
      const smp = samplesWith(x.coin), r = { bot: x.name, coin: x.coin };
      for (const d of [365, 180, 90, 30]) {
        const b = backtest(smp, { ...x.cfg, coin: x.coin, days: d, amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 });
        r["d" + d] = { n: b.trades, win: Math.round((b.winRate || 0) * 1000) / 10, usd: Math.round(b.pnl), ddUsd: Math.round((b.maxDrawdown || 0) * 10000) };
      }
      if (r.d365.n >= 30) out.push(r);
    } catch {}
  }
  return out;
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "best-ten-v8.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; for (const r of bestTen8()) console.log("BEST10 " + JSON.stringify(r)); console.log("BEST10-DONE"); fs.writeFileSync(flag, new Date().toISOString()); } catch (e) { console.log("BEST10 failed " + e.message); } }, 90000); if (t.unref) t.unref(); }

{ const t = setTimeout(() => { try { const rows = Object.entries(shares).map(([uid, box]) => ({ to: users.usernameOf(uid) || "(no username)", n: box.length, items: box.map((x) => ({ by: x.by, name: x.name, ageMin: Math.round((Date.now() - x.t) / 60000) })) })); console.log("SHARES-NOW " + JSON.stringify({ boxes: rows.length, rows })); } catch (e) { console.log("SHARES-NOW failed " + e.message); } }, 60000); if (t.unref) t.unref(); }

function slipReport9() {
  const since = Date.now() - 36 * 3600000, own = users.allUserIds().find((u) => users.isOwner(u)), rows = [];
  try { for (const ln of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (!ln) continue; try { const r = JSON.parse(ln); if (r.uid === own && r.t >= since && r.bot) rows.push(r); } catch {} } } catch {}
  const fl = rows.filter((r) => Number(r.filled) > 0 && r.cost > 0 && Number.isFinite(r.saw)), by = {}, hist = { le0: 0, s1_2: 0, s3_5: 0, s6_9: 0, gt9: 0 };
  let n = 0, c = 0, sum = 0, dollars = 0, mx = -99;
  for (const r of fl) { const sl = r.cost / r.filled - r.saw, cc = (r.ticker.match(/^KX([A-Z]+?)(15M|D)/) || [])[1] || "?"; n++; c += r.filled; sum += sl * r.filled; dollars += (sl * r.filled) / 100; if (sl > mx) mx = sl; const b = (by[cc] ||= { orders: 0, contracts: 0, sum: 0 }); b.orders++; b.contracts += r.filled; b.sum += sl * r.filled; if (sl <= 0.5) hist.le0++; else if (sl <= 2.5) hist.s1_2++; else if (sl <= 5.5) hist.s3_5++; else if (sl <= 9.5) hist.s6_9++; else hist.gt9++; }
  let skips = 0, moved = 0; try { for (const ln of fs.readFileSync(SKIPS(), "utf8").split("\n")) { if (!ln) continue; try { const r = JSON.parse(ln); if (r.uid === own && r.t >= since) { skips++; if (/price moved/.test(r.skipped || "")) moved++; } } catch {} } } catch {}
  const limits = fl.map((r) => r.limit - r.saw).filter(Number.isFinite), lim = limits.length ? Math.round((limits.reduce((a, x) => a + x, 0) / limits.length) * 10) / 10 : null;
  return { hours: 36, orders: rows.length, filledOrders: n, contracts: c, avgSlipCents: c ? Math.round((sum / c) * 100) / 100 : null, maxSlipCents: n ? Math.round(mx * 10) / 10 : null, totalExtraCostUsd: Math.round(dollars * 100) / 100, allowanceAvgCents: lim, hist, byCoin: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { orders: v.orders, contracts: v.contracts, avg: Math.round((v.sum / v.contracts) * 100) / 100 }])), skippedOrders: skips, skippedPriceMoved: moved };
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "slip-report-v9.done"); const t = setTimeout(() => { try { console.log("SLIP-REPORT " + JSON.stringify(slipReport9())); } catch (e) { console.log("SLIP-REPORT failed " + e.message); } }, 60000); if (t.unref) t.unref(); }

function missReport10() {
  const since = Date.now() - 36 * 3600000, own = users.allUserIds().find((u) => users.isOwner(u)), rows = [];
  try { for (const ln of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (!ln) continue; try { const r = JSON.parse(ln); if (r.uid === own && r.t >= since && r.bot) rows.push(r); } catch {} } } catch {}
  const cnt = (f) => rows.reduce((o, r) => { const k = f(r); o[k] = (o[k] || 0) + 1; return o; }, {}), nf = rows.filter((r) => !(Number(r.filled) > 0));
  const bucket = (p) => (p == null ? "?" : p < 40 ? "<40" : p < 60 ? "40-59" : p < 80 ? "60-79" : p < 90 ? "80-89" : p < 95 ? "90-94" : "95+");
  const coin = (r) => (String(r.ticker || "").match(/^KX([A-Z]+?)(15M|D)/) || [])[1] || "?";
  const rate = (f) => { const o = {}; for (const r of rows) { const k = f(r); const b = (o[k] ||= { n: 0, filled: 0 }); b.n++; if (Number(r.filled) > 0) b.filled++; } return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.n + ":" + Math.round((v.filled / v.n) * 100) + "%"])); };
  const why = cnt.call(null, () => 0), w = {}; for (const r of nf) { const k = r.miss ? (/moved up/.test(r.miss.why || "") ? "price moved up past allowance" : /no offers/.test(r.miss.why || "") ? "no offers" : /vanished|too small/.test(r.miss.why || "") ? "offer vanished/too small" : r.miss.why || r.miss.err || "other") : (r.status || "no miss info"); w[k] = (w[k] || 0) + 1; }
  const ms = rows.filter((r) => Number.isFinite(r.orderMs)).map((r) => r.orderMs).sort((a, b) => a - b), pm = rows.filter((r) => Number.isFinite(r.prepMs)).map((r) => r.prepMs).sort((a, b) => a - b), q = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : null);
  const moves = nf.filter((r) => r.miss && r.miss.now != null).map((r) => r.miss.now - r.miss.saw), avgMove = moves.length ? Math.round((moves.reduce((a, x) => a + x, 0) / moves.length) * 10) / 10 : null;
  const dup = {}; for (const r of rows) { const k = r.ticker + "|" + r.bot; dup[k] = (dup[k] || 0) + 1; }
  const retried = rows.filter((r) => r.retried).length, rescued = rows.filter((r) => r.retried && r.filled > 0).length;
  const missSizes = nf.filter((r) => r.miss && r.miss.size != null).map((r) => r.miss.size);
  const hr = (t) => new Date(t - 5 * 3600000).getUTCHours();
  return { orders: rows.length, status: cnt((r) => r.status || "?"), why: w, fillRateByPrice: rate((r) => bucket(r.saw)), fillRateByCoin: rate(coin), fillRateByBot: rate((r) => String(r.bot).slice(0, 14)), fillRateBySide: rate((r) => r.side), orderMs: { p50: q(ms, 0.5), p90: q(ms, 0.9) }, prepMs: { p50: q(pm, 0.5), p90: q(pm, 0.9) }, avgAskMoveWhenMissed: avgMove, retried, rescued, sameMarketSameBotRepeats: Object.values(dup).filter((x) => x > 1).length, missSizeMedian: missSizes.length ? missSizes.sort((a, b) => a - b)[Math.floor(missSizes.length / 2)] : null, missesByHourET: cnt.call(null, () => 0) && nf.reduce((o, r) => { const h = hr(r.t); o[h] = (o[h] || 0) + 1; return o; }, {}), sample: nf.slice(0, 6).map((r) => ({ c: coin(r), side: r.side, saw: r.saw, limit: r.limit, miss: r.miss ? { now: r.miss.now, why: r.miss.why, size: r.miss.size, retry: r.miss.retry } : null, status: r.status })) };
}
{ const t = setTimeout(() => { try { console.log("MISS-REPORT " + JSON.stringify(missReport10())); } catch (e) { console.log("MISS-REPORT failed " + e.message); } }, 60000); if (t.unref) t.unref(); }
{ const t = setTimeout(() => { try { const ids = ["smxgv7cs76l1", "smxgzh517egs", "smxgvj0dipem", "smxgv0qx1l12"]; console.log("BOT-NAMES " + JSON.stringify(ids.map((id) => { const m = saved.find((x) => x.id === id); return m ? { id, name: m.name, owner: users.isOwner(m.uid) ? "owner" : m.uid ? "other user" : "legacy owner", coin: (m.tester || {}).coin, kinds: (m.tester || {}).kinds, minutes: (m.tester || {}).minutes, created: new Date(m.created).toISOString() } : { id, missing: true }; }))); } catch (e) { console.log("BOT-NAMES failed " + e.message); } }, 45000); if (t.unref) t.unref(); }

function realityCheck11() {
  const own = users.allUserIds().find((u) => users.isOwner(u)), S = loadLive(path.join(LIVE_DIR(), own + ".json")), since = Date.now() - 72 * 3600000, fee = (c) => strat.feeC(c), out = [], rows = [];
  try { for (const ln of fs.readFileSync(LEDGER(), "utf8").split("\n")) { if (!ln) continue; try { const r = JSON.parse(ln); if (r.uid === own && r.t >= since && r.bot) rows.push(r); } catch {} } } catch {}
  for (const id of S.botIds || []) {
    try {
      const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], cfg = pr ? pr.cfg : sv ? sv.tester : null, coin = assetFor(id), name = pr ? pr.label : sv ? sv.name : id; if (!cfg || cfg.kinds.includes("learner")) continue;
      const smp = samplesWith(coin), base = { ...cfg, coin, amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 };
      const b = backtest(smp, { ...base, days: 365 }), b3 = backtest(smp, { ...base, days: 3 }), win = (b.winRate || 0) * 100, ae = b.avgEntry;
      const mine = rows.filter((r) => r.bot === id), priced = mine.filter((r) => r.saw >= 60), fills = mine.filter((r) => Number(r.filled) > 0 && r.cost > 0), ct = fills.reduce((a, r) => a + r.filled, 0), paid = ct ? fills.reduce((a, r) => a + r.cost, 0) / ct : null, allIn = paid == null ? null : paid + fee(Math.round(paid));
      const edgeBt = ae == null ? null : Math.round((win - ae) * 10) / 10, edgeLive = allIn == null ? null : Math.round((win - allIn) * 10) / 10;
      out.push({ bot: name, coin, bt: { trades365: b.trades, perDay: Math.round((b.trades / 365) * 100) / 100, win: Math.round(win * 10) / 10, avgEntryAllIn: ae == null ? null : Math.round(ae * 10) / 10, edgeCents: edgeBt, last3dTrades: b3.trades }, live72h: { orders: mine.length, pricedOrders60plus: priced.length, fills: fills.length, contracts: ct, avgPaid: paid == null ? null : Math.round(paid * 10) / 10, avgPaidAllIn: allIn == null ? null : Math.round(allIn * 10) / 10, fillRateAll: mine.length ? Math.round((fills.length / mine.length) * 100) : null, fillRatePriced: priced.length ? Math.round((priced.filter((r) => Number(r.filled) > 0).length / priced.length) * 100) : null }, edgeAtLivePrices: edgeLive });
    } catch (e) { out.push({ bot: id, err: String(e.message || e).slice(0, 80) }); }
  }
  return out;
}
{ const t = setTimeout(() => { try { for (const r of realityCheck11()) console.log("REALITY " + JSON.stringify(r)); console.log("REALITY-DONE"); } catch (e) { console.log("REALITY failed " + e.message); } }, 70000); if (t.unref) t.unref(); }

// Daily snapshot of each followed bot's real-money results (running totals), so win rate can be checked once a bot has about 100 real bets.
async function botDayLog() {
  const own = users.allUserIds().find((u) => users.isOwner(u)); if (!own) return;
  const S = loadLive(path.join(LIVE_DIR(), own + ".json")); let by = {};
  await bybotH({ uid: own }, { json: (o) => { by = o.bots || {}; } });
  const day = new Date().toISOString().slice(0, 10), rows = [];
  for (const id of S.botIds || []) {
    const x = by[id]; if (!x) continue; const sv = saved.find((m) => m.id === id), pr = botmod.PRESETS[id], name = pr ? pr.label : sv ? sv.name : id;
    const r = { day, bot: name, bets: x.n || 0, wins: x.wins || 0, winPct: x.n ? Math.round(x.wins / x.n * 1000) / 10 : null, pnl: x.pnl || 0, orders: x.orders || 0, missed: x.missed || 0, entry: x.entry ?? null };
    rows.push(r); console.log("BOTDAY " + JSON.stringify(r) + (r.bets >= 100 ? " REACHED-100" : ""));
  }
  try { fs.appendFileSync(path.join(process.env.DATA_DIR || "./data", "bot-day-log.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); } catch {}
}
{ const t = setTimeout(() => { botDayLog().catch((e) => console.log("BOTDAY failed " + e.message)); const iv = setInterval(() => botDayLog().catch(() => {}), 24 * 3600 * 1000); if (iv.unref) iv.unref(); }, 150000); if (t.unref) t.unref(); }

// Long-shot study: do cheap contracts (2-30¢) win more often than their price says? Win rate vs price, after the fee and 1¢ slippage, by minutes left,
// by coin, and for the older vs newer half of history. Logged once as LONGSHOT rows.
function longshot12() {
  const BK = [[2, 5], [5, 10], [10, 15], [15, 20], [20, 30]], KS = [2, 4, 7, 10, 13], coins = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"], slip = 1, out = [];
  const mk = () => BK.map(() => ({ n: 0, w: 0, pnl: 0, cost: 0 })), add = (a, bi, win, c) => { const x = a[bi]; x.n++; if (win) x.w++; x.pnl += (win ? 100 : 0) - (c + strat.feeC(c)); x.cost += c; };
  const fin = (a) => a.map((x, i) => ({ px: BK[i].join("-"), n: x.n, win: x.n ? Math.round((x.w / x.n) * 1000) / 10 : null, avgCost: x.n ? Math.round((x.cost / x.n) * 10) / 10 : null, evC: x.n ? Math.round((x.pnl / x.n) * 100) / 100 : null }));
  const all = {}, byCoin = {}, half = {};
  for (const coin of coins) {
    let smp = []; try { smp = samplesWith(coin) || []; } catch {} if (!smp.length) continue;
    const ts = smp.map((s) => s.close).sort((a, b) => a - b), mid = ts[Math.floor(ts.length / 2)];
    for (const s of smp) for (const k of KS) {
      const y = s.p[k]; if (y === hist.MISSING || y == null || y <= 0 || y >= 100) continue;
      for (const side of ["yes", "no"]) {
        const sp = side === "yes" ? y : 100 - y, c = sp + slip, bi = BK.findIndex(([lo, hi]) => sp >= lo && sp < hi); if (bi < 0) continue;
        const win = side === "yes" ? s.won : !s.won;
        add((all[k] ||= mk()), bi, win, c); if (k === 10) { add((byCoin[coin] ||= mk()), bi, win, c); } add((half[(s.close < mid ? "old" : "new") + k] ||= mk()), bi, win, c);
      }
    }
  }
  for (const k of KS) out.push({ k, all: fin(all[k] || mk()), old: fin(half["old" + k] || mk()), new: fin(half["new" + k] || mk()) });
  for (const c of Object.keys(byCoin)) out.push({ coin: c, k10: fin(byCoin[c]) });
  return out;
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "longshot-v12.done"); const t = setTimeout(() => { try { if (fs.existsSync(flag)) return; for (const r of longshot12()) console.log("LONGSHOT " + JSON.stringify(r)); console.log("LONGSHOT-DONE"); fs.writeFileSync(flag, "1"); } catch (e) { console.log("LONGSHOT failed " + e.message); } }, 90000); if (t.unref) t.unref(); }

// Long-shot signal sweep: every signal kind restricted to cheap entries (5-40¢ on the side it buys), plus the cheap+momentum kind, on all six coins.
// A rule only counts if it makes money over the year, the last 180 days AND the older half (182 days ending 182 days ago). Logged as LS-SWEEP rows.
async function longshotSweep13() {
  const t0 = Date.now(), DAY = 86400000, coins = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"], mins = [2, 3, 4, 5, 6, 8, 10, 12], cands = [];
  const sig = Object.keys(KINDS).filter((k) => !["learner", "flip", "combo", "longshot", "favorite", "cheap", "dip", "panic", "trend", "gap"].includes(k) && !(KINDS[k] && KINDS[k].admin) && DEF[k]);
  const bands = [[5, 20], [10, 35], [5, 40]];
  for (const coin of coins) {
    for (const k of sig) for (const [lo, hi] of bands) for (const m of mins) cands.push({ name: `${k} ${lo}-${hi}¢ ${m}m`, coin, cfg: { kinds: [k], minutes: [m], kp: { [k]: { ...DEF[k], lo, hi } }, sides: "both" } });
    for (const hi of [25, 40]) for (const mom of [1, 2, 3]) for (const near of [1.5, 3]) for (const m of mins) cands.push({ name: `cheap+mom hi${hi} mom${mom} near${near} ${m}m`, coin, cfg: { kinds: ["cheap"], minutes: [m], kp: { cheap: { ...DEF.cheap, hi, mom, near } }, sides: "both" } });
  }
  const run = (smp, x, days, endAgo) => { const b = backtest(smp, { ...x.cfg, coin: x.coin, days, now: Date.now() - (endAgo || 0) * DAY, amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }); return { n: b.trades, win: Math.round((b.winRate || 0) * 1000) / 10, usd: Math.round(b.pnl), entry: b.avgEntry == null ? null : Math.round(b.avgEntry * 10) / 10 }; };
  const cache = {}, rows = []; let done = 0, pos365 = 0, capped = false;
  for (const x of cands) {
    if (Date.now() - t0 > 12 * 60000) { capped = true; break; }
    try {
      const smp = cache[x.coin] || (cache[x.coin] = samplesWith(x.coin)), a = run(smp, x, 365);
      if (a.n >= 60 && a.usd > 0) { pos365++; const b = run(smp, x, 180), o = run(smp, x, 182, 182); if (b.usd > 0 && o.usd > 0 && b.n >= 25 && o.n >= 25) rows.push({ name: x.name, coin: x.coin, d365: a, d180: b, older: o, worst: Math.min(b.usd, o.usd) }); }
    } catch {}
    done++; if (done % 3 === 0) await new Promise((r) => setImmediate(r));
  }
  rows.sort((p, q) => q.worst - p.worst);
  console.log("LS-SWEEP " + JSON.stringify({ tested: done, of: cands.length, capped, secs: Math.round((Date.now() - t0) / 1000), positiveYear: pos365, positiveBothHalves: rows.length }));
  for (const r of rows.slice(0, 25)) console.log("LS-SWEEP-ROW " + JSON.stringify(r));
  console.log("LS-SWEEP-DONE");
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "ls-sweep-v13.done"); const t = setTimeout(() => { if (fs.existsSync(flag)) return; try { fs.writeFileSync(flag, "1"); } catch {} longshotSweep13().catch((e) => console.log("LS-SWEEP failed " + e.message)); }, 100000); if (t.unref) t.unref(); }

// Trend scalp sweep: enter only when several trend signals agree on a side ("congruency"), then sell after a small gain (take profit) instead of holding to the end,
// optionally with a stop. Tests singles vs 2- and 3-signal agreement, on all six coins, and checks the year, the last 180 days and the older half. Logged as SCALP rows.
async function scalpSweep14() {
  const t0 = Date.now(), DAY = 86400000, coins = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"], base = ["trend", "adx", "macd", "macross", "breakout", "struct", "rsi"].filter((k) => KINDS[k] && DEF[k]), cands = [];
  const subs = []; for (let i = 0; i < base.length; i++) { subs.push([base[i]]); for (let j = i + 1; j < base.length; j++) { subs.push([base[i], base[j]]); for (let l = j + 1; l < base.length; l++) subs.push([base[i], base[j], base[l]]); } }
  for (const coin of coins) for (const ks of subs) for (const tp of [3, 5, 8]) for (const sl of [0, 10]) for (const m of [5, 8, 11]) cands.push({ coin, ks, tp, sl, m });
  const run = (smp, x, days, endAgo) => { const o = { coin: x.coin, minutes: [x.m], sides: "both", tp: x.tp, sl: x.sl, days, now: Date.now() - (endAgo || 0) * DAY, amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }; if (x.ks.length === 1) { o.kinds = x.ks; o.kp = { [x.ks[0]]: { ...DEF[x.ks[0]] } }; } else { o.kinds = []; o.combo = { on: true, kinds: x.ks }; o.kp = Object.fromEntries(x.ks.map((k) => [k, { ...DEF[k] }])); } const b = backtest(smp, o); return { n: b.trades, win: Math.round((b.winRate || 0) * 1000) / 10, usd: Math.round(b.pnl), entry: b.avgEntry == null ? null : Math.round(b.avgEntry * 10) / 10 }; };
  const cache = {}, rows = [], agg = {}; let done = 0, capped = false;
  for (const x of cands) {
    if (Date.now() - t0 > 13 * 60000) { capped = true; break; }
    try {
      const smp = cache[x.coin] || (cache[x.coin] = samplesWith(x.coin)), a = run(smp, x, 365);
      const g = (agg[x.ks.length + "k tp" + x.tp] ||= { tested: 0, enough: 0, pos: 0, usd: 0, risked: 0 }); g.tested++;
      if (a.n >= 100) { g.enough++; g.usd += a.usd; g.risked += a.n * 5; if (a.usd > 0) g.pos++; }
      if (a.n >= 100 && a.usd > 0) { const b = run(smp, x, 180), o2 = run(smp, x, 182, 182); if (b.usd > 0 && o2.usd > 0 && b.n >= 40 && o2.n >= 40) rows.push({ name: x.ks.join("+") + " tp" + x.tp + (x.sl ? " sl" + x.sl : "") + " " + x.m + "m", coin: x.coin, d365: a, d180: b, older: o2, worst: Math.min(b.usd, o2.usd) }); }
    } catch {}
    done++; if (done % 3 === 0) await new Promise((r) => setImmediate(r));
  }
  rows.sort((p, q) => q.worst - p.worst);
  console.log("SCALP " + JSON.stringify({ tested: done, of: cands.length, capped, secs: Math.round((Date.now() - t0) / 1000), holdsAll: rows.length }));
  console.log("SCALP-AGG " + JSON.stringify(Object.fromEntries(Object.entries(agg).map(([k, g]) => [k, { tested: g.tested, enough: g.enough, posYear: g.pos, roiPct: g.risked ? Math.round((g.usd / g.risked) * 1000) / 10 : null }]))));
  for (const r of rows.slice(0, 20)) console.log("SCALP-ROW " + JSON.stringify(r));
  console.log("SCALP-DONE");
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "scalp-v14.done"); const t = setTimeout(() => { if (fs.existsSync(flag)) return; try { fs.writeFileSync(flag, "1"); } catch {} scalpSweep14().catch((e) => console.log("SCALP failed " + e.message)); }, 100000); if (t.unref) t.unref(); }

// Combo quote logger (admin, never accepts a quote): every few minutes, asks Kalshi's market makers for a price on a two-leg combo of the two likeliest 15-minute outcomes,
// then logs what they offered next to the legs' prices multiplied. Result: the real extra charge on combos and how often anyone answers. Logged as COMBO-COLL / COMBO-QUOTE.
async function comboQuoteLog15() {
  const own = users.allUserIds().find((u) => users.isOwner(u)); const key = own && users.getKalshiKey(own); if (!key) { console.log("COMBO-QUOTE no owner Kalshi key"); return; }
  const send = (m, p, b) => kalshiSend(m, p, b, { id: key.id, pem: key.pem }), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), short = (x, n = 300) => String(x && x.message ? x.message : typeof x === "string" ? x : JSON.stringify(x)).slice(0, n);
  let coll = null;
  for (let attempt = 0; attempt < 3 && !coll; attempt++) {
    try {
      const j = await send("GET", "/multivariate_event_collections?limit=200"), list = j.multivariate_contracts || j.collections || j.multivariate_event_collections || [];
      const info = list.filter((c) => /^KXMVECROSSCATEGORY/.test(c.collection_ticker || c.ticker || "")).map((c) => { const t = JSON.stringify(c); return { t: c.collection_ticker || c.ticker, misses: c.allowed_leg_misses, has15M: /15M/.test(t), btc15: /KXBTC15M/.test(t), sol15: /KXSOL15M/.test(t), len: t.length }; });
      console.log("COMBO-COLL " + JSON.stringify({ n: list.length, cross: info }));
      // the plain cross-category collection where every leg must win
      const pick = list.find((c) => /^KXMVECROSSCATEGORY(-SHARD\d+)?-R$/.test(c.collection_ticker || c.ticker || "") && Number(c.allowed_leg_misses || 0) === 0 && /15M/.test(JSON.stringify(c)));
      if (pick) { coll = pick.collection_ticker || pick.ticker; console.log("COMBO-COLL pick " + coll); }
    } catch (e) { console.log("COMBO-COLL failed " + short(e)); await sleep(5000); }
  }
  if (!coll) { console.log("COMBO-QUOTE stopped: no collection with 15-minute crypto markets found"); return; }
  let day = new Date().toDateString(), today = 0, idle = 0;
  for (;;) {
    try {
      if (new Date().toDateString() !== day) { day = new Date().toDateString(); today = 0; }
      if (today >= 300) { await sleep(600000); continue; }
      const legs = ["BTC", "ETH", "SOL", "XRP", "DOGE"].map((c) => { const d = chartData(c, { trace: false }), m = d && d.market; if (!m || !(m.secondsLeft >= 75) || m.yes == null || m.no == null) return null; const side = m.yes >= m.no ? "yes" : "no"; return { coin: c, ticker: m.ticker, side, px: side === "yes" ? m.yes : m.no, secs: m.secondsLeft }; }).filter((x) => x && x.px >= 80).sort((a, b) => b.px - a.px).slice(0, 2);
      idle++; if (idle % 10 === 1 && legs.length < 2) console.log("COMBO-QUOTE idle: fewer than 2 markets at 80c+ with 75s+ left");
      if (legs.length === 2) {
        today++; const rec = { t: Date.now(), legs: legs.map((l) => l.coin + ":" + l.side + "@" + l.px), mult: Math.round(((legs[0].px * legs[1].px) / 100) * 10) / 10, secs: Math.min(legs[0].secs, legs[1].secs) };
        try {
          const sel = []; for (const l of legs) { const mk = ((await send("GET", "/markets/" + encodeURIComponent(l.ticker))).market || {}); sel.push({ market_ticker: l.ticker, event_ticker: mk.event_ticker, side: l.side }); }
          const cr = await send("POST", "/multivariate_event_collections/" + encodeURIComponent(coll), { selected_markets: sel, with_market_payload: false }); rec.combo = cr.market_ticker;
          let rfq = null; const tries = [{ market_ticker: cr.market_ticker, contracts_fp: "5.00", rest_remainder: false }, { market_ticker: cr.market_ticker, contracts: 5, rest_remainder: false }];
          for (const body of tries) { try { rfq = await send("POST", "/communications/rfqs", body); rec.rfqBody = Object.keys(body).join(","); break; } catch (e) { rec.rfqErr = short(e, 200); } }
          const id = rfq && (rfq.id || rfq.rfq_id || (rfq.rfq && rfq.rfq.id));
          if (id) {
            rec.rfq = String(id).slice(0, 12); const seen = new Map();
            for (let i = 0; i < 8; i++) { await sleep(1000); try { const q = await send("GET", "/communications/quotes?rfq_user_filter=self&rfq_id=" + encodeURIComponent(id)); for (const x of q.quotes || []) seen.set(x.id || x.quote_id || JSON.stringify(x), { yes_bid: x.yes_bid_dollars ?? x.yes_bid, no_bid: x.no_bid_dollars ?? x.no_bid }); if (seen.size) break; } catch (e) { rec.quoteErr = short(e, 160); break; } }
            rec.quotes = [...seen.values()].slice(0, 6); if (rec.quotes.length) { const nb = Math.max(...rec.quotes.map((q) => Number(q.no_bid || 0))); rec.askYesCents = nb > 0 ? Math.round((1 - nb) * 1000) / 10 : null; rec.extraPct = nb > 0 && rec.mult ? Math.round(((1 - nb) * 100 / rec.mult - 1) * 1000) / 10 : null; }
            try { await send("DELETE", "/communications/rfqs/" + encodeURIComponent(id)); } catch (e) { rec.delErr = short(e, 80); }
          }
        } catch (e) { rec.err = short(e, 260); }
        console.log("COMBO-QUOTE " + JSON.stringify(rec));
      }
    } catch (e) { console.log("COMBO-QUOTE loop error " + short(e)); }
    await sleep(90000);
  }
}
{ const t = setTimeout(() => { comboQuoteLog15().catch((e) => console.log("COMBO-QUOTE failed " + String(e.message || e).slice(0, 200))); }, 150000); if (t.unref) t.unref(); }

// Congruent-trend hold sweep: enter only when 1, 2 or 3 trend signals agree AND the side costs 70-90¢ (or 80-95¢), then hold to the end (no take-profit, no stop).
// Same three-window check as the other sweeps. Logged as HOLD rows.
async function holdSweep15() {
  const t0 = Date.now(), DAY = 86400000, coins = ["BTC", "ETH", "SOL", "XRP", "DOGE", "NEAR"], base = ["trend", "adx", "macd", "macross", "breakout", "struct", "rsi"].filter((k) => KINDS[k] && DEF[k]), cands = [], bands = [[70, 90], [80, 95]];
  const subs = []; for (let i = 0; i < base.length; i++) { subs.push([base[i]]); for (let j = i + 1; j < base.length; j++) { subs.push([base[i], base[j]]); for (let l = j + 1; l < base.length; l++) subs.push([base[i], base[j], base[l]]); } }
  for (const coin of coins) for (const ks of subs) for (const [lo, hi] of bands) for (const m of [3, 4, 5, 6, 8, 10]) cands.push({ coin, ks, lo, hi, m });
  const run = (smp, x, days, endAgo) => { const kp = Object.fromEntries(x.ks.map((k) => [k, { ...DEF[k], lo: x.lo, hi: x.hi }])), o = { coin: x.coin, minutes: [x.m], sides: "both", kp, days, now: Date.now() - (endAgo || 0) * DAY, amount: 10000, sizeMode: "fixed", fixed: 5, tpAbs: 0, flip: 0, dayStop: 0, ddStop: 0, lossUsd: 0, profitUsd: 0 }; if (x.ks.length === 1) o.kinds = x.ks; else { o.kinds = []; o.combo = { on: true, kinds: x.ks }; } const b = backtest(smp, o); return { n: b.trades, win: Math.round((b.winRate || 0) * 1000) / 10, usd: Math.round(b.pnl), entry: b.avgEntry == null ? null : Math.round(b.avgEntry * 10) / 10 }; };
  const cache = {}, rows = [], agg = {}; let done = 0, capped = false;
  for (const x of cands) {
    if (Date.now() - t0 > 13 * 60000) { capped = true; break; }
    try {
      const smp = cache[x.coin] || (cache[x.coin] = samplesWith(x.coin)), a = run(smp, x, 365);
      const g = (agg[x.ks.length + "k " + x.lo + "-" + x.hi] ||= { tested: 0, enough: 0, pos: 0, usd: 0, risked: 0 }); g.tested++;
      if (a.n >= 100) { g.enough++; g.usd += a.usd; g.risked += a.n * 5; if (a.usd > 0) g.pos++; }
      if (a.n >= 100 && a.usd > 0) { const b = run(smp, x, 180), o2 = run(smp, x, 182, 182); if (b.usd > 0 && o2.usd > 0 && b.n >= 40 && o2.n >= 40) rows.push({ name: x.ks.join("+") + " " + x.lo + "-" + x.hi + "¢ " + x.m + "m", coin: x.coin, d365: a, d180: b, older: o2, worst: Math.min(b.usd, o2.usd) }); }
    } catch {}
    done++; if (done % 3 === 0) await new Promise((r) => setImmediate(r));
  }
  rows.sort((p, q) => q.worst - p.worst);
  console.log("HOLD " + JSON.stringify({ tested: done, of: cands.length, capped, secs: Math.round((Date.now() - t0) / 1000), holdsAll: rows.length }));
  console.log("HOLD-AGG " + JSON.stringify(Object.fromEntries(Object.entries(agg).map(([k, g]) => [k, { tested: g.tested, enough: g.enough, posYear: g.pos, roiPct: g.risked ? Math.round((g.usd / g.risked) * 1000) / 10 : null }]))));
  for (const r of rows.slice(0, 20)) console.log("HOLD-ROW " + JSON.stringify(r));
  console.log("HOLD-DONE");
}
{ const flag = path.join(process.env.DATA_DIR || "./data", "hold-v15b.done"); const t = setTimeout(() => { if (fs.existsSync(flag)) return; try { fs.writeFileSync(flag, "1"); } catch {} holdSweep15().catch((e) => console.log("HOLD failed " + e.message)); }, 110000); if (t.unref) t.unref(); }
