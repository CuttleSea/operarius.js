// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Resource limits of the Ogg Opus readers and argument checks of the packet
// decoders (Stage 6.1 security check): the crafted streams of
// tools/ogg-limits.mjs, each read in its own process with its peak RSS,
// time and output checked against bounds; the readers' options; the live
// reader's 'gap' events; decodeFloat's argument checks. Runs everywhere
// (no reference needed).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OggOpus, OggOpusError, OggOpusLiveReader, OggOpusReader } from '../ogg.js';
import { OpusDecoder } from '../decoder.js';
import { OpusMultistreamDecoder } from '../multistream.js';
import { OpusEncoder } from '../encoder.js';
import { LIMIT_CASES, checkLimitCase, runLimitCase } from '../tools/ogg-limits.mjs';
import { liveFile, pageSpans, repage } from '../tools/encoder51-reference.mjs';

for (const [name, c] of Object.entries(LIMIT_CASES)) {
  if (c.heavy) continue; // (Gate 5 runs it)
  test(`limits: ${name}`, () => {
    const r = runLimitCase(name);
    assert.equal(checkLimitCase(r), '', JSON.stringify(r));
  });
}

test('reader options are checked', () => {
  for (const make of [(/** @type {any} */ o) => new OggOpusReader(o), (/** @type {any} */ o) => new OggOpusLiveReader(o)]) {
    assert.throws(() => make(null), TypeError);
    assert.throws(() => make(5), TypeError);
    for (const m of [0, 256, 1.5, NaN, '8']) assert.throws(() => make({ maxChannels: m }), RangeError, String(m));
    assert.equal(make({ maxChannels: 255 }).maxChannels, 255);
    assert.equal(make(undefined).maxChannels, 8);
  }
  const f = OggOpus.encode([new Float32Array(960)], { serial: 1 });
  for (const m of [-1, 1.5, NaN, '9']) assert.throws(() => OggOpus.decode(f, /** @type {any} */ ({ maxSamples: m })), RangeError, String(m));
  assert.throws(() => OggOpus.decode(/** @type {any} */ ([1, 2])), TypeError);
});

test('maxChannels: the strict reader refuses more, the live reader ignores the link', () => {
  const f = OggOpus.encode([new Float32Array(2000), new Float32Array(2000), new Float32Array(2000)], { family: 255, serial: 2 });
  assert.equal(OggOpus.decode(f).channels.length, 3);
  assert.throws(() => OggOpus.decode(f, { maxChannels: 2 }), (e) => e instanceof OggOpusError && /maxChannels/.test(e.message));
  assert.throws(() => new OggOpusReader({ maxChannels: 2 }).push(f), OggOpusError);
  const lr = new OggOpusLiveReader({ maxChannels: 2 });
  assert.deepEqual(lr.push(f), []);
  assert.ok(lr.stats.pagesIgnored > 0);
});

test('decode(): maxSamples is the most samples per channel', () => {
  const input = [new Float32Array(48000).map((_, i) => Math.sin(i / 9) * 0.3)];
  const f = OggOpus.encode(input, { serial: 3 });
  const d = OggOpus.decode(f, { maxSamples: 48000 });
  assert.equal(d.channels[0].length, 48000);
  assert.deepEqual(d.channels, OggOpus.decode(f, { maxSamples: Infinity }).channels);
  assert.throws(() => OggOpus.decode(f, { maxSamples: 47999 }), (e) => e instanceof OggOpusError && /maxSamples/.test(e.message));
  // the same output as the streaming reader
  const r = new OggOpusReader();
  const blocks = r.push(f);
  r.end();
  let o = 0;
  for (const b of blocks) {
    for (let i = 0; i < b[0].length; i++) assert.ok(Object.is(b[0][i], d.channels[0][o + i]));
    o += b[0].length;
  }
  assert.equal(o, 48000);
});

/** Feed a stream whole; the timeline with 'gap' events as zeros. @param {Uint8Array} bytes */
function live(bytes) {
  const rd = new OggOpusLiveReader();
  let C = 0;
  /** @type {(Float32Array[] | number)[]} */
  const parts = [];
  let samples = 0;
  for (const ev of rd.push(bytes)) {
    if (ev.type === 'link') C = ev.head.channels;
    else if (ev.type === 'gap') {
      parts.push(ev.samples);
      samples += ev.samples;
    } else {
      assert.equal(ev.pcm.length, C);
      parts.push(ev.pcm);
      samples += ev.pcm[0].length;
    }
  }
  rd.end();
  return { parts, samples, stats: rd.stats, reader: rd };
}

/** @param {Uint8Array} b @param {number} k */
function dropPage(b, k) {
  const sp = pageSpans(b);
  return Uint8Array.from(Buffer.concat([b.subarray(0, sp[k][0]), b.subarray(sp[k][1])]));
}

