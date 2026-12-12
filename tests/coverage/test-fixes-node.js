// Node regression tests for the coverage tool (no browser needed).
// Usage: node test-fixes-node.js          (exit code 1 on any failure)
// Each block names the fix it guards. Every check is
// written so that reverting the fix makes it fail (see mutation-check.js).
'use strict';
const { loadCoverage } = require('./load-coverage');
const { makeChecker } = require('./checker');
const { check, summary } = makeChecker();
const R = d => d * Math.PI / 180;

let api;
try {
  api = loadCoverage();
} catch (e) {
  check('coverage.js loads without p5 globals (F-10)', false, e.message);
  summary('node fix tests');
  process.exit(1);
}
check('coverage.js loads without p5 globals (F-10)', true);

// ---------------------------------------------------------------- dev tests
{
  const o = console.log, e = console.error; const fails = [];
  console.log = () => {}; console.error = (...a) => fails.push(a[0]);
  let r;
  try { r = api.__triangulationDevTests(); } catch (err) { r = { passed: 0, total: 1 }; fails.push(err.message); }
  console.log = o; console.error = e;
  check(`__triangulationDevTests all pass (${r.passed}/${r.total})`, r.passed === r.total && r.total >= 100, fails.join(' | '));
}

// ---------------------------------------------------------------- F-01 / P-03 / F-03 (direct)
{
  const S = api.STATE;
  const set = (sp, ph = [], lh = 120) => {
    S.audience.listeningHeight = lh;
    S.speakers = sp.map((p, i) => ({ id: 's' + i, name: 'S' + i, enabled: true, x: p.x, y: p.y, z: p.z, yaw: 0, pitch: 0, angleH: 90, angleV: 60 }));
    S.phantoms = ph.map((p, i) => ({ id: 'p' + i, name: 'P' + i, ...p }));
  };
  const ring = (n, r, z, ph = 0) => Array.from({ length: n }, (_, i) => ({ x: r * Math.sin(ph + 2 * Math.PI * i / n), y: r * Math.cos(ph + 2 * Math.PI * i / n), z }));
  set([...ring(8, 300, 240), ...ring(4, 200, 400, Math.PI / 4)]);
  let r = api.analyseTriangulation();
  check('F-01 all-above layout → hull-open, no scores', r.kind === 'hull-open' && !r.metrics, r.kind);
  check('F-01 hull-open panel text is the hull-open warning only',
    api.composeHealthLines(r).map(l => l.text).join('|') === '⚠ Layout doesn\'t enclose the listening centre — add a phantom above or below to close the panning grid.',
    api.composeHealthLines(r));
  set([...ring(8, 300, 120), ...ring(4, 200, 400, Math.PI / 4)], [{ x: 0, y: 0, z: -400 }]);
  r = api.analyseTriangulation();
  check('F-01 ear ring + tops + nadir → ok (encloses)', r.kind === 'ok', r.kind);
  check('F-01 enclosure tolerance is sin(1°)', Math.abs(api.HEALTH.ENCLOSE_EPS - Math.sin(R(1))) < 1e-15, api.HEALTH.ENCLOSE_EPS);
  // P-03 / B1: 2° elevation SPREAD (max − min), distance-independent.
  const elevRing = (rad, spreadDeg, base = 0) => ring(8, rad, 120).map((p, i) => ({ ...p, z: 120 + rad * Math.tan(R(base + (i % 2 ? 1 : -1) * spreadDeg / 2)) }));
  for (const rad of [120, 1200, 12000]) {
    set(elevRing(rad, 1.99));
    check(`P-03 ring with 1.99° elevation spread, r=${rad} → planar`, api.analyseTriangulation().kind === 'planar');
    set(elevRing(rad, 2.05));
    check(`P-03 ring with 2.05° elevation spread, r=${rad} → not planar`, api.analyseTriangulation().kind !== 'planar');
  }
  // B1: one ring at one height is planar whatever the elevation.
  set(ring(8, 500, 120 + 500 * Math.tan(R(14))));
  check('B1 8-ring at +14° (same height) → planar', api.analyseTriangulation().kind === 'planar', api.analyseTriangulation().kind);
  set(ring(8, 500, 120 - 500 * Math.tan(R(10))));
  check('B1 ring at −10° → planar', api.analyseTriangulation().kind === 'planar', api.analyseTriangulation().kind);
  set(elevRing(500, 0.5, 14));
  check('B1 ring at +14° with 0.5° spread → planar', api.analyseTriangulation().kind === 'planar');
  set(elevRing(500, 2, 14));
  check('B1 ring at +14° with 2° spread → planar (was not planar at the 1° tolerance)', api.analyseTriangulation().kind === 'planar', api.analyseTriangulation().kind);
  set(elevRing(500, 3, 14));
  check('B1 ring at +14° with 3° spread → not planar', api.analyseTriangulation().kind !== 'planar', api.analyseTriangulation().kind);
  // T1 jitter case: ear-height 8-ring, r = 300, heights alternate ±5 cm.
  set(ring(8, 300, 120).map((p, i) => ({ ...p, z: 120 + (i % 2 ? 5 : -5) })));
  check('T1 ear ring r=300 with ±5 cm height jitter → planar', api.analyseTriangulation().kind === 'planar', api.analyseTriangulation().kind);
  set([...ring(8, 300, 120), { x: 0, y: 1, z: 500 }]);
  check('B1 ear ring + one top speaker → hull-open', api.analyseTriangulation().kind === 'hull-open', api.analyseTriangulation().kind);
  // Vertical arc in front (through the centre, not horizontal): report-only.
  set([-60, -20, 20, 60].map(a => ({ x: 0, y: 400 * Math.cos(R(a)), z: 120 + 400 * Math.sin(R(a)) })));
  check('B1 vertical front arc does not throw', (() => { try { api.analyseTriangulation(); return true; } catch (e) { return false; } })());
  console.log('INFO vertical front arc classified as: ' + api.analyseTriangulation().kind);
  // Demo files (Atmos 7.1.4) still not enclosing — covered in the browser test.
  // F-03: region by face normal; ear-level ring caps.
  check('F-03 region from normal: straight up', api.regionForDirection({ x: 0, y: 0.1, z: 0.995 }) === 'upper hemisphere');
  check('F-03 no centerline label', api.regionForDirection({ x: 0, y: 0.6, z: 0.5 }) === 'front');
  check('F-03 tie → "front and rear"', api.dominantRegion([{ level: 'red', region: 'rear' }, { level: 'red', region: 'front' }], 'red') === 'front and rear');
}

