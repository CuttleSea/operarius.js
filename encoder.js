// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The Opus encoder: mode, bandwidth and channel decisions, framing, rate
// control, the input stage, SILK/hybrid/CELT frames with their redundancy
// and transition frames, and multi-frame packets.
// Ported from libopus 1.6.1 (src/opus_encoder.c, and the padding of
// src/repacketizer.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2010-2011 Xiph.Org Foundation, Skype Limited
   Copyright (c) 2011 Xiph.Org Foundation
   Written by Jean-Marc Valin and Koen Vos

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

// The Opus encoder: 48 kHz input, mono or stereo, CBR, VBR or constrained
// VBR. Two paths, chosen by the mode option:
//  * mode 'celt' is libopus's application "restricted CELT": fullband
//    CELT-only, one frame of 2.5, 5, 10 or 20 ms per packet (TOC framing
//    code 0), 2.5 ms of delay;
//  * modes 'auto' (the default), 'silk' and 'hybrid' are libopus's
//    application "audio": SILK, hybrid or CELT frames chosen by libopus's
//    rules from the bitrate, the channel count and the frame size ('silk' and
//    'hybrid' force that mode where the frame size allows it, as
//    OPUS_SET_FORCE_MODE does), the bandwidth and the coded channel count
//    chosen by libopus's rules, frames of 2.5 to 60 ms (packets of 40 and
//    60 ms are built from 20 ms frames, as libopus builds them, unless they
//    are single SILK frames), the redundant CELT frames of a mode switch,
//    6.5 ms of delay.
// The input stage (DC rejection, the NaN/overload guard, the stereo width
// reduction at low rates) and the rate control follow opus_encode_native().
// No tonality or speech/music analysis is run (the reference encoder is
// compared with its analysis off). DTX, in-band FEC and DRED are not part of
// this encoder. multistream.js runs one of these per stream, and sets the
// stream's bandwidth, its LFE flag and the surround masking as libopus's
// multistream encoder does.
//
//   const enc = new OpusEncoder({ channels: 2, bitrate: 96000, frameMs: 20, vbr: 'constrained' });
//   const packet = enc.encode([left, right]); // Float32Array of 960 samples each

import { EcEnc } from './core/entenc.js';
import { CeltEncoder, CELT_BITRATE_MAX, bitrateToBits, bitsToBitrate } from './celt/celt_encoder.js';
import { celtInnerProd } from './celt/pitch.js';
import { celtExp2, celtMaxabs16 } from './celt/mathops.js';
import { WINDOW } from './celt/tables.js';
import {
  OPUS_BANDWIDTH_FULLBAND, OPUS_BANDWIDTH_MEDIUMBAND, OPUS_BANDWIDTH_NARROWBAND, OPUS_BANDWIDTH_SUPERWIDEBAND,
  OPUS_BANDWIDTH_WIDEBAND, Repacketizer,
} from './packet.js';
import { SilkEncoder, newSilkControl } from './silk/encoder.js';
import { lin2log, log2lin, smlawb } from './silk/macros.js';

const f = Math.fround;
const FS = 48000;
const OPUS_AUTO = -1000;
const OPUS_BITRATE_MAX = -1;
const MODE_SILK_ONLY = 1000;
const MODE_HYBRID = 1001;
const MODE_CELT_ONLY = 1002;
const MAX_PACKET = 1276;
const VERY_SMALL = f(1e-30);
const EPSILON = f(1e-15);
const COMPLEXITY = 10;
const FRAME_MS = new Map([[2.5, 120], [5, 240], [10, 480], [20, 960], [40, 1920], [60, 2880]]);
const MODES = new Map([['auto', OPUS_AUTO], ['silk', MODE_SILK_ONLY], ['hybrid', MODE_HYBRID]]);
/** The largest packet of the 'auto', 'silk' and 'hybrid' modes (three 20 ms frames). */
const MAX_PACKET_AUDIO = 3 * MAX_PACKET;
/** opus_encoder_init's encoder_buffer and delay_compensation at 48 kHz. */
const ENCODER_BUFFER = 480;
const DELAY_COMPENSATION = 192;
const VAD_NO_DECISION = -1;
const TYPE_NO_VOICE_ACTIVITY = 0;
const VARIABLE_HP_MIN_CUTOFF_HZ = 60;
const VARIABLE_HP_SMTH_COEF2_Q16 = Math.trunc(f(0.015) * 65536 + 0.5);
// Thresholds of the bandwidth decision: (threshold, hysteresis) for NB<->MB, MB<->WB, WB<->SWB, SWB<->FB
const MONO_VOICE_BANDWIDTH_THRESHOLDS = [9000, 700, 9000, 700, 13500, 1000, 14000, 2000];
const MONO_MUSIC_BANDWIDTH_THRESHOLDS = [9000, 700, 9000, 700, 11000, 1000, 12000, 2000];
const STEREO_VOICE_BANDWIDTH_THRESHOLDS = [9000, 700, 9000, 700, 13500, 1000, 14000, 2000];
const STEREO_MUSIC_BANDWIDTH_THRESHOLDS = [9000, 700, 9000, 700, 11000, 1000, 12000, 2000];
const STEREO_VOICE_THRESHOLD = 19000;
const STEREO_MUSIC_THRESHOLD = 17000;
// Threshold bit-rates for switching between mono and stereo: [stereo width 0 / 1][voice / music]
const MODE_THRESHOLDS = [[64000, 10000], [44000, 10000]];

/**
 * gen_toc
 * @param {number} mode
 * @param {number} framerate
 * @param {number} bandwidth
 * @param {number} channels
 */
function genToc(mode, framerate, bandwidth, channels) {
  let period = 0;
  while (framerate < 400) {
    framerate <<= 1;
    period++;
  }
  let toc;
  if (mode === MODE_CELT_ONLY) {
    let tmp = bandwidth - OPUS_BANDWIDTH_MEDIUMBAND;
    if (tmp < 0) tmp = 0;
    toc = 0x80 | (tmp << 5) | (period << 3);
  } else if (mode === MODE_SILK_ONLY) {
    toc = ((bandwidth - OPUS_BANDWIDTH_NARROWBAND) << 5) | ((period - 2) << 3);
  } else {
    toc = 0x60 | ((bandwidth - OPUS_BANDWIDTH_SUPERWIDEBAND) << 4) | ((period - 2) << 3);
  }
  return toc | ((channels === 2 ? 1 : 0) << 2);
}

/**
 * compute_equiv_rate (no packet loss).
 * @param {number} bitrate
 * @param {number} channels
 * @param {number} frameRate
 * @param {number} vbr
 * @param {number} mode
 * @param {number} complexity
 */
function computeEquivRate(bitrate, channels, frameRate, vbr, mode, complexity) {
  let equiv = bitrate;
  // Take into account overhead from smaller frames.
  if (frameRate > 50) equiv -= (40 * channels + 20) * (frameRate - 50);
  // CBR is about a 8% penalty for both SILK and CELT.
  if (!vbr) equiv -= Math.trunc(equiv / 12);
  // Complexity makes about 10% difference (from 0 to 10) in general.
  equiv = Math.trunc((equiv * (90 + complexity)) / 100);
  if (mode === MODE_SILK_ONLY || mode === MODE_HYBRID) {
    // SILK complexity 0-1 uses the non-delayed-decision NSQ, which
    // costs about 20%.
    if (complexity < 2) equiv = Math.trunc((equiv * 4) / 5);
  } else if (mode === MODE_CELT_ONLY) {
    // CELT complexity 0-4 doesn't have the pitch filter, which costs
    // about 10%.
    if (complexity < 5) equiv = Math.trunc((equiv * 9) / 10);
  }
  return equiv;
}

const SILK_RATE_TABLE = [
  //  |total| |-------- SILK------------|
  //          |-- No FEC -| |--- FEC ---|
  //           10ms   20ms   10ms   20ms
  [0, 0, 0, 0, 0],
  [12000, 10000, 10000, 11000, 11000],
  [16000, 13500, 13500, 15000, 15000],
  [20000, 16000, 16000, 18000, 18000],
  [24000, 18000, 18000, 21000, 21000],
  [32000, 22000, 22000, 28000, 28000],
  [64000, 38000, 38000, 50000, 50000],
];

/**
 * compute_silk_rate_for_hybrid: the SILK share of a hybrid bitrate.
 * @param {number} rate @param {number} bandwidth @param {number} frame20ms
 * @param {number} vbr @param {number} fec @param {number} channels
 */
function computeSilkRateForHybrid(rate, bandwidth, frame20ms, vbr, fec, channels) {
  rate = Math.trunc(rate / channels);
  const entry = 1 + frame20ms + 2 * fec;
  const N = SILK_RATE_TABLE.length;
  let i;
  for (i = 1; i < N; i++) if (SILK_RATE_TABLE[i][0] > rate) break;
  let silkRate;
  if (i === N) {
    silkRate = SILK_RATE_TABLE[i - 1][entry];
    silkRate += Math.trunc((rate - SILK_RATE_TABLE[i - 1][0]) / 2);
  } else {
    const lo = SILK_RATE_TABLE[i - 1][entry];
    const hi = SILK_RATE_TABLE[i][entry];
    const x0 = SILK_RATE_TABLE[i - 1][0];
    const x1 = SILK_RATE_TABLE[i][0];
    silkRate = Math.trunc((lo * (x1 - rate) + hi * (rate - x0)) / (x1 - x0));
  }
  if (!vbr) {
    // Tiny boost to SILK for CBR. We should probably tune this better.
    silkRate += 100;
  }
  if (bandwidth === OPUS_BANDWIDTH_SUPERWIDEBAND) silkRate += 300;
  silkRate *= channels;
  // Small adjustment for stereo (calibrated for 32 kb/s, haven't tried other bitrates).
  if (channels === 2 && rate >= 12000) silkRate -= 1000;
  return silkRate;
}

