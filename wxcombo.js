// Read-only "what if" for weather combos: takes the weather bots' real settled single bets and pairs (or triples) those that settled on the same
// Eastern day, as if they had been one combo. A combo pays $1 only if every leg wins and costs the product of the legs' prices plus one fee and a
// markup we can vary (real combo quotes carry a premium). Compared with betting the same legs as singles. No orders, no quotes.
// bets: [{ ticker, filled, cost (cents, all in), pnl (cents after fee), won, settledAt (ms), status }]
export function wxComboSim(bets, feeC, markups = [0, 3, 6], dayOf = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" })) {
  const done = (bets || []).filter((b) => b.status === "settled" && b.filled > 0 && b.cost > 0 && Number.isFinite(b.pnl) && b.settledAt), byDay = new Map();
  for (const b of done) { const d = dayOf(b.settledAt); (byDay.get(d) || byDay.set(d, []).get(d)).push(b); }
  const r2 = (x) => Math.round(x * 100) / 100, out = { singles: done.length, days: byDay.size, sets: {} };
  const combos = (list, k) => { const res = []; const rec = (start, cur) => { if (cur.length === k) { res.push(cur.slice()); return; } for (let i = start; i < list.length; i++) { if (cur.some((c) => c.ticker === list[i].ticker)) continue; cur.push(list[i]); rec(i + 1, cur); cur.pop(); } }; rec(0, []); return res; };
  for (const k of [2, 3]) {
    const sets = []; for (const list of byDay.values()) if (list.length >= k) sets.push(...combos(list.slice(0, 12), k));
    if (!sets.length) { out.sets[k + " legs"] = { n: 0 }; continue; }
    const row = { n: sets.length, winRate: 0, singlesRoi: 0, combo: {} }; let sc = 0, sp = 0, w = 0;
    for (const s of sets) { sc += s.reduce((a, b) => a + b.cost, 0); sp += s.reduce((a, b) => a + b.pnl, 0); if (s.every((b) => b.won)) w++; }
    row.winRate = r2(w / sets.length * 100); row.singlesRoi = r2(sp / sc * 100);
    for (const m of markups) { let cost = 0, pay = 0; for (const s of sets) { const p = s.reduce((a, b) => a * Math.min(0.99, Math.max(0.01, b.cost / b.filled / 100)), 1) * (1 + m / 100), cc = p * 100, c = (cc + feeC(cc)) / 100; cost += c; if (s.every((b) => b.won)) pay += 1; } row.combo["markup" + m + "%"] = r2((pay - cost) / cost * 100); }
    out.sets[k + " legs"] = row;
  }
  return out;
}
