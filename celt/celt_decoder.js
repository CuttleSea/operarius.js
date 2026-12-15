// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The CELT decoder.
// Ported from libopus 1.6.1 (celt/celt_decoder.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2010 Xiph.Org Foundation
   Copyright (c) 2008 Gregory Maxwell
   Written by Jean-Marc Valin and Gregory Maxwell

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

// The CELT decoder (RFC 6716 §4.3) for the static 48 kHz mode: one frame of
// 2.5, 5, 10 or 20 ms per call, mono or stereo, output at 48, 24, 16, 12 or
// 8 kHz, and the packet loss concealment (pitch-based, or noise after long
// losses). The float build of libopus is followed operation by operation.
//
// All buffers are allocated once, in the constructor; decoding a frame
// allocates nothing.

import { EcDec } from '../core/entdec.js';
import { BITRES } from '../core/entcode.js';
import { OPUS_BAD_ARG, OPUS_INTERNAL_ERROR, OPUS_OK } from '../packet.js';
import { EBANDS, MODE, PREEMPH, WINDOW } from './tables.js';
import { COMBFILTER_MINPERIOD, SPREAD_ICDF, TAPSET_ICDF, TF_SELECT_TABLE, TRIM_ICDF, combFilter, initCaps, resamplingFactor } from './celt.js';
import { unquantCoarseEnergy, unquantEnergyFinalise, unquantFineEnergy } from './quant_bands.js';
import { Allocation, computeAllocation } from './rate.js';
import { QuantScratch, antiCollapse, denormaliseBands, quantAllBands } from './bands.js';
import { SPREAD_NORMAL, renormaliseVector } from './vq.js';
import { mdctBackward } from './mdct.js';
import { PitchScratch, pitchDownsample, pitchSearch } from './pitch.js';
import { celtAutocorr, celtFir, celtIir, celtLpc } from './celt_lpc.js';

const f = Math.fround;

const NB_EBANDS = MODE.nbEBands;
const OVERLAP = MODE.overlap;
const SHORT_MDCT = MODE.shortMdctSize;
const MAX_N = SHORT_MDCT << MODE.maxLM;
/** DECODE_BUFFER_SIZE (DEC_PITCH_BUF_SIZE) */
const DBS = 2048;
const MAX_PERIOD = 1024;
const LPC_ORDER = 24;
const PLC_PITCH_LAG_MAX = 720;
const PLC_PITCH_LAG_MIN = 100;
const CHAN = DBS + OVERLAP;

const FRAME_NONE = 0;
const FRAME_NORMAL = 1;
const FRAME_PLC_NOISE = 2;
const FRAME_PLC_PERIODIC = 3;

const VERY_SMALL = f(1e-30);
const SIG2RES = f(1 / 32768);
const PREEMPH0 = PREEMPH[0];
const LAG_WIN = f(f(0.008) * f(0.008));

/** The CELT decoder state (OpusCustomDecoder) and its scratch buffers. */
export class CeltDecoder {
  /**
   * celt_decoder_init
   * @param {number} fs 48000, 24000, 16000, 12000 or 8000
   * @param {number} channels 1 or 2
   */
  constructor(fs, channels) {
    const downsample = resamplingFactor(fs);
    if ((channels !== 1 && channels !== 2) || downsample === 0) throw new RangeError('CeltDecoder: bad sample rate or channel count');
    this.channels = channels;
    this.streamChannels = channels;
    this.downsample = downsample;
    this.start = 0;
    this.end = MODE.effEBands;
    this.disableInv = channels === 1 ? 1 : 0;
    // Cleared on a reset
    this.rng = 0;
    this.error = 0;
    this.lastPitchIndex = 0;
    this.lossDuration = 0;
    this.plcDuration = 0;
    this.lastFrameType = FRAME_NONE;
    this.skipPlc = 0;
    this.postfilterPeriod = 0;
    this.postfilterPeriodOld = 0;
    this.postfilterGain = 0;
    this.postfilterGainOld = 0;
    this.postfilterTapset = 0;
    this.postfilterTapsetOld = 0;
    this.prefilterAndFold = 0;
    this.preemphMemD = new Float32Array(2);
    /** channels * (DECODE_BUFFER_SIZE + overlap) */
    this.decodeMem = new Float32Array(channels * CHAN);
    this.oldBandE = new Float32Array(2 * NB_EBANDS);
    this.oldLogE = new Float32Array(2 * NB_EBANDS);
    this.oldLogE2 = new Float32Array(2 * NB_EBANDS);
    this.backgroundLogE = new Float32Array(2 * NB_EBANDS);
    this.lpc = new Float32Array(channels * LPC_ORDER);
    // Scratch
    this.ec = new EcDec(new Uint8Array(0), 0);
    this.X = new Float32Array(2 * MAX_N);
    this.freq = new Float32Array(MAX_N);
    this.deemph = new Float32Array(MAX_N);
    this.tfRes = new Int32Array(NB_EBANDS);
    this.cap = new Int32Array(NB_EBANDS);
    this.offsets = new Int32Array(NB_EBANDS);
    this.fineQuant = new Int32Array(NB_EBANDS);
    this.pulses = new Int32Array(NB_EBANDS);
    this.finePriority = new Int32Array(NB_EBANDS);
    this.collapseMasks = new Uint8Array(2 * NB_EBANDS);
    this.alloc = new Allocation();
    this.quant = new QuantScratch();
    this.base = new Int32Array([0, CHAN]);
    this.etmp = new Float32Array(OVERLAP);
    this.lpBuf = new Float32Array(DBS >> 1);
    this.pitch = new PitchScratch(DBS - PLC_PITCH_LAG_MAX, PLC_PITCH_LAG_MAX - PLC_PITCH_LAG_MIN);
    this.exc = new Float32Array(MAX_PERIOD + LPC_ORDER);
    this.firTmp = new Float32Array(MAX_PERIOD);
    this.ac = new Float32Array(LPC_ORDER + 1);
    this.lpcMem = new Float32Array(LPC_ORDER);
    this.rcoef = new Float32Array(LPC_ORDER);
    this.iirY = new Float32Array(MAX_N + OVERLAP + LPC_ORDER);
    this.xx = new Float32Array(DBS);
    this.reset();
  }

