// png-squeeze-01 — "Squeeze screenshots into the smallest PNG"
// One program, written by the entrant's own agent in-session: lossless PNG
// recompression of 1280x720 RGBA screenshots. Strategy:
//   1. decode the stored PNG, analyse the image (opaque/grey/<=256 colours,
//      single transparent key value);
//   2. screen the lossless forms a screenshot can take (palette by count and
//      by luminance, grey / grey+alpha / RGB / RGBA, tRNS key instead of an
//      alpha channel) and the filter choices (fixed, minimum-sum,
//      fewest-distinct-pairs, brute-force-by-zlib), weighing each with zlib;
//   3. write the winner with our own optimal-parsing DEFLATE (hash-chain LZ77
//      + dynamic-programming parse with iterated Huffman costs + fixed-size
//      block splitting), which beats zlib's greedy parse by several percent;
//   4. emit a strict PNG (IHDR, PLTE, tRNS, IDAT, IEND only; bit depth 8).
// Deterministic by construction: fixed work budgets, no clock, no randomness,
// no environment reads. Runs as `node /bot/main.ts` on Node 22, no deps.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- PNG codec
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Decode a PNG file's bytes to RGBA (colour types 0, 2, 3, 4, 6; bit depth 8).
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR/IDAT');
  const { width, height, colourType } = header;
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- image forms
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// What the image holds: opaque?, grey?, its colours when at most 256.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: transparent ones
// first (by alpha), then by `order` (count or luminance).
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The forms the image can be written in: each {colourType, bpp, samples,
// plte, trns, filters}. A palette holds the image in a third of the bytes of
// RGB or less, so when one exists its RGB/RGBA form is not tried.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for
// every row, or 'minsum', 'pairs' or 'brute' (the header), the lower type on
// a tie; written into `raw` when given.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        const opts = before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before };
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(0, stride), at + 1);
  }
  return raw;
}

// The screen's winner for an image: its form, filter choice and filtered
// data, zlib's stream of it at SCREEN and its weight (that stream's bytes
// plus its form's PLTE and tRNS chunks); the first on a tie.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : undefined);
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE
// Our own optimal-parsing DEFLATE, in the manner of zopfli but sized for a
// 60 s wall over 8 images: hash-chain LZ77, a dynamic-programming parse
// whose literal/length/distance costs come from iterated Huffman tables, and
// fixed-size block splitting so each block gets its own Huffman tables.
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const WINDOW = 32768;
const BLOCK = 262144;
const CHAIN = 512;
const GOOD_LEN = 32;
const CHAIN_AFTER_GOOD = 256;
const LONG_CUT = 64;
const DP_ITERATIONS = 5;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s;
  return 0;
}
function distSymbol(dist) {
  for (let s = 29; s >= 0; s--) if (dist >= DIST_BASE[s]) return s;
  return 0;
}

