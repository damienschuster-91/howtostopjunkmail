// Permanent opt-out mailing tool.
// Everything up to payment happens in the browser: the form is turned into page images,
// the signature and date are placed on it, and a print-ready PDF is built with pdf-lib.
// After payment the PDF is sent to /api/optout-send, which hands it to Lob.

import * as pdfjsLib from '/vendor/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';

const { PDFDocument, StandardFonts, rgb } = window.PDFLib;

const PAGE_W = 612, PAGE_H = 792;          // US Letter in PDF points
const PX_W = 1700, PX_H = 2200;            // the same page at 200 dpi
const PT_PER_PX = PAGE_W / PX_W;
const MAX_PAGES = 4;
const MAX_UPLOAD = 20 * 1024 * 1024;
const MAX_FINAL = 3 * 1024 * 1024;
const DATE_SIZE = 11;
const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ');
const PENDING_KEY = 'hsjm-optout-pending';
const PENDING_MAX_AGE = 2 * 60 * 60 * 1000;

const $ = (id) => document.getElementById(id);
const show = (el, on = true) => { el.hidden = !on; };
const setMsg = (el, text) => { el.textContent = text || ''; el.hidden = !text; };

const state = {
  ready: false, mode: null,
  pages: [],            // canvases, one per page, PX_W x PX_H
  pageIndex: 0,
  formText: '',
  sig: null,            // { dataUrl, aspect }
  sigBox: { x: 90, y: 600, w: 150, h: 40 },   // points, measured from the top-left of the page
  dateBox: { x: 400, y: 626 },
  finalBytes: null,
  resumeSession: null,  // a paid-hold session waiting for the form to be uploaded again
};

// ───────────────────────── status ─────────────────────────
async function loadStatus() {
  try {
    const r = await fetch('/api/optout-status', { cache: 'no-store' });
    const j = await r.json();
    state.ready = Boolean(j.ready); state.mode = j.mode || null;
  } catch (e) { state.ready = false; }
  const note = $('status-note');
  if (!state.ready) {
    note.innerHTML = '<strong>Mailing is not switched on yet.</strong> You can prepare and download your signed form here, but we cannot take payment or mail it for you right now. Nothing will be charged.';
    show(note);
  } else if (state.mode === 'test') {
    note.innerHTML = '<strong>Test mode.</strong> Payments use Stripe test cards and no letter is printed or mailed.';
    show(note);
  }
  updatePayButton();
}

// ───────────────────────── upload ─────────────────────────
function sniff(bytes) {
  if (bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'pdf';
  if (bytes.length > 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
  return null;
}

function blankPage() {
  const c = document.createElement('canvas');
  c.width = PX_W; c.height = PX_H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, PX_W, PX_H);
  return c;
}

async function pagesFromPdf(bytes) {
  let doc;
  try {
    doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  } catch (e) {
    if (e && e.name === 'PasswordException') throw new Error('That PDF is password protected. Save the form again without a password.');
    throw new Error('We could not read that PDF. Try saving the form again, or upload a screenshot.');
  }
  if (doc.numPages > MAX_PAGES) throw new Error(`That file has ${doc.numPages} pages. Upload only the Permanent Opt-Out Election form (up to ${MAX_PAGES} pages).`);
  const pages = []; const labels = []; let text = '';
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(PX_W / base.width, PX_H / base.height);
    const vp = page.getViewport({ scale });
    const tmp = document.createElement('canvas');
    tmp.width = Math.round(vp.width); tmp.height = Math.round(vp.height);
    const tctx = tmp.getContext('2d');
    tctx.fillStyle = '#fff'; tctx.fillRect(0, 0, tmp.width, tmp.height);
    await page.render({ canvasContext: tctx, viewport: vp }).promise;
    const c = blankPage();
    const offX = Math.round((PX_W - tmp.width) / 2), offY = Math.round((PX_H - tmp.height) / 2);
    c.getContext('2d').drawImage(tmp, offX, offY);
    pages.push(c);
    // Text positions, converted to points from the top-left of our Letter page.
    const tc = await page.getTextContent();
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      text += it.str + ' ';
      const [vx, vy] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
      labels.push({
        page: n - 1, str: it.str,
        x: (vx + offX) * PT_PER_PX, baseline: (vy + offY) * PT_PER_PX,
        width: (it.width || 0) * scale * PT_PER_PX,
      });
    }
  }
  return { pages, labels, text };
}