/**
 * compute_redundancy_bytes
 * @param {number} maxDataBytes @param {number} bitrateBps @param {number} frameRate @param {number} channels
 */
function computeRedundancyBytes(maxDataBytes, bitrateBps, frameRate, channels) {
  const baseBits = 40 * channels + 20;
  // Equivalent rate for 5 ms frames.
  let redundancyRate = bitrateBps + baseBits * (200 - frameRate);
  // For VBR, further increase the bitrate if we can afford it. It's pretty short
  // and we'll avoid artefacts.
  redundancyRate = Math.trunc((3 * redundancyRate) / 2);
  let redundancyBytes = Math.trunc(redundancyRate / 1600);
  // Compute the max rate we can use given CBR or VBR with cap.
  const availableBits = maxDataBytes * 8 - 2 * baseBits;
  const cap = Math.trunc((Math.trunc((availableBits * 240) / (240 + Math.trunc(48000 / frameRate))) + baseBits) / 8);
  redundancyBytes = Math.min(redundancyBytes, cap);
  // It we can't get enough bits for redundancy to be worth it, rely on the decoder PLC.
  if (redundancyBytes > 4 + 8 * channels) redundancyBytes = Math.min(257, redundancyBytes);
  else redundancyBytes = 0;
  return redundancyBytes;
}

/**
 * is_digital_silence (float): every sample within one LSB of the given depth.
 * @param {Float32Array} pcm @param {number} off @param {number} len samples (all channels)
 * @param {number} lsbDepth
 */
function isDigitalSilence(pcm, off, len, lsbDepth) {
  const sampleMax = celtMaxabs16(pcm, off, len);
  return sampleMax <= f(1 / (1 << lsbDepth)) ? 1 : 0;
}

/**
 * compute_stereo_width (float): a smoothed estimate of the stereo width.
 * @param {Float32Array} pcm interleaved stereo
 * @param {number} frameSize
 * @param {{ XX: number, XY: number, YY: number, smoothedWidth: number, maxFollower: number }} mem
 */
function computeStereoWidth(pcm, frameSize, mem) {
  const frameRate = Math.trunc(FS / frameSize);
  const shortAlpha = f(25 / Math.max(50, frameRate));
  let xx = 0;
  let xy = 0;
  let yy = 0;
  // Unroll by 4.
  for (let i = 0; i < frameSize - 3; i += 4) {
    let pxx = 0;
    let pxy = 0;
    let pyy = 0;
    for (let k = 0; k < 4; k++) {
      const x = pcm[2 * i + 2 * k];
      const y = pcm[2 * i + 2 * k + 1];
      if (k === 0) {
        pxx = f(x * x);
        pxy = f(x * y);
        pyy = f(y * y);
      } else {
        pxx = f(pxx + f(x * x));
        pxy = f(pxy + f(x * y));
        pyy = f(pyy + f(y * y));
      }
    }
    xx = f(xx + pxx);
    xy = f(xy + pxy);
    yy = f(yy + pyy);
  }
  if (!(xx < f(1e9)) || xx !== xx || !(yy < f(1e9)) || yy !== yy) {
    xy = xx = yy = 0;
  }
  mem.XX = f(mem.XX + f(shortAlpha * f(xx - mem.XX)));
  mem.XY = f(f(f(1 - shortAlpha) * mem.XY) + f(shortAlpha * xy));
  mem.YY = f(mem.YY + f(shortAlpha * f(yy - mem.YY)));
  mem.XX = 0 > mem.XX ? 0 : mem.XX;
  mem.XY = 0 > mem.XY ? 0 : mem.XY;
  mem.YY = 0 > mem.YY ? 0 : mem.YY;
  if ((mem.XX > mem.YY ? mem.XX : mem.YY) > f(8e-4)) {
    const sqrtXx = f(Math.sqrt(mem.XX));
    const sqrtYy = f(Math.sqrt(mem.YY));
    const qrrtXx = f(Math.sqrt(sqrtXx));
    const qrrtYy = f(Math.sqrt(sqrtYy));
    // Inter-channel correlation
    const p = f(sqrtXx * sqrtYy);
    mem.XY = mem.XY < p ? mem.XY : p;
    const corr = f(mem.XY / f(EPSILON + p));
    // Approximate loudness difference
    const ldiff = f(Math.abs(f(qrrtXx - qrrtYy)) / f(f(EPSILON + qrrtXx) + qrrtYy));
    const s1 = f(Math.sqrt(f(1 - f(corr * corr))));
    const width = f((1 < s1 ? 1 : s1) * ldiff);
    // Smoothing over one second
    mem.smoothedWidth = f(mem.smoothedWidth + f(f(width - mem.smoothedWidth) / frameRate));
    // Peak follower
    const m = f(mem.maxFollower - f(f(0.02) / frameRate));
    mem.maxFollower = m > mem.smoothedWidth ? m : mem.smoothedWidth;
  }
  const w = f(20 * mem.maxFollower);
  return 1 < w ? 1 : w;
}

/**
 * gain_fade: fade the gain from g1 to g2 over the overlap, g2 after (in place).
 * @param {Float32Array} buf interleaved
 * @param {number} off offset in buf
 * @param {number} g1 @param {number} g2
 * @param {number} frameSize
 * @param {number} channels
 */
function gainFade(buf, off, g1, g2, frameSize, channels) {
  const overlap = 120;
  let i;
  for (i = 0; i < overlap; i++) {
    let w = WINDOW[i];
    w = f(w * w);
    const g = f(f(w * g2) + f(f(1 - w) * g1));
    for (let c = 0; c < channels; c++) buf[off + i * channels + c] = f(g * buf[off + i * channels + c]);
  }
  for (let c = 0; c < channels; c++) {
    for (i = overlap; i < frameSize; i++) buf[off + i * channels + c] = f(g2 * buf[off + i * channels + c]);
  }
}

const PAD_RP = new Repacketizer();
let padTmp = new Uint8Array(0);

/**
 * opus_packet_pad for any packet: pad it in place to exactly newLen bytes.
 * @param {Uint8Array} data @param {number} len @param {number} newLen
 */
function packetPadAny(data, len, newLen) {
  if (len === newLen) return;
  if ((data[0] & 3) === 0) {
    packetPad(data, len, newLen);
    return;
  }
  if (padTmp.length < len) padTmp = new Uint8Array(len);
  padTmp.set(data.subarray(0, len));
  PAD_RP.init();
  if (PAD_RP.cat(padTmp, len) !== 0) throw new Error('internal encoder error');
  const ret = PAD_RP.outRangeImpl(0, PAD_RP.getNbFrames(), data, newLen, false, true, [], 0);
  if (ret < 0) throw new Error('internal encoder error');
}

/**
 * opus_packet_pad for a code-0 packet of len bytes: rewrite it in place as
 * a code-3 packet of exactly newLen bytes (padding of zeros).
 * @param {Uint8Array} data
 * @param {number} len
 * @param {number} newLen
 */
function packetPad(data, len, newLen) {
  if (len === newLen) return;
  const frameLen = len - 1;
  const toc = data[0];
  const padAmount = newLen - (frameLen + 2);
  const nb255s = padAmount > 0 ? Math.trunc((padAmount - 1) / 255) : 0;
  const hdr = 2 + (padAmount > 0 ? nb255s + 1 : 0);
  data.copyWithin(hdr, 1, len);
  data[0] = (toc & 0xFC) | 0x3;
  data[1] = 1;
  if (padAmount > 0) {
    data[1] |= 0x40;
    for (let i = 0; i < nb255s; i++) data[2 + i] = 255;
    data[2 + nb255s] = padAmount - 255 * nb255s - 1;
  }
  data.fill(0, hdr + frameLen, newLen);
}

/**
 * @param {unknown} v
 * @param {number} channels
 * @returns {number} the libopus user bitrate (OPUS_AUTO, OPUS_BITRATE_MAX or bit/s)
 */
function parseBitrate(v, channels) {
  if (v === undefined || v === 'auto') return OPUS_AUTO;
  if (v === 'max') return OPUS_BITRATE_MAX;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new TypeError('bitrate must be an integer (bit/s), "auto" or "max"');
  if (v <= 0) throw new RangeError('bitrate must be positive');
  // As OPUS_SET_BITRATE: clamped to [500, 750000 * channels].
  if (v <= 500) return 500;
  if (v > 750000 * channels) return 750000 * channels;
  return v;
}

/**
 * The Opus encoder.
 */
