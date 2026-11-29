/**
 * Turns a photo/scan of a filled-in handwriting template into a real TrueType font.
 * No DOM and no dependencies in this file, so it can be tested in Node.
 *
 * Pipeline:
 *   1. findMarkers()   - locate the 4 black corner squares printed on the template
 *   2. homography()    - map template coordinates -> photo coordinates (fixes tilt/perspective)
 *   3. extractGlyphs() - cut every character box out of the photo and threshold it to ink
 *   4. buildFont()     - trace the ink outlines and write a .ttf file
 */

/* ------------------------------------------------------------------ */
/* Template layout (all numbers are template pixels on a 1240x1754 A4) */
/* ------------------------------------------------------------------ */

export const CHARSET = (
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ' +
  'abcdefghijklmnopqrstuvwxyz' +
  '0123456789' +
  ".,;:!?'\"-()/&@+=%*#"
).split('');

export const LAYOUT = {
  pageW: 1240,
  pageH: 1754,
  markerSize: 50,
  // centres of the corner squares: TL, TR, BR, BL
  markers: [
    [60, 60],
    [1180, 60],
    [1180, 1694],
    [60, 1694]
  ],
  cols: 9,
  rows: 9,
  gridX: 98,
  gridY: 110,
  cellW: 124,
  cellH: 176,
  labelH: 30, // strip at the top of each cell with the printed character
  boxPad: 6, // padding between the cell edge and the writing box
  baseline: 96 // baseline position, measured from the top of the writing box
};

/** Writing box (where the user writes) of cell number i, in template pixels */
export function cellBox(i) {
  const L = LAYOUT;
  const col = i % L.cols;
  const row = Math.floor(i / L.cols);
  const x = L.gridX + col * L.cellW + L.boxPad;
  const y = L.gridY + row * L.cellH + L.labelH + 4;
  return {
    x,
    y,
    w: L.cellW - 2 * L.boxPad,
    h: L.cellH - L.labelH - 4 - L.boxPad
  };
}

/* ----------------------------- helpers ----------------------------- */

const SAMPLE_SCALE = 2; // glyph bitmap pixels per template pixel
const INSET = 4; // ignore this many template px next to the box border

export function toGray(rgba, width, height) {
  const g = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) {
    g[i] = (rgba[j] * 299 + rgba[j + 1] * 587 + rgba[j + 2] * 114) / 1000;
  }
  return { data: g, width, height };
}

function otsu(data) {
  const hist = new Float64Array(256);
  for (let i = 0; i < data.length; i++) hist[data[i]]++;
  const total = data.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      thr = t;
    }
  }
  return thr;
}

function downscale(img, f) {
  if (f <= 1) return img;
  const w = Math.floor(img.width / f);
  const h = Math.floor(img.height / f);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let dy = 0; dy < f; dy++) {
        const row = (y * f + dy) * img.width + x * f;
        for (let dx = 0; dx < f; dx++) s += img.data[row + dx];
      }
      out[y * w + x] = s / (f * f);
    }
  }
  return { data: out, width: w, height: h };
}

/** Connected components of a boolean mask. Returns [{area,minX,maxX,minY,maxY,cx,cy,id}] and label map */
function components(mask, w, h) {
  const labels = new Int32Array(w * h);
  const comps = [];
  const stack = new Int32Array(w * h);
  let id = 0;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    id++;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = id;
    const c = {
      id,
      area: 0,
      minX: w,
      maxX: 0,
      minY: h,
      maxY: 0,
      sx: 0,
      sy: 0
    };
    while (sp) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p - x) / w;
      c.area++;
      c.sx += x;
      c.sy += y;
      if (x < c.minX) c.minX = x;
      if (x > c.maxX) c.maxX = x;
      if (y < c.minY) c.minY = y;
      if (y > c.maxY) c.maxY = y;
      if (x > 0 && mask[p - 1] && !labels[p - 1]) {
        labels[p - 1] = id;
        stack[sp++] = p - 1;
      }
      if (x < w - 1 && mask[p + 1] && !labels[p + 1]) {
        labels[p + 1] = id;
        stack[sp++] = p + 1;
      }
      if (y > 0 && mask[p - w] && !labels[p - w]) {
        labels[p - w] = id;
        stack[sp++] = p - w;
      }
      if (y < h - 1 && mask[p + w] && !labels[p + w]) {
        labels[p + w] = id;
        stack[sp++] = p + w;
      }
    }
    c.cx = c.sx / c.area;
    c.cy = c.sy / c.area;
    comps.push(c);
  }
  return { comps, labels };
}

