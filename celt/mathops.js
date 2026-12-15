// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// CELT math helpers: celt_exp2, celt_cos_norm, isqrt32, the bit-exact cos and log2tan, the LCG, the integer divisions.
// Ported from libopus 1.6.1 (celt/mathops.h, celt/mathops.c, celt/bands.c, celt/entcode.h).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2002-2008 Jean-Marc Valin
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2009 Xiph.Org Foundation
   Copyright (c) 2024 Arm Limited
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

// Float arithmetic follows libopus's float build exactly: every operation the
// C code does on 32-bit floats is rounded with Math.fround, in the C code's
// order, so results match libopus bit for bit wherever the C compiler does
// the same (x86-64, no fused multiply-add outside the SIMD helpers).

const f = Math.fround;

const F32 = new Float32Array(1);
const I32 = new Int32Array(F32.buffer);

const EXP2_A0 = f(9.999999403953552246093750000000e-01);
const EXP2_A1 = f(6.931530833244323730468750000000e-01);
const EXP2_A2 = f(2.401536107063293457031250000000e-01);
const EXP2_A3 = f(5.582631751894950866699218750000e-02);
const EXP2_A4 = f(8.989339694380760192871093750000e-03);
const EXP2_A5 = f(1.877576694823801517486572265625e-03);

/**
 * celt_exp2: 2**x by a polynomial and an exponent shift (FLOAT_APPROX).
 * @param {number} x a float
 */
export function celtExp2(x) {
  const integer = Math.floor(x);
  if (integer < -50) return 0;
  const frac = f(x - integer);
  F32[0] = f(EXP2_A0 + f(frac * f(EXP2_A1 + f(frac * f(EXP2_A2 + f(frac * f(EXP2_A3 + f(frac * f(EXP2_A4 + f(frac * EXP2_A5))))))))));
  I32[0] = (I32[0] + (integer << 23)) & 0x7fffffff;
  return F32[0];
}

/**
 * celt_cos_norm: cos(pi/2 * x), computed in double and rounded to float.
 * @param {number} x
 */
export function celtCosNorm(x) {
  return f(Math.cos((0.5 * Math.PI) * x));
}

/**
 * isqrt32: floor(sqrt(val)) with exact integer arithmetic, val > 0.
 * @param {number} val unsigned 32-bit
 */
export function isqrt32(val) {
  let g = 0;
  let bshift = (32 - Math.clz32(val) - 1) >> 1;
  let b = 1 << bshift;
  val >>>= 0;
  do {
    const t = ((((g << 1) + b) >>> 0) * 2 ** bshift) >>> 0;
    if (t <= val) {
      g += b;
      val = (val - t) >>> 0;
    }
    b >>>= 1;
    bshift--;
  } while (bshift >= 0);
  return g;
}

/**
 * FRAC_MUL16: a*b in Q15 with rounding, both operands taken as int16.
 * @param {number} a
 * @param {number} b
 */
export function fracMul16(a, b) {
  return (16384 + Math.imul((a << 16) >> 16, (b << 16) >> 16)) >> 15;
}

/**
 * bitexact_cos: a cos() approximation that is bit-exact on every platform
 * (it drives the bit allocation).
 * @param {number} x int16
 */
export function bitexactCos(x) {
  const tmp = (4096 + Math.imul(x, x)) >> 13;
  let x2 = (tmp << 16) >> 16;
  x2 = (32767 - x2) + fracMul16(x2, -7651 + fracMul16(x2, 8277 + fracMul16(-626, x2)));
  x2 = (x2 << 16) >> 16;
  return 1 + x2;
}

/**
 * bitexact_log2tan
 * @param {number} isin
 * @param {number} icos
 */
export function bitexactLog2tan(isin, icos) {
  const lc = 32 - Math.clz32(icos);
  const ls = 32 - Math.clz32(isin);
  icos <<= 15 - lc;
  isin <<= 15 - ls;
  return (ls - lc) * (1 << 11)
    + fracMul16(isin, fracMul16(isin, -2597) + 7932)
    - fracMul16(icos, fracMul16(icos, -2597) + 7932);
}

/**
 * celt_lcg_rand: the CELT linear congruential generator.
 * @param {number} seed unsigned 32-bit
 */
export function celtLcgRand(seed) {
  return (Math.imul(1664525, seed) + 1013904223) >>> 0;
}

/**
 * celt_udiv: unsigned 32-bit division.
 * @param {number} n
 * @param {number} d
 */
