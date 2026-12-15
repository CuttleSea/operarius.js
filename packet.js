// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Opus packet layer: TOC, framing, parsing, repacketizer, packet extensions.
// Ported from libopus 1.6.1 (src/opus.c, src/opus_decoder.c, src/repacketizer.c, src/extensions.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2011 Xiph.Org Foundation, Skype Limited
   Copyright (c) 2024 Arm Limited
   Written by Jean-Marc Valin and Koen Vos

   Copyright (c) 2010 Xiph.Org Foundation, Skype Limited
   Copyright (c) 2024 Arm Limited
   Written by Jean-Marc Valin and Koen Vos

   Copyright (c) 2011 Xiph.Org Foundation
   Written by Jean-Marc Valin

   Copyright (c) 2022 Amazon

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

// The Opus packet layer (RFC 6716 §3): the TOC byte, frame packing (codes
// 0–3, CBR/VBR, padding), parsing with libopus's exact error behaviour,
// frame-count and duration helpers, and the repacketizer (split and join),
// which carries packet extensions in the padding through as libopus does.

/** libopus return codes. */
export const OPUS_OK = 0;
export const OPUS_BAD_ARG = -1;
export const OPUS_BUFFER_TOO_SMALL = -2;
export const OPUS_INTERNAL_ERROR = -3;
export const OPUS_INVALID_PACKET = -4;

/** Audio bandwidths (opus_packet_get_bandwidth). */
export const OPUS_BANDWIDTH_NARROWBAND = 1101;
export const OPUS_BANDWIDTH_MEDIUMBAND = 1102;
export const OPUS_BANDWIDTH_WIDEBAND = 1103;
export const OPUS_BANDWIDTH_SUPERWIDEBAND = 1104;
export const OPUS_BANDWIDTH_FULLBAND = 1105;

/** Coding modes. */
export const MODE_SILK_ONLY = 1000;
export const MODE_HYBRID = 1001;
export const MODE_CELT_ONLY = 1002;

/** Largest frame, in bytes. */
export const MAX_FRAME_BYTES = 1275;
/** Most frames in one packet. */
export const MAX_FRAMES = 48;

// ------------------------------------------------------------------ TOC ---

/**
 * Samples per frame at sampling rate fs (opus_packet_get_samples_per_frame).
 * @param {Uint8Array} data a packet (only data[0] is read)
 * @param {number} fs
 */
export function getSamplesPerFrame(data, fs) {
  const t = data[0];
  let audiosize;
  if (t & 0x80) {
    audiosize = (t >> 3) & 0x3;
    audiosize = ((fs << audiosize) / 400) | 0;
  } else if ((t & 0x60) === 0x60) {
    audiosize = t & 0x08 ? (fs / 50) | 0 : (fs / 100) | 0;
  } else {
    audiosize = (t >> 3) & 0x3;
    if (audiosize === 3) audiosize = ((fs * 60) / 1000) | 0;
    else audiosize = ((fs << audiosize) / 100) | 0;
  }
  return audiosize;
}

/**
 * The packet's bandwidth (opus_packet_get_bandwidth).
 * @param {Uint8Array} data
 */
export function getBandwidth(data) {
  const t = data[0];
  let bandwidth;
  if (t & 0x80) {
    bandwidth = OPUS_BANDWIDTH_MEDIUMBAND + ((t >> 5) & 0x3);
    if (bandwidth === OPUS_BANDWIDTH_MEDIUMBAND) bandwidth = OPUS_BANDWIDTH_NARROWBAND;
  } else if ((t & 0x60) === 0x60) {
    bandwidth = t & 0x10 ? OPUS_BANDWIDTH_FULLBAND : OPUS_BANDWIDTH_SUPERWIDEBAND;
  } else {
    bandwidth = OPUS_BANDWIDTH_NARROWBAND + ((t >> 5) & 0x3);
  }
  return bandwidth;
}

/**
 * 1 or 2 (opus_packet_get_nb_channels).
 * @param {Uint8Array} data
 */
export function getNbChannels(data) {
  return data[0] & 0x4 ? 2 : 1;
}

/**
 * The coding mode (opus_packet_get_mode).
 * @param {Uint8Array} data
 */
export function getMode(data) {
  const t = data[0];
  if (t & 0x80) return MODE_CELT_ONLY;
  if ((t & 0x60) === 0x60) return MODE_HYBRID;
  return MODE_SILK_ONLY;
}

/**
 * @typedef {object} Toc
 * @property {number} config configuration number, 0..31
 * @property {number} mode MODE_SILK_ONLY, MODE_HYBRID or MODE_CELT_ONLY
 * @property {number} bandwidth OPUS_BANDWIDTH_*
 * @property {number} frameSize samples per frame at 48 kHz
 * @property {boolean} stereo
 * @property {number} code frame-count code, 0..3
 */

/**
 * Everything the TOC byte says (RFC 6716 §3.1).
 * @param {number} toc
 * @returns {Toc}
 */
export function parseToc(toc) {
  const b = Uint8Array.of(toc);
  return {
    config: toc >> 3,
    mode: getMode(b),
    bandwidth: getBandwidth(b),
    frameSize: getSamplesPerFrame(b, 48000),
    stereo: (toc & 0x4) !== 0,
    code: toc & 0x3,
  };
}

