// PDF 頁面整理: page grid, selection, drag-reorder, undo, download.
// Everything runs in this tab; files never leave the browser.
import * as pdfjsLib from './vendor/pdf.min.js';

const A = window.PdfAssemble;

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.js', import.meta.url).href;
const PDFJS_PARAMS = {
  cMapUrl: new URL('./vendor/cmaps/', import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL('./vendor/standard_fonts/', import.meta.url).href,
  wasmUrl: new URL('./vendor/wasm/', import.meta.url).href,
  isEvalSupported: false,
  verbosity: 0,
};
// One shared worker; if its script cannot load (404, wrong MIME) say so
// instead of reporting every file as unreadable.
PDFJS_PARAMS.worker = new pdfjsLib.PDFWorker();
PDFJS_PARAMS.worker.promise.catch(e => { console.error(e); document.getElementById('load-failed').hidden = false; });

// pdf-lib parses on the main thread and freezes the page for seconds on big
// files, so the upload check and the download assembly run in a worker.
const libWorker = new Worker(new URL('./pdf-worker.js', import.meta.url));
let workerSeq = 0;
const workerWaiting = new Map();
libWorker.onmessage = e => {
  const w = workerWaiting.get(e.data.id);
  if (!w) return;
  workerWaiting.delete(e.data.id);
  if (e.data.error) w.reject(new Error(e.data.error)); else w.resolve(e.data);
};
libWorker.onerror = e => {
  console.error(e);
  for (const w of workerWaiting.values()) w.reject(new Error('worker failed'));
  workerWaiting.clear();
  document.getElementById('load-failed').hidden = false;
};
function inWorker(msg, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++workerSeq;
    workerWaiting.set(id, { resolve, reject });
    libWorker.postMessage(Object.assign({ id }, msg), transfer);
  });
}
const workerPageCount = bytes => { const copy = bytes.slice(); return inWorker({ op: 'count', bytes: copy }, [copy.buffer]).then(r => r.count); };
const THUMB_BOX = { w: 140, h: 182 }; // css px a page is fitted into
const DRAG_THRESHOLD = 5;
const UNDO_LIMIT = 100;

const $ = id => document.getElementById(id);
const S = {
  sources: new Map(),   // id -> { id, name, bytes, doc }
  pages: [],            // { uid, src, index, w, h, rotate, shapes: [] }; rotateEntry adds rot, or turn and size on a picture page
  sel: new Set(),       // uids
  anchor: null,
  undo: [],             // { label, pages }
  dirty: false,
  busy: false,
  rev: 0,               // bumps on every change; download clears dirty only if unchanged
  step: 1,              // 1 = pick pages per file, 2 = order & shapes
  parked: new Map(),    // "src:index" -> entries un-ticked in step 1 (kept so re-ticking restores their shapes)
  collapsed: new Set(), // source ids whose group is folded in step 1
  focus: null,          // "src:index" shown in the step-1 preview
  pvOpen: true,
  order: [],            // source ids in file order (step 1 groups; regrouping in moveFile)
};
let nextId = 1;
const uid = () => 'p' + (nextId++);

// ---------- undo ----------
const clonePages = pages => pages.map(p => ({ ...p, shapes: p.shapes.map(s => ({ ...s })) }));
function snapshot() { return clonePages(S.pages); }
// Record a change. `before` is the snapshot taken before the change (callers
// that mutate over several events, like a drag, take it at the start).
function commit(label, before = null) {
  // parked entries are only ever set or deleted, never changed: a shallow copy is a snapshot
  S.undo.push({ label, pages: before || snapshot(), order: [...S.order], parked: new Map(S.parked) });
  if (S.undo.length > UNDO_LIMIT) S.undo.shift();
  S.dirty = true;
  S.rev++;
}
function undo() {
  if (press || ctx.editorGesture()) return; // mid-drag: the gesture commits on release
  const u = S.undo.pop();
  if (!u) return;
  S.pages = u.pages;
  S.order = u.order;
  S.parked = u.parked;
  if (S.focus && !S.order.includes(S.focus.split(':')[0])) S.focus = null; // its file's add was undone
  S.rev++;
  const alive = new Set(S.pages.map(p => p.uid));
  for (const id of [...S.sel]) if (!alive.has(id)) S.sel.delete(id);
  S.dirty = true;
  render();
  toast('已復原：' + u.label);
  ctx.onUndo();
}

// ---------- toast & errors ----------
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}
function showErrors(list) {
  if (!list.length) return;
  const ul = $('errors').querySelector('ul');
  for (const m of list) { const li = document.createElement('li'); li.textContent = m; ul.appendChild(li); }
  $('errors').hidden = false;
}
$('errors-close').onclick = () => { $('errors').hidden = true; $('errors').querySelector('ul').textContent = ''; };

// ---------- adding files ----------
const openPdf = bytes => A.openSource(pdfjsLib, window.PDFLib, bytes, PDFJS_PARAMS, { pageCount: workerPageCount });
const BAD_FILE = name => `${name}：無法讀取這個檔案（可以把檔案交給提供這個工具的人看看）`;
const BAD_PICTURE = name => `${name}：無法讀取這張圖片（可以把檔案交給提供這個工具的人看看）`;

// An opened PDF becomes one source with its pages, in one undo step. PDF files
// and batches of pictures both end here; `extra` holds what only the latter
// have (fileNames, sizes). Returns true when it closed an open 頁面調整 slider step.
async function addSource(r, bytes, name, extra, loading, added) {
  const id = 's' + (nextId++);
  const fresh = [];
  for (let i = 0; i < r.doc.numPages; i++) {
    if (i % 10 === 0) loading.stage(`準備頁面 ${i}/${r.doc.numPages}`, i, r.doc.numPages);
    const pg = await r.doc.getPage(i + 1);
    const [x1, y1, x2, y2] = pg.view;
    const g = A.geom(pg.rotate, { x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    fresh.push({ uid: uid(), src: id, index: i, w: g.w, h: g.h, rotate: g.rotate, shapes: [] });
  }
  // one synchronous step per file, so edits made while it loaded and the
  // undo stack stay consistent
  S.sources.set(id, { id, name, bytes, doc: r.doc, geoms: fresh.map(p => ({ w: p.w, h: p.h, rotate: p.rotate })), ...extra });
  if (!S.focus) S.focus = id + ':0';
  // a 頁面調整 slider mid-drag: close its undo step first, and leave the
  // selection it is adjusting alone
  const sliding = !!adjBefore;
  if (sliding) commitAdjust();
  commit('加入 ' + name);
  S.order.push(id); // after commit: undoing the add removes the group as well
  S.pages.push(...fresh);
  added.push(...fresh.map(p => p.uid));
  render();
  return sliding;
}

async function addFiles(files) {
  const errs = [];
  const added = [];
  const pictures = [];
  let keepSel = false;
  for (const f of files) {
    const kind = A.fileKind(f.name, f.type);
    if (kind === 'other') { errs.push(`${f.name}：不是 PDF，也不是支援的圖片（JPG、PNG、HEIC 等）`); continue; }
    if (kind !== 'pdf') { pictures.push({ file: f, heic: kind === 'heic' }); continue; }
    const loading = loadingCard(f.name);
    try {
      loading.stage('讀取檔案…');
      const bytes = new Uint8Array(await f.arrayBuffer());
      loading.stage('檢查檔案…');
      const r = await openPdf(bytes);
      if (r.status === 'encrypted') {
        errs.push(`${f.name}：不支援有密碼保護的 PDF（${r.kind === 'open' ? '需要開啟密碼' : '這個檔案設了權限密碼'}）`);
        continue;
      }
      if (r.status === 'notpdf') { errs.push(`${f.name}：不是 PDF 檔`); continue; }
      if (r.status !== 'ok') {
        console.error(f.name, r.error);
        errs.push(BAD_FILE(f.name));
        continue;
      }
      if (await addSource(r, bytes, f.name, null, loading, added)) keepSel = true;
    } catch (e) {
      console.error(f.name, e);
      errs.push(BAD_FILE(f.name));
    } finally {
      loading.remove();
      renderChrome(); // nothing added: back to the start screen
    }
  }
  // the batch's pictures are one group, after the PDFs
  if (pictures.length && await addPictures(pictures, errs, added)) keepSel = true;
  const alive = added.filter(id => S.pages.some(p => p.uid === id)); // some may be undone/deleted meanwhile
  if (alive.length && !keepSel && !adjBefore) {
    S.sel = new Set(alive);
    S.anchor = alive[0];
    render();
    if (S.step === 2) cards.get(alive[0])?.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  showErrors(errs);
}

// ---------- pictures ----------
// Each picture is decoded upright, drawn onto white and kept as a JPEG at most
// as big as it can print at (A.imagePixels); the batch becomes one PDF, one A4
// page per picture, and from there on is a PDF like any other. Only 向右轉 has
// a picture case (rotateEntry): the picture turns on its paper, not the paper.
// The PDF stays as it is; renderPage and assemble() turn its content.
// That also drops what a PDF should not carry: EXIF (location), a colour
// profile, and transparency (which would make Acrobat flatten each page).

// A file name without its last extension (a name that is only an extension stays whole).
const stripExt = n => n.replace(/\.[^.]+$/, '') || n;
// What names one page: a PDF page is 「檔名 第 N 頁」, a picture is its own file name.
const pageName = (src, i) => (src.fileNames ? src.fileNames[i] : `${src.name} 第 ${i + 1} 頁`);

// Size as shown: the browser turns a photo upright by its EXIF orientation.
function uprightSize(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve({ w: img.naturalWidth, h: img.naturalHeight }); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('the browser cannot read this picture')); };
    img.src = url;
  });
}

