// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// PVQ decoding, spreading and renormalisation.
// Ported from libopus 1.6.1 (celt/vq.c).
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

// PVQ decoding (alg_unquant), spreading rotations and renormalisation.

import { decodePulses, encodePulses } from './cwrs.js';
import { celtAtan2pNorm, celtCosNorm, celtUdiv } from './mathops.js';
import { celtInnerProd } from './pitch.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */
/** @typedef {import('../core/entenc.js').EcEnc} EcEnc */

const f = Math.fround;

export const SPREAD_NONE = 0;
export const SPREAD_LIGHT = 1;
export const SPREAD_NORMAL = 2;
export const SPREAD_AGGRESSIVE = 3;

const SPREAD_FACTOR = [15, 10, 5];
const EPSILON = f(1e-15);

/**
 * exp_rotation1
 * @param {Float32Array} X @param {number} xo
 * @param {number} len
 * @param {number} stride
 * @param {number} c
 * @param {number} s
 */
function expRotation1(X, xo, len, stride, c, s) {
  const ms = -s;
  let p = xo;
  for (let i = 0; i < len - stride; i++) {
    const x1 = X[p];
    const x2 = X[p + stride];
    X[p + stride] = f(f(c * x2) + f(s * x1));
    X[p++] = f(f(c * x1) + f(ms * x2));
  }
  p = xo + len - 2 * stride - 1;
  for (let i = len - 2 * stride - 1; i >= 0; i--) {
    const x1 = X[p];
    const x2 = X[p + stride];
    X[p + stride] = f(f(c * x2) + f(s * x1));
    X[p--] = f(f(c * x1) + f(ms * x2));
  }
}

/**
 * exp_rotation: the spreading rotation (dir < 0 undoes the encoder's).
 * @param {Float32Array} X @param {number} xo
 * @param {number} len
 * @param {number} dir
 * @param {number} stride
 * @param {number} K
 * @param {number} spread
 */
export function expRotation(X, xo, len, dir, stride, K, spread) {
  if (2 * K >= len || spread === SPREAD_NONE) return;
  const factor = SPREAD_FACTOR[spread - 1];
  const gain = f(len / (len + factor * K));
  const theta = f(0.5 * f(gain * gain));
  const c = celtCosNorm(theta);
  const s = celtCosNorm(f(1 - theta)); //  sin(theta)
  let stride2 = 0;
  if (len >= 8 * stride) {
    stride2 = 1;
    // This is just a simple (equivalent) way of computing sqrt(len/stride) with rounding.
    // It's basically incrementing long as (stride2+0.5)^2 < len/stride.
    while ((stride2 * stride2 + stride2) * stride + (stride >> 2) < len) stride2++;
  }
  len = celtUdiv(len, stride);
  for (let i = 0; i < stride; i++) {
    if (dir < 0) {
      if (stride2) expRotation1(X, xo + i * len, len, stride2, s, c);
      expRotation1(X, xo + i * len, len, 1, c, s);
    } else {
      expRotation1(X, xo + i * len, len, 1, c, -s);
      if (stride2) expRotation1(X, xo + i * len, len, stride2, s, -c);
    }
  }
}

/**
 * normalise_residual: the integer codeword scaled to norm `gain`.
 * @param {Int32Array} iy
 * @param {Float32Array} X @param {number} xo
 * @param {number} N
 * @param {number} Ryy
 * @param {number} gain
 */
function normaliseResidual(iy, X, xo, N, Ryy, gain) {
  const g = f(f(1 / f(Math.sqrt(Ryy))) * gain);
  let i = 0;
  do X[xo + i] = f(iy[i] * g);
  while (++i < N);
}

/**
 * extract_collapse_mask: which of the B blocks received pulses.
 * @param {Int32Array} iy
 * @param {number} N
 * @param {number} B
 */
function extractCollapseMask(iy, N, B) {
  if (B <= 1) return 1;
  const N0 = celtUdiv(N, B);
  let mask = 0;
  let i = 0;
  do {
    let tmp = 0;
    let j = 0;
    do tmp |= iy[i * N0 + j];
    while (++j < N0);
    mask |= (tmp !== 0 ? 1 : 0) << i;
  } while (++i < B);
  return mask;
}

