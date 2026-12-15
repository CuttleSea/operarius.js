// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// SILK LPC and NLSF routines of the decoder: NLSF decoding (NLSF_unpack.c,
// NLSF_decode.c, NLSF_stabilize.c, sort.c), NLSF to LPC conversion
// (NLSF2A.c, LPC_fit.c), bandwidth expansion (bwexpander.c,
// bwexpander_32.c), the LPC stability test (LPC_inv_pred_gain.c) and the
// LPC analysis filter (LPC_analysis_filter.c).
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
// silk/LPC_fit.c carries this notice instead (same licence):
/*
Copyright (c) 2013, Koen Vos. All rights reserved.
(The conditions and disclaimer are those above.)
*/

import { LSF_COS_TAB_FIX_Q12 } from './tables.js';
import {
  INT32_MAX, INT32_MIN, inverse32VarQ, mulRshiftRound, rshiftRound, sat16, smlabb, smmul, smulbb, smlawb, smulww, subSat32,
} from './macros.js';

/** @typedef {import('./tables.js').NLSF_CB_WB} NlsfCb */

export const MAX_LPC_ORDER = 16;
const NLSF_QUANT_MAX_AMPLITUDE = 4;
const NLSF_QUANT_LEVEL_ADJ_Q10 = 102; // SILK_FIX_CONST(0.1, 10)
const MAX_LPC_STABILIZE_ITERATIONS = 16;
const QA = 16; // NLSF2A
const A_LIMIT = 16773022; // SILK_FIX_CONST(0.99975, 24)
const MIN_INV_GAIN_Q30 = 107374; // SILK_FIX_CONST(1.0f / MAX_PREDICTION_POWER_GAIN, 30)

/**
 * silk_NLSF_unpack: entropy table indices and predictor coefficients for a
 * first-stage codebook vector.
 * @param {Int16Array} ecIx out [order]
 * @param {Uint8Array} predQ8 out [order]
 * @param {NlsfCb} cb
 * @param {number} cb1Index
 */
export function nlsfUnpack(ecIx, predQ8, cb, cb1Index) {
  const order = cb.order;
  let p = (cb1Index * order) / 2;
  for (let i = 0; i < order; i += 2) {
    const entry = cb.ec_sel[p++];
    ecIx[i] = smulbb((entry >> 1) & 7, 2 * NLSF_QUANT_MAX_AMPLITUDE + 1);
    predQ8[i] = cb.pred_Q8[i + (entry & 1) * (order - 1)];
    ecIx[i + 1] = smulbb((entry >> 5) & 7, 2 * NLSF_QUANT_MAX_AMPLITUDE + 1);
    predQ8[i + 1] = cb.pred_Q8[i + ((entry >> 4) & 1) * (order - 1) + 1];
  }
}

const ecIxTmp = new Int16Array(MAX_LPC_ORDER);
const predTmp = new Uint8Array(MAX_LPC_ORDER);
const resQ10 = new Int16Array(MAX_LPC_ORDER);

/**
 * silk_NLSF_decode: NLSF vector from the codebook path.
 * @param {Int16Array} nlsfQ15 out [order]
 * @param {Int8Array} indices [order + 1]
 * @param {NlsfCb} cb
 */
export function nlsfDecode(nlsfQ15, indices, cb) {
  const order = cb.order;
  nlsfUnpack(ecIxTmp, predTmp, cb, indices[0]);
  // silk_NLSF_residual_dequant: predictive dequantizer
  const step = cb.quantStepSize_Q16;
  let outQ10 = 0;
  for (let i = order - 1; i >= 0; i--) {
    const predQ10 = smulbb(outQ10, predTmp[i]) >> 8;
    outQ10 = indices[i + 1] << 10;
    if (outQ10 > 0) outQ10 -= NLSF_QUANT_LEVEL_ADJ_Q10;
    else if (outQ10 < 0) outQ10 += NLSF_QUANT_LEVEL_ADJ_Q10;
    outQ10 = smlawb(predQ10, outQ10, step);
    resQ10[i] = outQ10;
  }
  // Apply inverse square-rooted weights to first stage and add to output
  const cbo = indices[0] * order;
  for (let i = 0; i < order; i++) {
    const t = (((resQ10[i] << 14) / cb.CB1_Wght_Q9[cbo + i]) | 0) + (cb.CB1_NLSF_Q8[cbo + i] << 7);
    nlsfQ15[i] = t < 0 ? 0 : t > 32767 ? 32767 : t;
  }
  // NLSF stabilization
  nlsfStabilize(nlsfQ15, cb.deltaMin_Q15, order);
}

