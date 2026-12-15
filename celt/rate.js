// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Bit allocation.
// Ported from libopus 1.6.1 (celt/rate.c).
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

// Bit allocation (RFC 6716 §4.3.3): the decoder side of clt_compute_allocation,
// with band skipping, intensity and dual stereo, and the split of each band's
// budget between fine energy and PVQ.

import { BITRES } from '../core/entcode.js';
import { ALLOC_VECTORS, CACHE_BITS, CACHE_INDEX, EBANDS, LOGN, MODE } from './tables.js';
import { celtUdiv } from './mathops.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */
/** @typedef {import('../core/entenc.js').EcEnc} EcEnc */

export const MAX_FINE_BITS = 8;
const FINE_OFFSET = 21;
const LOG_MAX_PSEUDO = 6;
const ALLOC_STEPS = 6;

const LOG2_FRAC_TABLE = new Uint8Array([
  0,
  8, 13,
  16, 19, 21, 23,
  24, 26, 27, 28, 29, 30, 31, 32,
  32, 33, 34, 34, 35, 36, 36, 37, 37,
]);

const NB_EBANDS = MODE.nbEBands;

/**
 * get_pulses: the number of pulses of pseudo-pulse index i.
 * @param {number} i
 */
export function getPulses(i) {
  return i < 8 ? i : (8 + (i & 7)) << ((i >> 3) - 1);
}

/**
 * bits2pulses: the largest pseudo-pulse count that fits in `bits` (1/8 bits).
 * @param {number} band
 * @param {number} LM -1..3
 * @param {number} bits
 */
export function bits2pulses(band, LM, bits) {
  LM++;
  const cache = CACHE_INDEX[LM * NB_EBANDS + band];
  let lo = 0;
  let hi = CACHE_BITS[cache];
  bits--;
  for (let i = 0; i < LOG_MAX_PSEUDO; i++) {
    const mid = (lo + hi + 1) >> 1;
    if (CACHE_BITS[cache + mid] >= bits) hi = mid;
    else lo = mid;
  }
  if (bits - (lo === 0 ? -1 : CACHE_BITS[cache + lo]) <= CACHE_BITS[cache + hi] - bits) return lo;
  return hi;
}

/**
 * pulses2bits: the cost of a pseudo-pulse count, in 1/8 bits.
 * @param {number} band
 * @param {number} LM
 * @param {number} pulses
 */
export function pulses2bits(band, LM, pulses) {
  LM++;
  const cache = CACHE_INDEX[LM * NB_EBANDS + band];
  return pulses === 0 ? 0 : CACHE_BITS[cache + pulses] + 1;
}

/** Results of computeAllocation besides the coded band count. */
export class Allocation {
  constructor() {
    this.intensity = 0;
    this.dualStereo = 0;
    this.balance = 0;
    this.bits1 = new Int32Array(NB_EBANDS);
    this.bits2 = new Int32Array(NB_EBANDS);
    this.thresh = new Int32Array(NB_EBANDS);
    this.trimOffset = new Int32Array(NB_EBANDS);
  }
}

/**
 * interp_bits2pulses (decoder side, and the encoder's with encode = 1).
 * @param {number} start
 * @param {number} end
 * @param {number} skipStart
 * @param {Int32Array} cap
 * @param {number} total
 * @param {number} skipRsv
 * @param {number} intensityRsv
 * @param {number} dualStereoRsv
 * @param {Int32Array} bits
 * @param {Int32Array} ebits
 * @param {Int32Array} finePriority
 * @param {number} C
 * @param {number} LM
 * @param {EcDec | EcEnc} ec
 * @param {Allocation} a
 * @param {number} encode 1: encoder (writes the skip, intensity and dual
 *   stereo decisions; a.intensity and a.dualStereo hold the requested values)
 * @param {number} prev the previous frame's coded band count (encoder)
 * @param {number} signalBandwidth the last band with signal (encoder)
 */
