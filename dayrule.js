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
// Adaptive Sizing test: bet bigger or smaller by how the last N settled bets did. trades: [[closeSeconds, pnl$], ...] at a flat bet of `per`. Bets in the same 15-minute window share one size
// (they are placed together); the look-back counts only bets from earlier windows. Timing edge = what the rule made beyond simply betting its average size all the time.
export function adaptGrid(trades, per, Ns = [5, 10, 20, 30, 40, 50], Ts = [1, 2, 3, 5], ups = [1, 1.25, 1.5, 2], downs = [0.25, 0.5, 0.75, 1]) {
  const t = trades.slice().sort((a, b) => a[0] - b[0]), groups = []; for (const x of t) { const g = groups[groups.length - 1]; if (g && g[0][0] === x[0]) g.push(x); else groups.push([x]); }
  const days = byDay(t), n = days.length, cutDay = days[Math.floor(n * 2 / 3)] ? days[Math.floor(n * 2 / 3)].day : 1e9, flatTotal = sum(t.map((x) => x[1]));
  const sim = (N, T, up, dn, track) => {
    const past = [], sc = []; let staked = 0, cnt = 0; const st = track ? { up: [0, 0, 0], mid: [0, 0, 0], down: [0, 0, 0] } : null;
    for (const g of groups) { let rs = 0; for (let i = Math.max(0, past.length - N); i < past.length; i++) rs += past[i]; const m = rs >= T * per ? up : rs <= -T * per ? dn : 1, k = rs >= T * per ? "up" : rs <= -T * per ? "down" : "mid";
      for (const [c, p] of g) { sc.push([c, p * m]); staked += m; cnt++; if (st) { st[k][0]++; st[k][1] += p; if (p > 0) st[k][2]++; } } for (const [, p] of g) past.push(p); }
    const d = byDay(sc), dayP = d.map((x) => sum(x.tr.map((y) => y[1]))); let eq = 0, peak = 0, dd = 0, older = 0, newer = 0; d.forEach((x, i) => { eq += dayP[i]; if (eq > peak) peak = eq; if (peak - eq > dd) dd = peak - eq; if (x.day < cutDay) older += dayP[i]; else newer += dayP[i]; });
    const total = sum(dayP), avg = staked / Math.max(1, cnt), flatOld = sum(t.filter((x) => etDay(x[0]) < cutDay).map((x) => x[1])), flatNew = flatTotal - flatOld;
    const o = { N, T, up, down: dn, total: r2(total), avgSize: r2(avg), maxDD: r2(dd), worstDay: r2(Math.min(0, ...dayP)), older: r2(older), newer: r2(newer), timing: r2(total - avg * flatTotal), timingOld: r2(older - avg * flatOld), timingNew: r2(newer - avg * flatNew) };
    if (st) o.states = Object.fromEntries(Object.entries(st).map(([k, v]) => [k, { bets: v[0], winPct: v[0] ? r2(v[2] / v[0] * 100) : null, avgPnlPerBet: v[0] ? r2(v[1] / v[0]) : null }]));
    return o;
  };
  const rows = []; for (const N of Ns) for (const T of Ts) for (const up of ups) for (const dn of downs) rows.push(sim(N, T, up, dn, false));
  return { days: n, trades: t.length, flatTotal: r2(flatTotal), live: sim(20, 2, 1.5, 0.5, true), states5: sim(20, 5, 1.5, 0.5, true).states, rows };
}
// Per-bot sizing: size each bet by how THAT bot has done. Trades: [closeSeconds, pnl$, cost, market, side, coin, botId].
// (a) rolling: the bot's own last K bets decide its size. (b) walk-forward: rank bots on the older two thirds of the days, then size them in the newest third only (no peeking).
export function botGrid(trades, per, Ks = [10, 20, 30, 50], Ts = [1, 2, 3], ups = [1.25, 1.5, 2], downs = [0.5, 0.75, 1]) {
  const t = trades.filter((x) => x[6] !== undefined).sort((a, b) => a[0] - b[0]), days = byDay(t.map((x) => [x[0], x[1]])), n = days.length, cutDay = days[Math.floor(n * 2 / 3)] ? days[Math.floor(n * 2 / 3)].day : 1e9, flat = sum(t.map((x) => x[1]));
  const flatOld = sum(t.filter((x) => etDay(x[0]) < cutDay).map((x) => x[1])), flatNew = flat - flatOld;
  const finish = (sc, avg, extra) => { const d = byDay(sc), dp = d.map((x) => sum(x.tr.map((y) => y[1]))); let eq = 0, pk = 0, dd = 0, o = 0, nw = 0; d.forEach((x, i) => { eq += dp[i]; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; if (x.day < cutDay) o += dp[i]; else nw += dp[i]; }); const tot = sum(dp);
    return { ...extra, total: r2(tot), avgSize: r2(avg), maxDD: r2(dd), worstDay: r2(Math.min(0, ...dp)), older: r2(o), newer: r2(nw), timing: r2(tot - avg * flat), timingOld: r2(o - avg * flatOld), timingNew: r2(nw - avg * flatNew) }; };
  const byBot = new Map(); for (const x of t) { if (!byBot.has(x[6])) byBot.set(x[6], []); byBot.get(x[6]).push(x); }
  const roll = (K, T, up, dn) => { const sc = []; let staked = 0; for (const arr of byBot.values()) { for (let i = 0; i < arr.length; i++) { let rs = 0; for (let j = Math.max(0, i - K); j < i; j++) if (arr[j][0] < arr[i][0]) rs += arr[j][1]; const m = rs >= T * per ? up : rs <= -T * per ? dn : 1; sc.push([arr[i][0], arr[i][1] * m]); staked += m; } } return finish(sc, staked / Math.max(1, t.length), { K, T, up, down: dn }); };
  const rolling = []; for (const K of Ks) for (const T of Ts) for (const up of ups) for (const dn of downs) rolling.push(roll(K, T, up, dn));
  // walk-forward tiers
  const stat = []; for (const [id, arr] of byBot) { const o = arr.filter((x) => etDay(x[0]) < cutDay), nw = arr.filter((x) => etDay(x[0]) >= cutDay); let eq = 0, pk = 0, dd = 0; for (const x of o) { eq += x[1]; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; }
    stat.push({ id, oldN: o.length, oldWin: o.length ? r2(o.filter((x) => x[1] > 0).length / o.length * 100) : null, oldPnl: r2(sum(o.map((x) => x[1]))), oldDD: r2(dd), oldPerBet: o.length ? r2(sum(o.map((x) => x[1])) / o.length) : 0, newN: nw.length, newPnl: r2(sum(nw.map((x) => x[1]))), newPerBet: nw.length ? r2(sum(nw.map((x) => x[1])) / nw.length) : 0, score: dd > 0 ? sum(o.map((x) => x[1])) / dd : sum(o.map((x) => x[1])) }); }
  const ok = stat.filter((b) => b.oldN >= 30 && b.newN >= 10).sort((a, b) => b.score - a.score), third = Math.max(1, Math.floor(ok.length / 3)), tier = new Map(); ok.forEach((b, i) => tier.set(b.id, i < third ? "top" : i >= ok.length - third ? "bottom" : "mid"));
  const persist = ok.length >= 4 ? corr(ok.map((b) => b.oldPerBet), ok.map((b) => b.newPerBet)) : null, walk = [];
  for (const up of [1.25, 1.5, 2]) for (const dn of [0, 0.5, 0.75, 1]) { const sc = []; let staked = 0, cnt = 0; for (const x of t) { if (etDay(x[0]) < cutDay) continue; const tr = tier.get(x[6]), m = tr === "top" ? up : tr === "bottom" ? dn : 1; sc.push([x[0], x[1] * m]); staked += m; cnt++; } const tot = sum(sc.map((y) => y[1])), avg = staked / Math.max(1, cnt), fl = sum(t.filter((x) => etDay(x[0]) >= cutDay).map((x) => x[1])); walk.push({ up, bottom: dn, newestThird: r2(tot), flat: r2(fl), avgSize: r2(avg), timing: r2(tot - avg * fl) }); }
  return { days: n, trades: t.length, bots: byBot.size, flatTotal: r2(flat), rolling, walk, persistCorr: persist == null ? null : r2(persist), scoredBots: ok.length, tiers: ok.map((b) => ({ id: b.id, tier: tier.get(b.id), oldN: b.oldN, oldWin: b.oldWin, oldPnl: b.oldPnl, oldDD: b.oldDD, newN: b.newN, newPnl: b.newPnl })) };
}
// ---- Shared by the drawdown and price sizing studies. m = one size multiplier per bet (same order as the sorted bets).
function sizingPrep(trades) {
  const t = trades.filter((x) => Number.isFinite(x[1])).sort((a, b) => a[0] - b[0]), days = byDay(t.map((x) => [x[0], x[1]])), n = days.length, cutDay = days[Math.floor(n * 2 / 3)] ? days[Math.floor(n * 2 / 3)].day : 1e9, flat = sum(t.map((x) => x[1]));
  const flatOld = sum(t.filter((x) => etDay(x[0]) < cutDay).map((x) => x[1]));
  const score = (m, extra) => { const sc = t.map((x, i) => [x[0], x[1] * m[i]]), d = byDay(sc), dp = d.map((x) => sum(x.tr.map((y) => y[1]))), avg = mean(m); let eq = 0, pk = 0, dd = 0, o = 0, nw = 0; d.forEach((x, i) => { eq += dp[i]; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; if (x.day < cutDay) o += dp[i]; else nw += dp[i]; }); const tot = sum(dp);
    return { ...extra, total: r2(tot), avgSize: r2(avg), maxDD: r2(dd), worstDay: r2(Math.min(0, ...dp)), older: r2(o), newer: r2(nw), timing: r2(tot - avg * flat), timingOld: r2(o - avg * flatOld), timingNew: r2(nw - avg * (flat - flatOld)) }; };
  return { t, n, cutDay, flat, flatOld, score };
}
// Drawdown sizing: when the (flat-size) record is down D bets from its peak, bet m times normal until it recovers to within R of that. peakWin = how far back the peak counts (days, 0 = whole year).
// Bets in the same 15-minute window share a size and the signal only uses earlier windows.
export function ddGrid(trades, per, Ds = [3, 5, 10, 20], ms = [0, 0.25, 0.5, 0.75], Rs = [0, 0.5], wins = [0, 14, 7]) {
  const P = sizingPrep(trades), t = P.t, rows = [];
  for (const W of wins) for (const D of Ds) for (const R of Rs) for (const m of ms) {
    const mult = new Array(t.length).fill(1); let eq = 0, off = false, cutBets = 0, runMax = 0; const hist = []; // [time, equity after]
    for (let i = 0; i < t.length;) { let j = i; while (j < t.length && t[j][0] === t[i][0]) j++;
      let pk = eq; if (W > 0) { for (let k = hist.length - 1; k >= 0 && hist[k][0] >= t[i][0] - W * 86400; k--) if (hist[k][1] > pk) pk = hist[k][1]; } else pk = Math.max(runMax, eq);
      const dd = (pk - eq) / per; if (!off && dd >= D) off = true; else if (off && dd <= R * D) off = false;
      for (let k = i; k < j; k++) { mult[k] = off ? m : 1; if (off) cutBets++; } for (let k = i; k < j; k++) eq += t[k][1]; if (eq > runMax) runMax = eq; hist.push([t[i][0], eq]); i = j; }
    rows.push(P.score(mult, { peakDays: W, downBets: D, resumeAt: R, cutTo: m, pctBetsCut: r2(cutBets / Math.max(1, t.length) * 100) })); }
  return { days: P.n, trades: t.length, flatTotal: r2(P.flat), flatRow: P.score(new Array(t.length).fill(1), { rule: 'flat' }), rows };
}
// Entry-price sizing: size by the entry price range. bucketOf/BUCKETS come from the app (cents ranges). Trades: [closeSeconds, pnl$, entryCents, ...].
export function priceGrid(trades, per, bucketOf, BUCKETS) {
  const P = sizingPrep(trades.filter((x) => Number.isFinite(x[2]))), t = P.t, bk = t.map((x) => bucketOf(Math.round(x[2])));
  const stat = BUCKETS.map(([lo, hi, name], b) => { const idx = t.map((x, i) => i).filter((i) => bk[i] === b), o = idx.filter((i) => etDay(t[i][0]) < P.cutDay), nw = idx.filter((i) => etDay(t[i][0]) >= P.cutDay), pb = (a) => (a.length ? sum(a.map((i) => t[i][1])) / a.length : 0); let eq = 0, pk = 0, dd = 0; for (const i of idx) { eq += t[i][1]; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq; }
    return { range: name, b, bets: idx.length, win: idx.length ? r2(idx.filter((i) => t[i][1] > 0).length / idx.length * 100) : null, perBet: r2(pb(idx)), total: r2(sum(idx.map((i) => t[i][1]))), maxDD: r2(dd), oldN: o.length, oldPerBet: r2(pb(o)), newN: nw.length, newPerBet: r2(pb(nw)) }; });
  const ok = stat.filter((s) => s.oldN >= 40 && s.newN >= 15).sort((a, b) => b.oldPerBet - a.oldPerBet), third = Math.max(1, Math.floor(ok.length / 3)), tier = new Map(); ok.forEach((s, i) => tier.set(s.b, i < third ? "top" : i >= ok.length - third ? "bottom" : "mid"));
  const persist = ok.length >= 4 ? corr(ok.map((s) => s.oldPerBet), ok.map((s) => s.newPerBet)) : null, walk = [], nT = t.filter((x) => etDay(x[0]) >= P.cutDay).reduce((a, x) => a + x[1], 0);
  for (const up of [1.25, 1.5, 2]) for (const dn of [0, 0.5, 0.75, 1]) { const m = t.map((x, i) => (etDay(x[0]) < P.cutDay ? 1 : tier.get(bk[i]) === "top" ? up : tier.get(bk[i]) === "bottom" ? dn : 1)), nm = m.filter((_, i) => etDay(t[i][0]) >= P.cutDay), avg = mean(nm), tot = t.reduce((a, x, i) => a + (etDay(x[0]) >= P.cutDay ? x[1] * m[i] : 0), 0); walk.push({ top: up, bottom: dn, newestThird: r2(tot), flat: r2(nT), avgSize: r2(avg), timing: r2(tot - avg * nT) }); }
  const rolling = []; for (const K of [30, 50, 100]) for (const T of [1, 2]) for (const up of [1.5, 2]) for (const dn of [0.5, 1]) { const m = new Array(t.length).fill(1), pasts = BUCKETS.map(() => []); for (let i = 0; i < t.length; i++) { const b = bk[i]; if (b < 0) continue; const arr = pasts[b]; let rs = 0; for (let j = Math.max(0, arr.length - K); j < arr.length; j++) if (arr[j][0] < t[i][0]) rs += arr[j][1]; m[i] = rs >= T * per ? up : rs <= -T * per ? dn : 1; arr.push([t[i][0], t[i][1]]); } rolling.push(P.score(m, { K, T, up, down: dn })); }
  return { days: P.n, trades: t.length, flatTotal: r2(P.flat), flatRow: P.score(new Array(t.length).fill(1), { rule: 'flat' }), stat, scoredBuckets: ok.length, persistCorr: persist == null ? null : r2(persist), tiers: ok.map((s) => ({ range: s.range, tier: tier.get(s.b), oldPerBet: s.oldPerBet, newPerBet: s.newPerBet, oldN: s.oldN, newN: s.newN })), walk, rolling };
}
