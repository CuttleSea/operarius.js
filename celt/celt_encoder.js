// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The CELT encoder.
// Ported from libopus 1.6.1 (celt/celt_encoder.c).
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

// The CELT encoder for the static 48 kHz mode: one frame of 2.5, 5, 10 or
// 20 ms per call, mono or stereo, CBR or (constrained) VBR, as the Opus
// encoder drives it in CELT-only mode. The float build of libopus is followed
// operation by operation (C float expressions are rounded where C rounds them,
// double-precision literals are kept double), so that given the same input
// the bitstream is the reference encoder's. The surround masking (energyMask)
// and LFE paths serve the multistream surround encoder (multistream.js). Not
// ported: the tonality analysis inputs (the reference is run with the
// analysis off), hybrid-mode details, and upsampling (the input is always
// 48 kHz).
//
// All buffers are allocated once, in the constructor; encoding a frame
// allocates nothing.

import { EcEnc } from '../core/entenc.js';
import { BITRES, ilog } from '../core/entcode.js';
import { EBANDS, E_MEANS, LOGN, MODE, PREEMPH, WINDOW } from './tables.js';
import {
  COMBFILTER_MAXPERIOD, COMBFILTER_MINPERIOD, SPREAD_ICDF, TAPSET_ICDF, TF_SELECT_TABLE, TRIM_ICDF,
  combFilter, initCaps,
} from './celt.js';
import { CoarseScratch, amp2Log2, quantCoarseEnergy, quantEnergyFinalise, quantFineEnergy } from './quant_bands.js';
import { Allocation, computeAllocation } from './rate.js';
import { haar1 } from './bands.js';
import {
  QuantEncScratch, SpreadState, computeBandEnergies, hysteresisDecision, normaliseBands, quantAllBandsEnc,
  spreadingDecision,
} from './bands_enc.js';
import { SPREAD_AGGRESSIVE, SPREAD_NONE, SPREAD_NORMAL } from './vq.js';
import { mdctForward } from './mdct.js';
import { PitchScratch, celtInnerProd, pitchDownsample, pitchSearch, removeDoubling } from './pitch.js';
import { celtExp2, celtLog2, celtMaxabs16 } from './mathops.js';

const f = Math.fround;
const NB_EBANDS = MODE.nbEBands;
const OVERLAP = MODE.overlap;
const MAX_N = MODE.shortMdctSize << MODE.maxLM;
const EPSILON = f(1e-15);

/** OPUS_BITRATE_MAX: no bitrate set (CBR at the given packet size). */
export const CELT_BITRATE_MAX = -1;

const INV_TABLE = new Uint8Array([
  255, 255, 156, 110, 86, 70, 59, 51, 45, 40, 37, 33, 31, 28, 26, 25,
  23, 22, 21, 20, 19, 18, 17, 16, 16, 15, 15, 14, 13, 13, 12, 12,
  12, 12, 11, 11, 11, 10, 10, 10, 9, 9, 9, 9, 9, 9, 8, 8,
  8, 8, 8, 7, 7, 7, 7, 7, 7, 6, 6, 6, 6, 6, 6, 6,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 5, 5, 5, 5, 5, 5, 5,
  5, 5, 5, 5, 5, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
  4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 3, 3,
  3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2,
]);

const INTENSITY_THRESHOLDS = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 16, 24, 36, 44, 50, 56, 62, 67, 72, 79, 88, 106, 134]);
const INTENSITY_HYSTERESIS = new Float32Array([1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 3, 3, 4, 5, 6, 8, 8]);

/**
 * bitrate_to_bits
 * @param {number} bitrate @param {number} Fs @param {number} frameSize
 */
export function bitrateToBits(bitrate, Fs, frameSize) {
  return Math.trunc((bitrate * 6) / Math.trunc((6 * Fs) / frameSize));
}

/**
 * bits_to_bitrate
 * @param {number} bits @param {number} Fs @param {number} frameSize
 */
export function bitsToBitrate(bits, Fs, frameSize) {
  return Math.trunc((bits * Math.trunc((6 * Fs) / frameSize)) / 6);
}

/** Scratch of transientAnalysis etc. (results of the C pointer arguments). */
class TransientResult {
  constructor() {
    this.tfEstimate = 0;
    this.tfChan = 0;
    this.weakTransient = 0;
  }
}

const TONE_LPC = new Float32Array(2);

/**
 * tone_lpc: a 2nd-order LPC fit (forward and backward covariance) of x at
 * the given delay, into TONE_LPC. Returns 1 if the fit failed.
 * @param {Float32Array} x
 * @param {number} len
 * @param {number} delay
 */
function toneLpc(x, len, delay) {
  let r00 = 0, r01 = 0, r11, r02 = 0, r12, r22;
  // Compute correlations as if using the forward prediction covariance method.
  for (let i = 0; i < len - 2 * delay; i++) {
    r00 = f(r00 + f(x[i] * x[i]));
    r01 = f(r01 + f(x[i] * x[i + delay]));
    r02 = f(r02 + f(x[i] * x[i + 2 * delay]));
  }
  let edges = 0;
  for (let i = 0; i < delay; i++) edges = f(edges + f(f(x[len + i - 2 * delay] * x[len + i - 2 * delay]) - f(x[i] * x[i])));
  r11 = f(r00 + edges);
  edges = 0;
  for (let i = 0; i < delay; i++) edges = f(edges + f(f(x[len + i - delay] * x[len + i - delay]) - f(x[i + delay] * x[i + delay])));
  r22 = f(r11 + edges);
  edges = 0;
  for (let i = 0; i < delay; i++) edges = f(edges + f(f(x[len + i - 2 * delay] * x[len + i - delay]) - f(x[i] * x[i + delay])));
  r12 = f(r01 + edges);
  // Reverse and sum to get the backward contribution.
  {
    const R00 = f(r00 + r22);
    const R01 = f(r01 + r12);
    const R11 = f(2 * r11);
    const R02 = f(2 * r02);
    const R12 = f(r12 + r01);
    const R22 = f(r00 + r22);
    r00 = R00;
    r01 = R01;
    r11 = R11;
    r02 = R02;
    r12 = R12;
    r22 = R22;
  }
  // Solve A*x=b, where A=[r00, r01; r01, r11] and b=[r02; r12].
  const den = f(f(r00 * r11) - f(r01 * r01));
  if (den < f(f(0.001) * f(r00 * r11))) return 1;
  const num1 = f(f(r02 * r11) - f(r01 * r12));
  if (num1 >= den) TONE_LPC[1] = 1;
  else if (num1 <= -den) TONE_LPC[1] = -1;
  else TONE_LPC[1] = f(num1 / den);
  const num0 = f(f(r00 * r12) - f(r02 * r01));
  if (f(0.5 * num0) >= den) TONE_LPC[0] = f(1.999999);
  else if (f(0.5 * num0) <= -den) TONE_LPC[0] = -f(1.999999);
  else TONE_LPC[0] = f(num0 / den);
  return 0;
}

/**
 * The CELT encoder state (OpusCustomEncoder) and its frame encoder.
 */
export class CeltEncoder {
  /** @param {number} channels 1 or 2 */
  constructor(channels) {
    if (channels !== 1 && channels !== 2) throw new RangeError('channels must be 1 or 2');
    this.channels = channels;
    this.streamChannels = channels;
    this.forceIntra = 0;
    this.clip = 1;
    this.disablePf = 0;
    this.complexity = 5;
    this.start = 0;
    this.end = MODE.effEBands;
    this.bitrate = CELT_BITRATE_MAX;
    this.vbr = 0;
    this.constrainedVbr = 1;
    this.lossRate = 0;
    this.lsbDepth = 24;
    this.disableInv = 0;
    /** OPUS_SET_LFE: 1 for the LFE stream of a surround encoder. */
    this.lfe = 0;
    /** OPUS_SET_ENERGY_MASK: the surround masking (21 values per channel), or null. */
    this.energyMask = /** @type {Float32Array | null} */ (null);
    this.surroundDynalloc = new Float32Array(NB_EBANDS);
    /** CELT_SET_SILK_INFO: the SILK layer's signal type and quantisation offset (hybrid mode). */
    this.silkInfo = { signalType: 0, offset: 0 };
    /** The range coder of a frame coded on its own (celt_encode_with_ec with enc NULL). */
    this.ownEc = new EcEnc(new Uint8Array(0), 0);

    // State cleared on a reset.
    this.rng = 0;
    this.spreadDecision = 0;
    this.delayedIntra = new Float32Array(1);
    this.spread = new SpreadState();
    this.lastCodedBands = 0;
    this.prefilterPeriod = 0;
    this.prefilterGain = 0;
    this.prefilterTapset = 0;
    this.consecTransient = 0;
    this.preemphMemE = new Float32Array(2);
    this.vbrReservoir = 0;
    this.vbrDrift = 0;
    this.vbrOffset = 0;
    this.vbrCount = 0;
    this.overlapMax = 0;
    this.stereoSaving = 0;
    this.intensity = 0;
    this.specAvg = 0;
    this.inMem = new Float32Array(channels * OVERLAP);
    this.prefilterMem = new Float32Array(channels * COMBFILTER_MAXPERIOD);
    this.oldBandE = new Float32Array(2 * NB_EBANDS);
    this.oldLogE = new Float32Array(2 * NB_EBANDS);
    this.oldLogE2 = new Float32Array(2 * NB_EBANDS);
    this.energyError = new Float32Array(2 * NB_EBANDS);

    // Scratch.
    this.inBuf = new Float32Array(2 * (MAX_N + OVERLAP));
    this.freq = new Float32Array(2 * MAX_N);
    this.X = new Float32Array(2 * MAX_N);
    this.bandE = new Float32Array(2 * NB_EBANDS);
    this.bandLogE = new Float32Array(2 * NB_EBANDS);
    this.bandLogE2 = new Float32Array(2 * NB_EBANDS);
    this.error = new Float32Array(2 * NB_EBANDS);
    this.offsets = new Int32Array(NB_EBANDS);
    this.importance = new Int32Array(NB_EBANDS);
    this.spreadWeight = new Int32Array(NB_EBANDS);
    this.tfRes = new Int32Array(NB_EBANDS);
    this.cap = new Int32Array(NB_EBANDS);
    this.pulses = new Int32Array(NB_EBANDS);
    this.fineQuant = new Int32Array(NB_EBANDS);
    this.finePriority = new Int32Array(NB_EBANDS);
    this.collapseMasks = new Uint8Array(2 * NB_EBANDS);
    this.alloc = new Allocation();
    this.coarse = new CoarseScratch();
    this.quant = new QuantEncScratch();
    this.tr = new TransientResult();
    this.transientTmp = new Float32Array(MAX_N + OVERLAP);
    this.toneX = new Float32Array(MAX_N + OVERLAP);
    this.pre = new Float32Array(2 * (MAX_N + COMBFILTER_MAXPERIOD));
    this.preOff = new Int32Array([0, MAX_N + COMBFILTER_MAXPERIOD]);
    this.pitchBuf = new Float32Array((COMBFILTER_MAXPERIOD + MAX_N) >> 1);
    this.pitchAc = new Float32Array((COMBFILTER_MAXPERIOD + MAX_N) >> 1);
    this.pitchScratch = new PitchScratch(MAX_N, COMBFILTER_MAXPERIOD - 3 * COMBFILTER_MINPERIOD);
    this.yyLookup = new Float32Array((COMBFILTER_MAXPERIOD >> 1) + 1);
    this.T0 = new Int32Array(1);
    this.metric = new Int32Array(NB_EBANDS);
    this.path0 = new Int32Array(NB_EBANDS);
    this.path1 = new Int32Array(NB_EBANDS);
    this.tfTmp = new Float32Array(MAX_N >> 2);
    this.tfTmp1 = new Float32Array(MAX_N >> 2);
    this.follower = new Float32Array(2 * NB_EBANDS);
    this.noiseFloor = new Float32Array(NB_EBANDS);
    this.bandLogE3 = new Float32Array(NB_EBANDS);
    this.mask = new Float32Array(NB_EBANDS);
    this.sig = new Float32Array(NB_EBANDS);
    this.reset();
  }

