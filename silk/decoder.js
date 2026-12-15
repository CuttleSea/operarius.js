// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The SILK decoder for one channel: state (structs.h), reset and rate
// setting (init_decoder.c, decoder_set_fs.c), side information and
// excitation decoding (decode_indices.c, decode_pulses.c, shell_coder.c,
// code_signs.c), parameter decoding (decode_parameters.c, gain_quant.c,
// decode_pitch.c), synthesis (decode_core.c), packet loss concealment
// (PLC.c), comfort noise (CNG.c) and frame decoding (decode_frame.c).
// Ported from libopus 1.6.1 (no deep PLC, no OSCE).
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
  CB_LAGS_STAGE2, CB_LAGS_STAGE2_10_MS, CB_LAGS_STAGE3, CB_LAGS_STAGE3_10_MS, DELTA_GAIN_ICDF, GAIN_ICDF, LSB_ICDF,
  LTPSCALES_TABLE_Q14, LTPSCALE_ICDF, LTP_GAIN_ICDF_PTRS, LTP_PER_INDEX_ICDF, LTP_VQ_PTRS_Q7, NLSF_CB_NB_MB,
  NLSF_CB_WB, NLSF_EXT_ICDF, NLSF_INTERPOLATION_FACTOR_ICDF, PITCH_CONTOUR_10_MS_ICDF, PITCH_CONTOUR_10_MS_NB_ICDF,
  PITCH_CONTOUR_ICDF, PITCH_CONTOUR_NB_ICDF, PITCH_DELTA_ICDF, PITCH_LAG_ICDF, PULSES_PER_BLOCK_ICDF,
  QUANTIZATION_OFFSETS_Q10, RATE_LEVELS_ICDF, SHELL_CODE_TABLE0, SHELL_CODE_TABLE1, SHELL_CODE_TABLE2,
  SHELL_CODE_TABLE3, SHELL_CODE_TABLE_OFFSETS, SIGN_ICDF, TYPE_OFFSET_NO_VAD_ICDF, TYPE_OFFSET_VAD_ICDF,
  UNIFORM4_ICDF, UNIFORM6_ICDF, UNIFORM8_ICDF,
} from './tables.js';
import {
  Energy, addSat32, div32VarQ, inverse32VarQ, log2lin, lshiftSat32, rshiftRound, sat16, silkRand, smlawb, smulbb,
  smulwb, smulww, sqrtApprox, sumSqrShift,
} from './macros.js';
import { MAX_LPC_ORDER, bwexpander, lpcAnalysisFilter, lpcInversePredGain, nlsf2a, nlsfDecode, nlsfUnpack } from './lpc.js';
import { Resampler } from './resampler.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */

export const MAX_FRAMES_PER_PACKET = 3;
export const MAX_NB_SUBFR = 4;
export const MAX_FS_KHZ = 16;
const SUB_FRAME_LENGTH_MS = 5;
const MAX_SUB_FRAME_LENGTH = SUB_FRAME_LENGTH_MS * MAX_FS_KHZ;
export const MAX_FRAME_LENGTH = SUB_FRAME_LENGTH_MS * MAX_NB_SUBFR * MAX_FS_KHZ;
const LTP_MEM_LENGTH_MS = 20;
const LTP_ORDER = 5;
const MIN_LPC_ORDER = 10;

export const TYPE_NO_VOICE_ACTIVITY = 0;
export const TYPE_UNVOICED = 1;
export const TYPE_VOICED = 2;

export const CODE_INDEPENDENTLY = 0;
export const CODE_INDEPENDENTLY_NO_LTP_SCALING = 1;
export const CODE_CONDITIONALLY = 2;

export const FLAG_DECODE_NORMAL = 0;
export const FLAG_PACKET_LOST = 1;
export const FLAG_DECODE_LBRR = 2;

const NLSF_QUANT_MAX_AMPLITUDE = 4;
const N_RATE_LEVELS = 10;
const SILK_MAX_PULSES = 16;
const SHELL_CODEC_FRAME_LENGTH = 16;
const LOG2_SHELL_CODEC_FRAME_LENGTH = 4;
const MAX_NB_SHELL_BLOCKS = MAX_FRAME_LENGTH / SHELL_CODEC_FRAME_LENGTH;
const QUANT_LEVEL_ADJUST_Q10 = 80;
const N_LEVELS_QGAIN = 64;
const MIN_DELTA_GAIN_QUANT = -4;
const MAX_DELTA_GAIN_QUANT = 36;
const GAIN_OFFSET = 2090; // ( MIN_QGAIN_DB * 128 ) / 6 + 16 * 128
const INV_SCALE_Q16 = 1907825; // ( 65536 * ( ( ( MAX_QGAIN_DB - MIN_QGAIN_DB ) * 128 ) / 6 ) ) / ( N_LEVELS_QGAIN - 1 )
const PE_MIN_LAG_MS = 2;
const PE_MAX_LAG_MS = 18;
const PE_NB_CBKS_STAGE2_EXT = 11;
const PE_NB_CBKS_STAGE2_10MS = 3;
const PE_NB_CBKS_STAGE3_MAX = 34;
const PE_NB_CBKS_STAGE3_10MS = 12;
const BWE_AFTER_LOSS_Q16 = 63570;
// PLC
const BWE_COEF_Q16 = 64881; // SILK_FIX_CONST( 0.99, 16 )
const V_PITCH_GAIN_START_MIN_Q14 = 11469;
const V_PITCH_GAIN_START_MAX_Q14 = 15565;
const MAX_PITCH_LAG_MS = 18;
const RAND_BUF_SIZE = 128;
const RAND_BUF_MASK = RAND_BUF_SIZE - 1;
const LOG2_INV_LPC_GAIN_HIGH_THRES = 3;
const LOG2_INV_LPC_GAIN_LOW_THRES = 8;
const PITCH_DRIFT_FAC_Q16 = 655;
const NB_ATT = 2;
const HARM_ATT_Q15 = Int16Array.of(32440, 31130); // 0.99, 0.95
const PLC_RAND_ATTENUATE_V_Q15 = Int16Array.of(31130, 26214); // 0.95, 0.8
const PLC_RAND_ATTENUATE_UV_Q15 = Int16Array.of(32440, 29491); // 0.99, 0.9
// CNG
const CNG_BUF_MASK_MAX = 255;
const CNG_GAIN_SMTH_Q16 = 4634;
const CNG_GAIN_SMTH_THRESHOLD_Q16 = 46396;
const CNG_NLSF_SMTH_Q16 = 16348;

