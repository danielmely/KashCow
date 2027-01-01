// Permanent results ledger: one line per settled bet in every market (crypto, commodities, weather, rain, combos), appended once and never edited,
// so forward-tested results can be studied long after Kalshi's own history or the app's capped lists have rolled off.
// Row: { id, uid, market, bot, label, ticker, side, n, entry, cost, pnl, won, t (settled, ms), src }
import fs from "node:fs";
import path from "node:path";
const FILE = () => path.join(process.env.DATA_DIR || "./data", "results.jsonl");
let keys = null;
const load = () => { if (keys) return keys; keys = new Set(); try { for (const l of fs.readFileSync(FILE(), "utf8").split("\n")) if (l) try { keys.add(JSON.parse(l).id); } catch {} } catch {} return keys; };
export const rowId = (r) => [r.uid, r.market, r.bot || "", r.ticker || "", Math.round((r.t || 0) / 1000)].join("|");
export function addResults(rows) { // returns how many new rows were written
  const K = load(), out = []; for (const r of rows || []) { if (!r || !r.uid || !r.market || !Number.isFinite(r.pnl) || !r.t) continue; const id = rowId(r); if (K.has(id)) continue; K.add(id); out.push(JSON.stringify({ id, ...r })); }
  if (out.length) { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.appendFileSync(FILE(), out.join("\n") + "\n"); } return out.length;
}
export function readResults() { const o = []; try { for (const l of fs.readFileSync(FILE(), "utf8").split("\n")) if (l) try { o.push(JSON.parse(l)); } catch {} } catch {} return o; }
export const resetResultsCache = () => { keys = null; };
// Forward-test summary: per market and per bot, what real bets have actually done (dollars).
export function forwardSummary(rows, since = 0) {
  const r2 = (x) => Math.round(x * 100) / 100, by = {}, add = (k, r) => { const a = (by[k] ||= { n: 0, w: 0, pnl: 0, cost: 0, first: r.t, last: r.t }); a.n++; if (r.pnl > 0) a.w++; a.pnl += r.pnl; a.cost += r.cost || 0; a.first = Math.min(a.first, r.t); a.last = Math.max(a.last, r.t); };
  const list = rows.filter((r) => r.t >= since); for (const r of list) { add("market:" + r.market, r); add("bot:" + r.market + ":" + (r.label || r.bot || "?"), r); add("all", r); }
  const fin = (a) => ({ n: a.n, winRate: a.n ? r2(a.w / a.n * 100) : null, pnl: r2(a.pnl), wagered: r2(a.cost), roi: a.cost ? r2(a.pnl / a.cost * 100) : null, perTrade: a.n ? r2(a.pnl / a.n) : null, first: new Date(a.first).toISOString().slice(0, 10), last: new Date(a.last).toISOString().slice(0, 10) });
  const out = { rows: list.length, all: by.all ? fin(by.all) : null, markets: {}, bots: {} }; for (const [k, a] of Object.entries(by)) { if (k.startsWith("market:")) out.markets[k.slice(7)] = fin(a); else if (k.startsWith("bot:")) out.bots[k.slice(4)] = fin(a); } return out;
}
export function toCsv(rows) { const H = ["time", "market", "bot", "ticker", "side", "contracts", "entry_c", "cost", "pnl", "won", "user"], q = (v) => { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }; return [H.join(","), ...rows.map((r) => [new Date(r.t).toISOString(), r.market, r.label || r.bot, r.ticker, r.side, r.n, r.entry, r.cost, r.pnl, r.pnl > 0 ? 1 : 0, r.uid].map(q).join(","))].join("\n") + "\n"; }
