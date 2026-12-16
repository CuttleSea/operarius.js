// SPDX-License-Identifier: LGPL-3.0-or-later
//
// ogg-mutations.mjs — mutation check of the Gate 5 harness: deliberate
// breaks in the Ogg Opus reader and writer (ogg.js), the multistream
// decoder and encoder (multistream.js) and the surround paths of the CELT
// encoder must each make `node tools/ogg-reference.mjs --quick` fail.
// Test-harness helper only.
//
// Each mutation is applied to a copy of the library in a scratch directory
// (the working tree is never touched); its text must occur exactly once, so
// it lands where it is aimed. The unmutated copy must pass first; a mutated
// copy's gate run stops at its first failure.
//
// CLI: node tools/ogg-mutations.mjs [name...]

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** [name, area, file, from, to] */
export const MUTATIONS = [
  ['crc-polynomial', 'Ogg CRC', 'ogg.js', '(r << 1) ^ 0x04c11db7', '(r << 1) ^ 0x04c11db6'],
  ['lacing-end', 'Ogg lacing (reader)', 'ogg.js', 'if (pg.lacing[i] < 255) {', 'if (pg.lacing[i] <= 255) {'],
  ['page-sequence', 'Ogg page sequence', 'ogg.js', 'if (pg.sequence !== this.nextSeq)', 'if (false)'],
  ['pre-skip', 'pre-skip', 'ogg.js', 'this.discard = h.preSkip;', 'this.discard = 0;'],
  ['pre-skip-too-long', 'pre-skip', 'ogg.js', "if (eos && granule - this.pcmStart < h.preSkip) throw new OggOpusError('pre-skip longer than the stream');", ''],
  ['end-trim', 'end trimming', 'ogg.js', 'if (eos && granule - this.prevGp < duration) keep = granule - this.prevGp;', ''],
  ['granule-backwards', 'granule positions', 'ogg.js', '} else if (granule < this.prevGp) {', '} else if (granule < this.prevGp - 1) {'],
  ['output-gain', 'output gain', 'ogg.js', 'this.decoder.setGain(h.outputGain);', ''],
  ['head-length', 'OpusHead', 'ogg.js', 'if (version <= 1 && p.length > size)', 'if (version < 1 && p.length > size)'],
  ['tags-comment', 'OpusTags', 'ogg.js', 'comments.push(utf8.decode(p.subarray(o, o + len)));', 'comments.push(utf8.decode(p.subarray(o, o + len - 1)));'],
  ['writer-final-granule', 'writer granule', 'ogg.js', 'const granule = flags & FLAG_EOS ? this.preSkip + this.samples : this.encoded;', 'const granule = this.encoded;'],
  ['writer-page-duration', 'writer paging', 'ogg.js', 'this.pageSamples + samples > MAX_PAGE_SAMPLES', 'this.pageSamples + samples > 2 * MAX_PAGE_SAMPLES'],
  ['writer-lacing', 'Ogg lacing (writer)', 'ogg.js', 'while (len >= 255) {\n        lacing.push(255);', 'while (len > 255) {\n        lacing.push(255);'],
  ['ms-self-delimited', 'multistream decoder', 'multistream.js', 'decodeFec, s !== this.streams - 1);', 'decodeFec, false);'],
  ['ms-coupled-sides', 'multistream decoder', 'multistream.js', 'pcm[i * nbCh + chan] = buf[2 * i + side];', 'pcm[i * nbCh + chan] = buf[2 * i + 1 - side];'],
  ['ms-mask-min', 'surround analysis', 'multistream.js', 'maskLogE[NB_BANDS + i] = a < b ? a : b;', 'maskLogE[NB_BANDS + i] = a > b ? a : b;'],
  ['ms-lfe-ratio', 'surround rate allocation', 'multistream.js', 'const lfeRatio = 32;', 'const lfeRatio = 33;'],
  ['ms-channel-pos', 'surround analysis', 'multistream.js', 'pos.set([1, 2, 3, 1, 3, 1, 3, 0])', 'pos.set([1, 2, 3, 1, 3, 1, 3, 2])'],
  ['ms-cbr-last-stream', 'multistream CBR', 'multistream.js', 'if (b > 0) enc.setBitrate(b);', 'if (b > 0) enc.setBitrate(b - 8000);'],
  ['ms-reserve', 'multistream packing', 'multistream.js', 'currMax -= Math.max(0, 2 * (nbStreams - s - 1) - 1);', 'currMax -= Math.max(0, 2 * (nbStreams - s - 1));'],
  ['lfe-offset', 'CELT LFE', 'celt/celt_encoder.js', 'if (this.lfe) offsets[0] = Math.min(8, Math.trunc(effectiveBytes / 3));', 'if (this.lfe) offsets[0] = Math.min(8, Math.trunc(effectiveBytes / 4));'],
  // (Clamping qi from band 3 instead of 2 is equivalent here: the LFE path
  // already clamps band energies from band 2 to 1e-4 of band 0's.)
  ['lfe-decay', 'CELT LFE', 'celt/quant_bands.js', 'if (lfe) maxDecay = 3;', 'if (lfe) maxDecay = 4;'],
  ['surround-trim', 'CELT surround masking', 'celt/celt_encoder.js', 'surroundTrim = f(64 * diff);', 'surroundTrim = f(60 * diff);'],
  ['lfe-bandwidth', 'Opus bandwidth', 'encoder.js', 'celt.end = bw === OPUS_BANDWIDTH_NARROWBAND ? 13 :', 'celt.end = bw === OPUS_BANDWIDTH_NARROWBAND ? 14 :'],
];

