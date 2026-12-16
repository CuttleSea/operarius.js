// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// The Opus decoder: SILK-only, hybrid and CELT-only packets, mode switching,
// redundancy frames, in-band FEC and concealment.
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
// them with the SILK decoder, the CELT decoder or both (hybrid), handles
// the transitions between modes (redundant CELT frames, cross-fades),
// decodes in-band FEC, or conceals a lost packet.
//
// Output is float PCM, interleaved, as opus_decode_float() gives it
// (nominal range -1..1, not clipped).

import { EcDec } from './core/entdec.js';
import {
  MODE_CELT_ONLY, MODE_HYBRID, MODE_SILK_ONLY, OPUS_BAD_ARG, OPUS_BANDWIDTH_FULLBAND, OPUS_BANDWIDTH_MEDIUMBAND,
  OPUS_BANDWIDTH_NARROWBAND, OPUS_BANDWIDTH_SUPERWIDEBAND, OPUS_BANDWIDTH_WIDEBAND, OPUS_BUFFER_TOO_SMALL,
  OPUS_INTERNAL_ERROR, OPUS_OK, ParsedPacket, getBandwidth, getMode, getNbChannels, getNbSamples,
  getSamplesPerFrame, parseImpl,
} from './packet.js';
import { CeltDecoder } from './celt/celt_decoder.js';
import { WINDOW } from './celt/tables.js';
import { celtExp2 } from './celt/mathops.js';
import { SilkDecoder } from './silk/silk.js';

const f = Math.fround;

/** The CELT silence frame that fades CELT out on a hybrid to SILK switch. */
const SILENCE = Uint8Array.of(0xff, 0xff);

/**
 * smooth_fade (ENABLE_RES24 float): cross-fade in1 into in2 with the
 * squared CELT window, into out (may alias either input).
 * @param {Float32Array} in1 @param {number} o1
 * @param {Float32Array} in2 @param {number} o2
 * @param {Float32Array} out @param {number} oo
 * @param {number} overlap
 * @param {number} channels
 * @param {number} fs
 */
