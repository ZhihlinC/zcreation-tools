// Background thread: HEIC / HEIF bytes → RGBA pixels (libheif + libde265 as
// WebAssembly, vendor/heic/). Started only when a HEIC file is added, so a
// session without one never downloads the decoder.
// libheif applies the file's own rotation and mirroring (irot / imir); the
// pixels that come back are upright and must not be turned again by EXIF.
// Messages: { id, bytes } → { id, width, height, data } | { id, error }
/* global libheif */
importScripts('vendor/heic/libheif.js');

let lib;
const ready = new Promise((resolve, reject) => {
  lib = libheif({ locateFile: f => 'vendor/heic/' + f, onRuntimeInitialized: resolve, onAbort: reject });
});

// display() decodes in a timer of its own: what is thrown there never comes back
// to the code below. Thrown again here, it reaches the page as the worker's
// error event, and the page starts a new worker.
self.onunhandledrejection = e => { throw e.reason; };

self.onmessage = async e => {
  const { id, bytes } = e.data;
  let decoder, images = [];
  try {
    await ready;
    decoder = new lib.HeifDecoder();
    images = decoder.decode(bytes);
    if (!images.length) throw new Error('HEIF image not found');
    // the list is in file order; grid tiles and thumbnails can come before the main picture
    const img = images.find(i => i.is_primary()) || images[0];
    const width = img.get_width(), height = img.get_height();
    const px = new ImageData(width, height);
    for (let i = 3; i < px.data.length; i += 4) px.data[i] = 255; // display() leaves alpha alone when the file has none
    await new Promise((res, rej) => img.display(px, out => (out ? res() : rej(new Error('HEIF processing error')))));
    self.postMessage({ id, width, height, data: px.data.buffer }, [px.data.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  } finally {
    for (const i of images) i.free();
    if (decoder && decoder.decoder) lib.heif_context_free(decoder.decoder);
  }
};
