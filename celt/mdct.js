// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Forward and inverse MDCT.
// Ported from libopus 1.6.1 (celt/mdct.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2008 Xiph.Org Foundation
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

// The inverse MDCT (clt_mdct_backward) of the static 48 kHz mode: a pre-rotation
// into bit-reversed order, an N/4-point complex FFT, a post-rotation and the
// windowed mirroring that performs the TDAC with the overlap. The forward MDCT
// (clt_mdct_forward, for the encoder) windows and folds the input, then
// pre-rotates, transforms and post-rotates the same way.

import { FFT0, FFT0_BITREV, FFT1, FFT1_BITREV, FFT2, FFT2_BITREV, FFT3, FFT3_BITREV, FFT_SCALE, MDCT_TRIG, MODE } from './tables.js';
import { fftImpl } from './kiss_fft.js';

const f = Math.fround;

const KFFT = [FFT0, FFT1, FFT2, FFT3];
const BITREV = [FFT0_BITREV, FFT1_BITREV, FFT2_BITREV, FFT3_BITREV];

/**
 * clt_mdct_backward. Reads N/2 coefficients from inp[io], io + stride, ...
 * (N = 1920 >> shift) and writes N/2 + overlap samples at out[oo]: the first
 * overlap of them are mixed with what out already holds there (TDAC).
 * @param {Float32Array} inp @param {number} io
 * @param {Float32Array} out @param {number} oo
 * @param {Float32Array} window overlap entries
 * @param {number} overlap
 * @param {number} shift 0..3
 * @param {number} stride
 */
export function mdctBackward(inp, io, out, oo, window, overlap, shift, stride) {
  let N = MODE.mdctN;
  let trig = 0;
  for (let i = 0; i < shift; i++) {
    N >>= 1;
    trig += N;
  }
  const N2 = N >> 1;
  const N4 = N >> 2;
  const t = MDCT_TRIG;
  // Pre-rotate
  {
    let xp1 = io;
    let xp2 = io + stride * (N2 - 1);
    const yp = oo + (overlap >> 1);
    const bitrev = BITREV[shift];
    for (let i = 0; i < N4; i++) {
      const rev = bitrev[i];
      const x1 = inp[xp1];
      const x2 = inp[xp2];
      const yr = f(f(x2 * t[trig + i]) + f(x1 * t[trig + N4 + i]));
      const yi = f(f(x1 * t[trig + i]) - f(x2 * t[trig + N4 + i]));
      // We swap real and imag because we use an FFT instead of an IFFT.
      out[yp + 2 * rev + 1] = yr;
      out[yp + 2 * rev] = yi;
      xp1 += 2 * stride;
      xp2 -= 2 * stride;
    }
  }
  fftImpl(KFFT[shift], out, oo + (overlap >> 1));
  // Post-rotate and de-shuffle from both ends of the buffer at once to make
  // it in-place.
  {
    let yp0 = oo + (overlap >> 1);
    let yp1 = oo + (overlap >> 1) + N2 - 2;
    // Loop to (N4+1)>>1 to handle odd N4. When N4 is odd, the
    // middle pair will be computed twice.
    for (let i = 0; i < (N4 + 1) >> 1; i++) {
      let re = out[yp0 + 1];
      let im = out[yp0];
      let t0 = t[trig + i];
      let t1 = t[trig + N4 + i];
      let yr = f(f(re * t0) + f(im * t1));
      let yi = f(f(re * t1) - f(im * t0));
      re = out[yp1 + 1];
      im = out[yp1];
      out[yp0] = yr;
      out[yp1 + 1] = yi;
      t0 = t[trig + N4 - i - 1];
      t1 = t[trig + N2 - i - 1];
      yr = f(f(re * t0) + f(im * t1));
      yi = f(f(re * t1) - f(im * t0));
      out[yp1] = yr;
      out[yp0 + 1] = yi;
      yp0 += 2;
      yp1 -= 2;
    }
  }
  // Mirror on both sides for TDAC
  {
    let xp1 = oo + overlap - 1;
    let yp1 = oo;
    let wp1 = 0;
    let wp2 = overlap - 1;
    for (let i = 0; i < overlap / 2; i++) {
      const x1 = out[xp1];
      const x2 = out[yp1];
      out[yp1++] = f(f(x2 * window[wp2]) - f(x1 * window[wp1]));
      out[xp1--] = f(f(x2 * window[wp1]) + f(x1 * window[wp2]));
      wp1++;
      wp2--;
    }
  }
}

