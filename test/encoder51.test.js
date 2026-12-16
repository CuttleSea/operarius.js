// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Stage 5.1 tests: the SILK, hybrid and CELT encoder of the modes 'auto',
// 'silk' and 'hybrid', and the live Ogg reader. The API, hostile-input,
// fixture and live-reading checks run everywhere (decoder.js decodes the
// packets; the strict reader is the live reader's yardstick on clean
// streams); the checks against libopus and opusfile need the reference
// built by tools/fetch-reference.sh ($OPERARIUS_REF, default ./reference)
// and SKIP when it is absent. The full gate is
// `node tools/encoder51-reference.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpusEncoder } from '../encoder.js';
import { OpusDecoder } from '../decoder.js';
import { OggOpus, OggOpusLiveReader } from '../ogg.js';
import { GENERATED, HOSTILE, decodeCheck, generate, hashRecs, hostile, sameRecs, toChannels, withSse2 } from '../tools/encoder-reference.mjs';
import {
  FIXTURE_SECONDS, damaged, haveEnc51Driver, haveLiveDriver, jsEncode51, jsLive, libEncode51, liveFile, liveHostile, opusfileLive, tocKind,
} from '../tools/encoder51-reference.mjs';

const NO_REF = 'no libopus reference — run tools/fetch-reference.sh';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/encoder51.json', import.meta.url), 'utf8'));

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
    assert.ok(r.data.length >= 1 && r.data.length <= 3828, `packet ${k}: ${r.data.length} bytes`);
    assert.equal(dec.decodeFloat(r.data, r.data.length, out, 5760, 0), fs, `packet ${k}: sample count`);
    assert.equal(dec.finalRange >>> 0, r.range >>> 0, `packet ${k}: final range`);
    for (let i = 0; i < fs * ch; i++) assert.ok(Number.isFinite(out[i]), `packet ${k}: finite output`);
  }
}

/** @param {{ data: Uint8Array }[]} recs */
const kinds = (recs) => new Set(recs.map((r) => tocKind(r.data[0]).split(' ')[0]));

test('mode option: checked; 40 and 60 ms outside "celt"; lookahead; setMode', () => {
  for (const mode of ['', 'CELT', 'speech', 1, null]) assert.throws(() => new OpusEncoder({ mode: /** @type {any} */ (mode) }), RangeError, `mode ${String(mode)}`);
  for (const frameMs of [40, 60]) {
    assert.throws(() => new OpusEncoder({ frameMs, mode: 'celt' }), RangeError);
    for (const mode of /** @type {const} */ (['auto', 'silk', 'hybrid'])) assert.equal(new OpusEncoder({ frameMs, mode }).frameSize, frameMs * 48);
  }
  for (const frameMs of [30, 80, 120]) assert.throws(() => new OpusEncoder({ frameMs }), RangeError, `frameMs ${frameMs}`);
  assert.equal(new OpusEncoder({}).lookahead, 312, "default mode 'auto'");
  assert.equal(new OpusEncoder({ mode: 'silk' }).lookahead, 312);
  assert.equal(new OpusEncoder({ mode: 'celt' }).lookahead, 120);
  const enc = new OpusEncoder({ channels: 1 });
  for (const m of ['celt', 'x', undefined]) assert.throws(() => enc.setMode(/** @type {any} */ (m)), RangeError);
  enc.setMode('silk');
  enc.setMode('auto');
  assert.throws(() => new OpusEncoder({ mode: 'celt' }).setMode('auto'), TypeError);
  assert.throws(() => enc.encodeInto([new Float32Array(960)], new Uint8Array(1276)), TypeError, 'out smaller than the largest packet');
});

test('modes: SILK at low rates, hybrid in between, CELT at high rates; decoder.js decodes every frame size', () => {
  const src = generate('chord', 1);
  for (const ch of [1, 2]) {
    const pcm = toChannels(src, ch);
    for (const fs of [120, 240, 480, 960, 1920, 2880]) {
      for (const [mode, br, vbr] of /** @type {const} */ ([['auto', 8000, 'vbr'], ['silk', 12000, 'cbr'], ['hybrid', 24000, 'cvbr'], ['auto', 64000, 'cvbr']])) {
        const recs = jsEncode51(pcm, ch, fs, br, vbr, mode);
        decodeAll(recs, ch, fs);
        const k = kinds(recs);
        if (fs >= 480 && br === 8000) assert.deepEqual([...k], ['SILK'], `${ch} ch ${fs} ${mode} ${br}`);
        if (fs >= 480 && mode === 'hybrid') assert.ok(k.has('hybrid') && !k.has('CELT'), `${ch} ch ${fs} hybrid: ${[...k]}`);
        if (br === 64000 || fs < 480) assert.deepEqual([...k], ['CELT'], `${ch} ch ${fs} ${mode} ${br}`);
      }
    }
  }
});

