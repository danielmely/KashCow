// Forward test vs backtest, per bot: what the bot's real bets returned per dollar staked, against what its own backtest says it would have returned
// over exactly the same dates (and over the whole past year for context). Read-only.
// live: ledger rows [{ pnl, cost, t(ms) }]; bt: [{ close (seconds), r (return per $ staked) }]
export function compareBot(live, bt) {
  const r2 = (x) => (x == null ? null : Math.round(x * 1000) / 1000), L = (live || []).filter((x) => x.cost > 0 && Number.isFinite(x.pnl) && x.t);
  if (!L.length) return { liveN: 0 };
  const first = Math.min(...L.map((x) => x.t)) / 1000, rs = L.map((x) => x.pnl / x.cost), n = rs.length, mean = rs.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const liveRoi = L.reduce((a, x) => a + x.pnl, 0) / L.reduce((a, x) => a + x.cost, 0), win = L.filter((x) => x.pnl > 0).length / n;
  const w = (bt || []).filter((x) => x.close >= first), wn = w.length, wRoi = wn ? w.reduce((a, b) => a + b.r, 0) / wn : null, wWin = wn ? w.filter((x) => x.r > 0).length / wn : null;
  const yRoi = (bt || []).length ? bt.reduce((a, b) => a + b.r, 0) / bt.length : null;
  const se = n > 1 ? sd / Math.sqrt(n) : null, z = se && wRoi != null ? (mean - wRoi) / se : null;
  return { liveN: n, liveRoi: r2(liveRoi), liveWin: r2(win), liveDays: Math.max(1, Math.round((Date.now() / 1000 - first) / 86400)), btN: wn, btRoi: r2(wRoi), btWin: r2(wWin), btYearRoi: r2(yRoi), gap: wRoi == null ? null : r2(liveRoi - wRoi), z: r2(z), verdict: n < 20 ? "too few bets" : z == null ? "no backtest" : z <= -2 ? "worse than backtest" : z >= 2 ? "better than backtest" : "in line with backtest" };
}
