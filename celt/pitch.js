// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Inner products, cross-correlations and the PLC pitch search.
// Ported from libopus 1.6.1 (celt/pitch.c, celt/pitch.h, celt/x86/pitch_sse.c, celt/x86/pitch_avx.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2009 Xiph.Org Foundation
   Written by Jean-Marc Valin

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

// Inner products, cross-correlations and the pitch search of the PLC.
//
// The reference libopus float build on x86-64 runs SIMD versions of the inner
// product and cross-correlation kernels (celt/x86/pitch_sse.c, SSE; and
// celt/x86/pitch_avx.c, AVX2 with fused multiply-add, chosen at run time on
// CPUs that have it). Float addition is not associative, so these helpers
// reproduce the SIMD summation order lane by lane to give the same results.
// Copyright of those two files: (c) 2014 Cisco Systems, INC, written by
// XiangMingZhu WeiZhou MinPeng YanWang; (c) 2023 Amazon — same licence.

import { celtAutocorr, celtLpc } from './celt_lpc.js';

const f = Math.fround;

/** Whether this host stores typed-array words little-endian (detected once). */
export const HOST_LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

/**
 * @typedef {{ [index: number]: number }} WordView
 * A Float64Array-like or Uint32Array-like view (index access only).
 */

/**
 * Build fmaf(a, b, c) for float operands, correctly rounded. a*b is exact in
 * double; the sum p + c is formed exactly as s + e (TwoSum) and s is then
 * rounded to odd before the final rounding to float, which avoids the
 * double-rounding error of a plain Math.fround(a*b + c).
 *
 * The rounding to odd edits the low bit of s through two views of the same
 * 8 bytes: f64[0] the double, u32[lo] its low 32-bit word and u32[hi] its high
 * word. Which index holds which word follows the host's byte order; the
 * views and indexes are parameters so a test can run the other layout.
 * @param {WordView} f64 one double
 * @param {WordView} u32 the same bytes as two 32-bit words
 * @param {number} lo index of the low word in u32
 * @param {number} hi index of the high word in u32
 * @returns {(a: number, b: number, c: number) => number}
 */
export function makeFma(f64, u32, lo, hi) {
  return function fma(a, b, c) {
    const p = a * b;
    const s = p + c;
    const bb = s - p;
    const e = (p - (s - bb)) + (c - bb);
    if (e === 0 || !Number.isFinite(s)) return f(s);
    f64[0] = s;
    const low = u32[lo];
    if ((low & 1) === 0) {
      if ((e > 0) === (s > 0)) {
        u32[lo] = low + 1;
      } else if (low === 0) {
        u32[lo] = 0xffffffff;
        u32[hi] -= 1;
      } else {
        u32[lo] = low - 1;
      }
    }
    return f(f64[0]);
  };
}

const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);

/** fmaf on this host (see makeFma). */
export const fma = makeFma(F64, U32, HOST_LITTLE_ENDIAN ? 0 : 1, HOST_LITTLE_ENDIAN ? 1 : 0);

/**
 * celt_inner_prod (SSE order): four lane sums, then (l0+l2)+(l1+l3), then the tail.
 * @param {Float32Array} x @param {number} xo
 * @param {Float32Array} y @param {number} yo
 * @param {number} n
 */
export function celtInnerProd(x, xo, y, yo, n) {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  let i = 0;
  for (; i < n - 3; i += 4) {
    s0 = f(s0 + f(x[xo + i] * y[yo + i]));
    s1 = f(s1 + f(x[xo + i + 1] * y[yo + i + 1]));
    s2 = f(s2 + f(x[xo + i + 2] * y[yo + i + 2]));
    s3 = f(s3 + f(x[xo + i + 3] * y[yo + i + 3]));
  }
  let xy = f(f(s0 + s2) + f(s1 + s3));
  for (; i < n; i++) xy = f(xy + f(x[xo + i] * y[yo + i]));
  return xy;
}