test('mode switches mid-stream decode cleanly (redundancy and transitions)', () => {
  const pcm = toChannels(generate('pan', 3), 2);
  const changes = [{ at: 0, bitrate: 10000, mode: 'auto' }, { at: 30, bitrate: 64000, mode: 'auto' }, { at: 60, bitrate: 24000, mode: 'hybrid' },
    { at: 90, bitrate: 12000, mode: 'silk' }, { at: 120, bitrate: 96000, mode: 'auto' }];
  const recs = jsEncode51(pcm, 2, 960, 10000, 'cvbr', 'auto', /** @type {any} */ (changes));
  decodeAll(recs, 2, 960);
  assert.deepEqual([...kinds(recs)].sort(), ['CELT', 'SILK', 'hybrid']);
});

test('hostile input: finite, decodable packets in every mode', () => {
  for (const h of HOSTILE) {
    for (const [ch, fs, mode, br] of /** @type {const} */ ([[1, 960, 'silk', 12000], [2, 1920, 'hybrid', 24000], [2, 2880, 'auto', 16000]])) {
      const recs = jsEncode51(toChannels(hostile(h, 0.3), ch), ch, fs, br, 'vbr', mode);
      decodeAll(recs, ch, fs);
    }
  }
});

test('fixture: hashes of the encoder in the modes auto/silk/hybrid for generated signals', () => {
  assert.equal(fixture.seconds, FIXTURE_SECONDS);
  for (const e of fixture.encodes) {
    const recs = jsEncode51(toChannels(generate(e.signal, FIXTURE_SECONDS), e.channels), e.channels, e.frameSize, e.bitrate, e.vbr, e.mode);
    assert.equal(recs.length, e.packets, `${e.signal}: packets`);
    assert.equal(hashRecs(recs), e.sha256, `${e.signal} ${e.mode}: hash`);
  }
});

test('OggOpus: Writer mode option; a "celt" default; 60 ms auto files read back', () => {
  const input = [generate('sweep', 1).filter((_, i) => i % 2 === 0)];
  assert.throws(() => OggOpus.encode(input, { mode: /** @type {any} */ ('x') }), RangeError);
  const a = OggOpus.encode(input, { serial: 5 });
  const b = OggOpus.encode(input, { serial: 5, mode: 'celt' });
  assert.deepEqual(a, b);
  const c = OggOpus.decode(OggOpus.encode(input, { serial: 5, mode: 'auto', frameMs: 60, bitrate: 12000 }));
  assert.equal(c.channels[0].length, input[0].length);
  assert.equal(c.head.preSkip, 312);
});

test('live reader: clean streams and chains equal the strict reader; links reported', () => {
  const files = [liveFile(2, 2, 1, { bitrate: 64000 }), liveFile(1, 2, 2, { bitrate: 12000, mode: 'auto', frameMs: 60 }), liveFile(6, 1, 3, { bitrate: 160000, mode: 'auto' })];
  for (const f of files) {
    const strict = OggOpus.decode(f);
    for (const seed of [0, 3]) {
      const r = jsLive(f, seed);
      assert.equal(r.links.length, 1);
      assert.equal(r.links[0].head.channels, strict.head.channels);
      assert.equal(r.samples, strict.channels[0].length);
      assert.equal(r.concealed, 0);
      const C = strict.channels.length;
      let p = 0;
      for (const b of r.blocks) {
        for (let i = 0; i < b.length; i++, p++) assert.ok(Object.is(b[i], strict.channels[p % C][Math.floor(p / C)]), `sample ${p}`);
      }
    }
  }
  const chain = Uint8Array.from(Buffer.concat(files));
  const r = jsLive(chain, 5);
  assert.deepEqual(r.links.map((l) => [l.link, l.head.channels]), [[0, 2], [1, 1], [2, 6]]);
  assert.equal(r.samples, files.reduce((a, f) => a + OggOpus.decode(f).channels[0].length, 0));
});

