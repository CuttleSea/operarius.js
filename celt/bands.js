// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Band decoding.
// Ported from libopus 1.6.1 (celt/bands.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2009 Xiph.Org Foundation
   Copyright (c) 2008-2009 Gregory Maxwell
   Written by Jean-Marc Valin and Gregory Maxwell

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

// Band decoding (RFC 6716 §4.3.4): the recursive band split with theta
// coding, PVQ, time-frequency changes (Haar), folding, stereo (mid/side,
// intensity, dual), anti-collapse, and denormalisation to MDCT coefficients.
//
// C pointers into the coefficient buffers become (array, offset) pairs; a
// null array stands for a NULL pointer.

import { BITRES } from '../core/entcode.js';
import { CACHE_BITS, CACHE_INDEX, EBANDS, E_MEANS, LOGN, MODE } from './tables.js';
import { bitexactCos, bitexactLog2tan, celtExp2, celtLcgRand, celtSudiv, celtUdiv, fracMul16, isqrt32 } from './mathops.js';
import { bits2pulses, getPulses, pulses2bits } from './rate.js';
import { SPREAD_AGGRESSIVE, algUnquant, renormaliseVector } from './vq.js';
import { celtInnerProd } from './pitch.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */

const f = Math.fround;
const NB_EBANDS = MODE.nbEBands;
const QTHETA_OFFSET = 4;
const QTHETA_OFFSET_TWOPHASE = 16;
const SQRT1_2 = f(0.70710678);
const FOLD_NOISE = f(1.0 / 256);

const ORDERY_TABLE = new Int32Array([
  1, 0,
  3, 0, 2, 1,
  7, 0, 4, 3, 6, 1, 5, 2,
  15, 0, 8, 7, 12, 3, 11, 4, 14, 1, 9, 6, 13, 2, 10, 5,
]);
const BIT_INTERLEAVE_TABLE = new Uint8Array([0, 1, 1, 1, 2, 3, 3, 3, 2, 3, 3, 3, 2, 3, 3, 3]);
const BIT_DEINTERLEAVE_TABLE = new Uint8Array([
  0x00, 0x03, 0x0C, 0x0F, 0x30, 0x33, 0x3C, 0x3F,
  0xC0, 0xC3, 0xCC, 0xCF, 0xF0, 0xF3, 0xFC, 0xFF,
]);
const EXP2_TABLE8 = new Int16Array([16384, 17866, 19483, 21247, 23170, 25267, 27554, 30048]);

/** The largest band, in coefficients (8 short blocks of band 20). */
const MAX_BAND = 8 * (100 - 78);

/**
 * Decoder state shared by the band functions (struct band_ctx), plus their
 * scratch buffers.
 */
export class BandCtx {
  constructor() {
    /** @type {EcDec | null} */
    this.ec = null;
    this.i = 0;
    this.intensity = 0;
    this.spread = 0;
    this.tfChange = 0;
    this.remainingBits = 0;
    this.seed = 0;
    this.disableInv = 0;
    this.avoidSplitNoise = 0;
    // split_ctx results of computeTheta
    this.inv = 0;
    this.imid = 0;
    this.iside = 0;
    this.delta = 0;
    this.itheta = 0;
    this.qalloc = 0;
    // in/out values of the C pointer arguments b and fill
    this.b = 0;
    this.fill = 0;
    this.tmp = new Float32Array(MAX_BAND);
    this.iy = new Int32Array(MAX_BAND);
  }
}

/**
 * deinterleave_hadamard
 * @param {{ tmp: Float32Array }} ctx scratch holder
 * @param {Float32Array} X @param {number} xo
 * @param {number} N0
 * @param {number} stride
 * @param {number} hadamard
 */
export function deinterleaveHadamard(ctx, X, xo, N0, stride, hadamard) {
  const N = N0 * stride;
  const tmp = ctx.tmp;
  if (hadamard) {
    const ordery = stride - 2;
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < N0; j++) tmp[ORDERY_TABLE[ordery + i] * N0 + j] = X[xo + j * stride + i];
    }
  } else {
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < N0; j++) tmp[i * N0 + j] = X[xo + j * stride + i];
    }
  }
  for (let j = 0; j < N; j++) X[xo + j] = tmp[j];
}

/**
 * interleave_hadamard
 * @param {{ tmp: Float32Array }} ctx scratch holder
 * @param {Float32Array} X @param {number} xo
 * @param {number} N0
 * @param {number} stride
 * @param {number} hadamard
 */
export function interleaveHadamard(ctx, X, xo, N0, stride, hadamard) {
  const N = N0 * stride;
  const tmp = ctx.tmp;
  if (hadamard) {
    const ordery = stride - 2;
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < N0; j++) tmp[j * stride + i] = X[xo + ORDERY_TABLE[ordery + i] * N0 + j];
    }
  } else {
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < N0; j++) tmp[j * stride + i] = X[xo + i * N0 + j];
    }
  }
  for (let j = 0; j < N; j++) X[xo + j] = tmp[j];
}

