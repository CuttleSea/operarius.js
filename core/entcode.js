// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Range coder: shared definitions, ec_tell() and ec_tell_frac().
// Ported from libopus 1.6.1 (celt/entcode.c, celt/entcode.h, celt/mfrngcod.h).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2001-2011 Timothy B. Terriberry

   Copyright (c) 2001-2011 Timothy B. Terriberry
   Copyright (c) 2008-2009 Xiph.Org Foundation

   Copyright (c) 2001-2008 Timothy B. Terriberry
   Copyright (c) 2008-2009 Xiph.Org Foundation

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

// All coder state is unsigned 32-bit: every operation that can leave that
// range is folded back with `>>> 0`, and products of two 32-bit values use
// Math.imul, exactly as the C code's opus_uint32 arithmetic wraps.

/** Bits output at a time. */
export const EC_SYM_BITS = 8;
/** Bits in each state register. */
export const EC_CODE_BITS = 32;
/** Largest symbol value. */
export const EC_SYM_MAX = 0xff;
/** Shift that moves a symbol into the high-order position. */
export const EC_CODE_SHIFT = 23;
/** Carry bit of the high-order range symbol (2**31). */
export const EC_CODE_TOP = 0x80000000;
/** Low-order bit of the high-order range symbol (2**23). */
export const EC_CODE_BOT = 0x800000;
/** Bits available for the last, partial symbol in the code field. */
export const EC_CODE_EXTRA = 7;
/** Bits of an ec_window. */
export const EC_WINDOW_SIZE = 32;
/** Bits in the range-coded part of an unsigned integer. */
export const EC_UINT_BITS = 8;
/** Resolution of fractional bit counts: 3 => 1/8 bit. */
export const BITRES = 3;

/**
 * Number of bits needed to represent v (EC_ILOG): 0 for 0, else floor(log2(v)) + 1.
 * @param {number} v unsigned 32-bit
 */
export function ilog(v) {
  return 32 - Math.clz32(v);
}

/**
 * The state shared by the encoder and the decoder (struct ec_ctx).
 * @typedef {object} EcCtx
 * @property {Uint8Array} buf buffered input/output
 * @property {number} storage size of the buffer
 * @property {number} endOffs offset of the last byte of raw bits read/written
 * @property {number} endWindow raw bits waiting to be read/written at the end
 * @property {number} nendBits valid bits in endWindow
 * @property {number} nbitsTotal whole bits read/written so far
 * @property {number} offs offset of the next range coder byte
 * @property {number} rng number of values in the current range
 * @property {number} val decoder: top of the range minus the input value, minus one; encoder: low end of the range
 * @property {number} ext decoder: saved normalisation factor from decode(); encoder: outstanding carry-propagating symbols
 * @property {number} rem buffered symbol awaiting carry propagation
 * @property {number} error nonzero after an error
 */

/**
 * Bits used so far (ec_tell), rounded up.
 * @param {EcCtx} c
 */
export function ecTell(c) {
  return c.nbitsTotal - ilog(c.rng);
}

const CORRECTION = new Uint32Array([35733, 38967, 42495, 46340, 50535, 55109, 60097, 65535]);

/**
 * Bits used so far in 1/8 bits (ec_tell_frac), rounded up.
 * @param {EcCtx} c
 */
export function ecTellFrac(c) {
  const nbits = c.nbitsTotal << BITRES;
  let l = ilog(c.rng);
  const r = c.rng >>> (l - 16);
  let b = (r >>> 12) - 8;
  if (r > CORRECTION[b]) b++;
  l = (l << 3) + b;
  return (nbits - l) >>> 0;
}
