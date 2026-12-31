# Idea studies, run 2026-12-31 (365-day backtest, $5 flat, fees + slippage; read-only)

## 1. Bots agreeing (crypto, per $ staked; older half / newer half)
- 1 bot: 6387 trades, 90.0% win, 0.028 (0.052 / 0.003)
- 2 bots: 2205 trades, 94.2% win, 0.112 (0.177 / 0.047)
- 3 bots: 232 trades, 93.5% win, 0.241 (0.292 / 0.189)
- 4+ bots: 72 trades, 97.2% win, 0.120 (0.173 / 0.066)
- Rule $5 x (1 / 1.5 / 2): +$3,376, max drop $95 vs flat same stake +$2,821, drop $118
- Commodities: 1 bot 0.297, 2 bots 0.480 (135 trades)
- NOTE: live already places a separate order per agreeing bot (7 of 49 recent markets had 2 orders), so stake already scales with agreement.

## 2. Entry minute (crypto, per $): m1 .094, m2 .083, m3 .156, m4 .018, m5 .024, m6 .045, m7 .009, m8 .021, m10 .022. Weak minutes 4, 5, 8 negative in newer half. Not worth acting on.
Commodities: m1 1.015 (87 trades), m2 .394, m3 .261 (newer -0.01), m4 .630, m5 .191, m6 .072, m7 .241.

## 3. Volatility regime
- Crypto: calmest .053, calm .086, choppy .029, choppiest .051 (no pattern).
- Commodities: calmest .366, calm .391, choppy .287, choppiest .124 (newer half .04).

## 5. Weather audit (12 settled, too few): rain-no 9 bets 8 wins +$8.46; temp 3 bets 0 wins -$4.16. Total +$4.30.

## 6. Commodity real fills vs backtest: 14 settled, 5 wins, cost $58.73, P/L -$16.93 (-0.29 per $). First real order 2026-12-29. Tiny sample; recheck with SLIPLOG data.
