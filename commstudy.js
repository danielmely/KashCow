// Commodities live-settings study (read only): replays the commodity bots over their saved history with fees and slippage, then switches each live setting on and off in every combination.
// Trades: {coin, bot, close (sec), k (minutes left at entry), cost (cents, fee and slippage included), pc (profit per contract in cents), win}
import { feeC } from "./strategy.js";
import { BUCKETS, bucketOf, adaptiveMult, ddPauseNext, DD_BETS, shadowPnl } from "./live.js";
export const FLAGS = ["skip98", "half91", "adaptive", "ddPause", "needEdge", "maxSell"];
const r2 = (x) => Math.round(x * 100) / 100, SL = 2; // the replay's own slippage
const askOf = (t) => Math.max(1, Math.round(t.cost - SL - feeC(Math.max(1, Math.round(t.cost - SL)))));
export function mkTrade(coin, bot, close, k, cost, pc, win) { const t = { coin, bot, close, k: k || 4, cost, pc, win }; t.enter = close - (t.k || 4) * 60; t.ask = askOf(t); return t; }
// One pass through the trades in time order with the chosen settings. per: normal bet in dollars. extra: extra slippage cents on top of the replay's. cap: combined open money (dollars, 0 = none)
export function simulate(hold, sell, cfg, per, extra = 0, cap = 0) {
  const T = (cfg.maxSell ? sell : hold).slice().sort((a, b) => a.enter - b.enter), taken = [], pend = [], settled = [], shadow = [], pendS = [];
  let eq = 0, pk = 0, paused = false; const out = [];
  const bs = BUCKETS.map(() => ({ n: 0, p: 0 })); let wp = 0;
  const add = (x) => { settled.push(x); eq += x.pnl; if (eq > pk) pk = eq; if (!x.shadow) { const b = bucketOf(Math.round(x.cost - feeC(Math.round(x.cost)))); x.b = b; if (b >= 0) { bs[b].n++; bs[b].p += x.pnl; } } };
  const flush = (te) => { const a = []; for (let i = pend.length - 1; i >= 0; i--) if (pend[i].close <= te) a.push(pend.splice(i, 1)[0]); const b = []; for (let i = pendS.length - 1; i >= 0; i--) if (pendS[i].close <= te - 90) b.push(pendS.splice(i, 1)[0]); for (const x of [...a, ...b].sort((p, q) => p.close - q.close)) add(x); };
  const open = []; // [close, cost$]
  for (const t of T) {
    const te = t.enter; flush(te);
    if (cfg.needEdge) { while (wp < settled.length && settled[wp].close < te - 14 * 86400) { const x = settled[wp++]; if (!x.shadow && x.b >= 0) { bs[x.b].n--; bs[x.b].p -= x.pnl; } } const b = bucketOf(Math.round(t.ask)); if (b >= 0 && bs[b].n >= 10 && bs[b].p < 0) continue; }
    if (cfg.skip98 && Math.round(t.ask) >= 98) continue;
    if (cfg.ddPause) { const dd = (pk - eq) / per; paused = ddPauseNext(paused, dd); if (paused) { pendS.push({ close: t.close, pnl: shadowPnl(t.ask, t.win, per, feeC(Math.round(t.ask))), shadow: true, cost: t.cost }); continue; } }
    let capC = per * 100, adapt = 1; const cost = t.cost + extra;
    if (cfg.adaptive) { let l20 = 0, c = 0; for (let i = settled.length - 1; i >= 0 && c < 20; i--) { if (settled[i].shadow) continue; l20 += settled[i].pnl; c++; } adapt = adaptiveMult(l20, per).mult; capC = per * 100 * adapt; }
    if (cfg.half91) { const a = Math.round(t.ask); if (a >= 91 && a <= 93) { capC *= 0.5; adapt *= 0.5; } }
    if (adapt < 1 && capC < cost && per * 100 >= cost) capC = cost;
    let room = capC; if (cap > 0) { for (let i = open.length - 1; i >= 0; i--) if (open[i][0] <= te) open.splice(i, 1); const op = open.reduce((a, x) => a + x[1], 0); room = Math.min(room, cap * 100 - op * 100); }
    const n = Math.floor(room / cost); if (n < 1) continue;
    const pnl = (n * (t.pc - extra)) / 100; if (cap > 0) open.push([t.close, (n * cost) / 100]);
    const rec = { close: t.close, pnl, cost, n, win: t.pc - extra > 0, coin: t.coin, bot: t.bot, ask: t.ask }; taken.push(rec); pend.push(rec);
  }
  return taken;
}
const DAY = 86400;
export function metrics(tr, cut) { // cut: time splitting the older and newer half
  let pnl = 0, n = 0, w = 0, a = 0, b = 0, eq = 0, pk = 0, dd = 0, cnt = 0; const days = new Map();
  for (const x of tr.slice().sort((p, q) => p.close - q.close)) { pnl += x.pnl; n++; if (x.win) w++; if (x.close < cut) a += x.pnl; else b += x.pnl; eq += x.pnl; if (eq > pk) pk = eq; dd = Math.max(dd, pk - eq); cnt += x.n; const d = Math.floor((x.close - 5 * 3600) / DAY); days.set(d, (days.get(d) || 0) + x.pnl); }
  const ks = [...days.keys()].sort((p, q) => p - q); let w7 = 0; if (ks.length) { const lo = ks[0], hi = ks[ks.length - 1], v = []; for (let k = lo; k <= hi; k++) v.push(days.get(k) || 0); for (let i = 0; i + 7 <= v.length; i++) { const s = v.slice(i, i + 7).reduce((p, q) => p + q, 0); if (s < w7) w7 = s; } }
  return { pnl: r2(pnl), n, win: n ? Math.round((w / n) * 1000) / 10 : 0, old: r2(a), new: r2(b), dd: r2(dd), w7: r2(-w7), contracts: cnt, pdd: dd > 0 ? r2(pnl / dd) : null, days };
}
// Every on/off combination of the six settings for one set of trades, plus each setting's average effect (on minus off over the other 32 combinations) with a day-resampled 95% range.
export async function factorial(hold, sell, per, cut, extra = 0) {
  const combos = []; for (let m = 0; m < 64; m++) { const cfg = {}; FLAGS.forEach((f, i) => { cfg[f] = !!(m & (1 << i)); }); const tr = simulate(hold, sell, cfg, per, extra), me = metrics(tr, cut); combos.push({ m, cfg, ...me }); await new Promise((r) => setImmediate(r)); }
  const base = combos[0], eff = {};
  const allDays = new Set(); for (const c of combos) for (const d of c.days.keys()) allDays.add(d);
  const D = [...allDays].sort((p, q) => p - q);
  for (let i = 0; i < FLAGS.length; i++) {
    const f = FLAGS[i], pairs = combos.filter((c) => !(c.m & (1 << i))).map((c) => [c, combos[c.m | (1 << i)]]), dl = D.map(() => 0);
    let dp = 0, dold = 0, dnew = 0, ddd = 0, dw7 = 0, wins = 0; for (const [o, n] of pairs) { dp += n.pnl - o.pnl; dold += n.old - o.old; dnew += n.new - o.new; ddd += n.dd - o.dd; dw7 += n.w7 - o.w7; if (n.pnl > o.pnl) wins++; D.forEach((d, j) => { dl[j] += ((n.days.get(d) || 0) - (o.days.get(d) || 0)) / pairs.length; }); }
    const N = pairs.length, boot = []; let seed = 7 + i; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let b = 0; b < 400; b++) { let s = 0; for (let j = 0; j < D.length; j++) s += dl[Math.floor(rnd() * D.length)]; boot.push(s); } boot.sort((p, q) => p - q);
    eff[f] = { dPnl: r2(dp / N), dOld: r2(dold / N), dNew: r2(dnew / N), dDD: r2(ddd / N), dW7: r2(dw7 / N), better: wins + "/" + N, lo95: r2(boot[10]), hi95: r2(boot[389]) };
  }
  const top = combos.slice().filter((c) => c.old > 0 && c.new > 0).sort((p, q) => q.pnl - p.pnl).slice(0, 5).map((c) => ({ on: FLAGS.filter((f) => c.cfg[f]), pnl: c.pnl, old: c.old, new: c.new, dd: c.dd, n: c.n, win: c.win }));
  const byPdd = combos.slice().filter((c) => c.pdd != null).sort((p, q) => q.pdd - p.pdd).slice(0, 3).map((c) => ({ on: FLAGS.filter((f) => c.cfg[f]), pnl: c.pnl, dd: c.dd, pdd: c.pdd }));
  return { base: { pnl: base.pnl, old: base.old, new: base.new, dd: base.dd, n: base.n, win: base.win }, allOn: (({ pnl, old, new: nw, dd, n }) => ({ pnl, old, new: nw, dd, n }))(combos[63]), eff, top, byPdd };
}
// Slippage: what the baseline would make if every fill cost this many extra cents. Also the profit per contract by entry price.
export function slipTable(hold, per, cut) {
  const rows = [0, 1, 2, 3, 4, 6, 8].map((e) => { const m = metrics(simulate(hold, hold, {}, per, e), cut); return { extra: e, pnl: m.pnl, old: m.old, new: m.new, n: m.n }; });
  const bk = BUCKETS.map(([a, b, name]) => ({ bucket: name, n: 0, pc: 0, win: 0 })); for (const t of hold) { const i = bucketOf(Math.round(t.ask)); if (i < 0) continue; bk[i].n++; bk[i].pc += t.pc; if (t.win) bk[i].win++; }
  const tot = hold.reduce((a, t) => a + t.pc, 0);
  return { rows, breakEvenExtraCents: hold.length ? r2(tot / hold.length) : null, byPrice: bk.map((x) => ({ bucket: x.bucket, n: x.n, avgCents: x.n ? r2(x.pc / x.n) : null, win: x.n ? Math.round((x.win / x.n) * 1000) / 10 : null })) };
}
// Bet size limits: the normal bet and the cap on money open at once.
export function sizeTable(hold, cut) {
  const rows = []; for (const [per, cap] of [[2, 0], [3, 6], [5, 5], [5, 10], [5, 15], [5, 0], [10, 10], [10, 20], [10, 0]]) { const m = metrics(simulate(hold, hold, {}, per, 0, cap), cut); rows.push({ per, cap, pnl: m.pnl, dd: m.dd, w7: m.w7, n: m.n, pdd: m.pdd }); }
  return rows;
}
