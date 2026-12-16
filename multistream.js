// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Multistream Opus (RFC 7845 section 5.1.1): one Opus stream per coupled
// (stereo) or uncoupled (mono) stream, packed into one packet, the streams
// before the last in the self-delimiting framing of RFC 6716 appendix B.
// Ported from libopus 1.6.1 (src/opus_multistream.c,
// src/opus_multistream_decoder.c, src/opus_multistream_encoder.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2011 Xiph.Org Foundation
   Written by Jean-Marc Valin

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

// OpusMultistreamDecoder decodes any layout (up to 255 channels; a mapping
// entry of 255 is a silent channel) with one OpusDecoder per stream, as
// opus_multistream_decode_float() does. OpusMultistreamEncoder encodes 1 to
// 8 channels with one CELT-only OpusEncoder per stream: for mapping family
// 1 (the Vorbis channel order) with 3 or more channels it is libopus's
// surround encoder (opus_multistream_surround_encoder_create): the libopus
// stream layouts, the LFE stream, the surround masking analysis and the
// bitrate split between streams.
//
//   const enc = new OpusMultistreamEncoder({ channels: 6, family: 1, bitrate: 256000 });
//   const packet = enc.encode(channels); // six Float32Array of 960 samples
//   const dec = new OpusMultistreamDecoder({ channels: 6, streams: enc.streams, coupled: enc.coupled, mapping: enc.mapping });
//   const n = dec.decodeFloat(packet, packet.length, pcm, 5760); // interleaved

import { OpusDecoder, checkDecodeArgs } from './decoder.js';
import { OpusEncoder } from './encoder.js';
import {
  OPUS_BAD_ARG, OPUS_BANDWIDTH_FULLBAND, OPUS_BANDWIDTH_NARROWBAND, OPUS_BANDWIDTH_SUPERWIDEBAND,
  OPUS_BANDWIDTH_WIDEBAND, OPUS_BUFFER_TOO_SMALL, OPUS_INTERNAL_ERROR, OPUS_INVALID_PACKET, OPUS_OK, ParsedPacket,
  MODE_CELT_ONLY, Repacketizer, getNbSamples, parseImpl,
} from './packet.js';
import { bitrateToBits, bitsToBitrate, preemphasis } from './celt/celt_encoder.js';
import { computeBandEnergies } from './celt/bands_enc.js';
import { amp2Log2 } from './celt/quant_bands.js';
import { mdctForward } from './celt/mdct.js';
import { celtInnerProd } from './celt/pitch.js';
import { celtLog2 } from './celt/mathops.js';
import { MODE, PREEMPH, WINDOW } from './celt/tables.js';

const f = Math.fround;
const OPUS_AUTO = -1000;
const OPUS_BITRATE_MAX = -1;
const NB_BANDS = 21;
const OVERLAP = MODE.overlap;
/** Max size of one stream's packet in libopus (6 x 20 ms frames). */
const MS_FRAME_TMP = 6 * 1275 + 12;

/**
 * libopus's stream layouts for mapping family 1 (Vorbis channel order),
 * indexed by channel count - 1.
 * @type {readonly { streams: number, coupled: number, mapping: readonly number[] }[]}
 */
export const VORBIS_LAYOUTS = Object.freeze([
  { streams: 1, coupled: 0, mapping: [0] }, // 1: mono
  { streams: 1, coupled: 1, mapping: [0, 1] }, // 2: stereo
  { streams: 2, coupled: 1, mapping: [0, 2, 1] }, // 3: 1-d surround
  { streams: 2, coupled: 2, mapping: [0, 1, 2, 3] }, // 4: quadraphonic surround
  { streams: 3, coupled: 2, mapping: [0, 4, 1, 2, 3] }, // 5: 5-channel surround
  { streams: 4, coupled: 2, mapping: [0, 4, 1, 2, 3, 5] }, // 6: 5.1 surround
  { streams: 4, coupled: 3, mapping: [0, 4, 1, 2, 3, 5, 6] }, // 7: 6.1 surround
  { streams: 5, coupled: 3, mapping: [0, 6, 1, 2, 3, 4, 5, 7] }, // 8: 7.1 surround
].map((l) => Object.freeze({ ...l, mapping: Object.freeze(l.mapping) })));

