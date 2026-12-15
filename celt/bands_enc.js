// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Band analysis and encoding.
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

// The encoder side of bands.c: band energies and normalisation, the spreading
// decision, and quant_all_bands with encode = 1 (theta quantisation, PVQ,
// stereo decisions, and the resynthesis that the stereo theta search at
// complexity >= 8 needs). Pointers into the coefficient buffers become
// (array, offset) pairs; a null array stands for a NULL pointer.

import { BITRES } from '../core/entcode.js';
import { CACHE_BITS, CACHE_INDEX, EBANDS, LOGN, MODE } from './tables.js';
import { bitexactCos, bitexactLog2tan, celtLcgRand, celtSudiv, celtUdiv, fracMul16 } from './mathops.js';
import { bits2pulses, getPulses, pulses2bits } from './rate.js';
import { SPREAD_AGGRESSIVE, SPREAD_LIGHT, SPREAD_NONE, SPREAD_NORMAL, algQuant, renormaliseVector, stereoItheta } from './vq.js';
import { celtInnerProd } from './pitch.js';
import { computeQn, deinterleaveHadamard, haar1, interleaveHadamard, stereoMerge } from './bands.js';
import { EcEnc } from '../core/entenc.js';

const f = Math.fround;
const NB_EBANDS = MODE.nbEBands;
const QTHETA_OFFSET = 4;
const QTHETA_OFFSET_TWOPHASE = 16;
const SQRT1_2 = f(0.70710678);
const FOLD_NOISE = f(1.0 / 256);
const EPSILON = f(1e-15);
const E_FLOOR = f(1e-27);
const MIN_STEREO_ENERGY = f(1e-10);

const BIT_INTERLEAVE_TABLE = new Uint8Array([0, 1, 1, 1, 2, 3, 3, 3, 2, 3, 3, 3, 2, 3, 3, 3]);
const BIT_DEINTERLEAVE_TABLE = new Uint8Array([
  0x00, 0x03, 0x0C, 0x0F, 0x30, 0x33, 0x3C, 0x3F,
  0xC0, 0xC3, 0xCC, 0xCF, 0xF0, 0xF3, 0xFC, 0xFF,
]);

/** The largest band, in coefficients (8 short blocks of band 20). */
const MAX_BAND = 8 * (100 - 78);

/**
 * compute_band_energies: the amplitude (square root of the energy) of each band.
 * @param {Float32Array} X MDCT coefficients, channel c at c * N
 * @param {Float32Array} bandE out, channel c at c * nbEBands
 * @param {number} end
 * @param {number} C
 * @param {number} LM
 */
export function computeBandEnergies(X, bandE, end, C, LM) {
  const N = MODE.shortMdctSize << LM;
  let c = 0;
  do {
    for (let i = 0; i < end; i++) {
      const o = c * N + (EBANDS[i] << LM);
      const sum = f(E_FLOOR + celtInnerProd(X, o, X, o, (EBANDS[i + 1] - EBANDS[i]) << LM));
      bandE[i + c * NB_EBANDS] = f(Math.sqrt(sum));
    }
  } while (++c < C);
}

/**
 * normalise_bands: scale each band to unit energy.
 * @param {Float32Array} freq
 * @param {Float32Array} X out
 * @param {Float32Array} bandE
 * @param {number} end
 * @param {number} C
 * @param {number} M
 */
export function normaliseBands(freq, X, bandE, end, C, M) {
  const N = M * MODE.shortMdctSize;
  let c = 0;
  do {
    for (let i = 0; i < end; i++) {
      const g = f(1 / f(E_FLOOR + bandE[i + c * NB_EBANDS]));
      for (let j = M * EBANDS[i]; j < M * EBANDS[i + 1]; j++) X[j + c * N] = f(freq[j + c * N] * g);
    }
  } while (++c < C);
}

/** Spreading decision state kept by the encoder. */
export class SpreadState {
  constructor() {
    this.tonalAverage = 256;
    this.hfAverage = 0;
    this.tapsetDecision = 0;
  }
}

