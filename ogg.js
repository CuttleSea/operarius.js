// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Ogg Opus files (.opus, RFC 7845 on the Ogg format of RFC 3533): reading
// and writing, channel mapping families 0, 1 and 255.
//
//   const { channels, sampleRate, tags } = OggOpus.decode(bytes);
//   const bytes = OggOpus.encode(channels, { sampleRate: 48000, bitrate: 128000, tags: { comments: ['TITLE=x'] } });
//
//   const reader = new OggOpus.Reader();
//   for (const block of reader.push(chunk)) play(block); // Float32Array per channel
//   reader.end();
//
//   const writer = new OggOpus.Writer({ channels: 2, bitrate: 128000 });
//   out.push(writer.write([left, right])); // any length; bytes of the finished pages
//   out.push(writer.end());
//
// Reading follows the rules opusfile applies to one link: the pre-skip is
// dropped, the output gain applied, the start offset is worked out from the
// first page with a finished packet, and the end is trimmed to the granule
// position of the last page. The output is always 48 kHz float.
//
// Only the first Opus logical stream is decoded: in a multiplexed file the
// pages of other logical streams are skipped, and in a chained file
// everything after the first link's last page (its EOS page) is ignored.
// Mapping families other than 0, 1 and 255 are refused.
//
// Malformed input stops the reader with an OggOpusError (bad page CRC,
// missing or out-of-order pages, broken lacing, oversized packets, bad or
// inconsistent headers, granule positions that go backwards, packets that
// do not decode, a stream that ends early, more channels than maxChannels:
// 8 unless the caller asks for more). Memory is bounded: one page is
// buffered, a packet may be at most 61440 bytes per Opus stream (the limit
// RFC 7845 section 6 allows demuxers), the comment header at most 16 MiB,
// and a page's audio is held once (each packet is decoded straight into
// the output block). A page's audio is what its packets decode to: up to
// 120 ms from 2 bytes per stream, as Opus allows. OggOpus.decode() also
// refuses a stream longer than maxSamples (default 10 minutes per channel)
// before decoding it.
//
// The comment header's strings (vendor, comments) are untrusted input:
// render them as text, never as HTML, and cap what is shown.
//
// OggOpus.LiveReader is a separate, forgiving reader for live or damaged
// streams (it never throws on content): it resyncs to the next valid page,
// conceals lost pages from the granule positions (120 ms of a gap at most,
// within a budget earned per input byte; the rest is a 'gap' event),
// drops duplicates, follows chained links (a 'link' event each) and needs
// no EOS page. The strict reader above does not share its rules.

import { OpusMultistreamDecoder, OpusMultistreamEncoder, VORBIS_LAYOUTS, checkLayout } from './multistream.js';
import { getNbSamples } from './packet.js';

/** An error in an Ogg Opus stream or in the use of the reader/writer. */
export class OggOpusError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'OggOpusError';
  }
}

// --- Ogg pages ------------------------------------------------------------------

let crcTable = /** @type {Uint32Array | null} */ (null);

/**
 * The Ogg CRC-32 (polynomial 0x04c11db7, not reflected, initial value 0, no
 * final XOR) of bytes[start, end), continuing from crc.
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @param {number} [crc]
 */
export function oggCrc(bytes, start = 0, end = bytes.length, crc = 0) {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      crcTable[i] = r >>> 0;
    }
  }
  const t = crcTable;
  for (let i = start; i < end; i++) crc = ((crc << 8) ^ t[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

const HEADER_SIZE = 27;
const MAX_PAGE = HEADER_SIZE + 255 + 255 * 255;
const FLAG_CONTINUED = 1;
const FLAG_BOS = 2;
const FLAG_EOS = 4;
/** Granule position -1: no packet finishes on the page. */
const NO_GRANULE = -1;

/**
 * A granule position: two 32-bit halves to a number, -1 for "none". Values
 * beyond 2^53 are refused.
 * @param {DataView} v
 * @param {number} o
 */
function readGranule(v, o) {
  const lo = v.getUint32(o, true);
  const hi = v.getInt32(o + 4, true);
  if (hi === -1 && lo === 0xffffffff) return NO_GRANULE;
  if (hi < 0 || hi >= 0x200000) throw new OggOpusError('granule position out of range');
  return hi * 0x100000000 + lo;
}

/**
 * @typedef {object} OggPage
 * @property {number} flags header type (1: continued packet, 2: BOS, 4: EOS)
 * @property {number} granule the granule position (-1: none)
 * @property {number} serial
 * @property {number} sequence
 * @property {Uint8Array} lacing the segment table
 * @property {Uint8Array} body
 */

/**
 * Parse one page at bytes[off]. Returns null if the page is not complete
 * yet; throws on a bad page.
 * @param {Uint8Array} bytes
 * @param {number} off
 * @param {number} end
 * @returns {{ page: OggPage, size: number } | null}
 */
function parsePage(bytes, off, end) {
  if (end - off < HEADER_SIZE) return null;
  if (bytes[off] !== 0x4f || bytes[off + 1] !== 0x67 || bytes[off + 2] !== 0x67 || bytes[off + 3] !== 0x53) {
    throw new OggOpusError('lost page sync (no "OggS" capture pattern)');
  }
  if (bytes[off + 4] !== 0) throw new OggOpusError('unsupported Ogg page version');
  const flags = bytes[off + 5];
  if (flags & ~7) throw new OggOpusError('bad Ogg page flags');
  const nseg = bytes[off + 26];
  if (end - off < HEADER_SIZE + nseg) return null;
  let bodyLen = 0;
  for (let i = 0; i < nseg; i++) bodyLen += bytes[off + HEADER_SIZE + i];
  const size = HEADER_SIZE + nseg + bodyLen;
  if (end - off < size) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset + off, HEADER_SIZE);
  const stored = v.getUint32(22, true);
  let crc = oggCrc(bytes, off, off + 22);
  crc = oggCrc(ZERO4, 0, 4, crc);
  crc = oggCrc(bytes, off + 26, off + size, crc);
  if (crc !== stored) throw new OggOpusError('bad Ogg page CRC');
  return {
    page: {
      flags,
      granule: readGranule(v, 6),
      serial: v.getUint32(14, true),
      sequence: v.getUint32(18, true),
      lacing: bytes.subarray(off + HEADER_SIZE, off + HEADER_SIZE + nseg),
      body: bytes.subarray(off + HEADER_SIZE + nseg, off + size),
    },
    size,
  };
}
const ZERO4 = new Uint8Array(4);

/**
 * Serialise one page.
 * @param {number} flags
 * @param {number} granule (-1: none)
 * @param {number} serial
 * @param {number} sequence
 * @param {number[]} lacing
 * @param {Uint8Array[]} parts the body
 */
function writePage(flags, granule, serial, sequence, lacing, parts) {
  let bodyLen = 0;
  for (const p of parts) bodyLen += p.length;
  const out = new Uint8Array(HEADER_SIZE + lacing.length + bodyLen);
  const v = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]);
  if (granule === NO_GRANULE) {
    v.setUint32(6, 0xffffffff, true);
    v.setUint32(10, 0xffffffff, true);
  } else {
    v.setUint32(6, granule % 0x100000000, true);
    v.setUint32(10, Math.floor(granule / 0x100000000), true);
  }
  v.setUint32(14, serial, true);
  v.setUint32(18, sequence, true);
  out[26] = lacing.length;
  out.set(lacing, HEADER_SIZE);
  let o = HEADER_SIZE + lacing.length;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  v.setUint32(22, oggCrc(out), true);
  return out;
}

// --- Opus headers ---------------------------------------------------------------

/**
 * @typedef {object} OpusHead
 * @property {number} version
 * @property {number} channels
 * @property {number} preSkip samples at 48 kHz
 * @property {number} inputSampleRate informational
 * @property {number} outputGain Q7.8 dB
 * @property {number} family channel mapping family (0, 1 or 255)
 * @property {number} streams
 * @property {number} coupled
 * @property {Uint8Array} mapping
 */

/**
 * @typedef {object} OpusTags
 * @property {string} vendor
 * @property {string[]} comments "NAME=value" strings, in file order
 */

const MAGIC_HEAD = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]; // OpusHead
const MAGIC_TAGS = [0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73]; // OpusTags

