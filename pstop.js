// Daily profit-stop study (read-only): replays the account's real trade stream and asks "what if betting had stopped for the day once the day's
// realized profit reached $X?". A bet is skipped when, at the moment it would be placed, the day's already-settled profit was at or above X
// (bets still open when the stop is reached still settle, exactly as they would live). Same rule for a daily loss stop.
export function profitStopSim(trades, X, loss = 0, dayOf = (t) => Math.floor(t / 86400)) {
  // trades: [{ enter, close, pnl }] in seconds; sorted by enter
  const T = trades.slice().sort((a, b) => a.enter - b.enter), byDay = new Map();
  for (const t of T) { const d = dayOf(t.enter); (byDay.get(d) || byDay.set(d, []).get(d)).push(t); }
  let pnl = 0, n = 0, wins = 0, stopDays = 0, days = 0, worst = 0, cum = 0, peak = 0, dd = 0;
  for (const list of byDay.values()) {
    days++; const kept = []; let hit = false;
    for (const t of list) {
      let realized = 0; for (const k of kept) if (k.close <= t.enter) realized += k.pnl; // only what has settled by the time this bet would be placed
      if ((X > 0 && realized >= X) || (loss > 0 && realized <= -loss)) { hit = true; continue; }
      kept.push(t);
    }
    if (hit) stopDays++; let dp = 0; for (const k of kept) { dp += k.pnl; n++; if (k.pnl > 0) wins++; }
    pnl += dp; if (dp < worst) worst = dp; cum += dp; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum);
  }
  const r2 = (x) => Math.round(x * 100) / 100;
  return { stop: X, trades: n, winRate: n ? r2(wins / n) : null, pnl: r2(pnl), days, stopDays, worstDay: r2(worst), maxDrawdown: r2(dd) };
}

// Each day's realized profit from a trade list (by the day each bet settled): the biggest day, and how many days reached each level.
export function dayStats(trades, levels = [10, 20, 30, 50, 70], dayOf = (t) => Math.floor(t / 86400)) {
  const by = new Map(); for (const t of trades) { const d = dayOf(t.close); by.set(d, (by.get(d) || 0) + t.pnl); }
  const v = [...by.values()], r2 = (x) => Math.round(x * 100) / 100;
  return { days: v.length, best: r2(v.length ? Math.max(...v) : 0), worst: r2(v.length ? Math.min(...v) : 0), avg: r2(v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0), reached: Object.fromEntries(levels.map((L) => [L, v.filter((x) => x >= L).length])) };
}
