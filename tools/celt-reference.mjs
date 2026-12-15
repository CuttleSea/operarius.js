// SPDX-License-Identifier: LGPL-3.0-or-later
//
// celt-reference.mjs — Gate 2 harness: compare the CELT decoder (decoder.js,
// celt/) with libopus 1.6.1. Test-harness helper only: it is not part of the
// library.
//
// For each CELT-only stream it:
//   * decodes the stream with decoder.js the way `opus_demo -d` does and with
//     libopus through $OPERARIUS_REF/drivers/celtdrv (opus mode), and compares
//     every call: return value, OPUS_GET_FINAL_RANGE, float samples (exact
//     count and max abs diff);
//   * writes decoder.js's output as opus_demo's 16-bit PCM and runs
//     opus_compare against libopus's 48 kHz decode of the same stream (the
//     reference file of opus_compare is always 48 kHz stereo; a mono decode is
//     widened to stereo, which opus_compare folds back exactly); the 16-bit
//     output is also compared sample by sample with libopus's own decode at the
//     same rate;
//   * runs the CELT layer alone, frame by frame, in both (celt mode) and
//     compares ec_tell, ec_tell_frac, the range coder state and the final range.
// Then it does the same for the RFC 8251 vectors that are entirely CELT, for
// real streams with scripted packet loss and for seeded malformed CELT
// packets (opus_compare there against libopus's own 48 kHz decode).
//
// CLI: node tools/celt-reference.mjs [--quick]

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EcDec } from '../core/entdec.js';
import {
  OPUS_BANDWIDTH_FULLBAND, OPUS_BANDWIDTH_MEDIUMBAND, OPUS_BANDWIDTH_NARROWBAND, OPUS_BANDWIDTH_SUPERWIDEBAND,
  OPUS_BANDWIDTH_WIDEBAND, ParsedPacket, getBandwidth, getNbChannels, getSamplesPerFrame, parseImpl,
} from '../packet.js';
import { OpusDecoder } from '../decoder.js';
import { CeltDecoder } from '../celt/celt_decoder.js';
import { readBitstream, summarise, writeBitstream } from './opus-bitstream.mjs';
import { prng } from './ec-reference.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const refDir = resolve(process.env.OPERARIUS_REF ?? join(repo, 'reference'));
export const celtDriver = join(refDir, 'drivers', 'celtdrv');
export const compareBin = join(refDir, 'build', 'opus_compare');
export const haveCeltDriver = existsSync(celtDriver);
export const haveCompare = existsSync(compareBin);
export const manifestPath = join(refDir, 'streams', 'manifest.json');
export const vectorDir = join(refDir, 'vectors', 'rfc8251.dir');

const MAX_FRAME = 96000;

/** @typedef {{ data: Uint8Array, range: number }} Rec */
/** @typedef {{ i: number, fr: number, ret: number, rng: number, pcm: Float32Array | null }} Call */

/**
 * Decode records with decoder.js as `opus_demo -d` does (see celtdrv.c).
 * @param {Rec[]} recs
 * @param {number} rate
 * @param {number} ch
 * @returns {Call[]}
 */
export function jsOpus(recs, rate, ch) {
  const dec = new OpusDecoder(rate, ch);
  const out = new Float32Array(MAX_FRAME * 2);
  /** @type {Call[]} */
  const calls = [];
  let lostCount = 0;
  for (let i = 0; i < recs.length; i++) {
    const data = recs[i].data;
    if (data.length === 0) {
      lostCount++;
      continue;
    }
    for (let fr = 0; fr <= lostCount; fr++) {
      let ret;
      if (fr < lostCount) {
        ret = dec.decodeFloat(null, 0, out, dec.lastPacketDuration, 0);
      } else {
        const nb = dec.getNbSamples(data, data.length);
        ret = nb <= 0 ? -4 : dec.decodeFloat(data, data.length, out, Math.min(nb, MAX_FRAME), 0);
      }
      calls.push({ i, fr, ret, rng: dec.finalRange >>> 0, pcm: ret > 0 ? out.slice(0, ret * ch) : null });
    }
    lostCount = 0;
  }
  return calls;
}