/** @param {Uint8Array} p @param {number[]} magic */
function hasMagic(p, magic) {
  if (p.length < 8) return false;
  for (let i = 0; i < 8; i++) if (p[i] !== magic[i]) return false;
  return true;
}

/**
 * Parse an identification header (RFC 7845 section 5.1).
 * @param {Uint8Array} p
 * @returns {OpusHead}
 */
export function parseOpusHead(p) {
  if (!hasMagic(p, MAGIC_HEAD)) throw new OggOpusError('not an OpusHead packet');
  if (p.length < 19) throw new OggOpusError('OpusHead too short');
  const version = p[8];
  // Only the major version 0 is defined; minor versions are compatible.
  if (version > 15) throw new OggOpusError(`unsupported OpusHead version ${version}`);
  const v = new DataView(p.buffer, p.byteOffset, p.length);
  const channels = p[9];
  if (channels < 1) throw new OggOpusError('OpusHead: no channels');
  const preSkip = v.getUint16(10, true);
  const inputSampleRate = v.getUint32(12, true);
  const outputGain = v.getInt16(16, true);
  const family = p[18];
  let streams;
  let coupled;
  /** @type {Uint8Array} */
  let mapping;
  // A version 0 or 1 header has no room for more (later minor versions may).
  const size = family === 0 ? 19 : 21 + channels;
  if (version <= 1 && p.length > size) throw new OggOpusError('OpusHead longer than its version allows');
  if (family === 0) {
    if (channels > 2) throw new OggOpusError('OpusHead: mapping family 0 with more than 2 channels');
    streams = 1;
    coupled = channels - 1;
    mapping = channels === 1 ? Uint8Array.of(0) : Uint8Array.of(0, 1);
  } else if (family === 1 || family === 255) {
    if (family === 1 && channels > 8) throw new OggOpusError('OpusHead: mapping family 1 with more than 8 channels');
    if (p.length < 21 + channels) throw new OggOpusError('OpusHead: channel mapping table too short');
    streams = p[19];
    coupled = p[20];
    try {
      mapping = checkLayout(channels, streams, coupled, p.subarray(21, 21 + channels));
    } catch (e) {
      throw new OggOpusError(`OpusHead: bad channel mapping (${/** @type {Error} */ (e).message})`);
    }
  } else {
    throw new OggOpusError(`unsupported channel mapping family ${family}`);
  }
  return { version, channels, preSkip, inputSampleRate, outputGain, family, streams, coupled, mapping };
}

/**
 * Write an identification header.
 * @param {OpusHead} h
 */
export function writeOpusHead(h) {
  const table = h.family !== 0;
  const p = new Uint8Array(19 + (table ? 2 + h.channels : 0));
  const v = new DataView(p.buffer);
  p.set(MAGIC_HEAD);
  p[8] = h.version;
  p[9] = h.channels;
  v.setUint16(10, h.preSkip, true);
  v.setUint32(12, h.inputSampleRate, true);
  v.setInt16(16, h.outputGain, true);
  p[18] = h.family;
  if (table) {
    p[19] = h.streams;
    p[20] = h.coupled;
    p.set(h.mapping, 21);
  }
  return p;
}

const utf8 = new TextDecoder('utf-8');
const utf8enc = new TextEncoder();

/**
 * Parse a comment header (RFC 7845 section 5.2).
 * @param {Uint8Array} p
 * @returns {OpusTags}
 */
export function parseOpusTags(p) {
  if (!hasMagic(p, MAGIC_TAGS)) throw new OggOpusError('not an OpusTags packet');
  const v = new DataView(p.buffer, p.byteOffset, p.length);
  let o = 8;
  /** @param {number} n */
  const need = (n) => {
    if (n > p.length - o) throw new OggOpusError('OpusTags truncated');
  };
  need(4);
  const vlen = v.getUint32(o, true);
  o += 4;
  need(vlen);
  const vendor = utf8.decode(p.subarray(o, o + vlen));
  o += vlen;
  need(4);
  const count = v.getUint32(o, true);
  o += 4;
  // Each comment takes at least its 4-byte length.
  if (count > (p.length - o) / 4) throw new OggOpusError('OpusTags truncated');
  /** @type {string[]} */
  const comments = [];
  for (let i = 0; i < count; i++) {
    need(4);
    const len = v.getUint32(o, true);
    o += 4;
    need(len);
    comments.push(utf8.decode(p.subarray(o, o + len)));
    o += len;
  }
  return { vendor, comments };
}

/**
 * Write a comment header.
 * @param {OpusTags} t
 */
export function writeOpusTags(t) {
  const vendor = utf8enc.encode(t.vendor);
  const comments = t.comments.map((c) => utf8enc.encode(c));
  let size = 8 + 4 + vendor.length + 4;
  for (const c of comments) size += 4 + c.length;
  const p = new Uint8Array(size);
  const v = new DataView(p.buffer);
  p.set(MAGIC_TAGS);
  let o = 8;
  v.setUint32(o, vendor.length, true);
  p.set(vendor, o + 4);
  o += 4 + vendor.length;
  v.setUint32(o, comments.length, true);
  o += 4;
  for (const c of comments) {
    v.setUint32(o, c.length, true);
    p.set(c, o + 4);
    o += 4 + c.length;
  }
  return p;
}

// --- reader -----------------------------------------------------------------------

const MAX_TAGS = 16 << 20;
const MAX_PACKET_PER_STREAM = 61440;
const MAX_FRAME = 5760;
/** The default for the readers' maxChannels option. */
const DEFAULT_MAX_CHANNELS = 8;
/** The default for decodeOggOpus's maxSamples option: 10 minutes at 48 kHz. */
const DEFAULT_MAX_SAMPLES = 48000 * 600;

/**
 * The readers' options, checked.
 * @param {{ maxChannels?: number, maxSamples?: number } | undefined} opts
 */
function readerOptions(opts) {
  if (opts === undefined) opts = {};
  if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
  const maxChannels = opts.maxChannels === undefined ? DEFAULT_MAX_CHANNELS : opts.maxChannels;
  if (typeof maxChannels !== 'number' || !Number.isInteger(maxChannels) || maxChannels < 1 || maxChannels > 255) {
    throw new RangeError('maxChannels must be an integer from 1 to 255');
  }
  const maxSamples = opts.maxSamples === undefined ? DEFAULT_MAX_SAMPLES : opts.maxSamples;
  if (typeof maxSamples !== 'number' || !(maxSamples >= 0) || !(Number.isInteger(maxSamples) || maxSamples === Infinity)) {
    throw new RangeError('maxSamples must be a non-negative integer or Infinity');
  }
  return { maxChannels, maxSamples };
}

/**
 * The streaming Ogg Opus reader.
 */
export class OggOpusReader {
  /**
   * @param {object} [opts]
   * @param {number} [opts.maxChannels] the most output channels accepted
   *   (default 8; a stream with more is refused with an OggOpusError)
   */
  constructor(opts) {
    /** The most output channels accepted. @readonly */
    this.maxChannels = readerOptions(opts).maxChannels;
    /** The identification header, once read. @type {OpusHead | null} */
    this.head = null;
    /** The comment header, once read. @type {OpusTags | null} */
    this.tags = null;
    /** Serial number of the logical stream decoded. @type {number | null} */
    this.serial = null;
    /** Samples per channel output so far (48 kHz). */
    this.samples = 0;
    /** True once the last page of the stream (EOS) has been read. */
    this.ended = false;
    this.buf = new Uint8Array(0);
    this.bufLen = 0;
    this.started = false;
    this.inBos = true;
    this.failed = /** @type {OggOpusError | null} */ (null);
    /** @type {Set<number>} */
    this.otherSerials = new Set();
    this.nextSeq = 0;
    /** @type {Uint8Array[]} parts of a packet continued on the next page */
    this.partial = [];
    this.partialLen = 0;
    this.headerPackets = 0;
    this.prevGp = 0;
    this.pcmStart = -1;
    this.discard = 0;
    this.decoder = /** @type {OpusMultistreamDecoder | null} */ (null);
    this.pcm = new Float32Array(0);
    this.maxPacket = MAX_TAGS;
    /** Count samples without decoding (decodeOggOpus's first pass). */
    this.dry = false;
    /**
     * decodeOggOpus's second pass: the output arrays (one per channel); the
     * blocks are views into them, decoded in place.
     * @type {Float32Array[] | null}
     */
    this.target = null;
  }

