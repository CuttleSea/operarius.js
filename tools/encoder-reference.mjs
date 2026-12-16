// SPDX-License-Identifier: LGPL-3.0-or-later
//
// encoder-reference.mjs — Gate 4 harness: compare the CELT-only encoder
// (encoder.js with celt/) with libopus 1.6.1. Test-harness helper only: it is
// not part of the library.
//
// libopus encodes through $OPERARIUS_REF/drivers/encdrv the way OpusEncoder
// does (OPUS_APPLICATION_RESTRICTED_CELT, complexity 10, fullband, the
// channel count forced, tonality analysis off). Sections:
//   1. pvq: the PVQ searches against libopus's, vector by vector: the
//      portable search the library ships (op_pvq_search_c) and the harness's
//      emulation of the reference build's x86 SSE2 search
//      (op_pvq_search_sse2, whose rcpps/rsqrtps approximations are CPU
//      specific and read from the reference machine);
//   2. sweep: every frame size x mono/stereo x CBR/VBR/constrained VBR x a
//      bitrate sweep from 6 to 510 kbit/s, plus the clamped and automatic
//      bitrates: every packet of the shipped encoder is decoded by libopus
//      (no error, the right sample count, the encoder's final range), and
//      decoder.js decodes the same packets bit for bit like libopus; with
//      the SSE2 search installed, every packet must be byte-identical to
//      libopus's (and the final range equal);
//   3. hostile: NaN, infinities, huge, denormal, DC and full-scale square
//      input: the same checks, plus a time bound per frame;
//   4. quality: the shipped encoder against libopus's, both decoded by
//      libopus, at 32/64/96/128/256 kbit/s on freely licensed recordings and
//      generated signals: SNR, segmental SNR, log-spectral distance and
//      opus_compare, with the actual bitrate. For information, not gating.
//
// CLI: node tools/encoder-reference.mjs [--quick] [--fail-fast] [--no-quality]
//   [--write-fixture]
//   --quick: a subset of sections 1-3 and no quality table (used by
//   tools/encoder-mutations.mjs); --write-fixture: rewrite
//   test/fixtures/encoder.json (hashes of the shipped encoder's packets for
//   generated signals, all checked against libopus first).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OpusEncoder } from '../encoder.js';
import { opPvqSearchC, setPvqSearchForTesting } from '../celt/vq.js';
import { makePvqSearchSse2 } from './pvq-sse2.mjs';
import { decodeFlac } from './flac.mjs';
import { writeBitstream } from './opus-bitstream.mjs';
import { compareCalls, compareBin, haveCompare, refDir, s16le } from './celt-reference.mjs';
import { haveOpusDriver, jsDecode, libDecode } from './opus-reference.mjs';
import { prng } from './ec-reference.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const encDriver = join(refDir, 'drivers', 'encdrv');
export const haveEncDriver = existsSync(encDriver) && haveOpusDriver;
export const fixturePath = join(repo, 'test', 'fixtures', 'encoder.json');

const FS = 48000;
/** Encoder delay (OpusEncoder.lookahead): decoded[i + DELAY] lines up with input[i]. */
export const DELAY = 120;
export const FRAME_SIZES = [120, 240, 480, 960];
/** @type {('cbr' | 'vbr' | 'cvbr')[]} */
export const MODES = ['cbr', 'vbr', 'cvbr'];
export const SWEEP_BITRATES = [6000, 9000, 12000, 16000, 24000, 32000, 48000, 64000, 96000, 128000, 160000, 192000, 256000, 320000, 384000, 450000, 510000];
/** Clamped, automatic and maximum bitrates (libopus clamps to [500, 750000 x channels]). */
export const EDGE_BITRATES = /** @type {(number | 'auto' | 'max')[]} */ ([1, 500, 2000, 4000, 'auto', 'max', 1500000]);
export const QUALITY_BITRATES = [32000, 64000, 96000, 128000, 256000];

/** @param {'cbr' | 'vbr' | 'cvbr'} m */
const vbrOpt = (m) => (m === 'cbr' ? false : m === 'vbr' ? true : 'constrained');

// --- test signals ------------------------------------------------------------

/**
 * Generated stereo test signals (interleaved float, 48 kHz).
 * @param {string} name tone | sweep | noise | transients | silence | pan | chord
 * @param {number} seconds
 * @returns {Float32Array}
 */
