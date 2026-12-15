// SPDX-License-Identifier: LGPL-3.0-or-later
//
// opus-reference.mjs — Gate 3 harness: compare the whole decoder (decoder.js
// with silk/ and celt/: SILK, hybrid and CELT packets, mode switching,
// in-band FEC, concealment) with libopus 1.6.1. Test-harness helper only: it
// is not part of the library.
//
// Every check decodes the same records with decoder.js and with libopus
// ($OPERARIUS_REF/drivers/opusdrv), both the way `opus_demo -d` does (lost
// packets decoded when the next one arrives, the last of them from that
// packet's in-band FEC when opus_packet_has_lbrr() says so), and compares
// every call: return value, OPUS_GET_FINAL_RANGE and the float samples (exact
// count and max abs diff). Sections:
//   1. every decode of every Stage 0 stream in the manifest: also
//      opus_compare against libopus's stored 48 kHz decode, and the 16-bit
//      output against libopus's stored decode at the same rate;
//   2. every Stage 0 stream at every output rate and channel count the
//      manifest does not hold (bit-exactness against libopus);
//   3. the 12 RFC 8251 test vectors, mono and stereo, at 48, 24, 16, 12 and
//      8 kHz: opus_compare against testvectorNN.dec and testvectorNNm.dec (a
//      pass of either counts, as in check-vectors.sh); the RFC 6716 (2012)
//      set is reported for information;
//   4. scripted packet loss (with FEC recovery), mode switches (the vectors
//      that switch, streams spliced from different modes) and the decoder
//      gain, with code coverage of the transition, redundancy, cross-fade,
//      FEC and concealment code;
//   5. seeded malformed SILK and hybrid packets.
//
// CLI: node tools/opus-reference.mjs [--quick] [--fail-fast]
//   --quick: a subset of every section, without the coverage report (used by
//   tools/opus-mutations.mjs); --fail-fast: stop at the first failure.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OpusDecoder } from '../decoder.js';
import { packetHasLbrr } from '../packet.js';
import { readBitstream, summarise, writeBitstream } from './opus-bitstream.mjs';
import { prng } from './ec-reference.mjs';
import { compareCalls, haveCompare, lossPattern, opusCompare, refDir, s16le, toS16, widen } from './celt-reference.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const opusDriver = join(refDir, 'drivers', 'opusdrv');
export const haveOpusDriver = existsSync(opusDriver);
export const manifestPath = join(refDir, 'streams', 'manifest.json');
export const vectorDirs = { rfc8251: join(refDir, 'vectors', 'rfc8251.dir'), rfc6716: join(refDir, 'vectors', 'rfc6716.dir') };
export const RATES = [48000, 24000, 16000, 12000, 8000];

const MAX_FRAME = 96000;

/** @typedef {{ data: Uint8Array, range: number }} Rec */
/** @typedef {{ i: number, fr: number, ret: number, rng: number, pcm: Float32Array | null }} Call */

/**
 * Decode records with decoder.js as `opus_demo -d` does (see opusdrv.c).
 * @param {Rec[]} recs
 * @param {number} rate
 * @param {number} ch
 * @param {number | null} [gain] OPUS_SET_GAIN
 * @param {{ fec: number, plc: number }} [count] calls of each kind, added to
 * @returns {Call[]}
 */
