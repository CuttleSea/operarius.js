// SPDX-License-Identifier: LGPL-3.0-or-later
//
// encoder51-mutations.mjs — mutation check of the Gate 5.1 harness:
// deliberate breaks in the Stage 5.1 code (the Opus layer's mode, bandwidth
// and stereo decisions, the hybrid rate split and mode-switch redundancy,
// CELT's hybrid branches, the SILK encoder, the multistream surround
// changes and the live Ogg reader) must each make
// `node tools/encoder51-reference.mjs --quick` fail.
// Test-harness helper only.
//
// Each mutation is applied to a copy of the library in a scratch directory
// (the working tree is never touched); its text must occur exactly once, so
// it lands where it is aimed. The unmutated copy must pass first; a mutated
// copy's gate run stops at its first failure.
//
// CLI: node tools/encoder51-mutations.mjs [name...]

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** [name, area, file, from, to] */
export const MUTATIONS = [
  ['toc-silk', 'Opus TOC (SILK)', 'encoder.js', 'toc = ((bandwidth - OPUS_BANDWIDTH_NARROWBAND) << 5) | ((period - 2) << 3);', 'toc = ((bandwidth - OPUS_BANDWIDTH_NARROWBAND) << 5) | ((period - 1) << 3);'],
  ['toc-hybrid', 'Opus TOC (hybrid)', 'encoder.js', 'toc = 0x60 | ((bandwidth - OPUS_BANDWIDTH_SUPERWIDEBAND) << 4)', 'toc = 0x70 | ((bandwidth - OPUS_BANDWIDTH_SUPERWIDEBAND) << 4)'],
  ['mode-threshold', 'Opus mode decision', 'encoder.js', 'const MODE_THRESHOLDS = [[64000, 10000], [44000, 10000]];', 'const MODE_THRESHOLDS = [[64000, 10000], [44000, 11000]];'],
  ['mode-hysteresis', 'Opus mode decision', 'encoder.js', 'if (this.prevMode === MODE_CELT_ONLY) threshold -= 4000;', 'if (this.prevMode === MODE_CELT_ONLY) threshold -= 3000;'],
  ['stereo-bandwidth', 'Opus bandwidth decision', 'encoder.js', 'const STEREO_MUSIC_BANDWIDTH_THRESHOLDS = [9000, 700, 9000, 700, 11000, 1000, 12000, 2000];', 'const STEREO_MUSIC_BANDWIDTH_THRESHOLDS = [9000, 700, 9000, 700, 11000, 1000, 12500, 2000];'],
  ['stereo-threshold', 'Opus stereo decision', 'encoder.js', 'const STEREO_MUSIC_THRESHOLD = 17000;', 'const STEREO_MUSIC_THRESHOLD = 18000;'],
  ['hybrid-silk-rate-swb', 'hybrid rate split', 'encoder.js', 'if (bandwidth === OPUS_BANDWIDTH_SUPERWIDEBAND) silkRate += 300;', 'if (bandwidth === OPUS_BANDWIDTH_SUPERWIDEBAND) silkRate += 200;'],
  ['hybrid-silk-rate-stereo', 'hybrid rate split', 'encoder.js', 'if (channels === 2 && rate >= 12000) silkRate -= 1000;', 'if (channels === 2 && rate >= 12000) silkRate -= 900;'],
  ['hybrid-hb-gain', 'hybrid high-band gain', 'encoder.js', 'HBGain = f(1 - celtExp2(f(-celtRate * f(1 / 1024))));', 'HBGain = f(1 - celtExp2(f(-celtRate * f(1 / 2048))));'],
  ['redundancy-rate', 'mode-switch redundancy', 'encoder.js', 'redundancyRate = Math.trunc((3 * redundancyRate) / 2);', 'redundancyRate = Math.trunc((5 * redundancyRate) / 4);'],
  ['celt-weak-transients', 'CELT in hybrid', 'celt/celt_encoder.js', 'effectiveBytes < 15 && this.silkInfo.signalType !== 2 ? 1 : 0;', 'effectiveBytes < 16 && this.silkInfo.signalType !== 2 ? 1 : 0;'],
  ['celt-hybrid-tf', 'CELT in hybrid', 'celt/celt_encoder.js', '} else if (hybrid && effectiveBytes < 15 && this.silkInfo.signalType !== 2) {', '} else if (hybrid && effectiveBytes < 14 && this.silkInfo.signalType !== 2) {'],
  ['celt-hybrid-vbr', 'CELT in hybrid', 'celt/celt_encoder.js', 'else baseTarget = Math.max(0, vbrRate - ((9 * C + 4) << BITRES));', 'else baseTarget = Math.max(0, vbrRate - ((9 * C + 5) << BITRES));'],
  ['celt-hybrid-offset', 'CELT in hybrid', 'celt/celt_encoder.js', 'if (this.silkInfo.offset < 100) target += (12 << BITRES) >> (3 - LM);', 'if (this.silkInfo.offset < 100) target += (11 << BITRES) >> (3 - LM);'],
  ['silk-vad', 'SILK VAD', 'silk/enc_fixed.js', 'const VAD_SNR_FACTOR_Q16 = 45000;', 'const VAD_SNR_FACTOR_Q16 = 46000;'],
  ['silk-gains', 'SILK gain quantisation', 'silk/enc_fixed.js', 'ind[k] = smulwb(SCALE_Q16, lin2log(gainQ16[k]) - GAIN_OFFSET);', 'ind[k] = smulwb(SCALE_Q16, lin2log(gainQ16[k]) - GAIN_OFFSET + 40);'],
  ['silk-nlsf-mu', 'SILK NLSF quantisation', 'silk/enc_fixed.js', 'let muQ20 = smlawb(3146, -268434, psEncC.speech_activity_Q8);', 'let muQ20 = smlawb(3246, -268434, psEncC.speech_activity_Q8);'],
  ['silk-stereo-rates', 'SILK stereo', 'silk/enc_fixed.js', 'midSideRates[0] = div32VarQ(totalRateBps, 851968 + frac3Q16, 16 + 3);', 'midSideRates[0] = div32VarQ(totalRateBps, 861968 + frac3Q16, 16 + 3);'],
  ['silk-lambda', 'SILK rate-distortion', 'silk/enc_float.js', 'const LAMBDA_OFFSET = f(1.2);', 'const LAMBDA_OFFSET = f(1.25);'],
  ['silk-shaping', 'SILK noise shaping', 'silk/enc_float.js', 'const LOW_FREQ_SHAPING = f(4.0);', 'const LOW_FREQ_SHAPING = f(4.5);'],
  ['silk-nsq-deldec', 'SILK NSQ (delayed decision)', 'silk/nsq.js', '        q1Q10 = (q1Q0 << 10) - QUANT_LEVEL_ADJUST_Q10;\n        q1Q10 = q1Q10 + offsetQ10;\n        q2Q10 = q1Q10 + 1024;', '        q1Q10 = (q1Q0 << 10) - QUANT_LEVEL_ADJUST_Q10;\n        q1Q10 = q1Q10 + offsetQ10;\n        q2Q10 = q1Q10 + 1023;'],
  ['ms-coupled-celt', 'multistream surround', 'multistream.js', '          enc.userForcedMode = MODE_CELT_ONLY;\n          enc.forceChannels = 2;', '          enc.forceChannels = 2;'],
  ['ms-surround-frames', 'multistream surround', 'multistream.js', 'for (let i = 0; i < NB_BANDS; i++) bandE[i] = bandE[i] > tmpE[i] ? bandE[i] : tmpE[i];', 'for (let i = 0; i < NB_BANDS; i++) bandE[i] = tmpE[i];'],
  ['live-duplicate', 'live reader', 'ogg.js', '    if (d >= 0x80000000) {', '    if (false) {'],
  ['live-gap-conceal', 'live reader', 'ogg.js', 'if (lostBefore || unknown > 0) lead = gap;', 'if (unknown > 0) lead = gap;'],
  ['live-first-page-lost', 'live reader', 'ogg.js', 'lead = Math.max(0, granule - known);', 'lead = 0;'],
  ['live-end-trim', 'live reader', 'ogg.js', 'if (eos && granule - link.prevGp < keep) keep = Math.max(0, granule - link.prevGp);', ''],
  ['live-lost-packet-start', 'live reader', 'ogg.js', 'if (continued && link.partial.length === 0) {', 'if (false) {'],
  ['live-preskip', 'live reader', 'ogg.js', 'const pre = Math.min(link.discard, keep - trim);', 'const pre = 0;'],
];

const COPY = ['encoder.js', 'decoder.js', 'packet.js', 'multistream.js', 'ogg.js', 'core', 'celt', 'silk', 'tools'];

/**
 * Run the quick gate in dir; returns { status, firstFail }.
 * @param {string} dir
 * @param {boolean} [failFast] stop at the first failure (a mutated copy)
 */
function runGate(dir, failFast = false) {
  const r = spawnSync(process.execPath, [join(dir, 'tools', 'encoder51-reference.mjs'), '--quick', ...(failFast ? ['--fail-fast'] : [])], { encoding: 'utf8', maxBuffer: 1 << 28, env: process.env });
  const out = r.stdout || '';
  const fail = out.split('\n').find((l) => /^FAIL/.test(l)) ?? (r.stderr || '').trim().split('\n').slice(-1)[0] ?? '';
  return { status: r.status, firstFail: fail.slice(0, 220), last: out.trim().split('\n').slice(-1)[0] ?? '' };
}

function main() {
  const want = process.argv.slice(2);
  const list = want.length ? MUTATIONS.filter((m) => want.includes(m[0])) : MUTATIONS;
  const dir = mkdtempSync(join(tmpdir(), 'operarius-enc51mut-'));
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