/**
 * xcorr_kernel (SSE order): sum[k] += sum_j x[j]*y[j+k] for k = 0..3, with two
 * lane accumulators that take alternate taps.
 * @param {Float32Array} x @param {number} xo
 * @param {Float32Array} y @param {number} yo
 * @param {Float32Array} sum 4 sums, updated in place
 * @param {number} len
 */
export function xcorrKernel(x, xo, y, yo, sum, len) {
  for (let l = 0; l < 4; l++) {
    let a = sum[l];
    let b = 0;
    let j = 0;
    for (; j < len - 3; j += 4) {
      a = f(a + f(x[xo + j] * y[yo + j + l]));
      b = f(b + f(x[xo + j + 1] * y[yo + j + 1 + l]));
      a = f(a + f(x[xo + j + 2] * y[yo + j + 2 + l]));
      b = f(b + f(x[xo + j + 3] * y[yo + j + 3 + l]));
    }
    if (j < len) {
      a = f(a + f(x[xo + j] * y[yo + j + l]));
      if (++j < len) {
        b = f(b + f(x[xo + j] * y[yo + j + l]));
        if (++j < len) a = f(a + f(x[xo + j] * y[yo + j + l]));
      }
    }
    sum[l] = f(a + b);
  }
}

const LANES = new Float32Array(8);

/**
 * celt_pitch_xcorr (AVX2 order): blocks of 8 lags with 8-lane fused
 * multiply-add sums, the rest with celt_inner_prod.
 * @param {Float32Array} x @param {number} xo
 * @param {Float32Array} y @param {number} yo
 * @param {Float32Array} xcorr @param {number} co
 * @param {number} len
 * @param {number} maxPitch
 */
export function celtPitchXcorr(x, xo, y, yo, xcorr, co, len, maxPitch) {
  let i = 0;
  for (; i < maxPitch - 7; i += 8) {
    for (let k = 0; k < 8; k++) {
      LANES.fill(0);
      for (let j = 0; j < len; j++) {
        const l = j & 7;
        LANES[l] = fma(x[xo + j], y[yo + i + k + j], LANES[l]);
      }
      const L = LANES;
      xcorr[co + i + k] = f(f(f(L[0] + L[4]) + f(L[1] + L[5])) + f(f(L[2] + L[6]) + f(L[3] + L[7])));
    }
  }
  for (; i < maxPitch; i++) xcorr[co + i] = celtInnerProd(x, xo, y, yo + i, len);
}

/**
 * find_best_pitch: the two best normalised correlations.
 * @param {Float32Array} xcorr
 * @param {Float32Array} y @param {number} yo
 * @param {number} len
 * @param {number} maxPitch
 * @param {Int32Array} bestPitch 2 entries
 */
function findBestPitch(xcorr, y, yo, len, maxPitch, bestPitch) {
  let syy = 1;
  let bestNum0 = -1, bestNum1 = -1;
  let bestDen0 = 0, bestDen1 = 0;
  bestPitch[0] = 0;
  bestPitch[1] = 1;
  for (let j = 0; j < len; j++) syy = f(syy + f(y[yo + j] * y[yo + j]));
  for (let i = 0; i < maxPitch; i++) {
    if (xcorr[i] > 0) {
      let xcorr16 = xcorr[i];
      xcorr16 = f(xcorr16 * f(1e-12));
      const num = f(xcorr16 * xcorr16);
      if (f(num * bestDen1) > f(bestNum1 * syy)) {
        if (f(num * bestDen0) > f(bestNum0 * syy)) {
          bestNum1 = bestNum0;
          bestDen1 = bestDen0;
          bestPitch[1] = bestPitch[0];
          bestNum0 = num;
          bestDen0 = syy;
          bestPitch[0] = i;
        } else {
          bestNum1 = num;
          bestDen1 = syy;
          bestPitch[1] = i;
        }
      }
    }
    syy = f(syy + f(f(y[yo + i + len] * y[yo + i + len]) - f(y[yo + i] * y[yo + i])));
    syy = syy > 1 ? syy : 1;
  }
}

