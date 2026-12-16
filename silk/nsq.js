// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// SILK encoder: the noise shaping quantisers (NSQ.c, NSQ_del_dec.c, NSQ.h).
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

import { addSat32, subSat32, smulbb, smlabb, smulwb, smlawb, smulww, rshiftRound, sat16, silkRand, div32VarQ,
  inverse32VarQ, limit, INT32_MAX } from './macros.js';
import { QUANTIZATION_OFFSETS_Q10 } from './tables.js';
import { lpcAnalysisFilter, MAX_LPC_ORDER } from './lpc.js';

const MAX_FRAME_LENGTH = 320;
const MAX_SUB_FRAME_LENGTH = 80;
const MAX_SHAPE_LPC_ORDER = 24;
const NSQ_LPC_BUF_LENGTH = MAX_LPC_ORDER;
const LTP_ORDER = 5;
const HARM_SHAPE_FIR_TAPS = 3;
const DECISION_DELAY = 40;
const QUANT_LEVEL_ADJUST_Q10 = 80;
const TYPE_VOICED = 2;
const MAX_DEL_DEC_STATES = 4;

/** silk_nsq_state */
export class NsqState {
  constructor() {
    this.xq = new Int16Array(2 * MAX_FRAME_LENGTH);
    this.sLTP_shp_Q14 = new Int32Array(2 * MAX_FRAME_LENGTH);
    this.sLPC_Q14 = new Int32Array(MAX_SUB_FRAME_LENGTH + NSQ_LPC_BUF_LENGTH);
    this.sAR2_Q14 = new Int32Array(MAX_SHAPE_LPC_ORDER);
    this.sLF_AR_shp_Q14 = 0;
    this.sDiff_shp_Q14 = 0;
    this.lagPrev = 0;
    this.sLTP_buf_idx = 0;
    this.sLTP_shp_buf_idx = 0;
    this.rand_seed = 0;
    this.prev_gain_Q16 = 0;
    this.rewhite_flag = 0;
  }

  clear() {
    this.xq.fill(0);
    this.sLTP_shp_Q14.fill(0);
    this.sLPC_Q14.fill(0);
    this.sAR2_Q14.fill(0);
    this.sLF_AR_shp_Q14 = 0;
    this.sDiff_shp_Q14 = 0;
    this.lagPrev = 0;
    this.sLTP_buf_idx = 0;
    this.sLTP_shp_buf_idx = 0;
    this.rand_seed = 0;
    this.prev_gain_Q16 = 0;
    this.rewhite_flag = 0;
  }

  /** @param {NsqState} o */
  copyFrom(o) {
    this.xq.set(o.xq);
    this.sLTP_shp_Q14.set(o.sLTP_shp_Q14);
    this.sLPC_Q14.set(o.sLPC_Q14);
    this.sAR2_Q14.set(o.sAR2_Q14);
    this.sLF_AR_shp_Q14 = o.sLF_AR_shp_Q14;
    this.sDiff_shp_Q14 = o.sDiff_shp_Q14;
    this.lagPrev = o.lagPrev;
    this.sLTP_buf_idx = o.sLTP_buf_idx;
    this.sLTP_shp_buf_idx = o.sLTP_shp_buf_idx;
    this.rand_seed = o.rand_seed;
    this.prev_gain_Q16 = o.prev_gain_Q16;
    this.rewhite_flag = o.rewhite_flag;
  }
}

/**
 * silk_noise_shape_quantizer_short_prediction
 * @param {Int32Array} buf @param {number} p index of buf32[0]
 * @param {Int16Array} coef @param {number} co @param {number} order
 */
function shortPrediction(buf, p, coef, co, order) {
  // Avoids introducing a bias because silk_SMLAWB() always rounds to -inf
  let out = order >> 1;
  for (let j = 0; j < order; j++) out = smlawb(out, buf[p - j], coef[co + j]);
  return out;
}

const sLTPQ15 = new Int32Array(2 * MAX_FRAME_LENGTH);
const sLTP = new Int16Array(2 * MAX_FRAME_LENGTH);
const xScQ10 = new Int32Array(MAX_SUB_FRAME_LENGTH);

/**
 * The parameters of one frame for the quantisers.
 * @typedef {object} NsqParams
 * @property {Int16Array} PredCoef_Q12 [2 * MAX_LPC_ORDER]
 * @property {Int16Array} LTPCoef_Q14 [LTP_ORDER * MAX_NB_SUBFR]
 * @property {Int16Array} AR_Q13 [MAX_NB_SUBFR * MAX_SHAPE_LPC_ORDER]
 * @property {Int32Array} HarmShapeGain_Q14
 * @property {Int32Array} Tilt_Q14
 * @property {Int32Array} LF_shp_Q14
 * @property {Int32Array} Gains_Q16
 * @property {Int32Array} pitchL
 * @property {number} Lambda_Q10
 * @property {number} LTP_scale_Q14
 */

/**
 * silk_NSQ
 * @param {any} psEncC the channel state (frame geometry)
 * @param {NsqState} NSQ
 * @param {any} psIndices
 * @param {Int16Array} x16 [frame_length]
 * @param {Int8Array} pulses out
 * @param {NsqParams} p
 */
