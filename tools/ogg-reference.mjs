// SPDX-License-Identifier: LGPL-3.0-or-later
//
// ogg-reference.mjs — Gate 5 harness: Ogg Opus (ogg.js) and multistream
// (multistream.js) against libogg, opusfile, opus-tools and libopus 1.6.1.
// Test-harness helper only: it is not part of the library.
//
// Sections:
//   1. opusenc: files written by opus-tools' opusenc (mono, stereo, 5.1,
//      7.1; bitrates, every frame size, CBR/VBR/constrained VBR, odd
//      lengths, comments, resampled input, page delays) read by the JS
//      reader: its sample count equals opusfile's op_pcm_total and the
//      samples opusfile reads, its samples equal opusfile's (bit-exact),
//      the headers and comments equal opusfile's;
//   2. writer: files written by the JS writer (1 to 8 channels, mapping
//      families 0, 1 and 255, every frame size, CBR/VBR/constrained VBR,
//      lengths from 0 samples, long comments spanning pages) read by
//      opusfile: every file opens, op_pcm_total and the samples read equal
//      the input length, opusfile's output equals the JS reader's
//      (bit-exact); the harness's own page walker (a bitwise CRC, not
//      ogg.js's table) checks every page CRC, the page sequence, BOS/EOS,
//      the pre-skip (the encoder's delay, 120) and the final granule
//      position (pre-skip + input length);
//   3. multistream: on 5.1 and 7.1 (opusenc's files and JS surround
//      encodes, with lost packets concealed) the JS multistream decoder
//      against libopus's, channel by channel (return value, final range,
//      every sample bit-exact); libopus decodes every JS surround packet
//      (no error, the right sample count, the encoder's final range); and
//      with the reference build's SSE2 PVQ search installed the JS
//      multistream encoder's packets are byte-identical to libopus's
//      (opus_multistream_surround_encoder, families 0, 1 and 255, 1 to 8
//      channels, every frame size, CBR/VBR/constrained VBR, 'auto', 'max'
//      and a bitrate sweep);
//   4. hostile: mutated Ogg files (bit flips with and without a fixed-up
//      CRC, truncation, dropped, repeated and swapped pages, spliced
//      streams, broken lacing, absurd header fields, granule positions
//      going backwards, huge comment lengths, a chained and a multiplexed
//      file) fed whole and in random chunks: only OggOpusError is thrown,
//      within a time bound, with the reader's buffers bounded; opusfile's
//      verdict on the same files is counted for information;
//   5. limits: the crafted streams of tools/ogg-limits.mjs (the Stage 6.1
//      security check's reproducers), each read in its own process: output,
//      peak RSS and time within bounds set by the input size.
//
// CLI: node tools/ogg-reference.mjs [--quick] [--fail-fast] [--write-fixture]
//   --quick: a subset (used by tools/ogg-mutations.mjs); --write-fixture:
//   rewrite test/fixtures/ogg.json (hashes of the JS writer's files and of
//   the multistream encoder's packets for generated signals, all checked
//   against libopus and opusfile first).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OggOpus, OggOpusError, OggOpusReader } from '../ogg.js';
import { OpusMultistreamDecoder, OpusMultistreamEncoder } from '../multistream.js';
import { setPvqSearchForTesting } from '../celt/vq.js';
import { refDir } from './celt-reference.mjs';
import { excerpts, generate, haveAudio, sse2Search } from './encoder-reference.mjs';
import { LIMIT_CASES, checkLimitCase, runLimitCase } from './ogg-limits.mjs';
import { prng } from './ec-reference.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const oggDriver = join(refDir, 'drivers', 'oggdrv');
export const msDriver = join(refDir, 'drivers', 'msdrv');
export const opusencBin = join(refDir, 'deps', 'bin', 'opusenc');
export const haveOggRef = existsSync(oggDriver) && existsSync(msDriver) && existsSync(opusencBin);
export const fixturePath = join(repo, 'test', 'fixtures', 'ogg.json');
const FS = 48000;

// --- signals -------------------------------------------------------------------

/**
 * A multichannel test signal, planar: channel k takes one side of a stereo
 * source (generated signals, or excerpts of the freely licensed recordings
 * when they are there), with a low tone on the LFE channel of 5.1 and 7.1
 * (Vorbis order: index 5 and 7).
 * @param {number} ch
 * @param {number} n samples per channel
 * @param {number} seed
 * @returns {Float32Array[]}
 */
export function multichannel(ch, n, seed) {
  const sec = Math.ceil(n / FS) + 1;
  /** @type {Float32Array[]} */
  let sources;
  if (haveAudio && seed % 2 === 1) {
    const ex = [...excerpts().values()];
    sources = [0, 1, 2, 3].map((k) => ex[(seed + k * 3) % ex.length]);
  } else {
    const names = ['chord', 'transients', 'pan', 'noise', 'sweep', 'tone'];
    sources = [0, 1, 2, 3].map((k) => generate(names[(seed + k) % names.length], sec));
  }
  const lfe = ch === 6 ? 5 : ch === 8 ? 7 : -1;
  const r = prng(seed * 7919 + ch);
  return Array.from({ length: ch }, (_, c) => {
    const out = new Float32Array(n);
    if (c === lfe) {
      for (let i = 0; i < n; i++) out[i] = Math.fround(0.4 * Math.sin((2 * Math.PI * 45 * i) / FS) + 0.01 * (r.next() * 2 - 1));
      return out;
    }
    const src = sources[(c >> 1) % 4];
    const side = c & 1;
    const off = (c * 4801) % Math.max(1, src.length / 2 - n);
    for (let i = 0; i < n; i++) out[i] = src[2 * (off + i) + side] ?? 0;
    return out;
  });
}

/** @param {Float32Array[]} chans */
function interleave(chans) {
  const ch = chans.length;
  const n = chans[0].length;
  const out = new Float32Array(n * ch);
  for (let c = 0; c < ch; c++) for (let i = 0; i < n; i++) out[i * ch + c] = chans[c][i];
  return out;
}

/** @param {Float32Array[]} chans 16-bit little-endian, interleaved (opusenc --raw) */
function s16(chans) {
  const x = interleave(chans);
  const b = Buffer.alloc(2 * x.length);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32768))), 2 * i);
  return b;
}

// --- the harness's own Ogg page walker (independent of ogg.js) ---------------------

