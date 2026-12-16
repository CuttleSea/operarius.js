// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Packet layer (packet.js) tests. The fixture test and the unit tests always
// run; the libopus comparison needs the reference driver
// ($OPERARIUS_REF/drivers/pktdrv) and the Stage 0 streams, and skips without them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import * as P from '../packet.js';
import { compareFile, compareRandom, havePktDriver, jsRecord, pktDriver, referenceFiles } from '../tools/packet-reference.mjs';

const CELT_FB_20 = 31 << 3;
const SILK_NB_60 = 3 << 3;
const hex = (/** @type {string} */ h) => Uint8Array.from(Buffer.from(h, 'hex'));

test('TOC: every configuration (RFC 6716 table 2)', () => {
  const ms = [];
  for (let c = 0; c < 32; c++) {
    const t = P.parseToc((c << 3) | 4 | 2);
    assert.equal(t.config, c);
    assert.equal(t.stereo, true);
    assert.equal(t.code, 2);
    ms.push(`${t.mode - 1000}/${t.bandwidth - 1100}/${t.frameSize}`);
  }
  assert.deepEqual(ms, [
    '0/1/480', '0/1/960', '0/1/1920', '0/1/2880', '0/2/480', '0/2/960', '0/2/1920', '0/2/2880',
    '0/3/480', '0/3/960', '0/3/1920', '0/3/2880', '1/4/480', '1/4/960', '1/5/480', '1/5/960',
    '2/1/120', '2/1/240', '2/1/480', '2/1/960', '2/3/120', '2/3/240', '2/3/480', '2/3/960',
    '2/4/120', '2/4/240', '2/4/480', '2/4/960', '2/5/120', '2/5/240', '2/5/480', '2/5/960',
  ]);
});

test('framing codes 0–3, CBR, VBR and padding', () => {
  const pp = new P.ParsedPacket();
  assert.equal(P.parse(Uint8Array.of(CELT_FB_20, 1, 2, 3), pp), 1);
  assert.deepEqual([...pp.sizes.subarray(0, 1)], [3]);
  assert.equal(P.parse(Uint8Array.of(CELT_FB_20 | 1, 1, 2, 3, 4), pp), 2);
  assert.deepEqual([...pp.sizes.subarray(0, 2)], [2, 2]);
  assert.equal(P.parse(Uint8Array.of(CELT_FB_20 | 2, 1, 9, 8, 7), pp), 2);
  assert.deepEqual([...pp.sizes.subarray(0, 2)], [1, 2]);
  // code 3 CBR, 2 frames, 254 + 1 = 255 bytes of padding
  const p = new Uint8Array(1 + 1 + 2 + 4 + 255);
  p.set([CELT_FB_20 | 3, 0x40 | 2, 255, 1]);
  assert.equal(P.parse(p, pp), 2);
  assert.deepEqual([...pp.sizes.subarray(0, 2)], [2, 2]);
  assert.equal(pp.paddingLen, 255);
  assert.equal(pp.payloadOffset, 4);
  assert.equal(pp.paddingOffset, 8);
  assert.equal(pp.packetOffset, p.length);
  // code 3 VBR, 3 frames of 1, 300 (two-byte length) and 5
  const v = new Uint8Array(1 + 1 + 1 + 2 + 1 + 300 + 5);
  v.set([CELT_FB_20 | 3, 0x80 | 3, 1, 252, 12]);
  assert.equal(P.parse(v, pp), 3);
  assert.deepEqual([...pp.sizes.subarray(0, 3)], [1, 300, 5]);
  assert.equal(P.getNbFrames(v), 3);
  assert.equal(P.getNbSamples(v, v.length, 48000), 2880);
});

test('malformed packets are rejected as libopus rejects them (R1–R7)', () => {
  const bad = (/** @type {number[] | Uint8Array} */ b) => P.parse(Uint8Array.from(b));
  const I = P.OPUS_INVALID_PACKET;
  assert.equal(bad([]), I); // R1
  assert.equal(bad(new Uint8Array(1277).fill(0x11, 1)), I); // R2: 1276-byte frame
  assert.equal(bad([CELT_FB_20 | 1, 1, 2, 3]), I); // R3
  assert.equal(bad([CELT_FB_20 | 2, 253]), I); // R4
  assert.equal(bad([CELT_FB_20 | 2, 200, 1]), I); // R4
  assert.equal(bad([CELT_FB_20 | 3, 0]), I); // R5: M = 0
  assert.equal(bad([SILK_NB_60 | 3, 3, 0, 0, 0]), I); // R5: 180 ms
  assert.equal(bad([CELT_FB_20 | 3, 2, 1, 2, 3]), I); // R6
  assert.equal(bad([CELT_FB_20 | 3, 0x41, 255]), I); // R6: padding length truncated
  assert.equal(bad([CELT_FB_20 | 3, 0x82, 50, 1]), I); // R7
  assert.equal(bad([CELT_FB_20 | 3]), I);
  assert.equal(P.parseImpl(Uint8Array.of(0), -1, false, new P.ParsedPacket()), P.OPUS_BAD_ARG);
  assert.equal(P.getNbFrames(new Uint8Array(0)), P.OPUS_BAD_ARG);
});

test('split and join: frames out and back in', () => {
  const v = hex('fb83' + '01' + '03' + 'aa' + 'bbbbbb' + 'cc');
  const parts = /** @type {Uint8Array[]} */ (P.split(v));
  assert.deepEqual(parts.map((p) => Buffer.from(p).toString('hex')), ['f8aa', 'f8bbbbbb', 'f8cc']);
  assert.deepEqual(P.join(parts), v);
  assert.deepEqual(P.join([hex('f8aa'), hex('f8bb')]), hex('f9aabb')); // code 1
  assert.equal(P.join([hex('f8aa'), hex('f0bb')]), P.OPUS_INVALID_PACKET); // TOC mismatch
  assert.equal(P.join([hex('fbb0' + '00'.repeat(48)), hex('f8bb')]), P.OPUS_INVALID_PACKET); // > 120 ms
});

test('fixture: parse, helpers, split and join match libopus record for record', () => {
  const f = JSON.parse(readFileSync(new URL('./fixtures/packets.json', import.meta.url), 'utf8'));
  const packets = f.packets.map(hex);
  const lib = gunzipSync(Buffer.from(f.libopus, 'base64'));
  const js = jsRecord(packets);
  assert.equal(Buffer.compare(js, lib), 0);
  // the fixture covers what it should
  const pp = new P.ParsedPacket();
  let invalid = 0, withExt = 0;
  const codes = [0, 0, 0, 0];
  for (const p of packets) {
    const n = P.parse(p, pp);
    if (n < 0) { invalid++; continue; }
    codes[p[0] & 3]++;
    if (P.extensionsCount(p.subarray(pp.paddingOffset), pp.paddingLen, n) > 0) withExt++;
  }
  assert.ok(invalid > 10 && withExt > 10 && codes.every((c) => c > 5), JSON.stringify({ invalid, withExt, codes }));
});

test('libopus: every reference stream and test vector, packet by packet', { skip: havePktDriver ? false : `no ${pktDriver}` }, () => {
  const files = referenceFiles();
  assert.ok(files.length > 0, 'no reference streams');
  const bad = files.map(compareFile).filter((r) => r.diff >= 0).map((r) => `${r.file} @${r.diff}`);
  assert.deepEqual(bad, []);
});

test('libopus: random packets with padding and extensions', { skip: havePktDriver ? false : `no ${pktDriver}` }, () => {
  for (const seed of [11, 12]) assert.equal(compareRandom(5000, seed).diff, -1);
});
