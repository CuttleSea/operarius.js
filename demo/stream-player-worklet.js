// SPDX-License-Identifier: LGPL-3.0-or-later
// operarius.js demo: the stream-player worklet.
//
// Plays decoded PCM from a ring buffer (one Float32Array per channel, made
// once) fed by OggOpus.Reader in the codec worker. The worker's MessagePort
// arrives as the first message on this.port; on it come slices (one
// Float32Array per channel, at most the free room of the ring) and 'end'.
// The worklet reports the samples played so far (a number) every REPORT
// samples, so that the worker never sends more than the ring holds.
// process() allocates nothing; an empty ring before 'end' plays silence and
// counts an underrun. When everything is played it posts
// { played, underruns } on this.port and stops.

const RING = 48000; // 1 s at 48 kHz; must match codec-worker.js
const REPORT = 4800; // 100 ms

class StreamPlayerProcessor extends AudioWorkletProcessor {
  /** @param {{ processorOptions: { channels: number } }} options */
  constructor(options) {
    super();
    const channels = options.processorOptions.channels;
    /** @type {Float32Array[]} */
    this.ring = [];
    for (let c = 0; c < channels; c++) this.ring.push(new Float32Array(RING));
    this.read = 0; // total samples read
    this.write = 0; // total samples written
    this.reported = 0;
    this.underruns = 0;
    this.ended = false;
    this.finished = false;
    /** @type {MessagePort | null} */
    this.in = null;
    this.port.onmessage = (e) => {
      const p = /** @type {MessagePort} */ (e.data);
      this.in = p;
      p.onmessage = (m) => {
        if (m.data === 'end') {
          this.ended = true;
          return;
        }
        /** @type {Float32Array[]} */
        const slice = m.data;
        const n = slice[0].length;
        const at = this.write % RING;
        const first = Math.min(n, RING - at);
        for (let c = 0; c < this.ring.length; c++) {
          const r = this.ring[c];
          const s = slice[c];
          r.set(s.subarray(0, first), at);
          if (first < n) r.set(s.subarray(first), 0);
        }
        this.write += n;
      };
    };
  }

  /**
   * @param {Float32Array[][]} _inputs
   * @param {Float32Array[][]} outputs
   * @returns {boolean}
   */
  process(_inputs, outputs) {
    if (this.finished) return false;
    const out = outputs[0];
    const n = out[0].length;
    const avail = this.write - this.read;
    const k = avail < n ? avail : n;
    const at = this.read % RING;
    const first = k < RING - at ? k : RING - at;
    for (let c = 0; c < out.length; c++) {
      const o = out[c];
      const r = this.ring[c < this.ring.length ? c : this.ring.length - 1];
      for (let i = 0; i < first; i++) o[i] = r[at + i];
      for (let i = first; i < k; i++) o[i] = r[i - first];
      for (let i = k; i < n; i++) o[i] = 0;
    }
    this.read += k;
    if (k < n && !this.ended && this.write > 0) this.underruns++; // not before the first slice
    if (this.in !== null && (this.read - this.reported >= REPORT || (k < n && this.read !== this.reported))) {
      this.reported = this.read;
      this.in.postMessage(this.read);
    }
    if (this.ended && this.read === this.write) {
      this.finished = true;
      this.port.postMessage({ played: this.read, underruns: this.underruns });
      return false;
    }
    return true;
  }
}

registerProcessor('operarius-stream-player', StreamPlayerProcessor);
