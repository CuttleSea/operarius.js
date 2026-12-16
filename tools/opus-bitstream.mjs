// SPDX-License-Identifier: LGPL-3.0-or-later
//
// opus-bitstream.mjs — read/write opus_demo bit-stream files and parse Opus
// packet framing (RFC 6716 §3). Test-harness helper only: it is not part of
// the library and it decodes nothing beyond the TOC and frame lengths.
//
// opus_demo bit-stream file: a sequence of records
//   uint32 BE payload length (0 = lost packet)
//   uint32 BE encoder final range (0 = unknown; opus_demo then skips its check)
//   payload bytes
//
// CLI: node tools/opus-bitstream.mjs <file.bit>...   prints a JSON summary.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** @typedef {{ data: Uint8Array, range: number }} Record */

/**
 * @param {string} path
 * @returns {Record[]}
 */
export function readBitstream(path) {
  const buf = readFileSync(path);
  /** @type {Record[]} */
  const out = [];
  let i = 0;
  while (i < buf.length) {
    if (i + 8 > buf.length) throw new Error(`${path}: truncated record header at byte ${i}`);
    const len = buf.readUInt32BE(i);
    const range = buf.readUInt32BE(i + 4);
    i += 8;
    if (i + len > buf.length) throw new Error(`${path}: truncated payload at byte ${i}`);
    out.push({ data: new Uint8Array(buf.subarray(i, i + len)), range });
    i += len;
  }
  return out;
}

/**
 * @param {string} path
 * @param {Record[]} records
 */
export function writeBitstream(path, records) {
  const parts = [];
  for (const r of records) {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(r.data.length, 0);
    h.writeUInt32BE(r.range >>> 0, 4);
    parts.push(h, Buffer.from(r.data));
  }
  writeFileSync(path, Buffer.concat(parts));
}

const SILK_BW = ['NB', 'MB', 'WB'];
const CELT_BW = ['NB', 'WB', 'SWB', 'FB'];
const SILK_MS = [10, 20, 40, 60];
const CELT_MS = [2.5, 5, 10, 20];

/**
 * Decode the TOC byte (RFC 6716 §3.1).
 * @param {number} toc
 * @returns {{ config: number, mode: 'SILK'|'Hybrid'|'CELT', bandwidth: string, frameMs: number, stereo: boolean, code: number }}
 */
export function parseToc(toc) {
  const config = toc >> 3;
  const stereo = ((toc >> 2) & 1) === 1;
  const code = toc & 3;
  if (config < 12) {
    return { config, mode: 'SILK', bandwidth: SILK_BW[config >> 2], frameMs: SILK_MS[config & 3], stereo, code };
  }
  if (config < 16) {
    return { config, mode: 'Hybrid', bandwidth: config < 14 ? 'SWB' : 'FB', frameMs: config & 1 ? 20 : 10, stereo, code };
  }
  return { config, mode: 'CELT', bandwidth: CELT_BW[(config - 16) >> 2], frameMs: CELT_MS[config & 3], stereo, code };
}

/**
 * Parse an Opus packet's framing per RFC 6716 §3.2–3.4 (rules R1–R7).
 * Never throws: a malformed packet returns { ok: false, error }.
 * @param {Uint8Array} p
 */
