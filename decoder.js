// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The Opus decoder (CELT-only at this stage).
// Ported from libopus 1.6.1 (src/opus_decoder.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2010 Xiph.Org Foundation, Skype Limited
   Copyright (c) 2024 Arm Limited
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

// The Opus decoder (OpusDecoder): splits a packet into frames and decodes
// them, or conceals a lost packet. This stage decodes CELT-only packets; a
// SILK-only or hybrid packet returns OPUS_UNIMPLEMENTED and leaves the
// decoder state untouched (the SILK decoder comes in a later stage).
//
// Output is float PCM, interleaved, as opus_decode_float() gives it
// (nominal range -1..1, not clipped).

import { EcDec } from './core/entdec.js';
import {
  MODE_CELT_ONLY, MODE_SILK_ONLY, OPUS_BAD_ARG, OPUS_BANDWIDTH_FULLBAND, OPUS_BANDWIDTH_MEDIUMBAND,
  OPUS_BANDWIDTH_NARROWBAND, OPUS_BANDWIDTH_SUPERWIDEBAND, OPUS_BANDWIDTH_WIDEBAND, OPUS_BUFFER_TOO_SMALL,
  ParsedPacket, getBandwidth, getMode, getNbChannels, getNbSamples, getSamplesPerFrame, parseImpl,
} from './packet.js';
import { CeltDecoder } from './celt/celt_decoder.js';

/** Error code of libopus for a feature not built in. */
export const OPUS_UNIMPLEMENTED = -5;

export class OpusDecoder {
  /**
   * opus_decoder_init
   * @param {number} fs 48000, 24000, 16000, 12000 or 8000
   * @param {number} channels 1 or 2
   */
  constructor(fs, channels) {
    if ((fs !== 48000 && fs !== 24000 && fs !== 16000 && fs !== 12000 && fs !== 8000) ||
      (channels !== 1 && channels !== 2)) {
      throw new RangeError('OpusDecoder: bad sample rate or channel count');
    }
    this.fs = fs;
    this.channels = channels;
    this.celt = new CeltDecoder(fs, channels);
    this.parsed = new ParsedPacket();
    this.frame = new Uint8Array(1275);
    this.ec = new EcDec(this.frame, 0);
    this.streamChannels = channels;
    this.bandwidth = 0;
    this.mode = 0;
    this.prevMode = 0;
    this.frameSize = fs / 400;
    this.lastPacketDuration = 0;
    this.rangeFinal = 0;
  }

  /** OPUS_RESET_STATE */
  reset() {
    this.bandwidth = 0;
    this.mode = 0;
    this.prevMode = 0;
    this.lastPacketDuration = 0;
    this.rangeFinal = 0;
    this.celt.reset();
    this.streamChannels = this.channels;
    this.frameSize = this.fs / 400;
  }

  /** OPUS_GET_FINAL_RANGE: the range coder state after the last packet. */
  get finalRange() {
    return this.rangeFinal;
  }

  /**
   * opus_decoder_get_nb_samples
   * @param {Uint8Array} packet
   * @param {number} len
   */
  getNbSamples(packet, len) {
    return getNbSamples(packet, len, this.fs);
  }

  /**
   * opus_decode_frame: one frame of a packet (CELT-only), or concealment
   * when data is null or len <= 1.
   * @param {Uint8Array | null} data
   * @param {number} off offset of the frame in data
   * @param {number} len
   * @param {Float32Array} pcm
   * @param {number} po
   * @param {number} frameSize
   * @param {number} decodeFec
   * @returns {number}
   */
  decodeFrame(data, off, len, pcm, po, frameSize, decodeFec) {
    const celt = this.celt;
    const F20 = (this.fs / 50) | 0;
    const F10 = F20 >> 1;
    const F5 = F10 >> 1;
    const F2_5 = F5 >> 1;
    if (frameSize < F2_5) return OPUS_BUFFER_TOO_SMALL;
    // Limit frame_size to avoid excessive stack allocations.
    frameSize = Math.min(frameSize, ((this.fs / 25) | 0) * 3);
    // Payloads of 1 (2 including ToC) or 0 trigger the PLC/DTX
    if (len <= 1) {
      data = null;
      // In that case, don't conceal more than what the ToC says
      frameSize = Math.min(frameSize, this.frameSize);
    }
    let audiosize, mode, bandwidth;
    /** @type {Uint8Array | null} */
    let frame = null;
    if (data !== null) {
      audiosize = this.frameSize;
      mode = this.mode;
      bandwidth = this.bandwidth;
      frame = this.frame;
      for (let k = 0; k < len; k++) frame[k] = data[off + k];
      this.ec.init(frame, len);
    } else {
      audiosize = frameSize;
      mode = this.prevMode;
      bandwidth = 0;
      if (mode === 0) {
        // If we haven't got any packet yet, all we can do is return zeros
        pcm.fill(0, po, po + audiosize * this.channels);
        return audiosize;
      }
      // Avoids trying to run the PLC on sizes other than 2.5 (CELT), 5 (CELT),
      // 10, or 20 (e.g. 12.5 or 30 ms).
      if (audiosize > F20) {
        do {
          const ret = this.decodeFrame(null, 0, 0, pcm, po, Math.min(audiosize, F20), 0);
          if (ret < 0) return ret;
          po += ret * this.channels;
          audiosize -= ret;
        } while (audiosize > 0);
        return frameSize;
      } else if (audiosize < F20) {
        if (audiosize > F10) audiosize = F10;
        else if (mode !== MODE_SILK_ONLY && audiosize > F5 && audiosize < F10) audiosize = F5;
      }
    }
    if (audiosize > frameSize) return OPUS_BAD_ARG;
    frameSize = audiosize;
    if (bandwidth) {
      let endband = 21;
      switch (bandwidth) {
        case OPUS_BANDWIDTH_NARROWBAND: endband = 13; break;
        case OPUS_BANDWIDTH_MEDIUMBAND:
        case OPUS_BANDWIDTH_WIDEBAND: endband = 17; break;
        case OPUS_BANDWIDTH_SUPERWIDEBAND: endband = 19; break;
        case OPUS_BANDWIDTH_FULLBAND: endband = 21; break;
      }
      celt.setEndBand(endband);
    }
    celt.setStreamChannels(this.streamChannels);
    celt.setStartBand(0);
    const celtFrameSize = Math.min(F20, frameSize);
    // Make sure to discard any previous CELT state
    if (mode !== this.prevMode && this.prevMode > 0) celt.reset();
    const celtRet = celt.decode(decodeFec ? null : frame, len, pcm, po, celtFrameSize, this.ec);
    this.rangeFinal = celt.rng;
    if (len <= 1) this.rangeFinal = 0;
    this.prevMode = mode;
    return celtRet < 0 ? celtRet : audiosize;
  }

