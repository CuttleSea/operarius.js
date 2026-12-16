// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The SILK encoder (float version): the API (enc_API.c, init_encoder.c,
// check_control_input.c), the codec control (control_codec.c,
// control_SNR.c, control_audio_bandwidth.c), the frame encoder with its rate
// control loop (float/encode_frame_FLP.c) and the encoder resampler
// (resampler.c with the encoder's input delays).
// Ported from libopus 1.6.1. In-band FEC (LBRR) and DTX are not used by the
// Opus encoder of this library, so their state stays off; the bitstream
// fields that signal them are written as libopus writes them when they are
// off.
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

import { EcEnc } from '../core/entenc.js';
import { lin2log, lshiftSat32, smulbb, smulwb, smlawb, rshiftRound, limit } from './macros.js';
import {
  NLSF_CB_NB_MB, NLSF_CB_WB, PITCH_CONTOUR_ICDF, PITCH_CONTOUR_NB_ICDF, PITCH_CONTOUR_10_MS_ICDF,
  PITCH_CONTOUR_10_MS_NB_ICDF, QUANTIZATION_OFFSETS_Q10, UNIFORM4_ICDF, UNIFORM6_ICDF, UNIFORM8_ICDF,
} from './tables.js';
import { NLSF_CB_NB_MB_EC_RATES_Q5, NLSF_CB_WB_EC_RATES_Q5, TARGET_RATE_MB_21, TARGET_RATE_NB_21,
  TARGET_RATE_WB_21 } from './enc_tables.js';
import {
  CODE_CONDITIONALLY, CODE_INDEPENDENTLY, CODE_INDEPENDENTLY_NO_LTP_SCALING, LpState, SideInfoIndices,
  StereoEncState, TYPE_NO_VOICE_ACTIVITY, TYPE_UNVOICED, VadState, encodeIndices, encodePulses, gainsID,
  gainsQuant, hpVariableCutoff, lpVariableCutoff, stereoEncodeMidOnly, stereoEncodePred, stereoLRtoMS,
  vadGetSAQ8,
} from './enc_fixed.js';
import { NsqState } from './nsq.js';
import {
  findPitchLagsFLP, findPredCoefsFLP, float2int, noiseShapeAnalysisFLP, nsqWrapperFLP, processGainsFLP,
} from './enc_float.js';
import { Resampler } from './resampler.js';

const f = Math.fround;
const MAX_NB_SUBFR = 4;
const MAX_FRAME_LENGTH = 320;
const MAX_FRAMES_PER_PACKET = 3;
const MAX_LPC_ORDER = 16;
const MIN_LPC_ORDER = 10;
const MAX_SHAPE_LPC_ORDER = 24;
const LTP_ORDER = 5;
const LA_SHAPE_MS = 5;
const LA_PITCH_MS = 2;
const LA_PITCH_MAX = LA_PITCH_MS * 16;
const LTP_MEM_LENGTH_MS = 20;
const SUB_FRAME_LENGTH_MS = 5;
const MAX_FRAME_LENGTH_MS = 20;
const FIND_PITCH_LPC_WIN_MS = 20 + (LA_PITCH_MS << 1);
const FIND_PITCH_LPC_WIN_MS_2_SF = 10 + (LA_PITCH_MS << 1);
const TRANSITION_FRAMES = 256;
const SILK_PE_MIN_COMPLEX = 0;
const SILK_PE_MID_COMPLEX = 1;
const SILK_PE_MAX_COMPLEX = 2;
const MAX_DEL_DEC_STATES = 4;
const VARIABLE_HP_MIN_CUTOFF_HZ = 60;
const BITRESERVOIR_DECAY_TIME_MS = 500;
const MAX_BANDWIDTH_SWITCH_DELAY_MS = 5000;
const NB_SPEECH_FRAMES_BEFORE_DTX = 10;
const MAX_CONSECUTIVE_DTX = 20;
const VAD_NO_ACTIVITY = 0;
const RESAMPLER_MAX_BATCH_SIZE_MS = 10;

/** SILK_FIX_CONST */
const fixConst = (c, q) => Math.trunc(c * 2 ** q + 0.5);
const SPEECH_ACTIVITY_DTX_THRES_Q8 = fixConst(f(0.05), 8);
const WARPING_MULTIPLIER_Q16 = fixConst(f(0.015), 16);
const SPEECH_ACT_SWITCH_STEP_Q24 = fixConst(f(f(1 - f(0.05)) / MAX_BANDWIDTH_SWITCH_DELAY_MS), 16 + 8);

// The NLSF codebooks with the encoder's rate tables.
const NLSF_CB_NB_MB_ENC = { ...NLSF_CB_NB_MB, ecRatesQ5: NLSF_CB_NB_MB_EC_RATES_Q5 };
const NLSF_CB_WB_ENC = { ...NLSF_CB_WB, ecRatesQ5: NLSF_CB_WB_EC_RATES_Q5 };

// Input delays of the encoder resampler: rows 8, 12, 16, 24, 48, 96 kHz in; columns 8, 12, 16 kHz out
const DELAY_MATRIX_ENC = [
  [6, 0, 3],
  [0, 7, 3],
  [0, 1, 10],
  [0, 2, 6],
  [18, 10, 12],
  [0, 0, 44],
];

/** @param {number} R */
const rateID = (R) => Math.min(5, ((((R >> 12) - (R > 16000 ? 1 : 0)) >> (R > 24000 ? 1 : 0)) - 1));

/**
 * The resampler of the encoder input (silk_resampler_init with forEnc = 1):
 * the decoder's resampler with the encoder's input delays and room for a
 * 48 kHz input.
 */
export class EncResampler extends Resampler {
  constructor() {
    super();
    this.buf32 = new Int32Array(48 * RESAMPLER_MAX_BATCH_SIZE_MS + 36);
  }

  /**
   * @param {number} fsHzIn 8000, 12000, 16000, 24000 or 48000
   * @param {number} fsHzOut 8000, 12000 or 16000
   * @returns {number} 0, or -1 for an unsupported pair
   */
  initEnc(fsHzIn, fsHzOut) {
    this.clear();
    if ((fsHzIn !== 8000 && fsHzIn !== 12000 && fsHzIn !== 16000 && fsHzIn !== 24000 && fsHzIn !== 48000) ||
      (fsHzOut !== 8000 && fsHzOut !== 12000 && fsHzOut !== 16000)) {
      return -1;
    }
    this.inputDelay = DELAY_MATRIX_ENC[rateID(fsHzIn)][rateID(fsHzOut)];
    // Same set-up as the decoder's, apart from the input delay.
    return this.initAny(fsHzIn, fsHzOut);
  }
}

/** silk_shape_state_FLP */
class ShapeState {
  constructor() {
    this.LastGainIndex = 0;
    this.HarmShapeGain_smth = 0;
    this.Tilt_smth = 0;
  }

  clear() {
    this.LastGainIndex = 0;
    this.HarmShapeGain_smth = 0;
    this.Tilt_smth = 0;
  }
}

/** silk_encoder_control_FLP */
class EncControlFLP {
  constructor() {
    this.Gains = new Float32Array(MAX_NB_SUBFR);
    this.PredCoef = new Float32Array(2 * MAX_LPC_ORDER);
    this.LTPCoef = new Float32Array(LTP_ORDER * MAX_NB_SUBFR);
    this.LTP_scale = 0;
    this.pitchL = new Int32Array(MAX_NB_SUBFR);
    this.AR = new Float32Array(MAX_NB_SUBFR * MAX_SHAPE_LPC_ORDER);
    this.LF_MA_shp = new Float32Array(MAX_NB_SUBFR);
    this.LF_AR_shp = new Float32Array(MAX_NB_SUBFR);
    this.Tilt = new Float32Array(MAX_NB_SUBFR);
    this.HarmShapeGain = new Float32Array(MAX_NB_SUBFR);
    this.Lambda = 0;
    this.input_quality = 0;
    this.coding_quality = 0;
    this.predGain = 0;
    this.LTPredCodGain = 0;
    this.ResNrg = new Float32Array(MAX_NB_SUBFR);
    this.GainsUnq_Q16 = new Int32Array(MAX_NB_SUBFR);
    this.lastGainIndexPrev = 0;
  }
}

