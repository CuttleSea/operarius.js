// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// SILK encoder, the floating-point analysis (silk/float/*.c): pitch analysis
// (find_pitch_lags_FLP.c, pitch_analysis_core_FLP.c), noise shaping analysis
// (noise_shape_analysis_FLP.c, warped_autocorrelation_FLP.c), prediction
// coefficients (find_pred_coefs_FLP.c, find_LPC_FLP.c, find_LTP_FLP.c,
// burg_modified_FLP.c, corrMatrix_FLP.c, LTP_analysis_filter_FLP.c,
// LTP_scale_ctrl_FLP.c, residual_energy_FLP.c), gains (process_gains_FLP.c),
// the signal processing helpers (SigProc_FLP.h, autocorrelation_FLP.c,
// schur_FLP.c, k2a_FLP.c, energy_FLP.c, inner_product_FLP.c with the
// summation order of the reference x86 build's AVX2 version,
// bwexpander_FLP.c, apply_sine_window_FLP.c, scale_vector_FLP.c,
// scale_copy_vector_FLP.c, sort_FLP.c, LPC_analysis_filter_FLP.c) and the
// float/fixed wrappers (wrappers_FLP.c).
// Ported from libopus 1.6.1. Every operation the C code does on 32-bit
// floats is rounded with Math.fround; double operations are left as they are.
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

import { celtPitchXcorr } from '../celt/pitch.js';
import { INT32_MIN, sat16 } from './macros.js';
import { CB_LAGS_STAGE2, CB_LAGS_STAGE2_10_MS, CB_LAGS_STAGE3, CB_LAGS_STAGE3_10_MS, LTPSCALES_TABLE_Q14,
  LTP_VQ_PTRS_Q7, QUANTIZATION_OFFSETS_Q10 } from './tables.js';
import { LAG_RANGE_STAGE3, LAG_RANGE_STAGE3_10_MS, LTP_GAIN_BITS_Q5_PTRS, LTP_VQ_GAIN_PTRS_Q7, LTP_VQ_SIZES,
  NB_CBK_SEARCHS_STAGE3 } from './enc_tables.js';
import { MAX_LPC_ORDER, nlsf2a } from './lpc.js';
import { a2nlsf, gainsQuant, interpolate, processNLSFs, quantLTPGains, resamplerDown2, resamplerDown23,
  TYPE_NO_VOICE_ACTIVITY, TYPE_VOICED, CODE_CONDITIONALLY } from './enc_fixed.js';
import { nsq, nsqDelDec } from './nsq.js';

const f = Math.fround;
const MAX_NB_SUBFR = 4;
const LTP_ORDER = 5;
const MAX_SHAPE_LPC_ORDER = 24;
const MAX_FRAME_LENGTH = 320;
const MAX_FIND_PITCH_LPC_ORDER = 16;
const FIND_PITCH_LPC_WIN_MAX = 24 * 16;
const SHAPE_LPC_WIN_MAX = 15 * 16;
const PE_MAX_NB_SUBFR = 4;
const PE_SUBFR_LENGTH_MS = 5;
const PE_LTP_MEM_LENGTH_MS = 20;
const PE_MAX_FRAME_LENGTH_MS = 40;
const PE_MAX_LAG_MS = 18;
const PE_MIN_LAG_MS = 2;
const PE_MAX_LAG = PE_MAX_LAG_MS * 16;
const PE_D_SRCH_LENGTH = 24;
const PE_NB_STAGE3_LAGS = 5;
const PE_NB_CBKS_STAGE2 = 3;
const PE_NB_CBKS_STAGE2_EXT = 11;
const PE_NB_CBKS_STAGE3_MAX = 34;
const PE_NB_CBKS_STAGE3_10MS = 12;
const PE_NB_CBKS_STAGE2_10MS = 3;
const SILK_PE_MIN_COMPLEX = 0;
const SCRATCH_SIZE = 22;
const F_PI = f(3.1415926536);
const FLT_MAX = 3.4028234663852886e38;

// Tuning constants (float)
const FIND_PITCH_WHITE_NOISE_FRACTION = f(1e-3);
const FIND_PITCH_BANDWIDTH_EXPANSION = f(0.99);
const FIND_LPC_COND_FAC = f(1e-5);
const LTP_CORR_INV_MAX = f(0.03);
const BG_SNR_DECR_dB = f(2.0);
const HARM_SNR_INCR_dB = f(2.0);
const ENERGY_VARIATION_THRESHOLD_QNT_OFFSET = f(0.6);
const SHAPE_WHITE_NOISE_FRACTION = f(3e-5);
const BANDWIDTH_EXPANSION = f(0.94);
const HARMONIC_SHAPING = f(0.3);
const HIGH_RATE_OR_LOW_QUALITY_HARMONIC_SHAPING = f(0.2);
const HP_NOISE_COEF = f(0.25);
const HARM_HP_NOISE_COEF = f(0.35);
const LOW_FREQ_SHAPING = f(4.0);
const LOW_QUALITY_LOW_FREQ_SHAPING_DECR = f(0.5);
const SUBFR_SMTH_COEF = f(0.4);
const LAMBDA_OFFSET = f(1.2);
const LAMBDA_SPEECH_ACT = f(-0.2);
const LAMBDA_DELAYED_DECISIONS = f(-0.05);
const LAMBDA_INPUT_QUALITY = f(-0.1);
const LAMBDA_CODING_QUALITY = f(-0.2);
const LAMBDA_QUANT_OFFSET = f(0.8);
const MAX_PREDICTION_POWER_GAIN = f(1e4);
const MAX_PREDICTION_POWER_GAIN_AFTER_RESET = f(1e2);
const PE_SHORTLAG_BIAS = f(0.2);
const PE_PREVLAG_BIAS = f(0.2);
const PE_FLATCONTOUR_BIAS = f(0.05);

/**
 * float2int: round to nearest, ties to even (cvtss2si); NaN and out of
 * range give INT32_MIN.
 * @param {number} x
 */
export function float2int(x) {
  if (!(x >= -2147483648 && x < 2147483648)) return INT32_MIN;
  let r = Math.floor(x);
  const d = x - r;
  if (d > 0.5 || (d === 0.5 && (r & 1) !== 0)) r += 1;
  return r | 0;
}

/**
 * silk_sigmoid
 * @param {number} x
 */
const sigmoid = (x) => f(1.0 / (1.0 + Math.exp(-x)));

/**
 * silk_log2
 * @param {number} x
 */
const log2f = (x) => f(3.32192809488736 * Math.log10(x));

/**
 * silk_energy_FLP
 * @param {Float32Array} d @param {number} o @param {number} n
 */
export function energyFLP(d, o, n) {
  let result = 0.0;
  let i;
  for (i = 0; i < n - 3; i += 4) {
    const a = d[o + i];
    const b = d[o + i + 1];
    const c = d[o + i + 2];
    const e = d[o + i + 3];
    result += a * a + b * b + c * c + e * e;
  }
  for (; i < n; i++) result += d[o + i] * d[o + i];
  return result;
}

/**
 * silk_inner_product_FLP (AVX2 summation order)
 * @param {Float32Array} a @param {number} ao
 * @param {Float32Array} b @param {number} bo
 * @param {number} n
 */
export function innerProductFLP(a, ao, b, bo, n) {
  let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
  let c0 = 0, c1 = 0, c2 = 0, c3 = 0;
  let i;
  for (i = 0; i < n - 7; i += 8) {
    a0 += a[ao + i] * b[bo + i];
    a1 += a[ao + i + 1] * b[bo + i + 1];
    a2 += a[ao + i + 2] * b[bo + i + 2];
    a3 += a[ao + i + 3] * b[bo + i + 3];
    c0 += a[ao + i + 4] * b[bo + i + 4];
    c1 += a[ao + i + 5] * b[bo + i + 5];
    c2 += a[ao + i + 6] * b[bo + i + 6];
    c3 += a[ao + i + 7] * b[bo + i + 7];
  }
  for (; i < n - 3; i += 4) {
    a0 += a[ao + i] * b[bo + i];
    a1 += a[ao + i + 1] * b[bo + i + 1];
    a2 += a[ao + i + 2] * b[bo + i + 2];
    a3 += a[ao + i + 3] * b[bo + i + 3];
  }
  a0 += c0;
  a1 += c1;
  a2 += c2;
  a3 += c3;
  let result = (a0 + a2) + (a1 + a3);
  for (; i < n; i++) result += a[ao + i] * b[bo + i];
  return result;
}

/**
 * silk_autocorrelation_FLP
 * @param {Float32Array} res @param {Float32Array} x @param {number} xo
 * @param {number} n @param {number} count
 */
function autocorrelationFLP(res, x, xo, n, count) {
  if (count > n) count = n;
  for (let i = 0; i < count; i++) res[i] = f(innerProductFLP(x, xo, x, xo + i, n - i));
}

const schurC0 = new Float64Array(MAX_SHAPE_LPC_ORDER + 1);
const schurC1 = new Float64Array(MAX_SHAPE_LPC_ORDER + 1);

/**
 * silk_schur_FLP: reflection coefficients; returns the residual energy
 * @param {Float32Array} rc out @param {Float32Array} ac @param {number} order
 */
function schurFLP(rc, ac, order) {
  const C0 = schurC0;
  const C1 = schurC1;
  // Copy correlations
  for (let k = 0; k <= order; k++) C0[k] = C1[k] = ac[k];
  for (let k = 0; k < order; k++) {
    // Get reflection coefficient
    const rcTmp = -C0[k + 1] / (C1[0] > f(1e-9) ? C1[0] : f(1e-9));
    // Save the output
    rc[k] = f(rcTmp);
    // Update correlations
    for (let n = 0; n < order - k; n++) {
      const t1 = C0[n + k + 1];
      const t2 = C1[n];
      C0[n + k + 1] = t1 + t2 * rcTmp;
      C1[n] = t2 + t1 * rcTmp;
    }
  }
  // Return residual energy
  return f(C1[0]);
}

/**
 * silk_k2a_FLP: step-up function, converts reflection coefficients to prediction coefficients
 * @param {Float32Array} A @param {number} ao @param {Float32Array} rc @param {number} order
 */
function k2aFLP(A, ao, rc, order) {
  for (let k = 0; k < order; k++) {
    const rck = rc[k];
    for (let n = 0; n < (k + 1) >> 1; n++) {
      const t1 = A[ao + n];
      const t2 = A[ao + k - n - 1];
      A[ao + n] = f(t1 + f(t2 * rck));
      A[ao + k - n - 1] = f(t2 + f(t1 * rck));
    }
    A[ao + k] = -rck;
  }
}