export function generate(name, seconds) {
  const n = Math.round(seconds * FS);
  const out = new Float32Array(2 * n);
  const r = prng(0x0b5e55 + name.length * 7919 + name.charCodeAt(0));
  const tau = 2 * Math.PI;
  let env = 0;
  for (let i = 0; i < n; i++) {
    const t = i / FS;
    let l = 0;
    let rr = 0;
    switch (name) {
      case 'tone': // 1 kHz, -6 dBFS, same both sides
        l = rr = 0.5 * Math.sin(tau * 1000 * t);
        break;
      case 'sweep': { // log sweep 20 Hz - 20 kHz, -10 dBFS, right a quarter period behind
        const ph = (tau * 20 * seconds / Math.log(1000)) * (Math.exp((t / seconds) * Math.log(1000)) - 1);
        l = 0.3 * Math.sin(ph);
        rr = 0.3 * Math.cos(ph);
        break;
      }
      case 'noise': // independent white noise, -15 dBFS rms
        l = 0.3 * (r.next() * 2 - 1);
        rr = 0.3 * (r.next() * 2 - 1);
        break;
      case 'transients': // decaying noise bursts every 150 ms over a quiet tone
        if (i % 7200 === 0) env = 0.9;
        env *= 0.9985;
        l = env * (r.next() * 2 - 1) + 0.02 * Math.sin(tau * 300 * t);
        rr = env * (r.next() * 2 - 1) + 0.02 * Math.sin(tau * 300 * t);
        break;
      case 'silence':
        break;
      case 'pan': { // 440 Hz + 3 kHz panned left to right and back every 2 s
        const g = 0.5 + 0.5 * Math.sin(tau * 0.5 * t);
        const s = 0.4 * Math.sin(tau * 440 * t) + 0.1 * Math.sin(tau * 3000 * t);
        l = s * Math.cos(g * Math.PI / 2);
        rr = s * Math.sin(g * Math.PI / 2);
        break;
      }
      case 'chord': // harmonic chord with vibrato and a little noise
        l = 0.15 * (Math.sin(tau * 220 * t + 0.3 * Math.sin(tau * 5 * t)) + Math.sin(tau * 277.2 * t) + Math.sin(tau * 329.6 * t)) + 0.01 * (r.next() * 2 - 1);
        rr = 0.15 * (Math.sin(tau * 220 * t) + Math.sin(tau * 277.2 * t + 0.3 * Math.sin(tau * 4 * t)) + Math.sin(tau * 415.3 * t)) + 0.01 * (r.next() * 2 - 1);
        break;
      default:
        throw new Error(`unknown signal ${name}`);
    }
    out[2 * i] = l;
    out[2 * i + 1] = rr;
  }
  return out;
}
export const GENERATED = ['tone', 'sweep', 'noise', 'transients', 'silence', 'pan', 'chord'];

/**
 * Hostile signals: values libopus must survive (stereo, interleaved).
 * @param {string} name
 * @param {number} seconds
 */
export function hostile(name, seconds) {
  const n = Math.round(seconds * FS);
  const out = new Float32Array(2 * n);
  const r = prng(0xbad + name.length);
  for (let i = 0; i < 2 * n; i++) {
    const base = 0.3 * Math.sin(i * 0.031) + 0.05 * (r.next() * 2 - 1);
    let v = base;
    switch (name) {
      case 'nan-bursts': v = (i >> 11) % 3 === 1 && r.next() < 0.3 ? NaN : base; break;
      case 'inf': v = (i >> 12) % 4 === 1 ? (i & 1 ? Infinity : -Infinity) : base; break;
      case 'all-nan': v = NaN; break;
      case 'huge': v = (r.next() * 2 - 1) * 3e38; break;
      case 'big-square': v = (i >> 8) & 1 ? 1e4 : -1e4; break;
      case 'full-square': v = (i >> 6) & 1 ? 1 : -1; break;
      case 'denormal': v = (r.next() * 2 - 1) * 1e-40; break;
      case 'dc': v = 1; break;
      case 'clipped': v = Math.max(-1, Math.min(1, 4 * base)); break;
      default: throw new Error(`unknown hostile signal ${name}`);
    }
    out[i] = v;
  }
  return out;
}
export const HOSTILE = ['nan-bursts', 'inf', 'all-nan', 'huge', 'big-square', 'full-square', 'denormal', 'dc', 'clipped'];

/** Excerpts of the freely licensed recordings (see tools/reference.conf). */
export const EXCERPTS = [
  { name: 'sintel-0', file: 'sintel_trailer-audio.flac', start: 0 },
  { name: 'sintel-20', file: 'sintel_trailer-audio.flac', start: 20 },
  { name: 'tears-10', file: 'tearsofsteel-stereo.flac', start: 10 },
  { name: 'tears-30', file: 'tearsofsteel-stereo.flac', start: 30 },
  { name: 'tears-60', file: 'tearsofsteel-stereo.flac', start: 60 },
  { name: 'tears-120', file: 'tearsofsteel-stereo.flac', start: 120 },
  { name: 'tears-310', file: 'tearsofsteel-stereo.flac', start: 310 },
  { name: 'tears-450', file: 'tearsofsteel-stereo.flac', start: 450 },
  { name: 'tears-580', file: 'tearsofsteel-stereo.flac', start: 580 },
];
const EXCERPT_SECONDS = 10;

export const haveAudio = EXCERPTS.every((e) => existsSync(join(refDir, 'dl', e.file)));

/**
 * The excerpts as stereo float (cached in $OPERARIUS_REF/audio).
 * @returns {Map<string, Float32Array>}
 */
