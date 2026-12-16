// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// SILK encoder, the fixed-point parts: voice activity detection (VAD.c,
// ana_filt_bank_1.c, sigm_Q15.c), the variable high-pass and low-pass
// cutoffs (HP_variable_cutoff.c, LP_variable_cutoff.c, biquad_alt.c), gain
// quantisation (gain_quant.c), side information, pulse and sign coding
// (encode_indices.c, encode_pulses.c, shell_coder.c, code_signs.c), NLSF
// quantisation (process_NLSFs.c, NLSF_encode.c, NLSF_VQ.c,
// NLSF_del_dec_quant.c, NLSF_VQ_weights_laroia.c, interpolate.c, A2NLSF.c,
// sort.c) and the resamplers of the pitch analysis (resampler_down2.c,
// resampler_down2_3.c, resampler_private_AR2.c).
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

import {
  INT32_MAX, sat16, smulbb, smlabb, smulwb, smlawb, smulww, smlaww, rshiftRound, lin2log, log2lin, sqrtApprox,
  div32VarQ, limit, Energy, sumSqrShift,
} from './macros.js';
import {
  DELTA_GAIN_ICDF, GAIN_ICDF, LSB_ICDF, LSF_COS_TAB_FIX_Q12, LTP_GAIN_ICDF_PTRS, LTP_PER_INDEX_ICDF,
  LTPSCALE_ICDF, NLSF_EXT_ICDF, NLSF_INTERPOLATION_FACTOR_ICDF, PITCH_DELTA_ICDF, PITCH_LAG_ICDF,
  PULSES_PER_BLOCK_ICDF, RATE_LEVELS_ICDF, SHELL_CODE_TABLE0, SHELL_CODE_TABLE1, SHELL_CODE_TABLE2,
  SHELL_CODE_TABLE3, SHELL_CODE_TABLE_OFFSETS, SIGN_ICDF, STEREO_ONLY_CODE_MID_ICDF, STEREO_PRED_JOINT_ICDF,
  STEREO_PRED_QUANT_Q13, TYPE_OFFSET_NO_VAD_ICDF, TYPE_OFFSET_VAD_ICDF, UNIFORM3_ICDF, UNIFORM4_ICDF, UNIFORM5_ICDF,
  UNIFORM8_ICDF,
} from './tables.js';
import {
  MAX_PULSES_TABLE, PULSES_PER_BLOCK_BITS_Q5, RATE_LEVELS_BITS_Q5, RESAMPLER_2_3_COEFS_LQ, TRANSITION_LP_A_Q28,
  TRANSITION_LP_B_Q28,
} from './enc_tables.js';
import { MAX_LPC_ORDER, bwexpander32, nlsfDecode, nlsfStabilize, nlsfUnpack } from './lpc.js';

const f = Math.fround;

export const MAX_NB_SUBFR = 4;
export const TYPE_NO_VOICE_ACTIVITY = 0;
export const TYPE_UNVOICED = 1;
export const TYPE_VOICED = 2;
export const CODE_INDEPENDENTLY = 0;
export const CODE_INDEPENDENTLY_NO_LTP_SCALING = 1;
export const CODE_CONDITIONALLY = 2;
const VAD_N_BANDS = 4;
const VAD_INTERNAL_SUBFRAMES_LOG2 = 2;
const VAD_INTERNAL_SUBFRAMES = 4;
const VAD_NOISE_LEVEL_SMOOTH_COEF_Q16 = 1024;
const VAD_NOISE_LEVELS_BIAS = 50;
const VAD_NEGATIVE_OFFSET_Q5 = 128;
const VAD_SNR_FACTOR_Q16 = 45000;
const VAD_SNR_SMOOTH_COEF_Q18 = 4096;
const N_LEVELS_QGAIN = 64;
const MIN_DELTA_GAIN_QUANT = -4;
const MAX_DELTA_GAIN_QUANT = 36;
const GAIN_OFFSET = 2090; // ( MIN_QGAIN_DB * 128 ) / 6 + 16 * 128
const SCALE_Q16 = 2251; // ( 65536 * ( N_LEVELS_QGAIN - 1 ) ) / ( ( ( MAX_QGAIN_DB - MIN_QGAIN_DB ) * 128 ) / 6 )
const INV_SCALE_Q16 = 1907825; // ( 65536 * ( ( ( MAX_QGAIN_DB - MIN_QGAIN_DB ) * 128 ) / 6 ) ) / ( N_LEVELS_QGAIN - 1 )
const NLSF_QUANT_MAX_AMPLITUDE = 4;
const NLSF_QUANT_MAX_AMPLITUDE_EXT = 10;
const NLSF_QUANT_LEVEL_ADJ_Q10 = 102; // SILK_FIX_CONST( 0.1, 10 )
const NLSF_QUANT_DEL_DEC_STATES_LOG2 = 2;
const NLSF_QUANT_DEL_DEC_STATES = 4;
const NLSF_W_Q = 2;
const SHELL_CODEC_FRAME_LENGTH = 16;
const LOG2_SHELL_CODEC_FRAME_LENGTH = 4;
const N_RATE_LEVELS = 10;
const SILK_MAX_PULSES = 16;
const TRANSITION_FRAMES = 256;
const TRANSITION_INT_NUM = 5;
const TRANSITION_NB = 3;
const TRANSITION_NA = 2;
const LSF_COS_TAB_SZ_FIX = 128;
const VARIABLE_HP_MIN_CUTOFF_HZ = 60;
const VARIABLE_HP_MAX_CUTOFF_HZ = 100;

/**
 * SILK_FIX_CONST(C, Q) (C as given: a float constant must be passed as Math.fround(C))
 * @param {number} c @param {number} q
 */
export const fixConst = (c, q) => Math.trunc(c * 2 ** q + 0.5);

/**
 * silk_ADD_POS_SAT32
 * @param {number} a @param {number} b
 */
const addPosSat32 = (a, b) => {
  const s = (a + b) | 0;
  return s < 0 ? INT32_MAX : s;
};

/**
 * silk_sigm_Q15: approximate sigmoid
 * @param {number} inQ5
 */
const SIGM_SLOPE_Q10 = [237, 153, 73, 30, 12, 7];
const SIGM_POS_Q15 = [16384, 23955, 28861, 31213, 32178, 32548];
const SIGM_NEG_Q15 = [16384, 8812, 3906, 1554, 589, 219];
export function sigmQ15(inQ5) {
  if (inQ5 < 0) {
    inQ5 = -inQ5;
    if (inQ5 >= 6 * 32) return 0;
    const ind = inQ5 >> 5;
    return SIGM_NEG_Q15[ind] - smulbb(SIGM_SLOPE_Q10[ind], inQ5 & 0x1f);
  }
  if (inQ5 >= 6 * 32) return 32767;
  const ind = inQ5 >> 5;
  return SIGM_POS_Q15[ind] + smulbb(SIGM_SLOPE_Q10[ind], inQ5 & 0x1f);
}

// ---------------------------------------------------------------------------
// Voice activity detection

/** silk_VAD_state */
export class VadState {
  constructor() {
    this.AnaState = new Int32Array(2);
    this.AnaState1 = new Int32Array(2);
    this.AnaState2 = new Int32Array(2);
    this.XnrgSubfr = new Int32Array(VAD_N_BANDS);
    this.NrgRatioSmth_Q8 = new Int32Array(VAD_N_BANDS);
    this.HPstate = 0;
    this.NL = new Int32Array(VAD_N_BANDS);
    this.inv_NL = new Int32Array(VAD_N_BANDS);
    this.NoiseLevelBias = new Int32Array(VAD_N_BANDS);
    this.counter = 0;
  }

  /** silk_VAD_Init */
  init() {
    this.AnaState.fill(0);
    this.AnaState1.fill(0);
    this.AnaState2.fill(0);
    this.XnrgSubfr.fill(0);
    this.HPstate = 0;
    for (let b = 0; b < VAD_N_BANDS; b++) this.NoiseLevelBias[b] = Math.max((VAD_NOISE_LEVELS_BIAS / (b + 1)) | 0, 1);
    for (let b = 0; b < VAD_N_BANDS; b++) {
      this.NL[b] = 100 * this.NoiseLevelBias[b];
      this.inv_NL[b] = (INT32_MAX / this.NL[b]) | 0;
    }
    this.counter = 15;
    for (let b = 0; b < VAD_N_BANDS; b++) this.NrgRatioSmth_Q8[b] = 100 * 256;
  }
}

/**
 * silk_ana_filt_bank_1: split into two bands (in place allowed for outL).
 * @param {Int16Array} inp @param {number} io
 * @param {Int32Array} S state [2]
 * @param {Int16Array} outL @param {number} lo
 * @param {Int16Array} outH @param {number} ho
 * @param {number} N
 */
function anaFiltBank1(inp, io, S, outL, lo, outH, ho, N) {
  const N2 = N >> 1;
  for (let k = 0; k < N2; k++) {
    let in32 = inp[io + 2 * k] << 10;
    let Y = (in32 - S[0]) | 0;
    let X = smlawb(Y, Y, -24290);
    const out1 = (S[0] + X) | 0;
    S[0] = (in32 + X) | 0;
    in32 = inp[io + 2 * k + 1] << 10;
    Y = (in32 - S[1]) | 0;
    X = smulwb(Y, 10788);
    const out2 = (S[1] + X) | 0;
    S[1] = (in32 + X) | 0;
    outL[lo + k] = sat16(rshiftRound((out2 + out1) | 0, 11));
    outH[ho + k] = sat16(rshiftRound((out2 - out1) | 0, 11));
  }
}

const vadX = new Int16Array(320 + 160);
const vadXnrg = new Int32Array(VAD_N_BANDS);
const vadNrgToNoise = new Int32Array(VAD_N_BANDS);
const vadXoff = new Int32Array(VAD_N_BANDS);
const TILT_WEIGHTS = [30000, 6000, -12000, -12000];

/**
 * silk_VAD_GetSA_Q8: speech activity, input tilt and band qualities.
 * @param {{ sVAD: VadState, frame_length: number, fs_kHz: number, input_tilt_Q15: number,
 *   speech_activity_Q8: number, input_quality_bands_Q15: Int32Array }} psEncC
 * @param {Int16Array} pIn @param {number} po
 */