/**
 * silk_NLSF_stabilize: enforce the minimum distances between NLSFs.
 * @param {Int16Array} nlsfQ15 [L]
 * @param {Int16Array} deltaMin [L + 1]
 * @param {number} L
 */
export function nlsfStabilize(nlsfQ15, deltaMin, L) {
  const MAX_LOOPS = 20;
  let loops;
  for (loops = 0; loops < MAX_LOOPS; loops++) {
    // Find smallest distance
    let minDiff = nlsfQ15[0] - deltaMin[0];
    let I = 0;
    for (let i = 1; i <= L - 1; i++) {
      const diff = nlsfQ15[i] - (nlsfQ15[i - 1] + deltaMin[i]);
      if (diff < minDiff) {
        minDiff = diff;
        I = i;
      }
    }
    // Last element
    const diff = (1 << 15) - (nlsfQ15[L - 1] + deltaMin[L]);
    if (diff < minDiff) {
      minDiff = diff;
      I = L;
    }
    // Now check if the smallest distance is non-negative
    if (minDiff >= 0) return;
    if (I === 0) {
      // Move away from lower limit
      nlsfQ15[0] = deltaMin[0];
    } else if (I === L) {
      // Move away from higher limit
      nlsfQ15[L - 1] = (1 << 15) - deltaMin[L];
    } else {
      // Find the lower extreme for the location of the current center frequency
      let minCenter = 0;
      for (let k = 0; k < I; k++) minCenter += deltaMin[k];
      minCenter += deltaMin[I] >> 1;
      // Find the upper extreme for the location of the current center frequency
      let maxCenter = 1 << 15;
      for (let k = L; k > I; k--) maxCenter -= deltaMin[k];
      maxCenter -= deltaMin[I] >> 1;
      // Move apart, sorted by value, keeping the same center frequency
      let c = rshiftRound(nlsfQ15[I - 1] + nlsfQ15[I], 1);
      c = minCenter > maxCenter ? (c > minCenter ? minCenter : c < maxCenter ? maxCenter : c) : c > maxCenter ? maxCenter : c < minCenter ? minCenter : c;
      const center = (c << 16) >> 16;
      nlsfQ15[I - 1] = center - (deltaMin[I] >> 1);
      nlsfQ15[I] = nlsfQ15[I - 1] + deltaMin[I];
    }
  }
  // Safe and simple fall back method, which is less ideal than the above
  if (loops === MAX_LOOPS) {
    // Insertion sort (fast for already almost sorted arrays):
    // silk_insertion_sort_increasing_all_values_int16
    for (let i = 1; i < L; i++) {
      const value = nlsfQ15[i];
      let j;
      for (j = i - 1; j >= 0 && value < nlsfQ15[j]; j--) nlsfQ15[j + 1] = nlsfQ15[j];
      nlsfQ15[j + 1] = value;
    }
    // First NLSF should be no less than NDeltaMin[0]
    nlsfQ15[0] = Math.max(nlsfQ15[0], deltaMin[0]);
    // Keep delta_min distance between the NLSFs
    for (let i = 1; i < L; i++) nlsfQ15[i] = Math.max(nlsfQ15[i], sat16(nlsfQ15[i - 1] + deltaMin[i]));
    // Last NLSF should be no higher than 1 - NDeltaMin[L]
    nlsfQ15[L - 1] = Math.min(nlsfQ15[L - 1], (1 << 15) - deltaMin[L]);
    // Keep NDeltaMin distance between the NLSFs
    for (let i = L - 2; i >= 0; i--) nlsfQ15[i] = Math.min(nlsfQ15[i], nlsfQ15[i + 1] - deltaMin[i + 1]);
  }
}

