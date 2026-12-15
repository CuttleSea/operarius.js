// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// SILK fixed-point arithmetic: the macros and inline functions of
// silk/SigProc_FIX.h, silk/macros.h and silk/Inlines.h, and silk/log2lin.c,
// silk/lin2log.c, silk/sum_sqr_shift.c.
// Ported from libopus 1.6.1.
// libopus's copyright notice and licence, which this file keeps:
/*
Copyright (c) 2006-2011, Skype Limited. All rights reserved.
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
- Redistributions of source code must retain the above copyright notice,
this list of conditions and the following disclaimer.
- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.
- Neither the name of Internet Society, IETF or IETF Trust, nor the
names of specific contributors, may be used to endorse or promote
products derived from this software without specific prior written
permission.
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

// Every value is a JavaScript number holding a 32-bit signed integer, and
// every operation gives the 32-bit result of the C code (two's complement
// wrap-around where the C code wraps). Products wider than 32 bits are split
// so that they stay exact in double precision: the libopus build these are
// checked against computes them in 64 bits (OPUS_FAST_INT64).

export const INT32_MAX = 0x7fffffff;
export const INT32_MIN = -0x80000000;

/** (opus_int16)x */
export const i16 = (/** @type {number} */ x) => (x << 16) >> 16;

/** silk_SAT16 */
export const sat16 = (/** @type {number} */ a) => (a > 32767 ? 32767 : a < -32768 ? -32768 : a);

/**
 * silk_SMULBB: (int16)a * (int16)b
 * @param {number} a @param {number} b
 */
export const smulbb = (a, b) => Math.imul((a << 16) >> 16, (b << 16) >> 16);

/**
 * silk_SMLABB: a + (int16)b * (int16)c, wrapping
 * @param {number} a @param {number} b @param {number} c
 */
export const smlabb = (a, b, c) => (a + Math.imul((b << 16) >> 16, (c << 16) >> 16)) | 0;

/**
 * silk_SMULWB: (a * (int16)b) >> 16
 * @param {number} a @param {number} b
 */
export function smulwb(a, b) {
  const b16 = (b << 16) >> 16;
  return (Math.imul(a >> 16, b16) + (Math.imul(a & 0xffff, b16) >> 16)) | 0;
}

/**
 * silk_SMLAWB: a + ((b * (int16)c) >> 16)
 * @param {number} a @param {number} b @param {number} c
 */
export function smlawb(a, b, c) {
  const c16 = (c << 16) >> 16;
  return (a + Math.imul(b >> 16, c16) + (Math.imul(b & 0xffff, c16) >> 16)) | 0;
}

/**
 * silk_SMULWW: (a * b) >> 16, the product in 64 bits
 * @param {number} a @param {number} b
 */
export function smulww(a, b) {
  const bl = b & 0xffff;
  return (Math.imul(a, b >> 16) + Math.imul(a >> 16, bl) + (((a & 0xffff) * bl) >>> 16)) | 0;
}

/**
 * silk_SMLAWW: a + ((b * c) >> 16), the product in 64 bits
 * @param {number} a @param {number} b @param {number} c
 */
export const smlaww = (a, b, c) => (a + smulww(b, c)) | 0;

/**
 * floor(a * b / 2**32) for 32-bit a and b: exact, not wrapped
 * @param {number} a @param {number} b
 */
function mulHi(a, b) {
  const ah = a >> 16;
  const al = a & 0xffff;
  const bh = b >> 16;
  const bl = b & 0xffff;
  return ah * bh + Math.floor(((ah * bl + al * bh) * 65536 + al * bl) / 4294967296);
}

/**
 * silk_SMMUL: (a * b) >> 32, the product in 64 bits
 * @param {number} a @param {number} b
 */
export const smmul = (a, b) => mulHi(a, b) | 0;

/**
 * floor(a * b / 2**s) for 32-bit a and b and 10 <= s <= 32: the exact value
 * (not wrapped to 32 bits).
 * @param {number} a @param {number} b @param {number} s
 */
