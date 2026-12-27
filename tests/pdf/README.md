# PDF 頁面整理（tools.zcreation.art/pdf/）

在瀏覽器裡整理 PDF 頁面、在頁面上加方塊等圖形，再下載成新的 PDF。不列在網站首頁，網址只給需要的人。

> 開發與測試：`cd tests/pdf && npm ci && npx playwright install chromium`，再 `npm test`；本機開網站 `cd site && python3 -m http.server 8000`（詳見下方「開發」）。

## 怎麼用

1. **步驟 1・選頁**：按「加入 PDF 或圖片」或把檔案拖進視窗，可以一次加好幾份。每份檔案一個組別（可收合），每頁一個勾勾，一開始全部勾選；拿掉勾勾＝這頁不要（變灰，不會出現在輸出）。點縮圖，右邊的大預覽就顯示那一頁；← → 換頁、空白鍵勾選或取消。Shift＋點（勾勾或縮圖）可以一次設定一段：從上次點的那頁到這頁，全部變成和這頁一樣的狀態（同一份檔案內）。每組有「全選／全不選」，以及 ↑ ↓ 調整整份檔案的順序：輸出會依新的檔案順序重新分組（每份檔案內部的順序不變）；如果步驟 2 已經把不同檔案的頁面混排，會以這次移動為準並提示，Ctrl+Z 可復原。預覽可以收起。
2. **步驟 2・排序與加圖形**：只顯示勾選的頁面。點縮圖選頁（Ctrl 點多選、Shift 點範圍選、Ctrl+A 全選），用「刪除」「複製」整理；拖曳縮圖調順序，不同檔案的頁面可以混排。回步驟 1 拿掉勾勾再勾回來，頁面會回到原檔的順序位置，已畫的圖形也會保留。選取頁面後按「向右轉」（或 R 鍵）每次轉 90°，頁面上已畫的圖形會跟著轉，留在原本蓋住的內容上。圖片頁（用「加入 PDF 或圖片」加進來的圖片）轉的是紙上的那張圖，不是整張紙：紙維持 A4 直向，圖順時針轉 90° 後照同一套規則重新排版（寬度優先、靠上，下面留白）；已畫的圖形跟著圖一起轉、一起放大或縮小（框線粗細和圓角大小不變），轉完會超出紙張的圖形會被推回紙內。步驟 2 右側也有大預覽（和步驟 1 共用右邊的開關），顯示最後點的那一頁**輸出時的樣子**（旋轉、縮放、白邊、圖形都套用），可切換「符合／200%／400%」，放大後拖曳移動。「頁面調整」的滑桿就在這個預覽下方，拉動時預覽即時更新；它可以對選取的頁面設定**縮放**（−10%～+10%，以頁面中心為準；放大可把掃描的黑邊推出頁外，縮小則四周留白）和**白邊**（0～10%，內容不動，四周蓋白，寬度是各邊長的百分比），兩個可以一起用；縮圖上會標示調整值。已畫的圖形不會跟著縮放，位置以調整後的畫面為準。
3. 雙擊縮圖或按「加圖形」：在頁面上拖出方塊、圓角方塊、圓形、直線。顏色、有無框線、框線粗細從工具列選。點圖形可以拖動、拉角落縮放，按 Delete 刪除。上一頁／下一頁換頁，Esc 或「完成」回到頁面總覽。
4. 按「下載 PDF」，可以選**紙張大小**（原始大小／A5／B5／A4／B4／A3；B 系列是影印機常用的 JIS 尺寸：B5 182×257、B4 257×364 mm）：每頁依自己的方向放進直式或橫式紙，等比例縮放、置中留白，不變形、不裁切。再選輸出方式：
   - **原始（建議）**：保留原檔的文字與線條，印刷最清楚，檔案最小。
   - **圖片版・300 dpi（標準）／600 dpi（高品質）**：每頁轉成一張圖片，印出來和預覽完全一樣（字型、透明效果不再因印表機或閱讀器而不同），也不會帶出刪掉頁面的任何內容，白色方塊底下的字也真的消失。不會提升原檔畫質，文字不能再選取；600 dpi 檔案很大，有些印表機會印很久或卡住，一般用 300 dpi 就夠。參考（11/17 實測，近乎空白的測試頁）：150 頁 300 dpi 約 5 秒、11.5 MB；600 dpi 約 13 秒、38 MB；實際考卷內容較多，檔案會更大。產生前會先畫 3 頁估算檔案大小，預估超過約 500 MB 會停下來（太大可能讓分頁記憶體不足而當掉，沒下載的進度會消失），建議改用 300 dpi 或減少頁數；估得太低時，產生到一半超過 500 MB 也會停下。