// ---------------------------------------------------------------- F-02 guard (fault injection)
{
  const g = loadCoverage();
  const S = g.STATE;
  S.speakers = [[300, 0, 120], [-300, 0, 120], [0, 300, 120], [0, -300, 120], [0, 0, 500], [0, 0, -300]]
    .map(([x, y, z], i) => ({ id: 's' + i, name: 'S' + i, enabled: true, x, y, z, yaw: 0, pitch: 0, angleH: 90, angleV: 60 }));
  check('F-02 guard: healthy octahedron → ok', g.analyseTriangulation().kind === 'ok');
  // Simulate the failure mode: a hull with a duplicated directed edge.
  g.__override('buildSphericalHull', (pts) => ({ faces: [
    { a: 0, b: 2, c: 4, nx: 0, ny: 0, nz: 1 }, { a: 0, b: 2, c: 4, nx: 0, ny: 0, nz: 1 },
    { a: 2, b: 1, c: 4, nx: 0, ny: 0, nz: 1 }, { a: 1, b: 3, c: 4, nx: 0, ny: 0, nz: 1 } ] }));
  let r = g.analyseTriangulation();
  check('F-02 guard: non-manifold hull → numerical-issue, no scores', r.kind === 'numerical-issue' && !r.metrics && /appears 2×/.test(r.detail), r);
  check('F-02 guard: panel says numerical issue', /^⚠ Numerical issue/.test(g.composeHealthLines(r)[0].text));
  g.__override('buildSphericalHull', () => ({ error: 'horizon is not a single loop' }));
  r = g.analyseTriangulation();
  check('F-02 guard: failed insertion → numerical-issue', r.kind === 'numerical-issue', r.kind);
}

