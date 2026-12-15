// SPDX-License-Identifier: LGPL-3.0-or-later
//
// encoder-mutations.mjs — mutation check of the Gate 4 harness: deliberate
// breaks in the encoder (Opus layer, CELT analysis and decisions, energy
// and band quantisation, PVQ, MDCT, pitch, allocation) must each make
// `node tools/encoder-reference.mjs --quick` fail.
// Test-harness helper only.
//
// Each mutation is applied to a copy of the library in a scratch directory
// (the working tree is never touched); its text must occur exactly once, so
// it lands where it is aimed. The unmutated copy must pass first; a mutated
// copy's gate run stops at its first failure.
//
// CLI: node tools/encoder-mutations.mjs [name...]

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** [name, area, file, from, to] */
export const MUTATIONS = [
  ['toc-bandwidth', 'Opus TOC', 'encoder.js', 'toc = 0x80 | (tmp << 5) | (period << 3);', 'toc = 0x80 | (tmp << 4) | (period << 3);'],
  // (Breaking the padding-length bytes is an equivalent mutation here: in
  // CELT-only CBR the frame always fills its bytes, and a too-small frame is
  // at most 2 bytes, so only code 3 with no padding is ever written.)
  ['cbr-code3-count', 'Opus CBR padding', 'encoder.js', '  data[1] = 1;', '  data[1] = 2;'],
  ['dc-reject', 'Opus DC rejection', 'encoder.js', 'f(f(f(6.3) * cutoffHz) / FS)', 'f(f(f(6.4) * cutoffHz) / FS)'],
  ['stereo-width', 'Opus stereo width', 'encoder.js', '(equivRate - 14000))', '(equivRate - 13000))'],
  ['equiv-rate-overhead', 'Opus equivalent rate', 'encoder.js', 'if (frameRate > 50) equiv -= (40 * channels + 20) * (frameRate - 50);', 'if (frameRate > 50) equiv -= (40 * channels + 21) * (frameRate - 50);'],
  ['nonfinite-guard', 'Opus hostile-input guard', 'encoder.js', 'if (!(sum < f(1e9))) {', 'if (false) {'],
  ['transient-threshold', 'CELT transient analysis', 'celt/celt_encoder.js', 'isTransient = maskMetric > 200 ? 1 : 0;', 'isTransient = maskMetric > 220 ? 1 : 0;'],
  ['tf-estimate', 'CELT transient analysis', 'celt/celt_encoder.js', 'const t = f(f(0.0069) * tm) - 0.139;', 'const t = f(f(0.0069) * tm) - 0.14;'],
  ['tone-detect', 'CELT tone detection', 'celt/celt_encoder.js', 'if (toneishness > f(0.98) && toneFreq < f(0.026)) {', 'if (toneishness > f(0.98) && toneFreq < f(0.02)) {'],
  ['prefilter-threshold', 'CELT prefilter', 'celt/celt_encoder.js', 'if (nbAvailableBytes < 25) pfThreshold = f(pfThreshold + f(0.1));', 'if (nbAvailableBytes < 26) pfThreshold = f(pfThreshold + f(0.1));'],
  // (pitch_change, 1.26 x the last period, only feeds the tonality boost,
  // which needs the analysis that is off: equivalent.)
  ['prefilter-gain', 'CELT prefilter', 'celt/celt_encoder.js', 'gain1 = f(f(0.7) * gain1);', 'gain1 = f(f(0.71) * gain1);'],
  ['stereo-saving', 'CELT VBR target', 'celt/celt_encoder.js', 'const b = f(f(stereoSaving - f(0.1)) * (codedStereoDof << BITRES));', 'const b = f(f(stereoSaving - f(0.11)) * (codedStereoDof << BITRES));'],
  ['vbr-reservoir', 'CELT constrained VBR', 'celt/celt_encoder.js', 'if (this.constrainedVbr) this.vbrReservoir += target - vbrRate;', ''],
  ['intensity-rate', 'CELT intensity stereo', 'celt/celt_encoder.js', 'hysteresisDecision(f(Math.trunc(equivRate / 1000))', 'hysteresisDecision(f(Math.trunc(equivRate / 1001))'],
  ['theta-rounding', 'CELT band split angle', 'celt/bands_enc.js', 'itheta = (itheta * qn + 8192) >> 14;', 'itheta = (itheta * qn + 8191) >> 14;'],
  ['spread-decision', 'CELT spreading', 'celt/bands_enc.js', 'if (sum < 256) return SPREAD_NORMAL;', 'if (sum < 300) return SPREAD_NORMAL;'],
  ['tapset-decision', 'CELT spreading', 'celt/bands_enc.js', 'if (hfSum > 22) st.tapsetDecision = 2;', 'if (hfSum > 21) st.tapsetDecision = 2;'],
  ['coarse-rounding', 'CELT coarse energy', 'celt/quant_bands.js', 'let qi = Math.floor(f(0.5 + fv));', 'let qi = Math.floor(fv);'],
  // (Dropping intraBias from the two-pass choice is an equivalent mutation:
  // it is 0 unless OPUS_SET_PACKET_LOSS_PERC is set, which OpusEncoder does
  // not offer.)
  ['two-pass-choice', 'CELT coarse energy', 'celt/quant_bands.js', 'if (twoPass && (badness1 < badness2 ||', 'if (twoPass && (badness1 <= badness2 ||'],
  ['fine-quant', 'CELT fine energy', 'celt/quant_bands.js', 'let q2 = Math.floor(f(f(error[k] + 0.5) * extra));', 'let q2 = Math.floor(f(error[k] * extra));'],
  ['finalise-offset', 'CELT energy finalisation', 'celt/quant_bands.js', 'enc.bits(q2, 1);\n        const offset = f(f(f(q2 - 0.5)', 'enc.bits(q2, 1);\n        const offset = f(f(f(q2 - 0.25)'],
  ['pvq-projection', 'PVQ search (shipped)', 'celt/vq.js', 'const rcp = f(f(K + f(0.8)) * f(1 / sum));', 'const rcp = f(f(K + f(0.7)) * f(1 / sum));'],
  ['pvq-compare', 'PVQ search (shipped)', 'celt/vq.js', 'if (f(bestDen * Rxy) > f(Ryy * bestNum)) {', 'if (f(bestDen * Rxy) >= f(Ryy * bestNum)) {'],
  ['pulse-index', 'PVQ codeword', 'celt/cwrs.js', 'if (y[yo + j] < 0) i = (i + pvqU(n - j, k + 1)) >>> 0;', 'if (y[yo + j] < 0) i = (i + pvqU(n - j, k)) >>> 0;'],
  ['mdct-fold', 'forward MDCT', 'celt/mdct.js', 'fbuf[yp++] = f(f(inp[xp1] * window[wp1]) - f(inp[xp2 - N2] * window[wp2]));', 'fbuf[yp++] = f(f(inp[xp1] * window[wp1]) + f(inp[xp2 - N2] * window[wp2]));'],
  ['pitch-doubling', 'pitch search', 'celt/pitch.js', 'thresh = f(0.3) > thresh ? f(0.3) : thresh;', 'thresh = f(0.32) > thresh ? f(0.32) : thresh;'],
  ['skip-threshold', 'allocation (encoder skip)', 'celt/rate.js', 'const depthThreshold = codedBands > 17 ? (j < prev ? 7 : 9) : 0;', 'const depthThreshold = codedBands > 17 ? (j < prev ? 7 : 8) : 0;'],
];

const COPY = ['encoder.js', 'decoder.js', 'packet.js', 'core', 'celt', 'silk', 'tools'];

/**
 * Run the quick gate in dir; returns { status, firstFail }.
 * @param {string} dir
 * @param {boolean} [failFast] stop at the first failure (a mutated copy)
 */
function runGate(dir, failFast = false) {
  const r = spawnSync(process.execPath, [join(dir, 'tools', 'encoder-reference.mjs'), '--quick', ...(failFast ? ['--fail-fast'] : [])], { encoding: 'utf8', maxBuffer: 1 << 28, env: process.env });
  const out = r.stdout || '';
  const fail = out.split('\n').find((l) => /^FAIL/.test(l)) ?? (r.stderr || '').trim().split('\n').slice(-1)[0] ?? '';
  return { status: r.status, firstFail: fail.slice(0, 220), last: out.trim().split('\n').slice(-1)[0] ?? '' };
}

function main() {
  const want = process.argv.slice(2);
  const list = want.length ? MUTATIONS.filter((m) => want.includes(m[0])) : MUTATIONS;
  const dir = mkdtempSync(join(tmpdir(), 'operarius-encmut-'));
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
