// Read-only analysis: does a losing (or winning) start to the day carry on? Pure functions, no I/O.
// trades: [[closeSeconds, pnlDollars], ...]. Days are Eastern days (fixed -5h, the same as the app's summaries).
const D = 86400, OFF = 5 * 3600;
export const etDay = (t) => Math.floor((t - OFF) / D);
const sum = (a) => a.reduce((x, y) => x + y, 0), mean = (a) => (a.length ? sum(a) / a.length : 0);
const r2 = (x) => Math.round(x * 100) / 100;
export function corr(a, b) {
  const n = a.length; if (n < 3) return 0; const ma = mean(a), mb = mean(b); let sa = 0, sb = 0, sab = 0;
  for (let i = 0; i < n; i++) { sa += (a[i] - ma) ** 2; sb += (b[i] - mb) ** 2; sab += (a[i] - ma) * (b[i] - mb); }
  return sa > 0 && sb > 0 ? sab / Math.sqrt(sa * sb) : 0;
}
// Share of random re-pairings (shuffling one list) that look at least as strong as the real one: a small number means it is unlikely to be luck.
export function permP(a, b, rounds = 2000, seed = 12345) {
  const real = corr(a, b); let s = seed >>> 0; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); const c = b.slice(); let hit = 0;
  for (let r = 0; r < rounds; r++) { for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; } if (Math.abs(corr(a, c)) >= Math.abs(real) - 1e-12) hit++; }
  return { r: r2(real * 100) / 100, p: Math.round((hit / rounds) * 1000) / 1000 };
}
export function byDay(trades) {
  const m = new Map(); for (const [t, p] of trades.slice().sort((x, y) => x[0] - y[0])) { const k = etDay(t); if (!m.has(k)) m.set(k, []); m.get(k).push([t - (k * D + OFF), p]); }
  return [...m.entries()].sort((x, y) => x[0] - y[0]).map(([day, tr]) => ({ day, tr }));
}
export function analyze(trades, per = 5) {
  const days = byDay(trades), out = { days: days.length, trades: trades.length, total: r2(sum(trades.map((x) => x[1]))), per };
  // 1) the first hours of the day against the rest of it
  out.start = [3, 6, 12].map((h) => {
    const cp = [], rest = []; for (const d of days) { const a = sum(d.tr.filter((x) => x[0] < h * 3600).map((x) => x[1])), b = sum(d.tr.filter((x) => x[0] >= h * 3600).map((x) => x[1])); if (d.tr.some((x) => x[0] < h * 3600) && d.tr.some((x) => x[0] >= h * 3600)) { cp.push(a); rest.push(b); } }
    const grp = (f) => { const ix = cp.map((v, i) => i).filter((i) => f(cp[i])), r = ix.map((i) => rest[i]); return { days: r.length, avgRest: r2(mean(r)), restLossShare: r.length ? Math.round((r.filter((x) => x < 0).length / r.length) * 100) : 0 }; };
    return { hours: h, ...permP(cp, rest), afterLoss: grp((v) => v < 0), afterWin: grp((v) => v > 0) };
  });
  // 2) trade by trade: what the next bet does, given how the day has gone so far
  const bk = [["down more than 4 bets", -Infinity, -4 * per], ["down 2 to 4 bets", -4 * per, -2 * per], ["down 0 to 2 bets", -2 * per, 0], ["up 0 to 2 bets", 0, 2 * per], ["up more than 2 bets", 2 * per, Infinity]].map(([name, lo, hi]) => ({ name, lo, hi, n: 0, pnl: 0, wins: 0 }));
  for (const d of days) { let run = 0; for (const [, p] of d.tr) { const b = bk.find((x) => run >= x.lo && run < x.hi) || bk[bk.length - 1]; b.n++; b.pnl += p; if (p > 0) b.wins++; run += p; } }
  out.next = bk.map((b) => ({ when: b.name, bets: b.n, avgPerBet: b.n ? r2(b.pnl / b.n) : 0, winPct: b.n ? Math.round((b.wins / b.n) * 100) : 0 }));
  // 3) day after day
  const dp = days.map((d) => sum(d.tr.map((x) => x[1]))), a = dp.slice(0, -1), b = dp.slice(1);
  const nx = (f) => { const r = b.filter((_, i) => f(a[i], i)); return { days: r.length, avgNext: r2(mean(r)), lossShare: r.length ? Math.round((r.filter((x) => x < 0).length / r.length) * 100) : 0 }; };
  out.nextDay = { ...permP(a, b), afterLoss: nx((v) => v < 0), afterWin: nx((v) => v > 0), afterTwoLosses: (() => { const r = []; for (let i = 1; i < dp.length - 1; i++) if (dp[i] < 0 && dp[i - 1] < 0) r.push(dp[i + 1]); return { days: r.length, avgNext: r2(mean(r)), lossShare: r.length ? Math.round((r.filter((x) => x < 0).length / r.length) * 100) : 0 }; })() };
  out.dayShare = { winDays: Math.round((dp.filter((x) => x > 0).length / Math.max(1, dp.length)) * 100), worstDay: r2(Math.min(0, ...dp)), bestDay: r2(Math.max(0, ...dp)) };
  // 4) what a stop rule would have done to the whole year
  const worst = (arr) => { let cur = 0, mn = 0; for (const v of arr) { cur += v; if (cur < mn) mn = cur; } return mn; };
  const rule = (name, f) => { const dd = days.map((d) => { let run = 0, kept = 0, streak = 0; for (const [, p] of d.tr) { if (f(run, streak)) break; run += p; kept++; streak = p < 0 ? streak + 1 : 0; } return { pnl: run, stopped: kept < d.tr.length, skipped: d.tr.length - kept }; }); const tot = sum(dd.map((x) => x.pnl)); return { rule: name, total: r2(tot), vsNoRule: r2(tot - out.total), daysStopped: dd.filter((x) => x.stopped).length, betsSkipped: sum(dd.map((x) => x.skipped)), worstDay: r2(Math.min(0, ...dd.map((x) => x.pnl))) }; };
  out.rules = [...[2, 4, 6, 10].map((k) => rule(`stop for the day at -${k} bets (-$${k * per})`, (run) => run <= -k * per)), ...[3, 4, 5].map((n) => rule(`stop for the day after ${n} losing bets in a row`, (run, st) => st >= n))];
  out.worstWeek = r2(Math.min(0, ...(() => { const w = []; for (let i = 0; i + 7 <= dp.length; i += 1) w.push(sum(dp.slice(i, i + 7))); return w.length ? w : [0]; })()));
  return out;
}