  /**
   * Feed bytes; returns the audio of the pages completed by them, one block
   * per page that had audio: an array with one Float32Array per channel
   * (48 kHz). Throws an OggOpusError on malformed input (and on every
   * later call).
   * @param {Uint8Array} chunk
   * @returns {Float32Array[][]}
   */
  push(chunk) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError('chunk must be a Uint8Array');
    if (this.failed) throw this.failed;
    /** @type {Float32Array[][]} */
    const out = [];
    if (this.ended) return out;
    try {
      let src = chunk;
      let off = 0;
      let end = chunk.length;
      if (this.bufLen > 0) {
        // Complete the buffered page first (at most one page is buffered).
        const want = Math.min(chunk.length, MAX_PAGE - this.bufLen);
        this.buf.set(chunk.subarray(0, want), this.bufLen);
        const total = this.bufLen + want;
        const r = parsePage(this.buf, 0, total);
        if (r === null) {
          this.bufLen = total;
          return out;
        }
        const used = r.size - this.bufLen;
        this.bufLen = 0;
        this.page(r.page, out);
        off = used;
        if (this.ended) return out;
      }
      while (off < end) {
        const r = parsePage(src, off, end);
        if (r === null) break;
        off += r.size;
        this.page(r.page, out);
        if (this.ended) return out;
      }
      if (off < end) {
        if (this.buf.length < MAX_PAGE) this.buf = new Uint8Array(MAX_PAGE);
        this.buf.set(src.subarray(off, end), 0);
        this.bufLen = end - off;
      }
      return out;
    } catch (e) {
      this.failed = e instanceof OggOpusError ? e : new OggOpusError(/** @type {Error} */ (e).message);
      throw this.failed;
    }
  }

  /**
   * The end of the input: throws if the stream was incomplete (no headers,
   * a page cut short, no end-of-stream page).
   */
  end() {
    if (this.failed) throw this.failed;
    if (this.ended) return;
    let msg;
    if (this.bufLen > 0) msg = 'truncated Ogg page';
    else if (this.head === null) msg = this.started ? 'no Opus stream found' : 'empty input';
    else if (this.tags === null) msg = 'missing OpusTags header';
    else msg = 'stream ends without its last page (EOS)';
    this.failed = new OggOpusError(msg);
    throw this.failed;
  }

  /**
   * One page.
   * @param {OggPage} pg
   * @param {Float32Array[][]} out
   */
  page(pg, out) {
    this.started = true;
    if (pg.flags & FLAG_BOS) {
      if (!this.inBos) {
        // A new logical stream after the beginning: a multiplexed stream
        // starting late (not allowed) or another link of a chain before
        // ours ended.
        if (pg.serial === this.serial) throw new OggOpusError('second BOS page for the same stream');
        this.otherSerials.add(pg.serial);
        return;
      }
      if (this.serial === null && pg.lacing.length > 0 && hasMagic(pg.body, MAGIC_HEAD)) {
        this.serial = pg.serial;
        this.nextSeq = pg.sequence;
      } else {
        if (pg.serial === this.serial) throw new OggOpusError('second BOS page for the same stream');
        this.otherSerials.add(pg.serial);
        return;
      }
    } else if (this.inBos) {
      this.inBos = false;
      if (this.serial === null) throw new OggOpusError('no Opus stream found');
    }
    if (pg.serial !== this.serial) {
      if (this.otherSerials.has(pg.serial)) return;
      throw new OggOpusError('page of an unknown logical stream');
    }
    if (pg.sequence !== this.nextSeq) throw new OggOpusError('missing or out-of-order Ogg page');
    this.nextSeq = (this.nextSeq + 1) >>> 0;
    const continued = (pg.flags & FLAG_CONTINUED) !== 0;
    if (continued !== this.partial.length > 0) {
      throw new OggOpusError(continued ? 'continued packet with nothing to continue' : 'packet cut short by the next page');
    }
    /** @type {Uint8Array[]} */
    const packets = [];
    let o = 0;
    let segStart = 0;
    for (let i = 0; i < pg.lacing.length; i++) {
      o += pg.lacing[i];
      if (pg.lacing[i] < 255) {
        packets.push(this.finishPacket(pg.body.subarray(segStart, o)));
        segStart = o;
      }
    }
    if (segStart < o || (pg.lacing.length > 0 && pg.lacing[pg.lacing.length - 1] === 255)) {
      this.addPartial(pg.body.subarray(segStart, o));
    }
    const eos = (pg.flags & FLAG_EOS) !== 0;
    // Header packets
    let first = 0;
    while (this.headerPackets < 2 && first < packets.length) {
      const p = packets[first++];
      if (this.headerPackets === 0) {
        if (!(pg.flags & FLAG_BOS) || packets.length !== 1 || this.partial.length > 0) {
          throw new OggOpusError('OpusHead must be alone on the first page');
        }
        if (pg.granule !== 0) throw new OggOpusError('OpusHead page with a non-zero granule position');
        this.head = parseOpusHead(p);
        const h = this.head;
        if (h.channels > this.maxChannels) throw new OggOpusError(`OpusHead: ${h.channels} channels, more than maxChannels (${this.maxChannels})`);
        this.decoder = new OpusMultistreamDecoder({ channels: h.channels, streams: h.streams, coupled: h.coupled, mapping: h.mapping });
        this.decoder.setGain(h.outputGain);
        this.pcm = new Float32Array(MAX_FRAME * h.channels);
        this.maxPacket = MAX_TAGS;
        this.discard = h.preSkip;
      } else {
        this.tags = parseOpusTags(p);
        if (first !== packets.length || this.partial.length > 0) throw new OggOpusError('audio must start on a new page after OpusTags');
        this.maxPacket = MAX_PACKET_PER_STREAM * /** @type {OpusHead} */ (this.head).streams;
      }
      this.headerPackets++;
    }
    if (this.headerPackets < 2) {
      if (eos) throw new OggOpusError('stream ends inside its headers');
      return;
    }
    if (first === packets.length) {
      // No audio packet finished on this page.
      if (eos) {
        if (this.partial.length > 0) throw new OggOpusError('stream ends inside a packet');
        if (this.pcmStart < 0 && /** @type {OpusHead} */ (this.head).preSkip > 0) throw new OggOpusError('pre-skip longer than the stream');
        this.ended = true;
      }
      return;
    }
    if (pg.granule === NO_GRANULE) throw new OggOpusError('page with finished packets but no granule position');
    this.audio(packets, first, pg.granule, eos, out);
    if (eos) {
      if (this.partial.length > 0) throw new OggOpusError('stream ends inside a packet');
      this.ended = true;
    }
  }

  /**
   * Add a packet part that continues on the next page.
   * @param {Uint8Array} part
   */
  addPartial(part) {
    this.partialLen += part.length;
    if (this.partialLen > this.maxPacket) throw new OggOpusError('packet too large');
    this.partial.push(part.slice());
  }

  /**
   * The last part of a packet: the whole packet.
   * @param {Uint8Array} part
   */
  finishPacket(part) {
    if (this.partial.length === 0) {
      if (part.length > this.maxPacket) throw new OggOpusError('packet too large');
      return part;
    }
    const len = this.partialLen + part.length;
    if (len > this.maxPacket) throw new OggOpusError('packet too large');
    const p = new Uint8Array(len);
    let o = 0;
    for (const q of this.partial) {
      p.set(q, o);
      o += q.length;
    }
    p.set(part, o);
    this.partial = [];
    this.partialLen = 0;
    return p;
  }

  /**
   * Decode the audio packets finished on one page, trim and output them.
   * Each packet is decoded straight into the page's output block (the
   * durations the packets announce give the block's size first).
   * @param {Uint8Array[]} packets
   * @param {number} first
   * @param {number} granule
   * @param {boolean} eos
   * @param {Float32Array[][]} out
   */
  audio(packets, first, granule, eos, out) {
    const h = /** @type {OpusHead} */ (this.head);
    const C = h.channels;
    let duration = 0;
    for (let k = first; k < packets.length; k++) {
      const p = packets[k];
      const n = p.length > 0 ? getNbSamples(p, p.length, 48000) : 0;
      // A packet that announces no valid duration does not decode either:
      // decoding in order reports the first error.
      if (!(n > 0 && n <= MAX_FRAME)) {
        if (this.dry) throw new OggOpusError('audio packet does not decode');
        this.decodeAll(packets, first, -1, -1, null);
        throw new OggOpusError('audio packet does not decode');
      }
      duration += n;
    }
    /** @type {string | null} an error found before decoding: reported after the decode errors */
    let err = null;
    if (this.pcmStart < 0) {
      // The first page with a finished packet sets the start offset.
      let start = granule - duration;
      if (start < 0) {
        if (!eos) err = 'first audio page: granule position smaller than its audio';
        // End trimming on the only page: the start offset is zero.
        start = 0;
        if (err === null && granule < h.preSkip) err = 'granule position inside the pre-skip';
      }
      this.pcmStart = start;
      this.prevGp = start;
    } else if (granule < this.prevGp) {
      err = 'granule position goes backwards';
    }
    let keep = duration;
    if (err === null && eos && granule - this.pcmStart < h.preSkip) err = 'pre-skip longer than the stream';
    if (err !== null) {
      if (!this.dry) this.decodeAll(packets, first, -1, -1, null);
      throw new OggOpusError(err);
    }
    if (eos && granule - this.prevGp < duration) keep = granule - this.prevGp;
    this.prevGp = granule;
    // Drop the pre-skip, then emit what is kept.
    const skip = Math.min(this.discard, keep);
    this.discard -= skip;
    const n = keep - skip;
    if (this.dry) {
      if (n > 0) this.samples += n;
      return;
    }
    /** @type {Float32Array[] | null} */
    let block = null;
    if (n > 0) {
      const t = this.target;
      if (t !== null) {
        if (t.length !== C || this.samples + n > t[0].length) throw new OggOpusError('internal error: the stream decodes longer than its first pass');
        block = t.map((x) => x.subarray(this.samples, this.samples + n));
      } else {
        block = [];
        for (let c = 0; c < C; c++) block.push(new Float32Array(n));
      }
    }
    this.decodeAll(packets, first, skip, n, block);
    if (block === null) return;
    this.samples += n;
    out.push(block);
  }

  /**
   * Decode the packets in order (every one: the decoder's state must go
   * through all of them) and copy the samples [skip, skip + n) of the
   * page into block. Throws on the first packet that does not decode.
   * @param {Uint8Array[]} packets
   * @param {number} first
   * @param {number} skip
   * @param {number} n
   * @param {Float32Array[] | null} block
   */
  decodeAll(packets, first, skip, n, block) {
    const dec = /** @type {OpusMultistreamDecoder} */ (this.decoder);
    const C = /** @type {OpusHead} */ (this.head).channels;
    const pcm = this.pcm;
    let pos = 0; // samples of the page so far
    for (let k = first; k < packets.length; k++) {
      const p = packets[k];
      if (p.length === 0) throw new OggOpusError('empty audio packet');
      const got = dec.decodeFloat(p, p.length, pcm, MAX_FRAME, 0);
      if (got < 0) throw new OggOpusError(`audio packet does not decode (error ${got})`);
      if (block === null) continue;
      if (got !== getNbSamples(p, p.length, 48000)) throw new OggOpusError('audio packet decodes to another length than it announces');
      const i0 = Math.max(0, skip - pos);
      const i1 = Math.min(got, skip + n - pos);
      for (let i = i0, w = pos + i0 - skip; i < i1; i++, w++) for (let c = 0; c < C; c++) block[c][w] = pcm[i * C + c];
      pos += got;
    }
  }
}

