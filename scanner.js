/* Yellow sticker scanner
 * Reads the printed location (e.g. "E 22.3C") from the yellow rotation sticker with the camera,
 * fully offline (Tesseract OCR bundled in lib/ocr).
 *   Sort Zones tab:  E 22.3C -> E22-3C   (keeps the number)
 *   Oversize tab:    G 7.4P  -> G7-P     (drops the number)
 * The result must exist in the ResourceIDs table, then it fills the boxes (big QR shows).
 * Live mode keeps reading until it gets the same valid location twice in a row.
 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const url = (p) => (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL) ? chrome.runtime.getURL(p) : new URL(p, location.href).href;

  // ---------- Reused canvases (making new ones every frame fills phone memory and can crash Safari) ----------
  const pool = {};
  function cv(name, w, h) {
    const c = pool[name] || (pool[name] = document.createElement("canvas"));
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    const x = c.getContext("2d", { willReadFrequently: true });
    x.setTransform(1, 0, 0, 1, 0, 0);
    return c;
  }
  let recogCount = 0;

  // ---------- OCR engine (loaded once, on first use) ----------
  let workerPromise = null;
  function simdSupported() {
    try {
      return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
    } catch { return false; }
  }
  function getWorker() {
    if (!workerPromise) {
      workerPromise = (async () => {
        const w = await Tesseract.createWorker("eng", 1, {
          workerPath: url("lib/ocr/worker.min.js"),
          corePath: url(simdSupported() ? "lib/ocr/tesseract-core-simd-lstm.wasm.js" : "lib/ocr/tesseract-core-lstm.wasm.js"),
          langPath: url("lib/ocr"),
          gzip: true,
          cacheMethod: "none",
          workerBlobURL: false,
        });
        await w.setParameters({
          tessedit_char_whitelist: "ABCDEGHJKLMPTUWXYZ0123456789.",
          tessedit_pageseg_mode: "11", // sparse text: big "E" and smaller "22.3C" on one sticker
        });
        return w;
      })();
      workerPromise.catch(() => { workerPromise = null; });
    }
    return workerPromise;
  }

  // ---------- Find the yellow sticker in a picture ----------
  // Returns candidate stickers: { cx, cy, angle, len, wid } in source pixels, best first.
  function findStickers(src) {
    const W = src.width, H = src.height;
    const s = Math.min(1, 360 / Math.max(W, H));
    const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
    const c = cv("small", w, h);
    const x = c.getContext("2d", { willReadFrequently: true });
    x.drawImage(src, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data;
    const mask = new Uint8Array(w * h), dark = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < w * h; i++, p += 4) {
      const r = d[p], g = d[p + 1], b = d[p + 2];
      if (r > 120 && g > 105 && b < Math.min(r, g) * 0.62 && Math.abs(r - g) < 80) mask[i] = 1;          // yellow
      else if (r > 150 && b > 90 && g < r * 0.78 && g < b && b < r * 0.97) mask[i] = 1;               // pink
      if (r + g + b < 260) dark[i] = 1;
    }
    // Connected yellow areas
    const seen = new Uint8Array(w * h), comps = [];
    const stack = new Int32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      if (!mask[i] || seen[i]) continue;
      let sp = 0, n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      const pts = [];
      stack[sp++] = i; seen[i] = 1;
      while (sp) {
        const k = stack[--sp], px = k % w, py = (k / w) | 0;
        n++; sx += px; sy += py; sxx += px * px; syy += py * py; sxy += px * py;
        if ((n & 3) === 0) pts.push(k);
        const nb = [k - 1, k + 1, k - w, k + w];
        for (let j = 0; j < 4; j++) {
          const q = nb[j];
          if (q < 0 || q >= w * h || seen[q] || !mask[q]) continue;
          if ((j === 0 && px === 0) || (j === 1 && px === w - 1)) continue;
          seen[q] = 1; stack[sp++] = q;
        }
      }
      if (n < w * h * 0.002) continue;
      comps.push({ n, sx, sy, sxx, syy, sxy, pts });
    }
    const out = [];
    for (const k of comps) {
      const mx = k.sx / k.n, my = k.sy / k.n;
      const cxx = k.sxx / k.n - mx * mx, cyy = k.syy / k.n - my * my, cxy = k.sxy / k.n - mx * my;
      const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy); // main direction of the sticker
      const ca = Math.cos(angle), sa = Math.sin(angle);
      const us = [], vs = [];
      for (const p of k.pts) { const dx = p % w - mx, dy = ((p / w) | 0) - my; us.push(dx * ca + dy * sa); vs.push(-dx * sa + dy * ca); }
      us.sort((a, b) => a - b); vs.sort((a, b) => a - b);
      const q = (arr, f) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(f * (arr.length - 1))))];
      const len = q(us, 0.99) - q(us, 0.01), wid = q(vs, 0.99) - q(vs, 0.01);
      if (len < 8 || wid < 4) continue;
      // Score: rectangular, about 1.3-3.5 times longer than wide, with dark print inside
      const boxArea = len * wid, fill = k.n / boxArea;
      let darkIn = 0, tot = 0;
      const step = Math.max(1, Math.round(Math.sqrt(boxArea / 1500)));
      for (let u = -len / 2; u <= len / 2; u += step) for (let v = -wid / 2; v <= wid / 2; v += step) {
        const px = Math.round(mx + u * ca - v * sa), py = Math.round(my + u * sa + v * ca);
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        tot++; if (dark[py * w + px]) darkIn++;
      }
      const darkRatio = tot ? darkIn / tot : 0, aspect = len / wid;
      let score = fill + (darkRatio > 0.06 && darkRatio < 0.55 ? 0.6 : 0) + (aspect > 1.3 && aspect < 3.8 ? 0.4 : 0) + Math.min(0.3, k.n / (w * h) * 3);
      out.push({ cx: mx / s, cy: my / s, angle, len: len / s, wid: wid / s, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  // Cut the sticker out, straightened, with black text on white, about 1100 px long.
  function cutSticker(src, st, flip, target = 1100, mode = "bin") {
    const pad = 1.12, L = st.len * pad, Wd = st.wid * pad;
    const scale = Math.min(3, target / L);
    const c = cv("cut", L * scale, Wd * scale);
    const x = c.getContext("2d", { willReadFrequently: true });
    x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
    x.translate(c.width / 2, c.height / 2);
    x.scale(scale, scale);
    x.rotate(-st.angle + (flip ? Math.PI : 0));
    x.drawImage(src, -st.cx, -st.cy);
    if (mode === "bin") binarize(c); else if (mode === "gray") grayStretch(c);
    return c;
  }
  // Grey with stretched contrast (keeps soft edges, which the reader likes)
  function grayStretch(c) {
    const x = c.getContext("2d", { willReadFrequently: true });
    const img = x.getImageData(0, 0, c.width, c.height), d = img.data;
    const hist = new Uint32Array(256), n = c.width * c.height;
    for (let p = 0; p < d.length; p += 4) { const l = (d[p] * 0.3 + d[p + 1] * 0.59 + d[p + 2] * 0.11) | 0; d[p] = l; hist[l]++; }
    let lo = 0, hi = 255, acc = 0;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc > n * 0.02) { lo = i; break; } }
    acc = 0; for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc > n * 0.25) { hi = i; break; } }
    const k = 255 / Math.max(1, hi - lo);
    for (let p = 0; p < d.length; p += 4) { const v = Math.max(0, Math.min(255, (d[p] - lo) * k)); d[p] = d[p + 1] = d[p + 2] = v; }
    x.putImageData(img, 0, 0);
  }
  function binarize(c) {
    const x = c.getContext("2d", { willReadFrequently: true });
    const img = x.getImageData(0, 0, c.width, c.height), d = img.data;
    const hist = new Uint32Array(256), n = c.width * c.height;
    for (let p = 0; p < d.length; p += 4) { const l = (d[p] * 0.3 + d[p + 1] * 0.59 + d[p + 2] * 0.11) | 0; d[p] = l; hist[l]++; }
    // Otsu threshold
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, th = 128;
    for (let i = 0; i < 256; i++) {
      wB += hist[i]; if (!wB) continue;
      const wF = n - wB; if (!wF) break;
      sumB += i * hist[i];
      const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; th = i; }
    }
    for (let p = 0; p < d.length; p += 4) { const v = d[p] > th ? 255 : 0; d[p] = d[p + 1] = d[p + 2] = v; }
    x.putImageData(img, 0, 0);
  }

  // ---------- Character-by-character reading of the sticker ----------
  // Sticker layout (straightened): big cluster letter on the left, then "22.3C" on the same top line,
  // the 2D code on the right. We find each character by shape and read it with a tight whitelist.
  function blobs(c, rw, rh) {
    const x = c.getContext("2d", { willReadFrequently: true });
    const d = x.getImageData(0, 0, rw, rh).data;
    const blk = new Uint8Array(rw * rh);
    for (let i = 0, p = 0; i < rw * rh; i++, p += 4) blk[i] = d[p] < 128 ? 1 : 0;
    const seen = new Uint8Array(rw * rh), stack = new Int32Array(rw * rh), out = [];
    for (let i = 0; i < rw * rh; i++) {
      if (!blk[i] || seen[i]) continue;
      let sp = 0, n = 0, x0 = rw, y0 = rh, x1 = 0, y1 = 0;
      stack[sp++] = i; seen[i] = 1;
      while (sp) {
        const k = stack[--sp], px = k % rw, py = (k / rw) | 0;
        n++; if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const qx = px + dx, qy = py + dy;
          if (qx < 0 || qy < 0 || qx >= rw || qy >= rh) continue;
          const q = qy * rw + qx;
          if (blk[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
      if (n < 12) continue;
      out.push({ x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, n, edge: x0 === 0 || y0 === 0 || x1 === rw - 1 || y1 === rh - 1 });
    }
    return out;
  }
  function findGlyphs(c) {
    const W = c.width, H = c.height, rw = Math.round(W * 0.74), rh = Math.round(H * 0.72);
    const bs = blobs(c, rw, rh).filter((b) => !b.edge);
    // big cluster letter: tall, fairly narrow, on the left
    const bigs = bs.filter((b) => b.h > 0.28 * H && b.w > 0.04 * W && b.w < 0.25 * W && b.h / b.w > 0.9 && b.h / b.w < 3.5 && b.x0 < 0.4 * W)
      .sort((a, b) => a.x0 - b.x0);
    if (!bigs.length) return null;
    const big = bigs[0];
    // characters of the top line, right of the big letter, tops lined up with it
    const line = bs.filter((b) => b.x0 > big.x1 && b.h > 0.35 * big.h && b.h < 0.9 * big.h && Math.abs(b.y0 - big.y0) < 0.25 * big.h && b.w < 0.15 * W)
      .sort((a, b) => a.x0 - b.x0);
    if (line.length < 3) return null;
    const lh = Math.max(...line.map((b) => b.h));
    // stop at a big gap (the 2D code)
    const chars = [line[0]];
    for (let i = 1; i < line.length; i++) { if (line[i].x0 - chars[chars.length - 1].x1 > 0.8 * lh) break; chars.push(line[i]); }
    const lineBottom = Math.max(...chars.map((b) => b.y1));
    // the dot: small blob sitting on the line bottom, between the characters
    const dots = bs.filter((b) => b.w < 0.3 * lh && b.h < 0.3 * lh && b.w > 0.04 * lh && Math.abs(b.y1 - lineBottom) < 0.2 * lh && b.x0 > chars[0].x1 && b.x1 < chars[chars.length - 1].x0);
    const dot = dots.length ? dots[0] : null;
    let aisle, tier, slot;
    if (chars.length < 3) return null;
    slot = chars[chars.length - 1]; tier = chars[chars.length - 2];
    aisle = dot ? chars.filter((b) => b.x1 < dot.x0) : chars.slice(0, -2);
    if (!aisle.length || aisle.length > 2) return null;
    return { big, aisle, tier, slot };
  }
  function glyphCanvas(src, boxes, padRatio = 0.25, targetH = 44) {
    const x0 = Math.min(...boxes.map((b) => b.x0)), y0 = Math.min(...boxes.map((b) => b.y0));
    const x1 = Math.max(...boxes.map((b) => b.x1)), y1 = Math.max(...boxes.map((b) => b.y1));
    const h = y1 - y0 + 1, w = x1 - x0 + 1, pad = Math.round(h * padRatio), k = targetH / h;
    const c = cv("glyph", (w + 2 * pad) * k, (h + 2 * pad) * k);
    const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
    x.imageSmoothingEnabled = true;
    x.drawImage(src, x0, y0, w, h, pad * k, pad * k, w * k, h * k);
    return c;
  }
  async function ocr(worker, canvas, whitelist, psm) {
    await worker.setParameters({ tessedit_char_whitelist: whitelist, tessedit_pageseg_mode: psm });
    recogCount++;
    const { data } = await worker.recognize(canvas);
    return (data.text || "").replace(/\s+/g, "");
  }
  const SLOT_LETTERS = "ABCDEGHJKLMPTUWXYZ";
  async function readGlyphs(worker, cut) {
    const g = findGlyphs(cut);
    if (!g) return null;
    // read one character; if a mode returns nothing, try the next one
    const one = async (boxes, wl) => {
      for (const [psm, pad] of [["10", 0.25], ["8", 0.4], ["7", 0.6]]) {
        const t = (await ocr(worker, glyphCanvas(cut, boxes, pad), wl, psm)).slice(0, 1);
        if (t) return t;
      }
      return "";
    };
    // read a character 3 ways and keep it only if at least 2 agree (avoids wrong letters like C -> H)
    const vote = async (boxes, wl) => {
      const got = [];
      for (const [psm, pad, h] of [["10", 0.25, 44], ["8", 0.4, 36], ["13", 0.3, 56]]) {
        got.push((await ocr(worker, glyphCanvas(cut, boxes, pad, h), wl, psm)).slice(0, 1));
      }
      const tally = () => { const cnt = {}; for (const x of got) if (x) cnt[x] = (cnt[x] || 0) + 1; const b = Object.keys(cnt).sort((p, q) => cnt[q] - cnt[p])[0]; return [b, b ? cnt[b] : 0]; };
      let [best, n] = tally();
      if (n >= 2 && n === got.filter(Boolean).length) return best;     // all readings agree
      // disagreement or blanks: 2 more readings, then need 3 of 5
      for (const [psm, pad, h] of [["10", 0.5, 30], ["7", 0.35, 48]]) got.push((await ocr(worker, glyphCanvas(cut, boxes, pad, h), wl, psm)).slice(0, 1));
      [best, n] = tally();
      return n >= 3 ? best : "";
    };
    const c = await one([g.big], "ABCDEG");
    let a = (await ocr(worker, glyphCanvas(cut, g.aisle), "0123456789", "7")).replace(/\D/g, "");
    if (!a) a = (await ocr(worker, glyphCanvas(cut, g.aisle, 0.6), "0123456789", "8")).replace(/\D/g, "");
    const t = await vote([g.tier], "0123456789");
    const l = await vote([g.slot], SLOT_LETTERS);
    if (window.QRScanner && window.QRScanner.debug) console.log("glyphs", JSON.stringify({ c, a, t, l }));
    if (!c || !a || a.length > 2 || !t || !l) return null;
    return { c, a: String(parseInt(a, 10)), t, l };
  }

  // ---------- Text -> location ----------
  const CLUSTERS = "ABCDEG";
  function parse(text, mode) {
    const t = text.toUpperCase().replace(/[,:;]/g, ".");
    const found = [];
    // cluster letter, aisle, dot, number, letter  (the big cluster letter may be on its own line)
    const re = /([A-Z])[\s]*(\d{1,2})\s*\.\s*(\d)\s*([A-Z])/g;
    let m;
    while ((m = re.exec(t))) {
      const [, c, a, n, l] = m;
      if (!CLUSTERS.includes(c)) continue;
      const aisle = String(parseInt(a, 10));
      found.push(mode === "OVERSIZE" ? `${c}${aisle}-${l}` : `${c}${aisle}-${n}${l}`);
    }
    return found;
  }
  const parseRaw = (raw) => { const m = raw.match(/^([A-Z])(\d+)\.(\d)([A-Z])$/); return m ? { c: m[1], a: m[2], t: m[3], l: m[4] } : { c: "?", a: "?", t: "?", l: "?" }; };
  const toLoc = (r, mode) => (mode === "OVERSIZE" ? `${r.c}${r.a}-${r.l}` : `${r.c}${r.a}-${r.t}${r.l}`);
  async function readPicture(src, mode, { effort = 1, flipFirst = false } = {}) {
    const worker = await getWorker();
    const stickers = findStickers(src).slice(0, effort > 1 ? 3 : 1);
    if (!stickers.length) return { status: "nosticker", hits: [] };
    const hits = [];
    for (const st of stickers) {
      for (const flip of (flipFirst ? [true, false] : [false, true])) {
        const cut = cutSticker(src, st, flip, 700, "bin");
        const r = await readGlyphs(worker, cut);
        if (!r) continue;                       // layout not found this way up
        const loc = toLoc(r, mode), hit = window.QRApp.lookup(loc);
        if (hit) { hits.push({ loc: hit[0].toUpperCase(), flip, raw: `${r.c}${r.a}.${r.t}${r.l}` }); return { status: "ok", hits }; }
        hits.push({ loc: null, flip, raw: `${r.c}${r.a}.${r.t}${r.l}` });
      }
    }
    return { status: hits.length ? "notintable" : "noread", hits: [], raw: hits.map((h) => h.raw) };
  }

  // ---------- UI ----------
  let stream = null, running = false, lastHit = null, flipPref = false;
  function overlay() {
    let o = $("scanOverlay");
    if (o) return o;
    o = document.createElement("div");
    o.id = "scanOverlay"; o.className = "scan-overlay no-print"; o.hidden = true;
    o.innerHTML = `
      <video id="scanVideo" playsinline muted autoplay></video>
      <div class="scan-guide"><span>Fill this box with the sticker</span></div>
      <div class="scan-bar">
        <div id="scanMsg" class="scan-msg">Starting camera…</div>
        <div class="scan-actions">
          <button id="scanCancel" class="scan-btn">Cancel</button>
          <button id="scanToPhoto" class="scan-btn">📸 Take photo instead</button>
        </div>
      </div>`;
    document.body.appendChild(o);
    $("scanCancel").onclick = stopLive;
    $("scanToPhoto").onclick = () => { stopLive(); $("photoInput").click(); };
    return o;
  }
  const msg = (t) => { const m = $("scanMsg"); if (m) m.textContent = t; };
  const modeNow = () => (window.QRApp.type() === "OVERSIZE" ? "OVERSIZE" : "SORT");

  async function startLive() {
    const o = overlay();
    o.hidden = false; document.body.classList.add("scanning");
    lastHit = null; running = true;
    msg("Starting camera…");
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("no camera API");
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (e) {
      stopLive();
      status(`Live camera isn't available here (${e.name || e.message}). Use 📸 Take photo instead.`, "bad");
      return;
    }
    const v = $("scanVideo");
    v.srcObject = stream;
    try { await v.play(); } catch {}
    msg("Loading text reader…");
    try { await getWorker(); } catch (e) { stopLive(); status("Couldn't load the text reader: " + (e.message || e), "bad"); return; }
    msg("Reading… hold the sticker steady and fill the box");
    loop();
  }
  async function loop() {
    const v = $("scanVideo");
    let tick = 0;
    while (running) {
      if (!v.videoWidth) { await sleep(150); continue; }
      // Only read the middle of the picture (where the guide box is), at a modest size
      const vw = v.videoWidth, vh = v.videoHeight, cw = vw * 0.94, ch = vh * 0.88;
      const s = Math.min(1, 1100 / Math.max(cw, ch));
      const frame = cv("frame", cw * s, ch * s);
      frame.getContext("2d").drawImage(v, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, frame.width, frame.height);
      tick++;
      let r;
      try { r = await readPicture(frame, modeNow(), { flipFirst: flipPref, effort: 1 }); } catch (e) { r = { status: "err", hits: [] }; }
      if (!running) break;
      // Free memory now and then: restart the text reader
      if (recogCount > 300) {
        recogCount = 0;
        try { const w = await workerPromise; workerPromise = null; await w.terminate(); } catch {}
        if (!running) break;
        try { await getWorker(); } catch {}
      }
      await sleep(90);   // let the screen breathe between readings
      if (!running) break;
      if (r.status === "nosticker") { msg("Looking for a yellow or pink sticker…"); lastHit = null; continue; }
      if (!r.hits.length) {
        msg(r.status === "notintable" ? `Read ${r.raw[0]}: not ${modeNow() === "OVERSIZE" ? "an Oversize" : "a Sort Zone"} location. Right tab?` : `Reading… (${tick})  move closer or hold steady`);
        lastHit = null; continue;
      }
      const best = r.hits[0];
      flipPref = best.flip;
      if (lastHit === best.loc) { stopLive(); done(best.loc); return; }   // same answer twice: accept
      lastHit = best.loc; msg(`Checking ${best.loc}…`);
    }
  }
  function stopLive() {
    running = false;
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    const o = $("scanOverlay"); if (o) o.hidden = true;
    document.body.classList.remove("scanning");
  }
  function done(loc) {
    if (navigator.vibrate) try { navigator.vibrate(120); } catch {}
    window.QRApp.fill(loc);
  }
  function status(t, cls) {
    const st = $("boxStatus"); if (!st) return;
    st.className = "box-status " + (cls || ""); st.textContent = t;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function fromPhoto(file) {
    if (!file) return;
    status("Reading photo…", "");
    try {
      const img = await loadImage(file);
      const c = document.createElement("canvas");
      const s = Math.min(1, 2400 / Math.max(img.width, img.height));
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const r = await readPicture(c, modeNow(), { effort: 2 });
      if (r.hits.length) {
        // most common answer wins
        const count = {}; for (const h of r.hits) count[h.loc] = (count[h.loc] || 0) + 1;
        const loc = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
        done(loc);
      } else {
        window.QRApp.clear();
        if (r.status === "nosticker") status("✘ No yellow or pink sticker found in the photo. Try again closer.", "bad");
        else if (r.status === "notintable") status(`✘ Read ${r.raw[0]} but ${toLoc(parseRaw(r.raw[0]), modeNow())} is not in the ResourceIDs table. Right tab?`, "bad");
        else status("✘ Couldn't read the location. Try again closer, with less tilt or glare.", "bad");
      }
    } catch (e) {
      status("✘ Couldn't read the photo: " + (e.message || e), "bad");
    }
  }
  function loadImage(file) {
    return new Promise((res, rej) => {
      const u = URL.createObjectURL(file), img = new Image();
      img.onload = () => { URL.revokeObjectURL(u); res(img); };
      img.onerror = () => { URL.revokeObjectURL(u); rej(new Error("not an image")); };
      img.src = u;
    });
  }

  // Wire buttons (they live in app.html)
  function wire() {
    $("scanLive").addEventListener("click", startLive);
    $("scanPhoto").addEventListener("click", () => $("photoInput").click());
    $("photoInput").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; fromPhoto(f); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && running) stopLive(); });
    // Leaving the app (home button, lock screen) stops the camera
    document.addEventListener("visibilitychange", () => { if (document.hidden && running) stopLive(); });
    window.addEventListener("pagehide", () => { if (running) stopLive(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire); else wire();

  // for testing
  window.QRScanner = { readPicture, findStickers, parse, fromPhoto, startLive, stopLive, getWorker, cutSticker, findGlyphs };
})();
