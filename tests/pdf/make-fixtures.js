// Generates the sample PDFs in fixtures/ and the sample pictures in
// fixtures/images/. Run once; the output is committed.
//   npm install && node make-fixtures.js          # both
//   node make-fixtures.js images                  # pictures only (macOS: needs sips, swift)
// Every PDF page carries a text marker (e.g. "A2") so tests can check page order.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const PDFLib = require('../../site/pdf/vendor/pdf-lib.min.js');
const Cantoo = require('@cantoo/pdf-lib'); // only for encryption, which pdf-lib 1.17.1 cannot write
const { PDFDocument, StandardFonts, PDFName, PDFNumber, PDFArray, PDFString, PDFHexString, rgb } = PDFLib;

const OUT = path.join(__dirname, 'fixtures');
fs.mkdirSync(OUT, { recursive: true });
const A4 = [595.28, 841.89];
const B4 = [708.66, 1000.63];

async function doc(pages) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  for (const p of pages) {
    const page = d.addPage(p.size);
    if (p.crop) page.setCropBox(...p.crop);
    if (p.rotate) page.setRotation(PDFLib.degrees(p.rotate));
    const box = page.getCropBox();
    // light grey frame so a rendered page is visibly non-blank
    page.drawRectangle({ x: box.x + 10, y: box.y + 10, width: box.width - 20, height: box.height - 20, borderColor: rgb(0.85, 0.85, 0.85), borderWidth: 1 });
    page.drawText(p.mark, { x: box.x + 40, y: box.y + box.height - 80, size: 36, font });
    if (p.unbalancedCm) {
      // a content stream that leaves a translated CTM behind (no q/Q): later
      // drawing appended by the tool must not inherit this offset
      const raw = d.context.flateStream('1 0 0 1 150 150 cm');
      page.node.addContentStream(d.context.register(raw));
    }
  }
  return d;
}

// Non-embedded CJK font (Adobe-CNS1 + UniCNS-UCS2-H): renders only if pdf.js
// gets its cmaps. Text is 中文考卷 at (60, 400).
async function cjkDoc() {
  const d = await PDFDocument.create();
  const page = d.addPage(A4);
  const ctx = d.context;
  const cid = ctx.obj({
    Type: 'Font', Subtype: 'CIDFontType0', BaseFont: 'MingLiU',
    CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('CNS1'), Supplement: 0 },
    FontDescriptor: ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: 'MingLiU', Flags: 6, FontBBox: [0, -200, 1000, 900], ItalicAngle: 0, Ascent: 880, Descent: -120, CapHeight: 880, StemV: 80 })),
    DW: 1000,
  });
  const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'MingLiU', Encoding: 'UniCNS-UCS2-H', DescendantFonts: [ctx.register(cid)] }));
  page.node.setFontDictionary(PDFName.of('F1'), font);
  const text = Buffer.from('中文考卷', 'utf16le').swap16().toString('hex');
  page.node.addContentStream(ctx.register(ctx.flateStream(`BT /F1 60 Tf 60 400 Td <${text}> Tj ET`)));
  return d;
}

// Pages whose geometry pdf.js and pdf-lib could read differently:
// inherited /Rotate + /MediaBox, /Rotate -90, /Rotate 45, inverted MediaBox;
// plus two pages that share one indirect Contents array.
async function geometryDoc() {
  const d = await doc([
    { size: [500, 700], mark: 'G1' },          // inherits Rotate 90 + MediaBox from /Pages
    { size: A4, mark: 'G2' },                  // /Rotate -90
    { size: A4, mark: 'G3' },                  // /Rotate 45 (readers treat as 0)
    { size: A4, mark: 'G4' },                  // inverted MediaBox
    { size: A4, mark: 'G5' },                  // shares Contents with G6
    { size: A4, mark: 'G6' },
  ]);
  const ctx = d.context, N = n => PDFName.of(n);
  const pages = d.getPages();
  const tree = d.catalog.lookup(N('Pages'));
  tree.set(N('Rotate'), PDFNumber.of(90));
  tree.set(N('MediaBox'), ctx.obj([0, 0, 500, 700]));
  pages[0].node.delete(N('MediaBox'));
  for (const p of pages.slice(1)) if (!p.node.get(N('Rotate'))) p.node.set(N('Rotate'), PDFNumber.of(0));
  pages[1].node.set(N('Rotate'), PDFNumber.of(-90));
  pages[2].node.set(N('Rotate'), PDFNumber.of(45));
  pages[3].node.set(N('MediaBox'), ctx.obj([A4[0], A4[1], 0, 0]));
  const shared = ctx.register(ctx.obj([...pages[4].node.Contents().asArray ? pages[4].node.Contents().asArray() : [pages[4].node.get(N('Contents'))]]));
  pages[4].node.set(N('Contents'), shared);
  pages[5].node.set(N('Contents'), shared);
  return d;
}