// --- live reader --------------------------------------------------------------------

/** The longest gap filled in (samples at 48 kHz): 10 s. A longer gap is skipped. */
const MAX_CONCEAL = 480000;
/**
 * The most real concealment (the decoder's PLC) for one gap: 120 ms. The
 * rest of a longer gap is a 'gap' event (silence the caller fills in).
 */
const CONCEAL_PLC_MAX = 5760;
/** Concealment budget earned per input byte, in channel-samples. */
const CONCEAL_PER_BYTE = 256;
/** The most concealment budget kept, per channel the reader accepts: 480 ms. */
const CONCEAL_BUDGET_PER_CHANNEL = 4 * CONCEAL_PLC_MAX;
/** What starting a link's decoders costs, per Opus stream, charged to the concealment budget (channel-samples). */
const LINK_COST_PER_STREAM = 4800;
/** Resync budget: CRC bytes of failed candidate pages allowed per input byte. */
const RESYNC_BUDGET_PER_BYTE = 64;

/**
 * @typedef {object} LiveLinkEvent a new link (logical stream) starts: its headers have been read
 * @property {'link'} type
 * @property {number} link index of the link, from 0
 * @property {number} serial
 * @property {OpusHead} head
 * @property {OpusTags | null} tags null when the comment header was lost
 */

/**
 * @typedef {object} LiveAudioEvent the audio of one page
 * @property {'audio'} type
 * @property {number} link
 * @property {Float32Array[]} pcm one Float32Array per channel of the link (48 kHz)
 * @property {number} concealed samples per channel in pcm made by packet loss concealment
 */

/**
 * @typedef {object} LiveGapEvent silence in the timeline that the reader does not make: the
 * part of a gap beyond the concealment (120 ms at most, less when the concealment budget is spent),
 * or of a packet that does not decode beyond the concealment budget
 * @property {'gap'} type
 * @property {number} link
 * @property {number} samples samples per channel of silence (48 kHz)
 */

/**
 * The live Ogg Opus reader: for streams that may be damaged, cut, joined
 * late or chained (radio, a recording still being written). It never
 * throws on the stream's content:
 *  * bytes that are not a valid page are skipped up to the next valid page
 *    (resync);
 *  * a missing page (a gap in the page sequence numbers), a packet cut by a
 *    lost page or a packet that does not decode is handed to the decoder as
 *    lost: the decoder conceals it, and the length is taken from the granule
 *    positions, so the timeline keeps its sample count where it can (at
 *    most 10 s per gap). The decoder's concealment covers at most 120 ms
 *    of a gap; the rest is a 'gap' event (silence, not made by the
 *    reader). Concealment is charged to a budget earned by the valid pages
 *    (256 channel-samples per byte, at most 480 ms per accepted channel kept):
 *    when it is spent, the rest of a gap, or of a packet that does not
 *    decode, is a 'gap' event. Only lost packets are
 *    concealed: an empty packet does not stand for a gap;
 *  * duplicated pages are dropped;
 *  * a new beginning-of-stream page with an OpusHead starts a new link (a
 *    chained stream): a 'link' event tells the caller, and the decoder is
 *    made for its channel layout at its first audio page, charged to the
 *    concealment budget (audio pages are dropped while the budget is
 *    short); a link with more channels than maxChannels (default 8) is
 *    ignored;
 *  * reading starts at the first OpusHead: a stream joined after its
 *    headers is skipped until the next link starts;
 *  * no end-of-stream page is needed, and end() never throws.
 * Memory is bounded (two pages of input, one packet of at most 61440 bytes
 * per Opus stream, a comment header of at most 16 MiB, one page's audio).
 * The work per input byte is bounded by budgets: the resync's CRC checks,
 * the concealment and the decoders made for new links. The audio of one
 * page is what its packets decode to (up to 120 ms from a packet of a few
 * bytes, as Opus allows), at most maxChannels channels.
 *
 *   const live = new OggOpus.LiveReader();
 *   for (const ev of live.push(chunk)) {
 *     if (ev.type === 'link') setup(ev.head.channels, ev.tags);
 *     else if (ev.type === 'gap') silence(ev.samples);
 *     else play(ev.pcm);
 *   }
 */
