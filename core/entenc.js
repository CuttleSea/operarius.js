// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Range encoder (ec_enc).
// Ported from libopus 1.6.1 (celt/entenc.c).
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

import { EC_CODE_BITS, EC_CODE_BOT, EC_CODE_SHIFT, EC_CODE_TOP, EC_SYM_BITS, EC_SYM_MAX, EC_UINT_BITS, EC_WINDOW_SIZE, ecTell, ecTellFrac, ilog } from './entcode.js';

const CODE_MASK = EC_CODE_TOP - 1;

/**
 * Range encoder (RFC 6716 §5.1). Raw bits are written at the end of the buffer.
 * @implements {import('./entcode.js').EcCtx}
 */
export class EcEnc {
  /**
   * @param {Uint8Array} buf output buffer
   * @param {number} [size] bytes of buf to use (default: all)
   */
  constructor(buf, size = buf.length) {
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
    this.init(buf, size);
  }

  /**
   * ec_enc_init: start encoding into buf (reuses this object).
   * @param {Uint8Array} buf
   * @param {number} [size]
   */
  init(buf, size = buf.length) {
    this.buf = buf;
    this.endOffs = 0;
    this.endWindow = 0;
    this.nendBits = 0;
    this.nbitsTotal = EC_CODE_BITS + 1;
    this.offs = 0;
    this.rng = EC_CODE_TOP;
    this.rem = -1;
    this.val = 0;
    this.ext = 0;
    this.storage = size;
    this.error = 0;
  }

  /** @param {number} value */
  writeByte(value) {
    if (this.offs + this.endOffs >= this.storage) return -1;
    this.buf[this.offs++] = value;
    return 0;
  }

  /** @param {number} value */
  writeByteAtEnd(value) {
    if (this.offs + this.endOffs >= this.storage) return -1;
    this.buf[this.storage - ++this.endOffs] = value;
    return 0;
  }

  /**
   * Output a symbol with its carry bit, buffering runs of 0xFF until it is
   * known whether a carry reaches them (ec_enc_carry_out).
   * @param {number} c
   */
  carryOut(c) {
    if (c !== EC_SYM_MAX) {
      const carry = c >> EC_SYM_BITS;
      // No byte is output on the first call.
      if (this.rem >= 0) this.error |= this.writeByte(this.rem + carry);
      if (this.ext > 0) {
        const sym = (EC_SYM_MAX + carry) & EC_SYM_MAX;
        do this.error |= this.writeByte(sym);
        while (--this.ext > 0);
      }
      this.rem = c & EC_SYM_MAX;
    } else this.ext++;
  }

  /** Output bits and rescale while rng is too small. */
  normalize() {
    while (this.rng <= EC_CODE_BOT) {
      this.carryOut(this.val >>> EC_CODE_SHIFT);
      this.val = (this.val << EC_SYM_BITS) & CODE_MASK;
      this.rng = (this.rng << EC_SYM_BITS) >>> 0;
      this.nbitsTotal += EC_SYM_BITS;
    }
  }

  /**
   * ec_encode: the symbol [fl, fh) of a total ft.
   * @param {number} fl
   * @param {number} fh
   * @param {number} ft
   */
  encode(fl, fh, ft) {
    const r = (this.rng / ft) >>> 0;
    if (fl > 0) {
      this.val = (this.val + this.rng - (Math.imul(r, ft - fl) >>> 0)) >>> 0;
      this.rng = Math.imul(r, fh - fl) >>> 0;
    } else this.rng = (this.rng - (Math.imul(r, ft - fh) >>> 0)) >>> 0;
    this.normalize();
  }

  /**
   * ec_encode_bin: encode() with ft = 1 << bits.
   * @param {number} fl
   * @param {number} fh
   * @param {number} bits
   */
  encodeBin(fl, fh, bits) {
    const r = this.rng >>> bits;
    const ft = 2 ** bits;
    if (fl > 0) {
      this.val = (this.val + this.rng - (Math.imul(r, ft - fl) >>> 0)) >>> 0;
      this.rng = Math.imul(r, fh - fl) >>> 0;
    } else this.rng = (this.rng - (Math.imul(r, ft - fh) >>> 0)) >>> 0;
    this.normalize();
  }

  /**
   * ec_enc_bit_logp: a bit whose probability of being 1 is 1/(1 << logp).
   * @param {number} val 0 or 1
   * @param {number} logp
   */
  bitLogp(val, logp) {
    let r = this.rng;
    const l = this.val;
    const s = r >>> logp;
    r = (r - s) >>> 0;
    if (val) this.val = (l + r) >>> 0;
    this.rng = val ? s : r;
    this.normalize();
  }

  /**
   * ec_enc_icdf: symbol s from an "inverse" CDF table of 8-bit values.
   * @param {number} s
   * @param {ArrayLike<number>} icdf
   * @param {number} ftb
   * @param {number} [off] index of the table's first entry in icdf
   */
  icdf(s, icdf, ftb, off = 0) {
    const r = this.rng >>> ftb;
    if (s > 0) {
      this.val = (this.val + this.rng - (Math.imul(r, icdf[off + s - 1]) >>> 0)) >>> 0;
      this.rng = Math.imul(r, icdf[off + s - 1] - icdf[off + s]) >>> 0;
    } else this.rng = (this.rng - (Math.imul(r, icdf[off + s]) >>> 0)) >>> 0;
    this.normalize();
  }