/**
 * celt_fir5, in place.
 * @param {Float32Array} x
 * @param {Float32Array} num 5 taps
 * @param {number} n
 */
function celtFir5(x, num, n) {
  const num0 = num[0], num1 = num[1], num2 = num[2], num3 = num[3], num4 = num[4];
  let mem0 = 0, mem1 = 0, mem2 = 0, mem3 = 0, mem4 = 0;
  for (let i = 0; i < n; i++) {
    let sum = x[i];
    sum = f(sum + f(num0 * mem0));
    sum = f(sum + f(num1 * mem1));
    sum = f(sum + f(num2 * mem2));
    sum = f(sum + f(num3 * mem3));
    sum = f(sum + f(num4 * mem4));
    mem4 = mem3;
    mem3 = mem2;
    mem2 = mem1;
    mem1 = mem0;
    mem0 = x[i];
    x[i] = sum;
  }
}

/** Scratch for pitchDownsample (fixed sizes: no allocation per call). */
const AC = new Float32Array(5);
const LPC = new Float32Array(4);
const LPC2 = new Float32Array(5);

/**
 * pitch_downsample: low-pass, decimate by `factor` and whiten (for the pitch search).
 * @param {Float32Array} mem the channels' signal
 * @param {Int32Array | number[]} xo offset of each channel in mem
 * @param {Float32Array} xLp output, len samples
 * @param {number} len
 * @param {number} C
 * @param {number} factor
 * @param {Float32Array} scratch at least len samples (autocorrelation)
 */
export function pitchDownsample(mem, xo, xLp, len, C, factor, scratch) {
  const offset = factor / 2;
  let x = xo[0];
  for (let i = 1; i < len; i++) {
    xLp[i] = f(f(f(0.25 * mem[x + factor * i - offset]) + f(0.25 * mem[x + factor * i + offset])) + f(0.5 * mem[x + factor * i]));
  }
  xLp[0] = f(f(0.25 * mem[x + offset]) + f(0.5 * mem[x]));
  if (C === 2) {
    x = xo[1];
    for (let i = 1; i < len; i++) {
      xLp[i] = f(xLp[i] + f(f(f(0.25 * mem[x + factor * i - offset]) + f(0.25 * mem[x + factor * i + offset])) + f(0.5 * mem[x + factor * i])));
    }
    xLp[0] = f(xLp[0] + f(f(0.25 * mem[x + offset]) + f(0.5 * mem[x])));
  }
  celtAutocorr(xLp, 0, AC, null, 0, 4, len, scratch);
  // Noise floor -40 dB
  AC[0] = f(AC[0] * f(1.0001));
  // Lag windowing
  for (let i = 1; i <= 4; i++) {
    const w = f(f(0.008) * i);
    AC[i] = f(AC[i] - f(f(AC[i] * w) * w));
  }
  celtLpc(LPC, AC, 4);
  let tmp = 1;
  for (let i = 0; i < 4; i++) {
    tmp = f(f(0.9) * tmp);
    LPC[i] = f(LPC[i] * tmp);
  }
  // Add a zero
  const c1 = f(0.8);
  LPC2[0] = f(LPC[0] + c1);
  LPC2[1] = f(LPC[1] + f(c1 * LPC[0]));
  LPC2[2] = f(LPC[2] + f(c1 * LPC[1]));
  LPC2[3] = f(LPC[3] + f(c1 * LPC[2]));
  LPC2[4] = f(c1 * LPC[3]);
  celtFir5(xLp, LPC2, len);
}

/**
 * Scratch buffers for pitchSearch, sized for the PLC search
 * (len = 1328, maxPitch = 620).
 */
export class PitchScratch {
  /** @param {number} len @param {number} maxPitch */
  constructor(len, maxPitch) {
    this.xLp4 = new Float32Array(len >> 2);
    this.yLp4 = new Float32Array((len + maxPitch) >> 2);
    this.xcorr = new Float32Array(maxPitch >> 1);
    this.best = new Int32Array(2);
  }
}