/**
 * The same with libopus (celtdrv opus).
 * @param {string} file
 * @param {number} rate
 * @param {number} ch
 * @returns {Call[]}
 */
export function libOpus(file, rate, ch) {
  const r = spawnSync(celtDriver, ['opus', String(rate), String(ch), file], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`celtdrv opus failed (${r.status}): ${r.stderr}`);
  const b = r.stdout;
  /** @type {Call[]} */
  const calls = [];
  let p = 0;
  while (p < b.length) {
    const i = b.readUInt32LE(p);
    const fr = b.readUInt32LE(p + 4);
    const ret = b.readInt32LE(p + 8);
    const rng = b.readUInt32LE(p + 12);
    p += 16;
    let pcm = null;
    if (ret > 0) {
      const n = ret * ch;
      pcm = new Float32Array(n);
      for (let k = 0; k < n; k++) pcm[k] = b.readFloatLE(p + 4 * k);
      p += 4 * n;
    }
    calls.push({ i, fr, ret, rng, pcm });
  }
  return calls;
}

/**
 * Compare two call lists.
 * @param {Call[]} a decoder.js
 * @param {Call[]} b libopus
 */
export function compareCalls(a, b) {
  const res = { calls: b.length, countMismatch: a.length !== b.length ? 1 : 0, retMismatch: 0, rngMismatch: 0, samples: 0, exact: 0, maxAbs: 0, firstBad: '' };
  const n = Math.min(a.length, b.length);
  for (let k = 0; k < n; k++) {
    const x = a[k];
    const y = b[k];
    if (x.i !== y.i || x.fr !== y.fr || x.ret !== y.ret) {
      res.retMismatch++;
      if (!res.firstBad) res.firstBad = `call ${k} (packet ${y.i}): ret ${x.ret} vs ${y.ret}`;
      continue;
    }
    if (x.rng !== y.rng) {
      res.rngMismatch++;
      if (!res.firstBad) res.firstBad = `call ${k} (packet ${y.i}): final range ${x.rng} vs ${y.rng}`;
    }
    if (x.pcm && y.pcm) {
      for (let s = 0; s < y.pcm.length; s++) {
        const u = x.pcm[s];
        const v = y.pcm[s];
        res.samples++;
        if (Object.is(u, v) || (Number.isNaN(u) && Number.isNaN(v))) res.exact++;
        else {
          const d = Math.abs(u - v);
          if (!(d <= res.maxAbs)) res.maxAbs = d;
        }
      }
    }
  }
  return res;
}

/**
 * opus_demo's 16-bit output: float2int(8388608 x) (lrintf), clamp, round to 16 bits.
 * @param {Call[]} calls
 * @returns {Int16Array}
 */
export function toS16(calls) {
  let n = 0;
  for (const c of calls) if (c.pcm) n += c.pcm.length;
  const out = new Int16Array(n);
  let p = 0;
  for (const c of calls) {
    if (!c.pcm) continue;
    for (let k = 0; k < c.pcm.length; k++) {
      const v = 8388608 * c.pcm[k];
      let s;
      if (!(Math.abs(v) < 2147483648)) s = -2147483648; // x86 cvtss2si out of range
      else {
        s = Math.round(v);
        if (s - v === 0.5 && (s & 1)) s -= 1; // round half to even
      }
      if (s > 0x7fff00) s = 0x7fff00;
      if (s < -0x7fff00) s = -0x7fff00;
      out[p++] = (s + 128) >> 8;
    }
  }
  return out;
}

/**
 * 16-bit samples as little-endian bytes (opus_compare's PCM format), on any host.
 * @param {Int16Array} s
 * @returns {Buffer}
 */
export function s16le(s) {
  const b = Buffer.alloc(s.length * 2);
  for (let k = 0; k < s.length; k++) b.writeInt16LE(s[k], 2 * k);
  return b;
}

/** @param {Buffer} w @param {number} p @param {number} v */
const put = (w, p, v) => w.writeUInt32LE(v >>> 0, p);

