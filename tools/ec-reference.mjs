// SPDX-License-Identifier: LGPL-3.0-or-later
//
// ec-reference.mjs — compare the range coder in core/ with libopus, symbol by
// symbol. Test-harness helper only: it is not part of the library.
//
// Seeded random symbol scripts (mixtures of ec_encode, ec_encode_bin,
// bit_logp, icdf, icdf16, uint, bits, Laplace, Laplace p0, patch_initial_bits
// and shrink, with edge values and buffers too small for the data) run through
// both the JavaScript port and a libopus driver ($OPERARIUS_REF/drivers/ecdrv,
// built against the reference libopus). After every symbol both dump the coder
// state; the dumps and the final bytes must be identical.
//
// Each script checks:
//   encoder   JS encoder state after every symbol and the final bytes == libopus
//   js→lib    libopus decoding the JS bytes == JS decoding the JS bytes, per symbol
//   lib→js    JS decoding the libopus bytes == libopus decoding them, per symbol
//   values    decoded symbols == the script's symbols (when the buffer was big enough)
// A "fuzz" script hands both decoders random bytes instead of the JS bytes.
//
// CLI: node tools/ec-reference.mjs [scripts=100000] [seed=1]

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EcEnc } from '../core/entenc.js';
import { EcDec } from '../core/entdec.js';
import { laplaceDecode, laplaceDecodeP0, laplaceEncode, laplaceEncodeP0 } from '../core/laplace.js';

export const OP = { ENC: 0, BIN: 1, LOGP: 2, ICDF: 3, ICDF16: 4, UINT: 5, BITS: 6, LAP: 7, LAP0: 8, PATCH: 9, SHRINK: 10 };
export const OP_NAMES = Object.keys(OP);
export const FIELDS = ['rng', 'val', 'ext', 'rem', 'offs', 'endOffs', 'endWindow', 'nendBits', 'nbitsTotal', 'error', 'tell', 'tellFrac', 'storage', 'value'];
const W = FIELDS.length;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const refDir = resolve(process.env.OPERARIUS_REF ?? join(repo, 'reference'));
export const ecDriver = join(refDir, 'drivers', 'ecdrv');
export const haveEcDriver = existsSync(ecDriver);

/** mulberry32: a small seeded PRNG. @param {number} seed */
export function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** integer in [lo, hi] */
  const int = (/** @type {number} */ lo, /** @type {number} */ hi) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, int };
}

/**
 * @typedef {{ type: number, a: number, b: number, c: number, t: number[] }} Op
 * @typedef {{ ops: Op[], storage: number, fuzz: boolean, dec: Uint8Array | null }} Script
 */

/**
 * A random value in [lo, hi], biased towards both ends.
 * @param {ReturnType<typeof prng>} r
 * @param {number} lo
 * @param {number} hi
 */
function edgy(r, lo, hi) {
  const u = r.next();
  if (u < 0.08) return lo;
  if (u < 0.16) return hi;
  if (u < 0.2) return Math.min(hi, lo + 1);
  if (u < 0.24) return Math.max(lo, hi - 1);
  return r.int(lo, hi);
}

/**
 * An icdf table with entries < 2**ftb, non-increasing, ending in 0, and a
 * symbol of nonzero probability in it.
 * @param {ReturnType<typeof prng>} r
 * @param {number} ftb
 * @param {number} maxLen
 */
function icdfTable(r, ftb, maxLen) {
  const top = 2 ** ftb;
  const distinct = r.int(1, Math.min(maxLen - 1, top - 1));
  const set = new Set();
  while (set.size < distinct) set.add(r.int(1, top - 1));
  /** @type {number[]} */
  const t = [...set].sort((x, y) => y - x);
  // zero-probability symbols: repeated entries
  const dups = r.next() < 0.3 ? r.int(1, 3) : 0;
  for (let k = 0; k < dups && t.length < maxLen - 1; k++) {
    const i = r.int(0, t.length - 1);
    t.splice(i, 0, t[i]);
  }
  t.push(0);
  /** @type {number[]} */
  const live = [];
  for (let s = 0; s < t.length; s++) if ((s === 0 ? top : t[s - 1]) - t[s] > 0) live.push(s);
  return { t, s: live[r.int(0, live.length - 1)] };
}

