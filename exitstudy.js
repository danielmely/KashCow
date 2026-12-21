// Read-only study of exits for favorite-side bets (about 85-94c): hold vs stop-loss vs target-cross exit vs take-profit vs take-profit then re-enter.
// Works on the saved one-minute price paths (p[k] = YES price k minutes before close), so it sees minute-by-minute moves, not every second.
import { MISSING } from "./history.js";
import { feeC, SLIP } from "./strategy.js";
const sideP = (y, side) => (side === "yes" ? y : 100 - y), r2 = (x) => Math.round(x * 100) / 100;
function oneBet(s, k, side, rule) { // returns { cost, pnl } in cents per contract, or null when there is no clean entry
  const y = s.p[k]; if (y === MISSING || !(y > 0)) return null;
  const c = sideP(y, side) + SLIP; if (c >= 99) return null; const cost = c + feeC(c), won = side === "yes" ? s.won : !s.won;
  const sell = (sj) => { const ex = Math.max(0, sj - SLIP); return ex - feeC(ex) - cost; };
  let pnl = (won ? 100 : 0) - cost, sold = false, soldAt = 0;
  for (let j = k - 1; j >= 1; j--) {
    const yj = s.p[j]; if (yj === MISSING || !(yj > 0)) continue; const sj = sideP(yj, side);
    if (rule.sl && sj <= c - rule.sl) { pnl = sell(sj); sold = true; soldAt = j; break; }
    if (rule.cross && s.tg > 0 && s.b && s.b[j] > 0 && (side === "yes" ? s.b[j] < s.tg : s.b[j] > s.tg)) { pnl = sell(sj); sold = true; soldAt = j; break; }
    if (rule.tp && sj >= rule.tp) { pnl = sell(sj); sold = true; soldAt = j; break; }
  }
  if (sold && rule.tp && rule.re) { // sold near the top: buy the same side again if it dips back to the re-entry price later, then hold
    for (let j = soldAt - 1; j >= 1; j--) { const yj = s.p[j]; if (yj === MISSING || !(yj > 0)) continue; const sj = sideP(yj, side), c2 = sj + SLIP; if (c2 <= rule.re && c2 < 99) { const cost2 = c2 + feeC(c2); pnl += (won ? 100 : 0) - cost2; break; } }
  }
  return { cost, pnl };
}
const RULES = [["hold", {}], ["stop-10", { sl: 10 }], ["stop-20", { sl: 20 }], ["stop-30", { sl: 30 }], ["stop-40", { sl: 40 }], ["target-cross", { cross: 1 }], ["take-96", { tp: 96 }], ["take-97", { tp: 97 }], ["take-98", { tp: 98 }], ["take-99", { tp: 99 }], ["take-97-reenter-92", { tp: 97, re: 92 }], ["take-97-reenter-94", { tp: 97, re: 94 }], ["take-98-reenter-92", { tp: 98, re: 92 }], ["take-98-reenter-94", { tp: 98, re: 94 }]];
// sets: [{ name, samples }]; entry minutes ks; band = [lo, hi] cents for the favorite side at entry. Dollars use a $25 bet per entry.
export function exitStudy(sets, ks = [10, 5], band = [90, 94], bet = 25) {
  const out = [];
  for (const { name, samples } of sets) {
    const all = samples.filter((s) => s.p && s.p.length > 1 && Number.isFinite(s.close)).sort((a, b) => a.close - b.close), cut = all.length ? all[Math.floor(all.length * 2 / 3)].close : 0;
    for (const k of ks) {
      const ent = []; for (const s of all) { const y = s.p[k]; if (y === MISSING || !(y > 0)) continue; const side = y >= 50 ? "yes" : "no", sp = sideP(y, side); if (sp >= band[0] && sp <= band[1]) ent.push([s, side]); }
      for (const [rn, rule] of RULES) {
        let n = 0, usd = 0, wins = 0, uo = 0, un = 0, no = 0, nn = 0, worst = 0;
        for (const [s, side] of ent) { const r = oneBet(s, k, side, rule); if (!r) continue; const d = r.pnl / r.cost * bet; n++; usd += d; if (r.pnl > 0) wins++; if (d < worst) worst = d; if (s.close < cut) { uo += d; no++; } else { un += d; nn++; } }
        out.push({ set: name, minLeft: k, band: band.join("-"), rule: rn, n, winPct: n ? r2(wins / n * 100) : null, usdPerBet: n ? r2(usd / n) : 0, usdTotal: r2(usd), older: no ? r2(uo / no) : 0, newer: nn ? r2(un / nn) : 0, worstBet: r2(worst) });
      }
    }
  }
  return out;
}