export function nsq(psEncC, NSQ, psIndices, x16, pulses, p) {
  const ltpMem = psEncC.ltp_mem_length;
  const subfrLen = psEncC.subfr_length;
  NSQ.rand_seed = psIndices.Seed;
  // Set unvoiced lag to the previous one, overwrite later for voiced
  let lag = NSQ.lagPrev;
  const offsetQ10 = QUANTIZATION_OFFSETS_Q10[(psIndices.signalType >> 1) * 2 + psIndices.quantOffsetType];
  const lsfInterpolationFlag = psIndices.NLSFInterpCoef_Q2 === 4 ? 0 : 1;
  // Set up pointers to start of sub frame
  NSQ.sLTP_shp_buf_idx = ltpMem;
  NSQ.sLTP_buf_idx = ltpMem;
  let pxq = ltpMem;
  let xo = 0;
  let po = 0;
  for (let k = 0; k < psEncC.nb_subfr; k++) {
    const aOff = ((k >> 1) | (1 - lsfInterpolationFlag)) * MAX_LPC_ORDER;
    const bOff = k * LTP_ORDER;
    const arOff = k * MAX_SHAPE_LPC_ORDER;
    // Noise shape parameters
    let harm = p.HarmShapeGain_Q14[k] >> 2;
    harm |= (p.HarmShapeGain_Q14[k] >> 1) << 16;
    NSQ.rewhite_flag = 0;
    if (psIndices.signalType === TYPE_VOICED) {
      // Voiced
      lag = p.pitchL[k];
      // Re-whitening
      if ((k & (3 - (lsfInterpolationFlag << 1))) === 0) {
        // Rewhiten with new A coefs
        const startIdx = ltpMem - lag - psEncC.predictLPCOrder - LTP_ORDER / 2;
        lpcAnalysisFilter(sLTP, startIdx, NSQ.xq, startIdx + k * subfrLen, p.PredCoef_Q12, aOff, ltpMem - startIdx,
          psEncC.predictLPCOrder);
        NSQ.rewhite_flag = 1;
        NSQ.sLTP_buf_idx = ltpMem;
      }
    }
    nsqScaleStates(psEncC, NSQ, x16, xo, k, p, psIndices.signalType);
    noiseShapeQuantizer(NSQ, psIndices.signalType, pulses, po, NSQ.xq, pxq, p.PredCoef_Q12, aOff, p.LTPCoef_Q14, bOff,
      p.AR_Q13, arOff, lag, harm, p.Tilt_Q14[k], p.LF_shp_Q14[k], p.Gains_Q16[k], p.Lambda_Q10, offsetQ10, subfrLen,
      psEncC.shapingLPCOrder, psEncC.predictLPCOrder);
    xo += subfrLen;
    po += subfrLen;
    pxq += subfrLen;
  }
  // Update lagPrev for next frame
  NSQ.lagPrev = p.pitchL[psEncC.nb_subfr - 1];
  // Save quantized speech and noise shaping signals
  NSQ.xq.copyWithin(0, psEncC.frame_length, psEncC.frame_length + ltpMem);
  NSQ.sLTP_shp_Q14.copyWithin(0, psEncC.frame_length, psEncC.frame_length + ltpMem);
}

/**
 * silk_noise_shape_quantizer
 * @param {NsqState} NSQ @param {number} signalType
 * @param {Int8Array} pulses @param {number} po
 * @param {Int16Array} xq @param {number} xqo
 * @param {Int16Array} aQ12 @param {number} ao
 * @param {Int16Array} bQ14 @param {number} bo
 * @param {Int16Array} AR @param {number} aro
 * @param {number} lag @param {number} harm @param {number} tiltQ14 @param {number} LFshpQ14 @param {number} gainQ16
 * @param {number} lambdaQ10 @param {number} offsetQ10 @param {number} length
 * @param {number} shapingLPCOrder @param {number} predictLPCOrder
 */
