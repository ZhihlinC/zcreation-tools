// Mutation check: break the implementation on purpose (in a temp copy; repo
// files are never touched) and confirm the tests FAIL. A mutation the tests
// do not catch is reported as SURVIVED. Each `find` must occur exactly once,
// so a mutation can never silently be a no-op.
//   node mutation-check.js            # Node-suite mutations (fast)
//   node mutation-check.js --browser  # plus browser-suite mutations (~1 min each)
//   … --only <regex>                  # just the mutations whose description matches
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PDF = path.resolve(__dirname, '../../site/pdf');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-mut-'));

const M = [
  // ---- assemble.js, Node suite
  { file: 'assemble.js', what: 'rot 0: y not flipped', find: 'case 0: return [x + dx, y + h - dy];', replace: 'case 0: return [x + dx, y + dy];' },
  { file: 'assemble.js', what: 'rot 90 formula wrong', find: 'case 90: return [x + dy, y + dx];', replace: 'case 90: return [x + dy, y + h - dx];' },
  { file: 'assemble.js', what: 'rot 180 formula wrong', find: 'case 180: return [x + w - dx, y + dy];', replace: 'case 180: return [x + dx, y + dy];' },
  { file: 'assemble.js', what: 'rot 270 formula wrong', find: 'case 270: return [x + w - dy, y + h - dx];', replace: 'case 270: return [x + dy, y + h - dx];' },
  { file: 'assemble.js', what: 'CropBox offset ignored', find: 'const { x, y, w, h } = g.box;\n    switch (g.rotate)', replace: 'const { w, h } = g.box, x = 0, y = 0;\n    switch (g.rotate)' },
  { file: 'assemble.js', what: 'ellipse radii not swapped on 90/270', find: 'xScale: r.w / 2, yScale: r.h / 2', replace: 'xScale: Math.abs(s.x2 - s.x1) / 2, yScale: Math.abs(s.y2 - s.y1) / 2' },
  { file: 'assemble.js', what: 'rounded rect: y not flipped', find: '{ x: r.x, y: r.y + r.h, color: fill', replace: '{ x: r.x, y: r.y, color: fill' },
  { file: 'assemble.js', what: 'border width ignored', find: 'const borderWidth = stroke ? s.width : 0;', replace: 'const borderWidth = stroke ? 1 : 0;' },
  { file: 'assemble.js', what: 'page order reversed', find: 'const page = out.addPage(copied.get(', replace: 'const page = out.insertPage(0, copied.get(' },
  { file: 'assemble.js', what: 'shapes drawn on the first page', find: 'for (const s of p.shapes) drawShape(PDFLib, page, s, g);', replace: 'for (const s of p.shapes) drawShape(PDFLib, out.getPage(0), s, pageGeom(out.getPage(0)));' },
  { file: 'assemble.js', what: 'duplicates copied in one call (shared Contents)', find: "const g = p.src + '#' + occ[i];", replace: "const g = p.src + '#0';" },
  { file: 'assemble.js', what: 'shared Contents array not cloned', find: 'if (v instanceof PDFLib.PDFArray) page.node.set(C, v.clone(out.context));', replace: 'if (v instanceof PDFLib.PDFArray) {}' },
  { file: 'assemble.js', what: 'source sanitising removed', find: '      sanitize(PDFLib, doc);\n', replace: '' },
  { file: 'assemble.js', what: 'page key allow-list removed', find: 'for (const k of node.keys()) if (!PAGE_KEYS.has(k.decodeText())) node.delete(k);', replace: '' },
  { file: 'assemble.js', what: 'Resources not pruned', find: "if (res instanceof PDFDict) node.set(N('Resources'), prune(res, namesOf(streams, where), where));", replace: '' },
  { file: 'assemble.js', what: 'drawers without own Resources not followed', find: 'for (const n of namesOf(d.streams, where)) if (!used.has(n)) { used.add(n); grew = true; }', replace: '' },
  { file: 'assemble.js', what: 'all annotations kept', find: "if (!(a instanceof PDFDict) || nameOf(a.lookup(N('Subtype'))) !== 'Link') continue;", replace: 'if (!(a instanceof PDFDict)) continue; links.push(annots.get(i)); continue;' },
  { file: 'assemble.js', what: 'fail-closed page count removed', find: 'if (n !== pages.length) throw', replace: 'if (false) throw' },
  { file: 'assemble.js', what: 'pdf.js/pdf-lib page count disagreement accepted', find: 'if (count !== doc.numPages) throw', replace: 'if (false) throw' },
  { file: 'assemble.js', what: '/Rotate 45 not treated as 0', find: '    if (r % 90 !== 0) r = 0;\n', replace: '' },
  { file: 'assemble.js', what: 'inverted MediaBox not normalised', find: 'const norm = b => [Math.min(b.x, b.x + b.width), Math.min(b.y, b.y + b.height), Math.max(b.x, b.x + b.width), Math.max(b.y, b.y + b.height)];', replace: 'const norm = b => [b.x, b.y, b.x + b.width, b.y + b.height];' },
  { file: 'assemble.js', what: 'geometry guard removed', find: 'if (p.w != null && !(', replace: 'if (false && !(' },
  { file: 'assemble.js', what: 'owner-password-only PDFs accepted', find: 'if ((await doc.getPermissions()) !== null)', replace: 'if (false)' },
  { file: 'assemble.js', what: "caller's buffer handed to pdf.js (detached)", find: '{ data: bytes.slice() }', replace: '{ data: bytes }' },
  { file: 'assemble.js', what: 'lexer does not skip strings', find: "if (c === '(') { // literal string", replace: 'if (false) { // literal string' },
  { file: 'assemble.js', what: 'lexer uses JS whitespace', find: "const WS = '\\x00\\t\\n\\f\\r '", replace: "const WS = '\\t\\n\\f\\r \\xa0\\x0b'" },
  { file: 'assemble.js', what: 'soft-mask forms not followed', find: 'if (g instanceof PDFStream) return { holder: g.dict, streams: [g] };', replace: '' },
  { file: 'assemble.js', what: 'undecodable content kept instead of refused', find: 'if (!b) throw new Error(', replace: "if (!b) return ''; if (0) throw new Error(" },
  { file: 'assemble.js', what: 'private keys on kept objects not scrubbed', find: 'if (dict) for (const k of PRIVATE_KEYS) dict.delete(N(k));', replace: '' },
  { file: 'assemble.js', what: 'Default colour spaces pruned', find: "&& !(cat === 'ColorSpace' && DEFAULT_SPACES.includes(nm))", replace: '' },
  { file: 'assemble.js', what: 'hidden layers not restored', find: '    restoreLayers(PDFLib, doc);\n', replace: '' },
  { file: 'assemble.js', what: 'content stream dict not allow-listed', find: 'for (const s of streams) keepOnly(s.dict, STREAM_KEYS);', replace: '' },
  { file: 'assemble.js', what: '縮放 about the origin, not the centre', find: '[k, 0, 0, k, cx * (1 - k), cy * (1 - k)]', replace: '[k, 0, 0, k, 0, 0]' },
  { file: 'assemble.js', what: '白邊 left out of the output', find: '        if (p.margin) whiteMargin(PDFLib, page, g, p.margin);\n', replace: '' },
  { file: 'assemble.js', what: '白邊 bands sized from the wrong side', find: 'const bx = w * pct / 100, by = h * pct / 100;', replace: 'const bx = h * pct / 100, by = w * pct / 100;' },
  { file: 'assemble.js', what: 'paper: content not centred', find: 'np.drawPage(emb, { x: (U.w - g.box.w * s) / 2, y: (U.h - g.box.h * s) / 2,', replace: 'np.drawPage(emb, { x: 0, y: 0,' },
  { file: 'assemble.js', what: 'paper: always portrait', find: 'const D = w > h ? { w: hi, h: lo } : { w: lo, h: hi };', replace: 'const D = { w: lo, h: hi };' },
  { file: 'assemble.js', what: 'paper: content stretched to fill (not uniform)', find: 'np.drawPage(emb, { x: (U.w - g.box.w * s) / 2, y: (U.h - g.box.h * s) / 2, xScale: s, yScale: s });', replace: 'np.drawPage(emb, { x: 0, y: 0, xScale: U.w / g.box.w, yScale: U.h / g.box.h });' },
  { file: 'assemble.js', what: 'paper: ISO B4 instead of JIS', find: 'B4: [257, 364]', replace: 'B4: [250, 353]' },
  // ---- app.js / editor.js, browser suite
  { file: 'app.js', suite: 'browser', what: 'window drop guard removed', find: "window.addEventListener('dragover', e => { e.preventDefault();", replace: "window.addEventListener('dragover', e => {" },
  { file: 'app.js', suite: 'browser', what: 'cmaps not configured', find: "  cMapUrl: new URL('./vendor/cmaps/', import.meta.url).href,\n", replace: '' },
  { file: 'app.js', suite: 'browser', what: 'duplicate shares shapes with original', find: "shapes: p.shapes.map(s => ({ ...s, id: 'h' + (nextId++) })) }));", replace: 'shapes: p.shapes }));' },
  { file: 'editor.js', suite: 'browser', what: 'move/resize undo snapshot taken after the drag', find: "ctx.commit(a.mode === 'move' ? '移動圖形' : '縮放圖形', before);", replace: "ctx.commit(a.mode === 'move' ? '移動圖形' : '縮放圖形');" },
  { file: 'assemble.js', what: 'user rotation ignored in the output', find: '      if (p.rot) page.setRotation(', replace: '      if (false) page.setRotation(' },
  { file: 'app.js', suite: 'browser', what: 'rotating does not turn the shapes', find: 'const n = { x1: H - s.y1, y1: s.x1, x2: H - s.y2, y2: s.x2 };', replace: 'const n = { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 };' },
  { file: 'app.js', suite: 'browser', what: 'image version ignores the rotation', find: 'const vp = page.getViewport({ scale, rotation: (page.rotate + (p.rot || 0)) % 360 });', replace: 'const vp = page.getViewport({ scale });' },
  { file: 'app.js', suite: 'browser', what: 'mixed values shown as the first page value', find: 'const lo = Math.min(...vals), hi = Math.max(...vals), mixed = lo !== hi;', replace: 'const lo = Math.min(...vals), hi = Math.max(...vals), mixed = false;' },
  { file: 'app.js', suite: 'browser', what: 'side preview not live while a slider moves', find: '  renderPreview(); // and the big preview\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'side preview zoom ignored', find: '  const k = fit * pvZoom;', replace: '  const k = fit;' },
  { file: 'app.js', suite: 'browser', what: 'image version ignores the paper', find: '  const fit = paper && A.paperFit(paper, p.w, p.h);', replace: '  const fit = null;' },
  { file: 'app.js', suite: 'browser', what: 'moving a file does not regroup the output', find: '  S.pages = S.pages.map((p, i) => [p, i]).sort(', replace: '  if (0) S.pages = S.pages.map((p, i) => [p, i]).sort(' },
  { file: 'app.js', suite: 'browser', what: 'undo forgets the file order', find: '  S.order = u.order;\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'step 1: shift+click ignored (single toggle)', find: 'if (e.shiftKey && psrc === src) {', replace: 'if (false && e.shiftKey && psrc === src) {' },
  { file: 'app.js', suite: 'browser', what: 'step 1: re-ticked page goes to the end, not back in file order', find: '  S.pages.splice(at, 0, ...back);', replace: '  S.pages.push(...back);' },
  { file: 'app.js', suite: 'browser', what: 'step 1: un-ticking forgets the shapes', find: '    S.parked.set(key, gone);\n', replace: '' },
  // ---- 縮放 on single-stream pages; paper output
  { file: 'assemble.js', what: 'single-stream /Contents left as is (縮放 silently lost)', find: '          else if (v instanceof PDFLib.PDFStream) page.node.set(C, out.context.obj([contents]));\n', replace: '' },
  { file: 'assemble.js', what: 'paper: page without /Contents embedded anyway', find: '      if (!page.node.Contents()) continue; // a blank page with no content: embedPage would throw\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'undo forgets the parked pages', find: '  S.parked = u.parked;\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'undo keeps the focus on a file whose add was undone', find: "  if (S.focus && !S.order.includes(S.focus.split(':')[0])) S.focus = null; // its file's add was undone\n", replace: '' },
  { file: 'app.js', suite: 'browser', what: 'arrow keys walk into a hidden group', find: "'#groups .group:not([hidden]):not(.folded) .tile'", replace: "'#groups .group:not(.folded) .tile'" },
  { file: 'app.js', suite: 'browser', what: 're-ticking an emptied file puts it at the end', find: '  if (at < 0) { const r = S.order.indexOf(src); at = S.pages.findIndex(p => S.order.indexOf(p.src) > r); }\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'Space toggles the previewed page, not the focused checkbox', find: "(e.target.closest && e.target.closest('.group:not([hidden]) .tile')?.dataset.key) || S.focus", replace: 'S.focus' },
  { file: 'app.js', suite: 'browser', what: 'a file load replaces the selection a slider is dragging', find: 'if (alive.length && !keepSel && !adjBefore)', replace: 'if (alive.length)' },
  { file: 'app.js', suite: 'browser', what: 'first add: the loading card stays in the hidden column', find: "  renderChrome(); // the first file: from the start screen to the column the card is in\n", replace: "  $('empty').hidden = true;\n" },
  { file: 'app.js', suite: 'browser', what: 'first add: no start screen after a PDF that fails', find: '      loading.remove();\n      renderChrome(); // nothing added: back to the start screen\n', replace: '      loading.remove();\n' },
  { file: 'app.js', suite: 'browser', what: 'first add: no start screen after pictures that all fail', find: '    loading.remove();\n    renderChrome(); // nothing added: back to the start screen\n', replace: '    loading.remove();\n' },
  { file: 'app.js', suite: 'browser', what: 'first add: the loading card does not come along to the other step', find: "  if (!S.order.length) $(n === 1 ? 'groups' : 'grid').append(...document.querySelectorAll('.card.loading'));\n", replace: '' },
  { file: 'app.js', suite: 'browser', what: 'first add: the loading card does not come back to step 1', find: "$(n === 1 ? 'groups' : 'grid').append(", replace: "$('grid').append(" },
  { file: 'app.js', suite: 'browser', what: 'a file that starts loading closes the open slider undo step', find: "  renderChrome(); // the first file: from the start screen", replace: "  commitAdjust();\n  renderChrome(); // the first file: from the start screen" },
  { file: 'app.js', suite: 'browser', what: 'first add: 下載 can be pressed before there is a page', find: "$('download-btn').disabled = !n || S.busy;", replace: "$('download-btn').disabled = S.busy;" },
  { file: 'app.js', suite: 'browser', what: 'a redraw during a drag writes the slider', find: 'if (!adjBefore) $(id).value = vals[0]; // mid-drag', replace: '$(id).value = vals[0]; // mid-drag' },
  { file: 'app.js', suite: 'browser', what: 'a file load does not close the open slider undo step', find: '  if (sliding) commitAdjust();\n', replace: '' },
  { file: 'editor.js', suite: 'browser', what: 'editor undo does not redraw an un-rotated page', find: '  if (shownAs(page()) !== E.shown) showPage(); else refresh();', replace: '  refresh();' },
  { file: 'app.js', suite: 'browser', what: 'preview / image version ignore 縮放', find: '  const W = canvas.width, H = canvas.height, k = 1 + (p.zoom || 0) / 100;', replace: '  const W = canvas.width, H = canvas.height, k = 1;' },
  { file: 'app.js', suite: 'browser', what: 'preview / image version ignore 白邊', find: '  if (p.margin) {\n    const bx = W * p.margin / 100', replace: '  if (false) {\n    const bx = W * p.margin / 100' },
  { file: 'app.js', suite: 'browser', what: 'upload check parses on the page thread', find: ', { pageCount: workerPageCount });', replace: ');' },
  { file: 'app.js', suite: 'browser', what: 'download assembled on the page thread', find: "bytes = (await inWorker({ op: 'assemble', sources, pages, paper }, sources.map(s => s.bytes.buffer))).bytes;", replace: 'bytes = await A.assemble(window.PDFLib, sources, pages, { paper });' },
  { file: 'app.js', suite: 'browser', what: 'image version ignores the chosen dpi', find: ': 1) * dpi / 72, MAX_CANVAS_SIDE', replace: ': 1) * 1, MAX_CANVAS_SIDE' },
  { file: 'app.js', suite: 'browser', what: 'image version does not burn the shapes in', find: 'if (p.shapes.length) await burnShapes(g, p, canvas.width, canvas.height);', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'download dialog does not default to the original', find: `querySelector('input[value="0"]').checked = true;`, replace: `querySelector('input[value="300"]').checked = true;` },
  { file: 'app.js', suite: 'browser', what: 'thumbnails render annotations (preview ≠ output)', find: 'canvas, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.DISABLE,', replace: 'canvas, viewport: vp,' },
  // ---- screen matches output; paper centring; 圖片版 memory gate
  { file: 'app.js', suite: 'browser', what: 'thumbnail cache keeps a redrawn canvas under its old key', find: '  unlist(c.canvas); // about to be redrawn: no card may copy it under its old key meanwhile\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'step-1 tile draws a turned page\'s shapes on the unturned page', find: 'shapes: plainShapes(entry) }, { outlines: true });', replace: 'shapes: entry ? entry.shapes : [] }, { outlines: true });' },
  { file: 'app.js', suite: 'browser', what: 'click on the tick box cancelled (old tick comes back)', find: "  if (e.target.closest('.tick')) {\n    if (!onBox) e.preventDefault();", replace: "  if (e.target.closest('.tick')) {\n    e.preventDefault();" },
  { file: 'app.js', suite: 'browser', what: 'shift+click on the tick box cancelled (old tick comes back)', find: '    if (!onBox) e.preventDefault();\n    tile.focus', replace: '    e.preventDefault();\n    tile.focus' },
  { file: 'app.js', suite: 'browser', what: 'no leave warning when every page is un-ticked', find: '(S.pages.length || S.parked.size) && S.dirty', replace: 'S.pages.length && S.dirty' },
  { file: 'assemble.js', suite: 'browser', what: 'paper: image version not centred side to side (ox 0)', find: 'ox: (D.w - w * s) / 2', replace: 'ox: 0' },
  { file: 'assemble.js', suite: 'browser', what: 'paper: image version not centred top to bottom (oy 0)', find: 'oy: (D.h - h * s) / 2', replace: 'oy: 0' },
  { file: 'app.js', suite: 'browser', what: '圖片版 size gate removed', find: 'if (est > ctx.rasterMaxBytes) return showErrors(', replace: 'if (false) return showErrors(' },
  { file: 'app.js', suite: 'browser', what: '圖片版 failed estimate falls through to assembling', find: "return showErrors(['無法預估", replace: "showErrors(['無法預估" },
  { file: 'app.js', suite: 'browser', what: '圖片版 estimate not scaled to all pages', find: 'return bytes / sampled * pages.reduce((s, p) => s + area(p), 0);', replace: 'return bytes / sampled * area(pages[0]);' },
  // ---- 圖片版 estimate and running cap
  { file: 'app.js', suite: 'browser', what: '圖片版 estimate by page count, not area', find: 'return bytes / sampled * pages.reduce((s, p) => s + area(p), 0);', replace: 'return bytes / sample.length * n;' },
  { file: 'app.js', suite: 'browser', what: '圖片版 no running cap (fooled estimate passes)', find: '    if ((held += blob.size) > ctx.rasterMaxBytes) throw', replace: '    if (false) throw' },
  { file: 'app.js', suite: 'browser', what: 'step-1 tile draws a 縮放 page\'s shapes', find: '!e.rot && !e.zoom && !e.margin', replace: '!e.rot' },
  // ---- pictures → A4 pages
  { file: 'assemble.js', what: 'picture: no 1 cm above it', find: 'y: m, w: pw, h: ph }', replace: 'y: 0, w: pw, h: ph }' },
  { file: 'assemble.js', what: 'picture: fitted to the height first (always 277 mm tall)', find: 'if (ph > paper.h - 2 * m) {', replace: 'if (true) {' },
  { file: 'assemble.js', what: 'picture: not centred when shrunk', find: 'x: (paper.w - pw) / 2, y: m', replace: 'x: m, y: m' },
  { file: 'assemble.js', what: 'picture: no 300 dpi limit', find: 'const k = Math.min(1, Math.max(asIs, turned) / 72 * IMAGE_DPI);', replace: 'const k = 1;' },
  { file: 'assemble.js', what: 'picture: a small picture is enlarged to 300 dpi', find: 'const k = Math.min(1, Math.max(asIs, turned) / 72 * IMAGE_DPI);', replace: 'const k = Math.max(asIs, turned) / 72 * IMAGE_DPI;' },
  { file: 'assemble.js', what: 'picture: placed from the page bottom, not the top', find: 'y: paper.h - at.y - at.h, width: at.w', replace: 'y: at.y, width: at.w' },
  { file: 'assemble.js', what: 'picture: pages are landscape', find: 'doc.addPage([paper.w, paper.h]).drawImage', replace: 'doc.addPage([paper.h, paper.w]).drawImage' },
  { file: 'assemble.js', what: 'picture: size zero accepted', find: 'if (!(w > 0 && h > 0)) throw', replace: 'if (false) throw' },
  { file: 'assemble.js', what: 'sort: digits compared as text', find: "{ numeric: true, sensitivity: 'base' }", replace: "{ numeric: false, sensitivity: 'base' }" },
  { file: 'assemble.js', what: 'sort: case matters', find: "{ numeric: true, sensitivity: 'base' }", replace: "{ numeric: true, sensitivity: 'variant' }" },
  { file: 'assemble.js', what: 'sort: names that tie keep the input order', find: 'nameOrder.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)', replace: 'nameOrder.compare(a, b)' },
  { file: 'assemble.js', what: 'file kind: the type beats the extension', find: "return (ext && KIND_BY_EXT.get(ext[1].toLowerCase())) || KIND_BY_TYPE.get(type) || 'other';", replace: "return KIND_BY_TYPE.get(type) || KIND_BY_EXT.get(ext && ext[1].toLowerCase()) || 'other';" },
  { file: 'assemble.js', what: 'file kind: .jfif not listed', find: "jfif: 'image', ", replace: '' },
  { file: 'assemble.js', what: 'file kind: the type ignored when the extension is not listed', find: "|| KIND_BY_TYPE.get(type) || 'other';", replace: "|| (!ext && KIND_BY_TYPE.get(type)) || 'other';" },
  { file: 'assemble.js', suite: 'browser', what: 'dropped .jfif files refused', find: "jfif: 'image', ", replace: '' },
  { file: 'assemble.js', what: 'file kind: upper case extensions not recognised', find: 'ext[1].toLowerCase()', replace: 'ext[1]' },
  { file: 'assemble.js', what: 'file kind: AVIF taken as a picture', find: "jpg: 'image', jpeg: 'image',", replace: "jpg: 'image', avif: 'image', jpeg: 'image'," },
  { file: 'app.js', suite: 'browser', what: 'picture: not drawn onto white (transparent PNG goes black)', find: "    g.fillStyle = '#fff';\n    g.fillRect(0, 0, canvas.width, canvas.height);\n    g.drawImage(bitmap, 0, 0);", replace: '    g.drawImage(bitmap, 0, 0);' },
  // The browser does the EXIF turn (createImageBitmap's imageOrientation 'none' is the same as its default
  // in Chromium, so it cannot be used to switch the turn off); these two get it wrong instead.
  { file: 'app.js', suite: 'browser', what: 'picture: orientation applied wrongly (flipped vertically)', find: "{ resizeWidth: want.w, resizeHeight: want.h, resizeQuality: 'high' }", replace: "{ imageOrientation: 'flipY', resizeWidth: want.w, resizeHeight: want.h, resizeQuality: 'high' }" },
  { file: 'app.js', suite: 'browser', what: 'picture: size taken before the EXIF turn (width and height swapped)', find: '({ w, h } = await uprightSize(file));', replace: '({ w: h, h: w } = await uprightSize(file));' },
  { file: 'app.js', suite: 'browser', what: 'picture: kept at full size, not scaled while decoding', find: "{ resizeWidth: want.w, resizeHeight: want.h, resizeQuality: 'high' }", replace: '{}' },
  { file: 'app.js', suite: 'browser', what: 'HEIC decoder loaded before any HEIC file is added', find: 'const A = window.PdfAssemble;\n', replace: 'const A = window.PdfAssemble;\nsetTimeout(() => decodeHeic(new Uint8Array(1)).catch(() => {}), 0);\n' },
  { file: 'app.js', suite: 'browser', what: 'HEIC decoder failing to load puts up the 工具載入失敗 banner', find: '      heicWorker = null; // the next HEIC file tries again\n', replace: "      heicWorker = null; document.getElementById('load-failed').hidden = false;\n" },
  { file: 'app.js', suite: 'browser', what: 'HEIC decoder failing to load leaves the file waiting forever', find: "for (const p of heicWaiting.values()) p.reject(new Error(e.message || 'the HEIC decoder did not load'));", replace: '' },
  { file: 'heic-worker.js', suite: 'browser', what: 'HEIC decoder breaks off: the page is not told', find: 'self.onunhandledrejection = e => { throw e.reason; };\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'HEIC decoder breaks off: the broken worker is used again', find: '      heicWorker = null; // the next HEIC file tries again\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'HEIC decoder breaks off: the broken worker is left running', find: '      w.terminate();\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'HEIC decoder breaks off: the reason is lost', find: "new Error(e.message || 'the HEIC decoder did not load')", replace: "new Error('the HEIC decoder did not load')" },
  { file: 'app.js', suite: 'browser', what: 'HEIC decoder breaks off: a late error of the old worker ends the new one', find: '      if (heicWorker !== w) return; // ended already: an error it sent before that still arrives\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'HEIC worker never closed', find: 'if (heic && --heicLeft === 0) closeHeicWorker();', replace: 'if (heic) --heicLeft;' },
  { file: 'app.js', suite: 'browser', what: 'HEIC worker closed but not forgotten (the next HEIC waits forever)', find: '  heicWorker.terminate();\n  heicWorker = null;\n', replace: '  heicWorker.terminate();\n' },
  { file: 'app.js', suite: 'browser', what: 'HEIC worker closed while another batch still uses it', find: 'if (heic && --heicLeft === 0) closeHeicWorker();', replace: 'if (heic && !pictures.slice(i + 1).some(p => p.heic)) closeHeicWorker();' },
  { file: 'app.js', suite: 'browser', what: 'HEIC worker closed at the end of every batch unless a decode is pending', find: '      if (heic && --heicLeft === 0) closeHeicWorker();\n    }\n', replace: '    }\n    if (!heicWaiting.size) closeHeicWorker();\n' },
  { file: 'app.js', suite: 'browser', what: 'picture step-1 tick label says 第 N 頁', find: "`第 ${i + 1} ${src.fileNames ? '張' : '頁'}`", replace: '`第 ${i + 1} 頁`' },
  { file: 'app.js', suite: 'browser', what: 'picture group count says 頁', find: "/ ${n} ${src.fileNames ? '張' : '頁'}`", replace: '/ ${n} 頁`' },
  { file: 'app.js', suite: 'browser', what: 'one unreadable picture drops the whole batch', find: '        errs.push(BAD_PICTURE(file.name));\n', replace: '        throw e;\n' },
  { file: 'app.js', suite: 'browser', what: 'pictures not sorted by name', find: 'pictures.sort((a, b) => A.compareNames(a.file.name, b.file.name));\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'the picture group goes in front of the PDFs', find: '  S.order.push(id); // after commit', replace: '  S.order.splice(extra ? 0 : S.order.length, 0, id); // after commit' },
  { file: 'app.js', suite: 'browser', what: 'picture batch: undo label is the first file name', find: "commit('加入 ' + name);", replace: "commit('加入 ' + (extra ? extra.fileNames[0] : name));" },
  { file: 'app.js', suite: 'browser', what: 'picture step-2 label says 第 N 頁', find: 'c.el.querySelector(\'.src\').textContent = src.fileNames ? middleTruncate(stripExt(src.fileNames[p.index]), 14) :', replace: "c.el.querySelector('.src').textContent = false ? '' :" },
  { file: 'app.js', suite: 'browser', what: 'picture step-2 tooltip is the group name', find: 'c.el.title = pageName(src, p.index);', replace: 'c.el.title = src.name;' },
  { file: 'app.js', suite: 'browser', what: 'picture step-1 preview label is the group name', find: 'label: `${source.fileNames ? source.fileNames[i] : `', replace: "label: `${false ? '' : `" },
  { file: 'app.js', suite: 'browser', what: 'picture step-2 preview label is the group name', find: '· ${pageName(src, p.index)}` };', replace: '· ${src.name}` };' },
  { file: 'app.js', suite: 'browser', what: 'picture tick undo label is 檔名 第 N 頁', find: "${pageName(S.sources.get(src), i)}`);", replace: '${S.sources.get(src).name} 第 ${i + 1} 頁`);' },
  { file: 'app.js', suite: 'browser', what: 'picture range undo label says 頁', find: "${source.fileNames ? '張' : '頁'}", replace: '頁' },
  { file: 'app.js', suite: 'browser', what: 'picture group tooltip is only its name', find: "el.querySelector('.gname').title = src.fileNames ? `${src.name}，第一張 ${src.fileNames[0]}` : src.name;", replace: "el.querySelector('.gname').title = src.name;" },
  { file: 'app.js', suite: 'browser', what: 'download named after the group, not the first picture', find: 'const first = first0.fileNames ? stripExt(first0.fileNames[pages[0].index]) :', replace: "const first = false ? '' :" },
  // ---- 向右轉 on a picture page
  { file: 'assemble.js', what: 'picture turn: not in the original output', find: '        if (p.turn) turnContent(out, page, g, p);\n', replace: '' },
  { file: 'assemble.js', what: 'picture turn: page without shapes or adjustments left unturned', find: 'if (hasShapes || p.turn || p.zoom || p.margin) {', replace: 'if (hasShapes || p.zoom || p.margin) {' },
  { file: 'assemble.js', what: 'picture turn: laid out from the unturned width and height', find: 'const b = turn % 180 ? imagePlace(size.h, size.w, paper) : imagePlace(size.w, size.h, paper);', replace: 'const b = imagePlace(size.w, size.h, paper);' },
  { file: 'assemble.js', what: 'picture turn: counter-clockwise', find: 'sin = [0, s, 0, -s][q];', replace: 'sin = [0, -s, 0, s][q];' },
  { file: 'assemble.js', what: 'picture turn: 縮放 applied inside the turn', find: '        if (p.turn) turnContent(out, page, g, p);\n        if (p.zoom) zoomContent(out, page, g, p.zoom);\n', replace: '        if (p.zoom) zoomContent(out, page, g, p.zoom);\n        if (p.turn) turnContent(out, page, g, p);\n' },
  { file: 'assemble.js', what: 'picture turn: a shape turns but keeps its size', find: '    const x = [n.x1, n.x2].sort(', replace: '    const K = Math.hypot(a, b); n.x2 = n.x1 + (n.x2 - n.x1) / K; n.y2 = n.y1 + (n.y2 - n.y1) / K;\n    const x = [n.x1, n.x2].sort(' },
  { file: 'assemble.js', what: 'picture turn: a shape may leave the page', find: 'const dx = back(x, w), dy = back(y, h);', replace: 'const dx = 0, dy = 0;' },
  { file: 'assemble.js', what: 'picture turn: shapes placed as if there were no 縮放', find: 'const A = turnedPlace(size, from, zoom), B = turnedPlace(size, to, zoom);', replace: 'const A = turnedPlace(size, from, 0), B = turnedPlace(size, to, 0);' },
  { file: 'assemble.js', what: 'picture: pixels kept for the unturned size only', find: 'Math.max(asIs, turned) / 72', replace: 'asIs / 72' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: not on screen', find: 'p.turn ? A.turnMatrix(p.size, 0, p.turn) : [1, 0, 0, 1, 0, 0];', replace: '[1, 0, 0, 1, 0, 0];' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: the whole page turns, like a PDF page', find: '  if (sizes) {\n', replace: '  if (false) {\n' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: shapes stay where they were', find: '    for (const s of p.shapes) Object.assign(s, A.turnShape(s, m, p.w, p.h));\n', replace: '' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: shapes moved without the page\'s 縮放', find: 'A.turnMatrix(p.size, from, p.turn, p.zoom)', replace: 'A.turnMatrix(p.size, from, p.turn)' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: size of the batch\'s first picture used', find: 'p.size = sizes[p.index];', replace: 'p.size = sizes[0];' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: thumbnail not redrawn', find: ':${p.turn || 0}:${p.zoom || 0}', replace: ':${p.zoom || 0}' },
  { file: 'app.js', suite: 'browser', what: 'thumbnail: a change made while it is being drawn is lost', find: '        if (now && thumbKey(now) !== key) queue.add(el);', replace: '        if (false) queue.add(el);' },
  { file: 'app.js', suite: 'browser', what: 'step 1 draws a turned picture\'s shapes on the unturned one', find: 'e && !e.turn && !e.rot', replace: 'e && !e.rot' },
  { file: 'editor.js', suite: 'browser', what: 'editor undo does not redraw an un-turned picture', find: 'p.rot, p.turn, p.zoom', replace: 'p.rot, p.zoom' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: 白邊 cleared', find: '    p.turn = (from + 90) % 360;\n', replace: '    p.turn = (from + 90) % 360;\n    p.margin = 0;\n' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: 縮放 cleared', find: '    p.turn = (from + 90) % 360;\n', replace: '    p.turn = (from + 90) % 360;\n    p.zoom = 0;\n' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: 白邊 turned along on screen', find: '    g.setTransform(1, 0, 0, 1, 0, 0);\n', replace: '    g.setTransform(a, b, c, d, e * scale, f * scale);\n' },
  { file: 'assemble.js', suite: 'browser', what: 'picture turn: 白邊 drawn before the turn in the original output', find: '        if (p.turn) turnContent(out, page, g, p);\n        if (p.zoom) zoomContent(out, page, g, p.zoom);\n        if (p.margin) whiteMargin(PDFLib, page, g, p.margin);\n', replace: '        if (p.margin) whiteMargin(PDFLib, page, g, p.margin);\n        if (p.turn) turnContent(out, page, g, p);\n        if (p.zoom) zoomContent(out, page, g, p.zoom);\n' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: 縮放 not on screen once turned', find: 'k = 1 + (p.zoom || 0) / 100;', replace: 'k = p.turn ? 1 : 1 + (p.zoom || 0) / 100;' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: image version ignores 縮放 once turned', find: 'await renderPage(page, p, Math.min((paper', replace: 'await renderPage(page, { ...p, zoom: p.turn ? 0 : p.zoom }, Math.min((paper' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: image version not turned', find: 'await renderPage(page, p, Math.min((paper', replace: 'await renderPage(page, { ...p, turn: 0 }, Math.min((paper' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: image version leaves out the shapes of a turned page', find: 'if (p.shapes.length) await burnShapes(', replace: 'if (p.shapes.length && !p.turn) await burnShapes(' },
  { file: 'app.js', suite: 'browser', what: 'picture turn: the source PDF is made again', find: '    p.turn = (from + 90) % 360;\n', replace: '    p.turn = (from + 90) % 360;\n    const src = S.sources.get(p.src);\n    window.PDFLib.PDFDocument.load(src.bytes).then(d => d.save()).then(b => { src.bytes = b; });\n' },
  { file: 'assemble.js', suite: 'browser', what: 'picture turn: 90 and 270 swapped in the original output', find: 'turnMatrix(p.size, 0, p.turn), H = g.box.h', replace: 'turnMatrix(p.size, 0, 360 - p.turn), H = g.box.h' },
  { file: 'assemble.js', suite: 'browser', what: 'picture turn: 180 lost in the original output', find: 'turnMatrix(p.size, 0, p.turn), H = g.box.h', replace: 'turnMatrix(p.size, 0, p.turn === 180 ? 0 : p.turn), H = g.box.h' },
  { file: 'assemble.js', suite: 'browser', what: 'picture turn: a little too large', find: 'const s = q % 2 ? B.w / A.h : B.w / A.w;', replace: 'const s = (q % 2 ? B.w / A.h : B.w / A.w) * 1.03;' },
  { file: 'app.js', suite: 'browser', what: 'thumbnail: shown although the page was turned while it was drawn', find: "now && facing(now) === facing(p) ? '' : 'hidden'", replace: "''" },
  { file: 'app.js', suite: 'browser', what: 'thumbnail: hidden while a slider moves', find: 'now && facing(now) === facing(p)', replace: 'now && thumbKey(now) === key' },
  { file: 'app.js', suite: 'browser', what: 'thumbnail: a PDF page turned while it is being drawn keeps the first turn', find: '        if (now && thumbKey(now) !== key) queue.add(el);', replace: '        if (now && !now.rot && thumbKey(now) !== key) queue.add(el);' },
  { file: 'app.js', suite: 'browser', what: 'thumbnail: turned and undone while waiting to be drawn, never shown again', find: "if (c.drawnKey === key) { c.canvas.style.visibility = ''; continue; }", replace: 'if (c.drawnKey === key) continue;' },
];

function run(cmd, args, env) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { cwd: __dirname, env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('close', code => resolve({ code, out }));
  });
}

(async () => {
  const browser = process.argv.includes('--browser');
  const only = process.argv.includes('--only') ? new RegExp(process.argv[process.argv.indexOf('--only') + 1]) : /^/;
  const todo = M.filter(m => ((m.suite || 'node') === 'node' || browser) && only.test(m.what));
  if (!todo.length) { console.log('no mutation matches'); process.exit(1); }
  let survived = 0;
  const jobs = todo.map((m, i) => async () => {
    const src = fs.readFileSync(path.join(PDF, m.file), 'utf8');
    const n = src.split(m.find).length - 1;
    if (n !== 1) { console.log(`BAD   ${m.file}: "${m.what}" — find occurs ${n} times`); survived++; return; }
    const mutated = src.replace(m.find, m.replace);
    if (mutated === src) { console.log(`BAD   ${m.what} — mutation changed nothing`); survived++; return; }
    const f = path.join(TMP, i + '-' + m.file);
    fs.writeFileSync(f, mutated);
    const r = m.suite === 'browser'
      // own OUT_DIR: two runs at once must not overwrite each other's downloads
      ? await run('node', ['test-browser.js'], { ['OVERRIDE_' + m.file.replace('.js', '_JS').toUpperCase()]: f, OUT_DIR: fs.mkdtempSync(path.join(TMP, 'out-')) })
      : await run('node', ['test-assemble.js'], { ASSEMBLE_JS: f }).then(r => (r.code ? r : run('node', ['test-sanitize.js'], { ASSEMBLE_JS: f })));
    const fails = r.out.split('\n').filter(l => l.startsWith('FAIL') || /Error/.test(l));
    if (r.code === 0) { survived++; console.log(`SURVIVED  [${m.suite || 'node'}] ${m.file}: ${m.what}`); }
    else console.log(`killed    [${m.suite || 'node'}] ${m.file}: ${m.what}  (exit ${r.code}; ${fails.length} failing lines, first: ${(fails[0] || '').slice(0, 110)})`);
  });
  // node mutations are quick; browser ones run two at a time
  const queue = [...jobs];
  await Promise.all([0, 1].map(async () => { while (queue.length) await queue.shift()(); }));
  console.log(`${todo.length - survived}/${todo.length} killed`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(survived ? 1 : 0);
})();