const END_BAND = {
  [OPUS_BANDWIDTH_NARROWBAND]: 13,
  [OPUS_BANDWIDTH_MEDIUMBAND]: 17,
  [OPUS_BANDWIDTH_WIDEBAND]: 17,
  [OPUS_BANDWIDTH_SUPERWIDEBAND]: 19,
  [OPUS_BANDWIDTH_FULLBAND]: 21,
};

/**
 * The CELT layer alone, frame by frame (celtdrv celt): the same words.
 * @param {Rec[]} recs
 * @param {number} ch
 * @returns {Buffer}
 */
export function jsCelt(recs, ch) {
  const st = new CeltDecoder(48000, ch);
  const pcm = new Float32Array(960 * 2);
  const p = new ParsedPacket();
  const frame = new Uint8Array(1275);
  const ec = new EcDec(frame, 0);
  const words = [];
  let last = 960;
  for (let i = 0; i < recs.length; i++) {
    const data = recs[i].data;
    if (data.length === 0) {
      const ret = st.decode(null, 0, pcm, 0, last, null);
      words.push(i, 0, ret, 0, 0, 0, st.rng);
      continue;
    }
    const count = parseImpl(data, data.length, false, p);
    if (count < 0 || !(data[0] & 0x80)) {
      words.push(0xffffffff);
      continue;
    }
    const spf = getSamplesPerFrame(data, 48000);
    last = spf;
    st.setEndBand(END_BAND[getBandwidth(data)]);
    st.setStreamChannels(getNbChannels(data));
    st.setStartBand(0);
    for (let k = 0; k < count; k++) {
      const size = p.sizes[k];
      frame.set(data.subarray(p.frames[k], p.frames[k] + size));
      ec.init(frame, size);
      const ret = st.decode(frame, size, pcm, 0, spf, ec);
      words.push(i, k, ret, ec.tell(), ec.tellFrac(), ec.rng, st.rng);
    }
  }
  const b = Buffer.alloc(words.length * 4);
  words.forEach((v, k) => put(b, 4 * k, v));
  return b;
}

/**
 * @param {string} file
 * @param {number} ch
 * @returns {Buffer}
 */
export function libCelt(file, ch) {
  const r = spawnSync(celtDriver, ['celt', String(ch), file], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`celtdrv celt failed (${r.status}): ${r.stderr}`);
  return r.stdout;
}

/**
 * Compare frame records: { frames, mismatches, skipped }.
 * @param {Buffer} a decoder.js
 * @param {Buffer} b libopus
 */
export function compareCelt(a, b) {
  const res = { frames: 0, mismatches: 0, skipped: 0, firstBad: '' };
  let p = 0;
  let q = 0;
  while (q < b.length) {
    if (b.readUInt32LE(q) === 0xffffffff) {
      res.skipped++;
      if (p >= a.length || a.readUInt32LE(p) !== 0xffffffff) res.mismatches++;
      p += 4;
      q += 4;
      continue;
    }
    res.frames++;
    if (p + 28 > a.length || !a.subarray(p, p + 28).equals(b.subarray(q, q + 28))) {
      res.mismatches++;
      if (!res.firstBad) {
        const w = (/** @type {Buffer} */ x, /** @type {number} */ o) => (o + 28 <= x.length ? [...Array(7)].map((_, k) => x.readInt32LE(o + 4 * k)).join(' ') : 'none');
        res.firstBad = `frame record: js [${w(a, p)}] vs libopus [${w(b, q)}] (packet frame ret tell tell_frac rng final)`;
      }
    }
    p += 28;
    q += 28;
  }
  if (p !== a.length) res.mismatches++;
  return res;
}

/**
 * opus_compare: { pass, quality }.
 * @param {string} ref48 48 kHz stereo 16-bit reference
 * @param {string} out 16-bit output at `rate`, `ch` channels
 * @param {number} ch
 * @param {number} rate
 */
