// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Band energy decoding.
// Ported from libopus 1.6.1 (celt/quant_bands.c).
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

// Band energy decoding (RFC 6716 §4.3.2): coarse energy with time and
// frequency prediction, fine energy, and the final fine bits.

import { laplaceDecode, laplaceEncode } from '../core/laplace.js';
import { EcEnc } from '../core/entenc.js';
import { BETA_COEF, BETA_INTRA, E_MEANS, E_PROB_MODEL, MODE, PRED_COEF } from './tables.js';
import { MAX_FINE_BITS } from './rate.js';
import { celtLog2 } from './mathops.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */

const f = Math.fround;
const NB_EBANDS = MODE.nbEBands;
const SMALL_ENERGY_ICDF = new Uint8Array([2, 1, 0]);
const PREV = new Float32Array(2);

/**
 * unquant_coarse_energy
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} oldEBands 2*nbEBands, updated
 * @param {number} intra
 * @param {EcDec} dec
 * @param {number} C
 * @param {number} LM
 */
export function unquantCoarseEnergy(start, end, oldEBands, intra, dec, C, LM) {
  const prob = (LM * 2 + intra) * 42;
  let coef, beta;
  if (intra) {
    coef = 0;
    beta = BETA_INTRA[0];
  } else {
    beta = BETA_COEF[LM];
    coef = PRED_COEF[LM];
  }
  PREV[0] = 0;
  PREV[1] = 0;
  const budget = dec.storage * 8;
  // Decode at a fixed coarse resolution
  for (let i = start; i < end; i++) {
    let c = 0;
    do {
      let qi;
      const tell = dec.tell();
      if (budget - tell >= 15) {
        const pi = 2 * Math.min(i, 20);
        qi = laplaceDecode(dec, E_PROB_MODEL[prob + pi] << 7, E_PROB_MODEL[prob + pi + 1] << 6);
      } else if (budget - tell >= 2) {
        qi = dec.icdf(SMALL_ENERGY_ICDF, 2);
        qi = (qi >> 1) ^ -(qi & 1);
      } else if (budget - tell >= 1) {
        qi = -dec.bitLogp(1);
      } else {
        qi = -1;
      }
      const q = qi;
      const k = i + c * NB_EBANDS;
      const old = oldEBands[k] > -9 ? oldEBands[k] : -9;
      oldEBands[k] = f(f(f(coef * old) + PREV[c]) + q);
      PREV[c] = f(f(PREV[c] + q) - f(beta * q));
    } while (++c < C);
  }
}

/**
 * unquant_fine_energy (prev_quant = NULL: no previous fine pass)
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} oldEBands
 * @param {Int32Array} extraQuant
 * @param {EcDec} dec
 * @param {number} C
 */
export function unquantFineEnergy(start, end, oldEBands, extraQuant, dec, C) {
  // Decode finer resolution
  for (let i = start; i < end; i++) {
    const extra = extraQuant[i];
    if (extra <= 0) continue;
    if (dec.tell() + C * extra > dec.storage * 8) continue;
    let c = 0;
    do {
      const q2 = dec.bits(extra);
      let offset = f(f(f(f(q2 + 0.5) * (1 << (14 - extra))) * (1 / 16384)) - 0.5);
      offset = f(offset * f((1 << 14) * (1 / 16384)));
      oldEBands[i + c * NB_EBANDS] = f(oldEBands[i + c * NB_EBANDS] + offset);
    } while (++c < C);
  }
}

/**
 * unquant_energy_finalise: spend the bits left over on one more fine bit per
 * band, by priority.
 * @param {number} start
 * @param {number} end
 * @param {Float32Array | null} oldEBands
 * @param {Int32Array} fineQuant
 * @param {Int32Array} finePriority
 * @param {number} bitsLeft
 * @param {EcDec} dec
 * @param {number} C
 */
