// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Reference harness checks. They need the libopus reference built by
// tools/fetch-reference.sh (in $OPERARIUS_REF, default ./reference) and
// SKIP — never fail — when it is absent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBitstream, summarise } from '../tools/opus-bitstream.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ref = resolve(process.env.OPERARIUS_REF ?? join(repo, 'reference'));
const demo = join(ref, 'build', 'opus_demo');
const compare = join(ref, 'build', 'opus_compare');
const haveBuild = existsSync(demo) && existsSync(compare);
const vectors = join(ref, 'vectors', 'rfc8251.dir');
const manifestPath = join(ref, 'streams', 'manifest.json');
const NO_REF = `no reference in ${ref} — run tools/fetch-reference.sh`;

test('libopus reference encodes and decodes (opus_demo round trip)', { skip: haveBuild ? false : NO_REF }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'operarius-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 1 s of a 440 Hz tone, 48 kHz stereo s16le.
  const n = 48000;
  const pcm = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const s = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 48000));
    pcm.writeInt16LE(s, i * 4);
    pcm.writeInt16LE(s, i * 4 + 2);
  }
  writeFileSync(join(dir, 'in.pcm'), pcm);
  const enc = spawnSync(demo, ['-e', 'audio', '48000', '2', '64000', join(dir, 'in.pcm'), join(dir, 'a.bit')], { encoding: 'utf8' });
  assert.equal(enc.status, 0, enc.stderr);
  const s = summarise(readBitstream(join(dir, 'a.bit')));
  assert.equal(s.malformed, 0);
  // 20 ms frames; opus_demo also encodes the zero-padded final frame.
  assert.ok(s.packets >= 50, `${s.packets} packets`);
  // opus_demo checks the decoder's final range against the encoder's for every packet.
  const dec = spawnSync(demo, ['-d', '48000', '2', join(dir, 'a.bit'), join(dir, 'out.pcm')], { encoding: 'utf8' });
  assert.equal(dec.status, 0, dec.stderr);
  assert.doesNotMatch(dec.stderr, /mismatch|error/i);
  assert.equal(statSync(join(dir, 'out.pcm')).size, s.packets * 960 * 4);
});

test('official RFC 8251 test vector 01 passes opus_compare', { skip: haveBuild && existsSync(vectors) ? false : NO_REF }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'operarius-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'out.pcm');
  const dec = spawnSync(demo, ['-d', '48000', '2', '-ignore_extensions', join(vectors, 'testvector01.bit'), out], { encoding: 'utf8' });
  assert.equal(dec.status, 0, dec.stderr);
  const cmp = spawnSync(compare, ['-s', '-r', '48000', join(vectors, 'testvector01.dec'), out], { encoding: 'utf8' });
  assert.equal(cmp.status, 0, cmp.stderr);
  assert.match(cmp.stderr + cmp.stdout, /PASSES/);
});

test('generated streams cover every TOC configuration, mono and stereo', { skip: existsSync(manifestPath) ? false : `no ${manifestPath} — run tools/gen-streams.mjs` }, () => {
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(m.failures, []);
  const seen = new Set(m.streams.flatMap((/** @type {any} */ s) => Object.keys(s.summary.cells)));
  const want = [];
  for (const bw of ['NB', 'MB', 'WB']) for (const f of [10, 20, 40, 60]) want.push(`SILK/${bw}/${f}`);
  for (const bw of ['SWB', 'FB']) for (const f of [10, 20]) want.push(`Hybrid/${bw}/${f}`);
  for (const bw of ['NB', 'WB', 'SWB', 'FB']) for (const f of [2.5, 5, 10, 20]) want.push(`CELT/${bw}/${f}`);
  assert.equal(want.length, 32);
  const missing = want.flatMap((w) => ['mono', 'stereo'].map((c) => `${w}/${c}`)).filter((k) => !seen.has(k));
  assert.deepEqual(missing, []);
});