const TCOUNT = new Int32Array(3);

/**
 * spreading_decision: how much to spread the pulses in this frame.
 * @param {Float32Array} X normalised bands
 * @param {SpreadState} st
 * @param {number} lastDecision
 * @param {number} updateHf
 * @param {number} end
 * @param {number} C
 * @param {number} M
 * @param {Int32Array} spreadWeight
 */
export function spreadingDecision(X, st, lastDecision, updateHf, end, C, M, spreadWeight) {
  let sum = 0;
  let nbBands = 0;
  let hfSum = 0;
  const N0 = M * MODE.shortMdctSize;
  if (M * (EBANDS[end] - EBANDS[end - 1]) <= 8) return SPREAD_NONE;
  let c = 0;
  do {
    for (let i = 0; i < end; i++) {
      const x = M * EBANDS[i] + c * N0;
      const N = M * (EBANDS[i + 1] - EBANDS[i]);
      if (N <= 8) continue;
      TCOUNT[0] = TCOUNT[1] = TCOUNT[2] = 0;
      // Compute rough CDF of |x[j]|
      for (let j = 0; j < N; j++) {
        const x2N = f(f(X[x + j] * X[x + j]) * N);
        if (x2N < 0.25) TCOUNT[0]++;
        if (x2N < 0.0625) TCOUNT[1]++;
        if (x2N < 0.015625) TCOUNT[2]++;
      }
      // Only include four last bands (8 kHz and up)
      if (i > NB_EBANDS - 4) hfSum += celtUdiv(32 * (TCOUNT[1] + TCOUNT[0]), N);
      const tmp = (2 * TCOUNT[2] >= N ? 1 : 0) + (2 * TCOUNT[1] >= N ? 1 : 0) + (2 * TCOUNT[0] >= N ? 1 : 0);
      sum += tmp * spreadWeight[i];
      nbBands += spreadWeight[i];
    }
  } while (++c < C);
  if (updateHf) {
    if (hfSum) hfSum = celtUdiv(hfSum, C * (4 - NB_EBANDS + end));
    st.hfAverage = (st.hfAverage + hfSum) >> 1;
    hfSum = st.hfAverage;
    if (st.tapsetDecision === 2) hfSum += 4;
    else if (st.tapsetDecision === 0) hfSum -= 4;
    if (hfSum > 22) st.tapsetDecision = 2;
    else if (hfSum > 18) st.tapsetDecision = 1;
    else st.tapsetDecision = 0;
  }
  sum = celtUdiv(sum << 8, nbBands);
  // Recursive averaging
  sum = (sum + st.tonalAverage) >> 1;
  st.tonalAverage = sum;
  // Hysteresis
  sum = (3 * sum + (((3 - lastDecision) << 7) + 64) + 2) >> 2;
  if (sum < 80) return SPREAD_AGGRESSIVE;
  if (sum < 256) return SPREAD_NORMAL;
  if (sum < 384) return SPREAD_LIGHT;
  return SPREAD_NONE;
}

/**
 * hysteresis_decision
 * @param {number} val
 * @param {ArrayLike<number>} thresholds
 * @param {ArrayLike<number>} hysteresis
 * @param {number} N
 * @param {number} prev
 */
export function hysteresisDecision(val, thresholds, hysteresis, N, prev) {
  let i;
  for (i = 0; i < N; i++) {
    if (val < thresholds[i]) break;
  }
  if (i > prev && val < thresholds[prev] + hysteresis[prev]) i = prev;
  if (i < prev && val > thresholds[prev - 1] - hysteresis[prev - 1]) i = prev;
  return i;
}

