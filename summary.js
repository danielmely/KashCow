// Daily Summary PDF: every bot trade today plus day / week / month P&L review.
import PDFDocument from "pdfkit";
const $ = (n) => (n < 0 ? "-$" : "+$") + Math.abs(n).toFixed(2);
const pc = (x) => (x == null ? "-" : Math.round(x * 100) + "%");
// Weather and rain bets (cents) shaped like the other bots' finished trades, for the summary. Weather bets are all real money.
export function weatherSets(wx, rain) {
  const sets = [], mk = (b, name) => ({ t: Number(b.settledAt) || 0, ticker: b.ticker, side: b.side, contracts: b.filled, entry: b.filled ? Math.round(b.cost / b.filled) : null, cost: (b.cost || 0) / 100, pnl: (b.pnl || 0) / 100, ret: b.cost ? b.pnl / b.cost : 0, result: b.won ? "won" : "lost", id: "wx:" + name, label: name + " (live)", coin: "WEATHER" }), done = (b) => b.status === "settled" && b.filled > 0 && Number.isFinite(b.pnl);
  if (wx) for (const B of wx.bots || []) { const name = "Weather: " + (B.name || "bot " + B.id); sets.push({ id: "wx:" + B.id, label: name, t: (wx.bets || []).filter((b) => (b.bot || 1) === B.id && done(b)).map((b) => mk(b, name)) }); }
  if (rain) sets.push({ id: "wx:rain", label: "Rain bot", t: (rain.bets || []).filter(done).map((b) => mk(b, "Rain bot")) });
  return sets;
}
// A picked date window (US Eastern days, YYYY-MM-DD) as millisecond bounds, or null when it is missing or not sensible. The app's days run on fixed UTC-5 like its other reports.
export function summaryWindow(from, to, now = Date.now()) {
  const ok = (x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) && Number.isFinite(Date.parse(x + "T00:00:00Z")) && new Date(x + "T00:00:00Z").toISOString().slice(0, 10) === x; if (!ok(from) || !ok(to)) return null;
  const f = Date.parse(from + "T00:00:00Z") + 5 * 3600000, t0 = Date.parse(to + "T00:00:00Z") + 5 * 3600000 + 86400000 - 1; if (t0 < f || t0 - f > 400 * 86400000 || f > now) return null;
  return { from: f, to: Math.min(t0, now + 1000), a: from, b: to, label: from === to ? from : from + " to " + to };
}
export const sumTotals = (list) => { const n = list.reduce((a, t) => a + t.trades, 0), w = list.reduce((a, t) => a + t.wins, 0), c = list.reduce((a, t) => a + t.wagered, 0), p = list.reduce((a, t) => a + t.pnl, 0); return { trades: n, wins: w, losses: n - w, winRate: n ? w / n : null, pnl: p, wagered: c, roi: c ? p / c : null }; };
export function buildPdf(res, { name, date, periods, today, daily, tz, range = null, listTotal = null, kind = null }) {
  // kind "live" or "paper" makes a PDF of only that money: its P/L rows, markets, bots, days and trades, with a total at the bottom. null = both, as before.
  const sfx = kind ? " (" + kind + ")" : null, wantRow = (l) => !kind || String(l).includes(kind === "live" ? "Live" : "Paper");
  if (kind) { periods = periods.map((p) => ({ ...p, bots: (p.bots || []).filter((b) => String(b.label).endsWith(sfx)) })); today = (today || []).filter((x) => String(x.label || "").endsWith(sfx)); }
  const doc = new PDFDocument({ size: "LETTER", margin: 40, info: { Title: "KashCow Daily Summary " + (kind ? kind + " " : "") + date } });
  doc.pipe(res);
  const W = 532, L = 40, ink = "#111", mute = "#666", line = "#ddd", g = "#12805c", r = "#c62828";
  const hdr = (t) => { doc.moveDown(0.8).fillColor(ink).font("Helvetica-Bold").fontSize(13).text(t, L); doc.moveTo(L, doc.y + 2).lineTo(L + W, doc.y + 2).strokeColor(line).stroke(); doc.moveDown(0.5); };
  // Cut a cell's text so it fits its column on one line (long bot names used to wrap over the next row)
  const fit = (t, w) => { t = String(t); if (doc.widthOfString(t) <= w) return t; while (t.length > 1 && doc.widthOfString(t + "...") > w) t = t.slice(0, -1); return t + "..."; };
  const row = (y, cells, cols, o = {}) => { let x = L; cells.forEach((c, i) => { doc.font(o.bold ? "Helvetica-Bold" : "Helvetica").fontSize(o.size || 9); doc.fillColor(o.colors && o.colors[i] || ink).text(fit(c, cols[i] - 4), x + 2, y, { width: cols[i] - 4, align: i === 0 || (o.left || []).includes(i) ? "left" : "right", lineBreak: false }); x += cols[i]; }); };
  const LIMIT = 715; // below this the page is full: text drawn lower than the margin makes the PDF library start a new page for every single cell
  const table = (head, cols, rows, colorFn, left, size) => {
    if (doc.y > LIMIT - 40) doc.addPage();
    let y = doc.y; row(y, head, cols, { bold: true, left, size, colors: head.map(() => mute) }); y += 14; doc.moveTo(L, y - 2).lineTo(L + W, y - 2).strokeColor(line).stroke();
    for (const rw of rows) { if (y > LIMIT) { doc.addPage(); y = 50; row(y, head, cols, { bold: true, left, size, colors: head.map(() => mute) }); y += 16; } row(y, rw, cols, { left, size, colors: colorFn ? colorFn(rw) : null }); y += 13; }
    doc.y = y + 4;
  };
  doc.font("Helvetica-Bold").fontSize(20).fillColor(ink).text("KashCow Daily Summary" + (kind === "live" ? " - Live (real money)" : kind === "paper" ? " - Paper (pretend money)" : ""), L, 40);
  doc.font("Helvetica").fontSize(10).fillColor(mute).text(`${date}  ·  ${name}  ·  days run on US Eastern time${range ? "  ·  window " + range : ""}`, L);
  hdr("Profit and loss");
  const pc3 = [92, 70, 60, 60, 70, 90, 90];
  table(["Period", "Trades", "Wins", "Losses", "Win rate", "Wagered", "P/L"], pc3, periods.flatMap((p) => [[p.label + " · Paper", p.paper], [p.label + " · Live", p.live]]).filter(([l]) => wantRow(l)).map(([l, t]) => [l, t.trades, t.wins, t.losses, pc(t.winRate), "$" + t.wagered.toFixed(2), $(t.pnl)]), (rw) => [ink, ink, ink, ink, ink, ink, rw[6][0] === "-" ? r : g]);
  if (periods.some((p) => p.markets)) { // every market's bots are in the totals above; this splits them out
    const mr = []; for (const p of periods) for (const [n, a, b] of p.markets || []) { if (a && a.trades) mr.push([p.label + " · " + n + " · Paper", a]); if (b && b.trades) mr.push([p.label + " · " + n + " · Live", b]); }
    mr.splice(0, mr.length, ...mr.filter(([l]) => wantRow(l))); if (mr.length) { hdr("By market"); table(["Period · market", "Trades", "Wins", "Losses", "Win rate", "Wagered", "P/L"], [172, 55, 45, 50, 60, 75, 75], mr.map(([l, t]) => [l, t.trades, t.wins, t.losses, pc(t.winRate), "$" + t.wagered.toFixed(2), $(t.pnl)]), (rw) => [ink, ink, ink, ink, ink, ink, rw[6][0] === "-" ? r : g]); }
  }
  for (const p of periods) {
    if (!p.bots.length || (p.long && !p.all)) continue; hdr(p.label + " by bot"); // the 3, 6 and 12 month lines stay in the tables above; only All time also gets a by-bot table
    table(["Bot", "Trades", "Wins", "Losses", "Win rate", "Avg win", "P/L"], [172, 60, 50, 50, 60, 70, 70], p.bots.map((b) => [b.label, b.trades, b.wins, b.losses, pc(b.winRate), b.avgWin == null ? "-" : $(b.avgWin), $(b.pnl)]), (rw) => [ink, ink, ink, ink, ink, ink, rw[6][0] === "-" ? r : g]);
  }
  if (daily.length) { hdr(range ? "Day by day (" + range + ")" : "Day by day (last 30 days)"); if (kind) table(["Day", "Trades", "P/L"], [212, 160, 160], daily.map((d) => [d.date, d[kind].trades, $(d[kind].pnl)]), (rw) => [ink, ink, rw[2][0] === "-" ? r : g]); else table(["Day", "Paper trades", "Paper P/L", "Live trades", "Live P/L"], [112, 105, 105, 105, 105], daily.map((d) => [d.date, d.paper.trades, $(d.paper.pnl), d.live.trades, $(d.live.pnl)]), (rw) => [ink, ink, rw[2][0] === "-" ? r : g, ink, rw[4][0] === "-" ? r : g]); }
  hdr(range ? `Every trade in the window (${listTotal != null && listTotal > today.length ? "newest " + today.length + " of " + listTotal : today.length})` : `Every trade today (${today.length})`);
  if (!today.length) doc.font("Helvetica").fontSize(10).fillColor(mute).text(range ? "No bot trades finished in this window." : "No bot trades have finished today.", L);
  else table(["Time", "Bot", "Market", "Side", "Qty", "Cost", "Result", "P/L"], [38, 158, 126, 32, 28, 48, 34, 68], today.map((x) => [new Date(x.t - tz * 60000).toISOString().slice(11, 16), x.label || x.id, x.ticker, (x.side || "").toUpperCase(), x.contracts == null ? "-" : x.contracts, "$" + (x.cost || 0).toFixed(2), x.result || "", $(x.pnl)]), (rw) => [ink, ink, ink, ink, ink, ink, ink, rw[7][0] === "-" ? r : g], [1, 2, 3, 6], 8);
  if (kind) { // the total of every trade listed above
    const tn = today.length, tw = today.filter((x) => x.pnl > 0).length, tc = today.reduce((a, x) => a + (x.cost || 0), 0), tp = today.reduce((a, x) => a + (x.pnl || 0), 0);
    hdr("Total - " + (kind === "live" ? "live" : "paper") + " trades listed"); table(["Trades", "Wins", "Losses", "Win rate", "Wagered", "P/L"], [90, 80, 80, 90, 96, 96], [[tn, tw, tn - tw, pc(tn ? tw / tn : null), "$" + tc.toFixed(2), $(tp)]], (rw) => [ink, ink, ink, ink, ink, rw[5][0] === "-" ? r : g]);
    if (listTotal != null && listTotal > 0 && listTotal > tn + 0 && !range) doc.font("Helvetica").fontSize(8).fillColor(mute).text("The total covers the trades listed above.", L);
  }
  doc.moveDown(1).font("Helvetica").fontSize(8).fillColor(mute).text("Every market's bots are included: crypto, commodities and weather. Paper bots use pretend money. Live trades (all weather bets too) use real money and show Kalshi's locked-in result minus fees. Only trades placed by a KashCow bot are counted. Not financial advice.", L, doc.y, { width: W });
  doc.end();
}
