// Weather backtester (admin only): downloads settled Kalshi daily-high markets with their hourly prices plus hourly temperatures,
// replays the weather bot's rule on them, and sweeps setting combinations to find the best ones.
// Prices: Kalshi hourly candles. Temperatures: Open-Meteo "previous runs" (what the model said a day ahead, and the model's own readings for hours already past).
import fs from "fs";
import path from "path";
import { feeC } from "./strategy.js";
import { CITIES, CITIES_LOW, bracketOf, bracketProb, modelFor, localParts } from "./weather.js";
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const UA = { "User-Agent": "KashCow/1.0 (weather backtest)", Accept: "application/json" };
const DIR = () => path.join(process.env.DATA_DIR || "./data", "weatherhist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (x) => Math.round(x * 100) / 100;
const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
export function dayOfTicker(t) { const m = /-(\d{2})([A-Z]{3})(\d{2})-/.exec(t); return m ? `20${m[1]}-${String(MON[m[2]]).padStart(2, "0")}-${m[3]}` : null; }
const L2U = new Map();
export function localToUtc(y, m, d, h, tz) { // UTC ms of a local wall-clock time
  const key = y * 1e8 + m * 1e6 + d * 1e4 + h * 10 + tz; if (L2U.has(key)) return L2U.get(key);
  const target = Date.UTC(y, m - 1, d, h); let g = target;
  for (let i = 0; i < 3; i++) { const p = localParts(g, tz); g += target - Date.UTC(p.y, p.m - 1, p.d, Math.floor(p.h)); }
  L2U.set(key, g); return g;
}
const fileOf = (series) => path.join(DIR(), series + ".json");
export const loadHist = (series) => { try { return JSON.parse(fs.readFileSync(fileOf(series), "utf8")); } catch { return { series, days: {} }; } };
const saveHist = (h) => { try { fs.mkdirSync(DIR(), { recursive: true }); fs.writeFileSync(fileOf(h.series), JSON.stringify(h)); } catch {} };
export function histInfo(list = CITIES) {
  const out = {}; let total = 0;
  for (const c of list) { const h = loadHist(c[0]), ks = Object.keys(h.days).sort(); out[c[0]] = { name: c[1], days: ks.length, from: ks[0] || null, to: ks[ks.length - 1] || null }; total += ks.length; }
  return { cities: out, total };
}
async function getJson(url, tries = 5) {
  for (let i = 0; i < tries; i++) {
    let r; try { r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(25000) }); } catch (e) { if (i === tries - 1) throw e; await sleep(1500 * (i + 1)); continue; }
    if (r.status === 429) { await sleep(3000 * (i + 1)); continue; }
    if (!r.ok) throw new Error(url.split("?")[0].slice(-48) + " " + r.status);
    return r.json();
  }
  throw new Error("rate limited");
}
async function settledMarkets(series, sinceTs) {
  const out = new Map();
  for (const base of [`${BASE}/markets?series_ticker=${series}&status=settled&limit=1000&min_close_ts=${sinceTs}`, `${BASE}/historical/markets?series_ticker=${series}&limit=1000`]) {
    let cursor = ""; for (let pg = 0; pg < 12; pg++) {
      let j; try { j = await getJson(base + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")); } catch { break; }
      for (const m of j.markets || []) if (m.result && m.expiration_value != null && Date.parse(m.close_time) / 1000 >= sinceTs) out.set(m.ticker, m);
      cursor = j.cursor || ""; if (!cursor) break; await sleep(400);
    }
  }
  return [...out.values()];
}
async function candles(series, m, hist) {
  const close = Math.floor(Date.parse(m.close_time) / 1000), start = close - 36 * 3600, q = `start_ts=${start}&end_ts=${close}&period_interval=60`;
  const urls = hist ? [`${BASE}/historical/markets/${encodeURIComponent(m.ticker)}/candlesticks?${q}`, `${BASE}/series/${series}/markets/${encodeURIComponent(m.ticker)}/candlesticks?${q}`] : [`${BASE}/series/${series}/markets/${encodeURIComponent(m.ticker)}/candlesticks?${q}`, `${BASE}/historical/markets/${encodeURIComponent(m.ticker)}/candlesticks?${q}`];
  for (const u of urls) { try { const j = await getJson(u, 4); const c = (j.candlesticks || []).map((x) => { const d = (o) => (o && o.close_dollars != null && o.close_dollars !== "" ? Math.round(Number(o.close_dollars) * 100) : null); return [x.end_period_ts, d(x.yes_bid), d(x.yes_ask)]; }).filter((x) => x[1] != null && x[2] != null); if (c.length) return c; } catch {} }
  return [];
}
async function temps(c, from, to, neg = false) { // {date: {obs:[24], fc:[24]}} in local hours
  const j = await getJson(`https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${c[2]}&longitude=${c[3]}&hourly=temperature_2m,temperature_2m_previous_day1&temperature_unit=fahrenheit&timezone=${encodeURIComponent(c[4])}&start_date=${from}&end_date=${to}`);
  const tm = (j.hourly && j.hourly.time) || [], a = j.hourly.temperature_2m || [], b = j.hourly.temperature_2m_previous_day1 || [], out = {};
  tm.forEach((s, i) => { const d = s.slice(0, 10), h = Number(s.slice(11, 13)); const o = (out[d] ||= { obs: Array(24).fill(null), fc: Array(24).fill(null) }); const sg = neg ? -1 : 1; o.obs[h] = Number.isFinite(a[i]) ? Math.round(sg * a[i] * 10) / 10 : null; o.fc[h] = Number.isFinite(b[i]) ? Math.round(sg * b[i] * 10) / 10 : null; });
  return out;
}
// a low-temperature bracket [lo,hi] becomes [-hi,-lo] once temperatures are negated; the contract and its prices do not change
export const mir = (b, low) => (b && low ? [-b[1], -b[0]] : b);
export const dlState = { running: false, started: 0, city: "", done: 0, total: 0, part: 0, pct: 0, error: null, log: [] };
const setPct = () => { dlState.pct = dlState.total ? Math.min(100, Math.round(((dlState.done + dlState.part) / dlState.total) * 100)) : 0; };
const note = (m) => { try { console.log("WXDL " + m); } catch {} dlState.log.unshift(m); dlState.log.length = Math.min(dlState.log.length, 12); };
export async function download(days = 60, cities = CITIES, low = false) {
  if (dlState.running) return dlState; Object.assign(dlState, { running: true, started: Date.now(), done: 0, total: cities.length, part: 0, pct: 0, error: null, log: [] });
  (async () => {
    try {
      const sinceTs = Math.floor(Date.now() / 1000) - days * 86400, from = new Date(Date.now() - (days + 1) * 86400000).toISOString().slice(0, 10), to = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      for (const c of cities) {
        dlState.city = c[1]; dlState.part = 0; setPct(); const H = loadHist(c[0]);
        try {
          const ms = await settledMarkets(c[0], sinceTs), byDay = new Map(); for (const m of ms) { const d = dayOfTicker(m.ticker); if (d) (byDay.get(d) || byDay.set(d, []).get(d)).push(m); }
          let tp = null; try { tp = await temps(c, from, to, low); } catch (e) { note(`${c[1]}: temperatures failed (${String(e.message).slice(0, 50)})`); }
          const need = [...byDay.keys()].filter((d) => !H.days[d] && tp && tp[d] && tp[d].obs.some((x) => x != null) && tp[d].fc.some((x) => x != null)).sort();
          let n = 0, k = 0, drop = 0, why = ""; note(`${c[1]}: ${ms.length} settled markets on ${byDay.size} days, temperatures for ${tp ? Object.keys(tp).length : 0} days, ${need.length} days to fetch`); dlState.part = need.length ? 0.1 : 1; setPct(); // settled list and temperatures are the first tenth of a city
          for (const d of need) {
            const list = byDay.get(d), high = (low ? -1 : 1) * Number(list[0].expiration_value); if (!Number.isFinite(high)) continue;
            const near = list.filter((m) => { const b = mir(bracketOf(m), low); return b && b[1] >= high - 8 && b[0] <= high + 8; }), mk = [];
            const hist = Date.parse(list[0].close_time) < Date.parse("2026-11-02T00:00:00Z");
            for (const m of near) { const cd = await candles(c[0], m, hist); await sleep(350); if (cd.length) { const b = mir(bracketOf(m), low); mk.push({ t: m.ticker, lo: b[0] === -Infinity ? -999 : b[0], hi: b[1] === Infinity ? 999 : b[1], won: m.result === "yes" ? 1 : 0, c: cd }); } }
            k++; dlState.part = 0.1 + 0.9 * (k / need.length); setPct();
            if (mk.length >= 3) { H.days[d] = { high, obs: tp[d].obs, fc: tp[d].fc, m: mk }; n++; if (n % 5 === 0) saveHist(H); }
            else { drop++; if (!why) why = `${d}: ${near.length} near markets, ${mk.length} with prices, hist=${hist}`; }
          }
          saveHist(H); note(`${c[1]}: ${n} new days (${Object.keys(H.days).length} total)${drop ? `, ${drop} days dropped, first: ${why}` : ""}`);
        } catch (e) { note(`${c[1]}: ${String(e.message).slice(0, 80)}`); }
        dlState.done++; dlState.part = 0; setPct();
      }
    } catch (e) { dlState.error = String(e.message).slice(0, 120); } finally { dlState.running = false; dlState.city = ""; if (!dlState.error) { dlState.pct = 100; } }
  })();
  return dlState;
}
export const DEFAULTS = { hour: 13, edge: 8, sigma: 1, bias: 0.6, minWin: 0.55, stake: 3, slip: 1, maxPer: 3, dayCap: 9 };
// replay one set of settings over the downloaded days. Returns totals, by half, by city.
export function simulate(data, P0 = {}, daysFilter = null, list = CITIES) {
  const P = { ...DEFAULTS, ...P0 }, all = [], cutDays = [];
  for (const [series, H] of Object.entries(data)) cutDays.push(...Object.keys(H.days));
  const uniq = [...new Set(cutDays)].sort(), mid = uniq[Math.floor(uniq.length / 2)] || "", city = {};
  let bets = 0, wins = 0, pnl = 0, old = { n: 0, pnl: 0 }, nw = { n: 0, pnl: 0 }, cost = 0;
  for (const c of list) {
    const H = data[c[0]]; if (!H) continue; const tz = c[4];
    for (const [d, D] of Object.entries(H.days)) {
      if (daysFilter && !daysFilter(d)) continue;
      const [y, mo, dd] = d.split("-").map(Number), ts = localToUtc(y, mo, dd, P.hour, tz) / 1000;
      const hours = D.fc.map((t, h) => ({ h, t })).filter((x) => x.t != null && x.h >= P.hour), obs = D.obs.slice(0, P.hour).filter((x) => x != null).map((x) => Math.round(x));
      const model = modelFor({ hours, obs, nowH: P.hour, bias: P.bias }); if (!model) continue;
      const sg = model.sigma * P.sigma, rows = [];
      for (const m of D.m) {
        let cd = null; for (const k of m.c) { if (k[0] <= ts) cd = k; else break; } if (!cd) continue;
        const ya = cd[2], yb = cd[1], na = 100 - yb; if (ya < 1 || ya > 99 || na < 1 || na > 99) continue;
        const p = bracketProb(m.lo === -999 ? -Infinity : m.lo, m.hi === 999 ? Infinity : m.hi, model.mu, sg, model.obsMax), evY = 100 * p - ya - feeC(ya), evN = 100 * (1 - p) - na - feeC(na);
        rows.push({ m, p, ya, na, evY, evN });
      }
      rows.sort((a, b) => Math.max(b.evY, b.evN) - Math.max(a.evY, a.evN));
      let n = 0, spent = 0;
      for (const r of rows) {
        const side = r.evY >= r.evN ? "yes" : "no", e = side === "yes" ? r.evY : r.evN, ask = side === "yes" ? r.ya : r.na, win = side === "yes" ? r.p : 1 - r.p;
        if (e < P.edge || e > 40 || win < P.minWin || ask > 93 || ask < 5 || n >= P.maxPer) continue;
        const c1 = ask + P.slip, cnt = Math.max(1, Math.floor((P.stake * 100) / c1)), spend = cnt * c1; if (spent + spend > P.dayCap * 100) continue;
        const won = side === "yes" ? r.m.won === 1 : r.m.won === 0, p1 = cnt * ((won ? 100 : 0) - c1 - feeC(c1)) / 100;
        n++; spent += spend; bets++; if (won) wins++; pnl += p1; cost += spend / 100;
        const k = d < mid ? old : nw; k.n++; k.pnl += p1; const cc = (city[c[1]] ||= { n: 0, w: 0, pnl: 0 }); cc.n++; if (won) cc.w++; cc.pnl += p1;
      }
    }
  }
  return { params: P, days: uniq.length, bets, wins, winRate: bets ? r2(wins / bets) : null, pnl: r2(pnl), roi: cost ? r2((pnl / cost) * 100) : null, older: { n: old.n, pnl: r2(old.pnl) }, newer: { n: nw.n, pnl: r2(nw.pnl) }, city: Object.fromEntries(Object.entries(city).map(([k, v]) => [k, { n: v.n, w: v.w, pnl: r2(v.pnl) }])) };
}
export const loadAll = (list = CITIES) => Object.fromEntries(list.map((c) => [c[0], loadHist(c[0])]));
// try many setting combinations, rank by the worse of the older / newer half so a lucky stretch cannot win
export function sweep(data, minBets = 25) {
  const grid = { hour: [9, 11, 13, 15, 17], edge: [5, 8, 12, 16, 20], sigma: [0.7, 1, 1.3, 1.6], bias: [-0.6, 0, 0.6, 1.2], minWin: [0.5, 0.6, 0.7] }, rows = [];
  for (const hour of grid.hour) for (const edge of grid.edge) for (const sigma of grid.sigma) for (const bias of grid.bias) for (const minWin of grid.minWin) { const r = simulate(data, { hour, edge, sigma, bias, minWin }); if (r.bets >= minBets) rows.push(r); }
  const sc = (r) => Math.min(r.older.pnl, r.newer.pnl), good = rows.filter((r) => r.older.pnl > 0 && r.newer.pnl > 0);
  rows.sort((a, b) => sc(b) - sc(a));
  return { tested: rows.length, positiveBothHalves: good.length, avgPnl: rows.length ? r2(rows.reduce((a, r) => a + r.pnl, 0) / rows.length) : null, top: rows.slice(0, 10), base: simulate(data, {}) };
}

const FULL = { hour: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], edge: [4, 6, 8, 10, 12, 16, 20], sigma: [0.6, 0.8, 1, 1.2, 1.5, 1.8], bias: [-1, -0.5, 0, 0.5, 1, 1.5], minWin: [0.5, 0.55, 0.6, 0.7, 0.8] };
export const bestFile = (tag = "") => path.join(DIR(), "best" + tag + ".json");
export const loadBest = (tag = "") => { try { return JSON.parse(fs.readFileSync(bestFile(tag), "utf8")); } catch { return null; } };
// the same search as sweep() but over a finer grid, in small slices so the live bots are never starved
export async function sweepFull(data, minBets = 25, grid = FULL, onProgress = () => {}, list = CITIES, tag = "") {
  const rows = []; let k = 0; const total = grid.hour.length * grid.edge.length * grid.sigma.length * grid.bias.length * grid.minWin.length;
  for (const hour of grid.hour) for (const edge of grid.edge) for (const sigma of grid.sigma) for (const bias of grid.bias) for (const minWin of grid.minWin) {
    const r = simulate(data, { hour, edge, sigma, bias, minWin }, null, list); if (r.bets >= minBets) rows.push(r);
    if (++k % 25 === 0) { onProgress(k / total); await new Promise((res) => setImmediate(res)); }
  }
  const sc = (r) => Math.min(r.older.pnl, r.newer.pnl), good = rows.filter((r) => r.older.pnl > 0 && r.newer.pnl > 0);
  rows.sort((a, b) => sc(b) - sc(a));
  const byHour = {}; for (const r of rows) { const h = r.params.hour; (byHour[h] ||= []).push(r.pnl); }
  const out = { at: Date.now(), tested: rows.length, grid: total, positiveBothHalves: good.length, avgPnl: rows.length ? r2(rows.reduce((a, r) => a + r.pnl, 0) / rows.length) : null, top: rows.slice(0, 10), base: simulate(data, {}, null, list), byHour: Object.fromEntries(Object.entries(byHour).map(([h, a]) => [h, r2(a.reduce((x, y) => x + y, 0) / a.length)])) };
  try { fs.mkdirSync(DIR(), { recursive: true }); fs.writeFileSync(bestFile(tag), JSON.stringify(out)); } catch {}
  return out;
}

// shared by the rain study (rainbt.js)
export const _io = { getJson, settledMarkets, candles, sleep, DIR, saveHist };