/** @param {ReturnType<typeof prng>} r */
function signedGeometric(r, p) {
  let v = 0;
  while (r.next() < p && v < 200) v++;
  return r.next() < 0.5 ? -v : v;
}

/**
 * One random op. weights: relative frequency per op type.
 * @param {ReturnType<typeof prng>} r
 * @param {number[]} weights
 * @returns {Op}
 */
function randomOp(r, weights) {
  const sum = weights.reduce((x, y) => x + y, 0);
  let u = r.next() * sum;
  let type = 0;
  while (u >= weights[type]) u -= weights[type++];
  /** @type {Op} */
  const o = { type, a: 0, b: 0, c: 0, t: [] };
  switch (type) {
    case OP.ENC: case OP.BIN: {
      let ft;
      if (type === OP.BIN) { o.c = r.int(1, 16); ft = 2 ** o.c; }
      else {
        const k = r.next();
        ft = k < 0.4 ? r.int(2, 32) : k < 0.9 ? r.int(2, 65536) : k < 0.97 ? r.int(65537, 1 << 23) : edgy(r, 2, 1 << 23);
        o.c = ft;
      }
      o.a = edgy(r, 0, ft - 1);
      o.b = edgy(r, o.a + 1, ft);
      break;
    }
    case OP.LOGP:
      o.b = edgy(r, 1, 15);
      o.a = r.next() < 0.7 ? (r.next() < 2 ** -o.b ? 1 : 0) : r.int(0, 1);
      break;
    case OP.ICDF: case OP.ICDF16: {
      o.b = type === OP.ICDF ? edgy(r, 1, 8) : edgy(r, 1, 16);
      const { t, s } = icdfTable(r, o.b, type === OP.ICDF ? 16 : 32);
      o.t = t;
      o.a = s;
      break;
    }
    case OP.UINT: {
      const k = r.next();
      const ft = k < 0.35 ? r.int(2, 256) : k < 0.6 ? r.int(257, 65536) : k < 0.85 ? r.int(65537, 0xffffffff) : [2, 3, 255, 256, 257, 258, 511, 512, 513, 65536, 65537, 0x1000000, 0x1000001, 0xffffffff][r.int(0, 13)];
      o.b = ft;
      o.a = edgy(r, 0, ft - 1);
      break;
    }
    case OP.BITS:
      o.b = edgy(r, 1, 25);
      o.a = edgy(r, 0, 2 ** o.b - 1);
      break;
    case OP.LAP:
      o.b = r.next() < 0.5 ? r.int(1, 255) << 7 : edgy(r, 1, 32735);
      o.c = r.next() < 0.5 ? r.int(1, 179) << 6 : edgy(r, 1, 11456);
      o.a = (r.next() < 0.05 ? (r.next() < 0.5 ? -1 : 1) * r.int(20, 100000) : signedGeometric(r, 0.6)) >>> 0;
      break;
    case OP.LAP0:
      o.b = edgy(r, 1, 32766);
      o.c = edgy(r, 0, 32767);
      o.a = signedGeometric(r, r.next() < 0.8 ? 0.5 : 0.95) >>> 0;
      break;
    case OP.PATCH:
      o.b = r.int(1, 8);
      o.a = r.int(0, 2 ** o.b - 1);
      break;
    case OP.SHRINK:
      o.a = r.next() < 0.3 ? 0 : r.int(0, 64);
      break;
  }
  return o;
}

/**
 * A random script. Its length, op mixture and buffer size are random; the
 * buffer is sized from a trial encode so that some scripts fill it.
 * @param {ReturnType<typeof prng>} r
 * @returns {Script}
 */