/** Encoder state shared by the band functions (struct band_ctx). */
export class BandEncCtx {
  constructor() {
    /** @type {EcEnc} */
    this.ec = new EcEnc(new Uint8Array(0), 0);
    /** @type {Float32Array} */
    this.bandE = new Float32Array(0);
    this.i = 0;
    this.intensity = 0;
    this.spread = 0;
    this.tfChange = 0;
    this.remainingBits = 0;
    this.seed = 0;
    this.resynth = 0;
    this.thetaRound = 0;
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
    this.iy = new Int32Array(MAX_BAND + 3);
  }

  /**
   * The struct copy `*dst = *this` of the scalar state.
   * @param {BandEncCtx} d
   */
  saveTo(d) {
    d.i = this.i;
    d.intensity = this.intensity;
    d.spread = this.spread;
    d.tfChange = this.tfChange;
    d.remainingBits = this.remainingBits;
    d.seed = this.seed;
    d.resynth = this.resynth;
    d.thetaRound = this.thetaRound;
    d.disableInv = this.disableInv;
    d.avoidSplitNoise = this.avoidSplitNoise;
  }
}

/**
 * intensity_stereo: mix the two channels into X by their energies.
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array} Y @param {number} yo
 * @param {Float32Array} bandE
 * @param {number} i
 * @param {number} N
 */
function intensityStereo(X, xo, Y, yo, bandE, i, N) {
  const left = bandE[i];
  const right = bandE[i + NB_EBANDS];
  const norm = f(EPSILON + f(Math.sqrt(f(f(EPSILON + f(left * left)) + f(right * right)))));
  const a1 = f(left / norm);
  const a2 = f(right / norm);
  for (let j = 0; j < N; j++) X[xo + j] = f(f(a1 * X[xo + j]) + f(a2 * Y[yo + j]));
}

/**
 * stereo_split: left/right to mid/side.
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array} Y @param {number} yo
 * @param {number} N
 */
function stereoSplit(X, xo, Y, yo, N) {
  for (let j = 0; j < N; j++) {
    const l = f(SQRT1_2 * X[xo + j]);
    const r = f(SQRT1_2 * Y[yo + j]);
    X[xo + j] = f(l + r);
    Y[yo + j] = f(r - l);
  }
}

/**
 * compute_theta (encoder): chooses and codes the split angle; ctx.b and
 * ctx.fill are updated, the split parameters are left in ctx.
 * @param {BandEncCtx} ctx
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array} Y @param {number} yo
 * @param {number} N
 * @param {number} B
 * @param {number} B0
 * @param {number} LM
 * @param {number} stereo
 */