async function pagesFromImage(bytes, kind) {
  const blob = new Blob([bytes], { type: kind === 'png' ? 'image/png' : 'image/jpeg' });
  let bmp;
  try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
  catch (e) { throw new Error('We could not read that image. Try a PDF or a different screenshot.'); }
  if (bmp.width < 500 || bmp.height < 500) throw new Error('That image is too small to print clearly. Upload a larger screenshot or a PDF.');
  const c = blankPage();
  const margin = 70;
  const scale = Math.min((PX_W - margin * 2) / bmp.width, (PX_H - margin * 2) / bmp.height);
  const w = bmp.width * scale, h = bmp.height * scale;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, (PX_W - w) / 2, margin, w, h);
  return { pages: [c], labels: [], text: '' };
}

async function handleFile(file) {
  setMsg($('file-err'), ''); setMsg($('file-ok'), '');
  invalidate();
  if (!file) return;
  if (file.size > MAX_UPLOAD) return setMsg($('file-err'), 'That file is larger than 20 MB. Upload a smaller copy.');
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); }
  catch (e) { return setMsg($('file-err'), 'We could not open that file.'); }
  const kind = sniff(bytes);
  if (!kind) return setMsg($('file-err'), 'Upload a PDF, PNG or JPG. Photos in HEIC format need to be converted first.');
  setMsg($('file-ok'), 'Reading your form');
  let out;
  try { out = kind === 'pdf' ? await pagesFromPdf(bytes) : await pagesFromImage(bytes, kind); }
  catch (e) { setMsg($('file-ok'), ''); return setMsg($('file-err'), e.message || 'We could not read that file.'); }

  state.pages = out.pages; state.formText = out.text;
  autoPlace(out.labels);
  const looksRight = /permanent\s+opt-?\s?out/i.test(out.text);
  const n = out.pages.length;
  let ok = `Loaded ${file.name} (${n} page${n === 1 ? '' : 's'}).`;
  if (kind === 'pdf' && out.text.trim() && !looksRight) ok += ' This does not look like the Permanent Opt-Out Election form, so check it carefully below.';
  setMsg($('file-ok'), ok);

  const sel = $('page-select'); sel.innerHTML = '';
  for (let i = 0; i < n; i++) { const o = document.createElement('option'); o.value = String(i); o.textContent = String(i + 1); sel.appendChild(o); }
  sel.value = String(state.pageIndex);
  show($('page-pick'), n > 1);
  show($('step-sign')); show($('step-place')); show($('step-from'));
  initPad();
  drawStage();
}