export function excerpts() {
  const dir = join(refDir, 'audio');
  mkdirSync(dir, { recursive: true });
  /** @type {Map<string, Float32Array>} */
  const out = new Map();
  const byFile = new Map();
  for (const e of EXCERPTS) {
    const p = join(dir, `${e.name}.f32`);
    if (existsSync(p)) {
      const b = readFileSync(p);
      out.set(e.name, new Float32Array(b.buffer, b.byteOffset, b.length >> 2));
    } else {
      if (!byFile.has(e.file)) byFile.set(e.file, []);
      byFile.get(e.file).push(e);
    }
  }
  for (const [file, list] of byFile) {
    const bufs = list.map(() => new Float32Array(2 * EXCERPT_SECONDS * FS));
    let scale = 1;
    const info = decodeFlac(readFileSync(join(refDir, 'dl', file)), (ch, n, first) => {
      for (let k = 0; k < list.length; k++) {
        const s0 = list[k].start * FS;
        for (let i = 0; i < n; i++) {
          const at = first + i - s0;
          if (at < 0 || at >= EXCERPT_SECONDS * FS) continue;
          bufs[k][2 * at] = ch[0][i] * scale;
          bufs[k][2 * at + 1] = ch[1][i] * scale;
        }
      }
    });
    if (info.channels !== 2 || info.rate !== FS) throw new Error(`${file}: expected 48 kHz stereo`);
    // the callback ran before the depth was known: rescale now
    scale = 1 / 2 ** (info.bps - 1);
    for (let k = 0; k < list.length; k++) {
      const b = bufs[k];
      for (let i = 0; i < b.length; i++) b[i] = Math.fround(b[i] * scale);
      const p = join(dir, `${list[k].name}.f32`);
      writeFileSync(`${p}.part`, Buffer.from(b.buffer));
      renameSync(`${p}.part`, p);
      out.set(list[k].name, b);
    }
  }
  return out;
}

/**
 * Stereo interleaved to the channel count wanted (mono = (L + R) / 2).
 * @param {Float32Array} st
 * @param {number} ch
 */
export function toChannels(st, ch) {
  if (ch === 2) return st;
  const m = new Float32Array(st.length >> 1);
  for (let i = 0; i < m.length; i++) m[i] = Math.fround(Math.fround(st[2 * i] + st[2 * i + 1]) * 0.5);
  return m;
}

// --- encoders ------------------------------------------------------------------

/** @typedef {{ data: Uint8Array, range: number }} Rec */

/**
 * Encode interleaved PCM with OpusEncoder (whole frames only).
 * @param {Float32Array} pcm
 * @param {number} ch
 * @param {number} fs frame size (samples)
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} mode
 * @param {{ maxFrameMs?: number }} [stats]
 * @returns {Rec[]}
 */
export function jsEncode(pcm, ch, fs, bitrate, mode, stats) {
  const enc = new OpusEncoder({ channels: ch, frameMs: (fs * 1000) / FS, bitrate, vbr: vbrOpt(mode), mode: 'celt' });
  const chans = Array.from({ length: ch }, () => new Float32Array(fs));
  const n = Math.floor(pcm.length / ch / fs);
  /** @type {Rec[]} */
  const recs = [];
  for (let k = 0; k < n; k++) {
    for (let c = 0; c < ch; c++) for (let i = 0; i < fs; i++) chans[c][i] = pcm[(k * fs + i) * ch + c];
    const t = stats ? performance.now() : 0;
    const data = enc.encode(chans);
    if (stats) stats.maxFrameMs = Math.max(stats.maxFrameMs ?? 0, performance.now() - t);
    recs.push({ data, range: enc.finalRange >>> 0 });
  }
  return recs;
}

/**
 * The same with libopus (encdrv).
 * @param {string} file interleaved float32 LE
 * @param {number} ch
 * @param {number} fs
 * @param {number | 'auto' | 'max'} bitrate
 * @param {'cbr' | 'vbr' | 'cvbr'} mode
 * @returns {Rec[]}
 */
export function libEncode(file, ch, fs, bitrate, mode) {
  const r = spawnSync(encDriver, [String(ch), String(fs), String(bitrate), mode, file], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`encdrv failed (${r.status}): ${r.stderr}`);
  const b = r.stdout;
  /** @type {Rec[]} */
  const recs = [];
  let p = 0;
  while (p < b.length) {
    const len = b.readUInt32BE(p);
    const range = b.readUInt32BE(p + 4);
    recs.push({ data: new Uint8Array(b.subarray(p + 8, p + 8 + len)), range });
    p += 8 + len;
  }
  return recs;
}

let sse2 = /** @type {ReturnType<typeof makePvqSearchSse2> | null} */ (null);

/** The SSE2 search emulation, built from this CPU's tables (encdrv tables). */
export function sse2Search() {
  if (!sse2) {
    const r = spawnSync(encDriver, ['tables'], { maxBuffer: 1 << 24 });
    if (r.status !== 0) throw new Error(`encdrv tables failed (${r.status}): the reference is not an x86 SSE build`);
    sse2 = makePvqSearchSse2(r.stdout);
  }
  return sse2;
}