function noiseShapeQuantizer(NSQ, signalType, pulses, po, xq, xqo, aQ12, ao, bQ14, bo, AR, aro, lag, harm, tiltQ14,
  LFshpQ14, gainQ16, lambdaQ10, offsetQ10, length, shapingLPCOrder, predictLPCOrder) {
  const xSc = xScQ10;
  let shp = NSQ.sLTP_shp_buf_idx - lag + (HARM_SHAPE_FIR_TAPS >> 1);
  let pred = NSQ.sLTP_buf_idx - lag + (LTP_ORDER >> 1);
  const gainQ10 = gainQ16 >> 6;
  // Set up short term AR state
  let psLPC = NSQ_LPC_BUF_LENGTH - 1;
  const sLPC = NSQ.sLPC_Q14;
  const sAR2 = NSQ.sAR2_Q14;
  const shpBuf = NSQ.sLTP_shp_Q14;
  for (let i = 0; i < length; i++) {
    NSQ.rand_seed = silkRand(NSQ.rand_seed);
    // Short-term prediction
    const LPCpredQ10 = shortPrediction(sLPC, psLPC, aQ12, ao, predictLPCOrder);
    // Long-term prediction
    let LTPpredQ13;
    if (signalType === TYPE_VOICED) {
      // Unrolled loop
      LTPpredQ13 = 2;
      LTPpredQ13 = smlawb(LTPpredQ13, sLTPQ15[pred], bQ14[bo]);
      LTPpredQ13 = smlawb(LTPpredQ13, sLTPQ15[pred - 1], bQ14[bo + 1]);
      LTPpredQ13 = smlawb(LTPpredQ13, sLTPQ15[pred - 2], bQ14[bo + 2]);
      LTPpredQ13 = smlawb(LTPpredQ13, sLTPQ15[pred - 3], bQ14[bo + 3]);
      LTPpredQ13 = smlawb(LTPpredQ13, sLTPQ15[pred - 4], bQ14[bo + 4]);
      pred++;
    } else {
      LTPpredQ13 = 0;
    }
    // Noise shape feedback (silk_NSQ_noise_shape_feedback_loop)
    let tmp2 = NSQ.sDiff_shp_Q14;
    let tmp1 = sAR2[0];
    sAR2[0] = tmp2;
    let nARQ12 = shapingLPCOrder >> 1;
    nARQ12 = smlawb(nARQ12, tmp2, AR[aro]);
    for (let j = 2; j < shapingLPCOrder; j += 2) {
      tmp2 = sAR2[j - 1];
      sAR2[j - 1] = tmp1;
      nARQ12 = smlawb(nARQ12, tmp1, AR[aro + j - 1]);
      tmp1 = sAR2[j];
      sAR2[j] = tmp2;
      nARQ12 = smlawb(nARQ12, tmp2, AR[aro + j]);
    }
    sAR2[shapingLPCOrder - 1] = tmp1;
    nARQ12 = smlawb(nARQ12, tmp1, AR[aro + shapingLPCOrder - 1]);
    nARQ12 <<= 1; // Q11 -> Q12
    nARQ12 = smlawb(nARQ12, NSQ.sLF_AR_shp_Q14, tiltQ14);
    let nLFQ12 = smulwb(shpBuf[NSQ.sLTP_shp_buf_idx - 1], LFshpQ14);
    nLFQ12 = smlawb(nLFQ12, NSQ.sLF_AR_shp_Q14, LFshpQ14 >> 16);
    tmp1 = ((LPCpredQ10 << 2) - nARQ12) | 0; // Q12
    tmp1 = (tmp1 - nLFQ12) | 0; // Q12
    if (lag > 0) {
      // Symmetric, packed FIR coefficients
      let nLTPQ13 = smulwb(addSat32(shpBuf[shp], shpBuf[shp - 2]), harm);
      nLTPQ13 = smlawb(nLTPQ13, shpBuf[shp - 1], harm >> 16);
      nLTPQ13 <<= 1;
      shp++;
      tmp2 = (LTPpredQ13 - nLTPQ13) | 0; // Q13
      tmp1 = (tmp2 + (tmp1 << 1)) | 0; // Q13
      tmp1 = rshiftRound(tmp1, 3); // Q10
    } else {
      tmp1 = rshiftRound(tmp1, 2); // Q10
    }
    let rQ10 = (xSc[i] - tmp1) | 0; // residual error Q10
    // Flip sign depending on dither
    if (NSQ.rand_seed < 0) rQ10 = -rQ10;
    rQ10 = limit(rQ10, -(31 << 10), 30 << 10);
    // Find two quantization level candidates and measure their rate-distortion
    let q1Q10 = (rQ10 - offsetQ10) | 0;
    let q1Q0 = q1Q10 >> 10;
    if (lambdaQ10 > 2048) {
      // For aggressive RDO, the bias becomes more than one pulse.
      const rdoOffset = ((lambdaQ10 / 2) | 0) - 512;
      if (q1Q10 > rdoOffset) q1Q0 = (q1Q10 - rdoOffset) >> 10;
      else if (q1Q10 < -rdoOffset) q1Q0 = (q1Q10 + rdoOffset) >> 10;
      else if (q1Q10 < 0) q1Q0 = -1;
      else q1Q0 = 0;
    }
    let q2Q10;
    let rd1Q20;
    let rd2Q20;
    if (q1Q0 > 0) {
      q1Q10 = (q1Q0 << 10) - QUANT_LEVEL_ADJUST_Q10;
      q1Q10 = q1Q10 + offsetQ10;
      q2Q10 = q1Q10 + 1024;
      rd1Q20 = smulbb(q1Q10, lambdaQ10);
      rd2Q20 = smulbb(q2Q10, lambdaQ10);
    } else if (q1Q0 === 0) {
      q1Q10 = offsetQ10;
      q2Q10 = q1Q10 + 1024 - QUANT_LEVEL_ADJUST_Q10;
      rd1Q20 = smulbb(q1Q10, lambdaQ10);
      rd2Q20 = smulbb(q2Q10, lambdaQ10);
    } else if (q1Q0 === -1) {
      q2Q10 = offsetQ10;
      q1Q10 = q2Q10 - (1024 - QUANT_LEVEL_ADJUST_Q10);
      rd1Q20 = smulbb(-q1Q10, lambdaQ10);
      rd2Q20 = smulbb(q2Q10, lambdaQ10);
    } else {
      // Q1_Q0 < -1
      q1Q10 = (q1Q0 << 10) + QUANT_LEVEL_ADJUST_Q10;
      q1Q10 = q1Q10 + offsetQ10;
      q2Q10 = q1Q10 + 1024;
      rd1Q20 = smulbb(-q1Q10, lambdaQ10);
      rd2Q20 = smulbb(-q2Q10, lambdaQ10);
    }
    let rr = (rQ10 - q1Q10) | 0;
    rd1Q20 = smlabb(rd1Q20, rr, rr);
    rr = (rQ10 - q2Q10) | 0;
    rd2Q20 = smlabb(rd2Q20, rr, rr);
    if (rd2Q20 < rd1Q20) q1Q10 = q2Q10;
    pulses[po + i] = rshiftRound(q1Q10, 10);
    // Excitation
    let excQ14 = q1Q10 << 4;
    if (NSQ.rand_seed < 0) excQ14 = -excQ14;
    // Add predictions
    const LPCexcQ14 = (excQ14 + (LTPpredQ13 << 1)) | 0;
    const xqQ14 = (LPCexcQ14 + (LPCpredQ10 << 4)) | 0;
    // Scale XQ back to normal level before saving
    xq[xqo + i] = sat16(rshiftRound(smulww(xqQ14, gainQ10), 8));
    // Update states
    psLPC++;
    sLPC[psLPC] = xqQ14;
    NSQ.sDiff_shp_Q14 = (xqQ14 - (xSc[i] << 4)) | 0;
    const sLFARshpQ14 = (NSQ.sDiff_shp_Q14 - (nARQ12 << 2)) | 0;
    NSQ.sLF_AR_shp_Q14 = sLFARshpQ14;
    shpBuf[NSQ.sLTP_shp_buf_idx] = (sLFARshpQ14 - (nLFQ12 << 2)) | 0;
    sLTPQ15[NSQ.sLTP_buf_idx] = LPCexcQ14 << 1;
    NSQ.sLTP_shp_buf_idx++;
    NSQ.sLTP_buf_idx++;
    // Make dither dependent on quantized signal
    NSQ.rand_seed = (NSQ.rand_seed + pulses[po + i]) | 0;
  }
  // Update LPC synth buffer
  sLPC.copyWithin(0, length, length + NSQ_LPC_BUF_LENGTH);
}

/**
 * silk_nsq_scale_states
 * @param {any} psEncC @param {NsqState} NSQ
 * @param {Int16Array} x16 @param {number} xo
 * @param {number} subfr @param {NsqParams} p @param {number} signalType
 */