/* --------------------------- marker finding --------------------------- */

/**
 * Finds the 4 black corner squares. Returns [TL, TR, BR, BL] as [x,y] in photo pixels.
 * Throws Error('MARKERS') if they can't be found.
 */
export function findMarkers(img) {
  const f = Math.max(1, Math.round(Math.max(img.width, img.height) / 800));
  const small = downscale(img, f);
  const thr = otsu(small.data) * 0.85;
  const mask = new Uint8Array(small.data.length);
  for (let i = 0; i < mask.length; i++) mask[i] = small.data[i] < thr ? 1 : 0;
  const { comps } = components(mask, small.width, small.height);

  const minSide = small.width * 0.012;
  const maxSide = small.width * 0.12;
  const cands = comps.filter((c) => {
    const bw = c.maxX - c.minX + 1;
    const bh = c.maxY - c.minY + 1;
    if (bw < minSide || bw > maxSide || bh < minSide || bh > maxSide) {
      return false;
    }
    const fill = c.area / (bw * bh);
    const aspect = bw / bh;
    return fill > 0.75 && aspect > 0.6 && aspect < 1.6;
  });
  if (cands.length < 4) throw new Error('MARKERS');

  const corners = [
    [0, 0],
    [small.width, 0],
    [small.width, small.height],
    [0, small.height]
  ];
  const picked = corners.map(([cx, cy]) => {
    let best = null;
    let bd = Infinity;
    for (const c of cands) {
      const d = (c.cx - cx) ** 2 + (c.cy - cy) ** 2;
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  });
  if (new Set(picked.map((c) => c.id)).size !== 4) throw new Error('MARKERS');

  // The 4 points must form a big quadrilateral, otherwise it's probably noise
  const pts = picked.map((c) => [c.cx * f + f / 2, c.cy * f + f / 2]);
  const w1 = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
  const h1 = Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]);
  if (w1 < img.width * 0.3 || h1 < img.height * 0.3) throw new Error('MARKERS');
  return pts;
}

/* ----------------------------- homography ----------------------------- */

function solveLinear(A, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    }
    [A[i], A[p]] = [A[p], A[i]];
    [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r++) {
      const k = A[r][i] / A[i][i];
      for (let c = i; c < n; c++) A[r][c] -= k * A[i][c];
      b[r] -= k * b[i];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c];
    x[i] = s / A[i][i];
  }
  return x;
}

/** Homography mapping the template marker centres onto the detected photo points. */
export function homography(photoPts) {
  const A = [];
  const b = [];
  LAYOUT.markers.forEach(([x, y], i) => {
    const [u, v] = photoPts[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  });
  const h = solveLinear(A, b);
  return (x, y) => {
    const d = h[6] * x + h[7] * y + 1;
    return [
      (h[0] * x + h[1] * y + h[2]) / d,
      (h[3] * x + h[4] * y + h[5]) / d
    ];
  };
}

/** If the markers are missing we assume the image *is* the template (flat scan). */
export function identityMap(img) {
  const sx = img.width / LAYOUT.pageW;
  const sy = img.height / LAYOUT.pageH;
  return (x, y) => [x * sx, y * sy];
}

/* --------------------------- glyph extraction --------------------------- */

function sampleGray(img, u, v) {
  if (u < 0 || v < 0 || u >= img.width - 1 || v >= img.height - 1) return 255;
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const fx = u - x0;
  const fy = v - y0;
  const i = y0 * img.width + x0;
  const d = img.data;
  return (
    d[i] * (1 - fx) * (1 - fy) +
    d[i + 1] * fx * (1 - fy) +
    d[i + img.width] * (1 - fx) * fy +
    d[i + img.width + 1] * fx * fy
  );
}

export const GLYPH_BASELINE = (LAYOUT.baseline - INSET) * SAMPLE_SCALE;

/**
 * Returns Map(char -> {bitmap, w, h, minX, maxX, minY, maxY}) for every cell that has ink.
 * bitmap is a Uint8Array of 0/1, w*h, with the baseline at y = GLYPH_BASELINE.
 */
export function extractGlyphs(img, map) {
  const out = new Map();
  CHARSET.forEach((ch, i) => {
    const box = cellBox(i);
    const rx = box.x + INSET;
    const ry = box.y + INSET;
    const w = (box.w - 2 * INSET) * SAMPLE_SCALE;
    const h = (box.h - 2 * INSET) * SAMPLE_SCALE;
    const gray = new Float32Array(w * h);
    const hist = new Uint32Array(256);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const [u, v] = map(
          rx + (x + 0.5) / SAMPLE_SCALE,
          ry + (y + 0.5) / SAMPLE_SCALE
        );
        const g = sampleGray(img, u, v);
        gray[y * w + x] = g;
        hist[g | 0]++;
      }
    }
    // paper brightness of this cell = 90th percentile (copes with shadows)
    let acc = 0;
    let bg = 255;
    for (let t = 0; t < 256; t++) {
      acc += hist[t];
      if (acc >= w * h * 0.9) {
        bg = t;
        break;
      }
    }
    if (bg < 60) return; // cell is basically black: bad photo
    const cut = bg * 0.66;
    const mask = new Uint8Array(w * h);
    for (let p = 0; p < mask.length; p++) mask[p] = gray[p] < cut ? 1 : 0;

    // drop specks of noise but keep real dots (i, j, ., :)
    const { comps, labels } = components(mask, w, h);
    const keep = new Set(comps.filter((c) => c.area >= 30).map((c) => c.id));
    let minX = w;
    let maxX = -1;
    let minY = h;
    let maxY = -1;
    for (let p = 0; p < mask.length; p++) {
      if (mask[p] && !keep.has(labels[p])) mask[p] = 0;
      if (mask[p]) {
        const x = p % w;
        const y = (p - x) / w;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < 0) return; // empty cell
    out.set(ch, { bitmap: mask, w, h, minX, maxX, minY, maxY });
  });
  return out;
}