export function unquantEnergyFinalise(start, end, oldEBands, fineQuant, finePriority, bitsLeft, dec, C) {
  // Use up the remaining bits
  for (let prio = 0; prio < 2; prio++) {
    for (let i = start; i < end && bitsLeft >= C; i++) {
      if (fineQuant[i] >= MAX_FINE_BITS || finePriority[i] !== prio) continue;
      let c = 0;
      do {
        const q2 = dec.bits(1);
        const offset = f(f(f(q2 - 0.5) * (1 << (14 - fineQuant[i] - 1))) * (1 / 16384));
        if (oldEBands !== null) oldEBands[i + c * NB_EBANDS] = f(oldEBands[i + c * NB_EBANDS] + offset);
        bitsLeft--;
      } while (++c < C);
    }
  }
}

// ---------------------------------------------------------------------------
// Encoder side

const PREV_E = new Float32Array(2);

/**
 * loss_distortion: how far the energies moved since the last frame.
 * @param {Float32Array} eBands
 * @param {Float32Array} oldEBands
 * @param {number} start
 * @param {number} end
 * @param {number} C
 */
function lossDistortion(eBands, oldEBands, start, end, C) {
  let dist = 0;
  let c = 0;
  do {
    for (let i = start; i < end; i++) {
      const d = f(eBands[i + c * NB_EBANDS] - oldEBands[i + c * NB_EBANDS]);
      dist = f(dist + f(d * d));
    }
  } while (++c < C);
  return 200 < dist ? 200 : dist;
}

/**
 * quant_coarse_energy_impl: one pass of the coarse energy (intra or inter).
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} eBands
 * @param {Float32Array} oldEBands updated
 * @param {number} budget
 * @param {number} tell
 * @param {number} prob offset of the model in E_PROB_MODEL
 * @param {Float32Array} error
 * @param {EcEnc} enc
 * @param {number} C
 * @param {number} LM
 * @param {number} intra
 * @param {number} maxDecay
 * @param {number} lfe 1 for an LFE stream (bands above 1 never go up)
 * @returns {number} the badness (how much the coded values were clamped)
 */
function quantCoarseEnergyImpl(start, end, eBands, oldEBands, budget, tell, prob, error, enc, C, LM, intra, maxDecay, lfe) {
  let badness = 0;
  PREV_E[0] = 0;
  PREV_E[1] = 0;
  if (tell + 3 <= budget) enc.bitLogp(intra, 3);
  let coef, beta;
  if (intra) {
    coef = 0;
    beta = BETA_INTRA[0];
  } else {
    beta = BETA_COEF[LM];
    coef = PRED_COEF[LM];
  }
  // Encode at a fixed coarse resolution
  for (let i = start; i < end; i++) {
    let c = 0;
    do {
      const k = i + c * NB_EBANDS;
      const x = eBands[k];
      const oldE = -9 > oldEBands[k] ? -9 : oldEBands[k];
      const fv = f(f(x - f(coef * oldE)) - PREV_E[c]);
      // Rounding to nearest integer here is really important!
      let qi = Math.floor(f(0.5 + fv));
      const decayBound = f((-28 > oldEBands[k] ? -28 : oldEBands[k]) - maxDecay);
      // Prevent the energy from going down too quickly (e.g. for bands
      // that have just one bin)
      if (qi < 0 && x < decayBound) {
        qi += Math.trunc(f(decayBound - x));
        if (qi > 0) qi = 0;
      }
      const qi0 = qi;
      // If we don't have enough bits to encode all the energy, just assume
      // something safe.
      tell = enc.tell();
      const bitsLeft = budget - tell - 3 * C * (end - i);
      if (i !== start && bitsLeft < 30) {
        if (bitsLeft < 24) qi = Math.min(1, qi);
        if (bitsLeft < 16) qi = Math.max(-1, qi);
      }
      if (lfe && i >= 2) qi = Math.min(qi, 0);
      if (budget - tell >= 15) {
        const pi = 2 * Math.min(i, 20);
        qi = laplaceEncode(enc, qi, E_PROB_MODEL[prob + pi] << 7, E_PROB_MODEL[prob + pi + 1] << 6);
      } else if (budget - tell >= 2) {
        qi = Math.max(-1, Math.min(qi, 1));
        enc.icdf((2 * qi) ^ -(qi < 0 ? 1 : 0), SMALL_ENERGY_ICDF, 2);
      } else if (budget - tell >= 1) {
        qi = Math.min(0, qi);
        enc.bitLogp(-qi, 1);
      } else {
        qi = -1;
      }
      error[k] = f(fv - qi);
      badness += Math.abs(qi0 - qi);
      const q = qi;
      oldEBands[k] = f(f(f(coef * oldE) + PREV_E[c]) + q);
      PREV_E[c] = f(f(PREV_E[c] + q) - f(beta * q));
    } while (++c < C);
  }
  return lfe ? 0 : badness;
}

