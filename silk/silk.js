// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The SILK decoder API: one call decodes (or conceals) one SILK frame of
// up to two channels, including stereo prediction (mid/side to left/right)
// and resampling to the API rate.
// Ported from libopus 1.6.1 (silk/dec_API.c, stereo_decode_pred.c,
// stereo_MS_to_LR.c).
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

import { LBRR_FLAGS_ICDF_PTR, STEREO_ONLY_CODE_MID_ICDF, STEREO_PRED_JOINT_ICDF, STEREO_PRED_QUANT_Q13, UNIFORM3_ICDF, UNIFORM5_ICDF } from './tables.js';
import { rshiftRound, sat16, smlabb, smlawb, smulbb, smulwb } from './macros.js';
import {
  CODE_CONDITIONALLY, CODE_INDEPENDENTLY, CODE_INDEPENDENTLY_NO_LTP_SCALING, FLAG_DECODE_LBRR, FLAG_DECODE_NORMAL,
  FLAG_PACKET_LOST, MAX_FRAME_LENGTH, SilkChannel, TYPE_NO_VOICE_ACTIVITY,
} from './decoder.js';

/** @typedef {import('../core/entdec.js').EcDec} EcDec */

export const SILK_DEC_INVALID_SAMPLING_FREQUENCY = -200;
export const SILK_DEC_INVALID_FRAME_SIZE = -203;

const STEREO_INTERP_LEN_MS = 8;
const STEREO_QUANT_STEP_Q16 = 6554; // SILK_FIX_CONST( 0.5 / STEREO_QUANT_SUB_STEPS, 16 )
const MAX_API_FS_KHZ = 48;
// Resampled output of one frame: 20 ms at 48 kHz
const MAX_OUT = 20 * MAX_API_FS_KHZ;

/** silk_decoder: two channel states and the stereo state. */
export class SilkDecoder {
  constructor() {
    this.channelState = [new SilkChannel(), new SilkChannel()];
    // stereo_dec_state
    this.predPrevQ13 = new Int16Array(2);
    this.sMid = new Int16Array(2);
    this.sSide = new Int16Array(2);
    // Not cleared by a reset (as in libopus)
    this.nChannelsAPI = 0;
    this.nChannelsInternal = 0;
    this.prevDecodeOnlyMiddle = 0;
    /** Samples per channel written by the last decode(). */
    this.nSamplesOut = 0;
    // Scratch
    this.msPredQ13 = new Int32Array(2);
    this.ix = new Int32Array(6);
    this.out1 = [new Int16Array(MAX_FRAME_LENGTH + 2), new Int16Array(MAX_FRAME_LENGTH + 2)];
    this.out2 = new Int16Array(MAX_OUT);
  }

  /** silk_InitDecoder / silk_ResetDecoder */
  reset() {
    this.channelState[0].init();
    this.channelState[1].init();
    this.predPrevQ13.fill(0);
    this.sMid.fill(0);
    this.sSide.fill(0);
    this.prevDecodeOnlyMiddle = 0;
  }

  /**
   * silk_stereo_decode_pred
   * @param {EcDec} dec
   * @param {Int32Array} predQ13 out [2]
   */
  stereoDecodePred(dec, predQ13) {
    const ix = this.ix;
    // Entropy decoding
    let n = dec.icdf(STEREO_PRED_JOINT_ICDF, 8);
    ix[2] = (n / 5) | 0;
    ix[5] = n - 5 * ix[2];
    for (n = 0; n < 2; n++) {
      ix[3 * n] = dec.icdf(UNIFORM3_ICDF, 8);
      ix[3 * n + 1] = dec.icdf(UNIFORM5_ICDF, 8);
    }
    // Dequantize
    for (n = 0; n < 2; n++) {
      ix[3 * n] += 3 * ix[3 * n + 2];
      const lowQ13 = STEREO_PRED_QUANT_Q13[ix[3 * n]];
      const stepQ13 = smulwb(STEREO_PRED_QUANT_Q13[ix[3 * n] + 1] - lowQ13, STEREO_QUANT_STEP_Q16);
      predQ13[n] = smlabb(lowQ13, stepQ13, 2 * ix[3 * n + 1] + 1);
    }
    // Subtract second from first predictor (helps when actually applying these)
    predQ13[0] -= predQ13[1];
  }