  /** OPUS_RESET_STATE */
  reset() {
    this.rng = 0;
    this.spreadDecision = SPREAD_NORMAL;
    this.delayedIntra[0] = 1;
    this.spread.tonalAverage = 256;
    this.spread.hfAverage = 0;
    this.spread.tapsetDecision = 0;
    this.lastCodedBands = 0;
    this.prefilterPeriod = 0;
    this.prefilterGain = 0;
    this.prefilterTapset = 0;
    this.consecTransient = 0;
    this.preemphMemE.fill(0);
    this.vbrReservoir = 0;
    this.vbrDrift = 0;
    this.vbrOffset = 0;
    this.vbrCount = 0;
    this.overlapMax = 0;
    this.stereoSaving = 0;
    this.intensity = 0;
    this.specAvg = 0;
    this.inMem.fill(0);
    this.prefilterMem.fill(0);
    this.oldBandE.fill(0);
    this.oldLogE.fill(-28);
    this.oldLogE2.fill(-28);
    this.energyError.fill(0);
    // OPUS_RESET_STATE clears these too (they lie after ENCODER_RESET_START).
    this.silkInfo.signalType = 0;
    this.silkInfo.offset = 0;
    this.energyMask = null;
  }

  /**
   * transient_analysis
   * @param {Float32Array} inp channel c at c * len
   * @param {number} len
   * @param {number} C
   * @param {number} allowWeakTransients
   * @param {number} toneFreq
   * @param {number} toneishness
   * @returns {number} isTransient (tfEstimate, tfChan, weakTransient in this.tr)
   */
  transientAnalysis(inp, len, C, allowWeakTransients, toneFreq, toneishness) {
    const tmp = this.transientTmp;
    const r = this.tr;
    let isTransient = 0;
    let maskMetric = 0;
    // Forward masking: 6.7 dB/ms.
    let forwardDecay = f(0.0625);
    r.weakTransient = 0;
    // For lower bitrates, let's be more conservative and have a forward masking
    // decay of 3.3 dB/ms. This avoids having to code transients at very low
    // bitrate (mostly for hybrid), which can result in unstable energy and/or
    // partial collapse.
    if (allowWeakTransients) forwardDecay = f(0.03125);
    const fd1 = f(1 - forwardDecay);
    const len2 = len >> 1;
    for (let c = 0; c < C; c++) {
      let mem0 = 0;
      let mem1 = 0;
      // High-pass filter: (1 - 2*z^-1 + z^-2) / (1 - z^-1 + .5*z^-2)
      for (let i = 0; i < len; i++) {
        const x = inp[i + c * len];
        const y = f(mem0 + x);
        // Modified code to shorten dependency chains:
        const mem00 = mem0;
        mem0 = f(f(mem0 - x) + f(0.5 * mem1));
        mem1 = f(x - mem00);
        tmp[i] = y;
      }
      // First few samples are bad because we don't propagate the memory
      tmp.fill(0, 0, 12);
      let mean = 0;
      mem0 = 0;
      // Grouping by two to reduce complexity
      // Forward pass to compute the post-echo threshold
      for (let i = 0; i < len2; i++) {
        const x2 = f(f(tmp[2 * i] * tmp[2 * i]) + f(tmp[2 * i + 1] * tmp[2 * i + 1]));
        mean = f(mean + x2);
        mem0 = f(x2 + f(fd1 * mem0));
        tmp[i] = f(forwardDecay * mem0);
      }
      mem0 = 0;
      let maxE = 0;
      // Backward pass to compute the pre-echo threshold
      for (let i = len2 - 1; i >= 0; i--) {
        // Backward masking: 13.9 dB/ms.
        mem0 = f(tmp[i] + f(0.875 * mem0));
        tmp[i] = f(0.125 * mem0);
        const m8 = f(0.125 * mem0);
        maxE = maxE > m8 ? maxE : m8;
      }
      // As a compromise with the old transient detector, frame energy is the
      // geometric mean of the energy and half the max
      mean = f(Math.sqrt(f(mean * maxE) * 0.5 * len2));
      // Inverse of the mean energy in Q15+6
      const norm = f(len2 / f(EPSILON + mean));
      // Compute harmonic mean discarding the unreliable boundaries
      // The data is smooth, so we only take 1/4th of the samples
      let unmask = 0;
      const n64 = f(64 * norm);
      for (let i = 12; i < len2 - 5; i += 4) {
        const v = Math.floor(f(n64 * f(tmp[i] + EPSILON)));
        // NaN (never seen: the Opus layer filters the input) counts as 0.
        const id = v > 0 ? (v < 127 ? v : 127) : 0;
        unmask += INV_TABLE[id];
      }
      // Normalize, compensate for the 1/4th of the sample and the factor of 6 in the inverse table
      unmask = Math.trunc((64 * unmask * 4) / (6 * (len2 - 17)));
      if (unmask > maskMetric) {
        r.tfChan = c;
        maskMetric = unmask;
      }
    }
    isTransient = maskMetric > 200 ? 1 : 0;
    // Prevent the transient detector from confusing the partial cycle of a
    // very low frequency tone with a transient.
    if (toneishness > f(0.98) && toneFreq < f(0.026)) {
      isTransient = 0;
      maskMetric = 0;
    }
    // For low bitrates, define "weak transients" that need to be
    // handled differently to avoid partial collapse.
    if (allowWeakTransients && isTransient && maskMetric < 600) {
      isTransient = 0;
      r.weakTransient = 1;
    }
    // Arbitrary metric for VBR boost
    let tfMax = f(f(Math.sqrt(27 * maskMetric)) - 42);
    if (!(tfMax > 0)) tfMax = 0;
    const tm = 163 < tfMax ? 163 : tfMax;
    const t = f(f(0.0069) * tm) - 0.139;
    r.tfEstimate = f(Math.sqrt(0 > t ? 0 : t));
    return isTransient;
  }

  /**
   * tone_detect: detects pure or nearly pure tones.
   * @param {Float32Array} inp channel c at c * N
   * @param {number} CC
   * @param {number} N
   * @param {Float32Array} toneishness one entry, out
   * @returns {number} the tone frequency (radians per sample) or -1
   */
  toneDetect(inp, CC, N, toneishness) {
    const x = this.toneX;
    let delay = 1;
    if (CC === 2) {
      for (let i = 0; i < N; i++) x[i] = f(inp[i] + inp[i + N]);
    } else {
      for (let i = 0; i < N; i++) x[i] = inp[i];
    }
    let fail = toneLpc(x, N, delay);
    // If our LPC filter resonates too close to DC, retry the analysis with down-sampling.
    while (delay <= 16 && (fail || (TONE_LPC[0] > 1 && TONE_LPC[1] < 0))) {
      delay *= 2;
      fail = toneLpc(x, N, delay);
    }
    // Check that our filter has complex roots.
    let freq;
    if (!fail && f(TONE_LPC[0] * TONE_LPC[0]) + 3.999999 * TONE_LPC[1] < 0) {
      // Squared radius of the poles.
      toneishness[0] = -TONE_LPC[1];
      freq = f(Math.acos(f(0.5 * TONE_LPC[0])) / delay);
    } else {
      freq = -1;
      toneishness[0] = 0;
    }
    return freq;
  }

