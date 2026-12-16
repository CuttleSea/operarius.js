// SPDX-License-Identifier: LGPL-3.0-or-later
//
// ogg-limits.mjs — resource limits of the Ogg Opus readers (ogg.js) on
// crafted streams: the Stage 6.1 security check's reproducers (a live
// stream whose gaps ask for seconds of concealment per 28-byte page; one
// valid page of 120 ms packets on many channels; a stream of links that
// each make many decoders; a short file that decodes to hours). Each case
// runs in its own Node process, so that its peak RSS is its own; the
// bounds are checked against the input size. Test-harness helper only: it
// is not part of the library. Used by test/ogg-limits.test.js and Gate 5
// (tools/ogg-reference.mjs). All streams are generated here (no audio);
// the two reproducer files are test/fixtures/live-gap2.opus and
// live-gap255.opus.
//
// CLI: node tools/ogg-limits.mjs <case>   (prints one JSON line)
//      node tools/ogg-limits.mjs --all     (every case, checked)

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { OggOpus, oggCrc, writeOpusHead, writeOpusTags } from '../ogg.js';

const self = fileURLToPath(import.meta.url);
const fixtures = new URL('../test/fixtures/', import.meta.url);

/** Concealment budget per input byte (channel-samples), as in ogg.js. */
const CONCEAL_PER_BYTE = 256;
/** The most real concealment per gap, as in ogg.js. */
const CONCEAL_PLC_MAX = 5760;

/**
 * One page.
 * @param {number} flags @param {number} granule @param {number} serial @param {number} seq
 * @param {Uint8Array[]} packets
 */
function page(flags, granule, serial, seq, packets) {
  /** @type {number[]} */
  const lacing = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) {
      lacing.push(255);
      n -= 255;
    }
    lacing.push(n);
  }
  let body = 0;
  for (const p of packets) body += p.length;
  const out = new Uint8Array(27 + lacing.length + body);
  const v = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]);
  v.setUint32(6, granule % 0x100000000, true);
  v.setUint32(10, Math.floor(granule / 0x100000000), true);
  v.setUint32(14, serial, true);
  v.setUint32(18, seq, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let o = 27 + lacing.length;
  for (const p of packets) {
    out.set(p, o);
    o += p.length;
  }
  v.setUint32(22, oggCrc(out), true);
  return out;
}

/** @param {Uint8Array[]} parts */
function cat(parts) {
  let n = 0;
  for (const x of parts) n += x.length;
  const o = new Uint8Array(n);
  let k = 0;
  for (const x of parts) {
    o.set(x, k);
    k += x.length;
  }
  return o;
}

/** An OpusHead: family 0 for 1-2 channels, else family 255 with one uncoupled stream per channel. @param {number} ch */
function head(ch) {
  if (ch <= 2) return writeOpusHead({ version: 1, channels: ch, preSkip: 0, inputSampleRate: 48000, outputGain: 0, family: 0, streams: 1, coupled: ch - 1, mapping: new Uint8Array(0) });
  const m = Uint8Array.from({ length: ch }, (_, i) => i);
  return writeOpusHead({ version: 1, channels: ch, preSkip: 0, inputSampleRate: 48000, outputGain: 0, family: 255, streams: ch, coupled: 0, mapping: m });
}
const TAGS = writeOpusTags({ vendor: 'x', comments: [] });

/**
 * A 120 ms packet of 2 bytes per stream: CELT 2.5 ms (config 16), code 3,
 * 48 frames of 0 bytes (all streams but the last self-delimited).
 * @param {number} streams
 */
function plcPacket(streams) {
  /** @type {Uint8Array[]} */
  const parts = [];
  for (let s = 0; s < streams - 1; s++) parts.push(Uint8Array.of((16 << 3) | 3, 48, 0));
  parts.push(Uint8Array.of((16 << 3) | 3, 48));
  return cat(parts);
}

/** One valid page holding as many 120 ms packets as fit. @param {number} ch @param {number} serial @param {number} seq @param {number} flags @param {number} g0 */
function plcPage(ch, serial, seq, flags, g0) {
  const pk = plcPacket(ch <= 2 ? 1 : ch);
  const n = Math.floor(255 / Math.ceil((pk.length + 1) / 255));
  return page(flags, g0 + n * 5760, serial, seq, Array.from({ length: n }, () => pk));
}

/**
 * A live stream whose pages each claim 10 s more audio, with one lost page
 * before each (the sequence numbers skip one): every gap is a real loss.
 * @param {number} ch @param {number} gaps @param {number} padding bytes of pages of another logical stream first
 */
