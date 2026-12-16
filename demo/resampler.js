// SPDX-License-Identifier: LGPL-3.0-or-later
// operarius.js demo: a streaming resampler from the microphone's rate to 48 kHz,
// for the codec worker (codec-worker.js), ahead of the encoder.
//
// Why: the page records through an AudioContext running at the microphone
// track's own rate, because Firefox refuses to connect a microphone to a
// context at another rate (NotSupportedError; 44.1 kHz and Bluetooth 16 or
// 24 kHz microphones are common). The encoder takes 48 kHz only.
//
// How: a windowed-sinc interpolator (Kaiser window, beta 8) read from a table
// of PHASES + 1 rows, linearly interpolated between neighbouring rows. Output
// sample k sits at input time k * rate / 48000, computed in integers, so the
// position never drifts. The kernel is centred on that time (no delay); the
// taps reach HALF input samples each side when upsampling, and HALF * rate /
// 48000 when downsampling, where the cutoff follows the output's Nyquist.
// Samples before the first and after the last are zero. A stream of n input
// samples gives ceil(n * 48000 / rate) output samples in all.
//
// At 48 kHz it passes the input through untouched (the same array). Otherwise
// it reuses two buffers: no buffer is allocated per block once they have
// grown to the block size (push() returns a view into the output buffer,
// valid until the next call).

const OUT = 48000;
const PHASES = 256;
const HALF = 16;
const BETA = 8;
const EMPTY = new Float32Array(0);

/** The zeroth-order modified Bessel function of the first kind (series). */
function i0(/** @type {number} */ x) {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 64; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

export class Resampler {
  /** @param {number} rate the input rate, Hz (a positive integer) */
  constructor(rate) {
    if (!Number.isInteger(rate) || rate <= 0) throw new RangeError(`bad input rate ${rate}`);
    this.rate = rate;
    this.pass = rate === OUT;
    /** input samples received */
    this.inTotal = 0;
    /** output samples produced (the next output index) */
    this.k = 0;
    if (this.pass) return;
    const scale = Math.min(1, OUT / rate); // < 1 when downsampling
    const cut = 0.97 * scale; // cutoff, as a fraction of the input's Nyquist
    const half = Math.ceil(HALF / scale);
    const taps = 2 * half;
    this.half = half;
    this.taps = taps;
    const table = new Float32Array((PHASES + 1) * taps);
    const norm = i0(BETA);
    for (let p = 0; p <= PHASES; p++) {
      const frac = p / PHASES;
      let sum = 0;
      for (let j = 0; j < taps; j++) {
        const x = j - half + 1 - frac; // input sample (i0 - half + 1 + j) minus the output's time (i0 + frac)
        const u = x / half;
        const w = Math.abs(u) >= 1 ? 0 : i0(BETA * Math.sqrt(1 - u * u)) / norm;
        const s = x === 0 ? 1 : Math.sin(Math.PI * cut * x) / (Math.PI * cut * x);
        const v = cut * s * w;
        table[p * taps + j] = v;
        sum += v;
      }
      for (let j = 0; j < taps; j++) table[p * taps + j] /= sum; // unity gain at DC
    }
    this.table = table;
    /** input history: buf[0] is input sample number `start` */
    this.buf = new Float32Array(4096);
    this.start = 0;
    this.len = 0;
    this.out = new Float32Array(4096);
  }

  /**
   * Feed input; returns the output samples now complete.
   * @param {Float32Array} input
   * @returns {Float32Array}
   */
  push(input) {
    if (this.pass) {
      this.inTotal += input.length;
      this.k += input.length;
      return input;
    }
    // Drop what no output still needs, then append.
    const need = Math.floor((this.k * this.rate) / OUT) - this.half + 1;
    const drop = Math.min(Math.max(0, need - this.start), this.len);
    if (drop > 0) {
      this.buf.copyWithin(0, drop, this.len);
      this.start += drop;
      this.len -= drop;
    }
    if (this.len + input.length > this.buf.length) {
      const b = new Float32Array(Math.max(this.len + input.length, 2 * this.buf.length));
      b.set(this.buf.subarray(0, this.len));
      this.buf = b;
    }
    this.buf.set(input, this.len);
    this.len += input.length;
    this.inTotal += input.length;
    return this.run(false);
  }

  /**
   * The end of the input: returns the last output samples (the input after
   * its end counts as silence).
   * @returns {Float32Array}
   */
  flush() {
    if (this.pass) return EMPTY;
    return this.run(true);
  }

  /** @param {boolean} last */
  run(last) {
    const { rate, half, taps, table, buf, start } = this;
    const end = last ? Math.ceil((this.inTotal * OUT) / rate) : Infinity;
    const most = Math.ceil(((this.inTotal - Math.floor((this.k * rate) / OUT) + half) * OUT) / rate) + 2;
    if (most > this.out.length) this.out = new Float32Array(Math.max(most, 2 * this.out.length));
    const out = this.out;
    let n = 0;
    for (;;) {
      const k = this.k;
      if (k >= end) break;
      const pos = k * rate; // exact: integers well below 2^53
      const i = Math.floor(pos / OUT);
      if (!last && i + half >= this.inTotal) break; // the taps reach past the input so far
      const pf = ((pos - i * OUT) / OUT) * PHASES;
      const p = Math.min(PHASES - 1, Math.floor(pf));
      const a = pf - p;
      const r0 = p * taps;
      const r1 = r0 + taps;
      const base = i - half + 1;
      let acc = 0;
      for (let j = 0; j < taps; j++) {
        const at = base + j;
        if (at < 0 || at >= this.inTotal) continue;
        const h = table[r0 + j] + a * (table[r1 + j] - table[r0 + j]);
        acc += buf[at - start] * h;
      }
      out[n++] = acc;
      this.k = k + 1;
    }
    return out.subarray(0, n);
  }
}