/** SideInfoIndices */
class Indices {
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

/** silk_decoder_control: per-frame parameters (scratch). */
class DecoderControl {
  constructor() {
    this.pitchL = new Int32Array(MAX_NB_SUBFR);
    this.Gains_Q16 = new Int32Array(MAX_NB_SUBFR);
    /** PredCoef_Q12[2][MAX_LPC_ORDER]: [1] starts at MAX_LPC_ORDER */
    this.PredCoef_Q12 = new Int16Array(2 * MAX_LPC_ORDER);
    this.LTPCoef_Q14 = new Int16Array(LTP_ORDER * MAX_NB_SUBFR);
    this.LTP_scale_Q14 = 0;
  }
}

// Scratch shared by all channels (decoding is never re-entered).
const ctrl = new DecoderControl();
const pulses = new Int16Array(MAX_FRAME_LENGTH);
const sumPulses = new Int32Array(MAX_NB_SHELL_BLOCKS);
const nLshifts = new Int32Array(MAX_NB_SHELL_BLOCKS);
const pulses1 = new Int16Array(8);
const pulses2 = new Int16Array(4);
const pulses3 = new Int16Array(2);
const signIcdf = new Uint8Array(2);
const ecIx = new Int16Array(MAX_LPC_ORDER);
const predQ8 = new Uint8Array(MAX_LPC_ORDER);
const nlsfQ15 = new Int16Array(MAX_LPC_ORDER);
const nlsf0Q15 = new Int16Array(MAX_LPC_ORDER);
const sLTP = new Int16Array(2 * MAX_FRAME_LENGTH);
const sLTPQ15 = new Int32Array(2 * MAX_FRAME_LENGTH);
const resQ14 = new Int32Array(MAX_SUB_FRAME_LENGTH);
const sLPCQ14 = new Int32Array(MAX_SUB_FRAME_LENGTH + MAX_LPC_ORDER);
const AQ12tmp = new Int16Array(MAX_LPC_ORDER);
const excBuf = new Int16Array(2 * MAX_SUB_FRAME_LENGTH);
const energyA = new Energy();
const energyB = new Energy();
const prevGainQ10 = new Int32Array(2);
const cngSigQ14 = new Int32Array(MAX_FRAME_LENGTH + MAX_LPC_ORDER);

/** silk_decoder_state: one channel. */
export class SilkChannel {
  constructor() {
    this.prev_gain_Q16 = 0;
    this.exc_Q14 = new Int32Array(MAX_FRAME_LENGTH);
    this.sLPC_Q14_buf = new Int32Array(MAX_LPC_ORDER);
    this.outBuf = new Int16Array(MAX_FRAME_LENGTH + 2 * MAX_SUB_FRAME_LENGTH);
    this.lagPrev = 0;
    this.LastGainIndex = 0;
    this.fs_kHz = 0;
    this.fs_API_hz = 0;
    this.nb_subfr = 0;
    this.frame_length = 0;
    this.subfr_length = 0;
    this.ltp_mem_length = 0;
    this.LPC_order = 0;
    this.prevNLSF_Q15 = new Int16Array(MAX_LPC_ORDER);
    this.first_frame_after_reset = 0;
    /** @type {Uint8Array} */
    this.pitch_lag_low_bits_iCDF = UNIFORM8_ICDF;
    /** @type {Uint8Array} */
    this.pitch_contour_iCDF = PITCH_CONTOUR_ICDF;
    this.nFramesDecoded = 0;
    this.nFramesPerPacket = 0;
    this.ec_prevSignalType = 0;
    this.ec_prevLagIndex = 0;
    this.VAD_flags = new Int32Array(MAX_FRAMES_PER_PACKET);
    this.LBRR_flag = 0;
    this.LBRR_flags = new Int32Array(MAX_FRAMES_PER_PACKET);
    this.resampler = new Resampler();
    /** @type {typeof NLSF_CB_WB | null} */
    this.psNLSF_CB = null;
    this.indices = new Indices();
    // CNG state
    this.CNG_exc_buf_Q14 = new Int32Array(MAX_FRAME_LENGTH);
    this.CNG_smth_NLSF_Q15 = new Int16Array(MAX_LPC_ORDER);
    this.CNG_synth_state = new Int32Array(MAX_LPC_ORDER);
    this.CNG_smth_Gain_Q16 = 0;
    this.CNG_rand_seed = 0;
    this.CNG_fs_kHz = 0;
    // PLC
    this.lossCnt = 0;
    this.prevSignalType = 0;
    this.PLC_pitchL_Q8 = 0;
    this.PLC_LTPCoef_Q14 = new Int16Array(LTP_ORDER);
    this.PLC_prevLPC_Q12 = new Int16Array(MAX_LPC_ORDER);
    this.PLC_last_frame_lost = 0;
    this.PLC_rand_seed = 0;
    this.PLC_randScale_Q14 = 0;
    this.PLC_conc_energy = 0;
    this.PLC_conc_energy_shift = 0;
    this.PLC_prevLTP_scale_Q14 = 0;
    this.PLC_prevGain_Q16 = new Int32Array(2);
    this.PLC_fs_kHz = 0;
    this.PLC_nb_subfr = 0;
    this.PLC_subfr_length = 0;
    this.init();
  }

  /** silk_init_decoder / silk_reset_decoder: clear the whole state. */
  init() {
    this.prev_gain_Q16 = 0;
    this.exc_Q14.fill(0);
    this.sLPC_Q14_buf.fill(0);
    this.outBuf.fill(0);
    this.lagPrev = 0;
    this.LastGainIndex = 0;
    this.fs_kHz = 0;
    this.fs_API_hz = 0;
    this.nb_subfr = 0;
    this.frame_length = 0;
    this.subfr_length = 0;
    this.ltp_mem_length = 0;
    this.LPC_order = 0;
    this.prevNLSF_Q15.fill(0);
    this.first_frame_after_reset = 0;
    this.pitch_lag_low_bits_iCDF = UNIFORM8_ICDF;
    this.pitch_contour_iCDF = PITCH_CONTOUR_ICDF;
    this.nFramesDecoded = 0;
    this.nFramesPerPacket = 0;
    this.ec_prevSignalType = 0;
    this.ec_prevLagIndex = 0;
    this.VAD_flags.fill(0);
    this.LBRR_flag = 0;
    this.LBRR_flags.fill(0);
    this.resampler.clear();
    this.psNLSF_CB = null;
    this.indices.clear();
    this.CNG_exc_buf_Q14.fill(0);
    this.CNG_smth_NLSF_Q15.fill(0);
    this.CNG_synth_state.fill(0);
    this.CNG_smth_Gain_Q16 = 0;
    this.CNG_rand_seed = 0;
    this.CNG_fs_kHz = 0;
    this.lossCnt = 0;
    this.prevSignalType = 0;
    this.PLC_pitchL_Q8 = 0;
    this.PLC_LTPCoef_Q14.fill(0);
    this.PLC_prevLPC_Q12.fill(0);
    this.PLC_last_frame_lost = 0;
    this.PLC_rand_seed = 0;
    this.PLC_randScale_Q14 = 0;
    this.PLC_conc_energy = 0;
    this.PLC_conc_energy_shift = 0;
    this.PLC_prevLTP_scale_Q14 = 0;
    this.PLC_prevGain_Q16.fill(0);
    this.PLC_fs_kHz = 0;
    this.PLC_nb_subfr = 0;
    this.PLC_subfr_length = 0;
    // Used to deactivate LSF interpolation
    this.first_frame_after_reset = 1;
    this.prev_gain_Q16 = 65536;
    this.cngReset();
    this.plcReset();
    return 0;
  }

  /**
   * silk_decoder_set_fs
   * @param {number} fsKHz 8, 12 or 16
   * @param {number} fsAPIHz
   */
  setFs(fsKHz, fsAPIHz) {
    let ret = 0;
    // New (sub)frame length
    this.subfr_length = smulbb(SUB_FRAME_LENGTH_MS, fsKHz);
    const frameLength = smulbb(this.nb_subfr, this.subfr_length);
    // Initialize resampler when switching internal or external sampling frequency
    if (this.fs_kHz !== fsKHz || this.fs_API_hz !== fsAPIHz) {
      // Initialize the resampler for dec_API.c preparing resampling from fs_kHz to API_fs_Hz
      ret += this.resampler.init(smulbb(fsKHz, 1000), fsAPIHz);
      this.fs_API_hz = fsAPIHz;
    }
    if (this.fs_kHz !== fsKHz || frameLength !== this.frame_length) {
      if (fsKHz === 8) {
        this.pitch_contour_iCDF = this.nb_subfr === MAX_NB_SUBFR ? PITCH_CONTOUR_NB_ICDF : PITCH_CONTOUR_10_MS_NB_ICDF;
      } else {
        this.pitch_contour_iCDF = this.nb_subfr === MAX_NB_SUBFR ? PITCH_CONTOUR_ICDF : PITCH_CONTOUR_10_MS_ICDF;
      }
      if (this.fs_kHz !== fsKHz) {
        this.ltp_mem_length = smulbb(LTP_MEM_LENGTH_MS, fsKHz);
        if (fsKHz === 8 || fsKHz === 12) {
          this.LPC_order = MIN_LPC_ORDER;
          this.psNLSF_CB = NLSF_CB_NB_MB;
        } else {
          this.LPC_order = MAX_LPC_ORDER;
          this.psNLSF_CB = NLSF_CB_WB;
        }
        if (fsKHz === 16) this.pitch_lag_low_bits_iCDF = UNIFORM8_ICDF;
        else if (fsKHz === 12) this.pitch_lag_low_bits_iCDF = UNIFORM6_ICDF;
        else this.pitch_lag_low_bits_iCDF = UNIFORM4_ICDF;
        this.first_frame_after_reset = 1;
        this.lagPrev = 100;
        this.LastGainIndex = 10;
        this.prevSignalType = TYPE_NO_VOICE_ACTIVITY;
        this.outBuf.fill(0);
        this.sLPC_Q14_buf.fill(0);
      }
      this.fs_kHz = fsKHz;
      this.frame_length = frameLength;
    }
    return ret;
  }