/**
 * haar1
 * @param {Float32Array} X @param {number} xo
 * @param {number} N0
 * @param {number} stride
 */
export function haar1(X, xo, N0, stride) {
  N0 >>= 1;
  for (let i = 0; i < stride; i++) {
    for (let j = 0; j < N0; j++) {
      const a = xo + stride * 2 * j + i;
      const b = xo + stride * (2 * j + 1) + i;
      const tmp1 = f(SQRT1_2 * X[a]);
      const tmp2 = f(SQRT1_2 * X[b]);
      X[a] = f(tmp1 + tmp2);
      X[b] = f(tmp1 - tmp2);
    }
  }
}

/**
 * compute_qn: the resolution of the split angle theta.
 * @param {number} N
 * @param {number} b
 * @param {number} offset
 * @param {number} pulseCap
 * @param {number} stereo
 */
export function computeQn(N, b, offset, pulseCap, stereo) {
  let N2 = 2 * N - 1;
  if (stereo && N === 2) N2--;
  // The upper limit ensures that in a stereo split with itheta==16384, we'll
  // always have enough bits left over to code at least one pulse in the
  // side; otherwise it would collapse, since it doesn't get folded.
  let qb = celtSudiv(b + N2 * offset, N2);
  qb = Math.min(b - pulseCap - (4 << BITRES), qb);
  qb = Math.min(8 << BITRES, qb);
  let qn;
  if (qb < (1 << BITRES >> 1)) {
    qn = 1;
  } else {
    qn = EXP2_TABLE8[qb & 0x7] >> (14 - (qb >> BITRES));
    qn = ((qn + 1) >> 1) << 1;
  }
  return qn;
}

/**
 * compute_theta (decoder): reads the split angle; ctx.b and ctx.fill are
 * updated, the split parameters are left in ctx.
 * @param {BandCtx} ctx
 * @param {number} N
 * @param {number} B
 * @param {number} B0
 * @param {number} LM
 * @param {number} stereo
 */
function computeTheta(ctx, N, B, B0, LM, stereo) {
  const ec = /** @type {EcDec} */ (ctx.ec);
  const i = ctx.i;
  let itheta = 0;
  let inv = 0;
  let imid, iside, delta;
  // Decide on the resolution to give to the split parameter theta
  const pulseCap = LOGN[i] + LM * (1 << BITRES);
  const offset = (pulseCap >> 1) - (stereo && N === 2 ? QTHETA_OFFSET_TWOPHASE : QTHETA_OFFSET);
  let qn = computeQn(N, ctx.b, offset, pulseCap, stereo);
  if (stereo && i >= ctx.intensity) qn = 1;
  const tell = ec.tellFrac();
  if (qn !== 1) {
    // Entropy coding of the angle. We use a uniform pdf for the
    // time split, a step for stereo, and a triangular one for the rest.
    if (stereo && N > 2) {
      const p0 = 3;
      let x = itheta;
      const x0 = qn >> 1;
      const ft = p0 * (x0 + 1) + x0;
      const fs = ec.decode(ft);
      if (fs < (x0 + 1) * p0) x = (fs / p0) | 0;
      else x = x0 + 1 + (fs - (x0 + 1) * p0);
      ec.update(x <= x0 ? p0 * x : (x - 1 - x0) + (x0 + 1) * p0, x <= x0 ? p0 * (x + 1) : (x - x0) + (x0 + 1) * p0, ft);
      itheta = x;
    } else if (B0 > 1 || stereo) {
      // Uniform pdf
      itheta = ec.uint(qn + 1);
    } else {
      let fs = 1, fl = 0;
      const ft = ((qn >> 1) + 1) * ((qn >> 1) + 1);
      // Triangular pdf
      const fm = ec.decode(ft);
      if (fm < (((qn >> 1) * ((qn >> 1) + 1)) >> 1)) {
        itheta = (isqrt32(8 * fm + 1) - 1) >> 1;
        fs = itheta + 1;
        fl = (itheta * (itheta + 1)) >> 1;
      } else {
        itheta = (2 * (qn + 1) - isqrt32(8 * (ft - fm - 1) + 1)) >> 1;
        fs = qn + 1 - itheta;
        fl = ft - (((qn + 1 - itheta) * (qn + 2 - itheta)) >> 1);
      }
      ec.update(fl, fl + fs, ft);
    }
    itheta = celtUdiv(itheta * 16384, qn);
  } else if (stereo) {
    if (ctx.b > 2 << BITRES && ctx.remainingBits > 2 << BITRES) inv = ec.bitLogp(2);
    else inv = 0;
    // inv flag override to avoid problems with downmixing.
    if (ctx.disableInv) inv = 0;
    itheta = 0;
  }
  const qalloc = ec.tellFrac() - tell;
  ctx.b -= qalloc;
  if (itheta === 0) {
    imid = 32767;
    iside = 0;
    ctx.fill &= (1 << B) - 1;
    delta = -16384;
  } else if (itheta === 16384) {
    imid = 0;
    iside = 32767;
    ctx.fill &= ((1 << B) - 1) << B;
    delta = 16384;
  } else {
    imid = bitexactCos(itheta);
    iside = bitexactCos(16384 - itheta);
    // This is the mid vs side allocation that minimizes squared error
    // in that band.
    delta = fracMul16((N - 1) << 7, bitexactLog2tan(iside, imid));
  }
  ctx.inv = inv;
  ctx.imid = imid;
  ctx.iside = iside;
  ctx.delta = delta;
  ctx.itheta = itheta;
  ctx.qalloc = qalloc;
}