export function mulShr(a, b, s) {
  return mulHi(a, b) * 2 ** (32 - s) + Math.floor((Math.imul(a, b) >>> 0) / 2 ** s);
}

/**
 * silk_RSHIFT_ROUND64(silk_SMULL(a, b), s) for 11 <= s <= 33: the exact value
 * @param {number} a @param {number} b @param {number} s
 */
export const mulRshiftRound = (a, b, s) => Math.floor((mulShr(a, b, s - 1) + 1) / 2);

/**
 * silk_RSHIFT_ROUND (shift > 0)
 * @param {number} a @param {number} shift
 */
export const rshiftRound = (a, shift) => (shift === 1 ? (a >> 1) + (a & 1) : ((a >> (shift - 1)) + 1) >> 1);

/**
 * silk_ADD_SAT32
 * @param {number} a @param {number} b
 */
export function addSat32(a, b) {
  const s = a + b;
  return s > INT32_MAX ? INT32_MAX : s < INT32_MIN ? INT32_MIN : s;
}

/**
 * silk_SUB_SAT32
 * @param {number} a @param {number} b
 */
export function subSat32(a, b) {
  const s = a - b;
  return s > INT32_MAX ? INT32_MAX : s < INT32_MIN ? INT32_MIN : s;
}

/**
 * silk_LSHIFT_SAT32: saturate, then shift left
 * @param {number} a @param {number} shift
 */
export function lshiftSat32(a, shift) {
  const lo = INT32_MIN >> shift;
  const hi = INT32_MAX >> shift;
  return (a > hi ? hi : a < lo ? lo : a) << shift;
}

/**
 * silk_LIMIT
 * @param {number} a @param {number} l1 @param {number} l2
 */
export function limit(a, l1, l2) {
  return l1 > l2 ? (a > l1 ? l1 : a < l2 ? l2 : a) : a > l2 ? l2 : a < l1 ? l1 : a;
}

/**
 * silk_RAND: the linear congruential generator
 * @param {number} seed
 */
export const silkRand = (seed) => (Math.imul(seed, 196314165) + 907633515) | 0;

/**
 * silk_ROR32: rotate right (negative rot rotates left)
 * @param {number} a @param {number} rot
 */
export function ror32(a, rot) {
  if (rot === 0) return a;
  if (rot < 0) {
    const m = -rot;
    return (a << m) | (a >>> (32 - m));
  }
  return (a << (32 - rot)) | (a >>> rot);
}

/**
 * silk_CLZ_FRAC: the 7 bits after the leading one
 * @param {number} x
 */
export const clzFracQ7 = (x) => ror32(x, 24 - Math.clz32(x)) & 0x7f;

/**
 * silk_SQRT_APPROX
 * @param {number} x
 */
export function sqrtApprox(x) {
  if (x <= 0) return 0;
  const lz = Math.clz32(x);
  const fracQ7 = clzFracQ7(x);
  let y = lz & 1 ? 32768 : 46214; // 46214 = sqrt(2) * 32768
  y >>= lz >> 1;
  return smlawb(y, y, smulbb(213, fracQ7));
}

/**
 * silk_DIV32_varQ: (a32 << Qres) / b32, approximately
 * @param {number} a32 @param {number} b32 @param {number} Qres
 */
export function div32VarQ(a32, b32, Qres) {
  const aHeadrm = Math.clz32(a32 > 0 ? a32 : -a32) - 1;
  let a32Nrm = a32 << aHeadrm;
  const bHeadrm = Math.clz32(b32 > 0 ? b32 : -b32) - 1;
  const b32Nrm = b32 << bHeadrm;
  // Inverse of b32, with 14 bits of precision
  const b32Inv = ((INT32_MAX >> 2) / (b32Nrm >> 16)) | 0;
  // First approximation
  let result = smulwb(a32Nrm, b32Inv);
  // Compute residual by subtracting product of denominator and first approximation
  a32Nrm = (a32Nrm - (smmul(b32Nrm, result) << 3)) | 0;
  // Refinement
  result = smlawb(result, a32Nrm, b32Inv);
  // Convert to Qres domain
  const lshift = 29 + aHeadrm - bHeadrm - Qres;
  if (lshift < 0) return lshiftSat32(result, -lshift);
  return lshift < 32 ? result >> lshift : 0;
}