/** Scratch of quantCoarseEnergy. */
export class CoarseScratch {
  constructor() {
    this.oldIntra = new Float32Array(2 * NB_EBANDS);
    this.errorIntra = new Float32Array(2 * NB_EBANDS);
    this.startState = new EcEnc(new Uint8Array(0), 0);
    this.intraState = new EcEnc(new Uint8Array(0), 0);
    this.intraBits = new Uint8Array(1275);
  }
}

/**
 * quant_coarse_energy: code the coarse band energies, choosing between intra
 * and inter (time-predicted) coding (two passes when twoPass is set).
 * @param {number} start
 * @param {number} end
 * @param {number} effEnd
 * @param {Float32Array} eBands
 * @param {Float32Array} oldEBands
 * @param {number} budget
 * @param {Float32Array} error
 * @param {EcEnc} enc
 * @param {number} C
 * @param {number} LM
 * @param {number} nbAvailableBytes
 * @param {number} forceIntra
 * @param {Float32Array} delayedIntra one entry, updated
 * @param {number} twoPass
 * @param {number} lossRate
 * @param {CoarseScratch} s
 * @param {number} [lfe] 1 for an LFE stream
 */
export function quantCoarseEnergy(start, end, effEnd, eBands, oldEBands, budget, error, enc, C, LM,
  nbAvailableBytes, forceIntra, delayedIntra, twoPass, lossRate, s, lfe = 0) {
  let intra = forceIntra || (!twoPass && delayedIntra[0] > 2 * C * (end - start) && nbAvailableBytes > (end - start) * C) ? 1 : 0;
  const intraBias = Math.trunc(f(f(f(f(budget) * delayedIntra[0]) * lossRate) / (C * 512)));
  const newDistortion = lossDistortion(eBands, oldEBands, start, effEnd, C);
  const tell = enc.tell();
  if (tell + 3 > budget) twoPass = intra = 0;
  let maxDecay = 16;
  if (end - start > 10) {
    const d = f(0.125 * nbAvailableBytes);
    maxDecay = maxDecay < d ? maxDecay : d;
  }
  if (lfe) maxDecay = 3;
  const startState = s.startState;
  startState.copyFrom(enc);
  const oldIntra = s.oldIntra;
  const errorIntra = s.errorIntra;
  oldIntra.set(oldEBands.subarray(0, C * NB_EBANDS));
  let badness1 = 0;
  if (twoPass || intra) {
    badness1 = quantCoarseEnergyImpl(start, end, eBands, oldIntra, budget, tell, (LM * 2 + 1) * 42, errorIntra, enc, C, LM, 1, maxDecay, lfe);
  }
  if (!intra) {
    const tellIntra = enc.tellFrac();
    const intraState = s.intraState;
    intraState.copyFrom(enc);
    const nstartBytes = startState.rangeBytes();
    const nintraBytes = intraState.rangeBytes();
    const buf = intraState.buf;
    // Copy bits from intra bit-stream
    s.intraBits.set(buf.subarray(nstartBytes, nintraBytes));
    enc.copyFrom(startState);
    const badness2 = quantCoarseEnergyImpl(start, end, eBands, oldEBands, budget, tell, (LM * 2 + intra) * 42, error, enc, C, LM, 0, maxDecay, lfe);
    if (twoPass && (badness1 < badness2 || (badness1 === badness2 && enc.tellFrac() + intraBias > tellIntra))) {
      enc.copyFrom(intraState);
      // Copy intra bits to bit-stream
      buf.set(s.intraBits.subarray(0, nintraBytes - nstartBytes), nstartBytes);
      oldEBands.set(oldIntra.subarray(0, C * NB_EBANDS));
      error.set(errorIntra.subarray(0, C * NB_EBANDS));
      intra = 1;
    }
  } else {
    oldEBands.set(oldIntra.subarray(0, C * NB_EBANDS));
    error.set(errorIntra.subarray(0, C * NB_EBANDS));
  }
  if (intra) delayedIntra[0] = newDistortion;
  else delayedIntra[0] = f(f(f(PRED_COEF[LM] * PRED_COEF[LM]) * delayedIntra[0]) + newDistortion);
}