/**
 * silk_bwexpander_FLP
 * @param {Float32Array} ar @param {number} ao @param {number} d @param {number} chirp (float)
 */
function bwexpanderFLP(ar, ao, d, chirp) {
  let cfac = chirp;
  for (let i = 0; i < d - 1; i++) {
    ar[ao + i] = f(ar[ao + i] * cfac);
    cfac = f(cfac * chirp);
  }
  ar[ao + d - 1] = f(ar[ao + d - 1] * cfac);
}

/**
 * silk_apply_sine_window_FLP
 * @param {Float32Array} out @param {number} oo
 * @param {Float32Array} x @param {number} xo
 * @param {number} winType 1: sine window from 0 to pi/2, 2: from pi/2 to pi
 * @param {number} length a multiple of 4
 */
function applySineWindowFLP(out, oo, x, xo, winType, length) {
  const freq = f(F_PI / (length + 1));
  // Approximation of 2 * cos(f)
  const c = f(2.0 - f(freq * freq));
  let S0;
  let S1;
  // Initialize state
  if (winType < 2) {
    // Start from 0
    S0 = 0;
    // Approximation of sin(f)
    S1 = freq;
  } else {
    // Start from 1
    S0 = 1;
    // Approximation of cos(f)
    S1 = f(0.5 * c);
  }
  // Uses the recursive equation:   sin(n*f) = 2 * cos(f) * sin((n-1)*f) - sin((n-2)*f)
  // 4 samples at a time
  for (let k = 0; k < length; k += 4) {
    out[oo + k] = f(f(x[xo + k] * 0.5) * f(S0 + S1));
    out[oo + k + 1] = f(x[xo + k + 1] * S1);
    S0 = f(f(c * S1) - S0);
    out[oo + k + 2] = f(f(x[xo + k + 2] * 0.5) * f(S1 + S0));
    out[oo + k + 3] = f(x[xo + k + 3] * S0);
    S1 = f(f(c * S0) - S1);
  }
}

/**
 * silk_LPC_analysis_filter_FLP
 * @param {Float32Array} r out @param {number} ro
 * @param {Float32Array} pred @param {number} po
 * @param {Float32Array} s @param {number} so
 * @param {number} length @param {number} order 6, 8, 10, 12 or 16
 */
function lpcAnalysisFilterFLP(r, ro, pred, po, s, so, length, order) {
  for (let ix = order; ix < length; ix++) {
    const p = so + ix - 1;
    let lpcPred = f(s[p] * pred[po]);
    for (let j = 1; j < order; j++) lpcPred = f(lpcPred + f(s[p - j] * pred[po + j]));
    r[ro + ix] = f(s[p + 1] - lpcPred);
  }
  r.fill(0, ro, ro + order);
}

/**
 * silk_insertion_sort_decreasing_FLP
 * @param {Float32Array} a @param {number} ao
 * @param {Int32Array} idx @param {number} L @param {number} K
 */
function insertionSortDecreasingFLP(a, ao, idx, L, K) {
  for (let i = 0; i < K; i++) idx[i] = i;
  for (let i = 1; i < K; i++) {
    const value = a[ao + i];
    let j;
    for (j = i - 1; j >= 0 && value > a[ao + j]; j--) {
      a[ao + j + 1] = a[ao + j];
      idx[j + 1] = idx[j];
    }
    a[ao + j + 1] = value;
    idx[j + 1] = i;
  }
  for (let i = K; i < L; i++) {
    const value = a[ao + i];
    if (value > a[ao + K - 1]) {
      let j;
      for (j = K - 2; j >= 0 && value > a[ao + j]; j--) {
        a[ao + j + 1] = a[ao + j];
        idx[j + 1] = idx[j];
      }
      a[ao + j + 1] = value;
      idx[j + 1] = i;
    }
  }
}

// ---------------------------------------------------------------------------
// Pitch analysis

const fpWsig = new Float32Array(FIND_PITCH_LPC_WIN_MAX);
const fpAutoCorr = new Float32Array(MAX_FIND_PITCH_LPC_ORDER + 1);
const fpRefl = new Float32Array(MAX_FIND_PITCH_LPC_ORDER);
const fpA = new Float32Array(MAX_FIND_PITCH_LPC_ORDER);

/**
 * silk_find_pitch_lags_FLP
 * @param {any} ps the channel state @param {any} ctrl the frame control
 * @param {Float32Array} res out (residual) @param {Float32Array} x @param {number} xo x[ 0 ] (ltp_mem_length samples of history before)
 */
export function findPitchLagsFLP(ps, ctrl, res, x, xo) {
  // Set up buffer lengths etc based on Fs_kHz
  const bufLen = ps.la_pitch + ps.frame_length + ps.ltp_mem_length;
  // Safety check
  const xBuf = xo - ps.ltp_mem_length;
  // Estimate LPC AR coeficients
  // Calculate windowed signal
  // First LA_LTP samples
  let xp = xBuf + bufLen - ps.pitch_LPC_win_length;
  let w = 0;
  applySineWindowFLP(fpWsig, w, x, xp, 1, ps.la_pitch);
  // Middle non-windowed samples
  w += ps.la_pitch;
  xp += ps.la_pitch;
  const mid = ps.pitch_LPC_win_length - (ps.la_pitch << 1);
  fpWsig.set(x.subarray(xp, xp + mid), w);
  // Last LA_LTP samples
  w += mid;
  xp += mid;
  applySineWindowFLP(fpWsig, w, x, xp, 2, ps.la_pitch);
  // Calculate autocorrelation sequence
  autocorrelationFLP(fpAutoCorr, fpWsig, 0, ps.pitch_LPC_win_length, ps.pitchEstimationLPCOrder + 1);
  // Add white noise, as a fraction of the energy
  fpAutoCorr[0] = f(fpAutoCorr[0] + f(f(fpAutoCorr[0] * FIND_PITCH_WHITE_NOISE_FRACTION) + 1));
  // Calculate the reflection coefficients using Schur
  const resNrg = schurFLP(fpRefl, fpAutoCorr, ps.pitchEstimationLPCOrder);
  // Prediction gain
  ctrl.predGain = f(fpAutoCorr[0] / (resNrg > 1 ? resNrg : 1));
  // Convert reflection coefficients to prediction coefficients
  fpA.fill(0);
  k2aFLP(fpA, 0, fpRefl, ps.pitchEstimationLPCOrder);
  // Bandwidth expansion
  bwexpanderFLP(fpA, 0, ps.pitchEstimationLPCOrder, FIND_PITCH_BANDWIDTH_EXPANSION);
  // LPC analysis filtering
  lpcAnalysisFilterFLP(res, 0, fpA, 0, x, xBuf, bufLen, ps.pitchEstimationLPCOrder);
  if (ps.indices.signalType !== TYPE_NO_VOICE_ACTIVITY && ps.first_frame_after_reset === 0) {
    // Threshold for pitch estimator
    let thrhld = f(0.6);
    thrhld = f(thrhld - f(f(0.004) * ps.pitchEstimationLPCOrder));
    thrhld = f(thrhld - f(f(f(0.1) * ps.speech_activity_Q8) * f(1 / 256)));
    thrhld = f(thrhld - f(f(0.15) * (ps.prevSignalType >> 1)));
    thrhld = f(thrhld - f(f(f(0.1) * ps.input_tilt_Q15) * f(1 / 32768)));
    // Call Pitch estimator
    if (pitchAnalysisCoreFLP(res, ctrl.pitchL, ps, ps.prevLag, f(ps.pitchEstimationThreshold_Q16 / 65536), thrhld,
      ps.fs_kHz, ps.pitchEstimationComplexity, ps.nb_subfr) === 0) {
      ps.indices.signalType = TYPE_VOICED;
    } else {
      ps.indices.signalType = 1; // TYPE_UNVOICED
    }
  } else {
    ctrl.pitchL.fill(0);
    ps.indices.lagIndex = 0;
    ps.indices.contourIndex = 0;
    ps.LTPCorr = 0;
  }
}

const pa8k = new Float32Array(PE_MAX_FRAME_LENGTH_MS * 8);
const pa4k = new Float32Array(PE_MAX_FRAME_LENGTH_MS * 4);
const pa8fix = new Int16Array(PE_MAX_FRAME_LENGTH_MS * 8);
const pa4fix = new Int16Array(PE_MAX_FRAME_LENGTH_MS * 4);
const paFix = new Int16Array(PE_MAX_FRAME_LENGTH_MS * 16);
const paFilt = new Int32Array(6);
const C_STRIDE = (PE_MAX_LAG >> 1) + 5;
const paC = new Float32Array(PE_MAX_NB_SUBFR * C_STRIDE);
const paXcorr = new Float32Array(PE_MAX_LAG_MS * 4 - PE_MIN_LAG_MS * 4 + 1);
const paCC = new Float32Array(PE_NB_CBKS_STAGE2_EXT);
const paDsrch = new Int32Array(PE_D_SRCH_LENGTH);
const paDcomp = new Int16Array(C_STRIDE);
const ST3 = PE_NB_CBKS_STAGE3_MAX * PE_NB_STAGE3_LAGS;
const paEnergiesSt3 = new Float32Array(PE_MAX_NB_SUBFR * ST3);
const paCrossSt3 = new Float32Array(PE_MAX_NB_SUBFR * ST3);
const paScratch = new Float32Array(SCRATCH_SIZE);
const paXcorrSt3 = new Float32Array(SCRATCH_SIZE);

/**
 * silk_pitch_analysis_core_FLP
 * @returns {number} 0: voiced, 1: unvoiced
 * @param {Float32Array} frame signal of PE_FRAME_LENGTH_MS * Fs_kHz samples
 * @param {Int32Array} pitchOut out
 * @param {any} ps (indices.lagIndex, indices.contourIndex, LTPCorr in/out)
 * @param {number} prevLag @param {number} thres1 @param {number} thres2
 * @param {number} fsKHz @param {number} complexity @param {number} nbSubfr
 */