export function opusCompare(ref48, out, ch, rate) {
  const args = [...(ch === 2 ? ['-s'] : []), '-r', String(rate), ref48, out];
  const r = spawnSync(compareBin, args, { encoding: 'utf8' });
  const log = (r.stdout || '') + (r.stderr || '');
  const q = /quality metric: *([-0-9.]+) *%/.exec(log);
  const e = /weighted error is *([-0-9.]+)/.exec(log);
  return { pass: r.status === 0, quality: q ? `${q[1]} %` : e ? `error ${e[1]}` : log.trim().split('\n').pop() };
}

/**
 * Widen 16-bit mono to stereo (opus_compare's reference format).
 * @param {Buffer} mono
 */
export function widen(mono) {
  const out = Buffer.alloc(mono.length * 2);
  for (let k = 0; k < mono.length / 2; k++) {
    const s = mono.readInt16LE(2 * k);
    out.writeInt16LE(s, 4 * k);
    out.writeInt16LE(s, 4 * k + 2);
  }
  return out;
}

/**
 * Every CELT-only stream decode in the Stage 0 manifest.
 * @returns {{ id: string, group: string, bit: string, rate: number, ch: number, refPcm: string, ref48: string }[]}
 */
export function celtStreams() {
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const list = [];
  for (const s of m.streams) {
    const cells = Object.keys(s.summary.cells || {});
    if (!cells.length || !cells.every((c) => c.startsWith('CELT/'))) continue;
    for (const d of s.decodes) {
      const refPcm = join(refDir, 'streams', d.file);
      const bit = refPcm.replace(/\.dec\d+\.pcm$/, '.bit');
      const ref48 = refPcm.replace(/\.dec\d+\.pcm$/, '.dec48000.pcm');
      const tag = bit.endsWith('.lossy.bit') ? ' (lossy)' : bit.endsWith('.clean.bit') ? ' (clean)' : '';
      list.push({ id: `${s.id}${tag}`, group: s.group, bit, rate: d.rate, ch: d.channels, refPcm, ref48 });
    }
  }
  return list;
}

/**
 * Check one decode: decoder.js vs libopus, opus_compare, CELT frames.
 * @param {{ bit: string, rate: number, ch: number, refPcm?: string, ref48?: string, refDecs?: string[], compare?: boolean }} s
 *   ref48: libopus's 48 kHz decode for opus_compare; refDecs: other opus_compare
 *   references (48 kHz stereo); with neither, libopus's 48 kHz decode is made here
 * @param {string} tmp scratch directory
 */
export function checkStream(s, tmp) {
  const recs = readBitstream(s.bit);
  const js = jsOpus(recs, s.rate, s.ch);
  const lib = libOpus(s.bit, s.rate, s.ch);
  const cmp = compareCalls(js, lib);
  const pcm16 = s16le(toS16(js));
  const out = join(tmp, 'out.pcm');
  writeFileSync(out, pcm16);
  const res = { ...cmp, compare: /** @type {{ pass: boolean, quality: string }[]} */ ([]), pcmExact: -1, pcmTotal: 0, celt: compareCelt(jsCelt(recs, s.ch), libCelt(s.bit, s.ch)) };
  if (s.refPcm) {
    const ref = readFileSync(s.refPcm);
    res.pcmTotal = ref.length / 2;
    let same = 0;
    if (ref.length === pcm16.length) for (let k = 0; k < ref.length; k += 2) if (ref.readInt16LE(k) === pcm16.readInt16LE(k)) same++;
    res.pcmExact = same;
  }
  const refs = s.refDecs ?? [];
  if (s.ref48) {
    let r48 = s.ref48;
    if (s.ch === 1) {
      r48 = join(tmp, 'ref48-stereo.pcm');
      writeFileSync(r48, widen(readFileSync(s.ref48)));
    }
    refs.push(r48);
  } else if (!refs.length && s.compare !== false) {
    // No stored reference decode (scripted loss, malformed packets): libopus's
    // own 48 kHz decode of the same records, same channel count, as stereo.
    const r48 = join(tmp, 'lib48.pcm');
    const pcm = s16le(toS16(s.rate === 48000 ? lib : libOpus(s.bit, 48000, s.ch)));
    writeFileSync(r48, s.ch === 1 ? widen(pcm) : pcm);
    refs.push(r48);
  }
  for (const r of refs) res.compare.push(opusCompare(r, out, s.ch, s.rate));
  return res;
}