  /**
   * silk_decode_indices: side information of one frame.
   * @param {EcDec} dec
   * @param {number} frameIndex
   * @param {number} decodeLBRR
   * @param {number} condCoding
   */
  decodeIndices(dec, frameIndex, decodeLBRR, condCoding) {
    const ix = this.indices;
    const cb = /** @type {typeof NLSF_CB_WB} */ (this.psNLSF_CB);
    // Decode signal type and quantizer offset
    let Ix;
    if (decodeLBRR || this.VAD_flags[frameIndex]) Ix = dec.icdf(TYPE_OFFSET_VAD_ICDF, 8) + 2;
    else Ix = dec.icdf(TYPE_OFFSET_NO_VAD_ICDF, 8);
    ix.signalType = Ix >> 1;
    ix.quantOffsetType = Ix & 1;
    // Decode gains
    if (condCoding === CODE_CONDITIONALLY) {
      // Conditional coding
      ix.GainsIndices[0] = dec.icdf(DELTA_GAIN_ICDF, 8);
    } else {
      // Independent coding, in two stages: MSB bits followed by 3 LSBs
      ix.GainsIndices[0] = dec.icdf(GAIN_ICDF, 8, ix.signalType * (N_LEVELS_QGAIN / 8)) << 3;
      ix.GainsIndices[0] += dec.icdf(UNIFORM8_ICDF, 8);
    }
    // Remaining subframes
    for (let i = 1; i < this.nb_subfr; i++) ix.GainsIndices[i] = dec.icdf(DELTA_GAIN_ICDF, 8);
    // Decode LSF Indices
    ix.NLSFIndices[0] = dec.icdf(cb.CB1_iCDF, 8, (ix.signalType >> 1) * cb.nVectors);
    nlsfUnpack(ecIx, predQ8, cb, ix.NLSFIndices[0]);
    for (let i = 0; i < cb.order; i++) {
      Ix = dec.icdf(cb.ec_iCDF, 8, ecIx[i]);
      if (Ix === 0) Ix -= dec.icdf(NLSF_EXT_ICDF, 8);
      else if (Ix === 2 * NLSF_QUANT_MAX_AMPLITUDE) Ix += dec.icdf(NLSF_EXT_ICDF, 8);
      ix.NLSFIndices[i + 1] = Ix - NLSF_QUANT_MAX_AMPLITUDE;
    }
    // Decode LSF interpolation factor
    if (this.nb_subfr === MAX_NB_SUBFR) ix.NLSFInterpCoef_Q2 = dec.icdf(NLSF_INTERPOLATION_FACTOR_ICDF, 8);
    else ix.NLSFInterpCoef_Q2 = 4;
    if (ix.signalType === TYPE_VOICED) {
      // Decode pitch lags: get lag index
      let decodeAbsoluteLagIndex = 1;
      if (condCoding === CODE_CONDITIONALLY && this.ec_prevSignalType === TYPE_VOICED) {
        // Decode Delta index
        let deltaLagIndex = dec.icdf(PITCH_DELTA_ICDF, 8);
        if (deltaLagIndex > 0) {
          deltaLagIndex -= 9;
          ix.lagIndex = ((this.ec_prevLagIndex + deltaLagIndex) << 16) >> 16;
          decodeAbsoluteLagIndex = 0;
        }
      }
      if (decodeAbsoluteLagIndex) {
        // Absolute decoding
        ix.lagIndex = (dec.icdf(PITCH_LAG_ICDF, 8) * (this.fs_kHz >> 1)) << 16 >> 16;
        ix.lagIndex = (ix.lagIndex + dec.icdf(this.pitch_lag_low_bits_iCDF, 8)) << 16 >> 16;
      }
      this.ec_prevLagIndex = ix.lagIndex;
      // Get contour index
      ix.contourIndex = dec.icdf(this.pitch_contour_iCDF, 8);
      // Decode LTP gains: decode PERIndex value
      ix.PERIndex = dec.icdf(LTP_PER_INDEX_ICDF, 8);
      for (let k = 0; k < this.nb_subfr; k++) ix.LTPIndex[k] = dec.icdf(LTP_GAIN_ICDF_PTRS[ix.PERIndex], 8);
      // Decode LTP scaling
      if (condCoding === CODE_INDEPENDENTLY) ix.LTP_scaleIndex = dec.icdf(LTPSCALE_ICDF, 8);
      else ix.LTP_scaleIndex = 0;
    }
    this.ec_prevSignalType = ix.signalType;
    // Decode seed
    ix.Seed = dec.icdf(UNIFORM4_ICDF, 8);
  }

  /**
   * silk_gains_dequant (decoder side) into ctrl.Gains_Q16.
   * @param {number} conditional
   */
  gainsDequant(conditional) {
    const ind = this.indices.GainsIndices;
    let prevInd = this.LastGainIndex;
    for (let k = 0; k < this.nb_subfr; k++) {
      if (k === 0 && conditional === 0) {
        // Gain index is not allowed to go down more than 16 steps (~21.8 dB)
        prevInd = Math.max(ind[k], prevInd - 16);
      } else {
        // Delta index
        const indTmp = ind[k] + MIN_DELTA_GAIN_QUANT;
        // Accumulate deltas
        const doubleStepSizeThreshold = 2 * MAX_DELTA_GAIN_QUANT - N_LEVELS_QGAIN + prevInd;
        if (indTmp > doubleStepSizeThreshold) prevInd += (indTmp << 1) - doubleStepSizeThreshold;
        else prevInd += indTmp;
      }
      prevInd = prevInd < 0 ? 0 : prevInd > N_LEVELS_QGAIN - 1 ? N_LEVELS_QGAIN - 1 : prevInd;
      // Scale and convert to linear scale
      ctrl.Gains_Q16[k] = log2lin(Math.min(smulwb(INV_SCALE_Q16, prevInd) + GAIN_OFFSET, 3967)); // 3967 = 31 in Q7
    }
    this.LastGainIndex = prevInd;
  }