  /** OPUS_RESET_STATE */
  reset() {
    this.rng = 0;
    this.error = 0;
    this.lastPitchIndex = 0;
    this.lossDuration = 0;
    this.plcDuration = 0;
    this.postfilterPeriod = 0;
    this.postfilterPeriodOld = 0;
    this.postfilterGain = 0;
    this.postfilterGainOld = 0;
    this.postfilterTapset = 0;
    this.postfilterTapsetOld = 0;
    this.prefilterAndFold = 0;
    this.preemphMemD.fill(0);
    this.decodeMem.fill(0);
    this.oldBandE.fill(0);
    this.backgroundLogE.fill(0);
    this.lpc.fill(0);
    this.oldLogE.fill(-28);
    this.oldLogE2.fill(-28);
    this.skipPlc = 1;
    this.lastFrameType = FRAME_NONE;
  }

  /**
   * CELT_SET_START_BAND
   * @param {number} value
   */
  setStartBand(value) {
    if (value < 0 || value >= NB_EBANDS) return OPUS_BAD_ARG;
    this.start = value;
    return OPUS_OK;
  }

  /**
   * CELT_SET_END_BAND
   * @param {number} value
   */
  setEndBand(value) {
    if (value < 1 || value > NB_EBANDS) return OPUS_BAD_ARG;
    this.end = value;
    return OPUS_OK;
  }

  /**
   * CELT_SET_CHANNELS: channels coded in the stream (output keeps `channels`).
   * @param {number} value
   */
  setStreamChannels(value) {
    if (value < 1 || value > 2) return OPUS_BAD_ARG;
    this.streamChannels = value;
    return OPUS_OK;
  }

  /** OPUS_GET_FINAL_RANGE */
  get finalRange() {
    return this.rng;
  }

