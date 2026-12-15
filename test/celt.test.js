// SPDX-License-Identifier: LGPL-3.0-or-later
//
// CELT decoder tests (Stage 2). The fixture checks run everywhere; the
// stream checks need the libopus reference built by tools/fetch-reference.sh
// ($OPERARIUS_REF, default ./reference) and SKIP when it is absent. The full
// gate is `node tools/celt-reference.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { OPUS_UNIMPLEMENTED, OpusDecoder } from '../decoder.js';
import { CeltDecoder } from '../celt/celt_decoder.js';
import { OPUS_BAD_ARG, OPUS_BUFFER_TOO_SMALL, OPUS_INVALID_PACKET } from '../packet.js';
import {
  celtStreams, celtVectors, checkStream, compareCelt, hashCalls, haveCeltDriver, haveCompare, jsCelt, jsOpus,
  lossPattern, manifestPath, refDir, vectorDir,
} from '../tools/celt-reference.mjs';
import { readBitstream, writeBitstream } from '../tools/opus-bitstream.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/celt.json', import.meta.url), 'utf8'));
const packets = fixture.packets.map((/** @type {string} */ h) => ({ data: new Uint8Array(Buffer.from(h, 'hex')), range: 0 }));

test('decoder matches libopus on the synthetic CELT packets (return, final range, output)', () => {
  for (const o of fixture.opus) {
    const got = hashCalls(jsOpus(packets, o.rate, o.ch));
    assert.equal(got.length, o.calls.length, `${o.rate}/${o.ch}: call count`);
    for (let k = 0; k < got.length; k++) assert.deepEqual(got[k], o.calls[k], `${o.rate}/${o.ch}: call ${k}`);
  }
});

test('CELT layer matches libopus frame by frame (ec_tell, tell_frac, rng, final range)', () => {
  for (const c of fixture.celt) {
    const r = compareCelt(jsCelt(packets, c.ch), gunzipSync(Buffer.from(c.libopus, 'base64')));
    assert.ok(r.frames > 0);
    assert.equal(r.mismatches, 0, `${c.ch} channel(s): ${r.firstBad}`);
  }
});

test('decoder argument and packet errors', () => {
  assert.throws(() => new OpusDecoder(44100, 2), RangeError);
  assert.throws(() => new OpusDecoder(48000, 3), RangeError);
  assert.throws(() => new CeltDecoder(22050, 1), RangeError);
  const dec = new OpusDecoder(48000, 2);
  const pcm = new Float32Array(5760 * 2);
  // Before any packet, concealment gives silence.
  pcm.fill(1);
  assert.equal(dec.decodeFloat(null, 0, pcm, 960), 960);
  assert.ok(pcm.subarray(0, 1920).every((x) => x === 0));
  assert.equal(dec.decodeFloat(null, 0, pcm, 0), OPUS_BAD_ARG);
  assert.equal(dec.decodeFloat(null, 0, pcm, 100), OPUS_BAD_ARG); // not a multiple of 2.5 ms
  const celt = new Uint8Array([(31 << 3) | 4, 1, 2, 3, 4]); // CELT FB 20 ms stereo, code 0
  assert.equal(dec.decodeFloat(celt, celt.length, pcm, 480), OPUS_BUFFER_TOO_SMALL);
  assert.equal(dec.decodeFloat(celt, celt.length, pcm, 960), 960);
  assert.equal(dec.decodeFloat(new Uint8Array([(31 << 3) | 3]), 1, pcm, 960), OPUS_INVALID_PACKET);
  // SILK-only and hybrid packets: not in this stage, and the state is kept.
  const range = dec.finalRange;
  for (const toc of [0 << 3, 12 << 3]) {
    const p = new Uint8Array([toc, 1, 2, 3]);
    assert.equal(dec.decodeFloat(p, p.length, pcm, 960), OPUS_UNIMPLEMENTED);
  }
  assert.equal(dec.finalRange, range);
  assert.equal(dec.lastPacketDuration, 960);
});