  /**
   * run_prefilter: the pitch pre-filter. Returns pf_on; the pitch, gain and
   * quantised gain are left in this.pfPitch, this.pfGain, this.pfQg.
   * @param {Float32Array} inp
   * @param {number} CC
   * @param {number} N
   * @param {number} prefilterTapset
   * @param {number} enabled
   * @param {number} complexity
   * @param {number} tfEstimate
   * @param {number} nbAvailableBytes
   * @param {number} toneFreq
   * @param {number} toneishness
   */
  runPrefilter(inp, CC, N, prefilterTapset, enabled, complexity, tfEstimate, nbAvailableBytes, toneFreq, toneishness) {
    const maxPeriod = COMBFILTER_MAXPERIOD;
    const minPeriod = COMBFILTER_MINPERIOD;
    const pre = this.pre;
    const preOff = this.preOff;
    const prefilterMem = this.prefilterMem;
    const before = [0, 0];
    const after = [0, 0];
    let cancelPitch = 0;
    let pitchIndex;
    let gain1;
    let c = 0;
    do {
      pre.set(prefilterMem.subarray(c * maxPeriod, (c + 1) * maxPeriod), preOff[c]);
      pre.set(inp.subarray(c * (N + OVERLAP) + OVERLAP, c * (N + OVERLAP) + OVERLAP + N), preOff[c] + maxPeriod);
    } while (++c < CC);
    // If we detect that the signal is dominated by a single tone, don't rely on the standard pitch
    // estimator, as it can become unreliable.
    if (enabled && toneishness > f(0.99)) {
      let multiple = 1;
      // Using aliased version of the postfilter above 24 kHz.
      // First value is purposely slightly above pi to avoid triggering for Fs=48kHz.
      if (toneFreq >= f(3.1416)) toneFreq = f(f(3.141593) - toneFreq);
      // If the pitch is too high for our post-filter, apply pitch doubling until
      // we can get something that fits (not ideal, but better than nothing).
      while (toneFreq >= f(multiple * f(0.39))) multiple++;
      if (toneFreq > f(0.006148)) {
        pitchIndex = Math.min(Math.floor(0.5 + (2 * Math.PI * multiple) / toneFreq), COMBFILTER_MAXPERIOD - 2);
      } else {
        // If the pitch is too low, using a very high pitch will actually give us an improvement
        // due to the DC component of the filter that will be close to our tone. Again, not ideal,
        // but if we only have a single tone, it's better than nothing.
        pitchIndex = COMBFILTER_MINPERIOD;
      }
      gain1 = f(0.75);
    } else if (enabled && complexity >= 5) {
      const len = (maxPeriod + N) >> 1;
      pitchDownsample(pre, preOff, this.pitchBuf, len, CC, 2, this.pitchAc);
      // Don't search for the fir last 1.5 octave of the range because
      // there's too many false-positives due to short-term correlation
      pitchIndex = pitchSearch(this.pitchBuf, maxPeriod >> 1, this.pitchBuf, 0, N, maxPeriod - 3 * minPeriod, this.pitchScratch);
      pitchIndex = maxPeriod - pitchIndex;
      this.T0[0] = pitchIndex;
      gain1 = removeDoubling(this.pitchBuf, maxPeriod, minPeriod, N, this.T0, this.prefilterPeriod, this.prefilterGain, this.yyLookup);
      pitchIndex = this.T0[0];
      if (pitchIndex > maxPeriod - 2) pitchIndex = maxPeriod - 2;
      gain1 = f(f(0.7) * gain1);
      if (this.lossRate > 2) gain1 = f(0.5 * gain1);
      if (this.lossRate > 4) gain1 = f(0.5 * gain1);
      if (this.lossRate > 8) gain1 = 0;
    } else {
      gain1 = 0;
      pitchIndex = COMBFILTER_MINPERIOD;
    }
    // Gain threshold for enabling the prefilter/postfilter
    let pfThreshold = f(0.2);
    // Adjusting the threshold based on rate and continuity
    if (Math.abs(pitchIndex - this.prefilterPeriod) * 10 > pitchIndex) {
      pfThreshold = f(pfThreshold + f(0.2));
      // Completely disable the prefilter on strong transients without continuity.
      if (tfEstimate > f(0.98)) gain1 = 0;
    }
    if (nbAvailableBytes < 25) pfThreshold = f(pfThreshold + f(0.1));
    if (nbAvailableBytes < 35) pfThreshold = f(pfThreshold + f(0.1));
    if (this.prefilterGain > f(0.4)) pfThreshold = f(pfThreshold - f(0.1));
    if (this.prefilterGain > f(0.55)) pfThreshold = f(pfThreshold - f(0.1));
    // Hard threshold at 0.2
    pfThreshold = pfThreshold > f(0.2) ? pfThreshold : f(0.2);
    let pfOn;
    let qg;
    if (gain1 < pfThreshold) {
      gain1 = 0;
      pfOn = 0;
      qg = 0;
    } else {
      // This block is not gated by a total bits check only because
      // of the nbAvailableBytes check above.
      if (Math.abs(f(gain1 - this.prefilterGain)) < f(0.1)) gain1 = this.prefilterGain;
      qg = Math.floor(f(0.5 + f(f(gain1 * 32) / 3))) - 1;
      qg = Math.max(0, Math.min(7, qg));
      gain1 = f(f(0.09375) * (qg + 1));
      pfOn = 1;
    }
    c = 0;
    do {
      const offset = MODE.shortMdctSize - OVERLAP;
      const io = c * (N + OVERLAP);
      this.prefilterPeriod = Math.max(this.prefilterPeriod, COMBFILTER_MINPERIOD);
      inp.set(this.inMem.subarray(c * OVERLAP, (c + 1) * OVERLAP), io);
      let b = 0;
      for (let i = 0; i < N; i++) b = f(b + Math.abs(inp[io + OVERLAP + i]));
      before[c] = b;
      if (offset) {
        combFilter(inp, io + OVERLAP, pre, preOff[c] + maxPeriod, this.prefilterPeriod, this.prefilterPeriod, offset,
          -this.prefilterGain, -this.prefilterGain, this.prefilterTapset, this.prefilterTapset, WINDOW, 0);
      }
      combFilter(inp, io + OVERLAP + offset, pre, preOff[c] + maxPeriod + offset, this.prefilterPeriod, pitchIndex, N - offset,
        -this.prefilterGain, -gain1, this.prefilterTapset, prefilterTapset, WINDOW, OVERLAP);
      let a = 0;
      for (let i = 0; i < N; i++) a = f(a + Math.abs(inp[io + OVERLAP + i]));
      after[c] = a;
    } while (++c < CC);
    if (CC === 2) {
      const g25 = f(f(0.25) * gain1);
      const thresh0 = f(f(g25 * before[0]) + f(f(0.01) * before[1]));
      const thresh1 = f(f(g25 * before[1]) + f(f(0.01) * before[0]));
      // Don't use the filter if one channel gets significantly worse.
      if (f(after[0] - before[0]) > thresh0 || f(after[1] - before[1]) > thresh1) cancelPitch = 1;
      // Use the filter only if at least one channel gets significantly better.
      if (f(before[0] - after[0]) < thresh0 && f(before[1] - after[1]) < thresh1) cancelPitch = 1;
    } else if (after[0] > before[0]) {
      // Check that the mono channel actually got better.
      cancelPitch = 1;
    }
    // If needed, revert to a gain of zero.
    if (cancelPitch) {
      c = 0;
      do {
        const offset = MODE.shortMdctSize - OVERLAP;
        const io = c * (N + OVERLAP);
        inp.set(pre.subarray(preOff[c] + maxPeriod, preOff[c] + maxPeriod + N), io + OVERLAP);
        combFilter(inp, io + OVERLAP + offset, pre, preOff[c] + maxPeriod + offset, this.prefilterPeriod, pitchIndex, OVERLAP,
          -this.prefilterGain, 0, this.prefilterTapset, prefilterTapset, WINDOW, OVERLAP);
      } while (++c < CC);
      gain1 = 0;
      pfOn = 0;
      qg = 0;
    }
    c = 0;
    do {
      const io = c * (N + OVERLAP);
      this.inMem.set(inp.subarray(io + N, io + N + OVERLAP), c * OVERLAP);
      const pm = c * maxPeriod;
      if (N > maxPeriod) {
        prefilterMem.set(pre.subarray(preOff[c] + N, preOff[c] + N + maxPeriod), pm);
      } else {
        prefilterMem.copyWithin(pm, pm + N, pm + maxPeriod);
        prefilterMem.set(pre.subarray(preOff[c] + maxPeriod, preOff[c] + maxPeriod + N), pm + maxPeriod - N);
      }
    } while (++c < CC);
    this.pfGain = gain1;
    this.pfPitch = pitchIndex;
    this.pfQg = qg;
    return pfOn;
  }

  /**
   * compute_mdcts
   * @param {number} shortBlocks
   * @param {number} C
   * @param {number} CC
   * @param {number} LM
   */
  computeMdcts(shortBlocks, C, CC, LM) {
    const inp = this.inBuf;
    const out = this.freq;
    let N, B, shift;
    if (shortBlocks) {
      B = shortBlocks;
      N = MODE.shortMdctSize;
      shift = MODE.maxLM;
    } else {
      B = 1;
      N = MODE.shortMdctSize << LM;
      shift = MODE.maxLM - LM;
    }
    let c = 0;
    do {
      for (let b = 0; b < B; b++) {
        // Interleaving the sub-frames while doing the MDCTs
        mdctForward(inp, c * (B * N + OVERLAP) + b * N, out, b + c * N * B, WINDOW, OVERLAP, shift, B);
      }
    } while (++c < CC);
    if (CC === 2 && C === 1) {
      for (let i = 0; i < B * N; i++) out[i] = f(f(0.5 * out[i]) + f(0.5 * out[B * N + i]));
    }
  }

  /**
   * tf_analysis
   * @param {number} len
   * @param {number} isTransient
   * @param {number} lambda
   * @param {number} N0
   * @param {number} LM
   * @param {number} tfEstimate
   * @param {number} tfChan
   * @returns {number} tf_select (tf_res in this.tfRes)
   */
  tfAnalysis(len, isTransient, lambda, N0, LM, tfEstimate, tfChan) {
    const X = this.X;
    const tfRes = this.tfRes;
    const importance = this.importance;
    const metric = this.metric;
    const path0 = this.path0;
    const path1 = this.path1;
    const tmp = this.tfTmp;
    const tmp1 = this.tfTmp1;
    const tbl = TF_SELECT_TABLE[LM];
    const selcost = [0, 0];
    let tfSelect = 0;
    const d = f(f(0.5) - tfEstimate);
    const bias = f(f(0.04) * (f(-0.25) > d ? f(-0.25) : d));
    for (let i = 0; i < len; i++) {
      let bestLevel = 0;
      const N = (EBANDS[i + 1] - EBANDS[i]) << LM;
      // band is too narrow to be split down to LM=-1
      const narrow = EBANDS[i + 1] - EBANDS[i] === 1 ? 1 : 0;
      const src = tfChan * N0 + (EBANDS[i] << LM);
      for (let j = 0; j < N; j++) tmp[j] = X[src + j];
      let L1 = l1Metric(tmp, N, isTransient ? LM : 0, bias);
      let bestL1 = L1;
      // Check the -1 case for transients
      if (isTransient && !narrow) {
        for (let j = 0; j < N; j++) tmp1[j] = tmp[j];
        haar1(tmp1, 0, N >> LM, 1 << LM);
        L1 = l1Metric(tmp1, N, LM + 1, bias);
        if (L1 < bestL1) {
          bestL1 = L1;
          bestLevel = -1;
        }
      }
      for (let k = 0; k < LM + (isTransient || narrow ? 0 : 1); k++) {
        const B = isTransient ? LM - k - 1 : k + 1;
        haar1(tmp, 0, N >> k, 1 << k);
        L1 = l1Metric(tmp, N, B, bias);
        if (L1 < bestL1) {
          bestL1 = L1;
          bestLevel = k + 1;
        }
      }
      // metric is in Q1 to be able to select the mid-point (-0.5) for narrower bands
      if (isTransient) metric[i] = 2 * bestLevel;
      else metric[i] = -2 * bestLevel;
      // For bands that can't be split to -1, set the metric to the half-way point to avoid
      // biasing the decision
      if (narrow && (metric[i] === 0 || metric[i] === -2 * LM)) metric[i] -= 1;
    }
    // Search for the optimal tf resolution, including tf_select
    for (let sel = 0; sel < 2; sel++) {
      let cost0 = importance[0] * Math.abs(metric[0] - 2 * tbl[4 * isTransient + 2 * sel + 0]);
      let cost1 = importance[0] * Math.abs(metric[0] - 2 * tbl[4 * isTransient + 2 * sel + 1]) + (isTransient ? 0 : lambda);
      for (let i = 1; i < len; i++) {
        const curr0 = Math.min(cost0, cost1 + lambda);
        const curr1 = Math.min(cost0 + lambda, cost1);
        cost0 = curr0 + importance[i] * Math.abs(metric[i] - 2 * tbl[4 * isTransient + 2 * sel + 0]);
        cost1 = curr1 + importance[i] * Math.abs(metric[i] - 2 * tbl[4 * isTransient + 2 * sel + 1]);
      }
      selcost[sel] = Math.min(cost0, cost1);
    }
    // For now, we're conservative and only allow tf_select=1 for transients.
    if (selcost[1] < selcost[0] && isTransient) tfSelect = 1;
    let cost0 = importance[0] * Math.abs(metric[0] - 2 * tbl[4 * isTransient + 2 * tfSelect + 0]);
    let cost1 = importance[0] * Math.abs(metric[0] - 2 * tbl[4 * isTransient + 2 * tfSelect + 1]) + (isTransient ? 0 : lambda);
    // Viterbi forward pass
    for (let i = 1; i < len; i++) {
      let curr0, curr1;
      let from0 = cost0;
      let from1 = cost1 + lambda;
      if (from0 < from1) {
        curr0 = from0;
        path0[i] = 0;
      } else {
        curr0 = from1;
        path0[i] = 1;
      }
      from0 = cost0 + lambda;
      from1 = cost1;
      if (from0 < from1) {
        curr1 = from0;
        path1[i] = 0;
      } else {
        curr1 = from1;
        path1[i] = 1;
      }
      cost0 = curr0 + importance[i] * Math.abs(metric[i] - 2 * tbl[4 * isTransient + 2 * tfSelect + 0]);
      cost1 = curr1 + importance[i] * Math.abs(metric[i] - 2 * tbl[4 * isTransient + 2 * tfSelect + 1]);
    }
    tfRes[len - 1] = cost0 < cost1 ? 0 : 1;
    // Viterbi backward pass to check the decisions
    for (let i = len - 2; i >= 0; i--) {
      if (tfRes[i + 1] === 1) tfRes[i] = path1[i + 1];
      else tfRes[i] = path0[i + 1];
    }
    return tfSelect;
  }

