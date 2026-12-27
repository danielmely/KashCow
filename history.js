// Collects Kalshi's settled-market history for the strategy engine.
// For every settled market we keep: category, close time, result, and the YES price (in cents)
// at each whole minute before close, for the final 15 minutes (Kalshi's 15-minute crypto markets). Only public endpoints, no keys.
// A price is only recorded if the market actually traded within the previous 3 minutes, so every
// recorded price is one a person could realistically have traded at.
import fs from "fs";
import path from "path";
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KashSniper/1.0", Accept: "application/json" };
export const MAX_H = 15, MISSING = 255, MAX_AGE_H = 3; // MAX_H = minutes of path kept, MAX_AGE_H = minutes a price may be carried forward
export const CATEGORY = "Crypto", FREQS = new Set(["fifteen_min"]);
// The asset the app learns from and trades. Only this one series is ever downloaded; other tokens get added here later and are switched to explicitly.
export const ASSETS = { BTC: { series: "KXBTC15M", label: "Bitcoin" } };
let activeAsset = "BTC";
export const getAsset = () => activeAsset;
export const activeSeries = () => ASSETS[activeAsset].series;
export function setAsset(code) { if (!ASSETS[code] || code === activeAsset) return false; activeAsset = code; samples = []; Object.assign(state, { status: "idle", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 0, finished: 0, error: null, warn: null }); Object.assign(deep, { status: "idle", days: 0, finished: 0, added: 0 }); return true; }
export const B_LEN = 31; // Bitcoin prices kept per market: slot k = BTC price k minutes before close (0 = unknown)
const FILE = path.join(process.env.DATA_DIR || "./data", "history.json");

export const state = { status: "idle", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 0, started: 0, finished: 0, error: null, warn: null };
let samples = []; // { cat, close (sec), won (bool), p: Uint8Array(MAX_H+1), tg (target price), b: Float32Array(B_LEN) }
export const getSamples = () => samples;
export const setSamples = (s) => { samples = s; };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function candlePrice(c) {
  const p = c && c.price ? c.price : {};
  let v = num(p.close_dollars) ?? num(p.close);
  if (v === null && c) { // no trades that hour: only trust a real two-sided quote
    const b = num(c.yes_bid?.close_dollars) ?? num(c.yes_bid?.close), a = num(c.yes_ask?.close_dollars) ?? num(c.yes_ask?.close);
    if (b !== null && a !== null && b > 0 && a < 1 && a >= b) v = (a + b) / 2;
  }
  if (v === null) return null;
  if (v > 1) v /= 100;
  return v > 0 && v < 1 ? v : null;
}

// Build the 16-slot path: slot k = YES price in cents k minutes before close (255 = no recent trade).
export function buildPath(candles, closeSec) {
  const pts = [];
  for (const c of candles) { const t = num(c.end_period_ts), p = candlePrice(c); if (t !== null && p !== null) pts.push([t, p]); }
  pts.sort((a, b) => a[0] - b[0]);
  const out = new Uint8Array(MAX_H + 1).fill(MISSING);
  let valid = 0;
  for (let k = 0; k <= MAX_H; k++) {
    const T = closeSec - k * 60; let best = null;
    for (let i = pts.length - 1; i >= 0; i--) { if (pts[i][0] <= T) { if (T - pts[i][0] <= MAX_AGE_H * 60) best = pts[i][1]; break; } }
    if (best !== null) { const c = Math.round(best * 100); if (c >= 1 && c <= 99) { out[k] = c; valid++; } }
  }
  return { path: out, valid };
}

