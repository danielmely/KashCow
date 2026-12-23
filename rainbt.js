// Daily-rain study (admin only, no orders): Kalshi "Will it rain in <city> today?" markets (yes if the day's rain at the airport is above 0 inches).
// Prices: Kalshi hourly candles, bought at the real ask with Kalshi's fee and slippage. Rain: Open-Meteo "previous runs" (what the model said a day ahead,
// and the model's own hourly rain for hours already past). The chance of rain is learned from the other half of the days, so every result is out of sample.
import fs from "fs";
import path from "path";
import { feeC } from "./strategy.js";
import { dayOfTicker, localToUtc, _io } from "./weatherbt.js";
const { getJson, candles, sleep, DIR } = _io;
const BASE = "https://external-api.kalshi.com/trade-api/v2";
// rain markets are plain yes/no, so (unlike the temperature ones) they carry no numeric expiration value
async function settledRain(sinceTs) {
  const out = new Map();
  for (const base of [`${BASE}/markets?series_ticker=${SERIES}&status=settled&limit=1000&min_close_ts=${sinceTs}`, `${BASE}/historical/markets?series_ticker=${SERIES}&limit=1000`]) {
    let cursor = ""; for (let pg = 0; pg < 40; pg++) {
      let j; try { j = await getJson(base + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")); } catch (e) { note("market list: " + String(e.message).slice(0, 60)); break; }
      for (const m of j.markets || []) if ((m.result === "yes" || m.result === "no") && Date.parse(m.close_time) / 1000 >= sinceTs) out.set(m.ticker, m);
      cursor = j.cursor || ""; if (!cursor) break; await sleep(400);
    }
  }
  return [...out.values()];
}
const SERIES = "KXRAIN";
export const RAIN_CITIES = [
  ["WPB", "West Palm Beach", 26.68, -80.10, "America/New_York"], ["TTN", "Trenton", 40.28, -74.82, "America/New_York"], ["TPA", "Tampa", 27.97, -82.53, "America/New_York"],
  ["STL", "St. Louis", 38.75, -90.37, "America/Chicago"], ["SGF", "Springfield", 37.24, -93.39, "America/Chicago"], ["SFO", "San Francisco", 37.62, -122.38, "America/Los_Angeles"],
  ["SEA", "Seattle", 47.45, -122.31, "America/Los_Angeles"], ["SDF", "Louisville", 38.17, -85.74, "America/New_York"], ["SATX", "San Antonio", 29.53, -98.47, "America/Chicago"],
  ["SAN", "San Diego", 32.73, -117.19, "America/Los_Angeles"], ["PVD", "Providence", 41.72, -71.43, "America/New_York"], ["PIT", "Pittsburgh", 40.49, -80.23, "America/New_York"],
  ["PHX", "Phoenix", 33.43, -112.01, "America/Phoenix"], ["PHIL", "Philadelphia", 39.87, -75.23, "America/New_York"], ["ORL", "Orlando", 28.43, -81.32, "America/New_York"],
  ["OKC", "Oklahoma City", 35.39, -97.60, "America/Chicago"], ["NYC", "New York", 40.78, -73.97, "America/New_York"], ["NOLA", "New Orleans", 29.99, -90.26, "America/Chicago"],
  ["MKE", "Milwaukee", 42.95, -87.90, "America/Chicago"], ["MIN", "Minneapolis", 44.88, -93.22, "America/Chicago"], ["MIA", "Miami", 25.79, -80.29, "America/New_York"],
  ["LV", "Las Vegas", 36.08, -115.15, "America/Los_Angeles"], ["LEX", "Lexington", 38.04, -84.61, "America/New_York"], ["LAX", "Los Angeles", 33.94, -118.41, "America/Los_Angeles"],
  ["IND", "Indianapolis", 39.72, -86.29, "America/New_York"], ["HOU", "Houston", 29.65, -95.28, "America/Chicago"], ["EWR", "Newark", 40.69, -74.17, "America/New_York"],
  ["DTW", "Detroit", 42.21, -83.35, "America/New_York"], ["DEN", "Denver", 39.85, -104.66, "America/Denver"], ["DC", "Washington DC", 38.85, -77.04, "America/New_York"],
  ["DAL", "Dallas", 32.90, -97.04, "America/Chicago"], ["CMH", "Columbus", 40.00, -82.88, "America/New_York"], ["CLL", "College Station", 30.59, -96.36, "America/Chicago"],
  ["CLE", "Cleveland", 41.41, -81.85, "America/New_York"], ["CHI", "Chicago", 41.98, -87.91, "America/Chicago"], ["BOS", "Boston", 42.36, -71.01, "America/New_York"],
  ["AUS", "Austin", 30.18, -97.68, "America/Chicago"], ["ATL", "Atlanta", 33.64, -84.43, "America/New_York"], ["ABQ", "Albuquerque", 35.04, -106.61, "America/Denver"],
];
const FILE = () => path.join(DIR(), "rain.json"), RAIN_MM = 0.254; // 0.01 inch
export const rainState = { running: false, city: "", done: 0, total: 0, log: [] };
const note = (m) => { try { console.log("RAINDL " + m); } catch {} rainState.log.unshift(m); rainState.log.length = Math.min(rainState.log.length, 60); };
export const loadRain = () => { try { return JSON.parse(fs.readFileSync(FILE(), "utf8")); } catch { return { days: {} }; } }; // days[city][date] = { won, fc:[24], ob:[24], c:[[ts,bid,ask]] }
const saveRain = (h) => { try { fs.mkdirSync(DIR(), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(h)); } catch {} };
export function rainInfo() { const h = loadRain(), cities = {}; let total = 0; for (const c of RAIN_CITIES) { const ks = Object.keys(h.days[c[0]] || {}).sort(); cities[c[0]] = { name: c[1], days: ks.length, from: ks[0] || null, to: ks[ks.length - 1] || null }; total += ks.length; } return { cities, total }; }
async function precip(c, from, to) { // {date: {fc:[24], ob:[24]}} in mm per local hour
  const j = await getJson(`https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${c[2]}&longitude=${c[3]}&hourly=precipitation,precipitation_previous_day1&timezone=${encodeURIComponent(c[4])}&start_date=${from}&end_date=${to}`);
  const tm = (j.hourly && j.hourly.time) || [], a = (j.hourly && j.hourly.precipitation) || [], b = (j.hourly && j.hourly.precipitation_previous_day1) || [], out = {};
  tm.forEach((s, i) => { const d = s.slice(0, 10), h = Number(s.slice(11, 13)), o = (out[d] ||= { fc: Array(24).fill(null), ob: Array(24).fill(null) }); o.ob[h] = Number.isFinite(a[i]) ? a[i] : null; o.fc[h] = Number.isFinite(b[i]) ? b[i] : null; });
  return out;
}
export async function rainDownload(days = 60) {
  if (rainState.running) return rainState; Object.assign(rainState, { running: true, done: 0, total: RAIN_CITIES.length, city: "", log: [] });
  (async () => {
    try {
      const sinceTs = Math.floor(Date.now() / 1000) - days * 86400, from = new Date(Date.now() - (days + 1) * 86400000).toISOString().slice(0, 10), to = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const H = loadRain(), ms = await settledRain(sinceTs), byCity = new Map();
      for (const m of ms) { const code = m.ticker.split("-").pop(), d = dayOfTicker(m.ticker); if (d && m.result) (byCity.get(code) || byCity.set(code, []).get(code)).push({ m, d }); }
      note(`${ms.length} settled rain markets, ${byCity.size} cities`);
      for (const c of RAIN_CITIES) {
        rainState.city = c[1]; const mine = byCity.get(c[0]) || [], have = (H.days[c[0]] ||= {});
        try {
          let pr = null; try { pr = await precip(c, from, to); } catch (e) { note(`${c[1]}: rain data failed (${String(e.message).slice(0, 60)})`); }
          let n = 0, drop = 0, why = ""; const need = mine.filter((x) => !have[x.d] && pr && pr[x.d] && pr[x.d].fc.some((v) => v != null) && pr[x.d].ob.some((v) => v != null));
          note(`${c[1]}: ${mine.length} settled days, rain data for ${pr ? Object.keys(pr).length : 0} days, ${need.length} to fetch`);
          for (const { m, d } of need) {
            const cd = await candles(SERIES, m, Date.parse(m.close_time) < Date.parse("2026-11-02T00:00:00Z")); await sleep(350);
            if (cd.length >= 3) { have[d] = { won: m.result === "yes" ? 1 : 0, fc: pr[d].fc, ob: pr[d].ob, c: cd }; n++; if (n % 10 === 0) saveRain(H); } else { drop++; if (!why) why = `${d}: ${cd.length} price points`; }
          }
          saveRain(H); note(`${c[1]}: ${n} new days (${Object.keys(have).length} total)${drop ? `, ${drop} dropped, first: ${why}` : ""}`);
        } catch (e) { note(`${c[1]}: ${String(e.message).slice(0, 80)}`); }
        rainState.done++;
      }
    } catch (e) { note("failed: " + String(e.message).slice(0, 100)); } finally { rainState.running = false; rainState.city = ""; }
  })();
  return rainState;
}
const sum = (a, f, t) => { let s = 0; for (let i = f; i < t; i++) if (a[i] != null) s += a[i]; return s; };
const binOf = (rem) => (rem < 0.05 ? 0 : rem < 0.3 ? 1 : rem < 1 ? 2 : rem < 3 ? 3 : 4);
export const RAIN_DEFAULTS = { hour: 8, edge: 8, minWin: 0.55, stake: 3, slip: 1, maxPer: 10, dayCap: 30, minBin: 12 };
// replay: at local hour P.hour buy a side at its real ask when the learned chance beats the price plus fee. The chance for a day comes from the OTHER half of the days.
export function rainSimulate(H, P0 = {}) {
  const P = { ...RAIN_DEFAULTS, ...P0 }, rows = [], pick = Array.isArray(P.cities) ? new Set(P.cities) : null, BET = pick ? RAIN_CITIES.filter((c) => pick.has(c[0])) : RAIN_CITIES; // the chance is learned from every city; only the picked cities are bet
  const dates = [...new Set(Object.values(H.days).flatMap((d) => Object.keys(d)))].sort(), mid = dates[Math.floor(dates.length / 2)] || "";
  const feat = (c, d, D) => { const pre = sum(D.ob, 0, P.hour), rem = sum(D.fc, P.hour, 24); return { rained: pre >= RAIN_MM, bin: binOf(rem) }; };
  const cal = [{}, {}]; // cal[0]: learned from older days (used on newer days), cal[1]: learned from newer days (used on older days)
  for (const c of RAIN_CITIES) for (const [d, D] of Object.entries(H.days[c[0]] || {})) { const f = feat(c, d, D); if (f.rained) continue; const t = cal[d < mid ? 0 : 1], k = f.bin, x = (t[k] ||= { n: 0, w: 0 }); x.n++; x.w += D.won; }
  let bets = 0, wins = 0, pnl = 0, cost = 0; const old = { n: 0, pnl: 0 }, nw = { n: 0, pnl: 0 }, city = {}, byDay = {};
  for (const c of BET) for (const [d, D] of Object.entries(H.days[c[0]] || {})) {
    const f = feat(c, d, D), ts = localToUtc(...d.split("-").map(Number).map((v, i) => (i === 1 ? v : v)), P.hour, c[4]) / 1000; let cdl = null; for (const k of D.c) { if (k[0] <= ts) cdl = k; else break; } if (!cdl) continue;
    let p; if (f.rained) p = 0.99; else { const x = cal[d < mid ? 1 : 0][f.bin]; if (!x || x.n < P.minBin) continue; p = (x.w + 0.5) / (x.n + 1); }
    const ya = cdl[2], yb = cdl[1], na = 100 - yb; if (ya == null || yb == null || ya < 1 || ya > 99 || na < 1 || na > 99) continue;
    rows.push({ c, d, D, p, ya, na, evY: 100 * p - ya - feeC(ya), evN: 100 * (1 - p) - na - feeC(na) });
  }
  rows.sort((a, b) => Math.max(b.evY, b.evN) - Math.max(a.evY, a.evN));
  for (const r of rows) {
    const side = r.evY >= r.evN ? "yes" : "no", e = side === "yes" ? r.evY : r.evN, ask = side === "yes" ? r.ya : r.na, win = side === "yes" ? r.p : 1 - r.p, dd = (byDay[r.d] ||= { n: 0, spent: 0 });
    if (e < P.edge || e > 40 || win < P.minWin || ask > 93 || ask < 5 || dd.n >= P.maxPer) continue;
    const c1 = ask + P.slip, cnt = Math.max(1, Math.floor((P.stake * 100) / c1)), spend = cnt * c1; if (dd.spent + spend > P.dayCap * 100) continue;
    const won = side === "yes" ? r.D.won === 1 : r.D.won === 0, p1 = cnt * ((won ? 100 : 0) - c1 - feeC(c1)) / 100;
    dd.n++; dd.spent += spend; bets++; if (won) wins++; pnl += p1; cost += spend / 100; const k = r.d < mid ? old : nw; k.n++; k.pnl += p1; const cc = (city[r.c[1]] ||= { n: 0, w: 0, pnl: 0 }); cc.n++; if (won) cc.w++; cc.pnl += p1;
  }
  const r2 = (x) => Math.round(x * 100) / 100;
  return { params: P, days: dates.length, bets, wins, winRate: bets ? r2(wins / bets) : null, pnl: r2(pnl), roi: cost ? r2((pnl / cost) * 100) : null, older: { n: old.n, pnl: r2(old.pnl) }, newer: { n: nw.n, pnl: r2(nw.pnl) }, city: Object.fromEntries(Object.entries(city).map(([k, v]) => [k, { ...v, pnl: r2(v.pnl) }])) };
}
export const RAIN_GRID = { hour: [0, 4, 6, 8, 10, 12, 14, 16, 18], edge: [3, 5, 8, 12, 16, 20], minWin: [0.5, 0.6, 0.7, 0.8, 0.9], maxPer: [3, 6, 10] };
export async function rainSweep(H, minBets = 25, onProgress = () => {}, grid = RAIN_GRID, cities = null) {
  const rows = []; let k = 0; const total = grid.hour.length * grid.edge.length * grid.minWin.length * grid.maxPer.length;
  for (const hour of grid.hour) for (const edge of grid.edge) for (const minWin of grid.minWin) for (const maxPer of grid.maxPer) {
    const r = rainSimulate(H, { hour, edge, minWin, maxPer, cities }); if (r.bets >= minBets) rows.push(r); if (++k % 8 === 0) { onProgress(Math.round((100 * k) / total)); await new Promise((res) => setImmediate(res)); }
  }
  const sc = (r) => Math.min(r.older.pnl, r.newer.pnl), good = rows.filter((r) => r.older.pnl > 0 && r.newer.pnl > 0); rows.sort((a, b) => sc(b) - sc(a));
  const r2 = (x) => Math.round(x * 100) / 100;
  return { tested: rows.length, of: k, positiveBothHalves: good.length, avgPnl: rows.length ? r2(rows.reduce((a, r) => a + r.pnl, 0) / rows.length) : null, top: rows.slice(0, 8), base: rainSimulate(H, { cities }), at: Date.now(), cities };
}