/** silk_encoder_state_FLP (with its silk_encoder_state) */
export class ChannelEncoder {
  constructor() {
    this.sLP = new LpState();
    this.sVAD = new VadState();
    this.sNSQ = new NsqState();
    this.sShape = new ShapeState();
    this.prev_NLSFq_Q15 = new Int16Array(MAX_LPC_ORDER);
    this.input_quality_bands_Q15 = new Int32Array(4);
    this.VAD_flags = new Int8Array(MAX_FRAMES_PER_PACKET);
    this.LBRR_flags = new Int8Array(MAX_FRAMES_PER_PACKET);
    this.indices = new SideInfoIndices();
    this.pulses = new Int8Array(MAX_FRAME_LENGTH + 16);
    this.inputBuf = new Int16Array(MAX_FRAME_LENGTH + 2);
    this.resampler_state = new EncResampler();
    this.x_buf = new Float32Array(2 * MAX_FRAME_LENGTH + LA_SHAPE_MS * 16);
    this.init();
  }

  /** silk_init_encoder: clear the whole state. */
  init() {
    this.sLP.In_LP_State.fill(0);
    this.sLP.transition_frame_no = 0;
    this.sLP.mode = 0;
    this.sLP.saved_fs_kHz = 0;
    this.sNSQ.clear();
    this.sShape.clear();
    this.prev_NLSFq_Q15.fill(0);
    this.input_quality_bands_Q15.fill(0);
    this.VAD_flags.fill(0);
    this.LBRR_flags.fill(0);
    this.indices.clear();
    this.pulses.fill(0);
    this.inputBuf.fill(0);
    this.resampler_state.clear();
    this.x_buf.fill(0);
    this.LTPCorr = 0;
    this.speech_activity_Q8 = 0;
    this.allow_bandwidth_switch = 0;
    this.prevSignalType = 0;
    this.prevLag = 0;
    this.pitch_LPC_win_length = 0;
    this.max_pitch_lag = 0;
    this.API_fs_Hz = 0;
    this.prev_API_fs_Hz = 0;
    this.maxInternal_fs_Hz = 0;
    this.minInternal_fs_Hz = 0;
    this.desiredInternal_fs_Hz = 0;
    this.fs_kHz = 0;
    this.nb_subfr = 0;
    this.frame_length = 0;
    this.subfr_length = 0;
    this.ltp_mem_length = 0;
    this.la_pitch = 0;
    this.la_shape = 0;
    this.shapeWinLength = 0;
    this.TargetRate_bps = 0;
    this.PacketSize_ms = 0;
    this.PacketLoss_perc = 0;
    this.frameCounter = 0;
    this.Complexity = 0;
    this.nStatesDelayedDecision = 0;
    this.useInterpolatedNLSFs = 0;
    this.shapingLPCOrder = 0;
    this.predictLPCOrder = 0;
    this.pitchEstimationComplexity = 0;
    this.pitchEstimationLPCOrder = 0;
    this.pitchEstimationThreshold_Q16 = 0;
    this.sum_log_gain_Q7 = 0;
    this.NLSF_MSVQ_Survivors = 0;
    this.first_frame_after_reset = 0;
    this.controlled_since_last_payload = 0;
    this.warping_Q16 = 0;
    this.useCBR = 0;
    this.prefillFlag = 0;
    /** @type {Uint8Array} */
    this.pitch_lag_low_bits_iCDF = UNIFORM4_ICDF;
    /** @type {Uint8Array} */
    this.pitch_contour_iCDF = PITCH_CONTOUR_ICDF;
    /** @type {typeof NLSF_CB_WB_ENC} */
    this.psNLSF_CB = NLSF_CB_WB_ENC;
    this.input_tilt_Q15 = 0;
    this.SNR_dB_Q7 = 0;
    this.LBRR_flag = 0;
    this.inputBufIx = 0;
    this.nFramesPerPacket = 0;
    this.nFramesEncoded = 0;
    this.nChannelsAPI = 0;
    this.nChannelsInternal = 0;
    this.channelNb = 0;
    this.ec_prevSignalType = 0;
    this.ec_prevLagIndex = 0;
    this.useDTX = 0;
    this.inDTX = 0;
    this.noSpeechCounter = 0;
    this.useInBandFEC = 0;
    this.LBRR_enabled = 0;
    this.LBRR_GainIncreases = 0;
    this.variable_HP_smth1_Q15 = (lin2log(fixConst(VARIABLE_HP_MIN_CUTOFF_HZ, 16)) - (16 << 7)) << 8;
    this.variable_HP_smth2_Q15 = this.variable_HP_smth1_Q15;
    this.first_frame_after_reset = 1;
    this.sVAD.init();
  }

  /**
   * silk_control_encoder
   * @param {SilkControl} ctl
   * @param {number} allowBwSwitch @param {number} channelNb @param {number} forceFsKHz
   */
  control(ctl, allowBwSwitch, channelNb, forceFsKHz) {
    this.useDTX = ctl.useDTX;
    this.useCBR = ctl.useCBR;
    this.API_fs_Hz = ctl.API_sampleRate;
    this.maxInternal_fs_Hz = ctl.maxInternalSampleRate;
    this.minInternal_fs_Hz = ctl.minInternalSampleRate;
    this.desiredInternal_fs_Hz = ctl.desiredInternalSampleRate;
    this.useInBandFEC = ctl.useInBandFEC;
    this.nChannelsAPI = ctl.nChannelsAPI;
    this.nChannelsInternal = ctl.nChannelsInternal;
    this.allow_bandwidth_switch = allowBwSwitch;
    this.channelNb = channelNb;
    if (this.controlled_since_last_payload !== 0 && this.prefillFlag === 0) {
      if (this.API_fs_Hz !== this.prev_API_fs_Hz && this.fs_kHz > 0) {
        // Change in API sampling rate in the middle of encoding a packet
        this.setupResamplers(this.fs_kHz);
      }
      return;
    }
    // Beyond this point we know that there are no previously coded frames in the payload buffer
    // Determine internal sampling rate
    let fsKHz = this.controlAudioBandwidth(ctl);
    if (forceFsKHz) fsKHz = forceFsKHz;
    // Prepare resampler and buffered data
    this.setupResamplers(fsKHz);
    // Set internal sampling frequency
    this.setupFs(fsKHz, ctl.payloadSize_ms);
    // Set encoding complexity
    this.setupComplexity(ctl.complexity);
    // Set packet loss rate measured by farend
    this.PacketLoss_perc = ctl.packetLossPercentage;
    // Set LBRR usage
    this.LBRR_enabled = ctl.LBRR_coded;
    if (this.LBRR_enabled) this.LBRR_GainIncreases = 7;
    this.controlled_since_last_payload = 1;
  }

  /**
   * silk_setup_resamplers
   * @param {number} fsKHz
   */
  setupResamplers(fsKHz) {
    if (this.fs_kHz !== fsKHz || this.prev_API_fs_Hz !== this.API_fs_Hz) {
      if (this.fs_kHz === 0) {
        // Initialize the resampler for enc_API.c preparing resampling from API_fs_Hz to fs_kHz
        this.resampler_state.initEnc(this.API_fs_Hz, fsKHz * 1000);
      } else {
        const bufLengthMs = ((this.nb_subfr * 5) << 1) + LA_SHAPE_MS;
        const oldBufSamples = bufLengthMs * this.fs_kHz;
        const newBufSamples = bufLengthMs * fsKHz;
        const xBufFIX = new Int16Array(Math.max(oldBufSamples, newBufSamples));
        for (let k = oldBufSamples - 1; k >= 0; k--) {
          const v = float2int(this.x_buf[k]);
          xBufFIX[k] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
        }
        // Initialize resampler for temporary resampling of x_buf data to API_fs_Hz
        const temp = new EncResampler();
        temp.init(this.fs_kHz * 1000, this.API_fs_Hz);
        // Calculate number of samples to temporarily upsample
        const apiBufSamples = bufLengthMs * ((this.API_fs_Hz / 1000) | 0);
        // Temporary resampling of x_buf data to API_fs_Hz
        const xBufAPI = new Int16Array(apiBufSamples);
        temp.process(xBufAPI, 0, xBufFIX, 0, oldBufSamples);
        // Initialize the resampler for enc_API.c preparing resampling from API_fs_Hz to fs_kHz
        this.resampler_state.initEnc(this.API_fs_Hz, fsKHz * 1000);
        // Correct resampler state by resampling buffered data from API_fs_Hz to fs_kHz
        this.resampler_state.process(xBufFIX, 0, xBufAPI, 0, apiBufSamples);
        for (let k = newBufSamples - 1; k >= 0; k--) this.x_buf[k] = xBufFIX[k];
      }
    }
    this.prev_API_fs_Hz = this.API_fs_Hz;
  }