  /**
   * dynalloc_analysis
   * @returns {number} maxDepth (offsets, importance, spreadWeight, totBoost filled)
   */
  dynallocAnalysis(start, end, C, isTransient, LM, effectiveBytes, toneFreq, toneishness) {
    const bandLogE = this.bandLogE;
    const bandLogE2 = this.bandLogE2;
    const oldBandE = this.oldBandE;
    const offsets = this.offsets;
    const importance = this.importance;
    const spreadWeight = this.spreadWeight;
    const follower = this.follower;
    const noiseFloor = this.noiseFloor;
    const bandLogE3 = this.bandLogE3;
    const mask = this.mask;
    const sig = this.sig;
    const vbr = this.vbr;
    const constrainedVbr = this.constrainedVbr;
    let totBoost = 0;
    offsets.fill(0);
    // Dynamic allocation code
    let maxDepth = f(-31.9);
    for (let i = 0; i < end; i++) {
      // Noise floor must take into account eMeans, the depth, the width of the bands
      // and the preemphasis filter (approx. square of bark band ID)
      noiseFloor[i] = f(f(f(f(f(f(0.0625) * LOGN[i]) + f(0.5)) + (9 - this.lsbDepth)) - E_MEANS[i]) + f(f(f(0.0062) * (i + 5)) * (i + 5)));
    }
    let c = 0;
    do {
      for (let i = 0; i < end; i++) {
        const v = f(bandLogE[c * NB_EBANDS + i] - noiseFloor[i]);
        maxDepth = maxDepth > v ? maxDepth : v;
      }
    } while (++c < C);
    {
      // Compute a really simple masking model to avoid taking into account completely masked
      // bands when computing the spreading decision.
      for (let i = 0; i < end; i++) mask[i] = f(bandLogE[i] - noiseFloor[i]);
      if (C === 2) {
        for (let i = 0; i < end; i++) {
          const v = f(bandLogE[NB_EBANDS + i] - noiseFloor[i]);
          mask[i] = mask[i] > v ? mask[i] : v;
        }
      }
      for (let i = 0; i < end; i++) sig[i] = mask[i];
      for (let i = 1; i < end; i++) {
        const v = f(mask[i - 1] - 2);
        mask[i] = mask[i] > v ? mask[i] : v;
      }
      for (let i = end - 2; i >= 0; i--) {
        const v = f(mask[i + 1] - 3);
        mask[i] = mask[i] > v ? mask[i] : v;
      }
      const md = f(maxDepth - 12);
      const md0 = 0 > md ? 0 : md;
      for (let i = 0; i < end; i++) {
        // Compute SMR: Mask is never more than 72 dB below the peak and never below the noise floor.
        const smr = f(sig[i] - (md0 > mask[i] ? md0 : mask[i]));
        // Clamp SMR to make sure we're not shifting by something negative or too large.
        const shift = Math.min(5, Math.max(0, -Math.floor(f(0.5 + smr))));
        spreadWeight[i] = 32 >> shift;
      }
    }
    // Make sure that dynamic allocation can't make us bust the budget.
    // We enable the feature starting at 24 kb/s for 20-ms frames
    // and 96 kb/s for 2.5 ms frames.
    if (effectiveBytes >= 30 + 5 * LM && !this.lfe) {
      let last = 0;
      c = 0;
      do {
        const fo = c * NB_EBANDS;
        for (let i = 0; i < end; i++) bandLogE3[i] = bandLogE2[c * NB_EBANDS + i];
        if (LM === 0) {
          // For 2.5 ms frames, the first 8 bands have just one bin, so the
          // energy is highly unreliable (high variance). For that reason,
          // we take the max with the previous energy so that at least 2 bins
          // are getting used.
          for (let i = 0; i < Math.min(8, end); i++) {
            const a = bandLogE2[c * NB_EBANDS + i];
            const b = oldBandE[c * NB_EBANDS + i];
            bandLogE3[i] = a > b ? a : b;
          }
        }
        follower[fo] = bandLogE3[0];
        for (let i = 1; i < end; i++) {
          // The last band to be at least 3 dB higher than the previous one
          // is the last we'll consider. Otherwise, we run into problems on
          // bandlimited signals.
          if (bandLogE3[i] > f(bandLogE3[i - 1] + f(0.5))) last = i;
          const v = f(follower[fo + i - 1] + f(1.5));
          follower[fo + i] = v < bandLogE3[i] ? v : bandLogE3[i];
        }
        for (let i = last - 1; i >= 0; i--) {
          const v = f(follower[fo + i + 1] + 2);
          const m = v < bandLogE3[i] ? v : bandLogE3[i];
          follower[fo + i] = follower[fo + i] < m ? follower[fo + i] : m;
        }
        // Combine with a median filter to avoid dynalloc triggering unnecessarily.
        // The "offset" value controls how conservative we are -- a higher offset
        // reduces the impact of the median filter and makes dynalloc use more bits.
        const offset = 1;
        for (let i = 2; i < end - 2; i++) {
          const v = f(medianOf5(bandLogE3, i - 2) - offset);
          follower[fo + i] = follower[fo + i] > v ? follower[fo + i] : v;
        }
        let tmp = f(medianOf3(bandLogE3, 0) - offset);
        follower[fo] = follower[fo] > tmp ? follower[fo] : tmp;
        follower[fo + 1] = follower[fo + 1] > tmp ? follower[fo + 1] : tmp;
        tmp = f(medianOf3(bandLogE3, end - 3) - offset);
        follower[fo + end - 2] = follower[fo + end - 2] > tmp ? follower[fo + end - 2] : tmp;
        follower[fo + end - 1] = follower[fo + end - 1] > tmp ? follower[fo + end - 1] : tmp;
        for (let i = 0; i < end; i++) follower[fo + i] = follower[fo + i] > noiseFloor[i] ? follower[fo + i] : noiseFloor[i];
      } while (++c < C);
      if (C === 2) {
        for (let i = start; i < end; i++) {
          // Consider 24 dB "cross-talk"
          let v = f(follower[i] - 4);
          follower[NB_EBANDS + i] = follower[NB_EBANDS + i] > v ? follower[NB_EBANDS + i] : v;
          v = f(follower[NB_EBANDS + i] - 4);
          follower[i] = follower[i] > v ? follower[i] : v;
          const a = f(bandLogE[i] - follower[i]);
          const b = f(bandLogE[NB_EBANDS + i] - follower[NB_EBANDS + i]);
          follower[i] = f(0.5 * f((0 > a ? 0 : a) + (0 > b ? 0 : b)));
        }
      } else {
        for (let i = start; i < end; i++) {
          const a = f(bandLogE[i] - follower[i]);
          follower[i] = 0 > a ? 0 : a;
        }
      }
      const surroundDynalloc = this.surroundDynalloc;
      for (let i = start; i < end; i++) follower[i] = follower[i] > surroundDynalloc[i] ? follower[i] : surroundDynalloc[i];
      for (let i = start; i < end; i++) {
        const v = follower[i] < 4 ? follower[i] : 4;
        importance[i] = Math.floor(f(0.5 + f(13 * celtExp2(v))));
      }
      // For non-transient CBR/CVBR frames, halve the dynalloc contribution
      if ((!vbr || constrainedVbr) && !isTransient) {
        for (let i = start; i < end; i++) follower[i] = f(0.5 * follower[i]);
      }
      for (let i = start; i < end; i++) {
        if (i < 8) follower[i] = f(follower[i] * 2);
        if (i >= 12) follower[i] = f(0.5 * follower[i]);
      }
      // Compensate for Opus' under-allocation on tones.
      if (toneishness > f(0.98)) {
        const freqBin = Math.floor(0.5 + f(toneFreq * 120) / Math.PI);
        for (let i = start; i < end; i++) {
          if (freqBin >= EBANDS[i] && freqBin <= EBANDS[i + 1]) follower[i] = f(follower[i] + 2);
          if (freqBin >= EBANDS[i] - 1 && freqBin <= EBANDS[i + 1] + 1) follower[i] = f(follower[i] + 1);
          if (freqBin >= EBANDS[i] - 2 && freqBin <= EBANDS[i + 1] + 2) follower[i] = f(follower[i] + 1);
          if (freqBin >= EBANDS[i] - 3 && freqBin <= EBANDS[i + 1] + 3) follower[i] = f(follower[i] + 0.5);
        }
        if (freqBin >= EBANDS[end]) {
          follower[end - 1] = f(follower[end - 1] + 2);
          follower[end - 2] = f(follower[end - 2] + 1);
        }
      }
      for (let i = start; i < end; i++) {
        let boost, boostBits;
        follower[i] = follower[i] < 4 ? follower[i] : 4;
        const width = (C * (EBANDS[i + 1] - EBANDS[i])) << LM;
        if (width < 6) {
          boost = Math.trunc(follower[i]);
          boostBits = (boost * width) << BITRES;
        } else if (width > 48) {
          boost = Math.trunc(f(follower[i] * 8));
          boostBits = ((boost * width) << BITRES) / 8 | 0;
        } else {
          boost = Math.trunc(f(f(follower[i] * width) / 6));
          boostBits = (boost * 6) << BITRES;
        }
        // For CBR and non-transient CVBR frames, limit dynalloc to 2/3 of the bits
        if ((!vbr || (constrainedVbr && !isTransient)) && (totBoost + boostBits) >> BITRES >> 3 > ((2 * effectiveBytes) / 3 | 0)) {
          const cap = ((2 * effectiveBytes) / 3 | 0) << BITRES << 3;
          offsets[i] = cap - totBoost;
          totBoost = cap;
          break;
        } else {
          offsets[i] = boost;
          totBoost += boostBits;
        }
      }
    } else {
      for (let i = start; i < end; i++) importance[i] = 13;
    }
    this.totBoost = totBoost;
    return maxDepth;
  }