export function randomScript(r) {
  const k = r.next();
  const nops = k < 0.03 ? 0 : k < 0.5 ? r.int(1, 24) : k < 0.95 ? Math.floor(Math.exp(r.next() * Math.log(600))) : r.int(600, 2000);
  const weights = [];
  for (let i = 0; i < 9; i++) weights.push(r.next() < 0.25 ? 0 : r.next());
  if (weights.every((w) => w === 0)) weights[r.int(0, 8)] = 1;
  weights.push(r.next() < 0.05 ? 0.01 : 0, r.next() < 0.05 ? 0.01 : 0); // PATCH, SHRINK: rare
  const ops = [];
  for (let i = 0; i < nops; i++) ops.push(randomOp(r, weights));
  // Trial encode with ample room to learn the size the script needs.
  const big = new Uint8Array(1 << 16);
  const { enc } = runEncoder({ ops, storage: big.length, fuzz: false, dec: null }, big);
  const need = (enc.tell() + 7) >> 3;
  const u = r.next();
  const storage = u < 0.6 ? need + r.int(0, 8) : u < 0.85 ? Math.floor(need * (0.2 + 0.8 * r.next())) : u < 0.95 ? r.int(0, 4) : r.int(need, need + 1300);
  const fuzz = r.next() < 0.15;
  let dec = null;
  if (fuzz) {
    dec = new Uint8Array(r.next() < 0.1 ? r.int(0, 3) : r.int(0, 1300));
    for (let i = 0; i < dec.length; i++) dec[i] = r.int(0, 255);
  }
  return { ops, storage, fuzz, dec };
}

/**
 * @param {Uint32Array} out
 * @param {number} at word offset
 * @param {EcEnc | EcDec} c
 * @param {number} value
 */
function dump(out, at, c, value) {
  out[at] = c.rng; out[at + 1] = c.val; out[at + 2] = c.ext; out[at + 3] = c.rem;
  out[at + 4] = c.offs; out[at + 5] = c.endOffs; out[at + 6] = c.endWindow; out[at + 7] = c.nendBits;
  out[at + 8] = c.nbitsTotal; out[at + 9] = c.error; out[at + 10] = c.tell(); out[at + 11] = c.tellFrac();
  out[at + 12] = c.storage; out[at + 13] = value;
}

/**
 * Run the script's ops through the JS encoder.
 * @param {Script} s
 * @param {Uint8Array} [buf]
 * @param {Uint32Array} [out] (nops + 2) * 14 words, or omitted
 */
export function runEncoder(s, buf = new Uint8Array(s.storage), out) {
  const enc = new EcEnc(buf, s.storage);
  const values = new Int32Array(s.ops.length);
  if (out) dump(out, 0, enc, 0);
  for (let i = 0; i < s.ops.length; i++) {
    const o = s.ops[i];
    let v = 0;
    switch (o.type) {
      case OP.ENC: enc.encode(o.a, o.b, o.c); break;
      case OP.BIN: enc.encodeBin(o.a, o.b, o.c); break;
      case OP.LOGP: enc.bitLogp(o.a, o.b); break;
      case OP.ICDF: enc.icdf(o.a, o.t, o.b); break;
      case OP.ICDF16: enc.icdf16(o.a, o.t, o.b); break;
      case OP.UINT: enc.uint(o.a, o.b); break;
      case OP.BITS: enc.bits(o.a, o.b); break;
      case OP.LAP: v = laplaceEncode(enc, o.a | 0, o.b, o.c); break;
      case OP.LAP0: laplaceEncodeP0(enc, o.a | 0, o.b, o.c); break;
      case OP.PATCH: enc.patchInitialBits(o.a, o.b); break;
      case OP.SHRINK: enc.shrink(Math.min(enc.storage, enc.offs + enc.endOffs + o.a)); break;
    }
    values[i] = o.type === OP.LAP ? v : o.type === OP.LAP0 ? o.a | 0 : o.a;
    if (out) dump(out, (i + 1) * W, enc, v);
  }
  enc.done();
  if (out) dump(out, (s.ops.length + 1) * W, enc, 0);
  return { enc, bytes: buf.subarray(0, enc.storage), values };
}