function smoothFade(in1, o1, in2, o2, out, oo, overlap, channels, fs) {
  const inc = (48000 / fs) | 0;
  for (let c = 0; c < channels; c++) {
    for (let i = 0; i < overlap; i++) {
      const w = f(WINDOW[i * inc] * WINDOW[i * inc]);
      out[oo + i * channels + c] = f(f(w * in2[o2 + i * channels + c]) + f(f(1 - w) * in1[o1 + i * channels + c]));
    }
  }
}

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
    this.silk = new SilkDecoder();
    this.parsed = new ParsedPacket();
    this.frame = new Uint8Array(1275);
    this.redFrame = new Uint8Array(1275);
    this.ec = new EcDec(this.frame, 0);
    // silk_DecControlStruct: kept across a reset, as in libopus
    this.silkChannelsInternal = 0;
    this.silkInternalRate = 0;
    this.decodeGain = 0;
    this.streamChannels = channels;
    this.bandwidth = 0;
    this.mode = 0;
    this.prevMode = 0;
    this.frameSize = fs / 400;
    this.prevRedundancy = 0;
    this.lastPacketDuration = 0;
    this.rangeFinal = 0;
    /** Bytes taken by the last packet decoded by decodeNative() (its packet_offset). */
    this.packetOffset = 0;
    // Scratch (opus_decode_frame's stack buffers)
    const F5 = fs / 200;
    this.pcmTransition = new Float32Array(F5 * channels);
    this.pcmSilk = new Float32Array(2 * F5 * channels);
    this.redundantAudio = new Float32Array(F5 * channels);
  }

  /** OPUS_RESET_STATE */
  reset() {
    this.streamChannels = this.channels;
    this.bandwidth = 0;
    this.mode = 0;
    this.prevMode = 0;
    this.frameSize = this.fs / 400;
    this.prevRedundancy = 0;
    this.lastPacketDuration = 0;
    this.rangeFinal = 0;
    this.celt.reset();
    this.silk.reset();
  }

  /**
   * OPUS_SET_GAIN: output gain in Q8 dB (-32768..32767).
   * @param {number} value
   * @returns {number} OPUS_OK or OPUS_BAD_ARG
   */
  setGain(value) {
    if (!Number.isInteger(value) || value < -32768 || value > 32767) return OPUS_BAD_ARG;
    this.decodeGain = value;
    return OPUS_OK;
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
   * opus_decode_frame: one frame of a packet, or concealment when data is
   * null or len <= 1.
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
    const C = this.channels;
    const F20 = (this.fs / 50) | 0;
    const F10 = F20 >> 1;
    const F5 = F10 >> 1;
    const F2_5 = F5 >> 1;
    let transition = 0;
    let redundancy = 0;
    let redundancyBytes = 0;
    let celtToSilk = 0;
    let redundantRng = 0;
    let celtRet = 0;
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
    const dec = this.ec;
    if (data !== null) {
      audiosize = this.frameSize;
      mode = this.mode;
      bandwidth = this.bandwidth;
      frame = this.frame;
      for (let k = 0; k < len; k++) frame[k] = data[off + k];
      dec.init(frame, len);
    } else {
      audiosize = frameSize;
      // Run PLC using last used mode (CELT if we ended with CELT redundancy)
      mode = this.prevRedundancy ? MODE_CELT_ONLY : this.prevMode;
      bandwidth = 0;
      if (mode === 0) {
        // If we haven't got any packet yet, all we can do is return zeros
        pcm.fill(0, po, po + audiosize * C);
        return audiosize;
      }
      // Avoids trying to run the PLC on sizes other than 2.5 (CELT), 5 (CELT),
      // 10, or 20 (e.g. 12.5 or 30 ms).
      if (audiosize > F20) {
        do {
          const ret = this.decodeFrame(null, 0, 0, pcm, po, Math.min(audiosize, F20), 0);
          if (ret < 0) return ret;
          po += ret * C;
          audiosize -= ret;
        } while (audiosize > 0);
        return frameSize;
      } else if (audiosize < F20) {
        if (audiosize > F10) audiosize = F10;
        else if (mode !== MODE_SILK_ONLY && audiosize > F5 && audiosize < F10) audiosize = F5;
      }
    }
    // CELT adds its output on top of the SILK output
    const celtAccum = mode !== MODE_CELT_ONLY ? 1 : 0;
    if (data !== null && this.prevMode > 0 && (
      (mode === MODE_CELT_ONLY && this.prevMode !== MODE_CELT_ONLY && !this.prevRedundancy) ||
      (mode !== MODE_CELT_ONLY && this.prevMode === MODE_CELT_ONLY))) {
      transition = 1;
    }
    const pcmTransition = this.pcmTransition;
    if (transition && mode === MODE_CELT_ONLY) {
      this.decodeFrame(null, 0, 0, pcmTransition, 0, Math.min(F5, audiosize), 0);
    }
    if (audiosize > frameSize) return OPUS_BAD_ARG;
    frameSize = audiosize;
    // SILK processing
    if (mode !== MODE_CELT_ONLY) {
      const pcmTooSmall = frameSize < F10;
      const out = pcmTooSmall ? this.pcmSilk : pcm;
      let op = pcmTooSmall ? 0 : po;
      if (this.prevMode === MODE_CELT_ONLY) this.silk.reset();
      // The SILK PLC cannot produce frames of less than 10 ms
      const payloadSizeMs = Math.max(10, ((1000 * audiosize) / this.fs) | 0);
      if (data !== null) {
        this.silkChannelsInternal = this.streamChannels;
        if (mode === MODE_SILK_ONLY) {
          if (bandwidth === OPUS_BANDWIDTH_NARROWBAND) this.silkInternalRate = 8000;
          else if (bandwidth === OPUS_BANDWIDTH_MEDIUMBAND) this.silkInternalRate = 12000;
          else this.silkInternalRate = 16000;
        } else {
          // Hybrid mode
          this.silkInternalRate = 16000;
        }
      }
      const lostFlag = data === null ? 1 : 2 * (decodeFec ? 1 : 0);
      let decodedSamples = 0;
      do {
        // Call SILK decoder
        const firstFrame = decodedSamples === 0 ? 1 : 0;
        const silkRet = this.silk.decode(dec, lostFlag, firstFrame, C, this.silkChannelsInternal, this.fs,
          this.silkInternalRate, payloadSizeMs, out, op);
        let silkFrameSize = this.silk.nSamplesOut;
        if (silkRet) {
          if (lostFlag) {
            // PLC failure should not be fatal
            silkFrameSize = frameSize;
            out.fill(0, op, op + frameSize * C);
          } else {
            return OPUS_INTERNAL_ERROR;
          }
        }
        op += silkFrameSize * C;
        decodedSamples += silkFrameSize;
      } while (decodedSamples < frameSize);
      if (pcmTooSmall) {
        for (let i = 0; i < frameSize * C; i++) pcm[po + i] = this.pcmSilk[i];
      }
    }
    let startBand = 0;
    if (!decodeFec && mode !== MODE_CELT_ONLY && data !== null &&
      dec.tell() + 17 + 20 * (mode === MODE_HYBRID ? 1 : 0) <= 8 * len) {
      // Check if we have a redundant 0-8 kHz band
      if (mode === MODE_HYBRID) redundancy = dec.bitLogp(12);
      else redundancy = 1;
      if (redundancy) {
        celtToSilk = dec.bitLogp(1);
        // redundancy_bytes will be at least two, in the non-hybrid
        // case due to the ec_tell() check above
        redundancyBytes = mode === MODE_HYBRID ? dec.uint(256) + 2 : len - ((dec.tell() + 7) >> 3);
        len -= redundancyBytes;
        // This is a sanity check. It should never happen for a valid
        // packet, so the exact behaviour is not normative.
        if (len * 8 < dec.tell()) {
          len = 0;
          redundancyBytes = 0;
          redundancy = 0;
        }
        // Shrink decoder because of raw bits
        dec.storage -= redundancyBytes;
      }
    }
    if (mode !== MODE_CELT_ONLY) startBand = 17;
    if (redundancy) transition = 0;
    if (transition && mode !== MODE_CELT_ONLY) {
      this.decodeFrame(null, 0, 0, pcmTransition, 0, Math.min(F5, audiosize), 0);
    }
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
    const redundantAudio = this.redundantAudio;
    const redFrame = this.redFrame;
    if (redundancy) {
      for (let k = 0; k < redundancyBytes; k++) redFrame[k] = /** @type {Uint8Array} */ (frame)[len + k];
    }
    // 5 ms redundant frame for CELT->SILK
    if (redundancy && celtToSilk) {
      // If the previous frame did not use CELT (the first redundancy frame in
      // a transition from SILK may have been lost) then the CELT decoder is
      // stale at this point and the redundancy audio is not useful, however
      // the final range is still needed (for testing), so the redundancy is
      // always decoded but the decoded audio may not be used
      celt.setStartBand(0);
      celt.decode(redFrame, redundancyBytes, redundantAudio, 0, F5, null, 0);
      redundantRng = celt.rng;
    }
    // MUST be after PLC
    celt.setStartBand(startBand);
    if (mode !== MODE_SILK_ONLY) {
      const celtFrameSize = Math.min(F20, frameSize);
      // Make sure to discard any previous CELT state
      if (mode !== this.prevMode && this.prevMode > 0 && !this.prevRedundancy) celt.reset();
      // Decode CELT
      celtRet = celt.decode(decodeFec ? null : frame, len, pcm, po, celtFrameSize, dec, celtAccum);
      this.rangeFinal = celt.rng;
    } else {
      if (!celtAccum) pcm.fill(0, po, po + frameSize * C);
      // For hybrid -> SILK transitions, we let the CELT MDCT
      // do a fade-out by decoding a silence frame
      if (this.prevMode === MODE_HYBRID && !(redundancy && celtToSilk && this.prevRedundancy)) {
        celt.setStartBand(0);
        celt.decode(SILENCE, 2, pcm, po, F2_5, null, celtAccum);
      }
      this.rangeFinal = dec.rng;
    }
    // 5 ms redundant frame for SILK->CELT
    if (redundancy && !celtToSilk) {
      celt.reset();
      celt.setStartBand(0);
      celt.decode(redFrame, redundancyBytes, redundantAudio, 0, F5, null, 0);
      redundantRng = celt.rng;
      smoothFade(pcm, po + C * (frameSize - F2_5), redundantAudio, C * F2_5, pcm, po + C * (frameSize - F2_5), F2_5, C, this.fs);
    }
    // 5ms redundant frame for CELT->SILK; ignore if the previous frame did not
    // use CELT (the first redundancy frame in a transition from SILK may have
    // been lost)
    if (redundancy && celtToSilk && (this.prevMode !== MODE_SILK_ONLY || this.prevRedundancy)) {
      for (let c = 0; c < C; c++) {
        for (let i = 0; i < F2_5; i++) pcm[po + C * i + c] = redundantAudio[C * i + c];
      }
      smoothFade(redundantAudio, C * F2_5, pcm, po + C * F2_5, pcm, po + C * F2_5, F2_5, C, this.fs);
    }
    if (transition) {
      if (audiosize >= F5) {
        for (let i = 0; i < C * F2_5; i++) pcm[po + i] = pcmTransition[i];
        smoothFade(pcmTransition, C * F2_5, pcm, po + C * F2_5, pcm, po + C * F2_5, F2_5, C, this.fs);
      } else {
        // Not enough time to do a clean transition, but we do it anyway
        // This will not preserve amplitude perfectly and may introduce
        // a bit of temporal aliasing, but it shouldn't be too bad and
        // that's pretty much the best we can do. In any case, generating this
        // transition it pretty silly in the first place
        smoothFade(pcmTransition, 0, pcm, po, pcm, po, F2_5, C, this.fs);
      }
    }
    if (this.decodeGain) {
      const gain = celtExp2(f(f(6.48814081e-4) * this.decodeGain));
      for (let i = 0; i < frameSize * C; i++) pcm[po + i] = f(pcm[po + i] * gain);
    }
    if (len <= 1) this.rangeFinal = 0;
    else this.rangeFinal = (this.rangeFinal ^ redundantRng) >>> 0;
    this.prevMode = mode;
    this.prevRedundancy = redundancy && !celtToSilk ? 1 : 0;
    return celtRet < 0 ? celtRet : audiosize;
  }

  /**
   * opus_decode_native without DRED or soft clip. With selfDelimited (the
   * framing of RFC 6716 appendix B, as multistream packets use it for every
   * stream but the last), packetOffset is set to the bytes the packet took.
   * @param {Uint8Array | null} data
   * @param {number} len
   * @param {Float32Array} pcm
   * @param {number} frameSize
   * @param {number} decodeFec
   * @param {boolean} [selfDelimited]
   * @returns {number}
   */
  decodeNative(data, len, pcm, frameSize, decodeFec, selfDelimited = false) {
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
    const count = parseImpl(data, len, selfDelimited, p);
    if (count < 0) return count;
    this.packetOffset = p.packetOffset;
    if (decodeFec) {
      // If no FEC can be present, run the PLC (recursive call)
      if (frameSize < packetFrameSize || packetMode === MODE_CELT_ONLY || this.mode === MODE_CELT_ONLY) {
        return this.decodeNative(null, 0, pcm, frameSize, 0);
      }
      // Otherwise, run the PLC on everything except the size for which we might have FEC
      const durationCopy = this.lastPacketDuration;
      if (frameSize - packetFrameSize !== 0) {
        const ret = this.decodeNative(null, 0, pcm, frameSize - packetFrameSize, 0);
        if (ret < 0) {
          this.lastPacketDuration = durationCopy;
          return ret;
        }
      }
      // Complete with FEC
      this.mode = packetMode;
      this.bandwidth = packetBandwidth;
      this.frameSize = packetFrameSize;
      this.streamChannels = packetStreamChannels;
      const ret = this.decodeFrame(data, p.frames[0], p.sizes[0], pcm, this.channels * (frameSize - packetFrameSize), packetFrameSize, 1);
      if (ret < 0) return ret;
      this.lastPacketDuration = frameSize;
      return frameSize;
    }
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
   * len 0; or recover it from the next packet's in-band FEC: decodeFec 1)
   * into pcm, interleaved. frameSize is the room in pcm, in samples per
   * channel. Returns the samples per channel decoded, or a negative error
   * code. Arguments of the wrong type or size throw (TypeError,
   * RangeError): data not a Uint8Array or null, len not an integer or
   * beyond data, frameSize not an integer, pcm not a Float32Array of at
   * least frameSize * channels samples, decodeFec not 0, 1 or a boolean.
   * @param {Uint8Array | null} data
   * @param {number} len
   * @param {Float32Array} pcm
   * @param {number} frameSize
   * @param {number | boolean} [decodeFec]
   * @returns {number}
   */
  decodeFloat(data, len, pcm, frameSize, decodeFec = 0) {
    const fec = checkDecodeArgs(data, len, pcm, frameSize, decodeFec, this.channels);
    if (frameSize <= 0) return OPUS_BAD_ARG;
    return this.decodeNative(data, len, pcm, frameSize, fec);
  }
}