/**
 * Run fn with the SSE2 search installed.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function withSse2(fn) {
  setPvqSearchForTesting(sse2Search());
  try {
    return fn();
  } finally {
    setPvqSearchForTesting(null);
  }
}

/**
 * Byte identity of two packet lists.
 * @param {Rec[]} a
 * @param {Rec[]} b
 */
export function sameRecs(a, b) {
  let same = 0;
  let first = '';
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    const x = a[k];
    const y = b[k];
    const eq = x && y && x.range === y.range && x.data.length === y.data.length && Buffer.compare(Buffer.from(x.data), Buffer.from(y.data)) === 0;
    if (eq) same++;
    else if (!first) {
      if (!x || !y) first = `packet ${k}: missing (${a.length} vs ${b.length} packets)`;
      else {
        let at = 0;
        while (at < Math.min(x.data.length, y.data.length) && x.data[at] === y.data[at]) at++;
        first = `packet ${k}: length ${x.data.length} vs ${y.data.length}, first differing byte ${at}, final range ${x.range} vs ${y.range}`;
      }
    }
  }
  return { same, total: Math.max(a.length, b.length), first };
}

/**
 * libopus decodes the packets: no error, fs samples each, the encoder's
 * final range; decoder.js decodes them bit for bit like libopus.
 * @param {Rec[]} recs
 * @param {number} ch
 * @param {number} fs
 * @param {string} tmp
 */
export function decodeCheck(recs, ch, fs, tmp) {
  const bit = join(tmp, 'js.bit');
  writeBitstream(bit, recs);
  const lib = libDecode(bit, FS, ch);
  let errors = 0;
  let rangeMismatch = 0;
  let first = '';
  if (lib.length !== recs.length) {
    errors++;
    first = `${lib.length} decoder calls for ${recs.length} packets`;
  }
  for (let k = 0; k < lib.length; k++) {
    const c = lib[k];
    if (c.ret !== fs) {
      errors++;
      if (!first) first = `packet ${k}: libopus returned ${c.ret}, want ${fs}`;
    } else if (recs[c.i] && c.rng !== recs[c.i].range) {
      rangeMismatch++;
      if (!first) first = `packet ${k}: decoder final range ${c.rng}, encoder ${recs[c.i].range}`;
    }
  }
  const js = jsDecode(recs, FS, ch);
  const cmp = compareCalls(js, lib);
  const identical = !cmp.countMismatch && !cmp.retMismatch && !cmp.rngMismatch && cmp.exact === cmp.samples;
  if (!identical && !first) first = `decoder.js vs libopus: ${cmp.firstBad || `samples exact ${cmp.exact}/${cmp.samples}`}`;
  return { packets: recs.length, errors, rangeMismatch, identical, samples: cmp.samples, exact: cmp.exact, first, lib };
}

// --- section 1: PVQ searches ---------------------------------------------------

/**
 * Run libopus's two searches (encdrv pvq) on the vectors.
 * @param {{ K: number, x: Float32Array }[]} vecs
 */
function libPvq(vecs) {
  const parts = [];
  for (const v of vecs) {
    const h = Buffer.alloc(8);
    h.writeUInt32LE(v.K, 0);
    h.writeUInt32LE(v.x.length, 4);
    parts.push(h, Buffer.from(v.x.buffer, v.x.byteOffset, v.x.byteLength));
  }
  const r = spawnSync(encDriver, ['pvq'], { input: Buffer.concat(parts), maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`encdrv pvq failed (${r.status}): ${r.stderr}`);
  const b = r.stdout;
  let p = 0;
  const out = [];
  for (const v of vecs) {
    const N = v.x.length;
    const read = () => {
      const yy = b.readFloatLE(p);
      const iy = new Int32Array(N);
      for (let j = 0; j < N; j++) iy[j] = b.readInt32LE(p + 4 + 4 * j);
      p += 4 + 4 * N;
      return { yy, iy };
    };
    out.push({ c: read(), sse2: read() });
  }
  return out;
}

/**
 * PVQ search vectors: those the encoder meets on real signals, plus edges.
 * @param {Float32Array[]} signals stereo interleaved
 * @param {number} max
 */
export function pvqVectors(signals, max) {
  /** @type {{ K: number, x: Float32Array }[]} */
  const vecs = [];
  const r = prng(0x9e3779b9);
  const capture = /** @type {import('../celt/vq.js').PvqSearch} */ ((X, xo, iy, K, N) => {
    if (vecs.length < max && r.next() < 0.2) vecs.push({ K, x: X.slice(xo, xo + N) });
    return opPvqSearchC(X, xo, iy, K, N);
  });
  setPvqSearchForTesting(capture);
  try {
    let k = 0;
    for (const s of signals) {
      for (const [ch, fs, br] of [[2, 960, 128000], [1, 480, 32000], [2, 120, 256000], [1, 960, 510000]]) {
        jsEncode(toChannels(s.subarray(0, 2 * FS), ch), ch, fs, br, MODES[k++ % 3]);
      }
    }
  } finally {
    setPvqSearchForTesting(null);
  }
  // edges: zeros, one huge value, tiny, NaN-free random with large K, N = 2 and 176
  const edge = (/** @type {number} */ K, /** @type {number[]} */ x) => vecs.push({ K, x: Float32Array.from(x) });
  edge(5, [0, 0, 0, 0]);
  edge(40, new Array(16).fill(0));
  edge(3, [1e-20, -1e-20, 0, 0]);
  edge(64, [1000, -1, 0.5, 0, 0, 0, 0, 0]);
  edge(1, [0.3, -0.7]);
  edge(200, [0.6, -0.8]);
  // ties (no projection when K <= N / 2): the first best position wins
  edge(2, new Array(8).fill(0));
  edge(1, [0.5, -0.5, 0.5, -0.5]);
  edge(3, [0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25]);
  edge(4, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1e-30]);
  for (let t = 0; t < 400; t++) {
    const N = [2, 3, 4, 7, 8, 16, 22, 36, 48, 96, 144, 176][t % 12];
    const K = 1 + Math.floor(r.next() * (t % 3 === 0 ? 4 * N : 40));
    const x = new Float32Array(N);
    for (let j = 0; j < N; j++) x[j] = (r.next() * 2 - 1) * (t % 5 === 0 ? 1e-3 : 1);
    vecs.push({ K, x });
  }
  return vecs;
}