/**
 * Run the script's ops through the JS decoder on bytes.
 * @param {Script} s
 * @param {Uint8Array} bytes
 * @param {Uint32Array} out (nops + 1) * 14 words
 */
export function runDecoder(s, bytes, out) {
  const dec = new EcDec(bytes, bytes.length);
  dump(out, 0, dec, 0);
  for (let i = 0; i < s.ops.length; i++) {
    const o = s.ops[i];
    let v = 0;
    switch (o.type) {
      case OP.ENC: case OP.BIN: {
        const ft = o.type === OP.ENC ? o.c : 2 ** o.c;
        v = o.type === OP.ENC ? dec.decode(ft) : dec.decodeBin(o.c);
        if (v < o.a) dec.update(0, o.a, ft);
        else if (v < o.b) dec.update(o.a, o.b, ft);
        else dec.update(o.b, ft, ft);
        break;
      }
      case OP.LOGP: v = dec.bitLogp(o.b); break;
      case OP.ICDF: v = dec.icdf(o.t, o.b); break;
      case OP.ICDF16: v = dec.icdf16(o.t, o.b); break;
      case OP.UINT: v = dec.uint(o.b); break;
      case OP.BITS: v = dec.bits(o.b); break;
      case OP.LAP: v = laplaceDecode(dec, o.b, o.c); break;
      case OP.LAP0: v = laplaceDecodeP0(dec, o.b, o.c); break;
    }
    dump(out, (i + 1) * W, dec, v);
  }
  return dec;
}

/**
 * Serialise scripts for ecdrv (little-endian words).
 * @param {Script[]} scripts
 * @param {Uint8Array[]} decBufs the buffer each script's libopus decoder gets
 */
function serialise(scripts, decBufs) {
  let words = 1;
  for (let i = 0; i < scripts.length; i++) {
    words += 4 + Math.ceil(decBufs[i].length / 4);
    for (const o of scripts[i].ops) words += 5 + o.t.length;
  }
  const buf = Buffer.alloc(words * 4);
  let p = 0;
  const w = (/** @type {number} */ v) => { buf.writeUInt32LE(v >>> 0, p); p += 4; };
  for (let i = 0; i < scripts.length; i++) {
    const s = scripts[i];
    w(s.ops.length); w(s.storage); w(decBufs[i].length); w(0);
    for (const o of s.ops) {
      w(o.type); w(o.a); w(o.b); w(o.c); w(o.t.length);
      for (const x of o.t) w(x);
    }
    buf.set(decBufs[i], p);
    p += Math.ceil(decBufs[i].length / 4) * 4;
  }
  w(0xffffffff);
  return buf;
}

/**
 * First differing word of two dumps, as "op N (name) field".
 * @param {Script} s
 * @param {Uint32Array} a
 * @param {Uint32Array} b
 */
function firstDiff(s, a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      const row = Math.floor(i / W);
      const op = row === 0 ? 'init' : row <= s.ops.length ? `op ${row - 1} (${OP_NAMES[s.ops[row - 1].type]})` : 'done';
      return { row, text: `${op} ${FIELDS[i % W]}: js ${a[i]} libopus ${b[i]}` };
    }
  }
  return null;
}

/**
 * Run scripts through the JS encoder; pick the buffer each decoder gets.
 * @param {Script[]} scripts
 */
export function prepare(scripts) {
  const jsEnc = [];
  /** @type {Uint8Array[]} */
  const decBufs = [];
  for (const s of scripts) {
    const out = new Uint32Array((s.ops.length + 2) * W);
    const r = runEncoder(s, new Uint8Array(s.storage), out);
    jsEnc.push({ out, bytes: r.bytes, values: r.values, enc: r.enc });
    decBufs.push(s.fuzz && s.dec ? s.dec : r.bytes);
  }
  return { jsEnc, decBufs };
}

