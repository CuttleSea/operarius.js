// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The FFT of the inverse MDCT.
// Ported from libopus 1.6.1 (celt/kiss_fft.c).
// libopus's copyright notice and licence, which this file keeps:
/*Copyright (c) 2003-2004, Mark Borgerding
  Lots of modifications by Jean-Marc Valin
  Copyright (c) 2005-2007, Xiph.Org Foundation
  Copyright (c) 2008,      Xiph.Org Foundation, CSIRO

  All rights reserved.

  Redistribution and use in source and binary forms, with or without
   modification, are permitted provided that the following conditions are met:

    * Redistributions of source code must retain the above copyright notice,
       this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright notice,
       this list of conditions and the following disclaimer in the
       documentation and/or other materials provided with the distribution.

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

// This code is originally from Mark Borgerding's KISS-FFT but has been
// heavily modified to better suit Opus.
//
// The in-place mixed-radix FFT (radix 2, 3, 4, 5) used by the inverse MDCT.
// Complex values are interleaved (re, im) in a Float32Array; `o` is the float
// index of complex element 0. Every float operation is rounded as in C.

import { FFT_TWIDDLES as TW } from './tables.js';

const f = Math.fround;

/**
 * A plan: nfft, shift and the radix factors (kiss_fft_state).
 * @typedef {{ nfft: number, shift: number, factors: Int16Array }} FftState
 */

/**
 * @param {Float32Array} b
 * @param {number} o float index of Fout[0]
 * @param {number} n
 */
function bfly2(b, o, n) {
  const tw = f(0.7071067812);
  for (let i = 0; i < n; i++) {
    const p = o + 16 * i; // Fout = o, Fout2 = Fout + 4 complex
    const q = p + 8;
    let tr, ti;
    // k = 0
    tr = b[q]; ti = b[q + 1];
    b[q] = f(b[p] - tr); b[q + 1] = f(b[p + 1] - ti);
    b[p] = f(b[p] + tr); b[p + 1] = f(b[p + 1] + ti);
    // k = 1
    tr = f(f(b[q + 2] + b[q + 3]) * tw);
    ti = f(f(b[q + 3] - b[q + 2]) * tw);
    b[q + 2] = f(b[p + 2] - tr); b[q + 3] = f(b[p + 3] - ti);
    b[p + 2] = f(b[p + 2] + tr); b[p + 3] = f(b[p + 3] + ti);
    // k = 2
    tr = b[q + 5]; ti = -b[q + 4];
    b[q + 4] = f(b[p + 4] - tr); b[q + 5] = f(b[p + 5] - ti);
    b[p + 4] = f(b[p + 4] + tr); b[p + 5] = f(b[p + 5] + ti);
    // k = 3
    tr = f(f(b[q + 7] - b[q + 6]) * tw);
    ti = f(-f(b[q + 7] + b[q + 6]) * tw);
    b[q + 6] = f(b[p + 6] - tr); b[q + 7] = f(b[p + 7] - ti);
    b[p + 6] = f(b[p + 6] + tr); b[p + 7] = f(b[p + 7] + ti);
  }
}

/**
 * @param {Float32Array} b
 * @param {number} o
 * @param {number} fstride
 * @param {number} m
 * @param {number} n
 * @param {number} mm
 */