function computeTheta(ctx, X, xo, Y, yo, N, B, B0, LM, stereo) {
  const ec = ctx.ec;
  const i = ctx.i;
  let itheta = 0;
  let inv = 0;
  let imid, iside, delta;
  // Decide on the resolution to give to the split parameter theta
  const pulseCap = LOGN[i] + LM * (1 << BITRES);
  const offset = (pulseCap >> 1) - (stereo && N === 2 ? QTHETA_OFFSET_TWOPHASE : QTHETA_OFFSET);
  let qn = computeQn(N, ctx.b, offset, pulseCap, stereo);
  if (stereo && i >= ctx.intensity) qn = 1;
  // theta is the atan() of the ratio between the (normalized)
  // side and mid. With just that parameter, we can re-scale both
  // mid and side because we know that 1) they have unit norm and
  // 2) they are orthogonal.
  const ithetaQ30 = stereoItheta(X, xo, Y, yo, stereo, N);
  itheta = ithetaQ30 >> 16;
  const tell = ec.tellFrac();
  if (qn !== 1) {
    if (!stereo || ctx.thetaRound === 0) {
      itheta = (itheta * qn + 8192) >> 14;
      if (!stereo && ctx.avoidSplitNoise && itheta > 0 && itheta < qn) {
        // Check if the selected value of theta will cause the bit allocation
        // to inject noise on one side. If so, make sure the energy of that side
        // is zero.
        const unquantized = celtUdiv(itheta * 16384, qn);
        imid = bitexactCos(unquantized);
        iside = bitexactCos(16384 - unquantized);
        delta = fracMul16((N - 1) << 7, bitexactLog2tan(iside, imid));
        if (delta > ctx.b) itheta = qn;
        else if (delta < -ctx.b) itheta = 0;
      }
    } else {
      // Bias quantization towards itheta=0 and itheta=16384.
      const bias = itheta > 8192 ? (32767 / qn) | 0 : (-32767 / qn) | 0;
      const down = Math.min(qn - 1, Math.max(0, (itheta * qn + bias) >> 14));
      if (ctx.thetaRound < 0) itheta = down;
      else itheta = down + 1;
    }
    // Entropy coding of the angle. We use a uniform pdf for the
    // time split, a step for stereo, and a triangular one for the rest.
    if (stereo && N > 2) {
      const p0 = 3;
      const x = itheta;
      const x0 = (qn / 2) | 0;
      const ft = p0 * (x0 + 1) + x0;
      // Use a probability of p0 up to itheta=8192 and then use 1 after
      ec.encode(x <= x0 ? p0 * x : (x - 1 - x0) + (x0 + 1) * p0, x <= x0 ? p0 * (x + 1) : (x - x0) + (x0 + 1) * p0, ft);
    } else if (B0 > 1 || stereo) {
      // Uniform pdf
      ec.uint(itheta, qn + 1);
    } else {
      const ft = ((qn >> 1) + 1) * ((qn >> 1) + 1);
      const fs = itheta <= qn >> 1 ? itheta + 1 : qn + 1 - itheta;
      const fl = itheta <= qn >> 1 ? (itheta * (itheta + 1)) >> 1 : ft - (((qn + 1 - itheta) * (qn + 2 - itheta)) >> 1);
      ec.encode(fl, fl + fs, ft);
    }
    itheta = celtUdiv(itheta * 16384, qn);
    if (stereo) {
      if (itheta === 0) intensityStereo(X, xo, Y, yo, ctx.bandE, i, N);
      else stereoSplit(X, xo, Y, yo, N);
    }
  } else if (stereo) {
    inv = itheta > 8192 && !ctx.disableInv ? 1 : 0;
    if (inv) {
      for (let j = 0; j < N; j++) Y[yo + j] = -Y[yo + j];
    }
    intensityStereo(X, xo, Y, yo, ctx.bandE, i, N);
    if (ctx.b > 2 << BITRES && ctx.remainingBits > 2 << BITRES) ec.bitLogp(inv, 2);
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
 * quant_band_n1 (encoder): a band of one coefficient per channel (only a sign).
 * @param {BandEncCtx} ctx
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
      sign = x[o] < 0 ? 1 : 0;
      ctx.ec.bits(sign, 1);
      ctx.remainingBits -= 1 << BITRES;
    }
    if (ctx.resynth) x[o] = sign ? -1 : 1;
    if (Y) { x = Y; o = yo; }
  } while (++c < 1 + (stereo ? 1 : 0));
  if (lowbandOut) lowbandOut[lo] = X[xo];
  return 1;
}

/**
 * quant_partition (encoder): a mono partition, split recursively in two
 * while it has more bits than one PVQ codebook can use.
 * @param {BandEncCtx} ctx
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
    computeTheta(ctx, X, xo, X, yo, N, B, B0, LM, 0);
    b = ctx.b;
    fill = ctx.fill;
    const itheta = ctx.itheta;
    const qalloc = ctx.qalloc;
    let delta = ctx.delta;
    const mid = f((1 / 32768) * ctx.imid);
    const side = f((1 / 32768) * ctx.iside);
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
      cm = algQuant(X, xo, N, K, ctx.spread, B, ctx.ec, gain, ctx.resynth, ctx.iy);
    } else if (ctx.resynth) {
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
 * @param {Float32Array} src @param {number} so
 * @param {Float32Array} dst @param {number} d
 * @param {number} n
 */