function pitchAnalysisCoreFLP(frame, pitchOut, ps, prevLag, thres1, thres2, fsKHz, complexity, nbSubfr) {
  const C = paC;
  // Set up frame lengths max / min lag for the sampling frequency
  const frameLength = (PE_LTP_MEM_LENGTH_MS + nbSubfr * PE_SUBFR_LENGTH_MS) * fsKHz;
  const frameLength4kHz = (PE_LTP_MEM_LENGTH_MS + nbSubfr * PE_SUBFR_LENGTH_MS) * 4;
  const frameLength8kHz = (PE_LTP_MEM_LENGTH_MS + nbSubfr * PE_SUBFR_LENGTH_MS) * 8;
  const sfLength = PE_SUBFR_LENGTH_MS * fsKHz;
  const sfLength4kHz = PE_SUBFR_LENGTH_MS * 4;
  const sfLength8kHz = PE_SUBFR_LENGTH_MS * 8;
  const minLag = PE_MIN_LAG_MS * fsKHz;
  const minLag4kHz = PE_MIN_LAG_MS * 4;
  const minLag8kHz = PE_MIN_LAG_MS * 8;
  const maxLag = PE_MAX_LAG_MS * fsKHz - 1;
  const maxLag4kHz = PE_MAX_LAG_MS * 4;
  const maxLag8kHz = PE_MAX_LAG_MS * 8 - 1;
  // Resample from input sampled at Fs_kHz to 8 kHz
  if (fsKHz === 16) {
    // Resample to 16 -> 8 khz
    for (let k = frameLength - 1; k >= 0; k--) paFix[k] = sat16(float2int(frame[k]));
    paFilt[0] = 0;
    paFilt[1] = 0;
    resamplerDown2(paFilt, pa8fix, paFix, frameLength);
    for (let k = frameLength8kHz - 1; k >= 0; k--) pa8k[k] = pa8fix[k];
  } else if (fsKHz === 12) {
    // Resample to 12 -> 8 khz
    for (let k = frameLength - 1; k >= 0; k--) paFix[k] = sat16(float2int(frame[k]));
    paFilt.fill(0);
    resamplerDown23(paFilt, pa8fix, paFix, frameLength);
    for (let k = frameLength8kHz - 1; k >= 0; k--) pa8k[k] = pa8fix[k];
  } else {
    for (let k = frameLength8kHz - 1; k >= 0; k--) pa8fix[k] = sat16(float2int(frame[k]));
  }
  // Decimate again to 4 kHz
  paFilt[0] = 0;
  paFilt[1] = 0;
  resamplerDown2(paFilt, pa4fix, pa8fix, frameLength8kHz);
  for (let k = frameLength4kHz - 1; k >= 0; k--) pa4k[k] = pa4fix[k];
  // Low-pass filter
  for (let i = frameLength4kHz - 1; i > 0; i--) {
    const s = pa4k[i] + pa4k[i - 1];
    pa4k[i] = s > 32767 ? 32767 : s < -32768 ? -32768 : s;
  }
  // FIRST STAGE, operating in 4 khz
  C.fill(0, 0, nbSubfr * C_STRIDE);
  let target = sfLength4kHz << 2;
  for (let k = 0; k < nbSubfr >> 1; k++) {
    let basis = target - minLag4kHz;
    // Calculate first vector products before loop
    celtPitchXcorr(pa4k, target, pa4k, target - maxLag4kHz, paXcorr, 0, sfLength8kHz, maxLag4kHz - minLag4kHz + 1);
    let crossCorr = paXcorr[maxLag4kHz - minLag4kHz];
    let normalizer = energyFLP(pa4k, target, sfLength8kHz) + energyFLP(pa4k, basis, sfLength8kHz)
      + f(sfLength8kHz * 4000);
    C[minLag4kHz] = f(C[minLag4kHz] + f(2 * crossCorr / normalizer));
    // From now on normalizer is computed recursively
    for (let d = minLag4kHz + 1; d <= maxLag4kHz; d++) {
      basis--;
      crossCorr = paXcorr[maxLag4kHz - d];
      // Add contribution of new sample and remove contribution from oldest sample
      normalizer += pa4k[basis] * pa4k[basis] - pa4k[basis + sfLength8kHz] * pa4k[basis + sfLength8kHz];
      C[d] = f(C[d] + f(2 * crossCorr / normalizer));
    }
    // Update target pointer
    target += sfLength8kHz;
  }
  // Apply short-lag bias
  for (let i = maxLag4kHz; i >= minLag4kHz; i--) C[i] = f(C[i] - f(f(C[i] * i) / 4096));
  // Sort
  let lengthDsrch = 4 + 2 * complexity;
  insertionSortDecreasingFLP(C, minLag4kHz, paDsrch, maxLag4kHz - minLag4kHz + 1, lengthDsrch);
  // Escape if correlation is very low already here
  const Cmax = C[minLag4kHz];
  if (Cmax < f(0.2)) {
    pitchOut.fill(0, 0, nbSubfr);
    ps.LTPCorr = 0;
    ps.indices.lagIndex = 0;
    ps.indices.contourIndex = 0;
    return 1;
  }
  const threshold = f(thres1 * Cmax);
  for (let i = 0; i < lengthDsrch; i++) {
    // Convert to 8 kHz indices for the sorted correlation that exceeds the threshold
    if (C[minLag4kHz + i] > threshold) {
      paDsrch[i] = (paDsrch[i] + minLag4kHz) << 1;
    } else {
      lengthDsrch = i;
      break;
    }
  }
  const dComp = paDcomp;
  for (let i = minLag8kHz - 5; i < maxLag8kHz + 5; i++) dComp[i] = 0;
  for (let i = 0; i < lengthDsrch; i++) dComp[paDsrch[i]] = 1;
  // Convolution
  for (let i = maxLag8kHz + 3; i >= minLag8kHz; i--) dComp[i] += dComp[i - 1] + dComp[i - 2];
  lengthDsrch = 0;
  for (let i = minLag8kHz; i < maxLag8kHz + 1; i++) {
    if (dComp[i + 1] > 0) {
      paDsrch[lengthDsrch] = i;
      lengthDsrch++;
    }
  }
  // Convolution
  for (let i = maxLag8kHz + 3; i >= minLag8kHz; i--) dComp[i] += dComp[i - 1] + dComp[i - 2] + dComp[i - 3];
  let lengthDcomp = 0;
  for (let i = minLag8kHz; i < maxLag8kHz + 4; i++) {
    if (dComp[i] > 0) {
      dComp[lengthDcomp] = i - 2;
      lengthDcomp++;
    }
  }
  // SECOND STAGE, operating at 8 kHz, on lag sections with high correlation
  // Find energy of each subframe projected onto its history, for a range of delays
  C.fill(0);
  const src = fsKHz === 8 ? frame : pa8k;
  target = PE_LTP_MEM_LENGTH_MS * 8;
  for (let k = 0; k < nbSubfr; k++) {
    const energyTmp = energyFLP(src, target, sfLength8kHz) + 1.0;
    for (let j = 0; j < lengthDcomp; j++) {
      const d = dComp[j];
      const basis = target - d;
      const crossCorr = innerProductFLP(src, basis, src, target, sfLength8kHz);
      if (crossCorr > 0) {
        const energy = energyFLP(src, basis, sfLength8kHz);
        C[k * C_STRIDE + d] = f(2 * crossCorr / (energy + energyTmp));
      } else {
        C[k * C_STRIDE + d] = 0;
      }
    }
    target += sfLength8kHz;
  }
  // search over lag range and lags codebook
  // scale factor for lag codebook, as a function of center lag
  let CCmax = 0; // This value doesn't matter
  let CCmaxB = f(-1000);
  let CBimax = 0; // To avoid returning undefined lag values
  let lag = -1; // To check if lag with strong enough correlation has been found
  let prevLagLog2;
  if (prevLag > 0) {
    if (fsKHz === 12) prevLag = ((prevLag << 1) / 3) | 0;
    else if (fsKHz === 16) prevLag >>= 1;
    prevLagLog2 = log2f(f(prevLag));
  } else {
    prevLagLog2 = 0;
  }
  // If input is 8 khz use a larger codebook here because it is last stage
  let cbkSize;
  let lagCB;
  let nbCbkSearch;
  if (nbSubfr === PE_MAX_NB_SUBFR) {
    cbkSize = PE_NB_CBKS_STAGE2_EXT;
    lagCB = CB_LAGS_STAGE2;
    if (fsKHz === 8 && complexity > SILK_PE_MIN_COMPLEX) {
      // If input is 8 khz use a larger codebook here because it is last stage
      nbCbkSearch = PE_NB_CBKS_STAGE2_EXT;
    } else {
      nbCbkSearch = PE_NB_CBKS_STAGE2;
    }
  } else {
    cbkSize = PE_NB_CBKS_STAGE2_10MS;
    lagCB = CB_LAGS_STAGE2_10_MS;
    nbCbkSearch = PE_NB_CBKS_STAGE2_10MS;
  }
  for (let k = 0; k < lengthDsrch; k++) {
    const d = paDsrch[k];
    for (let j = 0; j < nbCbkSearch; j++) {
      paCC[j] = 0;
      for (let i = 0; i < nbSubfr; i++) {
        // Try all codebooks
        paCC[j] = f(paCC[j] + C[i * C_STRIDE + d + lagCB[i * cbkSize + j]]);
      }
    }
    // Find best codebook
    let CCmaxNew = f(-1000);
    let CBimaxNew = 0;
    for (let i = 0; i < nbCbkSearch; i++) {
      if (paCC[i] > CCmaxNew) {
        CCmaxNew = paCC[i];
        CBimaxNew = i;
      }
    }
    // Bias towards shorter lags
    const lagLog2 = log2f(f(d));
    let CCmaxNewB = f(CCmaxNew - f(f(PE_SHORTLAG_BIAS * nbSubfr) * lagLog2));
    // Bias towards previous lag
    if (prevLag > 0) {
      let delta = f(lagLog2 - prevLagLog2);
      delta = f(delta * delta);
      CCmaxNewB = f(CCmaxNewB - f(f(f(f(PE_PREVLAG_BIAS * nbSubfr) * ps.LTPCorr) * delta) / f(delta + f(0.5))));
    }
    if (CCmaxNewB > CCmaxB // Find maximum biased correlation
      && CCmaxNew > f(nbSubfr * thres2)) { // Correlation needs to be high enough to be voiced
      CCmaxB = CCmaxNewB;
      CCmax = CCmaxNew;
      lag = d;
      CBimax = CBimaxNew;
    }
  }
  if (lag === -1) {
    // No suitable candidate found
    pitchOut.fill(0, 0, PE_MAX_NB_SUBFR);
    ps.LTPCorr = 0;
    ps.indices.lagIndex = 0;
    ps.indices.contourIndex = 0;
    return 1;
  }
  // Output normalized correlation
  ps.LTPCorr = f(CCmax / nbSubfr);
  if (fsKHz > 8) {
    // Search in original signal
    // Compensate for decimation
    if (fsKHz === 12) lag = ((lag * 3) >> 1) + ((lag * 3) & 1);
    else lag <<= 1; // Fs_kHz == 16
    lag = Math.min(Math.max(lag, minLag), maxLag);
    const startLag = Math.max(lag - 2, minLag);
    const endLag = Math.min(lag + 2, maxLag);
    let lagNew = lag; // to avoid undefined lag
    CBimax = 0; // to avoid undefined lag
    CCmax = f(-1000);
    // Calculate the correlations and energies needed in stage 3
    calcCorrSt3(paCrossSt3, frame, startLag, sfLength, nbSubfr, complexity);
    calcEnergySt3(paEnergiesSt3, frame, startLag, sfLength, nbSubfr, complexity);
    let lagCounter = 0;
    const contourBias = f(PE_FLATCONTOUR_BIAS / lag);
    // Set up cbk parameters according to complexity setting and frame length
    if (nbSubfr === PE_MAX_NB_SUBFR) {
      nbCbkSearch = NB_CBK_SEARCHS_STAGE3[complexity];
      cbkSize = PE_NB_CBKS_STAGE3_MAX;
      lagCB = CB_LAGS_STAGE3;
    } else {
      nbCbkSearch = PE_NB_CBKS_STAGE3_10MS;
      cbkSize = PE_NB_CBKS_STAGE3_10MS;
      lagCB = CB_LAGS_STAGE3_10_MS;
    }
    target = PE_LTP_MEM_LENGTH_MS * fsKHz;
    const energyTmp = energyFLP(frame, target, nbSubfr * sfLength) + 1.0;
    for (let d = startLag; d <= endLag; d++) {
      for (let j = 0; j < nbCbkSearch; j++) {
        let crossCorr = 0.0;
        let energy = energyTmp;
        for (let k = 0; k < nbSubfr; k++) {
          crossCorr += paCrossSt3[k * ST3 + j * PE_NB_STAGE3_LAGS + lagCounter];
          energy += paEnergiesSt3[k * ST3 + j * PE_NB_STAGE3_LAGS + lagCounter];
        }
        let CCmaxNew;
        if (crossCorr > 0.0) {
          CCmaxNew = f(2 * crossCorr / energy);
          // Reduce depending on flatness of contour
          CCmaxNew = f(CCmaxNew * f(1 - f(contourBias * j)));
        } else {
          CCmaxNew = 0;
        }
        if (CCmaxNew > CCmax && d + CB_LAGS_STAGE3[j] <= maxLag) {
          CCmax = CCmaxNew;
          lagNew = d;
          CBimax = j;
        }
      }
      lagCounter++;
    }
    for (let k = 0; k < nbSubfr; k++) {
      pitchOut[k] = lagNew + lagCB[k * cbkSize + CBimax];
      pitchOut[k] = Math.min(Math.max(pitchOut[k], minLag), PE_MAX_LAG_MS * fsKHz);
    }
    ps.indices.lagIndex = lagNew - minLag;
    ps.indices.contourIndex = CBimax;
  } else {
    // Fs_kHz == 8
    // Save Lags
    for (let k = 0; k < nbSubfr; k++) {
      pitchOut[k] = lag + lagCB[k * cbkSize + CBimax];
      pitchOut[k] = Math.min(Math.max(pitchOut[k], minLag8kHz), PE_MAX_LAG_MS * 8);
    }
    ps.indices.lagIndex = lag - minLag8kHz;
    ps.indices.contourIndex = CBimax;
  }
  // return as voiced
  return 0;
}

