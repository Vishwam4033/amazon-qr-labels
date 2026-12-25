/* Offline support for QR Labels.
 * Everything the app needs is saved on the device the first time it opens,
 * so it keeps working with no internet. Your ResourceIDs table is NOT in here:
 * it is saved separately on the device when you import it.
 * To publish an update: change VERSION, upload the files, then open the app twice.
 */
const VERSION = "qr-labels-v1.7.0";
const FILES = ["./", "app.css", "app.js", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-32.png", "icons/icon-512.png", "icons/icon-maskable-512.png", "index.html", "lib/ocr/LICENSE-tesseract-core.txt", "lib/ocr/LICENSE-tesseract.js.txt", "lib/ocr/eng.traineddata.gz", "lib/ocr/tesseract-core-lstm.wasm.js", "lib/ocr/tesseract-core-simd-lstm.wasm.js", "lib/ocr/tesseract.min.js", "lib/ocr/worker.min.js", "lib/qrcode.js", "lib/xlsx.core.min.js", "manifest.webmanifest", "scanner.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
// Use the saved copy first (fast, works offline); fetch a fresh one in the background
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    caches.open(VERSION).then(async (c) => {
      const hit = await c.match(req, { ignoreSearch: true });
      const fresh = fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || fresh;
    })
  );
});