/* ------------------------------ tracing ------------------------------ */

/** Outline of a 0/1 bitmap as closed polygons made of integer vertices. */
export function traceContours(bm, w, h) {
  const W1 = w + 1;
  const sv = [];
  const ev = [];
  const px = (x, y) => (x >= 0 && y >= 0 && x < w && y < h ? bm[y * w + x] : 0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!bm[y * w + x]) continue;
      if (!px(x, y - 1)) {
        sv.push(y * W1 + x);
        ev.push(y * W1 + x + 1);
      }
      if (!px(x + 1, y)) {
        sv.push(y * W1 + x + 1);
        ev.push((y + 1) * W1 + x + 1);
      }
      if (!px(x, y + 1)) {
        sv.push((y + 1) * W1 + x + 1);
        ev.push((y + 1) * W1 + x);
      }
      if (!px(x - 1, y)) {
        sv.push((y + 1) * W1 + x);
        ev.push(y * W1 + x);
      }
    }
  }
  const head = new Map(); // vertex -> list of edge ids starting there
  sv.forEach((v, e) => {
    if (!head.has(v)) head.set(v, []);
    head.get(v).push(e);
  });
  const used = new Uint8Array(sv.length);
  const polys = [];
  for (let e0 = 0; e0 < sv.length; e0++) {
    if (used[e0]) continue;
    const verts = [];
    let e = e0;
    while (e !== -1) {
      used[e] = 1;
      verts.push(sv[e]);
      const list = head.get(ev[e]);
      e = -1;
      if (list) {
        for (const cand of list) {
          if (!used[cand]) {
            e = cand;
            break;
          }
        }
      }
    }
    let pts = verts.map((v) => [v % W1, Math.floor(v / W1)]);
    // keep only the corners
    const n = pts.length;
    pts = pts.filter((p, i) => {
      const a = pts[(i + n - 1) % n];
      const b = pts[(i + 1) % n];
      return (p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0]) !== 0;
    });
    if (pts.length >= 3) polys.push(pts);
  }
  return polys;
}

function distToSeg(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  if (!l2) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function dpOpen(pts, eps) {
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [i, j] = st.pop();
    let md = 0;
    let mi = -1;
    for (let k = i + 1; k < j; k++) {
      const d = distToSeg(pts[k], pts[i], pts[j]);
      if (d > md) {
        md = d;
        mi = k;
      }
    }
    if (md > eps && mi > 0) {
      keep[mi] = 1;
      st.push([i, mi], [mi, j]);
    }
  }
  return pts.filter((_, k) => keep[k]);
}