/**
 * silk_INVERSE32_varQ: (1 << Qres) / b32, approximately
 * @param {number} b32 @param {number} Qres
 */
export function inverse32VarQ(b32, Qres) {
  const bHeadrm = Math.clz32(b32 > 0 ? b32 : -b32) - 1;
  const b32Nrm = b32 << bHeadrm;
  // Inverse of b32, with 14 bits of precision
  const b32Inv = ((INT32_MAX >> 2) / (b32Nrm >> 16)) | 0;
  // First approximation
  let result = b32Inv << 16;
  // Compute residual by subtracting product of denominator and first approximation from one
  const errQ32 = ((1 << 29) - smulwb(b32Nrm, b32Inv)) << 3;
  // Refinement
  result = smlaww(result, errQ32, b32Inv);
  // Convert to Qres domain
  const lshift = 61 - bHeadrm - Qres;
  if (lshift <= 0) return lshiftSat32(result, -lshift);
  return lshift < 32 ? result >> lshift : 0;
}

/**
 * silk_log2lin: approximation of 2^() (inLog_Q7 on a log scale)
 * @param {number} inLogQ7
 */
export function log2lin(inLogQ7) {
  if (inLogQ7 < 0) return 0;
  if (inLogQ7 >= 3967) return INT32_MAX;
  let out = 1 << (inLogQ7 >> 7);
  const fracQ7 = inLogQ7 & 0x7f;
  const t = smlawb(fracQ7, smulbb(fracQ7, 128 - fracQ7), -174);
  if (inLogQ7 < 2048) {
    // Piece-wise parabolic approximation
    out = (out + (Math.imul(out, t) >> 7)) | 0;
  } else {
    out = (out + Math.imul(out >> 7, t)) | 0;
  }
  return out;
}

/**
 * silk_lin2log: approximation of 128 * log2()
 * @param {number} inLin
 */
export function lin2log(inLin) {
  const lz = Math.clz32(inLin);
  const fracQ7 = clzFracQ7(inLin);
  return (smlawb(fracQ7, Math.imul(fracQ7, 128 - fracQ7), 179) + ((31 - lz) << 7)) | 0;
}

/** Result of sumSqrShift(). */
export class Energy {
  constructor() {
    this.energy = 0;
    this.shift = 0;
  }
}

/**
 * silk_sum_sqr_shift: energy of x[off .. off+len) and the right shift that
 * makes it fit in 32 bits with two bits of headroom.
 * @param {Energy} out
 * @param {Int16Array} x
 * @param {number} off
 * @param {number} len
 */
export function sumSqrShift(out, x, off, len) {
  let shft = 31 - Math.clz32(len);
  let nrg = len;
  let i;
  for (i = 0; i < len - 1; i += 2) {
    const t = (x[off + i] * x[off + i] + x[off + i + 1] * x[off + i + 1]) >>> 0;
    nrg = (nrg + (t >>> shft)) | 0;
  }
  if (i < len) nrg = (nrg + ((x[off + i] * x[off + i]) >>> shft)) | 0;
  // Make sure the result will fit in a 32-bit signed integer with two bits of headroom.
  shft = Math.max(0, shft + 3 - Math.clz32(nrg));
  nrg = 0;
  for (i = 0; i < len - 1; i += 2) {
    const t = (x[off + i] * x[off + i] + x[off + i + 1] * x[off + i + 1]) >>> 0;
    nrg = (nrg + (t >>> shft)) | 0;
  }
  if (i < len) nrg = (nrg + ((x[off + i] * x[off + i]) >>> shft)) | 0;
  out.shift = shft;
  out.energy = nrg;
}
