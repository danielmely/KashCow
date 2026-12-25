// Read-only study: a Reddit trader's gold futures rules, tested on past gold prices. It never places a bet.
// Rules as posted: after the Asian session opens (6 pm ET, Sun-Thu), take the FIRST new 15-minute inversion fair value gap (IFVG),
// trade in the direction of the inversion, stop beyond the protected swing, take profit at 1:1, one trade per day, no other filters.
// FVG: three 15-minute bars where bar 3 does not overlap bar 1 (bull: low3 > high1; bear: high3 < low1). It "inverts" when a later bar CLOSES through the gap
// the other way (a bull gap closed below it -> short; a bear gap closed above it -> long). Prices: 1-minute candles of PAXG-USD (Coinbase), the same stand-in the app uses for gold.
import fs from "fs";
import path from "path";

const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" });
const etOf = (sec) => { const o = {}; for (const p of ET.formatToParts(new Date(sec * 1000))) o[p.type] = p.value; return { h: +o.hour % 24, m: +o.minute, wd: o.weekday, d: `${o.year}-${o.month}-${o.day}` }; };

// 6 pm ET session opens (Sun-Thu evenings) inside [fromSec, toSec]
export function sessionOpens(fromSec, toSec) {
  const out = []; let t = Math.ceil(fromSec / 3600) * 3600;
  for (; t <= toSec; t += 3600) { const e = etOf(t); if (e.h === 18 && e.m === 0 && ["Sun", "Mon", "Tue", "Wed", "Thu"].includes(e.wd)) out.push(t); }
  return out;
}

// 1-minute candles [{t,o,h,l,c}] sorted by t  ->  15-minute bars (a bar needs at least 12 of its 15 minutes)
export function bars15(c1) {
  const out = []; let cur = null;
  const push = (b) => { const p = out[out.length - 1]; if (p) for (let t = p.t + 900; t < b.t && t < p.t + 900 * 8; t += 900) out.push({ t, o: p.c, h: p.c, l: p.c, c: p.c, n: 0 }); out.push(b); }; // up to 2 hours of quiet slots are filled flat; longer is a real gap
  for (const x of c1) { const b = Math.floor(x.t / 900) * 900; if (!cur || cur.t !== b) { if (cur) push(cur); cur = { t: b, o: x.o, h: x.h, l: x.l, c: x.c, n: 0 }; } cur.h = Math.max(cur.h, x.h); cur.l = Math.min(cur.l, x.l); cur.c = x.c; cur.n++; }
  if (cur) push(cur);
  return out;
}

export const STOPS = ["gapFar", "pattern", "swing"]; // far edge of the gap / extreme of the 3 gap candles / extreme from the first gap candle through the inverting candle

// one session -> at most one trade
export function sessionTrade(bars, c1, open, o = {}) {
  const { stop: stopMode = "swing", minGap = 0, maxHours = 6, minRisk = 0.5, endHours = 23 } = o, end = open + endHours * 3600;
  const bs = bars.filter((b) => b.t >= open - 3 * 900 && b.t < end), fv = [];
  for (let j = 0; j < bs.length; j++) {
    const b = bs[j]; if (b.t < open) continue; if (b.t + 900 > open + maxHours * 3600) break;
    if (bs[j].t - bs[Math.max(0, j - 1)].t > 900 && j > 0) { fv.length = 0; continue; } // a hole in the data: start the gap list again
    // 1) does this bar close through an active gap?  (earliest-formed gap wins)
    for (let k = 0; k < fv.length; k++) {
      const g = fv[k]; if (j - g.j3 > 48) { fv.splice(k--, 1); continue; }
      const inv = g.dir === "bull" ? b.c < g.lo : b.c > g.hi; if (!inv) continue;
      const short = g.dir === "bull", entry = b.c, seg = bs.slice(g.j3 - 2, j + 1);
      let stop = short ? (stopMode === "gapFar" ? g.hi : stopMode === "pattern" ? Math.max(...bs.slice(g.j3 - 2, g.j3 + 1).map((x) => x.h)) : Math.max(...seg.map((x) => x.h))) : (stopMode === "gapFar" ? g.lo : stopMode === "pattern" ? Math.min(...bs.slice(g.j3 - 2, g.j3 + 1).map((x) => x.l)) : Math.min(...seg.map((x) => x.l)));
      const risk = short ? stop - entry : entry - stop; if (!(risk >= minRisk)) { fv.splice(k--, 1); continue; } // no usable stop: this gap is skipped, the next one is tried
      const tp = short ? entry - risk : entry + risk, t0 = b.t + 900; let exit = null, how = "time", last = null;
      let lo = 0, hi = c1.length; while (lo < hi) { const m = (lo + hi) >> 1; if (c1[m].t < t0) lo = m + 1; else hi = m; }
      for (let q = lo; q < c1.length; q++) { const x = c1[q]; if (x.t >= end) break; last = x; const hitS = short ? x.h >= stop : x.l <= stop, hitT = short ? x.l <= tp : x.h >= tp;
        if (hitS) { exit = stop; how = "stop"; break; } if (hitT) { exit = tp; how = "tp"; break; } }
      if (exit == null) { if (!last) return null; exit = last.c; how = "time"; }
      const gross = (short ? entry - exit : exit - entry) / risk;
      return { open, t: b.t + 900, side: short ? "short" : "long", entry, stop, tp, risk, exit, how, gross };
    }
    // 2) does this bar finish a new gap (with the two bars before it)?
    if (j >= 2) { const a = bs[j - 2], c = b;
      if (c.l > a.h && c.l - a.h >= minGap) fv.push({ dir: "bull", lo: a.h, hi: c.l, j3: j });
      else if (c.h < a.l && a.l - c.h >= minGap) fv.push({ dir: "bear", lo: c.h, hi: a.l, j3: j }); }
  }
  return null;
}