// Bitcoin 1-minute closes from Coinbase (public), used to measure how far BTC was from the target.
// Gold and silver: Kalshi settles them on Pyth's 1-minute candles. Since 2026-08-26 Pyth only serves prices to paying API-key holders, so:
//  - with PYTH_API_KEY set, history comes from Pyth Pro (the exact settlement source);
//  - without a key, gold uses a free stand-in (PAXG-USD, the Paxos gold token, 1-minute candles from Coinbase), scaled to Pyth's price using Kalshi's own settled markets
//    (each market's target is the Pyth price at the start of its window, so it is the exact Pyth price at the previous market's close). It never needs a key, so it cannot stall.
export const PROXY = { "Metal.XAU/USD": "PAXG-USD", "Metal.XAG/USD": "kraken:PF_XAGUSD", "Commodities.Index.PYTHOIL/USD": "kraken:PF_WTIOILUSD", "Commodities.Index.BRENT/USD": "kraken:PF_BRENTOILUSD" }; // symbol -> free stand-in product on Coinbase
export const proxyInfo = { ratio: 1, n: 0, at: 0, src: "" }; // Pyth price / stand-in price, learned from settled markets
const PRFILE = path.join(process.env.DATA_DIR || "./data", "proxy-ratio.json");
try { const j = JSON.parse(fs.readFileSync(PRFILE, "utf8")); if (j && j.ratio > 0.97 && j.ratio < 1.03) Object.assign(proxyInfo, j); } catch {}
const KINFO = {}; // Kraken stand-ins (silver, oil): each keeps its own learned ratio, apart from gold's and from each other
function krakenInfo(stand) {
  if (!KINFO[stand]) { const file = path.join(process.env.DATA_DIR || "./data", "proxy-ratio-" + stand.replace(/\W/g, "").toLowerCase() + ".json"), info = { ratio: 1, n: 0, at: 0, src: "" }; try { const j = JSON.parse(fs.readFileSync(file, "utf8")); if (j && j.ratio > 0.97 && j.ratio < 1.03) Object.assign(info, j); } catch {} KINFO[stand] = { info, file }; }
  return KINFO[stand];
}
const pythKey = () => process.env.PYTH_API_KEY || "";
async function fetchProMinutes(fromSec, toSec, symbol, key, stop) {
  const map = new Map(), step = 720 * 60; let bad = 0, ok = 0;
  for (let a = Math.floor(fromSec / 60) * 60; a < toSec; a += step) {
    if (stop && stop()) { map.cancelled = true; break; }
    const b = Math.min(a + step, Math.ceil(toSec / 60) * 60);
    const u = "https://pyth.dourolabs.app/v1/fixed_rate@200ms/history?symbol=" + encodeURIComponent(symbol) + "&resolution=1&from=" + a + "&to=" + b;
    try { const j = await feeds.getJson(u, { pyth: true, headers: { Authorization: "Bearer " + key } }); ok++; if (j && j.s === "ok" && Array.isArray(j.t)) j.t.forEach((t, i) => { if (j.c[i] > 0) map.set(Number(t), Number(j.c[i])); }); }
    catch (e) { bad++; state.warn = "Pyth Pro history: " + String(e.message || e).slice(0, 120); if (!ok && bad >= 3) break; } // a bad key fails fast instead of looping
  }
  return map;
}
// Thinly traded minutes have no candle: carry the last price forward (up to maxGap seconds) so every lookback minute has a price.
function fillGaps(map, fromSec, toSec, maxGap = 1800) {
  let last = 0, lastT = 0;
  for (let t = Math.floor(fromSec / 60) * 60; t <= toSec; t += 60) {
    const v = map.get(t);
    if (v > 0) { last = v; lastT = t; } else if (last > 0 && t - lastT <= maxGap) map.set(t, last);
  }
}
// Scale the stand-in to Pyth: the reference for a market's close is its own settle value, else the next window's target (= Pyth price at that boundary).
function calibrate(map, refs, tag, info = proxyInfo, file = PRFILE) {
  const tgAt = new Map(); for (const r of refs || []) if (r && r.tg > 0) tgAt.set(r.close, r.tg);
  const q = [];
  for (const r of refs || []) { const ref = r.ex > 0 ? r.ex : tgAt.get(r.close + 900); const v = map.get(Math.floor(r.close / 60) * 60 - 60); if (ref > 0 && v > 0) q.push(ref / v); }
  if (q.length < 8) { if (info.n > 0) { for (const [k, v] of map) map.set(k, v * info.ratio); return true; } return false; } // too few consecutive markets here: reuse the last measured ratio
  q.sort((x, y) => x - y); const med = q[q.length >> 1], lo = q[Math.floor(q.length * 0.1)], hi = q[Math.floor(q.length * 0.9)];
  if (!(med > 0.97 && med < 1.03) || hi - lo > 0.02) { state.warn = tag + " price check failed (ratio " + med.toFixed(4) + ", spread " + (hi - lo).toFixed(4) + "); using unscaled stand-in"; return false; }
  for (const [k, v] of map) map.set(k, v * med);
  Object.assign(info, { ratio: med, n: q.length, at: Date.now(), src: tag });
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(info)); } catch {}
  console.log("PROXY-CALIBRATED", tag, "ratio", med.toFixed(5), "from", q.length, "markets");
  return true;
}
export const priceSourceOk = (a) => { const p = ((COINS[a] || {}).product) || ""; return !/^(Metal|Commodities)\./.test(p) || !!pythKey() || !!PROXY[p]; };
// Kraken Futures public chart candles (no key): 1-minute closes of a perpetual, keyed by candle start (sec) like the Coinbase reader.
export async function fetchKrakenMinutes(fromSec, toSec, symbol, stop = null) {
  const map = new Map(); let bad = 0, cur = Math.floor(fromSec / 60) * 60, guard = 0;
  for (const tick of ["spot", "trade"]) {
    cur = Math.floor(fromSec / 60) * 60; guard = 0;
    while (cur < toSec && guard++ < 400) {
      if (stop && stop()) { map.cancelled = true; return map; }
      const u = "https://futures.kraken.com/api/charts/v1/" + tick + "/" + symbol + "/1m?from=" + cur + "&to=" + Math.min(cur + 1200 * 60, Math.ceil(toSec / 60) * 60);
      let j; try { j = await feeds.getJson(u); } catch (e) { state.warn = "Silver history: " + String(e.message || e).slice(0, 120); if (++bad >= 3) break; continue; }
      const c = (j && Array.isArray(j.candles)) ? j.candles : []; let last = 0;
      for (const x of c) { const t = Math.floor(Number(x.time) / 1000 / 60) * 60, v = Number(x.close); if (v > 0 && t > 0) { map.set(t, v); if (t > last) last = t; } }
      cur = last > cur ? last + 60 : Math.min(cur + 1200 * 60, Math.ceil(toSec / 60) * 60);
    }
    if (map.size) break; // the spot index had data; only fall back to trades when it had none
  }
  return map;
}
export async function fetchPythMinutes(fromSec, toSec, symbol, stop = null, refs = null) {
  const key = pythKey();
  if (key) { const m = await fetchProMinutes(fromSec, toSec, symbol, key, stop); if (m.cancelled || m.size) return m; }
  const stand = PROXY[symbol];
  if (!stand) { state.warn = "No free price source for " + symbol + ". Add a Pyth API key (PYTH_API_KEY) on the server to download it."; return new Map(); }
  const kr = stand.startsWith("kraken:"), map = kr ? await fetchKrakenMinutes(fromSec, toSec, stand.slice(7), stop) : await fetchBtcMinutes(fromSec, toSec, stand, stop); // Kraken Futures or Coinbase candles
  if (map.cancelled) return map;
  fillGaps(map, fromSec, toSec);
  if (kr) { const k = krakenInfo(stand); calibrate(map, refs, stand, k.info, k.file); } else calibrate(map, refs, stand);
  return map;
}
export async function fetchBtcMinutes(fromSec, toSec, product = "BTC-USD", stop = null, refs = null) {
  const map = new Map(); let n = 0, bad = 0; const total = Math.ceil((toSec - fromSec) / (290 * 60)); // candle start (sec) -> close
  if (/^(Metal|Commodities)\./.test(product)) return fetchPythMinutes(fromSec, toSec, product, stop, refs);
  for (let a = Math.floor(fromSec / 60) * 60; a < toSec; a += 290 * 60) {
    if (stop && stop()) { map.cancelled = true; break; } // admin pressed Stop: quit reading prices now
    const b = Math.min(a + 290 * 60, Math.ceil(toSec / 60) * 60);
    const u = "https://api.exchange.coinbase.com/products/" + product + "/candles?granularity=60&start=" + new Date(a * 1000).toISOString() + "&end=" + new Date(b * 1000).toISOString();
    try { const rows = await feeds.getJson(u); for (const r of rows) if (Array.isArray(r) && r[4] > 0) map.set(Number(r[0]), Number(r[4])); } catch (e) { state.warn = "Bitcoin history: " + String(e.message || e).slice(0, 120); bad++; }
    if (++n % 200 === 0) console.log("PRICE-PROGRESS", product, n + "/" + total, "failed " + bad, "prices " + map.size);
  }
  return map;
}
// Kalshi's own index (BRTI), one reading per minute, saved as the app runs. Used in place of Coinbase wherever we have it.
const BRFILE = path.join(process.env.DATA_DIR || "./data", "brti.json");
export const brtiMin = new Map(); // minute start (sec) -> last BRTI price seen in that minute
let btcBias = 0; // Coinbase minus BRTI, dollars (measured live); removed from Coinbase-only minutes
export const setBtcBias = (x) => { if (Number.isFinite(x)) btcBias = x; };
let curMin = 0, curVal = 0;
export function noteBrti(p, tMs = Date.now()) {
  const m = Math.floor(tMs / 60000) * 60;
  if (curMin && m !== curMin && curVal > 0) { brtiMin.set(curMin, curVal); if (brtiMin.size > 5000) { const keys = [...brtiMin.keys()].sort((a, b) => a - b); for (const k of keys.slice(0, brtiMin.size - 4500)) brtiMin.delete(k); } }
  curMin = m; curVal = p;
}
export function saveBrti() { try { fs.mkdirSync(path.dirname(BRFILE), { recursive: true }); fs.writeFileSync(BRFILE, JSON.stringify([...brtiMin])); } catch {} }
export function loadBrti() { try { for (const [k, v] of JSON.parse(fs.readFileSync(BRFILE, "utf8"))) brtiMin.set(k, v); } catch {} return brtiMin.size; }
export function buildBtc(map, closeSec) {
  const b = new Float32Array(B_LEN); let n = 0;
  for (let k = 0; k < B_LEN; k++) { const t = closeSec - k * 60 - 60, br = brtiMin.get(t), v = br > 0 ? br : map.get(t) > 0 ? map.get(t) - btcBias : 0; if (v > 0) { b[k] = v; n++; } }
  return n >= 20 && b[1] > 0 && b[2] > 0 ? b : null;
}

