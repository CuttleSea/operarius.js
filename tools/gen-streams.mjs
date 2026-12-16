// SPDX-License-Identifier: LGPL-3.0-or-later
//
// gen-streams.mjs — generate the operarius.js test streams with libopus's
// opus_demo, store libopus's reference decodes next to them, and write a
// coverage table derived by parsing every generated packet.
//
// Usage: node tools/gen-streams.mjs [reference-dir]
//   reference-dir defaults to $OPERARIUS_REF, else ./reference. It must hold
//   the libopus build made by tools/fetch-reference.sh.
//
// Output, all under <reference-dir>/streams/ (git-ignored, regenerated at will):
//   input/            synthetic 48 kHz s16le input signals (deterministic)
//   cells/            one stream per mode × bandwidth × frame size × channels × CBR/VBR
//   fec/              SILK/hybrid with in-band FEC, plus CELT, decoded after packet loss
//   framing/          the same audio re-framed as code 1/2/3 packets, with padding
//   malformed/        valid streams with deliberately malformed packets mixed in
//   lists/            opus_demo's built-in forced-mode switching tests
//   manifest.json     every stream: command, packet summary, reference decodes, checks
//   COVERAGE.md       coverage table (mode × bandwidth × frame size × channels)
// Reference decodes are s16le at the stated rate and channel count
// (*.dec<rate>.pcm); FEC streams have .fec (in-band FEC on) and .plc (off).
// The run stops with a non-zero status if any check fails.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBitstream, writeBitstream, parsePacket, parseToc, summarise, hasLbrr } from './opus-bitstream.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ref = resolve(process.argv[2] ?? process.env.OPERARIUS_REF ?? join(repo, 'reference'));
const demo = join(ref, 'build', 'opus_demo');
if (!existsSync(demo)) {
  console.error(`gen-streams: ${demo} not found — run tools/fetch-reference.sh first`);
  process.exit(2);
}
const out = join(ref, 'streams');
rmSync(out, { recursive: true, force: true });
for (const d of ['input', 'cells', 'fec', 'framing', 'malformed', 'lists']) mkdirSync(join(out, d), { recursive: true });

const RATE = 48000;
const RATES = [8000, 12000, 16000, 24000, 48000];
/** @type {any[]} */
const manifest = [];
/** @type {string[]} */
const failures = [];
const check = (/** @type {boolean} */ ok, /** @type {string} */ what) => { if (!ok) failures.push(what); return ok; };

// ---------------------------------------------------------------- input ---
// Deterministic synthetic signals; no recordings, so nothing to license.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Speech-like: voiced harmonic source shaped by moving formants, syllable
 * envelope with pauses, short noise bursts (fricatives). */
function speech(seconds, seed, detune) {
  const n = Math.round(seconds * RATE);
  const x = new Float64Array(n);
  const rand = rng(seed);
  let phase = 0;
  const formants = [[700, 1220, 2600], [300, 2300, 3000], [500, 900, 2400], [400, 1900, 2550]];
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const syl = Math.floor(t * 4);
    const f0 = (120 + 40 * Math.sin(2 * Math.PI * 0.6 * t) + 15 * Math.sin(2 * Math.PI * 3.1 * t)) * detune;
    phase += f0 / RATE;
    const env = syl % 7 === 6 ? 0 : Math.sin(Math.PI * ((t * 4) % 1)) ** 2;
    const F = formants[syl % formants.length];
    let v = 0;
    for (let k = 1; k * f0 < 7600; k++) {
      const f = k * f0;
      let g = 0;
      for (const fc of F) g += Math.exp(-(((f - fc) / 120) ** 2));
      v += (g + 0.02) * Math.sin(2 * Math.PI * k * phase) / Math.sqrt(k);
    }
    const fric = syl % 5 === 2 && (t * 4) % 1 > 0.7 ? (rand() * 2 - 1) * 0.5 : 0;
    x[i] = 0.25 * env * v + 0.3 * fric;
  }
  return x;
}

