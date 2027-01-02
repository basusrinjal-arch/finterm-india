function $(id) { return document.getElementById(id); }

var YF1 = 'https://query1.finance.yahoo.com/v8/finance/chart/';
var CORS_PROXY = 'https://r.jina.ai/';
var RBI_REPO = RBI_POLICY.repo / 100; // single source of truth in data.js
var LIVE_MODE = true;

// Network robustness:
// - every request has a timeout, so a stalled proxy can't leave a spinner up forever;
// - responses are cached briefly and identical in-flight requests are shared;
// - after 4 failures in a row, live calls pause for 60s (the last closes are shown, with
//   their date) instead of hammering a rate-limited proxy.
var DIRECT_TIMEOUT_MS = 6000, PROXY_TIMEOUT_MS = 12000;
var TTL = { quote: 30000, history: 10 * 60000 };
var netCache = createCache();
var netBreaker = createBreaker(4, 60000);

function fetchWithTimeout(url, ms, init) {
  init = init || {};
  if (typeof AbortController === 'undefined') return fetch(url, init);
  var ctl = new AbortController();
  var timer = setTimeout(function () { ctl.abort(); }, ms);
  init.signal = ctl.signal;
  return fetch(url, init).then(function (r) { clearTimeout(timer); return r; }, function (e) {
    clearTimeout(timer);
    throw ctl.signal.aborted ? new Error('timed out after ' + ms / 1000 + 's') : e;
  });
}

// fetchJSON: try a direct cross-origin fetch first; if that throws (Yahoo's unofficial
// endpoints don't send CORS headers on most hosts), retry through r.jina.ai, a public
// read-only fetch proxy that returns the target response wrapped in a small text
// preamble - strip that preamble and parse the JSON payload underneath.
function fetchJSONUncached(url, bestEffort) {
  if (bestEffort) return fetchRaw(url); // known-flaky extras must not trip the breaker
  if (!netBreaker.allow()) return Promise.reject(new Error('live data paused after repeated failures; retrying in under a minute'));
  return fetchRaw(url)
    .then(function (v) { netBreaker.success(); updateStatusBar(); return v; },
      function (e) { netBreaker.failure(); updateStatusBar(); throw e; });
}
function fetchRaw(url) {
  return fetchWithTimeout(url, DIRECT_TIMEOUT_MS, { headers: { Accept: 'application/json' } })
    .then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
    .catch(function () {
      return fetchWithTimeout(CORS_PROXY + url, PROXY_TIMEOUT_MS)
        .then(function (r) { if (!r.ok) throw new Error('proxy http ' + r.status); return r.text(); })
        .then(function (text) {
          var marker = 'Markdown Content:\n';
          var idx = text.indexOf(marker);
          var jsonStr = idx >= 0 ? text.slice(idx + marker.length) : text;
          return JSON.parse(jsonStr.trim());
        });
    });
}
function fetchJSON(url, ttlMs, bestEffort) {
  return netCache.get(url, ttlMs || TTL.quote, function () { return fetchJSONUncached(url, bestEffort); });
}
// Yahoo's stock prices, once nseStocks is there to correct them for splits (or has failed to load).
function fetchPrices(url, ttlMs) {
  return Promise.all([fetchJSON(url, ttlMs), loadStocks()]).then(function (a) { return a[0]; });
}

// ---------- LOCAL STORAGE (portfolio + alerts survive a reload) ----------
// port (finterm.portfolio.v1) is the pre-transactions format: read once to migrate, never written.
var STORE_KEYS = { port: 'finterm.portfolio.v1', txns: 'finterm.txns.v1', alerts: 'finterm.alerts.v1', watch: 'finterm.watchlist.v1', lists: 'finterm.watchlists.v2', targets: 'finterm.targets.v1' };
function loadStored(key, sanitize) {
  try { return sanitize(JSON.parse(localStorage.getItem(key) || '[]')); } catch (e) { return []; }
}
function saveStored(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { console.warn('Could not save ' + key + ':', e.message); }
}
function saveTxns() { saveStored(STORE_KEYS.txns, txns); }
function saveAlerts() { saveStored(STORE_KEYS.alerts, alerts); }
// `watch` is the open list's symbols: the same array as watchLists.lists[active].syms
function saveWatch() { watchLists.lists[watchLists.active].syms = watch; saveStored(STORE_KEYS.lists, watchLists); }
function loadTxns() {
  var raw = null;
  try { raw = localStorage.getItem(STORE_KEYS.txns); } catch (e) {}
  if (raw != null) { try { return sanitizeTxns(JSON.parse(raw)); } catch (e) { return []; } }
  var migrated = legacyToTxns(loadStored(STORE_KEYS.port, function (a) { return a; }));
  if (migrated.length) saveStored(STORE_KEYS.txns, migrated);
  return migrated;
}

// port: holdings derived from txns (see rebuildPort), with their latest prices.
var CH = {}, port = [], txns = [], watch = [], watchLists = { active: 0, lists: [{ name: 'My picks', syms: [] }] }, wlSort = 'own', alerts = [], tdata = null, btResult = null, curA = null, lastForecast = null;
var inds = { sma: true, bb: false, rsi: false, macd: false, vol: false, ema: false, atr: false, st: false, vwap: false };

function fIN(n) {
  if (n == null || isNaN(n)) return 'N/A';
  var abs = Math.abs(n), sign = n < 0 ? '-' : '';
  if (abs >= 1e7) return sign + '₹' + (abs / 1e7).toFixed(2) + 'Cr';
  if (abs >= 1e5) return sign + '₹' + (abs / 1e5).toFixed(2) + 'L';
  return sign + '₹' + abs.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}
function fINp(n) { if (n == null || isNaN(n)) return 'N/A'; return '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function fMCr(crores) {
  if (crores == null || isNaN(crores)) return 'N/A';
  var a = Math.abs(crores), s = crores < 0 ? '-₹' : '₹';
  if (a >= 1e5) return s + (a / 1e5).toFixed(2) + 'L Cr';
  return s + a.toLocaleString('en-IN', { maximumFractionDigits: a < 10 ? 2 : 0 }) + ' Cr';
}
function fV(n) { if (!n) return 'N/A'; if (n >= 1e7) return (n / 1e7).toFixed(2) + 'Cr'; if (n >= 1e5) return (n / 1e5).toFixed(2) + 'L'; if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'; return '' + n; }
function f2(n) { return n == null || isNaN(n) ? 'N/A' : Number(n).toFixed(2); }
function f1(n) { return n == null || isNaN(n) ? 'N/A' : Number(n).toFixed(1); }
function ir(k, v) { return '<div class="ir"><span>' + k + '</span><span>' + v + '</span></div>'; }
function dC(id) { if (CH[id]) { try { CH[id].destroy(); } catch (e) {} delete CH[id]; } }

// ---------- DATA LAYER (live fetch; else the last NSE close or the chart saved on this device) ----------
// Simulated prices and sample figures are for the Live switch being off, and only that: with it on,
// a price that can't be loaded is an old real one with its date, or nothing.

// NSE's own P/E, yield and market cap, with their date.
function addFigures(quote, st) {
  var nse = nseFigures(st, quote.sym);
  if (nse) { quote.fundSrc = 'nse'; quote.figDate = nse.date; quote.pe = nse.pe; quote.eps = nse.eps; quote.divYield = nse.divYield; quote.mcapCr = nse.mcapCr; }
  return quote;
}
// What to show when a live price can't be loaded: the last close NSE (or BSE, for SENSEX) published
// (src 'close', with its date), otherwise null.
function fallbackQuote(symbol) {
  return Promise.all([loadStocks(), loadListed()]).then(function (a) {
    var q = closeQuote(a[0], symbol);
    if (q) { q.name = directoryName(symbol) || shortSym(symbol); return addFigures(q, a[0]); }
    return listedQuote(a[1] && a[1].bySym[symbol]);
  });
}

function fetchQuote(symbol, callback) {
  if (!LIVE_MODE) {
    var seeded = getSeededQuote(symbol);
    if (!seeded) { callback(null, new Error('Unknown symbol in seeded data: ' + symbol)); return; }
    seeded.src = 'seeded'; seeded.sampled = true;
    setTimeout(function () { callback(seeded, null); }, 150);
    return;
  }
  // a year, so the same answer can be kept for the charts without internet. range comes first to
  // keep this apart from fetchHistory's request, whose answer is reused for 10 minutes.
  fetchPrices(YF1 + encodeURIComponent(symbol) + '?range=1y&interval=1d&includePrePost=false')
    .then(function (cd) {
      if (!cd || !cd.chart || !cd.chart.result || !cd.chart.result.length) throw new Error('no data for ' + symbol);
      var res = cd.chart.result[0], meta = res.meta;
      var price = meta.regularMarketPrice || meta.previousClose || meta.chartPreviousClose || 0;
      var dc = dayChange(nseStocks, symbol, price, meta, res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close);
      var off = meta.regularMarketTime > 0 && officialClose(nseStocks, symbol, isoIST(meta.regularMarketTime));
      if (off) { price = off.price; dc = off; }
      var hist = null;
      try { hist = parseChartHistory(cd, symbol); } catch (e) { /* a price without a history */ }
      var yr = demergerRange(nseStocks, hist, symbol, price) || trueRange(nseStocks, symbol, price, isoIST(meta.regularMarketTime || Date.now() / 1000), meta.fiftyTwoWeekHigh, meta.fiftyTwoWeekLow);
      var quote = {
        sym: symbol, name: meta.longName || meta.shortName || symbol, price: price, chg: dc.chg, chgPct: dc.chgPct,
        mcap: meta.marketCap, volume: meta.regularMarketVolume,
        lo52: yr.lo, hi52: yr.hi, src: 'live'
      };
      if (hist) { keepChart(symbol, '1y', hist); quote.hist = hist; }
      return loadStocks().then(function (st) { return addFigures(quote, st); });
    })
    .then(function (quote) { callback(quote, null); })
    .catch(function (e) {
      console.warn('Live fetch failed for ' + symbol + ', using the last close:', e.message);
      fallbackQuote(symbol).then(function (q) { callback(q, q ? null : e); });
    });
}

// Daily bars from Yahoo's chart endpoint, corrected for splits, demergers and bars on NSE holidays.
// Throws if there are none.
function parseChartHistory(d, symbol) {
  if (!d || !d.chart || !d.chart.result || !d.chart.result.length) throw new Error('no data');
  var res = d.chart.result[0], ts = res.timestamp || [], qd = res.indicators.quote[0] || {};
  var rawCloses = qd.close || [], rawOpens = qd.open || [], rawVols = qd.volume || [], rawHighs = qd.high || [], rawLows = qd.low || [];
  var rawAdj = (res.indicators.adjclose && res.indicators.adjclose[0] && res.indicators.adjclose[0].adjclose) || null;
  // prices: as traded (charts, indicators). adjPrices: dividend-adjusted (backtests,
  // so strategy and buy-and-hold both include dividends). Rows with no close are
  // dropped from every array together, so they stay aligned.
  var prices = [], dates = [], opens = [], adj = [], volumes = [], highs = [], lows = [];
  for (var i = 0; i < rawCloses.length; i++) {
    if (rawCloses[i] != null) {
      prices.push(Math.round(rawCloses[i] * 100) / 100);
      dates.push(new Date(ts[i] * 1000).toISOString().slice(0, 10));
      opens.push(rawOpens[i] != null ? rawOpens[i] : null);
      highs.push(rawHighs[i] != null ? rawHighs[i] : null); lows.push(rawLows[i] != null ? rawLows[i] : null);
      adj.push(rawAdj && rawAdj[i] != null ? rawAdj[i] : rawCloses[i]);
      volumes.push(rawVols[i] != null ? rawVols[i] : null);
    }
  }
  if (!prices.length) throw new Error('empty series');
  var h = dropHolidays({ prices: prices, dates: dates, volumes: volumes, opens: opens, highs: highs, lows: lows, adjPrices: adj, adjusted: !!rawAdj, src: 'live' }, symbol, nseHol);
  return adjustDemergers(repairSplits(h, splitsOf(nseStocks, symbol)), demergersOf(nseStocks, symbol));
}

function fetchHistory(symbol, rangeKey, callback) {
  if (!LIVE_MODE) {
    var seeded = getSeededHistory(symbol, rangeKey);
    if (!seeded) { callback(null, new Error('Unknown symbol: ' + symbol)); return; }
    seeded.src = 'seeded';
    setTimeout(function () { callback(seeded, null); }, 150);
    return;
  }
  fetchPrices(YF1 + encodeURIComponent(symbol) + '?interval=1d&range=' + rangeKey + '&includePrePost=false', TTL.history)
    .then(function (d) { var h = parseChartHistory(d, symbol); keepChart(symbol, rangeKey, h); return h; })
    .catch(function (e) {
      console.warn('Live history failed for ' + symbol + ', looking for a saved chart:', e.message);
      return chartQueue.then(function () { return readChart(symbol); }).then(function (rec) { var s = pickSaved(rec, rangeKey); if (!s) throw e; return s; });
    })
    .then(function (h) { callback(h, null); }, function (e) { callback(null, e); });
}
// What to say when there is neither, and where prices came from when they aren't live.
function noHistory(sym) {
  return navigator.onLine ? 'The prices of ' + shortSym(sym) + ' did not load. Check the symbol, or try again in a minute.'
    : 'There is no internet, and no chart of ' + shortSym(sym) + ' this long is saved on this device. Charts of a year or more are kept when they load.';
}
function histNote(h, who) {
  return h.src === 'saved' ? 'Live prices did not load, so this uses the chart' + (who ? ' of ' + who : '') + ' saved on this device on ' + savedTime(h.savedAt) + '. '
    : h.src === 'seeded' ? 'SIMULATED PRICES' + (who ? ' for ' + who : '') + ': live mode is off, so this says nothing about the real market. ' : '';
}

// One session of 5-minute prices. There is no simulated version: cb gets null if it can't load.
function fetchIntraday(symbol, cb) {
  if (!LIVE_MODE) { cb(null, new Error('live mode is off')); return; }
  fetchPrices(YF1 + encodeURIComponent(symbol) + '?interval=5m&range=1d&includePrePost=false')
    .then(function (d) { var day = parseIntraday(d), off = officialClose(nseStocks, symbol, day.date); day.prev = truePrev(nseStocks, symbol, day.date, day.prev); if (off) { day.price = off.price; day.prev = off.price - off.chg; } return day; })
    .then(function (day) { cb(day, null); }, function (e) { console.warn('One-day prices failed for ' + symbol + ':', e.message); cb(null, e); });
}
// The chart for a period on Analyse and Technical: { day } for 1D, otherwise a daily history. If
// the live one doesn't load, the copy kept on this device (src 'saved', with savedAt).
function fetchRange(symbol, range, cb) {
  if (range !== '1d') { fetchHistory(symbol, range, cb); return; }
  fetchIntraday(symbol, function (day, e) {
    if (day) { keepChart(symbol, '1d', day); cb({ day: day }, null); return; }
    if (!LIVE_MODE) { cb(null, e); return; }
    chartQueue.then(function () { return readChart(symbol); }).then(function (rec) { var s = pickSaved(rec, '1d'); cb(s, s ? null : e); });
  });
}

// ---------- CHARTS KEPT ON THIS DEVICE ----------
// The charts of the last stocks opened, in the browser's cache storage: too big for localStorage,
// which holds the portfolio. They are used only when live prices don't load, and always shown with
// the time they were saved. sw.js knows the name too, so that an update doesn't delete them.
var CHART_CACHE = 'finterm-charts-1', MAX_CHARTS = 60, chartQueue = Promise.resolve();
function chartKey(sym) { return new URL('saved-charts/' + encodeURIComponent(sym), location.href.split(/[?#]/)[0]).href; }
function readChart(sym) {
  if (!window.caches) return Promise.resolve(null);
  return caches.open(CHART_CACHE).then(function (c) { return c.match(chartKey(sym)); }).then(function (r) { return r ? r.json() : null; }).catch(function () { return null; });
}
// Shorter histories aren't kept, as they are cut from the year that comes with every price.
function keepChart(sym, range, d) {
  if (!window.caches || (range !== '1d' && CHART_MONTHS[range] < 12)) return;
  var t = Date.now();
  chartQueue = chartQueue.then(function () { return readChart(sym); }).then(function (rec) {
    rec = rec || { daily: {} }; rec.t = t;
    if (range === '1d') rec.day = { t: t, d: { date: d.date, labels: d.labels, prices: d.prices, prev: d.prev, price: d.price } };
    else rec.daily[range] = { t: t, h: d };
    return caches.open(CHART_CACHE).then(function (c) {
      return c.put(chartKey(sym), new Response(JSON.stringify(rec), { headers: { 'Content-Type': 'application/json', 'X-Saved': String(t) } })).then(function () { return dropOldCharts(c); });
    });
  }).catch(function (e) { console.warn('Chart not kept for offline use:', e.message); });
}
function dropOldCharts(c) {
  return c.keys().then(function (keys) {
    if (keys.length <= MAX_CHARTS) return;
    return Promise.all(keys.map(function (k) { return c.match(k).then(function (r) { return { k: k, t: +(r && r.headers.get('X-Saved')) || 0 }; }); })).then(function (all) {
      all.sort(function (a, b) { return a.t - b.t; });
      return Promise.all(all.slice(0, all.length - MAX_CHARTS).map(function (x) { return c.delete(x.k); }));
    });
  });
}
function savedTime(t) { return new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }); }
function savedBadge(t) { return ' <span class="src-badge src-nse" title="Kept on this device the last time this chart loaded">SAVED ' + savedTime(t) + '</span>'; }

// Lighter-weight than fetchQuote: price/change only, no fundamentals call. Used by the
// ticker strip and alert checks, which never display P/E, ROE, etc.
function fetchPriceOnly(symbol, callback) {
  if (!LIVE_MODE) {
    var seeded = getSeededQuote(symbol);
    if (seeded) seeded.src = 'seeded';
    callback(seeded || null, seeded ? null : new Error('unknown symbol'));
    return;
  }
  fetchPrices(YF1 + encodeURIComponent(symbol) + '?interval=1d&range=5d&includePrePost=false')
    .then(function (cd) {
      if (!cd || !cd.chart || !cd.chart.result || !cd.chart.result.length) throw new Error('no data for ' + symbol);
      var res = cd.chart.result[0], meta = res.meta;
      var price = meta.regularMarketPrice || meta.previousClose || meta.chartPreviousClose || 0;
      var dc = dayChange(nseStocks, symbol, price, meta, res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close);
      var off = meta.regularMarketTime > 0 && officialClose(nseStocks, symbol, isoIST(meta.regularMarketTime));
      if (off) { price = off.price; dc = off; }
      callback({ sym: symbol, price: price, chg: dc.chg, chgPct: dc.chgPct, src: 'live' }, null);
    })
    .catch(function (e) { fallbackQuote(symbol).then(function (q) { callback(q, q ? null : e); }); });
}

function srcBadge(src) {
  if (src === 'live') return '<span class="src-badge src-live"><span class="src-dot"></span>LIVE</span>';
  if (src && src.src === 'saved') return savedBadge(src.savedAt);
  if (src && src.src === 'live') return srcBadge('live');
  return '<span class="src-badge src-sim">SIMULATED</span>';
}

function sampleBadge() { return ' <span class="src-badge src-sim">SAMPLE</span>'; }
function noChart(range, what) {
  if (LIVE_MODE && listed && listed.bySym[curSym] && !listed.bySym[curSym].last) return 'There is no free price history for NSE bonds, so only the last close is shown.';
  return navigator.onLine ? what + ' did not load. <button data-r="' + range + '">Try again</button>' : 'No chart saved for this period. Charts are kept when you open a stock with internet.';
}
function nseBadge(iso, sym) { var x = sym === '^BSESN' ? 'BSE' : 'NSE'; return ' <span class="src-badge src-nse" title="As published by ' + x + ' for the close on ' + fmtDay(iso) + '">' + x + ' ' + fmtDay(iso).replace(/ \d{4}$/, '') + '</span>'; }

function updateStatusBar() {
  var dot = $('status-dot'), text = $('status-text');
  if (!dot || !text) return;
  if (LIVE_MODE && !navigator.onLine) { dot.classList.remove('live'); text.textContent = 'Offline - showing the last closes and charts saved on this device, with their dates'; }
  else if (LIVE_MODE && netBreaker.state() === 'open') { dot.classList.remove('live'); text.textContent = 'Live data paused - the data source failed several times in a row; showing the last closes and saved charts, and retrying within a minute'; }
  else if (LIVE_MODE) { dot.classList.add('live'); text.textContent = 'Live mode - Yahoo Finance (direct + CORS-proxy fallback), if blocked, the last close and the charts saved on this device'; }
  else { dot.classList.remove('live'); text.textContent = 'Simulated data mode (deterministic, offline-safe)'; }
}

// ---------- THEME ----------
// Colours live in style.css as custom properties. Charts can't read those, so C holds the
// current theme's values and applyTheme repaints the charts that are already on the page.

var C = {}, THEME_VARS = { up: '--up', dn: '--dn', mut: '--mut', acc: '--saf', acc2: '--saf2', blue: '--blue', gold: '--gold', violet: '--violet', up2: '--up2', ink: '--ink', sur: '--sur' };
function readTheme() {
  var st = getComputedStyle(document.documentElement);
  Object.keys(THEME_VARS).forEach(function (k) { C[k] = st.getPropertyValue(THEME_VARS[k]).trim(); });
}
function rgbOf(hex) { var n = parseInt(hex.slice(1), 16); return (n >> 16) + ',' + (n >> 8 & 255) + ',' + (n & 255); }
function fade(hex, a) { return 'rgba(' + rgbOf(hex) + ',' + a + ')'; }
function recolour(o, map, depth) {
  if (!o || typeof o !== 'object' || depth > 7) return;
  Object.keys(o).forEach(function (k) {
    var v = o[k];
    if (k === 'data') return;
    if (typeof v === 'string') { if (/color/i.test(k)) o[k] = map(v); }
    else if (Array.isArray(v) && /color/i.test(k)) o[k] = v.map(map);
    else recolour(v, map, depth + 1);
  });
}
function applyTheme(name) {
  var old = C; C = {};
  document.documentElement.dataset.theme = name;
  readTheme(); chartDefaults(); themeButton();
  function map(s) {
    for (var k in old) {
      if (s === old[k]) return C[k];
      if (s.indexOf('rgba(' + rgbOf(old[k]) + ',') === 0) return s.replace(rgbOf(old[k]), rgbOf(C[k]));
    }
    return s;
  }
  Object.keys(CH).forEach(function (id) {
    var ch = CH[id];
    ch.data.datasets.forEach(function (d) { recolour(d, map, 0); });
    recolour(ch.config.options, map, 0);
    ch.update('none');
  });
}
function themeButton() {
  document.querySelector('meta[name="theme-color"]').content = C.sur; // the phone's status bar matches the header
  document.querySelector('#theme-btn i').className = 'ti ti-' + (document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon');
}
function chartDefaults() {
  if (typeof Chart === 'undefined') return;
  Chart.defaults.font.family = "'Anek Latin', system-ui, sans-serif";
  Chart.defaults.color = C.mut;
}
// '2026-06-24' -> '24 Jun', or 'Jun 2026' on charts longer than about a year
function dayTick(v) {
  var L = this.chart.data.labels, re = /^(\d{4})-(\d\d)-(\d\d)/, m = re.exec(L[v]);
  if (!m) return this.getLabelForValue(v);
  var mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m[2] - 1];
  // the year matters only when more than about a year is in view
  var a = L[Math.max(0, Math.floor(this.min))] || L[0], b = L[Math.min(L.length - 1, Math.ceil(this.max))] || L[L.length - 1];
  return Date.parse(b) - Date.parse(a) > 400 * 86400000 ? mon + ' ' + m[1] : +m[3] + ' ' + mon;
}

// ---------- CHART TOOLS: CROSSHAIR, ZOOM, FULL SCREEN ----------
// chartTools(id, box, o) adds them to the chart kept in CH[id]. box is the element that fills the
// screen. o.refit(chart, lo, hi) is for charts that set their own price scale; o.view(range) is
// told when the visible part changes; o.title() names the chart in full screen.
// Zoom with the buttons, Ctrl + wheel, a trackpad or two-finger pinch; drag to move. A plain
// wheel keeps scrolling the page, except in full screen.

var crosshair = {
  id: 'crosshair',
  afterEvent: function (chart, args) {
    var e = args.event, on = args.inChartArea && e.type !== 'mouseout';
    chart.$cross = on ? { x: e.x, y: e.y } : null;
    args.changed = true;
  },
  afterDraw: function (chart) {
    var p = chart.$cross, a = chart.chartArea, x = chart.scales.x, y = chart.scales.y;
    if (!p || !a || p.y < a.top || p.y > a.bottom) return;
    var i = Math.max(0, Math.min(chart.data.labels.length - 1, Math.round(x.getValueForPixel(p.x)))), px = x.getPixelForValue(i), g = chart.ctx;
    g.save();
    g.strokeStyle = C.mut; g.lineWidth = 1; g.setLineDash([4, 4]); g.globalAlpha = 0.8;
    g.beginPath(); g.moveTo(px, a.top); g.lineTo(px, a.bottom); g.moveTo(a.left, p.y); g.lineTo(a.right, p.y); g.stroke();
    g.setLineDash([]); g.globalAlpha = 1; g.font = '600 11px ' + Chart.defaults.font.family; g.textBaseline = 'middle'; g.textAlign = 'center';
    function tag(text, cx, cy) {
      var w = g.measureText(text).width + 12;
      cx = Math.max(w / 2, Math.min(chart.width - w / 2, cx));
      g.fillStyle = C.ink; g.fillRect(cx - w / 2, cy - 9, w, 18);
      g.fillStyle = C.sur; g.fillText(text, cx, cy + 1);
    }
    tag(axisPrice(y.getValueForPixel(p.y)), a.right + (chart.width - a.right) / 2, p.y);
    var L = chart.data.labels[i];
    tag(isISODate(L) ? fmtDay(L) : String(L), px, a.bottom + 10);
    g.restore();
  }
};

var chartViews = {}; // chart id -> [first, last] while zoomed in
function chartFull(id) { return [0, CH[id].data.labels.length - 1]; }
function setView(id, r) {
  var ch = CH[id], o = chartViews['$' + id]; if (!ch || !o) return;
  var full = chartFull(id), all = r[0] <= 0 && r[1] >= full[1];
  if (all) { delete chartViews[id]; r = full; } else chartViews[id] = r;
  ch.options.scales.x.min = all ? undefined : r[0]; ch.options.scales.x.max = all ? undefined : r[1];
  if (o.refit) o.refit(ch, r[0], r[1]);
  ch.update('none');
  if (o.view) o.view(r, all);
  toolState(id);
}
// after a redraw (new indicator, new minute): keep looking at the same part
function keepView(id) { if (chartViews[id]) setView(id, slideRange(chartViews[id], CH[id].data.labels.length, 0)); else toolState(id); }
function toolState(id) {
  var o = chartViews['$' + id], v = chartViews[id]; if (!o) return;
  if (!CH[id]) { o.bar.querySelectorAll('button').forEach(function (b) { b.disabled = b.getAttribute('data-z') !== 'full'; }); $(id).style.cursor = ''; return; }
  var n = CH[id].data.labels.length;
  o.bar.querySelector('[data-z="in"]').disabled = v ? v[1] - v[0] <= Math.min(8, n - 1) : n < 10;
  o.bar.querySelector('[data-z="out"]').disabled = o.bar.querySelector('[data-z="all"]').disabled = !v;
  $(id).style.cursor = v ? 'grab' : 'crosshair';
}
function chartTools(id, box, o) {
  var cv = $(id), bar = document.createElement('div'), pts = {}, drag = null;
  bar.className = 'ztools'; bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Chart zoom');
  bar.innerHTML = '<span class="zhint">' + (window.matchMedia('(pointer: coarse)').matches ? 'Pinch to zoom, drag to move' : 'Ctrl + wheel to zoom, drag to move, double-click to reset') + '</span>' + [['in', 'zoom-in', 'Zoom in (Ctrl + wheel)'], ['out', 'zoom-out', 'Zoom out'], ['all', 'arrows-horizontal', 'Show the whole period'], ['full', 'maximize', 'Full screen']]
    .map(function (b) { return '<button type="button" data-z="' + b[0] + '" title="' + b[2] + '" aria-label="' + b[2] + '"><i class="ti ti-' + b[1] + '" aria-hidden="true"></i></button>'; }).join('');
  o.bar = bar; chartViews['$' + id] = o;
  cv.parentNode.insertAdjacentElement('afterend', bar);
  function now() { return chartViews[id] || chartFull(id); }
  function idx(clientX) { var c = CH[id], x = clientX - cv.getBoundingClientRect().left; return Math.max(now()[0], Math.min(now()[1], c.scales.x.getValueForPixel(x))); }
  function zoom(by, at) { if (CH[id]) setView(id, zoomRange(now(), CH[id].data.labels.length, by, at == null ? (now()[0] + now()[1]) / 2 : at, 8)); }
  bar.addEventListener('click', function (e) {
    var b = e.target.closest('button'), z = b && b.getAttribute('data-z'); if (!z) return;
    if (z === 'full') { fullScreen(box, o); return; }
    // the buttons zoom towards the latest prices, which is what people usually want to see
    if (z === 'in') zoom(0.6, now()[1]); else if (z === 'out') zoom(1 / 0.6, now()[1]); else if (CH[id]) setView(id, chartFull(id));
  });
  cv.style.touchAction = 'pan-y';
  cv.addEventListener('wheel', function (e) {
    if (!CH[id] || !(e.ctrlKey || e.metaKey || box.classList.contains('full'))) return;
    e.preventDefault(); zoom(e.deltaY > 0 ? 1.18 : 1 / 1.18, idx(e.clientX));
  }, { passive: false });
  cv.addEventListener('dblclick', function () { if (CH[id]) setView(id, chartFull(id)); });
  cv.addEventListener('pointerdown', function (e) {
    if (!CH[id]) return;
    pts[e.pointerId] = e.clientX;
    var ids = Object.keys(pts);
    if (ids.length === 2) { var a = pts[ids[0]], b = pts[ids[1]]; drag = { pinch: Math.max(20, Math.abs(a - b)), from: now(), at: idx((a + b) / 2) }; }
    else if (chartViews[id]) { drag = { x: e.clientX, from: now() }; try { cv.setPointerCapture(e.pointerId); } catch (x) {} if (e.pointerType === 'mouse') cv.style.cursor = 'grabbing'; }
  });
  cv.addEventListener('pointermove', function (e) {
    if (!(e.pointerId in pts)) return;
    pts[e.pointerId] = e.clientX;
    if (!drag || !CH[id]) return;
    var n = CH[id].data.labels.length, ids = Object.keys(pts);
    if (drag.pinch) { if (ids.length === 2) setView(id, zoomRange(drag.from, n, drag.pinch / Math.max(20, Math.abs(pts[ids[0]] - pts[ids[1]])), drag.at, 8)); }
    else { var a = CH[id].chartArea, per = (a.right - a.left) / Math.max(1, drag.from[1] - drag.from[0]); setView(id, slideRange(drag.from, n, (drag.x - e.clientX) / per)); if (e.pointerType === 'mouse') cv.style.cursor = 'grabbing'; }
  });
  function up(e) { delete pts[e.pointerId]; drag = null; if (CH[id]) toolState(id); }
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up); cv.addEventListener('lostpointercapture', up);
}
var fullBox = null;
function resizeCharts(box) { requestAnimationFrame(function () { box.querySelectorAll('canvas').forEach(function (c) { if (CH[c.id]) CH[c.id].resize(); }); }); }
function fullScreen(box, o) {
  if (fullBox) { leaveFull(); return; }
  var t = document.createElement('div'); t.className = 'full-t'; t.textContent = o.title ? o.title() : '';
  var hold = document.createComment('chart'), api = box.requestFullscreen || box.webkitRequestFullscreen;
  fullBox = { box: box, title: t, hold: null, btn: o.bar.querySelector('[data-z="full"]') };
  box.classList.add('full'); box.insertBefore(t, box.firstChild);
  fullBox.btn.innerHTML = '<i class="ti ti-minimize" aria-hidden="true"></i>'; fullBox.btn.title = 'Leave full screen'; fullBox.btn.setAttribute('aria-label', 'Leave full screen');
  // iPhones have no full screen for page elements: cover the page instead, from the body, because
  // the main column would otherwise clip it
  function cover() { if (!fullBox || fullBox.hold) return; box.parentNode.insertBefore(hold, box); document.body.appendChild(box); fullBox.hold = hold; document.body.style.overflow = 'hidden'; resizeCharts(box); }
  if (!api) { cover(); return; }
  try { var p = api.call(box); if (p && p.catch) p.catch(cover); } catch (e) { cover(); }
}
function leaveFull() {
  var f = fullBox; if (!f) return;
  fullBox = null;
  f.box.classList.remove('full'); f.title.remove();
  f.btn.innerHTML = '<i class="ti ti-maximize" aria-hidden="true"></i>'; f.btn.title = 'Full screen'; f.btn.setAttribute('aria-label', 'Full screen');
  if (f.hold) { f.hold.parentNode.insertBefore(f.box, f.hold); f.hold.remove(); document.body.style.overflow = ''; resizeCharts(f.box); }
  var el = document.fullscreenElement || document.webkitFullscreenElement;
  if (el) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
}
function initChartTools() {
  ['fullscreenchange', 'webkitfullscreenchange'].forEach(function (n) {
    document.addEventListener(n, function () { if (fullBox && !fullBox.hold && !(document.fullscreenElement || document.webkitFullscreenElement)) leaveFull(); });
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && fullBox && fullBox.hold) leaveFull(); });
  chartTools('a-c', $('a-box'), { title: function () { return $('a-name').textContent + '  ' + $('a-price').textContent; } });
  chartTools('mf-c', $('mf-box'), { title: function () { return $('mf-name').textContent; } });
  chartTools('t-c', $('t-box'), {
    title: function () { return tdata ? directoryName(tdata.sym) || shortSym(tdata.sym) : ''; },
    refit: function (ch, lo, hi) { if (ch.$bars) fitCandles(ch, lo, hi); },
    // the indicator below follows; its bars are days even when the candles are weeks
    view: function (r, all) {
      var sub = CH['t-sub'], bars = CH['t-c'].$bars; if (!sub) return;
      sub.options.scales.x.min = all ? undefined : bars ? (r[0] ? bars[r[0] - 1].at + 1 : 0) : r[0];
      sub.options.scales.x.max = all ? undefined : bars ? bars[r[1]].at : r[1];
      sub.update('none');
    }
  });
}

// ---------- SECTIONS, WATCHLIST PANEL AND THE CURRENT STOCK ----------

var SECTIONS = { stock: ['a', 't', 'fc', 'bt', 'opt'], mkt: ['hm', 'sc', 'earn', 'news', 'mac'], watch: ['wl', 'al'], port: ['port'], plan: ['plan', 'size'] };
var lastTab = { stock: 'a', mkt: 'hm', watch: 'wl', port: 'port', plan: 'plan' }, curSym = 'RELIANCE.NS';
function sectionOf(tab) { return Object.keys(SECTIONS).filter(function (s) { return SECTIONS[s].indexOf(tab) >= 0; })[0]; }

// One share, ETF, bond or fund at a time: every tool in the Research section starts from the one
// picked last. A fund goes by its AMFI code, and its name is what the search box shows.
function setSymbol(sym) {
  noteScreen();
  curSym = sym;
  var fund = isMfCode(sym), box = $('a-sym');
  if (fund) { box.value = fundName(sym); box.dataset.sym = sym; }
  else { delete box.dataset.sym; ['a-sym', 't-sym', 'fc-sym', 'bt-sym'].forEach(function (id) { $(id).value = sym; }); }
  markCurrent();
}
// Funds have one NAV a day and NSE bonds no free price history, so only Analyse works for them.
function onlyAnalyse(sym) { var t = symbolType(sym); return t === 'mf' || t === 'bond'; }
function markCurrent() {
  var rows = document.querySelectorAll('.mw-row');
  for (var i = 0; i < rows.length; i++) rows[i].classList.toggle('on', rows[i].getAttribute('data-sym') === curSym);
  var w = $('q-watch'), inList = watch.indexOf(curSym) >= 0;
  w.querySelector('span').textContent = inList ? 'Watching' : 'Watch';
  w.disabled = inList;
  $('q-trade').style.display = $('q-size').style.display = symbolType(curSym) === 'index' ? 'none' : '';
  var few = onlyAnalyse(curSym);
  document.querySelectorAll('.tabset[data-set="stock"] .tab').forEach(function (b) { b.hidden = few && b.getAttribute('data-tab') !== 'a' && !b.classList.contains('on'); });
}
function symbolType(sym) {
  if (sym.charAt(0) === '^') return 'index';
  if (isMfCode(sym)) return 'mf';
  var it = listed && listed.bySym[sym];
  if (it) return /ETF$/.test(it.cat) ? 'etf' : 'bond';
  return INSTRUMENTS[sym] && INSTRUMENTS[sym].type || 'stock';
}
function openSymbol(sym, tab) {
  setSymbol(sym);
  if (!tab) { tab = document.querySelector('.scr.on').id.slice(4); if (['a', 't', 'fc'].indexOf(tab) < 0) tab = 'a'; }
  if (onlyAnalyse(sym)) tab = 'a';
  sw(tab);
  if (tab === 'a' && curA && curA.sym === sym) doA(); // sw loads the tab itself when the stock has changed
}
// Every NSE company once data/stocks.json is in; the short directory until then.
var findList = null, findFrom = null;
function stockList() {
  if (!findList || findFrom !== nseStocks) { findFrom = nseStocks; findList = prepareStocks(SYMBOL_DIRECTORY, nseStocks); }
  return findList;
}
// The symbol meant by what was typed: "tcs", "tata motors", "500325.BO". Foreign symbols such as
// AAPL are left as they are. Null if it can't be one.
function readSymbol(text) {
  var q = String(text || '').trim(), s = normSymbol(q);
  if (s && /[.^=]/.test(s)) return s;
  var hit = searchStocks(stockList(), q, 1)[0];
  return hit && (hit.kind < 2 || !s) ? hit.sym : s;
}
// The same for a box, which then shows the symbol that was used.
function typedSymbol(id) {
  var s = readSymbol($(id).value);
  if (s) $(id).value = s;
  return s;
}
function findSymbol(text) { var s = readSymbol(text); return s ? alertSymbol(s) : null; }
// The same over everything Finterm knows: shares, indices, ETFs, funds and bonds.
function findAny(text) {
  var top = searchEverything(allNames(), text, 1)[0];
  return top && top.kind !== 'stock' && top.kind !== 'index' ? top.sym : findSymbol(text);
}
var fundBook = null; // the fund list with each fund once (groupFunds), when data/funds.json is in
function funds() { if (!fundBook && fundList) fundBook = groupFunds(fundList); return fundBook; }
function fundVersionOf(code) { var b = funds(), g = b && b.byCode[code]; return g ? { group: g, v: g.versions.filter(function (v) { return v.code === code; })[0] } : null; }
function fundName(code) { var f = fundVersionOf(code); return f ? f.v.name : code; }
function allNames() { return { stocks: stockList(), etf: listed && listed.etf, govt: listed && listed.govt, funds: fundList, groups: funds() }; }
function loadNames() { return Promise.all([loadStocks(), loadListed(), loadFundList()]); }
var KIND_NAMES = { stock: 'Share', index: 'Index', etf: 'ETF', mf: 'Fund', bond: 'Govt bond' };

// ---------- SEARCH SUGGESTIONS ----------
// One list, shown under whichever search box (data-find) is being typed in.
var findBox = null, findHits = [], findAt = -1;
function placeFind() {
  if (!findBox) return;
  var b = findBox.getBoundingClientRect(), dd = $('sym-dd'), w = Math.min(420, window.innerWidth - 16), seen = window.visualViewport ? visualViewport.height + visualViewport.offsetTop : window.innerHeight;
  dd.style.width = w + 'px';
  dd.style.left = Math.max(8, Math.min(b.left, window.innerWidth - 8 - w)) + 'px';
  var below = seen - b.bottom - 12, above = b.top - 12, up = below < 150 && above > below;
  dd.style.maxHeight = Math.min(330, Math.max(90, up ? above : below)) + 'px';
  dd.style.top = (up ? b.top - 4 - dd.offsetHeight : b.bottom + 4) + 'px';
}
function closeFind() {
  if (findBox) { findBox.setAttribute('aria-expanded', 'false'); findBox.removeAttribute('aria-activedescendant'); }
  $('sym-dd').hidden = true; findBox = null; findHits = []; findAt = -1;
}
function markFind(i, scroll) {
  findAt = i;
  [].forEach.call($('sym-dd').children, function (li, j) {
    li.setAttribute('aria-selected', String(j === i));
    if (j === i && scroll) li.scrollIntoView({ block: 'nearest' });
  });
  if (i >= 0) findBox.setAttribute('aria-activedescendant', 'sym-opt-' + i); else findBox.removeAttribute('aria-activedescendant');
}
// These boxes find everything; the others belong to tools that need a share's price history.
var FIND_ALL = { 'mw-q': 1, 'a-sym': 1, 'p-sym': 1 };
function showFind(box) {
  // funds, ETFs and bonds in the portfolio form have their own list
  if (box.id === 'p-sym' && PICK_TYPES[$('p-type').value]) return;
  var every = FIND_ALL[box.id], hits = every ? searchEverything(allNames(), box.value, 10) : searchStocks(stockList(), box.value, 8);
  if (box.id === 'p-sym') hits = hits.filter(function (h) { return h.kind !== 'index'; }); // nobody can hold an index
  var none = every && !hits.length && fundList && box.value.trim().length > 2;
  if (!hits.length && !none) { closeFind(); return; }
  if (findBox && findBox !== box) closeFind();
  findBox = box; findHits = hits;
  $('sym-dd').innerHTML = none ? '<li class="ac-empty">Nothing matches "' + escapeHTML(box.value.trim()) + '". Try fewer words, or the company or fund house, e.g. "hdfc flexi".</li>' : hits.map(function (h, i) {
    var sub = h.kind === 'mf' ? [h.cat, h.version].filter(Boolean).join(' \u00b7 ') : h.sym.charAt(0) === '^' ? 'Index' : shortSym(h.sym);
    return '<li role="option" id="sym-opt-' + i + '" data-i="' + i + '">' + (every ? '<span class="ac-kind">' + KIND_NAMES[h.kind] + '</span>' : '') + escapeHTML(h.name) + '<span class="ac-sub">' + escapeHTML(sub) + '</span></li>';
  }).join('');
  $('sym-dd').hidden = false; $('sym-dd').scrollTop = 0;
  box.setAttribute('role', 'combobox'); box.setAttribute('aria-controls', 'sym-dd'); box.setAttribute('aria-autocomplete', 'list'); box.setAttribute('aria-expanded', 'true');
  // the News box also takes any topic, so Enter there searches for what was typed
  markFind(none || box.getAttribute('data-find') === 'free' ? -1 : 0);
  placeFind();
}
function pickFind(i) {
  var box = findBox, h = findHits[i];
  if (!box || !h) return;
  closeFind();
  if (box.id === 'p-sym' && PICK_TYPES[h.kind]) { $('p-type').value = h.kind; onPortTypeChange(); choosePick(listed && listed.bySym[h.sym] || { code: h.sym, name: h.full || h.name }); return; }
  box.value = h.sym;
  var then = { 'mw-q': function () { box.value = ''; openSymbol(h.sym); }, 'a-sym': function () { openSymbol(h.sym, 'a'); }, 't-sym': doT, 'fc-sym': doForecast, 'wl-sym': addWatch, 'news-sym': loadNews, 'sz-sym': sizePrice }[box.id];
  if (then) { box.blur(); then(); }
}
function initFind() {
  document.addEventListener('input', function (e) { if (e.target.id === 'a-sym') delete e.target.dataset.sym; if (e.target.hasAttribute('data-find')) { showFind(e.target); wantNames(e.target); } });
  // the fund list is large, so it is only fetched once someone is about to search
  function wantNames(box) {
    if (!FIND_ALL[box.id] || fundList || box.dataset.wait) return;
    box.dataset.wait = 1;
    loadNames().then(function () { delete box.dataset.wait; funds(); if (document.activeElement === box && box.value && !box.dataset.sym && box.value !== curSym) showFind(box); });
  }
  document.addEventListener('focusin', function (e) { wantNames(e.target); });
  document.addEventListener('focusout', function (e) { if (e.target === findBox) closeFind(); });
  // before the box's own handlers, so Enter picks the marked company
  document.addEventListener('keydown', function (e) {
    if (!findBox || e.target !== findBox || e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!findHits.length) return; var n = findHits.length, d = e.key === 'ArrowDown' ? 1 : -1; markFind(findAt < 0 ? (d > 0 ? 0 : n - 1) : (findAt + d + n) % n, true); }
    else if (e.key === 'Enter') { if (findAt < 0) { closeFind(); return; } e.preventDefault(); e.stopPropagation(); pickFind(findAt); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
  }, true);
  // mousedown, not click: picking must happen before the box loses focus
  $('sym-dd').addEventListener('mousedown', function (e) { e.preventDefault(); });
  $('sym-dd').addEventListener('click', function (e) { var li = e.target.closest('li[data-i]'); if (li) pickFind(+li.getAttribute('data-i')); });
  window.addEventListener('scroll', function (e) { if (e.target !== $('sym-dd')) placeFind(); }, true);
  window.addEventListener('resize', placeFind);
  if (window.visualViewport) visualViewport.addEventListener('resize', placeFind);
}

// ---------- LINKS AND THE BACK BUTTON ----------
// The address follows the tab and stock on screen (linkFor in lib.js), one step in the browser's
// history for each. A plain address is the first screen: Analyse with RELIANCE.
var HOME_LINK = '#RELIANCE', shownLink = HOME_LINK, noteTimer = null, tidyLink = false, backY = 0;
function currentLink() { return linkFor(document.querySelector('.scr.on').id.slice(4), curSym); }
// Called before the screen changes. Picking a stock and switching tab together make one step.
function noteScreen() {
  if (noteTimer) return;
  var y = window.scrollY;
  noteTimer = setTimeout(function () {
    noteTimer = null;
    var link = currentLink(), was = shownLink;
    shownLink = link;
    if (tidyLink) { tidyLink = false; if (location.hash && location.hash !== link) history.replaceState(null, '', link); return; }
    if (link === was) return;
    history.replaceState({ y: y }, ''); // where to scroll to on the way back
    history.pushState(null, '', link);
  }, 0);
}
function openLink(r) {
  tidyLink = true;
  if (r.sym && r.sym !== curSym) setSymbol(r.sym);
  sw(r.tab);
}
function onBack(e) {
  if (fullBox) leaveFull();
  closeFind();
  openLink(readLink(location.hash || HOME_LINK) || readLink(HOME_LINK));
  backY = e.state && e.state.y || 0;
  window.scrollTo(0, backY);
  if (askedA === curSym && ($('a-main').style.display !== 'none' || !$('a-mf').hidden)) backY = 0; // else doA scrolls once the stock has loaded
}
function shareStock() {
  var fund = isMfCode(curSym), name = $(fund ? 'mf-name' : 'a-name').textContent, url = location.origin + location.pathname + linkFor('a', curSym), label = $(fund ? 'mf-share' : 'q-share').querySelector('span');
  if (navigator.share && matchMedia('(pointer: coarse)').matches) { navigator.share({ title: name + ' on Finterm', url: url }).catch(function () {}); return; }
  function byHand() { window.prompt('Copy this link:', url); }
  if (!navigator.clipboard) { byHand(); return; }
  navigator.clipboard.writeText(url).then(function () { label.textContent = 'Link copied'; setTimeout(function () { label.textContent = 'Share'; }, 2000); }, byHand);
}
function watchSymbol(s) {
  if (watch.indexOf(s) >= 0) return;
  if (isMfCode(s)) { alert('The watchlist follows shares, ETFs, bonds and indices. To follow a fund, add it to your portfolio.'); return; }
  if (watch.length >= 50) { alert('The watchlist holds up to 50 symbols.'); return; }
  watch.push(s); saveWatch(); renderWatch(); loadWatchData([s]);
}
function goAlert(sym) {
  sw('al'); $('al-sym').value = sym; $('al-val').focus();
}
// Fills in the portfolio form; the visitor still checks it and presses Add.
function goTrade(sym) {
  var typ = symbolType(sym), d = wlData[sym], price = curA && curA.sym === sym ? curA.price : d && d.stats ? d.stats.price : null;
  var live = curA && curA.sym === sym ? curA.src === 'live' : d && d.src === 'live';
  sw('port');
  $('p-type').value = PICK_TYPES[typ] ? typ : 'stock'; onPortTypeChange();
  if (typ === 'mf') choosePick({ code: sym, name: fundName(sym) });
  else if (PICK_TYPES[typ] && listed && listed.bySym[sym]) choosePick(listed.bySym[sym]);
  else $('p-sym').value = sym;
  $('p-side').value = 'buy';
  $('p-cost').value = price && live ? (typ === 'mf' ? price : Math.round(price * 100) / 100) : '';
  $('p-qty').focus();
}
function rangeLine(st) {
  var p = st.hi > st.lo ? (st.price - st.lo) / (st.hi - st.lo) * 100 : 50;
  return '<span class="rl" role="img" aria-label="' + Math.round(p) + '% of the way from the 1-year low to the high"><i style="left:' + p.toFixed(1) + '%"></i></span>';
}
var INDEX_NAMES = { '^NSEI': 'NIFTY 50', '^BSESN': 'SENSEX', '^NSEBANK': 'BANK NIFTY' };
function symLabel(s) { return INDEX_NAMES[s] || (s.charAt(0) === '^' && directoryName(s)) || shortSym(s); }
function plainPrice(sym, x) { return sym.charAt(0) === '^' ? Number(x).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : fINp(x); }
// The last NSE close, for a watched symbol whose live price didn't load. Null in simulated mode.
function wlClose(s, d) { return LIVE_MODE && d.failed ? closeQuote(nseStocks, s) || listedQuote(listed && listed.bySym[s]) : null; }
// Its place in NSE's 52-week range, in the form watchStats gives.
function closeStats(nc) { return nc && nc.hi52 ? { price: nc.price, hi: nc.hi52, lo: nc.lo52, fromHi: nc.price / nc.hi52 - 1, fromLo: nc.price / nc.lo52 - 1 } : null; }
function renderPanel() {
  $('mw-n').textContent = watch.length ? watch.length + '/50' : '';
  renderListTabs();
  $('mw-list').innerHTML = sortWatch(watch, wlData, wlSort).map(function (s) {
    var d = wlData[s] || { pending: true }, st = d.stats, e = escapeHTML(s), up = d.day >= 0, nc = wlClose(s, d), rs = st || closeStats(nc);
    var right = st ? '<b>' + plainPrice(s, st.price) + '</b><span class="' + (up ? 'up' : 'dn') + '">' + (d.day == null ? '' : (up ? '+' : '') + f2(d.day) + '%') + '</span>' : nc ? '<b>' + plainPrice(s, nc.price) + '</b><span class="' + (nc.chgPct >= 0 ? 'up' : 'dn') + '">' + (nc.chgPct >= 0 ? '+' : '') + f2(nc.chgPct) + '%</span>' : '<span class="neu">' + (d.failed ? 'no data' : '...') + '</span>';
    return '<div class="mw-row" data-sym="' + e + '"><button class="mw-open"><span class="mw-l"><b>' + escapeHTML(symLabel(s)) + '</b>' + (d.src && d.src !== 'live' ? '<span class="src-badge src-sim">SIM</span>' : nc ? nseBadge(nc.asOf, s) : '') + (rs ? rangeLine(rs) : '<span class="rl"></span>') + '</span><span class="mw-r">' + right + '</span></button>'
      + '<span class="mw-act">' + (wlSort === 'own' ? gripHTML(s) : '') + '<button data-act="t" title="Chart" aria-label="Chart ' + e + '"><i class="ti ti-chart-candle" aria-hidden="true"></i></button><button data-act="al" title="Set alert" aria-label="Set an alert on ' + e + '"><i class="ti ti-bell" aria-hidden="true"></i></button>'
      + (symbolType(s) === 'index' ? '' : '<button data-act="port" title="Record a trade" aria-label="Record a trade in ' + e + '"><i class="ti ti-pencil-plus" aria-hidden="true"></i></button>')
      + '<button data-act="x" title="Remove" aria-label="Remove ' + e + '"><i class="ti ti-trash" aria-hidden="true"></i></button></span></div>';
  }).join('') || '<p class="mw-empty">Nothing here yet. Find a stock above and press + to follow it.</p>';
  var sim = watch.some(function (s) { return wlData[s] && wlData[s].src && wlData[s].src !== 'live'; });
  $('mw-foot').textContent = wlLoading ? 'Loading prices...' : sim ? 'SIMULATED prices: live mode is off.' : wlAllFailed() ? 'Live prices did not load.' + (wlTimer ? ' Trying again in a minute.' : '') : wlUpdated ? 'Yahoo Finance, updated ' + fmtISTTime(new Date(wlUpdated)) : '';
  markCurrent();
}
function panelShown() { return $('mw').offsetWidth > 0; }
function onPanelClick(e) {
  var row = e.target.closest('.mw-row'), act = e.target.closest('[data-act]');
  if (!row || e.target.closest('.grip')) return;
  var s = row.getAttribute('data-sym'), a = act && act.getAttribute('data-act');
  if (!act) openSymbol(s);
  else if (a === 't') openSymbol(s, 't');
  else if (a === 'al') goAlert(s);
  else if (a === 'port') goTrade(s);
  else removeWatch(s);
}
function initShell() {
  readTheme(); chartDefaults(); themeButton();
  $('theme-btn').addEventListener('click', function () {
    var t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('finterm.theme', t); } catch (e) {}
    applyTheme(t);
  });
  var secs = document.querySelectorAll('.sec');
  for (var i = 0; i < secs.length; i++) secs[i].addEventListener('click', function () { sw(lastTab[this.getAttribute('data-sec')]); });
  $('mw-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var s = findAny($('mw-q').value);
    if (s) { $('mw-q').value = ''; $('mw-q').blur(); openSymbol(s); }
  });
  $('mw-add').addEventListener('click', function () {
    var s = $('mw-q').value.trim() ? findAny($('mw-q').value) : curSym;
    if (!s) return;
    $('mw-q').value = ''; watchSymbol(s);
  });
  $('mw-list').addEventListener('click', onPanelClick);
  sortable($('mw-list'), '.mw-row'); sortable($('wl-body'), 'tr');
  $('mw-lists').addEventListener('click', onListTabs); $('wl-lists').addEventListener('click', onListTabs);
  $('mw-sort').addEventListener('change', function () { setSort(this.value); }); $('wl-sort').addEventListener('change', function () { setSort(this.value); });
  $('wl-form').addEventListener('submit', saveListForm); $('wl-cancel').addEventListener('click', function () { listForm(null); });
  $('wl-ren').addEventListener('click', function () { listForm('rename'); }); $('wl-del').addEventListener('click', deleteList);
  $('strip').addEventListener('click', function (e) { var b = e.target.closest('[data-sym]'); if (b) openSymbol(b.getAttribute('data-sym')); });
  $('q-watch').addEventListener('click', function () { watchSymbol(curSym); });
  $('q-share').addEventListener('click', shareStock); $('mf-share').addEventListener('click', shareStock);
  $('mf-add').addEventListener('click', function () { goTrade(curSym); });
  $('mf-ver').addEventListener('change', function () { openSymbol(this.value, 'a'); });
  $('mf-ranges').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) { mfRange = +b.getAttribute('data-m'); drawFund(); } });
  initBrowse(); initResearchMenu();
  $('q-alert').addEventListener('click', function () { goAlert(curSym); });
  $('q-trade').addEventListener('click', function () { goTrade(curSym); });
  $('a-ranges').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    aRange = b.getAttribute('data-r');
    if (curA && curA.sym === curSym) loadPriceChart(curSym); // otherwise doA is still loading and picks the new period up
  });
}

// ---------- TABS ----------

function sw(n) {
  noteScreen();
  var tabs = document.querySelectorAll('.tab');
  for (var i = 0; i < tabs.length; i++) { tabs[i].classList.toggle('on', tabs[i].getAttribute('data-tab') === n); }
  var scrs = document.querySelectorAll('.scr');
  for (var j = 0; j < scrs.length; j++) { scrs[j].classList.remove('on'); }
  $('scr-' + n).classList.add('on');
  var sec = sectionOf(n), k;
  lastTab[sec] = n;
  var secs = document.querySelectorAll('.sec'), sets = document.querySelectorAll('.tabset');
  for (k = 0; k < secs.length; k++) { var on = secs[k].getAttribute('data-sec') === sec; secs[k].classList.toggle('on', on); if (on) secs[k].setAttribute('aria-current', 'page'); else secs[k].removeAttribute('aria-current'); }
  for (k = 0; k < sets.length; k++) sets[k].hidden = sets[k].getAttribute('data-set') !== sec;
  window.scrollTo(0, 0);
  // live data for these tabs is fetched only when someone looks at them
  if (n === 'hm') buildHeatmap();
  if (n === 'wl') openWatch();
  if (n === 'a' && (!curA || curA.sym !== curSym || askedA !== curSym)) doA();
  if (n === 't' && (!tdata || tdata.sym !== $('t-sym').value)) doT();
  if (n === 'fc' && (!lastForecast || lastForecast.sym !== $('fc-sym').value)) doForecast();
  if (n === 'size' && !$('sz-sym').value && ['index', 'mf'].indexOf(symbolType(curSym)) < 0) fillSize(curSym);
  if (n === 'plan' && $('pl-main').style.display === 'none') doPlan();
}

// ---------- ANALYSE ----------

var askedA = null; // the stock Analyse last started loading, which may not be the one it last showed
function doA() {
  var box = $('a-sym'), sym = box.dataset.sym || readSymbol(box.value);
  if (!box.dataset.sym && box.value.trim() && box.value !== curSym) sym = findAny(box.value);
  if (!sym && box.value.trim()) {
    $('a-err').style.display = 'block';
    $('a-err').textContent = 'Nothing matches "' + box.value.trim() + '". Pick a name from the list that opens as you type, or press the arrow in the search box to see them all.';
    return;
  }
  sym = sym || 'RELIANCE.NS';
  if (isMfCode(sym)) { doFund(sym); return; }
  var typ = symbolType(sym);
  askedA = sym;
  $('a-mf').hidden = true;
  setSymbol(sym);
  $('a-load').style.display = 'block';
  $('a-main').style.display = 'none';
  $('a-ai').style.display = 'none';
  $('a-err').style.display = 'none';

  fetchQuote(sym, function (q, err) {
    if (sym !== curSym) return; // another stock was picked while this one loaded
    if (err || !q) {
      $('a-load').style.display = 'none';
      $('a-err').style.display = 'block';
      $('a-err').textContent = (navigator.onLine ? 'No price came back for "' + sym + '". Check the symbol, or try again in a minute.' : 'There is no internet, and no last close of "' + sym + '" is saved on this device. NSE shares and ETFs, the Nifty and the SENSEX have one.');
      return;
    }
    var want = aRange;
    Promise.all([loadListed(), loadResults(), loadChecks()]).then(function () { fetchRange(sym, want, function (hist, herr) {
      if (sym !== curSym) return;
      $('a-load').style.display = 'none';
      $('a-main').style.display = 'block';
      if (backY && !window.scrollY && $('scr-a').classList.contains('on')) window.scrollTo(0, backY);
      backY = 0;
      curA = q; curA.typ = typ; curA.sym = sym;
      $('a-name').textContent = INDEX_NAMES[sym] || directoryName(sym) || (LIVE_MODE && listed && listed.bySym[sym] || {}).name || shortSym(sym);
      showPrice(q);
      // the lists know better than the menu what this is
      var item = LIVE_MODE && listed && listed.bySym[sym], own = LIVE_MODE && nseFigures(nseStocks, sym);
      if (item) typ = item.last ? 'etf' : 'bond'; else if (own && typ !== 'index') typ = 'stock';
      curA.typ = typ;
      markCurrent(); // the lists are in now, so the tabs this one can use are known
      var nse = q.fundSrc === 'nse', res = LIVE_MODE ? resultsOf(results, sym) : null;
      $('a-mc').innerHTML = q.mcapCr ? fMCr(q.mcapCr) + (nse ? nseBadge(q.figDate) : sampleBadge()) : '--';
      $('a-mc').parentNode.style.display = q.mcapCr ? '' : 'none';
      $('a-mc2').textContent = shortSym(sym) + ' \u00b7 ' + (/\.BO$|BSE/.test(sym) ? 'BSE' : /\.NS$|^\^(NSE|CNX)/.test(sym) ? 'NSE' : 'Global') + ' \u00b7 ' + { stock: 'Share', etf: 'ETF', index: 'Index', bond: 'Bond' }[typ];
      $('a-vol').textContent = q.volume ? fV(q.volume) : '--';
      $('a-vol').closest('.ic').style.display = typ === 'bond' && !q.volume ? 'none' : ''; // all empty for a bond
      $('a-rf').style.display = q.lo52 && q.hi52 ? '' : 'none';
      $('a-rf').closest('.q-range').style.display = typ === 'bond' && !q.hi52 ? 'none' : '';
      if (q.lo52 && q.hi52) {
        $('a-lo').textContent = plainPrice(sym, q.lo52); $('a-hi').textContent = plainPrice(sym, q.hi52);
        $('a-rf').style.left = Math.max(0, Math.min(100, (q.price - q.lo52) / (q.hi52 - q.lo52) * 100)).toFixed(1) + '%';
      }
      else { $('a-lo').textContent = $('a-hi').textContent = '--'; }
      if (want === aRange) drawPrice(hist); else loadPriceChart(sym);
      showFacts(q, typ, item || null, res);
      renderFundScore(q, typ, res);
      renderTips(q, typ, item || null, res);
    }); });
  });
}

// ---------- A FUND'S PAGE ----------
var mfRange = 60, mfNow = null; // months on the chart (0 = all); what the page is showing
function doFund(code) {
  askedA = code; setSymbol(code);
  $('a-main').style.display = $('a-ai').style.display = $('a-err').style.display = 'none';
  $('a-mf').hidden = true;
  $('a-load').style.display = 'block';
  function fail(m) { $('a-load').style.display = 'none'; $('a-err').style.display = 'block'; $('a-err').textContent = m; }
  if (!LIVE_MODE) { fail('Mutual fund pages need live mode. Switch on Live at the top of the page.'); return; }
  loadFundList().then(function () {
    if (code !== curSym) return;
    setSymbol(code); // the list has its name
    fetchMfHistory(code, function (h, err) {
      if (code !== curSym) return;
      var fig = h && fundFigures(h);
      if (!fig) {
        fail(!navigator.onLine ? 'There is no internet, and fund NAVs are not saved on this device.'
          : fundVersionOf(code) ? 'The NAVs of this fund did not load. Try again in a minute.' : 'No fund has the AMFI code ' + code + '. For a BSE share, add .BO to its number, e.g. 500325.BO.');
        return;
      }
      var f = fundVersionOf(code), cat = f ? f.group.cat : '', b = FUND_BENCHMARKS.filter(function (x) { return x.match.test(cat); })[0] || null, pays = fundPaysOut(f ? f.v.name : h.name);
      curA = { sym: code, typ: 'mf', price: fig.nav, src: 'live' };
      mfNow = { code: code, f: f, fig: fig, bench: pays ? null : b, idx: null, pays: pays, cat: cat };
      $('a-load').style.display = 'none'; $('a-mf').hidden = false;
      $('mf-name').textContent = f ? f.group.name : h.name;
      $('mf-sub').textContent = ['Mutual fund', cat, 'AMFI ' + code].filter(Boolean).join(' \u00b7 ');
      $('mf-nav').textContent = '\u20b9' + fig.nav.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
      var c = $('mf-chg'); c.className = 'ks ' + (fig.prevChg >= 0 ? 'up' : 'dn');
      c.innerHTML = (fig.prevChg == null ? '' : (fig.prevChg >= 0 ? '+' : '') + f2(fig.prevPct) + '% ') + '<span class="neu">NAV of ' + fmtDay(fig.date) + '</span>';
      var vs = f ? f.group.versions : [], n = {}; vs.forEach(function (v) { n[v.label] = (n[v.label] || 0) + 1; });
      $('mf-ver').innerHTML = vs.map(function (v) { return '<option value="' + v.code + '"' + (v.code === code ? ' selected' : '') + '>' + escapeHTML(v.label + (n[v.label] > 1 ? ' (' + v.code + ')' : '')) + '</option>'; }).join('');
      $('mf-ver').closest('label').style.display = vs.length > 1 ? '' : 'none';
      fundFacts(); drawFund();
      if (backY && !window.scrollY && $('scr-a').classList.contains('on')) window.scrollTo(0, backY);
      backY = 0;
      if (!mfNow.bench) return;
      var now = mfNow;
      fetchMfHistory(b.code, function (bh) { if (mfNow !== now || code !== curSym) return; now.idx = bh || null; now.idxFailed = !bh; fundFacts(); drawFund(); });
    });
  });
}
function fundFacts() {
  var m = mfNow, g = m.fig, cmp = m.idx ? fundVsIndex(g.hist, m.idx) : null, tiny = '<small class="mf-i">';
  function row(k, v, sub) { return '<div class="ir"><span>' + k + '</span><span class="' + (v >= 0 ? 'up' : 'dn') + '">' + pctOf(v, true) + (sub || '') + '</span></div>'; }
  var html = [1, 3, 5].map(function (y) {
    var c = cmp && cmp.years[y], v = c ? c[0] : g.years[y];
    return v == null ? '' : row(y + (y > 1 ? ' years' : ' year'), v, c ? tiny + 'index ' + pctOf(c[1], true) + '</small>' : '');
  }).join('');
  if (g.since != null) html += row('Since ' + fmtDay(g.start), g.since);
  $('mf-ret').innerHTML = m.pays ? '<p class="note" style="margin:0">This version pays money out, and its NAV drops each time it does. So its NAV says little about what it earned. ' + (m.f && m.f.group.code !== m.code && !fundPaysOut(m.f.group.versions[0].name) ? 'The growth version shows that better. <button class="xbtn" id="mf-grow">Open it</button>' : '') + '</p>'
    : html || '<p class="note" style="margin:0">This fund is less than a year old, which is too short for a yearly return.</p>';
  if ($('mf-grow')) $('mf-grow').onclick = function () { openSymbol(m.f.group.code, 'a'); };
  var f = g.fall;
  $('mf-fall').innerHTML = m.pays || !f ? '' : '<div class="kv dn">' + pctOf(f.pct) + '</div><div class="ks">from ' + fmtDay(f.from) + ' to ' + fmtDay(f.to) + '. ' + (f.back ? 'It was back at its old high on ' + fmtDay(f.back) + '.' : 'It has not got back to its old high yet.') + '</div>';
  $('mf-fall').parentNode.style.display = m.pays || !f ? 'none' : '';
  $('mf-vs-t').textContent = m.bench ? 'Against the ' + m.bench.name : 'Against an index';
  $('mf-vs').innerHTML = m.pays ? '' : !m.bench ? '<div class="ks">' + (/^index/i.test(m.cat) ? 'This fund copies an index, so it is not compared with one here.' : 'No single share index is a fair match for this kind of fund, so it is not compared with one.') + '</div>'
    : m.idxFailed ? '<div class="ks">The index did not load. Try again in a minute.</div>' : !cmp ? '<div class="ks">Loading...</div>'
    : !cmp.periods ? '<div class="ks">There is less than a year to compare so far.</div>'
    : '<div class="kv">' + Math.round(cmp.wins / cmp.periods * 100) + '%</div><div class="ks">of one-year periods, it did better than the index (' + cmp.wins + ' of ' + cmp.periods + ', starting a month apart).</div>';
  $('mf-vs').parentNode.style.display = m.pays ? 'none' : '';
  $('mf-note').textContent = 'NAVs are AMFI\'s, through mfapi.in. ' + (m.pays ? '' : 'Returns are a year, after the fund\'s own costs and before your tax and any exit load. ')
    + (m.bench ? 'The index is a real index fund (direct plan) that follows the ' + m.bench.name + ', so its costs are counted too. ' : '')
    + (g.cut ? 'Its NAV changed by half or more in one day on ' + fmtDay(g.cut) + ', which is usually a new face value, so only the days since then are used. ' : '') + 'Past returns do not tell you what comes next. This is not advice.';
}
function drawFund() {
  var m = mfNow; if (!m) return;
  dC('mf-c'); delete chartViews['mf-c'];
  document.querySelectorAll('#mf-ranges button').forEach(function (b) { b.classList.toggle('on', +b.getAttribute('data-m') === mfRange); });
  var g = m.pays ? { dates: m.fig.hist.dates, fund: m.fig.hist.prices } : growthLines(m.fig.hist, m.idx, mfRange, 10000), note = '';
  if (m.pays && mfRange) { var from = addMonths(m.fig.date, -mfRange), i = 0; while (g.dates[i] < from) i++; g = { dates: g.dates.slice(i), fund: g.fund.slice(i) }; }
  var last = g.dates.length - 1, rs = function (x) { return '\u20b9' + Math.round(x).toLocaleString('en-IN'); };
  if (m.pays) note = 'NAV, which drops at each payout';
  else note = '\u20b910,000 became <b class="' + (g.fund[last] >= 10000 ? 'up' : 'dn') + '">' + rs(g.fund[last]) + '</b>' + (g.index ? ', index ' + rs(g.index[last]) : '') + (g.short ? ', since ' + fmtDay(g.dates[0]) : '');
  $('mf-rng-note').innerHTML = note;
  var ds = [{ label: m.pays ? 'NAV' : 'This fund', data: g.fund, borderColor: C.acc, borderWidth: 2, pointRadius: 0, fill: false }];
  if (g.index) ds.push({ label: m.bench.name + ' index fund', data: g.index, borderColor: C.blue, borderWidth: 2, pointRadius: 0, fill: false });
  CH['mf-c'] = new Chart($('mf-c').getContext('2d'), {
    type: 'line', data: { labels: g.dates, datasets: ds },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: ds.length > 1, position: 'top', align: 'start', labels: { color: C.mut, font: { size: 12 }, boxWidth: 14, boxHeight: 2, padding: 12 } }, tooltip: { callbacks: { label: function (it) { return it.dataset.label + '  ' + (m.pays ? fINp(it.raw) : rs(it.raw)); } } } },
      scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { position: 'right', border: { display: false }, grid: { color: fade(C.mut, 0.14) }, ticks: { maxTicksLimit: 7, color: C.mut, font: { size: 11 }, callback: function (v) { return v.toLocaleString('en-IN'); } } } } },
    plugins: [crosshair]
  });
  toolState('mf-c');
}

// ---------- BROWSE EVERYTHING ----------
// Every name in Finterm in four separate lists. A list is drawn a part at a time as it is scrolled.
var BROWSE = { stock: 'stocks', etf: 'ETFs', mf: 'mutual funds', bond: 'government bonds' }, BOND_TYPES = { 'G-Sec': 'G-Secs', 'State loan (SDL)': 'State loans (SDL)', 'T-Bill': 'T-bills', 'Gold bond (SGB)': 'Gold bonds (SGB)' };
var brwKind = 'stock', brwSets = {}, brwRows = [], brwDrawn = 0, BRW_STEP = 120;
function byName(a, b) { var x = a.name.toLowerCase(), y = b.name.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; }
// { rows: [{ sym, name, sub, type }], types: [...] } for one list, or null if it has not loaded.
function browseSet(kind) {
  if (brwSets[kind]) return brwSets[kind];
  var rows, types;
  if (kind === 'stock') {
    if (!nseStocks) return null;
    var nifty = {}; (nseStocks.nifty50 || []).forEach(function (r) { nifty[r[0] + '.NS'] = 1; });
    rows = stockList().filter(function (e) { return /\.NS$/.test(e.sym) && symbolType(e.sym) === 'stock' && nseStocks.stocks[e.sym.slice(0, -3)]; }).map(function (e) { return { sym: e.sym, name: e.name, sub: shortSym(e.sym), type: nifty[e.sym] ? 'Nifty 50' : '' }; });
    types = ['Nifty 50'];
  } else if (kind === 'mf') {
    if (!funds()) return null;
    rows = funds().list.filter(function (g) { return g.type; }).map(function (g) { return { sym: g.code, name: g.name, sub: g.cat + (g.versions.length > 1 ? ' \u00b7 ' + g.versions.length + ' versions' : ''), type: g.type }; });
    types = FUND_TYPES;
  } else {
    if (!listed) return null;
    rows = (kind === 'etf' ? listed.etf : listed.govt).map(function (f) { return { sym: f.code, name: f.name, sub: shortSym(f.code), type: BOND_TYPES[f.cat] || f.cat }; });
    types = kind === 'etf' ? ['Equity ETF', 'Gold ETF', 'Silver ETF', 'Gilt ETF', 'Bond ETF', 'Liquid ETF', 'International ETF', 'Hybrid ETF'] : ['G-Secs', 'State loans (SDL)', 'T-bills', 'Gold bonds (SGB)'];
  }
  rows.sort(byName);
  return (brwSets[kind] = { rows: rows, types: types.filter(function (t) { return rows.some(function (r) { return r.type === t; }); }) });
}
// `at` is the search box it drops down from, or nothing when it is opened from the menu on a smaller screen.
function openBrowse(at, kind) {
  var d = $('brw'), b = at ? at.closest('.find-w, .mw-find').getBoundingClientRect() : { left: 84, bottom: 54 };
  d.style.left = Math.max(8, Math.min(b.left, window.innerWidth - 488)) + 'px'; d.style.top = b.bottom + 6 + 'px';
  d.style.height = Math.max(320, Math.min(620, window.innerHeight - b.bottom - 22)) + 'px';
  $('brw-q').value = '';
  d.showModal();
  showBrowse(kind || brwKind);
  loadNames().then(function () { if (d.open) showBrowse(brwKind); });
}
function showBrowse(kind) {
  var was = brwKind, set = browseSet(kind), t = $('brw-t'), keep = was === kind ? t.value : '';
  brwKind = kind;
  document.querySelectorAll('#brw-k button').forEach(function (b) {
    var k = b.getAttribute('data-k'), s = browseSet(k);
    b.setAttribute('aria-pressed', String(k === kind));
    b.querySelector('small').textContent = s ? s.rows.length.toLocaleString('en-IN') : '';
  });
  $('brw-q').placeholder = 'Find in ' + BROWSE[kind]; $('brw-q').setAttribute('aria-label', 'Find in ' + BROWSE[kind]);
  t.innerHTML = '<option value="">All ' + BROWSE[kind] + '</option>' + (set ? set.types.map(function (x) { return '<option>' + escapeHTML(x) + '</option>'; }).join('') : '');
  t.value = keep;
  fillBrowse();
}
function fillBrowse() {
  var set = browseSet(brwKind), q = $('brw-q').value.trim(), type = $('brw-t').value, box = $('brw-l'), by = {}, src = allNames();
  box.innerHTML = ''; box.scrollTop = 0; brwRows = []; brwDrawn = 0;
  if (!set) { box.innerHTML = '<p class="note">' + (navigator.onLine ? 'Loading the list...' : 'This list needs the internet the first time.') + '</p>'; return; }
  if (q) { // best matches first, without headings
    set.rows.forEach(function (r) { by[r.sym] = r; });
    var hits = brwKind === 'stock' ? searchStocks(src.stocks, q, 200) : brwKind === 'mf' ? searchFundGroups(src.funds, src.groups, q, 200, true) : searchFunds(brwKind === 'etf' ? src.etf : src.govt, q, 200, true);
    if (brwKind === 'mf' && !hits.length) hits = searchFundGroups(src.funds, src.groups, q, 200);
    hits.forEach(function (h) {
      var code = h.sym || h.code, r = by[code] || (brwKind === 'mf' && by[src.groups.byCode[code].code]);
      if (r && (!type || r.type === type)) brwRows.push(r);
    });
  } else if (brwKind === 'stock' && !type) {
    brwRows.push({ h: 'Nifty 50' }); set.rows.forEach(function (r) { if (r.type) brwRows.push(r); });
    var was = '';
    set.rows.forEach(function (r) { var c = /^[a-z]/i.test(r.name) ? r.name.charAt(0).toUpperCase() : '0-9'; if (c !== was) brwRows.push({ h: was = c }); brwRows.push(r); });
  } else (type ? [type] : set.types).forEach(function (x) { brwRows.push({ h: x }); set.rows.forEach(function (r) { if (r.type === x) brwRows.push(r); }); });
  if (!brwRows.length) { box.innerHTML = '<p class="note">Nothing in ' + BROWSE[brwKind] + ' matches "' + escapeHTML(q) + '"' + (type ? ' under ' + escapeHTML(type) : '') + '.</p>'; return; }
  moreBrowse();
}
function moreBrowse() {
  var part = brwRows.slice(brwDrawn, brwDrawn += BRW_STEP);
  $('brw-l').insertAdjacentHTML('beforeend', part.map(function (r) {
    return r.h ? '<h3>' + escapeHTML(r.h) + '</h3>' : '<button type="button" data-sym="' + escapeHTML(r.sym) + '"><span>' + escapeHTML(r.name) + '</span><small>' + escapeHTML(r.sub) + '</small></button>';
  }).join(''));
}
// Stocks, ETFs, mutual funds and bonds under Research in the menu. They open under the mouse or on a
// click, and stay open until the mouse leaves the menu, so Markets can be reached past them.
function initResearchMenu() {
  var btn = $('rs-btn'), sub = $('rs-sub'), rail = btn.parentNode, wait = null, touch = false;
  function show(on) { clearTimeout(wait); sub.hidden = !on; btn.setAttribute('aria-expanded', String(on)); }
  function later(on, ms) { clearTimeout(wait); wait = setTimeout(function () { show(on); }, ms); }
  btn.addEventListener('pointerenter', function (e) { if (e.pointerType === 'mouse') later(true, 150); });
  rail.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse') later(false, 300); });
  sub.addEventListener('pointerenter', function () { clearTimeout(wait); });
  document.addEventListener('pointerdown', function (e) { touch = e.pointerType !== 'mouse'; if (!rail.contains(e.target)) show(false); });
  btn.addEventListener('click', function (e) { show(e.detail && !touch ? true : sub.hidden); }); // a second tap closes it
  rail.addEventListener('click', function (e) { var s = e.target.closest('.sec'); if (s && s !== btn) show(false); });
  rail.addEventListener('focusout', function (e) { if (e.relatedTarget && !rail.contains(e.relatedTarget)) show(false); });
  rail.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !sub.hidden) { show(false); btn.focus(); } });
  window.addEventListener('scroll', function () { if (touch && !sub.hidden) show(false); }, { passive: true });
  sub.addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    show(false);
    openBrowse($('mw-browse').offsetParent ? $('mw-browse') : null, b.getAttribute('data-k'));
  });
}
function initBrowse() {
  var d = $('brw'), wait = null;
  ['mw-browse', 'a-browse'].forEach(function (id) { $(id).addEventListener('click', function () { openBrowse(this); }); });
  $('brw-k').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) { $('brw-q').value = ''; showBrowse(b.getAttribute('data-k')); } });
  $('brw-x').addEventListener('click', function () { d.close(); });
  d.addEventListener('click', function (e) { if (e.target === d) d.close(); }); // the page behind it
  $('brw-q').addEventListener('input', function () { clearTimeout(wait); wait = setTimeout(fillBrowse, 120); });
  $('brw-t').addEventListener('change', fillBrowse);
  $('brw-l').addEventListener('scroll', function () { if (brwDrawn < brwRows.length && this.scrollTop + this.clientHeight > this.scrollHeight - 600) moreBrowse(); });
  $('brw-l').addEventListener('click', function (e) { var b = e.target.closest('button[data-sym]'); if (b) { d.close(); openSymbol(b.getAttribute('data-sym')); } });
}

// The Valuation and Results cards. Rows with nothing to show are left out.
function rows(list) { return list.map(function (r) { return r[1] == null || r[1] === '' ? '' : ir(r[0], r[1]); }).join(''); }
function pctOf(x, sign) { if (x && Math.abs(x) < 0.0005) x = 0; return x == null ? null : (sign && x >= 0 ? '+' : '') + f1(x * 100) + '%'; }
function showFacts(q, typ, item, res) {
  var v = $('a-val'), f = $('a-fund'), sym = q.sym, up = q.chg >= 0, vT = 'Valuation', fT = 'Results', vR, fR, note = '';
  var range = [['52-week low', q.lo52 ? plainPrice(sym, q.lo52) : null], ['52-week high', q.hi52 ? plainPrice(sym, q.hi52) : null]];
  var beta = ['<span title="How much it moved for each 1% move in the Nifty 50, over the past year">Beta, 1 year</span>', '<span id="a-beta">' + (q.sampled ? (q.beta != null ? f2(q.beta) + sampleBadge() : '--') : '...') + '</span>'];
  if (q.fundSrc === 'nse') vT += nseBadge(q.figDate); else if (q.sampled) { vT += sampleBadge(); fT += sampleBadge(); }
  if (typ === 'index') {
    fT = 'Details';
    vR = [['P/E', q.pe ? f2(q.pe) : null], ['Dividend yield', q.divYield ? f2(q.divYield) + '%' : null]].concat(range);
    fR = [['Volume', q.volume ? fV(q.volume) : null], ['Type', 'Market index'], ['Exchange', /BSE/.test(sym) ? 'BSE' : 'NSE'], ['Symbol', escapeHTML(sym)]];
  } else if (item) {
    var n = item.nav, y = item.last ? null : bondFigures(item), ck = checksOf(checks, sym);
    vT = n ? 'Price against its value' + nseBadge(n.date) : item.last ? 'About this ETF' : 'Yield' + nseBadge(item.date); fT = 'Details';
    vR = n ? [['<span title="What one unit\'s share of the fund is worth, from AMFI">Fund value of a unit (NAV)</span>', fINp(n.nav)], ['Market close that day', fINp(n.close)], ['Difference', '<span class="' + (Math.abs(n.gap) > 0.02 ? 'dn' : '') + '">' + f2(Math.abs(n.gap) * 100) + '% ' + (n.gap >= 0 ? 'above' : 'below') + ' its value</span>'], beta]
      : item.last ? [beta] : [['Yield to maturity', y && y.ytm != null ? f2(y.ytm * 100) + '% a year' : null], ['Matures', item.maturity ? fmtDay(item.maturity) : null]];
    fR = [['Kind', escapeHTML(item.cat)], ['Traded on a typical day', ck ? fIN(ck.value) : null]].concat(range);
    if (n && Math.abs(n.gap) > 0.02) note = 'A gap this wide means buyers in the market are paying ' + (n.gap > 0 ? 'more' : 'less') + ' than the fund\'s holdings are worth. Gaps like this often close.';
  } else {
    vR = [['P/E', q.pe ? f2(q.pe) : res && res.profit < 0 ? 'none: it made a loss' : null], ['Earnings per share', q.eps ? fINp(q.eps) : null], ['Dividend yield', q.divYield != null ? f2(q.divYield) + '%' : null], beta];
    if (q.sampled) fR = [['ROE', pctOf(q.roe)], ['Gross margin', pctOf(q.grossMargin)], ['Total debt', q.totalDebtCr ? fMCr(q.totalDebtCr) : null]];
    else if (res) {
      fT += ' <span class="src-badge src-nse" title="' + (res.group ? 'The whole group' : 'The company on its own') + ', as filed with NSE">YEAR TO ' + monthName(res.end).toUpperCase() + '</span>';
      fR = [[res.kind === 'company' ? 'Sales' : 'Income', res.sales ? fMCr(res.sales) : null], ['Profit', '<span class="' + (res.profit < 0 ? 'dn' : '') + '">' + fMCr(res.profit) + '</span>'], ['<span title="Average growth in profit a year, over three years">Profit growth, 3 years</span>', res.profitGrowth == null ? null : pctOf(res.profitGrowth, true) + ' a year'],
        ['<span title="Profit as a share of the shareholders\' money at the year end">ROE</span>', pctOf(res.roe)], ['<span title="What is left of sales before interest, depreciation and tax">Operating margin</span>', res.margin == null ? null : f1(res.margin) + '%'],
        ['<span title="Borrowings for every Re 1 of shareholders\' money">Debt to equity</span>', res.debtEq == null ? null : f2(res.debtEq)]];
    } else { fR = []; note = 'No annual results could be read for this company.'; }
  }
  v.previousElementSibling.innerHTML = vT; f.previousElementSibling.innerHTML = fT;
  v.innerHTML = rows(vR); f.innerHTML = rows(fR) + (note ? '<div class="note" style="margin-top:4px">' + note + '</div>' : '');
  if (!q.sampled && $('a-beta')) loadBeta(q);
}
function loadBeta(q) {
  function set(b) { if (curA !== q || !$('a-beta')) return; if (b == null) $('a-beta').parentNode.parentNode.remove(); else { q.beta = b; $('a-beta').textContent = f2(b); } }
  function go(h) {
    if (!h) { set(null); return; }
    fetchHistory('^NSEI', '1y', function (n) { set(n ? betaAgainst({ dates: h.dates, prices: h.adjPrices || h.prices }, { dates: n.dates, prices: n.prices }) : null); });
  }
  if (q.hist) go(q.hist); else fetchHistory(q.sym, '1y', go);
}

function showPrice(q) {
  $('a-price').textContent = plainPrice(q.sym, q.price);
  var ce = $('a-chg'); ce.innerHTML = (q.chg == null ? '' : (q.chg >= 0 ? '+' : '') + f2(q.chg) + ' (' + (q.chg >= 0 ? '+' : '') + f2(q.chgPct) + '%) ') + (q.src === 'close' ? nseBadge(q.asOf, q.sym) : srcBadge(q.src)); ce.className = 'ks ' + (q.chg >= 0 ? 'up' : 'dn');
}
var aRange = '1d';
function drawPrice(hist, keep) {
  dC('a-c');
  if (!keep) delete chartViews['a-c'];
  toolState('a-c');
  var bs = $('a-ranges').querySelectorAll('button'), note = $('a-rng-note');
  for (var i = 0; i < bs.length; i++) bs[i].classList.toggle('on', bs[i].getAttribute('data-r') === aRange);
  note.textContent = '';
  if (aRange === '1d') { drawDay(hist && hist.day, note, keep, hist && hist.savedAt); return; }
  // with live data on, no chart is better than an invented one under a real price
  if (!hist || !hist.prices || !hist.prices.length || (LIVE_MODE && hist.src !== 'live' && hist.src !== 'saved')) { note.innerHTML = noChart(aRange, 'The price history'); return; }
  var p = hist.prices.filter(function (x) { return x != null; }), ret = (p[p.length - 1] / p[0] - 1) * 100, col = ret >= 0 ? C.up : C.dn;
  note.innerHTML = '<b class="' + (ret >= 0 ? 'up' : 'dn') + '">' + (ret >= 0 ? '+' : '') + f2(ret) + '%</b> over this period' + (hist.src === 'live' ? '' : hist.src === 'saved' ? savedBadge(hist.savedAt) : ' ' + srcBadge(hist.src));
  CH['a-c'] = new Chart($('a-c').getContext('2d'), {
    type: 'line',
    data: { labels: hist.dates, datasets: [{ label: 'Close', data: hist.prices, borderColor: col, borderWidth: 2, pointRadius: 0, fill: true, backgroundColor: fade(col, 0.07), spanGaps: true }] },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, plugins: { legend: { display: false }, tooltip: { displayColors: false, callbacks: { label: function (it) { return plainPrice(curSym, it.raw); } } } },
      scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { position: 'right', border: { display: false }, grid: { color: fade(C.mut, 0.14) }, ticks: { maxTicksLimit: 7, color: C.mut, font: { size: 11 }, callback: function (v) { return v.toLocaleString('en-IN'); } } } } },
    plugins: [crosshair]
  });
  toolState('a-c');
}
function axisPrice(v) { return Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
// One session against the previous close (the dashed line), coloured by which side it is on.
function drawDay(day, note, keep, savedAt) {
  if (!day) {
    note.innerHTML = LIVE_MODE ? noChart('1d', 'The one-day prices') : 'The one-day chart needs live prices. <button data-r="6mo">Show 6 months</button>';
    return;
  }
  var chg = day.prev ? (day.price / day.prev - 1) * 100 : null, col = chg == null || chg >= 0 ? C.up : C.dn, today = day.date === istDateStamp();
  note.innerHTML = (chg == null ? '' : '<b class="' + (chg >= 0 ? 'up' : 'dn') + '">' + (chg >= 0 ? '+' : '') + f2(chg) + '%</b> ') + (today ? 'today' + (!savedAt && nseSession(new Date(), nseHol).open ? ', updates every minute' : '') : 'on ' + fmtDay(day.date, true)) + (savedAt ? savedBadge(savedAt) : '');
  var ds = [{ label: 'Price', data: day.prices, borderColor: col, borderWidth: 2, pointRadius: 0, fill: day.prev ? { value: day.prev } : true, backgroundColor: fade(col, 0.07), spanGaps: true }];
  if (day.prev) ds.push({ label: 'Previous close', data: day.labels.map(function () { return day.prev; }), borderColor: C.mut, borderWidth: 1, borderDash: [3, 4], pointRadius: 0, pointHoverRadius: 0, fill: false });
  CH['a-c'] = new Chart($('a-c').getContext('2d'), {
    type: 'line', data: { labels: day.labels, datasets: ds },
    options: { responsive: true, maintainAspectRatio: false, animation: keep ? false : undefined, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false }, tooltip: { displayColors: false, filter: function (it) { return it.datasetIndex === 0 && it.raw != null; }, callbacks: { label: function (it) {
        var c = day.prev ? (it.raw / day.prev - 1) * 100 : null;
        return plainPrice(curSym, it.raw) + (c == null ? '' : '  ' + (c >= 0 ? '+' : '') + f2(c) + '%');
      } } } },
      scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 8, maxRotation: 0, color: C.mut, font: { size: 11 } } }, y: { position: 'right', border: { display: false }, grid: { color: fade(C.mut, 0.14) }, ticks: { maxTicksLimit: 7, color: C.mut, font: { size: 11 }, callback: function (v) { return v.toLocaleString('en-IN'); } } } } },
    plugins: [crosshair]
  });
  keepView('a-c');
}
// During market hours the one-day chart and the price above it move on every minute.
function refreshDay() {
  if (!LIVE_MODE || document.hidden || aRange !== '1d' || !$('scr-a').classList.contains('on') || !curA || curA.typ === 'mf' || curA.sym !== curSym || !nseSession(new Date(), nseHol).open) return;
  var sym = curSym;
  fetchIntraday(sym, function (day) {
    if (!day || sym !== curSym || aRange !== '1d' || !curA || curA.sym !== sym) return;
    var dc = dayChange(nseStocks, sym, day.price, day.meta, day.prev ? [day.prev, day.price] : []);
    curA.price = day.price; curA.chg = dc.chg; curA.chgPct = dc.chgPct; curA.src = 'live';
    showPrice(curA); drawPrice({ day: day }, true); keepChart(sym, '1d', day);
  });
}
function loadPriceChart(sym) {
  var want = aRange;
  $('a-ranges').querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-r') === want); });
  $('a-rng-note').textContent = 'Loading...';
  fetchRange(sym, want, function (hist) { if (want === aRange && sym === curSym) drawPrice(hist); });
}

// ---------- CHECK A TIP, CAN I GET OUT?, WHAT IS THE PRICE ASSUMING? ----------
// Three cards under a share. The first two use NSE's own warnings and trading figures
// (data/checks.json); the rules are tipChecks, exitPlan and growthNeeded in lib.js.
var EXIT_SHARE = 0.1; // sell no more than a tenth of a day's trading, so as not to push the price down
function heldQty(sym) { var h = port.filter(function (p) { return p.sym === sym && p.typ !== 'mf'; })[0]; return h ? h.qty : 0; }
function renderTips(q, typ, item, res) {
  var ck = LIVE_MODE ? checksOf(checks, q.sym) : null, tip = typ === 'stock' && !q.sampled && (ck || res);
  $('a-tip').style.display = tip ? '' : 'none';
  if (tip) {
    var list = tipChecks({ ck: ck, res: res, pe: q.pe, mcapCr: q.mcapCr, prices: q.hist && q.hist.prices }), bad = list.filter(function (x) { return x.bad; }).length;
    var IC = [['check', 'up'], ['alert-circle', 'wn'], ['alert-triangle', 'dn']];
    $('a-tip-h').innerHTML = bad ? '<b class="' + (list[0].bad === 2 ? 'dn' : 'wn') + '">' + countOf(bad, 'warning sign', 'warning signs') + '</b>' : '<b>No warning signs</b> in these checks. That alone doesn\'t make it a good buy.';
    $('a-tip-l').innerHTML = list.map(function (x) { return '<li><i class="ti ti-' + IC[x.bad][0] + ' ' + IC[x.bad][1] + '" aria-label="' + ['Fine', 'Worth a look', 'Serious'][x.bad] + '"></i><div><b>' + escapeHTML(x.t) + '</b><span>' + escapeHTML(x.d.replace(/Rs (?=\d)/g, '₹')) + '</span></div></li>'; }).join('');
    $('a-tip-n').innerHTML = (ck ? 'NSE\'s warnings and trading for ' + fmtDay(ck.date) + '. ' : 'NSE\'s warnings did not load, so only the results and price are checked. ')
      + 'Only people registered with SEBI may give paid advice: look for the name in its list of <a href="https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognisedFpi=yes&amp;intmId=14" target="_blank" rel="noopener noreferrer">research analysts</a> or <a href="https://www.sebi.gov.in/sebiweb/other/OtherAction.do?doRecognisedFpi=yes&amp;intmId=13" target="_blank" rel="noopener noreferrer">investment advisers</a>.';
  }
  $('a-exit').style.display = ck && typ !== 'index' ? '' : 'none';
  if (ck) { $('a-exit-q').value = heldQty(q.sym) || Math.max(1, Math.round(100000 / q.price)); renderExit(); }
  var pe = typ === 'stock' && !q.sampled && q.pe > 0;
  $('a-imp').style.display = pe ? '' : 'none';
  if (pe) { $('a-imp-pe').value = oddProfit(q.pe) ? 20 : Math.min(20, Math.round(q.pe)); $('a-imp').querySelector('.r').style.display = oddProfit(q.pe) ? 'none' : ''; renderImplied(); }
}
function daysText(p) { return p.days == null ? 'No regular buyers' : p.days <= 1 ? 'Within a day' : p.days <= 60 ? 'About ' + p.days + ' trading days' : 'More than ' + (p.days > 250 ? 'a year' : Math.floor(p.days / 21) + ' months'); }
var EXIT_CLS = { good: 'up', mid: 'wn', bad: 'dn' };
function renderExit() {
  var q = curA, ck = q && checksOf(checks, q.sym), n = parseFloat($('a-exit-q').value), held = q && heldQty(q.sym);
  if (!ck) return;
  if (!(n > 0)) { $('a-exit-d').textContent = '--'; $('a-exit-d').className = 'kv'; $('a-exit-r').innerHTML = ''; $('a-exit-n').textContent = 'Type a number of shares.'; return; }
  var p = exitPlan(n * q.price, ck, EXIT_SHARE), notes = [];
  $('a-exit-d').textContent = daysText(p); $('a-exit-d').className = 'kv ' + EXIT_CLS[p.level];
  $('a-exit-r').innerHTML = rows([['Your shares are worth', fIN(Math.round(n * q.price))], ['Traded on a typical day', fIN(ck.value)], ['Your part of a day\'s trading', p.ofDay == null ? null : p.ofDay < 0.0001 ? 'under 0.01%' : p.ofDay > 10 ? Math.round(p.ofDay) + ' times a full day' : (p.ofDay * 100).toFixed(p.ofDay < 0.01 ? 2 : p.ofDay < 0.1 ? 1 : 0) + '%'],
    ['Bought to keep, not for the day', ck.deliv == null ? null : ck.deliv + '%'], ['Most it can move in a day', ck.band ? ck.band + '% either way' : null], ['Closed at its lower limit', ck.band ? ck.low + ' of the last ' + ck.traded + ' days' : null]]);
  if (ck.low) notes.push('At the lower limit there are sellers and hardly any buyers, so you may not be able to sell at all that day.');
  if (/^(BE|BZ|ST|SZ)$/.test(ck.series)) notes.push('It is in the full-delivery group: shares bought today can only be sold after they reach your account.');
  if (/^(SM|ST|SZ)$/.test(ck.series)) notes.push('SME shares are sold in fixed lots, not one by one.');
  $('a-exit-n').textContent = (held ? 'You hold ' + round6(held) + '. ' : 'You don\'t hold any here, so this starts from about ₹1 lakh. ') + 'Counts selling up to a tenth of what trades on a typical day, so your own orders don\'t push the price down. A typical day is the middle one of the ' + ck.days + ' up to ' + fmtDay(ck.date) + '; in a panic there can be far fewer buyers. ' + notes.join(' ');
}
function renderImplied() {
  var q = curA, out = $('a-imp-o'), want = parseFloat($('a-imp-r').value) / 100, pe = parseFloat($('a-imp-pe').value), n = parseFloat($('a-imp-y').value), y = (q && q.divYield || 0) / 100;
  var g = q && want > -0.5 && want < 1 && n <= 40 ? growthNeeded(q.pe, y, want, pe, n) : null, res = LIVE_MODE && q ? resultsOf(results, q.sym) : null;
  if (g == null) { out.innerHTML = '<div class="note">Fill in all three boxes.</div>'; return; }
  if (oddProfit(q.pe)) { out.innerHTML = '<div class="note">Not worked out. The price is only ' + f1(q.pe) + ' times last year\'s profit, which nearly always means that profit included a one-off gain, or that a business has since left the company. Growth from a number like that would mislead you.</div>'; return; }
  function yr(x) { return (x >= 0 ? '+' : '-') + f1(Math.abs(x) * 100) + '%'; }
  var past = res && res.profitGrowth, cmp = past == null ? (res && res.profit > 0 && res.profit0 != null && res.profit0 <= 0 ? 'It made a loss three years before its last results, so there is no past growth to compare with.' : 'Its past growth could not be read, so there is nothing to compare with.')
    : 'Over the last three years its profit ' + (past >= 0 ? 'grew ' : 'fell ') + f1(Math.abs(past) * 100) + '% a year' + (past > 0 && g > past * 1.1 ? ', which is slower than that.' : past > 0 && g > 0 ? ', which is about as fast or faster.' : '.');
  var issue = shareIssue(res, splitsOf(nseStocks, q.sym), q.mcapCr > 0 && q.figDate ? { shares: q.mcapCr / q.price, date: q.figDate } : null);
  out.innerHTML = '<div class="imp-g"><div class="kv">' + yr(g) + ' a year</div><div class="ks">is how fast its profit per share has to grow, for ' + n + ' years, for you to earn ' + f1(want * 100) + '% a year from today\'s price. ' + cmp + '</div></div>'
    + (issue ? '<div class="imp-w"><i class="ti ti-alert-circle wn" aria-hidden="true"></i><div><b>Be careful with that comparison.</b> The company has ' + Math.round(issue.more * 100) + '% more shares than three years before, not counting splits and bonuses. That usually means a merger, or new shares sold to raise money. The profit is now shared among more shares'
      + ', so profit per share ' + (issue.growth >= 0 ? 'grew only about ' : 'fell about ') + f1(Math.abs(issue.growth) * 100) + '% a year. Compare the ' + yr(g) + ' with that.</div></div>' : '')
    + '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>If you want to earn</th>' + [15, 20, 30, 40].map(function (p) { return '<th>P/E ' + p + ' at the end</th>'; }).join('') + '</tr></thead><tbody>'
    + [0.08, 0.12, 0.15].map(function (w) { return '<tr><td>' + Math.round(w * 100) + '% a year</td>' + [15, 20, 30, 40].map(function (p) { return '<td>' + yr(growthNeeded(q.pe, y, w, p, n)) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>'
    + '<div class="note">Today\'s price is ' + f1(q.pe) + ' times a year\'s profit (NSE, ' + fmtDay(q.figDate) + '), and the dividend yield of ' + f2(y * 100) + '% is taken to stay the same. The P/E at the end is your guess, and it changes the answer a lot. This turns a price into the growth it needs; it doesn\'t say whether the company will manage it.</div>';
}
// "Can I get out?" for everything held.
function hideExitAll() { $('p-exit').style.display = 'none'; $('p-exit-err').style.display = 'none'; }
function doExitAll() {
  var err = $('p-exit-err'); hideExitAll();
  function fail(m) { err.textContent = m; err.style.display = 'block'; }
  if (!port.length) { fail('Add at least one holding first.'); return; }
  Promise.all([loadChecks(), loadListed()]).then(function () {
    if (!checks) { fail('NSE\'s trading figures did not load. Try again in a minute.'); return; }
    if (port.some(function (p) { return p.price > 0 && !realPrice(p.src); })) { fail('Some prices are simulated: switch live mode on and press Refresh first.'); return; }
    var slow = 0, slowV = 0, total = 0, funds = 0;
    var list = port.map(function (p) {
      var val = p.price ? p.price * p.qty : null, ck = checksOf(checks, p.sym), it = listed && listed.bySym[p.sym];
      if (p.typ === 'mf') { funds++; return { p: p, val: val, txt: 'Sold back to the fund', cls: 'up', why: 'any working day; tax-saver (ELSS) units after 3 years', o: -1 }; }
      // bonds are not in the daily delivery file: use what traded over the days in the exchange list
      if (!ck && it && it.cat && listedDays) ck = { value: it.rank * 1e7 / listedDays, low: 0, band: 0, avg: true };
      if (!val || !ck) return { p: p, val: val, txt: 'Not known', cls: '', why: val ? 'no NSE trading figures for it' : 'waiting for a price', o: 999 };
      var x = exitPlan(val, ck, EXIT_SHARE); total += val;
      if (x.level !== 'good') { slow++; slowV += val; }
      return { p: p, val: val, txt: daysText(x), cls: EXIT_CLS[x.level], why: fIN(ck.value) + (ck.avg ? ' a day on average' : ' on a typical day') + (ck.low ? '; closed at the lower limit on ' + ck.low + ' of ' + ck.traded + ' days' : '') + (/^(BE|BZ|ST|SZ)$/.test(ck.series) ? '; full delivery only' : ''), o: x.days == null ? 1e6 : x.days };
    }).sort(function (a, b) { return b.o - a.o; });
    $('p-exit-body').innerHTML = list.map(function (r) { return '<tr><td>' + escapeHTML(dispName(r.p, 30)) + '</td><td class="' + r.cls + '" style="font-weight:600">' + r.txt + '</td><td>' + (r.val ? fIN(r.val) : '--') + '</td><td class="wrapc">' + escapeHTML(r.why) + '</td></tr>'; }).join('');
    $('p-exit-sum').textContent = slow ? countOf(slow, 'holding', 'holdings') + ' worth ' + fIN(slowV) + ' could be slow or hard to sell.' : total ? 'Everything here with trading figures could be sold within a few days.' : '';
    $('p-exit-note').textContent = 'Counts selling up to a tenth of what trades on a typical day, so your own orders don\'t push the price down. A typical day is the middle one of the ' + checks.days + ' up to ' + fmtDay(checks.date) + '. In a panic there can be far fewer buyers.';
    $('p-exit').style.display = 'block';
  });
}

// ---------- FUNDAMENTAL SCORE ----------
// A simple, transparent 0-100 composite from valuation, profitability, leverage and
// income (yield). Bands (not sector-relative percentiles) since this is a lightweight
// client-side heuristic, not a substitute for real equity research.

function scoreBand(score) {
  if (score >= 70) return { label: 'Strong', cls: 'up' };
  if (score >= 45) return { label: 'Moderate', cls: 'neu' };
  return { label: 'Weak', cls: 'dn' };
}

function fundScoreBar(label, pct, cls) {
  pct = Math.max(0, Math.min(100, Math.round(pct)));
  return '<div class="fs-row"><span class="fs-l">' + label + '</span><div class="fs-bar"><div class="fs-fill ' + (cls || '') + '" style="width:' + pct + '%"></div></div><span class="fs-v">' + pct + '</span></div>';
}

function renderFundScore(q, typ, res) {
  var wrap = $('a-fscore'), roe = res ? res.roe : q.roe, debt = res ? res.debt : q.totalDebtCr;
  // no score without the two figures that carry most of it
  if (typ !== 'stock' || q.pe == null || roe == null || oddProfit(q.pe)) { wrap.style.display = 'none'; return; }
  function cut(x) { return Math.max(0, Math.min(100, x)); }
  var parts = [
    // lower P/E scores higher (P/E 10 -> 100, P/E 60+ -> 0)
    ['Valuation (P/E)', cut(100 - (q.pe - 10) / 50 * 100), 0.3],
    // ROE 0% -> 0, 30%+ -> 100
    ['Profitability (ROE)', cut(roe * 100 / 30 * 100), 0.3],
    // debt against market value; none -> 100, as much as the company is worth -> 0. Not for banks,
    // lenders and insurers, which have no figure here: other people's money is their business
    ['Debt', debt != null && q.mcapCr ? cut(100 - debt / q.mcapCr * 100) : null, 0.2],
    // dividend yield 0% -> 40, 4%+ -> 100
    ['Income (yield)', cut(40 + (q.divYield || 0) / 4 * 60), 0.2]
  ].filter(function (p) { return p[1] != null; });
  var all = parts.reduce(function (s, p) { return s + p[2]; }, 0), score = Math.round(parts.reduce(function (s, p) { return s + p[1] * p[2]; }, 0) / all), band = scoreBand(score);
  wrap.style.display = 'block';
  wrap.innerHTML = '<div class="ict">Fundamental score <span class="' + band.cls + '" style="font-weight:700;text-transform:none;letter-spacing:0">' + score + '/100 - ' + band.label + '</span>' + (q.sampled ? sampleBadge() : '') + '</div>'
    + parts.map(function (p) { return fundScoreBar(p[0], p[1]); }).join('')
    + '<div class="note" style="margin-top:7px">A rough score from fixed bands of P/E, ROE, debt against market value, and yield. It doesn\'t compare the company with others in its line of work, and it is not investment advice.'
    + (q.sampled ? ' It uses stored sample figures, not current ones.' : ' P/E, yield and market value are NSE\'s for ' + fmtDay(q.figDate) + '; ROE and debt are from the results for the year to ' + monthName(res.end) + '.' + (debt == null ? ' Debt is left out for banks, lenders and insurers.' : '')) + '</div>';
}

// ---------- TECHNICAL INDICATORS ----------

// sma, ema, boll, rsiCalc, macdCalc, atrCalc, lastVal live in lib.js (tested in tests/run.js).


function doT() {
  var sym = typedSymbol('t-sym') || 'RELIANCE.NS';
  setSymbol(sym);
  var per = $('t-per').value;
  $('t-load').style.display = 'block';
  $('t-main').style.display = 'none';
  $('t-err').style.display = 'none';
  fetchRange(sym, per, function (hist, err) {
    $('t-load').style.display = 'none';
    if (err || !hist) { $('t-err').style.display = 'block'; $('t-err').textContent = noHistory(sym); return; }
    $('t-main').style.display = 'block';
    delete chartViews['t-c']; setDrawing(null);
    tdata = { sym: sym, closes: hist.prices, vols: hist.volumes || [], dates: hist.dates, hist: hist };
    renderT();
  });
}

function renderT() {
  if (!tdata) return;
  var closes = tdata.closes, vols = tdata.vols, dates = tdata.dates;
  var s20 = sma(closes, 20), s50 = sma(closes, 50), e12 = ema(closes, 12), e26 = ema(closes, 26);
  var bb = boll(closes), r = rsiCalc(closes), macdR = macdCalc(closes), at = atrCalc(tdata.hist);
  var ml = macdR.line, ms = macdR.signal;
  // About one candle per 6 pixels, so a year on a phone shows weekly candles
  var wantCandles = $('t-style').value === 'candle';
  var cd = wantCandles ? toCandles(tdata.hist, Math.max(60, Math.floor(($('t-main').clientWidth || 700) / 6))) : null;
  var ds = cd ? candleDatasets(cd.bars) : [{ label: 'Price', data: closes, borderColor: C.acc, borderWidth: 1.5, pointRadius: 0, fill: false, order: 10 }];
  if (inds.sma) { ds.push({ label: 'SMA 20', data: s20, borderColor: C.up, borderWidth: 1, pointRadius: 0, fill: false, order: 5, borderDash: [4, 2] }); ds.push({ label: 'SMA 50', data: s50, borderColor: C.dn, borderWidth: 1, pointRadius: 0, fill: false, order: 4, borderDash: [6, 3] }); }
  if (inds.ema) { ds.push({ label: 'EMA 12', data: e12, borderColor: C.blue, borderWidth: 1, pointRadius: 0, fill: false, order: 3, borderDash: [3, 1] }); ds.push({ label: 'EMA 26', data: e26, borderColor: C.violet, borderWidth: 1, pointRadius: 0, fill: false, order: 2, borderDash: [5, 2] }); }
  if (inds.bb) { var bbU = [], bbL = []; for (var i = 0; i < bb.length; i++) { bbU.push(bb[i].u); bbL.push(bb[i].l); } ds.push({ label: 'BB upper', data: bbU, borderColor: fade(C.violet, 0.5), borderWidth: 1, pointRadius: 0, fill: false, order: 1, borderDash: [2, 2] }); ds.push({ label: 'BB lower', data: bbL, borderColor: fade(C.violet, 0.5), borderWidth: 1, pointRadius: 0, fill: '-1', backgroundColor: fade(C.violet, 0.05), order: 0, borderDash: [2, 2] }); }
  var str = inds.st ? supertrend(tdata.hist) : null, vw = inds.vwap ? vwapFrom(tdata.hist) : null;
  if (str) { ds.push({ label: 'Supertrend, rising', data: str.up, borderColor: C.up, borderWidth: 2, pointRadius: 0, fill: false, order: 1 }); ds.push({ label: 'Supertrend, falling', data: str.down, borderColor: C.dn, borderWidth: 2, pointRadius: 0, fill: false, order: 1 }); }
  if (vw) ds.push({ label: 'VWAP since ' + fmtDay(dates[0]), data: vw, borderColor: C.gold, borderWidth: 1.5, pointRadius: 0, fill: false, order: 1 });
  addDrawn(ds, dates, closes);
  dC('t-c');
  var sim = ' ' + histNote(tdata.hist);
  $('t-note').textContent = (cd ? 'Each candle is one ' + cd.unit + ': green closed above its open, red below. Bars at the bottom are volume.' + (cd.unit === 'day' ? '' : ' Indicators are still worked out on daily closes.')
    : wantCandles ? 'Candles need live prices with opens, highs and lows, so this is a line of closes.' : 'Daily closes.') + (lastVal(at) == null && closes.length >= 14 ? ' ATR' + (str ? ' and Supertrend need' : ' needs') + ' highs and lows, so ' + (str ? 'they are' : 'it is') + ' not shown.' : '')
    + (vw ? lastVal(vw) == null ? ' VWAP needs the number of shares traded, which this has none of.' : ' VWAP is the average price paid since the first day shown, so it changes with the period.' : '') + sim;
  tdata.at = cd ? cd.bars.map(function (b) { return b.at; }) : null; // the day a point on the chart stands for
  if (cd) drawCandles(cd, ds);
  else CH['t-c'] = new Chart($('t-c').getContext('2d'), { type: 'line', data: { labels: dates, datasets: ds }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 9, padding: 6, filter: function (it) { return !ds[it.datasetIndex].drawn; } } }, tooltip: { filter: function (it) { return !it.dataset.drawn; } } }, scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return '₹' + v.toFixed(0); } } } } }, plugins: [crosshair] });

  var subWrap = $('t-sw');
  dC('t-sub');
  var hasSub = inds.rsi || inds.macd || inds.vol || inds.atr;
  subWrap.style.display = hasSub ? 'block' : 'none';
  if (hasSub) {
    var sds = [];
    if (inds.rsi) { sds = [{ label: 'RSI 14', data: r, borderColor: C.up, borderWidth: 1.5, pointRadius: 0, fill: false }]; }
    else if (inds.macd) { sds = [{ label: 'MACD', data: ml, borderColor: C.acc, borderWidth: 1.5, pointRadius: 0, fill: false }, { label: 'Signal', data: ms, borderColor: C.dn, borderWidth: 1, pointRadius: 0, fill: false, borderDash: [4, 2] }]; }
    else if (inds.vol) { sds = [{ label: 'Volume', data: vols, backgroundColor: fade(C.acc, 0.3), borderColor: fade(C.acc, 0.5), borderWidth: 0, fill: true, type: 'bar' }]; }
    else if (inds.atr) { sds = [{ label: 'ATR 14', data: at, borderColor: C.acc2, borderWidth: 1.5, pointRadius: 0, fill: false, borderDash: [3, 2] }]; }
    CH['t-sub'] = new Chart($('t-sub').getContext('2d'), { type: 'line', data: { labels: dates, datasets: sds }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return inds.vol ? fV(v) : f1(v); } } } } } });
  }
  keepView('t-c');

  var lastR = lastVal(r), lastML = lastVal(ml), lastMS = lastVal(ms), lp = lastVal(closes), ls20 = lastVal(s20), ls50 = lastVal(s50);
  var bbVals = []; for (var bi = 0; bi < bb.length; bi++) { if (bb[bi].u != null) bbVals.push(bb[bi]); }
  var lbb = bbVals.length ? bbVals[bbVals.length - 1] : null;
  var latr = lastVal(at);
  $('t-iv').innerHTML = ir('RSI (14)', lastR ? f1(lastR) : '--') + ir('MACD line', lastML ? f2(lastML) : '--') + ir('MACD signal', lastMS ? f2(lastMS) : '--') + ir('SMA 20', ls20 ? fINp(ls20) : '--') + ir('SMA 50', ls50 ? fINp(ls50) : '--') + ir('ATR (14)', latr ? f2(latr) : '--')
    + (str ? ir('Supertrend (10, 3)', lastVal(str.up) == null && lastVal(str.down) == null ? '--' : fINp(str.up[str.up.length - 1] || str.down[str.down.length - 1])) : '') + (vw ? ir('VWAP', lastVal(vw) ? fINp(lastVal(vw)) : '--') : '');
  var sigs = [];
  if (lastR != null) { if (lastR > 70) sigs.push('<span class="dn">RSI ' + f1(lastR) + ' - overbought</span>'); else if (lastR < 30) sigs.push('<span class="up">RSI ' + f1(lastR) + ' - oversold</span>'); else sigs.push('RSI ' + f1(lastR) + ' - neutral'); }
  if (ls20 && ls50) { if (ls20 > ls50) sigs.push('<span class="up">SMA 20 above 50 - bullish</span>'); else sigs.push('<span class="dn">SMA 20 below 50 - bearish</span>'); }
  if (lastML != null && lastMS != null) { if (lastML > lastMS) sigs.push('<span class="up">MACD above signal - bullish</span>'); else sigs.push('<span class="dn">MACD below signal - bearish</span>'); }
  if (lbb && lp) { if (lp > lbb.u) sigs.push('<span class="dn">Above BB upper - extended</span>'); else if (lp < lbb.l) sigs.push('<span class="up">Below BB lower - oversold</span>'); else sigs.push('Price inside Bollinger bands'); }
  if (str && closes.length && (str.up[str.up.length - 1] || str.down[str.down.length - 1])) sigs.push(str.up[str.up.length - 1] ? '<span class="up">Above Supertrend - trend up</span>' : '<span class="dn">Below Supertrend - trend down</span>');
  if (vw && lastVal(vw)) sigs.push(lp >= lastVal(vw) ? '<span class="up">Above VWAP: the average buyer in this period is ahead</span>' : '<span class="dn">Below VWAP: the average buyer in this period is behind</span>');
  $('t-sig').innerHTML = sigs.length ? sigs.map(function (s) { return '<div class="ir"><span>' + s + '</span></div>'; }).join('') : '<div class="ir"><span style="color:var(--mut)">Toggle indicators above</span></div>';
}

// ---------- LINES DRAWN ON THE CHART ----------
// Trend lines and price levels, kept per symbol on this device (and in the backup). A line drawn
// before a split is moved to the new prices. See drawnValues in lib.js.
var DRAWN_KEY = 'finterm.drawn.v1', drawn = {}, drawing = null; // drawing: { kind: 'line' or 'level', from: first point }
try { drawn = sanitizeDrawn(JSON.parse(localStorage.getItem(DRAWN_KEY))); } catch (e) {}
function saveDrawn() { try { localStorage.setItem(DRAWN_KEY, JSON.stringify(drawn)); } catch (e) { console.warn('Lines were not saved:', e.message); } }
function drawnNow(d, last) {
  var f = d.on ? splitFactor(splitsOf(nseStocks, tdata.sym), d.on, last) : 1;
  return f === 1 ? d : { a: d.a, p: d.p / f, b: d.b, q: d.q / f };
}
function addDrawn(ds, dates, closes) {
  var list = drawn[tdata.sym] || [], last = dates[dates.length - 1], lo = Math.min.apply(null, closes), hi = Math.max.apply(null, closes), room = (hi - lo) * 0.35 || hi * 0.05;
  $('t-lines').innerHTML = list.map(function (d, i) {
    var v = drawnValues(drawnNow(d, last), dates).map(function (x) { return x != null && x >= lo - room && x <= hi + room ? x : null; }), end = drawnValues(drawnNow(d, last), dates)[dates.length - 1], name = (d.b == null ? 'Level' : 'Trend line') + (end == null ? '' : ' at ' + fINp(end));
    var seen = v.some(function (x) { return x != null; });
    if (seen) ds.push({ label: name, data: v, borderColor: C.ink, borderWidth: 1.5, borderDash: d.b == null ? [7, 4] : [], pointRadius: 0, fill: false, order: 0, drawn: true });
    return '<li>' + escapeHTML(name) + (seen ? '' : ' (outside this chart)') + ' <button type="button" class="x-b" data-line="' + i + '" aria-label="Remove ' + escapeHTML(name) + '" title="Remove"><i class="ti ti-x" aria-hidden="true"></i></button></li>';
  }).join('');
}
function setDrawing(kind) {
  drawing = kind ? { kind: kind } : null;
  ['line', 'level'].forEach(function (k) { var b = $('t-draw-' + k); b.classList.toggle('on', kind === k); b.setAttribute('aria-pressed', String(kind === k)); });
  $('t-draw-form').style.display = kind === 'level' ? '' : 'none';
  $('t-draw-hint').textContent = kind === 'line' ? 'Tap the chart where the line starts.' : kind === 'level' ? 'Tap the chart at the price, or type it.' : '';
}
function addLine(d) {
  var s = tdata.sym, l = drawn[s] = drawn[s] || [];
  if (l.length >= 20) { setDrawing(null); $('t-draw-hint').textContent = 'That is 20 lines on this chart. Remove one first.'; return; }
  d.on = istDateStamp(); l.push(d); saveDrawn(); setDrawing(null); renderT();
}
function chartTap(x, y) {
  var ch = CH['t-c'], a = ch && ch.chartArea; if (!drawing || !a || x < a.left || x > a.right || y < a.top || y > a.bottom) return;
  var i = Math.max(0, Math.min(ch.data.labels.length - 1, Math.round(ch.scales.x.getValueForPixel(x)))), px = r2(ch.scales.y.getValueForPixel(y)), day = tdata.dates[tdata.at ? tdata.at[i] : i];
  if (!(px > 0)) return;
  if (drawing.kind === 'level') { addLine({ a: day, p: px }); return; }
  if (!drawing.from) { drawing.from = { a: day, p: px }; $('t-draw-hint').textContent = 'From ' + fINp(px) + ' on ' + fmtDay(day) + '. Now tap where it ends.'; return; }
  var f = drawing.from;
  if (f.a === day) { $('t-draw-hint').textContent = 'Tap a different day for the other end.'; return; }
  addLine(f.a < day ? { a: f.a, p: f.p, b: day, q: px } : { a: day, p: px, b: f.a, q: f.p });
}
function initDrawing() {
  var cv = $('t-c'), at = null;
  ['line', 'level'].forEach(function (k) { $('t-draw-' + k).addEventListener('click', function () { setDrawing(drawing && drawing.kind === k ? null : k); }); });
  $('t-draw-form').addEventListener('submit', function (e) { e.preventDefault(); var v = parseFloat($('t-draw-px').value); if (v > 0 && tdata) { $('t-draw-px').value = ''; addLine({ a: tdata.dates[tdata.dates.length - 1], p: v }); } });
  $('t-lines').addEventListener('click', function (e) { var b = e.target.closest('[data-line]'); if (!b || !tdata) return; var l = drawn[tdata.sym]; l.splice(+b.getAttribute('data-line'), 1); if (!l.length) delete drawn[tdata.sym]; saveDrawn(); renderT(); });
  // a tap, not the end of a drag or a pinch
  cv.addEventListener('pointerdown', function (e) { at = e.isPrimary ? { x: e.clientX, y: e.clientY } : null; });
  cv.addEventListener('pointerup', function (e) { if (!at || Math.abs(e.clientX - at.x) + Math.abs(e.clientY - at.y) > 10) return; var r = cv.getBoundingClientRect(); chartTap(e.clientX - r.left, e.clientY - r.top); at = null; });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && drawing) setDrawing(null); });
}

// Chart.js has no candle type, so each candle is two floating bars: a thin one from low to high
// and a wide one from open to close. Volume uses its own hidden scale along the bottom quarter.
function candleDatasets(bars) {
  var col = bars.map(function (b) { return b.c >= b.o ? C.up : C.dn; });
  return [
    { type: 'bar', label: 'Low to high', data: bars.map(function (b) { return [b.l, b.h]; }), backgroundColor: col, barThickness: 1, grouped: false, order: 21 },
    { type: 'bar', label: 'Price', data: bars.map(function (b) { return [Math.min(b.o, b.c), Math.max(b.o, b.c)]; }), backgroundColor: col, barPercentage: 0.75, categoryPercentage: 0.95, minBarLength: 1, borderSkipped: false, grouped: false, order: 20 },
    { type: 'bar', label: 'Volume', data: bars.map(function (b) { return b.v; }), backgroundColor: bars.map(function (b) { return b.c >= b.o ? fade(C.up, 0.22) : fade(C.dn, 0.22); }), barPercentage: 0.75, categoryPercentage: 0.95, grouped: false, yAxisID: 'v', order: 30 }
  ];
}
function drawCandles(cd, ds) {
  var bars = cd.bars;
  // the overlays were worked out on daily closes: take each one at the candle's last day
  var sets = ds.map(function (d, i) { if (i > 2) d.data = bars.map(function (b) { return d.data[b.at]; }); return d; });
  var fit = candleFit(bars, sets.slice(3), 0, bars.length - 1);
  CH['t-c'] = new Chart($('t-c').getContext('2d'), { type: 'bar', data: { labels: bars.map(function (b) { return b.date; }), datasets: sets.map(function (d, i) { if (i > 2) d.type = 'line'; return d; }) },
    options: { responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: sets.length > 3, labels: { color: C.mut, font: { size: 11 }, boxWidth: 9, padding: 6, filter: function (it) { return it.datasetIndex > 2 && !sets[it.datasetIndex].drawn; } } },
        tooltip: { filter: function (it) { return it.datasetIndex === 1 || it.datasetIndex > 2 && !it.dataset.drawn; }, callbacks: { label: function (it) {
          if (it.datasetIndex > 2) return it.dataset.label + ': ' + (it.raw == null ? '--' : f2(it.raw));
          var b = bars[it.dataIndex];
          return ['Open ' + f2(b.o) + '   High ' + f2(b.h), 'Low ' + f2(b.l) + '   Close ' + f2(b.c), 'Volume ' + fV(b.v)];
        } } }
      },
      scales: {
        x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } },
        y: { position: 'right', border: { display: false }, min: fit.min, max: fit.max, grid: { color: fade(C.mut, 0.1) }, ticks: { includeBounds: false, color: C.mut, font: { size: 11 }, callback: function (v) { return '₹' + v.toFixed(this.max - this.min < 13 ? 1 : 0); } } },
        v: { display: false, beginAtZero: true, max: fit.vol }
      } }, plugins: [crosshair] });
  CH['t-c'].$bars = bars;
}
// Price and volume scales for the candles from lo to hi. Bar charts start at zero unless told
// otherwise; the extra room below the lows is for volume.
function candleFit(bars, lines, a, b) {
  var lo = Infinity, hi = -Infinity, vol = 0;
  for (var i = a; i <= b; i++) {
    lo = Math.min(lo, bars[i].l); hi = Math.max(hi, bars[i].h); vol = Math.max(vol, bars[i].v);
    (lines || []).forEach(function (d) { var v = d.drawn ? null : d.data[i]; if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });
  }
  var room = (hi - lo) || hi * 0.02;
  return { min: Math.max(0, lo - room * 0.3), max: hi + room * 0.04, vol: (vol || 1) * 4 };
}
function fitCandles(ch, a, b) {
  var f = candleFit(ch.$bars, ch.data.datasets.slice(3), a, b), s = ch.options.scales;
  s.y.min = f.min; s.y.max = f.max; s.v.max = f.vol;
}

function tog(k) {
  if (k === 'rsi' || k === 'macd' || k === 'vol' || k === 'atr') {
    if (inds[k]) { inds[k] = false; } else { inds.rsi = false; inds.macd = false; inds.vol = false; inds.atr = false; inds[k] = true; }
  } else { inds[k] = !inds[k]; }
  var chips = document.querySelectorAll('.chip[data-ind]');
  for (var i = 0; i < chips.length; i++) { var id = chips[i].getAttribute('data-ind'); chips[i].classList.toggle('on', !!inds[id]); }
  if (tdata) renderT();
}

// ---------- OPTIONS CHAIN (Black-Scholes) ----------

// bsm (Black-Scholes with Greeks) lives in lib.js. The old inline version used an inaccurate normal-CDF approximation.

// Expiry dates, lot sizes and closing prices come from data/options.json (NSE's F&O bhavcopy,
// rebuilt after each trading day by tools/update-options-data.ps1). The index level is live. Volatility is
// what NSE's closing prices for that expiry imply; if the file is over 8 days old, NIFTY uses
// India VIX instead. Without the file, three rough expiries are offered.
var OPT_SEED = { NIFTY: { spot: 25000, vol: 13.5, ySym: '^NSEI', step: 50, lot: 65 }, BANKNIFTY: { spot: 60000, vol: 15, ySym: '^NSEBANK', step: 100, lot: 30 } };
var optReq = 0, optData = null, optLoad = null, optLegs = [], optSpotSrc = '', optVolSrc = '';
function loadOptions() {
  if (!optLoad) {
    optLoad = fetch('data/options.json').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .catch(function (e) { console.warn('Options file failed to load:', e.message); optLoad = null; return null; });
  }
  return optLoad.then(function (d) { optData = d; return d; });
}
function optIdx() { return $('opt-idx').value; }
function optSet() { return optData && optData[optIdx()] || null; }
function optLot() { var s = optSet(); return s ? s.lot : OPT_SEED[optIdx()].lot; }
function optRows() { var s = optSet(); return s && s.expiries[$('opt-exp').value] || []; }
function optT() { return Math.max(yearsToExpiry($('opt-exp').value, new Date()), 1 / 365 / 24); }
function optInputs() {
  var seed = OPT_SEED[optIdx()], S = parseFloat($('opt-price').value), iv = parseFloat($('opt-vol').value);
  return { S: S > 0 ? S : seed.spot, sigma: (iv > 0 && iv < 300 ? iv : seed.vol) / 100, T: optT(), r: RBI_REPO };
}
function fillExpiries() {
  var s = optSet(), now = new Date(), sel = $('opt-exp'), today = istDateStamp(), was = sel.value;
  var dates = s ? Object.keys(s.expiries).filter(function (d) { return yearsToExpiry(d, now) > 0; }).sort() : [];
  sel.innerHTML = '';
  if (dates.length) dates.forEach(function (d) { var n = daysBetween(today, d); sel.add(new Option(fmtDay(d) + ' (' + (n === 0 ? 'today' : countOf(n, 'day', 'days')) + ')', d)); });
  else [[7, 'About 1 week'], [30, 'About 1 month'], [90, 'About 3 months']].forEach(function (x) { sel.add(new Option(x[1], addDays(today, x[0]))); });
  // the nearest expiry with at least 3 days left, unless one was already chosen
  var pick = dates.indexOf(was) >= 0 ? was : dates.filter(function (d) { return daysBetween(today, d) >= 3; })[0];
  if (pick) sel.value = pick;
}
function setOptVol(done) {
  var seed = OPT_SEED[optIdx()], s = optSet(), v = null, req = optReq;
  if (s && daysBetween(optData.date, istDateStamp()) <= 8) v = atmVol(optRows(), s.spot, yearsToExpiry($('opt-exp').value, new Date(optData.date + 'T10:00:00Z')), RBI_REPO);
  if (v) { $('opt-vol').value = (v * 100).toFixed(1); optVolSrc = 'volatility implied by NSE\'s closing prices on ' + fmtDay(optData.date); done(); return; }
  $('opt-vol').value = seed.vol; optVolSrc = 'volatility ' + seed.vol + '% is a stored default';
  if (optIdx() !== 'NIFTY') { done(); return; }
  fetchPriceOnly('^INDIAVIX', function (q) {
    if (req !== optReq) return;
    if (q && q.src === 'live') { $('opt-vol').value = (Math.round(q.price * 100) / 100); optVolSrc = 'volatility is India VIX, live'; }
    done();
  });
}
function updOptDefaults() {
  var seed = OPT_SEED[optIdx()], req = ++optReq;
  loadOptions().then(function () {
    if (req !== optReq) return;
    var s = optSet();
    $('opt-price').value = s ? s.spot : seed.spot; optSpotSrc = s ? 'Index level: NSE close on ' + fmtDay(optData.date) : 'Index level is a stored default';
    fillExpiries();
    setOptVol(function () { usePreset(); });
    fetchPriceOnly(seed.ySym, function (q) {
      if (req !== optReq || !q || (q.src !== 'live' && q.src !== 'close')) return; // the user switched index meanwhile
      $('opt-price').value = Math.round(q.price * 100) / 100; optSpotSrc = 'Index level ' + (q.src === 'live' ? 'live from Yahoo Finance' : 'at the NSE close on ' + fmtDay(q.asOf));
      usePreset();
    });
  });
}
function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function buildChain() {
  var o = optInputs(), step = OPT_SEED[optIdx()].step * 2, mid = Math.round(o.S / step) * step, real = {}, html = '';
  optRows().forEach(function (x) { real[x[0]] = x; });
  var atm = bsm(o.S, o.S, o.T, o.r, o.sigma, 'call');
  $('og-call').textContent = fINp(atm.price);
  $('og-put').textContent = fINp(bsm(o.S, o.S, o.T, o.r, o.sigma, 'put').price);
  $('og-delta').textContent = f2(atm.delta);
  function px(v) { return v == null ? '--' : f2(v); }
  function act(type, k) { return '<span class="bs"><button data-leg="' + type + '|1|' + k + '" title="Add: buy this ' + type + '" aria-label="Buy ' + k + ' ' + type + '">B</button><button data-leg="' + type + '|-1|' + k + '" title="Add: sell this ' + type + '" aria-label="Sell ' + k + ' ' + type + '">S</button></span>'; }
  for (var i = -5; i <= 5; i++) {
    var K = mid + i * step, c = bsm(o.S, K, o.T, o.r, o.sigma, 'call'), p = bsm(o.S, K, o.T, o.r, o.sigma, 'put'), x = real[K] || [];
    html += '<tr' + (K < o.S ? ' class="itm"' : '') + '><td style="font-weight:700">' + K.toLocaleString('en-IN') + '</td><td>' + px(x[1]) + '</td><td>' + f2(c.price) + act('call', K) + '</td><td>' + f2(c.delta) + '</td><td>' + c.gamma.toFixed(4) + '</td><td>' + f2(c.theta) + '</td><td>' + f2(c.vega) + '</td><td>' + px(x[2]) + '</td><td>' + f2(p.price) + act('put', K) + '</td><td>' + f2(p.delta) + '</td></tr>';
  }
  $('opt-body').innerHTML = html;
  $('opt-src').textContent = optSpotSrc + '; ' + optVolSrc + '. Risk-free rate ' + RBI_POLICY.repo.toFixed(2) + '% (RBI repo, ' + RBI_POLICY.asOf + ').'
    + (optData ? ' NSE close columns are ' + fmtDay(optData.date) + '; "--" means that option did not trade.' : ' NSE\'s expiry list did not load, so the expiries are rough.');
}

// ---------- PAYOFF ----------
// [side, type, strikes away from the money]
var OPT_PRESETS = {
  'long-call': [[1, 'call', 0]], 'long-put': [[1, 'put', 0]],
  'bull-call': [[1, 'call', 0], [-1, 'call', 2]], 'bear-put': [[1, 'put', 0], [-1, 'put', -2]],
  straddle: [[1, 'call', 0], [1, 'put', 0]], strangle: [[1, 'call', 2], [1, 'put', -2]],
  condor: [[1, 'put', -4], [-1, 'put', -2], [-1, 'call', 2], [1, 'call', 4]], empty: []
};
// NSE's close is used as the price while the index is still near where it was at that close.
// After that it would be out of step with the index, so the model's price is used.
function legPrice(l) {
  var o = optInputs(), s = optSet(), row = optRows().filter(function (x) { return x[0] === l.k; })[0], v = row && row[l.type === 'call' ? 1 : 2];
  if (v > 0 && s && Math.abs(o.S / s.spot - 1) < 0.003 && daysBetween(optData.date, istDateStamp()) <= 4) return { prem: v, src: 'NSE close' };
  return { prem: Math.round(bsm(o.S, l.k, o.T, o.r, o.sigma, l.type).price * 20) / 20, src: 'model' };
}
function addLeg(type, side, k) {
  if (optLegs.length >= 6) { alert('Up to 6 options at a time.'); return; }
  var l = { type: type, side: side, k: k, lots: 1 }, p = legPrice(l); l.prem = p.prem; l.src = p.src; optLegs.push(l);
}
function usePreset() {
  var how = OPT_PRESETS[$('opt-preset').value], step = OPT_SEED[optIdx()].step * 2, mid = Math.round(optInputs().S / step) * step;
  if (how) { optLegs = []; how.forEach(function (x) { addLeg(x[1], x[0], mid + x[2] * step); }); }
  else repriceLegs();
  buildChain(); renderLegs();
}
// a price typed by the user is kept; the others follow the inputs
function repriceLegs() { optLegs.forEach(function (l) { if (l.src !== 'yours') { var p = legPrice(l); l.prem = p.prem; l.src = p.src; } }); }
function optChanged() { repriceLegs(); buildChain(); renderLegs(); }
function legStrikes(k) {
  var step = OPT_SEED[optIdx()].step, mid = Math.round(optInputs().S / step) * step, out = [];
  for (var i = -30; i <= 30; i++) out.push(mid + i * step);
  if (out.indexOf(k) < 0) { out.push(k); out.sort(function (a, b) { return a - b; }); }
  return out;
}
function renderLegs() {
  $('opt-legs').innerHTML = optLegs.map(function (l, i) {
    return '<div class="leg" data-i="' + i + '"><select data-f="side" aria-label="Buy or sell"><option value="1"' + (l.side > 0 ? ' selected' : '') + '>Buy</option><option value="-1"' + (l.side < 0 ? ' selected' : '') + '>Sell</option></select>'
      + '<select data-f="type" aria-label="Call or put"><option value="call"' + (l.type === 'call' ? ' selected' : '') + '>Call</option><option value="put"' + (l.type === 'put' ? ' selected' : '') + '>Put</option></select>'
      + '<select data-f="k" aria-label="Strike">' + legStrikes(l.k).map(function (k) { return '<option value="' + k + '"' + (k === l.k ? ' selected' : '') + '>' + k.toLocaleString('en-IN') + '</option>'; }).join('') + '</select>'
      + '<label>Lots<input data-f="lots" type="number" min="1" max="500" step="1" value="' + l.lots + '"/></label>'
      + '<label>Price<input data-f="prem" type="number" min="0" step="0.05" value="' + l.prem + '"/></label><small>' + (l.src === 'yours' ? 'your price' : l.src === 'model' ? 'model price' : l.src) + '</small>'
      + '<button class="btn" data-f="x" aria-label="Remove this option"><i class="ti ti-trash" aria-hidden="true"></i></button></div>';
  }).join('') || '<div class="note">Pick a strategy above, or press B or S in the table below to add options one by one.</div>';
  renderPayoff();
}
function onLegChange(e) {
  var f = e.target.getAttribute('data-f'), row = e.target.closest('.leg'); if (!f || !row || f === 'x') return;
  var l = optLegs[+row.getAttribute('data-i')], v = parseFloat(e.target.value);
  if (f === 'type') l.type = e.target.value; else if (f === 'side') l.side = v; else if (f === 'k') l.k = v;
  else if (f === 'lots') l.lots = Math.max(1, Math.min(500, Math.round(v) || 1)); else if (v >= 0) { l.prem = v; l.src = 'yours'; }
  if (f === 'type' || f === 'k') { var p = legPrice(l); l.prem = p.prem; l.src = p.src; }
  $('opt-preset').value = 'own';
  if (f === 'lots' || f === 'prem') { row.querySelector('small').textContent = l.src === 'yours' ? 'your price' : l.src === 'model' ? 'model price' : l.src; renderPayoff(); } else renderLegs();
}
// brokerage per order, kept on this device
function optFee() { var v = parseFloat($('opt-fee').value); return v >= 0 && v <= 1000 ? v : 20; }
function renderPayoff() {
  dC('opt-pay-c');
  $('opt-pay').style.display = optLegs.length ? '' : 'none';
  if (!optLegs.length) return;
  var lot = optLot(), fee = optFee(), st = payoffStats(optLegs, lot, fee), plain = payoffStats(optLegs, lot).breakevens, o = optInputs(), ks = optLegs.map(function (l) { return l.k; });
  function money(x) { return (x < 0 ? '-' : '') + '₹' + Math.abs(Math.round(x)).toLocaleString('en-IN'); }
  $('op-max').textContent = st.maxProfit === Infinity ? 'Unlimited' : money(st.maxProfit);
  $('op-loss').textContent = st.maxLoss === -Infinity ? 'Unlimited' : money(st.maxLoss);
  // each breakeven as an index level, with how far the index is from it now
  $('op-be').innerHTML = st.breakevens.length ? st.breakevens.map(function (b) {
    var far = Math.round((b / o.S - 1) * 1000) / 10;
    return '<span class="be">' + Math.round(b).toLocaleString('en-IN') + ' <small>(' + (far > 0 ? '+' : '') + (far || 0).toFixed(1) + '%)</small></span>';
  }).join(' and ') : 'None';
  $('op-be0').textContent = (plain.map(function (b) { return Math.round(b).toLocaleString('en-IN'); }).join(' and ') || 'None') + ' before charges';
  $('op-net-l').textContent = st.net < 0 ? 'You pay' : 'You receive'; $('op-net').textContent = money(Math.abs(st.net));
  $('op-fee').textContent = money(holdCharges(optLegs, lot, fee));
  $('op-fee0').textContent = optLegs.some(function (l) { return l.side > 0; }) ? 'plus ' + pct(OPT_CHARGES.sttExercise, 2) + ' STT on any payout at expiry' : 'if held to expiry';
  $('op-odds').textContent = Math.round(profitChance(optLegs, lot, fee, o.S, o.T, o.r, o.sigma) * 100) + '%';
  var far = Math.max.apply(null, ks.concat(st.breakevens).map(function (k) { return Math.abs(k / o.S - 1); }).concat(0.02)), w = Math.min(far * 1.6, 0.3), lo = o.S * (1 - w), hi = o.S * (1 + w), xs = [];
  for (var j = 0; j <= 120; j++) xs.push(lo + (hi - lo) * j / 120);
  xs = xs.concat(ks, st.breakevens, [o.S]).filter(function (x) { return x >= lo && x <= hi; }).sort(function (a, b) { return a - b; });
  // closing everything today: the way in and the way out both cost an order
  function now(S) {
    return optLegs.reduce(function (s, l) {
      var n = l.lots * lot, p = bsm(S, l.k, o.T, o.r, o.sigma, l.type).price;
      return s + l.side * n * (p - l.prem) - orderCharges(l.side, n * l.prem, fee) - orderCharges(-l.side, n * p, fee);
    }, 0);
  }
  CH['opt-pay-c'] = new Chart($('opt-pay-c').getContext('2d'), {
    type: 'line',
    data: { datasets: [
      { label: 'At expiry', data: xs.map(function (x) { return { x: x, y: payoffAt(optLegs, x, lot, fee) }; }), borderColor: C.ink, borderWidth: 2, pointRadius: 0, fill: { target: 'origin', above: fade(C.up, 0.16), below: fade(C.dn, 0.14) } },
      { label: 'If the index moved there today (model)', data: xs.map(function (x) { return { x: x, y: now(x) }; }), borderColor: C.acc, borderWidth: 1.5, borderDash: [5, 4], pointRadius: 0, fill: false }
    ] },
    options: { responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { color: C.mut, font: { size: 11 }, boxWidth: 14, boxHeight: 1, padding: 8 } },
        tooltip: { callbacks: { title: function (it) { var x = it[0].parsed.x; return optIdx() + ' at ' + Math.round(x).toLocaleString('en-IN') + ' (' + (x >= o.S ? '+' : '') + f1((x / o.S - 1) * 100) + '%)'; }, label: function (it) { return (it.datasetIndex ? 'Today: ' : 'At expiry: ') + money(it.parsed.y); } } } },
      scales: { x: { type: 'linear', min: lo, max: hi, grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: function (v) { return Math.round(v).toLocaleString('en-IN'); } } },
        y: { position: 'right', border: { display: false }, grid: { color: function (c) { return c.tick && c.tick.value === 0 ? C.mut : fade(C.mut, 0.14); } }, ticks: { maxTicksLimit: 7, color: C.mut, font: { size: 11 }, callback: function (v) { return money(v); } } } } },
    plugins: [{ id: 'spot', afterDraw: function (ch) {
      var x = ch.scales.x.getPixelForValue(o.S), a = ch.chartArea, g = ch.ctx; if (x < a.left || x > a.right) return;
      g.save(); g.strokeStyle = C.mut; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x, a.top); g.lineTo(x, a.bottom); g.stroke();
      g.setLineDash([]); g.fillStyle = C.mut; g.font = '600 11px ' + Chart.defaults.font.family; g.textAlign = 'left'; g.fillText('Now', x + 5, a.top + 10); g.restore();
    } }]
  });
  var sells = optLegs.some(function (l) { return l.side < 0; });
  $('op-note').textContent = 'One lot is ' + lot + ' units. For ' + fmtDay($('opt-exp').value) + '. Every figure except the premium is after charges: ₹' + fee + ' brokerage per option to open it and again at expiry, STT, NSE and SEBI fees, stamp duty and GST. Rates checked ' + fmtDay(OPT_CHARGES.checked) + '; your broker may charge differently. Income tax is not included. The chance of profit is worked out from the volatility above; it is not a forecast.'
    + (sells ? ' Selling options needs margin with your broker' + (st.maxLoss === -Infinity ? ', and there is no limit to what this mix can lose.' : '.') : '')
    + (st.maxLoss > -Infinity && [Math.min.apply(null, ks) * 0.9, Math.max.apply(null, ks) * 1.1].some(function (x) { return payoffAt(optLegs, x, lot, fee) < st.maxLoss - 1; }) ? ' If the index runs far past the outer strikes, STT on the option you bought adds a little to the loss.' : '');
}

// ---------- POSITION SIZE ----------

function goSize(sym) { fillSize(sym); sw('size'); }
function fillSize(sym) {
  var d = wlData[sym], price = curA && curA.sym === sym ? curA.price : d && d.stats ? d.stats.price : null;
  $('sz-sym').value = sym; $('sz-entry').value = price ? r2(price) : ''; $('sz-stop').value = ''; $('sz-target').value = '';
  $('sz-src').textContent = price ? 'Entry filled in with the latest price for ' + shortSym(sym) + '. Change it if you plan to buy at another price.' : '';
  renderSize();
}
function sizePrice() {
  var s = readSymbol($('sz-sym').value); if (!s) { $('sz-src').textContent = 'Enter a symbol, e.g. TCS.NS.'; return; }
  s = alertSymbol(s); $('sz-sym').value = s; $('sz-src').textContent = 'Loading the price...';
  fetchPriceOnly(s, function (q) {
    if ($('sz-sym').value !== s) return;
    if (!q) { $('sz-src').textContent = 'No price came back for ' + shortSym(s) + '. Type it yourself.'; return; }
    $('sz-entry').value = r2(q.price);
    $('sz-src').textContent = q.src === 'live' ? 'Live price for ' + shortSym(s) + '.' : q.src === 'close' ? 'Live prices did not load, so this is the NSE close on ' + fmtDay(q.asOf) + '.' : 'SIMULATED price: live mode is off.';
    renderSize();
  });
}
function renderSize() {
  function v(id) { var x = parseFloat($(id).value); return isFinite(x) ? x : null; }
  var err = $('sz-err'), main = $('sz-main'), r;
  try { r = positionSize({ capital: v('sz-cap'), riskPct: v('sz-risk'), entry: v('sz-entry'), stop: v('sz-stop'), target: v('sz-target'), costPct: Math.max(0, v('sz-cost') || 0) }); }
  catch (e) {
    main.style.display = 'none';
    // say nothing while the form is still being filled in
    var wait = v('sz-entry') == null || v('sz-stop') == null;
    err.style.display = wait ? 'none' : 'block'; err.textContent = e.message; return;
  }
  err.style.display = 'none'; main.style.display = '';
  var cap = v('sz-cap'), entry = v('sz-entry'), stop = v('sz-stop'), target = v('sz-target');
  $('sz-qty').textContent = countOf(r.qty, 'share', 'shares');
  $('sz-amt').textContent = fINp(r.amount); $('sz-amt-s').textContent = pct(r.share) + ' of your capital';
  $('sz-loss').textContent = fINp(r.risk); $('sz-loss-s').textContent = pct(r.risk / cap, 2) + ' of your capital';
  $('sz-gain').textContent = r.gain == null ? '--' : fINp(r.gain); $('sz-gain-s').textContent = r.ratio == null ? 'Add a target to see this' : r.ratio > 0 ? f1(r.ratio) + ' times the loss' : 'costs are more than the gain';
  var end = target != null ? target : entry + (entry - stop), a = (entry - stop) / (end - stop) * 100;
  $('sz-bar').innerHTML = '<span class="sz-l" style="width:' + a.toFixed(1) + '%"></span>' + (target != null ? '<span class="sz-g" style="width:' + (100 - a).toFixed(1) + '%"></span>' : '');
  $('sz-bar-l').innerHTML = '<span>Stop ' + fINp(stop) + ' <b class="dn">-' + f1((1 - stop / entry) * 100) + '%</b></span><span>Entry ' + fINp(entry) + '</span><span>' + (target != null ? 'Target ' + fINp(target) + ' <b class="up">+' + f1((target / entry - 1) * 100) + '%</b>' : '') + '</span>';
  $('sz-note').textContent = (r.qty === 0 ? (entry > cap ? 'One share costs more than your capital. ' : 'Even one share would lose more than you allow. Use a closer stop-loss or a higher risk limit. ')
      : r.capped ? 'Your money runs out before your risk limit: it allows ' + r.byRisk.toLocaleString('en-IN') + ' shares, but your capital buys ' + r.qty.toLocaleString('en-IN') + '. '
      : 'Each share risks ' + fINp(r.perShare) + ' including costs, and your limit is ' + fINp(r.budget) + ' on this trade. ')
    + (r.winRate != null && r.qty ? 'With this target you need to be right about ' + Math.ceil(r.winRate * 100) + ' times in 100 to break even. ' : '')
    + 'A stock can open below your stop-loss, so the real loss can be larger. This is arithmetic on the numbers you enter, not advice to buy.';
  $('sz-rec').disabled = !r.qty; $('sz-rec').setAttribute('data-qty', r.qty);
}
function recordSize() {
  var s = readSymbol($('sz-sym').value); if (!s) { $('sz-src').textContent = 'Enter a symbol first, e.g. TCS.NS.'; $('sz-sym').focus(); return; }
  var qty = $('sz-rec').getAttribute('data-qty'), entry = $('sz-entry').value;
  goTrade(alertSymbol(s)); $('p-qty').value = qty; $('p-cost').value = entry;
}

// ---------- COMING UP FOR YOUR HOLDINGS ----------

var EVENT_DAYS = 90, eventsAll = false;
function renderEvents() {
  var box = $('p-ev'), own = port.filter(function (p) { return p.typ !== 'mf'; });
  if (!own.length) { box.style.display = 'none'; return; }
  Promise.all([loadMarket(), own.some(function (p) { return p.typ === 'bond'; }) ? loadListed() : null]).then(function (r) {
    var m = r[0], l = r[1], today = istDateStamp(), gold = false;
    box.style.display = '';
    if (!m && !l) { $('p-ev-list').innerHTML = '<div class="note">The events file did not load. Try again in a minute.</div>'; return; }
    var held = port.filter(function (p) { return p.typ !== 'mf'; }).map(function (p) {
      var f = l && p.typ === 'bond' && l.bySym[p.sym];
      if (/^SGB/.test(p.sym)) gold = true;
      return { sym: p.sym, typ: p.typ, qty: p.qty, name: dispName(p, 34), maturity: f ? f.maturity : null, coupon: f ? couponRate(f.name) : null };
    });
    var ev = holdingEvents(held, m, today, addDays(today, EVENT_DAYS)), show = eventsAll ? ev : ev.slice(0, 6);
    $('p-ev-list').innerHTML = show.map(function (e) {
      return '<div class="earn-item"><div><span class="ev-k ev-' + e.kind.toLowerCase() + '">' + e.kind + '</span> <a href="#" data-sym="' + escapeHTML(e.sym) + '" data-kind="' + e.kind + '">' + escapeHTML(e.name) + '</a><div style="font-size:13px;color:var(--mut)">' + escapeHTML(e.text) + (e.amount != null ? '. About ' + fINp(e.amount) + ' for what you hold now' : '') + '</div></div>'
        + '<div style="text-align:right;white-space:nowrap"><div style="font-size:12px;font-weight:700">' + fmtDay(e.date, true) + '</div><div style="font-size:13px;color:var(--mut)">' + (e.days === 0 ? 'today' : e.days === 1 ? 'tomorrow' : 'in ' + e.days + ' days') + '</div></div></div>';
    }).join('') || '<div class="note">Nothing has been announced for your holdings in the next ' + EVENT_DAYS + ' days.</div>';
    $('p-ev-more').style.display = ev.length > 6 ? '' : 'none'; $('p-ev-more').textContent = eventsAll ? 'Show fewer' : 'Show all ' + ev.length;
    var age = m && isISODate(m.updated) ? daysBetween(m.updated, today) : null;
    $('p-ev-note').innerHTML = (age != null && age > 10 ? '<strong>This list is ' + age + ' days old, so newer dates are missing.</strong> ' : '')
      + 'Results, dividends, splits and bonus issues are what companies have told NSE' + (m ? ' as of ' + fmtDay(m.updated) : '') + ', updated the night after each trading day; many are announced only a week or two ahead. For a dividend, you must own the share before the date shown (the ex-date). Amounts are before tax. Bond interest dates are counted back from the maturity date.'
      + (gold ? ' Gold bonds pay interest twice a year too, but NSE\'s list has no dates for them.' : '') + ' Mutual funds are not included.';
  });
}

// ---------- FORECAST (statistical projection, not a prediction) ----------
// Method: fit drift (mean) and volatility (stdev) from daily log returns over the
// trailing year, then project a geometric-Brownian-motion median path plus a 68%
// (+-1 sigma) and 90% (+-1.645 sigma) confidence cone out to the chosen horizon.
// This is a standard quantitative baseline (the same lognormal model underlies
// Black-Scholes) - it is NOT a market prediction and says so on the tab.

// normCDF lives in lib.js.

function genForwardBizDates(lastDateStr, n) {
  var d = new Date(lastDateStr + 'T00:00:00Z'), out = [];
  while (out.length < n) {
    d = new Date(d.getTime() + 86400000);
    var day = d.getUTCDay();
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function runForecast(closes, dates, horizonDays) {
  var logR = [];
  for (var i = 1; i < closes.length; i++) { if (closes[i] > 0 && closes[i - 1] > 0) logR.push(Math.log(closes[i] / closes[i - 1])); }
  var n = logR.length;
  var mu = logR.reduce(function (a, b) { return a + b; }, 0) / n;
  var variance = logR.reduce(function (a, b) { return a + Math.pow(b - mu, 2); }, 0) / (n - 1);
  var sigma = Math.sqrt(variance);
  var S0 = closes[closes.length - 1];
  var fwdDates = genForwardBizDates(dates[dates.length - 1], horizonDays);
  var median = [], upper68 = [], lower68 = [], upper90 = [], lower90 = [];
  for (var t = 1; t <= horizonDays; t++) {
    var driftTerm = (mu - 0.5 * sigma * sigma) * t;
    var spread = sigma * Math.sqrt(t);
    median.push(Math.round(S0 * Math.exp(driftTerm) * 100) / 100);
    upper68.push(Math.round(S0 * Math.exp(driftTerm + spread) * 100) / 100);
    lower68.push(Math.round(S0 * Math.exp(driftTerm - spread) * 100) / 100);
    upper90.push(Math.round(S0 * Math.exp(driftTerm + 1.645 * spread) * 100) / 100);
    lower90.push(Math.round(S0 * Math.exp(driftTerm - 1.645 * spread) * 100) / 100);
  }
  var T = horizonDays;
  var probUp = 1 - normCDF((0 - (mu - 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T)));
  return {
    fwdDates: fwdDates, median: median, upper68: upper68, lower68: lower68, upper90: upper90, lower90: lower90,
    S0: S0, annVol: sigma * Math.sqrt(252) * 100, annDrift: mu * 252 * 100, probUp: probUp * 100,
    expPrice: median[median.length - 1], loRange: lower68[lower68.length - 1], hiRange: upper68[upper68.length - 1]
  };
}

var fcSeq = 0;
function doForecast() {
  var seq = ++fcSeq;
  var sym = typedSymbol('fc-sym') || 'RELIANCE.NS';
  setSymbol(sym);
  var horizon = parseInt($('fc-horizon').value, 10) || 30;
  $('fc-load').style.display = 'block'; $('fc-main').style.display = 'none'; $('fc-err').style.display = 'none';
  fetchHistory(sym, '1y', function (hist, err) {
    if (seq !== fcSeq) return; // another one was asked for meanwhile
    $('fc-load').style.display = 'none';
    if (err || !hist) { $('fc-err').style.display = 'block'; $('fc-err').textContent = noHistory(sym); return; }
    if (hist.prices.length < 30) { $('fc-err').style.display = 'block'; $('fc-err').textContent = 'Not enough history to project ' + sym + ' (need 30+ trading days).'; return; }
    $('fc-main').style.display = 'block';
    var fc = runForecast(hist.prices, hist.dates, horizon);
    fc.sym = sym; fc.horizon = horizon;
    lastForecast = fc;
    var up = fc.expPrice >= fc.S0;
    $('fc-src').innerHTML = srcBadge(hist);
    $('fc-cur').textContent = fINp(fc.S0);
    var ee = $('fc-exp'); ee.textContent = fINp(fc.expPrice); ee.className = 'kv ' + (up ? 'up' : 'dn');
    $('fc-rng').textContent = fINp(fc.loRange) + ' - ' + fINp(fc.hiRange);
    $('fc-vol').textContent = f1(fc.annVol) + '%';
    $('fc-drift').textContent = (fc.annDrift >= 0 ? '+' : '') + f1(fc.annDrift) + '%';
    var pu = $('fc-prob'); pu.textContent = f1(fc.probUp) + '%'; pu.className = 'kv ' + (fc.probUp >= 50 ? 'up' : 'dn');

    var histLabels = hist.dates, allLabels = histLabels.concat(fc.fwdDates);
    var nHist = histLabels.length;
    function pad(arr, atEndVal) { var out = new Array(nHist - 1).fill(null); out.push(atEndVal); return out.concat(arr); }
    dC('fc-c');
    CH['fc-c'] = new Chart($('fc-c').getContext('2d'), {
      type: 'line',
      data: {
        labels: allLabels,
        datasets: [
          { label: 'Price (history)', data: hist.prices.concat(new Array(horizon).fill(null)), borderColor: C.acc, borderWidth: 1.5, pointRadius: 0, fill: false, order: 10 },
          { label: '90% upper', data: pad(fc.upper90, fc.S0), borderColor: fade(C.blue, 0.35), borderWidth: 1, pointRadius: 0, borderDash: [2, 2], fill: false, order: 1 },
          { label: '68% upper', data: pad(fc.upper68, fc.S0), borderColor: fade(C.blue, 0.6), borderWidth: 1, pointRadius: 0, borderDash: [3, 2], fill: '+1', backgroundColor: fade(C.blue, 0.08), order: 2 },
          { label: 'Median projection', data: pad(fc.median, fc.S0), borderColor: C.blue, borderWidth: 2, pointRadius: 0, fill: false, order: 3 },
          { label: '68% lower', data: pad(fc.lower68, fc.S0), borderColor: fade(C.blue, 0.6), borderWidth: 1, pointRadius: 0, borderDash: [3, 2], fill: '-1', backgroundColor: fade(C.blue, 0.08), order: 4 },
          { label: '90% lower', data: pad(fc.lower90, fc.S0), borderColor: fade(C.blue, 0.35), borderWidth: 1, pointRadius: 0, borderDash: [2, 2], fill: '-1', backgroundColor: fade(C.blue, 0.05), order: 5 }
        ]
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 8, padding: 5, filter: function (item) { return item.text.indexOf('90%') === -1; } } } }, scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return '₹' + v.toLocaleString('en-IN'); } } } } }
    });
  });
}

// ---------- MACRO ----------

// data/market.json: results dates and FII/DII flows from NSE, rebuilt after each trading day by
// tools/update-market-data.ps1. Resolves to null if it can't be loaded.
var marketLoad = null, nseHol = null;
function loadMarket() {
  if (!marketLoad) {
    marketLoad = fetch('data/market.json').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .catch(function (e) { console.warn('Results and flows file failed to load:', e.message); marketLoad = null; return null; });
  }
  return marketLoad;
}

// data/stocks.json: P/E, market cap and dividend yield from NSE's daily reports, rebuilt every
// trading day by tools/update-stock-data.ps1. Resolves to null if it can't be loaded.
// Annual results (tools/update-results-data.ps1), and NSE's warnings and how much trades
// (tools/update-checks-data.ps1): loaded when a stock is analysed, null if they can't be.
var results = null, checks = null, fileLoads = {};
function loadFile(name, set) {
  if (!fileLoads[name]) {
    fileLoads[name] = fetchWithTimeout('data/' + name + '.json', 15000).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) { set(d); return d; }).catch(function (e) { console.warn('data/' + name + '.json failed to load:', e.message); fileLoads[name] = null; return null; });
  }
  return fileLoads[name];
}
function loadResults() { return loadFile('results', function (d) { results = d; }); }
function loadChecks() { return loadFile('checks', function (d) { checks = d; }); }
var stocksLoad = null, nseStocks = null;
function loadStocks() {
  if (!stocksLoad) {
    stocksLoad = fetchWithTimeout('data/stocks.json', 15000).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) { nseStocks = d; return d; })
      .catch(function (e) { console.warn('NSE figures failed to load:', e.message); stocksLoad = null; return null; });
  }
  return stocksLoad;
}

function initMacro() {
  var g = $('mac-grid');
  var html = '';
  for (var i = 0; i < MACRO_DATA.length; i++) {
    var m = MACRO_DATA[i];
    html += '<div class="macro-c"><div class="macro-l">' + m.l + '</div><div class="macro-v" id="mac-v-' + i + '">' + m.v + '</div><div class="macro-s ' + m.c + '" id="mac-s-' + i + '">' + m.s + '</div></div>';
  }
  g.innerHTML = html;
  // Entries with a Yahoo ticker (INR/USD, India VIX) get live-fetched and overwritten
  // in place; everything else is a periodic official release with no ticker to poll,
  // shown with the period it covers.
  MACRO_DATA.forEach(function (m, i) {
    if (!m.ySym) return;
    fetchPriceOnly(m.ySym, function (q) {
      var vEl = $('mac-v-' + i), sEl = $('mac-s-' + i);
      if (!vEl) return;
      if (!q) { sEl.textContent = 'Live price unavailable'; return; }
      vEl.textContent = f2(q.price);
      sEl.innerHTML = (q.chgPct >= 0 ? '+' : '') + f2(q.chgPct) + '% today ' + srcBadge(q.src);
      sEl.className = 'macro-s ' + (q.chgPct >= 0 ? 'up' : 'dn');
    });
  });
  var old = daysBetween(MACRO_CHECKED, istDateStamp()) > 45;
  $('mac-note').innerHTML = (old ? '<strong>These figures were last updated on ' + fmtDay(MACRO_CHECKED) + ', so newer releases are probably out.</strong> ' : '')
    + 'CPI, WPI, GDP, unemployment and reserves are the official MoSPI, DPIIT and RBI figures, entered by hand and last checked ' + fmtDay(MACRO_CHECKED)
    + '. Only the rupee and India VIX are live. The chart shows CPI year on year (base 2024=100) and the repo rate at each month end.';
  $('mac-flows').innerHTML = '<div class="note">Loading...</div>';
  loadMarket().then(function (d) {
    var f = readFlows(d && d.flows);
    if (!f) { $('mac-flows').innerHTML = '<div class="note">FII and DII figures could not be loaded.</div>'; return; }
    function cr(n) { return '<span class="' + (n >= 0 ? 'up' : 'dn') + '">' + (n >= 0 ? '+' : '-') + '₹' + Math.round(Math.abs(n)).toLocaleString('en-IN') + ' Cr</span>'; }
    function plain(n) { return '₹' + Math.round(n).toLocaleString('en-IN') + ' Cr'; }
    $('mac-flows').innerHTML = ir('FII/FPI net', cr(f.fii.net)) + ir('FII/FPI bought', plain(f.fii.buy)) + ir('FII/FPI sold', plain(f.fii.sell))
      + ir('DII net', cr(f.dii.net)) + ir('DII bought', plain(f.dii.buy)) + ir('DII sold', plain(f.dii.sell)) + ir('Both together', cr(f.net))
      + '<div class="note" style="margin-top:6px">Cash market, ' + fmtDay(f.date, true) + ', from NSE. Updated the night after each trading day.</div>';
  });
  var gsecRow = MACRO_DATA.filter(function (m) { return m.l === '10Y G-Sec yield'; })[0];
  var gsec = gsecRow ? parseFloat(gsecRow.v) : NaN;
  var spreadBp = isFinite(gsec) ? Math.round((gsec - RBI_POLICY.repo) * 100) : null;
  $('mac-sp').innerHTML = ir('Repo rate', RBI_POLICY.repo.toFixed(2) + '%') + ir('10Y yield over repo', spreadBp == null ? '--' : (spreadBp >= 0 ? '+' : '') + spreadBp + 'bp') +
    ir('SDF rate', RBI_POLICY.sdf.toFixed(2) + '%') + ir('MSF rate', RBI_POLICY.msf.toFixed(2) + '%') +
    ir('RBI stance', RBI_POLICY.stance) + ir('Next MPC meeting', RBI_POLICY.next) +
    '<div class="note" style="margin-top:6px">Repo, SDF, MSF and stance as of ' + RBI_POLICY.asOf + '.</div>';
  dC('mac-c');
  var labels = MACRO_HISTORY.months, cpi = MACRO_HISTORY.cpi, repo = MACRO_HISTORY.repo;
  CH['mac-c'] = new Chart($('mac-c').getContext('2d'), { type: 'line', data: { labels: labels, datasets: [{ label: 'CPI YoY %', data: cpi, borderColor: C.dn, borderWidth: 1.5, pointRadius: 2, fill: false }, { label: 'RBI repo %', data: repo, borderColor: C.acc, borderWidth: 1.5, pointRadius: 2, fill: false, borderDash: [5, 3] }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 8 } } }, scales: { x: { grid: { display: false }, ticks: { color: C.mut, font: { size: 11 } } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return v + '%'; } } } } } });
}

// ---------- EARNINGS ----------

function renderEarnings() {
  var list = $('earn-list');
  loadMarket().then(function (d) {
    if (!d) { list.innerHTML = '<div class="note">The results calendar could not be loaded. Try Refresh, or see <a href="https://www.nseindia.com/companies-listing/corporate-filings-event-calendar" target="_blank" rel="noopener">NSE\'s event calendar</a>.</div>'; return; }
    var today = istDateStamp(), nifty = $('earn-filter').value === 'nifty', q = $('earn-q').value;
    var items = upcomingResults(d.results, today, { nifty: nifty, q: q });
    var html = items.map(function (e) {
      var inDays = e.days === 0 ? 'today' : e.days === 1 ? 'tomorrow' : 'in ' + e.days + ' days';
      return '<div class="earn-item"><div><span style="font-weight:700;font-size:13px">' + escapeHTML(e.sym) + '</span> <span style="color:var(--mut);font-size:13px">' + escapeHTML(e.name) + '</span>'
        + '<div style="font-size:13px;color:var(--mut)">' + (e.quarter ? 'Quarter ended ' + fmtDay(e.quarter) : 'Quarter not stated') + '</div></div>'
        + '<div style="text-align:right;white-space:nowrap"><div style="font-size:12px;font-weight:700">' + fmtDay(e.date, true) + '</div><div style="font-size:13px;color:var(--mut)">' + inDays + '</div></div></div>';
    }).join('');
    if (!html) html = '<div class="note">No announced results dates match' + (nifty ? ' in the NIFTY 50. Try All companies.' : '.') + '</div>';
    var age = isISODate(d.updated) ? daysBetween(d.updated, today) : null;
    list.innerHTML = html + '<div class="note">' + (age != null && age > 10 ? '<strong>This list is ' + age + ' days old, so newer dates are missing.</strong> ' : '')
      + 'Dates companies have given NSE for the board meeting that approves their results, as of ' + (fmtDay(d.updated) || 'an unknown date')
      + '. Updated the night after each trading day. Companies announce these a few weeks ahead, so one that isn\'t listed may not have set a date yet, and dates can change. Analyst estimates aren\'t shown because there is no free, reliable source for them.</div>';
  });
}

// ---------- HEATMAP ----------

// Tiles show live day changes from Yahoo's spark endpoint, which returns up to 20
// symbols in one request (one request per view instead of one per tile keeps the CORS
// proxy from rate-limiting us). A tile whose live price can't be loaded falls back to
// NSE's last close, with its date, or stays empty if NSE has none (foreign indices). The example
// values in HEATMAP_DATA are for the Live switch being off, labelled "sample".
var HM_SPARK = 'https://query1.finance.yahoo.com/v8/finance/spark?symbols=';
var HM_FRESH_MS = 15 * 60000;
var hmLive = {}, hmLoading = 0;

function heatmapTiles(view) { return view === 'nifty50' ? largestNifty50(nseStocks, 25) : HEATMAP_DATA[view] || []; }
// Market mood: one line on today's market, above the heatmap.
var moodSeq = 0;
function loadMood() {
  var seq = ++moodSeq, got = {};
  function done() {
    if (seq !== moodSeq || !('n' in got) || !('v' in got)) return;
    var m = marketMood(got.n && got.n.prices, got.v && got.v.prices), line = [], more = [];
    if (m.nifty) {
      line.push('the Nifty 50 is <b>' + (m.nifty.above ? 'above' : 'below') + '</b> its 200-day average');
      more.push('The Nifty 50 is at ' + Math.round(m.nifty.now).toLocaleString('en-IN') + ', ' + f1(Math.abs(m.nifty.gap) * 100) + '% ' + (m.nifty.above ? 'above' : 'below') + ' the average of its last 200 closes (' + Math.round(m.nifty.avg).toLocaleString('en-IN') + ').');
    }
    if (m.vix) {
      line.push('India VIX is <b>' + (m.vix.level === 'normal' ? 'around its usual level' : m.vix.level) + '</b>');
      more.push('India VIX, the size of move traders expect over the next month in either direction, is at ' + f1(m.vix.now) + ': higher than on ' + Math.round(m.vix.below * 100) + '% of days in the past year.');
    }
    if (!line.length) { $('mood-l').textContent = 'Today\'s Nifty 50 and India VIX prices did not load.'; $('mood-n').textContent = ''; return; }
    var s = line.join(', and '), h = m.nifty ? got.n : got.v, sim = h.src === 'seeded';
    $('mood-l').innerHTML = s.charAt(0).toUpperCase() + s.slice(1) + '.';
    $('mood-n').textContent = histNote(h) + more.join(' ') + (!m.vix ? (sim ? ' There is no simulated India VIX.' : ' India VIX did not load.') : !m.nifty ? ' The Nifty 50 did not load.' : '')
      + (sim ? '' : ' Prices up to ' + fmtDay(h.dates[h.dates.length - 1]) + '. This describes the market now. It doesn\'t predict what comes next.');
  }
  fetchHistory('^NSEI', '1y', function (h) { got.n = h; done(); });
  fetchHistory('^INDIAVIX', '1y', function (h) { got.v = h; done(); });
}
function buildHeatmap() {
  loadMood();
  var view = $('hm-view').value;
  if (view === 'nifty50' && !nseStocks) {
    $('hm-grid').innerHTML = ''; $('hm-src').textContent = 'Loading the NIFTY 50 list...';
    loadStocks().then(function (st) {
      if ($('hm-view').value !== view) return;
      if (st) buildHeatmap(); else $('hm-src').textContent = 'The NIFTY 50 list could not be loaded. Press Update to try again.';
    });
    return;
  }
  renderHeatmap();
  if (LIVE_MODE) { loadStocks().then(function () { if ($('hm-view').value === view) renderHeatmap(); }); loadHeatmapLive(view); }
}

function loadHeatmapLive(view) {
  var syms = heatmapTiles(view).map(function (d) { return heatmapYahooSymbol(d.s); });
  var plan = sparkBatches(syms, 20), chain = Promise.resolve();
  hmLoading++; renderHeatmap();
  plan.batches.forEach(function (b) {
    chain = chain.then(function () {
      return fetchPrices(HM_SPARK + b.map(encodeURIComponent).join(',') + '&range=5d&interval=1d', 60000)
        .then(function (d) {
          b.forEach(function (s) { var p = sparkEntry(nseStocks, s, d && d[s]).day; if (p != null) hmLive[s] = { pct: p, t: Date.now() }; });
        })
        .catch(function (e) { console.warn('Heatmap live fetch failed:', e.message); });
    });
  });
  plan.single.forEach(function (s) {
    chain = chain.then(function () {
      return new Promise(function (resolve) {
        fetchPriceOnly(s, function (q) {
          if (q && q.src === 'live' && isFinite(q.chgPct)) hmLive[s] = { pct: q.chgPct, t: Date.now() };
          resolve();
        });
      });
    });
  });
  chain.then(function () { hmLoading--; renderHeatmap(); });
}

function renderHeatmap() {
  var view = $('hm-view').value;
  var data = heatmapTiles(view), nse = (LIVE_MODE || view === 'nifty50') && nseStocks ? fmtDay(nseStocks.date) : '', nNse = 0;
  var grid = $('hm-grid');
  var cols = (view === 'global' || view === 'indices') ? 3 : 5;
  grid.style.gridTemplateColumns = 'repeat(' + cols + ',1fr)';
  var now = Date.now(), nLive = 0, newest = 0, html = '';
  for (var i = 0; i < data.length; i++) {
    var d = data[i], ys = heatmapYahooSymbol(d.s), lv = hmLive[ys];
    var isLive = LIVE_MODE && lv && now - lv.t < HM_FRESH_MS;
    var pending = !isLive && LIVE_MODE && hmLoading > 0;
    var cl = isLive || !LIVE_MODE ? null : closeQuote(nseStocks, ys);
    var chg = isLive ? lv.pct : LIVE_MODE ? (cl ? cl.chgPct : null) : d.chg, none = chg == null;
    if (cl && !none) nNse++;
    var tag = !LIVE_MODE && view !== 'nifty50' ? 'sample' : none ? 'not loaded' : (ys === '^BSESN' ? 'BSE ' : 'NSE ') + fmtDay(cl ? cl.asOf : nseStocks.date).replace(/ \d{4}$/, '');
    if (isLive) { nLive++; newest = Math.max(newest, lv.t); }
    var up = !pending && chg > 0.2, dn = !pending && chg < -0.2, intensity = Math.min(Math.abs(chg) / 4, 1);
    // The stronger the move, the more colour; capped so the text stays readable in both themes.
    var mix = Math.round(16 + intensity * 50), tc = 'var(--ink)';
    var bg = up || dn ? 'color-mix(in srgb, var(' + (up ? '--up' : '--dn') + ') ' + mix + '%, var(--sur))' : 'var(--sur2)';
    var chgText = pending ? '...' : none ? '--' : (chg > 0 ? '+' : '') + f2(chg) + '%';
    html += '<div class="hm-cell" style="background:' + bg + '" data-sym="' + escapeHTML(ys) + '">' +
      '<div class="hm-sym" style="color:' + tc + '">' + escapeHTML(d.s) + '</div>' +
      (d.n ? '<div style="font-size:12px;color:' + tc + ';opacity:0.85">' + escapeHTML(d.n) + '</div>' : '') +
      '<div class="hm-chg" style="color:' + tc + '">' + chgText + '</div>' +
      (!isLive && !pending ? '<div class="hm-tag">' + tag + '</div>' : '') + '</div>';
  }
  grid.innerHTML = html;
  var cells = grid.querySelectorAll('.hm-cell');
  for (var j = 0; j < cells.length; j++) {
    cells[j].addEventListener('click', function () { openSymbol(this.getAttribute('data-sym'), 'a'); });
  }
  var src = $('hm-src'), when = newest ? ' Updated ' + fmtISTTime(new Date(newest)) + '.' : '';
  if (!LIVE_MODE) src.textContent = nse ? 'Day change at the NSE close on ' + nse + ': live mode is off.' : 'Sample data: live mode is off.';
  else if (hmLoading && !nLive) src.textContent = 'Loading live prices...';
  else if (nLive === data.length) src.textContent = 'Live day change from Yahoo Finance (latest trading session).' + when;
  else if (nLive) src.textContent = nLive + ' of ' + data.length + ' tiles are live.' + when + (nNse ? ' Tiles marked "NSE" show that day\'s closing change' : ' The others are empty') + ' because their live price could not be loaded.';
  else src.textContent = (nNse ? 'Day change at the last close, ' + nse + ', where there is one: live' : 'Live') + ' prices could not be loaded right now. Press Update to try again.';
}

// ---------- NEWS ----------
// Links to searches and official filings, not stored headlines: those went out of date while
// still looking current, and the free headline feeds don't allow use on a public site.
var NEWS_TOPICS = [
  { l: 'RBI policy', q: 'RBI monetary policy repo rate', o: ['RBI press releases', 'https://www.rbi.org.in/Scripts/BS_PressReleaseDisplay.aspx'] },
  { l: 'Inflation', q: 'India CPI inflation', o: ['MoSPI', 'https://www.mospi.gov.in/'] },
  { l: 'Nifty and Sensex', q: 'Nifty Sensex market today' },
  { l: 'FII and DII flows', q: 'FII DII flows', o: ['NSE data', 'https://www.nseindia.com/reports/fii-dii'] },
  { l: 'Rupee', q: 'rupee dollar' },
  { l: 'Crude oil', q: 'Brent crude oil price' }
];
var NEWS_DEFAULT = ['RELIANCE.NS', 'HDFCBANK.NS', 'ICICIBANK.NS', 'TCS.NS', 'INFY.NS', 'SBIN.NS', 'BHARTIARTL.NS', 'ITC.NS'];
function newsRow(title, sub, links) {
  return '<div class="news-item"><div class="news-title"><strong>' + escapeHTML(title) + '</strong>' + (sub ? ' <span class="news-src">' + escapeHTML(sub) + '</span>' : '') + '</div><div class="news-links">'
    + links.map(function (l) { return '<a href="' + escapeHTML(l.url) + '" target="_blank" rel="noopener">' + escapeHTML(l.t) + '</a>'; }).join('') + '</div></div>';
}
function directoryName(sym) {
  for (var i = 0; i < SYMBOL_DIRECTORY.length; i++) if (SYMBOL_DIRECTORY[i].sym === sym) return SYMBOL_DIRECTORY[i].name;
  var r = nseStocks && /\.NS$/.test(sym) ? nseStocks.stocks[sym.slice(0, -3)] : null;
  return r && r[5] || null;
}
function loadNews() {
  var typed = $('news-sym').value.trim(), html = '';
  function stock(s) { var n = directoryName(s); return newsRow(n || shortSym(s), n ? shortSym(s) : '', stockNewsLinks(s, n)); }
  if (typed) {
    var up = typed.toUpperCase(), hits = searchStocks(stockList(), typed, 6);
    if (hits[0] && hits[0].kind === 0) hits = hits.slice(0, 1);
    html = '<div class="ict">Results for ' + escapeHTML(typed) + '</div>'
      + (hits.length ? hits.map(function (d) { return stock(d.sym); }).join('')
        : newsRow(typed, '', /\s/.test(typed) || !normSymbol(typed) ? [{ t: 'News', url: newsSearchURL(typed) }] : stockNewsLinks(up, null)));
  } else {
    var mine = [];
    port.filter(function (p) { return p.typ === 'stock'; }).map(function (p) { return p.sym; }).concat(watch, watchLists.lists.reduce(function (a, l) { return a.concat(l.syms); }, [])).forEach(function (s) { if (mine.indexOf(s) < 0) mine.push(s); });
    html = '<div class="ict">' + (mine.length ? 'Your holdings and watchlist' : 'Large companies') + '</div>' + (mine.length ? mine.slice(0, 15) : NEWS_DEFAULT).map(stock).join('')
      + '<div class="ict" style="margin-top:14px">Market and economy</div>' + NEWS_TOPICS.map(function (t) {
        return newsRow(t.l, '', [{ t: 'News', url: newsSearchURL(t.q) }].concat(t.o ? [{ t: t.o[0], url: t.o[1] }] : []));
      }).join('');
  }
  $('news-list').innerHTML = html + '<div class="note">Each link opens the latest coverage in a new tab: Google News for the past seven days, the company\'s own filings on NSE, and its results and reports on Screener. Headlines aren\'t copied here, so nothing on this page can go out of date.</div>';
}

// ---------- ALERTS ----------

// Bare symbols default to NSE (TCS -> TCS.NS); indices, FX and suffixed symbols are kept.
function alertSymbol(sym) { return (sym.indexOf('.') > -1 || sym.indexOf('^') > -1 || sym.indexOf('=') > -1) ? sym : sym + '.NS'; }
function isIndianListing(sym) { return /\.(NS|BO)$/.test(sym) || /^\^(NSE|BSE|CNX|INDIAVIX)/.test(sym); }

var ALERT_HINT = {
  price: { ph: 'Price', def: '', bad: 'Enter a price above zero.' },
  rsi: { ph: 'RSI level', def: 30, bad: 'Enter an RSI level between 0 and 100, e.g. 30 or 70.' },
  ma: { ph: 'Days', def: 200, bad: 'Enter a moving-average length of 5 to 200 days, e.g. 50 or 200.' },
  vol: { ph: 'Times', def: 2, bad: 'Enter a multiple above 1 and up to 20, e.g. 2 for twice the average.' }
};
function onAlertCondChange() {
  var cond = $('al-cond').value, h = ALERT_HINT[ALERT_CONDS[cond]];
  $('al-val').placeholder = h.ph;
  $('al-val').value = cond === 'rsi_above' ? 70 : h.def;
}
function alertCondText(a) {
  var v = a.val.toLocaleString('en-IN');
  switch (a.cond) {
    case 'above': return 'price above ₹' + v;
    case 'below': return 'price below ₹' + v;
    case 'rsi_below': return 'RSI (14) below ' + v;
    case 'rsi_above': return 'RSI (14) above ' + v;
    case 'ma_up': return 'crosses above its ' + v + '-day average';
    case 'ma_down': return 'crosses below its ' + v + '-day average';
    case 'vol_spike': return 'volume ' + v + 'x its 20-day average';
  }
  return a.cond;
}
// The indicator value an alert reads, formatted for display.
function alertReadingText(a, x) {
  if (x == null) return '';
  var k = ALERT_CONDS[a.cond];
  if (k === 'rsi') return 'RSI ' + f1(x);
  if (k === 'ma') return 'average ₹' + x.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  if (k === 'vol') return f1(x) + 'x average volume';
  return '₹' + x.toLocaleString('en-IN');
}

function addAlert() {
  var sym = readSymbol($('al-sym').value);
  var cond = $('al-cond').value;
  var val = parseFloat($('al-val').value);
  if (!sym) { alert('Enter a valid symbol, e.g. TCS.NS or ^NSEI'); return; }
  if (!alertValueOk(cond, val)) { alert(ALERT_HINT[ALERT_CONDS[cond]].bad); return; }
  alerts.push({ id: Date.now(), sym: alertSymbol(sym), cond: cond, val: val, triggered: false, hitPrice: null, hitAt: null, armed: false, hitValue: null, last: null });
  saveAlerts(); renderAlerts();
  $('al-sym').value = ''; onAlertCondChange();
  // Ask for notification permission on this click (browsers only allow it from a user action).
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') { try { Notification.requestPermission(); } catch (e) {} }
  lastAlertCheck = 0; checkAlerts();
}
function removeAlert(id) { alerts = alerts.filter(function (a) { return a.id !== id; }); saveAlerts(); renderAlerts(); }
function renderAlerts() {
  var el = $('al-list');
  if (!alerts.length) { el.innerHTML = '<div style="font-size:14px;color:var(--mut);padding:8px 0">No alerts set. Add one above.</div>'; return; }
  var html = '';
  for (var i = 0; i < alerts.length; i++) {
    var a = alerts[i];
    var cls = a.triggered ? 'alert-triggered' : 'alert-active';
    var isPrice = ALERT_CONDS[a.cond] === 'price', hitTxt = isPrice ? (a.hitPrice ? '₹' + a.hitPrice.toLocaleString('en-IN') : '') : alertReadingText(a, a.hitValue);
    var status = a.triggered
      ? '<span class="dn">Triggered' + (hitTxt ? ' at ' + escapeHTML(hitTxt) : '') + (a.hitAt ? ', ' + escapeHTML(fmtISTTime(new Date(a.hitAt))) : '') + '</span>'
      : isCrossAlert(a.cond) && !a.armed
        ? '<span style="color:var(--gold)" title="A crossing needs the price on the other side of the average first">Waiting for the price to be ' + (a.cond === 'ma_up' ? 'below' : 'above') + ' the average first</span>'
        : '<span class="up">Active' + (!isPrice && a.last != null ? ' (now ' + escapeHTML(alertReadingText(a, a.last)) + ')' : '') + '</span>';
    html += '<div class="alert-item ' + cls + '"><div><span style="font-weight:700">' + escapeHTML(a.sym) + '</span> <span style="color:var(--mut)">' + escapeHTML(alertCondText(a)) + '</span></div><div style="display:flex;align-items:center;gap:8px">' + status + '<button class="btn al-remove" style="padding:2px 6px;font-size:13px" data-id="' + escapeHTML(a.id) + '" aria-label="Remove alert"><i class="ti ti-trash" aria-hidden="true"></i></button></div></div>';
  }
  el.innerHTML = html;
  var btns = document.querySelectorAll('.al-remove');
  for (var j = 0; j < btns.length; j++) { btns[j].addEventListener('click', function () { removeAlert(parseFloat(this.getAttribute('data-id'))); }); }
}
function notifyAlert(a) {
  var msg = a.sym + ': ' + alertCondText(a) + ' (' + (ALERT_CONDS[a.cond] === 'price' ? 'now ₹' + a.hitPrice.toLocaleString('en-IN') : alertReadingText(a, a.hitValue) + ', price ₹' + (a.hitPrice || 0).toLocaleString('en-IN')) + ')';
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    showNotice('FINTERM alert', { body: msg, tag: 'finterm-' + a.id, icon: 'icons/icon-192.png' });
  }
  flashTitle(msg);
}
// Android and iPhones only show a notification sent through the service worker.
function showNotice(title, opt) {
  function plain() { try { new Notification(title, opt); } catch (e) {} }
  if (!navigator.serviceWorker || !navigator.serviceWorker.controller) { plain(); return; }
  navigator.serviceWorker.ready.then(function (reg) { return reg.showNotification(title, opt); }).catch(plain);
}
var titleBase = document.title, titleTimer = null;
function flashTitle(msg) {
  if (titleTimer) clearInterval(titleTimer);
  var on = false, n = 0;
  titleTimer = setInterval(function () {
    document.title = (on = !on) ? '(!) ' + msg : titleBase;
    if (++n >= 20 && !document.hidden) { clearInterval(titleTimer); titleTimer = null; document.title = titleBase; }
  }, 1000);
}
// Checked every 30s while NSE is open. When it's closed, Indian listings barely move,
// so checks drop to every 10 minutes. Alerts only trigger on LIVE quotes - never on
// the simulated fallback.
var lastAlertCheck = 0, alertCheckBusy = false;
function checkAlerts() {
  var pending = alerts.filter(function (a) { return !a.triggered; });
  if (!pending.length || alertCheckBusy) return;
  var open = nseSession(new Date(), nseHol).open;
  if (!open && Date.now() - lastAlertCheck < 10 * 60000) return;
  lastAlertCheck = Date.now(); alertCheckBusy = true;
  var i = 0, changed = false;
  function fire(a, price, value) { a.triggered = true; a.hitPrice = price; a.hitValue = value; a.hitAt = Date.now(); changed = true; notifyAlert(a); }
  // One at a time, so a long alert list doesn't flood the CORS proxy.
  function next() {
    if (i >= pending.length) { alertCheckBusy = false; if (changed) { saveAlerts(); renderAlerts(); } return; }
    var a = pending[i++];
    if (ALERT_CONDS[a.cond] === 'price') {
      fetchPriceOnly(a.sym, function (q) {
        if (q && q.src === 'live' && q.price > 0 && ((a.cond === 'above' && q.price > a.val) || (a.cond === 'below' && q.price < a.val))) fire(a, q.price, null);
        next();
      });
      return;
    }
    fetchHistory(a.sym, '1y', function (h) {
      var rd = h && h.src === 'live' ? indicatorReading(a.cond, a.val, h) : null;
      if (rd) {
        var st = stepAlert(a, rd.state);
        if (st.armed !== a.armed || a.last !== rd.value) changed = true;
        a.armed = st.armed; a.last = rd.value;
        if (st.fire) fire(a, h.prices[h.prices.length - 1], rd.value);
      }
      next();
    });
  }
  next();
}

// ---------- BACKTEST ----------

function doBacktest() {
  var sym = typedSymbol('bt-sym') || 'RELIANCE.NS';
  setSymbol(sym);
  var strat = $('bt-strat').value;
  var period = $('bt-period').value;
  var capital = parseFloat($('bt-capital').value) || 100000;
  $('bt-load').style.display = 'block';
  $('bt-main').style.display = 'none';
  $('bt-err').style.display = 'none';
  fetchHistory(sym, period, function (hist, err) {
    $('bt-load').style.display = 'none';
    if (err || !hist) { $('bt-err').style.display = 'block'; $('bt-err').textContent = noHistory(sym); return; }
    $('bt-main').style.display = 'block';
    // Dividend-adjusted closes when Yahoo provides them (live data); opens are scaled by
    // the same factor. Seeded data has neither, so it falls back to plain closes.
    var closes = hist.adjPrices || hist.prices, dates = hist.dates;
    var opens = hist.opens ? adjustOpens(hist.opens, hist.prices, closes) : null;
    var costBps = parseFloat($('bt-cost').value);
    if (!(costBps >= 0 && costBps <= 500)) costBps = 15;
    var opts = { costBps: costBps, rfAnnual: RBI_REPO, opens: opens };
    if (closes.length < 60) { $('bt-main').style.display = 'none'; $('bt-err').style.display = 'block'; $('bt-err').textContent = 'Not enough history for ' + sym + ' (need 60+ trading days).'; return; }
    var res = runBacktest(closes, strat, capital, opts);
    var bh = runBacktest(closes, 'buy_hold', capital, opts); // benchmark pays the same costs
    var equity = res.equity, ret = res.ret, maxDD = res.maxDD, sharpe = Math.round(res.sharpe * 100) / 100;
    var bhRet = bh.ret, finalVal = res.finalVal;
    var winRate = res.winRate == null ? null : Math.round(res.winRate);
    btResult = { sym: sym, strat: strat, capital: capital, finalVal: finalVal, ret: ret, maxDD: maxDD, trades: res.closedTrades, openPosition: res.openPosition, winRate: winRate, sharpe: sharpe, bhRet: bhRet, costBps: costBps, costsPaid: res.costsPaid, exposure: res.exposure,
      fills: res.fills, dates: dates, adjusted: !!hist.adjusted, src: hist.src, fillAt: opens ? 'open' : 'close' };
    $('bt-fv').textContent = fIN(finalVal);
    var re = $('bt-ret'); re.textContent = (ret >= 0 ? '+' : '') + f1(ret) + '%'; re.className = 'kv ' + (ret >= 0 ? 'up' : 'dn');
    $('bt-dd').textContent = '-' + f1(maxDD) + '%';
    $('bt-tr').textContent = res.closedTrades + (res.openPosition ? ' + 1 open' : '');
    $('bt-wr').textContent = winRate == null ? '--' : winRate + '%';
    $('bt-sh').textContent = f2(sharpe);
    var bhe = $('bt-bh'); var alpha = ret - bhRet; bhe.textContent = (alpha >= 0 ? '+' : '') + f1(alpha) + '% vs B&H'; bhe.className = 'kv ' + (alpha >= 0 ? 'up' : 'dn');
    $('bt-note').textContent = histNote(hist) + 'Signals act at the next session\'s ' + (opens ? 'open' : 'close') + '. Costs ' + costBps + ' bp per side (' + fIN(res.costsPaid) + ' paid). '
      + (hist.adjusted ? 'Prices adjusted for dividends. ' : 'Prices not dividend-adjusted (' + (hist.src === 'seeded' ? 'simulated data' : 'not provided') + '). ')
      + 'Sharpe is in excess of the ' + RBI_POLICY.repo.toFixed(2) + '% repo rate. Invested ' + f1(res.exposure) + '% of days. Buy and hold pays the same costs. Past results on one stock and one period say little about the future.';
    renderAnswers(closes, strat, capital, opts, res, bh, hist);
    dC('bt-c');
    addNiftyToBacktest(++btSeq, period, dates.slice(0, equity.length), capital);
    var bhEquity = bh.equity;
    renderDrawdown(dates.slice(0, equity.length), equity, bhEquity);
    CH['bt-c'] = new Chart($('bt-c').getContext('2d'), { type: 'line', data: { labels: dates.slice(0, equity.length), datasets: [{ label: 'Strategy', data: equity, borderColor: C.up, borderWidth: 1.5, pointRadius: 0, fill: false }, { label: 'Buy and hold', data: bhEquity, borderColor: C.mut, borderWidth: 1, pointRadius: 0, fill: false, borderDash: [5, 3] }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } } }, scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return fIN(v); } } } } } });
  });
}

// The three plain answers above the backtest's figures.
function renderAnswers(closes, strat, capital, opts, res, bh, hist) {
  var box = $('bt-ans'), ask = !!STRATEGY_GRID[strat];
  box.style.display = ask ? '' : 'none';
  if (!ask) return;
  var wf = walkForward(closes, strat, capital, { costBps: opts.costBps, rfAnnual: opts.rfAnnual, opens: opts.opens, train: 252, test: wfWindow(closes.length) });
  var list = backtestAnswers({ res: res, bh: bh, wf: wf, edge: breakEvenCost(closes, strat, capital, opts), costBps: opts.costBps });
  var CLS = { good: ' up', bad: ' dn', mid: ' wn', none: '' };
  $('bt-ans-l').innerHTML = list.map(function (x) { return '<div class="kc"><div class="kl">' + escapeHTML(x.q) + '</div><div class="kv' + CLS[x.level] + '">' + escapeHTML(x.a) + '</div><div class="ks">' + escapeHTML(x.d) + '</div></div>'; }).join('');
  $('bt-ans-n').textContent = (hist.src === 'seeded' ? 'SIMULATED prices. ' : '') + '"Not proven" means it came out ahead, but on fewer than ' + ENOUGH_TRADES + ' finished trades. A "Yes" is about the past, on one share.';
}
function wfWindow(days) { return days >= 1000 ? 126 : 63; } // length of each stretch of unseen days

// Drawdowns of the strategy and of buy and hold, with the dates of each one's deepest fall.
function renderDrawdown(dates, equity, bhEquity) {
  var a = drawdowns(equity), b = drawdowns(bhEquity);
  function line(label, d, col, dash) { return { label: label, data: d.series, borderColor: col, backgroundColor: col === C.dn ? fade(C.dn, 0.12) : 'transparent', borderWidth: dash ? 1 : 1.5, borderDash: dash || [], pointRadius: 0, fill: dash ? false : 'origin' }; }
  dC('bt-ddc');
  CH['bt-ddc'] = new Chart($('bt-ddc').getContext('2d'), { type: 'line', data: { labels: dates, datasets: [line('Strategy', a, C.dn), line('Buy and hold', b, C.mut, [5, 3])] }, options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } }, tooltip: { callbacks: { label: function (it) { return it.dataset.label + ': ' + f1(it.raw) + '%'; } } } }, scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 } } }, y: { max: 0, grid: { color: fade(C.mut, 0.1) }, ticks: { maxTicksLimit: 5, color: C.mut, font: { size: 11 }, callback: function (v) { return f1(v) + '%'; } } } } } });
  function say(who, d) {
    var w = d.worst;
    if (w.from == null) return who + ' never fell below an earlier high.';
    return who + ': deepest fall ' + f1(w.depth) + '%, from ' + fmtDay(dates[w.from]) + ' to ' + fmtDay(dates[w.to]) + ', ' + (w.back == null ? 'not made good by the end.' : 'made good on ' + fmtDay(dates[w.back]) + '.');
  }
  $('bt-dd-note').textContent = (btResult && btResult.src === 'seeded' ? 'SIMULATED prices. ' : '') + say('Strategy', a) + ' ' + say('Buy and hold', b);
}

// Benchmark price on each of `dates`: the last close on or before that day (null before
// the benchmark's first date).
function alignToDates(dates, hist) {
  var out = [], j = 0, last = null;
  for (var i = 0; i < dates.length; i++) {
    while (j < hist.dates.length && hist.dates[j] <= dates[i]) { if (hist.prices[j] > 0) last = hist.prices[j]; j++; }
    out.push(last);
  }
  return out;
}
// Return, worst fall and Sharpe (excess of the repo rate) of holding a price series.
function seriesStats(px) {
  var ex = [];
  for (var i = 1; i < px.length; i++) ex.push(px[i] / px[i - 1] - 1 - RBI_REPO / 252);
  var sd = stdev(ex);
  return { ret: (px[px.length - 1] / px[0] - 1) * 100, maxDD: maxDrawdown(px) * 100, sharpe: sd > 0 ? mean(ex) / sd * Math.sqrt(252) : 0 };
}

// Adds the Nifty 50 to the backtest chart and note once its prices arrive. seq drops
// the answer if another backtest has started since.
var btSeq = 0;
function addNiftyToBacktest(seq, period, dates, capital) {
  fetchHistory('^NSEI', period, function (h) {
    if (seq !== btSeq || !h || !CH['bt-c']) return;
    var px = alignToDates(dates, h), base = px[0];
    if (!(base > 0)) return;
    var sim = h.src === 'seeded';
    CH['bt-c'].data.datasets.push({ label: 'Nifty 50' + (sim ? ' (simulated)' : ''), data: px.map(function (p) { return p ? capital * p / base : null; }), borderColor: C.blue, borderWidth: 1, pointRadius: 0, fill: false });
    CH['bt-c'].update();
    var nret = (px[px.length - 1] / base - 1) * 100;
    if (btResult) btResult.niftyRet = nret;
    $('bt-note').textContent += ' Over the same dates the Nifty 50 ' + (nret >= 0 ? 'rose ' : 'fell ') + f1(Math.abs(nret)) + '%' + (sim ? ' (SIMULATED data)' : '') + ' (a price index, so without dividends, and no costs).';
  });
}

// ---------- WATCHLIST ----------
// One spark request per 20 symbols (a year of daily closes each), so a full watchlist
// loads in a request or two instead of one per symbol.

var WL_DEFAULT = ['RELIANCE.NS', 'TCS.NS', 'HDFCBANK.NS', 'INFY.NS', '^NSEI'];
var WL_FRESH_MS = 5 * 60000, wlData = {}, wlLoading = 0, wlUpdated = 0, wlTries = 0, wlTimer = null;
function wlAllFailed() { return watch.length > 0 && watch.every(function (s) { return wlData[s] && wlData[s].failed; }); }
// Nothing loaded: live data is probably paused for a minute (see netBreaker), so try again after that, a few times.
function wlRetry() {
  clearTimeout(wlTimer); wlTimer = null;
  if (!wlAllFailed()) { wlTries = 0; return; }
  if (wlTries >= 5) return;
  wlTimer = setTimeout(function () { wlTimer = null; wlTries++; if (LIVE_MODE && !wlLoading && wlAllFailed() && (panelShown() || $('scr-wl').classList.contains('on'))) loadWatchData(); }, 65000);
}
function loadWatch() {
  var raw = null, old = null;
  try { raw = localStorage.getItem(STORE_KEYS.lists); old = localStorage.getItem(STORE_KEYS.watch); wlSort = localStorage.getItem('finterm.wlsort') || 'own'; } catch (e) {}
  function read(t) { try { return JSON.parse(t); } catch (e) { return null; } }
  // first visit: a few examples to start from. Before there were several lists, there was one.
  if (raw != null) watchLists = sanitizeLists(read(raw));
  else watchLists = sanitizeLists({ lists: [{ name: 'My picks', syms: old == null ? WL_DEFAULT : read(old) }] });
  watch = watchLists.lists[watchLists.active].syms;
}
function openList(i) {
  if (!watchLists.lists[i]) return;
  watchLists.active = i; watch = watchLists.lists[i].syms; saveWatch();
  clearTimeout(wlTimer); wlTimer = null; wlTries = 0;
  renderWatch();
  // symbols shared with another list are already loaded
  var need = watch.filter(function (s) { return !wlData[s] || wlData[s].failed; });
  if (need.length) loadWatchData(need);
}
function renderListTabs() {
  var html = watchLists.lists.map(function (l, i) { return '<button data-list="' + i + '"' + (i === watchLists.active ? ' class="on" aria-pressed="true"' : ' aria-pressed="false"') + '>' + escapeHTML(l.name) + '</button>'; }).join('')
    + (watchLists.lists.length < MAX_LISTS ? '<button class="wl-new" data-new="1" title="New watchlist" aria-label="New watchlist">+ New</button>' : '');
  ['mw-lists', 'wl-lists'].forEach(function (id) { $(id).innerHTML = html; var on = $(id).querySelector('.on'); if (on) $(id).scrollLeft = Math.max(0, on.offsetLeft - $(id).offsetLeft - 40); });
  ['mw-sort', 'wl-sort'].forEach(function (id) { $(id).value = wlSort; });
  $('wl-del').disabled = watchLists.lists.length < 2;
}
function onListTabs(e) {
  var b = e.target.closest('button'); if (!b) return;
  if (b.hasAttribute('data-new')) { if (!$('scr-wl').classList.contains('on')) sw('wl'); listForm('new'); }
  else openList(+b.getAttribute('data-list'));
}
// One small form names a new list (optionally filled from an industry in the NIFTY 50) or renames one.
var listFormFor = null;
function listForm(what) {
  listFormFor = what; $('wl-form').style.display = what ? '' : 'none';
  if (!what) return;
  var isNew = what === 'new'; $('wl-start-l').style.display = isNew ? '' : 'none';
  $('wl-name').value = isNew ? '' : watchLists.lists[watchLists.active].name; $('wl-name').focus(); $('wl-name').select();
  $('wl-save').textContent = isNew ? 'Create list' : 'Save name';
  if (isNew && $('wl-start').options.length === 1) loadStocks().then(function (st) {
    if (!st || $('wl-start').options.length > 1) return;
    var by = {}; st.nifty50.forEach(function (n) { (by[n[2]] = by[n[2]] || []).push(n[0]); });
    Object.keys(by).sort().forEach(function (k) { if (by[k].length > 1) $('wl-start').add(new Option(k + ' (' + by[k].length + ')', k)); });
  });
}
function saveListForm(e) {
  e.preventDefault();
  var name = cleanListName($('wl-name').value), from = $('wl-start').value, isNew = listFormFor === 'new';
  if (!name && isNew && from) name = cleanListName(from);
  if (!name) { $('wl-name').focus(); return; }
  var taken = {};
  watchLists.lists.forEach(function (l, i) { if (isNew || i !== watchLists.active) taken[l.name.toLowerCase()] = true; });
  name = uniqueName(name, taken); listForm(null);
  if (!isNew) { watchLists.lists[watchLists.active].name = name; saveWatch(); renderWatch(); return; }
  if (!from) { watchLists.lists.push({ name: name, syms: [] }); openList(watchLists.lists.length - 1); return; }
  loadStocks().then(function (st) {
    var syms = st ? st.nifty50.filter(function (n) { return n[2] === from; }).map(function (n) { return n[0] + '.NS'; }) : [];
    watchLists.lists.push({ name: name, syms: syms }); openList(watchLists.lists.length - 1);
  });
}
function deleteList() {
  var l = watchLists.lists[watchLists.active];
  if (watchLists.lists.length < 2 || !confirm('Delete the watchlist "' + l.name + '"' + (l.syms.length ? ' and its ' + countOf(l.syms.length, 'symbol', 'symbols') : '') + '?')) return;
  watchLists.lists.splice(watchLists.active, 1); listForm(null); openList(Math.max(0, watchLists.active - 1));
}
function setSort(v) { wlSort = v; try { localStorage.setItem('finterm.wlsort', v); } catch (e) {} renderWatch(); }
function gripHTML(s) { return '<button class="grip" data-grip="' + escapeHTML(s) + '" title="Drag to reorder, or use the up and down arrow keys" aria-label="Move ' + escapeHTML(symLabel(s)) + '"><i class="ti ti-grip-vertical" aria-hidden="true"></i></button>'; }
function moveSymbol(s, to) {
  var from = watch.indexOf(s); if (from < 0 || to === from || to < 0 || to >= watch.length) return false;
  watch = moveItem(watch, from, to); saveWatch(); renderWatch(); return true;
}
// Drag by the grip: works with a mouse, a finger or a pen. Arrow keys do the same.
function sortable(box, rowSel) {
  var d = null;
  function rows() { return Array.prototype.slice.call(box.querySelectorAll(rowSel)); }
  function clear() { rows().forEach(function (r) { r.classList.remove('moving', 'drop-a', 'drop-b'); }); }
  function done(e, drop) { if (!d) return; var x = d; d = null; clear(); if (drop && x.to !== x.from) moveSymbol(x.s, x.to); }
  box.addEventListener('pointerdown', function (e) {
    var g = e.target.closest('.grip'); if (!g || e.button) return;
    e.preventDefault(); g.focus();
    var rs = rows(), row = g.closest(rowSel), i = rs.indexOf(row);
    d = { s: g.getAttribute('data-grip'), from: i, to: i, id: e.pointerId };
    row.classList.add('moving'); try { g.setPointerCapture(e.pointerId); } catch (x) {}
  });
  box.addEventListener('pointermove', function (e) {
    if (!d || e.pointerId !== d.id) return;
    var rs = rows(), to = rs.length - 1;
    for (var i = 0; i < rs.length; i++) { var r = rs[i].getBoundingClientRect(); if (e.clientY < r.top + r.height / 2) { to = i > d.from ? i - 1 : i; break; } }
    d.to = Math.max(0, to);
    rs.forEach(function (r, i) { r.classList.toggle('drop-a', i === d.to && d.to < d.from); r.classList.toggle('drop-b', i === d.to && d.to > d.from); });
  });
  box.addEventListener('pointerup', function (e) { done(e, true); });
  box.addEventListener('pointercancel', function (e) { done(e, false); });
  box.addEventListener('keydown', function (e) {
    var g = e.target.closest('.grip'); if (!g || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    var s = g.getAttribute('data-grip');
    if (moveSymbol(s, watch.indexOf(s) + (e.key === 'ArrowUp' ? -1 : 1))) rows().forEach(function (r) { var n = r.querySelector('.grip'); if (n && n.getAttribute('data-grip') === s) n.focus(); });
  });
}
function wlEntry(closes, dayPct, src) {
  var c = closes.filter(function (x) { return typeof x === 'number' && isFinite(x) && x > 0; });
  var st = watchStats(c);
  if (!st) return { failed: true };
  if (dayPct == null && c.length > 1) dayPct = (c[c.length - 1] / c[c.length - 2] - 1) * 100;
  return { stats: st, closes: c, day: dayPct, src: src };
}
function openWatch() { renderWatch(); if (!wlLoading && Date.now() - wlUpdated > WL_FRESH_MS) loadWatchData(); }
function addWatch() {
  var s = readSymbol($('wl-sym').value);
  if (!s) { alert('Enter a valid symbol, e.g. INFY.NS or ^NSEI'); return; }
  s = alertSymbol(s);
  if (watch.indexOf(s) < 0) {
    if (watch.length >= 50) { alert('The watchlist holds up to 50 symbols.'); return; }
    watch.push(s); saveWatch();
  }
  $('wl-sym').value = '';
  renderWatch(); loadWatchData([s]);
}
function removeWatch(s) { watch = watch.filter(function (x) { return x !== s; }); saveWatch(); renderWatch(); }
function loadWatchData(only) {
  var syms = only || watch.slice();
  if (!syms.length) return;
  if (!LIVE_MODE) {
    syms.forEach(function (s) { var h = getSeededHistory(s, '1y'); wlData[s] = h ? wlEntry(h.prices, null, 'seeded') : { failed: true }; });
    wlUpdated = Date.now(); renderWatch(); return;
  }
  var plan = sparkBatches(syms, 20);
  var jobs = plan.batches.map(function (b) { return { batch: b }; }).concat(plan.single.map(function (s) { return { single: s }; }));
  syms.forEach(function (s) { if (!wlData[s] || wlData[s].failed) wlData[s] = { pending: true }; });
  wlLoading++; renderWatch();
  var i = 0;
  function next() {
    if (i >= jobs.length) { wlLoading--; if (!wlAllFailed()) wlUpdated = Date.now(); if (!wlLoading) wlRetry(); renderWatch(); return; }
    var j = jobs[i++];
    if (j.batch) {
      fetchPrices(HM_SPARK + j.batch.map(encodeURIComponent).join(',') + '&range=1y&interval=1d', WL_FRESH_MS)
        .then(function (d) { j.batch.forEach(function (s) { var e = d && d[s], x = e && e.close && sparkEntry(nseStocks, s, e); wlData[s] = x ? wlEntry(x.closes, x.day, 'live') : { failed: true }; }); })
        .catch(function (e) { console.warn('Watchlist prices failed:', e.message); j.batch.forEach(function (s) { wlData[s] = { failed: true }; }); return loadListed(); }) // for the ETFs' closes
        .then(next);
    } else {
      fetchHistory(j.single, '1y', function (h) { wlData[j.single] = h && h.src === 'live' ? wlEntry(h.prices, null, 'live') : { failed: true }; next(); });
    }
  }
  next();
}
function pctCell(x, digits) {
  if (x == null || !isFinite(x)) return '<td>--</td>';
  return '<td class="' + (x >= 0 ? 'up' : 'dn') + '">' + (x >= 0 ? '+' : '') + x.toFixed(digits == null ? 2 : digits) + '%</td>';
}
function renderWatch() {
  renderPanel();
  var html = '', failed = 0, sim = false, nseRange = false;
  sortWatch(watch, wlData, wlSort).forEach(function (s) {
    var d = wlData[s] || { pending: true }, st = d.stats, nc = wlClose(s, d), rs = st || closeStats(nc);
    if (d.failed && !nc) failed++;
    if (!st && rs) nseRange = true;
    if (d.src && d.src !== 'live') sim = true;
    var spark = '';
    if (st) {
      var up = d.closes[d.closes.length - 1] >= d.closes[0];
      spark = '<svg width="110" height="26" viewBox="0 0 110 26" role="img" aria-label="Past year ' + (up ? 'up' : 'down') + '"><polyline points="' + sparkPoints(d.closes, 110, 26) + '" fill="none" style="stroke:var(' + (up ? '--up' : '--dn') + ')" stroke-width="1.4"/></svg>';
    }
    html += '<tr><td style="font-weight:700;white-space:nowrap">' + (wlSort === 'own' ? gripHTML(s) + ' ' : '') + '<a href="#" class="wl-open" data-sym="' + escapeHTML(s) + '" style="color:inherit">' + escapeHTML(symLabel(s)) + '</a>' + (d.src && d.src !== 'live' ? ' <span class="src-badge src-sim">SIM</span>' : nc ? nseBadge(nc.asOf, s) : '') + '</td>'
      + '<td>' + (st ? plainPrice(s, st.price) : nc ? plainPrice(s, nc.price) : d.failed ? '<span style="color:var(--mut)" title="No price came back for this symbol">no data</span>' : '...') + '</td>'
      + (st ? pctCell(d.day) : nc ? pctCell(nc.chgPct) : '<td></td>') + '<td>' + spark + '</td>'
      + (rs ? pctCell(rs.fromHi * 100, 1) + pctCell(rs.fromLo * 100, 1) : '<td></td><td></td>')
      + '<td><button class="btn wl-remove" style="padding:2px 5px;font-size:13px" data-sym="' + escapeHTML(s) + '" aria-label="Remove from watchlist"><i class="ti ti-trash" aria-hidden="true"></i></button></td></tr>';
  });
  $('wl-body').innerHTML = html || '<tr><td colspan="7" style="color:var(--mut)">This list is empty. Add a symbol above.</td></tr>';
  $('wl-src').textContent = !watch.length ? ''
    : wlLoading ? 'Loading prices...'
    : (sim ? 'SIMULATED data: live mode is off. ' : wlAllFailed() ? 'Live prices did not load. ' : 'Live prices from Yahoo Finance' + (wlUpdated ? ', updated ' + fmtISTTime(new Date(wlUpdated)) : '') + '. ')
      + (wlAllFailed() ? 'High and low are NSE\'s for the past 52 weeks.' : 'High and low are of daily closing prices over the past year' + (nseRange ? ', or NSE\'s 52-week figures beside an NSE date.' : '.')) + ' Click a symbol to analyse it.'
      + (failed ? ' ' + failed + ' symbol' + (failed > 1 ? 's' : '') + ' returned no data: check the symbol, or press Refresh.' : '');
  var rm = document.querySelectorAll('.wl-remove');
  for (var i = 0; i < rm.length; i++) rm[i].addEventListener('click', function () { removeWatch(this.getAttribute('data-sym')); });
  var op = document.querySelectorAll('.wl-open');
  for (var j = 0; j < op.length; j++) op[j].addEventListener('click', function (e) { e.preventDefault(); openSymbol(this.getAttribute('data-sym'), 'a'); });
}

// ---------- COMPARE TWO ----------

var cmpSeq = 0;
function doCompare() {
  var a = typedSymbol('cmp-a'), b = typedSymbol('cmp-b'), per = $('cmp-per').value, err = $('cmp-err'), load = $('cmp-load');
  function fail(m) { load.style.display = 'none'; err.style.display = 'block'; err.textContent = m; }
  $('cmp-main').style.display = 'none'; err.style.display = 'none';
  if (!a || !b) { fail('Enter two valid symbols, e.g. TCS.NS and INFY.NS.'); return; }
  a = alertSymbol(a); b = alertSymbol(b);
  if (a === b) { fail('Pick two different symbols.'); return; }
  var seq = ++cmpSeq, got = {};
  load.style.display = 'block'; load.textContent = 'Loading ' + shortSym(a) + ' and ' + shortSym(b) + '...';
  // one at a time, to go easy on the CORS proxy
  fetchHistory(a, per, function (ha) {
    got.ha = ha;
    fetchHistory(b, per, function (hb) {
      got.hb = hb;
      loadStocks().then(function (st) {
        if (seq !== cmpSeq) return;
        got.qa = nseFigures(st, a); got.qb = nseFigures(st, b);
        try { finishCompare(a, b, got, fail); } catch (e) { console.error(e); fail('Comparison failed: ' + e.message); }
      });
    });
  });
}
function finishCompare(a, b, g, fail) {
  if (!g.ha || !g.hb) { fail(noHistory(!g.ha ? a : b)); return; }
  var al = alignSeries([{ dates: g.ha.dates, prices: g.ha.adjPrices || g.ha.prices }, { dates: g.hb.dates, prices: g.hb.adjPrices || g.hb.prices }]);
  if (al.dates.length < 30) { fail('These two have only ' + al.dates.length + ' trading days in common; need at least 30.'); return; }
  $('cmp-load').style.display = 'none';
  var pa = al.prices[0], pb = al.prices[1], st = compareStats(pa, pb), na = shortSym(a), nb = shortSym(b);
  $('cmp-ha').textContent = na; $('cmp-hb').textContent = nb;
  function pcs(x) { return pctCell(x * 100, 1); }
  function val(q, f, fmt) { return '<td>' + (q && q[f] != null && isFinite(q[f]) ? fmt(q[f]) : '--') + '</td>'; }
  var rows = '<tr><td>Total return</td>' + pcs(st.a.ret) + pcs(st.b.ret) + '</tr>'
    + '<tr><td>Annual volatility</td><td>' + pct(st.a.vol) + '</td><td>' + pct(st.b.vol) + '</td></tr>'
    + '<tr><td>Worst fall</td><td class="dn">-' + pct(st.a.dd) + '</td><td class="dn">-' + pct(st.b.dd) + '</td></tr>'
    + '<tr><td>Correlation of daily returns</td><td colspan="2" style="text-align:center">' + (st.corr == null ? '--' : st.corr.toFixed(2)) + '</td></tr>'
    + '<tr><td>P/E</td>' + val(g.qa, 'pe', f1) + val(g.qb, 'pe', f1) + '</tr>'
    + '<tr><td>Dividend yield</td>' + val(g.qa, 'divYield', function (x) { return f2(x) + '%'; }) + val(g.qb, 'divYield', function (x) { return f2(x) + '%'; }) + '</tr>'
    + '<tr><td>Market cap</td>' + val(g.qa, 'mcapCr', fMCr) + val(g.qb, 'mcapCr', fMCr) + '</tr>';
  $('cmp-body').innerHTML = rows;
  dC('cmp-c');
  CH['cmp-c'] = new Chart($('cmp-c').getContext('2d'), { type: 'line', data: { labels: al.dates, datasets: [
    { label: na, data: pa.map(function (p) { return Math.round(p / pa[0] * 10000) / 100; }), borderColor: C.acc, borderWidth: 1.5, pointRadius: 0, fill: false },
    { label: nb, data: pb.map(function (p) { return Math.round(p / pb[0] * 10000) / 100; }), borderColor: C.blue, borderWidth: 1.5, pointRadius: 0, fill: false }
  ] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } } }, scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 } } } } } });
  var figs = g.qa || g.qb;
  $('cmp-note').textContent = histNote(g.ha, na) + histNote(g.hb, nb) + 'Both start at 100 on ' + al.dates[0] + ' and run to ' + al.dates[al.dates.length - 1] + ' (' + st.days + ' daily returns on the days both traded), using dividend-adjusted closes where Yahoo provides them. '
    + 'A correlation near 1 means they mostly move together, so holding both adds little diversification. '
    + (figs ? 'P/E, dividend yield and market cap are NSE figures for the close on ' + fmtDay(figs.date) + '; ' : 'For P/E, dividend yield and market cap, ') + '"--" means no current figure is available. '
    + 'Past performance says little about the future.';
  $('cmp-main').style.display = 'block';
}

// ---------- WALK-FORWARD TEST ----------

var wfSeq = 0;
function doWalkForward() {
  var sym = typedSymbol('bt-sym') || 'RELIANCE.NS', strat = $('bt-strat').value, period = $('bt-period').value;
  var capital = parseFloat($('bt-capital').value) || 100000, costBps = parseFloat($('bt-cost').value);
  if (!(costBps >= 0 && costBps <= 500)) costBps = 15;
  var err = $('bt-wf-err'), load = $('bt-wf-load'), seq = ++wfSeq;
  $('bt-wf').style.display = 'none'; err.style.display = 'none';
  function fail(m) { load.style.display = 'none'; err.style.display = 'block'; err.textContent = m; }
  if (!STRATEGY_GRID[strat]) { fail('Buy and hold has no settings to tune. Pick one of the other strategies.'); return; }
  if (period === '1y') { fail('A walk-forward test needs at least 2 years: one to tune on, and the rest to test on. Pick 2 or 5 years.'); return; }
  load.style.display = 'block'; load.textContent = 'Loading prices for ' + sym + ' and the Nifty 50...';
  fetchHistory(sym, period, function (hist, e1) {
    if (seq !== wfSeq) return;
    if (e1 || !hist) { fail(noHistory(sym)); return; }
    fetchHistory('^NSEI', period, function (bench) {
      if (seq !== wfSeq) return;
      load.textContent = 'Testing ' + STRATEGY_GRID[strat].length + ' settings in each window...';
      setTimeout(function () {
        try { finishWalkForward(sym, strat, capital, costBps, hist, bench, fail); }
        catch (e) { console.error(e); fail('The walk-forward test failed: ' + e.message); }
      }, 20);
    });
  });
}

function finishWalkForward(sym, strat, capital, costBps, hist, bench, fail) {
  var closes = hist.adjPrices || hist.prices, dates = hist.dates;
  var opens = hist.opens ? adjustOpens(hist.opens, hist.prices, closes) : null;
  var test = wfWindow(closes.length);
  var w = walkForward(closes, strat, capital, { costBps: costBps, rfAnnual: RBI_REPO, opens: opens, train: 252, test: test });
  if (!w) { fail('Not enough history for ' + sym + ': a walk-forward test needs at least ' + (252 + test) + ' trading days.'); return; }
  $('bt-wf-load').style.display = 'none';
  var oos = dates.slice(w.from), stratName = $('bt-strat').options[$('bt-strat').selectedIndex].text;
  var npx = bench ? alignToDates(oos, bench) : null, nifty = npx && npx.every(function (x) { return x > 0; }) ? seriesStats(npx) : null;
  var nSim = bench && bench.src === 'seeded';

  function pc(x) { return '<td class="' + (x >= 0 ? 'up' : 'dn') + '">' + (x >= 0 ? '+' : '') + f1(x) + '%</td>'; }
  function row(label, r, trades, strong) {
    return '<tr' + (strong ? ' style="font-weight:700"' : '') + '><td>' + escapeHTML(label) + '</td>' + pc(r.ret) + '<td class="dn">-' + f1(r.maxDD) + '%</td><td>' + f2(r.sharpe) + '</td><td>' + trades + '</td></tr>';
  }
  function trades(r) { return r.closedTrades + (r.openPosition ? ' + 1 open' : ''); }
  $('bt-wf-title').textContent = 'Walk-forward test: ' + stratName + ' on ' + shortSym(sym);
  $('bt-wf-sum').innerHTML =
    row('Walk-forward: settings re-picked every ' + test + ' trading days from the year before', w.wf, trades(w.wf), true) +
    row('Best single setting, picked with hindsight (' + strategyParamLabel(strat, w.hindsight.params) + ')', w.hindsight.res, trades(w.hindsight.res)) +
    row('Default setting (' + strategyParamLabel(strat) + ')', w.def, trades(w.def)) +
    row('Buy and hold ' + shortSym(sym), w.bh, trades(w.bh)) +
    (nifty ? row('Nifty 50' + (nSim ? ' (SIMULATED)' : '') + ': price index, no costs', nifty, '--') : '');
  $('bt-wf-win').innerHTML = w.windows.map(function (x) {
    return '<tr><td>' + escapeHTML(dates[x.from]) + '</td><td>' + escapeHTML(dates[x.to]) + '</td><td>' + escapeHTML(strategyParamLabel(strat, x.params)) + '</td>' + pc(x.trainRet) + pc(x.testRet) + '</tr>';
  }).join('');

  dC('bt-wf-c');
  var ds = [
    { label: 'Walk-forward', data: w.wf.equity, borderColor: C.up, borderWidth: 1.5, pointRadius: 0, fill: false },
    { label: 'Hindsight best', data: w.hindsight.res.equity, borderColor: C.acc, borderWidth: 1, pointRadius: 0, fill: false, borderDash: [4, 3] },
    { label: 'Buy and hold', data: w.bh.equity, borderColor: C.mut, borderWidth: 1, pointRadius: 0, fill: false, borderDash: [5, 3] }
  ];
  if (nifty) ds.push({ label: 'Nifty 50', data: npx.map(function (p) { return capital * p / npx[0]; }), borderColor: C.blue, borderWidth: 1, pointRadius: 0, fill: false });
  CH['bt-wf-c'] = new Chart($('bt-wf-c').getContext('2d'), { type: 'line', data: { labels: oos, datasets: ds }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } } }, scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return fIN(v); } } } } } });

  var gap = w.hindsight.res.ret - w.wf.ret;
  $('bt-wf-note').textContent = histNote(hist)
    + 'Unseen days: ' + oos[0] + ' to ' + oos[oos.length - 1] + ' (' + (oos.length - 1) + ' trading days). Before each window, all ' + w.gridSize + ' settings were backtested on the 252 trading days just before it and the one with the highest return after costs traded the window; the windows run as one account, so a position can carry from one into the next. '
    + 'The best single setting did ' + f1(Math.abs(gap)) + ' percentage points ' + (gap >= 0 ? 'better' : 'worse') + ' than the walk-forward result, but it could only be chosen after the fact: '
    + (gap >= 0 ? 'that gap is how much of an ordinary backtest\'s best result comes from hindsight. ' : 'here re-tuning happened to beat every fixed setting. ')
    + 'Fills at the next session\'s ' + (opens ? 'open' : 'close') + ', ' + costBps + ' bp costs per side, ' + (hist.adjusted ? 'dividend-adjusted prices' : 'prices not adjusted for dividends') + '. Sharpe is in excess of the ' + RBI_POLICY.repo.toFixed(2) + '% repo rate. '
    + 'One stock and one period say little about the future.';
  $('bt-wf').style.display = 'block';
}

// ---------- PORTFOLIO ----------

// ---------- MUTUAL FUNDS (AMFI NAVs via mfapi.in, which allows cross-origin requests) ----------

var MFAPI = 'https://api.mfapi.in/mf/';
function fetchMfHistory(code, cb) {
  if (!LIVE_MODE) { cb(null, new Error('fund NAVs are only loaded in live mode')); return; }
  // With dates in the address, because the service keeps copies of the plain one that browsers are not
  // allowed to read (seen 1 Jan 2027); those could only come through the slower proxy.
  // bestEffort: a fund lookup failing must not pause the Yahoo data for the whole terminal
  fetchJSON(MFAPI + encodeURIComponent(code) + '?startDate=1990-01-01&endDate=' + istDateStamp(), TTL.history, true)
    .then(function (d) {
      var m = parseMfapi(d);
      if (!m) throw new Error('no NAV data for scheme ' + code);
      m.adjPrices = m.prices; m.adjusted = true; m.src = 'live'; // growth-plan NAVs already include reinvested income
      cb(m, null);
    })
    .catch(function (e) { cb(null, e); });
}
function isoDaysAgo(n) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }
// Price history for any holding: Yahoo for listed symbols, AMFI NAVs for funds. Bonds that
// only have an NSE close have no history (rather than a simulated one).
function fetchAssetHistory(p, rangeKey, cb) {
  if (p.typ === 'bond') {
    listedClose(p.sym).then(function (f) { if (f) cb(null, new Error('only an NSE close is available')); else fetchHistory(p.sym, rangeKey, cb); });
    return;
  }
  if (p.typ !== 'mf') { fetchHistory(p.sym, rangeKey, cb); return; }
  fetchMfHistory(p.sym, function (h, err) {
    if (!h) { cb(null, err); return; }
    var from = isoDaysAgo({ '1y': 366, '2y': 731, '5y': 1827 }[rangeKey] || 366), i = 0;
    while (i < h.dates.length && h.dates[i] < from) i++;
    cb({ dates: h.dates.slice(i), prices: h.prices.slice(i), adjPrices: h.prices.slice(i), adjusted: true, src: 'live', name: h.name }, null);
  });
}
// Latest price and day change for any holding. G-Secs, SDLs, T-bills and gold bonds have no
// Yahoo quote: they take the NSE close stored in data/exchange.json (src 'close', with its date).
function fetchAssetPrice(p, cb) {
  if (p.typ === 'bond') {
    listedClose(p.sym).then(function (f) {
      if (f) cb({ sym: p.sym, price: f.close, chg: null, chgPct: null, src: 'close', asOf: f.date }, null);
      else fetchPriceOnly(p.sym, cb);
    });
    return;
  }
  if (p.typ !== 'mf') { fetchPriceOnly(p.sym, cb); return; }
  fetchMfHistory(p.sym, function (h, err) {
    if (!h) { cb(null, err); return; }
    var n = h.prices.length, last = h.prices[n - 1], prev = n > 1 ? h.prices[n - 2] : null;
    cb({ sym: p.sym, price: last, chg: prev ? last - prev : null, chgPct: prev ? (last / prev - 1) * 100 : null, src: 'live', asOf: h.dates[n - 1] }, null);
  });
}
// ---------- FUND PICKER ----------
// data/funds.json lists every AMFI scheme that published a NAV in the last month (rebuilt by
// tools/update-fund-list.ps1). Typing a fund's name shows the closest matches in a list under
// the box; picking one fills in its scheme code. Funds missing from that file (launched after
// it was built, or if it fails to load) are looked up on mfapi.in instead.
// ETFs and G-Secs work the same way from data/exchange.json (tools/update-exchange-lists.ps1):
// every ETF listed on NSE, and the G-Secs, state loans, T-bills and gold bonds that traded in
// its last 10 days. Yahoo has no prices for those bonds, so they are valued at the NSE close
// stored with them, shown with its date. Stocks keep the plain suggestion list.
var PICK_TYPES = { mf: 1, etf: 1, bond: 1 };
var fundList = null, fundListLoad = null, ddItems = [], ddIndex = -1, mfSearchTimer = null, mfSearchSeq = 0;
var listed = null, listedLoad = null, listedDays = 0;
function loadListed() {
  if (!listedLoad) {
    listedLoad = fetch('data/exchange.json').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        listedDays = d && d.days ? d.days.length : 0;
        var etf = prepareListed(d && d.etfs), govt = prepareListed(d && d.govt), bySym = {};
        etf.concat(govt).forEach(function (f) { bySym[f.code] = f; });
        // the G-Sec picker also offers the ETFs that hold government or other bonds
        listed = { etf: etf, govt: govt, bond: govt.concat(etf.filter(function (f) { return /^(Gilt|Liquid|Bond) ETF$/.test(f.cat); })), bySym: bySym };
        return listed;
      })
      .catch(function (e) { console.warn('ETF and G-Sec list failed to load:', e.message); listedLoad = null; return null; });
  }
  return listedLoad;
}
// A bond that only has an NSE close (no Yahoo quote), or null.
function listedClose(sym) {
  return loadListed().then(function (l) { var f = l && l.bySym[sym]; return f && f.close ? f : null; });
}
function clearPick(s) { delete s.dataset.code; delete s.dataset.name; s.title = ''; }
function loadFundList() {
  if (!fundListLoad) {
    fundListLoad = fetch('data/funds.json').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) { fundList = prepareFunds(d && d.funds); return fundList; })
      .catch(function (e) { console.warn('Fund list failed to load:', e.message); fundListLoad = null; return null; });
  }
  return fundListLoad;
}
function onFundInput() {
  var s = $('p-sym'), typ = $('p-type').value;
  clearPick(s);
  if (!PICK_TYPES[typ]) return;
  var q = s.value.trim();
  clearTimeout(mfSearchTimer);
  if (q.length < 2) { closeFundDD(); return; }
  mfSearchTimer = setTimeout(function () {
    var seq = ++mfSearchSeq;
    if (typ !== 'mf') {
      loadListed().then(function (l) { if (seq === mfSearchSeq) showFundDD(l ? searchFunds(l[typ], q, 12) : [], q); });
      return;
    }
    loadFundList().then(function (list) {
      if (seq !== mfSearchSeq) return;
      var hits = list ? searchFunds(list, q, 12) : [];
      if (hits.length || isMfCode(q) || q.length < 3) { showFundDD(hits, q); return; }
      showFundDD(null, q);
      fetchJSON(MFAPI + 'search?q=' + encodeURIComponent(q), 10 * 60000, true).then(function (res) {
        if (seq !== mfSearchSeq) return;
        showFundDD((Array.isArray(res) ? res : []).filter(function (f) { return f && isMfCode(f.schemeCode) && f.schemeName; }).slice(0, 12)
          .map(function (f) { return { code: String(f.schemeCode), name: String(f.schemeName), cat: '' }; }), q);
      }).catch(function () { if (seq === mfSearchSeq) showFundDD([], q); });
    });
  }, 120);
}
// items: matches to list; null while searching mfapi.in
function showFundDD(items, q) {
  var dd = $('mf-dd'), s = $('p-sym'), typ = $('p-type').value;
  ddItems = items || []; ddIndex = ddItems.length ? 0 : -1;
  var none = {
    mf: isMfCode(q) ? 'No active fund has scheme code ' + q + '. Press Add to look it up anyway.'
      : 'No fund matches "' + q + '". Try the fund house and one word, e.g. "parag flexi".',
    etf: 'No NSE-listed ETF matches "' + q + '". Try the index or the fund house, e.g. "nifty 50" or "gold".',
    bond: 'Nothing matches "' + q + '". Try the coupon and year ("7.26 2033"), a state ("gujarat sdl"), "t bill" or "sgb".'
  };
  if (items === null) dd.innerHTML = '<li class="ac-empty">Not in the list of active funds; searching all AMFI schemes...</li>';
  else if (!ddItems.length) dd.innerHTML = '<li class="ac-empty">' + escapeHTML(none[typ] || none.mf) + '</li>';
  else dd.innerHTML = ddItems.map(function (f, i) {
    var sub = isMfCode(f.code) ? 'AMFI code ' + f.code
      : shortSym(f.code) + (f.close ? ' \u00b7 NSE close ₹' + f.close.toLocaleString('en-IN') + ' on ' + f.date : '');
    return '<li role="option" id="mf-opt-' + i + '" data-i="' + i + '" aria-selected="' + (i === ddIndex) + '">' + escapeHTML(f.name) +
      '<span class="ac-sub">' + escapeHTML((f.cat ? f.cat + ' \u00b7 ' : '') + sub) + '</span></li>';
  }).join('');
  // up to 520px wide, kept inside the terminal's frame: shifted left where the box sits near its right edge
  var ft = s.closest('.ft'), box = s.getBoundingClientRect();
  var fr = ft ? ft.getBoundingClientRect() : { left: 0, right: window.innerWidth };
  var width = Math.max(200, Math.min(520, fr.right - fr.left - 24));
  dd.style.width = Math.round(width) + 'px';
  dd.style.left = Math.round(Math.max(fr.left + 12 - box.left, Math.min(0, fr.right - 12 - box.left - width))) + 'px';
  dd.hidden = false; dd.scrollTop = 0;
  s.setAttribute('aria-expanded', 'true');
  if (ddIndex >= 0) s.setAttribute('aria-activedescendant', 'mf-opt-' + ddIndex); else s.removeAttribute('aria-activedescendant');
}
function closeFundDD() {
  var s = $('p-sym');
  $('mf-dd').hidden = true; ddItems = []; ddIndex = -1;
  s.setAttribute('aria-expanded', 'false'); s.removeAttribute('aria-activedescendant');
}
function moveFundDD(step) {
  if (!ddItems.length) return;
  ddIndex = (ddIndex + step + ddItems.length) % ddItems.length;
  [].forEach.call($('mf-dd').querySelectorAll('li[data-i]'), function (li) { li.setAttribute('aria-selected', String(+li.dataset.i === ddIndex)); });
  var cur = $('mf-opt-' + ddIndex);
  if (cur) { cur.scrollIntoView({ block: 'nearest' }); $('p-sym').setAttribute('aria-activedescendant', cur.id); }
}
function pickFund(i) { if (ddItems[i]) choosePick(ddItems[i]); }
// Fills the portfolio form with a fund, ETF or bond: { code, name, close, date }.
function choosePick(f) {
  var s = $('p-sym');
  var mf = isMfCode(f.code), id = mf ? 'AMFI code ' + f.code : 'NSE: ' + shortSym(f.code);
  s.value = f.name; s.dataset.code = f.code; s.dataset.name = f.name; s.title = f.name + ' (' + id + ')';
  closeFundDD();
  pMsg('Selected ' + f.name + ' (' + id + '). Now enter the ' + (mf ? 'units, the NAV you paid' : 'quantity, the price you paid') + ' and the date.' +
    (f.close ? ' It will be valued at its last NSE close (₹' + f.close.toLocaleString('en-IN') + ' on ' + f.date + '); live quotes are not available for it.' : ''));
  $('p-qty').focus();
}
function onFundKey(e) {
  if (!PICK_TYPES[$('p-type').value]) return;
  var open = !$('mf-dd').hidden;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!open) onFundInput(); else moveFundDD(e.key === 'ArrowDown' ? 1 : -1);
  } else if (e.key === 'Enter' && open && ddIndex >= 0) { e.preventDefault(); pickFund(ddIndex); }
  else if (e.key === 'Escape' && open) { e.preventDefault(); closeFundDD(); }
}
function onPortTypeChange() {
  var typ = $('p-type').value, mf = typ === 'mf', s = $('p-sym');
  if (PICK_TYPES[typ]) { s.setAttribute('aria-controls', 'mf-dd'); s.setAttribute('role', 'combobox'); if (mf) loadFundList(); else loadListed(); }
  else s.removeAttribute('role');
  closeFundDD(); clearPick(s);
  s.placeholder = { mf: 'Fund name, e.g. parag flexi', etf: 'ETF, e.g. nifty 50 or gold', bond: 'G-Sec, SDL, T-bill or SGB' }[typ] || 'Symbol e.g. TCS.NS';
  $('p-qty').placeholder = mf ? 'Units' : 'Qty';
  $('p-cost').placeholder = mf ? 'NAV' : 'Price';
  s.value = ''; pMsg('');
}

// ---------- PORTFOLIO (transactions -> holdings) ----------

var realisedTotal = 0, priceCache = {}; // priceCache: holding key -> { price, dayChg, src }
function rebuildPort() {
  var b = buildHoldings(txns);
  realisedTotal = b.realised;
  port = b.holdings.map(function (h) {
    var c = priceCache[h.key] || {};
    h.price = c.price || null; h.dayChg = c.dayChg != null ? c.dayChg : null; h.src = c.src; h.asOf = c.asOf;
    return h;
  });
}
function shortName(s, max) { max = max || 26; return s.length > max ? s.slice(0, max - 1) + '\u2026' : s; }
// Funds, ETFs and bonds by name ("Nippon India Nifty 50 ETF" reads better than NIFTYBEES); stocks by
// symbol. An ETF or bond saved without a name (typed in before the lists existed) takes it from them.
function listedName(sym) { return listed && listed.bySym[sym] ? listed.bySym[sym].name : null; }
function fullName(p) { return p.typ === 'mf' ? p.name : p.name || (p.typ === 'etf' || p.typ === 'bond' ? listedName(p.sym) : null); }
function dispName(p, max) {
  var n = fullName(p);
  return shortName(p.typ === 'mf' ? (n || 'Fund ' + p.sym) : (p.typ === 'etf' || p.typ === 'bond') && n ? n : shortSym(p.sym), max);
}
var listedForNames = false;
// A price that came from an exchange or AMFI: live quotes, NAVs and stored NSE closes. Anything else is simulated.
function realPrice(src) { return src === 'live' || src === 'close'; }
function pMsg(text) { var el = $('p-msg'); el.textContent = text || ''; el.style.display = text ? 'block' : 'none'; }
function nextTxnId() { return txns.reduce(function (m, t) { return Math.max(m, t.id); }, 0) + 1; }
// Holdings, risk and stress figures describe the transactions they were run on.
function portChanged() {
  setTimeout(renderEvents, 0); saveTxns(); hideGrowth(); hideRisk(); hideStress(); hideTax(); hideIncome(); hideReal(); hideFvi(); hideBonds(); rebuildPort(); renderP(); }

function addPos() {
  var typ = $('p-type').value, side = $('p-side').value, raw = ($('p-sym').value || '').trim();
  var picked = $('p-sym').dataset.code ? $('p-sym').dataset : null;   // a fund, ETF or bond picked from the list
  if (picked) raw = picked.code;
  else if (typ === 'stock') raw = readSymbol(raw) || raw;
  var sym = assetSym(raw, typ), qty = parseFloat($('p-qty').value), price = parseFloat($('p-cost').value), date = $('p-date').value;
  var pickedName = picked && typ !== 'mf' ? picked.name || null : null;
  // a bare NSE symbol typed for a listed ETF or bond, e.g. GOLDBEES, gets its .NS and its name
  if (sym && !picked && (typ === 'etf' || typ === 'bond') && listed && listed.bySym[sym + '.NS']) { sym += '.NS'; pickedName = listed.bySym[sym].name; }
  if (!sym) {
    var what = { mf: 'fund', etf: 'ETF', bond: 'security' }[typ];
    if (what && raw) { pMsg('Pick the ' + what + ' from the list under the box, so the right one is added.'); onFundInput(); $('p-sym').focus(); }
    else pMsg(typ === 'mf' ? 'Type part of the fund\'s name and pick it from the list, or enter its AMFI scheme code.'
      : what ? 'Type part of the ' + what + '\'s name and pick it from the list.' : 'Enter a valid symbol, e.g. TCS.NS');
    return;
  }
  if (!(qty > 0) || !(price > 0)) { pMsg('Quantity and price must be above zero.'); return; }
  if (!isISODate(date)) { pMsg('Enter the trade date.'); return; }
  if (date > istDateStamp()) { pMsg('The trade date is in the future.'); return; }
  var index = typ === 'stock' && !picked ? indexMeant(sym, $('p-sym').value) : null;
  if (index) { pMsg(indexNote(index)); return; }
  var t = { id: nextTxnId(), sym: sym, typ: typ, side: side, qty: qty, price: price, date: date, name: null };
  var bad = buildHoldings(txns.concat([t])).errors;
  if (bad.length) { pMsg('Not added: for ' + bad[0].sym + ', ' + bad[0].msg + '.'); return; }
  function commit(name) {
    t.name = name; txns.push(t);
    $('p-sym').value = ''; clearPick($('p-sym')); $('p-qty').value = ''; $('p-cost').value = '';
    pMsg(''); portChanged(); refreshP();
  }
  if (typ !== 'mf') { commit(pickedName); return; }
  pMsg('Looking up AMFI scheme ' + sym + '...');
  fetchMfHistory(sym, function (h, err) {
    if (!h) { pMsg('Could not load AMFI scheme ' + sym + (err ? ' (' + err.message + ')' : '') + '. Check the code, or try again.'); return; }
    commit(h.name);
  });
}
// An index is a number, not something anyone can hold.
var INDEX_ETFS = { '^NSEI': 'NIFTYBEES', '^NSEBANK': 'BANKBEES' };
// The index that was typed, by symbol or by name ("sensex"), or null for anything that can be held.
function indexMeant(sym, text) {
  if (sym.charAt(0) === '^') return sym;
  if (nseStocks && nseStocks.stocks[shortSym(sym)] || /\.(NS|BO)$/.test(sym)) return null;
  var top = searchStocks(stockList(), text, 1)[0];
  return top && top.sym.charAt(0) === '^' ? top.sym : null;
}
function indexNote(sym) {
  return symLabel(sym) + ' is an index, so nobody can buy it directly. If you hold an ETF or fund that follows it' + (INDEX_ETFS[sym] ? ' (' + INDEX_ETFS[sym] + ' is one ETF that does)' : '') + ', add that instead.';
}
// The symbol typed or picked in the Portfolio row, or null after saying what is wrong.
function chosenAsset() {
  var typ = $('p-type').value, s = $('p-sym'), picked = s.dataset.code ? s.dataset : null;
  var sym = assetSym(picked ? picked.code : (s.value || '').trim(), typ), name = picked ? picked.name || null : null;
  if (sym && !picked && listed && listed.bySym[sym + '.NS']) { sym += '.NS'; name = listed.bySym[sym].name; }
  if (!sym) { pMsg('First pick the fund, ETF or stock in the box above.'); s.focus(); return null; }
  var index = typ === 'stock' ? indexMeant(sym, s.value) : null;
  if (index) { pMsg(indexNote(index)); return null; }
  return { typ: typ, sym: sym, name: name };
}
function addSip() {
  var a = chosenAsset(); if (!a) return;
  var amt = parseFloat($('p-sip-amt').value), from = $('p-sip-from').value, to = $('p-sip-to').value || istDateStamp(), fund = a.typ === 'mf';
  if (a.typ === 'bond') { pMsg('SIPs can be added for funds, ETFs and stocks. Add G-Secs one purchase at a time.'); return; }
  if (!(amt > 0)) { pMsg('Enter the monthly amount.'); return; }
  if (!isISODate(from)) { pMsg('Enter the date of the first instalment.'); return; }
  if (from > istDateStamp() || to < from) { pMsg('The first instalment must be before today and before the last one.'); return; }
  if (to > istDateStamp()) to = istDateStamp();
  if (!LIVE_MODE) { pMsg('Past prices are only loaded in live mode: switch it on first.'); return; }
  $('p-sip-btn').disabled = true; pMsg('Loading past prices...');
  fetchLongHistory(a, function (h) {
    $('p-sip-btn').disabled = false;
    if (!h || !h.prices || !h.prices.length) { pMsg('Could not load past prices for ' + shortSym(a.sym) + '. Check the symbol, or try again in a minute.'); return; }
    if (fund) a.name = h.name;
    var s = sipEntries(h, { amount: amt, start: from, end: to, whole: !fund, stamp: fund }), key = holdingKey(a);
    var have = {}; txns.forEach(function (t) { if (t.side === 'buy' && holdingKey(t) === key) have[t.date] = 1; });
    var fresh = s.rows.filter(function (r) { return !have[r.date]; }), dup = s.rows.length - fresh.length;
    var skipped = [];
    if (dup) skipped.push(dup + ' already in your list for the same day');
    if (s.missed.length) skipped.push(s.missed.length + ' with no price near the date (' + fmtDay(s.missed[0]) + (s.missed.length > 1 ? ' to ' + fmtDay(s.missed[s.missed.length - 1]) : '') + ')');
    if (s.small) skipped.push(s.small + ' where the amount is less than one share');
    var skip = skipped.length ? ' Left out: ' + skipped.join('; ') + '.' : '';
    if (!fresh.length) { pMsg('No purchases to add.' + skip); return; }
    if (txns.length + fresh.length > 2000) { pMsg('That would pass the limit of 2,000 transactions.'); return; }
    var spent = fresh.reduce(function (t, r) { return t + r.qty * r.price; }, 0), units = fresh.reduce(function (t, r) { return t + r.qty; }, 0);
    var name = a.name || shortSym(a.sym);
    pMsg('');
    if (!confirm('Add ' + fresh.length + ' purchase' + (fresh.length === 1 ? '' : 's') + ' of ' + name + '?\n\n' + fmtDay(fresh[0].date) + ' to ' + fmtDay(fresh[fresh.length - 1].date) + '\n' + fIN(spent) + ' for ' + round6(units) + (fund ? ' units' : ' shares') + (skip ? '\n' + skip.trim() : ''))) return;
    var id = nextTxnId();
    fresh.forEach(function (r) { txns.push({ id: id++, sym: a.sym, typ: a.typ, side: 'buy', qty: r.qty, price: r.price, date: r.date, name: fund || a.typ === 'etf' ? a.name : null }); });
    $('p-sym').value = ''; clearPick($('p-sym')); $('p-sip-amt').value = ''; $('p-sip').open = false;
    portChanged(); refreshP();
    pMsg('Added ' + fresh.length + ' purchases of ' + name + '.' + skip + ' If your statement shows different units, delete that entry under Transactions and add it by hand.');
  });
}
// ---------- IMPORT TRADES ----------
// Everything happens in this browser: the file is read with FileReader, and PDFs with pdf.js,
// which is kept on this site and only downloaded when a PDF is chosen. Nothing is added until the preview is accepted.
var PDFJS = './vendor/pdfjs-4.10.38/', isinLoad = null, impReady = null;
function loadIsins() {
  if (!isinLoad) isinLoad = fetch('data/isin.json').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }).then(function (d) { return d.isin; })
    .catch(function (e) { isinLoad = null; throw new Error('The fund list needed to match ISINs did not load. Try again.'); });
  return isinLoad;
}
// Dividends and splits (Indian bonus issues are listed as splits): { divs: [{ date, amt }], splits: [{ date, ratio }] }
function fetchEvents(sym) {
  return fetchPrices(YF1 + encodeURIComponent(sym) + '?interval=1mo&range=max&events=div%2Csplit', TTL.history).then(function (d) {
    var res = d && d.chart && d.chart.result && d.chart.result[0]; if (!res) throw new Error('no data for ' + sym);
    var ev = res.events || {}, day = function (t) { return new Date((t + 19800) * 1000).toISOString().slice(0, 10); };
    function list(o, f) { return Object.keys(o || {}).map(function (k) { return f(o[k]); }).sort(function (a, b) { return a.date < b.date ? -1 : 1; }); }
    return { divs: list(ev.dividends, function (x) { return { date: day(x.date), amt: x.amount }; }), splits: mergeSplits(list(ev.splits, function (x) { return { date: day(x.date), ratio: x.numerator / x.denominator }; }), splitsOf(nseStocks, sym), istDateStamp()) };
  });
}
async function pdfText(buf, password) {
  var lib;
  try { lib = await import(PDFJS + 'pdf.min.mjs'); } catch (e) { throw new Error('The PDF reader could not be downloaded. Check your connection and try again.'); }
  lib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs';
  var doc;
  try { doc = await lib.getDocument({ data: buf, password: password || undefined, isEvalSupported: false }).promise; }
  catch (e) {
    if (e && e.name === 'PasswordException') throw new Error(password ? 'That password does not open the PDF.' : 'This PDF has a password: enter it and press Read the file again.');
    throw new Error('This file could not be opened as a PDF.');
  }
  var out = [];
  for (var n = 1; n <= doc.numPages; n++) {
    var tc = await (await doc.getPage(n)).getTextContent(), rows = [];
    tc.items.forEach(function (it) {
      if (!it.str || !it.str.trim() || Math.abs(it.transform[1]) > 0.01) return; // blank, or a slanted watermark
      var y = it.transform[5], r = rows.filter(function (x) { return Math.abs(x.y - y) < 2.5; })[0];
      if (!r) { r = { y: y, it: [] }; rows.push(r); }
      r.it.push({ x: it.transform[4], w: it.width, s: it.str });
    });
    rows.sort(function (a, b) { return b.y - a.y; }).forEach(function (r) {
      var end = null;
      out.push(r.it.sort(function (a, b) { return a.x - b.x; }).map(function (i) { var gap = end != null && i.x - end > 1 ? ' ' : ''; end = i.x + i.w; return gap + i.s; }).join(''));
    });
  }
  doc.destroy();
  return out.join('\n');
}
function hideImport() { impReady = null; $('p-imp-out').style.display = 'none'; $('p-imp-err').style.display = 'none'; $('p-imp-load').style.display = 'none'; }
async function readImport() {
  var file = $('p-imp-file').files[0], load = $('p-imp-load'), err = $('p-imp-err');
  hideImport();
  function fail(m) { load.style.display = 'none'; err.style.display = 'block'; err.textContent = m; }
  if (!file) { fail('Choose a file first.'); return; }
  if (file.size > 20 * 1024 * 1024) { fail('That file is over 20 MB, which is too large for a trade list or statement.'); return; }
  $('p-imp-btn').disabled = true; load.style.display = 'block'; load.textContent = 'Reading ' + file.name + '...';
  try {
    var buf = await file.arrayBuffer(), sig = String.fromCharCode.apply(null, new Uint8Array(buf.slice(0, 5)));
    if (/^PK/.test(sig)) throw new Error('That is an Excel file. Open it, choose Save As, pick CSV, and import the CSV.');
    var list = [], notes = [], text = sig === '%PDF-' ? await pdfText(new Uint8Array(buf), $('p-imp-pass').value) : new TextDecoder().decode(buf);
    var isCas = sig === '%PDF-' || /Opening Unit Balance/i.test(text);
    if (isCas) {
      var schemes = parseCAS(text);
      if (!schemes.length) throw new Error(/summary/i.test(text) ? 'This looks like the summary statement, which has no purchases in it. Ask for the detailed one.' : 'No fund transactions were found in this PDF. It needs to be the detailed Consolidated Account Statement from CAMS or KFintech.');
      var isins = await loadIsins();
      schemes.forEach(function (s) {
        var who = s.name || s.isin || 'A scheme', code = s.isin && isins[s.isin];
        if (!s.trades.length) return;
        if (!code) { notes.push('Left out: ' + who + ' (its ISIN is ' + (s.isin ? 'not in the AMFI list' : 'missing from the statement') + ').'); return; }
        if (s.open > 0) notes.push(who + ': the statement starts with ' + s.open + ' units already held. Ask for a statement from your first purchase, or add those units by hand.');
        else if (!s.ok) notes.push('Check ' + who + ' in folio ' + s.folio + ': the units read do not add up to the closing balance of ' + s.close + '.');
        s.trades.forEach(function (t) { list.push({ sym: String(code), typ: 'mf', name: s.name || null, date: t.date, side: t.side, qty: t.qty, price: t.price }); });
      });
    } else {
      var b = readBrokerRows(parseCSV(text));
      if (b.error) throw new Error(b.error);
      Object.keys(b.skipped).forEach(function (k) { notes.push('Skipped ' + b.skipped[k] + ' ' + k + '.'); });
      var l = await loadListed(), needIsin = b.trades.some(function (t) { return /^INF/.test(t.isin); });
      var r = resolveTrades(b.trades, l ? l.bySym : {}, needIsin ? await loadIsins() : {});
      if (r.unknown.length) notes.push('Left out, not recognised: ' + r.unknown.slice(0, 8).join(', ') + (r.unknown.length > 8 ? ' and ' + (r.unknown.length - 8) + ' more' : '') + '.');
      list = r.txns;
      var syms = list.filter(function (t) { return t.typ === 'stock' || t.typ === 'etf'; }).map(function (t) { return t.sym; }).filter(function (s, i, a) { return a.indexOf(s) === i; }), unchecked = [];
      for (var i = 0; i < syms.length; i++) {
        load.textContent = 'Checking splits and bonus issues: ' + shortSym(syms[i]) + ' (' + (i + 1) + ' of ' + syms.length + ')...';
        try {
          var ev = await fetchEvents(syms[i]), mine = list.filter(function (t) { return t.sym === syms[i]; }), adj = adjustForSplits(mine, ev.splits);
          if (adj.changed) { list = list.filter(function (t) { return t.sym !== syms[i]; }).concat(adj.list); notes.push(shortSym(syms[i]) + ': ' + countOf(adj.changed, 'trade', 'trades') + ' restated for a later split or bonus issue, so the quantity is in today\'s shares.'); }
        } catch (e) { unchecked.push(shortSym(syms[i])); }
      }
      if (unchecked.length) notes.push('Could not check for splits or bonus issues: ' + unchecked.join(', ') + '. If one had any, its older quantities will be too low.');
    }
    if (!list.length) throw new Error('There was nothing to add.' + (notes.length ? ' ' + notes.join(' ') : ''));
    var fresh = newTrades(txns, list), dup = list.length - fresh.length;
    if (dup) notes.unshift(countOf(dup, 'trade is', 'trades are') + ' already in your list and will not be added again.');
    // purchases first on the same day, so a same-day sale finds its shares
    fresh.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.side === b.side ? 0 : a.side === 'buy' ? -1 : 1; });
    var id = nextTxnId(); fresh.forEach(function (t) { t.id = id++; });
    var bad = {}; buildHoldings(txns.concat(fresh)).errors.forEach(function (e) { bad[e.sym] = e.msg; });
    Object.keys(bad).forEach(function (s) {
      var t = fresh.filter(function (x) { return x.sym === s; })[0];
      notes.push('Left out: ' + (t && t.name || shortSym(s)) + ', because ' + bad[s] + '. Its earlier purchases are missing from the file.');
    });
    fresh = fresh.filter(function (t) { return !bad[t.sym]; });
    if (txns.length + fresh.length > 2000) throw new Error('That would pass the limit of 2,000 transactions.');
    load.style.display = 'none';
    showImport(fresh, notes);
  } catch (e) { console.warn('Import failed:', e.message); fail(e.message); }
  finally { $('p-imp-btn').disabled = false; }
}
function showImport(fresh, notes) {
  var by = {}, keys = [];
  fresh.forEach(function (t) { var k = holdingKey(t); if (!by[k]) { by[k] = { t: t, buy: 0, sell: 0, from: t.date, to: t.date }; keys.push(k); } var g = by[k]; g[t.side]++; if (t.date > g.to) g.to = t.date; if (t.date < g.from) g.from = t.date; });
  impReady = fresh.length ? fresh : null;
  $('p-imp-sum').textContent = (fresh.length ? countOf(fresh.length, 'trade', 'trades') + ' in ' + countOf(keys.length, 'holding', 'holdings') + ' ready to add. Nothing is saved until you press Add.' : 'Nothing new to add.') + (notes.length ? '\n' + notes.join('\n') : '');
  $('p-imp-body').innerHTML = keys.map(function (k) { var g = by[k]; return '<tr><td>' + escapeHTML(dispName(g.t, 44)) + '</td><td>' + (g.t.typ === 'mf' ? 'fund' : g.t.typ) + '</td><td>' + g.buy + '</td><td>' + g.sell + '</td><td>' + fmtDay(g.from) + '</td><td>' + fmtDay(g.to) + '</td></tr>'; }).join('');
  $('p-imp-add').style.display = fresh.length ? '' : 'none';
  $('p-imp-out').style.display = 'block';
}
function acceptImport() {
  if (!impReady) return;
  var n = impReady.length;
  txns = txns.concat(sanitizeTxns(impReady));
  hideImport(); $('p-imp').open = false; $('p-imp-file').value = ''; $('p-imp-pass').value = '';
  portChanged(); refreshP(); pMsg('Added ' + countOf(n, 'trade', 'trades') + '. Use Back up to keep a copy in a file.');
}
function delPos(key) {
  var p = port.filter(function (x) { return x.key === key; })[0];
  var n = txns.filter(function (t) { return holdingKey(t) === key; }).length;
  if (!p || !confirm('Remove ' + dispName(p, 60) + ' and its ' + n + ' transaction' + (n === 1 ? '' : 's') + '?')) return;
  txns = txns.filter(function (t) { return holdingKey(t) !== key; });
  pMsg(''); portChanged();
}
function delTxn(id) {
  var rest = txns.filter(function (t) { return t.id !== id; });
  var bad = buildHoldings(rest).errors;
  if (bad.length) { pMsg('Delete the later sale first: without this purchase, for ' + bad[0].sym + ', ' + bad[0].msg + '.'); return; }
  txns = rest; pMsg(''); portChanged();
}
// The risk panel describes the holdings it was run on, so it goes away when they change.
function hideRisk() { $('p-risk').style.display = 'none'; $('p-risk-err').style.display = 'none'; }
function hideStress() { hideExitAll(); var s = $('p-stress'); if (s) { s.style.display = 'none'; $('p-stress-err').style.display = 'none'; } }

var refreshBusy = false;
function refreshP() {
  if (refreshBusy) return;
  refreshBusy = true;
  var list = port.slice(), i = 0;
  function next() {
    if (i >= list.length) { refreshBusy = false; rebuildPort(); renderP(); return; }
    var p = list[i];
    fetchAssetPrice(p, function (q) {
      if (q && q.price > 0) priceCache[p.key] = { price: q.price, dayChg: q.chg, src: q.src, asOf: q.asOf };
      i++; next();
    });
  }
  next();
}

function signedIN(x) { return (x >= 0 ? '+' : '-') + fIN(Math.abs(x)); }
function renderP() {
  // ETFs and bonds saved without a name show it once the exchange list has loaded (tried once)
  if (!listed && !listedForNames && port.some(function (p) { return (p.typ === 'etf' || p.typ === 'bond') && !p.name; })) {
    listedForNames = true; loadListed().then(function (l) { if (l) renderP(); });
  }
  var tbody = $('p-body'); var html = '';
  var tv = 0, tc = 0, dayT = 0, inv = 0, sim = false;
  for (var i = 0; i < port.length; i++) {
    var p = port[i];
    var val = p.price ? p.price * p.qty : null;
    var cT = p.cost * p.qty;
    var pnl = val != null ? val - cT : null;
    var pnlP = val != null ? ((val / cT - 1) * 100) : null;
    var dc = (p.price && p.dayChg != null) ? p.dayChg * p.qty : 0;
    inv += cT;
    // Totals only count positions that have a price, so P&L isn't distorted while
    // quotes are still loading (or if one fails).
    if (val != null) { tv += val; tc += cT; dayT += dc; if (!realPrice(p.src)) sim = true; }
    var up = pnl == null || pnl >= 0;
    var bk = 'b' + (p.typ ? p.typ.charAt(0) : 's');
    var simTag = (p.price && p.src && !realPrice(p.src)) ? ' <span class="src-badge src-sim" title="Live quote unavailable - simulated price">SIM</span>' : '';
    var full = fullName(p);
    var label = p.typ === 'mf' ? '<span title="' + escapeHTML((p.name || '') + ' (AMFI ' + p.sym + ')') + '">' + escapeHTML(dispName(p, 30)) + '</span>'
      : full ? '<span title="' + escapeHTML(full + ' (NSE: ' + shortSym(p.sym) + ')') + '">' + escapeHTML(dispName(p, 30)) + '</span>' : escapeHTML(dispName(p));
    if (p.sym.charAt(0) === '^') label += '<div class="dn" style="font-size:12px;font-weight:550">An index, which nobody can own.<br>Delete this row with the bin.</div>';
    var priceCell = p.price ? fINp(p.price) + simTag + (p.asOf ? '<div style="font-size:12px;color:var(--mut)"' + (p.src === 'close' ? ' title="Last NSE close; no live quote for this security">NSE close ' : '>NAV ') + escapeHTML(p.asOf) + '</div>' : '') : '...';
    html += '<tr><td style="font-weight:700">' + label + '</td><td><span class="bdg ' + bk + '">' + escapeHTML(p.typ === 'mf' ? 'fund' : (p.typ || 'stock')) + '</span></td><td>' + escapeHTML(p.qty) + '</td><td>' + fINp(p.cost) + '</td><td>' + priceCell + '</td><td>' + (val != null ? fIN(val) : '--') + '</td><td class="' + (up ? 'up' : 'dn') + '">' + (pnl != null ? signedIN(pnl) : '--') + '</td><td class="' + (up ? 'up' : 'dn') + '">' + (pnlP != null ? (up ? '+' : '') + f1(pnlP) + '%' : '--') + '</td><td><button class="btn p-remove" style="padding:2px 5px;font-size:13px" data-key="' + escapeHTML(p.key) + '" aria-label="Remove holding"><i class="ti ti-trash" aria-hidden="true"></i></button></td></tr>';
  }
  tbody.innerHTML = html || '<tr><td colspan="9" style="color:var(--mut)">No holdings yet. Add a purchase above.</td></tr>';
  var btns = document.querySelectorAll('.p-remove');
  for (var j = 0; j < btns.length; j++) { btns[j].addEventListener('click', function () { delPos(this.getAttribute('data-key')); }); }
  var pnl = tv - tc, pnlP = tc ? (pnl / tc * 100) : 0, up = pnl >= 0, dup = dayT >= 0;
  $('p-tv').textContent = tv ? fIN(tv) : '₹0';
  var pe = $('p-pnl'); pe.textContent = tc ? signedIN(pnl) : '--'; pe.className = 'kv ' + (up ? 'up' : 'dn');
  $('p-pnlp').textContent = tc ? (up ? '+' : '') + f1(pnlP) + '%' : ''; $('p-pnlp').className = 'ks ' + (up ? 'up' : 'dn');
  var de = $('p-day'); de.textContent = tc ? signedIN(dayT) : '--'; de.className = 'kv ' + (dup ? 'up' : 'dn');
  $('p-cnt').textContent = port.length;
  var re = $('p-real'); re.textContent = txns.some(function (t) { return t.side === 'sell'; }) ? signedIN(realisedTotal) : '--'; re.className = 'kv ' + (realisedTotal >= 0 ? 'up' : 'dn');
  $('p-inv').textContent = inv ? fIN(inv) : '--';
  renderXirr(sim);
  renderTxns();
  renderAlloc();
  dC('p-d');
  var hasPrices = port.filter(function (p) { return p.price; });
  if (hasPrices.length) {
    $('p-cw').style.display = 'block';
    var vals = hasPrices.map(function (p) { return Math.round(p.price * p.qty * 100) / 100; });
    var syms = hasPrices.map(function (p) { return dispName(p, 18); });
    var cols = [C.acc, C.up, C.blue, C.violet, C.dn, C.acc2, C.up2, C.gold];
    CH['p-d'] = new Chart($('p-d').getContext('2d'), { type: 'doughnut', data: { labels: syms, datasets: [{ data: vals, backgroundColor: cols.slice(0, syms.length), borderWidth: 1, borderColor: fade(C.mut, 0.15) }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, position: 'right', labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 5 } } } } });
  } else { $('p-cw').style.display = 'none'; }
}

// ---------- ALLOCATION BY ASSET CLASS ----------
// A holding's class comes from its category in the fund or exchange list (assetClass in lib.js),
// so the lists are loaded once when a holding needs them.
var AC_COLOURS = { 'Equity': 'var(--saf)', 'Debt': 'var(--blue)', 'Gold and silver': 'var(--gold)', 'Cash': 'var(--up)', 'Hybrid': 'var(--violet)', 'Not classified': 'var(--mut)' };
var fundCats = null, catsTried = false;
function assetCat(p) {
  if (p.typ === 'mf') {
    if (!fundList) return '';
    if (!fundCats) { fundCats = {}; fundList.forEach(function (f) { fundCats[f.code] = f.cat; }); }
    return fundCats[p.sym] || '';
  }
  return listed && listed.bySym[p.sym] ? listed.bySym[p.sym].cat : '';
}
function classOf(p) { return assetClass({ typ: p.typ, sym: p.sym, name: fullName(p), cat: assetCat(p) }); }
function currentAllocation() {
  return assetAllocation(port.filter(function (p) { return p.price > 0; }).map(function (p) {
    return { cls: classOf(p), name: dispName(p, 32), value: p.price * p.qty, key: p.key };
  }));
}
function renderAlloc() {
  var needFunds = !fundList && port.some(function (p) { return p.typ === 'mf'; });
  var needListed = !listed && port.some(function (p) { return p.typ !== 'mf'; });
  if ((needFunds || needListed) && !catsTried) {
    catsTried = true;
    Promise.all([needFunds ? loadFundList() : null, needListed ? loadListed() : null]).then(renderAlloc);
    return;
  }
  var g = currentAllocation(), box = $('p-ac');
  box.style.display = g.length ? 'block' : 'none';
  if (!g.length) return;
  $('p-ac-bar').innerHTML = g.map(function (x) { return '<span style="flex:' + x.pct.toFixed(3) + ' 0 0;background:' + AC_COLOURS[x.cls] + '" title="' + x.cls + ' ' + f1(x.pct) + '%"></span>'; }).join('');
  $('p-ac-bar').setAttribute('aria-label', 'Portfolio split: ' + g.map(function (x) { return x.cls + ' ' + f1(x.pct) + '%'; }).join(', '));
  $('p-ac-rows').innerHTML = g.map(function (x) {
    return '<div class="ac-row"><i style="background:' + AC_COLOURS[x.cls] + '"></i><span>' + x.cls + '</span><b>' + f1(x.pct) + '%</b><span class="v">' + fIN(x.value) + '</span><span class="who">'
      + escapeHTML(x.items.slice(0, 4).map(function (i) { return i.name; }).join(', ') + (x.items.length > 4 ? ' and ' + (x.items.length - 4) + ' more' : '')) + '</span></div>';
  }).join('');
  var has = {}, notes = [], unpriced = port.filter(function (p) { return !(p.price > 0); }).length;
  g.forEach(function (x) { has[x.cls] = true; });
  if (has.Cash) notes.push('Cash is money that matures within a year: overnight, liquid and money market funds, and T-bills.');
  if (has.Hybrid) notes.push('Hybrid funds mix shares, bonds and sometimes gold; the split inside each fund isn\'t available here.');
  if (has['Not classified']) notes.push('Not classified means the lists don\'t say what the holding invests in.');
  if (port.some(function (p) { return p.price > 0 && !realPrice(p.src); })) notes.push('Some prices are simulated right now (marked SIM above), so this split is approximate.');
  if (unpriced) notes.push(unpriced + ' holding' + (unpriced === 1 ? ' has' : 's have') + ' no price yet and ' + (unpriced === 1 ? 'is' : 'are') + ' left out.');
  $('p-ac-note').textContent = notes.join(' ');
  renderRebalance();
}

// ---------- REBALANCING ----------
// Targets are the visitor's own numbers, kept in this browser; none are suggested.
var rbTargets = {}, RB_CLASSES = ['Equity', 'Debt', 'Gold and silver', 'Cash', 'Hybrid'];
function buildRebalance() {
  $('p-rb-in').innerHTML = RB_CLASSES.map(function (c, i) { return '<label class="fl" style="flex:1 1 95px">' + c + ', %<input type="number" min="0" max="100" step="any" id="p-rb-' + i + '" value="' + (rbTargets[c] != null ? rbTargets[c] : '') + '"/></label>'; }).join('')
    + '<label class="fl" style="flex:1 1 130px">New money to add, Rs<input type="number" min="0" step="any" id="p-rb-new" placeholder="0"/></label>';
  $('p-rb-in').querySelectorAll('input').forEach(function (e) { e.addEventListener('input', function () {
    RB_CLASSES.forEach(function (c, i) { var v = parseFloat($('p-rb-' + i).value); if (v >= 0 && v <= 100) rbTargets[c] = v; else delete rbTargets[c]; });
    saveStored(STORE_KEYS.targets, rbTargets); renderRebalance();
  }); });
}
function renderRebalance() {
  var msg = $('p-rb-msg'), out = $('p-rb-out'); if (!$('p-rb-new')) return;
  var sum = RB_CLASSES.reduce(function (s, c) { return s + (rbTargets[c] || 0); }, 0), fresh = parseFloat($('p-rb-new').value) || 0;
  out.style.display = 'none';
  if (!sum) { msg.textContent = 'Enter the mix you want. The percentages must add up to 100.'; return; }
  if (Math.abs(sum - 100) > 0.01) { msg.textContent = 'These add up to ' + round6(sum) + '%. ' + (sum < 100 ? round6(100 - sum) + '% is still to be placed.' : 'Take off ' + round6(sum - 100) + '%.'); return; }
  if (port.some(function (p) { return !(p.price > 0); })) { msg.textContent = 'Waiting for prices. Press Refresh if this stays.'; return; }
  if (port.some(function (p) { return !realPrice(p.src); })) { msg.textContent = 'Some prices are simulated right now (marked SIM above), so the amounts would be wrong. Press Refresh in a minute.'; return; }
  var vals = {}, unknown = 0; currentAllocation().forEach(function (g) { if (g.cls === 'Not classified') unknown = g.value; else vals[g.cls] = g.value; });
  var r = rebalance(vals, rbTargets, fresh); if (!r) { msg.textContent = 'Add a holding or some new money first.'; return; }
  var off = Math.max.apply(null, r.rows.map(function (x) { return Math.abs(x.now - x.target); }));
  $('p-rb-h').textContent = fresh > 0 ? 'Using only the ' + fIN(fresh) : 'Using only new money';
  $('p-rb-body').innerHTML = r.rows.map(function (x) {
    var c = Math.abs(x.change) < 1 ? 'nothing' : (x.change > 0 ? 'buy ' : 'sell ') + fIN(Math.round(Math.abs(x.change)));
    return '<tr><td>' + x.cls + '</td><td>' + f1(x.now) + '%</td><td>' + round6(x.target) + '%</td><td class="' + (Math.abs(x.change) < 1 ? '' : x.change > 0 ? 'up' : 'dn') + '">' + c + '</td><td>' + (fresh > 0 ? (x.add >= 1 ? 'buy ' + fIN(Math.round(x.add)) : 'nothing') + ', then ' + f1(x.after) + '%' : 'enter an amount above') + '</td></tr>';
  }).join('');
  out.style.display = 'block';
  msg.textContent = (off < 0.05 ? 'You are on target.' : 'The largest gap is ' + f1(off) + ' percentage points.') + (r.sells >= 1 ? ' Selling can bring capital gains tax and exit loads: the Tax view shows which units are long term. Adding new money avoids that.' : '')
    + (unknown ? ' ' + fIN(unknown) + ' in holdings that could not be classified is left out.' : '') + ' This is arithmetic on the mix you typed, not advice on what mix to hold.';
}

// Loads whichever lists the holdings need, so their categories and names are known.
function loadLists() {
  return Promise.all([txns.some(function (t) { return t.typ === 'mf'; }) ? loadFundList() : null, loadListed()]);
}

// ---------- FUNDS VS INDEX ----------
var fviBusy = false, fviSeq = 0;
function hideFvi() { fviSeq++; fviBusy = false; $('p-fvi').style.display = 'none'; $('p-fvi-err').style.display = 'none'; $('p-fvi-load').style.display = 'none'; }
function mfHistory(code) { return new Promise(function (res) { fetchMfHistory(code, function (h) { res(h); }); }); }
async function doFvi() {
  if (fviBusy) return;
  hideFvi();
  var err = $('p-fvi-err'), load = $('p-fvi-load'), seq = fviSeq, mine = port.filter(function (p) { return p.typ === 'mf'; });
  function fail(m) { load.style.display = 'none'; err.style.display = 'block'; err.textContent = m; fviBusy = false; }
  if (!mine.length) { fail('This compares mutual funds, and your portfolio has none yet.'); return; }
  if (!LIVE_MODE) { fail('Fund NAVs are only loaded in live mode: switch it on first.'); return; }
  fviBusy = true; load.style.display = 'block'; load.textContent = 'Loading NAVs...';
  await loadFundList();
  var rows = [], idx = {}, none = [], payout = [];
  for (var i = 0; i < mine.length; i++) {
    var p = mine[i], cat = assetCat(p), b = FUND_BENCHMARKS.filter(function (x) { return x.match.test(cat); })[0];
    if (!b) { none.push(dispName(p, 34)); continue; }
    if (/idcw|dividend(?! yield)|income distribution/i.test(p.name || '')) { payout.push(dispName(p, 34)); continue; }
    load.textContent = 'Loading NAVs: ' + dispName(p, 30) + ' (' + (i + 1) + ' of ' + mine.length + ')...';
    if (!idx[b.code]) idx[b.code] = await mfHistory(b.code);
    var h = await mfHistory(p.sym);
    if (seq !== fviSeq) return;
    rows.push({ p: p, b: b, r: fundVsIndex(h, idx[b.code]) });
  }
  if (seq !== fviSeq) return;
  fviBusy = false; load.style.display = 'none';
  if (!rows.length) { fail('None of your funds can be compared fairly with one index: ' + none.concat(payout).join(', ') + '. Index, debt, hybrid and payout (IDCW) funds are left out.'); return; }
  function cell(v) {
    if (!v) return '<td style="color:var(--mut)">too new</td>';
    var d = (v[0] - v[1]) * 100;
    return '<td><span class="' + (d >= 0 ? 'up' : 'dn') + '">' + pct(v[0]) + '</span><div style="font-size:12px;color:var(--mut)">index ' + pct(v[1]) + '</div></td>';
  }
  $('p-fvi-body').innerHTML = rows.map(function (x) {
    var who = '<tr><td>' + escapeHTML(dispName(x.p, 36)) + '</td><td>' + x.b.name + '</td>';
    if (!x.r) return who + '<td colspan="4" style="color:var(--mut)">NAVs did not load; try again in a minute</td></tr>';
    return who + cell(x.r.years[1]) + cell(x.r.years[3]) + cell(x.r.years[5]) + '<td>' + (x.r.periods ? Math.round(x.r.wins / x.r.periods * 100) + '% of ' + x.r.periods : '--') + '</td></tr>';
  }).join('');
  $('p-fvi-note').textContent = 'The index column uses a real index fund (direct plan), so its costs and dividends are counted, as they are for your fund: UTI Nifty 50, and Motilal Oswal\'s Nifty Midcap 150, Smallcap 250 and Nifty 500 funds. The last column looks at every one-year period starting a month apart since both funds existed; these overlap, so they are not independent wins. Sector funds are compared with the whole market. '
    + (none.length ? 'Not compared, as no single share index suits them: ' + none.join(', ') + '. ' : '') + (payout.length ? 'Not compared, as payouts lower the NAV: ' + payout.join(', ') + '. ' : '') + 'Past returns do not tell you which will lead next.';
  $('p-fvi').style.display = 'block';
}

// ---------- BOND YIELDS ----------
function hideBonds() { $('p-bond').style.display = 'none'; $('p-bond-err').style.display = 'none'; }
function bondFigures(f) {
  var coupon = f.cat === 'T-Bill' ? 0 : couponRate(f.name);
  if (!f.maturity || !f.close || coupon == null) return null;
  return bondMaths(f.close, coupon, f.maturity, new Date(Date.parse(f.date) + 86400000).toISOString().slice(0, 10)); // trades settle the next day
}
function doBonds() {
  hideBonds();
  loadListed().then(function (l) {
    if (!l) { $('p-bond-err').textContent = 'The bond list did not load. Try again.'; $('p-bond-err').style.display = 'block'; return; }
    var today = istDateStamp(), mine = port.filter(function (p) { return p.typ === 'bond'; });
    $('p-bond').style.display = 'block'; $('p-bond-mine').style.display = mine.length ? '' : 'none';
    $('p-bond-body').innerHTML = mine.map(function (p) {
      var f = l.bySym[p.sym], m = f && bondFigures(f), who = '<tr><td>' + escapeHTML(dispName(p, 34)) + '</td>';
      if (!m) return who + '<td colspan="6" style="color:var(--mut)">' + (/^SGB/.test(p.sym) ? 'Gold bonds follow the gold price, so they have no yield to maturity' : 'No maturity date or NSE price available') + '</td></tr>';
      return who + '<td>' + fmtDay(f.maturity) + '</td><td>' + f2(f.close) + '<div style="font-size:12px;color:var(--mut)">' + fmtDay(f.date) + '</div></td><td>' + f2(m.accrued) + '</td><td><b>' + pct(m.ytm, 2) + '</b></td><td>' + f1(m.duration) + ' years</td><td class="dn">-' + f1(m.modified) + '%, ' + fIN(Math.round(p.qty * f.close * m.modified / 100)) + '</td></tr>';
    }).join('');
    var sets = { 'G-Sec': [], 'State loan (SDL)': [], 'T-Bill': [] }, thin = 0, latest = '';
    Object.keys(l.bySym).forEach(function (k) {
      var f = l.bySym[k]; if (!sets[f.cat]) return;
      if (f.date > latest) latest = f.date;
      // a price from a handful of units is often far off the market: ask for Rs 5 lakh of trading in the period
      if (f.rank < 0.05) { thin++; return; }
      // in the last month a few paise swing the yield by whole percentage points
      var m = bondFigures(f); if (m && daysBetween(today, f.maturity) > 30) sets[f.cat].push({ x: Math.round(daysBetween(today, f.maturity) / 36.5) / 10, y: m.ytm * 100, f: f });
    });
    var ys = sets['G-Sec'].map(function (d) { return d.y; }).sort(function (a, b) { return a - b; }), mid = percentile(ys, 0.5);
    if (mid != null) Object.keys(sets).forEach(function (k) { sets[k] = sets[k].filter(function (d) { var fine = Math.abs(d.y - mid) <= 2.5; if (!fine) thin++; return fine; }); });
    var held = {}; mine.forEach(function (p) { held[p.sym] = 1; });
    var COL = { 'G-Sec': C.blue, 'State loan (SDL)': C.acc, 'T-Bill': C.up };
    dC('p-bond-c');
    CH['p-bond-c'] = new Chart($('p-bond-c').getContext('2d'), { type: 'scatter', data: { datasets: Object.keys(sets).map(function (k) { return { label: k, data: sets[k], backgroundColor: COL[k], pointRadius: sets[k].map(function (d) { return held[d.f.code] ? 7 : 3.5; }), pointHoverRadius: 8 }; }) },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } }, tooltip: { callbacks: { label: function (it) { return it.raw.f.name + ': ' + it.raw.y.toFixed(2) + '%, ₹' + f2(it.raw.f.close) + ' on ' + fmtDay(it.raw.f.date); } } } },
        scales: { x: { title: { display: true, text: 'Years to maturity', color: C.mut, font: { size: 11 } }, grid: { display: false }, ticks: { color: C.mut, font: { size: 11 } } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return v.toFixed(1) + '%'; } } } } } });
    $('p-bond-note').textContent = 'Yield to maturity is the yearly return if you buy at this price and hold to the end, with each interest payment reinvested at the same rate. NSE prices for these bonds include the interest built up since the last payment, and the yield allows for that. Duration is roughly how long your money is tied up; the last column is about how much the price falls if market yields rise by 1 percentage point. '
      + 'The chart shows bonds with at least ₹5 lakh traded in NSE\'s last ten sessions, up to ' + fmtDay(latest) + (thin ? '; ' + thin + ' are left out because they trade too little for a reliable price' : '') + '. ' + (mine.length ? 'Yours are the larger dots, if they traded enough. ' : '') + 'Before tax and brokerage.';
  });
}

// ---------- TAX VIEW ----------
function hideTax() { $('p-tax').style.display = 'none'; $('p-tax-err').style.display = 'none'; }
function doTax() {
  hideTax(); hideIncome();
  if (!txns.length) { $('p-tax-err').textContent = 'Add at least one purchase first.'; $('p-tax-err').style.display = 'block'; return; }
  loadLists().then(function () {
    var years = {}; years[finYear(istDateStamp())] = 1;
    txns.forEach(function (t) { if (t.side === 'sell' && t.date) years[finYear(t.date)] = 1; });
    $('p-tax-fy').innerHTML = Object.keys(years).sort().reverse().map(function (y) { return '<option value="' + y + '">' + fyName(+y) + '</option>'; }).join('');
    renderTax(); $('p-tax').style.display = 'block';
  });
}
function renderTax() {
  var fy = +$('p-tax-fy').value, lots = gainLots(txns), today = istDateStamp(), R = TAX_RULES;
  function kind(l) { return taxKind({ typ: l.typ, cat: assetCat(l), cls: classOf(l) }); }
  function term(l, k, end) { return gainTerm(k, l.buy, end, l.typ === 'etf'); }
  var LABEL = { short: 'Equity, short term', long: 'long', slab: 'Added to income' };
  function bucket(k, t) { return t == null ? 'unsure' : t === 'long' ? (k === 'equity' ? 'longEq' : 'longOther') : t; }
  var b = { short: 0, slab: 0, longEq: 0, longOther: 0, unsure: 0 }, old = false, sgb = false;
  var rows = lots.sold.filter(function (l) { return l.sell && finYear(l.sell) === fy; }).map(function (l) {
    var k = kind(l), t = term(l, k, l.sell), bk = bucket(k, t);
    b[bk] += l.gain;
    if (k === 'equity' && l.buy && l.buy < '2018-02-01') old = true;
    if (/^SGB/.test(l.sym)) sgb = true;
    return { l: l, as: bk === 'unsure' ? (l.buy ? 'Not worked out' : 'No purchase date') : bk === 'longEq' ? 'Equity, long term' : bk === 'longOther' ? 'Other, long term' : LABEL[t] };
  }).sort(function (x, y) { return x.l.sell < y.l.sell ? 1 : -1; });
  function put(id, v) { var e = $(id); e.textContent = v ? signedIN(v) : '₹0'; e.className = 'kv ' + (v > 0 ? 'up' : v < 0 ? 'dn' : ''); }
  put('p-tax-s', b.short); put('p-tax-l', b.longEq); put('p-tax-o', b.longOther); put('p-tax-i', b.slab);
  var known = fy >= R.from && fy <= R.to, e = taxEstimate(b, R), msg;
  $('p-tax-sn').textContent = known ? 'taxed at ' + R.equityShort + '%' : ''; $('p-tax-on').textContent = known ? 'taxed at ' + R.long + '%' : '';
  $('p-tax-ln').textContent = known ? R.long + '% above ' + fIN(R.equityExempt) + ' a year' : '';
  if (!known) msg = 'The rates here are for sales from ' + fyName(R.from) + ' to ' + fyName(R.to) + ', so only the gains are shown for ' + fyName(fy) + '.';
  else {
    msg = 'Estimated tax on these sales: ' + fIN(Math.round(e.tax)) + ', before cess and surcharge' + (e.slab > 0 ? ', plus tax at your slab rate on ' + fIN(e.slab) : '') + '. '
      + 'Used ' + fIN(e.exemptUsed) + ' of the ' + fIN(R.equityExempt) + ' yearly exemption for long-term equity gains.'
      + (e.lossLeft < -0.5 ? ' A loss of ' + fIN(-e.lossLeft) + ' is left after setting it against gains; it can be carried forward if you file on time.' : '');
  }
  if (b.unsure) msg += ' ' + signedIN(b.unsure) + ' is not in the estimate (marked "Not worked out" or "No purchase date" below).';
  $('p-tax-est').textContent = msg;
  $('p-tax-body').innerHTML = rows.length ? rows.map(function (r) {
    return '<tr><td>' + fmtDay(r.l.sell) + '</td><td>' + escapeHTML(dispName(r.l, 30)) + '</td><td>' + round6(r.l.qty) + '</td><td>' + (r.l.buy ? fmtDay(r.l.buy) : 'no date') + '</td><td class="' + (r.l.gain >= 0 ? 'up' : 'dn') + '">' + signedIN(r.l.gain) + '</td><td>' + r.as + '</td></tr>';
  }).join('') : '<tr><td colspan="6" style="color:var(--mut)">No sales in ' + fyName(fy) + '.</td></tr>';
  var openBy = {}, px = {}; port.forEach(function (p) { px[p.key] = realPrice(p.src) ? p.price : null; }); // never a gain from a simulated price
  lots.open.forEach(function (l) {
    var o = openBy[l.key] = openBy[l.key] || { l: l, s: 0, g: 0, next: null, nq: 0, k: kind(l) }, t = term(l, o.k, today), gain = px[l.key] ? l.qty * (px[l.key] - l.buyPx) : null;
    if (gain == null || t == null) { o.no = gain == null ? 'no live price right now' : o.k === 'unsure' ? 'depends on the fund\'s mix' : 'no purchase date'; return; }
    if (t === 'long') o.g += gain; else o.s += gain;
    if (t !== 'long' && o.k !== 'tbill' && !(o.k === 'debt' && l.buy >= '2023-04-01')) {
      var months = o.k === 'unlisted' || (o.k === 'debt' && l.typ !== 'etf') ? 24 : 12, d = new Date(Date.parse(addMonths(l.buy, months)) + 86400000).toISOString().slice(0, 10);
      if (!o.next || d < o.next) { o.next = d; o.nq = l.qty; } else if (d === o.next) o.nq += l.qty;
    }
  });
  function cell(v) { return Math.abs(v) < 0.005 ? '<td style="color:var(--mut)">--</td>' : '<td class="' + (v >= 0 ? 'up' : 'dn') + '">' + signedIN(v) + '</td>'; }
  $('p-tax-open').innerHTML = Object.keys(openBy).map(function (k) {
    var o = openBy[k], who = '<tr><td>' + escapeHTML(dispName(o.l, 34)) + '</td>';
    if (o.no) return who + '<td colspan="3" style="color:var(--mut)">Not worked out: ' + o.no + '</td></tr>';
    return who + cell(o.s) + cell(o.g) + '<td>' + (o.next ? fmtDay(o.next) + ' (' + round6(o.nq) + ')' : o.k === 'debt' && o.s ? 'never: always at your slab rate' : o.k === 'tbill' ? 'never' : 'all long term') + '</td></tr>';
  }).join('') || '<tr><td colspan="4" style="color:var(--mut)">Nothing held.</td></tr>';
  $('p-tax-note').textContent = 'Sales are matched to your earliest purchases first. For funds, the law does this folio by folio, so your statement can differ if you hold one fund in several folios. '
    + 'Rules checked on ' + fmtDay(R.checked) + ' for ' + fyName(R.from) + ' and ' + fyName(R.to) + '. '
    + (old ? 'Shares and equity funds bought before 1 Feb 2018 can use their 31 Jan 2018 price as cost, which is not done here, so that gain may be overstated. ' : '')
    + (txns.some(function (t) { return /balanced advantage|equity savings/i.test(assetCat(t)); }) ? 'Balanced advantage and equity savings funds are treated as equity funds, as most are; the fund\'s own tax note is the final word. ' : '')
    + (sgb ? 'Gold bonds held from original issue to maturity by an individual are tax-free; the gain shown here assumes they were sold or bought on the exchange. ' : '')
    + 'An estimate for learning, not tax advice: check with your broker\'s tax report or a chartered accountant before filing.';
}

// ---------- DIVIDENDS AND INTEREST ----------
var incomeBusy = false, incomeSeq = 0;
function hideIncome() { incomeSeq++; incomeBusy = false; $('p-inc').style.display = 'none'; $('p-inc-err').style.display = 'none'; $('p-inc-load').style.display = 'none'; }
// Every dividend and half-yearly interest payment on what was held, since it was bought. say(text)
// shows progress; null if wanted() turns false meanwhile. Returns { rows: [{ a: a trade, key, pays:
// [{ date, amt }], next: interest in the coming 12 months }], failed, undated, funds, idcw, sgb }.
async function loadPays(say, wanted) {
  await loadLists();
  var o = { rows: [], failed: [], undated: [], funds: 0, idcw: 0, sgb: 0 }, seen = {}, today = istDateStamp();
  var all = txns.filter(function (t) { var k = holdingKey(t); if (seen[k]) return false; return (seen[k] = 1); });
  for (var i = 0; i < all.length; i++) {
    var a = all[i], key = holdingKey(a), pays = [], next = 0;
    if (txns.some(function (t) { return holdingKey(t) === key && !t.date; })) { o.undated.push(dispName(a, 24)); continue; }
    if (a.typ === 'mf') { if (/idcw|dividend|income distribution/i.test(a.name || '')) o.idcw++; else o.funds++; continue; }
    if (a.typ === 'bond') {
      var b = listed && listed.bySym[a.sym], rate = b && couponRate(b.name);
      if (/^SGB/.test(a.sym)) { o.sgb++; continue; }
      if (b && b.cat === 'T-Bill') continue;
      if (!b || !rate || !b.maturity) { o.failed.push(dispName(a, 24)); continue; }
      var first = txns.filter(function (t) { return holdingKey(t) === key; }).map(function (t) { return t.date; }).sort()[0];
      couponDates(b.maturity, first, today).forEach(function (d) { var q = qtyBefore(txns, key, d); if (q > 0) pays.push({ date: d, amt: q * rate / 2 }); });
      var held = qtyBefore(txns, key, '9999-12-31');
      next = couponDates(b.maturity, today, addMonths(today, 12)).length * held * rate / 2;
    } else {
      say('Loading dividends: ' + dispName(a, 30) + ' (' + (i + 1) + ' of ' + all.length + ')...');
      try { (await fetchEvents(a.sym)).divs.forEach(function (d) { var q = d.date <= today ? qtyBefore(txns, key, d.date) : 0; if (q > 0) pays.push({ date: d.date, amt: q * d.amt }); }); }
      catch (e) { o.failed.push(dispName(a, 24)); continue; }
    }
    if (!wanted()) return null;
    o.rows.push({ a: a, key: key, pays: pays, next: next });
  }
  return wanted() ? o : null;
}
async function doIncome() {
  if (incomeBusy) return;
  hideTax(); hideIncome();
  var err = $('p-inc-err'), load = $('p-inc-load'), seq = incomeSeq;
  if (!txns.length) { err.textContent = 'Add at least one purchase first.'; err.style.display = 'block'; return; }
  if (!LIVE_MODE) { err.textContent = 'Dividends are only loaded in live mode: switch it on first.'; err.style.display = 'block'; return; }
  incomeBusy = true; load.style.display = 'block'; load.textContent = 'Loading dividends...';
  var got = await loadPays(function (m) { load.textContent = m; }, function () { return seq === incomeSeq; });
  if (!got) return;
  var rows = got.rows, failed = got.failed, undated = got.undated, funds = got.funds, idcw = got.idcw, sgb = got.sgb, notes = [], today = istDateStamp();
  incomeBusy = false; load.style.display = 'none';
  var fy = finYear(today), years = {}, cost = {}; port.forEach(function (p) { cost[p.key] = p.invested; });
  function sum(p, f) { return p.reduce(function (s, x) { return f(x) ? s + x.amt : s; }, 0); }
  function inYear(y) { return function (x) { return finYear(x.date) === y; }; }
  rows.forEach(function (r) {
    r.now = sum(r.pays, inYear(fy)); r.last = sum(r.pays, inYear(fy - 1)); r.all = sum(r.pays, function () { return true; });
    r.ttm = sum(r.pays, function (x) { return x.date > addMonths(today, -12); });
    r.pays.forEach(function (x) { var y = years[finYear(x.date)] = years[finYear(x.date)] || { div: 0, int: 0 }; y[r.a.typ === 'bond' ? 'int' : 'div'] += x.amt; });
  });
  function tot(k) { return rows.reduce(function (s, r) { return s + r[k]; }, 0); }
  $('p-inc-k0').textContent = fyName(fy) + ' so far'; $('p-inc-v0').textContent = fIN(tot('now'));
  $('p-inc-k1').textContent = fyName(fy - 1); $('p-inc-v1').textContent = fIN(tot('last')); $('p-inc-v2').textContent = fIN(tot('next'));
  var ys = Object.keys(years).map(Number).sort(), lab = []; for (var y = ys.length ? ys[0] : fy; y <= fy; y++) lab.push(y);
  dC('p-inc-c');
  $('p-inc').style.display = 'block';
  CH['p-inc-c'] = new Chart($('p-inc-c').getContext('2d'), { type: 'bar', data: { labels: lab.map(fyName), datasets: [
    { label: 'Dividends', data: lab.map(function (y) { return years[y] ? r2(years[y].div) : 0; }), backgroundColor: C.acc, maxBarThickness: 46 },
    { label: 'Bond interest', data: lab.map(function (y) { return years[y] ? r2(years[y].int) : 0; }), backgroundColor: C.blue, maxBarThickness: 46 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } }, tooltip: { callbacks: { label: function (it) { return it.dataset.label + ': ' + fIN(it.raw); } } } }, scales: { x: { stacked: true, grid: { display: false }, ticks: { color: C.mut, font: { size: 11 } } }, y: { stacked: true, grid: { color: fade(C.mut, 0.1) }, ticks: { maxTicksLimit: 5, color: C.mut, font: { size: 11 }, callback: function (v) { return fIN(v); } } } } } });
  rows.sort(function (x, y) { return y.ttm - x.ttm || y.all - x.all; });
  $('p-inc-body').innerHTML = rows.map(function (r) {
    var l = r.pays[r.pays.length - 1];
    return '<tr><td>' + escapeHTML(dispName(r.a, 30)) + '</td><td>' + (r.now ? fIN(r.now) : '--') + '</td><td>' + (r.last ? fIN(r.last) : '--') + '</td><td>' + (r.all ? fIN(r.all) : '--') + '</td><td>' + (r.ttm && cost[r.key] ? f1(r.ttm / cost[r.key] * 100) + '%' : '--') + '</td><td>' + (l ? fIN(l.amt) + ', ' + fmtDay(l.date) : 'none yet') + '</td></tr>';
  }).join('') || '<tr><td colspan="6" style="color:var(--mut)">No shares, ETFs or bonds with income found.</td></tr>';
  if (failed.length) notes.push('Could not work out: ' + failed.join(', ') + '.');
  if (undated.length) notes.push('Left out because a trade has no date: ' + undated.join(', ') + '.');
  if (funds) notes.push('Growth-plan funds pay nothing out; their income is already in the NAV.');
  if (idcw) notes.push('Payouts from IDCW funds are not in the free data, so ' + (idcw === 1 ? 'one fund is' : idcw + ' funds are') + ' left out.');
  if (sgb) notes.push('Gold bond interest is 2.5% a year on the issue price, which is not in the free data, so ' + (sgb === 1 ? 'one gold bond is' : sgb + ' gold bonds are') + ' left out.');
  $('p-inc-note').textContent = 'Dividends are counted on the ex-dividend date for the shares you held the day before, and reach your bank some weeks later. Bond interest is counted on its due date. Amounts are before tax and TDS; both are taxed at your slab rate. ' + notes.join(' ');
}

// ---------- WHAT DID I REALLY EARN? ----------
// The return in four steps: before anything, after trading costs, after tax, after inflation
// (reallyEarned in lib.js). Prices rose by India's CPI (data/cpi.json).
var realBusy = false, realSeq = 0, realGot = null, REAL_KEY = 'finterm.real.v1';
function hideReal() { realSeq++; realBusy = false; realGot = null; ['p-net', 'p-net-err', 'p-net-load'].forEach(function (id) { $(id).style.display = 'none'; }); }
async function doReal() {
  if (realBusy) return;
  hideReal();
  var seq = realSeq, load = $('p-net-load'), cf = portfolioCashflows(txns, port, istDateStamp());
  function fail(m) { realBusy = false; load.style.display = 'none'; $('p-net-err').textContent = m; $('p-net-err').style.display = 'block'; }
  if (!txns.length) { fail('Add at least one purchase first.'); return; }
  if (!LIVE_MODE || port.some(function (p) { return p.price > 0 && !realPrice(p.src); })) { fail('This needs real prices: switch live mode on and press Refresh first.'); return; }
  if (!cf.flows) { fail(cf.reason === 'undated' ? 'This needs a date on every trade. Older entries have none: remove them under Transactions and add them again with their dates.' : 'Some holdings have no price yet. Press Refresh, then try again.'); return; }
  realBusy = true; load.style.display = 'block'; load.textContent = 'Loading dividends and inflation...';
  var got = await loadPays(function (m) { load.textContent = m; }, function () { return seq === realSeq; });
  if (!got) return;
  got.cpi = await loadFile('cpi', function () {});
  if (seq !== realSeq) return;
  realBusy = false; load.style.display = 'none'; realGot = got;
  try { var s = JSON.parse(localStorage.getItem(REAL_KEY)); if (s) { $('p-net-slab').value = s.slab; $('p-net-brk').value = s.brk; } } catch (e) {}
  renderReal(); $('p-net').style.display = 'block';
}
function renderReal() {
  var got = realGot; if (!got) return;
  var slab = +$('p-net-slab').value / 100, brk = Math.min(5, Math.max(0, parseFloat($('p-net-brk').value) || 0)) / 100, kinds = {}, C = TRADE_COSTS;
  function bucket(l, end) {
    var k = kinds[l.key] = kinds[l.key] || taxKind({ typ: l.typ, cat: assetCat(l), cls: classOf(l) }), t = gainTerm(k, l.buy, end, l.typ === 'etf');
    return t == null ? 'unsure' : t === 'long' ? (k === 'equity' ? 'longEq' : 'longOther') : t;
  }
  var pays = [].concat.apply([], got.rows.map(function (r) { return r.pays; }));
  var r = reallyEarned({ txns: txns, holdings: port, pays: pays, cost: function (typ, side, amt) { return tradeCost(C, typ, side, amt, brk); }, bucket: bucket, rules: TAX_RULES, slab: slab, cpi: got.cpi, today: istDateStamp() });
  if (!r.steps) return;
  // under a year, a yearly rate says little: show the plain return on the money put in
  var yearly = r.years >= 1, st = r.steps, max = Math.max.apply(null, st.map(function (s) { return s ? Math.abs(s.gain) : 0; })) || 1;
  function rate(s) { return yearly ? (s.rate == null ? '--' : pctOf(s.rate, true) + ' a year') : pctOf(s.gain / r.put, true); }
  var WHAT = ['Before anything', 'After trading costs', 'After tax too', 'After inflation too'], LESS = [r.income > 0.5 ? 'the change in price, and ' + fIN(Math.round(r.income)) + ' of dividends and interest' : 'the change in price', fIN(Math.round(r.costs)) + ' of charges, with selling everything today', r.tax >= 0 ? fIN(Math.round(r.tax)) + ' of tax, if you sold everything today' : fIN(-r.tax) + ' less tax elsewhere', r.inflation == null ? 'in today\'s money' : 'prices rose ' + f1(r.inflation * 100) + '% a year'];
  $('p-net-body').innerHTML = st.map(function (s, i) {
    if (!s) return '<div class="ern"><div class="ern-t"><b>' + WHAT[i] + '</b><span>The inflation figures ' + (got.cpi ? 'start in ' + monthName(Object.keys(got.cpi.index)[0] + '-01') + ', after your first trade' : 'did not load') + '.</span></div></div>';
    return '<div class="ern"><div class="ern-t"><b>' + WHAT[i] + '</b><span>' + LESS[i] + '</span></div><div class="ern-b"><i class="' + (s.gain >= 0 ? 'up-sw' : 'dn-sw') + '" style="width:' + Math.max(1, Math.abs(s.gain) / max * 100).toFixed(1) + '%"></i></div><div class="ern-v"><b class="' + (s.gain >= 0 ? 'up' : 'dn') + '">' + rate(s) + '</b><span>' + signedIN(Math.round(s.gain)) + '</span></div></div>';
  }).join('');
  var a = st[0], z = st[3], sum;
  if (!z) sum = '';
  else if (a.gain > 0 && z.gain > 0) sum = 'Of every ₹100 you gained, about ₹' + Math.round(z.gain / a.gain * 100) + ' is left after costs, tax and inflation.';
  else if (a.gain > 0) sum = 'Your holdings gained ' + fIN(a.gain) + ', but after costs, tax and inflation your money buys less than it did when you put it in.';
  else sum = 'Your holdings are at a loss even before costs, tax and inflation.';
  $('p-net-sum').textContent = sum;
  var old = Object.keys(kinds).length && txns.some(function (t) { return t.side === 'sell' && (finYear(t.date) < TAX_RULES.from || finYear(t.date) > TAX_RULES.to); });
  $('p-net-note').textContent = 'Worked out as if you sold everything today. ' + (yearly ? 'The yearly rate allows for when each amount went in. ' : 'You have held these for under a year, so this is the plain return, not a yearly one. ')
    + 'Charges are a typical low-cost broker\'s, checked on ' + fmtDay(C.checked) + ': ' + 'STT, exchange fees, stamp duty, GST and ₹' + C.demat + ' for each share sale, plus the brokerage you type (leave it at 0 if your prices already include it). '
    + 'Tax uses the ' + fyName(TAX_RULES.from) + ' to ' + fyName(TAX_RULES.to) + ' rules with 4% cess, and your slab on dividends and interest; losses are not carried to later years. '
    + (old ? 'Sales in other years are taxed at those same rates here, which may differ from what you paid. ' : '')
    + (r.unsure ? signedIN(r.unsure) + ' of gain is counted without tax, because how it is taxed depends on the fund. ' : '')
    + (got.failed.length ? 'Dividends could not be worked out for ' + got.failed.join(', ') + ', so they are left out. ' : '')
    + (got.sgb ? 'Gold bond interest is left out. ' : '') + (got.idcw ? 'Payouts from IDCW funds are left out. ' : '')
    + (got.cpi ? 'Inflation is the consumer price index for all India (MoSPI), up to ' + monthName(got.cpi.last + '-01') + '; months after that count as no change. ' : '') + 'An estimate for learning, not tax advice.';
}

function renderXirr(sim) {
  var el = $('p-xirr'), note = $('p-xirr-note'), cf = portfolioCashflows(txns, port, istDateStamp());
  el.className = 'kv'; el.textContent = '--';
  if (!cf.flows) {
    note.textContent = cf.reason === 'undated' ? 'needs a date on every trade (older entries have none)'
      : cf.reason === 'prices' ? 'waiting for prices' : '';
    return;
  }
  var r = xirr(cf.flows);
  if (r == null) { note.textContent = 'not enough history yet'; return; }
  el.textContent = (r >= 0 ? '+' : '') + (r * 100).toFixed(1) + '% a year'; el.className = 'kv ' + (r >= 0 ? 'up' : 'dn');
  note.textContent = (cf.years < 1 ? 'under a year of history, so this swings a lot' : 'since ' + cf.firstDate) + (sim ? '; uses simulated prices' : '');
}

function renderTxns() {
  var list = txns.slice().sort(cmpTxn).reverse(), names = {};
  port.forEach(function (p) { names[p.key] = p; });
  $('p-tx-sum').textContent = 'Transactions (' + txns.length + ')';
  $('p-tx-body').innerHTML = list.length ? list.map(function (t) {
    var who = names[holdingKey(t)] || { typ: t.typ, sym: t.sym, name: t.name };
    return '<tr><td>' + (t.date ? escapeHTML(t.date) : '<span style="color:var(--mut)" title="Saved before trades had dates">no date</span>') + '</td><td class="' + (t.side === 'buy' ? 'up' : 'dn') + '">' + (t.side === 'buy' ? 'Buy' : 'Sell') + '</td><td>' + escapeHTML(dispName(who, 28)) + '</td><td>' + escapeHTML(t.qty) + '</td><td>' + fINp(t.price) + '</td><td>' + fIN(t.qty * t.price) + '</td><td><button class="btn tx-remove" style="padding:2px 5px;font-size:13px" data-id="' + t.id + '" aria-label="Delete transaction"><i class="ti ti-trash" aria-hidden="true"></i></button></td></tr>';
  }).join('') : '<tr><td colspan="7" style="color:var(--mut)">None yet.</td></tr>';
  var btns = document.querySelectorAll('.tx-remove');
  for (var j = 0; j < btns.length; j++) { btns[j].addEventListener('click', function () { delTxn(parseFloat(this.getAttribute('data-id'))); }); }
}

// ---------- GROWTH VS NIFTY 50 ----------
// Replays every trade on its date over daily prices (Yahoo closes, AMFI NAVs) and puts the same
// money into the Nifty 50 on the same days (growthSeries in lib.js). Holdings with no live price
// history, such as bonds that only have an NSE close, are left out with their trades, and named.
var growthBusy = false, growthSeq = 0;
function hideGrowth() { growthSeq++; $('p-growth').style.display = 'none'; $('p-growth-err').style.display = 'none'; }
function doGrowth() {
  if (growthBusy) return;
  hideGrowth();
  var err = $('p-growth-err'), load = $('p-growth-load'), seq = growthSeq;
  function fail(m) { load.style.display = 'none'; err.style.display = 'block'; err.textContent = m; }
  if (!txns.length) { fail('Add at least one purchase first.'); return; }
  if (txns.some(function (t) { return !t.date; })) { fail('This chart needs a date on every trade. Some were saved before trades had dates: delete them and enter them again with their dates.'); return; }
  var first = txns.reduce(function (m, t) { return t.date < m ? t.date : m; }, txns[0].date);
  var yrs = yearFrac(first, istDateStamp()), range = yrs <= 0.9 ? '1y' : yrs <= 1.9 ? '2y' : '5y';
  var items = [], seen = {};
  txns.forEach(function (t) {
    var k = holdingKey(t); if (seen[k]) return; seen[k] = 1;
    var held = port.filter(function (p) { return p.key === k; })[0];
    items.push({ key: k, sym: t.sym, typ: t.typ, name: (held && held.name) || t.name });
  });
  growthBusy = true;
  var hists = {}, why = {}, i = 0;
  load.style.display = 'block';
  function next() {
    if (seq !== growthSeq) { growthBusy = false; load.style.display = 'none'; return; }
    if (i >= items.length) {
      load.textContent = 'Loading the Nifty 50...';
      fetchHistory('^NSEI', range, function (bench, e) {
        growthBusy = false;
        if (seq !== growthSeq) { load.style.display = 'none'; return; }
        if (e || !bench || bench.src !== 'live') { fail('Live Nifty 50 prices could not be loaded, so there is nothing to compare with. Try again in a minute.'); return; }
        load.style.display = 'none';
        try { finishGrowth(items, hists, why, bench, first); }
        catch (x) { console.error(x); fail('Could not draw the chart: ' + x.message); }
      });
      return;
    }
    var it = items[i];
    load.textContent = 'Loading prices: ' + dispName(it, 30) + ' (' + (i + 1) + ' of ' + items.length + ')...';
    fetchAssetHistory(it, range, function (h, e) {
      if (!e && h && h.prices && h.prices.length >= 2 && h.src === 'live') hists[it.key] = { dates: h.dates, prices: h.tradedPrices || h.prices }; // shares from a demerger are trades of their own
      else why[it.key] = e && /NSE close/.test(e.message) ? 'only an NSE close, no price history' : h && h.src !== 'live' ? 'live prices did not load' : 'no price history';
      i++; next();
    });
  }
  next();
}
function finishGrowth(items, hists, why, bench, first) {
  var left = items.filter(function (it) { return !hists[it.key]; }).map(function (it) { return dispName(it, 30) + ' (' + why[it.key] + ')'; });
  var g = growthSeries(txns, hists, { dates: bench.dates, prices: bench.prices });
  if (!g) {
    $('p-growth-err').style.display = 'block';
    $('p-growth-err').textContent = 'No price history could be loaded for these holdings' + (left.length ? ': ' + left.join('; ') : '') + '.';
    return;
  }
  var n = g.dates.length - 1, val = g.value[n], nif = g.nifty[n], inv = g.invested[n], diff = val - nif;
  function vsIn(x) { return inv > 0 ? (x >= inv ? '+' : '') + f1((x / inv - 1) * 100) + '% on money put in' : ''; }
  $('p-g-val').textContent = fIN(val); $('p-g-valp').textContent = vsIn(val); $('p-g-valp').className = 'ks ' + (val >= inv ? 'up' : 'dn');
  $('p-g-nifty').textContent = fIN(nif); $('p-g-niftyp').textContent = vsIn(nif); $('p-g-niftyp').className = 'ks ' + (nif >= inv ? 'up' : 'dn');
  var de = $('p-g-diff'); de.textContent = signedIN(diff); de.className = 'kv ' + (diff >= 0 ? 'up' : 'dn');
  $('p-g-inv').textContent = fIN(inv); $('p-g-since').textContent = 'since ' + g.dates[0];
  $('p-g-title').textContent = 'Portfolio value from ' + g.dates[0] + ' to ' + g.dates[n];

  dC('p-g-c');
  CH['p-g-c'] = new Chart($('p-g-c').getContext('2d'), { type: 'line', data: { labels: g.dates, datasets: [
    { label: 'Your portfolio', data: g.value, borderColor: C.acc, borderWidth: 1.8, pointRadius: 0, fill: false },
    { label: 'Same money in Nifty 50', data: g.nifty, borderColor: C.blue, borderWidth: 1.2, pointRadius: 0, fill: false },
    { label: 'Money put in', data: g.invested, borderColor: C.mut, borderWidth: 1, pointRadius: 0, fill: false, borderDash: [5, 3], stepped: true }
  ] }, options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
    plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } }, tooltip: { callbacks: { label: function (c) { return c.dataset.label + ': ' + fIN(c.parsed.y); } } } },
    scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, color: C.mut, font: { size: 11 }, callback: dayTick } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return fIN(v); } } } } } });

  var firstUsed = txns.filter(function (t) { return hists[holdingKey(t)]; }).reduce(function (m, t) { return t.date < m ? t.date : m; }, '9999');
  $('p-growth-note').textContent = 'Every trade is replayed on its date, and each holding is valued at its closing price or NAV on every trading day. '
    + 'The Nifty 50 line puts the cost of each purchase into the Nifty on the same day (the next trading day for a weekend or holiday), and each sale takes out the same share of it as it took of your portfolio. '
    + (g.dates[0] > firstUsed ? 'The chart starts on ' + g.dates[0] + ', the first day with prices for every holding; what was held then counts as money put in at that day\'s value. ' : '')
    + 'Prices only on both sides: dividends paid out are not counted (growth-plan fund NAVs already include theirs, and the Nifty 50 here is the price index). '
    + 'The last point is the close of ' + g.dates[n] + ', so it can differ a little from the live total above. '
    + (left.length ? 'Left out, with their trades: ' + left.join('; ') + '. ' : '')
    + 'Past returns say little about future ones.';
  $('p-growth').style.display = 'block';
}

// ---------- PORTFOLIO RISK + ALLOCATION ----------
// Fetches one year of daily history for each holding and the Nifty 50 (one at a time,
// to go easy on the proxy), then measures the risk of holding today's quantities.
var riskBusy = false;
function pct(x, d) { return x == null || isNaN(x) ? '--' : (x * 100).toFixed(d == null ? 1 : d) + '%'; }
function shortSym(s) { return s.replace(/\.(NS|BO)$/, ''); }

function doRisk() {
  if (riskBusy) return;
  var held = port.slice();
  hideRisk();
  if (!held.length) { $('p-risk-err').style.display = 'block'; $('p-risk-err').textContent = 'Add at least one position first.'; return; }
  riskBusy = true;
  var items = held.concat([{ sym: '^NSEI', typ: 'index' }]);
  var got = [], i = 0, load = $('p-risk-load');
  load.style.display = 'block';
  function next() {
    if (i >= items.length) {
      riskBusy = false; load.style.display = 'none';
      try { finishRisk(held, got.slice(0, held.length), got[held.length]); }
      catch (e) { console.error(e); $('p-risk-err').style.display = 'block'; $('p-risk-err').textContent = 'Could not calculate risk: ' + e.message; }
      return;
    }
    load.textContent = 'Loading 1 year of prices: ' + (items[i].sym === '^NSEI' ? 'Nifty 50' : dispName(items[i], 30)) + ' (' + (i + 1) + ' of ' + items.length + ')...';
    fetchAssetHistory(items[i], '1y', function (h, err) { got.push(!err && h && h.prices && h.prices.length >= 60 ? h : null); i++; next(); });
  }
  next();
}

function finishRisk(held, hists, bench) {
  var used = [], skipped = [];
  for (var j = 0; j < held.length; j++) { if (hists[j]) used.push({ p: held[j], h: hists[j] }); else skipped.push(dispName(held[j], 20)); }
  if (!used.length) { $('p-risk-err').style.display = 'block'; $('p-risk-err').textContent = 'No price history could be loaded for these holdings.'; return; }
  var series = used.map(function (u) { return { dates: u.h.dates, prices: u.h.adjPrices || u.h.prices }; });
  if (bench) series.push({ dates: bench.dates, prices: bench.adjPrices || bench.prices });
  var al = alignSeries(series), n = used.length;
  if (al.dates.length < 60) { $('p-risk-err').style.display = 'block'; $('p-risk-err').textContent = 'Only ' + al.dates.length + ' trading days are common to all holdings; need at least 60.'; return; }
  var prices = al.prices.slice(0, n), benchP = bench ? al.prices[n] : null;
  var risk = portfolioRisk(prices, used.map(function (u) { return u.p.qty; }), benchP);
  function from(src) { return used.filter(function (u) { return u.h.src === src; }).map(function (u) { return dispName(u.p, 20); }).concat(bench && bench.src === src ? ['Nifty 50'] : []); }
  var simulated = from('seeded'), saved = from('saved');

  $('p-r-vol').textContent = pct(risk.annVol);
  $('p-r-beta').textContent = risk.beta == null ? '--' : f2(risk.beta);
  $('p-r-var').textContent = '-' + fIN(risk.var95 * risk.value);
  $('p-r-varp').textContent = pct(risk.var95, 2) + ' of ' + fIN(risk.value);
  $('p-r-dd').textContent = '-' + pct(risk.maxDD);

  var rows = '';
  for (var k = 0; k < n; k++) {
    var heavy = risk.riskShare[k] > risk.weights[k] * 1.25 && n > 1;
    rows += '<tr><td style="font-weight:700">' + escapeHTML(dispName(used[k].p, 20)) + '</td><td>' + pct(risk.weights[k]) + '</td><td>' + pct(risk.assetVol[k]) + '</td><td' + (heavy ? ' class="dn" title="More risk than its weight"' : '') + '>' + pct(risk.riskShare[k]) + '</td></tr>';
  }
  $('p-r-body').innerHTML = rows;

  var labels = used.map(function (u) { return escapeHTML(dispName(u.p, 14)); });
  if (n >= 2) {
    var t = '<table class="tbl"><thead><tr><th></th>' + labels.map(function (l) { return '<th>' + l + '</th>'; }).join('') + '</tr></thead><tbody>';
    for (var a = 0; a < n; a++) {
      t += '<tr><td style="font-weight:700">' + labels[a] + '</td>';
      for (var b = 0; b < n; b++) {
        var c = risk.corr[a][b], alpha = Math.min(1, Math.abs(c)) * 0.55;
        var bg = c >= 0 ? fade(C.acc, alpha.toFixed(2)) : fade(C.blue, alpha.toFixed(2));
        t += '<td style="text-align:center;background:' + bg + '">' + c.toFixed(2) + '</td>';
      }
      t += '</tr>';
    }
    $('p-r-corr').innerHTML = t + '</tbody></table>';
  } else {
    $('p-r-corr').innerHTML = '<div class="note">Needs two or more holdings.</div>';
  }

  var cap = minVolCap(n), capNote = '';
  if (n >= 2) {
    var mixes = [risk.weights, equalWeights(n), minVarianceWeights(risk.cov, cap), riskParityWeights(risk.cov)];
    var ar = '';
    for (var m = 0; m < n; m++) ar += '<tr><td style="font-weight:700">' + labels[m] + '</td>' + mixes.map(function (w) { return '<td>' + pct(w[m]) + '</td>'; }).join('') + '</tr>';
    ar += '<tr><td style="color:var(--mut)">Volatility over this year</td>' + mixes.map(function (w) { return '<td style="font-weight:700">' + pct(Math.sqrt(portVariance(w, risk.cov) * 252)) + '</td>'; }).join('') + '</tr>';
    $('p-al-body').innerHTML = ar;
    capNote = cap < 1 ? 'Minimum-volatility weights are capped at ' + Math.round(cap * 100) + '% per holding. '
      : 'With two holdings, minimum volatility is uncapped (any cap would force it to 50/50). ';
  } else {
    $('p-al-body').innerHTML = '<tr><td colspan="5" style="color:var(--mut)">Needs two or more holdings.</td></tr>';
  }

  var note = '';
  if (simulated.length) note += 'SIMULATED DATA for ' + simulated.join(', ') + ': live mode is off, so these figures use made-up prices and say nothing about your real holdings. ';
  if (saved.length) note += 'Live prices did not load for ' + saved.join(', ') + ', so the charts saved on this device are used, up to ' + fmtDay(al.dates[al.dates.length - 1]) + '. ';
  if (skipped.length) note += 'Left out (no usable history): ' + skipped.join(', ') + '. ';
  note += 'Based on ' + risk.days + ' daily returns of dividend-adjusted closes, ' + al.dates[0] + ' to ' + al.dates[al.dates.length - 1] + ', holding today\'s quantities throughout. '
    + (benchP ? 'Beta is measured against the Nifty 50. ' : 'Beta unavailable: Nifty 50 history did not load. ')
    + 'VaR is historical: on 5% of days in this period the portfolio fell by more than this. '
    + capNote + 'All three mixes are fitted and measured on the same year, which flatters the minimum-volatility mix. In our out-of-sample test on five Indian banks (2020-2026), optimised mixes did not beat equal weight by a statistically meaningful margin. '
    + 'Past risk is a rough guide to future risk. This is an educational comparison, not a recommendation to buy or sell.';
  $('p-risk-note').textContent = note;
  $('p-risk').style.display = 'block';
}

// ---------- STRESS TEST ----------
// Daily history back to December 2007 for each holding and the Nifty 50, one request
// each, one at a time. The Nifty's own peak and trough set the dates of each sell-off.

var STRESS_FROM = Math.floor(Date.UTC(2007, 11, 1) / 1000), stressBusy = false;
function fetchLongHistory(p, cb) {
  if (p.typ === 'mf') { fetchMfHistory(p.sym, cb); return; }
  if (!LIVE_MODE) { cb(null, new Error('live mode is off')); return; }
  var to = Math.floor(Date.now() / 86400000) * 86400; // whole days, so the cache key holds for the day
  fetchPrices(YF1 + encodeURIComponent(p.sym) + '?interval=1d&period1=' + STRESS_FROM + '&period2=' + to + '&includePrePost=false', TTL.history)
    .then(function (d) { cb(parseChartHistory(d, p.sym), null); })
    .catch(function (e) { cb(null, e); });
}
function doStress() {
  if (stressBusy) return;
  var held = port.slice(), err = $('p-stress-err'), load = $('p-stress-load');
  hideStress();
  function fail(m) { load.style.display = 'none'; err.style.display = 'block'; err.textContent = m; }
  if (!held.length) { fail('Add at least one holding first.'); return; }
  if (!LIVE_MODE) { fail('The stress test needs real price history: switch live mode on.'); return; }
  if (held.some(function (p) { return !(p.price > 0); })) { fail('Waiting for prices: press Refresh, then run the stress test again.'); return; }
  stressBusy = true;
  var items = held.concat([{ sym: '^NSEI', typ: 'index' }]), got = [], i = 0;
  load.style.display = 'block';
  function next() {
    if (i >= items.length) {
      stressBusy = false; load.style.display = 'none';
      try { finishStress(held, got.slice(0, held.length), got[held.length], fail); }
      catch (e) { console.error(e); fail('The stress test failed: ' + e.message); }
      return;
    }
    load.textContent = 'Loading daily prices since 2007: ' + (items[i].sym === '^NSEI' ? 'Nifty 50' : dispName(items[i], 30)) + ' (' + (i + 1) + ' of ' + items.length + ')...';
    fetchLongHistory(items[i], function (h) { got.push(h && h.prices && h.prices.length > 1 ? h : null); i++; next(); });
  }
  next();
}
function finishStress(held, hists, bench, fail) {
  if (!bench) { fail('Nifty 50 history could not be loaded, so there is nothing to measure against. Try again in a minute.'); return; }
  var bser = { dates: bench.dates, prices: bench.adjPrices || bench.prices };
  var scen = STRESS_WINDOWS.map(function (w) { var f = worstFall(bser.dates, bser.prices, w.from, w.to); return f ? { name: w.name, fall: f.fall, peakDate: f.peakDate, troughDate: f.troughDate } : null; }).filter(Boolean);
  if (!scen.length) { fail('The Nifty 50 history that loaded does not cover any of the past sell-offs.'); return; }
  var total = 0;
  var items = held.map(function (p, i) {
    var h = hists[i], s = h ? { dates: h.dates, prices: h.adjPrices || h.prices } : null, v = p.qty * p.price;
    total += v;
    return { value: v, hist: s, beta: s ? betaAgainst(s, bser, 252) : null };
  });
  var results = scen.map(function (s) { return stressEstimate(items, s); });
  $('p-st-body').innerHTML = scen.map(function (s, k) {
    var r = results[k], how = [];
    if (r.actual) how.push(r.actual + ' actual');
    if (r.est) how.push(r.est + ' by beta*');
    var left = held.length - r.actual - r.est;
    if (left) how.push(left + ' left out');
    return '<tr><td style="font-weight:700">' + escapeHTML(s.name) + '<div style="font-size:12px;color:var(--mut);font-weight:400">' + escapeHTML(s.peakDate) + ' to ' + escapeHTML(s.troughDate) + '</div></td>'
      + '<td class="dn">' + pct(s.fall) + '</td>'
      + (r.pct == null ? '<td>--</td><td>--</td>' : '<td class="' + (r.pct >= 0 ? 'up' : 'dn') + '">' + pct(r.pct) + '</td><td class="' + (r.change >= 0 ? 'up' : 'dn') + '">' + signedIN(r.change) + '</td>')
      + '<td style="color:var(--mut);white-space:normal">' + escapeHTML(how.join(', ')) + '</td></tr>';
  }).join('');
  var t = '<table class="tbl"><thead><tr><th>Holding</th><th>Beta (1 year)</th>' + scen.map(function (s) { return '<th>' + escapeHTML(s.name.replace(/^(\d{4}(-\d{2})?) .*$/, '$1')) + '</th>'; }).join('') + '</tr></thead><tbody>';
  held.forEach(function (p, i) {
    t += '<tr><td style="font-weight:700">' + escapeHTML(dispName(p, 22)) + '</td><td>' + (items[i].beta == null ? '--' : f2(items[i].beta)) + '</td>'
      + results.map(function (r) { var m = r.per[i]; return m.move == null ? '<td>--</td>' : '<td class="' + (m.move >= 0 ? 'up' : 'dn') + '">' + pct(m.move) + (m.how === 'beta' ? '*' : '') + '</td>'; }).join('') + '</tr>';
  });
  $('p-st-each').innerHTML = t + '</tbody></table>';
  var noData = held.filter(function (p, i) { return !items[i].hist; }).map(function (p) { return dispName(p, 20); });
  $('p-stress-note').textContent = 'For each sell-off, the Nifty 50\'s highest and lowest closes inside the period mark its start and end. '
    + 'A holding\'s move is its own dividend-adjusted price change between those two days when it was trading then; otherwise it is its beta to the Nifty over the past year times the Nifty\'s fall (marked *). '
    + 'Beta estimates assume a holding behaves in a crash as it did last year, which often understates the damage, because shares tend to fall together in a sell-off. '
    + (noData.length ? 'No price history for ' + noData.join(', ') + ', so ' + (noData.length > 1 ? 'they are' : 'it is') + ' left out. ' : '')
    + 'The loss is applied to today\'s value of ' + fIN(total) + '; "Your holdings" is the fall of the holdings that could be measured. This shows what today\'s holdings would have lost, not what you lost, and past sell-offs are no forecast of the next one.';
  $('p-stress').style.display = 'block';
}

// ---------- PLANNER (goal + SIP) ----------

function pctTxt(r) { return (Math.round(r * 1000) / 10) + '%'; }
function doPlan() {
  function num(id) { return parseFloat($(id).value); }
  var goal = num('pl-goal'), years = num('pl-years'), infl = num('pl-infl') / 100, have = num('pl-have'), step = num('pl-step') / 100, vol = num('pl-vol') / 100;
  var rates = [num('pl-lo'), num('pl-mid'), num('pl-hi')].map(function (x) { return x / 100; });
  var err = $('pl-err');
  function fail(m) { $('pl-main').style.display = 'none'; err.style.display = 'block'; err.textContent = m; }
  err.style.display = 'none';
  if (!(goal > 0)) { fail('Enter a goal above zero.'); return; }
  if (!(years >= 1 && years <= 50 && Math.round(years) === years)) { fail('Enter a whole number of years from 1 to 50.'); return; }
  if (!(infl >= 0 && infl <= 0.2)) { fail('Enter inflation between 0% and 20%.'); return; }
  if (!(have >= 0)) { fail('Enter how much is already saved (0 if nothing).'); return; }
  if (!(step >= 0 && step <= 0.5)) { fail('Enter a yearly SIP increase between 0% and 50%.'); return; }
  if (!rates.every(function (r) { return r >= -0.1 && r <= 0.4; })) { fail('Enter returns between -10% and 40% a year.'); return; }
  if (!(rates[0] <= rates[1] && rates[1] <= rates[2])) { fail('Put the returns in order: cautious, then middle, then hopeful.'); return; }
  if (!(vol >= 0 && vol <= 0.6)) { fail('Enter volatility between 0% and 60%.'); return; }

  var months = years * 12, target = goal * Math.pow(1 + infl, years);
  var sips = rates.map(function (r) { return sipRequired(target, years, r, have, step); });
  ['lo', 'mid', 'hi'].forEach(function (k, i) {
    $('pl-k-' + k).textContent = 'Monthly SIP at ' + pctTxt(rates[i]) + ' a year';
    $('pl-sip-' + k).textContent = sips[i] > 0 ? fIN(Math.ceil(sips[i])) : '₹0: savings suffice';
  });
  $('pl-goal-note').textContent = 'Your goal of ' + fIN(goal) + ' in today\'s money will cost ' + fIN(target) + ' in ' + years + ' years if prices rise ' + pctTxt(infl) + ' a year, so that is the target. '
    + (step > 0 ? 'Each amount is the first year\'s SIP; it then rises ' + pctTxt(step) + ' every year. ' : '')
    + 'A higher return assumption needs a smaller SIP, but is less likely to come true.';

  var mid = sips[1], labels = [], cols = [C.dn, C.acc, C.up];
  for (var y = 0; y <= years; y++) labels.push(y === 0 ? 'Now' : y + 'y');
  var ds = rates.map(function (r, i) {
    var path = sipPath(mid, months, r, step, have);
    return { label: 'At ' + pctTxt(r) + ' a year', data: labels.map(function (l, y) { return Math.round(path[y * 12]); }), borderColor: cols[i], borderWidth: 1.5, pointRadius: 0, fill: false };
  });
  ds.push({ label: 'Target', data: labels.map(function () { return Math.round(target); }), borderColor: C.mut, borderWidth: 1, pointRadius: 0, fill: false, borderDash: [5, 3] });
  dC('pl-c');
  CH['pl-c'] = new Chart($('pl-c').getContext('2d'), { type: 'line', data: { labels: labels, datasets: ds }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6 } }, title: { display: true, text: 'Saving ' + fIN(Math.ceil(mid)) + ' a month (the middle figure)', color: C.mut, font: { size: 11 } } }, scales: { x: { grid: { display: false }, ticks: { color: C.mut, font: { size: 11 }, maxTicksLimit: 11 } }, y: { grid: { color: fade(C.mut, 0.1) }, ticks: { color: C.mut, font: { size: 11 }, callback: function (v) { return fIN(v); } } } } } });

  var market = { monthly: mid, years: years, mean: rates[1], vol: vol, existing: have, stepUp: step, paths: 2000, seed: 42, qs: [0.1, 0.25, 0.5, 0.75, 0.9] };
  var fan = goalFan(market), sims = goalSimulation(market);
  drawFan(fan, labels, target);
  $('pl-odds').innerHTML = [0.5, 0.7, 0.8, 0.9].map(function (q) { var s = fan.sipFor(target, q); return '<tr><td>' + Math.round(q * 10) + ' of 10 markets</td><td><b>' + (s > 0 ? fIN(Math.ceil(s)) : '₹0: savings suffice') + '</b></td></tr>'; }).join('');
  var hit = sims.filter(function (v) { return v >= target; }).length / sims.length;
  $('pl-sim').innerHTML = escapeHTML('Investing ' + fIN(Math.ceil(mid)) + ' a month (the middle figure) in 2,000 simulated markets that average ' + pctTxt(rates[1]) + ' a year with ' + pctTxt(vol) + ' volatility, the target of ' + fIN(target) + ' is reached in ')
    + '<b>' + Math.round(hit * 100) + '%</b>' + escapeHTML(' of them. The middle outcome is ' + fIN(percentile(sims, 0.5)) + '; 1 in 10 ends below ' + fIN(percentile(sims, 0.1)) + ' and 1 in 10 above ' + fIN(percentile(sims, 0.9)) + '.')
    + (vol > 0 && hit < 0.5 ? escapeHTML(' Even though the average return is exactly the middle one, the goal is reached less than half the time: ups and downs pull the typical outcome below the average.') : '');
  $('pl-note').textContent = 'Figures are before tax and fund expenses, which reduce returns. The return, inflation and volatility figures are assumptions you can change, not forecasts; equity returns are far less predictable than any of them. SIPs are assumed to go in at the start of each month. An educational calculator, not financial advice.';
  $('pl-main').style.display = 'block';
}

// Range of outcomes: the dark band holds the middle half of the simulated markets, the light one
// 8 in 10. Each band is filled between two lines.
function drawFan(fan, labels, target) {
  function line(q, label, fill, col) { return { label: label, data: fan.bands[q].map(Math.round), borderColor: col || 'transparent', borderWidth: col ? 1.8 : 0, pointRadius: 0, pointHitRadius: 6, fill: fill, backgroundColor: q === 0.9 ? fade(C.blue, 0.14) : fade(C.blue, 0.28) }; }
  var ds = [line(0.1, '1 in 10 ends below', false), line(0.9, '8 in 10 markets', '-1'), line(0.25, '1 in 4 ends below', false), line(0.75, 'Middle half', '-1'), line(0.5, 'Middle outcome', false, C.blue),
    { label: 'Target', data: labels.map(function () { return Math.round(target); }), borderColor: C.mut, borderWidth: 1, pointRadius: 0, fill: false, borderDash: [5, 3] }];
  var names = ['1 in 10 below', '1 in 10 above', '1 in 4 below', '1 in 4 above', 'Middle', 'Target'];
  dC('pl-fan');
  CH['pl-fan'] = new Chart($('pl-fan').getContext('2d'), { type: 'line', data: { labels: labels, datasets: ds }, options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
    plugins: { legend: { display: true, labels: { color: C.mut, font: { size: 11 }, boxWidth: 10, padding: 6, filter: function (it) { return [1, 3, 4, 5].indexOf(it.datasetIndex) >= 0; } } }, tooltip: { callbacks: { label: function (it) { return names[it.datasetIndex] + ': ' + fIN(it.raw); } } } },
    scales: { x: { grid: { display: false }, ticks: { color: C.mut, font: { size: 11 }, maxTicksLimit: 11 } }, y: { beginAtZero: true, grid: { color: fade(C.mut, 0.1) }, ticks: { maxTicksLimit: 6, color: C.mut, font: { size: 11 }, callback: function (v) { return fIN(v); } } } } } });
}

// ---------- CSV EXPORT ----------

function downloadCSV(name, rows) {
  var blob = new Blob(['﻿' + toCSV(rows)], { type: 'text/csv;charset=utf-8' }); // BOM so Excel reads UTF-8
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
function istDateStamp() { var p = istParts(new Date()); return p.y + '-' + pad2(p.mo) + '-' + pad2(p.d); }
function r2(x) { return x == null || !isFinite(x) ? null : Math.round(x * 100) / 100; }

function exportPortCSV() {
  if (!port.length) { alert('No positions to export.'); return; }
  var rows = [['Symbol or AMFI code', 'Name', 'Type', 'Quantity', 'Average cost (Rs)', 'Last price (Rs)', 'Price source', 'Value (Rs)', 'Unrealised P&L (Rs)', 'P&L %']];
  port.forEach(function (p) {
    var val = p.price ? p.price * p.qty : null, cost = p.cost * p.qty;
    rows.push([p.sym, p.name || '', p.typ === 'mf' ? 'mutual fund' : (p.typ || 'stock'), p.qty, r2(p.cost), p.price ? r2(p.price) : null,
      p.price ? (p.src === 'live' ? 'live' : p.src === 'close' ? 'Last close ' + p.asOf : 'simulated') : 'not loaded',
      r2(val), val != null ? r2(val - cost) : null, val != null ? r2((val / cost - 1) * 100) : null]);
  });
  downloadCSV('finterm-portfolio-' + istDateStamp() + '.csv', rows);
}

// ---------- BACKUP + RESTORE ----------
// Everything you enter here lives in this browser's localStorage, so clearing site
// data loses it. A backup is one JSON file with the transactions, alerts and watchlist.

function countOf(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
// e.g. "3 transactions, 1 alert and 2 watchlists (12 symbols)"
function backupContents(t, a, w, joiner) {
  return countOf(t.length, 'transaction', 'transactions') + ', ' + countOf(a.length, 'alert', 'alerts') + joiner + countOf(w.lists.length, 'watchlist', 'watchlists') + ' (' + countOf(w.lists.reduce(function (n, l) { return n + l.syms.length; }, 0), 'symbol', 'symbols') + ')';
}
function downloadBackup() {
  var data = makeBackup({ txns: txns, alerts: alerts, lists: watchLists, targets: rbTargets, drawn: drawn }, new Date().toISOString());
  var blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'finterm-backup-' + istDateStamp() + '.json';
  document.body.appendChild(a); a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  pMsg('Backup saved: ' + backupContents(txns, alerts, watchLists, ' and ') + '. Keep the file somewhere safe; Restore loads it back.');
}
function restoreBackup(file) {
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { pMsg('That file is too large to be a FINTERM INDIA backup.'); return; }
  var reader = new FileReader();
  reader.onload = function () {
    var b;
    try { b = readBackup(JSON.parse(String(reader.result))); }
    catch (e) { pMsg('Not restored. ' + (e instanceof SyntaxError ? 'The file is not valid JSON.' : e.message)); return; }
    var what = backupContents(b.txns, b.alerts, b.lists, ' and ');
    if (!confirm('Replace everything saved in this browser (' + backupContents(txns, alerts, watchLists, ', ') + ') with this backup (' + what + ')?')) return;
    txns = b.txns; alerts = b.alerts; watchLists = b.lists; watch = watchLists.lists[watchLists.active].syms;
    rbTargets = b.targets; saveStored(STORE_KEYS.targets, rbTargets); buildRebalance();
    drawn = b.drawn; saveDrawn(); if (tdata) renderT();
    wlUpdated = 0; // so the Watchlist tab fetches prices for restored symbols when next opened
    saveAlerts(); saveWatch(); portChanged(); renderAlerts(); renderWatch();
    pMsg('Restored ' + what + '.' + (b.dropped ? ' ' + b.dropped + ' invalid entr' + (b.dropped === 1 ? 'y was' : 'ies were') + ' skipped.' : ''));
    refreshP(); lastAlertCheck = 0; checkAlerts();
  };
  reader.onerror = function () { pMsg('Could not read that file.'); };
  reader.readAsText(file);
}

function exportBtCSV() {
  if (!btResult || !btResult.fills) { alert('Run a backtest first.'); return; }
  var r = btResult, c = r.costBps / 10000;
  var rows = [['Date', 'Side', 'Fill at', 'Price (Rs' + (r.adjusted ? ', dividend-adjusted' : '') + ')', 'Quantity', 'Trade value (Rs)', 'Cost (Rs)', 'Data']];
  r.fills.forEach(function (f) {
    rows.push([r.dates[f.k], f.side, r.fillAt, r2(f.px), f.qty, r2(f.px * f.qty), r2(f.px * f.qty * c), r.src === 'live' ? 'live' : r.src === 'saved' ? 'saved on this device' : 'simulated']);
  });
  downloadCSV('finterm-backtest-' + shortSym(r.sym) + '-' + r.strat + '-' + istDateStamp() + '.csv', rows);
}

// ---------- SCREENER ----------

var SC_STEP = 50, scShown = SC_STEP, mvMore = false;
function chgCell(p) { return p == null ? '--' : (p >= 0 ? '+' : '') + f2(p) + '%'; }

// Top gainers and losers at NSE's last close, above the screener
function showMovers(st) {
  var pick = $('mv-in').value, m = dayMovers(st, pick === 'n50' ? {} : { all: true, minCap: +pick }, mvMore ? 20 : 5);
  function list(title, rows, cls) {
    return '<div class="mv-c"><h3>' + title + '</h3>' + (rows.map(function (a) {
      return '<button class="mv-r" data-sym="' + escapeHTML(a.sym) + '"><span><b>' + escapeHTML(a.name) + '</b><small>' + escapeHTML(shortSym(a.sym)) + '</small></span><span>' + fINp(a.price) + '<small class="' + cls + '">' + chgCell(a.chgPct) + '</small></span></button>';
    }).join('') || '<p class="note">None today.</p>') + '</div>';
  }
  $('mv-date').innerHTML = nseBadge(st.date);
  $('mv-lists').innerHTML = list('Gainers', m.up, 'up') + list('Losers', m.down, 'dn');
  $('mv-note').textContent = m.rose.toLocaleString('en-IN') + ' rose, ' + m.fell.toLocaleString('en-IN') + ' fell' + (m.same ? ', ' + m.same.toLocaleString('en-IN') + ' unchanged' : '') + '. Changes allow for splits and bonus issues. First days of trading, demergers and rights issues are left out.';
  $('mv-more').hidden = Math.max(m.rose, m.fell) <= 5;
  $('mv-more').textContent = mvMore ? 'Show 5 each' : 'Show 20 each';
  $('mv-lists').querySelectorAll('.mv-r').forEach(function (b) { b.addEventListener('click', function () { openSymbol(this.getAttribute('data-sym'), 'a'); }); });
}

function runSc() { scShown = SC_STEP; doSc(); }
function doSc() {
  var tbody = $('sc-body'), note = $('sc-note'), more = $('sc-more');
  loadStocks().then(function (st) {
    if (!st) {
      tbody.innerHTML = ''; more.hidden = true;
      note.innerHTML = 'The NSE figures did not load. <button class="xbtn" id="sc-retry">Try again</button>';
      $('sc-retry').addEventListener('click', doSc);
      return;
    }
    var sec = $('sc-sec');
    if (sec.options.length === 1) {
      var seen = {};
      screenStocks(st, { all: true }).forEach(function (a) { if (a.sector) seen[a.sector] = true; });
      Object.keys(seen).sort().forEach(function (s) { sec.add(new Option(s, s)); });
    }
    showMovers(st);
    var all = $('sc-in').value === 'all', cap = $('sc-cap').value.split('-');
    var total = all ? Object.keys(st.stocks).length : st.nifty50.length;
    var res = screenStocks(st, { all: all, minCap: +cap[0], maxCap: +cap[1], sector: sec.value, maxPE: parseFloat($('sc-pe').value), minYield: parseFloat($('sc-y').value), sort: $('sc-sort').value });
    note.innerHTML = '<strong>' + res.length.toLocaleString('en-IN') + ' of ' + total.toLocaleString('en-IN') + '</strong> ' + (all ? 'NSE' : 'NIFTY 50') + ' companies.' + nseBadge(st.date) + ' Prices and figures are NSE\'s for that day\'s close, updated the night after each trading day. Yield counts the last 12 months of dividends. "--" means NSE gives no figure' + (all ? ', and it gives an industry only for about 750 larger companies' : '') + '. Click a row for the live quote.';
    more.hidden = res.length <= scShown;
    more.textContent = 'Show ' + Math.min(SC_STEP, res.length - scShown) + ' more';
    tbody.innerHTML = res.slice(0, scShown).map(function (a) {
      var up = a.chgPct >= 0;
      return '<tr class="ck" data-sym="' + escapeHTML(a.sym) + '"><td style="font-weight:700">' + escapeHTML(shortSym(a.sym)) + '</td><td style="color:var(--mut)">' + escapeHTML(a.name) + '</td><td>' + fINp(a.price) + '</td><td class="' + (a.chgPct == null ? '' : up ? 'up' : 'dn') + '">' + chgCell(a.chgPct) + '</td><td>' + fMCr(a.mcapCr) + '</td><td>' + (a.pe == null ? '--' : f1(a.pe)) + '</td><td>' + (a.divYield == null ? '--' : f2(a.divYield) + '%') + '</td><td' + (a.sector ? '' : ' class="none"') + ' style="color:var(--mut);font-size:12px">' + escapeHTML(a.sector || '--') + '</td></tr>';
    }).join('') || '<tr><td colspan="8" style="color:var(--mut)">No company matches these filters.</td></tr>';
    tbody.querySelectorAll('.ck').forEach(function (r) { r.addEventListener('click', function () { openSymbol(this.getAttribute('data-sym'), 'a'); }); });
  });
}

// ---------- AI INTEGRATION ----------
// Calling the Anthropic API directly from a static front-end page would mean shipping
// an API key in public page source, which anyone could steal and spend. Instead this
// calls a small serverless proxy (see api/claude.js) deployed separately on Vercel,
// which holds the real key server-side and forwards just the prompt text. The proxy
// also picks the model and token cap, so the client never controls spend directly.

var ANTHROPIC_PROXY_URL = 'https://finterm-india.vercel.app/api/claude'; // update after you deploy the proxy (see README)

function callClaude(prompt, onResult) {
  fetchWithTimeout(ANTHROPIC_PROXY_URL, 30000, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: prompt })
  })
    .then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    })
    .then(function (r) {
      if (!r.ok) {
        var err = new Error((r.data && r.data.error && (r.data.error.message || r.data.error)) || 'proxy error');
        err.status = r.status;
        throw err;
      }
      var text = r.data.content && r.data.content[0] && r.data.content[0].text;
      onResult(text || 'No response.', null);
    })
    .catch(function (e) { onResult(null, e); });
}

// Generic runner: shows a box, builds the prompt lazily (so it only fires once there's
// something to analyze), calls Claude, and renders the result or an honest error.
function askAI(boxId, promptBuilder) {
  var box = $(boxId);
  if (!box) return;
  var prompt = promptBuilder();
  if (!prompt) { box.style.display = 'block'; box.textContent = 'Nothing to analyze yet - load some data on this tab first.'; return; }
  box.style.display = 'block';
  box.textContent = 'Analyzing with AI...';
  callClaude(prompt, function (text, err) {
    if (!err) { box.textContent = text; return; }
    // Visitors get a plain message; the technical reason goes to the console. No status
    // means no response arrived at all (proxy not deployed, offline, timeout, CORS).
    console.warn('AI request failed' + (err.status ? ' (HTTP ' + err.status + ')' : '') + ':', err.message);
    box.textContent = aiErrorMessage(err.status || 0, err.message);
  });
}

function doAI_A() {
  if (!curA) { doA(); return; }
  askAI('a-ai', function () {
    var a = curA;
    return 'You are a concise Indian equity analyst. Analyze ' + a.sym + ' (' + a.typ + ') listed on NSE/BSE. Data: price Rs ' + (a.price ? a.price.toFixed(2) : 'NA') + ', day ' + (a.chg >= 0 ? '+' : '') + (a.chg ? a.chg.toFixed(2) : 'NA') + ' (' + (a.chgPct ? a.chgPct.toFixed(2) : 'NA') + '%), P/E ' + (a.pe ? a.pe.toFixed(1) : 'N/A') + ', beta ' + (a.beta && !a.sampled ? a.beta.toFixed(2) : 'N/A') + '. Provide: 1-sentence summary, bull case, bear case, verdict BUY/HOLD/WATCH/AVOID. Max 100 words.';
  });
}
function doAI_T() {
  askAI('t-ai', function () {
    if (!tdata) return null;
    return 'Technical analysis for ' + tdata.sym + ' (NSE-listed):\n\nIndicators:\n' + $('t-iv').innerText + '\n\nSignals:\n' + $('t-sig').innerText + '\n\nIn under 120 words, interpret these signals. What is the short-term and medium-term outlook?';
  });
}
function doAI_FC() {
  askAI('fc-ai', function () {
    if (!lastForecast) return null;
    var f = lastForecast;
    return 'A statistical (GBM) forecast for ' + f.sym + ' projects a median price of Rs ' + f.expPrice.toFixed(2) + ' (current Rs ' + f.S0.toFixed(2) + ') over ' + f.horizon + ' trading days, with a 68% range of Rs ' + f.loRange.toFixed(2) + ' to Rs ' + f.hiRange.toFixed(2) + '. Annualized volatility ' + f.annVol.toFixed(1) + '%, drift ' + f.annDrift.toFixed(1) + '%, probability of being higher ' + f.probUp.toFixed(1) + '%. In under 100 words, put this in plain-English context for a retail investor - what does this range actually mean, and what could make the real outcome diverge from it?';
  });
}
function doAI_Opt() {
  askAI('opt-ai', function () {
    var call = $('og-call').textContent, put = $('og-put').textContent, delta = $('og-delta').textContent;
    if (call === '--') return null;
    return 'An ATM options chain for ' + $('opt-idx').value + ' at spot ' + $('opt-price').value + ', expiry input ' + $('opt-exp').selectedOptions[0].text + ', IV ' + $('opt-vol').value + '%, shows ATM call price ' + call + ', ATM put price ' + put + ', ATM delta ' + delta + '. In under 120 words, explain what Delta, Gamma, Theta and Vega mean here in plain terms, and suggest one or two simple strategy ideas (e.g. covered call, protective put, straddle) this setup could suit.';
  });
}
function doAI_Mac() {
  askAI('mac-ai', function () {
    var grid = $('mac-grid').innerText, flows = $('mac-flows').innerText, sp = $('mac-sp').innerText;
    if (!grid) return null;
    return 'Current India macro snapshot:\n' + grid + '\n\nFII/DII flows:\n' + flows + '\n\nRates and spreads:\n' + sp + '\n\nIn under 120 words, summarize what this macro backdrop means for Indian equities right now.';
  });
}
function doAI_Earn() {
  askAI('earn-ai', function () {
    var list = $('earn-list').innerText;
    if (!list) return null;
    return 'Upcoming results dates of Indian companies, as notified to NSE:\n' + list + '\n\nIn under 100 words, which of these results are most worth watching and why?';
  });
}
function doAI_HM() {
  askAI('hm-ai', function () {
    var grid = $('hm-grid').innerText;
    if (!grid) return null;
    return 'Current heatmap (' + $('hm-view').value + ' view) of day-change percentages:\n' + grid + '\n\nIn under 100 words, what does this say about sector rotation or risk appetite today?';
  });
}
function doAI_BT() {
  askAI('bt-ai', function () {
    if (!btResult) return null;
    var r = btResult;
    return 'A backtest of the "' + r.strat + '" strategy on ' + r.sym + ' with starting capital Rs ' + r.capital + ' produced: final value Rs ' + r.finalVal.toFixed(0) + ', total return ' + r.ret.toFixed(1) + '%, max drawdown ' + r.maxDD.toFixed(1) + '%, ' + r.trades + ' closed trades' + (r.openPosition ? ' plus one still open' : '') + ', win rate ' + (r.winRate == null ? 'n/a' : r.winRate + '%') + ', Sharpe ratio ' + r.sharpe + ' (excess of the repo rate), vs buy-and-hold ' + (r.ret - r.bhRet).toFixed(1) + 'pp' + (r.niftyRet != null ? ', Nifty 50 ' + r.niftyRet.toFixed(1) + '% over the same dates (price index)' : '') + '. Trades fill at the next session, with ' + r.costBps + ' bp costs per side. In under 120 words, interpret these results - is this a good strategy, and what is its biggest weakness?';
  });
}
function doAI_P() {
  askAI('p-ai', function () {
    if (!port.length) return null;
    var lines = port.map(function (p) { return (p.typ === 'mf' ? 'Mutual fund ' + (p.name || p.sym) : p.sym) + ': ' + p.qty + ' @ avg Rs ' + r2(p.cost) + (p.price ? ', now Rs ' + p.price : ''); }).join('\n');
    return 'A retail investor holds this portfolio:\n' + lines + '\n\nTotal value: ' + $('p-tv').textContent + ', total P&L: ' + $('p-pnl').textContent + '. In under 120 words, comment on concentration risk and diversification - nothing that could be read as personalized investment advice, just structural observations.';
  });
}
function doAI_Sc() {
  askAI('sc-ai', function () {
    var rows = [].slice.call($('sc-body').rows, 0, SC_STEP).map(function (r) { return r.innerText; }).join('\n');
    if (!rows) return null;
    return 'Screener results (symbol, company, close, day change, market cap, P/E, dividend yield, industry):\n' + rows + '\n\nIn under 100 words, rank the 3 most interesting names here and explain why briefly.';
  });
}

// ---------- TICKER & CLOCK ----------

// Refreshes every 60s while NSE is open, every 10 minutes when it's closed. A new round
// never starts while the previous one is still running (a slow proxy used to let
// rounds pile up on each other).
var tickerBusy = false, lastTicker = 0;
function buildTicker() {
  if (tickerBusy) return;
  if (lastTicker && !nseSession(new Date(), nseHol).open && Date.now() - lastTicker < 10 * 60000) return;
  tickerBusy = true; lastTicker = Date.now();
  // Fetched sequentially, not in parallel: hammering the CORS-proxy fallback with many
  // simultaneous requests on page load tends to trigger its own rate limiting.
  var results = new Array(TICKER_SEED.length);
  var i = 0;
  function next() {
    if (i >= TICKER_SEED.length) { tickerBusy = false; renderTicker(results); return; }
    var idx = i++;
    fetchPriceOnly(TICKER_SEED[idx].sym, function (q) { results[idx] = q; next(); });
  }
  next();
}
function renderTicker(results) {
  var html = '';
  for (var i = 0; i < TICKER_SEED.length; i++) {
    var t = TICKER_SEED[i], q = results[i];
    if (!q || (LIVE_MODE && q.src === 'seeded')) continue; // no real price: leave it out
    var up = q.chgPct >= 0;
    html += '<button class="ti-i" data-sym="' + t.sym + '"><span class="ts">' + t.s + '</span><span>' + q.price.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</span><span class="' + (up ? 'up' : 'dn') + '">' + (up ? '+' : '') + f2(q.chgPct) + '%</span>' + (q.src === 'live' ? '' : q.src === 'close' ? nseBadge(q.asOf, t.sym) : '<span class="src-badge src-sim">SIM</span>') + '</button>';
  }
  $('strip').innerHTML = html;
}

var holReady = false;
function loadHolidays() {
  loadMarket().then(function (d) { nseHol = d && d.holidays || null; holReady = true; clock(); });
}
// Always India time, whatever the visitor's own time zone, plus NSE session status.
function clock() {
  // until the holiday list has loaded (or failed to), only the time is shown
  var now = new Date(), s = nseSession(now, nseHol), el = $('sclock');
  el.textContent = fmtISTTime(now) + (holReady ? ' · ' + s.label : '');
  el.title = s.holiday ? 'NSE trading holiday: ' + s.holiday : '';
}

// ---------- PHONE APP ----------
// sw.js saves the site for opening offline, and manifest.json makes it installable. Chrome, Edge and
// Samsung Internet hand over an install window (beforeinstallprompt); elsewhere the steps are shown.

var installPrompt = null, hiddenAt = 0, STALE_MS = 10 * 60000;
var INSTALL_STEPS = {
  ios: ['Tap <b>Share</b>, the square with an arrow pointing up. If you don\'t see it, tap <b>•••</b> first.', 'Scroll down and tap <b>Add to Home Screen</b>.', 'If there is an <b>Open as Web App</b> switch, leave it on. Tap <b>Add</b>.'],
  android: ['Open your browser\'s menu, usually <b>⋮</b> at the top right.', 'Tap <b>Install app</b> or <b>Add to Home screen</b>.', 'Confirm with <b>Install</b> or <b>Add</b>.'],
  'app-ios': ['This page is open inside another app, which can\'t install it. Copy the link below.', 'Paste it into <b>Safari</b> and open it.', 'Tap <b>Install</b> there.'],
  'app-android': ['This page is open inside another app, which can\'t install it. Copy the link below.', 'Paste it into <b>Chrome</b> and open it.', 'Tap <b>Install</b> there.']
};
function isInstalled() { return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches; }
function markInstalled(yes) { try { if (yes) localStorage.setItem('finterm.installed', '1'); else localStorage.removeItem('finterm.installed'); } catch (e) {} }
function showInstallButton() {
  var done = false;
  try { done = localStorage.getItem('finterm.installed') === '1'; } catch (e) {}
  $('inst-btn').hidden = isInstalled() || !(installPrompt || (!done && installWay(navigator.userAgent, navigator.maxTouchPoints)));
}
function installClick() {
  if (installPrompt) {
    var p = installPrompt;
    installPrompt = null; // the browser allows each one to be used once
    p.prompt();
    p.userChoice.then(showInstallButton);
    return;
  }
  var way = installWay(navigator.userAgent, navigator.maxTouchPoints), inApp = way.indexOf('app-') === 0;
  if (!way) return;
  $('inst-steps').innerHTML = INSTALL_STEPS[way].map(function (s) { return '<li>' + s + '</li>'; }).join('');
  // iPhones give a home screen app its own storage, so it doesn't see what Safari saved
  var own = txns.length || alerts.length;
  $('inst-note').textContent = (way === 'ios' || inApp) && own
    ? 'The new app starts empty. To bring your portfolio, watchlists and alerts, tap Back up in Portfolio here first, then Restore in the app.'
    : way === 'ios' ? 'The app keeps its own portfolio, watchlists and alerts, separate from this browser.' : '';
  $('inst-copy').hidden = !inApp; $('inst-copy').textContent = 'Copy link';
  $('inst-dlg').showModal();
}
function copyLink() {
  var link = location.origin + location.pathname;
  function byHand() { window.prompt('Copy this link:', link); }
  if (!navigator.clipboard) { byHand(); return; }
  navigator.clipboard.writeText(link).then(function () { $('inst-copy').textContent = 'Copied'; }, byHand);
}
// An app stays in memory for days, so prices are fetched again when it comes back after a while,
// or when the connection does.
function refreshShown() {
  if (!LIVE_MODE || !navigator.onLine) return;
  netBreaker.success(); updateStatusBar();
  lastTicker = 0; buildTicker();
  lastAlertCheck = 0; checkAlerts();
  loadHolidays();
  setSymbol(curSym); doA();
  if (port.length) refreshP();
  if (panelShown() || $('scr-wl').classList.contains('on')) loadWatchData();
  if ($('scr-hm').classList.contains('on')) buildHeatmap();
}
function onConnection() { $('off').hidden = navigator.onLine; updateStatusBar(); }
function initPhoneApp() {
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installPrompt = e; markInstalled(false); showInstallButton(); });
  window.addEventListener('appinstalled', function () { installPrompt = null; markInstalled(true); showInstallButton(); });
  $('inst-btn').addEventListener('click', installClick);
  $('inst-copy').addEventListener('click', copyLink);
  showInstallButton();
  onConnection();
  window.addEventListener('offline', onConnection);
  window.addEventListener('online', function () { onConnection(); refreshShown(); });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > STALE_MS) refreshShown();
    hiddenAt = 0;
  });
  // in an installed app, ask the browser not to clear the saved portfolio when storage runs low
  if (isInstalled() && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
  // only a deployed page has a version (see sw.js)
  if ('serviceWorker' in navigator && document.querySelector('meta[name="version"]').content !== 'dev') {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function (e) { console.warn('Offline use is off:', e.message); }); });
  }
}

// ---------- INIT ----------

document.addEventListener('DOMContentLoaded', function () {
  initShell();
  initPhoneApp();
  initChartTools();
  var tabs = document.querySelectorAll('.tab');
  for (var ti = 0; ti < tabs.length; ti++) { tabs[ti].addEventListener('click', function () { var t = this.getAttribute('data-tab'); if (t === 'news') loadNews(); sw(t); }); }

  $('live-mode-toggle').addEventListener('change', function () {
    LIVE_MODE = this.checked; updateStatusBar();
    if (panelShown() || $('scr-wl').classList.contains('on')) loadWatchData();
    if ($('scr-hm').classList.contains('on')) buildHeatmap();
    if (isMfCode(curSym)) doA();
  });

  $('a-fetch-btn').addEventListener('click', doA);
  $('a-ai-btn').addEventListener('click', doAI_A);
  $('t-load-btn').addEventListener('click', doT);
  $('t-ai-btn').addEventListener('click', doAI_T);
  initDrawing();
  $('a-exit-q').addEventListener('input', renderExit);
  ['a-imp-r', 'a-imp-pe', 'a-imp-y'].forEach(function (id) { $(id).addEventListener('input', renderImplied); });
  $('p-exit-btn').addEventListener('click', doExitAll);
  $('t-style').addEventListener('change', renderT);
  $('fc-run-btn').addEventListener('click', doForecast);
  $('fc-ai-btn').addEventListener('click', doAI_FC);
  var chips = document.querySelectorAll('.chip[data-ind]');
  for (var ci = 0; ci < chips.length; ci++) { chips[ci].addEventListener('click', function () { tog(this.getAttribute('data-ind')); }); }
  $('opt-idx').addEventListener('change', updOptDefaults);
  $('opt-build-btn').addEventListener('click', optChanged);
  $('opt-exp').addEventListener('change', function () { setOptVol(optChanged); });
  ['opt-price', 'opt-vol'].forEach(function (id) { $(id).addEventListener('change', function () { if (id === 'opt-vol') optVolSrc = 'volatility is your own figure'; else optSpotSrc = 'Index level is your own figure'; optChanged(); }); });
  $('opt-preset').addEventListener('change', function () { if (this.value !== 'own') usePreset(); });
  try { var fee = localStorage.getItem('finterm.optfee'); if (fee !== null && fee !== '') $('opt-fee').value = fee; } catch (e) {}
  $('opt-fee').addEventListener('change', function () { this.value = optFee(); try { localStorage.setItem('finterm.optfee', this.value); } catch (e) {} renderPayoff(); });
  $('opt-legs').addEventListener('change', onLegChange);
  $('opt-legs').addEventListener('click', function (e) { var b = e.target.closest('[data-f="x"]'); if (b) { optLegs.splice(+b.closest('.leg').getAttribute('data-i'), 1); $('opt-preset').value = optLegs.length ? 'own' : 'empty'; renderLegs(); } });
  $('opt-body').addEventListener('click', function (e) { var b = e.target.closest('[data-leg]'); if (!b) return; var x = b.getAttribute('data-leg').split('|'); addLeg(x[0], +x[1], +x[2]); $('opt-preset').value = 'own'; renderLegs(); $('opt-pay-t').scrollIntoView({ block: 'start' }); });
  ['sz-cap', 'sz-risk', 'sz-entry', 'sz-stop', 'sz-target', 'sz-cost'].forEach(function (id) { $(id).addEventListener('input', renderSize); });
  $('sz-price').addEventListener('click', sizePrice); $('sz-rec').addEventListener('click', recordSize);
  $('q-size').addEventListener('click', function () { goSize(curSym); });
  $('p-ev-more').addEventListener('click', function () { eventsAll = !eventsAll; renderEvents(); });
  $('p-ev-list').addEventListener('click', function (e) { var a = e.target.closest('[data-sym]'); if (!a) return; e.preventDefault(); if (a.getAttribute('data-kind') !== 'Interest' && a.getAttribute('data-kind') !== 'Maturity') openSymbol(a.getAttribute('data-sym'), 'a'); });
  $('opt-ai-btn').addEventListener('click', doAI_Opt);
  $('mac-ai-btn').addEventListener('click', doAI_Mac);
  $('earn-refresh-btn').addEventListener('click', renderEarnings);
  $('earn-filter').addEventListener('change', renderEarnings);
  $('earn-q').addEventListener('input', renderEarnings);
  $('earn-ai-btn').addEventListener('click', doAI_Earn);
  $('hm-update-btn').addEventListener('click', buildHeatmap);
  $('hm-view').addEventListener('change', buildHeatmap);
  $('hm-ai-btn').addEventListener('click', doAI_HM);
  $('news-load-btn').addEventListener('click', loadNews);
  $('news-sym').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadNews(); });
  $('al-add-btn').addEventListener('click', addAlert);
  $('al-cond').addEventListener('change', onAlertCondChange);
  $('bt-run-btn').addEventListener('click', doBacktest);
  $('bt-wf-btn').addEventListener('click', doWalkForward);
  $('wl-add-btn').addEventListener('click', addWatch);
  $('wl-sym').addEventListener('keydown', function (e) { if (e.key === 'Enter') addWatch(); });
  $('wl-refresh-btn').addEventListener('click', function () { loadWatchData(); });
  $('cmp-btn').addEventListener('click', doCompare);
  $('bt-ai-btn').addEventListener('click', doAI_BT);
  $('p-add-btn').addEventListener('click', addPos);
  $('p-imp-btn').addEventListener('click', readImport);
  $('p-imp-add').addEventListener('click', acceptImport);
  $('p-imp-cancel').addEventListener('click', hideImport);
  $('p-sip-btn').addEventListener('click', addSip);
  $('p-sip-from').max = $('p-sip-to').max = istDateStamp();
  $('p-type').addEventListener('change', onPortTypeChange);
  $('p-sym').addEventListener('input', onFundInput);
  $('p-sym').addEventListener('keydown', onFundKey);
  $('p-sym').addEventListener('blur', function () { setTimeout(closeFundDD, 150); });
  // mousedown, not click: picking must happen before the box loses focus
  $('mf-dd').addEventListener('mousedown', function (e) {
    e.preventDefault();
    var li = e.target.closest('li[data-i]');
    if (li) pickFund(+li.dataset.i);
  });
  $('p-refresh-btn').addEventListener('click', refreshP);
  $('p-ai-btn').addEventListener('click', doAI_P);
  $('p-growth-btn').addEventListener('click', doGrowth);
  $('p-risk-btn').addEventListener('click', doRisk);
  $('p-stress-btn').addEventListener('click', doStress);
  $('p-tax-btn').addEventListener('click', doTax);
  $('p-fvi-btn').addEventListener('click', doFvi);
  $('p-bond-btn').addEventListener('click', doBonds);
  $('p-tax-fy').addEventListener('change', renderTax);
  $('p-inc-btn').addEventListener('click', doIncome);
  $('p-net-btn').addEventListener('click', doReal);
  ['p-net-slab', 'p-net-brk'].forEach(function (id) { $(id).addEventListener('input', function () { try { localStorage.setItem(REAL_KEY, JSON.stringify({ slab: $('p-net-slab').value, brk: $('p-net-brk').value })); } catch (e) {} renderReal(); }); });
  $('pl-run-btn').addEventListener('click', doPlan);
  $('p-backup-btn').addEventListener('click', downloadBackup);
  $('p-restore-btn').addEventListener('click', function () { $('p-restore-file').value = ''; $('p-restore-file').click(); });
  $('p-restore-file').addEventListener('change', function () { restoreBackup(this.files && this.files[0]); });
  $('p-csv-btn').addEventListener('click', exportPortCSV);
  $('bt-csv-btn').addEventListener('click', exportBtCSV);
  $('sc-run-btn').addEventListener('click', runSc);
  ['sc-in', 'sc-cap', 'sc-sec', 'sc-sort', 'sc-pe', 'sc-y'].forEach(function (id) { $(id).addEventListener('change', runSc); });
  $('sc-more').addEventListener('click', function () { scShown += SC_STEP; doSc(); });
  $('mv-in').addEventListener('change', function () { if (nseStocks) showMovers(nseStocks); });
  $('mv-more').addEventListener('click', function () { mvMore = !mvMore; if (nseStocks) showMovers(nseStocks); });
  $('sc-ai-btn').addEventListener('click', doAI_Sc);

  initFind();
  updateStatusBar();
  buildTicker();
  initMacro();
  renderEarnings();
  txns = loadTxns();
  rbTargets = loadStored(STORE_KEYS.targets, sanitizeTargets); if (Array.isArray(rbTargets)) rbTargets = {};
  buildRebalance();
  loadWatch();
  alerts = loadStored(STORE_KEYS.alerts, sanitizeAlerts);
  renderAlerts();
  $('p-date').value = istDateStamp(); $('p-date').max = istDateStamp();
  rebuildPort();
  loadNews();
  renderP();
  renderEvents();
  if (port.length) refreshP();
  doSc();
  updOptDefaults();
  var first = readLink(location.hash);
  if (first) openLink(first);
  else if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  if (askedA !== curSym) doA();
  history.scrollRestoration = 'manual';
  window.addEventListener('popstate', onBack);
  clock();
  loadHolidays();
  setInterval(clock, 1000);
  setTimeout(checkAlerts, 5000);
  setInterval(checkAlerts, 30000);
  setInterval(buildTicker, 60000);
  setInterval(refreshDay, 60000);
  renderPanel();
  if (panelShown()) loadWatchData();
  // the panel is hidden on narrow windows, so fetch its prices when a wider window brings it back
  window.matchMedia('(min-width: 1081px)').addEventListener('change', function () { if (panelShown()) openWatch(); });
  setInterval(function () { if (panelShown() && !wlLoading && LIVE_MODE && nseSession(new Date(), nseHol).open) loadWatchData(); }, WL_FRESH_MS);
});
