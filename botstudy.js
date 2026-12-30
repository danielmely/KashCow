// Bot audit (read-only): each followed bot's trades { close, r } (seconds; r = profit per $1 staked, fees and slippage in) at a flat bet.
const D = 86400, sumP = (T, a, b, now, bet) => T.filter((t) => t.close >= now - a * D && t.close < now - b * D).reduce((s, t) => s + bet * t.r, 0);
export function botRow(id, coin, T, now, bet = 5) {
  const w = (a, b) => T.filter((t) => t.close >= now - a * D && t.close < now - b * D), wr = (a, b) => { const x = w(a, b); return x.length ? +(100 * x.filter((t) => t.r > 0).length / x.length).toFixed(1) : 0; }, p = (a, b) => +sumP(T, a, b, now, bet).toFixed(2);
  return { id, coin, n365: w(365, 0).length, n90: w(90, 0).length, p365: p(365, 0), p180: p(180, 0), p90: p(90, 0), p30: p(30, 0), wr365: wr(365, 0), wr90: wr(90, 0), q: [p(360, 270), p(270, 180), p(180, 90), p(90, 0)] };
}
// Walk-forward: for each of the last three 90-day windows, keep only the bots that made money in the 90 days before it, and compare with keeping every bot.
export function botWalk(byBot, now, bet = 5) {
  const out = []; for (const [lo, hi] of [[90, 0], [180, 90], [270, 180]]) { let all = 0, kept = 0, nk = 0, n = 0; for (const T of Object.values(byBot)) { const test = sumP(T, hi + 90, hi, now, bet) - 0, past = sumP(T, hi + 180, hi + 90, now, bet); if (T.length < 20) continue; n++; all += test; if (past > 0) { kept += test; nk++; } }
    out.push({ window: lo + "-" + hi + "d ago", bots: n, kept: nk, allBots: +all.toFixed(2), onlyPastWinners: +kept.toFixed(2) }); } return out; }