/**
 * quant_band_n1: a band of one coefficient per channel (only a sign).
 * @param {BandCtx} ctx
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array | null} Y @param {number} yo
 * @param {Float32Array | null} lowbandOut @param {number} lo
 */
function quantBandN1(ctx, X, xo, Y, yo, lowbandOut, lo) {
  const stereo = Y !== null;
  let x = X, o = xo;
  let c = 0;
  do {
    let sign = 0;
    if (ctx.remainingBits >= 1 << BITRES) {
      sign = /** @type {EcDec} */ (ctx.ec).bits(1);
      ctx.remainingBits -= 1 << BITRES;
    }
    x[o] = sign ? -1 : 1;
    if (Y) { x = Y; o = yo; }
  } while (++c < 1 + (stereo ? 1 : 0));
  if (lowbandOut) lowbandOut[lo] = X[xo];
  return 1;
}

/**
 * quant_partition (decoder): a mono partition, split recursively in two
 * while it has more bits than one PVQ codebook can use.
 * @param {BandCtx} ctx
 * @param {Float32Array} X @param {number} xo
 * @param {number} N
 * @param {number} b
 * @param {number} B
 * @param {Float32Array | null} lowband @param {number} lbo
 * @param {number} LM
 * @param {number} gain
 * @param {number} fill
 * @returns {number} collapse mask
 */
function quantPartition(ctx, X, xo, N, b, B, lowband, lbo, LM, gain, fill) {
  const B0 = B;
  let cm = 0;
  const i = ctx.i;
  // If we need 1.5 more bit than we can produce, split the band in two.
  const cache = CACHE_INDEX[(LM + 1) * NB_EBANDS + i];
  if (LM !== -1 && b > CACHE_BITS[cache + CACHE_BITS[cache]] + 12 && N > 2) {
    N >>= 1;
    const yo = xo + N;
    LM -= 1;
    if (B === 1) fill = (fill & 1) | (fill << 1);
    B = (B + 1) >> 1;
    ctx.b = b;
    ctx.fill = fill;
    computeTheta(ctx, N, B, B0, LM, 0);
    b = ctx.b;
    fill = ctx.fill;
    const imid = ctx.imid;
    const iside = ctx.iside;
    let delta = ctx.delta;
    const itheta = ctx.itheta;
    const qalloc = ctx.qalloc;
    const mid = f((1 / 32768) * imid);
    const side = f((1 / 32768) * iside);
    // Give more bits to low-energy MDCTs than they would otherwise deserve
    if (B0 > 1 && (itheta & 0x3fff)) {
      if (itheta > 8192) {
        // Rough approximation for pre-echo masking
        delta -= delta >> (4 - LM);
      } else {
        // Corresponds to a forward-masking slope of 1.5 dB per 10 ms
        delta = Math.min(0, delta + ((N << BITRES) >> (5 - LM)));
      }
    }
    let mbits = Math.max(0, Math.min(b, ((b - delta) / 2) | 0));
    let sbits = b - mbits;
    ctx.remainingBits -= qalloc;
    const nextLowband2 = lowband ? lbo + N : 0; // >32-bit split case
    let rebalance = ctx.remainingBits;
    if (mbits >= sbits) {
      cm = quantPartition(ctx, X, xo, N, mbits, B, lowband, lbo, LM, f(gain * mid), fill);
      rebalance = mbits - (rebalance - ctx.remainingBits);
      if (rebalance > 3 << BITRES && itheta !== 0) sbits += rebalance - (3 << BITRES);
      cm |= quantPartition(ctx, X, yo, N, sbits, B, lowband, nextLowband2, LM, f(gain * side), fill >> B) << (B0 >> 1);
    } else {
      cm = quantPartition(ctx, X, yo, N, sbits, B, lowband, nextLowband2, LM, f(gain * side), fill >> B) << (B0 >> 1);
      rebalance = sbits - (rebalance - ctx.remainingBits);
      if (rebalance > 3 << BITRES && itheta !== 16384) mbits += rebalance - (3 << BITRES);
      cm |= quantPartition(ctx, X, xo, N, mbits, B, lowband, lbo, LM, f(gain * mid), fill);
    }
  } else {
    // This is the basic no-split case
    let q = bits2pulses(i, LM, b);
    let currBits = pulses2bits(i, LM, q);
    ctx.remainingBits -= currBits;
    // Ensures we can never bust the budget
    while (ctx.remainingBits < 0 && q > 0) {
      ctx.remainingBits += currBits;
      q--;
      currBits = pulses2bits(i, LM, q);
      ctx.remainingBits -= currBits;
    }
    if (q !== 0) {
      const K = getPulses(q);
      // Finally do the actual quantization
      cm = algUnquant(X, xo, N, K, ctx.spread, B, /** @type {EcDec} */ (ctx.ec), gain, ctx.iy);
    } else {
      // If there's no pulse, fill the band anyway
      const cmMask = ((1 << B) - 1) >>> 0;
      fill &= cmMask;
      if (!fill) {
        X.fill(0, xo, xo + N);
      } else {
        if (lowband === null) {
          // Noise
          for (let j = 0; j < N; j++) {
            ctx.seed = celtLcgRand(ctx.seed);
            X[xo + j] = (ctx.seed | 0) >> 20;
          }
          cm = cmMask;
        } else {
          // Folded spectrum
          for (let j = 0; j < N; j++) {
            ctx.seed = celtLcgRand(ctx.seed);
            // About 48 dB below the "normal" folding level
            const tmp = ctx.seed & 0x8000 ? FOLD_NOISE : -FOLD_NOISE;
            X[xo + j] = f(lowband[lbo + j] + tmp);
          }
          cm = fill;
        }
        renormaliseVector(X, xo, N, gain);
      }
    }
  }
  return cm;
}