  /**
   * silk_stereo_MS_to_LR: x1 and x2 hold mid and side from index 2.
   * @param {Int16Array} x1
   * @param {Int16Array} x2
   * @param {Int32Array} predQ13
   * @param {number} fsKHz
   * @param {number} frameLength
   */
  stereoMSToLR(x1, x2, predQ13, fsKHz, frameLength) {
    // Buffering
    x1[0] = this.sMid[0];
    x1[1] = this.sMid[1];
    x2[0] = this.sSide[0];
    x2[1] = this.sSide[1];
    this.sMid[0] = x1[frameLength];
    this.sMid[1] = x1[frameLength + 1];
    this.sSide[0] = x2[frameLength];
    this.sSide[1] = x2[frameLength + 1];
    // Interpolate predictors and add prediction to side channel
    let pred0Q13 = this.predPrevQ13[0];
    let pred1Q13 = this.predPrevQ13[1];
    const denomQ16 = ((1 << 16) / (STEREO_INTERP_LEN_MS * fsKHz)) | 0;
    const delta0Q13 = rshiftRound(smulbb(predQ13[0] - this.predPrevQ13[0], denomQ16), 16);
    const delta1Q13 = rshiftRound(smulbb(predQ13[1] - this.predPrevQ13[1], denomQ16), 16);
    const interp = STEREO_INTERP_LEN_MS * fsKHz;
    for (let n = 0; n < frameLength; n++) {
      if (n < interp) {
        pred0Q13 += delta0Q13;
        pred1Q13 += delta1Q13;
      } else if (n === interp) {
        pred0Q13 = predQ13[0];
        pred1Q13 = predQ13[1];
      }
      let sum = ((x1[n] + x1[n + 2] + (x1[n + 1] << 1)) << 9) | 0; // Q11
      sum = smlawb(x2[n + 1] << 8, sum, pred0Q13); // Q8
      sum = smlawb(sum, x1[n + 1] << 11, pred1Q13); // Q8
      x2[n + 1] = sat16(rshiftRound(sum, 8));
    }
    this.predPrevQ13[0] = predQ13[0];
    this.predPrevQ13[1] = predQ13[1];
    // Convert to left/right signals
    for (let n = 0; n < frameLength; n++) {
      const sum = x1[n + 1] + x2[n + 1];
      const diff = x1[n + 1] - x2[n + 1];
      x1[n + 1] = sat16(sum);
      x2[n + 1] = sat16(diff);
    }
  }

