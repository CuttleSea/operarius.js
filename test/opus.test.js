// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Whole-decoder tests (Stage 3: SILK, hybrid, mode switching, FEC). The
// fixture checks run everywhere; the stream checks need the libopus
// reference built by tools/fetch-reference.sh ($OPERARIUS_REF, default
// ./reference) and SKIP when it is absent. The full gate is
// `node tools/opus-reference.mjs`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpusDecoder } from '../decoder.js';
import { OPUS_BAD_ARG, OPUS_OK, packetHasLbrr } from '../packet.js';
import { hashCalls } from '../tools/celt-reference.mjs';
import { haveTablesDriver, generate, tablesPath } from '../tools/gen-silk-tables.mjs';
import {
  check, haveOpusDriver, jsDecode, manifestDecodes, manifestPath, spliceModes, vectorDirs,
} from '../tools/opus-reference.mjs';
import { haveCompare, lossPattern } from '../tools/celt-reference.mjs';
import { readBitstream, writeBitstream } from '../tools/opus-bitstream.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/opus.json', import.meta.url), 'utf8'));
const packets = fixture.packets.map((/** @type {string} */ h) => ({ data: new Uint8Array(Buffer.from(h, 'hex')), range: 0 }));

test('decoder matches libopus on the synthetic SILK, hybrid and CELT packets (return, final range, output)', () => {
  const count = { fec: 0, plc: 0 };
  for (const d of fixture.decodes) {
    const got = hashCalls(jsDecode(packets, d.rate, d.ch, null, count));
    assert.equal(got.length, d.calls.length, `${d.rate}/${d.ch}: call count`);
    for (let k = 0; k < got.length; k++) assert.deepEqual(got[k], d.calls[k], `${d.rate}/${d.ch}: call ${k}`);
  }
  assert.ok(count.fec > 0 && count.plc > 0, 'the fixture runs FEC and concealment calls');
});

test('decoder gain, FEC requests and packetHasLbrr', () => {
  const dec = new OpusDecoder(48000, 1);
  assert.equal(dec.setGain(-32769), OPUS_BAD_ARG);
  assert.equal(dec.setGain(32768), OPUS_BAD_ARG);
  assert.equal(dec.setGain(1.5), OPUS_BAD_ARG);
  assert.equal(dec.setGain(-32768), OPUS_OK);
  assert.equal(dec.setGain(0), OPUS_OK);
  const pcm = new Float32Array(5760);
  // SILK WB 20 ms mono, first frame: VAD flag then LBRR flag (bits 7 and 6 of the first byte).
  const silk = new Uint8Array([9 << 3, 0x40, 0x12, 0x34, 0x56]);
  assert.equal(packetHasLbrr(silk), 1);
  assert.equal(packetHasLbrr(new Uint8Array([9 << 3, 0x80, 0x12])), 0);
  // 40 ms: two VAD flags, then the LBRR flag (bit 5).
  assert.equal(packetHasLbrr(new Uint8Array([10 << 3, 0x20, 0])), 1);
  assert.equal(packetHasLbrr(new Uint8Array([10 << 3, 0x40, 0])), 0);
  // Stereo: the side channel's LBRR flag counts too.
  assert.equal(packetHasLbrr(new Uint8Array([(9 << 3) | 4, 0x10, 0])), 1);
  assert.equal(packetHasLbrr(new Uint8Array([31 << 3, 0xff, 0xff])), 0); // CELT
  assert.ok(packetHasLbrr(new Uint8Array([(9 << 3) | 3])) < 0); // unparsable
  // A FEC request with a frame size below the packet's runs the concealment.
  assert.equal(dec.decodeFloat(silk, silk.length, pcm, 960), 960);
  assert.equal(dec.decodeFloat(silk, silk.length, pcm, 480, 1), 480);
  assert.equal(dec.lastPacketDuration, 480);
  assert.equal(dec.decodeFloat(silk, silk.length, pcm, 960, 1), 960);
  assert.equal(dec.decodeFloat(silk, silk.length, pcm, 100, 1), OPUS_BAD_ARG); // not a multiple of 2.5 ms
  assert.equal(dec.decodeFloat(silk, silk.length, pcm, 960, 2), OPUS_BAD_ARG);
});

test('silk/tables.js matches the libopus tables', { skip: haveTablesDriver ? false : 'no table dumper — run tools/fetch-reference.sh' }, () => {
  assert.equal(readFileSync(tablesPath, 'utf8'), generate());
});