/**
 * The argument checks of decodeFloat (both decoders): wrong types and
 * sizes throw; values libopus answers with OPUS_BAD_ARG (frameSize <= 0,
 * len < 0, decodeFec an integer other than 0 or 1) are left to the
 * decoder. Returns decodeFec as a number.
 * @param {unknown} data
 * @param {unknown} len
 * @param {unknown} pcm
 * @param {unknown} frameSize
 * @param {unknown} decodeFec
 * @param {number} channels
 * @returns {number}
 */
export function checkDecodeArgs(data, len, pcm, frameSize, decodeFec, channels) {
  if (data !== null && !(data instanceof Uint8Array)) throw new TypeError('data must be a Uint8Array or null');
  if (typeof len !== 'number' || !Number.isInteger(len)) throw new TypeError('len must be an integer');
  if (data !== null && len > data.length) throw new RangeError('len is larger than data');
  if (typeof frameSize !== 'number' || !Number.isInteger(frameSize)) throw new TypeError('frameSize must be an integer');
  if (!(pcm instanceof Float32Array)) throw new TypeError('pcm must be a Float32Array');
  if (frameSize > 0 && pcm.length < frameSize * channels) throw new RangeError(`pcm must hold frameSize * channels (${frameSize * channels}) samples`);
  if (typeof decodeFec === 'boolean') return decodeFec ? 1 : 0;
  if (typeof decodeFec !== 'number' || !Number.isInteger(decodeFec)) throw new TypeError('decodeFec must be 0, 1 or a boolean');
  return decodeFec;
}