export function vadGetSAQ8(psEncC, pIn, po) {
  const vad = psEncC.sVAD;
  const fl = psEncC.frame_length;
  const decimated1 = fl >> 1;
  const decimated2 = fl >> 2;
  let decimated = fl >> 3;
  const Xo = vadXoff;
  Xo[0] = 0;
  Xo[1] = decimated + decimated2;
  Xo[2] = Xo[1] + decimated;
  Xo[3] = Xo[2] + decimated2;
  const X = vadX;
  anaFiltBank1(pIn, po, vad.AnaState, X, 0, X, Xo[3], fl);
  anaFiltBank1(X, 0, vad.AnaState1, X, 0, X, Xo[2], decimated1);
  anaFiltBank1(X, 0, vad.AnaState2, X, 0, X, Xo[1], decimated2);
  // HP filter on lowest band (differentiator)
  X[decimated - 1] = X[decimated - 1] >> 1;
  const HPstateTmp = X[decimated - 1];
  for (let i = decimated - 1; i > 0; i--) {
    X[i - 1] = X[i - 1] >> 1;
    X[i] -= X[i - 1];
  }
  X[0] -= vad.HPstate;
  vad.HPstate = HPstateTmp;
  const Xnrg = vadXnrg;
  for (let b = 0; b < VAD_N_BANDS; b++) {
    decimated = fl >> Math.min(VAD_N_BANDS - b, VAD_N_BANDS - 1);
    const decSubLen = decimated >> VAD_INTERNAL_SUBFRAMES_LOG2;
    let decSubOff = 0;
    Xnrg[b] = vad.XnrgSubfr[b];
    let sumSquared = 0;
    for (let s = 0; s < VAD_INTERNAL_SUBFRAMES; s++) {
      sumSquared = 0;
      for (let i = 0; i < decSubLen; i++) {
        const xt = X[Xo[b] + i + decSubOff] >> 3;
        sumSquared = smlabb(sumSquared, xt, xt);
      }
      if (s < VAD_INTERNAL_SUBFRAMES - 1) Xnrg[b] = addPosSat32(Xnrg[b], sumSquared);
      else Xnrg[b] = addPosSat32(Xnrg[b], sumSquared >> 1);
      decSubOff += decSubLen;
    }
    vad.XnrgSubfr[b] = sumSquared;
  }
  vadGetNoiseLevels(Xnrg, vad);
  let sumSquared = 0;
  let inputTilt = 0;
  for (let b = 0; b < VAD_N_BANDS; b++) {
    const speechNrg = Xnrg[b] - vad.NL[b];
    if (speechNrg > 0) {
      if ((Xnrg[b] & 0xff800000) === 0) vadNrgToNoise[b] = ((Xnrg[b] << 8) / (vad.NL[b] + 1)) | 0;
      else vadNrgToNoise[b] = (Xnrg[b] / ((vad.NL[b] >> 8) + 1)) | 0;
      let SNRQ7 = lin2log(vadNrgToNoise[b]) - 8 * 128;
      sumSquared = smlabb(sumSquared, SNRQ7, SNRQ7);
      if (speechNrg < 1 << 20) SNRQ7 = smulwb(sqrtApprox(speechNrg) << 6, SNRQ7);
      inputTilt = smlawb(inputTilt, TILT_WEIGHTS[b], SNRQ7);
    } else {
      vadNrgToNoise[b] = 256;
    }
  }
  sumSquared = (sumSquared / VAD_N_BANDS) | 0;
  const pSNRdBQ7 = (3 * sqrtApprox(sumSquared)) << 16 >> 16;
  let SAQ15 = sigmQ15(smulwb(VAD_SNR_FACTOR_Q16, pSNRdBQ7) - VAD_NEGATIVE_OFFSET_Q5);
  psEncC.input_tilt_Q15 = (sigmQ15(inputTilt) - 16384) << 1;
  let speechNrg = 0;
  for (let b = 0; b < VAD_N_BANDS; b++) speechNrg = (speechNrg + (b + 1) * ((Xnrg[b] - vad.NL[b]) >> 4)) | 0;
  if (fl === 20 * psEncC.fs_kHz) speechNrg >>= 1;
  if (speechNrg <= 0) {
    SAQ15 >>= 1;
  } else if (speechNrg < 16384) {
    speechNrg = sqrtApprox(speechNrg << 16);
    SAQ15 = smulwb(32768 + speechNrg, SAQ15);
  }
  psEncC.speech_activity_Q8 = Math.min(SAQ15 >> 7, 255);
  let smoothCoefQ16 = smulwb(VAD_SNR_SMOOTH_COEF_Q18, smulwb(SAQ15, SAQ15));
  if (fl === 10 * psEncC.fs_kHz) smoothCoefQ16 >>= 1;
  for (let b = 0; b < VAD_N_BANDS; b++) {
    vad.NrgRatioSmth_Q8[b] = smlawb(vad.NrgRatioSmth_Q8[b], vadNrgToNoise[b] - vad.NrgRatioSmth_Q8[b], smoothCoefQ16);
    const SNRQ7 = 3 * (lin2log(vad.NrgRatioSmth_Q8[b]) - 8 * 128);
    psEncC.input_quality_bands_Q15[b] = sigmQ15((SNRQ7 - 16 * 128) >> 4);
  }
}

/**
 * silk_VAD_GetNoiseLevels
 * @param {Int32Array} pX @param {VadState} vad
 */
function vadGetNoiseLevels(pX, vad) {
  let minCoef;
  if (vad.counter < 1000) {
    minCoef = (32767 / ((vad.counter >> 4) + 1)) | 0;
    vad.counter++;
  } else {
    minCoef = 0;
  }
  for (let k = 0; k < VAD_N_BANDS; k++) {
    let nl = vad.NL[k];
    const nrg = addPosSat32(pX[k], vad.NoiseLevelBias[k]);
    const invNrg = (INT32_MAX / nrg) | 0;
    let coef;
    if (nrg > nl << 3) coef = VAD_NOISE_LEVEL_SMOOTH_COEF_Q16 >> 3;
    else if (nrg < nl) coef = VAD_NOISE_LEVEL_SMOOTH_COEF_Q16;
    else coef = smulwb(smulww(invNrg, nl), VAD_NOISE_LEVEL_SMOOTH_COEF_Q16 << 1);
    coef = Math.max(coef, minCoef);
    vad.inv_NL[k] = smlawb(vad.inv_NL[k], invNrg - vad.inv_NL[k], coef);
    nl = (INT32_MAX / vad.inv_NL[k]) | 0;
    nl = Math.min(nl, 0x00ffffff);
    vad.NL[k] = nl;
  }
}

// ---------------------------------------------------------------------------
// Variable cutoffs

/**
 * silk_HP_variable_cutoff (the state of channel 0)
 * @param {{ prevSignalType: number, fs_kHz: number, prevLag: number, input_quality_bands_Q15: Int32Array,
 *   variable_HP_smth1_Q15: number, speech_activity_Q8: number }} s
 */
export function hpVariableCutoff(s) {
  if (s.prevSignalType === TYPE_VOICED) {
    const pitchFreqHzQ16 = (((s.fs_kHz * 1000) << 16) / s.prevLag) | 0;
    let pitchFreqLogQ7 = lin2log(pitchFreqHzQ16) - (16 << 7);
    const qualityQ15 = s.input_quality_bands_Q15[0];
    pitchFreqLogQ7 = smlawb(pitchFreqLogQ7, smulwb(-qualityQ15 << 2, qualityQ15),
      pitchFreqLogQ7 - (lin2log(fixConst(VARIABLE_HP_MIN_CUTOFF_HZ, 16)) - (16 << 7)));
    let deltaFreqQ7 = pitchFreqLogQ7 - (s.variable_HP_smth1_Q15 >> 8);
    if (deltaFreqQ7 < 0) deltaFreqQ7 *= 3;
    const maxDelta = fixConst(f(0.4), 7);
    deltaFreqQ7 = limit(deltaFreqQ7, -maxDelta, maxDelta);
    s.variable_HP_smth1_Q15 = smlawb(s.variable_HP_smth1_Q15, smulbb(s.speech_activity_Q8, deltaFreqQ7),
      fixConst(f(0.1), 16));
    s.variable_HP_smth1_Q15 = limit(s.variable_HP_smth1_Q15, lin2log(VARIABLE_HP_MIN_CUTOFF_HZ) << 8,
      lin2log(VARIABLE_HP_MAX_CUTOFF_HZ) << 8);
  }
}

/** silk_LP_state */
export class LpState {
  constructor() {
    this.In_LP_State = new Int32Array(2);
    this.transition_frame_no = 0;
    this.mode = 0;
    this.saved_fs_kHz = 0;
  }
}

const lpB = new Int32Array(TRANSITION_NB);
const lpA = new Int32Array(TRANSITION_NA);

/**
 * silk_LP_variable_cutoff: the low-pass during bandwidth transitions
 * @param {LpState} psLP
 * @param {Int16Array} frame @param {number} fo
 * @param {number} frameLength
 */
export function lpVariableCutoff(psLP, frame, fo, frameLength) {
  if (psLP.mode !== 0) {
    let facQ16 = (TRANSITION_FRAMES - psLP.transition_frame_no) << (16 - 6);
    const ind = facQ16 >> 16;
    facQ16 -= ind << 16;
    // silk_LP_interpolate_filter_taps
    const B = TRANSITION_LP_B_Q28;
    const A = TRANSITION_LP_A_Q28;
    if (ind < TRANSITION_INT_NUM - 1) {
      if (facQ16 > 0) {
        if (facQ16 < 32768) {
          for (let nb = 0; nb < TRANSITION_NB; nb++) {
            lpB[nb] = smlawb(B[ind * 3 + nb], B[(ind + 1) * 3 + nb] - B[ind * 3 + nb], facQ16);
          }
          for (let na = 0; na < TRANSITION_NA; na++) {
            lpA[na] = smlawb(A[ind * 2 + na], A[(ind + 1) * 2 + na] - A[ind * 2 + na], facQ16);
          }
        } else {
          for (let nb = 0; nb < TRANSITION_NB; nb++) {
            lpB[nb] = smlawb(B[(ind + 1) * 3 + nb], B[(ind + 1) * 3 + nb] - B[ind * 3 + nb], facQ16 - (1 << 16));
          }
          for (let na = 0; na < TRANSITION_NA; na++) {
            lpA[na] = smlawb(A[(ind + 1) * 2 + na], A[(ind + 1) * 2 + na] - A[ind * 2 + na], facQ16 - (1 << 16));
          }
        }
      } else {
        for (let nb = 0; nb < TRANSITION_NB; nb++) lpB[nb] = B[ind * 3 + nb];
        for (let na = 0; na < TRANSITION_NA; na++) lpA[na] = A[ind * 2 + na];
      }
    } else {
      for (let nb = 0; nb < TRANSITION_NB; nb++) lpB[nb] = B[(TRANSITION_INT_NUM - 1) * 3 + nb];
      for (let na = 0; na < TRANSITION_NA; na++) lpA[na] = A[(TRANSITION_INT_NUM - 1) * 2 + na];
    }
    psLP.transition_frame_no = limit(psLP.transition_frame_no + psLP.mode, 0, TRANSITION_FRAMES);
    biquadAltStride1(frame, fo, lpB, lpA, psLP.In_LP_State, frame, fo, frameLength);
  }
}

/**
 * silk_biquad_alt_stride1 (in place allowed)
 * @param {Int16Array} inp @param {number} io
 * @param {Int32Array} B @param {Int32Array} A
 * @param {Int32Array} S state [2]
 * @param {Int16Array} out @param {number} oo
 * @param {number} len
 */
function biquadAltStride1(inp, io, B, A, S, out, oo, len) {
  const A0L = -A[0] & 0x3fff;
  const A0U = -A[0] >> 14;
  const A1L = -A[1] & 0x3fff;
  const A1U = -A[1] >> 14;
  for (let k = 0; k < len; k++) {
    const inval = inp[io + k];
    const out32Q14 = smlawb(S[0], B[0], inval) << 2;
    S[0] = (S[1] + rshiftRound(smulwb(out32Q14, A0L), 14)) | 0;
    S[0] = smlawb(S[0], out32Q14, A0U);
    S[0] = smlawb(S[0], B[1], inval);
    S[1] = rshiftRound(smulwb(out32Q14, A1L), 14);
    S[1] = smlawb(S[1], out32Q14, A1U);
    S[1] = smlawb(S[1], B[2], inval);
    out[oo + k] = sat16(((out32Q14 + (1 << 14) - 1) | 0) >> 14);
  }
}

// ---------------------------------------------------------------------------
// Gains

/**
 * silk_gains_quant
 * @param {Int8Array} ind out [nbSubfr]
 * @param {Int32Array} gainQ16 in/out [nbSubfr]
 * @param {{ v: number }} prevInd in/out (int8)
 * @param {number} conditional
 * @param {number} nbSubfr
 */