/**
 * quant_band (decoder): a mono band, with the time-frequency changes.
 * @param {BandCtx} ctx
 * @param {Float32Array} X @param {number} xo
 * @param {number} N
 * @param {number} b
 * @param {number} B
 * @param {Float32Array | null} lowband @param {number} lbo
 * @param {number} LM
 * @param {Float32Array | null} lowbandOut @param {number} loo
 * @param {number} gain
 * @param {Float32Array | null} lowbandScratch @param {number} lso
 * @param {number} fill
 * @returns {number} collapse mask
 */
function quantBand(ctx, X, xo, N, b, B, lowband, lbo, LM, lowbandOut, loo, gain, lowbandScratch, lso, fill) {
  const N0 = N;
  let NB = N;
  let B0 = B;
  let timeDivide = 0;
  let recombine = 0;
  const longBlocks = B0 === 1 ? 1 : 0;
  let cm = 0;
  let tfChange = ctx.tfChange;
  NB = celtUdiv(NB, B);
  // Special case for one sample
  if (N === 1) return quantBandN1(ctx, X, xo, null, 0, lowbandOut, loo);
  if (tfChange > 0) recombine = tfChange;
  // Band recombining to increase frequency resolution
  if (lowbandScratch && lowband && (recombine || ((NB & 1) === 0 && tfChange < 0) || B0 > 1)) {
    copy(lowband, lbo, lowbandScratch, lso, N);
    lowband = lowbandScratch;
    lbo = lso;
  }
  for (let k = 0; k < recombine; k++) {
    if (lowband) haar1(lowband, lbo, N >> k, 1 << k);
    fill = BIT_INTERLEAVE_TABLE[fill & 0xF] | (BIT_INTERLEAVE_TABLE[fill >> 4] << 2);
  }
  B >>= recombine;
  NB <<= recombine;
  // Increasing the time resolution
  while ((NB & 1) === 0 && tfChange < 0) {
    if (lowband) haar1(lowband, lbo, NB, B);
    fill |= fill << B;
    B <<= 1;
    NB >>= 1;
    timeDivide++;
    tfChange++;
  }
  B0 = B;
  const NB0 = NB;
  // Reorganize the samples in time order instead of frequency order
  if (B0 > 1 && lowband) deinterleaveHadamard(ctx, lowband, lbo, NB >> recombine, B0 << recombine, longBlocks);
  cm = quantPartition(ctx, X, xo, N, b, B, lowband, lbo, LM, gain, fill);
  // Undo the sample reorganization going from time order to frequency order
  if (B0 > 1) interleaveHadamard(ctx, X, xo, NB >> recombine, B0 << recombine, longBlocks);
  // Undo time-freq changes that we did earlier
  NB = NB0;
  B = B0;
  for (let k = 0; k < timeDivide; k++) {
    B >>= 1;
    NB <<= 1;
    cm |= cm >>> B;
    haar1(X, xo, NB, B);
  }
  for (let k = 0; k < recombine; k++) {
    cm = BIT_DEINTERLEAVE_TABLE[cm];
    haar1(X, xo, N0 >> k, 1 << k);
  }
  B <<= recombine;
  // Scale output for later folding
  if (lowbandOut) {
    const n = f(Math.sqrt(N0));
    for (let j = 0; j < N0; j++) lowbandOut[loo + j] = f(n * X[xo + j]);
  }
  cm &= (1 << B) - 1;
  return cm;
}