/**
 * Check a layout as opus_multistream_decoder_init does; throws on a bad one.
 * @param {number} channels
 * @param {number} streams
 * @param {number} coupled
 * @param {ArrayLike<number>} mapping
 * @returns {Uint8Array} a copy of the mapping
 */
export function checkLayout(channels, streams, coupled, mapping) {
  for (const [k, v] of [['channels', channels], ['streams', streams], ['coupled', coupled]]) {
    if (!Number.isInteger(v)) throw new TypeError(`${k} must be an integer`);
  }
  if (channels > 255 || channels < 1 || coupled > streams || streams < 1 || coupled < 0 || streams > 255 - coupled) {
    throw new RangeError('bad multistream layout (channels 1-255, 1 <= streams <= 255 - coupled, 0 <= coupled <= streams)');
  }
  if (mapping === null || typeof mapping !== 'object' || mapping.length !== channels) {
    throw new TypeError(`mapping must hold ${channels} entries`);
  }
  const m = new Uint8Array(channels);
  const maxChannel = streams + coupled;
  for (let i = 0; i < channels; i++) {
    const v = mapping[i];
    if (!Number.isInteger(v) || v < 0 || v > 255 || (v >= maxChannel && v !== 255)) {
      throw new RangeError(`mapping[${i}] must be below ${maxChannel} or 255`);
    }
    m[i] = v;
  }
  return m;
}

/**
 * get_left_channel / get_right_channel / get_mono_channel: the next output
 * channel after prev (-1: the first) that takes the given coded channel.
 * @param {Uint8Array} mapping
 * @param {number} id stream_id * 2 (left), stream_id * 2 + 1 (right) or stream_id + coupled (mono)
 * @param {number} prev
 */
function nextChannel(mapping, id, prev) {
  for (let i = prev < 0 ? 0 : prev + 1; i < mapping.length; i++) if (mapping[i] === id) return i;
  return -1;
}

/**
 * The multistream decoder (opus_multistream_decode_float).
 */
export class OpusMultistreamDecoder {
  /**
   * @param {object} opts
   * @param {number} opts.channels output channels, 1 to 255
   * @param {number} opts.streams
   * @param {number} opts.coupled coupled (stereo) streams, the first ones
   * @param {ArrayLike<number>} opts.mapping for each output channel the coded channel it takes (255: silence)
   * @param {number} [opts.sampleRate] 48000 (default), 24000, 16000, 12000 or 8000
   */
  constructor(opts) {
    if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
    const fs = opts.sampleRate === undefined ? 48000 : opts.sampleRate;
    if (fs !== 48000 && fs !== 24000 && fs !== 16000 && fs !== 12000 && fs !== 8000) {
      throw new RangeError('sampleRate must be 48000, 24000, 16000, 12000 or 8000');
    }
    /** @readonly */
    this.mapping = checkLayout(opts.channels, opts.streams, opts.coupled, opts.mapping);
    /** @readonly */
    this.channels = opts.channels;
    /** @readonly */
    this.streams = opts.streams;
    /** @readonly */
    this.coupled = opts.coupled;
    /** @readonly */
    this.sampleRate = fs;
    /** @type {OpusDecoder[]} */
    this.decoders = [];
    for (let s = 0; s < this.streams; s++) this.decoders.push(new OpusDecoder(fs, s < this.coupled ? 2 : 1));
    this.maxFrame = ((fs / 25) | 0) * 3;
    this.buf = new Float32Array(2 * this.maxFrame);
    this.parsed = new ParsedPacket();
  }

  /** OPUS_RESET_STATE */
  reset() {
    for (const d of this.decoders) d.reset();
  }

  /**
   * OPUS_SET_GAIN: output gain in Q8 dB (-32768..32767), for every stream.
   * @param {number} value
   * @returns {number} OPUS_OK or OPUS_BAD_ARG
   */
  setGain(value) {
    for (const d of this.decoders) {
      const r = d.setGain(value);
      if (r !== OPUS_OK) return r;
    }
    return OPUS_OK;
  }

  /** OPUS_GET_FINAL_RANGE: the streams' final ranges XORed together. */
  get finalRange() {
    let r = 0;
    for (const d of this.decoders) r ^= d.finalRange;
    return r >>> 0;
  }

  /** OPUS_GET_LAST_PACKET_DURATION (first stream). */
  get lastPacketDuration() {
    return this.decoders[0].lastPacketDuration;
  }