export function gainsQuant(ind, gainQ16, prevInd, conditional, nbSubfr) {
  for (let k = 0; k < nbSubfr; k++) {
    // Convert to log scale, scale, floor()
    ind[k] = smulwb(SCALE_Q16, lin2log(gainQ16[k]) - GAIN_OFFSET);
    // Round towards previous quantized gain (hysteresis)
    if (ind[k] < prevInd.v) ind[k]++;
    ind[k] = limit(ind[k], 0, N_LEVELS_QGAIN - 1);
    if (k === 0 && conditional === 0) {
      // Full index
      ind[k] = limit(ind[k], prevInd.v + MIN_DELTA_GAIN_QUANT, N_LEVELS_QGAIN - 1);
      prevInd.v = ind[k];
    } else {
      // Delta index
      ind[k] = ind[k] - prevInd.v;
      // Double the quantization step size for large gain increases
      const dsst = 2 * MAX_DELTA_GAIN_QUANT - N_LEVELS_QGAIN + prevInd.v;
      if (ind[k] > dsst) ind[k] = dsst + ((ind[k] - dsst + 1) >> 1);
      ind[k] = limit(ind[k], MIN_DELTA_GAIN_QUANT, MAX_DELTA_GAIN_QUANT);
      // Accumulate deltas
      if (ind[k] > dsst) {
        prevInd.v += (ind[k] << 1) - dsst;
        prevInd.v = Math.min(prevInd.v, N_LEVELS_QGAIN - 1);
      } else {
        prevInd.v += ind[k];
      }
      prevInd.v = (prevInd.v << 24) >> 24;
      // Shift to make non-negative
      ind[k] -= MIN_DELTA_GAIN_QUANT;
    }
    // Scale and convert to linear scale
    gainQ16[k] = log2lin(Math.min(smulwb(INV_SCALE_Q16, prevInd.v) + GAIN_OFFSET, 3967));
  }
}

/**
 * silk_gains_dequant
 * @param {Int32Array} gainQ16 out
 * @param {Int8Array} ind
 * @param {{ v: number }} prevInd in/out
 * @param {number} conditional
 * @param {number} nbSubfr
 */
export function gainsDequant(gainQ16, ind, prevInd, conditional, nbSubfr) {
  for (let k = 0; k < nbSubfr; k++) {
    if (k === 0 && conditional === 0) {
      prevInd.v = Math.max(ind[k], prevInd.v - 16);
    } else {
      const indTmp = ind[k] + MIN_DELTA_GAIN_QUANT;
      const dsst = 2 * MAX_DELTA_GAIN_QUANT - N_LEVELS_QGAIN + prevInd.v;
      if (indTmp > dsst) prevInd.v += (indTmp << 1) - dsst;
      else prevInd.v += indTmp;
    }
    prevInd.v = limit(prevInd.v, 0, N_LEVELS_QGAIN - 1);
    gainQ16[k] = log2lin(Math.min(smulwb(INV_SCALE_Q16, prevInd.v) + GAIN_OFFSET, 3967));
  }
}

/**
 * silk_gains_ID
 * @param {Int8Array} ind @param {number} nbSubfr
 */
export function gainsID(ind, nbSubfr) {
  let id = 0;
  for (let k = 0; k < nbSubfr; k++) id = (ind[k] + (id << 8)) | 0;
  return id;
}

// ---------------------------------------------------------------------------
// Side information and excitation coding

/** SideInfoIndices */
export class SideInfoIndices {
  constructor() {
    this.GainsIndices = new Int8Array(MAX_NB_SUBFR);
    this.LTPIndex = new Int8Array(MAX_NB_SUBFR);
    this.NLSFIndices = new Int8Array(MAX_LPC_ORDER + 1);
    this.lagIndex = 0;
    this.contourIndex = 0;
    this.signalType = 0;
    this.quantOffsetType = 0;
    this.NLSFInterpCoef_Q2 = 0;
    this.PERIndex = 0;
    this.LTP_scaleIndex = 0;
    this.Seed = 0;
  }

  /** @param {SideInfoIndices} o */
  copyFrom(o) {
    this.GainsIndices.set(o.GainsIndices);
    this.LTPIndex.set(o.LTPIndex);
    this.NLSFIndices.set(o.NLSFIndices);
    this.lagIndex = o.lagIndex;
    this.contourIndex = o.contourIndex;
    this.signalType = o.signalType;
    this.quantOffsetType = o.quantOffsetType;
    this.NLSFInterpCoef_Q2 = o.NLSFInterpCoef_Q2;
    this.PERIndex = o.PERIndex;
    this.LTP_scaleIndex = o.LTP_scaleIndex;
    this.Seed = o.Seed;
  }

  clear() {
    this.GainsIndices.fill(0);
    this.LTPIndex.fill(0);
    this.NLSFIndices.fill(0);
    this.lagIndex = 0;
    this.contourIndex = 0;
    this.signalType = 0;
    this.quantOffsetType = 0;
    this.NLSFInterpCoef_Q2 = 0;
    this.PERIndex = 0;
    this.LTP_scaleIndex = 0;
    this.Seed = 0;
  }
}

const eiEcIx = new Int16Array(MAX_LPC_ORDER);
const eiPredQ8 = new Uint8Array(MAX_LPC_ORDER);

/**
 * silk_encode_indices (no LBRR)
 * @param {any} psEncC the channel state
 * @param {import('../core/entenc.js').EcEnc} enc
 * @param {number} condCoding
 */
export function encodeIndices(psEncC, enc, condCoding) {
  const ix = psEncC.indices;
  // Encode signal type and quantizer offset
  const typeOffset = 2 * ix.signalType + ix.quantOffsetType;
  if (typeOffset >= 2) enc.icdf(typeOffset - 2, TYPE_OFFSET_VAD_ICDF, 8);
  else enc.icdf(typeOffset, TYPE_OFFSET_NO_VAD_ICDF, 8);
  // Encode gains
  if (condCoding === CODE_CONDITIONALLY) {
    enc.icdf(ix.GainsIndices[0], DELTA_GAIN_ICDF, 8);
  } else {
    enc.icdf(ix.GainsIndices[0] >> 3, GAIN_ICDF, 8, ix.signalType * 8);
    enc.icdf(ix.GainsIndices[0] & 7, UNIFORM8_ICDF, 8);
  }
  for (let i = 1; i < psEncC.nb_subfr; i++) enc.icdf(ix.GainsIndices[i], DELTA_GAIN_ICDF, 8);
  // Encode NLSFs
  const cb = psEncC.psNLSF_CB;
  enc.icdf(ix.NLSFIndices[0], cb.CB1_iCDF, 8, (ix.signalType >> 1) * cb.nVectors);
  nlsfUnpack(eiEcIx, eiPredQ8, cb, ix.NLSFIndices[0]);
  for (let i = 0; i < cb.order; i++) {
    const v = ix.NLSFIndices[i + 1];
    if (v >= NLSF_QUANT_MAX_AMPLITUDE) {
      enc.icdf(2 * NLSF_QUANT_MAX_AMPLITUDE, cb.ec_iCDF, 8, eiEcIx[i]);
      enc.icdf(v - NLSF_QUANT_MAX_AMPLITUDE, NLSF_EXT_ICDF, 8);
    } else if (v <= -NLSF_QUANT_MAX_AMPLITUDE) {
      enc.icdf(0, cb.ec_iCDF, 8, eiEcIx[i]);
      enc.icdf(-v - NLSF_QUANT_MAX_AMPLITUDE, NLSF_EXT_ICDF, 8);
    } else {
      enc.icdf(v + NLSF_QUANT_MAX_AMPLITUDE, cb.ec_iCDF, 8, eiEcIx[i]);
    }
  }
  // Encode NLSF interpolation factor
  if (psEncC.nb_subfr === MAX_NB_SUBFR) enc.icdf(ix.NLSFInterpCoef_Q2, NLSF_INTERPOLATION_FACTOR_ICDF, 8);
  if (ix.signalType === TYPE_VOICED) {
    // Encode pitch lags
    let encodeAbsolute = 1;
    if (condCoding === CODE_CONDITIONALLY && psEncC.ec_prevSignalType === TYPE_VOICED) {
      // Delta Encoding
      let delta = ix.lagIndex - psEncC.ec_prevLagIndex;
      if (delta < -8 || delta > 11) {
        delta = 0;
      } else {
        delta += 9;
        encodeAbsolute = 0;
      }
      enc.icdf(delta, PITCH_DELTA_ICDF, 8);
    }
    if (encodeAbsolute) {
      // Absolute encoding
      const half = psEncC.fs_kHz >> 1;
      const high = (ix.lagIndex / half) | 0;
      const low = ix.lagIndex - smulbb(high, half);
      enc.icdf(high, PITCH_LAG_ICDF, 8);
      enc.icdf(low, psEncC.pitch_lag_low_bits_iCDF, 8);
    }
    psEncC.ec_prevLagIndex = ix.lagIndex;
    // Countour index
    enc.icdf(ix.contourIndex, psEncC.pitch_contour_iCDF, 8);
    // Encode LTP gains
    enc.icdf(ix.PERIndex, LTP_PER_INDEX_ICDF, 8);
    for (let k = 0; k < psEncC.nb_subfr; k++) enc.icdf(ix.LTPIndex[k], LTP_GAIN_ICDF_PTRS[ix.PERIndex], 8);
    // Encode LTP scaling
    if (condCoding === CODE_INDEPENDENTLY) enc.icdf(ix.LTP_scaleIndex, LTPSCALE_ICDF, 8);
  }
  psEncC.ec_prevSignalType = ix.signalType;
  // Encode seed
  enc.icdf(ix.Seed, UNIFORM4_ICDF, 8);
}

const MAX_SHELL_BLOCKS = 20;
const absPulses = new Int32Array(MAX_SHELL_BLOCKS * SHELL_CODEC_FRAME_LENGTH);
const sumPulses = new Int32Array(MAX_SHELL_BLOCKS);
const nRshifts = new Int32Array(MAX_SHELL_BLOCKS);
const pulsesComb = new Int32Array(8);
const shell1 = new Int32Array(8);
const shell2 = new Int32Array(4);
const shell3 = new Int32Array(2);
const signIcdf = new Uint8Array(2);

/**
 * combine_and_check
 * @param {Int32Array} out @param {number} oo
 * @param {Int32Array} inp @param {number} io
 * @param {number} maxPulses @param {number} len
 */
function combineAndCheck(out, oo, inp, io, maxPulses, len) {
  for (let k = 0; k < len; k++) {
    const sum = inp[io + 2 * k] + inp[io + 2 * k + 1];
    if (sum > maxPulses) return 1;
    out[oo + k] = sum;
  }
  return 0;
}

/**
 * silk_encode_pulses
 * @param {import('../core/entenc.js').EcEnc} enc
 * @param {number} signalType @param {number} quantOffsetType
 * @param {Int8Array} pulses [frameLength + 16]
 * @param {number} frameLength
 */
