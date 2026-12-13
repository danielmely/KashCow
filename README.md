# KashCow

Enter your money and the time left on a bet. KashCow gives ONE strategy: which side to buy, at what price range, how much of your money to put in, and when to cash out.

- `history.js` reads Kalshi's public settled-market history (hourly prices for the last 72h of each market).
- `strategy.js` tries every side / price band / cash-out rule, charges Kalshi's fee and 1c slippage, picks on the older 70% of markets, confirms on the newest 30%, and sizes at a quarter of Kelly (cap 10%).
- `server.js` serves `/api/strategy?money=&hours=&cat=` and `/api/status`, lists live Kalshi bets that fit, and checks Bitcoin bets against Coinbase.
- `public/index.html` is the one-screen mobile UI.

Run: `npm install && npm start`. The Kalshi crypto history is downloaded once when the app starts and kept in memory until it closes (no refresh while it runs; a restart downloads it again, retrying if Kalshi rate-limits). The history is saved in `DATA_DIR` (needs a volume to survive deploys) so a restart only downloads what is new; set `HISTORY_PERSIST=0` to keep it in memory only.

## Scope: 15-minute crypto markets
History (minute-by-minute prices for the last 15 minutes before close), live markets and strategy use only Kalshi's Crypto `fifteen_min` series. Time options are 1-14 minutes, or "Live", which follows the open Bitcoin market (KXBTC15M). `/api/live` returns its target, time left, YES/NO prices, Coinbase spot and model value (refreshed every 3s). Significance uses event-clustered standard errors. Cache v3.

## Exact index price (optional, recommended)
Kalshi settles Bitcoin markets on CF Benchmarks' BRTI index. With a Kalshi API key the app streams that index (up to 5 updates/s) instead of Coinbase's price. In Railway > Variables set:
- `KALSHI_KEY_ID` - your API key ID
- `KALSHI_PRIVATE_KEY` - the private key PEM text (newlines may be written as `\n`)

Never put the key in the repo or the page. Check `/api/status` -> `brti` (`on`, `fresh`, `err`). Without the key, or if the feed drops, the app falls back to Coinbase and labels the source on screen.

## Stacking plan
For every time-left with a strategy, `strategy.js` also tests splitting the stake into up to 3 parts (added one minute apart, only while the price stays in the strategy's cents range) and selling half at the target, holding half. A plan is used only if it beats a single entry on older markets without losing on the newest. It also replays past results (edge shrunk to a cautious level) to estimate win-in-a-row chances and 4- and 8-bet outcomes when winnings are reinvested.

## Paper trading bot (stage 1, no real money)
Toggle it on the main screen. Each 15-minute Bitcoin market it picks the best time-left strategy, buys in the planned parts at the live ask, sells at the bid when the target is hit, and settles using Kalshi's published result. Fees are counted. A daily loss limit stops new entries. State is saved to `DATA_DIR/bot.json` (set `DATA_DIR` to a Railway volume to keep it across deploys); it always restarts switched off. `bot.js` has no order-placing code; real trading would be a separate, explicit later stage.

## Bitcoin-distance strategies
Besides the plain price-band strategies, the engine also tests two entry filters that use Bitcoin's price against the market's target
(the thing that actually settles these markets): **far** (bet the side Bitcoin is already on, only if it is ≥1 or ≥2 typical moves from the
target) and **gap** (bet only when a fair-value model says the contract is worth ≥8¢ or ≥15¢ more than its price). History now stores
Coinbase 1-minute Bitcoin prices for every market; the first refresh after this update refetches history to add them. Same honesty
rules as before: chosen on older markets, confirmed on the newest 30%, fees and slippage included. The paper bot checks the live
condition before each purchase.

## Settlement-aware model, bias correction, Kalshi index history
- Markets settle on the **average of the last 60 seconds** of Kalshi's index, so the fair-price model, the distance-to-target filters and the live card
  now use that spread (and, inside the final minute, the part of the average already locked in). The card shows what Bitcoin must average over the
  remaining seconds to settle YES.
- The server measures how much Coinbase reads above the Kalshi index (shown in `/api/status` → `brti.bias`) and removes it when only Coinbase is available.
- Once the Kalshi feed is connected, the server saves one index reading per minute (`DATA_DIR/brti.json`). Strategy history uses those readings wherever
  it has them and bias-corrected Coinbase otherwise, so it gradually becomes tested on the real settlement index. (That index file only survives restarts if `DATA_DIR` is on a volume.)

## Bot tester (side menu)
Menu (logo) → Bot tester. Replays real settled Bitcoin 15-minute markets with fixed rules (Favorite, Long shot, Trend, Value gap, Quick flip), so a person can pick a starting amount, a look-back of 7 to 365 days, the kinds of bets, the minutes before close and the bet size. `backtest.js` does the replay (Kalshi fee + 1¢ slippage, $250 cap per bet, no tuning on the data). `GET /api/backtest?days&amount&kinds&minutes&pct`. History beyond what the app loaded at start is downloaded on demand (`POST /api/backtest/history {days}`, about 12 markets per day, in memory until restart). The live paper bot sits at the bottom of the same sheet.
Tester history is saved: `data/deep.json` on the server (survives restarts; survives redeploys only with a Railway volume + `DATA_DIR`), plus a backup in the phone's browser storage that is restored to the server automatically if the server comes up empty. Bot tester → Price history → pick days → Refresh replaces it with a different span.
Fine-tune the strategy (Bot tester): side (either/YES/NO), sell-early and stop-loss in cents, % or fixed-dollar bet size, biggest single bet, slippage, daily loss stop, several entry minutes at once, and a price range per kind (plus distance for Trend and gap for Value gap). The live card keeps showing the just-closed market ("Settling…") for up to 150 s while the next one opens, instead of closing and reopening.

## One token at a time
The app only learns from and trades one token's 15-minute series (Bitcoin, `KXBTC15M`). `history.js` has an `ASSETS` table and `setAsset(code)`; no other series is ever downloaded until another token is added there and switched to (that clears the learned history and downloads the new token's). Recent settled markets come from the live endpoint and older ones from the historical endpoint, so there is no gap near today.

