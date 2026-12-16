// SPDX-License-Identifier: LGPL-3.0-or-later
// operarius.js demo: the codec worker (a module worker).
//
// Jobs, one at a time per message:
//   { type: 'decode', id, file }          stream a File (or Blob) through OggOpus.Reader;
//                                         posts 'head', 'block'… and 'done' (or 'error')
//   { type: 'stream', id, file, port }    the same, but the blocks go to an AudioWorklet's
//                                         port in slices of at most SLICE samples, paced by
//                                         the worklet's 'consumed' reports
//   { type: 'rec-start', id, port, bitrate, rate }  the capture worklet's port: blocks of mono
//                                         Float32 at `rate` (the capture context's rate) come in,
//                                         are resampled to 48 kHz (resampler.js; untouched at
//                                         48 kHz), go to OggOpus.Writer (mode 'auto'), and the
//                                         blocks go back to the worklet's pool
//   { type: 'rec-stop', id }              finish the file; posts 'recorded' with its bytes,
//                                         `samples` (at 48 kHz), `captured` (at `rate`) and `rate`
//
// Tags are passed on as plain strings: the page shows them as text only.

import { OggOpus } from '../ogg.js';
import { Resampler } from './resampler.js';

/** Most samples per channel the demo decodes (10 minutes, as OggOpus.decode's default). */
const MAX_SAMPLES = 28800000;
/** Samples per slice sent to the stream-player worklet (100 ms). */
const SLICE = 4800;
/** Samples of the stream-player worklet's ring (1 s); must match stream-player-worklet.js. */
const RING = 48000;

/**
 * A 32-bit FNV-1a hash over the float bits of every channel, block by block
 * (so the test can compare the browser's decode with Node's, bit for bit).
 */
class FloatHash {
  constructor() {
    this.h = 0x811c9dc5;
  }

  /** @param {Float32Array} f */
  add(f) {
    const u = new Uint32Array(f.buffer, f.byteOffset, f.length);
    let h = this.h;
    for (let i = 0; i < u.length; i++) {
      const v = u[i];
      h = Math.imul(h ^ (v & 0xff), 0x01000193);
      h = Math.imul(h ^ ((v >>> 8) & 0xff), 0x01000193);
      h = Math.imul(h ^ ((v >>> 16) & 0xff), 0x01000193);
      h = Math.imul(h ^ (v >>> 24), 0x01000193);
    }
    this.h = h;
  }

  get hex() {
    return (this.h >>> 0).toString(16).padStart(8, '0');
  }
}

/**
 * Read a Blob in chunks.
 * @param {Blob} file
 * @returns {AsyncGenerator<Uint8Array>}
 */
