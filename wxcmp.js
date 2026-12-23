// Read-only check: how far the readings the live bot uses are from the high Kalshi settled on.
// Compares, per city and day: (a) the saved Open-Meteo readings the backtester uses, (b) the National Weather Service station feed the live bot uses (only the days that feed still keeps).
import { CITIES, localParts } from "./weather.js";
import { loadHist, _io } from "./weatherbt.js";
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const UA = { "User-Agent": "KashCow/1.0 (weather check)", Accept: "application/json" };
const r2 = (x) => Math.round(x * 100) / 100;
export function stats(diffs) { // diff = reading minus settled high, whole degrees
  const n = diffs.length; if (!n) return { n: 0 };
  const h = {}; for (const d of diffs) { const k = Math.max(-4, Math.min(4, Math.round(d))); h[k] = (h[k] || 0) + 1; }
  const pct = (f) => Math.round((100 * diffs.filter(f).length) / n);
  return { n, mean: r2(diffs.reduce((a, b) => a + b, 0) / n), exact: pct((d) => Math.round(d) === 0), within1: pct((d) => Math.abs(d) <= 1), lower: pct((d) => d < -0.5), higher: pct((d) => d > 0.5), hist: h };
}
export async function wxCompare({ cities = CITIES, getJson = async (u) => { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(u.split("?")[0].slice(-40) + " " + r.status); return r.json(); }, log = console.log, load = loadHist, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), nowMs = Date.now() } = {}) {
  const allOM = [], allST = [], allMT = [];
  for (const c of cities) {
    const H = load(c[0]), days = Object.keys(H.days || {}).sort(); if (!days.length) { log(`WXCMP ${c[1]}: no saved days`); continue; }
    const om = []; for (const d of days) { const x = H.days[d], v = (x.obs || []).filter((t) => Number.isFinite(t)); if (v.length >= 18) om.push(Math.round(Math.max(...v)) - x.high); }
    allOM.push(...om);
    let st = null, stDiffs = [], mtDiffs = [], note = "";
    try {
      let j = null; for (let i = 0; i < 4 && !j; i++) { try { j = await getJson(`${BASE}/markets?series_ticker=${c[0]}&status=open&limit=1`); } catch (e) { if (i === 3) throw e; await sleep(2000 * (i + 1)); } }
      const mm = /\(CLI(\w{3})\)/.exec(((j.markets || [])[0] || {}).rules_primary || ""); st = mm ? (mm[1] === "NYC" ? "KNYC" : "K" + mm[1]) : null;
      const dayMax = (rows) => { const byDay = {}; for (const r of rows) (byDay[r.d] ||= []).push(r); const out = {}; for (const d of Object.keys(byDay)) { const a = byDay[d]; if (a.length >= 18 && Math.max(...a.map((z) => z.h)) >= 22) out[d] = Math.max(...a.map((z) => z.f)); } return out; };
      const tag = (ts, f) => { const p = localParts(ts, c[4]); return { d: `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`, h: p.h, f }; };
      if (st) {
        const from = new Date(nowMs - 9 * 86400000).toISOString(), o = await getJson(`https://api.weather.gov/stations/${st}/observations?start=${from}&limit=500`), rows = [];
        for (const f of o.features || []) { const t = f.properties && f.properties.temperature && f.properties.temperature.value, ts = Date.parse(f.properties && f.properties.timestamp); if (t == null || !Number.isFinite(t) || !Number.isFinite(ts)) continue; rows.push(tag(ts, Math.round(t * 9 / 5 + 32))); }
        for (const [d, m] of Object.entries(dayMax(rows))) if (H.days[d]) stDiffs.push(m - H.days[d].high);
        note = `${(o.features || []).length} station readings`;
        try { const mt = await getJson(`https://aviationweather.gov/api/data/metar?ids=${st}&hours=360&format=json`), r2 = []; for (const x of Array.isArray(mt) ? mt : []) { const ts = Number(x.obsTime) * 1000, t = Number(x.temp); if (Number.isFinite(ts) && Number.isFinite(t)) r2.push(tag(ts, Math.round(t * 9 / 5 + 32))); } for (const [d, m] of Object.entries(dayMax(r2))) if (H.days[d]) mtDiffs.push(m - H.days[d].high); note += `, ${r2.length} airport reports`; } catch (e) { note += ", airport reports failed: " + String(e.message).slice(0, 40); }
      }
    } catch (e) { note = "lookup failed: " + String(e.message).slice(0, 50); }
    allMT.push(...mtDiffs);
    allST.push(...stDiffs);
    log(`WXCMP ${c[1]} ${JSON.stringify({ station: st, openMeteo: stats(om), stationFeed: stats(stDiffs), airportReports: stats(mtDiffs), note })}`);
    await sleep(1500);
  }
  const out = { openMeteo: stats(allOM), stationFeed: stats(allST), airportReports: stats(allMT) }; log("WXCMP-ALL " + JSON.stringify(out)); return out;
}