/**
 * Frames in a packet (opus_packet_get_nb_frames), or an error code.
 * @param {Uint8Array} packet
 * @param {number} [len]
 */
export function getNbFrames(packet, len = packet.length) {
  if (len < 1) return OPUS_BAD_ARG;
  const count = packet[0] & 0x3;
  if (count === 0) return 1;
  if (count !== 3) return 2;
  if (len < 2) return OPUS_INVALID_PACKET;
  return packet[1] & 0x3f;
}

/**
 * Samples in a packet at rate fs (opus_packet_get_nb_samples), or an error code.
 * @param {Uint8Array} packet
 * @param {number} len
 * @param {number} fs
 */
export function getNbSamples(packet, len, fs) {
  const count = getNbFrames(packet, len);
  if (count < 0) return count;
  const samples = count * getSamplesPerFrame(packet, fs);
  // Can't have more than 120 ms.
  if (samples * 25 > fs * 3) return OPUS_INVALID_PACKET;
  return samples;
}

// -------------------------------------------------------------- framing ---

/**
 * Write a frame length (1 or 2 bytes) at data[off]; returns the bytes used.
 * @param {number} size
 * @param {Uint8Array} data
 * @param {number} [off]
 */
export function encodeSize(size, data, off = 0) {
  if (size < 252) {
    data[off] = size;
    return 1;
  }
  data[off] = 252 + (size & 0x3);
  data[off + 1] = (size - data[off]) >> 2;
  return 2;
}

// parseSize() returns the bytes used and leaves the length here.
let parsedSize = 0;

/**
 * @param {Uint8Array} data
 * @param {number} pos
 * @param {number} len bytes left from pos
 */
function parseSize(data, pos, len) {
  if (len < 1) {
    parsedSize = -1;
    return -1;
  } else if (data[pos] < 252) {
    parsedSize = data[pos];
    return 1;
  } else if (len < 2) {
    parsedSize = -1;
    return -1;
  }
  parsedSize = 4 * data[pos + 1] + data[pos];
  return 2;
}

/**
 * A parsed packet. Offsets are indexes into the packet.
 */
export class ParsedPacket {
  constructor() {
    /** TOC byte */
    this.toc = 0;
    /** frames in the packet */
    this.count = 0;
    /** frame sizes in bytes */
    this.sizes = new Int16Array(MAX_FRAMES);
    /** offset of each frame */
    this.frames = new Int32Array(MAX_FRAMES);
    /** offset of the first frame */
    this.payloadOffset = 0;
    /** bytes of the packet including its padding (self-delimited: where the next one starts) */
    this.packetOffset = 0;
    /** offset of the padding data (just after the last frame), or -1 after an error */
    this.paddingOffset = -1;
    /** bytes of padding */
    this.paddingLen = 0;
  }
}

/**
 * Parse a packet (opus_packet_parse_impl): returns the number of frames, or
 * OPUS_BAD_ARG / OPUS_INVALID_PACKET exactly where libopus does. With
 * selfDelimited, the packet uses the self-delimiting framing of RFC 6716
 * appendix B.
 * @param {Uint8Array} data
 * @param {number} len
 * @param {boolean} selfDelimited
 * @param {ParsedPacket} out
 */