/** Scratch of mdctForward: the folded input (N/2) and the FFT data (N/2). */
const FOLD = new Float32Array(MODE.mdctN >> 1);
const FFTBUF = new Float32Array(MODE.mdctN >> 1);

/**
 * clt_mdct_forward. Reads N/2 + overlap samples at inp[io] (N = 1920 >> shift)
 * and writes N/2 coefficients at out[oo], oo + stride, ...
 * @param {Float32Array} inp @param {number} io
 * @param {Float32Array} out @param {number} oo
 * @param {Float32Array} window overlap entries
 * @param {number} overlap
 * @param {number} shift 0..3
 * @param {number} stride
 */
export function mdctForward(inp, io, out, oo, window, overlap, shift, stride) {
  let N = MODE.mdctN;
  let trig = 0;
  for (let i = 0; i < shift; i++) {
    N >>= 1;
    trig += N;
  }
  const N2 = N >> 1;
  const N4 = N >> 2;
  const t = MDCT_TRIG;
  const scale = FFT_SCALE[shift];
  const fbuf = FOLD;
  // Consider the input to be composed of four blocks: [a, b, c, d]
  // Window, shuffle, fold
  {
    let xp1 = io + (overlap >> 1);
    let xp2 = io + N2 - 1 + (overlap >> 1);
    let yp = 0;
    let wp1 = overlap >> 1;
    let wp2 = (overlap >> 1) - 1;
    let i = 0;
    for (; i < (overlap + 3) >> 2; i++) {
      // Real part arranged as -d-cR, Imag part arranged as -b+aR
      fbuf[yp++] = f(f(inp[xp1 + N2] * window[wp2]) + f(inp[xp2] * window[wp1]));
      fbuf[yp++] = f(f(inp[xp1] * window[wp1]) - f(inp[xp2 - N2] * window[wp2]));
      xp1 += 2;
      xp2 -= 2;
      wp1 += 2;
      wp2 -= 2;
    }
    wp1 = 0;
    wp2 = overlap - 1;
    for (; i < N4 - ((overlap + 3) >> 2); i++) {
      // Real part arranged as a-bR, Imag part arranged as -c-dR
      fbuf[yp++] = inp[xp2];
      fbuf[yp++] = inp[xp1];
      xp1 += 2;
      xp2 -= 2;
    }
    for (; i < N4; i++) {
      // Real part arranged as a-bR, Imag part arranged as -c-dR
      fbuf[yp++] = f(-f(inp[xp1 - N2] * window[wp1]) + f(inp[xp2] * window[wp2]));
      fbuf[yp++] = f(f(inp[xp1] * window[wp2]) + f(inp[xp2 + N2] * window[wp1]));
      xp1 += 2;
      xp2 -= 2;
      wp1 += 2;
      wp2 -= 2;
    }
  }
  // Pre-rotation
  const f2 = FFTBUF;
  {
    const bitrev = BITREV[shift];
    let yp = 0;
    for (let i = 0; i < N4; i++) {
      const t0 = t[trig + i];
      const t1 = t[trig + N4 + i];
      const re = fbuf[yp++];
      const im = fbuf[yp++];
      const yr = f(f(re * t0) - f(im * t1));
      const yi = f(f(im * t0) + f(re * t1));
      const rev = bitrev[i];
      f2[2 * rev] = f(yr * scale);
      f2[2 * rev + 1] = f(yi * scale);
    }
  }
  // N/4 complex FFT, does not downscale anymore
  fftImpl(KFFT[shift], f2, 0);
  // Post-rotate
  {
    let fp = 0;
    let yp1 = oo;
    let yp2 = oo + stride * (N2 - 1);
    for (let i = 0; i < N4; i++) {
      const t0 = t[trig + i];
      const t1 = t[trig + N4 + i];
      const yr = f(f(f2[fp + 1] * t1) - f(f2[fp] * t0));
      const yi = f(f(f2[fp] * t1) + f(f2[fp + 1] * t0));
      out[yp1] = yr;
      out[yp2] = yi;
      fp += 2;
      yp1 += 2 * stride;
      yp2 -= 2 * stride;
    }
  }
}