/**
 * silk_P_Ana_calc_corr_st3
 * @param {Float32Array} out [nb_subfr][cbks][5]
 * @param {Float32Array} frame @param {number} startLag @param {number} sfLength
 * @param {number} nbSubfr @param {number} complexity
 */
function calcCorrSt3(out, frame, startLag, sfLength, nbSubfr, complexity) {
  let range;
  let ro;
  let lagCB;
  let nbCbkSearch;
  let cbkSize;
  if (nbSubfr === PE_MAX_NB_SUBFR) {
    range = LAG_RANGE_STAGE3;
    ro = complexity * PE_MAX_NB_SUBFR * 2;
    lagCB = CB_LAGS_STAGE3;
    nbCbkSearch = NB_CBK_SEARCHS_STAGE3[complexity];
    cbkSize = PE_NB_CBKS_STAGE3_MAX;
  } else {
    range = LAG_RANGE_STAGE3_10_MS;
    ro = 0;
    lagCB = CB_LAGS_STAGE3_10_MS;
    nbCbkSearch = PE_NB_CBKS_STAGE3_10MS;
    cbkSize = PE_NB_CBKS_STAGE3_10MS;
  }
  let target = sfLength << 2; // Pointer to middle of frame
  for (let k = 0; k < nbSubfr; k++) {
    let lagCounter = 0;
    // Calculate the correlations for each subframe
    const lagLow = range[ro + k * 2];
    const lagHigh = range[ro + k * 2 + 1];
    celtPitchXcorr(frame, target, frame, target - startLag - lagHigh, paXcorrSt3, 0, sfLength, lagHigh - lagLow + 1);
    for (let j = lagLow; j <= lagHigh; j++) {
      paScratch[lagCounter] = paXcorrSt3[lagHigh - j];
      lagCounter++;
    }
    const delta = range[ro + k * 2];
    for (let i = 0; i < nbCbkSearch; i++) {
      // Fill out the 3 dim array that stores the correlations for each code_book vector for each start lag
      const idx = lagCB[k * cbkSize + i] - delta;
      for (let j = 0; j < PE_NB_STAGE3_LAGS; j++) out[k * ST3 + i * PE_NB_STAGE3_LAGS + j] = paScratch[idx + j];
    }
    target += sfLength;
  }
}

/**
 * silk_P_Ana_calc_energy_st3
 * @param {Float32Array} out [nb_subfr][cbks][5]
 * @param {Float32Array} frame @param {number} startLag @param {number} sfLength
 * @param {number} nbSubfr @param {number} complexity
 */
function calcEnergySt3(out, frame, startLag, sfLength, nbSubfr, complexity) {
  let range;
  let ro;
  let lagCB;
  let nbCbkSearch;
  let cbkSize;
  if (nbSubfr === PE_MAX_NB_SUBFR) {
    range = LAG_RANGE_STAGE3;
    ro = complexity * PE_MAX_NB_SUBFR * 2;
    lagCB = CB_LAGS_STAGE3;
    nbCbkSearch = NB_CBK_SEARCHS_STAGE3[complexity];
    cbkSize = PE_NB_CBKS_STAGE3_MAX;
  } else {
    range = LAG_RANGE_STAGE3_10_MS;
    ro = 0;
    lagCB = CB_LAGS_STAGE3_10_MS;
    nbCbkSearch = PE_NB_CBKS_STAGE3_10MS;
    cbkSize = PE_NB_CBKS_STAGE3_10MS;
  }
  let target = sfLength << 2;
  for (let k = 0; k < nbSubfr; k++) {
    let lagCounter = 0;
    // Calculate the energy for first lag
    const basis = target - (startLag + range[ro + k * 2]);
    let energy = energyFLP(frame, basis, sfLength) + 1e-3;
    paScratch[lagCounter] = f(energy);
    lagCounter++;
    const lagDiff = range[ro + k * 2 + 1] - range[ro + k * 2] + 1;
    for (let i = 1; i < lagDiff; i++) {
      // remove part outside new window
      energy -= frame[basis + sfLength - i] * frame[basis + sfLength - i];
      // add part that comes into window
      energy += frame[basis - i] * frame[basis - i];
      paScratch[lagCounter] = f(energy);
      lagCounter++;
    }
    const delta = range[ro + k * 2];
    for (let i = 0; i < nbCbkSearch; i++) {
      // Fill out the 3 dim array that stores the correlations for each code_book vector for each start lag
      const idx = lagCB[k * cbkSize + i] - delta;
      for (let j = 0; j < PE_NB_STAGE3_LAGS; j++) out[k * ST3 + i * PE_NB_STAGE3_LAGS + j] = paScratch[idx + j];
    }
    target += sfLength;
  }
}

// ---------------------------------------------------------------------------
// Noise shaping analysis

/**
 * warped_gain
 * @param {Float32Array} coefs @param {number} co @param {number} lambda @param {number} order
 */
function warpedGain(coefs, co, lambda, order) {
  lambda = -lambda;
  let gain = coefs[co + order - 1];
  for (let i = order - 2; i >= 0; i--) gain = f(f(lambda * gain) + coefs[co + i]);
  return f(1 / f(1 - f(lambda * gain)));
}

/**
 * warped_true2monic_coefs: convert warped filter coefficients to monic pseudo-warped coefficients and limit
 * maximum amplitude of monic warped coefficients by using bandwidth expansion on the true warped coefficients
 * @param {Float32Array} coefs @param {number} co @param {number} lambda @param {number} limit @param {number} order
 */
function warpedTrue2MonicCoefs(coefs, co, lambda, limit, order) {
  let ind = 0;
  // Convert to monic coefficients
  for (let i = order - 1; i > 0; i--) coefs[co + i - 1] = f(coefs[co + i - 1] - f(lambda * coefs[co + i]));
  let gain = f(f(1 - f(lambda * lambda)) / f(1 + f(lambda * coefs[co])));
  for (let i = 0; i < order; i++) coefs[co + i] = f(coefs[co + i] * gain);
  // Limit
  for (let iter = 0; iter < 10; iter++) {
    // Find maximum absolute value
    let maxabs = -1;
    for (let i = 0; i < order; i++) {
      const tmp = Math.abs(coefs[co + i]);
      if (tmp > maxabs) {
        maxabs = tmp;
        ind = i;
      }
    }
    if (maxabs <= limit) {
      // Coefficients are within range - done
      return;
    }
    // Convert back to true warped coefficients
    for (let i = 1; i < order; i++) coefs[co + i - 1] = f(coefs[co + i - 1] + f(lambda * coefs[co + i]));
    gain = f(1 / gain);
    for (let i = 0; i < order; i++) coefs[co + i] = f(coefs[co + i] * gain);
    // Apply bandwidth expansion
    const chirp = f(f(0.99) - f(f(f(f(0.8) + f(f(0.1) * iter)) * f(maxabs - limit)) / f(maxabs * (ind + 1))));
    bwexpanderFLP(coefs, co, order, chirp);
    // Convert to monic warped coefficients
    for (let i = order - 1; i > 0; i--) coefs[co + i - 1] = f(coefs[co + i - 1] - f(lambda * coefs[co + i]));
    gain = f(f(1 - f(lambda * lambda)) / f(1 + f(lambda * coefs[co])));
    for (let i = 0; i < order; i++) coefs[co + i] = f(coefs[co + i] * gain);
  }
}

