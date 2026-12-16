// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Ogg Opus and multistream tests (Stage 5). The API, round-trip, hostile-file
// and fixture checks run everywhere; the checks against libopus, opusfile
// and opusenc need the reference built by tools/fetch-reference.sh
// ($OPERARIUS_REF, default ./reference) and SKIP when it is absent. The full
// gate is `node tools/ogg-reference.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OggOpus, OggOpusError, OggOpusReader, OggOpusWriter, oggCrc, parseOpusHead, parseOpusTags, writeOpusHead, writeOpusTags } from '../ogg.js';
import { OpusMultistreamDecoder, OpusMultistreamEncoder, VORBIS_LAYOUTS } from '../multistream.js';
import {
  EXPECT, FIXTURE_WRITES, checkWrittenFile, fixtureFile, haveOggRef, hostileFiles, jsMsDecode, jsMsEncode, libMsDecode, libMsEncode,
  multichannel, opusfileRead, readHostile, sha256, walkPages,
} from '../tools/ogg-reference.mjs';
import { withSse2 } from '../tools/encoder-reference.mjs';

const NO_REF = 'no Ogg Opus reference — run tools/fetch-reference.sh';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/ogg.json', import.meta.url), 'utf8'));

test('Ogg CRC-32: polynomial 0x04c11db7, not reflected, check value', () => {
  // The CRC-32/MPEG-2 parameters without the initial value and final XOR:
  // "123456789" gives 0x89a1897f.
  assert.equal(oggCrc(new TextEncoder().encode('123456789')), 0x89a1897f);
  assert.equal(oggCrc(new Uint8Array(0)), 0);
});

test('OpusHead and OpusTags round trip; bad headers are refused', () => {
  for (const [i, l] of VORBIS_LAYOUTS.entries()) {
    const ch = i + 1;
    const h = { version: 1, channels: ch, preSkip: 312, inputSampleRate: 44100, outputGain: -256, family: ch > 2 ? 1 : 0, streams: l.streams, coupled: l.coupled, mapping: Uint8Array.from(l.mapping) };
    const back = parseOpusHead(writeOpusHead(h));
    assert.deepEqual({ ...back, mapping: Array.from(back.mapping) }, { ...h, mapping: Array.from(h.mapping) });
  }
  const t = { vendor: 'v ü', comments: ['TITLE=a', 'ARTIST=測試', ''] };
  assert.deepEqual(parseOpusTags(writeOpusTags(t)), t);
  const good = writeOpusHead({ version: 1, channels: 2, preSkip: 0, inputSampleRate: 0, outputGain: 0, family: 0, streams: 1, coupled: 1, mapping: Uint8Array.of(0, 1) });
  const bad = (/** @type {(h: Uint8Array) => void} */ fn) => {
    const h = Uint8Array.from(good);
    fn(h);
    return h;
  };
  for (const h of [good.subarray(0, 18), bad((h) => (h[9] = 3)), bad((h) => (h[9] = 0)), bad((h) => (h[18] = 2)), bad((h) => (h[8] = 16)), bad((h) => (h[0] = 0))]) {
    assert.throws(() => parseOpusHead(h), OggOpusError);
  }
  const tags = writeOpusTags(t);
  for (const cut of [7, 11, 13, tags.length - 1]) assert.throws(() => parseOpusTags(tags.subarray(0, cut)), OggOpusError);
});

test('writer and reader round trip: lengths, pages, chunked reading', () => {
  for (const [ch, family, n] of /** @type {[number, 0 | 1 | 255, number][]} */ ([[1, 0, 0], [2, 0, 1], [2, 0, 4801], [6, 1, 9600 + 7], [8, 1, 961], [3, 255, 2000], [5, 1, 48000 + 48001]])) {
    const input = multichannel(ch, n, ch + n);
    const bytes = OggOpus.encode(input, { family, bitrate: 40000 * ch, tags: { comments: ['TITLE=t'] } });
    assert.equal(checkWrittenFile(bytes, n), '', `${ch} ch, ${n} samples`);
    const out = OggOpus.decode(bytes);
    assert.equal(out.sampleRate, 48000);
    assert.equal(out.channels.length, ch);
    assert.equal(out.channels[0].length, n);
    assert.deepEqual(out.tags.comments, ['TITLE=t']);
    assert.equal(out.tags.vendor, 'operarius.js');
    // byte by byte and in odd chunks: the same samples
    for (const step of [1, 7, 4099]) {
      if (step === 1 && bytes.length > 20000) continue;
      const r = new OggOpusReader();
      const got = Array.from({ length: ch }, () => /** @type {number[]} */ ([]));
      for (let o = 0; o < bytes.length; o += step) {
        for (const b of r.push(bytes.subarray(o, o + step))) for (let c = 0; c < ch; c++) got[c].push(...b[c]);
      }
      r.end();
      for (let c = 0; c < ch; c++) assert.deepEqual(Float32Array.from(got[c]), out.channels[c], `${ch} ch, chunks of ${step}`);
    }
  }
});