  /**
   * deemphasis: de-emphasis, scaling and decimation into pcm, or added to
   * what pcm holds when accum is set (the SILK output in hybrid mode).
   * @param {Float32Array} pcm interleaved, `channels` channels
   * @param {number} po
   * @param {number} N
   * @param {number} accum
   */
  deemphasis(pcm, po, N, accum) {
    const C = this.channels;
    const mem = this.decodeMem;
    const ds = this.downsample;
    const coef0 = PREEMPH0;
    const memD = this.preemphMemD;
    const outSyn = DBS - N;
    if (ds === 1 && C === 2 && !accum) {
      // Special case for stereo with no downsampling and no accumulation.
      let m0 = memD[0];
      let m1 = memD[1];
      const x0 = outSyn;
      const x1 = CHAN + outSyn;
      for (let j = 0; j < N; j++) {
        const tmp0 = f(f(mem[x0 + j] + VERY_SMALL) + m0);
        const tmp1 = f(f(mem[x1 + j] + VERY_SMALL) + m1);
        m0 = f(coef0 * tmp0);
        m1 = f(coef0 * tmp1);
        pcm[po + 2 * j] = f(SIG2RES * tmp0);
        pcm[po + 2 * j + 1] = f(SIG2RES * tmp1);
      }
      memD[0] = m0;
      memD[1] = m1;
      return;
    }
    const scratch = this.deemph;
    const Nd = (N / ds) | 0;
    let c = 0;
    do {
      let m = memD[c];
      const x = c * CHAN + outSyn;
      const y = po + c;
      if (ds > 1) {
        for (let j = 0; j < N; j++) {
          const tmp = f(f(mem[x + j] + VERY_SMALL) + m);
          m = f(coef0 * tmp);
          scratch[j] = tmp;
        }
      } else if (accum) {
        for (let j = 0; j < N; j++) {
          const tmp = f(f(mem[x + j] + m) + VERY_SMALL);
          m = f(coef0 * tmp);
          pcm[y + j * C] = f(pcm[y + j * C] + f(SIG2RES * tmp));
        }
      } else {
        for (let j = 0; j < N; j++) {
          const tmp = f(f(mem[x + j] + VERY_SMALL) + m);
          m = f(coef0 * tmp);
          pcm[y + j * C] = f(SIG2RES * tmp);
        }
      }
      memD[c] = m;
      if (ds > 1) {
        if (accum) {
          for (let j = 0; j < Nd; j++) pcm[y + j * C] = f(pcm[y + j * C] + f(SIG2RES * scratch[j * ds]));
        } else {
          for (let j = 0; j < Nd; j++) pcm[y + j * C] = f(SIG2RES * scratch[j * ds]);
        }
      }
    } while (++c < C);
  }

  /**
   * celt_synthesis: denormalise and inverse MDCT into the end of decodeMem.
   * @param {Float32Array} X
   * @param {Float32Array} bandE
   * @param {number} start
   * @param {number} effEnd
   * @param {number} C stream channels
   * @param {number} CC output channels
   * @param {number} isTransient
   * @param {number} LM
   * @param {number} silence
   */
  synthesis(X, bandE, start, effEnd, C, CC, isTransient, LM, silence) {
    const mem = this.decodeMem;
    const freq = this.freq;
    const ds = this.downsample;
    const N = SHORT_MDCT << LM;
    const M = 1 << LM;
    const outSyn0 = DBS - N;
    const outSyn1 = CHAN + DBS - N;
    let B, NB, shift;
    if (isTransient) {
      B = M;
      NB = SHORT_MDCT;
      shift = MODE.maxLM;
    } else {
      B = 1;
      NB = SHORT_MDCT << LM;
      shift = MODE.maxLM - LM;
    }
    if (CC === 2 && C === 1) {
      // Copying a mono stream to two channels
      denormaliseBands(X, 0, freq, 0, bandE, 0, start, effEnd, M, ds, silence);
      // Store a temporary copy in the output buffer because the IMDCT destroys its input.
      const freq2 = outSyn1 + (OVERLAP >> 1);
      for (let i = 0; i < N; i++) mem[freq2 + i] = freq[i];
      for (let b = 0; b < B; b++) mdctBackward(mem, freq2 + b, mem, outSyn0 + NB * b, WINDOW, OVERLAP, shift, B);
      for (let b = 0; b < B; b++) mdctBackward(freq, b, mem, outSyn1 + NB * b, WINDOW, OVERLAP, shift, B);
    } else if (CC === 1 && C === 2) {
      // Downmixing a stereo stream to mono
      const freq2 = outSyn0 + (OVERLAP >> 1);
      denormaliseBands(X, 0, freq, 0, bandE, 0, start, effEnd, M, ds, silence);
      // Use the output buffer as temp array before downmixing.
      denormaliseBands(X, N, mem, freq2, bandE, NB_EBANDS, start, effEnd, M, ds, silence);
      for (let i = 0; i < N; i++) freq[i] = f(f(0.5 * freq[i]) + f(0.5 * mem[freq2 + i]));
      for (let b = 0; b < B; b++) mdctBackward(freq, b, mem, outSyn0 + NB * b, WINDOW, OVERLAP, shift, B);
    } else {
      // Normal case (mono or stereo)
      let c = 0;
      do {
        denormaliseBands(X, c * N, freq, 0, bandE, c * NB_EBANDS, start, effEnd, M, ds, silence);
        for (let b = 0; b < B; b++) mdctBackward(freq, b, mem, c * CHAN + DBS - N + NB * b, WINDOW, OVERLAP, shift, B);
      } while (++c < CC);
    }
  }

