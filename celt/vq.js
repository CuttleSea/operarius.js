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

import { decodePulses } from './cwrs.js';
import { celtCosNorm, celtUdiv } from './mathops.js';
import { celtInnerProd } from './pitch.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */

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