  /**
   * opus_multistream_packet_validate: the samples per channel of a
   * multistream packet, or an error code.
   * @param {Uint8Array} data
   * @param {number} len
   */
  packetValidate(data, len) {
    const p = this.parsed;
    let samples = 0;
    let off = 0;
    for (let s = 0; s < this.streams; s++) {
      if (len <= 0) return OPUS_INVALID_PACKET;
      const sub = off === 0 ? data : data.subarray(off);
      const count = parseImpl(sub, len, s !== this.streams - 1, p);
      if (count < 0) return count;
      const tmp = getNbSamples(sub, p.packetOffset, this.sampleRate);
      if (s !== 0 && samples !== tmp) return OPUS_INVALID_PACKET;
      samples = tmp;
      off += p.packetOffset;
      len -= p.packetOffset;
    }
    return samples;
  }

  /**
   * Decode a multistream packet (or conceal a lost one: data null or len 0;
   * or recover it from in-band FEC: decodeFec 1) into pcm, interleaved, as
   * opus_multistream_decode_float() does. frameSize is the room in pcm, in
   * samples per channel. Returns the samples per channel decoded, or a
   * negative error code (OPUS_BAD_ARG, OPUS_BUFFER_TOO_SMALL,
   * OPUS_INVALID_PACKET, OPUS_INTERNAL_ERROR). Arguments of the wrong type
   * or size throw, as for OpusDecoder.decodeFloat (pcm must hold
   * channels * frameSize samples, frameSize limited to 120 ms).
   * @param {Uint8Array | null} data
   * @param {number} len
   * @param {Float32Array} pcm channels * frameSize samples
   * @param {number} frameSize
   * @param {number | boolean} [decodeFec]
   * @returns {number}
   */
  decodeFloat(data, len, pcm, frameSize, decodeFec = 0) {
    decodeFec = checkDecodeArgs(data, len, pcm, frameSize > 0 ? Math.min(frameSize, this.maxFrame) : frameSize, decodeFec, this.channels);
    if (!(frameSize > 0)) return OPUS_BAD_ARG;
    // Limit frame_size to avoid excessive stack allocations.
    frameSize = Math.min(frameSize, this.maxFrame);
    if (pcm.length < frameSize * this.channels) return OPUS_BAD_ARG;
    const doPlc = len === 0 || data === null;
    if (len < 0) return OPUS_BAD_ARG;
    if (!doPlc && len < 2 * this.streams - 1) return OPUS_INVALID_PACKET;
    if (!doPlc) {
      const ret = this.packetValidate(/** @type {Uint8Array} */ (data), len);
      if (ret < 0) return ret;
      if (ret > frameSize) return OPUS_BUFFER_TOO_SMALL;
    }
    const nbCh = this.channels;
    const mapping = this.mapping;
    const buf = this.buf;
    let off = 0;
    for (let s = 0; s < this.streams; s++) {
      const dec = this.decoders[s];
      if (!doPlc && len <= 0) return OPUS_INTERNAL_ERROR;
      dec.packetOffset = 0;
      const sub = doPlc ? null : off === 0 ? data : /** @type {Uint8Array} */ (data).subarray(off);
      const ret = dec.decodeNative(sub, doPlc ? 0 : len, buf, frameSize, decodeFec, s !== this.streams - 1);
      if (!doPlc) {
        off += dec.packetOffset;
        len -= dec.packetOffset;
      }
      if (ret <= 0) return ret;
      frameSize = ret;
      if (s < this.coupled) {
        // Copy "left" and "right" audio to the channel(s) where they belong
        for (let side = 0; side < 2; side++) {
          let chan = -1;
          while ((chan = nextChannel(mapping, 2 * s + side, chan)) !== -1) {
            for (let i = 0; i < frameSize; i++) pcm[i * nbCh + chan] = buf[2 * i + side];
          }
        }
      } else {
        let chan = -1;
        while ((chan = nextChannel(mapping, s + this.coupled, chan)) !== -1) {
          for (let i = 0; i < frameSize; i++) pcm[i * nbCh + chan] = buf[i];
        }
      }
    }
    // Handle muted channels
    for (let c = 0; c < nbCh; c++) {
      if (mapping[c] === 255) for (let i = 0; i < frameSize; i++) pcm[i * nbCh + c] = 0;
    }
    return frameSize;
  }
}

// --- encoder -------------------------------------------------------------------

