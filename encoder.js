// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The Opus encoder, CELT-only: framing, rate control and the input stage.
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

// The Opus encoder for CELT-only streams (application "restricted CELT" in
// libopus 1.6): 48 kHz input, mono or stereo, fullband, one frame of 2.5, 5,
// 10 or 20 ms per packet (TOC framing code 0), CBR, VBR or constrained VBR.
// The input stage (DC rejection, the NaN/overload guard, the stereo width
// reduction at low rates) and the rate control follow opus_encode_native();
// the frame itself is the CELT encoder's. No tonality analysis is run (the
// reference encoder is compared with its analysis off). SILK and hybrid
// encoding, DTX and FEC are not part of this encoder. multistream.js runs
// one of these per stream, and sets the stream's bandwidth, its LFE flag and
// the surround masking as libopus's multistream encoder does.
//
//   const enc = new OpusEncoder({ channels: 2, bitrate: 96000, frameMs: 20, vbr: 'constrained' });
//   const packet = enc.encode([left, right]); // Float32Array of 960 samples each

import { EcEnc } from './core/entenc.js';
import { CeltEncoder, CELT_BITRATE_MAX, bitrateToBits, bitsToBitrate } from './celt/celt_encoder.js';
import { celtInnerProd } from './celt/pitch.js';
import { WINDOW } from './celt/tables.js';
import {
  OPUS_BANDWIDTH_FULLBAND, OPUS_BANDWIDTH_MEDIUMBAND, OPUS_BANDWIDTH_NARROWBAND, OPUS_BANDWIDTH_SUPERWIDEBAND,
  OPUS_BANDWIDTH_WIDEBAND,
} from './packet.js';

const f = Math.fround;
const FS = 48000;
const OPUS_AUTO = -1000;
const OPUS_BITRATE_MAX = -1;
const MODE_SILK_ONLY = 1000;
const MODE_HYBRID = 1001;
const MODE_CELT_ONLY = 1002;
const MAX_PACKET = 1276;
const VERY_SMALL = f(1e-30);
const COMPLEXITY = 10;
const FRAME_MS = new Map([[2.5, 120], [5, 240], [10, 480], [20, 960]]);

/**
 * gen_toc (CELT-only and hybrid TOC bytes).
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
  if (mode === MODE_CELT_ONLY) {
    // CELT complexity 0-4 doesn't have the pitch filter, which costs
    // about 10%.
    if (complexity < 5) equiv = Math.trunc((equiv * 9) / 10);
  }
  return equiv;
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
 * The Opus encoder (CELT-only).
 */
export class OpusEncoder {
  /**
   * @param {object} [opts]
   * @param {number} [opts.channels] 1 or 2 (default 2)
   * @param {number | 'auto' | 'max'} [opts.bitrate] bit/s (default 'auto', as libopus: 60 * Fs / frame size + Fs * channels);
   *   clamped to [500, 750000 * channels] as libopus does
   * @param {number} [opts.frameMs] 2.5, 5, 10 or 20 (default 20)
   * @param {boolean | 'constrained'} [opts.vbr] true: VBR, 'constrained': constrained VBR (the libopus default), false: CBR
   */
  constructor(opts = {}) {
    if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
    const channels = opts.channels === undefined ? 2 : opts.channels;
    if (channels !== 1 && channels !== 2) throw new RangeError('channels must be 1 or 2');
    const frameMs = opts.frameMs === undefined ? 20 : opts.frameMs;
    const frameSize = FRAME_MS.get(/** @type {number} */ (frameMs));
    if (frameSize === undefined) throw new RangeError('frameMs must be 2.5, 5, 10 or 20');
    const vbr = opts.vbr === undefined ? 'constrained' : opts.vbr;
    if (vbr !== true && vbr !== false && vbr !== 'constrained') throw new TypeError('vbr must be true, false or "constrained"');
    /** @readonly */
    this.channels = channels;
    /** @readonly samples per channel per packet */
    this.frameSize = frameSize;
    /** @readonly samples of encoder delay (decoders skip this many at the start) */
    this.lookahead = FS / 400;
    this.useVbr = vbr !== false ? 1 : 0;
    this.vbrConstraint = vbr === 'constrained' ? 1 : 0;
    this.userBitrate = parseBitrate(opts.bitrate, channels);
    /** OPUS_SET_BANDWIDTH (set by multistream.js; fullband otherwise). */
    this.userBandwidth = OPUS_BANDWIDTH_FULLBAND;
    /** OPUS_SET_LFE (set by multistream.js). */
    this.lfe = 0;
    this.celt = new CeltEncoder(channels);
    this.celt.complexity = COMPLEXITY;
    this.ec = new EcEnc(new Uint8Array(0), 0);
    this.data = new Uint8Array(MAX_PACKET);
    this.pcm = new Float32Array(channels * frameSize);
    this.hpMem = new Float32Array(4);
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
   * @param {Uint8Array} out at least 1276 bytes
   * @returns {number} the packet length
   */
  encodeInto(input, out) {
    if (!(out instanceof Uint8Array) || out.length < MAX_PACKET) throw new TypeError('out must be a Uint8Array of at least 1276 bytes');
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
  }

  /**
   * opus_encode_native for one CELT-only frame.
   * @param {Float32Array} pcm interleaved (overwritten)
   * @param {Uint8Array} data at least min(outDataBytes, 1276) bytes
   * @param {number} [outDataBytes] the most bytes the packet may take (libopus's out_data_bytes)
   */
  encodeNative(pcm, data, outDataBytes = MAX_PACKET) {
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