/**
 * limit_coefs
 * @param {Float32Array} coefs @param {number} co @param {number} limit @param {number} order
 */
function limitCoefs(coefs, co, limit, order) {
  let ind = 0;
  for (let iter = 0; iter < 10; iter++) {
    // Find maximum absolute value
    let maxabs = -1;
    for (let i = 0; i < order; i++) {
      const tmp = Math.abs(coefs[co + i]);
      if (tmp > maxabs) {
        maxabs = tmp;
        ind = i;
      }
    }
    if (maxabs <= limit) {
      // Coefficients are within range - done
      return;
    }
    // Apply bandwidth expansion
    const chirp = f(f(0.99) - f(f(f(f(0.8) + f(f(0.1) * iter)) * f(maxabs - limit)) / f(maxabs * (ind + 1))));
    bwexpanderFLP(coefs, co, order, chirp);
  }
}

const wacState = new Float64Array(MAX_SHAPE_LPC_ORDER + 1);
const wacC = new Float64Array(MAX_SHAPE_LPC_ORDER + 1);

/**
 * silk_warped_autocorrelation_FLP
 * @param {Float32Array} corr out [order + 1] @param {Float32Array} input
 * @param {number} warping @param {number} length @param {number} order
 */
function warpedAutocorrelationFLP(corr, input, warping, length, order) {
  const state = wacState;
  const C = wacC;
  state.fill(0);
  C.fill(0);
  // Loop over samples
  for (let n = 0; n < length; n++) {
    let tmp1 = input[n];
    // Loop over allpass sections
    for (let i = 0; i < order; i += 2) {
      // Output of allpass section
      // We voluntarily use two multiples instead of factoring the expression to
      // reduce the length of the dependency chain (tmp1->tmp2->tmp1... ).
      const tmp2 = state[i] + warping * state[i + 1] - warping * tmp1;
      state[i] = tmp1;
      C[i] += state[0] * tmp1;
      // Output of allpass section
      tmp1 = state[i + 1] + warping * state[i + 2] - warping * tmp2;
      state[i + 1] = tmp2;
      C[i + 1] += state[0] * tmp2;
    }
    state[order] = tmp1;
    C[order] += state[0] * tmp1;
  }
  // Copy correlations in silk_float output format
  for (let i = 0; i < order + 1; i++) corr[i] = f(C[i]);
}

const nsXwin = new Float32Array(SHAPE_LPC_WIN_MAX);
const nsAutoCorr = new Float32Array(MAX_SHAPE_LPC_ORDER + 1);
const nsRc = new Float32Array(MAX_SHAPE_LPC_ORDER + 1);

/**
 * silk_noise_shape_analysis_FLP
 * @param {any} ps @param {any} ctrl
 * @param {Float32Array} pitchRes @param {number} pro LPC residual from pitch analysis, frame start at pro
 * @param {Float32Array} x @param {number} xo input signal [frame_length + la_shape] at x[xo]
 */
export function noiseShapeAnalysisFLP(ps, ctrl, pitchRes, pro, x, xo) {
  const shape = ps.sShape;
  // Point to start of first LPC analysis block
  let xp = xo - ps.la_shape;
  // GAIN CONTROL
  let SNRadjdB = f(ps.SNR_dB_Q7 * f(1 / 128));
  // Input quality is the average of the quality in the lowest two VAD bands
  ctrl.input_quality = f(f(f(0.5) * (ps.input_quality_bands_Q15[0] + ps.input_quality_bands_Q15[1])) * f(1 / 32768));
  // Coding quality level, between 0.0 and 1.0
  ctrl.coding_quality = sigmoid(f(f(0.25) * f(SNRadjdB - f(20))));
  if (ps.useCBR === 0) {
    // Reduce coding SNR during low speech activity
    const b = f(1 - f(ps.speech_activity_Q8 * f(1 / 256)));
    SNRadjdB = f(SNRadjdB - f(f(f(f(BG_SNR_DECR_dB * ctrl.coding_quality) * f(f(0.5) + f(f(0.5) * ctrl.input_quality)))
      * b) * b));
  }
  if (ps.indices.signalType === TYPE_VOICED) {
    // Reduce gains for periodic signals
    SNRadjdB = f(SNRadjdB + f(HARM_SNR_INCR_dB * ps.LTPCorr));
  } else {
    // For unvoiced signals and low-quality input, adjust the quality slower than SNR_dB setting
    SNRadjdB = f(SNRadjdB + f(f(f(f(f(-0.4) * ps.SNR_dB_Q7) * f(1 / 128)) + f(6)) * f(1 - ctrl.input_quality)));
  }
  // SPARSENESS PROCESSING
  // Set quantizer offset
  if (ps.indices.signalType === TYPE_VOICED) {
    // Initially set to 0; may be overruled in process_gains(..)
    ps.indices.quantOffsetType = 0;
  } else {
    // Sparseness measure, based on relative fluctuations of energy per 2 milliseconds
    const nSamples = 2 * ps.fs_kHz;
    let energyVariation = 0;
    let logEnergyPrev = 0;
    let pr = pro;
    const nSegs = (5 * ps.nb_subfr) >> 1;
    for (let k = 0; k < nSegs; k++) {
      const nrg = f(nSamples + f(energyFLP(pitchRes, pr, nSamples)));
      const logEnergy = log2f(nrg);
      if (k > 0) energyVariation = f(energyVariation + Math.abs(f(logEnergy - logEnergyPrev)));
      logEnergyPrev = logEnergy;
      pr += nSamples;
    }
    // Set quantization offset depending on sparseness measure
    if (energyVariation > f(ENERGY_VARIATION_THRESHOLD_QNT_OFFSET * (nSegs - 1))) ps.indices.quantOffsetType = 0;
    else ps.indices.quantOffsetType = 1;
  }
  // Control bandwidth expansion
  // More BWE for signals with high prediction gain
  let strength = f(FIND_PITCH_WHITE_NOISE_FRACTION * ctrl.predGain); // between 0.0 and 1.0
  const BWExp = f(BANDWIDTH_EXPANSION / f(1 + f(strength * strength)));
  // Slightly more warping in analysis will move quantization noise up in frequency, where it's better masked
  const warping = f(f(ps.warping_Q16 / 65536) + f(f(0.01) * ctrl.coding_quality));
  // Compute noise shaping AR coefs and gains
  for (let k = 0; k < ps.nb_subfr; k++) {
    // Apply window: sine slope followed by flat part followed by cosine slope
    const flatPart = ps.fs_kHz * 3;
    const slopePart = (ps.shapeWinLength - flatPart) >> 1;
    applySineWindowFLP(nsXwin, 0, x, xp, 1, slopePart);
    let shift = slopePart;
    nsXwin.set(x.subarray(xp + shift, xp + shift + flatPart), shift);
    shift += flatPart;
    applySineWindowFLP(nsXwin, shift, x, xp + shift, 2, slopePart);
    // Update pointer: next LPC analysis block
    xp += ps.subfr_length;
    if (ps.warping_Q16 > 0) {
      // Calculate warped auto correlation
      warpedAutocorrelationFLP(nsAutoCorr, nsXwin, warping, ps.shapeWinLength, ps.shapingLPCOrder);
    } else {
      // Calculate regular auto correlation
      autocorrelationFLP(nsAutoCorr, nsXwin, 0, ps.shapeWinLength, ps.shapingLPCOrder + 1);
    }
    // Add white noise, as a fraction of energy
    nsAutoCorr[0] = f(nsAutoCorr[0] + f(f(nsAutoCorr[0] * SHAPE_WHITE_NOISE_FRACTION) + 1));
    // Convert correlations to prediction coefficients, and compute residual energy
    const nrg = schurFLP(nsRc, nsAutoCorr, ps.shapingLPCOrder);
    const ao = k * MAX_SHAPE_LPC_ORDER;
    ctrl.AR.fill(0, ao, ao + MAX_SHAPE_LPC_ORDER);
    k2aFLP(ctrl.AR, ao, nsRc, ps.shapingLPCOrder);
    ctrl.Gains[k] = f(Math.sqrt(nrg));
    if (ps.warping_Q16 > 0) {
      // Adjust gain for warping
      ctrl.Gains[k] = f(ctrl.Gains[k] * warpedGain(ctrl.AR, ao, warping, ps.shapingLPCOrder));
    }
    // Bandwidth expansion for synthesis filter shaping
    bwexpanderFLP(ctrl.AR, ao, ps.shapingLPCOrder, BWExp);
    if (ps.warping_Q16 > 0) {
      // Convert to monic warped prediction coefficients and limit absolute values
      warpedTrue2MonicCoefs(ctrl.AR, ao, warping, f(3.999), ps.shapingLPCOrder);
    } else {
      // Limit absolute values
      limitCoefs(ctrl.AR, ao, f(3.999), ps.shapingLPCOrder);
    }
  }
  // Gain tweaking
  // Increase gains during low speech activity
  const gainMult = f(Math.pow(2.0, f(f(-0.16) * SNRadjdB)));
  const gainAdd = f(Math.pow(2.0, f(f(0.16) * 2)));
  for (let k = 0; k < ps.nb_subfr; k++) {
    ctrl.Gains[k] = f(ctrl.Gains[k] * gainMult);
    ctrl.Gains[k] = f(ctrl.Gains[k] + gainAdd);
  }
  // Control low-frequency shaping and noise tilt
  // Less low frequency shaping for noisy inputs
  strength = f(LOW_FREQ_SHAPING * f(1 + f(LOW_QUALITY_LOW_FREQ_SHAPING_DECR
    * f(f(ps.input_quality_bands_Q15[0] * f(1 / 32768)) - 1))));
  strength = f(strength * f(ps.speech_activity_Q8 * f(1 / 256)));
  let Tilt;
  if (ps.indices.signalType === TYPE_VOICED) {
    // Reduce low frequencies quantization noise for periodic signals, depending on pitch lag
    // f = 400; freqz([1, -0.98 + 2e-4 * f], [1, -0.97 + 7e-4 * f], 2^12, Fs); axis([0, 1000, -10, 1])
    for (let k = 0; k < ps.nb_subfr; k++) {
      const b = f(f(f(0.2) / ps.fs_kHz) + f(3 / ctrl.pitchL[k]));
      ctrl.LF_MA_shp[k] = f(-1 + b);
      ctrl.LF_AR_shp[k] = f(f(1 - b) - f(b * strength));
    }
    Tilt = f(-HP_NOISE_COEF - f(f(f(f(1 - HP_NOISE_COEF) * HARM_HP_NOISE_COEF) * ps.speech_activity_Q8) * f(1 / 256)));
  } else {
    const b = f(f(1.3) / ps.fs_kHz);
    ctrl.LF_MA_shp[0] = f(-1 + b);
    ctrl.LF_AR_shp[0] = f(f(1 - b) - f(f(b * strength) * f(0.6)));
    for (let k = 1; k < ps.nb_subfr; k++) {
      ctrl.LF_MA_shp[k] = ctrl.LF_MA_shp[0];
      ctrl.LF_AR_shp[k] = ctrl.LF_AR_shp[0];
    }
    Tilt = -HP_NOISE_COEF;
  }
  // HARMONIC SHAPING CONTROL
  let HarmShapeGain;
  if (ps.indices.signalType === TYPE_VOICED) {
    // Harmonic noise shaping
    HarmShapeGain = HARMONIC_SHAPING;
    // More harmonic noise shaping for high bitrates or noisy input
    HarmShapeGain = f(HarmShapeGain + f(HIGH_RATE_OR_LOW_QUALITY_HARMONIC_SHAPING
      * f(1 - f(f(1 - ctrl.coding_quality) * ctrl.input_quality))));
    // Less harmonic noise shaping for less periodic signals
    HarmShapeGain = f(HarmShapeGain * f(Math.sqrt(ps.LTPCorr)));
  } else {
    HarmShapeGain = 0;
  }
  // Smooth over subframes
  for (let k = 0; k < ps.nb_subfr; k++) {
    shape.HarmShapeGain_smth = f(shape.HarmShapeGain_smth + f(SUBFR_SMTH_COEF * f(HarmShapeGain - shape.HarmShapeGain_smth)));
    ctrl.HarmShapeGain[k] = shape.HarmShapeGain_smth;
    shape.Tilt_smth = f(shape.Tilt_smth + f(SUBFR_SMTH_COEF * f(Tilt - shape.Tilt_smth)));
    ctrl.Tilt[k] = shape.Tilt_smth;
  }
}