function copy(src, so, dst, d, n) {
  if (src === dst) dst.copyWithin(d, so, so + n);
  else for (let j = 0; j < n; j++) dst[d + j] = src[so + j];
}

/**
 * quant_band (encoder): a mono band, with the time-frequency changes.
 * @param {BandEncCtx} ctx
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
    haar1(X, xo, N >> k, 1 << k);
    if (lowband) haar1(lowband, lbo, N >> k, 1 << k);
    fill = BIT_INTERLEAVE_TABLE[fill & 0xF] | (BIT_INTERLEAVE_TABLE[fill >> 4] << 2);
  }
  B >>= recombine;
  NB <<= recombine;
  // Increasing the time resolution
  while ((NB & 1) === 0 && tfChange < 0) {
    haar1(X, xo, NB, B);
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
  if (B0 > 1) {
    deinterleaveHadamard(ctx, X, xo, NB >> recombine, B0 << recombine, longBlocks);
    if (lowband) deinterleaveHadamard(ctx, lowband, lbo, NB >> recombine, B0 << recombine, longBlocks);
  }
  cm = quantPartition(ctx, X, xo, N, b, B, lowband, lbo, LM, gain, fill);
  // This code is used by the decoder and by the resynthesis-enabled encoder
  if (ctx.resynth) {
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
  }
  return cm;
}

/**
 * quant_band_stereo (encoder)
 * @param {BandEncCtx} ctx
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
  const bandE = ctx.bandE;
  if (bandE[ctx.i] < MIN_STEREO_ENERGY || bandE[NB_EBANDS + ctx.i] < MIN_STEREO_ENERGY) {
    if (bandE[ctx.i] > bandE[NB_EBANDS + ctx.i]) copy(X, xo, Y, yo, N);
    else copy(Y, yo, X, xo, N);
  }
  ctx.b = b;
  ctx.fill = fill;
  computeTheta(ctx, X, xo, Y, yo, N, B, B, LM, 1);
  b = ctx.b;
  fill = ctx.fill;
  const inv = ctx.inv;
  const delta = ctx.delta;
  const itheta = ctx.itheta;
  const qalloc = ctx.qalloc;
  const mid = f((1 / 32768) * ctx.imid);
  const side = f((1 / 32768) * ctx.iside);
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
    if (sbits) {
      // Here we only need to encode a sign for the side.
      sign = f(f(x2[x2o] * y2[y2o + 1]) - f(x2[x2o + 1] * y2[y2o])) < 0 ? 1 : 0;
      ctx.ec.bits(sign, 1);
    }
    sign = 1 - 2 * sign;
    // We use orig_fill here because we want to fold the side, but if
    // itheta==16384, we'll have cleared the low bits of fill.
    cm = quantBand(ctx, x2, x2o, N, mbits, B, lowband, lbo, LM, lowbandOut, loo, 1, lowbandScratch, lso, origFill);
    // We don't split N=2 bands, so cm is either 1 or 0 (for a fold-collapse),
    // and there's no need to worry about mixing with the other channel.
    y2[y2o] = -sign * x2[x2o + 1];
    y2[y2o + 1] = sign * x2[x2o];
    if (ctx.resynth) {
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
    }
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
  // This code is used by the decoder and by the resynthesis-enabled encoder
  if (ctx.resynth) {
    if (N !== 2) stereoMerge(X, xo, Y, yo, mid, N);
    if (inv) {
      for (let j = 0; j < N; j++) Y[yo + j] = -Y[yo + j];
    }
  }
  return cm;
}

/** Scratch buffers of quantAllBandsEnc. */
export class QuantEncScratch {
  constructor() {
    this.ctx = new BandEncCtx();
    this.ctxSave = new BandEncCtx();
    this.ctxSave2 = new BandEncCtx();
    this.ecSave = new EcEnc(new Uint8Array(0), 0);
    this.ecSave2 = new EcEnc(new Uint8Array(0), 0);
    /** norm for the folding: two channels of M*eBands[nbEBands-1] */
    this.norm = new Float32Array(2 * 8 * EBANDS[NB_EBANDS - 1]);
    this.lowbandScratch = new Float32Array(MAX_BAND);
    this.xSave = new Float32Array(MAX_BAND);
    this.ySave = new Float32Array(MAX_BAND);
    this.xSave2 = new Float32Array(MAX_BAND);
    this.ySave2 = new Float32Array(MAX_BAND);
    this.normSave2 = new Float32Array(MAX_BAND);
    this.bytesSave = new Uint8Array(1275);
    this.w = new Float32Array(2);
  }
}