  /**
   * silk_setup_fs
   * @param {number} fsKHz @param {number} packetSizeMs
   */
  setupFs(fsKHz, packetSizeMs) {
    // Set packet size
    if (packetSizeMs !== this.PacketSize_ms) {
      if (packetSizeMs <= 10) {
        this.nFramesPerPacket = 1;
        this.nb_subfr = packetSizeMs === 10 ? 2 : 1;
        this.frame_length = packetSizeMs * fsKHz;
        this.pitch_LPC_win_length = FIND_PITCH_LPC_WIN_MS_2_SF * fsKHz;
        this.pitch_contour_iCDF = this.fs_kHz === 8 ? PITCH_CONTOUR_10_MS_NB_ICDF : PITCH_CONTOUR_10_MS_ICDF;
      } else {
        this.nFramesPerPacket = (packetSizeMs / MAX_FRAME_LENGTH_MS) | 0;
        this.nb_subfr = MAX_NB_SUBFR;
        this.frame_length = 20 * fsKHz;
        this.pitch_LPC_win_length = FIND_PITCH_LPC_WIN_MS * fsKHz;
        this.pitch_contour_iCDF = this.fs_kHz === 8 ? PITCH_CONTOUR_NB_ICDF : PITCH_CONTOUR_ICDF;
      }
      this.PacketSize_ms = packetSizeMs;
      this.TargetRate_bps = 0; // trigger new SNR computation
    }
    // Set internal sampling frequency
    if (this.fs_kHz !== fsKHz) {
      // reset part of the state
      this.sShape.clear();
      this.sNSQ.clear();
      this.prev_NLSFq_Q15.fill(0);
      this.sLP.In_LP_State.fill(0);
      this.inputBufIx = 0;
      this.nFramesEncoded = 0;
      this.TargetRate_bps = 0; // trigger new SNR computation
      // Initialize non-zero parameters
      this.prevLag = 100;
      this.first_frame_after_reset = 1;
      this.sShape.LastGainIndex = 10;
      this.sNSQ.lagPrev = 100;
      this.sNSQ.prev_gain_Q16 = 65536;
      this.prevSignalType = TYPE_NO_VOICE_ACTIVITY;
      this.fs_kHz = fsKHz;
      if (this.fs_kHz === 8) {
        this.pitch_contour_iCDF = this.nb_subfr === MAX_NB_SUBFR ? PITCH_CONTOUR_NB_ICDF : PITCH_CONTOUR_10_MS_NB_ICDF;
      } else {
        this.pitch_contour_iCDF = this.nb_subfr === MAX_NB_SUBFR ? PITCH_CONTOUR_ICDF : PITCH_CONTOUR_10_MS_ICDF;
      }
      if (this.fs_kHz === 8 || this.fs_kHz === 12) {
        this.predictLPCOrder = MIN_LPC_ORDER;
        this.psNLSF_CB = /** @type {typeof NLSF_CB_WB_ENC} */ (NLSF_CB_NB_MB_ENC);
      } else {
        this.predictLPCOrder = MAX_LPC_ORDER;
        this.psNLSF_CB = NLSF_CB_WB_ENC;
      }
      this.subfr_length = SUB_FRAME_LENGTH_MS * fsKHz;
      this.frame_length = this.subfr_length * this.nb_subfr;
      this.ltp_mem_length = LTP_MEM_LENGTH_MS * fsKHz;
      this.la_pitch = LA_PITCH_MS * fsKHz;
      this.max_pitch_lag = 18 * fsKHz;
      if (this.nb_subfr === MAX_NB_SUBFR) this.pitch_LPC_win_length = FIND_PITCH_LPC_WIN_MS * fsKHz;
      else this.pitch_LPC_win_length = FIND_PITCH_LPC_WIN_MS_2_SF * fsKHz;
      if (this.fs_kHz === 16) this.pitch_lag_low_bits_iCDF = UNIFORM8_ICDF;
      else if (this.fs_kHz === 12) this.pitch_lag_low_bits_iCDF = UNIFORM6_ICDF;
      else this.pitch_lag_low_bits_iCDF = UNIFORM4_ICDF;
    }
  }

  /**
   * silk_setup_complexity
   * @param {number} complexity 0..10
   */
  setupComplexity(complexity) {
    // Set encoding complexity
    if (complexity < 1) {
      this.pitchEstimationComplexity = SILK_PE_MIN_COMPLEX;
      this.pitchEstimationThreshold_Q16 = fixConst(0.8, 16);
      this.pitchEstimationLPCOrder = 6;
      this.shapingLPCOrder = 12;
      this.la_shape = 3 * this.fs_kHz;
      this.nStatesDelayedDecision = 1;
      this.useInterpolatedNLSFs = 0;
      this.NLSF_MSVQ_Survivors = 2;
      this.warping_Q16 = 0;
    } else if (complexity < 2) {
      this.pitchEstimationComplexity = SILK_PE_MID_COMPLEX;
      this.pitchEstimationThreshold_Q16 = fixConst(0.76, 16);
      this.pitchEstimationLPCOrder = 8;
      this.shapingLPCOrder = 14;
      this.la_shape = 5 * this.fs_kHz;
      this.nStatesDelayedDecision = 1;
      this.useInterpolatedNLSFs = 0;
      this.NLSF_MSVQ_Survivors = 3;
      this.warping_Q16 = 0;
    } else if (complexity < 3) {
      this.pitchEstimationComplexity = SILK_PE_MIN_COMPLEX;
      this.pitchEstimationThreshold_Q16 = fixConst(0.8, 16);
      this.pitchEstimationLPCOrder = 6;
      this.shapingLPCOrder = 12;
      this.la_shape = 3 * this.fs_kHz;
      this.nStatesDelayedDecision = 2;
      this.useInterpolatedNLSFs = 0;
      this.NLSF_MSVQ_Survivors = 2;
      this.warping_Q16 = 0;
    } else if (complexity < 4) {
      this.pitchEstimationComplexity = SILK_PE_MID_COMPLEX;
      this.pitchEstimationThreshold_Q16 = fixConst(0.76, 16);
      this.pitchEstimationLPCOrder = 8;
      this.shapingLPCOrder = 14;
      this.la_shape = 5 * this.fs_kHz;
      this.nStatesDelayedDecision = 2;
      this.useInterpolatedNLSFs = 0;
      this.NLSF_MSVQ_Survivors = 4;
      this.warping_Q16 = 0;
    } else if (complexity < 6) {
      this.pitchEstimationComplexity = SILK_PE_MID_COMPLEX;
      this.pitchEstimationThreshold_Q16 = fixConst(0.74, 16);
      this.pitchEstimationLPCOrder = 10;
      this.shapingLPCOrder = 16;
      this.la_shape = 5 * this.fs_kHz;
      this.nStatesDelayedDecision = 2;
      this.useInterpolatedNLSFs = 1;
      this.NLSF_MSVQ_Survivors = 6;
      this.warping_Q16 = this.fs_kHz * WARPING_MULTIPLIER_Q16;
    } else if (complexity < 8) {
      this.pitchEstimationComplexity = SILK_PE_MID_COMPLEX;
      this.pitchEstimationThreshold_Q16 = fixConst(0.72, 16);
      this.pitchEstimationLPCOrder = 12;
      this.shapingLPCOrder = 20;
      this.la_shape = 5 * this.fs_kHz;
      this.nStatesDelayedDecision = 3;
      this.useInterpolatedNLSFs = 1;
      this.NLSF_MSVQ_Survivors = 8;
      this.warping_Q16 = this.fs_kHz * WARPING_MULTIPLIER_Q16;
    } else {
      this.pitchEstimationComplexity = SILK_PE_MAX_COMPLEX;
      this.pitchEstimationThreshold_Q16 = fixConst(0.7, 16);
      this.pitchEstimationLPCOrder = 16;
      this.shapingLPCOrder = 24;
      this.la_shape = 5 * this.fs_kHz;
      this.nStatesDelayedDecision = MAX_DEL_DEC_STATES;
      this.useInterpolatedNLSFs = 1;
      this.NLSF_MSVQ_Survivors = 16;
      this.warping_Q16 = this.fs_kHz * WARPING_MULTIPLIER_Q16;
    }
    // Do not allow higher pitch estimation LPC order than predict LPC order
    this.pitchEstimationLPCOrder = Math.min(this.pitchEstimationLPCOrder, this.predictLPCOrder);
    this.shapeWinLength = SUB_FRAME_LENGTH_MS * this.fs_kHz + 2 * this.la_shape;
    this.Complexity = complexity;
  }