  /**
   * silk_Decode: decode one SILK frame into out (float, interleaved with
   * nChannelsAPI channels, from oo); the sample count goes to nSamplesOut.
   * @param {EcDec} dec
   * @param {number} lostFlag 0 normal, 1 lost, 2 decode FEC (LBRR)
   * @param {number} newPacketFlag first call for this packet
   * @param {number} nChannelsAPI
   * @param {number} nChannelsInternal
   * @param {number} apiSampleRate
   * @param {number} internalSampleRate
   * @param {number} payloadSizeMs
   * @param {Float32Array} out
   * @param {number} oo
   * @returns {number} 0 or a SILK error code
   */
  decode(dec, lostFlag, newPacketFlag, nChannelsAPI, nChannelsInternal, apiSampleRate, internalSampleRate, payloadSizeMs, out, oo) {
    const cs = this.channelState;
    const msPredQ13 = this.msPredQ13;
    let decodeOnlyMiddle = 0;
    let ret = 0;
    msPredQ13[0] = 0;
    msPredQ13[1] = 0;
    // Test if first frame in payload
    if (newPacketFlag) {
      for (let n = 0; n < nChannelsInternal; n++) cs[n].nFramesDecoded = 0; // Used to count frames in packet
    }
    // If Mono -> Stereo transition in bitstream: init state of second channel
    if (nChannelsInternal > this.nChannelsInternal) ret += cs[1].init();
    const stereoToMono = nChannelsInternal === 1 && this.nChannelsInternal === 2 && internalSampleRate === 1000 * cs[0].fs_kHz;
    if (cs[0].nFramesDecoded === 0) {
      for (let n = 0; n < nChannelsInternal; n++) {
        const st = cs[n];
        if (payloadSizeMs === 0) {
          // Assuming packet loss, use 10 ms
          st.nFramesPerPacket = 1;
          st.nb_subfr = 2;
        } else if (payloadSizeMs === 10) {
          st.nFramesPerPacket = 1;
          st.nb_subfr = 2;
        } else if (payloadSizeMs === 20) {
          st.nFramesPerPacket = 1;
          st.nb_subfr = 4;
        } else if (payloadSizeMs === 40) {
          st.nFramesPerPacket = 2;
          st.nb_subfr = 4;
        } else if (payloadSizeMs === 60) {
          st.nFramesPerPacket = 3;
          st.nb_subfr = 4;
        } else {
          return SILK_DEC_INVALID_FRAME_SIZE;
        }
        const fsKHzDec = (internalSampleRate >> 10) + 1;
        if (fsKHzDec !== 8 && fsKHzDec !== 12 && fsKHzDec !== 16) return SILK_DEC_INVALID_SAMPLING_FREQUENCY;
        ret += st.setFs(fsKHzDec, apiSampleRate);
      }
    }
    if (nChannelsAPI === 2 && nChannelsInternal === 2 && (this.nChannelsAPI === 1 || this.nChannelsInternal === 1)) {
      this.predPrevQ13.fill(0);
      this.sSide.fill(0);
      cs[1].resampler.copyFrom(cs[0].resampler);
    }
    this.nChannelsAPI = nChannelsAPI;
    this.nChannelsInternal = nChannelsInternal;
    if (apiSampleRate > MAX_API_FS_KHZ * 1000 || apiSampleRate < 8000) return SILK_DEC_INVALID_SAMPLING_FREQUENCY;
    if (lostFlag !== FLAG_PACKET_LOST && cs[0].nFramesDecoded === 0) {
      // First decoder call for this payload
      // Decode VAD flags and LBRR flag
      for (let n = 0; n < nChannelsInternal; n++) {
        for (let i = 0; i < cs[n].nFramesPerPacket; i++) cs[n].VAD_flags[i] = dec.bitLogp(1);
        cs[n].LBRR_flag = dec.bitLogp(1);
      }
      // Decode LBRR flags
      for (let n = 0; n < nChannelsInternal; n++) {
        cs[n].LBRR_flags.fill(0);
        if (cs[n].LBRR_flag) {
          if (cs[n].nFramesPerPacket === 1) {
            cs[n].LBRR_flags[0] = 1;
          } else {
            const LBRRSymbol = dec.icdf(LBRR_FLAGS_ICDF_PTR[cs[n].nFramesPerPacket - 2], 8) + 1;
            for (let i = 0; i < cs[n].nFramesPerPacket; i++) cs[n].LBRR_flags[i] = (LBRRSymbol >> i) & 1;
          }
        }
      }
      if (lostFlag === FLAG_DECODE_NORMAL) {
        // Regular decoding: skip all LBRR data
        for (let i = 0; i < cs[0].nFramesPerPacket; i++) {
          for (let n = 0; n < nChannelsInternal; n++) {
            if (cs[n].LBRR_flags[i]) {
              if (nChannelsInternal === 2 && n === 0) {
                this.stereoDecodePred(dec, msPredQ13);
                if (cs[1].LBRR_flags[i] === 0) decodeOnlyMiddle = dec.icdf(STEREO_ONLY_CODE_MID_ICDF, 8);
              }
              // Use conditional coding if previous frame available
              const condCoding = i > 0 && cs[n].LBRR_flags[i - 1] ? CODE_CONDITIONALLY : CODE_INDEPENDENTLY;
              cs[n].decodeIndices(dec, i, 1, condCoding);
              cs[n].decodePulses(dec);
            }
          }
        }
      }
    }
    // Get MS predictor index
    if (nChannelsInternal === 2) {
      const fi = cs[0].nFramesDecoded;
      if (lostFlag === FLAG_DECODE_NORMAL || (lostFlag === FLAG_DECODE_LBRR && cs[0].LBRR_flags[fi] === 1)) {
        this.stereoDecodePred(dec, msPredQ13);
        // For LBRR data, decode mid-only flag only if side-channel's LBRR flag is false
        if ((lostFlag === FLAG_DECODE_NORMAL && cs[1].VAD_flags[fi] === 0) ||
          (lostFlag === FLAG_DECODE_LBRR && cs[1].LBRR_flags[fi] === 0)) {
          decodeOnlyMiddle = dec.icdf(STEREO_ONLY_CODE_MID_ICDF, 8);
        } else {
          decodeOnlyMiddle = 0;
        }
      } else {
        msPredQ13[0] = this.predPrevQ13[0];
        msPredQ13[1] = this.predPrevQ13[1];
      }
    }
    // Reset side channel decoder prediction memory for first frame with side coding
    if (nChannelsInternal === 2 && decodeOnlyMiddle === 0 && this.prevDecodeOnlyMiddle === 1) {
      const s = cs[1];
      s.outBuf.fill(0);
      s.sLPC_Q14_buf.fill(0);
      s.lagPrev = 100;
      s.LastGainIndex = 10;
      s.prevSignalType = TYPE_NO_VOICE_ACTIVITY;
      s.first_frame_after_reset = 1;
    }
    const out1 = this.out1;
    let hasSide;
    if (lostFlag === FLAG_DECODE_NORMAL) {
      hasSide = !decodeOnlyMiddle;
    } else {
      hasSide = !this.prevDecodeOnlyMiddle ||
        (nChannelsInternal === 2 && lostFlag === FLAG_DECODE_LBRR && cs[1].LBRR_flags[cs[1].nFramesDecoded] === 1);
    }
    // Call decoder for one frame
    let nSamplesOutDec = 0;
    for (let n = 0; n < nChannelsInternal; n++) {
      if (n === 0 || hasSide) {
        const frameIndex = cs[0].nFramesDecoded - n;
        let condCoding;
        // Use independent coding if no previous frame available
        if (frameIndex <= 0) {
          condCoding = CODE_INDEPENDENTLY;
        } else if (lostFlag === FLAG_DECODE_LBRR) {
          condCoding = cs[n].LBRR_flags[frameIndex - 1] ? CODE_CONDITIONALLY : CODE_INDEPENDENTLY;
        } else if (n > 0 && this.prevDecodeOnlyMiddle) {
          // If we skipped a side frame in this packet, we don't
          // need LTP scaling; the LTP state is well-defined.
          condCoding = CODE_INDEPENDENTLY_NO_LTP_SCALING;
        } else {
          condCoding = CODE_CONDITIONALLY;
        }
        nSamplesOutDec = cs[n].decodeFrame(dec, out1[n], 2, lostFlag, condCoding);
      } else {
        out1[n].fill(0, 2, 2 + nSamplesOutDec);
      }
      cs[n].nFramesDecoded++;
    }
    if (nChannelsAPI === 2 && nChannelsInternal === 2) {
      // Convert Mid/Side to Left/Right
      this.stereoMSToLR(out1[0], out1[1], msPredQ13, cs[0].fs_kHz, nSamplesOutDec);
    } else {
      // Buffering
      out1[0][0] = this.sMid[0];
      out1[0][1] = this.sMid[1];
      this.sMid[0] = out1[0][nSamplesOutDec];
      this.sMid[1] = out1[0][nSamplesOutDec + 1];
    }
    // Number of output samples
    const nSamplesOut = ((nSamplesOutDec * apiSampleRate) / smulbb(cs[0].fs_kHz, 1000)) | 0;
    this.nSamplesOut = nSamplesOut;
    const res = this.out2;
    const nOut = Math.min(nChannelsAPI, nChannelsInternal);
    for (let n = 0; n < nOut; n++) {
      // Resample decoded signal to API_sampleRate
      ret += cs[n].resampler.process(res, 0, out1[n], 1, nSamplesOutDec);
      // Interleave if stereo output and stereo stream
      if (nChannelsAPI === 2) {
        for (let i = 0; i < nSamplesOut; i++) out[oo + n + 2 * i] = res[i] * (1 / 32768);
      } else {
        for (let i = 0; i < nSamplesOut; i++) out[oo + i] = res[i] * (1 / 32768);
      }
    }
    // Create two channel output from mono stream
    if (nChannelsAPI === 2 && nChannelsInternal === 1) {
      if (stereoToMono) {
        // Resample right channel for newly collapsed stereo just in case
        // we weren't doing collapsing when switching to mono
        ret += cs[1].resampler.process(res, 0, out1[0], 1, nSamplesOutDec);
        for (let i = 0; i < nSamplesOut; i++) out[oo + 1 + 2 * i] = res[i] * (1 / 32768);
      } else {
        for (let i = 0; i < nSamplesOut; i++) out[oo + 1 + 2 * i] = out[oo + 2 * i];
      }
    }
    if (lostFlag === FLAG_PACKET_LOST) {
      // On packet loss, remove the gain clamping to prevent having the energy "bounce back"
      // if we lose packets when the energy is going down
      for (let i = 0; i < this.nChannelsInternal; i++) cs[i].LastGainIndex = 10;
    } else {
      this.prevDecodeOnlyMiddle = decodeOnlyMiddle;
    }
    return ret;
  }
}