export class OggOpusLiveReader {
  /**
   * @param {object} [opts]
   * @param {number} [opts.maxChannels] the most output channels accepted
   *   (default 8; a link with more is ignored)
   */
  constructor(opts) {
    /** The most output channels accepted. @readonly */
    this.maxChannels = readerOptions(opts).maxChannels;
    /** The current link's identification header. @type {OpusHead | null} */
    this.head = null;
    /** The current link's comment header (null if lost or not read yet). @type {OpusTags | null} */
    this.tags = null;
    /** The current link's serial number. @type {number | null} */
    this.serial = null;
    /** Links started so far. */
    this.links = 0;
    /** Samples per channel output so far (all links, concealment and 'gap' events included). */
    this.samples = 0;
    /** What the reader met so far. */
    this.stats = {
      /** bytes skipped while looking for a valid page */
      bytesSkipped: 0,
      /** pages refused (bad CRC, bad header) */
      badPages: 0,
      /** pages missing (gaps in the sequence numbers) */
      pagesLost: 0,
      /** pages dropped as duplicates or out of order */
      pagesDuplicate: 0,
      /** pages of other logical streams, of a stream joined after its headers, or of a link with more than maxChannels channels */
      pagesIgnored: 0,
      /** audio pages dropped because the budget could not pay for the link's decoders yet */
      pagesBudgetLimited: 0,
      /** audio packets that did not decode, or were cut by a lost page */
      packetsLost: 0,
      /** samples per channel made by concealment */
      samplesConcealed: 0,
      /** samples per channel of gaps too long to conceal */
      samplesSkipped: 0,
      /** samples per channel output as 'gap' events */
      samplesGap: 0,
      /** samples per channel not concealed because the concealment budget was spent ('gap' events or silence instead) */
      samplesBudgetLimited: 0,
    };
    this.buf = new Uint8Array(2 * MAX_PAGE);
    this.bufLen = 0;
    this.budget = 0;
    /** Concealment budget, in channel-samples. */
    this.concealBudget = 0;
    this.concealBudgetMax = CONCEAL_BUDGET_PER_CHANNEL * this.maxChannels;
    this.link = /** @type {LiveLink | null} */ (null);
  }

