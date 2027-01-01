# FINTERM INDIA — NSE/BSE Financial Terminal

A live financial terminal for Indian equity markets, built from scratch with vanilla HTML, CSS, and JavaScript — no frameworks, no build step. Anyone can open the page and search any NSE/BSE-listed symbol for live quotes, technical analysis, a statistical price forecast, an options chain, and more.

**[Live demo →](https://basusrinjal-arch.github.io/finterm-india/)** · Built by [Srinjal Basu](https://basusrinjal-arch.github.io/) · [How it works](https://basusrinjal-arch.github.io/projects/finterm-india/)

## Features

- **Layout** — a watchlist that stays on screen beside every tool on a computer, with the tools grouped into Research, Markets, Watch, Portfolio and Planner. Pick a stock once and it opens in Analyse, Technical, Forecast and Backtest. Light and dark themes, and a phone layout with a bottom bar. Trades are recorded, never sent to a broker
- **Search and browse** (in Research): one box finds shares, ETFs, mutual funds, government bonds and indices, each labelled with what it is. The arrow at its end opens the full list of names, in separate groups for stocks, ETFs, mutual funds and government bonds. The same four groups open under Research in the menu
- **Fund pages** (in Analyse): the latest NAV with its date, a chart of what ₹10,000 became, returns over 1, 3 and 5 years, the worst fall, and how often the fund did better than its index. Each fund is listed once, with its direct, regular, growth and IDCW versions to switch between. Index, debt and hybrid funds are not compared with an index, as no single share index is a fair match
- **Analyse** — live quote, today's chart in 5-minute steps against the previous close (it moves every minute while NSE is open) or 1 month to 5 years, valuation, fundamentals from each company's last annual results, and a heuristic Fundamental Score (0-100)
- **Check a tip** (in Analyse): NSE's own warnings about a share (GSM, ASM and ESM watch lists, insolvency, default, full delivery only and others), days it closed at its price limits, how much of it trades, its size and whether it makes a profit. It lists facts and gives no verdict
- **Can I get out?** (in Analyse, and for the whole portfolio): how many trading days it would take to sell without being more than a tenth of a typical day's trading
- **What is the price assuming?** (in Analyse): how fast profit per share would have to grow for a buyer at today's P/E to earn the return they want, next to how fast it grew over the last three years. Hidden when last year's profit looks like a one-off (P/E under 4) Where a company has at least 15% more shares than three years before, not counting splits and bonuses (HDFC Bank after its 2023 merger, for one), it warns that total profit grew faster than profit per share, and shows the per-share growth.
- **Technical** — SMA 20/50, EMA 12/26, Bollinger Bands, RSI 14, MACD, ATR, Supertrend and VWAP (from the first day shown), computed client-side from price history. Trend lines and price levels can be drawn on the chart; they are saved in the browser and are part of Back up. The Analyse and Technical charts have a crosshair with the price and date, zoom (buttons, Ctrl + wheel or pinch), drag to move, and full screen
- **Forecast** — a statistical price projection: fits drift and volatility from a year of daily returns, then projects a lognormal (geometric Brownian motion) median path with 68%/90% confidence cones out to your chosen horizon. Clearly labeled as a quantitative projection, not a prediction.
- **Options** — NIFTY and BANKNIFTY options for NSE's real expiry dates and lot sizes: a payoff chart for up to six options (or a ready-made spread, straddle, strangle or iron condor) with breakevens (and how far the index is from each, in percent), the most you can make or lose and a model chance of profit, all after brokerage, STT, exchange and SEBI fees, stamp duty and GST, plus a Black-Scholes chain with Greeks next to NSE's closing prices. Volatility is what those closing prices imply
- **Macro** — INR/USD and India VIX live; RBI repo rate and corridor, CPI, WPI, GDP, unemployment, forex reserves and the 10-year yield from the official releases, each with the period it covers; CPI against the repo rate by month; and the latest FII/DII cash flows from NSE, with their date
- **Earnings** — upcoming results dates that companies have notified to NSE, with a NIFTY 50 filter and search. No analyst estimates, as there is no free reliable source for them
- **Heatmap** — live day changes for sector, NIFTY 50 (its 25 largest companies, from NSE's list), Indian indices, and global market views (a tile whose live price can't be loaded shows NSE's last closing change with its date, or stays empty for a foreign index)
- **Market mood** (above the heatmap): one line on whether the Nifty 50 is above its 200-day average and whether India VIX is high (above 80% of its closes in the past year), low (above 20% or fewer) or around its usual level. It describes today and doesn't predict.
- **News** — links to the latest coverage, NSE filings and results for your holdings and watchlist, or any company or topic you type. Headlines aren't stored, so none can go out of date
- **Alerts** — price alerts checked against live quotes (every 30s while NSE is open, every 10 min when closed), plus indicator alerts: RSI 14 above or below a level, price crossing its N-day moving average, and volume above a multiple of its 20-day average. Crossing alerts arm only once the condition is false, so they fire on the cross, not on the first check. Saved in the browser, with a browser notification when one triggers. Alerts never trigger on simulated prices.
- **Backtest** — SMA crossover, RSI, Bollinger bounce, MACD crossover, and buy & hold strategies with Sharpe ratio and max drawdown. Signals fill at the next session's open (no same-bar look-ahead), costs are charged per side (default 15 bp, editable), prices are dividend-adjusted, Sharpe is in excess of the RBI repo rate, and the buy-and-hold comparison pays the same costs. The Nifty 50 is drawn on the same chart. A drawdown chart shows how far the strategy and buy-and-hold fell below their peaks, and for how long. Trades export to CSV. Three plain answers sit above the figures: did it beat holding the share, did it work on days it hadn't seen, and how high could costs go before the edge is gone. A strategy that is ahead on fewer than 20 finished trades gets "Not proven".
- **Walk-forward test** — picks each strategy's settings on a year of data, trades them on the next six months it hasn't seen, then rolls forward. Its result is shown next to the best settings chosen with hindsight, the default settings, buy and hold, and the Nifty 50, so you can see how much of a backtest's return came from tuning.
- **Portfolio** — dated buys and sales of stocks, ETFs, G-Secs and mutual funds (valued at AMFI's latest NAV via mfapi.in). An index such as the Nifty 50 can't be added, as nobody can own one; the message points to an ETF that follows it. Type part of a fund's name, even misspelt ("parekh flexi"), and pick it from the list of about 8,900 active schemes in `data/funds.json`; refresh that list with `powershell -ExecutionPolicy Bypass -File tools\update-fund-list.ps1`. ETFs and G-Secs have their own lists in `data/exchange.json`: all 369 NSE-listed ETFs (live prices), and the G-Secs, state loans, T-bills and Sovereign Gold Bonds that traded on NSE in the last 10 days, with maturity dates (one that stops trading is kept at its last close for up to 90 days). Yahoo has no quotes for those bonds, so they are valued at their last NSE close, shown with its date. Refresh with `powershell -ExecutionPolicy Bypass -File tools\update-exchange-lists.ps1`. The ETF and G-Sec list rebuilds itself at 23:50 IST after each trading day, and the fund list every Saturday at 06:00 IST (`.github/workflows/refresh-data.yml`), which commits them if they changed and redeploys the site; it can also be started from the Actions tab with Run workflow. If NSE or mfapi.in refuses GitHub's servers, the run fails with a note and the scripts above can be run by hand instead. Holdings, average cost and realised P&L are worked out first in first out, and XIRR gives the annual return allowing for when money went in and out. Funds, ETFs and bonds show by name. Saved in the browser (localStorage; nothing leaves your machine), with an allocation donut, CSV export, and Back up / Restore to a JSON file.
- **Adding many trades at once** — a whole monthly SIP from its amount and dates, or a file: a broker's trade list as CSV, or the detailed Consolidated Account Statement from CAMS or KFintech as a PDF. Files and passwords are read inside the browser and sent nowhere. A preview comes first, trades already entered are skipped, and old quantities are restated for later splits and bonus issues. Fund ISINs are matched through `data/isin.json`.
- **Asset classes and rebalancing** — holdings grouped into equity, debt, gold and silver, cash and hybrid. Type a target mix to see what to buy or sell to match it, or how to split new money without selling anything.
- **Tax view** — realised gains by financial year, split into short and long term under the rules for FY 2025-26 and 2026-27 (`TAX_RULES` in `data.js`; check them after each Budget), with an estimate after set-offs and the yearly equity exemption, and what is still short term today. An estimate for learning, not tax advice.
- **What did I really earn?** the yearly return before anything, then after trading costs (`TRADE_COSTS` in `data.js`), tax and inflation (`data/cpi.json`), as if everything were sold today
- **Income** — dividends on the shares held at each ex-date, and G-Sec and state loan interest on its due dates, by financial year. Gold bond interest and IDCW fund payouts are left out, as there is no free source for them.
- **Funds vs index** — each equity fund next to a real index fund for its category over 1, 3 and 5 years, and how often it led over one-year periods.
- **Bond yields** — yield to maturity, duration and rate risk of the G-Secs, state loans and T-bills you hold, allowing for the interest already in NSE's prices, and a chart of yields by maturity.
- **Stress test** — what today's holdings would have lost in the 2008, 2020, 2021-22 and 2024-25 sell-offs, using each holding's own prices between the Nifty 50's peak and trough, or its beta where it wasn't trading then.
- **Growth vs Nifty 50** — replays every dated trade over daily closing prices and NAVs to chart the portfolio's value since the first purchase, next to the same money put into the Nifty 50 on the same days (each sale takes out the same share of the Nifty account) and the money put in. Prices only on both sides; holdings with no price history, such as bonds valued at an NSE close, are left out with their trades and named.
- **Portfolio risk & allocation** — from one year of dividend-adjusted daily prices for each holding and the Nifty 50: annual volatility, beta, historical 1-day 95% VaR, worst fall, each holding's share of the risk, and a correlation heatmap. It also compares your current weights with equal weight, minimum volatility (capped at 40% a holding from three holdings up) and risk parity. Those mixes are fitted and measured on the same year, so the page says plainly that this flatters them; it is an educational comparison, not a recommendation.
- **Watchlist** — up to 10 named lists (start one empty or from an industry in the NIFTY 50), sorted your way by dragging, or by name, day change or nearness to the 1-year low. Saved symbols with price, day change, a one-year sparkline and distance from the one-year high and low, loaded in batches of 20. Compare two puts a pair on one chart from 100 with return, volatility, worst fall, correlation and valuation side by side.
- **Screener** — every company on NSE's main board, or the NIFTY 50, with NSE's own closes, market cap, P/E and dividend yield; filter by size, industry, P/E and yield, and sort. Above it are the day's top gainers and losers, with changes that allow for splits and bonus issues
- **Planner** — the monthly SIP needed to reach a goal after inflation at three return assumptions you set, with an optional yearly step-up, and 2,000 simulated markets for the chance of getting there: a chart of the range of outcomes by year, and the SIP that reaches the goal in 5, 7, 8 or 9 markets out of 10. Before tax and fees; an educational calculator, not advice.
- **Position size** — how many shares fit your risk limit, from your capital, entry, stop-loss and costs, with the reward against the risk if you add a target
- **Coming up** — results, dividends, splits and bonus issues announced to NSE for what you hold, and interest and maturity dates of your G-Secs and state loans, for the next 90 days
- **Install it on a phone** — the Install button puts Finterm on the home screen with its own icon and no browser bar (on iPhones it shows the steps, as Safari has no install window). It opens without internet too, showing the last NSE closes with their dates and 52-week ranges, and the charts of the last 60 stocks you opened with the time each was saved, and fetches prices again when you come back to it after 10 minutes. Price alerts are checked only while it is open
- **Search** — every company on NSE's main board by symbol, name, initials ("sbi") or a near miss ("relianse"), largest first. Any other Yahoo Finance symbol can be typed in full (e.g. `500325.BO`)
- **Links** — each tab and stock has its own address, such as `#TCS`, `#TCS/technical` or `#portfolio`, so a stock can be shared and the back button goes to the previous screen

## How live data actually works

The terminal fetches real quotes and price history from Yahoo Finance's public (unofficial) chart endpoint, with a resilient fallback chain so the page never breaks or lies about its data:

1. **Direct fetch** from the browser to `query1.finance.yahoo.com`. This is blocked by CORS on most hosts (including GitHub Pages), since Yahoo doesn't send `Access-Control-Allow-Origin` for arbitrary origins.
2. **Proxy fallback** through [`r.jina.ai`](https://r.jina.ai), a public read-only fetch proxy, when the direct call is blocked.
3. **Last NSE close**, from `data/stocks.json`, if both of the above fail (e.g. the proxy is rate-limited). It is shown with its date. ETFs, G-Secs and SENSEX have theirs in `data/exchange.json` and `data/stocks.json`. For price history it is the chart saved on the device when you last opened that stock, with the time it was saved; without one, the page says the history didn't load and works nothing out.
4. **Seeded data**: deterministic synthetic prices, only with Live mode off.

Every quote is stamped with its actual source and shown honestly in the UI:

- 🟢 **LIVE** — this number came from Yahoo Finance just now
- **NSE 24 Dec**: this number was published by NSE for that day's close
- **SIMULATED** and **SAMPLE**: made-up prices and stored example figures, shown only with Live mode off

Yahoo's `quoteSummary` endpoint now requires an auth token it won't issue cross-origin, so P/E, market cap and dividend yield come from NSE's daily reports instead (`data/stocks.json`, about 2,600 companies, rebuilt after each trading day). NSE's P/E file for a day comes out that morning and uses the previous close, so it is restated for the day's own close. EPS is worked back from the close and P/E. Yield is the dividends that went ex in the last 12 months over the close, restated for splits and bonus issues. Beta is worked out in the browser from a year of prices against the Nifty 50. Sales, profit, ROE, operating margin and debt come from the annual results companies file with NSE (`data/results.json`, about 2,270 companies). A filing whose profit doesn't agree with its own earnings per share is left out, and that company's boxes stay empty.

Robustness built into the data layer (`app.js`, top of file):

- every request has a timeout (6s direct, 12s via the proxy), so a stalled proxy can't leave a spinner up forever;
- responses are cached briefly (quotes 30s, history 10 min), and identical requests made at the same moment share one network call;
- after 4 failures in a row, live calls pause for 60 seconds and the status bar says so, instead of hammering a rate-limited proxy;
- the ticker and alert checks slow down when NSE is closed, and a new ticker round never starts while the previous one is still running.

RBI policy rates live in one place, `RBI_POLICY` in `data.js`. Update it after each MPC meeting: options pricing, backtest Sharpe ratios and the Macro tab all read from it. The other official figures are next to it in `MACRO_DATA` and `MACRO_HISTORY`; update them and `MACRO_CHECKED` after each monthly CPI release. The Macro tab warns visitors once `MACRO_CHECKED` is 45 days old.

Yahoo sometimes leaves prices from before a split or bonus issue on the old scale, in blocks, which shows a fall that never happened (Trent on 1 January 2026, for one). `data/stocks.json` lists NSE's splits and bonus issues of the last five years, and `repairSplits`, `dayChange` and `trueRange` in `lib.js` use it to correct histories, the change on the day, and the 52-week range.

Yahoo also leaves some demergers unadjusted, so Vedanta's on 30 April 2026 reads as a 63% fall. `adjustDemergers` restates the earlier prices by that day's opening price over the close before it, as NSE sets that opening price in a special session for the business that is left. It covers the charts, backtests, watchlist and 52-week range. Growth vs Nifty 50 keeps the prices as traded, since a holder also received shares of the other company: enter those as a purchase of their own. The nightly refresh finds new ones in NSE's list and writes that day's two prices to `data/stocks.json`; the 34 stocks before that are in `DEMERGERS` in `lib.js`. `dropHolidays` removes the bars Yahoo gives stocks on days NSE was shut, such as 15 January 2026.

Results dates, FII/DII flows, NSE trading holidays and coming dividends are in `data/market.json`, rebuilt by the same workflow after each trading day. To refresh by hand: `powershell -ExecutionPolicy Bypass -File tools\update-market-data.ps1`, `tools\update-stock-data.ps1` for `data/stocks.json`, and `tools\update-options-data.ps1` for `data/options.json` (expiry dates, lot sizes and closing prices of index options). `tools\update-checks-data.ps1` rebuilds NSE's warnings and trading figures in `data/checks.json`, `tools\update-results-data.ps1` adds annual results filed in the last two weeks (`-All` for every company whose newest filing is missing), and `tools\update-cpi-data.ps1` adds a new month of inflation. The one-hour Diwali session is not covered.

Each deploy stamps `style.css`, `lib.js`, `data.js` and `app.js` with the commit (`app.js?v=...`) and writes `version.txt`, so a visitor with an older saved page is moved to the new version when they open it.

`sw.js` is what lets the site install and open offline. It saves the page with its own scripts one version at a time, the lists in `data/`, and the chart, icon and font libraries. The charts of stocks you opened are kept by the page itself (`keepChart` in `app.js`), up to 60 of them. It never saves a quote: Yahoo, the proxy, mfapi.in and the AI service go straight to the network. The deploy stamps it with the commit too, and only a deployed page uses it, so nothing is cached while you work locally. If you upgrade a library, raise the number in `LIBS`.

There's still a **Live mode** toggle in the top right (on by default) if you want to force pure simulated mode for demos or offline use.

**Honest note for anyone evaluating this project:** the Yahoo Finance endpoints used here are not an official, documented, or supported public API, and the `r.jina.ai` proxy is a free third-party service with its own rate limits. Both can change or go down without notice. This project uses no paid market data API and no API keys — that's a deliberate trade-off to keep it a zero-cost, zero-signup static site. For production use, swap in a licensed data vendor (see `fetchQuote`/`fetchHistory` in `app.js` — they're the only two functions that would need to change).

## Forecasting methodology

The Forecast tab is not a prediction engine — it's a transparent statistical baseline:

1. Compute daily log returns over the trailing year.
2. Fit drift (μ, the mean daily log return) and volatility (σ, the standard deviation).
3. Project forward using the same lognormal model that underlies Black-Scholes: `S(t) = S₀ · exp((μ − ½σ²)t ± zσ√t)`.
4. Show the median path plus 68% (z=1) and 90% (z=1.645) confidence cones, the implied probability of the price finishing higher, and the annualized drift/volatility that drove the projection.

This says nothing about earnings, news, or flows — it's a risk range built purely from recent price behavior, and the UI says so directly.

## AI integration

Every tab (Analyse, Technical, Forecast, Options, Macro, Earnings, Heatmap, Backtest, Portfolio, Screener) has an "Ask AI" button that sends the data currently on screen to Claude for a short natural-language read — a bull/bear case, a plain-English explanation of the Greeks, a sector-rotation read on the heatmap, and so on.

**Why this needs a backend at all:** calling the Anthropic API directly from browser JavaScript would mean shipping your API key in public page source — anyone could read it from view-source and spend against your account. So the front-end (`app.js`, function `callClaude`) only ever sends plain prompt text to `ANTHROPIC_PROXY_URL`, a small serverless function (`api/claude.js`) that holds the real key server-side and forwards the request. The proxy fixes the model and a 500-token cap server-side too, so a visitor can't make it call an expensive model or return huge responses against your key — this endpoint is public and unauthenticated, since it's a portfolio demo, so keeping per-request cost low is a deliberate design choice, not an oversight.

### Deploying the AI proxy (one-time setup)

GitHub Pages only serves static files, so the proxy needs a separate host that can run server code. [Vercel](https://vercel.com)'s free tier works well for a single function like this:

1. Sign in to [vercel.com](https://vercel.com) with your GitHub account.
2. **Add New → Project**, import this `finterm-india` repo.
3. Leave the framework preset as "Other" and deploy — Vercel auto-detects `api/claude.js` as a serverless function and serves everything else (`index.html`, `app.js`, etc.) as static files.
4. In the new project's **Settings → Environment Variables**, add `ANTHROPIC_API_KEY` with your key from [console.anthropic.com](https://console.anthropic.com) (Production environment). Redeploy after adding it (Vercel doesn't pick up new env vars on an already-built deployment).
5. Note the deployment URL Vercel gives you (defaults to `https://<project-name>.vercel.app`).
6. If it's not exactly `https://finterm-india.vercel.app`, update `ANTHROPIC_PROXY_URL` near the top of the AI section in `app.js` to match, then commit and push — GitHub Pages will redeploy automatically.
7. `api/claude.js` only accepts requests from the `ALLOWED_ORIGIN` it's hardcoded to (your GitHub Pages URL). If you host the front-end elsewhere, update that constant too.

**Abuse protection.** Because the endpoint is public, `api/claude.js` also:

- rejects requests whose `Origin` (or `Referer`) isn't in `ALLOWED_ORIGINS`, before any spend. The CORS header alone only stops other websites; scripts ignore CORS. Headers can be forged, so treat this as a speed bump;
- rate-limits each IP (10 requests per 10 minutes) and caps each server instance at 300 requests per UTC day. These counters are in memory, so they reset when Vercel starts a new instance;
- returns only the answer text, never upstream error details.

For a hard ceiling, set a monthly spend limit for the key in the Anthropic Console.

Until this is deployed (or while its API key isn't working), the AI buttons tell visitors that AI analysis is coming soon, with the technical reason logged to the browser console, rather than failing silently or exposing a key — the rest of the terminal (live data, technical analysis, forecasting, options pricing, backtesting) works fully without it.

## Running locally

No build step, no dependencies required — it's plain HTML/CSS/JS. `fetch()` needs a real HTTP origin (not `file://`), so serve the folder with any static server:

```bash
# Python 3
python3 -m http.server 8000

# Node (no install needed)
npx serve .
```

```powershell
# Windows with nothing else installed — a zero-dependency server is included:
powershell -ExecutionPolicy Bypass -File serve.ps1
```

Then open `http://localhost:8000` (or `:8931` for `serve.ps1`).

### Tests

The calculation code (`lib.js`: indicators, Black-Scholes, the backtest and walk-forward engines, transactions and XIRR, alerts, portfolio risk, allocation and stress maths, the SIP planner, trade imports, capital gains, bond yields, rebalancing, backups, CSV export, caching, input validation) and the AI proxy (`api/claude.js`) have a dependency-free test suite:

```bash
node tests/run.js        # or: npm test
```

No Node? Serve the folder as above and open `/tests/index.html`; the same tests run in the browser. GitHub Actions runs them on every push and pull request, and only deploys to Pages if they pass.

## Deploying

### GitHub Pages (recommended — free, matches the included Actions workflow)

1. Push this repo to GitHub (see commands below if you haven't yet).
2. In the repo, go to **Settings → Pages → Build and deployment → Source**, select **GitHub Actions**.
3. Push to `main` — `.github/workflows/pages.yml` builds and deploys automatically.
4. Your live site will be at `https://<your-username>.github.io/<repo-name>/`.

```bash
git remote add origin https://github.com/<your-username>/<repo-name>.git
git branch -M main
git push -u origin main
```

### Netlify / Vercel

Drag the folder into Netlify, or run `vercel` in this directory — both auto-detect static sites with no config needed.

No environment variables are needed for live or simulated market data. For the AI features, deploy the backend proxy described above alongside it.

## Tech stack

HTML5 · CSS3 · Vanilla JavaScript · Chart.js · Yahoo Finance (unofficial, via direct fetch + CORS-proxy fallback) · Anthropic Claude API (via backend proxy, optional)

## Project structure

```
finterm-india/
├── index.html              # page layout: section bar, watchlist panel and all 15 tabs
├── style.css                # light and dark themes, computer, tablet and phone layouts
├── lib.js                   # pure, tested logic: indicators, Black-Scholes, backtests, portfolio maths, planner, cache, validation
├── data.js                  # seeded/fallback market data, RBI policy rates, macro figures, symbol search directory
├── data/                    # lists rebuilt by the refresh workflow: funds and their ISINs, ETFs and G-Secs, results dates and FII/DII flows
├── tools/                   # the scripts that rebuild them
├── app.js                   # data layer (live+fallback), UI, forecast model, charts
├── api/claude.js             # Vercel serverless proxy for the Ask AI buttons (separate deploy)
├── tests/run.js              # test suite (Node or browser via tests/index.html)
├── serve.ps1                 # zero-dependency local static server for Windows
├── .github/workflows/pages.yml  # GitHub Pages deploy on push to main
└── README.md
```

## Security

- The `Content-Security-Policy` tag at the top of `index.html` lists every address the page may load from or talk to, and the browser refuses the rest. When you add a data source, add its address to `connect-src`.
- Chart.js and the icon stylesheet carry an `integrity` hash, so a changed file is not used. pdf.js, which reads people's statements, is kept in `vendor/` and comes only from this site. `tests/run.js` checks the hashes.
- Google Fonts serves a different stylesheet to each browser, so it cannot carry a hash. It can only supply styles and fonts, never scripts.
- Portfolios stay in the visitor's own browser. `privacy.html` lists what is saved and what each outside service sees: update it when either changes.

## Licence

Copyright © 2026–2027 Srinjal Basu. All rights reserved. See [LICENSE](LICENSE): the code is here to read, not to reuse. Versions up to commit `4a69074` were published under the MIT License, which still applies to copies of them.