  /**
   * prefilter_and_fold: pre-filter the concealed overlap so the next frame's
   * post-filter and TDAC blend with it.
   * @param {number} N
   */
  prefilterAndFoldOverlap(N) {
    const mem = this.decodeMem;
    const etmp = this.etmp;
    let c = 0;
    do {
      const x = c * CHAN + DBS - N;
      combFilter(etmp, 0, mem, x, this.postfilterPeriodOld, this.postfilterPeriod, OVERLAP,
        -this.postfilterGainOld, -this.postfilterGain, this.postfilterTapsetOld, this.postfilterTapset, WINDOW, 0);
      // Simulate TDAC on the concealed audio so that it blends with the
      // MDCT of the next frame.
      for (let i = 0; i < OVERLAP / 2; i++) {
        mem[x + i] = f(f(WINDOW[i] * etmp[OVERLAP - 1 - i]) + f(WINDOW[OVERLAP - i - 1] * etmp[i]));
      }
    } while (++c < this.channels);
  }

  /**
   * The post-filter over the new frame, then the filter state update.
   * @param {number} N
   * @param {number} LM
   * @param {number} pitch the new period (or the current one in PLC)
   * @param {number} gain
   * @param {number} tapset
   */
  postfilter(N, LM, pitch, gain, tapset) {
    const mem = this.decodeMem;
    let c = 0;
    do {
      this.postfilterPeriod = Math.max(this.postfilterPeriod, COMBFILTER_MINPERIOD);
      this.postfilterPeriodOld = Math.max(this.postfilterPeriodOld, COMBFILTER_MINPERIOD);
      const o = c * CHAN + DBS - N;
      combFilter(mem, o, mem, o, this.postfilterPeriodOld, this.postfilterPeriod, SHORT_MDCT,
        this.postfilterGainOld, this.postfilterGain, this.postfilterTapsetOld, this.postfilterTapset, WINDOW, OVERLAP);
      if (LM !== 0) {
        combFilter(mem, o + SHORT_MDCT, mem, o + SHORT_MDCT, this.postfilterPeriod, pitch, N - SHORT_MDCT,
          this.postfilterGain, gain, this.postfilterTapset, tapset, WINDOW, OVERLAP);
      }
    } while (++c < this.channels);
  }