function nsqScaleStates(psEncC, NSQ, x16, xo, subfr, p, signalType) {
  const lag = p.pitchL[subfr];
  let invGainQ31 = inverse32VarQ(Math.max(p.Gains_Q16[subfr], 1), 47);
  // Scale input
  const invGainQ26 = rshiftRound(invGainQ31, 5);
  for (let i = 0; i < psEncC.subfr_length; i++) xScQ10[i] = smulww(x16[xo + i], invGainQ26);
  // After rewhitening the LTP state is un-scaled, so scale with inv_gain_Q16
  if (NSQ.rewhite_flag) {
    if (subfr === 0) {
      // Do LTP downscaling
      invGainQ31 = smulwb(invGainQ31, p.LTP_scale_Q14) << 2;
    }
    for (let i = NSQ.sLTP_buf_idx - lag - (LTP_ORDER >> 1); i < NSQ.sLTP_buf_idx; i++) {
      sLTPQ15[i] = smulwb(invGainQ31, sLTP[i]);
    }
  }
  // Adjust for changing gain
  if (p.Gains_Q16[subfr] !== NSQ.prev_gain_Q16) {
    const gainAdjQ16 = div32VarQ(NSQ.prev_gain_Q16, p.Gains_Q16[subfr], 16);
    // Scale long-term shaping state
    for (let i = NSQ.sLTP_shp_buf_idx - psEncC.ltp_mem_length; i < NSQ.sLTP_shp_buf_idx; i++) {
      NSQ.sLTP_shp_Q14[i] = smulww(gainAdjQ16, NSQ.sLTP_shp_Q14[i]);
    }
    // Scale long-term prediction state
    if (signalType === TYPE_VOICED && NSQ.rewhite_flag === 0) {
      for (let i = NSQ.sLTP_buf_idx - lag - (LTP_ORDER >> 1); i < NSQ.sLTP_buf_idx; i++) {
        sLTPQ15[i] = smulww(gainAdjQ16, sLTPQ15[i]);
      }
    }
    NSQ.sLF_AR_shp_Q14 = smulww(gainAdjQ16, NSQ.sLF_AR_shp_Q14);
    NSQ.sDiff_shp_Q14 = smulww(gainAdjQ16, NSQ.sDiff_shp_Q14);
    // Scale short-term prediction and shaping states
    for (let i = 0; i < NSQ_LPC_BUF_LENGTH; i++) NSQ.sLPC_Q14[i] = smulww(gainAdjQ16, NSQ.sLPC_Q14[i]);
    for (let i = 0; i < MAX_SHAPE_LPC_ORDER; i++) NSQ.sAR2_Q14[i] = smulww(gainAdjQ16, NSQ.sAR2_Q14[i]);
    // Save inverse gain
    NSQ.prev_gain_Q16 = p.Gains_Q16[subfr];
  }
}

// NSQ_del_dec_struct, as one Int32Array per state (the C code copies the
// tail of the struct from a given int32 offset on).
const DD_SLPC = 0; // [MAX_SUB_FRAME_LENGTH + NSQ_LPC_BUF_LENGTH]
const DD_RAND = DD_SLPC + MAX_SUB_FRAME_LENGTH + NSQ_LPC_BUF_LENGTH; // [DECISION_DELAY]
const DD_Q = DD_RAND + DECISION_DELAY;
const DD_XQ = DD_Q + DECISION_DELAY;
const DD_PRED = DD_XQ + DECISION_DELAY;
const DD_SHAPE = DD_PRED + DECISION_DELAY;
const DD_SAR2 = DD_SHAPE + DECISION_DELAY; // [MAX_SHAPE_LPC_ORDER]
const DD_LF_AR = DD_SAR2 + MAX_SHAPE_LPC_ORDER;
const DD_DIFF = DD_LF_AR + 1;
const DD_SEED = DD_DIFF + 1;
const DD_SEED_INIT = DD_SEED + 1;
const DD_RD = DD_SEED_INIT + 1;
const DD_SIZE = DD_RD + 1;

// NSQ_sample_struct
const SS_Q = 0;
const SS_RD = 1;
const SS_XQ = 2;
const SS_LF_AR = 3;
const SS_DIFF = 4;
const SS_SHP = 5;
const SS_EXC = 6;
const SS_SIZE = 7;

const delDec = Array.from({ length: MAX_DEL_DEC_STATES }, () => new Int32Array(DD_SIZE));
const sampleState = new Int32Array(MAX_DEL_DEC_STATES * 2 * SS_SIZE);
const delayedGainQ10 = new Int32Array(DECISION_DELAY);
const smplBufIdx = { v: 0 };

/**
 * silk_NSQ_del_dec
 * @param {any} psEncC @param {NsqState} NSQ @param {any} psIndices
 * @param {Int16Array} x16 @param {Int8Array} pulses @param {NsqParams} p
 */