/**
 * channel_pos: position in the mix (0: don't mix, 1: left, 2: centre, 3: right).
 * @param {number} channels
 * @returns {Int32Array}
 */
function channelPos(channels) {
  const pos = new Int32Array(8);
  if (channels === 4) pos.set([1, 3, 1, 3]);
  else if (channels === 3 || channels === 5 || channels === 6) pos.set([1, 2, 3, 1, 3, 0]);
  else if (channels === 7) pos.set([1, 2, 3, 1, 3, 2, 0]);
  else if (channels === 8) pos.set([1, 2, 3, 1, 3, 1, 3, 0]);
  return pos;
}

const DIFF_TABLE = new Float32Array([0.5, 0.2924813, 0.1609640, 0.0849625, 0.0437314, 0.0221971, 0.0111839, 0.0056136, 0.0028123, 0, 0, 0, 0, 0, 0, 0, 0]);

/**
 * logSum: a rough approximation of log2(2^a + 2^b).
 * @param {number} a @param {number} b
 */
function logSum(a, b) {
  let max;
  let diff;
  if (a > b) {
    max = a;
    diff = f(a - b);
  } else {
    max = b;
    diff = f(b - a);
  }
  if (!(diff < 8)) return max; // inverted to catch NaNs
  const low = Math.floor(f(2 * diff));
  const frac = f(f(2 * diff) - low);
  return f(f(max + DIFF_TABLE[low]) + f(frac * f(DIFF_TABLE[low + 1] - DIFF_TABLE[low])));
}

/**
 * The multistream encoder.
 */