  /**
   * silk_control_audio_bandwidth
   * @param {SilkControl} ctl
   * @returns {number} the internal sampling rate in kHz
   */
  controlAudioBandwidth(ctl) {
    let origKHz = this.fs_kHz;
    // Handle a bandwidth-switching reset where we need to be aware what the last sampling rate was.
    if (origKHz === 0) origKHz = this.sLP.saved_fs_kHz;
    let fsKHz = origKHz;
    let fsHz = fsKHz * 1000;
    if (fsHz === 0) {
      // Encoder has just been initialized
      fsHz = Math.min(this.desiredInternal_fs_Hz, this.API_fs_Hz);
      fsKHz = (fsHz / 1000) | 0;
    } else if (fsHz > this.API_fs_Hz || fsHz > this.maxInternal_fs_Hz || fsHz < this.minInternal_fs_Hz) {
      // Make sure internal rate is not higher than external rate or maximum allowed, or lower than minimum allowed
      fsHz = this.API_fs_Hz;
      fsHz = Math.min(fsHz, this.maxInternal_fs_Hz);
      fsHz = Math.max(fsHz, this.minInternal_fs_Hz);
      fsKHz = (fsHz / 1000) | 0;
    } else {
      // State machine for the internal sampling rate switching
      if (this.sLP.transition_frame_no >= TRANSITION_FRAMES) {
        // Stop transition phase
        this.sLP.mode = 0;
      }
      if (this.allow_bandwidth_switch || ctl.opusCanSwitch) {
        // Check if we should switch down
        if (origKHz * 1000 > this.desiredInternal_fs_Hz) {
          // Switch down
          if (this.sLP.mode === 0) {
            // New transition
            this.sLP.transition_frame_no = TRANSITION_FRAMES;
            // Reset transition filter state
            this.sLP.In_LP_State.fill(0);
          }
          if (ctl.opusCanSwitch) {
            // Stop transition phase
            this.sLP.mode = 0;
            // Switch to a lower sample frequency
            fsKHz = origKHz === 16 ? 12 : 8;
          } else if (this.sLP.transition_frame_no <= 0) {
            ctl.switchReady = 1;
            // Make room for redundancy
            ctl.maxBits -= Math.trunc((ctl.maxBits * 5) / (ctl.payloadSize_ms + 5));
          } else {
            // Direction: down (at double speed)
            this.sLP.mode = -2;
          }
        } else if (origKHz * 1000 < this.desiredInternal_fs_Hz) {
          // Check if we should switch up
          // Switch up
          if (ctl.opusCanSwitch) {
            // Switch to a higher sample frequency
            fsKHz = origKHz === 8 ? 12 : 16;
            // New transition
            this.sLP.transition_frame_no = 0;
            // Reset transition filter state
            this.sLP.In_LP_State.fill(0);
            // Direction: up
            this.sLP.mode = 1;
          } else if (this.sLP.mode === 0) {
            ctl.switchReady = 1;
            // Make room for redundancy
            ctl.maxBits -= Math.trunc((ctl.maxBits * 5) / (ctl.payloadSize_ms + 5));
          } else {
            // Direction: up
            this.sLP.mode = 1;
          }
        } else if (this.sLP.mode < 0) {
          this.sLP.mode = 1;
        }
      }
    }
    return fsKHz;
  }

  /**
   * silk_control_SNR
   * @param {number} targetRateBps
   */
  controlSNR(targetRateBps) {
    this.TargetRate_bps = targetRateBps;
    if (this.nb_subfr === 2) targetRateBps -= 2000 + ((this.fs_kHz / 16) | 0);
    let table;
    if (this.fs_kHz === 8) table = TARGET_RATE_NB_21;
    else if (this.fs_kHz === 12) table = TARGET_RATE_MB_21;
    else table = TARGET_RATE_WB_21;
    let id = Math.trunc((targetRateBps + 200) / 400);
    id = Math.min(id - 10, table.length - 1);
    if (id <= 0) this.SNR_dB_Q7 = 0;
    else this.SNR_dB_Q7 = table[id] * 21;
  }

  /**
   * silk_encode_do_VAD_FLP
   * @param {number} activity
   */
  doVAD(activity) {
    const activityThreshold = SPEECH_ACTIVITY_DTX_THRES_Q8;
    // Voice Activity Detection
    vadGetSAQ8(this, this.inputBuf, 1);
    // If Opus VAD is inactive and Silk VAD is active: lower Silk VAD to just under the threshold
    if (activity === VAD_NO_ACTIVITY && this.speech_activity_Q8 >= activityThreshold) {
      this.speech_activity_Q8 = activityThreshold - 1;
    }
    // Convert speech activity into VAD and DTX flags
    if (this.speech_activity_Q8 < activityThreshold) {
      this.indices.signalType = TYPE_NO_VOICE_ACTIVITY;
      this.noSpeechCounter++;
      if (this.noSpeechCounter <= NB_SPEECH_FRAMES_BEFORE_DTX) {
        this.inDTX = 0;
      } else if (this.noSpeechCounter > MAX_CONSECUTIVE_DTX + NB_SPEECH_FRAMES_BEFORE_DTX) {
        this.noSpeechCounter = NB_SPEECH_FRAMES_BEFORE_DTX;
        this.inDTX = 0;
      }
      this.VAD_flags[this.nFramesEncoded] = 0;
    } else {
      this.noSpeechCounter = 0;
      this.inDTX = 0;
      this.indices.signalType = TYPE_UNVOICED;
      this.VAD_flags[this.nFramesEncoded] = 1;
    }
  }

