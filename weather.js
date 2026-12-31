// Weather mode (admin only): live bots on Kalshi daily high-temperature markets.
// Each tick: forecast + station readings -> chance of every temperature bracket -> buy the side that is priced at least `edge` cents cheaper than the model says.
// Buy-only, immediate-or-cancel orders, one order per market side per day. Safety rails: stake per bet, cap per city-day, cap on open money, daily loss stop.
import fs from "fs";
import path from "path";
import { feeC } from "./strategy.js";
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const UA = { "User-Agent": "KashCow/1.0 (weather bot)", Accept: "application/json" };
const FILE = () => path.join(process.env.DATA_DIR || "./data", "weather.json");
// series, name, latitude, longitude, time zone. The settlement station comes from each market's rules (CLIxxx).
export const CITIES = [
  ["KXHIGHNY", "New York", 40.78, -73.97, "America/New_York"], ["KXHIGHLAX", "Los Angeles", 33.94, -118.41, "America/Los_Angeles"],
  ["KXHIGHMIA", "Miami", 25.79, -80.29, "America/New_York"], ["KXHIGHPHIL", "Philadelphia", 39.87, -75.23, "America/New_York"],
  ["KXHIGHCHI", "Chicago", 41.79, -87.75, "America/Chicago"], ["KXHIGHAUS", "Austin", 30.18, -97.68, "America/Chicago"],
  ["KXHIGHTDC", "Washington DC", 38.85, -77.04, "America/New_York"], ["KXHIGHTDAL", "Dallas", 32.9, -97.04, "America/Chicago"],
  ["KXHIGHDEN", "Denver", 39.85, -104.66, "America/Denver"], ["KXHIGHTPHX", "Phoenix", 33.43, -112.01, "America/Phoenix"],
];
// daily LOW-temperature series (same stations as the highs where Kalshi lists both); studied by mirroring the numbers (see weatherbt.js)
export const CITIES_LOW = [
  ["KXLOWTNYC", "New York", 40.78, -73.97, "America/New_York"], ["KXLOWTLAX", "Los Angeles", 33.94, -118.41, "America/Los_Angeles"],
  ["KXLOWTMIA", "Miami", 25.79, -80.29, "America/New_York"], ["KXLOWTPHIL", "Philadelphia", 39.87, -75.23, "America/New_York"],
  ["KXLOWTCHI", "Chicago", 41.79, -87.75, "America/Chicago"], ["KXLOWTAUS", "Austin", 30.18, -97.68, "America/Chicago"],
  ["KXLOWTDEN", "Denver", 39.85, -104.66, "America/Denver"], ["KXLOWTPHX", "Phoenix", 33.43, -112.01, "America/Phoenix"],
  ["KXLOWTATL", "Atlanta", 33.64, -84.43, "America/New_York"], ["KXLOWTMIN", "Minneapolis", 44.88, -93.22, "America/Chicago"],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const fresh = () => ({ armed: true, stake: 3, edge: 8, cityDay: 9, maxOpen: 40, dayLoss: 20, bets: [], events: [], last: {}, since: Date.now() });
export const loadWeather = (file = FILE()) => { try { return { ...fresh(), ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch { return fresh(); } };
const erf = (x) => { const s = x < 0 ? -1 : 1, t = 1 / (1 + 0.3275911 * Math.abs(x)); return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)); };
export const Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
// local clock parts for a time zone
const FMT = {};
export function localParts(ms, tz) {
  const f = (FMT[tz] ||= new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })).formatToParts(new Date(ms)), g = (t) => Number(f.find((p) => p.type === t).value);
  return { y: g("year"), m: g("month"), d: g("day"), h: g("hour") + g("minute") / 60 };
}
export const dayCode = (p) => String(p.y).slice(2) + MON[p.m - 1] + String(p.d).padStart(2, "0"); // 26DEC21
// bracket of a market as whole degrees [lo, hi]
export function bracketOf(m) {
  const t = m.strike_type, fl = m.floor_strike, cp = m.cap_strike;
  if (t === "between" && fl != null && cp != null) return [Number(fl), Number(cp)];
  if (t === "greater" && fl != null) return [Number(fl) + 1, Infinity];
  if (t === "less" && cp != null) return [-Infinity, Number(cp) - 1];
  return null;
}
// how unsure the day's final high still is, by local hour (the afternoon peak is the last big unknown)
export const sigmaAt = (h, haveObs) => (h < 9 ? 2.3 : h < 11 ? 1.8 : h < 13 ? 1.3 : h < 15 ? 0.9 : h < 17 ? 0.6 : 0.4) + (haveObs ? 0 : 0.5);
// chance the day's reported high lands in [lo, hi]: latent high ~ Normal(mu, sigma), reported = rounded value, never below what has already been read (obsMax)
export function bracketProb(lo, hi, mu, sigma, obsMax) {
  const lowCut = obsMax != null ? obsMax - 0.5 : -Infinity, a = Math.max(lo - 0.5, lowCut), b = hi + 0.5;
  if (b <= a) return 0;
  const cdf = (x) => (x === Infinity ? 1 : x === -Infinity ? 0 : Phi((x - mu) / sigma)), c0 = cdf(lowCut), den = 1 - c0;
  if (den < 1e-9) return a <= mu && mu < b ? 1 : 0;
  return Math.min(1, Math.max(0, (cdf(b) - cdf(a)) / den));
}
// model for one city today: {mu, sigma, obsMax}
export function modelFor({ hours, obs, nowH, bias = 0.6 }) {
  const fcAll = hours.length ? Math.max(...hours.map((x) => x.t)) : null, fcLeft = hours.filter((x) => x.h >= Math.floor(nowH)).map((x) => x.t), fcFut = fcLeft.length ? Math.max(...fcLeft) : null, BIAS = bias;
  const obsMax = obs && obs.length ? Math.max(...obs) : null;
  let mu = null;
  if (obsMax != null) mu = nowH >= 19 || fcFut == null ? obsMax + 0.5 : Math.max(obsMax + 0.5, fcFut + BIAS);
  else if (fcAll != null) mu = fcAll + BIAS;
  if (mu == null) return null;
  return { mu, sigma: sigmaAt(nowH, obsMax != null), obsMax };
}
export function createWeather({ api, onWin = () => {}, state = loadWeather(), persist = (s) => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(s)); } catch {} }, now = () => Date.now(), getJson = async (url) => { const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(url.split("?")[0].slice(-40) + " " + r.status); return r.json(); }, tell = () => {} }) {
  const S = state; if (!Array.isArray(S.bets)) S.bets = []; if (!Array.isArray(S.events)) S.events = [];
  // up to five separate bots, each with its own settings, bets and loss limit (they may overlap); the first one carries the settings the single bot used to have
  const MAXBOTS = 5, BOTK = [["sigmaMult", 1], ["bias", 0.6], ["minWin", 0.55], ["fromH", 6], ["toH", 22.5], ["stake", 3], ["edge", 8], ["cityDay", 9], ["maxOpen", 40], ["dayLoss", 20]];
  if (!Array.isArray(S.bots) || !S.bots.length) { const b = { id: 1, name: "Bot 1", armed: !!S.armed, cities: Array.isArray(S.cities) ? S.cities : undefined }; for (const [k, d] of BOTK) b[k] = S[k] ?? d; S.bots = [b]; S.nextBot = 2; }
  const botOf = (id) => S.bots.find((b) => b.id === Number(id)) || S.bots[0], mineOf = (B) => S.bets.filter((b) => (b.bot || 1) === B.id), tag = (B) => (B.id > 1 || S.bots.length > 1 ? B.name + ": " : "");
  const save = () => persist(S), ev = (msg) => { S.events.unshift({ t: now(), msg }); S.events.length = Math.min(S.events.length, 80); save(); };
  const fcCache = {}, obsCache = {}, mkCache = {}, stCache = {};
  const cents = (d) => (d == null || d === "" ? null : Math.round(Number(d) * 100));
  async function forecast(c) { // hourly model temperatures for today, local hours
    const k = c[0]; if (fcCache[k] && now() - fcCache[k].t < 600000) return fcCache[k].v;
    const j = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${c[2]}&longitude=${c[3]}&hourly=temperature_2m&temperature_unit=fahrenheit&timezone=${encodeURIComponent(c[4])}&forecast_days=2`);
    const tm = (j.hourly && j.hourly.time) || [], tp = (j.hourly && j.hourly.temperature_2m) || [], v = tm.map((s, i) => ({ date: s.slice(0, 10), h: Number(s.slice(11, 13)), t: tp[i] })).filter((x) => Number.isFinite(x.t));
    fcCache[k] = { t: now(), v }; return v;
  }
  async function readings(c, st, today) { // whole-degree station readings so far today (what the settlement is built from)
    const k = c[0]; if (obsCache[k] && now() - obsCache[k].t < 240000) return obsCache[k].v;
    let v = null;
    try {
      const j = await getJson(`https://api.weather.gov/stations/${st}/observations?limit=48`);
      v = (j.features || []).map((f) => ({ ts: Date.parse(f.properties.timestamp), c: f.properties.temperature && f.properties.temperature.value })).filter((x) => Number.isFinite(x.ts) && x.c != null && Number.isFinite(x.c))
        .filter((x) => { const p = localParts(x.ts, c[4]); return p.y === today.y && p.m === today.m && p.d === today.d; }).map((x) => Math.round(x.c * 9 / 5 + 32));
    } catch { v = null; }
    obsCache[k] = { t: now(), v }; return v;
  }
  async function marketsOf(c) {
    const k = c[0]; if (mkCache[k] && now() - mkCache[k].t < 50000) return mkCache[k].v;
    let j = null, err = null; // signed read first (higher limit), plain read as backup; a 429 waits and tries again
    for (let i = 0; i < 4 && !j; i++) { try { j = await api.get(`/markets?series_ticker=${k}&status=open&limit=200`); if (!j || !Array.isArray(j.markets)) j = null; } catch (e) { err = e; j = null; } if (!j) { try { j = await getJson(`${BASE}/markets?series_ticker=${k}&status=open&limit=200`); } catch (e2) { err = e2; j = null; } } if (!j) await sleep(1500 * (i + 1)); }
    if (!j) throw err || new Error("markets unavailable"); mkCache[k] = { t: now(), v: j.markets || [] }; return mkCache[k].v;
  }
  const openCents = (B) => (B ? mineOf(B) : S.bets).filter((b) => b.status === "open").reduce((a, b) => a + b.cost, 0);
  const todayET = (ms = now()) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const lossToday = (B) => { let l = 0; for (const b of mineOf(B)) if (b.status === "settled" && todayET(b.settledAt) === todayET() && b.pnl < 0) l += -b.pnl; return l; };
  const cityDayCost = (ticker, B) => { const ev0 = ticker.split("-").slice(0, 2).join("-"); return mineOf(B).filter((b) => b.ticker.startsWith(ev0 + "-") && b.status !== "error").reduce((a, b) => a + b.cost, 0); };
  async function order(m, side, ask, count, model, B) {
    const limit = Math.min(99, ask + 1), yesPrice = side === "yes" ? limit : 100 - limit;
    const body = { ticker: m.ticker, client_order_id: (B.id === 1 ? `kc_wx_${m.ticker}_${side}` : `kc_wx${B.id}_${m.ticker}_${side}`).slice(0, 64), side: side === "yes" ? "bid" : "ask", count: String(count), price: (yesPrice / 100).toFixed(2), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross" };
    const rec = { t: now(), bot: B.id, ticker: m.ticker, side, wanted: count, limit, saw: ask, p: Math.round(model.p * 1000) / 1000, close: Date.parse(m.close_time) || null, filled: 0, cost: 0, status: "open" };
    try {
      const o = (await api.post("/portfolio/events/orders", body)) || {}, f = Number(o.fill_count) || 0, avg = Number(o.average_fill_price);
      rec.filled = f; rec.cost = f > 0 && Number.isFinite(avg) ? Math.round(f * (side === "yes" ? avg : 1 - avg) * 100) : 0;
      if (!(f > 0)) rec.status = "nofill";
      ev(`${tag(B)}Weather ${side.toUpperCase()} ${m.ticker}: ${count} at up to ${limit}¢ (model ${Math.round(model.p * 100)}% yes) → ${f > 0 ? "filled " + f : "no fill"}.`);
      if (f > 0) { try { tell("trade", `🌤️ ${side.toUpperCase()} ${m.ticker.replace("KXHIGH", "")} $${(rec.cost / 100).toFixed(2)}`); } catch {} }
    } catch (e) {
      const msg = String(e.message || e); rec.status = /HTTP 409/.test(msg) ? "duplicate" : "error"; rec.error = msg.slice(0, 140);
      if (/insufficient/i.test(msg)) { S.pauseUntil = now() + 600000; ev("Weather order failed: Kalshi says there is not enough cash on this balance. Pausing 10 minutes."); }
      else if (/HTTP 40[13]/.test(msg)) { for (const x of S.bots) x.armed = false; ev("Weather bots stopped: Kalshi refused the order (" + msg.slice(0, 80) + ")."); }
      else if (rec.status !== "duplicate") ev("Weather order failed: " + msg.slice(0, 120));
    }
    S.bets.unshift(rec); if (S.bets.length > 600) S.bets.length = 600; save(); return rec;
  }
  async function cityTick(c) {
    const p = localParts(now(), c[4]), code = dayCode(p), all = await marketsOf(c), ms = all.filter((m) => m.ticker.includes("-" + code + "-"));
    if (!ms.length) { S.last[c[0]] = { name: c[1], note: "no market today", t: now() }; return; }
    let st = stCache[c[0]]; if (!st) { const mm = /\(CLI(\w{3})\)/.exec((ms[0].rules_primary || "")); st = mm ? (mm[1] === "NYC" ? "KNYC" : "K" + mm[1]) : null; stCache[c[0]] = st; }
    const [fc, ob] = await Promise.all([forecast(c).catch(() => null), st ? readings(c, st, p) : Promise.resolve(null)]);
    const iso = `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`, hours = (fc || []).filter((x) => x.date === iso);
    const bots = S.bots.filter((B) => !Array.isArray(B.cities) || B.cities.includes(c[0])); let shown = false;
    if (!bots.length) { delete S.last[c[0]]; return; }
    for (const B of bots) {
      const model0 = modelFor({ hours, obs: ob, nowH: p.h, bias: B.bias ?? 0.6 }), model = model0 && { ...model0, sigma: model0.sigma * (B.sigmaMult ?? 1) };
      if (!model) { if (!shown) { S.last[c[0]] = { name: c[1], note: "no forecast", t: now() }; shown = true; } continue; }
      const rows = [];
      for (const m of ms) {
        const br = bracketOf(m); if (!br) continue;
        const pr = bracketProb(br[0], br[1], model.mu, model.sigma, model.obsMax), ya = cents(m.yes_ask_dollars), na = cents(m.no_ask_dollars);
        const yz = Number(m.yes_ask_size_fp ?? m.yes_ask_size), nz = Number(m.no_ask_size_fp ?? m.no_ask_size);
        const evY = ya != null && ya >= 1 && ya <= 99 ? 100 * pr - ya - feeC(ya) : -99, evN = na != null && na >= 1 && na <= 99 ? 100 * (1 - pr) - na - feeC(na) : -99;
        rows.push({ ticker: m.ticker, label: m.yes_sub_title, p: pr, ya, na, evY, evN, yz, nz, m });
      }
      if (!shown) { shown = true; S.last[c[0]] = { name: c[1], t: now(), mu: Math.round(model.mu * 10) / 10, sigma: model.sigma, obsMax: model.obsMax, station: st, rows: rows.map((r) => ({ label: r.label, p: Math.round(r.p * 100), ya: r.ya, na: r.na, ev: Math.round(Math.max(r.evY, r.evN)) })).sort((a, b) => b.ev - a.ev).slice(0, 6) }; }
      if (!B.armed || (S.pauseUntil && now() < S.pauseUntil) || S.dayStopDay === todayET()) continue; // the account-wide daily stop also stops weather bets
      if (p.h < (B.fromH ?? 6) || p.h > (B.toH ?? 22.5)) continue; // overnight the market is quiet and readings are stale
      const mine = mineOf(B);
      for (const r of rows.slice().sort((a, b) => Math.max(b.evY, b.evN) - Math.max(a.evY, a.evN))) {
        const side = r.evY >= r.evN ? "yes" : "no", e = side === "yes" ? r.evY : r.evN, ask = side === "yes" ? r.ya : r.na, win = side === "yes" ? r.p : 1 - r.p, size = side === "yes" ? r.yz : r.nz;
        if (e < B.edge || e > 40 || win < (B.minWin ?? 0.55) || ask > 93 || ask < 5) continue; // too thin, suspiciously large (likely bad data), not likely enough, or a price extreme
        if (mine.some((b) => b.ticker === r.ticker && b.side === side && b.status !== "nofill" && b.status !== "error")) continue;
        if (mine.some((b) => b.ticker === r.ticker && b.side !== side && b.filled > 0)) continue;
        if (lossToday(B) >= B.dayLoss) { if (B.stopNote !== todayET()) { B.stopNote = todayET(); ev(`${tag(B)}Weather bot paused for today: the $${B.dayLoss} daily loss limit was reached.`); } break; }
        const fresh1 = ((await api.get("/markets/" + encodeURIComponent(r.ticker)).catch(() => ({}))) || {}).market || r.m, a1 = cents(side === "yes" ? fresh1.yes_ask_dollars : fresh1.no_ask_dollars), sz1 = Number(side === "yes" ? (fresh1.yes_ask_size_fp ?? fresh1.yes_ask_size) : (fresh1.no_ask_size_fp ?? fresh1.no_ask_size));
        if (a1 == null || a1 > ask + 1) continue;
        let count = Math.max(1, Math.floor((B.stake * 100) / (a1 + 1)));
        if (Number.isFinite(sz1) && sz1 >= 1) count = Math.min(count, Math.floor(sz1)); else if (Number.isFinite(size) && size >= 1) count = Math.min(count, Math.floor(size));
        const cost = count * (a1 + 1);
        if (cityDayCost(r.ticker, B) + cost > B.cityDay * 100) continue;
        if (openCents(B) + cost > B.maxOpen * 100) continue;
        await order(r.m, side, a1, count, { p: r.p }, B);
      }
    }
  }
  let busy = false;
  async function settleDue() {
    for (const b of S.bets) {
      if (b.status !== "open" || !b.close || now() < b.close + 60000) continue;
      try {
        const m = ((await api.get("/markets/" + encodeURIComponent(b.ticker))) || {}).market || {}, res = m.result;
        if (res === "yes" || res === "no") { const won = res === b.side, fee = Math.round(feeC(b.filled ? b.cost / b.filled : 50) * b.filled); b.status = "settled"; b.won = won; b.pnl = (won ? b.filled * 100 - b.cost : -b.cost) - fee; b.settledAt = now(); save();
          if (won && b.pnl > 0 && b.filled > 0) { try { onWin({ ticker: b.ticker, coin: ((/^KXHIGH(\w+?)-/.exec(b.ticker) || [])[1] || ""), side: b.side, chance: 100 * (b.side === "yes" ? b.p : 1 - b.p), cost: b.cost / 100, paid: b.filled }); } catch {} } }
        else if (now() > b.close + 3 * 86400000) { b.status = "unknown"; save(); }
      } catch {}
    }
  }
  async function tick() {
    if (busy) return; busy = true;
    try {
      await settleDue();
      for (const c of CITIES) { if (!S.bots.some((B) => !Array.isArray(B.cities) || B.cities.includes(c[0]))) { delete S.last[c[0]]; continue; } try { await cityTick(c); await sleep(Math.max(0, S.gapMs ?? 800)); } catch (e) { S.last[c[0]] = { ...(S.last[c[0]] || {}), name: c[1], note: "error: " + String(e.message || e).slice(0, 60), t: now() }; } }
      save();
      try { const L = Object.values(S.last), bad = L.filter((x) => x.note); if (!S.logT || now() - S.logT > 600000) { S.logT = now(); console.log("WEATHER-TICK " + JSON.stringify({ armed: S.bots.filter((B) => B.armed).length + "/" + S.bots.length, cities: L.length, ok: L.length - bad.length, notes: bad.map((x) => x.name + ": " + x.note).slice(0, 5), open: openCents() / 100 })); } } catch {}
    } finally { busy = false; }
  }
  function config(c) {
    const num = (x, lo, hi) => (Number.isFinite(Number(x)) ? Math.min(hi, Math.max(lo, Number(x))) : null);
    if (c.removeBot != null) { // only a bot with nothing open can go; the first bot always stays
      const B = S.bots.find((x) => x.id === Number(c.removeBot)); if (!B || B.id === S.bots[0].id) return { ...view(), error: "That bot cannot be removed." };
      if (openCents(B) > 0) return { ...view(B.id), error: "That bot still has open bets. Turn it off and remove it after they settle." };
      S.bots = S.bots.filter((x) => x !== B); ev(`${B.name} removed.`); save(); return view(S.bots[0].id);
    }
    if (c.addBot) { // a new bot starts OFF with a copy of the chosen bot's settings
      if (S.bots.length >= MAXBOTS) return { ...view(c.bot), error: "Five bots is the limit." };
      const src = botOf(c.bot), id = Math.max(S.nextBot || 1, ...S.bots.map((x) => x.id + 1)), nb = { ...src, id, name: "Bot " + id, armed: false, stopNote: undefined, cities: Array.isArray(src.cities) ? src.cities.slice() : undefined };
      S.nextBot = id + 1; S.bots.push(nb); ev(`${nb.name} added (off).`); save(); return view(id);
    }
    const B = botOf(c.bot);
    if (c.name != null) { const n = String(c.name).replace(/[^\w .#-]/g, "").trim().slice(0, 16); if (n) B.name = n; }
    if (c.armed != null) { B.armed = !!c.armed; if (B.armed) S.pauseUntil = 0; ev(`${B.name} turned ${B.armed ? "on" : "off"}.`); }
    for (const [k, lo, hi] of [["sigmaMult", 0.3, 3], ["bias", -3, 3], ["minWin", 0.3, 0.95], ["fromH", 0, 23], ["toH", 1, 24], ["stake", 1, 100], ["edge", 3, 30], ["cityDay", 1, 500], ["maxOpen", 1, 2000], ["dayLoss", 1, 2000]]) if (c[k] != null) { const v = num(c[k], lo, hi); if (v != null) B[k] = v; }
    if (Array.isArray(c.cities)) { B.cities = c.cities.filter((x) => CITIES.some((k) => k[0] === x)); ev(`${B.name} cities set: ${B.cities.length ? B.cities.map((x) => CITIES.find((k) => k[0] === x)[1]).join(", ") : "none"}.`); }
    S.armed = S.bots.some((x) => x.armed); save(); return view(B.id);
  }
  const pnlToday = () => { let t = 0; for (const b of S.bets) if (b.status === "settled" && todayET(b.settledAt) === todayET()) t += b.pnl; return Math.round(t) / 100; };
  const settledRows = () => S.bets.filter((b) => b.status === "settled" && Number.isFinite(b.pnl)).map((b) => ({ last_updated_ts: new Date(b.settledAt).toISOString(), realized_pnl_dollars: b.pnl / 100, fees_paid_dollars: 0 })); // same shape the menu's profit uses
  const setDayStop = (on) => { S.dayStopDay = on ? todayET() : null; save(); };
  function report() { // results by city, by day and by side, from settled weather bets
    const st = S.bets.filter((b) => b.status === "settled"), r2 = (x) => Math.round(x) / 100, city = {}, day = {}, side = { yes: { n: 0, w: 0, pnl: 0 }, no: { n: 0, w: 0, pnl: 0 } };
    for (const b of st) {
      const m = /^KXHIGH(\w+?)-/.exec(b.ticker), cn = m ? m[1] : "?", d = todayET(b.settledAt), add = (o) => { o.n++; if (b.won) o.w++; o.pnl += b.pnl; };
      add(city[cn] ||= { n: 0, w: 0, pnl: 0 }); add(day[d] ||= { n: 0, w: 0, pnl: 0 }); add(side[b.side]);
    }
    const fin = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { n: v.n, w: v.w, pnl: r2(v.pnl) }]));
    return { city: fin(city), day: Object.entries(fin(day)).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 21), side: fin(side), recent: S.bets.filter((b) => b.filled > 0).slice(0, 60) };
  }
  function view(botId) {
    const B = botOf(botId), sumOf = (a) => Math.round(a.reduce((x, b) => x + b.pnl, 0)) / 100, day = todayET(), stats = (bets) => { const st = bets.filter((b) => b.status === "settled"); return { st, td: st.filter((b) => todayET(b.settledAt) === day) }; };
    const mine = mineOf(B), { st: settled, td } = stats(mine), all = stats(S.bets);
    const bots = S.bots.map((x) => { const q = stats(mineOf(x)); return { id: x.id, name: x.name, armed: !!x.armed, cities: Array.isArray(x.cities) ? x.cities.length : CITIES.length, today: sumOf(q.td), pnl: sumOf(q.st), open: openCents(x) / 100, edge: x.edge, stake: x.stake }; });
    return { allCities: CITIES.map((c) => ({ s: c[0], name: c[1] })), botId: B.id, name: B.name, bots, maxBots: MAXBOTS, total: { today: sumOf(all.td), pnl: sumOf(all.st), open: openCents() / 100 }, cityList: Array.isArray(B.cities) ? B.cities : CITIES.map((c) => c[0]), armed: !!B.armed, sigmaMult: B.sigmaMult ?? 1, bias: B.bias ?? 0.6, minWin: B.minWin ?? 0.55, fromH: B.fromH ?? 6, toH: B.toH ?? 22.5, stake: B.stake, edge: B.edge, cityDay: B.cityDay, maxOpen: B.maxOpen, dayLoss: B.dayLoss, pausedUntil: S.pauseUntil && S.pauseUntil > now() ? S.pauseUntil : null, open: openCents(B) / 100, openN: mine.filter((b) => b.status === "open").length, wins: settled.filter((b) => b.won).length, losses: settled.filter((b) => !b.won).length, pnl: sumOf(settled), today: sumOf(td), since: S.since, cities: S.last, report: report(), bets: mine.slice(0, 30), events: S.events.slice(0, 20) };
  }
  let timer = null;
  const start = () => { if (timer) return; timer = setInterval(() => tick().catch(() => {}), 60000); if (timer.unref) timer.unref(); setTimeout(() => tick().catch(() => {}), 15000).unref?.(); };
  return { state: S, tick, config, view, start, openCents, pnlToday, settledRows, setDayStop };
}

