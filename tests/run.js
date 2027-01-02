// Test suite for lib.js and api/claude.js. No dependencies.
//   Node:    node tests/run.js            (exit code 1 on any failure; used by CI)
//   Browser: open tests/index.html        (results on the page; title becomes PASS/FAIL)
(function (root) {
  'use strict';
  var isNode = typeof module !== 'undefined' && module.exports && typeof require === 'function';
  var L = isNode ? require('../lib.js') : root;
  if (isNode) { process.env.ANTHROPIC_API_KEY = 'test-key-not-real'; }
  else { root.process = { env: { ANTHROPIC_API_KEY: 'test-key-not-real' } }; }
  var handler = isNode ? require('../api/claude.js') : root.handler;

  var tests = [];
  function test(name, fn) { tests.push({ name: name, fn: fn }); }
  function fail(msg) { throw new Error(msg); }
  function ok(c, msg) { if (!c) fail(msg || 'expected truthy'); }
  function eq(a, b, msg) { if (a !== b) fail((msg || 'not equal') + ': got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b)); }
  function near(a, b, tol, msg) { if (tol == null) tol = 1e-9; if (!(Math.abs(a - b) <= tol)) fail((msg || 'not near') + ': got ' + a + ', expected ' + b + ' +/- ' + tol); }
  function throws(fn, msg) { var t = false; try { fn(); } catch (e) { t = true; } if (!t) fail(msg || "expected an error"); }

  // ---------- safety ----------
  test('escapeHTML neutralises markup', function () {
    eq(L.escapeHTML('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    eq(L.escapeHTML("a&b'c"), 'a&amp;b&#39;c');
    eq(L.escapeHTML(null), '');
  });
  test('normSymbol accepts real tickers, rejects junk', function () {
    eq(L.normSymbol(' reliance.ns '), 'RELIANCE.NS');
    eq(L.normSymbol('^NSEI'), '^NSEI');
    eq(L.normSymbol('INR=X'), 'INR=X');
    eq(L.normSymbol('M&M.NS'), 'M&M.NS');
    eq(L.normSymbol('bajaj-auto.ns'), 'BAJAJ-AUTO.NS');
    eq(L.normSymbol('<img src=x>'), null);
    eq(L.normSymbol('TCS NS'), null);
    eq(L.normSymbol(''), null);
    eq(L.normSymbol('A'.repeat(30)), null);
  });

  // ---------- time ----------
  test('IST clock ignores the visitor time zone', function () {
    eq(L.fmtISTTime(new Date('2026-12-11T04:30:00Z')), '10:00:00 IST');
    eq(L.fmtISTTime(new Date('2026-12-11T18:45:09Z')), '00:15:09 IST');
  });
  test('NSE session boundaries (Fri 11 Dec 2026)', function () {
    eq(L.nseSession(new Date('2026-12-11T03:40:00Z')).label, 'NSE pre-open');       // 09:10 IST
    eq(L.nseSession(new Date('2026-12-11T03:45:00Z')).open, true);                  // 09:15 IST
    eq(L.nseSession(new Date('2026-12-11T09:59:00Z')).open, true);                  // 15:29 IST
    eq(L.nseSession(new Date('2026-12-11T10:00:00Z')).open, false);                 // 15:30 IST
    eq(L.nseSession(new Date('2026-12-12T05:00:00Z')).label, 'NSE closed (weekend)'); // Saturday
    eq(L.nseSession(new Date('2026-12-10T20:00:00Z')).label, 'NSE closed (opens 09:15 IST)'); // Fri 01:30 IST
  });
  test('NSE session: trading holidays', function () {
    var hol = { '2026-12-25': 'Christmas', '2026-01-15': 'Municipal Corporation Election - Maharashtra', '2026-08-15': 'Independence Day' };
    var xmas = L.nseSession(new Date('2026-12-25T06:00:00Z'), hol);                    // Fri 11:30 IST
    eq(xmas.open, false); eq(xmas.label, 'NSE closed (Christmas)'); eq(xmas.holiday, 'Christmas');
    eq(L.nseSession(new Date('2026-12-24T19:00:00Z'), hol).label, 'NSE closed (Christmas)'); // already the 25th in India
    eq(L.nseSession(new Date('2026-12-24T06:00:00Z'), hol).open, true);
    eq(L.nseSession(new Date('2026-01-15T06:00:00Z'), hol).label, 'NSE closed (holiday)');   // long names are shortened
    eq(L.nseSession(new Date('2026-08-15T06:00:00Z'), hol).label, 'NSE closed (weekend)');
    eq(L.nseSession(new Date('2026-12-25T06:00:00Z'), null).open, true);                // no list loaded: weekends only
  });

  // ---------- today's chart and zoom ----------
  test('intraday bars become one NSE session in India time', function () {
    var t0 = Date.parse('2026-12-24T03:45:00Z') / 1000; // 09:15 IST
    var d = { chart: { result: [{ meta: { previousClose: 100, regularMarketPrice: 103 }, timestamp: [t0 - 86400, t0, t0 + 300, t0 + 600, t0 + 900],
      indicators: { quote: [{ close: [90, 101, null, 102.456, 103] }] } }] } };
    var r = L.parseIntraday(d);
    eq(r.date, '2026-12-24'); eq(r.labels.length, 76); eq(r.labels[0], '09:15'); eq(r.labels[75], '15:30');
    eq(r.prices[0], 101); eq(r.prices[1], null); eq(r.prices[2], 102.46); eq(r.prices[3], 103); eq(r.prices[4], null); // the rest of the day is blank
    eq(r.prev, 100); eq(r.price, 103);
    throws(function () { L.parseIntraday({ chart: { result: [{ meta: {}, indicators: { quote: [{}] } }] } }); });
  });
  test('chart zoom and pan stay inside the data', function () {
    eq(L.zoomRange([0, 99], 100, 0.5, 99, 8).join(), '49,99');       // zooming at the right edge keeps it
    eq(L.zoomRange([0, 99], 100, 0.5, 0, 8).join(), '0,50');
    eq(L.zoomRange([49, 99], 100, 2, 99, 8).join(), '0,99');         // and back out
    eq(L.zoomRange([10, 18], 100, 0.5, 14, 8).join(), '10,18');      // never fewer than 8 bars
    eq(L.zoomRange([0, 4], 5, 0.5, 2, 8).join(), '0,4');
    eq(L.slideRange([20, 40], 100, -50).join(), '0,20'); eq(L.slideRange([20, 40], 100, 500).join(), '79,99');
  });

  // ---------- watchlists ----------
  test('several watchlists: cleaning, moving, sorting', function () {
    var r = L.sanitizeLists({ active: 1, lists: [{ name: ' Banks ', syms: ['hdfcbank.ns', '<b>', 'HDFCBANK.NS'] }, { name: 'banks', syms: [] }, null, { name: '', syms: 'x' }] });
    eq(r.lists.map(function (l) { return l.name; }).join('|'), 'Banks|banks 2|Watchlist'); eq(r.active, 1); eq(r.lists[0].syms.join(), 'HDFCBANK.NS');
    eq(L.sanitizeLists(null).lists.length, 1); eq(L.sanitizeLists({ active: 9, lists: [{ name: 'A', syms: [] }] }).active, 0);
    eq(L.moveItem(['a', 'b', 'c'], 0, 2).join(''), 'bca'); eq(L.moveItem(['a', 'b', 'c'], 2, 0).join(''), 'cab'); eq(L.moveItem(['a'], 0, 5).join(''), 'a');
    var data = { A: { day: 1, stats: { price: 9, hi: 10, lo: 5 } }, B: { day: -2, stats: { price: 5, hi: 10, lo: 5 } }, C: { failed: true } };
    eq(L.sortWatch(['C', 'A', 'B'], data, 'own').join(''), 'CAB'); eq(L.sortWatch(['C', 'A', 'B'], data, 'up').join(''), 'ABC');
    eq(L.sortWatch(['C', 'A', 'B'], data, 'down').join(''), 'BAC'); eq(L.sortWatch(['C', 'A', 'B'], data, 'low').join(''), 'BAC'); eq(L.sortWatch(['C', 'A', 'B'], data, 'name').join(''), 'ABC');
  });
  test('backup keeps every watchlist, and old backups still load', function () {
    var lists = { active: 1, lists: [{ name: 'Banks', syms: ['SBIN.NS'] }, { name: 'IT', syms: ['TCS.NS', 'INFY.NS'] }] };
    var b = L.readBackup(JSON.parse(JSON.stringify(L.makeBackup({ lists: lists }, '2026-12-25T00:00:00Z'))));
    eq(b.lists.lists.length, 2); eq(b.lists.active, 1); eq(b.lists.lists[1].syms.join(), 'TCS.NS,INFY.NS'); eq(b.dropped, 0);
    var old = L.readBackup({ app: 'finterm-india', version: 1, transactions: [], alerts: [], watchlist: ['TCS.NS', '!!'] });
    eq(old.lists.lists.length, 1); eq(old.lists.lists[0].syms.join(), 'TCS.NS'); eq(old.dropped, 1);
  });

  // ---------- option payoff ----------
  function leg(type, side, k, prem, lots) { return { type: type, side: side, k: k, prem: prem, lots: lots || 1 }; }
  test('payoff of single options', function () {
    var c = L.payoffStats([leg('call', 1, 100, 5)], 10);
    eq(c.maxProfit, Infinity); eq(c.maxLoss, -50); eq(c.breakevens.join(), '105'); eq(c.net, -50);
    var sc = L.payoffStats([leg('call', -1, 100, 5)], 10); eq(sc.maxProfit, 50); eq(sc.maxLoss, -Infinity); eq(sc.net, 50);
    var p = L.payoffStats([leg('put', 1, 100, 5)], 10); eq(p.maxProfit, 950); eq(p.maxLoss, -50); eq(p.breakevens.join(), '95');
    var sp = L.payoffStats([leg('put', -1, 100, 5)], 10); eq(sp.maxProfit, 50); eq(sp.maxLoss, -950); // an index can't go below zero
    eq(L.payoffStats([], 10), null);
  });
  test('payoff of spreads, straddles and condors', function () {
    var bull = L.payoffStats([leg('call', 1, 100, 6), leg('call', -1, 110, 2)], 10);
    eq(bull.maxProfit, 60); eq(bull.maxLoss, -40); eq(bull.breakevens.join(), '104');
    var str = L.payoffStats([leg('call', 1, 100, 6), leg('put', 1, 100, 4)], 1); eq(str.maxLoss, -10); eq(str.breakevens.join(), '90,110');
    var ic = L.payoffStats([leg('put', 1, 80, 1), leg('put', -1, 90, 3), leg('call', -1, 110, 3), leg('call', 1, 120, 1)], 1);
    eq(ic.maxProfit, 4); eq(ic.maxLoss, -6); eq(ic.breakevens.join(), '86,114'); eq(ic.net, 4);
    var ratio = L.payoffStats([leg('call', 1, 100, 6), leg('call', -1, 110, 2, 2)], 1); eq(ratio.maxLoss, -Infinity); eq(ratio.breakevens.join(), '102,118');
  });
  test('option charges for one order', function () {
    // worked by hand: 65 units at 114.15 = 7419.75 of premium, Rs 20 brokerage
    // exchange 2.636237 + SEBI 0.007420 + brokerage 20 = 22.643657, with 18% GST 26.719515
    near(L.orderCharges(1, 7419.75, 20), 26.719515 + 0.222593, 1e-5); // stamp duty on a buy
    near(L.orderCharges(-1, 7419.75, 20), 26.719515 + 11.129625, 1e-5); // STT on a sale
    near(L.orderCharges(1, 0, 20), 23.6, 1e-9);
    near(L.holdCharges([leg('call', 1, 25300, 114.15)], 65, 20), 26.942108 + 23.6, 1e-5);
  });
  test('breakeven after charges', function () {
    // (7419.75 + 50.542108) / (65 x 0.9985) = 115.10022 points above the strike
    var c = [leg('call', 1, 25300, 114.15)], s = L.payoffStats(c, 65, 20);
    near(s.breakevens[0], 25300 + 7470.292108 / 64.9025, 1e-6); near(s.maxLoss, -7470.292108, 1e-5); eq(s.maxProfit, Infinity); near(s.net, -7419.75, 1e-9);
    near(L.payoffAt(c, s.breakevens[0], 65, 20), 0, 1e-6);
    // a bought option breaks even further away, a sold one has less room
    ok(L.payoffStats([leg('put', 1, 25300, 114.15)], 65, 20).breakevens[0] < 25300 - 114.15);
    ok(L.payoffStats([leg('call', -1, 25300, 114.15)], 65, 20).breakevens[0] < 25300 + 114.15);
    ok(L.payoffStats([leg('put', -1, 25300, 114.15)], 65, 20).breakevens[0] > 25300 - 114.15);
    // charges can use up a small gain completely
    var tiny = L.payoffStats([leg('call', -1, 25300, 0.5)], 65, 20); eq(tiny.breakevens.length, 0); ok(tiny.maxProfit < 0);
  });
  test('spreads stay limited after charges', function () {
    var bull = [leg('call', 1, 25000, 200), leg('call', -1, 25200, 110)], bear = [leg('put', 1, 25200, 200), leg('put', -1, 25000, 190)];
    var condor = [leg('put', 1, 24600, 20), leg('put', -1, 24800, 45), leg('call', -1, 25200, 45), leg('call', 1, 25400, 20)];
    [bull, bear, condor].forEach(function (x) { var a = L.payoffStats(x, 65), b = L.payoffStats(x, 65, 20); eq(a.breakevens.length, b.breakevens.length); ok(isFinite(b.maxLoss) && isFinite(b.maxProfit)); ok(b.maxLoss < a.maxLoss && b.maxProfit < a.maxProfit); });
    var c = L.payoffStats(condor, 65, 20), p = L.payoffStats(condor, 65); ok(c.breakevens[0] > p.breakevens[0] && c.breakevens[1] < p.breakevens[1]);
  });
  test('chance of profit after charges', function () {
    var T = 0.05, r = 0.06, v = 0.13, c = [leg('call', 1, 25300, 114.15)], put = [leg('put', 1, 25200, 200), leg('put', -1, 25000, 190)];
    near(L.profitChance(c, 65, null, 25280, T, r, v), L.chanceBetween(25280, T, r, v, 25414.15, Infinity), 1e-9);
    ok(L.profitChance(c, 65, 20, 25280, T, r, v) < L.profitChance(c, 65, null, 25280, T, r, v));
    near(L.profitChance(put, 65, 20, 25280, T, r, v), L.chanceBetween(25280, T, r, v, 0, L.payoffStats(put, 65, 20).breakevens[0]), 1e-9);
    eq(L.profitChance([leg('call', -1, 25300, 0.5)], 65, 20, 25280, T, r, v), 0);
  });
  test('implied volatility and expiry time', function () {
    near(L.impliedVol(L.bsm(25000, 25200, 0.05, 0.06, 0.14, 'call').price, 25000, 25200, 0.05, 0.06, 'call'), 0.14, 1e-6);
    eq(L.impliedVol(0, 100, 100, 1, 0.06, 'call'), null); eq(L.impliedVol(500, 100, 100, 1, 0.06, 'call'), null);
    var T = 0.1, S = 25000, c = L.bsm(S, 25000, T, 0.06, 0.12, 'call').price, p = L.bsm(S, 25000, T, 0.06, 0.12, 'put').price;
    near(L.atmVol([[24000, null, 5], [25000, c, p], [26000, 1, null]], S, T, 0.06), 0.12, 1e-6); eq(L.atmVol([[20000, 5, 5]], S, T, 0.06), null);
    near(L.yearsToExpiry('2026-12-29', new Date('2026-12-24T10:00:00Z')) * 365, 5, 1e-9);
    near(L.chanceBetween(100, 1, 0.06, 0.2, 0, Infinity), 1, 1e-9); near(L.chanceBetween(100, 0.0001, 0, 0.2, 0, 100), 0.5, 0.01);
  });

  // ---------- position size ----------
  test('position size', function () {
    var r = L.positionSize({ capital: 500000, riskPct: 1, entry: 1000, stop: 950, target: 1100 });
    eq(r.qty, 100); eq(r.risk, 5000); eq(r.amount, 100000); near(r.share, 0.2, 1e-12); eq(r.ratio, 2); near(r.winRate, 1 / 3, 1e-12); eq(r.capped, false); eq(r.gain, 10000);
    var tight = L.positionSize({ capital: 100000, riskPct: 2, entry: 1000, stop: 995 });
    eq(tight.qty, 100); eq(tight.byRisk, 400); eq(tight.capped, true); eq(tight.risk, 500); eq(tight.ratio, null); // money runs out before the risk limit
    eq(L.positionSize({ capital: 100000, riskPct: 1, entry: 1000, stop: 900, costPct: 1 }).qty, 9);                 // costs are part of the loss
    eq(L.positionSize({ capital: 1000, riskPct: 1, entry: 5000, stop: 4000 }).qty, 0);
    throws(function () { L.positionSize({ capital: 1000, riskPct: 1, entry: 100, stop: 110 }); });
    throws(function () { L.positionSize({ capital: 1000, riskPct: 1, entry: 100, stop: 90, target: 95 }); });
    throws(function () { L.positionSize({ capital: 0, riskPct: 1, entry: 100, stop: 90 }); });
  });

  // ---------- coming up ----------
  test('events for holdings', function () {
    var m = { results: [['2027-01-12', 'TCS', 'TCS', '2026-12-31', 1], ['2026-12-01', 'TCS', 'TCS', '', 1], ['2027-01-14', 'WIPRO', 'Wipro', '', 1]],
      actions: [['2026-12-30', 'IOC', 'Interim Dividend - Rs 3 Per Share'], ['2027-01-08', 'STYLAMIND', 'Face Value Split (Sub-Division) - From Rs 5/- Per Share To Re 1/- Per Share']] };
    var h = [{ sym: 'TCS.NS', typ: 'stock', qty: 5 }, { sym: 'IOC.NS', typ: 'stock', qty: 100 }, { sym: 'STYLAMIND.NS', typ: 'stock', qty: 1 }, { sym: '120503', typ: 'mf', qty: 10 },
      { sym: '577GS2030.NS', typ: 'bond', qty: 200, maturity: '2030-08-03', coupon: 5.77 }, { sym: '182D010427.NS', typ: 'bond', qty: 100, maturity: '2027-03-01', coupon: null }];
    var e = L.holdingEvents(h, m, '2026-12-25', '2027-03-25');
    eq(e.map(function (x) { return x.date.slice(5) + x.kind; }).join(' '), '12-30Dividend 01-08Split 01-12Results 02-03Interest 03-01Maturity');
    eq(e[0].amount, 300); eq(e[0].days, 5); eq(e[1].amount, null); near(e[3].amount, 577, 1e-9); eq(e[4].amount, 10000);
    eq(L.holdingEvents(h, null, '2026-12-25', '2027-01-01').length, 0);
    eq(L.dividendPerShare('Interim Dividend - Rs 5 Per Share/Special Dividend - Re 0.50 Per Share'), 5.5); eq(L.dividendPerShare('Dividend - Rs1 50 Per Share'), null); eq(L.dividendPerShare('Dividend 50%'), null);
  });

  // ---------- NSE figures and the screener ----------
  var ST = {
    date: '2026-12-24', index: { '^NSEI': [20.59, 1.35, 200, 160] },
    nifty50: [['AAA', 'Alpha', 'Banks'], ['BBB', 'Beta', 'IT'], ['CCC', 'Gamma', 'IT'], ['GONE', 'No figures', 'IT']],
    stocks: { AAA: [100, 80, 500, 20, 1], BBB: [50, 100, 900, null, 4], CCC: [30, 30, 700, 10, null], 'M&M': [3442, 3442, 428023, 20.32, 0.96] }
  };
  test('NSE figures by symbol', function () {
    var a = L.nseFigures(ST, 'AAA.NS');
    eq(a.pe, 20); eq(a.eps, 5); eq(a.mcapCr, 500); eq(a.divYield, 1); eq(a.date, '2026-12-24');
    eq(L.nseFigures(ST, 'BBB.NS').pe, null); eq(L.nseFigures(ST, 'BBB.NS').eps, null); // loss-making: no P/E, not zero
    eq(L.nseFigures(ST, 'M&M.NS').pe, 20.32);
    eq(L.nseFigures(ST, '^NSEI').pe, 20.59);
    eq(L.nseFigures(ST, 'AAA.BO'), null); eq(L.nseFigures(ST, 'AAA'), null); eq(L.nseFigures(ST, 'constructor.NS'), null); eq(L.nseFigures(null, 'AAA.NS'), null);
    var q = L.closeQuote(ST, 'AAA.NS');
    eq(q.price, 100); eq(q.chg, 20); eq(q.chgPct, 25); eq(q.src, 'close'); eq(q.asOf, '2026-12-24');
    eq(L.closeQuote(ST, '^NSEI').price, 200); eq(L.closeQuote(ST, '^NSEI').chgPct, 25); eq(L.closeQuote(ST, '^BSESN'), null); eq(L.closeQuote(ST, 'ZZZ.NS'), null); eq(L.closeQuote(null, 'AAA.NS'), null);
  });
  test('the last close carries its 52-week range when NSE gives one', function () {
    var st = { date: '2026-12-24', index: { '^NSEI': [20, 1, 200, 160, 260, 150], '^CNXIT': [19, 3, 300, 310] },
      stocks: { AAA: [100, 80, 500, 20, 1, 'Alpha', 'Banks', 120, 60], NEW: [100, null, 500, null, 0, 'New'], ODD: [100, 80, 500, 20, 1, 'Odd', null, 0, 0] } };
    var q = L.closeQuote(st, 'AAA.NS'), x = L.closeQuote(st, '^NSEI');
    eq(q.hi52, 120); eq(q.lo52, 60); eq(x.hi52, 260); eq(x.lo52, 150); eq(x.price, 200);
    ['NEW.NS', 'ODD.NS', '^CNXIT'].forEach(function (s) { var c = L.closeQuote(st, s); ok(c.price > 0, s); eq(c.hi52, undefined, s); eq(c.lo52, undefined, s); });
  });
  test('screener filters and sorting', function () {
    function syms(f) { return L.screenStocks(ST, f).map(function (r) { return r.sym; }).join(' '); }
    eq(syms(), 'BBB.NS CCC.NS AAA.NS');                    // by market cap; a member without figures is left out
    eq(syms({ sort: 'pe' }), 'CCC.NS AAA.NS BBB.NS');      // no P/E sorts last
    eq(syms({ sort: 'yield' }), 'BBB.NS AAA.NS CCC.NS');
    eq(syms({ sort: 'chg' }), 'AAA.NS CCC.NS BBB.NS');
    eq(syms({ maxPE: 15 }), 'CCC.NS');                     // no P/E can't pass a P/E filter
    eq(syms({ minYield: 1 }), 'BBB.NS AAA.NS');
    eq(syms({ sector: 'IT', maxPE: NaN }), 'BBB.NS CCC.NS');
    eq(L.screenStocks(ST, {})[2].chgPct, 25);
    eq(L.screenStocks(null, {}).length, 0);
  });

  test('screener over every NSE company', function () {
    var st = {
      nifty50: [['AAA', 'Alpha', 'Banks']],
      stocks: { AAA: [100, 80, 200000, 20, 1, 'Alpha Bank', 'Banks'], MID: [45, 50, 20000, 8, 0, 'Mid Co', 'IT'], SML: [10, 11, 900, null, 6, 'Small Co'], 'NEW&': [118, null, 1500, null, 0, 'New Listing'] }
    };
    function syms(f) { return L.screenStocks(st, Object.assign({ all: true }, f)).map(function (r) { return r.sym; }).join(' '); }
    eq(syms(), 'AAA.NS MID.NS NEW&.NS SML.NS'); eq(L.screenStocks(st, {}).length, 1, 'the NIFTY 50 without all');
    eq(syms({ minCap: 1000, maxCap: 20000 }), 'NEW&.NS'); eq(syms({ minCap: 20000, maxCap: 100000 }), 'MID.NS'); eq(syms({ minCap: 100000, maxCap: NaN }), 'AAA.NS'); eq(syms({ minCap: 0, maxCap: 1000 }), 'SML.NS'); // a size on the line is in one group only
    eq(syms({ sector: 'IT' }), 'MID.NS'); eq(syms({ sector: 'Banks' }), 'AAA.NS');
    eq(syms({ sort: 'fall' }), 'MID.NS SML.NS AAA.NS NEW&.NS'); eq(syms({ sort: 'chg' }), 'AAA.NS SML.NS MID.NS NEW&.NS'); // no change sorts last both ways
    var r = L.screenStocks(st, { all: true }); eq(r[0].name, 'Alpha'); eq(r[3].name, 'Small Co'); eq(r[3].sector, null); eq(r[2].chgPct, null);
    eq(L.screenStocks(null, { all: true }).length, 0);
  });
  test('top gainers and losers', function () {
    function row(c, p, m) { return [c, p, m, null, 0, 'x']; }
    var st = { nifty50: [['D', 'Dee', 'IT']], stocks: { A: row(110, 100, 5000), B: row(105, 100, 500), C: row(100, 100, 5000), D: row(95, 100, 5000), E: row(80, 100, 5000), IPO: row(150, null, 9000) } };
    function s(l) { return l.map(function (r) { return r.sym.slice(0, -3); }).join(); }
    var m = L.dayMovers(st, { all: true }, 5);
    eq(s(m.up), 'A,B'); eq(s(m.down), 'E,D', 'biggest fall first'); eq([m.rose, m.fell, m.same].join(), '2,2,1', 'a first day of trading is not counted');
    m = L.dayMovers(st, { all: true, minCap: 1000 }, 1); eq(s(m.up), 'A'); eq(s(m.down), 'E'); eq(m.rose, 1); eq(m.fell, 2);
    m = L.dayMovers(st, {}, 5); eq(m.up.length, 0); eq(s(m.down), 'D'); eq(L.dayMovers(null, {}, 5).rose, 0);
  });

  // ---------- cache / breaker ----------
  test('cache shares in-flight requests and respects TTL', async function () {
    var t = 0, calls = 0, c = L.createCache(function () { return t; });
    var f = function () { calls++; return Promise.resolve(calls); };
    var a = await Promise.all([c.get('k', 1000, f), c.get('k', 1000, f), c.get('k', 1000, f)]);
    eq(calls, 1, 'one request for three callers'); eq(a[2], 1);
    t = 999; eq(await c.get('k', 1000, f), 1, 'still cached');
    t = 2000; eq(await c.get('k', 1000, f), 2, 'refetched after TTL');
  });
  test('cache does not keep failures', async function () {
    var calls = 0, c = L.createCache(function () { return 0; });
    var f = function () { calls++; return calls === 1 ? Promise.reject(new Error('boom')) : Promise.resolve('ok'); };
    var threw = false; try { await c.get('k', 1e9, f); } catch (e) { threw = true; }
    ok(threw, 'first call rejects'); eq(await c.get('k', 1e9, f), 'ok', 'second call retries');
  });
  test('breaker opens after repeated failures and retries after cool-down', function () {
    var t = 0, b = L.createBreaker(3, 60000, function () { return t; });
    b.failure(); b.failure(); eq(b.allow(), true);
    b.failure(); eq(b.state(), 'open'); eq(b.allow(), false);
    t = 59999; eq(b.allow(), false);
    t = 60000; eq(b.allow(), true, 'one trial call after cool-down');
    b.failure(); eq(b.allow(), false, 'trial failed: open again');
    t = 120000; eq(b.allow(), true); b.success(); eq(b.state(), 'closed');
  });

  // ---------- indicators ----------
  test('SMA and EMA basics', function () {
    var s = L.sma([1, 2, 3, 4, 5], 3);
    eq(s[1], null); eq(s[2], 2); eq(s[4], 4);
    var e = L.ema([10, 10, 10], 5); eq(e[2], 10);
  });
  test('RSI is 100 on a straight rise and 0 on a straight fall', function () {
    var up = [], dn = []; for (var i = 0; i < 30; i++) { up.push(100 + i); dn.push(200 - i); }
    eq(L.lastVal(L.rsiCalc(up)), 100); eq(L.lastVal(L.rsiCalc(dn)), 0);
  });

  // ---------- options ----------
  test('normal CDF', function () {
    near(L.normCDF(0), 0.5, 1e-7); near(L.normCDF(1.959964), 0.975, 1e-6); near(L.normCDF(-1), 0.158655, 1e-6);
  });
  test('Black-Scholes textbook values and put-call parity', function () {
    var c = L.bsm(100, 100, 1, 0.05, 0.2, 'call'), p = L.bsm(100, 100, 1, 0.05, 0.2, 'put');
    near(c.price, 10.4506, 1e-3, 'call'); near(p.price, 5.5735, 1e-3, 'put');
    near(c.price - p.price, 100 - 100 * Math.exp(-0.05), 1e-6, 'parity');
    near(c.delta - p.delta, 1, 1e-9, 'delta parity'); near(c.gamma, p.gamma, 1e-12);
    var c2 = L.bsm(23500, 24000, 0.083, 0.06, 0.135, 'call'), p2 = L.bsm(23500, 24000, 0.083, 0.06, 0.135, 'put');
    near(c2.price - p2.price, 23500 - 24000 * Math.exp(-0.06 * 0.083), 1e-6, 'parity at NIFTY scale');
  });

  // ---------- backtest ----------
  function ramp(n, start, step) { var a = []; for (var i = 0; i < n; i++) a.push(start + i * step); return a; }
  test('buy and hold fills on the day after the signal, at zero cost', function () {
    var closes = ramp(10, 100, 1);
    var r = L.runBacktest(closes, 'buy_hold', 10000, { costBps: 0 });
    eq(r.fills[0].k, 1, 'fills on day 1, not day 0'); eq(r.fills[0].px, 101);
    var q = Math.floor(10000 / 101);
    near(r.finalVal, 10000 - q * 101 + q * 109, 1e-9);
    eq(r.equity.length, closes.length); eq(r.openPosition, true); eq(r.closedTrades, 0); eq(r.winRate, null);
  });
  test('fills at the next open when opens are given', function () {
    var closes = ramp(5, 100, 1), opens = [99.5, 100.5, 101.5, 102.5, 103.5];
    var r = L.runBacktest(closes, 'buy_hold', 1000, { costBps: 0, opens: opens });
    eq(r.fills[0].px, 100.5);
  });
  test('costs are charged on both sides and reduce the result', function () {
    var closes = ramp(10, 100, 1);
    var free = L.runBacktest(closes, 'buy_hold', 10000, { costBps: 0 });
    var paid = L.runBacktest(closes, 'buy_hold', 10000, { costBps: 10 });
    ok(paid.finalVal < free.finalVal, 'costs lower the final value');
    ok(paid.costsPaid > 0);
    var q = Math.floor(10000 / (101 * 1.001)); // costs reduce how many shares the cash buys
    near(paid.finalVal, 10000 - q * 101 * 1.001 + q * 109 * 0.999, 1e-9, '10bp on the buy and on the exit');
  });
  test('crossover signal is never filled on its own bar', function () {
    var closes = ramp(60, 200, -1).concat(ramp(60, 141, 2)); // fall, then rise: SMA20 crosses above SMA50
    var sig = L.strategySignals(closes, 'sma_cross'), first = sig.indexOf(1);
    ok(first > 0, 'there is a buy signal');
    var r = L.runBacktest(closes, 'sma_cross', 100000, { costBps: 0 });
    eq(r.fills[0].k, first + 1, 'fill is one bar after the signal');
  });
  test('Sharpe uses excess return over the risk-free rate', function () {
    var closes = ramp(300, 100, 0.05);
    var a = L.runBacktest(closes, 'buy_hold', 1e6, { costBps: 0, rfAnnual: 0 });
    var b = L.runBacktest(closes, 'buy_hold', 1e6, { costBps: 0, rfAnnual: 0.06 });
    ok(b.sharpe < a.sharpe, 'higher risk-free rate lowers Sharpe');
  });
  test('adjustOpens scales opens by the adjusted/close ratio', function () {
    var o = L.adjustOpens([10, 20], [10, 20], [9, 19]);
    near(o[0], 9, 1e-12); near(o[1], 19, 1e-12);
    eq(L.adjustOpens(null, [1], [1]), null);
  });

  // ---------- storage ----------
  test('stored portfolio is validated', function () {
    var p = L.sanitizePortfolio([
      { sym: 'tcs.ns', qty: 5, cost: 3500, typ: 'stock', price: 999 },
      { sym: '<script>', qty: 1, cost: 1 }, { sym: 'INFY.NS', qty: -1, cost: 10 },
      { sym: 'HDFCBANK.NS', qty: 2, cost: 'x' }, null, { sym: 'SBIN.NS', qty: 1, cost: 800, typ: 'weird' }
    ]);
    eq(p.length, 2); eq(p[0].sym, 'TCS.NS'); eq(p[0].price, null, 'prices are not restored'); eq(p[1].typ, 'stock');
    eq(L.sanitizePortfolio('garbage').length, 0);
  });
  test('stored alerts are validated', function () {
    var a = L.sanitizeAlerts([{ id: 1, sym: 'TCS.NS', cond: 'above', val: 4000, triggered: true, hitPrice: 4010, hitAt: 5 },
      { id: 2, sym: 'TCS.NS', cond: 'sideways', val: 1 }, { id: 3, sym: 'X', cond: 'below', val: 0 }]);
    eq(a.length, 1); eq(a[0].hitPrice, 4010); eq(a[0].triggered, true);
  });

  // ---------- portfolio risk ----------
  test('alignSeries keeps only common dates', function () {
    var a = L.alignSeries([
      { dates: ['d1', 'd2', 'd3', 'd4'], prices: [1, 2, 3, 4] },
      { dates: ['d2', 'd3', 'd4', 'd5'], prices: [20, 30, null, 50] }
    ]);
    eq(a.dates.join(), 'd2,d3'); eq(a.prices[0].join(), '2,3'); eq(a.prices[1].join(), '20,30');
  });
  test('beta of a 2x levered copy is 2, of itself is 1', function () {
    var bench = [100], x = [100], y = [100], moves = [0.01, -0.02, 0.015, -0.005, 0.02, -0.01, 0.003];
    for (var i = 0; i < moves.length; i++) { bench.push(bench[i] * (1 + moves[i])); x.push(x[i] * (1 + 2 * moves[i])); y.push(bench[i + 1]); }
    near(L.portfolioRisk([x], [1], bench).beta, 2, 1e-9);
    near(L.portfolioRisk([y], [1], bench).beta, 1, 1e-9);
  });
  test('historical VaR and max drawdown on known numbers', function () {
    var r = []; for (var i = 1; i <= 101; i++) r.push((i - 51) / 1000); // -5.0% .. +5.0%
    near(L.historicalVaR(r, 0.95), 0.045, 1e-12, '5th percentile of -5..+5%');
    near(L.maxDrawdown([100, 120, 90, 130, 117]), 0.25, 1e-12);
  });
  test('risk contributions sum to 1; correlation diagonal is 1', function () {
    var cov = [[0.04, 0.006, 0.0], [0.006, 0.09, 0.012], [0.0, 0.012, 0.01]];
    var rc = L.riskContributions([0.5, 0.3, 0.2], cov);
    near(rc[0] + rc[1] + rc[2], 1, 1e-12);
    var c = L.corrMatrix(cov); near(c[1][1], 1, 1e-12); near(c[0][1], 0.006 / Math.sqrt(0.04 * 0.09), 1e-12); near(c[0][1], c[1][0], 1e-15);
  });
  test('capped simplex projection respects the cap and sums to 1', function () {
    var w = L.projectCappedSimplex([0.9, 0.5, -0.2, 0.1], 0.4);
    near(w.reduce(function (a, b) { return a + b; }, 0), 1, 1e-9);
    ok(w.every(function (x) { return x >= -1e-12 && x <= 0.4 + 1e-12; }), 'within [0, 0.4]: ' + w);
  });
  test('min variance on uncorrelated assets = inverse-variance weights', function () {
    var cov = [[0.04, 0, 0], [0, 0.09, 0], [0, 0, 0.01]];
    var w = L.minVarianceWeights(cov, 1), inv = [25, 1 / 0.09, 100], s = inv[0] + inv[1] + inv[2];
    for (var i = 0; i < 3; i++) near(w[i], inv[i] / s, 1e-6, 'weight ' + i);
    var capped = L.minVarianceWeights(cov, 0.5);
    near(capped[2], 0.5, 1e-6, 'lowest-vol asset held at the 50% cap');
  });
  test('two holdings: min volatility is uncapped, so it beats 50/50', function () {
    eq(L.minVolCap(2), 1); eq(L.minVolCap(3), 0.4); eq(L.minVolCap(8), 0.4);
    var cov = [[0.0002, 0.00005], [0.00005, 0.0004]]; // lower-vol first asset, correlation 0.18
    var w = L.minVarianceWeights(cov, L.minVolCap(2));
    var exact = (0.0004 - 0.00005) / (0.0002 + 0.0004 - 2 * 0.00005); // closed-form two-asset minimum
    near(w[0], exact, 1e-6, 'closed-form weight');
    ok(L.portVariance(w, cov) < L.portVariance([0.5, 0.5], cov), 'lower variance than equal weight');
  });
  test('risk parity on uncorrelated assets = inverse-volatility weights', function () {
    var cov = [[0.04, 0, 0], [0, 0.09, 0], [0, 0, 0.01]];
    var w = L.riskParityWeights(cov), inv = [5, 1 / 0.3, 10], s = inv[0] + inv[1] + inv[2];
    for (var i = 0; i < 3; i++) near(w[i], inv[i] / s, 1e-6, 'weight ' + i);
    var corr = [[0.04, 0.012, 0.002], [0.012, 0.09, 0.006], [0.002, 0.006, 0.01]];
    var rc = L.riskContributions(L.riskParityWeights(corr), corr);
    for (var j = 0; j < 3; j++) near(rc[j], 1 / 3, 1e-6, 'equal risk share ' + j);
  });
  test('CSV quotes commas/quotes and defuses formulas', function () {
    eq(L.toCSV([['a,b', 'say "hi"', -12.5, '=HYPERLINK("x")', '-3', null]]),
      '"a,b","say ""hi""",-12.5,"\'=HYPERLINK(""x"")",-3,\r\n');
  });

  // ---------- transactions + XIRR ----------
  test('FIFO: holdings, average cost of what is left, realised profit', function () {
    var t = L.sanitizeTxns([
      { id: 1, sym: 'tcs.ns', side: 'buy', qty: 10, price: 100, date: '2024-01-10' },
      { id: 2, sym: 'TCS.NS', side: 'buy', qty: 10, price: 200, date: '2024-06-10' },
      { id: 3, sym: 'TCS.NS', side: 'sell', qty: 15, price: 300, date: '2025-01-10' }
    ]);
    var b = L.buildHoldings(t);
    eq(b.errors.length, 0); eq(b.holdings.length, 1);
    eq(b.holdings[0].qty, 5); near(b.holdings[0].cost, 200, 1e-9, 'oldest lot sold first');
    near(b.realised, 15 * 300 - (10 * 100 + 5 * 200), 1e-9);
  });
  test('a sale larger than the holding is refused, and a full sale closes it', function () {
    var b = L.buildHoldings(L.sanitizeTxns([
      { sym: 'A.NS', side: 'buy', qty: 2, price: 10, date: '2024-01-01' },
      { sym: 'A.NS', side: 'sell', qty: 3, price: 12, date: '2024-02-01' },
      { sym: 'B.NS', side: 'sell', qty: 1, price: 5, date: '2023-01-01' },
      { sym: 'B.NS', side: 'buy', qty: 1, price: 4, date: '2023-06-01' },
      { sym: 'C.NS', side: 'buy', qty: 1, price: 4, date: '2023-06-01' },
      { sym: 'C.NS', side: 'sell', qty: 1, price: 6, date: '2023-07-01' }
    ]));
    eq(b.errors.length, 2, 'oversell and sell-before-buy');
    eq(b.holdings.map(function (h) { return h.sym; }).sort().join(), 'A.NS,B.NS');
    near(b.realised, 2, 1e-9);
  });
  test('transactions are validated; old positions become undated buys', function () {
    var t = L.sanitizeTxns([{ id: 5, sym: '122639', typ: 'mf', side: 'buy', qty: 1.5, price: 80, date: '2024-02-30', name: 'Fund' },
      { id: 5, sym: '<x>', side: 'buy', qty: 1, price: 1 }, { sym: 'TCS.NS', side: 'hold', qty: 1, price: 1 },
      { sym: 'TCS.NS', side: 'buy', qty: 1, price: 1 }]);
    eq(t.length, 2); eq(t[0].date, null, 'impossible date dropped'); eq(t[0].name, 'Fund'); eq(t[1].id, 6, 'missing id assigned');
    var g = L.sanitizeTxns([{ sym: '726GS2033.NS', typ: 'bond', side: 'buy', qty: 10, price: 102, date: '2026-12-01', name: ' 7.26% GOI 2033 ' },
      { sym: 'TCS.NS', typ: 'stock', side: 'buy', qty: 1, price: 1, date: '2026-12-01', name: '  ' }]);
    eq(g[0].name, '7.26% GOI 2033', 'bonds keep their name'); eq(g[1].name, null, 'a blank name is dropped');
    var legacy = L.legacyToTxns([{ sym: 'INFY.NS', qty: 3, cost: 1500, typ: 'stock' }]);
    eq(legacy[0].side, 'buy'); eq(legacy[0].price, 1500); eq(legacy[0].date, null);
  });
  test('XIRR matches known answers', function () {
    near(L.xirr([{ date: '2021-01-01', amt: -1000 }, { date: '2022-01-01', amt: 1100 }]), 0.10, 1e-9);
    near(L.xirr([{ date: '2021-01-01', amt: -1000 }, { date: '2022-01-01', amt: 800 }]), -0.20, 1e-9);
    // two buys a year apart, worth 2310 two years after the first: 10% a year on both
    near(L.xirr([{ date: '2021-01-01', amt: -1000 }, { date: '2022-01-01', amt: -1000 }, { date: '2023-01-01', amt: 1210 + 1100 }]), 0.10, 1e-6);
    eq(L.xirr([{ date: '2021-01-01', amt: -1000 }]), null);
    eq(L.xirr([{ date: '2021-01-01', amt: -1000 }, { date: '2021-01-01', amt: 1000 }]), null);
  });
  test('XIRR cash flows need dates and prices', function () {
    var tx = [{ side: 'buy', qty: 1, price: 100, date: '2024-01-01' }];
    eq(L.portfolioCashflows(tx, [{ qty: 1, price: null }], '2025-01-01').reason, 'prices');
    eq(L.portfolioCashflows([{ side: 'buy', qty: 1, price: 100, date: null }], [], '2025-01-01').reason, 'undated');
    var cf = L.portfolioCashflows(tx, [{ qty: 1, price: 110 }], '2025-01-01');
    eq(cf.flows.length, 2); near(cf.years, 366 / 365, 1e-9);
  });
  test('growth chart replays trades and the same money in the Nifty 50', function () {
    var bench = { dates: ['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09'], prices: [100, 110, 121, 110] };
    var hists = { 'mf:111': { dates: ['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09'], prices: [10, 11, 12, 12] } };
    var tx = [
      { id: 1, sym: '111', typ: 'mf', side: 'buy', qty: 10, price: 10, date: '2025-01-06' },
      { id: 2, sym: '111', typ: 'mf', side: 'buy', qty: 10, price: 12, date: '2025-01-08' },
      { id: 3, sym: '111', typ: 'mf', side: 'sell', qty: 10, price: 12, date: '2025-01-09' },
      { id: 4, sym: '726GS2033.NS', typ: 'bond', side: 'buy', qty: 1, price: 100, date: '2025-01-06' }
    ];
    var g = L.growthSeries(tx, hists, bench);
    eq(g.dates.join(), bench.dates.join());
    eq(g.value.join(), '100,110,240,120');
    near(g.nifty[0], 100, 1e-9); near(g.nifty[1], 110, 1e-9);
    near(g.nifty[2], 121 + 120, 1e-9);                       // 120 more bought at 121
    near(g.nifty[3], (1 + 120 / 121) / 2 * 110, 1e-9);       // the sale took half of the portfolio, so half the Nifty units
    eq(g.invested.join(), '100,100,220,100');
    eq(g.left.join(), '726GS2033.NS');                       // no history: left out with its trades
    // a purchase on a Saturday goes in on the next trading day, at that day's Nifty
    var fm = { dates: ['2025-01-03', '2025-01-06'], prices: [100, 120] };
    var w = L.growthSeries([{ id: 1, sym: '111', typ: 'mf', side: 'buy', qty: 10, price: 10, date: '2025-01-03' },
      { id: 2, sym: '111', typ: 'mf', side: 'buy', qty: 10, price: 10.5, date: '2025-01-04' }],
      { 'mf:111': { dates: ['2025-01-03', '2025-01-06'], prices: [10, 10.5] } }, fm);
    eq(w.invested.join(), '100,205'); near(w.nifty[1], 120 + 105, 1e-9); eq(w.value[1], 210);
    // trades before the histories start count as money put in at the first day's value
    var early = L.growthSeries([{ id: 1, sym: '111', typ: 'mf', side: 'buy', qty: 5, price: 8, date: '2024-06-03' }], hists, bench);
    eq(early.dates[0], '2025-01-06'); eq(early.invested[0], 50); eq(early.nifty[0], 50);
    eq(L.growthSeries([], hists, bench), null);
    eq(L.growthSeries(tx, {}, bench), null);
  });

  // ---------- mutual funds ----------
  test('mfapi NAV history is parsed oldest first', function () {
    var m = L.parseMfapi({ meta: { scheme_name: 'X Fund - Direct - Growth', scheme_code: 122639 },
      data: [{ date: '18-12-2026', nav: '90.50' }, { date: '17-12-2026', nav: '90.00' }, { date: 'bad', nav: '1' }, { date: '16-12-2026', nav: 'NaN' }] });
    eq(m.dates.join(), '2026-12-17,2026-12-18'); eq(m.prices[1], 90.5); eq(m.code, '122639');
    eq(L.parseMfapi({ status: 'error' }), null);
    ok(L.isMfCode('122639') && !L.isMfCode('TCS.NS'));
  });

  // ---------- fund search ----------
  var FUNDS = L.prepareFunds([
    [122639, 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth', 'Flexi Cap'],
    [153964, 'Parag Parikh Flexi Cap Fund - Direct Plan - Monthly IDCW Payout', 'Flexi Cap'],
    [122640, 'Parag Parikh Flexi Cap Fund - Regular Plan - Growth', 'Flexi Cap'],
    [118955, 'HDFC Flexi Cap Fund - Growth Option - Direct Plan', 'Flexi Cap'],
    [125497, 'SBI SMALL CAP FUND - Direct Plan - Growth', 'Small Cap'],
    [120828, 'Quant Small Cap Fund - Growth Option - Direct Plan', 'Small Cap'],
    [118989, 'HDFC Mid-Cap Opportunities Fund - Growth Option - Direct Plan', 'Mid Cap'],
    [120684, 'HDFC NIFTY Midcap 150 Index Fund - Direct Plan - Growth Option', 'Index'],
    [120717, 'ICICI Prudential Nifty Next 50 Index Fund - Direct Plan - Growth', 'Index'],
    [120716, 'ICICI Prudential Nifty 50 Index Fund - Direct Plan - Cumulative', 'Index'],
    ['bad', 'No code', ''], [12345, '', '']
  ]);
  function codes(r) { return r.map(function (f) { return f.code; }).join(); }
  test('fund search finds funds despite typos and partial words', function () {
    eq(FUNDS.length, 10, 'rows without a scheme code or a name are dropped');
    var r = L.searchFunds(FUNDS, 'parekh flexi cap');
    eq(codes(r), '122639,122640,153964', 'misspelt Parikh still matches; growth before IDCW, Direct before Regular');
    eq(L.searchFunds(FUNDS, 'parag')[0].code, '122639');
    eq(codes(L.searchFunds(FUNDS, 'flex')), '118955,122639,122640,153964', 'a word start matches; equal matches go shortest name first');
    eq(codes(L.searchFunds(FUNDS, 'smallcap')), '125497,120828', 'two words typed as one');
    eq(codes(L.searchFunds(FUNDS, 'sbi small')), '125497');
    eq(codes(L.searchFunds(FUNDS, 'hdfc midcap')), '118989,120684', 'midcap matches Mid-Cap, and words in the name\'s own order rank first');
    eq(L.searchFunds(FUNDS, 'icici nifty 50 index')[0].code, '120716', 'Nifty 50 before Nifty Next 50; Cumulative counts as growth');
    eq(L.searchFunds(FUNDS, 'parikh flexi cap')[0].name, 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth');
  });
  test('fund search by code, and what it does not match', function () {
    eq(codes(L.searchFunds(FUNDS, '1226')), '122639,122640');
    eq(codes(L.searchFunds(FUNDS, '122640')), '122640');
    eq(L.searchFunds(FUNDS, 'axis bluechip').length, 0, 'every word must match');
    eq(L.searchFunds(FUNDS, 'cpa').length, 0, 'no typos allowed in 3-letter words');
    eq(L.searchFunds(FUNDS, '  ').length, 0);
    eq(L.searchFunds(FUNDS, 'cap', 2).length, 2, 'limit');
    eq(L.editDistance('parekh', 'parikh', 1), 1);
    eq(L.editDistance('abcdef', 'uvwxyz', 2), 3, 'gives up past the limit');
    eq(L.fundWords('Large & Mid-Cap').join(), 'large,and,mid,cap');
  });
  test('ETF and government security search', function () {
    var LISTED = L.prepareListed([
      ['NIFTYBEES.NS', 'Nippon India Nifty 50 ETF', 'Equity ETF', 1795.22],
      ['HDFCVALUE.NS', 'HDFC Nifty 50 Value 20 ETF', 'Equity ETF', 1.5],
      ['SETFNIF50.NS', 'SBI Nifty 50 ETF', 'Equity ETF', 420],
      ['GOLDBEES.NS', 'Nippon India Gold ETF', 'Gold ETF', 3111.66],
      ['726GS2033.NS', '7.26% GOI 2033', 'G-Sec', 0.08, 102.21, '2026-12-17'],
      ['766GJ32.NS', '7.66% Gujarat SDL 2032', 'State loan (SDL)', 0.03, 98.56, '2026-12-15'],
      ['91D140127.NS', '91-day T-Bill, matures 14 Jan 2027', 'T-Bill', 0.12, 97.38, '2026-12-17'],
      ['SGBJUN28.NS', 'SGB 2.50% 2028 Series III', 'Gold bond (SGB)', 2.91, 12398.18, '2026-12-18'],
      ['bad symbol!', 'X', ''], ['OK.NS', '', '']
    ]);
    eq(LISTED.length, 8, 'rows without a valid symbol or a name are dropped');
    eq(codes(L.searchFunds(LISTED, 'nifty 50')), 'NIFTYBEES.NS,SETFNIF50.NS,HDFCVALUE.NS', 'equal matches: most traded first');
    eq(L.searchFunds(LISTED, 'niftybees')[0].code, 'NIFTYBEES.NS', 'by symbol');
    eq(L.searchFunds(LISTED, 'gold')[0].code, 'GOLDBEES.NS');
    eq(codes(L.searchFunds(LISTED, 'sgb')), 'SGBJUN28.NS', 'by category');
    eq(codes(L.searchFunds(LISTED, 'tbill')), '91D140127.NS', 'T-Bill typed as one word');
    eq(codes(L.searchFunds(LISTED, 'gujrat sdl')), '766GJ32.NS', 'state name with a typo');
    var g = L.searchFunds(LISTED, '7.26 2033');
    eq(g[0].code, '726GS2033.NS', 'coupon and year');
    eq(g[0].close, 102.21); eq(g[0].date, '2026-12-17', 'the NSE close travels with the match');
    eq(L.searchFunds(LISTED, 'nifty')[0].close, undefined, 'ETFs carry no stored close');
    eq(codes(L.searchFunds(LISTED, '2033')), '726GS2033.NS', 'a number that is not a scheme code is matched as a word');
  });

  // ---------- indicator alerts ----------
  test('indicator alerts read RSI, moving averages and volume', function () {
    var down = ramp(40, 200, -2), up = ramp(250, 100, 1);
    ok(L.indicatorReading('rsi_below', 30, { prices: down }).state, 'steady fall: RSI under 30');
    ok(!L.indicatorReading('rsi_above', 70, { prices: down }).state);
    ok(L.indicatorReading('ma_up', 200, { prices: up }).state, 'rising price is above its 200-day average');
    eq(L.indicatorReading('ma_up', 200, { prices: down }), null, 'not enough history');
    var vols = []; for (var i = 0; i < 25; i++) vols.push(1000); vols[24] = 2500;
    var v = L.indicatorReading('vol_spike', 2, { prices: ramp(25, 100, 1), volumes: vols });
    near(v.value, 2.5, 1e-9); ok(v.state);
  });
  test('crossing alerts arm first, then fire; level alerts fire at once', function () {
    var a = { cond: 'ma_up', armed: false };
    eq(L.stepAlert(a, true).fire, false, 'already above: does not fire');
    var s = L.stepAlert(a, false); eq(s.armed, true);
    a.armed = true; eq(L.stepAlert(a, true).fire, true, 'crossed');
    eq(L.stepAlert({ cond: 'rsi_below' }, true).fire, true);
    ok(L.alertValueOk('rsi_below', 30) && !L.alertValueOk('rsi_below', 120) && !L.alertValueOk('ma_up', 500) && !L.alertValueOk('vol_spike', 1));
    var kept = L.sanitizeAlerts([{ id: 1, sym: 'TCS.NS', cond: 'ma_down', val: 50, armed: true }, { id: 2, sym: 'TCS.NS', cond: 'rsi_above', val: 0 }]);
    eq(kept.length, 1); eq(kept[0].armed, true);
  });

  // ---------- walk-forward ----------
  test('default strategy settings give the same signals as before', function () {
    var closes = ramp(60, 200, -1).concat(ramp(60, 141, 2));
    eq(JSON.stringify(L.strategySignals(closes, 'sma_cross', { fast: 20, slow: 50 })), JSON.stringify(L.strategySignals(closes, 'sma_cross')));
    eq(L.strategyParamLabel('rsi_ob'), 'RSI 30/70');
    L.STRATEGY_GRID.sma_cross.forEach(function (p) { ok(p.fast < p.slow, 'fast below slow'); });
  });
  test('walk-forward trades only days after its tuning window', function () {
    var closes = [];
    for (var i = 0; i < 700; i++) closes.push(100 + 20 * Math.sin(i / 15) + i * 0.05);
    var w = L.walkForward(closes, 'sma_cross', 100000, { costBps: 10, train: 252, test: 126 });
    eq(w.from, 252); eq(w.windows[0].from, 252); eq(w.windows[w.windows.length - 1].to, 699);
    eq(w.wf.equity.length, 700 - 252); eq(w.bh.equity.length, 700 - 252);
    ok(w.hindsight.res.ret >= w.def.ret - 1e-9, 'hindsight pick is at least as good as the default on the same days');
    eq(L.walkForward(closes.slice(0, 300), 'sma_cross', 1e5, {}), null, 'too short');
    eq(L.walkForward(closes, 'buy_hold', 1e5, {}), null, 'nothing to tune');
  });

  // ---------- watchlist, comparison ----------
  test('watchlist stats, sparkline and comparison', function () {
    var s = L.watchStats([100, 120, null, 90, 108]);
    near(s.fromHi, -0.1, 1e-12); near(s.fromLo, 0.2, 1e-12);
    eq(L.sparkPoints([1, 2], 10, 10), '0.0,9.0 10.0,1.0');
    eq(L.sanitizeWatch(['tcs.ns', 'TCS.NS', '<b>', 'INFY.NS']).join(), 'TCS.NS,INFY.NS');
    var c = L.compareStats([100, 110, 99, 121], [50, 55, 49.5, 60.5]);
    near(c.a.ret, 0.21, 1e-12); near(c.corr, 1, 1e-9); near(c.a.dd, 0.1, 1e-12);
  });

  // ---------- planner ----------
  test('SIP: required amount reaches the goal exactly', function () {
    var need = L.sipRequired(1e6, 10, 0.12, 50000, 0.1);
    near(L.sipPath(need, 120, 0.12, 0.1, 50000).pop(), 1e6, 1e-6);
    eq(L.sipRequired(1e5, 10, 0.12, 1e5, 0), 0, 'savings already enough');
    near(L.sipPath(1000, 12, 0, 0, 0).pop(), 12000, 1e-9, 'zero return: just the deposits');
  });
  test('goal simulation is repeatable and centred on the expected return', function () {
    var o = { monthly: 0, existing: 1e5, years: 10, mean: 0.10, vol: 0.15, paths: 4000, seed: 7 };
    var a = L.goalSimulation(o), b = L.goalSimulation(o);
    eq(a[100], b[100], 'same seed, same answer');
    var avg = a.reduce(function (s, x) { return s + x; }, 0) / a.length;
    near(avg / (1e5 * Math.pow(1.1, 10)), 1, 0.05, 'mean outcome near 10% a year');
    near(L.percentile([1, 2, 3, 4], 0.5), 2.5, 1e-12);
  });

  // ---------- stress test ----------
  test('stress test: worst fall, actual moves, beta fallback', function () {
    var d = ['2020-01-01', '2020-01-02', '2020-01-03', '2020-01-06', '2020-01-07'];
    var f = L.worstFall(d, [100, 120, 90, 60, 80], '2020-01-01', '2020-12-31');
    near(f.fall, -0.5, 1e-12); eq(f.peakDate, '2020-01-02'); eq(f.troughDate, '2020-01-06');
    var r = L.stressEstimate([
      { value: 1000, hist: { dates: d, prices: [10, 10, 9, 8, 9] }, beta: 1 },
      { value: 1000, hist: null, beta: 0.5 },
      { value: 1000, hist: null, beta: null }
    ], f);
    near(r.per[0].move, -0.2, 1e-12); eq(r.per[0].how, 'actual'); near(r.per[1].move, -0.25, 1e-12);
    eq(r.per[2].move, null); near(r.pct, -0.225, 1e-12); eq(r.actual, 1); eq(r.est, 1);
    eq(L.valueOnOrBefore(d, [1, 2, 3, 4, 5], '2020-03-01', 7), null, 'too far from the last price');
  });

  // ---------- backup ----------
  test('backup round trip, and bad files are rejected with a reason', function () {
    var data = { txns: L.sanitizeTxns([{ sym: 'TCS.NS', side: 'buy', qty: 1, price: 10, date: '2024-01-01' }]),
      alerts: L.sanitizeAlerts([{ id: 1, sym: 'TCS.NS', cond: 'above', val: 5 }]), lists: { active: 0, lists: [{ name: 'My picks', syms: ['INFY.NS'] }] } };
    var back = L.readBackup(JSON.parse(JSON.stringify(L.makeBackup(data, '2026-12-19T00:00:00Z'))));
    eq(back.txns.length, 1); eq(back.alerts.length, 1); eq(back.lists.lists[0].syms[0], 'INFY.NS'); eq(back.dropped, 0);
    function msg(o) { try { L.readBackup(o); return ''; } catch (e) { return e.message; } }
    ok(/not a FINTERM/.test(msg({ hello: 1 })));
    ok(/version/.test(msg({ app: 'finterm-india', version: 9 })));
    ok(/sale of 1 on 2024-01-01 is more than the 0 held/.test(msg({ app: 'finterm-india', version: 1, transactions: [{ sym: 'A.NS', side: 'sell', qty: 1, price: 1, date: '2024-01-01' }] })));
  });

  // ---------- day change ----------
  test('day change: rupee and % always agree, never measured from range start', function () {
    // Yahoo's real shape for TMPV.NS: percent only, chartPreviousClose three months back
    var d = L.quoteDayChange(257.1, { regularMarketChangePercent: 1.22, chartPreviousClose: 303.8 }, [254, 257.1]);
    near(d.chgPct, 1.22, 1e-9); near(d.chg, 257.1 - 257.1 / 1.0122, 1e-9); ok(d.chg > 0, 'same sign as percent');
    var both = L.quoteDayChange(100, { regularMarketChange: -2, regularMarketChangePercent: -1.96 });
    eq(both.chg, -2); eq(both.chgPct, -1.96);
    var prev = L.quoteDayChange(105, { previousClose: 100, chartPreviousClose: 50 });
    near(prev.chg, 5, 1e-9); near(prev.chgPct, 5, 1e-9);
    var bars = L.quoteDayChange(102, { chartPreviousClose: 50 }, [90, 100, 102]);
    near(bars.chgPct, 2, 1e-9);
    var none = L.quoteDayChange(102, { chartPreviousClose: 50 }, [102]);
    eq(none.chg, null); eq(none.chgPct, null);
  });

  // ---------- heatmap + AI messages ----------
  test('heatmap tiles map to the right Yahoo symbols', function () {
    eq(L.heatmapYahooSymbol('RELIANCE'), 'RELIANCE.NS');
    eq(L.heatmapYahooSymbol('M&M'), 'M&M.NS');
    eq(L.heatmapYahooSymbol('NIFTY50'), '^NSEI');
    eq(L.heatmapYahooSymbol('SPX'), '^GSPC');
    eq(L.heatmapYahooSymbol('SSE'), '000001.SS');
  });
  test('spark day change: Yahoo figure first, else last two closes', function () {
    eq(L.sparkDayChange({ fulldayChangePercent: -0.78, close: [100, 110] }), -0.78);
    near(L.sparkDayChange({ close: [100, null, 102] }), 2, 1e-9, 'skips gaps');
    eq(L.sparkDayChange({ close: [100] }), null);
    eq(L.sparkDayChange({ close: [0, 5] }), null);
    eq(L.sparkDayChange(undefined), null);
  });
  test('spark batches respect the size limit and keep & symbols separate', function () {
    var syms = []; for (var i = 0; i < 25; i++) syms.push('S' + i + '.NS');
    syms.push('M&M.NS', 'S0.NS');
    var p = L.sparkBatches(syms, 20);
    eq(p.batches.length, 2); eq(p.batches[0].length, 20); eq(p.batches[1].length, 5);
    eq(JSON.stringify(p.single), '["M&M.NS"]');
  });
  test('AI errors read as plain messages for visitors', function () {
    var off = L.aiErrorMessage(502, 'The AI service is unavailable right now (upstream 401). Please try again later.');
    ok(/coming soon/.test(off), 'invalid key reads as coming soon');
    ok(!/401|upstream/.test(off), 'no technical detail shown');
    eq(L.aiErrorMessage(0, 'Failed to fetch'), off);
    eq(L.aiErrorMessage(500, 'Server misconfigured'), off);
    ok(/busy/.test(L.aiErrorMessage(503, 'upstream 529')), 'overload reads as busy');
    eq(L.aiErrorMessage(429, 'Too many AI requests from your network. Try again in 5 minute(s).'), 'Too many AI requests from your network. Try again in 5 minute(s).');
    ok(/try again later/.test(L.aiErrorMessage(502, 'Upstream request to Claude API failed.')), 'other failures');
  });

  // ---------- AI proxy ----------
  function fakeRes() {
    var r = { statusCode: 0, headers: {}, body: undefined, ended: false };
    r.setHeader = function (k, v) { r.headers[k.toLowerCase()] = v; };
    r.status = function (c) { r.statusCode = c; return r; };
    r.json = function (b) { r.body = b; r.ended = true; return r; };
    r.end = function () { r.ended = true; return r; };
    return r;
  }
  var GOOD = 'https://basusrinjal-arch.github.io';
  function post(origin, ip, prompt) {
    return { method: 'POST', headers: { origin: origin, 'x-forwarded-for': ip || '1.2.3.4' }, body: { prompt: prompt == null ? 'hello' : prompt } };
  }
  var fetchCalls = 0, upstreamStatus = 200;
  var g = isNode ? global : root;
  var realFetch = g.fetch;
  function stubFetch() {
    fetchCalls = 0;
    g.fetch = function () {
      fetchCalls++;
      var st = upstreamStatus;
      return Promise.resolve({ ok: st === 200, status: st, json: function () {
        return Promise.resolve(st === 200 ? { content: [{ type: 'text', text: 'ok' }], usage: {} } : { error: { message: 'secret billing detail' } });
      } });
    };
  }
  function restoreFetch() { g.fetch = realFetch; upstreamStatus = 200; }

  test('proxy rejects other origins before calling the API', async function () {
    handler._test.resetLimiter(); stubFetch();
    try {
      var r = fakeRes(); await handler(post('https://evil.example', '9.9.9.9'), r);
      eq(r.statusCode, 403); eq(fetchCalls, 0, 'no upstream call');
      var r2 = fakeRes(); await handler({ method: 'POST', headers: {}, body: { prompt: 'x' } }, r2);
      eq(r2.statusCode, 403, 'no origin at all (curl) is rejected');
    } finally { restoreFetch(); }
  });
  test('proxy answers allowed origin and returns only the content', async function () {
    handler._test.resetLimiter(); stubFetch();
    try {
      var r = fakeRes(); await handler(post(GOOD), r);
      eq(r.statusCode, 200); eq(r.body.content[0].text, 'ok'); eq(r.body.usage, undefined);
      eq(r.headers['access-control-allow-origin'], GOOD); eq(fetchCalls, 1);
      var r2 = fakeRes(); await handler({ method: 'POST', headers: { referer: GOOD + '/finterm-india/' }, body: { prompt: 'x' } }, r2);
      eq(r2.statusCode, 200, 'Referer fallback works');
    } finally { restoreFetch(); }
  });
  test('proxy rate-limits per IP', async function () {
    handler._test.resetLimiter(); stubFetch();
    try {
      for (var i = 0; i < handler._test.RATE_PER_IP; i++) { var r = fakeRes(); await handler(post(GOOD, '5.5.5.5'), r); eq(r.statusCode, 200); }
      var over = fakeRes(); await handler(post(GOOD, '5.5.5.5'), over);
      eq(over.statusCode, 429); ok(Number(over.headers['retry-after']) > 0, 'Retry-After set');
      var other = fakeRes(); await handler(post(GOOD, '6.6.6.6'), other);
      eq(other.statusCode, 200, 'other IPs unaffected');
      eq(fetchCalls, handler._test.RATE_PER_IP + 1, 'blocked request never reached the API');
    } finally { restoreFetch(); }
  });
  test('proxy daily cap', function () {
    handler._test.resetLimiter();
    var now = Date.UTC(2026, 11, 12, 6), blocked = null;
    for (var i = 0; i <= handler._test.DAILY_CAP; i++) blocked = handler._test.checkRate('10.0.' + Math.floor(i / 250) + '.' + (i % 250), now);
    ok(blocked && blocked.status === 429, 'request over the cap is refused');
    eq(handler._test.checkRate('11.0.0.1', Date.UTC(2026, 11, 13, 0, 1)), null, 'resets the next UTC day');
  });
  test('proxy hides upstream error details and validates input', async function () {
    handler._test.resetLimiter(); stubFetch(); upstreamStatus = 401;
    try {
      var r = fakeRes(); await handler(post(GOOD), r);
      eq(r.statusCode, 502); ok(JSON.stringify(r.body).indexOf('secret') === -1, 'no upstream detail leaked');
      var r2 = fakeRes(); await handler(post(GOOD, '7.7.7.7', 'x'.repeat(5000)), r2); eq(r2.statusCode, 400);
      var r3 = fakeRes(); await handler({ method: 'OPTIONS', headers: { origin: GOOD } }, r3); eq(r3.statusCode, 204);
      var r4 = fakeRes(); await handler({ method: 'GET', headers: { origin: GOOD } }, r4); eq(r4.statusCode, 405);
    } finally { restoreFetch(); }
  });

  // ---------- results calendar, flows, news links, macro data ----------
  test('upcoming results drop past dates, sort, and filter by NIFTY 50 and text', function () {
    var rows = [['2027-01-16', 'HDFCBANK', 'HDFC Bank', '2026-12-31', 1], ['2027-01-12', 'TCS', 'Tata Consultancy Services', '2026-12-31', 1],
      ['2027-01-12', 'GMBREW', 'GM Breweries', '', 0], ['2026-12-23', 'OLD', 'Old Co', '2026-09-30', 1], ['bad', 'X', 'X', '', 0], null, ['2027-01-20', '<b>', 'Junk', '', 0]];
    var all = L.upcomingResults(rows, '2026-12-24');
    eq(all.map(function (r) { return r.sym; }).join(), 'GMBREW,TCS,HDFCBANK');
    eq(all[1].days, 19); eq(all[0].quarter, null); eq(all[1].quarter, '2026-12-31');
    eq(L.upcomingResults(rows, '2026-12-24', { nifty: true }).length, 2);
    eq(L.upcomingResults(rows, '2026-12-24', { q: 'tcs.ns' })[0].sym, 'TCS');
    eq(L.upcomingResults(rows, '2026-12-24', { q: 'hdfc b' })[0].sym, 'HDFCBANK');
    eq(L.upcomingResults(rows, '2027-01-12').length, 3, 'a meeting today still counts');
    eq(L.upcomingResults(rows, '2027-03-01').length, 0, 'an old file shows nothing, not stale dates');
    eq(L.upcomingResults(undefined, '2026-12-24').length, 0);
  });
  test('FII/DII flows are read only when complete', function () {
    var f = L.readFlows({ date: '2026-12-24', fii: [7177.25, 9032.4, -1855.15], dii: [14492.91, 12281.71, 2211.2] });
    eq(f.date, '2026-12-24'); eq(f.fii.net, -1855.15); eq(f.dii.buy, 14492.91); near(f.net, 356.05, 1e-6);
    eq(L.readFlows(null), null); eq(L.readFlows({ date: '2026-12-24', fii: [1, 2, 3] }), null);
    eq(L.readFlows({ date: 'x', fii: [1, 2, 3], dii: [1, 2, 3] }), null);
    eq(L.readFlows({ date: '2026-12-24', fii: [1, 2, '3'], dii: [1, 2, 3] }), null);
  });
  test('dates and news links are formatted and encoded', function () {
    eq(L.fmtDay('2027-01-12'), '12 Jan 2027'); eq(L.fmtDay('2027-01-12', true), 'Tue 12 Jan 2027'); eq(L.fmtDay('nope'), '');
    eq(L.daysBetween('2026-12-24', '2027-01-01'), 8);
    var mm = L.stockNewsLinks('M&M.NS', 'Mahindra & Mahindra');
    ok(mm[0].url.indexOf('Mahindra%20%26%20Mahindra%20share') > 0, mm[0].url);
    ok(/symbol=M%26M$/.test(mm[1].url), mm[1].url); eq(mm[2].url, 'https://www.screener.in/company/M%26M/');
    eq(L.stockNewsLinks('^NSEI', 'Nifty 50').length, 1, 'an index has no company filings');
  });
  test('macro figures agree with each other', function () {
    var M = isNode ? require('../data.js') : root;
    function val(l) { return parseFloat(M.MACRO_DATA.filter(function (m) { return m.l === l; })[0].v); }
    var h = M.MACRO_HISTORY;
    eq(h.cpi.length, h.months.length); eq(h.repo.length, h.months.length);
    eq(h.repo[h.repo.length - 1], M.RBI_POLICY.repo, 'chart ends at the policy rate'); eq(val('RBI repo rate'), M.RBI_POLICY.repo);
    eq(h.cpi.filter(function (x) { return x != null; }).pop(), val('CPI inflation YoY'), 'chart ends at the CPI shown');
    near(M.RBI_POLICY.repo - M.RBI_POLICY.sdf, 0.25, 1e-9); near(M.RBI_POLICY.msf - M.RBI_POLICY.repo, 0.25, 1e-9);
    ok(L.isISODate(M.MACRO_CHECKED));
  });

  test('assetClass reads list categories, and names where the category says little', function () {
    function c(typ, cat, name, sym) { return L.assetClass({ typ: typ, cat: cat, name: name, sym: sym || 'X' }); }
    eq(c('stock', '', null, 'TCS.NS'), 'Equity');
    eq(c('mf', 'Flexi Cap', 'Parag Parikh Flexi Cap Fund'), 'Equity');
    eq(c('mf', 'Value', 'A Value Fund'), 'Equity');
    eq(c('mf', 'Liquid', 'A Liquid Fund'), 'Cash');
    eq(c('bond', 'T-Bill', '91-day T-Bill'), 'Cash');
    eq(c('bond', 'G-Sec', '7.18% GOI 2033'), 'Debt');
    eq(c('bond', 'State loan (SDL)', '7.39% Chhattisgarh SDL 2033'), 'Debt');
    eq(c('bond', 'Gold bond (SGB)', 'SGB 2.50% 2028'), 'Gold and silver');
    eq(c('mf', 'Banking and PSU Debt', 'x'), 'Debt');
    eq(c('mf', 'Ultra Short to Short Term', 'x'), 'Debt');
    eq(c('mf', 'Sectoral/Thematic', 'Banking and Financial Services Fund'), 'Equity');
    eq(c('mf', 'Arbitrage', 'x'), 'Hybrid');
    eq(c('mf', 'Index', 'UTI Nifty 50 Index Fund - Direct Plan - Growth'), 'Equity');
    eq(c('mf', 'Index', 'HDFC Nifty G-Sec Jun 2027 Index Fund'), 'Debt');
    eq(c('mf', 'Index', 'Edelweiss Nifty LargeMidcap250 Plus 8-13yr G-Sec 70:30 Index Fund'), 'Hybrid');
    eq(c('mf', 'FoF Domestic', 'Nippon India Gold Savings Fund'), 'Gold and silver');
    eq(c('mf', 'FoF Overseas', 'DSP World Gold Mining Overseas Equity Omni FoF'), 'Equity');
    eq(c('mf', 'FoF Domestic', 'Some Fund - Income Distribution cum Capital Withdrawal'), 'Not classified');
    eq(c('mf', '', 'Mystery Scheme'), 'Not classified');
  });
  test('assetAllocation groups by class, sums to 100% and puts unknowns last', function () {
    var a = L.assetAllocation([{ cls: 'Not classified', name: 'u', value: 500 }, { cls: 'Equity', name: 'a', value: 100 }, { cls: 'Debt', name: 'b', value: 250 },
      { cls: 'Equity', name: 'c', value: 150 }, { cls: 'Cash', name: 'z', value: 0 }, { cls: 'Cash', name: 'n', value: NaN }]);
    eq(a.map(function (g) { return g.cls; }).join(), 'Equity,Debt,Not classified');
    eq(a[0].items[0].name, 'c');
    near(a.reduce(function (s, g) { return s + g.pct; }, 0), 100, 1e-9);
    eq(L.assetAllocation([]).length, 0);
  });

  test('toCandles groups days into weeks and months, keeping the extremes', function () {
    var h = { dates: ['2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22', '2027-01-01'], opens: [10, 12, 11, null, 20], highs: [13, 14, 12, 16, 22], lows: [9, 11, 8, 14, 19], prices: [12, 11, 9, 15, 21], volumes: [1, 2, 3, null, 5] };
    var d = L.toCandles(h, 10);
    eq(d.unit, 'day'); eq(d.bars.length, 5); eq(d.bars[3].o, 15, 'a missing open uses the close');
    var w = L.toCandles(h, 4);
    eq(w.unit, 'week'); eq(w.bars.length, 3);
    eq(JSON.stringify(w.bars[0]), JSON.stringify({ date: '2026-12-17', o: 10, h: 14, l: 9, c: 11, v: 3, at: 1 }));
    eq(w.bars[1].l, 8); eq(w.bars[1].h, 16); eq(w.bars[1].at, 3);
    eq(L.toCandles(h, 2).unit, 'month');
    eq(L.toCandles({ dates: ['2026-01-01'], prices: [1] }, 5), null);
  });
  test('drawdowns finds the deepest fall and when it was made good', function () {
    var d = L.drawdowns([100, 120, 90, 110, 130, 104]);
    near(d.series[2], -25, 1e-9); eq(d.series[4], 0); near(d.series[5], -20, 1e-9);
    eq(d.worst.from, 1); eq(d.worst.to, 2); eq(d.worst.back, 4); near(d.worst.depth, -25, 1e-9);
    eq(L.drawdowns([100, 80, 60]).worst.back, null);
    eq(L.drawdowns([1, 2, 3]).worst.from, null);
  });

  test('sipEntries buys at the price paid before a demerger, not the restated one', function () {
    var h = L.adjustDemergers({ dates: ['2026-04-29', '2026-04-30'], prices: [773.6, 271.55] }, L.demergersOf(null, 'VEDL.NS'));
    eq(h.prices[0], 289.5); var r = L.sipEntries(h, { amount: 5000, start: '2026-04-29', end: '2026-04-30', whole: true }).rows; eq(r.length, 1); eq(r[0].price, 773.6); eq(r[0].qty, 6);
  });
  test('sipEntries buys once a month, moves off closed days and reports gaps', function () {
    var h = { dates: ['2020-01-31', '2020-03-02', '2020-03-31', '2020-07-31', '2020-08-31'], prices: [10, 20, 25, 40, 50] };
    var s = L.sipEntries(h, { amount: 1000, start: '2020-01-31', end: '2020-12-31' });
    eq(s.rows.map(function (r) { return r.date; }).join(), '2020-01-31,2020-03-02,2020-03-31,2020-07-31,2020-08-31', '29 Feb was shut, so 2 March');
    eq(s.rows[0].qty, 100); eq(s.missed.join(), '2020-04-30,2020-05-31,2020-06-30');
    eq(L.sipEntries(h, { amount: 1000, start: '2020-01-31', end: '2020-03-01' }).rows.length, 1, 'nothing after the end date');
    var st = L.sipEntries(h, { amount: 100000, start: '2020-07-31', end: '2020-07-31', stamp: true });
    near(st.rows[0].qty, 2499.875, 1e-9, 'Rs 5 stamp duty on Rs 1 lakh');
    var w = L.sipEntries(h, { amount: 45, start: '2020-07-31', end: '2020-08-31', whole: true });
    eq(w.rows.length, 1); eq(w.rows[0].qty, 1); eq(w.small, 1);
  });

  test('broker CSVs are read whatever the column order, and bad rows are counted', function () {
    var z = L.readBrokerRows(L.parseCSV('symbol,isin,trade_date,exchange,segment,series,trade_type,auction,quantity,price,trade_id\r\nTCS,INE467B01029,2024-02-12,NSE,EQ,EQ,buy,false,4,"3,300.50",1\r\nTCS,INE467B01029,2024-02-12,NSE,EQ,EQ,buy,false,6,3301.50,2\r\nNIFTY24FEBFUT,,2024-02-12,NFO,FO,,sell,false,50,22000,3\r\nINFY,INE009A01021,bad,NSE,EQ,EQ,buy,false,1,1500,4\r\n'));
    eq(z.trades.length, 2); eq(z.trades[0].price, 3300.5); eq(z.skipped['futures, options, currency or commodity trades'], 1);
    eq(z.skipped['rows with a missing or unreadable date, side, quantity or price'], 1);
    var g = L.readBrokerRows(L.parseCSV('Order history\nName,Someone\n\nStock name,Symbol,ISIN,Type,Quantity,Value,Exchange,Execution date and time,Order status\n"Gold, ETF",GOLDBEES,INF204KB17I5,SELL,10,1000,NSE,05-06-2026 09:15 AM,Executed\nX,XYZ,,BUY,1,10,NSE,05-06-2026,Rejected'));
    eq(g.trades.length, 1); eq(g.trades[0].price, 100); eq(g.trades[0].date, '2026-06-05'); eq(g.trades[0].side, 'sell');
    ok(L.readBrokerRows(L.parseCSV('a,b\n1,2')).error);
    eq(L.readTradeDate('31-Feb-2024'), null); eq(L.readTradeDate('7 Mar 2025'), '2025-03-07'); eq(L.readTradeDate('13/12/24'), '2024-12-13');
  });
  test('resolveTrades joins part-fills and tells shares, ETFs, bonds and funds apart', function () {
    var by = { 'GOLDBEES.NS': { cat: 'Gold ETF', name: 'Gold ETF' }, '668GS2033.NS': { cat: 'G-Sec', name: '6.68% GOI 2033' } };
    function t(sym, isin, qty, price) { return { date: '2026-01-05', side: 'buy', sym: sym, isin: isin || '', qty: qty || 1, price: price || 1, name: 'n' }; }
    var r = L.resolveTrades([t('TCS', '', 4, 100), t('TCS-EQ', '', 6, 110), t('GOLDBEES', 'INF204KB17I5'), t('668GS2033'), t('SOME FUND DIRECT', 'INF879O01027'), t('532540'), t('MYSTERY FUND NAME', 'INF000000000')], by, { INF879O01027: 122639 });
    eq(r.txns.map(function (x) { return x.typ + ':' + x.sym; }).join(), 'stock:TCS.NS,etf:GOLDBEES.NS,bond:668GS2033.NS,mf:122639,stock:532540.BO');
    eq(r.txns[0].qty, 10); near(r.txns[0].price, 106, 1e-9); eq(r.unknown.join(), 'MYSTERY FUND NAME');
  });
  test('parseCAS reads purchases, redemptions and checks the closing units', function () {
    var cas = ['Consolidated Account Statement', '01-Jan-2020 To 24-Dec-2026', 'Folio No: 12345678 / 90 PAN: ABCDE1234F KYC: OK', 'Test Investor',
      'PP001ZG-Parag Parikh Flexi Cap Fund - Direct Plan Growth (Non-Demat) - ISIN: INF879O01027(Advisor: DIRECT) Registrar : CAMS', 'Nominee 1: X', 'Opening Unit Balance: 0.000',
      '10-Jan-2024 Purchase - Systematic (1/12) 4,999.75 71.425 70.0000 71.425', '10-Jan-2024 *** Stamp Duty *** 0.25', '12-Feb-2024 Purchase - Systematic (2/12) 4,999.75 69.441 72.0000 140.866',
      '05-Mar-2025 Redemption less TDS, STT (3,000.00) (37.500) 80.0000 103.366', '05-Mar-2025 *** STT Paid *** 0.03',
      'Closing Unit Balance: 103.366 NAV on 23-Dec-2026: INR 96.3245 Total Cost Value: 7,000.00',
      'X9-Another Fund - Growth - ISIN: INF879O', '01019(Advisor: ARN-1) Registrar : CAMS', 'Opening Unit Balance: 10.000', '01-Apr-2025 Switch-In 100.00 10.000 10.0000 20.000', 'Closing Unit Balance: 21.000'].join('\n');
    var r = L.parseCAS(cas);
    eq(r.length, 2); eq(r[0].isin, 'INF879O01027'); eq(r[0].name, 'Parag Parikh Flexi Cap Fund - Direct Plan Growth'); eq(r[0].folio, '12345678/90');
    eq(r[0].trades.map(function (t) { return t.date + t.side + t.qty; }).join(), '2024-01-10buy71.425,2024-02-12buy69.441,2025-03-05sell37.5'); eq(r[0].ok, true);
    eq(r[1].isin, 'INF879O01019', 'an ISIN broken over two lines'); eq(r[1].open, 10); eq(r[1].ok, false);
  });
  test('splits are applied to earlier trades only, and re-importing adds nothing', function () {
    var l = [{ sym: 'A.NS', typ: 'stock', date: '2024-01-01', side: 'buy', qty: 10, price: 3000 }, { sym: 'A.NS', typ: 'stock', date: '2024-10-28', side: 'buy', qty: 5, price: 1400 }];
    var a = L.adjustForSplits(l, [{ date: '2024-10-28', ratio: 2 }]);
    eq(a.changed, 1); eq(a.list[0].qty, 20); eq(a.list[0].price, 1500); eq(a.list[1].qty, 5);
    eq(L.newTrades(a.list, a.list).length, 0);
    eq(L.newTrades([a.list[1]], [a.list[1], a.list[1]]).length, 1, 'two identical trades are two trades');
  });

  test('taxKind and gainTerm follow the FY 2026-27 rules', function () {
    function k(typ, cat, cls) { return L.taxKind({ typ: typ, cat: cat, cls: cls }); }
    eq(k('stock', '', 'Equity'), 'equity'); eq(k('mf', 'Arbitrage', 'Hybrid'), 'equity'); eq(k('mf', 'Conservative Hybrid', 'Hybrid'), 'debt');
    eq(k('mf', 'Multi Asset Allocation', 'Hybrid'), 'unsure'); eq(k('mf', 'Liquid', 'Cash'), 'debt'); eq(k('etf', 'Gold ETF', 'Gold and silver'), 'listed');
    eq(k('mf', 'FoF Domestic', 'Gold and silver'), 'unlisted'); eq(k('mf', 'FoF Overseas', 'Equity'), 'unlisted'); eq(k('etf', 'International ETF', 'Equity'), 'listed');
    eq(k('bond', 'G-Sec', 'Debt'), 'listed'); eq(k('bond', 'T-Bill', 'Cash'), 'tbill');
    eq(L.gainTerm('equity', '2025-01-10', '2026-01-10'), 'short', 'exactly 12 months is not more than 12');
    eq(L.gainTerm('equity', '2025-01-10', '2026-01-11'), 'long');
    eq(L.gainTerm('debt', '2023-04-01', '2030-01-01'), 'slab'); eq(L.gainTerm('debt', '2023-03-31', '2025-04-01'), 'long'); eq(L.gainTerm('debt', '2023-03-31', '2025-03-31'), 'slab');
    eq(L.gainTerm('unlisted', '2025-01-01', '2026-06-01'), 'slab'); eq(L.gainTerm('listed', '2025-01-01', '2026-06-01'), 'long');
    eq(L.gainTerm('equity', null, '2026-01-01'), null); eq(L.gainTerm('unsure', '2020-01-01', '2026-01-01'), null);
    eq(L.addMonths('2024-02-29', 12), '2025-02-28'); eq(L.addMonths('2026-08-31', -6), '2026-02-28');
  });
  // gainLots pools a share across brokers, which the law doesn't; drop the warning only when trades are matched per account
  if (isNode) test('the Tax view warns people who use more than one broker', function () {
    ok(/id="p-tax-brokers"[^]*?separately for each demat account/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'index.html'), 'utf8')));
  });
  test('gainLots matches first in first out and agrees with realised P&L', function () {
    var t = [{ id: 1, sym: 'A.NS', typ: 'stock', side: 'buy', qty: 10, price: 100, date: '2024-01-01' }, { id: 2, sym: 'A.NS', typ: 'stock', side: 'buy', qty: 10, price: 200, date: '2025-01-01' }, { id: 3, sym: 'A.NS', typ: 'stock', side: 'sell', qty: 15, price: 300, date: '2025-06-01' }];
    var g = L.gainLots(t);
    eq(g.sold.map(function (l) { return l.qty + '@' + l.buyPx; }).join(), '10@100,5@200'); eq(g.open.length, 1); eq(g.open[0].qty, 5);
    near(g.sold.reduce(function (s, l) { return s + l.gain; }, 0), L.buildHoldings(t).realised, 1e-9);
    eq(L.finYear('2026-03-31'), 2025); eq(L.finYear('2026-04-01'), 2026); eq(L.fyName(2026), 'FY 2026-27'); eq(L.fyName(1999), 'FY 1999-00');
  });
  test('taxEstimate applies the exemption and sets losses off in the allowed order', function () {
    var R = { equityShort: 20, long: 12.5, equityExempt: 125000 };
    eq(L.taxEstimate({ longEq: 125000 }, R).tax, 0); eq(L.taxEstimate({ longEq: 225000 }, R).tax, 12500); eq(L.taxEstimate({ short: 50000 }, R).tax, 10000);
    var a = L.taxEstimate({ short: 50000, longEq: -80000 }, R); eq(a.tax, 10000, 'a long-term loss cannot reduce short-term gains'); eq(a.lossLeft, -80000);
    var b = L.taxEstimate({ short: -60000, longOther: 100000 }, R); eq(b.tax, 5000); eq(b.lossLeft, 0);
    eq(L.taxEstimate({ longEq: 100000, longOther: 40000 }, R).tax, 5000, 'the exemption is only for equity');
    eq(L.taxEstimate({ slab: 30000 }, R).slab, 30000);
  });
  test('income: units held before the ex-date and half-yearly coupon dates', function () {
    var t = [{ id: 1, sym: 'A.NS', typ: 'stock', side: 'buy', qty: 10, price: 1, date: '2026-01-10' }, { id: 2, sym: 'A.NS', typ: 'stock', side: 'sell', qty: 4, price: 1, date: '2026-05-01' }];
    eq(L.qtyBefore(t, 'A.NS', '2026-01-10'), 0); eq(L.qtyBefore(t, 'A.NS', '2026-01-11'), 10); eq(L.qtyBefore(t, 'A.NS', '2026-06-01'), 6);
    eq(L.couponDates('2033-01-27', '2025-07-27', '2026-12-24').join(), '2026-01-27,2026-07-27');
    eq(L.couponRate('6.68% GOI 2033'), 6.68); eq(L.couponRate('SGB 2.50% 2028'), null);
  });

  test('bondMaths: par bonds yield their coupon, and price, yield and duration agree', function () {
    var p = L.bondMaths(100, 7, '2036-06-15', '2026-06-15');
    near(p.ytm, 0.07, 1e-9); near(p.accrued, 0, 1e-9); near(p.modified, 7.106, 0.001, 'textbook 10-year 7% par bond');
    var h = L.bondMaths(101.75, 7, '2036-06-15', '2026-09-15');
    near(h.accrued, 1.75, 1e-9); near(h.clean, 100, 1e-9); near(h.ytm, 0.07, 2e-4, 'half-way through the period');
    ok(L.bondMaths(90, 7, '2036-06-15', '2026-06-15').ytm > 0.07);
    var up = L.bondMaths(100 * (1 - p.modified * 0.0001), 7, '2036-06-15', '2026-06-15'); near(up.ytm - p.ytm, 0.0001, 1e-6, 'duration predicts a small move');
    near(L.bondMaths(98, 0, '2027-06-24', '2026-12-24').ytm, (100 / 98 - 1) / (182 / 365), 1e-9);
    eq(L.bondMaths(100, 7, '2026-01-01', '2026-06-01'), null); eq(L.days360('2026-01-31', '2026-07-31'), 180);
  });
  test('fundVsIndex compares over the same dates and only where both exist', function () {
    var d = [], a = [], b = [];
    for (var m = 0; m <= 48; m++) { d.push(L.addMonths('2022-01-15', m)); a.push(100 * Math.pow(1.12, m / 12)); b.push(50 * Math.pow(1.10, m / 12)); }
    var r = L.fundVsIndex({ dates: d, prices: a }, { dates: d.slice(6), prices: b.slice(6) });
    near(r.years[1][0], 0.12, 1e-9); near(r.years[3][1], 0.10, 1e-9); eq(r.years[5], null);
    eq(r.periods, 31); eq(r.wins, 31); eq(L.fundVsIndex(null, null), null);
  });

  test('goalFan matches goalSimulation and its SIPs reach the goal as often as promised', function () {
    var o = { monthly: 10000, years: 10, mean: 0.11, vol: 0.15, existing: 50000, stepUp: 0.05, paths: 1000, seed: 7 }, f = L.goalFan(o), s = L.goalSimulation(o);
    eq(f.bands[0.5].length, 11); eq(f.bands[0.5][0], 50000);
    near(f.bands[0.5][10] / L.percentile(s, 0.5), 1, 1e-9); near(f.bands[0.9][10] / L.percentile(s, 0.9), 1, 1e-9);
    ok(f.bands[0.1][5] < f.bands[0.5][5] && f.bands[0.5][5] < f.bands[0.9][5]);
    var sip = f.sipFor(3000000, 0.8), hit = L.goalSimulation(Object.assign({}, o, { monthly: sip * 1.0000001 })).filter(function (v) { return v >= 3000000; }).length;
    eq(hit, 800); ok(f.sipFor(3000000, 0.9) > sip); eq(f.sipFor(1, 0.9), 0);
  });
  test('rebalance: trades net to the new money, and new money goes where it is short', function () {
    var r = L.rebalance({ Equity: 80000, Debt: 20000 }, { Equity: 60, Debt: 30, 'Gold and silver': 10 }, 10000);
    function row(c) { return r.rows.filter(function (x) { return x.cls === c; })[0]; }
    near(row('Equity').change, -14000, 1e-6); near(row('Debt').change, 13000, 1e-6); near(row('Gold and silver').change, 11000, 1e-6);
    near(r.rows.reduce(function (s, x) { return s + x.change; }, 0), 10000, 1e-6);
    eq(row('Equity').add, 0); near(row('Debt').add + row('Gold and silver').add, 10000, 1e-6);
    near(r.rows.reduce(function (s, x) { return s + x.after; }, 0), 100, 1e-9);
    eq(L.rebalance({ Equity: 1 }, { Equity: 90 }, 0), null);
    eq(JSON.stringify(L.sanitizeTargets({ Equity: 60, Debt: 'x', Junk: 5, Cash: -1 })), '{"Equity":60}');
    eq(L.readBackup(L.makeBackup({ targets: { Equity: 70, Debt: 30 } }, 'x')).targets.Debt, 30);
  });

  test('atrCalc uses highs, lows and gaps with Wilder smoothing', function () {
    var h = { prices: [10, 11, 15, 14], highs: [11, 12, 16, 15], lows: [9, 10, 14, 13] };
    // true ranges: 2; 2; 16 - 11 = 5 (gap up from 11); 15 - 13 = 2
    eq(L.atrCalc(h, 2).join(), ',2,3.5,2.75');
    eq(L.atrCalc({ prices: [10, 5], highs: [10, 6], lows: [10, 4] }, 2)[1], 3, 'gap down: 10 - 4');
    var flat = { prices: [], highs: [], lows: [] }; for (var i = 0; i < 20; i++) { flat.prices.push(100); flat.highs.push(103); flat.lows.push(98); }
    eq(L.lastVal(L.atrCalc(flat)), 5, 'closes never move but the daily range is 5');
    eq(L.atrCalc(flat)[12], null); eq(L.atrCalc(flat)[13], 5);
    eq(L.lastVal(L.atrCalc({ prices: [1, 2, 3] }, 2)), null, 'no highs and lows');
    eq(L.lastVal(L.atrCalc({ prices: [1, 2], highs: [null, null], lows: [null, null] }, 2)), null);
  });

  test('rsiCalc matches the published worked example of Wilder\'s RSI', function () {
    var c = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41, 46.22, 45.64];
    var r = L.rsiCalc(c, 14); eq(r.length, c.length); eq(r[13], null);
    [70.53, 66.32, 66.55, 69.41, 66.36, 57.97].forEach(function (v, i) { near(r[14 + i], v, 0.12); }); // the example's own prices have two more decimals
  });

  test('the heatmap shows the largest NIFTY 50 companies, never the index', function () {
    var st = { date: '2026-12-24', stocks: { BIG: [110, 100, 900, 20, 1, 'Big'], MID: [95, 100, 500, 20, 1, 'Mid'], SMALL: [50, 50, 100, 20, 1, 'Small'], OUT: [10, 10, 2000, 20, 1, 'Not a member'] },
      nifty50: [['SMALL', 'Small', 'IT'], ['BIG', 'Big', 'IT'], ['MID', 'Mid', 'IT']], index: { '^NSEI': [20, 1, 100, 99] } };
    var r = L.largestNifty50(st, 2);
    eq(r.map(function (d) { return d.s + ' ' + Math.round(d.chg); }).join(), 'BIG 10,MID -5'); eq(L.largestNifty50(null, 25).length, 0);
    if (isNode) {
      var real = require('../data/stocks.json'), top = L.largestNifty50(real, 25), members = real.nifty50.map(function (n) { return n[0]; });
      eq(top.length, 25); ok(top.every(function (d) { return members.indexOf(d.s) >= 0; }));
    }
  });

  if (isNode) test('every Indian index and share on the heatmap has an NSE close to fall back to', function () {
    var st = require('../data/stocks.json'), H = require('../data.js').HEATMAP_DATA;
    H.sector.concat(H.indices).forEach(function (d) { var q = L.closeQuote(st, L.heatmapYahooSymbol(d.s)); ok(q && isFinite(q.chgPct) && q.asOf, d.s); });
    eq(L.closeQuote(st, L.heatmapYahooSymbol('SPX')), null);
  });

  // ---------- search and links ----------
  test('searchStocks finds companies by symbol, name, initials and near misses', function () {
    var dir = [{ sym: '^NSEI', name: 'NIFTY 50' }, { sym: 'SBIN.NS', name: 'State Bank of India' }, { sym: 'NIFTYBEES.NS', name: 'Nippon Nifty 50 ETF' }];
    var st = { stocks: { TCS: [1, 1, 900, 1, 1, 'Tata Consultancy Services'], TATASTEEL: [1, 1, 200, 1, 1, 'Tata Steel'], TMCV: [1, 1, 150, 1, 1, 'Tata Motors'], SBIN: [1, 1, 800, 1, 1, 'STATE BANK'], SBILIFE: [1, 1, 180, 1, 1, 'SBI Life Insurance Company'],
      RELIANCE: [1, 1, 1600, 1, 1, 'Reliance Industries'], ASHOKLEY: [1, 1, 60, 1, 1, 'Ashok Leyland'], 'M&M': [1, 1, 400, 1, 1, 'Mahindra & Mahindra'], LT: [1, 1, 500, 1, 1, 'Larsen & Toubro'], OLD: [1, 1, 5, 1, 1] } };
    var list = L.prepareStocks(dir, st);
    function find(q) { return L.searchStocks(list, q, 5).map(function (h) { return h.sym; }).join(); }
    eq(find('tcs'), 'TCS.NS'); eq(find('TCS.NS'), 'TCS.NS');
    eq(find('tata'), 'TCS.NS,TATASTEEL.NS,TMCV.NS', 'largest first'); eq(find('tata mot'), 'TMCV.NS');
    eq(find('sbi').split(',')[0], 'SBIN.NS'); eq(find('ril'), 'RELIANCE.NS', 'initials with Limited');
    eq(find('leyland'), 'ASHOKLEY.NS'); eq(find('m&m'), 'M&M.NS'); eq(find('L&T'), 'LT.NS'); eq(find('mahindra and mahindra'), 'M&M.NS');
    eq(find('relianse'), 'RELIANCE.NS'); eq(find('nifty').split(',')[0], '^NSEI');
    eq(find('AAPL'), ''); eq(find(''), ''); eq(find('&'), ''); eq(find(null), '');
    eq(list.filter(function (e) { return e.sym === 'SBIN.NS'; }).map(function (e) { return e.name; }).join(), 'State Bank of India', 'listed once, with the directory name');
    eq(L.searchStocks(L.prepareStocks(dir, null), 'state', 5)[0].sym, 'SBIN.NS', 'before stocks.json has loaded');
  });
  test('fund names split into the fund and its version', function () {
    function s(n) { var r = L.splitFundName(n); return r.base + '|' + r.version; }
    eq(s('Parag Parikh Flexi Cap Fund - Direct Plan - Growth'), 'Parag Parikh Flexi Cap Fund|Direct, growth');
    eq(s('360 ONE Balanced Hybrid Fund - Regular Plan - IDCW Option'), '360 ONE Balanced Hybrid Fund|Regular, IDCW');
    eq(s('ICICI Prudential Liquid Fund - - Regular Plan - IDCW Others'), 'ICICI Prudential Liquid Fund|Regular, IDCW others');
    eq(s('X Fund - Direct Plan - IDCW (Income Distribution cum capital withdrawal)'), 'X Fund|Direct, IDCW', 'said once');
    eq(s('X Fund - Regular Plan - Regular Growth'), 'X Fund|Regular, growth'); eq(s('UTI - Liquid Fund - Regular Plan - Weekly IDCW'), 'UTI - Liquid Fund|Regular, weekly IDCW');
    eq(s('Axis Liquid Fund - Weekly IDCW Option'), 'Axis Liquid Fund|Weekly IDCW'); eq(s('Motilal Oswal Liquid Fund'), 'Motilal Oswal Liquid Fund|'); eq(s(null), '|');
    eq(L.fundPaysOut('X Fund - Direct Plan - IDCW'), true); eq(L.fundPaysOut('X Dividend Yield Fund - Direct Plan - Growth'), false); eq(L.fundPaysOut('X - Bonus Option'), true);
  });
  test('AMFI categories fall into the groups people look for', function () {
    var want = { 'Large Cap': 'Large cap', 'Large & Mid Cap': 'Large & mid cap', 'Flexi Cap': 'Flexi cap', 'ELSS- Tax Saver': 'Tax saver (ELSS)', 'Index - Debt': 'Index funds', 'FoF Overseas': 'Invests abroad', 'FoF Domestic': 'Funds of funds', 'Liquid': 'Liquid and overnight',
      'Banking and PSU Debt': 'Debt', 'Gilt': 'Debt', 'Arbitrage': 'Hybrid (shares and debt)', 'Dynamic Asset Allocation or Balanced Advantage': 'Hybrid (shares and debt)', "Children's": 'Retirement, children and life cycle', 'Sectoral/Thematic': 'Sector and theme', 'Dividend Yield': 'Focused, value and dividend yield' };
    Object.keys(want).forEach(function (c) { eq(L.fundType(c), want[c], c); eq(L.FUND_TYPES.indexOf(want[c]) >= 0, true, want[c]); });
    ['ETFs', 'Gold ETF', 'ETF', 'ETFs investing overseas'].forEach(function (c) { eq(L.fundType(c), null, c); });
  });
  test('one search finds shares, ETFs, funds and bonds, each fund once', function () {
    var funds = L.prepareFunds([[1001, 'Tata Gilt Fund - Direct Plan - Growth', 'Gilt'], [1002, 'Tata Flexi Cap Fund - Regular Plan - Growth', 'Flexi Cap'], [1003, 'Tata Flexi Cap Fund - Direct Plan - Growth', 'Flexi Cap'],
      [1004, 'Tata Flexi Cap Fund - Direct Plan - IDCW', 'Flexi Cap'], [1005, 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth', 'Flexi Cap'], [1006, 'Tata Gold Exchange Traded Fund', 'ETFs']]);
    var src = { stocks: L.prepareStocks([{ sym: '^NSEI', name: 'NIFTY 50 Index' }], { stocks: { TCS: [1, 1, 900, 1, 1, 'Tata Consultancy Services'], INFY: [1, 1, 800, 1, 1, 'Infosys'] } }),
      etf: L.prepareListed([['TATAGOLD', 'Tata Gold ETF', 'Gold ETF', 5, 90, '2026-12-30', 89]]), govt: L.prepareListed([['71GS2034', '7.10% GOI 2034', 'G-Sec', 1, 99, '2026-12-30', '2034-04-08']]), funds: funds };
    function f(q) { return L.searchEverything(src, q, 10).map(function (h) { return h.kind + ':' + h.sym; }).join(); }
    eq(f('tcs'), 'stock:TCS.NS', 'before the fund list is grouped');
    src.groups = L.groupFunds(funds);
    eq(src.groups.list.length, 4); eq(src.groups.byCode['1004'].code, '1003', 'direct growth opens first'); eq(src.groups.byCode['1004'].versions.map(function (v) { return v.label; }).join('; '), 'Direct, growth; Regular, growth; Direct, IDCW');
    eq(f('tata'), 'stock:TCS.NS,etf:TATAGOLD,mf:1003,mf:1001', 'flexi cap before gilt, no ETF twice');
    eq(f('tata flexi regular'), 'mf:1002', 'the version that was typed'); eq(f('parekh flexi'), 'mf:1005', 'a typo, as nothing else fits'); eq(f('infy'), 'stock:INFY.NS');
    eq(f('7.10 2034'), 'bond:71GS2034'); eq(f('1002'), 'mf:1002'); eq(f('nifty'), 'index:^NSEI'); eq(f('qwerty'), ''); eq(f(''), ''); eq(L.searchEverything({}, 'tata', 5).length, 0);
  });
  test('fund returns, worst fall and growth of 10,000', function () {
    var d = [], p = [], t = Date.UTC(2020, 0, 1);
    for (var i = 0; i <= 2192; i++) { d.push(new Date(t + i * 86400000).toISOString().slice(0, 10)); p.push(10 * Math.pow(1.1, i / 365.25)); }
    var g = L.fundFigures({ dates: d, prices: p });
    eq(g.years[1].toFixed(3), '0.100'); eq(g.years[5].toFixed(3), '0.100'); eq(g.since.toFixed(3), '0.100'); eq(g.fall, null); eq(g.cut, null); eq(g.date, '2026-01-01');
    var q = p.slice(); for (i = 100; i < 200; i++) q[i] = p[i] * 0.8;
    g = L.fundFigures({ dates: d, prices: q }); eq(g.fall.to, d[100]); eq(g.fall.back, d[200]); eq(Math.round(g.fall.pct * 100), -20);
    q = p.map(function (x, k) { return k < 500 ? x : x * 100; }); // a new face value
    g = L.fundFigures({ dates: d, prices: q }); eq(g.cut, d[500]); eq(g.start, d[500]); eq(g.years[5], null); eq(g.years[3].toFixed(3), '0.100');
    eq(L.fundFigures({ dates: ['2026-01-01'], prices: [10] }).years[1], null); eq(L.fundFigures(null), null); eq(L.fundFigures({ dates: [], prices: [] }), null);
    var flat = { dates: d, prices: d.map(function () { return 50; }) }, w = L.growthLines({ dates: d, prices: p }, flat, 12, 10000);
    eq(w.dates[0], '2025-01-01'); eq(Math.round(w.fund[0]), 10000); eq(Math.round(w.fund[w.fund.length - 1] / 10), 1100); eq(w.index[w.index.length - 1], 10000); eq(w.index.length, w.fund.length); eq(w.short, false);
    w = L.growthLines({ dates: d, prices: p }, { dates: d.slice(900), prices: p.slice(900) }, 0, 10000); eq(w.index, null, 'the index fund is younger'); eq(L.growthLines({ dates: d.slice(2000), prices: p.slice(2000) }, null, 60, 10000).short, true);
  });
  test('links to a fund', function () {
    eq(L.linkFor('a', '122639'), '#fund/122639'); eq(L.linkFor('t', '122639'), '#fund/122639'); eq(L.linkFor('port', '122639'), '#portfolio');
    var r = L.readLink('#fund/122639'); eq(r.tab + ' ' + r.sym, 'a 122639'); eq(L.readLink('#fund/abc'), null); eq(L.readLink('#500325').sym, '500325.NS');
  });
  if (isNode) test('every fund in data/funds.json has a group, and its versions add up', function () {
    var list = L.prepareFunds(JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'data', 'funds.json'), 'utf8')).funds), g = L.groupFunds(list);
    eq(g.list.reduce(function (t, x) { return t + x.versions.length; }, 0), list.length); eq(g.list.length < list.length / 3, true);
    eq(g.list.every(function (x) { return x.name && (x.type === null ? /etf/i.test(x.cat) : L.FUND_TYPES.indexOf(x.type) >= 0); }), true);
  });
  test('links to a tab or stock read back as written', function () {
    eq(L.linkFor('a', 'TCS.NS'), '#TCS'); eq(L.linkFor('t', 'TCS.NS'), '#TCS/technical'); eq(L.linkFor('port', 'TCS.NS'), '#portfolio');
    [['a', 'TCS.NS'], ['t', 'M&M.NS'], ['bt', '500325.BO'], ['fc', '^NSEI'], ['a', 'BAJAJ-AUTO.NS'], ['a', 'INR=X']].forEach(function (x) {
      var r = L.readLink(L.linkFor(x[0], x[1])); eq(r.tab + ' ' + r.sym, x.join(' '));
    });
    ['opt', 'hm', 'sc', 'earn', 'news', 'mac', 'wl', 'al', 'port', 'plan', 'size'].forEach(function (t) { var r = L.readLink(L.linkFor(t, 'TCS.NS')); eq(r.tab, t); eq(r.sym, null); });
    eq(L.readLink('#tcs').sym, 'TCS.NS');
    ['', '#', '#a b', '#TCS/nothing', '#TCS/portfolio', '#TCS/technical/x', '#technical', '#%', '#<img src=x>', null].forEach(function (h) {
      var r = L.readLink(h); if (h === '#technical') { eq(r.sym, 'TECHNICAL.NS'); return; } eq(r, null, String(h));
    });
  });
  if (isNode) test('data/stocks.json has a name for every company', function () {
    var st = require('../data/stocks.json'), k = Object.keys(st.stocks);
    ok(k.length > 1500); eq(k.filter(function (s) { return typeof st.stocks[s][5] !== 'string' || !st.stocks[s][5]; }).length, 0);
  });
  if (isNode) test('data/stocks.json: every close is inside its 52-week range', function () {
    var st = require('../data/stocks.json');
    Object.keys(st.stocks).forEach(function (s) { var r = st.stocks[s]; if (r.length > 7) ok(r[7] >= r[0] && r[0] >= r[8] && r[8] > 0, s); });
    Object.keys(st.index).forEach(function (s) { var r = st.index[s]; if (r.length > 4) ok(r[4] >= r[2] && r[2] >= r[5] && r[5] > 0, s); });
  });

  // ---------- splits and bonus issues ----------
  // The Shivalik Bimetal case: a 2:1 bonus on 24 Dec 2026, with Yahoo's bars restated only from the 15th.
  var SP = { date: '2026-12-24', index: {}, stocks: { SBCL: [385.4, 388.47, 6660, 172, 0.5, 'Shivalik', null, 428.13, 122.87], TCS: [100, 101, 1, 1, 1, 'TCS', 'IT', 120, 90] },
    splits: { SBCL: [['2022-10-12', 1.5], ['2026-12-24', 3]] } };
  function at(iso) { return Date.parse(iso + 'T10:00:00Z') / 1000; }
  test('splitsOf finds NSE symbols only', function () {
    eq(L.splitsOf(SP, 'SBCL.NS').length, 2); eq(L.splitsOf(SP, 'SBCL.NS')[1].ratio, 3);
    ['TCS.NS', 'SBCL.BO', 'SBCL', '^NSEI', 'constructor.NS', undefined].forEach(function (s) { eq(L.splitsOf(SP, s).length, 0, String(s)); });
    eq(L.splitsOf(null, 'SBCL.NS').length, 0); eq(L.splitsOf({ stocks: {} }, 'SBCL.NS').length, 0, 'a file from before splits were added');
  });
  test('repairSplits restates the bars before a false fall', function () {
    var h = { dates: ['2026-12-11', '2026-12-14', '2026-12-15', '2026-12-23', '2026-12-24'], prices: [1263.2, 1219, 390.2, 388.47, 385.4], opens: [1260, null, 392, 389, 388], volumes: [100, 200, 700, 800, 900], adjPrices: [1263.2, 1219, 390.2, 388.47, 385.4], adjusted: true, src: 'live' };
    var r = L.repairSplits(h, L.splitsOf(SP, 'SBCL.NS'));
    eq(r.prices.join(), '421.07,406.33,390.2,388.47,385.4'); eq(r.opens[0], 420); eq(r.opens[1], null); eq(r.volumes.join(), '300,600,700,800,900'); near(r.adjPrices[1], 406.3333, 1e-3);
    eq(r.dates, h.dates); eq(r.adjusted, true); eq(h.prices[0], 1263.2, 'the original is left alone');
    eq(L.repairSplits(r, L.splitsOf(SP, 'SBCL.NS')), r, 'nothing left to repair'); eq(L.repairSplits(h, []), h);
  });
  test('repairSplits leaves real falls and correct prices alone', function () {
    function run(prices, ratio, dates) { var h = { dates: dates || ['2026-06-01', '2026-06-02', '2026-06-03'], prices: prices }; return L.repairSplits(h, [{ date: '2026-06-03', ratio: ratio }]) === h; }
    ok(run([100, 101, 99], 2), 'already restated'); ok(run([100, 80, 79], 1.25), 'a 20% fall can be real'); ok(run([100, 80, 64], 2), 'two falls of 20%');
    ok(run([300, 299, 298, 100], 3, ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04']), 'after the split');
    ok(!run([300, 301, 100], 3), 'on the day itself');
    ok(run([200, 100, 101], 2, ['2025-01-01', '2025-01-02', '2026-06-03']), 'a small split, more than a year before');
  });
  test('repairSplits follows blocks of old prices', function () {
    var h = { dates: ['2022-12-30', '2023-01-02', '2023-12-29', '2024-01-01', '2025-12-31', '2026-01-01', '2026-03-06'], prices: [347, 35.4, 69.5, 701, 1096, 110.4, 120] };
    eq(L.repairSplits(h, [{ date: '2026-03-06', ratio: 10 }]).prices.join(), '34.7,35.4,69.5,70.1,109.6,110.4,120');
    eq(L.repairSplits({ dates: ['2025-01-31', '2025-02-01', '2025-02-03'], prices: [18.83, 97.8, 18.83] }, [{ date: '2025-10-03', ratio: 5 }]).prices.join(), '18.83,19.56,18.83', 'one day');
  });
  test('adjustDemergers restates Tata Motors before its demerger', function () {
    var h = { dates: ['2025-10-10', '2025-10-13', '2025-10-14', '2025-10-15'], prices: [678.95, 660.75, 395.45, 390.85], opens: [684.8, null, 400, 403], highs: [690, 680, 421.55, 403], lows: [670, 658, 376.3, 388], adjPrices: [673.364, 655.314, 392.197, 387.634], volumes: [1, 2, 3, 4], adjusted: true, src: 'live' };
    var r = L.adjustDemergers(h, L.demergersOf(null, 'TMPV.NS'));
    near(L.demergersOf(null, 'TMPV.NS')[0].factor, 400 / 660.75, 1e-12);
    eq(r.prices.join(), '411.02,400,395.45,390.85'); near(r.opens[0], 414.558, 1e-2); eq(r.opens[1], null); eq(r.opens[2], 400); near(r.highs[1], 411.654, 1e-2); near(r.lows[1], 398.335, 1e-2);
    near(r.adjPrices[2] / r.adjPrices[1], 392.197 / 655.314 / (400 / 660.75), 1e-9); eq(r.volumes, h.volumes); eq(r.dates, h.dates); eq(r.adjusted, true);
    eq(r.tradedPrices, h.prices, 'what the shares traded at'); eq(h.prices[0], 678.95, 'the original is left alone');
    eq(L.adjustDemergers(r, L.demergersOf(null, 'TMPV.NS')), r, 'only once');
    eq(L.cutHistory(r, '1mo').tradedPrices.length, 4);
  });
  test('adjustDemergers leaves other stocks and ranges alone', function () {
    eq(L.demergersOf(null, 'TMPV.BO').length, 1); ['ITC.NS', 'TMCV.NS', 'TMPV', '^NSEI', 'constructor.NS', undefined].forEach(function (s) { eq(L.demergersOf(null, s).length, 0, String(s)); });
    function same(h) { eq(L.adjustDemergers(h, L.demergersOf(null, 'TMPV.NS')), h); }
    same({ dates: ['2025-10-14', '2025-10-15'], prices: [395.45, 390.85], opens: [400, 403] });
    same({ dates: ['2025-10-15', '2025-10-16'], prices: [390.85, 396.8], opens: [403, 395.45] });
    same({ dates: ['2025-10-13', '2025-10-14'], prices: [400, 395.45] }); same({ dates: ['2025-10-13', '2025-10-14'], prices: [454.95, 395.45] });
  });
  test('adjustDemergers handles two demergers of one stock, and prices without opens', function () {
    var h = { dates: ['2024-07-10', '2024-07-11', '2025-05-13', '2025-05-14'], prices: [3156.1, 2001.3, 1564.3, 551.2] };
    var l = L.demergersOf(null, 'RAYMOND.NS'); eq(l.length, 2);
    var r = L.adjustDemergers(h, l); eq(r.prices.join(), '639.68,671.66,525,551.2'); eq(r.tradedPrices, h.prices); eq(L.adjustDemergers(r, l), r, 'only once');
    eq(L.cutHistory({ dates: ['2024-07-10'], prices: [1] }, '1y').prices.length, 1);
  });
  test('the smallest demerger is told apart from one already restated', function () {
    var l = L.demergersOf(null, 'JHS.NS'), h = { dates: ['2023-09-08', '2023-09-11'], prices: [26.15, 24.7] }, r = L.adjustDemergers(h, l);
    eq(r.prices.join(), '24.75,24.7'); eq(L.adjustDemergers(r, l), r);
  });
  test('every demerger listed is a fall, on a weekday, in date order', function () {
    var n = 0;
    'AARTIIND ABFRL ALLCARGO ARSHIYA BHAGYANGR CHEMBOND CPCAP DBREALTY DCMSRIND DHAMPURSUG GHCL HEGAM HERCULES INDIAGLYCO JHS KHADIM KMSUGAR MHLXMIRU MIRZAINT NIITLTD QUESS RAYMOND ROSSELLIND SANOFI SCI SEMAC SHANKARA SKFINDIA STAR STLTECH TMPV TRIVENI VEDL VERANDA'.split(' ').forEach(function (s) {
      var l = L.demergersOf(null, s + '.NS'); ok(l.length > 0, s); n += l.length;
      l.forEach(function (d, i) { ok(L.isISODate(d.date) && d.factor > 0.05 && d.factor < 0.95, s); var w = new Date(d.date + 'T00:00:00Z').getUTCDay(); ok(w > 0 && w < 6, s); ok(!i || l[i - 1].date < d.date, s); });
    });
    eq(n, 36);
  });
  test('the watchlist and the 52-week range allow for a demerger', function () {
    var days = ['2026-04-28', '2026-04-29', '2026-04-30', '2026-12-24'], c = [760, 773.6, 271.55, 222.4];
    var x = L.sparkEntry(SP, 'VEDL.NS', { close: c, timestamp: days.map(at), previousClose: 222 }); eq(x.closes.join(), '284.41,289.5,271.55,222.4');
    var h = L.adjustDemergers({ dates: days, prices: c, highs: [795, 780, null, 225], lows: [750, 760, 270, 221] }, L.demergersOf(null, 'VEDL.NS')), f = 289.5 / 773.6;
    var r = L.demergerRange(null, h, 'VEDL.NS', 222.4); near(r.hi, 795 * f, 1e-9); eq(r.lo, 221); eq(L.demergerRange(null, h, 'VEDL.NS', 210).lo, 210, 'a new low now');
    eq(L.demergerRange(null, h, 'TCS.NS', 222.4), null); eq(L.demergerRange(null, h, 'TMPV.NS', 222.4), null, 'more than a year ago'); eq(L.demergerRange(null, null, 'VEDL.NS', 1), null);
    var row = [222.4, 225, 1, 1, 1, 'Vedanta', null, 795, 221.12], st = { date: '2026-12-24', index: {}, stocks: { VEDL: row, TCS: row } };
    eq(L.closeQuote(st, 'VEDL.NS').hi52, undefined, 'no range rather than the old prices'); eq(L.closeQuote(st, 'TCS.NS').hi52, 795); eq(L.closeQuote(st, 'VEDL.NS').price, 222.4);
  });
  test('demergers found by the nightly refresh are used without being typed in', function () {
    var st = { date: '2026-12-29', index: {}, stocks: { GUJENERGY: [300, 299, 1, 1, 1, 'G', null, 420, 250] }, demergers: { GUJENERGY: [['2026-07-02', 290, 340]], GENUSPOWER: [['2026-02-06', 249.9, 253.85]], VEDL: [['2026-04-30', 289.5, 773.6]] } };
    var l = L.demergersOf(st, 'GUJENERGY.NS'); eq(l.length, 1); eq(l[0].date, '2026-07-02'); near(l[0].factor, 290 / 340, 1e-12); eq(L.demergersOf(null, 'GUJENERGY.NS').length, 0);
    eq(L.demergersOf(st, 'GENUSPOWER.NS').length, 0, 'too small to tell from an ordinary day'); eq(L.demergersOf(st, 'VEDL.NS').length, 1, 'not counted twice'); eq(L.demergersOf(st, 'constructor.NS').length, 0);
    var h = { dates: ['2026-07-01', '2026-07-02'], prices: [340, 300.05], opens: [335, 290] }, r = L.adjustDemergers(h, l);
    eq(r.prices.join(), '290,300.05'); eq(L.adjustDemergers(r, l), r, 'only once');
    // the close alone would look like the demerger here, but the opening price says Yahoo had restated it
    var done = { dates: ['2026-07-01', '2026-07-02'], prices: [290, 262], opens: [288, 290] }; eq(L.adjustDemergers(done, l), done);
    eq(L.closeQuote(st, 'GUJENERGY.NS').hi52, undefined);
  });
  test('dropHolidays removes bars on days NSE was shut', function () {
    var h = { dates: ['2026-01-14', '2026-01-15', '2026-01-16', '2026-01-26'], prices: [421, 421, 418.2, 418.2], volumes: [10, 0, 20, null], opens: [426, 421, 424, 418.2], src: 'live' };
    var r = L.dropHolidays(h, 'KOTAKBANK.NS', null);
    eq(r.dates.join(), '2026-01-14,2026-01-16,2026-01-26'); eq(r.prices.join(), '421,418.2,418.2'); eq(r.opens.join(), '426,424,418.2'); eq(r.src, 'live'); eq(h.dates.length, 4, 'the original is left alone');
    eq(L.dropHolidays(h, 'KOTAKBANK.BO', { '2026-01-26': 'Republic Day' }).dates.join(), '2026-01-14,2026-01-16');
    eq(L.dropHolidays(h, '^NSEI', null), h, 'an index'); eq(L.dropHolidays(h, 'AAPL', null), h, 'not an Indian stock');
  });
  test('dropHolidays keeps real sessions', function () {
    function same(vol, price, day) { var h = { dates: ['2026-11-06', day || '2026-11-08'], prices: [100, price], volumes: [5, vol] }; eq(L.dropHolidays(h, 'TCS.NS', { '2026-11-08': 'Diwali Laxmi Pujan' }), h); }
    same(7, 100); same(0, 101); same(0, 100, '2026-11-09');
  });
  test('the change on the day of a bonus is measured from the restated close', function () {
    var meta = { regularMarketTime: at('2026-12-24'), regularMarketChangePercent: -66.93, regularMarketChange: -780 };
    var d = L.dayChange(SP, 'SBCL.NS', 385.4, meta); near(d.chgPct, -0.79, 0.02); near(d.chg, -3.07, 0.06);
    near(L.dayChange(SP, 'SBCL.NS', 385.4, { regularMarketTime: at('2026-12-24'), regularMarketChangePercent: -0.79 }).chgPct, -0.79, 1e-9, 'Yahoo already right');
    near(L.dayChange(SP, 'SBCL.NS', 350, { regularMarketTime: at('2026-12-28'), regularMarketChangePercent: -9.2 }).chgPct, -9.2, 1e-9, 'another day');
    near(L.dayChange(SP, 'TCS.NS', 33, meta).chgPct, -66.93, 1e-9, 'no split, so it is what Yahoo says');
    // during the day itself, NSE's file still has the close of the day before, on the old scale
    var before = { date: '2026-12-23', stocks: { SBCL: [1165.4, 1129] }, splits: SP.splits };
    near(L.truePrev(before, 'SBCL.NS', '2026-12-24', 1165.4), 388.467, 1e-3); eq(L.truePrev(before, 'SBCL.NS', '2026-12-24', 388.47), 388.47);
    eq(L.truePrev({ date: '2026-12-23', stocks: {}, splits: SP.splits }, 'SBCL.NS', '2026-12-24', 1165.4), 1165.4, 'nothing to check it against');
    eq(L.truePrev(null, 'SBCL.NS', '2026-12-24', 5), 5);
  });
  test('the 52-week range comes from NSE when there was a split in the year', function () {
    var r = L.trueRange(SP, 'SBCL.NS', 385.4, '2026-12-24', 1284.4, 351.9); eq(r.hi, 428.13); eq(r.lo, 122.87);
    eq(L.trueRange(SP, 'SBCL.NS', 440, '2026-12-28', 1284.4, 351.9).hi, 440, 'a new high today');
    eq(L.trueRange(SP, 'TCS.NS', 100, '2026-12-24', 130, 80).hi, 130); eq(L.trueRange(null, 'SBCL.NS', 100, '2026-12-24', 130, 80).lo, 80);
    var before = { date: '2026-12-23', stocks: { SBCL: [1165.4, 1129, 1, 1, 1, 'S', null, 1284.39, 368.61] }, splits: SP.splits };
    near(L.trueRange(before, 'SBCL.NS', 385.4, '2026-12-24', 1284.4, 351.9).hi, 428.13, 0.01); near(L.trueRange(before, 'SBCL.NS', 1165.4, '2026-12-23', 1284.4, 360).hi, 1284.4, 0.02, 'the day before');
  });
  test('sparkEntry corrects the closes and the day of a batch answer', function () {
    var e = { timestamp: ['2026-12-14', '2026-12-15', '2026-12-22', '2026-12-23', '2026-12-24'].map(at), close: [1219, 390.2, null, 388.467, 385.4], fulldayChangePercent: -66.93 };
    var x = L.sparkEntry(SP, 'SBCL.NS', e); eq(x.closes.join(), '406.33,390.2,388.467,385.4'); near(x.day, -0.79, 0.02);
    var t = L.sparkEntry(SP, 'TCS.NS', e); eq(t.closes[0], 1219); eq(t.day, -66.93);
    eq(L.sparkEntry(SP, 'SBCL.NS', undefined).day, null); eq(L.sparkEntry(SP, 'SBCL.NS', { close: [1, 2] }).closes.join(), '1,2', 'no times');
  });
  test('sparkEntry fills an empty newest close from the day\'s price', function () {
    var T = ['2026-12-30', '2026-12-31', '2027-01-01'].map(at);
    function last(o) { o.timestamp = T; var x = L.sparkEntry(SP, 'TCS.NS', o); return x.closes.join() + ' ' + x.day; }
    eq(last({ close: [2432.4, 2518.9, null], fulldayPrice: 2506, fulldayChangePercent: -0.512 }), '2432.4,2518.9,2506 -0.512', 'Yahoo on 1 Jan 2027');
    eq(last({ close: [2432.4, 2518.9, null], fulldayPrice: 2518.9, fulldayChangePercent: 3.556 }), '2432.4,2518.9 3.556', 'not traded yet: still the day before');
    eq(last({ close: [2432.4, 2518.9, null], fulldayPrice: 2518.9, fulldayChangePercent: 0 }), '2432.4,2518.9,2518.9 0', 'an unchanged day');
    eq(last({ close: [2432.4, 2518.9, null], fulldayChangePercent: -0.512 }), '2432.4,2518.9 -0.512', 'no price to use');
    eq(last({ close: [2432.4, 2518.9, 2506], fulldayPrice: 2507, fulldayChangePercent: -0.5 }), '2432.4,2518.9,2506 -0.5', 'a close is never replaced');
    var s = L.sparkEntry(SP, 'SBCL.NS', { timestamp: ['2026-12-22', '2026-12-23', '2026-12-24'].map(at), close: [1170.6, 1165.4, null], fulldayPrice: 385.4, fulldayChangePercent: -66.93 });
    eq(s.closes[2], 385.4); near(s.closes[1], 388.467, 0.01, 'a split on the empty day'); near(s.day, -0.79, 0.02);
  });
  test('the SENSEX uses its published close once it is out', function () {
    var S = { date: '2026-12-31', index: { '^BSESN': [null, null, 82154.55, 82249.19, 85883.5, 71292.88, '2027-01-01'], '^NSEI': [20, 1, 25309.9, 25078.65, 26341.2, 22179.9] }, stocks: SP.stocks };
    var o = L.officialClose(S, '^BSESN', '2027-01-01'); eq(o.price, 82154.55); near(o.chg, -94.64, 1e-6); near(o.chgPct, -0.1151, 1e-4);
    eq(L.officialClose(S, '^BSESN', '2027-01-04'), null, 'the next day trades live'); eq(L.officialClose(S, '^NSEI', '2027-01-01'), null, 'not published yet');
    eq(L.officialClose(S, 'TCS.NS', '2026-12-31'), null, 'indices only'); eq(L.officialClose(null, '^BSESN', '2027-01-01'), null);
    eq(L.officialClose({ date: '2027-01-01', index: { '^X': [null, null, 100, null] }, stocks: {} }, '^X', '2027-01-01'), null, 'no day before');
    var e = { timestamp: ['2026-12-31', '2027-01-01'].map(at), close: [82249.19, 82228.83], fulldayPrice: 82228.83, fulldayChangePercent: -0.025 }, x = L.sparkEntry(S, '^BSESN', e);
    eq(x.closes.join(), '82249.19,82154.55'); near(x.day, -0.1151, 1e-4);
    e.timestamp = ['2027-01-01', '2027-01-04'].map(at); eq(L.sparkEntry(S, '^BSESN', e).day, -0.025, 'live again on Monday');
  });
  test('mergeSplits puts NSE first and leaves out what has not happened yet', function () {
    var m = L.mergeSplits([{ date: '2017-09-07', ratio: 2 }, { date: '2026-12-22', ratio: 5 }], [{ date: '2026-12-23', ratio: 20 }, { date: '2027-01-05', ratio: 2 }], '2026-12-26');
    eq(m.map(function (s) { return s.date + 'x' + s.ratio; }).join(), '2017-09-07x2,2026-12-23x20');
  });
  if (isNode) test('data/stocks.json: splits are dated and are more than nothing', function () {
    var st = require('../data/stocks.json'), k = Object.keys(st.splits); ok(k.length > 200, k.length + ' companies');
    k.forEach(function (s) { ok(st.stocks[s], s); st.splits[s].forEach(function (r, i) { ok(L.isISODate(r[0]) && r[1] > 0 && r[1] !== 1, s); if (i) ok(r[0] > st.splits[s][i - 1][0], s + ' in order'); }); });
  });

  // ---------- charts kept for use without internet ----------
  function dayRows(from, n) { // one row a day, prices 1, 2, 3...
    var h = { dates: [], prices: [], opens: [], adjPrices: [], adjusted: true, src: 'live' }, t = Date.parse(from + 'T00:00:00Z');
    for (var i = 0; i < n; i++) { h.dates.push(new Date(t + i * 864e5).toISOString().slice(0, 10)); h.prices.push(i + 1); h.opens.push(i ? i : null); h.adjPrices.push(i + 0.5); }
    return h;
  }
  test('cutHistory keeps the last months, with every list cut at the same row', function () {
    var h = dayRows('2026-01-01', 365), c = L.cutHistory(h, '1mo');
    eq(c.dates[0], '2026-11-30'); eq(c.dates[c.dates.length - 1], '2026-12-31'); eq(c.prices.length, c.dates.length); eq(c.opens.length, c.dates.length);
    eq(c.prices[0], 334); eq(c.opens[0], 333); eq(c.adjPrices[0], 333.5); eq(c.adjusted, true);
    eq(h.dates.length, 365, 'the saved one is left alone'); eq(L.cutHistory(h, '5y').dates.length, 365); eq(L.cutHistory(h).dates.length, 365);
  });
  test('pickSaved finds the newest saved chart that covers the period', function () {
    var year = dayRows('2026-01-01', 365), five = dayRows('2022-01-01', 1700), day = { date: '2026-12-31', prices: [1] };
    var rec = { t: 9, day: { t: 7, d: day }, daily: { '1y': { t: 5, h: year }, '5y': { t: 3, h: five } } };
    var d = L.pickSaved(rec, '1d'); eq(d.day, day); eq(d.savedAt, 7);
    var m = L.pickSaved(rec, '3mo'); eq(m.src, 'saved'); eq(m.savedAt, 5); eq(m.dates[0], '2026-09-30'); eq(year.src, 'live');
    eq(L.pickSaved(rec, '1y').dates.length, 365); eq(L.pickSaved(rec, '5y').savedAt, 3); eq(L.pickSaved(rec, '5y').dates.length, 1700);
    rec.daily['5y'].t = 8; eq(L.pickSaved(rec, '6mo').savedAt, 8, 'the longer one was saved later');
    eq(L.pickSaved({ daily: { '1y': { t: 5, h: year } } }, '5y'), null, 'a year is not five'); eq(L.pickSaved({ daily: {} }, '1d'), null); eq(L.pickSaved(null, '1y'), null);
  });
  if (isNode) test('an update keeps the saved charts: app.js and sw.js use one name', function () {
    var fs = require('fs'), path = require('path'), dir = path.join(__dirname, '..');
    var a = /CHART_CACHE = '([^']+)'/.exec(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'))[1], sw = fs.readFileSync(path.join(dir, 'sw.js'), 'utf8');
    eq(/CHARTS = '([^']+)'/.exec(sw)[1], a); ok(/\[PAGE, DATA, LIBS, CHARTS\]\.indexOf/.test(sw));
  });

  // ---------- phone app ----------
  test('installWay picks the right steps for each browser', function () {
    var ios = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ', droid = 'Mozilla/5.0 (Linux; Android 15; Pixel 8', mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15';
    eq(L.installWay(ios + 'Version/18.6 Mobile/15E148 Safari/604.1', 5), 'ios');
    eq(L.installWay(ios + 'CriOS/143.0 Mobile/15E148 Safari/604.1', 5), 'ios');
    eq(L.installWay(ios + 'Mobile/15E148 [LinkedInApp]/9.31', 5), 'app-ios');
    eq(L.installWay(ios + 'Mobile/15E148', 5), 'app-ios', 'any app without Safari in its name');
    eq(L.installWay(mac, 5), 'ios', 'iPad'); eq(L.installWay(mac, 0), '', 'Mac');
    eq(L.installWay(droid + ') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36', 5), 'android');
    eq(L.installWay(droid + '; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36', 5), 'app-android');
    eq(L.installWay('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36', 10), '');
    eq(L.installWay(undefined, 0), '');
  });
  // ---------- figures from company results, tips and selling ----------
  test('results give ROE, debt to equity and three-year growth, and nothing where they can not', function () {
    var R = { results: { A: ['2026-03-31', 'C', 'company', 200, 30, 150, 75, 20, 100, 15, 1], B: ['2026-03-31', 'S', 'bank', 90, -5, -20, null, null, 80, -2, 2] } };
    var a = L.resultsOf(R, 'A.NS'), b = L.resultsOf(R, 'B.NS');
    near(a.roe, 0.2); near(a.debtEq, 0.5); near(a.profitGrowth, Math.pow(2, 1 / 3) - 1); eq(a.group, true);
    eq(b.roe, null); eq(b.debtEq, null); eq(b.profitGrowth, null); eq(L.resultsOf(R, 'A.BO'), null); eq(L.resultsOf(R, 'toString.NS'), null); eq(L.resultsOf(null, 'A.NS'), null);
  });
  test('shareIssue: warns after a merger, not after a split or a small issue', function () {
    var row = function (now, then) { return L.resultsOf({ results: { A: ['2026-03-31', 'C', 'bank', 1, 760, 1, null, null, 1, 460, 1, now, then] } }, 'A.NS'); };
    var m = L.shareIssue(row(1539, 558), [{ date: '2025-08-26', ratio: 2 }]);
    near(m.more, 1539 / 1116 - 1); near(Math.pow(1 + m.growth, 3), (760 / 1539) / (460 / 1116), 1e-9); ok(m.growth < row(1, 1).profitGrowth);
    eq(L.shareIssue(row(1116, 558), [{ date: '2025-08-26', ratio: 2 }]), null, 'only a bonus');
    eq(L.shareIssue(row(923, 892), []), null, 'a small issue'); eq(L.shareIssue(row(88, 88), []), null);
    ok(L.shareIssue(row(1116, 558), [{ date: '2026-08-26', ratio: 2 }]), 'a split after the year end is not in these figures');
    eq(L.shareIssue(row(29.642, 0.2964), []), null, 'a count in the wrong unit');
    ok(L.shareIssue(row(130, 100), [], { shares: 131, date: '2026-12-30' })); eq(L.shareIssue(row(130, 100), [], { shares: 13, date: '2026-12-30' }), null, 'NSE disagrees');
    ok(L.shareIssue(row(130, 100), [{ date: '2026-08-05', ratio: 10 }], { shares: 1300, date: '2026-12-30' }), 'split since the year end');
    eq(L.shareIssue(L.resultsOf({ results: { A: ['2026-03-31', 'C', 'company', 1, 760, 1, null, null, 1, -5, 1, 130, 100] } }, 'A.NS'), []), null, 'a loss before: no growth to correct');
    eq(L.shareIssue(row(null, 558), []), null); eq(L.shareIssue(row(undefined, undefined), []), null); eq(L.shareIssue(null, []), null);
  });
  test('breakEvenCost: ahead just below it, behind just above it', function () {
    var c = []; for (var i = 0; i < 700; i++) c.push(100 + 25 * Math.sin(i / 14) + i * 0.005);
    var e = L.breakEvenCost(c, 'sma_cross', 1e6, {});
    function gap(b) { return L.runBacktest(c, 'sma_cross', 1e6, { costBps: b }).ret - L.runBacktest(c, 'buy_hold', 1e6, { costBps: b }).ret; }
    if (e === 0) ok(gap(0) <= 0); else if (e == null) ok(gap(500) > 0); else { ok(gap(e - 1) > 0); ok(gap(e + 1) <= 0); }
    var up = []; for (i = 0; i < 400; i++) up.push(100 * Math.pow(1.001, i));
    eq(L.breakEvenCost(up, 'sma_cross', 1e6, {}), 0, 'a share that only rises: holding wins at any cost');
    var saw = []; for (i = 0; i < 700; i++) saw.push(100 + 30 * Math.sin(i / 25));
    ok(L.breakEvenCost(saw, 'sma_cross', 1e6, {}) > 0 || L.breakEvenCost(saw, 'sma_cross', 1e6, {}) == null);
  });
  test('backtestAnswers: yes, no, not proven and not tested', function () {
    function r(ret, n) { return { ret: ret, closedTrades: n }; }
    function a(x) { return L.backtestAnswers(x).map(function (y) { return y.a; }).join('|'); }
    eq(a({ res: r(50, 30), bh: r(20, 0), wf: { wf: r(30, 25), bh: r(10, 0) }, edge: 42, costBps: 15 }), 'Yes|Yes|About 0.42%');
    eq(a({ res: r(50, 5), bh: r(20, 0), wf: { wf: r(30, 3), bh: r(10, 0) }, edge: null, costBps: 15 }), 'Not proven|Not proven|Above 5%');
    eq(a({ res: r(10, 5), bh: r(20, 0), wf: null, edge: 0, costBps: 15 }), 'No|Not tested|No edge');
    eq(a({ res: r(10, 40), bh: r(20, 0), wf: { wf: r(-5, 25), bh: r(-10, 0) }, edge: 4, costBps: 15 }), 'No|No|About 0.04%', 'losing less than holding is not working');
    eq(a({ res: r(-10, 40), bh: r(-22, 0), wf: null, edge: 31, costBps: 15 }), 'Yes, but it lost money|Not tested|About 0.31%');
    ok(L.backtestAnswers({ res: r(10, 40), bh: r(20, 0), wf: null, edge: 4, costBps: 15 })[2].d.indexOf('already too much') > 0);
  });
  test('marketMood: against the 200-day average and the past year of VIX', function () {
    var n = [], v = []; for (var i = 0; i < 246; i++) { n.push(100 + i); v.push(10 + i % 10); }
    var m = L.marketMood(n, v.concat([30])); eq(m.nifty.above, true); near(m.nifty.avg, 245.5); near(m.nifty.gap, 345 / 245.5 - 1); eq(m.vix.level, 'high'); eq(m.vix.below, 1);
    eq(L.marketMood(n.slice().reverse(), v.concat([5])).nifty.above, false); eq(L.marketMood(n, v.concat([5])).vix.level, 'low'); eq(L.marketMood(n, v.concat([14.5])).vix.level, 'normal');
    m = L.marketMood(n.slice(0, 199), null); eq(m.nifty, null); eq(m.vix, null);
  });
  test('growthNeeded: growing at the answer really gives the return asked for', function () {
    near(L.growthNeeded(20, 0, 0.12, 20, 10), 0.12); near(L.growthNeeded(20, 0.02, 0.12, 20, 10), 0.1);
    var g = L.growthNeeded(60, 0, 0.12, 20, 10), end = Math.pow(1 + g, 10) * 20; // earnings of 1 now, price 60
    near(Math.pow(end / 60, 1 / 10) - 1, 0.12); ok(g > 0.24);
    eq(L.growthNeeded(null, 0, 0.12, 20, 10), null); eq(L.growthNeeded(-5, 0, 0.12, 20, 10), null); eq(L.growthNeeded(20, 0, 0.12, 20, 0), null);
  });
  test('checks: flags, days to sell and warning signs', function () {
    var ck = { days: 20, date: '2026-12-29', checks: { BIG: ['EQ', 0, 100000, 51, 20, 0, 0, ''], BAD: ['BZ', 2, 0.5, null, 20, 4, 12, 'g2 i h'] } };
    var big = L.checksOf(ck, 'BIG.NS'), bad = L.checksOf(ck, 'BAD.NS');
    eq(big.value, 1e10); eq(bad.flags.g, 2); eq(bad.flags.i, 1); eq(L.checksOf(ck, 'NONE.NS'), null); eq(L.checksOf(null, 'BIG.NS'), null);
    eq(L.exitPlan(1e5, big).days, 1); eq(L.exitPlan(1e5, big).level, 'good');
    eq(L.exitPlan(1e5, bad).days, 20); eq(L.exitPlan(1e5, bad).level, 'mid'); eq(L.exitPlan(1e6, bad).level, 'bad'); eq(L.exitPlan(1e5, { value: 0, low: 0 }).days, null);
    eq(L.exitPlan(5e4 * 0.1 * 3, bad).days, 3, 'no rounding up from floating point');
    var t = L.tipChecks({ ck: bad, res: { end: '2026-03-31', profit: -5, own: 10, debtEq: 3 }, mcapCr: 40, pe: null, prices: [] }), names = t.map(function (x) { return x.t; });
    ['On an NSE watch list', 'Marked for insolvency', 'In the Z group', 'Stuck at the upper limit', 'Closed at the lower limit', 'It lost money', 'High debt', 'A small company', 'Hardly traded'].forEach(function (n) { ok(names.indexOf(n) >= 0, n); });
    ok(t[0].bad === 2 && t[t.length - 1].bad <= t[0].bad); ok(names.indexOf('Trades freely') < 0 && names.indexOf('Not on NSE\'s watch lists') < 0);
    eq(L.tipChecks({ ck: big, res: { end: '2026-03-31', profit: 500 }, mcapCr: 1e5, pe: 20 }).filter(function (x) { return x.bad; }).length, 0);
    var up = []; for (var i = 0; i < 80; i++) up.push(i < 20 ? 100 : 100 + (i - 19) * 2);
    ok(L.tipChecks({ prices: up }).some(function (x) { return x.t === 'The price has already run up'; }));
  });
  test('ETFs keep their last close with its date, and what their holdings were worth', function () {
    var p = L.prepareListed([['NIFTYBEES.NS', 'Nippon Nifty', 'Equity ETF', 50, 285.99, '2026-12-30', 287.34, 288.46, '2026-12-29', 287.34], ['OLD.NS', 'Old', 'Equity ETF', 1]]), it = p[0], q = L.listedQuote(it);
    eq(q.price, 285.99); eq(q.asOf, '2026-12-30'); eq(q.src, 'close'); near(q.chg, -1.35, 1e-6); near(it.nav.gap, 287.34 / 288.46 - 1, 1e-9);
    eq(L.listedQuote(p[1]), null); eq(L.listedQuote(null), null);
  });
  // ---------- what did I really earn ----------
  test('reallyEarned: costs, tax and inflation each take their part', function () {
    var rules = { from: 2025, to: 2026, equityShort: 20, long: 12.5, equityExempt: 125000 }, cpi = { last: '2026-12', index: { '2024-12': 100, '2026-12': 110 } };
    var tx = [{ id: 1, typ: 'stock', sym: 'A.NS', side: 'buy', qty: 1000, price: 1000, date: '2024-12-30' }];
    var o = { txns: tx, holdings: [{ key: 'A.NS', typ: 'stock', qty: 1000, price: 1500 }], pays: [], cost: function (t, s, a) { return a * 0.001; }, bucket: function () { return 'longEq'; }, rules: rules, slab: 0.3, cpi: cpi, today: '2026-12-30' };
    var r = L.reallyEarned(o);
    near(r.steps[0].gain, 500000); near(r.costs, 2500); near(r.tax, (500000 - 125000) * 0.125 * 1.04, 1e-6);
    near(r.steps[2].gain, 500000 - 2500 - 48750, 1e-6); near(r.steps[0].rate, Math.sqrt(1.5) - 1, 1e-3);
    near(r.inflation, Math.sqrt(1.1) - 1, 1e-3); near(1 + r.steps[3].rate, (1 + r.steps[2].rate) / (1 + r.inflation), 1e-3);
    o.pays = [{ date: '2026-06-01', amt: 1000 }]; near(L.reallyEarned(o).tax - r.tax, 312, 1e-6);
    o.cpi = null; eq(L.reallyEarned(o).steps[3], null);
    o.txns = [Object.assign({}, tx[0], { date: null })]; eq(L.reallyEarned(o).reason, 'undated');
    eq(L.cpiAt(cpi, '2027-03-01'), 110); eq(L.cpiAt(cpi, '2001-01-01'), null);
  });
  test('tradeCost: a share sale of Rs 1 lakh, and a fund', function () {
    var C = { stt: 0.001, exchange: 0.0000317, gst: 0.18, stamp: 0.00015, demat: 15.34, fundStamp: 0.00005, fundStt: 0.00001 };
    near(L.tradeCost(C, 'stock', 'sell', 1e5, 0), 100 + 3.17 * 1.18 + 15.34, 1e-6); near(L.tradeCost(C, 'stock', 'buy', 1e5, 0.005), 100 + (500 + 3.17) * 1.18 + 15, 1e-6);
    near(L.tradeCost(C, 'mf', 'buy', 1e5, 0.005), 5, 1e-6); near(L.tradeCost(C, 'etf', 'sell', 0, 0), 0);
  });
  // ---------- Supertrend, VWAP and drawn lines ----------
  test('supertrend follows a rise from below, turns on a crash and stays above the fall', function () {
    var h = { prices: [], highs: [], lows: [] };
    for (var i = 0; i < 60; i++) { var c = i < 35 ? 100 + i : 134 - (i - 34) * 5; h.prices.push(c); h.highs.push(c + 1); h.lows.push(c - 1); }
    var s = L.supertrend(h, 10, 3);
    eq(s.up[5], null); ok(s.up[30] < h.prices[30] && s.down[30] == null); ok(s.down[45] > h.prices[45] && s.up[45] == null);
    for (var k = 12; k < 34; k++) ok(s.up[k] >= s.up[k - 1], 'never moves away while rising');
    for (k = 0; k < 60; k++) ok(s.up[k] == null || s.down[k] == null);
  });
  test('vwapFrom weights by volume', function () {
    var v = L.vwapFrom({ prices: [100, 200], highs: [100, 200], lows: [100, 200], volumes: [300, 100] });
    eq(v[0], 100); eq(v[1], 125); eq(L.vwapFrom({ prices: [1, 2], highs: [1, 2], lows: [1, 2], volumes: [] })[1], null);
  });
  test('drawn lines: values on the chart, clean-up and backup', function () {
    var D = ['2026-01-01', '2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07'];
    eq(L.drawnValues({ a: D[1], p: 10, b: D[3], q: 20 }, D).join(), ',10,15,20,25'); eq(L.drawnValues({ a: D[2], p: 7 }, D).join(), '7,7,7,7,7');
    eq(L.drawnValues({ a: '2025-01-01', p: 5, b: '2025-02-01', q: 6 }, D).filter(function (x) { return x != null; }).length, 0);
    var s = L.sanitizeDrawn({ 'TCS.NS': [{ a: D[0], p: 5, on: D[4] }, { a: D[3], p: 5, b: D[0], q: 6 }, { a: 'x', p: 5 }], 'bad sym<': [{ a: D[0], p: 5 }] });
    eq(JSON.stringify(s), '{"TCS.NS":[{"a":"2026-01-01","p":5,"on":"2026-01-07"}]}'); eq(JSON.stringify(L.sanitizeDrawn([1])), '{}');
    var b = L.makeBackup({ txns: [], alerts: [], lists: { active: 0, lists: [{ name: 'A', syms: ['TCS.NS'] }] }, targets: {}, drawn: s }, '2026-12-30T00:00:00Z');
    eq(JSON.stringify(L.readBackup(JSON.parse(JSON.stringify(b))).drawn), JSON.stringify(s));
  });

  if (isNode) test('the app files that manifest.json and sw.js name are all there', function () {
    var fs = require('fs'), path = require('path'), dir = path.join(__dirname, '..');
    function read(f) { return fs.readFileSync(path.join(dir, f), 'utf8'); }
    var m = JSON.parse(read('manifest.json')), html = read('index.html'), sw = read('sw.js');
    m.icons.forEach(function (i) {
      var b = fs.readFileSync(path.join(dir, i.src)); // a PNG keeps its width and height at bytes 16 and 20
      eq(b.readUInt32BE(16) + 'x' + b.readUInt32BE(20), i.sizes, i.src);
    });
    ok(m.icons.some(function (i) { return i.purpose === 'maskable'; }));
    ok(html.indexOf('<link rel="manifest" href="manifest.json">') > 0);
    // sw.js finds the page's own files with this pattern, so it must see all of them
    var re = new RegExp(/var re = \/(<script.*?)\/g,/.exec(sw)[1], 'g'), x, own = [];
    while ((x = re.exec(html))) if (!/^https:/.test(x[1] || x[2])) own.push(x[1] || x[2]);
    eq(own.sort().join(), 'app.js,data.js,icon.svg,lib.js,style.css');
    own.forEach(function (f) { ok(fs.existsSync(path.join(dir, f)), f); });
    JSON.parse(/FIRST_DATA = (\[.*?\])/.exec(sw)[1].replace(/'/g, '"')).forEach(function (f) { ok(fs.existsSync(path.join(dir, f)), f); });
    ok(/^var VERSION = 'dev';/m.test(sw), 'the deploy replaces this line'); ok(html.indexOf('name="version" content="dev"') > 0);
  });

  if (isNode) test('the page only trusts the scripts and addresses it uses', function () {
    var fs = require('fs'), path = require('path'), crypto = require('crypto'), dir = path.join(__dirname, '..');
    function read(f) { return fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n'); }
    function sha(a, x) { return a + '-' + crypto.createHash(a).update(x).digest('base64'); }
    ['index.html', 'privacy.html', 'terms.html'].forEach(function (f) {
      var h = read(f), csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(h)[1], rule = /script-src ([^;]+)/.exec(csp)[1];
      ok(h.indexOf('Content-Security-Policy') < h.search(/<script|<link/), f + ': the rule comes before anything it covers');
      ok(!/unsafe|\*|data:|blob:/.test(rule), f + ': no loose script rule');
      (h.match(/<script>[\s\S]*?<\/script>/g) || []).forEach(function (s) { ok(rule.indexOf(sha('sha256', s.slice(8, -9))) > 0, f + ': a script in the page changed, so its sha256 must too'); });
      ok(!/<[^>]+\son[a-z]+="/.test(h), f + ': handlers written in the page would be blocked');
      (h.match(/<script src="https[^>]+>/g) || []).forEach(function (s) { ok(/ integrity="sha384-[^"]+" crossorigin="anonymous"/.test(s) && rule.indexOf(/src="([^"]+)"/.exec(s)[1]) > 0, s); });
    });
    var csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(read('index.html'))[1], talk = /connect-src ([^;]+)/.exec(csp)[1], app = read('app.js');
    ['YF1', 'CORS_PROXY', 'HM_SPARK', 'MFAPI', 'ANTHROPIC_PROXY_URL'].forEach(function (v) { ok(talk.indexOf(new RegExp('var ' + v + " = '(https://[^/']+)").exec(app)[1]) > 0, v + ' is allowed'); });
  });
  if (isNode) test('the PDF reader is the file its makers published', function () {
    var fs = require('fs'), path = require('path'), crypto = require('crypto'), root = path.join(__dirname, '..'), dir = /var PDFJS = '\.\/([^']+)'/.exec(fs.readFileSync(path.join(root, 'app.js'), 'utf8'))[1];
    var want = { 'pdf.min.mjs': '+0ti2moQlmLN7WZHE2RHIf5lV8hHxhxEalN0il3YZceG26fUPyOkR0hp9daxk1i7', 'pdf.worker.min.mjs': 'ToeVvShCxKc6CEvhHeMt0Q8A06pSPDbAlngO9nokrDmh914gk/pYd0N7D0a4Lz2o' };
    Object.keys(want).forEach(function (f) { eq(crypto.createHash('sha384').update(fs.readFileSync(path.join(root, dir, f))).digest('base64'), want[f]); });
    ok(fs.existsSync(path.join(root, dir, 'LICENSE')), 'Apache licence kept beside it');
  });

  // ---------- runner ----------
  async function run() {
    var passed = 0, failed = [], lines = [];
    for (var i = 0; i < tests.length; i++) {
      try { await tests[i].fn(); passed++; lines.push('ok   ' + tests[i].name); }
      catch (e) { failed.push(tests[i].name); lines.push('FAIL ' + tests[i].name + '\n     ' + (e && e.message)); }
    }
    var summary = passed + ' passed, ' + failed.length + ' failed, ' + tests.length + ' total';
    if (isNode) {
      console.log(lines.join('\n') + '\n\n' + summary);
      if (failed.length) process.exitCode = 1;
    } else {
      var out = document.getElementById('out');
      out.textContent = lines.join('\n') + '\n\n' + summary;
      document.title = (failed.length ? 'FAIL ' : 'PASS ') + summary;
      root.TEST_RESULT = { passed: passed, failed: failed, total: tests.length };
    }
  }
  run();
})(typeof window !== 'undefined' ? window : globalThis);