// 20 pages; page 1 is a table of contents with internal links to every page
// (plus one web link), page 2 has a note whose /P points back at it.
async function tocDoc() {
  const d = await doc(Array.from({ length: 20 }, (_, i) => ({ size: A4, mark: 'T' + (i + 1) })));
  const ctx = d.context, pages = d.getPages();
  const annots = pages.map((p, i) => ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 700 - i * 20, 200, 715 - i * 20], Border: [0, 0, 0], Dest: [p.ref, 'Fit'] })));
  annots.push(ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 200, 200, 215], A: { S: 'URI', URI: PDFString.of('https://example.com/') } })));
  pages[0].node.set(PDFName.of('Annots'), ctx.obj(annots));
  const note = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [300, 700, 320, 720], Contents: PDFString.of('note'), P: pages[1].ref }));
  pages[1].node.set(PDFName.of('Annots'), ctx.obj([note]));
  return d;
}

// leaks.pdf — P1 and P3 are the pages a user keeps; every SECRET_ marker is
// reachable from them only through a path copyPages would follow:
//   P1/P2 inherit one Resources dict from /Pages; a form only P2 draws holds
//   SECRET_INHERITED. P3/P4 share one indirect Resources dict; a form only P4
//   draws holds SECRET_SHARED. P1 also has: a widget whose /Parent field lists
//   a sibling widget on P2 with value SECRET_FIELD; a link with indirect
//   /Subtype and /Dest to P2; a web link whose /Next is a GoTo P2 (and a /Dest);
//   a page /AA GoTo P2; /PieceInfo SECRET_PIECEINFO; a stamp whose appearance
//   says SECRET_STAMP. P2 and P4 draw SECRET_P2 / SECRET_P4 text.
async function leaksDoc() {
  const d = await PDFDocument.create();
  const ctx = d.context, N = n => PDFName.of(n);
  const font = await d.embedFont(StandardFonts.Helvetica);
  const pages = [1, 2, 3, 4].map(() => d.addPage(A4));
  const form = (text) => ctx.register(ctx.flateStream(`BT /F1 20 Tf 50 500 Td (${text}) Tj ET`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595, 842] }));
  const fontRes = () => ctx.obj({ F1: font.ref });
  const content = (page, ops) => page.node.set(N('Contents'), ctx.register(ctx.flateStream(ops)));
  // P1/P2: inherited
  const inherited = ctx.obj({ Font: fontRes(), XObject: { FmKeep1: form('KEEP_P1_FORM'), FmSecret: form('SECRET_INHERITED') } });
  d.catalog.lookup(N('Pages')).set(N('Resources'), inherited);
  pages[0].node.delete(N('Resources')); pages[1].node.delete(N('Resources'));
  content(pages[0], 'BT /F1 30 Tf 40 760 Td (KEEP_P1) Tj ET /FmKeep1 Do');
  content(pages[1], 'BT /F1 30 Tf 40 760 Td (SECRET_P2) Tj ET /FmSecret Do');
  // P3/P4: one indirect Resources shared
  // FmKeep3 has no Resources of its own and draws FmInner from the page's:
  // pruning must follow it or P3 loses a drawing
  const inner = ctx.register(ctx.flateStream('0.2 0.4 0.8 rg 50 50 200 100 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595, 842] }));
  const keep3 = ctx.register(ctx.flateStream('BT /F1 20 Tf 50 500 Td (KEEP_P3_FORM) Tj ET /FmInner Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595, 842] }));
  const shared = ctx.register(ctx.obj({ Font: fontRes(), XObject: { FmKeep3: keep3, FmInner: inner, FmShared: form('SECRET_SHARED') } }));
  pages[2].node.set(N('Resources'), shared); pages[3].node.set(N('Resources'), shared);
  content(pages[2], 'BT /F1 30 Tf 40 760 Td (KEEP_P3) Tj ET /FmKeep3 Do');
  content(pages[3], 'BT /F1 30 Tf 40 760 Td (SECRET_P4) Tj ET /FmShared Do');
  // P1 annotations / page keys
  const field = ctx.register(ctx.obj({ FT: 'Tx', T: PDFString.of('name') }));
  const w1 = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [40, 600, 200, 620], Parent: field, P: pages[0].ref }));
  const w2 = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [40, 600, 200, 620], Parent: field, P: pages[1].ref, V: PDFString.of('SECRET_FIELD') }));
  ctx.lookup(field).set(N('Kids'), ctx.obj([w1, w2]));
  pages[1].node.set(N('Annots'), ctx.obj([w2]));
  const subtypeRef = ctx.register(N('Link'));
  const linkIndirect = ctx.register(ctx.obj({ Type: 'Annot', Subtype: subtypeRef, Rect: [40, 500, 200, 520], Dest: [pages[1].ref, 'Fit'] }));
  const linkWeb = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 450, 200, 470], Dest: [pages[1].ref, 'Fit'], A: { S: 'URI', URI: PDFString.of('https://example.com/kept'), Next: { S: 'GoTo', D: [pages[1].ref, 'Fit'] } } }));
  const stampAp = ctx.register(ctx.flateStream('0 0 0 rg 0 0 100 20 re f 1 1 1 rg BT /F1 12 Tf 4 5 Td (SECRET_STAMP) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 20], Resources: { Font: { F1: font.ref } } }));
  const stamp = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [300, 700, 400, 720], AP: { N: stampAp } }));
  pages[0].node.set(N('Annots'), ctx.obj([w1, linkIndirect, linkWeb, stamp]));
  pages[0].node.set(N('AA'), ctx.obj({ O: { S: 'GoTo', D: [pages[1].ref, 'Fit'] } }));
  pages[0].node.set(N('PieceInfo'), ctx.obj({ Illustrator: { Private: ctx.register(ctx.flateStream('SECRET_PIECEINFO')) } }));
  return d;
}