// Shared pacing for every request to Kalshi: slows down when it answers 429 (too many requests), speeds back up while things go well.
let paceMs = 150;
const slower = () => { paceMs = Math.min(2500, paceMs * 2); }, faster = () => { paceMs = Math.max(150, Math.round(paceMs * 0.92)); };
export const _pace = () => paceMs;
// Live trading comes first: while the live market lookup is failing (the server calls yieldToLive), downloads wait; and every download request keeps a minimum gap, whatever number of them run at once.
let liveHold = 0, nextAt = 0;
export const yieldToLive = (ms) => { liveHold = Math.max(liveHold, Date.now() + ms); };
export const _liveHold = () => liveHold;
const MIN_GAP = Number(process.env.DL_MIN_GAP_MS) || 250; // 429 answers still double the pace (slower()), so this backs off by itself if Kalshi pushes back
async function gate() { for (;;) { const n = Date.now(); if (n < liveHold) { await sleep(Math.min(2000, liveHold - n)); continue; } if (nextAt > n) { await sleep(nextAt - n); continue; } nextAt = Date.now() + Math.max(paceMs, MIN_GAP); return; } }
// Kalshi downloads can be signed with the server key (the server sets this): a signed request is limited per account, not per shared server address.
export const auth = { sign: null };
// Gold, silver and other metals come from Pyth, not Kalshi: they get their own gentle pacing and a few quick retries, so a Pyth hiccup never stalls the whole download or slows Kalshi requests.
let pythNext = 0;
async function pythJson(url, extra) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    const w = pythNext - Date.now(); if (w > 0) await sleep(w); pythNext = Date.now() + 450;
    try {
      const r = await fetch(url, { headers: { ...HEADERS, ...((extra && extra.headers) || {}) }, signal: AbortSignal.timeout(20000) }); const text = await r.text();
      if (r.status === 429 || r.status >= 500) { last = new Error("Pyth prices answered HTTP " + r.status); pythNext = Date.now() + 3000 * (attempt + 1); continue; }
      if (!r.ok) { const e = new Error("Pyth prices HTTP " + r.status); e.status = r.status; throw e; }
      return JSON.parse(text);
    } catch (e) { if (e.status) throw e; last = new Error(e.name === "TimeoutError" ? "Pyth timeout" : "Pyth network error"); await sleep(1000 * (attempt + 1)); }
  }
  throw last;
}
async function getJson(url, opts) {
  if ((opts && opts.pyth) || !url.startsWith(BASE)) return pythJson(url, opts); // price feeds (Coinbase, Pyth) are not Kalshi: they never wait on Kalshi's rate limit or the live-trading pause
  let last;
  for (let attempt = 0; attempt < 12; attempt++) {
    await gate(); // a rate limit (429) is waited out for a few minutes before giving up
    try {
      const hd = auth.sign && url.startsWith(BASE) ? { ...HEADERS, ...auth.sign(url) } : HEADERS;
      const r = await fetch(url, { headers: hd, signal: AbortSignal.timeout(45000) });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500) { last = new Error(r.status === 429 ? "Kalshi is rate limiting right now (HTTP 429)" : "HTTP " + r.status); if (r.status === 429) slower(); const ra = Number(r.headers.get("retry-after")); await sleep(Math.min(r.status === 429 ? 30000 : 15000, ra > 0 ? ra * 1000 : 1500 * 2 ** attempt)); continue; }
      faster();
      if (!r.ok) { const e = new Error("HTTP " + r.status + " " + text.slice(0, 160)); e.status = r.status; throw e; }
      return JSON.parse(text);
    } catch (e) { if (e.status) throw e; last = new Error(e.name === "TimeoutError" ? "timeout" : "network error: " + (e.cause?.code || e.message)); await sleep(1500 * (attempt + 1)); }
  }
  throw last;
}

export const feeds = { getJson }; // overridable in tests