  /**
   * silk_encode_frame_FLP
   * @param {{ v: number }} nBytesOut
   * @param {EcEnc | null} enc
   * @param {number} condCoding @param {number} maxBits @param {number} useCBR
   */
  encodeFrame(nBytesOut, enc, condCoding, maxBits, useCBR) {
    const ctrl = FR.ctrl;
    const gainLock = FR.gainLock;
    const bestGainMult = FR.bestGainMult;
    const bestSum = FR.bestSum;
    const pGainsQ16 = FR.pGainsQ16;
    gainLock.fill(0);
    let nBitsLower = 0;
    let nBitsUpper = 0;
    let gainMultLower = 0;
    let gainMultUpper = 0;
    let lastGainIndexCopy2 = 0;
    const bitsMargin = useCBR ? 5 : maxBits >> 2;
    this.indices.Seed = this.frameCounter++ & 3;
    // Set up Input Pointers, and insert frame in input buffer
    // start of frame to encode
    const xFrame = this.ltp_mem_length;
    // Ensure smooth bandwidth transitions
    lpVariableCutoff(this.sLP, this.inputBuf, 1, this.frame_length);
    // Copy new frame to front of input buffer
    const xb = this.x_buf;
    const off = xFrame + LA_SHAPE_MS * this.fs_kHz;
    for (let i = this.frame_length - 1; i >= 0; i--) xb[off + i] = this.inputBuf[1 + i];
    // Add tiny signal to avoid high CPU load from denormalized floating point numbers
    for (let i = 0; i < 8; i++) {
      const k = off + i * (this.frame_length >> 3);
      xb[k] = f(xb[k] + f((1 - (i & 2)) * f(1e-6)));
    }
    if (!this.prefillFlag) {
      const resPitch = FR.resPitch;
      // Find pitch lags, initial LPC analysis
      findPitchLagsFLP(this, ctrl, resPitch, xb, xFrame);
      // Noise shape analysis
      noiseShapeAnalysisFLP(this, ctrl, resPitch, this.ltp_mem_length, xb, xFrame);
      // Find linear prediction coefficients (LPC + LTP)
      findPredCoefsFLP(this, ctrl, resPitch, this.ltp_mem_length, xb, xFrame, condCoding);
      // Process gains
      processGainsFLP(this, ctrl, condCoding);
      // Low Bitrate Redundant Encoding: off
      // Loop over quantizer and entroy coding to control bitrate
      const maxIter = 6;
      let gainMultQ8 = 256;
      let foundLower = 0;
      let foundUpper = 0;
      let gainsId = gainsID(this.indices.GainsIndices, this.nb_subfr);
      let gainsIdLower = -1;
      let gainsIdUpper = -1;
      const encEc = /** @type {EcEnc} */ (enc);
      // Copy part of the input state
      FR.rangeEncCopy.copyFrom(encEc);
      FR.nsqCopy0.copyFrom(this.sNSQ);
      const seedCopy = this.indices.Seed;
      const ecPrevLagIndexCopy = this.ec_prevLagIndex;
      const ecPrevSignalTypeCopy = this.ec_prevSignalType;
      const ecBufCopy = FR.ecBufCopy;
      let nBits = 0;
      for (let iter = 0; ; iter++) {
        if (gainsId === gainsIdLower) {
          nBits = nBitsLower;
        } else if (gainsId === gainsIdUpper) {
          nBits = nBitsUpper;
        } else {
          // Restore part of the input state
          if (iter > 0) {
            encEc.copyFrom(FR.rangeEncCopy);
            this.sNSQ.copyFrom(FR.nsqCopy0);
            this.indices.Seed = seedCopy;
            this.ec_prevLagIndex = ecPrevLagIndexCopy;
            this.ec_prevSignalType = ecPrevSignalTypeCopy;
          }
          // Noise shaping quantization
          nsqWrapperFLP(this, ctrl, this.indices, this.sNSQ, this.pulses, xb, xFrame);
          if (iter === maxIter && !foundLower) FR.rangeEncCopy2.copyFrom(encEc);
          // Encode Parameters
          encodeIndices(this, encEc, condCoding);
          // Encode Excitation Signal
          encodePulses(encEc, this.indices.signalType, this.indices.quantOffsetType, this.pulses, this.frame_length);
          nBits = encEc.tell();
          // If we still bust after the last iteration, do some damage control.
          if (iter === maxIter && !foundLower && nBits > maxBits) {
            encEc.copyFrom(FR.rangeEncCopy2);
            // Keep gains the same as the last frame.
            this.sShape.LastGainIndex = ctrl.lastGainIndexPrev;
            for (let i = 0; i < this.nb_subfr; i++) this.indices.GainsIndices[i] = 4;
            if (condCoding !== CODE_CONDITIONALLY) this.indices.GainsIndices[0] = ctrl.lastGainIndexPrev;
            this.ec_prevLagIndex = ecPrevLagIndexCopy;
            this.ec_prevSignalType = ecPrevSignalTypeCopy;
            // Clear all pulses.
            this.pulses.fill(0, 0, this.frame_length);
            encodeIndices(this, encEc, condCoding);
            encodePulses(encEc, this.indices.signalType, this.indices.quantOffsetType, this.pulses, this.frame_length);
            nBits = encEc.tell();
          }
          if (useCBR === 0 && iter === 0 && nBits <= maxBits) break;
        }
        if (iter === maxIter) {
          if (foundLower && (gainsId === gainsIdLower || nBits > maxBits)) {
            // Restore output state from earlier iteration that did meet the bitrate budget
            encEc.copyFrom(FR.rangeEncCopy2);
            encEc.buf.set(ecBufCopy.subarray(0, FR.rangeEncCopy2.offs), 0);
            this.sNSQ.copyFrom(FR.nsqCopy1);
            this.sShape.LastGainIndex = lastGainIndexCopy2;
          }
          break;
        }
        if (nBits > maxBits) {
          if (foundLower === 0 && iter >= 2) {
            // Adjust the quantizer's rate/distortion tradeoff and discard previous "upper" results
            ctrl.Lambda = f(Math.max(f(ctrl.Lambda * f(1.5)), f(1.5)));
            // Reducing dithering can help us hit the target.
            this.indices.quantOffsetType = 0;
            foundUpper = 0;
            gainsIdUpper = -1;
          } else {
            foundUpper = 1;
            nBitsUpper = nBits;
            gainMultUpper = gainMultQ8;
            gainsIdUpper = gainsId;
          }
        } else if (nBits < maxBits - bitsMargin) {
          foundLower = 1;
          nBitsLower = nBits;
          gainMultLower = gainMultQ8;
          if (gainsId !== gainsIdLower) {
            gainsIdLower = gainsId;
            // Copy part of the output state
            FR.rangeEncCopy2.copyFrom(encEc);
            ecBufCopy.set(encEc.buf.subarray(0, encEc.offs), 0);
            FR.nsqCopy1.copyFrom(this.sNSQ);
            lastGainIndexCopy2 = this.sShape.LastGainIndex;
          }
        } else {
          // Close enough
          break;
        }
        if (!foundLower && nBits > maxBits) {
          for (let i = 0; i < this.nb_subfr; i++) {
            let sum = 0;
            for (let j = i * this.subfr_length; j < (i + 1) * this.subfr_length; j++) sum += Math.abs(this.pulses[j]);
            if (iter === 0 || (sum < bestSum[i] && !gainLock[i])) {
              bestSum[i] = sum;
              bestGainMult[i] = gainMultQ8;
            } else {
              gainLock[i] = 1;
            }
          }
        }
        if ((foundLower & foundUpper) === 0) {
          // Adjust gain according to high-rate rate/distortion curve
          if (nBits > maxBits) gainMultQ8 = Math.min(1024, ((gainMultQ8 * 3) / 2) | 0);
          else gainMultQ8 = Math.max(64, ((gainMultQ8 * 4) / 5) | 0);
        } else {
          // Adjust gain by interpolating
          gainMultQ8 = gainMultLower + (((gainMultUpper - gainMultLower) * (maxBits - nBitsLower)) / (nBitsUpper - nBitsLower) | 0);
          // New gain multplier must be between 25% and 75% of old range (note that gainMultUpper < gainMultLower)
          if (gainMultQ8 > gainMultLower + ((gainMultUpper - gainMultLower) >> 2)) {
            gainMultQ8 = gainMultLower + ((gainMultUpper - gainMultLower) >> 2);
          } else if (gainMultQ8 < gainMultUpper - ((gainMultUpper - gainMultLower) >> 2)) {
            gainMultQ8 = gainMultUpper - ((gainMultUpper - gainMultLower) >> 2);
          }
        }
        gainMultQ8 = (gainMultQ8 << 16) >> 16;
        for (let i = 0; i < this.nb_subfr; i++) {
          const tmp = gainLock[i] ? bestGainMult[i] : gainMultQ8;
          pGainsQ16[i] = lshiftSat32(smulwb(ctrl.GainsUnq_Q16[i], tmp), 8);
        }
        // Quantize gains
        this.sShape.LastGainIndex = ctrl.lastGainIndexPrev;
        FR.prevInd.v = this.sShape.LastGainIndex;
        gainsQuant(this.indices.GainsIndices, pGainsQ16, FR.prevInd, condCoding === CODE_CONDITIONALLY ? 1 : 0,
          this.nb_subfr);
        this.sShape.LastGainIndex = FR.prevInd.v;
        // Unique identifier of gains vector
        gainsId = gainsID(this.indices.GainsIndices, this.nb_subfr);
        // Overwrite unquantized gains with quantized gains and convert back to Q0 from Q16
        for (let i = 0; i < this.nb_subfr; i++) ctrl.Gains[i] = f(f(pGainsQ16[i]) / 65536);
      }
    }
    // Update input buffer
    xb.copyWithin(0, this.frame_length, this.frame_length + this.ltp_mem_length + LA_SHAPE_MS * this.fs_kHz);
    // Exit without entropy coding
    if (this.prefillFlag) {
      nBytesOut.v = 0;
      return;
    }
    // Parameters needed for next frame
    this.prevLag = ctrl.pitchL[this.nb_subfr - 1];
    this.prevSignalType = this.indices.signalType;
    // Finalize payload
    this.first_frame_after_reset = 0;
    // Payload size
    nBytesOut.v = (/** @type {EcEnc} */ (enc).tell() + 7) >> 3;
  }
}

