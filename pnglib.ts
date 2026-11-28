// png-squeeze-01 entry: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Own PNG reader/writer; picks the smallest of several legal writings (RGBA, RGB, grey, grey+alpha,
// palette, tRNS key), each with its own filter search, each weighed by a real zlib stream.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

/* ------------------------------ CRC / adler ------------------------------ */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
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

/* ------------------------------ reading ------------------------------ */

export type Image = { w: number; h: number; rgba: Uint8Array };

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function readPng(file: Uint8Array): Image {
  let p = 8;
  let w = 0;
  let h = 0;
  let depth = 0;
  let ct = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (p + 8 <= file.length) {
    const len = (file[p] << 24 | file[p + 1] << 16 | file[p + 2] << 8 | file[p + 3]) >>> 0;
    const type = String.fromCharCode(file[p + 4], file[p + 5], file[p + 6], file[p + 7]);
    const data = file.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = data[0] << 24 | data[1] << 16 | data[2] << 8 | data[3];
      h = data[4] << 24 | data[5] << 16 | data[6] << 8 | data[7];
      depth = data[8];
      ct = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 8) throw new Error('bit depth');
  const ch = CHANNELS[ct];
  if (!ch) throw new Error('colour type');
  const raw = inflateSync(Buffer.concat(idat as unknown as Uint8Array[]));
  const stride = w * ch;
  const rows = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const s = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const o = y * stride;
    const po = o - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? rows[o + x - ch] : 0;
      const b = y ? rows[po + x] : 0;
      const c = y && x >= ch ? rows[po + x - ch] : 0;
      let v = s[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) v += paeth(a, b, c);
      rows[o + x] = v & 255;
    }
  }
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0, d = 0; i < w * h; i++, d += 4) {
    if (ct === 6) {
      rgba[d] = rows[d];
      rgba[d + 1] = rows[d + 1];
      rgba[d + 2] = rows[d + 2];
      rgba[d + 3] = rows[d + 3];
    } else if (ct === 2) {
      rgba[d] = rows[i * 3];
      rgba[d + 1] = rows[i * 3 + 1];
      rgba[d + 2] = rows[i * 3 + 2];
      rgba[d + 3] = 255;
    } else if (ct === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[i];
      rgba[d + 3] = 255;
    } else if (ct === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[i * 2];
      rgba[d + 3] = rows[i * 2 + 1];
    } else {
      const idx = rows[i];
      rgba[d] = palette![idx * 3];
      rgba[d + 1] = palette![idx * 3 + 1];
      rgba[d + 2] = palette![idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { w, h, rgba };
}

/* ------------------------------ forms ------------------------------ */

export type Form = {
  ct: number;
  bpp: number;
  data: Uint8Array; // samples, w*bpp per row, no filter bytes
  plte?: Uint8Array;
  trns?: Uint8Array;
};

export function analyse(rgba: Uint8Array) {
  const n = rgba.length >> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  let zeroAlphaColors = new Set<number>();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const a = rgba[d + 3];
    const v = (a << 24 | rgba[d + 2] << 16 | rgba[d + 1] << 8 | rgba[d]) >>> 0;
    if (a !== 255) {
      opaque = false;
      if (a === 0) zeroAlphaColors.add(v);
    } else zeroAlphaColors.delete(v);
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const k = counts.get(v);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(v, 1);
      } else counts.set(v, k + 1);
    }
  }
  return { opaque, grey, colors: many ? null : counts, zeroAlphaColors };
}