/**
 * @param {Float32Array} src @param {number} so
 * @param {Float32Array} dst @param {number} d
 * @param {number} n
 */
function copy(src, so, dst, d, n) {
  if (src === dst) dst.copyWithin(d, so, so + n);
  else for (let j = 0; j < n; j++) dst[d + j] = src[so + j];
}

const MIN_STEREO_ENERGY = f(1e-10);
const STEREO_MERGE_FLOOR = f(6e-4);

/**
 * stereo_merge: mid/side back to left/right.
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array} Y @param {number} yo
 * @param {number} mid
 * @param {number} N
 */
export function stereoMerge(X, xo, Y, yo, mid, N) {
  // Compute the norm of X+Y and X-Y as |X|^2 + |Y|^2 +/- sum(xy)
  let xp = celtInnerProd(Y, yo, X, xo, N);
  const side = celtInnerProd(Y, yo, Y, yo, N);
  // Compensating for the mid normalization
  xp = f(mid * xp);
  // mid and side are in Q15, not Q14 like X and Y
  const mm = f(mid * mid);
  const El = f(f(mm + side) - f(2 * xp));
  const Er = f(f(mm + side) + f(2 * xp));
  if (Er < STEREO_MERGE_FLOOR || El < STEREO_MERGE_FLOOR) {
    copy(X, xo, Y, yo, N);
    return;
  }
  const lgain = f(1 / f(Math.sqrt(El)));
  const rgain = f(1 / f(Math.sqrt(Er)));
  for (let j = 0; j < N; j++) {
    // Apply mid scaling (side is already scaled)
    const l = f(mid * X[xo + j]);
    const r = Y[yo + j];
    X[xo + j] = f(lgain * f(l - r));
    Y[yo + j] = f(rgain * f(l + r));
  }
}

/**
 * quant_band_stereo (decoder)
 * @param {BandCtx} ctx
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array} Y @param {number} yo
 * @param {number} N
 * @param {number} b
 * @param {number} B
 * @param {Float32Array | null} lowband @param {number} lbo
 * @param {number} LM
 * @param {Float32Array | null} lowbandOut @param {number} loo
 * @param {Float32Array | null} lowbandScratch @param {number} lso
 * @param {number} fill
 */