/**
 * quant_fine_energy (prev_quant = NULL)
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} oldEBands
 * @param {Float32Array} error
 * @param {Int32Array} extraQuant
 * @param {EcEnc} enc
 * @param {number} C
 */
export function quantFineEnergy(start, end, oldEBands, error, extraQuant, enc, C) {
  // Encode finer resolution
  for (let i = start; i < end; i++) {
    const eq = extraQuant[i];
    const extra = (1 << eq) << 16 >> 16;
    if (eq <= 0) continue;
    if (enc.tell() + C * eq > enc.storage * 8) continue;
    let c = 0;
    do {
      const k = i + c * NB_EBANDS;
      let q2 = Math.floor(f(f(error[k] + 0.5) * extra));
      if (q2 > extra - 1) q2 = extra - 1;
      if (q2 < 0) q2 = 0;
      enc.bits(q2, eq);
      let offset = f(f(f(f(q2 + 0.5) * (1 << (14 - eq))) * (1 / 16384)) - 0.5);
      offset = f(offset * f((1 << 14) * (1 / 16384)));
      oldEBands[k] = f(oldEBands[k] + offset);
      error[k] = f(error[k] - offset);
    } while (++c < C);
  }
}

/**
 * quant_energy_finalise: spend the bits left over on one more fine bit per
 * band, by priority.
 * @param {number} start
 * @param {number} end
 * @param {Float32Array} oldEBands
 * @param {Float32Array} error
 * @param {Int32Array} fineQuant
 * @param {Int32Array} finePriority
 * @param {number} bitsLeft
 * @param {EcEnc} enc
 * @param {number} C
 */
export function quantEnergyFinalise(start, end, oldEBands, error, fineQuant, finePriority, bitsLeft, enc, C) {
  // Use up the remaining bits
  for (let prio = 0; prio < 2; prio++) {
    for (let i = start; i < end && bitsLeft >= C; i++) {
      if (fineQuant[i] >= MAX_FINE_BITS || finePriority[i] !== prio) continue;
      let c = 0;
      do {
        const k = i + c * NB_EBANDS;
        const q2 = error[k] < 0 ? 0 : 1;
        enc.bits(q2, 1);
        const offset = f(f(f(q2 - 0.5) * (1 << (14 - fineQuant[i] - 1))) * (1 / 16384));
        oldEBands[k] = f(oldEBands[k] + offset);
        error[k] = f(error[k] - offset);
        bitsLeft--;
      } while (++c < C);
    }
  }
}

/**
 * amp2Log2: band amplitudes to log2 energies relative to the band means.
 * @param {number} effEnd
 * @param {number} end
 * @param {Float32Array} bandE
 * @param {Float32Array} bandLogE
 * @param {number} C
 */
export function amp2Log2(effEnd, end, bandE, bandLogE, C) {
  let c = 0;
  do {
    for (let i = 0; i < effEnd; i++) {
      bandLogE[i + c * NB_EBANDS] = f(celtLog2(bandE[i + c * NB_EBANDS]) - E_MEANS[i]);
    }
    for (let i = effEnd; i < end; i++) bandLogE[c * NB_EBANDS + i] = -14;
  } while (++c < C);
}