// Sizing what-ifs: bet more when the day is going well, less when it is not. Fixed rules chosen in advance (nothing is fitted), then the year is split in two halves to check they hold in both.
export function sizing(trades, per = 5) {
  const days = byDay(trades), U = per;
  const sim = (name, mult) => {
    let cum = 0, peak = 0, dd = 0, staked = 0, prev = 0; const dayP = [], half = [0, 0], mid = days.length / 2;
    days.forEach((d, di) => { let run = 0; for (const [, p] of d.tr) { const m = mult(run, prev), x = p * m; run += x; cum += x; staked += m; half[di < mid ? 0 : 1] += x; if (cum > peak) peak = cum; dd = Math.max(dd, peak - cum); } dayP.push(run); prev = run; });
    let worstW = 0; for (let i = 0; i + 7 <= dayP.length; i++) worstW = Math.min(worstW, sum(dayP.slice(i, i + 7)));
    return { rule: name, total: r2(cum), worstDay: r2(Math.min(0, ...dayP)), worstWeek: r2(worstW), maxDrawdown: r2(dd), betsStaked: r2(staked), perBetAvg: r2(cum / Math.max(1, staked)), firstHalf: r2(half[0]), secondHalf: r2(half[1]) };
  };
  const rows = [
    sim("normal size always", () => 1),
    sim("1.5x when the day is up 2+ bets", (run) => (run >= 2 * U ? 1.5 : 1)),
    sim("2x when the day is up 2+ bets", (run) => (run >= 2 * U ? 2 : 1)),
    sim("half size when the day is down 2+ bets", (run) => (run <= -2 * U ? 0.5 : 1)),
    sim("1.5x up 2+, half down 2+", (run) => (run >= 2 * U ? 1.5 : run <= -2 * U ? 0.5 : 1)),
    sim("1.5x after a winning day, half after a losing day", (run, prev) => (prev > 0 ? 1.5 : prev < 0 ? 0.5 : 1)),
    sim("1.5x after a winning day, normal after a losing day", (run, prev) => (prev > 0 ? 1.5 : 1)),
    sim("both: day-to-day plus within-day (1.5x up / half down)", (run, prev) => { const a = prev > 0 ? 1.5 : prev < 0 ? 0.5 : 1, b = run >= 2 * U ? 1.5 : run <= -2 * U ? 0.5 : 1; return Math.min(2.25, a * b); }),
    sim("control: 1.25x always (just bigger, no timing)", () => 1.25),
  ];
  return rows;
}