// pdf.js and pdf-lib disagree on this page tree: one /Kids entry points at a
// missing object (pdf.js: 3 pages, the third unreadable; pdf-lib: 2).
async function brokenTreeDoc() {
  const d = await doc([1, 2, 3].map(i => ({ size: A4, mark: 'K' + i })));
  d.catalog.lookup(PDFName.of('Pages')).lookup(PDFName.of('Kids')).set(2, PDFLib.PDFRef.of(999));
  return d;
}

async function save(name, d) {
  fs.writeFileSync(path.join(OUT, name), await d.save({ useObjectStreams: false }));
  console.log('wrote', name);
}

async function encrypted(name, opts) {
  const d = await Cantoo.PDFDocument.create();
  const page = d.addPage(A4);
  page.drawText('E1', { x: 40, y: 760, size: 36 });
  d.encrypt(opts);
  fs.writeFileSync(path.join(OUT, name), await d.save());
  console.log('wrote', name);
}

// ---- pictures ----
// Every picture is the same four-colour test card: stored top-left red, top-right
// green, bottom-left blue, bottom-right yellow, so a turned or mirrored copy
// shows which way it went. JPEG and HEIC come from macOS (sips, ImageIO); the
// EXIF block is written by hand, so orientation and a made-up GPS position are
// exactly what the tests say they are.
const IMG = path.join(OUT, 'images');
const CARD = { tl: [230, 30, 30], tr: [30, 170, 60], bl: [40, 80, 230], br: [250, 210, 20] };