export function simplifyClosed(pts, eps) {
  if (pts.length < 6) return pts;
  let far = 0;
  let fd = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]);
    if (d > fd) {
      fd = d;
      far = i;
    }
  }
  const a = dpOpen(pts.slice(0, far + 1), eps);
  const b = dpOpen(pts.slice(far).concat([pts[0]]), eps);
  return a.slice(0, -1).concat(b.slice(0, -1));
}

function area2(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    s += p[0] * q[1] - q[0] * p[1];
  }
  return s;
}

/* ------------------------------ TTF writer ------------------------------ */

class Bytes {
  constructor() {
    this.a = [];
  }
  u8(v) {
    this.a.push(v & 255);
    return this;
  }
  u16(v) {
    return this.u8(v >> 8).u8(v);
  }
  i16(v) {
    return this.u16(v < 0 ? v + 65536 : v);
  }
  u32(v) {
    return this.u16(Math.floor(v / 65536) & 0xffff).u16(v & 0xffff);
  }
  tag(s) {
    for (let i = 0; i < 4; i++) this.u8(s.charCodeAt(i));
    return this;
  }
  bytes(arr) {
    for (const b of arr) this.a.push(b);
    return this;
  }
  get length() {
    return this.a.length;
  }
  pad4() {
    while (this.a.length % 4) this.a.push(0);
    return this;
  }
}

function checksum(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i += 4) {
    sum +=
      ((arr[i] << 24) |
        ((arr[i + 1] || 0) << 16) |
        ((arr[i + 2] || 0) << 8) |
        (arr[i + 3] || 0)) >>>
      0;
  }
  return sum % 4294967296;
}

const ALIASES = {
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '–': '-',
  '—': '-',
  '‐': '-',
  '−': '-'
};

const UPM = 1000;
const X_HEIGHT_TARGET = 480; // font units; keeps handwriting a "normal" size
const SIDE_BEARING = 35;
const SPACE_ADVANCE = 300;
const X_HEIGHT_CHARS = 'acemnorsuvwxz'.split('');