const NO_REF = `no reference — run tools/fetch-reference.sh`;
const haveRef = haveOpusDriver && haveCompare && existsSync(manifestPath);

/**
 * @param {ReturnType<typeof check>} r
 * @param {string} name
 * @param {'all' | 'any' | 'none'} need
 */
function assertExact(r, name, need) {
  if (need === 'all') assert.ok(r.compare.length && r.compare.every((c) => c.pass), `${name}: opus_compare ${JSON.stringify(r.compare)}`);
  if (need === 'any') assert.ok(r.compare.some((c) => c.pass), `${name}: opus_compare ${JSON.stringify(r.compare)}`);
  assert.equal(r.retMismatch + r.countMismatch, 0, `${name}: ${r.firstBad}`);
  assert.equal(r.rngMismatch, 0, `${name}: ${r.firstBad}`);
  assert.equal(r.exact, r.samples, `${name}: max abs diff ${r.maxAbs}`);
  if (r.pcmExact >= 0) assert.equal(r.pcmExact, r.pcmTotal, `${name}: 16-bit output differs from libopus's decode`);
}

test('SILK and hybrid streams: opus_compare passes, bit-exact with libopus (subset; the full gate is tools/opus-reference.mjs)', { skip: haveRef ? false : NO_REF }, (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-opus-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const want = [
    /^silk-nb-10ms-mono-vbr$/, /^silk-mb-40ms-stereo-cbr$/, /^silk-wb-60ms-mono-vbr$/, /^hybrid-swb-10ms-stereo-vbr$/,
    /^hybrid-fb-20ms-mono-cbr$/, /^silk-wb-20ms-stereo-fec \(lossy\)$/, /^hybrid-fb-10ms-mono-fec \(lossy\)$/,
    /^silk-wb-20ms-stereo-vbr--code3-vbr-padded$/, /^hybrid-swb-10ms-mono-vbr--malformed$/, /^silk_bw_switch_test$/,
  ];
  const picked = manifestDecodes().filter((s) => want.some((w) => w.test(s.id)));
  assert.ok(picked.length >= want.length, `picked ${picked.length}`);
  for (const s of picked) assertExact(check(s, tmp), `${s.id} ${s.rate}/${s.ch}`, 'all');
});

test('mode switches with packet loss (RFC 8251 vector 10, spliced modes) are bit-exact with libopus', { skip: haveRef ? false : NO_REF }, (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-opus-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bit = join(tmp, 'loss.bit');
  writeBitstream(bit, lossPattern(readBitstream(join(vectorDirs.rfc8251, 'testvector10.bit')), 17));
  assertExact(check({ bit, rate: 48000, ch: 2 }, tmp), 'vector 10 + loss', 'all');
  const sources = manifestDecodes()
    .filter((s) => s.group === 'cells' && s.rate === 48000 && /^(silk-(nb|wb)-(10|60)ms|hybrid-fb-(10|20)ms|celt-fb-(2\.5|20)ms)-(mono|stereo)-vbr$/.test(s.id))
    .map((s) => readBitstream(s.bit));
  assert.ok(sources.length >= 8);
  const spliced = join(tmp, 'splice.bit');
  writeBitstream(spliced, lossPattern(spliceModes(sources, 3, 400), 3));
  assertExact(check({ bit: spliced, rate: 48000, ch: 2 }, tmp), 'spliced modes + loss', 'all');
  assertExact(check({ bit: spliced, rate: 16000, ch: 1, compare: false }, tmp), 'spliced modes + loss, 16 kHz', 'none');
});

test('RFC 8251 vectors 04, 06, 09 and 12 (SILK, hybrid, mode switches) pass opus_compare, bit-exact with libopus', { skip: haveRef && existsSync(vectorDirs.rfc8251) ? false : NO_REF }, (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'operarius-opus-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const nn of ['04', '06', '09', '12']) {
    const dir = vectorDirs.rfc8251;
    const r = check({ bit: join(dir, `testvector${nn}.bit`), rate: 48000, ch: nn === '12' ? 1 : 2, refDecs: [join(dir, `testvector${nn}.dec`), join(dir, `testvector${nn}m.dec`)] }, tmp);
    assertExact(r, `testvector${nn}`, 'any');
  }
});