## Kalshi account (stage 1, read only)
`GET /api/account` shows your real balance and open positions, read with the same `KALSHI_KEY_ID` / `KALSHI_PRIVATE_KEY` as the price feed (signed GET requests only; there is no order code in the app). The balance sheet shows it, with "Use this balance" and "Keep in sync" (the balance box then follows your Kalshi balance).

## Paper bot strategies and full-page menus
- The paper bot lives on the Bot tester page (the 🤖 row under Results). Every menu item (Balance, LIVE, Account & settings, Paper bot) opens a full page with a **Back** button at the top left.
- Strategy choices: **Trend 1.5× (tested preset)**, **Custom**, or **Automatic** (the older engine). The preset came from a 365-day sweep of real settled markets: Trend with Bitcoin at least 1.5 typical moves clear of the target, checked at 6, 5 and 4 minutes left. It was positive in every third of the year, but the edge is small (about +3% a bet after fees), so it is for paper testing only.
- **Double bet:** the "Trend 1.5× + 1.8×" preset (or the Second bet switch under Trend settings) places a second Trend bet in the same market at a higher trend size. It works in both the paper bot and the tester.
- Custom/preset fine tuning: kinds of bets, minutes (up to 6), side, bet size (% or fixed $), biggest bet, sell-early gain, stop loss and per-kind price bands/thresholds. "Test these settings on past data" loads them into the tester.

## Preset Bots and Custom Bot
- Side menu: **Preset Bots 💸** and **Custom Bot** (the home page links to both). Each opens a full page with a Back button.
- **Preset Bots** page: Trend 1.5×, Trend 1.8× and the Trend 1.5× + 1.8× double bet. Each runs as its own paper bot with its own pretend account (state files `bot-trend15.json`, `bot-trend18.json`, `bot-trend2.json`), so the three can be compared live. Presets are marked "Pro soon" (`paid: true` in `PRESETS`, bot.js) for a future paywall. A preset bot always runs exactly its preset; it cannot be edited.
- **Custom Bot** page: the Bot tester plus the custom paper bot (🤖 row), with every fine-tuning option (state file `bot.json`).
- API: `GET /api/bots` returns all bots; `/api/bot*` routes take `?b=custom|trend15|trend18|trend2` (strategy edits are custom only).
- **Save bot** (bottom of the Custom Bot page): saves everything set in the tester (kinds, minutes, bet size, price history, starting amount, fine tuning, second bet) under a name. It appears under **My saved bots** on the Preset Bots page as its own paper bot (state in `bot-<id>.json`, list in `saved.json`), where it can be run, renamed, opened back in the tester, or deleted (up to 20). A saved bot always runs exactly what was saved.