  /**
   * celt_decode_lost: conceal one lost frame of N samples (48 kHz).
   * @param {number} N
   * @param {number} LM
   */
  decodeLost(N, LM) {
    const C = this.channels;
    const mem = this.decodeMem;
    const oldBandE = this.oldBandE;
    const lossDuration = this.lossDuration;
    const start = this.start;
    let currFrameType = FRAME_PLC_PERIODIC;
    if (this.plcDuration >= 40 || start !== 0 || this.skipPlc) currFrameType = FRAME_PLC_NOISE;
    if (currFrameType === FRAME_PLC_NOISE) {
      // Noise-based PLC/CNG
      const X = this.X;
      const end = this.end;
      const effEnd = Math.max(start, Math.min(end, MODE.effEBands));
      let c = 0;
      do {
        const b = c * CHAN;
        mem.copyWithin(b, b + N, b + N + DBS - N + OVERLAP);
      } while (++c < C);
      if (this.prefilterAndFold) this.prefilterAndFoldOverlap(N);
      // Energy decay
      const decay = lossDuration === 0 ? 1.5 : 0.5;
      c = 0;
      do {
        for (let i = start; i < end; i++) {
          const k = c * NB_EBANDS + i;
          const e = f(oldBandE[k] - decay);
          oldBandE[k] = this.backgroundLogE[k] > e ? this.backgroundLogE[k] : e;
        }
      } while (++c < C);
      let seed = this.rng;
      for (c = 0; c < C; c++) {
        for (let i = start; i < effEnd; i++) {
          const boffs = N * c + (EBANDS[i] << LM);
          const blen = (EBANDS[i + 1] - EBANDS[i]) << LM;
          for (let j = 0; j < blen; j++) {
            seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
            X[boffs + j] = (seed | 0) >> 20;
          }
          renormaliseVector(X, boffs, blen, 1);
        }
      }
      this.rng = seed;
      this.synthesis(X, oldBandE, start, effEnd, C, C, 0, LM, 0);
      // Run the postfilter with the last parameters.
      this.postfilter(N, LM, this.postfilterPeriod, this.postfilterGain, this.postfilterTapset);
      this.postfilterPeriodOld = this.postfilterPeriod;
      this.postfilterGainOld = this.postfilterGain;
      this.postfilterTapsetOld = this.postfilterTapset;
      this.prefilterAndFold = 0;
      // Skip regular PLC until we get two consecutive packets.
      this.skipPlc = 1;
    } else {
      // Pitch-based PLC
      let fade = 1;
      let pitchIndex;
      const fresh = this.lastFrameType !== FRAME_PLC_PERIODIC;
      if (fresh) {
        pitchDownsample(mem, this.base, this.lpBuf, DBS >> 1, C, 2, this.xx);
        pitchIndex = pitchSearch(this.lpBuf, PLC_PITCH_LAG_MAX >> 1, this.lpBuf, 0,
          DBS - PLC_PITCH_LAG_MAX, PLC_PITCH_LAG_MAX - PLC_PITCH_LAG_MIN, this.pitch);
        pitchIndex = PLC_PITCH_LAG_MAX - pitchIndex;
        this.lastPitchIndex = pitchIndex;
      } else {
        pitchIndex = this.lastPitchIndex;
        fade = f(0.8);
      }
      // We want the excitation for 2 pitch periods in order to look for a
      // decaying signal, but we can't get more than MAX_PERIOD.
      const excLength = Math.min(2 * pitchIndex, MAX_PERIOD);
      const exc = this.exc; // exc[i] of C is exc[LPC_ORDER + i] here
      const E = LPC_ORDER;
      const lpc = this.lpc;
      let c = 0;
      do {
        let S1 = 0;
        const buf = c * CHAN;
        for (let i = 0; i < MAX_PERIOD + LPC_ORDER; i++) exc[i] = mem[buf + DBS - MAX_PERIOD - LPC_ORDER + i];
        if (fresh) {
          const ac = this.ac;
          // Compute LPC coefficients for the last MAX_PERIOD samples before
          // the first loss so we can work in the excitation-filter domain.
          celtAutocorr(exc, E, ac, WINDOW, OVERLAP, LPC_ORDER, MAX_PERIOD, this.xx);
          // Add a noise floor of -40 dB.
          ac[0] = f(ac[0] * f(1.0001));
          // Use lag windowing to stabilize the Levinson-Durbin recursion.
          for (let i = 1; i <= LPC_ORDER; i++) ac[i] = f(ac[i] - f(f(f(ac[i] * LAG_WIN) * i) * i));
          celtLpc(lpc, ac, LPC_ORDER, c * LPC_ORDER);
        }
        // Compute the excitation for exc_length samples before the loss.
        celtFir(exc, E + MAX_PERIOD - excLength, lpc, c * LPC_ORDER, this.firTmp, 0, excLength, LPC_ORDER, this.rcoef);
        for (let i = 0; i < excLength; i++) exc[E + MAX_PERIOD - excLength + i] = this.firTmp[i];
        // Check if the waveform is decaying, and if so how fast.
        let decay;
        {
          let E1 = 1;
          let E2 = 1;
          const decayLength = excLength >> 1;
          for (let i = 0; i < decayLength; i++) {
            let e = exc[E + MAX_PERIOD - decayLength + i];
            E1 = f(E1 + f(e * e));
            e = exc[E + MAX_PERIOD - 2 * decayLength + i];
            E2 = f(E2 + f(e * e));
          }
          E1 = E1 < E2 ? E1 : E2;
          decay = f(Math.sqrt(f(E1 / E2)));
        }
        // Move the decoder memory one frame to the left.
        mem.copyWithin(buf, buf + N, buf + DBS);
        // Extrapolate from the end of the excitation with a period of
        // pitch_index, scaling down each period by an additional factor of decay.
        const extrapolationOffset = MAX_PERIOD - pitchIndex;
        const extrapolationLen = N + OVERLAP;
        let attenuation = f(fade * decay);
        for (let i = 0, j = 0; i < extrapolationLen; i++, j++) {
          if (j >= pitchIndex) {
            j -= pitchIndex;
            attenuation = f(attenuation * decay);
          }
          mem[buf + DBS - N + i] = f(attenuation * exc[E + extrapolationOffset + j]);
          // Energy of the previously decoded signal whose excitation we're copying.
          const tmp = mem[buf + DBS - MAX_PERIOD - N + extrapolationOffset + j];
          S1 = f(S1 + f(tmp * tmp));
        }
        const lpcMem = this.lpcMem;
        for (let i = 0; i < LPC_ORDER; i++) lpcMem[i] = mem[buf + DBS - N - 1 - i];
        // Apply the synthesis filter to convert the excitation back into the signal domain.
        celtIir(mem, buf + DBS - N, lpc, c * LPC_ORDER, mem, buf + DBS - N, extrapolationLen, LPC_ORDER,
          lpcMem, this.rcoef, this.iirY);
        // Attenuate if the synthesis energy is higher than expected.
        let S2 = 0;
        for (let i = 0; i < extrapolationLen; i++) {
          const tmp = mem[buf + DBS - N + i];
          S2 = f(S2 + f(tmp * tmp));
        }
        // The test is written this way to catch NaNs as well.
        if (!(S1 > f(f(0.2) * S2))) {
          mem.fill(0, buf + DBS - N, buf + DBS - N + extrapolationLen);
        } else if (S1 < S2) {
          const ratio = f(Math.sqrt(f(f(S1 + 1) / f(S2 + 1))));
          for (let i = 0; i < OVERLAP; i++) {
            const tmpG = f(1 - f(WINDOW[i] * f(1 - ratio)));
            mem[buf + DBS - N + i] = f(tmpG * mem[buf + DBS - N + i]);
          }
          for (let i = OVERLAP; i < extrapolationLen; i++) mem[buf + DBS - N + i] = f(ratio * mem[buf + DBS - N + i]);
        }
      } while (++c < C);
      this.prefilterAndFold = 1;
    }
    // Saturate to something large to avoid wrap-around.
    this.lossDuration = Math.min(10000, lossDuration + (1 << LM));
    this.plcDuration = Math.min(10000, this.plcDuration + (1 << LM));
    this.lastFrameType = currFrameType;
  }