// HEIC: the decoder runs in its own worker, started by the first HEIC file and
// closed once no batch has a HEIC file left to convert: its wasm memory only
// ever grows, and ending the worker is the one way to give it back.
// If it cannot load, or breaks off while decoding, the file that needed it is
// reported like any unreadable picture; the rest of the page is untouched.
let heicWorker = null;
let heicSeq = 0;
let heicLeft = 0; // HEIC files not converted yet, over all batches being added
const heicWaiting = new Map();
function decodeHeic(bytes) {
  if (!heicWorker) {
    const w = heicWorker = new Worker(new URL('./heic-worker.js', import.meta.url));
    w.onmessage = e => {
      const p = heicWaiting.get(e.data.id);
      if (!p) return;
      heicWaiting.delete(e.data.id);
      if (e.data.error) p.reject(new Error(e.data.error)); else p.resolve(e.data);
    };
    w.onerror = e => {
      if (heicWorker !== w) return; // ended already: an error it sent before that still arrives
      console.error(e);
      heicWorker = null; // the next HEIC file tries again
      w.terminate();
      for (const p of heicWaiting.values()) p.reject(new Error(e.message || 'the HEIC decoder did not load'));
      heicWaiting.clear();
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++heicSeq;
    heicWaiting.set(id, { resolve, reject });
    heicWorker.postMessage({ id, bytes }, [bytes.buffer]);
  });
}
// The next HEIC file starts a new one.
function closeHeicWorker() {
  if (!heicWorker) return;
  heicWorker.terminate();
  heicWorker = null;
}

// One picture → { jpeg, w, h }: w × h is its upright pixel size, jpeg what goes on its page.
async function pictureJpeg(file, heic) {
  let source, w, h;
  if (heic) {
    const px = await decodeHeic(new Uint8Array(await file.arrayBuffer()));
    ({ width: w, height: h } = px);
    source = new ImageData(new Uint8ClampedArray(px.data), w, h); // already upright: libheif applied the file's rotation
  } else {
    ({ w, h } = await uprightSize(file));
    source = file;
  }
  // scaled while decoding, so a huge picture is never held at full size
  const want = A.imagePixels(w, h);
  const bitmap = await createImageBitmap(source, { resizeWidth: want.w, resizeHeight: want.h, resizeQuality: 'high' });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', RASTER_JPEG_QUALITY));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error('canvas gave no JPEG');
    return { jpeg: new Uint8Array(await blob.arrayBuffer()), w, h };
  } finally {
    bitmap.close();
  }
}

// pictures: [{ file, heic }] of one drop or selection → one source after the PDFs.
// Returns true when it closed an open 頁面調整 slider step.
async function addPictures(pictures, errs, added) {
  pictures.sort((a, b) => A.compareNames(a.file.name, b.file.name));
  const loading = loadingCard(`圖片（${pictures.length} 張）`);
  heicLeft += pictures.filter(p => p.heic).length;
  try {
    const done = [];
    for (const [i, { file, heic }] of pictures.entries()) {
      loading.stage(`轉換圖片 ${i + 1}/${pictures.length}`, i, pictures.length);
      try {
        done.push({ name: file.name, ...await pictureJpeg(file, heic) });
      } catch (e) {
        console.error(file.name, e);
        errs.push(BAD_PICTURE(file.name));
      }
      if (heic && --heicLeft === 0) closeHeicWorker();
    }
    if (!done.length) return false;
    loading.stage('檢查檔案…');
    const name = `圖片（${done.length} 張）`;
    const bytes = await A.imagesToPdf(window.PDFLib, done);
    const r = await openPdf(bytes);
    if (r.status !== 'ok') throw new Error('the PDF made from the pictures did not open: ' + r.status);
    return await addSource(r, bytes, name, { fileNames: done.map(d => d.name), sizes: done.map(({ w, h }) => ({ w, h })) }, loading, added);
  } catch (e) {
    console.error(e);
    errs.push(`圖片（${pictures.length} 張）：無法轉成 PDF（可以把檔案交給提供這個工具的人看看）`);
    return false;
  } finally {
    loading.remove();
    renderChrome(); // nothing added: back to the start screen
  }
}
// A placeholder card per file while it loads: stage text + progress bar
// (indeterminate until the page count is known), so a big file never looks
// like a frozen page.
function loadingCard(name) {
  const el = document.createElement('div');
  el.className = 'card loading';
  el.setAttribute('role', 'status');
  el.innerHTML = '<div class="thumb"><div class="sheet"><span class="stage">讀取中…</span><progress></progress></div></div><div class="num">&nbsp;</div><div class="src"></div>';
  el.querySelector('.src').textContent = middleTruncate(name, 20);
  (S.step === 1 ? $('groups') : $('grid')).appendChild(el);
  renderChrome(); // the first file: from the start screen to the column the card is in
  const bar = el.querySelector('progress');
  el.stage = (text, value, max) => {
    el.querySelector('.stage').textContent = text;
    if (max) { bar.max = max; bar.value = value; } else bar.removeAttribute('value');
  };
  return el;
}
$('file-input').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });

// Window-level drop: a PDF dropped anywhere must never make the browser open
// it (that would throw away the whole session).
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('drop-overlay').hidden = !!ctx.editorOpen(); });
window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $('drop-overlay').hidden = true; } });
window.addEventListener('dragover', e => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = ctx.editorOpen() ? 'none' : 'copy'; });
window.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay').hidden = true;
  if (!ctx.editorOpen() && e.dataTransfer?.files?.length) addFiles([...e.dataTransfer.files]);
});
window.addEventListener('beforeunload', e => {
  if ((S.pages.length || S.parked.size) && S.dirty) { e.preventDefault(); e.returnValue = ''; } // un-ticked pages carry work too
});

// ---------- grid rendering ----------
const cards = new Map(); // uid -> { el, sheet, canvas, svg, drawnKey }
const SVGNS = 'http://www.w3.org/2000/svg';