/**
 * silk_bwexpander: chirp (bandwidth expand) an int16 AR filter.
 * @param {Int16Array} ar
 * @param {number} off
 * @param {number} d
 * @param {number} chirpQ16
 */
export function bwexpander(ar, off, d, chirpQ16) {
  const chirpMinusOneQ16 = chirpQ16 - 65536;
  // NB: Dont use silk_SMULWB, instead of silk_RSHIFT_ROUND( silk_MUL(), 16 ), below.
  // Bias in silk_SMULWB can lead to unstable filters
  for (let i = 0; i < d - 1; i++) {
    ar[off + i] = rshiftRound(Math.imul(chirpQ16, ar[off + i]), 16);
    chirpQ16 += rshiftRound(Math.imul(chirpQ16, chirpMinusOneQ16), 16);
  }
  ar[off + d - 1] = rshiftRound(Math.imul(chirpQ16, ar[off + d - 1]), 16);
}

/**
 * silk_bwexpander_32: chirp an int32 AR filter.
 * @param {Int32Array} ar
 * @param {number} d
 * @param {number} chirpQ16
 */
export function bwexpander32(ar, d, chirpQ16) {
  const chirpMinusOneQ16 = chirpQ16 - 65536;
  for (let i = 0; i < d - 1; i++) {
    ar[i] = smulww(chirpQ16, ar[i]);
    chirpQ16 += rshiftRound(Math.imul(chirpQ16, chirpMinusOneQ16), 16);
  }
  ar[d - 1] = smulww(chirpQ16, ar[d - 1]);
}

/**
 * silk_LPC_fit: int32 coefficients to int16 without wrap-around.
 * @param {Int16Array} aQout out [d]
 * @param {number} oo offset in aQout
 * @param {Int32Array} aQin in/out [d]
 * @param {number} Qout
 * @param {number} Qin
 * @param {number} d
 */
export function lpcFit(aQout, oo, aQin, Qout, Qin, d) {
  let idx = 0;
  let i;
  // Limit the maximum absolute value of the prediction coefficients, so that they'll fit in int16
  for (i = 0; i < 10; i++) {
    // Find maximum absolute value and its index
    let maxabs = 0;
    for (let k = 0; k < d; k++) {
      const a = aQin[k];
      const absval = a > 0 ? a : -a | 0;
      if (absval > maxabs) {
        maxabs = absval;
        idx = k;
      }
    }
    maxabs = rshiftRound(maxabs, Qin - Qout);
    if (maxabs > 32767) {
      // Reduce magnitude of prediction coefficients
      maxabs = Math.min(maxabs, 163838); // ( silk_int32_MAX >> 14 ) + silk_int16_MAX = 163838
      const chirpQ16 = 65470 - (((maxabs - 32767) << 14) / (Math.imul(maxabs, idx + 1) >> 2) | 0);
      bwexpander32(aQin, d, chirpQ16);
    } else {
      break;
    }
  }
  if (i === 10) {
    // Reached the last iteration, clip the coefficients
    for (let k = 0; k < d; k++) {
      aQout[oo + k] = sat16(rshiftRound(aQin[k], Qin - Qout));
      aQin[k] = aQout[oo + k] << (Qin - Qout);
    }
  } else {
    for (let k = 0; k < d; k++) aQout[oo + k] = rshiftRound(aQin[k], Qin - Qout);
  }
}

const AtmpQA = new Int32Array(MAX_LPC_ORDER);

/**
 * silk_LPC_inverse_pred_gain: the inverse prediction gain (Q30) of an LPC
 * filter, or 0 if the filter is unstable.
 * @param {Int16Array} aQ12
 * @param {number} off
 * @param {number} order
 */