export function encodePulses(enc, signalType, quantOffsetType, pulses, frameLength) {
  pulsesComb.fill(0);
  // Prepare for shell coding: sum-weighted pulses
  let iter = frameLength >> LOG2_SHELL_CODEC_FRAME_LENGTH;
  if (iter * SHELL_CODEC_FRAME_LENGTH < frameLength) {
    iter++;
    pulses.fill(0, frameLength, frameLength + SHELL_CODEC_FRAME_LENGTH);
  }
  for (let i = 0; i < iter * SHELL_CODEC_FRAME_LENGTH; i++) absPulses[i] = Math.abs(pulses[i]);
  // Calculate sum pulses per shell code frame
  let p = 0;
  for (let i = 0; i < iter; i++) {
    nRshifts[i] = 0;
    for (;;) {
      // 1+1 -> 2
      let scaleDown = combineAndCheck(pulsesComb, 0, absPulses, p, MAX_PULSES_TABLE[0], 8);
      // 2+2 -> 4
      scaleDown += combineAndCheck(pulsesComb, 0, pulsesComb, 0, MAX_PULSES_TABLE[1], 4);
      // 4+4 -> 8
      scaleDown += combineAndCheck(pulsesComb, 0, pulsesComb, 0, MAX_PULSES_TABLE[2], 2);
      // 8+8 -> 16
      scaleDown += combineAndCheck(sumPulses, i, pulsesComb, 0, MAX_PULSES_TABLE[3], 1);
      if (scaleDown) {
        // We need to downscale the quantization signal
        nRshifts[i]++;
        for (let k = 0; k < SHELL_CODEC_FRAME_LENGTH; k++) absPulses[p + k] >>= 1;
      } else {
        // Jump out of while(1) loop and go to next shell coding frame
        break;
      }
    }
    p += SHELL_CODEC_FRAME_LENGTH;
  }
  // Rate level
  let minSumBitsQ5 = INT32_MAX;
  let rateLevelIndex = 0;
  for (let k = 0; k < N_RATE_LEVELS - 1; k++) {
    const nb = k * (SILK_MAX_PULSES + 2);
    let sumBitsQ5 = RATE_LEVELS_BITS_Q5[(signalType >> 1) * (N_RATE_LEVELS - 1) + k];
    for (let i = 0; i < iter; i++) {
      if (nRshifts[i] > 0) sumBitsQ5 += PULSES_PER_BLOCK_BITS_Q5[nb + SILK_MAX_PULSES + 1];
      else sumBitsQ5 += PULSES_PER_BLOCK_BITS_Q5[nb + sumPulses[i]];
    }
    if (sumBitsQ5 < minSumBitsQ5) {
      minSumBitsQ5 = sumBitsQ5;
      rateLevelIndex = k;
    }
  }
  enc.icdf(rateLevelIndex, RATE_LEVELS_ICDF, 8, (signalType >> 1) * (N_RATE_LEVELS - 1));
  // Sum-Weighted-Pulses Encoding
  const cdf = rateLevelIndex * (SILK_MAX_PULSES + 2);
  const cdfLast = (N_RATE_LEVELS - 1) * (SILK_MAX_PULSES + 2);
  for (let i = 0; i < iter; i++) {
    if (nRshifts[i] === 0) {
      enc.icdf(sumPulses[i], PULSES_PER_BLOCK_ICDF, 8, cdf);
    } else {
      enc.icdf(SILK_MAX_PULSES + 1, PULSES_PER_BLOCK_ICDF, 8, cdf);
      for (let k = 0; k < nRshifts[i] - 1; k++) enc.icdf(SILK_MAX_PULSES + 1, PULSES_PER_BLOCK_ICDF, 8, cdfLast);
      enc.icdf(sumPulses[i], PULSES_PER_BLOCK_ICDF, 8, cdfLast);
    }
  }
  // Shell Encoding
  for (let i = 0; i < iter; i++) {
    if (sumPulses[i] > 0) shellEncoder(enc, absPulses, i * SHELL_CODEC_FRAME_LENGTH);
  }
  // LSB Encoding
  for (let i = 0; i < iter; i++) {
    if (nRshifts[i] > 0) {
      const po = i * SHELL_CODEC_FRAME_LENGTH;
      const nLS = nRshifts[i] - 1;
      for (let k = 0; k < SHELL_CODEC_FRAME_LENGTH; k++) {
        const absQ = (Math.abs(pulses[po + k]) << 24) >> 24;
        for (let j = nLS; j > 0; j--) enc.icdf((absQ >> j) & 1, LSB_ICDF, 8);
        enc.icdf(absQ & 1, LSB_ICDF, 8);
      }
    }
  }
  // Encode signs
  encodeSigns(enc, pulses, frameLength, signalType, quantOffsetType, sumPulses);
}

/**
 * silk_encode_signs
 * @param {import('../core/entenc.js').EcEnc} enc
 * @param {Int8Array} pulses @param {number} length
 * @param {number} signalType @param {number} quantOffsetType
 * @param {Int32Array} sum
 */
function encodeSigns(enc, pulses, length, signalType, quantOffsetType, sum) {
  signIcdf[1] = 0;
  const io = smulbb(7, quantOffsetType + (signalType << 1));
  length = (length + SHELL_CODEC_FRAME_LENGTH / 2) >> LOG2_SHELL_CODEC_FRAME_LENGTH;
  let q = 0;
  for (let i = 0; i < length; i++) {
    const p = sum[i];
    if (p > 0) {
      signIcdf[0] = SIGN_ICDF[io + Math.min(p & 0x1f, 6)];
      for (let j = 0; j < SHELL_CODEC_FRAME_LENGTH; j++) {
        if (pulses[q + j] !== 0) enc.icdf((pulses[q + j] >> 15) + 1, signIcdf, 8);
      }
    }
    q += SHELL_CODEC_FRAME_LENGTH;
  }
}

/**
 * encode_split
 * @param {import('../core/entenc.js').EcEnc} enc
 * @param {number} child1 @param {number} p @param {Uint8Array} table
 */
function encodeSplit(enc, child1, p, table) {
  if (p > 0) enc.icdf(child1, table, 8, SHELL_CODE_TABLE_OFFSETS[p]);
}

/**
 * silk_shell_encoder: one block of 16 pulse magnitudes
 * @param {import('../core/entenc.js').EcEnc} enc
 * @param {Int32Array} p0 @param {number} o
 */
function shellEncoder(enc, p0, o) {
  for (let k = 0; k < 8; k++) shell1[k] = p0[o + 2 * k] + p0[o + 2 * k + 1];
  for (let k = 0; k < 4; k++) shell2[k] = shell1[2 * k] + shell1[2 * k + 1];
  for (let k = 0; k < 2; k++) shell3[k] = shell2[2 * k] + shell2[2 * k + 1];
  const p4 = shell3[0] + shell3[1];
  encodeSplit(enc, shell3[0], p4, SHELL_CODE_TABLE3);
  encodeSplit(enc, shell2[0], shell3[0], SHELL_CODE_TABLE2);
  encodeSplit(enc, shell1[0], shell2[0], SHELL_CODE_TABLE1);
  encodeSplit(enc, p0[o + 0], shell1[0], SHELL_CODE_TABLE0);
  encodeSplit(enc, p0[o + 2], shell1[1], SHELL_CODE_TABLE0);
  encodeSplit(enc, shell1[2], shell2[1], SHELL_CODE_TABLE1);
  encodeSplit(enc, p0[o + 4], shell1[2], SHELL_CODE_TABLE0);
  encodeSplit(enc, p0[o + 6], shell1[3], SHELL_CODE_TABLE0);
  encodeSplit(enc, shell2[2], shell3[1], SHELL_CODE_TABLE2);
  encodeSplit(enc, shell1[4], shell2[2], SHELL_CODE_TABLE1);
  encodeSplit(enc, p0[o + 8], shell1[4], SHELL_CODE_TABLE0);
  encodeSplit(enc, p0[o + 10], shell1[5], SHELL_CODE_TABLE0);
  encodeSplit(enc, shell1[6], shell2[3], SHELL_CODE_TABLE1);
  encodeSplit(enc, p0[o + 12], shell1[6], SHELL_CODE_TABLE0);
  encodeSplit(enc, p0[o + 14], shell1[7], SHELL_CODE_TABLE0);
}

// ---------------------------------------------------------------------------
// NLSF quantisation

/**
 * silk_insertion_sort_increasing (int32 values)
 * @param {Int32Array} a @param {Int32Array} idx
 * @param {number} L @param {number} K
 */
export function insertionSortIncreasing(a, idx, L, K) {
  for (let i = 0; i < K; i++) idx[i] = i;
  for (let i = 1; i < K; i++) {
    const value = a[i];
    let j;
    for (j = i - 1; j >= 0 && value < a[j]; j--) {
      a[j + 1] = a[j];
      idx[j + 1] = idx[j];
    }
    a[j + 1] = value;
    idx[j + 1] = i;
  }
  for (let i = K; i < L; i++) {
    const value = a[i];
    if (value < a[K - 1]) {
      let j;
      for (j = K - 2; j >= 0 && value < a[j]; j--) {
        a[j + 1] = a[j];
        idx[j + 1] = idx[j];
      }
      a[j + 1] = value;
      idx[j + 1] = i;
    }
  }
}

/**
 * silk_NLSF_VQ_weights_laroia
 * @param {Int16Array} w out @param {Int16Array} nlsf @param {number} D
 */
export function nlsfVqWeightsLaroia(w, nlsf, D) {
  const one = 1 << (15 + NLSF_W_Q);
  let t1 = Math.max(nlsf[0], 1);
  t1 = (one / t1) | 0;
  let t2 = Math.max(nlsf[1] - nlsf[0], 1);
  t2 = (one / t2) | 0;
  w[0] = Math.min(t1 + t2, 32767);
  for (let k = 1; k < D - 1; k += 2) {
    t1 = Math.max(nlsf[k + 1] - nlsf[k], 1);
    t1 = (one / t1) | 0;
    w[k] = Math.min(t1 + t2, 32767);
    t2 = Math.max(nlsf[k + 2] - nlsf[k + 1], 1);
    t2 = (one / t2) | 0;
    w[k + 1] = Math.min(t1 + t2, 32767);
  }
  t1 = Math.max((1 << 15) - nlsf[D - 1], 1);
  t1 = (one / t1) | 0;
  w[D - 1] = Math.min(t1 + t2, 32767);
}

/**
 * silk_interpolate
 * @param {Int16Array} xi out @param {Int16Array} x0 @param {Int16Array} x1
 * @param {number} ifactQ2 @param {number} d
 */
export function interpolate(xi, x0, x1, ifactQ2, d) {
  for (let i = 0; i < d; i++) xi[i] = x0[i] + (smulbb(x1[i] - x0[i], ifactQ2) >> 2);
}

/**
 * silk_NLSF_VQ: weighted errors to the first-stage codebook vectors
 * @param {Int32Array} errQ24 out [K]
 * @param {Int16Array} inQ15 @param {Uint8Array} cbQ8 @param {Int16Array} wQ9
 * @param {number} K @param {number} order
 */
function nlsfVq(errQ24, inQ15, cbQ8, wQ9, K, order) {
  let cb = 0;
  for (let i = 0; i < K; i++) {
    let sum = 0;
    let pred = 0;
    for (let m = order - 2; m >= 0; m -= 2) {
      // Index m + 1
      let diff = (inQ15[m + 1] - (cbQ8[cb + m + 1] << 7)) | 0;
      let diffw = smulbb(diff, wQ9[cb + m + 1]);
      sum = (sum + Math.abs((diffw - (pred >> 1)) | 0)) | 0;
      pred = diffw;
      // Index m
      diff = (inQ15[m] - (cbQ8[cb + m] << 7)) | 0;
      diffw = smulbb(diff, wQ9[cb + m]);
      sum = (sum + Math.abs((diffw - (pred >> 1)) | 0)) | 0;
      pred = diffw;
    }
    errQ24[i] = sum;
    cb += order;
  }
}

const ddOut0 = new Int32Array(2 * NLSF_QUANT_MAX_AMPLITUDE_EXT);
const ddOut1 = new Int32Array(2 * NLSF_QUANT_MAX_AMPLITUDE_EXT);
const ddIndSort = new Int32Array(NLSF_QUANT_DEL_DEC_STATES);
const ddInd = new Int8Array(NLSF_QUANT_DEL_DEC_STATES * MAX_LPC_ORDER);
const ddPrevOut = new Int16Array(2 * NLSF_QUANT_DEL_DEC_STATES);
const ddRD = new Int32Array(2 * NLSF_QUANT_DEL_DEC_STATES);
const ddRDmin = new Int32Array(NLSF_QUANT_DEL_DEC_STATES);
const ddRDmax = new Int32Array(NLSF_QUANT_DEL_DEC_STATES);

/**
 * silk_NLSF_del_dec_quant: delayed-decision quantiser for the NLSF residuals
 * @param {Int8Array} indices out @param {number} io
 * @param {Int16Array} xQ10 @param {Int16Array} wQ5 @param {Uint8Array} predCoefQ8
 * @param {Int16Array} ecIx @param {Uint8Array} ecRatesQ5
 * @param {number} quantStepSizeQ16 @param {number} invQuantStepSizeQ6 @param {number} muQ20 @param {number} order
 */
