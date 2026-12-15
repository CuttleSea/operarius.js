// SPDX-License-Identifier: LGPL-3.0-or-later
//
// A small FLAC decoder for the test harness (tools/test-audio.mjs): enough of
// the format (RFC 9639) to read the freely licensed test recordings, with the
// stream's MD5 checked at the end. Not part of the library.

import { createHash } from 'node:crypto';

class Bits {
  /** @param {Uint8Array} buf @param {number} pos byte offset */
  constructor(buf, pos) {
    this.buf = buf;
    this.pos = pos;
    this.bit = 0;
  }

  /** @param {number} n 0..32 */
  read(n) {
    let v = 0;
    while (n > 0) {
      if (this.pos >= this.buf.length) throw new Error('flac: truncated stream');
      const avail = 8 - this.bit;
      const take = n < avail ? n : avail;
      const byte = this.buf[this.pos];
      const x = (byte >>> (avail - take)) & ((1 << take) - 1);
      v = v * 2 ** take + x;
      n -= take;
      this.bit += take;
      if (this.bit === 8) {
        this.bit = 0;
        this.pos++;
      }
    }
    return v;
  }

  /** @param {number} n */
  signed(n) {
    if (n === 0) return 0;
    const v = this.read(n);
    return v >= 2 ** (n - 1) ? v - 2 ** n : v;
  }

  unary() {
    let q = 0;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error('flac: truncated stream');
      const avail = 8 - this.bit;
      const rest = this.buf[this.pos] & ((1 << avail) - 1);
      if (rest === 0) {
        q += avail;
        this.bit = 0;
        this.pos++;
        continue;
      }
      const lead = Math.clz32(rest) - 24 - this.bit;
      q += lead;
      this.bit += lead + 1;
      if (this.bit === 8) {
        this.bit = 0;
        this.pos++;
      }
      return q;
    }
  }

  align() {
    if (this.bit) {
      this.bit = 0;
      this.pos++;
    }
  }
}

const FIXED = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]];

/**
 * Decode a FLAC file.
 * @param {Uint8Array} buf
 * @param {(ch: Int32Array[], n: number, first: number) => void} onBlock
 *   called with each decoded block (channel arrays, block length, index of
 *   the block's first sample)
 * @returns {{ rate: number, channels: number, bps: number, samples: number }}
 */
export function decodeFlac(buf, onBlock) {
  if (buf[0] !== 0x66 || buf[1] !== 0x4c || buf[2] !== 0x61 || buf[3] !== 0x43) throw new Error('flac: not a FLAC file');
  let p = 4;
  let rate = 0, channels = 0, bps = 0, total = 0, maxBlock = 0;
  let md5 = '';
  for (;;) {
    const hdr = buf[p];
    const len = (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
    if ((hdr & 0x7f) === 0) {
      const b = new Bits(buf, p + 4);
      b.read(16);
      maxBlock = b.read(16);
      b.read(24);
      b.read(24);
      rate = b.read(20);
      channels = b.read(3) + 1;
      bps = b.read(5) + 1;
      total = b.read(36);
      md5 = Buffer.from(buf.subarray(p + 4 + 18, p + 4 + 34)).toString('hex');
    }
    p += 4 + len;
    if (hdr & 0x80) break;
  }
  if (!rate || bps > 24 || maxBlock > 65535) throw new Error('flac: unsupported stream');
  const hash = createHash('md5');
  const out = Array.from({ length: channels }, () => new Int32Array(maxBlock));
  const res = new Int32Array(maxBlock);
  const bytes = bps >> 3;
  const pcm = Buffer.alloc(maxBlock * channels * bytes);
  let done = 0;
  while (done < total) {
    const b = new Bits(buf, p);
    const sync = b.read(15);
    if (sync !== 0x7ffc) throw new Error('flac: lost sync');
    b.read(1);
    const bsCode = b.read(4);
    const srCode = b.read(4);
    const chCode = b.read(4);
    b.read(3);
    b.read(1);
    // UTF-8 style frame/sample number
    let first = b.read(8);
    let extra = 0;
    for (let m = 0x80; first & m; m >>= 1) extra++;
    for (let i = 1; i < extra; i++) b.read(8);
    let n;
    if (bsCode === 1) n = 192;
    else if (bsCode <= 5) n = 576 << (bsCode - 2);
    else if (bsCode === 6) n = b.read(8) + 1;
    else if (bsCode === 7) n = b.read(16) + 1;
    else n = 256 << (bsCode - 8);
    if (srCode === 12) b.read(8);
    else if (srCode === 13 || srCode === 14) b.read(16);
    b.read(8); // CRC-8
    if (n > maxBlock) throw new Error('flac: block too long');
    const nch = chCode < 8 ? chCode + 1 : 2;
    if (nch !== channels) throw new Error('flac: channel count changed');
    for (let c = 0; c < nch; c++) {
      let sbps = bps;
      if ((chCode === 8 && c === 1) || (chCode === 9 && c === 0) || (chCode === 10 && c === 1)) sbps++;
      subframe(b, out[c], n, sbps, res);
    }
    b.align();
    b.read(16); // CRC-16
    p = b.pos;
    const L = out[0];
    const R = out[1];
    if (chCode === 8) for (let i = 0; i < n; i++) R[i] = L[i] - R[i];
    else if (chCode === 9) for (let i = 0; i < n; i++) L[i] += R[i];
    else if (chCode === 10) {
      for (let i = 0; i < n; i++) {
        const side = R[i];
        const mid = (L[i] * 2) | (side & 1);
        L[i] = (mid + side) >> 1;
        R[i] = (mid - side) >> 1;
      }
    }
    let o = 0;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < channels; c++) {
        o = pcm.writeIntLE(out[c][i], o, bytes);
      }
    }
    hash.update(pcm.subarray(0, o));
    onBlock(out, n, done);
    done += n;
  }
  if (hash.digest('hex') !== md5) throw new Error('flac: MD5 mismatch');
  return { rate, channels, bps, samples: total };
}

