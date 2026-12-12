// Shared Playwright helpers for the coverage regression tests.
// Serves site/ over http with the headers from site/_headers (CSP, X-Frame-Options, …) and
// blocks every request that leaves the test server, so the page can only
// work with what the site itself provides. Every http(s) request is recorded
// (page.__requests); CSP violations are reported as console errors, which end
// up in page.__errors. COVERAGE_JS_OVERRIDE / INDEX_HTML_OVERRIDE substitute
// coverage.js / coverage/index.html, HEADERS_FILE substitutes _headers and
// NOT_FOUND_FILE substitutes 404.html — used by mutation-check.js to prove the
// tests fail on a broken implementation. Unknown paths get 404.html with
// status 404 and the headers for that path, as on Cloudflare Pages.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { headersFor } = require('../pdf/serve');

const ROOT = path.resolve(__dirname, '../../site');

function serve() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
  const override = process.env.COVERAGE_JS_OVERRIDE;
  const indexOverride = process.env.INDEX_HTML_OVERRIDE;
  const srv = http.createServer((req, res) => {
    let p;
    try { p = decodeURIComponent(req.url.split('?')[0]); } catch (e) { p = '/%'; }   // malformed escape → 404 page
    if (p.endsWith('/')) p += 'index.html';
    let f = path.join(ROOT, p);
    if (override && p === '/coverage/coverage.js') f = override;
    else if (indexOverride && p === '/coverage/index.html') f = indexOverride;
    else if (!(f === ROOT || f.startsWith(ROOT + path.sep)) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
      res.writeHead(404, { ...headersFor(p), 'content-type': types['.html'] });
      return fs.createReadStream(process.env.NOT_FOUND_FILE || path.join(ROOT, '404.html')).pipe(res);
    }
    res.writeHead(200, { ...headersFor(p), 'content-type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

const LOCAL = /^http:\/\/127\.0\.0\.1[:/]/;

// opts.offline: also block the test server, i.e. no http(s) request gets through
// (for files opened from file://). opts.locale: navigator.language.
async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({
    locale: opts.locale,
    viewport: opts.viewport || { width: 1440, height: 900 },
    acceptDownloads: true,
    deviceScaleFactor: opts.deviceScaleFactor || 1,
  });
  const requests = [];
  ctx.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  await ctx.route(opts.offline ? /^https?:/ : /^https?:\/\/(?!127\.0\.0\.1[:/])/, r => r.abort('internetdisconnected'));
  await ctx.addInitScript(() => document.addEventListener('securitypolicyviolation',
    e => console.error(`CSP violation: ${e.violatedDirective} blocked ${e.blockedURI}`)));
  const page = await ctx.newPage();
  page.__errors = [];
  page.__requests = requests;
  page.__thirdParty = () => requests.filter(u => !LOCAL.test(u));
  page.on('pageerror', e => page.__errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') page.__errors.push('console.error: ' + m.text()); });
  page.on('dialog', d => { page.__lastDialog = d.message(); d.accept(); });
  return page;
}

// Chromium on Linux converts download filenames through the process locale;
// under the container's default C locale every non-ASCII name becomes
// "download". Real desktop browsers run with a UTF-8 locale, so the tests do
// too (otherwise the Unicode-filename check can't be observed).
function launch(chromium, opts = {}) {
  return chromium.launch({ ...opts, args: ['--use-mock-keychain', '--password-store=basic'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
}

const ready = page => page.waitForFunction(() =>
  typeof cam !== 'undefined' && cam && typeof frameCount !== 'undefined' && frameCount > 3);

// Is the 3D scene on the WebGL canvas? redraw() renders synchronously and the
// drawing buffer is read in the same task (the PNG export relies on that too);
// a blank canvas has one colour, the scene has dozens.
const canvasDrawn = page => page.evaluate(() => {
  if (typeof p5 === 'undefined' || typeof redraw !== 'function') return { p5: typeof p5 !== 'undefined', colours: 0 };
  redraw();
  const c = document.querySelector('#canvas-host canvas');
  if (!c) return { p5: true, colours: 0 };
  const t = document.createElement('canvas'); t.width = c.width; t.height = c.height;
  const g = t.getContext('2d'); g.drawImage(c, 0, 0);
  const d = g.getImageData(0, 0, t.width, t.height).data;
  const seen = new Set();
  for (let i = 0; i < d.length; i += 4 * 61) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
  return { p5: true, w: c.width, h: c.height, colours: seen.size };
});

const { makeChecker } = require('./checker');

module.exports = { ROOT, serve, newPage, ready, canvasDrawn, makeChecker, launch };
