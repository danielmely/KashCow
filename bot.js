// Paper-trading bot (stage 1). It makes the same decisions a live bot would, using real live prices, but
// moves no real money: fills are simulated at the ask (the price you would really pay), exits at the bid.
// Everything is logged so the profit and loss shows whether the strategy's edge survives real trading.
import { liveArrays } from "./extras.js";
import fs from "fs";
import path from "path";
import { dayLen, feeC, SLIP, ctxOf, passes, filterText, momZ, rsi, dirOf, DAY_KINDS, volDir, lvlDir, EXTRA_KINDS } from "./strategy.js";
import { normalize, inHours, DEF, KINDS } from "./backtest.js";
import * as LN from "./learner.js";
import { windowDir, streakDir, resultOf } from "./streak.js";

const FILE = (id = "custom") => path.join(process.env.DATA_DIR || "./data", id === "custom" ? "bot.json" : "bot-" + id + ".json");
const PAPER_DELAY = 1500, PAPER_SLIP = 2; // a real order takes about a second and a half to place, and pays at most this many cents over the price the bot saw; the paper bot now does the same
const WINDOW = 25;           // seconds after a minute mark during which that part may still be bought
const VOID_AFTER = 2 * 3600; // seconds after close with no result before a position is voided (cost refunded)

// Ready-made strategies you can paper-trade. "trend15" came out of a 365-day sweep of real settled markets: it was positive in every
// third of the year at 3-8 minutes left, but the edge is small (about +3% per bet after fees), so it needs a live paper test.
export const PRESETS = {
  trend15: { label: "Trend 1.5×", paid: true, test: { win: 96.7, roi: 3.5, bets: 782, drop: 14 },
    desc: "Bets the side Bitcoin is already on, only when it is at least 1.5 typical moves clear of the target. Checked at 6, 5 and 4 minutes left.",
    cfg: { kinds: ["trend"], minutes: [6, 5, 4], kp: { trend: { z: 1.5, lo: 5, hi: 95 } }, sides: "both", pct: 5, sizeMode: "pct", fixed: 5, maxBet: 250, tp: null, sl: 0 } },
};
PRESETS.trend18 = { label: "Trend 1.8×", paid: true, test: { win: 97.2, roi: 3.3, bets: 354, drop: 12 },
  desc: "The same idea but pickier: it waits for Bitcoin to be 1.8 typical moves clear. About half as many bets, a slightly higher win rate.",
  cfg: { ...PRESETS.trend15.cfg, kp: { trend: { z: 1.8, lo: 5, hi: 95 } } } };
PRESETS.trend2 = { label: "Trend 1.5× + 1.8× (Stacked)", paid: true, test: { win: 96.8, roi: 3.4, bets: 1136, drop: 19.6 },
  desc: "Two Trend bets per market: one at 1.5 typical moves and a second at 1.8, each 5% of the balance. It grew faster than 1.5× alone in the test but had a deeper worst drop. Both bets lose together.",
  cfg: { ...PRESETS.trend15.cfg, stack: { on: true, z: 1.8, pct: 5 } } };
PRESETS.eth15 = { label: "ETH Trend 1.5×", asset: "ETH", paid: true, test: { win: 97.1, roi: 4.6, bets: 689, drop: 9 },
  desc: "Trend 1.5× on Ethereum's 15-minute markets: bets the side Ether is already on, only when it is at least 1.5 typical moves clear of the target. Checked at 6, 5 and 4 minutes left.",
  cfg: { ...PRESETS.trend15.cfg, maxPx: 95 } };
PRESETS.eth18 = { label: "ETH Trend 1.8×", asset: "ETH", paid: true, test: { win: 98.3, roi: 6.0, bets: 347, drop: 5 },
  desc: "The pickier version on Ethereum: waits for Ether to be 1.8 typical moves clear. About half as many bets, a higher win rate.",
  cfg: { ...PRESETS.trend15.cfg, kp: { trend: { z: 1.8, lo: 5, hi: 95 } } } };
export const assetOf = (id) => (PRESETS[id] && PRESETS[id].asset) || "BTC";
export function cleanCfg(o = {}, base = PRESETS.trend15.cfg) {
  const kp = {}; for (const k of new Set([...Object.keys(base.kp || {}), ...Object.keys(o.kp || {})])) kp[k] = { ...(base.kp || {})[k], ...(o.kp || {})[k] };
  const n = normalize({ ...base, ...o, kp, minutes: o.minutes ?? base.minutes });
  const st = { on: false, z: 1.8, pct: 5, ...(base.stack || {}), ...(o.stack || {}) }, c = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
  return { combo: n.combo, kinds: n.kinds, minutes: n.minutes, kp: n.kp, sides: n.sides, pct: n.pct, sizeMode: n.sizeMode, fixed: n.fixed, maxBet: n.maxBet, tp: n.tp, sl: n.sl, tpPct: n.tpPct || 0, slPct: n.slPct || 0, slUsd: n.slUsd, stack: { on: !!st.on, z: c(st.z, 0.1, 10, 1.8), pct: c(st.pct, 1, 100, 5) }, hrFrom: n.hrFrom, hrTo: n.hrTo, ddStop: n.ddStop, lossUsd: n.lossUsd, profitUsd: n.profitUsd, qty: n.qty, tpAbs: n.tpAbs, sizing: n.sizing, mgMult: n.mgMult, mgMax: n.mgMax, kFrac: n.kFrac, flip: n.flip, minZ: n.minZ || 0, maxPx: n.maxPx || 0 };
}
export function newState(start = 100, key = "trend15") {
  return { v: 1, mode: "preset", preset: key, cfg: cleanCfg({}, PRESETS[key].cfg), enabled: false, runDays: null, run: null, startBalance: start, cash: start, realized: 0, lots: [], trades: [], plans: {}, log: [], dailyLossPct: 10, day: { key: "", startEquity: start, pnl: 0, halted: false }, seq: 0 };
}