/**
 * pitch_search: the pitch period of x within y (both decimated by 2).
 * @param {Float32Array} xLp @param {number} xo
 * @param {Float32Array} y @param {number} yo
 * @param {number} len
 * @param {number} maxPitch
 * @param {PitchScratch} s
 * @returns {number}
 */
export function pitchSearch(xLp, xo, y, yo, len, maxPitch, s) {
  const lag = len + maxPitch;
  const { xLp4, yLp4, xcorr, best } = s;
  best[0] = 0;
  best[1] = 0;
  // Downsample by 2 again
  for (let j = 0; j < len >> 2; j++) xLp4[j] = xLp[xo + 2 * j];
  for (let j = 0; j < lag >> 2; j++) yLp4[j] = y[yo + 2 * j];
  // Coarse search with 4x decimation
  celtPitchXcorr(xLp4, 0, yLp4, 0, xcorr, 0, len >> 2, maxPitch >> 2);
  findBestPitch(xcorr, yLp4, 0, len >> 2, maxPitch >> 2, best);
  // Finer search with 2x decimation
  for (let i = 0; i < maxPitch >> 1; i++) {
    xcorr[i] = 0;
    if (Math.abs(i - 2 * best[0]) > 2 && Math.abs(i - 2 * best[1]) > 2) continue;
    const sum = celtInnerProd(xLp, xo, y, yo + i, len >> 1);
    xcorr[i] = sum > -1 ? sum : -1;
  }
  findBestPitch(xcorr, y, yo, len >> 1, maxPitch >> 1, best);
  // Refine by pseudo-interpolation
  let offset;
  if (best[0] > 0 && best[0] < (maxPitch >> 1) - 1) {
    const a = xcorr[best[0] - 1];
    const b = xcorr[best[0]];
    const c = xcorr[best[0] + 1];
    if (f(c - a) > f(f(0.7) * f(b - a))) offset = 1;
    else if (f(a - c) > f(f(0.7) * f(b - c))) offset = -1;
    else offset = 0;
  } else {
    offset = 0;
  }
  return 2 * best[0] - offset;
}

/**
 * dual_inner_prod (SSE order): x.y01 and x.y02, each summed as celt_inner_prod.
 * @param {Float32Array} x @param {number} xo
 * @param {number} y01 offset of the first vector in x's array
 * @param {number} y02 offset of the second vector in x's array
 * @param {number} n
 * @param {Float32Array} out out[0] = x.y01, out[1] = x.y02
 */
export function dualInnerProd(x, xo, y01, y02, n, out) {
  out[0] = celtInnerProd(x, xo, x, y01, n);
  out[1] = celtInnerProd(x, xo, x, y02, n);
}

/**
 * compute_pitch_gain
 * @param {number} xy @param {number} xx @param {number} yy
 */
function computePitchGain(xy, xx, yy) {
  return f(xy / f(Math.sqrt(f(1 + f(xx * yy)))));
}

const SECOND_CHECK = new Int32Array([0, 0, 3, 2, 3, 2, 5, 2, 3, 2, 3, 2, 5, 2, 3, 2]);
const DUAL = new Float32Array(2);
const XC3 = new Float32Array(3);

/**
 * remove_doubling: check the submultiples of the pitch period found by
 * pitchSearch and return the pitch gain; the (possibly corrected) period is
 * left in out[0].
 * @param {Float32Array} x the decimated signal (pitch_buf)
 * @param {number} maxperiod
 * @param {number} minperiod
 * @param {number} N
 * @param {Int32Array} T0io in: the period from pitchSearch; out: the period
 * @param {number} prevPeriod
 * @param {number} prevGain
 * @param {Float32Array} yyLookup at least maxperiod/2 + 1 entries
 * @returns {number} the gain
 */
