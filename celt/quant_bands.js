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

import { laplaceDecode } from '../core/laplace.js';
import { BETA_COEF, BETA_INTRA, E_PROB_MODEL, MODE, PRED_COEF } from './tables.js';
import { MAX_FINE_BITS } from './rate.js';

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