  /**
   * alloc_trim_analysis
   */
  allocTrimAnalysis(end, LM, C, N0, tfEstimate, intensity, equivRate, surroundTrim) {
    const X = this.X;
    const bandLogE = this.bandLogE;
    let diff = 0;
    let trim = f(5);
    // At low bitrate, reducing the trim seems to help. At higher bitrates, it's less
    // clear what's best, so we're keeping it as it was before, at least for now.
    if (equivRate < 64000) {
      trim = f(4);
    } else if (equivRate < 80000) {
      const frac = (equivRate - 64000) >> 10;
      trim = f(4 + f(f(1 / 16) * frac));
    }
    if (C === 2) {
      let sum = 0;
      // Compute inter-channel correlation for low frequencies
      for (let i = 0; i < 8; i++) {
        const partial = celtInnerProd(X, EBANDS[i] << LM, X, N0 + (EBANDS[i] << LM), (EBANDS[i + 1] - EBANDS[i]) << LM);
        sum = f(sum + partial);
      }
      sum = f(f(1 / 8) * sum);
      sum = f(Math.abs(sum));
      sum = 1 < sum ? 1 : sum;
      let minXC = sum;
      for (let i = 8; i < intensity; i++) {
        const partial = celtInnerProd(X, EBANDS[i] << LM, X, N0 + (EBANDS[i] << LM), (EBANDS[i + 1] - EBANDS[i]) << LM);
        const a = f(Math.abs(partial));
        minXC = minXC < a ? minXC : a;
      }
      minXC = f(Math.abs(minXC));
      minXC = 1 < minXC ? 1 : minXC;
      // mid-side savings estimations based on the LF average
      const logXC = celtLog2(f(f(1.001) - f(sum * sum)));
      // mid-side savings estimations based on min correlation
      const h = f(0.5 * logXC);
      const l2 = celtLog2(f(f(1.001) - f(minXC * minXC)));
      const logXC2 = h > l2 ? h : l2;
      const t = f(f(0.75) * logXC);
      trim = f(trim + (-4 > t ? -4 : t));
      const s = f(this.stereoSaving + f(0.25));
      const s2 = f(-f(0.5 * logXC2));
      this.stereoSaving = s < s2 ? s : s2;
    }
    // Estimate spectral tilt
    let c = 0;
    do {
      for (let i = 0; i < end - 1; i++) diff = f(diff + f(bandLogE[i + c * NB_EBANDS] * (2 + 2 * i - end)));
    } while (++c < C);
    diff = f(diff / (C * (end - 1)));
    const t2 = f(f(diff + 1) / 6);
    trim = f(trim - (-2 > (2 < t2 ? 2 : t2) ? -2 : (2 < t2 ? 2 : t2)));
    trim = f(trim - surroundTrim);
    trim = f(trim - f(2 * tfEstimate));
    let trimIndex = Math.floor(f(0.5 + trim));
    trimIndex = Math.max(0, Math.min(10, trimIndex));
    return trimIndex;
  }

  /**
   * stereo_analysis: 1 for dual (L/R) stereo, 0 for mid/side.
   * @param {number} LM @param {number} N0
   */
  stereoAnalysis(LM, N0) {
    const X = this.X;
    let sumLR = EPSILON;
    let sumMS = EPSILON;
    // Use the L1 norm to model the entropy of the L/R signal vs the M/S signal
    for (let i = 0; i < 13; i++) {
      for (let j = EBANDS[i] << LM; j < EBANDS[i + 1] << LM; j++) {
        const L = X[j];
        const R = X[N0 + j];
        const M = f(L + R);
        const S = f(L - R);
        sumLR = f(sumLR + f(Math.abs(L) + Math.abs(R)));
        sumMS = f(sumMS + f(Math.abs(M) + Math.abs(S)));
      }
    }
    sumMS = f(f(0.707107) * sumMS);
    let thetas = 13;
    // We don't need thetas for lower bands with LM<=1
    if (LM <= 1) thetas -= 8;
    return f(((EBANDS[13] << (LM + 1)) + thetas) * sumMS) > f((EBANDS[13] << (LM + 1)) * sumLR) ? 1 : 0;
  }

  /**
   * compute_vbr
   */
  computeVbr(baseTarget, LM, bitrate, C, tfEstimate, maxDepth, temporalVbr, surroundMasking) {
    const lfe = this.lfe;
    const hasSurroundMask = this.energyMask !== null;
    const totBoost = this.totBoost;
    const codedBands = this.lastCodedBands ? this.lastCodedBands : NB_EBANDS;
    let codedBins = EBANDS[codedBands] << LM;
    if (C === 2) codedBins += EBANDS[Math.min(this.intensity, codedBands)] << LM;
    let target = baseTarget;
    // Stereo savings
    if (C === 2) {
      const codedStereoBands = Math.min(this.intensity, codedBands);
      const codedStereoDof = (EBANDS[codedStereoBands] << LM) - codedStereoBands;
      // Maximum fraction of the bits we can save if the signal is mono.
      const maxFrac = f(f(f(0.8) * codedStereoDof) / codedBins);
      const stereoSaving = this.stereoSaving < 1 ? this.stereoSaving : 1;
      const a = f(maxFrac * target);
      const b = f(f(stereoSaving - f(0.1)) * (codedStereoDof << BITRES));
      target -= Math.trunc(a < b ? a : b);
    }
    // Boost the rate according to dynalloc (minus the dynalloc average for calibration).
    target += totBoost - (19 << LM);
    // Apply transient boost, compensating for average boost.
    const tfCalibration = f(0.044);
    target += Math.trunc(f(f(tfEstimate - tfCalibration) * target));
    if (hasSurroundMask && !lfe) {
      const surroundTarget = target + Math.trunc(f(surroundMasking * (codedBins << BITRES)));
      target = Math.max(Math.trunc(target / 4), surroundTarget);
    }
    {
      const bins = EBANDS[NB_EBANDS - 2] << LM;
      let floorDepth = Math.trunc(f(((C * bins) << BITRES) * maxDepth));
      floorDepth = Math.max(floorDepth, target >> 2);
      target = Math.min(target, floorDepth);
    }
    // Make VBR less aggressive for constrained VBR because we can't keep a higher bitrate
    // for long. Needs tuning.
    if ((!hasSurroundMask || lfe) && this.constrainedVbr) target = baseTarget + Math.trunc(f(f(0.67) * (target - baseTarget)));
    if (!hasSurroundMask && tfEstimate < f(0.2)) {
      const amount = f(f(0.0000031) * Math.max(0, Math.min(32000, 96000 - bitrate)));
      const tvbrFactor = f(temporalVbr * amount);
      target += Math.trunc(f(tvbrFactor * target));
    }
    // Don't allow more than doubling the rate
    target = Math.min(2 * baseTarget, target);
    return target;
  }