/**
 * Seeded malformed CELT packets: corrupted, truncated, re-labelled and random
 * frames, odd framing, DTX lengths and losses. Every TOC is a CELT one.
 * @param {number} seed
 * @param {number} count
 * @param {Uint8Array[]} pool valid CELT packets to corrupt
 * @returns {Rec[]}
 */
export function malformedCelt(seed, count, pool) {
  const r = prng(seed);
  /** @type {Rec[]} */
  const recs = [];
  for (let n = 0; n < count; n++) {
    const base = pool[r.int(0, pool.length - 1)];
    let d;
    switch (r.int(0, 7)) {
      case 0: // bit flips
        d = base.slice();
        for (let k = r.int(1, 8); k > 0; k--) d[r.int(1, Math.max(1, d.length - 1)) % d.length] ^= 1 << r.int(0, 7);
        break;
      case 1: // truncated
        d = base.slice(0, r.int(1, base.length));
        break;
      case 2: // random payload
        d = new Uint8Array(r.int(1, r.next() < 0.8 ? 64 : 1275));
        for (let k = 0; k < d.length; k++) d[k] = r.int(0, 255);
        break;
      case 3: // another CELT configuration, same payload
        d = base.slice();
        d[0] = (d[0] & 3) | (r.int(16, 31) << 3) | (r.int(0, 1) << 2);
        break;
      case 4: // lost
        d = new Uint8Array(0);
        break;
      case 5: // TOC only, or TOC + one byte
        d = base.slice(0, r.int(1, 2));
        break;
      case 6: // code 3 with a random count byte and payload
        d = new Uint8Array(r.int(2, 300));
        for (let k = 1; k < d.length; k++) d[k] = r.int(0, 255);
        d[0] = base[0] | 3;
        break;
      default: // all-zero or all-0xff payload
        d = new Uint8Array(r.int(2, 200)).fill(r.next() < 0.5 ? 0 : 255);
        d[0] = base[0];
        break;
    }
    if (d.length) d[0] |= 0x80;
    recs.push({ data: d, range: 0 });
  }
  return recs;
}

/**
 * Scripted losses on a real stream: the first packet lost (concealment before
 * any packet), then alternating bursts of losses (1 to 45 packets, so short
 * losses, noise concealment after long ones and loss-good-loss) and runs of
 * good packets (1 to 20).
 * @param {Rec[]} recs
 * @param {number} seed
 * @returns {Rec[]}
 */
export function lossPattern(recs, seed) {
  const r = prng(seed);
  const bursts = [1, 1, 1, 2, 3, 6, 12, 45];
  const gaps = [1, 1, 1, 2, 5, 20];
  const out = [{ data: new Uint8Array(0), range: 0 }];
  let i = 1;
  while (i < recs.length) {
    for (let g = gaps[r.int(0, gaps.length - 1)]; g > 0 && i < recs.length; g--) out.push(recs[i++]);
    for (let b = bursts[r.int(0, bursts.length - 1)]; b > 0 && i < recs.length; b--, i++) out.push({ data: new Uint8Array(0), range: 0 });
  }
  return out;
}

/**
 * Synthetic CELT packets with random payloads (no audio), then corrupted,
 * re-framed and lost as malformedCelt() does, after a fixed loss pattern: the
 * committed fixtures.
 * @param {number} seed
 * @param {number} count
 * @returns {Rec[]}
 */