// Threshold test: how big a lead (in bets) should the day have before betting more? Also tries a rolling "last 20 bets" momentum rule that ignores day boundaries.
export function sizing2(trades, per = 5) {
  const days = byDay(trades), U = per;
  const sim = (name, mult, roll) => {
    let cum = 0, peak = 0, dd = 0, staked = 0, prev = 0, upBets = 0, n = 0; const dayP = [], half = [0, 0], mid = days.length / 2, last = [];
    days.forEach((d, di) => { let run = 0; for (const [, p] of d.tr) { const rs = last.reduce((a, b) => a + b, 0), m = mult(run, prev, rs), x = p * m; if (m > 1) upBets++; n++; run += x; cum += x; staked += m; half[di < mid ? 0 : 1] += x; last.push(p); if (last.length > 20) last.shift(); if (cum > peak) peak = cum; dd = Math.max(dd, peak - cum); } dayP.push(run); prev = run; });
    let worstW = 0; for (let i = 0; i + 7 <= dayP.length; i++) worstW = Math.min(worstW, sum(dayP.slice(i, i + 7)));
    return { rule: name, total: r2(cum), perBetAvg: r2(cum / Math.max(1, staked)), avgSize: r2(staked / Math.max(1, n)), pctBoosted: r2(upBets / Math.max(1, n) * 100), worstDay: r2(Math.min(0, ...dayP)), worstWeek: r2(worstW), maxDrawdown: r2(dd), firstHalf: r2(half[0]), secondHalf: r2(half[1]) };
  };
  const rows = [sim("normal size always", () => 1)];
  for (const k of [2, 5, 10, 20]) {
    rows.push(sim("1.5x when the day is up " + k + "+ bets", (run) => (run >= k * U ? 1.5 : 1)));
    rows.push(sim("1.5x up " + k + "+, half down " + k + "+", (run) => (run >= k * U ? 1.5 : run <= -k * U ? 0.5 : 1)));
    rows.push(sim("yesterday up: 1.5x, down: half, plus today up/down " + k + "+ (cap 2.25)", (run, prev) => { const a = prev > 0 ? 1.5 : prev < 0 ? 0.5 : 1, b = run >= k * U ? 1.5 : run <= -k * U ? 0.5 : 1; return Math.min(2.25, a * b); }));
  }
  rows.push(sim("rolling: 1.5x when the last 20 bets are up 2+ bets, half when down 2+", (run, prev, rs) => (rs >= 2 * U ? 1.5 : rs <= -2 * U ? 0.5 : 1)));
  rows.push(sim("rolling: 1.5x when the last 20 bets are up 5+ bets, half when down 5+", (run, prev, rs) => (rs >= 5 * U ? 1.5 : rs <= -5 * U ? 0.5 : 1)));
  rows.push(sim("control: 1.25x always", () => 1.25));
  rows.push(sim("control: 1.5x always", () => 1.5));
  return rows;
}

// Price toggles: would "skip bets priced above X cents" or "skip price ranges that are losing money" have helped? Trades are [closeSeconds, pnl$, entryCostCents].
export function priceTests(trades, bucketOf, BUCKETS) {
  const T = trades.filter((x) => x.length > 2 && Number.isFinite(x[2])).sort((a, b) => a[0] - b[0]), tot = T.reduce((a, x) => a + x[1], 0), midT = T.length ? T[Math.floor(T.length / 2)][0] : 0;
  const buckets = BUCKETS.map(([lo, hi, name]) => { const g = T.filter((x) => { const c = Math.round(x[2]); return c >= lo && c <= hi; }); return { range: name, bets: g.length, win: g.length ? r2(g.filter((x) => x[1] > 0).length / g.length * 100) : null, total: r2(g.reduce((a, x) => a + x[1], 0)) }; });
  const maxPx = [90, 93, 95, 97].map((cap) => { const kept = T.filter((x) => x[2] <= cap), out = T.filter((x) => x[2] > cap), kt = kept.reduce((a, x) => a + x[1], 0), ot = out.reduce((a, x) => a + x[1], 0);
    return { rule: "skip bets over " + cap + "c", kept: kept.length, skipped: out.length, total: r2(kt), normalTotal: r2(tot), change: r2(kt - tot), skippedWouldHaveMade: r2(ot), skippedWinPct: out.length ? r2(out.filter((x) => x[1] > 0).length / out.length * 100) : null }; });
  // needEdge, same as live: a price range is skipped when your own taken trades there over the last 14 days (10+ of them) lost money. Skipped bets stop adding data.
  const taken = [], byB = BUCKETS.map(() => []), W = 14 * 86400; let skipped = 0, skippedPnl = 0;
  for (const x of T) { const b = bucketOf(Math.round(x[2])); if (b < 0) { taken.push(x); continue; } const arr = byB[b]; while (arr.length && arr[0][0] < x[0] - W) arr.shift(); const settled = arr.filter((y) => y[0] <= x[0]), pnl = settled.reduce((a, y) => a + y[1], 0);
    if (settled.length >= 10 && pnl < 0) { skipped++; skippedPnl += x[1]; continue; } arr.push(x); taken.push(x); }
  const tk = taken.reduce((a, x) => a + x[1], 0), h1 = taken.filter((x) => x[0] < midT).reduce((a, x) => a + x[1], 0), h2 = tk - h1, n1 = T.filter((x) => x[0] < midT).reduce((a, x) => a + x[1], 0);
  return { buckets, maxPx, needEdge: { rule: "skip price ranges losing over the last 14 days", kept: taken.length, skipped, total: r2(tk), normalTotal: r2(tot), change: r2(tk - tot), skippedWouldHaveMade: r2(skippedPnl), firstHalf: r2(h1), secondHalf: r2(h2), normalFirstHalf: r2(n1), normalSecondHalf: r2(tot - n1) } };
}