export function parseImpl(data, len, selfDelimited, out) {
  const size = out.sizes;
  let cbr = 0;
  let pad = 0;
  let count;
  let bytes;
  let p = 0;
  out.paddingOffset = -1;
  out.paddingLen = 0;
  if (len < 0) return OPUS_BAD_ARG;
  if (len === 0) return OPUS_INVALID_PACKET;
  const framesize = getSamplesPerFrame(data, 48000);
  const toc = data[p++];
  len--;
  let lastSize = len;
  switch (toc & 0x3) {
    // One frame
    case 0:
      count = 1;
      break;
    // Two CBR frames
    case 1:
      count = 2;
      cbr = 1;
      if (!selfDelimited) {
        if (len & 0x1) return OPUS_INVALID_PACKET;
        lastSize = len / 2;
        // If lastSize doesn't fit in size[0], it is caught later.
        size[0] = lastSize;
      }
      break;
    // Two VBR frames
    case 2:
      count = 2;
      bytes = parseSize(data, p, len);
      size[0] = parsedSize;
      len -= bytes;
      if (size[0] < 0 || size[0] > len) return OPUS_INVALID_PACKET;
      p += bytes;
      lastSize = len - size[0];
      break;
    // Multiple CBR/VBR frames (from 0 to 120 ms)
    default: {
      if (len < 1) return OPUS_INVALID_PACKET;
      // Number of frames in bits 0 to 5
      const ch = data[p++];
      count = ch & 0x3f;
      if (count <= 0 || framesize * count > 5760) return OPUS_INVALID_PACKET;
      len--;
      // Padding flag: bit 6
      if (ch & 0x40) {
        let b;
        do {
          if (len <= 0) return OPUS_INVALID_PACKET;
          b = data[p++];
          len--;
          const tmp = b === 255 ? 254 : b;
          len -= tmp;
          pad += tmp;
        } while (b === 255);
      }
      if (len < 0) return OPUS_INVALID_PACKET;
      // VBR flag: bit 7
      cbr = ch & 0x80 ? 0 : 1;
      if (!cbr) {
        lastSize = len;
        for (let i = 0; i < count - 1; i++) {
          bytes = parseSize(data, p, len);
          size[i] = parsedSize;
          len -= bytes;
          if (size[i] < 0 || size[i] > len) return OPUS_INVALID_PACKET;
          p += bytes;
          lastSize -= bytes + size[i];
        }
        if (lastSize < 0) return OPUS_INVALID_PACKET;
      } else if (!selfDelimited) {
        lastSize = Math.trunc(len / count);
        if (lastSize * count !== len) return OPUS_INVALID_PACKET;
        for (let i = 0; i < count - 1; i++) size[i] = lastSize;
      }
      break;
    }
  }
  // Self-delimited framing has an extra size for the last frame.
  if (selfDelimited) {
    bytes = parseSize(data, p, len);
    size[count - 1] = parsedSize;
    len -= bytes;
    if (size[count - 1] < 0 || size[count - 1] > len) return OPUS_INVALID_PACKET;
    p += bytes;
    // CBR: the size applies to every frame.
    if (cbr) {
      if (size[count - 1] * count > len) return OPUS_INVALID_PACKET;
      for (let i = 0; i < count - 1; i++) size[i] = size[count - 1];
    } else if (bytes + size[count - 1] > lastSize) return OPUS_INVALID_PACKET;
  } else {
    // The last frame's size is implicit, so it may be over 1275 bytes.
    if (lastSize > MAX_FRAME_BYTES) return OPUS_INVALID_PACKET;
    size[count - 1] = lastSize;
  }
  out.payloadOffset = p;
  for (let i = 0; i < count; i++) {
    out.frames[i] = p;
    p += size[i];
  }
  out.paddingOffset = p;
  out.paddingLen = pad;
  out.packetOffset = pad + p;
  out.toc = toc;
  out.count = count;
  return count;
}

/**
 * Parse a packet (opus_packet_parse). Returns the frame count or an error code.
 * @param {Uint8Array} data
 * @param {ParsedPacket} [out]
 * @param {number} [len]
 */
export function parse(data, out = new ParsedPacket(), len = data.length) {
  return parseImpl(data, len, false, out);
}

const lbrrParsed = new ParsedPacket();

/**
 * opus_packet_has_lbrr: whether the first SILK frame of a packet carries
 * in-band FEC (LBRR) data. Returns 1 or 0, or an error code.
 * @param {Uint8Array} packet
 * @param {number} [len]
 */
export function packetHasLbrr(packet, len = packet.length) {
  let nbFrames = 1;
  const packetMode = getMode(packet);
  if (packetMode === MODE_CELT_ONLY) return 0;
  const packetFrameSize = getSamplesPerFrame(packet, 48000);
  if (packetFrameSize > 960) nbFrames = packetFrameSize / 960;
  const packetStreamChannels = getNbChannels(packet);
  const ret = parseImpl(packet, len, false, lbrrParsed);
  if (ret <= 0) return ret;
  if (lbrrParsed.sizes[0] === 0) return 0;
  const first = packet[lbrrParsed.frames[0]];
  let lbrr = (first >> (7 - nbFrames)) & 0x1;
  if (packetStreamChannels === 2) lbrr = lbrr || ((first >> (6 - 2 * nbFrames)) & 0x1);
  return lbrr;
}

// ----------------------------------------------------------- extensions ---
// Packet extensions carried in the padding of a code 3 packet.

/**
 * @typedef {object} Extension
 * @property {number} id 3..127
 * @property {number} frame frame index
 * @property {Uint8Array} data payload
 * @property {number} len payload bytes
 */

// skip*() return the remaining length and leave the new position and header size here.
let skPos = 0;
let skHdr = 0;

/**
 * Skip an extension payload (excluding the ID byte). A "Repeat These
 * Extensions" extension (ID 2) does not skip the repeated payloads.
 * @param {Uint8Array} data
 * @param {number} pos
 * @param {number} len
 * @param {number} idByte
 * @param {number} trailingShortLen
 */
function skipExtensionPayload(data, pos, len, idByte, trailingShortLen) {
  let headerSize = 0;
  const id = idByte >> 1;
  const L = idByte & 1;
  if ((id === 0 && L === 1) || id === 2) {
    // Nothing to do.
  } else if (id > 0 && id < 32) {
    if (len < L) return -1;
    pos += L;
    len -= L;
  } else if (L === 0) {
    if (len < trailingShortLen) return -1;
    pos += len - trailingShortLen;
    len = trailingShortLen;
  } else {
    let bytes = 0;
    let lacing;
    do {
      if (len < 1) return -1;
      lacing = data[pos++];
      bytes += lacing;
      headerSize++;
      len -= lacing + 1;
    } while (lacing === 255);
    if (len < 0) return -1;
    pos += bytes;
  }
  skPos = pos;
  skHdr = headerSize;
  return len;
}