function nlsfDelDecQuant(indices, io, xQ10, wQ5, predCoefQ8, ecIx, ecRatesQ5, quantStepSizeQ16, invQuantStepSizeQ6,
  muQ20, order) {
  const S = NLSF_QUANT_DEL_DEC_STATES;
  const ind = ddInd;
  for (let i = -NLSF_QUANT_MAX_AMPLITUDE_EXT; i <= NLSF_QUANT_MAX_AMPLITUDE_EXT - 1; i++) {
    let out0 = (i << 10) << 16 >> 16;
    let out1 = (out0 + 1024) << 16 >> 16;
    if (i > 0) {
      out0 = (out0 - NLSF_QUANT_LEVEL_ADJ_Q10) << 16 >> 16;
      out1 = (out1 - NLSF_QUANT_LEVEL_ADJ_Q10) << 16 >> 16;
    } else if (i === 0) {
      out1 = (out1 - NLSF_QUANT_LEVEL_ADJ_Q10) << 16 >> 16;
    } else if (i === -1) {
      out0 = (out0 + NLSF_QUANT_LEVEL_ADJ_Q10) << 16 >> 16;
    } else {
      out0 = (out0 + NLSF_QUANT_LEVEL_ADJ_Q10) << 16 >> 16;
      out1 = (out1 + NLSF_QUANT_LEVEL_ADJ_Q10) << 16 >> 16;
    }
    ddOut0[i + NLSF_QUANT_MAX_AMPLITUDE_EXT] = smulbb(out0, quantStepSizeQ16) >> 16;
    ddOut1[i + NLSF_QUANT_MAX_AMPLITUDE_EXT] = smulbb(out1, quantStepSizeQ16) >> 16;
  }
  let nStates = 1;
  ddRD[0] = 0;
  ddPrevOut[0] = 0;
  for (let i = order - 1; i >= 0; i--) {
    const rates = ecIx[i];
    const inQ10 = xQ10[i];
    for (let j = 0; j < nStates; j++) {
      const predQ10 = smulbb(predCoefQ8[i], ddPrevOut[j]) >> 8;
      const resQ10 = (inQ10 - predQ10) << 16 >> 16;
      let indTmp = smulbb(invQuantStepSizeQ6, resQ10) >> 16;
      indTmp = limit(indTmp, -NLSF_QUANT_MAX_AMPLITUDE_EXT, NLSF_QUANT_MAX_AMPLITUDE_EXT - 1);
      ind[j * MAX_LPC_ORDER + i] = indTmp;
      // compute outputs for ind_tmp and ind_tmp + 1
      let out0 = ddOut0[indTmp + NLSF_QUANT_MAX_AMPLITUDE_EXT];
      let out1 = ddOut1[indTmp + NLSF_QUANT_MAX_AMPLITUDE_EXT];
      out0 = (out0 + predQ10) << 16 >> 16;
      out1 = (out1 + predQ10) << 16 >> 16;
      ddPrevOut[j] = out0;
      ddPrevOut[j + nStates] = out1;
      // compute RD for ind_tmp and ind_tmp + 1
      let rate0;
      let rate1;
      if (indTmp + 1 >= NLSF_QUANT_MAX_AMPLITUDE) {
        if (indTmp + 1 === NLSF_QUANT_MAX_AMPLITUDE) {
          rate0 = ecRatesQ5[rates + indTmp + NLSF_QUANT_MAX_AMPLITUDE];
          rate1 = 280;
        } else {
          rate0 = smlabb(280 - 43 * NLSF_QUANT_MAX_AMPLITUDE, 43, indTmp);
          rate1 = (rate0 + 43) << 16 >> 16;
        }
      } else if (indTmp <= -NLSF_QUANT_MAX_AMPLITUDE) {
        if (indTmp === -NLSF_QUANT_MAX_AMPLITUDE) {
          rate0 = 280;
          rate1 = ecRatesQ5[rates + indTmp + 1 + NLSF_QUANT_MAX_AMPLITUDE];
        } else {
          rate0 = smlabb(280 - 43 * NLSF_QUANT_MAX_AMPLITUDE, -43, indTmp);
          rate1 = (rate0 - 43) << 16 >> 16;
        }
      } else {
        rate0 = ecRatesQ5[rates + indTmp + NLSF_QUANT_MAX_AMPLITUDE];
        rate1 = ecRatesQ5[rates + indTmp + 1 + NLSF_QUANT_MAX_AMPLITUDE];
      }
      const RDtmp = ddRD[j];
      let diff = (inQ10 - out0) << 16 >> 16;
      ddRD[j] = smlabb((RDtmp + Math.imul(smulbb(diff, diff), wQ5[i])) | 0, muQ20, rate0);
      diff = (inQ10 - out1) << 16 >> 16;
      ddRD[j + nStates] = smlabb((RDtmp + Math.imul(smulbb(diff, diff), wQ5[i])) | 0, muQ20, rate1);
    }
    if (nStates <= S / 2) {
      // double number of states and copy
      for (let j = 0; j < nStates; j++) ind[(j + nStates) * MAX_LPC_ORDER + i] = ind[j * MAX_LPC_ORDER + i] + 1;
      nStates <<= 1;
      for (let j = nStates; j < S; j++) ind[j * MAX_LPC_ORDER + i] = ind[(j - nStates) * MAX_LPC_ORDER + i];
    } else {
      // sort lower and upper half of RD_Q25, pairwise
      for (let j = 0; j < S; j++) {
        if (ddRD[j] > ddRD[j + S]) {
          ddRDmax[j] = ddRD[j];
          ddRDmin[j] = ddRD[j + S];
          ddRD[j] = ddRDmin[j];
          ddRD[j + S] = ddRDmax[j];
          // swap prev_out values
          const t = ddPrevOut[j];
          ddPrevOut[j] = ddPrevOut[j + S];
          ddPrevOut[j + S] = t;
          ddIndSort[j] = j + S;
        } else {
          ddRDmin[j] = ddRD[j];
          ddRDmax[j] = ddRD[j + S];
          ddIndSort[j] = j;
        }
      }
      // compare the highest RD values of the winning half with the lowest one in the losing half, and copy if necessary
      // afterwards ind_sort[] will contain the indices of the NLSF_QUANT_DEL_DEC_STATES winning RD values
      for (;;) {
        let minMax = INT32_MAX;
        let maxMin = 0;
        let indMinMax = 0;
        let indMaxMin = 0;
        for (let j = 0; j < S; j++) {
          if (minMax > ddRDmax[j]) {
            minMax = ddRDmax[j];
            indMinMax = j;
          }
          if (maxMin < ddRDmin[j]) {
            maxMin = ddRDmin[j];
            indMaxMin = j;
          }
        }
        if (minMax >= maxMin) break;
        // copy ind_min_max to ind_max_min
        ddIndSort[indMaxMin] = ddIndSort[indMinMax] ^ S;
        ddRD[indMaxMin] = ddRD[indMinMax + S];
        ddPrevOut[indMaxMin] = ddPrevOut[indMinMax + S];
        ddRDmin[indMaxMin] = 0;
        ddRDmax[indMinMax] = INT32_MAX;
        ind.copyWithin(indMaxMin * MAX_LPC_ORDER, indMinMax * MAX_LPC_ORDER, (indMinMax + 1) * MAX_LPC_ORDER);
      }
      // increment index if it comes from the upper half
      for (let j = 0; j < S; j++) ind[j * MAX_LPC_ORDER + i] += ddIndSort[j] >> NLSF_QUANT_DEL_DEC_STATES_LOG2;
    }
  }
  // last sample: find winner, copy indices and return RD value
  let indTmp = 0;
  let minQ25 = INT32_MAX;
  for (let j = 0; j < 2 * S; j++) {
    if (minQ25 > ddRD[j]) {
      minQ25 = ddRD[j];
      indTmp = j;
    }
  }
  for (let j = 0; j < order; j++) indices[io + j] = ind[(indTmp & (S - 1)) * MAX_LPC_ORDER + j];
  indices[io] += indTmp >> NLSF_QUANT_DEL_DEC_STATES_LOG2;
  return minQ25;
}

const neErr = new Int32Array(32);
const neTemp1 = new Int32Array(32);
const neRD = new Int32Array(32);
const neTemp2 = new Int8Array(32 * MAX_LPC_ORDER);
const neRes = new Int16Array(MAX_LPC_ORDER);
const neWadj = new Int16Array(MAX_LPC_ORDER);
const nePred = new Uint8Array(MAX_LPC_ORDER);
const neEcIx = new Int16Array(MAX_LPC_ORDER);
const neBest = new Int32Array(1);

/**
 * silk_NLSF_encode: NLSF vector encoder
 * @param {Int8Array} NLSFIndices out [order + 1]
 * @param {Int16Array} nlsf in/out (quantised on return)
 * @param {any} cb the codebook (with ecRatesQ5)
 * @param {Int16Array} wQ2 @param {number} muQ20 @param {number} nSurvivors @param {number} signalType
 */
function nlsfEncode(NLSFIndices, nlsf, cb, wQ2, muQ20, nSurvivors, signalType) {
  const order = cb.order;
  // NLSF stabilization
  nlsfStabilize(nlsf, cb.deltaMin_Q15, order);
  // First stage: VQ
  nlsfVq(neErr, nlsf, cb.CB1_NLSF_Q8, cb.CB1_Wght_Q9, cb.nVectors, order);
  // Sort the quantization errors
  insertionSortIncreasing(neErr, neTemp1, cb.nVectors, nSurvivors);
  // Loop over survivors
  for (let s = 0; s < nSurvivors; s++) {
    const ind1 = neTemp1[s];
    // Residual after first stage
    const cbo = ind1 * order;
    for (let i = 0; i < order; i++) {
      const tmp = (cb.CB1_NLSF_Q8[cbo + i] << 7) << 16 >> 16;
      const W = cb.CB1_Wght_Q9[cbo + i];
      neRes[i] = smulbb(nlsf[i] - tmp, W) >> 14;
      neWadj[i] = div32VarQ(wQ2[i], smulbb(W, W), 21);
    }
    // Unpack entropy table indices and predictor for current CB1 index
    nlsfUnpack(neEcIx, nePred, cb, ind1);
    // Trellis quantizer
    neRD[s] = nlsfDelDecQuant(neTemp2, s * MAX_LPC_ORDER, neRes, neWadj, nePred, neEcIx, cb.ecRatesQ5,
      cb.quantStepSize_Q16, cb.invQuantStepSize_Q6, muQ20, order);
    // Add rate for first stage
    const ic = (signalType >> 1) * cb.nVectors;
    const probQ8 = ind1 === 0 ? 256 - cb.CB1_iCDF[ic + ind1] : cb.CB1_iCDF[ic + ind1 - 1] - cb.CB1_iCDF[ic + ind1];
    const bitsQ7 = (8 << 7) - lin2log(probQ8);
    neRD[s] = smlabb(neRD[s], bitsQ7, muQ20 >> 2);
  }
  // Find the lowest rate-distortion error
  insertionSortIncreasing(neRD, neBest, nSurvivors, 1);
  NLSFIndices[0] = neTemp1[neBest[0]];
  for (let i = 0; i < order; i++) NLSFIndices[1 + i] = neTemp2[neBest[0] * MAX_LPC_ORDER + i];
  // Decode
  nlsfDecode(nlsf, NLSFIndices, cb);
  return neRD[0];
}

const pnW = new Int16Array(MAX_LPC_ORDER);
const pnW0 = new Int16Array(MAX_LPC_ORDER);
const pn0 = new Int16Array(MAX_LPC_ORDER);