  /**
   * celt_encode_with_ec: encode one frame into the range coder enc (the
   * Opus layer may have written the SILK layer before it), or, with enc
   * null, into compressed on its own.
   * @param {Float32Array} pcm interleaved, frameSize * channels samples
   * @param {number} frameSize 120, 240, 480 or 960
   * @param {EcEnc | null} enc
   * @param {number} nbCompressedBytes
   * @param {Uint8Array | null} [compressed] the output when enc is null
   * @param {number} [pcmOff] offset of the frame in pcm
   * @returns {number} the bytes used, or a negative error
   */
  encodeWithEc(pcm, frameSize, enc, nbCompressedBytes, compressed = null, pcmOff = 0) {
    if (pcmOff !== 0) {
      const n = frameSize * this.channels;
      if (this.pcmTmp === undefined || this.pcmTmp.length < n) this.pcmTmp = new Float32Array(n);
      this.pcmTmp.set(pcm.subarray(pcmOff, pcmOff + n));
      pcm = this.pcmTmp;
    }
    const CC = this.channels;
    const C = this.streamChannels;
    const start = this.start;
    const end = this.end;
    const hybrid = start !== 0 ? 1 : 0;
    let tfEstimate = 0;
    let shortBlocks = 0;
    let isTransient = 0;
    let pitchIndex = COMBFILTER_MINPERIOD;
    let gain1 = 0;
    let dualStereo = 0;
    let prefilterTapset = 0;
    let pfOn;
    let antiCollapseOn = 0;
    let silence = 0;
    let tfChan = 0;
    let pitchChange = 0;
    let transientGotDisabled = 0;
    let temporalVbr = 0;
    let weakTransient = 0;
    let toneFreq;
    const toneishnessBox = TONEISH;
    const packetSizeCap = 1275;
    if (nbCompressedBytes < 2 || pcm === null) return -1;
    let LM;
    for (LM = 0; LM <= MODE.maxLM; LM++) if (MODE.shortMdctSize << LM === frameSize) break;
    if (LM > MODE.maxLM) return -1;
    const M = 1 << LM;
    const N = M * MODE.shortMdctSize;
    const prefilterMem = this.prefilterMem;
    const oldBandE = this.oldBandE;
    const oldLogE = this.oldLogE;
    const oldLogE2 = this.oldLogE2;
    const energyError = this.energyError;
    let tell0Frac;
    let tell;
    let nbFilledBytes;
    if (enc === null) {
      tell0Frac = tell = 1;
      nbFilledBytes = 0;
    } else {
      tell0Frac = enc.tellFrac();
      tell = enc.tell();
      nbFilledBytes = (tell + 4) >> 3;
    }
    // Can't produce more than 1275 output bytes for the main payload.
    nbCompressedBytes = Math.min(nbCompressedBytes, packetSizeCap);
    let vbrRate;
    let effectiveBytes;
    if (this.vbr && this.bitrate !== CELT_BITRATE_MAX) {
      vbrRate = bitrateToBits(this.bitrate, MODE.Fs, frameSize) << BITRES;
      effectiveBytes = vbrRate >> (3 + BITRES);
    } else {
      vbrRate = 0;
      let tmp = this.bitrate * frameSize;
      if (tell > 1) tmp += tell * MODE.Fs;
      if (this.bitrate !== CELT_BITRATE_MAX) {
        nbCompressedBytes = Math.max(2, Math.min(nbCompressedBytes, Math.trunc((tmp + 4 * MODE.Fs) / (8 * MODE.Fs))));
        if (enc !== null) enc.shrink(nbCompressedBytes);
      }
      effectiveBytes = nbCompressedBytes - nbFilledBytes;
    }
    let nbAvailableBytes = nbCompressedBytes - nbFilledBytes;
    let equivRate = ((nbCompressedBytes * 8 * 50) << (3 - LM)) - (40 * C + 20) * ((400 >> LM) - 50);
    if (this.bitrate !== CELT_BITRATE_MAX) equivRate = Math.min(equivRate, this.bitrate - (40 * C + 20) * ((400 >> LM) - 50));
    if (enc === null) {
      enc = this.ownEc;
      enc.init(/** @type {Uint8Array} */ (compressed), nbCompressedBytes);
    }
    if (vbrRate > 0) {
      // Computes the max bit-rate allowed in VBR mode to avoid violating the
      // target rate and buffering.
      // We must do this up front so that bust-prevention logic triggers
      // correctly if we don't have enough bits.
      if (this.constrainedVbr) {
        // We could use any multiple of vbr_rate as bound (depending on the
        // delay).
        // This is clamped to ensure we use at least two bytes if the encoder
        // was entirely empty, but to allow 0 in hybrid mode.
        const vbrBound = vbrRate;
        const maxAllowed = Math.min(Math.max(tell === 1 ? 2 : 0, (vbrRate + vbrBound - this.vbrReservoir) >> (BITRES + 3)), nbAvailableBytes);
        if (maxAllowed < nbAvailableBytes) {
          nbCompressedBytes = nbFilledBytes + maxAllowed;
          nbAvailableBytes = maxAllowed;
          enc.shrink(nbCompressedBytes);
        }
      }
    }
    let totalBits = nbCompressedBytes * 8;
    let effEnd = end;
    if (effEnd > MODE.effEBands) effEnd = MODE.effEBands;
    const inp = this.inBuf;
    let sampleMax = celtMaxabs16(pcm, 0, C * (N - OVERLAP));
    sampleMax = this.overlapMax > sampleMax ? this.overlapMax : sampleMax;
    this.overlapMax = celtMaxabs16(pcm, C * (N - OVERLAP), C * OVERLAP);
    sampleMax = sampleMax > this.overlapMax ? sampleMax : this.overlapMax;
    silence = sampleMax <= f(1 / (1 << this.lsbDepth)) ? 1 : 0;
    if (tell === 1) enc.bitLogp(silence, 15);
    else silence = 0;
    if (silence) {
      // In VBR mode there is no need to send more than the minimum.
      if (vbrRate > 0) {
        effectiveBytes = nbCompressedBytes = Math.min(nbCompressedBytes, nbFilledBytes + 2);
        totalBits = nbCompressedBytes * 8;
        nbAvailableBytes = 2;
        enc.shrink(nbCompressedBytes);
      }
      // Pretend we've filled all the remaining bits with zeros
      // (that's what the initialiser did anyway)
      tell = nbCompressedBytes * 8;
      enc.nbitsTotal += tell - enc.tell();
    }
    let c = 0;
    do {
      const needClip = this.clip && sampleMax > 65536 ? 1 : 0;
      preemphasis(pcm, c, inp, c * (N + OVERLAP) + OVERLAP, N, CC, PREEMPH[0], this.preemphMemE, c, needClip);
      inp.set(prefilterMem.subarray((1 + c) * COMBFILTER_MAXPERIOD - OVERLAP, (1 + c) * COMBFILTER_MAXPERIOD), c * (N + OVERLAP));
    } while (++c < CC);
    toneishnessBox[0] = 0;
    toneFreq = this.toneDetect(inp, CC, N + OVERLAP, toneishnessBox);
    let toneishness = toneishnessBox[0];
    isTransient = 0;
    shortBlocks = 0;
    if (this.complexity >= 1 && !this.lfe) {
      // Reduces the likelihood of energy instability on fricatives at low bitrate
      // in hybrid mode.
      // though (small SILK quantization offset value).
      const allowWeakTransients = hybrid && effectiveBytes < 15 && this.silkInfo.signalType !== 2 ? 1 : 0;
      isTransient = this.transientAnalysis(inp, N + OVERLAP, CC, allowWeakTransients, toneFreq, toneishness);
      tfEstimate = this.tr.tfEstimate;
      tfChan = this.tr.tfChan;
      weakTransient = this.tr.weakTransient;
    }
    {
      const t = f(1 - tfEstimate);
      toneishness = toneishness < t ? toneishness : t;
    }
    // Find pitch period and gain
    {
      const enabled = ((this.lfe && nbAvailableBytes > 3) || nbAvailableBytes > 12 * C) && !hybrid && !silence && tell + 16 <= totalBits && !this.disablePf ? 1 : 0;
      prefilterTapset = this.spread.tapsetDecision;
      pfOn = this.runPrefilter(inp, CC, N, prefilterTapset, enabled, this.complexity, tfEstimate, nbAvailableBytes, toneFreq, toneishness);
      pitchIndex = this.pfPitch;
      gain1 = this.pfGain;
      const qg = this.pfQg;
      if ((gain1 > f(0.4) || this.prefilterGain > f(0.4)) &&
        (pitchIndex > 1.26 * this.prefilterPeriod || pitchIndex < 0.79 * this.prefilterPeriod)) pitchChange = 1;
      if (pfOn === 0) {
        if (!hybrid && tell + 16 <= totalBits) enc.bitLogp(0, 1);
      } else {
        // This block is not gated by a total bits check only because
        // of the nbAvailableBytes check above.
        enc.bitLogp(1, 1);
        pitchIndex += 1;
        const octave = ilog(pitchIndex) - 5;
        enc.uint(octave, 6);
        enc.bits(pitchIndex - (16 << octave), 4 + octave);
        pitchIndex -= 1;
        enc.bits(qg, 3);
        enc.icdf(prefilterTapset, TAPSET_ICDF, 2);
      }
    }
    if (LM > 0 && enc.tell() + 3 <= totalBits) {
      if (isTransient) shortBlocks = M;
    } else {
      isTransient = 0;
      transientGotDisabled = 1;
    }
    const freq = this.freq;
    const bandE = this.bandE;
    const bandLogE = this.bandLogE;
    const bandLogE2 = this.bandLogE2;
    const secondMdct = shortBlocks && this.complexity >= 8 ? 1 : 0;
    if (secondMdct) {
      this.computeMdcts(0, C, CC, LM);
      computeBandEnergies(freq, bandE, effEnd, C, LM);
      amp2Log2(effEnd, end, bandE, bandLogE2, C);
      for (c = 0; c < C; c++) {
        for (let i = 0; i < end; i++) bandLogE2[NB_EBANDS * c + i] = f(bandLogE2[NB_EBANDS * c + i] + f(0.5 * LM));
      }
    }
    this.computeMdcts(shortBlocks, C, CC, LM);
    if (CC === 2 && C === 1) tfChan = 0;
    computeBandEnergies(freq, bandE, effEnd, C, LM);
    if (this.lfe) {
      for (let i = 2; i < end; i++) {
        const lim = f(f(1e-4) * bandE[0]);
        let e = bandE[i] < lim ? bandE[i] : lim;
        e = e > EPSILON ? e : EPSILON;
        bandE[i] = e;
      }
    }
    amp2Log2(effEnd, end, bandE, bandLogE, C);
    const surroundDynalloc = this.surroundDynalloc;
    surroundDynalloc.fill(0);
    let surroundMasking = 0;
    let surroundTrim = 0;
    // This computes how much masking takes place between surround channels
    const energyMask = this.energyMask;
    if (!hybrid && energyMask !== null && !this.lfe) {
      const maskEnd = Math.max(2, this.lastCodedBands);
      let maskAvg = 0;
      let diff = 0;
      let count = 0;
      for (c = 0; c < C; c++) {
        for (let i = 0; i < maskEnd; i++) {
          let mask = energyMask[NB_EBANDS * c + i];
          mask = mask < f(0.25) ? mask : f(0.25);
          mask = mask > -2 ? mask : -2;
          if (mask > 0) mask = f(0.5 * mask);
          maskAvg = f(maskAvg + f(mask * (EBANDS[i + 1] - EBANDS[i])));
          count += EBANDS[i + 1] - EBANDS[i];
          diff = f(diff + f(mask * (1 + 2 * i - maskEnd)));
        }
      }
      maskAvg = f(maskAvg / count);
      maskAvg = f(maskAvg + f(0.2));
      diff = f(f(diff * 6) / (C * (maskEnd - 1) * (maskEnd + 1) * maskEnd));
      // Again, being conservative
      diff = f(0.5 * diff);
      diff = diff < f(0.031) ? diff : f(0.031);
      diff = diff > f(-0.031) ? diff : f(-0.031);
      // Find the band that's in the middle of the coded spectrum
      let midband = 0;
      while (EBANDS[midband + 1] < EBANDS[maskEnd] >> 1) midband++;
      let countDynalloc = 0;
      for (let i = 0; i < maskEnd; i++) {
        const lin = f(maskAvg + f(diff * (i - midband)));
        let unmask;
        if (C === 2) unmask = energyMask[i] > energyMask[NB_EBANDS + i] ? energyMask[i] : energyMask[NB_EBANDS + i];
        else unmask = energyMask[i];
        unmask = unmask < 0 ? unmask : 0;
        unmask = f(unmask - lin);
        if (unmask > f(0.25)) {
          surroundDynalloc[i] = f(unmask - f(0.25));
          countDynalloc++;
        }
      }
      if (countDynalloc >= 3) {
        // If we need dynalloc in many bands, it's probably because our
        // initial masking rate was too low.
        maskAvg = f(maskAvg + f(0.25));
        if (maskAvg > 0) {
          // Something went really wrong in the original calculations,
          // disabling masking.
          maskAvg = 0;
          diff = 0;
          surroundDynalloc.fill(0, 0, maskEnd);
        } else {
          for (let i = 0; i < maskEnd; i++) {
            const v = f(surroundDynalloc[i] - f(0.25));
            surroundDynalloc[i] = v > 0 ? v : 0;
          }
        }
      }
      maskAvg = f(maskAvg + f(0.2));
      // Convert to 1/64th units used for the trim
      surroundTrim = f(64 * diff);
      surroundMasking = maskAvg;
    }
    // Temporal VBR (but not for LFE)
    if (!this.lfe) {
      let follow = f(-10);
      let frameAvg = 0;
      const offset = shortBlocks ? f(0.5 * LM) : 0;
      for (let i = start; i < end; i++) {
        const a = f(follow - 1);
        const b = f(bandLogE[i] - offset);
        follow = a > b ? a : b;
        if (C === 2) {
          const b2 = f(bandLogE[i + NB_EBANDS] - offset);
          follow = follow > b2 ? follow : b2;
        }
        frameAvg = f(frameAvg + follow);
      }
      frameAvg = f(frameAvg / (end - start));
      temporalVbr = f(frameAvg - this.specAvg);
      temporalVbr = f(-1.5) > temporalVbr ? f(-1.5) : temporalVbr;
      temporalVbr = 3 < temporalVbr ? 3 : temporalVbr;
      this.specAvg = f(this.specAvg + f(f(0.02) * temporalVbr));
    }
    if (!secondMdct) bandLogE2.set(bandLogE.subarray(0, C * NB_EBANDS));
    // Last chance to catch any transient we might have missed in the
    // time-domain analysis
    if (LM > 0 && enc.tell() + 3 <= totalBits && !isTransient && this.complexity >= 5 && !this.lfe && !hybrid) {
      if (patchTransientDecision(bandLogE, oldBandE, start, end, C)) {
        isTransient = 1;
        shortBlocks = M;
        this.computeMdcts(shortBlocks, C, CC, LM);
        computeBandEnergies(freq, bandE, effEnd, C, LM);
        amp2Log2(effEnd, end, bandE, bandLogE, C);
        // Compensate for the scaling of short vs long mdcts
        for (c = 0; c < C; c++) {
          for (let i = 0; i < end; i++) bandLogE2[NB_EBANDS * c + i] = f(bandLogE2[NB_EBANDS * c + i] + f(0.5 * LM));
        }
        tfEstimate = f(0.2);
      }
    }
    if (LM > 0 && enc.tell() + 3 <= totalBits) enc.bitLogp(isTransient, 3);
    const X = this.X;
    // Band normalisation
    normaliseBands(freq, X, bandE, effEnd, C, M);
    const enableTfAnalysis = effectiveBytes >= 15 * C && !hybrid && this.complexity >= 2 && !this.lfe && toneishness < f(0.98);
    const maxDepth = this.dynallocAnalysis(start, end, C, isTransient, LM, effectiveBytes, toneFreq, toneishness);
    const offsets = this.offsets;
    const tfRes = this.tfRes;
    let tfSelect;
    // Disable variable tf resolution for hybrid and at very low bitrate
    if (enableTfAnalysis) {
      const lambda = Math.max(80, Math.trunc(20480 / effectiveBytes) + 2);
      tfSelect = this.tfAnalysis(effEnd, isTransient, lambda, N, LM, tfEstimate, tfChan);
      for (let i = effEnd; i < end; i++) tfRes[i] = tfRes[effEnd - 1];
    } else if (hybrid && weakTransient) {
      // For weak transients, we rely on the fact that improving time resolution using
      // TF on a long window is imperfect and will not result in an energy collapse at
      // low bitrate.
      for (let i = 0; i < end; i++) tfRes[i] = 1;
      tfSelect = 0;
    } else if (hybrid && effectiveBytes < 15 && this.silkInfo.signalType !== 2) {
      // For low bitrate hybrid, we force temporal resolution to 5 ms rather than 2.5 ms.
      for (let i = 0; i < end; i++) tfRes[i] = 0;
      tfSelect = isTransient;
    } else {
      for (let i = 0; i < end; i++) tfRes[i] = isTransient;
      tfSelect = 0;
    }
    const error = this.error;
    c = 0;
    do {
      for (let i = start; i < end; i++) {
        // When the energy is stable, slightly bias energy quantization towards
        // the previous error to make the gain more stable (a constant offset is
        // better than fluctuations).
        const k = i + c * NB_EBANDS;
        if (Math.abs(f(bandLogE[k] - oldBandE[k])) < 2) {
          bandLogE[k] = f(bandLogE[k] - f(f(0.25) * energyError[k]));
        }
      }
    } while (++c < C);
    quantCoarseEnergy(start, end, effEnd, bandLogE, oldBandE, totalBits, error, enc, C, LM, nbAvailableBytes,
      this.forceIntra, this.delayedIntra, this.complexity >= 4 ? 1 : 0, this.lossRate, this.coarse, this.lfe);
    tfEncode(start, end, isTransient, tfRes, LM, tfSelect, enc);
    if (enc.tell() + 4 <= totalBits) {
      if (this.lfe) {
        this.spread.tapsetDecision = 0;
        this.spreadDecision = SPREAD_NORMAL;
      } else if (hybrid) {
        if (this.complexity === 0) this.spreadDecision = SPREAD_NONE;
        else if (isTransient) this.spreadDecision = SPREAD_NORMAL;
        else this.spreadDecision = SPREAD_AGGRESSIVE;
      } else if (shortBlocks || this.complexity < 3 || nbAvailableBytes < 10 * C) {
        if (this.complexity === 0) this.spreadDecision = SPREAD_NONE;
        else this.spreadDecision = SPREAD_NORMAL;
      } else {
        this.spreadDecision = spreadingDecision(X, this.spread, this.spreadDecision,
          pfOn && !shortBlocks ? 1 : 0, effEnd, C, M, this.spreadWeight);
      }
      enc.icdf(this.spreadDecision, SPREAD_ICDF, 5);
    } else {
      this.spreadDecision = SPREAD_NORMAL;
    }
    // For LFE, everything interesting is in the first band
    if (this.lfe) offsets[0] = Math.min(8, Math.trunc(effectiveBytes / 3));
    const cap = this.cap;
    initCaps(cap, LM, C);
    let dynallocLogp = 6;
    totalBits <<= BITRES;
    let totalBoost = 0;
    tell = enc.tellFrac();
    for (let i = start; i < end; i++) {
      const width = (C * (EBANDS[i + 1] - EBANDS[i])) << LM;
      // quanta is 6 bits, but no more than 1 bit/sample
      // and no less than 1/8 bit/sample
      const quanta = Math.min(width << BITRES, Math.max(6 << BITRES, width));
      let dynallocLoopLogp = dynallocLogp;
      let boost = 0;
      let j;
      for (j = 0; tell + (dynallocLoopLogp << BITRES) < totalBits - totalBoost && boost < cap[i]; j++) {
        const flag = j < offsets[i] ? 1 : 0;
        enc.bitLogp(flag, dynallocLoopLogp);
        tell = enc.tellFrac();
        if (!flag) break;
        boost += quanta;
        totalBoost += quanta;
        dynallocLoopLogp = 1;
      }
      // Making dynalloc more likely
      if (j) dynallocLogp = Math.max(2, dynallocLogp - 1);
      offsets[i] = boost;
    }
    if (C === 2) {
      // Always use MS for 2.5 ms frames until we can do a better analysis
      if (LM !== 0) dualStereo = this.stereoAnalysis(LM, N);
      this.intensity = hysteresisDecision(f(Math.trunc(equivRate / 1000)), INTENSITY_THRESHOLDS, INTENSITY_HYSTERESIS, 21, this.intensity);
      this.intensity = Math.min(end, Math.max(start, this.intensity));
    }
    let allocTrim = 5;
    if (tell + (6 << BITRES) <= totalBits - totalBoost) {
      if (start > 0 || this.lfe) {
        this.stereoSaving = 0;
        allocTrim = 5;
      } else {
        allocTrim = this.allocTrimAnalysis(end, LM, C, N, tfEstimate, this.intensity, equivRate, surroundTrim);
      }
      enc.icdf(allocTrim, TRIM_ICDF, 7);
      tell = enc.tellFrac();
    }
    // In VBR mode the frame size must not be reduced so much that it would
    // result in the encoder running out of bits.
    // The margin of 2 bytes ensures that none of the bust-prevention logic
    // in the decoder will have triggered so far.
    let minAllowed = ((tell + totalBoost + (1 << (BITRES + 3)) - 1) >> (BITRES + 3)) + 2;
    // Take into account the 37 bits we need to have left in the packet to
    // signal a redundant frame in hybrid mode. Creating a shorter packet would
    // create an entropy coder desync.
    if (hybrid) {
      minAllowed = Math.max(minAllowed, (tell0Frac + (37 << BITRES) + totalBoost + (1 << (BITRES + 3)) - 1) >> (BITRES + 3));
    }
    // Variable bitrate
    if (vbrRate > 0) {
      const lmDiff = MODE.maxLM - LM;
      // Don't attempt to use more than 510 kb/s, even for frames smaller than 20 ms.
      // The CELT allocator will just not be able to use more than that anyway.
      nbCompressedBytes = Math.min(nbCompressedBytes, packetSizeCap >> (3 - LM));
      let baseTarget;
      if (!hybrid) baseTarget = vbrRate - ((40 * C + 20) << BITRES);
      else baseTarget = Math.max(0, vbrRate - ((9 * C + 4) << BITRES));
      if (this.constrainedVbr) baseTarget += this.vbrOffset >> lmDiff;
      let target;
      if (!hybrid) {
        target = this.computeVbr(baseTarget, LM, equivRate, C, tfEstimate, maxDepth, temporalVbr, surroundMasking);
      } else {
        target = baseTarget;
        // Tonal frames (offset<100) need more bits than noisy (offset>100) ones.
        if (this.silkInfo.offset < 100) target += (12 << BITRES) >> (3 - LM);
        if (this.silkInfo.offset > 100) target -= (18 << BITRES) >> (3 - LM);
        // Boosting bitrate on transients and vowels with significant temporal
        // spikes.
        target += Math.trunc(f(f(tfEstimate - f(0.25)) * (50 << BITRES)));
        // If we have a strong transient, let's make sure it has enough bits to code
        // the first two bands, so that it can use folding rather than noise.
        if (tfEstimate > f(0.7)) target = Math.max(target, 50 << BITRES);
      }
      // The current offset is removed from the target and the space used
      // so far is added
      target = target + tell;
      nbAvailableBytes = (target + (1 << (BITRES + 2))) >> (BITRES + 3);
      nbAvailableBytes = Math.max(minAllowed, nbAvailableBytes);
      nbAvailableBytes = Math.min(nbCompressedBytes, nbAvailableBytes);
      // By how much did we "miss" the target on that frame
      let delta = target - vbrRate;
      target = nbAvailableBytes << (BITRES + 3);
      // If the frame is silent we don't adjust our drift, otherwise
      // the encoder will shoot to very high rates after hitting a
      // span of silence, but we do allow the bitres to refill.
      // This means that we'll undershoot our target in CVBR/VBR modes
      // on files with lots of silence.
      if (silence) {
        nbAvailableBytes = 2;
        target = (2 * 8) << BITRES;
        delta = 0;
      }
      let alpha;
      if (this.vbrCount < 970) {
        this.vbrCount++;
        alpha = f(1 / (this.vbrCount + 20));
      } else {
        alpha = f(0.001);
      }
      // How many bits have we used in excess of what we're allowed
      if (this.constrainedVbr) this.vbrReservoir += target - vbrRate;
      // Compute the offset we need to apply in order to reach the target
      if (this.constrainedVbr) {
        this.vbrDrift += Math.trunc(f(alpha * (delta * (1 << lmDiff) - this.vbrOffset - this.vbrDrift)));
        this.vbrOffset = -this.vbrDrift;
      }
      if (this.constrainedVbr && this.vbrReservoir < 0) {
        // We're under the min value -- increase rate
        const adjust = Math.trunc(-this.vbrReservoir / (8 << BITRES));
        // Unless we're just coding silence
        nbAvailableBytes += silence ? 0 : adjust;
        this.vbrReservoir = 0;
      }
      nbCompressedBytes = Math.min(nbCompressedBytes, nbAvailableBytes);
      // This moves the raw bits to take into account the new compressed size
      enc.shrink(nbCompressedBytes);
    }
    // Bit allocation
    // bits =           packet size                    - where we are - safety
    let bits = ((nbCompressedBytes * 8) << BITRES) - enc.tellFrac() - 1;
    const antiCollapseRsv = isTransient && LM >= 2 && bits >= (LM + 2) << BITRES ? 1 << BITRES : 0;
    bits -= antiCollapseRsv;
    const signalBandwidth = this.lfe ? 1 : end - 1;
    const a = this.alloc;
    a.intensity = this.intensity;
    a.dualStereo = dualStereo;
    const codedBands = computeAllocation(start, end, offsets, cap, allocTrim, bits, this.pulses, this.fineQuant,
      this.finePriority, C, LM, enc, a, 1, this.lastCodedBands, signalBandwidth);
    this.intensity = a.intensity;
    dualStereo = a.dualStereo;
    const balance = a.balance;
    if (this.lastCodedBands) this.lastCodedBands = Math.min(this.lastCodedBands + 1, Math.max(this.lastCodedBands - 1, codedBands));
    else this.lastCodedBands = codedBands;
    quantFineEnergy(start, end, oldBandE, error, this.fineQuant, enc, C);
    energyError.fill(0, 0, NB_EBANDS * CC);
    // Residual quantisation
    this.rng = quantAllBandsEnc(start, end, X, C, this.collapseMasks, bandE, this.pulses, shortBlocks, this.spreadDecision,
      dualStereo, this.intensity, tfRes, nbCompressedBytes * (8 << BITRES) - antiCollapseRsv, balance, enc, LM, codedBands,
      this.rng, this.complexity, this.disableInv, this.quant);
    if (antiCollapseRsv > 0) {
      antiCollapseOn = this.consecTransient < 2 ? 1 : 0;
      enc.bits(antiCollapseOn, 1);
    }
    quantEnergyFinalise(start, end, oldBandE, error, this.fineQuant, this.finePriority, nbCompressedBytes * 8 - enc.tell(), enc, C);
    c = 0;
    do {
      for (let i = start; i < end; i++) {
        const e = error[i + c * NB_EBANDS];
        energyError[i + c * NB_EBANDS] = f(-0.5) > (0.5 < e ? 0.5 : e) ? -0.5 : (0.5 < e ? 0.5 : e);
      }
    } while (++c < C);
    if (silence) oldBandE.fill(-28, 0, C * NB_EBANDS);
    this.prefilterPeriod = pitchIndex;
    this.prefilterGain = gain1;
    this.prefilterTapset = prefilterTapset;
    if (CC === 2 && C === 1) oldBandE.copyWithin(NB_EBANDS, 0, NB_EBANDS);
    if (!isTransient) {
      oldLogE2.set(oldLogE.subarray(0, CC * NB_EBANDS));
      oldLogE.set(oldBandE.subarray(0, CC * NB_EBANDS));
    } else {
      for (let i = 0; i < CC * NB_EBANDS; i++) oldLogE[i] = oldLogE[i] < oldBandE[i] ? oldLogE[i] : oldBandE[i];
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
    } while (++c < CC);
    if (isTransient || transientGotDisabled) this.consecTransient++;
    else this.consecTransient = 0;
    this.rng = enc.rng;
    // If there's any room left (can only happen for very high rates),
    // it's already filled with zeros
    enc.done();
    if (enc.error) return -3;
    return nbCompressedBytes;
  }
}