  /**
   * opus_decode_native without self-delimited framing, DRED or soft clip.
   * @param {Uint8Array | null} data
   * @param {number} len
   * @param {Float32Array} pcm
   * @param {number} frameSize
   * @param {number} decodeFec
   * @returns {number}
   */
  decodeNative(data, len, pcm, frameSize, decodeFec) {
    if (decodeFec < 0 || decodeFec > 1) return OPUS_BAD_ARG;
    // For FEC/PLC, frame_size has to be to have a multiple of 2.5 ms
    if ((decodeFec || len === 0 || data === null) && frameSize % (this.fs / 400) !== 0) return OPUS_BAD_ARG;
    if (len === 0 || data === null) {
      let pcmCount = 0;
      do {
        const ret = this.decodeFrame(null, 0, 0, pcm, pcmCount * this.channels, frameSize - pcmCount, 0);
        if (ret < 0) return ret;
        pcmCount += ret;
      } while (pcmCount < frameSize);
      this.lastPacketDuration = pcmCount;
      return pcmCount;
    } else if (len < 0) {
      return OPUS_BAD_ARG;
    }
    const packetMode = getMode(data);
    const packetBandwidth = getBandwidth(data);
    const packetFrameSize = getSamplesPerFrame(data, this.fs);
    const packetStreamChannels = getNbChannels(data);
    const p = this.parsed;
    const count = parseImpl(data, len, false, p);
    if (count < 0) return count;
    if (decodeFec) {
      // If no FEC can be present, run the PLC (recursive call)
      if (frameSize < packetFrameSize || packetMode === MODE_CELT_ONLY || this.mode === MODE_CELT_ONLY) {
        return this.decodeNative(null, 0, pcm, frameSize, 0);
      }
      // SILK in-band FEC: a later stage
      return OPUS_UNIMPLEMENTED;
    }
    if (packetMode !== MODE_CELT_ONLY) return OPUS_UNIMPLEMENTED;
    if (count * packetFrameSize > frameSize) return OPUS_BUFFER_TOO_SMALL;
    // Update the state as the last step to avoid updating it on an invalid packet
    this.mode = packetMode;
    this.bandwidth = packetBandwidth;
    this.frameSize = packetFrameSize;
    this.streamChannels = packetStreamChannels;
    let nbSamples = 0;
    for (let i = 0; i < count; i++) {
      const ret = this.decodeFrame(data, p.frames[i], p.sizes[i], pcm, nbSamples * this.channels, frameSize - nbSamples, 0);
      if (ret < 0) return ret;
      nbSamples += ret;
    }
    this.lastPacketDuration = nbSamples;
    return nbSamples;
  }

  /**
   * opus_decode_float: decode a packet (or conceal a lost one: data null or
   * len 0) into pcm, interleaved. frameSize is the room in pcm, in samples
   * per channel. Returns the samples per channel decoded, or a negative
   * error code.
   * @param {Uint8Array | null} data
   * @param {number} len
   * @param {Float32Array} pcm
   * @param {number} frameSize
   * @param {number} [decodeFec]
   * @returns {number}
   */
  decodeFloat(data, len, pcm, frameSize, decodeFec = 0) {
    if (frameSize <= 0) return OPUS_BAD_ARG;
    return this.decodeNative(data, len, pcm, frameSize, decodeFec);
  }
}

