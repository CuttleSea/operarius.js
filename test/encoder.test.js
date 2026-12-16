// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Encoder tests (Stage 4: CELT-only). The API, hostile-input and fixture
// checks run everywhere (decoder.js decodes the packets); the checks against
// libopus need the reference built by tools/fetch-reference.sh
// ($OPERARIUS_REF, default ./reference) and SKIP when it is absent. The full
// gate is `node tools/encoder-reference.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpusEncoder } from '../encoder.js';
import { OpusDecoder } from '../decoder.js';
import {
  FIXTURE_SECONDS, GENERATED, HOSTILE, decodeCheck, generate, hashRecs, haveEncDriver, hostile, jsEncode,
  libEncode, sameRecs, toChannels, withSse2,
} from '../tools/encoder-reference.mjs';

const NO_REF = 'no libopus reference — run tools/fetch-reference.sh';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/encoder.json', import.meta.url), 'utf8'));

/**
 * Decode packets with decoder.js: every packet gives fs samples per channel,
 * finite, with the encoder's final range.
 * @param {{ data: Uint8Array, range: number }[]} recs
 * @param {number} ch
 * @param {number} fs
 */
function decodeAll(recs, ch, fs) {
  const dec = new OpusDecoder(48000, ch);
  const out = new Float32Array(5760 * 2);
  for (let k = 0; k < recs.length; k++) {
    const r = recs[k];
    assert.ok(r.data.length >= 1 && r.data.length <= 1276, `packet ${k}: ${r.data.length} bytes`);
    assert.equal(dec.decodeFloat(r.data, r.data.length, out, 5760, 0), fs, `packet ${k}: sample count`);
    assert.equal(dec.finalRange >>> 0, r.range >>> 0, `packet ${k}: final range`);
    for (let i = 0; i < fs * ch; i++) assert.ok(Number.isFinite(out[i]), `packet ${k}: finite output`);
  }
}

test('options are checked', () => {
  for (const opts of [null, 5, 'x']) assert.throws(() => new OpusEncoder(/** @type {any} */ (opts)), TypeError);
  for (const channels of [0, 3, -1, 1.5, NaN, '2', 255]) assert.throws(() => new OpusEncoder({ channels: /** @type {any} */ (channels) }), RangeError, `channels ${channels}`);
  for (const frameMs of [0, 1, 2, 40, 60, 120, NaN, Infinity, '20', 2.49]) assert.throws(() => new OpusEncoder({ frameMs: /** @type {any} */ (frameMs), mode: 'celt' }), RangeError, `frameMs ${frameMs}`);
  for (const vbr of [0, 1, 'yes', null, 'cvbr']) assert.throws(() => new OpusEncoder({ vbr: /** @type {any} */ (vbr) }), TypeError, `vbr ${vbr}`);
  for (const bitrate of [NaN, Infinity, -Infinity, 1.5, '64000', {}, null, 1e-3]) assert.throws(() => new OpusEncoder({ bitrate: /** @type {any} */ (bitrate) }), TypeError, `bitrate ${String(bitrate)}`);
  for (const bitrate of [0, -1, -64000]) assert.throws(() => new OpusEncoder({ bitrate }), RangeError, `bitrate ${bitrate}`);
  const enc = new OpusEncoder({ channels: 1, mode: 'celt' });
  assert.throws(() => enc.setBitrate(/** @type {any} */ (NaN)), TypeError);
  assert.throws(() => enc.setBitrate(0), RangeError);
  assert.equal(enc.lookahead, 120);
  assert.equal(enc.frameSize, 960);
});

test('bitrates are clamped to [500, 750000 x channels] as libopus does', () => {
  const pcm = toChannels(generate('chord', 0.2), 2);
  const a = jsEncode(pcm, 2, 960, 1, 'vbr');
  assert.deepEqual(a, jsEncode(pcm, 2, 960, 500, 'vbr'));
  assert.deepEqual(jsEncode(pcm, 2, 960, 2 ** 52, 'vbr'), jsEncode(pcm, 2, 960, 1500000, 'vbr'));
  // bitrates too low for a frame give one-byte (TOC-only) packets
  for (const r of a) assert.equal(r.data.length, 1);
});

test('input is checked, and a rejected call leaves the encoder usable', () => {
  const enc = new OpusEncoder({ channels: 2, frameMs: 2.5, mode: 'celt' });
  const ok = [new Float32Array(120), new Float32Array(120)];
  const bad = [
    undefined, null, 5, ok[0], [ok[0]], [ok[0], ok[0], ok[0]], [new Float64Array(120), ok[1]],
    [ok[0], new Float32Array(119)], [ok[0], new Float32Array(121)], [ok[0], [0, 0]], { length: 2, 0: ok[0], 1: ok[1] },
  ];
  for (const b of bad) assert.throws(() => enc.encode(/** @type {any} */ (b)), /must/);
  assert.throws(() => enc.encodeInto(ok, new Uint8Array(1275)), TypeError);
  assert.throws(() => enc.encodeInto(ok, /** @type {any} */ (new Array(1276))), TypeError);
  const p = enc.encode(ok);
  assert.ok(p.length >= 1);
  const out = new Uint8Array(2000);
  assert.ok(enc.encodeInto(ok, out) >= 1);
});