function lostGaps(ch, gaps, padding) {
  const serial = 1234;
  /** @type {Uint8Array[]} */
  const parts = [page(2, 0, serial, 0, [head(ch)]), page(0, 0, serial, 1, [TAGS])];
  // Pages of another logical stream (ignored by the reader) earn budget like any valid page.
  for (let k = 0, o = 0; o < padding; k++) {
    const p = page(0, 0, 999, k, [new Uint8Array(250)]);
    parts.push(p);
    o += p.length;
  }
  parts.push(page(0, 960, serial, 2, [ch <= 2 ? Uint8Array.of(0xfc, 0xff, 0xfe) : plcPacket(ch)]));
  for (let k = 0; k < gaps; k++) parts.push(page(0, 960 + (k + 1) * 480000, serial, 4 + 2 * k, [ch <= 2 ? Uint8Array.of(0xfc, 0xff, 0xfe) : plcPacket(ch)]));
  return cat(parts);
}

/** Links that each start a layout of ch streams and carry one audio page. @param {number} ch @param {number} links */
function linkChurn(ch, links) {
  /** @type {Uint8Array[]} */
  const parts = [];
  for (let k = 0; k < links; k++) parts.push(page(2, 0, 1000 + k, 0, [head(ch)]), page(0, 120, 1000 + k, 1, [plcPacket(ch)]));
  return cat(parts);
}

/**
 * A live stereo stream of pages of 255 packets that announce 120 ms each
 * (code 3, 48 frames) but do not decode (padding beyond the packet).
 * @param {number} pages
 */
function undecodable(pages) {
  const serial = 88;
  /** @type {Uint8Array[]} */
  const parts = [page(2, 0, serial, 0, [head(2)]), page(0, 0, serial, 1, [TAGS])];
  const pk = Uint8Array.of((16 << 3) | 3 | 4, 0x40 | 48, 255);
  for (let k = 0; k < pages; k++) parts.push(page(0, (k + 1) * 255 * 5760, serial, 2 + k, Array.from({ length: 255 }, () => pk)));
  return cat(parts);
}

/** A stereo file of 2-byte 120 ms packets, pages of 255 packets (30.6 s each). @param {number} pages */
function longFile(pages) {
  const serial = 77;
  /** @type {Uint8Array[]} */
  const parts = [page(2, 0, serial, 0, [head(2)]), page(0, 0, serial, 1, [TAGS])];
  const pk = Uint8Array.of((16 << 3) | 3 | 4, 48); // stereo flag set
  for (let k = 0; k < pages; k++) parts.push(page(k === pages - 1 ? 4 : 0, (k + 1) * 255 * 5760, serial, 2 + k, Array.from({ length: 255 }, () => pk)));
  return cat(parts);
}

/**
 * The cases: the input, the reader and its options.
 * @type {Record<string, { make: () => Uint8Array, reader: 'live' | 'strict' | 'decode', opts?: object, heavy?: boolean }>}
 */
export const LIMIT_CASES = {
  'live-gap2-file': { make: () => new Uint8Array(readFileSync(new URL('live-gap2.opus', fixtures))), reader: 'live' },
  'live-gap255-file': { make: () => new Uint8Array(readFileSync(new URL('live-gap255.opus', fixtures))), reader: 'live' },
  'live-gap255-file/255': { make: () => new Uint8Array(readFileSync(new URL('live-gap255.opus', fixtures))), reader: 'live', opts: { maxChannels: 255 } },
  'live-lost-gaps2': { make: () => lostGaps(2, 20, 0), reader: 'live' },
  'live-lost-gaps8': { make: () => lostGaps(8, 20, 0), reader: 'live' },
  'live-undecodable2': { make: () => undecodable(10), reader: 'live' },
  'live-lost-gaps255/255': { make: () => lostGaps(255, 3, 6000), reader: 'live', opts: { maxChannels: 255 } },
  'strict-plc255': { make: () => cat([page(2, 0, 5, 0, [head(255)]), page(0, 0, 5, 1, [TAGS]), plcPage(255, 5, 2, 4, 0)]), reader: 'strict' },
  'strict-plc255/255': { make: () => cat([page(2, 0, 5, 0, [head(255)]), page(0, 0, 5, 1, [TAGS]), plcPage(255, 5, 2, 4, 0)]), reader: 'strict', opts: { maxChannels: 255 }, heavy: true },
  'strict-plc32/32': { make: () => cat([page(2, 0, 5, 0, [head(32)]), page(0, 0, 5, 1, [TAGS]), plcPage(32, 5, 2, 4, 0)]), reader: 'strict', opts: { maxChannels: 32 } },
  'live-plc32/32': { make: () => cat([page(2, 0, 5, 0, [head(32)]), page(0, 0, 5, 1, [TAGS]), plcPage(32, 5, 2, 4, 0)]), reader: 'live', opts: { maxChannels: 32 } },
  'decode-plc32/32': { make: () => cat([page(2, 0, 5, 0, [head(32)]), page(0, 0, 5, 1, [TAGS]), plcPage(32, 5, 2, 4, 0)]), reader: 'decode', opts: { maxChannels: 32 } },
  'decode-long-stereo': { make: () => longFile(30), reader: 'decode' },
  'link-churn255': { make: () => linkChurn(255, 50), reader: 'live' },
  'link-churn255/255': { make: () => linkChurn(255, 50), reader: 'live', opts: { maxChannels: 255 } },
};