// The history is saved in DATA_DIR after each download, so a restart (or deploy, with a volume) only downloads the markets that settled since.
const PERSIST = process.env.HISTORY_PERSIST !== "0"; // saved by default: a restart then only downloads what is new (set HISTORY_PERSIST=0 to keep it in memory only)
export function save() {
  if (!PERSIST) return;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ v: 5, asset: activeAsset, at: Date.now(), s: samples.map((x) => [x.cat, x.close, x.won ? 1 : 0, Buffer.from(x.p).toString("base64"), x.ev || null, x.tg ?? null, x.b ? Buffer.from(x.b.buffer, x.b.byteOffset, x.b.byteLength).toString("base64") : null]) }));
  } catch {}
}
export function load() {
  if (!PERSIST) return 0;
  try {
    const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (j.v !== 5 || j.asset !== activeAsset || !Array.isArray(j.s)) return 0; // older files mixed every crypto series
    samples = j.s.map(([cat, close, won, b64, ev, tg, bb]) => { let b = null; if (bb) { const u = Buffer.from(bb, "base64"); const f = new Float32Array(u.length / 4); for (let i = 0; i < f.length; i++) f[i] = u.readFloatLE(i * 4); if (f.length === B_LEN) b = f; } return { cat, asset: activeAsset, close, won: !!won, ev, tg: tg ?? null, b, p: new Uint8Array(Buffer.from(b64, "base64")) }; }).filter((x) => x.p.length === MAX_H + 1 && x.cat === CATEGORY);
    state.used = samples.length; state.finished = j.at; state.status = samples.length ? "done" : "idle";
    return samples.length;
  } catch { return 0; }
}

// Every settled market of one series closing after fromSec: recent ones come from the live endpoint, older ones from the historical endpoint.
// Admin cancel: bumping the epoch makes every running download stop reading, keep what it already has and finish; `paused` also stops the automatic keepers until resumed.
// Admin controls act on one market type at a time ("crypto" or "comm"); a stop bumps that group's epoch, so running downloads of the other group are untouched.
const COMM_COINS = new Set(["WTI", "BRENT", "NATGAS", "COPPER", "PLATINUM", "PALLADIUM", "GOLD", "SILVER"]);
export const grp = (a) => (COMM_COINS.has(a) ? "comm" : "crypto");
const grpSeries = (series) => { for (const [c, v] of Object.entries(COINS)) if (v.series === series) return grp(c); return "crypto"; };
const EP = { crypto: 0, comm: 0 }, PA = { crypto: false, comm: true } /* commodity (gold, silver, oil...) downloads are retired: this group stays paused */, gs = (g) => (g === "crypto" || g === "comm" ? [g] : ["crypto", "comm"]);
export const downloadsPaused = (g) => (g === "crypto" || g === "comm" ? PA[g] : PA.crypto && PA.comm);
export function cancelDownloads(g) { for (const x of gs(g)) { EP[x]++; PA[x] = true; } }
export function resumeDownloads(g) { for (const x of gs(g)) if (x !== "comm") PA[x] = false; }
export function pauseDownloads(g) { for (const x of gs(g)) PA[x] = true; } // lets what is running finish its pass, but starts nothing new until resumed
async function listSettled(series, fromSec, phase = () => {}, recentOnly = false) {
  const G = grpSeries(series), ep = EP[G], out = new Map();
  const take = (m, live) => {
    if (m.result !== "yes" && m.result !== "no") return;
    const close = Date.parse(m.close_time) / 1000; if (!(close >= fromSec) || out.has(close) || !(num(m.floor_strike) > 0)) return;
    out.set(close, { ticker: m.ticker, won: m.result === "yes", close, tg: num(m.floor_strike), ex: num(m.expiration_value), ev: m.event_ticker || null, live });
  };
  const pageAll = async (pth, params, live, label) => {
    let cursor = "", pages = 0;
    do {
      const u = new URL(BASE + pth); for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v); u.searchParams.set("limit", "1000"); if (cursor) u.searchParams.set("cursor", cursor);
      const j = await feeds.getJson(u.toString());
      for (const m of j.markets || []) take(m, live);
      cursor = j.cursor || ""; pages++; phase(label + " " + pages);
    } while (cursor && pages < 80 && ep === EP[G]);
  };
  let err = null;
  try { await pageAll("/markets", { series_ticker: series, status: "settled", min_close_ts: String(Math.floor(fromSec)) }, true, "recent markets"); } catch (e) { err = "recent markets: " + String(e.message || e).slice(0, 120); }
  if (!recentOnly) try { await pageAll("/historical/markets", { series_ticker: series }, false, "older markets"); } catch (e) { err = "older markets: " + String(e.message || e).slice(0, 120); if (!out.size) throw e; }
  return { markets: [...out.values()], warn: err };
}
// One market's price path (YES cents for each of the last minutes), from whichever endpoint holds it.
async function readPath(series, m) {
  const mk = (live) => { const u = new URL(BASE + (live ? "/series/" + series + "/markets/" : "/historical/markets/") + encodeURIComponent(m.ticker) + "/candlesticks"); u.searchParams.set("start_ts", String(Math.floor(m.close - (MAX_H + MAX_AGE_H + 1) * 60))); u.searchParams.set("end_ts", String(Math.floor(m.close))); u.searchParams.set("period_interval", "1"); return u.toString(); };
  let j; try { j = await feeds.getJson(mk(!!m.live)); } catch (e) { if (e.status === 404 || e.status === 400) j = await feeds.getJson(mk(!m.live)); else throw e; }
  return buildPath(j.candlesticks || [], m.close);
}

