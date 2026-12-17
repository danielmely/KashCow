// Bot grade: five checks from what real combo bets taught us. A = all pass, B = one miss, C = two, D = three, F = four or more.
// Failing the first check (return after real-world cost) caps the grade at C, however good the rest looks.
export const HAIRCUT = 4; // points real combo bets have done worse than the back test; pass haircut: 0 for bots where it has not been measured
const n = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
export function gradeBot(s) {
  const r365 = n(s.roi365), r90 = n(s.roi90), r60 = n(s.roi60), r30 = n(s.roi30), b365 = n(s.bets365), b90 = n(s.bets90), legs = n(s.legs), chance = n(s.avgChance), mins = n(s.minsLeft), hc = s.haircut == null ? HAIRCUT : s.haircut, real = !!s.real;
  const c = [];
  const exp = r365 == null ? null : Math.round((r365 - hc) * 10) / 10;
  const sg = (x) => (x > 0 ? "+" : "") + x;
  c.push({ id: "return", label: "Return", ok: exp == null ? null : exp > 0, tip: exp == null ? "" : hc ? "Expected real return " + sg(exp) + "% (back test minus " + hc + " points). It needs to be above 0." : "Return " + sg(exp) + "% on the money bet. It needs to be above 0. No real-world haircut has been measured for this kind of bot yet." });
  const rec = [r30, r60, r90].filter((x) => x != null);
  c.push({ id: "recent", label: "Recent", ok: rec.length ? rec.every((x) => x > 0) : null, tip: rec.length ? "Return over the recent periods (30, 60 and 90 days) must all be above 0." : "" });
  c.push({ id: "bets", label: "Bets", ok: real ? (b365 == null ? null : b365 >= 50) : b365 == null && b90 == null ? null : (b365 == null || b365 >= 100) && (b90 == null || b90 >= 50), tip: real ? "Needs 50+ real bets before the result means much." : "Needs 100+ bets in 365 days and 50+ in 90 days, or luck can look like skill." });
  c.push({ id: "legs", label: "Legs", ok: legs == null ? null : legs <= 3, tip: "3 legs or fewer. In real bets 3 legs broke even, 4 lost about 5%, 5 lost about 8%." });
  const cOk = chance == null ? null : chance >= 80, mOk = mins == null ? null : mins >= 3;
  c.push({ id: "chance", label: "Chance & time", ok: cOk == null && mOk == null ? null : cOk !== false && mOk !== false, tip: "Combo chance 80%+ and no betting in the last 3 minutes, where real bets lost the most." });
  const act = c.filter((x) => x.ok != null), miss = act.filter((x) => !x.ok).length, passed = act.length - miss;
  let g = act.length < 2 ? "?" : ["A", "B", "C", "D"][miss] || "F";
  if (g !== "?" && c[0].ok === false && "AB".includes(g)) g = "C";
  return { letter: g, passed, applicable: act.length, checks: c, expected: exp };
}
export function gradeChips(gr) {
  const col = { A: "var(--g)", B: "var(--g)", C: "var(--y,#e0b341)", D: "var(--r)", F: "var(--r)", "?": "var(--mu,#888)" }[gr.letter];
  const mk = (x) => (x.ok == null ? "·" : x.ok ? "✓" : "✗");
  return '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px"><span style="min-width:30px;text-align:center;font-weight:700;font-size:16px;padding:3px 8px;border-radius:8px;border:1.5px solid ' + col + ";color:" + col + '">' + gr.letter + '</span><span class="small" style="line-height:1.7">' + gr.checks.map((x) => '<span title="' + x.tip.replace(/"/g, "&quot;") + '" onclick="window.cmToast&&this.title&&cmToast(this.title)" style="cursor:pointer;margin-right:8px;color:' + (x.ok == null ? "var(--mu,#888)" : x.ok ? "var(--g)" : "var(--r)") + '">' + mk(x) + " " + x.label + "</span>").join("") + "</span></div>";
}
if (typeof window !== "undefined") { window.gradeBot = gradeBot; window.gradeChips = gradeChips; }