**加入圖片**：「加入 PDF 或圖片」也收 JPG、PNG、WebP、GIF（只取第一格）、BMP 和 HEIC／HEIF（iPhone 的照片格式；多張連拍只取主圖）。AVIF、SVG、TIFF 不收。
   - 同一次加入的圖片合成一組（顯示成「圖片（N 張）」），組內依檔名排序，數字照數值比（`2` 在 `10` 前面，大小寫不分）；同一批裡有 PDF 的話，PDF 各自一組，圖片這一組排在它們後面。加入一批圖片是一個復原步驟。
   - 每張圖是一頁 A4 直向：圖片寬度＝紙寬減左右各 1 cm（190 mm），靠上、上方留 1 cm，加入時不自動轉向（橫圖就橫放在上面；要轉向用步驟 2 的「向右轉」），下面留白當筆記區。這樣放下去如果超過下緣 1 cm（可用高度 277 mm），才整張等比例縮小到放得進，並且左右置中。像素很少的圖也放大到 190 mm 寬，印出來會糊。下載時選別的紙張，就照一般頁面整頁等比例縮放。
   - 加入時每張圖轉成白底的 JPEG（品質 0.92），保留的像素以「照原樣放」和「轉 90° 放」兩種放法裡需要比較多的那一種為準（各以印出來 300 dpi 計算），比這小的圖保持原像素；所以之後把圖轉向放大，像素夠的圖在 A4、頁面沒有另外放大的情況下仍有 300 dpi，而橫的圖照原樣放時印出來會高於 300 dpi（4:3 的照片約 400 dpi）；超大的圖在解碼時就縮小，不會佔滿記憶體。轉換之後只剩像素：手機照片的方向會轉正，PNG 的透明變成白色（避免 PDF 裡的透明效果讓 Acrobat 列印時卡在「正在平面化」），拍攝地點等 EXIF 資料、色彩設定檔都不會帶進 PDF。
   - HEIC 要自己解碼（Windows 上的 Chrome、Edge 打不開 HEIC），解碼程式（約 1.6 MB）只在加入 HEIC 檔案時才下載。解碼出來的顏色不做色域轉換：iPhone 照片多半是 Display P3，顏色可能略偏。轉換期間進度文字會更新，畫面可以照常操作；轉不出來的檔案會在上方列出檔名，同一批其他檔案照常加入。

Ctrl+Z 可以復原上一步（勾選／取消、刪頁、複製、排序、旋轉、加入檔案、圖形的新增／移動／縮放／刪除／改樣式都算）。大檔案讀取時會顯示進度，讀取和產生下載檔都在背景執行，畫面不會卡住。

## 要知道的事

- **檔案不會上傳。** 全部在這個分頁裡處理。關掉分頁或重新整理，沒下載的進度就沒了（離開前瀏覽器會提醒）。
- **不支援有密碼保護的 PDF**，包括一般閱讀器打得開、但設了權限密碼的檔案。
- **輸出盡量只帶選中頁面自己畫得出來的東西**（已知的路徑都有測試擋住，但不是對整份檔案結構的完整保證，見下方限制）。 原檔的書籤、頁面之間的連結、註解（便利貼、印章、螢光筆）、表單欄位都不會保留，只留網址連結（選了紙張大小時，網址連結也不保留）；預覽也不顯示這些，畫面和下載檔一致。這樣刪掉的頁面、別頁的表單內容、其他軟體藏在頁面裡的資料（例如 Illustrator 的原始檔）才不會跟著被帶進新檔。下載前工具會再檢查一次：輸出裡的頁面數和選的頁數不同就不給下載。
- 原檔裡預設隱藏的圖層，下載後一樣隱藏。
- 頁面內容格式特殊、工具沒辦法逐一檢查的檔案（很少見），會拒絕產生下載檔，而不是冒險把刪掉的頁面帶出去。
- 已知限制：刪掉的頁面會不會殘留，目前靠「白名單＋測試過的情況」，不是逐一物件的完整保證；要完整保證得改寫複製頁面的方式（未做）。多頁共用的字型會整份帶著，所以從字型檔可能看得出刪掉的頁面用過哪些字，但看不到內容；資源名稱用小寫 `#xx` 跳脫的檔案，pdf-lib 本身就處理不好，圖片可能不見。
- 同一頁複製好幾份時，每一份都帶著自己的一套圖片和字型，掃描檔複製多份會讓檔案變大。
- 下載後，圖形會固定畫進頁面，之後不能再當成物件修改。
- **白色方塊只是蓋住**，底下的文字仍在檔案裡，可以被選取、複製、搜尋。
- `site/_headers` 對 `/pdf/*` 設了 CSP（`connect-src 'self'`），頁面連不到任何外部網址，檔案也就送不出去。
- 罕見情況：加密設定不完整的檔案（加密字典缺少 `/P`）會顯示「無法讀取」而不是「有密碼保護」。

## 開發

工具本身在 `site/pdf/`，測試在 `tests/pdf/`（本檔所在位置）。純 HTML＋JavaScript，沒有打包流程。`assemble.js` 是唯一寫出 PDF 的地方（頁面順序、複製頁面、圖形座標換算，以及把圖片排成 A4 頁面的 `imagePlace()`／`imagePixels()`／`imagesToPdf()`，和圖片頁向右轉的 `turnMatrix()`／`turnShape()`）；`app.js` 是頁面總覽（也負責把圖片解碼、轉成 JPEG），`editor.js` 是加圖形的編輯器，`heic-worker.js` 是解 HEIC 的背景執行緒。