const COPY = ['ogg.js', 'multistream.js', 'encoder.js', 'decoder.js', 'packet.js', 'core', 'celt', 'silk', 'tools'];

/**
 * Run the quick gate in dir; returns { status, firstFail }.
 * @param {string} dir
 * @param {boolean} [failFast] stop at the first failure (a mutated copy)
 */
function runGate(dir, failFast = false) {
  const r = spawnSync(process.execPath, [join(dir, 'tools', 'ogg-reference.mjs'), '--quick', ...(failFast ? ['--fail-fast'] : [])], { encoding: 'utf8', maxBuffer: 1 << 28, env: process.env });
  const out = r.stdout || '';
  const fail = out.split('\n').find((l) => /^FAIL/.test(l)) ?? (r.stderr || '').trim().split('\n').slice(-1)[0] ?? '';
  return { status: r.status, firstFail: fail.slice(0, 220), last: out.trim().split('\n').slice(-1)[0] ?? '' };
}

function main() {
  const want = process.argv.slice(2);
  const list = want.length ? MUTATIONS.filter((m) => want.includes(m[0])) : MUTATIONS;
  const dir = mkdtempSync(join(tmpdir(), 'operarius-oggmut-'));
  let survivors = 0;
  try {
    for (const f of COPY) cpSync(join(repo, f), join(dir, f), { recursive: true });
    const base = runGate(dir);
    console.log(`baseline (unmutated): exit ${base.status}  ${base.last}`);
    if (base.status !== 0) {
      console.log(`baseline fails: ${base.firstFail}`);
      process.exit(2);
    }
    for (const [name, area, file, from, to] of list) {
      const path = join(dir, file);
      const orig = readFileSync(path, 'utf8');
      const at = orig.indexOf(from);
      if (at < 0 || orig.indexOf(from, at + 1) >= 0) throw new Error(`${name}: text not found exactly once in ${file}`);
      writeFileSync(path, orig.slice(0, at) + to + orig.slice(at + from.length));
      if (readFileSync(path, 'utf8') === orig) throw new Error(`${name}: mutation did not change ${file}`);
      const r = runGate(dir, true);
      writeFileSync(path, orig);
      const caught = r.status !== 0;
      if (!caught) survivors++;
      console.log([caught ? 'CAUGHT' : 'SURVIVED', name, area, file, caught ? r.firstFail : r.last].join('\t'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`# ${list.length - survivors}/${list.length} mutations caught`);
  process.exit(survivors ? 1 : 0);
}

main();