export function lpcInversePredGain(aQ12, off, order) {
  const A = AtmpQA;
  let dcResp = 0;
  // Increase Q domain of the AR coefficients
  for (let k = 0; k < order; k++) {
    dcResp += aQ12[off + k];
    A[k] = aQ12[off + k] << 12;
  }
  // If the DC is unstable, we don't even need to do the full calculations
  if (dcResp >= 4096) return 0;
  // LPC_inverse_pred_gain_QA_c
  let invGainQ30 = 1 << 30;
  let k;
  for (k = order - 1; k > 0; k--) {
    // Check for stability
    if (A[k] > A_LIMIT || A[k] < -A_LIMIT) return 0;
    // Set RC equal to negated AR coef
    const rcQ31 = -(A[k] << (31 - 24)) | 0;
    // rc_mult1_Q30 range: [ 1 : 2^30 ]
    const rcMult1Q30 = ((1 << 30) - smmul(rcQ31, rcQ31)) | 0;
    // Update inverse gain
    // invGain_Q30 range: [ 0 : 2^30 ]
    invGainQ30 = smmul(invGainQ30, rcMult1Q30) << 2;
    if (invGainQ30 < MIN_INV_GAIN_Q30) return 0;
    // rc_mult2 range: [ 2^30 : silk_int32_MAX ]
    const mult2Q = 32 - Math.clz32(rcMult1Q30 > 0 ? rcMult1Q30 : -rcMult1Q30 | 0);
    const rcMult2 = inverse32VarQ(rcMult1Q30, mult2Q + 30);
    // Update AR coefficient
    for (let n = 0; n < (k + 1) >> 1; n++) {
      const tmp1 = A[n];
      const tmp2 = A[k - n - 1];
      let t = mulRshiftRound(subSat32(tmp1, mulRshiftRound(tmp2, rcQ31, 31) | 0), rcMult2, mult2Q);
      if (t > INT32_MAX || t < INT32_MIN) return 0;
      A[n] = t;
      t = mulRshiftRound(subSat32(tmp2, mulRshiftRound(tmp1, rcQ31, 31) | 0), rcMult2, mult2Q);
      if (t > INT32_MAX || t < INT32_MIN) return 0;
      A[k - n - 1] = t;
    }
  }
  // Check for stability
  if (A[k] > A_LIMIT || A[k] < -A_LIMIT) return 0;
  // Set RC equal to negated AR coef
  const rcQ31 = -(A[0] << (31 - 24)) | 0;
  // Range: [ 1 : 2^30 ]
  const rcMult1Q30 = ((1 << 30) - smmul(rcQ31, rcQ31)) | 0;
  // Update inverse gain
  // Range: [ 0 : 2^30 ]
  invGainQ30 = smmul(invGainQ30, rcMult1Q30) << 2;
  if (invGainQ30 < MIN_INV_GAIN_Q30) return 0;
  return invGainQ30;
}

const ORDERING16 = Uint8Array.of(0, 15, 8, 7, 4, 11, 12, 3, 2, 13, 10, 5, 6, 9, 14, 1);
const ORDERING10 = Uint8Array.of(0, 9, 6, 3, 4, 5, 8, 1, 2, 7);
const cosLsfQA = new Int32Array(MAX_LPC_ORDER);
const P = new Int32Array(MAX_LPC_ORDER / 2 + 1);
const Q = new Int32Array(MAX_LPC_ORDER / 2 + 1);
const a32QA1 = new Int32Array(MAX_LPC_ORDER);

/**
 * silk_NLSF2A_find_poly: helper polynomial from interleaved 2*cos(LSFs).
 * @param {Int32Array} out [dd + 1]
 * @param {Int32Array} cLSF
 * @param {number} co offset of the first cos value in cLSF (stride 2)
 * @param {number} dd
 */
function findPoly(out, cLSF, co, dd) {
  out[0] = 1 << QA;
  out[1] = -cLSF[co];
  for (let k = 1; k < dd; k++) {
    const ftmp = cLSF[co + 2 * k]; // QA
    out[k + 1] = (out[k - 1] << 1) - mulRshiftRound(ftmp, out[k], QA);
    for (let n = k; n > 1; n--) out[n] += out[n - 2] - mulRshiftRound(ftmp, out[n - 1], QA);
    out[1] -= ftmp;
  }
}

