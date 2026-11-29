import {
  CHARSET,
  LAYOUT,
  cellBox,
  toGray,
  fontFromSheet
} from './handwriting-font.mjs';

/**
 * Browser side of "upload your handwriting":
 *   - draws/downloads the printable template
 *   - reads the photo of the filled template
 *   - builds a .ttf (see handwriting-font.mjs) and switches the page to it
 */

const FAMILY = 'My_Uploaded_Handwriting';
const STORAGE_KEY = 'text-to-handwriting:uploaded-font';
const MAX_SIDE = 2600;

const $ = (sel) => document.querySelector(sel);
let currentTtf = null;

/* ------------------------------ template ------------------------------ */

function drawTemplate() {
  const canvas = document.createElement('canvas');
  canvas.width = LAYOUT.pageW;
  canvas.height = LAYOUT.pageH;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // corner squares used to straighten the photo
  ctx.fillStyle = '#000';
  const s = LAYOUT.markerSize;
  LAYOUT.markers.forEach(([x, y]) => ctx.fillRect(x - s / 2, y - s / 2, s, s));

  ctx.fillStyle = '#444';
  ctx.font = 'bold 26px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Handwriting template', LAYOUT.pageW / 2, 52);
  ctx.font = '17px Arial, sans-serif';
  ctx.fillText(
    'Write each character inside its box, sitting on the dashed line. Use a dark pen. Keep the 4 black squares visible.',
    LAYOUT.pageW / 2,
    84
  );

  CHARSET.forEach((ch, i) => {
    const col = i % LAYOUT.cols;
    const row = Math.floor(i / LAYOUT.cols);
    const cx = LAYOUT.gridX + col * LAYOUT.cellW;
    const cy = LAYOUT.gridY + row * LAYOUT.cellH;

    ctx.strokeStyle = '#d0d0d0';
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 0.5, cy + 0.5, LAYOUT.cellW - 1, LAYOUT.cellH - 1);

    // printed label
    ctx.fillStyle = '#888';
    ctx.font = 'bold 20px Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(ch, cx + 8, cy + 22);

    // writing box + baseline guide
    const b = cellBox(i);
    ctx.strokeStyle = '#d8d8d8';
    ctx.strokeRect(b.x + 0.5, b.y + 0.5, b.w, b.h);
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = '#c4c4c4';
    ctx.beginPath();
    ctx.moveTo(b.x, b.y + LAYOUT.baseline);
    ctx.lineTo(b.x + b.w, b.y + LAYOUT.baseline);
    ctx.stroke();
    ctx.setLineDash([]);
  });
  return canvas;
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function downloadTemplate() {
  drawTemplate().toBlob((blob) => download(blob, 'handwriting-template.png'));
}

/* ------------------------------- status ------------------------------- */

function setStatus(msg, kind) {
  const el = $('#hw-status');
  el.textContent = msg;
  el.dataset.kind = kind || '';
}

const ERRORS = {
  MARKERS:
    "Couldn't find the 4 black corner squares. Take the photo from straight above with the whole sheet visible, in good light.",
  NO_GLYPHS:
    "Couldn't find your writing in the boxes. Use a dark pen, write inside the boxes, and make sure the photo is sharp."
};

/* ------------------------------ font loading ------------------------------ */

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromBase64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function applyFont(ttf) {
  const face = new FontFace(FAMILY, ttf.buffer.slice(0));
  await face.load();
  document.fonts.add(face);

  const select = $('#handwriting-font');
  const value = `'${FAMILY}', cursive`;
  let opt = [...select.options].find((o) => o.value === value);
  if (!opt) {
    opt = document.createElement('option');
    opt.value = value;
    opt.textContent = 'My uploaded handwriting';
    opt.style.fontFamily = value;
    opt.style.fontSize = '13pt';
    select.insertBefore(opt, select.firstChild);
  }
  select.value = value;
  // clear anything the older "upload .ttf" box may have set inline
  $('.page-a').style.fontFamily = '';
  document.body.style.setProperty('--handwriting-font', value);

  currentTtf = ttf;
  $('#hw-download-font').disabled = false;
  $('#hw-remove').disabled = false;
}