function middleTruncate(s, n) {
  return s.length <= n ? s : s.slice(0, Math.ceil(n / 2) - 1) + '…' + s.slice(s.length - Math.floor(n / 2));
}
function fitSize(p) {
  const k = Math.min(THUMB_BOX.w / p.w, THUMB_BOX.h / p.h);
  return { w: Math.round(p.w * k), h: Math.round(p.h * k) };
}
// Lazy thumbnails serve both views: jobs map an element to its card and to
// the page geometry it shows. A page already drawn elsewhere is copied, not
// rendered again.
const jobs = new WeakMap();
const drawnCanvas = new Map(); // "src:index" -> a canvas holding that thumbnail
function watch(el, c, info) { jobs.set(el, { c, info }); observer.observe(el); }
const unlist = canvas => { for (const [k, cv] of drawnCanvas) if (cv === canvas) drawnCanvas.delete(k); };
function forgetCard(c) {
  observer.unobserve(c.el);
  c.el.remove();
  unlist(c.canvas);
}
function makeSheet(el, p) {
  const c = { el, sheet: el.querySelector('.sheet'), canvas: el.querySelector('canvas'), svg: el.querySelector('svg'), drawnKey: null };
  const fs = fitSize(p);
  c.sheet.style.width = fs.w + 'px';
  c.sheet.style.height = fs.h + 'px';
  c.canvas.style.visibility = 'hidden';
  return c;
}
function makeCard(p) {
  const el = document.createElement('div');
  el.className = 'card';
  el.setAttribute('role', 'option');
  el.dataset.uid = p.uid;
  el.innerHTML = '<div class="thumb"><div class="sheet"><canvas></canvas><svg></svg></div><span class="adj"></span></div><div class="num"></div><div class="src"></div>';
  const c = makeSheet(el, p);
  cards.set(p.uid, c);
  watch(el, c, () => S.pages.find(q => q.uid === p.uid));
  return c;
}

function render() {
  renderGrid();
  renderPicker();
  renderChrome();
  renderPreview();
}

function renderGrid() {
  const grid = $('grid');
  const live = new Set();
  S.pages.forEach((p, i) => {
    live.add(p.uid);
    const c = cards.get(p.uid) || makeCard(p);
    const fs = fitSize(p);
    if (c.sheet.style.width !== fs.w + 'px' || c.sheet.style.height !== fs.h + 'px') {
      c.sheet.style.width = fs.w + 'px';
      c.sheet.style.height = fs.h + 'px';
      c.canvas.style.visibility = 'hidden';
      queue.add(c.el); // redraw in the new orientation
    } else if (c.drawnKey && c.drawnKey !== thumbKey(p)) {
      queue.add(c.el); // 縮放 / 白邊 changed
    }
    c.el.querySelector('.adj').textContent = adjLabel(p);
    if (grid.children[i] !== c.el) grid.insertBefore(c.el, grid.children[i] || null);
    c.el.querySelector('.num').textContent = i + 1;
    const src = S.sources.get(p.src);
    c.el.querySelector('.src').textContent = src.fileNames ? middleTruncate(stripExt(src.fileNames[p.index]), 14) : `${middleTruncate(src.name.replace(/\.pdf$/i, ''), 14)} · 第 ${p.index + 1} 頁`;
    c.el.title = pageName(src, p.index);
    c.el.classList.toggle('selected', S.sel.has(p.uid));
    c.el.setAttribute('aria-selected', S.sel.has(p.uid));
    drawShapesSvg(c.svg, p, { outlines: true });
  });
  for (const [id, c] of cards) {
    if (!live.has(id)) { forgetCard(c); cards.delete(id); }
  }
  pump();
}

function renderChrome() {
  const n = S.pages.length, k = S.sel.size;
  const loading = document.querySelector('.card.loading') !== null;
  $('empty').hidden = S.order.length > 0 || loading;
  $('picker').hidden = S.order.length === 0 && !loading;
  $('groups').hidden = S.step !== 1;
  $('grid').hidden = S.step !== 2;
  $('grid-empty').hidden = S.step !== 2 || n > 0 || S.order.length === 0;
  $('step1-tab').setAttribute('aria-pressed', S.step === 1);
  $('step2-tab').setAttribute('aria-pressed', S.step === 2);
  for (const b of document.querySelectorAll('#toolbar .step2')) b.hidden = S.step !== 2 || b.dataset.off === '1';
  $('preview').hidden = !S.pvOpen;
  $('picker').classList.toggle('pv-closed', !S.pvOpen);
  $('pv-toggle').setAttribute('aria-expanded', S.pvOpen);
  $('pv-toggle').querySelector('span').textContent = S.pvOpen ? '收起' : '預覽';
  $('pv-toggle').title = S.pvOpen ? '收起大預覽' : '展開大預覽';
  if (S.step === 1) {
    $('status').textContent = S.order.length ? `共 ${S.order.length} 份檔案，已選 ${n} 頁` : '';
  } else {
    $('status').textContent = n ? `共 ${n} 頁` + (k ? `，已選 ${k} 頁` : '') : (S.order.length ? '還沒有選任何頁面，回「1 選頁」勾選' : '');
  }
  $('delete-btn').disabled = !k;
  $('rotate-btn').disabled = !k;
  $('adjust-btn').disabled = !k;
  $('adjust').hidden = S.step !== 2;
  if (S.step === 2) syncAdjustPanel();
  $('pv-hint').textContent = S.step === 1 ? '←→ 換頁，空白鍵勾選／取消' : '顯示最後點的那一頁輸出時的樣子；雙擊頁面加圖形';
  $('dup-btn').disabled = !k;
  $('edit-btn').disabled = !n || !ctx.editorAvailable;
  $('undo-btn').disabled = !S.undo.length;
  $('download-btn').disabled = !n || S.busy;
}

// Shapes as SVG in display points; same viewBox as the PDF page, so what is
// drawn here is what assemble() writes. `outlines` adds a screen-only dashed
// outline to shapes that would be invisible on white (white fill / no border).
function hex(name) {
  const c = A.COLORS[name];
  return 'rgb(' + c.map(v => Math.round(v * 255)).join(',') + ')';
}
function shapeEl(s) {
  let el;
  const x = Math.min(s.x1, s.x2), y = Math.min(s.y1, s.y2), w = Math.abs(s.x2 - s.x1), h = Math.abs(s.y2 - s.y1);
  if (s.type === 'line') {
    el = document.createElementNS(SVGNS, 'line');
    el.setAttribute('x1', s.x1); el.setAttribute('y1', s.y1); el.setAttribute('x2', s.x2); el.setAttribute('y2', s.y2);
  } else if (s.type === 'ellipse') {
    el = document.createElementNS(SVGNS, 'ellipse');
    el.setAttribute('cx', x + w / 2); el.setAttribute('cy', y + h / 2); el.setAttribute('rx', w / 2); el.setAttribute('ry', h / 2);
  } else {
    el = document.createElementNS(SVGNS, 'rect');
    el.setAttribute('x', x); el.setAttribute('y', y); el.setAttribute('width', w); el.setAttribute('height', h);
    if (s.type === 'rrect') { const r = Math.min(A.RRECT_RADIUS, w / 2, h / 2); el.setAttribute('rx', r); el.setAttribute('ry', r); }
  }
  el.setAttribute('fill', s.type !== 'line' && s.fill ? hex(s.fill) : 'none');
  el.setAttribute('stroke', s.stroke ? hex(s.stroke) : 'none');
  el.setAttribute('stroke-width', s.stroke ? s.width : 0);
  return el;
}
function outlineEl(s) {
  if (s.type === 'line' || (s.stroke && s.fill !== 'white')) return null;
  const el = shapeEl({ ...s, fill: null, stroke: 'black', width: 1 });
  el.setAttribute('class', 'ghost-outline');
  el.removeAttribute('stroke'); el.removeAttribute('stroke-width'); el.removeAttribute('fill');
  return el;
}
function drawShapesSvg(svg, p, { outlines }) {
  svg.setAttribute('viewBox', `0 0 ${p.w} ${p.h}`);
  svg.textContent = '';
  for (const s of p.shapes) {
    const el = shapeEl(s);
    el.dataset.id = s.id;
    svg.appendChild(el);
    if (outlines) { const o = outlineEl(s); if (o) svg.appendChild(o); }
  }
}

