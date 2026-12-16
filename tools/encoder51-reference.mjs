// SPDX-License-Identifier: LGPL-3.0-or-later
//
// encoder51-reference.mjs — Gate 5.1 harness: the SILK, hybrid and CELT
// encoder of the modes 'auto', 'silk' and 'hybrid' (encoder.js with silk/
// and celt/, multistream.js) against libopus 1.6.1, and the live Ogg reader
// (ogg.js OggOpusLiveReader) against opusfile. Test-harness helper only: it
// is not part of the library.
//
// libopus encodes through $OPERARIUS_REF/drivers/enc51drv and msdrv the way
// the encoders do (OPUS_APPLICATION_AUDIO, complexity 10, OPUS_SET_FORCE_MODE
// for a forced mode, tonality analysis off); opusfile reads through
// drivers/ogglivedrv (op_open_callbacks with no seek: its streaming mode).
// Sections:
//   1. sweep: mono/stereo x every frame size (2.5 to 60 ms) x the modes
//      'auto', 'silk' and 'hybrid' x CBR/VBR/constrained VBR x 6 to 64
//      kbit/s plus 'auto', 'max' and the 500 bit/s clamp: every packet of
//      the shipped encoder is decoded by libopus (no error, the right sample
//      count, the encoder's final range) and by decoder.js bit for bit like
//      libopus; with the reference build's SSE2 PVQ search installed every
//      packet must be byte-identical to libopus's (final range equal); the
//      packets are counted by mode and bandwidth;
//   2. switch: streams whose bitrate and forced mode change while encoding,
//      so that the encoder switches between SILK, hybrid and CELT (with the
//      redundant CELT frames of a switch) and between bandwidths: the same
//      checks, and the switches counted;
//   3. multistream: mapping families 0, 1 and 255, 1 to 8 channels, 10 to 60
//      ms, the three modes: libopus decodes every packet (no error, the
//      encoder's final range), the JS multistream decoder equals libopus's
//      bit for bit, and with the SSE2 search the packets are
//      byte-identical to libopus's;
//   4. hostile: NaN, infinities, huge, denormal, DC and square input in the
//      three modes: the same checks, plus a time bound per frame;
//   5. live: the live reader against opusfile's streaming mode: clean files
//      (JS-written in every mode, and opusenc's) and chains of 3 or more
//      links with different channel counts must read bit-exactly like
//      opusfile, with the same links; damaged streams (pages dropped,
//      corrupted, duplicated, garbage between pages, a cut last page) and a
//      stream joined after its headers, also on a stream re-paged so that
//      packets run across pages, are reported: samples, concealment and
//      opusfile's result; the JS reader must keep the clean stream's length
//      when pages are lost and conceal exactly the packets with a byte on a
//      lost page (the decoder conceals 120 ms of a gap, a 'gap' event holds
//      the rest), and its audio must equal the clean stream's bit for bit
//      after duplicated pages, garbage between pages and a lost comment
//      page;
//   6. live-hostile: mutated and random streams (Gate 5's hostile files,
//      bit flips, truncations, random bytes, forged pages claiming the
//      largest size) fed whole and in random chunks: the live reader never
//      throws, stays within a time bound and keeps its buffers bounded;
//   7. quality: the shipped encoder against libopus's, both decoded by
//      libopus, at 8, 12, 16, 24 and 32 kbit/s (mode 'auto', constrained
//      VBR, 20 ms): SNR, segmental SNR, log-spectral distance and
//      opus_compare, with the actual bitrate. For information, not gating.
//
// CLI: node tools/encoder51-reference.mjs [--quick] [--fail-fast] [--no-quality]
//   [--write-fixture]
//   --quick: a subset of sections 1-6 and no quality table (used by
//   tools/encoder51-mutations.mjs); --write-fixture: rewrite
//   test/fixtures/encoder51.json (hashes of the shipped encoder's packets
//   for generated signals, all checked against libopus first).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OpusEncoder } from '../encoder.js';
import { OpusMultistreamDecoder, OpusMultistreamEncoder } from '../multistream.js';
import { OggOpus, OggOpusLiveReader } from '../ogg.js';
import { getNbSamples } from '../packet.js';
import { refDir } from './celt-reference.mjs';
import { prng } from './ec-reference.mjs';
import {
  GENERATED, HOSTILE, decodeCheck, excerpts, generate, hashRecs, haveAudio, hostile, measure, sameRecs, toChannels, withSse2,
} from './encoder-reference.mjs';
import { haveOggRef, hostileFiles, libMsDecode, multichannel, opusencBin } from './ogg-reference.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const enc51Driver = join(refDir, 'drivers', 'enc51drv');
export const msDriver = join(refDir, 'drivers', 'msdrv');
export const liveDriver = join(refDir, 'drivers', 'ogglivedrv');
export const haveEnc51Driver = existsSync(enc51Driver) && existsSync(msDriver);
export const haveLiveDriver = existsSync(liveDriver) && haveOggRef;
export const fixturePath = join(repo, 'test', 'fixtures', 'encoder51.json');

const FS = 48000;
/** Encoder delay of the modes 'auto', 'silk' and 'hybrid' (OpusEncoder.lookahead). */
export const DELAY51 = 312;
export const FRAME_SIZES = [120, 240, 480, 960, 1920, 2880];
/** @type {('auto' | 'silk' | 'hybrid')[]} */
export const ENC_MODES = ['auto', 'silk', 'hybrid'];
/** @type {('cbr' | 'vbr' | 'cvbr')[]} */
export const VBR_MODES = ['cbr', 'vbr', 'cvbr'];
export const SWEEP_BITRATES = [6000, 8000, 10000, 12000, 12500, 16000, 20000, 24000, 32000, 40000, 48000, 64000];
export const EDGE_BITRATES = /** @type {(number | 'auto' | 'max')[]} */ ([500, 'auto', 'max']);
export const QUALITY_BITRATES = [8000, 12000, 16000, 24000, 32000];

/** @param {'cbr' | 'vbr' | 'cvbr'} m */
const vbrOpt = (m) => (m === 'cbr' ? false : m === 'vbr' ? true : 'constrained');
/** @param {number | string} b */
const brOpt = (b) => (b === 'auto' || b === 'max' ? b : Number(b));

/** @typedef {{ data: Uint8Array, range: number }} Rec */
/** @typedef {{ at: number, bitrate: number | 'auto' | 'max', mode: 'auto' | 'silk' | 'hybrid' }} Change */

// --- encoders ------------------------------------------------------------------

/**
 * Encode interleaved PCM with OpusEncoder (whole frames only).
 * @param {Float32Array} pcm
 * @param {number} ch
 * @param {number} fs frame size (samples)
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} vbr
 * @param {'auto' | 'silk' | 'hybrid'} mode
 * @param {Change[]} [changes]
 * @param {{ maxFrameMs?: number }} [stats]
 * @returns {Rec[]}
 */