// ---------------------------------------------------------------- F-05 speaker basis
{
  let maxDiff = 0;
  // Reference = the pre-fix speakerBasis (forward × world-up) for |pitch| < 87.4°.
  const oldRight = (yaw, pitch) => {
    const f = [Math.sin(R(yaw)) * Math.cos(R(pitch)), Math.cos(R(yaw)) * Math.cos(R(pitch)), Math.sin(R(pitch))];
    const r = [f[1], -f[0], 0]; const m = Math.hypot(...r); return r.map(v => v / m);
  };
  for (let yaw = -180; yaw <= 180; yaw += 7.3) for (let p = -87.3; p <= 87.3; p += 0.37) {
    const b = api.speakerBasis(yaw, p); const o = oldRight(yaw, p);
    maxDiff = Math.max(maxDiff, Math.hypot(b.r.x - o[0], b.r.y - o[1], b.r.z - o[2]));
  }
  check('F-05 |pitch| < 87.4°: right vector identical to previous behaviour (K2b)', maxDiff < 1e-12, maxDiff);
  const a = api.speakerBasis(0, -90), b = api.speakerBasis(90, -90);
  check('F-05 pitch −90°: yaw 0 → right = +X', Math.abs(a.r.x - 1) < 1e-12 && Math.abs(a.r.y) < 1e-12);
  check('F-05 pitch −90°: yaw 90 → right = −Y (yaw still turns the speaker)', Math.abs(b.r.y + 1) < 1e-12 && Math.abs(b.r.x) < 1e-12, b.r);
  const u = api.speakerBasis(37, -90).u, f = api.speakerBasis(37, -90).f;
  check('F-05 basis stays orthonormal at pitch −90°', Math.abs(Math.hypot(u.x, u.y, u.z) - 1) < 1e-12 && Math.abs(u.x * f.x + u.y * f.y + u.z * f.z) < 1e-12);
  // Heatmap footprint rotates with yaw for a ceiling speaker.
  const S = api.STATE;
  S.audience = { length: 1000, width: 1000, listeningHeight: 120 };
  const span = (yaw) => {
    S.speakers = [{ id: 's1', name: 'C', enabled: true, x: 0, y: 0, z: 600, yaw, pitch: -90, angleH: 120, angleV: 30 }];
    api.computeCoverage();
    const nx = api.COVERAGE.resX, ny = api.COVERAGE.resY; let minX = 1e9, maxX = -1e9;
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) if (api.COVERAGE.counts[iy * nx + ix]) { minX = Math.min(minX, ix); maxX = Math.max(maxX, ix); }
    return maxX - minX;
  };
  check('F-05 ceiling speaker: yaw 0 vs yaw 90 give different X spans', span(0) > 2 * span(90), [span(0), span(90)]);
}

// ---------------------------------------------------------------- F-06 filenames
{
  const S = api.STATE;
  const cases = [
    ['工作坊 7.1.4', '工作坊-7.1.4-coverage-sketch.html'],
    ['Théâtre — salle 2', 'Théâtre-—-salle-2-coverage-sketch.html'],
    ['a/b\\c:d*e?f"g<h>i|j', 'a-b-c-d-e-f-g-h-i-j-coverage-sketch.html'],
    ['..hidden', 'hidden-coverage-sketch.html'],
    ['', 'untitled-coverage-sketch.html'],
    ['   ', 'untitled-coverage-sketch.html'],
  ];
  for (const [name, want] of cases) {
    S.metadata.layoutName = name;
    check(`F-06 html filename for ${JSON.stringify(name)}`, api.htmlFilename() === want, api.htmlFilename());
  }
  S.metadata.layoutName = '';
  check('F-06 PNG uses the same lowercase "untitled"', /^untitled-coverage-\d{4}-/.test(api.pngFilename()), api.pngFilename());
  S.metadata.layoutName = '工作坊 7.1.4';
  check('F-06 PNG keeps CJK name', api.pngFilename().startsWith('工作坊-7.1.4-coverage-'), api.pngFilename());
}

