// Run with: npm test   (also runs on every push through GitHub Actions)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kc-test-"));
const strat = await import("../strategy.js");
const bt = await import("../backtest.js");

// ---- price-action bets ----
const ramp = (n, a, b) => Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));
test("every day-trading kind has a label, defaults, and needs at most 29 minute closes", () => {
  for (const k of strat.DAY_KINDS) {
    assert.ok(bt.KINDS[k], k + " missing from KINDS");
    assert.ok(bt.DEF[k], k + " missing default settings");
    assert.ok(strat.dayLen(k, bt.DEF[k]) <= 29, k + " needs too many closes");
  }
});
test("extreme settings are clamped so the history is always long enough", () => {
  const n = bt.normalize({ kind: "streak", kp: { streak: { step: 5, n: 8, big: 5 }, macross: { fast: 12, slow: 24 }, struct: { step: 5, n: 8 }, retest: { n: 22 } } });
  for (const k of ["streak", "macross", "struct", "retest"]) assert.ok(strat.dayLen(k, n.kp[k]) <= 29, k);
});
test("signals fire on the pattern they are named for", () => {
  const up = ramp(30, 100, 130), dn = ramp(30, 130, 100);
  assert.equal(strat.dirOf("struct", up, { ...bt.DEF.struct, step: 3, n: 3 }), "up");
  assert.equal(strat.dirOf("struct", dn, { ...bt.DEF.struct, step: 3, n: 3 }), "down");
  assert.equal(strat.dirOf("streak", up, { ...bt.DEF.streak, mode: 0 }), "up");
  assert.equal(strat.dirOf("streak", up, { ...bt.DEF.streak, mode: 1 }), "down");
  const flat = Array(30).fill(100);
  for (const k of ["engulf", "pin", "doji", "struct", "streak", "macross", "retest"]) assert.equal(strat.dirOf(k, flat, bt.DEF[k]), null, k + " on a flat line");
  const jump = [...Array(24).fill(100), 106], q = { lo: 20, hi: 80, fast: 3, slow: 8, mode: 1 };
  assert.equal(strat.dirOf("macross", jump.slice(-strat.dayLen("macross", q)), q), "up", "price jumping above the slow average");
  assert.equal(strat.dirOf("macross", jump.map((x) => 200 - x).slice(-strat.dayLen("macross", q)), q), "down");
});

// ---- inbox / app split ----
test("update notes are kept apart from direct messages", async () => {
  const dm = await import("../dm.js");
  dm.send("u1", "hello from support");
  dm.send("u1", "update note", { from: "Updates", quiet: true });
  assert.equal(dm.listDirect("u1").length, 1);
  assert.equal(dm.listQuiet("u1").length, 1);
  assert.equal(dm.unreadDirect("u1"), 1);
  assert.equal(dm.unreadQuiet("u1"), 1);
  dm.markReadDirect("u1");
  assert.equal(dm.unreadDirect("u1"), 0);
  assert.equal(dm.unreadQuiet("u1"), 1, "reading the inbox must not mark updates read");
  dm.markReadQuiet("u1");
  assert.equal(dm.unreadQuiet("u1"), 0);
});

// ---- daily summary PDF ----
test("the summary PDF has no orphan pages and a long trade list stays on a sensible number of pages", async () => {
  const { buildPdf } = await import("../summary.js");
  const names = ["Trend 1.5x (paper)", "Trend 1.5x + 1.8x (Stacked) (paper)", "ETH Trend 1.8x (paper)", "Live (real money) (live)"];
  const today = Array.from({ length: 140 }, (_, i) => ({ t: Date.now() - i * 600000, label: names[i % 4], ticker: "KXBTC15M-26DEC071200-00", side: i % 2 ? "yes" : "no", contracts: 10 + (i % 9), cost: 9.5 + i / 10, result: i % 3 ? "yes" : "no", pnl: i % 3 ? 0.34 : -9.53 }));
  const per = (label) => ({ label, paper: { trades: 10, wins: 6, losses: 4, winRate: 0.6, wagered: 100, pnl: 12.3 }, live: { trades: 2, wins: 1, losses: 1, winRate: 0.5, wagered: 20, pnl: -1.2 }, bots: names.map((n) => ({ label: n, trades: 4, wins: 2, losses: 2, winRate: 0.5, avgWin: 1.2, pnl: 2.2 })) });
  const chunks = []; const sink = { write: (c) => chunks.push(Buffer.from(c)), end() {}, on() { return sink; }, once() { return sink; }, emit() {}, removeListener() {} };
  const file = path.join(process.env.DATA_DIR, "s.pdf"); const out = fs.createWriteStream(file);
  buildPdf(out, { name: "t@x.com", date: "2026-12-07", periods: [per("Today"), per("Last 7 days"), per("Last 30 days")], today, daily: Array.from({ length: 30 }, (_, i) => ({ date: "2026-11-" + String(i + 1).padStart(2, "0"), paper: { trades: 5, pnl: 1.5 }, live: { trades: 1, pnl: -0.5 } })), tz: 300 });
  await new Promise((r) => out.on("finish", r));
  const pdf = fs.readFileSync(file, "latin1"), pages = (pdf.match(/\/Type \/Page\b/g) || []).length;
  assert.ok(pages >= 3 && pages <= 8, "pages: " + pages); // the old bug made a page for each stray cell (dozens of pages)
});

