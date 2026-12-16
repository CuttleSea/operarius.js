// SPDX-License-Identifier: LGPL-3.0-or-later
// operarius.js demo: the capture worklet.
//
// Copies the microphone's first input (mixed to mono) into blocks of BLOCK
// samples taken from a pool made once, and transfers each full block to the
// codec worker through a MessagePort; the worker sends the block back to the
// pool when it has encoded it. process() allocates nothing: when the pool is
// empty (the worker fell behind), the block being filled is overwritten and
// counted as dropped.
//
// The port to the worker arrives as the first message on this.port. 'flush'
// from the worker: send what is left as { last, n, dropped } and stop.

const BLOCK = 1920; // 40 ms at 48 kHz
const POOL = 128; // 5.12 s of headroom

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    /** @type {Float32Array[]} */
    this.pool = [];
    for (let i = 0; i < POOL; i++) this.pool.push(new Float32Array(BLOCK));
    /** @type {Float32Array | null} */
    this.block = this.pool.pop() ?? null;
    this.fill = 0;
    this.dropped = 0;
    this.stopped = false;
    /** @type {MessagePort | null} */
    this.out = null;
    this.port.onmessage = (e) => {
      const p = /** @type {MessagePort} */ (e.data);
      this.out = p;
      p.onmessage = (m) => {
        if (m.data === 'flush') {
          this.stopped = true;
          const last = this.block ?? new Float32Array(0);
          p.postMessage({ last, n: this.block ? this.fill : 0, dropped: this.dropped }, [last.buffer]);
          this.block = null;
        } else {
          this.pool.push(m.data); // a block back from the worker
          if (this.block === null && !this.stopped) {
            this.block = /** @type {Float32Array} */ (this.pool.pop());
            this.fill = 0;
          }
        }
      };
    };
  }

  /**
   * @param {Float32Array[][]} inputs
   * @returns {boolean}
   */
  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0];
    if (this.out === null || input.length === 0) return true;
    const a = input[0];
    const b = input.length > 1 ? input[1] : null;
    const n = a.length;
    for (let i = 0; i < n; i++) {
      if (this.block === null) {
        this.dropped++;
        return true; // nothing to write into: the rest of this quantum is lost too
      }
      this.block[this.fill++] = b === null ? a[i] : 0.5 * (a[i] + b[i]);
      if (this.fill === BLOCK) {
        const full = this.block;
        this.out.postMessage(full, [full.buffer]);
        this.block = this.pool.length > 0 ? /** @type {Float32Array} */ (this.pool.pop()) : null;
        this.fill = 0;
      }
    }
    return true;
  }
}

registerProcessor('operarius-capture', CaptureProcessor);
