// Real-money trading: mirrors ONE chosen preset/saved bot. Every time that bot buys, a real Kalshi order is placed for a small fixed stake.
// One controller per signed-in user, using that user's own Kalshi key. Safety: off by default, signed-in users only, typed confirmation to arm, per-bet cap, open-exposure cap, daily loss limit (auto-disarms), kill switch,
// buy-only (this module never sells), one order per market per tier (client_order_id), limit price never above ask + 1 cent.
import fs from "fs";
import { randomUUID } from "crypto";
import path from "path";
import { feeC, ctxOf } from "./strategy.js";
export const HARD = { perBetCap: 1e9, dailyLossLimit: 1e9, maxOpen: 1e9 }; // no practical ceiling
const FILE = () => path.join(process.env.DATA_DIR || "./data", "live.json");
const dayKey = (now) => new Date(now - 5 * 3600 * 1000).toISOString().slice(0, 10); // US Eastern (standard time) calendar day
const fresh = () => ({ v: 1, armed: false, botId: null, botIds: [], perBetCap: 2, dailyLossLimit: 0, maxOpen: 10, day: null, orders: [], events: [] });
// Profit/loss: Kalshi's own locked-in result per market (it already accounts for contracts sold before settlement), minus fees, dated by the market's last update.
// Periods run to now, in US Eastern (standard-time) days: Day = today, 7D/30D/Year = rolling windows.
// A 15-minute market ticker ends in its close time in Eastern, e.g. KXBTC15M-26DEC270700-00 closes at 7:00 AM ET on Dec 27 2026. True once that moment has passed (and is under 3 hours ago, so an old stuck row never counts).
export function marketClosed(ticker, nowMs) {
  const m = /^[A-Z0-9]+15M-(\d{2})([A-Z]{3})(\d{2})(\d{2})(\d{2})/.exec(String(ticker || "")); if (!m) return false;
  const mon = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].indexOf(m[2]); if (mon < 0) return false;
  const guess = Date.UTC(2000 + Number(m[1]), mon, Number(m[3]), Number(m[4]), Number(m[5])); // the wall-clock time read as if it were UTC
  const et = (t) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(t)).map((x) => [x.type, x.value])); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute); };
  const close = guess + (guess - et(guess)); // shift by the Eastern offset on that date
  return nowMs >= close && nowMs - close < 3 * 3600000;
}
export function sumPnl(positions, nowMs) {
  const D = 86400000, start = Math.floor((nowMs - 5 * 3600000) / D) * D + 5 * 3600000; // today 00:00 Eastern
  const wd = (Math.floor((nowMs - 5 * 3600000) / D) + 4) % 7, wkStart = start - ((wd + 6) % 7) * D; // this Monday 00:00 Eastern: the calendar week resets each Monday
  const out = { last20: 0, day: 0, prev: 0, cweek: 0, week: 0, month: 0, year: 0, all: 0, n: 0, wins: 0, losses: 0 };
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
  const recent = [];
  for (const r of positions) {
    const t = Date.parse(r.last_updated_ts || r.settled_time); if (!Number.isFinite(t)) continue;
    const p = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars);
    recent.push([t, p]); out.all += p; out.n++; if (p > 0.005) out.wins++; else if (p < -0.005) out.losses++;
    if (t >= start - 364 * D) out.year += p;
    if (t >= start - 29 * D) out.month += p;
    if (t >= start - 6 * D) out.week += p;
    if (t >= start) out.day += p; else if (t >= start - D) out.prev += p;
    if (t >= wkStart) out.cweek += p;
  }
  recent.sort((a, b) => a[0] - b[0]); for (const x of recent.slice(-20)) out.last20 += x[1];
  for (const k of ["last20", "day", "prev", "cweek", "week", "month", "year", "all"]) out[k] = Math.round(out[k] * 100) / 100;
  return out;
}
// Adaptive Sizing: look at the last 20 settled bets. Up 2 or more bets: bet 1.5x. Down 2 or more bets: bet half. Otherwise normal. A bet is the user's normal per-bet amount.
export function adaptiveMult(last20, base) {
  const b = Math.max(1, Number(base) || 1), m = last20 >= 2 * b ? 1.5 : last20 <= -2 * b ? 0.5 : 1;
  return { mult: m, last20 };
}
export const ADAPT_MAX = 1.5;
// Drawdown Pause (admin option): drawdown = how far the last year's running profit sits below its highest point, in bets. Pause at 5 bets down; resume once back within half of that. pairs: [timeMs, profit$].
export const DD_BETS = 5, DD_RESUME = 0.5;
export function ddBetsOf(pairs, nowMs, base) {
  const b = Math.max(1, Number(base) || 1), from = nowMs - 365 * 86400000, a = pairs.filter((x) => x[0] >= from && Number.isFinite(x[1])).sort((x, y) => x[0] - y[0]);
  let eq = 0, pk = 0; for (const x of a) { eq += x[1]; if (eq > pk) pk = eq; }
  return (pk - eq) / b;
}
export function ddPauseNext(paused, ddBets) { return !paused ? ddBets >= DD_BETS : !(ddBets <= DD_RESUME * DD_BETS); }
// What a skipped bet would have made at the normal size (fee included), once its market has settled.
export function shadowPnl(cents, won, base, fee) { const c = Math.round(cents) + fee; return won ? base * (100 - c) / c : -base; }
export function loadLive(file = FILE()) { try { return { ...fresh(), ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch { return fresh(); } }
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const cents = (x) => Math.round(Number(x) * 100);
const cn = (x) => { const v = parseFloat(x); return Number.isFinite(v) && v > 0 && v < 1 ? Math.round(v * 100) : null; };

// Entry-price ranges (in cents) used by Reports and by the optional "only trade where I have an edge" rule.
export const BUCKETS = [[0, 70, "70¢ or less"], [71, 80, "71–80¢"], [81, 85, "81–85¢"], [86, 90, "86–90¢"], [91, 93, "91–93¢"], [94, 95, "94–95¢"], [96, 97, "96–97¢"], [98, 99, "98–99¢"]];
export const bucketOf = (c) => BUCKETS.findIndex(([a, b]) => c >= a && c <= b);
export const hourET = (ms) => Math.floor((((ms - 5 * 3600000) % 86400000) + 86400000) % 86400000 / 3600000); // 0-23, US Eastern standard time like the rest of the app
export const coinOfTicker = (tk) => /^KXETH/.test(tk) ? "ETH" : /^KXSOL/.test(tk) ? "SOL" : /^KXXRP/.test(tk) ? "XRP" : /^KXDOGE/.test(tk) ? "DOGE" : /^KXBTC/.test(tk) ? "BTC" : /^KXGOLD/.test(tk) ? "GOLD" : /^KXSILVER/.test(tk) ? "SILVER" : /^KXWTI/.test(tk) ? "WTI" : /^KXBRENT/.test(tk) ? "BRENT" : "";
export function createLive({ api, ping = null, tell = () => {}, getKeySet, botTickers = null, ledger = () => {}, guard = { check: () => null }, entitled = () => true, newsBlocked = () => null, onWin = () => {}, state = loadLive(), persist = (s) => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(s)); } catch {} }, now = () => Date.now() }) {
  const S = state;
  if (!Array.isArray(S.botIds)) S.botIds = S.botId ? [S.botId] : []; // older saved state followed a single bot
  const MAX_BOTS = 25;
  const save = () => persist(S);
  const ev = (msg) => { S.events.unshift({ t: now(), msg }); S.events.length = Math.min(S.events.length, 60); save(); };
  let snapCache = null; // {t, snap}: reads are cached so page refreshes never hammer Kalshi (rate limit 429)
  async function cachedSnapshot(maxAge = 15000) {
    if (snapCache && now() - snapCache.t < maxAge) return { snap: snapCache.snap, stale: false };
    try { const snap = await snapshot(); snapCache = { t: now(), snap }; return { snap, stale: false }; }
    catch (e) { if (snapCache) return { snap: snapCache.snap, stale: true }; throw e; }
  }
  // Kalshi keeps a separate cash balance per exchange shard and crypto markets live on shard 2. The Kalshi app moves cash there automatically; the API does not,
  // so an unfunded shard answers 404 insufficient_shard_balance however much cash the account holds. Top it up from the biggest other shard before ordering.
  const CRYPTO_SHARD = 2;
  async function fundCrypto(needCents, b0 = null) {
    try {
      const b = b0 || await api.get("/portfolio/balance"), br = Array.isArray(b && b.balance_breakdown) ? b.balance_breakdown : null;
      if (!br) return { skipped: "no breakdown" };
      const cents = (i) => Math.round(Number((br.find((x) => Number(x.exchange_index) === i) || {}).balance || 0) * 100);
      const have = cents(CRYPTO_SHARD); if (have >= needCents) return { ok: true, have };
      let src = -1, srcC = 0; for (const x of br) { const i = Number(x.exchange_index), c = cents(i); if (i !== CRYPTO_SHARD && c > srcC) { src = i; srcC = c; } }
      if (src < 0 || srcC < 1) return { ok: false, noCash: true };
      const target = Math.max(needCents, S.maxOpen * 100), move = Math.min(srcC, target - have); if (move < 1) return { ok: true, have };
      await api.post("/portfolio/intra_exchange_instance_transfer", { source: "event_contract", destination: "event_contract", source_exchange_shard: src, destination_exchange_shard: CRYPTO_SHARD, amount: move * 100, client_transfer_id: randomUUID() }); // amount is in centicents
      for (let i = 0; i < 8; i++) { // transfers settle asynchronously; the balance read is limited to about once a second
        await new Promise((r) => setTimeout(r, 1200));
        const b2 = await api.get("/portfolio/balance").catch(() => null), br2 = b2 && Array.isArray(b2.balance_breakdown) ? b2.balance_breakdown : null;
        if (br2 && Math.round(Number((br2.find((x) => Number(x.exchange_index) === CRYPTO_SHARD) || {}).balance || 0) * 100) >= Math.min(needCents, have + move)) { ev(`Moved $${(move / 100).toFixed(2)} to Kalshi's crypto balance so orders can go through.`); return { ok: true, moved: move }; }
      }
      return { ok: false, slow: true };
    } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 100) }; }
  }
  const mine = () => { if (!botTickers) return null; try { const s = new Set(botTickers()); for (const o of S.orders || []) if (o && o.ticker) s.add(o.ticker); return s; } catch { return null; } }; // tickers the app has ordered (saved ledger plus the newest orders)
  async function snapshot() { // balance + cost of open positions = what the account is worth at cost
    const [bal, pos] = await Promise.all([api.get("/portfolio/balance"), api.get("/portfolio/positions?limit=200&count_filter=position").catch(() => ({ market_positions: [] }))]); // both at once
    const balance = Number.isFinite(Number(bal.balance)) ? Number(bal.balance) : cents(bal.balance_dollars);
    const own = mine(); // only the markets this app itself bought into count; trades made outside KashCow are ignored
    const rows = ((pos && pos.market_positions) || []).filter((p) => !own || own.has(p.ticker)), cost = (p) => (Number.isFinite(Number(p.market_exposure)) ? Number(p.market_exposure) : cents(p.market_exposure_dollars));
    const open = rows.reduce((a, p) => a + cost(p), 0), closed = rows.filter((p) => cost(p) > 0 && marketClosed(p.ticker, now())).length; // closed: the 15-minute market is over but Kalshi has not settled it yet
    return { balance, open, equity: balance + open, raw: bal, settling: closed > 0 && closed === rows.filter((p) => cost(p) > 0).length }; // all in cents; settling = every open bet is waiting to be settled
  }
  async function dayLoss(snap) {
    const k = dayKey(now());
    if (!S.day || S.day.key !== k) { S.day = { key: k, equity0: snap.equity }; save(); }
    if (botTickers) { // the daily stop looks at what the app's own bets lost today, not at the whole account; read from the saved copy so placing an order never waits on it
      if (!pnlCache || now() - pnlCache.t > 40000) pnl(40000).catch(() => {});
      if (pnlCache && Number.isFinite(pnlCache.v.day)) return Math.max(0, Math.round(-pnlCache.v.day * 100));
    }
    return Math.max(0, S.day.equity0 - snap.equity);
  }
  async function profitCheck() { // stops the bot for the day once the profit goal is reached (same "today" as the stop loss)
    if (!S.armed || !S.profitOn || !(S.profitGoal > 0)) return; let net = null;
    if (botTickers) { if (!pnlCache || now() - pnlCache.t > 40000) await pnl(40000).catch(() => {}); if (pnlCache && Number.isFinite(pnlCache.v.day)) net = Math.round(pnlCache.v.day * 100); }
    if (net == null) { const snap = snapCache && now() - snapCache.t < 20000 ? snapCache.snap : await snapshot(); snapCache = { t: now(), snap }; const k = dayKey(now()); if (!S.day || S.day.key !== k) { S.day = { key: k, equity0: snap.equity }; save(); } net = snap.equity - S.day.equity0; }
    if (net >= S.profitGoal * 100) { disarm(`profit goal reached ($${(net / 100).toFixed(2)} up today)`); return true; }
  }
  function disarm(why) { acct = null; S.endAfter = false; if (S.armed) { S.armed = false; ev("Real bot switched OFF: " + why); try { tell("stop", "🛑 Bot stopped: " + String(why).split(/[.:(]/)[0].slice(0, 60)); } catch {} } else save(); }
  // Account state kept in memory so an entry does not have to ask Kalshi first: balance, open money and the crypto-shard cash, in cents. Refreshed in the background
  // every few seconds while armed (which also keeps the connection to Kalshi warm) and corrected after every order. Each entry reserves its cost at once.
  let acct = null; const ACCT_MAX_AGE = 15000;
  const shardOf = (raw) => { const br = raw && Array.isArray(raw.balance_breakdown) ? raw.balance_breakdown : null; if (!br) return null; const x = br.find((y) => Number(y.exchange_index) === CRYPTO_SHARD); return Math.round(Number((x || {}).balance || 0) * 100); };
  async function acctRefresh() { const snap = await snapshot(); snapCache = { t: now(), snap }; acct = { ...snap, t: now(), shard: shardOf(snap.raw) }; return acct; }
  async function warm() { if (!S.armed) return; if (ping) { try { await ping(); } catch {} } // keeps the connection to the order host open, so the first order after a quiet spell does not pay for a new one
    if (acct && now() - acct.t < 4000) return; try { await acctRefresh(); } catch {} }
  let edgeCache = null; // {t, v}: per price range from the last 14 days of settled bets; only reads what is already cached, never calls Kalshi
  function recordOf(botId) { // this bot's recent finished bets from the account: losing streak, plus wins and count (for Martingale and Kelly sizing)
    const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; }, mine = new Set((S.orders || []).filter((o) => o.bot === botId && o.filled > 0).map((o) => o.ticker)), cut = now() - 14 * 86400000;
    const rs = (rowsCache || []).filter((r) => mine.has(r.ticker) && num(r.market_exposure_dollars) === 0 && Date.parse(r.last_updated_ts || r.settled_time) >= cut).sort((x, y) => Date.parse(y.last_updated_ts || y.settled_time) - Date.parse(x.last_updated_ts || x.settled_time));
    let streak = 0, over = false, n = 0, w = 0; for (const r of rs) { const win = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars) > 0; n++; if (win) { w++; over = true; } else if (!over) streak++; }
    return { streak, n, w };
  }
  function edgeStats() {
    if (edgeCache && now() - edgeCache.t < 60000) return edgeCache.v;
    const v = BUCKETS.map(() => ({ n: 0, wins: 0, pnl: 0 })), by = {}; for (const o of S.orders || []) if (o.filled > 0 && o.cost && !by[o.ticker]) by[o.ticker] = { cost: o.cost, filled: o.filled }; for (const [k, x] of Object.entries(S.ent || {})) by[k] = { cost: x.c * x.n, filled: x.n };
    const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; }, cut = now() - 14 * 86400000;
    for (const r of rowsCache || []) { const o = by[r.ticker], t = Date.parse(r.last_updated_ts || r.settled_time); if (!o || !(t >= cut) || num(r.market_exposure_dollars) !== 0) continue;
      const b = bucketOf(Math.round(o.cost / o.filled)); if (b < 0) continue; const p = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars); v[b].n++; if (p > 0) v[b].wins++; v[b].pnl += p; }
    edgeCache = { t: now(), v }; return v;
  }
  // Copy trading helpers: the market's live prices, and selling out of a position the account holds (V2: selling YES = an "ask" at the YES price; selling NO = a "bid" at 100 minus the NO price).
  async function marketNow(ticker) {
    const mk = ((await api.get("/markets/" + encodeURIComponent(ticker))) || {}).market || {};
    return { yesAsk: cn(mk.yes_ask_dollars), noAsk: cn(mk.no_ask_dollars), yesBid: cn(mk.yes_bid_dollars), noBid: cn(mk.no_bid_dollars), close: Date.parse(mk.close_time || mk.expiration_time) || null, status: mk.status };
  }
  async function sellOut({ ticker, side, tag = "copy" }) {
    if (!S.armed || !S.copyOn) return { skipped: "copy trading is off" };
    const pos = ((await api.get("/portfolio/positions?ticker=" + encodeURIComponent(ticker) + "&limit=5")) || {}).market_positions || [], p0 = pos.find((p) => p.ticker === ticker);
    const n = p0 ? Number(p0.position_fp ?? p0.position) : 0; if (!Number.isFinite(n) || !n) return { skipped: "nothing held" };
    const held = n > 0 ? "yes" : "no", count = Math.abs(Math.floor(n)); if (held !== side) return { skipped: "holding the other side" };
    const mk = await marketNow(ticker), bid = side === "yes" ? mk.yesBid : mk.noBid; if (bid == null) return { skipped: "no bid to sell into" };
    const slip = clamp(S.slip, 0, 25, 2), floor = Math.max(1, bid - slip), yesPrice = side === "yes" ? floor : 100 - floor;
    const body = { ticker, client_order_id: `kc_${tag}_x_${ticker}_${side}_${Date.now()}`.slice(0, 64), side: side === "yes" ? "ask" : "bid", count: String(count), price: (yesPrice / 100).toFixed(2), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross" };
    const o = (await api.post("/portfolio/events/orders", body)) || {}, filled = Number(o.fill_count) || 0;
    ev(`Copy exit: sold ${filled}/${count} ${side.toUpperCase()} on ${ticker} near ${bid}¢ (the followed trader sold).`); save();
    return { sold: filled, wanted: count };
  }
  async function onEntry(botId, e) { // every signal a followed bot sends: remember why it did not become an order, so paper and real results can be compared
    const r = await onEntry0(botId, e);
    try { if (r && r.skipped && !/^(not armed|ending session)/.test(r.skipped)) ledger({ t: now(), bot: botId, ticker: e.ticker, side: e.side, tier: e.tier, saw: Math.round(e.ask), skipped: r.skipped }); } catch {}
    return r;
  }
  async function onEntry0(botId, e) { // e: {ticker, side, ask, tier, close}
    if (!S.armed || !(S.botIds.includes(botId) || (S.copyOn && String(botId).startsWith("copy:")))) return { skipped: "not armed for this bot" };
    if (S.endAfter) return { skipped: "ending session" }; // finishing the trades already open, no new ones
    const nb = newsBlocked(); if (nb) { if (S.newsNote !== nb) { S.newsNote = nb; ev("Skipped: " + nb + "."); } return { skipped: "news day" }; }
    if (!entitled()) return disarm("your subscription is not active"), { skipped: "no subscription" };
    const t0 = now();
    let held = 0, A = null;
    try {
      if (!getKeySet()) return disarm("no Kalshi key"), { skipped: "no key" };
      if (!(e.close > now() + 10000)) return { skipped: "market closing" };
      { const cn0 = coinOfTicker(e.ticker); if (!cn0) return { skipped: "live trading is not enabled for this coin" };
        // pause-hours option removed: trading is never paused by the clock
        if (S.needEdge) { const b = bucketOf(Math.round(e.ask)), st = b >= 0 && edgeStats()[b]; // the account's own recent results at this entry price
          if (st && st.n >= 10 && st.pnl < 0) { const k = "edge" + b; if (!S.edgeNote || S.edgeNote.k !== k || now() - S.edgeNote.t > 600000) { S.edgeNote = { k, t: now() }; ev(`Skipped ${BUCKETS[b][2]} entries: they lost $${(-st.pnl).toFixed(2)} over your last ${st.n} trades there.`); } return { skipped: "no edge at " + BUCKETS[b][2] }; } } }
      if (S.skip98 && Math.round(e.ask) >= 98) { S.pxSkips = (S.pxSkips || 0) + 1; return { skipped: "98–99¢ entries are skipped" }; } // admin option: that price range lost money even before costs
      if (S.maxPx > 0) { const a0 = Math.round(e.ask); if (a0 + feeC(a0) > S.maxPx) { S.pxSkips = (S.pxSkips || 0) + 1; return { skipped: "over your price limit" }; } } // optional cap: skip entries priced above the limit (fee included)
      const wasCached = !!(acct && now() - acct.t < ACCT_MAX_AGE), snap = wasCached ? acct : await acctRefresh(); A = snap; const loss = await dayLoss(snap);
      if (S.dailyLossLimit > 0 && loss >= S.dailyLossLimit * 100) return disarm(`daily loss limit reached ($${(loss / 100).toFixed(2)} down today)`), { skipped: "daily loss limit" };
      if (S.profitOn && S.profitGoal > 0) { try { if (await profitCheck()) return { skipped: "profit goal reached" }; } catch {} }
      if (S.dayStop && S.dayStop === dayKey(now())) return { skipped: "daily profit stop" }; // account-wide combined profit stop (set by the server for today)
      if (S.ddPause && S.ddPaused) { (S.ddShadow ||= []).push({ ticker: e.ticker, side: e.side, c: Math.round(e.ask), close: e.close, t: now() }); if (S.ddShadow.length > 400) S.ddShadow.splice(0, S.ddShadow.length - 400); return { skipped: "drawdown pause" }; } // admin option: sit out while the bots are well below their recent high; the skipped bets are still scored so the pause can end
      const slip = clamp(S.slip, 0, 25, 2); const limit = Math.min(99, Math.round(e.ask) + slip);
      let cap = S.perBetCap * 100, adaptM = 1;
      if (e.capUsd > 0) cap = Math.min(e.capUsd * 100, HARD.perBetCap * 100); // copy trading: a fixed dollar amount, never above the platform per-bet ceiling
      else if (e.capPct > 0) cap = Math.min(snap.balance * e.capPct / 100, HARD.perBetCap * 100); // or a percentage of the balance
      else if (false) { // Martingale and Kelly removed
        const rc = recordOf(botId);
        if (S.sizing === "martingale") cap = Math.min(cap * Math.pow(clamp(S.mgMult, 1.1, 5, 2), Math.min(rc.streak, Math.round(clamp(S.mgMax, 1, 10, 4)))), HARD.perBetCap * 100); // bigger after each loss in a row, never above the platform ceiling
        else { const unit = limit / 100, pw = (rc.w + unit * 30) / (rc.n + 30), f = (pw - unit) / (1 - unit); if (f <= 0) return { skipped: "Kelly sees no edge" }; cap = Math.min(cap, snap.balance * Math.min(1, f * clamp(S.kFrac, 0.05, 1, 0.25))); } // Kelly never goes above your per-bet cap
      }
      if (S.adaptive && !(e.capUsd > 0) && !(e.capPct > 0)) { const v = pnlCache && now() - pnlCache.t < 600000 ? pnlCache.v : null; if (v) { adaptM = adaptiveMult(v.last20, S.perBetCap).mult; cap = S.perBetCap * 100 * adaptM; } } // no recent results to go by: normal size
      if (S.half91 && !(e.capUsd > 0) && !(e.capPct > 0)) { const a91 = Math.round(e.ask); if (a91 >= 91 && a91 <= 93) { cap *= 0.5; adaptM = adaptM * 0.5; } } // admin option: 91–93¢ entries have been losing lately, so bet half
      if (adaptM < 1 && cap < limit && S.perBetCap * 100 >= limit) cap = limit; // a shrunk bet still buys one contract if a normal bet could
      const room = Math.min(cap, snap.balance, S.maxOpen * 100 - snap.open);
      const count0 = Math.floor(room / limit), count1 = count0;
      if (count0 < 1) { ev(`Skipped ${e.ticker}: not enough room (balance $${(snap.balance / 100).toFixed(2)}, open $${(snap.open / 100).toFixed(2)}).`); return { skipped: "no room" }; }
      held = count0 * limit; snap.balance -= held; snap.open += held; if (snap.shard != null) snap.shard -= held; // reserve this order's cost right away, so entries at the same moment cannot spend the same money
      { const need = count0 * limit + 100; if (!(snap.shard != null && snap.shard + held >= need)) { const fr = await fundCrypto(need, snap.raw); acct = null; if (fr.slow || fr.error) ev("Could not move cash to Kalshi's crypto balance yet" + (fr.error ? ": " + fr.error : "") + ". Trying the order anyway."); } }
      { const gr = guard.check(count0 * limit); if (gr) { if (S.guardNote !== gr) { S.guardNote = gr; ev("Skipped: " + gr + "."); } return { skipped: "platform protection" }; } S.guardNote = null; } // platform-wide safety rails (total exposure cap, Kalshi error pause)
      let count = count0; // depth + fresh price check: one quick look at the market right before ordering
      if (S.depthCap !== false || Math.round(e.ask) === 50) { // a flat 50¢ is often the feed's stand-in for "no quote", so it is always checked against the live market first, whatever the setting
        try {
          const mk0 = ((await Promise.race([api.get("/markets/" + encodeURIComponent(e.ticker)), new Promise((_, rj) => setTimeout(() => rj(new Error("slow")), 900))])) || {}).market || {};
          const fa = cn(e.side === "yes" ? mk0.yes_ask_dollars : mk0.no_ask_dollars), fs = Number(e.side === "yes" ? (mk0.yes_ask_size_fp ?? mk0.yes_ask_size) : (mk0.no_ask_size_fp ?? mk0.no_ask_size));
          if (fa == null) { held = 0; snap.balance += count0 * limit; snap.open -= count0 * limit; if (snap.shard != null) snap.shard += count0 * limit; S.slipSkips = (S.slipSkips || 0) + 1; return { skipped: "no offers right now" }; }
          if (fa > limit) { snap.balance += count0 * limit; snap.open -= count0 * limit; if (snap.shard != null) snap.shard += count0 * limit; held = 0; S.slipSkips = (S.slipSkips || 0) + 1; ev(`Skipped ${e.ticker}: price already ${fa}¢ (saw ${Math.round(e.ask)}¢, allowance ${slip}¢).`); return { skipped: "price moved" }; }
          if (Number.isFinite(fs) && fs >= 1 && fs < count0) { const back = (count0 - Math.floor(fs)) * limit; count = Math.floor(fs); snap.balance += back; snap.open -= back; if (snap.shard != null) snap.shard += back; held = count * limit; S.depthTrims = (S.depthTrims || 0) + 1; }
        } catch { if (Math.round(e.ask) === 50) { snap.balance += count0 * limit; snap.open -= count0 * limit; if (snap.shard != null) snap.shard += count0 * limit; held = 0; S.slipSkips = (S.slipSkips || 0) + 1; return { skipped: "no offers right now" }; } } // a flat 50¢ is the feed's stand-in for an empty book: if the check could not confirm real offers, do not send the order
      }
      // Kalshi retired POST /portfolio/orders (HTTP 410). V2 quotes everything on the YES leg: buying YES = a "bid" at the YES price; buying NO at n cents = an "ask" (sell YES) at 100-n cents.
      const yesPrice = e.side === "yes" ? limit : 100 - limit;
      const body = { ticker: e.ticker, client_order_id: `kc_${e.ticker}_${e.tier}`.slice(0, 64), side: e.side === "yes" ? "bid" : "ask", count: String(count), price: (yesPrice / 100).toFixed(2), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross" };
      const opp = S.orders.find((o) => o.ticker === e.ticker && o.bot && o.bot !== botId && o.side !== e.side && o.filled > 0);
      if (opp) { ev(`Skipped ${e.ticker}: ${opp.bot} already bought ${opp.side.toUpperCase()} here, so ${botId} will not buy the other side.`); return { skipped: "other side held" }; }
      const orderMs0 = (t) => now() - t; const rec = { t: now(), bot: botId, ticker: e.ticker, side: e.side, tier: e.tier, wanted: count, limit, adapt: adaptM !== 1 ? adaptM : undefined, close: Number(e.close) || null, saw: Math.round(e.ask) };
      S.orders.unshift(rec); S.orders.length = Math.min(S.orders.length, 100);
      try {
        const tSend = now(); rec.prepMs = tSend - t0;
        const o = (await api.post("/portfolio/events/orders", body)) || {};
        rec.orderMs = now() - tSend;
        rec.cached = wasCached;
        const filled = Number(o.fill_count) || 0, left = Number(o.remaining_count) || 0, avg = Number(o.average_fill_price);
        Object.assign(rec, { id: o.order_id, status: filled > 0 ? (left > 0 ? "partial" : "filled") : "no fill", filled, cost: filled > 0 && Number.isFinite(avg) ? Math.round(filled * (e.side === "yes" ? avg : 1 - avg) * 100) : 0 });
        S.fails = 0;
        if (filled === 0) { // missed: look at the market right now, say why, and retry once if the price is still inside the allowed slippage
          const miss = { saw: Math.round(e.ask), limit, ms: orderMs0(tSend) };
          try {
            const mk = ((await api.get("/markets/" + encodeURIComponent(e.ticker))) || {}).market || {}, nowAsk = cn(e.side === "yes" ? mk.yes_ask_dollars : mk.no_ask_dollars);
            miss.now = nowAsk; miss.why = nowAsk == null ? "no offers at all" : nowAsk > limit ? `price moved up ${nowAsk - miss.saw}¢ (over the ${slip}¢ allowance)` : "price was fine, the offer vanished or was too small";
            const sz = Number(e.side === "yes" ? (mk.yes_ask_size_fp ?? mk.yes_ask_size) : (mk.no_ask_size_fp ?? mk.no_ask_size)); if (Number.isFinite(sz)) miss.size = sz;
            const key = nowAsk == null ? "none" : nowAsk > limit ? "moved" : "vanished"; const ms = (S.mstat ||= { since: now(), total: 0, moved: 0, vanished: 0, none: 0, rescued: 0 }); ms.total++; ms[key]++;
            let na = nowAsk, nsz = Number.isFinite(sz) ? sz : null; const tries = [];
            for (let n = 1; n <= 4; n++) { // up to four retries at the fresh price, sized to what is actually offered
              if (na == null || na > limit || !(e.close > now() + 10000) || !S.armed || S.endAfter) break;
              const need = count - (rec.filled || 0), cnt = nsz != null && nsz >= 1 ? Math.min(need, Math.floor(nsz)) : need; if (cnt < 1) break;
              const rN = (await api.post("/portfolio/events/orders", { ...body, count: String(cnt), client_order_id: (body.client_order_id.slice(0, 60) + "_r" + n) })) || {}, fN = Number(rN.fill_count) || 0, aN = Number(rN.average_fill_price);
              tries.push(fN > 0 ? `filled ${fN}/${cnt}` : "no fill");
              if (fN > 0) { rec.filled = (rec.filled || 0) + fN; rec.status = rec.filled < count ? "partial" : "filled"; rec.cost = (rec.cost || 0) + (Number.isFinite(aN) ? Math.round(fN * (e.side === "yes" ? aN : 1 - aN) * 100) : 0); rec.retried = true; }
              if ((rec.filled || 0) >= count) break;
              if (n < 4) { try { const m2 = ((await api.get("/markets/" + encodeURIComponent(e.ticker))) || {}).market || {}; na = cn(e.side === "yes" ? m2.yes_ask_dollars : m2.no_ask_dollars); const z = Number(e.side === "yes" ? (m2.yes_ask_size_fp ?? m2.yes_ask_size) : (m2.no_ask_size_fp ?? m2.no_ask_size)); nsz = Number.isFinite(z) ? z : null; } catch { break; } }
            }
            if (tries.length) miss.retry = tries.join(", then "); if (rec.filled > 0) ms.rescued++;
          } catch (er) { miss.err = String(er.message || er).slice(0, 80); }
          rec.miss = miss; if (!rec.filled) { try { tell("miss", `⏭️ Missed ${e.side.toUpperCase()}: ` + (miss.now == null ? "no offers" : miss.now > limit ? `price moved +${miss.now - miss.saw}¢` : "offer too small")); } catch {} }
          ev(`Missed ${e.ticker}: saw ${miss.saw}¢, now ${miss.now ?? "none"}¢, limit ${limit}¢ · ${miss.why || miss.err || "unknown"}${miss.size != null ? ", size " + miss.size : ""}${miss.retry ? " · retry " + miss.retry : ""}.`);
        }
        if (rec.filled > 0 && rec.cost) { const sl = rec.cost / rec.filled - rec.saw, st = (S.slipStat ||= { n: 0, sum: 0, by: {} }), cc = coinOfTicker(e.ticker) || "?", b = (st.by[cc] ||= { n: 0, sum: 0 }); st.n += rec.filled; st.sum += sl * rec.filled; b.n += rec.filled; b.sum += sl * rec.filled; }
        if (rec.filled > 0 && rec.cost) { try { const so = (S.slipOpen ||= {}), q = so[e.ticker], cn0 = coinOfTicker(e.ticker) || "?"; // read-only record of what this bet paid over the price seen, kept until it settles (see SLIPLOG)
          if (q) { q.n += rec.filled; q.cost += rec.cost; q.avg = q.cost / q.n; } else so[e.ticker] = { bot: botId, coin: cn0, side: e.side, saw: rec.saw, limit, allow: slip, avg: rec.cost / rec.filled, n: rec.filled, cost: rec.cost, t: now(), close: rec.close, retried: !!rec.retried };
          const ks0 = Object.keys(so); if (ks0.length > 400) for (const k of ks0.sort((x, y) => so[x].t - so[y].t).slice(0, ks0.length - 400)) delete so[k]; } catch {} }
        held = Math.max(0, held - (rec.cost || 0));
        ev(`Real order: ${count} ${e.side.toUpperCase()} on ${e.ticker} at up to ${limit}¢ → ${rec.status}${rec.retried ? " (on retry)" : ""}, filled ${rec.filled}. Speed: ${rec.prepMs} ms checks + ${rec.orderMs} ms order.`);
        if (rec.filled > 0 && rec.cost) { const en = (S.ent ||= {}); en[e.ticker] = { c: Math.round(rec.cost / rec.filled), n: rec.filled, t: now(), b: botId }; const ks = Object.keys(en); if (ks.length > 3000) for (const k of ks.sort((x, y) => en[x].t - en[y].t).slice(0, ks.length - 3000)) delete en[k]; } // permanent per-bet entry price, so Reports can see it long after the recent-orders list has moved on
        if (rec.filled > 0) { try { (S.tgOpen ||= {})[e.ticker] = now(); { const ti = (S.tgInfo ||= {})[e.ticker]; if (ti) ti.cost += rec.cost / 100; else S.tgInfo[e.ticker] = { side: e.side, cost: rec.cost / 100, c: Math.round(rec.cost / rec.filled), t: now() }; } save(); tell("trade", `🟢 ${e.side.toUpperCase()} $${(rec.cost / 100).toFixed(2)}`); } catch {} }
      } catch (err) {
        const m = String(err.message || err); rec.status = "error"; rec.error = m.slice(0, 160);
        if (/HTTP 409/.test(m)) { rec.status = "duplicate"; ev(`Order for ${e.ticker} ${e.tier} already placed (kept one).`); }
        else if (/insufficient_shard_balance|insufficient.{0,20}balance/i.test(m)) { ev("Order failed: Kalshi says there is no cash on its crypto balance."); disarm("Kalshi says there is no cash on its crypto balance and the bot could not move it there. Placing one small crypto trade in the Kalshi app moves cash automatically (or add funds if the account is empty), then turn the bot on again."); }
        else if (/HTTP 40[13]/.test(m)) disarm("Kalshi refused the order. The API key may not have trading permission: " + m.slice(0, 100));
        else { ev("Order failed: " + m.slice(0, 140)); S.fails = (S.fails || 0) + 1; if (S.fails >= 3) { S.fails = 0; disarm("3 orders in a row failed, so it stopped itself: " + m.slice(0, 100)); } }
      }
      save(); try { ledger({ ...rec }); } catch {} { const tm = setTimeout(() => { if (S.armed) acctRefresh().catch(() => {}); }, 1500); if (tm.unref) tm.unref(); } return rec;
    } catch (err) { ev("Real bot check failed, no order placed: " + String(err.message || err).slice(0, 120)); return { skipped: "error" }; }
    finally { if (held && A && A === acct) { A.balance += held; A.open -= held; if (A.shard != null) A.shard += held; } }
  }
  function config(c) {
    // settings can be changed while the bot is on: a bet already placed keeps the values it was placed with, and the next entry uses the new ones
    if (c.botIds !== undefined || c.botId !== undefined) { // follow up to 25 bots at once; they share the same per-bet, daily-loss and open-money limits
      const list = Array.isArray(c.botIds) ? c.botIds : c.botId ? [c.botId] : [];
      const nb = [...new Set(list.map(String).filter(Boolean))].slice(0, MAX_BOTS); if (S.armed && !nb.length) throw new Error("Keep at least one bot while the real bot is on."); S.botIds = nb; S.botId = S.botIds[0] || null;
    }
    S.sizing = ""; // Martingale and Kelly removed: always normal sizing
    if (c.mgMult !== undefined) S.mgMult = clamp(c.mgMult, 1.1, 5, 2); if (c.mgMax !== undefined) S.mgMax = Math.round(clamp(c.mgMax, 1, 10, 4)); if (c.kFrac !== undefined) S.kFrac = clamp(c.kFrac, 0.05, 1, 0.25);
    if (c.perBetCap !== undefined) S.perBetCap = clamp(c.perBetCap, 1, HARD.perBetCap, S.perBetCap);
    if (c.dailyLossLimit !== undefined) S.dailyLossLimit = !(Number(c.dailyLossLimit) >= 1) ? 0 : clamp(c.dailyLossLimit, 1, HARD.dailyLossLimit, S.dailyLossLimit);
    if (c.slip !== undefined) S.slip = clamp(c.slip, 0, 25, S.slip ?? 2);
    if (c.depthCap !== undefined) S.depthCap = !!c.depthCap;
    if (c.maxPxOn !== undefined) S.maxPx = c.maxPxOn ? 95 : 0;
    if (c.adaptive !== undefined) { S.adaptive = !!c.adaptive; if (!S.adaptive) S.adaptMult = 1; }
    if (c.skip98 !== undefined) S.skip98 = !!c.skip98;
    if (c.half91 !== undefined) S.half91 = !!c.half91;
    if (c.ddPause !== undefined) { S.ddPause = !!c.ddPause; if (!S.ddPause) { S.ddPaused = false; S.ddShadow = []; } }
    if (c.needEdge !== undefined) S.needEdge = !!c.needEdge;
    if (c.maxSell !== undefined) S.maxSell = !!c.maxSell;
    if (c.flipGuard !== undefined) S.flipGuard = [0.25, 0.5, 1].includes(Number(c.flipGuard)) ? Number(c.flipGuard) : 0;
    if (c.profitOn !== undefined) S.profitOn = !!c.profitOn;
    if (c.profitGoal !== undefined) S.profitGoal = !(Number(c.profitGoal) >= 1) ? 0 : clamp(c.profitGoal, 1, 1e9, S.profitGoal || 0);
    if (Array.isArray(c.skipCoins)) S.skipCoins = [...new Set(c.skipCoins.map(String).filter((x) => ["BTC", "ETH", "SOL", "XRP", "DOGE"].includes(x)))];
    if (Array.isArray(c.skipHours)) S.skipHours = [...new Set(c.skipHours.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 23))];
    if (c.maxOpen !== undefined) S.maxOpen = clamp(c.maxOpen, 1, HARD.maxOpen, S.maxOpen);
    save();
  }
  async function arm(confirm) {
    if (String(confirm || "").trim().replace(/\s+/g, " ").toUpperCase() !== "GO LIVE") throw new Error('Type GO LIVE to confirm.'); // any capitals, spaces around it are fine
    if (!S.botIds.length) throw new Error("Choose which bot to follow first.");
    if (!entitled()) throw new Error("An active subscription is needed to go live.");
    if (!getKeySet()) throw new Error("No Kalshi key is set on the server.");
    const snap = await snapshot(); // proves the key works and starts today's loss tracking from here
    if (snap.balance < 100) throw new Error("Kalshi balance is under $1.");
    if (!S.day || S.day.key !== dayKey(now())) S.day = { key: dayKey(now()), equity0: snap.equity }; // re-arming the same day keeps the day's starting point, so the loss limit cannot be reset by toggling
    S.stopNote = null; S.armed = true; ev(`Real bot ARMED on ${S.botIds.join(", ")}: up to $${S.perBetCap} a bet, ${S.dailyLossLimit > 0 ? `stops at $${S.dailyLossLimit} down today` : "no daily stop"}.`);
    try { tell("start", `▶️ Bot started · $${S.perBetCap}/bet · ${S.dailyLossLimit > 0 ? `stops at -$${S.dailyLossLimit}` : "no daily stop"}`); } catch {}
  }
  const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("Kalshi is slow to answer")), ms))]); // a stuck Kalshi call must never freeze a safety button
  async function kill() {
    disarm("kill switch"); S.stopNote = "kill"; save(); // the bot is off the instant this runs; the clean-up below only talks to Kalshi
    const work = killWork().catch((e) => { try { ev("Kill switch clean-up failed: " + String(e.message || e).slice(0, 100)); } catch {} return { cancelled: 0, closed: 0, failed: 1, err: String(e.message || e).slice(0, 100) }; });
    const first = await Promise.race([work, new Promise((r) => setTimeout(() => r(null), 6000))]);
    return first || { cancelled: 0, closed: 0, failed: 0, pending: true }; // still closing in the background
  }
  async function killWork() {
    let cancelled = 0, err = null;
    const own = mine(); try { const r = await within(api.get("/portfolio/orders?status=resting&limit=100"), 20000); for (const o of r.orders || []) { if (own && !own.has(o.ticker)) continue; try { await within(api.del("/portfolio/events/orders/" + o.order_id), 20000); cancelled++; } catch (e) { err = String(e.message || e).slice(0, 100); } } } catch (e) { err = String(e.message || e).slice(0, 100); }
    // Then exit every open position: sell YES = an "ask" at 1¢, sell NO = a "bid" at 99¢ (V2 quotes the YES leg), immediate-or-cancel so it takes whatever the book offers right now.
    let closed = 0, failed = 0;
    try {
      const r = await within(api.get("/portfolio/positions?limit=200&count_filter=position"), 20000);
      for (const p of r.market_positions || []) {
        const n = Number(p.position ?? p.position_fp) || 0; if (!n || (own && !own.has(p.ticker))) continue; // positions opened outside the app are left alone
        try {
          await within(api.post("/portfolio/events/orders", { ticker: p.ticker, client_order_id: `kc_exit_${p.ticker}_${now()}`.slice(0, 64), side: n > 0 ? "ask" : "bid", count: String(Math.abs(n)), price: n > 0 ? "0.01" : "0.99", time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross" }), 20000);
          closed++;
        } catch (e) { failed++; err = String(e.message || e).slice(0, 100); }
      }
    } catch (e) { err = String(e.message || e).slice(0, 100); }
    ev(`Kill switch: bot off, ${cancelled} resting order${cancelled === 1 ? "" : "s"} cancelled, exit sent for ${closed} position${closed === 1 ? "" : "s"}${failed ? ", " + failed + " could not be closed" : ""}${err ? " (" + err + ")" : ""}.`);
    return { cancelled, closed, failed, err };
  }
  // "End session": stop for good once the trades that are open now have finished. No open trade = stops right away.
  async function endAfter(on) {
    if (!S.armed) { S.endAfter = false; save(); return { endAfter: false, stopped: false }; }
    if (!on) { S.endAfter = false; ev("Ending the session was cancelled; the bot keeps trading."); return { endAfter: false, stopped: false }; }
    let snap = null; try { snap = snapCache && now() - snapCache.t < 20000 ? snapCache.snap : await within(snapshot(), 6000); snapCache = { t: now(), snap }; } catch {} // if Kalshi is slow, still stop new trades right now
    if (snap && snap.open <= 0) { disarm("session ended (no trade was open)"); return { endAfter: false, stopped: true }; }
    S.endAfter = true; save(); ev("Ending the session: no new trades; the bot stops when the open trade finishes."); return { endAfter: true, stopped: false };
  }
  let tgLast = 0;
  async function settleCheck() { // tell the user how each bot trade finished (only for trades this run announced)
    const open = S.tgOpen || {}, ks = Object.keys(open); if (!ks.length || now() - tgLast < 45000) return; tgLast = now();
    for (const k of ks) if (now() - open[k] > 4 * 3600000) { delete open[k]; if (S.tgInfo) delete S.tgInfo[k]; }
    await pnl(40000); const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
    for (const r of rowsCache || []) {
      const t0 = open[r.ticker]; if (!t0) continue;
      if (num(r.market_exposure_dollars) !== 0 || !(Date.parse(r.last_updated_ts || r.settled_time) > t0)) continue;
      const p = Math.round((num(r.realized_pnl_dollars) - num(r.fees_paid_dollars)) * 100) / 100; const ti = (S.tgInfo || {})[r.ticker]; delete open[r.ticker]; if (S.tgInfo) delete S.tgInfo[r.ticker]; save();
      try { const so = (S.slipOpen || {})[r.ticker]; if (so) { delete S.slipOpen[r.ticker]; const ln = { ...so, ticker: r.ticker, slip: +(so.avg - so.saw).toFixed(2), pnl: p, settled: now() }; fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.appendFileSync(path.join(path.dirname(FILE()), "sliplog.jsonl"), JSON.stringify(ln) + "\n"); console.log("SLIPLOG " + JSON.stringify(ln)); } } catch {}
      if (p > 0 && ti) { try { onWin({ ticker: r.ticker, coin: (/^KX([A-Z]+?)15M/.exec(String(r.ticker || "")) || [])[1], side: ti.side, chance: ti.c, cost: ti.cost, paid: ti.cost + p, placedAt: ti.t }); } catch {} }
      tell("settle", `${p >= 0 ? "✅ +" : "❌ -"}$${Math.abs(p).toFixed(2)}`);
    }
  }
  // Optional cash-out at the top (off by default): when a held bet can be sold at 99 cents (the most a contract can sell for), sell it with a limit at exactly 99, so there is never slippage. Anything that cannot fill at 99 stays held to settlement.
  async function maxSellCheck() {
    const t0 = now(), seen = new Set();
    for (const o of S.orders || []) {
      if (!o || !(o.filled > 0) || seen.has(o.ticker + o.side)) continue; seen.add(o.ticker + o.side);
      const cl = Number(o.close) || 0, closeMs = cl && cl < 1e12 ? cl * 1000 : cl; if (!closeMs || closeMs <= t0 + 1500 || t0 - o.t > 20 * 60000) continue;
      try {
        const mk = await marketNow(o.ticker), bid = o.side === "yes" ? mk.yesBid : mk.noBid; if (bid == null || bid < 99) continue;
        const ours = (S.orders || []).filter((x) => x.ticker === o.ticker && x.side === o.side).reduce((a, x) => a + (Number(x.filled) || 0), 0), sold = S.maxSold && S.maxSold[o.ticker + o.side] || 0;
        const pos = ((await api.get("/portfolio/positions?ticker=" + encodeURIComponent(o.ticker) + "&limit=5")) || {}).market_positions || [], p0 = pos.find((p) => p.ticker === o.ticker), n = p0 ? Number(p0.position_fp ?? p0.position) : 0;
        const held = n > 0 ? "yes" : "no", count = Math.min(Math.abs(Math.floor(n)), Math.max(0, ours - sold)); if (!Number.isFinite(n) || !count || held !== o.side) continue;
        const body = { ticker: o.ticker, client_order_id: `kc_max_${o.ticker}_${o.side}_${Date.now()}`.slice(0, 64), side: o.side === "yes" ? "ask" : "bid", count: String(count), price: o.side === "yes" ? "0.99" : "0.01", time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross" };
        const r = (await api.post("/portfolio/events/orders", body)) || {}, filled = Number(r.fill_count) || 0;
        if (filled > 0) { (S.maxSold ||= {})[o.ticker + o.side] = sold + filled; ev(`Cash-out at the top: sold ${filled}/${count} ${o.side.toUpperCase()} on ${o.ticker} at 99¢.`); try { ledger({ t: now(), bot: o.bot, ticker: o.ticker, side: o.side, cashout: 99, sold: filled }); } catch {} save(); }
      } catch {}
    }
  }
  const flipTried = new Set(); let flipBusy = false;
  async function flipCheck(mkts, nowMs = now()) { // flip guard (account-wide): in the last 5 seconds, if the index is back near the target and a held bet is up at least 1c after fees, sell it. Applies to every live bet, whatever each bot's own setting says.
    const thr = Number(S.flipGuard) || 0; if (!S.armed || !(thr > 0) || flipBusy) return; flipBusy = true;
    try {
      const by = new Map(); for (const o of S.orders || []) { if (!o || !(o.filled > 0) || !o.ticker) continue; const cl = Number(o.close) || 0, closeMs = cl && cl < 1e12 ? cl * 1000 : cl, left = (closeMs - nowMs) / 1000; if (!(left > 1 && left <= 5)) continue; const k = o.ticker + "|" + o.side, g = by.get(k) || { o, n: 0, cost: 0 }; g.n += o.filled; g.cost += Number(o.cost) || 0; by.set(k, g); }
      for (const [k, g] of by) {
        if (flipTried.has(k)) continue; const o = g.o, mkt = mkts && mkts[coinOfTicker(o.ticker)]; if (!mkt || mkt.ticker !== o.ticker || !(mkt.spot > 0 && mkt.target > 0 && mkt.vol > 0)) continue;
        const bid = o.side === "yes" ? 100 - mkt.noAsk : 100 - mkt.yesAsk, entry = g.n ? g.cost / g.n : 0; if (!(bid >= 1) || !(entry > 0) || bid - feeC(bid) < entry + feeC(entry) + 1) continue;
        const c = ctxOf(mkt.spot, mkt.target, mkt.vol, 1); if (!c || !(o.side === "yes" ? c.d < thr : c.d > -thr)) continue;
        flipTried.add(k); if (flipTried.size > 200) flipTried.delete(flipTried.values().next().value);
        const pos = ((await api.get("/portfolio/positions?ticker=" + encodeURIComponent(o.ticker) + "&limit=5")) || {}).market_positions || [], p0 = pos.find((p) => p.ticker === o.ticker), n = p0 ? Number(p0.position_fp ?? p0.position) : 0;
        const held = n > 0 ? "yes" : "no", sold = (S.maxSold && S.maxSold[k.replace("|", "")]) || 0, count = Math.min(Math.abs(Math.floor(n)), Math.max(0, g.n - sold)); if (!Number.isFinite(n) || !count || held !== o.side) continue;
        const mk = await marketNow(o.ticker), b2 = o.side === "yes" ? mk.yesBid : mk.noBid; if (b2 == null || b2 - feeC(b2) < entry + feeC(entry) + 1) continue;
        const slip = clamp(S.slip, 0, 25, 2), floor = Math.max(1, b2 - slip), yesPrice = o.side === "yes" ? floor : 100 - floor;
        const body = { ticker: o.ticker, client_order_id: `kc_flip_${o.ticker}_${o.side}_${Date.now()}`.slice(0, 64), side: o.side === "yes" ? "ask" : "bid", count: String(count), price: (yesPrice / 100).toFixed(2), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross" };
        const r = (await api.post("/portfolio/events/orders", body)) || {}, filled = Number(r.fill_count) || 0;
        if (filled > 0) { (S.maxSold ||= {})[o.ticker + o.side] = sold + filled; ev(`Flip guard: sold ${filled}/${count} ${o.side.toUpperCase()} on ${o.ticker} near ${b2}¢.`); try { ledger({ t: now(), bot: o.bot, ticker: o.ticker, side: o.side, flipGuard: b2, sold: filled }); } catch {} save(); }
      }
    } catch {} finally { flipBusy = false; }
  }
  async function ddCheck() { // score skipped bets once their markets settle, then decide whether the pause is on
    await pnl(60000); const base = S.perBetCap, keep = [];
    for (const x of S.ddShadow || []) {
      if (!(now() > (x.close || 0) + 90000)) { keep.push(x); continue; }
      try { const mk = ((await api.get("/markets/" + encodeURIComponent(x.ticker))) || {}).market || {}, r = String(mk.result || "");
        if (r === "yes" || r === "no") (S.ddAdj ||= []).push([x.close, shadowPnl(x.c, r === x.side, base, feeC(x.c))]); else if (now() < (x.close || 0) + 6 * 3600000) keep.push(x); } catch { keep.push(x); }
    }
    S.ddShadow = keep; if (S.ddAdj && S.ddAdj.length > 800) S.ddAdj.splice(0, S.ddAdj.length - 800);
    const dd = ddBetsOf([...ddPairs, ...(S.ddAdj || [])], now(), base), nx = ddPauseNext(!!S.ddPaused, dd);
    S.ddNow = Math.round(dd * 10) / 10;
    if (nx !== !!S.ddPaused) { S.ddPaused = nx; ev(nx ? `Drawdown Pause on: the bots are ${dd.toFixed(1)} bets below their high. No new bets until they recover.` : `Drawdown Pause off: back within ${(DD_BETS * DD_RESUME).toFixed(1)} bets of the high. Betting again.`); } else save();
  }
  async function tick() { // called every few seconds by the server
    try { await settleCheck(); } catch {}
    if (S.armed && S.adaptive) { try { const v = await pnl(60000), am = adaptiveMult(v.last20, S.perBetCap); if (am.mult !== (S.adaptMult || 1)) { S.adaptMult = am.mult; ev(`Adaptive Sizing: bets are now ${am.mult}× ($${(S.perBetCap * am.mult).toFixed(2)}): your last 20 bets are ${v.last20 >= 0 ? "+" : "-"}$${Math.abs(v.last20).toFixed(2)}.`); } } catch {} }
    if (S.armed && S.ddPause) { try { await ddCheck(); } catch {} }
    if (S.armed && S.maxSell) { try { await maxSellCheck(); } catch {} }
    try { await profitCheck(); } catch {}
    if (!S.armed || !S.endAfter) return;
    const snap = await snapshot(); snapCache = { t: now(), snap };
    if (snap.open <= 0) disarm("session ended after the open trade finished");
  }
  async function view() {
    const o = { skip98: !!S.skip98, half91: !!S.half91, dayStopped: !!(S.dayStop && S.dayStop === dayKey(now())), flipGuard: S.flipGuard || 0, maxSell: !!S.maxSell, profitOn: !!S.profitOn, profitGoal: S.profitGoal || 0, copyOn: !!S.copyOn, sizing: S.sizing || "", mgMult: S.mgMult || 2, mgMax: S.mgMax || 4, kFrac: S.kFrac || 0.25, armed: S.armed, botId: S.botId, botIds: S.botIds, endAfter: !!S.endAfter, stopNote: S.stopNote || null, perBetCap: S.perBetCap, slip: clamp(S.slip, 0, 25, 2), needEdge: !!S.needEdge, maxPxOn: S.maxPx > 0, adaptive: !!S.adaptive, ddPause: !!S.ddPause, ddPaused: !!S.ddPause && !!S.ddPaused, ddNow: S.ddPause ? (S.ddNow ?? null) : null, adaptMult: S.adaptive ? (S.adaptMult || 1) : 1, pxSkips: S.pxSkips || 0, skipCoins: S.skipCoins || [], skipHours: S.skipHours || [], missStats: S.mstat || null, depthCap: S.depthCap !== false, depthTrims: S.depthTrims || 0, slipSkips: S.slipSkips || 0, slipReal: S.slipStat && S.slipStat.n ? { n: S.slipStat.n, avg: +(S.slipStat.sum / S.slipStat.n).toFixed(2), by: Object.fromEntries(Object.entries(S.slipStat.by).map(([k, v]) => [k, { n: v.n, avg: +(v.sum / v.n).toFixed(2) }])) } : null, dailyLossLimit: S.dailyLossLimit, maxOpen: S.maxOpen, hard: HARD, keySet: !!getKeySet(), orders: S.orders.slice(0, 20), openTrades: S.orders.filter((x) => x.filled > 0 && x.close && x.close > now() - 20000).slice(0, 6).map((x) => ({ ticker: x.ticker, side: x.side, bot: x.bot, filled: x.filled, cost: x.cost, close: x.close })), events: S.events.slice(0, 60), balance: null, openCost: null, todayPnl: null };
    if (o.keySet) try { const { snap, stale } = await cachedSnapshot(); if (stale) o.stale = true; o.balance = snap.balance / 100; o.openCost = snap.open / 100; o.settling = !!snap.settling; if (S.day && S.day.key === dayKey(now())) o.todayPnl = (snap.equity - S.day.equity0) / 100; } catch (e) { o.error = String(e.message || e).slice(0, 140); }
    if (o.keySet && !o.error) { try { const p = await pnl(); if (p && Number.isFinite(p.day)) o.todayPnl = p.day; } catch {} } // Today = what settled today, the same number the menu shows
    if (o.keySet && !o.error && rowsCache) { // the five most recent bets that finished today (US Eastern day), newest first
      const D = 86400000, n0 = now(), d0 = Math.floor((n0 - 5 * 3600000) / D) * D + 5 * 3600000, f = (x) => { const v = Number(x); return Number.isFinite(v) ? v : 0; };
      o.recent = rowsCache.map((r) => ({ t: Date.parse(r.last_updated_ts || r.settled_time), r })).filter((x) => Number.isFinite(x.t) && x.t >= d0 && f(x.r.market_exposure_dollars) === 0)
        .sort((a, b) => b.t - a.t).slice(0, 5).map(({ t, r }) => ({ t, coin: ((/^KX([A-Z]+?)15M/.exec(String(r.ticker || "")) || [])[1] || "?"), pnl: Math.round((f(r.realized_pnl_dollars) - f(r.fees_paid_dollars)) * 100) / 100 }));
      o.last10 = rowsCache.map((r) => ({ t: Date.parse(r.last_updated_ts || r.settled_time), r })).filter((x) => Number.isFinite(x.t) && f(x.r.market_exposure_dollars) === 0)
        .sort((a, b) => b.t - a.t).slice(0, 10).map(({ t, r }) => ({ t, coin: ((/^KX([A-Z]+?)15M/.exec(String(r.ticker || "")) || [])[1] || "?"), pnl: Math.round((f(r.realized_pnl_dollars) - f(r.fees_paid_dollars)) * 100) / 100 }));
    }
    return o;
  }
  let pnlCache = null; // {t, v}: settled-market results for the whole account, cached so the menu can poll without hammering Kalshi
  async function pnl(maxAge = 60000) {
    if (pnlCache && now() - pnlCache.t < maxAge) return pnlCache.v;
    let rows = []; let cur = "";
    for (let i = 0; i < 30; i++) { // up to 30 pages of 1000 markets
      const r = await api.get("/portfolio/positions?settlement_status=all&count_filter=total_traded&limit=1000" + (cur ? "&cursor=" + encodeURIComponent(cur) : ""));
      for (const x of r.market_positions || []) rows.push(x);
      cur = r.cursor || ""; if (!cur || !(r.market_positions || []).length) break;
    }
    allRowsCache = rows; // every market the account has traded, kept before the bot filter so manual commodity trades can be totalled
    if (botTickers) { const tk = botTickers(); rows = rows.filter((r) => tk.has(r.ticker)); } // only markets the bot itself bought into; manual Kalshi trades are ignored
    const v = sumPnl(rows, now()); pnlCache = { t: now(), v }; rowsCache = rows;
    ddPairs = rows.map((r) => [Date.parse(r.last_updated_ts || r.settled_time), (Number(r.realized_pnl_dollars) || 0) - (Number(r.fees_paid_dollars) || 0)]).filter((x) => Number.isFinite(x[0]));
    return v;
  }
  let rowsCache = null, ddPairs = [];
  let allRowsCache = null;
  async function dayByPrefix(prefixes, maxAge = 40000) { await pnl(maxAge); const has = (r) => prefixes.some((p) => String(r.ticker || "").startsWith(p)); return { all: sumPnl((allRowsCache || []).filter(has), now()).day, bot: sumPnl((rowsCache || []).filter(has), now()).day }; } // today's realized P&L on markets whose ticker starts with any prefix: all of the account's trades, and the part the bots made
  async function spanByPrefix(prefixes, from, to, maxAge = 40000) { await pnl(maxAge); const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; }; let p = 0, n = 0, w = 0, l = 0; for (const r of allRowsCache || []) { if (!prefixes.some((q) => String(r.ticker || "").startsWith(q))) continue; const t = Date.parse(r.last_updated_ts || r.settled_time); if (!Number.isFinite(t) || t < from || t > to) continue; const v = num(r.realized_pnl_dollars) - num(r.fees_paid_dollars); if (!v && !num(r.total_traded_dollars)) continue; p += v; n++; if (v > 0.005) w++; else l++; } return { pnl: Math.round(p * 100) / 100, n, wins: w, losses: l }; } // realized P&L on markets whose ticker starts with any prefix, for positions last updated between from and to (ms)
  async function settled() { await pnl(); return rowsCache || []; } // every market the account has traded, with realized P&L and fees
  return { setDayStop(on) { S.dayStop = on ? dayKey(now()) : ""; save(); }, onEntry, marketNow, sellOut, setCopy(v) { S.copyOn = !!v; save(); }, config, arm, kill, view, disarm, pnl, dayByPrefix, spanByPrefix, settled, endAfter, tick, warm, flipCheck, openCents: () => (snapCache ? snapCache.snap.open : 0), state: S };
}