export class OpusMultistreamEncoder {
  /**
   * Either a channel mapping family (libopus's opus_multistream_surround_encoder_create):
   * 0 (1 or 2 channels), 1 (1 to 8 channels, Vorbis order; 3 and more: the
   * surround encoder) or 255 (1 to 8 independent mono streams); or an
   * explicit layout (streams, coupled, mapping) as for
   * opus_multistream_encoder_create.
   * @param {object} opts
   * @param {number} opts.channels 1 to 8
   * @param {0 | 1 | 255} [opts.family] the mapping family (default 1), when no layout is given
   * @param {number} [opts.streams]
   * @param {number} [opts.coupled]
   * @param {ArrayLike<number>} [opts.mapping]
   * @param {number | 'auto' | 'max'} [opts.bitrate] total, bit/s (default 'auto'); clamped to [500, 750000] per channel
   * @param {number} [opts.frameMs] 2.5, 5, 10, 20, 40 or 60; 40 and 60 not with mode 'celt' (default 20)
   * @param {boolean | 'constrained'} [opts.vbr] as for OpusEncoder (default 'constrained')
   * @param {'auto' | 'silk' | 'hybrid' | 'celt'} [opts.mode] as for OpusEncoder (default 'auto'); the
   *   coupled streams of the surround encoder are always stereo CELT, as in libopus
   */
  constructor(opts) {
    if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
    const channels = opts.channels;
    if (!Number.isInteger(channels) || channels < 1 || channels > 8) throw new RangeError('channels must be 1 to 8');
    let streams;
    let coupled;
    /** @type {ArrayLike<number>} */
    let mapping;
    let lfeStream = -1;
    let surround = false;
    let family = -1;
    if (opts.mapping !== undefined || opts.streams !== undefined || opts.coupled !== undefined) {
      if (opts.family !== undefined) throw new TypeError('give either family or streams, coupled and mapping');
      streams = /** @type {number} */ (opts.streams);
      coupled = /** @type {number} */ (opts.coupled);
      mapping = /** @type {ArrayLike<number>} */ (opts.mapping);
    } else {
      family = opts.family === undefined ? 1 : opts.family;
      if (family === 0) {
        if (channels > 2) throw new RangeError('mapping family 0 is for 1 or 2 channels');
        streams = 1;
        coupled = channels - 1;
        mapping = channels === 1 ? [0] : [0, 1];
      } else if (family === 1) {
        const l = VORBIS_LAYOUTS[channels - 1];
        streams = l.streams;
        coupled = l.coupled;
        mapping = l.mapping;
        if (channels >= 6) lfeStream = streams - 1;
        surround = channels > 2;
      } else if (family === 255) {
        streams = channels;
        coupled = 0;
        mapping = Array.from({ length: channels }, (_, i) => i);
      } else {
        throw new RangeError('family must be 0, 1 or 255');
      }
    }
    const m = checkLayout(channels, streams, coupled, mapping);
    if (streams + coupled > channels) throw new RangeError('more coded channels than input channels');
    // validate_encoder_layout: every coded channel must come from an input channel
    for (let s = 0; s < streams; s++) {
      if (s < coupled) {
        if (nextChannel(m, 2 * s, -1) === -1 || nextChannel(m, 2 * s + 1, -1) === -1) throw new RangeError(`stream ${s} has no left or right input channel`);
      } else if (nextChannel(m, s + coupled, -1) === -1) {
        throw new RangeError(`stream ${s} has no input channel`);
      }
    }
    const frameMs = opts.frameMs === undefined ? 20 : opts.frameMs;
    /** @readonly */
    this.channels = channels;
    /** @readonly mapping family (-1: an explicit layout) */
    this.family = family;
    /** @readonly */
    this.streams = streams;
    /** @readonly */
    this.coupled = coupled;
    /** @readonly */
    this.mapping = m;
    /** @readonly the LFE stream, or -1 */
    this.lfeStream = lfeStream;
    /** @readonly true for libopus's surround encoder (family 1, 3 or more channels) */
    this.surround = surround;
    /** @type {OpusEncoder[]} */
    this.encoders = [];
    for (let s = 0; s < streams; s++) {
      const e = new OpusEncoder({ channels: s < coupled ? 2 : 1, frameMs, vbr: opts.vbr, mode: opts.mode });
      if (s === lfeStream) e.lfe = 1;
      this.encoders.push(e);
    }
    /** @readonly samples per channel per packet */
    this.frameSize = this.encoders[0].frameSize;
    /** @readonly 1 for mode 'celt' (libopus's restricted CELT application) */
    this.restrictedCelt = this.encoders[0].restrictedCelt;
    /** @readonly samples of encoder delay */
    this.lookahead = this.encoders[0].lookahead;
    this.useVbr = this.encoders[0].useVbr;
    this.bitrate = this.parseBitrate(opts.bitrate);
    const n = this.frameSize;
    this.maxDataBytes = (1277 * 6 + 2) * streams;
    this.out = new Uint8Array(this.maxDataBytes);
    this.tmp = new Uint8Array(MS_FRAME_TMP);
    this.buf = new Float32Array(2 * n);
    this.rates = new Int32Array(streams);
    this.rp = new Repacketizer();
    // Surround analysis state and scratch
    this.windowMem = new Float32Array(channels * OVERLAP);
    this.preemphMem = new Float32Array(channels);
    this.bandSMR = new Float32Array(NB_BANDS * channels);
    this.masks = this.encoders.map(() => new Float32Array(2 * NB_BANDS));
    this.anIn = new Float32Array(n + OVERLAP);
    this.anFreq = new Float32Array(n);
    this.anE = new Float32Array(NB_BANDS);
    this.anTmpE = new Float32Array(NB_BANDS);
    this.anLogE = new Float32Array(NB_BANDS);
    this.maskLogE = new Float32Array(3 * NB_BANDS);
    this.pos = channelPos(channels);
    this.reset();
  }

  /**
   * As OPUS_SET_BITRATE on a multistream encoder.
   * @param {unknown} v
   */
  parseBitrate(v) {
    if (v === undefined || v === 'auto') return OPUS_AUTO;
    if (v === 'max') return OPUS_BITRATE_MAX;
    if (typeof v !== 'number' || !Number.isInteger(v)) throw new TypeError('bitrate must be an integer (bit/s), "auto" or "max"');
    if (v <= 0) throw new RangeError('bitrate must be positive');
    return Math.min(750000 * this.channels, Math.max(500 * this.channels, v));
  }

  /**
   * Change the total bitrate (as OPUS_SET_BITRATE).
   * @param {number | 'auto' | 'max'} bitrate
   */
  setBitrate(bitrate) {
    this.bitrate = this.parseBitrate(bitrate);
  }

  /** Start a new stream (OPUS_RESET_STATE). */
  reset() {
    for (const e of this.encoders) e.reset();
    this.windowMem.fill(0);
    this.preemphMem.fill(0);
    /** the streams' final ranges XORed together, for the last packet */
    this.finalRange = 0;
  }