test('writer: pages hold at most about a second, granule on every page', () => {
  const w = new OggOpusWriter({ channels: 2, bitrate: 32000, frameMs: 2.5, serial: 7 });
  const parts = [w.write(multichannel(2, 48000 * 3, 1)), w.end()];
  const bytes = Uint8Array.from(Buffer.concat(parts));
  const pages = walkPages(bytes);
  assert.ok(pages.every((p) => p.serial === 7));
  let prev = 0n;
  for (const p of pages.slice(2)) {
    assert.notEqual(p.granule, -1n);
    assert.ok(p.granule - prev <= 48000n, `page holds ${p.granule - prev} samples`);
    assert.ok(p.packets.length <= 255);
    prev = p.granule;
  }
  assert.equal(pages[pages.length - 1].granule, BigInt(120 + 48000 * 3));
});

test('writer: options and misuse are checked', () => {
  assert.throws(() => new OggOpusWriter(/** @type {any} */ (null)), TypeError);
  assert.throws(() => new OggOpusWriter({ channels: 9 }), RangeError);
  assert.throws(() => new OggOpusWriter({ channels: 0 }), RangeError);
  assert.throws(() => new OggOpusWriter({ channels: 3, family: 0 }), RangeError);
  assert.throws(() => new OggOpusWriter({ channels: 2, sampleRate: 44100 }), RangeError);
  assert.throws(() => new OggOpusWriter({ channels: 2, serial: -1 }), RangeError);
  assert.throws(() => new OggOpusWriter({ channels: 2, tags: /** @type {any} */ ({ comments: [1] }) }), TypeError);
  const w = new OggOpusWriter({ channels: 2 });
  assert.throws(() => w.write([new Float32Array(3)]), TypeError);
  assert.throws(() => w.write([new Float32Array(3), new Float32Array(4)]), RangeError);
  w.end();
  assert.throws(() => w.write([new Float32Array(3), new Float32Array(3)]), OggOpusError);
  assert.throws(() => w.end(), OggOpusError);
  assert.throws(() => new OggOpusReader().push(/** @type {any} */ ([1, 2])), TypeError);
});

test('hostile files: OggOpusError only, bounded time and memory, expected verdicts', () => {
  const src = OggOpus.encode(multichannel(6, 3 * 48000 + 101, 3), { bitrate: 192000, serial: 1, tags: { comments: ['TITLE=x'] } }); // 6 pages
  const other = OggOpus.encode(multichannel(2, 48000, 4), { bitrate: 64000, serial: 2 });
  let n = 0;
  const kinds = new Set();
  for (const h of hostileFiles(src, other, 11, 80)) {
    const r = readHostile(h.bytes, n++);
    assert.equal(r.other, '', `${h.kind}: ${r.other}`);
    assert.ok(r.ms < 5000, `${h.kind}: ${r.ms} ms`);
    assert.ok(r.maxBuf <= 65307 + 61440 * 8, `${h.kind}: buffer ${r.maxBuf}`);
    if (EXPECT[h.kind]) assert.equal(r.verdict, EXPECT[h.kind], h.kind);
    kinds.add(h.kind);
  }
  for (const k of Object.keys(EXPECT)) assert.ok(kinds.has(k), `no ${k} file`);
  assert.ok(n > 100);
  // a reader that failed keeps failing
  const r = new OggOpusReader();
  assert.throws(() => r.push(new Uint8Array(40).fill(7)), OggOpusError);
  assert.throws(() => r.push(src), OggOpusError);
});

test('output gain is applied (Q7.8 dB)', () => {
  const bytes = Uint8Array.from(OggOpus.encode(multichannel(1, 4800, 5), { bitrate: 64000, serial: 3 }));
  const plain = OggOpus.decode(bytes).channels[0];
  // set the gain to +6.0206 dB (x2): 6.0206 * 256 = 1541
  const pages = walkPages(bytes);
  assert.ok(pages.length > 2);
  const headLen = 27 + bytes[26];
  const v = new DataView(bytes.buffer, bytes.byteOffset);
  v.setInt16(headLen + 16, 1541, true);
  bytes.fill(0, 22, 26);
  v.setUint32(22, oggCrc(bytes, 0, headLen + 19), true);
  const loud = OggOpus.decode(bytes).channels[0];
  let ratio = 0;
  let k = 0;
  for (let i = 0; i < plain.length; i++) {
    if (Math.abs(plain[i]) > 0.05) {
      ratio += loud[i] / plain[i];
      k++;
    }
  }
  assert.ok(k > 100);
  assert.ok(Math.abs(ratio / k - 2) < 0.001, `gain ratio ${ratio / k}`);
});

