// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Range decoder (ec_dec).
// Ported from libopus 1.6.1 (celt/entdec.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2001-2011 Timothy B. Terriberry
   Copyright (c) 2008-2009 Xiph.Org Foundation

   Redistribution and use in source and binary forms, with or without
   modification, are permitted provided that the following conditions
   are met:

   - Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.

   - Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
   ``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
   LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
   A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER
   OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
   EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
   PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
   PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
   LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
   NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
   SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

import { EC_CODE_BOT, EC_CODE_EXTRA, EC_CODE_TOP, EC_SYM_BITS, EC_SYM_MAX, EC_UINT_BITS, EC_WINDOW_SIZE, ecTell, ecTellFrac, ilog } from './entcode.js';

const CODE_MASK = EC_CODE_TOP - 1;

/**
 * Range decoder (RFC 6716 §4.1). Raw bits are read from the end of the buffer.
 * @implements {import('./entcode.js').EcCtx}
 */
export class EcDec {
  /**
   * @param {Uint8Array} buf
   * @param {number} [storage] bytes of buf to use (default: all)
   */
  constructor(buf, storage = buf.length) {
    this.buf = buf;
    this.storage = 0;
    this.endOffs = 0;
    this.endWindow = 0;
    this.nendBits = 0;
    this.nbitsTotal = 0;
    this.offs = 0;
    this.rng = 0;
    this.val = 0;
    this.ext = 0;
    this.rem = 0;
    this.error = 0;
    this.init(buf, storage);
  }

  /**
   * ec_dec_init: start decoding buf (reuses this object).
   * @param {Uint8Array} buf
   * @param {number} [storage]
   */
  init(buf, storage = buf.length) {
    this.buf = buf;
    this.storage = storage;
    this.endOffs = 0;
    this.endWindow = 0;
    this.nendBits = 0;
    // The offset from which tell() subtracts partial bits; normalize() below
    // brings it to the encoder's value.
    this.nbitsTotal = 32 + 1 - (((32 - EC_CODE_EXTRA) / EC_SYM_BITS) | 0) * EC_SYM_BITS;
    this.offs = 0;
    this.rng = 1 << EC_CODE_EXTRA;
    this.rem = this.readByte();
    this.val = this.rng - 1 - (this.rem >> (EC_SYM_BITS - EC_CODE_EXTRA));
    this.error = 0;
    this.normalize();
  }

  /** @returns {number} */
  readByte() {
    return this.offs < this.storage ? this.buf[this.offs++] : 0;
  }

  /** @returns {number} */
  readByteFromEnd() {
    return this.endOffs < this.storage ? this.buf[this.storage - ++this.endOffs] : 0;
  }

  /** Rescale rng so that it lies entirely in the high-order symbol, reading input. */
  normalize() {
    while (this.rng <= EC_CODE_BOT) {
      this.nbitsTotal += EC_SYM_BITS;
      this.rng = (this.rng << EC_SYM_BITS) >>> 0;
      let sym = this.rem;
      this.rem = this.readByte();
      sym = ((sym << EC_SYM_BITS) | this.rem) >> (EC_SYM_BITS - EC_CODE_EXTRA);
      this.val = ((this.val << EC_SYM_BITS) + (EC_SYM_MAX & ~sym)) & CODE_MASK;
    }
  }

  /**
   * ec_decode: the cumulative frequency of the next symbol, for a total ft.
   * Must be followed by update().
   * @param {number} ft
   */
  decode(ft) {
    this.ext = (this.rng / ft) >>> 0;
    const s = (this.val / this.ext) >>> 0;
    return ft - (s + 1 < ft ? s + 1 : ft);
  }

  /**
   * ec_decode_bin: decode() with ft = 1 << bits.
   * @param {number} bits
   */
  decodeBin(bits) {
    this.ext = this.rng >>> bits;
    const s = (this.val / this.ext) >>> 0;
    const ft = 2 ** bits;
    return ft - (s + 1 < ft ? s + 1 : ft);
  }

  /**
   * ec_dec_update: advance past the symbol [fl, fh) of total ft.
   * @param {number} fl
   * @param {number} fh
   * @param {number} ft
   */
  update(fl, fh, ft) {
    const s = Math.imul(this.ext, ft - fh) >>> 0;
    this.val = (this.val - s) >>> 0;
    this.rng = fl > 0 ? Math.imul(this.ext, fh - fl) >>> 0 : (this.rng - s) >>> 0;
    this.normalize();
  }

  /**
   * ec_dec_bit_logp: a bit whose probability of being 1 is 1/(1 << logp).
   * @param {number} logp
   * @returns {number} 0 or 1
   */
  bitLogp(logp) {
    const r = this.rng;
    const d = this.val;
    const s = r >>> logp;
    const ret = d < s ? 1 : 0;
    if (!ret) this.val = (d - s) >>> 0;
    this.rng = ret ? s : (r - s) >>> 0;
    this.normalize();
    return ret;
  }

  /**
   * ec_dec_icdf: a symbol from an "inverse" CDF table of 8-bit values,
   * icdf[k] = (1 << ftb) - cdf[k + 1], ending in 0.
   * @param {ArrayLike<number>} icdf
   * @param {number} ftb
   * @param {number} [off] index of the table's first entry in icdf
   */
  icdf(icdf, ftb, off = 0) {
    let s = this.rng;
    const d = this.val;
    const r = s >>> ftb;
    let ret = -1;
    let t;
    do {
      t = s;
      s = Math.imul(r, icdf[off + ++ret]) >>> 0;
    } while (d < s);
    this.val = (d - s) >>> 0;
    this.rng = (t - s) >>> 0;
    this.normalize();
    return ret;
  }

  /**
   * ec_dec_icdf16: icdf() with a table of 16-bit values.
   * @param {ArrayLike<number>} icdf
   * @param {number} ftb
   * @param {number} [off]
   */
  icdf16(icdf, ftb, off = 0) {
    return this.icdf(icdf, ftb, off);
  }

  /**
   * ec_dec_uint: a uniformly distributed integer in [0, ft), ft > 1.
   * Sets error and returns ft - 1 if the decoded value is out of range.
   * @param {number} ft
   */
  uint(ft) {
    ft = (ft - 1) >>> 0;
    let ftb = ilog(ft);
    if (ftb > EC_UINT_BITS) {
      ftb -= EC_UINT_BITS;
      const ft1 = (ft >>> ftb) + 1;
      const s = this.decode(ft1);
      this.update(s, s + 1, ft1);
      const t = ((s << ftb) | this.bits(ftb)) >>> 0;
      if (t <= ft) return t;
      this.error = 1;
      return ft;
    }
    ft++;
    const s = this.decode(ft);
    this.update(s, s + 1, ft);
    return s;
  }

  /**
   * ec_dec_bits: bits (1..25) raw bits from the end of the buffer.
   * @param {number} bits
   */
  bits(bits) {
    let window = this.endWindow;
    let available = this.nendBits;
    if (available < bits) {
      do {
        window |= this.readByteFromEnd() << available;
        available += EC_SYM_BITS;
      } while (available <= EC_WINDOW_SIZE - EC_SYM_BITS);
    }
    const ret = (window & ((2 ** bits) - 1)) >>> 0;
    window >>>= bits;
    available -= bits;
    this.endWindow = window >>> 0;
    this.nendBits = available;
    this.nbitsTotal += bits;
    return ret;
  }

  /** ec_tell: bits used so far, rounded up. */
  tell() {
    return ecTell(this);
  }

  /** ec_tell_frac: bits used so far in 1/8 bits, rounded up. */
  tellFrac() {
    return ecTellFrac(this);
  }
}
