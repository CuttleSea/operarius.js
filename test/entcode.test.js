// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Range coder (core/) tests. The fixture test and the unit tests always run;
// the libopus comparison needs the reference drivers
// ($OPERARIUS_REF/drivers/ecdrv) and skips without them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { EcEnc } from '../core/entenc.js';
import { EcDec } from '../core/entdec.js';
import { laplaceDecode, laplaceDecodeP0, laplaceEncode, laplaceEncodeP0 } from '../core/laplace.js';
import { compareOutput, compareRandom, ecDriver, haveEcDriver, prepare, scriptFromJson } from '../tools/ec-reference.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/entcode.json', import.meta.url), 'utf8'));

test('fixture: state after every symbol and final bytes match libopus', () => {
  const scripts = fixture.scripts.map(scriptFromJson);
  const raw = gunzipSync(Buffer.from(fixture.libopus, 'base64'));
  const st = compareOutput(scripts, prepare(scripts), new Uint8Array(raw));
  assert.deepEqual(st.mismatches, []);
  assert.equal(st.scripts, 65);
  assert.ok(st.fuzz >= 8 && st.bufferFull >= 8, JSON.stringify(st));
  assert.ok(st.valueChecks > 250, `${st.valueChecks} value checks`);
});

test('a fresh coder has used 1 bit (8 eighths)', () => {
  const e = new EcEnc(new Uint8Array(4));
  assert.equal(e.tell(), 1);
  assert.equal(e.tellFrac(), 8);
  const d = new EcDec(new Uint8Array(4));
  assert.equal(d.tell(), 1);
  assert.equal(d.tellFrac(), 8);
});

test('round trip of every symbol kind, with tell() in step', () => {
  const buf = new Uint8Array(64);
  const e = new EcEnc(buf);
  const icdf = Uint8Array.of(200, 100, 30, 0);
  const icdf16 = Uint16Array.of(60000, 1000, 0);
  const tells = [];
  e.encode(3, 5, 10); tells.push(e.tellFrac());
  e.encodeBin(100, 300, 9); tells.push(e.tellFrac());
  e.bitLogp(1, 4); tells.push(e.tellFrac());
  e.icdf(2, icdf, 8); tells.push(e.tellFrac());
  e.icdf16(1, icdf16, 16); tells.push(e.tellFrac());
  e.uint(123456789, 4000000000); tells.push(e.tellFrac());
  e.bits(0x1abcde, 21); tells.push(e.tellFrac());
  assert.equal(laplaceEncode(e, -9, 72 << 7, 127 << 6), -9); tells.push(e.tellFrac());
  laplaceEncodeP0(e, 11, 20000, 25000); tells.push(e.tellFrac());
  e.done();
  assert.equal(e.error, 0);
  const d = new EcDec(buf);
  const s = d.decode(10);
  assert.ok(s >= 3 && s < 5);
  d.update(3, 5, 10); assert.equal(d.tellFrac(), tells[0]);
  const b = d.decodeBin(9);
  assert.ok(b >= 100 && b < 300);
  d.update(100, 300, 512); assert.equal(d.tellFrac(), tells[1]);
  assert.equal(d.bitLogp(4), 1); assert.equal(d.tellFrac(), tells[2]);
  assert.equal(d.icdf(icdf, 8), 2); assert.equal(d.tellFrac(), tells[3]);
  assert.equal(d.icdf16(icdf16, 16), 1); assert.equal(d.tellFrac(), tells[4]);
  assert.equal(d.uint(4000000000), 123456789); assert.equal(d.tellFrac(), tells[5]);
  assert.equal(d.bits(21), 0x1abcde); assert.equal(d.tellFrac(), tells[6]);
  assert.equal(laplaceDecode(d, 72 << 7, 127 << 6), -9); assert.equal(d.tellFrac(), tells[7]);
  assert.equal(laplaceDecodeP0(d, 20000, 25000), 11); assert.equal(d.tellFrac(), tells[8]);
  assert.equal(d.error, 0);
  assert.equal(d.rng, e.rng, 'final range');
});

test('Laplace: a value beyond the representable range is clamped', () => {
  const e = new EcEnc(new Uint8Array(16));
  const v = laplaceEncode(e, 100000, 32000, 100);
  assert.ok(v > 0 && v < 100000, `${v}`);
  e.done();
  assert.equal(laplaceDecode(new EcDec(e.buf), 32000, 100), v);
});

test('a full buffer sets error', () => {
  const e = new EcEnc(new Uint8Array(2));
  for (let i = 0; i < 8; i++) e.uint(0xabcdef, 0xffffff);
  e.done();
  assert.notEqual(e.error, 0);
});

test('libopus: 3000 random scripts, state per symbol and bytes, both directions', { skip: haveEcDriver ? false : `no ${ecDriver}` }, () => {
  const res = compareRandom(3000, 0x5eed);
  assert.deepEqual(res.mismatches.slice(0, 5), []);
  assert.equal(res.scripts, 3000);
  assert.ok(res.fuzz > 0 && res.bufferFull > 0);
});