export function jsDecode(recs, rate, ch, gain = null, count) {
  const dec = new OpusDecoder(rate, ch);
  if (gain !== null && dec.setGain(gain) !== 0) throw new Error(`bad gain ${gain}`);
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
      if (fr === lostCount - 1 && packetHasLbrr(data, data.length) !== 0) {
        ret = dec.decodeFloat(data, data.length, out, dec.lastPacketDuration, 1);
        if (count) count.fec++;
      } else if (fr < lostCount) {
        ret = dec.decodeFloat(null, 0, out, dec.lastPacketDuration, 0);
        if (count) count.plc++;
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
 * The same with libopus (opusdrv).
 * @param {string} file
 * @param {number} rate
 * @param {number} ch
 * @param {number | null} [gain]
 * @returns {Call[]}
 */
export function libDecode(file, rate, ch, gain = null) {
  const args = [String(rate), String(ch), file, ...(gain !== null ? [String(gain)] : [])];
  const r = spawnSync(opusDriver, args, { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`opusdrv failed (${r.status}): ${r.stderr}`);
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
 * Check one decode against libopus.
 * @param {{ bit: string, rate: number, ch: number, gain?: number | null, refPcm?: string, ref48?: string, refDecs?: string[], compare?: boolean, recs?: Rec[] }} s
 *   refPcm: libopus's stored 16-bit decode at this rate (identity check);
 *   ref48: libopus's stored 48 kHz decode (opus_compare); refDecs: other
 *   opus_compare references (48 kHz stereo); compare: false = bit-exactness
 *   only, else with no reference given libopus's own 48 kHz decode is made
 * @param {string} tmp scratch directory
 * @param {{ fec: number, plc: number }} [count]
 */
export function check(s, tmp, count) {
  const recs = s.recs ?? readBitstream(s.bit);
  const gain = s.gain ?? null;
  const js = jsDecode(recs, s.rate, s.ch, gain, count);
  const lib = libDecode(s.bit, s.rate, s.ch, gain);
  const res = { ...compareCalls(js, lib), compare: /** @type {{ pass: boolean, quality: string }[]} */ ([]), pcmExact: -1, pcmTotal: 0 };
  const pcm16 = s16le(toS16(js));
  if (s.refPcm) {
    const ref = readFileSync(s.refPcm);
    res.pcmTotal = ref.length / 2;
    let same = 0;
    if (ref.length === pcm16.length) for (let k = 0; k < ref.length; k += 2) if (ref.readInt16LE(k) === pcm16.readInt16LE(k)) same++;
    res.pcmExact = same;
  }
  if (s.compare === false) return res;
  const out = join(tmp, 'out.pcm');
  writeFileSync(out, pcm16);
  const refs = [...(s.refDecs ?? [])];
  if (s.ref48) {
    let r48 = s.ref48;
    if (s.ch === 1) {
      r48 = join(tmp, 'ref48-stereo.pcm');
      writeFileSync(r48, widen(readFileSync(s.ref48)));
    }
    refs.push(r48);
  } else if (!refs.length) {
    const r48 = join(tmp, 'lib48.pcm');
    const pcm = s16le(toS16(s.rate === 48000 ? lib : libDecode(s.bit, 48000, s.ch, gain)));
    writeFileSync(r48, s.ch === 1 ? widen(pcm) : pcm);
    refs.push(r48);
  }
  for (const r of refs) res.compare.push(opusCompare(r, out, s.ch, s.rate));
  return res;
}

/**
 * Every decode of every stream in the Stage 0 manifest.
 * @returns {{ id: string, group: string, bit: string, rate: number, ch: number, refPcm: string, ref48: string, modes: string[] }[]}
 */
export function manifestDecodes() {
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const list = [];
  for (const s of m.streams) {
    const modes = [...new Set(Object.keys(s.summary.cells || {}).map((c) => c.split('/')[0]))];
    for (const d of s.decodes) {
      const refPcm = join(refDir, 'streams', d.file);
      const bit = refPcm.replace(/\.dec\d+\.pcm$/, '.bit');
      const ref48 = refPcm.replace(/\.dec\d+\.pcm$/, '.dec48000.pcm');
      const tag = bit.endsWith('.lossy.bit') ? ' (lossy)' : bit.endsWith('.clean.bit') ? ' (clean)' : '';
      list.push({ id: `${s.id}${tag}`, group: s.group, bit, rate: d.rate, ch: d.channels, refPcm, ref48, modes });
    }
  }
  return list;
}

/**
 * Splice packets of different modes, bandwidths, frame sizes and channel
 * counts into one stream: runs of 1 to 12 packets from each source in turn,
 * so every kind of mode switch happens without the encoder's redundancy.
 * @param {Rec[][]} sources
 * @param {number} seed
 * @param {number} count
 * @returns {Rec[]}
 */
export function spliceModes(sources, seed, count) {
  const r = prng(seed);
  const pos = sources.map(() => 0);
  /** @type {Rec[]} */
  const out = [];
  while (out.length < count) {
    const k = r.int(0, sources.length - 1);
    for (let n = r.int(1, 12); n > 0 && out.length < count; n--) {
      const src = sources[k];
      out.push(src[pos[k]++ % src.length]);
    }
  }
  return out;
}

/**
 * Seeded malformed SILK and hybrid packets: corrupted, truncated, re-labelled
 * (any of the 32 configurations, mono or stereo) and random frames, LBRR
 * flags forced, odd framing (code 1-3, padding, up to 120 ms), DTX lengths
 * and losses.
 * @param {number} seed
 * @param {number} count
 * @param {Uint8Array[]} pool valid SILK and hybrid packets to corrupt
 * @returns {Rec[]}
 */
export function malformedOpus(seed, count, pool) {
  const r = prng(seed);
  /** @type {Rec[]} */
  const recs = [];
  const silkOrHybrid = () => (r.next() < 0.6 ? r.int(0, 11) : r.int(12, 15));
  for (let n = 0; n < count; n++) {
    const base = pool[r.int(0, pool.length - 1)];
    let d;
    switch (r.int(0, 9)) {
      case 0: // bit flips
        d = base.slice();
        for (let k = r.int(1, 8); k > 0; k--) d[r.int(1, Math.max(1, d.length - 1)) % d.length] ^= 1 << r.int(0, 7);
        break;
      case 1: // truncated
        d = base.slice(0, r.int(1, base.length));
        break;
      case 2: // random payload, SILK or hybrid TOC
        d = new Uint8Array(r.int(1, r.next() < 0.8 ? 80 : 1275));
        for (let k = 0; k < d.length; k++) d[k] = r.int(0, 255);
        d[0] = (silkOrHybrid() << 3) | (r.int(0, 1) << 2) | r.int(0, 3);
        break;
      case 3: // another configuration (any of the 32), same payload
        d = base.slice();
        d[0] = (d[0] & 3) | (r.int(0, 31) << 3) | (r.int(0, 1) << 2);
        break;
      case 4: // lost
        d = new Uint8Array(0);
        break;
      case 5: // TOC only, or TOC + one byte
        d = base.slice(0, r.int(1, 2));
        break;
      case 6: // code 3 with a random count byte and payload
        d = new Uint8Array(r.int(2, 400));
        for (let k = 1; k < d.length; k++) d[k] = r.int(0, 255);
        d[0] = (silkOrHybrid() << 3) | (r.int(0, 1) << 2) | 3;
        break;
      case 7: // the VAD and LBRR flags of the first frame all set
        d = base.slice();
        if (d.length > 1) d[1] |= 0xff << r.int(0, 7);
        break;
      case 8: // valid frames, framed again as code 1 or 2 (two copies) or code 3 (2-6 copies)
      {
        const frame = base.subarray(1);
        const copies = r.int(2, 6);
        if (copies === 2 && frame.length <= 251) {
          d = new Uint8Array(2 + 2 * frame.length);
          d[0] = (base[0] & ~3) | 2;
          d[1] = frame.length;
          d.set(frame, 2);
          d.set(frame, 2 + frame.length);
        } else {
          d = new Uint8Array(2 + copies * frame.length);
          d[0] = (base[0] & ~3) | 3;
          d[1] = copies; // CBR, no padding
          for (let k = 0; k < copies; k++) d.set(frame, 2 + k * frame.length);
        }
        break;
      }
      default: // all-zero or all-0xff payload
        d = new Uint8Array(r.int(2, 200)).fill(r.next() < 0.5 ? 0 : 255);
        d[0] = (silkOrHybrid() << 3) | (r.int(0, 1) << 2) | r.int(0, 3);
        break;
    }
    // opus_demo (and so the reference driver) reads at most 1500 bytes a packet.
    if (d.length > 1500) d = d.subarray(0, 1500);
    recs.push({ data: d, range: 0 });
  }
  return recs;
}

/**
 * Synthetic packets with random payloads (no audio) of all 32
 * configurations, mostly SILK and hybrid, mono and stereo, code 0-3, with
 * DTX lengths and losses (so concealment, in-band FEC requests and every
 * kind of mode switch): the committed fixtures.
 * @param {number} seed
 * @param {number} count
 * @returns {Rec[]}
 */
export function syntheticOpus(seed, count) {
  const r = prng(seed ^ 0x51c);
  /** @type {Rec[]} */
  const recs = [];
  for (let n = 0; n < count; n++) {
    const u = r.next();
    if (u < 0.1) {
      recs.push({ data: new Uint8Array(0), range: 0 });
      continue;
    }
    const config = u < 0.5 ? r.int(0, 11) : u < 0.8 ? r.int(12, 15) : r.int(16, 31);
    const code = r.next() < 0.8 ? 0 : r.int(1, 3);
    const d = new Uint8Array(r.next() < 0.05 ? 1 : r.int(2, 60));
    for (let k = 1; k < d.length; k++) d[k] = r.int(0, 255);
    d[0] = (config << 3) | (r.int(0, 1) << 2) | code;
    if (code === 3 && d.length > 1) d[1] = r.int(1, 3) | (r.next() < 0.5 ? 0x80 : 0); // count, CBR or VBR, no padding
    recs.push({ data: d, range: 0 });
  }
  return recs;
}

// ------------------------------------------------------------- coverage ---

/**
 * Code probes: [file, unique source text, required]. A probe's count is the
 * execution count of the innermost block that holds the start of its text.
 */
export const PROBES = /** @type {const} */ ([
  ['decoder.js', 'this.decodeFrame(null, 0, 0, pcmTransition, 0, Math.min(F5, audiosize), 0);\n    }\n    if (audiosize > frameSize)', 'transition SILK/hybrid -> CELT: PLC of the old mode', true],
  ['decoder.js', 'this.decodeFrame(null, 0, 0, pcmTransition, 0, Math.min(F5, audiosize), 0);\n    }\n    if (bandwidth)', 'transition CELT -> SILK/hybrid: PLC of the old mode', true],
  ['decoder.js', 'for (let i = 0; i < C * F2_5; i++) pcm[po + i] = pcmTransition[i];', 'transition cross-fade (frame >= 5 ms)', true],
  ['decoder.js', 'smoothFade(pcmTransition, 0, pcm, po, pcm, po, F2_5, C, this.fs);', 'transition cross-fade (2.5 ms frame)', true],
  ['decoder.js', 'celtToSilk = dec.bitLogp(1);', 'redundancy flag read', true],
  ['decoder.js', 'celt.decode(redFrame, redundancyBytes, redundantAudio, 0, F5, null, 0);\n      redundantRng = celt.rng;\n    }\n    // MUST', 'redundant frame CELT -> SILK decoded', true],
  ['decoder.js', 'for (let c = 0; c < C; c++) {\n        for (let i = 0; i < F2_5; i++) pcm[po + C * i + c] = redundantAudio[C * i + c];', 'redundant frame CELT -> SILK cross-faded', true],
  ['decoder.js', 'celt.reset();\n      celt.setStartBand(0);\n      celt.decode(redFrame', 'redundant frame SILK -> CELT decoded and cross-faded', true],
  ['decoder.js', 'len = 0;\n          redundancyBytes = 0;', 'redundancy length sanity check', false],
  ['decoder.js', 'celt.setStartBand(0);\n        celt.decode(SILENCE, 2', 'hybrid -> SILK: CELT faded out by a silence frame', true],
  ['decoder.js', 'if (this.prevMode === MODE_CELT_ONLY) this.silk.reset();', 'SILK decode (any)', true],
  ['decoder.js', 'for (let i = 0; i < frameSize * C; i++) pcm[po + i] = this.pcmSilk[i];', 'SILK into the 10 ms scratch (frame < 10 ms)', true],
  ['decoder.js', 'silkFrameSize = frameSize;\n            out.fill(0, op, op + frameSize * C);', 'SILK concealment error (silence)', false],
  ['decoder.js', 'const durationCopy = this.lastPacketDuration;', 'FEC: in-band FEC decode requested', true],
  ['decoder.js', 'const ret = this.decodeNative(null, 0, pcm, frameSize - packetFrameSize, 0);', 'FEC: concealment before the FEC frame', true],
  ['decoder.js', 'return this.decodeNative(null, 0, pcm, frameSize, 0);', 'FEC: no FEC possible, concealment', true],
  ['decoder.js', 'const gain = celtExp2(', 'decoder gain', true],
  ['decoder.js', 'pcm.fill(0, po, po + audiosize * C);\n        return audiosize;', 'concealment before any packet (opus_demo never asks: its duration is 0)', false],
  ['decoder.js', 'const ret = this.decodeFrame(null, 0, 0, pcm, po, Math.min(audiosize, F20), 0);', 'concealment longer than 20 ms', true],
  ['silk/silk.js', 'cs[n].decodeIndices(dec, i, 1, condCoding);', 'LBRR data skipped in a normal decode', true],
  ['silk/silk.js', 'condCoding = cs[n].LBRR_flags[frameIndex - 1] ? CODE_CONDITIONALLY : CODE_INDEPENDENTLY;', 'LBRR frame after an LBRR frame (40/60 ms FEC)', true],
  ['silk/silk.js', 's.lagPrev = 100;', 'stereo: side channel reset after mid-only frames', true],
  ['silk/silk.js', 'out1[n].fill(0, 2, 2 + nSamplesOutDec);', 'stereo: mid-only frame', true],
  ['silk/silk.js', 'ret += cs[1].resampler.process(res, 0, out1[0], 1, nSamplesOutDec);', 'stereo -> mono switch, stereo output', false],
  ['silk/silk.js', 'cs[1].resampler.copyFrom(cs[0].resampler);', 'mono -> stereo switch', true],
  ['silk/silk.js', 'condCoding = CODE_INDEPENDENTLY_NO_LTP_SCALING;', 'side channel after a skipped side frame', true],
  ['silk/decoder.js', 'prevGainQ10[0] = this.PLC_prevGain_Q16[0] >> 6;', 'SILK concealment', true],
  ['silk/decoder.js', 'for (let i = 0; i < LTP_ORDER; i++) randScaleQ14 = ((randScaleQ14 - B[i]) << 16) >> 16;', 'SILK concealment after a voiced frame', true],
  ['silk/decoder.js', 'const invGainQ30 = lpcInversePredGain(this.PLC_prevLPC_Q12, 0, order);', 'SILK concealment after an unvoiced frame', true],
  ['silk/decoder.js', 'frame[fo + i] = smulwb(gainQ16, frame[fo + i]);', 'SILK: fade-in after concealment', true],
  ['silk/decoder.js', 'B[bo + (LTP_ORDER >> 1)] = 4096;', 'SILK: voiced concealment to unvoiced frame', true],
  ['silk/decoder.js', 'const gainQ10 = gainQ16 >> 6;\n      // silk_CNG_exc', 'SILK comfort noise added', true],
  ['silk/decoder.js', 'for (let i = 0; i < order; i++) {\n        this.CNG_smth_NLSF_Q15[i]', 'SILK comfort noise estimate updated', true],
  ['silk/decoder.js', 'bwexpander(ctrl.PredCoef_Q12, 0, order, BWE_AFTER_LOSS_Q16);', 'SILK: bandwidth expansion after loss', true],
  ['silk/lpc.js', 'nlsfQ15[0] = Math.max(nlsfQ15[0], deltaMin[0]);', 'NLSF stabilisation fall-back (sort)', false],
  ['silk/lpc.js', 'bwexpander32(a32QA1, d, 65536 - (2 << i));', 'NLSF2A: unstable filter expanded', false],
  ['silk/lpc.js', 'aQin[k] = aQout[oo + k] << (Qin - Qout);', 'LPC_fit: coefficients clipped', false],
  ['silk/resampler.js', 'up2HQ(this.sIIR, out, oo, delayBuf, 0, this.fsInKHz);', 'resampler: 2x up', true],
  ['silk/resampler.js', 'this.iirFir(out, oo, delayBuf, 0, this.fsInKHz);', 'resampler: up, IIR + FIR', true],
  ['silk/resampler.js', 'this.downFir(out, oo, delayBuf, 0, this.fsInKHz);', 'resampler: down, FIR', true],
  ['silk/resampler.js', 'for (let k = 0; k < this.fsInKHz; k++) out[oo + k] = delayBuf[k];', 'resampler: copy', true],
  ['silk/resampler.js', 'let ip = 2 + (RESAMPLER_DOWN_ORDER_FIR0 / 2) * ind;', 'resampler: down 3/4 and 2/3 (fractional FIR)', true],
  ['silk/resampler.js', 'let res = smulwb((buf[p] + buf[p + order - 1]) | 0, C[2]);', 'resampler: down 1/2, 1/3 (symmetric FIR)', true],
  ['celt/celt_decoder.js', 'pcm[y + j * C] = f(pcm[y + j * C] + f(SIG2RES * tmp));', 'CELT added to SILK (48 kHz)', true],
  ['celt/celt_decoder.js', 'for (let j = 0; j < Nd; j++) pcm[y + j * C] = f(pcm[y + j * C] + f(SIG2RES * scratch[j * ds]));', 'CELT added to SILK (below 48 kHz)', true],
]);

/**
 * V8 block coverage. Start it before the code under test is first run (a
 * function compiled before has no block counters); take() returns the probe
 * counts since the last take() and resets them.
 */
export class Coverage {
  constructor() {
    this.session = new Session();
  }

  async start() {
    this.session.connect();
    await this.session.post('Profiler.enable');
    await this.session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  }

  /** @returns {Promise<{ file: string, what: string, required: boolean, count: number }[]>} */
  async take() {
    const { result } = await this.session.post('Profiler.takePreciseCoverage');
    return PROBES.map(([file, text, what, required]) => {
      const path = join(repo, file);
      const src = readFileSync(path, 'utf8');
      const at = src.indexOf(text);
      if (at < 0 || src.indexOf(text, at + 1) >= 0) throw new Error(`probe not found once in ${file}: ${JSON.stringify(text.slice(0, 60))}`);
      const url = pathToFileURL(path).href;
      let best = null;
      for (const script of result) {
        if (script.url !== url) continue;
        for (const fnc of script.functions) {
          if (!fnc.isBlockCoverage && fnc.ranges.length === 1 && fnc.ranges[0].startOffset <= at && at < fnc.ranges[0].endOffset && fnc.ranges[0].count > 0) {
            throw new Error(`no block coverage for ${file} (compiled before the coverage started?)`);
          }
          for (const r of fnc.ranges) {
            if (r.startOffset <= at && at < r.endOffset && (!best || r.endOffset - r.startOffset < best.endOffset - best.startOffset)) best = r;
          }
        }
      }
      return { file, what, required, count: best ? best.count : 0 };
    });
  }

  async stop() {
    await this.session.post('Profiler.stopPreciseCoverage');
    await this.session.post('Profiler.disable');
    this.session.disconnect();
  }
}

// ----------------------------------------------------------------- main ---

/**
 * @param {string} name
 * @param {ReturnType<typeof check>} r
 * @param {'all' | 'any' | 'none'} needCompare
 */
function verdict(r, needCompare) {
  const comparePass = needCompare === 'none' ? true : needCompare === 'all' ? r.compare.every((c) => c.pass) : r.compare.some((c) => c.pass);
  const exact = r.exact === r.samples && r.maxAbs === 0;
  return comparePass && exact && !r.countMismatch && !r.retMismatch && !r.rngMismatch && (r.pcmExact < 0 || r.pcmExact === r.pcmTotal);
}

async function main() {
  if (!haveOpusDriver || !haveCompare) {
    console.error(`no reference in ${refDir} — run tools/fetch-reference.sh`);
    process.exit(2);
  }
  const quick = process.argv.includes('--quick');
  const failFast = process.argv.includes('--fail-fast');
  // Block coverage slows the decoder down: the quick run skips it.
  const coverage = quick ? null : new Coverage();
  await coverage?.start();
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-opus-'));
  let fails = 0;
  let total = 0;
  const tot = { calls: 0, rng: 0, ret: 0, samples: 0, exact: 0, maxAbs: 0, pass: 0, pcmExact: 0, pcmTotal: 0 };
  /** @type {Record<string, { pass: number, total: number }>} */
  const sections = {};
  /** @type {Record<string, { pass: number, total: number }>} */
  const info = {};
  let section = '';
  /**
   * @param {string} name
   * @param {ReturnType<typeof check>} r
   * @param {'all' | 'any' | 'none'} needCompare
   * @param {boolean} [gating]
   */
  const report = (name, r, needCompare, gating = true) => {
    const ok = verdict(r, needCompare);
    if (!gating) {
      info[section] = info[section] ?? { pass: 0, total: 0 };
      info[section].total++;
      if (ok) info[section].pass++;
    }
    if (gating) {
      total++;
      sections[section].total++;
      if (ok) {
        tot.pass++;
        sections[section].pass++;
      } else fails++;
      tot.calls += r.calls;
      tot.rng += r.rngMismatch;
      tot.ret += r.retMismatch + r.countMismatch;
      tot.samples += r.samples;
      tot.exact += r.exact;
      tot.maxAbs = Math.max(tot.maxAbs, r.maxAbs);
      if (r.pcmExact >= 0) {
        tot.pcmExact += r.pcmExact;
        tot.pcmTotal += r.pcmTotal;
      }
    }
    const pcm = r.pcmExact >= 0 ? `${r.pcmExact}/${r.pcmTotal}` : '-';
    const line = [gating ? (ok ? 'PASS' : 'FAIL') : (ok ? 'info-pass' : 'info-FAIL'), name,
      r.compare.map((c) => `${c.pass ? 'pass' : 'FAIL'} ${c.quality}`).join(' | ') || '-',
      `calls ${r.calls}`, `rng-mismatch ${r.rngMismatch}`, `ret-mismatch ${r.retMismatch + r.countMismatch}`,
      `float-exact ${r.exact}/${r.samples}`, `max-abs ${r.maxAbs}`, `s16-exact ${pcm}`, r.firstBad].join('\t');
    console.log(line);
    if (gating && !ok && failFast) process.exit(1);
  };
  const begin = (/** @type {string} */ key, /** @type {string} */ text) => {
    section = key;
    sections[key] = { pass: 0, total: 0 };
    console.log(`# ${text}`);
  };
  const count = { fec: 0, plc: 0 };
  try {
    // 1. Stage 0 streams, as the manifest decodes them.
    const all = manifestDecodes();
    const decodes = quick ? all.filter((s, k) => k % 20 === 0 || s.group === 'malformed' || s.group === 'lists') : all;
    begin('streams', `Stage 0 streams: ${decodes.length} decodes of ${new Set(decodes.map((s) => s.bit)).size} streams (opus_compare: libopus 48 kHz decode vs decoder.js at the stream rate; s16: libopus decode at the same rate)`);
    for (const s of decodes) report(`${s.group}/${s.id} [${s.modes.join('+')}] ${s.rate}/${s.ch}`, check(s, tmp, count), 'all');

    // 2. Every stream at every other rate and channel count.
    begin('matrix', 'Stage 0 streams at the other output rates and channel counts: bit-exactness vs libopus');
    const have = new Set(all.map((s) => `${s.bit} ${s.rate} ${s.ch}`));
    const bits = [...new Set(all.map((s) => s.bit))];
    for (const [k, bit] of bits.entries()) {
      if (quick && k % 40 !== 0) continue;
      for (const rate of RATES) {
        for (const ch of [1, 2]) {
          if (have.has(`${bit} ${rate} ${ch}`)) continue;
          report(`${bit.slice(join(refDir, 'streams').length + 1)} ${rate}/${ch}`, check({ bit, rate, ch, compare: false }, tmp, count), 'none');
        }
      }
    }

    // 3. Test vectors.
    for (const set of quick ? /** @type {const} */ (['rfc8251']) : /** @type {const} */ (['rfc8251', 'rfc6716'])) {
      const gating = set === 'rfc8251';
      begin(set, `${set} test vectors 01-12, mono and stereo, ${(quick ? [48000] : RATES).join('/')} Hz: opus_compare vs testvectorNN.dec${gating ? ' and testvectorNNm.dec (a pass of either counts, as in check-vectors.sh)' : ''}; decode bit-exact vs libopus${gating ? '' : ' — for information, not gating'}`);
      for (let n = 1; n <= 12; n++) {
        const nn = String(n).padStart(2, '0');
        const bit = join(vectorDirs[set], `testvector${nn}.bit`);
        if (!existsSync(bit)) throw new Error(`missing ${bit}`);
        const refDecs = [join(vectorDirs[set], `testvector${nn}.dec`), join(vectorDirs[set], `testvector${nn}m.dec`)].filter((f) => existsSync(f));
        for (const rate of quick ? [48000] : RATES) {
          for (const ch of [1, 2]) report(`${set}/testvector${nn} ${rate}/${ch}`, check({ bit, rate, ch, refDecs }, tmp, count), 'any', gating);
        }
      }
    }

    // 4. Loss, FEC, mode switches and gain, with coverage.
    begin('loss', 'scripted packet loss (leading loss, bursts of 1-45, loss-good-loss) with FEC recovery, mode switches and decoder gain: vs libopus (opus_compare vs libopus 48 kHz decode of the same records)');
    const before = { ...count };
    await coverage?.take(); // reset: count the loss section alone
    {
      const lossCases = [];
      for (const s of all) {
        if (s.rate !== 48000) continue;
        const name = s.bit.split('/').pop() ?? '';
        if (s.group === 'cells' && !s.modes.includes('CELT') && /-vbr\.bit$/.test(name)) lossCases.push({ s, seed: 7 });
        if (s.group === 'fec' && /-fec\.lossy\.bit$/.test(name)) lossCases.push({ s: { ...s, bit: s.bit.replace('.lossy.bit', '.clean.bit') }, seed: 11 });
        if (s.group === 'lists' && !/^celt/.test(s.id)) lossCases.push({ s, seed: 13 });
        // The one stream with a side frame coded after a mid-only frame in
        // the same packet (a skipped side frame): with loss and without.
        if (s.id === 'silk16k_test' && s.ch === 2) {
          lossCases.push({ s, seed: 19 });
          report(`stereo, side frame after a mid-only frame: ${s.id} 48000/2`, check({ bit: s.bit, rate: 48000, ch: 2 }, tmp, count), 'all');
        }
      }
      const picked = quick ? lossCases.filter((_, k) => k % 6 === 0) : lossCases;
      const seen = new Set();
      for (const { s, seed } of picked) {
        const key = `${s.bit} ${s.ch}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const bit = join(tmp, 'loss.bit');
        writeBitstream(bit, lossPattern(readBitstream(s.bit), seed));
        for (const [rate, ch] of quick ? [[48000, s.ch]] : [[48000, s.ch], [16000, 3 - s.ch]]) {
          report(`loss ${s.bit.split('/').slice(-2).join('/')} seed ${seed} ${rate}/${ch}`, check({ bit, rate, ch }, tmp, count), 'all');
        }
      }
      // Test vectors with mode switches and SILK/hybrid: with loss.
      for (const nn of quick ? ['08', '10', '12'] : ['02', '03', '04', '05', '06', '08', '09', '10', '12']) {
        const bit = join(tmp, `loss-tv${nn}.bit`);
        writeBitstream(bit, lossPattern(readBitstream(join(vectorDirs.rfc8251, `testvector${nn}.bit`)), 17));
        // Vectors 08-10 switch to and from fullband CELT, so (as for the
        // splices below) a lossy decode below 48 kHz cannot be compared with
        // a 48 kHz one: there it must be bit-exact with libopus's decode at
        // that rate instead.
        const fullbandSwitch = ['08', '09', '10'].includes(nn);
        for (const [rate, ch] of quick ? [[48000, 2]] : [[48000, 2], [48000, 1], [12000, 1], [24000, 2]]) {
          const compare = rate === 48000 || !fullbandSwitch;
          report(`loss rfc8251/testvector${nn} seed 17 ${rate}/${ch}`, check({ bit, rate, ch, compare }, tmp, count), compare ? 'all' : 'none');
        }
      }
      // Streams spliced from every mode, bandwidth, frame size and channel
      // count, and from the FEC streams (LBRR data at every frame size, so a
      // FEC request meets packets longer and shorter than the lost one).
      /** @type {Rec[][]} */
      const sources = [];
      for (const s of all) {
        if (s.rate !== 48000) continue;
        if (s.group === 'cells' && /-vbr\.bit$/.test(s.bit)) sources.push(readBitstream(s.bit).filter((rec) => rec.data.length > 0));
        if (s.group === 'fec' && /-fec\.lossy\.bit$/.test(s.bit)) sources.push(readBitstream(s.bit.replace('.lossy.bit', '.clean.bit')));
      }
      // And the packets around every mode switch of the vectors that switch
      // (redundant frames among them), so that a redundant frame meets a
      // previous mode its encoder never saw (e.g. a CELT -> SILK redundant
      // frame after a hybrid packet).
      const tocMode = (/** @type {Uint8Array} */ d) => (d.length === 0 ? -1 : d[0] >> 3 < 12 ? 0 : d[0] >> 3 < 16 ? 1 : 2);
      for (const nn of ['08', '09', '10', '12']) {
        const recs = readBitstream(join(vectorDirs.rfc8251, `testvector${nn}.bit`)).filter((rec) => rec.data.length > 0);
        const around = [];
        for (let i = 1; i < recs.length; i++) {
          if (tocMode(recs[i].data) !== tocMode(recs[i - 1].data)) around.push(recs[i - 1], recs[i], ...recs.slice(i + 1, i + 2));
        }
        if (around.length) sources.push(around);
      }
      for (const seed of quick ? [3] : [3, 5, 9]) {
        const spliced = spliceModes(sources, seed, quick ? 600 : 3000);
        const bit = join(tmp, `splice-${seed}.bit`);
        writeBitstream(bit, spliced);
        const lossy = join(tmp, `splice-${seed}-loss.bit`);
        writeBitstream(lossy, lossPattern(spliced, seed));
        // Splices jump between fullband CELT and narrowband SILK, so below
        // 48 kHz a decode cannot be compared with a 48 kHz one (opus_compare
        // fails on the bands the lower rate cannot carry): there the decode
        // must be bit-exact with libopus's own decode at that rate instead.
        for (const [rate, ch] of quick ? [[48000, 2]] : [[48000, 2], [48000, 1], [24000, 1], [8000, 2]]) {
          const need = rate === 48000 ? 'all' : 'none';
          report(`spliced modes seed ${seed} ${rate}/${ch}`, check({ bit, rate, ch, compare: rate === 48000 }, tmp, count), need);
          report(`spliced modes + loss seed ${seed} ${rate}/${ch}`, check({ bit: lossy, rate, ch, compare: rate === 48000 }, tmp, count), need);
        }
      }
      // Decoder gain (OPUS_SET_GAIN, Q8 dB): bit-exactness, the level is the point.
      for (const gain of quick ? [-1536] : [-1536, 768, -32768, 32767]) {
        for (const nn of quick ? ['10'] : ['08', '12']) {
          const bit = join(vectorDirs.rfc8251, `testvector${nn}.bit`);
          report(`gain ${gain} rfc8251/testvector${nn} 48000/2`, check({ bit, rate: 48000, ch: 2, gain, compare: false }, tmp, count), 'none');
        }
      }
    }
    console.log(`# loss section: FEC decode calls ${count.fec - before.fec}, concealment calls ${count.plc - before.plc}`);
    if (coverage) {
      const probes = await coverage.take();
      console.log('# coverage of the loss / FEC / mode-switch section (V8 block counts; * = required)');
      let missing = 0;
      for (const p of probes) {
        console.log(`${p.required ? '*' : ' '} ${String(p.count).padStart(9)}  ${p.what}  (${p.file})`);
        if (p.required && p.count === 0) missing++;
      }
      if (missing) {
        fails++;
        console.log(`FAIL coverage: ${missing} required probe(s) not reached`);
      }
    }

    // 5. Malformed SILK and hybrid packets.
    begin('malformed', 'malformed SILK and hybrid packets (seeded): return values, final range and output vs libopus');
    const pool = [];
    for (const s of all) {
      if (s.group !== 'cells' || s.rate !== 48000 || s.modes.includes('CELT')) continue;
      for (const rec of readBitstream(s.bit)) if (rec.data.length > 2) pool.push(rec.data);
    }
    for (const seed of quick ? [1] : [1, 2, 3, 4]) {
      const recs = malformedOpus(seed, quick ? 500 : 2000, pool);
      const bit = join(tmp, `malformed-${seed}.bit`);
      writeBitstream(bit, recs);
      const kinds = summarise(recs);
      for (const [rate, ch] of quick ? [[48000, 2]] : [[48000, 1], [48000, 2], [24000, 2], [16000, 2], [12000, 1], [8000, 1]]) {
        const h0 = process.memoryUsage().heapUsed;
        const t0 = Date.now();
        const r = check({ bit, rate, ch, compare: false }, tmp);
        const ms = Date.now() - t0;
        /** @type {Record<string, number>} */
        const codes = {};
        for (const c of libDecode(bit, rate, ch)) codes[c.ret < 0 ? c.ret : 'ok'] = (codes[c.ret < 0 ? c.ret : 'ok'] || 0) + 1;
        report(`malformed seed ${seed} ${rate}/${ch} (${recs.length} packets, ${kinds.malformed} unparsable, ${ms} ms, heap ${Math.round((process.memoryUsage().heapUsed - h0) / 1024)} KiB; libopus returns ${JSON.stringify(codes)})`, r, 'none');
      }
    }
  } finally {
    await coverage?.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`# sections: ${Object.entries(sections).filter(([, v]) => v.total).map(([k, v]) => `${k} ${v.pass}/${v.total}`).join(', ')}; ` +
    `for information: ${Object.entries(info).map(([k, v]) => `${k} ${v.pass}/${v.total}`).join(', ') || 'none'}`);
  console.log(`# total: ${tot.pass}/${total} pass; calls ${tot.calls}, final-range mismatches ${tot.rng}, return mismatches ${tot.ret}; ` +
    `float samples exact ${tot.exact}/${tot.samples}, max abs diff ${tot.maxAbs}; 16-bit vs libopus stored decode exact ${tot.pcmExact}/${tot.pcmTotal}`);
  process.exit(fails ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
