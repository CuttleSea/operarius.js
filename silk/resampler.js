// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The SILK resampler as the decoder uses it: from the internal rate (8, 12
// or 16 kHz) to the API rate (8, 12, 16, 24 or 48 kHz). Copy, 2x
// upsampling (all-pass), 2x upsampling + FIR interpolation, or AR2 + FIR
// downsampling.
// Ported from libopus 1.6.1 (silk/resampler.c, resampler_private_up2_HQ.c,
// resampler_private_IIR_FIR.c, resampler_private_down_FIR.c,
// resampler_private_AR2.c, resampler_rom.h).
// libopus's copyright notice and licence, which this file keeps:
/*
Copyright (c) 2006-2011, Skype Limited. All rights reserved.
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
- Redistributions of source code must retain the above copyright notice,
this list of conditions and the following disclaimer.
- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.
- Neither the name of Internet Society, IETF or IETF Trust, nor the
names of specific contributors, may be used to endorse or promote
products derived from this software without specific prior written
permission.
THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
*/

import {
  RESAMPLER_1_2_COEFS, RESAMPLER_1_3_COEFS, RESAMPLER_1_4_COEFS, RESAMPLER_1_6_COEFS, RESAMPLER_2_3_COEFS,
  RESAMPLER_3_4_COEFS, RESAMPLER_FRAC_FIR_12, RESAMPLER_UP2_HQ_0, RESAMPLER_UP2_HQ_1,
} from './tables.js';
import { rshiftRound, sat16, smlabb, smlawb, smulbb, smulwb, smulww } from './macros.js';

const RESAMPLER_DOWN_ORDER_FIR0 = 18;
const RESAMPLER_DOWN_ORDER_FIR1 = 24;
const RESAMPLER_DOWN_ORDER_FIR2 = 36;
const RESAMPLER_ORDER_FIR_12 = 8;
const RESAMPLER_MAX_BATCH_SIZE_MS = 10;
const MAX_FIR_ORDER = 36;
const MAX_IIR_ORDER = 6;

const COPY = 0;
const UP2_HQ = 1;
const IIR_FIR = 2;
const DOWN_FIR = 3;

// Input delays of the decoder: rows 8, 12, 16 kHz in; columns 8, 12, 16, 24, 48, 96 kHz out
const DELAY_MATRIX_DEC = [
  [4, 0, 2, 0, 0, 0],
  [0, 9, 4, 7, 4, 4],
  [0, 3, 12, 7, 7, 7],
];

/** @param {number} R */
const rateID = (R) => Math.min(5, ((((R >> 12) - (R > 16000 ? 1 : 0)) >> (R > 24000 ? 1 : 0)) - 1));

/** silk_resampler_state_struct, decoder use */
export class Resampler {
  constructor() {
    this.sIIR = new Int32Array(MAX_IIR_ORDER);
    // sFIR is a union of int32[36] and int16[36] in libopus; a given
    // resampler function only ever uses one of them.
    this.sFIR32 = new Int32Array(MAX_FIR_ORDER);
    this.sFIR16 = new Int16Array(MAX_FIR_ORDER);
    this.delayBuf = new Int16Array(96);
    this.resamplerFunction = COPY;
    this.batchSize = 0;
    this.invRatioQ16 = 0;
    this.firOrder = 0;
    this.firFracs = 0;
    this.fsInKHz = 0;
    this.fsOutKHz = 0;
    this.inputDelay = 0;
    /** @type {Int16Array} */
    this.coefs = RESAMPLER_1_2_COEFS;
    // Scratch: 2 * batchSize + RESAMPLER_ORDER_FIR_12 (16 kHz in) or batchSize + FIR order
    this.buf16 = new Int16Array(2 * 16 * RESAMPLER_MAX_BATCH_SIZE_MS + RESAMPLER_ORDER_FIR_12);
    this.buf32 = new Int32Array(16 * RESAMPLER_MAX_BATCH_SIZE_MS + MAX_FIR_ORDER);
  }

