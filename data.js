// FINTERM INDIA - Seeded market data
// Used as fallback when live Yahoo Finance fetch fails or LIVE_MODE is off.
// Price histories are synthetic but built around realistic anchor prices and
// realistic volatility per asset class (large-cap stocks ~1.5-2.5% daily vol,
// bonds/G-Secs ~0.2-0.4%, indices ~1%).

function seededRandom(seed) {
  var s = seed;
  return function () {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}

function genSeries(basePrice, days, volatility, seed, driftPerDay) {
  var rand = seededRandom(seed);
  var drift = driftPerDay || 0;
  var prices = [];
  var p = basePrice * (1 - drift * days * 0.5);
  for (var i = 0; i < days; i++) {
    var shock = (rand() - 0.5) * 2 * volatility;
    p = p * (1 + drift + shock);
    prices.push(Math.round(p * 100) / 100);
  }
  var scale = basePrice / prices[prices.length - 1];
  for (var j = 0; j < prices.length; j++) {
    prices[j] = Math.round(prices[j] * scale * 100) / 100;
  }
  return prices;
}

function genDates(days) {
  var dates = [];
  var d = new Date('2026-06-19');
  var count = 0;
  while (count < days) {
    if (d.getDay() !== 0 && d.getDay() !== 6) {
      dates.unshift(new Date(d).toISOString().slice(0, 10));
      count++;
    }
    d.setDate(d.getDate() - 1);
  }
  return dates;
}

var INSTRUMENTS = {
  'RELIANCE.NS': { name: 'Reliance Industries', type: 'stock', sector: 'Energy', price: 1485, mcapCr: 1985000, pe: 24.8, eps: 59.9, divYield: 0.4, beta: 0.92, roe: 0.091, grossMargin: 0.42, totalDebtCr: 312000, seed: 101, vol: 0.018 },
  'TCS.NS': { name: 'Tata Consultancy Services', type: 'stock', sector: 'IT', price: 3650, mcapCr: 1320000, pe: 27.1, eps: 134.7, divYield: 3.2, beta: 0.71, roe: 0.52, grossMargin: 0.45, totalDebtCr: 4200, seed: 102, vol: 0.014 },
  'HDFCBANK.NS': { name: 'HDFC Bank', type: 'stock', sector: 'Banking', price: 1720, mcapCr: 1280000, pe: 19.4, eps: 88.7, divYield: 1.1, beta: 1.05, roe: 0.165, grossMargin: null, totalDebtCr: null, seed: 103, vol: 0.016 },
  'INFY.NS': { name: 'Infosys', type: 'stock', sector: 'IT', price: 1520, mcapCr: 630000, pe: 24.2, eps: 62.8, divYield: 2.8, beta: 0.78, roe: 0.31, grossMargin: 0.34, totalDebtCr: 5400, seed: 104, vol: 0.015 },
  'ICICIBANK.NS': { name: 'ICICI Bank', type: 'stock', sector: 'Banking', price: 1295, mcapCr: 920000, pe: 18.6, eps: 69.6, divYield: 0.8, beta: 1.12, roe: 0.182, grossMargin: null, totalDebtCr: null, seed: 105, vol: 0.017 },
  'BHARTIARTL.NS': { name: 'Bharti Airtel', type: 'stock', sector: 'Telecom', price: 1810, mcapCr: 1050000, pe: 38.5, eps: 47.0, divYield: 0.6, beta: 0.88, roe: 0.21, grossMargin: 0.55, totalDebtCr: 198000, seed: 106, vol: 0.019 },
  'ITC.NS': { name: 'ITC Ltd', type: 'stock', sector: 'FMCG', price: 435, mcapCr: 545000, pe: 22.7, eps: 19.2, divYield: 3.4, beta: 0.58, roe: 0.28, grossMargin: 0.62, totalDebtCr: 1200, seed: 107, vol: 0.013 },
  'SBIN.NS': { name: 'State Bank of India', type: 'stock', sector: 'Banking', price: 825, mcapCr: 735000, pe: 9.8, eps: 84.2, divYield: 1.9, beta: 1.21, roe: 0.175, grossMargin: null, totalDebtCr: null, seed: 108, vol: 0.020 },
  'HINDUNILVR.NS': { name: 'Hindustan Unilever', type: 'stock', sector: 'FMCG', price: 2385, mcapCr: 560000, pe: 51.2, eps: 46.6, divYield: 1.7, beta: 0.45, roe: 0.78, grossMargin: 0.51, totalDebtCr: 800, seed: 109, vol: 0.012 },
  'LT.NS': { name: 'Larsen and Toubro', type: 'stock', sector: 'Energy', price: 3450, mcapCr: 485000, pe: 32.4, eps: 106.5, divYield: 0.8, beta: 1.18, roe: 0.142, grossMargin: 0.18, totalDebtCr: 145000, seed: 110, vol: 0.019 },
  'MARUTI.NS': { name: 'Maruti Suzuki', type: 'stock', sector: 'Auto', price: 13150, mcapCr: 415000, pe: 28.1, eps: 467.9, divYield: 1.2, beta: 0.85, roe: 0.144, grossMargin: 0.28, totalDebtCr: 2100, seed: 111, vol: 0.016 },
  'TMPV.NS': { name: 'Tata Motors Passenger Vehicles', type: 'stock', sector: 'Auto', price: 250, mcapCr: 92000, pe: null, eps: null, divYield: 0.5, beta: 1.45, roe: 0.31, grossMargin: 0.32, totalDebtCr: 89000, seed: 112, vol: 0.024 },
  'SUNPHARMA.NS': { name: 'Sun Pharma', type: 'stock', sector: 'Pharma', price: 1775, mcapCr: 425000, pe: 33.2, eps: 53.5, divYield: 0.7, beta: 0.62, roe: 0.158, grossMargin: 0.71, totalDebtCr: 4800, seed: 113, vol: 0.015 },
  'AXISBANK.NS': { name: 'Axis Bank', type: 'stock', sector: 'Banking', price: 1155, mcapCr: 355000, pe: 14.2, eps: 81.3, divYield: 0.1, beta: 1.15, roe: 0.165, grossMargin: null, totalDebtCr: null, seed: 114, vol: 0.018 },
  'KOTAKBANK.NS': { name: 'Kotak Mahindra Bank', type: 'stock', sector: 'Banking', price: 2145, mcapCr: 425000, pe: 18.9, eps: 113.5, divYield: 0.1, beta: 0.98, roe: 0.142, grossMargin: null, totalDebtCr: null, seed: 115, vol: 0.017 },
  'WIPRO.NS': { name: 'Wipro', type: 'stock', sector: 'IT', price: 510, mcapCr: 265000, pe: 23.4, eps: 21.8, divYield: 2.1, beta: 0.74, roe: 0.165, grossMargin: 0.31, totalDebtCr: 12800, seed: 116, vol: 0.016 },
  'NIFTYBEES.NS': { name: 'NIFTY 50 ETF', type: 'etf', sector: 'Equity', price: 262, mcapCr: 14500, pe: 23.2, eps: null, divYield: 1.1, beta: 1.0, roe: null, grossMargin: null, totalDebtCr: null, seed: 117, vol: 0.011, expenseRatio: 0.05 },
  'GOLDBEES.NS': { name: 'Gold ETF', type: 'etf', sector: 'Commodities', price: 68.4, mcapCr: 9200, pe: null, eps: null, divYield: 0, beta: 0.05, roe: null, grossMargin: null, totalDebtCr: null, seed: 118, vol: 0.009, expenseRatio: 0.45 },
  'JUNIORBEES.NS': { name: 'Nifty Next 50 ETF', type: 'etf', sector: 'Equity', price: 685, mcapCr: 3100, pe: 26.4, eps: null, divYield: 0.9, beta: 1.08, roe: null, grossMargin: null, totalDebtCr: null, seed: 119, vol: 0.013, expenseRatio: 0.20 },
  '^NSEI': { name: 'NIFTY 50 Index', type: 'index', sector: 'Index', price: 23565, mcapCr: null, pe: 22.4, eps: null, divYield: null, beta: 1.0, roe: null, grossMargin: null, totalDebtCr: null, seed: 120, vol: 0.010 },
  '^BSESN': { name: 'BSE SENSEX', type: 'index', sector: 'Index', price: 77210, mcapCr: null, pe: 23.1, eps: null, divYield: null, beta: 1.0, roe: null, grossMargin: null, totalDebtCr: null, seed: 121, vol: 0.010 },
  'LIQUIDBEES.NS': { name: 'Liquid Bond ETF', type: 'bond', sector: 'Bonds', price: 1000, mcapCr: 6500, pe: null, eps: null, divYield: 6.2, beta: 0.02, roe: null, grossMargin: null, totalDebtCr: null, seed: 122, vol: 0.002, expenseRatio: 0.08 }
};

var DEFAULT_RANGE_DAYS = { '1mo': 22, '3mo': 65, '6mo': 130, '1y': 260, '2y': 520, '5y': 1300 };

function getSeededHistory(symbol, rangeKey) {
  var inst = INSTRUMENTS[symbol];
  if (!inst) return null;
  var days = DEFAULT_RANGE_DAYS[rangeKey] || 130;
  var prices = genSeries(inst.price, days, inst.vol, inst.seed, 0.0003);
  var dates = genDates(days);
  return { prices: prices, dates: dates };
}

function getSeededQuote(symbol) {
  var inst = INSTRUMENTS[symbol];
  if (!inst) return null;
  var hist = getSeededHistory(symbol, '3mo');
  var prices = hist.prices;
  var last = prices[prices.length - 1];
  var prev = prices[prices.length - 2];
  var chg = Math.round((last - prev) * 100) / 100;
  var chgPct = Math.round((chg / prev) * 10000) / 100;
  var yearHist = getSeededHistory(symbol, '1y');
  var lo52 = Math.min.apply(null, yearHist.prices);
  var hi52 = Math.max.apply(null, yearHist.prices);
  var rand = seededRandom(inst.seed + 7);
  var vol = Math.round((2000000 + rand() * 8000000));
  return {
    sym: symbol, name: inst.name, type: inst.type, sector: inst.sector,
    price: last, chg: chg, chgPct: chgPct,
    mcapCr: inst.mcapCr, mcap: inst.mcapCr ? inst.mcapCr * 1e7 : null,
    volume: vol, lo52: Math.round(lo52 * 100) / 100, hi52: Math.round(hi52 * 100) / 100,
    pe: inst.pe, eps: inst.eps, divYield: inst.divYield, beta: inst.beta,
    roe: inst.roe, grossMargin: inst.grossMargin, totalDebtCr: inst.totalDebtCr,
    expenseRatio: inst.expenseRatio || null
  };
}

var TICKER_SEED = [
  { s: 'NIFTY 50', sym: '^NSEI' }, { s: 'SENSEX', sym: '^BSESN' },
  { s: 'RELIANCE', sym: 'RELIANCE.NS' }, { s: 'TCS', sym: 'TCS.NS' },
  { s: 'HDFCBANK', sym: 'HDFCBANK.NS' }, { s: 'INFY', sym: 'INFY.NS' },
  { s: 'SBIN', sym: 'SBIN.NS' }, { s: 'ICICIBANK', sym: 'ICICIBANK.NS' }
];

// Entries with `ySym` are fetched live from Yahoo Finance (FX and volatility index
// tickers exist there) and overwrite `v`/`s` on load - `v`/`s` here are just the
// seeded fallback shown until that resolves (or if live fetch fails). Entries without
// `ySym` are periodic official releases (RBI/MOSPI) with no market ticker to poll -
// these stay pinned to their last known release, same as any real terminal would show
// them, and are labeled "as of" rather than implied to be live.
// RBI policy rates - the one place to update after each MPC meeting. app.js uses repo
// as the risk-free rate (options, backtest Sharpe) and shows all three on the Macro tab.
// SDF and MSF sit 25bp either side of repo (the RBI's policy corridor).
var RBI_POLICY = { repo: 6.00, sdf: 5.75, msf: 6.25, asOf: '4 Dec 2026', change: '+50bp at the 4 Dec 2026 MPC', stance: 'Calibrated tightening', next: '3-5 Feb 2027' };

// Typed in from the official releases; there is no free live feed for them. After updating a
// figure, update its date here and MACRO_CHECKED: the Macro tab warns once that is 45 days old.
// Sources: CPI, GDP, unemployment (MoSPI), WPI (DPIIT), reserves (RBI weekly supplement).
// Index funds that stand in for each category's benchmark in "Funds vs index". Their NAVs include
// dividends and costs, so they are what you could have bought instead (NSE's total return indexes
// have no free feed). Categories not listed here have no fair single benchmark.
var FUND_BENCHMARKS = [
  { match: /^large cap$/i, code: '120716', name: 'Nifty 50' },
  { match: /^mid cap$/i, code: '147622', name: 'Nifty Midcap 150' },
  { match: /^small cap$/i, code: '147623', name: 'Nifty Smallcap 250' },
  { match: /^(flexi cap|multi cap|large & mid cap|focused|value|contra|dividend yield|elss|elss- ?tax saver|sectoral.*|thematic)$/i, code: '147625', name: 'Nifty 500' }
];

// Capital gains rules used by the Portfolio tab's tax view, checked against the FY 2026-27 tax
// tables of two fund houses. They hold for sales from FY 2025-26 (`from`) to `to`; sales in
// other years show their gains without a tax estimate. Check them after every Budget.
var TAX_RULES = { checked: '2026-12-24', from: 2025, to: 2026, equityShort: 20, long: 12.5, equityExempt: 125000 };

var MACRO_CHECKED = '2026-12-24';
var MACRO_DATA = [
  { l: 'RBI repo rate', v: RBI_POLICY.repo.toFixed(2) + '%', s: RBI_POLICY.change, c: 'dn' },
  { l: 'CPI inflation YoY', v: '6.17%', s: 'Nov 2026, provisional - above the RBI\'s 2-6% band', c: 'dn' },
  { l: 'India GDP growth', v: '7.9%', s: 'Q2 FY27 (Jul-Sep 2026), real', c: 'up' },
  { l: 'Unemployment', v: '4.7%', s: 'Nov 2026, age 15 and over (PLFS)', c: 'neu' },
  { l: '10Y G-Sec yield', v: '7.27%', s: 'Close on 23 Dec 2026 - not live', c: 'neu' },
  { l: 'INR per USD', v: '--', s: 'Loading the live price', c: 'neu', ySym: 'INR=X' },
  { l: 'India VIX', v: '--', s: 'Loading the live price', c: 'neu', ySym: '^INDIAVIX' },
  { l: 'WPI inflation', v: '11.92%', s: 'Nov 2026, provisional', c: 'dn' },
  { l: 'Forex reserves', v: 'USD 702.0B', s: 'Week ended 11 Dec 2026', c: 'neu' }
];
// Macro chart. CPI: all-India combined, year on year, base 2024=100 (the series starts in
// January 2026), from MoSPI's November 2026 release; null = not published yet. Repo: rate in
// force at the end of each month (5.25% until the 7 Oct 2026 MPC).
var MACRO_HISTORY = {
  months: ['Jan 26', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec 26'],
  cpi: [2.74, 3.21, 3.40, 3.48, 3.93, 4.38, 4.45, 4.83, 5.54, 6.09, 6.17, null],
  repo: [5.25, 5.25, 5.25, 5.25, 5.25, 5.25, 5.25, 5.25, 5.25, 5.50, 5.50, 6.00]
};

var HEATMAP_DATA = {
  sector: [
    { s: 'RELIANCE', n: 'Energy', chg: 0.85 }, { s: 'LT', n: 'L and T', chg: 0.42 },
    { s: 'TCS', n: 'TCS', chg: -0.32 }, { s: 'INFY', n: 'Infosys', chg: 0.18 }, { s: 'WIPRO', n: 'Wipro', chg: -0.85 },
    { s: 'HDFCBANK', n: 'HDFC Bk', chg: 0.61 }, { s: 'ICICIBANK', n: 'ICICI', chg: 0.94 }, { s: 'SBIN', n: 'SBI', chg: 1.02 }, { s: 'AXISBANK', n: 'Axis', chg: -0.22 },
    { s: 'ITC', n: 'ITC', chg: -0.18 }, { s: 'HINDUNILVR', n: 'HUL', chg: 0.34 },
    { s: 'MARUTI', n: 'Maruti', chg: 1.45 }, { s: 'TMPV', n: 'Tata Mtr PV', chg: 2.18 },
    { s: 'SUNPHARMA', n: 'Sun Pharma', chg: -0.55 }, { s: 'BHARTIARTL', n: 'Airtel', chg: 0.72 }
  ],
  nifty50: [
    { s: 'TMPV', chg: 2.18 }, { s: 'MARUTI', chg: 1.45 }, { s: 'SBIN', chg: 1.02 }, { s: 'ICICIBANK', chg: 0.94 },
    { s: 'RELIANCE', chg: 0.85 }, { s: 'BHARTIARTL', chg: 0.72 }, { s: 'HDFCBANK', chg: 0.61 }, { s: 'HINDUNILVR', chg: 0.34 },
    { s: 'LT', chg: 0.42 }, { s: 'INFY', chg: 0.18 }, { s: 'NIFTY50', chg: 0.42 }, { s: 'TCS', chg: -0.32 },
    { s: 'AXISBANK', chg: -0.22 }, { s: 'ITC', chg: -0.18 }, { s: 'SUNPHARMA', chg: -0.55 }, { s: 'WIPRO', chg: -0.85 },
    { s: 'KOTAKBANK', chg: 0.28 }, { s: 'M&M', chg: 1.12 }, { s: 'ASIANPAINT', chg: -0.41 }, { s: 'TITAN', chg: 0.66 },
    { s: 'ULTRACEMCO', chg: 0.51 }, { s: 'NESTLEIND', chg: -0.12 }, { s: 'BAJFINANCE', chg: 0.88 }, { s: 'POWERGRID', chg: 0.22 }, { s: 'NTPC', chg: 0.35 }
  ],
  indices: [
    { s: 'NIFTY50', n: 'NSE', chg: 0.42 }, { s: 'SENSEX', n: 'BSE', chg: 0.38 }, { s: 'NIFTYBANK', n: 'Banking', chg: 0.55 },
    { s: 'NIFTYIT', n: 'IT', chg: -0.28 }, { s: 'NIFTYAUTO', n: 'Auto', chg: 1.32 }, { s: 'NIFTYFMCG', n: 'FMCG', chg: 0.15 },
    { s: 'NIFTYPHARMA', n: 'Pharma', chg: -0.48 }, { s: 'NIFTYMETAL', n: 'Metal', chg: 0.92 }, { s: 'NIFTYREALTY', n: 'Realty', chg: 1.08 },
    { s: 'NIFTYENERGY', n: 'Energy', chg: 0.61 }, { s: 'NIFTYMIDCAP', n: 'Midcap 50', chg: 0.78 }, { s: 'NIFTYSMLCAP', n: 'Smallcap 100', chg: 0.95 }
  ],
  global: [
    { s: 'NIFTY50', n: 'India', chg: 0.42 }, { s: 'SPX', n: 'S and P 500', chg: 0.31 }, { s: 'DJI', n: 'Dow', chg: 0.24 },
    { s: 'IXIC', n: 'Nasdaq', chg: 0.49 }, { s: 'N225', n: 'Nikkei', chg: -0.55 }, { s: 'HSI', n: 'HangSeng', chg: 1.22 },
    { s: 'FTSE', n: 'FTSE', chg: -0.18 }, { s: 'DAX', n: 'DAX', chg: 0.82 }, { s: 'SSE', n: 'Shanghai', chg: -0.42 },
    { s: 'KOSPI', n: 'S.Korea', chg: 0.68 }, { s: 'BVSP', n: 'Brazil', chg: -0.88 }, { s: 'AXJO', n: 'Australia', chg: 0.27 }
  ]
};

// ---------- SEARCH DIRECTORY ----------
// Used to power the stock-search autocomplete across the terminal. Covers far more
// symbols than INSTRUMENTS (which only carries seeded fundamentals for offline mode) —
// anything here (or typed fresh) can still be fetched live by symbol.
var SYMBOL_DIRECTORY = (function () {
  var extra = [
    { sym: 'ADANIENT.NS', name: 'Adani Enterprises', sector: 'Diversified' },
    { sym: 'ADANIPORTS.NS', name: 'Adani Ports and SEZ', sector: 'Infrastructure' },
    { sym: 'ASIANPAINT.NS', name: 'Asian Paints', sector: 'FMCG' },
    { sym: 'BAJFINANCE.NS', name: 'Bajaj Finance', sector: 'Financials' },
    { sym: 'BAJAJFINSV.NS', name: 'Bajaj Finserv', sector: 'Financials' },
    { sym: 'BPCL.NS', name: 'Bharat Petroleum', sector: 'Energy' },
    { sym: 'CIPLA.NS', name: 'Cipla', sector: 'Pharma' },
    { sym: 'COALINDIA.NS', name: 'Coal India', sector: 'Energy' },
    { sym: 'DIVISLAB.NS', name: 'Divis Laboratories', sector: 'Pharma' },
    { sym: 'DRREDDY.NS', name: 'Dr Reddys Labs', sector: 'Pharma' },
    { sym: 'EICHERMOT.NS', name: 'Eicher Motors', sector: 'Auto' },
    { sym: 'GRASIM.NS', name: 'Grasim Industries', sector: 'Materials' },
    { sym: 'HCLTECH.NS', name: 'HCL Technologies', sector: 'IT' },
    { sym: 'HDFCLIFE.NS', name: 'HDFC Life Insurance', sector: 'Financials' },
    { sym: 'HEROMOTOCO.NS', name: 'Hero MotoCorp', sector: 'Auto' },
    { sym: 'HINDALCO.NS', name: 'Hindalco Industries', sector: 'Materials' },
    { sym: 'INDUSINDBK.NS', name: 'IndusInd Bank', sector: 'Banking' },
    { sym: 'JSWSTEEL.NS', name: 'JSW Steel', sector: 'Materials' },
    { sym: 'M&M.NS', name: 'Mahindra and Mahindra', sector: 'Auto' },
    { sym: 'NESTLEIND.NS', name: 'Nestle India', sector: 'FMCG' },
    { sym: 'NTPC.NS', name: 'NTPC Ltd', sector: 'Energy' },
    { sym: 'ONGC.NS', name: 'Oil and Natural Gas Corp', sector: 'Energy' },
    { sym: 'POWERGRID.NS', name: 'Power Grid Corp', sector: 'Energy' },
    { sym: 'SBILIFE.NS', name: 'SBI Life Insurance', sector: 'Financials' },
    { sym: 'SHREECEM.NS', name: 'Shree Cement', sector: 'Materials' },
    { sym: 'TATACONSUM.NS', name: 'Tata Consumer Products', sector: 'FMCG' },
    { sym: 'TATASTEEL.NS', name: 'Tata Steel', sector: 'Materials' },
    { sym: 'TECHM.NS', name: 'Tech Mahindra', sector: 'IT' },
    { sym: 'TITAN.NS', name: 'Titan Company', sector: 'FMCG' },
    { sym: 'ULTRACEMCO.NS', name: 'UltraTech Cement', sector: 'Materials' },
    { sym: 'UPL.NS', name: 'UPL Ltd', sector: 'Chemicals' },
    { sym: 'ETERNAL.NS', name: 'Eternal (Zomato)', sector: 'Consumer' },
    { sym: 'TMCV.NS', name: 'Tata Motors (commercial vehicles)', sector: 'Auto' },
    { sym: 'APOLLOHOSP.NS', name: 'Apollo Hospitals Enterprise', sector: 'Healthcare' },
    { sym: 'BSE.NS', name: 'BSE', sector: 'Financial Services' },
    { sym: 'BAJAJ-AUTO.NS', name: 'Bajaj Auto', sector: 'Auto' },
    { sym: 'BEL.NS', name: 'Bharat Electronics', sector: 'Capital Goods' },
    { sym: 'INDIGO.NS', name: 'InterGlobe Aviation', sector: 'Services' },
    { sym: 'JIOFIN.NS', name: 'Jio Financial Services', sector: 'Financial Services' },
    { sym: 'MAXHEALTH.NS', name: 'Max Healthcare Institute', sector: 'Healthcare' },
    { sym: 'SHRIRAMFIN.NS', name: 'Shriram Finance', sector: 'Financial Services' },
    { sym: 'TRENT.NS', name: 'Trent', sector: 'Consumer Services' },
    { sym: 'DMART.NS', name: 'Avenue Supermarts (DMart)', sector: 'Retail' },
    { sym: 'PAYTM.NS', name: 'One 97 Communications (Paytm)', sector: 'Fintech' },
    { sym: 'IRCTC.NS', name: 'Indian Railway Catering and Tourism', sector: 'Services' },
    { sym: 'PIDILITIND.NS', name: 'Pidilite Industries', sector: 'Chemicals' },
    { sym: 'DLF.NS', name: 'DLF Ltd', sector: 'Realty' },
    { sym: 'VEDL.NS', name: 'Vedanta Ltd', sector: 'Materials' },
    { sym: 'PNB.NS', name: 'Punjab National Bank', sector: 'Banking' },
    { sym: 'BANKBARODA.NS', name: 'Bank of Baroda', sector: 'Banking' },
    { sym: 'YESBANK.NS', name: 'Yes Bank', sector: 'Banking' },
    { sym: 'IDEA.NS', name: 'Vodafone Idea', sector: 'Telecom' },
    { sym: '^NSEBANK', name: 'NIFTY BANK Index', sector: 'Index' },
    { sym: '^CNXIT', name: 'NIFTY IT Index', sector: 'Index' }
  ];
  var seen = {}, out = [];
  Object.keys(INSTRUMENTS).forEach(function (s) {
    seen[s] = true;
    out.push({ sym: s, name: INSTRUMENTS[s].name, sector: INSTRUMENTS[s].sector });
  });
  extra.forEach(function (e) { if (!seen[e.sym]) { seen[e.sym] = true; out.push(e); } });
  out.sort(function (a, b) { return a.sym < b.sym ? -1 : 1; });
  return out;
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { INSTRUMENTS: INSTRUMENTS, getSeededHistory: getSeededHistory, getSeededQuote: getSeededQuote, TICKER_SEED: TICKER_SEED, MACRO_DATA: MACRO_DATA, HEATMAP_DATA: HEATMAP_DATA, MACRO_HISTORY: MACRO_HISTORY, MACRO_CHECKED: MACRO_CHECKED, RBI_POLICY: RBI_POLICY, SYMBOL_DIRECTORY: SYMBOL_DIRECTORY };
}