  /**
   * surround_analysis: the per-band signal-to-mask ratio of every channel,
   * into this.bandSMR.
   * @param {Float32Array[]} input
   */
  surroundAnalysis(input) {
    const channels = this.channels;
    const frameSize = this.frameSize;
    let LM;
    for (LM = 0; LM < MODE.maxLM; LM++) if (MODE.shortMdctSize << LM === frameSize) break;
    const inp = this.anIn;
    const freq = this.anFreq;
    const bandE = this.anE;
    const logE = this.anLogE;
    const bandLogE = this.bandSMR;
    const maskLogE = this.maskLogE;
    const pos = this.pos;
    maskLogE.fill(-28);
    for (let c = 0; c < channels; c++) {
      inp.set(this.windowMem.subarray(c * OVERLAP, (c + 1) * OVERLAP), 0);
      preemphasis(input[c], 0, inp, OVERLAP, frameSize, 1, PREEMPH[0], this.preemphMem, c, 0);
      {
        const sum = celtInnerProd(inp, 0, inp, 0, frameSize + OVERLAP);
        // This should filter out both NaNs and ridiculous signals that could
        // cause NaNs further down.
        if (!(sum < f(1e18))) {
          inp.fill(0);
          this.preemphMem[c] = 0;
        }
      }
      // One MDCT per 20 ms (or shorter) frame; if we have multiple frames,
      // take the max energy.
      const freqSize = MODE.shortMdctSize << LM;
      const nbFrames = frameSize / freqSize;
      bandE.fill(0);
      const tmpE = this.anTmpE;
      for (let frame = 0; frame < nbFrames; frame++) {
        mdctForward(inp, freqSize * frame, freq, 0, WINDOW, OVERLAP, MODE.maxLM - LM, 1);
        computeBandEnergies(freq, tmpE, NB_BANDS, 1, LM);
        for (let i = 0; i < NB_BANDS; i++) bandE[i] = bandE[i] > tmpE[i] ? bandE[i] : tmpE[i];
      }
      amp2Log2(NB_BANDS, NB_BANDS, bandE, logE, 1);
      const o = NB_BANDS * c;
      for (let i = 0; i < NB_BANDS; i++) bandLogE[o + i] = logE[i];
      // Apply spreading function with -6 dB/band going up and -12 dB/band going down.
      for (let i = 1; i < NB_BANDS; i++) {
        const v = f(bandLogE[o + i - 1] - 1);
        bandLogE[o + i] = bandLogE[o + i] > v ? bandLogE[o + i] : v;
      }
      for (let i = 19; i >= 0; i--) {
        const v = f(bandLogE[o + i + 1] - 2);
        bandLogE[o + i] = bandLogE[o + i] > v ? bandLogE[o + i] : v;
      }
      if (pos[c] === 1) {
        for (let i = 0; i < NB_BANDS; i++) maskLogE[i] = logSum(maskLogE[i], bandLogE[o + i]);
      } else if (pos[c] === 3) {
        for (let i = 0; i < NB_BANDS; i++) maskLogE[2 * NB_BANDS + i] = logSum(maskLogE[2 * NB_BANDS + i], bandLogE[o + i]);
      } else if (pos[c] === 2) {
        for (let i = 0; i < NB_BANDS; i++) {
          maskLogE[i] = logSum(maskLogE[i], f(bandLogE[o + i] - f(0.5)));
          maskLogE[2 * NB_BANDS + i] = logSum(maskLogE[2 * NB_BANDS + i], f(bandLogE[o + i] - f(0.5)));
        }
      }
      this.windowMem.set(inp.subarray(frameSize, frameSize + OVERLAP), c * OVERLAP);
    }
    for (let i = 0; i < NB_BANDS; i++) {
      const a = maskLogE[i];
      const b = maskLogE[2 * NB_BANDS + i];
      maskLogE[NB_BANDS + i] = a < b ? a : b;
    }
    const channelOffset = f(0.5 * celtLog2(f(2 / (channels - 1))));
    for (let i = 0; i < 3 * NB_BANDS; i++) maskLogE[i] = f(maskLogE[i] + channelOffset);
    for (let c = 0; c < channels; c++) {
      const o = NB_BANDS * c;
      if (pos[c] !== 0) {
        const mo = (pos[c] - 1) * NB_BANDS;
        for (let i = 0; i < NB_BANDS; i++) bandLogE[o + i] = f(bandLogE[o + i] - maskLogE[mo + i]);
      } else {
        for (let i = 0; i < NB_BANDS; i++) bandLogE[o + i] = 0;
      }
    }
  }