// ---------- lazy thumbnails ----------
const queue = new Set();
const inFlight = new Set(); // a canvas must never get two concurrent renders
let rendering = 0;
const observer = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (e.isIntersecting) queue.add(e.target); else queue.delete(e.target);
  }
  pump();
}, { rootMargin: '400px 0px' });

function pump() {
  while (rendering < 2 && queue.size) {
    const el = queue.values().next().value;
    queue.delete(el);
    const job = jobs.get(el);
    const p = job && job.info();
    if (!p || !el.isConnected) continue;
    const c = job.c;
    const key = thumbKey(p);
    if (inFlight.has(el)) continue;
    // turned back (undo) before its redraw began: the canvas is right again
    if (c.drawnKey === key) { c.canvas.style.visibility = ''; continue; }
    rendering++;
    inFlight.add(el);
    drawThumb(c, { ...p }, key)
      .then(() => { delete c.sheet.dataset.failed; })
      .catch(e => { console.error(e); c.sheet.dataset.failed = '無法顯示縮圖'; })
      .finally(() => {
        inFlight.delete(el);
        rendering--;
        const now = job.info();
        if (now && thumbKey(now) !== key) queue.add(el); // turned or adjusted while it was being drawn
        pump();
      });
  }
}
const facing = p => p.rot || p.turn || 0; // degrees; a page has one or the other
const thumbKey = p => `${p.src}:${p.index}:${p.rot || 0}:${p.turn || 0}:${p.zoom || 0}:${p.margin || 0}`;

// Draw page entry p as the output will show it — rotation, a picture's turn
// on its paper, 縮放 (scaled about the centre) and 白邊 (white bands at the edges), annotations off —
// at `scale` into `canvas`. Thumbnails, the editor and the image version
// all go through here, so they cannot disagree.
async function renderPage(page, p, scale, canvas, onTask) {
  const vp = page.getViewport({ scale, rotation: (page.rotate + (p.rot || 0)) % 360 });
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const W = canvas.width, H = canvas.height, k = 1 + (p.zoom || 0) / 100;
  const [a, b, c, d, e, f] = p.turn ? A.turnMatrix(p.size, 0, p.turn) : [1, 0, 0, 1, 0, 0];
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  const task = page.render({
    canvas, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.DISABLE,
    transform: k === 1 && !p.turn ? undefined : [k * a, k * b, k * c, k * d, k * e * scale + W * (1 - k) / 2, k * f * scale + H * (1 - k) / 2],
  });
  if (onTask) onTask(task);
  await task.promise;
  if (p.margin) {
    const bx = W * p.margin / 100, by = H * p.margin / 100;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#fff';
    g.fillRect(0, 0, bx, H); g.fillRect(W - bx, 0, bx, H);
    g.fillRect(0, 0, W, by); g.fillRect(0, H - by, W, by);
  }
}
async function drawThumb(c, p, key) {
  unlist(c.canvas); // about to be redrawn: no card may copy it under its old key meanwhile
  const fs = fitSize(p);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = Math.round(fs.w * dpr), H = Math.round(fs.h * dpr);
  const ready = drawnCanvas.get(key);
  if (ready && ready !== c.canvas && ready.width === W && ready.height === H && ready.isConnected) {
    c.canvas.width = W; c.canvas.height = H;
    c.canvas.getContext('2d').drawImage(ready, 0, 0);
  } else {
    const page = await S.sources.get(p.src).doc.getPage(p.index + 1);
    // annotations are not carried into the output (assemble.js), so not shown
    await renderPage(page, p, (fs.w / p.w) * dpr, c.canvas);
    page.cleanup(); // drop decoded images; a scanned page holds tens of MB
  }
  c.drawnKey = key;
  drawnCanvas.set(key, c.canvas);
  // turned meanwhile: stay hidden until pump() has drawn it again. An adjustment
  // does not hide it: the thumbnail follows the slider.
  const now = jobs.get(c.el).info();
  c.canvas.style.visibility = now && facing(now) === facing(p) ? '' : 'hidden';
}

// ---------- step 1: pick pages per file ----------
// Step 1 is a view of S.pages: a source page is ticked when some entry in
// S.pages shows it. Un-ticking parks those entries (shapes included) so
// ticking again brings them back; deleting in step 2 just removes them.
const pkey = (src, i) => src + ':' + i;
const isPicked = (src, i) => S.pages.some(p => p.src === src && p.index === i);
// Step 1 shows the source page as it is, so an entry's shapes only when it is
// not turned or adjusted (they are placed on the turned / adjusted page)
const plainShapes = e => (e && !e.turn && !e.rot && !e.zoom && !e.margin ? e.shapes : []);
function pick(src, i, on) {
  const key = pkey(src, i);
  if (!on) {
    const gone = S.pages.filter(p => p.src === src && p.index === i);
    if (!gone.length) return;
    S.parked.set(key, gone);
    S.pages = S.pages.filter(p => !(p.src === src && p.index === i));
    for (const p of gone) S.sel.delete(p.uid);
    return;
  }
  if (isPicked(src, i)) return;
  const g = S.sources.get(src).geoms[i];
  const back = (S.parked.get(key) || [{ src, index: i, w: g.w, h: g.h, rotate: g.rotate, shapes: [] }])
    .map(p => ({ ...p, uid: uid(), shapes: p.shapes.map(sh => ({ ...sh })) }));
  S.parked.delete(key);
  // back into file order: after the last earlier page of the same file,
  // else before its first later page, else before the first page of a file
  // that comes later in S.order, else at the end
  let at = -1;
  S.pages.forEach((p, k) => { if (p.src === src && p.index < i) at = k; });
  if (at >= 0) at += 1;
  else at = S.pages.findIndex(p => p.src === src && p.index > i);
  if (at < 0) { const r = S.order.indexOf(src); at = S.pages.findIndex(p => S.order.indexOf(p.src) > r); }
  if (at < 0) at = S.pages.length;
  S.pages.splice(at, 0, ...back);
}
function togglePick(src, i) {
  const on = !isPicked(src, i);
  commit(`${on ? '選回' : '不選'} ${pageName(S.sources.get(src), i)}`);
  pick(src, i, on);
  render();
}
function rangePick(src, from, to, on) {
  const a = Math.min(from, to), b = Math.max(from, to);
  const source = S.sources.get(src);
  commit(`${on ? '選回' : '不選'} ${source.name} 第 ${a + 1}～${b + 1} ${source.fileNames ? '張' : '頁'}`);
  for (let i = a; i <= b; i++) pick(src, i, on);
  render();
}
function pickAll(src, on) {
  const n = S.sources.get(src).geoms.length;
  if ([...Array(n).keys()].every(i => isPicked(src, i) === on)) return;
  commit(`${on ? '全選' : '全不選'} ${S.sources.get(src).name}`);
  for (let i = 0; i < n; i++) pick(src, i, on);
  render();
}

