// Rain bot (weather side, admin only): Kalshi "Will it rain in <city> today?" markets (yes if the day's rain is above 0 inches).
// Once a day, at the chosen local hour, each city is priced from what the study learned: rain the model already saw today, and the rain it still expects.
// The learned chance comes from the saved study days (rain.json). A side is bought at its real ask only when the chance beats price plus fee by `edge` cents.
// Buy-only, immediate-or-cancel orders. Starts OFF with a small stake. Safety rails: stake, bets per day, money per day, daily loss stop.
import fs from "fs";
import path from "path";
import { feeC } from "./strategy.js";
import { RAIN_CITIES, loadRain } from "./rainbt.js";
import { localParts, dayCode } from "./weather.js";
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const UA = { "User-Agent": "KashCow/1.0 (rain bot)", Accept: "application/json" };
const FILE = () => path.join(process.env.DATA_DIR || "./data", "rainbot.json");
const RAIN_MM = 0.254, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fresh = () => ({ armed: false, hour: 8, edge: 12, minWin: 0.8, stake: 1, maxPer: 6, dayCap: 10, dayLoss: 5, minBin: 12, bets: [], events: [], last: {}, since: Date.now() });
export const loadRainBot = (file = FILE()) => { try { return { ...fresh(), ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch { return fresh(); } };
const sum = (a, f, t) => { let s = 0; for (let i = f; i < t; i++) if (a[i] != null) s += a[i]; return s; };
export const binOf = (rem) => (rem < 0.05 ? 0 : rem < 0.3 ? 1 : rem < 1 ? 2 : rem < 3 ? 3 : 4);
export function calibrate(H, hour) { // chance of rain by bin, from every saved day, at this entry hour (days already wet are priced separately)
  const t = {}; for (const c of RAIN_CITIES) for (const D of Object.values((H.days || {})[c[0]] || {})) { if (sum(D.ob, 0, hour) >= RAIN_MM) continue; const k = binOf(sum(D.fc, hour, 24)), x = (t[k] ||= { n: 0, w: 0 }); x.n++; x.w += D.won; } return t;
}
export function createRainBot({ api, onWin = () => {}, state = loadRainBot(), persist = (s) => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(s)); } catch {} }, now = () => Date.now(), getJson = async (u) => { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(u.split("?")[0].slice(-40) + " " + r.status); return r.json(); }, loadHist = loadRain, tell = () => {} }) {
  const S = state; if (!Array.isArray(S.bets)) S.bets = []; if (!Array.isArray(S.events)) S.events = [];
  const save = () => persist(S), ev = (msg) => { S.events.unshift({ t: now(), msg }); S.events.length = Math.min(S.events.length, 80); save(); };
  const cents = (d) => (d == null || d === "" ? null : Math.round(Number(d) * 100));
  const todayET = (ms = now()) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const spentToday = () => S.bets.filter((b) => b.status !== "error" && b.status !== "nofill" && todayET(b.t) === todayET()).reduce((a, b) => a + b.cost, 0);
  const betsToday = () => S.bets.filter((b) => b.filled > 0 && todayET(b.t) === todayET()).length;
  const lossToday = () => S.bets.filter((b) => b.status === "settled" && todayET(b.settledAt) === todayET() && b.pnl < 0).reduce((a, b) => a - b.pnl, 0);
  let busy = false, mk = null, fcCache = {}, calCache = {};
  async function markets() { if (mk && now() - mk.t < 50000) return mk.v; let j = null; try { j = await api.get("/markets?series_ticker=KXRAIN&status=open&limit=1000"); } catch {} if (!j || !Array.isArray(j.markets)) j = await getJson(`${BASE}/markets?series_ticker=KXRAIN&status=open&limit=1000`); mk = { t: now(), v: j.markets || [] }; return mk.v; }
  async function hourly(c) { const k = c[0]; if (fcCache[k] && now() - fcCache[k].t < 600000) return fcCache[k].v; const j = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${c[2]}&longitude=${c[3]}&hourly=precipitation&timezone=${encodeURIComponent(c[4])}&forecast_days=1`); const a = Array(24).fill(null); ((j.hourly && j.hourly.time) || []).forEach((s, i) => { const v = j.hourly.precipitation[i]; if (Number.isFinite(v)) a[Number(s.slice(11, 13))] = v; }); fcCache[k] = { t: now(), v: a }; return a; }
  const cal = (h) => { const k = h + ":" + Math.floor(now() / 3600000); if (!calCache[k]) { calCache = {}; calCache[k] = calibrate(loadHist(), h); } return calCache[k]; };
  async function look(c, all) { // one city: the chance of rain and the real prices, or a note saying why not
    const p = localParts(now(), c[4]), h = Math.floor(p.h);
    if (h < S.hour || h >= S.hour + 1) return { note: "waiting for " + S.hour + ":00 local" };
    const m = all.find((x) => x.ticker.startsWith("KXRAIN-" + dayCode(p) + "-") && x.ticker.endsWith("-" + c[0])); if (!m) return { note: "no market today" };
    const a = await hourly(c); if (a.slice(0, 24).every((v) => v == null)) return { note: "no rain data" };
    const wet = sum(a, 0, h) >= RAIN_MM; let q; if (wet) q = 0.99; else { const x = cal(h)[binOf(sum(a, h, 24))]; if (!x || x.n < S.minBin) return { note: "too little history for this case" }; q = (x.w + 0.5) / (x.n + 1); }
    const ya = cents(m.yes_ask_dollars), na = cents(m.no_ask_dollars); if (ya == null || na == null) return { note: "no price" };
    return { m, q, wet, ya, na, evY: 100 * q - ya - feeC(ya), evN: 100 * (1 - q) - na - feeC(na), close: Date.parse(m.close_time) || null };
  }
  async function order(m, side, ask, count, q, close) {
    const limit = Math.min(99, ask + 1), yesPrice = side === "yes" ? limit : 100 - limit;
    const body = { ticker: m.ticker, client_order_id: `kc_rain_${m.ticker}_${side}`.slice(0, 64), side: side === "yes" ? "bid" : "ask", count: String(count), price: (yesPrice / 100).toFixed(2), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross" };
    const rec = { t: now(), ticker: m.ticker, side, wanted: count, limit, saw: ask, p: Math.round(q * 1000) / 1000, close, filled: 0, cost: 0, status: "open" };
    try {
      const o = (await api.post("/portfolio/events/orders", body)) || {}, f = Number(o.fill_count) || 0, avg = Number(o.average_fill_price);
      rec.filled = f; rec.cost = f > 0 && Number.isFinite(avg) ? Math.round(f * (side === "yes" ? avg : 1 - avg) * 100) : 0; if (!(f > 0)) rec.status = "nofill";
      ev(`Rain ${side.toUpperCase()} ${m.ticker}: ${count} at up to ${limit}¢ (model ${Math.round(q * 100)}% rain) → ${f > 0 ? "filled " + f : "no fill"}.`);
      if (f > 0) { try { tell("trade", `🌧️ ${side.toUpperCase()} ${m.ticker.split("-").pop()} $${(rec.cost / 100).toFixed(2)}`); } catch {} }
    } catch (e) {
      const msg = String(e.message || e); rec.status = /HTTP 409/.test(msg) ? "duplicate" : "error"; rec.error = msg.slice(0, 140);
      if (/insufficient/i.test(msg)) { S.pauseUntil = now() + 600000; ev("Rain order failed: not enough cash on this balance. Pausing 10 minutes."); }
      else if (/HTTP 40[13]/.test(msg)) { S.armed = false; ev("Rain bot stopped: Kalshi refused the order (" + msg.slice(0, 80) + ")."); }
      else if (rec.status !== "duplicate") ev("Rain order failed: " + msg.slice(0, 120));
    }
    S.bets.unshift(rec); if (S.bets.length > 600) S.bets.length = 600; save(); return rec;
  }
  async function settleDue() {
    for (const b of S.bets) {
      if (b.status !== "open" || !b.close || now() < b.close + 60000) continue;
      try { const m = ((await api.get("/markets/" + encodeURIComponent(b.ticker))) || {}).market || {}, res = m.result;
        if (res === "yes" || res === "no") { const won = res === b.side, fee = Math.round(feeC(b.filled ? b.cost / b.filled : 50) * b.filled); b.status = "settled"; b.won = won; b.pnl = (won ? b.filled * 100 - b.cost : -b.cost) - fee; b.settledAt = now(); save();
          if (won && b.pnl > 0 && b.filled > 0) { try { onWin({ ticker: b.ticker, coin: "RAIN" + b.ticker.split("-").pop(), side: b.side, chance: 100 * b.p, cost: b.cost / 100, paid: b.filled }); } catch {} } }
        else if (now() > b.close + 3 * 86400000) { b.status = "unknown"; save(); } } catch {}
    }
  }
  async function tick() {
    if (busy) return; busy = true;
    try {
      await settleDue(); const all = await markets().catch(() => null); if (!all) return; const cands = [];
      for (const c of RAIN_CITIES) { if (Array.isArray(S.cities) && !S.cities.includes(c[0])) { delete S.last[c[0]]; continue; }
        try { const r = await look(c, all); if (r.note) { S.last[c[0]] = { name: c[1], note: r.note, t: now() }; continue; }
          const side = r.evY >= r.evN ? "yes" : "no", e = side === "yes" ? r.evY : r.evN, ask = side === "yes" ? r.ya : r.na, win = side === "yes" ? r.q : 1 - r.q;
          S.last[c[0]] = { name: c[1], p: Math.round(r.q * 100), side, edge: Math.round(e), ask, t: now() };
          if (e >= S.edge && e <= 40 && win >= S.minWin && ask <= 93 && ask >= 5 && !S.bets.some((b) => b.ticker === r.m.ticker && b.status !== "error" && b.status !== "nofill")) cands.push({ r, side, e, ask, win });
        } catch (e) { S.last[c[0]] = { name: c[1], note: "error: " + String(e.message || e).slice(0, 60), t: now() }; } await sleep(S.gapMs ?? 300); }
      cands.sort((a, b) => b.e - a.e);
      if (S.armed && !(S.pauseUntil && now() < S.pauseUntil)) for (const x of cands) {
        if (lossToday() >= S.dayLoss) { ev("Rain bot paused for today: daily loss limit reached."); break; }
        if (betsToday() >= S.maxPer) break; const c1 = x.ask + 1, count = Math.max(1, Math.floor((S.stake * 100) / c1));
        if (spentToday() + count * c1 > S.dayCap * 100) continue; await order(x.r.m, x.side, x.ask, count, x.side === "yes" ? x.r.q : 1 - x.r.q, x.r.close);
      }
      save();
    } finally { busy = false; }
  }
  function config(c) {
    const num = (x, lo, hi) => (Number.isFinite(Number(x)) ? Math.min(hi, Math.max(lo, Number(x))) : null);
    if (typeof c.armed === "boolean") { S.armed = c.armed; ev(c.armed ? "Rain bot turned ON." : "Rain bot turned OFF."); }
    for (const [k, lo, hi] of [["hour", 0, 20], ["edge", 3, 40], ["minWin", 0.5, 0.95], ["stake", 0.5, 25], ["maxPer", 1, 20], ["dayCap", 1, 200], ["dayLoss", 1, 100]]) { const v = num(c[k], lo, hi); if (v != null && c[k] !== "" && c[k] != null) S[k] = k === "hour" || k === "maxPer" ? Math.round(v) : v; }
    if (Array.isArray(c.cities)) S.cities = c.cities.filter((k) => RAIN_CITIES.some((r) => r[0] === k)); save(); return view();
  }
  function view() {
    const st = S.bets.filter((b) => b.status === "settled"), r2 = (x) => Math.round(x) / 100, pnl = st.reduce((a, b) => a + b.pnl, 0), td = st.filter((b) => todayET(b.settledAt) === todayET()).reduce((a, b) => a + b.pnl, 0);
    return { armed: S.armed, hour: S.hour, edge: S.edge, minWin: S.minWin, stake: S.stake, maxPer: S.maxPer, dayCap: S.dayCap, dayLoss: S.dayLoss, cities: S.cities || null, allCities: RAIN_CITIES.map((c) => ({ s: c[0], name: c[1] })), last: Object.values(S.last), open: r2(S.bets.filter((b) => b.status === "open").reduce((a, b) => a + b.cost, 0)), settled: st.length, wins: st.filter((b) => b.won).length, pnl: r2(pnl), today: r2(td), bets: S.bets.slice(0, 40), events: S.events.slice(0, 20) };
  }
  const settledRows = () => S.bets.filter((b) => b.status === "settled" && Number.isFinite(b.pnl)).map((b) => ({ last_updated_ts: new Date(b.settledAt).toISOString(), realized_pnl_dollars: b.pnl / 100, fees_paid_dollars: 0 }));
  const pnlToday = () => Math.round(S.bets.filter((b) => b.status === "settled" && todayET(b.settledAt) === todayET()).reduce((a, b) => a + b.pnl, 0)) / 100;
  let timer = null; const start = () => { if (timer) return; timer = setInterval(() => { tick().catch(() => {}); }, 240000); if (timer.unref) timer.unref(); setTimeout(() => tick().catch(() => {}), 5000).unref?.(); };
  return { state: S, tick, config, view, start, calibrate: cal, settledRows, pnlToday };
}