/**
 * Compare the shipped search and the SSE2 emulation with libopus.
 * @param {{ K: number, x: Float32Array }[]} vecs
 */
export function checkPvq(vecs) {
  const lib = libPvq(vecs);
  const search = sse2Search();
  const iy = new Int32Array(176 + 3);
  const res = { vectors: vecs.length, portable: 0, sse2: 0, firstPortable: '', firstSse2: '' };
  for (let k = 0; k < vecs.length; k++) {
    const { K, x } = vecs[k];
    const N = x.length;
    for (const [which, fn] of /** @type {const} */ ([['portable', opPvqSearchC], ['sse2', search]])) {
      const X = x.slice();
      const yy = fn(X, 0, iy, K, N);
      const want = lib[k][which === 'portable' ? 'c' : 'sse2'];
      let ok = Object.is(Math.fround(yy), want.yy);
      for (let j = 0; ok && j < N; j++) ok = iy[j] === want.iy[j];
      if (ok) res[which]++;
      else {
        const key = which === 'portable' ? 'firstPortable' : 'firstSse2';
        if (!res[key]) res[key] = `vector ${k} (K ${K}, N ${N}): yy ${yy} vs ${want.yy}`;
      }
    }
  }
  return res;
}

// --- section 4: quality measures -----------------------------------------------

const FFT_N = 1024;
const HANN = Float64Array.from({ length: FFT_N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_N));

/**
 * In-place radix-2 complex FFT.
 * @param {Float64Array} re
 * @param {Float64Array} im
 */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(a * k);
        const wi = Math.sin(a * k);
        const xr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
        const xi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
        re[i + k + len / 2] = re[i + k] - xr;
        im[i + k + len / 2] = im[i + k] - xi;
        re[i + k] += xr;
        im[i + k] += xi;
      }
    }
  }
}

/**
 * Objective measures of a decode against the input (decoded[i + DELAY] vs
 * input[i]); silent stretches (below -60 dBFS) are skipped by the segmental
 * measures.
 * @param {Float32Array} ref input, interleaved
 * @param {Float32Array} dec decoded, interleaved
 * @param {number} ch
 * @param {string} tmp
 * @param {number} [delay] the encoder's delay (samples)
 */