const groupEls = new Map(); // source id -> { el, tiles: [{ el, c }] }
function renderPicker() {
  const host = $('groups');
  for (const [id, g] of groupEls) g.el.hidden = !S.order.includes(id);
  S.order.forEach((id, pos) => {
    const src = S.sources.get(id);
    let g = groupEls.get(id);
    if (!g) {
      const el = document.createElement('section');
      el.className = 'group';
      el.dataset.src = id;
      el.innerHTML = '<header><button class="fold" aria-expanded="true"></button><span class="gname"></span><span class="gcount"></span>' +
        '<button class="btn small move" data-move="-1" aria-label="上移這份檔案" title="上移這份檔案">↑</button>' +
        '<button class="btn small move" data-move="1" aria-label="下移這份檔案" title="下移這份檔案">↓</button>' +
        '<button class="btn small" data-all="1">全選</button><button class="btn small" data-all="0">全不選</button></header><div class="tiles"></div>';
      el.querySelector('.gname').textContent = src.name;
      el.querySelector('.gname').title = src.fileNames ? `${src.name}，第一張 ${src.fileNames[0]}` : src.name;
      const tiles = src.geoms.map((geo, i) => {
        const t = document.createElement('div');
        t.className = 'tile';
        t.tabIndex = -1;
        t.dataset.key = pkey(id, i);
        t.innerHTML = '<div class="thumb"><div class="sheet"><canvas></canvas><svg></svg></div></div>' +
          '<label class="tick"><input type="checkbox"><span></span></label>';
        t.querySelector('.tick span').textContent = `第 ${i + 1} ${src.fileNames ? '張' : '頁'}`;
        const c = makeSheet(t, geo);
        watch(t, c, () => ({ src: id, index: i, w: geo.w, h: geo.h, rotate: geo.rotate }));
        return { el: t, c };
      });
      for (const t of tiles) el.querySelector('.tiles').appendChild(t.el);
      g = { el, tiles };
      groupEls.set(id, g);
    }
    // file order, ahead of any loading cards
    const at = host.querySelectorAll('.group:not([hidden])')[pos];
    if (at !== g.el) host.insertBefore(g.el, at || host.querySelector('.card.loading'));
    g.el.querySelector('[data-move="-1"]').disabled = pos === 0;
    g.el.querySelector('[data-move="1"]').disabled = pos === S.order.length - 1;
    const n = src.geoms.length;
    let picked = 0;
    g.tiles.forEach((t, i) => {
      const on = isPicked(id, i);
      if (on) picked++;
      t.el.classList.toggle('off', !on);
      t.el.querySelector('input').checked = on;
      t.el.classList.toggle('focus', S.focus === pkey(id, i));
      const entry = S.pages.find(p => p.src === id && p.index === i);
      drawShapesSvg(t.c.svg, { w: src.geoms[i].w, h: src.geoms[i].h, shapes: plainShapes(entry) }, { outlines: true });
    });
    const folded = S.collapsed.has(id);
    g.el.classList.toggle('folded', folded);
    g.el.querySelector('.fold').setAttribute('aria-expanded', !folded);
    g.el.querySelector('.fold').setAttribute('aria-label', folded ? '展開' : '收合');
    g.el.querySelector('.gcount').textContent = `已選 ${picked} / ${n} ${src.fileNames ? '張' : '頁'}`;
  });
}

// Move a whole file up or down. The output follows: pages are regrouped by
// file order, each file keeping its own step-2 order — a later move wins
// over an earlier interleaving in step 2, and the toast says so.
function moveFile(src, d) {
  const from = S.order.indexOf(src), to = from + d;
  if (from < 0 || to < 0 || to >= S.order.length) return;
  const name = S.sources.get(src).name;
  const runs = S.pages.filter((p, i) => i === 0 || p.src !== S.pages[i - 1].src).length;
  const files = new Set(S.pages.map(p => p.src)).size;
  commit(`移動 ${name}`);
  S.order.splice(to, 0, ...S.order.splice(from, 1));
  const rank = new Map(S.order.map((id, i) => [id, i]));
  S.pages = S.pages.map((p, i) => [p, i]).sort((a, b) => rank.get(a[0].src) - rank.get(b[0].src) || a[1] - b[1]).map(x => x[0]);
  render();
  toast(runs > files ? `已依新的檔案順序重排；步驟 2 的混排已打散（Ctrl+Z 可復原）` : `已把「${name}」${d < 0 ? '上移' : '下移'}`);
}

// a shift-press would otherwise start extending the text selection
for (const id of ['groups', 'grid']) $(id).addEventListener('mousedown', e => { if (e.shiftKey) e.preventDefault(); });
$('groups').addEventListener('click', e => {
  const group = e.target.closest('.group');
  if (!group) return;
  const src = group.dataset.src;
  if (e.target.closest('.fold')) {
    if (S.collapsed.has(src)) S.collapsed.delete(src); else S.collapsed.add(src);
    return render();
  }
  const mv = e.target.closest('[data-move]');
  if (mv) return moveFile(src, Number(mv.dataset.move));
  const all = e.target.closest('[data-all]');
  if (all) return pickAll(src, all.dataset.all === '1');
  const tile = e.target.closest('.tile');
  if (!tile) return;
  const [, i] = tile.dataset.key.split(':');
  const prev = S.focus;
  S.focus = tile.dataset.key;
  // Shift+click: every page from the last clicked one (same file) to this
  // one takes this page's new state — one undo step
  const [psrc, pi] = (prev || '').split(':');
  // On the label, cancel: it would toggle the box itself (state comes from
  // S.pages). On the box, don't: cancelling makes the browser put the old
  // tick back after render().
  const onBox = e.target.matches('.tick input');
  if (e.shiftKey && psrc === src) {
    if (!onBox) e.preventDefault();
    tile.focus({ preventScroll: true });
    return rangePick(src, Number(pi), Number(i), !isPicked(src, Number(i)));
  }
  if (e.target.closest('.tick')) {
    if (!onBox) e.preventDefault();
    return togglePick(src, Number(i));
  }
  tile.focus({ preventScroll: true });
  render();
});

// The big preview: the focused page drawn to fit the panel.
let pvTask = null, pvShown = null;
// Step 1 shows the focused source page; step 2 shows the last clicked page
// as it will be output (rotation, 縮放, 白邊, shapes), so adjustments too
// small to see on a thumbnail can be judged — zoomed in if needed.
let pvZoom = 1; // 1 = fit the panel; 2, 4 = 200 %, 400 %
function previewTarget() {
  if (S.step === 1) {
    if (!S.focus) return null;
    const [src, si] = S.focus.split(':');
    const source = S.sources.get(src);
    if (!source) return null;
    const i = Number(si), geo = source.geoms[i];
    const entry = S.pages.find(p => p.src === src && p.index === i);
    return {
      p: { src, index: i, w: geo.w, h: geo.h, rotate: geo.rotate, shapes: plainShapes(entry) },
      key: S.focus,
      label: `${source.fileNames ? source.fileNames[i] : `${source.name} · 第 ${i + 1} 頁`}${isPicked(src, i) ? '' : '（未選）'}`,
    };
  }
  const at = S.pages.findIndex(q => q.uid === S.anchor && S.sel.has(q.uid));
  const k = at >= 0 ? at : S.pages.findIndex(q => S.sel.has(q.uid));
  const p = S.pages[k >= 0 ? k : 0];
  if (!p) return null;
  const src = S.sources.get(p.src);
  return { p, key: p.uid + '|' + thumbKey(p), label: `第 ${S.pages.indexOf(p) + 1} 頁 · ${pageName(src, p.index)}` };
}
async function renderPreview() {
  if (!S.pvOpen) return;
  const t = previewTarget();
  if (!t) { $('pv-label').textContent = ''; $('pv-svg').textContent = ''; $('pv-canvas').width = 0; pvShown = null; return; }
  const { p } = t;
  $('pv-label').textContent = t.label;
  drawShapesSvg($('pv-svg'), p, { outlines: true });
  const stage = $('pv-stage');
  const fit = Math.min((stage.clientWidth - 24) / p.w, (stage.clientHeight - 24) / p.h);
  if (!(fit > 0)) return;
  const k = fit * pvZoom;
  $('pv-page').style.width = Math.round(p.w * k) + 'px';
  $('pv-page').style.height = Math.round(p.h * k) + 'px';
  stage.classList.toggle('zoomed', pvZoom > 1);
  const want = `${t.key}@${Math.round(k * 100)}`;
  if (pvShown === want) return;
  pvShown = want;
  if (pvTask) { pvTask.cancel(); pvTask = null; }
  const page = await S.sources.get(p.src).doc.getPage(p.index + 1);
  // cap the bitmap (~16 MP): 400 % of a big page would exceed canvas limits
  const scale = Math.min(k * Math.min(window.devicePixelRatio || 1, 2), Math.sqrt(16e6 / (p.w * p.h)));
  const off = document.createElement('canvas');
  try {
    await renderPage(page, p, scale, off, task => { pvTask = task; });
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') { console.error(e); pvShown = null; }
    return;
  } finally {
    page.cleanup();
  }
  if (pvShown !== want) return;
  const cv = $('pv-canvas');
  cv.width = off.width; cv.height = off.height;
  cv.getContext('2d').drawImage(off, 0, 0);
  cv.dataset.key = t.key;
}
for (const b of document.querySelectorAll('.pv-zoom button')) {
  b.onclick = () => {
    pvZoom = Number(b.dataset.z);
    for (const o of document.querySelectorAll('.pv-zoom button')) o.setAttribute('aria-pressed', o === b);
    pvShown = null;
    renderPreview();
  };
}
// drag to move around a zoomed page
let pan = null;
$('pv-stage').addEventListener('pointerdown', e => {
  if (pvZoom === 1 || e.button !== 0) return;
  pan = { x: e.clientX, y: e.clientY, l: $('pv-stage').scrollLeft, t: $('pv-stage').scrollTop };
  $('pv-stage').setPointerCapture(e.pointerId);
  $('pv-stage').classList.add('panning');
});
$('pv-stage').addEventListener('pointermove', e => {
  if (!pan) return;
  $('pv-stage').scrollLeft = pan.l - (e.clientX - pan.x);
  $('pv-stage').scrollTop = pan.t - (e.clientY - pan.y);
});
const endPan = () => { pan = null; $('pv-stage').classList.remove('panning'); };
$('pv-stage').addEventListener('pointerup', endPan);
$('pv-stage').addEventListener('pointercancel', endPan);
// one handle on the right edge, in the same place whether open or closed
$('pv-toggle').onclick = () => { S.pvOpen = !S.pvOpen; pvShown = null; render(); };
window.addEventListener('resize', () => { pvShown = null; renderPreview(); });