export class OpusEncoder {
  /**
   * @param {object} [opts]
   * @param {number} [opts.channels] 1 or 2 (default 2)
   * @param {number | 'auto' | 'max'} [opts.bitrate] bit/s (default 'auto', as libopus: 60 * Fs / frame size + Fs * channels);
   *   clamped to [500, 750000 * channels] as libopus does
   * @param {number} [opts.frameMs] 2.5, 5, 10, 20, 40 or 60; 40 and 60 not with mode 'celt' (default 20)
   * @param {boolean | 'constrained'} [opts.vbr] true: VBR, 'constrained': constrained VBR (the libopus default), false: CBR
   * @param {'auto' | 'silk' | 'hybrid' | 'celt'} [opts.mode] 'auto' (default): SILK, hybrid or CELT as libopus
   *   chooses; 'silk', 'hybrid': that mode where the frame size and bandwidth allow it; 'celt': fullband CELT-only
   *   with a lower delay
   */
  constructor(opts = {}) {
    if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
    const channels = opts.channels === undefined ? 2 : opts.channels;
    if (channels !== 1 && channels !== 2) throw new RangeError('channels must be 1 or 2');
    const mode = opts.mode === undefined ? 'auto' : opts.mode;
    if (mode !== 'celt' && !MODES.has(/** @type {string} */ (mode))) {
      throw new RangeError('mode must be "auto", "silk", "hybrid" or "celt"');
    }
    const frameMs = opts.frameMs === undefined ? 20 : opts.frameMs;
    const frameSize = FRAME_MS.get(/** @type {number} */ (frameMs));
    if (frameSize === undefined || (mode === 'celt' && frameSize > 960)) {
      throw new RangeError(mode === 'celt' ? 'frameMs must be 2.5, 5, 10 or 20' : 'frameMs must be 2.5, 5, 10, 20, 40 or 60');
    }
    const vbr = opts.vbr === undefined ? 'constrained' : opts.vbr;
    if (vbr !== true && vbr !== false && vbr !== 'constrained') throw new TypeError('vbr must be true, false or "constrained"');
    /** @readonly */
    this.channels = channels;
    /** @readonly samples per channel per packet */
    this.frameSize = frameSize;
    /** 1 for libopus's "restricted CELT" application (mode 'celt'), 0 for "audio". */
    this.restrictedCelt = mode === 'celt' ? 1 : 0;
    /** @readonly samples of encoder delay (decoders skip this many at the start) */
    this.lookahead = FS / 400 + (this.restrictedCelt ? 0 : DELAY_COMPENSATION);
    /** OPUS_SET_FORCE_MODE (OPUS_AUTO or a MODE_* value). */
    this.userForcedMode = this.restrictedCelt ? OPUS_AUTO : /** @type {number} */ (MODES.get(mode));
    /** OPUS_SET_FORCE_CHANNELS (set by multistream.js; OPUS_AUTO otherwise). */
    this.forceChannels = OPUS_AUTO;
    this.bitrateBps = 0;
    this.useVbr = vbr !== false ? 1 : 0;
    this.vbrConstraint = vbr === 'constrained' ? 1 : 0;
    this.userBitrate = parseBitrate(opts.bitrate, channels);
    /** OPUS_SET_BANDWIDTH (set by multistream.js; fullband in mode 'celt', OPUS_AUTO otherwise). */
    this.userBandwidth = this.restrictedCelt ? OPUS_BANDWIDTH_FULLBAND : OPUS_AUTO;
    /** OPUS_SET_LFE (set by multistream.js). */
    this.lfe = 0;
    this.celt = new CeltEncoder(channels);
    this.celt.complexity = COMPLEXITY;
    this.ec = new EcEnc(new Uint8Array(0), 0);
    this.maxPacket = this.restrictedCelt ? MAX_PACKET : MAX_PACKET_AUDIO;
    this.data = new Uint8Array(this.maxPacket);
    this.pcm = new Float32Array(channels * frameSize);
    this.hpMem = new Float32Array(4);
    if (!this.restrictedCelt) {
      this.silk = new SilkEncoder(channels);
      // opus_encoder_init's silk_mode, then OPUS_SET_COMPLEXITY(10)
      const sm = newSilkControl();
      this.silk.init(sm);
      sm.nChannelsAPI = channels;
      sm.nChannelsInternal = channels;
      sm.API_sampleRate = FS;
      sm.maxInternalSampleRate = 16000;
      sm.minInternalSampleRate = 8000;
      sm.desiredInternalSampleRate = 16000;
      sm.payloadSize_ms = 20;
      sm.bitRate = 25000;
      sm.packetLossPercentage = 0;
      sm.complexity = COMPLEXITY;
      sm.useInBandFEC = 0;
      sm.useDTX = 0;
      sm.useCBR = 0;
      sm.reducedDependency = 0;
      this.silkMode = sm;
      this.delayBuffer = new Float32Array(ENCODER_BUFFER * channels);
      this.pcmBuf = new Float32Array((DELAY_COMPENSATION + 960) * channels);
      this.tmpPrefill = new Float32Array(120 * channels);
      this.tmpData = new Uint8Array(3 * MAX_PACKET);
      this.rp = new Repacketizer();
      this.dummy = new Uint8Array(2);
      this.zero = { v: 0 };
      this.nBytes = { v: 0 };
      this.bwThresholds = new Int32Array(8);
      this.widthMem = { XX: 0, XY: 0, YY: 0, smoothedWidth: 0, maxFollower: 0 };
      /** OPUS_SET_ENERGY_MASK as the Opus layer keeps it (the surround masking, or null). */
      this.energyMasking = /** @type {Float32Array | null} */ (null);
    }
    this.reset();
  }

  /** Start a new stream (OPUS_RESET_STATE). */
  reset() {
    this.celt.reset();
    this.hpMem.fill(0);
    this.streamChannels = this.channels;
    this.mode = MODE_HYBRID;
    this.bandwidth = OPUS_BANDWIDTH_FULLBAND;
    this.prevMode = 0;
    this.hybridStereoWidthQ14 = 1 << 14;
    this.stereoWidthQ14 = 0;
    /** The final range coder state of the last packet (for conformance checks). */
    this.finalRange = 0;
    if (!this.restrictedCelt) {
      // OPUS_RESET_STATE of the "audio" application (silk_mode is kept).
      this.silk.init(null);
      this.energyMasking = null;
      this.delayBuffer.fill(0);
      const w = this.widthMem;
      w.XX = w.XY = w.YY = w.smoothedWidth = w.maxFollower = 0;
      this.first = 1;
      this.prevChannels = 0;
      this.prevFramesize = 0;
      this.silkBwSwitch = 0;
      this.autoBandwidth = 0;
      this.nonfinalFrame = 0;
      this.prevHBGain = 1;
      this.variableHPSmth2Q15 = lin2log(VARIABLE_HP_MIN_CUTOFF_HZ) << 8;
    }
  }

  /**
   * Change the forced mode (as OPUS_SET_FORCE_MODE); not for an encoder made with mode 'celt'.
   * @param {'auto' | 'silk' | 'hybrid'} mode
   */
  setMode(mode) {
    if (this.restrictedCelt) throw new TypeError('the mode of a "celt" encoder cannot change');
    const m = MODES.get(mode);
    if (m === undefined) throw new RangeError('mode must be "auto", "silk" or "hybrid"');
    this.userForcedMode = m;
  }

  /**
   * Change the bitrate (as OPUS_SET_BITRATE).
   * @param {number | 'auto' | 'max'} bitrate
   */
  setBitrate(bitrate) {
    this.userBitrate = parseBitrate(bitrate, this.channels);
  }

  /**
   * Encode one frame.
   * @param {Float32Array[]} input one Float32Array of frameSize samples per channel, 48 kHz, nominal range [-1, 1]
   * @returns {Uint8Array} one Opus packet (a new array)
   */
  encode(input) {
    const len = this.encodeInto(input, this.data);
    return this.data.slice(0, len);
  }

  /**
   * Encode one frame into out (no allocation).
   * @param {Float32Array[]} input as for encode()
   * @param {Uint8Array} out at least 1276 bytes (mode 'celt') or 3828 bytes (other modes)
   * @returns {number} the packet length
   */
  encodeInto(input, out) {
    if (!(out instanceof Uint8Array) || out.length < this.maxPacket) {
      throw new TypeError(`out must be a Uint8Array of at least ${this.maxPacket} bytes`);
    }
    const C = this.channels;
    const n = this.frameSize;
    if (!Array.isArray(input) || input.length !== C) throw new TypeError(`input must be an array of ${C} Float32Array`);
    for (let c = 0; c < C; c++) {
      const ch = input[c];
      if (!(ch instanceof Float32Array)) throw new TypeError('each channel must be a Float32Array');
      if (ch.length !== n) throw new RangeError(`each channel must hold ${n} samples`);
    }
    const pcm = this.pcm;
    for (let c = 0; c < C; c++) {
      const ch = input[c];
      for (let i = 0; i < n; i++) pcm[i * C + c] = ch[i];
    }
    return this.encodeNative(pcm, out);
  }

  /**
   * OPUS_SET_ENERGY_MASK: the surround masking for this stream (21 values per
   * channel), or null (set by multistream.js).
   * @param {Float32Array | null} mask
   */
  setEnergyMask(mask) {
    this.celt.energyMask = mask;
    if (!this.restrictedCelt) this.energyMasking = mask;
  }