const TONEISH = new Float32Array(1);
/** @param {number} x */

/**
 * celt_preemphasis (48 kHz, no upsampling)
 * @param {Float32Array} pcm interleaved
 * @param {number} po first sample of the channel
 * @param {Float32Array} inp @param {number} io
 * @param {number} N
 * @param {number} CC
 * @param {number} coef0
 * @param {Float32Array} mem @param {number} mo
 * @param {number} clip
 */
export function preemphasis(pcm, po, inp, io, N, CC, coef0, mem, mo, clip) {
  let m = mem[mo];
  for (let i = 0; i < N; i++) {
    let x = f(32768 * pcm[po + CC * i]);
    // Clip input to avoid encoding non-portable files
    if (clip) x = f(-65536) > (f(65536) < x ? f(65536) : x) ? f(-65536) : (f(65536) < x ? f(65536) : x);
    // Apply pre-emphasis
    inp[io + i] = f(x - m);
    m = f(coef0 * x);
  }
  mem[mo] = m;
}

/**
 * l1_metric
 * @param {Float32Array} tmp
 * @param {number} N
 * @param {number} LM
 * @param {number} bias
 */
function l1Metric(tmp, N, LM, bias) {
  let L1 = 0;
  for (let i = 0; i < N; i++) L1 = f(L1 + Math.abs(tmp[i]));
  // When in doubt, prefer good freq resolution
  return f(L1 + f(f(LM * bias) * L1));
}