// visible tiles in reading order (folded groups skipped)
function moveFocus(d) {
  const tiles = [...document.querySelectorAll('#groups .group:not([hidden]):not(.folded) .tile')];
  if (!tiles.length) return;
  let k = tiles.findIndex(t => t.dataset.key === S.focus);
  k = k < 0 ? 0 : Math.max(0, Math.min(tiles.length - 1, k + d));
  S.focus = tiles[k].dataset.key;
  tiles[k].focus({ preventScroll: true });
  tiles[k].scrollIntoView({ block: 'nearest' });
  render();
}

function setStep(n) {
  if (S.step === n) return;
  S.step = n;
  S.sel.clear();
  pvShown = null;
  // the first files are still loading: their cards are all there is to see, so they come along
  if (!S.order.length) $(n === 1 ? 'groups' : 'grid').append(...document.querySelectorAll('.card.loading'));
  render();
}
$('step1-tab').onclick = () => setStep(1);
$('step2-tab').onclick = () => setStep(2);

// ---------- selection & drag-reorder ----------
const indexOf = id => S.pages.findIndex(p => p.uid === id);
let press = null; // { id, x, y, dragging, touch, cx, cy }

$('grid').addEventListener('pointerdown', e => {
  const el = e.target.closest('.card[data-uid]');
  if (!el || e.button !== 0) return;
  press = { id: el.dataset.uid, x: e.clientX, y: e.clientY, dragging: false, touch: e.pointerType === 'touch' };
  if (!press.touch) el.setPointerCapture(e.pointerId);
});
$('grid').addEventListener('pointermove', e => {
  if (!press) return;
  if (!press.dragging) {
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
    if (press.touch) { press = null; return; } // a finger moving is a scroll, not a reorder
    if (!S.sel.has(press.id)) { S.sel = new Set([press.id]); S.anchor = press.id; render(); }
    press.dragging = true;
    for (const id of S.sel) cards.get(id)?.el.classList.add('dragging');
    $('drag-ghost').textContent = `${S.sel.size} 頁`;
    $('drag-ghost').hidden = false;
    autoScroll.start();
  }
  press.cx = e.clientX; press.cy = e.clientY;
  $('drag-ghost').style.left = e.clientX + 14 + 'px';
  $('drag-ghost').style.top = e.clientY + 14 + 'px';
  updateInsert(e.clientX, e.clientY);
});
$('grid').addEventListener('pointerup', e => {
  if (!press) return;
  const p = press;
  press = null;
  if (p.dragging) return finishDrag(p);
  clickSelect(p.id, e);
});
$('grid').addEventListener('pointercancel', () => { if (press?.dragging) endDragUi(); press = null; insertAt = null; });
$('grid').addEventListener('dblclick', e => {
  const el = e.target.closest('.card[data-uid]');
  if (el && ctx.editorAvailable) ctx.openEditor(el.dataset.uid);
});
$('grid-wrap').addEventListener('pointerdown', e => {
  if (S.step === 2 && [$('grid-wrap'), $('grid'), $('main-col'), $('picker')].includes(e.target)) { S.sel.clear(); render(); }
});

function clickSelect(id, e) {
  if (e.ctrlKey || e.metaKey) {
    if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
    S.anchor = id;
  } else if (e.shiftKey && S.anchor && indexOf(S.anchor) >= 0) {
    const a = indexOf(S.anchor), b = indexOf(id);
    S.sel = new Set(S.pages.slice(Math.min(a, b), Math.max(a, b) + 1).map(p => p.uid));
  } else {
    S.sel = new Set([id]);
    S.anchor = id;
  }
  render();
}

// Insertion slot = index in S.pages before which the dragged block lands.
let insertAt = null;
function updateInsert(x, y) {
  const bar = $('insert-bar');
  const el = document.elementFromPoint(x, y)?.closest('.card[data-uid]');
  if (!el) { return; }
  const r = el.getBoundingClientRect();
  const after = x > r.left + r.width / 2;
  insertAt = indexOf(el.dataset.uid) + (after ? 1 : 0);
  bar.style.left = (after ? r.right + 6 : r.left - 9) + 'px';
  bar.style.top = r.top + 'px';
  bar.style.height = r.height + 'px';
  bar.hidden = false;
}
function endDragUi() {
  autoScroll.stop();
  $('drag-ghost').hidden = true;
  $('insert-bar').hidden = true;
  for (const c of cards.values()) c.el.classList.remove('dragging');
}
function finishDrag() {
  endDragUi();
  if (insertAt == null) return;
  const moving = S.pages.filter(p => S.sel.has(p.uid));
  const before = snapshot();
  let at = insertAt;
  for (let i = 0; i < insertAt; i++) if (S.sel.has(S.pages[i]?.uid)) at--;
  const rest = S.pages.filter(p => !S.sel.has(p.uid));
  const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
  insertAt = null;
  if (next.every((p, i) => p === S.pages[i])) return render();
  S.pages = next;
  commit(`移動 ${moving.length} 頁`, before);
  render();
}
const autoScroll = (() => {
  let raf = 0;
  function tick() {
    if (press?.dragging && press.cy != null) {
      const edge = 70, h = window.innerHeight;
      let v = 0;
      if (press.cy < edge) v = -(edge - press.cy) / 3;
      else if (press.cy > h - edge) v = (press.cy - (h - edge)) / 3;
      if (v) { window.scrollBy(0, v); updateInsert(press.cx, press.cy); }
    }
    raf = requestAnimationFrame(tick);
  }
  return { start() { if (!raf) raf = requestAnimationFrame(tick); }, stop() { cancelAnimationFrame(raf); raf = 0; } };
})();

