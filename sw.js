// Lets Finterm open like an app, and open without internet.
//
// Prices never come from here. Yahoo, the proxy, mfapi.in and the AI service are left alone, so a
// quote is either fetched now or it fails and the page falls back to the last NSE close, which
// carries its date. The page itself keeps the charts of stocks you opened, and shows them with the
// time they were saved. What is saved here:
//   the page   index.html with its own style.css and scripts, saved together for one version, so an
//              old page never runs with new scripts. Used only when the network doesn't answer.
//   data/*     the NSE and AMFI lists: always asked for first, the saved copy only when offline.
//   libraries  Chart.js, icons, fonts and pdf.js (in vendor/), whose addresses carry their version.
// "dev" is replaced by the commit when the site is deployed (.github/workflows/pages.yml). Only a
// deployed page registers this file, so nothing is saved while you work on the site.
var VERSION = 'dev';
var PAGE = 'finterm-page-' + VERSION, DATA = 'finterm-data', LIBS = 'finterm-libs-1'; // raise the 1 when a library is upgraded
var CHARTS = 'finterm-charts-1'; // written and read by app.js: the charts of stocks you opened
var ROOT = new URL('./', self.location).href;
var LIB_HOSTS = ['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
var FIRST_DATA = ['data/stocks.json', 'data/market.json', 'data/options.json', 'data/exchange.json', 'data/checks.json', 'data/results.json', 'data/cpi.json'];

function need(r) { if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + r.url); return r; }
function within(ms, p) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('slow network')); }, ms);
    p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}
function saved(name, key) { return caches.open(name).then(function (c) { return c.match(key, { ignoreVary: true }); }); }
function save(name, key, r) { return caches.open(name).then(function (c) { return c.put(key, r); }); }

// ---------- SAVING A VERSION ----------

// The scripts, styles and icon that index.html itself asks for.
function filesIn(html) {
  var re = /<script src="([^"]+)"|<link rel="(?:stylesheet|icon)" href="([^"]+)"/g, m, out = [];
  while ((m = re.exec(html))) out.push(new URL(m[1] || m[2], ROOT).href);
  return out;
}
function saveVersion() {
  return fetch(ROOT, { cache: 'reload' }).then(need).then(function (r) { return r.text(); }).then(function (html) {
    // a server copy that is minutes old would save the wrong page; failing here makes the browser try again later
    if (html.indexOf('name="version" content="' + VERSION + '"') < 0) throw new Error('index.html is not version ' + VERSION);
    var files = filesIn(html), own = files.filter(function (u) { return u.indexOf(ROOT) === 0; });
    return Promise.all(own.map(function (u) { return fetch(u).then(need).then(function (r) { return save(PAGE, u, r); }); }))
      .then(function () { return save(PAGE, ROOT, new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })); })
      .then(function () {
        // the rest is worth having, but the app still opens without it
        var libs = files.filter(function (u) { return u.indexOf(ROOT) !== 0; }).map(saveLib);
        var data = FIRST_DATA.map(function (f) { return fetch(ROOT + f).then(need).then(function (r) { return save(DATA, ROOT + f, r); }); });
        return Promise.all(libs.concat(data).map(function (p) { return p.catch(function (e) { console.warn('Not saved for offline use:', e.message); }); }));
      });
  });
}
function fetchLib(url) {
  // asked for with CORS, so failures are visible and the browser counts the real size
  return fetch(url, { mode: 'cors', credentials: 'omit' }).then(need).then(function (r) {
    return save(LIBS, url, r.clone()).catch(function () {}).then(function () { return r; }); // storage full: still use it
  });
}
// A stylesheet is saved with the font files it names.
function saveLib(url) {
  return saved(LIBS, url).then(function (hit) { return hit || fetchLib(url); }).then(function (r) {
    if (!/text\/css/.test(r.headers.get('Content-Type') || '')) return;
    return r.clone().text().then(function (css) {
      var re = /url\(["']?([^"')]+\.woff2[^"')]*)/g, m, fonts = [];
      while ((m = re.exec(css))) fonts.push(new URL(m[1], url).href);
      return Promise.all(fonts.map(function (f) { return saved(LIBS, f).then(function (hit) { return hit || fetchLib(f); }); }));
    });
  });
}

self.addEventListener('install', function (e) { e.waitUntil(saveVersion().then(function () { return self.skipWaiting(); })); });
self.addEventListener('activate', function (e) {
  // other sites on this address have their own caches, so only Finterm's old ones go
  e.waitUntil(caches.keys().then(function (names) {
    return Promise.all(names.filter(function (n) { return n.indexOf('finterm-') === 0 && [PAGE, DATA, LIBS, CHARTS].indexOf(n) < 0; }).map(function (n) { return caches.delete(n); }));
  }).then(function () { return self.clients.claim(); }));
});

// ---------- ANSWERING THE PAGE ----------

function openPage(req) {
  var net = fetch(req);
  return within(6000, net).then(function (r) { if (r.status >= 500) throw new Error('HTTP ' + r.status); return r; })
    .catch(function () { return saved(PAGE, ROOT).then(function (hit) { return hit || net; }); });
}
function openData(e, key) {
  var net = fetch(e.request).then(function (r) {
    if (r.ok) e.waitUntil(save(DATA, key, r.clone()).catch(function () {}));
    return r;
  });
  return within(10000, net).then(need).catch(function () { return saved(DATA, key).then(function (hit) { return hit || net; }); });
}

self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET') return;
  if (LIB_HOSTS.indexOf(url.hostname) >= 0 || url.href.indexOf(ROOT + 'vendor/') === 0) {
    e.respondWith(saved(LIBS, req.url).then(function (hit) { return hit || fetchLib(req.url).catch(function () { return fetch(req); }); }));
    return;
  }
  if (url.href.indexOf(ROOT) !== 0) return;
  var path = url.origin + url.pathname, file = path.slice(ROOT.length);
  if (req.mode === 'navigate') { if (file === '' || file === 'index.html') e.respondWith(openPage(req)); }
  else if (/^data\/[\w-]+\.json$/.test(file)) e.respondWith(openData(e, path));
  else if (/^\?v=/.test(url.search) || file === 'icon.svg') e.respondWith(saved(PAGE, req.url).then(function (hit) { return hit || fetch(req); }));
});

// A price alert was tapped: go to Finterm if it is open, or open it.
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (all) {
    var mine = all.filter(function (c) { return c.url.indexOf(ROOT) === 0; })[0];
    return mine ? mine.focus() : self.clients.openWindow(ROOT);
  }));
});