/**
 * silk_process_NLSFs: limit, stabilize, convert and quantize NLSFs
 * @param {any} psEncC the channel state
 * @param {Int16Array} predCoefQ12 out [2 * MAX_LPC_ORDER]
 * @param {Int16Array} nlsf in/out
 * @param {Int16Array} prevNlsfq
 * @param {(a: Int16Array, ao: number, nlsf: Int16Array, d: number) => void} nlsf2a
 */
export function processNLSFs(psEncC, predCoefQ12, nlsf, prevNlsfq, nlsf2a) {
  const order = psEncC.predictLPCOrder;
  const ix = psEncC.indices;
  // NLSF_mu = 0.003 - 0.0015 * psEnc->speech_activity
  let muQ20 = smlawb(3146, -268434, psEncC.speech_activity_Q8);
  if (psEncC.nb_subfr === 2) {
    // Multiply by 1.5 for 10 ms packets
    muQ20 = muQ20 + (muQ20 >> 1);
  }
  // Calculate NLSF weights
  nlsfVqWeightsLaroia(pnW, nlsf, order);
  // Update NLSF weights for interpolated NLSFs
  const doInterpolate = psEncC.useInterpolatedNLSFs === 1 && ix.NLSFInterpCoef_Q2 < 4;
  if (doInterpolate) {
    // Calculate the interpolated NLSF vector for the first half
    interpolate(pn0, prevNlsfq, nlsf, ix.NLSFInterpCoef_Q2, order);
    // Calculate first half NLSF weights for the interpolated NLSFs
    nlsfVqWeightsLaroia(pnW0, pn0, order);
    // Update NLSF weights with contribution from first half
    const iSqrQ15 = smulbb(ix.NLSFInterpCoef_Q2, ix.NLSFInterpCoef_Q2) << 11;
    for (let i = 0; i < order; i++) pnW[i] = (pnW[i] >> 1) + (smulbb(pnW0[i], iSqrQ15) >> 16);
  }
  nlsfEncode(ix.NLSFIndices, nlsf, psEncC.psNLSF_CB, pnW, muQ20, psEncC.NLSF_MSVQ_Survivors, ix.signalType);
  // Convert quantized NLSFs back to LPC coefficients
  nlsf2a(predCoefQ12, MAX_LPC_ORDER, nlsf, order);
  if (doInterpolate) {
    // Calculate the interpolated, quantized LSF vector for the first half
    interpolate(pn0, prevNlsfq, nlsf, ix.NLSFInterpCoef_Q2, order);
    // Convert back to LPC coefficients
    nlsf2a(predCoefQ12, 0, pn0, order);
  } else {
    // Copy LPC coefficients for first half from second half
    predCoefQ12.copyWithin(0, MAX_LPC_ORDER, MAX_LPC_ORDER + order);
  }
}

// silk_A2NLSF
const a2P = new Int32Array(MAX_LPC_ORDER / 2 + 1);
const a2Q = new Int32Array(MAX_LPC_ORDER / 2 + 1);

/** @param {Int32Array} p @param {number} dd */
function a2nlsfTransPoly(p, dd) {
  for (let k = 2; k <= dd; k++) {
    for (let n = dd; n > k; n--) p[n - 2] -= p[n];
    p[k - 2] -= p[k] << 1;
  }
}

/** @param {Int32Array} p @param {number} x @param {number} dd */
function a2nlsfEvalPoly(p, x, dd) {
  let y32 = p[dd];
  const xQ16 = x << 4;
  for (let n = dd - 1; n >= 0; n--) y32 = smlaww(p[n], y32, xQ16);
  return y32;
}

/** @param {Int32Array} aQ16 @param {Int32Array} P @param {Int32Array} Q @param {number} dd */
function a2nlsfInit(aQ16, P, Q, dd) {
  // Convert filter coefs to even and odd polynomials
  P[dd] = 1 << 16;
  Q[dd] = 1 << 16;
  for (let k = 0; k < dd; k++) {
    P[k] = (-aQ16[dd - k - 1] - aQ16[dd + k]) | 0;
    Q[k] = (-aQ16[dd - k - 1] + aQ16[dd + k]) | 0;
  }
  // Divide out zeros as we have that for even filter orders,
  // z =  1 is always a root in Q, and
  // z = -1 is always a root in P
  for (let k = dd; k > 0; k--) {
    P[k - 1] -= P[k];
    Q[k - 1] += Q[k];
  }
  // Transform polynomials from cos(n*f) to cos(f)^n
  a2nlsfTransPoly(P, dd);
  a2nlsfTransPoly(Q, dd);
}

/**
 * silk_A2NLSF: LPC (Q16) to NLSF (Q15)
 * @param {Int16Array} NLSF out [d]
 * @param {Int32Array} aQ16 in/out [d]
 * @param {number} d
 */