export function nsqDelDec(psEncC, NSQ, psIndices, x16, pulses, p) {
  const nStates = psEncC.nStatesDelayedDecision;
  const ltpMem = psEncC.ltp_mem_length;
  const subfrLen = psEncC.subfr_length;
  // Set unvoiced lag to the previous one, overwrite later for voiced
  let lag = NSQ.lagPrev;
  // Initialize delayed decision states
  for (let k = 0; k < nStates; k++) {
    const dd = delDec[k];
    dd.fill(0);
    dd[DD_SEED] = (k + psIndices.Seed) & 3;
    dd[DD_SEED_INIT] = dd[DD_SEED];
    dd[DD_RD] = 0;
    dd[DD_LF_AR] = NSQ.sLF_AR_shp_Q14;
    dd[DD_DIFF] = NSQ.sDiff_shp_Q14;
    dd[DD_SHAPE] = NSQ.sLTP_shp_Q14[ltpMem - 1];
    dd.set(NSQ.sLPC_Q14.subarray(0, NSQ_LPC_BUF_LENGTH), DD_SLPC);
    dd.set(NSQ.sAR2_Q14, DD_SAR2);
  }
  const offsetQ10 = QUANTIZATION_OFFSETS_Q10[(psIndices.signalType >> 1) * 2 + psIndices.quantOffsetType];
  smplBufIdx.v = 0; // index of oldest samples
  let decisionDelay = Math.min(DECISION_DELAY, subfrLen);
  // For voiced frames limit the decision delay to lower than the pitch lag
  if (psIndices.signalType === TYPE_VOICED) {
    for (let k = 0; k < psEncC.nb_subfr; k++) decisionDelay = Math.min(decisionDelay, p.pitchL[k] - (LTP_ORDER >> 1) - 1);
  } else if (lag > 0) {
    decisionDelay = Math.min(decisionDelay, lag - (LTP_ORDER >> 1) - 1);
  }
  const lsfInterpolationFlag = psIndices.NLSFInterpCoef_Q2 === 4 ? 0 : 1;
  // Set up pointers to start of sub frame
  let pxq = ltpMem;
  NSQ.sLTP_shp_buf_idx = ltpMem;
  NSQ.sLTP_buf_idx = ltpMem;
  let subfr = 0;
  let xo = 0;
  let po = 0;
  for (let k = 0; k < psEncC.nb_subfr; k++) {
    const aOff = ((k >> 1) | (1 - lsfInterpolationFlag)) * MAX_LPC_ORDER;
    const bOff = k * LTP_ORDER;
    const arOff = k * MAX_SHAPE_LPC_ORDER;
    // Noise shape parameters
    let harm = p.HarmShapeGain_Q14[k] >> 2;
    harm |= (p.HarmShapeGain_Q14[k] >> 1) << 16;
    NSQ.rewhite_flag = 0;
    if (psIndices.signalType === TYPE_VOICED) {
      // Voiced
      lag = p.pitchL[k];
      // Re-whitening
      if ((k & (3 - (lsfInterpolationFlag << 1))) === 0) {
        if (k === 2) {
          // RESET DELAYED DECISIONS
          // Find winner
          let RDmin = delDec[0][DD_RD];
          let winner = 0;
          for (let i = 1; i < nStates; i++) {
            if (delDec[i][DD_RD] < RDmin) {
              RDmin = delDec[i][DD_RD];
              winner = i;
            }
          }
          for (let i = 0; i < nStates; i++) {
            if (i !== winner) delDec[i][DD_RD] = (delDec[i][DD_RD] + (INT32_MAX >> 4)) | 0;
          }
          // Copy final part of signals from winner state to output and long-term filter states
          const dd = delDec[winner];
          let last = smplBufIdx.v + decisionDelay;
          for (let i = 0; i < decisionDelay; i++) {
            last = (last - 1) % DECISION_DELAY;
            if (last < 0) last += DECISION_DELAY;
            pulses[po + i - decisionDelay] = rshiftRound(dd[DD_Q + last], 10);
            NSQ.xq[pxq + i - decisionDelay] = sat16(rshiftRound(smulww(dd[DD_XQ + last], p.Gains_Q16[1]), 14));
            NSQ.sLTP_shp_Q14[NSQ.sLTP_shp_buf_idx - decisionDelay + i] = dd[DD_SHAPE + last];
          }
          subfr = 0;
        }
        // Rewhiten with new A coefs
        const startIdx = ltpMem - lag - psEncC.predictLPCOrder - (LTP_ORDER >> 1);
        lpcAnalysisFilter(sLTP, startIdx, NSQ.xq, startIdx + k * subfrLen, p.PredCoef_Q12, aOff, ltpMem - startIdx,
          psEncC.predictLPCOrder);
        NSQ.sLTP_buf_idx = ltpMem;
        NSQ.rewhite_flag = 1;
      }
    }
    nsqDelDecScaleStates(psEncC, NSQ, nStates, x16, xo, k, p, psIndices.signalType, decisionDelay);
    noiseShapeQuantizerDelDec(NSQ, nStates, psIndices.signalType, pulses, po, NSQ.xq, pxq, p.PredCoef_Q12, aOff,
      p.LTPCoef_Q14, bOff, p.AR_Q13, arOff, lag, harm, p.Tilt_Q14[k], p.LF_shp_Q14[k], p.Gains_Q16[k], p.Lambda_Q10,
      offsetQ10, subfrLen, subfr++, psEncC.shapingLPCOrder, psEncC.predictLPCOrder, psEncC.warping_Q16, decisionDelay);
    xo += subfrLen;
    po += subfrLen;
    pxq += subfrLen;
  }
  // Find winner
  let RDmin = delDec[0][DD_RD];
  let winner = 0;
  for (let k = 1; k < nStates; k++) {
    if (delDec[k][DD_RD] < RDmin) {
      RDmin = delDec[k][DD_RD];
      winner = k;
    }
  }
  // Copy final part of signals from winner state to output and long-term filter states
  const dd = delDec[winner];
  psIndices.Seed = dd[DD_SEED_INIT];
  let last = smplBufIdx.v + decisionDelay;
  const gainQ10 = p.Gains_Q16[psEncC.nb_subfr - 1] >> 6;
  for (let i = 0; i < decisionDelay; i++) {
    last = (last - 1) % DECISION_DELAY;
    if (last < 0) last += DECISION_DELAY;
    pulses[po + i - decisionDelay] = rshiftRound(dd[DD_Q + last], 10);
    NSQ.xq[pxq + i - decisionDelay] = sat16(rshiftRound(smulww(dd[DD_XQ + last], gainQ10), 8));
    NSQ.sLTP_shp_Q14[NSQ.sLTP_shp_buf_idx - decisionDelay + i] = dd[DD_SHAPE + last];
  }
  NSQ.sLPC_Q14.set(dd.subarray(DD_SLPC + subfrLen, DD_SLPC + subfrLen + NSQ_LPC_BUF_LENGTH));
  NSQ.sAR2_Q14.set(dd.subarray(DD_SAR2, DD_SAR2 + MAX_SHAPE_LPC_ORDER));
  // Update states
  NSQ.sLF_AR_shp_Q14 = dd[DD_LF_AR];
  NSQ.sDiff_shp_Q14 = dd[DD_DIFF];
  NSQ.lagPrev = p.pitchL[psEncC.nb_subfr - 1];
  // Save quantized speech signal
  NSQ.xq.copyWithin(0, psEncC.frame_length, psEncC.frame_length + ltpMem);
  NSQ.sLTP_shp_Q14.copyWithin(0, psEncC.frame_length, psEncC.frame_length + ltpMem);
}