function crc32(buf) {
  let r = 0xffffffff;
  for (const b of buf) { r ^= b; for (let k = 0; k < 8; k++) r = r & 1 ? 0xedb88320 ^ (r >>> 1) : r >>> 1; }
  return (r ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
// opts.alpha: a fn(quadrant) → 0..255 makes an RGBA PNG
function cardPng(w, h, opts = {}) {
  const bpp = opts.alpha ? 4 : 3;
  const raw = Buffer.alloc((w * bpp + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const q = (y < h / 2 ? 't' : 'b') + (x < w / 2 ? 'l' : 'r');
      const o = y * (w * bpp + 1) + 1 + x * bpp;
      CARD[q].forEach((v, i) => { raw[o + i] = v; });
      if (opts.alpha) raw[o + 3] = opts.alpha(q);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = opts.alpha ? 6 : 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

// A big-endian EXIF block (the APP1 payload): Orientation, and with opts.gps a GPS IFD.
const GPS = { marker: 'ZCTEST-GPS-25N01-121E33', lat: [[25, 1], [1, 1], [5933, 100]], lon: [[121, 1], [33, 1], [5677, 100]] };
function exifBlock({ orientation = 1, gps = false }) {
  const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; };
  const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
  const entry = (tag, type, count, value) => Buffer.concat([u16(tag), u16(type), u32(count), value]);
  const rationals = list => Buffer.concat(list.flatMap(([n, d]) => [u32(n), u32(d)]));
  const n0 = gps ? 2 : 1;
  const ifd0Size = 2 + n0 * 12 + 4;
  const gpsAt = 8 + ifd0Size;
  const ifd0 = [entry(0x0112, 3, 1, Buffer.concat([u16(orientation), u16(0)]))];
  if (gps) ifd0.push(entry(0x8825, 4, 1, u32(gpsAt)));
  let tail = Buffer.alloc(0);
  if (gps) {
    const nGps = 5, gpsIfdSize = 2 + nGps * 12 + 4;
    let dataAt = gpsAt + gpsIfdSize;
    const area = Buffer.concat([Buffer.from('ASCII\0\0\0'), Buffer.from(GPS.marker)]);
    const lat = rationals(GPS.lat), lon = rationals(GPS.lon);
    const gpsEntries = [
      entry(0x0001, 2, 2, Buffer.from('N\0\0\0')),
      entry(0x0002, 5, 3, u32(dataAt)),
      entry(0x0003, 2, 2, Buffer.from('E\0\0\0')),
      entry(0x0004, 5, 3, u32(dataAt + lat.length)),
      entry(0x001c, 7, area.length, u32(dataAt + lat.length + lon.length)),
    ];
    tail = Buffer.concat([u16(nGps), ...gpsEntries, u32(0), lat, lon, area]);
  }
  return Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from('MM'), u16(42), u32(8), u16(n0), ...ifd0, u32(0), tail]);
}
// the picture's own APP1 (if any) replaced by `exif`, placed right after SOI
function jpegWithExif(jpeg, exif) {
  const keep = [];
  let i = 2;
  while (i < jpeg.length && jpeg[i] === 0xff && jpeg[i + 1] !== 0xda) {
    const len = jpeg.readUInt16BE(i + 2);
    const isExif = jpeg[i + 1] === 0xe1 && jpeg.toString('latin1', i + 4, i + 8) === 'Exif';
    if (!isExif) keep.push(jpeg.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  const app1 = Buffer.alloc(4); app1.writeUInt16BE(0xffe1); app1.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), app1, exif, ...keep, jpeg.subarray(i)]);
}

// ImageIO writes the orientation as the file's own rotation / mirroring boxes (irot, imir),
// which is how an iPhone's HEIC carries it.
const HEIC_SWIFT = `import Foundation
import ImageIO
import UniformTypeIdentifiers
let a = CommandLine.arguments
let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: a[1]) as CFURL, nil)!
let img = CGImageSourceCreateImageAtIndex(src, 0, nil)!
let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: a[2]) as CFURL, UTType.heic.identifier as CFString, 1, nil)!
let props: [CFString: Any] = [kCGImagePropertyOrientation: Int(a[3])!, kCGImageDestinationLossyCompressionQuality: 0.9]
CGImageDestinationAddImage(dest, img, props as CFDictionary)
if !CGImageDestinationFinalize(dest) { exit(1) }
`;

function imageFixtures() {
  if (process.platform !== 'darwin') { console.log('skipped pictures: they are made with macOS sips / ImageIO'); return; }
  fs.mkdirSync(IMG, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pdf-img-'));
  const write = (name, buf) => { fs.writeFileSync(path.join(IMG, name), buf); console.log('wrote images/' + name); };
  const sips = (...args) => execFileSync('sips', args, { stdio: 'ignore' });
  const toJpeg = png => { fs.writeFileSync(path.join(tmp, 'c.png'), png); sips('-s', 'format', 'jpeg', '-s', 'formatOptions', '90', path.join(tmp, 'c.png'), '--out', path.join(tmp, 'c.jpg')); return fs.readFileSync(path.join(tmp, 'c.jpg')); };
  const card = cardPng(120, 80);
  const base = toJpeg(card);
  for (let o = 1; o <= 8; o++) write(`exif-${o}.jpg`, jpegWithExif(base, exifBlock({ orientation: o })));
  write('gps.jpg', jpegWithExif(base, exifBlock({ orientation: 1, gps: true })));
  write('alpha.png', cardPng(120, 80, { alpha: q => (q === 'tr' ? 0 : q === 'br' ? 128 : 255) }));
  const big = toJpeg(cardPng(4032, 3024));
  write('photo-4032x3024.jpg', big);
  write('photo-4032x3024-exif6.jpg', jpegWithExif(big, exifBlock({ orientation: 6 }))); // shown as 3024 wide, 4032 tall
  write('tall-4000x6000.png', cardPng(4000, 6000));
  write('small-300x200.png', cardPng(300, 200));
  // HEIC: plain (no rotation box) and one per EXIF orientation
  fs.writeFileSync(path.join(tmp, 'c.png'), card);
  sips('-s', 'format', 'heic', path.join(tmp, 'c.png'), '--out', path.join(tmp, 'plain.heic'));
  write('heic-plain.heic', fs.readFileSync(path.join(tmp, 'plain.heic')));
  fs.writeFileSync(path.join(tmp, 'heic.swift'), HEIC_SWIFT);
  for (let o = 1; o <= 8; o++) {
    execFileSync('swift', [path.join(tmp, 'heic.swift'), path.join(tmp, 'c.png'), path.join(tmp, `o${o}.heic`), String(o)], { stdio: 'ignore' });
    write(`heic-${o}.heic`, fs.readFileSync(path.join(tmp, `o${o}.heic`)));
  }
  // a HEIC that stops in the middle of its header
  write('broken.heic', fs.readFileSync(path.join(tmp, 'plain.heic')).subarray(0, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
}

(async () => {
  if (process.argv[2] === 'images') return imageFixtures();
  await save('a4-portrait.pdf', await doc([1, 2, 3].map(i => ({ size: A4, mark: 'A' + i }))));
  await save('a4-landscape.pdf', await doc([1, 2].map(i => ({ size: [A4[1], A4[0]], mark: 'B' + i }))));
  await save('b4.pdf', await doc([{ size: B4, mark: 'C1' }]));
  await save('odd.pdf', await doc([
    { size: A4, rotate: 90, mark: 'D1' },
    { size: [700, 900], crop: [50, 60, 500, 700], mark: 'D2' },
    { size: A4, unbalancedCm: true, mark: 'D3' },
    { size: [700, 900], crop: [40, 70, 520, 760], rotate: 270, mark: 'D4' },
    { size: A4, rotate: 180, mark: 'D5' },
  ]));
  await save('big-150.pdf', await doc(Array.from({ length: 150 }, (_, i) => ({ size: A4, mark: 'P' + (i + 1) }))));
  await save('cjk-nonembedded.pdf', await cjkDoc());
  await save('geometry.pdf', await geometryDoc());
  await save('toc-links.pdf', await tocDoc());
  await save('leaks.pdf', await leaksDoc());
  await save('broken-page-tree.pdf', await brokenTreeDoc());
  await encrypted('encrypted-user.pdf', { userPassword: 'open', ownerPassword: 'owner' });
  await encrypted('encrypted-owner-only.pdf', { userPassword: '', ownerPassword: 'owner', permissions: { modifying: false } });
  imageFixtures();
})().catch(e => { console.error(e); process.exit(1); });