// Guess where the signature and date go from the words on the form. The user can drag them.
function autoPlace(labels) {
  const hint = $('place-hint');
  const sigLabel = labels.filter(l => /signature/i.test(l.str)).sort((a, b) => b.page - a.page || b.baseline - a.baseline)[0];
  if (!sigLabel) {
    state.pageIndex = Math.max(0, state.pages.length - 1);
    state.sigBox = { x: 110, y: 380, w: 150, h: 40 };
    state.dateBox = { x: 330, y: 380 + 40 - DATE_SIZE };
    hint.textContent = 'We could not find the signature line automatically. Drag both boxes into place.';
    return;
  }
  const after = (l, word) => {
    const i = l.str.search(/_{2,}/);
    const m = l.str.match(word);
    let frac = 1;
    if (i > 0) frac = i / l.str.length;
    else if (m && l.str.length > m.index + m[0].length + 2) frac = (m.index + m[0].length + 1) / l.str.length;
    return l.x + l.width * frac + 8;
  };
  state.pageIndex = sigLabel.page;
  const w = Number($('sig-size').value) || 150;
  state.sigBox = { x: Math.min(after(sigLabel, /signature:?/i), PAGE_W - w - 20), y: sigLabel.baseline - 36, w, h: 40 };
  const dateLabel = labels
    .filter(l => l.page === sigLabel.page && /\bdate\b/i.test(l.str) && Math.abs(l.baseline - sigLabel.baseline) < 60)
    .sort((a, b) => Math.abs(a.baseline - sigLabel.baseline) - Math.abs(b.baseline - sigLabel.baseline))[0];
  if (dateLabel) {
    let x;
    if (dateLabel === sigLabel) {
      const m = dateLabel.str.match(/\bdate:?/i);
      x = dateLabel.x + dateLabel.width * ((m.index + m[0].length + 1) / dateLabel.str.length) + 8;
    } else x = after(dateLabel, /\bdate:?/i);
    state.dateBox = { x: Math.min(x, PAGE_W - 90), y: dateLabel.baseline - DATE_SIZE };
  } else {
    state.dateBox = { x: Math.min(state.sigBox.x + w + 40, PAGE_W - 90), y: sigLabel.baseline - DATE_SIZE };
  }
  hint.textContent = 'We placed them next to the words "Signature" and "Date" on your form. Drag to adjust if they are not on the lines.';
}

// ───────────────────────── signature pad ─────────────────────────
let padReady = false, padInk = false, drawing = false, last = null;
function initPad() {
  if (padReady) return;
  const c = $('pad');
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  c.width = Math.round(c.clientWidth * dpr); c.height = Math.round(c.clientHeight * dpr);
  const ctx = c.getContext('2d');
  ctx.scale(dpr, dpr); ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#111';
  const pos = (e) => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  c.addEventListener('pointerdown', (e) => {
    e.preventDefault(); c.setPointerCapture(e.pointerId); drawing = true; last = pos(e);
    ctx.beginPath(); ctx.arc(last.x, last.y, 1.2, 0, Math.PI * 2); ctx.fillStyle = '#111'; ctx.fill(); padInk = true;
  });
  c.addEventListener('pointermove', (e) => {
    if (!drawing) return; e.preventDefault();
    const p = pos(e); ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); last = p;
  });
  const end = () => { if (!drawing) return; drawing = false; captureSignature(); };
  c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end); c.addEventListener('pointerleave', end);
  padReady = true;
}

function clearPad() {
  const c = $('pad');
  const ctx = c.getContext('2d');
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, c.width, c.height); ctx.restore();
  padInk = false; state.sig = null; invalidate(); drawStage();
}

function captureSignature() {
  if (!padInk) return;
  const c = $('pad');
  const ctx = c.getContext('2d');
  const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return;
  const pad = 6;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(width - 1, x1 + pad); y1 = Math.min(height - 1, y1 + pad);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  out.getContext('2d').drawImage(c, x0, y0, w, h, 0, 0, w, h);
  state.sig = { dataUrl: out.toDataURL('image/png'), aspect: w / h };
  sizeSignature();
  invalidate(); drawStage();
}

function sizeSignature() {
  if (!state.sig) return;
  let w = Number($('sig-size').value) || 150;
  let h = w / state.sig.aspect;
  if (h > 80) { h = 80; w = h * state.sig.aspect; }
  const bottom = state.sigBox.y + state.sigBox.h;      // keep the bottom edge on the line
  state.sigBox.w = w; state.sigBox.h = h; state.sigBox.y = bottom - h;
  clampBoxes();
}

// ───────────────────────── date ─────────────────────────
function todayText() {
  const d = new Date();
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
}
function validDate(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (!m) return false;
  const mo = Number(m[1]), da = Number(m[2]), yr = Number(m[3]);
  const d = new Date(yr, mo - 1, da);
  return d.getFullYear() === yr && d.getMonth() === mo - 1 && d.getDate() === da && yr >= 2024 && yr <= 2100;
}