export function jsEncode51(pcm, ch, fs, bitrate, vbr, mode, changes = [], stats) {
  const enc = new OpusEncoder({ channels: ch, frameMs: (fs * 1000) / FS, bitrate, vbr: vbrOpt(vbr), mode });
  const chans = Array.from({ length: ch }, () => new Float32Array(fs));
  const n = Math.floor(pcm.length / ch / fs);
  /** @type {Rec[]} */
  const recs = [];
  for (let k = 0; k < n; k++) {
    for (const c of changes) {
      if (c.at === k) {
        enc.setBitrate(c.bitrate);
        enc.setMode(c.mode);
      }
    }
    for (let c = 0; c < ch; c++) for (let i = 0; i < fs; i++) chans[c][i] = pcm[(k * fs + i) * ch + c];
    const t = stats ? performance.now() : 0;
    const data = enc.encode(chans);
    if (stats) stats.maxFrameMs = Math.max(stats.maxFrameMs ?? 0, performance.now() - t);
    recs.push({ data, range: enc.finalRange >>> 0 });
  }
  return recs;
}

/** @param {Buffer} b @returns {Rec[]} */
function readBits(b) {
  const recs = [];
  let p = 0;
  while (p < b.length) {
    const len = b.readUInt32BE(p);
    recs.push({ data: new Uint8Array(b.subarray(p + 8, p + 8 + len)), range: b.readUInt32BE(p + 4) });
    p += 8 + len;
  }
  return recs;
}

/**
 * The same with libopus (enc51drv).
 * @param {string} file interleaved float32 LE
 * @param {number} ch
 * @param {number} fs
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} vbr
 * @param {'auto' | 'silk' | 'hybrid'} mode
 * @param {Change[]} [changes]
 * @returns {Rec[]}
 */
