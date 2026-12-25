/* QR Location Label Generator
 * - ResourceIDs table: built-in copy in data/resourceids.json, replaced by an imported
 *   table saved in chrome.storage.local.
 * - QR codes are drawn locally as SVG (no internet, nothing sent anywhere).
 */
(() => {
  "use strict";

  // ---------- Storage (chrome.storage when running as extension) ----------
  const hasChrome = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
  const store = {
    async get(key) {
      if (hasChrome) return (await chrome.storage.local.get(key))[key];
      try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : undefined; } catch { return undefined; }
    },
    async set(key, val) {
      if (hasChrome) return chrome.storage.local.set({ [key]: val });
      try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
    },
    async remove(key) {
      if (hasChrome) return chrome.storage.local.remove(key);
      try { localStorage.removeItem(key); } catch {}
    },
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const norm = (s) => String(s).trim().replace(/\s+/g, " ").toUpperCase();
  const fmt = (n) => n.toLocaleString("en-AU");

  // ---------- State ----------
  let table = null;          // { site, source, updated, rows: [[label, id], ...], custom: bool }
  let index = new Map();     // normalised label -> [label, id]
  const settings = {
    type: "SORT ZONES", arrow: "DOWN", size: { "OVERSIZE": "M", "BAG OVERFLOW": "M", "STAGING": "L", "PICK CART": "S", "TBA": "S" },
    site: "", cartStart: 1, cartCount: 10, fileName: "Generated_Locations", zoom: "0.6",
    inputs: {},                // list text per label type
    overFmt: "OVER", stgFmt: "DOT",
  };
  const TITLES = { "OVERSIZE": "OVERSIZE", "BAG OVERFLOW": "BAG OVERFLOW", "STAGING": "STAGING", "PICK CART": "PICK CART", "TBA": "PACKAGE" };
  const getInput = () => settings.inputs[settings.type] || "";
  const setInput = (v) => { settings.inputs[settings.type] = v; };
  let pendingImport = null;

  // ---------- QR (cached SVG per value) ----------
  const qrCache = new Map();
  function qrSvg(text) {
    let svg = qrCache.get(text);
    if (svg) return svg;
    const qr = qrcode(0, "M");
    qr.addData(text, "Byte");
    qr.make();
    const n = qr.getModuleCount(), q = 2, size = n + q * 2;
    let d = "";
    for (let r = 0; r < n; r++) {
      let c = 0;
      while (c < n) {
        if (qr.isDark(r, c)) {
          const start = c;
          while (c < n && qr.isDark(r, c)) c++;
          d += `M${start + q} ${r + q}h${c - start}v1h-${c - start}z`;
        } else c++;
      }
    }
    svg = `<svg class="qrsvg" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
    qrCache.set(text, svg);
    return svg;
  }

  // ---------- Text fitting (font size in mm so it fits a width in mm) ----------
  const measureCtx = document.createElement("canvas").getContext("2d");
  function fitMm(text, family, weight, maxWidthMm, maxSizeMm) {
    measureCtx.font = `${weight} 100px ${family}`;
    const w = measureCtx.measureText(text).width / 100; // width per 1 unit of font size
    if (!w) return maxSizeMm;
    return Math.max(2, Math.min(maxSizeMm, maxWidthMm / w));
  }
  const ARIAL = 'Arial, "Liberation Sans", Helvetica, sans-serif';
  const CALIBRI = 'Calibri, Carlito, "Segoe UI", Arial, sans-serif';

  const ARROW_UP = '<svg viewBox="0 0 22 34"><path d="M11 0 L22 13 H15 V34 H7 V13 H0 Z" fill="#000"/></svg>';
  const ARROW_DOWN = '<svg viewBox="0 0 22 34"><path d="M11 34 L22 21 H15 V0 H7 V21 H0 Z" fill="#000"/></svg>';

  // ---------- Table loading ----------
  function buildIndex() {
    index = new Map();
    for (const row of table.rows) index.set(norm(row[0]), row);
  }
  async function loadTable() {
    // Web app: no ResourceIDs are built in. The table is imported on this device and kept only here.
    const saved = await store.get("resourceTable");
    table = saved && saved.rows && saved.rows.length ? saved : { site: "", source: "", updated: "", rows: [], custom: false };
    buildIndex();
    showTableStatus();
  }
  function showTableStatus() {
    const has = table.rows.length > 0;
    $("tableStatus").innerHTML = has
      ? `ResourceIDs: <b>${fmt(table.rows.length)}</b> locations${table.site ? " · " + esc(table.site) : ""} · imported ${esc(table.updated || "?")}`
      : `<b style="color:var(--bad)">No ResourceIDs yet</b> · import your Excel file`;
    $("tableInfo").innerHTML = has
      ? `Using <b>${esc(table.source || "?")}</b> (${fmt(table.rows.length)} locations, imported ${esc(table.updated || "?")}). Saved on this device only.`
      : `No table on this device yet.`;
    $("resetTable").hidden = !has;
    // First run: show the setup card and move the import preview into it
    $("setupCard").hidden = has;
    const prev = $("importPreview");
    if (!has && prev.parentElement !== $("setupCard")) $("setupCard").appendChild(prev);
    if (has && prev.parentElement === $("setupCard")) $("tableTools").insertBefore(prev, $("tableToolsRow"));
  }

  // ---------- Build label list ----------
  function parseInput(text) {
    return text.split(/[\r\n,;\t]+/).map((s) => s.trim()).filter((s) => s && norm(s) !== "NAME");
  }
  // Pick cart: "57", "DQD2-Cart-57" or "DQD2-Cart-0057" -> prints DQD2-Cart-57, QR holds DQD2-Cart-0057
  const cartSite = () => (settings.site || table.site || "").trim().toUpperCase();
  function cartItem(name) {
    const m = String(name).trim().match(/^(?:[A-Z0-9]+-CART-)?(\d{1,5})$/i);
    if (!m) return null;
    const n = parseInt(m[1], 10), site = cartSite();
    return { text: `${site}-Cart-${n}`, data: `${site}-Cart-${String(n).padStart(4, "0")}`, ok: true };
  }
  function buildItems() {
    if (settings.type === "PICK CART") {
      const names = parseInput(getInput());
      const items = [], missing = [], seen = new Set();
      let dupes = 0;
      for (const name of names) {
        const c = cartItem(name);
        if (!c) { missing.push(name); continue; }
        if (seen.has(c.data)) dupes++;
        seen.add(c.data); items.push(c);
      }
      return { items, missing, dupes, total: names.length };
    }
    const names = parseInput(getInput());
    if (settings.type === "TBA") {
      const items = names.map((n) => { const v = n.toUpperCase(); return { text: v, data: v }; });
      const dupes = names.length - new Set(items.map((i) => i.data)).size;
      return { items, missing: [], dupes, total: names.length };
    }
    const items = [], missing = [], seen = new Set();
    let dupes = 0;
    for (const name of names) {
      const key = norm(name);
      if (seen.has(key)) dupes++;
      seen.add(key);
      const hit = index.get(key);
      if (hit) items.push({ text: hit[0].toUpperCase(), data: hit[1] });
      else missing.push(name);
    }
    return { items, missing, dupes, total: names.length };
  }

  // ---------- Render ----------
  function renderSort(items) {
    const perPage = 24;
    const withArrow = settings.arrow !== "NONE";
    const arrow = settings.arrow === "UP" ? ARROW_UP : ARROW_DOWN;
    const textWidth = withArrow ? 60 : 74;
    const pages = [];
    for (let p = 0; p < items.length; p += perPage) {
      let html = "";
      for (const it of items.slice(p, p + perPage)) {
        const fs = fitMm(it.text, ARIAL, 700, textWidth, 12.5);
        html += `<div class="sz"><div class="txt" style="font-size:${fs.toFixed(2)}mm">${esc(it.text)}</div>` +
          `<div class="qr">${qrSvg(it.data)}</div>` +
          (withArrow ? `<div class="arr">${arrow}</div>` : "") + `</div>`;
      }
      pages.push(`<div class="page portrait sort">${html}</div>`);
    }
    return { pages, orientation: "portrait" };
  }

  const BLOCK = {
    L: { w: 232, h: 200, per: 1, orient: "landscape" },
    M: { w: 170, h: 140, per: 2, orient: "portrait" },
    S: { w: 98, h: 70, per: 8, orient: "portrait" },
  };
  function renderBlocks(items) {
    const size = settings.size[settings.type] || "M";
    const b = BLOCK[size];
    const rowH = b.h * 0.21, maxW = b.w * 0.92;
    const title = TITLES[settings.type] || settings.type;
    const titleFs = fitMm(title, CALIBRI, 400, maxW, rowH * 0.62);
    const pages = [];
    for (let p = 0; p < items.length; p += b.per) {
      let html = "";
      for (const it of items.slice(p, p + b.per)) {
        const fs = fitMm(it.text, CALIBRI, 400, maxW, rowH * 0.78);
        html += `<div class="blk"><div class="title" style="font-size:${titleFs.toFixed(2)}mm">${esc(title)}</div>` +
          `<div class="name" style="font-size:${fs.toFixed(2)}mm">${esc(it.text)}</div>` +
          `<div class="qrbox">${qrSvg(it.data)}</div></div>`;
      }
      pages.push(`<div class="page ${b.orient} blocks ${size}">${html}</div>`);
    }
    return { pages, orientation: b.orient };
  }

  function render() {
    if (!table) return;
    const { items, missing, dupes, total } = buildItems();
    const out = settings.type === "SORT ZONES" ? renderSort(items) : renderBlocks(items);
    $("page-style").textContent = `@page { size: A4 ${out.orientation}; margin: 0; }`;
    $("pages").innerHTML = out.pages.length ? out.pages.join("") : `<div class="empty">Labels will appear here.</div>`;
    $("pageCount").textContent = out.pages.length ? `${fmt(items.length)} label${items.length === 1 ? "" : "s"} · ${out.pages.length} page${out.pages.length > 1 ? "s" : ""}` : "";
    $("printBtn").disabled = !items.length;

    // Result summary
    let html = "";
    if (total) {
      html += `<div class="ok">${fmt(items.length)} label${items.length === 1 ? "" : "s"} ready</div>`;
      if (dupes) html += `<div class="muted">${dupes} repeated name${dupes > 1 ? "s" : ""} (printed again)</div>`;
      if (missing.length) {
        html += `<div class="bad">${missing.length} ${settings.type === "PICK CART" ? "not a cart number" : "not found in ResourceIDs"} (skipped):</div><ul>` +
          missing.slice(0, 200).map((m) => `<li>${esc(m)}</li>`).join("") +
          (missing.length > 200 ? `<li>…and ${missing.length - 200} more</li>` : "") + `</ul>`;
      }
    }
    $("result").innerHTML = html;
    const n = parseInput(getInput()).length;
    $("inputCount").textContent = n ? `${fmt(n)} entered` : "";
  }

  // ---------- Fill-in boxes (fixed dashes / dots between boxes) ----------
  // Part types: string = fixed text; {k:"L"} one letter; {k:"D", max, len} digits; {k:"T"} free text.
  const FORMATS = {
    SORT:  { hint: "e.g. A5-1G", parts: [{ k: "L", ph: "A" }, { k: "D", len: 2, max: 24, ph: "5" }, "-", { k: "D", len: 1, ph: "1" }, { k: "L", ph: "G" }] },
    OVZ:   { hint: "e.g. G18-P", parts: [{ k: "L", ph: "G" }, { k: "D", len: 2, max: 24, ph: "18" }, "-", { k: "L", ph: "P" }] },
    OVER:  { hint: "e.g. OVER-A4-C", parts: ["OVER-", { k: "L", ph: "A" }, { k: "D", len: 2, max: 24, ph: "4" }, "-", { k: "L", ph: "C" }] },
    ENDCP: { hint: "e.g. ENDCP.D10", parts: ["ENDCP.", { k: "L", ph: "D" }, { k: "D", len: 2, max: 24, ph: "10" }] },
    DOT:   { hint: "e.g. STG.A1", parts: ["STG.", { k: "L", ph: "A" }, { k: "D", len: 3, ph: "1" }] },
    SPACE: { hint: "e.g. STG A.1", parts: ["STG ", { k: "L", ph: "A" }, ".", { k: "D", len: 3, ph: "1" }] },
    TBA:   { hint: "Type or scan a package ID", parts: [{ k: "T", ph: "TBAU0123456789" }] },
  };
  const Boxes = (() => {
    let key = null, fmtDef = null, inputs = [];
    const formatKey = () => {
      const t = settings.type;
      if (t === "SORT ZONES") return "SORT";
      if (t === "OVERSIZE") return "OVZ";
      if (t === "BAG OVERFLOW") return settings.overFmt === "ENDCP" ? "ENDCP" : "OVER";
      if (t === "STAGING") return settings.stgFmt === "SPACE" ? "SPACE" : "DOT";
      if (t === "TBA") return "TBA";
      if (t === "PICK CART") return "CART:" + cartSite();
      return null;
    };
    function build() {
      const k = formatKey();
      const showSub = settings.type === "BAG OVERFLOW" || settings.type === "STAGING";
      $("subFmt").hidden = !showSub;
      if (showSub) {
        $("subFmt").innerHTML = settings.type === "STAGING"
          ? `<button data-v="DOT">STG.A1</button><button data-v="SPACE">STG A.1</button>`
          : `<button data-v="OVER">OVER-A4-C</button><button data-v="ENDCP">ENDCP.D10</button>`;
        setSeg("subFmt", settings.type === "STAGING" ? settings.stgFmt : settings.overFmt);
      }
      if (k === key) return;
      key = k; inputs = [];
      fmtDef = k && k.startsWith("CART:")
        ? { hint: "e.g. cart 57", parts: [`${k.slice(5) || "SITE"}-Cart-`, { k: "D", len: 5, ph: "57" }] }
        : FORMATS[k];
      const wrap = $("boxes");
      wrap.innerHTML = "";
      $("boxSection").hidden = !fmtDef;
      if (!fmtDef) return;
      for (const part of fmtDef.parts) {
        if (typeof part === "string") {
          const s = document.createElement("span");
          s.className = "fixed"; s.textContent = part.trim() || "␣";
          if (!part.trim()) s.classList.add("space");
          wrap.appendChild(s);
          continue;
        }
        const inp = document.createElement("input");
        inp.className = "box " + (part.k === "T" ? "free" : part.k === "L" ? "one" : "d" + part.len);
        inp.placeholder = part.ph; inp.autocomplete = "off"; inp.spellcheck = false;
        inp.inputMode = part.k === "D" ? "numeric" : "text";
        inp.setAttribute("autocapitalize", "characters"); inp.setAttribute("autocorrect", "off"); inp.enterKeyHint = "done";
        if (part.k !== "T") inp.maxLength = part.k === "L" ? 1 : part.len;
        inp._part = part; inp._i = inputs.length;
        inputs.push(inp); wrap.appendChild(inp);
      }
      for (const inp of inputs) {
        inp.addEventListener("beforeinput", onBeforeInput);
        inp.addEventListener("keydown", onKey);
        inp.addEventListener("paste", onPaste);
        inp.addEventListener("input", update);
        inp.addEventListener("focus", () => inp.select());
      }
      $("boxLabel").textContent = k === "TBA" ? "Type or scan a package ID" : k.startsWith("CART:") ? "Type a cart number" : "Type a location";
      $("boxHint").textContent = k === "TBA" || k.startsWith("CART:") ? "Enter = add to list  ·  ✕ or Esc = clear" : `${fmtDef.hint}  ·  Enter = add to list  ·  ✕ or Esc = clear  ·  typing in the first box starts a new one`;
      update();
    }
    const okChar = (part, ch) => part.k === "T" ? !/\s/.test(ch) : part.k === "L" ? /[a-z]/i.test(ch) : /\d/.test(ch);
    function focusBox(i) { if (inputs[i]) { inputs[i].focus(); } }
    function onBeforeInput(e) {
      if (e.inputType !== "insertText" || !e.data) return;
      const inp = e.target, part = inp._part;
      e.preventDefault();
      // Typing in the first box always starts a fresh location
      if (inp._i === 0 && part.k !== "T" && inputs.length > 1) {
        inputs.forEach((i) => (i.value = ""));
      }
      let target = inp;
      for (const raw of e.data) {
        const ch = raw.toUpperCase();
        if (part.k !== "T" && /[-.\s/]/.test(ch)) { if (target.value) focusBox(target._i + 1); target = inputs[target._i + 1] || target; continue; }
        let p = target._part;
        // Character doesn't fit this box (e.g. a letter in a number box): try the next box
        const selLen = Math.abs((target.selectionEnd || 0) - (target.selectionStart || 0));
        if (!okChar(p, ch) || (p.k !== "T" && target.value.length - selLen >= target.maxLength)) {
          const nx = inputs[target._i + 1];
          if (nx && okChar(nx._part, ch) && target.value) { target = nx; target.value = ""; p = nx._part; nx.focus(); }
          else if (!okChar(p, ch)) continue;
        }
        // Digit box with a max (aisles 1-24): a digit that would go over the max moves on
        const stS = target.selectionStart ?? target.value.length, enS = target.selectionEnd ?? target.value.length;
        const kept = target.value.slice(0, stS) + target.value.slice(enS);
        if (p.k === "D" && p.max && kept && +(target.value.slice(0, stS) + ch + target.value.slice(enS)) > p.max) {
          const nx = inputs[target._i + 1];
          if (nx && okChar(nx._part, ch)) { target = nx; target.value = ""; nx.focus(); }
          else continue;
        }
        const st = target.selectionStart, en = target.selectionEnd;
        target.value = target.value.slice(0, st) + ch + target.value.slice(en);
        target.setSelectionRange(st + 1, st + 1);
        // Auto-advance when the box is full, or when no further digit could fit under the max
        const tp = target._part;
        const full = tp.k === "L" || (tp.k === "D" && (target.value.length >= tp.len || (tp.max && +(target.value + "0") > tp.max)));
        if (full && inputs[target._i + 1]) { target = inputs[target._i + 1]; target.focus(); }
      }
      update();
    }
    function onKey(e) {
      const inp = e.target;
      if (e.key === "Enter") { e.preventDefault(); add(); }
      else if (e.key === "Escape") { e.preventDefault(); clear(); }
      else if (e.key === "Backspace" && !inp.value && inp._i > 0) { e.preventDefault(); const pv = inputs[inp._i - 1]; pv.value = pv.value.slice(0, -1); pv.focus(); update(); }
      else if (e.key === "ArrowLeft" && inp.selectionStart === 0 && inp._i > 0) { e.preventDefault(); focusBox(inp._i - 1); }
      else if (e.key === "ArrowRight" && inp.selectionStart === inp.value.length) { e.preventDefault(); focusBox(inp._i + 1); }
    }
    // Paste a whole location ("A5-1G", "a51g", "OVER-A4-C") into any box
    function onPaste(e) {
      const text = (e.clipboardData.getData("text") || "").trim();
      if (!text) return;
      e.preventDefault();
      if (fmtDef.parts[0].k === "T" || /[\r\n]/.test(text)) {
        if (/[\r\n,;\t]/.test(text)) { appendToList(parseInput(text)); return; }  // several IDs: straight to list
        inputs[0].value = text.toUpperCase(); update(); return;
      }
      fill(text);
    }
    function fill(text) {
      let s = text.toUpperCase();
      for (const p of fmtDef.parts) if (typeof p === "string" && p.trim().length > 1) s = s.replace(p.trim(), " ");
      const tokens = s.match(/[A-Z]|\d+/g) || [];
      inputs.forEach((inp) => (inp.value = ""));
      let ti = 0;
      for (const inp of inputs) {
        const p = inp._part;
        while (ti < tokens.length && !(p.k === "L" ? /[A-Z]/.test(tokens[ti]) : /\d/.test(tokens[ti]))) ti++;
        if (ti >= tokens.length) break;
        let tok = tokens[ti];
        if (p.k === "D") {
          let n = Math.min(tok.length, p.len);
          while (n > 1 && p.max && +tok.slice(0, n) > p.max) n--;
          if (n < tok.length) { inp.value = tok.slice(0, n); tokens[ti] = tok.slice(n); continue; }
        }
        inp.value = tok; ti++;
      }
      const empty = inputs.find((i) => !i.value);
      (empty || inputs[inputs.length - 1]).focus();
      update();
    }
    function value() {
      if (!fmtDef || inputs.some((i) => !i.value.trim())) return "";
      let out = "", bi = 0;
      for (const p of fmtDef.parts) out += typeof p === "string" ? p : inputs[bi++].value.trim().toUpperCase();
      return out;
    }
    function lookup(v) {
      if (!v) return null;
      if (settings.type === "TBA") return { text: v, data: v, ok: true };
      if (settings.type === "PICK CART") return cartItem(v);
      const hit = index.get(norm(v));
      return hit ? { text: hit[0].toUpperCase(), data: hit[1], ok: true } : { text: v, ok: false };
    }
    function update() {
      const v = value(), r = lookup(v), st = $("boxStatus");
      if (!r) { st.className = "box-status"; st.innerHTML = ""; }
      else if (r.ok) { st.className = "box-status ok"; st.innerHTML = settings.type === "TBA" ? `✔ ${esc(r.text)}` : settings.type === "PICK CART" ? `✔ ${esc(r.text)} <span class="mono">QR: ${esc(r.data)}</span>` : `✔ ${esc(r.text)} <span class="mono">${esc(r.data)}</span>`; }
      else { st.className = "box-status bad"; st.innerHTML = `✘ ${esc(v)} is not in the ResourceIDs table`; }
      showScan(r && r.ok ? r : null);
    }
    function appendToList(lines) {
      if (!lines.length) return;
      const cur = getInput().replace(/\s+$/, "");
      const next = (cur ? cur + "\n" : "") + lines.join("\n");
      setInput(next); $("input").value = next; $("input").scrollTop = $("input").scrollHeight;
      saveSettings(); render();
    }
    function add() {
      const v = value(), r = lookup(v);
      if (!r) return;
      if (!r.ok) {
        const st = $("boxStatus"); st.className = "box-status bad";
        st.textContent = `✘ ${v} is not in the ResourceIDs table, not added`;
        return;
      }
      appendToList([r.text]);
      // Keep the start (cluster/aisle) and clear the last box, ready for the next one
      const last = inputs[inputs.length - 1];
      last.value = ""; last.focus();
      if (settings.type === "SORT ZONES" && inputs.length === 4) { inputs[3].value = ""; inputs[3].focus(); }
      update();
      const st = $("boxStatus"); st.className = "box-status ok"; st.textContent = `Added ${r.text} to the list`;
    }
    function clear() {
      inputs.forEach((i) => (i.value = ""));
      update();
      if (inputs[0]) inputs[0].focus();
      const st = $("boxStatus"); st.className = "box-status"; st.textContent = "";
    }
    return { build, clear, add, update, appendToList, fill, focus: () => focusBox(0) };
  })();

  // ---------- Big on-screen QR for quick scanning ----------
  function showScan(r) {
    const card = $("scanCard");
    if (!r) { card.hidden = true; card.innerHTML = ""; return; }
    card.hidden = false;
    card.innerHTML = `<div class="scan-name">${esc(r.text)}</div><div class="scan-qr">${qrSvg(r.data)}</div>` +
      `<div class="scan-foot">${settings.type === "TBA" ? "Package ID" : settings.type === "PICK CART" ? "QR holds" : "Resource ID"}: <span class="mono">${esc(r.data)}</span></div>`;
  }

  // ---------- UI wiring ----------
  let saveTimer = null, renderTimer = null;
  function saveSettings() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => store.set("settings", settings), 400);
  }
  function scheduleRender(delay = 150) {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, delay);
  }
  function setSeg(id, value) {
    for (const b of $(id).querySelectorAll("button")) b.classList.toggle("on", b.dataset.v === value);
  }
  function syncUI() {
    const t = settings.type;
    setSeg("type", t);
    setSeg("arrow", settings.arrow);
    setSeg("size", settings.size[t] || "M");
    $("locSection").hidden = false;
    $("input").value = getInput();
    $("input").placeholder = t === "TBA" ? "TBAU0123456789\nTBAU0123456790" : t === "PICK CART" ? "57\n58\n140" : "A5-1G\nG18-P\nOVER-E10-A\nSTG.A1";
    $("listLabel").firstChild.textContent = t === "TBA" ? "Package IDs " : t === "PICK CART" ? "Cart list " : "Locations list ";
    Boxes.build();
    $("cartSection").hidden = t !== "PICK CART";
    $("arrowSection").hidden = t !== "SORT ZONES";
    $("sizeSection").hidden = t === "SORT ZONES";
    $("scanBtns").hidden = !(t === "SORT ZONES" || t === "OVERSIZE");
    const site = (settings.site || table?.site || "SITE").toUpperCase();
    const s = parseInt(settings.cartStart, 10) || 0;
    $("cartExample").textContent = `${site}-Cart-${s}`;
    $("cartExampleQr").textContent = `${site}-Cart-${String(s).padStart(4, "0")}`;
    document.title = settings.fileName || "Generated_Locations";
    document.documentElement.style.setProperty("--zoom", settings.zoom);
  }

  function wire() {
    const segClick = (id, fn) => $(id).addEventListener("click", (e) => {
      const b = e.target.closest("button[data-v]");
      if (!b) return;
      fn(b.dataset.v); syncUI(); saveSettings(); render();
    });
    segClick("type", (v) => { settings.type = v; setTimeout(() => Boxes.focus(), 0); });
    segClick("arrow", (v) => (settings.arrow = v));
    segClick("size", (v) => (settings.size[settings.type] = v));

    $("input").addEventListener("input", (e) => {
      setInput(e.target.value); saveSettings();
      scheduleRender(e.target.value.length > 20000 ? 400 : 150);
    });
    $("clearInput").addEventListener("click", () => {
      $("input").value = ""; setInput(""); saveSettings(); render();
    });
    segClick("subFmt", (v) => { if (settings.type === "STAGING") settings.stgFmt = v; else settings.overFmt = v; });
    for (const id of ["site", "cartStart", "cartCount"]) {
      $(id).addEventListener("input", (e) => { settings[id] = e.target.value; syncUI(); saveSettings(); scheduleRender(); });
    }
    $("fileName").addEventListener("input", (e) => { settings.fileName = e.target.value.trim(); syncUI(); saveSettings(); });
    $("zoom").addEventListener("change", (e) => { settings.zoom = e.target.value; syncUI(); saveSettings(); });
    $("boxAdd").addEventListener("click", () => Boxes.add());
    $("cartRange").addEventListener("click", () => {
      const start = Math.max(0, parseInt(settings.cartStart, 10) || 0);
      const count = Math.min(2000, Math.max(0, parseInt(settings.cartCount, 10) || 0));
      if (!count) return;
      const site = cartSite();
      const lines = Array.from({ length: count }, (_, i) => `${site}-Cart-${start + i}`);
      Boxes.appendToList(lines);
    });
    $("boxClear").addEventListener("click", () => Boxes.clear());
    $("printBtn").addEventListener("click", () => { render(); window.print(); });

    // Table tools
    $("importFile").addEventListener("change", onImportFile);
    $("setupFile").addEventListener("change", onImportFile);
    $("exportCsv").addEventListener("click", exportCsv);
    $("resetTable").addEventListener("click", async () => {
      if (!$("resetTable").dataset.sure) { $("resetTable").dataset.sure = "1"; $("resetTable").textContent = "Tap again to remove the table"; setTimeout(() => { delete $("resetTable").dataset.sure; $("resetTable").textContent = "Remove table from this device"; }, 4000); return; }
      delete $("resetTable").dataset.sure; $("resetTable").textContent = "Remove table from this device";
      await store.remove("resourceTable");
      await loadTable(); qrCache.clear(); syncUI(); render();
    });
    $("lookup").addEventListener("input", (e) => {
      const v = e.target.value.trim();
      if (!v) { $("lookupOut").textContent = ""; return; }
      const hit = index.get(norm(v));
      $("lookupOut").innerHTML = hit ? `<span style="color:var(--ok)">${esc(hit[0])}</span> → ${esc(hit[1])}` : `<span style="color:var(--bad)">Not in table</span>`;
    });
  }

  function flashInfo(msg) {
    const box = $("importPreview");
    box.hidden = false; box.innerHTML = `<div>${esc(msg)}</div>`;
    setTimeout(() => { if (!pendingImport) box.hidden = true; }, 4000);
  }

  // ---------- Import a new ResourceIDs table ----------
  const UUIDISH = /^[0-9a-f]{6,}(-[0-9a-f]{2,})+$/i;
  async function onImportFile(e) {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const box = $("importPreview");
    box.hidden = false; box.innerHTML = "Reading file…";
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array", cellFormula: false, cellHTML: false, cellStyles: false });
      const sheetName = wb.SheetNames.find((n) => n.trim().toLowerCase() === "resourceids") || wb.SheetNames[0];
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false, defval: "" });
      const rows = [], seen = new Set();
      for (const r of aoa) {
        const label = String(r[0] ?? "").trim(), id = String(r[1] ?? "").trim();
        if (!label || !id || !UUIDISH.test(id)) continue;
        const k = norm(label);
        if (seen.has(k)) continue;
        seen.add(k); rows.push([label, id]);
      }
      if (!rows.length) throw new Error(`No "label, resource ID" rows found in sheet "${sheetName}". Columns A and B should hold the location and its ID.`);
      let site = table.site || "";
      const start = wb.Sheets["Start"];
      if (start && start.F4 && start.F4.v) site = String(start.F4.v).trim();

      // Compare with current table
      let added = 0, changed = 0;
      const newKeys = new Set();
      for (const [l, id] of rows) {
        const k = norm(l); newKeys.add(k);
        const old = index.get(k);
        if (!old) added++; else if (old[1] !== id) changed++;
      }
      let removed = 0;
      for (const k of index.keys()) if (!newKeys.has(k)) removed++;

      const today = new Date();
      const updated = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
      pendingImport = { site, source: file.name, updated, rows, custom: true };
      box.innerHTML =
        `<div><b>${esc(file.name)}</b> (sheet “${esc(sheetName)}”)<br>${fmt(rows.length)} locations: ` +
        `<span style="color:var(--ok)">+${fmt(added)} new</span>, <span style="color:var(--bad)">−${fmt(removed)} removed</span>, ${fmt(changed)} changed IDs</div>` +
        `<div class="btns"><button class="go" id="applyImport">Use this table</button><button id="cancelImport">Cancel</button></div>`;
      $("applyImport").onclick = async () => {
        table = pendingImport; pendingImport = null;
        await store.set("resourceTable", table);
        try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch {}
        buildIndex(); qrCache.clear(); showTableStatus(); syncUI(); render();
        flashInfo(`Table updated: ${fmt(table.rows.length)} locations.`);
      };
      $("cancelImport").onclick = () => { pendingImport = null; box.hidden = true; };
    } catch (err) {
      pendingImport = null;
      box.innerHTML = `<div style="color:var(--bad)">Could not import: ${esc(err.message || err)}</div>`;
    }
  }

  function exportCsv() {
    const csv = "Label,ResourceID\r\n" + table.rows.map(([l, id]) => `"${l.replace(/"/g, '""')}",${id}`).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url; a.download = `ResourceIDs_${table.site || "table"}_${table.updated || ""}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ---------- Phone layout: move the big QR card up under the boxes ----------
  const phoneMq = window.matchMedia("screen and (max-width: 820px)");
  function placeScanCard() {
    const card = $("scanCard");
    if (phoneMq.matches) $("boxSection").after(card);
    else $("pages").before(card);
  }
  phoneMq.addEventListener ? phoneMq.addEventListener("change", placeScanCard) : phoneMq.addListener(placeScanCard);

  // Small API for the sticker scanner (scanner.js)
  window.QRApp = {
    type: () => settings.type,
    lookup: (label) => index.get(norm(label)) || null,
    clear: () => Boxes.clear(),
    fill: (text) => { Boxes.fill(text); const st = $("boxStatus"); if (st && st.className.includes("ok")) st.innerHTML = "📷 " + st.innerHTML; },
  };

  // ---------- Start ----------
  async function init() {
    const saved = await store.get("settings");
    if (saved) {
      Object.assign(settings, saved, { size: Object.assign({}, settings.size, saved.size || {}), inputs: Object.assign({}, saved.inputs || {}) });
      if (saved.input && !saved.inputs) settings.inputs[settings.type] = saved.input;   // from v1.0
      delete settings.input;
      // v1.3 -> v1.4: the old "Oversize" tab (OVER / ENDCP) is now "Bag Overflow"
      if (settings.type === "OVERSIZE CART") settings.type = "BAG OVERFLOW";
      if (settings.inputs["OVERSIZE CART"] != null) {
        settings.inputs["BAG OVERFLOW"] = (settings.inputs["BAG OVERFLOW"] || "") + settings.inputs["OVERSIZE CART"];
        delete settings.inputs["OVERSIZE CART"];
      }
      if (settings.size["OVERSIZE CART"]) { settings.size["BAG OVERFLOW"] = settings.size["OVERSIZE CART"]; delete settings.size["OVERSIZE CART"]; }
    }
    if (!(saved && saved.zoom) && window.matchMedia("screen and (max-width: 820px)").matches) settings.zoom = "0.4";
    await loadTable();
    if (!settings.site) settings.site = table.site || "";
    $("site").value = settings.site;
    $("cartStart").value = settings.cartStart;
    $("cartCount").value = settings.cartCount;
    $("fileName").value = settings.fileName;
    $("zoom").value = settings.zoom;
    wire(); syncUI(); placeScanCard(); render();
  }
  init().catch((err) => {
    $("tableStatus").textContent = "Error: " + (err.message || err);
    console.error(err);
  });
})();