export function measure(ref, dec, ch, tmp, delay = DELAY) {
  const n = Math.min(ref.length / ch, dec.length / ch - delay);
  let sx = 0;
  let se = 0;
  // segmental SNR: 20 ms segments, clamped to [-10, 35] dB
  const SEG = 960;
  let segSum = 0;
  let segs = 0;
  for (let s = 0; s + SEG <= n; s += SEG) {
    let ex = 0;
    let ee = 0;
    for (let i = s; i < s + SEG; i++) {
      for (let c = 0; c < ch; c++) {
        const x = ref[i * ch + c];
        const e = x - dec[(i + delay) * ch + c];
        ex += x * x;
        ee += e * e;
      }
    }
    sx += ex;
    se += ee;
    if (ex / (SEG * ch) < 1e-6) continue;
    segSum += Math.max(-10, Math.min(35, 10 * Math.log10(ex / Math.max(ee, 1e-30))));
    segs++;
  }
  // log-spectral distance: 1024-point Hann frames, hop 512, bins up to 20 kHz
  const top = Math.floor((20000 / FS) * FFT_N);
  const re1 = new Float64Array(FFT_N);
  const im1 = new Float64Array(FFT_N);
  const re2 = new Float64Array(FFT_N);
  const im2 = new Float64Array(FFT_N);
  let lsdSum = 0;
  let frames = 0;
  for (let c = 0; c < ch; c++) {
    for (let s = 0; s + FFT_N <= n; s += FFT_N / 2) {
      let ex = 0;
      for (let i = 0; i < FFT_N; i++) {
        const x = ref[(s + i) * ch + c];
        ex += x * x;
        re1[i] = x * HANN[i];
        re2[i] = dec[(s + i + delay) * ch + c] * HANN[i];
      }
      if (ex / FFT_N < 1e-6) continue;
      im1.fill(0);
      im2.fill(0);
      fft(re1, im1);
      fft(re2, im2);
      let d = 0;
      for (let k = 1; k <= top; k++) {
        const p1 = re1[k] * re1[k] + im1[k] * im1[k] + 1e-10;
        const p2 = re2[k] * re2[k] + im2[k] * im2[k] + 1e-10;
        const l = 10 * Math.log10(p1 / p2);
        d += l * l;
      }
      lsdSum += Math.sqrt(d / top);
      frames++;
    }
  }
  // opus_compare (libopus's decoder-conformance measure) on 16-bit stereo
  let compare = NaN;
  if (haveCompare) {
    const w = (/** @type {(i: number, c: number) => number} */ get) => {
      const s = new Int16Array(2 * n);
      for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) s[2 * i + c] = Math.max(-32768, Math.min(32767, Math.round(32768 * get(i, ch === 2 ? c : 0))));
      return s16le(s);
    };
    const a = join(tmp, 'q-ref.pcm');
    const b = join(tmp, 'q-dec.pcm');
    writeFileSync(a, w((i, c) => ref[i * ch + c]));
    writeFileSync(b, w((i, c) => dec[(i + delay) * ch + c]));
    const r = spawnSync(compareBin, ['-s', a, b], { encoding: 'utf8' });
    const log = (r.stdout || '') + (r.stderr || '');
    const q = /quality metric: *([-0-9.]+) *%/.exec(log);
    const e = /weighted error is *([-0-9.]+)/.exec(log);
    compare = q ? Number(q[1]) : e ? -Number(e[1]) : NaN;
  }
  return {
    snr: 10 * Math.log10(sx / Math.max(se, 1e-30)),
    segSnr: segs ? segSum / segs : NaN,
    lsd: frames ? lsdSum / frames : NaN,
    compare,
  };
}

/**
 * The libopus decode of packets as one interleaved array.
 * @param {ReturnType<typeof libDecode>} calls
 * @param {number} ch
 */
function joinPcm(calls, ch) {
  let n = 0;
  for (const c of calls) if (c.pcm) n += c.pcm.length;
  const out = new Float32Array(n);
  let p = 0;
  for (const c of calls) {
    if (!c.pcm) continue;
    out.set(c.pcm, p);
    p += c.pcm.length;
  }
  return { pcm: out, ch };
}

/** @param {Rec[]} recs @param {number} seconds */
const kbps = (recs, seconds) => (recs.reduce((a, r) => a + r.data.length, 0) * 8) / seconds / 1000;

// --- the gate -------------------------------------------------------------------

/**
 * The sweep configurations.
 * @param {boolean} quick
 */
export function sweepConfigs(quick) {
  /** @type {{ ch: number, fs: number, mode: 'cbr' | 'vbr' | 'cvbr', br: number | 'auto' | 'max' }[]} */
  const out = [];
  for (const ch of [1, 2]) {
    for (const fs of FRAME_SIZES) {
      for (const mode of MODES) {
        for (const br of SWEEP_BITRATES) out.push({ ch, fs, mode, br });
        for (const br of EDGE_BITRATES) out.push({ ch, fs, mode, br });
      }
    }
  }
  // quick: a ninth of the sweep, the 6 and 510 kbit/s edges, the CBR
  // padding of too-small frames (2.5 ms below 9.6 kbit/s) and the stereo
  // width range (16 to 32 kbit/s equivalent)
  return quick ? out.filter((c, k) => k % 9 === 0 || c.br === 6000 || c.br === 510000
    || (c.fs === 120 && c.mode === 'cbr' && c.br === 9000) || (c.ch === 2 && c.fs >= 480 && (c.br === 24000 || c.br === 32000))) : out;
}

/**
 * Fixture configurations (hashes of the shipped encoder's packets).
 */
export const FIXTURE_CONFIGS = /** @type {const} */ ([
  ['chord', 2, 960, 64000, 'cvbr'],
  ['transients', 2, 480, 128000, 'vbr'],
  ['sweep', 1, 240, 24000, 'cbr'],
  ['noise', 1, 120, 510000, 'cvbr'],
  ['pan', 2, 960, 6000, 'cbr'],
  ['tone', 2, 120, 'auto', 'vbr'],
]);
export const FIXTURE_SECONDS = 0.5;

/** @param {Rec[]} recs */
export function hashRecs(recs) {
  const h = createHash('sha256');
  for (const r of recs) {
    const b = Buffer.alloc(8);
    b.writeUInt32BE(r.data.length, 0);
    b.writeUInt32BE(r.range >>> 0, 4);
    h.update(b);
    h.update(r.data);
  }
  return h.digest('hex');
}