/**
 * Skip one extension including its ID byte.
 * @param {Uint8Array} data
 * @param {number} pos
 * @param {number} len
 */
function skipExtension(data, pos, len) {
  if (len === 0) {
    skPos = pos;
    skHdr = 0;
    return 0;
  }
  if (len < 1) return -1;
  const idByte = data[pos++];
  len--;
  len = skipExtensionPayload(data, pos, len, idByte, 0);
  if (len >= 0) skHdr++;
  return len;
}

const EMPTY = new Uint8Array(0);

/** Iterates over the extensions in a packet's padding (OpusExtensionIterator). */
export class ExtensionIterator {
  /**
   * @param {Uint8Array | null} data the padding
   * @param {number} len
   * @param {number} nbFrames frames in the packet
   */
  constructor(data, len, nbFrames) {
    this.data = data ?? EMPTY;
    this.currData = 0;
    this.repeatData = 0;
    this.lastLong = -1;
    this.srcData = -1;
    this.len = len;
    this.currLen = len;
    this.repeatLen = 0;
    this.srcLen = 0;
    this.trailingShortLen = 0;
    this.nbFrames = nbFrames;
    this.frameMax = nbFrames;
    this.currFrame = 0;
    this.repeatFrame = 0;
    this.repeatL = 0;
  }

  /** Start again from the first extension. */
  reset() {
    this.repeatData = this.currData = 0;
    this.lastLong = -1;
    this.currLen = this.len;
    this.repeatFrame = this.currFrame = 0;
    this.trailingShortLen = 0;
  }

  /**
   * Return no extensions for frames frameMax and later.
   * @param {number} frameMax
   */
  setFrameMax(frameMax) {
    this.frameMax = frameMax;
  }

  /**
   * @param {Extension | null} ext
   * @param {number} id
   * @param {number} frame
   * @param {number} start
   * @param {number} len
   */
  fill(ext, id, frame, start, len) {
    if (ext) {
      ext.id = id;
      ext.frame = frame;
      ext.data = this.data.subarray(start, start + len);
      ext.len = len;
    }
  }

  /**
   * The next repeated extension: 1 if found, negative on error, 0 when done.
   * @param {Extension | null} ext
   */
  nextRepeat(ext) {
    const data = this.data;
    for (; this.repeatFrame < this.nbFrames; this.repeatFrame++) {
      while (this.srcLen > 0) {
        let repeatIdByte = data[this.srcData];
        // Skipped once already, so this cannot fail.
        this.srcLen = skipExtension(data, this.srcData, this.srcLen);
        this.srcData = skPos;
        // Don't repeat padding or frame separators.
        if (repeatIdByte <= 3) continue;
        // A "Repeat These Extensions" with L = 0: the last repeated long
        // extension of the last frame is coded with L = 0.
        if (this.repeatL === 0 && this.repeatFrame + 1 >= this.nbFrames && this.srcData === this.lastLong) {
          repeatIdByte &= ~1;
        }
        const currData0 = this.currData;
        this.currLen = skipExtensionPayload(data, this.currData, this.currLen, repeatIdByte, this.trailingShortLen);
        if (this.currLen < 0) return OPUS_INVALID_PACKET;
        this.currData = skPos;
        const headerSize = skHdr;
        // Skip extensions for frames at or after frameMax.
        if (this.repeatFrame >= this.frameMax) continue;
        this.fill(ext, repeatIdByte >> 1, this.repeatFrame, currData0 + headerSize, this.currData - currData0 - headerSize);
        return 1;
      }
      // Finished repeating the extensions for this frame.
      this.srcData = this.repeatData;
      this.srcLen = this.repeatLen;
    }
    // Finished repeating.
    this.repeatData = this.currData;
    this.lastLong = -1;
    // L = 0: advance the frame number in case an L = 0 long extension did
    // not consume all the data.
    if (this.repeatL === 0) {
      this.currFrame++;
      // Ignore further padding after the last frame.
      if (this.currFrame >= this.nbFrames) this.currLen = 0;
    }
    this.repeatFrame = 0;
    return 0;
  }