test('multistream: layouts checked; encoder/decoder round trip 1-8 channels', () => {
  for (const l of [{ channels: 0, streams: 1, coupled: 0, mapping: [] }, { channels: 2, streams: 1, coupled: 2, mapping: [0, 1] },
    { channels: 2, streams: 1, coupled: 0, mapping: [0, 1] }, { channels: 1, streams: 1, coupled: 0, mapping: [0, 0] }, { channels: 256, streams: 1, coupled: 0, mapping: new Array(256).fill(0) }]) {
    assert.throws(() => new OpusMultistreamDecoder(l), `${JSON.stringify(l).slice(0, 80)}`);
  }
  for (let ch = 1; ch <= 8; ch++) {
    const input = multichannel(ch, 960 * 5, ch);
    const { recs, layout } = jsMsEncode(input, ch > 2 ? 1 : 0, 960, 'auto', 'cvbr');
    for (const d of jsMsDecode(layout, recs.map((r) => r.data))) assert.equal(d.ret, 960);
    const dec = jsMsDecode(layout, recs.map((r) => r.data));
    for (let k = 0; k < recs.length; k++) assert.equal(dec[k].range, recs[k].range >>> 0);
  }
  // 255 channels with silent channels decode
  const mapping = Array.from({ length: 255 }, (_, i) => (i < 3 ? i : 255));
  const enc = new OpusMultistreamEncoder({ channels: 3, streams: 3, coupled: 0, mapping: [0, 1, 2], mode: 'celt' });
  const pkt = enc.encode(multichannel(3, 960, 9));
  const dec = new OpusMultistreamDecoder({ channels: 255, streams: 3, coupled: 0, mapping });
  const pcm = new Float32Array(960 * 255);
  assert.equal(dec.decodeFloat(pkt, pkt.length, pcm, 960), 960);
  for (let i = 0; i < 960; i++) assert.equal(pcm[i * 255 + 200], 0);
  assert.ok(dec.decodeFloat(pkt, 4, pcm, 960) < 0, 'a packet too short for 3 streams');
});

test('fixture: hashes of OggOpus.encode output for generated signals', () => {
  for (const e of FIXTURE_WRITES) {
    const { bytes } = fixtureFile(e);
    assert.equal(sha256(bytes), fixture.files[e.name], e.name);
    assert.equal(OggOpus.decode(bytes).channels[0].length, e.n);
  }
});

test('opusfile reads JS-written files exactly as the JS reader does', { skip: haveOggRef ? false : NO_REF }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-oggtest-'));
  try {
    for (const e of FIXTURE_WRITES) {
      if (e.family === 255) continue; // opusfile refuses family 255
      const { bytes } = fixtureFile(e);
      const f = join(tmp, 'a.opus');
      writeFileSync(f, bytes);
      const lib = opusfileRead(f, tmp);
      assert.equal(lib.open, 0);
      assert.equal(lib.pcmTotal, e.n);
      const js = OggOpus.decode(bytes).channels;
      const pcm = /** @type {Float32Array} */ (lib.pcm);
      for (let i = 0; i < e.n; i++) for (let c = 0; c < e.ch; c++) assert.ok(Object.is(js[c][i], pcm[i * e.ch + c]), `${e.name}: sample ${i}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('multistream encoder matches libopus byte for byte (SSE2 search), decoder matches libopus', { skip: haveOggRef ? false : NO_REF }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-mstest-'));
  try {
    for (const [ch, family, br] of /** @type {[number, number, number | 'auto'][]} */ ([[6, 1, 256000], [8, 1, 'auto'], [3, 255, 96000]])) {
      const input = multichannel(ch, 960 * 25, ch);
      const inter = new Float32Array(input[0].length * ch);
      for (let c = 0; c < ch; c++) for (let i = 0; i < input[0].length; i++) inter[i * ch + c] = input[c][i];
      const f = join(tmp, 'in.f32');
      writeFileSync(f, Buffer.from(inter.buffer));
      const lib = libMsEncode(f, ch, family, 960, br, 'cvbr');
      const js = withSse2(() => jsMsEncode(input, family, 960, br, 'cvbr'));
      assert.equal(js.recs.length, lib.length);
      for (let k = 0; k < lib.length; k++) {
        assert.deepEqual(js.recs[k].data, lib[k].data, `${ch} ch packet ${k}`);
        assert.equal(js.recs[k].range >>> 0, lib[k].range);
      }
      const a = libMsDecode(js.layout, js.recs.map((r) => r.data), tmp);
      const b = jsMsDecode(js.layout, js.recs.map((r) => r.data));
      for (let k = 0; k < a.length; k++) {
        assert.equal(b[k].ret, a[k].ret);
        assert.equal(b[k].range, a[k].range);
        assert.deepEqual(new Uint32Array(b[k].pcm.buffer), new Uint32Array(a[k].pcm.buffer));
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