  /** Clear the state (the memset of silk_resampler_init / silk_reset_decoder). */
  clear() {
    this.sIIR.fill(0);
    this.sFIR32.fill(0);
    this.sFIR16.fill(0);
    this.delayBuf.fill(0);
    this.resamplerFunction = COPY;
    this.batchSize = 0;
    this.invRatioQ16 = 0;
    this.firOrder = 0;
    this.firFracs = 0;
    this.fsInKHz = 0;
    this.fsOutKHz = 0;
    this.inputDelay = 0;
  }

  /**
   * memcpy of the whole state from another resampler.
   * @param {Resampler} o
   */
  copyFrom(o) {
    this.sIIR.set(o.sIIR);
    this.sFIR32.set(o.sFIR32);
    this.sFIR16.set(o.sFIR16);
    this.delayBuf.set(o.delayBuf);
    this.resamplerFunction = o.resamplerFunction;
    this.batchSize = o.batchSize;
    this.invRatioQ16 = o.invRatioQ16;
    this.firOrder = o.firOrder;
    this.firFracs = o.firFracs;
    this.fsInKHz = o.fsInKHz;
    this.fsOutKHz = o.fsOutKHz;
    this.inputDelay = o.inputDelay;
    this.coefs = o.coefs;
  }

  /**
   * silk_resampler_init (decoder)
   * @param {number} fsHzIn 8000, 12000 or 16000
   * @param {number} fsHzOut 8000, 12000, 16000, 24000 or 48000
   * @returns {number} 0, or -1 for an unsupported pair
   */
  init(fsHzIn, fsHzOut) {
    this.clear();
    if ((fsHzIn !== 8000 && fsHzIn !== 12000 && fsHzIn !== 16000) ||
      (fsHzOut !== 8000 && fsHzOut !== 12000 && fsHzOut !== 16000 && fsHzOut !== 24000 && fsHzOut !== 48000)) {
      return -1;
    }
    this.inputDelay = DELAY_MATRIX_DEC[rateID(fsHzIn)][rateID(fsHzOut)];
    return this.initAny(fsHzIn, fsHzOut);
  }

  /**
   * The rate-independent part of silk_resampler_init (the state is clear
   * and the pair checked by the caller).
   * @param {number} fsHzIn
   * @param {number} fsHzOut
   * @returns {number} 0, or -1 for an unsupported ratio
   */
  initAny(fsHzIn, fsHzOut) {
    this.fsInKHz = (fsHzIn / 1000) | 0;
    this.fsOutKHz = (fsHzOut / 1000) | 0;
    // Number of samples processed per batch
    this.batchSize = this.fsInKHz * RESAMPLER_MAX_BATCH_SIZE_MS;
    // Find resampler with the right sampling ratio
    let up2x = 0;
    if (fsHzOut > fsHzIn) {
      // Upsample
      if (fsHzOut === fsHzIn * 2) {
        // Fs_out : Fs_in = 2 : 1; special case: directly use 2x upsampler
        this.resamplerFunction = UP2_HQ;
      } else {
        // Default resampler
        this.resamplerFunction = IIR_FIR;
        up2x = 1;
      }
    } else if (fsHzOut < fsHzIn) {
      // Downsample
      this.resamplerFunction = DOWN_FIR;
      if (fsHzOut * 4 === fsHzIn * 3) {
        this.firFracs = 3;
        this.firOrder = RESAMPLER_DOWN_ORDER_FIR0;
        this.coefs = RESAMPLER_3_4_COEFS;
      } else if (fsHzOut * 3 === fsHzIn * 2) {
        this.firFracs = 2;
        this.firOrder = RESAMPLER_DOWN_ORDER_FIR0;
        this.coefs = RESAMPLER_2_3_COEFS;
      } else if (fsHzOut * 2 === fsHzIn) {
        this.firFracs = 1;
        this.firOrder = RESAMPLER_DOWN_ORDER_FIR1;
        this.coefs = RESAMPLER_1_2_COEFS;
      } else if (fsHzOut * 3 === fsHzIn) {
        this.firFracs = 1;
        this.firOrder = RESAMPLER_DOWN_ORDER_FIR2;
        this.coefs = RESAMPLER_1_3_COEFS;
      } else if (fsHzOut * 4 === fsHzIn) {
        this.firFracs = 1;
        this.firOrder = RESAMPLER_DOWN_ORDER_FIR2;
        this.coefs = RESAMPLER_1_4_COEFS;
      } else if (fsHzOut * 6 === fsHzIn) {
        this.firFracs = 1;
        this.firOrder = RESAMPLER_DOWN_ORDER_FIR2;
        this.coefs = RESAMPLER_1_6_COEFS;
      } else {
        return -1;
      }
    } else {
      // Input and output sampling rates are equal: copy
      this.resamplerFunction = COPY;
    }
    // Ratio of input/output samples
    this.invRatioQ16 = (((fsHzIn << (14 + up2x)) / fsHzOut) | 0) << 2;
    // Make sure the ratio is rounded up
    while (smulww(this.invRatioQ16, fsHzOut) < fsHzIn << up2x) this.invRatioQ16++;
    return 0;
  }