/**
 * @param {Bits} b
 * @param {Int32Array} x
 * @param {number} n
 * @param {number} bps
 * @param {Int32Array} res
 */
function subframe(b, x, n, bps, res) {
  b.read(1);
  const type = b.read(6);
  let wasted = 0;
  if (b.read(1)) wasted = b.unary() + 1;
  bps -= wasted;
  if (type === 0) {
    const v = b.signed(bps);
    x.fill(v, 0, n);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) x[i] = b.signed(bps);
  } else if (type >= 8 && type <= 12) {
    const order = type - 8;
    for (let i = 0; i < order; i++) x[i] = b.signed(bps);
    residual(b, res, n, order);
    const c = FIXED[order];
    for (let i = order; i < n; i++) {
      let s = 0;
      for (let j = 0; j < order; j++) s += c[j] * x[i - 1 - j];
      x[i] = s + res[i];
    }
  } else if (type >= 32) {
    const order = type - 31;
    for (let i = 0; i < order; i++) x[i] = b.signed(bps);
    const prec = b.read(4) + 1;
    if (prec === 16) throw new Error('flac: bad LPC precision');
    const shift = b.signed(5);
    const coef = [];
    for (let i = 0; i < order; i++) coef.push(b.signed(prec));
    residual(b, res, n, order);
    for (let i = order; i < n; i++) {
      let s = 0;
      for (let j = 0; j < order; j++) s += coef[j] * x[i - 1 - j];
      x[i] = Math.floor(s / 2 ** shift) + res[i];
    }
  } else {
    throw new Error('flac: reserved subframe type');
  }
  if (wasted) for (let i = 0; i < n; i++) x[i] *= 2 ** wasted;
}

/**
 * @param {Bits} b
 * @param {Int32Array} res filled from index order
 * @param {number} n
 * @param {number} order
 */
function residual(b, res, n, order) {
  const method = b.read(2);
  if (method > 1) throw new Error('flac: reserved residual coding');
  const pbits = method === 0 ? 4 : 5;
  const escape = method === 0 ? 15 : 31;
  const porder = b.read(4);
  const parts = 1 << porder;
  let i = order;
  for (let p = 0; p < parts; p++) {
    const count = (n >> porder) - (p === 0 ? order : 0);
    const k = b.read(pbits);
    if (k === escape) {
      const w = b.read(5);
      for (let j = 0; j < count; j++) res[i++] = b.signed(w);
    } else {
      for (let j = 0; j < count; j++) {
        const q = b.unary();
        const v = q * 2 ** k + b.read(k);
        res[i++] = v % 2 === 0 ? v / 2 : -(v + 1) / 2;
      }
    }
  }
}