## Timed paper runs
Every card in **Preset Bots** (ready-made and saved) has a **Run for** menu: *Until I stop it* or 1–30 days. When the bot is switched on, a timed run starts; when the time is up it stops taking new bets (open bets still settle) and the card shows the result: profit/loss, trades and win rate. Turning it on again starts a fresh run. Paper money only. API: `POST /api/bot/duration?b=<id>` with `{"days": 7}` (`null` = until stopped).

## Header and Coins panel
The title is centered, the menu opens from a three-line button on the left, and a **Coins** button on the right slides in a panel listing the other Kalshi 15-minute crypto markets (ETH, SOL, XRP, DOGE, BNB, HYPE, ADA, BCH, ZEC, TON, NEAR) with live Yes bid/ask, time left and target. Read-only for now; bots are Bitcoin-only. Server feed: `GET /api/crypto15` (refreshed every 10 s).

## ETH paper presets
`ETH Trend 1.5×` and `ETH Trend 1.8×` run the same Trend idea on Kalshi's 15-minute Ethereum markets (KXETH15M), using Coinbase ETH-USD for the price and a 30-minute volatility. Year-long test (12 markets a day, Coinbase prices): 1.5× won 97.1% / +4.6% per bet / worst drop about 9%; 1.8× won 98.3% / +6.0% / about 5%. Both faded somewhat across the year, so they are paper-only. Presets carry an `asset` field; `assetOf(id)` picks which market the bot is fed. `GET /api/crypto15` also returns the live ETH feed state.

## Coin picker in the Bot tester
The first choice in the tester is the coin: Bitcoin, Ethereum or Solana. Each coin has its own year of price history (`deep.json` for BTC, `deep-ETH.json`, `deep-SOL.json`), downloaded on first use and kept in `DATA_DIR`. All `/api/backtest*` routes take `coin` (`?coin=ETH`, or `coin` inside the backtest settings). A bot saved from the tester remembers its coin and runs as its own paper bot on that coin's live market (`coinLoop` feeds ETH and SOL prices and markets). The Custom Bot page's own paper bot stays Bitcoin-only.

## Accounts and the live bot (multi-user)
The **LIVE** page (the start page) is the real-money bot, and it is per user:
- **Accounts** (`users.js`): email + password (scrypt), 30-day session tokens (only their hash is stored), rate-limited sign-in, in-app account deletion.
- **Kalshi key**: each user pastes their own Key ID and private key in the app. It is tested against Kalshi, then stored **AES-256-GCM encrypted** with a key derived from the Railway variable **`KEY_ENC_SECRET`** (16+ random characters, required; keep it forever, changing it makes stored keys unreadable). The private key is never sent back to a browser or logged.
- **Live controller** (`live.js`): one per user, using that user's own key. It follows one *preset* bot. The presets run once on the server and signal buys to every armed user (`fanOut`); each user's order is sized by their own limits. Arming switches the followed preset on.
- Safety (per user): off by default, typed `GO LIVE`, per-bet cap, open cap, daily loss limit (auto-off), buy-only IOC limit orders via Kalshi's V2 order endpoint (`POST /portfolio/events/orders`), kill switch, auto-off after 3 failed orders in a row. Hard ceilings: $25/bet, $100/day loss, $100 open.
- Kill switch: turns the bot off, cancels resting orders, then sells every open position with immediate-or-cancel orders (YES sold as an ask at 1¢, NO closed with a bid at 99¢, so it takes whatever the book offers). Positions with no buyers stay open.
- Data lives in `DATA_DIR` (`users.json`, `live/<userId>.json`), so a **Railway Volume is required** or accounts vanish on every deploy.
- Env: `KEY_ENC_SECRET` (required for connecting keys). `KALSHI_KEY_ID` / `KALSHI_PRIVATE_KEY` are now only the server's own read-only data key (price feed), not used for anyone's orders.