/** Music-like: chords of harmonic notes changing every 0.5 s, plus noise hits. */
function music(seconds, seed, pan) {
  const n = Math.round(seconds * RATE);
  const x = new Float64Array(n);
  const rand = rng(seed);
  const chords = [[220, 277.18, 329.63], [196, 246.94, 293.66], [174.61, 220, 261.63], [246.94, 311.13, 369.99]];
  const ph = new Float64Array(3 * 12);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const c = chords[Math.floor(t * 2) % chords.length];
    let v = 0;
    for (let j = 0; j < 3; j++) {
      for (let k = 1; k <= 12; k++) {
        const f = c[j] * k * (1 + 0.0005 * j * pan);
        if (f > 20000) continue;
        ph[j * 12 + k - 1] += f / RATE;
        v += Math.sin(2 * Math.PI * ph[j * 12 + k - 1]) / (k * (1 + 0.3 * j));
      }
    }
    const hit = (t * 4) % 1;
    const noise = hit < 0.05 ? (rand() * 2 - 1) * (1 - hit / 0.05) : 0;
    x[i] = 0.12 * v * (0.6 + 0.4 * pan) + 0.4 * noise;
  }
  return x;
}

function pcm(channels) {
  const n = channels[0].length;
  const b = Buffer.alloc(n * channels.length * 2);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels.length; c++) {
      const s = Math.max(-32767, Math.min(32767, Math.round(channels[c][i] * 32767)));
      b.writeInt16LE(s, (i * channels.length + c) * 2);
    }
  }
  return b;
}

const inputs = {};
for (const [name, secs] of [['short', 2], ['long', 34]]) {
  const sl = speech(secs, 1, 1), sr = speech(secs, 2, 1.07);
  const ml = music(secs, 3, 0.2), mr = music(secs, 4, 0.9);
  for (const [kind, L, R] of [['speech', sl, sr], ['music', ml, mr]]) {
    for (const ch of [1, 2]) {
      const f = join(out, 'input', `${kind}-${name}-${ch}ch.pcm`);
      writeFileSync(f, pcm(ch === 1 ? [L] : [L, R]));
      inputs[`${kind}-${name}-${ch}`] = f;
    }
  }
}