// ---------------------------------------------------------------------------
// Prediction coefficients

const burgCfirst = new Float64Array(MAX_LPC_ORDER);
const burgClast = new Float64Array(MAX_LPC_ORDER);
const burgCAf = new Float64Array(MAX_LPC_ORDER + 1);
const burgCAb = new Float64Array(MAX_LPC_ORDER + 1);
const burgAf = new Float64Array(MAX_LPC_ORDER);

/**
 * silk_burg_modified_FLP: compute reflection coefficients from input signal
 * @returns {number} residual energy (float)
 * @param {Float32Array} A out [D] @param {Float32Array} x @param {number} xo
 * @param {number} minInvGain @param {number} subfrLength @param {number} nbSubfr @param {number} D
 */
function burgModifiedFLP(A, x, xo, minInvGain, subfrLength, nbSubfr, D) {
  const Cf = burgCfirst;
  const Cl = burgClast;
  const CAf = burgCAf;
  const CAb = burgCAb;
  const Af = burgAf;
  let tmp1;
  let tmp2;
  // Compute autocorrelations, added over subframes
  let C0 = energyFLP(x, xo, nbSubfr * subfrLength);
  Cf.fill(0);
  for (let s = 0; s < nbSubfr; s++) {
    const xp = xo + s * subfrLength;
    for (let n = 1; n < D + 1; n++) Cf[n - 1] += innerProductFLP(x, xp, x, xp + n, subfrLength - n);
  }
  Cl.set(Cf);
  // Initialize
  CAb[0] = CAf[0] = C0 + FIND_LPC_COND_FAC * C0 + f(1e-9);
  let invGain = 1.0;
  let reachedMaxGain = 0;
  for (let n = 0; n < D; n++) {
    // Update first row of correlation matrix (without first element)
    // Update last row of correlation matrix (without last element, stored in reversed order)
    // Update C * Af
    // Update C * flipud(Af) (stored in reversed order)
    for (let s = 0; s < nbSubfr; s++) {
      const xp = xo + s * subfrLength;
      tmp1 = x[xp + n];
      tmp2 = x[xp + subfrLength - n - 1];
      for (let k = 0; k < n; k++) {
        Cf[k] -= f(x[xp + n] * x[xp + n - k - 1]);
        Cl[k] -= f(x[xp + subfrLength - n - 1] * x[xp + subfrLength - n + k]);
        const Atmp = Af[k];
        tmp1 += x[xp + n - k - 1] * Atmp;
        tmp2 += x[xp + subfrLength - n + k] * Atmp;
      }
      for (let k = 0; k <= n; k++) {
        CAf[k] -= tmp1 * x[xp + n - k];
        CAb[k] -= tmp2 * x[xp + subfrLength - n + k - 1];
      }
    }
    tmp1 = Cf[n];
    tmp2 = Cl[n];
    for (let k = 0; k < n; k++) {
      const Atmp = Af[k];
      tmp1 += Cl[n - k - 1] * Atmp;
      tmp2 += Cf[n - k - 1] * Atmp;
    }
    CAf[n + 1] = tmp1;
    CAb[n + 1] = tmp2;
    // Calculate nominator and denominator for the next order reflection (parcor) coefficient
    let num = CAb[n + 1];
    let nrgB = CAb[0];
    let nrgF = CAf[0];
    for (let k = 0; k < n; k++) {
      const Atmp = Af[k];
      num += CAb[n - k] * Atmp;
      nrgB += CAb[k + 1] * Atmp;
      nrgF += CAf[k + 1] * Atmp;
    }
    // Calculate the next order reflection (parcor) coefficient
    let rc = -2.0 * num / (nrgF + nrgB);
    // Update inverse prediction gain
    tmp1 = invGain * (1.0 - rc * rc);
    if (tmp1 <= minInvGain) {
      // Max prediction gain exceeded; set reflection coefficient such that max prediction gain is exactly hit
      rc = Math.sqrt(1.0 - minInvGain / invGain);
      if (num > 0) {
        // Ensure adjusted reflection coefficients has the original sign
        rc = -rc;
      }
      invGain = minInvGain;
      reachedMaxGain = 1;
    } else {
      invGain = tmp1;
    }
    // Update the AR coefficients
    for (let k = 0; k < (n + 1) >> 1; k++) {
      tmp1 = Af[k];
      tmp2 = Af[n - k - 1];
      Af[k] = tmp1 + rc * tmp2;
      Af[n - k - 1] = tmp2 + rc * tmp1;
    }
    Af[n] = rc;
    if (reachedMaxGain) {
      // Reached max prediction gain; set remaining coefficients to zero and exit loop
      for (let k = n + 1; k < D; k++) Af[k] = 0.0;
      break;
    }
    // Update C * Af and C * Ab
    for (let k = 0; k <= n + 1; k++) {
      tmp1 = CAf[k];
      CAf[k] += rc * CAb[n - k + 1];
      CAb[n - k + 1] += rc * tmp1;
    }
  }
  let nrgF;
  if (reachedMaxGain) {
    // Convert to silk_float
    for (let k = 0; k < D; k++) A[k] = f(-Af[k]);
    // Subtract energy of preceding samples from C0
    for (let s = 0; s < nbSubfr; s++) C0 -= energyFLP(x, xo + s * subfrLength, D);
    // Approximate residual energy
    nrgF = C0 * invGain;
  } else {
    // Compute residual energy and store coefficients as silk_float
    nrgF = CAf[0];
    tmp1 = 1.0;
    for (let k = 0; k < D; k++) {
      const Atmp = Af[k];
      nrgF += CAf[k + 1] * Atmp;
      tmp1 += Atmp * Atmp;
      A[k] = f(-Atmp);
    }
    nrgF -= FIND_LPC_COND_FAC * C0 * tmp1;
  }
  // Return residual energy
  return f(nrgF);
}

const a2nQ16 = new Int32Array(MAX_LPC_ORDER);

/**
 * silk_A2NLSF_FLP
 * @param {Int16Array} NLSF out @param {Float32Array} pAR @param {number} order
 */
function a2nlsfFLP(NLSF, pAR, order) {
  for (let i = 0; i < order; i++) a2nQ16[i] = float2int(f(pAR[i] * 65536));
  a2nlsf(NLSF, a2nQ16, order);
}

const n2aQ12 = new Int16Array(MAX_LPC_ORDER);

/**
 * silk_NLSF2A_FLP
 * @param {Float32Array} pAR out @param {Int16Array} NLSF @param {number} order
 */
function nlsf2aFLP(pAR, NLSF, order) {
  nlsf2a(n2aQ12, 0, NLSF, order);
  for (let i = 0; i < order; i++) pAR[i] = f(n2aQ12[i] * f(1 / 4096));
}

const flA = new Float32Array(MAX_LPC_ORDER);
const flAtmp = new Float32Array(MAX_LPC_ORDER);
const flNLSF0 = new Int16Array(MAX_LPC_ORDER);
const flRes = new Float32Array(MAX_FRAME_LENGTH + MAX_NB_SUBFR * MAX_LPC_ORDER);

/**
 * silk_find_LPC_FLP: LPC coefficients (as NLSFs) and the interpolation choice
 * @param {any} ps @param {Int16Array} NLSF out
 * @param {Float32Array} x @param {number} minInvGain
 */