  /**
   * The next extension (not padding, separators or repeat indicators, but
   * including repeated extensions) in bitstream order: 1 if found, 0 at the
   * end, negative on error.
   * @param {Extension | null} ext
   */
  next(ext) {
    const data = this.data;
    if (this.currLen < 0) return OPUS_INVALID_PACKET;
    if (this.repeatFrame > 0) {
      // Repeating some extensions.
      const ret = this.nextRepeat(ext);
      if (ret) return ret;
    }
    // Checked here so that setFrameMax() may be called at any point.
    if (this.currFrame >= this.frameMax) return 0;
    while (this.currLen > 0) {
      const currData0 = this.currData;
      const id = data[currData0] >> 1;
      const L = data[currData0] & 1;
      this.currLen = skipExtension(data, this.currData, this.currLen);
      if (this.currLen < 0) return OPUS_INVALID_PACKET;
      this.currData = skPos;
      const headerSize = skHdr;
      if (id === 1) {
        if (L === 0) this.currFrame++;
        else {
          // A frame increment of 0 is a no-op.
          if (!data[currData0 + 1]) continue;
          this.currFrame += data[currData0 + 1];
        }
        if (this.currFrame >= this.nbFrames) {
          this.currLen = -1;
          return OPUS_INVALID_PACKET;
        }
        // Skip extensions for frames at or after frameMax.
        if (this.currFrame >= this.frameMax) this.currLen = 0;
        this.repeatData = this.currData;
        this.lastLong = -1;
        this.trailingShortLen = 0;
      } else if (id === 2) {
        this.repeatL = L;
        this.repeatFrame = this.currFrame + 1;
        this.repeatLen = currData0 - this.repeatData;
        this.srcData = this.repeatData;
        this.srcLen = this.repeatLen;
        const ret = this.nextRepeat(ext);
        if (ret) return ret;
      } else if (id > 2) {
        // Where the last long extension is, for repeats with L = 0, and how
        // many short payload bytes follow it.
        if (id >= 32) {
          this.lastLong = this.currData;
          this.trailingShortLen = 0;
        } else this.trailingShortLen += L;
        this.fill(ext, id, this.currFrame, currData0 + headerSize, this.currData - currData0 - headerSize);
        return 1;
      }
    }
    return 0;
  }

  /**
   * The next extension with this id: 1 if found, 0 at the end, negative on error.
   * @param {Extension} ext
   * @param {number} id
   */
  find(ext, id) {
    /** @type {Extension} */
    const curr = { id: 0, frame: 0, data: EMPTY, len: 0 };
    for (;;) {
      const ret = this.next(curr);
      if (ret <= 0) return ret;
      if (curr.id === id) {
        Object.assign(ext, curr);
        return ret;
      }
    }
  }
}

/**
 * Count the extensions in padding (opus_packet_extensions_count).
 * @param {Uint8Array | null} data
 * @param {number} len
 * @param {number} nbFrames
 */
export function extensionsCount(data, len, nbFrames) {
  const iter = new ExtensionIterator(data, len, nbFrames);
  let count = 0;
  while (iter.next(null) > 0) count++;
  return count;
}

/**
 * Extract the extensions in padding, in bitstream order
 * (opus_packet_extensions_parse). Appends at most max of them to out;
 * returns 0, OPUS_BUFFER_TOO_SMALL past max, or OPUS_INVALID_PACKET.
 * @param {Uint8Array | null} data
 * @param {number} len
 * @param {Extension[]} out
 * @param {number} max
 * @param {number} nbFrames
 */
export function extensionsParse(data, len, out, max, nbFrames) {
  const iter = new ExtensionIterator(data, len, nbFrames);
  let ret;
  for (let count = 0; ; count++) {
    /** @type {Extension} */
    const ext = { id: 0, frame: 0, data: EMPTY, len: 0 };
    ret = iter.next(ext);
    if (ret <= 0) break;
    if (count === max) return OPUS_BUFFER_TOO_SMALL;
    out.push(ext);
  }
  return ret;
}

/**
 * @param {Uint8Array | null} data
 * @param {number} len
 * @param {number} pos
 * @param {Extension} ext
 * @param {boolean} last
 */
function writeExtensionPayload(data, len, pos, ext, last) {
  if (ext.id < 32) {
    if (ext.len < 0 || ext.len > 1) return OPUS_BAD_ARG;
    if (ext.len > 0) {
      if (len - pos < ext.len) return OPUS_BUFFER_TOO_SMALL;
      if (data) data[pos] = ext.data[0];
      pos++;
    }
  } else {
    if (ext.len < 0) return OPUS_BAD_ARG;
    const lengthBytes = last ? 0 : 1 + Math.trunc(ext.len / 255);
    if (len - pos < lengthBytes + ext.len) return OPUS_BUFFER_TOO_SMALL;
    if (!last) {
      for (let j = 0; j < Math.trunc(ext.len / 255); j++) {
        if (data) data[pos] = 255;
        pos++;
      }
      if (data) data[pos] = ext.len % 255;
      pos++;
    }
    if (data) data.set(ext.data.subarray(0, ext.len), pos);
    pos += ext.len;
  }
  return pos;
}

/**
 * @param {Uint8Array | null} data
 * @param {number} len
 * @param {number} pos
 * @param {Extension} ext
 * @param {boolean} last
 */
function writeExtension(data, len, pos, ext, last) {
  if (len - pos < 1) return OPUS_BUFFER_TOO_SMALL;
  if (data) data[pos] = (ext.id << 1) + (ext.id < 32 ? ext.len : last ? 0 : 1);
  pos++;
  return writeExtensionPayload(data, len, pos, ext, last);
}

const frameMinIdx = new Int32Array(MAX_FRAMES);
const frameMaxIdx = new Int32Array(MAX_FRAMES);
const frameRepeatIdx = new Int32Array(MAX_FRAMES);

/**
 * Write extensions as padding data (opus_packet_extensions_generate).
 * Returns the bytes written (or, with data null, needed), or an error code.
 * With pad, the result is filled up to len with leading 0x01 bytes.
 * @param {Uint8Array | null} data
 * @param {number} len
 * @param {Extension[]} extensions
 * @param {number} nbExtensions
 * @param {number} nbFrames
 * @param {boolean} pad
 */