export function syntheticCelt(seed, count) {
  const r = prng(seed ^ 0x5eed);
  const pool = [];
  for (let k = 0; k < 64; k++) {
    const d = new Uint8Array(r.int(3, r.next() < 0.8 ? 100 : 400));
    for (let j = 1; j < d.length; j++) d[j] = r.int(0, 255);
    d[0] = (r.int(16, 31) << 3) | (r.int(0, 1) << 2);
    pool.push(d);
  }
  // First a silent 20 ms frame (background energy at its floor), 6 losses
  // (past 100 ms: noise concealment), one packet, one loss (noise
  // concealment right after a single packet, above the background).
  const lost = () => ({ data: new Uint8Array(0), range: 0 });
  const p20 = pool[0].slice();
  p20[0] = 31 << 3; // CELT FB 20 ms mono, one frame
  const silent = new Uint8Array([31 << 3, 0xff, 0xff]);
  const head = [silent, ...Array(6).fill(0).map(lost), p20, lost()].map((d) => (d instanceof Uint8Array ? { data: d, range: 0 } : d));
  return [...head, ...malformedCelt(seed, count - head.length, pool)];
}

/**
 * FNV-1a of each call's float samples (their bits as little-endian bytes, on
 * any host): [packet, call, ret, final range, hash].
 * @param {Call[]} calls
 * @returns {number[][]}
 */
export function hashCalls(calls) {
  return calls.map((c) => {
    let h = 0x811c9dc5;
    if (c.pcm) {
      // Same-size views: element k of bits is the bit pattern of sample k.
      const bits = new Uint32Array(Float32Array.from(c.pcm).buffer);
      for (let k = 0; k < bits.length; k++) {
        const v = bits[k];
        for (let j = 0; j < 32; j += 8) h = Math.imul(h ^ ((v >>> j) & 0xff), 0x01000193) >>> 0;
      }
    }
    return [c.i, c.fr, c.ret, c.rng >>> 0, h >>> 0];
  });
}

/** RFC 8251 vectors whose every packet is CELT-only (checked when run). */
export function celtVectors() {
  const out = [];
  for (let k = 1; k <= 12; k++) {
    const n = String(k).padStart(2, '0');
    const bit = join(vectorDir, `testvector${n}.bit`);
    if (!existsSync(bit)) continue;
    const s = summarise(readBitstream(bit));
    const cells = Object.keys(s.cells);
    if (cells.length && cells.every((c) => c.startsWith('CELT/')) && s.malformed === 0) out.push(n);
  }
  return out;
}