async function* chunksOf(file) {
  const reader = file.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

/** @param {import('../ogg.js').OpusHead} h */
function headInfo(h) {
  return { channels: h.channels, preSkip: h.preSkip, inputSampleRate: h.inputSampleRate, family: h.family, outputGain: h.outputGain };
}

/** @param {import('../ogg.js').OpusTags} t */
function tagsInfo(t) {
  return { vendor: t.vendor, comments: t.comments.slice() };
}

/**
 * Decode a file; each block goes to `sink`.
 * @param {number} id
 * @param {Blob} file
 * @param {(block: Float32Array[]) => Promise<void> | void} sink
 */
async function decodeFile(id, file, sink) {
  const t0 = performance.now();
  const reader = new OggOpus.Reader();
  const hash = new FloatHash();
  let headSent = false;
  for await (const chunk of chunksOf(file)) {
    const blocks = reader.push(chunk);
    if (!headSent && reader.head && reader.tags) {
      headSent = true;
      postMessage({ type: 'head', id, head: headInfo(reader.head), tags: tagsInfo(reader.tags) });
    }
    if (reader.samples > MAX_SAMPLES) throw new Error(`longer than ${MAX_SAMPLES / 48000 / 60} minutes: not decoded further`);
    for (const block of blocks) {
      for (const ch of block) hash.add(ch);
      await sink(block);
    }
  }
  reader.end();
  return { samples: reader.samples, hash: hash.hex, ms: performance.now() - t0 };
}

/** @type {Map<number, { port: MessagePort, writer: InstanceType<typeof OggOpus.Writer>, rs: Resampler, parts: Uint8Array[], samples: number, captured: number }>} */
const recordings = new Map();

/** @param {MessageEvent} e */
async function onJob(e) {
  const job = e.data;
  const id = job.id;
  try {
    if (job.type === 'decode') {
      const r = await decodeFile(id, job.file, (block) => {
        postMessage({ type: 'block', id, block }, block.map((c) => c.buffer));
      });
      postMessage({ type: 'done', id, ...r });
    } else if (job.type === 'stream') {
      /** @type {MessagePort} */
      const port = job.port;
      let sent = 0;
      let consumed = 0;
      /** @type {(() => void) | null} */
      let wake = null;
      port.onmessage = (m) => {
        consumed = m.data;
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
      };
      const r = await decodeFile(id, job.file, async (block) => {
        const n = block[0].length;
        for (let at = 0; at < n; at += SLICE) {
          const k = Math.min(SLICE, n - at);
          while (sent - consumed + k > RING) await new Promise((res) => { wake = res; });
          const slice = block.map((c) => c.slice(at, at + k));
          port.postMessage(slice, slice.map((c) => c.buffer));
          sent += k;
        }
      });
      port.postMessage('end');
      postMessage({ type: 'done', id, ...r });
    } else if (job.type === 'rec-start') {
      /** @type {MessagePort} */
      const port = job.port;
      const writer = new OggOpus.Writer({ channels: 1, mode: 'auto', bitrate: job.bitrate, tags: { comments: ['TITLE=operarius.js demo recording'] } });
      const rate = job.rate ?? 48000;
      const rec = { port, writer, rs: new Resampler(rate), parts: /** @type {Uint8Array[]} */ ([]), samples: 0, captured: 0 };
      recordings.set(id, rec);
      port.onmessage = (m) => {
        const d = m.data;
        // A full block (Float32Array), or the last one: { last: Float32Array, n }.
        const block = d instanceof Float32Array ? d : d.last;
        const n = d instanceof Float32Array ? block.length : d.n;
        if (n > 0) {
          rec.captured += n;
          write(rec, rec.rs.push(n === block.length ? block : block.subarray(0, n)));
        }
        if (!(d instanceof Float32Array)) write(rec, rec.rs.flush()); // the last block: the resampler's tail
        if (d instanceof Float32Array) port.postMessage(block, [block.buffer]); // back to the pool
        else finish(id, d.dropped);
      };
      postMessage({ type: 'rec-started', id });
    } else if (job.type === 'rec-stop') {
      const rec = recordings.get(id);
      if (!rec) throw new Error('no such recording');
      rec.port.postMessage('flush'); // the worklet answers with its last block
    }
  } catch (err) {
    postMessage({ type: 'error', id, message: String(/** @type {Error} */ (err).message ?? err) });
  }
}

/**
 * Encode samples at 48 kHz.
 * @param {{ writer: InstanceType<typeof OggOpus.Writer>, parts: Uint8Array[], samples: number }} rec
 * @param {Float32Array} pcm
 */
function write(rec, pcm) {
  if (pcm.length === 0) return;
  const bytes = rec.writer.write([pcm]);
  if (bytes.length > 0) rec.parts.push(bytes);
  rec.samples += pcm.length;
}

/**
 * @param {number} id
 * @param {number} dropped blocks the capture worklet dropped (its pool was empty)
 */
function finish(id, dropped) {
  const rec = recordings.get(id);
  if (!rec) return;
  recordings.delete(id);
  rec.port.close();
  try {
    rec.parts.push(rec.writer.end());
    let len = 0;
    for (const p of rec.parts) len += p.length;
    const bytes = new Uint8Array(len);
    let at = 0;
    for (const p of rec.parts) {
      bytes.set(p, at);
      at += p.length;
    }
    postMessage({ type: 'recorded', id, bytes, samples: rec.samples, captured: rec.captured, rate: rec.rs.rate, dropped }, [bytes.buffer]);
  } catch (err) {
    postMessage({ type: 'error', id, message: String(/** @type {Error} */ (err).message ?? err) });
  }
}

addEventListener('message', (e) => {
  onJob(e);
});