export async function run({ days = 60, budgetMs = 40 * 60 * 1000, workersN = 3 } = {}) {
  if (state.status === "running") return;
  const G = grp(activeAsset), ep = EP[G], asset = activeAsset, series = activeSeries();
  const fresh = samples.filter((s) => !s.deep).length === 0; // first run publishes progressively; later runs swap at the end
  const next = fresh ? samples : [];
  Object.assign(state, { status: "running", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 1, started: Date.now(), error: null, warn: null });
  try {
    const { markets, warn } = await listSettled(series, Date.now() / 1000 - days * 86400);
    if (warn) state.warn = warn;
    markets.sort((a, b) => b.close - a.close); // newest first, so a partial run still has the freshest data
    const skip = new Set(samples.map((s) => s.close)); // already held (including the tester's deeper history)
    const queue = markets.filter((m) => !skip.has(m.close));
    state.sampled = queue.length;
    const worker = async () => {
      for (;;) {
        const m = queue.shift(); if (!m) return;
        if (ep !== EP[G]) { queue.length = 0; return; } // cancelled by the admin
        if (asset !== activeAsset) return; // switched to another token mid-download
        try {
          const { path: p, valid } = await readPath(series, m);
          if (valid >= 1) { next.push({ cat: CATEGORY, asset, close: m.close, won: m.won, ev: m.ev, tg: m.tg, b: null, p }); state.used++; if (fresh && state.used % 100 === 0) save(); } else state.skipped++;
        } catch (e) { state.skipped++; state.warn = String(e.message || e).slice(0, 200); }
        if (Date.now() - state.started > budgetMs) { queue.length = 0; return; }
        await sleep(paceMs);
      }
    };
    await Promise.all(Array.from({ length: workersN }, worker));
    if (asset !== activeAsset) return;
    state.seriesDone = 1;
    // attach Bitcoin prices so the distance-to-target strategies can be tested
    if (next.length) {
      const lo = Math.min(...next.map((s) => s.close)) - B_LEN * 60 - 120, hi = Math.max(...next.map((s) => s.close)) + 60;
      const map = await fetchBtcMinutes(lo, hi, "BTC-USD", () => ep !== EP[G]);
      if (map.cancelled) { state.status = "idle"; if (samples.length) save(); return; }
      for (const s of next) if (s.tg > 0) s.b = buildBtc(map, s.close);
      state.btcMarkets = next.filter((s) => s.b).length;
    }
    if (asset !== activeAsset) return;
    if (!fresh) { if (next.length) samples = mergeKeep(samples, next); } else samples = next.slice(); // new array so cached strategies are recomputed with the Bitcoin data
    if (ep !== EP[G]) { state.status = "idle"; if (samples.length) save(); return; } // cancelled: keep what was read, and do not count it as finished
    state.status = "done"; state.finished = Date.now();
    if (samples.length) save();
  } catch (e) {
    state.status = samples.length ? "done" : "error"; state.error = String(e.message || e);
  }
}

const mergeKeep = (a, b) => { const cut = Date.now() / 1000 - 400 * 86400; return [...a, ...b].filter((x) => x.close >= cut).sort((x, y) => x.close - y.close); }; // a new array, so cached strategies are recomputed
export function summary() {
  const cats = {}; for (const s of samples) cats[s.cat] = (cats[s.cat] || 0) + 1;
  return { state, total: samples.length, categories: cats };
}

// Deeper history for the bot tester: Bitcoin 15-minute markets going back up to 365 days, a fixed number per day (evenly spaced through the day).
const DEEPFILE = path.join(process.env.DATA_DIR || "./data", "deep.json");
const encS = (x) => [x.close, x.won ? 1 : 0, Buffer.from(x.p).toString("base64"), x.ev || null, x.tg ?? null, Buffer.from(x.b.buffer, x.b.byteOffset, x.b.byteLength).toString("base64")];
const decS = ([close, won, b64, ev, tg, bb]) => { const u = Buffer.from(bb, "base64"), b = new Float32Array(u.length / 4); for (let i = 0; i < b.length; i++) b[i] = u.readFloatLE(i * 4); return { cat: CATEGORY, close, won: !!won, ev, tg, b, p: new Uint8Array(Buffer.from(b64, "base64")), deep: true, asset: activeAsset }; };
const deepSamples = () => samples.filter((s) => s.deep);
export function deepExport() { return { v: 1, days: deep.days, at: deep.finished || Date.now(), s: deepSamples().map(encS) }; }
export function deepImport(j, force = false) {
  try {
    if (!j || !Array.isArray(j.s) || (!force && deepSamples().length)) return 0;
    const rows = j.s.map(decS).filter((x) => x.p.length === MAX_H + 1 && x.b.length === B_LEN && x.close > 0);
    if (!rows.length) return 0;
    const have = new Set(samples.filter((s) => !s.deep).map((s) => s.close));
    samples = samples.filter((s) => !s.deep).concat(rows.filter((x) => !have.has(x.close)));
    Object.assign(deep, { days: Number(j.days) || deep.days, finished: Number(j.at) || Date.now(), status: deep.status === "running" ? "running" : "done" });
    return rows.length;
  } catch { return 0; }
}
export function saveDeep() { try { fs.mkdirSync(path.dirname(DEEPFILE), { recursive: true }); fs.writeFileSync(DEEPFILE, JSON.stringify(deepExport())); } catch {} }
export function loadDeep() { try { return deepImport(JSON.parse(fs.readFileSync(DEEPFILE, "utf8"))); } catch { return 0; } }
export const deepInfo = () => { const d = deepSamples(); return { ...deep, keeper: keep.BTC || null, count: d.length, oldest: d.length ? Math.min(...d.map((s) => s.close)) * 1000 : null }; };
export const deep = { status: "idle", days: 0, phase: "", done: 0, total: 0, added: 0, started: 0, finished: 0, error: null };
// A coin whose last full pass found nothing new to download is "caught up": its daily pass then lists only the last few days, and a full pass is repeated weekly to be sure.
const CPFILE = path.join(process.env.DATA_DIR || "./data", "hist-complete.json");
let cpMark = {}; try { cpMark = JSON.parse(fs.readFileSync(CPFILE, "utf8")) || {}; } catch {}
const cpSet = (a) => { cpMark[a] = Date.now(); try { fs.mkdirSync(path.dirname(CPFILE), { recursive: true }); fs.writeFileSync(CPFILE, JSON.stringify(cpMark)); } catch {} };
export const quickDays = (a) => { const t = cpMark[a]; if (!t) return 0; const age = Date.now() - t; return age < 7 * 86400000 ? Math.min(30, Math.max(4, Math.ceil(age / 86400000) + 3)) : 0; }; // days to list when caught up, else 0 (= full pass)
export async function deepRun(days, perDay = 12, quick = 0) {
  if (deep.status === "running") return false;
  days = Math.max(1, Math.min(365, Math.round(days) || 30));
  const G = grp(activeAsset), ep = EP[G], asset = activeAsset, series = activeSeries();
  Object.assign(deep, { status: "running", days, phase: "Listing past markets", done: 0, total: 0, added: 0, started: Date.now(), finished: 0, error: null, warn: null });
  try {
    const have = new Set(samples.map((s) => s.close)), byDay = new Map(); // anything already saved is never downloaded twice
    const { markets, warn } = await listSettled(series, Date.now() / 1000 - (quick || days) * 86400, (t) => { deep.phase = "Listing past markets (" + t + ")"; }, !!quick);
    if (warn) deep.warn = warn;
    for (const m of markets) { if (have.has(m.close)) continue; const d = Math.floor(m.close / 86400); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(m); }
    const queue = [];
    for (const arr of byDay.values()) { arr.sort((a, b) => a.close - b.close); const n = Math.min(quick ? 96 : perDay, arr.length); for (let i = 0; i < n; i++) queue.push(arr[Math.floor(((i + 0.5) * arr.length) / n)]); }
    if (!quick && !queue.length && !warn) cpSet("BTC");
    deep.total = queue.length; deep.phase = "Reading prices"; const fresh = [];
    const worker = async () => { for (;;) { const m = queue.shift(); if (!m || asset !== activeAsset) return; if (ep !== EP[G]) { queue.length = 0; return; }
      try { const { path: p, valid } = await readPath(series, m); if (valid >= 1) fresh.push({ cat: CATEGORY, asset, close: m.close, won: m.won, ev: m.ev, tg: m.tg, b: null, p, deep: true }); }
      catch (e) { deep.warn = String(e.message || e).slice(0, 160); }
      deep.done++; await sleep(paceMs); } };
    await Promise.all(Array.from({ length: 3 }, worker));
    if (asset !== activeAsset) { deep.status = "idle"; return true; }
    if (fresh.length) {
      deep.phase = "Reading Bitcoin prices";
      const lo = Math.min(...fresh.map((s) => s.close)) - B_LEN * 60 - 120, hi = Math.max(...fresh.map((s) => s.close)) + 60, map = await fetchBtcMinutes(lo, hi, "BTC-USD", () => ep !== EP[G]);
      for (const s of fresh) s.b = buildBtc(map, s.close);
      const ok = fresh.filter((s) => s.b); samples = mergeKeep(samples, ok); deep.added = ok.length; saveDeep();
    }
    if (ep !== EP[G]) { deep.status = "idle"; deep.finished = 0; return true; } // cancelled: keep what was read, so the next pass finishes the rest
    deep.status = "done"; deep.finished = Date.now();
  } catch (e) { deep.status = "error"; deep.error = String(e.message || e).slice(0, 200); }
  return true;
}