async function main() {
  if (!haveEncDriver) {
    console.error(`no encoder reference in ${refDir} — run tools/fetch-reference.sh`);
    process.exit(2);
  }
  const quick = process.argv.includes('--quick');
  const failFast = process.argv.includes('--fail-fast');
  const quality = !quick && !process.argv.includes('--no-quality');
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-enc-'));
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
  try {
    const items = new Map(GENERATED.map((g) => [g, generate(g, 4)]));
    if (haveAudio) for (const [k, v] of excerpts()) items.set(k, v);
    else console.log('note: no test recordings in the reference (run tools/fetch-reference.sh); generated signals only');
    const names = [...items.keys()];
    console.log(`# items: ${names.join(', ')}`);

    // 1. PVQ searches
    {
      const vecs = pvqVectors(quick ? [items.get('chord'), items.get('transients')] : [...items.values()], quick ? 1500 : 20000);
      const r = checkPvq(vecs);
      console.log(`== pvq: ${r.vectors} vectors; portable search == op_pvq_search_c: ${r.portable}/${r.vectors}; SSE2 emulation == op_pvq_search_sse2: ${r.sse2}/${r.vectors}`);
      if (r.portable !== r.vectors) fail(`pvq portable: ${r.firstPortable}`);
      if (r.sse2 !== r.vectors) fail(`pvq sse2: ${r.firstSse2}`);
    }

    // 2. sweep
    {
      const configs = sweepConfigs(quick);
      const tot = { configs: 0, packets: 0, errors: 0, rangeMismatch: 0, identical: 0, samples: 0, exact: 0, same: 0, sameShipped: 0, total: 0 };
      const f32 = join(tmp, 'in.f32');
      let k = 0;
      for (const cfg of configs) {
        const name = names[k % names.length];
        const src = items.get(name);
        const sec = cfg.fs === 120 ? 1 : 2;
        const off = 2 * Math.floor(((k * 0.37) % 2) * FS);
        const st = src.subarray(Math.min(off, src.length - 2 * sec * FS), Math.min(off, src.length - 2 * sec * FS) + 2 * sec * FS);
        const pcm = toChannels(st, cfg.ch);
        writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        const tag = `${cfg.ch === 1 ? 'mono' : 'stereo'} ${cfg.fs / 48} ms ${cfg.mode} ${cfg.br} (${name})`;
        const shipped = jsEncode(pcm, cfg.ch, cfg.fs, cfg.br, cfg.mode);
        const d = decodeCheck(shipped, cfg.ch, cfg.fs, tmp);
        const lib = libEncode(f32, cfg.ch, cfg.fs, cfg.br, cfg.mode);
        const emul = withSse2(() => jsEncode(pcm, cfg.ch, cfg.fs, cfg.br, cfg.mode));
        const s = sameRecs(emul, lib);
        const s2 = sameRecs(shipped, lib);
        tot.configs++;
        tot.packets += d.packets;
        tot.errors += d.errors;
        tot.rangeMismatch += d.rangeMismatch;
        tot.identical += d.identical ? 1 : 0;
        tot.samples += d.samples;
        tot.exact += d.exact;
        tot.same += s.same;
        tot.sameShipped += s2.same;
        tot.total += s.total;
        if (d.errors || d.rangeMismatch || !d.identical) fail(`sweep ${tag}: ${d.first}`);
        if (s.same !== s.total) fail(`sweep ${tag}: not byte-identical to libopus (SSE2 search): ${s.same}/${s.total}, first ${s.first}`);
        k++;
      }
      console.log(`== sweep: ${tot.configs} encodes, ${tot.packets} packets; libopus decode errors ${tot.errors}, final-range mismatches ${tot.rangeMismatch}; decoder.js == libopus decode on ${tot.identical}/${tot.configs} encodes (samples exact ${tot.exact}/${tot.samples})`);
      console.log(`== byte identity vs libopus: with the SSE2 search ${tot.same}/${tot.total} packets; shipped portable search ${tot.sameShipped}/${tot.total} (${((100 * tot.sameShipped) / tot.total).toFixed(1)} %, for information)`);
    }

    // 3. hostile input
    {
      const f32 = join(tmp, 'in.f32');
      let worst = 0;
      let packets = 0;
      for (const h of HOSTILE) {
        for (const [ch, fs, br, mode] of /** @type {const} */ ([[2, 960, 64000, 'cvbr'], [1, 120, 510000, 'vbr'], [2, 240, 6000, 'cbr']])) {
          const pcm = toChannels(hostile(h, quick ? 0.5 : 1), ch);
          writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
          const stats = { maxFrameMs: 0 };
          const shipped = jsEncode(pcm, ch, fs, br, mode, stats);
          worst = Math.max(worst, stats.maxFrameMs);
          const d = decodeCheck(shipped, ch, fs, tmp);
          packets += d.packets;
          const s = sameRecs(withSse2(() => jsEncode(pcm, ch, fs, br, mode)), libEncode(f32, ch, fs, br, mode));
          const tag = `hostile ${h} ${ch === 1 ? 'mono' : 'stereo'} ${fs / 48} ms ${mode} ${br}`;
          if (d.errors || d.rangeMismatch || !d.identical) fail(`${tag}: ${d.first}`);
          if (s.same !== s.total) fail(`${tag}: not byte-identical to libopus (SSE2 search): ${s.same}/${s.total}, first ${s.first}`);
        }
      }
      console.log(`== hostile: ${HOSTILE.length} signals x 3 settings, ${packets} packets decoded by libopus without error and byte-identical to libopus; slowest frame ${worst.toFixed(1)} ms`);
      if (worst > 1000) fail(`hostile: a frame took ${worst.toFixed(0)} ms`);
    }

    // fixture
    if (process.argv.includes('--write-fixture')) {
      const out = [];
      for (const [name, ch, fs, br, mode] of FIXTURE_CONFIGS) {
        const pcm = toChannels(generate(name, FIXTURE_SECONDS), ch);
        const recs = jsEncode(pcm, ch, fs, br, mode);
        const d = decodeCheck(recs, ch, fs, tmp);
        if (d.errors || d.rangeMismatch || !d.identical) throw new Error(`fixture ${name}: ${d.first}`);
        out.push({ signal: name, channels: ch, frameSize: fs, bitrate: br, mode, packets: recs.length, bytes: recs.reduce((a, r) => a + r.data.length, 0), sha256: hashRecs(recs) });
      }
      writeFileSync(fixturePath, `${JSON.stringify({ about: 'sha256 over (u32 BE length, u32 BE final range, packet) of the shipped encoder (portable PVQ search) for tools/encoder-reference.mjs generate(signal, 0.5 s); every packet decoded by libopus 1.6.1 without error and bit-exactly by decoder.js when written', seconds: FIXTURE_SECONDS, encodes: out }, null, 1)}\n`);
      console.log(`== fixture written: ${fixturePath}`);
    }

    // 4. quality
    if (quality) {
      const f32 = join(tmp, 'in.f32');
      for (const mode of MODES) {
        const full = mode === 'cvbr';
        console.log(`\n== quality: stereo 20 ms ${mode}; JS = shipped encoder, lib = libopus 1.6.1 (CELT-only, complexity 10, analysis off); both decoded by libopus; for information`);
        if (full) console.log('item\tkbit/s\tJS kbps\tlib kbps\tJS SNR\tlib SNR\tJS segSNR\tlib segSNR\tJS LSD\tlib LSD\tJS cmp\tlib cmp');
        /** @type {Map<number, number[][]>} */
        const sums = new Map();
        for (const name of names) {
          if (name === 'silence') continue;
          const pcm = items.get(name);
          const sec = pcm.length / 2 / FS;
          writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
          for (const br of QUALITY_BITRATES) {
            const row = [];
            const js = jsEncode(pcm, 2, 960, br, mode);
            const lib = libEncode(f32, 2, 960, br, mode);
            const mj = measure(pcm, joinPcm(libDecode(writeTmp(tmp, js), FS, 2), 2).pcm, 2, tmp);
            const ml = measure(pcm, joinPcm(libDecode(writeTmp(tmp, lib), FS, 2), 2).pcm, 2, tmp);
            row.push(kbps(js, sec), kbps(lib, sec), mj.snr, ml.snr, mj.segSnr, ml.segSnr, mj.lsd, ml.lsd, mj.compare, ml.compare);
            if (!sums.has(br)) sums.set(br, []);
            sums.get(br).push(row);
            if (full) console.log([name, br / 1000, ...row.map((v) => v.toFixed(2))].join('\t'));
          }
        }
        console.log(`-- mean over ${sums.get(QUALITY_BITRATES[0]).length} items (${mode})`);
        console.log('kbit/s\tJS kbps\tlib kbps\tJS SNR\tlib SNR\tJS segSNR\tlib segSNR\tJS LSD\tlib LSD\tJS cmp\tlib cmp');
        for (const [br, rows] of sums) {
          const mean = rows[0].map((_, j) => rows.reduce((a, r) => a + r[j], 0) / rows.length);
          console.log(['mean', br / 1000, ...mean.map((v) => v.toFixed(2))].join('\t'));
        }
      }
      console.log('measures: SNR and segmental SNR (20 ms, clamped to [-10, 35] dB) in dB, higher is better; LSD = log-spectral distance in dB (1024-point Hann, to 20 kHz), lower is better; cmp = opus_compare quality % (negative: its weighted error, a decoder-conformance measure). Waveform measures penalise CELT\'s band folding and noise filling, which are not audible faults; none is a perceptual model.');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(fails ? `# ${fails} failures` : '# Gate 4 checks pass');
  process.exit(fails ? 1 : 0);
}

/** @param {string} tmp @param {Rec[]} recs */
function writeTmp(tmp, recs) {
  const p = join(tmp, 'q.bit');
  writeBitstream(p, recs);
  return p;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
