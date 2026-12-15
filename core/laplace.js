// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Laplace coding of CELT energy deltas.
// Ported from libopus 1.6.1 (celt/laplace.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007 CSIRO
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

// Laplace-distributed values, as CELT codes its coarse energy (RFC 6716 §4.3.2.1).

/** @typedef {import('./entenc.js').EcEnc} EcEnc */
/** @typedef {import('./entdec.js').EcDec} EcDec */

/** Minimum probability of an energy delta (out of 32768), and its log2. */
const LAPLACE_LOG_MINP = 0;
const LAPLACE_MINP = 1 << LAPLACE_LOG_MINP;
/** Number of energy deltas (in one direction) that are always representable. */
const LAPLACE_NMIN = 16;

// Scratch tables for the p0 coder (no allocation per symbol).
const SIGN_ICDF = new Uint16Array(3);
const P0_ICDF = new Uint16Array(8);

/**
 * @param {number} fs0
 * @param {number} decay positive and at most 11456
 */
function getFreq1(fs0, decay) {
  const ft = (32768 - LAPLACE_MINP * (2 * LAPLACE_NMIN) - fs0) >>> 0;
  return Math.imul(ft, 16384 - decay) >>> 15;
}

/**
 * ec_laplace_encode. Values beyond the representable range are clamped.
 * @param {EcEnc} enc
 * @param {number} value
 * @param {number} fs probability of 0, times 32768
 * @param {number} decay probability of +/-1, times 16384
 * @returns {number} the value actually coded
 */
export function laplaceEncode(enc, value, fs, decay) {
  let fl = 0;
  let val = value;
  if (val) {
    const s = -(val < 0);
    val = (val + s) ^ s;
    fl = fs;
    fs = getFreq1(fs, decay);
    // Search the decaying part of the PDF.
    let i;
    for (i = 1; fs > 0 && i < val; i++) {
      fs = (fs * 2) >>> 0;
      fl = (fl + fs + 2 * LAPLACE_MINP) >>> 0;
      fs = Math.imul(fs, decay) >>> 15;
    }
    // Everything beyond that has probability LAPLACE_MINP.
    if (!fs) {
      let ndiMax = (32768 - fl + LAPLACE_MINP - 1) >> LAPLACE_LOG_MINP;
      ndiMax = (ndiMax - s) >> 1;
      const di = Math.min(val - i, ndiMax - 1);
      fl = (fl + (2 * di + 1 + s) * LAPLACE_MINP) >>> 0;
      const rest = (32768 - fl) >>> 0;
      fs = LAPLACE_MINP < rest ? LAPLACE_MINP : rest;
      value = (i + di + s) ^ s;
    } else {
      fs += LAPLACE_MINP;
      fl = (fl + (fs & ~s)) >>> 0;
    }
  }
  enc.encodeBin(fl, fl + fs, 15);
  return value;
}

/**
 * ec_laplace_decode.
 * @param {EcDec} dec
 * @param {number} fs probability of 0, times 32768
 * @param {number} decay probability of +/-1, times 16384
 */
export function laplaceDecode(dec, fs, decay) {
  let val = 0;
  const fm = dec.decodeBin(15);
  let fl = 0;
  if (fm >= fs) {
    val++;
    fl = fs;
    fs = getFreq1(fs, decay) + LAPLACE_MINP;
    // Search the decaying part of the PDF.
    while (fs > LAPLACE_MINP && fm >= fl + 2 * fs) {
      fs *= 2;
      fl += fs;
      fs = Math.imul(fs - 2 * LAPLACE_MINP, decay) >>> 15;
      fs += LAPLACE_MINP;
      val++;
    }
    // Everything beyond that has probability LAPLACE_MINP.
    if (fs <= LAPLACE_MINP) {
      const di = (fm - fl) >>> (LAPLACE_LOG_MINP + 1);
      val += di;
      fl += 2 * di * LAPLACE_MINP;
    }
    if (fm < fl + fs) val = -val;
    else fl += fs;
  }
  dec.update(fl, Math.min(fl + fs, 32768), 32768);
  return val;
}

/**
 * Fill P0_ICDF for a decay (ec_laplace_*_p0).
 * @param {number} decay
 */
function p0Icdf(decay) {
  P0_ICDF[0] = Math.max(7, decay);
  for (let i = 1; i < 7; i++) {
    P0_ICDF[i] = Math.max(7 - i, Math.imul(P0_ICDF[i - 1], decay) >> 15);
  }
  P0_ICDF[7] = 0;
}

/**
 * @param {number} p0
 */
function signIcdf(p0) {
  SIGN_ICDF[0] = 32768 - p0;
  SIGN_ICDF[1] = SIGN_ICDF[0] >> 1;
  SIGN_ICDF[2] = 0;
}

/**
 * ec_laplace_encode_p0: a value with probability p0 (out of 32768) of being 0.
 * @param {EcEnc} enc
 * @param {number} value
 * @param {number} p0
 * @param {number} decay
 */
export function laplaceEncodeP0(enc, value, p0, decay) {
  signIcdf(p0);
  const s = value === 0 ? 0 : value > 0 ? 1 : 2;
  enc.icdf16(s, SIGN_ICDF, 15);
  value = Math.abs(value);
  if (value) {
    p0Icdf(decay);
    value--;
    do {
      enc.icdf16(Math.min(value, 7), P0_ICDF, 15);
      value -= 7;
    } while (value >= 0);
  }
}

/**
 * ec_laplace_decode_p0.
 * @param {EcDec} dec
 * @param {number} p0
 * @param {number} decay
 */
export function laplaceDecodeP0(dec, p0, decay) {
  signIcdf(p0);
  let s = dec.icdf16(SIGN_ICDF, 15);
  if (s === 2) s = -1;
  if (s !== 0) {
    p0Icdf(decay);
    let value = 1;
    let v;
    do {
      v = dec.icdf16(P0_ICDF, 15);
      value += v;
    } while (v === 7);
    return s * value;
  }
  return 0;
}