function quantBandStereo(ctx, X, xo, Y, yo, N, b, B, lowband, lbo, LM, lowbandOut, loo, lowbandScratch, lso, fill) {
  let cm = 0;
  // Special case for one sample
  if (N === 1) return quantBandN1(ctx, X, xo, Y, yo, lowbandOut, loo);
  const origFill = fill;
  ctx.b = b;
  ctx.fill = fill;
  computeTheta(ctx, N, B, B, LM, 1);
  b = ctx.b;
  fill = ctx.fill;
  const inv = ctx.inv;
  const imid = ctx.imid;
  const iside = ctx.iside;
  const delta = ctx.delta;
  const itheta = ctx.itheta;
  const qalloc = ctx.qalloc;
  const mid = f((1 / 32768) * imid);
  const side = f((1 / 32768) * iside);
  // This is a special case for N=2 that only works for stereo and takes
  // advantage of the fact that mid and side are orthogonal to encode
  // the side with just one bit.
  if (N === 2) {
    let sign = 0;
    let mbits = b;
    let sbits = 0;
    // Only need one bit for the side.
    if (itheta !== 0 && itheta !== 16384) sbits = 1 << BITRES;
    mbits -= sbits;
    const c = itheta > 8192;
    ctx.remainingBits -= qalloc + sbits;
    const x2 = c ? Y : X, x2o = c ? yo : xo;
    const y2 = c ? X : Y, y2o = c ? xo : yo;
    if (sbits) sign = /** @type {EcDec} */ (ctx.ec).bits(1);
    sign = 1 - 2 * sign;
    // We use orig_fill here because we want to fold the side, but if
    // itheta==16384, we'll have cleared the low bits of fill.
    cm = quantBand(ctx, x2, x2o, N, mbits, B, lowband, lbo, LM, lowbandOut, loo, 1, lowbandScratch, lso, origFill);
    // We don't split N=2 bands, so cm is either 1 or 0 (for a fold-collapse),
    // and there's no need to worry about mixing with the other channel.
    y2[y2o] = -sign * x2[x2o + 1];
    y2[y2o + 1] = sign * x2[x2o];
    X[xo] = f(mid * X[xo]);
    X[xo + 1] = f(mid * X[xo + 1]);
    Y[yo] = f(side * Y[yo]);
    Y[yo + 1] = f(side * Y[yo + 1]);
    let tmp = X[xo];
    X[xo] = f(tmp - Y[yo]);
    Y[yo] = f(tmp + Y[yo]);
    tmp = X[xo + 1];
    X[xo + 1] = f(tmp - Y[yo + 1]);
    Y[yo + 1] = f(tmp + Y[yo + 1]);
  } else {
    // "Normal" split code
    let mbits = Math.max(0, Math.min(b, ((b - delta) / 2) | 0));
    let sbits = b - mbits;
    ctx.remainingBits -= qalloc;
    let rebalance = ctx.remainingBits;
    if (mbits >= sbits) {
      // In stereo mode, we do not apply a scaling to the mid because we need the normalized
      // mid for folding later.
      cm = quantBand(ctx, X, xo, N, mbits, B, lowband, lbo, LM, lowbandOut, loo, 1, lowbandScratch, lso, fill);
      rebalance = mbits - (rebalance - ctx.remainingBits);
      if (rebalance > 3 << BITRES && itheta !== 0) sbits += rebalance - (3 << BITRES);
      // For a stereo split, the high bits of fill are always zero, so no
      // folding will be done to the side.
      cm |= quantBand(ctx, Y, yo, N, sbits, B, null, 0, LM, null, 0, side, null, 0, fill >> B);
    } else {
      // For a stereo split, the high bits of fill are always zero, so no
      // folding will be done to the side.
      cm = quantBand(ctx, Y, yo, N, sbits, B, null, 0, LM, null, 0, side, null, 0, fill >> B);
      rebalance = sbits - (rebalance - ctx.remainingBits);
      if (rebalance > 3 << BITRES && itheta !== 16384) mbits += rebalance - (3 << BITRES);
      // In stereo mode, we do not apply a scaling to the mid because we need the normalized
      // mid for folding later.
      cm |= quantBand(ctx, X, xo, N, mbits, B, lowband, lbo, LM, lowbandOut, loo, 1, lowbandScratch, lso, fill);
    }
  }
  if (N !== 2) stereoMerge(X, xo, Y, yo, mid, N);
  if (inv) {
    for (let j = 0; j < N; j++) Y[yo + j] = -Y[yo + j];
  }
  return cm;
}

/**
 * special_hybrid_folding: duplicate enough of the first band's folding data
 * to fold the second band (copies nothing in CELT-only mode).
 * @param {Float32Array} norm
 * @param {number} norm2 offset of the second channel's norm
 * @param {number} start
 * @param {number} M
 * @param {number} dualStereo
 */
function specialHybridFolding(norm, norm2, start, M, dualStereo) {
  const n1 = M * (EBANDS[start + 1] - EBANDS[start]);
  const n2 = M * (EBANDS[start + 2] - EBANDS[start + 1]);
  if (n2 > n1) {
    norm.copyWithin(n1, 2 * n1 - n2, n1);
    if (dualStereo) norm.copyWithin(norm2 + n1, norm2 + 2 * n1 - n2, norm2 + n1);
  }
}

/** Scratch buffers of quantAllBands. */
export class QuantScratch {
  constructor() {
    this.ctx = new BandCtx();
    /** norm for the folding: two channels of M*eBands[nbEBands-1] */
    this.norm = new Float32Array(2 * 8 * EBANDS[NB_EBANDS - 1]);
  }
}

/**
 * quant_all_bands (decoder): decode the normalised spectrum of every band.
 * X holds channel 0 at 0 and channel 1 at N (= M * 120) when C == 2.
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} X
 * @param {number} C
 * @param {Uint8Array} collapseMasks
 * @param {Int32Array} pulses
 * @param {number} shortBlocks
 * @param {number} spread
 * @param {number} dualStereo
 * @param {number} intensity
 * @param {Int32Array} tfRes
 * @param {number} totalBits
 * @param {number} balance
 * @param {EcDec} ec
 * @param {number} LM
 * @param {number} codedBands
 * @param {number} seed
 * @param {number} disableInv
 * @param {QuantScratch} s
 * @returns {number} the updated seed
 */