// ───────────────────────── placement stage ─────────────────────────
function stageScale() { return $('stage').clientWidth / PAGE_W; }
function dateWidthPts() {
  const c = document.createElement('canvas').getContext('2d');
  c.font = `${DATE_SIZE}px Helvetica, Arial, sans-serif`;
  return c.measureText($('date').value || 'MM/DD/YYYY').width + 2;
}
function clampBoxes() {
  const s = state.sigBox, d = state.dateBox;
  s.x = Math.min(Math.max(8, s.x), PAGE_W - s.w - 8); s.y = Math.min(Math.max(8, s.y), PAGE_H - s.h - 8);
  d.x = Math.min(Math.max(8, d.x), PAGE_W - dateWidthPts() - 8); d.y = Math.min(Math.max(8, d.y), PAGE_H - DATE_SIZE - 8);
}
function drawStage() {
  if (!state.pages.length) return;
  const src = state.pages[state.pageIndex];
  const cv = $('page-canvas');
  if (cv.width !== 1224) { cv.width = 1224; cv.height = 1584; }
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, cv.width, cv.height);
  layoutMarks();
}
function layoutMarks() {
  clampBoxes();
  const k = stageScale();
  const ms = $('mark-sig'), md = $('mark-date');
  if (state.sig) {
    $('mark-sig-img').src = state.sig.dataUrl;
    Object.assign(ms.style, { left: `${state.sigBox.x * k}px`, top: `${state.sigBox.y * k}px`, width: `${state.sigBox.w * k}px`, height: `${state.sigBox.h * k}px`, display: 'block' });
  } else ms.style.display = 'none';
  $('mark-date-text').textContent = $('date').value;
  Object.assign(md.style, { left: `${state.dateBox.x * k}px`, top: `${state.dateBox.y * k}px`, height: `${DATE_SIZE * k}px`, width: `${dateWidthPts() * k}px`, fontSize: `${DATE_SIZE * k}px`, display: 'flex' });
}
function makeDraggable(el, box) {
  let start = null;
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); el.setPointerCapture(e.pointerId);
    start = { px: e.clientX, py: e.clientY, x: box().x, y: box().y };
  });
  el.addEventListener('pointermove', (e) => {
    if (!start) return;
    const k = stageScale();
    box().x = start.x + (e.clientX - start.px) / k; box().y = start.y + (e.clientY - start.py) / k;
    layoutMarks();
  });
  const end = () => { if (start) { start = null; invalidate(); } };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  el.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 2;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault(); box().x += d[0]; box().y += d[1]; layoutMarks(); invalidate();
  });
}

// ───────────────────────── build the PDF ─────────────────────────
function canvasJpeg(canvas, quality) {
  return new Promise((resolve, reject) => canvas.toBlob(async (b) => {
    if (!b) return reject(new Error('Could not prepare the page.'));
    resolve(new Uint8Array(await b.arrayBuffer()));
  }, 'image/jpeg', quality));
}
function dataUrlBytes(url) {
  const bin = atob(url.split(',')[1]); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function buildFinal() {
  for (const quality of [0.9, 0.78, 0.62]) {
    const doc = await PDFDocument.create();
    doc.setTitle('Permanent Opt-Out Election form'); doc.setProducer('HowToStopJunkMail.org'); doc.setCreator('HowToStopJunkMail.org');
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < state.pages.length; i++) {
      const jpg = await doc.embedJpg(await canvasJpeg(state.pages[i], quality));
      const page = doc.addPage([PAGE_W, PAGE_H]);
      page.drawImage(jpg, { x: 0, y: 0, width: PAGE_W, height: PAGE_H });
      if (i === state.pageIndex) {
        const png = await doc.embedPng(dataUrlBytes(state.sig.dataUrl));
        const s = state.sigBox;
        page.drawImage(png, { x: s.x, y: PAGE_H - s.y - s.h, width: s.w, height: s.h });
        // The on-screen box holds the text with its baseline about 85% of the way down.
        page.drawText($('date').value, { x: state.dateBox.x, y: PAGE_H - (state.dateBox.y + DATE_SIZE * 0.8465), size: DATE_SIZE, font, color: rgb(0, 0, 0) });
      }
    }
    const bytes = await doc.save();
    if (bytes.length <= MAX_FINAL) return bytes;
  }
  throw new Error('The finished form is too large to send. Upload a smaller or simpler copy of the form.');
}

