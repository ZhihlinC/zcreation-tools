// Browser tests for /pdf/ (Playwright + Chromium), with real PDF files.
//   cd tests/pdf && npm ci && npx playwright install chromium && node test-browser.js
// The downloaded PDF is checked by two readers: pdf.js (operator list: page
// order, shape count, no screen-only outlines) and macOS PDFKit
// (render-pdfkit.swift: pixel colours where the preview shows each shape).
// Env OVERRIDE_<FILE>=path swaps a served /pdf/<file> (used by mutation-check.js).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { serve } = require('./serve');
const { drawnPaths } = require('./oracle');

const FIX = path.join(__dirname, 'fixtures');
const OUT = process.env.OUT_DIR || path.join(__dirname, 'out'); // mutation-check gives each parallel run its own
fs.mkdirSync(OUT, { recursive: true });
const fx = f => path.join(FIX, f);
let failed = 0, passed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log('ok  ', name); return; }
  failed++;
  console.log('FAIL', name, detail === undefined ? '' : '— ' + detail);
}
const MARK = { 'a4-portrait.pdf': 'A', 'a4-landscape.pdf': 'B', 'b4.pdf': 'C', 'odd.pdf': 'D', 'big-150.pdf': 'P' };
const RGB = { white: [255, 255, 255], black: [0, 0, 0], red: [219, 38, 38], blue: [38, 99, 235], green: [23, 153, 69], yellow: [255, 209, 0] };
const close = (a, b, tol = 40) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
const near = (a, b, eps = 0.02) => Math.abs(a - b) <= eps;

// ---- page helpers ----
const order = pg => pg.evaluate(() => {
  const { S } = window.__pdfTool;
  return S.pages.map(p => S.sources.get(p.src).name + '#' + (p.index + 1));
}).then(list => list.map(s => { const [n, i] = s.split('#'); return (MARK[n] || '?') + i; }));
const cardAt = (pg, i) => pg.locator('#grid .card[data-uid]').nth(i);
const toastText = async pg => { await pg.waitForSelector('#toast:not([hidden])'); return pg.textContent('#toast'); };
async function waitThumbs(pg) {
  await pg.waitForFunction(() => [...document.querySelectorAll('#grid .card[data-uid] canvas')].slice(0, 12).every(c => c.style.visibility !== 'hidden'), null, { timeout: 15000 });
}
// false when `ok` has not become true in time: the check that asked prints its own FAIL
const until = async (ok, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await ok()) return true; return false; };
async function editorReady(pg) { await pg.waitForFunction(() => document.getElementById('ed-svg').dataset.ready === '1'); }
async function curPage(pg) { return pg.evaluate(() => { const { S } = window.__pdfTool; const t = document.getElementById('ed-pos').textContent; return S.pages[Number(t.split(' / ')[0]) - 1]; }); }
// display points on the open editor page → screen coordinates
async function screenPt(pg, x, y) {
  const box = await pg.locator('#ed-svg').boundingBox();
  const p = await curPage(pg);
  return [box.x + x / p.w * box.width, box.y + y / p.h * box.height];
}
async function dragPts(pg, x1, y1, x2, y2) {
  const a = await screenPt(pg, x1, y1), b = await screenPt(pg, x2, y2);
  await pg.mouse.move(a[0], a[1]); await pg.mouse.down();
  await pg.mouse.move(b[0], b[1], { steps: 6 }); await pg.mouse.up();
}
async function setStyle(pg, { tool, fill, stroke, width }) {
  if (tool) await pg.click(`#ed-tools [data-tool=${tool}]`);
  // order matters: never pass through fill=none & stroke=none
  if (stroke) await pg.click(`#ed-stroke button[data-val="${stroke}"]`);
  if (fill !== undefined) await pg.click(`#ed-fill button[data-val="${fill || ''}"]`);
  if (stroke === null) await pg.click('#ed-stroke button[data-val=""]');
  if (width) await pg.click(`#ed-width button[data-val="${width}"]`);
}
const shapesOf = (pg, i) => pg.evaluate(i => window.__pdfTool.S.pages[i].shapes, i);
// a point that must show the shape's colour, and one just outside it
function probes(s) {
  if (s.type === 'line') {
    const mx = (s.x1 + s.x2) / 2, my = (s.y1 + s.y2) / 2;
    const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1), nx = -(s.y2 - s.y1) / len, ny = (s.x2 - s.x1) / len;
    return { inside: [mx, my, s.stroke], outside: [mx + nx * (s.width / 2 + 6), my + ny * (s.width / 2 + 6)] };
  }
  const x = Math.min(s.x1, s.x2), y = Math.min(s.y1, s.y2), w = Math.abs(s.x2 - s.x1), h = Math.abs(s.y2 - s.y1);
  if (s.fill && s.fill !== 'white') return { inside: [x + w / 2, y + h / 2, s.fill], outside: [x - s.width - 6, y + h / 2] };
  // a white, borderless shape is invisible on a white page: nothing to sample
  // (its presence is checked through the operator list instead)
  if (!s.stroke) return null;
  // stroke-only / white fill: sample the left edge's stroke
  return { inside: [x, y + h / 2, s.stroke], outside: [x - s.width / 2 - 6, y + h / 2] };
}

// sample the editor preview (screenshot) at display points
async function previewColors(pg, pts) {
  const box = await pg.locator('#ed-page').boundingBox();
  const p = await curPage(pg);
  const png = await pg.screenshot({ clip: box });
  return pg.evaluate(async ({ b64, pts, w, h }) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    return pts.map(([x, y]) => Array.from(g.getImageData(Math.round(x / w * img.width), Math.round(y / h * img.height), 1, 1).data.slice(0, 3)));
  }, { b64: png.toString('base64'), pts, w: p.w, h: p.h });
}
function pdfkitColors(file, samples) {
  if (process.platform !== 'darwin') return null;
  const sj = path.join(OUT, 'samples.json');
  fs.writeFileSync(sj, JSON.stringify(samples));
  return JSON.parse(execFileSync('swift', [path.join(__dirname, 'render-pdfkit.swift'), file, sj], { encoding: 'utf8' }));
}
// dpi 0 = 原始 (the dialog's default), 300 / 600 = 圖片版
async function download(pg, name, dpi = 0, timeout = 30000) {
  await pg.click('#download-btn');
  await pg.waitForSelector('#dl-dialog[open]');
  if (dpi) await pg.check(`#dl-dialog input[value="${dpi}"]`);
  const [dl] = await Promise.all([pg.waitForEvent('download', { timeout }), pg.click('#dl-ok')]);
  const file = path.join(OUT, name);
  await dl.saveAs(file);
  return { file, suggested: dl.suggestedFilename() };
}