// ---- Deeper history for other coins (ETH, SOL), kept apart from Bitcoin so the tester can replay any of them ----
export const COINS = { BTC: { series: "KXBTC15M", product: "BTC-USD", label: "Bitcoin" }, ETH: { series: "KXETH15M", product: "ETH-USD", label: "Ethereum" }, SOL: { series: "KXSOL15M", product: "SOL-USD", label: "Solana" }, XRP: { series: "KXXRP15M", product: "XRP-USD", label: "XRP" }, DOGE: { series: "KXDOGE15M", product: "DOGE-USD", label: "Dogecoin" }, BNB: { series: "KXBNB15M", product: "BNB-USD", label: "BNB" }, NEAR: { series: "KXNEAR15M", product: "NEAR-USD", label: "NEAR" }, GOLD: { series: "KXGOLD15M", product: "Metal.XAU/USD", src: "pyth", label: "Gold" }, SILVER: { series: "KXSILVER15M", product: "Metal.XAG/USD", src: "pyth", label: "Silver" }, WTI: { series: "KXWTI15M", product: "Commodities.Index.PYTHOIL/USD", src: "pyth", label: "WTI Oil" }, BRENT: { series: "KXBRENT15M", product: "Commodities.Index.BRENT/USD", src: "pyth", label: "Brent Oil" }, NATGAS: { series: "KXNATGAS15M", product: "Commodities.Index.NATGAS/USD", src: "pyth", label: "Natural Gas" }, COPPER: { series: "KXCOPPER15M", product: "Commodities.Index.COPPER/USD", src: "pyth", label: "Copper" }, PLATINUM: { series: "KXPLATINUM15M", product: "Metal.XPT/USD", src: "pyth", label: "Platinum" }, PALLADIUM: { series: "KXPALLADIUM15M", product: "Metal.XPD/USD", src: "pyth", label: "Palladium" } };
export const coinOk = (c) => Object.prototype.hasOwnProperty.call(COINS, c);
const xs = {};
const XS = (a) => xs[a] || (xs[a] = { samples: [], deep: { status: "idle", days: 0, phase: "", done: 0, total: 0, added: 0, started: 0, finished: 0, error: null } });
const buildCoin = (map, closeSec) => { const b = new Float32Array(B_LEN); let n = 0; for (let k = 0; k < B_LEN; k++) { const v = map.get(closeSec - k * 60 - 60); if (v > 0) { b[k] = v; n++; } } return n >= 20 && b[1] > 0 && b[2] > 0 ? b : null; };
const xFile = (a) => path.join(process.env.DATA_DIR || "./data", "deep-" + a + ".json");
export const samplesFor = (a) => (a === "BTC" || !coinOk(a) ? samples : XS(a).samples);
export const deepInfoFor = (a) => { if (a === "BTC" || !coinOk(a)) return deepInfo(); const s = XS(a); return { ...s.deep, keeper: keep[a] || null, count: s.samples.length, oldest: s.samples.length ? Math.min(...s.samples.map((x) => x.close)) * 1000 : null }; };
export function deepExportFor(a) { if (a === "BTC" || !coinOk(a)) return deepExport(); const s = XS(a); return { v: 1, coin: a, days: s.deep.days, at: s.deep.finished || Date.now(), s: s.samples.map(encS) }; }
export function deepImportFor(a, j, force = false) {
  if (a === "BTC" || !coinOk(a)) return deepImport(j, force);
  try {
    const s = XS(a); if (!j || !Array.isArray(j.s) || (!force && s.samples.length)) return 0;
    const rows = j.s.map(decS).map((x) => ({ ...x, asset: a })).filter((x) => x.p.length === MAX_H + 1 && x.b.length === B_LEN && x.close > 0);
    if (!rows.length) return 0;
    s.samples = rows; Object.assign(s.deep, { days: Number(j.days) || s.deep.days, finished: Number(j.at) || Date.now(), status: s.deep.status === "running" ? "running" : "done" });
    return rows.length;
  } catch { return 0; }
}
export function saveDeepFor(a) { if (a === "BTC" || !coinOk(a)) return saveDeep(); try { fs.mkdirSync(path.dirname(xFile(a)), { recursive: true }); fs.writeFileSync(xFile(a), JSON.stringify(deepExportFor(a))); } catch {} }
export function loadDeepFor(a) { if (a === "BTC" || !coinOk(a)) return loadDeep(); try { return deepImportFor(a, JSON.parse(fs.readFileSync(xFile(a), "utf8"))); } catch { return 0; } }
export async function deepRunFor(a, days, perDay = 12, viaKeeper = false, quick = 0) {
  if (a === "BTC" || !coinOk(a)) return deepRun(days, perDay, quick);
  const S = XS(a), d = S.deep; if (d.status === "running" || (!viaKeeper && keep[a] && keep[a].status === "running")) return false;
  days = Math.max(1, Math.min(365, Math.round(days) || 30));
  const G = grp(a), ep = EP[G], { series, product } = COINS[a];
  Object.assign(d, { status: "running", days, phase: "Listing past markets", done: 0, total: 0, added: 0, started: Date.now(), finished: 0, error: null, warn: null });
  try {
    const byDay = new Map();
    const { markets, warn } = await listSettled(series, Date.now() / 1000 - (quick || days) * 86400, (t) => { d.phase = "Listing past markets (" + t + ")"; }, !!quick);
    if (warn) d.warn = warn;
    const held = new Set(S.samples.map((x) => x.close)); // already saved: never downloaded twice
    for (const m of markets) { if (held.has(m.close)) continue; const k = Math.floor(m.close / 86400); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(m); }
    const queue = [];
    for (const arr of byDay.values()) { arr.sort((x, y) => x.close - y.close); const n = Math.min(quick ? 96 : perDay, arr.length); for (let i = 0; i < n; i++) queue.push(arr[Math.floor(((i + 0.5) * arr.length) / n)]); }
    if (!quick && !queue.length && !warn) cpSet(a);
    d.total = queue.length; d.phase = "Reading prices"; const fresh = [];
    const worker = async () => { for (;;) { const m = queue.shift(); if (!m) return; if (ep !== EP[G]) { queue.length = 0; return; }
      try { const { path: p, valid } = await readPath(series, m); if (valid >= 1) fresh.push({ cat: CATEGORY, asset: a, close: m.close, won: m.won, ev: m.ev, tg: m.tg, ex: m.ex, b: null, p, deep: true }); }
      catch (e) { d.warn = String(e.message || e).slice(0, 160); }
      d.done++; await sleep(paceMs); } };
    await Promise.all(Array.from({ length: 3 }, worker));
    if (fresh.length) {
      d.phase = "Reading " + COINS[a].label + " prices";
      const lo = Math.min(...fresh.map((s) => s.close)) - B_LEN * 60 - 120, hi = Math.max(...fresh.map((s) => s.close)) + 60, map = await fetchBtcMinutes(lo, hi, product, () => ep !== EP[G], fresh);
      for (const s of fresh) s.b = buildCoin(map, s.close);
      const ok = fresh.filter((s) => s.b); if (ok.length) addSamples(a, ok); d.added = ok.length; saveDeepFor(a);
    }
    if (ep !== EP[G]) { d.status = "idle"; d.finished = 0; return true; }
    d.status = "done"; d.finished = Date.now();
  } catch (e) { d.status = "error"; d.error = String(e.message || e).slice(0, 200); }
  return true;
}