// ---------------------------------------------------------------- F-16 reset + shared validation
{
  const a = loadCoverage();
  a.STATE.phantoms = [{ id: 'p1', name: 'Zenith', x: 0, y: 0, z: 500 }];
  a.STATE.speakers.push({ id: 's9', name: 'Extra', enabled: true, x: 1, y: 2, z: 3, yaw: 0, pitch: 0, angleH: 90, angleV: 60 });
  a.STATE.view.layers.coords = true;
  a.applyLoadedState({ schemaVersion: 1, metadata: { layoutName: 'x' }, audience: { length: 600, width: 800, listeningHeight: 120 } });
  check('F-16 file without phantoms key → phantoms reset to default (none)', a.STATE.phantoms.length === 0, a.STATE.phantoms);
  check('F-16 file without speakers key → default LCR, not the previous list', a.STATE.speakers.map(s => s.name).join() === 'L,R,C');
  check('F-16 file without view → default layers', a.STATE.view.layers.coords === false);
  const b = loadCoverage();
  b.applyLoadedState({ schemaVersion: 1, audience: { length: -5, width: Infinity, listeningHeight: 0 },
    speakers: [{ id: 's1', name: 'A', x: null, y: 'abc', z: 10, yaw: 1e999, pitch: 5, angleH: 180, angleV: 0 }] });
  check('F-16 invalid audience values → defaults', b.STATE.audience.length === 600 && b.STATE.audience.width === 800 && b.STATE.audience.listeningHeight === 120, b.STATE.audience);
  const s = b.STATE.speakers[0];
  check('F-16 non-finite speaker numbers → 0', s.x === 0 && s.y === 0 && s.yaw === 0 && s.z === 10 && s.pitch === 5, s);
  check('F-19 spread 180 / 0 rejected on load → defaults 90 / 60', s.angleH === 90 && s.angleV === 60, s);
  check('F-16/F-19 shared validators', b.isValidAudienceValue(0) === false && b.isValidAudienceValue(1) === true
    && b.isValidFinite(Infinity) === false && b.isValidSpread(180) === false && b.isValidSpread(179.9) === true && b.isValidSpread(0) === false);
  // atomic: a schema error leaves STATE untouched
  const c = loadCoverage(); const before = JSON.stringify(c.STATE);
  try { c.applyLoadedState({ schemaVersion: 2 }); } catch (e) { /* expected */ }
  check('F-16 schema mismatch leaves STATE untouched', JSON.stringify(c.STATE) === before);
  // missing ids never collide with loaded ones
  const d = loadCoverage();
  d.applyLoadedState({ schemaVersion: 1, speakers: [{ name: 'noid', x: 1, y: 1, z: 1 }, { id: 's1', name: 'has', x: 2, y: 2, z: 2 }] });
  check('F-16 generated id does not collide', new Set(d.STATE.speakers.map(s => s.id)).size === 2, d.STATE.speakers.map(s => s.id));
}

// ---------------------------------------------------------------- F-17 m → cm rounding
{
  const S = api.STATE;
  S.view.unit = 'm';
  check('F-17 2.53 m → 253 cm', api.lenStore(2.53) === 253, api.lenStore(2.53));
  check('F-17 1.1 m → 110 cm', api.lenStore(1.1) === 110, api.lenStore(1.1));
  check('F-17 0.12345 m → 12.35 cm (0.01 cm)', api.lenStore(0.12345) === 12.35, api.lenStore(0.12345));
  S.view.unit = 'cm';
  check('F-17 cm input untouched', api.lenStore(12.345) === 12.345);
}

// ---------------------------------------------------------------- F-15 camera distance clamp
{
  const L = api.CAMERA_DISTANCE_LIMITS;
  check('F-15 limits 100–5000 cm', L.min === 100 && L.max === 5000, L);
  const near = api.clampCameraEye([0, 0, 130], [0, 0, 120]);
  check('F-15 eye 10 cm from centre pushed out to 100 cm', Math.abs(Math.hypot(near[0], near[1], near[2] - 120) - 100) < 1e-9, near);
  const far = api.clampCameraEye([0, -90000, 0], [0, 0, 0]);
  check('F-15 eye 900 m away pulled in to 50 m', Math.abs(Math.hypot(...far) - 5000) < 1e-9, far);
  const ok = api.clampCameraEye([700, -900, 750], [0, 0, 100]);
  check('F-15 in-range eye unchanged', ok[0] === 700 && ok[1] === -900 && ok[2] === 750);
}

// ---------------------------------------------------------------- Q-01 camera in saved state
{
  const a = loadCoverage();
  a.STATE.view.camera = { eye: [916, -1032, -35], centre: [0, 0, 200], up: [0, 0, 1] };
  const saved = JSON.parse(JSON.stringify(a.serializeState()));
  check('Q-01 serializeState writes view.camera', saved.view.camera && saved.view.camera.eye.join() === '916,-1032,-35', saved.view);
  const b = loadCoverage();
  b.applyLoadedState(saved);
  check('Q-01 applyLoadedState restores view.camera', JSON.stringify(b.STATE.view.camera) === JSON.stringify(a.STATE.view.camera), b.STATE.view.camera);
  const c = loadCoverage();
  c.applyLoadedState({ ...saved, view: { ...saved.view, camera: { eye: [0, 0, 'x'], centre: [0, 0, 0], up: [0, 0, 1] } } });
  check('Q-01 malformed camera → null (preset used)', c.STATE.view.camera === null);
  const d = loadCoverage();
  d.applyLoadedState({ ...saved, view: { ...saved.view, camera: { eye: [0, 0, 1], centre: [0, 0, 0], up: [0, 0, 1] } } });
  check('Q-01 loaded camera distance clamped to ≥ 100 cm', Math.abs(Math.hypot(...d.STATE.view.camera.eye) - 100) < 1e-9, d.STATE.view.camera);
}