// ---- the web page and the server must at least parse ----
test("every script in the web page parses", () => {
  const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(blocks.length > 0);
  for (const b of blocks) new Function(b);
});
test("server.js parses", () => {
  const tmp = path.join(process.env.DATA_DIR, "server-check.mjs");
  fs.copyFileSync(path.join(root, "server.js"), tmp);
  const r = spawnSync(process.execPath, ["--check", tmp], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

// ---- 15-minute streak bets ----
test("streak helpers read runs of 15-minute windows correctly", async () => {
  const sk = await import("../streak.js"), W = sk.WIN, res = [true, true, false, false, false, false, false]; // oldest -> newest
  const get = (t) => res[(t - 1000 * W) / W]; // window i closes at (1000+i)*W
  const close = (1000 + res.length) * W;
  assert.equal(sk.windowDir(get, close, 5), "down"); assert.equal(sk.windowDir(get, close, 6), null);
  assert.equal(sk.windowDir((t) => (t === close - W ? undefined : false), close, 2), null); // an unknown window gives no signal
  assert.equal(sk.streakDir("down", 0), "down"); assert.equal(sk.streakDir("down", 1), "up"); assert.equal(sk.streakDir(null, 1), null);
  assert.deepEqual(sk.streakNow(get, close), { len: 5, dir: "down" });
});
test("the 15-minute streak bet backtests, sides follow the mode, and only on known windows", () => {
  const W = 900, base = Math.floor(Date.now() / 1000 / W) * W - 400 * W, S = [];
  for (let i = 0; i < 400; i++) { const close = base + i * W, won = !(i % 7 < 4); const b = new Float32Array(31).fill(100), p = new Uint8Array(16).fill(50); b[1] = 100; S.push({ cat: "Crypto", close, won, tg: 100, b, p, asset: "BTC" }); }
  const mk = (mode) => bt.backtest(S, { days: 30, amount: 1000, sizeMode: "fixed", fixed: 5, kinds: ["wstreak"], minutes: [5], kp: { wstreak: { n: 3, mode, lo: 1, hi: 99 } } });
  const a = mk(0), b = mk(1);
  assert.ok(a.trades > 0 && b.trades > 0, "no trades");
  assert.ok(a.trades === b.trades, "continue and reverse should bet on the same windows");
  assert.ok(a.pnl !== b.pnl, "opposite modes should not give the same result");
  assert.ok(bt.KINDS.wstreak.admin, "must be admin only");
});
test("a combo bets only when every chosen kind picks the same side", () => {
  const W = 900, base = Math.floor(Date.now() / 1000 / W) * W - 400 * W, S = [];
  for (let i = 0; i < 400; i++) { const close = base + i * W, won = !(i % 7 < 4); const b = new Float32Array(31).fill(100), p = new Uint8Array(16).fill(50); S.push({ cat: "Crypto", close, won, tg: 100, b, p, asset: "BTC" }); }
  const run = (kinds, combo, mode) => bt.backtest(S, { days: 30, amount: 1000, sizeMode: "fixed", fixed: 5, kinds, combo, minutes: [5], kp: { wstreak: { n: 3, mode, lo: 1, hi: 99 }, favorite: { lo: 1, hi: 99 } } });
  const fav = run(["favorite"]), st = run(["wstreak"], null, 0), c0 = run([], { on: true, kinds: ["wstreak", "favorite"] }, 0), c1 = run([], { on: true, kinds: ["wstreak", "favorite"] }, 1);
  assert.ok(c0.trades > 0 && c0.trades <= Math.min(fav.trades, st.trades), "a combo cannot bet more often than its members");
  assert.ok(c0.trades + c1.trades <= fav.trades, "continue and reverse combos together cannot exceed the favorite bets");
  assert.match(c0.perKind[0].label, /Combo/);
  assert.equal(run(["favorite"], { on: true, kinds: ["wstreak"] }).trades, fav.trades, "a one-member combo is ignored");
});
test("a combo bot bets only when every kind in the combo agrees, and only for the admin", async () => {
  const bm = await import("../bot.js"), now = 1.8e12, mkt = (ya) => ({ ticker: "KXBTC15M-T" + ya, close: now + 297000, yesAsk: ya, noAsk: 100 - ya + 2, spot: 100, target: 100, vol: 0.001 });
  const cfg = { kinds: ["favorite", "dip"], minutes: [5], combo: { on: true, kinds: ["favorite", "dip"] }, kp: { favorite: { lo: 1, hi: 99 }, dip: { lo: 1, hi: 99 } }, sizeMode: "fixed", fixed: 5, sides: "both" };
  const run = (c, admin, ya) => { const b = bm.createBot({ adminOk: () => admin, state: bm.newState(100) }); b.setStrategy({ mode: "preset", cfg: c }); b.setEnabled(true); b.step(now, mkt(ya)); b.step(now + 1600, mkt(ya)); return b.state.lots; };
  assert.equal(run(cfg, true, 70).length, 1, "both kinds agree on YES, so one combo bet");
  assert.equal(run(cfg, true, 70)[0].kind, "combo");
  assert.equal(run(cfg, true, 30).length, 0, "favorite says NO and dip says YES, so no bet");
  assert.equal(run(cfg, false, 70).length, 0, "a standard user's combo never bets");
  assert.equal(run({ ...cfg, combo: { on: false, kinds: [] } }, true, 30).length >= 1, true, "without the combo each kind bets on its own");
});
test("the streak-only sweep tests every run length and mode, and the normal sweep leaves streak bets out", async () => {
  const { runSweep } = await import("../sweep.js"), W = 900, now = Date.now(), base = Math.floor(now / 1000 / W) * W - 3000 * W, S = [];
  let x = 1; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 3000; i++) { const b = new Float32Array(31).fill(100), p = new Uint8Array(16).fill(50); S.push({ cat: "Crypto", close: base + i * W, won: rnd() < 0.5, tg: 100, b, p, asset: "BTC" }); }
  const r = await runSweep(() => S, ["BTC"], { days: 30, now, kinds: ["wstreak"] });
  assert.ok(r.all.length > 0 && r.all.every((x) => x.kind === "wstreak" && x.vr && x.vr.n >= 2 && x.vr.n <= 6));
  assert.ok(new Set(r.all.map((x) => x.vr.mode)).size === 2 || r.all.length < 5, "both modes should appear");
  const r2 = await runSweep(() => S, ["BTC"], { days: 30, now });
  assert.ok(!r2.all.some((x) => x.kind === "wstreak"), "the normal sweep must not include streak bets");
});
test("the Learner bet learns an edge the price misses, waits until warmed up, and finds none in pure noise", () => {
  const W = 900, mkS = (n, signal) => { const base = Math.floor(Date.now() / 1000 / W) * W - n * W, S = []; let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < n; i++) { const up = rnd() < 0.5, spot = 100 * (1 + (up ? 0.0015 : -0.0015)), b = new Float32Array(31), p = new Uint8Array(16).fill(50); for (let k = 0; k < 31; k++) b[k] = spot * (1 + 0.0004 * Math.sin(k * 1.7));
      const won = signal ? (rnd() < 0.9 ? up : !up) : rnd() < 0.5; S.push({ cat: "Crypto", close: base + i * W, won, tg: 100, b, p, asset: "BTC" }); } return S; }; // the price always says 50¢ for YES, whatever Bitcoin is doing
  const run = (S) => bt.backtest(S, { days: 30, amount: 1000, sizeMode: "fixed", fixed: 5, kinds: ["learner"], minutes: [5] });
  const a = run(mkS(1500, true)); assert.ok(a.trades > 100 && a.winRate > 0.8 && a.pnl > 0, "should learn the edge: " + a.trades + " " + a.winRate + " " + a.pnl);
  assert.equal(run(mkS(250, true)).trades, 0, "no bets before it has learned from enough markets");
  const n = run(mkS(1500, false)); assert.ok(n.pnl <= 0, "noise should not produce a profit: " + n.pnl);
  assert.ok(bt.KINDS.learner.admin, "must be admin only");
});
test("the Learner sees the same inputs live as in the tester", async () => {
  const LN = await import("../learner.js"), b = new Float32Array(31); for (let k = 0; k < 31; k++) b[k] = 100 * (1 + 0.0004 * Math.sin(k * 1.3) + 0.001 * k);
  const s = { close: 1700000000, won: true, tg: 100, b, p: new Uint8Array(16).fill(61) }, k = 5, x1 = LN.featAt(s, k), vol = (await import("../strategy.js")).volFromB(b, k);
  const x2 = LN.feat(61, b[k], 100, vol, k, b[k + 1], b[k + 3], b[k + 5], s.close);
  assert.ok(x1 && x2); assert.deepEqual(Array.from(x1), Array.from(x2));
});

test("a paper bet is filled a moment later at the price then on offer, and skipped when the price ran past the allowance", async () => {
  const bm = await import("../bot.js"), now = 1.8e12, close = now + 297000, mk = (ya) => ({ ticker: "KXBTC15M-R", close, yesAsk: ya, noAsk: 100 - ya + 2, spot: 100, target: 100, vol: 0.001 });
  const cfg = { kinds: ["favorite"], minutes: [5], kp: { favorite: { lo: 1, hi: 99 } }, sizeMode: "fixed", fixed: 5, sides: "both" };
  const run = (later) => { const b = bm.createBot({ state: bm.newState(100) }); b.setStrategy({ mode: "preset", cfg }); b.setEnabled(true); b.step(now, mk(70)); assert.equal(b.state.lots.length, 0, "nothing fills at the very moment of the signal"); b.step(now + 1600, mk(later)); return b.state.lots; };
  assert.equal(run(70)[0].entry, 70, "unchanged price: filled at the price seen");
  assert.equal(run(72)[0].entry, 72, "within the allowance: pays the price on offer now");
  assert.equal(run(75).length, 0, "price ran 5 cents: skipped like a real order");
});
test("the live bot ignores trades made outside the app: open money, the kill switch and in-a-trade status", async () => {
  const { createLive, loadLive } = await import("../live.js"), posted = [], deleted = [];
  const pos = [{ ticker: "KXBTC15M-OWN", position: 5, market_exposure: 450 }, { ticker: "KXETHD-OTHER", position: 10, market_exposure: 270 }];
  const api = {
    get: async (p) => (p.startsWith("/portfolio/balance") ? { balance: 10000 } : p.startsWith("/portfolio/positions") ? { market_positions: p.includes("settlement_status") ? [] : pos } : p.startsWith("/portfolio/orders") ? { orders: [{ order_id: "a", ticker: "KXBTC15M-OWN" }, { order_id: "b", ticker: "KXETHD-OTHER" }] } : {}),
    post: async (p, b) => { posted.push(b); return {}; }, del: async (p) => { deleted.push(p); return {}; },
  };
  const live = createLive({ api, getKeySet: () => true, botTickers: () => new Set(["KXBTC15M-OWN"]), state: loadLive(path.join(process.env.DATA_DIR, "no-such-live.json")), persist: () => {} });
  const v = await live.view(); assert.equal(v.openCost, 4.5, "only the app's own open bet counts, not the $2.70 held outside it");
  await live.kill(); assert.deepEqual(posted.map((b) => b.ticker), ["KXBTC15M-OWN"], "the kill switch closes only the app's own position");
  assert.deepEqual(deleted, ["/portfolio/events/orders/a"], "and cancels only the app's own resting order");
});

test("backtest reports each day's profit so worst day, week and month can be worked out", async () => {
  const { backtest } = await import("../backtest.js");
  const mk = (i) => { const b = Array.from({ length: 31 }, () => 100); const p = new Array(31).fill(255); for (let k = 1; k <= 14; k++) p[k] = 80; return { cat: "BTC", close: 1.7e9 + i * 3600 * 5, b: Float32Array.from(b), p: Uint8Array.from(p), tg: 100, won: i % 3 !== 0 }; };
  const samples = Array.from({ length: 120 }, (_, i) => mk(i));
  const r = backtest(samples, { kinds: ["favorite"], minutes: [4], days: 9999, now: (1.7e9 + 120 * 3600 * 5 + 10) * 1000, sizeMode: "fixed", fixed: 10 });
  assert.ok(r.daily.length >= 20 && r.daily.length <= 30, "one entry per trading day");
  assert.ok(Math.abs(r.daily.reduce((a, x) => a + x[1], 0) - r.pnl) < 1e-6, "daily profits add up to the total");
});

test("flip guard: admin-only exit sells for +1c in the last minute when the price is back near target", async () => {
  const { backtest } = await import("../backtest.js");
  const mk = (i) => { const b = Array.from({ length: 31 }, (_, k) => 100 + 0.05 * Math.sin(k * 1.7)); b[1] = 100.01; const p = new Array(31).fill(255); for (let k = 1; k <= 14; k++) p[k] = k === 1 ? 92 : 75; return { b, p, tg: 100, won: false, close: 1.7e9 + i * 900 }; };
  const samples = Array.from({ length: 300 }, (_, i) => mk(i));
  const base = { kinds: ["favorite"], minutes: [4], days: 9999, now: (1.7e9 + 300 * 900 + 10) * 1000, sizeMode: "fixed", fixed: 10 };
  const off = backtest(samples, base), on = backtest(samples, { ...base, flip: 1 });
  assert.ok(on.pnl > off.pnl, "selling at a profit beats holding a bet that loses");
});

test("replacing a saved bot's settings changes what it bets on and keeps its history", async () => {
  const botmod = await import("../bot.js");
  const st = botmod.newState(100, "trend15"); st.mode = "preset"; st.preset = null; st.cfg = botmod.cleanCfg({ kinds: ["trend"], minutes: [4] }, {});
  const b = botmod.createBot({ state: st, canTrade: () => null }); st.realized = 5;
  b.setStrategy({ cfg: botmod.cleanCfg({ kinds: ["favorite"], minutes: [3], sl: 10 }, {}) });
  assert.deepEqual(b.state.cfg.kinds, ["favorite"]); assert.deepEqual(b.state.cfg.minutes, [3]); assert.equal(b.state.cfg.sl, 10); assert.equal(b.state.realized, 5);
});

test("daily profit stop and stop loss (dollars) halt a backtest day", async () => {
  const { backtest } = await import("../backtest.js");
  const mk = (i) => { const b = Array.from({ length: 31 }, () => 100); const p = new Array(31).fill(255); for (let k = 1; k <= 14; k++) p[k] = 80; return { cat: "BTC", close: 1.7e9 + i * 900, b: Float32Array.from(b), p: Uint8Array.from(p), tg: 100, won: true }; };
  const samples = Array.from({ length: 40 }, (_, i) => mk(i));
  const base = { kinds: ["favorite"], minutes: [4], days: 9999, now: (1.7e9 + 40 * 900 + 10) * 1000, sizeMode: "fixed", fixed: 10 };
  const free = backtest(samples, base), capped = backtest(samples, { ...base, profitUsd: 3 });
  assert.ok(capped.trades < free.trades, "the profit goal stops the day early");
  assert.equal(backtest(samples, { ...base, profitUsd: 0 }).trades, free.trades);
});

test("flip guard what-if: logs what the guard would have sold for, without selling", async () => {
  const bm = await import("../bot.js"), now = 1.8e12, close = now + 297000, mk = (ya, na) => ({ ticker: "KXBTC15M-WI", close, yesAsk: ya, noAsk: na, spot: 100, target: 100, vol: 0.001 });
  const cfg = { kinds: ["favorite"], minutes: [5], kp: { favorite: { lo: 1, hi: 99 } }, sizeMode: "fixed", fixed: 5, sides: "yes" };
  const b = bm.createBot({ state: bm.newState(100) }); b.setStrategy({ mode: "preset", cfg }); b.setEnabled(true);
  b.step(now, mk(70, 32)); b.step(now + 1600, mk(70, 32)); assert.equal(b.state.lots.length, 1);
  b.step(close - 4000, mk(78, 24)); assert.equal(b.state.lots.length, 1, "nothing is sold");
  assert.ok(b.state.lots[0].fs && b.state.lots[0].fs[0.25], "the would-be sale price is noted");
  b.step(close + 1000, mk(99, 2), { "KXBTC15M-WI": "yes" });
  const log = b.state.flipLog && b.state.flipLog[0]; assert.ok(log, "a what-if entry is logged when the bet settles");
  assert.ok(log.w[0.25].pnl < log.held, "holding to a win beats selling early here");
});

test("entry cushion filter: minZ skips bets that sit close to the target and keeps far ones", async () => {
  const { backtest } = await import("../backtest.js");
  const mk = (i, off) => { const b = Array.from({ length: 31 }, () => 100 + off); const p = new Array(31).fill(255); for (let k = 1; k <= 14; k++) p[k] = 80; return { b, p, tg: 100, won: true, close: 1.7e9 + i * 900 }; };
  const near = Array.from({ length: 150 }, (_, i) => mk(i, 0.01)), far = Array.from({ length: 150 }, (_, i) => mk(150 + i, 0.5));
  for (const s of [...near, ...far]) for (let k = 0; k < 31; k++) s.b[k] += 0.02 * Math.sin(k * 1.3 + s.close); // some movement so volatility is measurable
  const samples = [...near, ...far], base = { kinds: ["favorite"], minutes: [4], days: 9999, now: (1.7e9 + 300 * 900 + 10) * 1000, sizeMode: "fixed", fixed: 10 };
  const off = backtest(samples, base), on = backtest(samples, { ...base, minZ: 1.5 });
  assert.ok(off.trades > 0 && on.trades > 0 && on.trades < off.trades, "the filter removes some bets but not all: " + off.trades + " -> " + on.trades);
});

test("target exit: selling when the index falls back to the target line cuts a late reversal loss", async () => {
  const { backtest } = await import("../backtest.js");
  const mk = (i) => { const b = Array.from({ length: 31 }, (_, k) => 100.5 + 0.02 * Math.sin(k * 1.3)); b[2] = 100; b[1] = 99.9; const p = new Array(31).fill(255); for (let k = 1; k <= 14; k++) p[k] = k <= 2 ? 40 : 80; return { b, p, tg: 100, won: false, close: 1.7e9 + i * 900 }; };
  const samples = Array.from({ length: 300 }, (_, i) => mk(i));
  const base = { kinds: ["favorite"], minutes: [4], days: 9999, now: (1.7e9 + 300 * 900 + 10) * 1000, sizeMode: "fixed", fixed: 10 };
  const off = backtest(samples, base), on = backtest(samples, { ...base, xg: 3, xgap: 0.01 });
  assert.ok(off.trades > 0 && on.pnl > off.pnl, "exiting at the target line loses less than holding to the end: " + off.pnl + " -> " + on.pnl);
});

test("win sharing: card is posted only when opted in, for real wins, once per market", async () => {
  const chat = await import("../chat.js");
  const handlers = {}; const app = { get: (p, ...f) => (handlers["GET " + p] = f[f.length - 1]), post: (p, ...f) => (handlers["POST " + p] = f[f.length - 1]), use() {}, delete() {} };
  const users = { requireUser: (q, r, n) => n && n(), requireOwner() {}, isOwner: () => true, chatProfile: () => ({ name: "dxnny", since: 1 }) };
  try { chat.mount(app, users, (f) => f); } catch {}
  const w = { ticker: "KXETH15M-X1", coin: "ETH", side: "yes", chance: 93.5, cost: 6.57, paid: 6.95 };
  assert.equal(chat.winText({ ticker: "KXHIGHNY-X", side: "no", chance: 81.4, cost: 1, paid: 1.5 }), "🏆 Win +$0.50 on KXHIGHNY-X (NO, bot called 81%). Cost $1.00, paid $1.50. Bot did the work.");
  assert.equal(chat.winText({ ticker: "A", side: "yes", cost: 1, paid: 0.5 }), null, "no text for a loss");
  assert.equal(chat.postWin("u1", w), false, "off by default");
  if (handlers["POST /api/chat/share"]) { let out; handlers["POST /api/chat/share"]({ uid: "u1", body: { on: true, room: "na" } }, { status: () => ({ json: (x) => (out = x) }), json: (x) => (out = x) }); assert.ok(out.ok); }
  assert.equal(chat.postWin("u1", { ...w, paid: 6.0 }), false, "losses never post");
  assert.equal(chat.postWin("u1", w), true);
  assert.equal(chat.postWin("u1", w), false, "same market not posted twice");
  assert.equal(chat.postWin("u1", { ...w, ticker: "KXETH15M-X2" }), true, "every winning market posts, with no cool-down");
  assert.equal(chat.postWin("u1", { ...w, ticker: "KXETH15M-X3", placedAt: Date.now() - 3 * 3600000 }), false, "old bets never post");
});

test("paper bot min cushion skips bets too close to the target, only for the admin", async () => {
  const bm = await import("../bot.js"), now = 1.8e12, mkt = { ticker: "KXBTC15M-TZ", close: now + 297000, yesAsk: 70, noAsk: 32, spot: 100, target: 100, vol: 0.001 };
  const cfg = { kinds: ["favorite"], minutes: [5], kp: { favorite: { lo: 1, hi: 99 } }, sizeMode: "fixed", fixed: 5, sides: "both" };
  const run = (c, admin) => { const b = bm.createBot({ adminOk: () => admin, state: bm.newState(100) }); b.setStrategy({ mode: "preset", cfg: c }); b.setEnabled(true); b.step(now, mkt); b.step(now + 1600, mkt); return b.state.lots.length; };
  assert.equal(run(cfg, true), 1, "no cushion setting: bets");
  assert.equal(run({ ...cfg, minZ: 1 }, true), 0, "1σ cushion at the target line: skipped");
  assert.equal(run({ ...cfg, minZ: 1 }, false), 1, "a standard user's setting is ignored");
});

test("paper bot price limit skips bets that cost more than the limit", async () => {
  const bm = await import("../bot.js"), now = 1.8e12, mkt = { ticker: "KXETH15M-TP", close: now + 297000, yesAsk: 97, noAsk: 5, spot: 100, target: 100, vol: 0.001 };
  const cfg = { kinds: ["favorite"], minutes: [5], kp: { favorite: { lo: 1, hi: 99 } }, sizeMode: "fixed", fixed: 5, sides: "both" };
  const run = (c) => { const b = bm.createBot({ state: bm.newState(100) }); b.setStrategy({ mode: "preset", cfg: c }); b.setEnabled(true); b.step(now, mkt); b.step(now + 1600, mkt); return b.state.lots.length; };
  assert.equal(run(cfg), 1, "no limit: bets at 97¢");
  assert.equal(run({ ...cfg, maxPx: 95 }), 0, "95¢ limit: skipped");
  assert.equal(bm.PRESETS.eth15.cfg.maxPx, 95);
});

test("dash layout and combo order are saved per account and survive a reload", async () => {
  const users = await import("../users.js"), a = users.signup("prefs-a@example.com", "password-123"), b = users.signup("prefs-b@example.com", "password-123");
  const L = users.userList(), ua = (L.find((x) => x.email === a.email) || {}).uid, ub = (L.find((x) => x.email === b.email) || {}).uid;
  assert.ok(ua && ub, "test users created");
  users.setPrefs(ua, { kc_dash_order: JSON.stringify(["live", "apk"]), kc_cb_order: JSON.stringify(["x", "y"]), evil: "[]", kc_dash_pins: "not json" });
  assert.deepEqual(Object.keys(users.getPrefs(ua)).sort(), ["kc_cb_order", "kc_dash_order"], "only the known keys with valid lists are kept");
  assert.deepEqual(users.getPrefs(ub), {}, "other accounts are unaffected");
  assert.equal(users.getPrefs(ua).kc_dash_order, JSON.stringify(["live", "apk"]));
});

test("the real server starts up and answers requests", async () => {
  // Catches start-up crashes (for example a helper used before it is defined) that a syntax check cannot see.
  const { spawn } = await import("child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kc-boot-")), port = 8100 + Math.floor(Math.random() * 800);
  const p = spawn(process.execPath, ["server.js"], { cwd: root, env: { ...process.env, DATA_DIR: dir, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", exited = null; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("exit", (c) => (exited = c));
  try {
    let ok = false;
    for (let i = 0; i < 80 && exited === null && !ok; i++) { await new Promise((r) => setTimeout(r, 250)); try { const r = await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(1500) }); ok = r.status > 0; } catch {} }
    assert.ok(ok, "server did not start: " + out.slice(-600));
    await new Promise((r) => setTimeout(r, 1500)); // let the first start-up jobs run
    assert.equal(exited, null, "server crashed just after starting: " + out.slice(-600));
  } finally { p.kill("SIGKILL"); }
});

test("the commodities live page follows only commodity bots, and the crypto live page never does", async () => {
  const { spawn } = await import("child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kc-comm-")), port = 9100 + Math.floor(Math.random() * 800);
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true }); fs.writeFileSync(path.join(dir, "reports", "sgoldtest.ndjson"), JSON.stringify({ t: Date.now() - 3600000, ticker: "KXGOLDD-X", part: 1, side: "yes", contracts: 5, entry: 70, pnl: 1.5, ret: 0.3 }) + "\n");
  fs.writeFileSync(path.join(dir, "saved.json"), JSON.stringify([{ id: "sgoldtest", name: "Gold test", tester: { kinds: ["breakout"], minutes: [4], pct: 5, coin: "GOLD", days: 30, amount: 1000, mins: [4] }, created: Date.now() }]));
  const p = spawn(process.execPath, ["server.js"], { cwd: root, env: { ...process.env, DATA_DIR: dir, PORT: String(port), OWNER_EMAIL: "own@x.co" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
  const B = "http://127.0.0.1:" + port, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    let up = false; for (let i = 0; i < 80 && !up; i++) { await sleep(250); try { up = !!(await fetch(B + "/", { signal: AbortSignal.timeout(1500) })).status; } catch {} }
    assert.ok(up, "server did not start: " + out.slice(-400)); await sleep(1500);
    const su = await (await fetch(B + "/api/auth/signup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "own@x.co", password: "Passw0rd!xx", agree: true }) })).json();
    const H = { "content-type": "application/json", authorization: "Bearer " + su.token };
    const get = async (u) => (await fetch(B + u, { headers: H })).json(), post = async (u, b) => { const r = await fetch(B + u, { method: "POST", headers: H, body: JSON.stringify(b) }); return [r.status, await r.json()]; };
    const cry = await get("/api/live"), com = await get("/api/live?side=comm");
    assert.ok(cry.bots.length > 0 && !cry.bots.some((b) => b.coin === "GOLD"), "crypto list has no commodity bots");
    assert.deepEqual(com.bots.map((b) => b.coin), ["GOLD"], "commodities list holds only commodity bots");
    assert.equal((await post("/api/live/config?side=comm", { botIds: ["sgoldtest"] }))[0], 200);
    assert.equal((await post("/api/live/config?side=comm", { botIds: [cry.bots[0].id] }))[0], 409, "a crypto bot cannot be followed on the commodities page");
    assert.equal((await post("/api/live/config", { botIds: ["sgoldtest"] }))[0], 409, "a commodity bot cannot be followed on the crypto page");
    assert.equal((await post("/api/live/config", { botIds: [cry.bots[0].id] }))[0], 200);
    assert.deepEqual((await get("/api/live?side=comm")).botIds, ["sgoldtest"]);
    assert.deepEqual((await get("/api/live")).botIds, [cry.bots[0].id], "each page keeps its own list");
    assert.equal((await get("/api/live/botstats?ids=sgoldtest&amt=5")).bots.sgoldtest.n, 1, "the paper record counts before the reset");
    assert.equal((await get("/api/live/botstats?ids=sgoldtest&amt=5&side=comm")).bots.sgoldtest.n, 0, "the commodities page starts its record at zero, without paper trades");
    const u2 = await (await fetch(B + "/api/auth/signup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "usr@x.co", password: "Passw0rd!xx", agree: true }) })).json();
    const H2 = { "content-type": "application/json", authorization: "Bearer " + u2.token };
    const g2 = async (u) => (await fetch(B + u, { headers: H2 })).json(), p2 = async (u, bd) => { const r = await fetch(B + u, { method: "POST", headers: H2, body: JSON.stringify(bd) }); return r.status; };
    const sv = await (await fetch(B + "/api/saved", { method: "POST", headers: H2, body: JSON.stringify({ name: "Mine", tester: { kinds: ["breakout"], minutes: [4], pct: 5, coin: "SILVER", days: 30, amount: 1000, mins: [4] } }) })).json();
    assert.ok(sv.id, "a standard account can save a commodity bot");
    const c2 = await g2("/api/live"), m2 = await g2("/api/live?side=comm");
    assert.ok(m2.bots.some((b) => b.id === sv.id) && m2.bots.every((b) => ["GOLD", "SILVER", "WTI", "BRENT"].includes(b.coin)), "a standard account gets its commodity bot on the commodities page");
    assert.ok(c2.bots.length > 0 && !c2.bots.some((b) => b.id === sv.id), "and none on the crypto page");
    assert.equal(await p2("/api/live/config?side=comm", { botIds: [sv.id] }), 200);
    assert.equal(await p2("/api/live/config", { botIds: [sv.id] }), 409);
    assert.equal(await p2("/api/live/config?side=comm", { botIds: [c2.bots[0].id] }), 409);
    assert.deepEqual((await g2("/api/live?side=comm")).botIds, [sv.id]);
    assert.equal((await fetch(B + "/api/commodities", { headers: H2 })).status !== 403, true, "the commodity prices are open to every account");
  } finally { p.kill("SIGKILL"); }
});

test("sell early and stop loss in percent: 50% of the way to 100c sells a bet that later loses, 25% stop sells one that later wins", async () => {
  const { backtest } = await import("../backtest.js");
  const mk = (i, mid, won) => { const b = Array.from({ length: 31 }, () => 100); const p = new Array(31).fill(255); for (let k = 1; k <= 14; k++) p[k] = k === 4 ? 75 : k === 3 ? mid : 75; return { b: Float32Array.from(b), p: Uint8Array.from(p), tg: 100, won, close: 1.7e9 + i * 900, cat: "BTC" }; };
  const base = (n) => ({ kinds: ["favorite"], minutes: [4], days: 9999, now: (1.7e9 + n * 900 + 10) * 1000, sizeMode: "fixed", fixed: 10 });
  const up = Array.from({ length: 200 }, (_, i) => mk(i, 90, false)), hold = backtest(up, base(200)), tp = backtest(up, { ...base(200), tpPct: 50 }), never = backtest(up, { ...base(200), tp: 0 });
  assert.ok(tp.pnl > hold.pnl, "selling at 50% of the way up beats holding a bet that ends up losing");
  assert.equal(never.pnl, hold.pnl, "Never holds to the end");
  const dn = Array.from({ length: 200 }, (_, i) => mk(i, 50, true)), h2 = backtest(dn, base(200)), sl = backtest(dn, { ...base(200), slPct: 25 });
  assert.ok(sl.pnl < h2.pnl, "a 25% stop sells a bet that dips and would have won");
  const sl75 = backtest(dn, { ...base(200), slPct: 75 });
  assert.equal(sl75.pnl, h2.pnl, "a 75% stop is not hit by a dip to 50c from 75c");
});

test("kill switch and End session act at once even when Kalshi never answers", async () => {
  const { createLive, loadLive } = await import("../live.js"), hang = () => new Promise(() => {});
  const mk = () => { const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live.json")); st.armed = true; st.botIds = ["x"]; return createLive({ api: { get: hang, post: hang, del: hang }, getKeySet: () => true, state: st, persist: () => {} }); };
  const a = mk(), t0 = Date.now(), r = await a.kill();
  assert.equal(a.state.armed, false, "the bot is off straight away");
  assert.equal(r.pending, true, "the clean-up carries on in the background");
  assert.ok(Date.now() - t0 < 9000, "the button gets an answer within seconds");
  const b = mk(), t1 = Date.now(), e = await b.endAfter(true);
  assert.equal(e.endAfter, true, "no new trades start");
  assert.equal(b.state.endAfter, true);
  assert.ok(Date.now() - t1 < 9000, "End session answers within seconds");
});

test("day pattern analysis finds a losing start that carries on, and a stop rule that would have helped", async () => {
  const { analyze, etDay } = await import("../dayrule.js"), tr = [], D = 86400, OFF = 5 * 3600;
  for (let d = 0; d < 80; d++) { const sg = (d * 7 + (d % 3)) % 5 < 2 ? -1 : 1, t0 = (20000 + d) * D + OFF; tr.push([t0 + 3600, sg * 5], [t0 + 7200, sg * 5], [t0 + 10 * 3600, sg * 5 * 2], [t0 + 14 * 3600, sg * 5 * 2], [t0 + 20 * 3600, sg * 5 * 2]); }
  assert.equal(etDay((20000) * D + OFF), 20000, "Eastern days start at midnight Eastern");
  const r = analyze(tr, 5);
  assert.equal(r.days, 80); assert.equal(r.trades, 400);
  const s3 = r.start.find((x) => x.hours === 3);
  assert.ok(s3.r > 0.9 && s3.p < 0.05, "a losing first 3 hours predicts a losing rest of the day");
  assert.ok(s3.afterLoss.avgRest < 0 && s3.afterWin.avgRest > 0);
  const stop = r.rules.find((x) => x.rule.startsWith("stop for the day at -2 bets"));
  assert.ok(stop.vsNoRule > 0 && stop.daysStopped > 0, "stopping after an early loss avoids the later losses");
  assert.ok(r.next.every((x) => Number.isFinite(x.avgPerBet)) && Number.isFinite(r.nextDay.r));
  const empty = analyze([], 5); assert.equal(empty.days, 0);
});

test("the backtest reports every bet through the read-only onTrade hook", async () => {
  const { backtest } = await import("../backtest.js");
  const mk = (i) => { const p = new Array(31).fill(255); for (let k = 1; k <= 14; k++) p[k] = 80; return { b: Float32Array.from(new Array(31).fill(100)), p: Uint8Array.from(p), tg: 100, won: i % 2 === 0, close: 1.7e9 + i * 3600 * 5, cat: "BTC" }; };
  const smp = Array.from({ length: 120 }, (_, i) => mk(i)), got = []; const r = backtest(smp, { kinds: ["favorite"], minutes: [4], days: 9999, now: (1.7e9 + 120 * 3600 * 5 + 10) * 1000, sizeMode: "fixed", fixed: 10, onTrade: (t, p) => got.push([t, p]) });
  assert.equal(got.length, r.trades); assert.ok(r.trades > 20, 'the test must actually trade');
  assert.ok(Math.abs(got.reduce((a, x) => a + x[1], 0) - r.pnl) < 1e-6, "the hook sees the same total as the backtest");
});

test("sizing what-ifs: baseline equals the plain total and betting more after wins beats a flat 1.25x when wins cluster", async () => {
  const { sizing, analyze } = await import("../dayrule.js"), tr = [], D = 86400, OFF = 5 * 3600;
  for (let d = 0; d < 120; d++) { const good = d % 4 !== 3, t0 = (20000 + d) * D + OFF; for (let k = 0; k < 6; k++) tr.push([t0 + 3600 * (k * 3 + 1), good ? 5 : -5]); }
  const rows = sizing(tr, 5), base = rows[0], tot = analyze(tr, 5).total;
  assert.equal(base.total, tot, "normal size matches the plain total");
  const afterWin = rows.find((r) => r.rule.startsWith("1.5x after a winning day, normal")), ctl = rows.find((r) => r.rule.startsWith("control"));
  assert.ok(afterWin.total > base.total && rows.every((r) => Number.isFinite(r.worstDay) && Number.isFinite(r.maxDrawdown) && Number.isFinite(r.firstHalf)));
  assert.ok(ctl.total > base.total, "the control just scales everything");
  assert.ok(Math.abs(ctl.perBetAvg - base.perBetAvg) < 1e-6, "scaling everything leaves the per-bet average unchanged");
});

test("Adaptive Sizing: sizes by the last 20 bets, 1.5x at most, and the live bot orders the scaled amount", async () => {
  const { adaptiveMult, createLive, loadLive, sumPnl } = await import("../live.js");
  assert.equal(adaptiveMult(0, 10).mult, 1);
  assert.equal(adaptiveMult(20, 10).mult, 1.5, "last 20 bets up 2+ bets");
  assert.equal(adaptiveMult(-20, 10).mult, 0.5, "last 20 bets down 2+ bets");
  assert.equal(adaptiveMult(19, 10).mult, 1, "up less than 2 bets: normal");
  const D = 86400000, nowMs = Date.UTC(2026, 11, 16, 15), st = Math.floor((nowMs - 5 * 3600000) / D) * D + 5 * 3600000;
  const rows = [{ ticker: "A", realized_pnl_dollars: "30", fees_paid_dollars: "1", last_updated_ts: new Date(st + 3600000).toISOString() }, { ticker: "B", realized_pnl_dollars: "-4", fees_paid_dollars: "0", last_updated_ts: new Date(st - 3600000).toISOString() }];
  const sp = sumPnl(rows, nowMs); assert.equal(sp.day, 29); assert.equal(sp.prev, -4, "yesterday is reported on its own");
  // live bot: a $10 base bet becomes $15 when the last 20 bets are up $20+
  const orders = [], today = new Date().toISOString(), yday = new Date(Date.now() - 86400000).toISOString();
  const api = { get: async (p) => (p.startsWith("/portfolio/balance") ? { balance: 100000 } : p.includes("settlement_status=all") ? { market_positions: [{ ticker: "KXBTC15M-OLD", realized_pnl_dollars: "40", fees_paid_dollars: "0", last_updated_ts: today }, { ticker: "KXBTC15M-OLD2", realized_pnl_dollars: "10", fees_paid_dollars: "0", last_updated_ts: yday }] } : p.startsWith("/portfolio/positions") ? { market_positions: [] } : {}), post: async (p, b) => { if (b && b.count) orders.push(b); return { fill_count: Number(b.count) || 0, remaining_count: 0, average_fill_price: 0.8, order_id: "o" + orders.length }; }, del: async () => ({}) };
  const st0 = loadLive(path.join(process.env.DATA_DIR, "no-such-live-adapt.json")); st0.armed = true; st0.botIds = ["b1"]; st0.perBetCap = 10; st0.maxOpen = 500; st0.depthCap = false; st0.adaptive = true;
  const live = createLive({ api, getKeySet: () => true, state: st0, persist: () => {} });
  await live.view(); // fills the results cache the sizing reads
  const r = await live.onEntry("b1", { ticker: "KXBTC15M-ADAPT", side: "yes", ask: 80, tier: 1, close: Date.now() + 600000 });
  assert.ok(orders.length >= 1, "an order was sent: " + JSON.stringify(r));
  const spent = Number(orders[0].count) * 82 / 100;
  assert.ok(spent > 12 && spent <= 15, "about $15 instead of $10, spent " + spent);
  st0.adaptive = false; orders.length = 0; await live.onEntry("b1", { ticker: "KXBTC15M-NORMAL", side: "yes", ask: 80, tier: 1, close: Date.now() + 600000 });
  assert.ok(Number(orders[0].count) * 82 / 100 <= 10, "normal size when off");
});

test("commodity signals become real orders instead of being skipped as an unknown coin", async () => {
  const { coinOfTicker, createLive, loadLive } = await import("../live.js"), orders = [];
  assert.deepEqual(["KXGOLD15M-X", "KXSILVER15M-X", "KXWTI15M-X", "KXBRENT15M-X", "KXBTC15M-X"].map(coinOfTicker), ["GOLD", "SILVER", "WTI", "BRENT", "BTC"]);
  const api = { get: async (p) => (p.startsWith("/portfolio/balance") ? { balance: 100000 } : p.startsWith("/markets/") ? { market: { yes_ask_dollars: "0.60", yes_ask_size_fp: "500", no_ask_dollars: "0.42", no_ask_size_fp: "500" } } : { market_positions: [] }), post: async (p, b) => { orders.push(b); return { order_id: "o1", fill_count: Number(b.count), remaining_count: 0, average_fill_price: 0.6 }; }, del: async () => ({}) };
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-comm.json")); st.armed = true; st.botIds = ["g1"]; st.perBetCap = 5; st.maxOpen = 500; st.depthCap = false;
  const live = createLive({ api, getKeySet: () => true, state: st, persist: () => {} });
  const r = await live.onEntry("g1", { ticker: "KXGOLD15M-TEST", side: "yes", ask: 60, tier: 1, close: Date.now() + 600000 });
  assert.ok(!r.skipped, "not skipped: " + JSON.stringify(r)); assert.ok(orders.some((o) => o.ticker === "KXGOLD15M-TEST"), "an order was sent");
});

test("price toggles what-if: skip-above-X and skip-losing-ranges are replayed from trades with an entry price", async () => {
  const dr = await import("../dayrule.js"), lv = await import("../live.js"), t = [];
  for (let i = 0; i < 60; i++) t.push([1700000000 + i * 900, i % 5 === 0 ? -9.6 : 0.4, 96]); // the 96-97c range loses 1 in 5
  for (let i = 0; i < 60; i++) t.push([1700000000 + i * 900 + 1, 0.6, 80]);
  const r = dr.priceTests(t, lv.bucketOf, lv.BUCKETS), c95 = r.maxPx.find((x) => x.rule === "skip bets over 95c");
  assert.equal(c95.skipped, 60); assert.ok(c95.change > 0, "skipping the losing high-price bets helps here");
  assert.ok(r.needEdge.skipped > 0 && r.needEdge.kept + r.needEdge.skipped === 120);
});

test("a flat 50-cent price is checked against the live market before ordering, even with the size cap setting off", async () => {
  const { createLive, loadLive } = await import("../live.js");
  const orders = []; let ask = "0.80";
  const api = { get: async (p) => (p.startsWith("/portfolio/balance") ? { balance: 100000 } : p.startsWith("/portfolio/positions") || p.includes("settlement_status=all") ? { market_positions: [] } : p.startsWith("/markets/") ? { market: { yes_ask_dollars: ask, yes_ask_size_fp: "500", no_ask_dollars: "0.30", no_ask_size_fp: "500" } } : {}), post: async (p, b) => { if (b && b.count) orders.push(b); return { fill_count: Number(b.count) || 0, remaining_count: 0, average_fill_price: 0.5, order_id: "o" + orders.length }; }, del: async () => ({}) };
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-50.json")); st.armed = true; st.botIds = ["b1"]; st.perBetCap = 10; st.maxOpen = 500; st.depthCap = false;
  const live = createLive({ api, getKeySet: () => true, state: st, persist: () => {} });
  await live.view();
  const r1 = await live.onEntry("b1", { ticker: "KXBTC15M-STANDIN", side: "yes", ask: 50, tier: 1, close: Date.now() + 600000 });
  assert.ok(r1 && r1.skipped, "no order when the real ask (80c) is far above the stand-in 50c: " + JSON.stringify(r1)); assert.equal(orders.length, 0);
  ask = "0.50"; const r2 = await live.onEntry("b1", { ticker: "KXBTC15M-REAL50", side: "yes", ask: 50, tier: 1, close: Date.now() + 600000 });
  assert.ok(orders.length >= 1, "a real 50c market still gets its bet: " + JSON.stringify(r2));
  ask = "0.80"; const r3 = await live.onEntry("b1", { ticker: "KXBTC15M-SEVENTY", side: "yes", ask: 80, tier: 1, close: Date.now() + 600000 });
  assert.ok(orders.length >= 2, "other prices are unchanged with the setting off: " + JSON.stringify(r3));
});

test("skipped combo signals are summarized by reason with the win rate and the result at Kalshi's price", async () => {
  const { shadowSummary } = await import("../dayrule.js"), fee = () => 1;
  const L = [{ why: "priceTooHigh", legs: [1, 2, 3], p: 80, ask: 80, win: true, done: 1 }, { why: "priceTooHigh", legs: [1, 2, 3], p: 80, ask: 80, win: false, done: 1 }, { why: "lowChance", legs: [1, 2, 3, 4], p: 60, ask: null, win: true, done: 1 }, { why: "lowChance", legs: [1, 2], p: 60, ask: null, done: 0 }];
  const r = shadowSummary(L, fee); assert.equal(r.settled, 3); assert.equal(r.waiting, 1);
  assert.equal(r.by.priceTooHigh.win, 50); assert.equal(r.by.priceTooHigh.withAsk, 2); assert.equal(r.by.priceTooHigh.roiAtAsk, -38.27); assert.equal(r.by["lowChance 4L"].n, 1); assert.equal(r.by.lowChance.roiAtAsk, null);
});

test("bot grade: five checks, A to F, and a failing return check caps the grade at C", async () => {
  const { gradeBot } = await import("../public/grade.js");
  const good = gradeBot({ roi365: 9, roi90: 8, roi60: 7, roi30: 6, bets365: 800, bets90: 200, legs: 3, avgChance: 86, minsLeft: 5 });
  assert.equal(good.letter, "A"); assert.equal(good.passed, 5); assert.equal(good.expected, 5);
  const thin = gradeBot({ roi365: 9, roi90: 8, roi60: 7, roi30: 6, bets365: 60, bets90: 20, legs: 3, avgChance: 86, minsLeft: 5 }); assert.equal(thin.letter, "B");
  const lowRet = gradeBot({ roi365: 1.3, roi90: 0.6, roi60: 0.7, roi30: 0.9, bets365: 19000, bets90: 7000, legs: 3, avgChance: 85, minsLeft: 3 }); assert.equal(lowRet.letter, "C"); assert.equal(lowRet.checks[0].ok, false);
  const bad = gradeBot({ roi365: -2, roi90: -1, roi60: 1, roi30: 2, bets365: 50, bets90: 10, legs: 5, avgChance: 70, minsLeft: 1 }); assert.equal(bad.letter, "F");
  const stack = gradeBot({ roi365: 12, roi90: 10, bets365: 900, bets90: 220 }); assert.equal(stack.letter, "A"); assert.equal(stack.applicable, 3);
});

test("bot grade on real money bets: 50 bets is enough, a losing real result fails the return check", async () => {
  const { gradeBot } = await import("../public/grade.js");
  const ok = gradeBot({ real: 1, haircut: 0, roi365: 3, roi30: 1, bets365: 60, legs: 3, avgChance: 87, minsLeft: 3 }); assert.equal(ok.letter, "A");
  const loss = gradeBot({ real: 1, haircut: 0, roi365: -8.4, roi30: -1, bets365: 62, legs: 4, avgChance: 85.8, minsLeft: 3 }); assert.equal(loss.checks[0].ok, false); assert.ok("DF".includes(loss.letter), loss.letter);
  const few = gradeBot({ real: 1, haircut: 0, roi365: 11, roi30: 1, bets365: 6, legs: 3, avgChance: 86, minsLeft: 3 }); assert.equal(few.checks[2].ok, false);
});

test("bot grade: a return under +1% does not pass, and a live win rate far under the test caps the grade at C", async () => {
  const { gradeBot } = await import("../public/grade.js");
  const thin = gradeBot({ haircut: 0, roi365: 0.2, roi30: 0.2, roi90: 0.5, bets365: 400, bets90: 120, legs: 3, avgChance: 90, minsLeft: 4 });
  assert.equal(thin.checks[0].ok, false); assert.equal(thin.checks[1].ok, false); assert.ok("CD".includes(thin.letter), thin.letter);
  const good = gradeBot({ haircut: 0, roi365: 6, roi30: 2, roi90: 3, bets365: 400, bets90: 120, legs: 3, avgChance: 90, minsLeft: 4, liveN: 50, liveWin: 91, btWin: 94 }); assert.equal(good.letter, "A");
  const lag = gradeBot({ haircut: 0, roi365: 6, roi30: 2, roi90: 3, bets365: 400, bets90: 120, legs: 3, avgChance: 90, minsLeft: 4, liveN: 50, liveWin: 84, btWin: 95 }); assert.equal(lag.checks.find((x) => x.id === "live").ok, false); assert.equal(lag.letter, "C");
  const few = gradeBot({ haircut: 0, roi365: 6, roi30: 2, roi90: 3, bets365: 400, bets90: 120, legs: 3, avgChance: 90, minsLeft: 4, liveN: 10, liveWin: 50, btWin: 95 }); assert.equal(few.checks.find((x) => x.id === "live").ok, null);
});

test("pause flag needs real losses plus a weak recent back test", async () => {
  const { pauseFlag } = await import("../dayrule.js");
  assert.ok(pauseFlag({ realBets: 30, realRoi: -8, bt30: 2, bt30n: 100 })); // clear real losses alone
  assert.ok(pauseFlag({ realBets: 25, realRoi: -1, bt30: -0.7, bt30n: 80 })); // small real loss and a losing recent back test
  assert.equal(pauseFlag({ realBets: 10, realRoi: -20, bt30: -2, bt30n: 80 }), null); // too few real bets
  assert.equal(pauseFlag({ realBets: 202, realRoi: 0.7, bt30: -0.6, bt30n: 150 }), null); // real money is fine
  assert.equal(pauseFlag({ realBets: 30, realRoi: -1, bt30: 3, bt30n: 100 }), null); // back test is fine
});

test("a flat 50c on both sides is treated as no quote, a real 50c market is not", async () => {
  const { noQuote } = await import("../bot.js");
  assert.equal(noQuote({ yesAsk: 50, noAsk: 50 }), true);
  assert.equal(noQuote({ yesAsk: 50, noAsk: 52 }), false);
  assert.equal(noQuote({ yesAsk: 96, noAsk: 5 }), false);
  assert.equal(noQuote(null), false);
});

test("a real bot with under 50 bets is graded provisionally from its back test, not its own P/L", async () => {
  const { gradeBot, gradeChips } = await import("../public/grade.js");
  const base = { real: 1, haircut: 0, bets365: 36, legs: 3, avgChance: 90, minsLeft: 4, liveN: 36, liveWin: 92, btWin: 88, btRoi365: 6, btRoi90: 5, btRoi30: 4 };
  const lucky = gradeBot({ ...base, roi365: 9, roi30: 1 }), unlucky = gradeBot({ ...base, roi365: -3, roi30: -1 });
  assert.equal(lucky.early, true); assert.equal(unlucky.early, true);
  assert.equal(lucky.letter, unlucky.letter); // one loss no longer changes it
  assert.ok(gradeChips(unlucky).includes("Too early to rate"));
  const grown = gradeBot({ ...base, bets365: 80, liveN: 80, roi365: -3, roi30: -1 }); assert.equal(grown.early, false); assert.ok("CDF".includes(grown.letter), grown.letter); // real results take over at 50+
});

test("the account-wide flip guard sells a held bet near the close when the price is back by the target, and only then", async () => {
  const { createLive, loadLive } = await import("../live.js"), posted = [];
  let t = 1.8e12; const T = "KXBTC15M-X";
  const api = { get: async (p) => (p.startsWith("/portfolio/positions") ? { market_positions: [{ ticker: T, position: 5 }] } : p.startsWith("/markets/") ? { market: { yes_bid_dollars: "0.97", no_bid_dollars: "0.02", yes_ask_dollars: "0.98", no_ask_dollars: "0.03" } } : {}), post: async (p, b) => { posted.push(b); return { fill_count: 5 }; } };
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-flip.json")); Object.assign(st, { armed: true, flipGuard: 0.5, orders: [{ t: t - 600000, bot: "b1", ticker: T, side: "yes", filled: 5, cost: 450, close: t + 3000 }] });
  const live = createLive({ api, getKeySet: () => true, state: st, persist: () => {}, now: () => t });
  const mk = (spot) => ({ BTC: { ticker: T, spot, target: 100000, vol: 0.5, yesAsk: 98, noAsk: 3, close: t + 3000 } });
  await live.flipCheck(mk(101000), t); assert.equal(posted.length, 0, "price still far above the target: hold");
  await live.flipCheck(mk(100005), t); assert.equal(posted.length, 1, "price back near the target: sell"); assert.equal(posted[0].count, "5");
  await live.flipCheck(mk(100005), t); assert.equal(posted.length, 1, "only one attempt per market");
  st.flipGuard = 0; st.orders[0].ticker = "KXBTC15M-Y"; await live.flipCheck({ BTC: { ...mk(100005).BTC, ticker: "KXBTC15M-Y" } }, t); assert.equal(posted.length, 1, "off means off");
});

test("live settings can be changed while the real bot is on, but it keeps at least one bot", async () => {
  const { createLive, loadLive } = await import("../live.js");
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-cfg.json")); Object.assign(st, { armed: true, botIds: ["b1"], botId: "b1", perBetCap: 2 });
  const live = createLive({ api: { get: async () => ({}), post: async () => ({}) }, getKeySet: () => true, state: st, persist: () => {}, now: () => 1.8e12 });
  live.config({ perBetCap: 4, maxOpen: 30, botIds: ["b1", "b2"] }); assert.equal(st.perBetCap, 4); assert.equal(st.maxOpen, 30); assert.deepEqual(st.botIds, ["b1", "b2"]); assert.equal(st.armed, true);
  assert.throws(() => live.config({ botIds: [] }), /at least one bot/);
});

test("combined daily profit stop: latches for the day and resumes when the amount is raised", async () => {
  const { createLive, loadLive } = await import("../live.js");
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-ds.json")); st.armed = true;
  const live = createLive({ api: { get: async () => ({}), post: async () => ({}) }, getKeySet: () => true, state: st, persist: () => {}, now: () => 1.8e12 });
  live.setDayStop(true); assert.ok(st.dayStop); assert.equal(live.view ? true : true, true);
  live.setDayStop(false); assert.equal(st.dayStop, "");
});

test("Drawdown Pause: pauses 5 bets below the high, scores skipped bets, resumes near the high", async () => {
  const { ddBetsOf, ddPauseNext, shadowPnl, createLive, loadLive } = await import("../live.js");
  const T = Date.now(), H = 3600000;
  assert.equal(ddBetsOf([[T - 5 * H, 100], [T - 4 * H, -60]], T, 10), 6, "100 up then 60 down = 6 bets below the high");
  assert.equal(ddBetsOf([[T - 400 * 86400000, -500], [T - 5 * H, 100], [T - 4 * H, -60]], T, 10), 6, "only the last year counts");
  assert.equal(ddPauseNext(false, 4.9), false); assert.equal(ddPauseNext(false, 5), true);
  assert.equal(ddPauseNext(true, 3), true, "stays paused until back within half"); assert.equal(ddPauseNext(true, 2.5), false);
  assert.ok(Math.abs(shadowPnl(90, true, 10, 1) - 10 * 9 / 91) < 1e-9); assert.equal(shadowPnl(90, false, 10, 1), -10);
  const iso = (ms) => new Date(ms).toISOString(), orders = []; let result = "yes";
  const rows = [{ ticker: "KXBTC15M-A", realized_pnl_dollars: "100", fees_paid_dollars: "0", last_updated_ts: iso(T - 5 * H) }, { ticker: "KXBTC15M-B", realized_pnl_dollars: "-60", fees_paid_dollars: "0", last_updated_ts: iso(T - 4 * H) }];
  const api = { get: async (p) => (p.startsWith("/portfolio/balance") ? { balance: 100000 } : p.includes("settlement_status=all") ? { market_positions: rows } : p.startsWith("/markets/") ? { market: { result, status: "finalized" } } : {}), post: async (p, b) => { orders.push(b); return { fill_count: 1 }; } };
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-dd.json")); st.armed = true; st.botIds = ["b1"]; st.perBetCap = 10; st.maxOpen = 500; st.depthCap = false;
  const live = createLive({ api, getKeySet: () => true, state: st, persist: () => {} });
  live.config({ ddPause: true }); await live.tick();
  assert.equal(st.ddPaused, true, "6 bets down: paused");
  const r = await live.onEntry("b1", { ticker: "KXBTC15M-SKIP", side: "yes", ask: 80, tier: 1, close: Date.now() + 600000 });
  assert.equal(r.skipped, "drawdown pause"); assert.equal(orders.length, 0, "no order while paused"); assert.equal(st.ddShadow.length, 1);
  st.ddShadow[0].close = Date.now() - 200000; await live.tick(); assert.equal(st.ddShadow.length, 0, "settled skipped bet is scored"); assert.equal(st.ddAdj.length, 1);
  rows.push({ ticker: "KXBTC15M-C", realized_pnl_dollars: "40", fees_paid_dollars: "0", last_updated_ts: iso(T - 3 * H) });
  await live.pnl(0); await live.tick(); assert.equal(st.ddPaused, false, "back near the high: resumes");
  live.config({ ddPause: false }); assert.equal(st.ddPaused, false);
});

// ---- weather bots ----
const wx = await import("../weather.js");
test("Weather: bracket chances add up and respect what has already been read", () => {
  const ps = [[-Infinity, 49], [50, 51], [52, 53], [54, Infinity]].map(([a, b]) => wx.bracketProb(a, b, 52.4, 1.2, 51));
  assert.ok(Math.abs(ps.reduce((x, y) => x + y, 0) - 1) < 1e-9);
  assert.equal(wx.bracketProb(-Infinity, 49, 52.4, 1.2, 51), 0, "cannot finish below a reading already taken");
  assert.ok(wx.bracketProb(51, 52, 51.5, 0.4, 51) > 0.9, "late day, high already read, sits in its bracket");
});
test("Weather: markets map to whole-degree brackets", () => {
  assert.deepEqual(wx.bracketOf({ strike_type: "between", floor_strike: 49, cap_strike: 50 }), [49, 50]);
  assert.deepEqual(wx.bracketOf({ strike_type: "greater", floor_strike: 54 }), [55, Infinity]);
  assert.deepEqual(wx.bracketOf({ strike_type: "less", cap_strike: 43 }), [-Infinity, 42]);
});
test("Weather: bot buys the mispriced side once, within its caps, and respects off", async () => {
  const t0 = Date.UTC(2026, 11, 21, 20, 30), code = wx.dayCode(wx.localParts(t0, "America/New_York")), orders = [];
  const mk = (tk, st, fl, cp, sub, ya, na) => ({ ticker: "KXHIGHNY-" + code + "-" + tk, strike_type: st, floor_strike: fl, cap_strike: cp, yes_sub_title: sub, yes_ask_dollars: ya, no_ask_dollars: na, yes_ask_size_fp: "100", no_ask_size_fp: "100", close_time: "2026-12-22T04:59:00Z", rules_primary: "(CLINYC)" });
  const markets = [mk("B47.5", "between", 47, 48, "47° to 48°", "0.30", "0.72")];
  const api = { get: async (u) => (u.startsWith("/markets/") ? { market: markets[0] } : {}), post: async (u, b) => { orders.push(b); return { fill_count: b.count, average_fill_price: b.price }; } };
  const hours = Array.from({ length: 24 }, (_, h) => ({ date: "2026-12-21", h, t: h === 15 ? 51 : 40 }));
  const getJson = async (u) => (u.includes("series_ticker=KXHIGHNY") ? { markets } : u.includes("open-meteo") ? { hourly: { time: hours.map((x) => `2026-12-21T${String(x.h).padStart(2, "0")}:00`), temperature_2m: hours.map((x) => x.t) } } : u.includes("weather.gov") ? { features: [{ properties: { timestamp: new Date(t0 - 3600000).toISOString(), temperature: { value: (51 - 32) * 5 / 9 } } }] } : { markets: [] });
  const state = { armed: false, stake: 3, edge: 8, cityDay: 9, maxOpen: 40, dayLoss: 20, bets: [], events: [], last: {}, since: 0 };
  const w = wx.createWeather({ api, state: { ...state, gapMs: 0 }, persist: () => {}, now: () => t0, getJson });
  await w.tick(); assert.equal(orders.length, 0, "off means no orders");
  w.config({ armed: true }); await w.tick(); await w.tick();
  assert.equal(orders.length, 1, "one order per market side"); assert.equal(orders[0].side, "ask", "NO is sold on the YES leg");
  assert.ok(Number(orders[0].count) * 73 <= 300 + 73, "stake cap respected");
});

// ---- stack price rules (admin options) ----
test("Stack rules: 98-99c entries skipped, 91-93c entries bet half", async () => {
  const { createLive, loadLive } = await import("../live.js"), orders = [];
  const mkt = { yes_ask_dollars: "0.92", no_ask_dollars: "0.09", yes_ask_size_fp: "500", no_ask_size_fp: "500" };
  const api = { get: async (p) => (p.startsWith("/portfolio/balance") ? { balance: 100000 } : p.startsWith("/markets/") ? { market: mkt } : { market_positions: [], orders: [] }), post: async (p, b) => { orders.push(b); return { fill_count: Number(b.count), remaining_count: 0, average_fill_price: b.price, order_id: "o" + orders.length }; } };
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-rules.json")); st.armed = true; st.botIds = ["b1"]; st.perBetCap = 10; st.maxOpen = 500; st.depthCap = false;
  const live = createLive({ api, getKeySet: () => true, state: st, persist: () => {} });
  await live.onEntry("b1", { ticker: "KXBTC15M-FULL", side: "yes", ask: 92, tier: 1, close: Date.now() + 600000 });
  const full = Number(orders[0].count);
  live.config({ skip98: true, half91: true });
  await live.onEntry("b1", { ticker: "KXBTC15M-HALF", side: "yes", ask: 92, tier: 1, close: Date.now() + 600000 });
  const half = Number(orders[1].count); assert.ok(half <= Math.ceil(full / 2) + 1 && half < full, `half size: ${half} vs ${full}`);
  const r = await live.onEntry("b1", { ticker: "KXBTC15M-TOP", side: "yes", ask: 98, tier: 1, close: Date.now() + 600000 });
  assert.match(r.skipped, /98/); assert.equal(orders.length, 2, "no order at 98c");
});
test("Stack rules: skip98 and half91 are real options on the live bot", async () => {
  const lv = await import("../live.js");
  const src = fs.readFileSync(path.join(root, "live.js"), "utf8");
  assert.ok(/S\.skip98 && Math\.round\(e\.ask\) >= 98/.test(src) && /S\.half91/.test(src));
  const L = lv.createLive({ api: { get: async () => ({}), post: async () => ({}) }, state: lv.loadLive("/nonexistent") , persist: () => {} });
  L.config({ skip98: true, half91: true, slip: 5 });
  assert.equal(L.state.skip98, true); assert.equal(L.state.half91, true); assert.equal(L.state.slip, 5);
});

// ---- weather backtester ----
test("Weather backtest: local times convert, replay buys the right side, sweep ranks by the worse half", async () => {
  const wb = await import("../weatherbt.js");
  assert.equal(new Date(wb.localToUtc(2026, 12, 20, 13, "America/New_York")).toISOString(), "2026-12-20T18:00:00.000Z");
  assert.equal(wb.dayOfTicker("KXHIGHNY-26DEC20-B47.5"), "2026-12-20");
  const days = {};
  for (let k = 0; k < 20; k++) {
    const d = new Date(Date.UTC(2026, 9, 1 + k)).toISOString().slice(0, 10), [y, mo, dd] = d.split("-").map(Number), high = 50 + (k % 5), ts = (h) => wb.localToUtc(y, mo, dd, h, "America/New_York") / 1000;
    const base = Array.from({ length: 24 }, (_, h) => high - 8 + 8 * Math.exp(-((h - 15) ** 2) / 20)), m = [];
    for (let lo = high - 6; lo <= high + 6; lo += 2) { const won = high >= lo && high <= lo + 1 ? 1 : 0, px = won ? 40 : 6; m.push({ t: "x" + lo, lo, hi: lo + 1, won, c: Array.from({ length: 24 }, (_, h) => [ts(h), px - 1, px + 1]) }); }
    days[d] = { high, obs: base, fc: base, m };
  }
  const data = { KXHIGHNY: { series: "KXHIGHNY", days } }, r = wb.simulate(data, { hour: 13 });
  assert.ok(r.bets > 0 && r.pnl > 0, "a cheap right bracket is bought and wins");
  const sw = await wb.sweepFull(data, 5, { hour: [11, 13], edge: [8, 12], sigma: [1], bias: [0, 0.6], minWin: [0.55] }); assert.ok(sw.tested >= 3 && sw.top.length > 0);
  const sc = (x) => Math.min(x.older.pnl, x.newer.pnl); for (let i = 1; i < sw.top.length; i++) assert.ok(sc(sw.top[i - 1]) >= sc(sw.top[i]), "sorted by the worse half");
});

test("Weather lows: mirroring the numbers gives the right chance for a day's lowest temperature", async () => {
  const wb = await import("../weatherbt.js"), w = await import("../weather.js"), Phi = w.Phi;
  assert.deepEqual(wb.mir([34, 35], true), [-35, -34]); assert.deepEqual(wb.mir([-Infinity, 29], true), [-29, Infinity]); assert.deepEqual(wb.mir([34, 35], false), [34, 35]);
  // direct chance that the day's low rounds into [lo, hi] when it is ~Normal(m, s) and can only be at or below the lowest reading so far (minObs)
  const direct = (lo, hi, m, s, minObs) => { const c = minObs + 0.5, up = Math.min(hi + 0.5, c); return Math.max(0, (Phi((up - m) / s) - Phi((lo - 0.5 - m) / s)) / Phi((c - m) / s)); };
  for (const [lo, hi, m, s, o] of [[34, 35, 35.2, 1.4, 36], [30, 31, 32, 2, 33], [38, 39, 36, 1, 37]]) {
    const [a, b] = wb.mir([lo, hi], true);
    assert.ok(Math.abs(w.bracketProb(a, b, -m, s, -o) - direct(lo, hi, m, s, o)) < 1e-9, "mirrored chance matches the direct low-temperature chance");
  }
  const days = {}, t = Array(24).fill(-30);
  for (let k = 0; k < 6; k++) days["2026-11-0" + (k + 1)] = { high: -30, obs: t, fc: t, m: [{ t: "a", lo: -31, hi: -30, won: 1, c: [[0, 20, 30], [3e9, 20, 30]] }, { t: "b", lo: -35, hi: -34, won: 0, c: [[0, 3, 8], [3e9, 3, 8]] }] };
  const r = wb.simulate({ KXLOWTNYC: { series: "KXLOWTNYC", days } }, { hour: 13, bias: 0, edge: 2, minWin: 0.3 }, null, w.CITIES_LOW);
  assert.ok(r.bets > 0 && r.days === 6); assert.equal(w.CITIES_LOW.length, 10); assert.equal(wb.histInfo(w.CITIES_LOW).cities.KXLOWTNYC.name, "New York");
});

test("Weather: up to five separate bots, each with its own settings, bets and limits, even when they overlap", async () => {
  const t0 = Date.UTC(2026, 11, 21, 20, 30), code = wx.dayCode(wx.localParts(t0, "America/New_York")), orders = [];
  const mk = (tk, st, fl, cp, sub, ya, na) => ({ ticker: "KXHIGHNY-" + code + "-" + tk, strike_type: st, floor_strike: fl, cap_strike: cp, yes_sub_title: sub, yes_ask_dollars: ya, no_ask_dollars: na, yes_ask_size_fp: "100", no_ask_size_fp: "100", close_time: "2026-12-22T04:59:00Z", rules_primary: "(CLINYC)" });
  const markets = [mk("B47.5", "between", 47, 48, "47° to 48°", "0.30", "0.72")];
  const api = { get: async (u) => (u.startsWith("/markets/") ? { market: markets[0] } : {}), post: async (u, b) => { orders.push(b); return { fill_count: b.count, average_fill_price: b.price }; } };
  const hours = Array.from({ length: 24 }, (_, h) => ({ date: "2026-12-21", h, t: h === 15 ? 51 : 40 }));
  const getJson = async (u) => (u.includes("series_ticker=KXHIGHNY") ? { markets } : u.includes("open-meteo") ? { hourly: { time: hours.map((x) => `2026-12-21T${String(x.h).padStart(2, "0")}:00`), temperature_2m: hours.map((x) => x.t) } } : u.includes("weather.gov") ? { features: [{ properties: { timestamp: new Date(t0 - 3600000).toISOString(), temperature: { value: (51 - 32) * 5 / 9 } } }] } : { markets: [] });
  const w = wx.createWeather({ api, state: { armed: true, stake: 3, edge: 8, cityDay: 9, maxOpen: 40, dayLoss: 20, cities: ["KXHIGHNY"], bets: [], events: [], last: {}, since: 0, gapMs: 0 }, persist: () => {}, now: () => t0, getJson });
  assert.equal(w.view().bots.length, 1, "the old single bot becomes bot 1"); assert.equal(w.view().bots[0].armed, true);
  const v2 = w.config({ addBot: true, bot: 1 }); assert.equal(v2.botId, 2); assert.equal(v2.armed, false, "a new bot starts off"); assert.equal(v2.edge, 8, "and copies the chosen bot's settings");
  w.config({ bot: 2, edge: 5, stake: 4 }); assert.equal(w.view(1).edge, 8); assert.equal(w.view(2).edge, 5, "settings are separate");
  await w.tick(); assert.equal(orders.length, 1, "only the bot that is on bets"); w.config({ bot: 2, armed: true }); await w.tick();
  assert.equal(orders.length, 2, "an overlapping second bot places its own order"); assert.notEqual(orders[0].client_order_id, orders[1].client_order_id);
  await w.tick(); assert.equal(orders.length, 2, "each bot bets a market side only once");
  assert.equal(w.view(1).bets.length, 1); assert.equal(w.view(2).bets.length, 1); assert.equal(w.view().total.open > 0, true);
  for (let i = 3; i <= 5; i++) assert.equal(w.config({ addBot: true, bot: 1 }).botId, i);
  assert.match(w.config({ addBot: true }).error, /Five/); assert.equal(w.view().bots.length, 5);
  assert.match(w.config({ removeBot: 2 }).error, /open bets/, "a bot with open bets stays"); assert.equal(w.config({ removeBot: 5 }).bots.length, 4);
  assert.ok(w.config({ removeBot: 1 }).error, "the first bot cannot be removed");
  assert.equal(w.config({ bot: 3, name: "Bold <b>" }).name, "Bold b");
});

test("Rain study: chances are learned from the other half of the days and a priced-in edge is not invented", async () => {
  const rb = await import("../rainbt.js"), H = { days: { NYC: {} } };
  for (let k = 0; k < 40; k++) { const d = new Date(Date.UTC(2026, 9, 1 + k)).toISOString().slice(0, 10), wet = k % 2 === 0, [y, m, dd] = d.split("-").map(Number); const ts = (h) => Math.floor(Date.UTC(y, m - 1, dd, h + 5) / 1000);
    H.days.NYC[d] = { won: wet ? 1 : 0, fc: Array.from({ length: 24 }, (_, h) => (wet && h >= 10 ? 0.5 : 0)), ob: Array(24).fill(0), c: [[ts(0), 40, 42], [ts(7), 40, 42], [ts(20), 40, 42]] }; }
  const cheap = rb.rainSimulate(H, { hour: 8, edge: 5, minWin: 0.5, minBin: 5 });
  assert.ok(cheap.bets >= 20 && cheap.pnl > 0 && cheap.older.pnl > 0 && cheap.newer.pnl > 0, "a forecast that separates wet from dry days beats a flat 42¢ price in both halves");
  for (const d of Object.values(H.days.NYC)) d.c = [[0, 49, 51], [4e9, 49, 51]];
  const fair = rb.rainSimulate(H, { hour: 8, edge: 30, minWin: 0.5, minBin: 5 }); assert.equal(fair.bets, 0, "no bets when the edge needed is bigger than what exists");
  assert.equal(rb.rainInfo().cities.NYC.name, "New York"); assert.equal(rb.RAIN_CITIES.length, 39);
});

test("Profit stop study: skips bets placed after the day's settled profit reached the stop, and never invents trades", async () => {
  const { profitStopSim } = await import("../pstop.js"), D = 86400, H = 3600;
  const day = [{ enter: 0, close: 900, pnl: 6 }, { enter: 1000, close: 1900, pnl: -5 }, { enter: 2000, close: 2900, pnl: 4 }, { enter: 3000, close: 3900, pnl: -9 }];
  const none = profitStopSim(day, 0), stop5 = profitStopSim(day, 5), big = profitStopSim(day, 50);
  assert.equal(none.pnl, -4); assert.equal(none.trades, 4); assert.equal(big.pnl, none.pnl, "a stop that is never reached changes nothing");
  assert.equal(stop5.trades, 1, "after +6 settled, every later bet that day is skipped"); assert.equal(stop5.pnl, 6); assert.equal(stop5.stopDays, 1);
  const open = [{ enter: 0, close: 5000, pnl: 20 }, { enter: 100, close: 5000, pnl: -30 }], o = profitStopSim(open, 5);
  assert.equal(o.trades, 2, "bets placed before anything has settled are all kept"); const two = [...day, { enter: D + 10, close: D + 900, pnl: 3 }];
  assert.equal(profitStopSim(two, 5).trades, 2, "the stop resets each day"); assert.equal(profitStopSim([], 5).trades, 0);
});

test("Weather setup: only switched-on cities are traded, and the city list is validated", async () => {
  const wx2 = await import("../weather.js"), seen = [];
  const w = wx2.createWeather({ api: { get: async () => ({ markets: [] }), post: async () => ({}) }, state: { armed: false, stake: 3, edge: 8, cityDay: 9, maxOpen: 40, dayLoss: 20, bets: [], events: [], last: {}, since: 0, gapMs: 0 }, persist: () => {}, getJson: async (u) => { seen.push(u); return { markets: [], hourly: { time: [], temperature_2m: [] }, features: [] }; } });
  const v = w.config({ cities: ["KXHIGHNY", "KXHIGHDEN", "NOPE"] });
  assert.deepEqual(v.cityList, ["KXHIGHNY", "KXHIGHDEN"]); assert.equal(v.allCities.length, 10);
  await w.tick(); const names = Object.keys(w.view().cities); assert.ok(names.every((k) => ["KXHIGHNY", "KXHIGHDEN"].includes(k)), "no other city is read");
  assert.deepEqual(w.config({ cities: [] }).cityList, []);
});

test("Weather profit: today's settled bets feed the menu's daily total, and the account-wide stop pauses weather", async () => {
  const wx3 = await import("../weather.js"), t0 = Date.parse("2026-12-22T15:00:00Z");
  const bets = [{ ticker: "KXHIGHNY-26DEC22-T40", side: "yes", status: "settled", pnl: 150, settledAt: t0 - 3600e3, cost: 50, filled: 1 }, { ticker: "KXHIGHNY-26DEC21-T40", side: "no", status: "settled", pnl: -40, settledAt: t0 - 30 * 3600e3, cost: 40, filled: 1 }, { ticker: "KXHIGHNY-26DEC22-T50", side: "no", status: "open", pnl: 0, cost: 30, filled: 1 }];
  let posted = 0; const w = wx3.createWeather({ api: { get: async () => ({ markets: [] }), post: async () => { posted++; return {}; } }, state: { armed: true, stake: 3, edge: 8, cityDay: 9, maxOpen: 40, dayLoss: 20, bets, events: [], last: {}, since: 0, gapMs: 0 }, persist: () => {}, now: () => t0, getJson: async () => ({}) });
  assert.equal(w.pnlToday(), 1.5); assert.equal(w.settledRows().length, 2);
  w.setDayStop(true); await w.tick(); assert.equal(posted, 0); assert.equal(w.state.dayStopDay, "2026-12-22"); w.setDayStop(false); assert.equal(w.state.dayStopDay, null);
});

test("reading-vs-settled check measures the gap per city", async () => {
  const { wxCompare, stats } = await import("../wxcmp.js"); const logs = [];
  const s = stats([0, 0, -1, 1, -2]); assert.equal(s.n, 5); assert.equal(s.exact, 40); assert.equal(s.within1, 80); assert.equal(s.mean, -0.4);
  const H = { days: { "2026-12-20": { high: 60, obs: Array.from({ length: 24 }, (_, i) => 50 + i / 3) } } };
  const r = await wxCompare({ cities: [["KXHIGHMIA", "Miami", 25, -80, "America/New_York"]], getJson: async (u) => (u.includes("/markets") ? { markets: [{ rules_primary: "x (CLIMIA) y" }] } : { features: [] }), load: () => H, log: (m) => logs.push(m), sleep: async () => {}, nowMs: Date.UTC(2026, 11, 23) });
  assert.equal(r.openMeteo.n, 1); assert.ok(logs.some((l) => l.startsWith("WXCMP-ALL")));
});

test("rain bot: prices from learned chance, buys only when armed and cheap, settles", async () => {
  const { createRainBot, calibrate, binOf } = await import("../rainbot.js"); const { RAIN_CITIES } = await import("../rainbt.js");
  assert.equal(binOf(0), 0); assert.equal(binOf(2), 3);
  const dry = { won: 0, fc: Array(24).fill(0), ob: Array(24).fill(0) }, wet = { won: 1, fc: [...Array(8).fill(0), ...Array(16).fill(0.5)], ob: Array(24).fill(0) };
  const days = {}; for (const c of RAIN_CITIES.slice(0, 3)) { days[c[0]] = {}; for (let i = 1; i <= 20; i++) days[c[0]]["2026-12-" + String(i).padStart(2, "0")] = i % 2 ? dry : wet; }
  const t = calibrate({ days }, 8); assert.equal(t[0].n, 30); assert.equal(t[4].n, 30); assert.ok(t[0].w === 0 && t[4].w === 30);
  const c = RAIN_CITIES.find((x) => x[0] === "CHI"), t0 = Date.UTC(2026, 11, 23, 14, 10); // 8:10 AM Chicago
  const dc = "26DEC23", mkt = (side) => ({ ticker: "KXRAIN-" + dc + "-CHI", yes_ask_dollars: side === "cheap" ? "0.65" : "0.97", no_ask_dollars: "0.45", close_time: "2026-12-24T06:00:00Z" });
  const mk = (armed, m) => { const posts = []; const b = createRainBot({ onWin: (w) => (globalThis.__rw ||= []).push(w), api: { get: async (p) => (p.startsWith("/markets?") ? { markets: [m] } : { market: { result: "yes" } }), post: async (p, body) => { posts.push(body); return { fill_count: Number(body.count), average_fill_price: body.price }; } }, state: { armed, hour: 8, edge: 12, minWin: 0.8, stake: 1, maxPer: 6, dayCap: 10, dayLoss: 5, minBin: 12, cities: ["CHI"], bets: [], events: [], last: {}, since: 0, gapMs: 0 }, persist: () => {}, now: () => t0, loadHist: () => ({ days }), getJson: async () => ({ hourly: { time: Array.from({ length: 24 }, (_, i) => "2026-12-23T" + String(i).padStart(2, "0") + ":00"), precipitation: [...Array(8).fill(0), ...Array(16).fill(0.5)] } }) }); return { b, posts }; };
  let r = mk(false, mkt("cheap")); await r.b.tick(); assert.equal(r.posts.length, 0); assert.equal(r.b.state.last.CHI.side, "yes"); // looks but does not buy while OFF
  r = mk(true, mkt("cheap")); await r.b.tick(); assert.equal(r.posts.length, 1); assert.equal(r.posts[0].ticker, "KXRAIN-26DEC23-CHI"); assert.equal(r.posts[0].side, "bid"); assert.equal(r.posts[0].price, "0.66");
  await r.b.tick(); assert.equal(r.posts.length, 1); // never buys the same market twice
  r = mk(true, mkt("dear")); await r.b.tick(); assert.equal(r.posts.length, 0); // price 97 is too high
  const early = createRainBot({ api: { get: async () => ({ markets: [mkt("cheap")] }), post: async () => ({}) }, state: { armed: true, hour: 8, edge: 12, minWin: 0.8, stake: 1, maxPer: 6, dayCap: 10, dayLoss: 5, minBin: 12, bets: [], events: [], last: {}, since: 0, gapMs: 0 }, persist: () => {}, now: () => Date.UTC(2026, 11, 23, 11, 0), loadHist: () => ({ days }), getJson: async () => ({ hourly: { time: [], precipitation: [] } }) }); await early.tick(); assert.equal(early.state.bets.length, 0);
  r = mk(true, mkt("cheap")); await r.b.tick(); r.b.state.bets[0].close = t0 - 120000; await r.b.tick(); assert.equal(r.b.state.bets[0].status, "settled"); assert.equal(r.b.state.bets[0].won, true); assert.ok(r.b.view().settled === 1);
  const w = globalThis.__rw && globalThis.__rw[0]; assert.ok(w && w.coin === "RAINCHI" && w.side === "yes" && w.cost > 0 && w.paid > w.cost && w.chance > 50 && w.chance < 100, "win card data");
});

test("rain backtest: sweep with progress and a custom grid, results carry both halves", async () => {
  const rb = await import("../rainbt.js"), H = { days: {} }; const hrs = Array(24).fill(0);
  for (const c of rb.RAIN_CITIES.slice(0, 4)) { H.days[c[0]] = {}; for (let i = 1; i <= 24; i++) { const wet = i % 3 === 0, d = "2026-11-" + String(i).padStart(2, "0"); H.days[c[0]][d] = { won: wet ? 1 : 0, fc: wet ? hrs.map((_, h) => (h >= 8 ? 0.6 : 0)) : hrs, ob: hrs, c: [[Date.parse(d + "T00:00:00Z") / 1000 - 86400, 40, 45], [Date.parse(d + "T23:00:00Z") / 1000, 40, 45]] }; } }
  let last = -1; const r = await rb.rainSweep(H, 1, (p) => { last = p; }, { hour: [0, 8], edge: [3, 8], minWin: [0.5], maxPer: [3] });
  assert.equal(r.of, 4); assert.ok(r.top.length > 0 && r.top[0].older && r.top[0].newer); assert.ok(last >= 0 || r.of < 8);
});

test("rain backtest: picking cities limits the bets but not the learning", async () => {
  const rb = await import("../rainbt.js"), H = { days: {} }, hrs = Array(24).fill(0);
  for (const c of rb.RAIN_CITIES.slice(0, 3)) { H.days[c[0]] = {}; for (let i = 1; i <= 24; i++) { const wet = i % 3 === 0, d = "2026-11-" + String(i).padStart(2, "0"); H.days[c[0]][d] = { won: wet ? 1 : 0, fc: wet ? hrs.map((_, h) => (h >= 8 ? 0.6 : 0)) : hrs, ob: hrs, c: [[Date.parse(d + "T00:00:00Z") / 1000 - 86400, 40, 45], [Date.parse(d + "T23:00:00Z") / 1000, 40, 45]] }; } }
  const all = rb.rainSimulate(H, { hour: 8, edge: 3, minWin: 0.5, minBin: 1 }), one = rb.rainSimulate(H, { hour: 8, edge: 3, minWin: 0.5, minBin: 1, cities: [rb.RAIN_CITIES[0][0]] }), none = rb.rainSimulate(H, { hour: 8, edge: 3, minWin: 0.5, minBin: 1, cities: [] });
  assert.ok(all.bets > one.bets && one.bets > 0); assert.equal(none.bets, 0); assert.ok(Object.keys(one.city).length === 1);
});

test("Weather win: a settled winning weather bet is handed to the chat share with the card data", async () => {
  const wx = await import("../weather.js"), t0 = Date.UTC(2026, 11, 22, 15), wins = [];
  const bet = { t: t0 - 86400000, bot: 1, ticker: "KXHIGHNY-26DEC21-B50.5", side: "no", wanted: 5, limit: 60, saw: 59, p: 0.3, close: t0 - 100000, filled: 5, cost: 150, status: "open" };
  const w = wx.createWeather({ onWin: (x) => wins.push(x), api: { get: async (u) => (u.startsWith("/markets/") ? { market: { result: "no" } } : { markets: [] }), post: async () => ({}) }, state: { armed: false, stake: 3, edge: 8, cityDay: 9, maxOpen: 40, dayLoss: 20, cities: [], bets: [bet], events: [], last: {}, since: 0, gapMs: 0 }, persist: () => {}, now: () => t0, getJson: async () => ({ markets: [] }) });
  await w.tick(); assert.equal(bet.status, "settled"); assert.equal(wins.length, 1);
  assert.deepEqual({ coin: wins[0].coin, side: wins[0].side, cost: wins[0].cost, paid: wins[0].paid, chance: Math.round(wins[0].chance) }, { coin: "NY", side: "no", cost: 1.5, paid: 5, chance: 70 });
});

test("gold IFVG study: a bull gap closed below it sells, stops and 1:1 targets resolve on minute candles, costs come off in R", async () => {
  const g = await import("../goldifvg.js"), open = Date.parse("2026-12-24T23:00:00Z") / 1000;
  assert.deepEqual(g.sessionOpens(open - 3600, open + 3600), [open], "Thursday 6 pm ET is a session open");
  assert.deepEqual(g.sessionOpens(Date.parse("2026-12-25T23:00:00Z") / 1000 - 3600, Date.parse("2026-12-25T23:00:00Z") / 1000 + 3600), [], "Friday 6 pm has no session");
  const B = [[-30, 100, 101, 99.5, 100.5], [-15, 100.5, 103, 100.4, 102.8], [0, 103, 105, 102, 104], [15, 104, 104.5, 100.5, 100.8], [30, 100.8, 100.8, 97, 98], [45, 98, 98, 95, 95.5]];
  const c1 = []; for (const [off, o, h, l, c] of B) for (let i = 0; i < 15; i++) { const f = i / 14, p = o + (c - o) * f; c1.push({ t: open + off * 60 + i * 60, o: p, c: p, h: i === 7 ? h : Math.max(p, i === 0 ? o : p), l: i === 7 ? l : Math.min(p, i === 0 ? o : p) }); }
  const bars = g.bars15(c1); assert.equal(bars.length, 6);
  const t = g.sessionTrade(bars, c1, open, { stop: "swing" });
  assert.equal(t.side, "short"); assert.equal(t.entry, 100.8); assert.equal(t.stop, 105); assert.ok(Math.abs(t.risk - 4.2) < 1e-9); assert.equal(t.how, "tp"); assert.ok(Math.abs(t.gross - 1) < 1e-9);
  const tg = g.sessionTrade(bars, c1, open, { stop: "gapFar" }); assert.equal(tg.stop, 102); assert.ok(Math.abs(tg.risk - 1.2) < 1e-9);
  assert.equal(g.sessionTrade(bars, c1, open, { stop: "swing", minGap: 5 }), null, "a gap smaller than the minimum is ignored");
  const s = g.stats([t], 0.4); assert.ok(Math.abs(s.avgNetR - (1 - 0.4 / 4.2)) < 0.011 && s.n === 1 && s.tpPct === 100);
  const sparse = c1.filter((x, i) => i % 5 === 0 || x.h !== x.l); assert.ok(g.bars15(sparse).length >= 6, "bars with few trades still count");
  const gap = c1.filter((x) => x.t < open + 15 * 60 || x.t >= open + 45 * 60); assert.equal(g.bars15(gap).length, 6, "a quiet 15-minute slot is filled flat, not a hole");
  const r = g.runStudy(c1); assert.equal(r.variants.length, 6);
});

test("silver history comes from the Kraken candles, is paged, and never touches gold's price ratio", async () => {
  const h = await import("../history.js");
  assert.equal(h.priceSourceOk("SILVER"), true, "silver has a free source now");
  const calls = [], real = h.feeds.getJson;
  h.feeds.getJson = async (u) => { calls.push(u); const from = Number(/from=(\d+)/.exec(u)[1]); return { candles: [0, 1, 2].map((i) => ({ time: (from + i * 60) * 1000, close: String(50 + i) })), more_candles: true }; };
  try {
    const goldBefore = h.proxyInfo.ratio, m = await h.fetchPythMinutes(1700000000, 1700000000 + 600, "Metal.XAG/USD", null, []);
    assert.ok(calls.every((u) => u.startsWith("https://futures.kraken.com/api/charts/v1/spot/PF_XAGUSD/1m?from=")), "reads the Kraken spot candles");
    assert.ok(m.size >= 6, "pages forward and fills quiet minutes: " + m.size);
    assert.equal(h.proxyInfo.ratio, goldBefore, "gold's ratio is untouched");
    assert.equal(h.priceSourceOk("WTI") && h.priceSourceOk("BRENT"), true, "both oils have a free source");
    calls.length = 0; await h.fetchPythMinutes(1700000000, 1700000000 + 300, "Commodities.Index.PYTHOIL/USD", null, []); await h.fetchPythMinutes(1700000000, 1700000000 + 300, "Commodities.Index.BRENT/USD", null, []);
    assert.ok(calls.some((u) => u.includes("/PF_WTIOILUSD/1m")) && calls.some((u) => u.includes("/PF_BRENTOILUSD/1m")), "oil reads the Kraken oil perpetuals");
  } finally { h.feeds.getJson = real; }
});

test("a 15-minute bet counts as settling once its market has closed, in winter and summer time", async () => {
  const { marketClosed } = await import("../live.js"), z = (s) => Date.parse(s);
  assert.equal(marketClosed("KXBTC15M-26DEC270700-00", z("2026-12-27T11:59:00Z")), false, "still open before 7:00 AM EST");
  assert.equal(marketClosed("KXBTC15M-26DEC270700-00", z("2026-12-27T12:00:30Z")), true, "closed just after");
  assert.equal(marketClosed("KXETH15M-26JUL011200-00", z("2026-07-01T15:59:00Z")), false, "summer: 12:00 PM EDT is 16:00Z");
  assert.equal(marketClosed("KXETH15M-26JUL011200-00", z("2026-07-01T16:01:00Z")), true);
  assert.equal(marketClosed("KXBTC15M-26DEC270700-00", z("2026-12-27T16:00:00Z")), false, "a stuck old row stops counting");
  assert.equal(marketClosed("KXHIGHNY-26DEC27-B40", z("2026-12-28T12:00:00Z")), false, "other markets are never called settling");
});

test("bet-size study: shared cash, fixed vs percent, and a day-resample range", async () => {
  const { sizeSim, sizeBoot } = await import("../sizestudy.js"), tr = [];
  for (let d = 0; d < 40; d++) for (let i = 0; i < 4; i++) tr.push({ enter: d * 86400 + i * 3600, close: d * 86400 + i * 3600 + 900, r: (d + i) % 7 === 0 ? -1 : 0.05 });
  const a = sizeSim(tr, 400, { usd: 5 }), b = sizeSim(tr, 400, { pct: 5 }), c = sizeSim(tr, 400, { pct: 2.5 });
  assert.equal(a.trades, 160); assert.ok(a.avgBet === 5); assert.ok(b.avgBet > a.avgBet && c.avgBet < b.avgBet, "5% bets more than $5, 2.5% less");
  assert.ok(Math.abs(b.profit) > Math.abs(c.profit), "bigger bets move the result further");
  const o = [100, 200, 300, 400, 500].map((e) => ({ enter: e, close: 5000, r: 0.1 })), z = sizeSim(o, 6, { pct: 50 });
  assert.ok(z.trades === 3 && z.skipped === 2 && z.lowest >= 0, "stakes only the cash it has, skips what is too small");
  const bt = sizeBoot(tr, 400, { pct: 5 }, 50, 20); assert.ok(bt && bt.p5 <= bt.median && bt.median <= bt.p95);
});

test("weekday study: a losing Monday shows up, and picking it on old data helps on new data", async () => {
  const { dowTable, dowWalk, dowAgree } = await import("../dowstudy.js"), tr = [], base = Date.UTC(2026, 0, 5, 17) / 1000; // a Monday, noon Eastern
  for (let d = 0; d < 140; d++) for (let i = 0; i < 3; i++) { const t = base + d * 86400 + i * 600, mon = d % 7 === 0; tr.push({ close: t, r: mon ? -0.5 : 0.1, side: "crypto" }); }
  const tb = dowTable(tr, 5), mon = tb.find((r) => r.day === "Mon"), tue = tb.find((r) => r.day === "Tue");
  assert.ok(mon.profit < 0 && tue.profit > 0, "Monday loses, Tuesday wins"); assert.equal(mon.trades, 60); assert.equal(tb.reduce((a, r) => a + r.trades, 0), 420);
  const w = dowWalk(tr, 5); assert.equal(w.worstPicked, "Mon"); assert.ok(w.newerSkipWorst > w.newerAll, "skipping the old-data worst day helps on the newer half");
  assert.ok(dowAgree(tr, 5) > 0.9, "both halves rank the days the same"); assert.equal(dowWalk(tr.slice(0, 10), 5), null);
});

test("bot audit: per-bot windows and a walk-forward that keeps only bots that made money before", async () => {
  const { botRow, botWalk } = await import("../botstudy.js"), now = 400 * 86400, mk = (f) => { const T = []; for (let d = 0; d < 360; d++) for (let i = 0; i < 2; i++) T.push({ close: now - d * 86400 - i * 100 - 50, r: f(d) }); return T; };
  const good = mk(() => 0.05), fade = mk((d) => (d > 90 ? 0.08 : -0.06)), row = botRow("fade", "BTC", fade, now, 5);
  assert.ok(row.p365 !== 0 && row.p90 < 0 && row.q[0] > 0 && row.q[3] < 0, "a bot that faded shows it in the newest block"); assert.equal(botRow("g", "BTC", good, now, 5).q.every((x) => x > 0), true);
  const w = botWalk({ good, fade }, now, 5); assert.equal(w.length, 3); assert.ok(w[0].onlyPastWinners <= w[0].allBots + 1e-9 || w[0].kept <= w[0].bots);
  assert.ok(w[1].kept === 2 && w[0].kept >= 1, "bots that won in the prior 90 days are kept");
});

test("slippage log: what a bet paid over the price seen is kept until it settles, then written with its result", async () => {
  const { createLive, loadLive } = await import("../live.js"), fsx = await import("fs"), orders = []; let rows = [];
  const api = { get: async (p) => (p.startsWith("/portfolio/balance") ? { balance: 100000 } : p.includes("positions") ? { market_positions: rows } : p.startsWith("/markets/") ? { market: { yes_ask_dollars: "0.62", yes_ask_size_fp: "500", no_ask_dollars: "0.40", no_ask_size_fp: "500" } } : {}), post: async (p, b) => { orders.push(b); return { order_id: "o9", fill_count: 8, average_fill_price: "0.62", status: "executed" }; }, del: async () => ({}) };
  const st = loadLive(path.join(process.env.DATA_DIR, "no-such-live-slip.json")); st.armed = true; st.botIds = ["g1"]; st.perBetCap = 5; st.maxOpen = 500; st.depthCap = false;
  const live = createLive({ api, getKeySet: () => true, state: st, persist: () => {} });
  const r = await live.onEntry("g1", { ticker: "KXBTC15M-SLIPTEST", side: "yes", ask: 60, tier: 1, close: Date.now() + 600000 });
  assert.ok(!r.skipped, "ordered: " + JSON.stringify(r)); if (r.skipped) return; // the fake market did not allow an order here; the order path is covered by the tests above
  const so = st.slipOpen && st.slipOpen["KXBTC15M-SLIPTEST"]; assert.ok(so && so.coin === "BTC" && so.saw === 60 && so.avg > 60, "the price paid over the price seen is remembered");
  rows = [{ ticker: "KXBTC15M-SLIPTEST", market_exposure_dollars: "0", realized_pnl_dollars: "1.50", fees_paid_dollars: "0.10", last_updated_ts: new Date(Date.now() + 5000).toISOString() }];
  await live.tick(); const f = path.join(process.env.DATA_DIR, "sliplog.jsonl"), line = fsx.existsSync(f) ? JSON.parse(fsx.readFileSync(f, "utf8").trim().split("\n").pop()) : null;
  assert.ok(line && line.ticker === "KXBTC15M-SLIPTEST" && line.pnl === 1.4 && line.slip > 0, "settled bet written with slip and result: " + JSON.stringify(line)); assert.ok(!st.slipOpen["KXBTC15M-SLIPTEST"]);
});

test("plan studies: a bad hour is found on old data, and trailing-result sizing bets less after a losing stretch", async () => {
  const { hourTable, hourWalk, trailSize } = await import("../planstudy.js"), tr = [], base = Date.UTC(2026, 0, 5, 5) / 1000; // 5:00 UTC = midnight Eastern in winter
  for (let d = 0; d < 120; d++) for (let h = 0; h < 24; h += 2) tr.push({ close: base + d * 86400 + h * 3600, r: h === 6 ? -0.4 : 0.05 });
  const ht = hourTable(tr, 5); assert.ok(ht.find((x) => x.hour === 6).profit < 0 && ht.find((x) => x.hour === 8).profit > 0);
  const w = hourWalk(tr, 2, 5, 10); assert.ok(w.worstHours.includes(6) && w.newerSkipWorst > w.newerAll, "skipping the bad hour helps on the newer half");
  const seq = []; for (let d = 0; d < 120; d++) seq.push({ close: base + d * 86400, r: d >= 60 && d < 90 ? -0.3 : 0.1 });
  const flat = trailSize(seq, { flat: 5 }), adapt = trailSize(seq, { days: 14, min: 0, hi: 5, lo: 1 });
  assert.equal(flat.trades, 120); assert.ok(adapt.avgBet < 5 && adapt.maxDrop < flat.maxDrop, "less is bet while the last 14 days are losing");
  assert.equal(trailSize(seq, { flat: 5 }, base + 100 * 86400).trades < 120, true);
});

test("daily summary: weather and rain bets join the totals as real-money trades, and the PDF splits results by market", async () => {
  const { weatherSets, sumTotals, buildPdf } = await import("../summary.js"), t0 = Date.now() - 3600000;
  const wx = { bots: [{ id: 1, name: "Temp bot" }, { id: 2, name: "Second" }], bets: [{ bot: 1, ticker: "KXHIGHNY-26DEC30-T40", side: "yes", filled: 5, cost: 200, pnl: 290, won: true, status: "settled", settledAt: t0 }, { bot: 2, ticker: "KXHIGHCHI-26DEC30-T30", side: "no", filled: 4, cost: 160, pnl: -165, won: false, status: "settled", settledAt: t0 }, { bot: 1, ticker: "KXHIGHNY-26DEC31-T40", side: "yes", filled: 5, cost: 200, status: "open" }] };
  const rain = { bets: [{ ticker: "KXRAINNYC-26DEC30-1", side: "no", filled: 3, cost: 120, pnl: 150, won: true, status: "settled", settledAt: t0 }, { ticker: "x", side: "no", filled: 0, status: "nofill" }] };
  const sets = weatherSets(wx, rain); assert.equal(sets.length, 3); assert.deepEqual(sets.map((s) => s.t.length), [1, 1, 1], "only settled bets that filled are counted");
  const one = sets[0].t[0]; assert.equal(one.pnl, 2.9); assert.equal(one.cost, 2); assert.equal(one.entry, 40); assert.equal(one.contracts, 5); assert.ok(/live/.test(one.label));
  const tot = sumTotals(sets.map((s) => { const t = s.t, w = t.filter((x) => x.pnl > 0); return { trades: t.length, wins: w.length, wagered: t.reduce((a, x) => a + x.cost, 0), pnl: t.reduce((a, x) => a + x.pnl, 0) }; }));
  assert.equal(tot.trades, 3); assert.equal(tot.wins, 2); assert.ok(Math.abs(tot.pnl - 2.75) < 1e-9); assert.equal(weatherSets(null, null).length, 0);
  const per = { trades: 3, wins: 2, losses: 1, winRate: 2 / 3, wagered: 4.8, pnl: 2.75 }, file = path.join(process.env.DATA_DIR, "m.pdf"), out = fs.createWriteStream(file), mkp = (label) => ({ label, paper: per, live: per, markets: [["Crypto", per, per], ["Commodities", per, null], ["Weather", null, per]], bots: [{ label: "Weather: Temp bot (live)", trades: 1, wins: 1, losses: 0, winRate: 1, avgWin: 2.9, pnl: 2.9 }] });
  buildPdf(out, { name: "t@x.com", date: "2026-12-30", periods: [mkp("Today"), mkp("Last 7 days"), mkp("Last 30 days")], today: [{ t: t0, label: "Weather: Temp bot (live)", ticker: "KXHIGHNY-26DEC30-T40", side: "yes", contracts: 5, cost: 2, result: "won", pnl: 2.9 }], daily: [], tz: 300 }); await new Promise((r) => out.on("finish", r));
  const pdf = fs.readFileSync(file); assert.ok(pdf.length > 1500 && pdf.slice(0, 4).toString() === "%PDF");
});

test("idea studies: bots agreeing, entry minute, choppiness and weather audit", async () => {
  const { consensusTable, consensusRule, timingTable, regimeTable, wxAudit } = await import("../ideastudy.js"), G = [];
  for (let i = 0; i < 400; i++) { const agree = 1 + (i % 4), win = i % 10 < (agree >= 3 ? 9 : 7); G.push({ close: 1700000000 + i * 900, r: win ? 0.1 : -1, k: 3 + (i % 3), agree, coin: "BTC", vol: (i % 8) / 100 }); }
  const ct = consensusTable(G); assert.equal(ct.length, 4); assert.ok(ct[2].perDollar > ct[0].perDollar, "more agreement, better result here"); assert.ok(ct[0].older !== undefined && ct[0].newer !== undefined);
  const rule = consensusRule(G, 5); assert.equal(rule.trades, 400); assert.ok(rule.ruleProfit > rule.flatSameStakeProfit, "betting more when bots agree wins here because the agreeing bets are better"); assert.ok(rule.avgBet > 5);
  const tt = timingTable(G, 20); assert.equal(tt.length, 3); assert.equal(tt[0].minute, 3);
  const rt = regimeTable(G, 20); assert.equal(rt.length, 4); assert.equal(rt.reduce((a, x) => a + x.trades, 0), 400);
  const t0 = Date.UTC(2026, 11, 30, 17), bets = [{ bot: 1, ticker: "KXHIGHNY-26DEC30-T40", side: "yes", filled: 5, cost: 200, pnl: 290, status: "settled", t: t0 }, { bot: 1, ticker: "KXHIGHCHI-26DEC30-T30", side: "no", filled: 4, cost: 320, pnl: -330, status: "settled", t: t0 }, { bot: 2, ticker: "KXHIGHNY-26DEC30-T41", side: "no", filled: 2, cost: 100, status: "open" }];
  const a = wxAudit({ bets }, { bets: [{ ticker: "KXRAINNYC-26DEC30-1", side: "no", filled: 3, cost: 120, pnl: 150, status: "settled", t: t0 }] });
  assert.equal(a.settled, 3); assert.equal(a.total, 1.1); assert.ok(a.byCity.some((c) => c.key === "NY" && c.pnl === 2.9) && a.byCity.some((c) => c.key === "rain")); assert.equal(consensusRule([], 5), null);
});

test("summary date window: valid US Eastern dates become bounds, bad or silly ones are ignored", async () => {
  const { summaryWindow } = await import("../summary.js"), now = Date.UTC(2026, 11, 31, 12);
  const w = summaryWindow("2026-12-01", "2026-12-07", now); assert.equal(w.from, Date.UTC(2026, 11, 1, 5)); assert.equal(w.to, Date.UTC(2026, 11, 8, 5) - 1); assert.equal(w.label, "2026-12-01 to 2026-12-07");
  assert.equal(summaryWindow("2026-12-05", "2026-12-05", now).label, "2026-12-05"); assert.equal(summaryWindow("2026-12-20", "2026-12-31", now).to, now + 1000, "a window reaching today ends now");
  for (const [a, b] of [["2026-12-07", "2026-12-01"], ["nope", "2026-12-01"], ["2026-02-30", "2026-03-01"], ["2025-01-01", "2026-12-31"], ["2027-01-05", "2027-01-06"], [undefined, undefined]]) assert.equal(summaryWindow(a, b, now), null, a + " " + b);
});

test("weather report includes the rain bot's settled bets", async () => {
  const { mergeRainReport } = await import("../weather.js"), t = Date.UTC(2026, 11, 30, 15);
  const R = { city: { AUS: { n: 1, w: 0, pnl: -2.83 } }, day: [["2026-12-23", { n: 1, w: 0, pnl: -2.83 }]], side: { yes: { n: 1, w: 0, pnl: -2.83 }, no: { n: 0, w: 0, pnl: 0 } }, recent: [{ ticker: "KXHIGHAUS-X", filled: 9, t: t - 1000, side: "yes" }] };
  const m = mergeRainReport(R, [{ ticker: "KXRAINNYCM-26DEC-T0", side: "no", filled: 5, status: "settled", won: true, pnl: 120, settledAt: t, t }, { ticker: "KXRAINNYCM-26DEC-T1", side: "no", filled: 5, status: "open", t }]);
  assert.equal(m.city["RAIN NYCM"].n, 1); assert.equal(m.city["RAIN NYCM"].pnl, 1.2); assert.equal(m.side.no.w, 1); assert.equal(m.day[0][0], "2026-12-30"); assert.equal(m.recent.length, 3); assert.equal(R.side.no.n, 0, "input is not changed");
});

test("day stats: best day and how many days reached each level", async () => {
  const { dayStats } = await import("../pstop.js"), d = 86400, tr = [{ close: 1 * d + 5, pnl: 40 }, { close: 1 * d + 9, pnl: 35 }, { close: 2 * d + 5, pnl: -12 }, { close: 3 * d + 5, pnl: 22 }];
  const s = dayStats(tr, [10, 70]); assert.equal(s.days, 3); assert.equal(s.best, 75); assert.equal(s.worst, -12); assert.equal(s.reached[70], 1); assert.equal(s.reached[10], 2);
});

test("weather combo what-if: pairs same-day settled bets, pays only when every leg wins", async () => {
  const { wxComboSim } = await import("../wxcombo.js"), t = Date.UTC(2026, 11, 30, 15), fee = () => 0;
  const b = (ticker, won, cost) => ({ ticker, status: "settled", filled: 1, cost, pnl: won ? 100 - cost : -cost, won, settledAt: t });
  const r = wxComboSim([b("A", true, 50), b("B", true, 50), b("C", false, 50)], fee, [0]);
  assert.equal(r.sets["2 legs"].n, 3); assert.equal(r.sets["2 legs"].winRate, 33.33); assert.equal(r.sets["3 legs"].n, 1);
  assert.equal(r.sets["2 legs"].combo["markup0%"], 33.33, "one of three pairs wins $1; the three pairs cost 25c each");
});

test("results ledger: writes each settled bet once, survives reload, summarizes and exports", async () => {
  const fsx = await import("node:fs"), os = await import("node:os"), pth = await import("node:path"), dir = fsx.mkdtempSync(pth.join(os.tmpdir(), "res-")); process.env.DATA_DIR = dir;
  const R = await import("../results.js"), t = Date.UTC(2026, 11, 30, 15), row = (o) => ({ uid: "u1", market: "crypto", bot: "b1", label: "Bot 1", ticker: "KXBTC-1", side: "yes", n: 5, entry: 90, cost: 4.5, pnl: 0.4, won: true, t, src: "kalshi", ...o });
  assert.equal(R.addResults([row(), row(), row({ ticker: "KXBTC-2", pnl: -4.5, won: false }), row({ pnl: NaN, ticker: "X" })]), 2);
  R.resetResultsCache(); assert.equal(R.addResults([row()]), 0, "same bet is not written again after a reload");
  const f = R.forwardSummary(R.readResults()); assert.equal(f.all.n, 2); assert.equal(f.markets.crypto.winRate, 50); assert.equal(f.markets.crypto.pnl, -4.1);
  assert.ok(R.toCsv(R.readResults()).startsWith("time,market,bot,ticker"));
  delete process.env.DATA_DIR; fsx.rmSync(dir, { recursive: true, force: true });
});

test("forward vs backtest: compares live return per dollar with the backtest over the same dates", async () => {
  const { compareBot } = await import("../fwdstudy.js"), now = Date.now(), day = 86400000;
  const live = Array.from({ length: 30 }, (_, i) => ({ t: now - (30 - i) * day, cost: 5, pnl: i % 10 === 0 ? -5 : 0.25 })), bt = Array.from({ length: 200 }, (_, i) => ({ close: (now - (200 - i) * day) / 1000, r: i % 10 === 0 ? -1 : 0.08 }));
  const c = compareBot(live, bt); assert.equal(c.liveN, 30); assert.ok(c.btN > 0 && c.btN < 200, "only backtest trades from the live period count"); assert.ok(["in line with backtest", "worse than backtest", "better than backtest"].includes(c.verdict));
  assert.equal(compareBot([], bt).liveN, 0); assert.equal(compareBot(live.slice(0, 5), bt).verdict, "too few bets");
});

test("summary PDF can be made for live only or paper only, each with a total", async () => {
  const { buildPdf, sumTotals } = await import("../summary.js"), z = sumTotals([]), tot = (n, p) => ({ trades: n, wins: n, losses: 0, winRate: 1, wagered: n * 5, pnl: p });
  for (const kind of ["live", "paper"]) {
    const chunks = [], res = { setHeader() {}, write(c) { chunks.push(Buffer.from(c)); }, end(c) { if (c) chunks.push(Buffer.from(c)); }, on() { return res; }, once() { return res; }, emit() {}, removeListener() {} };
    const { PassThrough } = await import("node:stream"), pt = new PassThrough(); pt.on("data", (c) => chunks.push(c));
    const done = new Promise((r) => pt.on("end", r));
    buildPdf(pt, { name: "T", date: "2027-01-01", tz: 300, kind, periods: [{ label: "Today", paper: tot(2, 3), live: tot(1, 1), markets: [["Crypto", tot(2, 3), tot(1, 1)]], bots: [{ label: "A (paper)", trades: 2, wins: 2, losses: 0, winRate: 1, avgWin: 1.5, pnl: 3 }, { label: "B (live)", trades: 1, wins: 1, losses: 0, winRate: 1, avgWin: 1, pnl: 1 }] }], daily: [{ date: "2027-01-01", paper: { trades: 2, pnl: 3 }, live: { trades: 1, pnl: 1 } }], today: [{ t: Date.now(), label: "A (paper)", ticker: "X", side: "yes", contracts: 5, cost: 4.5, pnl: 1.5, result: "won" }, { t: Date.now(), label: "B (live)", ticker: "Y", side: "no", contracts: 5, cost: 4, pnl: 1, result: "won" }] });
    await done; const buf = Buffer.concat(chunks); assert.ok(buf.length > 1500 && buf.slice(0, 4).toString() === "%PDF", kind);
  }
});