async function main() {
  const overrides = {};
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('OVERRIDE_')) overrides['/pdf/' + k.slice(9).toLowerCase().replace(/_js$/, '.js')] = v;
  const srv = await serve(overrides);
  const base = `http://127.0.0.1:${srv.address().port}/pdf/`;
  const browser = await chromium.launch({ args: ['--use-mock-keychain', '--password-store=basic'] });
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  try {
    await pickerTest(browser, base);
    await flowTest(browser, base, pdfjs);
    await rotatedTest(browser, base, pdfjs);
    await rotationTest(browser, base, pdfjs);
    await adjustTest(browser, base, pdfjs);
    await sidePreviewTest(browser, base);
    await mixedAdjustTest(browser, base);
    await fileOrderTest(browser, base);
    await stepOneUndoTest(browser, base);
    await undoRaceTest(browser, base);
    await polishTest(browser, base);
    await paperTest(browser, base, pdfjs);
    await errorsTest(browser, base);
    await dropGuardTest(browser, base);
    await cjkTest(browser, base);
    await loadFailureTest(browser, base);
    await rasterTest(browser, base, pdfjs);
    await rasterGateTest(browser, base);
    await rasterGateUnevenTest(browser, base);
    await uploadProgressTest(browser, base);
    await firstAddTest(browser, base);
    await bigScrollTest(browser, base);
    await pictureLayoutTest(browser, base, pdfjs);
    await pictureOrientationTest(browser, base);
    await pictureGroupTest(browser, base);
    await pictureKindsTest(browser, base);
    await pictureHeicBreakTest(browser, base);
    await pictureHeicFailureTest(browser, base);
    await pictureHeicWorkerTest(browser, base);
    await pictureFlowTest(browser, base, pdfjs);
    await pictureTurnAdjustTest(browser, base, pdfjs);
    await pictureTurnScreensTest(browser, base);
    await turnWhileDrawingTest(browser, base);
    await pictureTurnShapesTest(browser, base);
    await pictureTurnViewsTest(browser, base);
    await pictureTurnOutputTest(browser, base, pdfjs);
    await pictureFreezeTest(browser, base);
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

async function newPage(browser, base, step = 2) {
  const pg = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  pg.errors = [];
  pg.on('pageerror', e => pg.errors.push(e.message));
  pg.on('console', m => { if (/Content Security Policy|Refused to/.test(m.text())) pg.errors.push(m.text()); });
  pg.requested = []; // every file name fetched, from the page load on
  pg.on('request', r => pg.requested.push(r.url().split('/').pop()));
  await pg.goto(base);
  await pg.waitForFunction(() => window.__pdfTool && window.__pdfTool.editorAvailable);
  if (step === 2) await pg.click('#step2-tab'); // most tests work on the ordering grid
  return pg;
}

// Step 1 (選頁): one collapsible group per file, a checkbox per page (all
// ticked at first), a big preview that follows the focus. Un-ticking leaves
// the page out of the output; ticking again restores it in file order with
// the shapes it had.
async function pickerTest(browser, base) {
  const pg = await newPage(browser, base, 1);
  check('starts on step 1', await pg.getAttribute('#step1-tab', 'aria-pressed') === 'true' && await pg.isVisible('#empty'));
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  check('one group per file', await pg.locator('#groups .group').count() === 2);
  check('all pages ticked at first', await pg.locator('#groups .tile input:checked').count() === 5);
  const gcount = i => pg.locator('#groups .group').nth(i).locator('.gcount').textContent();
  check('group counts', (await gcount(0)) === '已選 3 / 3 頁' && (await gcount(1)) === '已選 2 / 2 頁', await gcount(0));
  const tile = (g, i) => pg.locator('#groups .group').nth(g).locator('.tile').nth(i);

  // un-tick A2: out of the output, greyed, counts follow
  await tile(0, 1).locator('input').click();
  check('un-ticked page leaves the output', (await order(pg)).join() === 'A1,A3,B1,B2', (await order(pg)).join());
  check('un-ticked page greyed', await tile(0, 1).evaluate(e => e.classList.contains('off')));
  check('a click on the tick box itself leaves it unticked (#4)', !(await tile(0, 1).locator('input').isChecked()));
  check('status counts picked pages', (await pg.textContent('#status')).includes('已選 4 頁'), await pg.textContent('#status'));
  // preview follows a click, arrow keys move it, space toggles
  await tile(1, 0).click();
  await pg.waitForFunction(() => document.getElementById('pv-canvas').dataset.key && document.getElementById('pv-label').textContent.includes('a4-landscape.pdf · 第 1 頁'));
  check('preview shows the clicked page', (await pg.textContent('#pv-label')).startsWith('a4-landscape.pdf · 第 1 頁'));
  await pg.keyboard.press('ArrowLeft');
  check('arrow key moves the preview', (await pg.textContent('#pv-label')).startsWith('a4-portrait.pdf · 第 3 頁'), await pg.textContent('#pv-label'));
  await pg.keyboard.press('ArrowLeft');
  await pg.keyboard.press(' ');
  check('space re-ticks the focused page, back in file order', (await order(pg)).join() === 'A1,A2,A3,B1,B2', (await order(pg)).join());
  await pg.keyboard.press('Control+z');
  check('undo works in step 1', (await order(pg)).join() === 'A1,A3,B1,B2' && (await toastText(pg)).includes('已復原：選回'), (await order(pg)).join());
  // 全不選 / 全選 per group
  await pg.locator('#groups .group').nth(1).locator('[data-all="0"]').click();
  check('全不選 drops the whole file', (await order(pg)).join() === 'A1,A3', (await order(pg)).join());
  await pg.locator('#groups .group').nth(1).locator('[data-all="1"]').click();
  check('全選 brings it back', (await order(pg)).join() === 'A1,A3,B1,B2', (await order(pg)).join());
  // fold a group; collapse / reopen the preview
  await pg.locator('#groups .group').nth(0).locator('.fold').click();
  check('folding hides the tiles', !(await tile(0, 0).isVisible()));
  const handle = async () => { const b = await pg.locator('#pv-toggle').boundingBox(); return [Math.round(b.x + b.width), Math.round(b.y)]; };
  const openAt = await handle();
  await pg.click('#pv-toggle');
  check('preview can be closed', !(await pg.isVisible('#preview')) && await pg.getAttribute('#pv-toggle', 'aria-expanded') === 'false');
  check('the handle stays in the same place', JSON.stringify(await handle()) === JSON.stringify(openAt), `${await handle()} vs ${openAt}`);
  await pg.click('#pv-toggle');
  check('and reopened', await pg.isVisible('#preview'));
  await pg.locator('#groups .group').nth(0).locator('.fold').click();

  // shapes survive un-tick / re-tick: draw on B1 in step 2, un-tick and re-tick it in step 1
  await pg.click('#step2-tab');
  check('step 2 shows only picked pages', await pg.locator('#grid .card[data-uid]').count() === 4);
  await cardAt(pg, 2).dblclick();
  await editorReady(pg);
  await dragPts(pg, 100, 100, 300, 200);
  await pg.keyboard.press('Escape');
  await pg.click('#step1-tab');
  await tile(1, 0).locator('input').click();
  await tile(1, 0).locator('input').click();
  const b1 = await pg.evaluate(() => window.__pdfTool.S.pages.find(p => window.__pdfTool.S.sources.get(p.src).name === 'a4-landscape.pdf' && p.index === 0));
  check('re-ticked page keeps its shapes', b1 && b1.shapes.length === 1, JSON.stringify(b1 && b1.shapes));
  // Shift+click: the clicked page's new state for the whole range, one undo step
  await tile(1, 0).locator('input').click();                       // untick B1 (anchor)
  await tile(1, 1).locator('input').click({ modifiers: ['Shift'] }); // B1..B2 → unticked
  check('shift+click unticks the range', (await order(pg)).join() === 'A1,A3', (await order(pg)).join());
  check('shift+click on a tick box leaves the clicked box unticked (#4)', !(await tile(1, 1).locator('input').isChecked()));
  check('shift+click selects no text', await pg.evaluate(() => window.getSelection().toString()) === '', await pg.evaluate(() => window.getSelection().toString()));
  await tile(0, 0).click();                                           // focus A1 (no change)
  await tile(0, 2).click({ modifiers: ['Shift'] });                 // on the thumbnail: A1..A3 take A3's new state (untick)
  check('shift+click on a thumbnail selects no text', await pg.evaluate(() => window.getSelection().toString()) === '', await pg.evaluate(() => window.getSelection().toString()));
  check('shift+click on a thumbnail works too', (await order(pg)).join() === '', (await order(pg)).join());
  await pg.keyboard.press('Control+z');
  check('a range is one undo step', (await order(pg)).join() === 'A1,A3' && (await toastText(pg)).includes('第 1～3 頁'), (await order(pg)).join());
  await tile(0, 1).click();
  await tile(0, 0).locator('input').click({ modifiers: ['Shift'] }); // A2..A1 backwards: A1 is ticked → untick both
  check('range works backwards', (await order(pg)).join() === 'A3', (await order(pg)).join());
  check('no page errors (picker)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Main flow: two PDFs → delete, duplicate, reorder, interleave → four shapes
// on an A4 landscape and an A4 portrait page → download; Ctrl+Z after each.
async function flowTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  check('empty state shown at start', await pg.isVisible('#empty'));
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  check('empty state hidden with pages', !(await pg.isVisible('#empty')));
  check('loaded order', (await order(pg)).join() === 'A1,A2,A3,B1,B2', (await order(pg)).join());
  await waitThumbs(pg); // pdf.js has had the buffers; download must still work later

  // delete A2 + undo
  await cardAt(pg, 1).click();
  await pg.keyboard.press('Delete');
  check('delete page', (await order(pg)).join() === 'A1,A3,B1,B2', (await order(pg)).join());
  await pg.keyboard.press('Control+z');
  check('undo delete', (await order(pg)).join() === 'A1,A2,A3,B1,B2', (await order(pg)).join());
  check('undo toast names the action', (await toastText(pg)).includes('已復原：刪除 1 頁'));
  await cardAt(pg, 1).click();
  await pg.click('#delete-btn');

  // duplicate A3 + undo
  await cardAt(pg, 1).click();
  await pg.click('#dup-btn');
  check('duplicate lands right after', (await order(pg)).join() === 'A1,A3,A3,B1,B2', (await order(pg)).join());
  check('copy is the new selection', await cardAt(pg, 2).evaluate(e => e.classList.contains('selected')) && !(await cardAt(pg, 1).evaluate(e => e.classList.contains('selected'))));
  await pg.keyboard.press('Control+z');
  check('undo duplicate', (await order(pg)).join() === 'A1,A3,B1,B2', (await order(pg)).join());
  await cardAt(pg, 1).click();
  await pg.click('#dup-btn');

  // drag B2 to the front (mixes the two files) + undo
  const src = await cardAt(pg, 4).boundingBox(), dst = await cardAt(pg, 0).boundingBox();
  await pg.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
  await pg.mouse.down();
  await pg.mouse.move(dst.x + 10, dst.y + dst.height / 2, { steps: 12 });
  await pg.mouse.up();
  check('drag reorder', (await order(pg)).join() === 'B2,A1,A3,A3,B1', (await order(pg)).join());
  await pg.keyboard.press('Control+z');
  check('undo reorder (one step)', (await order(pg)).join() === 'A1,A3,A3,B1,B2', (await order(pg)).join());
  await pg.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
  await pg.mouse.down();
  await pg.mouse.move(dst.x + 10, dst.y + dst.height / 2, { steps: 12 });
  await pg.mouse.up();
  check('final order', (await order(pg)).join() === 'B2,A1,A3,A3,B1', (await order(pg)).join());

  // ---- shapes on B2 (A4 landscape)
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  // default style: white fill, no border → fill 無 disabled (no invisible shapes)
  check('fill-none disabled while stroke is none', await pg.isDisabled('#ed-fill button[data-val=""]'));
  check('white hint shown', await pg.isVisible('#ed-hint'));
  await setStyle(pg, { tool: 'rect', stroke: 'black', width: '2' });
  check('fill-none enabled once stroke set', !(await pg.isDisabled('#ed-fill button[data-val=""]')));
  await setStyle(pg, { fill: 'green' });
  await dragPts(pg, 60, 80, 220, 160);
  await setStyle(pg, { tool: 'rrect', stroke: 'red', width: '4', fill: null });
  await dragPts(pg, 300, 60, 460, 200);
  await setStyle(pg, { tool: 'ellipse', stroke: 'blue', fill: 'yellow', width: '1' });
  await dragPts(pg, 520, 80, 760, 240);
  await setStyle(pg, { tool: 'line', stroke: 'red', width: '8' });
  await dragPts(pg, 80, 400, 700, 470);
  let sh = await shapesOf(pg, 0);
  check('four shapes on B2', sh.length === 4 && sh.map(s => s.type).join() === 'rect,rrect,ellipse,line', sh.map(s => s.type).join());

  // undo: add / move / resize / delete each restore in one Ctrl+Z
  await setStyle(pg, { tool: 'rect', fill: 'white', stroke: null });
  await dragPts(pg, 100, 300, 200, 350);
  check('add shape', (await shapesOf(pg, 0)).length === 5);
  await pg.keyboard.press('Control+z');
  check('undo add shape', (await shapesOf(pg, 0)).length === 4);
  const before = (await shapesOf(pg, 0))[0];
  await dragPts(pg, 140, 120, 240, 170); // move the green rect by (100, 50)
  const moved = (await shapesOf(pg, 0))[0];
  check('move shape', Math.abs(moved.x1 - before.x1 - 100) < 1 && Math.abs(moved.y1 - before.y1 - 50) < 1, JSON.stringify(moved));
  await pg.keyboard.press('Control+z');
  const back = (await shapesOf(pg, 0))[0];
  check('undo move (one step)', Math.abs(back.x1 - before.x1) < 0.01 && Math.abs(back.y1 - before.y1) < 0.01, JSON.stringify(back));
  await pg.click('#ed-tools [data-tool=select]');
  await (async () => { const [x, y] = await screenPt(pg, 140, 120); await pg.mouse.click(x, y); })();
  await dragPts(pg, before.x2, before.y2, before.x2 + 40, before.y2 + 30); // br handle
  check('resize shape', Math.abs((await shapesOf(pg, 0))[0].x2 - before.x2 - 40) < 1);
  await pg.keyboard.press('Control+z');
  check('undo resize', Math.abs((await shapesOf(pg, 0))[0].x2 - before.x2) < 0.01);
  await (async () => { const [x, y] = await screenPt(pg, 140, 120); await pg.mouse.click(x, y); })();
  await pg.keyboard.press('Delete');
  check('delete shape', (await shapesOf(pg, 0)).length === 3);
  await pg.keyboard.press('Control+z');
  check('undo delete shape', (await shapesOf(pg, 0)).length === 4);

  sh = await shapesOf(pg, 0);
  const prevB2 = await previewColors(pg, sh.filter(probes).flatMap(s => { const p = probes(s); return [p.inside.slice(0, 2), p.outside]; }));

  // ---- next page: A1 (A4 portrait)
  await pg.keyboard.press('PageDown');
  await editorReady(pg);
  check('PageDown moves to page 2', (await pg.textContent('#ed-pos')).startsWith('2 /'));
  await setStyle(pg, { tool: 'rect', fill: 'white', stroke: null });
  await dragPts(pg, 50, 100, 300, 160); // white, no border: the common "cover" case
  await setStyle(pg, { tool: 'rrect', stroke: 'black', fill: 'red', width: '2' });
  await dragPts(pg, 60, 250, 260, 330);
  await setStyle(pg, { tool: 'ellipse', stroke: 'green', fill: null, width: '8' });
  await dragPts(pg, 300, 250, 520, 420);
  await setStyle(pg, { tool: 'line', stroke: 'blue', width: '4' });
  await dragPts(pg, 60, 600, 520, 520);
  const shA1 = await shapesOf(pg, 1);
  check('four shapes on A1', shA1.length === 4);
  const outlines = await pg.locator('#ed-svg .ghost-outline').count();
  check('white borderless shape has a screen-only outline', outlines >= 1, outlines);
  const prevA1 = await previewColors(pg, shA1.filter(probes).flatMap(s => { const p = probes(s); return [p.inside.slice(0, 2), p.outside]; }));

  // ---- page 3 (A3, first copy) gets one shape; page 4 (A3 copy) none
  await pg.keyboard.press('PageDown');
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', fill: 'blue', stroke: null });
  await dragPts(pg, 100, 100, 300, 200);
  await pg.keyboard.press('Escape');
  check('Esc closes the editor', await pg.isHidden('#editor'));

  // ---- download and check with two readers
  const { file, suggested } = await download(pg, 'flow.pdf');
  check('download name for two sources', suggested === 'a4-landscape-合併.pdf', suggested);
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
  check('output page count', doc.numPages === 5, doc.numPages);
  const marks = [];
  const counts = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    marks.push((await p.getTextContent()).items.map(t => t.str).join(''));
    counts.push(drawnPaths(pdfjs, await p.getOperatorList()).length);
  }
  check('output order', marks.join() === 'B2,A1,A3,A3,B1', marks.join());
  check('shape count per page (no outlines, copy isolated)', counts.join() === '4,4,1,0,0', counts.join());

  const samples = [];
  const want = [];
  const add = (page, s, pr, prev, k) => {
    const pw = page.w, ph = page.h;
    samples.push({ page: page.n, x: pr.inside[0] / pw, y: pr.inside[1] / ph }, { page: page.n, x: pr.outside[0] / pw, y: pr.outside[1] / ph });
    want.push({ label: `p${page.n} ${s.type}`, color: RGB[pr.inside[2]], prevIn: prev[k * 2], prevOut: prev[k * 2 + 1] });
  };
  const pB2 = { n: 1, w: 841.89, h: 595.28 }, pA1 = { n: 2, w: 595.28, h: 841.89 };
  sh.filter(probes).forEach((s, k) => add(pB2, s, probes(s), prevB2, k));
  shA1.filter(probes).forEach((s, k) => add(pA1, s, probes(s), prevA1, k));
  // copy isolation by pixels: where page 3 has its blue rect, page 4 is white
  samples.push({ page: 3, x: 200 / 595.28, y: 150 / 841.89 }, { page: 4, x: 200 / 595.28, y: 150 / 841.89 });
  const kit = pdfkitColors(file, samples);
  if (!kit) { console.log('skip PDFKit checks (not macOS)'); }
  else {
    want.forEach((w, k) => {
      const kin = kit[k * 2].rgb, kout = kit[k * 2 + 1].rgb;
      check(`${w.label} preview inside = shape colour`, close(w.prevIn, w.color), `${w.prevIn} vs ${w.color}`);
      check(`${w.label} PDFKit inside = shape colour`, close(kin, w.color), `${kin} vs ${w.color}`);
      check(`${w.label} PDFKit outside = preview outside`, close(kout, w.prevOut, 60) && !close(kout, w.color, 20), `${kout} vs preview ${w.prevOut}`);
    });
    const n = want.length * 2;
    check('PDFKit: copy page 3 has the blue rect', close(kit[n].rgb, RGB.blue), kit[n].rgb);
    check('PDFKit: duplicate page 4 does not', close(kit[n + 1].rgb, RGB.white), kit[n + 1].rgb);
  }

  // delete everything → empty state again; leaving warns while not downloaded
  await pg.keyboard.press('Control+a');
  await pg.keyboard.press('Delete');
  check('step-2 hint after deleting all (files stay in step 1)', await pg.isVisible('#grid-empty') && !(await pg.isVisible('#empty')));
  check('download disabled when empty', await pg.isDisabled('#download-btn'));
  const leaving = () => pg.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
  check('no leave warning when there are no pages', !(await leaving()));
  await pg.keyboard.press('Control+z');
  check('leave warning with pages not downloaded since the last change', await leaving());
  check('no page errors (flow)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Preview vs output on rotated / offset-CropBox pages: preview vs PDFKit
async function rotatedTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('odd.pdf'), fx('b4.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 6);
  const pagesToDo = [0, 3, 4, 5]; // D1 rot90, D4 rot270+crop, D5 rot180, C1 B4
  const all = [];
  for (const i of pagesToDo) {
    await cardAt(pg, i).dblclick();
    await editorReady(pg);
    await setStyle(pg, { tool: 'rect', stroke: 'black', fill: 'red', width: '2' });
    await dragPts(pg, 40, 60, 200, 140);
    await setStyle(pg, { tool: 'ellipse', stroke: 'blue', fill: null, width: '8' });
    await dragPts(pg, 230, 60, 380, 200);
    const sh = await shapesOf(pg, i);
    const page = await curPage(pg);
    const prev = await previewColors(pg, sh.filter(probes).flatMap(s => { const p = probes(s); return [p.inside.slice(0, 2), p.outside]; }));
    sh.filter(probes).forEach((s, k) => all.push({ n: i + 1, page, s, pr: probes(s), prevIn: prev[k * 2], prevOut: prev[k * 2 + 1] }));
    await pg.keyboard.press('Escape');
  }
  const { file } = await download(pg, 'rotated.pdf');
  const kit = pdfkitColors(file, all.flatMap(a => [
    { page: a.n, x: a.pr.inside[0] / a.page.w, y: a.pr.inside[1] / a.page.h },
    { page: a.n, x: a.pr.outside[0] / a.page.w, y: a.pr.outside[1] / a.page.h }]));
  if (!kit) { console.log('skip PDFKit checks (not macOS)'); return pg.close(); }
  all.forEach((a, k) => {
    const color = RGB[a.pr.inside[2]];
    check(`rot${a.page.rotate} p${a.n} ${a.s.type} preview = PDFKit (inside)`, close(a.prevIn, color) && close(kit[k * 2].rgb, color), `${a.prevIn} / ${kit[k * 2].rgb} vs ${color}`);
    check(`rot${a.page.rotate} p${a.n} ${a.s.type} PDFKit outside clean`, !close(kit[k * 2 + 1].rgb, color, 20), kit[k * 2 + 1].rgb);
  });
  check('no page errors (rotated)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// 「向右轉」: the page turns 90° clockwise per press, its shapes turn with it
// (so they stay on the same content), and both outputs carry the rotation.
// Independent check: in the output, the shape's user-space box must still
// contain the page's text marker, wherever the rotation puts them on screen.
async function rotationTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 2);
  await waitThumbs(pg);
  // a red box over B1's "B1" marker (display 40..110 × 45..85 on the landscape page)
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', stroke: 'black', fill: 'red', width: '2' });
  await dragPts(pg, 30, 40, 120, 100);
  await pg.keyboard.press('Escape');
  const before = await shapesOf(pg, 0);
  await cardAt(pg, 0).click();
  await pg.click('#rotate-btn');
  const after = await pg.evaluate(() => { const p = window.__pdfTool.S.pages[0]; return { w: p.w, h: p.h, rot: p.rot, rotate: p.rotate, s: p.shapes[0] }; });
  check('rotate swaps the page size', Math.round(after.w) === 595 && Math.round(after.h) === 842 && after.rot === 90, JSON.stringify(after));
  const sheet = await cardAt(pg, 0).locator('.sheet').boundingBox();
  check('thumbnail turns portrait', sheet.height > sheet.width, JSON.stringify(sheet));
  await pg.waitForFunction(() => [...document.querySelectorAll('#grid .card[data-uid] canvas')][0].style.visibility !== 'hidden');
  await pg.keyboard.press('Control+z');
  check('undo rotate', JSON.stringify(await shapesOf(pg, 0)) === JSON.stringify(before) && await pg.evaluate(() => !window.__pdfTool.S.pages[0].rot));
  await cardAt(pg, 0).click();
  await pg.keyboard.press('r');
  check('R key rotates too', await pg.evaluate(() => window.__pdfTool.S.pages[0].rot) === 90);
  // the editor shows the turned page: open it and check the red box is where the state says
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  const p0 = await curPage(pg);
  check('editor shows the turned page', Math.round(p0.w) === 595 && Math.round(p0.h) === 842);
  await pg.keyboard.press('Escape');
  await cardAt(pg, 1).click();
  await pg.keyboard.press('r'); // B2 turned too, no shapes: its marker shows where content went

  // original output: /Rotate 90, and the box still covers the "B1" text
  const { file } = await download(pg, 'rotated-vector.pdf');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
  const p1 = await doc.getPage(1);
  check('original output page is rotated 90', p1.rotate === 90, p1.rotate);
  const text = (await p1.getTextContent()).items.find(t => t.str === 'B1');
  const box = drawnPaths(pdfjs, await p1.getOperatorList())[0];
  const [tx, ty] = [text.transform[4] + 5, text.transform[5] + 5]; // a point inside the glyphs, user space
  check('box still covers the B1 marker after rotating', box && tx > box.bbox[0] && tx < box.bbox[2] && ty > box.bbox[1] && ty < box.bbox[3], JSON.stringify({ tx, ty, box: box && box.bbox }));
  // image output: page is portrait, red where the editor showed the box
  const { file: img } = await download(pg, 'rotated-300.pdf', 300);
  const idoc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(img)), verbosity: 0 }).promise;
  const ip = await idoc.getPage(1);
  check('image output page is portrait', Math.round(ip.view[2]) === 595 && Math.round(ip.view[3]) === 842 && ip.rotate === 0, JSON.stringify(ip.view));
  const s = after.s;
  const kit = pdfkitColors(img, [{ page: 1, x: ((s.x1 + s.x2) / 2) / 595.28, y: ((s.y1 + s.y2) / 2) / 841.89 }]);
  if (kit) check('image output: red box burned in where the editor shows it', close(kit[0].rgb, RGB.red), kit[0].rgb);
  // the page content itself is turned: B2's marker, located in the original
  // output by pdf.js, is dark in the image output at the same display spot
  const v2 = await doc.getPage(2);
  const t2 = (await v2.getTextContent()).items.find(t => t.str === 'B2');
  const [dx, dy] = v2.getViewport({ scale: 1 }).convertToViewportPoint(t2.transform[4], t2.transform[5]);
  const pts = [];
  for (let a = -12; a <= 12; a += 4) for (let b = -12; b <= 12; b += 4) pts.push({ page: 2, x: (dx + a) / 595.28, y: (dy + b) / 841.89 });
  const k2 = pdfkitColors(img, pts);
  if (k2) check('image output: page content turned with the page', k2.some(c => c.rgb[0] + c.rgb[1] + c.rgb[2] < 300), `at display ${dx.toFixed(0)},${dy.toFixed(0)}`);
  check('no page errors (rotation)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// 頁面調整 (縮放 / 白邊) from the UI through both outputs. The original
// output's text position (checked against the maths in test-assemble.js) is
// the oracle: the image version must show the marker at that same spot, and
// the white band must hide what used to be at the edge.
async function adjustTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
  await waitThumbs(pg);
  const set = (id, v) => pg.evaluate(([id, v]) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, [id, v]);
  await cardAt(pg, 0).click();
  await pg.click('#adjust-btn');
  check('adjust sliders sit under the side preview', await pg.isVisible('#preview #adjust') && (await pg.textContent('#adj-for')).includes('1 頁'));
  await set('adj-zoom', -10);
  await set('adj-margin', 8);
  const st = await pg.evaluate(() => window.__pdfTool.S.pages.map(p => [p.zoom || 0, p.margin || 0]).join('|'));
  check('values land on the selected page only', st === '-10,8|0,0|0,0', st);
  check('card shows the adjustment', (await cardAt(pg, 0).locator('.adj').textContent()) === '縮放 -10%・白邊 8%');
  await pg.click('#pv-label'); // move focus off the slider
  await pg.keyboard.press('Control+z');
  check('undo one slider change', await pg.evaluate(() => window.__pdfTool.S.pages[0].margin || 0) === 0 && await pg.evaluate(() => window.__pdfTool.S.pages[0].zoom) === -10);
  await cardAt(pg, 0).click();
  await pg.click('#adjust-btn');
  await set('adj-margin', 8);

  const { file } = await download(pg, 'adjust-vector.pdf');
  const vdoc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
  const v1 = await vdoc.getPage(1);
  const t = (await v1.getTextContent()).items.find(i => i.str === 'A1');
  check('original output: text moved toward the centre (zoom −10%)', near(t.transform[4], 297.64 + 0.9 * (40 - 297.64), 0.1), t.transform[4]);
  const [dx, dy] = v1.getViewport({ scale: 1 }).convertToViewportPoint(t.transform[4], t.transform[5]);
  const { file: img } = await download(pg, 'adjust-300.pdf', 300);
  const pts = [];
  for (let a = 0; a <= 16; a += 4) for (let b = -16; b <= 0; b += 4) pts.push({ page: 1, x: (dx + a) / 595.28, y: (dy + b) / 841.89 });
  // the frame line (x=10 in the source) sits at x≈38.8 after −10%; the 8% band
  // (47.6 pt) covers it on p1 — only the band can make that spot white
  pts.push({ page: 1, x: (297.64 + 0.9 * (10.5 - 297.64)) / 595.28, y: 0.5 }, { page: 2, x: 10.5 / 595.28, y: 0.5 });
  const kit = pdfkitColors(img, pts);
  if (kit) {
    const n = pts.length;
    check('image output: marker where the original output has it', kit.slice(0, n - 2).some(c => c.rgb[0] + c.rgb[1] + c.rgb[2] < 300), `display ${dx.toFixed(0)},${dy.toFixed(0)}`);
    check('image output: white band hides the (zoomed) frame line', close(kit[n - 2].rgb, RGB.white, 3), kit[n - 2].rgb);
    check('image output: unadjusted page keeps its edge (control)', !close(kit[n - 1].rgb, RGB.white, 3), kit[n - 1].rgb);
  }
  check('no page errors (adjust)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Step 2's side preview: the last clicked page as it will be output, live
// while a slider moves, with shapes, and zoomable (fit / 200 % / 400 %,
// drag to move). 頁面調整 opens it when collapsed.
async function sidePreviewTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  await waitThumbs(pg);
  await cardAt(pg, 1).click();
  const uid1 = await pg.evaluate(() => window.__pdfTool.S.pages[1].uid);
  await pg.waitForFunction(u => (document.getElementById('pv-canvas').dataset.key || '').startsWith(u), uid1);
  check('side preview shows the clicked page', (await pg.textContent('#pv-label')) === '第 2 頁 · a4-portrait.pdf 第 2 頁', await pg.textContent('#pv-label'));
  // a pixel of the preview at the frame line (x = 10.5 pt, mid height)
  const edge = () => pg.evaluate(() => { const c = document.getElementById('pv-canvas'); return Array.from(c.getContext('2d').getImageData(Math.round(c.width * 10.5 / 595.28), Math.round(c.height / 2), 1, 1).data.slice(0, 3)); });
  check('control: the frame line shows before any adjustment', !close(await edge(), RGB.white, 3), await edge());
  // live: input events only (slider still held)
  await pg.click('#adjust-btn');
  await pg.evaluate(() => { const e = document.getElementById('adj-margin'); e.value = 8; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await pg.waitForFunction(() => (document.getElementById('pv-canvas').dataset.key || '').endsWith(':0:8'));
  check('preview follows the slider before it is released (白邊 covers the edge)', close(await edge(), RGB.white, 3), await edge());
  await pg.evaluate(() => document.getElementById('adj-margin').dispatchEvent(new Event('change', { bubbles: true })));
  // shapes appear in the preview
  await cardAt(pg, 1).dblclick();
  await editorReady(pg);
  await dragPts(pg, 100, 300, 300, 400);
  await pg.keyboard.press('Escape');
  check('preview shows the shapes', await pg.locator('#pv-svg rect').count() >= 1);
  // zoom
  const pageW = () => pg.evaluate(() => document.getElementById('pv-page').getBoundingClientRect().width);
  const fitW = await pageW();
  await pg.click('.pv-zoom button[data-z="2"]');
  check('200% doubles the page', Math.abs(await pageW() - 2 * fitW) < 3, `${await pageW()} vs ${2 * fitW}`);
  check('zoomed page scrolls', await pg.evaluate(() => { const s = document.getElementById('pv-stage'); return s.scrollWidth > s.clientWidth && s.scrollHeight > s.clientHeight; }));
  const box = await pg.locator('#pv-stage').boundingBox();
  const before = await pg.evaluate(() => [document.getElementById('pv-stage').scrollLeft, document.getElementById('pv-stage').scrollTop]);
  await pg.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await pg.mouse.down();
  await pg.mouse.move(box.x + box.width / 2 - 80, box.y + box.height / 2 - 60, { steps: 5 });
  await pg.mouse.up();
  const after = await pg.evaluate(() => [document.getElementById('pv-stage').scrollLeft, document.getElementById('pv-stage').scrollTop]);
  check('drag moves a zoomed page', after[0] > before[0] && after[1] > before[1], `${before} → ${after}`);
  await pg.click('.pv-zoom button[data-z="4"]');
  check('400% quadruples the page', Math.abs(await pageW() - 4 * fitW) < 5, `${await pageW()} vs ${4 * fitW}`);
  await pg.click('.pv-zoom button[data-z="1"]');
  check('符合 fits again', Math.abs(await pageW() - fitW) < 2 && await pg.evaluate(() => { const s = document.getElementById('pv-stage'); return s.scrollWidth <= s.clientWidth + 1; }));
  // collapsed: 頁面調整 brings it back
  await pg.click('#pv-toggle');
  check('step 2 preview collapses', !(await pg.isVisible('#preview')));
  await pg.click('#adjust-btn');
  check('頁面調整 reopens the side preview', await pg.isVisible('#preview #adjust'));
  check('no page errors (side preview)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Pages with different 縮放 / 白邊 selected together: the number reads
// 不一致 with the range noted; dragging sets them all. Shift-selecting in
// step 2 highlights no text.
async function mixedAdjustTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
  const set = (id, v, change = true) => pg.evaluate(([id, v, change]) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); if (change) e.dispatchEvent(new Event('change', { bubbles: true })); }, [id, v, change]);
  await cardAt(pg, 0).click();
  await set('adj-margin', 2.5);
  check('one page: its value', (await pg.textContent('#adj-margin-out')) === '2.5%' && await pg.isHidden('#adj-mixed'));
  await cardAt(pg, 2).click({ modifiers: ['Shift'] });
  check('shift-select in step 2 highlights no text', await pg.evaluate(() => window.getSelection().toString()) === '', await pg.evaluate(() => window.getSelection().toString()));
  check('3 pages selected', await pg.evaluate(() => window.__pdfTool.S.sel.size) === 3);
  check('mixed values read 不一致', (await pg.textContent('#adj-margin-out')) === '不一致' && await pg.locator('#adj-margin').evaluate(e => e.closest('.adj-row').classList.contains('mixed')));
  check('the range is noted', (await pg.textContent('#adj-mixed')).includes('白邊 0%～2.5%') && await pg.isVisible('#adj-mixed'), await pg.textContent('#adj-mixed'));
  check('a uniform field stays plain', (await pg.textContent('#adj-zoom-out')) === '0%' && !(await pg.locator('#adj-zoom').evaluate(e => e.closest('.adj-row').classList.contains('mixed'))));
  await set('adj-margin', 4, false); // still dragging
  check('dragging sets them all (live)', await pg.evaluate(() => window.__pdfTool.S.pages.map(p => p.margin).join()) === '4,4,4' && (await pg.textContent('#adj-margin-out')) === '4%' && await pg.isHidden('#adj-mixed'));
  await pg.evaluate(() => document.getElementById('adj-margin').dispatchEvent(new Event('change', { bubbles: true })));
  await pg.click('#pv-label');
  await pg.keyboard.press('Control+z');
  check('undo returns the mixed values', await pg.evaluate(() => window.__pdfTool.S.pages.map(p => p.margin || 0).join()) === '2.5,0,0' && (await pg.textContent('#adj-margin-out')) === '不一致');
  await pg.close();
}

// Step 1: move whole files up/down. The output is regrouped by file order
// (each file keeps its own order); a later move overrides an earlier
// interleaving in step 2, with a toast saying so. One undo step restores
// both the page order and the file order.
async function fileOrderTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  await waitThumbs(pg);
  // interleave in step 2: B2 to the front (after upload all new pages are selected; pick B2 alone)
  await cardAt(pg, 4).click();
  const src = await cardAt(pg, 4).boundingBox(), dst = await cardAt(pg, 0).boundingBox();
  await pg.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
  await pg.mouse.down();
  await pg.mouse.move(dst.x + 10, dst.y + dst.height / 2, { steps: 12 });
  await pg.mouse.up();
  check('interleaved in step 2', (await order(pg)).join() === 'B2,A1,A2,A3,B1', (await order(pg)).join());
  await pg.click('#step1-tab');
  const names = () => pg.evaluate(() => [...document.querySelectorAll('#groups .group:not([hidden]) .gname')].map(e => e.textContent).join());
  check('first file cannot move up, last cannot move down', await pg.locator('#groups .group').nth(0).locator('[data-move="-1"]').isDisabled() && await pg.locator('#groups .group').nth(1).locator('[data-move="1"]').isDisabled());
  await pg.locator('#groups .group').nth(1).locator('[data-move="-1"]').click(); // landscape up
  check('groups follow the file order', (await names()) === 'a4-landscape.pdf,a4-portrait.pdf', await names());
  check('output regrouped by file, each file keeps its order', (await order(pg)).join() === 'B2,B1,A1,A2,A3', (await order(pg)).join());
  check('toast says the interleaving was overridden', (await toastText(pg)).includes('混排已打散'));
  await pg.keyboard.press('Control+z');
  check('one undo restores pages and file order', (await order(pg)).join() === 'B2,A1,A2,A3,B1' && (await names()) === 'a4-portrait.pdf,a4-landscape.pdf', `${(await order(pg)).join()} / ${await names()}`);
  // no interleaving: a plain move message
  await pg.click('#step2-tab');
  await pg.keyboard.press('Control+z'); // undo the drag
  await pg.click('#step1-tab');
  await pg.locator('#groups .group').nth(0).locator('[data-move="1"]').click(); // portrait down
  check('plain move', (await order(pg)).join() === 'B1,B2,A1,A2,A3' && (await toastText(pg)).includes('已把「a4-portrait.pdf」下移'), (await order(pg)).join());
  // undoing an add removes its group
  await pg.setInputFiles('#file-input', [fx('b4.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 6);
  check('added file joins at the end', (await names()) === 'a4-landscape.pdf,a4-portrait.pdf,b4.pdf', await names());
  await pg.keyboard.press('Control+z');
  check('undoing the add removes its group', (await names()) === 'a4-landscape.pdf,a4-portrait.pdf' && (await pg.textContent('#status')).startsWith('共 2 份檔案'), await names());
  check('no page errors (file order)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Cold review 11/18 (P1 regressions): undo vs parked pages, focus on a file
// whose add was undone, editor undo of a rotation, a slider dragged while a
// file finishes loading, re-ticking a fully un-ticked first file, Space on a
// keyboard-focused checkbox.
async function stepOneUndoTest(browser, base) {
  // undoing a re-tick must not throw away what the parked page carried
  let pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 2);
  await cardAt(pg, 1).click();
  await pg.keyboard.press('r');
  await pg.click('#step1-tab');
  const tick = i => pg.locator('#groups .group').nth(0).locator('.tile').nth(i).locator('input');
  await tick(1).click(); // park B2 (turned)
  await tick(1).click(); // back
  await pg.keyboard.press('Control+z');
  await tick(1).click(); // back again
  const b2 = await pg.evaluate(() => window.__pdfTool.S.pages.find(p => p.index === 1));
  check('undo of a re-tick keeps the parked page (rotation survives)', b2 && b2.rot === 90, JSON.stringify(b2 && { rot: b2.rot }));
  check('no page errors (parked undo)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();

  // undoing an add hides that file: its pages must not be tickable any more
  for (const how of ['space', 'arrow']) {
    pg = await newPage(browser, base, 1);
    await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf')]);
    await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
    await pg.setInputFiles('#file-input', [fx('a4-landscape.pdf')]);
    await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
    const tile = (g, i) => pg.locator('#groups .group').nth(g).locator('.tile').nth(i);
    await tile(1, 0).click(); // focus B1
    await pg.keyboard.press('Control+z'); // undo adding B
    if (how === 'arrow') {
      await tile(0, 2).click();
      await pg.keyboard.press('ArrowRight');
      check('after undoing an add, ArrowRight stays in the visible files', await pg.evaluate(() => { const { S } = window.__pdfTool; return S.focus && S.order.includes(S.focus.split(':')[0]); }));
    }
    await pg.keyboard.press(' ');
    const o = (await order(pg)).join();
    check(`after undoing an add, ${how === 'space' ? 'Space' : 'ArrowRight + Space'} cannot tick the hidden file`, !/B/.test(o), o);
    await pg.close();
  }

  // the first file un-ticked entirely and ticked again goes back to its place
  pg = await newPage(browser, base, 1);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  await pg.locator('#groups .group').nth(0).locator('[data-all="0"]').click();
  await pg.locator('#groups .group').nth(0).locator('[data-all="1"]').click();
  check('re-ticking an emptied first file puts it back first', (await order(pg)).join() === 'A1,A2,A3,B1,B2', (await order(pg)).join());

  // Space toggles the page whose checkbox has the keyboard focus
  await pg.locator('#groups .group').nth(0).locator('.tile').nth(2).locator('input').focus();
  await pg.keyboard.press(' ');
  check('Space on a focused checkbox toggles that page', (await order(pg)).join() === 'A1,A2,B1,B2', (await order(pg)).join());
  check('no page errors (step 1 focus)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

async function undoRaceTest(browser, base) {
  // Ctrl+Z inside the editor that undoes a rotation redraws the page
  let pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
  await cardAt(pg, 0).click();
  await pg.keyboard.press('r');
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  await pg.keyboard.press('Control+z');
  const portrait = () => { const r = document.getElementById('ed-page').getBoundingClientRect(); return r.height > r.width; };
  await pg.waitForFunction(portrait, null, { timeout: 3000 }).catch(() => {});
  check('editor: undoing a rotation redraws the page upright', await pg.evaluate(portrait) && await pg.evaluate(() => !window.__pdfTool.S.pages[0].rot));
  await pg.keyboard.press('Escape');
  await pg.close();

  // a 白邊 drag still in progress when another file finishes loading
  pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
  await cardAt(pg, 0).click();
  const slide = (v, done) => pg.evaluate(([v, done]) => { const el = document.getElementById('adj-margin'); el.value = v; el.dispatchEvent(new Event('input')); if (done) el.dispatchEvent(new Event('change')); }, [v, done]);
  await slide(3, false);
  await pg.setInputFiles('#file-input', [fx('b4.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 4);
  await slide(6, true);
  const margins = () => pg.evaluate(() => window.__pdfTool.S.pages.map(p => p.margin || 0).join());
  check('a drag across a file load stays on the dragged page', (await margins()) === '6,0,0,0', await margins());
  await pg.keyboard.press('Control+z');
  check('and undo takes back only the drag, not the added file', (await margins()) === '3,0,0,0', await margins());

  // a file that starts and ends loading (and adds nothing) between two moves of a drag
  await slide(5, false);
  await pg.evaluate(() => { document.getElementById('adj-margin').value = 7; }); // the thumb has moved, its event is still to come
  await pg.setInputFiles('#file-input', { name: 'mid-drag.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x') });
  await pg.waitForSelector('#errors:not([hidden])');
  const slider = await pg.evaluate(() => { const el = document.getElementById('adj-margin'); return `${el.value} ${el.disabled ? 'off' : 'on'}`; });
  check('a file that fails to load leaves the slider being dragged where it is', slider === '7 on', slider);
  await slide(7, true);
  await pg.keyboard.press('Control+z');
  check('and the drag is still one undo step', (await margins()) === '3,0,0,0', await margins());
  check('no page errors (undo races)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// What the screen shows must match what
// is output (thumbnail cache, step-1 tiles of turned pages; the tick box is
// in pickerTest), and un-ticked work must not vanish without a warning.
async function polishTest(browser, base) {
  // #1 a thumbnail redrawn for a new rotation must not stay listed under its old key
  let pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
  await waitThumbs(pg);
  const drawn = i => pg.waitForFunction(i => { const c = document.querySelectorAll('#grid .card[data-uid] canvas')[i]; return c && c.style.visibility !== 'hidden'; }, i);
  await cardAt(pg, 0).click();
  await pg.click('#dup-btn'); // A1 copy at 1, selected
  await drawn(1);
  for (let k = 0; k < 2; k++) { await pg.keyboard.press('r'); await drawn(1); } // the copy turned 180°
  await cardAt(pg, 0).click();
  await pg.click('#dup-btn'); // A1 again: A1, new copy, turned copy
  await drawn(1);
  // dark pixels where the "A1" marker sits upright (top left) and turned 180° (bottom right)
  const marker = i => pg.evaluate(i => {
    const c = document.querySelectorAll('#grid .card[data-uid] canvas')[i], g = c.getContext('2d');
    const w = Math.round(c.width * 0.3), h = Math.round(c.height * 0.15);
    const dark = (x, y) => { const d = g.getImageData(x, y, w, h).data; let n = 0; for (let j = 0; j < d.length; j += 4) if (d[j] + d[j + 1] + d[j + 2] < 300) n++; return n; };
    return { tl: dark(0, 0), br: dark(c.width - w, c.height - h) };
  }, i);
  const turned = await marker(2), fresh = await marker(1);
  check('control: the turned copy shows its marker bottom right', turned.br > 0 && turned.tl === 0, JSON.stringify(turned));
  check('#1 a new copy gets upright pixels, not the turned copy\'s', fresh.tl > 0 && fresh.br === 0, JSON.stringify(fresh));
  check('no page errors (thumbnail cache)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();

  // #2 step 1 shows the source page as it is: shapes of a turned page (in
  // turned coordinates) are not drawn on the unturned thumbnail
  pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 2);
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', stroke: 'black', fill: 'red', width: '2' });
  await dragPts(pg, 30, 40, 120, 100);
  await pg.keyboard.press('Escape');
  const tile = pg.locator('#groups .group').nth(0).locator('.tile').nth(0);
  const tileShapes = () => tile.locator('svg > *').count();
  await pg.click('#step1-tab');
  check('control: an unturned page shows its shape in step 1', await tileShapes() === 1, await tileShapes());
  await pg.click('#step2-tab');
  await cardAt(pg, 0).click();
  await pg.keyboard.press('r');
  await pg.click('#step1-tab');
  const vb = (await tile.locator('svg').getAttribute('viewBox')).split(' ').map(Number);
  check('#2 step-1 tile of a turned page: no shapes on the unturned page', await tileShapes() === 0 && vb[2] > vb[3], `${await tileShapes()} shapes, viewBox ${vb}`);
  await tile.click();
  check('#2 and it agrees with the step-1 preview', await pg.locator('#pv-svg > *').count() === await tileShapes());
  // same for 縮放 (shapes are placed on the adjusted page): B2 gets a shape, then 縮放 −10%
  await pg.click('#step2-tab');
  await cardAt(pg, 1).dblclick();
  await editorReady(pg);
  await dragPts(pg, 30, 40, 120, 100);
  await pg.keyboard.press('Escape');
  const tile2 = pg.locator('#groups .group').nth(0).locator('.tile').nth(1);
  await cardAt(pg, 1).click();
  await pg.evaluate(() => { const e = document.getElementById('adj-zoom'); e.value = -10; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  await pg.click('#step1-tab');
  await tile2.click();
  check('#2 step-1 tile of a 縮放 page: no shapes, and the preview agrees', await tile2.locator('svg > *').count() === 0 && await pg.locator('#pv-svg > *').count() === 0, `${await tile2.locator('svg > *').count()} / ${await pg.locator('#pv-svg > *').count()}`);
  await pg.close();

  // #5 every page un-ticked: closing still warns, the parked pages carry the work
  pg = await newPage(browser, base, 1);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
  const leaving = () => pg.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
  await pg.locator('#groups .group').nth(0).locator('[data-all="0"]').click();
  check('#5 every page un-ticked: leaving still warns', await leaving());
  await pg.close();
}

// 圖片版 memory gate: three pages drawn first give the output size. Over the
// limit the download stops before anything is assembled, with a zh-TW
// suggestion; a failed estimate says so and leaves the tool usable.
async function rasterGateTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), fx('a4-landscape.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  await waitThumbs(pg);
  await pg.evaluate(() => {
    window.__creates = 0; // rasterize() starts by creating the output document
    const D = window.PDFLib.PDFDocument, o = D.create.bind(D);
    D.create = (...a) => { window.__creates++; return o(...a); };
  });
  let downloads = 0;
  pg.on('download', () => downloads++);
  const creates = () => pg.evaluate(() => window.__creates);
  // within the limit: downloads as usual; the estimate (3 of 5 pages drawn) is near the real size
  const est = await pg.evaluate(() => { const t = window.__pdfTool; return t.estimateRaster(t.snapshot(), 300, null); });
  const { file } = await download(pg, 'gate-300.pdf', 300);
  const size = fs.statSync(file).size;
  check('within the limit: the image version downloads', (await creates()) === 1 && downloads === 1, `${await creates()} assembled, ${downloads} downloads`);
  console.log(`  圖片版 estimate ${Math.round(est)} bytes vs real file ${size} bytes (5 pages, 300 dpi)`);
  check('estimate within 25% of the real file size', Math.abs(est - size) / size < 0.25, `${Math.round(est)} vs ${size}`);
  // over the limit
  const limit = await pg.evaluate(() => window.__pdfTool.rasterMaxBytes);
  await pg.evaluate(() => { window.__pdfTool.rasterMaxBytes = 1000; });
  const stopped = async dpi => {
    await pg.click('#download-btn');
    await pg.waitForSelector('#dl-dialog[open]');
    await pg.check(`#dl-dialog input[value="${dpi}"]`);
    await pg.click('#dl-ok');
    await pg.waitForSelector('#errors:not([hidden])');
    await pg.waitForFunction(() => !window.__pdfTool.S.busy);
    const t = await pg.textContent('#errors');
    await pg.click('#errors-close');
    return t;
  };
  let t = await stopped(600);
  check('over the limit at 600 dpi: stops, suggests 300 dpi', t.includes('太大') && t.includes('300 dpi'), t);
  t = await stopped(300);
  check('over the limit at 300 dpi: suggests fewer pages', t.includes('太大') && t.includes('減少頁數'), t);
  check('over the limit: nothing assembled, nothing downloaded', (await creates()) === 1 && downloads === 1, `${await creates()} assembled, ${downloads} downloads`);
  check('over the limit: the tool is ready again', (await pg.textContent('#download-btn')) === '下載 PDF' && !(await pg.isDisabled('#download-btn')));
  // the estimate itself fails (a page cannot be drawn)
  await pg.evaluate(limit => {
    const t = window.__pdfTool;
    t.rasterMaxBytes = limit;
    for (const s of t.S.sources.values()) s.doc.getPage = () => Promise.reject(new Error('test: page cannot be drawn'));
  }, limit);
  t = await stopped(300);
  check('estimate fails: zh-TW message, nothing assembled', t.includes('無法預估') && (await creates()) === 1 && downloads === 1, `${t} / ${await creates()} assembled`);
  await pg.evaluate(() => { for (const s of window.__pdfTool.S.sources.values()) delete s.doc.getPage; });
  await download(pg, 'gate-again.pdf', 300);
  check('after a failed estimate the tool still downloads', downloads === 2 && (await creates()) === 2);
  check('no page errors (raster gate)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Exam files are uneven: pages of different sizes, sparse pages around dense
// ones. The estimate weighs each page by its area; when the content still
// fools it (the samples are all sparse), a running total inside the image
// version stops it before the file is saved (save + Blob triple the memory).
async function rasterGateUnevenTest(browser, base) {
  const L = require('../../site/pdf/vendor/pdf-lib.min.js');
  const A4 = [595.28, 841.89], A3 = [841.89, 1190.55];
  const make = async specs => {
    const d = await L.PDFDocument.create();
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647; // repeatable
    for (const { size, dense } of specs) {
      const [w, h] = size, pg = d.addPage(size);
      pg.drawRectangle({ x: 10, y: 10, width: w - 20, height: h - 20, borderWidth: 1, borderColor: L.rgb(0.85, 0.85, 0.85) });
      if (dense) for (let i = 0; i < 4000; i++) pg.drawRectangle({ x: rnd() * w, y: rnd() * h, width: 4 + rnd() * 10, height: 4 + rnd() * 10, color: L.rgb(rnd(), rnd(), rnd()) });
    }
    return { name: 'uneven.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await d.save()) };
  };
  // page sizes: the sampled pages (first, middle, last) are A4, the rest A3
  let pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [await make([A4, A3, A3, A4, A3, A3, A4].map(size => ({ size })))]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 7);
  const est = await pg.evaluate(() => { const t = window.__pdfTool; return t.estimateRaster(t.snapshot(), 300, null); });
  const { file } = await download(pg, 'uneven-sizes.pdf', 300);
  const size = fs.statSync(file).size;
  console.log(`  圖片版 estimate ${Math.round(est)} bytes vs real file ${size} bytes (A4 samples, 4 A3 pages)`);
  check('estimate counts page sizes (A4 samples, A3 pages in between): within 25%', Math.abs(est - size) / size < 0.25, `${Math.round(est)} vs ${size}`);
  await pg.close();

  // content: sparse samples, dense pages in between; the limit sits above the estimate
  pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [await make([0, 1, 0, 1, 0].map(k => ({ size: A4, dense: !!k })))]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  const e2 = await pg.evaluate(() => { const t = window.__pdfTool; return t.estimateRaster(t.snapshot(), 300, null); });
  await pg.evaluate(limit => { window.__pdfTool.rasterMaxBytes = limit; }, e2 * 2);
  await pg.click('#download-btn');
  await pg.waitForSelector('#dl-dialog[open]');
  await pg.check('#dl-dialog input[value="300"]');
  const outcome = await Promise.race([
    pg.waitForEvent('download', { timeout: 60000 }).then(() => 'downloaded'),
    pg.waitForSelector('#errors:not([hidden])', { timeout: 60000 }).then(() => 'stopped'),
    pg.click('#dl-ok').then(() => new Promise(() => {})),
  ]);
  const t = outcome === 'stopped' ? await pg.textContent('#errors') : '';
  check('fooled estimate: the running total stops the image version before saving', outcome === 'stopped' && t.includes('已超過') && t.includes('減少頁數'), `${outcome}; ${t}`);
  check('no page errors (uneven)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// 紙張大小 in the download dialog: original and image version both put each
// page on the chosen paper (orientation per page), scaled to fit, centred;
// shapes come along. The dialog resets to 原始大小 each time.
async function paperTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  // US Letter, portrait and landscape: not the √2 shape of A/B paper, so on B4
  // they sit well off the edge (oy ≈ 44 pt on L1, ox ≈ 44 pt on L2)
  const L = require('../../site/pdf/vendor/pdf-lib.min.js');
  const letter = await L.PDFDocument.create();
  for (const [w, h] of [[612, 792], [792, 612]]) letter.addPage([w, h]).drawRectangle({ x: 10, y: 10, width: w - 20, height: h - 20, borderWidth: 1, borderColor: L.rgb(0.85, 0.85, 0.85) });
  const file = f => ({ name: f, mimeType: 'application/pdf', buffer: fs.readFileSync(fx(f)) }); // paths and buffers cannot be mixed
  await pg.setInputFiles('#file-input', [file('a4-portrait.pdf'), file('a4-landscape.pdf'), file('b4.pdf'),
    { name: 'letter.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await letter.save()) }]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 8);
  await waitThumbs(pg);
  await cardAt(pg, 5).dblclick(); // C1 (ISO B4)
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', stroke: 'black', fill: 'red', width: '2' });
  await dragPts(pg, 100, 200, 300, 320);
  // small boxes near the edge the centring moves them away from: a box drawn
  // at offset 0 would miss its probe
  await pg.keyboard.press('PageDown'); await editorReady(pg);
  await dragPts(pg, 100, 20, 200, 60); // L1
  await pg.keyboard.press('PageDown'); await editorReady(pg);
  await dragPts(pg, 20, 100, 60, 200); // L2
  await pg.keyboard.press('Escape');
  const shape = (await shapesOf(pg, 5))[0];
  const dl = async (name, dpi, paperName) => {
    await pg.click('#download-btn');
    await pg.waitForSelector('#dl-dialog[open]');
    check(`${name}: dialog opens on 原始大小`, await pg.inputValue('#dl-paper') === '');
    if (dpi) await pg.check(`#dl-dialog input[value="${dpi}"]`);
    await pg.selectOption('#dl-paper', paperName);
    const [d] = await Promise.all([pg.waitForEvent('download', { timeout: 120000 }), pg.click('#dl-ok')]);
    const file = path.join(OUT, name);
    await d.saveAs(file);
    return { file, suggested: d.suggestedFilename() };
  };
  const B4 = [257 * 72 / 25.4, 364 * 72 / 25.4], A4 = [595.28, 841.89];
  const { file: vec, suggested } = await dl('paper-a4.pdf', 0, 'A4');
  check('file name says the paper', suggested === 'a4-portrait-合併-A4.pdf', suggested);
  const vdoc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(vec)), verbosity: 0 }).promise;
  const sizes = [];
  for (let n = 1; n <= vdoc.numPages; n++) { const v = (await vdoc.getPage(n)).getViewport({ scale: 1 }); sizes.push(`${Math.round(v.width)}x${Math.round(v.height)}`); }
  check('A4: every page A4, portrait or landscape like the page', sizes.join() === '595x842,595x842,595x842,842x595,842x595,595x842,595x842,842x595', sizes.join());
  const { file: img } = await dl('paper-b4-300.pdf', 300, 'B4');
  const idoc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(img)), verbosity: 0 }).promise;
  const ip = await idoc.getPage(6), iv = ip.getViewport({ scale: 1 });
  check('image B4: JIS size', near(iv.width, B4[0], 0.1) && near(iv.height, B4[1], 0.1), `${iv.width}x${iv.height}`);
  // where a page lands on the paper, worked out here — not with the tool's own paperFit
  const onB4 = (w, h) => {
    const D = w > h ? [B4[1], B4[0]] : [B4[0], B4[1]], s = Math.min(D[0] / w, D[1] / h);
    return { D, s, ox: (D[0] - w * s) / 2, oy: (D[1] - h * s) / 2 };
  };
  const fit = onB4(708.66, 1000.63), f1 = onB4(612, 792), f2 = onB4(792, 612);
  check('samples sit well off the paper edge (oy on L1, ox on L2)', f1.oy > 30 && f2.ox > 30, `${f1.oy} / ${f2.ox}`);
  const cx = fit.ox + fit.s * (shape.x1 + shape.x2) / 2, cy = fit.oy + fit.s * (shape.y1 + shape.y2) / 2;
  const kit = pdfkitColors(img, [{ page: 6, x: cx / B4[0], y: cy / B4[1] }, { page: 6, x: (fit.ox + fit.s * (shape.x2 + 30)) / B4[0], y: cy / B4[1] },
    { page: 7, x: (f1.ox + f1.s * 150) / f1.D[0], y: (f1.oy + f1.s * 40) / f1.D[1] },
    { page: 8, x: (f2.ox + f2.s * 40) / f2.D[0], y: (f2.oy + f2.s * 150) / f2.D[1] }]);
  if (kit) {
    check('image B4: the box scaled and centred with its page', close(kit[0].rgb, RGB.red), kit[0].rgb);
    check('image B4: nothing red beside it', !close(kit[1].rgb, RGB.red, 40), kit[1].rgb);
    check('image B4: a Letter page centred top to bottom (box where oy puts it)', close(kit[2].rgb, RGB.red), kit[2].rgb);
    check('image B4: a landscape Letter page centred side to side (box where ox puts it)', close(kit[3].rgb, RGB.red), kit[3].rgb);
  }
  check('no page errors (paper)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Encrypted files → zh-TW message, tool keeps working
async function errorsTest(browser, base) {
  const pg = await newPage(browser, base);
  const file = f => ({ name: f, mimeType: 'application/pdf', buffer: fs.readFileSync(fx(f)) });
  await pg.setInputFiles('#file-input', [file('encrypted-user.pdf'), file('encrypted-owner-only.pdf'), file('a4-portrait.pdf'),
    { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('just some text') }]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 3);
  await pg.waitForSelector('#errors:not([hidden])');
  const t = await pg.textContent('#errors');
  check('user-password message', t.includes('encrypted-user.pdf：不支援有密碼保護的 PDF（需要開啟密碼）'), t);
  check('owner-only message', t.includes('encrypted-owner-only.pdf：不支援有密碼保護的 PDF（這個檔案設了權限密碼）'), t);
  check('not-a-PDF message', t.includes('notes.pdf：不是 PDF 檔'), t);
  const { suggested } = await download(pg, 'after-errors.pdf');
  // undo of an add removes exactly that file's pages
  await pg.setInputFiles('#file-input', [fx('b4.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 4);
  await pg.keyboard.press('Control+z');
  check('undo add file', (await order(pg)).join() === 'A1,A2,A3' && (await toastText(pg)).includes('加入 b4.pdf'), (await order(pg)).join());
  // a duplicate's shapes are its own: no undo in between (undo restores
  // deep copies, which would hide a shared array)
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  await dragPts(pg, 50, 50, 150, 120);
  await pg.keyboard.press('Escape');
  await cardAt(pg, 0).click();
  await pg.click('#dup-btn');
  await cardAt(pg, 1).dblclick();
  await editorReady(pg);
  await dragPts(pg, 200, 200, 300, 300);
  await pg.keyboard.press('Escape');
  const counts = await pg.evaluate(() => window.__pdfTool.S.pages.slice(0, 2).map(p => p.shapes.length).join());
  check('shapes added to a duplicate stay off the original', counts === '1,2', counts);
  check('tool still works after errors', suggested === 'a4-portrait-整理.pdf', suggested);
  check('no page errors (errors)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// A PDF dropped anywhere is added, never opened by the browser
async function dropGuardTest(browser, base) {
  const pg = await newPage(browser, base);
  const b64 = fs.readFileSync(fx('b4.pdf')).toString('base64');
  const r = await pg.evaluate(b64 => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'dropped.pdf', { type: 'application/pdf' }));
    const fire = (type, el) => { const e = new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }); el.dispatchEvent(e); return e.defaultPrevented; };
    const target = document.getElementById('toolbar'); // not the drop zone
    fire('dragenter', target);
    const overlay = !document.getElementById('drop-overlay').hidden;
    return { over: fire('dragover', target), overlay, drop: fire('drop', target) };
  }, b64);
  check('dragover default prevented anywhere', r.over);
  check('drop overlay shown while dragging', r.overlay);
  check('drop default prevented anywhere', r.drop);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 1);
  check('dropped file added', true);
  await pg.close();
}

// Non-embedded CJK font renders (needs vendored cmaps)
async function cjkTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('cjk-nonembedded.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 1);
  await waitThumbs(pg);
  const dark = await pg.evaluate(() => {
    const c = document.querySelector('#grid .card[data-uid] canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 200) n++;
    return n;
  });
  check('non-embedded CJK text renders in the thumbnail', dark > 50, `${dark} dark px`);
  // annotations are not carried into the output, so the preview must not show
  // them either: leaks.pdf p1 has a solid black stamp at (300,700)-(400,720)
  await pg.setInputFiles('#file-input', [fx('leaks.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 5);
  await waitThumbs(pg);
  const stampDark = await pg.evaluate(() => {
    const c = document.querySelectorAll('#grid .card[data-uid] canvas')[1];
    const k = c.width / 595.28;
    const d = c.getContext('2d').getImageData(Math.round(310 * k), Math.round(125 * k), Math.max(1, Math.round(80 * k)), Math.max(1, Math.round(14 * k))).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 150) n++;
    return n;
  });
  check('annotations are not drawn in the preview (output drops them)', stampDark === 0, `${stampDark} dark px in the stamp area`);
  await pg.close();
}

// The first files on an empty page: their loading card is on screen from the
// moment it appears until it goes, whichever step is open, and when nothing
// could be added the start screen comes back.
async function firstAddTest(browser, base) {
  const png = fs.readFileSync(IMG('small-300x200.png'));
  const file = (name, mimeType, buffer) => ({ name, mimeType, buffer });
  for (const [label, files, stages, pages] of [
    ['pictures', [file('1.png', 'image/png', png), file('2.png', 'image/png', png)], ['轉換圖片 1/2', '轉換圖片 2/2'], 2],
    ['PDF', [file('b4.pdf', 'application/pdf', fs.readFileSync(fx('b4.pdf')))], ['讀取檔案…'], 1],
  ]) {
    const pg = await newPage(browser, base, 1);
    await pg.evaluate(() => {
      const shown = el => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
      window.__look = () => {
        const card = document.querySelector('.card.loading');
        return { card: shown(card), bar: shown(card?.querySelector('progress')), stage: card && card.querySelector('.stage').textContent, start: shown(document.getElementById('empty')) };
      };
      // every change of the page while a card is up, not only the moments held below
      window.__seen = [];
      new MutationObserver(() => { if (document.querySelector('.card.loading')) window.__seen.push(window.__look()); }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      // hold every picture before it is scaled, and every PDF before it is read
      const hold = (on, key) => { const real = on[key]; on[key] = async function (...a) { await new Promise(r => { window.__go = r; }); return real.apply(this, a); }; };
      hold(window, 'createImageBitmap');
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () { if (this.type === 'application/pdf') await new Promise(r => { window.__go = r; }); return read.call(this); };
    });
    check(`first ${label}: control, the start screen is up before`, (await pg.evaluate(() => window.__look())).start);
    await pg.setInputFiles('#file-input', files);
    for (const [i, stage] of stages.entries()) {
      await until(() => pg.evaluate(() => !!window.__go));
      const look = await pg.evaluate(() => window.__look());
      check(`first ${label}: the loading card is on screen (${stage})`, look.card && look.bar && look.stage === stage && !look.start, JSON.stringify(look));
      if (i === 0) {
        await pg.click('#step2-tab');
        const two = await pg.evaluate(() => window.__look());
        check(`first ${label}: the loading card comes along to step 2`, two.card && two.stage === stage && !two.start, JSON.stringify(two));
        const on = await pg.evaluate(() => ['delete-btn', 'dup-btn', 'rotate-btn', 'adjust-btn', 'edit-btn', 'undo-btn', 'download-btn', 'adj-zoom', 'adj-margin', 'adj-reset'].filter(id => !document.getElementById(id).disabled).join());
        check(`first ${label}: nothing that needs a page can be pressed yet`, on === '', on);
        await pg.click('#step1-tab');
        const one = await pg.evaluate(() => window.__look());
        check(`first ${label}: and back to step 1`, one.card && one.stage === stage && !one.start, JSON.stringify(one));
      }
      await pg.evaluate(() => { const go = window.__go; window.__go = null; go(); });
    }
    check(`first ${label}: added`, await until(() => pg.evaluate(n => window.__pdfTool.S.pages.length === n && !document.querySelector('.card.loading'), pages)));
    const seen = await pg.evaluate(() => window.__seen);
    const hidden = seen.filter(l => !l.card || l.start);
    check(`first ${label}: the card was on screen all the way`, seen.length > 0 && !hidden.length, `${hidden.length} of ${seen.length}, first: ${JSON.stringify(hidden[0])}`);
    check(`no page errors (first ${label})`, pg.errors.length === 0, pg.errors.join(' | '));
    await pg.close();
  }
  for (const [label, name, mimeType, message] of [['PDF', 'bad.pdf', 'application/pdf', 'bad.pdf：不是 PDF 檔'], ['picture', 'bad.jpg', 'image/jpeg', 'bad.jpg：無法讀取這張圖片']]) {
    const pg = await newPage(browser, base, 1);
    await pg.setInputFiles('#file-input', file(name, mimeType, Buffer.from('x')));
    check(`first ${label} fails: reported`, await until(() => pg.isVisible('#errors')) && (await pg.textContent('#errors')).includes(message), await pg.textContent('#errors'));
    check(`first ${label} fails: the start screen comes back`, await pg.isVisible('#empty') && !(await pg.isVisible('#picker')) && await pg.locator('.card.loading').count() === 0);
    await pg.close();
  }
}

// Big uploads: the pdf-lib parse runs in the worker (never on the page's
// thread), and the loading card shows stages with a progress bar.
async function uploadProgressTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.evaluate(() => {
    window.__mainLoads = 0;
    const L = window.PDFLib.PDFDocument;
    const orig = L.load.bind(L);
    L.load = (...a) => { window.__mainLoads++; return orig(...a); };
    window.__stages = new Set();
    window.__bars = 0;
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('.card.loading')) {
        window.__stages.add(el.querySelector('.stage').textContent.replace(/\d+\/\d+/, 'n/N'));
        if (el.querySelector('progress')) window.__bars++;
      }
    }).observe(document.getElementById('grid'), { subtree: true, childList: true, characterData: true });
  });
  await pg.setInputFiles('#file-input', [fx('big-150.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 150, null, { timeout: 30000 });
  const r = await pg.evaluate(() => ({ loads: window.__mainLoads, stages: [...window.__stages], bars: window.__bars }));
  check('upload check does not parse on the page thread', r.loads === 0, r.loads);
  check('loading card shows the stages', ['檢查檔案…', '準備頁面 n/N'].every(t => r.stages.includes(t)), r.stages.join(' | '));
  check('loading card has a progress bar', r.bars > 0, r.bars);
  check('no loading card left behind', await pg.locator('.card.loading').count() === 0);
  // the download is assembled in the worker too
  const { suggested } = await download(pg, 'big-original.pdf');
  check('download assembled off the page thread', suggested === 'big-150-整理.pdf' && await pg.evaluate(() => window.__mainLoads) === 0, suggested);
  await pg.close();
}

// Worker script missing → visible load-failure banner
async function loadFailureTest(browser, base) {
  const pg = await browser.newPage();
  await pg.route('**/vendor/pdf.worker.min.js', r => r.fulfill({ status: 404, body: '' }));
  await pg.goto(base);
  await pg.waitForSelector('#load-failed:not([hidden])', { timeout: 8000 }).catch(() => {});
  check('load-failure banner when worker is missing', await pg.isVisible('#load-failed'));
  await pg.close();
  const pg2 = await browser.newPage();
  await pg2.route('**/pdf-worker.js', r => r.fulfill({ status: 404, body: '' }));
  await pg2.goto(base);
  await pg2.waitForSelector('#load-failed:not([hidden])', { timeout: 8000 }).catch(() => {});
  check('load-failure banner when the pdf-lib worker is missing', await pg2.isVisible('#load-failed'));
  await pg2.close();
}

// 圖片版 (image version): one image per page at the chosen dpi, page size =
// what the preview showed (rotation applied), shapes burned into the pixels,
// no text and nothing else carried over. The default stays the vector output.
async function rasterTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-landscape.pdf'), fx('odd.pdf'), fx('leaks.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 11);
  // B1: white borderless box over its "B1" marker (40..110, 40..90 display pt);
  // D1 (/Rotate 90): a red box
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', fill: 'white', stroke: null });
  await dragPts(pg, 30, 40, 120, 100);
  await pg.keyboard.press('PageDown'); await pg.keyboard.press('PageDown');
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', stroke: 'black', fill: 'red', width: '2' });
  await dragPts(pg, 100, 150, 300, 260);
  const d1 = await curPage(pg);
  await pg.keyboard.press('Escape');

  // the dialog opens with 原始 selected
  await pg.click('#download-btn');
  check('download dialog defaults to the original', await pg.isChecked('#dl-dialog input[value="0"]'));
  await pg.click('#dl-dialog button[value="cancel"]');

  const { file: vec } = await download(pg, 'raster-vector.pdf');
  const vdoc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(vec)), verbosity: 0 }).promise;
  check('original output keeps text', (await (await vdoc.getPage(1)).getTextContent()).items.length > 0);

  for (const dpi of [300, 600]) {
    const t0 = Date.now();
    const { file, suggested } = await download(pg, `raster-${dpi}.pdf`, dpi, 120000);
    const ms = Date.now() - t0;
    check(`${dpi} dpi file name`, suggested === `a4-landscape-合併-圖片${dpi}dpi.pdf`, suggested);
    const bytes = new Uint8Array(fs.readFileSync(file));
    const doc = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    check(`${dpi} dpi page count`, doc.numPages === 11, doc.numPages);
    const S = await pg.evaluate(() => window.__pdfTool.S.pages.map(p => [p.w, p.h]));
    let text = 0, okSize = true, okImg = true;
    for (let n = 1; n <= doc.numPages; n++) {
      const p = await doc.getPage(n);
      const [w, h] = S[n - 1];
      if (p.rotate !== 0 || Math.abs(p.view[2] - w) > 0.5 || Math.abs(p.view[3] - h) > 0.5) okSize = false;
      text += (await p.getTextContent()).items.length;
      const ol = await p.getOperatorList();
      const k = ol.fnArray.indexOf(pdfjs.OPS.paintImageXObject);
      if (k < 0) { okImg = false; continue; }
      const id = ol.argsArray[k][0];
      const im = await new Promise(r => p.objs.get(id, r));
      if (Math.abs(im.width - Math.round(w / 72 * dpi)) > 2 || Math.abs(im.height - Math.round(h / 72 * dpi)) > 2) okImg = false;
    }
    check(`${dpi} dpi: page sizes = preview sizes, no rotation left`, okSize);
    check(`${dpi} dpi: one image per page at ${dpi} dpi`, okImg);
    check(`${dpi} dpi: no text left in the file`, text === 0, text);
    const lib = await (require('../../site/pdf/vendor/pdf-lib.min.js')).PDFDocument.load(bytes);
    const P = require('../../site/pdf/vendor/pdf-lib.min.js');
    const raw = lib.context.enumerateIndirectObjects().map(([, o]) => (o instanceof P.PDFRawStream ? o.dict.toString() : o.toString())).join('\n');
    const kinds = lib.context.enumerateIndirectObjects().map(([, o]) => (o instanceof P.PDFRawStream ? String(o.dict.get(P.PDFName.of('Subtype')) || 'content') : String(o.get && o.get(P.PDFName.of('Type'))))).sort();
    check(`${dpi} dpi: nothing but pages, images and their content`, !/SECRET_|\/Subtype \/(Link|Widget|Stamp|Form)|PieceInfo/.test(raw) && kinds.every(k => /^(\/Image|content|\/Page|\/Pages|\/Catalog|undefined)$/.test(k)), [...new Set(kinds)].join());
    const sizeKB = Math.round(bytes.length / 1024);
    console.log(`  ${dpi} dpi: 11 pages in ${ms} ms, ${sizeKB} KB`);
    // PDFKit: the white box hides B1's marker; D1's red box is where the preview had it
    const kit = pdfkitColors(file, [
      { page: 1, x: 55 / 841.89, y: 70 / 595.28 }, // inside the white box, where "B1" was
      { page: 3, x: 200 / d1.w, y: 205 / d1.h },    // inside the red box
      { page: 3, x: 200 / d1.w, y: 290 / d1.h },    // below it
    ]);
    if (kit) {
      check(`${dpi} dpi: covered text is gone from the pixels`, close(kit[0].rgb, RGB.white, 20), kit[0].rgb);
      check(`${dpi} dpi: shape burned in where previewed`, close(kit[1].rgb, RGB.red), kit[1].rgb);
      check(`${dpi} dpi: nothing red outside the shape`, !close(kit[2].rgb, RGB.red, 40), kit[2].rgb);
    }
  }
  // positive control: in the original output the covered marker is still text
  const vkit = pdfkitColors(vec, [{ page: 1, x: 47 / 841.89, y: 70 / 595.28 }]);
  if (vkit) console.log(`  (original output keeps B1 under the white box as text: ${(await (await vdoc.getPage(1)).getTextContent()).items.map(t => t.str).join('')})`);
  check('no page errors (raster)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// 150 pages: thumbnails are lazy and scrolling stays smooth
async function bigScrollTest(browser, base) {
  for (const step of [1, 2]) await bigScroll(browser, base, step);
}
async function bigScroll(browser, base, step) {
  const pg = await newPage(browser, base, step);
  const view = step === 1 ? '#groups' : '#grid';
  const t0 = Date.now();
  await pg.setInputFiles('#file-input', [fx('big-150.pdf')]);
  await pg.waitForFunction(() => window.__pdfTool.S.pages.length === 150, null, { timeout: 30000 });
  const loadMs = Date.now() - t0;
  await pg.waitForTimeout(1500);
  const drawnBefore = await pg.evaluate(v => [...document.querySelectorAll(v + ' canvas')].filter(c => c.style.visibility !== 'hidden').length, view);
  await pg.evaluate(() => {
    window.__frames = [];
    let last = performance.now();
    (function f(t) { window.__frames.push(t - last); last = t; if (window.__frames.length < 100000) requestAnimationFrame(f); })(last);
  });
  for (let i = 0; i < 60; i++) { await pg.mouse.wheel(0, 400); await pg.waitForTimeout(50); }
  await pg.waitForTimeout(1500);
  const stats = await pg.evaluate(() => {
    const f = window.__frames.slice(2).sort((a, b) => a - b);
    return { frames: f.length, p50: f[Math.floor(f.length * 0.5)], p95: f[Math.floor(f.length * 0.95)], max: f[f.length - 1], over50: f.filter(x => x > 50).length };
  });
  const drawnAfter = await pg.evaluate(v => [...document.querySelectorAll(v + ' canvas')].filter(c => c.style.visibility !== 'hidden').length, view);
  console.log(`  step ${step}, 150 pages: load ${loadMs} ms; thumbnails drawn before scroll ${drawnBefore}/150, after ${drawnAfter}/150; frame ms p50 ${stats.p50.toFixed(1)} p95 ${stats.p95.toFixed(1)} max ${stats.max.toFixed(1)}, ${stats.over50} frames > 50 ms of ${stats.frames}`);
  check(`step ${step}: thumbnails are lazy (not all drawn up front)`, drawnBefore < 60, drawnBefore);
  check(`step ${step}: scrolling draws more thumbnails`, drawnAfter > drawnBefore, `${drawnBefore} → ${drawnAfter}`);
  // a loose bound so a busy machine does not flake; the real numbers are logged above
  check(`step ${step}: scroll p95 frame < 100 ms`, stats.p95 < 100, stats.p95);
  fs.writeFileSync(path.join(OUT, `scroll-stats-step${step}.json`), JSON.stringify({ loadMs, drawnBefore, drawnAfter, ...stats, cpus: os.cpus().length }, null, 2));
  await pg.close();
}

// ---------------------------------------------------------------------------
// Pictures (圖片): every picture becomes one A4 page of a PDF made on upload.
// Test card pictures: stored top-left red, top-right green, bottom-left blue,
// bottom-right yellow (make-fixtures.js), so a turned copy shows which way.
// ---------------------------------------------------------------------------
const IMG = f => path.join(FIX, 'images', f);
const PL = require('../../site/pdf/vendor/pdf-lib.min.js');
const CARD = { red: [230, 30, 30], green: [30, 170, 60], blue: [40, 80, 230], yellow: [250, 210, 20] };
// EXIF orientation → colours of the upright picture's top-left, top-right,
// bottom-left, bottom-right (worked out from the EXIF spec's eight cases)
const UPRIGHT = {
  1: ['red', 'green', 'blue', 'yellow'], 2: ['green', 'red', 'yellow', 'blue'], 3: ['yellow', 'blue', 'green', 'red'], 4: ['blue', 'yellow', 'red', 'green'],
  5: ['red', 'blue', 'green', 'yellow'], 6: ['blue', 'red', 'yellow', 'green'], 7: ['yellow', 'green', 'blue', 'red'], 8: ['green', 'yellow', 'red', 'blue'],
};
// where the 120×80 card sits on the A4 page, mm: [x1, y1, x2, y2]. Landscape
// (orientations 1–4): 190 mm wide. Portrait (5–8) would be 285 mm tall, so it
// is shrunk to 277 and centred.
const BOX_LANDSCAPE = [10, 10, 200, 136.667], BOX_PORTRAIT = [12.667, 10, 197.333, 287];
const cornersOf = ([x1, y1, x2, y2], inset = 8) => [[x1 + inset, y1 + inset], [x2 - inset, y1 + inset], [x1 + inset, y2 - inset], [x2 - inset, y2 - inset]];
const mmOf = pt => pt * 25.4 / 72;

// colours of S.pages[index] as pdf.js draws it (A4 at 2 px per pt), at points given in mm from the page's top left
async function samplePage(pg, index, ptsMm) {
  return pg.evaluate(async ({ index, pts }) => {
    const { S, renderPage } = window.__pdfTool;
    const p = S.pages[index];
    const page = await S.sources.get(p.src).doc.getPage(p.index + 1);
    const cv = document.createElement('canvas');
    await renderPage(page, { rot: 0 }, 2, cv);
    const k = 2 * 72 / 25.4, g = cv.getContext('2d');
    return pts.map(([x, y]) => Array.from(g.getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data.slice(0, 3)));
  }, { index, pts: ptsMm });
}
const sourceBytes = (pg, n = 0) => pg.evaluate(n => {
  const b = [...window.__pdfTool.S.sources.values()][n].bytes;
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return btoa(s);
}, n).then(b64 => new Uint8Array(Buffer.from(b64, 'base64')));
// every object of a PDF as text (object streams opened), to search for a key
async function objectsText(bytes) {
  const doc = await PL.PDFDocument.load(bytes);
  return doc.context.enumerateIndirectObjects().map(([, o]) => (o.dict ? o.dict.toString() : o.toString())).join('\n');
}
// per page: the picture's box (mm: width, height, x, top), the pixel size it was
// kept at, and right = where the picture's own left-to-right points on the page
async function pictureBoxes(pdfjs, bytes) {
  const doc = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
  const OPS = Object.fromEntries(Object.entries(pdfjs.OPS).map(([k, v]) => [v, k]));
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const ol = await page.getOperatorList();
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [], found = [];
    const mul = (m, k) => [m[0] * k[0] + m[1] * k[2], m[0] * k[1] + m[1] * k[3], m[2] * k[0] + m[3] * k[2], m[2] * k[1] + m[3] * k[3], m[4] * k[0] + m[5] * k[2] + k[4], m[4] * k[1] + m[5] * k[3] + k[5]];
    for (let i = 0; i < ol.fnArray.length; i++) {
      const op = OPS[ol.fnArray[i]];
      if (op === 'save') stack.push(ctm);
      else if (op === 'restore') ctm = stack.pop();
      else if (op === 'transform') ctm = mul(ol.argsArray[i], ctm);
      else if (op === 'paintImageXObject') {
        const im = await new Promise(r => page.objs.get(ol.argsArray[i][0], r));
        const [a, b, c, d, e, f] = ctm, w = Math.abs(a) + Math.abs(c), h = Math.abs(b) + Math.abs(d); // multiples of 90°
        const zero = v => Math.abs(v) < 1e-3;
        const right = zero(b) && zero(c) ? (a > 0 && d > 0 ? 'right' : a < 0 && d < 0 ? 'left' : 'mirrored') : zero(a) && zero(d) ? (b < 0 && c > 0 ? 'down' : b > 0 && c < 0 ? 'up' : 'mirrored') : 'skewed';
        found.push({ mm: [mmOf(w), mmOf(h), mmOf(e + Math.min(0, a) + Math.min(0, c)), mmOf(page.view[3] - (f + Math.min(0, b) + Math.min(0, d)) - h)], px: [im.width, im.height], right });
      }
    }
    const vp = page.getViewport({ scale: 1 }); // as shown: /Rotate applied
    out.push({ size: [mmOf(vp.width), mmOf(vp.height)], images: found });
  }
  return out;
}
// colours of page n of a downloaded file as pdf.js draws it here (so on any
// system), at points given in mm from the page's top left
async function fileColors(pdfjs, file, n, ptsMm) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
  const page = await doc.getPage(n), viewport = page.getViewport({ scale: 2 }), k = 2 * 72 / 25.4;
  const { canvas, context } = doc.canvasFactory.create(Math.round(viewport.width), Math.round(viewport.height));
  await page.render({ canvas, viewport }).promise;
  return ptsMm.map(([x, y]) => Array.from(context.getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data.slice(0, 3)));
}
const areColors = (rgbs, names) => names.every((n, i) => close(rgbs[i], CARD[n] || RGB[n], 40));
const waitPages = (pg, n) => pg.waitForFunction(n => window.__pdfTool.S.pages.length === n, n, { timeout: 60000 });
const heicWorkers = pg => pg.workers().filter(w => w.url().endsWith('/heic-worker.js')).length;
const errorsText = pg => pg.textContent('#errors');
const idx = (names, n) => names.indexOf(n);

// Sizes, kept pixels, white background, no location, orientation of a big photo
async function pictureLayoutTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  const files = ['photo-4032x3024.jpg', 'tall-4000x6000.png', 'small-300x200.png', 'photo-4032x3024-exif6.jpg', 'alpha.png', 'gps.jpg'];
  await pg.setInputFiles('#file-input', files.map(IMG));
  await waitPages(pg, 6);
  check('six pictures are one group of six pages', await pg.evaluate(() => window.__pdfTool.S.order.length) === 1 && await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].name) === '圖片（6 張）');
  const names = await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].fileNames);
  const bytes = await sourceBytes(pg);
  const boxes = await pictureBoxes(pdfjs, bytes);
  const near1 = (a, b, e) => a.every((v, i) => Math.abs(v - b[i]) <= e);
  // [file, expected mm box (width, height, x, top), expected kept pixels]
  for (const [f, mm, px] of [
    ['photo-4032x3024.jpg', [190, 142.5, 10, 10], [2992, 2244]],
    ['tall-4000x6000.png', [184.667, 277, 12.667, 10], [2181, 3272]],
    ['small-300x200.png', [190, 126.667, 10, 10], [300, 200]],
    ['photo-4032x3024-exif6.jpg', [190, 253.333, 10, 10], [2244, 2992]],
  ]) {
    const b = boxes[idx(names, f)];
    check(`${f}: A4 page, one picture`, b && near1(b.size, [210, 297], 0.1) && b.images.length === 1, JSON.stringify(b));
    check(`${f}: placed ${mm.join(' × ')}`, b && b.images[0] && near1(b.images[0].mm, mm, 0.05), b && b.images[0] && b.images[0].mm.map(v => v.toFixed(3)).join(' '));
    check(`${f}: kept at ${px.join('×')} pixels`, b && b.images[0] && near1(b.images[0].px, px, 1), b && b.images[0] && b.images[0].px.join('×'));
  }
  // the big photo stored sideways (orientation 6) is shown upright: blue, red / yellow, green
  const big = idx(names, 'photo-4032x3024-exif6.jpg');
  const bigColors = await samplePage(pg, big, cornersOf([10, 10, 200, 263.333]));
  check('big photo with orientation 6 is upright after the resize', ['blue', 'red', 'yellow', 'green'].every((c, i) => close(bigColors[i], CARD[c], 30)), JSON.stringify(bigColors));

  // transparency: flattened onto white, and no soft mask left in the file
  const alpha = idx(names, 'alpha.png');
  const alphaPng = fs.readFileSync(IMG('alpha.png'));
  const rawAlpha = require('zlib').inflateSync(Buffer.concat((() => { const parts = []; let o = 8; while (o < alphaPng.length) { const len = alphaPng.readUInt32BE(o), type = alphaPng.toString('latin1', o + 4, o + 8); if (type === 'IDAT') parts.push(alphaPng.subarray(o + 8, o + 8 + len)); o += 12 + len; } return parts; })()));
  check('control: alpha.png is RGBA and has transparent and half-transparent pixels', alphaPng[25] === 6 && rawAlpha.includes(0) && rawAlpha.includes(128), `colour type ${alphaPng[25]}`);
  const embedded = await PL.PDFDocument.create();
  await embedded.embedPng(new Uint8Array(alphaPng));
  check('control: embedding the PNG as it is leaves a /SMask', /\/SMask/.test(await objectsText(await embedded.save())));
  check('picture group: no /SMask anywhere', !/\/SMask/.test(await objectsText(bytes)));
  const [clear, half, solid] = await samplePage(pg, alpha, [[160, 30], [160, 110], [30, 30]]); // top-right: transparent, bottom-right: half, top-left: red
  check('transparent part is white', close(clear, [255, 255, 255], 12), clear);
  check('half-transparent part is blended with white', close(half, [252, 232, 137], 30), half);
  check('opaque part keeps its colour', close(solid, CARD.red, 30), solid);

  // location: the made-up GPS block is in the picture, and nowhere in the output
  const gpsIn = fs.readFileSync(IMG('gps.jpg'));
  const lat = Buffer.alloc(24);
  [[25, 1], [1, 1], [5933, 100]].forEach(([n, d], i) => { lat.writeUInt32BE(n, i * 8); lat.writeUInt32BE(d, i * 8 + 4); });
  check('control: the sample has the GPS marker, the latitude and an Exif block', gpsIn.includes('ZCTEST-GPS-25N01-121E33') && gpsIn.includes(lat) && gpsIn.includes('Exif'));
  const latestDl = await download(pg, 'pictures-original.pdf');
  const out = fs.readFileSync(latestDl.file);
  for (const [label, buf] of [['source PDF', Buffer.from(bytes)], ['downloaded PDF', out]]) {
    check(`${label}: no GPS marker, no latitude, no Exif`, !buf.includes('ZCTEST-GPS') && !buf.includes(lat) && !buf.includes('Exif'));
  }
  check('downloaded PDF: no /SMask either', !/\/SMask/.test(await objectsText(new Uint8Array(out))));
  check('download name from the first picture', latestDl.suggested === `${names[0].replace(/\.[^.]+$/, '')}-整理.pdf`, latestDl.suggested);
  check('no page errors (picture layout)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// EXIF orientation 1–8, as JPEG and as HEIC (ImageIO writes the HEIC rotation
// boxes); a HEIC with nothing to turn; the HEIC decoder is fetched only when needed
async function pictureOrientationTest(browser, base) {
  const pg = await newPage(browser, base);
  const heicRequests = [];
  pg.on('request', r => { if (/heic|libheif/i.test(r.url())) heicRequests.push(r.url().split('/').pop()); });
  const jpgs = [1, 2, 3, 4, 5, 6, 7, 8].map(o => `exif-${o}.jpg`);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), ...jpgs.map(IMG)]);
  await waitPages(pg, 3 + 8);
  check('a PDF and JPG pictures: the HEIC decoder is not requested', heicRequests.length === 0, heicRequests.join());
  const early = pg.requested.filter(f => /heic|libheif/i.test(f));
  check('nor while the page loads (control: the other scripts were seen)', early.length === 0 && pg.requested.includes('app.js') && pg.requested.includes('pdf-worker.js'), early.join() || pg.requested.join());
  const check8 = async (label, first) => {
    for (let o = 1; o <= 8; o++) {
      const box = o <= 4 ? BOX_LANDSCAPE : BOX_PORTRAIT;
      const colors = await samplePage(pg, first + o - 1, cornersOf(box));
      check(`${label} orientation ${o} is upright`, UPRIGHT[o].every((c, i) => close(colors[i], CARD[c], 30)), `${JSON.stringify(colors)} want ${UPRIGHT[o].join()}`);
    }
  };
  await check8('JPEG', 3);
  await pg.setInputFiles('#file-input', [1, 2, 3, 4, 5, 6, 7, 8].map(o => IMG(`heic-${o}.heic`)).concat(IMG('heic-plain.heic')));
  await waitPages(pg, 3 + 8 + 9);
  check('HEIC pictures fetch the decoder', ['heic-worker.js', 'libheif.js', 'libheif.wasm'].every(f => heicRequests.includes(f)), heicRequests.join());
  const heicSource = await pg.evaluate(() => [...window.__pdfTool.S.sources.values()].map(s => s.fileNames && s.fileNames.join()));
  check('HEIC pictures are a group, ordered by name', heicSource[2] === 'heic-1.heic,heic-2.heic,heic-3.heic,heic-4.heic,heic-5.heic,heic-6.heic,heic-7.heic,heic-8.heic,heic-plain.heic', heicSource[2]);
  await check8('HEIC', 3 + 8);
  const plain = await samplePage(pg, 3 + 8 + 8, cornersOf(BOX_LANDSCAPE));
  check('HEIC without a rotation box is left as it is', UPRIGHT[1].every((c, i) => close(plain[i], CARD[c], 30)), JSON.stringify(plain));
  check('no page errors (orientation)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// Order, grouping, undo and every place a picture group shows a name
async function pictureGroupTest(browser, base) {
  const pg = await newPage(browser, base, 1);
  const png = fs.readFileSync(IMG('small-300x200.png'));
  const pic = name => ({ name, mimeType: 'image/png', buffer: png });
  // what the loading card shows while it works
  await pg.evaluate(() => {
    window.__seen = new Set();
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('.card.loading')) window.__seen.add(el.querySelector('.src').textContent + ' | ' + el.querySelector('.stage').textContent.replace(/\d+\/(\d+)/, 'n/$1'));
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  // the PDF is listed in the middle of the pictures: it still comes first
  await pg.setInputFiles('#file-input', [pic('IMG_10.png'), pic('img_1.png'), { name: 'a4-portrait.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(fx('a4-portrait.pdf')) }, pic('IMG_2.png'), pic('ABCDEFGHIJKLMNOPQRST.png')]);
  await waitPages(pg, 3 + 4);
  const seen = await pg.evaluate(() => [...window.__seen]);
  check('loading card shows 圖片（4 張） and 轉換圖片 n/4', seen.includes('圖片（4 張） | 轉換圖片 n/4'), seen.join(' ; '));
  const srcs = () => pg.evaluate(() => window.__pdfTool.S.order.map(id => { const s = window.__pdfTool.S.sources.get(id); return [s.name, s.fileNames && s.fileNames.join()]; }));
  const st = await srcs();
  check('PDF first, the pictures after it as one group', st.length === 2 && st[0][0] === 'a4-portrait.pdf' && st[1][0] === '圖片（4 張）', JSON.stringify(st));
  check('pictures sorted by name: numbers by value, case ignored', st[1][1] === 'ABCDEFGHIJKLMNOPQRST.png,img_1.png,IMG_2.png,IMG_10.png', st[1][1]);
  // step 1
  const picId = await pg.evaluate(() => window.__pdfTool.S.order[1]);
  const grp = pg.locator(`#groups .group[data-src="${picId}"]`);
  const tile = i => grp.locator('.tile').nth(i);
  check('step 1 tick label: 第 N 張 for a picture, 第 N 頁 for a PDF page', await tile(1).locator('.tick span').textContent() === '第 2 張' && await pg.locator('#groups .group').nth(0).locator('.tick span').nth(1).textContent() === '第 2 頁', await tile(1).locator('.tick span').textContent());
  const gcount = [await grp.locator('.gcount').textContent(), await pg.locator('#groups .group').nth(0).locator('.gcount').textContent()];
  check('step 1 group count: 張 for pictures, 頁 for a PDF', gcount[0] === '已選 4 / 4 張' && gcount[1] === '已選 3 / 3 頁', gcount.join());
  check('step 1 group name', await grp.locator('.gname').textContent() === '圖片（4 張）');
  check('step 1 group tooltip names the first picture', await grp.locator('.gname').getAttribute('title') === '圖片（4 張），第一張 ABCDEFGHIJKLMNOPQRST.png', await grp.locator('.gname').getAttribute('title'));
  check('a PDF group tooltip is just its name', await pg.locator('#groups .group').nth(0).locator('.gname').getAttribute('title') === 'a4-portrait.pdf');
  await tile(1).click();
  check('step 1 preview label is the file name', await pg.textContent('#pv-label') === 'img_1.png', await pg.textContent('#pv-label'));
  await tile(1).locator('input').click();
  check('un-ticked: preview label adds （未選）', await pg.textContent('#pv-label') === 'img_1.png（未選）', await pg.textContent('#pv-label'));
  await pg.keyboard.press('Control+z');
  check('single tick: undo label is 不選 <file name>', await toastText(pg) === '已復原：不選 img_1.png', await toastText(pg));
  await tile(0).click();
  await tile(2).locator('input').click({ modifiers: ['Shift'] });
  await pg.keyboard.press('Control+z');
  check('range: undo label counts pictures', await toastText(pg) === '已復原：不選 圖片（4 張） 第 1～3 張', await toastText(pg));
  await grp.locator('[data-all="0"]').click();
  await pg.keyboard.press('Control+z');
  check('全不選: undo label', await toastText(pg) === '已復原：全不選 圖片（4 張）', await toastText(pg));
  await grp.locator('[data-move="-1"]').click();
  check('moving the group: toast uses its name', (await toastText(pg)).includes('已把「圖片（4 張）」上移'), await toastText(pg));
  await pg.keyboard.press('Control+z');
  // step 2
  await pg.click('#step2-tab');
  check('step 2 thumbnail: file name without extension, cut to 14 characters', await cardAt(pg, 3).locator('.src').textContent() === 'ABCDEF…NOPQRST', await cardAt(pg, 3).locator('.src').textContent());
  check('step 2 thumbnail: no 第 N 頁', await cardAt(pg, 4).locator('.src').textContent() === 'img_1' && await cardAt(pg, 5).locator('.src').textContent() === 'IMG_2');
  check('step 2 thumbnail tooltip: the full file name', await cardAt(pg, 3).getAttribute('title') === 'ABCDEFGHIJKLMNOPQRST.png', await cardAt(pg, 3).getAttribute('title'));
  check('a PDF page keeps its label and tooltip', await cardAt(pg, 0).locator('.src').textContent() === 'a4-portrait · 第 1 頁' && await cardAt(pg, 0).getAttribute('title') === 'a4-portrait.pdf 第 1 頁');
  await cardAt(pg, 5).click();
  await pg.waitForFunction(() => document.getElementById('pv-label').textContent.includes('IMG_2'));
  check('step 2 preview label: 第 k 頁 · <file name>', await pg.textContent('#pv-label') === '第 6 頁 · IMG_2.png', await pg.textContent('#pv-label'));
  check('download after a PDF is named after the PDF', (await download(pg, 'names-1.pdf')).suggested === 'a4-portrait-合併.pdf');
  await pg.click('#step1-tab');
  await grp.locator('[data-move="-1"]').click();
  await pg.click('#step2-tab');
  check('download starting with a picture is named after it', (await download(pg, 'names-2.pdf')).suggested === 'ABCDEFGHIJKLMNOPQRST-合併.pdf');
  check('no page errors (picture group)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();

  // adding a batch is one undo step
  const pg2 = await newPage(browser, base);
  await pg2.setInputFiles('#file-input', [pic('b.png'), pic('a.png')]);
  await waitPages(pg2, 2);
  await pg2.keyboard.press('Control+z');
  check('one Ctrl+Z removes the whole picture group', await pg2.evaluate(() => window.__pdfTool.S.order.length + window.__pdfTool.S.pages.length) === 0);
  check('undo label of the add: 加入 圖片（2 張）', await toastText(pg2) === '已復原：加入 圖片（2 張）', await toastText(pg2));
  check('no page errors (picture undo)', pg2.errors.length === 0, pg2.errors.join(' | '));
  await pg2.close();
}

// What each kind of file does (PDF, picture, HEIC, anything else), and the file picker's accept list
const TINY = {
  webp: 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==',
  gif: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  bmp: 'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAA/wAAAA==',
};
async function pictureKindsTest(browser, base) {
  const pg = await newPage(browser, base);
  check('file picker accepts PDF, the picture types and HEIC', await pg.getAttribute('#file-input', 'accept') === 'application/pdf,.pdf,image/jpeg,image/png,image/webp,image/gif,image/bmp,.jpg,.jpeg,.png,.webp,.gif,.bmp,.heic,.heif');
  const png = fs.readFileSync(IMG('small-300x200.png'));
  const f = (name, mimeType, buffer) => ({ name, mimeType, buffer });
  const ok = Buffer.from(TINY.bmp, 'base64');
  await pg.setInputFiles('#file-input', [
    f('PHOTO.PNG', '', png),                                  // upper case extension
    f('noextension', 'image/png', png),                       // no extension: the type decides
    f('tiny.webp', 'image/webp', Buffer.from(TINY.webp, 'base64')),
    f('tiny.gif', 'image/gif', Buffer.from(TINY.gif, 'base64')),
    f('tiny.bmp', 'image/bmp', ok),
    f('broken.jpg', 'image/jpeg', Buffer.from('this is not a picture')),
    f('notes.txt', 'text/plain', Buffer.from('text')),
    f('photo.avif', 'image/avif', Buffer.from('x')),
    f('drawing.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    f('scan.tiff', 'image/tiff', Buffer.from('x')),
    f('noextension-nothing', '', Buffer.from('x')),
  ]);
  await waitPages(pg, 5);
  await pg.waitForSelector('#errors:not([hidden])');
  const t = await errorsText(pg);
  const other = n => `${n}：不是 PDF，也不是支援的圖片（JPG、PNG、HEIC 等）`;
  for (const n of ['notes.txt', 'photo.avif', 'drawing.svg', 'scan.tiff', 'noextension-nothing']) check(`${n}: not a PDF, not a supported picture`, t.includes(other(n)), t);
  check('a picture the browser cannot read: its own message', t.includes('broken.jpg：無法讀取這張圖片（可以把檔案交給提供這個工具的人看看）'), t);
  check('the other pictures of the batch were added', await pg.evaluate(() => window.__pdfTool.S.pages.length) === 5 && await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].name) === '圖片（5 張）');
  check('the group lists exactly the readable files', await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].fileNames.sort().join()) === 'PHOTO.PNG,noextension,tiny.bmp,tiny.gif,tiny.webp', await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].fileNames.join()));
  check('no page errors (kinds)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
  // a file with nothing readable adds no group
  const pg2 = await newPage(browser, base);
  await pg2.setInputFiles('#file-input', [f('a.jpg', 'image/jpeg', Buffer.from('x')), f('b.png', 'image/png', Buffer.from('y'))]);
  await pg2.waitForSelector('#errors:not([hidden])');
  await pg2.waitForFunction(() => !document.querySelector('.card.loading'));
  const t2 = await errorsText(pg2);
  check('only unreadable pictures: both reported, no group, no loading card left', t2.includes('a.jpg：無法讀取這張圖片') && t2.includes('b.png：無法讀取這張圖片') && await pg2.evaluate(() => window.__pdfTool.S.order.length) === 0, t2);
  await pg2.close();
  // .jfif is a JPEG, with the browser's type for it or without one
  const pg3 = await newPage(browser, base);
  await pg3.evaluate(b64 => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'one.jfif', { type: 'image/jpeg' }));
    dt.items.add(new File([bytes], 'two.jfif'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, fs.readFileSync(IMG('exif-1.jpg')).toString('base64'));
  await pg3.waitForSelector('.card.loading, .card[data-uid], #errors:not([hidden])', { timeout: 10000 }).catch(() => {});
  await pg3.waitForFunction(() => !document.querySelector('.card.loading'), null, { timeout: 10000 }).catch(() => {});
  const jfif = await pg3.evaluate(() => [...window.__pdfTool.S.sources.values()].map(s => s.fileNames.join() + ' ' + window.__pdfTool.S.pages.length).join());
  check('dropped .jfif files become pages', jfif === 'one.jfif,two.jfif 2' && !(await pg3.isVisible('#errors')), jfif + ' ' + await errorsText(pg3));
  await pg3.close();
}

// The decoder breaks off half way through a picture: inside the timer it decodes
// in, so nothing comes back to the code that asked. `decode` is what the first
// worker's decoder does instead; the workers after it get the real one.
async function breakDecoder(pg, decode) {
  let served = 0;
  const lib = fs.readFileSync(path.join(__dirname, '../../site/pdf/vendor/heic/libheif.js'), 'utf8');
  await pg.route('**/vendor/heic/libheif.js', r => (served++ ? r.continue() : r.fulfill({ contentType: 'text/javascript', body: `${lib}\n;{ const make = libheif; libheif = o => Object.assign(make(o), { heif_js_decode_image2: ${decode} }); }` })));
}
async function pictureHeicBreakTest(browser, base) {
  const unreadable = n => `${n}：無法讀取這張圖片（可以把檔案交給提供這個工具的人看看）`;
  const read = f => fs.readFileSync(IMG(f));
  const settled = pg => until(() => pg.evaluate(() => !document.querySelector('.card.loading')), 15000);
  const names = pg => pg.evaluate(() => [...window.__pdfTool.S.sources.values()].map(s => s.fileNames.join()).join(' / '));
  const pg = await newPage(browser, base);
  const logged = [];
  pg.on('console', m => { if (m.type() === 'error') logged.push(m.text()); });
  await breakDecoder(pg, "() => { throw new Error('broke off half way'); }");
  await pg.setInputFiles('#file-input', [
    { name: 'heic-1.heic', mimeType: 'image/heic', buffer: read('heic-1.heic') }, { name: 'heic-6.heic', mimeType: 'image/heic', buffer: read('heic-6.heic') },
    { name: 'small-300x200.png', mimeType: 'image/png', buffer: read('small-300x200.png') }, { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('text') },
  ]);
  check('HEIC decoder breaks off: the batch ends, no loading card left', await settled(pg), await pg.evaluate(() => document.querySelector('.card.loading .stage')?.textContent));
  await until(() => pg.isVisible('#errors'), 2000);
  const t = await errorsText(pg);
  check('HEIC decoder breaks off: the file it was decoding is reported, and only that one', t.includes(unreadable('heic-1.heic')) && !t.includes('heic-6.heic') && !t.includes('small-300x200.png'), t);
  check('HEIC decoder breaks off: another file of the same drop still gets its message', t.includes('notes.txt：不是 PDF，也不是支援的圖片'), t);
  check('HEIC decoder breaks off: the reason is logged', logged.some(l => l.includes('heic-1.heic') && l.includes('broke off half way')), logged.join(' | '));
  check('HEIC decoder breaks off: the other pictures of the batch are added, HEIC too', await names(pg) === 'heic-6.heic,small-300x200.png', await names(pg));
  await pg.setInputFiles('#file-input', IMG('heic-plain.heic'));
  await settled(pg);
  check('HEIC decoder breaks off: a HEIC file added later is converted', (await names(pg)).endsWith(' / heic-plain.heic'), await names(pg));
  check('HEIC decoder breaks off: no worker left running', await until(() => heicWorkers(pg) === 0, 3000), heicWorkers(pg));
  await pg.close();

  // Two batches in the decoder when it breaks off: it sends two errors, both
  // before the page can end it. The first one ends it, and heic-6 goes straight
  // to a new worker (its bytes are at hand, so that happens before the second
  // error arrives), which has to be left alone.
  const pg2 = await newPage(browser, base);
  await breakDecoder(pg2, "() => new Promise((_, no) => { (self.held ||= []).push(no); if (self.held.length === 2) for (const no of self.held) no(new Error('broke off')); })");
  await pg2.evaluate(b64 => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer, real = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () { return this.name === 'heic-6.heic' ? Promise.resolve(bytes) : real.call(this); };
  }, read('heic-6.heic').toString('base64'));
  await pg2.setInputFiles('#file-input', [IMG('heic-1.heic'), IMG('heic-6.heic')]);
  await pg2.setInputFiles('#file-input', IMG('heic-2.heic'));
  check('HEIC decoder breaks off under two batches: both end', await settled(pg2));
  const t2 = await errorsText(pg2);
  check('HEIC decoder breaks off under two batches: its second error leaves the new worker alone', await names(pg2) === 'heic-6.heic' && !t2.includes('heic-6.heic'), `${await names(pg2)}; ${t2}`);
  check('HEIC decoder breaks off under two batches: no worker left running', await until(() => heicWorkers(pg2) === 0, 3000), heicWorkers(pg2));
  await pg2.close();
}

// The HEIC decoder cannot load, or the file is damaged: that file is reported, the rest still works
async function pictureHeicFailureTest(browser, base) {
  for (const [label, route] of [['the decoder script is missing', '**/vendor/heic/libheif.js'], ['the decoder wasm is missing', '**/vendor/heic/libheif.wasm'], ['the HEIC worker is missing', '**/heic-worker.js']]) {
    const pg = await newPage(browser, base);
    await pg.route(route, r => r.fulfill({ status: 404, body: '' }));
    await pg.setInputFiles('#file-input', [IMG('heic-plain.heic'), IMG('heic-1.heic'), IMG('small-300x200.png')]);
    await pg.waitForSelector('#errors:not([hidden])', { timeout: 30000 });
    await pg.waitForFunction(() => !document.querySelector('.card.loading'), null, { timeout: 30000 });
    const t = await errorsText(pg);
    const msg = n => `${n}：無法讀取這張圖片（可以把檔案交給提供這個工具的人看看）`;
    check(`${label}: each HEIC file is reported`, t.includes(msg('heic-plain.heic')) && t.includes(msg('heic-1.heic')), t);
    check(`${label}: the PNG in the same batch is added`, await pg.evaluate(() => window.__pdfTool.S.pages.length) === 1 && await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].fileNames.join()) === 'small-300x200.png');
    check(`${label}: no 工具載入失敗 banner`, !(await pg.isVisible('#load-failed')));
    check(`${label}: the tool still works`, (await download(pg, 'after-heic-failure.pdf')).suggested === 'small-300x200-整理.pdf');
    await pg.close();
  }
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [IMG('broken.heic'), IMG('heic-plain.heic'), IMG('small-300x200.png')]);
  await waitPages(pg, 2);
  await pg.waitForSelector('#errors:not([hidden])');
  const t = await errorsText(pg);
  check('a damaged HEIC: its own message', t.includes('broken.heic：無法讀取這張圖片（可以把檔案交給提供這個工具的人看看）') && !t.includes('heic-plain.heic'), t);
  check('a damaged HEIC: the others of the batch are added', await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].fileNames.join()) === 'heic-plain.heic,small-300x200.png');
  check('no page errors (damaged HEIC)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// The HEIC decoder's worker is closed after a batch (its memory comes back),
// started again by the next one, and never closed under a batch still using it
async function pictureHeicWorkerTest(browser, base) {
  const pages = (pg, n) => until(() => pg.evaluate(n => window.__pdfTool.S.pages.length === n, n), 15000);
  const pg = await newPage(browser, base);
  let started = 0;
  pg.on('worker', w => { if (w.url().endsWith('/heic-worker.js')) started++; });
  await pg.setInputFiles('#file-input', [IMG('heic-1.heic'), IMG('heic-6.heic')]);
  check('HEIC batch 1 is converted', await pages(pg, 2));
  check('control: a HEIC worker was started', started === 1, started);
  check('HEIC worker is closed after the batch', await until(() => heicWorkers(pg) === 0, 3000), heicWorkers(pg));
  await pg.setInputFiles('#file-input', IMG('heic-6.heic'));
  check('HEIC batch 2 is converted after the worker was closed', await pages(pg, 3));
  if (await pg.evaluate(() => window.__pdfTool.S.pages.length) === 3) {
    const c = await samplePage(pg, 2, cornersOf(BOX_PORTRAIT));
    check('HEIC batch 2 is upright', UPRIGHT[6].every((n, i) => close(c[i], CARD[n], 30)), JSON.stringify(c));
  }
  check('no page errors (HEIC worker)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();

  // Two batches at once. The worker's answers are held back so that the first
  // batch always ends while the second one is still waiting for its decode.
  const pg2 = await newPage(browser, base);
  const script = fs.readFileSync(path.join(__dirname, '../../site/pdf/heic-worker.js'), 'utf8');
  await pg2.route('**/heic-worker.js', r => r.fulfill({ contentType: 'text/javascript', body: `const post = self.postMessage.bind(self), hold = [1000, 2500]; self.postMessage = (m, t) => setTimeout(() => post(m, t), hold.shift() || 0);\n${script}` }));
  await pg2.setInputFiles('#file-input', IMG('heic-1.heic'));
  await pg2.setInputFiles('#file-input', IMG('heic-6.heic'));
  check('control: both HEIC batches are being converted at once', await pg2.locator('.card.loading').count() === 2);
  check('two HEIC batches at once: both are converted', await pages(pg2, 2), await pg2.evaluate(() => window.__pdfTool.S.pages.length));
  check('two HEIC batches at once: nothing reported as unreadable', !(await pg2.isVisible('#errors')), await errorsText(pg2));
  check('two HEIC batches at once: the worker is closed after the last', await until(() => heicWorkers(pg2) === 0, 3000), heicWorkers(pg2));
  await pg2.close();

  // A batch without HEIC ends while another one is between its two HEIC files
  // (the first is decoded and held there, the second not yet sent).
  const pg3 = await newPage(browser, base);
  await pg3.evaluate(() => {
    const real = window.createImageBitmap;
    window.createImageBitmap = async (src, ...rest) => {
      if (src instanceof ImageData && !window.__go) await new Promise(r => { window.__go = r; }); // ImageData: what a HEIC decodes to
      return real(src, ...rest);
    };
  });
  await pg3.setInputFiles('#file-input', [IMG('heic-1.heic'), IMG('heic-6.heic')]);
  check('control: the HEIC batch is held after its first file', await until(() => pg3.evaluate(() => !!window.__go), 15000));
  await pg3.setInputFiles('#file-input', IMG('small-300x200.png'));
  check('control: the batch without HEIC ends meanwhile', await pages(pg3, 1));
  check('a batch without HEIC leaves the HEIC worker alone', heicWorkers(pg3) === 1, heicWorkers(pg3));
  await pg3.evaluate(() => window.__go());
  check('the held HEIC batch is converted', await pages(pg3, 3));
  const fetched = pg3.requested.filter(f => f === 'heic-worker.js').length;
  check('the HEIC decoder was requested once', fetched === 1, fetched);
  check('the HEIC worker is closed after its batch', await until(() => heicWorkers(pg3) === 0, 3000), heicWorkers(pg3));
  await pg3.close();
}

// Pictures through both downloads: one turned with a box on it, a box in the
// empty strip of another; the original and the 300 dpi version
async function pictureFlowTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', ['photo-4032x3024.jpg', 'small-300x200.png', 'tall-4000x6000.png'].map(IMG));
  await waitPages(pg, 3);
  // page 2 (the small picture): a box on its red quarter, then turned right; page 1 gets a red box in the empty strip below the picture
  const hm = x => x / 25.4 * 72;
  await cardAt(pg, 1).dblclick();
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', fill: 'black', stroke: null });
  await dragPts(pg, hm(40), hm(30), hm(70), hm(55));
  await pg.keyboard.press('Escape');
  await cardAt(pg, 1).click();
  await pg.keyboard.press('r');
  await cardAt(pg, 0).dblclick();
  await editorReady(pg);
  await setStyle(pg, { tool: 'rect', fill: 'red', stroke: null });
  await dragPts(pg, 100, 500, 300, 600);
  await pg.keyboard.press('Escape');
  for (const dpi of [0, 300]) {
    const { file, suggested } = await download(pg, `pictures-flow-${dpi}.pdf`, dpi, 60000);
    const label = dpi ? '300 dpi' : 'original';
    check(`${label}: no error box`, !(await pg.isVisible('#errors')), await errorsText(pg));
    check(`${label}: file name`, suggested === `photo-4032x3024-整理${dpi ? '-圖片300dpi' : ''}.pdf`, suggested);
    const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
    check(`${label}: three pages`, doc.numPages === 3, doc.numPages);
    const sizes = [];
    for (let n = 1; n <= 3; n++) { const vp = (await doc.getPage(n)).getViewport({ scale: 1 }); sizes.push([mmOf(vp.width), mmOf(vp.height)].map(v => Math.round(v))); }
    check(`${label}: A4 portrait, the turned page too`, JSON.stringify(sizes) === JSON.stringify([[210, 297], [210, 297], [210, 297]]), JSON.stringify(sizes));
    // PDFKit (macOS) draws the file: picture corners and the box, where the preview puts them
    const frac = (page, x, y) => ({ page, x: x / 210, y: y / 297 });
    // the turned picture's place; the box, drawn at 40,30–70,55 mm, is now at 131.7,53.7–168.2,97.5
    const turned = [12.667, 10, 197.333, 287];
    const boxes = await pictureBoxes(pdfjs, new Uint8Array(fs.readFileSync(file)));
    if (dpi) {
      const c = await fileColors(pdfjs, file, 2, [...cornersOf(turned), [11, 100], [199, 100], [150, 75], [125, 75], [180, 75], [150, 45], [150, 110]]);
      check('300 dpi: page 2 turned right (pdf.js): blue, red / yellow, green, white beside it', areColors(c, [...TURNED[90], 'white', 'white']), JSON.stringify(c.slice(0, 6)));
      check('300 dpi: page 2 box on the red quarter (pdf.js)', areColors(c.slice(6), ['black', 'red', 'red', 'red', 'red']), JSON.stringify(c.slice(6)));
    } else {
      check('original: page 2 picture turned right, read from its matrix', boxes[1].images[0]?.right === 'down', JSON.stringify(boxes[1]));
    }
    const kit = pdfkitColors(file, [
      frac(1, 14, 14), frac(1, 196, 14), frac(1, 14, 148), frac(1, 196, 148),   // photo: red, green / blue, yellow
      { page: 1, x: 200 / 595.28, y: 550 / 841.89 }, { page: 1, x: 400 / 595.28, y: 550 / 841.89 }, // box (display pt), beside it
      ...cornersOf(turned).map(([x, y]) => frac(2, x, y)),                       // turned: blue, red / yellow, green
      frac(3, 17, 14), frac(3, 193, 14), frac(3, 17, 283), frac(3, 193, 283),   // tall: red, green / blue, yellow
      frac(2, 150, 75), frac(2, 125, 75), frac(2, 180, 75), frac(2, 150, 45), frac(2, 150, 110), // the box, then left, right, above and below it
      frac(2, 11, 100), frac(2, 199, 100),                                       // beside the turned picture; inside the unturned one
    ]);
    if (kit) {
      const want = [CARD.red, CARD.green, CARD.blue, CARD.yellow];
      check(`${label}: page 1 picture corners`, want.every((c, i) => close(kit[i].rgb, c, 40)), JSON.stringify(kit.slice(0, 4).map(k => k.rgb)));
      check(`${label}: page 1 box where it was drawn`, close(kit[4].rgb, RGB.red) && !close(kit[5].rgb, RGB.red, 40), JSON.stringify([kit[4].rgb, kit[5].rgb]));
      check(`${label}: page 2 turned right on its paper: blue, red / yellow, green`, TURNED[90].every((c, i) => close(kit[6 + i].rgb, CARD[c], 40)), JSON.stringify(kit.slice(6, 10).map(k => k.rgb)));
      check(`${label}: page 2 box still on the red quarter`, close(kit[14].rgb, RGB.black) && kit.slice(15, 19).every(k => close(k.rgb, CARD.red, 40)), JSON.stringify(kit.slice(14, 19).map(k => k.rgb)));
      check(`${label}: page 2 white beside the turned picture`, kit.slice(19, 21).every(k => close(k.rgb, RGB.white, 12)), JSON.stringify(kit.slice(19, 21).map(k => k.rgb)));
      check(`${label}: page 3 picture corners`, want.every((c, i) => close(kit[10 + i].rgb, c, 40)), JSON.stringify(kit.slice(10, 14).map(k => k.rgb)));
    }
    if (dpi) {
      check('300 dpi: one image per page, sized for 300 dpi', boxes.every(b => b.images.length === 1 && Math.abs(b.images[0].px[0] - 2480) <= 2), JSON.stringify(boxes.map(b => b.images.map(im => im.px)))); // 210 mm at 300 dpi
    } else {
      check('original: one picture per page, the turned one laid out again', boxes.every(b => b.images.length === 1) && [184.667, 277, 12.667, 10].every((v, i) => Math.abs(v - boxes[1].images[0].mm[i]) <= 0.05), JSON.stringify(boxes));
      check('original: the photo keeps the pixels a turn would need', [2992, 2244].every((v, i) => Math.abs(v - boxes[0].images[0].px[i]) <= 1), JSON.stringify(boxes[0].images[0].px));
    }
  }
  check('no page errors (picture flow)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// ---- 向右轉 on a picture page: the picture turns on its upright paper ----
// colours at the picture's top left, top right, bottom left, bottom right after each turn
const TURNED = { 0: ['red', 'green', 'blue', 'yellow'], 90: ['blue', 'red', 'yellow', 'green'], 180: ['yellow', 'blue', 'green', 'red'], 270: ['green', 'yellow', 'red', 'blue'] };
// where tall-4000x6000.png then sits, mm: [x1, y1, x2, y2]
const TALL = { 0: [12.667, 10, 197.333, 287], 90: [10, 10, 200, 136.667], 180: [12.667, 10, 197.333, 287], 270: [10, 10, 200, 136.667] };
// What the tool itself drew into `sel` (no page is rendered here): the colour
// names a tenth inside the box's four corners, then 3 mm outside and 3 mm
// inside the middle of each side
function screenColors(pg, sel, [x1, y1, x2, y2]) {
  const dx = (x2 - x1) / 10, dy = (y2 - y1) / 10, mx = (x1 + x2) / 2 + 8, my = (y1 + y2) / 2 + 8;
  const at = [[x1 + dx, y1 + dy], [x2 - dx, y1 + dy], [x1 + dx, y2 - dy], [x2 - dx, y2 - dy],
    [mx, y1 - 3], [x2 + 3, my], [mx, y2 + 3], [x1 - 3, my], [mx, y1 + 3], [x2 - 3, my], [mx, y2 - 3], [x1 + 3, my]];
  return pg.evaluate(({ sel, at, card }) => {
    const cv = document.querySelector(sel);
    if (!cv || !cv.width || cv.style.visibility === 'hidden') return ['nothing drawn'];
    const g = cv.getContext('2d');
    return at.map(([x, y]) => {
      const c = Array.from(g.getImageData(Math.round(x / 210 * cv.width), Math.round(y / 297 * cv.height), 1, 1).data.slice(0, 3));
      return (Object.entries({ ...card, white: [255, 255, 255] }).find(([, v]) => v.every((n, i) => Math.abs(n - c[i]) <= 40)) || [c.join('/')])[0];
    });
  }, { sel, at, card: CARD });
}
// waits for the screen to show the picture in this place and turn; returns the last look
async function shows(pg, sel, box, turn) {
  let c, ok = false;
  for (const end = Date.now() + 5000; !ok && Date.now() < end;) {
    c = await screenColors(pg, sel, box);
    ok = c.length === 12 && TURNED[turn].every((n, i) => c[i] === n) && c.slice(4, 8).every(n => n === 'white') && c.slice(8).every(n => n !== 'white');
    if (!ok) await pg.waitForTimeout(50);
  }
  return { ok, detail: c.join() };
}
const cardCanvas = i => `#grid .card[data-uid]:nth-child(${i + 1}) canvas`;
const pageState = (pg, i) => pg.evaluate(i => { const p = window.__pdfTool.S.pages[i]; return p && { w: p.w, h: p.h, rot: p.rot || 0, rotate: p.rotate, shapes: p.shapes }; }, i);
const uprightA4 = p => near(p.w, 595.28) && near(p.h, 841.89) && p.rot === 0 && p.rotate === 0;
const ptOf = v => v / 25.4 * 72;
// put one shape on S.pages[i], corners in mm
const putShape = (pg, i, box, id = 't1') => pg.evaluate(({ i, b, id }) => { window.__pdfTool.S.pages[i].shapes.push({ id, type: 'rect', x1: b[0], y1: b[1], x2: b[2], y2: b[3], fill: 'black', stroke: null, width: 2 }); window.__pdfTool.render(); }, { i, b: box.map(ptOf), id });
const shapeMm = async (pg, i) => { const s = (await pageState(pg, i)).shapes[0]; return s && [s.x1, s.y1, s.x2, s.y2].map(mmOf); };
const sameMm = (a, b, tol = 0.05) => !!a && a.every((v, i) => Math.abs(v - b[i]) <= tol);
const mmText = a => a && a.map(v => v.toFixed(3)).join(' ');
// From here on every page about to be drawn waits until letGo() (for good with
// `open`), so what happens during a drawing happens in a fixed order.
const holdDraws = pg => pg.evaluate(() => {
  window.__held = [];
  window.__open = false;
  for (const { doc } of window.__pdfTool.S.sources.values()) {
    const get = doc.getPage.bind(doc);
    doc.getPage = async n => { if (!window.__open) await new Promise(r => window.__held.push(r)); return get(n); };
  }
});
const letGo = (pg, open = false) => pg.evaluate(open => { window.__open = open; for (const go of window.__held.splice(0)) go(); }, open);
const drawsHeld = (pg, n) => pg.waitForFunction(n => window.__held.length >= n, n, { timeout: 5000 }).then(() => true, () => false);
const slide = (pg, id, v) => pg.evaluate(([id, v]) => { const e = document.getElementById(id); e.value = v; for (const t of ['input', 'change']) e.dispatchEvent(new Event(t, { bubbles: true })); }, [id, v]);
const THREE = ['photo-4032x3024.jpg', 'small-300x200.png', 'tall-4000x6000.png'];

// 向右轉 with 白邊 or 縮放, in the preview and downloaded (mm; worked out by hand).
// The photo turned once is 10–200 across and 10–263.333 down, blue at its top
// left and yellow below. 白邊 5% covers 10.5 mm at the sides, 14.85 mm at top and
// bottom. 縮放 +10% makes the picture 0.5–209.5 across, −3.85–274.817 down.
async function pictureTurnAdjustTest(browser, base, pdfjs) {
  for (const [name, field, value, dpi, pts, want] of [
    ['白邊 5%', 'margin', 5, 0, [[60, 12], [60, 20]], ['white', 'blue']],
    ['縮放 +10%', 'zoom', 10, 300, [[3, 100], [3, 200]], ['blue', 'yellow']],
  ]) {
    const pg = await newPage(browser, base);
    await pg.setInputFiles('#file-input', IMG('photo-4032x3024.jpg'));
    await waitPages(pg, 1);
    await cardAt(pg, 0).click();
    await slide(pg, `adj-${field}`, value);
    await pg.keyboard.press('r');
    const kept = await pg.evaluate(f => window.__pdfTool.S.pages[0][f], field);
    check(`${name} and a turn: the value is kept`, kept === value, kept);
    let c;
    for (const end = Date.now() + 5000; Date.now() < end; await pg.waitForTimeout(50)) {
      c = await pg.evaluate(pts => {
        const cv = document.getElementById('pv-canvas'), g = cv.getContext('2d');
        return pts.map(([x, y]) => Array.from(g.getImageData(Math.round(x / 210 * cv.width), Math.round(y / 297 * cv.height), 1, 1).data.slice(0, 3)));
      }, pts);
      if (areColors(c, want)) break;
    }
    check(`${name} and a turn: the preview`, areColors(c, want), JSON.stringify(c));
    const { file } = await download(pg, `picture-turn-${field}.pdf`, dpi);
    c = await fileColors(pdfjs, file, 1, pts);
    check(`${name} and a turn: the ${dpi ? '300 dpi' : 'original'} download`, areColors(c, want), JSON.stringify(c));
    check(`no page errors (picture turn, ${field})`, pg.errors.length === 0, pg.errors.join(' | '));
    await pg.close();
  }
}

// Four turns of the third picture, on the tool's own screens
async function pictureTurnScreensTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', THREE.map(IMG));
  await waitPages(pg, 3);
  await cardAt(pg, 2).click();
  let look = await shows(pg, '#pv-canvas', TALL[0], 0);
  check('before turning: the preview shows the third picture upright', look.ok, look.detail);
  const source = Buffer.from(await sourceBytes(pg));
  await pg.evaluate(() => { window.__bytes = [...window.__pdfTool.S.sources.values()][0].bytes; });
  for (const turn of [90, 180, 270, 0]) {
    await pg.keyboard.press('r');
    look = await shows(pg, cardCanvas(2), TALL[turn], turn);
    check(`turned to ${turn}: the step-2 thumbnail`, look.ok, look.detail);
    look = await shows(pg, '#pv-canvas', TALL[turn], turn);
    check(`turned to ${turn}: the preview`, look.ok, look.detail);
    const p = await pageState(pg, 2);
    check(`turned to ${turn}: the page stays upright A4`, uprightA4(p), JSON.stringify(p));
    if (turn === 90 || turn === 270) {
      await cardAt(pg, 2).dblclick();
      await editorReady(pg);
      look = await shows(pg, '#ed-canvas', TALL[turn], turn);
      check(`turned to ${turn}: the shape editor`, look.ok, look.detail);
      await pg.keyboard.press('Escape');
    }
  }
  // pressed again while the turn before is still being drawn: the last one wins on every screen
  await holdDraws(pg);
  for (let k = 0; k < 3; k++) await pg.keyboard.press('r');
  check('control: the first of three turns is still being drawn', await drawsHeld(pg, 1));
  await letGo(pg, true);
  look = await shows(pg, cardCanvas(2), TALL[270], 270);
  check('three quick turns: the thumbnail ends up at 270', look.ok, look.detail);
  look = await shows(pg, '#pv-canvas', TALL[270], 270);
  check('three quick turns: the preview ends up at 270', look.ok, look.detail);
  check('turning shows no 轉換中 card and reads nothing again', await pg.locator('.card.loading').count() === 0);
  const after = Buffer.from(await sourceBytes(pg));
  check('turning leaves the source PDF byte for byte the same', source.length > 1000 && after.equals(source), `${source.length} and ${after.length} bytes`);
  // made again within the same second it would have the very same bytes (the dates in it count seconds)
  check('turning does not make the source PDF again', await pg.evaluate(() => [...window.__pdfTool.S.sources.values()][0].bytes === window.__bytes));
  look = await shows(pg, cardCanvas(1), [10, 10, 200, 136.667], 0);
  check('the other pictures are not turned', look.ok, look.detail);
  check('no page errors (picture turn)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// 向右轉 again while the turn before is still being drawn, for a picture page
// and a PDF page: what comes out of the first drawing faces the wrong way, so it
// is not shown; the second one is.
async function turnWhileDrawingTest(browser, base) {
  const doc = await PL.PDFDocument.create(), sheet = doc.addPage([595.28, 841.89]);
  Object.values(CARD).forEach(([r, g, b], i) => sheet.drawRectangle({ x: i % 2 * 297.64, y: i < 2 ? 420.945 : 0, width: 297.64, height: 420.945, color: PL.rgb(r / 255, g / 255, b / 255) })); // the four quarters: red, green / blue, yellow
  const quarters = { name: 'quarters.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) };
  for (const [kind, file, boxes] of [['picture', IMG('tall-4000x6000.png'), TALL], ['PDF page', quarters, { 0: [0, 0, 210, 297], 180: [0, 0, 210, 297] }]]) {
    const pg = await newPage(browser, base);
    await pg.setInputFiles('#file-input', file);
    await waitPages(pg, 1);
    await pg.click('#pv-toggle'); // no preview: only the thumbnail asks for the page
    await cardAt(pg, 0).click();
    // the colours in the thumbnail's four corners, or 'nothing drawn'
    const look = async turn => (await screenColors(pg, cardCanvas(0), boxes[turn])).slice(0, 4).join();
    const settles = async turn => { for (const end = Date.now() + 5000; Date.now() < end; await pg.waitForTimeout(50)) if (await look(turn) === TURNED[turn].join()) return true; return false; };
    check(`${kind}: control: the thumbnail before turning`, await settles(0), await look(0));
    await holdDraws(pg);
    await pg.keyboard.press('r');
    check(`${kind}: control: the first turn is being drawn`, await drawsHeld(pg, 1));
    await pg.keyboard.press('r');
    await letGo(pg);
    check(`${kind}: turned again while being drawn: drawn again`, await drawsHeld(pg, 1));
    check(`${kind}: until then no thumbnail facing the wrong way`, await look(180) === 'nothing drawn', await look(180));
    await letGo(pg);
    check(`${kind}: the thumbnail ends up at 180`, await settles(180), await look(180));
    if (kind === 'picture') {
      // 縮放 moved on while the thumbnail is being drawn: it stays visible
      await slide(pg, 'adj-zoom', 5);
      const first = await drawsHeld(pg, 1);
      await slide(pg, 'adj-zoom', 6);
      await letGo(pg);
      check('縮放 moved on while being drawn: the thumbnail stays visible', first && await drawsHeld(pg, 1) && await look(180) === TURNED[180].join(), await look(180));
    }
    check(`no page errors (turn while drawing, ${kind})`, pg.errors.length === 0, pg.errors.join(' | '));
    await pg.close();
  }

  // three pages turned, two being drawn, the third still waiting: undone, it needs no new drawing
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', fx('a4-portrait.pdf'));
  await waitPages(pg, 3);
  await waitThumbs(pg);
  await pg.click('#pv-toggle');
  await cardAt(pg, 0).click();
  await pg.keyboard.press('Control+a');
  await holdDraws(pg);
  await pg.keyboard.press('r');
  check('control: two of three turned pages are being drawn', await drawsHeld(pg, 2));
  await pg.keyboard.press('Control+z');
  await letGo(pg);
  const back = await pg.waitForFunction(sel => document.querySelector(sel).style.visibility !== 'hidden', cardCanvas(2), { timeout: 5000 }).then(() => true, () => false);
  check('turned and undone before it was drawn: the thumbnail comes back', back);
  await letGo(pg, true);
  await pg.close();
}

// Shapes turn, scale and move with the picture under them (mm; worked out by hand)
async function pictureTurnShapesTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', IMG('photo-4032x3024.jpg'));
  await waitPages(pg, 1);
  await cardAt(pg, 0).click();
  const clear = () => pg.evaluate(() => { window.__pdfTool.S.pages[0].shapes = []; });
  const press = async (n = 1) => { for (let k = 0; k < n; k++) await pg.keyboard.press('r'); return shapeMm(pg, 0); };
  await putShape(pg, 0, [20, 20, 60, 40]);
  let got = await press();
  check('box on the picture, turned once', sameMm(got, [160, 23.333, 186.667, 76.667]), mmText(got));
  got = await press(3);
  check('box on the picture, back after four turns', sameMm(got, [20, 20, 60, 40]), mmText(got));
  await clear();
  await putShape(pg, 0, [20, 200, 60, 220]);
  got = await press();
  check('box in the strip below: moved back onto the page', sameMm(got, [0, 23.333, 26.667, 76.667]), mmText(got));
  await pg.keyboard.press('Control+z');
  got = await shapeMm(pg, 0);
  check('undo puts that box back in the strip', sameMm(got, [20, 200, 60, 220], 0.001), mmText(got));
  check('undo label of a turn', await toastText(pg) === '已復原：向右轉 1 頁', await toastText(pg));
  let look = await shows(pg, '#pv-canvas', [10, 10, 200, 152.5], 0);
  check('undo turns the picture back', look.ok, look.detail);
  // 縮放 +10%: shapes are placed on the scaled page
  await clear();
  await cardAt(pg, 0).click();
  await pg.evaluate(() => { const e = document.getElementById('adj-zoom'); e.value = 10; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  await putShape(pg, 0, [11.5, 7.15, 55.5, 29.15]);
  await cardAt(pg, 0).click();
  got = await press();
  check('縮放 +10%: the box follows the scaled picture', sameMm(got, [165.5, 10.817, 194.833, 69.483]), mmText(got));
  check('縮放 is kept after a turn', await pg.evaluate(() => window.__pdfTool.S.pages[0].zoom) === 10 && (await cardAt(pg, 0).locator('.adj').textContent()) === '縮放 +10%');
  check('no page errors (picture turn, shapes)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();

  // No formula: a box drawn over most of the red quarter covers most of the red
  // quarter after each turn, with and without 縮放. What is under it is read
  // from the preview's own canvas, where it is from the drawn shape. (Enlarged,
  // the red quarter loses a strip at the paper's edge in some turns: a looser share.)
  for (const zoom of [0, 10]) {
    const p2 = await newPage(browser, base);
    await p2.setInputFiles('#file-input', IMG('photo-4032x3024.jpg'));
    await waitPages(p2, 1);
    await cardAt(p2, 0).click();
    if (zoom) await p2.evaluate(z => { const e = document.getElementById('adj-zoom'); e.value = z; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, zoom);
    await cardAt(p2, 0).dblclick();
    await editorReady(p2);
    await setStyle(p2, { tool: 'rect', fill: 'black', stroke: null });
    await dragPts(p2, ptOf(15), ptOf(15), ptOf(95), ptOf(70));
    await p2.keyboard.press('Escape');
    await cardAt(p2, 0).click();
    const under = () => p2.evaluate(red => {
      const cv = document.getElementById('pv-canvas'), g = cv.getContext('2d');
      const page = cv.getBoundingClientRect(), s = document.querySelector('#pv-svg rect').getBoundingClientRect();
      const px = (x, y) => Array.from(g.getImageData(Math.round((x - page.left) / page.width * cv.width), Math.round((y - page.top) / page.height * cv.height), 1, 1).data.slice(0, 3));
      const isRed = c => red.every((v, i) => Math.abs(v - c[i]) <= 40);
      const pts = [];
      for (const fx of [0.03, 0.5, 0.97]) for (const fy of [0.03, 0.5, 0.97]) pts.push(px(s.left + fx * s.width, s.top + fy * s.height));
      // share of all red pixels on the page that lie under the box
      const d = g.getImageData(0, 0, cv.width, cv.height).data;
      let all = 0, covered = 0;
      for (let y = 0; y < cv.height; y += 3) for (let x = 0; x < cv.width; x += 3) {
        const i = (y * cv.width + x) * 4;
        if (!isRed([d[i], d[i + 1], d[i + 2]])) continue;
        all++;
        const X = page.left + x / cv.width * page.width, Y = page.top + y / cv.height * page.height;
        if (X >= s.left && X <= s.right && Y >= s.top && Y <= s.bottom) covered++;
      }
      return { onRed: pts.filter(isRed).length, share: covered / all };
    }, CARD.red);
    // the preview has caught up when it shows the red quarter in its new corner
    const box = t => { const b = t % 180 ? [10, 10, 200, 263.333] : [10, 10, 200, 152.5], k = 1 + zoom / 100; return [105 + (b[0] - 105) * k, 148.5 + (b[1] - 148.5) * k, 105 + (b[2] - 105) * k, 148.5 + (b[3] - 148.5) * k]; };
    const ready = async t => { for (const end = Date.now() + 5000; Date.now() < end; await p2.waitForTimeout(50)) { const c = await screenColors(p2, '#pv-canvas', box(t)); if (TURNED[t].every((n, i) => c[i] === n)) return true; } return false; };
    const before = await ready(0) && await under();
    check(`縮放 ${zoom}: control: the box covers most of the red quarter`, before && before.onRed === 9 && before.share > 0.5 && before.share < 0.8, JSON.stringify(before));
    for (const t of [90, 180, 270]) {
      await p2.keyboard.press('r');
      const u = await ready(t) && await under();
      check(`縮放 ${zoom}, turned to ${t}: the box still covers the same part of the red quarter`, u && u.onRed === 9 && Math.abs(u.share - before.share) < (zoom ? 0.05 : 0.03), JSON.stringify([before, u]));
    }
    await p2.close();
  }
}

// Step 1, copies, un-ticking, deleting, undo, mixed selections, the editor
async function pictureTurnViewsTest(browser, base) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', [fx('a4-portrait.pdf'), IMG('tall-4000x6000.png')]);
  await waitPages(pg, 4);
  await waitThumbs(pg);
  // a PDF page and a picture turned together: each its own way, one undo step
  await putShape(pg, 3, [20, 20, 60, 40]);
  await cardAt(pg, 0).click();
  await cardAt(pg, 3).click({ modifiers: ['ControlOrMeta'] });
  const undoSteps = () => pg.evaluate(() => window.__pdfTool.S.undo.length);
  const steps = await undoSteps();
  await pg.keyboard.press('r');
  const [a, b] = [await pageState(pg, 0), await pageState(pg, 3)];
  check('mixed selection: the PDF page turns as a whole', near(a.w, 841.89) && near(a.h, 595.28) && a.rot === 90 && a.rotate === 90, JSON.stringify(a));
  let look = await shows(pg, cardCanvas(3), TALL[90], 90);
  check('mixed selection: the picture turns on its paper', uprightA4(b) && look.ok, `${JSON.stringify(b)} ${look.detail}`);
  check('mixed selection: one undo step', await undoSteps() === steps + 1);
  await pg.keyboard.press('Control+z');
  check('mixed selection: undo label counts both', await toastText(pg) === '已復原：向右轉 2 頁', await toastText(pg));
  look = await shows(pg, cardCanvas(3), TALL[0], 0);
  check('mixed selection: undo brings both back', look.ok && (await pageState(pg, 0)).rot === 0 && sameMm(await shapeMm(pg, 3), [20, 20, 60, 40]), look.detail);

  // step 1 shows the picture as it came, without the shapes of the turned page
  const tile = '#groups .group:nth-of-type(2) .tile';
  await pg.click('#step1-tab');
  check('control: step 1 draws the shape of an unturned picture', await pg.locator(`${tile} svg > *`).count() >= 1);
  await pg.click('#step2-tab');
  await cardAt(pg, 3).click();
  await pg.keyboard.press('r');
  await shows(pg, cardCanvas(3), TALL[90], 90);
  const turnedBox = await shapeMm(pg, 3);
  await pg.click('#step1-tab');
  look = await shows(pg, `${tile} canvas`, TALL[0], 0);
  check('step 1 thumbnail of a turned picture: as it came', look.ok, look.detail);
  check('step 1 thumbnail of a turned picture: no shapes', await pg.locator(`${tile} svg > *`).count() === 0);
  await pg.locator(tile).click();
  look = await shows(pg, '#pv-canvas', TALL[0], 0);
  check('step 1 preview of a turned picture: as it came, no shapes', look.ok && await pg.locator('#pv-svg > *').count() === 0, look.detail);

  // un-ticked and ticked again: turn and shapes are kept
  await pg.locator(`${tile} input`).click();
  check('un-ticked: the picture is out', await pg.evaluate(() => window.__pdfTool.S.pages.length) === 3);
  await pg.locator(`${tile} input`).click();
  await pg.click('#step2-tab');
  look = await shows(pg, cardCanvas(3), TALL[90], 90);
  check('ticked again: still turned, with its shape', look.ok && sameMm(await shapeMm(pg, 3), turnedBox), look.detail);

  // the editor open while the turn is undone
  await cardAt(pg, 3).click();
  await pg.keyboard.press('r');
  await cardAt(pg, 3).dblclick();
  await editorReady(pg);
  look = await shows(pg, '#ed-canvas', TALL[180], 180);
  check('control: the editor shows 180', look.ok, look.detail);
  await pg.keyboard.press('Control+z');
  look = await shows(pg, '#ed-canvas', TALL[90], 90);
  check('undo with the editor open: it shows the turn before', look.ok && sameMm(await shapeMm(pg, 3), turnedBox), look.detail);
  await pg.keyboard.press('Escape');

  // a copy takes the turn and the shapes along, then goes its own way
  await cardAt(pg, 3).click();
  await pg.click('#dup-btn');
  look = await shows(pg, cardCanvas(4), TALL[90], 90);
  check('copy: same turn and shape', look.ok && sameMm(await shapeMm(pg, 4), turnedBox), look.detail);
  await pg.keyboard.press('r'); // the copy is selected
  look = await shows(pg, cardCanvas(4), TALL[180], 180);
  check('copy turned on: 180', look.ok, look.detail);
  look = await shows(pg, cardCanvas(3), TALL[90], 90);
  check('the one it was copied from stays at 90, shape too', look.ok && sameMm(await shapeMm(pg, 3), turnedBox), look.detail);

  // deleted in step 2, then ticked again in step 1: a new page, not turned
  await cardAt(pg, 3).click();
  await cardAt(pg, 4).click({ modifiers: ['Shift'] });
  await pg.keyboard.press('Delete');
  await pg.click('#step1-tab');
  await pg.locator(`${tile} input`).click();
  await pg.click('#step2-tab');
  look = await shows(pg, cardCanvas(3), TALL[0], 0);
  check('deleted and ticked again: a new page, unturned, no shapes', look.ok && (await pageState(pg, 3)).shapes.length === 0, look.detail);
  check('no page errors (picture turn, views)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// The original output at 180° and 270° (90° is in pictureFlowTest), a copy
// turned further than its original, and another paper size
async function pictureTurnOutputTest(browser, base, pdfjs) {
  const pg = await newPage(browser, base);
  await pg.setInputFiles('#file-input', IMG('tall-4000x6000.png'));
  await waitPages(pg, 1);
  await cardAt(pg, 0).click();
  await pg.keyboard.press('r');
  await pg.keyboard.press('r');
  await pg.click('#dup-btn');
  await pg.keyboard.press('r');
  const { file } = await download(pg, 'picture-turns.pdf');
  const boxes = await pictureBoxes(pdfjs, new Uint8Array(fs.readFileSync(file)));
  for (const [i, turn] of [[0, 180], [1, 270]]) {
    const [x1, y1, x2, y2] = TALL[turn], b = boxes[i];
    check(`original, ${turn}: A4 portrait, one picture in its place`, sameMm(b.size, [210, 297], 0.1) && b.images.length === 1 && sameMm(b.images[0].mm, [x2 - x1, y2 - y1, x1, y1]), JSON.stringify(b));
    check(`original, ${turn}: the direction, read from its matrix`, b.images[0]?.right === { 180: 'left', 270: 'up' }[turn], b.images[0]?.right);
    const kit = pdfkitColors(file, cornersOf(TALL[turn]).map(([x, y]) => ({ page: i + 1, x: x / 210, y: y / 297 })));
    if (kit) check(`original, ${turn}: ${TURNED[turn].join()}`, TURNED[turn].every((c, k) => close(kit[k].rgb, CARD[c], 40)), JSON.stringify(kit.map(k => k.rgb)));
  }
  // B5 (182 × 257 mm): the whole page scaled by 257/297 and centred, still portrait
  await pg.click('#download-btn');
  await pg.selectOption('#dl-paper', 'B5');
  const [dl] = await Promise.all([pg.waitForEvent('download'), pg.click('#dl-ok')]);
  const b5 = path.join(OUT, 'picture-turns-b5.pdf');
  await dl.saveAs(b5);
  const [p1, p2] = await pictureBoxes(pdfjs, new Uint8Array(fs.readFileSync(b5)));
  const k = 257 / 297, ox = (182 - 210 * k) / 2;
  check('B5: portrait, the turned picture scaled with its page', sameMm(p1.size, [182, 257], 0.1) && sameMm(p1.images[0].mm, [184.667 * k, 277 * k, ox + 12.667 * k, 10 * k]) && sameMm(p2.images[0].mm, [190 * k, 126.667 * k, ox + 10 * k, 10 * k]), JSON.stringify([p1, p2]));
  check('no page errors (picture turn, output)', pg.errors.length === 0, pg.errors.join(' | '));
  await pg.close();
}

// The page must stay usable while pictures are converted: frame gaps during a
// batch of noisy 12 MP pictures, as JPEG and as HEIC (macOS only: made with sips)
async function pictureFreezeTest(browser, base) {
  if (process.platform !== 'darwin') { console.log('skip  picture freeze measurement (needs macOS sips)'); return; }
  const dir = fs.mkdtempSync(path.join(OUT, 'freeze-'));
  const W = 4032, H = 3024;
  const raw = Buffer.alloc((W * 3 + 1) * H);
  let seed = 12345;
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0;
    for (let x = 0; x < W * 3; x++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; raw[y * (W * 3 + 1) + 1 + x] = Math.min(255, Math.max(0, ((x / 3 + y) / 8) % 256 + ((seed >> 16) & 31))); }
  }
  const crc = b => { let r = ~0; for (const v of b) { r ^= v; for (let k = 0; k < 8; k++) r = r & 1 ? 0xedb88320 ^ (r >>> 1) : r >>> 1; } return ~r >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([Buffer.from(t), d]))); return Buffer.concat([l, Buffer.from(t), d, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.writeFileSync(path.join(dir, 'n.png'), Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', require('zlib').deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]));
  const sips = (fmt, out) => execFileSync('sips', ['-s', 'format', fmt, path.join(dir, 'n.png'), '--out', path.join(dir, out)], { stdio: 'ignore' });
  sips('jpeg', 'noisy.jpg'); sips('heic', 'noisy.heic');
  for (const [label, file, n] of [['JPEG', 'noisy.jpg', 4], ['HEIC', 'noisy.heic', 4]]) {
    const pg = await newPage(browser, base);
    const bytes = fs.readFileSync(path.join(dir, file));
    // frames are counted only while the loading card is up: handing the big
    // files to the page (setInputFiles) blocks it for half a second by itself
    await pg.evaluate(() => {
      window.__frames = [];
      let last = null;
      (function f(t) {
        if (document.querySelector('.card.loading')) { if (last !== null) window.__frames.push(t - last); last = t; } else last = null;
        requestAnimationFrame(f);
      })(0);
    });
    const t0 = Date.now();
    await pg.setInputFiles('#file-input', Array.from({ length: n }, (_, i) => ({ name: `n${i}.${file.split('.')[1]}`, mimeType: file.endsWith('jpg') ? 'image/jpeg' : 'image/heic', buffer: bytes })));
    await waitPages(pg, n);
    const ms = Date.now() - t0;
    const st = await pg.evaluate(() => {
      const f = window.__frames.slice(2).sort((a, b) => a - b);
      return { frames: f.length, p50: f[Math.floor(f.length * 0.5)], p95: f[Math.floor(f.length * 0.95)], max: f[f.length - 1], over100: f.filter(x => x > 100).length };
    });
    console.log(`  ${n} × 12 MP ${label} (${Math.round(bytes.length / 1e6 * 10) / 10} MB each): ${ms} ms in all, ${Math.round(ms / n)} ms each; frame gaps p50 ${st.p50.toFixed(1)} p95 ${st.p95.toFixed(1)} max ${st.max.toFixed(1)} ms, ${st.over100} gaps > 100 ms of ${st.frames}`);
    fs.writeFileSync(path.join(OUT, `freeze-stats-${label.toLowerCase()}.json`), JSON.stringify({ ms, n, bytes: bytes.length, ...st, cpus: os.cpus().length }, null, 2));
    // a loose bound so a busy machine does not flake; the real numbers are logged above
    check(`${label} conversion: more than a few frames were seen while it ran`, st.frames > 10, st.frames);
    check(`${label} conversion: no frame gap over 250 ms while the loading card is up`, st.max < 250, st.max);
    await pg.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch(e => { console.error(e); process.exit(2); });