function interpBits2pulses(start, end, skipStart, cap, total, skipRsv, intensityRsv, dualStereoRsv, bits, ebits, finePriority, C, LM, ec, a, encode, prev, signalBandwidth) {
  const { bits1, bits2, thresh } = a;
  const allocFloor = C << BITRES;
  const stereo = C > 1 ? 1 : 0;
  const logM = LM << BITRES;
  let lo = 0;
  let hi = 1 << ALLOC_STEPS;
  let psum;
  for (let i = 0; i < ALLOC_STEPS; i++) {
    const mid = (lo + hi) >> 1;
    psum = 0;
    let done = 0;
    for (let j = end; j-- > start;) {
      const tmp = bits1[j] + ((mid * bits2[j]) >> ALLOC_STEPS);
      if (tmp >= thresh[j] || done) {
        done = 1;
        // Don't allocate more than we can actually use
        psum += Math.min(tmp, cap[j]);
      } else if (tmp >= allocFloor) {
        psum += allocFloor;
      }
    }
    if (psum > total) hi = mid;
    else lo = mid;
  }
  psum = 0;
  let done = 0;
  for (let j = end; j-- > start;) {
    let tmp = bits1[j] + ((lo * bits2[j]) >> ALLOC_STEPS);
    if (tmp < thresh[j] && !done) {
      if (tmp >= allocFloor) tmp = allocFloor;
      else tmp = 0;
    } else {
      done = 1;
    }
    // Don't allocate more than we can actually use
    tmp = Math.min(tmp, cap[j]);
    bits[j] = tmp;
    psum += tmp;
  }
  // Decide which bands to skip, working backwards from the end.
  let codedBands;
  let j;
  for (codedBands = end; ; codedBands--) {
    j = codedBands - 1;
    // Never skip the first band, nor a band that has been boosted by
    // dynalloc.
    if (j <= skipStart) {
      // Give the bit we reserved to end skipping back.
      total += skipRsv;
      break;
    }
    // Figure out how many left-over bits we would be adding to this band.
    // This can include bits we've stolen back from higher, skipped bands.
    let left = total - psum;
    const percoeff = celtUdiv(left, EBANDS[codedBands] - EBANDS[start]) | 0;
    left -= (EBANDS[codedBands] - EBANDS[start]) * percoeff;
    const rem = Math.max(left - (EBANDS[j] - EBANDS[start]), 0);
    const bandWidth = EBANDS[codedBands] - EBANDS[j];
    let bandBits = (bits[j] + percoeff * bandWidth + rem) | 0;
    // Only code a skip decision if we're above the threshold for this band.
    // Otherwise it is force-skipped.
    // This ensures that we have enough bits to code the skip flag.
    if (bandBits >= Math.max(thresh[j], allocFloor + (1 << BITRES))) {
      if (encode) {
        // This if() block is the only part of the allocation function that
        // is not a mandatory part of the bitstream: any bands we choose to
        // skip here must be explicitly signaled.
        // We choose a threshold with some hysteresis to keep bands from
        // fluctuating in and out, but we try not to fold below a certain point.
        const depthThreshold = codedBands > 17 ? (j < prev ? 7 : 9) : 0;
        const enc = /** @type {EcEnc} */ (/** @type {unknown} */ (ec));
        if (codedBands <= start + 2 || (bandBits > ((depthThreshold * bandWidth) << LM << BITRES) >> 4 && j <= signalBandwidth)) {
          enc.bitLogp(1, 1);
          break;
        }
        enc.bitLogp(0, 1);
      } else if (/** @type {EcDec} */ (ec).bitLogp(1)) {
        break;
      }
      // We used a bit to skip this band.
      psum += 1 << BITRES;
      bandBits -= 1 << BITRES;
    }
    // Reclaim the bits originally allocated to this band.
    psum -= bits[j] + intensityRsv;
    if (intensityRsv > 0) intensityRsv = LOG2_FRAC_TABLE[j - start];
    psum += intensityRsv;
    if (bandBits >= allocFloor) {
      // If we have enough for a fine energy bit per channel, use it.
      psum += allocFloor;
      bits[j] = allocFloor;
    } else {
      // Otherwise this band gets nothing at all.
      bits[j] = 0;
    }
  }
  // Code the intensity and dual stereo parameters.
  if (intensityRsv > 0) {
    if (encode) {
      a.intensity = Math.min(a.intensity, codedBands);
      /** @type {EcEnc} */ (/** @type {unknown} */ (ec)).uint(a.intensity - start, codedBands + 1 - start);
    } else {
      a.intensity = start + /** @type {EcDec} */ (ec).uint(codedBands + 1 - start);
    }
  } else {
    a.intensity = 0;
  }
  if (a.intensity <= start) {
    total += dualStereoRsv;
    dualStereoRsv = 0;
  }
  if (dualStereoRsv > 0) {
    if (encode) /** @type {EcEnc} */ (/** @type {unknown} */ (ec)).bitLogp(a.dualStereo, 1);
    else a.dualStereo = /** @type {EcDec} */ (ec).bitLogp(1);
  } else {
    a.dualStereo = 0;
  }
  // Allocate the remaining bits
  let left = total - psum;
  const percoeff = celtUdiv(left, EBANDS[codedBands] - EBANDS[start]) | 0;
  left -= (EBANDS[codedBands] - EBANDS[start]) * percoeff;
  for (j = start; j < codedBands; j++) bits[j] += percoeff * (EBANDS[j + 1] - EBANDS[j]);
  for (j = start; j < codedBands; j++) {
    const tmp = Math.min(left, EBANDS[j + 1] - EBANDS[j]);
    bits[j] += tmp;
    left -= tmp;
  }
  let balance = 0;
  for (j = start; j < codedBands; j++) {
    const N0 = EBANDS[j + 1] - EBANDS[j];
    const N = N0 << LM;
    const bit = bits[j] + balance;
    let excess;
    if (N > 1) {
      excess = Math.max(bit - cap[j], 0);
      bits[j] = bit - excess;
      // Compensate for the extra DoF in stereo
      const den = C * N + ((C === 2 && N > 2 && !a.dualStereo && j < a.intensity) ? 1 : 0);
      const NClogN = den * (LOGN[j] + logM);
      // Offset for the number of fine bits by log2(N)/2 + FINE_OFFSET
      // compared to their "fair share" of total/N
      let offset = (NClogN >> 1) - den * FINE_OFFSET;
      // N=2 is the only point that doesn't match the curve
      if (N === 2) offset += (den << BITRES) >> 2;
      // Changing the offset for allocating the second and third
      // fine energy bit
      if (bits[j] + offset < (den * 2) << BITRES) offset += NClogN >> 2;
      else if (bits[j] + offset < (den * 3) << BITRES) offset += NClogN >> 3;
      // Divide with rounding
      ebits[j] = Math.max(0, bits[j] + offset + (den << (BITRES - 1)));
      ebits[j] = celtUdiv(ebits[j], den) >> BITRES;
      // Make sure not to bust
      if (C * ebits[j] > bits[j] >> BITRES) ebits[j] = (bits[j] >> stereo) >> BITRES;
      // More than that is useless because that's about as far as PVQ can go
      ebits[j] = Math.min(ebits[j], MAX_FINE_BITS);
      // If we rounded down or capped this band, make it a candidate for the
      // final fine energy pass
      finePriority[j] = ebits[j] * (den << BITRES) >= bits[j] + offset ? 1 : 0;
      // Remove the allocated fine bits; the rest are assigned to PVQ
      bits[j] -= (C * ebits[j]) << BITRES;
    } else {
      // For N=1, all bits go to fine energy except for a single sign bit
      excess = Math.max(0, bit - (C << BITRES));
      bits[j] = bit - excess;
      ebits[j] = 0;
      finePriority[j] = 1;
    }
    // Fine energy can't take advantage of the re-balancing in
    // quant_all_bands().
    // Instead, do the re-balancing here.
    if (excess > 0) {
      const extraFine = Math.min(excess >> (stereo + BITRES), MAX_FINE_BITS - ebits[j]);
      ebits[j] += extraFine;
      const extraBits = (extraFine * C) << BITRES;
      finePriority[j] = extraBits >= excess - balance ? 1 : 0;
      excess -= extraBits;
    }
    balance = excess;
  }
  // Save any remaining bits over the cap for the rebalancing in
  // quant_all_bands().
  a.balance = balance;
  // The skipped bands use all their bits for fine energy.
  for (; j < end; j++) {
    ebits[j] = (bits[j] >> stereo) >> BITRES;
    bits[j] = 0;
    finePriority[j] = ebits[j] < 1 ? 1 : 0;
  }
  return codedBands;
}