export function parsePacket(p) {
  if (p.length < 1) return { ok: false, error: 'R1: empty packet' };
  const toc = parseToc(p[0]);
  const fail = (/** @type {string} */ error) => ({ ok: false, error, toc });
  /** @type {number[]} */
  let frames = [];
  let padding = 0;
  let vbr = false;
  /** length of a frame size field at offset i: [value, bytesUsed] or null */
  const sizeAt = (/** @type {number} */ i) => {
    if (i >= p.length) return null;
    if (p[i] < 252) return [p[i], 1];
    if (i + 1 >= p.length) return null;
    return [p[i] + 4 * p[i + 1], 2];
  };
  const n = p.length - 1;
  switch (toc.code) {
    case 0:
      frames = [n];
      break;
    case 1:
      if (n % 2) return fail('R3: code 1 with odd payload length');
      frames = [n / 2, n / 2];
      vbr = false;
      break;
    case 2: {
      const s = sizeAt(1);
      if (!s) return fail('R4: code 2 frame length field truncated');
      const rest = n - s[1];
      if (s[0] > rest) return fail('R4: code 2 first frame longer than the packet');
      frames = [s[0], rest - s[0]];
      vbr = true;
      break;
    }
    case 3: {
      if (p.length < 2) return fail('R6/R7: code 3 without frame count byte');
      const m = p[1] & 0x3f;
      vbr = (p[1] & 0x80) !== 0;
      const hasPad = (p[1] & 0x40) !== 0;
      if (m === 0) return fail('R5: code 3 with zero frames');
      if (m * toc.frameMs > 120) return fail(`R5: code 3 duration ${m * toc.frameMs} ms > 120 ms`);
      let i = 2;
      if (hasPad) {
        for (;;) {
          if (i >= p.length) return fail('R6/R7: padding length field truncated');
          const b = p[i++];
          padding += b === 255 ? 254 : b;
          if (b !== 255) break;
        }
      }
      if (vbr) {
        for (let k = 0; k < m - 1; k++) {
          const s = sizeAt(i);
          if (!s) return fail('R7: code 3 VBR frame length field truncated');
          frames.push(s[0]);
          i += s[1];
        }
        const used = frames.reduce((a, b) => a + b, 0);
        const last = p.length - i - padding - used;
        if (last < 0) return fail('R7: code 3 VBR frames and padding exceed the packet');
        frames.push(last);
      } else {
        const body = p.length - i - padding;
        if (body < 0) return fail('R6: code 3 padding exceeds the packet');
        if (body % m) return fail('R6: code 3 CBR payload not a multiple of the frame count');
        frames = Array(m).fill(body / m);
      }
      break;
    }
  }
  if (frames.some((f) => f > 1275)) return fail('R2: frame longer than 1275 bytes');
  return { ok: true, toc, frames, padding, vbr, durationMs: frames.length * toc.frameMs };
}

/**
 * Does the packet carry SILK in-band FEC (LBRR) data? RFC 6716 §4.2.3: the
 * SILK layer opens with one VAD flag per SILK frame (1 for 10/20 ms, 2 for 40 ms,
 * 3 for 60 ms) and then the LBRR flag, all coded with probability 1/2, so they
 * are the top bits of the first frame's first byte; for stereo the side
 * channel's flags follow. CELT-only packets never carry LBRR.
 * @param {Uint8Array} p
 */
export function hasLbrr(p) {
  const pk = parsePacket(p);
  if (!pk.ok || !pk.frames || pk.toc.mode === 'CELT') return false;
  if (pk.frames[0] === 0) return false;
  const nb = pk.toc.frameMs > 20 ? pk.toc.frameMs / 20 : 1;
  const start = p.length - pk.padding - pk.frames.reduce((a, b) => a + b, 0);
  const b = p[start];
  let lbrr = (b >> (7 - nb)) & 1;
  if (pk.toc.stereo) lbrr |= (b >> (6 - 2 * nb)) & 1;
  return lbrr === 1;
}

/**
 * Summarise a bit-stream: packet count, lost packets, TOC cells, codes, padding.
 * @param {Record[]} records
 */
export function summarise(records) {
  /** @type {Record<string, number>} */
  const cells = {};
  /** @type {Record<string, number>} */
  const codes = {};
  /** @type {Record<string, number>} */
  const durations = {};
  let lost = 0, malformed = 0, padded = 0, lbrr = 0;
  for (const r of records) {
    if (r.data.length === 0) { lost++; continue; }
    const pk = parsePacket(r.data);
    if (!pk.ok || !pk.frames) { malformed++; continue; }
    if (hasLbrr(r.data)) lbrr++;
    const t = pk.toc;
    const key = `${t.mode}/${t.bandwidth}/${t.frameMs}/${t.stereo ? 'stereo' : 'mono'}`;
    cells[key] = (cells[key] || 0) + 1;
    codes[t.code] = (codes[t.code] || 0) + 1;
    durations[pk.durationMs] = (durations[pk.durationMs] || 0) + 1;
    if (pk.padding > 0) padded++;
  }
  return { packets: records.length, lost, malformed, padded, lbrr, cells, codes, durations };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const f of process.argv.slice(2)) {
    console.log(JSON.stringify({ file: f, ...summarise(readBitstream(f)) }));
  }
}