test('CBR packets have the exact size; TOC is CELT fullband, code 0 or 3', () => {
  for (const [ch, fs, br, size] of [[1, 960, 64000, 160], [2, 120, 128000, 40], [2, 480, 96000, 120], [1, 240, 6000, 4]]) {
    const recs = jsEncode(toChannels(generate('noise', 0.2), ch), ch, fs, br, 'cbr');
    const config = 16 + 12 + [120, 240, 480, 960].indexOf(fs);
    for (const r of recs) {
      assert.equal(r.data.length, size, `${ch} ch ${fs} ${br}`);
      assert.equal(r.data[0] >> 3, config);
      assert.equal((r.data[0] >> 2) & 1, ch - 1);
    }
  }
});

test('every frame size, channel count and VBR mode decodes (decoder.js), with the encoder\'s final range', () => {
  for (const ch of [1, 2]) {
    for (const fs of [120, 240, 480, 960]) {
      for (const mode of /** @type {const} */ (['cbr', 'vbr', 'cvbr'])) {
        for (const br of [6000, 64000, 510000]) {
          decodeAll(jsEncode(toChannels(generate(GENERATED[(ch + fs + br) % GENERATED.length], 0.1), ch), ch, fs, br, mode), ch, fs);
        }
      }
    }
  }
});

test('hostile samples (NaN, infinities, huge, denormal, DC, square) encode and decode, in bounded time', () => {
  for (const h of HOSTILE) {
    for (const [ch, fs, br, mode] of /** @type {const} */ ([[2, 960, 64000, 'cvbr'], [1, 120, 510000, 'vbr']])) {
      const stats = { maxFrameMs: 0 };
      const recs = jsEncode(toChannels(hostile(h, 0.25), ch), ch, fs, br, mode, stats);
      decodeAll(recs, ch, fs);
      assert.ok(stats.maxFrameMs < 1000, `${h}: ${stats.maxFrameMs} ms for one frame`);
    }
  }
});

test('reset() starts the stream again', () => {
  const enc = new OpusEncoder({ channels: 2, bitrate: 96000, mode: 'celt' });
  const pcm = [new Float32Array(960), new Float32Array(960)];
  const g = generate('chord', 0.1);
  for (let i = 0; i < 960; i++) {
    pcm[0][i] = g[2 * i];
    pcm[1][i] = g[2 * i + 1];
  }
  const a = [enc.encode(pcm), enc.encode(pcm)];
  enc.reset();
  assert.deepEqual([enc.encode(pcm), enc.encode(pcm)], a);
});

test('packets match the fixture (shipped encoder, checked against libopus when written)', () => {
  assert.equal(fixture.seconds, FIXTURE_SECONDS);
  assert.ok(fixture.encodes.length >= 6);
  for (const e of fixture.encodes) {
    const recs = jsEncode(toChannels(generate(e.signal, FIXTURE_SECONDS), e.channels), e.channels, e.frameSize, e.bitrate, e.mode);
    assert.equal(recs.length, e.packets, e.signal);
    assert.equal(recs.reduce((a, r) => a + r.data.length, 0), e.bytes, e.signal);
    assert.equal(hashRecs(recs), e.sha256, e.signal);
  }
});

test('libopus decodes the packets; decoder.js decodes them bit-exactly; byte-identical to libopus with the SSE2 search (subset; the full gate is tools/encoder-reference.mjs)', { skip: haveEncDriver ? false : NO_REF }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-enc-test-'));
  try {
    const f32 = join(tmp, 'in.f32');
    let k = 0;
    for (const ch of [1, 2]) {
      for (const fs of [120, 240, 480, 960]) {
        for (const mode of /** @type {const} */ (['cbr', 'vbr', 'cvbr'])) {
          const br = [6000, 32000, 96000, 510000][k % 4];
          const pcm = toChannels(generate(GENERATED[k++ % GENERATED.length], 0.3), ch);
          writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
          const tag = `${ch} ch ${fs} ${mode} ${br}`;
          const d = decodeCheck(jsEncode(pcm, ch, fs, br, mode), ch, fs, tmp);
          assert.equal(d.errors, 0, `${tag}: ${d.first}`);
          assert.equal(d.rangeMismatch, 0, `${tag}: ${d.first}`);
          assert.ok(d.identical, `${tag}: ${d.first}`);
          const s = sameRecs(withSse2(() => jsEncode(pcm, ch, fs, br, mode)), libEncode(f32, ch, fs, br, mode));
          assert.equal(s.same, s.total, `${tag}: ${s.first}`);
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