test('live reader: a lost 1 s page is 120 ms of concealment and a gap event; the length is kept', () => {
  const src = liveFile(2, 4, 41, { bitrate: 32000 });
  const clean = live(src);
  const sp = pageSpans(src);
  const d = live(dropPage(src, 3));
  assert.equal(d.samples, clean.samples);
  assert.equal(d.stats.pagesLost, 1);
  assert.equal(d.stats.samplesConcealed, 5760);
  assert.ok(d.stats.samplesGap > 40000, `gap ${d.stats.samplesGap}`);
  assert.equal(d.stats.samplesBudgetLimited, 0);
  assert.equal(d.reader.samples, clean.samples);
  // an audio event, then the gap, then the page's audio
  const at = d.parts.findIndex((p) => typeof p === 'number');
  assert.ok(at > 0 && Array.isArray(d.parts[at - 1]) && Array.isArray(d.parts[at + 1]));
  assert.equal(d.parts[at], d.stats.samplesGap);
  assert.ok(sp.length > 5);
});

test('live reader: gaps up to 120 ms are concealed whole, no gap event', () => {
  const src = repage(liveFile(2, 2, 42, { bitrate: 64000 }), 300);
  const clean = live(src);
  const sp = pageSpans(src);
  const k = Math.floor(sp.length / 2);
  const d = live(dropPage(src, k));
  assert.equal(d.samples, clean.samples);
  assert.ok(d.stats.samplesConcealed > 0 && d.stats.samplesConcealed <= 5760);
  assert.equal(d.stats.samplesGap, 0);
  assert.ok(d.parts.every((p) => typeof p !== 'number'));
});

test('live reader: an empty packet on a page with no page lost does not fill a granule gap', () => {
  // the reviewer's reproducer: 20 pages of one empty packet, each 10 s on
  const r = live(LIMIT_CASES['live-gap2-file'].make());
  assert.equal(r.samples, 0);
  assert.equal(r.stats.samplesConcealed, 0);
  assert.equal(r.stats.samplesGap, 0);
});

test('decodeFloat checks its arguments (both decoders)', () => {
  const enc = new OpusEncoder({ channels: 2, mode: 'celt', frameMs: 20 });
  const pk = enc.encode([new Float32Array(960).fill(0.1), new Float32Array(960).fill(0.1)]);
  const pcm = new Float32Array(5760 * 2);
  const ms = new OpusMultistreamDecoder({ channels: 2, streams: 1, coupled: 1, mapping: [0, 1] });
  for (const d of [new OpusDecoder(48000, 2), ms]) {
    assert.equal(d.decodeFloat(pk, pk.length, pcm, 5760), 960);
    assert.throws(() => d.decodeFloat(pk.subarray(0, 5), 200, pcm, 5760), RangeError, 'len > data.length');
    assert.throws(() => d.decodeFloat(/** @type {any} */ ([0xfc, 1, 2, 3]), 4, pcm, 5760), TypeError, 'array');
    assert.throws(() => d.decodeFloat(/** @type {any} */ ('abcd'), 4, pcm, 5760), TypeError, 'string');
    assert.throws(() => d.decodeFloat(pk, 3.5, pcm, 5760), TypeError, 'fractional len');
    assert.throws(() => d.decodeFloat(pk, pk.length, pcm, NaN), TypeError, 'NaN frameSize');
    assert.throws(() => d.decodeFloat(pk, pk.length, pcm, 959.5), TypeError, 'fractional frameSize');
    assert.throws(() => d.decodeFloat(null, 0, pcm, 120.5), TypeError, 'fractional PLC frameSize');
    assert.throws(() => d.decodeFloat(pk, pk.length, new Float32Array(10), 960), RangeError, 'pcm too short');
    assert.throws(() => d.decodeFloat(pk, pk.length, /** @type {any} */ (new Float64Array(5760 * 2)), 5760), TypeError, 'Float64Array');
    assert.throws(() => d.decodeFloat(pk, pk.length, pcm, 5760, 0.5), TypeError, 'decodeFec 0.5');
    assert.equal(d.decodeFloat(pk, pk.length, pcm, 960, false), 960);
    assert.equal(d.decodeFloat(pk, pk.length, pcm, 960, true), 960);
    // values libopus answers with OPUS_BAD_ARG still return it
    assert.ok(d.decodeFloat(pk, pk.length, pcm, 960, 2) < 0);
    assert.ok(d.decodeFloat(pk, -1, pcm, 960) < 0);
    assert.ok(d.decodeFloat(null, 0, pcm, 0) < 0);
  }
  // a huge PLC needs a buffer that holds it
  assert.throws(() => new OpusDecoder(48000, 2).decodeFloat(null, 0, pcm, 120 * 100000), RangeError);
});
