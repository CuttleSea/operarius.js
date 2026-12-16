// SPDX-License-Identifier: LGPL-3.0-or-later
//
// The harness's packet-framing parser (tools/opus-bitstream.mjs) against
// hand-built packets for each RFC 6716 §3 framing code and rule R1–R7.
// Needs no reference material.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePacket, parseToc } from '../tools/opus-bitstream.mjs';

const CELT_FB_20 = 31 << 3; // config 31: CELT FB 20 ms
const SILK_NB_60 = 3 << 3;

test('TOC: mode, bandwidth, frame size, channels, code', () => {
  assert.deepEqual(parseToc(0), { config: 0, mode: 'SILK', bandwidth: 'NB', frameMs: 10, stereo: false, code: 0 });
  assert.deepEqual(parseToc((13 << 3) | 4 | 1), { config: 13, mode: 'Hybrid', bandwidth: 'SWB', frameMs: 20, stereo: true, code: 1 });
  assert.deepEqual(parseToc((16 << 3) | 3), { config: 16, mode: 'CELT', bandwidth: 'NB', frameMs: 2.5, stereo: false, code: 3 });
});

test('valid framing: codes 0, 1, 2 and 3 with padding', () => {
  assert.deepEqual(parsePacket(Uint8Array.from([CELT_FB_20, 1, 2, 3])).frames, [3]);
  assert.deepEqual(parsePacket(Uint8Array.from([CELT_FB_20 | 1, 1, 2, 3, 4])).frames, [2, 2]);
  assert.deepEqual(parsePacket(Uint8Array.from([CELT_FB_20 | 2, 1, 9, 8, 7])).frames, [1, 2]);
  // code 3, CBR, 2 frames, padding 254 + 1 = 255 bytes (two length bytes)
  const p = new Uint8Array(1 + 1 + 2 + 4 + 255);
  p.set([CELT_FB_20 | 3, 0x40 | 2, 255, 1]);
  const r = parsePacket(p);
  assert.equal(r.ok, true);
  assert.deepEqual(r.frames, [2, 2]);
  assert.equal(r.padding, 255);
  // code 3, VBR, 3 frames with explicit sizes 1 and 300 (two-byte length)
  const v = new Uint8Array(1 + 1 + 1 + 2 + 1 + 300 + 5);
  v.set([CELT_FB_20 | 3, 0x80 | 3, 1, 252, 12]);
  assert.deepEqual(parsePacket(v).frames, [1, 300, 5]);
});

test('malformed framing is rejected (R1–R7)', () => {
  const bad = (/** @type {number[] | Uint8Array} */ b) => parsePacket(Uint8Array.from(b)).ok;
  assert.equal(bad([]), false); // R1
  assert.equal(bad(new Uint8Array(1277).fill(0x11, 1)), false); // R2
  assert.equal(bad([CELT_FB_20 | 1, 1, 2, 3]), false); // R3
  assert.equal(bad([CELT_FB_20 | 2, 253]), false); // R4
  assert.equal(bad([CELT_FB_20 | 3, 0]), false); // R5: M = 0
  assert.equal(bad([SILK_NB_60 | 3, 3, 0, 0, 0]), false); // R5: 180 ms
  assert.equal(bad([CELT_FB_20 | 3, 2, 1, 2, 3]), false); // R6
  assert.equal(bad([CELT_FB_20 | 3, 0x82, 50, 1]), false); // R7
});