  /**
   * surround_rate_allocation (rate_allocation): the bitrate of every
   * stream, into this.rates; returns their sum.
   */
  rateAllocation() {
    const Fs = 48000;
    const frameSize = this.frameSize;
    const rate = this.rates;
    const nbLfe = this.lfeStream !== -1 ? 1 : 0;
    const nbCoupled = this.coupled;
    const nbUncoupled = this.streams - nbCoupled - nbLfe;
    const nbNormal = 2 * nbCoupled + nbUncoupled;
    // Give each non-LFE channel enough bits per channel for coding band energy.
    const channelOffset = 40 * Math.max(50, Math.trunc(Fs / frameSize));
    let bitrate;
    if (this.bitrate === OPUS_AUTO) bitrate = nbNormal * (channelOffset + Fs + 10000) + 8000 * nbLfe;
    else if (this.bitrate === OPUS_BITRATE_MAX) bitrate = nbNormal * 750000 + nbLfe * 128000;
    else bitrate = this.bitrate;
    // Give LFE some basic stream_channel allocation but never exceed 1/20 of the
    // total rate for the non-energy part to avoid problems at really low rate.
    const lfeOffset = Math.min(Math.trunc(bitrate / 20), 3000) + 15 * Math.max(50, Math.trunc(Fs / frameSize));
    // We give each stream (coupled or uncoupled) a starting bitrate.
    // This models the main saving of coupled channels over uncoupled.
    let streamOffset = Math.trunc(Math.trunc((bitrate - channelOffset * nbNormal - lfeOffset * nbLfe) / nbNormal) / 2);
    streamOffset = Math.max(0, Math.min(20000, streamOffset));
    // Coupled streams get twice the mono rate after the offset is allocated.
    const coupledRatio = 512;
    // Should depend on the bitrate, for now we assume LFE gets 1/8 the bits of mono
    const lfeRatio = 32;
    const total = (nbUncoupled << 8) + coupledRatio * nbCoupled + nbLfe * lfeRatio;
    // 256 * (opus_int64)(...) / total: exact in doubles at these magnitudes
    const channelRate = Math.trunc((256 * (bitrate - lfeOffset * nbLfe - streamOffset * (nbCoupled + nbUncoupled) - channelOffset * nbNormal)) / total);
    let sum = 0;
    for (let i = 0; i < this.streams; i++) {
      let r;
      if (i < nbCoupled) r = 2 * channelOffset + Math.max(0, streamOffset + ((channelRate * coupledRatio) >> 8));
      else if (i !== this.lfeStream) r = channelOffset + Math.max(0, streamOffset + channelRate);
      else r = Math.max(0, lfeOffset + ((channelRate * lfeRatio) >> 8));
      r = Math.max(r, 500);
      rate[i] = r;
      sum += r;
    }
    return sum;
  }

  /**
   * Encode one frame.
   * @param {Float32Array[]} input one Float32Array of frameSize samples per channel, 48 kHz
   * @returns {Uint8Array} one multistream packet (a new array)
   */
  encode(input) {
    const len = this.encodeInto(input, this.out);
    return this.out.slice(0, len);
  }