/**
 * This process's peak RSS in bytes: VmHWM on Linux (reset by exec, unlike
 * getrusage's maxrss, which a child inherits from the process that spawned
 * it), else resourceUsage().maxRSS.
 */
function peakRss() {
  try {
    const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'));
    if (m) return Number(m[1]) * 1024;
  } catch {
    // not Linux
  }
  return process.resourceUsage().maxRSS * 1024;
}

/**
 * Run one case in this process and measure it.
 * @param {string} name
 */
function runHere(name) {
  const c = LIMIT_CASES[name];
  if (!c) throw new Error(`unknown case ${name}`);
  const bytes = c.make();
  const rssStart = process.memoryUsage().rss;
  const t0 = performance.now();
  let channels = 0;
  let samples = 0; // audio samples per channel output
  let gap = 0; // samples per channel in 'gap' events
  let maxConcealedPerEvent = 0;
  let audioEvents = 0;
  /** @type {object | null} */
  let stats = null;
  let threw = '';
  try {
    if (c.reader === 'live') {
      const rd = new OggOpus.LiveReader(c.opts);
      for (const ev of rd.push(bytes)) {
        if (ev.type === 'audio') {
          channels = ev.pcm.length;
          samples += ev.pcm[0].length;
          audioEvents++;
          maxConcealedPerEvent = Math.max(maxConcealedPerEvent, ev.concealed);
        } else if (ev.type === 'gap') gap += ev.samples;
      }
      rd.end();
      stats = rd.stats;
    } else if (c.reader === 'strict') {
      const rd = new OggOpus.Reader(c.opts);
      for (const b of rd.push(bytes)) {
        channels = b.length;
        samples += b[0].length;
      }
      rd.end();
    } else {
      const r = OggOpus.decode(bytes, c.opts);
      channels = r.channels.length;
      samples = r.channels[0].length;
    }
  } catch (e) {
    threw = `${/** @type {Error} */ (e).name}: ${/** @type {Error} */ (e).message}`;
  }
  const ms = performance.now() - t0;
  const maxRss = peakRss();
  return {
    case: name, bytes: bytes.length, channels, samples, gap, audioEvents, maxConcealedPerEvent, stats, threw,
    ms: Math.round(ms), rssStartMB: Math.round(rssStart / 1048576), peakMB: Math.round(maxRss / 1048576),
    growthMB: Math.round((maxRss - rssStart) / 1048576), outputMB: Math.round((samples * channels * 4) / 1048576),
  };
}

/**
 * Run one case in its own process.
 * @param {string} name
 * @returns {ReturnType<typeof runHere>}
 */
