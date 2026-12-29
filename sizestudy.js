// Bet-size study (read-only): replays the followed stack's real market stream with a SHARED balance and compares bet-sizing rules.
// Each trade is { enter, close, r } in seconds, where r = profit per $1 staked (fees and slippage already in it). A bet is sized from the cash
// available when it is placed (money tied up in open bets is not available), exactly like the live engine reads the Kalshi balance.
export function sizeSim(trades, start, rule, dayOf = (t) => Math.floor(t / 86400)) {
  const T = trades.slice().sort((a, b) => a.enter - b.enter), ev = [];
  for (const t of T) { ev.push({ t: t.enter, k: 1, x: t }); ev.push({ t: t.close, k: 0, x: t }); }
  ev.sort((a, b) => a.t - b.t || a.k - b.k); // settlements first when they land on the same second
  let cash = start, equity = start, peak = start, dd = 0, ddPct = 0, n = 0, wins = 0, staked = 0, skipped = 0, lowest = start; const byDay = new Map();
  for (const e of ev) {
    if (e.k === 1) {
      let s = rule.usd > 0 ? rule.usd : cash * rule.pct / 100; s = Math.min(s, cash); if (s < 0.5) { skipped++; e.x._s = 0; continue; }
      e.x._s = s; cash -= s; n++; staked += s;
    } else {
      const s = e.x._s || 0; if (!s) continue; const p = s * e.x.r; cash += s + p; equity = cash; if (p > 0) wins++;
      const d = dayOf(e.x.close); byDay.set(d, (byDay.get(d) || 0) + p);
      if (cash > peak) peak = cash; if (peak - cash > dd) { dd = peak - cash; ddPct = dd / peak; } if (cash < lowest) lowest = cash;
    }
  }
  const days = [...byDay.values()], r2 = (x) => Math.round(x * 100) / 100;
  return { trades: n, skipped, winRate: n ? r2(wins / n) : null, profit: r2(equity - start), end: r2(equity), avgBet: n ? r2(staked / n) : 0, worstDay: r2(Math.min(0, ...days)), bestDay: r2(Math.max(0, ...days)), maxDD: r2(dd), maxDDpct: r2(ddPct * 100), lowest: r2(lowest) };
}
// Resample whole days (with replacement) to see the range of outcomes, not just the one path that happened.
export function sizeBoot(trades, start, rule, runs = 300, span = 60, dayOf = (t) => Math.floor(t / 86400), seed = 7) {
  const days = new Map(); for (const t of trades) { const d = dayOf(t.enter); (days.get(d) || days.set(d, []).get(d)).push(t); }
  const keys = [...days.keys()]; if (keys.length < 10) return null; let a = seed; const rnd = () => (a = (a * 1664525 + 1013904223) % 4294967296) / 4294967296, out = [];
  for (let i = 0; i < runs; i++) { const tr = []; for (let d = 0; d < span; d++) { const src = days.get(keys[Math.floor(rnd() * keys.length)]); for (const t of src) tr.push({ enter: d * 86400 + (t.enter % 86400), close: d * 86400 + (t.close % 86400) + (t.close - t.enter > 86400 ? 0 : 0), r: t.r }); } const x = sizeSim(tr, start, rule); out.push([x.profit, x.maxDDpct]); }
  const pr = out.map((o) => o[0]).sort((p, q) => p - q), dd = out.map((o) => o[1]).sort((p, q) => p - q), q = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(arr.length * f))];
  return { runs, span, p5: q(pr, 0.05), median: q(pr, 0.5), p95: q(pr, 0.95), lossPct: Math.round((pr.filter((v) => v < 0).length / runs) * 100), ddMed: q(dd, 0.5), dd95: q(dd, 0.95) };
}