async function renderReview(bytes) {
  const holder = $('review'); holder.innerHTML = '';
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 2 });
    const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
    c.setAttribute('aria-label', `Page ${n} of the form we will mail`);
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    holder.appendChild(c);
  }
  return doc.numPages;
}

function readFrom() {
  return {
    name: $('from-name').value.trim(), line1: $('from-line1').value.trim(), line2: $('from-line2').value.trim(),
    city: $('from-city').value.trim(), state: $('from-state').value, zip: $('from-zip').value.trim(),
  };
}
function fromError(f) {
  if (f.name.length < 2) return 'Enter your full name.';
  if (f.line1.length < 3) return 'Enter your street address.';
  if (f.city.length < 2) return 'Enter your city.';
  if (!STATES.includes(f.state)) return 'Choose your state.';
  if (!/^\d{5}(-\d{4})?$/.test(f.zip)) return 'Enter a 5-digit ZIP code.';
  return '';
}

let downloadUrl = null;
async function showReview(bytes) {
  state.finalBytes = bytes;
  await renderReview(bytes);
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  $('download').href = downloadUrl;
  // If we could read the form's text and it shows the address we mail to, no extra check is needed.
  const addressSeen = /530200/.test(state.formText);
  show($('addr-check-row'), !addressSeen); $('addr-check').checked = false; $('auth-check').checked = false;
  if (state.resumeSession) { $('pay-btn').textContent = 'Mail my form'; $('pay-help').textContent = 'Your payment hold is already in place. You will not be asked to pay again.'; }
  show($('step-review')); updatePayButton();
  $('step-review').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function review() {
  setMsg($('from-err'), ''); setMsg($('sign-err'), '');
  if (!state.pages.length) return setMsg($('from-err'), 'Upload your form first.');
  if (!state.sig) { setMsg($('sign-err'), 'Draw your signature in the box.'); $('step-sign').scrollIntoView({ behavior: 'smooth' }); return setMsg($('from-err'), 'Your signature is missing. See step 3.'); }
  if (!validDate($('date').value)) { setMsg($('sign-err'), 'Enter the date as MM/DD/YYYY.'); return setMsg($('from-err'), 'The date is not valid. See step 3.'); }
  const err = fromError(readFrom());
  if (err) return setMsg($('from-err'), err);
  const btn = $('review-btn'); btn.disabled = true; btn.textContent = 'Building your form';
  try { await showReview(await buildFinal()); }
  catch (e) { setMsg($('from-err'), e.message || 'We could not build the form. Please try again.'); }
  finally { btn.disabled = false; btn.textContent = 'Review my signed form'; }
}

// Any change after the review means the reviewed copy is stale.
function invalidate() {
  if (!state.finalBytes) return;
  state.finalBytes = null; show($('step-review'), false); updatePayButton();
}
function updatePayButton() {
  const needAddr = !$('addr-check-row').hidden;
  const ok = Boolean(state.finalBytes) && state.ready && $('auth-check').checked && (!needAddr || $('addr-check').checked);
  $('pay-btn').disabled = !ok;
}

// ───────────────────────── keeping the form across the Stripe redirect ─────────────────────────
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('hsjm-optout', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
}
function toB64(bytes) {
  let s = ''; const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(s);
}
function fromB64(b64) {
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function savePending(bytes, from) {
  const rec = { bytes, from, addressSeen: /530200/.test(state.formText), savedAt: Date.now() };
  let saved = false;
  try {
    const db = await idb();
    await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(rec, PENDING_KEY); tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
    saved = true;
  } catch (e) { /* fall through to sessionStorage */ }
  try { sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...rec, bytes: toB64(bytes) })); saved = true; } catch (e) { /* storage full or blocked */ }
  return saved;
}
async function loadPending() {
  let rec = null;
  try {
    const db = await idb();
    rec = await new Promise((res, rej) => { const rq = db.transaction('kv').objectStore('kv').get(PENDING_KEY); rq.onsuccess = () => res(rq.result || null); rq.onerror = () => rej(rq.error); });
  } catch (e) { rec = null; }
  if (!rec) {
    try { const raw = sessionStorage.getItem(PENDING_KEY); if (raw) { rec = JSON.parse(raw); rec.bytes = fromB64(rec.bytes); } } catch (e) { rec = null; }
  }
  if (!rec || !rec.bytes) return null;
  if (Date.now() - rec.savedAt > PENDING_MAX_AGE) { await clearPending(); return null; }
  rec.bytes = new Uint8Array(rec.bytes);
  return rec;
}
async function clearPending() {
  try { const db = await idb(); db.transaction('kv', 'readwrite').objectStore('kv').delete(PENDING_KEY); } catch (e) { /* ignore */ }
  try { sessionStorage.removeItem(PENDING_KEY); } catch (e) { /* ignore */ }
}