// Adds the rain bot's bets to a temperature report ({ city, day, side, recent }) so the Weather Reports page shows every weather bet.
export function mergeRainReport(R, rainBets) {
  const et = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), r2 = (x) => Math.round(x) / 100, bets = Array.isArray(rainBets) ? rainBets : [];
  const out = { city: { ...(R.city || {}) }, day: new Map((R.day || []).map(([k, v]) => [k, { ...v }])), side: { yes: { ...((R.side || {}).yes || { n: 0, w: 0, pnl: 0 }) }, no: { ...((R.side || {}).no || { n: 0, w: 0, pnl: 0 }) } } };
  for (const b of bets) {
    if (b.status !== "settled" || !(b.filled > 0) || !Number.isFinite(b.pnl)) continue;
    const cn = "RAIN " + ((/^KXRAIN(\w+?)-/.exec(b.ticker) || [])[1] || "?"), d = et(b.settledAt), add = (o) => { o.n++; if (b.won) o.w++; o.pnl = Math.round((o.pnl + r2(b.pnl)) * 100) / 100; };
    add(out.city[cn] ||= { n: 0, w: 0, pnl: 0 }); add(out.day.get(d) || out.day.set(d, { n: 0, w: 0, pnl: 0 }).get(d)); if (out.side[b.side]) add(out.side[b.side]);
  }
  const recent = [...(R.recent || []), ...bets.filter((b) => b.filled > 0)].sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 60);
  return { city: out.city, day: [...out.day.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 21), side: out.side, recent };
}