  /**
   * silk_resampler: resample inLen samples (inLen >= 1 ms of input).
   * @param {Int16Array} out @param {number} oo
   * @param {Int16Array} inp @param {number} io
   * @param {number} inLen
   */
  process(out, oo, inp, io, inLen) {
    // Need at least 1 ms of input data
    const nSamples = this.fsInKHz - this.inputDelay;
    const delayBuf = this.delayBuf;
    // Copy to delay buffer
    for (let k = 0; k < nSamples; k++) delayBuf[this.inputDelay + k] = inp[io + k];
    switch (this.resamplerFunction) {
      case UP2_HQ:
        up2HQ(this.sIIR, out, oo, delayBuf, 0, this.fsInKHz);
        up2HQ(this.sIIR, out, oo + this.fsOutKHz, inp, io + nSamples, inLen - this.fsInKHz);
        break;
      case IIR_FIR:
        this.iirFir(out, oo, delayBuf, 0, this.fsInKHz);
        this.iirFir(out, oo + this.fsOutKHz, inp, io + nSamples, inLen - this.fsInKHz);
        break;
      case DOWN_FIR:
        this.downFir(out, oo, delayBuf, 0, this.fsInKHz);
        this.downFir(out, oo + this.fsOutKHz, inp, io + nSamples, inLen - this.fsInKHz);
        break;
      default:
        for (let k = 0; k < this.fsInKHz; k++) out[oo + k] = delayBuf[k];
        for (let k = 0; k < inLen - this.fsInKHz; k++) out[oo + this.fsOutKHz + k] = inp[io + nSamples + k];
    }
    // Copy to delay buffer
    for (let k = 0; k < this.inputDelay; k++) delayBuf[k] = inp[io + inLen - this.inputDelay + k];
    return 0;
  }