function main() {
  if (!haveCeltDriver || !haveCompare) {
    console.error(`no reference in ${refDir} — run tools/fetch-reference.sh`);
    process.exit(2);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-celt-'));
  let fails = 0;
  let total = 0;
  const tot = { calls: 0, rng: 0, ret: 0, samples: 0, exact: 0, maxAbs: 0, frames: 0, frameBad: 0, pass: 0, pcmExact: 0, pcmTotal: 0 };
  /**
   * @param {string} name
   * @param {ReturnType<typeof checkStream>} r
   * @param {boolean} needAllCompare
   * Without an opus_compare run the decode must be bit-exact with libopus.
   */
  const report = (name, r, needAllCompare) => {
    const comparePass = needAllCompare ? r.compare.every((c) => c.pass) : r.compare.some((c) => c.pass);
    const exactNeeded = !r.compare.length && r.exact !== r.samples;
    const ok = comparePass && !exactNeeded && !r.countMismatch && !r.retMismatch && !r.rngMismatch && !r.celt.mismatches;
    total++;
    if (ok) tot.pass++;
    else fails++;
    tot.calls += r.calls;
    tot.rng += r.rngMismatch;
    tot.ret += r.retMismatch + r.countMismatch;
    tot.samples += r.samples;
    tot.exact += r.exact;
    tot.maxAbs = Math.max(tot.maxAbs, r.maxAbs);
    tot.frames += r.celt.frames;
    tot.frameBad += r.celt.mismatches;
    if (r.pcmExact >= 0) {
      tot.pcmExact += r.pcmExact;
      tot.pcmTotal += r.pcmTotal;
    }
    const pcm = r.pcmExact >= 0 ? `${r.pcmExact}/${r.pcmTotal}` : '-';
    console.log([ok ? 'PASS' : 'FAIL', name, r.compare.map((c) => `${c.pass ? 'pass' : 'FAIL'} ${c.quality}`).join(' | '),
      `calls ${r.calls}`, `rng-mismatch ${r.rngMismatch}`, `ret-mismatch ${r.retMismatch + r.countMismatch}`,
      `float-exact ${r.exact}/${r.samples}`, `max-abs ${r.maxAbs}`, `s16-exact ${pcm}`,
      `celt-frames ${r.celt.frames}`, `frame-mismatch ${r.celt.mismatches}`, r.firstBad || r.celt.firstBad].join('\t'));
  };
  try {
    console.log('# CELT-only streams (opus_compare: libopus 48 kHz decode vs decoder.js at the stream rate)');
    for (const s of celtStreams()) report(`${s.group}/${s.id} ${s.rate}/${s.ch}`, checkStream(s, tmp), true);
    const vecs = celtVectors();
    console.log(`# RFC 8251 vectors entirely CELT: ${vecs.join(', ')} (opus_compare vs testvectorNN.dec and testvectorNNm.dec; a pass of either counts, as in check-vectors.sh)`);
    for (const n of vecs) {
      for (const ch of [1, 2]) {
        const bit = join(vectorDir, `testvector${n}.bit`);
        const refDecs = [join(vectorDir, `testvector${n}.dec`), join(vectorDir, `testvector${n}m.dec`)];
        report(`rfc8251/testvector${n} 48000/${ch}`, checkStream({ bit, rate: 48000, ch, refDecs }, tmp), false);
      }
    }
    console.log('# scripted packet loss on real streams (leading loss, bursts of 1-45, loss-good-loss): vs libopus');
    for (const s of celtStreams()) {
      if (s.group !== 'cells' || !/-vbr$|-2\.5ms-mono-cbr$/.test(s.id) || !(s.rate === 48000 || /^celt-fb-20ms-stereo-vbr$/.test(s.id))) continue;
      const bit = join(tmp, 'loss.bit');
      writeBitstream(bit, lossPattern(readBitstream(s.bit), 7));
      report(`loss ${s.id} ${s.rate}/${s.ch}`, checkStream({ bit, rate: s.rate, ch: s.ch }, tmp), true);
    }
    console.log('# malformed CELT packets (seeded): return values, final range, output and CELT frames vs libopus');
    const pool = [];
    for (const s of celtStreams()) {
      if (s.rate !== 48000 || !/^cells\//.test(`${s.group}/`)) continue;
      for (const rec of readBitstream(s.bit)) if (rec.data.length > 2) pool.push(rec.data);
    }
    const quick = process.argv.includes('--quick');
    for (const seed of quick ? [1] : [1, 2, 3, 4]) {
      const recs = malformedCelt(seed, quick ? 500 : 2000, pool);
      const bit = join(tmp, `malformed-${seed}.bit`);
      writeBitstream(bit, recs);
      for (const [rate, ch] of [[48000, 1], [48000, 2], [16000, 2], [8000, 1]]) {
        const t0 = Date.now();
        // Random payloads have energy up to 20 kHz, so a decode below 48 kHz
        // cannot be compared with a 48 kHz one: there the decode must be
        // bit-exact with libopus's own decode at that rate instead.
        const r = checkStream({ bit, rate, ch, compare: rate === 48000 }, tmp);
        const codes = {};
        const lib = libOpus(bit, rate, ch);
        for (const c of lib) codes[c.ret < 0 ? c.ret : 'ok'] = (codes[c.ret < 0 ? c.ret : 'ok'] || 0) + 1;
        report(`malformed seed ${seed} ${rate}/${ch} (${recs.length} packets, ${Date.now() - t0} ms; libopus returns ${JSON.stringify(codes)})`, r, true);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`# total: ${tot.pass}/${total} pass; calls ${tot.calls}, final-range mismatches ${tot.rng}, return mismatches ${tot.ret}; ` +
    `float samples exact ${tot.exact}/${tot.samples}, max abs diff ${tot.maxAbs}; 16-bit vs libopus decode exact ${tot.pcmExact}/${tot.pcmTotal}; ` +
    `CELT frames ${tot.frames}, frame-record mismatches ${tot.frameBad}`);
  process.exit(fails ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