  /**
   * Feed bytes; returns the events of the pages completed by them.
   * @param {Uint8Array} chunk
   * @returns {(LiveLinkEvent | LiveAudioEvent | LiveGapEvent)[]}
   */
  push(chunk) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError('chunk must be a Uint8Array');
    /** @type {(LiveLinkEvent | LiveAudioEvent | LiveGapEvent)[]} */
    const out = [];
    let i = 0;
    while (i < chunk.length) {
      const k = Math.min(chunk.length - i, this.buf.length - this.bufLen);
      this.buf.set(chunk.subarray(i, i + k), this.bufLen);
      this.bufLen += k;
      this.budget += RESYNC_BUDGET_PER_BYTE * k;
      i += k;
      this.scan(out);
    }
    return out;
  }

  /**
   * The end of the input. Never throws; returns no more events (every page
   * is handled as soon as it is complete): an unfinished page or packet is
   * dropped.
   * @returns {(LiveLinkEvent | LiveAudioEvent | LiveGapEvent)[]}
   */
  end() {
    if (this.bufLen > 0) {
      this.stats.bytesSkipped += this.bufLen;
      this.bufLen = 0;
    }
    if (this.link) {
      this.link.partial = [];
      this.link.partialLen = 0;
    }
    return [];
  }

  /**
   * Handle the complete pages in the buffer, skipping what is not a page.
   * @param {(LiveLinkEvent | LiveAudioEvent | LiveGapEvent)[]} out
   */
  scan(out) {
    const b = this.buf;
    let off = 0;
    const end = this.bufLen;
    while (off < end) {
      // Find the capture pattern.
      let at = off;
      while (at + 4 <= end && !(b[at] === 0x4f && b[at + 1] === 0x67 && b[at + 2] === 0x67 && b[at + 3] === 0x53)) at++;
      if (at + 4 > end) {
        // Keep a possible start of "OggS".
        const keep = Math.min(3, end - off);
        this.stats.bytesSkipped += end - keep - off;
        off = end - keep;
        break;
      }
      this.stats.bytesSkipped += at - off;
      off = at;
      /** @type {{ page: OggPage, size: number } | null} */
      let r;
      try {
        r = parsePage(b, off, end);
      } catch {
        // Not a valid page: skip its capture pattern, or, once the resync
        // work is over budget, the whole span it claims.
        this.stats.badPages++;
        const claimed = claimedSize(b, off, end);
        this.budget -= claimed;
        let skip = 1;
        if (this.budget < 0) {
          skip = Math.max(1, Math.min(claimed, end - off));
          this.budget = 0;
        }
        this.stats.bytesSkipped += skip;
        off += skip;
        continue;
      }
      if (r === null) break; // incomplete: wait for more bytes
      off += r.size;
      // The concealment budget is earned by the bytes of valid pages, as
      // they are handled (so that a large chunk does not overflow the cap).
      this.concealBudget = Math.min(this.concealBudget + CONCEAL_PER_BYTE * r.size, this.concealBudgetMax);
      this.page(r.page, out);
    }
    if (off > 0) {
      b.copyWithin(0, off, end);
      this.bufLen = end - off;
    }
  }

  /**
   * One valid page.
   * @param {OggPage} pg
   * @param {(LiveLinkEvent | LiveAudioEvent | LiveGapEvent)[]} out
   */
  page(pg, out) {
    let link = this.link;
    if (pg.flags & FLAG_BOS) {
      const isHead = pg.lacing.length > 0 && hasMagic(pg.body, MAGIC_HEAD);
      // A new link: an Opus BOS page once the current link has audio pages
      // or has ended, or the first one. Other BOS pages (other streams
      // multiplexed into the link, a repeated BOS page) are ignored.
      if (isHead && (link === null || link.audioPages > 0 || link.ended)) {
        this.startLink(pg);
      } else {
        if (link !== null && pg.serial === link.serial) this.stats.pagesDuplicate++;
        else this.stats.pagesIgnored++;
      }
      return;
    }
    if (link === null || pg.serial !== link.serial || link.ended) {
      this.stats.pagesIgnored++;
      return;
    }
    const d = (pg.sequence - link.nextSeq) >>> 0;
    let lostBefore = false;
    if (d >= 0x80000000) {
      // An old page again (or out of order): drop it.
      this.stats.pagesDuplicate++;
      return;
    }
    if (d > 0) {
      this.stats.pagesLost += d;
      lostBefore = true;
      if (link.partial.length > 0) this.stats.packetsLost++;
      link.partial = [];
      link.partialLen = 0;
    }
    link.nextSeq = (pg.sequence + 1) >>> 0;
    link.audioPages++;
    const continued = (pg.flags & FLAG_CONTINUED) !== 0;
    let dropFirst = false;
    if (continued && link.partial.length === 0) {
      // The start of this packet was lost.
      dropFirst = true;
      if (!lostBefore) this.stats.packetsLost++;
    } else if (!continued && link.partial.length > 0) {
      this.stats.packetsLost++;
      link.partial = [];
      link.partialLen = 0;
    }
    /** @type {(Uint8Array | null)[]} null: a packet lost (its start was on a lost page) */
    const packets = [];
    let o = 0;
    let segStart = 0;
    for (let i = 0; i < pg.lacing.length; i++) {
      o += pg.lacing[i];
      if (pg.lacing[i] < 255) {
        if (dropFirst) {
          dropFirst = false;
          link.partial = [];
          link.partialLen = 0;
          packets.push(null);
        } else {
          packets.push(link.finish(pg.body.subarray(segStart, o)));
        }
        segStart = o;
      }
    }
    if (segStart < o || (pg.lacing.length > 0 && pg.lacing[pg.lacing.length - 1] === 255)) {
      if (!dropFirst && !link.add(pg.body.subarray(segStart, o))) this.stats.packetsLost++;
    }
    const eos = (pg.flags & FLAG_EOS) !== 0;
    let first = 0;
    if (link.needTags) {
      while (first < packets.length && packets[first] === null) first++;
      if (first < packets.length) {
        const p = /** @type {Uint8Array} */ (packets[first]);
        if (hasMagic(p, MAGIC_TAGS)) {
          try {
            this.tags = parseOpusTags(p);
          } catch {
            this.tags = null;
          }
          first++;
        }
        // (no OpusTags: it was lost; the packet is audio)
        this.headersDone(out);
      } else {
        // Nothing finished on this page.
        if (eos) link.ended = true;
        return;
      }
    }
    if (first < packets.length) this.audio(packets, first, pg.granule, lostBefore, eos, out);
    if (eos) link.ended = true;
  }

  /**
   * A BOS page with an OpusHead: start a new link.
   * @param {OggPage} pg
   */
  startLink(pg) {
    this.link = null;
    this.head = null;
    this.tags = null;
    this.serial = null;
    // OpusHead must be alone on its page.
    if (pg.lacing.length === 0 || pg.lacing[pg.lacing.length - 1] === 255) {
      this.stats.pagesIgnored++;
      return;
    }
    let nPackets = 0;
    for (let i = 0; i < pg.lacing.length; i++) if (pg.lacing[i] < 255) nPackets++;
    let head;
    try {
      if (nPackets !== 1) throw new OggOpusError('OpusHead must be alone on the first page');
      head = parseOpusHead(pg.body);
    } catch {
      this.stats.pagesIgnored++;
      return;
    }
    if (head.channels > this.maxChannels) {
      this.stats.pagesIgnored++;
      return;
    }
    this.head = head;
    this.serial = pg.serial;
    // The decoders are made at the link's first audio page (makeDecoder).
    this.link = new LiveLink(pg.serial, (pg.sequence + 1) >>> 0, head);
  }

  /**
   * Make the current link's decoder, if the concealment budget pays for
   * it (its cost grows with the number of streams).
   * @returns {boolean} false: not now (budget short)
   */
  makeDecoder() {
    const link = /** @type {LiveLink} */ (this.link);
    const h = link.head;
    const cost = LINK_COST_PER_STREAM * h.streams;
    if (this.concealBudget < cost) return false;
    this.concealBudget -= cost;
    const decoder = new OpusMultistreamDecoder({ channels: h.channels, streams: h.streams, coupled: h.coupled, mapping: h.mapping });
    decoder.setGain(h.outputGain);
    link.decoder = decoder;
    link.pcm = new Float32Array(MAX_FRAME * h.channels);
    return true;
  }

  /**
   * The headers of the current link are read: tell the caller.
   * @param {(LiveLinkEvent | LiveAudioEvent | LiveGapEvent)[]} out
   */
  headersDone(out) {
    const link = /** @type {LiveLink} */ (this.link);
    link.needTags = false;
    link.maxPacket = MAX_PACKET_PER_STREAM * link.head.streams;
    link.index = this.links++;
    out.push({ type: 'link', link: link.index, serial: link.serial, head: link.head, tags: this.tags });
  }

  /**
   * Decode the audio packets finished on one page (null: lost), conceal
   * what is missing, trim and output. The page's timeline is the
   * concealment of a gap before it (real concealment first, then the rest
   * of the gap as a 'gap' event), then its packets; each is decoded or
   * concealed straight into the output block.
   * @param {(Uint8Array | null)[]} packets
   * @param {number} first
   * @param {number} granule
   * @param {boolean} lostBefore pages were lost just before this one
   * @param {boolean} eos
   * @param {(LiveLinkEvent | LiveAudioEvent | LiveGapEvent)[]} out
   */
  audio(packets, first, granule, lostBefore, eos, out) {
    const link = /** @type {LiveLink} */ (this.link);
    if (link.decoder === null && !this.makeDecoder()) {
      this.stats.pagesBudgetLimited++;
      return;
    }
    const dec = /** @type {OpusMultistreamDecoder} */ (link.decoder);
    const h = link.head;
    const C = h.channels;
    // The durations the packets announce (0: unknown).
    const durs = link.durs;
    durs.length = 0;
    let known = 0;
    let lost = 0; // packets known lost (cut by a lost page, or malformed) whose length is unknown
    for (let k = first; k < packets.length; k++) {
      const p = packets[k];
      let n = 0;
      if (p !== null && p.length > 0) {
        n = getNbSamples(p, p.length, 48000);
        if (!(n > 0 && n <= MAX_FRAME)) n = 0;
      }
      if (p === null || (p.length > 0 && n === 0)) lost++;
      durs.push(n);
      known += n;
    }
    let lead = 0; // samples to conceal before the page's first packet
    let trim = 0; // samples to drop at the start (overlap with what was output)
    if (granule !== NO_GRANULE) {
      if (link.pcmStart < 0 && lostBefore) {
        // The first audio pages were lost: the stream is taken to start at
        // granule position 0, and what is missing before this page is
        // concealed.
        link.pcmStart = 0;
        link.prevGp = 0;
        link.discard = h.preSkip;
        lead = Math.max(0, granule - known);
      } else if (link.pcmStart < 0) {
        // The first page with a finished packet sets the start offset.
        link.pcmStart = Math.max(0, granule - known);
        link.prevGp = link.pcmStart;
        link.discard = h.preSkip;
      } else {
        const gap = granule - known - link.prevGp;
        if (gap > 0) {
          // Lost pages, or lost packets of unknown length, fill the gap;
          // nothing else does.
          if (lostBefore || lost > 0) lead = gap;
        } else if (gap < 0 && !eos) {
          // Overlap with what was output (a bad granule position): drop it.
          trim = Math.min(-gap, known);
        }
      }
    } else if (link.pcmStart < 0) {
      link.pcmStart = 0;
      link.prevGp = 0;
      link.discard = h.preSkip;
    }
    // The gap before the page: at most 10 s (the rest is skipped), real
    // concealment for at most 120 ms of it as the budget allows, a 'gap'
    // event for the rest.
    const leadKept = Math.min(lead, MAX_CONCEAL);
    this.stats.samplesSkipped += lead - leadKept;
    const plcWanted = Math.min(leadKept, CONCEAL_PLC_MAX);
    const plc = Math.min(plcWanted, Math.floor(this.concealBudget / C));
    this.concealBudget -= plc * C;
    this.stats.samplesBudgetLimited += plcWanted - plc;
    const gapN = leadKept - plc;
    let total = leadKept;
    for (let k = first; k < packets.length; k++) total += durs[k - first];
    let keep = total;
    if (granule !== NO_GRANULE) {
      // End trimming on the last page.
      if (eos && granule - link.prevGp < keep) keep = Math.max(0, granule - link.prevGp);
      link.prevGp = Math.max(link.prevGp, granule);
    } else {
      link.prevGp += total;
    }
    // Drop the overlap and the pre-skip; [ws, we) of the page's timeline is output.
    trim = Math.min(trim, keep);
    const pre = Math.min(link.discard, keep - trim);
    link.discard -= pre;
    const ws = trim + pre;
    const we = keep;
    // The output, in timeline order: audio blocks and 'gap' events, cut to
    // [ws, we). A page with no gap is one block (made at its final size);
    // a gap (the rest of the gap before the page, or the part of a packet
    // that does not decode beyond the concealment budget) ends the block
    // and starts a 'gap' event; after a packet's gap, each packet of the
    // page gets its own block.
    /** @type {({ pcm: Float32Array[], concealed: number } | { gap: number })[]} */
    const evs = [];
    /** @type {{ pcm: Float32Array[], start: number, end: number, concealed: number } | null} */
    let cur = null;
    /** @param {number} start @param {number} end */
    const open = (start, end) => {
      start = Math.max(start, ws);
      end = Math.min(end, we);
      cur = end > start ? { pcm: /** @type {Float32Array[]} */ (makeBlock(C, end - start)), start, end, concealed: 0 } : null;
    };
    /** End the current block at upTo (what is filled is output). @param {number} upTo */
    const close = (upTo) => {
      if (cur === null) return;
      const len = Math.min(upTo, cur.end) - cur.start;
      if (len > 0) {
        const pcm = len === cur.end - cur.start ? cur.pcm : cur.pcm.map((x) => x.subarray(0, len));
        evs.push({ pcm, concealed: Math.min(cur.concealed, len) });
      }
      cur = null;
    };
    /** A gap over [from, to) of the timeline. @param {number} from @param {number} to */
    const gapOver = (from, to) => {
      const len = Math.min(to, we) - Math.max(from, ws);
      if (len <= 0) return;
      const last = evs[evs.length - 1];
      if (last !== undefined && 'gap' in last) last.gap += len;
      else evs.push({ gap: len });
    };
    let pos = 0; // the timeline position of what is made next
    /**
     * Put len interleaved samples of src at the timeline position pos.
     * @param {Float32Array} src
     * @param {number} len
     */
    const put = (src, len) => {
      if (cur !== null) {
        const blk = cur.pcm;
        const i0 = Math.max(0, cur.start - pos);
        const i1 = Math.min(len, cur.end - pos);
        for (let i = i0, w = pos + i0 - cur.start; i < i1; i++, w++) for (let c = 0; c < C; c++) blk[c][w] = src[i * C + c];
      }
      pos += len;
    };
    if (gapN > 0) {
      open(0, plc);
      if (cur !== null) cur.concealed += this.conceal(plc, put);
      else this.conceal(plc, put);
      close(pos);
      gapOver(plc, plc + gapN);
      pos += gapN;
      open(pos, total);
    } else {
      open(0, total);
      const made = this.conceal(plc, put);
      if (cur !== null) cur.concealed += made;
    }
    let split = false; // a packet's gap was output: one block per packet from here
    for (let k = first; k < packets.length; k++) {
      const p = packets[k];
      const n = durs[k - first];
      if (p === null || n === 0) {
        if (p !== null) this.stats.packetsLost++;
        continue;
      }
      if (split) {
        close(pos);
        open(pos, pos + n);
      }
      const got = dec.decodeFloat(p, p.length, link.pcm, MAX_FRAME, 0);
      if (got < 0) {
        this.stats.packetsLost++;
        // Concealed as far as the budget allows; the rest is a gap.
        const m = Math.min(n, Math.floor(this.concealBudget / C));
        this.concealBudget -= m * C;
        this.stats.samplesBudgetLimited += n - m;
        const made = this.conceal(m, put);
        if (cur !== null) cur.concealed += made;
        if (made < n) {
          close(pos);
          gapOver(pos, pos + n - made);
          pos += n - made;
          split = true;
        }
      } else {
        put(link.pcm, Math.min(got, n));
        pos += n - Math.min(got, n);
      }
    }
    close(we);
    for (const ev of evs) {
      if ('gap' in ev) {
        this.samples += ev.gap;
        this.stats.samplesGap += ev.gap;
        out.push({ type: 'gap', link: link.index, samples: ev.gap });
      } else {
        this.samples += ev.pcm[0].length;
        out.push({ type: 'audio', link: link.index, pcm: ev.pcm, concealed: ev.concealed });
      }
    }
  }

  /**
   * Conceal n samples per channel with the decoder's PLC (whole 2.5 ms
   * steps, the last one cut to what is wanted), handing them to put.
   * @param {number} n
   * @param {(src: Float32Array, len: number) => void} put
   * @returns {number} samples made
   */
  conceal(n, put) {
    const link = /** @type {LiveLink} */ (this.link);
    const dec = /** @type {OpusMultistreamDecoder} */ (link.decoder);
    let todo = n;
    let made = 0;
    while (todo > 0) {
      const step = Math.min(MAX_FRAME, Math.ceil(todo / 120) * 120);
      const got = dec.decodeFloat(null, 0, link.pcm, step, 0);
      if (got <= 0) break;
      const use = Math.min(got, todo);
      put(link.pcm, use);
      todo -= use;
      made += use;
    }
    this.stats.samplesConcealed += made;
    return made;
  }
}