/**
 * quant_all_bands (encoder): code the normalised spectrum of every band.
 * X holds channel 0 at 0 and channel 1 at N (= M * 120) when C == 2.
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} X
 * @param {number} C
 * @param {Uint8Array} collapseMasks
 * @param {Float32Array} bandE
 * @param {Int32Array} pulses
 * @param {number} shortBlocks
 * @param {number} spread
 * @param {number} dualStereo
 * @param {number} intensity
 * @param {Int32Array} tfRes
 * @param {number} totalBits
 * @param {number} balance
 * @param {EcEnc} ec
 * @param {number} LM
 * @param {number} codedBands
 * @param {number} seed
 * @param {number} complexity
 * @param {number} disableInv
 * @param {QuantEncScratch} s
 * @returns {number} the updated seed
 */
export function quantAllBandsEnc(start, end, X, C, collapseMasks, bandE, pulses, shortBlocks, spread, dualStereo, intensity,
  tfRes, totalBits, balance, ec, LM, codedBands, seed, complexity, disableInv, s) {
  const M = 1 << LM;
  const B = shortBlocks ? M : 1;
  const Noff = M * MODE.shortMdctSize;
  const normOffset = M * EBANDS[start];
  const norm = s.norm;
  const norm2 = M * EBANDS[NB_EBANDS - 1] - normOffset;
  const thetaRdo = C === 2 && !dualStereo && complexity >= 8 ? 1 : 0;
  const resynth = thetaRdo;
  /** @type {Float32Array | null} */
  let lowbandScratch;
  let lso;
  if (resynth) {
    lowbandScratch = s.lowbandScratch;
    lso = 0;
  } else {
    lowbandScratch = X;
    lso = M * EBANDS[MODE.effEBands - 1];
  }
  let lowbandOffset = 0;
  let updateLowband = 1;
  const ctx = s.ctx;
  ctx.bandE = bandE;
  ctx.ec = ec;
  ctx.intensity = intensity;
  ctx.seed = seed;
  ctx.spread = spread;
  ctx.disableInv = disableInv;
  ctx.resynth = resynth;
  ctx.thetaRound = 0;
  // Avoid injecting noise in the first band on transients.
  ctx.avoidSplitNoise = B > 1 ? 1 : 0;
  for (let i = start; i < end; i++) {
    let effectiveLowband = -1;
    let xCm, yCm;
    ctx.i = i;
    const last = i === end - 1;
    const xo = M * EBANDS[i];
    const yo = Noff + M * EBANDS[i];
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
    if (resynth && (M * EBANDS[i] - N >= M * EBANDS[start] || i === start + 1) && (updateLowband || lowbandOffset === 0)) lowbandOffset = i;
    // special_hybrid_folding() at i == start + 1 copies nothing in CELT-only mode (start = 0).
    const tfChange = tfRes[i];
    ctx.tfChange = tfChange;
    if (last && !thetaRdo) lowbandScratch = null;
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
      if (resynth) {
        for (let j = 0; j < M * EBANDS[i] - normOffset; j++) norm[j] = f(0.5 * f(norm[j] + norm[norm2 + j]));
      }
    }
    const lb = effectiveLowband !== -1;
    const lsoNow = lowbandScratch ? lso : 0;
    const outOff = M * EBANDS[i] - normOffset;
    if (dualStereo) {
      xCm = quantBand(ctx, X, xo, N, (b / 2) | 0, B, lb ? norm : null, effectiveLowband, LM,
        last ? null : norm, outOff, 1, lowbandScratch, lsoNow, xCm);
      yCm = quantBand(ctx, X, yo, N, (b / 2) | 0, B, lb ? norm : null, norm2 + effectiveLowband, LM,
        last ? null : norm, norm2 + outOff, 1, lowbandScratch, lsoNow, yCm);
    } else {
      if (C === 2) {
        if (thetaRdo && i < intensity) {
          const w = s.w;
          // compute_channel_weights
          {
            let Ex = bandE[i];
            let Ey = bandE[i + NB_EBANDS];
            const minE = Ex < Ey ? Ex : Ey;
            // Adjustment to make the weights a bit more conservative.
            Ex = f(Ex + f(minE / 3));
            Ey = f(Ey + f(minE / 3));
            w[0] = Ex;
            w[1] = Ey;
          }
          // Make a copy.
          const cm = xCm | yCm;
          const ecSave = s.ecSave;
          ecSave.copyFrom(ec);
          ctx.saveTo(s.ctxSave);
          copy(X, xo, s.xSave, 0, N);
          copy(X, yo, s.ySave, 0, N);
          // Encode and round down.
          ctx.thetaRound = -1;
          xCm = quantBandStereo(ctx, X, xo, X, yo, N, b, B, lb ? norm : null, effectiveLowband, LM,
            last ? null : norm, outOff, lowbandScratch, lsoNow, cm);
          const dist0 = f(f(w[0] * celtInnerProd(s.xSave, 0, X, xo, N)) + f(w[1] * celtInnerProd(s.ySave, 0, X, yo, N)));
          // Save first result.
          const cm2 = xCm;
          s.ecSave2.copyFrom(ec);
          ctx.saveTo(s.ctxSave2);
          copy(X, xo, s.xSave2, 0, N);
          copy(X, yo, s.ySave2, 0, N);
          if (!last) copy(norm, outOff, s.normSave2, 0, N);
          const nstartBytes = ecSave.offs;
          const nendBytes = ecSave.storage;
          const bytesBuf = ecSave.buf;
          const saveBytes = nendBytes - nstartBytes;
          s.bytesSave.set(bytesBuf.subarray(nstartBytes, nendBytes));
          // Restore
          ec.copyFrom(ecSave);
          s.ctxSave.saveTo(ctx);
          copy(s.xSave, 0, X, xo, N);
          copy(s.ySave, 0, X, yo, N);
          // Encode and round up.
          ctx.thetaRound = 1;
          xCm = quantBandStereo(ctx, X, xo, X, yo, N, b, B, lb ? norm : null, effectiveLowband, LM,
            last ? null : norm, outOff, lowbandScratch, lsoNow, cm);
          const dist1 = f(f(w[0] * celtInnerProd(s.xSave, 0, X, xo, N)) + f(w[1] * celtInnerProd(s.ySave, 0, X, yo, N)));
          if (dist0 >= dist1) {
            xCm = cm2;
            ec.copyFrom(s.ecSave2);
            s.ctxSave2.saveTo(ctx);
            copy(s.xSave2, 0, X, xo, N);
            copy(s.ySave2, 0, X, yo, N);
            if (!last) copy(s.normSave2, 0, norm, outOff, N);
            bytesBuf.set(s.bytesSave.subarray(0, saveBytes), nstartBytes);
          }
        } else {
          ctx.thetaRound = 0;
          xCm = quantBandStereo(ctx, X, xo, X, yo, N, b, B, lb ? norm : null, effectiveLowband, LM,
            last ? null : norm, outOff, lowbandScratch, lsoNow, xCm | yCm);
        }
      } else {
        xCm = quantBand(ctx, X, xo, N, b, B, lb ? norm : null, effectiveLowband, LM,
          last ? null : norm, outOff, 1, lowbandScratch, lsoNow, xCm | yCm);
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
