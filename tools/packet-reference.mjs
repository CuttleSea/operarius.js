// SPDX-License-Identifier: LGPL-3.0-or-later
//
// packet-reference.mjs — compare packet.js with libopus's packet layer.
// Test-harness helper only: it is not part of the library.
//
// For every packet of an opus_demo bit-stream, the libopus driver
// ($OPERARIUS_REF/drivers/pktdrv) and this file write the same record:
// opus_packet_parse_impl (normal and self-delimited: frame count or error,
// TOC, offsets, padding, frame sizes), opus_packet_get_nb_frames,
// get_nb_samples, get_samples_per_frame, get_bandwidth, get_nb_channels, then
// the repacketizer: cat, out, out with a buffer one byte short, a bad range,
// out_range for every frame (split), and cat + out of the split frames (join
// back); then joins of consecutive packets in groups of 2, 3, 4 and 6. The two
// records must be byte-identical.
//
// CLI: node tools/packet-reference.mjs [file.bit | dir]...
//      default: every .bit under $OPERARIUS_REF/streams and $OPERARIUS_REF/vectors,
//      plus a seeded set of random packets.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ParsedPacket, Repacketizer, getBandwidth, getNbChannels, getNbFrames, getNbSamples, getSamplesPerFrame, parseImpl,
} from '../packet.js';
import { readBitstream, writeBitstream } from './opus-bitstream.mjs';
import { prng } from './ec-reference.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const refDir = resolve(process.env.OPERARIUS_REF ?? join(repo, 'reference'));
export const pktDriver = join(refDir, 'drivers', 'pktdrv');
export const havePktDriver = existsSync(pktDriver);

const BIG = 1 << 17;
const SPLIT_MAX = 1280 + 8; // sizeof split[i] in pktdrv

class Writer {
  constructor() {
    this.buf = Buffer.alloc(1 << 20);
    this.p = 0;
  }
  /** @param {number} n */
  room(n) {
    if (this.p + n <= this.buf.length) return;
    const b = Buffer.alloc(Math.max(this.buf.length * 2, this.p + n));
    this.buf.copy(b, 0, 0, this.p);
    this.buf = b;
  }
  /** @param {number} v */
  w(v) {
    this.room(4);
    this.buf.writeUInt32LE(v >>> 0, this.p);
    this.p += 4;
  }
  /** @param {Uint8Array} b @param {number} n */
  bytes(b, n) {
    this.w(n);
    const padded = Math.ceil(Math.max(n, 0) / 4) * 4;
    this.room(padded);
    if (n > 0) this.buf.set(b.subarray(0, n), this.p);
    this.buf.fill(0, this.p + Math.max(n, 0), this.p + padded);
    this.p += padded;
  }
  /** @param {number} ret @param {Uint8Array} b */
  out(ret, b) {
    this.w(ret);
    if (ret > 0) this.bytes(b, ret);
  }
  result() {
    return this.buf.subarray(0, this.p);
  }
}

/**
 * @param {Writer} o
 * @param {Uint8Array} p
 * @param {boolean} sd
 */
function parseRecord(o, p, sd) {
  const pp = new ParsedPacket();
  const ret = parseImpl(p, p.length, sd, pp);
  o.w(ret);
  if (ret > 0) {
    o.w(pp.toc); o.w(pp.payloadOffset); o.w(pp.packetOffset); o.w(pp.paddingOffset); o.w(pp.paddingLen);
    for (let i = 0; i < ret; i++) { o.w(pp.sizes[i]); o.w(pp.frames[i]); }
  }
}

/**
 * The JS side of pktdrv's record for a list of packets.
 * @param {Uint8Array[]} packets
 */