// ---------- page commands ----------
function deleteSelected() {
  if (!S.sel.size) return;
  const n = S.sel.size;
  commit(`刪除 ${n} 頁`);
  for (const p of S.pages) if (S.sel.has(p.uid)) S.parked.delete(pkey(p.src, p.index));
  S.pages = S.pages.filter(p => !S.sel.has(p.uid));
  S.sel.clear();
  render();
}
// Turn a page 90° clockwise. Its shapes turn with it, so they stay on the
// same content: a display point (x, y) of a W×H page goes to (H − y, x).
// A picture page keeps its upright paper: the picture turns on it and is laid
// out again, and the shapes go where the picture under them goes (scaled too).
function rotateEntry(p) {
  const { sizes } = S.sources.get(p.src);
  if (sizes) {
    const from = p.turn || 0;
    p.size = sizes[p.index];
    p.turn = (from + 90) % 360;
    const m = A.turnMatrix(p.size, from, p.turn, p.zoom);
    for (const s of p.shapes) Object.assign(s, A.turnShape(s, m, p.w, p.h));
    return;
  }
  const H = p.h;
  for (const s of p.shapes) {
    const n = { x1: H - s.y1, y1: s.x1, x2: H - s.y2, y2: s.x2 };
    if (s.type !== 'line') Object.assign(n, { x1: Math.min(n.x1, n.x2), x2: Math.max(n.x1, n.x2), y1: Math.min(n.y1, n.y2), y2: Math.max(n.y1, n.y2) });
    Object.assign(s, n);
  }
  [p.w, p.h] = [p.h, p.w];
  p.rot = ((p.rot || 0) + 90) % 360;
  p.rotate = (p.rotate + 90) % 360;
}
// ---------- 頁面調整: 縮放 −10…+10 %, 白邊 0…10 % ----------
const adjLabel = p => [p.zoom ? `縮放 ${p.zoom > 0 ? '+' : ''}${p.zoom}%` : '', p.margin ? `白邊 ${p.margin}%` : ''].filter(Boolean).join('・');
let adjBefore = null; // snapshot taken when a slider drag starts; committed on release
function adjustTargets() { return S.pages.filter(p => S.sel.has(p.uid)); }
// Several pages with different values: the slider cannot show them all, so
// the number reads 不一致 and a note gives the range; dragging sets them all
// to one value (the usual "mixed" convention, not a warning).
const fmtZoom = v => `${v > 0 ? '+' : ''}${v}%`, fmtMargin = v => `${v}%`;
function syncAdjustPanel() {
  const t = adjustTargets();
  $('adjust').classList.toggle('off', !t.length);
  $('adj-zoom').disabled = $('adj-margin').disabled = $('adj-reset').disabled = !t.length;
  if (!t.length) { $('adj-for').textContent = '先在左邊點選要調整的頁面'; $('adj-mixed').hidden = true; return; }
  $('adj-for').textContent = `套用到選取的 ${t.length} 頁`;
  const notes = [];
  for (const [field, id, fmt, name] of [['zoom', 'adj-zoom', fmtZoom, '縮放'], ['margin', 'adj-margin', fmtMargin, '白邊']]) {
    const vals = t.map(p => p[field] || 0);
    const lo = Math.min(...vals), hi = Math.max(...vals), mixed = lo !== hi;
    $(id).closest('.adj-row').classList.toggle('mixed', mixed);
    if (!adjBefore) $(id).value = vals[0]; // mid-drag the slider owns its value
    $(id + '-out').textContent = mixed ? '不一致' : fmt(vals[0]);
    if (mixed) notes.push(`${name} ${fmt(lo)}～${fmt(hi)}`);
  }
  $('adj-mixed').hidden = !notes.length;
  $('adj-mixed').textContent = notes.length ? `選取的頁面數值不同（${notes.join('；')}）。拖動滑桿會全部設成同一個值。` : '';
}
function applyAdjust(field, value) {
  if (!adjBefore) adjBefore = snapshot();
  for (const p of adjustTargets()) p[field] = value;
  syncAdjustPanel();
  renderGrid(); // live thumbnails
  renderPreview(); // and the big preview
}
function commitAdjust() {
  if (!adjBefore) return;
  const before = adjBefore;
  adjBefore = null;
  const changed = JSON.stringify(before) !== JSON.stringify(snapshot());
  if (changed) commit(`調整 ${adjustTargets().length} 頁`, before);
  render();
}
for (const [id, field] of [['adj-zoom', 'zoom'], ['adj-margin', 'margin']]) {
  $(id).addEventListener('input', e => applyAdjust(field, Number(e.target.value)));
  $(id).addEventListener('change', commitAdjust);
}
$('adj-reset').onclick = () => {
  const t = adjustTargets();
  if (!t.some(p => p.zoom || p.margin)) return;
  commit(`重設 ${t.length} 頁的調整`);
  for (const p of t) { p.zoom = 0; p.margin = 0; }
  render();
};
// 頁面調整 opens the side preview (if closed) and puts the focus on the sliders
$('adjust-btn').onclick = () => {
  if (!S.pvOpen) { S.pvOpen = true; pvShown = null; render(); }
  $('adj-zoom').focus();
};

function rotateSelected() {
  if (!S.sel.size) return;
  commit(`向右轉 ${S.sel.size} 頁`);
  for (const p of S.pages) if (S.sel.has(p.uid)) rotateEntry(p);
  render();
}
function duplicateSelected() {
  if (!S.sel.size) return;
  commit(`複製 ${S.sel.size} 頁`);
  const chosen = S.pages.filter(p => S.sel.has(p.uid));
  const copies = chosen.map(p => ({ ...p, uid: uid(), shapes: p.shapes.map(s => ({ ...s, id: 'h' + (nextId++) })) }));
  const last = Math.max(...chosen.map(p => indexOf(p.uid)));
  S.pages.splice(last + 1, 0, ...copies);
  S.sel = new Set(copies.map(p => p.uid));
  S.anchor = copies[0].uid;
  render();
}
// ---------- image-version output ----------
const RASTER_JPEG_QUALITY = 0.92;
const MAX_CANVAS_SIDE = 16384; // browsers refuse larger canvases
// The image version holds every page's JPEG in memory and copies the whole
// file twice more (save, Blob): at the peak ~3x the output size (measured:
// 1.18 GB of output, +3.4 GB). Past this the tab may crash and take
// the unsaved work with it, so download() stops first. Tests lower it.
const RASTER_MAX_BYTES = 500e6;

