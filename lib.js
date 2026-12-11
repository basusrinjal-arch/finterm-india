// lib.js - pure functions shared by the browser app and the test suite (tests/run.js).
// No DOM access here. In the browser these are plain globals; under Node they are
// exported via module.exports at the bottom.

// ---------- SAFETY ----------

// Escape text before it goes into innerHTML, so a typed symbol like <img onerror=...>
// renders as text instead of running.
function escapeHTML(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Yahoo-style tickers only: RELIANCE.NS, ^NSEI, INR=X, M&M.NS, BAJAJ-AUTO.NS.
// Returns the normalised symbol, or null if it isn't one.
var SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.&=\-_]{0,24}$/;
function normSymbol(input) {
  var s = String(input == null ? '' : input).toUpperCase().trim();
  return SYMBOL_RE.test(s) ? s : null;
}

// ---------- TIME / MARKET HOURS ----------

// Parts of a Date in India Standard Time (UTC+5:30, no daylight saving).
function istParts(date) {
  var t = new Date(date.getTime() + 330 * 60000);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(), dow: t.getUTCDay(), h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds() };
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function fmtISTTime(date) { var p = istParts(date); return pad2(p.h) + ':' + pad2(p.mi) + ':' + pad2(p.s) + ' IST'; }

// NSE normal session: Monday-Friday, 09:15-15:30 IST. Exchange holidays are NOT
// checked (no free, reliable holiday feed), so a holiday shows as "open".
function nseSession(date) {
  var p = istParts(date), mins = p.h * 60 + p.mi;
  if (p.dow === 0 || p.dow === 6) return { open: false, label: 'NSE closed (weekend)' };
  if (mins < 9 * 60) return { open: false, label: 'NSE closed (opens 09:15 IST)' };
  if (mins < 9 * 60 + 15) return { open: false, label: 'NSE pre-open' };
  if (mins < 15 * 60 + 30) return { open: true, label: 'NSE open' };
  return { open: false, label: 'NSE closed (after 15:30 IST)' };
}

// ---------- CACHE + CIRCUIT BREAKER (network robustness) ----------

// TTL cache that also shares in-flight promises, so five callers asking for the same
// URL at once cause one request, not five. Failed requests are not cached.
function createCache(nowFn) {
  nowFn = nowFn || function () { return Date.now(); };
  var store = {};
  return {
    get: function (key, ttlMs, factory) {
      var hit = store[key], now = nowFn();
      if (hit && (hit.pending || now - hit.t < ttlMs)) return hit.p;
      var entry = { t: now, pending: true };
      entry.p = Promise.resolve().then(factory).then(function (v) {
        entry.pending = false; entry.t = nowFn(); return v;
      }, function (e) {
        if (store[key] === entry) delete store[key];
        throw e;
      });
      store[key] = entry;
      return entry.p;
    },
    clear: function () { store = {}; },
    size: function () { return Object.keys(store).length; }
  };
}

// After `threshold` consecutive failures, report "open" (skip live calls) for
// `coolMs`, then let one call through to test the connection again.
function createBreaker(threshold, coolMs, nowFn) {
  nowFn = nowFn || function () { return Date.now(); };
  var fails = 0, openedAt = null;
  return {
    allow: function () {
      if (openedAt == null) return true;
      if (nowFn() - openedAt >= coolMs) { openedAt = null; fails = threshold - 1; return true; }
      return false;
    },
    success: function () { fails = 0; openedAt = null; },
    failure: function () { fails++; if (fails >= threshold && openedAt == null) openedAt = nowFn(); },
    state: function () { return openedAt == null ? 'closed' : 'open'; }
  };
}

// ---------- TECHNICAL INDICATORS ----------