  /**
   * opus_encode_native for one packet.
   * @param {Float32Array} pcm interleaved (overwritten in mode 'celt')
   * @param {Uint8Array} data at least min(outDataBytes, 1276) bytes (mode 'celt') or outDataBytes bytes
   * @param {number} [outDataBytes] the most bytes the packet may take (libopus's out_data_bytes)
   */
  encodeNative(pcm, data, outDataBytes = this.maxPacket) {
    if (!this.restrictedCelt) return this.encodeNativeAudio(pcm, data, outDataBytes);
    const frameSize = this.frameSize;
    const C = this.channels;
    // Just avoid insane packet sizes here, but the real bounds are applied later on.
    let maxDataBytes = Math.min(MAX_PACKET * 6, outDataBytes);
    this.finalRange = 0;
    this.celt.lfe = this.lfe;
    // user_bitrate_to_bitrate
    const maxBitrate = bitsToBitrate(maxDataBytes * 8, FS, frameSize);
    let user;
    if (this.userBitrate === OPUS_AUTO) user = Math.trunc((60 * FS) / frameSize) + FS * C;
    else if (this.userBitrate === OPUS_BITRATE_MAX) user = 1500000;
    else user = this.userBitrate;
    let bitrateBps = Math.min(user, maxBitrate);
    let frameRate = Math.trunc(FS / frameSize);
    if (!this.useVbr) {
      const cbrBytes = Math.min(Math.trunc((bitrateToBits(bitrateBps, FS, frameSize) + 4) / 8), maxDataBytes);
      bitrateBps = bitsToBitrate(cbrBytes * 8, FS, frameSize);
      // Make sure we provide at least one byte to avoid failing.
      maxDataBytes = Math.max(1, cbrBytes);
    }
    if (maxDataBytes < 3 || bitrateBps < 3 * frameRate * 8) {
      // If the space is too low to do something useful, emit 'PLC' frames.
      let tocmode = this.mode;
      let bw = this.bandwidth === 0 ? OPUS_BANDWIDTH_NARROWBAND : this.bandwidth;
      if (tocmode === 0) tocmode = MODE_SILK_ONLY;
      if (frameRate > 100) tocmode = MODE_CELT_ONLY;
      if (tocmode === MODE_SILK_ONLY && bw > OPUS_BANDWIDTH_WIDEBAND) bw = OPUS_BANDWIDTH_WIDEBAND;
      else if (tocmode === MODE_CELT_ONLY && bw === OPUS_BANDWIDTH_MEDIUMBAND) bw = OPUS_BANDWIDTH_NARROWBAND;
      else if (tocmode === MODE_HYBRID && bw <= OPUS_BANDWIDTH_SUPERWIDEBAND) bw = OPUS_BANDWIDTH_SUPERWIDEBAND;
      data[0] = genToc(tocmode, frameRate, bw, this.streamChannels);
      let ret = 1;
      maxDataBytes = Math.max(maxDataBytes, ret);
      if (!this.useVbr) {
        packetPad(data, ret, maxDataBytes);
        ret = maxDataBytes;
      }
      return ret;
    }
    // Equivalent 20-ms rate for mode/channel/bandwidth decisions
    this.streamChannels = C;
    this.mode = MODE_CELT_ONLY;
    const equivRate = computeEquivRate(bitrateBps, this.streamChannels, frameRate, this.useVbr, MODE_CELT_ONLY, COMPLEXITY);
    let bandwidth = this.userBandwidth;
    // CELT mode doesn't support mediumband, use wideband instead
    if (bandwidth === OPUS_BANDWIDTH_MEDIUMBAND) bandwidth = OPUS_BANDWIDTH_WIDEBAND;
    if (this.lfe) bandwidth = OPUS_BANDWIDTH_NARROWBAND;
    this.bandwidth = bandwidth;
    return this.encodeFrame(pcm, data, maxDataBytes, bitrateBps, equivRate);
  }

  /**
   * opus_encode_frame_native, CELT-only.
   * @param {Float32Array} pcm
   * @param {Uint8Array} data
   * @param {number} origMaxDataBytes
   * @param {number} bitrateBps
   * @param {number} equivRate
   */
  encodeFrame(pcm, data, origMaxDataBytes, bitrateBps, equivRate) {
    const frameSize = this.frameSize;
    const C = this.channels;
    const maxDataBytes = Math.min(origMaxDataBytes, MAX_PACKET);
    const frameRate = Math.trunc(FS / frameSize);
    const enc = this.ec;
    const payload = data.subarray(1);
    // libopus initialises with orig_max_data_bytes - 1 and shrinks to nbComprBytes
    // before anything is written: the same coder state.
    enc.init(payload, maxDataBytes - 1);
    dcReject(pcm, 3, pcm, this.hpMem, frameSize, C);
    {
      const sum = celtInnerProd(pcm, 0, pcm, 0, frameSize * C);
      // This should filter out both NaNs and ridiculous signals that could
      // cause NaNs further down.
      if (!(sum < f(1e9))) {
        pcm.fill(0, 0, frameSize * C);
        this.hpMem.fill(0);
      }
    }
    if (equivRate > 32000) this.stereoWidthQ14 = 16384;
    else if (equivRate < 16000) this.stereoWidthQ14 = 0;
    else this.stereoWidthQ14 = 16384 - Math.trunc((2048 * (32000 - equivRate)) / (equivRate - 14000));
    if (this.celt.energyMask === null && C === 2) {
      // Apply stereo width reduction (at low bitrates)
      if (this.hybridStereoWidthQ14 < 1 << 14 || this.stereoWidthQ14 < 1 << 14) {
        const g1 = f(this.hybridStereoWidthQ14 * f(1 / 16384));
        const g2 = f(this.stereoWidthQ14 * f(1 / 16384));
        stereoFade(pcm, g1, g2, frameSize);
        this.hybridStereoWidthQ14 = this.stereoWidthQ14;
      }
    }
    const celt = this.celt;
    const bw = this.bandwidth;
    celt.end = bw === OPUS_BANDWIDTH_NARROWBAND ? 13 : bw <= OPUS_BANDWIDTH_WIDEBAND ? 17 : bw === OPUS_BANDWIDTH_SUPERWIDEBAND ? 19 : 21;
    celt.streamChannels = this.streamChannels;
    celt.bitrate = CELT_BITRATE_MAX;
    celt.disablePf = 0;
    celt.forceIntra = 0;
    const nbComprBytes = maxDataBytes - 1;
    enc.shrink(nbComprBytes);
    celt.start = 0;
    celt.vbr = this.useVbr;
    if (this.useVbr) {
      celt.vbr = 1;
      celt.constrainedVbr = this.vbrConstraint;
      if (bitrateBps > 500) celt.bitrate = Math.min(bitrateBps, 750000 * celt.channels);
    }
    let ret = 0;
    // If false, we already busted the budget and we'll end up with a "PLC frame"
    if (enc.tell() <= 8 * nbComprBytes) {
      ret = celt.encodeWithEc(pcm, frameSize, enc, nbComprBytes);
      if (ret < 0) throw new Error('internal encoder error');
    }
    this.finalRange = celt.rng >>> 0;
    // Signalling the mode in the first byte
    data[0] = genToc(MODE_CELT_ONLY, frameRate, bw, this.streamChannels);
    this.prevMode = MODE_CELT_ONLY;
    if (enc.tell() > (maxDataBytes - 1) * 8) {
      data[1] = 0;
      ret = 1;
      this.finalRange = 0;
    }
    // Count ToC
    ret += 1;
    if (!this.useVbr) {
      packetPad(data, ret, origMaxDataBytes);
      ret = origMaxDataBytes;
    }
    return ret;
  }