/**
 * An output block: one Float32Array of n samples per channel, or null if n <= 0.
 * @param {number} C
 * @param {number} n
 */
function makeBlock(C, n) {
  if (!(n > 0)) return null;
  /** @type {Float32Array[]} */
  const block = [];
  for (let c = 0; c < C; c++) block.push(new Float32Array(n));
  return block;
}

/** One link of a live stream. */
class LiveLink {
  /**
   * @param {number} serial
   * @param {number} nextSeq
   * @param {OpusHead} head
   */
  constructor(serial, nextSeq, head) {
    this.serial = serial;
    this.nextSeq = nextSeq;
    this.head = head;
    /** Made at the first audio page. @type {OpusMultistreamDecoder | null} */
    this.decoder = null;
    this.index = -1;
    this.needTags = true;
    this.ended = false;
    this.audioPages = 0;
    /** @type {Uint8Array[]} */
    this.partial = [];
    this.partialLen = 0;
    this.maxPacket = MAX_TAGS;
    this.pcmStart = -1;
    this.prevGp = 0;
    this.discard = 0;
    this.pcm = new Float32Array(0);
    /** @type {number[]} */
    this.durs = [];
    this.tooLarge = false;
  }

  /**
   * Add a packet part that continues on the next page.
   * @param {Uint8Array} part
   * @returns {boolean} false if the packet grew too large (dropped)
   */
  add(part) {
    if (this.partialLen + part.length > this.maxPacket) {
      this.partial = [];
      this.partialLen = 0;
      this.tooLarge = true;
      return false;
    }
    this.partialLen += part.length;
    this.partial.push(part.slice());
    return true;
  }

  /**
   * The last part of a packet: the whole packet, or null if it was too large.
   * @param {Uint8Array} part
   */
  finish(part) {
    if (this.tooLarge) {
      this.tooLarge = false;
      return null;
    }
    if (this.partial.length === 0) return part.length > this.maxPacket ? null : part;
    const len = this.partialLen + part.length;
    if (len > this.maxPacket) {
      this.partial = [];
      this.partialLen = 0;
      return null;
    }
    const p = new Uint8Array(len);
    let o = 0;
    for (const q of this.partial) {
      p.set(q, o);
      o += q.length;
    }
    p.set(part, o);
    this.partial = [];
    this.partialLen = 0;
    return p;
  }
}

/**
 * The size a page header at b[off] claims (at least the header), for resync.
 * @param {Uint8Array} b @param {number} off @param {number} end
 */
function claimedSize(b, off, end) {
  if (end - off < HEADER_SIZE) return end - off;
  const nseg = b[off + 26];
  if (end - off < HEADER_SIZE + nseg) return end - off;
  let len = HEADER_SIZE + nseg;
  for (let i = 0; i < nseg; i++) len += b[off + HEADER_SIZE + i];
  return Math.min(len, end - off);
}

// --- writer -----------------------------------------------------------------------

/** Most audio on one page (samples at 48 kHz): libopusenc's default page delay, 1 s. */
const MAX_PAGE_SAMPLES = 48000;

/**
 * The streaming Ogg Opus writer (48 kHz input; the CELT-only encoder unless
 * another mode is asked for).
 */
export class OggOpusWriter {
  /**
   * @param {object} opts
   * @param {number} opts.channels 1 to 8
   * @param {number} [opts.sampleRate] the input rate: 48000 only
   * @param {0 | 1 | 255} [opts.family] channel mapping family (default 0 for 1 or 2 channels, else 1)
   * @param {number | 'auto' | 'max'} [opts.bitrate] total, bit/s (default 'auto')
   * @param {number} [opts.frameMs] 2.5, 5, 10 or 20; also 40 and 60 in modes other than 'celt' (default 20)
   * @param {boolean | 'constrained'} [opts.vbr] (default 'constrained')
   * @param {'auto' | 'silk' | 'hybrid' | 'celt'} [opts.mode] the encoder mode, as for OpusEncoder (default 'celt')
   * @param {Partial<OpusTags>} [opts.tags] vendor (default "operarius.js") and "NAME=value" comments
   * @param {number} [opts.serial] the logical stream's serial number (default random)
   */
  constructor(opts) {
    if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
    const channels = opts.channels;
    const sampleRate = opts.sampleRate === undefined ? 48000 : opts.sampleRate;
    if (sampleRate !== 48000) throw new RangeError('sampleRate must be 48000 (no resampler)');
    const family = opts.family === undefined ? (channels <= 2 ? 0 : 1) : opts.family;
    const mode = opts.mode === undefined ? 'celt' : opts.mode;
    this.enc = new OpusMultistreamEncoder({ channels, family, bitrate: opts.bitrate, frameMs: opts.frameMs, vbr: opts.vbr, mode });
    const tags = opts.tags ?? {};
    const vendor = tags.vendor ?? 'operarius.js';
    const comments = tags.comments ?? [];
    if (typeof vendor !== 'string' || !Array.isArray(comments) || !comments.every((c) => typeof c === 'string')) {
      throw new TypeError('tags must be { vendor?: string, comments?: string[] }');
    }
    let serial = opts.serial;
    if (serial === undefined) serial = globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
    if (!Number.isInteger(serial) || serial < 0 || serial > 0xffffffff) throw new RangeError('serial must be a 32-bit unsigned integer');
    /** @readonly */
    this.serial = serial;
    /** @readonly */
    this.channels = channels;
    /** @readonly samples skipped by the decoder at the start (the encoder's delay) */
    this.preSkip = this.enc.lookahead;
    /** @readonly @type {OpusHead} */
    this.head = {
      version: 1, channels, preSkip: this.preSkip, inputSampleRate: sampleRate, outputGain: 0, family,
      streams: this.enc.streams, coupled: this.enc.coupled, mapping: this.enc.mapping,
    };
    this.seq = 0;
    const n = this.enc.frameSize;
    this.frame = Array.from({ length: channels }, () => new Float32Array(n));
    this.fill = 0;
    /** Samples per channel written by the caller. */
    this.samples = 0;
    /** Samples per channel encoded (granule position of the last packet). */
    this.encoded = 0;
    /** @type {Uint8Array[]} */
    this.pagePackets = [];
    this.pageSamples = 0;
    this.pageLacing = 0;
    this.done = false;
    /** @type {Uint8Array[]} */
    this.pending = [
      this.pageOf([writeOpusHead(this.head)], FLAG_BOS, 0),
      ...this.pagesOf(writeOpusTags({ vendor, comments })),
    ];
  }