const rd = (x, n = 2) => Math.round(x * 10 ** n) / 10 ** n;
export function stats(trades, cost) {
  const n = trades.length; if (!n) return { n: 0 };
  const net = trades.map((t) => t.gross - cost / t.risk), mean = net.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(net.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1)) || 1e-9;
  let cum = 0, peak = 0, dd = 0; for (const x of net) { cum += x; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  const ts = trades.map((t) => t.t).sort((a, b) => a - b), mid = ts[n >> 1], half = (f) => { const a = trades.map((t, i) => [t, net[i]]).filter(([t]) => f(t.t)); return a.length ? { n: a.length, avgR: rd(a.reduce((s, [, x]) => s + x, 0) / a.length) } : null; };
  return { n, winPct: rd(trades.filter((t) => t.gross > 0).length / n * 100, 1), tpPct: rd(trades.filter((t) => t.how === "tp").length / n * 100, 1), stopPct: rd(trades.filter((t) => t.how === "stop").length / n * 100, 1), timePct: rd(trades.filter((t) => t.how === "time").length / n * 100, 1),
    avgGrossR: rd(trades.reduce((s, t) => s + t.gross, 0) / n), avgNetR: rd(mean), totalNetR: rd(cum), maxDD_R: rd(dd, 1), tStat: rd(mean / (sd / Math.sqrt(n)), 2), avgRiskPts: rd(trades.reduce((s, t) => s + t.risk, 0) / n),
    older: half((t) => t < mid), newer: half((t) => t >= mid), longs: trades.filter((t) => t.side === "long").length, shorts: trades.filter((t) => t.side === "short").length };
}

export function runStudy(c1, o = {}) {
  const bars = bars15(c1), opens = sessionOpens(c1.length ? c1[0].t : 0, c1.length ? c1[c1.length - 1].t - 23 * 3600 : 0), out = { sessions: opens.length, from: c1.length ? c1[0].t : 0, to: c1.length ? c1[c1.length - 1].t : 0, variants: [] };
  for (const stop of STOPS) for (const minGap of [0, 0.5]) {
    const trades = []; for (const op of opens) { const t = sessionTrade(bars, c1, op, { ...o, stop, minGap }); if (t) trades.push(t); }
    out.variants.push({ stop, minGap, noTradeDays: opens.length - trades.length, byCost: Object.fromEntries([0, 0.4, 0.8].map((c) => [c, stats(trades, c)])) });
  }
  return out;
}

// Coinbase PAXG-USD 1-minute candles, newest 'days' days (300 candles per request, paced)
export async function fetchGold(days = 180, nowSec = Math.floor(Date.now() / 1000), get = null) {
  const out = new Map(), step = 300 * 60, from = nowSec - days * 86400;
  const g = get || (async (u) => { const r = await fetch(u, { headers: { "User-Agent": "kashcow" }, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
  for (let a = from; a < nowSec; a += step) {
    const u = "https://api.exchange.coinbase.com/products/PAXG-USD/candles?granularity=60&start=" + new Date(a * 1000).toISOString() + "&end=" + new Date(Math.min(a + step, nowSec) * 1000).toISOString();
    for (let tr = 0; tr < 4; tr++) { try { const j = await g(u); for (const k of j) out.set(k[0], { t: k[0], l: k[1], h: k[2], o: k[3], c: k[4] }); break; } catch { await new Promise((r) => setTimeout(r, 1500 * (tr + 1))); } }
    await new Promise((r) => setTimeout(r, get ? 0 : 130));
  }
  return [...out.values()].sort((x, y) => x.t - y.t);
}

export async function goldStudy(days = 180, log = console.log) {
  const c1 = await fetchGold(days), r = runStudy(c1);
  log("GOLDIFVG-COVERAGE " + JSON.stringify({ candles: c1.length, days, sessions: r.sessions, from: new Date(r.from * 1000).toISOString().slice(0, 10), to: new Date(r.to * 1000).toISOString().slice(0, 10) }));
  for (const v of r.variants) for (const [cost, s] of Object.entries(v.byCost)) log("GOLDIFVG-ROW " + JSON.stringify({ stop: v.stop, minGap: v.minGap, costPts: +cost, noTradeDays: v.noTradeDays, ...s }));
  try { const f = path.join(process.env.DATA_DIR || "./data", "goldifvg.json"); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ at: Date.now(), days, ...r })); } catch {}
  log("GOLDIFVG done");
  return r;
}
export const lastStudy = () => { try { return JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR || "./data", "goldifvg.json"), "utf8")); } catch { return null; } };