/** Bitwise Ogg CRC-32 (no table). @param {Uint8Array} b */
function crcBitwise(b) {
  let crc = 0;
  for (let i = 0; i < b.length; i++) {
    crc ^= b[i] << 24;
    for (let k = 0; k < 8; k++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

/**
 * @typedef {{ flags: number, granule: bigint, serial: number, seq: number, crcOk: boolean, packets: Uint8Array[], continues: boolean }} WalkPage
 */

/**
 * Walk the pages of a well-formed file (throws on anything else).
 * @param {Uint8Array} b
 * @returns {WalkPage[]}
 */
export function walkPages(b) {
  /** @type {WalkPage[]} */
  const pages = [];
  let o = 0;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  /** @type {number[]} */
  let carry = [];
  while (o < b.length) {
    if (String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]) !== 'OggS') throw new Error(`no page at ${o}`);
    const nseg = b[o + 26];
    const lacing = b.subarray(o + 27, o + 27 + nseg);
    let body = 0;
    for (const l of lacing) body += l;
    const size = 27 + nseg + body;
    const page = Uint8Array.from(b.subarray(o, o + size));
    const stored = new DataView(page.buffer).getUint32(22, true);
    page.fill(0, 22, 26);
    /** @type {Uint8Array[]} */
    const packets = [];
    let p = o + 27 + nseg;
    let start = p;
    for (const l of lacing) {
      p += l;
      if (l < 255) {
        packets.push(Uint8Array.from([...carry, ...b.subarray(start, p)]));
        carry = [];
        start = p;
      }
    }
    if (start < p) carry = [...carry, ...b.subarray(start, p)];
    pages.push({
      flags: b[o + 5], granule: v.getBigInt64(o + 6, true), serial: v.getUint32(o + 14, true), seq: v.getUint32(o + 18, true),
      crcOk: crcBitwise(page) === stored, packets, continues: carry.length > 0,
    });
    o += size;
  }
  return pages;
}

// --- reference tools -------------------------------------------------------------

/**
 * Read a file with opusfile (oggdrv).
 * @param {string} file
 * @param {string} tmp
 */
export function opusfileRead(file, tmp) {
  const out = join(tmp, 'of.f32');
  const r = spawnSync(oggDriver, [file, out], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`oggdrv failed (${r.status}): ${r.stderr}`);
  /** @type {Record<string, string[]>} */
  const info = {};
  /** @type {string[]} */
  const comments = [];
  /** @type {number[]} */
  const errors = [];
  for (const line of r.stdout.trim().split('\n')) {
    const [k, ...rest] = line.split(' ');
    if (k === 'comment') comments.push(Buffer.from(rest[0] ?? '', 'hex').toString('utf8'));
    else if (k === 'error') errors.push(Number(rest[0]));
    else info[k] = rest;
  }
  const open = Number(info.open?.[0]);
  if (open !== 0) return { open, comments, errors };
  const b = readFileSync(out);
  const h = info.head.map(Number);
  return {
    open,
    links: Number(info.links[0]),
    head: { version: h[0], channels: h[1], preSkip: h[2], inputSampleRate: h[3], outputGain: h[4], family: h[5], streams: h[6], coupled: h[7], mapping: h.slice(8) },
    vendor: Buffer.from(info.vendor[0] ?? '', 'hex').toString('utf8'),
    comments,
    pcmTotal: Number(info.pcm_total[0]),
    samples: Number(info.samples[0]),
    errors,
    pcm: new Float32Array(b.buffer, b.byteOffset, b.length >> 2),
  };
}

/**
 * Multistream decode with libopus (msdrv dec).
 * @param {{ channels: number, streams: number, coupled: number, mapping: ArrayLike<number> }} l
 * @param {(Uint8Array | null)[]} packets null: lost
 * @param {string} tmp
 * @returns {{ ret: number, range: number, pcm: Float32Array }[]}
 */
export function libMsDecode(l, packets, tmp) {
  const file = join(tmp, 'ms.bit');
  writeBits(file, packets.map((p) => ({ data: p ?? new Uint8Array(0), range: 0 })));
  const r = spawnSync(msDriver, ['dec', String(l.channels), String(l.streams), String(l.coupled), Array.from(l.mapping).join(','), file], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`msdrv dec failed (${r.status}): ${r.stderr}`);
  const b = r.stdout;
  const out = [];
  let o = 0;
  while (o < b.length) {
    const ret = b.readInt32LE(o);
    const range = b.readUInt32LE(o + 4);
    o += 8;
    const n = ret > 0 ? ret * l.channels : 0;
    out.push({ ret, range, pcm: new Float32Array(b.buffer.slice(b.byteOffset + o, b.byteOffset + o + 4 * n)) });
    o += 4 * n;
  }
  return out;
}

/**
 * The same with the JS multistream decoder.
 * @param {{ channels: number, streams: number, coupled: number, mapping: ArrayLike<number> }} l
 * @param {(Uint8Array | null)[]} packets
 */
export function jsMsDecode(l, packets) {
  const dec = new OpusMultistreamDecoder(l);
  const pcm = new Float32Array(5760 * l.channels);
  return packets.map((p) => {
    const ret = dec.decodeFloat(p, p ? p.length : 0, pcm, 5760, 0);
    return { ret, range: dec.finalRange >>> 0, pcm: pcm.slice(0, ret > 0 ? ret * l.channels : 0) };
  });
}

/**
 * @param {string} file
 * @param {{ data: Uint8Array, range: number }[]} recs
 */
function writeBits(file, recs) {
  const parts = [];
  for (const r of recs) {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(r.data.length, 0);
    h.writeUInt32BE(r.range >>> 0, 4);
    parts.push(h, Buffer.from(r.data));
  }
  writeFileSync(file, Buffer.concat(parts));
}

/**
 * Multistream encode with libopus (msdrv enc).
 * @param {string} file interleaved float32
 * @param {number} ch
 * @param {number} family
 * @param {number} fs
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} mode
 */
export function libMsEncode(file, ch, family, fs, bitrate, mode) {
  const r = spawnSync(msDriver, ['enc', String(ch), String(family), String(fs), String(bitrate), mode, file], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`msdrv enc failed (${r.status}): ${r.stderr}`);
  const b = r.stdout;
  const recs = [];
  let p = 0;
  while (p < b.length) {
    const len = b.readUInt32BE(p);
    recs.push({ data: new Uint8Array(b.subarray(p + 8, p + 8 + len)), range: b.readUInt32BE(p + 4) });
    p += 8 + len;
  }
  return recs;
}

/** @param {'cbr' | 'vbr' | 'cvbr'} m */
const vbrOpt = (m) => (m === 'cbr' ? false : m === 'vbr' ? true : 'constrained');

/**
 * The JS multistream encoder on planar input (whole frames).
 * @param {Float32Array[]} chans
 * @param {number} family
 * @param {number} fs
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} mode
 */
export function jsMsEncode(chans, family, fs, bitrate, mode) {
  const ch = chans.length;
  const enc = new OpusMultistreamEncoder({ channels: ch, family: /** @type {0 | 1 | 255} */ (family), frameMs: (fs * 1000) / FS, bitrate, vbr: vbrOpt(mode), mode: 'celt' });
  const frame = Array.from({ length: ch }, () => new Float32Array(fs));
  const recs = [];
  for (let k = 0; (k + 1) * fs <= chans[0].length; k++) {
    for (let c = 0; c < ch; c++) frame[c].set(chans[c].subarray(k * fs, (k + 1) * fs));
    recs.push({ data: enc.encode(frame), range: enc.finalRange >>> 0 });
  }
  return { recs, layout: { channels: ch, streams: enc.streams, coupled: enc.coupled, mapping: enc.mapping } };
}

/**
 * Compare two decodes call by call.
 * @param {{ ret: number, range: number, pcm: Float32Array }[]} a
 * @param {{ ret: number, range: number, pcm: Float32Array }[]} b
 */
function sameDecodes(a, b) {
  if (a.length !== b.length) return `call count ${a.length} vs ${b.length}`;
  for (let k = 0; k < a.length; k++) {
    if (a[k].ret !== b[k].ret) return `packet ${k}: return ${a[k].ret} vs ${b[k].ret}`;
    if (a[k].range !== b[k].range) return `packet ${k}: final range ${a[k].range} vs ${b[k].range}`;
    const x = new Uint32Array(a[k].pcm.buffer, a[k].pcm.byteOffset, a[k].pcm.length);
    const y = new Uint32Array(b[k].pcm.buffer, b[k].pcm.byteOffset, b[k].pcm.length);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return `packet ${k}: sample ${i} differs`;
  }
  return '';
}

/**
 * The largest absolute difference between planar JS output and interleaved
 * opusfile output (-1 if the lengths differ); NaN-safe (bit compare first).
 * @param {Float32Array[]} js
 * @param {Float32Array} lib
 */
function maxDiff(js, lib) {
  const ch = js.length;
  if (lib.length !== js[0].length * ch) return -1;
  let m = 0;
  for (let c = 0; c < ch; c++) {
    const x = js[c];
    for (let i = 0; i < x.length; i++) {
      const y = lib[i * ch + c];
      if (Object.is(x[i], y)) continue;
      const d = Math.abs(x[i] - y);
      m = d > m || Number.isNaN(d) ? d : m;
    }
  }
  return m;
}

/** @param {Float32Array[]} js @param {Float32Array} lib */
function bitExact(js, lib) {
  const ch = js.length;
  if (lib.length !== js[0].length * ch) return false;
  const u = new Uint32Array(lib.buffer, lib.byteOffset, lib.length);
  const t = new Float32Array(1);
  const tu = new Uint32Array(t.buffer);
  for (let c = 0; c < ch; c++) {
    for (let i = 0; i < js[c].length; i++) {
      t[0] = js[c][i];
      if (tu[0] !== u[i * ch + c]) return false;
    }
  }
  return true;
}

// --- section 1: opusenc files ---------------------------------------------------

/**
 * @typedef {{ name: string, ch: number, n: number, seed: number, args: string[], rate?: number }} EncCase
 */

/** @param {boolean} quick @returns {EncCase[]} */
export function opusencCases(quick) {
  /** @type {EncCase[]} */
  const cases = [];
  const add = (/** @type {EncCase} */ c) => cases.push(c);
  const sec = quick ? 1 : 4;
  for (const fsz of ['2.5', '5', '10', '20', '40', '60']) {
    add({ name: `stereo-96k-${fsz}ms`, ch: 2, n: sec * FS + 1234, seed: 1, args: ['--bitrate', '96', '--framesize', fsz] });
    if (quick && fsz !== '20' && fsz !== '60') continue;
    add({ name: `mono-24k-${fsz}ms`, ch: 1, n: sec * FS + 77, seed: 2, args: ['--bitrate', '24', '--framesize', fsz] });
  }
  for (const [mode, flag] of [['cbr', '--hard-cbr'], ['cvbr', '--cvbr'], ['vbr', '--vbr']]) {
    add({ name: `stereo-64k-${mode}`, ch: 2, n: sec * FS + 3, seed: 3, args: ['--bitrate', '64', flag] });
    add({ name: `5.1-192k-${mode}`, ch: 6, n: sec * FS + 11, seed: 5, args: ['--bitrate', '192', flag] });
  }
  for (const br of quick ? ['8', '256'] : ['6', '12', '32', '128', '256']) {
    add({ name: `stereo-${br}k`, ch: 2, n: sec * FS, seed: 7, args: ['--bitrate', br] });
  }
  add({ name: '7.1-256k', ch: 8, n: sec * FS + 999, seed: 9, args: ['--bitrate', '256'] });
  // (opusenc downmixes surround to stereo below 16 kbit/s a channel: these two)
  add({ name: '7.1-96k-downmixed', ch: 8, n: sec * FS + 5, seed: 22, args: ['--bitrate', '96'] });
  add({ name: '5.1-64k-downmixed', ch: 6, n: sec * FS + 7, seed: 11, args: ['--bitrate', '64', '--framesize', '60'] });
  add({ name: '7.1-160k-10ms', ch: 8, n: sec * FS + 5, seed: 23, args: ['--bitrate', '160', '--framesize', '10'] });
  add({ name: '5.1-128k-60ms', ch: 6, n: sec * FS + 7, seed: 24, args: ['--bitrate', '128', '--framesize', '60'] });
  add({ name: '5.1-256k-2.5ms', ch: 6, n: sec * FS + 7, seed: 25, args: ['--bitrate', '256', '--framesize', '2.5'] });
  add({ name: 'mono-6k-speech', ch: 1, n: sec * FS + 13, seed: 12, args: ['--bitrate', '6', '--speech'] });
  add({ name: 'stereo-comments', ch: 2, n: FS + 1, seed: 13, args: ['--title', 'Tëst title', '--artist', 'An artist', '--artist', 'Another', '--comment', 'DESCRIPTION=line one', '--date', '2026', '--padding', '0'] });
  add({ name: 'stereo-odd-short', ch: 2, n: 333, seed: 14, args: [] });
  add({ name: 'stereo-one-sample', ch: 2, n: 1, seed: 15, args: [] });
  add({ name: 'stereo-44100-resampled', ch: 2, n: sec * 44100 + 17, seed: 16, args: ['--bitrate', '128'], rate: 44100 });
  add({ name: 'mono-16000-resampled', ch: 1, n: sec * 16000 + 3, seed: 17, args: ['--bitrate', '20'], rate: 16000 });
  add({ name: 'stereo-max-delay-0', ch: 2, n: sec * FS, seed: 18, args: ['--max-delay', '0'] });
  add({ name: 'stereo-max-delay-200', ch: 2, n: sec * FS, seed: 19, args: ['--max-delay', '200', '--framesize', '5'] });
  add({ name: '3ch-128k', ch: 3, n: sec * FS + 1, seed: 20, args: ['--bitrate', '128'] });
  add({ name: '4ch-128k', ch: 4, n: sec * FS + 2, seed: 21, args: ['--bitrate', '128'] });
  return cases;
}

/**
 * Encode a case with opusenc.
 * @param {EncCase} c
 * @param {string} tmp
 * @returns {string} the .opus path
 */
export function opusencFile(c, tmp) {
  const raw = join(tmp, `${c.name}.raw`);
  writeFileSync(raw, s16(multichannel(c.ch, c.n, c.seed)));
  const out = join(tmp, `${c.name}.opus`);
  const r = spawnSync(opusencBin, ['--quiet', '--raw', '--raw-bits', '16', '--raw-rate', String(c.rate ?? FS), '--raw-chan', String(c.ch),
    '--serial', String(1000 + c.seed), ...c.args, raw, out], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`opusenc ${c.name} failed (${r.status}): ${r.stderr}`);
  return out;
}

// --- section 2: writer cases --------------------------------------------------------

/**
 * @typedef {{ name: string, ch: number, family: 0 | 1 | 255, n: number, seed: number, frameMs: number, bitrate: number | 'auto' | 'max', vbr: boolean | 'constrained', comments: string[] }} WriteCase
 */

/** @param {boolean} quick @returns {WriteCase[]} */
export function writerCases(quick) {
  /** @type {WriteCase[]} */
  const cases = [];
  const sec = quick ? 1 : 3;
  /** @type {[number, 0 | 1 | 255][]} */
  const layouts = [[1, 0], [2, 0], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [7, 1], [8, 1], [1, 255], [3, 255], [8, 255]];
  let seed = 100;
  for (const [ch, family] of layouts) {
    if (quick && ![2, 6, 8].includes(ch)) continue;
    cases.push({ name: `${ch}ch-f${family}`, ch, family, n: sec * FS + 101, seed: seed++, frameMs: 20, bitrate: 48000 * ch, vbr: 'constrained', comments: [] });
  }
  for (const frameMs of [2.5, 5, 10, 20]) {
    for (const vbr of /** @type {(boolean | 'constrained')[]} */ ([false, true, 'constrained'])) {
      if (quick && frameMs !== 10) continue;
      cases.push({ name: `6ch-${frameMs}ms-${vbr}`, ch: 6, family: 1, n: sec * FS + 7, seed: seed++, frameMs, bitrate: 256000, vbr, comments: ['TITLE=surround'] });
      cases.push({ name: `2ch-${frameMs}ms-${vbr}`, ch: 2, family: 0, n: sec * FS + 9, seed: seed++, frameMs, bitrate: 96000, vbr, comments: [] });
    }
  }
  for (const n of [0, 1, 119, 120, 121, 959, 960, 961, 48000 * 2 + 3]) {
    cases.push({ name: `2ch-len-${n}`, ch: 2, family: 0, n, seed: seed++, frameMs: 20, bitrate: 64000, vbr: 'constrained', comments: [] });
  }
  for (const br of quick ? [/** @type {const} */ ('max')] : /** @type {(number | 'auto' | 'max')[]} */ ([6000, 'auto', 'max', 510000 * 8])) {
    cases.push({ name: `8ch-br-${br}`, ch: 8, family: 1, n: FS + 5, seed: seed++, frameMs: 20, bitrate: br, vbr: 'constrained', comments: [] });
  }
  cases.push({ name: 'long-comments', ch: 2, family: 0, n: FS, seed: seed++, frameMs: 20, bitrate: 64000, vbr: 'constrained',
    comments: ['TITLE=long', `DESCRIPTION=${'x'.repeat(70000)}`, `COMMENT=${'ü'.repeat(40000)}`, 'ARTIST=ünïcödé 測試'] });
  return cases;
}

/**
 * Write a case with the JS writer, in chunks of uneven size.
 * @param {WriteCase} c
 * @returns {{ bytes: Uint8Array, input: Float32Array[] }}
 */
export function writeCase(c) {
  const input = multichannel(c.ch, c.n, c.seed);
  const w = new OggOpus.Writer({ channels: c.ch, family: c.family, frameMs: c.frameMs, bitrate: c.bitrate, vbr: c.vbr, tags: { comments: c.comments }, serial: 0x5eed0000 + c.seed });
  const parts = [];
  const r = prng(c.seed);
  let o = 0;
  while (o < c.n) {
    const k = Math.min(c.n - o, 1 + Math.floor(r.next() * 3000));
    parts.push(w.write(input.map((x) => x.subarray(o, o + k))));
    o += k;
  }
  parts.push(w.end());
  return { bytes: Uint8Array.from(Buffer.concat(parts)), input };
}

/**
 * Structural checks of a JS-written file with the harness's own walker.
 * @param {Uint8Array} bytes
 * @param {number} n input samples
 * @returns {string} '' or the problem
 */
export function checkWrittenFile(bytes, n) {
  const pages = walkPages(bytes);
  if (pages.length < 3) return 'fewer than 3 pages';
  for (let k = 0; k < pages.length; k++) {
    const p = pages[k];
    if (!p.crcOk) return `page ${k}: bad CRC`;
    if (p.seq !== k) return `page ${k}: sequence ${p.seq}`;
    if (p.serial !== pages[0].serial) return `page ${k}: serial`;
    if (((p.flags & 2) !== 0) !== (k === 0)) return `page ${k}: BOS flag`;
    if (((p.flags & 4) !== 0) !== (k === pages.length - 1)) return `page ${k}: EOS flag`;
  }
  const head = pages[0].packets[0];
  if (pages[0].packets.length !== 1 || pages[0].granule !== 0n) return 'OpusHead page';
  const preSkip = head[10] | (head[11] << 8);
  if (preSkip !== 120) return `pre-skip ${preSkip}`;
  const last = pages[pages.length - 1];
  if (last.granule !== BigInt(preSkip + n)) return `final granule ${last.granule}, want ${preSkip + n}`;
  // the header pages: up to the one where the second packet (OpusTags) ends
  let first = 0;
  for (let k = 0, n = 0; k < pages.length; k++) {
    n += pages[k].packets.length;
    if (n >= 2) {
      first = k + 1;
      if (n > 2) return 'audio on a header page';
      break;
    }
  }
  for (let k = 1; k < first; k++) if (pages[k].granule !== (pages[k].packets.length ? 0n : -1n)) return `header page ${k}: granule ${pages[k].granule}`;
  let prev = 0n;
  for (const p of pages.slice(first)) {
    if (p.granule === -1n) return 'audio page without a granule position';
    if (p.granule < prev) return 'granule goes backwards';
    // at most one second of audio a page (plus the last packet's padding)
    if (p.granule - prev > 48000n + (p === last ? 960n : 0n)) return `page of ${p.granule - prev} samples`;
    prev = p.granule;
  }
  return '';
}

// --- section 4: hostile files -------------------------------------------------------

/**
 * Split a file into pages (offsets), for page-level mutations.
 * @param {Uint8Array} b
 */
function pageSpans(b) {
  const spans = [];
  let o = 0;
  while (o + 27 <= b.length) {
    const nseg = b[o + 26];
    let body = 0;
    for (let i = 0; i < nseg; i++) body += b[o + 27 + i];
    const size = 27 + nseg + body;
    spans.push([o, o + size]);
    o += size;
  }
  return spans;
}

/** Recompute the CRC of the page at [s, e). @param {Uint8Array} b @param {number} s @param {number} e */
function fixCrc(b, s, e) {
  b.fill(0, s + 22, s + 26);
  new DataView(b.buffer, b.byteOffset).setUint32(s + 22, crcBitwise(b.subarray(s, e)), true);
}

/**
 * A copy with the OpusHead output gain set (Q7.8 dB).
 * @param {Uint8Array} src
 * @param {number} gain
 */
export function withGain(src, gain) {
  const b = Uint8Array.from(src);
  const [s, e] = pageSpans(b)[0];
  new DataView(b.buffer).setInt16(s + 27 + b[s + 26] + 16, gain, true);
  fixCrc(b, s, e);
  return b;
}

/**
 * A copy with the OpusHead pre-skip set.
 * @param {Uint8Array} src
 * @param {number} preSkip
 */
export function withPreSkip(src, preSkip) {
  const b = Uint8Array.from(src);
  const [s, e] = pageSpans(b)[0];
  new DataView(b.buffer).setUint16(s + 27 + b[s + 26] + 10, preSkip, true);
  fixCrc(b, s, e);
  return b;
}

/**
 * A copy with every audio page's granule position moved on by d.
 * @param {Uint8Array} src
 * @param {number} d
 */
export function withGranuleOffset(src, d) {
  const b = Uint8Array.from(src);
  const v = new DataView(b.buffer);
  for (const [s, e] of pageSpans(b).slice(2)) {
    const g = v.getBigInt64(s + 6, true);
    if (g !== -1n) v.setBigInt64(s + 6, g + BigInt(d), true);
    fixCrc(b, s, e);
  }
  return b;
}

/**
 * Hostile variants of a valid file.
 * @param {Uint8Array} src
 * @param {Uint8Array} other another valid file (for splicing)
 * @param {number} seed
 * @param {number} count random mutations
 * @returns {{ kind: string, bytes: Uint8Array }[]}
 */
export function hostileFiles(src, other, seed, count) {
  const r = prng(seed);
  const pick = (/** @type {number} */ n) => Math.floor(r.next() * n);
  const spans = pageSpans(src);
  const join2 = (/** @type {Uint8Array[]} */ parts) => Uint8Array.from(Buffer.concat(parts));
  /** @type {{ kind: string, bytes: Uint8Array }[]} */
  const out = [];
  const pageAt = (/** @type {number} */ k) => src.subarray(spans[k][0], spans[k][1]);
  /** Header page variants, CRC fixed: set bytes of the OpusHead packet. */
  const headVariant = (/** @type {string} */ kind, /** @type {(h: Uint8Array) => Uint8Array} */ fn) => {
    const s0 = spans[0];
    const nseg = src[s0[0] + 26];
    const head = src.subarray(s0[0] + 27 + nseg, s0[1]);
    const nh = fn(Uint8Array.from(head));
    const lacing = [];
    let len = nh.length;
    while (len >= 255) {
      lacing.push(255);
      len -= 255;
    }
    lacing.push(len);
    const page = new Uint8Array(27 + lacing.length + nh.length);
    page.set(src.subarray(s0[0], s0[0] + 26));
    page[26] = lacing.length;
    page.set(lacing, 27);
    page.set(nh, 27 + lacing.length);
    fixCrc(page, 0, page.length);
    out.push({ kind, bytes: join2([page, src.subarray(s0[1])]) });
  };
  headVariant('head-channels-0', (h) => (h[9] = 0, h));
  headVariant('head-channels-255-family1', (h) => Uint8Array.from([...h.subarray(0, 9), 255, ...h.subarray(10, 18), 1, 1, 0, ...new Array(255).fill(0)]));
  headVariant('head-channels-mismatch', (h) => (h[9] = h[9] + 1, h));
  headVariant('head-family-2', (h) => (h[18] = 2, h));
  headVariant('head-family-3', (h) => (h[18] = 3, h));
  headVariant('head-streams-0', (h) => Uint8Array.from([...h.subarray(0, 9), 2, ...h.subarray(10, 18), 1, 0, 0, 0, 1]));
  headVariant('head-coupled-gt-streams', (h) => Uint8Array.from([...h.subarray(0, 9), 2, ...h.subarray(10, 18), 1, 1, 2, 0, 1]));
  headVariant('head-mapping-out-of-range', (h) => Uint8Array.from([...h.subarray(0, 9), 2, ...h.subarray(10, 18), 255, 1, 1, 0, 7]));
  headVariant('head-silent-channels', (h) => Uint8Array.from([...h.subarray(0, 9), 4, ...h.subarray(10, 18), 255, 1, 1, 255, 0, 1, 255]));
  headVariant('head-short', (h) => h.subarray(0, 18));
  headVariant('head-version-16', (h) => (h[8] = 16, h));
  headVariant('head-preskip-65535', (h) => (h[10] = 0xff, h[11] = 0xff, h));
  // a pre-skip longer than the whole (1 s) stream
  out.push({ kind: 'preskip-past-end', bytes: withPreSkip(other, 65535) });
  headVariant('head-gain-max', (h) => (h[16] = 0xff, h[17] = 0x7f, h));
  headVariant('head-gain-min', (h) => (h[16] = 0x00, h[17] = 0x80, h));
  headVariant('head-huge-padding', (h) => Uint8Array.from([...h, ...new Array(60000).fill(7)]));
  // Comment header with absurd lengths (CRC fixed).
  {
    const s1 = spans[1];
    const nseg = src[s1[0] + 26];
    const off = s1[0] + 27 + nseg;
    for (const [kind, at, val] of [['tags-vendor-len-huge', 8, 0xfffffff0], ['tags-count-huge', -1, 0x7fffffff], ['tags-comment-len-huge', -2, 0xffffffff]]) {
      const b = Uint8Array.from(src);
      const v = new DataView(b.buffer);
      const vlen = v.getUint32(off + 8, true);
      const pos = at === 8 ? off + 8 : at === -1 ? off + 12 + vlen : off + 16 + vlen;
      if (pos + 4 > s1[1]) continue;
      v.setUint32(pos, /** @type {number} */ (val), true);
      fixCrc(b, s1[0], s1[1]);
      out.push({ kind: /** @type {string} */ (kind), bytes: b });
    }
  }
  // Granule going backwards (CRC fixed), and the first audio page's granule too small.
  if (spans.length > 4) {
    const b = Uint8Array.from(src);
    const v = new DataView(b.buffer);
    const k = 3;
    v.setBigInt64(spans[k][0] + 6, v.getBigInt64(spans[k - 1][0] + 6, true) - 1n, true);
    fixCrc(b, spans[k][0], spans[k][1]);
    out.push({ kind: 'granule-backwards', bytes: b });
    const b2 = Uint8Array.from(src);
    const v2 = new DataView(b2.buffer);
    v2.setBigInt64(spans[2][0] + 6, 1n, true);
    fixCrc(b2, spans[2][0], spans[2][1]);
    out.push({ kind: 'granule-first-too-small', bytes: b2 });
    const b3 = Uint8Array.from(src);
    new DataView(b3.buffer).setBigInt64(spans[2][0] + 6, 0x7fffffffffffffffn, true);
    fixCrc(b3, spans[2][0], spans[2][1]);
    out.push({ kind: 'granule-huge', bytes: b3 });
  }
  // Absurd lacing: a segment count larger than the page, CRC fixed; lacing all 255.
  {
    const k = Math.min(2, spans.length - 1);
    const b = Uint8Array.from(src);
    b[spans[k][0] + 26] = b[spans[k][0] + 26] === 255 ? 1 : 255;
    out.push({ kind: 'lacing-count-changed', bytes: b });
    const b2 = Uint8Array.from(src);
    const nseg = b2[spans[k][0] + 26];
    b2.fill(255, spans[k][0] + 27, spans[k][0] + 27 + nseg);
    fixCrc(b2, spans[k][0], Math.min(spans[k][1], b2.length));
    out.push({ kind: 'lacing-all-255', bytes: b2 });
  }
  // Page-level edits.
  if (spans.length > 4) {
    const pages = spans.map((_, k) => pageAt(k));
    out.push({ kind: 'drop-page', bytes: join2(pages.filter((_, k) => k !== 3)) });
    out.push({ kind: 'repeat-page', bytes: join2([...pages.slice(0, 4), pages[3], ...pages.slice(4)]) });
    out.push({ kind: 'swap-pages', bytes: join2([...pages.slice(0, 2), pages[3], pages[2], ...pages.slice(4)]) });
    out.push({ kind: 'no-eos', bytes: join2(pages.slice(0, -1)) });
    out.push({ kind: 'drop-tags', bytes: join2([pages[0], ...pages.slice(2)]) });
    out.push({ kind: 'headers-only', bytes: join2(pages.slice(0, 2)) });
    out.push({ kind: 'chained', bytes: join2([src, other]) });
    out.push({ kind: 'spliced-mid', bytes: join2([src.subarray(0, spans[3][1]), other.subarray(pageSpans(other)[3][0])]) });
    out.push({ kind: 'garbage-between', bytes: join2([...pages.slice(0, 3), Uint8Array.of(1, 2, 3), ...pages.slice(3)]) });
    out.push({ kind: 'leading-garbage', bytes: join2([Uint8Array.of(0x49, 0x44, 0x33, 0, 0), src]) });
    // Multiplexed: interleave the pages of two streams (other serial) — valid Ogg.
    const op = pageSpans(other).map(([s, e]) => other.subarray(s, e));
    if (new DataView(op[0].buffer, op[0].byteOffset).getUint32(14, true) !== new DataView(pages[0].buffer, pages[0].byteOffset).getUint32(14, true)) {
      const mixed = [pages[0], op[0]];
      for (let k = 1; k < Math.max(pages.length, op.length); k++) {
        if (k < pages.length) mixed.push(pages[k]);
        if (k < op.length) mixed.push(op[k]);
      }
      out.push({ kind: 'multiplexed', bytes: join2(mixed) });
    }
  }
  out.push({ kind: 'granule-offset', bytes: withGranuleOffset(src, 987654) });
  out.push({ kind: 'empty', bytes: new Uint8Array(0) });
  out.push({ kind: 'not-ogg', bytes: Uint8Array.from(Buffer.from('RIFF....WAVEfmt this is not an Ogg file at all')) });
  // Random: bit flips (CRC left: must be caught), bit flips with the CRC fixed
  // (reach the parser and decoder), truncations, random bytes.
  for (let i = 0; i < count; i++) {
    const kind = i % 4;
    if (kind === 0) {
      const b = Uint8Array.from(src);
      for (let j = 0; j <= pick(4); j++) b[pick(b.length)] ^= 1 << pick(8);
      out.push({ kind: 'flip', bytes: b });
    } else if (kind === 1) {
      const b = Uint8Array.from(src);
      const k = pick(spans.length);
      const [s, e] = spans[k];
      for (let j = 0; j <= pick(6); j++) b[s + 4 + pick(e - s - 4)] ^= 1 << pick(8);
      // fix the CRC only if the page structure (lacing) still fits the file
      let body = 0;
      for (let q = 0; q < b[s + 26]; q++) body += b[s + 27 + q];
      const e2 = s + 27 + b[s + 26] + body;
      if (b[s + 26] !== undefined && e2 <= b.length) fixCrc(b, s, e2);
      out.push({ kind: 'flip-crc-fixed', bytes: b });
    } else if (kind === 2) {
      out.push({ kind: 'truncate', bytes: src.slice(0, pick(src.length)) });
    } else {
      const b = Uint8Array.from(src);
      const at = spans[Math.min(spans.length - 1, 2 + pick(Math.max(1, spans.length - 2)))][0];
      const len = pick(200);
      for (let j = 0; j < len && at + 27 + j < b.length; j++) b[at + 27 + j] = pick(256);
      fixCrc(b, at, Math.min(b.length, at + 27 + b[at + 26] + [...b.subarray(at + 27, at + 27 + b[at + 26])].reduce((x, y) => x + y, 0)));
      out.push({ kind: 'random-bytes-crc-fixed', bytes: b });
    }
  }
  return out;
}

/**
 * The verdict expected for the deterministic hostile kinds.
 * @type {Record<string, 'ok' | 'error'>}
 */
export const EXPECT = {
  'head-channels-0': 'error', 'head-channels-255-family1': 'error', 'head-channels-mismatch': 'error', 'head-family-2': 'error',
  'head-family-3': 'error', 'head-streams-0': 'error', 'head-coupled-gt-streams': 'error', 'head-mapping-out-of-range': 'error',
  'head-short': 'error', 'head-version-16': 'error', 'tags-vendor-len-huge': 'error', 'tags-count-huge': 'error', 'tags-comment-len-huge': 'error',
  'granule-backwards': 'error', 'granule-first-too-small': 'error', 'lacing-count-changed': 'error', 'drop-page': 'error', 'repeat-page': 'error',
  'swap-pages': 'error', 'no-eos': 'error', 'drop-tags': 'error', 'headers-only': 'error', 'chained': 'ok', 'multiplexed': 'ok', 'granule-offset': 'ok',
  'garbage-between': 'error', 'leading-garbage': 'error', empty: 'error', 'not-ogg': 'error', 'head-gain-max': 'ok', 'head-gain-min': 'ok',
  'head-preskip-65535': 'ok', 'preskip-past-end': 'error', 'head-huge-padding': 'error',
};

/**
 * Feed a file to the JS reader whole and in random chunks.
 * @param {Uint8Array} bytes
 * @param {number} seed
 * @returns {{ verdict: 'ok' | 'error', other: string, ms: number, samples: number, maxBuf: number }}
 */
export function readHostile(bytes, seed) {
  const t0 = performance.now();
  let verdict = /** @type {'ok' | 'error'} */ ('ok');
  let other = '';
  let samples = 0;
  let maxBuf = 0;
  const r = prng(seed);
  for (const chunked of [false, true]) {
    const rd = new OggOpusReader();
    let v = /** @type {'ok' | 'error'} */ ('ok');
    let n = 0;
    try {
      let o = 0;
      while (o < bytes.length || o === 0) {
        const k = chunked ? Math.min(bytes.length - o, 1 + Math.floor(r.next() * 5000)) : bytes.length;
        for (const b of rd.push(bytes.subarray(o, o + k))) n += b[0].length;
        maxBuf = Math.max(maxBuf, rd.buf.length, rd.partialLen);
        o += k;
        if (k === 0) break;
      }
      rd.end();
    } catch (e) {
      if (e instanceof OggOpusError) v = 'error';
      else other = `${/** @type {Error} */ (e).name}: ${/** @type {Error} */ (e).message}`;
    }
    if (chunked && v !== verdict) other ||= `whole: ${verdict}, chunked: ${v}`;
    if (chunked && n !== samples && v === 'ok') other ||= `whole: ${samples} samples, chunked: ${n}`;
    verdict = v;
    samples = n;
  }
  return { verdict, other, ms: performance.now() - t0, samples, maxBuf };
}

// --- fixture ----------------------------------------------------------------------

export const FIXTURE_WRITES = /** @type {const} */ ([
  { name: 'mono-f0', ch: 1, family: 0, n: 4801, frameMs: 20, bitrate: 32000, vbr: 'constrained' },
  { name: 'stereo-f0-cbr-10ms', ch: 2, family: 0, n: 4803, frameMs: 10, bitrate: 64000, vbr: false },
  { name: '5.1-f1', ch: 6, family: 1, n: 4807, frameMs: 20, bitrate: 192000, vbr: 'constrained' },
  { name: '7.1-f1-vbr-5ms', ch: 8, family: 1, n: 4809, frameMs: 5, bitrate: 256000, vbr: true },
  { name: '3ch-f255', ch: 3, family: 255, n: 4811, frameMs: 20, bitrate: 96000, vbr: 'constrained' },
]);

/** @param {Uint8Array} b */
export const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/**
 * The fixture's file for one entry (generated signals only: no audio files).
 * @param {(typeof FIXTURE_WRITES)[number]} e
 */
export function fixtureFile(e) {
  const input = Array.from({ length: e.ch }, (_, c) => {
    const g = generate(['chord', 'transients', 'pan', 'sweep'][c % 4], 1);
    return Float32Array.from({ length: e.n }, (_, i) => g[2 * i + (c & 1)]);
  });
  return { bytes: OggOpus.encode(input, { family: e.family, frameMs: e.frameMs, bitrate: e.bitrate, vbr: e.vbr, serial: 0x0991, tags: { comments: [`TITLE=${e.name}`] } }), input };
}

// --- main ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const quick = args.includes('--quick');
  const failFast = args.includes('--fail-fast');
  if (!haveOggRef) {
    console.log('# reference missing (oggdrv, msdrv, opusenc): run tools/fetch-reference.sh');
    process.exit(2);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-ogg-'));
  let failures = 0;
  const fail = (/** @type {string} */ msg) => {
    failures++;
    console.log(`FAIL ${msg}`);
    if (failFast) {
      rmSync(tmp, { recursive: true, force: true });
      process.exit(1);
    }
  };
  try {
    // 1. opusenc -> JS reader
    {
      const cases = opusencCases(quick);
      let exact = 0;
      let samples = 0;
      let pages = 0;
      let worst = 0;
      let edits = 0;
      for (const c of cases) {
        const file = opusencFile(c, tmp);
        const bytes = Uint8Array.from(readFileSync(file));
        const lib = opusfileRead(file, tmp);
        if (lib.open !== 0) {
          fail(`opusenc ${c.name}: opusfile cannot open its own file (${lib.open})`);
          continue;
        }
        const wp = walkPages(bytes);
        pages += wp.length;
        if (!wp.every((p) => p.crcOk)) fail(`opusenc ${c.name}: page CRC`);
        let js;
        try {
          js = OggOpus.decode(bytes);
        } catch (e) {
          fail(`opusenc ${c.name}: JS reader: ${/** @type {Error} */ (e).message}`);
          continue;
        }
        const n = js.channels[0].length;
        samples += n * c.ch;
        if (n !== lib.pcmTotal || n !== lib.samples) fail(`opusenc ${c.name}: JS ${n} samples, op_pcm_total ${lib.pcmTotal}, read ${lib.samples}`);
        const d = maxDiff(js.channels, /** @type {Float32Array} */ (lib.pcm));
        worst = Math.max(worst, d);
        if (bitExact(js.channels, /** @type {Float32Array} */ (lib.pcm))) exact++;
        else fail(`opusenc ${c.name}: samples differ from opusfile (max abs diff ${d})`);
        const h = js.head;
        const lh = /** @type {NonNullable<typeof lib.head>} */ (lib.head);
        if (h.channels !== lh.channels || h.preSkip !== lh.preSkip || h.inputSampleRate !== lh.inputSampleRate || h.outputGain !== lh.outputGain ||
          h.family !== lh.family || h.streams !== lh.streams || h.coupled !== lh.coupled || Array.from(h.mapping).join() !== lh.mapping.join()) {
          fail(`opusenc ${c.name}: header differs from opusfile's`);
        }
        if (js.tags.vendor !== lib.vendor || js.tags.comments.join('\n') !== lib.comments.join('\n')) fail(`opusenc ${c.name}: comments differ`);
        // The same file with an output gain, and with every granule position
        // moved on (a stream cut from a longer one): still equal to opusfile.
        if (c.ch <= 2 || c.name.startsWith('5.1-192k-cvbr')) {
          for (const [kind, edit] of /** @type {[string, (b: Uint8Array) => Uint8Array][]} */ ([
            ['gain -7.8 dB', (b) => withGain(b, -2000)], ['gain +3 dB', (b) => withGain(b, 768)], ['granules + 123456', (b) => withGranuleOffset(b, 123456)]])) {
            const b2 = edit(bytes);
            const f2 = join(tmp, 'edit.opus');
            writeFileSync(f2, b2);
            const lib2 = opusfileRead(f2, tmp);
            const js2 = OggOpus.decode(b2);
            edits++;
            if (lib2.open !== 0 || js2.channels[0].length !== lib2.samples || !bitExact(js2.channels, /** @type {Float32Array} */ (lib2.pcm))) {
              fail(`opusenc ${c.name} (${kind}): differs from opusfile`);
            }
          }
        }
      }
      console.log(`== opusenc: ${cases.length} files (${pages} pages, CRCs checked) read by the JS reader: sample count == op_pcm_total == opusfile's read on ${cases.length}; bit-exact with opusfile on ${exact}/${cases.length} (max abs diff ${worst}); ${samples} samples; ${edits} copies with an output gain or moved granule positions also bit-exact`);
    }
    // 2. JS writer -> opusfile
    {
      const cases = writerCases(quick);
      let ok = 0;
      let pages = 0;
      let f255 = 0;
      for (const c of cases) {
        const { bytes } = writeCase(c);
        const problem = checkWrittenFile(bytes, c.n);
        pages += walkPages(bytes).length;
        if (problem) fail(`writer ${c.name}: ${problem}`);
        const file = join(tmp, `${c.name}.opus`);
        writeFileSync(file, bytes);
        const lib = opusfileRead(file, tmp);
        if (c.family === 255) {
          // opusfile refuses family 255 (OP_EIMPL, "general purpose players
          // should not attempt to play back" it): libopus decodes the packets
          // instead, and the JS reader's output must be that, trimmed.
          if (lib.open !== -130) fail(`writer ${c.name}: opusfile's verdict on family 255 changed (${lib.open})`);
          f255++;
          const wp = walkPages(bytes);
          const head = wp[0].packets[0];
          const layout = { channels: c.ch, streams: head[19], coupled: head[20], mapping: Array.from(head.subarray(21, 21 + c.ch)) };
          const dec = libMsDecode(layout, wp.flatMap((p) => p.packets).slice(2), tmp);
          const all = Float32Array.from(dec.flatMap((d) => Array.from(d.pcm)));
          const want = all.subarray(120 * c.ch, (120 + c.n) * c.ch);
          const js = OggOpus.decode(bytes);
          if (dec.some((d) => d.ret <= 0) || js.channels[0].length !== c.n || !bitExact(js.channels, want)) fail(`writer ${c.name}: JS reader differs from libopus's decode of the packets`);
          else ok++;
          continue;
        }
        if (lib.open !== 0) {
          fail(`writer ${c.name}: opusfile cannot open it (${lib.open})`);
          continue;
        }
        if (lib.pcmTotal !== c.n || lib.samples !== c.n || lib.errors.length) {
          fail(`writer ${c.name}: op_pcm_total ${lib.pcmTotal}, read ${lib.samples}, want ${c.n}; errors ${lib.errors.join(',')}`);
          continue;
        }
        if (lib.comments.join('\n') !== c.comments.join('\n')) fail(`writer ${c.name}: comments`);
        const js = OggOpus.decode(bytes);
        if (!bitExact(js.channels, /** @type {Float32Array} */ (lib.pcm))) {
          fail(`writer ${c.name}: opusfile's output differs from the JS reader's (max abs diff ${maxDiff(js.channels, /** @type {Float32Array} */ (lib.pcm))})`);
          continue;
        }
        ok++;
      }
      console.log(`== writer: ${cases.length} JS-written files (${pages} pages): opusfile opens all but family 255 (which it refuses by design; those ${f255} checked against libopus's decode of the packets), op_pcm_total and samples read == input length, output == JS reader's on ${ok}/${cases.length}; CRCs, sequence, BOS/EOS, pre-skip 120 and final granule (pre-skip + length) checked by the harness`);
    }
    // 3. multistream
    {
      const sse2 = sse2Search();
      let compared = 0;
      let packets = 0;
      let jsPackets = 0;
      // 3a. JS decoder vs libopus decoder on opusenc's 5.1 / 7.1 files, with losses
      for (const c of opusencCases(quick).filter((x) => x.ch >= 6)) {
        const file = opusencFile(c, tmp);
        const wp = walkPages(Uint8Array.from(readFileSync(file)));
        const head = wp[0].packets[0];
        const ch = head[9];
        if (head[18] !== 1 || ch < 6) continue; // downmixed by opusenc
        const layout = { channels: ch, streams: head[19], coupled: head[20], mapping: Array.from(head.subarray(21, 21 + ch)) };
        const audio = wp.flatMap((p) => p.packets).slice(2);
        const r = prng(c.seed);
        /** @type {(Uint8Array | null)[]} */
        const withLoss = audio.map((p) => (r.next() < 0.05 ? null : p));
        for (const list of [audio, withLoss]) {
          const why = sameDecodes(jsMsDecode(layout, list), libMsDecode(layout, list, tmp));
          if (why) fail(`multistream decode ${c.name}: ${why}`);
          compared++;
          packets += list.length;
        }
      }
      // 3b. JS surround encodes: libopus decodes them; the JS decoder matches
      for (const [ch, br, fs] of /** @type {[number, number, number][]} */ ([[6, 256000, 960], [8, 384000, 960], [6, 64000, 480], [8, 128000, 240], [6, 500000, 120]])) {
        const input = multichannel(ch, (quick ? 1 : 3) * FS, ch + br);
        const { recs, layout } = jsMsEncode(input, 1, fs, br, 'cvbr');
        const lib = libMsDecode(layout, recs.map((x) => x.data), tmp);
        const js = jsMsDecode(layout, recs.map((x) => x.data));
        let bad = 0;
        for (let k = 0; k < recs.length; k++) if (lib[k].ret !== fs || lib[k].range !== recs[k].range) bad++;
        if (bad) fail(`multistream ${ch}ch ${br}: libopus rejects or mis-decodes ${bad}/${recs.length} JS packets`);
        const why = sameDecodes(js, lib);
        if (why) fail(`multistream ${ch}ch ${br}: JS decoder vs libopus: ${why}`);
        jsPackets += recs.length;
        compared++;
      }
      console.log(`== multistream decode: ${compared} 5.1/7.1 decodes (${packets} opusenc packets, 5 % lost and concealed in half; ${jsPackets} JS surround packets): JS == libopus channel by channel (return, final range, samples); libopus decodes every JS surround packet with the encoder's final range`);
      // 3c. byte identity of the multistream encoder
      let same = 0;
      let total = 0;
      let portableSame = 0;
      let encodes = 0;
      /** @type {[number, number][]} */
      const layouts = [[1, 0], [2, 0], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 1], [7, 1], [8, 1], [2, 255], [5, 255]];
      const bitrates = quick ? [/** @type {const} */ ('auto'), 96000] : /** @type {(number | 'auto' | 'max')[]} */ (['auto', 'max', 6000, 24000, 64000, 160000, 320000, 640000, 1200000]);
      const fss = quick ? [960, 240] : [120, 240, 480, 960];
      const modes = /** @type {('cbr' | 'vbr' | 'cvbr')[]} */ (['cbr', 'vbr', 'cvbr']);
      let idx = 0;
      for (const [ch, family] of layouts) {
        if (quick && ![2, 6, 8].includes(ch)) continue;
        const input = multichannel(ch, (quick ? 0.5 : 1.5) * FS, ch * 31 + family);
        const f32 = join(tmp, `ms-${ch}-${family}.f32`);
        writeFileSync(f32, Buffer.from(interleave(input).buffer));
        for (const fs of fss) {
          for (const mode of modes) {
            for (const br0 of bitrates) {
              // spread the sweep: each layout x frame size x mode takes 3 bitrates
              if (!quick && typeof br0 === 'number' && (idx++ % 3) !== 0) continue;
              const br = typeof br0 === 'number' ? Math.min(br0, 750000 * ch) : br0;
              const lib = libMsEncode(f32, ch, family, fs, br, mode);
              setPvqSearchForTesting(sse2);
              let js;
              try {
                js = jsMsEncode(input, family, fs, br, mode).recs;
              } finally {
                setPvqSearchForTesting(null);
              }
              const portable = jsMsEncode(input, family, fs, br, mode).recs;
              encodes++;
              if (js.length !== lib.length) fail(`multistream encode ${ch}ch f${family} ${fs} ${mode} ${br}: ${js.length} packets, libopus ${lib.length}`);
              let reported = false;
              for (let k = 0; k < lib.length; k++) {
                total++;
                const a = lib[k];
                const b = js[k];
                if (b && a.range === b.range && Buffer.compare(Buffer.from(a.data), Buffer.from(b.data)) === 0) same++;
                else if (!reported) {
                  reported = true;
                  fail(`multistream encode ${ch}ch f${family} ${fs} ${mode} ${br}: packet ${k} differs from libopus (${a.data.length} vs ${b?.data.length} bytes)`);
                }
                const p = portable[k];
                if (p && Buffer.compare(Buffer.from(a.data), Buffer.from(p.data)) === 0) portableSame++;
              }
            }
          }
        }
      }
      if (same !== total) fail(`multistream encode: ${total - same} packets differ from libopus`);
      console.log(`== multistream encode: ${encodes} encodes (families 0, 1, 255; 1-8 channels), ${total} packets; with the SSE2 search byte-identical to libopus's surround encoder ${same}/${total}; shipped portable search ${portableSame}/${total} (${((100 * portableSame) / total).toFixed(1)} %, for information)`);
    }
    // 4. hostile
    {
      // Sources of 7 and 22 pages: page-level edits need pages of whole
      // packets in the middle (the writer's) and packets spanning pages
      // (opusenc's, 2.5 ms frames: 255 lacing values a page).
      const srcs = [
        writeCase({ name: 'hostile-src', ch: 6, family: 1, n: 4 * FS + 101, seed: 500, frameMs: 20, bitrate: 192000, vbr: 'constrained', comments: ['TITLE=x'] }).bytes,
        Uint8Array.from(readFileSync(opusencFile({ name: 'hostile-src', ch: 2, n: 4 * FS + 3, seed: 501, args: ['--bitrate', '160', '--framesize', '2.5', '--max-delay', '200'] }, tmp))),
      ];
      const otherFile = Uint8Array.from(readFileSync(opusencFile({ name: 'other', ch: 2, n: FS, seed: 3, args: [] }, tmp)));
      let files = 0;
      let errors = 0;
      let agree = 0;
      let checked = 0;
      /** @type {Map<string, number>} */
      const disagree = new Map();
      let slowest = 0;
      let maxBuf = 0;
      /** @type {Map<string, number>} */
      const kinds = new Map();
      let seed = 1;
      for (const src of srcs) {
        for (const h of hostileFiles(src, otherFile, seed++, quick ? 60 : 400)) {
          files++;
          kinds.set(h.kind, (kinds.get(h.kind) ?? 0) + 1);
          const res = readHostile(h.bytes, seed++);
          slowest = Math.max(slowest, res.ms);
          maxBuf = Math.max(maxBuf, res.maxBuf);
          if (res.other) fail(`hostile ${h.kind}: ${res.other}`);
          if (res.ms > 5000) fail(`hostile ${h.kind}: ${res.ms.toFixed(0)} ms`);
          if (res.verdict === 'error') errors++;
          const want = EXPECT[h.kind];
          if (want && want !== res.verdict) fail(`hostile ${h.kind}: ${res.verdict}, expected ${want}`);
          if (h.kind === 'chained' || h.kind === 'multiplexed' || h.kind === 'granule-offset') {
            const base = readHostile(src, 1);
            if (res.samples !== base.samples) fail(`hostile ${h.kind}: ${res.samples} samples, the first stream alone ${base.samples}`);
          }
          if (!quick || files % 8 === 0 || want) {
            checked++;
            const f = join(tmp, 'hostile.opus');
            writeFileSync(f, h.bytes);
            const lib = opusfileRead(f, tmp);
            const libOk = lib.open === 0 && lib.errors.length === 0;
            if (libOk === (res.verdict === 'ok')) agree++;
            else disagree.set(`${h.kind} (JS ${res.verdict}, opusfile ${lib.open}/${lib.errors[0] ?? 0})`, (disagree.get(h.kind) ?? 0) + 1);
          }
        }
      }
      if (maxBuf > 65307 + 61440 * 8) fail(`hostile: reader buffer grew to ${maxBuf} bytes`);
      for (const k of Object.keys(EXPECT)) if (!kinds.has(k)) fail(`hostile: no ${k} file was made`);
      console.log(`== hostile: ${files} files (${kinds.size} kinds) whole and in random chunks: only OggOpusError thrown (${errors} rejected, ${files - errors} read), slowest ${slowest.toFixed(0)} ms, largest buffer ${maxBuf} bytes; verdict equal to opusfile's (opens and reads without error) on ${agree}/${checked} files run through it (for information)`);
      for (const k of disagree.keys()) console.log(`   differs from opusfile: ${k}`);
    }
    // 5. limits
    {
      let ok = 0;
      const names = Object.keys(LIMIT_CASES).filter((n) => !quick || !LIMIT_CASES[n].heavy);
      for (const name of names) {
        const r = runLimitCase(name);
        const f = checkLimitCase(r);
        console.log(`   ${name}: ${r.bytes} B, ${(r.samples / 48000).toFixed(2)} s x ${r.channels} ch audio + ${(r.gap / 48000).toFixed(2)} s gap, ${r.ms} ms, peak RSS ${r.peakMB} MB (output ${r.outputMB} MB)${r.threw ? `, ${r.threw}` : ''}`);
        if (f) fail(`limits ${name}: ${f}`);
        else ok++;
      }
      console.log(`== limits: ${ok}/${names.length} crafted streams (concealment per byte, 120 ms of real concealment per gap, empty packets fill no gap, maxChannels and maxSamples, one copy of a page's audio, decoders made per link) within their bounds of output, peak RSS and time`);
    }
    if (args.includes('--write-fixture')) {
      /** @type {Record<string, string>} */
      const out = {};
      for (const e of FIXTURE_WRITES) {
        const { bytes } = fixtureFile(e);
        const file = join(tmp, 'fx.opus');
        writeFileSync(file, bytes);
        const lib = opusfileRead(file, tmp);
        if (checkWrittenFile(bytes, e.n)) throw new Error(`fixture ${e.name}: ${checkWrittenFile(bytes, e.n)}`);
        if (e.family === 255) {
          // opusfile refuses family 255: libopus decodes the packets instead
          const wp = walkPages(bytes);
          const head = wp[0].packets[0];
          const layout = { channels: e.ch, streams: head[19], coupled: head[20], mapping: Array.from(head.subarray(21, 21 + e.ch)) };
          const dec = libMsDecode(layout, wp.flatMap((p) => p.packets).slice(2), tmp);
          const all = Float32Array.from(dec.flatMap((d) => Array.from(d.pcm)));
          if (!bitExact(OggOpus.decode(bytes).channels, all.subarray(120 * e.ch, (120 + e.n) * e.ch))) throw new Error(`fixture ${e.name}: decode differs from libopus`);
        } else {
          if (lib.open !== 0 || lib.pcmTotal !== e.n) throw new Error(`fixture ${e.name}: opusfile rejects it`);
          if (!bitExact(OggOpus.decode(bytes).channels, /** @type {Float32Array} */ (lib.pcm))) throw new Error(`fixture ${e.name}: decode differs`);
        }
        out[e.name] = sha256(bytes);
      }
      writeFileSync(fixturePath, `${JSON.stringify({ note: 'SHA-256 of OggOpus.encode() output for generated signals (tools/ogg-reference.mjs FIXTURE_WRITES), each first decoded bit-exactly by opusfile 0.12 (family 255: by libopus 1.6.1 from the packets)', files: out }, null, 2)}\n`);
      console.log(`== fixture written: ${fixturePath}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failures) {
    console.log(`# ${failures} failure(s)`);
    process.exit(1);
  }
  console.log('# Gate 5 checks pass');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