function paletteForm(rgba: Uint8Array, colors: Map<number, number>, order: number): Form | null {
  const entries = [...colors.entries()];
  const alpha = (v: number) => (v >>> 24) & 255;
  const lum = (v: number) => 0.299 * (v & 255) + 0.587 * ((v >>> 8) & 255) + 0.114 * ((v >>> 16) & 255);
  const sorters = [
    (a: [number, number], b: [number, number]) => b[1] - a[1],
    (a: [number, number], b: [number, number]) => lum(a[0]) - lum(b[0]),
    (a: [number, number], b: [number, number]) => (a[0] & 0xffffff) - (b[0] & 0xffffff) || alpha(a[0]) - alpha(b[0]),
  ];
  const s = sorters[order];
  // non-opaque entries first so tRNS stays short
  entries.sort((a, b) => (alpha(a[0]) !== 255 ? 0 : 1) - (alpha(b[0]) !== 255 ? 0 : 1) || s(a, b));
  const n = entries.length;
  const index = new Map<number, number>();
  const plte = new Uint8Array(n * 3);
  let last = -1;
  for (let i = 0; i < n; i++) {
    const v = entries[i][0];
    index.set(v, i);
    plte[i * 3] = v & 255;
    plte[i * 3 + 1] = (v >>> 8) & 255;
    plte[i * 3 + 2] = (v >>> 16) & 255;
    if (alpha(v) !== 255) last = i;
  }
  const trns = last >= 0 ? new Uint8Array(last + 1).map((_, i) => alpha(entries[i][0])) : undefined;
  const px = rgba.length >> 2;
  const data = new Uint8Array(px);
  for (let i = 0, d = 0; i < px; i++, d += 4) {
    const v = (((rgba[d + 3] << 24) | (rgba[d + 2] << 16) | (rgba[d + 1] << 8) | rgba[d]) >>> 0);
    data[i] = index.get(v)!;
  }
  return { ct: 3, bpp: 1, data, plte, trns };
}

/* ------------------------------ filtering ------------------------------ */

const FILTER_MODES = 7; // 0..4 fixed, 5 min-sum, 6 min-entropy

function filterStream(f: Form, w: number, h: number, mode: number): Uint8Array {
  const stride = w * f.bpp;
  const bpp = f.bpp;
  const data = f.data;
  const out = new Uint8Array(h * (stride + 1));
  const scratch = mode >= 5 ? [0, 1, 2, 3, 4].map(() => new Uint8Array(stride)) : null;
  const seen = mode === 6 ? new Int32Array(256) : null;
  for (let y = 0; y < h; y++) {
    const o = y * stride;
    const po = o - stride;
    let best = mode <= 4 ? mode : 5;
    if (scratch) {
      let bestScore = -1;
      for (let k = 0; k < 5; k++) {
        const s = scratch[k];
        let score = 0;
        if (seen) seen.fill(0);
        for (let x = 0; x < stride; x++) {
          const cur = data[o + x];
          const a = x >= bpp ? data[o + x - bpp] : 0;
          const b = y ? data[po + x] : 0;
          const c = y && x >= bpp ? data[po + x - bpp] : 0;
          let v: number;
          if (k === 0) v = cur;
          else if (k === 1) v = cur - a;
          else if (k === 2) v = cur - b;
          else if (k === 3) v = cur - ((a + b) >> 1);
          else v = cur - paeth(a, b, c);
          v &= 255;
          s[x] = v;
          if (seen) {
            if (seen[v] === 0) {
              seen[v] = 1;
              score++;
            }
          } else score += v < 128 ? v : 256 - v;
        }
        if (bestScore < 0 || score < bestScore) {
          bestScore = score;
          best = k;
        }
      }
    }
    out[y * (stride + 1)] = best;
    const base = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const cur = data[o + x];
      const a = x >= bpp ? data[o + x - bpp] : 0;
      const b = y ? data[po + x] : 0;
      const c = y && x >= bpp ? data[po + x - bpp] : 0;
      let v: number;
      if (best === 0) v = cur;
      else if (best === 1) v = cur - a;
      else if (best === 2) v = cur - b;
      else if (best === 3) v = cur - ((a + b) >> 1);
      else v = cur - paeth(a, b, c);
      out[base + x] = v & 255;
    }
  }
  return out;
}

/* ------------------------------ deflate ------------------------------ */

function zlibStream(raw: Uint8Array, strategy: number, level = 9): Uint8Array {
  return deflateSync(raw as unknown as Buffer, { level, memLevel: 9, windowBits: 15, strategy });
}