export function libEncode51(file, ch, fs, bitrate, vbr, mode, changes = []) {
  const args = [String(ch), String(fs), String(bitrate), vbr, mode, file];
  if (changes.length) args.push(changes.map((c) => `${c.at}:${c.bitrate}:${c.mode}`).join(','));
  const r = spawnSync(enc51Driver, args, { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`enc51drv failed (${r.status}): ${r.stderr}`);
  return readBits(r.stdout);
}

/**
 * The JS multistream encoder on planar input (whole frames).
 * @param {Float32Array[]} chans
 * @param {number} family
 * @param {number} fs
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} vbr
 * @param {'auto' | 'silk' | 'hybrid'} mode
 */
export function jsMsEncode51(chans, family, fs, bitrate, vbr, mode) {
  const ch = chans.length;
  const enc = new OpusMultistreamEncoder({ channels: ch, family: /** @type {0 | 1 | 255} */ (family), frameMs: (fs * 1000) / FS, bitrate, vbr: vbrOpt(vbr), mode });
  const frame = Array.from({ length: ch }, () => new Float32Array(fs));
  const recs = [];
  for (let k = 0; (k + 1) * fs <= chans[0].length; k++) {
    for (let c = 0; c < ch; c++) frame[c].set(chans[c].subarray(k * fs, (k + 1) * fs));
    recs.push({ data: enc.encode(frame), range: enc.finalRange >>> 0 });
  }
  return { recs, layout: { channels: ch, streams: enc.streams, coupled: enc.coupled, mapping: enc.mapping } };
}

/**
 * Multistream encode with libopus (msdrv enc, Stage 5.1 form).
 * @param {string} file interleaved float32
 * @param {number} ch
 * @param {number} family
 * @param {number} fs
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} vbr
 * @param {'auto' | 'silk' | 'hybrid'} mode
 */
export function libMsEncode51(file, ch, family, fs, bitrate, vbr, mode) {
  const r = spawnSync(msDriver, ['enc', String(ch), String(family), String(fs), String(bitrate), vbr, file, mode], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`msdrv enc failed (${r.status}): ${r.stderr}`);
  return readBits(r.stdout);
}

/** @param {Float32Array[]} chans */
function interleave(chans) {
  const ch = chans.length;
  const n = chans[0].length;
  const out = new Float32Array(n * ch);
  for (let c = 0; c < ch; c++) for (let i = 0; i < n; i++) out[i * ch + c] = chans[c][i];
  return out;
}

// --- packet statistics ---------------------------------------------------------

const BW = ['NB', 'MB', 'WB', 'SWB', 'FB'];

/**
 * The mode and bandwidth of a packet's TOC.
 * @param {number} toc
 */
export function tocKind(toc) {
  const config = toc >> 3;
  if (config < 12) return `SILK ${BW[config >> 2]}`;
  if (config < 16) return `hybrid ${BW[3 + ((config >> 1) & 1)]}`;
  const bw = (config - 16) >> 2;
  return `CELT ${['NB', 'WB', 'SWB', 'FB'][bw]}`;
}

/**
 * Count packets by mode/bandwidth and mode switches.
 * @param {Rec[]} recs
 * @param {Map<string, number>} kinds
 * @param {Map<string, number>} switches
 */
function countKinds(recs, kinds, switches) {
  let prev = '';
  for (const r of recs) {
    const k = tocKind(r.data[0]);
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    const m = k.split(' ')[0];
    if (prev && m !== prev) switches.set(`${prev}->${m}`, (switches.get(`${prev}->${m}`) ?? 0) + 1);
    prev = m;
  }
}

/** @param {Map<string, number>} m */
const fmtMap = (m) => [...m.entries()].sort().map(([k, v]) => `${k} ${v}`).join(', ');

// --- live reading ----------------------------------------------------------------

/**
 * Read a stream with opusfile's streaming mode (ogglivedrv).
 * @param {Uint8Array} bytes
 * @param {string} tmp
 */
export function opusfileLive(bytes, tmp) {
  const file = join(tmp, 'live.opus');
  const out = join(tmp, 'live.f32');
  writeFileSync(file, bytes);
  const r = spawnSync(liveDriver, [file, out], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`ogglivedrv failed (${r.status}): ${r.stderr}`);
  /** @type {{ link: number, channels: number, serial: number }[]} */
  const links = [];
  /** @type {number[]} */
  const errors = [];
  let open = 0;
  let samples = 0;
  for (const line of r.stdout.trim().split('\n')) {
    const [k, ...rest] = line.split(' ');
    if (k === 'open') open = Number(rest[0]);
    else if (k === 'link') links.push({ link: Number(rest[0]), channels: Number(rest[1]), serial: Number(rest[2]) });
    else if (k === 'error') errors.push(Number(rest[0]));
    else if (k === 'samples') samples = Number(rest[0]);
  }
  const b = open === 0 ? readFileSync(out) : Buffer.alloc(0);
  return { open, links, errors, samples, pcm: new Float32Array(b.buffer, b.byteOffset, b.length >> 2) };
}

/**
 * Read a stream with the live reader, in chunks.
 * @param {Uint8Array} bytes
 * @param {number} seed 0: whole; else random chunks
 */
export function jsLive(bytes, seed = 0) {
  const r = prng(seed || 1);
  const rd = new OggOpusLiveReader();
  /** @type {import('../ogg.js').LiveLinkEvent[]} */
  const links = [];
  /** @type {Float32Array[]} interleaved, per audio event */
  const blocks = [];
  let samples = 0;
  let concealed = 0;
  let gap = 0;
  let maxBuf = 0;
  let o = 0;
  const t0 = performance.now();
  do {
    const k = seed ? Math.min(bytes.length - o, 1 + Math.floor(r.next() * 9000)) : bytes.length;
    for (const ev of rd.push(bytes.subarray(o, o + k))) {
      if (ev.type === 'link') links.push(ev);
      else if (ev.type === 'gap') {
        // silence the reader leaves to the caller: zeros in the timeline
        blocks.push(new Float32Array(ev.samples * links[links.length - 1].head.channels));
        samples += ev.samples;
        gap += ev.samples;
      } else {
        blocks.push(interleave(ev.pcm));
        samples += ev.pcm[0].length;
        concealed += ev.concealed;
      }
    }
    maxBuf = Math.max(maxBuf, rd.buf.length, rd.link ? rd.link.partialLen : 0);
    o += k;
  } while (o < bytes.length);
  rd.end();
  return { links, blocks, samples, concealed, gap, stats: rd.stats, maxBuf, ms: performance.now() - t0 };
}

/**
 * Bit-exact comparison of the live reader's blocks with opusfile's
 * interleaved output.
 * @param {Float32Array[]} blocks
 * @param {Float32Array} lib
 */
function sameLive(blocks, lib) {
  const u = new Uint32Array(lib.buffer, lib.byteOffset, lib.length);
  let p = 0;
  for (const b of blocks) {
    const v = new Uint32Array(b.buffer, b.byteOffset, b.length);
    for (let i = 0; i < v.length; i++, p++) if (p >= u.length || v[i] !== u[p]) return `value ${p} differs`;
  }
  return p === u.length ? '' : `${p} values, opusfile ${u.length}`;
}

/** @param {Float32Array[]} blocks */
function flatten(blocks) {
  const out = new Float32Array(blocks.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const b of blocks) {
    out.set(b, p);
    p += b.length;
  }
  return out;
}

/** @param {Uint8Array} b @returns {[number, number][]} */
export function pageSpans(b) {
  /** @type {[number, number][]} */
  const spans = [];
  let o = 0;
  while (o + 27 <= b.length) {
    const nseg = b[o + 26];
    let body = 0;
    for (let i = 0; i < nseg; i++) body += b[o + 27 + i];
    spans.push([o, o + 27 + nseg + body]);
    o += 27 + nseg + body;
  }
  return spans;
}

/** @param {Uint8Array[]} parts */
const cat = (parts) => Uint8Array.from(Buffer.concat(parts));

/**
 * Write a file with the JS writer.
 * @param {number} ch
 * @param {number} seconds
 * @param {number} seed
 * @param {object} opts writer options
 */
export function liveFile(ch, seconds, seed, opts) {
  const input = multichannel(ch, Math.round(seconds * FS) + seed, seed);
  return OggOpus.encode(input, { serial: 0x11fe0000 + seed, ...opts });
}

/**
 * Re-page a single-link file so that audio packets run across pages (as
 * libogg's page-out does with long packets): the header pages are kept,
 * audio page bodies hold at most maxBody bytes, a page where no packet ends
 * has granule position -1.
 * @param {Uint8Array} src
 * @param {number} maxBody
 */
export function repage(src, maxBody) {
  const sp = pageSpans(src);
  const v = new DataView(src.buffer, src.byteOffset, src.byteLength);
  /** @type {{ data: Uint8Array, granule: bigint, page: number }[]} */
  const packets = [];
  /** @type {number[]} */
  let carry = [];
  for (let k = 2; k < sp.length; k++) {
    const [a] = sp[k];
    const nseg = src[a + 26];
    let p = a + 27 + nseg;
    let start = p;
    for (let i = 0; i < nseg; i++) {
      p += src[a + 27 + i];
      if (src[a + 27 + i] < 255) {
        packets.push({ data: Uint8Array.from([...carry, ...src.subarray(start, p)]), granule: 0n, page: k });
        carry = [];
        start = p;
      }
    }
    if (start < p) carry = [...carry, ...src.subarray(start, p)];
    // the granule position at the end of each packet finished on this page
    let g = v.getBigInt64(a + 6, true);
    for (let q = packets.length - 1; q >= 0 && packets[q].page === k; q--) {
      packets[q].granule = g;
      g -= BigInt(getNbSamples(packets[q].data, packets[q].data.length, 48000));
    }
  }
  const serial = v.getUint32(sp[0][0] + 14, true);
  // The lacing segments of every packet: [packet, length, first, last].
  /** @type {[number, number, boolean, boolean][]} */
  const segs = [];
  packets.forEach((pk, k) => {
    const n = Math.floor(pk.data.length / 255);
    for (let i = 0; i <= n; i++) segs.push([k, i < n ? 255 : pk.data.length - 255 * n, i === 0, i === n]);
  });
  /** @type {Uint8Array[]} */
  const out = [src.subarray(sp[0][0], sp[1][1])];
  let seq = 2;
  let i = 0;
  while (i < segs.length) {
    const first = i;
    let bytes = 0;
    while (i < segs.length && i - first < 255 && (i === first || bytes + segs[i][1] <= maxBody)) bytes += segs[i++][1];
    const pageSegs = segs.slice(first, i);
    let granule = -1n;
    for (const sg of pageSegs) if (sg[3]) granule = packets[sg[0]].granule;
    const page = new Uint8Array(27 + pageSegs.length + bytes);
    page.set([0x4f, 0x67, 0x67, 0x53, 0, (pageSegs[0][2] ? 0 : 1) | (i === segs.length ? 4 : 0)]);
    const pv = new DataView(page.buffer);
    pv.setBigInt64(6, granule, true);
    pv.setUint32(14, serial, true);
    pv.setUint32(18, seq++, true);
    page[26] = pageSegs.length;
    let o = 27 + pageSegs.length;
    for (let j = 0; j < pageSegs.length; j++) {
      const [k, len] = pageSegs[j];
      page[27 + j] = len;
      // the offset of this segment in its packet
      let off = 0;
      for (let q = first + j - 1; q >= 0 && segs[q][0] === k; q--) off += segs[q][1];
      page.set(packets[k].data.subarray(off, off + len), o);
      o += len;
    }
    fixCrc(page, 0, page.length);
    out.push(page);
  }
  return cat(out);
}

/**
 * The audio packets of a single-link file: the pages each touches and its
 * duration.
 * @param {Uint8Array} src
 * @returns {{ pages: number[], dur: number }[]}
 */
export function packetMap(src) {
  const sp = pageSpans(src);
  /** @type {{ pages: number[], dur: number }[]} */
  const out = [];
  /** @type {number[]} */
  let carry = [];
  /** @type {number[]} */
  let pages = [];
  let n = 0;
  for (let k = 0; k < sp.length; k++) {
    const [a] = sp[k];
    const nseg = src[a + 26];
    let p = a + 27 + nseg;
    let start = p;
    for (let i = 0; i < nseg; i++) {
      p += src[a + 27 + i];
      if (!pages.includes(k)) pages.push(k);
      if (src[a + 27 + i] < 255) {
        const d = Uint8Array.from([...carry, ...src.subarray(start, p)]);
        if (n++ >= 2) out.push({ pages, dur: getNbSamples(d, d.length, 48000) });
        carry = [];
        pages = [];
        start = p;
      }
    }
    if (start < p) carry = [...carry, ...src.subarray(start, p)];
  }
  return out;
}

/**
 * Damaged variants of a file (at least 6 pages).
 * @param {Uint8Array} src
 * @param {Uint8Array} other a second file (for joining)
 * @returns {{ kind: string, bytes: Uint8Array, keepsLength: boolean }[]}
 */
export function damaged(src, other) {
  const sp = pageSpans(src);
  const page = (/** @type {number} */ k) => src.subarray(sp[k][0], sp[k][1]);
  const pages = sp.map((_, k) => page(k));
  const mid = Math.max(3, Math.floor(sp.length / 2));
  const flip = (/** @type {number} */ k, /** @type {number} */ at) => {
    const q = Uint8Array.from(page(k));
    q[Math.min(q.length - 1, at)] ^= 0x5a;
    return q;
  };
  const without = (/** @type {number[]} */ ks) => cat(pages.filter((_, k) => !ks.includes(k)));
  /** @type {{ kind: string, bytes: Uint8Array, keepsLength: boolean, lost?: number[], exact?: boolean }[]} */
  const out = [
    { kind: 'drop-middle-page', bytes: without([mid]), keepsLength: true, lost: [mid] },
    { kind: 'drop-two-pages', bytes: without([3, mid + 1]), keepsLength: true, lost: [3, mid + 1] },
    { kind: 'drop-first-audio-page', bytes: without([2]), keepsLength: true, lost: [2] },
    { kind: 'drop-tags-page', bytes: without([1]), keepsLength: true, exact: true },
    { kind: 'corrupt-middle-page', bytes: cat(pages.map((p, k) => (k === mid ? flip(k, 300) : p))), keepsLength: true, lost: [mid] },
    { kind: 'corrupt-header-byte', bytes: cat(pages.map((p, k) => (k === mid ? flip(k, 5) : p))), keepsLength: true, lost: [mid] },
    { kind: 'duplicate-page', bytes: cat([...pages.slice(0, mid + 1), page(mid), ...pages.slice(mid + 1)]), keepsLength: true, exact: true },
    { kind: 'duplicate-run', bytes: cat([...pages.slice(0, mid + 1), page(mid - 1), page(mid), ...pages.slice(mid + 1)]), keepsLength: true, exact: true },
    { kind: 'garbage-between', bytes: cat([...pages.slice(0, mid), Uint8Array.from({ length: 5000 }, (_, i) => (i * 131 + 7) & 255), ...pages.slice(mid)]), keepsLength: true, exact: true },
    { kind: 'cut-in-last-page', bytes: src.subarray(0, sp[sp.length - 1][0] + 100), keepsLength: false },
    { kind: 'no-eos', bytes: cat(pages.slice(0, -1)), keepsLength: false },
    { kind: 'join-after-headers', bytes: cat([...pages.slice(3), other]), keepsLength: false },
  ];
  // A page whose next page continues a packet (the packet's start is lost).
  for (let k = mid; k + 1 < sp.length - 1; k++) {
    if (src[sp[k + 1][0] + 5] & 1) {
      out.push({ kind: 'drop-before-continued', bytes: without([k]), keepsLength: true, lost: [k] });
      break;
    }
  }
  return out;
}

/**
 * Hostile live streams.
 * @param {Uint8Array} src
 * @param {Uint8Array} other
 * @param {number} seed
 * @param {number} count
 */
export function liveHostile(src, other, seed, count) {
  const r = prng(seed);
  /** @type {{ kind: string, bytes: Uint8Array }[]} */
  const out = hostileFiles(src, other, seed, count).map((h) => ({ kind: `gate5:${h.kind}`, bytes: h.bytes }));
  out.push({ kind: 'random-bytes', bytes: Uint8Array.from({ length: 300000 }, () => Math.floor(r.next() * 256)) });
  out.push({ kind: 'zeros', bytes: new Uint8Array(200000) });
  out.push({ kind: 'OggS-repeated', bytes: Uint8Array.from({ length: 400000 }, (_, i) => [0x4f, 0x67, 0x67, 0x53][i & 3]) });
  // Forged headers every few bytes, each claiming the largest page (CRC wrong).
  {
    const b = new Uint8Array(400000);
    for (let o = 0; o + 27 + 255 <= b.length; o += 31) {
      b.set([0x4f, 0x67, 0x67, 0x53, 0, 0], o);
      b[o + 26] = 255;
    }
    for (let i = 0; i < b.length; i++) if (b[i] === 0) b[i] = 255;
    for (let o = 0; o + 27 <= b.length; o += 31) b[o + 4] = 0, b[o + 5] = 0;
    out.push({ kind: 'forged-max-pages', bytes: b });
  }
  // Huge granule jumps and backward granules (CRC fixed).
  for (const [kind, g] of /** @type {const} */ ([['granule-jump', 2 ** 50], ['granule-back', 0]])) {
    const b = Uint8Array.from(src);
    const sp = pageSpans(b);
    const k = Math.floor(sp.length / 2);
    const v = new DataView(b.buffer, b.byteOffset);
    v.setUint32(sp[k][0] + 6, g % 0x100000000, true);
    v.setUint32(sp[k][0] + 10, Math.floor(g / 0x100000000), true);
    fixCrc(b, sp[k][0], sp[k][1]);
    out.push({ kind, bytes: b });
  }
  // Bit flips and truncations.
  for (let i = 0; i < count; i++) {
    const b = Uint8Array.from(src);
    const n = 1 + Math.floor(r.next() * 20);
    for (let j = 0; j < n; j++) b[Math.floor(r.next() * b.length)] ^= 1 << Math.floor(r.next() * 8);
    out.push({ kind: 'bit-flips', bytes: r.next() < 0.3 ? b.subarray(0, Math.floor(r.next() * b.length)) : b });
  }
  // Many links of tiny files.
  out.push({ kind: 'many-links', bytes: cat(Array.from({ length: 40 }, (_, i) => OggOpus.encode([new Float32Array(100 + i)], { serial: 0x7000 + i, mode: 'auto' }))) });
  return out;
}

/** Bitwise Ogg CRC-32. @param {Uint8Array} b */
function crcBitwise(b) {
  let crc = 0;
  for (let i = 0; i < b.length; i++) {
    crc ^= b[i] << 24;
    for (let k = 0; k < 8; k++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

/** @param {Uint8Array} b @param {number} s @param {number} e */
function fixCrc(b, s, e) {
  b.fill(0, s + 22, s + 26);
  new DataView(b.buffer, b.byteOffset).setUint32(s + 22, crcBitwise(b.subarray(s, e)), true);
}

// --- the gate -------------------------------------------------------------------

/**
 * The sweep configurations.
 * @param {boolean} quick
 */
export function sweepConfigs(quick) {
  /** @type {{ ch: number, fs: number, mode: 'auto' | 'silk' | 'hybrid', vbr: 'cbr' | 'vbr' | 'cvbr', br: number | 'auto' | 'max' }[]} */
  const out = [];
  for (const ch of [1, 2]) {
    for (const fs of FRAME_SIZES) {
      for (const mode of ENC_MODES) {
        for (const vbr of VBR_MODES) {
          for (const br of SWEEP_BITRATES) out.push({ ch, fs, mode, vbr, br });
          for (const br of EDGE_BITRATES) out.push({ ch, fs, mode, vbr, br });
        }
      }
    }
  }
  return quick ? out.filter((c, k) => k % 11 === 0 || (c.fs === 960 && c.vbr === 'cvbr' && (c.br === 12000 || c.br === 24000))
    || (c.fs === 2880 && c.vbr === 'cbr' && c.br === 16000) || (c.fs === 960 && c.vbr === 'vbr' && c.br === 12500) || (c.fs === 1920 && c.vbr === 'vbr' && c.br === 32000)) : out;
}

/** Bitrate/mode schedules for the switch section (frame index : bitrate : mode). */
export const SCHEDULES = /** @type {Change[][]} */ ([
  [{ at: 0, bitrate: 12000, mode: 'auto' }, { at: 25, bitrate: 64000, mode: 'auto' }, { at: 50, bitrate: 10000, mode: 'auto' }, { at: 75, bitrate: 48000, mode: 'auto' },
    { at: 100, bitrate: 16000, mode: 'auto' }, { at: 125, bitrate: 96000, mode: 'auto' }, { at: 150, bitrate: 8000, mode: 'auto' }],
  [{ at: 0, bitrate: 20000, mode: 'silk' }, { at: 30, bitrate: 20000, mode: 'hybrid' }, { at: 60, bitrate: 20000, mode: 'auto' }, { at: 90, bitrate: 64000, mode: 'auto' },
    { at: 120, bitrate: 24000, mode: 'hybrid' }, { at: 150, bitrate: 12000, mode: 'silk' }],
  [{ at: 0, bitrate: 6000, mode: 'auto' }, { at: 20, bitrate: 9000, mode: 'auto' }, { at: 40, bitrate: 12000, mode: 'auto' }, { at: 60, bitrate: 15000, mode: 'auto' },
    { at: 80, bitrate: 18000, mode: 'auto' }, { at: 100, bitrate: 22000, mode: 'auto' }, { at: 120, bitrate: 14000, mode: 'auto' }, { at: 140, bitrate: 7000, mode: 'auto' }],
]);

/** Fixture configurations: [signal, channels, frame size, bitrate, vbr, mode]. */
export const FIXTURE_CONFIGS = /** @type {const} */ ([
  ['chord', 2, 960, 24000, 'cvbr', 'auto'],
  ['sweep', 1, 960, 12000, 'vbr', 'silk'],
  ['transients', 2, 1920, 32000, 'cbr', 'hybrid'],
  ['pan', 2, 2880, 16000, 'vbr', 'auto'],
  ['noise', 1, 480, 8000, 'cbr', 'auto'],
  ['tone', 1, 240, 20000, 'cvbr', 'hybrid'],
]);
export const FIXTURE_SECONDS = 0.5;

/** @param {Rec[]} recs @param {number} seconds */
const kbps = (recs, seconds) => (recs.reduce((a, r) => a + r.data.length, 0) * 8) / seconds / 1000;

async function main() {
  if (!haveEnc51Driver) {
    console.error(`no Stage 5.1 encoder reference in ${refDir} — run tools/fetch-reference.sh`);
    process.exit(2);
  }
  const quick = process.argv.includes('--quick');
  const failFast = process.argv.includes('--fail-fast');
  const quality = !quick && !process.argv.includes('--no-quality');
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-enc51-'));
  let fails = 0;
  /** @param {string} msg */
  const fail = (msg) => {
    fails++;
    console.log(`FAIL ${msg}`);
    if (failFast) {
      rmSync(tmp, { recursive: true, force: true });
      process.exit(1);
    }
  };
  /**
   * The checks of one encode: decoded by libopus and decoder.js, and
   * byte-identical to libopus with the SSE2 search.
   * @param {string} tag
   * @param {Float32Array} pcm
   * @param {number} ch
   * @param {number} fs
   * @param {number | 'auto' | 'max'} br
   * @param {'cbr' | 'vbr' | 'cvbr'} vbr
   * @param {'auto' | 'silk' | 'hybrid'} mode
   * @param {Change[]} changes
   * @param {any} tot
   * @param {{ maxFrameMs?: number }} [stats]
   */
  const checkEncode = (tag, pcm, ch, fs, br, vbr, mode, changes, tot, stats) => {
    const f32 = join(tmp, 'in.f32');
    writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    const shipped = jsEncode51(pcm, ch, fs, br, vbr, mode, changes, stats);
    const d = decodeCheck(shipped, ch, fs, tmp);
    const lib = libEncode51(f32, ch, fs, br, vbr, mode, changes);
    const emul = withSse2(() => jsEncode51(pcm, ch, fs, br, vbr, mode, changes));
    const s = sameRecs(emul, lib);
    const s2 = sameRecs(shipped, lib);
    tot.encodes++;
    tot.packets += d.packets;
    tot.errors += d.errors;
    tot.rangeMismatch += d.rangeMismatch;
    tot.identical += d.identical ? 1 : 0;
    tot.samples += d.samples;
    tot.exact += d.exact;
    tot.same += s.same;
    tot.sameShipped += s2.same;
    tot.total += s.total;
    countKinds(emul, tot.kinds, tot.switches);
    if (d.errors || d.rangeMismatch || !d.identical) fail(`${tag}: ${d.first}`);
    if (s.same !== s.total) fail(`${tag}: not byte-identical to libopus (SSE2 search): ${s.same}/${s.total}, first ${s.first}`);
  };
  const newTot = () => ({ encodes: 0, packets: 0, errors: 0, rangeMismatch: 0, identical: 0, samples: 0, exact: 0, same: 0, sameShipped: 0, total: 0, kinds: new Map(), switches: new Map() });
  /** @param {string} name @param {ReturnType<typeof newTot>} tot */
  const report = (name, tot) => {
    console.log(`== ${name}: ${tot.encodes} encodes, ${tot.packets} packets; libopus decode errors ${tot.errors}, final-range mismatches ${tot.rangeMismatch}; decoder.js == libopus decode on ${tot.identical}/${tot.encodes} encodes (samples exact ${tot.exact}/${tot.samples})`);
    console.log(`   byte identity vs libopus: with the SSE2 search ${tot.same}/${tot.total} packets (${((100 * tot.same) / Math.max(1, tot.total)).toFixed(2)} %); shipped portable search ${tot.sameShipped}/${tot.total} (${((100 * tot.sameShipped) / Math.max(1, tot.total)).toFixed(1)} %, for information)`);
    console.log(`   packets: ${fmtMap(tot.kinds)}`);
    if (tot.switches.size) console.log(`   mode switches: ${fmtMap(tot.switches)}`);
  };
  try {
    const items = new Map(GENERATED.map((g) => [g, generate(g, 4)]));
    if (haveAudio) for (const [k, v] of excerpts()) items.set(k, v);
    else console.log('note: no test recordings in the reference (run tools/fetch-reference.sh); generated signals only');
    const names = [...items.keys()];
    console.log(`# items: ${names.join(', ')}`);

    // 1. sweep
    {
      const tot = newTot();
      let k = 0;
      for (const cfg of sweepConfigs(quick)) {
        const name = names[k % names.length];
        const src = items.get(name);
        const sec = cfg.fs <= 240 ? 1 : 2;
        const off = 2 * Math.floor(((k * 0.37) % 2) * FS);
        const at = Math.min(off, src.length - 2 * sec * FS);
        const pcm = toChannels(src.subarray(at, at + 2 * sec * FS), cfg.ch);
        const tag = `sweep ${cfg.ch === 1 ? 'mono' : 'stereo'} ${cfg.fs / 48} ms ${cfg.mode} ${cfg.vbr} ${cfg.br} (${name})`;
        checkEncode(tag, pcm, cfg.ch, cfg.fs, cfg.br, cfg.vbr, cfg.mode, [], tot);
        k++;
      }
      report('sweep', tot);
    }

    // 2. switch
    {
      const tot = newTot();
      let k = 0;
      for (const sched of SCHEDULES) {
        for (const ch of [1, 2]) {
          for (const fs of quick ? [960] : [480, 960, 1920, 2880]) {
            for (const vbr of quick ? /** @type {const} */ (['cvbr']) : VBR_MODES) {
              const name = names[(k * 3 + 1) % names.length];
              const src = items.get(name);
              // 180 frames of 20 ms; the schedule scales with the frame size
              const frames = Math.ceil((180 * 960) / fs);
              const sec = (frames * fs) / FS;
              const st = new Float32Array(2 * frames * fs);
              for (let i = 0; i < st.length; i++) st[i] = src[i % src.length];
              const pcm = toChannels(st, ch);
              const changes = sched.map((c) => ({ ...c, at: Math.floor((c.at * 960) / fs) }));
              const tag = `switch ${k} ${ch === 1 ? 'mono' : 'stereo'} ${fs / 48} ms ${vbr} ${sec.toFixed(1)} s (${name})`;
              checkEncode(tag, pcm, ch, fs, changes[0].bitrate, vbr, changes[0].mode, changes, tot);
              k++;
            }
          }
        }
      }
      report('switch', tot);
    }

    // 3. multistream
    {
      const f32 = join(tmp, 'ms.f32');
      let encodes = 0;
      let packets = 0;
      let same = 0;
      let total = 0;
      const kinds = new Map();
      const switches = new Map();
      /** @type {[number, number][]} */
      const layouts = [[1, 0], [2, 0], [3, 1], [4, 1], [6, 1], [8, 1], [2, 255], [3, 255]];
      let seed = 0;
      for (const [ch, family] of layouts) {
        for (const fs of quick ? [960, 2880] : [480, 960, 1920, 2880]) {
          for (const mode of ENC_MODES) {
            for (const [vbr, perCh] of /** @type {const} */ ([['cvbr', 16000], ['vbr', 32000], ['cbr', 12000]])) {
              if (quick && seed++ % 4 !== 0 && !(fs === 2880 && ch === 6 && mode === 'auto' && vbr === 'cvbr')) continue;
              const chans = multichannel(ch, 2 * FS, 300 + seed++);
              const x = interleave(chans);
              writeFileSync(f32, Buffer.from(x.buffer));
              const br = perCh * ch;
              const tag = `multistream ${ch}ch family ${family} ${fs / 48} ms ${mode} ${vbr} ${br}`;
              const shipped = jsMsEncode51(chans, family, fs, br, vbr, mode);
              const lib = libMsEncode51(f32, ch, family, fs, br, vbr, mode);
              const emul = withSse2(() => jsMsEncode51(chans, family, fs, br, vbr, mode));
              const s = sameRecs(emul.recs, lib);
              encodes++;
              packets += shipped.recs.length;
              same += s.same;
              total += s.total;
              countKinds(emul.recs, kinds, switches);
              if (s.same !== s.total) fail(`${tag}: not byte-identical to libopus (SSE2 search): ${s.same}/${s.total}, first ${s.first}`);
              const l = shipped.layout;
              const libDec = libMsDecode(l, shipped.recs.map((r) => r.data), tmp);
              const dec = new OpusMultistreamDecoder(l);
              const pcm = new Float32Array(5760 * ch);
              for (let k = 0; k < shipped.recs.length; k++) {
                const ret = dec.decodeFloat(shipped.recs[k].data, shipped.recs[k].data.length, pcm, 5760, 0);
                const c = libDec[k];
                let bad = '';
                if (!c || c.ret !== fs) bad = `libopus returned ${c?.ret}, want ${fs}`;
                else if (c.range !== shipped.recs[k].range) bad = `decoder final range ${c.range}, encoder ${shipped.recs[k].range}`;
                else if (ret !== c.ret || (dec.finalRange >>> 0) !== c.range) bad = 'JS multistream decoder: return or final range differ';
                else {
                  const a = new Uint32Array(pcm.buffer, 0, ret * ch);
                  const b = new Uint32Array(c.pcm.buffer, c.pcm.byteOffset, c.pcm.length);
                  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { bad = `JS multistream decoder: sample ${i} differs`; break; }
                }
                if (bad) {
                  fail(`${tag}: packet ${k}: ${bad}`);
                  break;
                }
              }
            }
          }
        }
      }
      console.log(`== multistream: ${encodes} encodes, ${packets} packets decoded by libopus without error with the encoder's final range, the JS multistream decoder bit-exact; byte identity with the SSE2 search ${same}/${total} packets (${((100 * same) / Math.max(1, total)).toFixed(2)} %)`);
      console.log(`   first-stream packets: ${fmtMap(kinds)}`);
    }

    // 4. hostile input
    {
      const tot = newTot();
      let worst = 0;
      for (const h of HOSTILE) {
        for (const [ch, fs, br, vbr, mode] of /** @type {const} */ ([[1, 960, 12000, 'cbr', 'silk'], [2, 960, 24000, 'cvbr', 'hybrid'], [2, 1920, 16000, 'vbr', 'auto'], [1, 2880, 8000, 'vbr', 'auto'], [2, 480, 64000, 'cvbr', 'auto']])) {
          const pcm = toChannels(hostile(h, quick ? 0.5 : 1), ch);
          const stats = { maxFrameMs: 0 };
          checkEncode(`hostile ${h} ${ch === 1 ? 'mono' : 'stereo'} ${fs / 48} ms ${mode} ${vbr} ${br}`, pcm, ch, fs, br, vbr, mode, [], tot, stats);
          worst = Math.max(worst, stats.maxFrameMs);
        }
      }
      report('hostile', tot);
      console.log(`   slowest frame ${worst.toFixed(1)} ms`);
      if (worst > 1000) fail(`hostile: a frame took ${worst.toFixed(0)} ms`);
    }

    // 5. live
    if (!haveLiveDriver) {
      console.log('note: no opusfile reference (drivers/ogglivedrv): live sections skipped');
    } else {
      /** @type {{ name: string, bytes: Uint8Array }[]} */
      const clean = [];
      let seed = 1;
      for (const [ch, opts] of /** @type {[number, object][]} */ ([
        [2, { bitrate: 64000 }], [1, { bitrate: 12000, mode: 'auto', frameMs: 60 }], [2, { bitrate: 24000, mode: 'auto', frameMs: 20 }],
        [6, { bitrate: 160000, mode: 'auto', frameMs: 40 }], [2, { bitrate: 20000, mode: 'hybrid', vbr: false }], [1, { bitrate: 9000, mode: 'silk', frameMs: 10 }],
        [8, { bitrate: 256000, frameMs: 10 }], [3, { bitrate: 60000, family: 255, mode: 'auto' }],
      ])) {
        if (quick && seed > 3) break;
        clean.push({ name: `js ${ch}ch ${JSON.stringify(opts)}`, bytes: liveFile(ch, quick ? 3 : 5, seed++, opts) });
      }
      // opusenc's files (libopus's own SILK/hybrid/CELT choices)
      for (const [ch, args] of /** @type {[number, string[]][]} */ ([[1, ['--bitrate', '10']], [2, ['--bitrate', '24', '--framesize', '60']], [6, ['--bitrate', '128']]])) {
        if (quick && ch === 6) continue;
        const raw = join(tmp, 'oe.raw');
        const chans = multichannel(ch, 3 * FS + 17, 40 + ch);
        const x = interleave(chans);
        const s16 = Buffer.alloc(2 * x.length);
        for (let i = 0; i < x.length; i++) s16.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32768))), 2 * i);
        writeFileSync(raw, s16);
        const out = join(tmp, 'oe.opus');
        const r = spawnSync(opusencBin, ['--quiet', '--raw', '--raw-bits', '16', '--raw-rate', String(FS), '--raw-chan', String(ch), '--serial', String(900 + ch), ...args, raw, out], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`opusenc failed: ${r.stderr}`);
        clean.push({ name: `opusenc ${ch}ch ${args.join(' ')}`, bytes: Uint8Array.from(readFileSync(out)) });
      }
      let exact = 0;
      for (const c of clean) {
        const of = opusfileLive(c.bytes, tmp);
        const js = jsLive(c.bytes, 7);
        const strict = OggOpus.decode(c.bytes);
        // opusfile refuses mapping family 255 by design: the strict reader is the yardstick there.
        const f255 = strict.head.family === 255;
        const diff = sameLive(js.blocks, f255 ? interleave(strict.channels) : of.pcm);
        if (!f255 && (of.open !== 0 || of.errors.length)) fail(`live clean ${c.name}: opusfile open ${of.open}, errors ${of.errors.join(',')}`);
        else if (diff) fail(`live clean ${c.name}: not bit-exact with opusfile: ${diff}`);
        else if (js.samples !== strict.channels[0].length || js.links.length !== 1 || js.concealed !== 0) fail(`live clean ${c.name}: ${js.samples} samples (strict reader ${strict.channels[0].length}), ${js.links.length} links, ${js.concealed} concealed`);
        else exact++;
      }
      console.log(`== live clean: ${exact}/${clean.length} streams read bit-exactly like opusfile's streaming mode (the family 255 one, which opusfile refuses by design, like the strict reader) and as long as the strict reader's`);
      // chains
      {
        const chains = [
          [clean[0], clean[1], clean[2]],
          quick ? [clean[2], clean[0], clean[1], clean[0]] : [clean[3], clean[5], clean[0], clean[6], clean[1]],
          [clean[clean.length - 1], clean[0], clean[clean.length - 2]],
        ];
        let ok = 0;
        for (const parts of chains) {
          // the same file twice in a chain needs another serial: re-encode would differ; patch the serial
          const seen = new Set();
          const bytes = cat(parts.map((p, i) => {
            const b = Uint8Array.from(p.bytes);
            const s = new DataView(b.buffer).getUint32(14, true);
            if (seen.has(s)) {
              for (const [a, e] of pageSpans(b)) {
                new DataView(b.buffer).setUint32(a + 14, s + 1000 + i, true);
                fixCrc(b, a, e);
              }
            }
            seen.add(s);
            return b;
          }));
          const of = opusfileLive(bytes, tmp);
          const js = jsLive(bytes, 11);
          const diff = sameLive(js.blocks, of.pcm);
          const linksJs = js.links.map((l) => `${l.head.channels}/${l.serial >>> 0}`).join(' ');
          const linksOf = of.links.map((l) => `${l.channels}/${l.serial >>> 0}`).join(' ');
          const tag = `live chain of ${parts.length} (${linksJs})`;
          if (of.open !== 0 || of.errors.length) fail(`${tag}: opusfile open ${of.open}, errors ${of.errors.join(',')}`);
          else if (diff) fail(`${tag}: not bit-exact with opusfile: ${diff}`);
          else if (linksJs !== linksOf) fail(`${tag}: links ${linksJs}, opusfile ${linksOf}`);
          else ok++;
        }
        console.log(`== live chains: ${ok}/${chains.length} chains of 3 to 5 links (channel counts changing) read bit-exactly like opusfile, the same links reported`);
      }
      // damaged streams: reported
      {
        console.log('\n== live damaged (JS live reader vs opusfile streaming mode; "clean" = the undamaged stream\'s length)');
        console.log('case\tclean\tJS samples\tJS concealed\tJS links\tJS stats\topusfile open\topusfile samples\topusfile holes');
        let bad = 0;
        const sources = [clean[0], clean[2], { name: 'repaged', bytes: repage(liveFile(2, quick ? 3 : 5, 31, { bitrate: 320000 }), 1000) }];
        for (const [si, src] of sources.entries()) {
          const cleanLen = OggOpus.decode(src.bytes).channels[0].length;
          const cleanLive = flatten(jsLive(src.bytes, 0).blocks);
          const pmap = packetMap(src.bytes);
          const other = clean[1].bytes;
          for (const d of damaged(src.bytes, other)) {
            const of = opusfileLive(d.bytes, tmp);
            const js = jsLive(d.bytes, 13 + si);
            const whole = jsLive(d.bytes, 0);
            const st = js.stats;
            const statStr = `lost ${st.pagesLost}, dup ${st.pagesDuplicate}, bad ${st.badPages}, skipped ${st.bytesSkipped} B`;
            console.log(`${['stereo CELT', 'stereo auto', 'repaged CELT'][si]} ${d.kind}\t${cleanLen}\t${js.samples}\t${js.concealed}\t${js.links.length}\t${statStr}\t${of.open}\t${of.samples}\t${of.errors.filter((e) => e === -3).length}`);
            if (js.samples !== whole.samples || sameLive(js.blocks, flatten(whole.blocks))) {
              bad++;
              fail(`live ${d.kind}: whole and chunked reading differ`);
            }
            if (d.lost) {
              // exactly the packets with a byte on a lost page are concealed
              let want = 0;
              for (const pk of pmap) if (pk.pages.some((k) => d.lost?.includes(k))) want += pk.dur;
              // A gap just before the last page also holds the end padding,
              // which that page's granule position trims.
              const sp = pageSpans(src.bytes);
              if (d.lost.includes(sp.length - 2)) {
                const gLast = Number(new DataView(src.bytes.buffer, src.bytes.byteOffset).getBigInt64(sp[sp.length - 1][0] + 6, true));
                want -= pmap.reduce((a, pk) => a + pk.dur, 0) - gLast;
              }
              // (concealment covers 120 ms of a gap; the rest is a 'gap' event)
              if (st.samplesConcealed + st.samplesGap !== want) {
                bad++;
                fail(`live ${src.name} ${d.kind}: ${st.samplesConcealed} samples concealed and ${st.samplesGap} in gap events, the lost packets hold ${want}`);
              }
            }
            if (d.exact && sameLive(js.blocks, cleanLive)) {
              bad++;
              fail(`live ${src.name} ${d.kind}: not bit-exact with the clean stream: ${sameLive(js.blocks, cleanLive)}`);
            }
            if (d.keepsLength && js.samples !== cleanLen) {
              bad++;
              fail(`live ${d.kind}: ${js.samples} samples, the clean stream has ${cleanLen}`);
            }
            if (d.kind === 'join-after-headers') {
              const want = OggOpus.decode(other);
              const diff = sameLive(js.blocks, interleave(want.channels));
              if (js.links.length !== 1 || diff) {
                bad++;
                fail(`live join-after-headers: ${js.links.length} links, ${diff || 'audio equal'} (want the second link only, exactly)`);
              }
            }
          }
        }
        console.log(`== live damaged: ${bad ? `${bad} failures` : 'all checks passed'} (lengths kept where pages are lost; exactly the lost packets concealed; duplicates, garbage and a lost comment page leave the audio bit-exact; joining reads exactly the next link)`);
      }

      // 6. live-hostile
      {
        const src = clean[2].bytes;
        const other = clean[1].bytes;
        let worstMsPerMB = 0;
        let maxBuf = 0;
        let n = 0;
        let thrown = 0;
        for (const h of liveHostile(src, other, 5151, quick ? 30 : 200)) {
          for (const seed of [0, 17]) {
            let r;
            try {
              r = jsLive(h.bytes, seed);
            } catch (e) {
              thrown++;
              fail(`live-hostile ${h.kind}: threw ${/** @type {Error} */ (e).name}: ${/** @type {Error} */ (e).message}`);
              continue;
            }
            n++;
            worstMsPerMB = Math.max(worstMsPerMB, r.ms / Math.max(0.05, h.bytes.length / 1e6));
            maxBuf = Math.max(maxBuf, r.maxBuf);
          }
        }
        const bufLimit = 2 * (27 + 255 + 255 * 255) + 61440 * 8;
        console.log(`== live-hostile: ${n} reads (whole and chunked) of ${n / 2} hostile streams; thrown ${thrown}; slowest ${worstMsPerMB.toFixed(0)} ms per MB; largest buffer ${maxBuf} bytes (bound ${bufLimit})`);
        if (maxBuf > bufLimit) fail(`live-hostile: buffer ${maxBuf} bytes`);
        if (worstMsPerMB > 20000) fail(`live-hostile: ${worstMsPerMB.toFixed(0)} ms per MB`);
      }
    }

    // fixture
    if (process.argv.includes('--write-fixture')) {
      const out = [];
      for (const [name, ch, fs, br, vbr, mode] of FIXTURE_CONFIGS) {
        const pcm = toChannels(generate(name, FIXTURE_SECONDS), ch);
        const f32 = join(tmp, 'fx.f32');
        writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        const recs = jsEncode51(pcm, ch, fs, br, vbr, mode);
        const d = decodeCheck(recs, ch, fs, tmp);
        if (d.errors || d.rangeMismatch || !d.identical) throw new Error(`fixture ${name}: ${d.first}`);
        const s = sameRecs(withSse2(() => jsEncode51(pcm, ch, fs, br, vbr, mode)), libEncode51(f32, ch, fs, br, vbr, mode));
        if (s.same !== s.total) throw new Error(`fixture ${name}: not byte-identical to libopus`);
        out.push({ signal: name, channels: ch, frameSize: fs, bitrate: br, vbr, mode, packets: recs.length, bytes: recs.reduce((a, r) => a + r.data.length, 0), sha256: hashRecs(recs) });
      }
      writeFileSync(fixturePath, `${JSON.stringify({ about: 'sha256 over (u32 BE length, u32 BE final range, packet) of the shipped encoder (portable PVQ search) in the modes auto/silk/hybrid for tools/encoder-reference.mjs generate(signal, 0.5 s); every packet decoded by libopus 1.6.1 without error and bit-exactly by decoder.js, and byte-identical to libopus with the SSE2 search, when written', seconds: FIXTURE_SECONDS, encodes: out }, null, 1)}\n`);
      console.log(`== fixture written: ${fixturePath}`);
    }

    // 7. quality
    if (quality) {
      const f32 = join(tmp, 'in.f32');
      for (const ch of [1, 2]) {
        console.log(`\n== quality: ${ch === 1 ? 'mono (L+R)/2' : 'stereo'} 20 ms constrained VBR, mode 'auto'; JS = shipped encoder, lib = libopus 1.6.1 (audio application, complexity 10, analysis off); both decoded by libopus; for information`);
        console.log('item\tkbit/s\tJS kbps\tlib kbps\tJS SNR\tlib SNR\tJS segSNR\tlib segSNR\tJS LSD\tlib LSD\tJS cmp\tlib cmp\tJS packets');
        /** @type {Map<number, number[][]>} */
        const sums = new Map();
        for (const name of names) {
          if (name === 'silence') continue;
          const pcm = toChannels(items.get(name), ch);
          const sec = pcm.length / ch / FS;
          writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
          for (const br of QUALITY_BITRATES) {
            const js = jsEncode51(pcm, ch, 960, br, 'cvbr', 'auto');
            const lib = libEncode51(f32, ch, 960, br, 'cvbr', 'auto');
            const row = [];
            for (const recs of [js, lib]) {
              const d = decodeCheck(recs, ch, 960, tmp);
              let n = 0;
              for (const c of d.lib) if (c.pcm) n += c.pcm.length;
              const dec = new Float32Array(n);
              let p = 0;
              for (const c of d.lib) {
                if (!c.pcm) continue;
                dec.set(c.pcm, p);
                p += c.pcm.length;
              }
              row.push({ kb: kbps(recs, sec), ...measure(pcm, dec, ch, tmp, DELAY51) });
            }
            const kinds = new Map();
            countKinds(js, kinds, new Map());
            const [a, b] = row;
            console.log([name, br / 1000, a.kb.toFixed(1), b.kb.toFixed(1), a.snr.toFixed(2), b.snr.toFixed(2), a.segSnr.toFixed(2), b.segSnr.toFixed(2), a.lsd.toFixed(2), b.lsd.toFixed(2), a.compare.toFixed(1), b.compare.toFixed(1), fmtMap(kinds)].join('\t'));
            if (!sums.has(br)) sums.set(br, []);
            sums.get(br).push([a.snr, b.snr, a.segSnr, b.segSnr, a.lsd, b.lsd, a.compare, b.compare]);
          }
        }
        for (const [br, rows] of sums) {
          const m = rows[0].map((_, i) => rows.reduce((s, r) => s + r[i], 0) / rows.length);
          console.log(['MEAN', br / 1000, '', '', ...m.map((v) => v.toFixed(2))].join('\t'));
        }
      }
      console.log('limits: SNR and segmental SNR punish the phase and spectral-shape changes a perceptual codec is allowed to make (SILK and hybrid most of all), the log-spectral distance ignores phase and time masking, and opus_compare is the decoder-conformance measure, not a listening test; none of them replaces listening. JS and lib rows are equal when the encoders are byte-identical.');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails) {
    console.log(`\nGATE 5.1: FAIL (${fails})`);
    process.exit(1);
  }
  console.log('\nGATE 5.1: PASS');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