export function quantAllBands(start, end, X, C, collapseMasks, pulses, shortBlocks, spread, dualStereo, intensity,
  tfRes, totalBits, balance, ec, LM, codedBands, seed, disableInv, s) {
  const M = 1 << LM;
  const B = shortBlocks ? M : 1;
  const Noff = M * MODE.shortMdctSize;
  const normOffset = M * EBANDS[start];
  const norm = s.norm;
  const norm2 = M * EBANDS[NB_EBANDS - 1] - normOffset;
  // For decoding, we can use the last band as scratch space because we don't need that
  // scratch space for the last band and we don't care about the data there until we're
  // decoding the last band.
  /** @type {Float32Array | null} */
  let lowbandScratch = X;
  const lso = M * EBANDS[MODE.effEBands - 1];
  let lowbandOffset = 0;
  let updateLowband = 1;
  const ctx = s.ctx;
  ctx.ec = ec;
  ctx.intensity = intensity;
  ctx.seed = seed;
  ctx.spread = spread;
  ctx.disableInv = disableInv;
  // Avoid injecting noise in the first band on transients.
  ctx.avoidSplitNoise = B > 1 ? 1 : 0;
  for (let i = start; i < end; i++) {
    let effectiveLowband = -1;
    let xCm, yCm;
    ctx.i = i;
    const last = i === end - 1;
    /** @type {Float32Array} */
    let Xa = X;
    let xo = M * EBANDS[i];
    /** @type {Float32Array | null} */
    let Ya = C === 2 ? X : null;
    let yo = Noff + M * EBANDS[i];
    const N = M * EBANDS[i + 1] - M * EBANDS[i];
    const tell = ec.tellFrac();
    // Compute how many bits we want to allocate to this band
    if (i !== start) balance -= tell;
    const remainingBits = totalBits - tell - 1;
    ctx.remainingBits = remainingBits;
    let b;
    if (i <= codedBands - 1) {
      const currBalance = celtSudiv(balance, Math.min(3, codedBands - i));
      b = Math.max(0, Math.min(16383, Math.min(remainingBits + 1, pulses[i] + currBalance)));
    } else {
      b = 0;
    }
    if ((M * EBANDS[i] - N >= M * EBANDS[start] || i === start + 1) && (updateLowband || lowbandOffset === 0)) lowbandOffset = i;
    if (i === start + 1) specialHybridFolding(norm, norm2, start, M, dualStereo);
    const tfChange = tfRes[i];
    ctx.tfChange = tfChange;
    if (i >= MODE.effEBands) {
      Xa = norm;
      xo = 0;
      if (Ya) { Ya = norm; yo = 0; }
      lowbandScratch = null;
    }
    if (last) lowbandScratch = null;
    // Get a conservative estimate of the collapse_mask's for the bands we're
    // going to be folding from.
    if (lowbandOffset !== 0 && (spread !== SPREAD_AGGRESSIVE || B > 1 || tfChange < 0)) {
      // This ensures we never repeat spectral content within one band
      effectiveLowband = Math.max(0, M * EBANDS[lowbandOffset] - normOffset - N);
      let foldStart = lowbandOffset;
      while (M * EBANDS[--foldStart] > effectiveLowband + normOffset);
      let foldEnd = lowbandOffset - 1;
      while (++foldEnd < i && M * EBANDS[foldEnd] < effectiveLowband + normOffset + N);
      xCm = yCm = 0;
      let foldI = foldStart;
      do {
        xCm |= collapseMasks[foldI * C + 0];
        yCm |= collapseMasks[foldI * C + C - 1];
      } while (++foldI < foldEnd);
    } else {
      // Otherwise, we'll be using the LCG to fold, so all blocks will (almost
      // always) be non-zero.
      xCm = yCm = (1 << B) - 1;
    }
    if (dualStereo && i === intensity) {
      // Switch off dual stereo to do intensity.
      dualStereo = 0;
      for (let j = 0; j < M * EBANDS[i] - normOffset; j++) norm[j] = f(0.5 * f(norm[j] + norm[norm2 + j]));
    }
    const lb = effectiveLowband !== -1;
    const lso2 = lowbandScratch ? lso : 0;
    if (dualStereo) {
      xCm = quantBand(ctx, Xa, xo, N, (b / 2) | 0, B, lb ? norm : null, effectiveLowband, LM,
        last ? null : norm, M * EBANDS[i] - normOffset, 1, lowbandScratch, lso2, xCm);
      yCm = quantBand(ctx, /** @type {Float32Array} */ (Ya), yo, N, (b / 2) | 0, B, lb ? norm : null, norm2 + effectiveLowband, LM,
        last ? null : norm, norm2 + M * EBANDS[i] - normOffset, 1, lowbandScratch, lso2, yCm);
    } else {
      if (Ya) {
        xCm = quantBandStereo(ctx, Xa, xo, Ya, yo, N, b, B, lb ? norm : null, effectiveLowband, LM,
          last ? null : norm, M * EBANDS[i] - normOffset, lowbandScratch, lso2, xCm | yCm);
      } else {
        xCm = quantBand(ctx, Xa, xo, N, b, B, lb ? norm : null, effectiveLowband, LM,
          last ? null : norm, M * EBANDS[i] - normOffset, 1, lowbandScratch, lso2, xCm | yCm);
      }
      yCm = xCm;
    }
    collapseMasks[i * C + 0] = xCm;
    collapseMasks[i * C + C - 1] = yCm;
    balance += pulses[i] + tell;
    // Update the folding position only as long as we have 1 bit/sample depth.
    updateLowband = b > N << BITRES ? 1 : 0;
    // We only need to avoid noise on a split for the first band. After that, we
    // have folding.
    ctx.avoidSplitNoise = 0;
  }
  return ctx.seed;
}