function sma(d, n) { var out = []; for (var i = 0; i < d.length; i++) { if (i < n - 1) { out.push(null); continue; } var s = []; for (var j = i - n + 1; j <= i; j++) { if (d[j] != null) s.push(d[j]); } out.push(s.length ? Math.round((s.reduce(function (a, b) { return a + b; }, 0) / s.length) * 100) / 100 : null); } return out; }
function ema(d, n) { var k = 2 / (n + 1), p = null, out = []; for (var i = 0; i < d.length; i++) { var v = d[i]; if (v == null) { out.push(null); continue; } if (p == null) { p = v; out.push(v); continue; } p = Math.round((v * k + p * (1 - k)) * 100) / 100; out.push(p); } return out; }
function boll(d, n, m) { n = n || 20; m = m || 2; var out = []; for (var i = 0; i < d.length; i++) { if (i < n - 1) { out.push({ u: null, l: null }); continue; } var s = []; for (var j = i - n + 1; j <= i; j++) { if (d[j] != null) s.push(d[j]); } var mn = s.reduce(function (a, b) { return a + b; }, 0) / s.length; var sd = Math.sqrt(s.reduce(function (a, b) { return a + Math.pow(b - mn, 2); }, 0) / s.length); out.push({ u: Math.round((mn + m * sd) * 100) / 100, l: Math.round((mn - m * sd) * 100) / 100 }); } return out; }
function rsiCalc(d, n) { n = n || 14; var g = [], l = [], out = [null]; for (var i = 1; i < d.length; i++) { var diff = d[i] - d[i - 1]; g.push(diff > 0 ? diff : 0); l.push(diff < 0 ? -diff : 0); if (i < n) { out.push(null); continue; } var ag = 0, al = 0; for (var j = g.length - n; j < g.length; j++) { ag += g[j]; al += l[j]; } ag /= n; al /= n; out.push(al === 0 ? 100 : Math.round((100 - 100 / (1 + ag / al)) * 100) / 100); } return out; }
function macdCalc(d) { var e12 = ema(d, 12), e26 = ema(d, 26); var line = []; for (var i = 0; i < d.length; i++) { line.push((e12[i] != null && e26[i] != null) ? Math.round((e12[i] - e26[i]) * 100) / 100 : null); } var vals = []; for (var j = 0; j < line.length; j++) { if (line[j] != null) vals.push(line[j]); } var sig = ema(vals, 9); var si = 0, sigFull = []; for (var k = 0; k < line.length; k++) { if (line[k] == null) { sigFull.push(null); } else { sigFull.push(sig[si] != null ? sig[si] : null); si++; } } return { line: line, signal: sigFull }; }
function atrCalc(d, n) { n = n || 14; var tr = []; for (var i = 0; i < d.length; i++) { tr.push(i === 0 ? 0 : Math.abs(d[i] - (d[i - 1] || 0))); } return sma(tr, n); }
function lastVal(arr) { for (var i = arr.length - 1; i >= 0; i--) { if (arr[i] != null) return arr[i]; } return null; }

// ---------- OPTIONS (Black-Scholes) ----------