export function jsRecord(packets) {
  const o = new Writer();
  const out = new Uint8Array(BIG);
  const out2 = new Uint8Array(BIG);
  const splitBufs = Array.from({ length: 48 }, () => new Uint8Array(SPLIT_MAX));
  const rp = new Repacketizer();
  const rp2 = new Repacketizer();
  o.w(packets.length);
  for (const p of packets) {
    const n = p.length;
    parseRecord(o, p, false);
    parseRecord(o, p, true);
    o.w(getNbFrames(p, n));
    o.w(getNbSamples(p, n, 48000));
    if (n >= 1) {
      o.w(getSamplesPerFrame(p, 48000));
      o.w(getSamplesPerFrame(p, 8000));
      o.w(getBandwidth(p));
      o.w(getNbChannels(p));
    }
    rp.init();
    const r = rp.cat(p, n);
    o.w(r);
    if (r === 0) {
      const nb = rp.getNbFrames();
      o.w(nb);
      const full = rp.out(out, BIG);
      o.out(full, out);
      if (full > 0) o.w(rp.out(out2, full - 1));
      o.w(rp.outRange(0, nb + 1, out2, BIG));
      const sl = [];
      for (let i = 0; i < nb; i++) {
        sl[i] = rp.outRange(i, i + 1, splitBufs[i], SPLIT_MAX);
        o.out(sl[i], splitBufs[i]);
      }
      rp2.init();
      for (let i = 0; i < nb; i++) if (sl[i] > 0) o.w(rp2.cat(splitBufs[i], sl[i]));
      if (rp2.getNbFrames() > 0) o.out(rp2.out(out2, BIG), out2);
    }
  }
  const G = [2, 3, 4, 6];
  for (let k = 0, g = 0; k < packets.length; g++) {
    const end = Math.min(packets.length, k + G[g % 4]);
    rp.init();
    for (; k < end; k++) o.w(rp.cat(packets[k], packets[k].length));
    const nb = rp.getNbFrames();
    o.w(nb);
    if (nb > 0) {
      o.out(rp.out(out, BIG), out);
      if (nb > 1) o.out(rp.outRange(1, nb, out, BIG), out);
    }
  }
  return o.result();
}

/**
 * Compare one bit-stream file. Returns packet counts and the byte offset of
 * the first difference (-1 if none).
 * @param {string} file
 */
export function compareFile(file) {
  const packets = readBitstream(file).map((r) => r.data);
  const lib = spawnSync(pktDriver, [file], { maxBuffer: 1 << 30 });
  if (lib.status !== 0) throw new Error(`pktdrv failed on ${file}: ${lib.stderr}`);
  const js = jsRecord(packets);
  let diff = -1;
  if (Buffer.compare(js, lib.stdout) !== 0) {
    const n = Math.min(js.length, lib.stdout.length);
    diff = n;
    for (let i = 0; i < n; i++) if (js[i] !== lib.stdout[i]) { diff = i; break; }
  }
  const pp = new ParsedPacket();
  let valid = 0, invalid = 0, frames = 0, padded = 0;
  const codes = [0, 0, 0, 0];
  for (const p of packets) {
    const r = parseImpl(p, p.length, false, pp);
    if (r > 0) { valid++; frames += r; codes[p[0] & 3]++; if (pp.paddingLen > 0) padded++; } else invalid++;
  }
  return { file, packets: packets.length, valid, invalid, frames, padded, codes, bytes: js.length, diff };
}

/**
 * Random packets: random TOCs and framing, valid and not, with padding that
 * is random bytes or a random sequence of extension tokens. Consecutive
 * packets usually share a TOC so that joins succeed.
 * @param {number} count
 * @param {number} seed
 */