/**
 * Run scripts through libopus (ecdrv); returns its raw output.
 * @param {Script[]} scripts
 * @param {Uint8Array[]} decBufs
 * @param {string} [driver]
 */
export function runLibopus(scripts, decBufs, driver = ecDriver) {
  const res = spawnSync(driver, [], { input: serialise(scripts, decBufs), maxBuffer: 1 << 30 });
  if (res.status !== 0) throw new Error(`ecdrv failed (${res.status} ${res.signal}): ${res.stderr}`);
  return res.stdout;
}

/**
 * Run scripts through JS and libopus and compare.
 * @param {Script[]} scripts
 * @param {string} [driver]
 */
export function compareBatch(scripts, driver = ecDriver) {
  const prep = prepare(scripts);
  return compareOutput(scripts, prep, runLibopus(scripts, prep.decBufs, driver));
}

/**
 * Compare the JS coder with libopus's output for the same scripts.
 * @param {Script[]} scripts
 * @param {ReturnType<typeof prepare>} prep
 * @param {Uint8Array} raw ecdrv output
 */
export function compareOutput(scripts, { jsEnc, decBufs }, raw) {
  // ecdrv writes little-endian words: read them as such on any host.
  const words = new Uint32Array(raw.byteLength >> 2);
  for (let k = 0; k < words.length; k++) words[k] = (raw[4 * k] | raw[4 * k + 1] << 8 | raw[4 * k + 2] << 16 | raw[4 * k + 3] << 24) >>> 0;
  let p = 0;
  const stats = { scripts: 0, symbols: 0, fuzz: 0, bufferFull: 0, encStates: 0, decStatesJsToLib: 0, decStatesLibToJs: 0, valueChecks: 0, mismatches: /** @type {string[]} */ ([]) };
  for (let i = 0; i < scripts.length; i++) {
    const s = scripts[i];
    const n = s.ops.length;
    const mism = (/** @type {string} */ what) => stats.mismatches.push(`script ${i}: ${what}`);
    // encoder states, final bytes
    const libEnc = words.subarray(p, p + (n + 2) * W); p += (n + 2) * W;
    const len = words[p++];
    const libBytes = new Uint8Array(raw.buffer, raw.byteOffset + p * 4, len); p += Math.ceil(len / 4);
    const d1 = firstDiff(s, jsEnc[i].out, libEnc);
    if (d1) mism(`encoder ${d1.text}`);
    stats.encStates += n + 2;
    if (Buffer.compare(Buffer.from(jsEnc[i].bytes), Buffer.from(libBytes)) !== 0) mism('encoder final bytes differ');
    // libopus decoding the JS bytes (or the fuzz bytes) vs JS decoding the same
    const libDecA = words.subarray(p, p + (n + 1) * W); p += (n + 1) * W;
    const jsDecA = new Uint32Array((n + 1) * W);
    runDecoder(s, decBufs[i], jsDecA);
    const d2 = firstDiff(s, jsDecA, libDecA);
    if (d2) mism(`decoder (${s.fuzz ? 'random bytes' : 'JS bytes'}) ${d2.text}`);
    stats.decStatesJsToLib += n + 1;
    // JS decoding the libopus bytes vs libopus decoding them
    const libDecB = words.subarray(p, p + (n + 1) * W); p += (n + 1) * W;
    const jsDecB = new Uint32Array((n + 1) * W);
    runDecoder(s, libBytes.slice(), jsDecB);
    const d3 = firstDiff(s, jsDecB, libDecB);
    if (d3) mism(`decoder (libopus bytes) ${d3.text}`);
    stats.decStatesLibToJs += n + 1;
    // decoded values == the script's values, when the encoder had room
    const patched = s.ops.some((o) => o.type === OP.PATCH);
    if (jsEnc[i].enc.error) stats.bufferFull++;
    if (!jsEnc[i].enc.error && !patched) {
      for (let k = 0; k < n; k++) {
        const o = s.ops[k];
        const got = jsDecB[(k + 1) * W + 13] | 0;
        const want = jsEnc[i].values[k];
        let ok;
        if (o.type === OP.ENC || o.type === OP.BIN) ok = got >= o.a && got < o.b;
        else if (o.type === OP.PATCH || o.type === OP.SHRINK) ok = true;
        else ok = (got >>> 0) === (want >>> 0);
        if (!ok) { mism(`op ${k} (${OP_NAMES[o.type]}) decoded ${got}, coded ${want}`); break; }
        stats.valueChecks++;
      }
    }
    if (s.fuzz) stats.fuzz++;
    stats.scripts++;
    stats.symbols += n;
  }
  if (p !== words.length) throw new Error(`ecdrv output has ${words.length - p} unread words`);
  return stats;
}