export function extensionsGenerate(data, len, extensions, nbExtensions, nbFrames, pad) {
  let currFrame = 0;
  let pos = 0;
  let written = 0;
  if (nbFrames > MAX_FRAMES) return OPUS_BAD_ARG;
  // O(nbExtensions) as long as the extensions are in frame order.
  for (let f = 0; f < nbFrames; f++) frameMinIdx[f] = nbExtensions;
  frameMaxIdx.fill(0, 0, nbFrames);
  for (let i = 0; i < nbExtensions; i++) {
    const f = extensions[i].frame;
    if (f < 0 || f >= nbFrames) return OPUS_BAD_ARG;
    if (extensions[i].id < 3 || extensions[i].id > 127) return OPUS_BAD_ARG;
    frameMinIdx[f] = Math.min(frameMinIdx[f], i);
    frameMaxIdx[f] = Math.max(frameMaxIdx[f], i + 1);
  }
  for (let f = 0; f < nbFrames; f++) frameRepeatIdx[f] = frameMinIdx[f];
  for (let f = 0; f < nbFrames; f++) {
    let lastLongIdx = -1;
    let repeatCount = 0;
    if (f + 1 < nbFrames) {
      for (let i = frameMinIdx[f]; i < frameMaxIdx[f]; i++) {
        if (extensions[i].frame === f) {
          let g;
          // Can this extension be repeated in the following frames?
          for (g = f + 1; g < nbFrames; g++) {
            if (frameRepeatIdx[g] >= frameMaxIdx[g]) break;
            if (extensions[frameRepeatIdx[g]].id !== extensions[i].id) break;
            if (extensions[frameRepeatIdx[g]].id < 32 && extensions[frameRepeatIdx[g]].len !== extensions[i].len) break;
          }
          if (g < nbFrames) break;
          // It can. For a long extension, remember the last instance, whose L flag may change.
          if (extensions[i].id >= 32) lastLongIdx = frameRepeatIdx[nbFrames - 1];
          // Advance the repeat pointers.
          for (g = f + 1; g < nbFrames; g++) {
            let j;
            for (j = frameRepeatIdx[g] + 1; j < frameMaxIdx[g] && extensions[j].frame !== g; j++);
            frameRepeatIdx[g] = j;
          }
          repeatCount++;
          // Where the repeats are triggered.
          frameRepeatIdx[f] = i;
        }
      }
    }
    for (let i = frameMinIdx[f]; i < frameMaxIdx[f]; i++) {
      if (extensions[i].frame === f) {
        // Insert a separator when needed.
        if (f !== currFrame) {
          const diff = f - currFrame;
          if (len - pos < 2) return OPUS_BUFFER_TOO_SMALL;
          if (diff === 1) {
            if (data) data[pos] = 0x02;
            pos++;
          } else {
            if (data) data[pos] = 0x03;
            pos++;
            if (data) data[pos] = diff;
            pos++;
          }
          currFrame = f;
        }
        pos = writeExtension(data, len, pos, extensions[i], written === nbExtensions - 1);
        if (pos < 0) return pos;
        written++;
        if (repeatCount > 0 && frameRepeatIdx[f] === i) {
          // The repeat indicator.
          const nbRepeated = repeatCount * (nbFrames - (f + 1));
          const last = written + nbRepeated === nbExtensions || (lastLongIdx < 0 && i + 1 >= frameMaxIdx[f]);
          if (len - pos < 1) return OPUS_BUFFER_TOO_SMALL;
          if (data) data[pos] = 0x04 + (last ? 0 : 1);
          pos++;
          for (let g = f + 1; g < nbFrames; g++) {
            let j;
            for (j = frameMinIdx[g]; j < frameRepeatIdx[g]; j++) {
              if (extensions[j].frame === g) {
                pos = writeExtensionPayload(data, len, pos, extensions[j], last && j === lastLongIdx);
                if (pos < 0) return pos;
                written++;
              }
            }
            frameMinIdx[g] = j;
          }
          if (last) currFrame++;
        }
      }
    }
  }
  // Padding: prepend 0x01 bytes.
  if (pad && pos < len) {
    const padding = len - pos;
    if (data) {
      data.copyWithin(padding, 0, pos);
      data.fill(0x01, 0, padding);
    }
    pos += padding;
  }
  return pos;
}

// --------------------------------------------------------- repacketizer ---

const scratchParsed = new ParsedPacket();

/**
 * Collects frames of packets that share a TOC configuration and writes them
 * out as one packet (OpusRepacketizer). Frames are kept by reference, so the
 * packets given to cat() must not change until the output is written.
 */
export class Repacketizer {
  constructor() {
    this.toc = 0;
    this.nbFrames = 0;
    /** @type {Uint8Array[]} */
    this.frames = new Array(MAX_FRAMES).fill(EMPTY);
    this.len = new Int16Array(MAX_FRAMES);
    this.framesize = 0;
    /** @type {(Uint8Array | null)[]} */
    this.paddings = new Array(MAX_FRAMES).fill(null);
    this.paddingLen = new Int32Array(MAX_FRAMES);
    this.paddingNbFrames = new Uint8Array(MAX_FRAMES);
  }

