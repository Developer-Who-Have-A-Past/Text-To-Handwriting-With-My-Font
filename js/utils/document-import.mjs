/**
 * Pulls plain text out of .txt / .md / .docx / .doc / .pdf files, fully in the browser.
 *
 *  - txt/md : TextDecoder
 *  - docx   : tiny zip reader + DecompressionStream, then reads word/document.xml
 *  - doc    : reads the old Word binary (OLE container -> WordDocument + piece table)
 *  - pdf    : pdf.js, loaded from a CDN the first time a PDF is imported
 *
 * Everything except the PDF part is dependency-free (and runs in Node for testing).
 */

const PDFJS_VERSION = '4.10.38';
const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/`;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/* ----------------------------- small helpers ----------------------------- */

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

function decodeText(bytes) {
  // UTF-16 with BOM (Notepad "Unicode"), otherwise UTF-8
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (!utf8.includes('�')) return utf8.replace(/^﻿/, '');
  // not valid UTF-8: old Windows text files are usually cp1252
  return new TextDecoder('windows-1252').decode(bytes);
}

function tidy(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* -------------------------------- .docx -------------------------------- */

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function readZipEntry(zip, wanted) {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (u32(zip, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('BAD_DOCX');
  const count = u16(zip, eocd + 10);
  let p = u32(zip, eocd + 16);
  for (let i = 0; i < count; i++) {
    if (u32(zip, p) !== 0x02014b50) break;
    const method = u16(zip, p + 10);
    const csize = u32(zip, p + 20);
    const nameLen = u16(zip, p + 28);
    const extraLen = u16(zip, p + 30);
    const commentLen = u16(zip, p + 32);
    const local = u32(zip, p + 42);
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    if (name === wanted) {
      const dataStart = local + 30 + u16(zip, local + 26) + u16(zip, local + 28);
      const data = zip.subarray(dataStart, dataStart + csize);
      if (method === 0) return data;
      if (method === 8) return inflateRaw(data);
      throw new Error('BAD_DOCX');
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function xmlDecode(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function docxXmlToText(xml) {
  const re = /<w:p[ >/]|<\/w:p>|<w:tab\s*\/>|<w:br[^>]*\/>|<w:cr\s*\/>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
  let out = '';
  let m;
  while ((m = re.exec(xml))) {
    const tok = m[0];
    if (m[1] !== undefined) out += xmlDecode(m[1]);
    else if (tok === '</w:p>') out += '\n';
    else if (tok.startsWith('<w:tab')) out += '    ';
    else if (tok.startsWith('<w:br') || tok.startsWith('<w:cr')) out += '\n';
  }
  return out;
}

export async function docxToText(bytes) {
  const xml = await readZipEntry(bytes, 'word/document.xml');
  if (!xml) throw new Error('BAD_DOCX');
  return docxXmlToText(new TextDecoder('utf-8').decode(xml));
}

/* --------------------------------- .doc --------------------------------- */

const ENDOFCHAIN = 0xfffffffe;

function readCFB(b) {
  const sig = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  if (!sig.every((v, i) => b[i] === v)) throw new Error('BAD_DOC');
  const secSize = 1 << u16(b, 30);
  const miniSize = 1 << u16(b, 32);
  const dirStart = u32(b, 48);
  const miniCutoff = u32(b, 56);
  const miniFatStart = u32(b, 60);
  const difatStart = u32(b, 68);
  const secOff = (id) => (id + 1) * secSize;

  // FAT sector list: 109 entries in the header, then DIFAT chain
  const fatSecs = [];
  for (let i = 0; i < 109; i++) {
    const id = u32(b, 76 + i * 4);
    if (id < 0xfffffffa) fatSecs.push(id);
  }
  let d = difatStart;
  while (d < 0xfffffffa) {
    const o = secOff(d);
    const per = secSize / 4 - 1;
    for (let i = 0; i < per; i++) {
      const id = u32(b, o + i * 4);
      if (id < 0xfffffffa) fatSecs.push(id);
    }
    d = u32(b, o + per * 4);
  }
  const fat = [];
  for (const s of fatSecs) {
    const o = secOff(s);
    for (let i = 0; i < secSize / 4; i++) fat.push(u32(b, o + i * 4));
  }

  const chain = (start) => {
    const parts = [];
    let s = start;
    let guard = 0;
    while (s < 0xfffffffa && guard++ < 1e6) {
      parts.push(b.subarray(secOff(s), secOff(s) + secSize));
      s = fat[s];
    }
    const out = new Uint8Array(parts.length * secSize);
    parts.forEach((p, i) => out.set(p, i * secSize));
    return out;
  };

  const dir = chain(dirStart);
  const entries = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nameLen = u16(dir, o + 64);
    if (!nameLen) continue;
    const name = new TextDecoder('utf-16le').decode(dir.subarray(o, o + nameLen - 2));
    entries.push({
      name,
      type: dir[o + 66],
      start: u32(dir, o + 116),
      size: u32(dir, o + 120)
    });
  }
  const root = entries.find((e) => e.type === 5);
  const miniStream = root ? chain(root.start) : new Uint8Array(0);
  const miniFatBytes = miniFatStart < 0xfffffffa ? chain(miniFatStart) : new Uint8Array(0);
  const miniFat = [];
  for (let i = 0; i + 4 <= miniFatBytes.length; i += 4) miniFat.push(u32(miniFatBytes, i));

  return {
    stream(name) {
      const e = entries.find((x) => x.name === name && x.type === 2);
      if (!e) return null;
      if (e.size >= miniCutoff) return chain(e.start).subarray(0, e.size);
      const out = new Uint8Array(e.size);
      let s = e.start;
      let n = 0;
      while (s < 0xfffffffa && n < e.size) {
        const chunk = miniStream.subarray(s * miniSize, (s + 1) * miniSize);
        out.set(chunk.subarray(0, Math.min(miniSize, e.size - n)), n);
        n += miniSize;
        s = miniFat[s];
      }
      return out;
    }
  };
}

/** Word fields look like  \x13 instructions \x14 shown-text \x15  - keep only the shown text */
function cleanWordText(raw) {
  let out = '';
  const stack = []; // true while inside the "instructions" half of a field
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 0x13) {
      stack.push(true);
      continue;
    }
    if (c === 0x14) {
      if (stack.length) stack[stack.length - 1] = false;
      continue;
    }
    if (c === 0x15) {
      stack.pop();
      continue;
    }
    if (stack.length && stack[stack.length - 1]) continue;
    if (c === 0x0d || c === 0x0b || c === 0x0c) out += '\n';
    else if (c === 0x07) out += '\t';
    else if (c === 0x09 || c === 0x0a) out += raw[i];
    else if (c >= 0x20) out += raw[i];
  }
  return out.replace(/\t\n/g, '\n');
}

export function docToText(bytes) {
  const cfb = readCFB(bytes);
  const wd = cfb.stream('WordDocument');
  if (!wd || u16(wd, 0) !== 0xa5ec) throw new Error('BAD_DOC');
  const flags = u16(wd, 0x0a);
  if (flags & 0x0100) throw new Error('ENCRYPTED');
  const table = cfb.stream(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) throw new Error('BAD_DOC');
  if (u16(wd, 2) < 0xc1) throw new Error('OLD_DOC'); // Word 6/95

  const ccpText = u32(wd, 0x4c);
  const fcClx = u32(wd, 0x1a2);
  const lcbClx = u32(wd, 0x1a6);
  let pos = fcClx;
  const end = fcClx + lcbClx;
  while (pos < end && table[pos] === 1) pos += 3 + u16(table, pos + 1);
  if (table[pos] !== 2) throw new Error('BAD_DOC');
  const lcb = u32(table, pos + 1);
  const plc = pos + 5;
  const n = (lcb - 4) / 12;

  let raw = '';
  let total = 0;
  for (let i = 0; i < n && total < ccpText; i++) {
    const cpStart = u32(table, plc + i * 4);
    const cpEnd = u32(table, plc + (i + 1) * 4);
    const pcd = plc + (n + 1) * 4 + i * 8;
    let fc = u32(table, pcd + 2);
    const compressed = (fc & 0x40000000) !== 0;
    fc &= 0x3fffffff;
    const len = Math.min(cpEnd - cpStart, ccpText - total);
    if (compressed) {
      const off = fc / 2;
      raw += new TextDecoder('windows-1252').decode(wd.subarray(off, off + len));
    } else {
      raw += new TextDecoder('utf-16le').decode(wd.subarray(fc, fc + len * 2));
    }
    total += len;
  }
  return cleanWordText(raw);
}

/* ---------------------------------- rtf ---------------------------------- */

function rtfToText(s) {
  // good enough for simple files saved as .doc but actually RTF
  return s
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\tab/g, '    ')
    .replace(/\\'([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\{\\\*[^{}]*\}/g, '')
    .replace(/\\[a-z]+-?\d* ?/gi, '')
    .replace(/[{}]/g, '');
}

/* ---------------------------------- pdf ---------------------------------- */

let pdfjsPromise = null;

function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const lib = await import(/* @vite-ignore */ PDFJS_BASE + 'pdf.min.mjs');
      let workerSrc = PDFJS_BASE + 'pdf.worker.min.mjs';
      try {
        // browsers refuse cross-origin workers, so hand it over as a local blob
        const code = await (await fetch(workerSrc)).text();
        workerSrc = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      } catch (e) {
        /* fall back to the plain URL */
      }
      lib.GlobalWorkerOptions.workerSrc = workerSrc;
      return lib;
    })().catch((e) => {
      pdfjsPromise = null;
      throw new Error('PDF_LIB');
    });
  }
  return pdfjsPromise;
}

async function pdfToText(bytes, onProgress) {
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    let text = '';
    let lastY = null;
    for (const it of content.items) {
      if (typeof it.str !== 'string') continue;
      const y = it.transform ? it.transform[5] : null;
      if (
        lastY !== null &&
        y !== null &&
        Math.abs(y - lastY) > (it.height || 10) * 0.6 &&
        !text.endsWith('\n')
      ) {
        text += '\n';
      }
      text += it.str;
      if (it.hasEOL) text += '\n';
      if (y !== null) lastY = y;
    }
    pages.push(text);
    if (onProgress) onProgress(p, doc.numPages);
  }
  return pages.join('\n\n');
}

/* ------------------------------- entry point ------------------------------- */

/**
 * file: a File (browser). Returns plain text.
 * Errors have .message in: UNSUPPORTED, TOO_BIG, EMPTY, BAD_DOCX, BAD_DOC, OLD_DOC,
 * ENCRYPTED, PDF_LIB, NO_TEXT
 */
export async function extractText(file, onProgress) {
  if (file.size > MAX_FILE_BYTES) throw new Error('TOO_BIG');
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text;

  if (ext === 'txt' || ext === 'md' || ext === 'text') {
    text = decodeText(bytes);
  } else if (ext === 'docx') {
    text = await docxToText(bytes);
  } else if (ext === 'doc') {
    // some ".doc" files are really docx / rtf / plain text
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) text = await docxToText(bytes);
    else if (bytes[0] === 0x7b && bytes[1] === 0x5c) text = rtfToText(decodeText(bytes));
    else if (bytes[0] === 0xd0 && bytes[1] === 0xcf) text = docToText(bytes);
    else text = decodeText(bytes);
  } else if (ext === 'pdf') {
    text = await pdfToText(bytes, onProgress);
  } else {
    throw new Error('UNSUPPORTED');
  }

  text = tidy(text);
  if (!text) throw new Error(ext === 'pdf' ? 'NO_TEXT' : 'EMPTY');
  return text;
}