/**
 * alg_unquant: decode K pulses over N dimensions into X with norm `gain`;
 * returns the collapse mask.
 * @param {Float32Array} X @param {number} xo
 * @param {number} N
 * @param {number} K
 * @param {number} spread
 * @param {number} B
 * @param {EcDec} dec
 * @param {number} gain
 * @param {Int32Array} iy scratch, N entries
 */
export function algUnquant(X, xo, N, K, spread, B, dec, gain, iy) {
  const Ryy = decodePulses(iy, N, K, dec);
  normaliseResidual(iy, X, xo, N, Ryy, gain);
  expRotation(X, xo, N, -1, B, K, spread);
  return extractCollapseMask(iy, N, B);
}

/**
 * renormalise_vector: scale X to norm `gain`.
 * @param {Float32Array} X @param {number} xo
 * @param {number} N
 * @param {number} gain
 */
export function renormaliseVector(X, xo, N, gain) {
  const E = f(EPSILON + celtInnerProd(X, xo, X, xo, N));
  const g = f(f(1 / f(Math.sqrt(E))) * gain);
  for (let i = 0; i < N; i++) X[xo + i] = f(g * X[xo + i]);
}

/** The largest band, in coefficients (8 short blocks of band 20), plus 3. */
const MAX_PVQ = 8 * (100 - 78) + 3;
const PVQ_Y = new Float32Array(MAX_PVQ);
const PVQ_SIGN = new Int32Array(MAX_PVQ);

/**
 * op_pvq_search (libopus's portable C version): the pulse vector of K pulses
 * closest in direction to X. X is left as |X| (as in libopus). Returns the
 * float energy sum(iy^2) accumulated the way the search does.
 * @param {Float32Array} X @param {number} xo
 * @param {Int32Array} iy N entries out
 * @param {number} K
 * @param {number} N
 * @returns {number}
 */
export function opPvqSearchC(X, xo, iy, K, N) {
  const y = PVQ_Y;
  const signx = PVQ_SIGN;
  // Get rid of the sign
  let sum = 0;
  let j = 0;
  do {
    signx[j] = X[xo + j] < 0 ? 1 : 0;
    X[xo + j] = Math.abs(X[xo + j]);
    iy[j] = 0;
    y[j] = 0;
  } while (++j < N);
  let xy = 0;
  let yy = 0;
  let pulsesLeft = K;
  // Do a pre-search by projecting on the pyramid
  if (K > N >> 1) {
    j = 0;
    do sum = f(sum + X[xo + j]);
    while (++j < N);
    // If X is too small, just replace it with a pulse at 0
    // Prevents infinities and NaNs from causing too many pulses
    // to be allocated. 64 is an approximation of infinity here.
    if (!(sum > EPSILON && sum < 64)) {
      X[xo] = 1;
      j = 1;
      do X[xo + j] = 0;
      while (++j < N);
      sum = 1;
    }
    // Using K+e with e < 1 guarantees we cannot get more than K pulses.
    const rcp = f(f(K + f(0.8)) * f(1 / sum));
    j = 0;
    do {
      iy[j] = Math.floor(f(rcp * X[xo + j]));
      y[j] = iy[j];
      yy = f(yy + f(y[j] * y[j]));
      xy = f(xy + f(X[xo + j] * y[j]));
      y[j] *= 2;
      pulsesLeft -= iy[j];
    } while (++j < N);
  }
  // This should never happen, but just in case it does (e.g. on silence)
  // we fill the first bin with pulses.
  if (pulsesLeft > N + 3) {
    const tmp = pulsesLeft;
    yy = f(yy + f(tmp * tmp));
    yy = f(yy + f(tmp * y[0]));
    iy[0] += pulsesLeft;
    pulsesLeft = 0;
  }
  for (let i = 0; i < pulsesLeft; i++) {
    let bestId = 0;
    // The squared magnitude term gets added anyway, so we might as well
    // add it outside the loop
    yy = f(yy + 1);
    // Calculations for position 0 are out of the loop
    let Rxy = f(xy + X[xo]);
    // We're multiplying y[j] by two so we don't have to do it here
    let Ryy = f(yy + y[0]);
    // Approximate score: we maximise Rxy/sqrt(Ryy)
    Rxy = f(Rxy * Rxy);
    let bestDen = Ryy;
    let bestNum = Rxy;
    j = 1;
    do {
      Rxy = f(xy + X[xo + j]);
      Ryy = f(yy + y[j]);
      Rxy = f(Rxy * Rxy);
      // The idea is to check for num/den >= best_num/best_den, but that way
      // we can do it without any division
      if (f(bestDen * Rxy) > f(Ryy * bestNum)) {
        bestDen = Ryy;
        bestNum = Rxy;
        bestId = j;
      }
    } while (++j < N);
    // Updating the sums of the new pulse(s)
    xy = f(xy + X[xo + bestId]);
    yy = f(yy + y[bestId]);
    // Only now that we've made the final choice, update y/iy
    y[bestId] += 2;
    iy[bestId]++;
  }
  // Put the original sign back
  j = 0;
  do iy[j] = (iy[j] ^ -signx[j]) + signx[j];
  while (++j < N);
  return yy;
}

