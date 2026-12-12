// Headless-Chromium regression tests for the coverage tool.
// Usage: node test-fixes-browser.js   (needs no network, see README.md)
// Optional: SHOTS_DIR=<dir> also writes screenshots of the checked states.
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { serve, newPage, ready, canvasDrawn, makeChecker, ROOT, launch } = require('./browser-helpers');
const { check, summary } = makeChecker();
const SHOTS = process.env.SHOTS_DIR;
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-fix-'));
const shot = async (page, name, opts = {}) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name), ...opts }); };
// A file saved before 1.2.0 (p5 from a CDN): the Dolby Atmos demo as it was at 38e8cb9.
const LEGACY = path.join(__dirname, 'fixtures/legacy-cdn-Dolby-Atmos-7.1.4.html');
const stateOf = html => JSON.parse(/<script id="coverage-state" type="application\/json">([\s\S]*?)<\/script>/.exec(html)[1].replace(/\\u003c/g, '<'));
const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
const diffPath = (a, b, p = '') => {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = diffPath(a[k], b[k], p + '.' + k); if (d) return d; }
  return `${p}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
};
// The <script> elements of a saved file (their bodies never contain "</script": it is escaped on save).
const scriptsOf = html => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(m => ({ attrs: m[1], id: (/\bid="([^"]*)"/.exec(m[1]) || [])[1], body: m[2] }));
const download = (page, click) => Promise.all([page.waitForEvent('download', { timeout: 120000 }).catch(() => null), click()]).then(r => r[0]);

(async () => {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await launch(chromium);

  // ===================================================================== H-03 loading /coverage/
  {
    const tp = await newPage(browser, { locale: 'zh-TW' });
    await tp.goto(base + '/coverage/');
    await ready(tp);
    // zh-TW because that is the author's browser language. (p5.min.js carries translator code with a jsDelivr URL, but this build never starts it; the check would catch a build that does.)
    check('H-03 loading /coverage/ asks for nothing outside the test server and logs no error (browser language zh-TW)', tp.__thirdParty().length === 0 && tp.__errors.length === 0, { requests: tp.__thirdParty(), errors: tp.__errors });
    check('H-03 control: p5 is requested from /coverage/vendor/', tp.__requests.some(u => u.endsWith('/coverage/vendor/p5.min.js')), tp.__requests);
    await tp.context().close();
  }

  // ===================================================================== boot
  const page = await newPage(browser);
  await page.goto(base + '/coverage/');
  await ready(page);
  check('boot: no console / page errors', page.__errors.length === 0, page.__errors);
  const dev = await page.evaluate(() => { const o = console.log, e = console.error; console.log = () => {}; console.error = () => {}; const r = __triangulationDevTests(); console.log = o; console.error = e; return [r.passed, r.total]; });
  check(`__triangulationDevTests in Chromium (${dev[0]}/${dev[1]})`, dev[0] === dev[1] && dev[1] >= 100, dev);

  // ===================================================================== H-03 / H-04 / H-05 one session under the production headers
  // Load, edit, orbit, Save HTML, Save PNG and Open HTML (new and old format) with the CSP from
  // site/_headers on the page, in the browser language (zh-TW) that p5's own translator would fetch files for.
  const hp = await newPage(browser, { locale: 'zh-TW' });
  const hresp = await hp.goto(base + '/coverage/');
  await ready(hp);
  check("H-04 /coverage/ is served with the CSP from _headers (so the session below runs under it)", /script-src 'self'/.test(hresp.headers()['content-security-policy'] || ''), hresp.headers());
  await hp.fill('#layout-name', 'CSP 測試');
  await hp.click('#add-speaker-btn'); await hp.click('#add-speaker-form [data-action="add"]');
  await hp.click('#view-controls button[data-view="side"]');
  await hp.click('#meta-panel button[data-unit="m"]');
  await hp.uncheck('input[data-layer="cones"]');
  await hp.mouse.move(700, 600); await hp.mouse.down();
  for (let i = 1; i <= 3; i++) { await hp.mouse.move(700 + i * 25, 600 + i * 5); await hp.waitForTimeout(300); }
  await hp.mouse.up(); await hp.waitForTimeout(400);
  const hHtml = await download(hp, () => hp.click('#save-html-btn'));
  check('H-04 Save HTML works under the CSP', hHtml && hHtml.suggestedFilename() === 'CSP-測試-coverage-sketch.html', hHtml && hHtml.suggestedFilename());
  const hSaved = path.join(OUT, 'h-saved.html');
  if (hHtml) await hHtml.saveAs(hSaved);
  const hPng = await download(hp, () => hp.click('#save-png-btn'));
  check('H-04 Save PNG works under the CSP', !!hPng);
  let nSpeakers = 0;
  if (hHtml) {
    nSpeakers = stateOf(fs.readFileSync(hSaved, 'utf8')).speakers.length;
    await hp.evaluate(() => { STATE.speakers.length = 1; STATE.metadata.layoutName = 'changed'; syncUiFromState(); });
    await hp.setInputFiles('#open-html-input', hSaved);
    await hp.waitForFunction(n => STATE.speakers.length === n && STATE.metadata.layoutName === 'CSP 測試', nSpeakers).catch(() => {});
    check('H-04 Open HTML works under the CSP (the layout comes back)', await hp.evaluate(n => STATE.speakers.length === n && STATE.metadata.layoutName === 'CSP 測試', nSpeakers));
  }
  // H-05: a file saved before 1.2.0 still opens, and the layout comes out unchanged
  hp.__lastDialog = undefined;
  const legacyState = stateOf(fs.readFileSync(LEGACY, 'utf8'));
  await hp.setInputFiles('#open-html-input', LEGACY);
  await hp.waitForFunction(n => STATE.metadata.layoutName === n, legacyState.metadata.layoutName).catch(() => {});
  const gotState = await hp.evaluate(() => serializeState());
  const strip = st => { const c = JSON.parse(JSON.stringify(st)); delete c.metadata.createdAt; delete c.metadata.toolVersion; return canon(c); };
  const bare = st => JSON.stringify(strip(st));
  check('H-05 Open HTML on a file saved before 1.2.0 (p5 from the CDN) gives the same layout state, without a warning',
    hp.__lastDialog === undefined && bare(legacyState) === bare(gotState) && legacyState.speakers.length === 11,
    { dialog: hp.__lastDialog, firstDifference: diffPath(strip(legacyState), strip(gotState)) });
  check('H-04 no CSP violation and no console error: load, edit, orbit, Save HTML, Save PNG, Open HTML (new and old format)', hp.__errors.length === 0, hp.__errors);
  check('H-03 /coverage/ asked for nothing outside the test server in that session (browser language zh-TW)', hp.__thirdParty().length === 0, hp.__thirdParty());
  const nErr = hp.__errors.length;
  await hp.evaluate(() => { const s = document.createElement('script'); s.textContent = 'window.__injected = 1'; document.head.appendChild(s); });
  await hp.waitForTimeout(300);
  check('H-04 control: the CSP is enforced — an injected inline script is refused and reported',
    (await hp.evaluate(() => window.__injected)) === undefined && hp.__errors.slice(nErr).some(e => /CSP violation: script-src/.test(e)), hp.__errors.slice(nErr));
  await hp.context().close();

  // ===================================================================== H-01 / H-02 saved file works with no network at all
  // Every http(s) request is blocked; the file is opened from file://. H-02 saves again from inside that file
  // (its Save button is hidden, so call exportHtml() the way the button would) — p5 must come from the file itself.
  const sceneOk = async (file, what, expectName) => {
    const q = await newPage(browser, { offline: true });
    q.setDefaultTimeout(20000);
    await q.goto('file://' + file);
    const up = await ready(q).then(() => true, () => false);
    await q.waitForTimeout(500);
    const info = await q.evaluate(() => ({ p5: typeof p5 !== 'undefined', noticeHidden: document.getElementById('offline-notice').hidden,
      name: STATE.metadata.layoutName, speakers: STATE.speakers.length }));
    const px = await canvasDrawn(q);
    check(`${what}: p5 is defined, the 3D canvas is drawn, the offline notice stays hidden`,
      up && info.p5 && px.colours >= 20 && info.noticeHidden && info.name === expectName && info.speakers === nSpeakers, { up, info, px });
    check(`${what}: no errors and no request at all`, q.__errors.length === 0 && q.__requests.length === 0, { errors: q.__errors, requests: q.__requests });
    return q;
  };
  if (hHtml) {
    const html1 = fs.readFileSync(hSaved, 'utf8');
    const p5src = fs.readFileSync(path.join(ROOT, 'coverage/vendor/p5.min.js'), 'utf8');
    const licSrc = fs.readFileSync(path.join(ROOT, 'coverage/vendor/LICENSE-p5js'), 'utf8');
    const shape = h => {
      const sc = scriptsOf(h);
      return { inlineP5: sc.filter(x => x.id === 'p5-inline').length, p5Whole: sc.some(x => x.id === 'p5-inline' && x.body === p5src),
        licenses: sc.filter(x => x.id === 'p5-license').length, licenseWhole: sc.some(x => x.id === 'p5-license' && x.body === licSrc && /type="text\/plain"/.test(x.attrs)),
        order: sc.map(x => x.id).filter(Boolean).join(), externalScripts: sc.filter(x => /\bsrc=/.test(x.attrs)).length };
    };
    const ORDER = 'p5-inline,p5-license,coverage-state,coverage-script-inline';
    const s1 = shape(html1);
    check('H-01 saved file has p5 inline (once, complete, unmodified) and its LGPL license text right after it, before the state and coverage.js; no <script src> left',
      s1.inlineP5 === 1 && s1.p5Whole && s1.licenses === 1 && s1.licenseWhole && s1.order === ORDER && s1.externalScripts === 0, s1);
    const q1 = await sceneOk(hSaved, 'H-01 saved file opened offline from file://', 'CSP 測試');
    const gen2 = path.join(OUT, 'h-gen2.html');
    let dl2 = null;
    try { dl2 = await download(q1, () => q1.evaluate(() => exportHtml())); } catch (e) { dl2 = null; check('H-02 exportHtml() inside the offline saved file ran', false, e.message.split('\n')[0]); }
    check('H-02 re-saving inside the offline saved file produced a download', !!dl2, q1.__errors);
    if (dl2) await dl2.saveAs(gen2);
    await q1.context().close();
    if (dl2) {
      const s2 = shape(fs.readFileSync(gen2, 'utf8'));
      check('H-02 the re-saved file has p5 and the license text too: one block each, complete and unmodified', s2.inlineP5 === 1 && s2.p5Whole && s2.licenses === 1 && s2.licenseWhole && s2.order === ORDER && s2.externalScripts === 0, s2);
      const q2 = await sceneOk(gen2, 'H-02 file re-saved from the offline saved file, opened offline', 'CSP 測試');
      await q2.context().close();
    }
  }

  // ===================================================================== H-10 / H-11 a layout name cannot break the saved file
  // H-10: a name that tries to end the header comment early (it sits in front of the page, as plain text in a comment).
  // H-11: a name read from a file is capped at what the input allows, so <meta charset> stays inside the first 1024 bytes.
  {
    const injName = 'x---><b id="inj">y</b>';
    const lp = await newPage(browser);
    await lp.goto(base + '/coverage/');
    await ready(lp);
    await lp.fill('#layout-name', injName);
    const dlI = await download(lp, () => lp.evaluate(() => exportHtml()));
    const fI = path.join(OUT, 'h10-inj.html');
    if (dlI) await dlI.saveAs(fI);
    const htmlI = dlI ? fs.readFileSync(fI, 'utf8') : '';
    const commentI = /<!--[\s\S]*?-->/.exec(htmlI);   // the first comment of the file is the header
    check('H-10 the saved file\'s header comment holds the whole layout name and ends after it', !!commentI && commentI[0].includes('Layout name: x- - ->') && commentI[0].includes('This file is fully editable.'), commentI && commentI[0].slice(0, 200));
    const qI = await newPage(browser, { offline: true });
    await qI.goto('file://' + fI);
    await ready(qI).catch(() => {});
    const infoI = await qI.evaluate(() => ({ injected: !!document.getElementById('inj'), bodyStart: document.body.firstChild && document.body.firstChild.nodeType, name: document.getElementById('layout-name').value }));
    check('H-10 opened from file://: the name is data, not markup (no #inj element) and the name field holds it unchanged', !infoI.injected && infoI.name === injName, infoI);
    await qI.context().close();

    // H-11: a hand-edited file with a 500-character name
    const longName = '音'.repeat(500);
    const base1 = fs.readFileSync(hHtml ? hSaved : fI, 'utf8');   // fall back to the file saved above if the H-04 download did not happen
    const edited = base1.replace(/("layoutName":\s*)"[^"]*"/, (_, k) => k + JSON.stringify(longName));
    const fL = path.join(OUT, 'h11-long.html');
    fs.writeFileSync(fL, edited);
    check('H-11 control: the hand-edited file really carries the 500-character name', stateOf(edited).metadata.layoutName === longName, stateOf(edited).metadata.layoutName.length);
    await lp.setInputFiles('#open-html-input', fL);
    await lp.waitForFunction(() => STATE.metadata.layoutName.length !== 0 && STATE.metadata.layoutName.length !== 22).catch(() => {});
    const loadedLen = await lp.evaluate(() => STATE.metadata.layoutName.length);
    check('H-11 Open HTML caps the loaded name at 80 characters', loadedLen === 80, loadedLen);
    const dlL = await download(lp, () => lp.evaluate(() => exportHtml()));
    const fL2 = path.join(OUT, 'h11-resaved.html');
    if (dlL) await dlL.saveAs(fL2);
    const htmlL = dlL ? fs.readFileSync(fL2, 'utf8') : '';
    const charsetAt = Buffer.byteLength(htmlL.slice(0, Math.max(0, htmlL.search(/<meta charset/i))));
    check('H-11 a re-save of that file has <meta charset> inside the first 1024 bytes', /<meta charset/i.test(htmlL) && charsetAt < 1024, charsetAt);
    // the boot loader of a saved file goes through the same cap
    const qL = await newPage(browser, { offline: true });
    await qL.goto('file://' + fL);
    await ready(qL).catch(() => {});
    check('H-11 a saved file that is opened (boot loader) shows the capped name too', (await qL.evaluate(() => STATE.metadata.layoutName.length)) === 80);
    await qL.context().close();
    await lp.context().close();
  }

  // ===================================================================== H-07 mistyped URLs get the styled 404 page
  // (the 404 page is served with the headers of the path that was asked for, so /coverage/… comes with the /coverage/ CSP)
  {
    const np = await newPage(browser);
    for (const p of ['/no-such-page', '/coverage/no-such-page', '/pdf/no-such-page']) {
      const nErr = np.__errors.length;
      const r = await np.goto(base + p);
      const other = np.__errors.slice(nErr).filter(e => !/status of 404/.test(e));  // Chromium logs the 404 of the page itself
      const st = await np.evaluate(() => ({ title: document.title, maxWidth: getComputedStyle(document.body).maxWidth, home: document.querySelector('a').getAttribute('href') }));
      check(`H-07 ${p}: status 404, the 404 page renders styled, no CSP violation`,
        r.status() === 404 && /^Page not found/.test(st.title) && st.maxWidth === '640px' && st.home === '/' && other.length === 0, { status: r.status(), st, errors: other });
    }
    await np.context().close();
  }

  // ===================================================================== H-07 pages cannot be framed
  // A page embeds each URL in an iframe. Blocked ⇒ the frame ends up on Chromium's error page.
  {
    const ctl = require('http').createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<p>unprotected</p>'); });
    await new Promise(r => ctl.listen(0, '127.0.0.1', r));
    const fp = await newPage(browser);
    const framed = async url => {
      await fp.setContent(`<iframe src="${url}" width="300" height="200"></iframe>`);
      await fp.waitForTimeout(1200);
      const f = fp.frames().find(x => x !== fp.mainFrame());
      return f ? f.url() : null;
    };
    const free = `http://127.0.0.1:${ctl.address().port}/`;
    check('H-07 control: a page without frame headers does load in the iframe', (await framed(free)) === free);
    for (const p of ['/', '/coverage/', '/pdf/', '/demo/Dolby-Atmos-7.1.4-coverage-sketch.html']) {
      const u = await framed(base + p);
      check(`H-07 ${p} cannot be embedded in a frame`, u !== null && u.startsWith('chrome-error:'), u);
    }
    await fp.context().close(); ctl.close();
  }

  // ===================================================================== F-08 phantom note
  const note = await page.evaluate(() => {
    const el = document.querySelector('#phantoms-panel .panel-note');
    if (!el) return null;
    const r = el.getBoundingClientRect(), btn = document.getElementById('add-phantom-btn').getBoundingClientRect();
    const panel = document.getElementById('phantoms-panel').getBoundingClientRect();
    return { text: el.textContent.trim(), visible: getComputedStyle(el).visibility === 'visible' && r.height > 0,
             btnInside: btn.bottom <= panel.bottom + 0.5 && btn.height > 0 };
  });
  check('F-08 Phantoms panel shows the reserve-a-panning-position note',
    note && note.visible && note.text === 'Phantoms reserve a panning position on the sphere — they are not speakers to buy. Add one to see how the layout health changes when that direction is covered.', note);
  check('F-08 "+ Add Phantom" still fully visible under the note (1440×900)', note && note.btnInside, note);
  await shot(page, 'phantoms-note.png', { clip: { x: 1150, y: 700, width: 290, height: 200 } });

  // ===================================================================== Q-07a Add Speaker form
  const nBefore = await page.evaluate(() => STATE.speakers.length);
  await page.click('#add-speaker-btn');
  const form = await page.evaluate(() => {
    const d = document.getElementById('add-speaker-dialog'), f = document.getElementById('add-speaker-form');
    return { open: d.open, modal: d.matches(':modal'), values: Object.fromEntries(['name', 'x', 'y', 'z', 'yaw', 'pitch', 'angleH', 'angleV'].map(k => [k, f.elements[k].value])),
             expected: (() => { const a = aimAtCentre(0, STATE.audience.width / 2 + 200, 240); return { y: String(STATE.audience.width / 2 + 200), yaw: String(a.yaw), pitch: String(a.pitch) }; })() };
  });
  check('Q-07a "+ Add Speaker" opens a modal form (no speaker added yet)', form.open && form.modal && (await page.evaluate(() => STATE.speakers.length)) === nBefore, form);
  check('Q-07a speaker form pre-filled with defaults incl. auto-aim',
    form.values.name === `Speaker ${nBefore + 1}` && form.values.x === '0' && form.values.y === form.expected.y && form.values.z === '240'
    && form.values.yaw === form.expected.yaw && form.values.pitch === form.expected.pitch && form.values.angleH === '90' && form.values.angleV === '60', form);
  await shot(page, 'add-speaker-dialog.png');
  // auto-aim follows X/Y/Z until yaw/pitch are edited
  await page.fill('#add-speaker-form input[name="x"]', '300');
  const aimed = await page.evaluate(() => { const f = document.getElementById('add-speaker-form'); const a = aimAtCentre(300, +f.elements.y.value, +f.elements.z.value); return [f.elements.yaw.value, String(a.yaw), f.elements.pitch.value, String(a.pitch)]; });
  check('Q-07a yaw/pitch follow the position while untouched', aimed[0] === aimed[1] && aimed[2] === aimed[3], aimed);
  await page.fill('#add-speaker-form input[name="yaw"]', '12');
  await page.fill('#add-speaker-form input[name="x"]', '-300');
  check('Q-07a yaw stays as typed once edited', (await page.inputValue('#add-speaker-form input[name="yaw"]')) === '12');
  // invalid spread blocks submit
  await page.fill('#add-speaker-form input[name="angleH"]', '180');
  await page.click('#add-speaker-form [data-action="add"]');
  const blocked = await page.evaluate(() => ({ open: document.getElementById('add-speaker-dialog').open, n: STATE.speakers.length, invalid: document.querySelector('#add-speaker-form input[name="angleH"]').classList.contains('invalid') }));
  check('Q-07a / F-19 spread 180° rejected: form stays open, nothing added', blocked.open && blocked.n === nBefore && blocked.invalid, blocked);
  await page.fill('#add-speaker-form input[name="angleH"]', '100');
  await page.fill('#add-speaker-form input[name="name"]', 'Fill');
  await page.click('#add-speaker-form [data-action="add"]');
  const added = await page.evaluate(() => ({ open: document.getElementById('add-speaker-dialog').open, s: STATE.speakers[STATE.speakers.length - 1], rows: document.querySelectorAll('.speaker-item').length }));
  check('Q-07a Add closes the form and appends the speaker with the form values',
    !added.open && added.s.name === 'Fill' && added.s.x === -300 && added.s.yaw === 12 && added.s.angleH === 100 && added.rows === nBefore + 1, added);
  // cancel adds nothing
  await page.click('#add-speaker-btn');
  await page.click('#add-speaker-form [data-action="cancel"]');
  check('Q-07a Cancel adds nothing', (await page.evaluate(() => STATE.speakers.length)) === nBefore + 1);
  // metres: form shows m and stores cm (rounded, F-17)
  await page.click('#meta-panel button[data-unit="m"]');
  await page.click('#add-speaker-btn');
  const mForm = await page.evaluate(() => { const f = document.getElementById('add-speaker-form'); return { y: f.elements.y.value, tag: f.querySelector('.unit-tag').textContent }; });
  check('Q-07a form uses the display unit (m)', mForm.tag === '(m)' && mForm.y === String((await page.evaluate(() => STATE.audience.width / 2 + 200)) / 100), mForm);
  await page.fill('#add-speaker-form input[name="x"]', '2.53');
  await page.click('#add-speaker-form [data-action="add"]');
  check('F-17 2.53 m typed in the form stored as 253 cm', (await page.evaluate(() => STATE.speakers[STATE.speakers.length - 1].x)) === 253);
  await page.click('#meta-panel button[data-unit="cm"]');

  // ===================================================================== Q-07a Add Phantom form
  const pBefore = await page.evaluate(() => STATE.phantoms.length);
  await page.click('#add-phantom-btn');
  const pf = await page.evaluate(() => { const f = document.getElementById('add-phantom-form'); return { open: document.getElementById('add-phantom-dialog').open, name: f.elements.name.value, xyz: [f.elements.x.value, f.elements.y.value, f.elements.z.value], note: !!f.querySelector('.panel-note') }; });
  check('Q-07a "+ Add Phantom" opens a form with EMPTY coordinates (SPEC §8.4)', pf.open && pf.xyz.every(v => v === '') && pf.name === `Phantom ${pBefore + 1}`, pf);
  await shot(page, 'add-phantom-dialog.png');
  await page.click('#add-phantom-form [data-action="add"]');
  check('Q-07a phantom form refuses empty coordinates', (await page.evaluate(() => STATE.phantoms.length)) === pBefore && await page.evaluate(() => document.getElementById('add-phantom-dialog').open));
  await page.fill('#add-phantom-form input[name="x"]', '0');
  await page.fill('#add-phantom-form input[name="y"]', '0');
  await page.fill('#add-phantom-form input[name="z"]', '-300');
  await page.click('#add-phantom-form [data-action="add"]');
  const ph = await page.evaluate(() => STATE.phantoms[STATE.phantoms.length - 1]);
  check('Q-07a phantom added with the typed position', ph && ph.z === -300 && ph.x === 0 && ph.y === 0, ph);

  // ===================================================================== F-16 / F-19 inline input validation
  await page.locator('.speaker-item').nth(0).locator('.expand-btn').click();
  const inp = page.locator('.speaker-item').nth(0).locator('input[data-field="angleH"]');
  await inp.fill('181');
  check('F-19 inline spread 181° not stored', (await page.evaluate(() => STATE.speakers[0].angleH)) === 90);
  await inp.fill('1e999');
  check('F-16 inline Infinity not stored', (await page.evaluate(() => STATE.speakers[0].angleH)) === 90);
  await inp.blur();
  check('F-16 invalid inline value reverts on commit', (await inp.inputValue()) === '90');
  await page.fill('input[data-audience="listeningHeight"]', '0');
  check('F-16 audience listening height 0 not stored', (await page.evaluate(() => STATE.audience.listeningHeight)) === 120);
  await page.fill('input[data-audience="listeningHeight"]', '120');

  // ===================================================================== F-07 labels
  await page.locator('.speaker-item').nth(0).locator('header input[type=checkbox]').uncheck();
  await page.click('#view-controls button[data-view="top"]');
  await page.waitForTimeout(400);
  const lab = await page.evaluate(() => getComputedStyle(document.getElementById('speaker-label-s1')).visibility);
  check('F-07 disabled speaker name label hidden', lab === 'hidden', lab);
  await page.uncheck('input[data-layer="speakers"]');
  await page.waitForTimeout(400);
  const lab2 = await page.evaluate(() => getComputedStyle(document.getElementById('speaker-labels')).display);
  check('F-07 Speakers layer off hides all speaker name labels', lab2 === 'none', lab2);
  await page.check('input[data-layer="speakers"]');
  await page.locator('.speaker-item').nth(0).locator('header input[type=checkbox]').check();
  await page.waitForTimeout(400);
  check('F-07 re-enabled speaker label visible again', (await page.evaluate(() => getComputedStyle(document.getElementById('speaker-label-s1')).visibility)) === 'visible');

  // ===================================================================== F-15 zoom clamp
  // Headless software GL runs at a few fps, so wheel-spamming all the way to
  // the limits takes minutes; instead put the camera outside the limits the
  // way a wheel zoom would and let the next frames (pointer on the canvas)
  // clamp it. One real wheel step checks the clamp sits on the zoom path.
  const dist = () => page.evaluate(() => Math.hypot(cam.eyeX - cam.centerX, cam.eyeY - cam.centerY, cam.eyeZ - cam.centerZ));
  await page.mouse.move(700, 600);
  await page.evaluate(() => cam.camera(0, -30, 100, 0, 0, 100, 0, 0, 1));
  await page.waitForTimeout(800);
  const dMin = await dist();
  await page.evaluate(() => cam.camera(0, -90000, 100, 0, 0, 100, 0, 0, 1));
  await page.waitForTimeout(800);
  const dMax = await dist();
  check(`F-15 camera closer than 100 cm is pushed back to 100 cm (got ${dMin.toFixed(2)})`, Math.abs(dMin - 100) < 1e-6, dMin);
  check(`F-15 camera farther than 5000 cm is pulled in to 5000 cm (got ${dMax.toFixed(2)})`, Math.abs(dMax - 5000) < 1e-6, dMax);
  await page.mouse.wheel(0, 20000);
  await page.waitForTimeout(1500);
  const dWheel = await dist();
  check(`F-15 wheel zoom-out at the limit stays at 5000 cm (got ${dWheel.toFixed(2)})`, dWheel <= 5000 + 1e-6, dWheel);

  // ===================================================================== F-18 PNG 2× redraw
  await page.click('#view-controls button[data-view="perspective"]');
  await page.evaluate(() => {
    window.__pngSources = [];
    const orig = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (src, ...rest) {
      if (src && src.tagName === 'CANVAS' && src.closest && src.closest('#canvas-host')) window.__pngSources.push([src.width, src.height]);
      return orig.call(this, src, ...rest);
    };
  });
  const camBefore = await page.evaluate(() => [cam.eyeX, cam.eyeY, cam.eyeZ].join());
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#save-png-btn')]);
  const pngPath = path.join(OUT, dl.suggestedFilename()); await dl.saveAs(pngPath);
  const buf = fs.readFileSync(pngPath);
  const pngInfo = await page.evaluate(() => ({ src: window.__pngSources, now: [document.querySelector('#canvas-host canvas').width, document.querySelector('#canvas-host canvas').height], density: pixelDensity(), cam: [cam.eyeX, cam.eyeY, cam.eyeZ].join() }));
  check('F-18 PNG is 2× the viewport (2880×1800)', buf.readUInt32BE(16) === 2880 && buf.readUInt32BE(20) === 1800, [buf.readUInt32BE(16), buf.readUInt32BE(20)]);
  check('F-18 WebGL canvas was re-rendered at 2880×1800 for the export (not upscaled)', pngInfo.src.length === 1 && pngInfo.src[0][0] === 2880 && pngInfo.src[0][1] === 1800, pngInfo);
  check('F-18 pixel density + canvas size restored after export', pngInfo.density === 1 && pngInfo.now[0] === 1440 && pngInfo.now[1] === 900, pngInfo);
  check('F-18 camera unchanged by export', pngInfo.cam === camBefore, [camBefore, pngInfo.cam]);
  check('F-06 PNG filename default is lowercase untitled', /^untitled-coverage-/.test(dl.suggestedFilename()), dl.suggestedFilename());
  await page.context().close();

  // ===================================================================== save → reopen: F-06, Q-01, Q-07b, P-04, F-19 title
  const p2 = await newPage(browser);
  await p2.goto(base + '/coverage/');
  await ready(p2);
  await p2.fill('#layout-name', '工作坊 7.1.4');
  // orbit the camera with the mouse (free view, Q-01)
  await p2.mouse.move(700, 600); await p2.mouse.down();
  for (let i = 1; i <= 6; i++) { await p2.mouse.move(700 + i * 25, 600 + i * 5); await p2.waitForTimeout(300); }
  await p2.mouse.up(); await p2.waitForTimeout(500);
  const orbit = await p2.evaluate(() => ({ cam: [cam.eyeX, cam.eyeY, cam.eyeZ, cam.centerX, cam.centerY, cam.centerZ].map(v => Math.round(v * 1000) / 1000), state: STATE.view.camera }));
  check('Q-01 orbit drag recorded in STATE.view.camera', orbit.state && orbit.state.eye.join() === orbit.cam.slice(0, 3).join(), orbit);
  // P-04: a coverage.js that contains "</script>" must still round-trip.
  await p2.evaluate(() => {
    const realGet = getCoverageJs;
    window.getCoverageJs = async () => (await realGet()) + '\n// test: </script><script>window.__pwned = 1</script> <!-- <script>\nwindow.__p04Tail = "</script>";\n';
  });
  const [dl2] = await Promise.all([p2.waitForEvent('download'), p2.click('#save-html-btn')]);
  check('F-06 HTML filename keeps the Chinese layout name', dl2.suggestedFilename() === '工作坊-7.1.4-coverage-sketch.html', dl2.suggestedFilename());
  const saved = path.join(OUT, 'saved.html'); await dl2.saveAs(saved);
  const html = fs.readFileSync(saved, 'utf8');
  const inline = /<script id="coverage-script-inline">([\s\S]*?)<\/script>/.exec(html);
  check('P-04 inline script contains no raw "</script" or "<!--"', inline && !/<\/script/i.test(inline[1]) && !inline[1].includes('<!--'), inline && inline[1].slice(-200));
  check('P-04 inline script runs to its last line', inline && inline[1].includes('window.__p04Tail = "<\\/script>"'));
  const p3 = await newPage(browser);
  await p3.goto('file://' + saved);
  await ready(p3);
  await p3.waitForTimeout(400);
  const reopened = await p3.evaluate(() => ({ pwned: window.__pwned, tail: window.__p04Tail, cam: [cam.eyeX, cam.eyeY, cam.eyeZ, cam.centerX, cam.centerY, cam.centerZ].map(v => Math.round(v * 1000) / 1000),
    saveHidden: document.getElementById('save-html-btn').hidden, openHidden: document.getElementById('open-html-btn').hidden, errors: 0 }));
  check('P-04 saved file boots, injected script did not run', reopened.pwned === undefined && reopened.tail === '</script>' && p3.__errors.length === 0, { ...reopened, errors: p3.__errors });
  check('Q-01 file:// reopen restores the orbited camera', reopened.cam.join() === orbit.cam.join(), [orbit.cam, reopened.cam]);
  check('Q-07b saved file hides Save HTML and Open HTML', reopened.saveHidden && reopened.openHidden);
  await p3.context().close();
  // live Open HTML
  const p4 = await newPage(browser);
  await p4.goto(base + '/coverage/');
  await ready(p4);
  await p4.setInputFiles('#open-html-input', saved);
  await p4.waitForFunction(() => STATE.metadata.layoutName === '工作坊 7.1.4');
  await p4.waitForTimeout(400);
  const live = await p4.evaluate(() => ({ title: document.title, cam: [cam.eyeX, cam.eyeY, cam.eyeZ, cam.centerX, cam.centerY, cam.centerZ].map(v => Math.round(v * 1000) / 1000) }));
  check('F-19 live Open HTML updates document.title', live.title === '工作坊 7.1.4 — Sound Coverage Sketch', live.title);
  check('Q-01 live Open HTML restores the orbited camera', live.cam.join() === orbit.cam.join(), [orbit.cam, live.cam]);
  // preset click discards the free camera
  await p4.click('#view-controls button[data-view="top"]');
  await p4.waitForTimeout(300);
  check('Q-01 clicking a preset clears the free camera', (await p4.evaluate(() => STATE.view.camera)) === null);
  // F-16: opening a file without phantoms resets the phantom list
  await p4.evaluate(() => { STATE.phantoms.push({ id: 'p9', name: 'Stale', x: 0, y: 0, z: 500 }); syncUiFromState(); });
  const noPh = path.join(OUT, 'no-phantoms.html');
  const st = JSON.parse(/<script id="coverage-state" type="application\/json">([\s\S]*?)<\/script>/.exec(html)[1].replace(/\\u003c/g, '<'));
  delete st.phantoms;
  fs.writeFileSync(noPh, html.replace(/(<script id="coverage-state" type="application\/json">)[\s\S]*?(<\/script>)/, (m, a, b) => a + JSON.stringify(st).replace(/</g, '\\u003c') + b));
  await p4.setInputFiles('#open-html-input', noPh);
  await p4.waitForTimeout(500);
  check('F-16 Open of a file without "phantoms" drops the stale phantom', (await p4.evaluate(() => STATE.phantoms.length)) === 0 && (await p4.locator('.phantom-item').count()) === 0);
  // B7: present-but-invalid values are replaced AND announced; missing fields / healthy files are silent.
  {
    const variant = (name, edit) => {
      const o = JSON.parse(JSON.stringify(st)); edit(o);
      const f = path.join(OUT, name);
      fs.writeFileSync(f, html.replace(/(<script id="coverage-state" type="application\/json">)[\s\S]*?(<\/script>)/, (m, x, y) => x + JSON.stringify(o).replace(/</g, '\\u003c') + y));
      return f;
    };
    const open = async f => { p4.__lastDialog = undefined; await p4.setInputFiles('#open-html-input', f); await p4.waitForTimeout(600); return p4.__lastDialog === undefined ? [] : [p4.__lastDialog]; };
    const first = st.speakers[0].name;
    const bad = await open(variant('bad-x.html', o => { o.speakers[0].x = '5'; }));
    check('B7 open file with string x → one warning naming the speaker',
      bad.length === 1 && bad[0] === `⚠ 1 value(s) in this file couldn't be read and were replaced with defaults (${first}). Check them before relying on this layout.`, bad);
    check('B7 open healthy file → no dialog', (await open(saved)).length === 0);
    check('B7 open file with a missing field → no dialog', (await open(variant('missing-field.html', o => { delete o.speakers[0].angleH; }))).length === 0);
  }
  await p4.context().close();

  // ===================================================================== F-10 offline
  // p5 that cannot load: the saved file with its p5 block swapped for the CDN reference a file saved before
  // 1.2.0 has, opened with no network. (The tool's own code decides whether the notice shows, so this file
  // carries the current coverage.js; the real pre-1.2.0 file has its own, older, copy.)
  const noP5 = path.join(OUT, 'p5-from-cdn.html');
  fs.writeFileSync(noP5, html.replace(/<script id="p5-inline">[\s\S]*?<\/script>/, '<script src="https://cdn.jsdelivr.net/npm/p5@1.11.0/lib/p5.min.js" defer></script>'));
  const p5o = await newPage(browser, { offline: true });
  await p5o.goto('file://' + noP5);
  await p5o.waitForTimeout(2500);
  const off = await p5o.evaluate(() => ({ p5: typeof p5 !== 'undefined', notice: !document.getElementById('offline-notice').hidden,
    text: document.getElementById('offline-notice').innerText.trim(), rows: document.querySelectorAll('.speaker-item').length,
    health: document.getElementById('health-panel-status').innerText.trim() }));
  check('F-10 offline, p5 not loadable: notice shown in the middle of the screen', !off.p5 && off.notice
    && off.text === 'The 3D view needs an internet connection to load p5.js. Your layout data in this file is intact — reconnect and reload to see the scene.', off);
  const onTop = await p5o.evaluate(() => {
    const r = document.getElementById('offline-notice').getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!(hit && hit.closest('#offline-notice'));
  });
  check('H-03 control: the request log does record a request to the CDN', p5o.__thirdParty().some(u => /^https:\/\/cdn\.jsdelivr\.net\/npm\/p5@1\.11\.0\//.test(u)), p5o.__requests);
  check('F-10 offline: notice is on top (not covered by a panel)', onTop);
  check('F-10 offline: panels and Layout Health still work', off.rows > 0 && off.health.length > 0, off);
  check('F-10 offline: no "radians is not defined" error', !p5o.__errors.some(e => /radians/.test(e)), p5o.__errors);
  await shot(p5o, 'offline-notice.png');
  await p5o.context().close();

  // ===================================================================== F-01 hull-open on the Atmos demo (screenshot)
  const p6 = await newPage(browser);
  await p6.goto('file://' + path.join(ROOT, 'demo/Dolby-Atmos-7.1.4-coverage-sketch.html'));
  await ready(p6);
  await p6.waitForTimeout(600);
  const atmos = await p6.evaluate(() => ({ kind: TRIANGULATION.result && TRIANGULATION.result.kind, lines: [...document.querySelectorAll('#health-panel-status p')].map(p => p.textContent) }));
  check('F-01 Atmos 7.1.4 demo shows the hull-open warning (no triangle scores)',
    atmos.kind === 'hull-open' && atmos.lines[0] && atmos.lines[0].startsWith('⚠ Layout doesn\'t enclose the listening centre') && !atmos.lines.some(l => /triangles? detected/.test(l)), atmos);
  await shot(p6, 'hull-open-atmos-demo.png');
  await p6.context().close();

  // ===================================================================== mobile banner text
  const p7 = await newPage(browser, { viewport: { width: 800, height: 900 } });
  await p7.goto(base + '/coverage/');
  await ready(p7);
  const ban = await p7.evaluate(() => ({ shown: !document.getElementById('mobile-banner').hidden, en: document.querySelector('#mobile-banner span[lang="en"]').textContent }));
  check('mobile banner shown < 1024px with the new copy', ban.shown && /only the 3D view is shown/.test(ban.en), ban);
  await shot(p7, 'mobile-banner.png');
  await p7.context().close();

  await browser.close(); srv.close();
  summary('browser fix tests');
})().catch(e => { console.error(e); process.exit(1); });
