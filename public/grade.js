// Bot grade: six checks from what real combo bets taught us. A = all pass, B = one miss, C = two, D = three, F = four or more.
// Failing the return check, or the live check, caps the grade at C, however good the rest looks.
export const MARGIN = 1; // a return has to clear +1%, not just be above 0, to count (a +0.2% bot is a coin flip)
export const LIVE_GAP = 5, LIVE_MIN = 30; // with 30+ live trades, the live win rate may not trail the test by more than 5 points
export const REAL_MIN = 50; // real bets needed before a bot is judged by its own results
export const HAIRCUT = 4; // points real combo bets have done worse than the back test; pass haircut: 0 for bots where it has not been measured
const n = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
export function gradeBot(s) {
  let r365 = n(s.roi365), r90 = n(s.roi90), r60 = n(s.roi60), r30 = n(s.roi30), b365 = n(s.bets365), b90 = n(s.bets90), legs = n(s.legs), chance = n(s.avgChance), mins = n(s.minsLeft), hc = s.haircut == null ? HAIRCUT : s.haircut, real = !!s.real, ln = n(s.liveN), lw = n(s.liveWin), bw = n(s.btWin);
  // A real-money bot with under 50 bets is too new to judge by its own P/L (one loss swings it): until then Return and Recent come from its back test, with the usual haircut, and the grade is shown as provisional.
  const early = real && b365 != null && b365 < REAL_MIN && n(s.btRoi365) != null;
  if (early) { r365 = n(s.btRoi365); r90 = n(s.btRoi90); r30 = n(s.btRoi30); r60 = null; hc = HAIRCUT; }
  const c = [];
  const exp = r365 == null ? null : Math.round((r365 - hc) * 10) / 10;
  const sg = (x) => (x > 0 ? "+" : "") + x;
  c.push({ id: "return", label: "Return", ok: exp == null ? null : exp >= MARGIN, tip: exp == null ? "" : hc ? "Expected real return " + sg(exp) + "% (back test minus " + hc + " points). It needs to be at least +" + MARGIN + "%." : "Return " + sg(exp) + "% on the money bet. It needs to be at least +" + MARGIN + "%. No real-world haircut has been measured for this kind of bot yet." });
  const rec = [r30, r60, r90].filter((x) => x != null);
  c.push({ id: "recent", label: "Recent", ok: rec.length ? rec.every((x) => x > 0) && (r30 == null || r30 >= MARGIN) : null, tip: rec.length ? "Return over the recent periods (30, 60 and 90 days) must all be above 0, and the last 30 days at least +" + MARGIN + "%." : "" });
  c.push({ id: "bets", label: "Bets", ok: real ? (b365 == null ? null : b365 >= 50) : b365 == null && b90 == null ? null : (b365 == null || b365 >= 100) && (b90 == null || b90 >= 50), tip: real ? "Needs 50+ real bets before the result means much." : "Needs 100+ bets in 365 days and 50+ in 90 days, or luck can look like skill." });
  c.push({ id: "legs", label: "Legs", ok: legs == null ? null : legs <= 3, tip: "3 legs or fewer. In real bets 3 legs broke even, 4 lost about 5%, 5 lost about 8%." });
  const cOk = chance == null ? null : chance >= 80, mOk = mins == null ? null : mins >= 3;
  c.push({ id: "chance", label: "Chance & time", ok: cOk == null && mOk == null ? null : cOk !== false && mOk !== false, tip: "Combo chance 80%+ and no betting in the last 3 minutes, where real bets lost the most." });
  const lv = ln != null && lw != null && bw != null && ln >= LIVE_MIN ? lw >= bw - LIVE_GAP : null;
  c.push({ id: "live", label: "Live", ok: lv, tip: lv == null ? "Needs " + LIVE_MIN + "+ live trades to compare with the test." : "Live win rate " + Math.round(lw) + "% over " + Math.round(ln) + " trades vs " + Math.round(bw) + "% expected. It may trail by at most " + LIVE_GAP + " points." });
  const act = c.filter((x) => x.ok != null && !(early && x.id === "bets")), miss = act.filter((x) => !x.ok).length, passed = act.length - miss;
  let g = act.length < 2 ? "?" : ["A", "B", "C", "D"][miss] || "F";
  if (g !== "?" && (c[0].ok === false || lv === false) && "AB".includes(g)) g = "C";
  return { letter: g, passed, applicable: act.length, checks: c, expected: exp, early, bets: b365 };
}
export function gradeChips(gr) {
  if (gr.early) return '<div style="margin-top:8px"><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><span style="min-width:30px;text-align:center;font-weight:700;font-size:16px;padding:3px 8px;border-radius:8px;border:1.5px solid var(--mu,#888);color:var(--mu,#888)">?</span><span class="small" style="color:var(--mu,#888)">Too early to rate ('+Math.round(gr.bets)+' of '+REAL_MIN+' real bets). Back test alone would grade it '+gr.letter+'.</span></div><span class="small" style="line-height:1.7">'+gr.checks.filter((x) => x.id !== "bets").map((x) => '<span title="' + x.tip.replace(/"/g, "&quot;") + '" onclick="window.cmToast&&this.title&&cmToast(this.title)" style="cursor:pointer;margin-right:8px;color:var(--mu,#888)">' + (x.ok == null ? "·" : x.ok ? "✓" : "✗") + " " + x.label + "</span>").join("")+"</span></div>";
  const col = { A: "var(--g)", B: "var(--g)", C: "var(--y,#e0b341)", D: "var(--r)", F: "var(--r)", "?": "var(--mu,#888)" }[gr.letter];
  const mk = (x) => (x.ok == null ? "·" : x.ok ? "✓" : "✗");
  return '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px"><span style="min-width:30px;text-align:center;font-weight:700;font-size:16px;padding:3px 8px;border-radius:8px;border:1.5px solid ' + col + ";color:" + col + '">' + gr.letter + '</span><span class="small" style="line-height:1.7">' + gr.checks.map((x) => '<span title="' + x.tip.replace(/"/g, "&quot;") + '" onclick="window.cmToast&&this.title&&cmToast(this.title)" style="cursor:pointer;margin-right:8px;color:' + (x.ok == null ? "var(--mu,#888)" : x.ok ? "var(--g)" : "var(--r)") + '">' + mk(x) + " " + x.label + "</span>").join("") + "</span></div>";
}
if (typeof window !== "undefined") { window.gradeBot = gradeBot; window.gradeChips = gradeChips; }