export function celtUdiv(n, d) {
  return Math.floor((n >>> 0) / (d >>> 0)) >>> 0;
}

/**
 * celt_sudiv: signed division, rounding toward zero.
 * @param {number} n
 * @param {number} d
 */
export function celtSudiv(n, d) {
  return (n / d) | 0;
}

const LOG2_X_NORM = new Float32Array([
  1.000000000000000000000000000, 8.88888895511627197265625e-01,
  8.00000000000000000000000e-01, 7.27272748947143554687500e-01,
  6.66666686534881591796875e-01, 6.15384638309478759765625e-01,
  5.71428596973419189453125e-01, 5.33333361148834228515625e-01,
]);
const LOG2_Y_NORM = new Float32Array([
  0.0000000000000000000000000000, 1.699250042438507080078125e-01,
  3.219280838966369628906250e-01, 4.594316184520721435546875e-01,
  5.849624872207641601562500e-01, 7.004396915435791015625000e-01,
  8.073549270629882812500000e-01, 9.068905711174011230468750e-01,
]);
const LOG2_A0 = f(8.74628424644470214843750000e-02);
const LOG2_A1 = f(1.357829570770263671875000000000);
const LOG2_A2 = f(-6.3897705078125000000000000e-01);
const LOG2_A3 = f(4.01971250772476196289062500e-01);
const LOG2_A4 = f(-2.8415444493293762207031250e-01);
const U32F = new Uint32Array(F32.buffer);

/**
 * celt_log2: log2(x) from the exponent and a polynomial on the mantissa
 * (the float build's bit manipulation, applied to any input as libopus does).
 * @param {number} x a float
 */
export function celtLog2(x) {
  F32[0] = x;
  const bits = U32F[0];
  const integer = (bits >>> 23) - 127;
  U32F[0] = (bits - (integer << 23)) >>> 0;
  const idx = (U32F[0] >>> 20) & 0x7;
  const m = f(f(F32[0] * LOG2_X_NORM[idx]) - 1.0625);
  const p = f(LOG2_A0 + f(m * f(LOG2_A1 + f(m * f(LOG2_A2 + f(m * f(LOG2_A3 + f(m * LOG2_A4))))))));
  return f(f(integer + p) + LOG2_Y_NORM[idx]);
}

const ATAN_2_OVER_PI = f(0.636619772367581);
const ATAN_A03 = f(-3.3331659436225891113281250000e-01);
const ATAN_A05 = f(1.99627041816711425781250000000e-01);
const ATAN_A07 = f(-1.3976582884788513183593750000e-01);
const ATAN_A09 = f(9.79423448443412780761718750000e-02);
const ATAN_A11 = f(-5.7773590087890625000000000000e-02);
const ATAN_A13 = f(2.30401363223791122436523437500e-02);
const ATAN_A15 = f(-4.3554059229791164398193359375e-03);

/**
 * celt_atan_norm: atan(x) * 2/pi for x in [0, 1].
 * @param {number} x
 */
function celtAtanNorm(x) {
  const xs = f(x * x);
  let p = f(ATAN_A13 + f(xs * ATAN_A15));
  p = f(ATAN_A11 + f(xs * p));
  p = f(ATAN_A09 + f(xs * p));
  p = f(ATAN_A07 + f(xs * p));
  p = f(ATAN_A05 + f(xs * p));
  p = f(ATAN_A03 + f(xs * p));
  return f(ATAN_2_OVER_PI * f(x + f(f(x * xs) * p)));
}

const TINY_NORM = f(1e-18);

/**
 * celt_atan2p_norm: atan2(y, x) * 2/pi for x, y >= 0.
 * @param {number} y
 * @param {number} x
 */
export function celtAtan2pNorm(y, x) {
  // For very small values, we don't care about the answer.
  if (f(f(x * x) + f(y * y)) < TINY_NORM) return 0;
  if (y < x) return celtAtanNorm(f(y / x));
  return f(1 - celtAtanNorm(f(x / y)));
}

/**
 * celt_maxabs16: the largest magnitude in x[o..o+len).
 * @param {Float32Array} x @param {number} o
 * @param {number} len
 */
export function celtMaxabs16(x, o, len) {
  let maxval = 0;
  let minval = 0;
  for (let i = 0; i < len; i++) {
    const v = x[o + i];
    maxval = maxval > v ? maxval : v;
    minval = minval < v ? minval : v;
  }
  return maxval > -minval ? maxval : -minval;
}