本機開啟（module 與 worker 需要 http，不能用 `file://`）：

```bash
cd site && python3 -m http.server 8000   # 然後開 http://localhost:8000/pdf/
```

測試：

```bash
cd tests/pdf
npm ci
npx playwright install chromium
npm test                  # Node：assemble() 的頁數、順序、旋轉、圖形座標
npm run test:browser      # Chromium：整條操作流程、下載檔比對
npm run mutation          # 故意改壞程式（只跑 Node 部分），確認測試會失敗
npm run mutation:browser  # 完整突變檢查（含瀏覽器，159 條用 --only 分 8 份同時跑約 12 分鐘；整批一次跑會久很多）
node make-fixtures.js images   # 只重做 fixtures/images/ 的圖片樣本（要 macOS：用 sips 和 swift；不會動到 PDF 樣本）
```

`test-browser.js` 另外用 macOS 的 PDFKit（`render-pdfkit.swift`）重畫下載的檔案取色，這一步只在 macOS 上跑，其他系統會略過。Playwright 在 `tests/pdf` 和 `tests/coverage` 都釘在同一版，升級時兩邊一起改。

### 函式庫（放在 `site/pdf/vendor/`，不走 CDN）

| 檔案 | 來源 |
| --- | --- |
| `pdf-lib.min.js` | `pdf-lib@1.17.1` 的 `dist/pdf-lib.min.js` |
| `pdf.min.js`、`pdf.worker.min.js` | `pdfjs-dist@6.5.438` 的 `legacy/build/pdf.min.mjs`、`pdf.worker.min.mjs`（改名成 `.js`，確保伺服器用 JS 的 MIME 送出） |
| `cmaps/`、`standard_fonts/` | 同一版 `pdfjs-dist` 的同名資料夾（沒有內嵌字型的中文 PDF 需要 cmaps） |
| `wasm/` | 同一版 `pdfjs-dist/wasm/` 的 jbig2、openjpeg、qcms 與授權檔（不含 quickjs，沒開 scripting） |
| `heic/libheif.js`、`heic/libheif.wasm` | `libheif-js@1.23.7` 的 `libheif-wasm/libheif.js`、`libheif.wasm`，原封不動（sha256 與上游連結見 `heic/SOURCE.txt`）。內含 libheif 1.23.7（[原始碼](https://github.com/strukturag/libheif/tree/v1.23.7)）與 libde265 1.0.15（[原始碼](https://github.com/strukturag/libde265/tree/v1.0.15)），編譯方式見 [libheif-emscripten v1.23.7](https://github.com/catdad-experiments/libheif-emscripten/tree/v1.23.7)（libheif 自己的 `build-emscripten.sh`，只開 libde265，沒有 AV1／JPEG 2000，所以不收 AVIF） |
| `heic/LICENSE-libheif.txt`、`heic/LICENSE-libde265.txt` | libheif 的 `LICENSE`（GNU LGPL v3 與 GPL v3 全文）、libde265 v1.0.15 的 `COPYING` |

HEIC 解碼程式的選擇（2026-12 實測，在 `site/_headers` 現有的 CSP 下）：`heic-to`（含 `heic-to/csp`）要用 `blob:` 網址建 worker，CSP 沒有 `worker-src`，建立時就被擋，要放寬 CSP 才能用，所以不用；`libheif-js` 的 wasm 版不用 `eval`、worker 從本站檔案建立，不改 CSP 就能跑，總大小也較小（約 1.6 MB，`heic-to` 約 3.2 MB 而且是 asm.js）。libheif 與 libde265 是 LGPL-3.0（LGPL-3.0 是加在 GPL-3.0 上的額外條款，所以兩份全文都附）。這兩個檔案是獨立的檔案，由 `heic-worker.js` 載入，沒有改過、也沒有和本工具的程式合併成一個檔案，要換成自己編譯的版本只要換掉它們。

升級步驟：

1. 在 `tests/pdf/package.json` 改 `pdfjs-dist` 版本，`npm install`。
2. 依上表從 `tests/pdf/node_modules/` 重新複製檔案到 `site/pdf/vendor/`（`.mjs` 改名成 `.js`），並更新上表的版本號。
3. 跑 `npm test`、`npm run test:browser`、`npm run mutation:browser`，全部通過再 commit。

什麼時候升級：每季看一次 [pdfjs-dist 的 releases](https://github.com/mozilla/pdf.js/releases)，有安全修正（CVE）就照上面步驟升級。pdf-lib 原版已不再發版；若要換成社群分支 `@cantoo/pdf-lib`，`assemble.js` 的 `PDFLib` 是從參數傳入的，換掉 `site/pdf/vendor/pdf-lib.min.js` 再跑完整測試即可。