  /**
   * opus_encode_native of the "audio" application (modes 'auto', 'silk' and
   * 'hybrid'): the mode, bandwidth and channel decisions, then one frame or
   * several (repacketized).
   * @param {Float32Array} pcm interleaved, frameSize * channels samples (not changed)
   * @param {Uint8Array} data
   * @param {number} outDataBytes
   */
  encodeNativeAudio(pcm, data, outDataBytes) {
    const frameSize = this.frameSize;
    const C = this.channels;
    const sm = this.silkMode;
    let maxDataBytes = Math.min(MAX_PACKET * 6, outDataBytes);
    this.finalRange = 0;
    this.celt.lfe = this.lfe;
    const lsbDepth = 24;
    let isSilence = isDigitalSilence(pcm, 0, frameSize * C, lsbDepth);
    let redundancy = 0;
    let celtToSilk = 0;
    let toCelt = 0;
    let prefill = 0;
    let stereoWidth;
    if (C === 2 && this.forceChannels !== 1) stereoWidth = computeStereoWidth(pcm, frameSize, this.widthMem);
    else stereoWidth = 0;
    // user_bitrate_to_bitrate
    {
      const maxBitrate = bitsToBitrate(maxDataBytes * 8, FS, frameSize);
      let user;
      if (this.userBitrate === OPUS_AUTO) user = Math.trunc((60 * FS) / frameSize) + FS * C;
      else if (this.userBitrate === OPUS_BITRATE_MAX) user = 1500000;
      else user = this.userBitrate;
      this.bitrateBps = Math.min(user, maxBitrate);
    }
    let frameRate = Math.trunc(FS / frameSize);
    let cbrBytes = -1;
    if (!this.useVbr) {
      cbrBytes = Math.min(Math.trunc((bitrateToBits(this.bitrateBps, FS, frameSize) + 4) / 8), maxDataBytes);
      this.bitrateBps = bitsToBitrate(cbrBytes * 8, FS, frameSize);
      // Make sure we provide at least one byte to avoid failing.
      maxDataBytes = Math.max(1, cbrBytes);
    }
    if (maxDataBytes < 3 || this.bitrateBps < 3 * frameRate * 8 ||
        (frameRate < 50 && (maxDataBytes * frameRate < 300 || this.bitrateBps < 2400))) {
      // If the space is too low to do something useful, emit 'PLC' frames.
      let tocmode = this.mode;
      let bw = this.bandwidth === 0 ? OPUS_BANDWIDTH_NARROWBAND : this.bandwidth;
      let packetCode = 0;
      let numMultiframes = 0;
      if (tocmode === 0) tocmode = MODE_SILK_ONLY;
      if (frameRate > 100) tocmode = MODE_CELT_ONLY;
      // 40 ms -> 2 x 20 ms if in CELT_ONLY or HYBRID mode
      if (frameRate === 25 && tocmode !== MODE_SILK_ONLY) {
        frameRate = 50;
        packetCode = 1;
      }
      // >= 60 ms frames
      if (frameRate <= 16) {
        // 1 x 60 ms, 2 x 40 ms, 2 x 60 ms
        if (outDataBytes === 1 || (tocmode === MODE_SILK_ONLY && frameRate !== 10)) {
          tocmode = MODE_SILK_ONLY;
          packetCode = frameRate <= 12 ? 1 : 0;
          frameRate = frameRate === 12 ? 25 : 16;
        } else {
          numMultiframes = Math.trunc(50 / frameRate);
          frameRate = 50;
          packetCode = 3;
        }
      }
      if (tocmode === MODE_SILK_ONLY && bw > OPUS_BANDWIDTH_WIDEBAND) bw = OPUS_BANDWIDTH_WIDEBAND;
      else if (tocmode === MODE_CELT_ONLY && bw === OPUS_BANDWIDTH_MEDIUMBAND) bw = OPUS_BANDWIDTH_NARROWBAND;
      else if (tocmode === MODE_HYBRID && bw <= OPUS_BANDWIDTH_SUPERWIDEBAND) bw = OPUS_BANDWIDTH_SUPERWIDEBAND;
      data[0] = genToc(tocmode, frameRate, bw, this.streamChannels) | packetCode;
      let ret = packetCode <= 1 ? 1 : 2;
      maxDataBytes = Math.max(maxDataBytes, ret);
      if (packetCode === 3) data[1] = numMultiframes;
      if (!this.useVbr) {
        packetPadAny(data, ret, maxDataBytes);
        ret = maxDataBytes;
      }
      return ret;
    }
    const maxRate = bitsToBitrate(maxDataBytes * 8, FS, frameSize);
    // Equivalent 20-ms rate for mode/channel/bandwidth decisions
    let equivRate = computeEquivRate(this.bitrateBps, C, frameRate, this.useVbr, 0, sm.complexity);
    // No speech/music analysis: the libopus default for the audio application.
    const voiceEst = 48;
    if (this.forceChannels !== OPUS_AUTO && C === 2) {
      this.streamChannels = this.forceChannels;
    } else if (C === 2) {
      // Rate-dependent mono-stereo decision
      let stereoThreshold = STEREO_MUSIC_THRESHOLD + ((voiceEst * voiceEst * (STEREO_VOICE_THRESHOLD - STEREO_MUSIC_THRESHOLD)) >> 14);
      if (this.streamChannels === 2) stereoThreshold -= 1000;
      else stereoThreshold += 1000;
      this.streamChannels = equivRate > stereoThreshold ? 2 : 1;
    } else {
      this.streamChannels = C;
    }
    // Update equivalent rate for channels decision.
    equivRate = computeEquivRate(this.bitrateBps, this.streamChannels, frameRate, this.useVbr, 0, sm.complexity);
    sm.useDTX = 0;
    // Mode selection depending on application and signal type
    if (this.userForcedMode === OPUS_AUTO) {
      // Interpolate based on stereo width
      const modeVoice = Math.trunc(f(f(f(1 - stereoWidth) * MODE_THRESHOLDS[0][0]) + f(stereoWidth * MODE_THRESHOLDS[1][0])));
      // (libopus reads mode_thresholds[1][1] twice here)
      const modeMusic = Math.trunc(f(f(f(1 - stereoWidth) * MODE_THRESHOLDS[1][1]) + f(stereoWidth * MODE_THRESHOLDS[1][1])));
      // Interpolate based on speech/music probability
      let threshold = modeMusic + ((voiceEst * voiceEst * (modeVoice - modeMusic)) >> 14);
      // Hysteresis
      if (this.prevMode === MODE_CELT_ONLY) threshold -= 4000;
      else if (this.prevMode > 0) threshold += 4000;
      this.mode = equivRate >= threshold ? MODE_CELT_ONLY : MODE_SILK_ONLY;
      // Override the chosen mode to make sure we meet the requested frame size
      if (maxDataBytes < Math.trunc(bitrateToBits(frameRate > 50 ? 9000 : 6000, FS, frameSize) / 8)) this.mode = MODE_CELT_ONLY;
    } else {
      this.mode = this.userForcedMode;
    }
    // Override the chosen mode to make sure we meet the requested frame size
    if (this.mode !== MODE_CELT_ONLY && frameSize < FS / 100) this.mode = MODE_CELT_ONLY;
    if (this.lfe) this.mode = MODE_CELT_ONLY;
    if (this.prevMode > 0 &&
        ((this.mode !== MODE_CELT_ONLY && this.prevMode === MODE_CELT_ONLY) ||
         (this.mode === MODE_CELT_ONLY && this.prevMode !== MODE_CELT_ONLY))) {
      redundancy = 1;
      celtToSilk = this.mode !== MODE_CELT_ONLY ? 1 : 0;
      if (!celtToSilk) {
        // Switch to SILK/hybrid if frame size is 10 ms or more
        if (frameSize >= FS / 100) {
          this.mode = this.prevMode;
          toCelt = 1;
        } else {
          redundancy = 0;
        }
      }
    }
    // When encoding multiframes, we can ask for a switch to CELT only in the last frame. This switch
    // is processed above as the requested mode shouldn't interrupt stereo->mono transition.
    if (this.streamChannels === 1 && this.prevChannels === 2 && sm.toMono === 0 &&
        this.mode !== MODE_CELT_ONLY && this.prevMode !== MODE_CELT_ONLY) {
      // Delay stereo->mono transition by two frames so that SILK can do a smooth downmix
      sm.toMono = 1;
      this.streamChannels = 2;
    } else {
      sm.toMono = 0;
    }
    // Update equivalent rate with mode decision.
    equivRate = computeEquivRate(this.bitrateBps, this.streamChannels, frameRate, this.useVbr, this.mode, sm.complexity);
    if (this.mode !== MODE_CELT_ONLY && this.prevMode === MODE_CELT_ONLY) {
      this.silk.init(null);
      prefill = 1;
    }
    // Automatic (rate-dependent) bandwidth selection
    if (this.mode === MODE_CELT_ONLY || this.first || sm.allowBandwidthSwitch) {
      let voiceThr;
      let musicThr;
      if (C === 2 && this.forceChannels !== 1) {
        voiceThr = STEREO_VOICE_BANDWIDTH_THRESHOLDS;
        musicThr = STEREO_MUSIC_BANDWIDTH_THRESHOLDS;
      } else {
        voiceThr = MONO_VOICE_BANDWIDTH_THRESHOLDS;
        musicThr = MONO_MUSIC_BANDWIDTH_THRESHOLDS;
      }
      // Interpolate bandwidth thresholds depending on voice estimation
      const thr = this.bwThresholds;
      for (let i = 0; i < 8; i++) thr[i] = musicThr[i] + ((voiceEst * voiceEst * (voiceThr[i] - musicThr[i])) >> 14);
      let bandwidth = OPUS_BANDWIDTH_FULLBAND;
      do {
        let threshold = thr[2 * (bandwidth - OPUS_BANDWIDTH_MEDIUMBAND)];
        const hysteresis = thr[2 * (bandwidth - OPUS_BANDWIDTH_MEDIUMBAND) + 1];
        if (!this.first) {
          if (this.autoBandwidth >= bandwidth) threshold -= hysteresis;
          else threshold += hysteresis;
        }
        if (equivRate >= threshold) break;
      } while (--bandwidth > OPUS_BANDWIDTH_NARROWBAND);
      // We don't use mediumband anymore, except when explicitly requested or during
      // mode transitions.
      if (bandwidth === OPUS_BANDWIDTH_MEDIUMBAND) bandwidth = OPUS_BANDWIDTH_WIDEBAND;
      this.bandwidth = this.autoBandwidth = bandwidth;
      // Prevents any transition to SWB/FB until the SILK layer has fully
      // switched to WB mode and turned the variable LP filter off
      if (!this.first && this.mode !== MODE_CELT_ONLY && !sm.inWBmodeWithoutVariableLP && this.bandwidth > OPUS_BANDWIDTH_WIDEBAND) {
        this.bandwidth = OPUS_BANDWIDTH_WIDEBAND;
      }
    }
    if (this.userBandwidth !== OPUS_AUTO) this.bandwidth = this.userBandwidth;
    // Use wideband or lower when the rate cap is low (SILK/hybrid).
    if (this.mode !== MODE_CELT_ONLY && maxRate < 15000) this.bandwidth = Math.min(this.bandwidth, OPUS_BANDWIDTH_WIDEBAND);
    // CELT mode doesn't support mediumband, use wideband instead
    if (this.mode === MODE_CELT_ONLY && this.bandwidth === OPUS_BANDWIDTH_MEDIUMBAND) this.bandwidth = OPUS_BANDWIDTH_WIDEBAND;
    if (this.lfe) this.bandwidth = OPUS_BANDWIDTH_NARROWBAND;
    const currBandwidth = this.bandwidth;
    // Chooses the appropriate mode for speech
    // *NEVER* switch to/from CELT-only mode here as this will invalidate some assumptions
    if (this.mode === MODE_SILK_ONLY && currBandwidth > OPUS_BANDWIDTH_WIDEBAND) this.mode = MODE_HYBRID;
    if (this.mode === MODE_HYBRID && currBandwidth <= OPUS_BANDWIDTH_WIDEBAND) this.mode = MODE_SILK_ONLY;
    // Can't support higher than >60 ms frames, and >20 ms when in Hybrid or CELT-only modes
    if ((frameSize > FS / 50 && this.mode !== MODE_SILK_ONLY) || frameSize > (3 * FS) / 50) {
      let encFrameSize;
      if (this.mode === MODE_SILK_ONLY) {
        if (frameSize === (2 * FS) / 25) encFrameSize = FS / 25;
        else if (frameSize === (3 * FS) / 25) encFrameSize = (3 * FS) / 50;
        else encFrameSize = FS / 50;
      } else {
        encFrameSize = FS / 50;
      }
      const nbFrames = frameSize / encFrameSize;
      // Worst cases:
      // 2 frames: Code 2 with different compressed sizes
      // >2 frames: Code 3 VBR
      const maxHeaderBytes = nbFrames === 2 ? 3 : 2 + (nbFrames - 1) * 2;
      let repacketizeLen;
      if (this.useVbr || this.userBitrate === OPUS_BITRATE_MAX) repacketizeLen = outDataBytes;
      else repacketizeLen = Math.min(cbrBytes, outDataBytes);
      const maxLenSum = nbFrames + repacketizeLen - maxHeaderBytes;
      if (this.tmpData.length < maxLenSum) this.tmpData = new Uint8Array(maxLenSum);
      const tmpData = this.tmpData;
      let currData = 0;
      const rp = this.rp;
      rp.init();
      const bakToMono = sm.toMono;
      // (libopus never restores force_channels after this)
      if (bakToMono) this.forceChannels = 1;
      else this.prevChannels = this.streamChannels;
      let totSize = 0;
      let dtxCount = 0;
      for (let i = 0; i < nbFrames; i++) {
        sm.toMono = 0;
        this.nonfinalFrame = i < nbFrames - 1 ? 1 : 0;
        // When switching from SILK/Hybrid to CELT, only ask for a switch at the last frame
        const frameToCelt = toCelt && i === nbFrames - 1 ? 1 : 0;
        const frameRedundancy = redundancy && (frameToCelt || (!toCelt && i === 0)) ? 1 : 0;
        let currMax = Math.min(Math.trunc(bitrateToBits(this.bitrateBps, FS, encFrameSize) / 8), Math.trunc(maxLenSum / nbFrames));
        currMax = Math.min(maxLenSum - totSize, currMax);
        const off = i * C * encFrameSize;
        isSilence = isDigitalSilence(pcm, off, encFrameSize * C, lsbDepth);
        const tmpLen = this.encodeFrameAudio(pcm, off, encFrameSize, tmpData.subarray(currData), currMax, isSilence,
          frameRedundancy, celtToSilk, prefill, equivRate, frameToCelt);
        if (tmpLen === 1) dtxCount++;
        if (rp.cat(tmpData.subarray(currData), tmpLen) < 0) throw new Error('internal encoder error');
        totSize += tmpLen;
        currData += tmpLen;
      }
      const ret = rp.outRangeImpl(0, nbFrames, data, repacketizeLen, false, !this.useVbr && dtxCount !== nbFrames, [], 0);
      if (ret < 0) throw new Error('internal encoder error');
      sm.toMono = bakToMono;
      return ret;
    }
    return this.encodeFrameAudio(pcm, 0, frameSize, data, maxDataBytes, isSilence, redundancy, celtToSilk, prefill, equivRate, toCelt);
  }