function findLPCFLP(ps, NLSF, x, minInvGain) {
  const subfrLength = ps.subfr_length + ps.predictLPCOrder;
  const order = ps.predictLPCOrder;
  // Default: No interpolation
  ps.indices.NLSFInterpCoef_Q2 = 4;
  // Burg AR analysis for the full frame
  let resNrg = burgModifiedFLP(flA, x, 0, minInvGain, subfrLength, ps.nb_subfr, order);
  if (ps.useInterpolatedNLSFs && !ps.first_frame_after_reset && ps.nb_subfr === MAX_NB_SUBFR) {
    // Optimal solution for last 10 ms; subtract residual energy here, as that's easier than
    // adding it to the residual energy of the first 10 ms in each iteration of the search below
    resNrg = f(resNrg - burgModifiedFLP(flAtmp, x, (MAX_NB_SUBFR / 2) * subfrLength, minInvGain, subfrLength,
      MAX_NB_SUBFR / 2, order));
    // Convert to NLSFs
    a2nlsfFLP(NLSF, flAtmp, order);
    // Search over interpolation indices to find the one with lowest residual energy
    let resNrg2nd = FLT_MAX;
    for (let k = 3; k >= 0; k--) {
      // Interpolate NLSFs for first half
      interpolate(flNLSF0, ps.prev_NLSFq_Q15, NLSF, k, order);
      // Convert to LPC for residual energy evaluation
      nlsf2aFLP(flAtmp, flNLSF0, order);
      // Calculate residual energy with LSF interpolation
      lpcAnalysisFilterFLP(flRes, 0, flAtmp, 0, x, 0, 2 * subfrLength, order);
      const resNrgInterp = f(energyFLP(flRes, order, subfrLength - order)
        + energyFLP(flRes, order + subfrLength, subfrLength - order));
      // Determine whether current interpolated NLSFs are best so far
      if (resNrgInterp < resNrg) {
        // Interpolation has lower residual energy
        resNrg = resNrgInterp;
        ps.indices.NLSFInterpCoef_Q2 = k;
      } else if (resNrgInterp > resNrg2nd) {
        // No reason to continue iterating - residual energies will continue to climb
        break;
      }
      resNrg2nd = resNrgInterp;
    }
  }
  if (ps.indices.NLSFInterpCoef_Q2 === 4) {
    // NLSF interpolation is currently inactive, calculate NLSFs from full frame AR coefficients
    a2nlsfFLP(NLSF, flA, order);
  }
}

/**
 * silk_corrMatrix_FLP: X'*X
 * @param {Float32Array} x @param {number} xo @param {number} L @param {number} order
 * @param {Float32Array} XX out @param {number} XXo
 */
function corrMatrixFLP(x, xo, L, order, XX, XXo) {
  const p1 = xo + order - 1; // First sample of column 0 of X
  let energy = energyFLP(x, p1, L); // X[:,0]'*X[:,0]
  XX[XXo] = f(energy);
  for (let j = 1; j < order; j++) {
    // Calculate X[:,j]'*X[:,j]
    energy += f(f(x[p1 - j] * x[p1 - j]) - f(x[p1 + L - j] * x[p1 + L - j]));
    XX[XXo + j * order + j] = f(energy);
  }
  let p2 = xo + order - 2; // First sample of column 1 of X
  for (let lag = 1; lag < order; lag++) {
    // Calculate X[:,0]'*X[:,lag]
    energy = innerProductFLP(x, p1, x, p2, L);
    XX[XXo + lag * order] = f(energy);
    XX[XXo + lag] = f(energy);
    // Calculate X[:,j]'*X[:,j + lag]
    for (let j = 1; j < order - lag; j++) {
      energy += f(f(x[p1 - j] * x[p2 - j]) - f(x[p1 + L - j] * x[p2 + L - j]));
      XX[XXo + (lag + j) * order + j] = f(energy);
      XX[XXo + j * order + lag + j] = f(energy);
    }
    p2--; // Next column of X
  }
}

/**
 * silk_corrVector_FLP: X'*t
 * @param {Float32Array} x @param {number} xo @param {Float32Array} t @param {number} to
 * @param {number} L @param {number} order @param {Float32Array} Xt out @param {number} Xto
 */
function corrVectorFLP(x, xo, t, to, L, order, Xt, Xto) {
  let p1 = xo + order - 1; // Points to first sample of column 0 of X: X[:,0]
  for (let lag = 0; lag < order; lag++) {
    // Calculate X[:,lag]'*t
    Xt[Xto + lag] = f(innerProductFLP(x, p1, t, to, L));
    p1--; // Next column of X
  }
}

/**
 * silk_scale_vector_FLP
 * @param {Float32Array} d @param {number} o @param {number} gain @param {number} n
 */
function scaleVectorFLP(d, o, gain, n) {
  for (let i = 0; i < n; i++) d[o + i] = f(d[o + i] * gain);
}

/**
 * silk_find_LTP_FLP
 * @param {Float32Array} XX out @param {Float32Array} xX out
 * @param {Float32Array} r @param {number} ro residual, r[ro] is the frame start
 * @param {Int32Array} lag @param {number} subfrLength @param {number} nbSubfr
 */
function findLTPFLP(XX, xX, r, ro, lag, subfrLength, nbSubfr) {
  let xXo = 0;
  let XXo = 0;
  for (let k = 0; k < nbSubfr; k++) {
    const lagPtr = ro - (lag[k] + (LTP_ORDER >> 1));
    corrMatrixFLP(r, lagPtr, subfrLength, LTP_ORDER, XX, XXo);
    corrVectorFLP(r, lagPtr, r, ro, subfrLength, LTP_ORDER, xX, xXo);
    const xx = f(energyFLP(r, ro, subfrLength + LTP_ORDER));
    const m = f(f(f(LTP_CORR_INV_MAX * f(0.5)) * f(XX[XXo] + XX[XXo + 24])) + 1);
    const temp = f(1 / (xx > m ? xx : m));
    scaleVectorFLP(XX, XXo, temp, LTP_ORDER * LTP_ORDER);
    scaleVectorFLP(xX, xXo, temp, LTP_ORDER);
    ro += subfrLength;
    XXo += LTP_ORDER * LTP_ORDER;
    xXo += LTP_ORDER;
  }
}

const qlXXQ17 = new Int32Array(MAX_NB_SUBFR * LTP_ORDER * LTP_ORDER);
const qlxXQ17 = new Int32Array(MAX_NB_SUBFR * LTP_ORDER);
const qlBQ14 = new Int16Array(MAX_NB_SUBFR * LTP_ORDER);
const qlState = { PERIndex: 0, sumLogGainQ7: 0, predGainDBQ7: 0 };

/**
 * silk_quant_LTP_gains_FLP
 * @param {any} ps @param {any} ctrl
 * @param {Float32Array} XX @param {Float32Array} xX
 */
function quantLTPGainsFLP(ps, ctrl, XX, xX) {
  const nb = ps.nb_subfr;
  for (let i = 0; i < nb * LTP_ORDER * LTP_ORDER; i++) qlXXQ17[i] = float2int(f(XX[i] * 131072));
  for (let i = 0; i < nb * LTP_ORDER; i++) qlxXQ17[i] = float2int(f(xX[i] * 131072));
  qlState.PERIndex = ps.indices.PERIndex;
  qlState.sumLogGainQ7 = ps.sum_log_gain_Q7;
  quantLTPGains(qlBQ14, ps.indices.LTPIndex, qlState, qlXXQ17, qlxXQ17, ps.subfr_length, nb, LTP_VQ_PTRS_Q7,
    LTP_VQ_GAIN_PTRS_Q7, LTP_GAIN_BITS_Q5_PTRS, LTP_VQ_SIZES);
  ps.indices.PERIndex = qlState.PERIndex;
  ps.sum_log_gain_Q7 = qlState.sumLogGainQ7;
  for (let i = 0; i < nb * LTP_ORDER; i++) ctrl.LTPCoef[i] = f(qlBQ14[i] * f(1 / 16384));
  ctrl.LTPredCodGain = f(qlState.predGainDBQ7 * f(1 / 128));
}

/**
 * silk_LTP_analysis_filter_FLP
 * @param {Float32Array} res out @param {Float32Array} x @param {number} xo
 * @param {Float32Array} B @param {Int32Array} pitchL @param {Float32Array} invGains
 * @param {number} subfrLength @param {number} nbSubfr @param {number} preLength
 */
function ltpAnalysisFilterFLP(res, x, xo, B, pitchL, invGains, subfrLength, nbSubfr, preLength) {
  let xp = xo;
  let rp = 0;
  for (let k = 0; k < nbSubfr; k++) {
    let xLag = xp - pitchL[k];
    const invGain = invGains[k];
    const bo = k * LTP_ORDER;
    // LTP analysis FIR filter
    for (let i = 0; i < subfrLength + preLength; i++) {
      let v = x[xp + i];
      // Subtract long-term prediction
      for (let j = 0; j < LTP_ORDER; j++) v = f(v - f(B[bo + j] * x[xLag + (LTP_ORDER >> 1) - j]));
      res[rp + i] = f(v * invGain);
      xLag++;
    }
    // Update pointers
    rp += subfrLength + preLength;
    xp += subfrLength;
  }
}

const reLPCres = new Float32Array((MAX_FRAME_LENGTH + MAX_NB_SUBFR * MAX_LPC_ORDER) / 2);

/**
 * silk_residual_energy_FLP
 * @param {Float32Array} nrgs out @param {Float32Array} x
 * @param {Float32Array} a [2 * MAX_LPC_ORDER] @param {Float32Array} gains
 * @param {number} subfrLength @param {number} nbSubfr @param {number} order
 */
function residualEnergyFLP(nrgs, x, a, gains, subfrLength, nbSubfr, order) {
  const r = reLPCres;
  const shift = order + subfrLength;
  // Filter input to create the LPC residual for each frame half, and measure subframe energies
  lpcAnalysisFilterFLP(r, 0, a, 0, x, 0, 2 * shift, order);
  nrgs[0] = f(f(gains[0] * gains[0]) * energyFLP(r, order, subfrLength));
  nrgs[1] = f(f(gains[1] * gains[1]) * energyFLP(r, order + shift, subfrLength));
  if (nbSubfr === MAX_NB_SUBFR) {
    lpcAnalysisFilterFLP(r, 0, a, MAX_LPC_ORDER, x, 2 * shift, 2 * shift, order);
    nrgs[2] = f(f(gains[2] * gains[2]) * energyFLP(r, order, subfrLength));
    nrgs[3] = f(f(gains[3] * gains[3]) * energyFLP(r, order + shift, subfrLength));
  }
}

const fpXXLTP = new Float32Array(MAX_NB_SUBFR * LTP_ORDER * LTP_ORDER);
const fpxXLTP = new Float32Array(MAX_NB_SUBFR * LTP_ORDER);
const fpInvGains = new Float32Array(MAX_NB_SUBFR);
const fpNLSF = new Int16Array(MAX_LPC_ORDER);
const fpLPCinPre = new Float32Array(MAX_NB_SUBFR * MAX_LPC_ORDER + MAX_FRAME_LENGTH);
const fpPredQ12 = new Int16Array(2 * MAX_LPC_ORDER);