  /**
   * silk_resampler_private_IIR_FIR: 2x upsampling, then FIR interpolation.
   * @param {Int16Array} out @param {number} oo
   * @param {Int16Array} inp @param {number} io
   * @param {number} inLen
   */
  iirFir(out, oo, inp, io, inLen) {
    const buf = this.buf16;
    // Copy buffered samples to start of buffer
    for (let k = 0; k < RESAMPLER_ORDER_FIR_12; k++) buf[k] = this.sFIR16[k];
    // Iterate over blocks of frameSizeIn input samples
    const indexIncrementQ16 = this.invRatioQ16;
    let nSamplesIn;
    for (;;) {
      nSamplesIn = Math.min(inLen, this.batchSize);
      // Upsample 2x
      up2HQ(this.sIIR, buf, RESAMPLER_ORDER_FIR_12, inp, io, nSamplesIn);
      const maxIndexQ16 = nSamplesIn << (16 + 1); // + 1 because 2x upsampling
      // silk_resampler_private_IIR_FIR_INTERPOL
      for (let indexQ16 = 0; indexQ16 < maxIndexQ16; indexQ16 += indexIncrementQ16) {
        const ti = smulwb(indexQ16 & 0xffff, 12);
        const p = indexQ16 >> 16;
        const t0 = ti * 4;
        const t1 = (11 - ti) * 4;
        let res = smulbb(buf[p], RESAMPLER_FRAC_FIR_12[t0]);
        res = smlabb(res, buf[p + 1], RESAMPLER_FRAC_FIR_12[t0 + 1]);
        res = smlabb(res, buf[p + 2], RESAMPLER_FRAC_FIR_12[t0 + 2]);
        res = smlabb(res, buf[p + 3], RESAMPLER_FRAC_FIR_12[t0 + 3]);
        res = smlabb(res, buf[p + 4], RESAMPLER_FRAC_FIR_12[t1 + 3]);
        res = smlabb(res, buf[p + 5], RESAMPLER_FRAC_FIR_12[t1 + 2]);
        res = smlabb(res, buf[p + 6], RESAMPLER_FRAC_FIR_12[t1 + 1]);
        res = smlabb(res, buf[p + 7], RESAMPLER_FRAC_FIR_12[t1]);
        out[oo++] = sat16(rshiftRound(res, 15));
      }
      io += nSamplesIn;
      inLen -= nSamplesIn;
      if (inLen > 0) {
        // More iterations to do; copy last part of filtered signal to beginning of buffer
        buf.copyWithin(0, nSamplesIn << 1, (nSamplesIn << 1) + RESAMPLER_ORDER_FIR_12);
      } else {
        break;
      }
    }
    // Copy last part of filtered signal to the state for the next call
    for (let k = 0; k < RESAMPLER_ORDER_FIR_12; k++) this.sFIR16[k] = buf[(nSamplesIn << 1) + k];
  }

  /**
   * silk_resampler_private_down_FIR: AR2 filter, then FIR interpolation.
   * @param {Int16Array} out @param {number} oo
   * @param {Int16Array} inp @param {number} io
   * @param {number} inLen
   */
  downFir(out, oo, inp, io, inLen) {
    const buf = this.buf32;
    const order = this.firOrder;
    const fracs = this.firFracs;
    const C = this.coefs;
    const S = this.sIIR;
    // Copy buffered samples to start of buffer
    for (let k = 0; k < order; k++) buf[k] = this.sFIR32[k];
    // Iterate over blocks of frameSizeIn input samples
    const indexIncrementQ16 = this.invRatioQ16;
    let nSamplesIn;
    for (;;) {
      nSamplesIn = Math.min(inLen, this.batchSize);
      // Second-order AR filter (output in Q8): silk_resampler_private_AR2
      for (let k = 0; k < nSamplesIn; k++) {
        let out32 = (S[0] + (inp[io + k] << 8)) | 0;
        buf[order + k] = out32;
        out32 <<= 2;
        S[0] = smlawb(S[1], out32, C[0]);
        S[1] = smulwb(out32, C[1]);
      }
      const maxIndexQ16 = nSamplesIn << 16;
      // Interpolate filtered signal: silk_resampler_private_down_FIR_INTERPOL
      // (the FIR coefficients start at Coefs[2])
      if (order === RESAMPLER_DOWN_ORDER_FIR0) {
        for (let indexQ16 = 0; indexQ16 < maxIndexQ16; indexQ16 += indexIncrementQ16) {
          // Integer part gives pointer to buffered input
          const p = indexQ16 >> 16;
          // Fractional part gives interpolation coefficients
          const ind = smulwb(indexQ16 & 0xffff, fracs);
          // Inner product
          let ip = 2 + (RESAMPLER_DOWN_ORDER_FIR0 / 2) * ind;
          let res = smulwb(buf[p], C[ip]);
          for (let j = 1; j < 9; j++) res = smlawb(res, buf[p + j], C[ip + j]);
          ip = 2 + (RESAMPLER_DOWN_ORDER_FIR0 / 2) * (fracs - 1 - ind);
          for (let j = 0; j < 9; j++) res = smlawb(res, buf[p + 17 - j], C[ip + j]);
          // Scale down, saturate and store in output array
          out[oo++] = sat16(rshiftRound(res, 6));
        }
      } else {
        const half = order >> 1;
        for (let indexQ16 = 0; indexQ16 < maxIndexQ16; indexQ16 += indexIncrementQ16) {
          // Integer part gives pointer to buffered input
          const p = indexQ16 >> 16;
          // Inner product
          let res = smulwb((buf[p] + buf[p + order - 1]) | 0, C[2]);
          for (let j = 1; j < half; j++) res = smlawb(res, (buf[p + j] + buf[p + order - 1 - j]) | 0, C[2 + j]);
          // Scale down, saturate and store in output array
          out[oo++] = sat16(rshiftRound(res, 6));
        }
      }
      io += nSamplesIn;
      inLen -= nSamplesIn;
      if (inLen > 1) {
        // More iterations to do; copy last part of filtered signal to beginning of buffer
        buf.copyWithin(0, nSamplesIn, nSamplesIn + order);
      } else {
        break;
      }
    }
    // Copy last part of filtered signal to the state for the next call
    for (let k = 0; k < order; k++) this.sFIR32[k] = buf[nSamplesIn + k];
  }
}