export function randomPackets(count, seed) {
  const r = prng(seed);
  const bytes = (/** @type {number} */ n) => Array.from({ length: n }, () => r.int(0, 255));
  const size = (/** @type {number} */ n) => (n < 252 ? [n] : [252 + (n & 3), (n - 252 - (n & 3)) >> 2]);
  const padding = () => {
    if (r.next() < 0.3) return Array(r.int(0, 40)).fill(0);
    if (r.next() < 0.4) return bytes(r.int(0, 60));
    // extension tokens
    const out = [];
    const n = r.int(1, 8);
    for (let i = 0; i < n; i++) {
      const k = r.next();
      if (k < 0.15) out.push(0x02); // next frame
      else if (k < 0.25) out.push(0x03, r.int(0, 4)); // frame increment
      else if (k < 0.35) out.push(0x04 + r.int(0, 1)); // repeat
      else if (k < 0.4) out.push(0x01); // padding byte
      else if (k < 0.75) { const id = r.int(3, 31); const L = r.int(0, 1); out.push((id << 1) | L, ...bytes(L)); }
      else {
        const id = r.int(32, 127);
        const len = r.next() < 0.1 ? r.int(255, 600) : r.int(0, 20);
        if (r.next() < 0.3 && i === n - 1) out.push(id << 1, ...bytes(len)); // L = 0: to the end
        else {
          const lace = [];
          let m = len;
          while (m >= 255) { lace.push(255); m -= 255; }
          lace.push(m);
          out.push((id << 1) | 1, ...lace, ...bytes(len));
        }
      }
    }
    return out;
  };
  /** @type {Uint8Array[]} */
  const out = [];
  let toc = r.int(0, 255);
  for (let i = 0; i < count; i++) {
    if (r.next() < 0.15) toc = r.int(0, 255);
    const t = toc & 0xfc;
    const u = r.next();
    let p;
    if (u < 0.03) p = r.next() < 0.3 ? [] : bytes(r.int(1, 6)); // tiny / random
    else if (u < 0.13) p = [t | 0, ...bytes(r.next() < 0.05 ? r.int(1270, 1280) : r.int(0, 80))];
    else if (u < 0.23) { const n = r.next() < 0.1 ? r.int(1270, 1280) : r.int(0, 60); p = [t | 1, ...bytes(n), ...bytes(r.next() < 0.1 ? 1 : n)]; }
    else if (u < 0.35) {
      const a = r.next() < 0.1 ? r.int(250, 1280) : r.int(0, 60);
      const b = r.int(0, 60);
      p = [t | 2, ...size(a), ...bytes(r.next() < 0.1 ? r.int(0, a + b) : a + b)];
    } else {
      const m = r.next() < 0.05 ? r.int(0, 63) : r.int(1, 12);
      const vbr = r.next() < 0.5;
      const pad = r.next() < 0.6 ? padding() : null;
      const lens = Array.from({ length: m }, () => (r.next() < 0.05 ? r.int(250, 400) : r.int(0, 30)));
      if (!vbr) lens.fill(lens[0] ?? 0);
      const head = [t | 3, (vbr ? 0x80 : 0) | (pad ? 0x40 : 0) | m];
      if (pad) {
        let n = pad.length;
        while (n >= 255) { head.push(255); n -= 254; }
        head.push(n);
      }
      if (vbr) for (let k = 0; k < m - 1; k++) head.push(...size(lens[k]));
      p = [...head, ...lens.flatMap((n) => bytes(n)), ...(pad ?? [])];
      if (r.next() < 0.1) p = p.slice(0, r.int(1, p.length)); // truncated
    }
    out.push(Uint8Array.from(p));
  }
  return out;
}

/** Every .bit file under the reference streams and vectors. */
export function referenceFiles() {
  /** @type {string[]} */
  const files = [];
  const walk = (/** @type {string} */ d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d).sort()) {
      const f = join(d, e);
      if (statSync(f).isDirectory()) walk(f);
      else if (e.endsWith('.bit')) files.push(f);
    }
  };
  walk(join(refDir, 'streams'));
  walk(join(refDir, 'vectors', 'rfc8251.dir'));
  walk(join(refDir, 'vectors', 'rfc6716.dir'));
  return files;
}

/**
 * Compare random packets, written to a temporary bit-stream.
 * @param {number} count
 * @param {number} seed
 */
export function compareRandom(count, seed) {
  const dir = mkdtempSync(join(tmpdir(), 'operarius-pkt-'));
  try {
    const f = join(dir, `random-${seed}.bit`);
    writeBitstream(f, randomPackets(count, seed).map((data) => ({ data, range: 0 })));
    return compareFile(f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!havePktDriver) {
    console.error(`no ${pktDriver}`);
    process.exit(2);
  }
  const args = process.argv.slice(2);
  const results = [];
  if (args.length) {
    for (const a of args) {
      if (statSync(a).isDirectory()) for (const f of readdirSync(a).filter((e) => e.endsWith('.bit'))) results.push(compareFile(join(a, f)));
      else results.push(compareFile(a));
    }
  } else {
    for (const f of referenceFiles()) results.push(compareFile(f));
    for (let seed = 1; seed <= 20; seed++) results.push(compareRandom(10000, seed));
  }
  const bad = results.filter((x) => x.diff >= 0);
  const sum = (/** @type {'packets'|'valid'|'invalid'|'frames'|'padded'|'bytes'} */ k) => results.reduce((a, x) => a + x[k], 0);
  console.log(JSON.stringify({
    files: results.length, packets: sum('packets'), valid: sum('valid'), invalid: sum('invalid'), frames: sum('frames'),
    padded: sum('padded'), recordBytes: sum('bytes'), mismatchedFiles: bad.length, firstMismatches: bad.slice(0, 10).map((x) => `${x.file} @${x.diff}`),
  }, null, 1));
  process.exit(bad.length ? 1 : 0);
}