  /** Forget all frames (opus_repacketizer_init). */
  init() {
    this.nbFrames = 0;
    return this;
  }

  /**
   * Add the frames of a packet (opus_repacketizer_cat_impl).
   * @param {Uint8Array} data
   * @param {number} len
   * @param {boolean} selfDelimited
   */
  catImpl(data, len, selfDelimited) {
    if (len < 1) return OPUS_INVALID_PACKET;
    if (this.nbFrames === 0) {
      this.toc = data[0];
      this.framesize = getSamplesPerFrame(data, 8000);
    } else if ((this.toc & 0xfc) !== (data[0] & 0xfc)) {
      return OPUS_INVALID_PACKET;
    }
    let currNbFrames = getNbFrames(data, len);
    if (currNbFrames < 1) return OPUS_INVALID_PACKET;
    // At most 120 ms.
    if ((currNbFrames + this.nbFrames) * this.framesize > 960) return OPUS_INVALID_PACKET;
    const pp = scratchParsed;
    const ret = parseImpl(data, len, selfDelimited, pp);
    const nb = this.nbFrames;
    this.paddings[nb] = pp.paddingOffset >= 0 ? data.subarray(pp.paddingOffset, pp.paddingOffset + pp.paddingLen) : null;
    this.paddingLen[nb] = pp.paddingLen;
    if (ret < 1) return ret;
    for (let i = 0; i < ret; i++) {
      this.frames[nb + i] = data.subarray(pp.frames[i], pp.frames[i] + pp.sizes[i]);
      this.len[nb + i] = pp.sizes[i];
    }
    this.paddingNbFrames[nb] = ret;
    // Padding belongs to the packet's first frame only.
    while (currNbFrames > 1) {
      this.nbFrames++;
      this.paddingLen[this.nbFrames] = 0;
      this.paddingNbFrames[this.nbFrames] = 0;
      this.paddings[this.nbFrames] = null;
      currNbFrames--;
    }
    this.nbFrames++;
    return OPUS_OK;
  }

  /**
   * Add the frames of a packet (opus_repacketizer_cat). All packets must have
   * the same TOC configuration and stereo flag, and together last at most 120 ms.
   * @param {Uint8Array} data
   * @param {number} [len]
   */
  cat(data, len = data.length) {
    return this.catImpl(data, len, false);
  }

  /** Frames collected so far (opus_repacketizer_get_nb_frames). */
  getNbFrames() {
    return this.nbFrames;
  }