// Scratch of the frame encoder (one frame is encoded at a time).
const FR = {
  ctrl: new EncControlFLP(),
  gainLock: new Int32Array(MAX_NB_SUBFR),
  bestGainMult: new Int16Array(MAX_NB_SUBFR),
  bestSum: new Int32Array(MAX_NB_SUBFR),
  pGainsQ16: new Int32Array(MAX_NB_SUBFR),
  resPitch: new Float32Array(2 * MAX_FRAME_LENGTH + LA_PITCH_MAX),
  rangeEncCopy: new EcEnc(new Uint8Array(0), 0),
  rangeEncCopy2: new EcEnc(new Uint8Array(0), 0),
  nsqCopy0: new NsqState(),
  nsqCopy1: new NsqState(),
  ecBufCopy: new Uint8Array(1275),
  prevInd: { v: 0 },
};

/**
 * @typedef {object} SilkControl silk_EncControlStruct
 * @property {number} nChannelsAPI @property {number} nChannelsInternal @property {number} API_sampleRate
 * @property {number} maxInternalSampleRate @property {number} minInternalSampleRate
 * @property {number} desiredInternalSampleRate @property {number} payloadSize_ms @property {number} bitRate
 * @property {number} packetLossPercentage @property {number} complexity @property {number} useInBandFEC
 * @property {number} LBRR_coded @property {number} useDTX @property {number} useCBR @property {number} maxBits
 * @property {number} toMono @property {number} opusCanSwitch @property {number} reducedDependency
 * @property {number} internalSampleRate @property {number} allowBandwidthSwitch
 * @property {number} inWBmodeWithoutVariableLP @property {number} stereoWidth_Q14 @property {number} switchReady
 * @property {number} signalType @property {number} offset
 */

/** @returns {SilkControl} the control as opus_encoder_init leaves it */
export function newSilkControl() {
  return {
    nChannelsAPI: 1, nChannelsInternal: 1, API_sampleRate: 48000, maxInternalSampleRate: 16000,
    minInternalSampleRate: 8000, desiredInternalSampleRate: 16000, payloadSize_ms: 20, bitRate: 25000,
    packetLossPercentage: 0, complexity: 9, useInBandFEC: 0, LBRR_coded: 0, useDTX: 0, useCBR: 0, maxBits: 0,
    toMono: 0, opusCanSwitch: 0, reducedDependency: 0, internalSampleRate: 0, allowBandwidthSwitch: 0,
    inWBmodeWithoutVariableLP: 0, stereoWidth_Q14: 0, switchReady: 0, signalType: 0, offset: 0,
  };
}

const msRates = new Int32Array(2);
const midOnly = { v: 0 };

/** silk_encoder: the SILK encoder of one Opus stream (one or two channels). */
export class SilkEncoder {
  /** @param {number} channels 1 or 2 */
  constructor(channels) {
    this.channels = channels;
    /** @type {ChannelEncoder[]} */
    this.state = [];
    for (let n = 0; n < channels; n++) this.state.push(new ChannelEncoder());
    this.sStereo = new StereoEncState();
    this.buf = new Int16Array(3 * 2 * 48 * 20);
    this.init(null);
  }

  /**
   * silk_InitEncoder
   * @param {SilkControl | null} status filled as silk_QueryEncoder does, when given
   */
  init(status) {
    for (const s of this.state) s.init();
    this.sStereo.clear();
    this.sStereo.smth_width_Q14 = 0;
    this.nBitsUsedLBRR = 0;
    this.nBitsExceeded = 0;
    this.nChannelsAPI = 1;
    this.nChannelsInternal = 1;
    this.nPrevChannelsInternal = 0;
    this.timeSinceSwitchAllowed_ms = 0;
    this.allowBandwidthSwitch = 0;
    this.prev_decode_only_middle = 0;
    if (status) {
      const s0 = this.state[0];
      status.nChannelsAPI = this.nChannelsAPI;
      status.nChannelsInternal = this.nChannelsInternal;
      status.API_sampleRate = s0.API_fs_Hz;
      status.maxInternalSampleRate = s0.maxInternal_fs_Hz;
      status.minInternalSampleRate = s0.minInternal_fs_Hz;
      status.desiredInternalSampleRate = s0.desiredInternal_fs_Hz;
      status.payloadSize_ms = s0.PacketSize_ms;
      status.bitRate = s0.TargetRate_bps;
      status.packetLossPercentage = s0.PacketLoss_perc;
      status.complexity = s0.Complexity;
      status.useInBandFEC = s0.useInBandFEC;
      status.useDTX = s0.useDTX;
      status.useCBR = s0.useCBR;
      status.internalSampleRate = s0.fs_kHz * 1000;
      status.allowBandwidthSwitch = s0.allow_bandwidth_switch;
      status.inWBmodeWithoutVariableLP = s0.fs_kHz === 16 && s0.sLP.mode === 0 ? 1 : 0;
    }
  }