/**
 * clt_compute_allocation (decoder): returns the number of coded bands and
 * fills pulses (PVQ bits per band), ebits (fine energy bits), finePriority,
 * and a.intensity / a.dualStereo / a.balance.
 * @param {number} start
 * @param {number} end
 * @param {Int32Array} offsets
 * @param {Int32Array} cap
 * @param {number} allocTrim
 * @param {number} total
 * @param {Int32Array} pulses
 * @param {Int32Array} ebits
 * @param {Int32Array} finePriority
 * @param {number} C
 * @param {number} LM
 * @param {EcDec | EcEnc} ec
 * @param {Allocation} a
 * @param {number} [encode] 1: encoder (see interpBits2pulses)
 * @param {number} [prev]
 * @param {number} [signalBandwidth]
 */
export function computeAllocation(start, end, offsets, cap, allocTrim, total, pulses, ebits, finePriority, C, LM, ec, a, encode = 0, prev = 0, signalBandwidth = 0) {
  const len = NB_EBANDS;
  const { bits1, bits2, thresh, trimOffset } = a;
  total = Math.max(total, 0);
  let skipStart = start;
  // Reserve a bit to signal the end of manually skipped bands.
  const skipRsv = total >= 1 << BITRES ? 1 << BITRES : 0;
  total -= skipRsv;
  // Reserve bits for the intensity and dual stereo parameters.
  let intensityRsv = 0;
  let dualStereoRsv = 0;
  if (C === 2) {
    intensityRsv = LOG2_FRAC_TABLE[end - start];
    if (intensityRsv > total) {
      intensityRsv = 0;
    } else {
      total -= intensityRsv;
      dualStereoRsv = total >= 1 << BITRES ? 1 << BITRES : 0;
      total -= dualStereoRsv;
    }
  }
  for (let j = start; j < end; j++) {
    // Below this threshold, we're sure not to allocate any PVQ bits
    thresh[j] = Math.max(C << BITRES, ((3 * (EBANDS[j + 1] - EBANDS[j])) << LM << BITRES) >> 4);
    // Tilt of the allocation curve
    trimOffset[j] = (C * (EBANDS[j + 1] - EBANDS[j]) * (allocTrim - 5 - LM) * (end - j - 1) * (1 << (LM + BITRES))) >> 6;
    // Giving less resolution to single-coefficient bands because they get
    // more benefit from having one coarse value per coefficient
    if ((EBANDS[j + 1] - EBANDS[j]) << LM === 1) trimOffset[j] -= C << BITRES;
  }
  let lo = 1;
  let hi = MODE.nbAllocVectors - 1;
  do {
    let done = 0;
    let psum = 0;
    const mid = (lo + hi) >> 1;
    for (let j = end; j-- > start;) {
      const N = EBANDS[j + 1] - EBANDS[j];
      let bitsj = ((C * N * ALLOC_VECTORS[mid * len + j]) << LM) >> 2;
      if (bitsj > 0) bitsj = Math.max(0, bitsj + trimOffset[j]);
      bitsj += offsets[j];
      if (bitsj >= thresh[j] || done) {
        done = 1;
        // Don't allocate more than we can actually use
        psum += Math.min(bitsj, cap[j]);
      } else if (bitsj >= C << BITRES) {
        psum += C << BITRES;
      }
    }
    if (psum > total) hi = mid - 1;
    else lo = mid + 1;
  } while (lo <= hi);
  hi = lo--;
  for (let j = start; j < end; j++) {
    const N = EBANDS[j + 1] - EBANDS[j];
    let bits1j = ((C * N * ALLOC_VECTORS[lo * len + j]) << LM) >> 2;
    let bits2j = hi >= MODE.nbAllocVectors ? cap[j] : ((C * N * ALLOC_VECTORS[hi * len + j]) << LM) >> 2;
    if (bits1j > 0) bits1j = Math.max(0, bits1j + trimOffset[j]);
    if (bits2j > 0) bits2j = Math.max(0, bits2j + trimOffset[j]);
    if (lo > 0) bits1j += offsets[j];
    bits2j += offsets[j];
    if (offsets[j] > 0) skipStart = j;
    bits2j = Math.max(0, bits2j - bits1j);
    bits1[j] = bits1j;
    bits2[j] = bits2j;
  }
  return interpBits2pulses(start, end, skipStart, cap, total, skipRsv, intensityRsv, dualStereoRsv,
    pulses, ebits, finePriority, C, LM, ec, a, encode, prev, signalBandwidth);
}