  /**
   * One page holding whole packets.
   * @param {Uint8Array[]} packets
   * @param {number} flags
   * @param {number} granule
   */
  pageOf(packets, flags, granule) {
    /** @type {number[]} */
    const lacing = [];
    for (const p of packets) {
      let len = p.length;
      while (len >= 255) {
        lacing.push(255);
        len -= 255;
      }
      lacing.push(len);
    }
    return writePage(flags, granule, this.serial, this.seq++, lacing, packets);
  }

  /**
   * The pages of one header packet that may span pages (granule 0).
   * @param {Uint8Array} p
   */
  pagesOf(p) {
    /** @type {Uint8Array[]} */
    const pages = [];
    let o = 0;
    let flags = 0;
    for (;;) {
      const rest = p.length - o;
      if (rest < 255 * 255) {
        pages.push(this.pageOf([p.subarray(o)], flags, 0));
        return pages;
      }
      // A full page of 255 segments of 255 bytes; the packet goes on.
      const lacing = new Array(255).fill(255);
      pages.push(writePage(flags, NO_GRANULE, this.serial, this.seq++, lacing, [p.subarray(o, o + 255 * 255)]));
      o += 255 * 255;
      flags = FLAG_CONTINUED;
    }
  }

  /** The bytes waiting to be returned. */
  take() {
    let len = 0;
    for (const b of this.pending) len += b.length;
    const out = new Uint8Array(len);
    let o = 0;
    for (const b of this.pending) {
      out.set(b, o);
      o += b.length;
    }
    this.pending = [];
    return out;
  }

  /**
   * Add a packet to the current page, flushing pages as needed.
   * @param {Uint8Array} packet
   * @param {number} samples
   */
  addPacket(packet, samples) {
    const lacing = Math.floor(packet.length / 255) + 1;
    if (this.pagePackets.length > 0 && (this.pageLacing + lacing > 255 || this.pageSamples + samples > MAX_PAGE_SAMPLES)) this.flushPage(0);
    this.pagePackets.push(packet);
    this.pageLacing += lacing;
    this.pageSamples += samples;
    this.encoded += samples;
  }

  /** @param {number} flags */
  flushPage(flags) {
    const granule = flags & FLAG_EOS ? this.preSkip + this.samples : this.encoded;
    this.pending.push(this.pageOf(this.pagePackets, flags, granule));
    this.pagePackets = [];
    this.pageLacing = 0;
    this.pageSamples = 0;
  }

  /** Encode the buffered frame. */
  encodeFrame() {
    this.addPacket(this.enc.encode(this.frame), this.enc.frameSize);
    this.fill = 0;
  }

  /**
   * Add audio: one Float32Array per channel (all the same length, any
   * length, 48 kHz). Returns the bytes of the pages finished so far (the
   * first call also returns the header pages).
   * @param {Float32Array[]} channels
   * @returns {Uint8Array}
   */
  write(channels) {
    if (this.done) throw new OggOpusError('write() after end()');
    if (!Array.isArray(channels) || channels.length !== this.channels || !channels.every((c) => c instanceof Float32Array)) {
      throw new TypeError(`channels must be an array of ${this.channels} Float32Array`);
    }
    const len = channels[0].length;
    if (!channels.every((c) => c.length === len)) throw new RangeError('every channel must have the same length');
    const n = this.enc.frameSize;
    let i = 0;
    while (i < len) {
      const k = Math.min(n - this.fill, len - i);
      for (let c = 0; c < this.channels; c++) this.frame[c].set(channels[c].subarray(i, i + k), this.fill);
      this.fill += k;
      i += k;
      if (this.fill === n) this.encodeFrame();
    }
    this.samples += len;
    return this.take();
  }

  /**
   * Finish the stream: encode what is left (padded with silence to cover
   * the encoder's delay) and write the last page (EOS), whose granule
   * position trims the padding. Returns the remaining bytes.
   * @returns {Uint8Array}
   */
  end() {
    if (this.done) throw new OggOpusError('end() called twice');
    this.done = true;
    const total = this.preSkip + this.samples;
    // At least one packet, and enough to cover the delay; the buffered
    // samples go first, then silence.
    while (this.encoded < total) {
      for (let c = 0; c < this.channels; c++) this.frame[c].fill(0, this.fill);
      this.encodeFrame();
    }
    this.flushPage(FLAG_EOS);
    return this.take();
  }
}

// --- one-call API -------------------------------------------------------------------

/**
 * Decode a whole Ogg Opus file. A first pass reads the stream's structure
 * and length without decoding, so that the output is made once at its
 * final size and a stream longer than maxSamples is refused before any
 * decoding; the second pass decodes straight into it.
 * @param {Uint8Array} bytes
 * @param {object} [opts]
 * @param {number} [opts.maxChannels] the most output channels accepted (default 8)
 * @param {number} [opts.maxSamples] the most samples per channel output
 *   (default 28 800 000, 10 minutes; Infinity for no limit); a longer stream is
 *   refused with an OggOpusError
 * @returns {{ channels: Float32Array[], sampleRate: number, tags: OpusTags, head: OpusHead }}
 */
export function decodeOggOpus(bytes, opts) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
  const { maxChannels, maxSamples } = readerOptions(opts);
  // Pass 1: structure and length. If it fails, pass 2 fails too and
  // reports the stream's first error (a packet that does not decode may
  // come before the error pass 1 found).
  const count = new OggOpusReader({ maxChannels });
  count.dry = true;
  let total = -1;
  try {
    count.push(bytes);
    count.end();
    total = count.samples;
  } catch {
    total = -1;
  }
  if (total > maxSamples) throw new OggOpusError(`stream longer than maxSamples (${total} > ${maxSamples} samples per channel)`);
  const r = new OggOpusReader({ maxChannels });
  /** @type {Float32Array[] | null} */
  let channels = null;
  if (total >= 0) {
    channels = Array.from({ length: /** @type {OpusHead} */ (count.head).channels }, () => new Float32Array(total));
    r.target = channels;
  }
  // In chunks, so that the blocks (views into channels) of only one chunk are held.
  for (let at = 0; at < bytes.length; at += MAX_PAGE) r.push(bytes.subarray(at, at + MAX_PAGE));
  r.end();
  if (channels === null || r.samples !== total) throw new OggOpusError('internal error: the two passes disagree');
  return { channels, sampleRate: 48000, tags: /** @type {OpusTags} */ (r.tags), head: /** @type {OpusHead} */ (r.head) };
}

/**
 * Encode audio to a whole Ogg Opus file.
 * @param {Float32Array[]} channels one Float32Array per channel, 48 kHz
 * @param {Omit<ConstructorParameters<typeof OggOpusWriter>[0], 'channels'>} [opts]
 * @returns {Uint8Array}
 */
export function encodeOggOpus(channels, opts = {}) {
  if (!Array.isArray(channels)) throw new TypeError('channels must be an array of Float32Array');
  const w = new OggOpusWriter({ ...opts, channels: channels.length });
  const a = w.write(channels);
  const b = w.end();
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** The Ogg Opus API in one object. */
export const OggOpus = Object.freeze({
  decode: decodeOggOpus,
  encode: encodeOggOpus,
  Reader: OggOpusReader,
  LiveReader: OggOpusLiveReader,
  Writer: OggOpusWriter,
});

export { VORBIS_LAYOUTS };