function bfly4(b, o, fstride, m, n, mm) {
  if (m === 1) {
    // Degenerate case where all the twiddles are 1.
    for (let i = 0; i < n; i++) {
      const p = o + 8 * i;
      const s0r = f(b[p] - b[p + 4]), s0i = f(b[p + 1] - b[p + 5]);
      b[p] = f(b[p] + b[p + 4]); b[p + 1] = f(b[p + 1] + b[p + 5]);
      let s1r = f(b[p + 2] + b[p + 6]), s1i = f(b[p + 3] + b[p + 7]);
      b[p + 4] = f(b[p] - s1r); b[p + 5] = f(b[p + 1] - s1i);
      b[p] = f(b[p] + s1r); b[p + 1] = f(b[p + 1] + s1i);
      s1r = f(b[p + 2] - b[p + 6]); s1i = f(b[p + 3] - b[p + 7]);
      b[p + 2] = f(s0r + s1i);
      b[p + 3] = f(s0i - s1r);
      b[p + 6] = f(s0r - s1i);
      b[p + 7] = f(s0i + s1r);
    }
    return;
  }
  const m2 = 2 * m, m3 = 3 * m;
  for (let i = 0; i < n; i++) {
    let p = o + 2 * i * mm;
    let t1 = 0, t2 = 0, t3 = 0;
    for (let j = 0; j < m; j++) {
      const a1 = p + 2 * m, a2 = p + 2 * m2, a3 = p + 2 * m3;
      const s0r = f(f(b[a1] * TW[t1]) - f(b[a1 + 1] * TW[t1 + 1]));
      const s0i = f(f(b[a1] * TW[t1 + 1]) + f(b[a1 + 1] * TW[t1]));
      const s1r = f(f(b[a2] * TW[t2]) - f(b[a2 + 1] * TW[t2 + 1]));
      const s1i = f(f(b[a2] * TW[t2 + 1]) + f(b[a2 + 1] * TW[t2]));
      const s2r = f(f(b[a3] * TW[t3]) - f(b[a3 + 1] * TW[t3 + 1]));
      const s2i = f(f(b[a3] * TW[t3 + 1]) + f(b[a3 + 1] * TW[t3]));
      const s5r = f(b[p] - s1r), s5i = f(b[p + 1] - s1i);
      b[p] = f(b[p] + s1r); b[p + 1] = f(b[p + 1] + s1i);
      const s3r = f(s0r + s2r), s3i = f(s0i + s2i);
      const s4r = f(s0r - s2r), s4i = f(s0i - s2i);
      b[a2] = f(b[p] - s3r); b[a2 + 1] = f(b[p + 1] - s3i);
      t1 += 2 * fstride;
      t2 += 4 * fstride;
      t3 += 6 * fstride;
      b[p] = f(b[p] + s3r); b[p + 1] = f(b[p + 1] + s3i);
      b[a1] = f(s5r + s4i);
      b[a1 + 1] = f(s5i - s4r);
      b[a3] = f(s5r - s4i);
      b[a3 + 1] = f(s5i + s4r);
      p += 2;
    }
  }
}

/**
 * @param {Float32Array} b
 * @param {number} o
 * @param {number} fstride
 * @param {number} m
 * @param {number} n
 * @param {number} mm
 */
function bfly3(b, o, fstride, m, n, mm) {
  const m2 = 2 * m;
  const epi3i = TW[2 * fstride * m + 1];
  for (let i = 0; i < n; i++) {
    let p = o + 2 * i * mm;
    let t1 = 0, t2 = 0;
    let k = m;
    do {
      const a1 = p + 2 * m, a2 = p + 2 * m2;
      const s1r = f(f(b[a1] * TW[t1]) - f(b[a1 + 1] * TW[t1 + 1]));
      const s1i = f(f(b[a1] * TW[t1 + 1]) + f(b[a1 + 1] * TW[t1]));
      const s2r = f(f(b[a2] * TW[t2]) - f(b[a2 + 1] * TW[t2 + 1]));
      const s2i = f(f(b[a2] * TW[t2 + 1]) + f(b[a2 + 1] * TW[t2]));
      const s3r = f(s1r + s2r), s3i = f(s1i + s2i);
      let s0r = f(s1r - s2r), s0i = f(s1i - s2i);
      t1 += 2 * fstride;
      t2 += 4 * fstride;
      b[a1] = f(b[p] - f(s3r * 0.5));
      b[a1 + 1] = f(b[p + 1] - f(s3i * 0.5));
      s0r = f(s0r * epi3i);
      s0i = f(s0i * epi3i);
      b[p] = f(b[p] + s3r); b[p + 1] = f(b[p + 1] + s3i);
      b[a2] = f(b[a1] + s0i);
      b[a2 + 1] = f(b[a1 + 1] - s0r);
      b[a1] = f(b[a1] - s0i);
      b[a1 + 1] = f(b[a1 + 1] + s0r);
      p += 2;
    } while (--k);
  }
}

/**
 * @param {Float32Array} b
 * @param {number} o
 * @param {number} fstride
 * @param {number} m
 * @param {number} n
 * @param {number} mm
 */