// Each page drawn by pdf.js at `dpi` (rotation applied), the shapes burned in
// with the very SVG the preview shows, then one JPEG per page in a fresh PDF.
// Nothing but pixels is carried over: the print matches the preview, and no
// object of a deleted page (or text under a white box) can come along.
async function pageJpeg(p, dpi, paper) {
  const page = await S.sources.get(p.src).doc.getPage(p.index + 1);
  const canvas = document.createElement('canvas');
  const g = canvas.getContext('2d');
  try {
    // on a chosen paper the page prints scaled by fit.s: render it at that size
    await renderPage(page, p, Math.min((paper ? A.paperFit(paper, p.w, p.h).s : 1) * dpi / 72, MAX_CANVAS_SIDE / Math.max(p.w, p.h)), canvas);
  } finally {
    page.cleanup();
  }
  if (p.shapes.length) await burnShapes(g, p, canvas.width, canvas.height);
  // 縮放至紙張: the page image, scaled to fit, centred on white paper
  const fit = paper && A.paperFit(paper, p.w, p.h);
  let sheet = canvas, pw = p.w, ph = p.h;
  if (fit) {
    pw = fit.D.w; ph = fit.D.h;
    sheet = document.createElement('canvas');
    sheet.width = Math.round(Math.min(pw * dpi / 72, MAX_CANVAS_SIDE));
    sheet.height = Math.round(sheet.width * ph / pw);
    const k = sheet.width / pw, sg = sheet.getContext('2d');
    sg.fillStyle = '#fff';
    sg.fillRect(0, 0, sheet.width, sheet.height);
    sg.drawImage(canvas, fit.ox * k, fit.oy * k, p.w * fit.s * k, p.h * fit.s * k);
    canvas.width = canvas.height = 0;
  }
  const blob = await new Promise(r => sheet.toBlob(r, 'image/jpeg', RASTER_JPEG_QUALITY));
  sheet.width = sheet.height = 0; // free the bitmap before the next page
  return { blob, pw, ph };
}
async function rasterize(pages, dpi, onProgress, paper) {
  const out = await window.PDFLib.PDFDocument.create();
  let held = 0;
  for (let i = 0; i < pages.length; i++) {
    onProgress(i + 1, pages.length);
    const { blob, pw, ph } = await pageJpeg(pages[i], dpi, paper);
    // the estimate can be fooled (sparse sample pages): stop before save() copies it all
    if ((held += blob.size) > ctx.rasterMaxBytes) throw new Error(`raster too big at page ${i + 1} of ${pages.length}`);
    const img = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    out.addPage([pw, ph]).drawImage(img, { x: 0, y: 0, width: pw, height: ph });
  }
  return out.save();
}
// Output size of the image version: the first, middle and last page drawn
// for real, their bytes per printed area times the area of all pages (an A3
// page makes about twice the bytes of an A4 one).
async function estimateRaster(pages, dpi, paper) {
  const area = p => { const f = paper && A.paperFit(paper, p.w, p.h); return f ? f.D.w * f.D.h : p.w * p.h; };
  const n = pages.length, sample = [...new Set([0, n >> 1, n - 1])];
  let bytes = 0, sampled = 0;
  for (const i of sample) { bytes += (await pageJpeg(pages[i], dpi, paper)).blob.size; sampled += area(pages[i]); }
  return bytes / sampled * pages.reduce((s, p) => s + area(p), 0);
}
async function burnShapes(g, p, w, h) {
  const svg = document.createElementNS(SVGNS, 'svg');
  drawShapesSvg(svg, p, { outlines: false }); // dashed outlines are screen-only
  svg.setAttribute('xmlns', SVGNS);
  svg.setAttribute('width', w);
  svg.setAttribute('height', h);
  svg.setAttribute('preserveAspectRatio', 'none');
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    g.drawImage(img, 0, 0, w, h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

const tooBig = (what, dpi) => `${what}，檔案太大：瀏覽器可能記憶體不足、整個分頁當掉，還沒下載的進度會消失，所以先不產生。` +
  (dpi > 300 ? '請改用 300 dpi，或減少頁數、分次下載。' : '請減少頁數、分次下載，或改用「原始」。');
// dpi 0 = original (vector) output; 300 / 600 = image version
async function download(dpi = 0, paperName = '') {
  const paper = A.paperPt(paperName);
  if (!S.pages.length || S.busy) return;
  S.busy = true;
  const btn = $('download-btn');
  btn.textContent = '產生中…';
  render();
  // let "產生中…" paint before the main thread is busy assembling
  await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
  try {
    const pages = snapshot(); // edits made while assembling must not leak into this file
    const rev = S.rev;
    const used = new Set(pages.map(p => p.src));
    let bytes;
    if (dpi) {
      btn.textContent = '估算檔案大小…';
      let est;
      try {
        est = await estimateRaster(pages, dpi, paper);
      } catch (e) {
        console.error(e);
        return showErrors(['無法預估圖片版的檔案大小，為了不讓分頁因記憶體不足而當掉，先不產生檔案。頁面都還在，可以再試一次或改用「原始」；還是失敗請截圖給提供這個工具的人。']);
      }
      if (est > ctx.rasterMaxBytes) return showErrors([tooBig(`圖片版預估約 ${Math.round(est / 1e6)} MB（${pages.length} 頁・${dpi} dpi）`, dpi)]);
      // page images at the dpi they will print at on the chosen paper
      bytes = await rasterize(pages, dpi, (i, n) => { btn.textContent = `產生中… ${i}/${n}`; }, paper);
    } else {
      const sources = [...S.sources.values()].filter(s => used.has(s.id)).map(s => ({ id: s.id, bytes: s.bytes.slice() }));
      bytes = (await inWorker({ op: 'assemble', sources, pages, paper }, sources.map(s => s.bytes.buffer))).bytes;
    }
    const first0 = S.sources.get(pages[0].src);
    const first = first0.fileNames ? stripExt(first0.fileNames[pages[0].index]) : first0.name.replace(/\.pdf$/i, '');
    const name = `${first}-${used.size > 1 ? '合併' : '整理'}${paper ? `-${paperName}` : ''}${dpi ? `-圖片${dpi}dpi` : ''}.pdf`;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (S.rev === rev) S.dirty = false; // otherwise newer edits are not in this file
    toast('已下載：' + name);
  } catch (e) {
    console.error(e);
    const msg = (e && e.message) || '';
    const at = /^raster too big at page (\d+) of (\d+)/.exec(msg);
    if (at) return showErrors([tooBig(`圖片版做到第 ${at[1]} 頁（共 ${at[2]} 頁・${dpi} dpi）已超過 ${Math.round(ctx.rasterMaxBytes / 1e6)} MB`, dpi)]);
    // refusals that protect what the user deleted get their own wording
    const why = /cannot be checked/.test(msg) ? '這份 PDF 有頁面的內容格式沒辦法檢查，為了不把刪掉的頁面一起帶出去，先不產生檔案。可以把檔案交給提供這個工具的人看看。'
      : /not chosen/.test(msg) ? '輸出檔會帶到沒選的頁面，已停止。可以把檔案交給提供這個工具的人看看。'
        : '頁面都還在，可以再按一次下載；還是失敗請截圖給提供這個工具的人。';
    showErrors([`產生 PDF 失敗：${why}　${msg}`]);
  } finally {
    S.busy = false;
    btn.textContent = '下載 PDF';
    render();
  }
}
$('delete-btn').onclick = deleteSelected;
$('rotate-btn').onclick = rotateSelected;
$('dup-btn').onclick = duplicateSelected;
$('add-btn').onclick = () => $('file-input').click();
$('undo-btn').onclick = undo;
$('download-btn').onclick = () => {
  if (!S.pages.length || S.busy) return;
  $('dl-dialog').querySelector('input[value="0"]').checked = true; // default: original
  $('dl-paper').value = ''; // default: each page keeps its size
  $('dl-dialog').showModal();
};
$('dl-dialog').addEventListener('close', () => {
  if ($('dl-dialog').returnValue !== 'ok') return;
  download(Number($('dl-dialog').querySelector('input[name="q"]:checked').value), $('dl-paper').value);
});
$('edit-btn').onclick = () => {
  const id = [...S.sel][0] || S.pages[0]?.uid;
  if (id && ctx.editorAvailable) ctx.openEditor(id);
};

document.addEventListener('keydown', e => {
  if (ctx.editorOpen() || $('dl-dialog').open) return; // those have their own keys
  if (e.target.closest && e.target.closest('textarea, input:not([type=checkbox])')) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (S.step === 1) {
    if (e.target.closest && e.target.closest('button')) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); moveFocus(1); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); moveFocus(-1); }
    else if (e.key === ' ') {
      // the page whose checkbox has the keyboard focus, else the previewed one
      const key = (e.target.closest && e.target.closest('.group:not([hidden]) .tile')?.dataset.key) || S.focus;
      if (key) { e.preventDefault(); const [src, i] = key.split(':'); togglePick(src, Number(i)); }
    }
    return;
  }
  if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); S.sel = new Set(S.pages.map(p => p.uid)); render(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { if (S.sel.size) { e.preventDefault(); deleteSelected(); } }
  else if (e.key === 'Escape') { S.sel.clear(); render(); }
  else if ((e.key === 'r' || e.key === 'R') && !mod && S.sel.size) { e.preventDefault(); rotateSelected(); }
});

// Shared with the shape editor (editor.js). estimateRaster and rasterMaxBytes
// are test hooks: download() reads the limit from here so tests can lower it.
export const ctx = {
  S, pdfjsLib, A, setStep, renderPage, snapshot, estimateRaster, rasterMaxBytes: RASTER_MAX_BYTES, commit, undo, render, toast, drawShapesSvg, shapeEl, outlineEl, newId: () => 'h' + (nextId++),
  editorAvailable: false,
  editorOpen: () => false,
  editorGesture: () => false,
  openEditor: () => {},
  onUndo: () => {},
};
window.__pdfTool = ctx; // test hook, and boot-check.js's "the tool loaded" signal
render();