/**
 * tf_encode
 * @param {number} start @param {number} end
 * @param {number} isTransient
 * @param {Int32Array} tfRes
 * @param {number} LM
 * @param {number} tfSelect
 * @param {EcEnc} enc
 */
function tfEncode(start, end, isTransient, tfRes, LM, tfSelect, enc) {
  const tbl = TF_SELECT_TABLE[LM];
  let budget = enc.storage * 8;
  let tell = enc.tell();
  let logp = isTransient ? 2 : 4;
  // Reserve space to code the tf_select decision.
  const tfSelectRsv = LM > 0 && tell + logp + 1 <= budget ? 1 : 0;
  budget -= tfSelectRsv;
  let curr = 0;
  let tfChanged = 0;
  for (let i = start; i < end; i++) {
    if (tell + logp <= budget) {
      enc.bitLogp(tfRes[i] ^ curr, logp);
      tell = enc.tell();
      curr = tfRes[i];
      tfChanged |= curr;
    } else {
      tfRes[i] = curr;
    }
    logp = isTransient ? 4 : 5;
  }
  // Only code tf_select if it would actually make a difference.
  if (tfSelectRsv && tbl[4 * isTransient + 0 + tfChanged] !== tbl[4 * isTransient + 2 + tfChanged]) {
    enc.bitLogp(tfSelect, 1);
  } else {
    tfSelect = 0;
  }
  for (let i = start; i < end; i++) tfRes[i] = tbl[4 * isTransient + 2 * tfSelect + tfRes[i]];
}

const SPREAD_OLD = new Float32Array(26);

/**
 * patch_transient_decision: looks for sudden increases of energy.
 * @param {Float32Array} newE
 * @param {Float32Array} oldE
 * @param {number} start @param {number} end
 * @param {number} C
 */
function patchTransientDecision(newE, oldE, start, end, C) {
  let meanDiff = 0;
  const spreadOld = SPREAD_OLD;
  // Apply an aggressive (-6 dB/Bark) spreading function to the old frame to
  // avoid false detection caused by irrelevant bands
  if (C === 1) {
    spreadOld[start] = oldE[start];
    for (let i = start + 1; i < end; i++) {
      const a = f(spreadOld[i - 1] - 1);
      spreadOld[i] = a > oldE[i] ? a : oldE[i];
    }
  } else {
    spreadOld[start] = oldE[start] > oldE[start + NB_EBANDS] ? oldE[start] : oldE[start + NB_EBANDS];
    for (let i = start + 1; i < end; i++) {
      const a = f(spreadOld[i - 1] - 1);
      const b = oldE[i] > oldE[i + NB_EBANDS] ? oldE[i] : oldE[i + NB_EBANDS];
      spreadOld[i] = a > b ? a : b;
    }
  }
  for (let i = end - 2; i >= start; i--) {
    const a = f(spreadOld[i + 1] - 1);
    spreadOld[i] = spreadOld[i] > a ? spreadOld[i] : a;
  }
  // Compute mean increase
  let c = 0;
  do {
    for (let i = Math.max(2, start); i < end - 1; i++) {
      const x1 = 0 > newE[i + c * NB_EBANDS] ? 0 : newE[i + c * NB_EBANDS];
      const x2 = 0 > spreadOld[i] ? 0 : spreadOld[i];
      const d = f(x1 - x2);
      meanDiff = f(meanDiff + (0 > d ? 0 : d));
    }
  } while (++c < C);
  meanDiff = f(meanDiff / (C * (end - 1 - Math.max(2, start))));
  return meanDiff > 1 ? 1 : 0;
}

/**
 * median_of_5
 * @param {Float32Array} x @param {number} o
 */
function medianOf5(x, o) {
  let t0, t1, t3, t4;
  const t2 = x[o + 2];
  if (x[o] > x[o + 1]) {
    t0 = x[o + 1];
    t1 = x[o];
  } else {
    t0 = x[o];
    t1 = x[o + 1];
  }
  if (x[o + 3] > x[o + 4]) {
    t3 = x[o + 4];
    t4 = x[o + 3];
  } else {
    t3 = x[o + 3];
    t4 = x[o + 4];
  }
  if (t0 > t3) {
    let tmp = t0;
    t0 = t3;
    t3 = tmp;
    tmp = t1;
    t1 = t4;
    t4 = tmp;
  }
  if (t2 > t1) {
    if (t1 < t3) return t2 < t3 ? t2 : t3;
    return t4 < t1 ? t4 : t1;
  }
  if (t2 < t3) return t1 < t3 ? t1 : t3;
  return t2 < t4 ? t2 : t4;
}

/**
 * median_of_3
 * @param {Float32Array} x @param {number} o
 */
function medianOf3(x, o) {
  let t0, t1;
  if (x[o] > x[o + 1]) {
    t0 = x[o + 1];
    t1 = x[o];
  } else {
    t0 = x[o];
    t1 = x[o + 1];
  }
  const t2 = x[o + 2];
  if (t1 < t2) return t1;
  if (t0 < t2) return t2;
  return t0;
}