/**
 * silk_noise_shape_quantizer_del_dec
 * @param {NsqState} NSQ @param {number} nStates @param {number} signalType
 * @param {Int8Array} pulses @param {number} po
 * @param {Int16Array} xq @param {number} xqo
 * @param {Int16Array} aQ12 @param {number} ao
 * @param {Int16Array} bQ14 @param {number} bo
 * @param {Int16Array} AR @param {number} aro
 * @param {number} lag @param {number} harm @param {number} tiltQ14 @param {number} LFshpQ14 @param {number} gainQ16
 * @param {number} lambdaQ10 @param {number} offsetQ10 @param {number} length @param {number} subfr
 * @param {number} shapingLPCOrder @param {number} predictLPCOrder @param {number} warpingQ16 @param {number} decisionDelay
 */
function noiseShapeQuantizerDelDec(NSQ, nStates, signalType, pulses, po, xq, xqo, aQ12, ao, bQ14, bo, AR, aro, lag,
  harm, tiltQ14, LFshpQ14, gainQ16, lambdaQ10, offsetQ10, length, subfr, shapingLPCOrder, predictLPCOrder,
  warpingQ16, decisionDelay) {
  const xQ10 = xScQ10;
  const SS = sampleState;
  const shpBuf = NSQ.sLTP_shp_Q14;
  let shp = NSQ.sLTP_shp_buf_idx - lag + (HARM_SHAPE_FIR_TAPS >> 1);
  let pred = NSQ.sLTP_buf_idx - lag + (LTP_ORDER >> 1);
  const gainQ10 = gainQ16 >> 6;
  for (let i = 0; i < length; i++) {
    // Perform common calculations used in all states
    // Long-term prediction
    let LTPpredQ14;
    if (signalType === TYPE_VOICED) {
      // Unrolled loop
      LTPpredQ14 = 2;
      LTPpredQ14 = smlawb(LTPpredQ14, sLTPQ15[pred], bQ14[bo]);
      LTPpredQ14 = smlawb(LTPpredQ14, sLTPQ15[pred - 1], bQ14[bo + 1]);
      LTPpredQ14 = smlawb(LTPpredQ14, sLTPQ15[pred - 2], bQ14[bo + 2]);
      LTPpredQ14 = smlawb(LTPpredQ14, sLTPQ15[pred - 3], bQ14[bo + 3]);
      LTPpredQ14 = smlawb(LTPpredQ14, sLTPQ15[pred - 4], bQ14[bo + 4]);
      LTPpredQ14 <<= 1; // Q13 -> Q14
      pred++;
    } else {
      LTPpredQ14 = 0;
    }
    // Long-term shaping
    let nLTPQ14;
    if (lag > 0) {
      // Symmetric, packed FIR coefficients
      nLTPQ14 = smulwb(addSat32(shpBuf[shp], shpBuf[shp - 2]), harm);
      nLTPQ14 = smlawb(nLTPQ14, shpBuf[shp - 1], harm >> 16);
      nLTPQ14 = (LTPpredQ14 - (nLTPQ14 << 2)) | 0; // Q12 -> Q14
      shp++;
    } else {
      nLTPQ14 = 0;
    }
    for (let k = 0; k < nStates; k++) {
      // Delayed decision state
      const dd = delDec[k];
      // Sample state
      const ss = k * 2 * SS_SIZE;
      // Generate dither
      dd[DD_SEED] = silkRand(dd[DD_SEED]);
      // Pointer used in short term prediction and shaping
      const psLPC = DD_SLPC + NSQ_LPC_BUF_LENGTH - 1 + i;
      // Short-term prediction
      let LPCpredQ14 = shortPrediction(dd, psLPC, aQ12, ao, predictLPCOrder);
      LPCpredQ14 <<= 4; // Q10 -> Q14
      // Noise shape feedback
      // Output of lowpass section
      let tmp2 = smlawb(dd[DD_DIFF], dd[DD_SAR2], warpingQ16);
      // Output of allpass section
      let tmp1 = smlawb(dd[DD_SAR2], (dd[DD_SAR2 + 1] - tmp2) | 0, warpingQ16);
      dd[DD_SAR2] = tmp2;
      let nARQ14 = shapingLPCOrder >> 1;
      nARQ14 = smlawb(nARQ14, tmp2, AR[aro]);
      // Loop over allpass sections
      for (let j = 2; j < shapingLPCOrder; j += 2) {
        // Output of allpass section
        tmp2 = smlawb(dd[DD_SAR2 + j - 1], (dd[DD_SAR2 + j] - tmp1) | 0, warpingQ16);
        dd[DD_SAR2 + j - 1] = tmp1;
        nARQ14 = smlawb(nARQ14, tmp1, AR[aro + j - 1]);
        // Output of allpass section
        tmp1 = smlawb(dd[DD_SAR2 + j], (dd[DD_SAR2 + j + 1] - tmp2) | 0, warpingQ16);
        dd[DD_SAR2 + j] = tmp2;
        nARQ14 = smlawb(nARQ14, tmp2, AR[aro + j]);
      }
      dd[DD_SAR2 + shapingLPCOrder - 1] = tmp1;
      nARQ14 = smlawb(nARQ14, tmp1, AR[aro + shapingLPCOrder - 1]);
      nARQ14 <<= 1; // Q11 -> Q12
      nARQ14 = smlawb(nARQ14, dd[DD_LF_AR], tiltQ14); // Q12
      nARQ14 <<= 2; // Q12 -> Q14
      let nLFQ14 = smulwb(dd[DD_SHAPE + smplBufIdx.v], LFshpQ14); // Q12
      nLFQ14 = smlawb(nLFQ14, dd[DD_LF_AR], LFshpQ14 >> 16); // Q12
      nLFQ14 <<= 2; // Q12 -> Q14
      // Input minus prediction plus noise feedback
      // r = x[ i ] - LTP_pred - LPC_pred + n_AR + n_Tilt + n_LF + n_LTP
      tmp1 = addSat32(nARQ14, nLFQ14); // Q14
      tmp2 = (nLTPQ14 + LPCpredQ14) | 0; // Q13
      tmp1 = subSat32(tmp2, tmp1); // Q13
      tmp1 = rshiftRound(tmp1, 4); // Q10
      let rQ10 = (xQ10[i] - tmp1) | 0; // residual error Q10
      // Flip sign depending on dither
      if (dd[DD_SEED] < 0) rQ10 = -rQ10;
      rQ10 = limit(rQ10, -(31 << 10), 30 << 10);
      // Find two quantization level candidates and measure their rate-distortion
      let q1Q10 = (rQ10 - offsetQ10) | 0;
      let q1Q0 = q1Q10 >> 10;
      if (lambdaQ10 > 2048) {
        // For aggressive RDO, the bias becomes more than one pulse.
        const rdoOffset = ((lambdaQ10 / 2) | 0) - 512;
        if (q1Q10 > rdoOffset) q1Q0 = (q1Q10 - rdoOffset) >> 10;
        else if (q1Q10 < -rdoOffset) q1Q0 = (q1Q10 + rdoOffset) >> 10;
        else if (q1Q10 < 0) q1Q0 = -1;
        else q1Q0 = 0;
      }
      let q2Q10;
      let rd1Q10;
      let rd2Q10;
      if (q1Q0 > 0) {
        q1Q10 = (q1Q0 << 10) - QUANT_LEVEL_ADJUST_Q10;
        q1Q10 = q1Q10 + offsetQ10;
        q2Q10 = q1Q10 + 1024;
        rd1Q10 = smulbb(q1Q10, lambdaQ10);
        rd2Q10 = smulbb(q2Q10, lambdaQ10);
      } else if (q1Q0 === 0) {
        q1Q10 = offsetQ10;
        q2Q10 = q1Q10 + 1024 - QUANT_LEVEL_ADJUST_Q10;
        rd1Q10 = smulbb(q1Q10, lambdaQ10);
        rd2Q10 = smulbb(q2Q10, lambdaQ10);
      } else if (q1Q0 === -1) {
        q2Q10 = offsetQ10;
        q1Q10 = q2Q10 - (1024 - QUANT_LEVEL_ADJUST_Q10);
        rd1Q10 = smulbb(-q1Q10, lambdaQ10);
        rd2Q10 = smulbb(q2Q10, lambdaQ10);
      } else {
        // q1_Q0 < -1
        q1Q10 = (q1Q0 << 10) + QUANT_LEVEL_ADJUST_Q10;
        q1Q10 = q1Q10 + offsetQ10;
        q2Q10 = q1Q10 + 1024;
        rd1Q10 = smulbb(-q1Q10, lambdaQ10);
        rd2Q10 = smulbb(-q2Q10, lambdaQ10);
      }
      let rr = (rQ10 - q1Q10) | 0;
      rd1Q10 = smlabb(rd1Q10, rr, rr) >> 10;
      rr = (rQ10 - q2Q10) | 0;
      rd2Q10 = smlabb(rd2Q10, rr, rr) >> 10;
      const s0 = ss;
      const s1 = ss + SS_SIZE;
      if (rd1Q10 < rd2Q10) {
        SS[s0 + SS_RD] = (dd[DD_RD] + rd1Q10) | 0;
        SS[s1 + SS_RD] = (dd[DD_RD] + rd2Q10) | 0;
        SS[s0 + SS_Q] = q1Q10;
        SS[s1 + SS_Q] = q2Q10;
      } else {
        SS[s0 + SS_RD] = (dd[DD_RD] + rd2Q10) | 0;
        SS[s1 + SS_RD] = (dd[DD_RD] + rd1Q10) | 0;
        SS[s0 + SS_Q] = q2Q10;
        SS[s1 + SS_Q] = q1Q10;
      }
      // Update states for best quantization
      for (let c = 0; c < 2; c++) {
        const s = c === 0 ? s0 : s1;
        // Quantized excitation
        let excQ14 = SS[s + SS_Q] << 4;
        if (dd[DD_SEED] < 0) excQ14 = -excQ14;
        // Add predictions
        const LPCexcQ14 = (excQ14 + LTPpredQ14) | 0;
        const xqQ14 = (LPCexcQ14 + LPCpredQ14) | 0;
        // Update states
        SS[s + SS_DIFF] = (xqQ14 - (xQ10[i] << 4)) | 0;
        const sLFARshpQ14 = (SS[s + SS_DIFF] - nARQ14) | 0;
        SS[s + SS_SHP] = subSat32(sLFARshpQ14, nLFQ14);
        SS[s + SS_LF_AR] = sLFARshpQ14;
        SS[s + SS_EXC] = LPCexcQ14;
        SS[s + SS_XQ] = xqQ14;
      }
    }
    smplBufIdx.v = (smplBufIdx.v - 1) % DECISION_DELAY;
    if (smplBufIdx.v < 0) smplBufIdx.v += DECISION_DELAY;
    const last = (smplBufIdx.v + decisionDelay) % DECISION_DELAY;
    // Find winner
    let RDmin = SS[SS_RD];
    let winner = 0;
    for (let k = 1; k < nStates; k++) {
      if (SS[k * 2 * SS_SIZE + SS_RD] < RDmin) {
        RDmin = SS[k * 2 * SS_SIZE + SS_RD];
        winner = k;
      }
    }
    // Increase RD values of expired states
    const winnerRand = delDec[winner][DD_RAND + last];
    for (let k = 0; k < nStates; k++) {
      if (delDec[k][DD_RAND + last] !== winnerRand) {
        const s = k * 2 * SS_SIZE;
        SS[s + SS_RD] = (SS[s + SS_RD] + (INT32_MAX >> 4)) | 0;
        SS[s + SS_SIZE + SS_RD] = (SS[s + SS_SIZE + SS_RD] + (INT32_MAX >> 4)) | 0;
      }
    }
    // Find worst in first set and best in second set
    let RDmax = SS[SS_RD];
    RDmin = SS[SS_SIZE + SS_RD];
    let RDmaxInd = 0;
    let RDminInd = 0;
    for (let k = 1; k < nStates; k++) {
      const s = k * 2 * SS_SIZE;
      // find worst in first set
      if (SS[s + SS_RD] > RDmax) {
        RDmax = SS[s + SS_RD];
        RDmaxInd = k;
      }
      // find best in second set
      if (SS[s + SS_SIZE + SS_RD] < RDmin) {
        RDmin = SS[s + SS_SIZE + SS_RD];
        RDminInd = k;
      }
    }
    // Replace a state if best from second set outperforms worst in first set
    if (RDmin < RDmax) {
      delDec[RDmaxInd].set(delDec[RDminInd].subarray(i), i);
      SS.copyWithin(RDmaxInd * 2 * SS_SIZE, RDminInd * 2 * SS_SIZE + SS_SIZE, RDminInd * 2 * SS_SIZE + 2 * SS_SIZE);
    }
    // Write samples from winner to output and long-term filter states
    const dd = delDec[winner];
    if (subfr > 0 || i >= decisionDelay) {
      pulses[po + i - decisionDelay] = rshiftRound(dd[DD_Q + last], 10);
      xq[xqo + i - decisionDelay] = sat16(rshiftRound(smulww(dd[DD_XQ + last], delayedGainQ10[last]), 8));
      NSQ.sLTP_shp_Q14[NSQ.sLTP_shp_buf_idx - decisionDelay] = dd[DD_SHAPE + last];
      sLTPQ15[NSQ.sLTP_buf_idx - decisionDelay] = dd[DD_PRED + last];
    }
    NSQ.sLTP_shp_buf_idx++;
    NSQ.sLTP_buf_idx++;
    // Update states
    const b = smplBufIdx.v;
    for (let k = 0; k < nStates; k++) {
      const d = delDec[k];
      const s = k * 2 * SS_SIZE;
      d[DD_LF_AR] = SS[s + SS_LF_AR];
      d[DD_DIFF] = SS[s + SS_DIFF];
      d[DD_SLPC + NSQ_LPC_BUF_LENGTH + i] = SS[s + SS_XQ];
      d[DD_XQ + b] = SS[s + SS_XQ];
      d[DD_Q + b] = SS[s + SS_Q];
      d[DD_PRED + b] = SS[s + SS_EXC] << 1;
      d[DD_SHAPE + b] = SS[s + SS_SHP];
      d[DD_SEED] = (d[DD_SEED] + rshiftRound(SS[s + SS_Q], 10)) | 0;
      d[DD_RAND + b] = d[DD_SEED];
      d[DD_RD] = SS[s + SS_RD];
    }
    delayedGainQ10[b] = gainQ10;
  }
  // Update LPC states
  for (let k = 0; k < nStates; k++) {
    const d = delDec[k];
    d.copyWithin(DD_SLPC, DD_SLPC + length, DD_SLPC + length + NSQ_LPC_BUF_LENGTH);
  }
}