export function a2nlsf(NLSF, aQ16, d) {
  const PQ = [a2P, a2Q];
  const dd = d >> 1;
  a2nlsfInit(aQ16, a2P, a2Q, dd);
  // Find roots, alternating between P and Q
  let p = a2P;
  let xlo = LSF_COS_TAB_FIX_Q12[0];
  let ylo = a2nlsfEvalPoly(p, xlo, dd);
  let rootIx;
  if (ylo < 0) {
    // Set the first NLSF to zero and move on to the next
    NLSF[0] = 0;
    p = a2Q;
    ylo = a2nlsfEvalPoly(p, xlo, dd);
    rootIx = 1;
  } else {
    rootIx = 0;
  }
  let k = 1;
  let i = 0;
  let thr = 0;
  for (;;) {
    // Evaluate polynomial
    let xhi = LSF_COS_TAB_FIX_Q12[k];
    let yhi = a2nlsfEvalPoly(p, xhi, dd);
    // Detect zero crossing
    if ((ylo <= 0 && yhi >= thr) || (ylo >= 0 && yhi <= -thr)) {
      thr = yhi === 0 ? 1 : 0;
      // Binary division
      let ffrac = -256;
      for (let m = 0; m < 3; m++) {
        // Evaluate polynomial
        const xmid = rshiftRound(xlo + xhi, 1);
        const ymid = a2nlsfEvalPoly(p, xmid, dd);
        // Detect zero crossing
        if ((ylo <= 0 && ymid >= 0) || (ylo >= 0 && ymid <= 0)) {
          // Reduce frequency
          xhi = xmid;
          yhi = ymid;
        } else {
          // Increase frequency
          xlo = xmid;
          ylo = ymid;
          ffrac = ffrac + (128 >> m);
        }
      }
      // Interpolate
      if (Math.abs(ylo) < 65536) {
        // Avoid dividing by zero
        const den = (ylo - yhi) | 0;
        const nom = ((ylo << (8 - 3)) + (den >> 1)) | 0;
        if (den !== 0) ffrac += (nom / den) | 0;
      } else {
        // No risk of dividing by zero because abs(ylo - yhi) >= abs(ylo) >= 65536
        ffrac += (ylo / ((ylo - yhi) >> (8 - 3))) | 0;
      }
      NLSF[rootIx] = Math.min((k << 8) + ffrac, 32767);
      rootIx++;
      if (rootIx >= d) {
        // Found all roots
        break;
      }
      // Alternate pointer to polynomial
      p = PQ[rootIx & 1];
      // Evaluate polynomial
      xlo = LSF_COS_TAB_FIX_Q12[k - 1];
      ylo = (1 - (rootIx & 2)) << 12;
    } else {
      // Increment loop counter
      k++;
      xlo = xhi;
      ylo = yhi;
      thr = 0;
      if (k > LSF_COS_TAB_SZ_FIX) {
        i++;
        if (i > 16) {
          // Set NLSFs to white spectrum and exit
          NLSF[0] = ((1 << 15) / (d + 1)) | 0;
          for (k = 1; k < d; k++) NLSF[k] = NLSF[k - 1] + NLSF[0];
          return;
        }
        // Error: Apply progressively more bandwidth expansion and run again
        bwexpander32(aQ16, d, 65536 - (1 << i));
        a2nlsfInit(aQ16, a2P, a2Q, dd);
        p = a2P;
        xlo = LSF_COS_TAB_FIX_Q12[0];
        ylo = a2nlsfEvalPoly(p, xlo, dd);
        if (ylo < 0) {
          // Set the first NLSF to zero and move on to the next
          NLSF[0] = 0;
          p = a2Q;
          ylo = a2nlsfEvalPoly(p, xlo, dd);
          rootIx = 1;
        } else {
          rootIx = 0;
        }
        k = 1;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Resamplers of the pitch analysis

/**
 * silk_resampler_down2: downsample by a factor 2
 * @param {Int32Array} S state [2]
 * @param {Int16Array} out @param {Int16Array} inp @param {number} inLen
 */
export function resamplerDown2(S, out, inp, inLen) {
  const len2 = inLen >> 1;
  for (let k = 0; k < len2; k++) {
    // Convert to Q10
    let in32 = inp[2 * k] << 10;
    // All-pass section for even input sample
    let Y = (in32 - S[0]) | 0;
    let X = smlawb(Y, Y, 39809 - 65536);
    let out32 = (S[0] + X) | 0;
    S[0] = (in32 + X) | 0;
    // Convert to Q10
    in32 = inp[2 * k + 1] << 10;
    // All-pass section for odd input sample, and add to output of previous section
    Y = (in32 - S[1]) | 0;
    X = smulwb(Y, 9872);
    out32 = (out32 + S[1]) | 0;
    out32 = (out32 + X) | 0;
    S[1] = (in32 + X) | 0;
    out[k] = sat16(rshiftRound(out32, 11));
  }
}

const d23buf = new Int32Array(480 + 4);

/**
 * silk_resampler_down2_3: downsample by a factor 2/3, low quality
 * @param {Int32Array} S state [6]
 * @param {Int16Array} out @param {Int16Array} inp @param {number} inLen
 */
export function resamplerDown23(S, out, inp, inLen) {
  const ORDER_FIR = 4;
  const buf = d23buf;
  const C = RESAMPLER_2_3_COEFS_LQ;
  let io = 0;
  let oo = 0;
  let nSamplesIn;
  // Copy buffered samples to start of buffer
  for (let i = 0; i < ORDER_FIR; i++) buf[i] = S[i];
  for (;;) {
    nSamplesIn = Math.min(inLen, 480);
    // Second-order AR filter (output in Q8)
    resamplerPrivateAR2(S, ORDER_FIR, buf, ORDER_FIR, inp, io, C, nSamplesIn);
    // Interpolate filtered signal
    let b = 0;
    let counter = nSamplesIn;
    while (counter > 2) {
      // Inner product
      let res = smulwb(buf[b], C[2]);
      res = smlawb(res, buf[b + 1], C[3]);
      res = smlawb(res, buf[b + 2], C[5]);
      res = smlawb(res, buf[b + 3], C[4]);
      // Scale down, saturate and store in output array
      out[oo++] = sat16(rshiftRound(res, 6));
      res = smulwb(buf[b + 1], C[4]);
      res = smlawb(res, buf[b + 2], C[5]);
      res = smlawb(res, buf[b + 3], C[3]);
      res = smlawb(res, buf[b + 4], C[2]);
      out[oo++] = sat16(rshiftRound(res, 6));
      b += 3;
      counter -= 3;
    }
    io += nSamplesIn;
    inLen -= nSamplesIn;
    if (inLen > 0) {
      // More iterations to do; copy last part of filtered signal to beginning of buffer
      buf.copyWithin(0, nSamplesIn, nSamplesIn + ORDER_FIR);
    } else {
      break;
    }
  }
  // Copy last part of filtered signal to the state for the next call
  for (let i = 0; i < ORDER_FIR; i++) S[i] = buf[nSamplesIn + i];
}

/**
 * silk_resampler_private_AR2
 * @param {Int32Array} S @param {number} so state [2] at so
 * @param {Int32Array} outQ8 @param {number} oo
 * @param {Int16Array} inp @param {number} io
 * @param {Int16Array} A_Q14 (first two entries)
 * @param {number} len
 */
function resamplerPrivateAR2(S, so, outQ8, oo, inp, io, A_Q14, len) {
  for (let k = 0; k < len; k++) {
    const out32 = (S[so] + (inp[io + k] << 8)) | 0;
    outQ8[oo + k] = out32;
    const o = out32 << 2;
    S[so] = smlawb(S[so + 1], o, A_Q14[0]);
    S[so + 1] = smulwb(o, A_Q14[1]);
  }
}

// ---------------------------------------------------------------------------
// LTP gain quantisation

const vqNegxX = new Int32Array(5);

/**
 * silk_VQ_WMat_EC: entropy constrained matrix-weighted VQ for one LTP vector
 * @param {{ ind: number, resNrgQ15: number, rateDistQ8: number, gainQ7: number }} out
 * @param {Int32Array} XX @param {number} xo correlation matrix [25] at xo
 * @param {Int32Array} xX @param {number} vo correlation vector [5] at vo
 * @param {Int8Array} cbQ7 @param {Uint8Array} cbGainQ7 @param {Uint8Array} clQ5
 * @param {number} subfrLen @param {number} maxGainQ7 @param {number} L
 */
function vqWMatEC(out, XX, xo, xX, vo, cbQ7, cbGainQ7, clQ5, subfrLen, maxGainQ7, L) {
  const n = vqNegxX;
  for (let i = 0; i < 5; i++) n[i] = -(xX[vo + i] << 7) | 0;
  out.rateDistQ8 = INT32_MAX;
  out.resNrgQ15 = INT32_MAX;
  out.ind = 0;
  let r = 0;
  for (let k = 0; k < L; k++) {
    const gainTmpQ7 = cbGainQ7[k];
    // Weighted rate; Approximate log2(nrg) as linear function of residual energy
    let sum1 = 32801; // SILK_FIX_CONST( 1.001, 15 )
    // Penalty for too large gain
    const penalty = Math.max((gainTmpQ7 - maxGainQ7) | 0, 0) << 11;
    // first row of XX_Q17
    let sum2 = (n[0] + Math.imul(XX[xo + 1], cbQ7[r + 1])) | 0;
    sum2 = (sum2 + Math.imul(XX[xo + 2], cbQ7[r + 2])) | 0;
    sum2 = (sum2 + Math.imul(XX[xo + 3], cbQ7[r + 3])) | 0;
    sum2 = (sum2 + Math.imul(XX[xo + 4], cbQ7[r + 4])) | 0;
    sum2 <<= 1;
    sum2 = (sum2 + Math.imul(XX[xo + 0], cbQ7[r + 0])) | 0;
    sum1 = smlawb(sum1, sum2, cbQ7[r + 0]);
    // second row of XX_Q17
    sum2 = (n[1] + Math.imul(XX[xo + 7], cbQ7[r + 2])) | 0;
    sum2 = (sum2 + Math.imul(XX[xo + 8], cbQ7[r + 3])) | 0;
    sum2 = (sum2 + Math.imul(XX[xo + 9], cbQ7[r + 4])) | 0;
    sum2 <<= 1;
    sum2 = (sum2 + Math.imul(XX[xo + 6], cbQ7[r + 1])) | 0;
    sum1 = smlawb(sum1, sum2, cbQ7[r + 1]);
    // third row of XX_Q17
    sum2 = (n[2] + Math.imul(XX[xo + 13], cbQ7[r + 3])) | 0;
    sum2 = (sum2 + Math.imul(XX[xo + 14], cbQ7[r + 4])) | 0;
    sum2 <<= 1;
    sum2 = (sum2 + Math.imul(XX[xo + 12], cbQ7[r + 2])) | 0;
    sum1 = smlawb(sum1, sum2, cbQ7[r + 2]);
    // fourth row of XX_Q17
    sum2 = (n[3] + Math.imul(XX[xo + 19], cbQ7[r + 4])) | 0;
    sum2 <<= 1;
    sum2 = (sum2 + Math.imul(XX[xo + 18], cbQ7[r + 3])) | 0;
    sum1 = smlawb(sum1, sum2, cbQ7[r + 3]);
    // last row of XX_Q17
    sum2 = n[4] << 1;
    sum2 = (sum2 + Math.imul(XX[xo + 24], cbQ7[r + 4])) | 0;
    sum1 = smlawb(sum1, sum2, cbQ7[r + 4]);
    // find best
    if (sum1 >= 0) {
      const bitsRes = smulbb(subfrLen, lin2log((sum1 + penalty) | 0) - (15 << 7));
      // In the following line we reduce the codelength component by half ("-1"); seems to slightly improve quality
      const bitsTot = (bitsRes + (clQ5[k] << (3 - 1))) | 0;
      if (bitsTot <= out.rateDistQ8) {
        out.rateDistQ8 = bitsTot;
        out.resNrgQ15 = (sum1 + penalty) | 0;
        out.ind = k;
        out.gainQ7 = gainTmpQ7;
      }
    }
    r += 5;
  }
}

const qlTempIdx = new Int8Array(MAX_NB_SUBFR);
const qlOut = { ind: 0, resNrgQ15: 0, rateDistQ8: 0, gainQ7: 0 };

/**
 * silk_quant_LTP_gains
 * @param {Int16Array} BQ14 out [nbSubfr * 5]
 * @param {Int8Array} cbkIndex out [nbSubfr]
 * @param {{ PERIndex: number, sumLogGainQ7: number, predGainDBQ7: number }} st in/out
 * @param {Int32Array} XXQ17 @param {Int32Array} xXQ17
 * @param {number} subfrLen @param {number} nbSubfr
 * @param {Int8Array[]} vqPtrs @param {Uint8Array[]} gainPtrs @param {Uint8Array[]} bitsPtrs @param {Int8Array} sizes
 */
export function quantLTPGains(BQ14, cbkIndex, st, XXQ17, xXQ17, subfrLen, nbSubfr, vqPtrs, gainPtrs, bitsPtrs, sizes) {
  let minRateDist = INT32_MAX;
  let bestSumLogGain = 0;
  let resNrgQ15 = 0;
  let bestResNrg = 0;
  // Iterate over different codebooks with different rates/distortions, and choose best
  for (let k = 0; k < 3; k++) {
    // Safety margin for pitch gain control, to take into account factors such as state rescaling/rewhitening.
    const gainSafety = 51; // SILK_FIX_CONST( 0.4, 7 )
    resNrgQ15 = 0;
    let rateDist = 0;
    let sumLogGainTmp = st.sumLogGainQ7;
    for (let j = 0; j < nbSubfr; j++) {
      const maxGainQ7 = log2lin(5333 - sumLogGainTmp + 896) - gainSafety;
      vqWMatEC(qlOut, XXQ17, j * 25, xXQ17, j * 5, vqPtrs[k], gainPtrs[k], bitsPtrs[k], subfrLen, maxGainQ7, sizes[k]);
      qlTempIdx[j] = qlOut.ind;
      resNrgQ15 = addPosSat32(resNrgQ15, qlOut.resNrgQ15);
      rateDist = addPosSat32(rateDist, qlOut.rateDistQ8);
      sumLogGainTmp = Math.max(0, sumLogGainTmp + lin2log(gainSafety + qlOut.gainQ7) - 896);
    }
    if (rateDist <= minRateDist) {
      minRateDist = rateDist;
      st.PERIndex = k;
      cbkIndex.set(qlTempIdx.subarray(0, nbSubfr));
      bestSumLogGain = sumLogGainTmp;
    }
    bestResNrg = resNrgQ15;
  }
  // libopus uses res_nrg_Q15 of the last codebook tried (k = 2), as below.
  resNrgQ15 = bestResNrg;
  const cbk = vqPtrs[st.PERIndex];
  for (let j = 0; j < nbSubfr; j++) {
    for (let k = 0; k < 5; k++) BQ14[j * 5 + k] = cbk[cbkIndex[j] * 5 + k] << 7;
  }
  if (nbSubfr === 2) resNrgQ15 >>= 1;
  else resNrgQ15 >>= 2;
  st.sumLogGainQ7 = bestSumLogGain;
  st.predGainDBQ7 = smulbb(-3, lin2log(resNrgQ15) - (15 << 7));
}

// ---------------------------------------------------------------------------
// Stereo

/** stereo_enc_state */
export class StereoEncState {
  constructor() {
    this.pred_prev_Q13 = new Int16Array(2);
    this.sMid = new Int16Array(2);
    this.sSide = new Int16Array(2);
    this.mid_side_amp_Q0 = new Int32Array(4);
    this.smth_width_Q14 = 0;
    this.width_prev_Q14 = 0;
    this.silent_side_len = 0;
    this.predIx = new Int8Array(3 * 2 * 3); // [MAX_FRAMES_PER_PACKET][2][3]
    this.mid_only_flags = new Int8Array(3);
  }

  clear() {
    this.pred_prev_Q13.fill(0);
    this.sMid.fill(0);
    this.sSide.fill(0);
    this.mid_side_amp_Q0.fill(0);
    this.smth_width_Q14 = 0;
    this.width_prev_Q14 = 0;
    this.silent_side_len = 0;
    this.predIx.fill(0);
    this.mid_only_flags.fill(0);
  }
}

const sfpE1 = new Energy();
const sfpE2 = new Energy();

/**
 * silk_stereo_find_predictor
 * @param {{ v: number }} ratioQ14 out
 * @param {Int16Array} x @param {Int16Array} y
 * @param {Int32Array} amp @param {number} ao mid_res_amp_Q0 [2] at ao
 * @param {number} length @param {number} smoothCoefQ16
 */
function stereoFindPredictor(ratioQ14, x, y, amp, ao, length, smoothCoefQ16) {
  // Find predictor
  sumSqrShift(sfpE1, x, 0, length);
  sumSqrShift(sfpE2, y, 0, length);
  let nrgx = sfpE1.energy;
  let nrgy = sfpE2.energy;
  const scale1 = sfpE1.shift;
  const scale2 = sfpE2.shift;
  let scale = Math.max(scale1, scale2);
  scale = scale + (scale & 1); // make even
  nrgy >>= scale - scale2;
  nrgx >>= scale - scale1;
  nrgx = Math.max(nrgx, 1);
  let corr = 0;
  for (let i = 0; i < length; i++) corr = (corr + (smulbb(x[i], y[i]) >> scale)) | 0;
  let predQ13 = div32VarQ(corr, nrgx, 13);
  predQ13 = limit(predQ13, -(1 << 14), 1 << 14);
  const pred2Q10 = smulwb(predQ13, predQ13);
  // Faster update for signals with large prediction parameters
  smoothCoefQ16 = Math.max(smoothCoefQ16, Math.abs(pred2Q10));
  // Smoothed mid and residual norms
  scale >>= 1;
  amp[ao] = smlawb(amp[ao], (sqrtApprox(nrgx) << scale) - amp[ao], smoothCoefQ16);
  // Residual energy = nrgy - 2 * pred * corr + pred^2 * nrgx
  nrgy = (nrgy - (smulwb(corr, predQ13) << (3 + 1))) | 0;
  nrgy = (nrgy + (smulwb(nrgx, pred2Q10) << 6)) | 0;
  amp[ao + 1] = smlawb(amp[ao + 1], (sqrtApprox(nrgy) << scale) - amp[ao + 1], smoothCoefQ16);
  // Ratio of smoothed residual and mid norms
  ratioQ14.v = div32VarQ(amp[ao + 1], Math.max(amp[ao], 1), 14);
  ratioQ14.v = limit(ratioQ14.v, 0, 32767);
  return predQ13;
}

/**
 * silk_stereo_quant_pred
 * @param {Int32Array} predQ13 in/out [2]
 * @param {Int8Array} ix out [2][3] at io
 * @param {number} io
 */
function stereoQuantPred(predQ13, ix, io) {
  let quantPred = 0;
  // Quantize
  for (let n = 0; n < 2; n++) {
    // Brute-force search over quantization levels
    let errMin = INT32_MAX;
    search: for (let i = 0; i < 15; i++) {
      const low = STEREO_PRED_QUANT_Q13[i];
      const step = smulwb(STEREO_PRED_QUANT_Q13[i + 1] - low, 6554);
      for (let j = 0; j < 5; j++) {
        const lvl = smlabb(low, step, 2 * j + 1);
        const err = Math.abs(predQ13[n] - lvl);
        if (err < errMin) {
          errMin = err;
          quantPred = lvl;
          ix[io + n * 3] = i;
          ix[io + n * 3 + 1] = j;
        } else {
          // Error increasing, so we're past the optimum
          break search;
        }
      }
    }
    ix[io + n * 3 + 2] = (ix[io + n * 3] / 3) | 0;
    ix[io + n * 3] -= ix[io + n * 3 + 2] * 3;
    predQ13[n] = quantPred;
  }
  // Subtract second from first predictor (helps when actually applying these)
  predQ13[0] -= predQ13[1];
}

const msSide = new Int16Array(320 + 2);
const msLPmid = new Int16Array(320);
const msHPmid = new Int16Array(320);
const msLPside = new Int16Array(320);
const msHPside = new Int16Array(320);
const msPred = new Int32Array(2);
const msRatio = { v: 0 };

/**
 * silk_stereo_LR_to_MS: convert left/right stereo to adaptive mid/side
 * @param {StereoEncState} state
 * @param {Int16Array} x1 left in, mid out; x1[xo1 - 2 ..] is used
 * @param {number} xo1
 * @param {Int16Array} x2 right in, side out; x2[xo2 - 1 ..] is written
 * @param {number} xo2
 * @param {Int8Array} ix out [2][3] at io
 * @param {number} io
 * @param {{ v: number }} midOnlyFlag out
 * @param {Int32Array} midSideRates out [2]
 * @param {number} totalRateBps @param {number} prevSpeechActQ8 @param {number} toMono
 * @param {number} fsKHz @param {number} frameLength
 */
export function stereoLRtoMS(state, x1, xo1, x2, xo2, ix, io, midOnlyFlag, midSideRates, totalRateBps,
  prevSpeechActQ8, toMono, fsKHz, frameLength) {
  const mo = xo1 - 2; // mid = &x1[ -2 ]
  const mid = x1;
  const side = msSide;
  // Convert to basic mid/side signals
  for (let n = 0; n < frameLength + 2; n++) {
    const sum = x1[xo1 + n - 2] + x2[xo2 + n - 2];
    const diff = x1[xo1 + n - 2] - x2[xo2 + n - 2];
    mid[mo + n] = rshiftRound(sum, 1);
    side[n] = sat16(rshiftRound(diff, 1));
  }
  // Buffering
  mid[mo] = state.sMid[0];
  mid[mo + 1] = state.sMid[1];
  side[0] = state.sSide[0];
  side[1] = state.sSide[1];
  state.sMid[0] = mid[mo + frameLength];
  state.sMid[1] = mid[mo + frameLength + 1];
  state.sSide[0] = side[frameLength];
  state.sSide[1] = side[frameLength + 1];
  // LP and HP filter mid signal
  for (let n = 0; n < frameLength; n++) {
    const sum = rshiftRound((mid[mo + n] + mid[mo + n + 2] + (mid[mo + n + 1] << 1)) | 0, 2);
    msLPmid[n] = sum;
    msHPmid[n] = mid[mo + n + 1] - sum;
  }
  // LP and HP filter side signal
  for (let n = 0; n < frameLength; n++) {
    const sum = rshiftRound((side[n] + side[n + 2] + (side[n + 1] << 1)) | 0, 2);
    msLPside[n] = sum;
    msHPside[n] = side[n + 1] - sum;
  }
  // Find energies and predictors
  const is10msFrame = frameLength === 10 * fsKHz;
  let smoothCoefQ16 = is10msFrame ? 328 : 655;
  smoothCoefQ16 = smulwb(smulbb(prevSpeechActQ8, prevSpeechActQ8), smoothCoefQ16);
  msPred[0] = stereoFindPredictor(msRatio, msLPmid, msLPside, state.mid_side_amp_Q0, 0, frameLength, smoothCoefQ16);
  const LPratioQ14 = msRatio.v;
  msPred[1] = stereoFindPredictor(msRatio, msHPmid, msHPside, state.mid_side_amp_Q0, 2, frameLength, smoothCoefQ16);
  const HPratioQ14 = msRatio.v;
  // Ratio of the norms of residual and mid signals
  let fracQ16 = smlabb(HPratioQ14, LPratioQ14, 3);
  fracQ16 = Math.min(fracQ16, 65536);
  // Determine bitrate distribution between mid and side, and possibly reduce stereo width
  totalRateBps -= is10msFrame ? 1200 : 600; // Subtract approximate bitrate for coding stereo parameters
  if (totalRateBps < 1) totalRateBps = 1;
  const minMidRateBps = smlabb(2000, fsKHz, 600);
  const frac3Q16 = 3 * fracQ16;
  midSideRates[0] = div32VarQ(totalRateBps, 851968 + frac3Q16, 16 + 3);
  let widthQ14;
  // If mid bitrate below minimum, reduce stereo width
  if (midSideRates[0] < minMidRateBps) {
    midSideRates[0] = minMidRateBps;
    midSideRates[1] = totalRateBps - midSideRates[0];
    // width = 4 * ( 2 * side_rate - min_rate ) / ( ( 1 + 3 * frac ) * min_rate )
    widthQ14 = div32VarQ((midSideRates[1] << 1) - minMidRateBps, smulwb(65536 + frac3Q16, minMidRateBps), 14 + 2);
    widthQ14 = limit(widthQ14, 0, 16384);
  } else {
    midSideRates[1] = totalRateBps - midSideRates[0];
    widthQ14 = 16384;
  }
  // Smoother
  state.smth_width_Q14 = smlawb(state.smth_width_Q14, widthQ14 - state.smth_width_Q14, smoothCoefQ16) << 16 >> 16;
  // At very low bitrates or for inputs that are nearly amplitude panned, switch to panned-mono coding
  midOnlyFlag.v = 0;
  if (toMono) {
    // Last frame before stereo->mono transition; collapse stereo width
    widthQ14 = 0;
    msPred[0] = 0;
    msPred[1] = 0;
    stereoQuantPred(msPred, ix, io);
  } else if (state.width_prev_Q14 === 0
    && (8 * totalRateBps < 13 * minMidRateBps || smulwb(fracQ16, state.smth_width_Q14) < 819)) {
    // Code as panned-mono; previous frame already had zero width
    // Scale down and quantize predictors
    msPred[0] = smulbb(state.smth_width_Q14, msPred[0]) >> 14;
    msPred[1] = smulbb(state.smth_width_Q14, msPred[1]) >> 14;
    stereoQuantPred(msPred, ix, io);
    // Collapse stereo width
    widthQ14 = 0;
    msPred[0] = 0;
    msPred[1] = 0;
    midSideRates[0] = totalRateBps;
    midSideRates[1] = 0;
    midOnlyFlag.v = 1;
  } else if (state.width_prev_Q14 !== 0
    && (8 * totalRateBps < 11 * minMidRateBps || smulwb(fracQ16, state.smth_width_Q14) < 328)) {
    // Transition to zero-width stereo
    // Scale down and quantize predictors
    msPred[0] = smulbb(state.smth_width_Q14, msPred[0]) >> 14;
    msPred[1] = smulbb(state.smth_width_Q14, msPred[1]) >> 14;
    stereoQuantPred(msPred, ix, io);
    // Collapse stereo width
    widthQ14 = 0;
    msPred[0] = 0;
    msPred[1] = 0;
  } else if (state.smth_width_Q14 > 15565) {
    // Full-width stereo coding
    stereoQuantPred(msPred, ix, io);
    widthQ14 = 16384;
  } else {
    // Reduced-width stereo coding; scale down and quantize predictors
    msPred[0] = smulbb(state.smth_width_Q14, msPred[0]) >> 14;
    msPred[1] = smulbb(state.smth_width_Q14, msPred[1]) >> 14;
    stereoQuantPred(msPred, ix, io);
    widthQ14 = state.smth_width_Q14;
  }
  // Make sure to keep on encoding until the tapered output has been transmitted
  if (midOnlyFlag.v === 1) {
    state.silent_side_len += frameLength - 8 * fsKHz;
    if (state.silent_side_len < 5 * fsKHz) midOnlyFlag.v = 0;
    else state.silent_side_len = 10000; // Limit to avoid wrapping around
  } else {
    state.silent_side_len = 0;
  }
  if (midOnlyFlag.v === 0 && midSideRates[1] < 1) {
    midSideRates[1] = 1;
    midSideRates[0] = Math.max(1, totalRateBps - midSideRates[1]);
  }
  // Interpolate predictors and subtract prediction from side channel
  let pred0 = -state.pred_prev_Q13[0];
  let pred1 = -state.pred_prev_Q13[1];
  let wQ24 = state.width_prev_Q14 << 10;
  const denomQ16 = ((1 << 16) / (8 * fsKHz)) | 0;
  const delta0 = -rshiftRound(smulbb(msPred[0] - state.pred_prev_Q13[0], denomQ16), 16);
  const delta1 = -rshiftRound(smulbb(msPred[1] - state.pred_prev_Q13[1], denomQ16), 16);
  const deltaw = smulwb(widthQ14 - state.width_prev_Q14, denomQ16) << 10;
  for (let n = 0; n < 8 * fsKHz; n++) {
    pred0 += delta0;
    pred1 += delta1;
    wQ24 = (wQ24 + deltaw) | 0;
    let sum = ((mid[mo + n] + mid[mo + n + 2] + (mid[mo + n + 1] << 1)) | 0) << 9; // Q11
    sum = smlawb(smulwb(wQ24, side[n + 1]), sum, pred0); // Q8
    sum = smlawb(sum, mid[mo + n + 1] << 11, pred1); // Q8
    x2[xo2 + n - 1] = sat16(rshiftRound(sum, 8));
  }
  pred0 = -msPred[0];
  pred1 = -msPred[1];
  wQ24 = widthQ14 << 10;
  for (let n = 8 * fsKHz; n < frameLength; n++) {
    let sum = ((mid[mo + n] + mid[mo + n + 2] + (mid[mo + n + 1] << 1)) | 0) << 9; // Q11
    sum = smlawb(smulwb(wQ24, side[n + 1]), sum, pred0); // Q8
    sum = smlawb(sum, mid[mo + n + 1] << 11, pred1); // Q8
    x2[xo2 + n - 1] = sat16(rshiftRound(sum, 8));
  }
  state.pred_prev_Q13[0] = msPred[0];
  state.pred_prev_Q13[1] = msPred[1];
  state.width_prev_Q14 = widthQ14;
}

/**
 * silk_stereo_encode_pred
 * @param {import('../core/entenc.js').EcEnc} enc
 * @param {Int8Array} ix [2][3] at io
 * @param {number} io
 */
export function stereoEncodePred(enc, ix, io) {
  // Entropy coding
  const n = 5 * ix[io + 2] + ix[io + 3 + 2];
  enc.icdf(n, STEREO_PRED_JOINT_ICDF, 8);
  for (let k = 0; k < 2; k++) {
    enc.icdf(ix[io + k * 3], UNIFORM3_ICDF, 8);
    enc.icdf(ix[io + k * 3 + 1], UNIFORM5_ICDF, 8);
  }
}

/**
 * silk_stereo_encode_mid_only
 * @param {import('../core/entenc.js').EcEnc} enc @param {number} flag
 */
export function stereoEncodeMidOnly(enc, flag) {
  enc.icdf(flag, STEREO_ONLY_CODE_MID_ICDF, 8);
}