// A real order book never shows 50¢ on both sides (the two asks add up to more than 100). The feed shows exactly that when it has no quote, so paper bets must not fill on it.
export const noQuote = (mkt) => !!mkt && mkt.yesAsk === 50 && mkt.noAsk === 50;
export function createBot({ learnOf = () => null, adminOk = () => true, recFor, onChange = () => {}, onEntry = () => {}, onTrade = () => {}, canTrade = () => null, state = newState() }) {
  const S = state;
  const note = (now, msg) => { S.log.unshift({ t: now, msg }); if (S.log.length > 40) S.log.length = 40; };
  const openCost = () => S.lots.reduce((a, l) => a + (l.contracts * l.entry) / 100 + l.fee, 0);
  const equity = () => S.cash + openCost();

  const startRun = (now) => { S.run = S.runDays ? { days: S.runDays, start: now, until: now + S.runDays * 86400000, equity0: equity(), n: 0, wins: 0, done: false } : null; };
  function rollDay(now) {
    const key = new Date(now).toISOString().slice(0, 10);
    if (S.day.key !== key) S.day = { key, startEquity: equity(), pnl: 0, halted: false };
  }
  function closeLot(lot, now, reason, result, payout) {
    const cost = (lot.contracts * lot.entry) / 100 + lot.fee, total = lot.proceeds + payout, pnl = total - cost;
    S.cash += payout; S.realized += pnl; S.day.pnl += pnl;
    { const z = ((S.sz = S.sz || {})[lot.tier || lot.kind] = S.sz[lot.tier || lot.kind] || { streak: 0, n: 0, w: 0 }); z.n++; if (pnl > 0) { z.w++; z.streak = 0; } else z.streak++; } // record behind Martingale and Kelly sizing
    if (S.run) { S.run.n++; if (pnl > 0) S.run.wins++; }
    const tr = { t: now, ticker: lot.ticker, side: lot.side, minute: lot.minute, part: lot.part, contracts: lot.contracts, entry: lot.entry, cost, pnl, ret: cost ? pnl / cost : 0, reason, result, expected: lot.expected };
    if (lot.fs && Object.keys(lot.fs).length && reason !== "flip guard") { // what the flip guard would have done on this bet (real timing and prices), logged without acting
      const n = lot.contracts, ent = lot.entry + feeC(lot.entry), w = {}; for (const [k, v] of Object.entries(lot.fs)) w[k] = { bid: v.bid, pnl: Math.round(n * (v.bid - feeC(v.bid) - ent)) / 100 };
      (S.flipLog ||= []).unshift({ t: now, ticker: lot.ticker, kind: lot.kind, side: lot.side, entry: lot.entry, n, held: Math.round(pnl * 100) / 100, w }); if (S.flipLog.length > 400) S.flipLog.length = 400;
    }
    S.trades.unshift(tr); try { onTrade(tr); } catch {}
    if (S.trades.length > 500) S.trades.length = 500;
    S.lots = S.lots.filter((l) => l !== lot);
    const limit = (S.day.startEquity * S.dailyLossPct) / 100;
    S.day.peakPnl = Math.max(S.day.peakPnl || 0, S.day.pnl); const dd = S.cfg.ddStop || 0;
    if (!S.day.halted && dd && S.day.peakPnl - S.day.pnl >= ((S.day.startEquity + S.day.peakPnl) * dd) / 100) { S.day.halted = true; note(now, "Drawdown auto-stop: down " + dd + "% from today's peak, no new entries today."); }
    if (!S.day.halted && adminOk() && S.cfg.profitUsd > 0 && S.day.pnl >= S.cfg.profitUsd) { S.day.halted = true; note(now, "Profit stop reached: no new entries today."); }
    if (!S.day.halted && adminOk() && S.cfg.lossUsd > 0 && S.day.pnl <= -S.cfg.lossUsd) { S.day.halted = true; note(now, "Daily stop loss reached: no new entries today."); }
    if (!S.day.halted && S.day.pnl <= -limit) { S.day.halted = true; note(now, "Daily loss limit reached: no new entries today."); }
  }

  function decide(now, mkt) {
    const left = (mkt.close - now) / 1000;
    if (S.day.halted) return { skip: true, reason: "daily loss limit reached" };
    let best = null;
    for (let N = 1; N <= 14; N++) {
      if (left < N * 60 - WINDOW) continue; // that moment has already passed
      const r = recFor(N); if (!r || !r.ok || r.tier === "none") continue;
      const score = (r.lowReturn > 0 ? r.lowReturn : Math.max(0, r.test ? r.test.avgReturn : 0) * 0.5) * r.fraction;
      if (!best || score > best.score) best = { N, r, score };
    }
    if (!best) return { skip: true, reason: "no strategy fits the time left" };
    const { N, r } = best, st = r.stack;
    return { skip: false, minutes: N, filter: r.filter || { id: "any" }, tier: r.tier, side: r.side, lo: r.band[0], hi: r.band[1], rule: r.rule, fraction: r.fraction, parts: st ? st.parts : 1, exit: st ? st.exit : "rule", expected: r.test ? r.test.avgReturn : 0, done: [], partsEff: null, stake: null, decidedAt: now };
  }

  function tryPart(now, mkt, plan, j) {
    const ask = plan.side === "yes" ? mkt.yesAsk : mkt.noAsk, sp = ask - SLIP;
    if (!(ask > 0 && ask < 100)) return note(now, `Part ${j + 1}: no price`);
    if (noQuote(mkt)) return note(now, `Part ${j + 1}: no real quote (both sides show a flat 50¢)`);
    const unit = (ask + feeC(ask)) / 100;
    if (plan.stake === null) { // first attempt fixes the size
      plan.stake = plan.fraction * equity();
      plan.partsEff = Math.max(1, Math.min(plan.parts, Math.floor(plan.stake / unit)));
      if (plan.stake < unit) { plan.skip = true; plan.reason = "stake smaller than one contract"; return note(now, `Skipped ${mkt.ticker}: $${plan.stake.toFixed(2)} is less than one contract.`); }
    }
    if (j >= plan.partsEff) return;
    if (plan.filter && plan.filter.id !== "any") {
      const c = ctxOf(mkt.spot, mkt.target, mkt.vol, plan.minutes - j);
      if (!passes(plan.filter, plan.side, c, sp)) return note(now, `Part ${j + 1} skipped: the price condition (${filterText(plan.filter)}) is not met.`);
    }
    if (!(sp >= plan.lo && sp < plan.hi)) return note(now, `Part ${j + 1} skipped: ${plan.side.toUpperCase()} at ${ask}¢ is outside ${plan.lo}-${plan.hi - 1}¢.`);
    const contracts = Math.floor(plan.stake / plan.partsEff / unit);
    if (contracts < 1) return note(now, `Part ${j + 1} skipped: too small for one contract.`);
    const fee = (contracts * feeC(ask)) / 100, cost = (contracts * ask) / 100 + fee;
    if (cost > S.cash + 1e-9) return note(now, `Part ${j + 1} skipped: not enough cash.`);
    S.cash -= cost;
    const tp = plan.rule.id === "tp" && ask + plan.rule.x <= 99 ? ask + plan.rule.x : null;
    S.lots.push({ id: ++S.seq, ticker: mkt.ticker, close: mkt.close, side: plan.side, minute: plan.minutes - j, part: j + 1, contracts, entry: ask, fee, tp, half: plan.exit === "half", soldCnt: 0, proceeds: 0, expected: plan.expected, openedAt: now });
    note(now, `Bought ${contracts} ${plan.side.toUpperCase()} at ${ask}¢ (part ${j + 1}, ${plan.minutes - j} min left).`);
  }

  S.pend = []; // entries waiting for their fill (not saved: a restart just drops them)
  const yesH = []; // the yes price about every 5 s for a few minutes, for the Panic fade bet
  const spotH = []; // index price about every 10 s for the last ~80 min (lost on a restart: RSI bets wait until it has refilled)
  const closeAt = (tt) => { for (let i = spotH.length - 1; i >= 0; i--) if (spotH[i][0] <= tt) return tt - spotH[i][0] <= 90000 ? spotH[i][1] : null; return null; };
  function rsiNow(now, period, stepMin, back = 0) { // RSI of the closed candles only: each close is the price at the last candle boundary
    const sm = stepMin * 60000, last = Math.floor(now / sm) * sm - back * sm, c = []; for (let i = period; i >= 0; i--) { const v = closeAt(last - i * sm); if (!v) return null; c.push(v); } return rsi(c, period);
  }
  function step(now, mkt, results = {}) {
    rollDay(now);
    if (S.enabled && S.run && !S.run.done && now >= S.run.until) { // a timed paper run is over: stop taking new bets (open ones still settle)
      S.enabled = false; S.run.done = true; S.run.end = now; note(now, `Finished the ${S.run.days}-day paper run.`); onChange();
    }
    // 1. settle finished markets
    for (const lot of [...S.lots]) {
      if (now < lot.close) continue;
      const res = results[lot.ticker];
      if (res === "yes" || res === "no") {
        const remaining = lot.contracts - lot.soldCnt, win = lot.side === res;
        closeLot(lot, now, lot.soldCnt ? "half sold, rest settled" : "settled", res, win ? remaining : 0);
      } else if ((now - lot.close) / 1000 > VOID_AFTER) { closeLot(lot, now, "voided", null, ((lot.contracts - lot.soldCnt) * lot.entry) / 100); note(now, `${lot.ticker} never reported a result: refunded.`); }
    }
    if (!mkt) return;
    if (S.pend.length) fillPending(now, mkt);
    if (mkt.spot > 0 && (!spotH.length || now - spotH[spotH.length - 1][0] >= 10000)) { spotH.push([now, mkt.spot]); while (spotH.length && now - spotH[0][0] > 5000000) spotH.shift(); } // a few minutes of index prices, for the Cheap + momentum bet
    if (mkt.yesAsk > 0 && mkt.noAsk > 0 && (!yesH.length || now - yesH[yesH.length - 1][0] >= 5000)) { yesH.push([now, mkt.ticker, (mkt.yesAsk + 100 - mkt.noAsk) / 2]); while (yesH.length && now - yesH[0][0] > 600000) yesH.shift(); }
    const left = (mkt.close - now) / 1000;
    // 2. take profit / stop loss on this market's open positions
    if (left > 5) for (const lot of [...S.lots]) {
      if (lot.ticker !== mkt.ticker || (lot.tp === null && !(lot.sl > 0) && !lot.rsiX)) continue;
      const bid = lot.side === "yes" ? 100 - mkt.noAsk : 100 - mkt.yesAsk;
      const hitTp = lot.tp !== null && bid >= lot.tp, hitSl = !hitTp && lot.sl > 0 && bid <= lot.sl;
      const hitRsi = !hitTp && !hitSl && lot.rsiX && (() => { const r = rsiNow(now, lot.rsiP || 14, 1); return r !== null && (lot.side === "yes" ? r < lot.rsiX : r > 100 - lot.rsiX); })();
      if (!hitTp && !hitSl && !hitRsi) continue;
      const left0 = lot.contracts - lot.soldCnt, cnt = hitTp && lot.half ? Math.max(1, Math.floor(lot.contracts / 2)) : left0, n = Math.min(cnt, left0);
      const money = (n * bid) / 100 - (n * feeC(bid)) / 100;
      lot.soldCnt += n; lot.proceeds += money; S.cash += money; lot.tp = null; if (hitSl) lot.sl = 0;
      note(now, `Sold ${n} ${lot.side.toUpperCase()} at ${bid}¢ (${hitTp ? "target hit" : hitSl ? "stop loss" : "RSI turned against it"}).`);
      if (lot.soldCnt >= lot.contracts) closeLot(lot, now, hitTp ? "target hit" : hitSl ? "stop loss" : "RSI exit", null, 0);
    }
    // 2a. flip guard what-if: note the price the guard would have sold at (3 widths), without selling
    if (left <= 5 && left > 1) for (const lot of S.lots) {
      if (lot.ticker !== mkt.ticker || lot.soldCnt > 0 || !(mkt.spot > 0 && mkt.target > 0 && mkt.vol > 0)) continue;
      const bid = lot.side === "yes" ? 100 - mkt.noAsk : 100 - mkt.yesAsk; if (!(bid >= 1) || bid - feeC(bid) < lot.entry + feeC(lot.entry) + 1) continue;
      const c = ctxOf(mkt.spot, mkt.target, mkt.vol, 1); if (!c) continue; const fs = (lot.fs = lot.fs || {});
      for (const thr of [0.25, 0.5, 1]) if (!fs[thr] && (lot.side === "yes" ? c.d < thr : c.d > -thr)) fs[thr] = { bid };
    }
    // 2b. flip guard (admin): in the last 5 seconds, if the index is back near the target and the bet is up at least 1c after fees, sell it
    if (left <= 5 && left > 1) for (const lot of [...S.lots]) {
      if (lot.ticker !== mkt.ticker || !lot.flip || !(mkt.spot > 0 && mkt.target > 0 && mkt.vol > 0)) continue;
      const bid = lot.side === "yes" ? 100 - mkt.noAsk : 100 - mkt.yesAsk, left0 = lot.contracts - lot.soldCnt;
      if (left0 < 1 || bid < 1 || bid - feeC(bid) < lot.entry + feeC(lot.entry) + 1) continue;
      const c = ctxOf(mkt.spot, mkt.target, mkt.vol, 1); if (!c || !(lot.side === "yes" ? c.d < lot.flip : c.d > -lot.flip)) continue;
      const money = (left0 * bid) / 100 - (left0 * feeC(bid)) / 100; lot.soldCnt += left0; lot.proceeds += money; S.cash += money; lot.tp = null;
      note(now, `Sold ${left0} ${lot.side.toUpperCase()} at ${bid}¢ (flip guard).`); closeLot(lot, now, "flip guard", null, 0);
    }
    // 3. entries
    if (!S.enabled) return;
    if (!inHours(S.cfg.hrFrom, S.cfg.hrTo, now)) return; // outside the chosen trading hours: open bets still settle
    const paused = canTrade(now); // a reason string when new entries are paused (for example a high-impact news day); open bets still settle
    if (paused) { if (S.day.pausedNote !== paused) { S.day.pausedNote = paused; note(now, "No new entries: " + paused + "."); } return; }
    if (S.mode === "preset") return presetEntries(now, mkt, left);
    let plan = S.plans[mkt.ticker];
    if (!plan) {
      plan = S.plans[mkt.ticker] = decide(now, mkt);
      const keys = Object.keys(S.plans); if (keys.length > 60) for (const k of keys.slice(0, keys.length - 60)) delete S.plans[k];
      note(now, plan.skip ? `Skipping ${mkt.ticker}: ${plan.reason}.` : `Plan for ${mkt.ticker}: ${plan.side.toUpperCase()} ${plan.lo}-${plan.hi - 1}¢ at ${plan.minutes} min left, ${plan.parts} part(s).`);
    }
    if (plan.skip) return;
    for (let j = 0; j < plan.parts; j++) {
      const minute = plan.minutes - j; if (minute < 1) break;
      if (!plan.done[j] && left <= minute * 60 && left >= minute * 60 - WINDOW && left > 8) { plan.done[j] = true; tryPart(now, mkt, plan, j); if (plan.skip) return; }
    }
  }

  // Preset / custom strategy: at each chosen minute, every chosen kind of bet is checked once; a kind bets at most once per market.
  const kl = (k) => (k === "combo" ? "Combo: " + ((S.cfg.combo || {}).kinds || []).map((x) => KINDS[x].label).join(" + ") : KINDS[k].label);
  function presetPick(kind, mkt, m, q, sides) {
    if (kind === "combo") { // every member kind must pick a bet, all on the same side (admin only)
      const cb = S.cfg.combo; if (!cb || !cb.on || !adminOk()) return null; let side = null, tp = 0, rsi = null;
      for (const mk of cb.kinds) { const pk = presetPick(mk, mkt, m, S.cfg.kp[mk], sides); if (!pk || (side && pk.side !== side)) return null; side = pk.side; if (!tp && pk.tp) tp = pk.tp; if (!rsi && pk.rsi) rsi = pk.rsi; }
      return side ? { side, ...(tp ? { tp } : {}), ...(rsi ? { rsi } : {}) } : null;
    }
    const ya = mkt.yesAsk, na = mkt.noAsk; if (!(ya > 0 && ya < 100 && na > 0 && na < 100)) return null;
    const ok = (side) => sides === "both" || sides === side, inb = (sp) => sp >= q.lo && sp <= q.hi, spOf = (side) => (side === "yes" ? ya : na) - SLIP;
    const fav = (ya + 100 - na) / 2 >= 50 ? "yes" : "no", dog = fav === "yes" ? "no" : "yes";
    if (kind === "favorite") return ok(fav) && inb(spOf(fav)) ? { side: fav } : null;
    if (kind === "longshot") return ok(dog) && inb(spOf(dog)) ? { side: dog } : null;
    if (kind === "flip") return ok(fav) && inb(spOf(fav)) ? { side: fav, tp: q.tp } : null;
    if (kind === "wstreak") { // the last N 15-minute windows of this coin all went the same way (admin only)
      if (!adminOk()) return null; const coin = ((/^KX([A-Z]+)15M-/.exec(mkt.ticker)) || [])[1]; if (!coin) return null;
      const d = streakDir(windowDir((t) => resultOf(coin, t), Math.round(mkt.close / 1000), Math.round(q.n || 4)), q.mode), side = d === "up" ? "yes" : d === "down" ? "no" : null; return side && ok(side) && inb(spOf(side)) ? { side } : null;
    }
    if (EXTRA_KINDS.includes(kind)) { // volume and hourly/daily-level signals: live volumes and levels come from Coinbase, refreshed in the background
      const coin = ((/^KX([A-Z]+)15M-/.exec(mkt.ticker)) || [])[1], ex = coin && liveArrays(coin, Math.round(mkt.close / 60000) * 60); if (!ex) return null;
      const len = kind === "volspike" || kind === "vwap" || kind === "flow" ? Math.round(q.n) + 1 : 2, c = [], v = [];
      for (let i = len - 1; i >= 0; i--) { const px = closeAt(mkt.close - (m + i) * 60000); if (!px) return null; c.push(px); v.push(ex.v[m + i] || 0); }
      const d = kind.endsWith("lvl") ? lvlDir(kind, c, ex.lv, q) : volDir(kind, c, v, q), side = d === "up" ? "yes" : d === "down" ? "no" : null; return side && ok(side) && inb(spOf(side)) ? { side } : null;
    }
    if (DAY_KINDS.includes(kind)) { // day-trading signals on the minute-by-minute index price (the same rules as the tester)
      const len = dayLen(kind, q), c = [];
      for (let i = len - 1; i >= 1; i--) { const v = closeAt(mkt.close - (m + i) * 60000); if (!v) return null; c.push(v); } c.push(mkt.spot);
      const d = dirOf(kind, c, q), side = d === "up" ? "yes" : d === "down" ? "no" : null; return side && ok(side) && inb(spOf(side)) ? { side } : null;
    }
    if (kind === "dip") { for (const side of ["yes", "no"]) if (ok(side) && inb(spOf(side))) return { side }; return null; }
    if (kind === "panic") {
      const w = Math.round(q.win || 1) * 60000, tt = Date.now(), pv = [...yesH].reverse().find((x) => x[1] === mkt.ticker && x[0] <= tt - w + 8000 && x[0] >= tt - w - 45000); if (!pv) return null;
      const d = (ya + 100 - na) / 2 - pv[2]; if (Math.abs(d) < q.thr) return null; const side = d < 0 ? "yes" : "no";
      return ok(side) && inb(spOf(side)) ? { side, tp: Math.round(Math.abs(d)) } : null;
    }
    if (kind === "rsi") {
      if (ya + na - 100 > q.spread || S.lots.length >= q.maxPos) return null; // spread too wide, or already holding the most positions allowed
      const r1 = rsiNow(Date.now(), q.p, 1), r0 = rsiNow(Date.now(), q.p, 1, 1), r5 = rsiNow(Date.now(), q.p5, 5); if (r1 === null || r0 === null || r5 === null) return null;
      const side = r0 <= 50 && r1 > 50 && r5 >= q.c5 ? "yes" : r0 >= 50 && r1 < 50 && r5 <= 100 - q.c5 ? "no" : null;
      return side && ok(side) && inb(spOf(side)) ? { side, rsi: { x: q.x1, p: q.p } } : null;
    }
    if (kind === "learner") { // the Learner model, trained on the saved history of this coin (admin only); same inputs as in the tester
      if (!adminOk()) return null; const coin = ((/^KX([A-Z]+)15M-/.exec(mkt.ticker)) || [])[1], Lm = coin && learnOf(coin); if (!Lm) return null;
      const th = (L) => { const want = Date.now() - L * 60000, t = [...spotH].reverse().find((x) => x[0] <= want + 8000 && x[0] >= want - 60000); return t ? t[1] : null; };
      const t1 = th(1), t3 = th(3), t5 = th(5); if (!t1 || !t3 || !t5) return null;
      const y = (ya + 100 - na) / 2, x = LN.feat(y, mkt.spot, mkt.target, mkt.vol, m, t1, t3, t5, Math.round(mkt.close / 1000)); if (!x) return null;
      const d = LN.decide(Lm.M, Lm.markets, LN.predict(Lm.M, x), y, q, SLIP, ok); return d ? { side: d.side } : null;
    }
    const c = ctxOf(mkt.spot, mkt.target, mkt.vol, m); if (!c) return null;
    if (kind === "cheap") { const L = Math.round(q.mom || 2), want = Date.now() - L * 60000, then = [...spotH].reverse().find((x) => x[0] <= want + 8000 && x[0] >= want - 60000); if (!then) return null; const mz = momZ(mkt.spot, then[1], mkt.vol, L), dog = ya >= 50 ? "no" : "yes", sp = spOf(dog); if (mz === null || Math.abs(c.d) > q.near || !ok(dog) || !inb(sp)) return null; return (dog === "yes" ? mz : -mz) >= q.mz ? { side: dog } : null; }
    if (kind === "trend") { const side = c.d >= 0 ? "yes" : "no"; return ok(side) && inb(spOf(side)) && passes({ id: "far", z: q.z }, side, c, spOf(side)) ? { side } : null; }
    if (kind === "gap") {
      let best = null;
      for (const side of ["yes", "no"]) { const g = (side === "yes" ? c.fair : 100 - c.fair) - spOf(side); if (ok(side) && inb(spOf(side)) && passes({ id: "gap", g: q.g }, side, c, spOf(side)) && (!best || g > best.g)) best = { side, g }; }
      return best;
    }
    return null;
  }
  function presetBuy(now, mkt, kind, m, pk, pct, key) {
    const C = S.cfg, ask = pk.side === "yes" ? mkt.yesAsk : mkt.noAsk, unit = (ask + feeC(ask)) / 100;
    if (noQuote(mkt)) return note(now, `${kl(kind)} at ${m} min: skipped, the market has no real quote (both sides show a flat 50¢).`);
    if (C.maxPx > 0 && ask + feeC(ask) > C.maxPx) return note(now, `${kl(kind)} at ${m} min: skipped, ${ask}¢ is over the ${C.maxPx}¢ price limit.`);
    if (adminOk() && C.minZ > 0) { const cz = ctxOf(mkt.spot, mkt.target, mkt.vol, m); if (cz && (pk.side === "yes" ? cz.d : -cz.d) < C.minZ) return note(now, `${kl(kind)} at ${m} min: skipped, the price is too close to the target (needs ${C.minZ} standard deviations of cushion).`); }
    let stake = C.sizeMode === "fixed" ? C.fixed : (pct / 100) * equity();
    const z = (S.sz || {})[key] || { streak: 0, n: 0, w: 0 };
    if (C.sizing === "martingale") stake *= Math.pow(C.mgMult || 2, Math.min(z.streak, C.mgMax || 4)); // bigger after each loss in a row
    else if (C.sizing === "kelly") { const pw = (z.w + unit * 30) / (z.n + 30), f = (pw - unit) / (1 - unit); if (f <= 0) return note(now, `${kl(kind)} at ${m} min: Kelly sizing sees no edge yet, so no bet.`); stake = equity() * Math.min(1, f * (C.kFrac || 0.25)); }
    stake = Math.min(stake, C.maxBet, S.cash);
    const contracts = C.qty > 0 ? Math.min(C.qty, Math.floor(Math.min(S.cash, C.maxBet) / unit)) : Math.floor(stake / unit);
    if (contracts < 1) return note(now, `${kl(kind)} at ${m} min: stake $${stake.toFixed(2)} is less than one contract.`);
    const fee = (contracts * feeC(ask)) / 100, cost = (contracts * ask) / 100 + fee;
    if (cost > S.cash + 1e-9) return note(now, `${kl(kind)} at ${m} min: not enough cash.`);
    S.pend.push({ due: now + PAPER_DELAY, ticker: mkt.ticker, close: mkt.close, side: pk.side, kind, key, m, pk, contracts, seen: ask, label: kl(kind) + (key === "trend2" ? " 2nd bet" : "") }); // filled a moment later at the price then on offer (see fillPending)
    try { onEntry({ ticker: mkt.ticker, close: mkt.close, side: pk.side, ask, tier: key, kind, minute: m }); } catch {}
  }
  function fillPending(now, mkt) { // like a real order: look at the price again after the delay, skip if it ran past the allowance, otherwise pay the price on offer now
    for (const p of [...S.pend]) {
      if (now < p.due) continue; if (p.ticker !== mkt.ticker && now < p.close) continue;
      S.pend.splice(S.pend.indexOf(p), 1);
      const C = S.cfg, side = p.side, ask = side === "yes" ? mkt.yesAsk : mkt.noAsk;
      if (p.ticker !== mkt.ticker || !(ask > 0 && ask < 100) || noQuote(mkt) || now >= p.close - 5000) { note(now, `${p.label} at ${p.m} min: no fill, the market had no offer.`); continue; }
      if (ask > p.seen + PAPER_SLIP) { note(now, `${p.label} at ${p.m} min: skipped, price ran from ${p.seen}¢ to ${ask}¢ (over the ${PAPER_SLIP}¢ allowance), as a real order would be.`); continue; }
      const contracts = p.contracts, fee = (contracts * feeC(ask)) / 100, cost = (contracts * ask) / 100 + fee;
      if (cost > S.cash + 1e-9) { note(now, `${p.label} at ${p.m} min: not enough cash.`); continue; }
      const pk = p.pk, kind = p.kind, key = p.key, m = p.m;
      const tpx = C.tpPct > 0 ? Math.max(0, Math.min(99 - ask, Math.round((100 - ask) * C.tpPct / 100))) : C.tp === null ? pk.tp || 0 : C.tp, tp = C.tpAbs > ask + 1 ? C.tpAbs : tpx && ask + tpx <= 99 ? ask + tpx : null, slc = C.slUsd > 0 ? Math.max(1, Math.round(C.slUsd * 100 / contracts)) : 0, slp = C.slPct > 0 ? Math.max(1, Math.round(ask * C.slPct / 100)) : 0, slx = slp > 0 ? slp : C.sl > 0 && slc > 0 ? Math.min(C.sl, slc) : C.sl > 0 ? C.sl : slc, sl = slx > 0 && ask - slx >= 1 ? ask - slx : 0;
      S.cash -= cost;
      S.lots.push({ id: ++S.seq, ticker: p.ticker, close: p.close, side, kind, tier: key, minute: m, part: 1, contracts, entry: ask, fee, tp, sl, flip: adminOk() ? (C.flip || 0) : 0, rsiX: pk.rsi ? pk.rsi.x : 0, rsiP: pk.rsi ? pk.rsi.p : 0, half: false, soldCnt: 0, proceeds: 0, expected: null, openedAt: now });
      note(now, `Bought ${contracts} ${side.toUpperCase()} at ${ask}¢${ask !== p.seen ? ` (saw ${p.seen}¢)` : ""} (${p.label}, ${m} min left).`);
    }
  }
  function presetEntries(now, mkt, left) {
    const C = S.cfg;
    let plan = S.plans[mkt.ticker];
    if (!plan) {
      plan = S.plans[mkt.ticker] = { preset: true, skip: false, placed: {}, tried: {} };
      const keys = Object.keys(S.plans); if (keys.length > 60) for (const k of keys.slice(0, keys.length - 60)) delete S.plans[k];
    }
    if (S.day.halted) return;
    const tiers = [];
    if (C.combo && C.combo.on && C.combo.kinds.length >= 2) tiers.push({ kind: "combo", key: "combo", q: {}, pct: C.pct }); // a combo is one bet kind
    else for (const kind of C.kinds) {
      tiers.push({ kind, key: kind, q: C.kp[kind], pct: C.pct });
      if (kind === "trend" && C.stack && C.stack.on) tiers.push({ kind, key: "trend2", q: { ...C.kp.trend, z: C.stack.z }, pct: C.stack.pct });
    }
    for (const m of C.minutes) {
      if (!(left <= m * 60 && left >= m * 60 - WINDOW && left > 8)) continue;
      for (const t of tiers) {
        const key = t.key + "|" + m;
        if (plan.tried[key] || plan.placed[t.key] || S.lots.some((l) => l.ticker === mkt.ticker && (l.tier || l.kind) === t.key)) continue;
        plan.tried[key] = true;
        const pk = presetPick(t.kind, mkt, m, t.q, C.sides);
        const nm = kl(t.kind) + (t.key === "trend2" ? " 2nd bet" : "");
        if (!pk) { note(now, `${nm} at ${m} min: no bet (conditions not met).`); continue; }
        plan.placed[t.key] = true; presetBuy(now, mkt, t.kind, m, pk, t.pct, t.key);
      }
    }
  }

  function summary(now, currentTicker) {
    const t = S.trades, n = t.length, wins = t.filter((x) => x.pnl > 0).length, cost = t.reduce((a, x) => a + x.cost, 0), pnl = t.reduce((a, x) => a + x.pnl, 0);
    const ex = t.filter((x) => x.expected != null), exCost = ex.reduce((a, x) => a + x.cost, 0), expected = exCost ? ex.reduce((a, x) => a + x.expected * x.cost, 0) / exCost : null;
    const plan = currentTicker ? S.plans[currentTicker] || null : null;
    return {
      enabled: S.enabled, runDays: S.runDays, run: S.run ? { days: S.run.days, start: S.run.start, until: S.run.until, done: !!S.run.done, end: S.run.end || null, n: S.run.n, winRate: S.run.n ? S.run.wins / S.run.n : null, pnl: equity() - S.run.equity0 } : null, mode: S.mode, preset: S.preset, cfg: S.cfg, presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, { label: v.label, desc: v.desc, paid: !!v.paid, asset: v.asset || null, test: v.test }])), defaults: DEF, startBalance: S.startBalance, cash: S.cash, equity: equity(), pnl: equity() - S.startBalance, realized: S.realized,
      stats: { n, wins, winRate: n ? wins / n : null, avgReturn: cost ? pnl / cost : null, expectedReturn: expected },
      lots: S.lots.map((l) => ({ ticker: l.ticker, side: l.side, contracts: l.contracts, entry: l.entry, tp: l.tp, part: l.part, close: l.close })),
      trades: t.slice(0, 12), log: S.log.slice(0, 8), plan: plan && plan.preset ? { preset: true, skip: false, bought: Object.keys(plan.placed).length } : plan ? { skip: !!plan.skip, reason: plan.reason || null, minutes: plan.minutes, side: plan.side, lo: plan.lo, hi: plan.hi, parts: plan.parts, tier: plan.tier } : null,
      day: S.day, dailyLossPct: S.dailyLossPct, now
    };
  }

  return {
    state: S, step, summary, equity,
    setStrategy({ mode, preset, cfg }) {
      if (mode === "auto" || mode === "preset") S.mode = mode;
      if (preset && PRESETS[preset]) { S.preset = preset; S.cfg = cleanCfg({}, PRESETS[preset].cfg); S.mode = "preset"; }
      else if (cfg && typeof cfg === "object") { S.cfg = cleanCfg(cfg, S.cfg); S.preset = null; }
      S.plans = {}; onChange();
    },
    setDuration(days) {
      const d = Math.round(Number(days)); S.runDays = Number.isFinite(d) && d >= 1 ? Math.min(30, d) : null;
      if (S.enabled) startRun(Date.now()); else if (S.run && S.run.done) S.run = null;
      onChange();
    },
    setEnabled(v) { const was = S.enabled; S.enabled = !!v; if (S.enabled && !was) startRun(Date.now()); if (!S.enabled && S.run && !S.run.done) S.run = null; onChange(); },
    setSettings({ startBalance, dailyLossPct }) {
      if (Number.isFinite(dailyLossPct) && dailyLossPct >= 1 && dailyLossPct <= 100) S.dailyLossPct = dailyLossPct;
      if (Number.isFinite(startBalance) && startBalance >= 1 && startBalance <= 1e7 && S.lots.length === 0 && S.trades.length === 0) { S.startBalance = startBalance; S.cash = startBalance; S.day.startEquity = startBalance; }
      onChange();
    },
    reset(start) { const keep = S.enabled; Object.assign(S, newState(Number.isFinite(start) && start >= 1 ? start : S.startBalance), { enabled: false, mode: S.mode, preset: S.preset, cfg: S.cfg, runDays: S.runDays, run: null }); void keep; onChange(); }
  };
}