/**
 * silk_resampler_private_up2_HQ: 2x upsampling by two all-pass chains.
 * @param {Int32Array} S state [6]
 * @param {Int16Array} out @param {number} oo
 * @param {Int16Array} inp @param {number} io
 * @param {number} len input samples
 */
function up2HQ(S, out, oo, inp, io, len) {
  const a0 = RESAMPLER_UP2_HQ_0[0], a1 = RESAMPLER_UP2_HQ_0[1], a2 = RESAMPLER_UP2_HQ_0[2];
  const b0 = RESAMPLER_UP2_HQ_1[0], b1 = RESAMPLER_UP2_HQ_1[1], b2 = RESAMPLER_UP2_HQ_1[2];
  // Internal variables and state are in Q10 format
  for (let k = 0; k < len; k++) {
    // Convert to Q10
    const in32 = inp[io + k] << 10;
    // First all-pass section for even output sample
    let Y = (in32 - S[0]) | 0;
    let X = smulwb(Y, a0);
    let out1 = (S[0] + X) | 0;
    S[0] = (in32 + X) | 0;
    // Second all-pass section for even output sample
    Y = (out1 - S[1]) | 0;
    X = smulwb(Y, a1);
    let out2 = (S[1] + X) | 0;
    S[1] = (out1 + X) | 0;
    // Third all-pass section for even output sample
    Y = (out2 - S[2]) | 0;
    X = smlawb(Y, Y, a2);
    out1 = (S[2] + X) | 0;
    S[2] = (out2 + X) | 0;
    // Apply gain in Q15, convert back to int16 and store to output
    out[oo + 2 * k] = sat16(rshiftRound(out1, 10));
    // First all-pass section for odd output sample
    Y = (in32 - S[3]) | 0;
    X = smulwb(Y, b0);
    out1 = (S[3] + X) | 0;
    S[3] = (in32 + X) | 0;
    // Second all-pass section for odd output sample
    Y = (out1 - S[4]) | 0;
    X = smulwb(Y, b1);
    out2 = (S[4] + X) | 0;
    S[4] = (out1 + X) | 0;
    // Third all-pass section for odd output sample
    Y = (out2 - S[5]) | 0;
    X = smlawb(Y, Y, b2);
    out1 = (S[5] + X) | 0;
    S[5] = (out2 + X) | 0;
    // Apply gain in Q15, convert back to int16 and store to output
    out[oo + 2 * k + 1] = sat16(rshiftRound(out1, 10));
  }
}