/**
 * @typedef {(X: Float32Array, xo: number, iy: Int32Array, K: number, N: number) => number} PvqSearch
 */

/** @type {PvqSearch} */
let pvqSearch = opPvqSearchC;

/**
 * Replace the PVQ search (testing seam, not part of the public API): the
 * test harness installs an emulation of the x86 SSE2 search of the reference
 * build, whose approximate reciprocals are specific to the CPU, to compare
 * the encoder's output byte for byte. null restores the portable search.
 * @param {PvqSearch | null} fn
 */
export function setPvqSearchForTesting(fn) {
  pvqSearch = fn ?? opPvqSearchC;
}

/**
 * alg_quant: code X (N dimensions) with K pulses; with resynth, X is replaced
 * by the quantised vector of norm `gain`. Returns the collapse mask.
 * @param {Float32Array} X @param {number} xo
 * @param {number} N
 * @param {number} K
 * @param {number} spread
 * @param {number} B
 * @param {EcEnc} enc
 * @param {number} gain
 * @param {number} resynth
 * @param {Int32Array} iy scratch, N + 3 entries
 */
export function algQuant(X, xo, N, K, spread, B, enc, gain, resynth, iy) {
  expRotation(X, xo, N, 1, B, K, spread);
  const yy = pvqSearch(X, xo, iy, K, N);
  const collapseMask = extractCollapseMask(iy, N, B);
  encodePulses(iy, 0, N, K, enc);
  if (resynth) {
    normaliseResidual(iy, X, xo, N, yy, gain);
    expRotation(X, xo, N, -1, B, K, spread);
  }
  return collapseMask;
}

const ITHETA_SCALE = f(65536 * 16384);

/**
 * stereo_itheta: the angle between the energies of X and Y (or of X+Y and
 * X-Y when stereo), in Q30 of a quarter turn.
 * @param {Float32Array} X @param {number} xo
 * @param {Float32Array} Y @param {number} yo
 * @param {number} stereo
 * @param {number} N
 */
export function stereoItheta(X, xo, Y, yo, stereo, N) {
  let Emid = 0;
  let Eside = 0;
  if (stereo) {
    for (let i = 0; i < N; i++) {
      const m = f(X[xo + i] + Y[yo + i]);
      const s = f(X[xo + i] - Y[yo + i]);
      Emid = f(Emid + f(m * m));
      Eside = f(Eside + f(s * s));
    }
  } else {
    Emid = celtInnerProd(X, xo, X, xo, N);
    Eside = celtInnerProd(Y, yo, Y, yo, N);
  }
  const mid = f(Math.sqrt(Emid));
  const side = f(Math.sqrt(Eside));
  return Math.floor(f(0.5 + f(ITHETA_SCALE * celtAtan2pNorm(side, mid))));
}