// ------------------------------------------------------------- opus_demo ---
function run(args) {
  const r = spawnSync(demo, args, { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.error) throw r.error;
  return { status: r.status, stderr: r.stderr };
}

function encode(app, ch, bitrate, opts, input, bit) {
  const args = ['-e', app, String(RATE), String(ch), String(bitrate), ...opts, input, bit];
  const r = run(args);
  check(r.status === 0, `encode failed: ${bit}: ${r.stderr.trim().split('\n').pop()}`);
  return ['opus_demo', ...args.map((a) => (a.startsWith('/') ? relative(out, a) : a))].join(' ');
}

/** Decode with libopus; returns { file, status, errors[] }. */
function decode(bit, rate, ch, opts, pcmOut) {
  const r = run(['-d', String(rate), String(ch), ...opts, bit, pcmOut]);
  const errors = r.stderr.split('\n').filter((l) => /error/i.test(l));
  return { file: relative(out, pcmOut), rate, channels: ch, options: opts, status: r.status, errors };
}

function describe(bit) {
  return summarise(readBitstream(bit));
}

// ----------------------------------------------------------------- cells ---
const CELT_BR = { NB: 32000, WB: 48000, SWB: 64000, FB: 96000 };
const plan = [];
for (const bw of ['NB', 'MB', 'WB']) for (const fs of [10, 20, 40, 60]) plan.push({ mode: 'SILK', bw, fs, app: 'restricted-silk', br: { NB: 12000, MB: 16000, WB: 24000 }[bw], sig: 'speech' });
for (const bw of ['SWB', 'FB']) for (const fs of [10, 20, 40, 60]) plan.push({ mode: 'Hybrid', bw, fs, app: 'voip', br: bw === 'SWB' ? 28000 : 32000, stereoBr: 48000, sig: 'speech' });
for (const bw of ['NB', 'WB', 'SWB', 'FB']) for (const fs of [2.5, 5, 10, 20, 40, 60]) plan.push({ mode: 'CELT', bw, fs, app: 'restricted-celt', br: CELT_BR[bw], sig: 'music' });

for (const p of plan) {
  for (const ch of [1, 2]) {
    for (const rc of ['vbr', 'cbr']) {
      const id = `${p.mode}-${p.bw}-${p.fs}ms-${ch === 1 ? 'mono' : 'stereo'}-${rc}`.toLowerCase();
      const bit = join(out, 'cells', `${id}.bit`);
      const br = ch === 2 && p.stereoBr ? p.stereoBr : Math.round(p.br * (ch === 2 ? 2 : 1));
      const opts = ['-bandwidth', p.bw, '-framesize', String(p.fs), ...(rc === 'cbr' ? ['-cbr'] : [])];
      const command = encode(p.app, ch, br, opts, inputs[`${p.sig}-short-${ch}`], bit);
      const summary = describe(bit);
      // Purity: share of packets whose TOC matches the intended cell.
      const want = `${p.mode}/${p.bw}/${p.mode === 'SILK' ? p.fs : Math.min(p.fs, 20)}/${ch === 1 ? 'mono' : 'stereo'}`;
      const purity = (summary.cells[want] || 0) / (summary.packets - summary.lost);
      check(purity === 1, `${id}: only ${(purity * 100).toFixed(1)} % of packets are ${want}`);
      const rates = p.fs === 20 && rc === 'vbr' ? RATES : [RATE];
      const decodes = rates.map((r) => decode(bit, r, ch, [], bit.replace(/\.bit$/, `.dec${r}.pcm`)));
      for (const d of decodes) check(d.status === 0 && d.errors.length === 0, `reference decode failed: ${d.file}`);
      manifest.push({ group: 'cells', id, intent: { mode: p.mode, bandwidth: p.bw, frameMs: p.fs, channels: ch, rc }, file: relative(out, bit), command, summary, purity, decodes });
    }
  }
}

// ------------------------------------------------------------ FEC + PLC ---
// Deterministic loss: every 5th packet (index % 5 === 3) plus a 2-packet burst.
// opus_demo's decoder uses in-band FEC (LBRR) by itself whenever the packet
// after a loss carries it, so the PLC-only references come from the same
// signal encoded without FEC.
const lossAt = (/** @type {number} */ i) => i % 5 === 3 || i === 40 || i === 41;
function lossy(src, dst) {
  const recs = readBitstream(src).map((r, i) => (lossAt(i) ? { data: new Uint8Array(0), range: 0 } : r));
  writeBitstream(dst, recs);
}
const fecPlan = [];
for (const bw of ['NB', 'MB', 'WB']) for (const fs of [10, 20, 40, 60]) fecPlan.push({ mode: 'SILK', bw, fs, app: 'restricted-silk', br: { NB: 20000, MB: 24000, WB: 28000 }[bw], sig: 'speech' });
for (const bw of ['SWB', 'FB']) for (const fs of [10, 20]) fecPlan.push({ mode: 'Hybrid', bw, fs, app: 'voip', br: bw === 'SWB' ? 32000 : 36000, sig: 'speech' });
for (const fs of [2.5, 20]) fecPlan.push({ mode: 'CELT', bw: 'FB', fs, app: 'restricted-celt', br: 96000, sig: 'music' });
for (const p of fecPlan) {
  for (const ch of [1, 2]) {
    for (const fec of p.mode === 'CELT' ? [false] : [true, false]) {
      const id = `${p.mode}-${p.bw}-${p.fs}ms-${ch === 1 ? 'mono' : 'stereo'}-${fec ? 'fec' : 'plc'}`.toLowerCase();
      const clean = join(out, 'fec', `${id}.clean.bit`);
      const loss = join(out, 'fec', `${id}.lossy.bit`);
      const br = Math.round(p.br * (ch === 2 ? 2 : 1));
      const fecOpts = fec ? ['-inbandfec', '-loss', '20'] : [];
      const command = encode(p.app, ch, br, ['-bandwidth', p.bw, '-framesize', String(p.fs), ...fecOpts], inputs[`${p.sig}-short-${ch}`], clean);
      lossy(clean, loss);
      const dLoss = decode(loss, RATE, ch, [], loss.replace(/\.bit$/, `.dec${RATE}.pcm`));
      const dClean = decode(clean, RATE, ch, [], clean.replace(/\.bit$/, `.dec${RATE}.pcm`));
      for (const d of [dLoss, dClean]) check(d.status === 0 && d.errors.length === 0, `reference decode failed: ${d.file}`);
      // Which losses can be recovered from FEC: the next packet carries LBRR.
      const recs = readBitstream(loss);
      let losses = 0, recoverable = 0;
      for (let i = 0; i < recs.length; i++) {
        if (recs[i].data.length) continue;
        losses++;
        const next = recs[i + 1];
        if (next && next.data.length && hasLbrr(next.data)) recoverable++;
      }
      const summary = describe(loss);
      if (fec) check(recoverable > 0, `FEC stream has no loss followed by an LBRR packet: ${id}`);
      else check(summary.lbrr === 0, `PLC-only stream carries LBRR: ${id}`);
      manifest.push({ group: 'fec', id, intent: { mode: p.mode, bandwidth: p.bw, frameMs: p.fs, channels: ch, fec }, file: relative(out, loss), clean: relative(out, clean), command, lossPattern: 'index % 5 == 3, plus 40 and 41', losses, recoverableByFec: recoverable, summary, decodes: [dLoss, dClean] });
    }
  }
}

// --------------------------------------------------------------- framing ---
// Re-frame valid packets without touching frame data: libopus must decode
// every variant bit-exactly like the original (the final range is the last
// frame's, so opus_demo's range check stays on).
function frameBytes(/** @type {Uint8Array} */ p) {
  const pk = parsePacket(p);
  if (!pk.ok || !pk.frames) throw new Error('framing source packet is malformed');
  const body = p.subarray(p.length - pk.padding - pk.frames.reduce((a, b) => a + b, 0), p.length - pk.padding);
  const frames = [];
  let o = 0;
  for (const f of pk.frames) { frames.push(body.subarray(o, o + f)); o += f; }
  return { toc: p[0] & 0xfc, frames };
}
const sizeField = (/** @type {number} */ n) => (n < 252 ? [n] : [252 + ((n - 252) & 3), (n - 252) >> 2]);
function padField(/** @type {number} */ n) {
  const b = [];
  while (n > 254) { b.push(255); n -= 254; }
  b.push(n);
  return b;
}
/** Build a packet from frames of the same TOC. kind: code0|code1|code2|code3cbr|code3vbr */
function build(toc, frames, kind, pad = 0) {
  const cat = (/** @type {number[]} */ head, /** @type {Uint8Array[]} */ fr, tail = 0) => {
    const len = head.length + fr.reduce((a, f) => a + f.length, 0) + tail;
    const u = new Uint8Array(len);
    u.set(head, 0);
    let o = head.length;
    for (const f of fr) { u.set(f, o); o += f.length; }
    return u; // padding bytes are zero
  };
  switch (kind) {
    case 'code0': return cat([toc | 0], frames);
    case 'code1': return cat([toc | 1], frames);
    case 'code2': return cat([toc | 2, ...sizeField(frames[0].length)], frames);
    case 'code3cbr': return cat([toc | 3, (pad ? 0x40 : 0) | frames.length, ...(pad ? padField(pad - 1) : [])], frames, pad ? pad - 1 : 0);
    case 'code3vbr': {
      const lens = frames.slice(0, -1).flatMap((f) => sizeField(f.length));
      return cat([toc | 3, 0x80 | (pad ? 0x40 : 0) | frames.length, ...(pad ? padField(pad - 1) : []), ...lens], frames, pad ? pad - 1 : 0);
    }
  }
  throw new Error(kind);
}
// `pad` above is "padding bytes + 1" so that pad=1 means the P flag with a
// zero padding length. Padding lengths exercised (bytes): 0, 1, 253, 254, 255, 600.
const PADS = [1, 2, 254, 255, 256, 601];

function reframe(srcId, group, n) {
  const src = manifest.find((m) => m.id === srcId);
  const srcBit = join(out, src.file);
  const recs = readBitstream(srcBit);
  const ch = src.intent.channels;
  const variants = [];
  // a) every packet alone as code 3 (CBR and VBR), cycling the padding lengths
  variants.push(['code3-cbr-padded', recs.map((r, i) => { const f = frameBytes(r.data); return { data: build(f.toc, f.frames, 'code3cbr', PADS[i % PADS.length]), range: r.range }; })]);
  variants.push(['code3-vbr-padded', recs.map((r, i) => { const f = frameBytes(r.data); return { data: build(f.toc, f.frames, 'code3vbr', PADS[(i + 3) % PADS.length]), range: r.range }; })]);
  // b) n consecutive packets merged into one multi-frame packet
  // Only packets with an identical TOC (config + channels) can share a
  // packet; a group that mixes TOCs, or that code 1 cannot carry (unequal
  // frame sizes), keeps its packets as they are.
  const merged = (kind) => {
    const res = [];
    let i = 0;
    for (; i + n <= recs.length; i += n) {
      const group = recs.slice(i, i + n);
      const fs = group.map((r) => frameBytes(r.data));
      const frames = fs.flatMap((f) => f.frames);
      let k = kind;
      if (kind === 'code1or2') k = frames[0].length === frames[1].length ? 'code1' : 'code2';
      if (fs.some((f) => f.toc !== fs[0].toc) || fs.some((f) => f.frames.length !== 1)) { res.push(...group); continue; }
      res.push({ data: build(fs[0].toc, frames, k, k.startsWith('code3') ? PADS[(i / n) % PADS.length] : 0), range: recs[i + n - 1].range });
    }
    res.push(...recs.slice(i));
    return res;
  };
  if (n === 2) variants.push(['merged2-code1or2', merged('code1or2')]);
  variants.push([`merged${n}-code3vbr-padded`, merged('code3vbr')]);
  // reference: decode the original (truncated to the same packet span) once
  for (const [name, vrecs] of variants) {
    const id = `${srcId}--${name}`;
    const bit = join(out, group, `${id}.bit`);
    writeBitstream(bit, vrecs);
    const d = decode(bit, RATE, ch, [], bit.replace(/\.bit$/, `.dec${RATE}.pcm`));
    check(d.status === 0 && d.errors.length === 0, `reference decode failed: ${d.file}`);
    // Original audio over the same packets, for the bit-exact comparison.
    const span = recs.length;
    let sameAsOriginal = null;
    {
      const origBit = join(out, group, `${id}.orig.bit`);
      writeBitstream(origBit, recs.slice(0, span));
      const od = decode(origBit, RATE, ch, [], join(out, group, `${id}.orig.pcm`));
      sameAsOriginal = od.status === 0 && readFileSync(join(out, od.file)).equals(readFileSync(join(out, d.file)));
      rmSync(origBit); rmSync(join(out, od.file));
      check(sameAsOriginal, `re-framed decode differs from the original: ${id}`);
    }
    manifest.push({ group, id, source: src.file, transform: name, file: relative(out, bit), summary: describe(bit), sameAsOriginal, decodes: [d] });
  }
}
reframe('celt-fb-20ms-mono-vbr', 'framing', 2);
reframe('celt-fb-10ms-stereo-cbr', 'framing', 3);
reframe('silk-wb-20ms-stereo-vbr', 'framing', 3);
reframe('hybrid-fb-20ms-mono-vbr', 'framing', 2);
reframe('celt-nb-2.5ms-mono-vbr', 'framing', 48);

// ------------------------------------------------------------- malformed ---
// One malformed packet after every 5 valid ones; its range field is 0 so
// opus_demo skips the range check for it. Expected: libopus rejects each one
// (OPUS_INVALID_PACKET) and keeps decoding the valid packets.
const BAD = [
  ['R3 code 1, odd length', (t) => Uint8Array.from([t | 1, 1, 2, 3])],
  ['R4 code 2, length field truncated', (t) => Uint8Array.from([t | 2, 253])],
  ['R4 code 2, first frame beyond the end', (t) => Uint8Array.from([t | 2, 200, 1, 2, 3])],
  ['R5 code 3, zero frames', (t) => Uint8Array.from([t | 3, 0, 1, 2])],
  ['R5 code 3, longer than 120 ms', (t) => { const m = Math.floor(120 / parseToc(t).frameMs) + 1; return Uint8Array.from([t | 3, m, ...Array(2 * m).fill(0x55)]); }],
  ['R6 code 3 CBR, payload not a multiple of M', (t) => Uint8Array.from([t | 3, 3, 1, 2, 3, 4])],
  ['R6 code 3, padding beyond the end', (t) => Uint8Array.from([t | 3, 0x41, 200, 1, 2])],
  ['R6 code 3, padding length truncated', (t) => Uint8Array.from([t | 3, 0x41, 255])],
  ['R7 code 3 VBR, lengths beyond the end', (t) => Uint8Array.from([t | 3, 0x82, 100, 1, 2, 3])],
  ['R6/R7 code 3 without frame count byte', (t) => Uint8Array.from([t | 3])],
  ['R2 frame of 1276 bytes', (t) => { const u = new Uint8Array(1277); u[0] = t; u.fill(0x33, 1); return u; }],
];
for (const srcId of ['celt-fb-20ms-mono-vbr', 'silk-wb-20ms-stereo-vbr', 'hybrid-swb-10ms-mono-vbr']) {
  const src = manifest.find((m) => m.id === srcId);
  const recs = readBitstream(join(out, src.file));
  const toc = recs[0].data[0] & 0xfc;
  const res = [];
  const cases = [];
  let k = 0;
  for (let i = 0; i < recs.length; i++) {
    res.push(recs[i]);
    if (i % 5 === 4 && k < BAD.length) {
      const [label, mk] = BAD[k++];
      const data = mk(toc);
      const verdict = parsePacket(data);
      check(!verdict.ok, `malformed case is valid per the framing parser: ${label}`);
      cases.push({ index: res.length, label, harnessParser: verdict.error });
      res.push({ data, range: 0 });
    }
  }
  const id = `${srcId}--malformed`;
  const bit = join(out, 'malformed', `${id}.bit`);
  writeBitstream(bit, res);
  const d = decode(bit, RATE, src.intent.channels, [], bit.replace(/\.bit$/, `.dec${RATE}.pcm`));
  check(d.status === 0, `opus_demo stopped on malformed input: ${id}`);
  check(d.errors.length === cases.length, `${id}: libopus reported ${d.errors.length} errors for ${cases.length} malformed packets`);
  cases.forEach((c, i) => { c.libopus = d.errors[i] ?? null; });
  manifest.push({ group: 'malformed', id, source: src.file, file: relative(out, bit), cases, summary: describe(bit), decodes: [d] });
}

// ----------------------------------------------------------------- lists ---
// opus_demo's own forced-mode tests (mode switches every second, mid-stream).
const LISTS = [
  ['silk8k_test', 'speech', 16000], ['silk12k_test', 'speech', 20000], ['silk16k_test', 'speech', 24000],
  ['silk_bw_switch_test', 'speech', 24000], ['hybrid24k_test', 'speech', 32000], ['hybrid48k_test', 'speech', 40000],
  ['celt_test', 'music', 64000], ['celt_hq_test', 'music', 128000],
];
for (const [name, sig, br] of LISTS) {
  const bit = join(out, 'lists', `${name}.bit`);
  const command = encode('audio', 2, br, [`-${name}`], inputs[`${sig}-long-2`], bit);
  const d = decode(bit, RATE, 2, [], bit.replace(/\.bit$/, `.dec${RATE}.pcm`));
  check(d.status === 0 && d.errors.length === 0, `reference decode failed: ${d.file}`);
  manifest.push({ group: 'lists', id: name, file: relative(out, bit), command, summary: describe(bit), decodes: [d] });
}

// -------------------------------------------------------------- coverage ---
const MODES = [
  ['SILK', ['NB', 'MB', 'WB'], [10, 20, 40, 60]],
  ['Hybrid', ['SWB', 'FB'], [10, 20]],
  ['CELT', ['NB', 'WB', 'SWB', 'FB'], [2.5, 5, 10, 20]],
];
const cellStreams = {};
for (const m of manifest) {
  for (const key of Object.keys(m.summary.cells)) (cellStreams[key] ??= new Set()).add(m.id);
}
const lines = [];
lines.push('# operarius.js — reference stream coverage', '');
lines.push(`Generated by tools/gen-streams.mjs with libopus ${readFileSync(join(ref, 'build', '.version'), 'utf8').trim()} (float build).`);
lines.push('Every count below is derived by parsing the TOC of every packet in every generated stream.', '');
lines.push('## TOC configurations (mode × bandwidth × frame size × channels)', '');
lines.push('Cell = number of streams that contain at least one packet with that TOC configuration (mono / stereo).', '');
let empty = 0, cellsTotal = 0;
for (const [mode, bws, sizes] of MODES) {
  lines.push(`### ${mode}`, '', `| bandwidth | ${sizes.map((s) => `${s} ms`).join(' | ')} |`, `|---|${sizes.map(() => '---').join('|')}|`);
  for (const bw of bws) {
    const row = sizes.map((s) => {
      const counts = ['mono', 'stereo'].map((c) => { cellsTotal++; const n = cellStreams[`${mode}/${bw}/${s}/${c}`]?.size ?? 0; if (!n) empty++; return n; });
      return `${counts[0]} / ${counts[1]}`;
    });
    lines.push(`| ${bw} | ${row.join(' | ')} |`);
  }
  lines.push('');
}
check(empty === 0, `${empty} coverage cells have no stream`);

// Packet durations (multi-frame 40/60 ms packets for CELT and hybrid).
const dur = {};
const codes = {};
let padded = 0, lostPk = 0;
for (const m of manifest) {
  const recs = readBitstream(join(out, m.file));
  for (const r of recs) {
    if (!r.data.length) { lostPk++; continue; }
    const pk = parsePacket(r.data);
    if (!pk.ok || !pk.frames) continue;
    const t = parseToc(r.data[0]);
    const key = `${t.mode} ${pk.durationMs} ms ${t.stereo ? 'stereo' : 'mono'}`;
    dur[key] = (dur[key] || 0) + 1;
    codes[`code ${t.code}`] = (codes[`code ${t.code}`] || 0) + 1;
    if (pk.padding > 0 || (t.code === 3 && (r.data[1] & 0x40))) padded++;
  }
}
lines.push('## Packet durations (packets, all streams)', '', '| mode / duration / channels | packets |', '|---|---|');
for (const k of Object.keys(dur).sort()) lines.push(`| ${k} | ${dur[k]} |`);
lines.push('', '## Framing', '', '| framing | packets |', '|---|---|');
for (const k of Object.keys(codes).sort()) lines.push(`| ${k} | ${codes[k]} |`);
lines.push(`| code 3 with the padding flag | ${padded} |`, '');
const rc = { cbr: 0, vbr: 0 };
for (const m of manifest) if (m.group === 'cells') rc[m.intent.rc]++;
const pur = manifest.filter((m) => m.group === 'cells').map((m) => m.purity);
lines.push('## Other dimensions', '', '| item | count |', '|---|---|');
lines.push(`| cell streams, VBR | ${rc.vbr} |`, `| cell streams, CBR | ${rc.cbr} |`);
lines.push(`| cell streams whose packets all match the intended cell | ${pur.filter((p) => p === 1).length} of ${pur.length} |`);
lines.push(`| cell streams, lowest share of packets matching the intended cell | ${Math.min(...pur).toFixed(3)} |`);
const fecOn = manifest.filter((m) => m.group === 'fec' && m.intent.fec);
lines.push(`| FEC streams (in-band FEC on): losses recoverable from the next packet's LBRR | ${fecOn.reduce((a, m) => a + m.recoverableByFec, 0)} of ${fecOn.reduce((a, m) => a + m.losses, 0)} in ${fecOn.length} streams |`);
lines.push(`| PLC-only lossy streams (no LBRR in any packet) | ${manifest.filter((m) => m.group === 'fec' && !m.intent.fec).length} |`);
lines.push(`| lost packets (PLC/FEC) | ${lostPk} |`);
lines.push(`| re-framed streams decoding bit-exactly like the original | ${manifest.filter((m) => m.sameAsOriginal === true).length} of ${manifest.filter((m) => m.sameAsOriginal !== undefined && m.sameAsOriginal !== null).length} |`);
const mal = manifest.filter((m) => m.group === 'malformed');
lines.push(`| malformed packets (all rejected by libopus) | ${mal.reduce((a, m) => a + m.cases.filter((c) => c.libopus).length, 0)} of ${mal.reduce((a, m) => a + m.cases.length, 0)} |`);
lines.push(`| reference decode output rates | ${RATES.join(', ')} Hz |`);
lines.push(`| streams in total | ${manifest.length} |`, `| coverage cells with no stream | ${empty} of ${cellsTotal} |`, '');
writeFileSync(join(out, 'COVERAGE.md'), lines.join('\n'));
writeFileSync(join(out, 'manifest.json'), JSON.stringify({ libopus: readFileSync(join(ref, 'build', '.version'), 'utf8').trim(), streams: manifest, failures }, null, 1));
console.log(lines.join('\n'));
if (failures.length) {
  console.error(`gen-streams: ${failures.length} check(s) failed:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.error(`gen-streams: ${manifest.length} streams, all checks passed`);