/**
 * silk_NLSF2A: monic whitening filter coefficients (Q12) from NLSFs (Q15).
 * @param {Int16Array} aQ12 out [d]
 * @param {number} ao offset in aQ12
 * @param {Int16Array} nlsf [d]
 * @param {number} d 10 or 16
 */
export function nlsf2a(aQ12, ao, nlsf, d) {
  // This ordering was found to maximize quality. It improves numerical accuracy of
  // silk_NLSF2A_find_poly() compared to "standard" ordering.
  const ordering = d === 16 ? ORDERING16 : ORDERING10;
  // convert LSFs to 2*cos(LSF), using piecewise linear curve from table
  for (let k = 0; k < d; k++) {
    // f_int on a scale 0-127 (rounded down)
    const fInt = nlsf[k] >> (15 - 7);
    // f_frac, range: 0..255
    const fFrac = nlsf[k] - (fInt << (15 - 7));
    // Read start and end value from table
    const cosVal = LSF_COS_TAB_FIX_Q12[fInt]; // Q12
    const delta = LSF_COS_TAB_FIX_Q12[fInt + 1] - cosVal; // Q12, with a range of 0..200
    // Linear interpolation
    cosLsfQA[ordering[k]] = rshiftRound((cosVal << 8) + Math.imul(delta, fFrac), 20 - QA); // QA
  }
  const dd = d >> 1;
  // generate even and odd polynomials using convolution
  findPoly(P, cosLsfQA, 0, dd);
  findPoly(Q, cosLsfQA, 1, dd);
  // convert even and odd polynomials to opus_int32 Q12 filter coefs
  for (let k = 0; k < dd; k++) {
    const Ptmp = (P[k + 1] + P[k]) | 0;
    const Qtmp = (Q[k + 1] - Q[k]) | 0;
    // the Ptmp and Qtmp values at this stage need to fit in int32
    a32QA1[k] = -Qtmp - Ptmp; // QA+1
    a32QA1[d - k - 1] = Qtmp - Ptmp; // QA+1
  }
  // Convert int32 coefficients to Q12 int16 coefs
  lpcFit(aQ12, ao, a32QA1, 12, QA + 1, d);
  for (let i = 0; lpcInversePredGain(aQ12, ao, d) === 0 && i < MAX_LPC_STABILIZE_ITERATIONS; i++) {
    // Prediction coefficients are (too close to) unstable; apply bandwidth expansion
    // on the unscaled coefficients, convert to Q12 and measure again
    bwexpander32(a32QA1, d, 65536 - (2 << i));
    for (let k = 0; k < d; k++) aQ12[ao + k] = rshiftRound(a32QA1[k], QA + 1 - 12); // QA+1 -> Q12
  }
}

/**
 * silk_LPC_analysis_filter: out[ix] = in[ix] - sum B[j] in[ix-1-j] (Q12),
 * the first d outputs zero.
 * @param {Int16Array} out @param {number} oo
 * @param {Int16Array} inp @param {number} io
 * @param {Int16Array} B @param {number} bo
 * @param {number} len
 * @param {number} d
 */
export function lpcAnalysisFilter(out, oo, inp, io, B, bo, len, d) {
  for (let ix = d; ix < len; ix++) {
    const p = io + ix - 1;
    let out32Q12 = smulbb(inp[p], B[bo]);
    // Allowing wrap around so that two wraps can cancel each other. The rare
    // cases where the result wraps around can only be triggered by invalid streams
    for (let j = 1; j < d; j++) out32Q12 = smlabb(out32Q12, inp[p - j], B[bo + j]);
    // Subtract prediction
    out32Q12 = ((inp[p + 1] << 12) - out32Q12) | 0;
    // Scale to Q0
    out[oo + ix] = sat16(rshiftRound(out32Q12, 12));
  }
  // Set first d output samples to zero
  out.fill(0, oo, oo + d);
}
