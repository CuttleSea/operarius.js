// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// PVQ codeword decoding.
// Ported from libopus 1.6.1 (celt/cwrs.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2009 Xiph.Org Foundation
   Copyright (c) 2007-2009 Timothy B. Terriberry
   Written by Timothy B. Terriberry and Jean-Marc Valin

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

// Decoding of PVQ codewords (RFC 6716 §4.3.4.2): the index of a vector of N
// integers with K pulses, among V(N,K) codewords, to the vector itself.

import { PVQ_U_DATA as U, PVQ_U_ROW as ROW } from './tables.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */

/**
 * CELT_PVQ_U(n, k): U(N,K) = U(K,N), the number of codewords with K pulses
 * and a non-negative first value, from the precomputed rows.
 * @param {number} n
 * @param {number} k
 */
function pvqU(n, k) {
  return n < k ? U[ROW[n] + k] : U[ROW[k] + n];
}

/**
 * CELT_PVQ_V(n, k): the number of PVQ codewords for N dimensions and K pulses.
 * @param {number} n
 * @param {number} k
 */
export function pvqV(n, k) {
  return (pvqU(n, k) + pvqU(n, k + 1)) >>> 0;
}

/**
 * cwrsi: codeword index i to the pulse vector y; returns sum(y^2).
 * @param {number} n > 1
 * @param {number} k > 0
 * @param {number} i
 * @param {Int32Array} y
 */
function cwrsi(n, k, i, y) {
  let p, s, k0, val;
  let yy = 0;
  let yi = 0;
  i >>>= 0;
  while (n > 2) {
    // Lots of pulses case:
    if (k >= n) {
      const row = ROW[n];
      // Are the pulses in this dimension negative?
      p = U[row + k + 1];
      s = -(i >= p);
      i = (i - (p & s)) >>> 0;
      // Count how many pulses were placed in this dimension.
      k0 = k;
      const q = U[row + n];
      if (q > i) {
        k = n;
        do p = U[ROW[--k] + n];
        while (p > i);
      } else {
        for (p = U[row + k]; p > i; p = U[row + k]) k--;
      }
      i = (i - p) >>> 0;
      val = ((k0 - k + s) ^ s) << 16 >> 16;
      y[yi++] = val;
      yy += val * val;
    } else {
      // Lots of dimensions case:
      // Are there any pulses in this dimension at all?
      p = U[ROW[k] + n];
      const q = U[ROW[k + 1] + n];
      if (p <= i && i < q) {
        i = (i - p) >>> 0;
        y[yi++] = 0;
      } else {
        // Are the pulses in this dimension negative?
        s = -(i >= q);
        i = (i - (q & s)) >>> 0;
        // Count how many pulses were placed in this dimension.
        k0 = k;
        do p = U[ROW[--k] + n];
        while (p > i);
        i = (i - p) >>> 0;
        val = ((k0 - k + s) ^ s) << 16 >> 16;
        y[yi++] = val;
        yy += val * val;
      }
    }
    n--;
  }
  // n == 2
  p = 2 * k + 1;
  s = -(i >= p);
  i = (i - (p & s)) >>> 0;
  k0 = k;
  k = (i + 1) >>> 1;
  if (k) i = (i - (2 * k - 1)) >>> 0;
  val = ((k0 - k + s) ^ s) << 16 >> 16;
  y[yi++] = val;
  yy += val * val;
  // n == 1
  s = -(i | 0);
  val = ((k + s) ^ s) << 16 >> 16;
  y[yi] = val;
  yy += val * val;
  return Math.fround(yy);
}

/**
 * decode_pulses: read a PVQ codeword and expand it into y (n entries).
 * Returns sum(y^2) as a float.
 * @param {Int32Array} y
 * @param {number} n
 * @param {number} k
 * @param {EcDec} dec
 */
export function decodePulses(y, n, k, dec) {
  return cwrsi(n, k, dec.uint(pvqV(n, k)), y);
}

/**
 * icwrs: the index of the pulse vector y (n > 1) among the PVQ codewords.
 * @param {number} n
 * @param {Int32Array} y @param {number} yo
 */
function icwrs(n, y, yo) {
  let j = n - 1;
  let i = y[yo + j] < 0 ? 1 : 0;
  let k = Math.abs(y[yo + j]);
  do {
    j--;
    i = (i + pvqU(n - j, k)) >>> 0;
    k += Math.abs(y[yo + j]);
    if (y[yo + j] < 0) i = (i + pvqU(n - j, k + 1)) >>> 0;
  } while (j > 0);
  return i;
}

/**
 * encode_pulses: code the pulse vector y (n dimensions, k pulses).
 * @param {Int32Array} y @param {number} yo
 * @param {number} n
 * @param {number} k
 * @param {import('../core/entenc.js').EcEnc} enc
 */
export function encodePulses(y, yo, n, k, enc) {
  enc.uint(icwrs(n, y, yo), pvqV(n, k));
}
