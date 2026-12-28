// Bot tester: replays real settled Kalshi Bitcoin 15-minute markets, trading automatically by simple fixed rules,
// so a person can see how a kind of bet would have done. Nothing is tuned on the data (no look-ahead): every rule is fixed in advance.
// Prices include a 1-cent slippage and Kalshi's taker fee, exactly like the strategy engine.
import { MISSING, B_LEN } from "./history.js";
import { windowDir, streakDir, indexOf } from "./streak.js";
import * as LN from "./learner.js";
import { dayLen, PA_KINDS, feeC, SLIP, ctxOf, passes, volFromB, momZ, rsiAt, dirOf, DAY_KINDS, volDir, lvlDir, EXTRA_KINDS } from "./strategy.js";

const DAY = 86400, MAX_BET = 250; // a single bet is capped at $250: these markets are thin, so a bigger order would move the price
export const KINDS = {
  favorite: { label: "Favorite", desc: "Buy the side most likely to win (60-90¢) and hold to the end." },
  longshot: { label: "Long shot", desc: "Buy the cheap side (10-35¢) and hold. Wins rarely, pays a lot." },
  trend: { label: "Trend", desc: "Bet the side Bitcoin is already on, only when it is well clear of the target." },
  gap: { label: "Value gap", desc: "Bet only when a Bitcoin fair-value model says the price is at least 8¢ too low." },
  cheap: { label: "Cheap + momentum", desc: "Buy the cheap side (40¢ or less) only when Bitcoin is already moving toward it and is not too far from the target." },
  bb: { label: "Bollinger bands", desc: "Bets on a snap back (or a break out) when the price moves outside its recent Bollinger band." },
  macd: { label: "MACD cross", desc: "Buys YES when MACD crosses up through its signal line, NO when it crosses down." },
  breakout: { label: "Range breakout", desc: "Buys YES when the price breaks above the last 10-20 minutes' high, NO when it breaks below the low." },
  adx: { label: "Strong trend (ADX)", desc: "Trades with the trend (YES up, NO down) only when the trend is strong." },
  wstreak: { label: "15-min streak", admin: true, desc: "After several 15-minute windows in a row all ended up (or all down), bet the run continues, or bet it reverses." },
  engulf: { label: "Engulfing candle", desc: "A candle that fully swallows the one before it, in the opposite color: buys YES after a bullish one, NO after a bearish one." },
  pin: { label: "Hammer / pin bar", desc: "A candle with a long wick shows the price was pushed out and rejected: buys YES after a long lower wick, NO after a long upper wick." },
  doji: { label: "Doji (indecision)", desc: "A candle with almost no body after a move: bets on a reversal, or on the move continuing." },
  struct: { label: "Higher highs / lower lows", desc: "Buys YES when every recent candle makes a higher high and a higher low, NO for lower highs and lower lows." },
  streak: { label: "Candle streak", desc: "Several candles of the same color in a row, optionally bigger than normal: follow the streak or bet it reverses." },
  macross: { label: "Moving-average cross", desc: "The fast average crossing the slow one (or the price crossing the slow average): buys YES on a cross up, NO on a cross down." },
  retest: { label: "Breakout retest", desc: "The price broke out of its range, came back to the broken level and bounces off it: old resistance becomes support, and the mirror." },
  level: { label: "Round-number levels", desc: "Bets the price bounces off (or breaks through) round levels like $100,000." },
  volspike: { label: "Volume spike", desc: "A burst of trading volume while the price moves: follow the move, or fade it. Needs volume data (owner builds it)." },
  vwap: { label: "VWAP", desc: "Volume-weighted average price: trade with the price when it is away from VWAP, or bet it snaps back. Needs volume data." },
  flow: { label: "Volume flow", desc: "Which way the volume has been flowing over the last minutes (up-minute volume vs down-minute volume). Needs volume data." },
  hourlvl: { label: "Hourly levels", desc: "Bounce off, or break through, the previous hour's high/low and this hour's open. Needs level data (owner builds it)." },
  daylvl: { label: "Daily levels", desc: "Bounce off, or break through, yesterday's high/low/close, today's open and last week's high/low. Needs level data." },
  learner: { label: "Learner (AI)", admin: true, desc: "Not a fixed rule: a model that keeps learning from every settled market and bets only when its own win chance beats the price by the chosen edge. Starts out betting nothing until it has learned from enough markets." },
  dip: { label: "Price dip buy", desc: "Buy a chosen side (YES by default) whenever its price is in a low band, e.g. 30-50¢, and sell when it recovers (set the sell price)." },
  panic: { label: "Panic fade", desc: "When the price jumps or drops sharply in a minute, bet against the move and sell when it gives that move back." },
  rsi: { label: "RSI pullback", desc: "Buy YES when the 1-minute RSI crosses above 50 and the 5-minute RSI is 60 or more (NO is the mirror). Sells if the 1-minute RSI turns back against you." },
  flip: { label: "Quick flip", desc: "Buy a near 50/50 side and sell as soon as it gains 6¢." },
};
export const DEF = { learner: { lo: 15, hi: 92, edge: 4 }, favorite: { lo: 60, hi: 90 }, longshot: { lo: 10, hi: 35 }, flip: { lo: 40, hi: 60, tp: 6 }, cheap: { lo: 5, hi: 40, mom: 2, mz: 0.5, near: 1.5 }, dip: { lo: 30, hi: 50 }, volspike: { lo: 20, hi: 80, n: 20, mult: 3, mode: 0 }, vwap: { lo: 20, hi: 80, n: 20, dev: 0.03, mode: 0 }, flow: { lo: 20, hi: 80, n: 10, min: 0.3 }, hourlvl: { lo: 20, hi: 80, near: 0.03, mode: 0 }, daylvl: { lo: 20, hi: 80, near: 0.03, mode: 0 }, bb: { lo: 20, hi: 80, n: 20, k: 2, mode: 0 }, macd: { lo: 20, hi: 80, fast: 6, slow: 13, sig: 5 }, breakout: { lo: 20, hi: 80, n: 15 }, adx: { lo: 20, hi: 80, p: 7, min: 25 }, level: { lo: 20, hi: 80, stepPct: 0.5, near: 0.03, mode: 0 }, panic: { lo: 10, hi: 90, thr: 5, win: 1 }, rsi: { lo: 30, hi: 70, p: 14, p5: 4, c5: 60, x1: 45, spread: 3, maxPos: 3 }, wstreak: { lo: 20, hi: 80, n: 4, mode: 0 }, engulf: { lo: 20, hi: 80, step: 5, ratio: 1 }, pin: { lo: 20, hi: 80, step: 5, wick: 2 }, doji: { lo: 20, hi: 80, step: 5, body: 15, mode: 0 }, struct: { lo: 20, hi: 80, step: 3, n: 3 }, streak: { lo: 20, hi: 80, step: 3, n: 3, big: 0, mode: 0 }, macross: { lo: 20, hi: 80, fast: 5, slow: 15, mode: 0 }, retest: { lo: 20, hi: 80, n: 15, near: 0.03 }, trend: { z: 1, lo: 5, hi: 95 }, gap: { g: 8, lo: 3, hi: 97 } };
const sideP = (y, side) => (side === "yes" ? y : 100 - y);
function pick(kind, s, k, o) {
  const y = s.p[k]; if (y === MISSING) return null;
  const q = o.kp[kind], ok = (side) => o.sides === "both" || o.sides === side, inb = (sp) => sp >= q.lo && sp <= q.hi;
  const fav = y >= 50 ? "yes" : "no", dog = fav === "yes" ? "no" : "yes";
  if (kind === "favorite") return ok(fav) && inb(sideP(y, fav)) ? { side: fav } : null;
  if (kind === "longshot") return ok(dog) && inb(sideP(y, dog)) ? { side: dog } : null;
  if (kind === "flip") return ok(fav) && inb(sideP(y, fav)) ? { side: fav, tp: q.tp } : null;
  if (kind === "cheap") { // the cheap side, only while Bitcoin is moving toward it (the way a human would read "the tape is heading my way")
    const L = Math.round(q.mom), vol = s.b && volFromB(s.b, k); if (!vol || k + L >= B_LEN || !(s.b[k + L] > 0)) return null;
    const mz = momZ(s.b[k], s.b[k + L], vol, L), ctx = ctxOf(s.b[k], s.tg, vol, k); if (mz === null || !ctx || Math.abs(ctx.d) > q.near) return null;
    const dog = y >= 50 ? "no" : "yes", sp = sideP(y, dog); if (!ok(dog) || !inb(sp)) return null;
    return (dog === "yes" ? mz : -mz) >= q.mz ? { side: dog } : null;
  }
  if (EXTRA_KINDS.includes(kind)) { // volume and level signals; skipped for samples without the extra data
    if (!s.v || !s.lv) return null; const len = kind === "volspike" || kind === "vwap" || kind === "flow" ? Math.round(q.n) + 1 : 2; if (k + len > B_LEN) return null;
    const c = [], v = []; for (let i = len - 1; i >= 0; i--) { c.push(s.b[k + i]); v.push(s.v[k + i]); }
    const d = kind.endsWith("lvl") ? lvlDir(kind, c, s.lv, q) : volDir(kind, c, v, q), side = d === "up" ? "yes" : d === "down" ? "no" : null; return side && ok(side) && inb(sideP(y, side)) ? { side } : null;
  }
  if (kind === "learner") { // learns as it goes: the model has only seen markets that closed before this one
    const L = o.lrn; if (!L) return null; const x = LN.featAt(s, k); if (!x) return null;
    const d = LN.decide(L.M, L.markets, LN.predict(L.M, x), y, q, o.slip, ok); return d ? { side: d.side } : null;
  }
  if (kind === "wstreak") { // the last N 15-minute windows all went the same way: continue or reverse
    const d = streakDir(windowDir(o.rget, s.close, Math.round(q.n)), q.mode), side = d === "up" ? "yes" : d === "down" ? "no" : null; return side && ok(side) && inb(sideP(y, side)) ? { side } : null;
  }
  if (DAY_KINDS.includes(kind)) { // day-trading signals on the per-minute index prices
    const len = dayLen(kind, q);
    if (k + len > B_LEN) return null; const c = []; for (let i = len - 1; i >= 0; i--) c.push(s.b[k + i]);
    const d = dirOf(kind, c, q), side = d === "up" ? "yes" : d === "down" ? "no" : null; return side && ok(side) && inb(sideP(y, side)) ? { side } : null;
  }
  if (kind === "dip") { for (const side of ["yes", "no"]) { const sp = sideP(y, side); if (ok(side) && inb(sp)) return { side }; } return null; } // first allowed side whose price is in the band (YES first)
  if (kind === "panic") { // the price moved sharply over the last `win` minutes: bet the other way and aim to win back what it moved
    const w = Math.round(q.win), prev = s.p[k + w]; if (prev === undefined || prev === MISSING) return null;
    const d = y - prev; if (Math.abs(d) < q.thr) return null; const side = d < 0 ? "yes" : "no";
    return ok(side) && inb(sideP(y, side)) ? { side, tp: Math.round(Math.abs(d)) } : null;
  }
  if (kind === "rsi") { // RSI crossing, on closed one-minute and five-minute candles built from the stored index prices
    const r1 = rsiAt(s.b, k, q.p, 1), r0 = rsiAt(s.b, k + 1, q.p, 1), r5 = rsiAt(s.b, k, q.p5, 5); if (r1 === null || r0 === null || r5 === null) return null;
    const side = r0 <= 50 && r1 > 50 && r5 >= q.c5 ? "yes" : r0 >= 50 && r1 < 50 && r5 <= 100 - q.c5 ? "no" : null;
    return side && ok(side) && inb(sideP(y, side)) ? { side, rsi: { x: q.x1, p: q.p } } : null;
  }
  const cx = s._cx || (s._cx = []); let ctx = cx[k]; if (ctx === undefined) { const vol = s.b && volFromB(s.b, k); ctx = cx[k] = vol ? ctxOf(s.b[k], s.tg, vol, k) : null; } // computed once per market and minute
  if (!ctx) return null;
  if (kind === "trend") { const side = ctx.d >= 0 ? "yes" : "no", sp = sideP(y, side); return ok(side) && inb(sp) && passes({ id: "far", z: q.z }, side, ctx, sp) ? { side } : null; }
  if (kind === "gap") {
    let best = null;
    for (const side of ["yes", "no"]) { const sp = sideP(y, side), g = (side === "yes" ? ctx.fair : 100 - ctx.fair) - sp; if (ok(side) && inb(sp) && passes({ id: "gap", g: q.g }, side, ctx, sp) && (!best || g > best.g)) best = { side, g }; }
    return best;
  }
  return null;
}
// Combo: every member kind must pick a bet, and all of them must pick the same side. Each member keeps its own price band and settings.
function pickCombo(s, k, o) {
  let side = null, tp = 0, rsi = null;
  for (const m of o.combo.kinds) { const pk = pick(m, s, k, o); if (!pk || (side && pk.side !== side)) return null; side = pk.side; if (!tp && pk.tp) tp = pk.tp; if (!rsi && pk.rsi) rsi = pk.rsi; }
  return side ? { side, ...(tp ? { tp } : {}), ...(rsi ? { rsi } : {}) } : null;
}
// One bet: returns { cost (cents per contract incl. fee), pnl (cents per contract), win } or null. tp = sell once it has gained this many cents; sl = sell once it has lost this many.
function settle(s, k, side, tp, sl, slip, tpAbs, rsx, flip, xs, xg, xgap, tpPct, slPct) {
  const sp = sideP(s.p[k], side), c = sp + slip; if (c >= 99) return null;
  if (tpPct > 0) tp = Math.max(0, Math.min(99 - c, Math.round((100 - c) * tpPct / 100))); // sell early: this % of the way from the buy price up to 100¢
  if (slPct > 0) sl = Math.max(1, Math.round(c * slPct / 100)); // stop loss: this % of the buy price
  if (tpAbs) tp = tpAbs - c > 0 ? tpAbs - c : 0; // sell when the price reaches this many cents
  const cost = c + feeC(c), won = side === "yes" ? s.won : !s.won;
  if ((tp && c + tp > 99) ) tp = 0;
  if (tp || sl || rsx || flip || xg) for (let j = k - 1; j >= 1; j--) {
    if (s.p[j] === MISSING) continue; const sj = sideP(s.p[j], side);
    if (xg && j <= xg && s.b[j] > 0 && (side === "yes" ? s.b[j] - s.tg <= xgap : s.tg - s.b[j] <= xgap)) { const ex = Math.max(0, sj - slip); return { cost, pnl: ex - feeC(ex) - cost, win: ex - feeC(ex) > cost }; } // target exit: with xg minutes or less left, if the index is back down to the target line (within xgap dollars), sell at the bid
    if (flip && j === 1) { const ex = sj - slip, v = volFromB(s.b, 1), cx = v ? ctxOf(s.b[1], s.tg, v, 1) : null; if (cx && ex - feeC(ex) >= cost + 1 && (side === "yes" ? cx.d < flip : cx.d > -flip)) return { cost, pnl: ex - feeC(ex) - cost, win: true }; } // flip guard (admin): in the last minute, if the index is back near the target and the bet is up at least 1c after fees, sell
    if (sl && sj <= c - sl) { const ex = Math.max(0, sj - slip); return { cost, pnl: ex - feeC(ex) - cost, win: false }; }
    if (rsx) { const r = rsiAt(s.b, j, rsx.p, 1); if (r !== null && (side === "yes" ? r < rsx.x : r > 100 - rsx.x)) { const ex = Math.max(0, sj - slip); return { cost, pnl: ex - feeC(ex) - cost, win: ex - feeC(ex) > cost }; } } // the index turned back against the bet
    if (tp && sj >= c + tp) { const ex = sj - (xs === 0 ? 0 : slip); return { cost, pnl: ex - feeC(ex) - cost, win: true }; }
  }
  return { cost, pnl: (won ? 100 : 0) - cost, win: won };
}
// The usable, time-sorted samples only change when the history does, so keep them between requests.
let prepMemo = { arr: null, len: -1, all: [], lo: null };
function prep(samples) { if (prepMemo.arr !== samples || prepMemo.len !== samples.length) { const all = usable(samples).sort((a, b) => a.close - b.close); prepMemo = { arr: samples, len: samples.length, all }; } return prepMemo.all; }
export function usable(samples) {
  return samples.filter((s) => s.b && s.tg > 0 && s.b[1] > 0 && Math.abs(s.b[1] / s.tg - 1) < 0.03);
}
export const hr = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v))) ? null : Math.max(0, Math.min(24, Math.round(Number(v))));
// Trading window in US Eastern (standard-time) hours: from <= hour < to, wrapping past midnight when from > to. Either end empty = all day.
export const inHours = (from, to, ms) => { if (from === null || to === null || from === undefined || to === undefined || from === to) return true; const h = Math.floor((((ms - 5 * 3600000) % 86400000) + 86400000) % 86400000 / 3600000); return from < to ? h >= from && h < to : h >= from || h < to; };
const clamp = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
export function normalize(o = {}) {
  const kinds = (o.kinds || []).filter((k) => KINDS[k]);
  const mins = [].concat(o.minutes ?? 4).map((x) => Math.round(clamp(x, 1, 14, 4))); const minutes = [...new Set(mins)].sort((a, b) => b - a).slice(0, 10);
  const kp = {}; for (const k of Object.keys(DEF)) { kp[k] = { ...DEF[k], ...Object.fromEntries(Object.entries((o.kp || {})[k] || {}).filter(([, v]) => Number.isFinite(Number(v))).map(([a, v]) => [a, Number(v)])) }; if (kp[k].lo > kp[k].hi) [kp[k].lo, kp[k].hi] = [kp[k].hi, kp[k].lo]; if (k === "bb") { kp[k].n = Math.round(clamp(kp[k].n, 5, 28, 20)); kp[k].k = clamp(kp[k].k, 0.5, 4, 2); kp[k].mode = kp[k].mode === 1 ? 1 : 0; }
      if (PA_KINDS.includes(k) || k === "macross" || k === "retest") {
        const q = kp[k]; if ("step" in q) q.step = Math.round(clamp(q.step, 1, 5, 3)); if ("n" in q) q.n = Math.round(clamp(q.n, k === "retest" ? 8 : 2, k === "retest" ? 22 : 8, k === "retest" ? 15 : 3));
        if (k === "engulf") q.ratio = clamp(q.ratio, 0.5, 3, 1); if (k === "pin") q.wick = clamp(q.wick, 1, 6, 2); if (k === "doji") { q.body = clamp(q.body, 2, 40, 15); q.mode = q.mode === 1 ? 1 : 0; }
        if (k === "streak") { q.big = clamp(q.big, 0, 5, 0); q.mode = q.mode === 1 ? 1 : 0; } if (k === "macross") { q.fast = Math.round(clamp(q.fast, 2, 12, 5)); q.slow = Math.round(clamp(q.slow, q.fast + 1, 24, 15)); q.mode = q.mode === 1 ? 1 : 0; } if (k === "retest") q.near = clamp(q.near, 0.005, 1, 0.03);
        for (let g = 0; g < 40 && dayLen(k, q) > 29; g++) { if (q.step > 1) q.step--; else if (q.n > 2) q.n--; else if (q.slow > q.fast + 1) q.slow--; else break; }
      }
      if (k === "learner") kp[k].edge = clamp(kp[k].edge, 0, 30, 4);
      if (k === "wstreak") { kp[k].n = Math.round(clamp(kp[k].n, 2, 8, 4)); kp[k].mode = kp[k].mode === 1 ? 1 : 0; }
      if (k === "macd") { kp[k].fast = Math.round(clamp(kp[k].fast, 2, 12, 6)); kp[k].slow = Math.round(clamp(kp[k].slow, kp[k].fast + 1, 20, 13)); kp[k].sig = Math.round(clamp(kp[k].sig, 2, 9, 5)); }
      if (k === "breakout") kp[k].n = Math.round(clamp(kp[k].n, 3, 28, 15));
      if (k === "adx") { kp[k].p = Math.round(clamp(kp[k].p, 3, 13, 7)); kp[k].min = clamp(kp[k].min, 5, 60, 25); }
      if (k === "level") { kp[k].stepPct = clamp(kp[k].stepPct, 0.05, 5, 0.5); kp[k].near = clamp(kp[k].near, 0.005, 1, 0.03); kp[k].mode = kp[k].mode === 1 ? 1 : 0; }
      if (k === "panic") { kp[k].thr = clamp(kp[k].thr, 1, 50, 5); kp[k].win = Math.round(clamp(kp[k].win, 1, 5, 1)); } if (k === "rsi") { kp[k].p = Math.round(clamp(kp[k].p, 2, 30, 14)); kp[k].p5 = Math.round(clamp(kp[k].p5, 2, 30, 4)); kp[k].c5 = clamp(kp[k].c5, 50, 95, 60); kp[k].x1 = clamp(kp[k].x1, 5, 50, 45); kp[k].spread = clamp(kp[k].spread, 0, 50, 3); kp[k].maxPos = Math.round(clamp(kp[k].maxPos, 1, 50, 3)); } if (k === "cheap") { kp[k].mom = Math.round(clamp(kp[k].mom, 1, 6, 2)); kp[k].mz = clamp(kp[k].mz, 0, 5, 0.5); kp[k].near = clamp(kp[k].near, 0.2, 5, 1.5); } if (k === "trend") kp[k].z = clamp(kp[k].z, 0.1, 10, DEF[k].z); kp[k].lo = clamp(kp[k].lo, 1, 99, DEF[k].lo); kp[k].hi = clamp(kp[k].hi, 1, 99, DEF[k].hi); }
  return {
    days: Math.round(clamp(o.days, 1, 365, 30)), amount: clamp(o.amount, 1, 1e7, 100), kinds, minutes, kp,
    sides: ["yes", "no"].includes(o.sides) ? o.sides : "both",
    sizeMode: o.sizeMode === "fixed" ? "fixed" : "pct", pct: clamp(o.pct, 1, 100, 5), fixed: clamp(o.fixed, 1, 1e6, 5),
    maxBet: clamp(o.maxBet, 1, 1e6, MAX_BET), slip: o._slip === 0 ? 0 : SLIP,
    combo: (() => { const ck = [...new Set((Array.isArray((o.combo || {}).kinds) ? o.combo.kinds : []).filter((k) => KINDS[k] && k !== "combo"))].slice(0, 4); return { on: !!(o.combo && o.combo.on) && ck.length >= 2, kinds: ck }; })(), // combo: bet only when every chosen kind picks the same side
    stack: { on: !!(o.stack && o.stack.on), z: clamp((o.stack || {}).z, 0.1, 10, 1.8), pct: clamp((o.stack || {}).pct, 1, 100, 5) },
    minZ: clamp(o.minZ, 0, 10, 0), maxPx: clamp(o.maxPx, 0, 100, 0), xg: clamp(o.xg, 0, 15, 0), xgap: Number.isFinite(Number(o.xgap)) ? Math.max(0, Number(o.xgap)) : 0.01, tp: o.tp === null || o.tp === undefined || o.tp === "" ? null : clamp(o.tp, 0, 60, 0), sl: clamp(o.sl, 0, 90, 0), tpPct: clamp(o.tpPct, 0, 100, 0), slPct: clamp(o.slPct, 0, 100, 0), slUsd: clamp(o.slUsd, 0, 100, 0), dayStop: clamp(o.dayStop, 0, 100, 0), lossUsd: clamp(o.lossUsd, 0, 1e7, 0), profitUsd: clamp(o.profitUsd, 0, 1e7, 0), ddStop: clamp(o.ddStop, 0, 100, 0),
    hrFrom: hr(o.hrFrom), hrTo: hr(o.hrTo),
    qty: Math.round(clamp(o.qty, 0, 1000, 0)),
    tpAbs: o.tpAbs === null || o.tpAbs === undefined || o.tpAbs === "" || !Number(o.tpAbs) ? 0 : clamp(o.tpAbs, 50, 99, 0),
    xslip: o._xslip === 0 ? 0 : null, // study only: no slippage on the sale
    flip: o.flip ? clamp(o.flip, 0.1, 3, 0.5) : 0,
    sizing: o.sizing === "martingale" || o.sizing === "kelly" ? o.sizing : "", mgMult: clamp(o.mgMult, 1.1, 5, 2), mgMax: Math.round(clamp(o.mgMax, 1, 10, 4)), kFrac: clamp(o.kFrac, 0.05, 1, 0.25),
  };
}
export function backtest(samples, opts = {}) {
  const now = opts.now || Date.now(), o = normalize(opts), { days, amount, minutes } = o;
  const cb = o.combo.on; let kinds = o.kinds; if (cb) kinds = ["combo"]; // a combo is tested as one bet kind
  if (kinds.includes("wstreak") || (cb && o.combo.kinds.includes("wstreak"))) { const ri = indexOf(samples); o.rget = (t) => ri.get(t); }
  const all = prep(samples), from = now / 1000 - days * DAY;
  let win = all.filter((s) => s.close >= from && s.close <= now / 1000), newsSkipped = 0; const newsDays = new Set();
  if (typeof opts.skipDay === "function") { const keep = []; for (const s of win) { if (opts.skipDay(s.close)) { newsSkipped++; newsDays.add(Math.floor(s.close / DAY)); } else keep.push(s); } win = keep; } // optional: leave out high-impact news days
  const cov = { eligible: all.length, markets: win.length, oldest: all.length ? all[0].close * 1000 : null, newest: all.length ? all[all.length - 1].close * 1000 : null };
  cov.spanDays = cov.oldest ? Math.max(0, (Math.min(now, cov.newest) - Math.max(cov.oldest, from * 1000)) / (DAY * 1000)) : 0;
  const per = Object.fromEntries(kinds.map((k) => [k, { kind: k, label: k === "combo" ? "Combo: " + o.combo.kinds.map((m) => KINDS[m].label).join(" + ") : KINDS[k].label, trades: 0, wins: 0, pnl: 0, staked: 0 }]));
  const daily = []; let entrySum = 0, winPnl = 0, bal = amount, peak = amount, maxDd = 0, trades = 0, wins = 0, staked = 0, dayKey = -1, dayStart = amount, dayPeak = amount, halted = false, haltDays = 0; const curve = [[win.length ? win[0].close * 1000 : now, amount]];
  const useLn = kinds.includes("learner") || (cb && o.combo.kinds.includes("learner")); if (useLn) o.lrn = LN.walk(all); // walk-forward learner, trained on the whole saved history up to each decision
  const sz = {}, tiers = []; for (const kd of kinds) { tiers.push({ kd, oo: o, pct: o.pct }); if (kd === "trend" && o.stack.on) tiers.push({ kd, oo: { ...o, kp: { ...o.kp, trend: { ...o.kp.trend, z: o.stack.z } } }, pct: o.stack.pct }); }
  for (const s of win) {
    const dk = Math.floor(s.close / DAY); if (dk !== dayKey) { if (dayKey >= 0) daily.push([dayKey, bal - dayStart]); dayKey = dk; dayStart = bal; dayPeak = bal; halted = false; }
    if (o.lrn) LN.advance(o.lrn, s.close);
    if (halted) continue;
    if (!inHours(o.hrFrom, o.hrTo, s.close * 1000)) continue;
    for (const { kd, oo, pct } of tiers) {
      let placed = null, ctx = null;
      for (const k of minutes) {
        const pk = kd === "combo" ? pickCombo(s, k, oo) : pick(kd, s, k, oo); if (!pk) continue;
        if (o.minZ > 0) { const vz = s.b && volFromB(s.b, k), cz = vz ? ctxOf(s.b[k], s.tg, vz, k) : null; if (cz && (pk.side === "yes" ? cz.d : -cz.d) < o.minZ) continue; } // entry filter: skip bets whose side is less than minZ standard deviations from the target
        const tp = o.tp === null ? (pk.tp || 0) : o.tp, r = settle(s, k, pk.side, tp, o.sl, o.slip, o.tpAbs, pk.rsi, o.flip, o.xslip, o.xg, o.xgap, o.tpPct, o.slPct); if (!r) continue;
        if (o.maxPx > 0 && r.cost > o.maxPx) continue; // price cap: skip bets that cost more than maxPx cents per contract (fee included)
        placed = r; ctx = { k, side: pk.side, tp, rsi: pk.rsi }; break;
      }
      if (!placed) continue;
      let r = placed; const unit = r.cost / 100, st = (sz[kd] || (sz[kd] = { streak: 0, n: 0, w: 0 }));
      let stake = o.sizeMode === "fixed" ? Math.min(o.fixed, bal) : bal * pct / 100;
      if (o.sizing === "martingale") stake = Math.min(stake * Math.pow(o.mgMult, Math.min(st.streak, o.mgMax)), bal); // bigger after each loss in a row, back to normal after a win
      else if (o.sizing === "kelly") { // Kelly: stake a fraction of the balance sized by the edge. The win chance is learned only from this bet kind's earlier bets (starts at the market's own price), so nothing looks ahead.
        const pw = (st.w + unit * 30) / (st.n + 30), f = (pw - unit) / (1 - unit); // pw: estimated win chance, unit: cost of a $1 contract
        if (f <= 0) continue; stake = bal * Math.min(1, f * o.kFrac);
      }
      stake = Math.min(stake, o.maxBet); const n = o.qty > 0 ? Math.min(o.qty, Math.floor(Math.min(bal, o.maxBet) / unit)) : Math.floor(stake / unit); // qty = a fixed number of contracts
      if (n < 1) continue; // stake smaller than one contract
      if (o.slUsd > 0 && ctx) { const slc = Math.max(1, Math.round(o.slUsd * 100 / n)), r2 = settle(s, ctx.k, ctx.side, ctx.tp, o.sl > 0 ? Math.min(o.sl, slc) : slc, o.slip, o.tpAbs, ctx.rsi, o.flip, o.xslip, o.xg, o.xgap, o.tpPct, 0); if (r2) r = r2; } // dollar stop: sell once this bet has lost this many dollars in total
      const pnl = n * r.pnl / 100, used = n * unit;
      if (opts.onTrade) opts.onTrade(s.close, pnl, r.cost, ctx && ctx.k, ctx && ctx.side, r.pnl, n, !!r.win); // read-only hook for analysis
      bal += pnl; trades++; entrySum += r.cost; staked += used; if (r.win) { wins++; winPnl += pnl; }
      st.n++; if (r.win) { st.w++; st.streak = 0; } else st.streak++;
      const e = per[kd]; e.trades++; e.pnl += pnl; e.staked += used; if (r.win) e.wins++;
      if (bal > peak) peak = bal; maxDd = Math.max(maxDd, peak ? (peak - bal) / peak : 0);
      curve.push([s.close * 1000, bal]);
      if (bal > dayPeak) dayPeak = bal;
      if (o.ddStop && dayPeak - bal >= dayPeak * o.ddStop / 100) { halted = true; haltDays++; break; }
      if (o.dayStop && bal - dayStart <= -dayStart * o.dayStop / 100) { halted = true; haltDays++; break; }
      if (o.lossUsd && bal - dayStart <= -o.lossUsd) { halted = true; haltDays++; break; }
      if (o.profitUsd && bal - dayStart >= o.profitUsd) { halted = true; haltDays++; break; }
    }
  }
  if (dayKey >= 0) daily.push([dayKey, bal - dayStart]);
  const step = Math.max(1, Math.ceil(curve.length / 160)), cv = curve.filter((_, i) => i % step === 0 || i === curve.length - 1);
  return { news: opts.skipDay ? { skippedMarkets: newsSkipped, newsDays: newsDays.size } : null, days, amount, minutes: minutes[0], minutesList: minutes, pct: o.pct, opts: o, haltDays, kinds, coverage: cov, start: amount, end: bal, pnl: bal - amount, ret: (bal - amount) / amount, trades, winRate: trades ? wins / trades : null, avgBet: trades ? staked / trades : null, avgWin: wins ? winPnl / wins : null, maxDrawdown: maxDd, perKind: kinds.map((k) => ({ ...per[k], winRate: per[k].trades ? per[k].wins / per[k].trades : null })), curve: cv, daily, avgEntry: trades ? entrySum / trades : null };
}