// ───────────────────────── pay and send ─────────────────────────
async function pay() {
  setMsg($('pay-err'), '');
  if (!state.finalBytes) return;
  if (state.resumeSession) return sendForm(state.resumeSession, state.finalBytes);
  const btn = $('pay-btn'); btn.disabled = true; btn.textContent = 'Opening secure payment';
  const from = readFrom();
  const fromErr = fromError(from);
  if (fromErr) { btn.textContent = 'Pay $3.99 and mail it'; updatePayButton(); return setMsg($('pay-err'), `${fromErr} Start over to change your return address.`); }
  const saved = await savePending(state.finalBytes, from);
  if (!saved) {
    btn.textContent = 'Pay $3.99 and mail it'; updatePayButton();
    return setMsg($('pay-err'), 'Your browser is blocking storage, so we cannot keep your form while you pay. Turn off private browsing and try again.');
  }
  try {
    const r = await fetch('/api/optout-checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from, authorized: true }) });
    const j = await r.json();
    if (!r.ok || !j.url) throw new Error(j.error || 'We could not start the payment. Nothing was charged.');
    window.location.assign(j.url);
  } catch (e) {
    btn.textContent = 'Pay $3.99 and mail it'; updatePayButton();
    setMsg($('pay-err'), e.message || 'We could not start the payment. Nothing was charged.');
  }
}

function showDone(j) {
  show($('flow'), false); show($('facts'), false); show($('working'), false); show($('resume-note'), false);
  let eta = 'About 4 to 6 business days';
  if (j.expected_delivery_date) {
    const d = new Date(`${j.expected_delivery_date}T12:00:00`);
    if (!Number.isNaN(d.getTime())) eta = `Around ${d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}`;
  }
  $('done-eta').textContent = eta; $('done-ref').textContent = j.letter_id || '';
  if (j.mode === 'test') {
    $('done-title').textContent = 'Test run complete';
    $('done-lede').textContent = 'Test mode: this was a practice run. No letter was printed or mailed.';
    $('done-charge').textContent = 'Nothing. This was a Stripe test payment.';
  }
  show($('done')); $('done').scrollIntoView({ block: 'start' });
  clearPending();
}

async function sendForm(sessionId, bytes) {
  show($('flow'), false); show($('facts'), false); show($('done'), false);
  setMsg($('working-err'), ''); show($('retry-btn'), false); show($('restart-btn'), false);
  $('working-text').textContent = 'This takes a few seconds. Please keep this page open.';
  show($('working'));
  let r, j;
  try {
    r = await fetch('/api/optout-send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: sessionId, pdf_base64: bytes ? toB64(bytes) : undefined }) });
    j = await r.json();
  } catch (e) {
    $('working-text').textContent = '';
    setMsg($('working-err'), 'We lost the connection before the form was sent. You have not been charged. Check your connection and try again.');
    $('retry-btn').onclick = () => sendForm(sessionId, bytes); show($('retry-btn'));
    return;
  }
  if (r.ok && j.ok) return showDone(j);
  $('working-text').textContent = '';
  if (j.needs_form) {
    // The hold is in place but the form did not survive the trip to Stripe and back.
    state.resumeSession = sessionId;
    show($('working'), false); show($('flow')); show($('facts'));
    const note = $('resume-note');
    note.innerHTML = '<strong>Your payment hold is in place, but we need your form again.</strong> Upload and sign it below, then choose "Mail my form." You will not be asked to pay twice.';
    show(note); note.scrollIntoView({ block: 'start' });
    return;
  }
  setMsg($('working-err'), j.error || 'Something went wrong. You have not been charged.');
  if (j.retry) { $('retry-btn').onclick = () => sendForm(sessionId, bytes); show($('retry-btn')); }
  else show($('restart-btn'));
}

async function restoreReview(rec, message) {
  // Bring back a form that was already built, for example after backing out of the payment page.
  state.formText = rec.addressSeen ? '530200' : '';
  const f = rec.from || {};
  $('from-name').value = f.name || ''; $('from-line1').value = f.line1 || ''; $('from-line2').value = f.line2 || '';
  $('from-city').value = f.city || ''; $('from-state').value = f.state || ''; $('from-zip').value = f.zip || '';
  const note = $('resume-note');
  note.innerHTML = message; show(note);
  for (const id of ['step-get', 'step-upload', 'step-sign', 'step-place', 'step-from']) show($(id), false);
  restored = true;
  await showReview(rec.bytes);
}
let restored = false;

// ───────────────────────── wiring ─────────────────────────
function wire() {
  const st = $('from-state');
  for (const s of STATES) { const o = document.createElement('option'); o.value = s; o.textContent = s; st.appendChild(o); }
  $('date').value = todayText();

  const drop = $('drop'), file = $('file');
  file.addEventListener('change', () => handleFile(file.files[0]));
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) handleFile(f); });

  $('pad-clear').addEventListener('click', clearPad);
  $('date').addEventListener('input', () => { invalidate(); layoutMarks(); });
  $('sig-size').addEventListener('input', () => { sizeSignature(); layoutMarks(); invalidate(); });
  $('page-select').addEventListener('change', (e) => { state.pageIndex = Number(e.target.value); invalidate(); drawStage(); });
  makeDraggable($('mark-sig'), () => state.sigBox);
  makeDraggable($('mark-date'), () => state.dateBox);
  window.addEventListener('resize', () => { if (state.pages.length) layoutMarks(); });
  for (const id of ['from-name', 'from-line1', 'from-line2', 'from-city', 'from-state', 'from-zip']) $(id).addEventListener('input', () => { if (!restored) invalidate(); });
  $('review-btn').addEventListener('click', review);
  $('auth-check').addEventListener('change', updatePayButton);
  $('addr-check').addEventListener('change', updatePayButton);
  $('pay-btn').addEventListener('click', pay);
}

async function start() {
  wire();
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get('session_id');
  await loadStatus();
  if (sessionId) {
    const rec = await loadPending();
    return sendForm(sessionId, rec ? rec.bytes : null);
  }
  const rec = await loadPending();
  if (rec && params.get('canceled')) {
    return restoreReview(rec, '<strong>Payment canceled.</strong> Nothing was charged. Your signed form is still here if you want to try again, or <a href="/tools/permanent-opt-out/?fresh=1">start over</a>.');
  }
  if (params.get('fresh')) { await clearPending(); return; }
  if (rec) {
    return restoreReview(rec, '<strong>Your signed form from earlier is still here.</strong> Check it below and pay to mail it, or <a href="/tools/permanent-opt-out/?fresh=1">start over</a>.');
  }
  if (params.get('canceled')) {
    const note = $('resume-note'); note.innerHTML = '<strong>Payment canceled.</strong> Nothing was charged.'; show(note);
  }
}

start();