// ---- Keeper: Ethereum and Solana get the same history as Bitcoin, downloaded once and saved ----
// Bitcoin has (1) every settled market of the last 60 days and (2) a year of sampled markets. Each coin below gets the same two sets, with the same Coinbase minute prices
// for the distance-to-target strategies. Everything is merged by market close time into one list and saved in DATA_DIR (deep-ETH.json, deep-SOL.json), so a restart or a
// redeploy only downloads what is new. Every hour the keeper looks for markets that settled since the last check; once a day it adds the new days to the year of history.
export function addSamples(a, rows) {
  const S = XS(a), m = new Map(S.samples.map((x) => [x.close, x]));
  for (const r of rows) if (!m.has(r.close)) m.set(r.close, { ...r, asset: a });
  const cut = Date.now() / 1000 - 400 * 86400; // keep a bit over a year
  S.samples = [...m.values()].filter((x) => x.close >= cut).sort((x, y) => x.close - y.close); // a new array, so cached strategies are recomputed
}
export const keep = {}; // coin -> { status, phase, done, total, lastCheck, lastDeep, added, error }
const KS = (a) => keep[a] || (keep[a] = { status: "idle", phase: "", done: 0, total: 0, lastCheck: 0, lastDeep: 0, added: 0, error: null });
// Every settled market of the last `days` that is not saved yet (all of them, not a sample).
export async function recentFor(a, days = 60, budgetMs = 40 * 60 * 1000) {
  if (!coinOk(a) || a === "BTC") return 0;
  const G = grp(a), ep = EP[G], S = XS(a), k = KS(a), { series, product } = COINS[a];
  const { markets, warn } = await listSettled(series, Date.now() / 1000 - days * 86400, (t) => { k.phase = "Listing " + COINS[a].label + " markets (" + t + ")"; });
  if (warn) k.error = warn;
  const held = new Set(S.samples.map((x) => x.close)), queue = markets.filter((m) => !held.has(m.close)).sort((x, y) => y.close - x.close);
  k.total = queue.length; k.done = 0; k.phase = "Reading " + COINS[a].label + " prices"; const t0 = Date.now(), fresh = [];
  const worker = async () => { for (;;) { const m = queue.shift(); if (!m) return; if (ep !== EP[G]) { queue.length = 0; return; }
    try { const { path: p, valid } = await readPath(series, m); if (valid >= 1) fresh.push({ cat: CATEGORY, asset: a, close: m.close, won: m.won, ev: m.ev, tg: m.tg, ex: m.ex, b: null, p, deep: false }); } catch (e) { k.error = String(e.message || e).slice(0, 160); }
    k.done++; if (Date.now() - t0 > budgetMs) { queue.length = 0; return; } await sleep(paceMs); } };
  await Promise.all(Array.from({ length: 3 }, worker));
  if (!fresh.length) return 0;
  k.phase = "Reading " + COINS[a].label + " spot prices";
  const lo = Math.min(...fresh.map((x) => x.close)) - B_LEN * 60 - 120, hi = Math.max(...fresh.map((x) => x.close)) + 60, map = await fetchBtcMinutes(lo, hi, product, () => ep !== EP[G], fresh);
  const ok = fresh.filter((x) => (x.b = buildCoin(map, x.close)));
  if (ok.length) { addSamples(a, ok); saveDeepFor(a); }
  return ok.length;
}
// One pass for one coin: first time everything (60 days of every market + a year sampled), afterwards only what is new.
export let onKeep = null; export const setOnKeep = (f) => { onKeep = f; }; // server hook: told when a coin's first full download finishes or fails
export const forceDeepFor = (a) => { KS(a).lastDeep = 0; };
export async function keepCoin(a, force = false) {
  if (!coinOk(a) || a === "BTC") return false;
  if (!priceSourceOk(a)) { const k = KS(a); k.status = "error"; k.phase = ""; k.error = "No free price source for " + COINS[a].label + " yet. Add a Pyth API key (PYTH_API_KEY) on the server to download it."; return false; }
  const G = grp(a); if (PA[G] && !force) return false; const ep = EP[G];
  const S = XS(a), k = KS(a); if (k.status === "running" || S.deep.status === "running") return false;
  Object.assign(k, { status: "running", error: null, added: 0 });
  try {
    const first = !S.samples.length;
    k.added += await recentFor(a, first ? 60 : 3); if (ep !== EP[G]) { k.status = "idle"; k.phase = ""; return true; } // cancelled
    if (first || Date.now() - k.lastDeep > 23 * 3600 * 1000) { // a year of sampled markets; later passes only add the days that are new
      k.phase = "Reading " + COINS[a].label + " year of history"; const n0 = S.samples.length;
      S.deep.status = "idle"; await deepRunFor(a, 365, 12, true); k.added += Math.max(0, S.samples.length - n0); k.lastDeep = ep === EP[G] ? Date.now() : 0;
    }
    if (ep !== EP[G]) { k.status = "idle"; k.phase = ""; return true; }
    k.status = "done"; k.phase = ""; k.lastCheck = Date.now();
    if (first && onKeep) { try { onKeep({ coin: a, label: COINS[a].label, ok: true, count: S.samples.length }); } catch {} }
  } catch (e) { k.status = "error"; k.error = String(e.message || e).slice(0, 200); if (onKeep && !S.samples.length) { try { onKeep({ coin: a, label: COINS[a].label, ok: false, error: k.error }); } catch {} } }
  return true;
}
export const forceDeepCheck = () => { for (const c of Object.keys(COINS)) KS(c).lastDeep = 0; }; // next keeper pass adds the new day(s) to the year of history
export const keepInfo = (a) => ({ ...KS(a), count: XS(a).samples.length });