  /**
   * opus_encode_frame_native of the "audio" application: one SILK, hybrid or
   * CELT frame with its redundant CELT frame.
   * @param {Float32Array} pcm @param {number} pcmOff
   * @param {number} frameSize
   * @param {Uint8Array} data
   * @param {number} origMaxDataBytes
   * @param {number} isSilence @param {number} redundancy @param {number} celtToSilk
   * @param {number} prefill @param {number} equivRate @param {number} toCelt
   */
  encodeFrameAudio(pcm, pcmOff, frameSize, data, origMaxDataBytes, isSilence, redundancy, celtToSilk, prefill, equivRate, toCelt) {
    const C = this.channels;
    const sm = this.silkMode;
    const celt = this.celt;
    const maxDataBytes = Math.min(origMaxDataBytes, MAX_PACKET);
    this.finalRange = 0;
    let currBandwidth = this.bandwidth;
    const totalBuffer = DELAY_COMPENSATION;
    const frameRate = Math.trunc(FS / frameSize);
    let activity = VAD_NO_DECISION;
    let redundancyBytes = 0;
    let redundantRng = 0;
    let ret = 0;
    if (isSilence) activity = 0;
    if (this.silkBwSwitch) {
      redundancy = 1;
      celtToSilk = 1;
      this.silkBwSwitch = 0;
      // Do a prefill without resetting the sampling rate control.
      prefill = 2;
    }
    // If we decided to go with CELT, make sure redundancy is off, no matter what
    // we decided earlier.
    if (this.mode === MODE_CELT_ONLY) redundancy = 0;
    if (redundancy) {
      redundancyBytes = computeRedundancyBytes(maxDataBytes, this.bitrateBps, frameRate, this.streamChannels);
      if (redundancyBytes === 0) redundancy = 0;
    }
    // printf("%d %d %d %d\n", st->bitrate_bps, st->stream_channels, st->mode, curr_bandwidth);
    const bitsTarget = Math.min(8 * (maxDataBytes - redundancyBytes), bitrateToBits(this.bitrateBps, FS, frameSize)) - 8;
    const payload = data.subarray(1);
    const enc = this.ec;
    enc.init(payload, origMaxDataBytes - 1);
    const n = (totalBuffer + frameSize) * C;
    if (this.pcmBuf.length < n) this.pcmBuf = new Float32Array(n);
    const pcmBuf = this.pcmBuf;
    const delayBuffer = this.delayBuffer;
    pcmBuf.set(delayBuffer.subarray((ENCODER_BUFFER - totalBuffer) * C, ENCODER_BUFFER * C), 0);
    let hpFreqSmth1;
    if (this.mode === MODE_CELT_ONLY) hpFreqSmth1 = lin2log(VARIABLE_HP_MIN_CUTOFF_HZ) << 8;
    else hpFreqSmth1 = this.silk.state[0].variable_HP_smth1_Q15;
    this.variableHPSmth2Q15 = smlawb(this.variableHPSmth2Q15, hpFreqSmth1 - this.variableHPSmth2Q15, VARIABLE_HP_SMTH_COEF2_Q16);
    // (the cutoff, log2lin(smth2 >> 8), is used by the VoIP application only)
    dcReject(pcm.subarray(pcmOff, pcmOff + frameSize * C), 3, pcmBuf.subarray(totalBuffer * C), this.hpMem, frameSize, C);
    {
      const sum = celtInnerProd(pcmBuf, totalBuffer * C, pcmBuf, totalBuffer * C, frameSize * C);
      // This should filter out both NaNs and ridiculous signals that could
      // cause NaNs further down.
      if (!(sum < f(1e9))) {
        pcmBuf.fill(0, totalBuffer * C, n);
        this.hpMem.fill(0);
      }
    }
    let HBGain = 1;
    let nBytes = 0;
    if (this.mode !== MODE_CELT_ONLY) {
      const totalBitRate = bitsToBitrate(bitsTarget, FS, frameSize);
      if (this.mode === MODE_HYBRID) {
        // Base rate for SILK
        sm.bitRate = computeSilkRateForHybrid(totalBitRate, currBandwidth, FS === 50 * frameSize ? 1 : 0, this.useVbr, sm.LBRR_coded, this.streamChannels);
        if (!this.energyMasking) {
          // Increasingly attenuate high band when it gets allocated fewer bits
          const celtRate = totalBitRate - sm.bitRate;
          HBGain = f(1 - celtExp2(f(-celtRate * f(1 / 1024))));
        }
      } else {
        // SILK gets all bits
        sm.bitRate = totalBitRate;
      }
      // Surround masking for SILK
      if (this.energyMasking && this.useVbr && !this.lfe) {
        let maskSum = 0;
        let end = 17;
        let srate = 16000;
        if (this.bandwidth === OPUS_BANDWIDTH_NARROWBAND) {
          end = 13;
          srate = 8000;
        } else if (this.bandwidth === OPUS_BANDWIDTH_MEDIUMBAND) {
          end = 15;
          srate = 12000;
        }
        const em = this.energyMasking;
        for (let c = 0; c < C; c++) {
          for (let i = 0; i < end; i++) {
            let mask = em[21 * c + i];
            mask = mask < f(0.5) ? mask : f(0.5);
            mask = mask > f(-2) ? mask : f(-2);
            if (mask > 0) mask = f(0.5 * mask);
            maskSum = f(maskSum + mask);
          }
        }
        // Conservative rate reduction, we cut the masking in half
        let maskingDepth = f(f(maskSum / end) * C);
        maskingDepth = f(maskingDepth + f(0.2));
        let rateOffset = Math.trunc(f(srate * maskingDepth));
        rateOffset = Math.max(rateOffset, Math.trunc((-2 * sm.bitRate) / 3));
        // Split the rate change between the SILK and CELT part for hybrid.
        if (this.bandwidth === OPUS_BANDWIDTH_SUPERWIDEBAND || this.bandwidth === OPUS_BANDWIDTH_FULLBAND) sm.bitRate += Math.trunc((3 * rateOffset) / 5);
        else sm.bitRate += rateOffset;
      }
      sm.payloadSize_ms = Math.trunc((1000 * frameSize) / FS);
      sm.nChannelsAPI = C;
      sm.nChannelsInternal = this.streamChannels;
      if (currBandwidth === OPUS_BANDWIDTH_NARROWBAND) sm.desiredInternalSampleRate = 8000;
      else if (currBandwidth === OPUS_BANDWIDTH_MEDIUMBAND) sm.desiredInternalSampleRate = 12000;
      else sm.desiredInternalSampleRate = 16000;
      if (this.mode === MODE_HYBRID) {
        // Don't allow bandwidth reduction at lowest bitrates in hybrid mode
        sm.minInternalSampleRate = 16000;
      } else {
        sm.minInternalSampleRate = 8000;
      }
      sm.maxInternalSampleRate = 16000;
      if (this.mode === MODE_SILK_ONLY) {
        let effectiveMaxRate = bitsToBitrate(maxDataBytes * 8, FS, frameSize);
        if (frameRate > 50) effectiveMaxRate = Math.trunc((effectiveMaxRate * 2) / 3);
        if (effectiveMaxRate < 8000) {
          sm.maxInternalSampleRate = 12000;
          sm.desiredInternalSampleRate = Math.min(12000, sm.desiredInternalSampleRate);
        }
        if (effectiveMaxRate < 7000) {
          sm.maxInternalSampleRate = 8000;
          sm.desiredInternalSampleRate = Math.min(8000, sm.desiredInternalSampleRate);
        }
      }
      sm.useCBR = this.useVbr ? 0 : 1;
      // Call SILK encoder for the low band
      // Max bits for SILK, counting ToC, redundancy bytes, and optionally redundancy.
      sm.maxBits = (maxDataBytes - 1) * 8;
      if (redundancy && redundancyBytes >= 2) {
        // Counting 1 bit for redundancy position and 20 bits for flag+size (only for hybrid).
        sm.maxBits -= redundancyBytes * 8 + 1;
        if (this.mode === MODE_HYBRID) sm.maxBits -= 20;
      }
      if (sm.useCBR) {
        // When we're in CBR mode, but we have non-SILK data to encode, switch SILK to VBR with cap to
        // save on complexity. Any variations will be absorbed by CELT and/or DRED and we can still
        // produce a constant bitrate without wasting bits.
        if (this.mode === MODE_HYBRID) {
          // Allow SILK to steal up to 25% of the remaining bits
          // (other_bits is an opus_int16 in libopus)
          const otherBits = (Math.max(0, sm.maxBits - Math.trunc((sm.bitRate * frameSize) / FS)) << 16) >> 16;
          sm.maxBits = Math.max(0, sm.maxBits - Math.trunc((otherBits * 3) / 4));
          sm.useCBR = 0;
        }
      } else if (this.mode === MODE_HYBRID) {
        // Constrained VBR.
        const maxBitRate = computeSilkRateForHybrid(Math.trunc((sm.maxBits * FS) / frameSize), currBandwidth,
          FS === 50 * frameSize ? 1 : 0, this.useVbr, sm.LBRR_coded, this.streamChannels);
        sm.maxBits = bitrateToBits(maxBitRate, FS, frameSize);
      }
      if (prefill) {
        // Use a smooth onset for the SILK prefill to avoid the encoder trying to encode
        // a discontinuity. The exact location is what we need to avoid leaving any "gap"
        // in the audio when mixing with the redundant CELT frame. Here we can afford to
        // overwrite st->delay_buffer because the only thing that uses it before it gets
        // rewritten is tmp_prefill[] and even then only the part after the ramp really
        // gets used (rather than sent to the encoder and discarded)
        const prefillOffset = C * (ENCODER_BUFFER - DELAY_COMPENSATION - FS / 400);
        gainFade(delayBuffer, prefillOffset, 0, 1, FS / 400, C);
        delayBuffer.fill(0, 0, prefillOffset);
        this.silk.encode(sm, delayBuffer, 0, ENCODER_BUFFER, null, this.zero, prefill, activity);
        sm.opusCanSwitch = 0;
      }
      const nb = this.nBytes;
      nb.v = 0;
      ret = this.silk.encode(sm, pcmBuf, totalBuffer * C, frameSize, enc, nb, 0, activity);
      if (ret) throw new Error('internal encoder error');
      nBytes = nb.v;
      ret = 0;
      // Extract SILK internal bandwidth for signaling in first byte
      if (this.mode === MODE_SILK_ONLY) {
        if (sm.internalSampleRate === 8000) currBandwidth = OPUS_BANDWIDTH_NARROWBAND;
        else if (sm.internalSampleRate === 12000) currBandwidth = OPUS_BANDWIDTH_MEDIUMBAND;
        else if (sm.internalSampleRate === 16000) currBandwidth = OPUS_BANDWIDTH_WIDEBAND;
      }
      sm.opusCanSwitch = sm.switchReady && !this.nonfinalFrame ? 1 : 0;
      if (activity === VAD_NO_DECISION) activity = sm.signalType !== TYPE_NO_VOICE_ACTIVITY ? 1 : 0;
      if (nBytes === 0) {
        this.finalRange = 0;
        data[0] = genToc(this.mode, frameRate, currBandwidth, this.streamChannels);
        return 1;
      }
      // FIXME: How do we allocate the redundancy for CBR?
      if (sm.opusCanSwitch) {
        redundancyBytes = computeRedundancyBytes(maxDataBytes, this.bitrateBps, frameRate, this.streamChannels);
        redundancy = redundancyBytes !== 0 ? 1 : 0;
        celtToSilk = 0;
        this.silkBwSwitch = 1;
      }
    }
    {
      let endband = 21;
      switch (currBandwidth) {
        case OPUS_BANDWIDTH_NARROWBAND: endband = 13; break;
        case OPUS_BANDWIDTH_MEDIUMBAND:
        case OPUS_BANDWIDTH_WIDEBAND: endband = 17; break;
        case OPUS_BANDWIDTH_SUPERWIDEBAND: endband = 19; break;
        case OPUS_BANDWIDTH_FULLBAND: endband = 21; break;
        default: break;
      }
      celt.end = endband;
      celt.streamChannels = this.streamChannels;
      celt.bitrate = CELT_BITRATE_MAX;
    }
    if (this.mode !== MODE_SILK_ONLY) {
      // CELT_SET_PREDICTION(2) (no reduced dependency)
      celt.disablePf = 0;
      celt.forceIntra = 0;
    }
    const tmpPrefill = this.tmpPrefill;
    const N4C = C * (FS / 400);
    if (this.mode !== MODE_SILK_ONLY && this.mode !== this.prevMode && this.prevMode > 0) {
      const o = (ENCODER_BUFFER - totalBuffer - FS / 400) * C;
      tmpPrefill.set(delayBuffer.subarray(o, o + N4C));
    }
    if (C * (ENCODER_BUFFER - (frameSize + totalBuffer)) > 0) {
      delayBuffer.copyWithin(0, C * frameSize, C * frameSize + C * (ENCODER_BUFFER - frameSize - totalBuffer));
      delayBuffer.set(pcmBuf.subarray(0, (frameSize + totalBuffer) * C), C * (ENCODER_BUFFER - frameSize - totalBuffer));
    } else {
      const o = (frameSize + totalBuffer - ENCODER_BUFFER) * C;
      delayBuffer.set(pcmBuf.subarray(o, o + ENCODER_BUFFER * C), 0);
    }
    // gain_fade() and stereo_fade() need to be after the buffer copying
    // because we don't want any of this to affect the SILK part
    if (this.prevHBGain < 1 || HBGain < 1) gainFade(pcmBuf, 0, this.prevHBGain, HBGain, frameSize, C);
    this.prevHBGain = HBGain;
    if (this.mode !== MODE_HYBRID || this.streamChannels === 1) {
      if (equivRate > 32000) sm.stereoWidth_Q14 = 16384;
      else if (equivRate < 16000) sm.stereoWidth_Q14 = 0;
      else sm.stereoWidth_Q14 = 16384 - Math.trunc((2048 * (32000 - equivRate)) / (equivRate - 14000));
    }
    if (!this.energyMasking && C === 2) {
      // Apply stereo width reduction (at low bitrates)
      if (this.hybridStereoWidthQ14 < 1 << 14 || sm.stereoWidth_Q14 < 1 << 14) {
        const g1 = f(this.hybridStereoWidthQ14 * f(1 / 16384));
        const g2 = f(sm.stereoWidth_Q14 * f(1 / 16384));
        stereoFade(pcmBuf, g1, g2, frameSize);
        this.hybridStereoWidthQ14 = sm.stereoWidth_Q14;
      }
    }
    if (this.mode !== MODE_CELT_ONLY && enc.tell() + 17 + 20 * (this.mode === MODE_HYBRID ? 1 : 0) <= 8 * (maxDataBytes - 1)) {
      // For SILK mode, the redundancy is inferred from the length
      if (this.mode === MODE_HYBRID) enc.bitLogp(redundancy, 12);
      if (redundancy) {
        let maxRedundancy;
        enc.bitLogp(celtToSilk, 1);
        if (this.mode === MODE_HYBRID) {
          // Reserve the 8 bits needed for the redundancy length,
          // and at least a few bits for CELT if possible
          maxRedundancy = maxDataBytes - 1 - ((enc.tell() + 8 + 3 + 7) >> 3);
        } else {
          maxRedundancy = maxDataBytes - 1 - ((enc.tell() + 7) >> 3);
        }
        // Target the same bit-rate for redundancy as for the rest,
        // up to a max of 257 bytes
        redundancyBytes = Math.min(maxRedundancy, redundancyBytes);
        redundancyBytes = Math.min(257, Math.max(2, redundancyBytes));
        if (this.mode === MODE_HYBRID) enc.uint(redundancyBytes - 2, 256);
      }
    } else {
      redundancy = 0;
    }
    if (!redundancy) {
      this.silkBwSwitch = 0;
      redundancyBytes = 0;
    }
    const startBand = this.mode !== MODE_CELT_ONLY ? 17 : 0;
    let nbComprBytes;
    if (this.mode === MODE_SILK_ONLY) {
      ret = (enc.tell() + 7) >> 3;
      enc.done();
      nbComprBytes = ret;
    } else {
      nbComprBytes = maxDataBytes - 1 - redundancyBytes;
      enc.shrink(nbComprBytes);
    }
    if (this.mode === MODE_HYBRID) {
      celt.silkInfo.signalType = sm.signalType;
      celt.silkInfo.offset = sm.offset;
    }
    // 5 ms redundant frame for CELT->SILK
    if (redundancy && celtToSilk) {
      celt.start = 0;
      celt.vbr = 0;
      celt.bitrate = CELT_BITRATE_MAX;
      const err = celt.encodeWithEc(pcmBuf, FS / 200, null, redundancyBytes, payload.subarray(nbComprBytes));
      if (err < 0) throw new Error('internal encoder error');
      redundantRng = celt.rng >>> 0;
      celt.reset();
    }
    celt.start = startBand;
    data[0] = 0;
    if (this.mode !== MODE_SILK_ONLY) {
      celt.vbr = this.useVbr;
      if (this.mode === MODE_HYBRID) {
        if (this.useVbr) {
          // OPUS_SET_BITRATE refuses 500 bit/s or less (the bitrate then stays as it was).
          const b = this.bitrateBps - sm.bitRate;
          if (b > 500) celt.bitrate = Math.min(b, 750000 * celt.channels);
          celt.constrainedVbr = 0;
        }
      } else if (this.useVbr) {
        celt.vbr = 1;
        celt.constrainedVbr = this.vbrConstraint;
        celt.bitrate = Math.min(this.bitrateBps, 750000 * celt.channels);
      }
      if (this.mode !== this.prevMode && this.prevMode > 0) {
        celt.reset();
        // Prefilling
        celt.encodeWithEc(tmpPrefill, FS / 400, null, 2, this.dummy);
        // CELT_SET_PREDICTION(0)
        celt.disablePf = 1;
        celt.forceIntra = 1;
      }
      // If false, we already busted the budget and we'll end up with a "PLC frame"
      if (enc.tell() <= 8 * nbComprBytes) {
        ret = celt.encodeWithEc(pcmBuf, frameSize, enc, nbComprBytes);
        if (ret < 0) throw new Error('internal encoder error');
        // Put CELT->SILK redundancy data in the right place.
        if (redundancy && celtToSilk && this.mode === MODE_HYBRID && nbComprBytes !== ret) {
          payload.copyWithin(ret, nbComprBytes, nbComprBytes + redundancyBytes);
          nbComprBytes = ret + redundancyBytes;
        }
      }
      this.finalRange = celt.rng >>> 0;
    } else {
      this.finalRange = enc.rng >>> 0;
    }
    // 5 ms redundant frame for SILK->CELT
    if (redundancy && !celtToSilk) {
      const N2 = FS / 200;
      const N4 = FS / 400;
      celt.reset();
      celt.start = 0;
      celt.disablePf = 1;
      celt.forceIntra = 1;
      celt.vbr = 0;
      celt.bitrate = CELT_BITRATE_MAX;
      if (this.mode === MODE_HYBRID) {
        // Shrink packet to what the encoder actually used.
        nbComprBytes = ret;
        enc.shrink(nbComprBytes);
      }
      // NOTE: We could speed this up slightly (at the expense of code size) by just adding a function that prefills the buffer
      celt.encodeWithEc(pcmBuf, N4, null, 2, this.dummy, C * (frameSize - N2 - N4));
      const err = celt.encodeWithEc(pcmBuf, N2, null, redundancyBytes, payload.subarray(nbComprBytes), C * (frameSize - N2));
      if (err < 0) throw new Error('internal encoder error');
      redundantRng = celt.rng >>> 0;
    }
    data[0] |= genToc(this.mode, frameRate, currBandwidth, this.streamChannels);
    this.finalRange = (this.finalRange ^ redundantRng) >>> 0;
    if (toCelt) this.prevMode = MODE_CELT_ONLY;
    else this.prevMode = this.mode;
    this.prevChannels = this.streamChannels;
    this.prevFramesize = frameSize;
    this.first = 0;
    // In the unlikely case that the SILK encoder busted its target, tell
    // the decoder to call the PLC
    if (enc.tell() > (maxDataBytes - 1) * 8) {
      if (maxDataBytes < 2) throw new RangeError('buffer too small');
      data[1] = 0;
      ret = 1;
      this.finalRange = 0;
    } else if (this.mode === MODE_SILK_ONLY && !redundancy) {
      // When in LPC only mode it's perfectly
      // reasonable to strip off trailing zero bytes as
      // the required range decoder behavior is to
      // fill these in. This can't be done when the MDCT
      // modes are used because the decoder needs to know
      // the actual length for allocation purposes.
      while (ret > 2 && data[ret] === 0) ret--;
    }
    // Count ToC and redundancy
    ret += 1 + redundancyBytes;
    if (!this.useVbr) {
      packetPadAny(data, ret, origMaxDataBytes);
      ret = origMaxDataBytes;
    }
    return ret;
  }
}