  /**
   * silk_Encode: encode the frames of one packet.
   * @param {SilkControl} ctl
   * @param {Float32Array} samplesIn interleaved (nChannelsAPI channels), nominal range [-1, 1]
   * @param {number} so offset in samplesIn
   * @param {number} nSamplesIn samples per channel
   * @param {EcEnc | null} enc
   * @param {{ v: number }} nBytesOut
   * @param {number} prefillFlag 0, 1 or 2
   * @param {number} activity -1 (no decision), 0 or 1
   * @returns {number} 0, or a negative SILK error code
   */
  encode(ctl, samplesIn, so, nSamplesIn, enc, nBytesOut, prefillFlag, activity) {
    const st = this.state;
    let ret = 0;
    let tmpPayloadSizeMs = 0;
    let tmpComplexity = 0;
    if (ctl.reducedDependency) {
      for (let n = 0; n < ctl.nChannelsAPI; n++) st[n].first_frame_after_reset = 1;
    }
    for (let n = 0; n < ctl.nChannelsAPI; n++) st[n].nFramesEncoded = 0;
    // Check values in encoder control structure
    if ((ret = checkControlInput(ctl)) !== 0) return ret;
    ctl.switchReady = 0;
    if (ctl.nChannelsInternal > this.nChannelsInternal) {
      // Session switched from mono to stereo
      st[1].init();
      const ss = this.sStereo;
      ss.pred_prev_Q13.fill(0);
      ss.sSide.fill(0);
      ss.mid_side_amp_Q0[0] = 0;
      ss.mid_side_amp_Q0[1] = 1;
      ss.mid_side_amp_Q0[2] = 0;
      ss.mid_side_amp_Q0[3] = 1;
      ss.width_prev_Q14 = 0;
      ss.smth_width_Q14 = 1 << 14;
      if (this.nChannelsAPI === 2) {
        st[1].resampler_state.copyFrom(st[0].resampler_state);
      }
    }
    const transition = ctl.payloadSize_ms !== st[0].PacketSize_ms || this.nChannelsInternal !== ctl.nChannelsInternal;
    this.nChannelsAPI = ctl.nChannelsAPI;
    this.nChannelsInternal = ctl.nChannelsInternal;
    const nBlocksOf10ms = ((100 * nSamplesIn) / ctl.API_sampleRate) | 0;
    const totBlocks = nBlocksOf10ms > 1 ? nBlocksOf10ms >> 1 : 1;
    let currBlock = 0;
    if (prefillFlag) {
      // Only accept input length of 10 ms
      if (nBlocksOf10ms !== 1) return -101;
      let saveLP = null;
      if (prefillFlag === 2) {
        const lp = st[0].sLP;
        saveLP = { s0: lp.In_LP_State[0], s1: lp.In_LP_State[1], t: lp.transition_frame_no, m: lp.mode, saved: st[0].fs_kHz };
      }
      // Reset Encoder
      for (let n = 0; n < ctl.nChannelsInternal; n++) {
        st[n].init();
        // Restore the variable LP state.
        if (saveLP) {
          const lp = st[n].sLP;
          lp.In_LP_State[0] = saveLP.s0;
          lp.In_LP_State[1] = saveLP.s1;
          lp.transition_frame_no = saveLP.t;
          lp.mode = saveLP.m;
          lp.saved_fs_kHz = saveLP.saved;
        }
      }
      tmpPayloadSizeMs = ctl.payloadSize_ms;
      ctl.payloadSize_ms = 10;
      tmpComplexity = ctl.complexity;
      ctl.complexity = 0;
      for (let n = 0; n < ctl.nChannelsInternal; n++) {
        st[n].controlled_since_last_payload = 0;
        st[n].prefillFlag = 1;
      }
    } else {
      // Only accept input lengths that are a multiple of 10 ms
      if (nBlocksOf10ms * ctl.API_sampleRate !== 100 * nSamplesIn || nSamplesIn < 0) return -101;
      // Make sure no more than one packet can be produced
      if (1000 * nSamplesIn > ctl.payloadSize_ms * ctl.API_sampleRate) return -101;
    }
    for (let n = 0; n < ctl.nChannelsInternal; n++) {
      // Force the side channel to the same rate as the mid
      const forceFsKHz = n === 1 ? st[0].fs_kHz : 0;
      st[n].control(ctl, this.allowBandwidthSwitch, n, forceFsKHz);
      if (st[n].first_frame_after_reset || transition) {
        for (let i = 0; i < st[0].nFramesPerPacket; i++) st[n].LBRR_flags[i] = 0;
      }
      st[n].inDTX = st[n].useDTX;
    }
    // Input buffering/resampling and encoding
    const nSamplesToBufferMax = 10 * nBlocksOf10ms * st[0].fs_kHz;
    const buf = this.buf;
    let sp = so;
    for (;;) {
      let currNBitsUsedLBRR = 0;
      let nSamplesToBuffer = st[0].frame_length - st[0].inputBufIx;
      nSamplesToBuffer = Math.min(nSamplesToBuffer, nSamplesToBufferMax);
      const nSamplesFromInput = ((nSamplesToBuffer * st[0].API_fs_Hz) / (st[0].fs_kHz * 1000)) | 0;
      // Resample and write to buffer
      if (ctl.nChannelsAPI === 2 && ctl.nChannelsInternal === 2) {
        const id = st[0].nFramesEncoded;
        for (let n = 0; n < nSamplesFromInput; n++) buf[n] = res2int16(samplesIn[sp + 2 * n]);
        // Making sure to start both resamplers from the same state when switching from mono to stereo
        if (this.nPrevChannelsInternal === 1 && id === 0) {
          st[1].resampler_state.copyFrom(st[0].resampler_state);
        }
        st[0].resampler_state.process(st[0].inputBuf, st[0].inputBufIx + 2, buf, 0, nSamplesFromInput);
        st[0].inputBufIx += nSamplesToBuffer;
        nSamplesToBuffer = st[1].frame_length - st[1].inputBufIx;
        nSamplesToBuffer = Math.min(nSamplesToBuffer, 10 * nBlocksOf10ms * st[1].fs_kHz);
        for (let n = 0; n < nSamplesFromInput; n++) buf[n] = res2int16(samplesIn[sp + 2 * n + 1]);
        st[1].resampler_state.process(st[1].inputBuf, st[1].inputBufIx + 2, buf, 0, nSamplesFromInput);
        st[1].inputBufIx += nSamplesToBuffer;
      } else if (ctl.nChannelsAPI === 2 && ctl.nChannelsInternal === 1) {
        // Combine left and right channels before resampling
        for (let n = 0; n < nSamplesFromInput; n++) {
          const sum = res2int16(f(samplesIn[sp + 2 * n] + samplesIn[sp + 2 * n + 1]));
          buf[n] = rshiftRound(sum, 1);
        }
        st[0].resampler_state.process(st[0].inputBuf, st[0].inputBufIx + 2, buf, 0, nSamplesFromInput);
        // On the first mono frame, average the results for the two resampler states
        if (this.nPrevChannelsInternal === 2 && st[0].nFramesEncoded === 0) {
          st[1].resampler_state.process(st[1].inputBuf, st[1].inputBufIx + 2, buf, 0, nSamplesFromInput);
          for (let n = 0; n < st[0].frame_length; n++) {
            const k = st[0].inputBufIx + n + 2;
            st[0].inputBuf[k] = (st[0].inputBuf[k] + st[1].inputBuf[st[1].inputBufIx + n + 2]) >> 1;
          }
        }
        st[0].inputBufIx += nSamplesToBuffer;
      } else {
        for (let n = 0; n < nSamplesFromInput; n++) buf[n] = res2int16(samplesIn[sp + n]);
        st[0].resampler_state.process(st[0].inputBuf, st[0].inputBufIx + 2, buf, 0, nSamplesFromInput);
        st[0].inputBufIx += nSamplesToBuffer;
      }
      sp += nSamplesFromInput * ctl.nChannelsAPI;
      nSamplesIn -= nSamplesFromInput;
      // Default
      this.allowBandwidthSwitch = 0;
      // Silk encoder
      if (st[0].inputBufIx >= st[0].frame_length) {
        // Enough data in input buffer, so encode
        const ec = /** @type {EcEnc} */ (enc);
        if (st[0].nFramesEncoded === 0 && !prefillFlag) {
          // Create space at start of payload for VAD and FEC flags
          ICDF[0] = 256 - (256 >> ((st[0].nFramesPerPacket + 1) * ctl.nChannelsInternal));
          ICDF[1] = 0;
          ec.icdf(0, ICDF, 8);
          currNBitsUsedLBRR = ec.tell();
          // Encode any LBRR data from previous packet
          // Encode LBRR flags
          for (let n = 0; n < ctl.nChannelsInternal; n++) {
            let lbrrSymbol = 0;
            for (let i = 0; i < st[n].nFramesPerPacket; i++) lbrrSymbol |= st[n].LBRR_flags[i] << i;
            st[n].LBRR_flag = lbrrSymbol > 0 ? 1 : 0;
            // LBRR is never enabled here, so no flags are coded.
          }
          // Reset LBRR flags
          for (let n = 0; n < ctl.nChannelsInternal; n++) st[n].LBRR_flags.fill(0);
          currNBitsUsedLBRR = ec.tell() - currNBitsUsedLBRR;
        }
        hpVariableCutoff(st[0]);
        // Total target bits for packet
        let nBits = ((ctl.bitRate * ctl.payloadSize_ms) / 1000) | 0;
        // Subtract bits used for LBRR
        if (!prefillFlag) {
          if (currNBitsUsedLBRR < 10) this.nBitsUsedLBRR = 0;
          else if (this.nBitsUsedLBRR < 10) this.nBitsUsedLBRR = currNBitsUsedLBRR;
          else this.nBitsUsedLBRR = ((this.nBitsUsedLBRR + currNBitsUsedLBRR) / 2) | 0;
          nBits -= this.nBitsUsedLBRR;
        }
        // Divide by number of uncoded frames left in packet
        nBits = (nBits / st[0].nFramesPerPacket) | 0;
        // Convert to bits/second
        let targetRateBps = ctl.payloadSize_ms === 10 ? smulbb(nBits, 100) : smulbb(nBits, 50);
        // Subtract fraction of bits in excess of target in previous frames and packets
        targetRateBps -= ((this.nBitsExceeded * 1000) / BITRESERVOIR_DECAY_TIME_MS) | 0;
        if (!prefillFlag && st[0].nFramesEncoded > 0) {
          // Compare actual vs target bits so far in this packet
          const bitsBalance = ec.tell() - this.nBitsUsedLBRR - nBits * st[0].nFramesEncoded;
          targetRateBps -= ((bitsBalance * 1000) / BITRESERVOIR_DECAY_TIME_MS) | 0;
        }
        // Never exceed input bitrate
        targetRateBps = limit(targetRateBps, ctl.bitRate, 5000);
        // Convert Left/Right to Mid/Side
        const fe = st[0].nFramesEncoded;
        if (ctl.nChannelsInternal === 2) {
          midOnly.v = this.sStereo.mid_only_flags[fe];
          stereoLRtoMS(this.sStereo, st[0].inputBuf, 2, st[1].inputBuf, 2, this.sStereo.predIx, fe * 6, midOnly, msRates,
            targetRateBps, st[0].speech_activity_Q8, ctl.toMono, st[0].fs_kHz, st[0].frame_length);
          this.sStereo.mid_only_flags[fe] = midOnly.v;
          if (midOnly.v === 0) {
            // Reset side channel encoder memory for first frame with side coding
            if (this.prev_decode_only_middle === 1) {
              const s1 = st[1];
              s1.sShape.clear();
              s1.sNSQ.clear();
              s1.prev_NLSFq_Q15.fill(0);
              s1.sLP.In_LP_State.fill(0);
              s1.prevLag = 100;
              s1.sNSQ.lagPrev = 100;
              s1.sShape.LastGainIndex = 10;
              s1.prevSignalType = TYPE_NO_VOICE_ACTIVITY;
              s1.sNSQ.prev_gain_Q16 = 65536;
              s1.first_frame_after_reset = 1;
            }
            st[1].doVAD(activity);
          } else {
            st[1].VAD_flags[fe] = 0;
          }
          if (!prefillFlag) {
            stereoEncodePred(ec, this.sStereo.predIx, fe * 6);
            if (st[1].VAD_flags[fe] === 0) stereoEncodeMidOnly(ec, this.sStereo.mid_only_flags[fe]);
          }
        } else {
          // Buffering
          st[0].inputBuf[0] = this.sStereo.sMid[0];
          st[0].inputBuf[1] = this.sStereo.sMid[1];
          this.sStereo.sMid[0] = st[0].inputBuf[st[0].frame_length];
          this.sStereo.sMid[1] = st[0].inputBuf[st[0].frame_length + 1];
        }
        st[0].doVAD(activity);
        // Encode
        for (let n = 0; n < ctl.nChannelsInternal; n++) {
          let maxBits = ctl.maxBits;
          if (totBlocks === 2 && currBlock === 0) {
            maxBits = ((maxBits * 3) / 5) | 0;
          } else if (totBlocks === 3) {
            if (currBlock === 0) maxBits = ((maxBits * 2) / 5) | 0;
            else if (currBlock === 1) maxBits = ((maxBits * 3) / 4) | 0;
          }
          let useCBR = ctl.useCBR && currBlock === totBlocks - 1 ? 1 : 0;
          let channelRateBps;
          if (ctl.nChannelsInternal === 1) {
            channelRateBps = targetRateBps;
          } else {
            channelRateBps = msRates[n];
            if (n === 0 && msRates[1] > 0) {
              useCBR = 0;
              // Give mid up to 1/2 of the max bits for that frame
              maxBits -= (ctl.maxBits / (totBlocks * 2)) | 0;
            }
          }
          if (channelRateBps > 0) {
            st[n].controlSNR(channelRateBps);
            // Use independent coding if no previous frame available
            let condCoding;
            if (st[0].nFramesEncoded - n <= 0) condCoding = CODE_INDEPENDENTLY;
            else if (n > 0 && this.prev_decode_only_middle) condCoding = CODE_INDEPENDENTLY_NO_LTP_SCALING;
            else condCoding = CODE_CONDITIONALLY;
            st[n].encodeFrame(nBytesOut, enc, condCoding, maxBits, useCBR);
          }
          st[n].controlled_since_last_payload = 0;
          st[n].inputBufIx = 0;
          st[n].nFramesEncoded++;
        }
        this.prev_decode_only_middle = this.sStereo.mid_only_flags[st[0].nFramesEncoded - 1];
        // Insert VAD and FEC flags at beginning of bitstream
        if (nBytesOut.v > 0 && st[0].nFramesEncoded === st[0].nFramesPerPacket) {
          let flags = 0;
          for (let n = 0; n < ctl.nChannelsInternal; n++) {
            for (let i = 0; i < st[n].nFramesPerPacket; i++) {
              flags <<= 1;
              flags |= st[n].VAD_flags[i];
            }
            flags <<= 1;
            flags |= st[n].LBRR_flag;
          }
          if (!prefillFlag) ec.patchInitialBits(flags, (st[0].nFramesPerPacket + 1) * ctl.nChannelsInternal);
          // Return zero bytes if all channels DTXed
          if (st[0].inDTX && (ctl.nChannelsInternal === 1 || st[1].inDTX)) nBytesOut.v = 0;
          this.nBitsExceeded += nBytesOut.v * 8;
          this.nBitsExceeded -= ((ctl.bitRate * ctl.payloadSize_ms) / 1000) | 0;
          this.nBitsExceeded = limit(this.nBitsExceeded, 0, 10000);
          // Update flag indicating if bandwidth switching is allowed
          const speechActThrForSwitchQ8 = smlawb(SPEECH_ACTIVITY_DTX_THRES_Q8, SPEECH_ACT_SWITCH_STEP_Q24,
            this.timeSinceSwitchAllowed_ms);
          if (st[0].speech_activity_Q8 < speechActThrForSwitchQ8) {
            this.allowBandwidthSwitch = 1;
            this.timeSinceSwitchAllowed_ms = 0;
          } else {
            this.allowBandwidthSwitch = 0;
            this.timeSinceSwitchAllowed_ms += ctl.payloadSize_ms;
          }
        }
        if (nSamplesIn === 0) break;
      } else {
        break;
      }
      currBlock++;
    }
    this.nPrevChannelsInternal = ctl.nChannelsInternal;
    ctl.allowBandwidthSwitch = this.allowBandwidthSwitch;
    ctl.inWBmodeWithoutVariableLP = st[0].fs_kHz === 16 && st[0].sLP.mode === 0 ? 1 : 0;
    ctl.internalSampleRate = st[0].fs_kHz * 1000;
    ctl.stereoWidth_Q14 = ctl.toMono ? 0 : this.sStereo.smth_width_Q14;
    if (prefillFlag) {
      ctl.payloadSize_ms = tmpPayloadSizeMs;
      ctl.complexity = tmpComplexity;
      for (let n = 0; n < ctl.nChannelsInternal; n++) {
        st[n].controlled_since_last_payload = 0;
        st[n].prefillFlag = 0;
      }
    }
    ctl.signalType = st[0].indices.signalType;
    ctl.offset = QUANTIZATION_OFFSETS_Q10[(st[0].indices.signalType >> 1) * 2 + st[0].indices.quantOffsetType];
    return ret;
  }
}