export function removeDoubling(x, maxperiod, minperiod, N, T0io, prevPeriod, prevGain, yyLookup) {
  const minperiod0 = minperiod;
  maxperiod = (maxperiod / 2) | 0;
  minperiod = (minperiod / 2) | 0;
  T0io[0] = (T0io[0] / 2) | 0;
  prevPeriod = (prevPeriod / 2) | 0;
  N = (N / 2) | 0;
  const xo = maxperiod;
  if (T0io[0] >= maxperiod) T0io[0] = maxperiod - 1;
  let T = T0io[0];
  const T0 = T;
  dualInnerProd(x, xo, xo, xo - T0, N, DUAL);
  const xx = DUAL[0];
  let xy = DUAL[1];
  yyLookup[0] = xx;
  let yy = xx;
  for (let i = 1; i <= maxperiod; i++) {
    yy = f(f(yy + f(x[xo - i] * x[xo - i])) - f(x[xo + N - i] * x[xo + N - i]));
    yyLookup[i] = 0 > yy ? 0 : yy;
  }
  yy = yyLookup[T0];
  let bestXy = xy;
  let bestYy = yy;
  const g0 = computePitchGain(xy, xx, yy);
  let g = g0;
  // Look for any pitch at T/k
  for (let k = 2; k <= 15; k++) {
    const T1 = celtUdivPitch(2 * T0 + k, 2 * k);
    if (T1 < minperiod) break;
    // Look for another strong correlation at T1b
    let T1b;
    if (k === 2) {
      if (T1 + T0 > maxperiod) T1b = T0;
      else T1b = T0 + T1;
    } else {
      T1b = celtUdivPitch(2 * SECOND_CHECK[k] * T0 + k, 2 * k);
    }
    dualInnerProd(x, xo, xo - T1, xo - T1b, N, DUAL);
    xy = f(0.5 * f(DUAL[0] + DUAL[1]));
    yy = f(0.5 * f(yyLookup[T1] + yyLookup[T1b]));
    const g1 = computePitchGain(xy, xx, yy);
    let cont;
    if (Math.abs(T1 - prevPeriod) <= 1) cont = prevGain;
    else if (Math.abs(T1 - prevPeriod) <= 2 && 5 * k * k < T0) cont = f(0.5 * prevGain);
    else cont = 0;
    let thresh = f(f(f(0.7) * g0) - cont);
    thresh = f(0.3) > thresh ? f(0.3) : thresh;
    // Bias against very high pitch (very short period) to avoid false-positives
    // due to short-term correlation
    if (T1 < 3 * minperiod) {
      thresh = f(f(f(0.85) * g0) - cont);
      thresh = f(0.4) > thresh ? f(0.4) : thresh;
    } else if (T1 < 2 * minperiod) {
      thresh = f(f(f(0.9) * g0) - cont);
      thresh = f(0.5) > thresh ? f(0.5) : thresh;
    }
    if (g1 > thresh) {
      bestXy = xy;
      bestYy = yy;
      T = T1;
      g = g1;
    }
  }
  bestXy = 0 > bestXy ? 0 : bestXy;
  let pg;
  if (bestYy <= bestXy) pg = 1;
  else pg = f(bestXy / f(bestYy + 1));
  for (let k = 0; k < 3; k++) XC3[k] = celtInnerProd(x, xo, x, xo - (T + k - 1), N);
  let offset;
  if (f(XC3[2] - XC3[0]) > f(f(0.7) * f(XC3[1] - XC3[0]))) offset = 1;
  else if (f(XC3[0] - XC3[2]) > f(f(0.7) * f(XC3[1] - XC3[2]))) offset = -1;
  else offset = 0;
  if (pg > g) pg = g;
  T0io[0] = 2 * T + offset;
  if (T0io[0] < minperiod0) T0io[0] = minperiod0;
  return pg;
}

/**
 * celt_udiv for small non-negative operands.
 * @param {number} n @param {number} d
 */
function celtUdivPitch(n, d) {
  return Math.floor(n / d);
}