### Subscription ($4.99 / month, Apple In-App Purchase)
Arming the live bot needs an active subscription (the bot auto-disarms if it lapses or is refunded).
- Purchase happens in the iPhone app (`ios/KashCowStore.swift`, StoreKit 2). The app POSTs Apple's **signed transaction** to `/api/sub/apple`; `apple.js` verifies the signature and certificate chain itself (pinned Apple Root CA G3). Each account has an `appToken` used as the purchase's `appAccountToken`, so a receipt can't be shared between accounts.
- Renewals, cancellations and refunds arrive at `/api/apple/notify` (App Store Server Notifications V2). Set that URL in App Store Connect for production and sandbox.
- Env: `APPLE_BUNDLE_ID` (your app's bundle id), `APPLE_PRODUCT_ID` (must match the Swift `productID` and App Store Connect), `FREE_EMAILS` (comma-separated emails that never need a subscription, e.g. the owner), `SUBSCRIPTION_REQUIRED=off` (disables the gate; for testing only).
- Web (non-iOS) users have no payment path; they see a note to subscribe in the iPhone app.

### Subscription via Stripe (testing with friends and family, before the App Store)
`stripe.js` sells the same $4.99/month subscription on the web, with money paid out to the bank account on your Stripe account. Users tap **Subscribe** on LIVE, pay on Stripe's hosted checkout page, and come back unlocked. They cancel from Account → Manage or cancel subscription.
- Env: `STRIPE_SECRET_KEY` (sk_live_… or sk_test_…), `STRIPE_WEBHOOK_SECRET` (whsec_…), optional `PUBLIC_URL` (e.g. https://kashcowapp.com).
- Stripe webhook: endpoint `https://<host>/api/stripe/webhook`, events `customer.subscription.created`, `.updated`, `.deleted`. The signature is verified on the raw body; the subscription carries the user id in its metadata.
- Inside the iPhone app with StoreKit installed, the Apple purchase is used instead (Apple does not allow outside payment links for digital subscriptions in App Store apps).

### Reports
Bots menu → **Reports 📈**: pick dates (Today / 7 days / 30 days / All time or custom), see totals per preset bot, and download CSVs (totals by bot, day by day, every trade) or copy everything. Every closed preset trade is also appended to `DATA_DIR/reports/<bot>.ndjson`, which is never trimmed (a bot's own state keeps only the latest 500), so reports can go back to when this shipped. Needs the `/data` Volume to survive redeploys. API: `GET /api/report?from=<ms>&to=<ms>&tz=<minutes>`.

### Terms, Privacy and the "I agree" screen
- Every time the app opens, a full-screen **I agree** screen (educational use, simulated results, live trading at own risk, not affiliated with Kalshi, as-is) must be accepted before anything else. Menu → **Terms & Privacy** opens the full text any time.
- The text lives in `legal/terms.html` and `legal/privacy.html`, served at `/terms` and `/privacy` (public URLs for Reddit and App Store Connect).
- Railway variables to fill in: `COMPANY_NAME` (your LLC's exact name), `SUPPORT_EMAIL`, optional `LEGAL_DATE`. Have a Florida business attorney review the wording before relying on it.

### Name
The app is called **KashCow** (earlier names: KalshCow, KashSniper, KashRocket). A few internal identifiers still use the old name on purpose, because changing them would wipe saved data: the key-encryption salt in `users.js`, the browser storage keys `kalshcow` / `kalshcow_deep`, and the old Railway host name `kalshcow-production`, which no longer exists (the app now lives at kashsniper-beta.up.railway.app).

### Following your own bots on LIVE
Every signed-in user has their own private **Custom** paper bot and **Saved** bots; nobody can see or change anyone else's (the server checks ownership on every request, and deleting an account erases them). Signed-out visitors get only the stateless Custom backtest tester. Exactly one account is the **owner**: the email in `OWNER_EMAIL`, or else the FIRST email in `FREE_EMAILS` (put yours first). The owner keeps the original Custom bot and saved bots made before accounts, can change the shared preset bots (everyone else sees them read-only, because live trades follow them), and is the only one who can follow Custom/saved bots with real money. Other `FREE_EMAILS` just skip the subscription.

## Menu balance and profit/loss
The side menu now starts with your live Kalshi balance (refreshes every 20 seconds while the app is open). It shows $0 until you connect your Kalshi key under LIVE. Below it is one +/- result in green or red; tap Day, 7D, 30D, Year or All to switch period (your choice is remembered). They use Kalshi's own locked-in profit per market (so contracts sold early count correctly) minus fees, counted in US Eastern days; Week/Month/Year are rolling 7/30/365 days. The old Balance page is gone; the bet-size default still lives in Settings. Server route: `GET /api/me/balance`.

## Logo
`public/logo.png` (transparent). Every page header shows "Kash", the logo, then "Sniper".

## Notifications
Settings has a Notifications card with three switches (Market entered, Trade won, Trade lost) and a choice between all running bots or only the bot you follow live. Alerts appear as banners inside the app. On iPhone, add `ios/KashCowNotify.swift` (instructions at the top of the file) and they become real iOS notifications. They fire while the app is running; alerts while it is fully closed would need Apple push (APNs) and a server change. The page only watches changes after it opens, so it never replays old trades.

## Economic calendar
Menu > Calendar shows a month grid. Days with high-impact news are highlighted red; dots show High, Medium and Low events. Tap a day to see every event that day (time in US Eastern, forecast and previous when known).
Sources: (1) the official BLS and BEA iCalendar files (jobs report, CPI, PPI, JOLTS, GDP, PCE and more), which look months ahead (BLS file currently runs through Dec 2026, BEA through Dec 2027); (2) the Fed's FOMC meeting dates, built in from federalreserve.gov (2027 dates are tentative per the Fed); (3) the free Forex Factory weekly feed for world events with forecasts, which only covers about this week and next. The server checks all of these for new events when it starts and then every day at 12:00 AM US Eastern (it retries hourly if a check fails), and an open calendar jumps to the new day and reloads at that time. Everything is saved in `DATA_DIR/calendar.json` so past days stay visible. When Forex Factory and an agency both list the same US release on the same day, only the Forex Factory row (with forecast) is shown.
Impact for BLS/BEA/Fed events is our own rule of thumb, not the agencies': CPI, jobs report, PCE, GDP advance estimate and the FOMC decision are High; PPI, JOLTS, other GDP estimates, trade, retail sales and ECI are Medium; the rest Low. See `impactOf` in `calendar.js`.
To add BLS 2027 dates later, point `CAL_ICS` (comma separated URLs) at another iCalendar file. Route: `GET /api/calendar?month=YYYY-MM`. The Forex Factory feed is unofficial and has no published license, so check its terms before charging for the app. BLS/BEA reuse terms are on their copyright pages.

## News days (pause trading on high-impact news)

Settings has a **Don't trade on high-impact news days** switch (off by default) with a scope: US events only (default) or all countries. When on, no new entries are placed for the whole Eastern-time day of a High-impact event (CPI, jobs report, PCE, GDP advance, FOMC decision). Open positions are unaffected. It pauses your own live bot; for the owner it also covers Custom/saved paper bots. Preset paper bots keep running because live trades follow their shared signals. The calendar outlines those days in red (no fill); medium events are yellow, high are bright red.

## Ethereum and Solana history (kept like Bitcoin's)

After Bitcoin's history has loaded, a background keeper gives ETH and SOL the same data Bitcoin has: every settled 15-minute market of the last 60 days, plus a year of sampled markets (12 a day), each with its price path and Coinbase minute prices for the distance-to-target strategies. It is downloaded once and saved in `DATA_DIR` (`deep-ETH.json`, `deep-SOL.json`), so restarts and redeploys never download it again. Every hour the keeper adds markets that settled since the last check (a few requests); once a day it adds the new days to the year. One coin at a time, paced to stay inside Kalshi's rate limits. `GET /api/backtest/history?coin=ETH` shows progress under `keeper`. Bitcoin itself is unchanged: its 60 days are downloaded at start and held in memory (unless `HISTORY_PERSIST=1`), its year is saved in `deep.json`.

## Following several bots live

The LIVE bot can follow up to 3 bots at once (`botIds` in `/api/live/config`; the old single `botId` still works and saved state migrates). All followed bots share one set of limits: per-bet cap, daily loss limit and max open. If two followed bots would take opposite sides of the same market, the second is skipped so the account is never hedged into a sure loss. Each order records which bot it came from.

## Admin Users page, themes and wide screens
- The owner (OWNER_EMAIL / first FREE_EMAILS entry) gets a **Users** item in the side menu: every other account with online status (heartbeat every 60 s, online = seen in the last 3 min), Kalshi balance, wins/losses, trade count, total P&L, sortable (email A–Z by default) and nicknames. Endpoints `/api/admin/users` and `/api/admin/nick` return 403 for everyone else.
- Custom bots can be followed live by any user (their own only); the news-day pause is for subscribers; Account shows Admin / Lifetime Free / Subscribed.
- Dark mode is the default; Light mode is a switch in Settings. The owner skips the warning screen.
- Wide screens (iPad, desktop browser) use the same design in a wider centered column.

## Bitcoin history keeper and platform protections
- Bitcoin now has the same keeper as Ethereum/Solana: the last 60 days of every market are saved in `recent-BTC.json` (and the year sample in `deep.json`) in DATA_DIR, topped up every hour (new markets only), the year once a day. Nothing is downloaded twice, and a restart loads from disk.
- Real-money protections shared by all users: `GLOBAL_MAX_OPEN` (dollars, default 5000, 0 = off) caps the total open money across every user's live bot; and if Kalshi returns 6 server/network/rate-limit errors within 2 minutes, new real orders pause for 5 minutes. Both show on the admin Users page. A user's own key problems (4xx) do not trigger the pause.
- The side menu shows a tap-to-copy referral code under Terms & Privacy.

## Chat (lobbies)

💬 Chat in the side menu: one text-only lobby per continent (`chat.js`). Members pick a unique chat name (3–20 chars); messages show the name and how long they have been a member. Last 200 messages per lobby are kept in `DATA_DIR/chat-<lobby>.jsonl`. Limits: 300 characters, one message per 2 seconds, 15 per minute. Members can report (saved to `chat-reports.jsonl`) and block people (stored on their device); the admin can delete messages. Deleting a user also removes their messages.

## Language

Settings → Language: English (default), Español, Français. `public/i18n.js` translates the app's labels by exact text (menus, settings, buttons, Chat, bot names and the main risk notes); text it does not list, such as long help paragraphs and live numbers, stays in English. To add a phrase, add it to the `ES` and `FR` tables there. The GO LIVE confirmation stays in English in every language.

## Passwords

Passwords are stored only as scrypt hashes, so nobody (including the admin) can read them. To help a user back in: Users → tap the user → **Reset password**. That signs them out everywhere and shows a one-time temporary password to send them; they change it under Account → **Change password**.

**Tester password view.** For the few invited testers who agreed, the admin can switch on "Tester: let me see their password" on that user's page. From their next sign-in (or a reset/change) an encrypted copy (AES-256-GCM, `KEY_ENC_SECRET`) is kept and shown to the admin only. Switching it off deletes the copy. Before the App Store release, turn it off for everyone, or remove `keepPwCopy`/`testerPw` in `users.js` and the admin toggle, and drop the matching privacy paragraph.

## Sign in with Apple, Leaderboard, Compare, Fine Tune additions
- **Sign in with Apple**: native button only appears inside the iOS shell (`ios/KashCowApple.swift`, handler `kcApple`). The server verifies Apple's token itself (`appleauth.js`, `POST /api/auth/apple`). Needs `APPLE_BUNDLE_ID` on Railway and the Sign in with Apple capability in Xcode.
- **Leaderboard** (side menu): opt-in per user (needs a chat name and a connected Kalshi key). Shows chat name, real-money profit (7d/30d/all), win rate and trade count; refreshed from cached P&L every 5 minutes. Mention it in the Privacy Policy before App Store review.
- **Fine Tune**: `Trading hours (Eastern)` and `Drawdown auto-stop` apply to backtests, paper bots and (through them) live bots. Hours use fixed US Eastern standard time, like the daily P/L.
- **Compare Bots** card on the Bots page; **P/L tiles** (Today / 7 days / 30 days) on the Live page; **Getting started** checklist on Home (hide with "Hide this").
- **Tester view is on by default for new accounts** (admin-only password view). Set `TESTER_DEFAULT=0` on Railway to turn that off for new sign-ups before the App Store; use the Users page "all off" switch for existing ones.
