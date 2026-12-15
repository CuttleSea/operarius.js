// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// LPC analysis and filters (PLC).
// Ported from libopus 1.6.1 (celt/celt_lpc.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2009-2010 Xiph.Org Foundation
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

// LPC analysis and filters for the pitch-based packet loss concealment.
// celt_fir and celt_iir use xcorr_kernel, which the reference build runs in
// its SSE form (see pitch.js), so its summation order is kept here.

import { celtPitchXcorr, xcorrKernel } from './pitch.js';

const f = Math.fround;

/**
 * _celt_lpc: Levinson-Durbin recursion, LPC coefficients from autocorrelation.
 * @param {Float32Array} lpc output, p coefficients from lo
 * @param {Float32Array} ac p+1 values
 * @param {number} p
 * @param {number} [lo] offset of the output in lpc
 */
export function celtLpc(lpc, ac, p, lo = 0) {
  let error = ac[0];
  lpc.fill(0, lo, lo + p);
  if (ac[0] > f(1e-10)) {
    for (let i = 0; i < p; i++) {
      // Sum up this iteration's reflection coefficient
      let rr = 0;
      for (let j = 0; j < i; j++) rr = f(rr + f(lpc[lo + j] * ac[i - j]));
      rr = f(rr + ac[i + 1]);
      const r = -f(rr / error);
      // Update LPC coefficients and total error
      lpc[lo + i] = r;
      for (let j = 0; j < (i + 1) >> 1; j++) {
        const tmp1 = lpc[lo + j];
        const tmp2 = lpc[lo + i - 1 - j];
        lpc[lo + j] = f(tmp1 + f(r * tmp2));
        lpc[lo + i - 1 - j] = f(tmp2 + f(r * tmp1));
      }
      error = f(error - f(f(r * r) * error));
      // Bail out once we get 30 dB gain
      if (error <= f(f(0.001) * ac[0])) break;
    }
  }
}

const SUM = new Float32Array(4);

/**
 * celt_fir: y[i] = x[i] + sum_j num[j]*x[i-j-1]; x needs ord samples of history.
 * @param {Float32Array} x @param {number} xo
 * @param {Float32Array} num @param {number} no
 * @param {Float32Array} y @param {number} yo
 * @param {number} n
 * @param {number} ord
 * @param {Float32Array} rnum scratch, ord entries
 */
export function celtFir(x, xo, num, no, y, yo, n, ord, rnum) {
  for (let i = 0; i < ord; i++) rnum[i] = num[no + ord - i - 1];
  let i = 0;
  for (; i < n - 3; i += 4) {
    SUM[0] = x[xo + i];
    SUM[1] = x[xo + i + 1];
    SUM[2] = x[xo + i + 2];
    SUM[3] = x[xo + i + 3];
    xcorrKernel(rnum, 0, x, xo + i - ord, SUM, ord);
    y[yo + i] = SUM[0];
    y[yo + i + 1] = SUM[1];
    y[yo + i + 2] = SUM[2];
    y[yo + i + 3] = SUM[3];
  }
  for (; i < n; i++) {
    let sum = x[xo + i];
    for (let j = 0; j < ord; j++) sum = f(sum + f(rnum[j] * x[xo + i + j - ord]));
    y[yo + i] = sum;
  }
}

/**
 * celt_iir: all-pole filter 1/(1 + sum den[j] z^-j-1), in place allowed.
 * @param {Float32Array} x @param {number} xo
 * @param {Float32Array} den @param {number} dno
 * @param {Float32Array} yOut @param {number} yOo
 * @param {number} n
 * @param {number} ord a multiple of 4
 * @param {Float32Array} mem ord entries, updated
 * @param {Float32Array} rden scratch, ord entries
 * @param {Float32Array} y scratch, n+ord entries
 */
export function celtIir(x, xo, den, dno, yOut, yOo, n, ord, mem, rden, y) {
  for (let i = 0; i < ord; i++) rden[i] = den[dno + ord - i - 1];
  for (let i = 0; i < ord; i++) y[i] = -mem[ord - i - 1];
  y.fill(0, ord, n + ord);
  const d0 = den[dno], d1 = den[dno + 1], d2 = den[dno + 2];
  let i = 0;
  for (; i < n - 3; i += 4) {
    // Unroll by 4 as if it were an FIR filter
    SUM[0] = x[xo + i];
    SUM[1] = x[xo + i + 1];
    SUM[2] = x[xo + i + 2];
    SUM[3] = x[xo + i + 3];
    xcorrKernel(rden, 0, y, i, SUM, ord);
    // Patch up the result to compensate for the fact that this is an IIR
    let s0 = SUM[0], s1 = SUM[1], s2 = SUM[2], s3 = SUM[3];
    y[i + ord] = -s0;
    yOut[yOo + i] = s0;
    s1 = f(s1 + f(y[i + ord] * d0));
    y[i + ord + 1] = -s1;
    yOut[yOo + i + 1] = s1;
    s2 = f(s2 + f(y[i + ord + 1] * d0));
    s2 = f(s2 + f(y[i + ord] * d1));
    y[i + ord + 2] = -s2;
    yOut[yOo + i + 2] = s2;
    s3 = f(s3 + f(y[i + ord + 2] * d0));
    s3 = f(s3 + f(y[i + ord + 1] * d1));
    s3 = f(s3 + f(y[i + ord] * d2));
    y[i + ord + 3] = -s3;
    yOut[yOo + i + 3] = s3;
  }
  for (; i < n; i++) {
    let sum = x[xo + i];
    for (let j = 0; j < ord; j++) sum = f(sum - f(rden[j] * y[i + j]));
    y[i + ord] = sum;
    yOut[yOo + i] = sum;
  }
  for (let k = 0; k < ord; k++) mem[k] = yOut[yOo + n - k - 1];
}

/**
 * _celt_autocorr: ac[k] = sum x[i]*x[i-k], k = 0..lag, with an optional
 * window on both ends.
 * @param {Float32Array} x @param {number} xo
 * @param {Float32Array} ac lag+1 outputs
 * @param {Float32Array | null} window
 * @param {number} overlap
 * @param {number} lag
 * @param {number} n
 * @param {Float32Array} xx scratch, at least n samples (used when overlap > 0)
 */
export function celtAutocorr(x, xo, ac, window, overlap, lag, n, xx) {
  const fastN = n - lag;
  let xp = x;
  let xpo = xo;
  if (overlap !== 0 && window) {
    for (let i = 0; i < n; i++) xx[i] = x[xo + i];
    for (let i = 0; i < overlap; i++) {
      const w = window[i];
      xx[i] = f(x[xo + i] * w);
      xx[n - i - 1] = f(x[xo + n - i - 1] * w);
    }
    xp = xx;
    xpo = 0;
  }
  celtPitchXcorr(xp, xpo, xp, xpo, ac, 0, fastN, lag + 1);
  for (let k = 0; k <= lag; k++) {
    let d = 0;
    for (let i = k + fastN; i < n; i++) d = f(d + f(xp[xpo + i] * xp[xpo + i - k]));
    ac[k] = f(ac[k] + d);
  }
  return 0;
}