/**
 * silk_find_pred_coefs_FLP
 * @param {any} ps @param {any} ctrl
 * @param {Float32Array} resPitch @param {number} ro residual from pitch analysis, frame start at ro
 * @param {Float32Array} x @param {number} xo speech signal, frame start at xo
 * @param {number} condCoding
 */
export function findPredCoefsFLP(ps, ctrl, resPitch, ro, x, xo, condCoding) {
  const nb = ps.nb_subfr;
  const order = ps.predictLPCOrder;
  // Weighting for weighted least squares
  for (let i = 0; i < nb; i++) fpInvGains[i] = f(1 / ctrl.Gains[i]);
  if (ps.indices.signalType === TYPE_VOICED) {
    // VOICED
    // LTP analysis
    findLTPFLP(fpXXLTP, fpxXLTP, resPitch, ro, ctrl.pitchL, ps.subfr_length, nb);
    // Quantize LTP gain parameters
    quantLTPGainsFLP(ps, ctrl, fpXXLTP, fpxXLTP);
    // Control LTP scaling (silk_LTP_scale_ctrl_FLP; no packet loss is assumed, so the index is 0)
    ps.indices.LTP_scaleIndex = 0;
    ctrl.LTP_scale = f(LTPSCALES_TABLE_Q14[ps.indices.LTP_scaleIndex] / 16384);
    // Create LTP residual
    ltpAnalysisFilterFLP(fpLPCinPre, x, xo - order, ctrl.LTPCoef, ctrl.pitchL, fpInvGains, ps.subfr_length, nb, order);
  } else {
    // UNVOICED
    // Create signal with prepended subframes, scaled by inverse gains
    let xp = xo - order;
    let pp = 0;
    for (let i = 0; i < nb; i++) {
      const n = ps.subfr_length + order;
      for (let j = 0; j < n; j++) fpLPCinPre[pp + j] = f(fpInvGains[i] * x[xp + j]);
      pp += n;
      xp += ps.subfr_length;
    }
    ctrl.LTPCoef.fill(0, 0, nb * LTP_ORDER);
    ctrl.LTPredCodGain = 0;
    ps.sum_log_gain_Q7 = 0;
  }
  // Limit on total predictive coding gain
  let minInvGain;
  if (ps.first_frame_after_reset) {
    minInvGain = f(1 / MAX_PREDICTION_POWER_GAIN_AFTER_RESET);
  } else {
    minInvGain = f(f(Math.pow(2, f(ctrl.LTPredCodGain / 3))) / MAX_PREDICTION_POWER_GAIN);
    minInvGain = f(minInvGain / f(f(0.25) + f(f(0.75) * ctrl.coding_quality)));
  }
  // LPC_in_pre contains the LTP-filtered input for voiced, and the unfiltered input for unvoiced
  fpNLSF.fill(0);
  findLPCFLP(ps, fpNLSF, fpLPCinPre, minInvGain);
  // Quantize LSFs (silk_process_NLSFs_FLP)
  processNLSFs(ps, fpPredQ12, fpNLSF, ps.prev_NLSFq_Q15, nlsf2a);
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < order; i++) ctrl.PredCoef[j * MAX_LPC_ORDER + i] = f(fpPredQ12[j * MAX_LPC_ORDER + i] * f(1 / 4096));
  }
  // Calculate residual energy using quantized LPC coefficients
  residualEnergyFLP(ctrl.ResNrg, fpLPCinPre, ctrl.PredCoef, ctrl.Gains, ps.subfr_length, nb, order);
  // Copy to prediction struct for use in next frame for interpolation
  ps.prev_NLSFq_Q15.set(fpNLSF);
}

// ---------------------------------------------------------------------------
// Gains

const pgGainsQ16 = new Int32Array(MAX_NB_SUBFR);
const pgPrevInd = { v: 0 };

/**
 * silk_process_gains_FLP
 * @param {any} ps @param {any} ctrl @param {number} condCoding
 */
export function processGainsFLP(ps, ctrl, condCoding) {
  const shape = ps.sShape;
  const nb = ps.nb_subfr;
  // Gain reduction when LTP coding gain is high
  if (ps.indices.signalType === TYPE_VOICED) {
    const s = f(1 - f(f(0.5) * sigmoid(f(f(0.25) * f(ctrl.LTPredCodGain - f(12))))));
    for (let k = 0; k < nb; k++) ctrl.Gains[k] = f(ctrl.Gains[k] * s);
  }
  // Limit the quantized signal
  const InvMaxSqrVal = f(Math.pow(2.0, f(f(0.33) * f(f(21) - f(ps.SNR_dB_Q7 * f(1 / 128))))) / ps.subfr_length);
  for (let k = 0; k < nb; k++) {
    // Soft limit on ratio residual energy and squared gains
    let gain = ctrl.Gains[k];
    gain = f(Math.sqrt(f(f(gain * gain) + f(ctrl.ResNrg[k] * InvMaxSqrVal))));
    ctrl.Gains[k] = gain < 32767 ? gain : 32767;
  }
  // Prepare gains for noise shaping quantization
  for (let k = 0; k < nb; k++) pgGainsQ16[k] = Math.trunc(f(ctrl.Gains[k] * 65536)) | 0;
  // Save unquantized gains and gain Index
  ctrl.GainsUnq_Q16.set(pgGainsQ16.subarray(0, nb));
  ctrl.lastGainIndexPrev = shape.LastGainIndex;
  // Quantize gains
  pgPrevInd.v = shape.LastGainIndex;
  gainsQuant(ps.indices.GainsIndices, pgGainsQ16, pgPrevInd, condCoding === CODE_CONDITIONALLY ? 1 : 0, nb);
  shape.LastGainIndex = pgPrevInd.v;
  // Overwrite unquantized gains with quantized gains and convert back to Q0 from Q16
  for (let k = 0; k < nb; k++) ctrl.Gains[k] = f(f(pgGainsQ16[k]) / 65536);
  // Set quantizer offset for voiced signals. Larger offset when LTP coding gain is low or tilt is high (ie low-pass)
  if (ps.indices.signalType === TYPE_VOICED) {
    if (f(ctrl.LTPredCodGain + f(ps.input_tilt_Q15 * f(1 / 32768))) > 1) ps.indices.quantOffsetType = 0;
    else ps.indices.quantOffsetType = 1;
  }
  // Quantizer boundary adjustment
  const quantOffset = f(QUANTIZATION_OFFSETS_Q10[(ps.indices.signalType >> 1) * 2 + ps.indices.quantOffsetType] / 1024);
  let L = LAMBDA_OFFSET;
  L = f(L + f(LAMBDA_DELAYED_DECISIONS * ps.nStatesDelayedDecision));
  L = f(L + f(f(LAMBDA_SPEECH_ACT * ps.speech_activity_Q8) * f(1 / 256)));
  L = f(L + f(LAMBDA_INPUT_QUALITY * ctrl.input_quality));
  L = f(L + f(LAMBDA_CODING_QUALITY * ctrl.coding_quality));
  L = f(L + f(LAMBDA_QUANT_OFFSET * quantOffset));
  ctrl.Lambda = L;
}

// ---------------------------------------------------------------------------
// The noise shaping quantiser, from floats (silk_NSQ_wrapper_FLP)

const nwX16 = new Int16Array(MAX_FRAME_LENGTH);
const nwParams = {
  PredCoef_Q12: new Int16Array(2 * MAX_LPC_ORDER),
  LTPCoef_Q14: new Int16Array(LTP_ORDER * MAX_NB_SUBFR),
  AR_Q13: new Int16Array(MAX_NB_SUBFR * MAX_SHAPE_LPC_ORDER),
  HarmShapeGain_Q14: new Int32Array(MAX_NB_SUBFR),
  Tilt_Q14: new Int32Array(MAX_NB_SUBFR),
  LF_shp_Q14: new Int32Array(MAX_NB_SUBFR),
  Gains_Q16: new Int32Array(MAX_NB_SUBFR),
  pitchL: new Int32Array(MAX_NB_SUBFR),
  Lambda_Q10: 0,
  LTP_scale_Q14: 0,
};

/**
 * silk_NSQ_wrapper_FLP
 * @param {any} ps @param {any} ctrl @param {any} indices @param {any} NSQ
 * @param {Int8Array} pulses out @param {Float32Array} x @param {number} xo prefiltered input
 */
export function nsqWrapperFLP(ps, ctrl, indices, NSQ, pulses, x, xo) {
  const p = nwParams;
  const nb = ps.nb_subfr;
  // Convert control struct to fix control struct
  // Noise shape parameters
  for (let i = 0; i < nb; i++) {
    for (let j = 0; j < ps.shapingLPCOrder; j++) {
      p.AR_Q13[i * MAX_SHAPE_LPC_ORDER + j] = float2int(f(ctrl.AR[i * MAX_SHAPE_LPC_ORDER + j] * 8192));
    }
  }
  for (let i = 0; i < nb; i++) {
    p.LF_shp_Q14[i] = (float2int(f(ctrl.LF_AR_shp[i] * 16384)) << 16)
      | (float2int(f(ctrl.LF_MA_shp[i] * 16384)) & 0xffff);
    p.Tilt_Q14[i] = float2int(f(ctrl.Tilt[i] * 16384));
    p.HarmShapeGain_Q14[i] = float2int(f(ctrl.HarmShapeGain[i] * 16384));
  }
  p.Lambda_Q10 = float2int(f(ctrl.Lambda * 1024));
  // prediction and coding parameters
  for (let i = 0; i < nb * LTP_ORDER; i++) p.LTPCoef_Q14[i] = float2int(f(ctrl.LTPCoef[i] * 16384));
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < ps.predictLPCOrder; i++) {
      p.PredCoef_Q12[j * MAX_LPC_ORDER + i] = float2int(f(ctrl.PredCoef[j * MAX_LPC_ORDER + i] * 4096));
    }
  }
  for (let i = 0; i < nb; i++) p.Gains_Q16[i] = float2int(f(ctrl.Gains[i] * 65536));
  if (indices.signalType === TYPE_VOICED) p.LTP_scale_Q14 = LTPSCALES_TABLE_Q14[indices.LTP_scaleIndex];
  else p.LTP_scale_Q14 = 0;
  p.pitchL.set(ctrl.pitchL);
  // Convert input to fix
  for (let i = 0; i < ps.frame_length; i++) nwX16[i] = float2int(x[xo + i]);
  // Call NSQ
  if (ps.nStatesDelayedDecision > 1 || ps.warping_Q16 > 0) nsqDelDec(ps, NSQ, indices, nwX16, pulses, p);
  else nsq(ps, NSQ, indices, nwX16, pulses, p);
}