function median(a) {
  const s = a.slice().sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

/**
 * glyphs: Map from extractGlyphs(). Returns {ttf: Uint8Array, count, scale}
 */
export function buildFont(glyphs, familyName = 'MyHandwriting') {
  if (!glyphs.size) throw new Error('NO_GLYPHS');

  // scale so that the typical x-height of the writer becomes ~0.48em
  const xh = [];
  for (const ch of X_HEIGHT_CHARS) {
    const g = glyphs.get(ch);
    if (g) xh.push(g.maxY - g.minY + 1);
  }
  let k = 6; // font units per bitmap pixel
  if (xh.length >= 3) {
    k = Math.max(2, Math.min(14, X_HEIGHT_TARGET / median(xh)));
  } else {
    const all = [...glyphs.values()].map((g) => g.maxY - g.minY + 1);
    k = Math.max(2, Math.min(14, 650 / median(all)));
  }

  const chars = [...glyphs.keys()];
  const glyphData = []; // gid >= 2
  const cmapPairs = [
    [0x20, 1],
    [0xa0, 1]
  ];

  chars.forEach((ch, idx) => {
    const g = glyphs.get(ch);
    let polys = traceContours(g.bitmap, g.w, g.h)
      .map((p) => simplifyClosed(p, 1.0))
      .filter((p) => p.length >= 3 && Math.abs(area2(p)) > 12);
    const contours = polys.map((p) =>
      p.map(([x, y]) => [
        Math.round((x - g.minX) * k + SIDE_BEARING),
        Math.round((GLYPH_BASELINE - y) * k)
      ])
    );
    const width = Math.round((g.maxX - g.minX + 1) * k);
    glyphData.push({
      contours,
      advance: width + 2 * SIDE_BEARING
    });
    const gid = idx + 2;
    cmapPairs.push([ch.codePointAt(0), gid]);
    for (const [alias, target] of Object.entries(ALIASES)) {
      if (target === ch) cmapPairs.push([alias.codePointAt(0), gid]);
    }
  });
  cmapPairs.sort((a, b) => a[0] - b[0]);

  // glyf + loca + hmtx
  const glyf = new Bytes();
  const loca = [0];
  const hmtx = new Bytes();
  let gXMin = 0;
  let gYMin = 0;
  let gXMax = 0;
  let gYMax = 0;
  let maxPts = 0;
  let maxCont = 0;
  let maxAdv = SPACE_ADVANCE;
  let minLsb = 0;
  let sumAdv = 0;

  const allGlyphs = [
    { contours: [], advance: 500 }, // .notdef
    { contours: [], advance: SPACE_ADVANCE }, // space
    ...glyphData
  ];

  allGlyphs.forEach((g) => {
    let xMin = 0;
    if (g.contours.length) {
      const pts = g.contours.flat();
      xMin = Math.min(...pts.map((p) => p[0]));
      const xMax = Math.max(...pts.map((p) => p[0]));
      const yMin = Math.min(...pts.map((p) => p[1]));
      const yMax = Math.max(...pts.map((p) => p[1]));
      gXMin = Math.min(gXMin, xMin);
      gYMin = Math.min(gYMin, yMin);
      gXMax = Math.max(gXMax, xMax);
      gYMax = Math.max(gYMax, yMax);
      maxPts = Math.max(maxPts, pts.length);
      maxCont = Math.max(maxCont, g.contours.length);

      glyf.i16(g.contours.length).i16(xMin).i16(yMin).i16(xMax).i16(yMax);
      let end = -1;
      for (const c of g.contours) {
        end += c.length;
        glyf.u16(end);
      }
      glyf.u16(0); // no instructions
      for (let i = 0; i < pts.length; i++) glyf.u8(1); // all on-curve, 16-bit deltas
      let px = 0;
      for (const p of pts) {
        glyf.i16(p[0] - px);
        px = p[0];
      }
      let py = 0;
      for (const p of pts) {
        glyf.i16(p[1] - py);
        py = p[1];
      }
      glyf.pad4();
    }
    loca.push(glyf.length);
    hmtx.u16(g.advance).i16(xMin);
    maxAdv = Math.max(maxAdv, g.advance);
    minLsb = Math.min(minLsb, xMin);
    sumAdv += g.advance;
  });
  const numGlyphs = allGlyphs.length;

  const locaB = new Bytes();
  loca.forEach((o) => locaB.u32(o));

  // head
  const head = new Bytes();
  head
    .u32(0x00010000)
    .u32(0x00010000)
    .u32(0) // checkSumAdjustment, patched later
    .u32(0x5f0f3cf5)
    .u16(0x000b)
    .u16(UPM)
    .u32(0)
    .u32(3800000000) // created (seconds since 1904)
    .u32(0)
    .u32(3800000000)
    .i16(gXMin)
    .i16(gYMin)
    .i16(gXMax)
    .i16(gYMax)
    .u16(0)
    .u16(8)
    .i16(2)
    .i16(1) // long loca
    .i16(0);

  const ASC = 950;
  const DESC = -400;
  const hhea = new Bytes();
  hhea
    .u32(0x00010000)
    .i16(ASC)
    .i16(DESC)
    .i16(0)
    .u16(maxAdv)
    .i16(minLsb)
    .i16(0)
    .i16(gXMax)
    .i16(1)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .u16(numGlyphs);

  const maxp = new Bytes();
  maxp
    .u32(0x00010000)
    .u16(numGlyphs)
    .u16(maxPts)
    .u16(maxCont)
    .u16(0)
    .u16(0)
    .u16(2)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0)
    .u16(0);

  const os2 = new Bytes();
  os2
    .u16(4)
    .i16(Math.round(sumAdv / numGlyphs))
    .u16(400)
    .u16(5)
    .u16(0)
    .i16(650)
    .i16(600)
    .i16(0)
    .i16(75)
    .i16(650)
    .i16(600)
    .i16(0)
    .i16(350)
    .i16(50)
    .i16(250)
    .i16(0);
  for (let i = 0; i < 10; i++) os2.u8(0); // panose
  os2
    .u32(1)
    .u32(0)
    .u32(0)
    .u32(0)
    .tag('MYHW')
    .u16(0x00c0) // regular + use typo metrics
    .u16(0x20)
    .u16(0x2014)
    .i16(ASC)
    .i16(DESC)
    .i16(0)
    .u16(ASC + 150)
    .u16(-DESC + 150)
    .u32(1)
    .u32(0)
    .i16(X_HEIGHT_TARGET)
    .i16(700)
    .u16(0)
    .u16(0x20)
    .u16(1);

  // cmap format 4
  const segs = cmapPairs.map(([c, gid]) => ({ c, delta: (gid - c) & 0xffff }));
  const segCount = segs.length + 1;
  let pow = 1;
  let ent = 0;
  while (pow * 2 <= segCount) {
    pow *= 2;
    ent++;
  }
  const sub = new Bytes();
  const subLen = 16 + segCount * 8;
  sub
    .u16(4)
    .u16(subLen)
    .u16(0)
    .u16(segCount * 2)
    .u16(pow * 2)
    .u16(ent)
    .u16(segCount * 2 - pow * 2);
  segs.forEach((s) => sub.u16(s.c));
  sub.u16(0xffff);
  sub.u16(0);
  segs.forEach((s) => sub.u16(s.c));
  sub.u16(0xffff);
  segs.forEach((s) => sub.u16(s.delta));
  sub.u16(1);
  for (let i = 0; i < segCount; i++) sub.u16(0);
  const cmap = new Bytes();
  cmap.u16(0).u16(1).u16(3).u16(1).u32(12).bytes(sub.a);

  // post 3.0
  const post = new Bytes();
  post
    .u32(0x00030000)
    .u32(0)
    .i16(-100)
    .i16(50)
    .u32(0)
    .u32(0)
    .u32(0)
    .u32(0)
    .u32(0);

  // name
  const psName = familyName.replace(/[^A-Za-z0-9]/g, '') || 'MyHandwriting';
  const names = [
    [1, familyName],
    [2, 'Regular'],
    [3, psName + '-Regular-1.0'],
    [4, familyName],
    [5, 'Version 1.0'],
    [6, psName + '-Regular']
  ];
  const strBytes = new Bytes();
  const recs = new Bytes();
  names.forEach(([id, s]) => {
    const off = strBytes.length;
    for (const ch of s) strBytes.u16(ch.charCodeAt(0));
    recs.u16(3).u16(1).u16(0x409).u16(id).u16(s.length * 2).u16(off);
  });
  const nameT = new Bytes();
  nameT.u16(0).u16(names.length).u16(6 + names.length * 12);
  nameT.bytes(recs.a).bytes(strBytes.a);

  const tables = {
    'OS/2': os2.a,
    cmap: cmap.a,
    glyf: glyf.a,
    head: head.a,
    hhea: hhea.a,
    hmtx: hmtx.a,
    loca: locaB.a,
    maxp: maxp.a,
    name: nameT.a,
    post: post.a
  };
  const tags = Object.keys(tables).sort();
  const n = tags.length;
  let p2 = 1;
  let e2 = 0;
  while (p2 * 2 <= n) {
    p2 *= 2;
    e2++;
  }
  const out = new Bytes();
  out.u32(0x00010000).u16(n).u16(p2 * 16).u16(e2).u16(n * 16 - p2 * 16);
  let offset = 12 + n * 16;
  const placed = [];
  tags.forEach((t) => {
    const data = tables[t];
    out
      .tag(t)
      .u32(checksum(data))
      .u32(offset)
      .u32(data.length);
    placed.push(data);
    offset += (data.length + 3) & ~3;
  });
  const headStart = (() => {
    let o = 12 + n * 16;
    for (let i = 0; i < n; i++) {
      if (tags[i] === 'head') return o;
      o += (placed[i].length + 3) & ~3;
    }
    return 0;
  })();
  placed.forEach((d) => {
    out.bytes(d).pad4();
  });
  const file = Uint8Array.from(out.a);
  const adj = (0xb1b0afba - checksum(file)) >>> 0;
  file[headStart + 8] = adj >>> 24;
  file[headStart + 9] = (adj >>> 16) & 255;
  file[headStart + 10] = (adj >>> 8) & 255;
  file[headStart + 11] = adj & 255;
  return { ttf: file, count: chars.length, scale: k };
}

/** Whole pipeline from a gray image. Returns {ttf, glyphs, count, usedMarkers} */
export function fontFromSheet(img, familyName) {
  let map;
  let usedMarkers = true;
  try {
    map = homography(findMarkers(img));
  } catch (e) {
    usedMarkers = false;
    map = identityMap(img);
  }
  const glyphs = extractGlyphs(img, map);
  if (glyphs.size < 5) {
    const err = new Error(usedMarkers ? 'NO_GLYPHS' : 'MARKERS');
    throw err;
  }
  const { ttf, count } = buildFont(glyphs, familyName);
  return { ttf, glyphs, count, usedMarkers };
}