// Skipped combo signals: what would they have done? Entries: {why, legs:[..], p (model chance %), ask (cents or null), win, done}.
export function shadowSummary(list, feeC) {
  const done = list.filter((x) => x.done === 1), by = {}, add = (key, x) => { const a = (by[key] ||= { n: 0, w: 0, p: 0, k: 0, cost: 0, pnl: 0 }); a.n++; if (x.win) a.w++; a.p += x.p; if (x.ask > 0) { const c = (x.ask + feeC(x.ask)) / 100; a.k++; a.cost += c; a.pnl += x.win ? 1 - c : -c; } };
  for (const x of done) { add(x.why, x); add(x.why + " " + (x.legs || []).length + "L", x); }
  const out = {}; for (const [k, a] of Object.entries(by)) out[k] = { n: a.n, win: r2(a.w / a.n * 100), avgP: r2(a.p / a.n), withAsk: a.k, roiAtAsk: a.cost ? r2(a.pnl / a.cost * 100) : null, pnlPerDollar: a.k ? r2(a.pnl / a.k) : null };
  return { settled: done.length, waiting: list.filter((x) => !x.done).length, by: out };
}

// Should a live combo bot be flagged for pausing? Needs real bets AND a weak recent back test, so one bad week alone does not trip it.
// roi values are percents; bt30 = back test return over the last 30 days (needs 20+ bets); real = this bot's real money bets.
export function pauseFlag({ realBets, realRoi, bt30, bt30n }) {
  const r30 = bt30 != null && bt30n >= 20 ? bt30 : null;
  if (realBets >= 25 && realRoi != null && realRoi <= -5) return "Real bets have lost " + Math.abs(Math.round(realRoi * 10) / 10) + "% over " + realBets + " bets.";
  if (realBets >= 20 && realRoi != null && realRoi < 0 && r30 != null && r30 < 0) return "Losing in real bets (" + (Math.round(realRoi * 10) / 10) + "% over " + realBets + ") and in the last 30 days of the back test (" + (Math.round(r30 * 10) / 10) + "%).";
  return null;
}
// Daily stop grid: replay the same trades with a stop loss and/or a profit stop for each Eastern day (0 = off). A stop trips once the day's settled
// total reaches it; the rest of that day's trades are skipped. trades: [[closeSeconds, pnlDollars], ...]
export function stopGrid(trades, losses, profits) {
  const days = byDay(trades), n = days.length, cut = Math.floor(n * 2 / 3), cell = (L, P, from, to) => {
    let tot = 0, worstDay = 0, stopped = 0, eq = 0, peak = 0, dd = 0, used = 0;
    for (let i = from; i < to; i++) { let d = 0, hit = false; for (const [, p] of days[i].tr) { if (hit) break; d += p; if ((L && d <= -L) || (P && d >= P)) hit = true; } tot += d; used++; if (hit) stopped++; if (d < worstDay) worstDay = d; eq += d; if (eq > peak) peak = eq; if (peak - eq > dd) dd = peak - eq; }
    return { total: r2(tot), avgDay: used ? r2(tot / used) : 0, worstDay: r2(worstDay), maxDrawdown: r2(dd), stoppedDays: stopped, days: used };
  };
  const rows = []; for (const L of losses) for (const P of profits) rows.push({ loss: L, profit: P, all: cell(L, P, 0, n), older: cell(L, P, 0, cut), newer: cell(L, P, cut, n) });
  return { days: n, olderDays: cut, newerDays: n - cut, rows };
}
