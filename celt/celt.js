// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Shared CELT pieces: comb filter, tf table, caps.
// Ported from libopus 1.6.1 (celt/celt.c, celt/celt.h, celt/x86/pitch_sse.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2010 Xiph.Org Foundation
   Copyright (c) 2008 Gregory Maxwell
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

// Pieces of celt.c and celt.h shared by the decoder: the pitch post-filter
// (comb filter), the tf_select table, the band caps, the resampling factor
// and the small ICDF tables.
//
// The constant part of the comb filter is the SSE version of the reference
// x86-64 build (celt/x86/pitch_sse.c, (c) 2014 Cisco Systems, INC, written by
// XiangMingZhu WeiZhou MinPeng YanWang — same licence), which adds the two
// outer taps before adding them to the rest; its order is kept here.

import { CACHE_CAPS, EBANDS, MODE } from './tables.js';

const f = Math.fround;

export const COMBFILTER_MAXPERIOD = 1024;
export const COMBFILTER_MINPERIOD = 15;

export const TRIM_ICDF = new Uint8Array([126, 124, 119, 109, 87, 41, 19, 9, 4, 2, 0]);
export const SPREAD_ICDF = new Uint8Array([25, 23, 2, 0]);
export const TAPSET_ICDF = new Uint8Array([2, 1, 0]);

/**
 * TF change table, indexed [LM][4*isTransient + 2*tf_select + per_band_flag].
 * Positive values mean better frequency resolution.
 */
export const TF_SELECT_TABLE = [
  new Int8Array([0, -1, 0, -1, 0, -1, 0, -1]), // 2.5 ms
  new Int8Array([0, -1, 0, -2, 1, 0, 1, -1]), // 5 ms
  new Int8Array([0, -2, 0, -3, 2, 0, 1, -1]), // 10 ms
  new Int8Array([0, -2, 0, -3, 3, 0, 1, -1]), // 20 ms
];

const GAINS = [
  [f(0.3066406250), f(0.2170410156), f(0.1296386719)],
  [f(0.4638671875), f(0.2680664062), 0],
  [f(0.7998046875), f(0.1000976562), 0],
];

/**
 * resampling_factor: the decimation from 48 kHz to `rate`; 0 if unsupported.
 * @param {number} rate
 */
export function resamplingFactor(rate) {
  switch (rate) {
    case 48000: return 1;
    case 24000: return 2;
    case 16000: return 3;
    case 12000: return 4;
    case 8000: return 6;
    default: return 0;
  }
}

/**
 * init_caps: the most bits each band can use, in 1/8 bits.
 * @param {Int32Array} cap
 * @param {number} LM
 * @param {number} C
 */
export function initCaps(cap, LM, C) {
  const nb = MODE.nbEBands;
  for (let i = 0; i < nb; i++) {
    const N = (EBANDS[i + 1] - EBANDS[i]) << LM;
    cap[i] = ((CACHE_CAPS[nb * (2 * LM + C - 1) + i] + 64) * C * N) >> 2;
  }
}

/**
 * comb_filter_const (SSE order), y[j] for j in [0, N), N a multiple of 4.
 * y and x may be the same array (in place: then the filter is recursive).
 * @param {Float32Array} y @param {number} yo
 * @param {Float32Array} x @param {number} xo
 * @param {number} T
 * @param {number} N
 * @param {number} g10 @param {number} g11 @param {number} g12
 */
function combFilterConst(y, yo, x, xo, T, N, g10, g11, g12) {
  for (let i = 0; i < N - 3; i += 4) {
    for (let l = 0; l < 4; l++) {
      const j = xo + i + l;
      const a = f(x[j] + f(g10 * x[j - T]));
      const b = f(f(g11 * f(x[j - T + 1] + x[j - T - 1])) + f(g12 * f(x[j - T + 2] + x[j - T - 2])));
      // Written after all four lanes are read, as the SIMD store does.
      LANE[l] = f(a + b);
    }
    y[yo + i] = LANE[0];
    y[yo + i + 1] = LANE[1];
    y[yo + i + 2] = LANE[2];
    y[yo + i + 3] = LANE[3];
  }
}

const LANE = new Float32Array(4);

/**
 * comb_filter: the pitch pre/post-filter, cross-fading from (T0, g0,
 * tapset0) to (T1, g1, tapset1) over the overlap. x needs T+2 samples of
 * history before xo. In place when y === x and yo === xo.
 * @param {Float32Array} y @param {number} yo
 * @param {Float32Array} x @param {number} xo
 * @param {number} T0 @param {number} T1
 * @param {number} N
 * @param {number} g0 @param {number} g1
 * @param {number} tapset0 @param {number} tapset1
 * @param {Float32Array} window
 * @param {number} overlap
 */
export function combFilter(y, yo, x, xo, T0, T1, N, g0, g1, tapset0, tapset1, window, overlap) {
  const inPlace = x === y && xo === yo;
  if (g0 === 0 && g1 === 0) {
    if (!inPlace) move(y, yo, x, xo, N);
    return;
  }
  // When the gain is zero, T0 and/or T1 is set to zero. We need
  // to have then be at least 2 to avoid processing garbage data.
  T0 = Math.max(T0, COMBFILTER_MINPERIOD);
  T1 = Math.max(T1, COMBFILTER_MINPERIOD);
  const g00 = f(g0 * GAINS[tapset0][0]);
  const g01 = f(g0 * GAINS[tapset0][1]);
  const g02 = f(g0 * GAINS[tapset0][2]);
  const g10 = f(g1 * GAINS[tapset1][0]);
  const g11 = f(g1 * GAINS[tapset1][1]);
  const g12 = f(g1 * GAINS[tapset1][2]);
  let x1 = x[xo - T1 + 1];
  let x2 = x[xo - T1];
  let x3 = x[xo - T1 - 1];
  let x4 = x[xo - T1 - 2];
  // If the filter didn't change, we don't need the overlap
  if (g0 === g1 && T0 === T1 && tapset0 === tapset1) overlap = 0;
  let i = 0;
  for (; i < overlap; i++) {
    const x0 = x[xo + i - T1 + 2];
    const fw = f(window[i] * window[i]);
    const omf = f(1 - fw);
    let s = x[xo + i];
    s = f(s + f(f(omf * g00) * x[xo + i - T0]));
    s = f(s + f(f(omf * g01) * f(x[xo + i - T0 + 1] + x[xo + i - T0 - 1])));
    s = f(s + f(f(omf * g02) * f(x[xo + i - T0 + 2] + x[xo + i - T0 - 2])));
    s = f(s + f(f(fw * g10) * x2));
    s = f(s + f(f(fw * g11) * f(x1 + x3)));
    s = f(s + f(f(fw * g12) * f(x0 + x4)));
    y[yo + i] = s;
    x4 = x3;
    x3 = x2;
    x2 = x1;
    x1 = x0;
  }
  if (g1 === 0) {
    if (!inPlace) move(y, yo + overlap, x, xo + overlap, N - overlap);
    return;
  }
  // Compute the part with the constant filter.
  combFilterConst(y, yo + i, x, xo + i, T1, N - i, g10, g11, g12);
}

/**
 * OPUS_MOVE
 * @param {Float32Array} dst @param {number} d
 * @param {Float32Array} src @param {number} s
 * @param {number} n
 */
function move(dst, d, src, s, n) {
  if (dst === src) dst.copyWithin(d, s, s + n);
  else for (let j = 0; j < n; j++) dst[d + j] = src[s + j];
}