/* ------------------------------ writing ------------------------------ */

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  Buffer.from(data.buffer, data.byteOffset, data.length).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function build(form: Form, w: number, h: number, idat: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = form.ct;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}


/* ------------------------------ encode ------------------------------ */

export type Cand = { form: Form; mode: number; strategy: number; z: Uint8Array };

export function formsOf(image: Image): Form[] {
  const { w, h, rgba } = image;
  const a = analyse(rgba);
  const forms: Form[] = [];
  if (a.colors) for (let o = 0; o < 3; o++) {
    const f = paletteForm(rgba, a.colors, o);
    if (f) forms.push(f);
  }
  if (a.grey) {
    const grey = new Uint8Array(w * h);
    const ga = new Uint8Array(w * h * 2);
    for (let i = 0; i < w * h; i++) {
      grey[i] = rgba[i * 4];
      ga[i * 2] = rgba[i * 4];
      ga[i * 2 + 1] = rgba[i * 4 + 3];
    }
    if (a.opaque) forms.push({ ct: 0, bpp: 1, data: grey });
    else forms.push({ ct: 4, bpp: 2, data: ga });
  } else if (a.opaque) {
    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    forms.push({ ct: 2, bpp: 3, data: rgb });
  } else forms.push({ ct: 6, bpp: 4, data: rgba });
  if (a.colors) forms.push({ ct: 6, bpp: 4, data: rgba });
  return forms;
}

export function assemble(form: Form, w: number, h: number, z: Uint8Array): Buffer {
  return build(form, w, h, z);
}
export { filterStream, zlibStream, FILTER_MODES };

/** Per-row filter choice by real cost: each candidate row compressed after the 16 KiB written before it. */
export function filterStreamBrute(f: Form, w: number, h: number, level = 4, prefix = 16384): Uint8Array {
  const bpp = f.bpp;
  const stride = w * bpp;
  const data = f.data;
  const out = new Uint8Array(h * (stride + 1));
  const buf = Buffer.alloc(prefix + stride + 1);
  const cand = Buffer.alloc(stride + 1);
  let written = 0;
  for (let y = 0; y < h; y++) {
    const o = y * stride;
    const po = o - stride;
    const start = Math.max(0, written - prefix);
    const plen = written - start;
    buf.set(out.subarray(start, written), 0);
    let bestK = 0;
    let bestS = Infinity;
    for (let k = 0; k < 5; k++) {
      cand[0] = k;
      for (let x = 0; x < stride; x++) {
        const cur = data[o + x];
        const a = x >= bpp ? data[o + x - bpp] : 0;
        const b = y ? data[po + x] : 0;
        const c = y && x >= bpp ? data[po + x - bpp] : 0;
        let v: number;
        if (k === 0) v = cur;
        else if (k === 1) v = cur - a;
        else if (k === 2) v = cur - b;
        else if (k === 3) v = cur - ((a + b) >> 1);
        else v = cur - paeth(a, b, c);
        cand[x + 1] = v & 255;
      }
      buf.set(cand, plen);
      const z = zlibStream(buf.subarray(0, plen + stride + 1) as unknown as Uint8Array, 0, level);
      if (z.length < bestS) {
        bestS = z.length;
        bestK = k;
      }
    }
    out[y * (stride + 1)] = bestK;
    for (let x = 0; x < stride; x++) {
      const cur = data[o + x];
      const a = x >= bpp ? data[o + x - bpp] : 0;
      const b = y ? data[po + x] : 0;
      const c = y && x >= bpp ? data[po + x - bpp] : 0;
      let v: number;
      if (bestK === 0) v = cur;
      else if (bestK === 1) v = cur - a;
      else if (bestK === 2) v = cur - b;
      else if (bestK === 3) v = cur - ((a + b) >> 1);
      else v = cur - paeth(a, b, c);
      out[y * (stride + 1) + 1 + x] = v & 255;
    }
    written += stride + 1;
  }
  return out;
}