// Standard normal CDF (Abramowitz-Stegun 7.1.26, |error| < 1.5e-7).
function normCDF(x) {
  var a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  var sign = x < 0 ? -1 : 1; x = Math.abs(x) / Math.sqrt(2);
  var t = 1 / (1 + p * x);
  var y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

// European option on an index, no dividend yield. Theta per calendar day, vega per 1 vol point.
function bsm(S, K, T, r, sigma, type) {
  var sq = Math.sqrt(T);
  var d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / (sigma * sq);
  var d2 = d1 - sigma * sq;
  var npd1 = Math.exp(-d1 * d1 / 2) / Math.sqrt(2 * Math.PI);
  var gamma = npd1 / (S * sigma * sq), vega = S * npd1 * sq / 100, disc = K * Math.exp(-r * T);
  if (type === 'call') {
    return { price: S * normCDF(d1) - disc * normCDF(d2), delta: normCDF(d1), gamma: gamma, theta: (-S * npd1 * sigma / (2 * sq) - r * disc * normCDF(d2)) / 365, vega: vega };
  }
  return { price: disc * normCDF(-d2) - S * normCDF(-d1), delta: normCDF(d1) - 1, gamma: gamma, theta: (-S * npd1 * sigma / (2 * sq) + r * disc * normCDF(-d2)) / 365, vega: vega };
}

// ---------- BACKTEST ENGINE ----------
// Long/flat, one position at a time, whole shares.
// - Signals use the close of day k and fill on day k+1 (at the open if `opens` is
//   given, else at that day's close), so a trade never uses the price that produced it.
// - costBps is charged on each side (buy and sell) as a fraction of the trade value.
// - An open position at the end is valued net of the cost of selling it.
// - Sharpe is on daily returns in excess of rfAnnual (simple daily rate rf/252).

function strategySignals(closes, strat) {
  var n = closes.length, sig = new Array(n).fill(0); // +1 buy, -1 sell, 0 nothing
  var s20 = sma(closes, 20), s50 = sma(closes, 50), r = rsiCalc(closes), bb = boll(closes);
  var macdR = macdCalc(closes), ml = macdR.line, ms = macdR.signal;
  if (strat === 'buy_hold') { if (n > 1) sig[0] = 1; return sig; }
  for (var k = 1; k < n; k++) {
    var p = closes[k], prev = closes[k - 1], buy = false, sell = false;
    if (strat === 'sma_cross') { var s2 = s20[k], s5 = s50[k], ps2 = s20[k - 1], ps5 = s50[k - 1]; if (s2 && s5 && ps2 && ps5) { if (ps2 <= ps5 && s2 > s5) buy = true; if (ps2 >= ps5 && s2 < s5) sell = true; } }
    else if (strat === 'rsi_ob') { var rv = r[k], rp = r[k - 1]; if (rv != null && rp != null) { if (rp >= 30 && rv < 30) buy = true; if (rp <= 70 && rv > 70) sell = true; } }
    else if (strat === 'bb_bounce') { var bv = bb[k], bp = bb[k - 1]; if (bv && bp && bv.u != null && bp.u != null) { if (prev <= bp.l && p > bv.l) buy = true; if (prev >= bp.u && p < bv.u) sell = true; } }
    else if (strat === 'macd_cross') { var mv = ml[k], sv = ms[k], mp = ml[k - 1], sp = ms[k - 1]; if (mv != null && sv != null && mp != null && sp != null) { if (mp <= sp && mv > sv) buy = true; if (mp >= sp && mv < sv) sell = true; } }
    sig[k] = buy ? 1 : (sell ? -1 : 0);
  }
  return sig;
}

function runBacktest(closes, strat, capital, opts) {
  opts = opts || {};
  var c = (opts.costBps == null ? 15 : opts.costBps) / 10000;
  var rf = opts.rfAnnual || 0;
  var opens = opts.opens && opts.opens.length === closes.length ? opts.opens : null;
  var n = closes.length, sig = strategySignals(closes, strat);
  var cash = capital, shares = 0, entryCost = 0, pending = n > 0 ? sig[0] : 0; // day-0 signal fills on day 1
  var closedTrades = 0, wins = 0, costsPaid = 0, daysIn = 0;
  var equity = [capital], fills = [];
  for (var k = 1; k < n; k++) {
    var px = (opens && opens[k] > 0) ? opens[k] : closes[k];
    if (pending === 1 && shares === 0) {
      var q = Math.floor(cash / (px * (1 + c)));
      if (q > 0) { var cost = q * px * (1 + c); costsPaid += q * px * c; cash -= cost; shares = q; entryCost = cost; fills.push({ k: k, side: 'buy', px: px, qty: q }); }
    } else if (pending === -1 && shares > 0) {
      var proceeds = shares * px * (1 - c); costsPaid += shares * px * c;
      if (proceeds > entryCost) wins++;
      closedTrades++; cash += proceeds; fills.push({ k: k, side: 'sell', px: px, qty: shares }); shares = 0;
    }
    pending = sig[k];
    if (shares > 0) daysIn++;
    equity.push(cash + shares * closes[k]);
  }
  var last = closes[n - 1];
  var finalVal = cash + shares * last * (1 - c);
  var openPosition = shares > 0;
  equity[equity.length - 1] = finalVal;
  var maxDD = 0, peak = equity[0];
  for (var m = 0; m < equity.length; m++) { if (equity[m] > peak) peak = equity[m]; var dd = (peak - equity[m]) / peak; if (dd > maxDD) maxDD = dd; }
  var ex = [];
  for (var i = 1; i < equity.length; i++) ex.push(equity[i] / equity[i - 1] - 1 - rf / 252);
  var mean = ex.reduce(function (a, b) { return a + b; }, 0) / (ex.length || 1);
  var sd = ex.length > 1 ? Math.sqrt(ex.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / (ex.length - 1)) : 0;
  return {
    equity: equity, fills: fills, finalVal: finalVal, ret: (finalVal / capital - 1) * 100, maxDD: maxDD * 100,
    sharpe: sd > 0 ? mean / sd * Math.sqrt(252) : 0, closedTrades: closedTrades, openPosition: openPosition,
    winRate: closedTrades ? wins / closedTrades * 100 : null, costsPaid: costsPaid,
    exposure: (n > 1 ? daysIn / (n - 1) : 0) * 100
  };
}

// Dividend-adjust opens with the same factor Yahoo applies to the close that day.
function adjustOpens(opens, closes, adjCloses) {
  if (!opens || !adjCloses) return null;
  return opens.map(function (o, i) { return (o != null && closes[i]) ? o * adjCloses[i] / closes[i] : null; });
}

// ---------- STORAGE VALIDATION ----------

function finitePos(x) { return typeof x === 'number' && isFinite(x) && x > 0; }
function sanitizePortfolio(arr) {
  if (!Array.isArray(arr)) return [];
  var types = { stock: 1, etf: 1, bond: 1 };
  return arr.filter(function (p) { return p && normSymbol(p.sym) && finitePos(p.qty) && finitePos(p.cost); })
    .slice(0, 200)
    .map(function (p) { return { sym: normSymbol(p.sym), qty: p.qty, cost: p.cost, typ: types[p.typ] ? p.typ : 'stock', price: null, dayChg: null }; });
}
function sanitizeAlerts(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.filter(function (a) { return a && normSymbol(a.sym) && (a.cond === 'above' || a.cond === 'below') && finitePos(a.val); })
    .slice(0, 200)
    .map(function (a) {
      return { id: typeof a.id === 'number' ? a.id : Date.now() + Math.random(), sym: normSymbol(a.sym), cond: a.cond, val: a.val,
        triggered: !!a.triggered, hitPrice: finitePos(a.hitPrice) ? a.hitPrice : null, hitAt: typeof a.hitAt === 'number' ? a.hitAt : null };
    });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    escapeHTML: escapeHTML, normSymbol: normSymbol, istParts: istParts, fmtISTTime: fmtISTTime, nseSession: nseSession,
    createCache: createCache, createBreaker: createBreaker,
    sma: sma, ema: ema, boll: boll, rsiCalc: rsiCalc, macdCalc: macdCalc, atrCalc: atrCalc, lastVal: lastVal,
    normCDF: normCDF, bsm: bsm, strategySignals: strategySignals, runBacktest: runBacktest, adjustOpens: adjustOpens,
    sanitizePortfolio: sanitizePortfolio, sanitizeAlerts: sanitizeAlerts
  };
}