  /** silk_decode_parameters: gains, LPC, pitch and LTP from the indices, into ctrl. */
  decodeParameters(condCoding) {
    const ix = this.indices;
    const order = this.LPC_order;
    // Dequant Gains
    this.gainsDequant(condCoding === CODE_CONDITIONALLY ? 1 : 0);
    // Decode NLSFs
    nlsfDecode(nlsfQ15, ix.NLSFIndices, /** @type {typeof NLSF_CB_WB} */ (this.psNLSF_CB));
    // Convert NLSF parameters to AR prediction filter coefficients
    nlsf2a(ctrl.PredCoef_Q12, MAX_LPC_ORDER, nlsfQ15, order);
    // If just reset, e.g., because internal Fs changed, do not allow interpolation
    // improves the case of packet loss in the first frame after a switch
    if (this.first_frame_after_reset === 1) ix.NLSFInterpCoef_Q2 = 4;
    if (ix.NLSFInterpCoef_Q2 < 4) {
      // Calculation of the interpolated NLSF0 vector from the interpolation factor,
      // the previous NLSF1, and the current NLSF1
      for (let i = 0; i < order; i++) {
        nlsf0Q15[i] = this.prevNLSF_Q15[i] + ((ix.NLSFInterpCoef_Q2 * (nlsfQ15[i] - this.prevNLSF_Q15[i])) >> 2);
      }
      // Convert NLSF parameters to AR prediction filter coefficients
      nlsf2a(ctrl.PredCoef_Q12, 0, nlsf0Q15, order);
    } else {
      // Copy LPC coefficients for first half from second half
      ctrl.PredCoef_Q12.copyWithin(0, MAX_LPC_ORDER, MAX_LPC_ORDER + order);
    }
    for (let i = 0; i < order; i++) this.prevNLSF_Q15[i] = nlsfQ15[i];
    // After a packet loss do BWE of LPC coefs
    if (this.lossCnt) {
      bwexpander(ctrl.PredCoef_Q12, 0, order, BWE_AFTER_LOSS_Q16);
      bwexpander(ctrl.PredCoef_Q12, MAX_LPC_ORDER, order, BWE_AFTER_LOSS_Q16);
    }
    if (ix.signalType === TYPE_VOICED) {
      // Decode pitch values
      this.decodePitch(ix.lagIndex, ix.contourIndex, ctrl.pitchL);
      // Decode Codebook Index: set pointer to start of codebook
      const cbk = LTP_VQ_PTRS_Q7[ix.PERIndex];
      for (let k = 0; k < this.nb_subfr; k++) {
        const I = ix.LTPIndex[k];
        for (let i = 0; i < LTP_ORDER; i++) ctrl.LTPCoef_Q14[k * LTP_ORDER + i] = cbk[I * LTP_ORDER + i] << 7;
      }
      // Decode LTP scaling
      ctrl.LTP_scale_Q14 = LTPSCALES_TABLE_Q14[ix.LTP_scaleIndex];
    } else {
      ctrl.pitchL.fill(0, 0, this.nb_subfr);
      ctrl.LTPCoef_Q14.fill(0, 0, LTP_ORDER * this.nb_subfr);
      ix.PERIndex = 0;
      ctrl.LTP_scale_Q14 = 0;
    }
  }

  /**
   * silk_decode_pitch
   * @param {number} lagIndex
   * @param {number} contourIndex
   * @param {Int32Array} pitchLags out
   */
  decodePitch(lagIndex, contourIndex, pitchLags) {
    const fsKHz = this.fs_kHz;
    const nbSubfr = this.nb_subfr;
    let cb, cbkSize;
    if (fsKHz === 8) {
      if (nbSubfr === MAX_NB_SUBFR) {
        cb = CB_LAGS_STAGE2;
        cbkSize = PE_NB_CBKS_STAGE2_EXT;
      } else {
        cb = CB_LAGS_STAGE2_10_MS;
        cbkSize = PE_NB_CBKS_STAGE2_10MS;
      }
    } else if (nbSubfr === MAX_NB_SUBFR) {
      cb = CB_LAGS_STAGE3;
      cbkSize = PE_NB_CBKS_STAGE3_MAX;
    } else {
      cb = CB_LAGS_STAGE3_10_MS;
      cbkSize = PE_NB_CBKS_STAGE3_10MS;
    }
    const minLag = smulbb(PE_MIN_LAG_MS, fsKHz);
    const maxLag = smulbb(PE_MAX_LAG_MS, fsKHz);
    const lag = minLag + lagIndex;
    for (let k = 0; k < nbSubfr; k++) {
      const p = lag + cb[k * cbkSize + contourIndex];
      pitchLags[k] = p > maxLag ? maxLag : p < minLag ? minLag : p;
    }
  }