test('live reader: lost, corrupt and duplicated pages keep the length; joining late waits for headers', () => {
  const src = liveFile(2, 4, 7, { bitrate: 24000, mode: 'auto' });
  const other = liveFile(1, 1, 8, { bitrate: 16000 });
  const len = OggOpus.decode(src).channels[0].length;
  for (const d of damaged(src, other)) {
    const r = jsLive(d.bytes, 9);
    const w = jsLive(d.bytes, 0);
    assert.equal(r.samples, w.samples, `${d.kind}: whole and chunked`);
    if (d.keepsLength) assert.equal(r.samples, len, d.kind);
    if (d.kind.startsWith('drop-') && d.kind !== 'drop-tags-page') assert.ok(r.concealed > 0 && r.stats.pagesLost > 0, d.kind);
    if (d.kind.startsWith('duplicate')) assert.ok(r.stats.pagesDuplicate > 0 && r.concealed === 0, d.kind);
    if (d.kind === 'join-after-headers') assert.equal(r.samples, OggOpus.decode(other).channels[0].length);
  }
  const rd = new OggOpusLiveReader();
  assert.throws(() => rd.push(/** @type {any} */ ([1, 2])), TypeError);
  assert.deepEqual(rd.end(), []);
  assert.deepEqual(rd.end(), []);
});

test('live reader: hostile streams never throw, bounded buffers', () => {
  const src = liveFile(2, 2, 11, { bitrate: 24000, mode: 'auto' });
  const other = liveFile(1, 1, 12, { bitrate: 12000, mode: 'auto' });
  for (const h of liveHostile(src, other, 77, 20)) {
    const t0 = performance.now();
    const r = jsLive(h.bytes, 13);
    assert.ok(r.maxBuf <= 2 * 65307 + 61440 * 8, `${h.kind}: buffer ${r.maxBuf}`);
    assert.ok(performance.now() - t0 < 20000, `${h.kind}: time`);
  }
});

test('libopus decodes the encoder\'s packets; byte-identical to libopus with the SSE2 search', { skip: haveEnc51Driver ? false : NO_REF }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-enc51-test-'));
  try {
    const f32 = join(tmp, 'in.f32');
    let k = 0;
    for (const [ch, fs, br, vbr, mode] of /** @type {const} */ ([[1, 960, 8000, 'vbr', 'auto'], [2, 960, 24000, 'cvbr', 'auto'], [2, 1920, 32000, 'cbr', 'hybrid'],
      [1, 2880, 12000, 'cbr', 'silk'], [2, 480, 16000, 'vbr', 'auto'], [1, 960, 48000, 'cvbr', 'auto']])) {
      const pcm = toChannels(generate(GENERATED[k++ % GENERATED.length], 1), ch);
      writeFileSync(f32, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      const recs = jsEncode51(pcm, ch, fs, br, vbr, mode);
      const d = decodeCheck(recs, ch, fs, tmp);
      assert.equal(d.errors + d.rangeMismatch, 0, d.first);
      assert.ok(d.identical, d.first);
      const s = sameRecs(withSse2(() => jsEncode51(pcm, ch, fs, br, vbr, mode)), libEncode51(f32, ch, fs, br, vbr, mode));
      assert.equal(s.same, s.total, `${ch} ch ${fs} ${mode} ${br}: ${s.first}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('live reader equals opusfile\'s streaming mode on clean streams and chains', { skip: haveLiveDriver ? false : NO_REF }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-live-test-'));
  try {
    const files = [liveFile(2, 2, 21, { bitrate: 64000 }), liveFile(1, 2, 22, { bitrate: 10000, mode: 'auto', frameMs: 40 }), liveFile(6, 1, 23, { bitrate: 160000, mode: 'auto' })];
    for (const bytes of [...files, Uint8Array.from(Buffer.concat(files))]) {
      const of = opusfileLive(bytes, tmp);
      assert.equal(of.open, 0);
      const r = jsLive(bytes, 3);
      assert.deepEqual(r.links.map((l) => l.head.channels), of.links.map((l) => l.channels));
      const u = new Uint32Array(of.pcm.buffer, of.pcm.byteOffset, of.pcm.length);
      let p = 0;
      for (const b of r.blocks) {
        const v = new Uint32Array(b.buffer, b.byteOffset, b.length);
        for (let i = 0; i < v.length; i++, p++) if (v[i] !== u[p]) assert.fail(`value ${p} differs`);
      }
      assert.equal(p, u.length);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