// ---- Bitcoin keeper: the last 60 days of every market are now saved too, and topped up every hour (same as Ethereum and Solana) ----
const RECENTFILE = () => path.join(process.env.DATA_DIR || "./data", "recent-BTC.json");
export function saveRecentBtc() { try { const rows = samples.filter((s) => !s.deep && s.b); fs.mkdirSync(path.dirname(RECENTFILE()), { recursive: true }); fs.writeFileSync(RECENTFILE(), JSON.stringify({ v: 1, at: Date.now(), s: rows.map(encS) })); } catch {} }
export function loadRecentBtc() {
  try {
    if (activeAsset !== "BTC" || samples.some((s) => !s.deep)) return 0;
    const j = JSON.parse(fs.readFileSync(RECENTFILE(), "utf8")); if (!j || !Array.isArray(j.s)) return 0;
    const rows = j.s.map(decS).map((x) => ({ ...x, asset: "BTC" })).filter((x) => x.p.length === MAX_H + 1 && x.b.length === B_LEN && x.close > 0);
    if (!rows.length) return 0;
    const have = new Set(samples.map((s) => s.close)); samples = mergeKeep(samples, rows.filter((x) => !have.has(x.close)));
    return rows.length;
  } catch { return 0; }
}
export async function keepBtc(force = false) {
  if (activeAsset !== "BTC" || (PA.crypto && !force)) return false;
  const G = "crypto", ep = EP[G], k = KS("BTC"); if (k.status === "running" || deep.status === "running" || state.status === "running") return false;
  Object.assign(k, { status: "running", error: null, added: 0 });
  try {
    const n0 = samples.length, first = !samples.some((s) => !s.deep);
    await run({ days: first ? 60 : 3 }); // only markets not saved yet are downloaded
    saveRecentBtc(); if (ep !== EP[G]) { k.status = "idle"; k.phase = ""; return true; } // cancelled
    if (!deep.finished || Date.now() - k.lastDeep > 23 * 3600 * 1000) { deep.status = "idle"; await deepRun(365, 12); k.lastDeep = ep === EP[G] ? Date.now() : 0; }
    k.added = Math.max(0, samples.length - n0); if (ep !== EP[G]) { k.status = "idle"; k.phase = ""; return true; } k.status = "done"; k.phase = ""; k.lastCheck = Date.now();
  } catch (e) { k.status = "error"; k.error = String(e.message || e).slice(0, 200); }
  return true;
}
