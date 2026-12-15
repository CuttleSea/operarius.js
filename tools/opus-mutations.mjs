// SPDX-License-Identifier: LGPL-3.0-or-later
//
// opus-mutations.mjs — mutation check of the Gate 3 harness: deliberate
// breaks in the SILK decoder, the hybrid layer, the mode transitions and the
// FEC path must each make `node tools/opus-reference.mjs --quick` fail.
// Test-harness helper only.
//
// Each mutation is applied to a copy of the library in a scratch directory
// (the working tree is never touched); its text must occur exactly once, so
// it lands where it is aimed. The unmutated copy must pass first; a mutated
// copy's gate run stops at its first failure.
//
// CLI: node tools/opus-mutations.mjs [name...]

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** [name, area, file, from, to] */
export const MUTATIONS = [
  ['ltp-rounding', 'SILK synthesis', 'silk/decoder.js', 'let ltpPredQ13 = 2;', 'let ltpPredQ13 = 0;'],
  ['nlsf-level-adjust', 'SILK NLSF dequantisation', 'silk/lpc.js', 'const NLSF_QUANT_LEVEL_ADJ_Q10 = 102;', 'const NLSF_QUANT_LEVEL_ADJ_Q10 = 103;'],
  ['stereo-pred', 'SILK stereo', 'silk/silk.js', '    predQ13[0] -= predQ13[1];\n', '\n'],
  ['resampler-allpass', 'SILK resampler', 'silk/resampler.js', '    Y = (out2 - S[5]) | 0;\n    X = smlawb(Y, Y, b2);', '    Y = (out2 - S[5]) | 0;\n    X = smulwb(Y, b2);'],
  ['plc-harmonic-att', 'SILK concealment', 'silk/decoder.js', 'const HARM_ATT_Q15 = Int16Array.of(32440, 31130);', 'const HARM_ATT_Q15 = Int16Array.of(32440, 31129);'],
  ['cng-gain-smoothing', 'SILK comfort noise', 'silk/decoder.js', 'const CNG_GAIN_SMTH_Q16 = 4634;', 'const CNG_GAIN_SMTH_Q16 = 4635;'],
  ['glue-slope', 'SILK concealment glue', 'silk/decoder.js', 'slopeQ16 <<= 2;', 'slopeQ16 <<= 1;'],
  ['hybrid-start-band', 'hybrid', 'decoder.js', 'if (mode !== MODE_CELT_ONLY) startBand = 17;', 'if (mode !== MODE_CELT_ONLY) startBand = 16;'],
  ['hybrid-accumulate', 'hybrid', 'celt/celt_decoder.js', 'pcm[y + j * C] = f(pcm[y + j * C] + f(SIG2RES * tmp));', 'pcm[y + j * C] = f(SIG2RES * tmp);'],
  ['redundancy-bytes', 'redundancy', 'decoder.js', 'dec.uint(256) + 2', 'dec.uint(256) + 1'],
  ['redundancy-fade', 'redundancy', 'decoder.js', 'smoothFade(redundantAudio, C * F2_5, pcm, po + C * F2_5, pcm, po + C * F2_5, F2_5, C, this.fs);', ''],
  ['fade-window', 'transitions', 'decoder.js', 'const w = f(WINDOW[i * inc] * WINDOW[i * inc]);', 'const w = WINDOW[i * inc];'],
  ['transition-length', 'transitions', 'decoder.js', 'if (audiosize >= F5) {', 'if (audiosize > F5) {'],
  // (Dropping `&& this.prevRedundancy` from this condition is an equivalent
  // mutation: where it differs, a CELT -> SILK redundant frame after a hybrid
  // packet, the redundant audio overwrites the silence frame's 2.5 ms and the
  // next CELT use resets the decoder first.)
  ['silence-fade', 'transitions', 'decoder.js', 'if (this.prevMode === MODE_HYBRID && !(redundancy && celtToSilk && this.prevRedundancy)) {', 'if (false) {'],
  ['celt-reset-on-switch', 'transitions', 'decoder.js', 'if (mode !== this.prevMode && this.prevMode > 0 && !this.prevRedundancy) celt.reset();', ''],
  ['fec-cond-coding', 'FEC', 'silk/silk.js', 'condCoding = cs[n].LBRR_flags[frameIndex - 1] ? CODE_CONDITIONALLY : CODE_INDEPENDENTLY;', 'condCoding = CODE_INDEPENDENTLY;'],
  ['fec-offset', 'FEC', 'decoder.js', 'pcm, this.channels * (frameSize - packetFrameSize), packetFrameSize, 1);', 'pcm, 0, packetFrameSize, 1);'],
  ['fec-lbrr-flags', 'FEC', 'silk/silk.js', 'for (let i = 0; i < cs[n].nFramesPerPacket; i++) cs[n].LBRR_flags[i] = (LBRRSymbol >> i) & 1;', 'for (let i = 0; i < cs[n].nFramesPerPacket; i++) cs[n].LBRR_flags[i] = (LBRRSymbol >> (cs[n].nFramesPerPacket - 1 - i)) & 1;'],
  ['decoder-gain', 'gain', 'decoder.js', 'f(6.48814081e-4)', 'f(6.5e-4)'],
];

const COPY = ['decoder.js', 'packet.js', 'core', 'celt', 'silk', 'tools'];

/**
 * Run the quick gate in dir; returns { status, firstFail }.
 * @param {string} dir
 * @param {boolean} [failFast] stop at the first failure (a mutated copy)
 */
function runGate(dir, failFast = false) {
  const r = spawnSync(process.execPath, [join(dir, 'tools', 'opus-reference.mjs'), '--quick', ...(failFast ? ['--fail-fast'] : [])], { encoding: 'utf8', maxBuffer: 1 << 28, env: process.env });
  const out = r.stdout || '';
  const fail = out.split('\n').find((l) => /^FAIL/.test(l)) ?? (r.stderr || '').trim().split('\n').slice(-1)[0] ?? '';
  return { status: r.status, firstFail: fail.slice(0, 220), last: out.trim().split('\n').slice(-1)[0] ?? '' };
}

function main() {
  const want = process.argv.slice(2);
  const list = want.length ? MUTATIONS.filter((m) => want.includes(m[0])) : MUTATIONS;
  const dir = mkdtempSync(join(tmpdir(), 'operarius-mut-'));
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