function showPreview(glyphs) {
  const box = $('#hw-preview');
  box.innerHTML = '';
  const cell = 44;
  const canvas = document.createElement('canvas');
  const cols = 14;
  const rows = Math.ceil(CHARSET.length / cols);
  canvas.width = cols * cell;
  canvas.height = rows * cell;
  canvas.style.width = '100%';
  canvas.style.maxWidth = cols * cell + 'px';
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  CHARSET.forEach((ch, i) => {
    const x0 = (i % cols) * cell;
    const y0 = Math.floor(i / cols) * cell;
    const g = glyphs.get(ch);
    ctx.strokeStyle = '#eee';
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, cell - 1, cell - 1);
    if (!g) {
      ctx.fillStyle = '#e8a0a0';
      ctx.font = '14px Arial';
      ctx.textAlign = 'center';
      ctx.fillText(ch, x0 + cell / 2, y0 + cell / 2 + 5);
      return;
    }
    const gw = g.maxX - g.minX + 1;
    const gh = g.maxY - g.minY + 1;
    const sc = Math.min((cell - 8) / gw, (cell - 8) / gh);
    const off = document.createElement('canvas');
    off.width = gw;
    off.height = gh;
    const octx = off.getContext('2d');
    const id = octx.createImageData(gw, gh);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        if (g.bitmap[(y + g.minY) * g.w + x + g.minX]) {
          const p = (y * gw + x) * 4;
          id.data[p] = 20;
          id.data[p + 1] = 20;
          id.data[p + 2] = 80;
          id.data[p + 3] = 255;
        }
      }
    }
    octx.putImageData(id, 0, 0);
    ctx.drawImage(
      off,
      x0 + (cell - gw * sc) / 2,
      y0 + (cell - gh * sc) / 2,
      gw * sc,
      gh * sc
    );
  });
  box.appendChild(canvas);
  const missing = CHARSET.filter((c) => !glyphs.has(c));
  return missing;
}

/* -------------------------------- upload -------------------------------- */

async function loadImageGray(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * k);
  const h = Math.round(bmp.height * k);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  return toGray(ctx.getImageData(0, 0, w, h).data, w, h);
}

async function handleSheet(file) {
  if (!file) return;
  setStatus('Reading your handwriting…', 'busy');
  await new Promise((r) => setTimeout(r, 30)); // let the message paint
  try {
    const img = await loadImageGray(file);
    const { ttf, glyphs, count, usedMarkers } = fontFromSheet(
      img,
      'My Handwriting'
    );
    const missing = showPreview(glyphs);
    await applyFont(ttf);
    try {
      localStorage.setItem(STORAGE_KEY, toBase64(ttf));
    } catch (e) {
      /* storage full or blocked: font still works for this visit */
    }
    let msg = `Done! ${count} of ${CHARSET.length} characters captured. Type in the box on the left to see your handwriting.`;
    if (!usedMarkers) {
      msg += ' (Corner squares not found, so the photo was used as-is. Results are best with all 4 squares visible.)';
    }
    if (missing.length) {
      msg += ` Missing (shown in red below): ${missing.join(' ')}. These will use a backup font.`;
    }
    setStatus(msg, 'ok');
  } catch (e) {
    console.error(e);
    setStatus(ERRORS[e.message] || 'Something went wrong reading that image.', 'error');
  }
}

function removeFont() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (e) {
    /* ignore */
  }
  const select = $('#handwriting-font');
  const value = `'${FAMILY}', cursive`;
  const opt = [...select.options].find((o) => o.value === value);
  if (opt) opt.remove();
  select.selectedIndex = 0;
  document.body.style.setProperty('--handwriting-font', select.value);
  currentTtf = null;
  $('#hw-preview').innerHTML = '';
  $('#hw-download-font').disabled = true;
  $('#hw-remove').disabled = true;
  $('#hw-sheet').value = '';
  setStatus('Removed. Back to the built-in fonts.', '');
}

export function initHandwritingUpload() {
  $('#hw-download-template').addEventListener('click', downloadTemplate);
  $('#hw-sheet').addEventListener('change', (e) => handleSheet(e.target.files[0]));
  $('#hw-download-font').addEventListener('click', () => {
    if (currentTtf) {
      download(new Blob([currentTtf], { type: 'font/ttf' }), 'MyHandwriting.ttf');
    }
  });
  $('#hw-remove').addEventListener('click', removeFont);

  // restore the font from the last visit
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      applyFont(fromBase64(saved)).then(() =>
        setStatus('Your saved handwriting is loaded.', 'ok')
      );
    }
  } catch (e) {
    /* ignore */
  }
}