  /**
   * tf_decode
   * @param {number} start
   * @param {number} end
   * @param {number} isTransient
   * @param {number} LM
   * @param {EcDec} dec
   */
  tfDecode(start, end, isTransient, LM, dec) {
    const tfRes = this.tfRes;
    let budget = dec.storage * 8;
    let tell = dec.tell();
    let logp = isTransient ? 2 : 4;
    const tfSelectRsv = LM > 0 && tell + logp + 1 <= budget ? 1 : 0;
    budget -= tfSelectRsv;
    let tfChanged = 0;
    let curr = 0;
    for (let i = start; i < end; i++) {
      if (tell + logp <= budget) {
        curr ^= dec.bitLogp(logp);
        tell = dec.tell();
        tfChanged |= curr;
      }
      tfRes[i] = curr;
      logp = isTransient ? 4 : 5;
    }
    let tfSelect = 0;
    const table = TF_SELECT_TABLE[LM];
    if (tfSelectRsv && table[4 * isTransient + 0 + tfChanged] !== table[4 * isTransient + 2 + tfChanged]) {
      tfSelect = dec.bitLogp(1);
    }
    for (let i = start; i < end; i++) tfRes[i] = table[4 * isTransient + 2 * tfSelect + tfRes[i]];
  }

  /**
   * celt_decode_with_ec: decode one CELT frame of `len` bytes (data from
   * index 0), or conceal a lost one (data null or len <= 1), into pcm
   * (interleaved, `channels` channels, from po). frameSize is in output
   * samples per channel. Returns the samples per channel written, or a
   * negative error code.
   * @param {Uint8Array | null} data
   * @param {number} len
   * @param {Float32Array} pcm
   * @param {number} po
   * @param {number} frameSize
   * @param {EcDec | null} [dec] a decoder already reading data (the Opus layer's), else this frame's own
   * @param {number} [accum] add the output to what pcm holds (hybrid and SILK-only modes)
   */
  decode(data, len, pcm, po, frameSize, dec = null, accum = 0) {
    const CC = this.channels;
    const C = this.streamChannels;
    const mem = this.decodeMem;
    const oldBandE = this.oldBandE;
    const oldLogE = this.oldLogE;
    const oldLogE2 = this.oldLogE2;
    const backgroundLogE = this.backgroundLogE;
    const start = this.start;
    const end = this.end;
    frameSize *= this.downsample;
    let LM;
    for (LM = 0; LM <= MODE.maxLM; LM++) {
      if (SHORT_MDCT << LM === frameSize) break;
    }
    if (LM > MODE.maxLM) return OPUS_BAD_ARG;
    const M = 1 << LM;
    if (len < 0 || len > 1275 || pcm === null) return OPUS_BAD_ARG;
    const N = M * SHORT_MDCT;
    let effEnd = end;
    if (effEnd > MODE.effEBands) effEnd = MODE.effEBands;
    if (data === null || len <= 1) {
      this.decodeLost(N, LM);
      this.deemphasis(pcm, po, N, accum);
      return (frameSize / this.downsample) | 0;
    }
    // Check if there are at least two packets received consecutively before
    // turning on the pitch-based PLC
    if (this.lossDuration === 0) this.skipPlc = 0;
    if (dec === null) {
      dec = this.ec;
      dec.init(data, len);
    }
    if (C === 1) {
      for (let i = 0; i < NB_EBANDS; i++) {
        oldBandE[i] = oldBandE[i] > oldBandE[NB_EBANDS + i] ? oldBandE[i] : oldBandE[NB_EBANDS + i];
      }
    }
    let totalBits = len * 8;
    let tell = dec.tell();
    let silence;
    if (tell >= totalBits) silence = 1;
    else if (tell === 1) silence = dec.bitLogp(15);
    else silence = 0;
    if (silence) {
      // Pretend we've read all the remaining bits
      tell = len * 8;
      dec.nbitsTotal += tell - dec.tell();
    }
    let postfilterGain = 0;
    let postfilterPitch = 0;
    let postfilterTapset = 0;
    if (start === 0 && tell + 16 <= totalBits) {
      if (dec.bitLogp(1)) {
        const octave = dec.uint(6);
        postfilterPitch = (16 << octave) + dec.bits(4 + octave) - 1;
        const qg = dec.bits(3);
        if (dec.tell() + 2 <= totalBits) postfilterTapset = dec.icdf(TAPSET_ICDF, 2);
        postfilterGain = f(f(0.09375) * (qg + 1));
      }
      tell = dec.tell();
    }
    let isTransient;
    if (LM > 0 && tell + 3 <= totalBits) {
      isTransient = dec.bitLogp(3);
      tell = dec.tell();
    } else {
      isTransient = 0;
    }
    const shortBlocks = isTransient ? M : 0;
    // Decode the global flags (first symbols in the stream)
    const intraEner = tell + 3 <= totalBits ? dec.bitLogp(3) : 0;
    // If recovering from packet loss, make sure we make the energy prediction
    // safe to reduce the risk of getting loud artifacts.
    if (!intraEner && this.lossDuration !== 0) {
      let c = 0;
      do {
        let safety = 0;
        const missing = Math.min(10, this.lossDuration >> LM);
        if (LM === 0) safety = 1.5;
        else if (LM === 1) safety = 0.5;
        for (let i = start; i < end; i++) {
          const k = c * NB_EBANDS + i;
          const mx = oldLogE[k] > oldLogE2[k] ? oldLogE[k] : oldLogE2[k];
          if (oldBandE[k] < mx) {
            // If energy is going down already, continue the trend.
            let E0 = oldBandE[k];
            const E1 = oldLogE[k];
            const E2 = oldLogE2[k];
            const a = f(E1 - E0);
            const b = f(0.5 * f(E2 - E0));
            let slope = a > b ? a : b;
            slope = slope < 2 ? slope : 2;
            const d = f((1 + missing) * slope);
            E0 = f(E0 - (0 > d ? 0 : d));
            oldBandE[k] = -20 > E0 ? -20 : E0;
          } else {
            // Otherwise take the min of the last frames.
            let m = oldBandE[k] < oldLogE[k] ? oldBandE[k] : oldLogE[k];
            m = m < oldLogE2[k] ? m : oldLogE2[k];
            oldBandE[k] = m;
          }
          // Shorter frames have more natural fluctuations -- play it safe.
          oldBandE[k] = f(oldBandE[k] - safety);
        }
      } while (++c < 2);
    }
    // Get band energies
    unquantCoarseEnergy(start, end, oldBandE, intraEner, dec, C, LM);
    this.tfDecode(start, end, isTransient, LM, dec);
    tell = dec.tell();
    let spreadDecision = SPREAD_NORMAL;
    if (tell + 4 <= totalBits) spreadDecision = dec.icdf(SPREAD_ICDF, 5);
    const cap = this.cap;
    initCaps(cap, LM, C);
    const offsets = this.offsets;
    let dynallocLogp = 6;
    totalBits <<= BITRES;
    tell = dec.tellFrac();
    for (let i = start; i < end; i++) {
      const width = (C * (EBANDS[i + 1] - EBANDS[i])) << LM;
      // quanta is 6 bits, but no more than 1 bit/sample
      // and no less than 1/8 bit/sample
      const quanta = Math.min(width << BITRES, Math.max(6 << BITRES, width));
      let dynallocLoopLogp = dynallocLogp;
      let boost = 0;
      while (tell + (dynallocLoopLogp << BITRES) < totalBits && boost < cap[i]) {
        const flag = dec.bitLogp(dynallocLoopLogp);
        tell = dec.tellFrac();
        if (!flag) break;
        boost += quanta;
        totalBits -= quanta;
        dynallocLoopLogp = 1;
      }
      offsets[i] = boost;
      // Making dynalloc more likely
      if (boost > 0) dynallocLogp = Math.max(2, dynallocLogp - 1);
    }
    const allocTrim = tell + (6 << BITRES) <= totalBits ? dec.icdf(TRIM_ICDF, 7) : 5;
    let bits = ((len * 8) << BITRES) - dec.tellFrac() - 1;
    const antiCollapseRsv = isTransient && LM >= 2 && bits >= (LM + 2) << BITRES ? 1 << BITRES : 0;
    bits -= antiCollapseRsv;
    const a = this.alloc;
    const codedBands = computeAllocation(start, end, offsets, cap, allocTrim, bits, this.pulses,
      this.fineQuant, this.finePriority, C, LM, dec, a);
    unquantFineEnergy(start, end, oldBandE, this.fineQuant, dec, C);
    let c = 0;
    do {
      const b = c * CHAN;
      mem.copyWithin(b, b + N, b + N + DBS - N + OVERLAP);
    } while (++c < CC);
    // Decode fixed codebook
    const X = this.X;
    this.rng = quantAllBands(start, end, X, C, this.collapseMasks, this.pulses, shortBlocks, spreadDecision,
      a.dualStereo, a.intensity, this.tfRes, len * (8 << BITRES) - antiCollapseRsv, a.balance, dec, LM,
      codedBands, this.rng, this.disableInv, this.quant);
    let antiCollapseOn = 0;
    if (antiCollapseRsv > 0) antiCollapseOn = dec.bits(1);
    unquantEnergyFinalise(start, end, oldBandE, this.fineQuant, this.finePriority, len * 8 - dec.tell(), dec, C);
    if (antiCollapseOn) {
      antiCollapse(X, this.collapseMasks, LM, C, N, start, end, oldBandE, oldLogE, oldLogE2, this.pulses, this.rng);
    }
    if (silence) {
      for (let i = 0; i < C * NB_EBANDS; i++) oldBandE[i] = -28;
    }
    if (this.prefilterAndFold) this.prefilterAndFoldOverlap(N);
    this.synthesis(X, oldBandE, start, effEnd, C, CC, isTransient, LM, silence);
    this.postfilter(N, LM, postfilterPitch, postfilterGain, postfilterTapset);
    this.postfilterPeriodOld = this.postfilterPeriod;
    this.postfilterGainOld = this.postfilterGain;
    this.postfilterTapsetOld = this.postfilterTapset;
    this.postfilterPeriod = postfilterPitch;
    this.postfilterGain = postfilterGain;
    this.postfilterTapset = postfilterTapset;
    if (LM !== 0) {
      this.postfilterPeriodOld = this.postfilterPeriod;
      this.postfilterGainOld = this.postfilterGain;
      this.postfilterTapsetOld = this.postfilterTapset;
    }
    if (C === 1) oldBandE.copyWithin(NB_EBANDS, 0, NB_EBANDS);
    if (!isTransient) {
      oldLogE2.set(oldLogE);
      oldLogE.set(oldBandE);
    } else {
      for (let i = 0; i < 2 * NB_EBANDS; i++) oldLogE[i] = oldLogE[i] < oldBandE[i] ? oldLogE[i] : oldBandE[i];
    }
    // In normal circumstances, we only allow the noise floor to increase by
    // up to 2.4 dB/second, but when we're in DTX we give the weight of
    // all missing packets to the update packet.
    const maxBackgroundIncrease = f(Math.min(160, this.lossDuration + M) * f(0.001));
    for (let i = 0; i < 2 * NB_EBANDS; i++) {
      const v = f(backgroundLogE[i] + maxBackgroundIncrease);
      backgroundLogE[i] = v < oldBandE[i] ? v : oldBandE[i];
    }
    // In case start or end were to change
    c = 0;
    do {
      for (let i = 0; i < start; i++) {
        oldBandE[c * NB_EBANDS + i] = 0;
        oldLogE[c * NB_EBANDS + i] = oldLogE2[c * NB_EBANDS + i] = -28;
      }
      for (let i = end; i < NB_EBANDS; i++) {
        oldBandE[c * NB_EBANDS + i] = 0;
        oldLogE[c * NB_EBANDS + i] = oldLogE2[c * NB_EBANDS + i] = -28;
      }
    } while (++c < 2);
    this.rng = dec.rng;
    this.deemphasis(pcm, po, N, accum);
    this.lossDuration = 0;
    this.plcDuration = 0;
    this.lastFrameType = FRAME_NORMAL;
    this.prefilterAndFold = 0;
    if (dec.tell() > 8 * len) return OPUS_INTERNAL_ERROR;
    if (dec.error) this.error = 1;
    return (frameSize / this.downsample) | 0;
  }
}