  /**
   * ec_enc_icdf16: icdf() with a table of 16-bit values.
   * @param {number} s
   * @param {ArrayLike<number>} icdf
   * @param {number} ftb
   * @param {number} [off]
   */
  icdf16(s, icdf, ftb, off = 0) {
    this.icdf(s, icdf, ftb, off);
  }

  /**
   * ec_enc_uint: fl, uniformly distributed in [0, ft), ft > 1.
   * @param {number} fl
   * @param {number} ft
   */
  uint(fl, ft) {
    ft = (ft - 1) >>> 0;
    let ftb = ilog(ft);
    if (ftb > EC_UINT_BITS) {
      ftb -= EC_UINT_BITS;
      const ft1 = (ft >>> ftb) + 1;
      const fl1 = fl >>> ftb;
      this.encode(fl1, fl1 + 1, ft1);
      this.bits((fl & ((2 ** ftb) - 1)) >>> 0, ftb);
    } else this.encode(fl, fl + 1, ft + 1);
  }

  /**
   * ec_enc_bits: bits (1..25) raw bits of fl, written at the end of the buffer.
   * @param {number} fl
   * @param {number} bits
   */
  bits(fl, bits) {
    let window = this.endWindow;
    let used = this.nendBits;
    if (used + bits > EC_WINDOW_SIZE) {
      do {
        this.error |= this.writeByteAtEnd(window & EC_SYM_MAX);
        window >>>= EC_SYM_BITS;
        used -= EC_SYM_BITS;
      } while (used >= EC_SYM_BITS);
    }
    window = (window | (fl << used)) >>> 0;
    used += bits;
    this.endWindow = window;
    this.nendBits = used;
    this.nbitsTotal += bits;
  }

  /**
   * ec_enc_patch_initial_bits: overwrite the first nbits (<= 8) bits of the
   * range coder output with val. Sets error if they have not been coded yet.
   * @param {number} val
   * @param {number} nbits
   */
  patchInitialBits(val, nbits) {
    const shift = EC_SYM_BITS - nbits;
    const mask = ((1 << nbits) - 1) << shift;
    if (this.offs > 0) {
      // The first byte has been finalised.
      this.buf[0] = (this.buf[0] & ~mask) | (val << shift);
    } else if (this.rem >= 0) {
      // The first byte is still awaiting carry propagation.
      this.rem = (this.rem & ~mask) | (val << shift);
    } else if (this.rng <= EC_CODE_TOP >>> nbits) {
      // The renormalisation loop has never run.
      this.val = ((this.val & ~(mask << EC_CODE_SHIFT)) | (val << (EC_CODE_SHIFT + shift))) >>> 0;
    } else this.error = -1;
  }

  /**
   * ec_enc_shrink: reduce the buffer to size bytes, moving the raw bits
   * already written at the end.
   * @param {number} size
   */
  shrink(size) {
    this.buf.copyWithin(size - this.endOffs, this.storage - this.endOffs, this.storage);
    this.storage = size;
  }

  /**
   * ec_enc_done: flush, writing the fewest bits that decode correctly whatever
   * follows them. Bytes between the range coder data and the raw bits are zeroed.
   */
  done() {
    let l = EC_CODE_BITS - ilog(this.rng);
    let msk = CODE_MASK >>> l;
    let end = ((this.val + msk) & ~msk) >>> 0;
    if ((end | msk) >>> 0 >= (this.val + this.rng) >>> 0) {
      l++;
      msk >>>= 1;
      end = ((this.val + msk) & ~msk) >>> 0;
    }
    while (l > 0) {
      this.carryOut(end >>> EC_CODE_SHIFT);
      end = (end << EC_SYM_BITS) & CODE_MASK;
      l -= EC_SYM_BITS;
    }
    // Flush a buffered byte.
    if (this.rem >= 0 || this.ext > 0) this.carryOut(0);
    // Flush buffered raw bits.
    let window = this.endWindow;
    let used = this.nendBits;
    while (used >= EC_SYM_BITS) {
      this.error |= this.writeByteAtEnd(window & EC_SYM_MAX);
      window >>>= EC_SYM_BITS;
      used -= EC_SYM_BITS;
    }
    // Clear the space between, and add the remaining raw bits to the last byte.
    if (!this.error) {
      this.buf.fill(0, this.offs, this.storage - this.endOffs);
      if (used > 0) {
        // No room at all for range coder data: give up.
        if (this.endOffs >= this.storage) this.error = -1;
        else {
          l = -l;
          // If the buffer is full, do not let raw bits overwrite range coder data.
          if (this.offs + this.endOffs >= this.storage && l < used) {
            window &= (1 << l) - 1;
            this.error = -1;
          }
          this.buf[this.storage - this.endOffs - 1] |= window;
        }
      }
    }
  }

  /**
   * Take another encoder's state, as the C struct assignment `*this = *o`
   * does (the encoder's analysis saves and restores its state this way): the
   * buffer is shared, not copied.
   * @param {EcEnc} o
   */
  copyFrom(o) {
    this.buf = o.buf;
    this.storage = o.storage;
    this.endOffs = o.endOffs;
    this.endWindow = o.endWindow;
    this.nendBits = o.nendBits;
    this.nbitsTotal = o.nbitsTotal;
    this.offs = o.offs;
    this.rng = o.rng;
    this.val = o.val;
    this.ext = o.ext;
    this.rem = o.rem;
    this.error = o.error;
  }

  /** ec_range_bytes: bytes of range coder data written so far. */
  rangeBytes() {
    return this.offs;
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