  /**
   * silk_decode_core: inverse NSQ, LTP and LPC synthesis into xq.
   * @param {Int16Array} xq @param {number} xo
   */
  decodeCore(xq, xo) {
    const ix = this.indices;
    const order = this.LPC_order;
    const subfr = this.subfr_length;
    const ltpMem = this.ltp_mem_length;
    const exc = this.exc_Q14;
    const offsetQ10 = QUANTIZATION_OFFSETS_Q10[(ix.signalType >> 1) * 2 + ix.quantOffsetType];
    const nlsfInterpolationFlag = ix.NLSFInterpCoef_Q2 < 1 << 2 ? 1 : 0;
    // Decode excitation
    let randSeed = ix.Seed;
    for (let i = 0; i < this.frame_length; i++) {
      randSeed = silkRand(randSeed);
      let e = pulses[i] << 14;
      if (e > 0) e -= QUANT_LEVEL_ADJUST_Q10 << 4;
      else if (e < 0) e += QUANT_LEVEL_ADJUST_Q10 << 4;
      e += offsetQ10 << 4;
      if (randSeed < 0) e = -e;
      exc[i] = e;
      randSeed = (randSeed + pulses[i]) | 0;
    }
    // Copy LPC state
    for (let i = 0; i < MAX_LPC_ORDER; i++) sLPCQ14[i] = this.sLPC_Q14_buf[i];
    let pexc = 0;
    let pxq = xo;
    let sLTPBufIdx = ltpMem;
    let lag = 0;
    // Loop over subframes
    for (let k = 0; k < this.nb_subfr; k++) {
      const ao = (k >> 1) * MAX_LPC_ORDER;
      for (let i = 0; i < order; i++) AQ12tmp[i] = ctrl.PredCoef_Q12[ao + i];
      const bo = k * LTP_ORDER;
      const B = ctrl.LTPCoef_Q14;
      let signalType = ix.signalType;
      const gainQ10 = ctrl.Gains_Q16[k] >> 6;
      let invGainQ31 = inverse32VarQ(ctrl.Gains_Q16[k], 47);
      // Calculate gain adjustment factor
      let gainAdjQ16;
      if (ctrl.Gains_Q16[k] !== this.prev_gain_Q16) {
        gainAdjQ16 = div32VarQ(this.prev_gain_Q16, ctrl.Gains_Q16[k], 16);
        // Scale short term state
        for (let i = 0; i < MAX_LPC_ORDER; i++) sLPCQ14[i] = smulww(gainAdjQ16, sLPCQ14[i]);
      } else {
        gainAdjQ16 = 1 << 16;
      }
      // Save inv_gain
      this.prev_gain_Q16 = ctrl.Gains_Q16[k];
      // Avoid abrupt transition from voiced PLC to unvoiced normal decoding
      if (this.lossCnt && this.prevSignalType === TYPE_VOICED && ix.signalType !== TYPE_VOICED && k < MAX_NB_SUBFR / 2) {
        B.fill(0, bo, bo + LTP_ORDER);
        B[bo + (LTP_ORDER >> 1)] = 4096; // SILK_FIX_CONST( 0.25, 14 )
        signalType = TYPE_VOICED;
        ctrl.pitchL[k] = this.lagPrev;
      }
      if (signalType === TYPE_VOICED) {
        // Voiced
        lag = ctrl.pitchL[k];
        // Re-whitening
        if (k === 0 || (k === 2 && nlsfInterpolationFlag)) {
          // Rewhiten with new A coefs
          const startIdx = ltpMem - lag - order - (LTP_ORDER >> 1);
          if (k === 2) {
            for (let i = 0; i < 2 * subfr; i++) this.outBuf[ltpMem + i] = xq[xo + i];
          }
          lpcAnalysisFilter(sLTP, startIdx, this.outBuf, startIdx + k * subfr, ctrl.PredCoef_Q12, ao, ltpMem - startIdx, order);
          // After rewhitening the LTP state is unscaled
          if (k === 0) {
            // Do LTP downscaling to reduce inter-packet dependency
            invGainQ31 = smulwb(invGainQ31, ctrl.LTP_scale_Q14) << 2;
          }
          for (let i = 0; i < lag + (LTP_ORDER >> 1); i++) {
            sLTPQ15[sLTPBufIdx - i - 1] = smulwb(invGainQ31, sLTP[ltpMem - i - 1]);
          }
        } else if (gainAdjQ16 !== 1 << 16) {
          // Update LTP state when Gain changes
          for (let i = 0; i < lag + (LTP_ORDER >> 1); i++) {
            sLTPQ15[sLTPBufIdx - i - 1] = smulww(gainAdjQ16, sLTPQ15[sLTPBufIdx - i - 1]);
          }
        }
      }
      // Long-term prediction
      /** @type {Int32Array} */
      let pres;
      let po;
      if (signalType === TYPE_VOICED) {
        // Set up pointer
        let p = sLTPBufIdx - lag + (LTP_ORDER >> 1);
        const b0 = B[bo], b1 = B[bo + 1], b2 = B[bo + 2], b3 = B[bo + 3], b4 = B[bo + 4];
        for (let i = 0; i < subfr; i++) {
          // Unrolled loop
          // Avoids introducing a bias because silk_SMLAWB() always rounds to -inf
          let ltpPredQ13 = 2;
          ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[p], b0);
          ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[p - 1], b1);
          ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[p - 2], b2);
          ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[p - 3], b3);
          ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[p - 4], b4);
          p++;
          // Generate LPC excitation
          resQ14[i] = (exc[pexc + i] + (ltpPredQ13 << 1)) | 0;
          // Update states
          sLTPQ15[sLTPBufIdx] = resQ14[i] << 1;
          sLTPBufIdx++;
        }
        pres = resQ14;
        po = 0;
      } else {
        pres = exc;
        po = pexc;
      }
      for (let i = 0; i < subfr; i++) {
        // Short-term prediction
        // Avoids introducing a bias because silk_SMLAWB() always rounds to -inf
        let lpcPredQ10 = order >> 1;
        for (let j = 0; j < order; j++) lpcPredQ10 = smlawb(lpcPredQ10, sLPCQ14[MAX_LPC_ORDER + i - j - 1], AQ12tmp[j]);
        // Add prediction to LPC excitation
        sLPCQ14[MAX_LPC_ORDER + i] = addSat32(pres[po + i], lshiftSat32(lpcPredQ10, 4));
        // Scale with gain
        xq[pxq + i] = sat16(rshiftRound(smulww(sLPCQ14[MAX_LPC_ORDER + i], gainQ10), 8));
      }
      // Update LPC filter state
      sLPCQ14.copyWithin(0, subfr, subfr + MAX_LPC_ORDER);
      pexc += subfr;
      pxq += subfr;
    }
    // Save LPC state
    for (let i = 0; i < MAX_LPC_ORDER; i++) this.sLPC_Q14_buf[i] = sLPCQ14[i];
  }

  /** silk_PLC_Reset */
  plcReset() {
    this.PLC_pitchL_Q8 = this.frame_length << (8 - 1);
    this.PLC_prevGain_Q16[0] = 1 << 16;
    this.PLC_prevGain_Q16[1] = 1 << 16;
    this.PLC_subfr_length = 20;
    this.PLC_nb_subfr = 2;
  }

  /**
   * silk_PLC: update the concealment state from a good frame, or conceal a
   * lost one into frame.
   * @param {Int16Array} frame @param {number} fo
   * @param {number} lost
   */
  plc(frame, fo, lost) {
    // PLC control function
    if (this.fs_kHz !== this.PLC_fs_kHz) {
      this.plcReset();
      this.PLC_fs_kHz = this.fs_kHz;
    }
    if (lost) {
      // Generate Signal
      this.plcConceal(frame, fo);
      this.lossCnt++;
    } else {
      // Update state
      this.plcUpdate();
    }
  }

  /** silk_PLC_update */
  plcUpdate() {
    const nb = this.nb_subfr;
    // Update parameters used in case of packet loss
    this.prevSignalType = this.indices.signalType;
    let ltpGainQ14 = 0;
    if (this.indices.signalType === TYPE_VOICED) {
      // Find the parameters for the last subframe which contains a pitch pulse
      for (let j = 0; j * this.subfr_length < ctrl.pitchL[nb - 1]; j++) {
        if (j === nb) break;
        let temp = 0;
        for (let i = 0; i < LTP_ORDER; i++) temp += ctrl.LTPCoef_Q14[(nb - 1 - j) * LTP_ORDER + i];
        if (temp > ltpGainQ14) {
          ltpGainQ14 = temp;
          for (let i = 0; i < LTP_ORDER; i++) this.PLC_LTPCoef_Q14[i] = ctrl.LTPCoef_Q14[smulbb(nb - 1 - j, LTP_ORDER) + i];
          this.PLC_pitchL_Q8 = ctrl.pitchL[nb - 1 - j] << 8;
        }
      }
      this.PLC_LTPCoef_Q14.fill(0);
      this.PLC_LTPCoef_Q14[LTP_ORDER >> 1] = ltpGainQ14;
      // Limit LT coefs
      if (ltpGainQ14 < V_PITCH_GAIN_START_MIN_Q14) {
        const scaleQ10 = ((V_PITCH_GAIN_START_MIN_Q14 << 10) / Math.max(ltpGainQ14, 1)) | 0;
        for (let i = 0; i < LTP_ORDER; i++) this.PLC_LTPCoef_Q14[i] = smulbb(this.PLC_LTPCoef_Q14[i], scaleQ10) >> 10;
      } else if (ltpGainQ14 > V_PITCH_GAIN_START_MAX_Q14) {
        const scaleQ14 = ((V_PITCH_GAIN_START_MAX_Q14 << 14) / Math.max(ltpGainQ14, 1)) | 0;
        for (let i = 0; i < LTP_ORDER; i++) this.PLC_LTPCoef_Q14[i] = smulbb(this.PLC_LTPCoef_Q14[i], scaleQ14) >> 14;
      }
    } else {
      this.PLC_pitchL_Q8 = smulbb(this.fs_kHz, 18) << 8;
      this.PLC_LTPCoef_Q14.fill(0);
    }
    // Save LPC coefficients
    for (let i = 0; i < this.LPC_order; i++) this.PLC_prevLPC_Q12[i] = ctrl.PredCoef_Q12[MAX_LPC_ORDER + i];
    this.PLC_prevLTP_scale_Q14 = ctrl.LTP_scale_Q14;
    // Save last two gains
    this.PLC_prevGain_Q16[0] = ctrl.Gains_Q16[nb - 2];
    this.PLC_prevGain_Q16[1] = ctrl.Gains_Q16[nb - 1];
    this.PLC_subfr_length = this.subfr_length;
    this.PLC_nb_subfr = nb;
  }

  /**
   * silk_PLC_conceal
   * @param {Int16Array} frame @param {number} fo
   */
  plcConceal(frame, fo) {
    const order = this.LPC_order;
    const ltpMem = this.ltp_mem_length;
    const subfr = this.subfr_length;
    const exc = this.exc_Q14;
    const B = this.PLC_LTPCoef_Q14;
    const A = AQ12tmp;
    prevGainQ10[0] = this.PLC_prevGain_Q16[0] >> 6;
    prevGainQ10[1] = this.PLC_prevGain_Q16[1] >> 6;
    if (this.first_frame_after_reset) this.PLC_prevLPC_Q12.fill(0);
    // silk_PLC_energy: find random noise component
    // Scale previous excitation signal
    for (let k = 0; k < 2; k++) {
      for (let i = 0; i < subfr; i++) {
        excBuf[k * subfr + i] = sat16(smulww(exc[i + (k + this.nb_subfr - 2) * subfr], prevGainQ10[k]) >> 8);
      }
    }
    // Find the subframe with lowest energy of the last two and use that as random noise generator
    sumSqrShift(energyA, excBuf, 0, subfr);
    sumSqrShift(energyB, excBuf, subfr, subfr);
    let randOff;
    if (energyA.energy >> energyB.shift < energyB.energy >> energyA.shift) {
      // First sub-frame has lowest energy
      randOff = Math.max(0, (this.PLC_nb_subfr - 1) * this.PLC_subfr_length - RAND_BUF_SIZE);
    } else {
      // Second sub-frame has lowest energy
      randOff = Math.max(0, this.PLC_nb_subfr * this.PLC_subfr_length - RAND_BUF_SIZE);
    }
    // Set up Gain to random noise component
    let randScaleQ14 = this.PLC_randScale_Q14;
    // Set up attenuation gains
    const harmGainQ15 = HARM_ATT_Q15[Math.min(NB_ATT - 1, this.lossCnt)];
    let randGainQ15;
    if (this.prevSignalType === TYPE_VOICED) randGainQ15 = PLC_RAND_ATTENUATE_V_Q15[Math.min(NB_ATT - 1, this.lossCnt)];
    else randGainQ15 = PLC_RAND_ATTENUATE_UV_Q15[Math.min(NB_ATT - 1, this.lossCnt)];
    // LPC concealment. Apply BWE to previous LPC
    bwexpander(this.PLC_prevLPC_Q12, 0, order, BWE_COEF_Q16);
    // Preload LPC coefficients to array on stack. Gives small performance gain
    for (let i = 0; i < order; i++) A[i] = this.PLC_prevLPC_Q12[i];
    // First Lost frame
    if (this.lossCnt === 0) {
      randScaleQ14 = 1 << 14;
      // Reduce random noise Gain for voiced frames
      if (this.prevSignalType === TYPE_VOICED) {
        for (let i = 0; i < LTP_ORDER; i++) randScaleQ14 = ((randScaleQ14 - B[i]) << 16) >> 16;
        randScaleQ14 = Math.max(3277, randScaleQ14); // 0.2
        randScaleQ14 = (smulbb(randScaleQ14, this.PLC_prevLTP_scale_Q14) >> 14) << 16 >> 16;
      } else {
        // Reduce random noise for unvoiced frames with high LPC gain
        const invGainQ30 = lpcInversePredGain(this.PLC_prevLPC_Q12, 0, order);
        let downScaleQ30 = Math.min((1 << 30) >> LOG2_INV_LPC_GAIN_HIGH_THRES, invGainQ30);
        downScaleQ30 = Math.max((1 << 30) >> LOG2_INV_LPC_GAIN_LOW_THRES, downScaleQ30);
        downScaleQ30 <<= LOG2_INV_LPC_GAIN_HIGH_THRES;
        randGainQ15 = smulwb(downScaleQ30, randGainQ15) >> 14;
      }
    }
    let randSeed = this.PLC_rand_seed;
    let lag = rshiftRound(this.PLC_pitchL_Q8, 8);
    let sLTPBufIdx = ltpMem;
    // Rewhiten LTP state
    let idx = ltpMem - lag - order - (LTP_ORDER >> 1);
    lpcAnalysisFilter(sLTP, idx, this.outBuf, idx, A, 0, ltpMem - idx, order);
    // Scale LTP state
    let invGainQ30 = inverse32VarQ(this.PLC_prevGain_Q16[1], 46);
    invGainQ30 = Math.min(invGainQ30, 0x7fffffff >> 1);
    for (let i = idx + order; i < ltpMem; i++) sLTPQ15[i] = smulwb(invGainQ30, sLTP[i]);
    // LTP synthesis filtering
    for (let k = 0; k < this.nb_subfr; k++) {
      // Set up pointer
      let p = sLTPBufIdx - lag + (LTP_ORDER >> 1);
      for (let i = 0; i < subfr; i++) {
        // Unrolled loop
        // Avoids introducing a bias because silk_SMLAWB() always rounds to -inf
        let ltpPredQ12 = 2;
        ltpPredQ12 = smlawb(ltpPredQ12, sLTPQ15[p], B[0]);
        ltpPredQ12 = smlawb(ltpPredQ12, sLTPQ15[p - 1], B[1]);
        ltpPredQ12 = smlawb(ltpPredQ12, sLTPQ15[p - 2], B[2]);
        ltpPredQ12 = smlawb(ltpPredQ12, sLTPQ15[p - 3], B[3]);
        ltpPredQ12 = smlawb(ltpPredQ12, sLTPQ15[p - 4], B[4]);
        p++;
        // Generate LPC excitation
        randSeed = silkRand(randSeed);
        idx = (randSeed >> 25) & RAND_BUF_MASK;
        sLTPQ15[sLTPBufIdx] = smlawb(ltpPredQ12, exc[randOff + idx], randScaleQ14) << 2;
        sLTPBufIdx++;
      }
      // Gradually reduce LTP gain
      for (let j = 0; j < LTP_ORDER; j++) B[j] = smulbb(harmGainQ15, B[j]) >> 15;
      // Gradually reduce excitation gain
      randScaleQ14 = (smulbb(randScaleQ14, randGainQ15) >> 15) << 16 >> 16;
      // Slowly increase pitch lag
      this.PLC_pitchL_Q8 = smlawb(this.PLC_pitchL_Q8, this.PLC_pitchL_Q8, PITCH_DRIFT_FAC_Q16);
      this.PLC_pitchL_Q8 = Math.min(this.PLC_pitchL_Q8, smulbb(MAX_PITCH_LAG_MS, this.fs_kHz) << 8);
      lag = rshiftRound(this.PLC_pitchL_Q8, 8);
    }
    // LPC synthesis filtering
    const s = ltpMem - MAX_LPC_ORDER;
    // Copy LPC state
    for (let i = 0; i < MAX_LPC_ORDER; i++) sLTPQ15[s + i] = this.sLPC_Q14_buf[i];
    for (let i = 0; i < this.frame_length; i++) {
      // partly unrolled
      // Avoids introducing a bias because silk_SMLAWB() always rounds to -inf
      let lpcPredQ10 = order >> 1;
      for (let j = 0; j < order; j++) lpcPredQ10 = smlawb(lpcPredQ10, sLTPQ15[s + MAX_LPC_ORDER + i - j - 1], A[j]);
      // Add prediction to LPC excitation
      sLTPQ15[s + MAX_LPC_ORDER + i] = addSat32(sLTPQ15[s + MAX_LPC_ORDER + i], lshiftSat32(lpcPredQ10, 4));
      // Scale with Gain
      frame[fo + i] = sat16(rshiftRound(smulww(sLTPQ15[s + MAX_LPC_ORDER + i], prevGainQ10[1]), 8));
    }
    // Save LPC state
    for (let i = 0; i < MAX_LPC_ORDER; i++) this.sLPC_Q14_buf[i] = sLTPQ15[s + this.frame_length + i];
    // Update states
    this.PLC_rand_seed = randSeed;
    this.PLC_randScale_Q14 = randScaleQ14;
    for (let i = 0; i < MAX_NB_SUBFR; i++) ctrl.pitchL[i] = lag;
  }

  /**
   * silk_PLC_glue_frames: smooth the joint of concealed and good frames.
   * @param {Int16Array} frame @param {number} fo
   * @param {number} length
   */
  plcGlueFrames(frame, fo, length) {
    if (this.lossCnt) {
      // Calculate energy in concealed residual
      sumSqrShift(energyA, frame, fo, length);
      this.PLC_conc_energy = energyA.energy;
      this.PLC_conc_energy_shift = energyA.shift;
      this.PLC_last_frame_lost = 1;
    } else {
      if (this.PLC_last_frame_lost) {
        // Calculate residual in decoded signal if last frame was lost
        sumSqrShift(energyA, frame, fo, length);
        let energy = energyA.energy;
        const energyShift = energyA.shift;
        // Normalize energies
        if (energyShift > this.PLC_conc_energy_shift) {
          this.PLC_conc_energy >>= energyShift - this.PLC_conc_energy_shift;
        } else if (energyShift < this.PLC_conc_energy_shift) {
          energy >>= this.PLC_conc_energy_shift - energyShift;
        }
        // Fade in the energy difference
        if (energy > this.PLC_conc_energy) {
          const LZ = Math.clz32(this.PLC_conc_energy) - 1;
          this.PLC_conc_energy <<= LZ;
          energy >>= Math.max(24 - LZ, 0);
          const fracQ24 = (this.PLC_conc_energy / Math.max(energy, 1)) | 0;
          let gainQ16 = sqrtApprox(fracQ24) << 4;
          let slopeQ16 = (((1 << 16) - gainQ16) / length) | 0;
          // Make slope 4x steeper to avoid missing onsets after DTX
          slopeQ16 <<= 2;
          for (let i = 0; i < length; i++) {
            frame[fo + i] = smulwb(gainQ16, frame[fo + i]);
            gainQ16 += slopeQ16;
            if (gainQ16 > 1 << 16) break;
          }
        }
      }
      this.PLC_last_frame_lost = 0;
    }
  }

  /** silk_CNG_Reset */
  cngReset() {
    const step = (0x7fff / (this.LPC_order + 1)) | 0;
    let acc = 0;
    for (let i = 0; i < this.LPC_order; i++) {
      acc += step;
      this.CNG_smth_NLSF_Q15[i] = acc;
    }
    this.CNG_smth_Gain_Q16 = 0;
    this.CNG_rand_seed = 3176576;
  }

  /**
   * silk_CNG: update the comfort noise estimate, and add comfort noise to a
   * concealed frame.
   * @param {Int16Array} frame @param {number} fo
   * @param {number} length
   */
  cng(frame, fo, length) {
    const order = this.LPC_order;
    if (this.fs_kHz !== this.CNG_fs_kHz) {
      // Reset state
      this.cngReset();
      this.CNG_fs_kHz = this.fs_kHz;
    }
    if (this.lossCnt === 0 && this.prevSignalType === TYPE_NO_VOICE_ACTIVITY) {
      // Update CNG parameters
      // Smoothing of LSF's
      for (let i = 0; i < order; i++) {
        this.CNG_smth_NLSF_Q15[i] += smulwb(this.prevNLSF_Q15[i] - this.CNG_smth_NLSF_Q15[i], CNG_NLSF_SMTH_Q16);
      }
      // Find the subframe with the highest gain
      let maxGainQ16 = 0;
      let subfr = 0;
      for (let i = 0; i < this.nb_subfr; i++) {
        if (ctrl.Gains_Q16[i] > maxGainQ16) {
          maxGainQ16 = ctrl.Gains_Q16[i];
          subfr = i;
        }
      }
      // Update CNG excitation buffer with excitation from this subframe
      const sl = this.subfr_length;
      this.CNG_exc_buf_Q14.copyWithin(sl, 0, (this.nb_subfr - 1) * sl);
      for (let i = 0; i < sl; i++) this.CNG_exc_buf_Q14[i] = this.exc_Q14[subfr * sl + i];
      // Smooth gains
      for (let i = 0; i < this.nb_subfr; i++) {
        this.CNG_smth_Gain_Q16 = (this.CNG_smth_Gain_Q16 + smulwb((ctrl.Gains_Q16[i] - this.CNG_smth_Gain_Q16) | 0, CNG_GAIN_SMTH_Q16)) | 0;
        // If the smoothed gain is 3 dB greater than this subframe's gain, use this subframe's gain to adapt faster.
        if (smulww(this.CNG_smth_Gain_Q16, CNG_GAIN_SMTH_THRESHOLD_Q16) > ctrl.Gains_Q16[i]) {
          this.CNG_smth_Gain_Q16 = ctrl.Gains_Q16[i];
        }
      }
    }
    // Add CNG when packet is lost or during DTX
    if (this.lossCnt) {
      const sig = cngSigQ14;
      // Generate CNG excitation
      let gainQ16 = smulww(this.PLC_randScale_Q14, this.PLC_prevGain_Q16[1]);
      const smth = this.CNG_smth_Gain_Q16;
      if (gainQ16 >= 1 << 21 || smth > 1 << 23) {
        gainQ16 = Math.imul(gainQ16 >> 16, gainQ16 >> 16);
        gainQ16 = (Math.imul(smth >> 16, smth >> 16) - (gainQ16 << 5)) | 0;
        gainQ16 = sqrtApprox(gainQ16) << 16;
      } else {
        gainQ16 = smulww(gainQ16, gainQ16);
        gainQ16 = (smulww(smth, smth) - (gainQ16 << 5)) | 0;
        gainQ16 = sqrtApprox(gainQ16) << 8;
      }
      const gainQ10 = gainQ16 >> 6;
      // silk_CNG_exc
      let excMask = CNG_BUF_MASK_MAX;
      while (excMask > length) excMask >>= 1;
      let seed = this.CNG_rand_seed;
      for (let i = 0; i < length; i++) {
        seed = silkRand(seed);
        sig[MAX_LPC_ORDER + i] = this.CNG_exc_buf_Q14[(seed >> 24) & excMask];
      }
      this.CNG_rand_seed = seed;
      // Convert CNG NLSF to filter representation
      nlsf2a(AQ12tmp, 0, this.CNG_smth_NLSF_Q15, order);
      // Generate CNG signal, by synthesis filtering
      for (let i = 0; i < MAX_LPC_ORDER; i++) sig[i] = this.CNG_synth_state[i];
      for (let i = 0; i < length; i++) {
        // Avoids introducing a bias because silk_SMLAWB() always rounds to -inf
        let lpcPredQ10 = order >> 1;
        for (let j = 0; j < order; j++) lpcPredQ10 = smlawb(lpcPredQ10, sig[MAX_LPC_ORDER + i - j - 1], AQ12tmp[j]);
        // Update states
        sig[MAX_LPC_ORDER + i] = addSat32(sig[MAX_LPC_ORDER + i], lshiftSat32(lpcPredQ10, 4));
        // Scale with Gain and add to input signal
        frame[fo + i] = sat16(frame[fo + i] + sat16(rshiftRound(smulww(sig[MAX_LPC_ORDER + i], gainQ10), 8)));
      }
      for (let i = 0; i < MAX_LPC_ORDER; i++) this.CNG_synth_state[i] = sig[length + i];
    } else {
      this.CNG_synth_state.fill(0, 0, order);
    }
  }

  /**
   * silk_decode_pulses: excitation pulses of one frame into the pulses scratch.
   * @param {EcDec} dec
   */
  decodePulses(dec) {
    const signalType = this.indices.signalType;
    const quantOffsetType = this.indices.quantOffsetType;
    const frameLength = this.frame_length;
    // Decode rate level
    const rateLevelIndex = dec.icdf(RATE_LEVELS_ICDF, 8, (signalType >> 1) * (N_RATE_LEVELS - 1));
    // Calculate number of shell blocks
    let iter = frameLength >> LOG2_SHELL_CODEC_FRAME_LENGTH;
    if (iter * SHELL_CODEC_FRAME_LENGTH < frameLength) iter++; // only for 10 ms @ 12 kHz
    // Sum-Weighted-Pulses Decoding
    const cdfOff = rateLevelIndex * (SILK_MAX_PULSES + 2);
    for (let i = 0; i < iter; i++) {
      nLshifts[i] = 0;
      sumPulses[i] = dec.icdf(PULSES_PER_BLOCK_ICDF, 8, cdfOff);
      // LSB indication
      while (sumPulses[i] === SILK_MAX_PULSES + 1) {
        nLshifts[i]++;
        // When we've already got 10 LSBs, we shift the table to not allow (SILK_MAX_PULSES + 1)
        sumPulses[i] = dec.icdf(PULSES_PER_BLOCK_ICDF, 8, (N_RATE_LEVELS - 1) * (SILK_MAX_PULSES + 2) + (nLshifts[i] === 10 ? 1 : 0));
      }
    }
    // Shell decoding
    for (let i = 0; i < iter; i++) {
      if (sumPulses[i] > 0) shellDecoder(pulses, i * SHELL_CODEC_FRAME_LENGTH, dec, sumPulses[i]);
      else pulses.fill(0, i * SHELL_CODEC_FRAME_LENGTH, (i + 1) * SHELL_CODEC_FRAME_LENGTH);
    }
    // LSB Decoding
    for (let i = 0; i < iter; i++) {
      if (nLshifts[i] > 0) {
        const nLS = nLshifts[i];
        const p = i * SHELL_CODEC_FRAME_LENGTH;
        for (let k = 0; k < SHELL_CODEC_FRAME_LENGTH; k++) {
          let absQ = pulses[p + k];
          for (let j = 0; j < nLS; j++) {
            absQ <<= 1;
            absQ += dec.icdf(LSB_ICDF, 8);
          }
          pulses[p + k] = absQ;
        }
        // Mark the number of pulses non-zero for sign decoding.
        sumPulses[i] |= nLS << 5;
      }
    }
    // Decode and add signs to pulse signal: silk_decode_signs
    const signOff = smulbb(7, quantOffsetType + (signalType << 1));
    const blocks = (frameLength + SHELL_CODEC_FRAME_LENGTH / 2) >> LOG2_SHELL_CODEC_FRAME_LENGTH;
    signIcdf[1] = 0;
    for (let i = 0; i < blocks; i++) {
      const p = sumPulses[i];
      if (p > 0) {
        signIcdf[0] = SIGN_ICDF[signOff + Math.min(p & 0x1f, 6)];
        const q = i * SHELL_CODEC_FRAME_LENGTH;
        for (let j = 0; j < SHELL_CODEC_FRAME_LENGTH; j++) {
          if (pulses[q + j] > 0) {
            // silk_dec_map(a) = 2a - 1
            pulses[q + j] *= (dec.icdf(signIcdf, 8) << 1) - 1;
          }
        }
      }
    }
  }

  /**
   * silk_decode_frame: decode (or conceal) one frame into pOut.
   * @param {EcDec | null} dec
   * @param {Int16Array} pOut @param {number} po
   * @param {number} lostFlag
   * @param {number} condCoding
   * @returns {number} frame length (samples)
   */
  decodeFrame(dec, pOut, po, lostFlag, condCoding) {
    const L = this.frame_length;
    ctrl.LTP_scale_Q14 = 0;
    if (lostFlag === FLAG_DECODE_NORMAL || (lostFlag === FLAG_DECODE_LBRR && this.LBRR_flags[this.nFramesDecoded] === 1)) {
      const d = /** @type {EcDec} */ (dec);
      // Decode quantization indices of side info
      this.decodeIndices(d, this.nFramesDecoded, lostFlag, condCoding);
      // Decode quantization indices of excitation
      this.decodePulses(d);
      // Decode parameters and pulse signal
      this.decodeParameters(condCoding);
      // Run inverse NSQ
      this.decodeCore(pOut, po);
      // Update output buffer.
      const mvLen = this.ltp_mem_length - this.frame_length;
      this.outBuf.copyWithin(0, this.frame_length, this.frame_length + mvLen);
      for (let i = 0; i < this.frame_length; i++) this.outBuf[mvLen + i] = pOut[po + i];
      // Update PLC state
      this.plc(pOut, po, 0);
      this.lossCnt = 0;
      this.prevSignalType = this.indices.signalType;
      // A frame has been decoded without errors
      this.first_frame_after_reset = 0;
    } else {
      // Handle packet loss by extrapolation
      this.plc(pOut, po, 1);
      // Update output buffer.
      const mvLen = this.ltp_mem_length - this.frame_length;
      this.outBuf.copyWithin(0, this.frame_length, this.frame_length + mvLen);
      for (let i = 0; i < this.frame_length; i++) this.outBuf[mvLen + i] = pOut[po + i];
    }
    // Comfort noise generation / estimation
    this.cng(pOut, po, L);
    // Ensure smooth connection of extrapolated and good frames
    this.plcGlueFrames(pOut, po, L);
    // Update some decoder state variables
    this.lagPrev = ctrl.pitchL[this.nb_subfr - 1];
    return L;
  }
}