  /**
   * Write frames [begin, end) as one packet (opus_repacketizer_out_range_impl).
   * Returns its length or an error code.
   * @param {number} begin
   * @param {number} end
   * @param {Uint8Array} data
   * @param {number} maxlen
   * @param {boolean} selfDelimited
   * @param {boolean} pad fill the packet up to maxlen with padding
   * @param {Extension[]} extensions extra extensions to add
   * @param {number} nbExtensions
   */
  outRangeImpl(begin, end, data, maxlen, selfDelimited, pad, extensions, nbExtensions) {
    let onesBegin = 0;
    let onesEnd = 0;
    let extBegin = 0;
    let extLen = 0;
    if (begin < 0 || begin >= end || end > this.nbFrames) return OPUS_BAD_ARG;
    const count = end - begin;
    const len = (/** @type {number} */ i) => this.len[begin + i];
    let totSize = selfDelimited ? 1 + (len(count - 1) >= 252 ? 1 : 0) : 0;
    // Gather the extensions: those passed in, then those in the padding.
    let totalExtCount = nbExtensions;
    for (let i = begin; i < end; i++) {
      const n = extensionsCount(this.paddings[i], this.paddingLen[i], this.paddingNbFrames[i]);
      if (n > 0) totalExtCount += n;
    }
    /** @type {Extension[]} */
    const allExtensions = extensions.slice(0, nbExtensions);
    let extCount = nbExtensions;
    for (let i = begin; i < end; i++) {
      const before = allExtensions.length;
      const ret = extensionsParse(this.paddings[i], this.paddingLen[i], allExtensions, totalExtCount - extCount, this.paddingNbFrames[i]);
      if (ret < 0) return OPUS_INTERNAL_ERROR;
      // Renumber the frames.
      for (let j = before; j < allExtensions.length; j++) allExtensions[j].frame += i - begin;
      extCount += allExtensions.length - before;
    }
    let ptr = 0;
    if (count === 1) {
      // Code 0
      totSize += len(0) + 1;
      if (totSize > maxlen) return OPUS_BUFFER_TOO_SMALL;
      data[ptr++] = this.toc & 0xfc;
    } else if (count === 2) {
      if (len(1) === len(0)) {
        // Code 1
        totSize += 2 * len(0) + 1;
        if (totSize > maxlen) return OPUS_BUFFER_TOO_SMALL;
        data[ptr++] = (this.toc & 0xfc) | 0x1;
      } else {
        // Code 2
        totSize += len(0) + len(1) + 2 + (len(0) >= 252 ? 1 : 0);
        if (totSize > maxlen) return OPUS_BUFFER_TOO_SMALL;
        data[ptr++] = (this.toc & 0xfc) | 0x2;
        ptr += encodeSize(len(0), data, ptr);
      }
    }
    if (count > 2 || (pad && totSize < maxlen) || extCount > 0) {
      // Code 3: start again, for the padding case.
      let padAmount = 0;
      ptr = 0;
      totSize = selfDelimited ? 1 + (len(count - 1) >= 252 ? 1 : 0) : 0;
      let vbr = false;
      for (let i = 1; i < count; i++) {
        if (len(i) !== len(0)) {
          vbr = true;
          break;
        }
      }
      if (vbr) {
        totSize += 2;
        for (let i = 0; i < count - 1; i++) totSize += 1 + (len(i) >= 252 ? 1 : 0) + len(i);
        totSize += len(count - 1);
        if (totSize > maxlen) return OPUS_BUFFER_TOO_SMALL;
        data[ptr++] = (this.toc & 0xfc) | 0x3;
        data[ptr++] = count | 0x80;
      } else {
        totSize += count * len(0) + 2;
        if (totSize > maxlen) return OPUS_BUFFER_TOO_SMALL;
        data[ptr++] = (this.toc & 0xfc) | 0x3;
        data[ptr++] = count;
      }
      padAmount = pad ? maxlen - totSize : 0;
      if (extCount > 0) {
        // Space needed for the extensions.
        extLen = extensionsGenerate(null, maxlen - totSize, allExtensions, extCount, count, false);
        if (extLen < 0) return extLen;
        if (!pad) padAmount = extLen + (extLen ? Math.trunc((extLen + 253) / 254) : 1);
      }
      if (padAmount !== 0) {
        data[1] |= 0x40;
        const nb255s = Math.trunc((padAmount - 1) / 255);
        if (totSize + extLen + nb255s + 1 > maxlen) return OPUS_BUFFER_TOO_SMALL;
        extBegin = totSize + padAmount - extLen;
        // 0x01 padding before the extensions.
        onesBegin = totSize + nb255s + 1;
        onesEnd = totSize + padAmount - extLen;
        for (let i = 0; i < nb255s; i++) data[ptr++] = 255;
        data[ptr++] = padAmount - 255 * nb255s - 1;
        totSize += padAmount;
      }
      if (vbr) {
        for (let i = 0; i < count - 1; i++) ptr += encodeSize(len(i), data, ptr);
      }
    }
    if (selfDelimited) ptr += encodeSize(len(count - 1), data, ptr);
    // The frames (set() copes with data overlapping a frame).
    for (let i = 0; i < count; i++) {
      data.set(this.frames[begin + i].subarray(0, len(i)), ptr);
      ptr += len(i);
    }
    if (extLen > 0) {
      extensionsGenerate(data.subarray(extBegin, extBegin + extLen), extLen, allExtensions, extCount, count, false);
    }
    for (let i = onesBegin; i < onesEnd; i++) data[i] = 0x01;
    if (pad && extCount === 0) {
      // Zero padding.
      data.fill(0, ptr, maxlen);
    }
    return totSize;
  }

  /**
   * Write frames [begin, end) as one packet into data (opus_repacketizer_out_range).
   * Returns its length or an error code.
   * @param {number} begin
   * @param {number} end
   * @param {Uint8Array} data
   * @param {number} [maxlen]
   */
  outRange(begin, end, data, maxlen = data.length) {
    return this.outRangeImpl(begin, end, data, maxlen, false, false, [], 0);
  }

  /**
   * Write all frames as one packet into data (opus_repacketizer_out).
   * @param {Uint8Array} data
   * @param {number} [maxlen]
   */
  out(data, maxlen = data.length) {
    return this.outRangeImpl(0, this.nbFrames, data, maxlen, false, false, [], 0);
  }
}

/** Room for any packet the repacketizer writes without padding. */
const OUT_MAX = 1 << 17;

/**
 * Split a packet into one packet per frame, as the repacketizer does
 * (out_range(i, i + 1)): each keeps its frame's extensions.
 * @param {Uint8Array} packet
 * @returns {Uint8Array[] | number} the packets, or an error code
 */
export function split(packet) {
  const rp = new Repacketizer();
  const ret = rp.cat(packet);
  if (ret < 0) return ret;
  const buf = new Uint8Array(OUT_MAX);
  /** @type {Uint8Array[]} */
  const out = [];
  for (let i = 0; i < rp.nbFrames; i++) {
    const n = rp.outRange(i, i + 1, buf);
    if (n < 0) return n;
    out.push(buf.slice(0, n));
  }
  return out;
}

/**
 * Join packets into one, as the repacketizer does (cat each, then out).
 * They must share a TOC configuration and stereo flag and last at most 120 ms.
 * @param {Uint8Array[]} packets
 * @returns {Uint8Array | number} the packet, or an error code
 */
export function join(packets) {
  const rp = new Repacketizer();
  for (const p of packets) {
    const ret = rp.cat(p);
    if (ret < 0) return ret;
  }
  if (rp.nbFrames === 0) return OPUS_BAD_ARG;
  const buf = new Uint8Array(OUT_MAX);
  const n = rp.out(buf);
  return n < 0 ? n : buf.slice(0, n);
}