/**
 * silk_nsq_del_dec_scale_states
 * @param {any} psEncC @param {NsqState} NSQ @param {number} nStates
 * @param {Int16Array} x16 @param {number} xo
 * @param {number} subfr @param {NsqParams} p @param {number} signalType @param {number} decisionDelay
 */
function nsqDelDecScaleStates(psEncC, NSQ, nStates, x16, xo, subfr, p, signalType, decisionDelay) {
  const lag = p.pitchL[subfr];
  let invGainQ31 = inverse32VarQ(Math.max(p.Gains_Q16[subfr], 1), 47);
  // Scale input
  const invGainQ26 = rshiftRound(invGainQ31, 5);
  for (let i = 0; i < psEncC.subfr_length; i++) xScQ10[i] = smulww(x16[xo + i], invGainQ26);
  // After rewhitening the LTP state is un-scaled, so scale with inv_gain_Q16
  if (NSQ.rewhite_flag) {
    if (subfr === 0) {
      // Do LTP downscaling
      invGainQ31 = smulwb(invGainQ31, p.LTP_scale_Q14) << 2;
    }
    for (let i = NSQ.sLTP_buf_idx - lag - (LTP_ORDER >> 1); i < NSQ.sLTP_buf_idx; i++) {
      sLTPQ15[i] = smulwb(invGainQ31, sLTP[i]);
    }
  }
  // Adjust for changing gain
  if (p.Gains_Q16[subfr] !== NSQ.prev_gain_Q16) {
    const gainAdjQ16 = div32VarQ(NSQ.prev_gain_Q16, p.Gains_Q16[subfr], 16);
    // Scale long-term shaping state
    for (let i = NSQ.sLTP_shp_buf_idx - psEncC.ltp_mem_length; i < NSQ.sLTP_shp_buf_idx; i++) {
      NSQ.sLTP_shp_Q14[i] = smulww(gainAdjQ16, NSQ.sLTP_shp_Q14[i]);
    }
    // Scale long-term prediction state
    if (signalType === TYPE_VOICED && NSQ.rewhite_flag === 0) {
      for (let i = NSQ.sLTP_buf_idx - lag - (LTP_ORDER >> 1); i < NSQ.sLTP_buf_idx - decisionDelay; i++) {
        sLTPQ15[i] = smulww(gainAdjQ16, sLTPQ15[i]);
      }
    }
    for (let k = 0; k < nStates; k++) {
      const dd = delDec[k];
      // Scale scalar states
      dd[DD_LF_AR] = smulww(gainAdjQ16, dd[DD_LF_AR]);
      dd[DD_DIFF] = smulww(gainAdjQ16, dd[DD_DIFF]);
      // Scale short-term prediction and shaping states
      for (let i = 0; i < NSQ_LPC_BUF_LENGTH; i++) dd[DD_SLPC + i] = smulww(gainAdjQ16, dd[DD_SLPC + i]);
      for (let i = 0; i < MAX_SHAPE_LPC_ORDER; i++) dd[DD_SAR2 + i] = smulww(gainAdjQ16, dd[DD_SAR2 + i]);
      for (let i = 0; i < DECISION_DELAY; i++) {
        dd[DD_PRED + i] = smulww(gainAdjQ16, dd[DD_PRED + i]);
        dd[DD_SHAPE + i] = smulww(gainAdjQ16, dd[DD_SHAPE + i]);
      }
    }
    // Save inverse gain
    NSQ.prev_gain_Q16 = p.Gains_Q16[subfr];
  }
}