// Huffman bit lengths for an alphabet of `freq` (Uint32Array), each length
// at most maxBits; the zlib-style overflow fix keeps them legal. Symbols
// with zero frequency get length 0. At least two symbols end up non-zero
// when the caller counts the end-of-block symbol.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Build a Huffman tree by repeatedly joining the two lightest nodes.
  // nodes: [freq, symbol | -1, left, right]; leaves carry their symbol.
  const nodes = used.map((s) => ({ f: freq[s], s, l: -1, r: -1 }));
  const heap = [...nodes.keys()];
  const less = (a, b) => nodes[a].f - nodes[b].f || a - b;
  heap.sort(less);
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let at = 0;
      for (;;) {
        const l = at * 2 + 1;
        const r = l + 1;
        let m = at;
        if (l < heap.length && less(heap[l], heap[m]) < 0) m = l;
        if (r < heap.length && less(heap[r], heap[m]) < 0) m = r;
        if (m === at) break;
        [heap[at], heap[m]] = [heap[m], heap[at]];
        at = m;
      }
    }
    return top;
  };
  const push = (i) => {
    let at = heap.length;
    heap.push(i);
    while (at > 0) {
      const p = (at - 1) >> 1;
      if (less(heap[at], heap[p]) >= 0) break;
      [heap[at], heap[p]] = [heap[p], heap[at]];
      at = p;
    }
  };
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodes.push({ f: nodes[a].f + nodes[b].f, s: -1, l: a, r: b });
    push(nodes.length - 1);
  }
  const root = pop();
  const depth = new Int32Array(2 * used.length + 1);
  const stack = [root];
  depth[root] = 0;
  let maxLen = 0;
  while (stack.length > 0) {
    const i = stack.pop();
    const nd = nodes[i];
    if (nd.s >= 0) {
      lengths[nd.s] = Math.max(1, depth[i]);
      if (depth[i] > maxLen) maxLen = depth[i];
    } else {
      depth[nd.l] = depth[i] + 1;
      depth[nd.r] = depth[i] + 1;
      stack.push(nd.l, nd.r);
    }
  }
  if (maxLen <= maxBits) return lengths;
  // Length-limit, keeping the code complete (Kraft sum exactly 1: the
  // decoder rejects an incomplete code). Each step merges the two deepest
  // codes into their parent (two codes at L become one at L-1) and splits
  // one shallow code into two children (one at m becomes two at m+1):
  // the symbol count and the Kraft sum are both unchanged, and the deepest
  // level drains by two codes a step until it fits the limit.
  const blCount = new Int32Array(maxLen + 1);
  for (const s of used) blCount[lengths[s]]++;
  while (maxLen > maxBits) {
    let L = maxLen;
    while (blCount[L] === 0) L--;
    if (blCount[L] < 2) break; // Kraft = 1 keeps this count even; stay safe
    blCount[L] -= 2;
    blCount[L - 1] += 1;
    let m = Math.min(maxBits - 1, L - 2);
    while (m > 0 && blCount[m] === 0) m--;
    if (m === 0) break;
    blCount[m] -= 1;
    blCount[m + 1] += 2;
    maxLen = L;
    while (maxLen > 0 && blCount[maxLen] === 0) maxLen--;
  }
  // Reassign lengths: the most frequent symbols take the shortest lengths.
  const order = [...used].sort((a, b) => freq[b] - freq[a] || a - b);
  lengths.fill(0);
  let k = 0;
  for (let l = 1; l <= maxBits; l++) {
    for (let j = 0; j < blCount[l]; j++) lengths[order[k++]] = l;
  }
  return lengths;
}

// Canonical Huffman codes from bit lengths: codes[s] is the code value
// (MSB-first), lens[s] its length.
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return { codes, lens: lengths };
}

function reverseBits(code, len) {
  let rev = 0;
  for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
  return rev;
}

// A bit sink that only counts bits: measures a block's encoded size without
// writing it, so the encoder can choose dynamic vs fixed Huffman tables by
// measurement instead of encoding both.
class BitCounter {
  constructor() {
    this.bits = 0;
  }
  writeBits(value, len) {
    this.bits += len;
  }
  writeCode(code, len) {
    this.bits += len;
  }
  align() {}
  bytes() {
    return new Uint8Array(0);
  }
}