export function loadState(id = "custom", presetKey = null) {
  const pk = presetKey && PRESETS[presetKey] ? presetKey : PRESETS[id] ? id : null, key = pk || "trend15";
  let S = newState(100, key);
  try { const j = JSON.parse(fs.readFileSync(FILE(id), "utf8")); if (j && j.v === 1) S = Object.assign(S, j); } catch {}
  if (pk) { S.mode = "preset"; S.preset = pk; S.cfg = cleanCfg({}, PRESETS[pk].cfg); } // a preset bot always runs exactly its preset
  return S;
}
const pending = {};
export function forgetState(id) { clearTimeout(pending[id]); try { fs.unlinkSync(FILE(id)); } catch {} }
export function flushState(S, id = "custom") { // write right now (used when the server is shutting down)
  clearTimeout(pending[id]); fs.mkdirSync(path.dirname(FILE(id)), { recursive: true }); fs.writeFileSync(FILE(id), JSON.stringify({ ...S, plans: {}, pend: [] }));
}
export function saveState(S, id = "custom") {
  clearTimeout(pending[id]);
  pending[id] = setTimeout(() => { try { fs.mkdirSync(path.dirname(FILE(id)), { recursive: true }); fs.writeFileSync(FILE(id), JSON.stringify({ ...S, plans: {}, pend: [] })); } catch {} }, 500);
}
