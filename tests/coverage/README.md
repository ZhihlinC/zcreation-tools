# Coverage tool — regression tests

```bash
cd tests/coverage && npm ci && npx playwright install chromium
npm test                 # Node: triangulation dev tests + fix checks (no browser)
```

Serve the site locally from the repo root: `cd site && python3 -m http.server 8000`, then open http://localhost:8000/coverage/.

The tool itself lives in `site/coverage/`. These scripts load it from there.

| Command | What it runs |
| --- | --- |
| `npm test` | `test-fixes-node.js`: runs `__triangulationDevTests()` and the fix checks on the pure functions, through `load-coverage.js` (a Node `vm` with no p5 and no DOM, so the computational code must not depend on p5), plus the static checks on `site/_headers` (X-Frame-Options, HSTS, the `/coverage/` CSP), `404.html`, the vendored p5 and the demos |
| `npm run test:browser` | `test-fixes-browser.js` (Add Speaker / Add Phantom forms, validation, labels, camera limits, 2× PNG, Save / Open HTML, no third-party requests, a whole session under the CSP, saved files that work with no network (also re-saved from inside a saved file), pages that cannot be framed, offline notice for files saved before 1.2.0, Atmos demo hull-open, mobile banner) and `roundtrip.js` (save → reopen round trip, prints a report) |
| `npm run mutation` | `mutation-check.js`: breaks each fix in a temporary copy (repo files are never touched) and checks that the Node tests fail |
| `npm run mutation:browser` | the same, including the browser-suite mutations (a few minutes each, 3 in parallel) |
| `node regenerate-demos.js` | re-saves `site/demo/*.html` with the current `coverage.js` (Open HTML → Save HTML) and checks the layout data is unchanged; run it after editing `coverage.js`, because the demos embed the tool |

Notes:

- p5 is the copy the site serves, `site/coverage/vendor/p5.min.js` (p5.js 1.11.0, byte-identical to `lib/p5.min.js` of the `p5@1.11.0` npm package, sha256 `b6f0ef3dee06b7e7bd1636c3a130b1a76ca75f5cd8a236500161bc117fca327b`). To upgrade p5: replace that file and `LICENSE-p5js` (the saved files embed both; `H-09` compares the demos with them); update the version and sha256 in the `H-08` checks (`test-fixes-node.js`), the version in `buildMetadataComment` (`coverage.js`) and in SPEC §10.1/10.2 and README; then run `node regenerate-demos.js` (the demos embed p5; `H-09` fails until you do) and the whole suite.
- The test server applies the headers from `site/_headers` (CSP, X-Frame-Options, …) and blocks every request that leaves it; every http(s) request is logged in `page.__requests`, and a CSP violation shows up as a console error in `page.__errors`. Nothing needs network access.
- `fixtures/legacy-cdn-Dolby-Atmos-7.1.4.html` is a file saved before 1.2.0 (p5 from the CDN), byte-identical to the demo as it was at `38e8cb9`: the sample for "files saved before 1.2.0 still open" (it carries its own, older, copy of the tool, so it cannot show how the *current* code behaves; the offline notice is checked on a current save with its p5 block swapped for the CDN reference).
- `mutation-check.js` can also swap `site/_headers` (`HEADERS_FILE`), `site/404.html` (`NOT_FOUND_FILE`), `coverage/index.html` and the vendored p5 (`P5_VENDOR_FILE`, node suite only); entries marked `strict` must fail on the *first* FAIL line with the expected check.
- Chromium is launched with a UTF-8 locale (so non-ASCII download names survive) and with `--use-mock-keychain --password-store=basic`.
- Headless Chromium renders WebGL in software at a few fps, so the camera-limit check places the camera out of range and lets the next frame clamp it instead of scrolling.
- Playwright is pinned to the same version here and in `tests/pdf`; bump both together.