const ICDF = new Uint8Array(2);

/**
 * FLOAT2INT16 (RES2INT16 of the float build)
 * @param {number} x
 */
function res2int16(x) {
  x = f(x * 32768);
  x = x > -32768 ? x : -32768;
  x = x < 32767 ? x : 32767;
  return float2int(x);
}

/**
 * check_control_input
 * @param {SilkControl} c
 */
function checkControlInput(c) {
  const r = (v) => v === 8000 || v === 12000 || v === 16000;
  if (![8000, 12000, 16000, 24000, 32000, 44100, 48000, 96000].includes(c.API_sampleRate) ||
    !r(c.desiredInternalSampleRate) || !r(c.maxInternalSampleRate) || !r(c.minInternalSampleRate) ||
    c.minInternalSampleRate > c.desiredInternalSampleRate || c.maxInternalSampleRate < c.desiredInternalSampleRate ||
    c.minInternalSampleRate > c.maxInternalSampleRate) {
    return -102;
  }
  if (c.payloadSize_ms !== 10 && c.payloadSize_ms !== 20 && c.payloadSize_ms !== 40 && c.payloadSize_ms !== 60) {
    return -103;
  }
  if (c.packetLossPercentage < 0 || c.packetLossPercentage > 100) return -105;
  if (c.useDTX < 0 || c.useDTX > 1) return -108;
  if (c.useCBR < 0 || c.useCBR > 1) return -109;
  if (c.useInBandFEC < 0 || c.useInBandFEC > 1) return -107;
  if (c.nChannelsAPI < 1 || c.nChannelsAPI > 2) return -111;
  if (c.nChannelsInternal < 1 || c.nChannelsInternal > 2) return -111;
  if (c.nChannelsInternal > c.nChannelsAPI) return -111;
  if (c.complexity < 0 || c.complexity > 10) return -106;
  return 0;
}
