// Read-only studies on the followed bots replayed over a year (trades = [closeSec, pnl$, costCents, market, side, coin, botId]).
import { feeC } from "./strategy.js";
const r2 = (x) => Math.round(x * 100) / 100;
// Which bots and price ranges are fading: profit by third of the year, and whether "follow only bots that made money lately" would have helped.
export function decayStudy(all, bucketOf, BUCKETS) {
  if (!all.length) return null;
  const ts = all.map((x) => x[0]), t0 = Math.min(...ts), t1 = Math.max(...ts), cut = (i) => t0 + ((t1 - t0) * i) / 3, third = (t) => (t < cut(1) ? 0 : t < cut(2) ? 1 : 2), DAY = 86400;
  const sum3 = (a) => { const o = [0, 0, 0]; for (const x of a) o[third(x[0])] += x[1]; return o.map(r2); };
  const byBot = new Map(); for (const x of all) { const k = x[6] || "?"; if (!byBot.has(k)) byBot.set(k, []); byBot.get(k).push(x); }
  const bots = [...byBot].map(([id, a]) => { const t = sum3(a); return { id, trades: a.length, old: t[0], mid: t[1], newest: t[2], total: r2(t[0] + t[1] + t[2]) }; }).sort((a, b) => a.newest - b.newest);
  const fading = bots.filter((b) => b.old + b.mid > 5 && b.newest < 0), tot = sum3(all);
  const bk = BUCKETS.map(([a, b, name], i) => { const a2 = all.filter((x) => bucketOf(x[2]) === i), t = sum3(a2), n = [0, 0, 0]; for (const x of a2) n[third(x[0])]++; return { bucket: name, trades: a2.length, third1: t[0], third2: t[1], third3: t[2], perBetNewest: n[2] ? r2(t[2] / n[2]) : null }; });
  // walk-forward: each day, follow only bots whose previous L days were positive; score the last 180 days
  const days = new Map(); for (const x of all) { const d = Math.floor(x[0] / DAY); const m = days.get(d) || new Map(); m.set(x[6] || "?", (m.get(x[6] || "?") || 0) + x[1]); days.set(d, m); }
  const dl = [...days.keys()].sort((a, b) => a - b), last = dl[dl.length - 1], from = last - 180, wf = {};
  for (const L of [30, 60, 90]) {
    let follow = 0, allp = 0, kept = 0, seen = 0;
    for (const d of dl) { if (d < from) continue; const m = days.get(d); for (const [b, p] of m) { let past = 0; for (let k = d - L; k < d; k++) { const q = days.get(k); if (q && q.has(b)) past += q.get(b); } allp += p; seen++; if (past > 0) { follow += p; kept++; } } }
    wf[L] = { last180AllBots: r2(allp), last180FollowOnlyRecentWinners: r2(follow), betDaysKept: kept, betDaysAll: seen };
  }
  return { span: { days: Math.round((t1 - t0) / DAY), trades: all.length }, thirds: tot, bots: bots.length, fadingBots: fading.length, worstNewest: bots.slice(0, 8), bestNewest: bots.slice(-5), bucketsByThird: bk, walkForward: wf };
}
// What each entry-price range really nets after fees and the measured slippage (the replay itself has neither).
export function slipStudy(all, per, bucketOf, BUCKETS, realSlipByBucket, assumed = 2) {
  const out = BUCKETS.map(([a, b, name]) => ({ bucket: name, trades: 0, replay: 0, fees: 0, realSlip: 0, assumedSlip: 0 }));
  const ts = all.map((x) => x[0]), t0 = Math.min(...ts), t1 = Math.max(...ts), newCut = t0 + ((t1 - t0) * 2) / 3, nw = out.map(() => ({ trades: 0, net: 0 }));
  for (const x of all) {
    const i = bucketOf(x[2]); if (i < 0) continue; const c = Math.max(1, x[2]), n = (per * 100) / c, fee = (feeC(c) * n) / 100, sl = ((realSlipByBucket[i] ?? 1) * n) / 100, as = (assumed * n) / 100, o = out[i];
    o.trades++; o.replay += x[1]; o.fees += fee; o.realSlip += sl; o.assumedSlip += as;
    if (x[0] >= newCut) { nw[i].trades++; nw[i].net += x[1] - fee - sl; }
  }
  return out.map((o, i) => ({ bucket: o.bucket, trades: o.trades, replayProfit: r2(o.replay), fees: r2(o.fees), slipCostReal: r2(o.realSlip), slipCostAt2c: r2(o.assumedSlip), netReal: r2(o.replay - o.fees - o.realSlip), netPerBet: o.trades ? r2((o.replay - o.fees - o.realSlip) / o.trades) : null, netNewestThird: r2(nw[i].net), tradesNewestThird: nw[i].trades }));
}