/**
 * anti_collapse: fill the short blocks that received no pulses with noise.
 * @param {Float32Array} X
 * @param {Uint8Array} collapseMasks
 * @param {number} LM
 * @param {number} C
 * @param {number} size N, the offset of channel 1 in X
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} logE
 * @param {Float32Array} prev1logE
 * @param {Float32Array} prev2logE
 * @param {Int32Array} pulses
 * @param {number} seed
 */
export function antiCollapse(X, collapseMasks, LM, C, size, start, end, logE, prev1logE, prev2logE, pulses, seed) {
  for (let i = start; i < end; i++) {
    const N0 = EBANDS[i + 1] - EBANDS[i];
    // depth in 1/8 bits
    const depth = celtUdiv(1 + pulses[i], N0) >> LM;
    const thresh = f(0.5 * celtExp2(f(-0.125 * depth)));
    const sqrt1 = f(1 / f(Math.sqrt(N0 << LM)));
    let c = 0;
    do {
      let renormalize = 0;
      let prev1 = prev1logE[c * NB_EBANDS + i];
      let prev2 = prev2logE[c * NB_EBANDS + i];
      if (C === 1) {
        prev1 = prev1 > prev1logE[NB_EBANDS + i] ? prev1 : prev1logE[NB_EBANDS + i];
        prev2 = prev2 > prev2logE[NB_EBANDS + i] ? prev2 : prev2logE[NB_EBANDS + i];
      }
      let Ediff = f(logE[c * NB_EBANDS + i] - (prev1 < prev2 ? prev1 : prev2));
      Ediff = Ediff > 0 ? Ediff : 0;
      // r needs to be multiplied by 2 or 2*sqrt(2) depending on LM because
      // short blocks don't have the same energy as long
      let r = f(2 * celtExp2(-Ediff));
      if (LM === 3) r = f(r * f(1.41421356));
      r = thresh < r ? thresh : r;
      r = f(r * sqrt1);
      const xo = c * size + (EBANDS[i] << LM);
      for (let k = 0; k < 1 << LM; k++) {
        // Detect collapse
        if (!(collapseMasks[i * C + c] & (1 << k))) {
          // Fill with noise
          for (let j = 0; j < N0; j++) {
            seed = celtLcgRand(seed);
            X[xo + (j << LM) + k] = seed & 0x8000 ? r : -r;
          }
          renormalize = 1;
        }
      }
      // We just added some energy, so we need to renormalise
      if (renormalize) renormaliseVector(X, xo, N0 << LM, 1);
    } while (++c < C);
  }
}

/**
 * denormalise_bands: scale the unit-norm bands by their energies.
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array} freq @param {number} fo
 * @param {Float32Array} bandLogE @param {number} eo
 * @param {number} start
 * @param {number} end
 * @param {number} M
 * @param {number} downsample
 * @param {number} silence
 */
export function denormaliseBands(X, xo, freq, fo, bandLogE, eo, start, end, M, downsample, silence) {
  const N = M * MODE.shortMdctSize;
  let bound = M * EBANDS[end];
  if (downsample !== 1) bound = Math.min(bound, (N / downsample) | 0);
  if (silence) {
    bound = 0;
    start = end = 0;
  }
  let fp = fo;
  let x = xo + M * EBANDS[start];
  if (start !== 0) {
    for (let i = 0; i < M * EBANDS[start]; i++) freq[fp++] = 0;
  } else {
    fp += M * EBANDS[start];
  }
  for (let i = start; i < end; i++) {
    let j = M * EBANDS[i];
    const bandEnd = M * EBANDS[i + 1];
    const lg = f(bandLogE[eo + i] + E_MEANS[i]);
    const g = celtExp2(lg < 32 ? lg : 32);
    do {
      freq[fp++] = f(X[x++] * g);
    } while (++j < bandEnd);
  }
  freq.fill(0, fo + bound, fo + N);
}