  /**
   * Encode one frame into out (opus_multistream_encode_float with
   * max_data_bytes = out.length, at most (1277 * 6 + 2) * streams).
   * @param {Float32Array[]} input as for encode()
   * @param {Uint8Array} out
   * @returns {number} the packet length
   */
  encodeInto(input, out) {
    const C = this.channels;
    const n = this.frameSize;
    if (!Array.isArray(input) || input.length !== C) throw new TypeError(`input must be an array of ${C} Float32Array`);
    for (let c = 0; c < C; c++) {
      const ch = input[c];
      if (!(ch instanceof Float32Array)) throw new TypeError('each channel must be a Float32Array');
      if (ch.length !== n) throw new RangeError(`each channel must hold ${n} samples`);
    }
    if (!(out instanceof Uint8Array)) throw new TypeError('out must be a Uint8Array');
    const Fs = 48000;
    const nbStreams = this.streams;
    let maxDataBytes = Math.min(out.length, this.maxDataBytes);
    // Smallest packet the encoder can produce.
    const smallestPacket = nbStreams * 2 - 1;
    if (maxDataBytes < smallestPacket) throw new RangeError(`out must hold at least ${smallestPacket} bytes`);
    if (this.surround) this.surroundAnalysis(input);
    // Compute bitrate allocation between streams (this could be a lot better)
    const rateSum = this.rateAllocation();
    const vbr = this.useVbr;
    if (!vbr) {
      if (this.bitrate === OPUS_AUTO) {
        maxDataBytes = Math.min(maxDataBytes, (bitrateToBits(rateSum, Fs, n) + 4) >> 3);
      } else if (this.bitrate !== OPUS_BITRATE_MAX) {
        maxDataBytes = Math.min(maxDataBytes, Math.max(smallestPacket, (bitrateToBits(this.bitrate, Fs, n) + 4) >> 3));
      }
    }
    for (let s = 0; s < nbStreams; s++) {
      const enc = this.encoders[s];
      enc.setBitrate(this.rates[s]);
      if (this.surround) {
        let equivRate = this.bitrate;
        if (n * 50 < Fs) equivRate -= 60 * (Math.trunc(Fs / n) - 50) * C;
        if (equivRate > 10000 * C) enc.userBandwidth = OPUS_BANDWIDTH_FULLBAND;
        else if (equivRate > 7000 * C) enc.userBandwidth = OPUS_BANDWIDTH_SUPERWIDEBAND;
        else if (equivRate > 5000 * C) enc.userBandwidth = OPUS_BANDWIDTH_WIDEBAND;
        else enc.userBandwidth = OPUS_BANDWIDTH_NARROWBAND;
        // To preserve the spatial image, force stereo CELT on coupled streams
        // (in mode 'celt' they always are).
        if (s < this.coupled && !this.restrictedCelt) {
          enc.userForcedMode = MODE_CELT_ONLY;
          enc.forceChannels = 2;
        }
      }
    }
    const buf = this.buf;
    const map = this.mapping;
    const rp = this.rp;
    let totSize = 0;
    let range = 0;
    for (let s = 0; s < nbStreams; s++) {
      const enc = this.encoders[s];
      rp.init();
      if (s < this.coupled) {
        const left = nextChannel(map, 2 * s, -1);
        const right = nextChannel(map, 2 * s + 1, -1);
        const l = input[left];
        const r = input[right];
        for (let i = 0; i < n; i++) {
          buf[2 * i] = l[i];
          buf[2 * i + 1] = r[i];
        }
        if (this.surround) {
          const mask = this.masks[s];
          for (let i = 0; i < NB_BANDS; i++) {
            mask[i] = this.bandSMR[NB_BANDS * left + i];
            mask[NB_BANDS + i] = this.bandSMR[NB_BANDS * right + i];
          }
        }
      } else {
        const chan = nextChannel(map, s + this.coupled, -1);
        buf.set(input[chan].subarray(0, n));
        if (this.surround) {
          const mask = this.masks[s];
          for (let i = 0; i < NB_BANDS; i++) mask[i] = this.bandSMR[NB_BANDS * chan + i];
        }
      }
      if (this.surround) enc.setEnergyMask(this.masks[s]);
      // number of bytes left (+Toc)
      let currMax = maxDataBytes - totSize;
      // Reserve one byte for the last stream and two for the others
      currMax -= Math.max(0, 2 * (nbStreams - s - 1) - 1);
      currMax = Math.min(currMax, MS_FRAME_TMP);
      // Repacketizer will add one or two bytes for self-delimited frames
      if (s !== nbStreams - 1) currMax -= currMax > 253 ? 2 : 1;
      if (!vbr && s === nbStreams - 1) {
        const b = bitsToBitrate(currMax * 8, Fs, n);
        if (b > 0) enc.setBitrate(b);
      }
      if (currMax <= 0) throw new RangeError('out is too small');
      let len = enc.encodeNative(buf, this.tmp, currMax);
      range ^= enc.finalRange;
      // The repacketizer adds the self-delimiting lengths.
      if (rp.cat(this.tmp, len) !== OPUS_OK) throw new Error('internal encoder error');
      const dst = totSize === 0 ? out : out.subarray(totSize);
      len = rp.outRangeImpl(0, rp.getNbFrames(), dst, maxDataBytes - totSize, s !== nbStreams - 1, !vbr && s === nbStreams - 1, [], 0);
      if (len < 0) throw new Error(`internal encoder error (${len})`);
      totSize += len;
    }
    this.finalRange = range >>> 0;
    return totSize;
  }
}