const NO_REF = `no reference in ${refDir} — run tools/fetch-reference.sh`;
const haveRef = haveCeltDriver && haveCompare && existsSync(manifestPath);

test('CELT-only streams: opus_compare passes, bit-exact with libopus (subset; the full gate is tools/celt-reference.mjs)', { skip: haveRef ? false : NO_REF }, (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-celt-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const all = celtStreams();
  const want = [
    /^celt-nb-2\.5ms-mono-vbr$/, /^celt-wb-5ms-stereo-cbr$/, /^celt-swb-10ms-mono-cbr$/, /^celt-fb-20ms-stereo-vbr$/,
    /^celt-fb-60ms-mono-vbr$/, /^celt-fb-20ms-mono-plc \(lossy\)$/, /^celt-fb-2\.5ms-stereo-plc \(lossy\)$/,
    /--code3-vbr-padded$/, /--malformed$/, /^celt_test$/,
  ];
  const picked = all.filter((s) => want.some((w) => w.test(s.id)) || (/^celt-fb-20ms-mono-vbr$/.test(s.id) && s.rate !== 48000));
  assert.ok(picked.length >= want.length);
  for (const s of picked) {
    const r = checkStream(s, tmp);
    const name = `${s.id} ${s.rate}/${s.ch}`;
    assert.ok(r.compare.length && r.compare.every((c) => c.pass), `${name}: opus_compare ${JSON.stringify(r.compare)}`);
    assert.equal(r.retMismatch + r.countMismatch, 0, `${name}: ${r.firstBad}`);
    assert.equal(r.rngMismatch, 0, `${name}: ${r.firstBad}`);
    assert.equal(r.exact, r.samples, `${name}: max abs diff ${r.maxAbs}`);
    assert.equal(r.pcmExact, r.pcmTotal, `${name}: 16-bit output differs from libopus's decode`);
    assert.equal(r.celt.mismatches, 0, `${name}: ${r.celt.firstBad}`);
  }
});

test('scripted packet loss (leading loss, long bursts, loss-good-loss) is bit-exact with libopus', { skip: haveRef ? false : NO_REF }, (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-celt-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const picked = celtStreams().filter((s) => /^celt-(fb-20ms-mono|wb-5ms-stereo|fb-2\.5ms-mono)-vbr$/.test(s.id) && s.rate === 48000);
  assert.equal(picked.length, 3);
  for (const s of picked) {
    const bit = join(tmp, 'loss.bit');
    writeBitstream(bit, lossPattern(readBitstream(s.bit), 7));
    const r = checkStream({ bit, rate: s.rate, ch: s.ch }, tmp);
    assert.ok(r.compare.length && r.compare.every((c) => c.pass), `${s.id}: opus_compare ${JSON.stringify(r.compare)}`);
    assert.equal(r.retMismatch + r.countMismatch + r.rngMismatch, 0, `${s.id}: ${r.firstBad}`);
    assert.equal(r.exact, r.samples, `${s.id}: max abs diff ${r.maxAbs}`);
  }
});

test('RFC 8251 vector 11 (entirely CELT) passes opus_compare, bit-exact with libopus', { skip: haveRef && existsSync(vectorDir) ? false : NO_REF }, (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-celt-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  assert.deepEqual(celtVectors(), ['01', '07', '11']);
  for (const ch of [1, 2]) {
    const r = checkStream({ bit: join(vectorDir, 'testvector11.bit'), rate: 48000, ch, refDecs: [join(vectorDir, 'testvector11.dec'), join(vectorDir, 'testvector11m.dec')] }, tmp);
    assert.ok(r.compare.some((c) => c.pass), JSON.stringify(r.compare));
    assert.equal(r.rngMismatch + r.retMismatch + r.countMismatch, 0, r.firstBad);
    assert.equal(r.exact, r.samples);
    assert.equal(r.celt.mismatches, 0, r.celt.firstBad);
  }
});
