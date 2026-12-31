// Read-only profit studies on the followed bots' backtest trades. A "group" is one market and side: { close, r, k, agree, coin, side, vol }
// where r = profit per $1 staked (fees and slippage in), k = the minute of the window the bet was placed, agree = how many followed bots made the same bet,
// vol = how choppy the previous hour was (average high-low range of the last 4 markets, as a fraction of the strike).
const f2 = (x) => Math.round(x * 100) / 100, f3 = (x) => Math.round(x * 1000) / 1000;
const stat = (G) => { const n = G.length, w = G.filter((g) => g.r > 0).length, m = n ? G.reduce((a, g) => a + g.r, 0) / n : 0; return { trades: n, winRate: n ? f2(100 * w / n) : 0, perDollar: f3(m), profit5: f2(5 * m * n) }; };
const halves = (G) => { const S = G.slice().sort((a, b) => a.close - b.close), h = S.length >> 1; return { older: f3(h ? S.slice(0, h).reduce((a, g) => a + g.r, 0) / h : 0), newer: f3(S.length - h ? S.slice(h).reduce((a, g) => a + g.r, 0) / (S.length - h) : 0) }; };
export function consensusTable(G) { const out = []; for (const [nm, lo, hi] of [["1 bot", 1, 1], ["2 bots", 2, 2], ["3 bots", 3, 3], ["4+ bots", 4, 99]]) { const g = G.filter((x) => x.agree >= lo && x.agree <= hi); if (g.length) out.push({ agree: nm, ...stat(g), ...halves(g) }); } return out; }
// Bet `base` dollars times a multiplier by how many bots agree; compared with a flat bet that stakes the same total, so the two are fair to compare.
export function consensusRule(G, base = 5, mult = (a) => (a >= 3 ? 2 : a === 2 ? 1.5 : 1)) {
  const S = G.slice().sort((a, b) => a.close - b.close); let eq = 0, peak = 0, dd = 0, staked = 0, flat = 0, fdd = 0, fpeak = 0, feq = 0; if (!S.length) return null;
  for (const g of S) staked += base * mult(g.agree); const fb = staked / S.length;
  for (const g of S) { const b = base * mult(g.agree); eq += b * g.r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); feq += fb * g.r; fpeak = Math.max(fpeak, feq); fdd = Math.max(fdd, fpeak - feq); }
  return { trades: S.length, avgBet: f2(fb), ruleProfit: f2(eq), ruleMaxDrop: f2(dd), flatSameStakeProfit: f2(feq), flatMaxDrop: f2(fdd) };
}
export function timingTable(G, minN = 40) { const by = new Map(); for (const g of G) if (Number.isFinite(g.k)) (by.get(g.k) || by.set(g.k, []).get(g.k)).push(g); return [...by.entries()].sort((a, b) => a[0] - b[0]).filter(([, a]) => a.length >= minN).map(([k, a]) => ({ minute: k, ...stat(a), ...halves(a) })); }
export function regimeTable(G, minN = 40) { const V = G.filter((g) => Number.isFinite(g.vol)); if (V.length < 4 * minN) return []; const srt = V.map((g) => g.vol).sort((a, b) => a - b), q = [0.25, 0.5, 0.75].map((p) => srt[Math.floor(srt.length * p)]); const bucket = (v) => (v < q[0] ? 0 : v < q[1] ? 1 : v < q[2] ? 2 : 3), names = ["calmest quarter", "calm", "choppy", "choppiest quarter"]; return [0, 1, 2, 3].map((i) => { const g = V.filter((x) => bucket(x.vol) === i); return { regime: names[i], ...stat(g), ...halves(g) }; }); }
// Weather audit: settled bets (cents) of the temperature bots and the rain bot, split by city, side, hour placed, entry price and bot.
export function wxAudit(wx, rain) {
  const done = (b) => b && b.status === "settled" && b.filled > 0 && Number.isFinite(b.pnl), bets = [...((wx && wx.bets) || []).filter(done).map((b) => ({ ...b, src: "temp" })), ...((rain && rain.bets) || []).filter(done).map((b) => ({ ...b, src: "rain" }))];
  const grp = (fn) => { const m = new Map(); for (const b of bets) { const k = fn(b); if (k == null) continue; const o = m.get(k) || m.set(k, { n: 0, w: 0, pnl: 0, cost: 0 }).get(k); o.n++; if (b.pnl > 0) o.w++; o.pnl += b.pnl / 100; o.cost += b.cost / 100; } return [...m.entries()].map(([k, o]) => ({ key: k, n: o.n, winRate: f2(100 * o.w / o.n), pnl: f2(o.pnl), perDollar: o.cost ? f3(o.pnl / o.cost) : 0 })).sort((a, b) => a.pnl - b.pnl); };
  const hourET = (ms) => Number(new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false })) % 24, px = (b) => { const c = b.cost / b.filled; return c < 20 ? "<20c" : c < 40 ? "20-39c" : c < 60 ? "40-59c" : c < 80 ? "60-79c" : "80c+"; };
  const botName = (b) => (b.src === "rain" ? "rain" : "temp" + (b.bot || 1));
  return { settled: bets.length, total: f2(bets.reduce((a, b) => a + b.pnl / 100, 0)), byCity: grp((b) => (b.src === "rain" ? "rain" : ((/^KXHIGH(\w+?)-/.exec(b.ticker) || [])[1] || "?"))), bySide: grp((b) => b.src + ":" + b.side), byHourPlaced: grp((b) => hourET(b.t)), byPrice: grp(px), byBot: grp(botName) };
}