/**
 * silk_shell_decoder: 16 pulse amplitudes summing to pulses4.
 * @param {Int16Array} pulses0 @param {number} o
 * @param {EcDec} dec
 * @param {number} pulses4
 */
function shellDecoder(pulses0, o, dec, pulses4) {
  decodeSplit(pulses3, 0, dec, pulses4, SHELL_CODE_TABLE3);
  decodeSplit(pulses2, 0, dec, pulses3[0], SHELL_CODE_TABLE2);
  decodeSplit(pulses1, 0, dec, pulses2[0], SHELL_CODE_TABLE1);
  decodeSplit(pulses0, o, dec, pulses1[0], SHELL_CODE_TABLE0);
  decodeSplit(pulses0, o + 2, dec, pulses1[1], SHELL_CODE_TABLE0);
  decodeSplit(pulses1, 2, dec, pulses2[1], SHELL_CODE_TABLE1);
  decodeSplit(pulses0, o + 4, dec, pulses1[2], SHELL_CODE_TABLE0);
  decodeSplit(pulses0, o + 6, dec, pulses1[3], SHELL_CODE_TABLE0);
  decodeSplit(pulses2, 2, dec, pulses3[1], SHELL_CODE_TABLE2);
  decodeSplit(pulses1, 4, dec, pulses2[2], SHELL_CODE_TABLE1);
  decodeSplit(pulses0, o + 8, dec, pulses1[4], SHELL_CODE_TABLE0);
  decodeSplit(pulses0, o + 10, dec, pulses1[5], SHELL_CODE_TABLE0);
  decodeSplit(pulses1, 6, dec, pulses2[3], SHELL_CODE_TABLE1);
  decodeSplit(pulses0, o + 12, dec, pulses1[6], SHELL_CODE_TABLE0);
  decodeSplit(pulses0, o + 14, dec, pulses1[7], SHELL_CODE_TABLE0);
}

/**
 * decode_split: split p pulses between two children.
 * @param {Int16Array} child @param {number} c children at c and c + 1
 * @param {EcDec} dec
 * @param {number} p
 * @param {Uint8Array} table
 */
function decodeSplit(child, c, dec, p, table) {
  if (p > 0) {
    child[c] = dec.icdf(table, 8, SHELL_CODE_TABLE_OFFSETS[p]);
    child[c + 1] = p - child[c];
  } else {
    child[c] = 0;
    child[c + 1] = 0;
  }
}
