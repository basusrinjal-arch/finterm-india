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

// NSE normal session: Monday-Friday, 09:15-15:30 IST, except the days in `holidays`
// ({ '2026-12-25': 'Christmas' }, from data/market.json). Without that list, only weekends
// count as closed. The one-hour Diwali session is not covered.
function nseSession(date, holidays) {
  var p = istParts(date), mins = p.h * 60 + p.mi;
  if (p.dow === 0 || p.dow === 6) return { open: false, label: 'NSE closed (weekend)' };
  var hol = holidays && holidays[p.y + '-' + pad2(p.mo) + '-' + pad2(p.d)];
  if (hol) return { open: false, label: 'NSE closed (' + (hol.length <= 20 ? hol : 'holiday') + ')', holiday: hol };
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
// Wilder's RSI, as broker charts show it: a plain average of the first n moves, then each new day
// counts for 1/n of the average.
function rsiCalc(d, n) {
  n = n || 14;
  var ag = 0, al = 0, out = [];
  for (var i = 0; i < d.length; i++) {
    var diff = i ? d[i] - d[i - 1] : 0, g = Math.max(diff, 0), l = Math.max(-diff, 0);
    if (i <= n) { ag += g / n; al += l / n; }
    else { ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n; }
    out.push(i < n ? null : al === 0 ? 100 : Math.round((100 - 100 / (1 + ag / al)) * 100) / 100);
  }
  return out;
}
function macdCalc(d, fast, slow, sigN) { var e12 = ema(d, fast || 12), e26 = ema(d, slow || 26); var line = []; for (var i = 0; i < d.length; i++) { line.push((e12[i] != null && e26[i] != null) ? Math.round((e12[i] - e26[i]) * 100) / 100 : null); } var vals = []; for (var j = 0; j < line.length; j++) { if (line[j] != null) vals.push(line[j]); } var sig = ema(vals, sigN || 9); var si = 0, sigFull = []; for (var k = 0; k < line.length; k++) { if (line[k] == null) { sigFull.push(null); } else { sigFull.push(sig[si] != null ? sig[si] : null); si++; } } return { line: line, signal: sigFull }; }
// Average true range, Wilder's definition as charting sites use it. A day's true range is its high
// minus low, stretched to the previous close if the price gapped. h: { prices, highs, lows }.
// All null when there are no highs and lows (simulated prices): closes alone understate it.
function atrCalc(h, n) {
  n = n || 14;
  var c = h.prices, out = [], sum = 0, atr = null;
  var has = function (a) { return !!a && a.some(function (v) { return v != null; }); };
  if (!has(h.highs) || !has(h.lows)) return c.map(function () { return null; });
  for (var i = 0; i < c.length; i++) {
    var hi = Math.max(h.highs[i] != null ? h.highs[i] : c[i], c[i]), lo = Math.min(h.lows[i] != null ? h.lows[i] : c[i], c[i]);
    if (i > 0) { hi = Math.max(hi, c[i - 1]); lo = Math.min(lo, c[i - 1]); }
    if (i < n) { sum += hi - lo; if (i === n - 1) atr = sum / n; }
    else atr = (atr * (n - 1) + hi - lo) / n;
    out.push(atr == null ? null : Math.round(atr * 100) / 100);
  }
  return out;
}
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

// Settings each strategy uses by default, and the ranges the walk-forward test tunes over.
var STRATEGY_DEFAULTS = { sma_cross: { fast: 20, slow: 50 }, rsi_ob: { lo: 30, hi: 70 }, bb_bounce: { n: 20, k: 2 }, macd_cross: { fast: 12, slow: 26, sig: 9 } };
var STRATEGY_GRID = (function () {
  var g = { sma_cross: [], rsi_ob: [], bb_bounce: [], macd_cross: [] };
  [10, 20, 30, 50].forEach(function (f) { [50, 100, 150, 200].forEach(function (s) { if (f < s) g.sma_cross.push({ fast: f, slow: s }); }); });
  [20, 25, 30, 35].forEach(function (lo) { [65, 70, 75, 80].forEach(function (hi) { g.rsi_ob.push({ lo: lo, hi: hi }); }); });
  [10, 20, 30].forEach(function (n) { [1.5, 2, 2.5].forEach(function (k) { g.bb_bounce.push({ n: n, k: k }); }); });
  [[8, 21], [12, 26], [19, 39]].forEach(function (fs) { [5, 9].forEach(function (s) { g.macd_cross.push({ fast: fs[0], slow: fs[1], sig: s }); }); });
  return g;
})();
function strategyParamLabel(strat, p) {
  p = p || STRATEGY_DEFAULTS[strat];
  if (!p) return '';
  if (strat === 'sma_cross') return 'SMA ' + p.fast + '/' + p.slow;
  if (strat === 'rsi_ob') return 'RSI ' + p.lo + '/' + p.hi;
  if (strat === 'bb_bounce') return 'BB ' + p.n + ', ' + p.k + ' sd';
  if (strat === 'macd_cross') return 'MACD ' + p.fast + '/' + p.slow + '/' + p.sig;
  return '';
}

function strategySignals(closes, strat, params) {
  var n = closes.length, sig = new Array(n).fill(0); // +1 buy, -1 sell, 0 nothing
  if (strat === 'buy_hold') { if (n > 1) sig[0] = 1; return sig; }
  var P = params || STRATEGY_DEFAULTS[strat] || {};
  // Only the indicator the strategy needs is computed (the walk-forward test runs dozens of settings).
  var s20 = strat === 'sma_cross' ? sma(closes, P.fast) : null, s50 = strat === 'sma_cross' ? sma(closes, P.slow) : null;
  var r = strat === 'rsi_ob' ? rsiCalc(closes) : null, bb = strat === 'bb_bounce' ? boll(closes, P.n, P.k) : null;
  var macdR = strat === 'macd_cross' ? macdCalc(closes, P.fast, P.slow, P.sig) : null, ml = macdR && macdR.line, ms = macdR && macdR.signal;
  for (var k = 1; k < n; k++) {
    var p = closes[k], prev = closes[k - 1], buy = false, sell = false;
    if (strat === 'sma_cross') { var s2 = s20[k], s5 = s50[k], ps2 = s20[k - 1], ps5 = s50[k - 1]; if (s2 && s5 && ps2 && ps5) { if (ps2 <= ps5 && s2 > s5) buy = true; if (ps2 >= ps5 && s2 < s5) sell = true; } }
    else if (strat === 'rsi_ob') { var rv = r[k], rp = r[k - 1]; if (rv != null && rp != null) { if (rp >= P.lo && rv < P.lo) buy = true; if (rp <= P.hi && rv > P.hi) sell = true; } }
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
  var n = closes.length, sig = opts.signals && opts.signals.length === n ? opts.signals : strategySignals(closes, strat, opts.params);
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

// Walk-forward test: the history is cut into test windows of `test` days. Before each
// one, every setting in the strategy's grid is backtested on the `train` days just
// before it, and the best (highest return after costs) trades the window. The windows
// are traded as one continuous account, so a position can run from one into the next.
// Also returns, over exactly the same unseen days: the best single setting picked with
// hindsight, the default setting, and buy-and-hold.
function walkForward(closes, strat, capital, opts) {
  opts = opts || {};
  var grid = STRATEGY_GRID[strat];
  var n = closes.length, train = opts.train || 252, test = opts.test || 126;
  if (!grid || n < train + test) return null;
  var opens = opts.opens && opts.opens.length === n ? opts.opens : null;
  function run(sig, from, to, s) {
    return runBacktest(closes.slice(from, to + 1), s || strat, capital, { costBps: opts.costBps, rfAnnual: opts.rfAnnual,
      opens: opens ? opens.slice(from, to + 1) : null, signals: sig ? sig.slice(from, to + 1) : null });
  }
  var sigs = grid.map(function (p) { return strategySignals(closes, strat, p); });
  var combined = new Array(n).fill(0), windows = [];
  for (var s = train; s < n - 1; s += test) {
    var e = Math.min(n - 1, s + test - 1), best = 0, bestRet = -Infinity;
    for (var g = 0; g < grid.length; g++) { var tr = run(sigs[g], s - train, s - 1).ret; if (tr > bestRet) { bestRet = tr; best = g; } }
    for (var k = s; k <= e; k++) combined[k] = sigs[best][k];
    windows.push({ from: s, to: e, params: grid[best], trainRet: bestRet });
  }
  var s0 = train, wf = run(combined, s0, n - 1);
  windows.forEach(function (w) {
    var a = w.from === s0 ? wf.equity[0] : wf.equity[w.from - s0 - 1], b = wf.equity[w.to - s0];
    w.testRet = (b / a - 1) * 100;
  });
  var hind = null;
  grid.forEach(function (p, g) { var r = run(sigs[g], s0, n - 1); if (!hind || r.ret > hind.res.ret) hind = { params: p, res: r }; });
  return { from: s0, windows: windows, wf: wf, hindsight: hind, gridSize: grid.length,
    def: run(strategySignals(closes, strat), s0, n - 1), bh: run(null, s0, n - 1, 'buy_hold') };
}

// The cost per side (basis points) at which a strategy stops beating buying and holding, both paying
// the same cost: 0 if it is behind even with no costs, null if it is still ahead at maxBps.
function breakEvenCost(closes, strat, capital, opts, maxBps) {
  opts = opts || {};
  var sig = strategySignals(closes, strat, opts.params), lo = 0, hi = maxBps || 500;
  function ahead(bps) {
    var o = { costBps: bps, rfAnnual: opts.rfAnnual, opens: opts.opens };
    return runBacktest(closes, strat, capital, { costBps: bps, rfAnnual: opts.rfAnnual, opens: opts.opens, signals: sig }).ret > runBacktest(closes, 'buy_hold', capital, o).ret;
  }
  if (!ahead(0)) return 0;
  if (ahead(hi)) return null;
  while (hi - lo > 0.5) { var mid = (lo + hi) / 2; if (ahead(mid)) lo = mid; else hi = mid; }
  return lo;
}
// Fewer finished trades than this and a good result may only be luck.
var ENOUGH_TRADES = 20;
// The three questions a backtest should answer, in plain words. x: { res, bh } from runBacktest, wf from
// walkForward (null = history too short), edge from breakEvenCost, costBps. A strategy that is behind gets
// "No"; one that is ahead on too few trades gets "Not proven". Returns [{ q, a, level, d }].
function backtestAnswers(x) {
  function did(v) { return (v >= 0 ? 'made ' : 'lost ') + Math.abs(v).toFixed(1) + '%'; }
  function cost(bps) { return (bps / 100).toFixed(2) + '%'; }
  function trades(n) { return n === 0 ? 'no finished trades' : n === 1 ? 'only 1 finished trade' : 'only ' + n + ' finished trades'; }
  function luck(n) { return ' But that is from ' + trades(n) + ', so it could be luck.'; }
  function judge(ok, n) { return !ok ? ['No', 'bad'] : n < ENOUGH_TRADES ? ['Not proven', 'mid'] : ['Yes', 'good']; }
  var out = [], few = x.res.closedTrades < ENOUGH_TRADES, w = x.wf;
  function add(q, v, d) { out.push({ q: q, a: v[0], level: v[1], d: d }); }
  var beat = x.res.ret > x.bh.ret;
  // ahead of a falling share, but down all the same
  var v1 = beat && !few && x.res.ret < 0 ? ['Yes, but it lost money', 'mid'] : judge(beat, x.res.closedTrades);
  add('Did it beat just holding the share?', v1, 'It ' + did(x.res.ret) + ' after costs. Holding ' + did(x.bh.ret) + '.' + (beat && few ? luck(x.res.closedTrades) : ''));
  var unseen = 'Did it work on days it hadn\'t seen?';
  if (!w) add(unseen, ['Not tested', 'none'], 'This needs more history: a year to choose the settings, then later days to try them on. Pick 2 or 5 years.');
  else {
    var ok = w.wf.ret > 0 && w.wf.ret > w.bh.ret;
    add(unseen, judge(ok, w.wf.closedTrades), 'With settings chosen only from earlier prices, it ' + did(w.wf.ret) + ' on the days after. Holding ' + did(w.bh.ret) + ' on those days.' + (ok && w.wf.closedTrades < ENOUGH_TRADES ? luck(w.wf.closedTrades) : ''));
  }
  var how = 'How high could costs go before the edge is gone?', per = ' each time it buys or sells';
  if (x.edge === 0) add(how, ['No edge', 'bad'], 'It is behind holding even with no costs at all.');
  else if (x.edge == null) add(how, ['Above 5%', 'good'], 'It stays ahead of holding even at 5%' + per + '. You entered ' + cost(x.costBps) + '.' + (few ? ' With so few trades, that proves little.' : ''));
  else add(how, ['About ' + cost(x.edge), !beat ? 'bad' : few ? 'mid' : 'good'], 'Above that' + per + ', holding does better. You entered ' + cost(x.costBps) + (beat ? '.' : ', which is already too much.') + (few ? ' With so few trades, this is only a rough guide.' : ''));
  return out;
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
  return arr.filter(function (a) { return a && normSymbol(a.sym) && alertValueOk(a.cond, a.val); })
    .slice(0, 200)
    .map(function (a) {
      var num = function (x) { return typeof x === 'number' && isFinite(x) ? x : null; };
      return { id: typeof a.id === 'number' ? a.id : Date.now() + Math.random(), sym: normSymbol(a.sym), cond: a.cond, val: a.val,
        triggered: !!a.triggered, hitPrice: finitePos(a.hitPrice) ? a.hitPrice : null, hitAt: typeof a.hitAt === 'number' ? a.hitAt : null,
        armed: !!a.armed, hitValue: num(a.hitValue), last: num(a.last) };
    });
}

// ---------- TRANSACTIONS (FIFO) + XIRR ----------
// The portfolio is a list of dated buys and sells. Holdings, average cost and realised
// profit are derived from it with first-in-first-out matching (the order Indian tax
// rules use for shares and fund units). Positions saved before transactions existed
// become undated buys.

var ASSET_TYPES = { stock: 1, etf: 1, bond: 1, mf: 1 };
function isISODate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  var d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function isMfCode(s) { return /^\d{3,8}$/.test(String(s == null ? '' : s)); }
// Mutual funds are identified by their AMFI scheme code; everything else by Yahoo symbol.
function assetSym(sym, typ) { return typ === 'mf' ? (isMfCode(sym) ? String(sym) : null) : normSymbol(sym); }
function round6(x) { return Math.round(x * 1e6) / 1e6; }

function sanitizeTxns(arr) {
  if (!Array.isArray(arr)) return [];
  var out = [], seen = {}, maxId = 0;
  arr.forEach(function (t) {
    if (!t || out.length >= 2000) return;
    var typ = ASSET_TYPES[t.typ] ? t.typ : 'stock', sym = assetSym(t.sym, typ);
    if (!sym || (t.side !== 'buy' && t.side !== 'sell') || !finitePos(t.qty) || !finitePos(t.price)) return;
    var id = typeof t.id === 'number' && isFinite(t.id) && t.id > 0 && !seen[t.id] ? t.id : null;
    if (id != null) { seen[id] = 1; maxId = Math.max(maxId, id); }
    out.push({ id: id, sym: sym, typ: typ, side: t.side, qty: t.qty, price: t.price,
      date: isISODate(t.date) ? t.date : null,
      name: typeof t.name === 'string' && t.name.trim() ? t.name.trim().slice(0, 150) : null });
  });
  out.forEach(function (t) { if (t.id == null) t.id = ++maxId; });
  return out;
}
// Positions saved by older versions ({sym, qty, cost, typ}) become undated buys.
function legacyToTxns(arr) {
  return sanitizePortfolio(arr).map(function (p, i) {
    return { id: i + 1, sym: p.sym, typ: p.typ, side: 'buy', qty: p.qty, price: p.cost, date: null, name: null };
  });
}
// Undated (legacy) transactions sort first, then by date, then in the order entered.
function cmpTxn(a, b) {
  var da = a.date || '', db = b.date || '';
  return da < db ? -1 : da > db ? 1 : a.id - b.id;
}
function holdingKey(t) { return t.typ === 'mf' ? 'mf:' + t.sym : t.sym; }

// Returns { holdings: [{key, sym, typ, name, qty, cost, invested, realised, nTx}],
//           realised, errors: [{id, sym, msg}] }. A sell larger than the holding at
// that date is reported in errors and ignored.
function buildHoldings(txns) {
  var book = {}, order = [], realised = 0, errors = [];
  txns.slice().sort(cmpTxn).forEach(function (t) {
    var k = holdingKey(t), h = book[k];
    if (!h) { h = book[k] = { key: k, sym: t.sym, typ: t.typ, name: null, lots: [], realised: 0, nTx: 0 }; order.push(k); }
    h.nTx++;
    if (t.name) h.name = t.name;
    if (t.typ !== 'mf') h.typ = t.typ;
    if (t.side === 'buy') { h.lots.push({ qty: t.qty, price: t.price }); return; }
    var held = h.lots.reduce(function (s, l) { return s + l.qty; }, 0);
    if (t.qty > held + 1e-9) {
      errors.push({ id: t.id, sym: t.sym, msg: 'a sale of ' + round6(t.qty) + (t.date ? ' on ' + t.date : '') + ' is more than the ' + round6(held) + ' held then' });
      return;
    }
    var left = t.qty, costOut = 0;
    while (left > 1e-12 && h.lots.length) {
      var lot = h.lots[0], use = Math.min(lot.qty, left);
      costOut += use * lot.price; lot.qty -= use; left -= use;
      if (lot.qty <= 1e-9) h.lots.shift();
    }
    var gain = t.qty * t.price - costOut;
    h.realised += gain; realised += gain;
  });
  var holdings = [];
  order.forEach(function (k) {
    var h = book[k], qty = 0, invested = 0;
    h.lots.forEach(function (l) { qty += l.qty; invested += l.qty * l.price; });
    if (qty > 1e-9) holdings.push({ key: k, sym: h.sym, typ: h.typ, name: h.name, qty: round6(qty), cost: invested / qty, invested: invested, realised: h.realised, nTx: h.nTx });
  });
  return { holdings: holdings, realised: realised, errors: errors };
}

// Annualised internal rate of return of dated cash flows [{date, amt}] (money paid in
// is negative). Bisection on NPV, so it converges whenever the answer is bracketed;
// null when there is no sign change (e.g. no money out, or everything on one day).
function yearFrac(d0, d) { return (Date.parse(d + 'T00:00:00Z') - Date.parse(d0 + 'T00:00:00Z')) / (365 * 86400000); }
function xirr(flows) {
  var f = (flows || []).filter(function (x) { return x && isISODate(x.date) && typeof x.amt === 'number' && isFinite(x.amt) && x.amt !== 0; });
  if (f.length < 2 || !f.some(function (x) { return x.amt < 0; }) || !f.some(function (x) { return x.amt > 0; })) return null;
  var d0 = f.reduce(function (m, x) { return x.date < m ? x.date : m; }, f[0].date);
  var t = f.map(function (x) { return yearFrac(d0, x.date); });
  if (Math.max.apply(null, t) === 0) return null; // all on one day: no time, no rate
  function npv(r) { var s = 0; for (var i = 0; i < f.length; i++) s += f[i].amt / Math.pow(1 + r, t[i]); return s; }
  var lo = -0.9999, hi = 1, flo = npv(lo), fhi = npv(hi);
  while (fhi * flo > 0 && hi < 1e6) { hi *= 4; fhi = npv(hi); }
  if (!isFinite(flo) || !isFinite(fhi) || flo * fhi > 0) return null;
  for (var it = 0; it < 300; it++) {
    var mid = (lo + hi) / 2, fm = npv(mid);
    if (fm === 0 || hi - lo < 1e-12) return mid;
    if (fm * flo > 0) { lo = mid; flo = fm; } else { hi = mid; }
  }
  return (lo + hi) / 2;
}
// Cash flows for XIRR: each buy (out), each sell (in), and today's value of what is
// still held (in). Needs every transaction dated and every holding priced.
function portfolioCashflows(txns, holdings, today) {
  if (!txns.length) return { flows: null, reason: 'empty' };
  if (txns.some(function (t) { return !t.date; })) return { flows: null, reason: 'undated' };
  if (holdings.some(function (h) { return !(h.price > 0); })) return { flows: null, reason: 'prices' };
  var flows = txns.map(function (t) { return { date: t.date, amt: (t.side === 'buy' ? -1 : 1) * t.qty * t.price }; });
  var tv = holdings.reduce(function (s, h) { return s + h.qty * h.price; }, 0);
  if (tv > 0) flows.push({ date: today, amt: tv });
  var first = txns.reduce(function (m, t) { return t.date < m ? t.date : m; }, txns[0].date);
  return { flows: flows, firstDate: first, years: yearFrac(first, today) };
}

// The portfolio's value on every Nifty trading day, next to the same cash flows put into the
// Nifty 50. txns must all be dated; hists maps holdingKey -> {dates, prices} (ascending ISO
// dates); holdings without one are left out, with their trades. The chart starts on the first
// trade, or later if a history (or the Nifty's) starts later: anything held then counts as put in
// at that day's value. A purchase puts its cost into the Nifty on the first trading day on or
// after its date; a sale takes out the same fraction of the Nifty account as it took of the
// portfolio's value that day, so neither side can go below zero.
// Returns null without trades or prices, else { dates, value, nifty, invested, keys, left }.
function growthSeries(txns, hists, bench) {
  if (!bench || !bench.dates || bench.dates.length < 2) return null;
  var tx = (txns || []).filter(function (t) { var h = hists[holdingKey(t)]; return t.date && h && h.dates && h.dates.length; }).sort(cmpTxn);
  var left = [];
  (txns || []).forEach(function (t) { var k = holdingKey(t); if (!hists[k] && left.indexOf(k) < 0) left.push(k); });
  if (!tx.length) return null;
  var keys = [];
  tx.forEach(function (t) { var k = holdingKey(t); if (keys.indexOf(k) < 0) keys.push(k); });
  var start = tx[0].date;
  keys.forEach(function (k) { if (hists[k].dates[0] > start) start = hists[k].dates[0]; });
  if (bench.dates[0] > start) start = bench.dates[0];
  var axis = [], bp = [];
  for (var i = 0; i < bench.dates.length; i++) if (bench.dates[i] >= start && bench.prices[i] > 0) { axis.push(bench.dates[i]); bp.push(bench.prices[i]); }
  if (axis.length < 2) return null;
  var qty = {}, ptr = {}, px = {};
  keys.forEach(function (k) { qty[k] = 0; ptr[k] = 0; px[k] = null; });
  function valueNow() { var v = 0; keys.forEach(function (k) { if (qty[k] && px[k]) v += qty[k] * px[k]; }); return v; }
  var out = { dates: axis, value: [], nifty: [], invested: [], keys: keys, left: left };
  var j = 0, units = 0, invested = 0;
  // trades before the start become the opening position, valued on the first day
  while (j < tx.length && tx[j].date < axis[0]) { var t0 = tx[j++], k0 = holdingKey(t0); qty[k0] += (t0.side === 'buy' ? 1 : -1) * t0.qty; }
  for (var d = 0; d < axis.length; d++) {
    var day = axis[d];
    keys.forEach(function (k) { var h = hists[k]; while (ptr[k] < h.dates.length && h.dates[ptr[k]] <= day) { if (h.prices[ptr[k]] > 0) px[k] = h.prices[ptr[k]]; ptr[k]++; } });
    if (d === 0) { invested = valueNow(); units = invested / bp[0]; }
    while (j < tx.length && tx[j].date <= day) {
      var t = tx[j++], k = holdingKey(t), amt = t.qty * t.price;
      if (t.side === 'buy') { qty[k] += t.qty; invested += amt; units += amt / bp[d]; }
      else {
        var before = valueNow();
        units *= 1 - (before > 0 ? Math.min(1, amt / before) : 1);
        qty[k] = Math.max(0, qty[k] - t.qty); invested -= amt;
      }
    }
    out.value.push(valueNow()); out.nifty.push(units * bp[d]); out.invested.push(invested);
  }
  return out;
}

// ---------- MUTUAL FUNDS (AMFI NAVs via mfapi.in) ----------
// mfapi.in republishes AMFI's daily NAV file as JSON: { meta: {scheme_name, ...},
// data: [{date: 'dd-mm-yyyy', nav: '123.45'}, newest first] }.
function parseMfapi(d) {
  if (!d || !d.meta || !Array.isArray(d.data)) return null;
  var rows = [];
  d.data.forEach(function (r) {
    var m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(r && r.date), v = parseFloat(r && r.nav);
    if (m && v > 0 && isFinite(v)) rows.push({ date: m[3] + '-' + m[2] + '-' + m[1], nav: v });
  });
  rows.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  rows = rows.filter(function (r, i) { return i === 0 || r.date !== rows[i - 1].date; });
  if (!rows.length) return null;
  return { name: String(d.meta.scheme_name || '').slice(0, 150), code: String(d.meta.scheme_code || ''),
    dates: rows.map(function (r) { return r.date; }), prices: rows.map(function (r) { return r.nav; }) };
}

// ---------- FUND SEARCH ----------
// Matches what people type against AMFI scheme names. Every word typed must match a word
// of the name: the whole word, its start ("flex" -> Flexi), part of it, two words run
// together ("smallcap" -> Small Cap), or the word with a typo ("parekh" -> Parikh: one
// letter for words of 4-6 letters, two from 7). A number is matched against scheme codes.
function fundWords(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}
// Levenshtein distance, giving up (returning max + 1) once it must exceed max.
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  var prev = [], cur, i, j;
  for (j = 0; j <= b.length; j++) prev[j] = j;
  for (i = 1; i <= a.length; i++) {
    cur = [i]; var rowMin = i;
    for (j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
// list: [[code, name, category], ...] as in data/funds.json
function prepareFunds(list) {
  return (Array.isArray(list) ? list : []).filter(function (f) { return Array.isArray(f) && isMfCode(f[0]) && f[1]; }).map(function (f) {
    var name = String(f[1]), words = fundWords(name), pairs = [];
    for (var i = 0; i + 1 < words.length; i++) pairs.push(words[i] + words[i + 1]);
    return { code: String(f[0]), name: name, cat: String(f[2] || ''), words: words, pairs: pairs, rank: 0,
      growth: /growth|cumulative/i.test(name) && !/idcw|dividend|bonus/i.test(name), direct: /direct/i.test(name) };
  });
}
// NSE ETFs and government securities, rows as in data/exchange.json:
// [symbol, name, category, traded value Rs cr, close?, close date?]. The symbol and the
// category count as words too ("niftybees", "sgb", "t bill"), and busier ones rank first.
function prepareListed(list) {
  return (Array.isArray(list) ? list : []).filter(function (r) { return Array.isArray(r) && normSymbol(r[0]) && r[1]; }).map(function (r) {
    var sym = normSymbol(r[0]), name = String(r[1]), cat = String(r[2] || '');
    var words = fundWords(name).concat(fundWords(sym.replace(/\.(NS|BO)$/, '')), fundWords(cat)), pairs = [];
    for (var i = 0; i + 1 < words.length; i++) pairs.push(words[i] + words[i + 1]);
    var close = +r[4], item = { code: sym, name: name, cat: cat, words: words, pairs: pairs, rank: +r[3] || 0, growth: false, direct: false };
    if (close > 0 && isISODate(r[5])) { item.close = close; item.date = r[5]; }
    if (isISODate(r[6])) item.maturity = r[6];
    // ETFs have live prices, so their close is kept apart: it is only for when those don't load.
    // nav is the fund's own value of one unit, on its date, with the price at that day's close.
    if (!isISODate(r[6]) && +r[6] > 0 && item.close) {
      item.last = { close: item.close, date: item.date, prev: +r[6] }; delete item.close; delete item.date;
      if (+r[7] > 0 && isISODate(r[8]) && +r[9] > 0) item.nav = { nav: +r[7], date: r[8], close: +r[9], gap: +r[9] / +r[7] - 1 };
    }
    return item;
  });
}
// How well one typed word matches the fund: { s: score (0 = no match), at: first name word used, end: last }.
function tokenMatch(tok, f) {
  // no typos in numbers: 2032 is not a misspelt 2033, it is another bond
  var m = { s: 0, at: -1, end: -1 }, typos = /^\d+$/.test(tok) ? 0 : tok.length >= 7 ? 2 : tok.length >= 4 ? 1 : 0;
  function take(s, at, end) { if (s > m.s) { m.s = s; m.at = at; m.end = end; } }
  for (var i = 0; i < f.words.length && m.s < 4; i++) {
    var w = f.words[i];
    if (w === tok) take(4, i, i);
    else if (w.indexOf(tok) === 0) take(3, i, i);
    else if (tok.length >= 3 && w.indexOf(tok) > 0) take(2, i, i);
    else if (typos && m.s < 1.5) {
      if (editDistance(tok, w, typos) <= typos) take(1.5, i, i);
      else if (w.length > tok.length && editDistance(tok, w.slice(0, tok.length), typos) <= typos) take(1.2, i, i);
    }
  }
  if (m.s < 4 && tok.length > 3) for (var k = 0; k < f.pairs.length; k++) {
    if (f.pairs[k] === tok) { take(4, k, k + 1); break; }
    if (f.pairs[k].indexOf(tok) === 0) take(3, k, k + 1);
  }
  return m;
}
// Best matches first (words typed in the name's own order count extra); among equal matches
// growth plans before IDCW, Direct before Regular, shorter names first.
// exact: every typed word must be a word of the name or start one, with no typos forgiven.
function searchFunds(prepared, query, limit, exact) {
  limit = limit || 12;
  var q = String(query == null ? '' : query).trim(), hits = [];
  if (!q) return [];
  if (/^\d+$/.test(q)) {
    prepared.forEach(function (f) { if (isMfCode(f.code) && f.code.indexOf(q) === 0) hits.push({ f: f, s: f.code === q ? 2 : 1 }); });
  }
  if (!hits.length) {   // words; also numbers that are not scheme codes, like "2033"
    var toks = fundWords(q);
    if (!toks.length) return [];
    prepared.forEach(function (f) {
      var total = 0, prevEnd = -2;
      for (var t = 0; t < toks.length; t++) {
        var m = tokenMatch(toks[t], f);
        if (!m.s || (exact && m.s < 3)) return;
        total += m.s + (m.at === prevEnd + 1 ? 0.75 : 0);
        prevEnd = m.end;
      }
      hits.push({ f: f, s: total });
    });
  }
  hits.sort(function (a, b) {
    return b.s - a.s || b.f.rank - a.f.rank || (b.f.growth - a.f.growth) || (b.f.direct - a.f.direct) || a.f.name.length - b.f.name.length || (a.f.name < b.f.name ? -1 : 1);
  });
  return hits.slice(0, limit).map(function (h) {
    var r = { code: h.f.code, name: h.f.name, cat: h.f.cat };
    if (h.f.close) { r.close = h.f.close; r.date = h.f.date; }
    return r;
  });
}

// ---------- ONE FUND, MANY VERSIONS ----------
// AMFI lists each version of a fund as a scheme of its own: "X Fund - Direct Plan - Growth",
// "X Fund - Regular Plan - Monthly IDCW". Split into the fund's name and the version.
function splitFundName(name) {
  name = String(name == null ? '' : name).trim();
  var m = /^(.+?)\s+-[\s-]*((?:direct|regular)\b.*)$/i.exec(name) || /^(.+?)\s+-[\s-]*((?:growth|idcw|bonus|cumulative|daily|weekly|fortnightly|monthly|quarterly|annual)\b.*)$/i.exec(name);
  if (!m) return { base: name, version: '' };
  var seen = {}, words = m[2].toLowerCase().replace(/income distribution\s*(cum|and|&)\s*capital withdrawal/g, 'idcw').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(function (w) {
    if (!w || w === 'plan' || w === 'option' || seen[w]) return false;
    return (seen[w] = true);
  });
  var v = words.map(function (w) { return w === 'idcw' ? 'IDCW' : w; }).join(' ').replace(/^(direct|regular) /, '$1, ');
  return { base: m[1].replace(/[\s-]+$/, ''), version: v.charAt(0).toUpperCase() + v.slice(1) };
}
// Versions that pay money out (or give bonus units) drop in NAV when they do, so their NAV says
// little about what the fund earned.
function fundPaysOut(name) { return /idcw|dividend(?! yield)|income distribution|\bbonus\b/i.test(name || ''); }
// AMFI's 67 categories in the handful of groups people look for. null for ETFs, which have a list of their own.
var FUND_TYPES = ['Large cap', 'Large & mid cap', 'Mid cap', 'Small cap', 'Flexi cap', 'Multi cap', 'Focused, value and dividend yield', 'Tax saver (ELSS)', 'Sector and theme', 'Index funds', 'Hybrid (shares and debt)', 'Debt', 'Liquid and overnight', 'Funds of funds', 'Invests abroad', 'Retirement, children and life cycle'];
function fundType(cat) {
  var c = String(cat || '');
  if (/life cycle|retirement|child/i.test(c)) return FUND_TYPES[15];
  if (/^index/i.test(c)) return 'Index funds';
  if (/^fof/i.test(c)) return /overseas/i.test(c) ? 'Invests abroad' : 'Funds of funds';
  if (/\betfs?\b/i.test(c)) return null;
  if (/hybrid|balanced|asset allocation|arbitrage|equity savings/i.test(c)) return FUND_TYPES[10];
  if (/large & mid/i.test(c)) return 'Large & mid cap';
  var cap = /^(large|mid|small|flexi|multi) cap$/i.exec(c);
  if (cap) return cap[1].charAt(0).toUpperCase() + cap[1].slice(1).toLowerCase() + ' cap';
  if (/elss/i.test(c)) return 'Tax saver (ELSS)';
  if (/focused|value|contra|dividend yield/i.test(c)) return FUND_TYPES[6];
  if (/sectoral|thematic/i.test(c)) return 'Sector and theme';
  return /liquid|overnight|money market/i.test(c) ? 'Liquid and overnight' : 'Debt';
}
// prepared: from prepareFunds. Each fund once, with its versions; `code` is the version to open
// first (growth before payouts, direct before regular). byCode finds the fund of any scheme.
function groupFunds(prepared) {
  var by = {}, list = [], byCode = {};
  (prepared || []).forEach(function (f) {
    var sp = splitFundName(f.name), key = fundWords(sp.base).join(' ') + '|' + f.cat, g = by[key];
    if (!g) { g = by[key] = { name: sp.base, cat: f.cat, type: fundType(f.cat), versions: [] }; list.push(g); }
    g.versions.push({ code: f.code, name: f.name, label: sp.version || 'Only version', s: (f.growth ? 2 : 0) + (f.direct ? 1 : 0) });
    byCode[f.code] = g;
    // among equal matches, the types most people hold come first: "hdfc" finds its large cap fund before its gilt fund
    f.rank = g.type ? FUND_TYPES.length - FUND_TYPES.indexOf(g.type) : 0;
  });
  list.forEach(function (g) {
    g.versions.sort(function (a, b) { return b.s - a.s || (a.label < b.label ? -1 : a.label > b.label ? 1 : a.code - b.code); });
    g.code = g.versions[0].code;
  });
  list.sort(function (a, b) { var x = a.name.toLowerCase(), y = b.name.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; });
  return { list: list, byCode: byCode };
}
// Each fund once, as the version that matched best.
function searchFundGroups(prepared, groups, query, n, exact) {
  var seen = [], out = [];
  searchFunds(prepared, query, 400, exact).forEach(function (h) {
    var g = groups.byCode[h.code];
    if (out.length >= n || !g || seen.indexOf(g) >= 0) return;
    seen.push(g);
    out.push({ kind: 'mf', sym: h.code, name: g.name, full: h.name, cat: g.cat, type: g.type, version: splitFundName(h.name).version });
  });
  return out;
}
// Shares, indices, ETFs, funds and government bonds in one search, kept in that order.
// src: { stocks: prepareStocks(), etf and govt: prepareListed(), funds: prepareFunds(), groups: groupFunds() },
// any of them missing until its list has loaded. Typos are forgiven only if nothing else fits.
function searchEverything(src, text, n) {
  n = n || 10;
  var etfs = {}; (src.etf || []).forEach(function (f) { etfs[f.code] = f; });
  function listedHits(list, kind, exact) {
    return searchFunds(list || [], text, n, exact).map(function (h) { return { kind: kind, sym: h.code, name: h.name, cat: h.cat }; });
  }
  function rest(exact) {
    return [listedHits(src.etf, 'etf', exact), src.groups ? searchFundGroups(src.funds, src.groups, text, n, exact).filter(function (h) { return h.type || isMfCode(String(text).trim()); }) : [], listedHits(src.govt, 'bond', exact)];
  }
  var strong = [], weak = [];
  searchStocks(src.stocks || [], text, n).forEach(function (h) {
    if (!etfs[h.sym]) (h.kind <= 2 ? strong : weak).push({ kind: h.sym.charAt(0) === '^' ? 'index' : 'stock', sym: h.sym, name: h.name });
  });
  var r = rest(true);
  if (!strong.length && !weak.length && !r[0].length && !r[1].length && !r[2].length) r = rest(false);
  var all = [strong, r[0], r[1], r[2], weak], take = [5, 2, 4, 2, 0].map(function (q, i) { return Math.min(q, all[i].length); });
  // room left over goes to shares first, then funds, ETFs, bonds and the weaker matches
  function used() { return take.reduce(function (t, x) { return t + x; }, 0); }
  while (used() > n) { for (var k = 4; k >= 0; k--) if (take[k]) { take[k]--; break; } }
  [0, 2, 1, 3, 4].forEach(function (i) { take[i] += Math.min(n - used(), all[i].length - take[i]); });
  return all.reduce(function (out, list, i) { return out.concat(list.slice(0, take[i])); }, []);
}

// ---------- A FUND'S FIGURES ----------
// h: { dates, prices } of NAVs, oldest first. Yearly returns use the same dates as fundVsIndex.
// A NAV that changes by half or more in a day is a change of face value (or a mistake in the
// data), not a return, so only the days after the last one count; `cut` is its date.
function fundFigures(h) {
  var n = h && h.prices ? h.prices.length : 0;
  if (!n) return null;
  var from = 0, cut = null;
  for (var i = 1; i < n; i++) { var k = h.prices[i] / h.prices[i - 1]; if (k > 1.5 || k < 0.5) { from = i; cut = h.dates[i]; } }
  var d = h.dates.slice(from), p = h.prices.slice(from), m = p.length, last = p[m - 1], own = { dates: d, prices: p };
  var r = fundVsIndex(own, own), yrs = {}, span = daysBetween(d[0], d[m - 1]) / 365.25, w = drawdowns(p).worst;
  [1, 3, 5].forEach(function (y) { yrs[y] = r && r.years[y] ? r.years[y][0] : null; });
  return { hist: own, nav: last, date: d[m - 1], prevChg: m > 1 ? last - p[m - 2] : null, prevPct: m > 1 ? (last / p[m - 2] - 1) * 100 : null, cut: cut, start: d[0], years: yrs,
    since: span >= 1 ? Math.pow(last / p[0], 1 / span) - 1 : null,
    fall: w.depth < 0 ? { pct: w.depth / 100, from: d[w.from], to: d[w.to], back: w.back == null ? null : d[w.back] } : null };
}
// What amt put in at the start of the last `months` (0 = all) became, in the fund and in the index.
// The index is left out (null) if it has no price for the first day.
function growthLines(h, idx, months, amt) {
  var end = h.dates[h.dates.length - 1], start = months ? addMonths(end, -months) : h.dates[0], i = 0, j = -1;
  while (i < h.dates.length - 1 && h.dates[i] < start) i++;
  var dates = h.dates.slice(i), base = h.prices[i], b0 = idx ? valueOnOrBefore(idx.dates, idx.prices, dates[0], 10) : null;
  return { dates: dates, short: !!months && daysBetween(start, dates[0]) > 10, fund: h.prices.slice(i).map(function (x) { return x / base * amt; }),
    index: !b0 ? null : dates.map(function (d) { while (j + 1 < idx.dates.length && idx.dates[j + 1] <= d) j++; return idx.prices[j] / b0 * amt; }) };
}

// ---------- INDICATOR ALERTS ----------
// price above/below a level; RSI(14) below/above a level; price crossing its N-day
// moving average; today's volume at least X times its 20-day average.
var ALERT_CONDS = { above: 'price', below: 'price', rsi_below: 'rsi', rsi_above: 'rsi', ma_up: 'ma', ma_down: 'ma', vol_spike: 'vol' };
function alertValueOk(cond, val) {
  var k = ALERT_CONDS[cond];
  if (!k || !finitePos(val)) return false;
  if (k === 'rsi') return val < 100;
  if (k === 'ma') return val >= 5 && val <= 200 && Math.round(val) === val;
  if (k === 'vol') return val > 1 && val <= 20;
  return true;
}
function isCrossAlert(cond) { return cond === 'ma_up' || cond === 'ma_down'; }
// Reading of an indicator alert on daily history {prices, volumes} (latest bar last).
// Returns { value, state } where state is whether the condition holds now, or null
// when there isn't enough data.
function indicatorReading(cond, val, hist) {
  var p = (hist && hist.prices) || [], k = ALERT_CONDS[cond];
  if (k === 'rsi') {
    if (p.length < 16) return null;
    var r = lastVal(rsiCalc(p, 14));
    return r == null ? null : { value: r, state: cond === 'rsi_below' ? r < val : r > val };
  }
  if (k === 'ma') {
    if (p.length < val + 1) return null;
    var m = lastVal(sma(p, val)), last = p[p.length - 1];
    return m == null ? null : { value: m, price: last, state: cond === 'ma_up' ? last > m : last < m };
  }
  if (k === 'vol') {
    var v = (hist && hist.volumes) || [], n = v.length;
    if (n < 21 || !(v[n - 1] > 0)) return null;
    var prev = v.slice(n - 21, n - 1).filter(function (x) { return x > 0; });
    if (prev.length < 15) return null;
    var avg = mean(prev), ratio = v[n - 1] / avg;
    return { value: ratio, state: ratio >= val };
  }
  return null;
}
// A crossing alert has to see the condition false once ("armed") before it can fire, so
// "crosses above the 200-day average" doesn't fire just because the price is already above.
function stepAlert(a, state) {
  if (isCrossAlert(a.cond) && !a.armed) return { armed: !state, fire: false };
  return { armed: true, fire: !!state };
}

// ---------- WATCHLIST + COMPARISON ----------

function sanitizeWatch(arr) {
  if (!Array.isArray(arr)) return [];
  var out = [];
  arr.forEach(function (s) { var n = normSymbol(s); if (n && out.indexOf(n) < 0 && out.length < 50) out.push(n); });
  return out;
}
// Price against its range over the closes given (closing prices, not intraday extremes).
function watchStats(closes) {
  var c = (closes || []).filter(function (x) { return typeof x === 'number' && isFinite(x) && x > 0; });
  if (!c.length) return null;
  var last = c[c.length - 1], hi = Math.max.apply(null, c), lo = Math.min.apply(null, c);
  return { price: last, hi: hi, lo: lo, fromHi: last / hi - 1, fromLo: last / lo - 1 };
}
// SVG polyline points for a sparkline w x h pixels.
function sparkPoints(values, w, h) {
  var v = (values || []).filter(function (x) { return typeof x === 'number' && isFinite(x); });
  if (v.length < 2) return '';
  var lo = Math.min.apply(null, v), hi = Math.max.apply(null, v), span = hi - lo || 1;
  return v.map(function (x, i) { return (i * w / (v.length - 1)).toFixed(1) + ',' + (h - 1 - (x - lo) / span * (h - 2)).toFixed(1); }).join(' ');
}
// Two aligned price series: total return, annualised volatility and worst fall of
// each, and the correlation of their daily returns.
function compareStats(pa, pb) {
  function one(p) { var r = simpleReturns(p); return { ret: p[p.length - 1] / p[0] - 1, vol: stdev(r) * Math.sqrt(252), dd: maxDrawdown(p), r: r }; }
  var a = one(pa), b = one(pb), va = covar(a.r, a.r), vb = covar(b.r, b.r);
  var corr = va > 0 && vb > 0 ? covar(a.r, b.r) / Math.sqrt(va * vb) : null;
  return { a: { ret: a.ret, vol: a.vol, dd: a.dd }, b: { ret: b.ret, vol: b.vol, dd: b.dd }, corr: corr, days: a.r.length };
}

// ---------- SIP / GOAL PLANNER ----------
// Contributions go in at the start of each month; a step-up raises the monthly amount
// once a year. Returns are compounded monthly at the rate equivalent to the annual one.

function monthlyRate(annual) { return Math.pow(1 + annual, 1 / 12) - 1; }
// Corpus at the end of each month, [0] = starting amount.
function sipPath(monthly, months, annual, stepUp, existing) {
  var r = monthlyRate(annual), v = existing || 0, amt = monthly, path = [v];
  for (var m = 0; m < months; m++) {
    if (m > 0 && m % 12 === 0) amt *= 1 + (stepUp || 0);
    v = (v + amt) * (1 + r); path.push(v);
  }
  return path;
}
// Monthly amount (in the first year) needed to reach `target` rupees in `years`.
function sipRequired(target, years, annual, existing, stepUp) {
  var months = Math.round(years * 12);
  var gap = target - sipPath(0, months, annual, 0, existing).pop();
  if (gap <= 0) return 0;
  return gap / sipPath(1, months, annual, stepUp, 0).pop();
}
// Seeded random numbers, so a simulation gives the same answer every time it runs.
function mulberry32(seed) {
  var a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    var t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Final corpus in `paths` simulated markets with monthly lognormal returns whose
// expected annual return is `mean` and annual volatility `vol`. Sorted ascending.
function goalSimulation(o) {
  var rnd = mulberry32(o.seed || 1), months = Math.round(o.years * 12), paths = o.paths || 2000;
  var sm = o.vol / Math.sqrt(12), mu = Math.log(1 + o.mean) / 12 - sm * sm / 2, out = [];
  for (var p = 0; p < paths; p++) {
    var v = o.existing || 0, amt = o.monthly;
    for (var m = 0; m < months; m++) {
      if (m > 0 && m % 12 === 0) amt *= 1 + (o.stepUp || 0);
      var z = Math.sqrt(-2 * Math.log(rnd() || 1e-12)) * Math.cos(2 * Math.PI * rnd());
      v = (v + amt) * Math.exp(mu + sm * z);
    }
    out.push(v);
  }
  return out.sort(function (a, b) { return a - b; });
}
// The same simulated markets, year by year. A SIP's outcome is (what the savings grow to) +
// (monthly amount) x (what Rs 1 a month grows to), so each path is kept as those two parts and
// any monthly amount can be read off it. Returns:
//   bands   { q: [value at year 0, 1, ...] } for each q in o.qs, at o.monthly
//   sipFor  (target, chance) -> the smallest monthly amount that reaches target in that share of paths
function goalFan(o) {
  var rnd = mulberry32(o.seed || 1), years = Math.round(o.years), paths = o.paths || 2000;
  var sm = o.vol / Math.sqrt(12), mu = Math.log(1 + o.mean) / 12 - sm * sm / 2, byYear = [], ends = [];
  for (var y = 0; y <= years; y++) byYear.push([]);
  for (var p = 0; p < paths; p++) {
    var a = o.existing || 0, b = 0, amt = 1;
    byYear[0].push(a);
    for (var m = 0; m < years * 12; m++) {
      if (m > 0 && m % 12 === 0) amt *= 1 + (o.stepUp || 0);
      var z = Math.sqrt(-2 * Math.log(rnd() || 1e-12)) * Math.cos(2 * Math.PI * rnd()), g = Math.exp(mu + sm * z);
      a *= g; b = (b + amt) * g;
      if ((m + 1) % 12 === 0) byYear[(m + 1) / 12].push(a + b * o.monthly);
    }
    ends.push([a, b]);
  }
  var bands = {};
  byYear.forEach(function (v) { v.sort(function (x, y) { return x - y; }); });
  (o.qs || [0.1, 0.5, 0.9]).forEach(function (q) { bands[q] = byYear.map(function (v) { return percentile(v, q); }); });
  return { bands: bands, sipFor: function (target, chance) {
    var need = ends.map(function (e) { return Math.max(0, (target - e[0]) / e[1]); }).sort(function (x, y) { return x - y; });
    return need[Math.min(need.length - 1, Math.max(0, Math.ceil(chance * need.length) - 1))];
  } };
}
function percentile(sorted, q) {
  if (!sorted.length) return null;
  var pos = q * (sorted.length - 1), lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// ---------- STRESS TEST ----------
// Past Indian sell-offs. The exact peak and trough are found in the Nifty 50's own daily
// closes inside each window, not assumed.
var STRESS_WINDOWS = [
  { name: '2008 global financial crisis', from: '2008-01-01', to: '2008-12-31' },
  { name: '2020 Covid crash', from: '2020-01-01', to: '2020-06-30' },
  { name: '2021-22 rate-hike sell-off', from: '2021-10-01', to: '2022-07-31' },
  { name: '2024-25 correction', from: '2024-09-01', to: '2025-04-30' }
];
// Largest peak-to-trough fall within [from, to]: { fall (negative), peakDate, troughDate }.
function worstFall(dates, prices, from, to) {
  var peak = null, peakD = null, best = null;
  for (var i = 0; i < dates.length; i++) {
    if (dates[i] < from || dates[i] > to || !(prices[i] > 0)) continue;
    if (peak == null || prices[i] > peak) { peak = prices[i]; peakD = dates[i]; }
    var dd = prices[i] / peak - 1;
    if (!best || dd < best.fall) best = { fall: dd, peakDate: peakD, troughDate: dates[i] };
  }
  return best && best.fall < 0 ? best : null;
}
// Price on the last date <= d, if that date is no more than tolDays earlier.
function valueOnOrBefore(dates, prices, d, tolDays) {
  for (var i = dates.length - 1; i >= 0; i--) {
    if (dates[i] <= d) {
      return (Date.parse(d + 'T00:00:00Z') - Date.parse(dates[i] + 'T00:00:00Z')) / 86400000 <= tolDays && prices[i] > 0 ? prices[i] : null;
    }
  }
  return null;
}
// items: [{ value, hist: {dates, prices} | null, beta | null }]. Each holding's own move
// between the Nifty's peak and trough when it has prices for both days, otherwise its
// beta times the Nifty's fall. pct is over the holdings that could be measured.
function stressEstimate(items, scen) {
  var covered = 0, change = 0, actual = 0, est = 0, per = [];
  items.forEach(function (it) {
    var m = null, how = null;
    if (it.hist) {
      var a = valueOnOrBefore(it.hist.dates, it.hist.prices, scen.peakDate, 7), b = valueOnOrBefore(it.hist.dates, it.hist.prices, scen.troughDate, 7);
      if (a && b) { m = b / a - 1; how = 'actual'; }
    }
    if (m == null && it.beta != null && isFinite(it.beta)) { m = it.beta * scen.fall; how = 'beta'; }
    if (m != null) { covered += it.value; change += it.value * m; if (how === 'actual') actual++; else est++; }
    per.push({ move: m, how: how });
  });
  return { change: change, pct: covered > 0 ? change / covered : null, covered: covered, actual: actual, est: est, per: per };
}
// Beta of an asset against a benchmark over their last `days` common daily returns.
function betaAgainst(asset, bench, days) {
  var al = alignSeries([asset, bench]);
  var n = al.dates.length;
  if (n < 60) return null;
  var from = Math.max(0, n - 1 - (days || 252));
  var ra = simpleReturns(al.prices[0].slice(from)), rb = simpleReturns(al.prices[1].slice(from)), vb = covar(rb, rb);
  return vb > 0 ? covar(ra, rb) / vb : null;
}

// ---------- BACKUP ----------

var BACKUP_APP = 'finterm-india';
function makeBackup(data, nowIso) {
  var lists = sanitizeLists(data.lists), active = lists.lists[lists.active]; // watchlist: for older versions of the site
  return { app: BACKUP_APP, version: 1, exportedAt: nowIso, transactions: data.txns || [], alerts: data.alerts || [], watchlist: active.syms, watchlists: lists, targets: data.targets || {}, drawn: data.drawn || {} };
}
// Validates a parsed backup file. Throws an Error with a readable message if it can't be used.
function readBackup(obj) {
  if (!obj || typeof obj !== 'object' || obj.app !== BACKUP_APP) throw new Error('This file is not a FINTERM INDIA backup.');
  if (obj.version !== 1) throw new Error('This backup was made by a different version of FINTERM INDIA (version ' + obj.version + ').');
  var txns = sanitizeTxns(obj.transactions), alerts = sanitizeAlerts(obj.alerts), many = obj.watchlists && Array.isArray(obj.watchlists.lists);
  // a backup from before there were several lists has just the one
  var lists = sanitizeLists(many ? obj.watchlists : { lists: [{ name: 'My picks', syms: obj.watchlist }] });
  function len(a) { return Array.isArray(a) ? a.length : 0; }
  function total(ls) { return ls.reduce(function (n, l) { return n + len(l && l.syms); }, 0); }
  var bad = buildHoldings(txns).errors;
  if (bad.length) throw new Error('The backup can\'t be used: for ' + bad[0].sym + ', ' + bad[0].msg + '.');
  return { txns: txns, alerts: alerts, lists: lists, targets: sanitizeTargets(obj.targets), drawn: sanitizeDrawn(obj.drawn),
    dropped: len(obj.transactions) - txns.length + len(obj.alerts) - alerts.length + (many ? total(obj.watchlists.lists) : len(obj.watchlist)) - total(lists.lists) };
}

// ---------- PORTFOLIO RISK ----------
// All inputs are plain arrays. Returns are simple daily returns; annualised with 252
// trading days. Nothing here fetches data.

function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
function covar(a, b) {
  var n = Math.min(a.length, b.length); if (n < 2) return 0;
  var ma = mean(a.slice(0, n)), mb = mean(b.slice(0, n)), s = 0;
  for (var i = 0; i < n; i++) s += (a[i] - ma) * (b[i] - mb);
  return s / (n - 1);
}
function stdev(a) { return Math.sqrt(covar(a, a)); }
function simpleReturns(p) { var r = []; for (var i = 1; i < p.length; i++) r.push(p[i] / p[i - 1] - 1); return r; }

// Keep only the dates every series has, in order. series: [{dates:[], prices:[]}, ...]
// Returns { dates, prices: [[...], ...] } with prices[j] aligned to dates for series j.
function alignSeries(series) {
  if (!series.length) return { dates: [], prices: [] };
  var maps = series.map(function (s) { var m = {}; for (var i = 0; i < s.dates.length; i++) if (s.prices[i] > 0) m[s.dates[i]] = s.prices[i]; return m; });
  var dates = series[0].dates.filter(function (d) { return maps.every(function (m) { return m[d] != null; }); });
  dates = dates.filter(function (d, i) { return i === 0 || d !== dates[i - 1]; });
  return { dates: dates, prices: maps.map(function (m) { return dates.map(function (d) { return m[d]; }); }) };
}

function covMatrix(rets) { return rets.map(function (a) { return rets.map(function (b) { return covar(a, b); }); }); }
function corrMatrix(cov) { return cov.map(function (row, i) { return row.map(function (c, j) { var d = Math.sqrt(cov[i][i] * cov[j][j]); return d > 0 ? c / d : (i === j ? 1 : 0); }); }); }
function matVec(m, v) { return m.map(function (row) { var s = 0; for (var j = 0; j < v.length; j++) s += row[j] * v[j]; return s; }); }
function portVariance(w, cov) { var cw = matVec(cov, w), s = 0; for (var i = 0; i < w.length; i++) s += w[i] * cw[i]; return s; }

// Share of portfolio variance from each holding: w_i (Cov w)_i / (w' Cov w). Sums to 1.
function riskContributions(w, cov) {
  var cw = matVec(cov, w), v = portVariance(w, cov);
  return w.map(function (wi, i) { return v > 0 ? wi * cw[i] / v : 0; });
}

// Historical one-day VaR: the loss exceeded on (1 - level) of days, as a positive fraction.
function historicalVaR(rets, level) {
  if (!rets.length) return 0;
  var s = rets.slice().sort(function (a, b) { return a - b; });
  var pos = (1 - (level || 0.95)) * (s.length - 1), lo = Math.floor(pos), hi = Math.ceil(pos);
  var q = s[lo] + (s[hi] - s[lo]) * (pos - lo);
  return Math.max(0, -q);
}
function maxDrawdown(values) {
  var peak = values[0], dd = 0;
  for (var i = 0; i < values.length; i++) { if (values[i] > peak) peak = values[i]; var d = (peak - values[i]) / peak; if (d > dd) dd = d; }
  return dd;
}

// Risk of holding the current quantities over the aligned history.
// qty[j] shares of series j; bench (optional) aligned benchmark prices.
function portfolioRisk(prices, qty, bench) {
  var n = prices[0].length, values = [];
  for (var t = 0; t < n; t++) { var v = 0; for (var j = 0; j < prices.length; j++) v += qty[j] * prices[j][t]; values.push(v); }
  var r = simpleReturns(values);
  var last = prices.map(function (p, j) { return qty[j] * p[n - 1]; });
  var total = last.reduce(function (a, b) { return a + b; }, 0);
  var w = last.map(function (x) { return total > 0 ? x / total : 0; });
  var rets = prices.map(simpleReturns), cov = covMatrix(rets);
  var out = {
    days: r.length, value: total, weights: w, annVol: stdev(r) * Math.sqrt(252),
    var95: historicalVaR(r, 0.95), maxDD: maxDrawdown(values),
    cov: cov, corr: corrMatrix(cov), riskShare: riskContributions(w, cov),
    assetVol: rets.map(function (x) { return stdev(x) * Math.sqrt(252); }), beta: null
  };
  if (bench) { var rb = simpleReturns(bench), vb = covar(rb, rb); out.beta = vb > 0 ? covar(r, rb) / vb : null; }
  return out;
}

// ---------- ALLOCATION ----------

// Euclidean projection onto { w : sum w = 1, 0 <= w_i <= cap } (bisection on the shift).
function projectCappedSimplex(v, cap) {
  var n = v.length; cap = Math.max(cap == null ? 1 : cap, 1 / n);
  var lo = Math.min.apply(null, v) - cap, hi = Math.max.apply(null, v);
  function sumAt(tau) { var s = 0; for (var i = 0; i < n; i++) s += Math.min(cap, Math.max(0, v[i] - tau)); return s; }
  for (var it = 0; it < 100; it++) { var mid = (lo + hi) / 2; if (sumAt(mid) > 1) lo = mid; else hi = mid; }
  var tau = (lo + hi) / 2;
  return v.map(function (x) { return Math.min(cap, Math.max(0, x - tau)); });
}

function equalWeights(n) { var w = []; for (var i = 0; i < n; i++) w.push(1 / n); return w; }

// Per-holding cap for the minimum-volatility mix: 40% from three holdings up. With two,
// any cap below 100% would pin both weights at 50% once raised to the 1/n floor, making
// "minimum volatility" just equal weight, so two holdings are left uncapped.
function minVolCap(n) { return n >= 3 ? 0.4 : 1; }

// Long-only minimum variance with a per-holding cap, by projected gradient descent.
function minVarianceWeights(cov, cap) {
  var n = cov.length, w = equalWeights(n);
  var tr = 0; for (var i = 0; i < n; i++) tr += cov[i][i];
  var step = tr > 0 ? 1 / (2 * tr) : 1; // 1/L with L <= 2*trace bounds the gradient's Lipschitz constant
  for (var it = 0; it < 5000; it++) {
    var g = matVec(cov, w).map(function (x) { return 2 * x; });
    var next = projectCappedSimplex(w.map(function (wi, k) { return wi - step * g[k]; }), cap);
    var moved = 0; for (var k = 0; k < n; k++) moved += Math.abs(next[k] - w[k]);
    w = next; if (moved < 1e-12) break;
  }
  return w;
}

// Equal risk contribution (risk parity), multiplicative fixed-point updates.
function riskParityWeights(cov) {
  var n = cov.length, w = cov.map(function (row, i) { return row[i] > 0 ? 1 / Math.sqrt(row[i]) : 1; });
  var s = w.reduce(function (a, b) { return a + b; }, 0); w = w.map(function (x) { return x / s; });
  for (var it = 0; it < 2000; it++) {
    var rc = riskContributions(w, cov), worst = 0;
    w = w.map(function (wi, i) { worst = Math.max(worst, Math.abs(rc[i] - 1 / n)); return rc[i] > 0 ? wi * Math.sqrt((1 / n) / rc[i]) : wi; });
    s = w.reduce(function (a, b) { return a + b; }, 0); w = w.map(function (x) { return x / s; });
    if (worst < 1e-10) break;
  }
  return w;
}

// ---------- CSV ----------
// RFC 4180 quoting. Text cells that start with = + - @ (and are not numbers) get a
// leading apostrophe so Excel/Sheets don't run them as formulas.
function csvCell(x) {
  if (x == null) return '';
  if (typeof x === 'number') return isFinite(x) ? String(x) : '';
  var s = String(x);
  if (/^[=+\-@\t\r]/.test(s) && isNaN(Number(s))) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCSV(rows) { return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n'; }

// ---------- DAY CHANGE ----------

// Day change for a quote from Yahoo's chart endpoint, as a consistent rupee/% pair.
// Yahoo often sends regularMarketChangePercent without regularMarketChange or
// previousClose; chartPreviousClose is NOT a day-earlier price (it is the close before
// the requested range, e.g. three months back), so it is never used here.
function quoteDayChange(price, meta, closes) {
  function num(x) { return typeof x === 'number' && isFinite(x); }
  meta = meta || {};
  if (!(price > 0)) return { chg: null, chgPct: null };
  var pct = meta.regularMarketChangePercent, chg = meta.regularMarketChange;
  if (num(pct) && pct > -100) {
    return { chg: num(chg) ? chg : price - price / (1 + pct / 100), chgPct: pct };
  }
  var c = (closes || []).filter(num);
  var prev = meta.previousClose > 0 ? meta.previousClose : num(chg) ? price - chg : c.length >= 2 ? c[c.length - 2] : null;
  if (!(prev > 0)) return { chg: null, chgPct: null };
  if (!num(chg)) chg = price - prev;
  return { chg: chg, chgPct: chg / prev * 100 };
}

// ---------- HEATMAP (live day changes) ----------

// Yahoo symbol behind each heatmap tile. NSE stocks not listed here are KEY.NS.
var HEATMAP_YAHOO = {
  NIFTY50: '^NSEI', SENSEX: '^BSESN', NIFTYBANK: '^NSEBANK', NIFTYIT: '^CNXIT', NIFTYAUTO: '^CNXAUTO',
  NIFTYFMCG: '^CNXFMCG', NIFTYPHARMA: '^CNXPHARMA', NIFTYMETAL: '^CNXMETAL', NIFTYREALTY: '^CNXREALTY',
  NIFTYENERGY: '^CNXENERGY', NIFTYMIDCAP: '^NSEMDCP50', NIFTYSMLCAP: '^CNXSC',
  SPX: '^GSPC', DJI: '^DJI', IXIC: '^IXIC', N225: '^N225', HSI: '^HSI', FTSE: '^FTSE', DAX: '^GDAXI',
  SSE: '000001.SS', KOSPI: '^KS11', BVSP: '^BVSP', AXJO: '^AXJO'
};
function heatmapYahooSymbol(key) { return HEATMAP_YAHOO[key] || key + '.NS'; }

// Day change in % from one entry of Yahoo's spark endpoint: Yahoo's own figure when it
// gives one (its daily bars for NSE indices are sometimes out of step), otherwise the
// last two closes. null when neither is usable.
function sparkDayChange(entry) {
  if (!entry) return null;
  var p = entry.fulldayChangePercent;
  if (typeof p === 'number' && isFinite(p)) return p;
  var c = (entry.close || []).filter(function (x) { return typeof x === 'number' && isFinite(x); });
  if (c.length < 2 || !(c[c.length - 2] > 0)) return null;
  return (c[c.length - 1] / c[c.length - 2] - 1) * 100;
}

// Groups symbols into spark requests of at most `size`. Symbols with '&' (M&M.NS) go in
// `single`: the CORS proxy decodes the query string, so '&' would split the symbol list.
function sparkBatches(syms, size) {
  var batches = [], single = [], cur = [];
  syms.forEach(function (s) {
    if (s.indexOf('&') > -1) { if (single.indexOf(s) < 0) single.push(s); return; }
    if (cur.indexOf(s) > -1 || batches.some(function (b) { return b.indexOf(s) > -1; })) return;
    cur.push(s);
    if (cur.length === size) { batches.push(cur); cur = []; }
  });
  if (cur.length) batches.push(cur);
  return { batches: batches, single: single };
}

// ---------- NSE figures (data/stocks.json) ----------
// P/E, market cap and dividend yield as NSE published them, for a Yahoo-style symbol, or null
// if NSE has no row for it (ETFs, BSE-only shares, foreign symbols). They are as of st.date,
// so they are shown with that date, never as live. EPS is worked back from the close and P/E.
function nseFigures(st, sym) {
  if (!st) return null;
  function own(o, k) { return o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : null; }
  var ix = own(st.index, sym);
  if (ix) return { pe: ix[0], eps: null, divYield: ix[1], mcapCr: null, date: ix[6] || st.date }; // SENSEX, from BSE, has its own date
  var r = /\.NS$/.test(sym) ? own(st.stocks, sym.slice(0, -3)) : null;
  if (!r) return null;
  return { pe: r[3], eps: r[3] > 0 ? Math.round(r[0] / r[3] * 100) / 100 : null, divYield: r[4], mcapCr: r[2], date: st.date };
}

// ---------- STOCK SEARCH ----------
// Every NSE company (data/stocks.json) plus the short directory in data.js, whose names win and
// which adds the indices. Each entry keeps the forms it is matched on.
function searchWords(s) { return String(s == null ? '' : s).toUpperCase().replace(/'/g, '').split(/[^A-Z0-9]+/).filter(function (w) { return w && !/^(AND|THE|OF|LTD|LIMITED)$/.test(w); }); }
function prepareStocks(dir, st) {
  var seen = {}, out = [];
  function add(sym, name, cap) {
    if (seen[sym]) return;
    var words = searchWords(name);
    seen[sym] = true;
    out.push({ sym: sym, name: name, cap: cap, tick: searchWords(sym.replace(/\.(NS|BO)$/, '')).join(''), words: words, run: words.join(''), init: words.map(function (w) { return w[0]; }).join('') });
  }
  var rows = (st && st.stocks) || {};
  (dir || []).forEach(function (d) {
    var r = /\.NS$/.test(d.sym) ? rows[d.sym.slice(0, -3)] : null;
    add(d.sym, d.name, d.sym.charAt(0) === '^' ? Infinity : r ? r[2] : 0);
  });
  Object.keys(rows).forEach(function (s) { if (rows[s][5]) add(s + '.NS', rows[s][5], rows[s][2]); });
  return out;
}
// The best n matches, largest company first within each kind of match:
//   0  the symbol itself                            tcs
//   1  the start of the symbol or name, or initials tata, info, sbi
//   2  every word starts a word of the name         tata mot, steel jindal
//   3  letters anywhere in the name or symbol       leyland
//   4  one letter wrong, only if nothing else fits  relianse
function searchStocks(list, text, n) {
  var words = searchWords(String(text == null ? '' : text).trim().replace(/\.(NS|BO)$/i, '')), q = words.join('');
  if (!q) return [];
  function hits(kindOf) {
    return list.map(function (e) { return { e: e, k: kindOf(e) }; }).filter(function (h) { return h.k >= 0; })
      .sort(function (a, b) { return a.k - b.k || (b.e.cap === a.e.cap ? 0 : b.e.cap - a.e.cap) || (a.e.name < b.e.name ? -1 : 1); }).slice(0, n || 8);
  }
  var out = hits(function (e) {
    if (e.tick === q) return 0;
    if (e.tick.indexOf(q) === 0 || e.run.indexOf(q) === 0 || (q.length > 2 && (e.init === q || e.init + 'L' === q))) return 1;
    var left = e.words.slice(); // each typed word needs a word of its own, so "m&m" isn't Tata Motors
    if (words.every(function (w) { for (var i = 0; i < left.length; i++) if (left[i].indexOf(w) === 0) { left.splice(i, 1); return true; } return false; })) return 2;
    return q.length > 2 && (e.run.indexOf(q) >= 0 || e.tick.indexOf(q) >= 0) ? 3 : -1;
  });
  if (!out.length && q.length > 4) out = hits(function (e) {
    return words.every(function (w) { return e.words.some(function (x) { return x.indexOf(w) === 0 || (w.length > 3 && editDistance(w, x, 1) <= 1); }); }) ? 4 : -1;
  });
  return out.map(function (h) { return { sym: h.e.sym, name: h.e.name, kind: h.k }; });
}

// ---------- LINKS ----------
// The part of the address after #, so a screen can be linked to and the back button works:
//   #TCS  #TCS/technical  #500325.BO  #portfolio
//   #fund/122639
// Tools use lower case. A symbol is on NSE unless it says otherwise. Funds go by AMFI code.
var TAB_LINKS = { t: 'technical', fc: 'forecast', bt: 'backtest', opt: 'options', hm: 'heatmap', sc: 'screener', earn: 'earnings', news: 'news', mac: 'macro', wl: 'watchlist', al: 'alerts', port: 'portfolio', plan: 'planner', size: 'position-size' };
var STOCK_TABS = ['a', 't', 'fc', 'bt'];
function linkFor(tab, sym) {
  if (STOCK_TABS.indexOf(tab) < 0) return '#' + TAB_LINKS[tab];
  if (isMfCode(sym)) return '#fund/' + sym;
  return '#' + encodeURIComponent(String(sym).replace(/\.NS$/, '')) + (tab === 'a' ? '' : '/' + TAB_LINKS[tab]);
}
// { tab, sym } with sym null for tools that aren't about one stock, or null if it isn't a link
function readLink(hash) {
  var parts;
  try { parts = decodeURIComponent(String(hash || '').replace(/^#/, '')).split('/'); } catch (e) { return null; }
  function tabNamed(s) { return Object.keys(TAB_LINKS).filter(function (k) { return TAB_LINKS[k] === s; })[0]; }
  if (parts[0].toLowerCase() === 'fund' && parts.length === 2 && isMfCode(parts[1])) return { tab: 'a', sym: parts[1] };
  var tab = tabNamed(parts[0]);
  if (tab && STOCK_TABS.indexOf(tab) < 0) return parts.length === 1 ? { tab: tab, sym: null } : null;
  var sym = normSymbol(parts[0]);
  tab = parts.length === 1 ? 'a' : tabNamed(parts[1]);
  if (!sym || parts.length > 2 || STOCK_TABS.indexOf(tab) < 0) return null;
  return { tab: tab, sym: /[.^=]/.test(sym) ? sym : sym + '.NS' };
}

// The last NSE close of an ETF or bond in data/exchange.json as a quote, or null.
function listedQuote(item) {
  var c = item && (item.last || (item.close ? { close: item.close, date: item.date } : null));
  if (!c) return null;
  var chg = c.prev > 0 ? c.close - c.prev : null;
  return { sym: item.code, name: item.name, price: c.close, chg: chg, chgPct: chg == null ? null : chg / c.prev * 100, src: 'close', asOf: c.date };
}

// ---------- ANNUAL RESULTS (data/results.json) ----------
// A company's last full year as it filed it with NSE, Rs crore, or null. kind is company, bank,
// lender (NBFC) or insurer: only a plain company has debt and an operating margin here, as
// borrowing is what the others trade in. roe and debtEq are of the money shareholders have in it
// at the year end; growth is a year, over the three years before.
function resultsOf(rs, sym) {
  var r = rs && rs.results && /\.NS$/.test(sym) && Object.prototype.hasOwnProperty.call(rs.results, sym.slice(0, -3)) ? rs.results[sym.slice(0, -3)] : null;
  if (!r) return null;
  function growth(now, then) { return now > 0 && then > 0 ? Math.pow(now / then, 1 / 3) - 1 : null; }
  return { end: r[0], group: r[1] === 'C', kind: r[2], sales: r[3], profit: r[4], own: r[5], debt: r[6], margin: r[7], sales0: r[8], profit0: r[9],
    roe: r[5] > 0 ? r[4] / r[5] : null, debtEq: r[6] != null && r[5] > 0 ? r[6] / r[5] : null, salesGrowth: growth(r[3], r[8]), profitGrowth: growth(r[4], r[9]), shares: r[11] || null, shares0: r[12] || null };
}
// Profit per share grows more slowly than profit when a company issues many shares, as in a merger.
// { more, growth }: how many more shares there are than three years before, with splits and bonuses taken
// out, and the yearly growth in profit per share. null unless there are at least MANY_SHARES more and
// profit growth to correct. A few filings give their shares in the wrong unit, so it is also null for more
// than four times the shares, or if nse ({ shares: crore, date } from NSE's market value) disagrees.
var MANY_SHARES = 0.15;
function shareIssue(res, splits, nse) {
  if (!res || !(res.shares > 0) || !(res.shares0 > 0) || res.profitGrowth == null) return null;
  var from = (+res.end.slice(0, 4) - 3) + res.end.slice(4), more = res.shares / (res.shares0 * splitFactor(splits || [], from, res.end)) - 1;
  if (!(more >= MANY_SHARES) || more > 3) return null;
  var fit = nse && nse.shares > 0 ? nse.shares / (res.shares * splitFactor(splits || [], res.end, nse.date)) : 1;
  if (fit < 0.5 || fit > 2) return null;
  return { more: more, growth: (1 + res.profitGrowth) / Math.pow(1 + more, 1 / 3) - 1 };
}
// A P/E this low is almost always a one-off gain, or a business that has since left the company.
function oddProfit(pe) { return pe > 0 && pe < 4; }
// How fast yearly earnings per share must grow for a buyer at today's P/E to earn `want` a year for
// `years`, if the P/E is `exitPe` by then and the dividend yield stays the same. Rates as fractions.
function growthNeeded(pe, yld, want, exitPe, years) {
  if (!(pe > 0) || !(exitPe > 0) || !(years > 0)) return null;
  return (1 + want - (yld || 0)) * Math.pow(pe / exitPe, 1 / years) - 1;
}

// ---------- MARKET MOOD ----------
// Where the Nifty 50 closed against the average of its last 200 closes, and where India VIX is among
// its own closes of the past year. Describes the last day given; null for a part without enough prices.
function marketMood(nifty, vix) {
  function clean(a) { return (a || []).filter(function (v) { return v > 0; }); }
  var n = clean(nifty), v = clean(vix).slice(-250), out = { nifty: null, vix: null };
  if (n.length >= 200) {
    var avg = n.slice(-200).reduce(function (a, b) { return a + b; }, 0) / 200, now = n[n.length - 1];
    out.nifty = { now: now, avg: avg, gap: now / avg - 1, above: now >= avg };
  }
  if (v.length >= 120) {
    var last = v[v.length - 1], past = v.slice(0, -1), below = past.filter(function (x) { return x < last; }).length / past.length;
    out.vix = { now: last, below: below, level: below >= 0.8 ? 'high' : below <= 0.2 ? 'low' : 'normal' };
  }
  return out;
}

// ---------- CHECK A TIP, CAN I GET OUT? (data/checks.json) ----------
// NSE's warnings about a share or ETF and how much of it trades, or null. value: rupees traded on a
// typical day (median). flags: { g: 2 } = GSM stage 2; see the note in the file.
function checksOf(ck, sym) {
  var r = ck && ck.checks && /\.NS$/.test(sym) && Object.prototype.hasOwnProperty.call(ck.checks, sym.slice(0, -3)) ? ck.checks[sym.slice(0, -3)] : null;
  if (!r) return null;
  var flags = {};
  String(r[7] || '').split(' ').forEach(function (f) { if (f) flags[f.charAt(0)] = f.length > 1 ? +f.slice(1) : 1; });
  return { series: r[0], band: r[1], value: r[2] * 1e5, deliv: r[3], traded: r[4], low: r[5], high: r[6], flags: flags, days: ck.days, date: ck.date };
}
// Days to sell `amount` rupees without being more than `share` of a typical day's trading. days is
// null when it hardly trades at all.
function exitPlan(amount, ck, share) {
  var perDay = ck.value * (share || 0.1), days = perDay > 0 ? Math.ceil(amount / perDay - 1e-9) : null;
  return { perDay: perDay, days: days, ofDay: ck.value > 0 ? amount / ck.value : null,
    level: days == null || days > 60 ? 'bad' : days > 5 || ck.low > 0 ? 'mid' : 'good' };
}
// Warning signs to look at before acting on a tip. x: { ck, res, pe, mcapCr, prices } (any can be
// missing). Returns [{ bad, t, d }]: bad 2 = serious, 1 = worth a look, 0 = looked at and fine.
function tipChecks(x) {
  var out = [], c = x.ck, r = x.res, f = c ? c.flags : {}, on = [];
  function add(bad, t, d) { out.push({ bad: bad, t: t, d: d }); }
  function cr(v) { v = Math.round(v * 100) / 100; return 'Rs ' + (Math.abs(v) >= 100 ? Math.round(v) : v).toLocaleString('en-IN') + ' crore'; }
  if (c) {
    if (f.g != null) on.push('GSM' + (f.g ? ' stage ' + f.g : ''));
    if (f.l != null) on.push('long-term ASM stage ' + f.l);
    if (f.s != null) on.push('short-term ASM stage ' + f.s);
    if (f.e != null) on.push('ESM stage ' + f.e);
    if (on.length) add(2, 'On an NSE watch list', on.join(', ') + '. NSE puts shares here after unusual moves in price or trading, or weak finances, and limits how they trade. It says this is not a finding against the company.');
    if (f.i != null) add(2, 'Marked for insolvency', 'NSE marks this company as being in the insolvency process. Shareholders are paid last, and often get nothing.');
    if (f.d != null) add(2, 'Default on debt', 'NSE marks this company for a default on what it owes.');
    if (f.c != null) add(2, 'Lenders are working out its debt', 'NSE marks an agreement between its creditors, which usually means it is struggling to repay.');
    if (f.m != null) add(2, 'Tips are going around', 'NSE has marked this share for unsolicited messages or social media posts pushing it. People who send these often sell to those who buy.');
    if (c.series === 'BZ' || c.series === 'SZ') add(2, 'In the Z group', 'The company has not met some of NSE\'s listing rules.');
    if (f.p != null) add(1, 'Owners have pledged shares', 'A large part of the owners\' shares are pledged or tied up for loans. If the price falls, lenders can sell them, which pushes it down further.');
    if (f.f != null) add(1, 'Listing fee not paid', 'NSE says the company has not paid its yearly listing fee.');
    if (f.h != null) add(1, 'Very few people trade it', 'Fewer than 100 different investors traded it in the last 30 days.');
    if (f.o != null) add(1, 'Leaving futures and options', 'NSE is removing its futures and options contracts.');
    if (c.high >= 3) add(2, 'Stuck at the upper limit', 'It closed at its highest allowed price on ' + c.high + ' of the last ' + c.traded + ' days it traded. Prices pushed up like this can fall the same way, with no buyers.');
    if (c.low >= 1) add(c.low >= 3 ? 2 : 1, 'Closed at the lower limit', 'On ' + c.low + ' of the last ' + c.traded + ' days it traded, it closed at its lowest allowed price, when sellers can be left without buyers.');
    if (/^(BE|BZ|ST|SZ)$/.test(c.series)) add(1, 'Full delivery only', 'Each trade must be settled in full, so you can\'t buy and sell it on the same day.');
    if (/^(SM|ST|SZ)$/.test(c.series)) add(1, 'Small-company (SME) share', 'It trades only in large lots, with fewer buyers and lighter disclosure rules than the main market.');
    if (c.value < 1e7) add(c.value < 1e6 ? 2 : 1, 'Hardly traded', 'About Rs ' + (c.value >= 1e5 ? Math.round(c.value / 1e5) + ' lakh' : Math.round(c.value).toLocaleString('en-IN')) + ' changes hands on a typical day, so a few orders can move the price.');
  }
  if (x.mcapCr != null && x.mcapCr < 500) add(1, 'A small company', 'All its shares together are worth ' + cr(x.mcapCr) + '. Small companies are the easiest to push up with tips.');
  if (r) {
    var yr = 'the year to ' + monthName(r.end);
    if (r.profit < 0) add(1, 'It lost money', 'A loss of ' + cr(-r.profit) + ' in ' + yr + '.');
    else if (r.profit0 > 0 && r.profit < r.profit0 * 0.8) add(1, 'Profit has fallen', cr(r.profit) + ' in ' + yr + ', against ' + cr(r.profit0) + ' three years before.');
    if (r.own != null && r.own <= 0) add(2, 'Owes more than it owns', 'Its debts were more than everything it had at the end of ' + yr + '.');
    else if (r.debtEq > 2) add(1, 'High debt', 'Its borrowings are ' + r.debtEq.toFixed(1) + ' times the shareholders\' money.');
  }
  if (oddProfit(x.pe)) add(1, 'Last year\'s profit may be a one-off', 'The price is only ' + (Math.round(x.pe * 10) / 10) + ' times that profit. It may look cheap because of a gain that won\'t come again, or a business that has since left the company.');
  if (x.pe > 80) add(1, 'A very high price for its profit', 'The price is ' + Math.round(x.pe) + ' times a year\'s profit. See "What is the price assuming?".');
  var p = (x.prices || []).filter(function (v) { return v > 0; }), n = p.length, m3 = n > 64 ? p[n - 1] / p[n - 64] - 1 : null, y1 = n > 200 ? p[n - 1] / p[0] - 1 : null;
  if (m3 > 0.5) add(m3 > 1 ? 2 : 1, 'The price has already run up', 'Up ' + Math.round(m3 * 100) + '% in three months. A tip after a rise like this may be someone looking for buyers.');
  else if (y1 > 1.5) add(1, 'The price has already run up', 'Up ' + Math.round(y1 * 100) + '% in a year.');
  if (c && !on.length && !out.some(function (o) { return o.bad === 2; })) add(0, 'Not on NSE\'s watch lists', 'Nothing from GSM, ASM or ESM, no insolvency and no default marked.');
  if (c && c.value >= 1e7 && !c.low) add(0, 'Trades freely', 'It traded on ' + c.traded + ' of the last ' + c.days + ' days and never closed at its lower limit.');
  if (r && r.profit > 0) add(0, 'It makes a profit', cr(r.profit) + ' in the year to ' + monthName(r.end) + '.');
  return out.sort(function (a, b) { return b.bad - a.bad; });
}
function monthName(iso) { return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+iso.slice(5, 7) - 1] + ' ' + iso.slice(0, 4); }

// The last NSE close as a quote, for when no live price can be loaded. Null if NSE has no row.
function closeQuote(st, sym) {
  if (!nseFigures(st, sym)) return null;
  var r = sym.charAt(0) === '^' ? st.index[sym].slice(2) : st.stocks[sym.slice(0, -3)];
  if (!(r[0] > 0)) return null;
  var chg = r[1] > 0 ? r[0] - r[1] : null, y = sym.charAt(0) === '^' ? r.slice(2) : r.slice(7);
  var q = { sym: sym, price: r[0], chg: chg, chgPct: chg == null ? null : chg / r[1] * 100, src: 'close', asOf: nseFigures(st, sym).date };
  if (y[1] > 0 && y[0] >= y[1] && !demergedSince(st, sym, addMonths(st.date, -12))) { q.hi52 = y[0]; q.lo52 = y[1]; }
  return q;
}

// An index's published close { price, chg, chgPct } for a date, or null if that day's isn't in yet.
// BSE works out the SENSEX close after trading, while Yahoo's price stays at the last one traded.
function officialClose(st, sym, date) {
  var q = String(sym).charAt(0) === '^' ? closeQuote(st, sym) : null;
  return q && q.chg != null && q.asOf === date ? q : null;
}

// ---------- SPLITS AND BONUS ISSUES ----------
// Yahoo sometimes leaves prices from before a split or bonus on the old scale, so a 2:1 bonus reads
// as a 67% fall. Its history can break months before the real date: it restates the later bars only.
// NSE's list of splits (st.splits) says which falls never happened.
function isoIST(t) { var p = istParts(new Date(t * 1000)); return p.y + '-' + pad2(p.mo) + '-' + pad2(p.d); }
// [{ date, ratio }] for an NSE symbol; the ratio is how many shares one became.
function splitsOf(st, sym) {
  var k = String(sym).slice(0, -3), o = st && st.splits;
  if (!o || !/\.NS$/.test(sym) || !Object.prototype.hasOwnProperty.call(o, k)) return [];
  return o[k].map(function (r) { return { date: r[0], ratio: r[1] }; });
}
function splitFactor(splits, from, to) { // of splits after `from`, up to and including `to`
  return splits.reduce(function (f, s) { return s.date > from && s.date <= to ? f * s.ratio : f; }, 1);
}
// Restates the bars left on the old scale. They come in blocks (a whole year, a single day), so this
// walks back from the split: a fall of its size going forward is the end of a block, and a rise of
// its size is the start. A day's real move, up to 20% either way, is allowed for. Splits of less
// than 1.45 are left alone, as a fall that small can be real, and so are those of less than 3 more
// than a year before the split.
function repairSplits(h, splits) {
  splits.forEach(function (s) {
    if (!(s.ratio >= 1.45)) return;
    var from = addMonths(s.date, -12), tol = Math.min(0.2, Math.log(s.ratio / 1.3)), old = {}, on = false, any = false;
    for (var i = h.dates.length - 1; i > 0; i--) {
      if (h.dates[i] > s.date) continue;
      var r = h.prices[i - 1] / h.prices[i];
      if (r > 0 && isFinite(r)) {
        if (!on && Math.abs(Math.log(r / s.ratio)) < tol && (h.dates[i] >= from || s.ratio >= 3)) on = true;
        else if (on && Math.abs(Math.log(r * s.ratio)) < tol) on = false;
      }
      if (on) old[i - 1] = any = true;
    }
    if (!any) return;
    var out = {};
    Object.keys(h).forEach(function (k) {
      var by = k === 'volumes' ? s.ratio : /^(prices|opens|highs|lows|adjPrices)$/.test(k) ? 1 / s.ratio : 0;
      out[k] = !by || !Array.isArray(h[k]) ? h[k] : h[k].map(function (v, i) { return !old[i] || v == null ? v : k === 'volumes' ? Math.round(v * by) : k === 'prices' ? Math.round(v * by * 100) / 100 : v * by; });
    });
    h = out;
  });
  return h;
}
// Demergers whose history Yahoo leaves unadjusted: [day, NSE's opening price, NSE's close before].
// NSE finds that opening price, without the demerged business, in a special session, so the two say
// how much of the old price went to the other company. From NSE's demergers of Dec 2021 to Dec 2026,
// each checked against its daily files. Most others Yahoo adjusts itself. New ones need no typing:
// the nightly refresh writes them to stocks.json (st.demergers), in the same form.
var DEMERGERS = {
  AARTIIND: [['2022-10-19', 650.1, 744.9]], ABFRL: [['2025-05-22', 98, 268.95]],
  ALLCARGO: [['2023-04-18', 260.2, 345.85], ['2025-11-12', 10.6, 33.87]], ARSHIYA: [['2022-03-03', 31.95, 38.4]],
  BHAGYANGR: [['2026-10-08', 39, 454.55]], CHEMBOND: [['2025-05-09', 289, 547.6]],
  CPCAP: [['2025-05-09', 259, 393.75]], DBREALTY: [['2025-07-18', 204, 235.27]],
  DCMSRIND: [['2025-12-26', 51, 172.16]], DHAMPURSUG: [['2022-05-13', 319, 360.2]],
  GHCL: [['2023-04-06', 510, 543.25]], HEGAM: [['2026-09-07', 260, 728.25]],
  HERCULES: [['2024-10-11', 190, 678.9]], INDIAGLYCO: [['2026-09-02', 225, 1111.7]],
  JHS: [['2023-09-11', 24.75, 26.15]], KHADIM: [['2025-06-06', 254.6, 309.75]],
  KMSUGAR: [['2026-10-01', 27.1, 33.68]], MHLXMIRU: [['2024-04-19', 220, 318.5]],
  MIRZAINT: [['2023-03-29', 33, 252.85]], NIITLTD: [['2023-06-08', 92.15, 405.4]],
  QUESS: [['2025-04-15', 284, 604.9]], RAYMOND: [['2024-07-11', 1906, 3156.1], ['2025-05-14', 525, 1564.3]],
  ROSSELLIND: [['2024-09-20', 179.8, 621.65]], SANOFI: [['2024-06-13', 6300, 10072.65]],
  SCI: [['2023-03-31', 93.6, 120.65]], SEMAC: [['2024-05-03', 2330, 3423.35]],
  SHANKARA: [['2025-09-24', 255, 990.5]], SKFINDIA: [['2025-10-15', 2300, 5008.4]],
  STAR: [['2024-12-06', 650.05, 1485.05]], STLTECH: [['2025-04-24', 61.11, 86.97]],
  TMPV: [['2025-10-14', 400, 660.75]], TRIVENI: [['2026-07-22', 289.95, 471.5]],
  VEDL: [['2026-04-30', 289.5, 773.6]], VERANDA: [['2026-10-06', 28.4, 212.76]]
};
function demergersOf(st, sym) {
  var k = /\.(NS|BO)$/.test(sym) ? String(sym).slice(0, -3) : '';
  function rows(o) { return o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : []; }
  var mine = rows(DEMERGERS), found = rows(st && st.demergers).filter(function (r) { return !mine.some(function (m) { return m[0] === r[0]; }); });
  return mine.map(function (r) { return { date: r[0], factor: r[1] / r[2] }; })
    .concat(found.map(function (r) { return { date: r[0], factor: r[1] / r[2], found: true }; }))
    .filter(function (d) { return d.factor > 0 && d.factor < 0.97; }) // smaller than that can't be told from an ordinary day
    .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
}
// Restates the bars before each demerger, and keeps the closes as they were in tradedPrices: someone
// who held the stock also got shares of the other company, so their own past value needs those.
function adjustDemergers(h, list) {
  list.forEach(function (d) {
    // one found by the nightly refresh is judged by the day's opening price where there is one, which
    // is NSE's own figure and so tells exactly whether Yahoo has restated the days before
    var n = h.dates.indexOf(d.date), f = d.factor, first = d.found && h.opens && h.opens[n] > 0 ? h.opens[n] : h.prices[n];
    var move = n > 0 && Math.log(first / h.prices[n - 1]);
    // left alone if that day's change is nearer to none than to the demerger: already restated
    if (!(n > 0) || !(Math.abs(move - Math.log(f)) < Math.abs(move))) return;
    var out = {};
    Object.keys(h).forEach(function (k) {
      out[k] = !/^(prices|opens|highs|lows|adjPrices)$/.test(k) || !Array.isArray(h[k]) ? h[k]
        : h[k].map(function (v, i) { return i >= n || v == null ? v : k === 'prices' ? Math.round(v * f * 100) / 100 : v * f; });
    });
    out.tradedPrices = h.tradedPrices || h.prices;
    h = out;
  });
  return h;
}
function demergedSince(st, sym, from) { return demergersOf(st, sym).some(function (d) { return d.date > from; }); }
// The 52-week range of a stock with a demerger in the year, from its restated year of bars. Yahoo and
// NSE both give the old, higher prices. Null for any other stock.
function demergerRange(st, h, sym, price) {
  if (!h || !h.dates.length || !demergedSince(st, sym, addMonths(h.dates[h.dates.length - 1], -12))) return null;
  function all(k) { return h.prices.map(function (p, i) { return h[k] && h[k][i] > 0 ? h[k][i] : p; }).concat(price > 0 ? price : []); }
  return { hi: Math.max.apply(null, all('highs')), lo: Math.min.apply(null, all('lows')) };
}
// Yahoo sometimes gives stocks a bar on a day NSE was shut: the last close again, with no volume.
// market.json lists only the current year's holidays, so days found in older history are kept here.
var FALSE_DAYS = { '2026-01-15': 'Municipal Corporation Election - Maharashtra' };
function dropHolidays(h, sym, holidays) {
  if (!/\.(NS|BO)$/.test(sym)) return h; // Yahoo's index bars can have no volume on real days
  var keep = h.dates.map(function (d, i) {
    return !(i > 0 && (FALSE_DAYS[d] || holidays && holidays[d]) && h.volumes && !h.volumes[i] && h.prices[i] === h.prices[i - 1]);
  });
  if (keep.indexOf(false) < 0) return h;
  var out = {};
  Object.keys(h).forEach(function (k) { out[k] = Array.isArray(h[k]) ? h[k].filter(function (v, i) { return keep[i]; }) : h[k]; });
  return out;
}
// The previous close for a trading day, on that day's scale. NSE's own close decides whether
// Yahoo's figure still needs dividing.
function truePrev(st, sym, date, prev) {
  var f = splitFactor(splitsOf(st, sym).filter(function (s) { return s.date === date; }), '', date);
  if (f === 1 || !(prev > 0)) return prev;
  var r = st.stocks && st.stocks[sym.slice(0, -3)], ref = !r ? null : st.date === date ? r[1] : st.date < date ? r[0] / f : null;
  if (!(ref > 0)) return prev;
  return Math.abs(Math.log(prev / f / ref)) < Math.abs(Math.log(prev / ref)) ? prev / f : prev;
}
// quoteDayChange, corrected on the day of a split or bonus.
function dayChange(st, sym, price, meta, closes) {
  var dc = quoteDayChange(price, meta, closes), t = meta && meta.regularMarketTime;
  if (dc.chg == null || !(t > 0)) return dc;
  var prev = price - dc.chg, p = truePrev(st, sym, isoIST(t), prev);
  return p === prev ? dc : { chg: price - p, chgPct: (price / p - 1) * 100 };
}
// Yahoo's 52-week range, or NSE's (stretched to the current price) for a stock with a split in it.
function trueRange(st, sym, price, date, hi, lo) {
  var all = splitsOf(st, sym), r = all.length && st.stocks && st.stocks[sym.slice(0, -3)];
  if (!r || !(r[8] > 0) || !(price > 0) || splitFactor(all, addMonths(date, -12), date) === 1) return { hi: hi, lo: lo };
  var f = splitFactor(all, st.date, date);
  return { hi: Math.max(r[7] / f, price), lo: Math.min(r[8] / f, price) };
}
// One symbol of Yahoo's "spark" answer: { closes, day }, both corrected. Yahoo can leave the newest
// close empty while fulldayPrice has it. Without it, the day before's price would stand beside the
// newest day's change. A price equal to the last close, with a change, is that older day's own.
function sparkEntry(st, sym, e) {
  var pct = sparkDayChange(e), c = (e && e.close || []).slice(), t = e && e.timestamp || [], rows = [], now = e && e.fulldayPrice;
  if (c.length && c[c.length - 1] == null && typeof now === 'number' && isFinite(now) && now > 0) {
    var older = c.filter(function (x) { return typeof x === 'number' && isFinite(x) && x > 0; }).pop();
    if (!older || Math.abs(now / older - 1) > 1e-6 || !pct) c[c.length - 1] = now;
  }
  c.forEach(function (v, i) { if (typeof v === 'number' && isFinite(v) && v > 0) rows.push([t[i] > 0 ? isoIST(t[i]) : '', v]); });
  if (!rows.length || !rows[rows.length - 1][0]) return { closes: rows.map(function (r) { return r[1]; }), day: pct };
  var last = rows[rows.length - 1], off = officialClose(st, sym, last[0]);
  if (off) { last[1] = off.price; pct = off.chgPct; }
  var prev = pct == null || pct <= -100 ? null : last[1] / (1 + pct / 100), p = prev && truePrev(st, sym, last[0], prev);
  return { closes: adjustDemergers(repairSplits({ dates: rows.map(function (r) { return r[0]; }), prices: rows.map(function (r) { return r[1]; }) }, splitsOf(st, sym)), demergersOf(st, sym)).prices, day: p === prev ? pct : (last[1] / p - 1) * 100 };
}
// Yahoo's list of splits with NSE's in place of any within ten days, up to today. Yahoo misses
// some, and gives a split and a bonus on one day as the split alone.
function mergeSplits(yahoo, nse, today) {
  var own = nse.filter(function (s) { return s.date <= today; });
  return yahoo.filter(function (y) { return !own.some(function (n) { return Math.abs(Date.parse(y.date) - Date.parse(n.date)) <= 10 * 864e5; }); })
    .concat(own).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
}

// ---------- CHARTS KEPT FOR USE WITHOUT INTERNET ----------
// A saved record is { t, day: { t, d }, daily: { '1y': { t, h }, '5y': { t, h } } }: the last one-day
// chart and daily histories of a stock, each with the time (ms) it was saved.
var CHART_MONTHS = { '1mo': 1, '3mo': 3, '6mo': 6, '1y': 12, '2y': 24, '5y': 60 };
// The last part of a daily history, with every list cut at the same row.
function cutHistory(h, range) {
  var n = CHART_MONTHS[range], from = n && h.dates.length ? addMonths(h.dates[h.dates.length - 1], -n) : '', i = 0, out = {};
  while (i < h.dates.length && h.dates[i] < from) i++;
  Object.keys(h).forEach(function (k) { out[k] = Array.isArray(h[k]) ? h[k].slice(i) : h[k]; });
  return out;
}
// The saved chart for a period: { day } for '1d', a history for the rest, null if there is none.
// A shorter period comes from whichever longer history was saved last.
function pickSaved(rec, range) {
  if (!rec) return null;
  if (range === '1d') return rec.day ? { day: rec.day.d, src: 'saved', savedAt: rec.day.t } : null;
  var best = null;
  Object.keys(rec.daily || {}).forEach(function (k) {
    var c = rec.daily[k];
    if (CHART_MONTHS[k] >= CHART_MONTHS[range] && c.h.dates.length && (!best || c.t > rec.daily[best].t)) best = k;
  });
  if (!best) return null;
  var h = best === range ? cutHistory(rec.daily[best].h) : cutHistory(rec.daily[best].h, range);
  h.src = 'saved'; h.savedAt = rec.daily[best].t;
  return h;
}

// The n largest NIFTY 50 companies by market cap, for the heatmap, each with its day change at
// NSE's last close. Members and sizes come from NSE's files, so the list keeps itself right.
function largestNifty50(st, n) {
  return screenStocks(st, { sort: 'mcap' }).filter(function (r) { return r.chgPct != null; }).slice(0, n)
    .map(function (r) { return { s: r.sym.replace(/\.NS$/, ''), chg: r.chgPct }; });
}

// Rows for the Screener: the NIFTY 50, or every NSE company with f.all.
// f: { all, sector, minCap, maxCap (Rs crore, up to but not including), maxPE, minYield,
//      sort: 'mcap'|'pe'|'yield'|'chg'|'fall' }.
// A stock without a P/E, yield, change or industry can't pass a filter on it, and sorts last.
function screenStocks(st, f) {
  f = f || {};
  var n50 = {}, stocks = (st && st.stocks) || {};
  ((st && st.nifty50) || []).forEach(function (n) { n50[n[0]] = n; });
  var rows = Object.keys(f.all ? stocks : n50).filter(function (s) { return stocks[s]; }).map(function (s) {
    var r = stocks[s], n = n50[s] || [];
    return { sym: s + '.NS', name: n[1] || r[5] || s, sector: n[2] || r[6] || null, price: r[0], chgPct: r[1] > 0 ? (r[0] / r[1] - 1) * 100 : null, mcapCr: r[2], pe: r[3], divYield: r[4] };
  }).filter(function (a) {
    if (f.sector && a.sector !== f.sector) return false;
    if (f.minCap > 0 && !(a.mcapCr >= f.minCap)) return false;
    if (f.maxCap > 0 && !(a.mcapCr < f.maxCap)) return false;
    if (f.maxPE > 0 && !(a.pe != null && a.pe <= f.maxPE)) return false;
    if (f.minYield > 0 && !(a.divYield != null && a.divYield >= f.minYield)) return false;
    return true;
  });
  function num(x, none) { return x == null ? none : x; }
  return rows.sort(function (a, b) {
    if (f.sort === 'pe') return num(a.pe, Infinity) === num(b.pe, Infinity) ? 0 : num(a.pe, Infinity) - num(b.pe, Infinity);
    if (f.sort === 'yield') return num(b.divYield, -1) - num(a.divYield, -1);
    if (f.sort === 'chg') return num(b.chgPct, -1e9) - num(a.chgPct, -1e9);
    if (f.sort === 'fall') return num(a.chgPct, 1e9) - num(b.chgPct, 1e9);
    return num(b.mcapCr, -1) - num(a.mcapCr, -1);
  });
}

// The day's n biggest risers and fallers among the companies f picks (see screenStocks), and how
// many rose, fell and stayed the same. Companies with no day change are not counted.
function dayMovers(st, f, n) {
  var rows = screenStocks(st, Object.assign({}, f, { sort: 'chg' })).filter(function (r) { return r.chgPct != null; });
  var up = rows.filter(function (r) { return r.chgPct > 0; }), down = rows.filter(function (r) { return r.chgPct < 0; }).reverse();
  return { up: up.slice(0, n), down: down.slice(0, n), rose: up.length, fell: down.length, same: rows.length - up.length - down.length };
}

// ---------- TODAY'S CHART ----------
// Yahoo's 5-minute bars for one session, in India time. The labels run to the close at 15:30
// even while the market is open, so the line grows across the page during the day.
function parseIntraday(d) {
  var res = d && d.chart && d.chart.result && d.chart.result[0], ts = res && res.timestamp;
  if (!ts || !ts.length) throw new Error('no prices for the day');
  var closes = ((res.indicators.quote || [])[0] || {}).close || [], meta = res.meta || {}, at = {}, day = null, last = null;
  function key(p) { return pad2(p.h) + ':' + pad2(p.mi); }
  for (var i = 0; i < ts.length; i++) {
    if (closes[i] == null) continue;
    var p = istParts(new Date(ts[i] * 1000)), iso = p.y + '-' + pad2(p.mo) + '-' + pad2(p.d);
    if (iso !== day) { day = iso; at = {}; } // keep the latest session only
    p.mi -= p.mi % 5; last = key(p); at[last] = Math.round(closes[i] * 100) / 100;
  }
  if (!day) throw new Error('no prices for the day');
  var labels = [], prices = [];
  for (var m = 9 * 60 + 15; m <= 15 * 60 + 30; m += 5) { var k = pad2(Math.floor(m / 60)) + ':' + pad2(m % 60); labels.push(k); prices.push(at[k] == null ? null : at[k]); }
  if (!prices.some(function (x) { return x != null; })) throw new Error('no prices in NSE hours');
  var prev = meta.previousClose > 0 ? meta.previousClose : meta.chartPreviousClose > 0 ? meta.chartPreviousClose : null;
  return { date: day, labels: labels, prices: prices, prev: prev, price: meta.regularMarketPrice > 0 ? meta.regularMarketPrice : at[last], meta: meta };
}

// ---------- CHART ZOOM ----------
// New [first, last] positions after zooming by `by` (below 1 is closer) around `at`, or sliding
// by `by` bars, on a chart of n points. Never fewer than `least` bars.
function zoomRange(r, n, by, at, least) {
  var span = r[1] - r[0], want = Math.max(Math.min(least || 8, n - 1), Math.min(n - 1, Math.round(span * by)));
  if (by < 1 && want === span && span > (least || 8)) want = span - 1;
  if (by > 1 && want === span && span < n - 1) want = span + 1;
  var f = span > 0 ? (at - r[0]) / span : 0.5;
  var lo = Math.round(at - want * f);
  return slideRange([lo, lo + want], n, 0);
}
function slideRange(r, n, by) {
  var span = Math.min(r[1] - r[0], n - 1), lo = Math.max(0, Math.min(n - 1 - span, Math.round(r[0] + by)));
  return [lo, lo + span];
}

// ---------- WATCHLISTS ----------
var MAX_LISTS = 10;
function cleanListName(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 24); }
// { active: 0, lists: [{ name, syms }] } from anything. Always at least one list; names are unique.
function sanitizeLists(o) {
  var lists = [], names = {};
  ((o && Array.isArray(o.lists) && o.lists) || []).forEach(function (l) {
    if (!l || typeof l !== 'object' || lists.length >= MAX_LISTS) return;
    lists.push({ name: uniqueName(cleanListName(l.name) || 'Watchlist', names), syms: sanitizeWatch(l.syms) });
  });
  if (!lists.length) lists.push({ name: 'My picks', syms: [] });
  var a = o && o.active;
  return { active: a >= 0 && a < lists.length && a % 1 === 0 ? a : 0, lists: lists };
}
function uniqueName(name, taken) {
  var n = name, i = 2;
  while (Object.prototype.hasOwnProperty.call(taken, n.toLowerCase())) n = name.slice(0, 20) + ' ' + i++;
  taken[n.toLowerCase()] = true;
  return n;
}
function moveItem(arr, from, to) {
  var a = arr.slice();
  if (from < 0 || from >= a.length || to < 0 || to >= a.length) return a;
  a.splice(to, 0, a.splice(from, 1)[0]);
  return a;
}
// Order to show symbols in: 'own' (the saved order), 'name', 'up', 'down' (day change),
// 'low' (closest to the 1-year low). Symbols with no price yet go last.
function sortWatch(syms, data, by) {
  function val(s) {
    var d = data[s] || {}, st = d.stats;
    if (by === 'low') return st ? (st.hi > st.lo ? (st.price - st.lo) / (st.hi - st.lo) : 0.5) : null;
    return d.day == null || !st ? null : by === 'up' ? -d.day : d.day;
  }
  var out = syms.slice();
  if (by === 'name') return out.sort(function (a, b) { return a < b ? -1 : a > b ? 1 : 0; });
  if (by !== 'up' && by !== 'down' && by !== 'low') return out;
  return out.map(function (s, i) { return { s: s, i: i, v: val(s) }; }).sort(function (a, b) {
    if (a.v == null || b.v == null) return a.v == null && b.v == null ? a.i - b.i : a.v == null ? 1 : -1;
    return a.v - b.v || a.i - b.i;
  }).map(function (x) { return x.s; });
}

// ---------- OPTIONS: REAL EXPIRIES AND PAYOFF ----------
// Years from now to 15:30 IST on the expiry date.
function yearsToExpiry(expiry, now) { return (Date.parse(expiry + 'T10:00:00Z') - now.getTime()) / (365 * 86400000); }
// The volatility at which Black-Scholes gives this price, or null if none does.
function impliedVol(price, S, K, T, r, type) {
  if (!(price > 0 && S > 0 && K > 0 && T > 0)) return null;
  var lo = 0.01, hi = 3;
  if (price <= bsm(S, K, T, r, lo, type).price || price >= bsm(S, K, T, r, hi, type).price) return null;
  for (var i = 0; i < 60; i++) { var mid = (lo + hi) / 2; if (bsm(S, K, T, r, mid, type).price < price) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
// Volatility implied by the closing prices nearest the index level: the average of the call and
// the put, which cancels most of the error from leaving dividends out. rows: [strike, call, put].
function atmVol(rows, S, T, r) {
  var near = (rows || []).filter(function (x) { return x[1] > 0 && x[2] > 0; }).sort(function (a, b) { return Math.abs(a[0] - S) - Math.abs(b[0] - S); })[0];
  if (!near || Math.abs(near[0] / S - 1) > 0.03) return null;
  var c = impliedVol(near[1], S, near[0], T, r, 'call'), p = impliedVol(near[2], S, near[0], T, r, 'put');
  return c && p ? (c + p) / 2 : null;
}
// What trading an NSE index option costs, as fractions of the premium unless noted. brokerage and
// GST: GST is charged on brokerage, exchange and SEBI fees. sttSell: paid by the seller on the
// premium. sttExercise: paid by the holder on what the option is worth at expiry. stamp: buyer only.
// Checked against zerodha.com/charges; the STT rates apply from 1 April 2026.
var OPT_CHARGES = { checked: '2026-12-27', sttSell: 0.0015, sttExercise: 0.0015, exchange: 0.0003553, sebi: 0.000001, stamp: 0.00003, gst: 0.18 };
// Charges in rupees for one order. side: 1 buy | -1 sell. value: premium x units.
function orderCharges(side, value, brokerage) {
  var R = OPT_CHARGES, fees = value * (R.exchange + R.sebi);
  return (brokerage + fees) * (1 + R.gst) + value * (side > 0 ? R.stamp : R.sttSell);
}
// Charges for opening these options and holding them to expiry, before the STT on any that end in
// the money: one order each to open, and brokerage once more at expiry.
function holdCharges(legs, lot, brokerage) {
  return legs.reduce(function (s, l) { return s + orderCharges(l.side, l.lots * lot * l.prem, brokerage) + orderCharges(1, 0, brokerage); }, 0);
}
// Profit or loss at expiry if the index ends at S. legs: { type: 'call'|'put', side: 1 buy | -1 sell,
// k: strike, prem: price paid or received, lots }. With brokerage (rupees per order) given, the
// result is after charges.
function payoffAt(legs, S, lot, brokerage) {
  var net = brokerage != null;
  return legs.reduce(function (sum, l) {
    var worth = l.type === 'call' ? Math.max(S - l.k, 0) : Math.max(l.k - S, 0);
    if (net && l.side > 0) worth *= 1 - OPT_CHARGES.sttExercise;
    return sum + l.side * l.lots * lot * (worth - l.prem);
  }, net ? -holdCharges(legs, lot, brokerage) : 0);
}
// The payoff is a set of straight lines that bend only at the strikes, so its highest, lowest and
// zero points can be found exactly. maxProfit / maxLoss are Infinity / -Infinity when unlimited.
// After charges, a spread that is flat beyond its outer strikes tilts down very slightly, because
// STT on the bought option keeps growing. That tilt is left out here: it would only matter with the
// index near zero or several times higher, yet it would show as an unlimited loss.
function payoffStats(legs, lot, brokerage) {
  if (!legs.length) return null;
  var ks = legs.map(function (l) { return l.k; }).sort(function (a, b) { return a - b; }).filter(function (k, i, a) { return !i || k !== a[i - 1]; });
  var eps = 1e-9, be = [];
  var pts = Math.abs(payoffAt(legs, 0, lot) - payoffAt(legs, ks[0], lot)) < eps ? ks : [0].concat(ks);
  var vals = pts.map(function (s) { return payoffAt(legs, s, lot, brokerage); });
  function slopeAbove(keep) { return legs.reduce(function (s, l) { return s + (l.type === 'call' ? l.side * l.lots * lot * (l.side > 0 ? keep : 1) : 0); }, 0); }
  var slope = slopeAbove(1); // above the last strike
  function add(x) { if (!be.length || Math.abs(be[be.length - 1] - x) > 1e-6) be.push(x); }
  for (var i = 1; i < pts.length; i++) {
    var a = vals[i - 1], b = vals[i];
    if (Math.abs(a) < eps && Math.abs(b) < eps) continue; // flat at zero: no single breakeven
    if (Math.abs(b) < eps) add(pts[i]);
    else if (a * b < 0) add(pts[i - 1] + (pts[i] - pts[i - 1]) * a / (a - b));
  }
  var last = vals[vals.length - 1];
  if (slope && Math.abs(last) > eps && last * slope < 0) add(pts[pts.length - 1] - last / slopeAbove(brokerage == null ? 1 : 1 - OPT_CHARGES.sttExercise));
  return { maxProfit: slope > 0 ? Infinity : Math.max.apply(null, vals), maxLoss: slope < 0 ? -Infinity : Math.min.apply(null, vals),
    breakevens: be, net: legs.reduce(function (s, l) { return s - l.side * l.lots * lot * l.prem; }, 0) };
}
// Chance of ending with a profit: the profit keeps its sign between two breakevens, so each stretch
// is judged just inside its edge.
function profitChance(legs, lot, brokerage, S, T, r, sigma) {
  var cuts = [0].concat(payoffStats(legs, lot, brokerage).breakevens, [Infinity]), odds = 0;
  for (var i = 1; i < cuts.length; i++) {
    var lo = cuts[i - 1], hi = cuts[i], at = !lo && hi === Infinity ? S : hi === Infinity ? lo * 1.0001 : lo ? (lo + hi) / 2 : hi * 0.9999;
    if (payoffAt(legs, at, lot, brokerage) > 0) odds += chanceBetween(S, T, r, sigma, lo, hi);
  }
  return odds;
}
// Chance the index ends between lo and hi, on the same assumptions as the prices (a flat
// volatility and the risk-free rate as drift). A model figure, not a forecast.
function chanceBetween(S, T, r, sigma, lo, hi) {
  function below(x) { return x <= 0 ? 0 : x === Infinity ? 1 : normCDF((Math.log(x / S) - (r - sigma * sigma / 2) * T) / (sigma * Math.sqrt(T))); }
  return below(hi) - below(lo);
}

// ---------- POSITION SIZE ----------
// How many shares to buy so that hitting the stop loses no more than riskPct of capital, limited
// to what the capital can pay for. costPct: brokerage, taxes and slippage for the round trip,
// as a % of the entry price. Throws with a message if the inputs don't make sense.
function positionSize(o) {
  if (!(o.capital > 0)) throw new Error('Enter your capital.');
  if (!(o.riskPct > 0 && o.riskPct <= 100)) throw new Error('Risk per trade must be between 0 and 100%.');
  if (!(o.entry > 0)) throw new Error('Enter the price you plan to buy at.');
  if (!(o.stop > 0)) throw new Error('Enter a stop-loss price.');
  if (o.stop >= o.entry) throw new Error('For a buy, the stop-loss must be below the entry price.');
  if (o.target != null && !(o.target > o.entry)) throw new Error('For a buy, the target must be above the entry price.');
  var cost = o.entry * (o.costPct || 0) / 100, per = o.entry - o.stop + cost, budget = o.capital * o.riskPct / 100;
  var byRisk = Math.floor(budget / per + 1e-9), byMoney = Math.floor(o.capital / o.entry + 1e-9), qty = Math.min(byRisk, byMoney);
  var gain = o.target != null ? o.target - o.entry - cost : null;
  return { qty: qty, byRisk: byRisk, capped: byMoney < byRisk, perShare: per, budget: budget, risk: qty * per, amount: qty * o.entry,
    share: qty * o.entry / o.capital, gain: gain == null ? null : gain * qty, ratio: gain == null ? null : gain / per,
    winRate: gain == null || gain <= 0 ? null : per / (per + gain) };
}

// ---------- COMING UP FOR YOUR HOLDINGS ----------
// Results, dividends, splits and bonus issues (data/market.json), and interest and maturity of
// government bonds, for what is held today. holdings: { sym, typ, qty, name, maturity, coupon,
// buys } ; `buys` is not needed. An amount is worked out only when the notice gives one clear figure.
function holdingEvents(holdings, market, today, until) {
  var out = [], results = (market && market.results) || [], actions = (market && market.actions) || [];
  function push(h, date, kind, text, amount) { if (date >= today && date <= until) out.push({ date: date, sym: h.sym, name: h.name, kind: kind, text: text, amount: amount == null ? null : amount, days: daysBetween(today, date) }); }
  holdings.forEach(function (h) {
    if (h.typ === 'mf' || !(h.qty > 0)) return;
    var s = String(h.sym).replace(/\.(NS|BO)$/, '');
    results.forEach(function (r) { if (r[1] === s && isISODate(r[0])) push(h, r[0], 'Results', isISODate(r[3]) ? 'Results for the quarter ended ' + fmtDay(r[3]) : 'Quarterly results'); });
    if (h.typ !== 'bond') actions.forEach(function (a) {
      if (a[1] !== s || !isISODate(a[0])) return;
      var t = String(a[2]), kind = /split/i.test(t) ? 'Split' : /bonus/i.test(t) ? 'Bonus' : /dividend/i.test(t) ? 'Dividend' : /distribution/i.test(t) ? 'Payout' : 'Notice';
      var per = kind === 'Dividend' ? dividendPerShare(t) : null;
      push(h, a[0], kind, t, per == null ? null : per * h.qty);
    });
    if (h.typ === 'bond' && isISODate(h.maturity)) {
      if (h.coupon > 0) couponDates(h.maturity, addDays(today, -1), until).forEach(function (d) { push(h, d, 'Interest', 'Half-yearly interest at ' + h.coupon + '%', h.coupon / 2 * h.qty); });
      push(h, h.maturity, 'Maturity', 'Matures and pays back ₹100 a unit', 100 * h.qty);
    }
  });
  return out.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0; });
}
// "Dividend - Rs 5 Per Share/Special Dividend - Rs 2 Per Share" -> 7. Null if the wording is unclear.
function dividendPerShare(text) {
  if (/%|split|bonus/i.test(text)) return null;
  var m = String(text).match(/R[se]\.?\s*\d+(?:\.\d+)?(?:\s+\d+)?/gi);
  if (!m || m.some(function (x) { return /\d\s+\d/.test(x); })) return null;
  return Math.round(m.reduce(function (s, x) { return s + parseFloat(x.replace(/^R[se]\.?\s*/i, '')); }, 0) * 1e6) / 1e6;
}
function addDays(iso, n) { return new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10); }

// ---------- AI errors ----------

// What a visitor sees when an AI request fails. status is the proxy's HTTP status
// (0 when no response arrived at all); serverMsg is the proxy's own error text.
var AI_OFF_MSG = 'AI analysis is coming soon: it isn\'t switched on for this site yet. Everything else on this tab works without it.';
function aiErrorMessage(status, serverMsg) {
  var msg = String(serverMsg || '');
  if (status === 429 && msg) return msg; // the proxy's own rate-limit wording is already friendly
  if (status === 503) return 'The AI service is busy right now. Please try again in a few minutes.';
  if (!status || status === 500 || (status === 502 && /upstream 4\d\d/.test(msg))) return AI_OFF_MSG;
  return 'AI analysis isn\'t available right now. Please try again later.';
}

// ---------- INSTALLING ----------
// Which way this browser can put Finterm on a home screen, when it hasn't offered its own install
// window. touchPoints tells an iPad from a Mac, as both say Macintosh.
//   ios, android              from the browser's menu
//   app-ios, app-android      the page is inside another app (LinkedIn, Instagram...), which can't;
//                             it has to be opened in a real browser first
//   ''                        a computer, where the browser's own window is the only way
function installWay(ua, touchPoints) {
  ua = String(ua || '');
  var inApp = /LinkedInApp|FBAN|FBAV|Instagram|WhatsApp|Twitter|GSA\//.test(ua);
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return inApp || !/Safari\//.test(ua) ? 'app-ios' : 'ios';
  if (/Android/.test(ua)) return inApp || /; wv\)/.test(ua) ? 'app-android' : 'android';
  return '';
}

// ---------- CAPITAL GAINS ----------
// How a holding's gains are taxed in India, from its class and category:
//   equity     shares, equity funds and ETFs, and hybrids that hold 65% or more in Indian shares
//   debt       funds with over 65% in bonds: always at your slab if bought from 1 April 2023
//   listed     gold, silver and foreign ETFs, gold bonds, G-Secs: long-term after 12 months
//   unlisted   gold, silver and foreign funds of funds: long-term after 24 months
//   tbill      always short-term
//   unsure     depends on the fund's actual mix, so no tax is worked out
function taxKind(p) {
  var c = String(p.cat || '').toLowerCase(), cls = p.cls;
  if (p.typ === 'stock') return 'equity';
  if (p.typ === 'bond') return cls === 'Cash' ? 'tbill' : 'listed';
  if (/arbitrage|aggressive hybrid|equity savings|balanced advantage/.test(c)) return 'equity';
  if (/conservative hybrid/.test(c)) return 'debt';
  if (/overseas|international/.test(c)) return p.typ === 'etf' ? 'listed' : 'unlisted';
  if (cls === 'Equity') return /^fof/.test(c) ? 'unsure' : 'equity';
  if (cls === 'Debt' || cls === 'Cash') return 'debt';
  if (cls === 'Gold and silver') return p.typ === 'etf' ? 'listed' : 'unlisted';
  return 'unsure';
}
function addMonths(iso, n) {
  var p = iso.split('-').map(Number), y = p[0] + Math.floor((p[1] - 1 + n) / 12), m = ((p[1] - 1 + n) % 12 + 12) % 12 + 1;
  return y + '-' + pad2(m) + '-' + pad2(Math.min(p[2], new Date(Date.UTC(y, m, 0)).getUTCDate()));
}
// 'long', 'short' or 'slab' (short-term taxed at your slab, however long it was held), or null.
// listedFund: a debt ETF, which needs 12 months instead of 24 for units bought before April 2023.
function gainTerm(kind, buy, sell, listedFund) {
  if (!buy) return null;
  var longAfter = function (n) { return sell > addMonths(buy, n); };
  if (kind === 'equity') return longAfter(12) ? 'long' : 'short';
  if (kind === 'listed') return longAfter(12) ? 'long' : 'slab';
  if (kind === 'unlisted') return longAfter(24) ? 'long' : 'slab';
  if (kind === 'debt') return buy >= '2023-04-01' ? 'slab' : longAfter(listedFund ? 12 : 24) ? 'long' : 'slab';
  if (kind === 'tbill') return 'slab';
  return null;
}
// Matches sales to purchases, first in first out, as buildHoldings does. Returns the matched
// `sold` lots and the `open` ones: { key, typ, sym, name, qty, buy, buyPx, sell, sellPx, gain }.
function gainLots(txns) {
  var book = {}, sold = [], open = [];
  txns.slice().sort(cmpTxn).forEach(function (t) {
    var k = holdingKey(t), h = book[k] = book[k] || { key: k, typ: t.typ, sym: t.sym, name: null, lots: [] };
    if (t.name) h.name = t.name;
    if (t.side === 'buy') { h.lots.push({ qty: t.qty, buy: t.date, buyPx: t.price }); return; }
    if (t.qty > h.lots.reduce(function (s, l) { return s + l.qty; }, 0) + 1e-9) return;
    var left = t.qty;
    while (left > 1e-9 && h.lots.length) {
      var l = h.lots[0], q = Math.min(l.qty, left);
      sold.push({ key: k, typ: h.typ, sym: h.sym, name: h.name, qty: round6(q), buy: l.buy, buyPx: l.buyPx, sell: t.date, sellPx: t.price, gain: q * (t.price - l.buyPx) });
      l.qty -= q; left -= q; if (l.qty <= 1e-9) h.lots.shift();
    }
  });
  Object.keys(book).forEach(function (k) { var h = book[k]; h.lots.forEach(function (l) { open.push({ key: k, typ: h.typ, sym: h.sym, name: h.name, qty: round6(l.qty), buy: l.buy, buyPx: l.buyPx }); }); });
  return { sold: sold, open: open };
}
// The financial year a date falls in, by the year it starts: 2026 for April 2026 to March 2027.
function finYear(iso) { return +iso.slice(0, 4) - (iso.slice(5, 7) < '04' ? 1 : 0); }
function fyName(y) { return 'FY ' + y + '-' + pad2((y + 1) % 100); }
// b: net gains { short (equity), slab, longEq, longOther }. Sets losses off as the law allows
// (long-term losses only against long-term gains, short-term losses against either), then
// applies the yearly exemption for equity. Excludes cess, surcharge and losses carried forward.
function taxEstimate(b, rules) {
  var s = b.short || 0, sl = b.slab || 0, le = b.longEq || 0, lo = b.longOther || 0;
  function offset(loss, gain) { var u = Math.min(-Math.min(loss, 0), Math.max(gain, 0)); return [loss + u, gain - u]; }
  var r = offset(le, lo); le = r[0]; lo = r[1]; r = offset(lo, le); lo = r[0]; le = r[1];
  r = offset(sl, s); sl = r[0]; s = r[1]; r = offset(s, sl); s = r[0]; sl = r[1];
  r = offset(s, lo); s = r[0]; lo = r[1]; r = offset(s, le); s = r[0]; le = r[1];
  r = offset(sl, lo); sl = r[0]; lo = r[1]; r = offset(sl, le); sl = r[0]; le = r[1];
  var exempt = Math.min(Math.max(le, 0), rules.equityExempt);
  return { short: s, slab: Math.max(sl, 0), longEq: le, longOther: lo, exemptUsed: exempt,
    lossLeft: Math.min(s, 0) + Math.min(sl, 0) + Math.min(le, 0) + Math.min(lo, 0),
    tax: Math.max(s, 0) * rules.equityShort / 100 + (Math.max(le, 0) - exempt + Math.max(lo, 0)) * rules.long / 100 };
}

// ---------- DIVIDENDS AND INTEREST ----------
// Units held just before a date: a buyer on the ex-dividend date itself gets nothing.
function qtyBefore(txns, key, date) {
  return round6(txns.reduce(function (s, t) { return holdingKey(t) !== key || !t.date || t.date >= date ? s : s + (t.side === 'buy' ? t.qty : -t.qty); }, 0));
}
// Half-yearly interest dates of a government bond, counted back from its maturity: from < date <= to.
function couponDates(maturity, from, to) {
  var out = [];
  for (var n = 0; n < 200; n++) { var d = addMonths(maturity, -6 * n); if (d <= from) break; if (d <= to) out.push(d); }
  return out.reverse();
}
function couponRate(name) { var m = /^(\d{1,2}(?:\.\d+)?)%/.exec(name || ''); return m ? +m[1] : null; }

// ---------- FUND VS ITS INDEX ----------
// a, b: { dates, prices }. Yearly return of each over the last 1, 3 and 5 years to the same end
// date (null where either is too young), and how often the fund led over one-year periods
// starting at each month since both existed.
function fundVsIndex(a, b) {
  if (!a || !b || !a.dates.length || !b.dates.length) return null;
  var end = [a, b].map(function (h) { return h.dates[h.dates.length - 1]; }).sort()[0], start = a.dates[0] > b.dates[0] ? a.dates[0] : b.dates[0];
  function at(h, d) { return valueOnOrBefore(h.dates, h.prices, d, 10); }
  function over(from, to, yrs) {
    var p = [at(a, from), at(a, to), at(b, from), at(b, to)];
    if (p.some(function (x) { return !(x > 0); })) return null;
    return [Math.pow(p[1] / p[0], 1 / yrs) - 1, Math.pow(p[3] / p[2], 1 / yrs) - 1];
  }
  var out = { end: end, start: start, years: {}, wins: 0, periods: 0 };
  [1, 3, 5].forEach(function (y) { var from = addMonths(end, -12 * y); out.years[y] = from >= start ? over(from, end, y) : null; });
  for (var m = 0; m < 600; m++) {
    var to = addMonths(end, -m), fr = addMonths(end, -m - 12);
    if (fr < start) break;
    var r = over(fr, to, 1);
    if (r) { out.periods++; if (r[0] > r[1]) out.wins++; }
  }
  return out;
}

// ---------- BOND YIELD AND DURATION ----------
// For a government bond paying half-yearly interest, per Rs 100 of face value. price is the traded
// price, which on NSE already includes the interest built up since the last payment (the "dirty"
// price). settle and maturity are dates; days are counted 30/360, the convention for G-Secs.
function days360(a, b) {
  var p = a.split('-').map(Number), q = b.split('-').map(Number), d1 = Math.min(p[2], 30), d2 = q[2] === 31 && d1 === 30 ? 30 : q[2];
  return (q[0] - p[0]) * 360 + (q[1] - p[1]) * 30 + (d2 - d1);
}
function bondMaths(price, coupon, maturity, settle) {
  if (!(price > 0) || !(maturity > settle)) return null;
  if (!(coupon > 0)) { // T-bill: no interest, Rs 100 at the end; simple yield on 365 days, as the RBI quotes it
    var t = daysBetween(settle, maturity) / 365, y0 = (100 / price - 1) / t;
    return { ytm: y0, accrued: 0, clean: price, duration: t, modified: t / (1 + y0 * t) };
  }
  var n = 0; while (addMonths(maturity, -6 * n) > settle) n++;
  var prev = addMonths(maturity, -6 * n), next = addMonths(maturity, -6 * (n - 1));
  var w = Math.max(0, Math.min(1, days360(settle, next) / 180)), accrued = coupon / 2 * (1 - w);
  function pv(y, f) { var s = 0; for (var k = 0; k < n; k++) { var cf = coupon / 2 + (k === n - 1 ? 100 : 0), tm = k + w; s += (f ? tm / 2 : 1) * cf / Math.pow(1 + y / 2, tm); } return s; }
  var lo = -0.5, hi = 1; // yields from -50% to 100%
  if ((pv(lo) - price) * (pv(hi) - price) > 0) return null;
  for (var i = 0; i < 200 && hi - lo > 1e-12; i++) { var mid = (lo + hi) / 2; if (pv(mid) > price) lo = mid; else hi = mid; }
  var ytm = (lo + hi) / 2, dur = pv(ytm, true) / pv(ytm);
  return { ytm: ytm, accrued: accrued, clean: price - accrued, duration: dur, modified: dur / (1 + ytm / 2), prev: prev, next: next };
}

// ---------- REBALANCING ----------
// values: { class: Rs held }, targets: { class: % } adding up to 100, fresh: new money to add.
// For each class: `change`, what to buy (+) or sell (-) to match the target exactly, and `add`,
// how to split the new money alone, going to the classes furthest below target. null if the
// targets don't add up.
function rebalance(values, targets, fresh) {
  fresh = fresh > 0 ? fresh : 0;
  var names = ASSET_CLASSES.filter(function (c) { return values[c] > 0 || targets[c] > 0; });
  var sum = names.reduce(function (s, c) { return s + (targets[c] || 0); }, 0), now = names.reduce(function (s, c) { return s + (values[c] || 0); }, 0), total = now + fresh;
  if (Math.abs(sum - 100) > 0.01 || !(total > 0)) return null;
  var rows = names.map(function (c) { var v = values[c] || 0, want = total * (targets[c] || 0) / 100; return { cls: c, value: v, now: now ? v / now * 100 : 0, target: targets[c] || 0, change: want - v, add: 0 }; });
  var short = rows.reduce(function (s, r) { return s + Math.max(0, r.change); }, 0);
  if (short > 0) rows.forEach(function (r) { r.add = fresh * Math.max(0, r.change) / short; });
  rows.forEach(function (r) { r.after = (r.value + r.add) / total * 100; });
  return { rows: rows, total: total, sells: rows.reduce(function (s, r) { return s + Math.max(0, -r.change); }, 0) };
}
function sanitizeTargets(o) {
  var out = {}; if (!o || typeof o !== 'object') return out;
  ASSET_CLASSES.forEach(function (c) { var v = o[c]; if (typeof v === 'number' && v >= 0 && v <= 100) out[c] = v; });
  return out;
}

// ---------- IMPORTING TRADES ----------
// Two kinds of file: a broker's trade list (CSV, any column order) and a mutual fund
// Consolidated Account Statement from CAMS or KFintech (text taken from the PDF).
function parseCSV(text) {
  text = String(text || '').replace(/^﻿/, '');
  var head = text.slice(0, 4000), sep = [',', ';', '\t'].map(function (c) { return [head.split(c).length, c]; }).sort(function (a, b) { return b[0] - a[0]; })[0][1];
  var rows = [], row = [], cell = '', q = false;
  for (var i = 0; i < text.length; i++) {
    var c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === sep) { row.push(cell.trim()); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell.trim()); cell = ''; if (row.some(Boolean)) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell.trim()); if (row.some(Boolean)) rows.push(row);
  return rows;
}
var MONTHS3 = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// Dates as Indian brokers write them (day before month) -> YYYY-MM-DD, or null.
function readTradeDate(s) {
  var m, y, mo, d; s = String(s || '').trim();
  if ((m = /^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = /^(\d{1,2})[-\/. ](\d{1,2})[-\/. ](\d{4}|\d{2})\b/.exec(s))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = /^(\d{1,2})[-\/ ]*([A-Za-z]{3})[A-Za-z]*[-\/, ]*(\d{4}|\d{2})\b/.exec(s))) { d = +m[1]; mo = MONTHS3.indexOf(m[2].toLowerCase()) + 1; y = +m[3]; }
  else return null;
  if (y < 100) y += 2000;
  var iso = y + '-' + pad2(mo) + '-' + pad2(d);
  return isISODate(iso) ? iso : null;
}
function readAmount(s) {
  var t = String(s == null ? '' : s).replace(/[,\s\u20b9]|Rs\.?|INR/gi, ''), neg = /^\(.*\)$|^-/.test(t), v = parseFloat(t.replace(/[()\-]/g, ''));
  return isFinite(v) ? (neg ? -v : v) : null;
}
var TRADE_COLUMNS = {
  date: ['tradedate', 'date', 'executiondateandtime', 'transactiondate', 'orderdate', 'orderexecutiontime', 'tradedateandtime', 'datetime', 'time'],
  side: ['tradetype', 'buysell', 'side', 'transactiontype', 'type', 'action', 'buysellindicator', 'transaction'],
  qty: ['quantity', 'qty', 'tradedqty', 'tradequantity', 'filledqty', 'filledquantity', 'executedqty', 'units', 'netqty'],
  price: ['price', 'tradeprice', 'avgprice', 'averageprice', 'rate', 'tradedprice', 'executedprice', 'nav', 'pricepershare'],
  value: ['value', 'tradevalue', 'amount', 'totalvalue', 'netamount'],
  sym: ['symbol', 'tradingsymbol', 'scripsymbol', 'scrip', 'scripcode', 'instrument', 'ticker', 'stocksymbol', 'scripname', 'company', 'companyname', 'stockname', 'schemename'],
  name: ['stockname', 'companyname', 'schemename', 'scripname', 'securityname', 'company'],
  isin: ['isin', 'isincode', 'isinnumber'], exch: ['exchange', 'exch'], seg: ['segment', 'product', 'instrumenttype'], status: ['orderstatus', 'status']
};
// rows from parseCSV -> { trades: [{ date, side, qty, price, sym, name, isin, exch }], skipped: { reason: count }, error }
function readBrokerRows(rows) {
  var at = -1, col = {}, skipped = {}, trades = [];
  function skip(why) { skipped[why] = (skipped[why] || 0) + 1; }
  for (var r = 0; r < Math.min(rows.length, 40) && at < 0; r++) {
    var heads = rows[r].map(function (h) { return h.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z]/g, ''); }), c = {};
    Object.keys(TRADE_COLUMNS).forEach(function (k) { c[k] = -1; TRADE_COLUMNS[k].some(function (n) { c[k] = heads.indexOf(n); return c[k] >= 0; }); });
    if (c.date >= 0 && c.qty >= 0 && c.side >= 0 && (c.price >= 0 || c.value >= 0) && (c.sym >= 0 || c.isin >= 0)) { at = r; col = c; }
  }
  if (at < 0) return { trades: [], skipped: {}, error: 'No table of trades found. The file needs columns for the date, symbol, buy or sell, quantity and price.' };
  rows.slice(at + 1).forEach(function (row) {
    function get(k) { return col[k] >= 0 ? (row[col[k]] || '').trim() : ''; }
    if (row.length < 4) return;
    var status = get('status');
    if (status && !/complete|execut|filled|success|traded|allot/i.test(status)) { skip('orders that were not completed'); return; }
    if (/^(f&?o|nfo|bfo|fo|fut|opt|cds|bcd|mcx|com|currency|commodity|derivatives?)\b/i.test(get('seg')) || /^(nfo|bfo|cds|bcd|mcx|ncdex)$/i.test(get('exch'))) { skip('futures, options, currency or commodity trades'); return; }
    var date = readTradeDate(get('date')), sd = get('side').toLowerCase(), qty = readAmount(get('qty')), px = readAmount(get('price'));
    var side = /^(b|buy|bought|purchase|sip|p)\b/.test(sd) ? 'buy' : /^(s|sell|sold|sale|redeem|redemption)\b/.test(sd) ? 'sell' : null;
    if (!date && !side && !(qty > 0)) return; // totals and footers
    if (qty != null) qty = Math.abs(qty);
    if (!(px > 0) && qty > 0) { var val = readAmount(get('value')); if (val) px = Math.abs(val) / qty; }
    if (!date || !side || !(qty > 0) || !(px > 0)) { skip('rows with a missing or unreadable date, side, quantity or price'); return; }
    trades.push({ date: date, side: side, qty: qty, price: px, sym: get('sym').toUpperCase(), name: get('name') || null, isin: get('isin').toUpperCase(), exch: get('exch').toUpperCase() });
  });
  return { trades: trades, skipped: skipped, error: trades.length ? null : 'The file has the right columns but no completed share or fund trades.' };
}
// Text of a detailed CAS -> one entry per folio and scheme: { isin, name, folio, open, close,
// trades }. The running unit balance is checked against the statement's closing balance.
function parseCAS(text) {
  var NUM = '\\(?-?[\\d,]+\\.\\d{2,4}\\)?';
  var line = new RegExp('^(\\d{1,2}[- ]?[A-Za-z]{3}[- ]?\\d{4})\\s+(.*?)\\s*(' + NUM + ')\\s+(' + NUM + ')\\s+(' + NUM + ')\\s+(' + NUM + ')$');
  var out = [], cur = null, buf = [], folio = null;
  String(text || '').split(/\r?\n/).forEach(function (raw) {
    var s = raw.replace(/\s+/g, ' ').trim(), m;
    if (!s) return;
    if ((m = /Folio No\s*:\s*([\d]+(?:\s*\/\s*\d+)?)/i.exec(s))) { folio = m[1].replace(/\s/g, ''); buf = []; cur = null; }
    if ((m = /Opening Unit Balance\s*:?\s*([\d,.]+)/i.exec(s))) {
      var head = buf.join(' '), isin = /\bINF[0-9A-Z]{8}\d\b/.exec(head) || /INF[0-9A-Z]{8}\d/.exec((/ISIN\s*:([\s\S]*)/i.exec(head) || ['', ''])[1].replace(/\s/g, ''));
      var nameLine = buf.filter(function (b) { return /^[A-Z0-9 ]*[A-Z][A-Z0-9 ]*-\S/i.test(b); }).pop() || buf[buf.length - 1] || '';
      var name = nameLine.replace(/^[A-Z0-9 ]{1,14}-/i, '').replace(/\(\s*(Non-)?Demat\s*\)/i, '').replace(/[-\s]*ISIN\s*:.*$/i, '').replace(/\(?\s*Advisor\s*:.*$/i, '').replace(/Registrar\s*:.*$/i, '').trim();
      cur = { isin: isin ? isin[0] : null, name: name.slice(0, 150), folio: folio, open: readAmount(m[1]) || 0, close: null, trades: [] };
      out.push(cur); return;
    }
    if (cur && (m = /Closing Unit Balance\s*:?\s*([\d,.]+)/i.exec(s))) { cur.close = readAmount(m[1]); cur = null; buf = []; return; }
    if (cur && (m = line.exec(s))) {
      var date = readTradeDate(m[1]), units = readAmount(m[4]), px = readAmount(m[5]);
      if (date && units && px > 0) cur.trades.push({ date: date, side: units > 0 ? 'buy' : 'sell', qty: Math.abs(units), price: px, note: m[2].slice(0, 80) });
      return;
    }
    if (!cur) buf.push(s);
  });
  out.forEach(function (x) {
    var sum = x.trades.reduce(function (t, r) { return t + (r.side === 'buy' ? r.qty : -r.qty); }, x.open);
    x.ok = x.close != null && Math.abs(sum - x.close) < 0.0051;
  });
  return out;
}
// Broker trades -> this site's transactions. bySym: the exchange list; isins: ISIN -> AMFI code.
// Part-fills of one order (same day, security and side) become one trade at their average price.
function resolveTrades(trades, bySym, isins) {
  var groups = {}, order = [], unknown = {};
  trades.forEach(function (t) {
    var base = t.sym.replace(/\s+/g, '').replace(/-(EQ|BE|BZ|SM|ST|GS|SG|TB|GB)$/, ''), a = null, l = bySym[base + '.NS'];
    if (l) a = { typ: /G-Sec|SDL|T-Bill|SGB/.test(l.cat) ? 'bond' : 'etf', sym: base + '.NS', name: l.name };
    else if (/^INF/.test(t.isin) && isins[t.isin]) a = { typ: 'mf', sym: String(isins[t.isin]), name: t.name };
    else if (/^\d{6}$/.test(base)) a = { typ: 'stock', sym: base + '.BO', name: null };
    else if (!/^INF/.test(t.isin) && !/\s/.test(t.sym) && /^[A-Z0-9&\-]{1,20}(\.(NS|BO))?$/.test(base)) a = { typ: 'stock', sym: /\.(NS|BO)$/.test(base) ? base : base + '.NS', name: null };
    if (!a) { unknown[t.sym || t.isin || '?'] = 1; return; }
    var k = t.date + '|' + t.side + '|' + a.typ + '|' + a.sym, g = groups[k];
    if (!g) { g = groups[k] = { sym: a.sym, typ: a.typ, name: a.name, date: t.date, side: t.side, qty: 0, val: 0 }; order.push(g); }
    g.qty += t.qty; g.val += t.qty * t.price;
  });
  return { txns: order.map(function (g) { return { sym: g.sym, typ: g.typ, name: g.name, date: g.date, side: g.side, qty: round6(g.qty), price: g.val / g.qty }; }), unknown: Object.keys(unknown) };
}
// Trades before a split or bonus, restated in today's shares: twice the shares at half the price
// for 1:1. Yahoo's prices are already restated, so the two have to match.
function adjustForSplits(list, splits) {
  var n = 0, out = list.map(function (t) {
    var f = 1; splits.forEach(function (s) { if (t.date < s.date && s.ratio > 0) f *= s.ratio; });
    if (f === 1) return t;
    n++; var c = {}; Object.keys(t).forEach(function (k) { c[k] = t[k]; });
    c.qty = round6(t.qty * f); c.price = t.price / f; return c;
  });
  return { list: out, changed: n };
}
// Leaves out trades already entered. Two identical trades in the file need two in the list.
function newTrades(existing, incoming) {
  var have = {};
  function key(t) { return holdingKey(t) + '|' + t.date + '|' + t.side + '|' + t.qty.toFixed(3) + '|' + t.price.toFixed(2); }
  existing.forEach(function (t) { var k = key(t); have[k] = (have[k] || 0) + 1; });
  return incoming.filter(function (t) { var k = key(t); if (have[k]) { have[k]--; return false; } return true; });
}

// ---------- MONTHLY SIP ENTRIES ----------
// One purchase a month at the price on the instalment date, or on the next day that has one
// (within a week, else the month is reported in `missed`). hist: { dates, prices }, and tradedPrices where a
// demerger changed prices: a purchase is at the price paid that day.
// o: { amount, start, end, whole (whole shares only), stamp (0.005% stamp duty on fund
// purchases since 1 July 2020, taken off before units are allotted) }.
function sipEntries(hist, o) {
  var rows = [], missed = [], small = 0, p = o.start.split('-').map(Number), j = 0, last = hist.dates[hist.dates.length - 1];
  for (var m = 0; m < 1200; m++) {
    var y = p[0] + Math.floor((p[1] - 1 + m) / 12), mo = (p[1] - 1 + m) % 12 + 1;
    var due = y + '-' + pad2(mo) + '-' + pad2(Math.min(p[2], new Date(Date.UTC(y, mo, 0)).getUTCDate()));
    if (due > o.end || due > last) break;
    while (j < hist.dates.length && hist.dates[j] < due) j++;
    if (daysBetween(due, hist.dates[j]) > 7) { missed.push(due); continue; }
    if (hist.dates[j] > o.end) break;
    var px = (hist.tradedPrices || hist.prices)[j], amt = o.stamp && hist.dates[j] >= '2020-07-01' ? o.amount / 1.00005 : o.amount;
    var qty = o.whole ? Math.floor(amt / px + 1e-9) : Math.round(amt / px * 1000) / 1000;
    if (!(qty > 0)) { small++; continue; }
    rows.push({ date: hist.dates[j], qty: qty, price: px });
  }
  return { rows: rows, missed: missed, small: small };
}

// ---------- WHAT DID I REALLY EARN? ----------
// Consumer prices in the month of a date, or in the newest month known if that is earlier. Null
// before the series starts. cpi is data/cpi.json.
function cpiAt(cpi, iso) {
  if (!cpi || !cpi.index) return null;
  var m = iso.slice(0, 7);
  return cpi.index[m > cpi.last ? cpi.last : m] || null;
}
// A portfolio's return in four steps: before anything, after trading costs, after tax, and after
// inflation. o: { txns, holdings (as from buildHoldings, with prices), pays: [{ date, amt }] income
// received, cost(typ, side, amount) -> rupees, bucket(lot, date) -> short, slab, longEq, longOther
// or unsure, rules: TAX_RULES, slab: 0.3, cpi, today }. It is worked out as if everything were sold today.
// The sale of everything today is a sale too: it pays its costs and its tax.
// Returns { steps: [{ gain, rate }], put, costs, tax, unsure, years, inflation } or { reason }.
var CESS = 0.04;
// What one trade costs, in rupees: C is TRADE_COSTS, brokerage a share of the amount (shares, ETFs
// and bonds only: a fund house takes none).
function tradeCost(C, typ, side, amount, brokerage) {
  if (typ === 'mf') return amount * (side === 'buy' ? C.fundStamp : C.fundStt);
  return amount * (brokerage + C.exchange) * (1 + C.gst) + amount * (typ === 'stock' ? C.stt : typ === 'etf' && side === 'sell' ? C.fundStt : 0)
    + (typ === 'bond' ? 0 : side === 'buy' ? amount * C.stamp : 0) + (side === 'sell' && amount > 0 ? C.demat : 0);
}
function reallyEarned(o) {
  var cf = portfolioCashflows(o.txns, o.holdings, o.today), sum = function (f) { return f.reduce(function (s, x) { return s + x.amt; }, 0); };
  if (!cf.flows) return { reason: cf.reason };
  var flows = cf.flows.concat(o.pays), px = {}, years = {}, unsure = 0, costs = [], tax = [];
  o.txns.forEach(function (t) { costs.push({ date: t.date, amt: -o.cost(t.typ, t.side, t.qty * t.price) }); });
  o.holdings.forEach(function (h) { px[h.key] = h.price; costs.push({ date: o.today, amt: -o.cost(h.typ, 'sell', h.qty * h.price) }); });
  function book(lot, date, gain) {
    var b = o.bucket(lot, date), y = finYear(date);
    if (b === 'unsure') { unsure += gain; return; }
    years[y] = years[y] || { short: 0, slab: 0, longEq: 0, longOther: 0 }; years[y][b] += gain;
  }
  var lots = gainLots(o.txns);
  lots.sold.forEach(function (l) { book(l, l.sell, l.gain); });
  lots.open.forEach(function (l) { if (px[l.key] > 0) book(l, o.today, l.qty * (px[l.key] - l.buyPx)); });
  // each year's tax falls at its end, or today for this one
  Object.keys(years).forEach(function (y) {
    var e = taxEstimate(years[y], o.rules), end = (+y + 1) + '-03-31';
    tax.push({ date: end < o.today ? end : o.today, amt: -(e.tax + e.slab * o.slab) * (1 + CESS) });
  });
  o.pays.forEach(function (p) { tax.push({ date: p.date, amt: -p.amt * o.slab * (1 + CESS) }); });
  var net = flows.concat(costs), kept = net.concat(tax), now = cpiAt(o.cpi, o.today), first = cpiAt(o.cpi, cf.firstDate);
  var real = now && first ? kept.map(function (f) { return { date: f.date, amt: f.amt * now / cpiAt(o.cpi, f.date) }; }) : null;
  return { steps: [flows, net, kept, real].map(function (f) { return f ? { gain: sum(f), rate: xirr(f) } : null; }),
    put: o.txns.reduce(function (s, t) { return s + (t.side === 'buy' ? t.qty * t.price : 0); }, 0), income: sum(o.pays), costs: -sum(costs), tax: -sum(tax), unsure: unsure, years: cf.years, firstDate: cf.firstDate,
    inflation: real && cf.years > 0.08 ? Math.pow(now / first, 1 / cf.years) - 1 : null };
}

// ---------- SUPERTREND AND VWAP ----------
// Supertrend as charting sites draw it: the middle of the day plus or minus `mult` average true
// ranges, following the price and never moving back towards it until a close crosses it.
// h as for atrCalc. Returns { up: [], down: [] }: the line while the trend is up, and while down.
function supertrend(h, n, mult) {
  var a = atrCalc(h, n || 10), c = h.prices, out = { up: [], down: [] }, fu = null, fl = null, up = true;
  mult = mult || 3;
  for (var i = 0; i < c.length; i++) {
    if (a[i] == null) { out.up.push(null); out.down.push(null); continue; }
    var hi = h.highs[i] != null ? h.highs[i] : c[i], lo = h.lows[i] != null ? h.lows[i] : c[i], mid = (hi + lo) / 2, u = mid + mult * a[i], l = mid - mult * a[i];
    fu = fu == null || u < fu || c[i - 1] > fu ? u : fu;
    fl = fl == null || l > fl || c[i - 1] < fl ? l : fl;
    if (up && c[i] < fl) up = false; else if (!up && c[i] > fu) up = true;
    out.up.push(up ? Math.round(fl * 100) / 100 : null); out.down.push(up ? null : Math.round(fu * 100) / 100);
  }
  return out;
}
// Average price paid since the first day of h, each day's (high + low + close) / 3 weighted by the
// shares traded. All null without volumes, highs and lows.
function vwapFrom(h) {
  var pv = 0, v = 0;
  return h.prices.map(function (c, i) {
    var q = h.volumes && h.volumes[i];
    if (q > 0 && h.highs && h.highs[i] != null && h.lows[i] != null) { pv += q * (h.highs[i] + h.lows[i] + c) / 3; v += q; }
    return v > 0 ? Math.round(pv / v * 100) / 100 : null;
  });
}
// Lines drawn on a chart: [{ a: date, p: price, b: date, q: price, on }] per symbol; a level has no b.
// on is the day it was drawn, so that a later split can move it (see splitFactor).
function sanitizeDrawn(o) {
  var out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  Object.keys(o).slice(0, 300).forEach(function (s) {
    if (normSymbol(s) !== s || !Array.isArray(o[s])) return;
    var l = o[s].filter(function (d) { return d && isISODate(d.a) && d.p > 0 && isFinite(d.p) && (d.b == null || (isISODate(d.b) && d.b > d.a && d.q > 0 && isFinite(d.q))); })
      .slice(0, 20).map(function (d) { var x = { a: d.a, p: +d.p }; if (d.b != null) { x.b = d.b; x.q = +d.q; } if (isISODate(d.on)) x.on = d.on; return x; });
    if (l.length) out[s] = l;
  });
  return out;
}
// A drawn line's price on each of `dates` (days counted in trading rows, as the eye sees them).
// A trend line carries on to the right; null to the left of where it starts.
function drawnValues(d, dates) {
  function at(iso) { for (var i = 0; i < dates.length; i++) if (dates[i] >= iso) return i; return dates.length - 1; }
  if (d.b == null) return dates.map(function () { return d.p; });
  var i0 = at(d.a), i1 = at(d.b);
  if (d.b < dates[0] || i1 === i0) return dates.map(function () { return null; });
  // started before the chart does: count its missing days as five a week
  if (d.a < dates[0]) i0 = -Math.round((Date.parse(dates[0]) - Date.parse(d.a)) / 86400000 * 5 / 7);
  return dates.map(function (x, i) { var v = d.p + (d.q - d.p) * (i - i0) / (i1 - i0); return i < i0 || v <= 0 ? null : Math.round(v * 100) / 100; });
}

// ---------- CANDLES ----------
// Daily bars -> candles, at most `max` of them: grouped by week, then by month, when there are
// more days than fit. h: { dates, opens, highs, lows, prices, volumes }. Each candle keeps `at`,
// the index of its last day, so daily indicators can be read at the same point. null if the
// data has no opens, highs and lows (simulated prices don't).
function toCandles(h, max) {
  if (!h || !h.opens || !h.highs || !h.lows || !h.dates.length) return null;
  function week(d) { var t = Date.parse(d + 'T00:00:00Z') / 86400000; return Math.floor((t + 3) / 7); } // weeks start on Monday
  function group(unit) {
    var out = [], key = null;
    for (var i = 0; i < h.dates.length; i++) {
      var c = h.prices[i], o = h.opens[i] != null ? h.opens[i] : c;
      var hi = Math.max(h.highs[i] != null ? h.highs[i] : c, o, c), lo = Math.min(h.lows[i] != null ? h.lows[i] : c, o, c), v = h.volumes && h.volumes[i] || 0;
      var k = unit === 'day' ? i : unit === 'week' ? week(h.dates[i]) : h.dates[i].slice(0, 7);
      if (k !== key) { out.push({ date: h.dates[i], o: o, h: hi, l: lo, c: c, v: v, at: i }); key = k; continue; }
      var b = out[out.length - 1];
      b.h = Math.max(b.h, hi); b.l = Math.min(b.l, lo); b.c = c; b.v += v; b.at = i;
    }
    return { unit: unit, bars: out };
  }
  var units = ['day', 'week', 'month'], g;
  for (var u = 0; u < units.length; u++) { g = group(units[u]); if (g.bars.length <= max) break; }
  return g;
}
// How far below its highest point so far a value is, in % (0 or negative), and the deepest
// fall: the indexes of its peak and trough, and of the day it got back to the peak (or null).
function drawdowns(values) {
  var peak = -Infinity, peakAt = 0, worst = { depth: 0, from: null, to: null, back: null }, out = values.map(function (v, i) {
    if (v >= peak) {
      if (worst.from === peakAt && worst.back == null && worst.depth < 0) worst.back = i;
      peak = v; peakAt = i;
    }
    var d = peak > 0 ? (v / peak - 1) * 100 : 0;
    if (d < worst.depth) worst = { depth: d, from: peakAt, to: i, back: null };
    return d;
  });
  return { series: out, worst: worst };
}

// ---------- ASSET CLASSES ----------
// Equity, debt, gold and silver, cash, or hybrid, from the category in data/funds.json or
// data/exchange.json. "Cash" means money that matures within a year: overnight, liquid and
// money market funds, liquid ETFs and T-bills. Funds that mix classes stay "Hybrid", because
// the lists don't say how much of each they hold. Anything that can't be told apart is "Not
// classified" rather than guessed.
var ASSET_CLASSES = ['Equity', 'Debt', 'Gold and silver', 'Cash', 'Hybrid', 'Not classified'];

// For categories such as "Index" or "FoF Domestic" that can hold any class. null = can't tell.
function classFromName(name) {
  // IDCW is spelt out as "Income Distribution cum Capital Withdrawal": not an income fund
  var n = String(name || '').toLowerCase().replace(/income distribution/g, ' ');
  if (/gold|silver/.test(n) && !/gold(en|man)|mining|miners|equity|multi|hybrid/.test(n)) return 'Gold and silver';
  if (/multi[- ]?asset|hybrid|balanced|asset allocat|equity savings|arbitrage|income plus/.test(n)) return 'Hybrid';
  if (/cap\s?\d*.*g-?sec/.test(n)) return 'Hybrid'; // e.g. LargeMidcap250 plus G-Sec 70:30
  if (/equity income/.test(n)) return 'Equity';
  if (/\bliquid\b|overnight|money market|\b1d rate\b|\bt-?bills?\b/.test(n)) return 'Cash';
  if (/g-?sec|gilt|\bsdl\b|bond|\bdebt\b|\bibx\b|crisil|treasury|\bincome\b|duration|credit|\baaa\b|fixed (term|maturity)|\bfmp\b/.test(n)) return 'Debt';
  if (/nifty|sensex|\bbse\b|nasdaq|nyse|s&p|msci|ftse|equity|stock|\bcap\b|(large|mid|small|micro|flexi|multi)cap|momentum|quality|alpha|value|dividend|growth fund|bharat 22|cpse|multi (factor|sector)|hang seng/.test(n)) return 'Equity';
  return null;
}
// p: { typ, sym, name, cat }. cat is the list's category, or empty if it isn't in the lists.
function assetClass(p) {
  var c = String(p.cat || '').toLowerCase();
  if (c) {
    if (/gold|silver/.test(c)) return 'Gold and silver';
    if (/^(overnight|liquid|money market|liquid etf|t-bill)$/.test(c)) return 'Cash';
    if (/hybrid|arbitrage|equity savings|asset allocation|balanced|retirement|children|life cycle/.test(c)) return 'Hybrid';
    if (/debt|gilt|bond|g-sec|state loan|duration|credit risk|banking and psu|floating|fixed term|^income|(short|medium|long|dynamic) term/.test(c)) return 'Debt';
    if (/equity|\bcap\b|focused|elss|value|contra|thematic|sectoral|dividend yield|international etf/.test(c)) return 'Equity';
    // foreign funds are shares unless their name says otherwise
    return classFromName(p.name) || (/overseas/.test(c) ? 'Equity' : 'Not classified');
  }
  if (p.typ === 'stock') return 'Equity';
  if (p.typ === 'bond') return /^SGB/i.test(p.sym || '') ? 'Gold and silver' : /t-?bill/i.test(p.name || '') ? 'Cash' : 'Debt';
  return classFromName(p.name) || 'Not classified';
}
// items: [{ cls, name, value }] -> [{ cls, value, pct, items }], largest class first and
// "Not classified" last; each class lists its holdings, largest first.
function assetAllocation(items) {
  var by = {}, total = 0;
  (items || []).forEach(function (it) {
    if (!finitePos(it.value)) return;
    var c = ASSET_CLASSES.indexOf(it.cls) >= 0 ? it.cls : 'Not classified';
    (by[c] = by[c] || { cls: c, value: 0, items: [] }).items.push(it);
    by[c].value += it.value; total += it.value;
  });
  return Object.keys(by).map(function (k) {
    var g = by[k]; g.pct = g.value / total * 100;
    g.items.sort(function (a, b) { return b.value - a.value; });
    return g;
  }).sort(function (a, b) { var u = 'Not classified'; return a.cls === u ? 1 : b.cls === u ? -1 : b.value - a.value; });
}

// ---------- RESULTS CALENDAR + NEWS LINKS ----------

// '2027-01-12' -> '12 Jan 2027' (or 'Tue 12 Jan 2027'). '' if it isn't a date.
function fmtDay(iso, withDow) {
  if (!isISODate(iso)) return '';
  var p = iso.split('-'), M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(iso + 'T00:00:00Z').getUTCDay()];
  return (withDow ? dow + ' ' : '') + (+p[2]) + ' ' + M[p[1] - 1] + ' ' + p[0];
}
function daysBetween(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000); }

// Board meetings that will approve results, from data/market.json rows
// [date, symbol, company, quarter end, in NIFTY 50]. Past dates are dropped, so an old file
// shows fewer dates and never a stale one. opts: { nifty: only NIFTY 50, q: text to match }.
function upcomingResults(rows, today, opts) {
  opts = opts || {};
  var q = String(opts.q || '').toUpperCase().trim().replace(/\.(NS|BO)$/, '');
  return (Array.isArray(rows) ? rows : []).filter(function (r) {
    if (!Array.isArray(r) || !isISODate(r[0]) || !normSymbol(r[1]) || r[0] < today) return false;
    if (opts.nifty && !r[4]) return false;
    return !q || r[1].indexOf(q) >= 0 || String(r[2]).toUpperCase().indexOf(q) >= 0;
  }).map(function (r) {
    return { date: r[0], sym: r[1], name: String(r[2] || r[1]), quarter: isISODate(r[3]) ? r[3] : null, days: daysBetween(today, r[0]) };
  }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.sym < b.sym ? -1 : 1; });
}

// FII/DII cash flows from data/market.json: { date, fii, dii, net } in Rs crore, or null.
function readFlows(f) {
  function row(a) { return Array.isArray(a) && a.length === 3 && a.every(function (x) { return typeof x === 'number' && isFinite(x); }) ? { buy: a[0], sell: a[1], net: a[2] } : null; }
  var fii = f && row(f.fii), dii = f && row(f.dii);
  return fii && dii && isISODate(f.date) ? { date: f.date, fii: fii, dii: dii, net: fii.net + dii.net } : null;
}

// Where to read current news. A search page is always up to date, so nothing goes stale here.
function newsSearchURL(q) { return 'https://news.google.com/search?q=' + encodeURIComponent(q + ' when:7d') + '&hl=en-IN&gl=IN&ceid=IN%3Aen'; }
function stockNewsLinks(sym, name) {
  var bare = String(sym).replace(/\.(NS|BO)$/, ''), e = encodeURIComponent(bare);
  var links = [{ t: 'News', url: newsSearchURL((name || bare) + ' share') }];
  if (/^[\^]|=/.test(bare)) return links;
  links.push({ t: 'NSE filings', url: 'https://www.nseindia.com/companies-listing/corporate-filings-announcements?symbol=' + e });
  links.push({ t: 'Results and reports', url: 'https://www.screener.in/company/' + e + '/' });
  return links;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    escapeHTML: escapeHTML, normSymbol: normSymbol, istParts: istParts, fmtISTTime: fmtISTTime, nseSession: nseSession, parseIntraday: parseIntraday, zoomRange: zoomRange, slideRange: slideRange, cleanListName: cleanListName, sanitizeLists: sanitizeLists, uniqueName: uniqueName, moveItem: moveItem, sortWatch: sortWatch, yearsToExpiry: yearsToExpiry, impliedVol: impliedVol, atmVol: atmVol, payoffAt: payoffAt, payoffStats: payoffStats, OPT_CHARGES: OPT_CHARGES, orderCharges: orderCharges, holdCharges: holdCharges, profitChance: profitChance, chanceBetween: chanceBetween, positionSize: positionSize, holdingEvents: holdingEvents, dividendPerShare: dividendPerShare, addDays: addDays, nseFigures: nseFigures, closeQuote: closeQuote, screenStocks: screenStocks,
    createCache: createCache, createBreaker: createBreaker,
    sma: sma, ema: ema, boll: boll, rsiCalc: rsiCalc, macdCalc: macdCalc, atrCalc: atrCalc, lastVal: lastVal,
    normCDF: normCDF, bsm: bsm, strategySignals: strategySignals, runBacktest: runBacktest, adjustOpens: adjustOpens,
    sanitizePortfolio: sanitizePortfolio, sanitizeAlerts: sanitizeAlerts,
    covar: covar, stdev: stdev, simpleReturns: simpleReturns, alignSeries: alignSeries, covMatrix: covMatrix,
    corrMatrix: corrMatrix, portVariance: portVariance, riskContributions: riskContributions,
    historicalVaR: historicalVaR, maxDrawdown: maxDrawdown, portfolioRisk: portfolioRisk,
    projectCappedSimplex: projectCappedSimplex, equalWeights: equalWeights,
    minVarianceWeights: minVarianceWeights, minVolCap: minVolCap, riskParityWeights: riskParityWeights, csvCell: csvCell, toCSV: toCSV,
    quoteDayChange: quoteDayChange, heatmapYahooSymbol: heatmapYahooSymbol, sparkDayChange: sparkDayChange, sparkBatches: sparkBatches,
    largestNifty50: largestNifty50, dayMovers: dayMovers, prepareStocks: prepareStocks, searchStocks: searchStocks, linkFor: linkFor, readLink: readLink,
    aiErrorMessage: aiErrorMessage, installWay: installWay,
    STRATEGY_DEFAULTS: STRATEGY_DEFAULTS, STRATEGY_GRID: STRATEGY_GRID, strategyParamLabel: strategyParamLabel, walkForward: walkForward, breakEvenCost: breakEvenCost, backtestAnswers: backtestAnswers,
    isISODate: isISODate, isMfCode: isMfCode, sanitizeTxns: sanitizeTxns, legacyToTxns: legacyToTxns, buildHoldings: buildHoldings,
    xirr: xirr, portfolioCashflows: portfolioCashflows, growthSeries: growthSeries, parseMfapi: parseMfapi,
    fundWords: fundWords, editDistance: editDistance, prepareFunds: prepareFunds, prepareListed: prepareListed, searchFunds: searchFunds,
    splitFundName: splitFundName, fundPaysOut: fundPaysOut, FUND_TYPES: FUND_TYPES, fundType: fundType, groupFunds: groupFunds, searchFundGroups: searchFundGroups, searchEverything: searchEverything, fundFigures: fundFigures, growthLines: growthLines,
    ALERT_CONDS: ALERT_CONDS, alertValueOk: alertValueOk, indicatorReading: indicatorReading, stepAlert: stepAlert,
    sanitizeWatch: sanitizeWatch, watchStats: watchStats, sparkPoints: sparkPoints, compareStats: compareStats,
    sipPath: sipPath, sipRequired: sipRequired, goalSimulation: goalSimulation, percentile: percentile,
    STRESS_WINDOWS: STRESS_WINDOWS, worstFall: worstFall, valueOnOrBefore: valueOnOrBefore, stressEstimate: stressEstimate, betaAgainst: betaAgainst,
    fmtDay: fmtDay, daysBetween: daysBetween, upcomingResults: upcomingResults, readFlows: readFlows, newsSearchURL: newsSearchURL, stockNewsLinks: stockNewsLinks,
    taxKind: taxKind, addMonths: addMonths, gainTerm: gainTerm, gainLots: gainLots, finYear: finYear, fyName: fyName, taxEstimate: taxEstimate,
    qtyBefore: qtyBefore, couponDates: couponDates, couponRate: couponRate,
    fundVsIndex: fundVsIndex, days360: days360, bondMaths: bondMaths,
    goalFan: goalFan, rebalance: rebalance, sanitizeTargets: sanitizeTargets,
    parseCSV: parseCSV, readTradeDate: readTradeDate, readAmount: readAmount, readBrokerRows: readBrokerRows, parseCAS: parseCAS,
    resolveTrades: resolveTrades, adjustForSplits: adjustForSplits, newTrades: newTrades,
    sipEntries: sipEntries, toCandles: toCandles, drawdowns: drawdowns,
    ASSET_CLASSES: ASSET_CLASSES, classFromName: classFromName, assetClass: assetClass, assetAllocation: assetAllocation,
    makeBackup: makeBackup, readBackup: readBackup,
    cutHistory: cutHistory, pickSaved: pickSaved,
    nseFigures: nseFigures, closeQuote: closeQuote, listedQuote: listedQuote, resultsOf: resultsOf, shareIssue: shareIssue, marketMood: marketMood, growthNeeded: growthNeeded, oddProfit: oddProfit, checksOf: checksOf, exitPlan: exitPlan, tipChecks: tipChecks, monthName: monthName,
    cpiAt: cpiAt, tradeCost: tradeCost, reallyEarned: reallyEarned, supertrend: supertrend, vwapFrom: vwapFrom, sanitizeDrawn: sanitizeDrawn, drawnValues: drawnValues,
    splitsOf: splitsOf, repairSplits: repairSplits, demergersOf: demergersOf, adjustDemergers: adjustDemergers, demergerRange: demergerRange, dropHolidays: dropHolidays, truePrev: truePrev, dayChange: dayChange, officialClose: officialClose, trueRange: trueRange, sparkEntry: sparkEntry, mergeSplits: mergeSplits, isoIST: isoIST
  };
}