function bfly5(b, o, fstride, m, n, mm) {
  const yar = TW[2 * fstride * m], yai = TW[2 * fstride * m + 1];
  const ybr = TW[4 * fstride * m], ybi = TW[4 * fstride * m + 1];
  for (let i = 0; i < n; i++) {
    const base = o + 2 * i * mm;
    let p0 = base, p1 = base + 2 * m, p2 = base + 4 * m, p3 = base + 6 * m, p4 = base + 8 * m;
    for (let u = 0; u < m; u++) {
      const s0r = b[p0], s0i = b[p0 + 1];
      const w1 = 2 * u * fstride, w2 = 4 * u * fstride, w3 = 6 * u * fstride, w4 = 8 * u * fstride;
      const s1r = f(f(b[p1] * TW[w1]) - f(b[p1 + 1] * TW[w1 + 1]));
      const s1i = f(f(b[p1] * TW[w1 + 1]) + f(b[p1 + 1] * TW[w1]));
      const s2r = f(f(b[p2] * TW[w2]) - f(b[p2 + 1] * TW[w2 + 1]));
      const s2i = f(f(b[p2] * TW[w2 + 1]) + f(b[p2 + 1] * TW[w2]));
      const s3r = f(f(b[p3] * TW[w3]) - f(b[p3 + 1] * TW[w3 + 1]));
      const s3i = f(f(b[p3] * TW[w3 + 1]) + f(b[p3 + 1] * TW[w3]));
      const s4r = f(f(b[p4] * TW[w4]) - f(b[p4 + 1] * TW[w4 + 1]));
      const s4i = f(f(b[p4] * TW[w4 + 1]) + f(b[p4 + 1] * TW[w4]));
      const s7r = f(s1r + s4r), s7i = f(s1i + s4i);
      const s10r = f(s1r - s4r), s10i = f(s1i - s4i);
      const s8r = f(s2r + s3r), s8i = f(s2i + s3i);
      const s9r = f(s2r - s3r), s9i = f(s2i - s3i);
      b[p0] = f(b[p0] + f(s7r + s8r));
      b[p0 + 1] = f(b[p0 + 1] + f(s7i + s8i));
      const s5r = f(s0r + f(f(s7r * yar) + f(s8r * ybr)));
      const s5i = f(s0i + f(f(s7i * yar) + f(s8i * ybr)));
      const s6r = f(f(s10i * yai) + f(s9i * ybi));
      const s6i = -f(f(s10r * yai) + f(s9r * ybi));
      b[p1] = f(s5r - s6r); b[p1 + 1] = f(s5i - s6i);
      b[p4] = f(s5r + s6r); b[p4 + 1] = f(s5i + s6i);
      const s11r = f(s0r + f(f(s7r * ybr) + f(s8r * yar)));
      const s11i = f(s0i + f(f(s7i * ybr) + f(s8i * yar)));
      const s12r = f(f(s9i * yai) - f(s10i * ybi));
      const s12i = f(f(s10r * ybi) - f(s9r * yai));
      b[p2] = f(s11r + s12r); b[p2 + 1] = f(s11i + s12i);
      b[p3] = f(s11r - s12r); b[p3 + 1] = f(s11i - s12i);
      p0 += 2; p1 += 2; p2 += 2; p3 += 2; p4 += 2;
    }
  }
}

const FSTRIDE = new Int32Array(8);

/**
 * opus_fft_impl: in-place FFT of the (bit-reversed) data at b[o..].
 * @param {FftState} st
 * @param {Float32Array} b
 * @param {number} o
 */
export function fftImpl(st, b, o) {
  const factors = st.factors;
  const shift = st.shift > 0 ? st.shift : 0;
  FSTRIDE[0] = 1;
  let L = 0;
  let m;
  do {
    const p = factors[2 * L];
    m = factors[2 * L + 1];
    FSTRIDE[L + 1] = FSTRIDE[L] * p;
    L++;
  } while (m !== 1);
  m = factors[2 * L - 1];
  for (let i = L - 1; i >= 0; i--) {
    const m2 = i !== 0 ? factors[2 * i - 1] : 1;
    switch (factors[2 * i]) {
      case 2: bfly2(b, o, FSTRIDE[i]); break;
      case 4: bfly4(b, o, FSTRIDE[i] << shift, m, FSTRIDE[i], m2); break;
      case 3: bfly3(b, o, FSTRIDE[i] << shift, m, FSTRIDE[i], m2); break;
      case 5: bfly5(b, o, FSTRIDE[i] << shift, m, FSTRIDE[i], m2); break;
    }
    m = m2;
  }
}