/**
 * A script as JSON (for fixtures).
 * @param {Script} s
 */
export function scriptToJson(s) {
  return { ops: s.ops.map((o) => [o.type, o.a, o.b, o.c, o.t]), storage: s.storage, dec: s.fuzz && s.dec ? Buffer.from(s.dec).toString('hex') : null };
}

/**
 * @param {{ ops: [number, number, number, number, number[]][], storage: number, dec: string | null }} j
 * @returns {Script}
 */
export function scriptFromJson(j) {
  return {
    ops: j.ops.map(([type, a, b, c, t]) => ({ type, a, b, c, t })),
    storage: j.storage,
    fuzz: j.dec !== null,
    dec: j.dec === null ? null : Uint8Array.from(Buffer.from(j.dec, 'hex')),
  };
}

/**
 * Run count scripts from seed, in batches.
 * @param {number} count
 * @param {number} seed
 * @param {(s: any) => void} [progress]
 */
export function compareRandom(count, seed, progress) {
  const r = prng(seed);
  const total = { scripts: 0, symbols: 0, fuzz: 0, bufferFull: 0, encStates: 0, decStatesJsToLib: 0, decStatesLibToJs: 0, valueChecks: 0, mismatches: /** @type {string[]} */ ([]) };
  const opCounts = new Array(OP_NAMES.length).fill(0);
  while (total.scripts < count) {
    const batch = [];
    for (let i = 0; i < Math.min(1000, count - total.scripts); i++) {
      const s = randomScript(r);
      for (const o of s.ops) opCounts[o.type]++;
      batch.push(s);
    }
    const st = compareBatch(batch);
    for (const k of /** @type {const} */ (['scripts', 'symbols', 'fuzz', 'bufferFull', 'encStates', 'decStatesJsToLib', 'decStatesLibToJs', 'valueChecks'])) total[k] += st[k];
    total.mismatches.push(...st.mismatches.map((m) => `batch@${total.scripts - st.scripts} ${m}`));
    if (progress) progress(total);
  }
  return { ...total, opCounts: Object.fromEntries(OP_NAMES.map((n, i) => [n, opCounts[i]])) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!haveEcDriver) {
    console.error(`no ${ecDriver}`);
    process.exit(2);
  }
  const count = Number(process.argv[2] ?? 100000);
  const seed = Number(process.argv[3] ?? 1);
  const t0 = Date.now();
  const res = compareRandom(count, seed, (t) => {
    if (t.scripts % 10000 === 0) console.error(`${t.scripts} scripts, ${t.symbols} symbols, ${t.mismatches.length} mismatches, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  });
  const out = { ...res, mismatches: res.mismatches.length, firstMismatches: res.mismatches.slice(0, 20), seconds: (Date.now() - t0) / 1000 };
  console.log(JSON.stringify(out, null, 1));
  process.exit(res.mismatches.length ? 1 : 0);
}