// ---------------------------------------------------------------- B7 load warning (no silent value replacement)
{
  const mk = () => ({ schemaVersion: 1, audience: { length: 600, width: 800, listeningHeight: 120 },
    speakers: [{ id: 's1', name: 'Front L', x: 100, y: 200, z: 240, yaw: 0, pitch: 0, angleH: 90, angleV: 60 }], phantoms: [] });
  const warnFor = (parsed) => { const x = loadCoverage(); return x.loadWarning(x.applyLoadedState(parsed)); };
  let st = mk(); st.speakers[0].x = '5';
  const w1 = warnFor(st);
  check('B7 string x → warning naming the speaker', w1 === "⚠ 1 value(s) in this file couldn't be read and were replaced with defaults (Front L). Check them before relying on this layout.", w1);
  st = mk(); st.speakers = ['', '   ', 'Ok'].map((n, i) => ({ id: 's' + i, name: n, x: '5', y: 0, z: 0, yaw: 0, pitch: 0, angleH: 90, angleV: 60 }));
  const wu = warnFor(st);
  check('T4 empty / blank names → "(unnamed)" once, no blank item', wu.includes('defaults ((unnamed), Ok)') , wu);
  check('B7 healthy file → no warning', warnFor(mk()) === '');
  st = mk(); delete st.speakers[0].angleH; delete st.speakers[0].yaw; delete st.audience.width;
  check('B7 missing fields (not wrong values) → no warning', warnFor(st) === '', warnFor(st));
  st = mk(); st.speakers[0].angleH = 400; st.audience.length = NaN; st.phantoms = [{ id: 'p1', name: 'Ph', x: null, y: 0, z: 0 }];
  const w2 = warnFor(st);
  check('B7 out-of-range spread + audience + phantom → counted and deduped names',
    /^⚠ 3 value\(s\).*\(Front L, audience, Ph\)/.test(w2) || /^⚠ 3 value\(s\).*\((?:Front L|audience|Ph), /.test(w2), w2);
  st = mk(); st.speakers = Array.from({ length: 7 }, (_, i) => ({ id: 's' + i, name: 'S' + i, x: 'bad', y: 0, z: 0, yaw: 0, pitch: 0, angleH: 90, angleV: 60 }));
  const w3 = warnFor(st);
  check('B7 more than 5 names → "and K more"', w3.includes('(S0, S1, S2, S3, S4, and 2 more)') && w3.startsWith('⚠ 7 value(s)'), w3);
}

// ---------------------------------------------------------------- Q-01 / F-16 boot loader (saved file opened directly)
{
  const saved = { schemaVersion: 1, metadata: { layoutName: 'Boot' }, audience: { length: 700, width: 900, listeningHeight: 110 },
    speakers: [{ id: 's5', name: 'Only', enabled: true, x: 1, y: 2, z: 3, yaw: 4, pitch: 5, angleH: 80, angleV: 40 }], phantoms: [],
    view: { unit: 'm', cameraPreset: 'side', camera: { eye: [916, -1032, -35], centre: [0, 0, 200], up: [0, 0, 1] }, layers: { coords: true } } };
  const a = loadCoverage({ embeddedStateJson: JSON.stringify(saved) });
  check('boot loader applies the embedded state without warnings', a.bootWarnings.length === 0 && a.STATE.metadata.layoutName === 'Boot'
    && a.STATE.speakers.length === 1 && a.STATE.view.unit === 'm', a.bootWarnings);
  check('Q-01 boot loader restores the free camera', a.STATE.view.camera && a.STATE.view.camera.eye.join() === '916,-1032,-35', a.STATE.view.camera);
}

// ---------------------------------------------------------------- P-04 inline script escaping
{
  const x = api.escapeInlineScript('a</script>b</SCRIPT x<!--y');
  check('P-04 escapes </script (any case) and <!--', !/<\/script/i.test(x) && !x.includes('<!--'), x);
  check('P-04 escaping is idempotent', api.escapeInlineScript(x) === x);
  // The escaped text must still mean the same thing to JavaScript.
  const js = "var s1 = '</script>'; var s2 = `</SCRIPT${1}`; var re = /<\\/script>/; var c = '<!--';";
  const vm = require('vm'); const ctx = {}; vm.createContext(ctx);
  vm.runInContext(api.escapeInlineScript(js) + ';globalThis.out=[s1,s2,re.test("</script>"),c];', ctx);
  check('P-04 escaped JS evaluates to the same strings', JSON.stringify(ctx.out) === JSON.stringify(['</script>', '</SCRIPT1', true, '<!--']), ctx.out);
  check('P-04 </style escaped in inline CSS', !/<\/style/i.test(api.escapeInlineStyle('a{} </style><b>')));
  const src = require('fs').readFileSync(process.env.COVERAGE_JS_OVERRIDE || require('path').join(__dirname, '../../site/coverage/coverage.js'), 'utf8');
  check('P-04 the real coverage.js survives escaping as valid JS', (() => { try { new vm.Script(api.escapeInlineScript(src)); return true; } catch (e) { return false; } })());
}

// ---------------------------------------------------------------- F-19 title
check('F-19 live title for a named layout', api.layoutTitle('工作坊') === '工作坊 — Sound Coverage Sketch');
check('F-19 live title for an unnamed layout', api.layoutTitle('  ') === 'Sound Coverage Sketch');

// ---------------------------------------------------------------- H-06..H-09 hardening (headers, 404 page, vendored p5, demos)
// The headers come from site/_headers through the same parser the browser tests
// use (HEADERS_FILE / INDEX_HTML_OVERRIDE / NOT_FOUND_FILE let mutation-check.js swap a file).
{
  const fs = require('fs'), path = require('path');
  const { headersFor } = require('../pdf/serve');
  const SITE = path.join(__dirname, '../../site');
  const read = f => fs.readFileSync(f, 'utf8');

  const pages = ['/', '/coverage/index.html', '/pdf/index.html', '/demo/Dolby-Atmos-7.1.4-coverage-sketch.html', '/no-such-page'];
  const lacking = (name, want) => pages.filter(p => headersFor(p)[name] !== want);
  check('H-06 every page is served with X-Frame-Options: DENY', lacking('x-frame-options', 'DENY').length === 0, lacking('x-frame-options', 'DENY'));
  check('H-06 every page is served with Strict-Transport-Security: max-age=31536000 (no includeSubDomains / preload)',
    lacking('strict-transport-security', 'max-age=31536000').length === 0, lacking('strict-transport-security', 'max-age=31536000'));
  check('H-06 every page keeps X-Content-Type-Options: nosniff', lacking('x-content-type-options', 'nosniff').length === 0, lacking('x-content-type-options', 'nosniff'));

  const csp = headersFor('/coverage/index.html')['content-security-policy'] || '';
  const dirs = Object.fromEntries(csp.split(';').map(d => d.trim().split(/\s+/)).filter(a => a[0]).map(a => [a[0], a.slice(1)]));
  const foreign = Object.entries(dirs).flatMap(([d, t]) => t.map(x => [d, x]))
    .filter(([d, t]) => !/^'(self|none)'$/.test(t));
  check('H-06 /coverage/ has a CSP', csp.length > 0, csp);
  check('H-06 /coverage/ CSP allows no third-party origin', csp.length > 0 && foreign.length === 0, foreign);
  check("H-06 /coverage/ CSP: scripts only from 'self' (no inline, no eval)", JSON.stringify(dirs['script-src']) === JSON.stringify(["'self'"]), dirs['script-src']);
  check("H-06 /coverage/ CSP forbids framing (frame-ancestors 'none')", JSON.stringify(dirs['frame-ancestors']) === JSON.stringify(["'none'"]), dirs['frame-ancestors']);
  check('H-06 /demo/ saved files get no CSP (they carry inline code)', !headersFor('/demo/x.html')['content-security-policy']);

  // H-07 404.html
  const nf = read(process.env.NOT_FOUND_FILE || path.join(SITE, '404.html'));
  check('H-07 404.html is noindex', /<meta name="robots" content="noindex">/.test(nf));
  check('H-07 404.html links home with an absolute href (it is served at any depth)', /<a href="\/">/.test(nf));
  // no inline <style>: a 404 under /coverage/ comes with the /coverage/ CSP (style-src 'self')
  check('H-07 404.html needs nothing else: no script, no inline style, no external resource; its only links are / and /404.css',
    !/<script/i.test(nf) && !/<style|\sstyle=/i.test(nf) && (nf.match(/\b(src|href)="[^"]*"/g) || []).sort().join() === 'href="/",href="/404.css"' && !/https?:\/\//.test(nf), nf.match(/\b(src|href)="[^"]*"/g));
  check('H-07 404.css pulls in nothing (no url(), no @import)', !/url\(|@import/i.test(read(path.join(SITE, '404.css'))));
  check('H-07 404.html says the page was not found', /<title>Page not found/.test(nf) && /<h1>Page not found<\/h1>/.test(nf));
  check('H-07 404.html is not in the sitemap', !/404/.test(read(path.join(SITE, 'sitemap.xml'))));

  // H-08 vendored p5 + the page that loads it
  const p5file = process.env.P5_VENDOR_FILE || path.join(SITE, 'coverage/vendor/p5.min.js');
  check('H-08 vendor/p5.min.js is byte-identical to lib/p5.min.js of the p5@1.11.0 npm package (sha256)',
    require('crypto').createHash('sha256').update(fs.readFileSync(p5file)).digest('hex') === 'b6f0ef3dee06b7e7bd1636c3a130b1a76ca75f5cd8a236500161bc117fca327b');
  const p5src = read(p5file);
  const banner = /^\/\*! p5\.js v(\d+\.\d+\.\d+)/.exec(p5src);
  check('H-08 vendor/p5.min.js is p5.js v1.11.0', banner && banner[1] === '1.11.0', p5src.slice(0, 60));
  check('H-08 LICENSE-p5js is the LGPL 2.1 text', /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1/.test(read(path.join(SITE, 'coverage/vendor/LICENSE-p5js'))));
  check('H-08 inlining leaves p5 byte-for-byte unchanged (escapeInlineScript is the identity on it)', api.escapeInlineScript(p5src) === p5src);
  const licText = read(path.join(SITE, 'coverage/vendor/LICENSE-p5js'));
  check('H-08 inlining leaves the license text unchanged too (escapeInlineScript is the identity on it)', api.escapeInlineScript(licText) === licText);
  const note = api.buildMetadataComment({ metadata: { layoutName: 'x', createdAt: '', sourceUrl: '', toolVersion: '' } });
  check('H-08 saved-file header names the bundled p5 version, its license and where to get the source',
    banner && note.includes(`p5.js v${banner[1]}`) && /LGPL 2\.1/.test(note) && note.includes(`github.com/processing/p5.js/tree/v${banner[1]}`), note);
  const idx = read(process.env.INDEX_HTML_OVERRIDE || path.join(SITE, 'coverage/index.html'));
  check('H-08 /coverage/ loads p5 from vendor/', /<script src="vendor\/p5\.min\.js" defer><\/script>/.test(idx));
  check('H-08 /coverage/ index.html loads no script or stylesheet from another site',
    !/<(script|link)\b[^>]*\b(src|href)="https?:\/\/(?!tools\.zcreation\.art\/)/.test(idx.replace(/<link rel="canonical"[^>]*>/, '')));

  // H-09 the demos are saved files in the new format (p5.min.js itself mentions a CDN URL in
  // dead code, so look at <script src>, not at the text)
  // attributes of the real <script> elements (a body may mention "<script src=…>" in comments; it never contains "</script")
  const scripts = html => [...html.matchAll(/<script\b([^>]*)>[\s\S]*?<\/script>/g)].map(m => m[1]);
  const selfContained = html => scripts(html).filter(a => /\bid="p5-inline"/.test(a)).length === 1 && !scripts(html).some(a => /\bsrc="https?:/.test(a));
  const demos = fs.readdirSync(path.join(SITE, 'demo')).filter(f => f.endsWith('.html'));
  const notSelfContained = demos.filter(f => !selfContained(read(path.join(SITE, 'demo', f))));
  check('H-09 every demo carries p5 inline and loads no script from another site', demos.length > 0 && notSelfContained.length === 0, notSelfContained);
  const p5Body = html => { const m = /<script\b[^>]*\bid="p5-inline"[^>]*>([\s\S]*?)<\/script>/.exec(html); return m && m[1]; };
  const vendored = read(path.join(SITE, 'coverage/vendor/p5.min.js'));
  const staleP5 = demos.filter(f => p5Body(read(path.join(SITE, 'demo', f))) !== vendored);
  check('H-09 every demo embeds exactly the vendored p5.min.js (re-run regenerate-demos.js after a p5 change)', demos.length > 0 && staleP5.length === 0, staleP5);
  const licBody = html => { const m = /<script\b[^>]*\bid="p5-license"[^>]*>([\s\S]*?)<\/script>/.exec(html); return m && m[1]; };
  const licVendored = read(path.join(SITE, 'coverage/vendor/LICENSE-p5js'));
  const staleLic = demos.filter(f => licBody(read(path.join(SITE, 'demo', f))) !== licVendored);
  check('H-09 every demo carries exactly the vendored LICENSE-p5js (re-run regenerate-demos.js after a change)', demos.length > 0 && staleLic.length === 0, staleLic);
  check('H-09 control: the same check rejects a file saved before 1.2.0', !selfContained(read(path.join(__dirname, 'fixtures/legacy-cdn-Dolby-Atmos-7.1.4.html'))));
}

// ---------------------------------------------------------------- H-10 / H-11 a layout name cannot break the saved file
{
  // H-10: the header comment of a saved file ends exactly once, at its end, whatever the layout name contains
  const mk = n => api.buildMetadataComment({ metadata: { layoutName: n, createdAt: '', sourceUrl: '', toolVersion: '' } });
  const names = ['<!-->', '<!--->', '-->', '--!>', '--', '-', '-'.repeat(80), '\u2014--->', 'x<!--y'];
  for (let n = 1; n <= 8; n++) for (const tail of ['>', '!>']) names.push('x' + '-'.repeat(n) + tail + '<b id="inj">y</b>');
  const broken = names.filter(n => {
    const c = mk(n), body = c.slice(4, -3);
    return !(c.startsWith('<!--') && c.endsWith('-->') && c.indexOf('-->') === c.length - 3 && !body.includes('--') && !c.includes('--!>'));
  });
  check('H-10 buildMetadataComment: for names with runs of 1–8 hyphens before ">" or "!>" (and "<!-->", "<!--") the comment still ends only at its end', broken.length === 0, broken);
  check('H-10 control: the earlier pair-wise replacement leaves a "-->" in "x--->y"', /-->/.test('x--->y'.replace(/--/g, '- -')));
  check('H-10 the layout name is still readable in the comment', mk('Atmos 7.1.4 -- test').includes('Layout name: Atmos 7.1.4 - - test'));

  // H-11: a name read from a file is capped like the input (80), whole characters only
  const load = n => { const a = loadCoverage(); a.applyLoadedState({ schemaVersion: 1, metadata: { layoutName: n } }); return a.STATE.metadata.layoutName; };
  check('H-11 a 500-character name from a file is cut to its first 80 characters', load('音'.repeat(500)) === '音'.repeat(80), load('音'.repeat(500)).length);
  check('H-11 names of 80 characters or fewer are left alone', load('a'.repeat(80)) === 'a'.repeat(80) && load('Atmos 7.1.4') === 'Atmos 7.1.4' && load('') === '');
  const cut = load('a'.repeat(79) + '\u{1F600}');
  check('H-11 a cut inside a surrogate pair leaves no lone surrogate', cut === 'a'.repeat(79), JSON.stringify(cut));
  // worst case that the input allows (80 UTF-16 units of 3-byte characters), with real metadata, laid out as in a saved file
  // ("<!doctype html>", the comment, then <html><head> and <meta charset>); a browser re-save is checked in the browser suite
  const real = { layoutName: '音'.repeat(80), createdAt: new Date().toISOString(), sourceUrl: 'https://tools.zcreation.art/coverage', toolVersion: '1.2.0-beta' };
  const charsetEnd = Buffer.byteLength('<!doctype html>\n' + api.buildMetadataComment({ metadata: real }) + '\n<html lang="en"><head>\n  <meta charset="utf-8">');
  check('H-11 with an 80-character CJK name and real metadata, <meta charset> ends inside the first 1024 bytes', charsetEnd <= 1024, charsetEnd);
}

summary('node fix tests');