// A bit writer: bits go LSB-first into the byte stream; Huffman codes are
// stored MSB-first, so they are reversed before writing.
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  grow() {
    const bigger = new Uint8Array(this.buf.length * 2);
    bigger.set(this.buf);
    this.buf = bigger;
  }
  writeBits(value, len) {
    this.bitbuf |= value << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  align() {
    if (this.bitcnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

// Fixed Huffman lengths (RFC 1951).
const FIXED_LITLEN = (() => {
  const l = new Uint8Array(288);
  for (let s = 0; s < 144; s++) l[s] = 8;
  for (let s = 144; s < 256; s++) l[s] = 9;
  for (let s = 256; s < 280; s++) l[s] = 7;
  for (let s = 280; s < 288; s++) l[s] = 8;
  return l;
})();
const FIXED_DIST = new Uint8Array(30).fill(5);

// Cost tables for one DP iteration, from literal/length and distance bit
// lengths: litCost[byte], lenCost[len], distCost[distance].
function costTables(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let s = 0; s < 256; s++) litCost[s] = litLen[s];
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let len = MIN_MATCH; len <= MAX_MATCH; len++) {
    const s = lenSymbol(len);
    lenCost[len] = litLen[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const s = distSymbol(d);
    distCost[d] = distLen[s] + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost };
}

// Cost tables from token frequencies, by entropy (-log2 of the smoothed
// probability). A symbol the previous parse never used still gets a real
// cost (about log2 of the token count) instead of zero: a zero cost would
// make the DP emit that symbol for free and collapse the parse to literals
// on the next iteration.
function costTablesFromFreq(litFreq, distFreq) {
  let totalLit = 286;
  for (let s = 0; s < 286; s++) totalLit += litFreq[s];
  let totalDist = 30;
  for (let s = 0; s < 30; s++) totalDist += distFreq[s];
  const litCost = new Float64Array(256);
  for (let s = 0; s < 256; s++) litCost[s] = -Math.log2((litFreq[s] + 1) / totalLit);
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let len = MIN_MATCH; len <= MAX_MATCH; len++) {
    const s = lenSymbol(len);
    lenCost[len] = -Math.log2((litFreq[257 + s] + 1) / totalLit) + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const s = distSymbol(d);
    distCost[d] = -Math.log2((distFreq[s] + 1) / totalDist) + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost };
}

function tokenFreqs(tokens) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else {
      litFreq[257 + lenSymbol(t.len)]++;
      distFreq[distSymbol(t.dist)]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// Longest match at every position of `data`, by hash chains. A good match
// (>= GOOD_LEN) does not stop the search outright: it only shortens the
// remaining chain, the way zlib does, so a nearer longer match deeper in
// the chain is still found; only a full-length match stops it.
function findMatches(data) {
  const n = data.length;
  const lenArr = new Uint16Array(n);
  const distArr = new Uint16Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i + MIN_MATCH <= n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
    let bestLen = 0;
    let bestDist = 0;
    let cand = head[h];
    let steps = 0;
    let limit = CHAIN;
    const maxLen = Math.min(MAX_MATCH, n - i);
    while (cand >= 0 && steps < limit) {
      const dist = i - cand;
      if (dist > WINDOW) break;
      if (bestLen > 0 && bestLen < maxLen && data[cand + bestLen] !== data[i + bestLen]) {
        cand = prev[cand];
        steps++;
        continue;
      }
      let l = 0;
      while (l < maxLen && data[cand + l] === data[i + l]) l++;
      if (l > bestLen) {
        bestLen = l;
        bestDist = dist;
        if (l >= MAX_MATCH) break;
        if (l >= GOOD_LEN) limit = Math.min(limit, steps + CHAIN_AFTER_GOOD);
      }
      cand = prev[cand];
      steps++;
    }
    if (bestLen >= MIN_MATCH) {
      lenArr[i] = bestLen;
      distArr[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { lenArr, distArr };
}

// The cheapest token stream for `data` under the given costs: forward DP
// over positions, then backtrack. `lenArr`/`distArr` are the whole stream's
// longest matches and `base` is this block's offset into them; a match is
// clamped so it never runs past the block's end (it may still reach back
// into earlier blocks: the decoder's window holds them). Long matches take
// only their full length (greedy is optimal there); short ones try every
// length.
function optimalParse(data, lenArr, distArr, base, costs) {
  const n = data.length;
  const { litCost, lenCost, distCost } = costs;
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const cl = ci + litCost[data[i]];
    if (cl < cost[i + 1]) {
      cost[i + 1] = cl;
      prevLen[i + 1] = 0;
    }
    const len = Math.min(lenArr[base + i], n - i);
    if (len >= MIN_MATCH) {
      const dc = distCost[distArr[base + i]];
      if (len >= LONG_CUT) {
        const c = ci + lenCost[len] + dc;
        if (c < cost[i + len]) {
          cost[i + len] = c;
          prevLen[i + len] = len;
          prevDist[i + len] = distArr[base + i];
        }
      } else {
        for (let L = MIN_MATCH; L <= len; L++) {
          const c = ci + lenCost[L] + dc;
          if (c < cost[i + L]) {
            cost[i + L] = c;
            prevLen[i + L] = L;
            prevDist[i + L] = distArr[base + i];
          }
        }
      }
    }
  }
  const tokens = [];
  let i = n;
  while (i > 0) {
    const L = prevLen[i];
    if (L === 0) {
      tokens.push(data[i - 1]);
      i--;
    } else {
      tokens.push({ len: L, dist: prevDist[i] });
      i -= L;
    }
  }
  tokens.reverse();
  return tokens;
}

// Parse one block with iterated Huffman costs: start from fixed-Huffman
// costs, then rebuild the costs from each parse's token frequencies (by
// entropy, so an unused symbol still costs real bits). `matches` is the
// whole stream's longest-match cache, `base` this block's offset into it.
// Returns the token stream; its Huffman tables are built where it is written.
function parseBlock(data, matches, base) {
  const { lenArr, distArr } = matches;
  let tokens = null;
  let freqs = null;
  for (let it = 0; it < DP_ITERATIONS; it++) {
    const costs = it === 0 ? costTables(FIXED_LITLEN, FIXED_DIST) : costTablesFromFreq(freqs.litFreq, freqs.distFreq);
    tokens = optimalParse(data, lenArr, distArr, base, costs);
    freqs = tokenFreqs(tokens);
  }
  return tokens;
}

// The cheapest measured encoding of a token stream: its bit count and the
// Huffman tables that achieve it (dynamic or fixed, whichever is smaller).
function measureTokens(tokens, isFinal) {
  const { litFreq, distFreq } = tokenFreqs(tokens);
  if (distFreq.every((f) => f === 0)) distFreq[0] = 1;
  if (litFreq.reduce((a, f) => a + (f > 0 ? 1 : 0), 0) < 2) litFreq[0] = 1;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  const cd = new BitCounter();
  writeDynamicBlock(cd, tokens, litLen, distLen, isFinal);
  const cf = new BitCounter();
  writeFixedBlock(cf, tokens, isFinal);
  if (cd.bits <= cf.bits) return { bits: cd.bits, litLen, distLen, dynamic: true };
  return { bits: cf.bits, litLen: null, distLen: null, dynamic: false };
}

// Write a token stream with the tables measureTokens chose for it.
function writeTokens(w, tokens, m, isFinal) {
  if (m.dynamic) writeDynamicBlock(w, tokens, m.litLen, m.distLen, isFinal);
  else writeFixedBlock(w, tokens, isFinal);
}

function tokenBytes(tokens) {
  let n = 0;
  for (const t of tokens) n += typeof t === 'number' ? 1 : t.len;
  return n;
}

// The token index just past the first `targetBytes` of a token stream.
function splitIndexAt(tokens, targetBytes) {
  let n = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    n += typeof t === 'number' ? 1 : t.len;
    if (n >= targetBytes) return i + 1;
  }
  return tokens.length;
}

// Write a block's tokens, splitting it where the two halves' own Huffman
// tables beat the whole block's, recursively. Splits are tried at a quarter,
// half and three quarters of the block's bytes; a split must save more than
// SPLIT_MIN_SAVING bits to be taken. Only the Huffman tables restart at a
// split: matches may still reach back across it, and the token stream itself
// is not re-parsed.
const SPLIT_MIN_BYTES = 32768;
const SPLIT_MIN_SAVING = 64;
const SPLIT_MAX_DEPTH = 3;

function encodeTokens(w, tokens, isFinal, depth) {
  const whole = measureTokens(tokens, isFinal);
  const total = tokenBytes(tokens);
  if (depth < SPLIT_MAX_DEPTH && total >= SPLIT_MIN_BYTES * 2) {
    let best = null;
    for (const frac of [0.25, 0.5, 0.75]) {
      const idx = splitIndexAt(tokens, total * frac);
      if (idx <= 0 || idx >= tokens.length) continue;
      const left = tokens.slice(0, idx);
      const right = tokens.slice(idx);
      if (tokenBytes(left) < SPLIT_MIN_BYTES || tokenBytes(right) < SPLIT_MIN_BYTES) continue;
      const lm = measureTokens(left, false);
      const rm = measureTokens(right, isFinal);
      const saving = whole.bits - (lm.bits + rm.bits);
      if (best === null || saving > best.saving) best = { saving, idx };
    }
    if (best !== null && best.saving > SPLIT_MIN_SAVING) {
      encodeTokens(w, tokens.slice(0, best.idx), false, depth + 1);
      encodeTokens(w, tokens.slice(best.idx), isFinal, depth + 1);
      return;
    }
  }
  writeTokens(w, tokens, whole, isFinal);
}

// Write one block's tokens with dynamic Huffman tables.
function writeDynamicBlock(w, tokens, litLen, distLen, isFinal) {
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  // Trim trailing zero-length codes (at least 257 litlen, at least 1 dist).
  let litCount = 286;
  while (litCount > 257 && litLen[litCount - 1] === 0) litCount--;
  let distCount = 30;
  while (distCount > 1 && distLen[distCount - 1] === 0) distCount--;
  // RLE-encode the code lengths, building the code-length code's frequencies.
  const seq = new Uint8Array(litCount + distCount);
  seq.set(litLen.subarray(0, litCount), 0);
  seq.set(distLen.subarray(0, distCount), litCount);
  const clFreq = new Uint32Array(19);
  const ops = [];
  for (let i = 0; i < seq.length; ) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        ops.push([18, take]);
        clFreq[18]++;
        left -= take;
      }
      if (left >= 3) {
        ops.push([17, left]);
        clFreq[17]++;
        left = 0;
      }
      while (left-- > 0) {
        ops.push([0, 0]);
        clFreq[0]++;
      }
    } else {
      ops.push([v, 0]);
      clFreq[v]++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        ops.push([16, take]);
        clFreq[16]++;
        left -= take;
      }
      while (left-- > 0) {
        ops.push([v, 0]);
        clFreq[v]++;
      }
    }
    i += run;
  }
  const clLen = buildLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let clCount = 19;
  while (clCount > 4 && clLen[ORDER[clCount - 1]] === 0) clCount--;
  w.writeBits(isFinal ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(litCount - 257, 5);
  w.writeBits(distCount - 1, 5);
  w.writeBits(clCount - 4, 4);
  for (let k = 0; k < clCount; k++) w.writeBits(clLen[ORDER[k]], 3);
  for (const [sym, extra] of ops) {
    w.writeCode(cl.codes[sym], cl.lens[sym]);
    if (sym === 16) w.writeBits(extra - 3, 2);
    else if (sym === 17) w.writeBits(extra - 3, 3);
    else if (sym === 18) w.writeBits(extra - 11, 7);
  }
  for (const t of tokens) {
    if (typeof t === 'number') {
      w.writeCode(lit.codes[t], lit.lens[t]);
    } else {
      const ls = lenSymbol(t.len);
      w.writeCode(lit.codes[257 + ls], lit.lens[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.writeBits(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(t.dist);
      w.writeCode(dist.codes[ds], dist.lens[ds]);
      if (DIST_EXTRA[ds] > 0) w.writeBits(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(lit.codes[256], lit.lens[256]);
}

// Write one block's tokens with fixed Huffman tables.
function writeFixedBlock(w, tokens, isFinal) {
  const lit = canonicalCodes(FIXED_LITLEN);
  const dist = canonicalCodes(FIXED_DIST);
  w.writeBits(isFinal ? 1 : 0, 1);
  w.writeBits(1, 2);
  for (const t of tokens) {
    if (typeof t === 'number') {
      w.writeCode(lit.codes[t], lit.lens[t]);
    } else {
      const ls = lenSymbol(t.len);
      w.writeCode(lit.codes[257 + ls], lit.lens[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.writeBits(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(t.dist);
      w.writeCode(dist.codes[ds], dist.lens[ds]);
      if (DIST_EXTRA[ds] > 0) w.writeBits(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(lit.codes[256], lit.lens[256]);
}

// The raw DEFLATE stream of `data`: fixed-size blocks, each parsed
// optimally, then written with block splitting so each part gets the Huffman
// tables that fit it. Match finding runs over the whole stream once, so a
// block's matches may reach back into earlier blocks (the decoder's window
// holds them); only the Huffman tables restart per block.
function deflateOptimal(data) {
  const n = data.length;
  const matches = findMatches(data);
  const nBlocks = Math.max(1, Math.ceil(n / BLOCK));
  const capacity = n + 65536;
  const w = new BitWriter(capacity);
  for (let b = 0; b < nBlocks; b++) {
    const s = b * BLOCK;
    const e = Math.min(n, s + BLOCK);
    const tokens = parseBlock(data.subarray(s, e), matches, s);
    encodeTokens(w, tokens, b === nBlocks - 1, 0);
  }
  w.align();
  return w.bytes();
}

// A zlib stream (header + raw DEFLATE + Adler-32) of `data`.
function zlibOf(data) {
  const raw = deflateOptimal(data);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- entrypoint
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function compressOne(rgba, width, height) {
  const winner = screen(rgba, width, height);
  try {
    const idat = zlibOf(winner.data);
    return pngOfForm(width, height, winner.form, idat);
  } catch (err) {
    // Never leave an instance unanswered: fall back to the screened zlib
    // stream, which is a valid PNG already.
    return pngOfForm(width, height, winner.form, winner.zlib);
  }
}

for (const id of readdirSync(I).sort()) {
  if (!/^i\d+$/.test(id)) continue;
  mkdirSync(join(O, id), { recursive: true });
  try {
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    writeFileSync(join(O, id, 'image.png'), compressOne(image.rgba, image.width, image.height));
  } catch (err) {
    // Never let one instance sink the set: answer it with the input as-is
    // (a valid PNG of the same image, earning no points) and keep going.
    copyFileSync(join(I, id, 'image.png'), join(O, id, 'image.png'));
  }
}
