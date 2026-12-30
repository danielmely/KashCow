// Day-of-week study (read-only): trades are { close, r, side } with close in seconds and r = profit per $1 staked (fees and slippage already in it).
// Profit is shown at a flat bet so the days compare fairly. Weekdays are US Eastern.
export const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dowET = (sec) => DOW.indexOf(new Date(sec * 1000).toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "short" }));
const dayET = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
export function dowTable(trades, bet = 5) {
  const rows = DOW.map((d) => ({ day: d, n: 0, wins: 0, profit: 0, days: new Map() }));
  for (const t of trades) { const w = dowET(t.close), R = rows[w], p = bet * t.r; R.n++; if (t.r > 0) R.wins++; R.profit += p; const k = dayET(t.close); R.days.set(k, (R.days.get(k) || 0) + p); }
  return rows.map((R) => { const v = [...R.days.values()], m = v.length ? R.profit / v.length : 0, sd = v.length > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / (v.length - 1)) : 0;
    return { day: R.day, trades: R.n, winRate: R.n ? +(100 * R.wins / R.n).toFixed(1) : 0, profit: +R.profit.toFixed(2), perDay: +m.toFixed(2), daysSeen: v.length, upDays: v.length ? +(100 * v.filter((x) => x > 0).length / v.length).toFixed(0) : 0, se: v.length > 1 ? +(sd / Math.sqrt(v.length)).toFixed(2) : 0 }; });
}
// Walk-forward: pick the worst (and best) weekday on the older part, then see what skipping it (or only trading it) does on the newer part.
export function dowWalk(trades, bet = 5, splitFrac = 0.5) {
  const T = trades.slice().sort((a, b) => a.close - b.close); if (T.length < 40) return null;
  const cut = T[Math.floor(T.length * splitFrac)].close, A = T.filter((t) => t.close < cut), B = T.filter((t) => t.close >= cut), ta = dowTable(A, bet), tb = dowTable(B, bet);
  const ranked = ta.filter((r) => r.daysSeen > 3).sort((a, b) => a.perDay - b.perDay), worst = ranked[0], best = ranked[ranked.length - 1]; if (!worst) return null;
  const sum = (rows) => +rows.reduce((a, r) => a + r.profit, 0).toFixed(2), onB = (d) => tb.find((r) => r.day === d);
  return { olderTrades: A.length, newerTrades: B.length, worstPicked: worst.day, worstOlderPerDay: worst.perDay, worstNewerPerDay: onB(worst.day).perDay, bestPicked: best.day, bestOlderPerDay: best.perDay, bestNewerPerDay: onB(best.day).perDay,
    newerAll: sum(tb), newerSkipWorst: +(sum(tb) - onB(worst.day).profit).toFixed(2), newerOnlyBest: onB(best.day).profit };
}
// Rank agreement between the two halves: +1 = same order of days, 0 = unrelated.
export function dowAgree(trades, bet = 5) {
  const T = trades.slice().sort((a, b) => a.close - b.close); if (T.length < 40) return null;
  const cut = T[Math.floor(T.length / 2)].close, a = dowTable(T.filter((t) => t.close < cut), bet).map((r) => r.perDay), b = dowTable(T.filter((t) => t.close >= cut), bet).map((r) => r.perDay);
  const rk = (v) => v.map((x) => v.filter((y) => y < x).length), ra = rk(a), rb = rk(b), n = 7, d2 = ra.reduce((s, x, i) => s + (x - rb[i]) ** 2, 0);
  return +(1 - 6 * d2 / (n * (n * n - 1))).toFixed(2);
}