/**
 * dc_reject: a 3 Hz high-pass (in place allowed).
 * @param {Float32Array} inp interleaved
 * @param {number} cutoffHz
 * @param {Float32Array} out
 * @param {Float32Array} hpMem
 * @param {number} len
 * @param {number} channels
 */
function dcReject(inp, cutoffHz, out, hpMem, len, channels) {
  const coef = f(f(f(6.3) * cutoffHz) / FS);
  const coef2 = f(1 - coef);
  if (channels === 2) {
    let m0 = hpMem[0];
    let m2 = hpMem[2];
    for (let i = 0; i < len; i++) {
      const x0 = inp[2 * i];
      const x1 = inp[2 * i + 1];
      const out0 = f(x0 - m0);
      const out1 = f(x1 - m2);
      m0 = f(f(f(coef * x0) + VERY_SMALL) + f(coef2 * m0));
      m2 = f(f(f(coef * x1) + VERY_SMALL) + f(coef2 * m2));
      out[2 * i] = out0;
      out[2 * i + 1] = out1;
    }
    hpMem[0] = m0;
    hpMem[2] = m2;
  } else {
    let m0 = hpMem[0];
    for (let i = 0; i < len; i++) {
      const x = inp[i];
      const y = f(x - m0);
      m0 = f(f(f(coef * x) + VERY_SMALL) + f(coef2 * m0));
      out[i] = y;
    }
    hpMem[0] = m0;
  }
}

/**
 * stereo_fade: narrow the stereo image from width g1 to g2 over the overlap
 * (stereo, in place).
 * @param {Float32Array} buf interleaved
 * @param {number} g1 @param {number} g2
 * @param {number} frameSize
 */
function stereoFade(buf, g1, g2, frameSize) {
  const overlap = 120;
  g1 = f(1 - g1);
  g2 = f(1 - g2);
  let i;
  for (i = 0; i < overlap; i++) {
    let w = WINDOW[i];
    w = f(w * w);
    const g = f(f(w * g2) + f(f(1 - w) * g1));
    let diff = f(0.5 * f(buf[2 * i] - buf[2 * i + 1]));
    diff = f(g * diff);
    buf[2 * i] = f(buf[2 * i] - diff);
    buf[2 * i + 1] = f(buf[2 * i + 1] + diff);
  }
  for (; i < frameSize; i++) {
    let diff = f(0.5 * f(buf[2 * i] - buf[2 * i + 1]));
    diff = f(g2 * diff);
    buf[2 * i] = f(buf[2 * i] - diff);
    buf[2 * i + 1] = f(buf[2 * i + 1] + diff);
  }
}