export function runLimitCase(name) {
  const r = spawnSync(process.execPath, [self, name], { encoding: 'utf8', maxBuffer: 1 << 20 });
  if (r.status !== 0) throw new Error(`ogg-limits ${name}: exit ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

/**
 * Check a case's result against its bounds; '' if it holds.
 * @param {ReturnType<typeof runHere>} r
 */
export function checkLimitCase(r) {
  const fails = [];
  const st = /** @type {Record<string, number> | null} */ (r.stats);
  // Memory: what the case adds beyond its output (one copy of the output at
  // most; link churn also makes up to 255 decoders per link it decodes).
  const extraMB = r.case.startsWith('link-churn') ? 192 : 64;
  if (r.growthMB > 1.25 * r.outputMB + extraMB) fails.push(`peak RSS grew ${r.growthMB} MB for ${r.outputMB} MB of output`);
  if (st) {
    // Concealment: within the budget the input earned, at most 120 ms per gap.
    const C = Math.max(1, r.channels);
    if (st.samplesConcealed * C > CONCEAL_PER_BYTE * r.bytes) fails.push(`${st.samplesConcealed} samples x ${C} channels concealed from ${r.bytes} bytes`);
    // (per gap; each packet that does not decode is concealed on its own, up to 120 ms)
    if (r.maxConcealedPerEvent > CONCEAL_PLC_MAX && r.case !== 'live-undecodable2') fails.push(`${r.maxConcealedPerEvent} samples concealed in one event`);
  }
  switch (r.case) {
    case 'live-gap2-file':
    case 'live-gap255-file/255':
      // Empty packets on pages with no page lost: no concealment at all.
      if (st && st.samplesConcealed + st.samplesGap !== 0) fails.push(`concealed ${st.samplesConcealed}, gap ${st.samplesGap}: empty packets filled a gap`);
      break;
    case 'live-gap255-file':
    case 'link-churn255':
      if (r.samples !== 0 || (st && st.pagesIgnored === 0)) fails.push('a 255-channel link was read with maxChannels 8');
      break;
    case 'live-lost-gaps2':
    case 'live-lost-gaps8':
    case 'live-lost-gaps255/255':
      // The timeline keeps its length: 10 s per lost gap, as audio or 'gap' events.
      if (st && st.samplesGap === 0) fails.push('no gap event');
      if (r.samples + r.gap < (r.case === 'live-lost-gaps255/255' ? 3 : 20) * 480000) fails.push(`timeline ${r.samples + r.gap} samples`);
      // Audio: what the pages' packets hold (120 ms each at most) plus the concealment.
      if (st && r.samples > st.samplesConcealed + 21 * 5760) fails.push(`${r.samples} samples of audio made`);
      break;
    case 'live-undecodable2':
      // Packets that do not decode are concealed within the budget; the rest
      // is a 'gap' event, never made: the audio is what the budget paid for.
      if (st && (st.packetsLost === 0 || st.samplesBudgetLimited === 0)) fails.push(`packets lost ${st.packetsLost}, budget-limited ${st.samplesBudgetLimited}`);
      if (st && r.samples !== st.samplesConcealed) fails.push(`${r.samples} samples of audio for ${st.samplesConcealed} concealed`);
      if (st && (r.gap !== st.samplesGap || r.samples + r.gap !== 10 * 255 * 5760)) fails.push(`gap ${r.gap} (stats ${st.samplesGap}), timeline ${r.samples + r.gap}`);
      if (r.samples * r.channels > CONCEAL_PER_BYTE * r.bytes) fails.push(`${r.samples} samples x ${r.channels} channels of audio from ${r.bytes} bytes`);
      break;
    case 'strict-plc255':
      if (!/maxChannels/.test(r.threw)) fails.push(`not refused (${r.threw || 'read'})`);
      break;
    case 'decode-long-stereo':
      if (!/maxSamples/.test(r.threw)) fails.push(`not refused (${r.threw || 'decoded'})`);
      if (r.ms > 5000) fails.push(`${r.ms} ms to refuse`);
      break;
    case 'strict-plc255/255':
    case 'strict-plc32/32':
    case 'live-plc32/32':
    case 'decode-plc32/32':
      if (r.threw || r.samples === 0) fails.push(`not read (${r.threw})`);
      break;
    case 'link-churn255/255': {
      // Decoders for 255 streams cost 255 x 4800 channel-samples of budget.
      const most = Math.floor((CONCEAL_PER_BYTE * r.bytes) / (255 * 4800)) + 1;
      if (r.audioEvents > most) fails.push(`${r.audioEvents} links decoded, the budget allows ${most}`);
      if (st && st.pagesBudgetLimited === 0) fails.push('no page budget-limited');
      break;
    }
    default:
  }
  if (r.ms > 20000) fails.push(`${r.ms} ms`);
  if (r.threw && !/OggOpusError/.test(r.threw)) fails.push(`threw ${r.threw}`);
  return fails.join('; ');
}

if (process.argv[1] === self) {
  const arg = process.argv[2];
  if (arg === '--all') {
    let bad = 0;
    for (const name of Object.keys(LIMIT_CASES)) {
      const r = runLimitCase(name);
      const f = checkLimitCase(r);
      if (f) bad++;
      console.log(`${f ? 'FAIL' : 'ok  '} ${name}: ${r.bytes} B, ${r.channels} ch, ${(r.samples / 48000).toFixed(2)} s audio + ${(r.gap / 48000).toFixed(2)} s gap, ${r.ms} ms, peak RSS ${r.peakMB} MB (+${r.growthMB} MB, output ${r.outputMB} MB)${r.threw ? `, ${r.threw}` : ''}${f ? ` -- ${f}` : ''}`);
    }
    process.exitCode = bad ? 1 : 0;
  } else {
    console.log(JSON.stringify(runHere(arg)));
  }
}
