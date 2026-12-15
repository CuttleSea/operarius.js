// SPDX-License-Identifier: LGPL-3.0-or-later AND BSD-3-Clause
//
// Test harness only: an emulation of the reference build's x86 SSE2 PVQ
// search, to compare the encoder's output with libopus's byte for byte.
// Ported from libopus 1.6.1 (celt/x86/vq_sse2.c).
// libopus's copyright notice and licence, which this file keeps:
/*
   Copyright (c) 2007-2008 CSIRO
   Copyright (c) 2007-2009 Xiph.Org Foundation
   Copyright (c) 2007-2016 Jean-Marc Valin

   Redistribution and use in source and binary forms, with or without
   modification, are permitted provided that the following conditions
   are met:

   - Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.

   - Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
   ``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
   LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
   A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER
   OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
   EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
   PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
   PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
   LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
   NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
   SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

// The SSE2 search (op_pvq_search_sse2) differs from the portable one that
// operarius.js ships: it sums in four lanes, takes K + 0.8 in double, and
// ranks the candidates with the approximate reciprocal square root of the
// CPU (rsqrtps) after an approximate reciprocal (rcpps). Those two are not
// specified bit for bit by x86 and differ between CPU vendors, so they are
// read from the reference machine (drivers/encdrv tables) and checked on
// random inputs before use. The library never uses this file; the harness
// installs it with setPvqSearchForTesting().

const f = Math.fround;
const EPSILON = f(1e-15);
const F = new Float32Array(1);
const U = new Uint32Array(F.buffer);

/**
 * Build the SSE2 search from the tables written by `encdrv tables`.
 * @param {Buffer} buf
 * @returns {(X: Float32Array, xo: number, iy: Int32Array, K: number, N: number) => number}
 */
export function makePvqSearchSse2(buf) {
  if (buf.length !== 4 * (3 * 4096 + 3 * 4096)) throw new Error('pvq-sse2: bad table size');
  const t = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  const RCP = t.subarray(0, 4096);
  const RS1 = t.subarray(4096, 8192);
  const RS2 = t.subarray(8192, 12288);
  const check = t.subarray(12288);

  /** @param {number} x positive normal float */
  function rcp(x) {
    F[0] = x;
    const b = U[0];
    const e = (b >>> 23) & 0xff;
    return f(RCP[(b >>> 11) & 0xfff] * 2 ** (127 - e));
  }
  /** @param {number} x positive normal float */
  function rsqrt(x) {
    F[0] = x;
    const b = U[0];
    const e = ((b >>> 23) & 0xff) - 127;
    const k = (b >>> 11) & 0xfff;
    if ((e & 1) === 0) return f(RS1[k] * 2 ** (-e / 2));
    return f(RS2[k] * 2 ** (-(e - 1) / 2));
  }
  for (let i = 0; i < 4096; i++) {
    const x = check[3 * i];
    if (rcp(x) !== check[3 * i + 1] || rsqrt(x) !== check[3 * i + 2]) {
      throw new Error(`pvq-sse2: this CPU's rcpps/rsqrtps are not modelled by the tables (x = ${x})`);
    }
  }

  const MAXN = 8 * 22 + 3;
  const X = new Float32Array(MAXN);
  const y = new Float32Array(MAXN);
  const signy = new Int32Array(MAXN);
  const lane = new Float32Array(4);
  const lane2 = new Float32Array(4);
  const max = new Float32Array(4);
  const pos = new Int32Array(4);

  return function opPvqSearchSse2(Xin, xo, iy, K, N) {
    for (let j = 0; j < N; j++) X[j] = Xin[xo + j];
    X[N] = X[N + 1] = X[N + 2] = 0;
    lane.fill(0);
    for (let j = 0; j < N; j += 4) {
      for (let l = 0; l < 4; l++) {
        const x = X[j + l];
        signy[j + l] = x < 0 ? -1 : 0;
        const a = Math.abs(x);
        lane[l] = f(lane[l] + a);
        y[j + l] = 0;
        iy[j + l] = 0;
        X[j + l] = a;
      }
    }
    let sums = f(f(lane[0] + lane[2]) + f(lane[1] + lane[3]));
    let xy = 0;
    let yy = 0;
    let pulsesLeft = K;
    // Do a pre-search by projecting on the pyramid
    if (K > N >> 1) {
      const sum = sums;
      if (!(sum > EPSILON && sum < 64)) {
        X[0] = 1;
        for (let j = 1; j < N; j++) X[j] = 0;
        sums = 1;
      }
      // Using K+e with e < 1 guarantees we cannot get more than K pulses.
      const rcp4 = f(f(K + 0.8) * rcp(sums));
      lane.fill(0);
      lane2.fill(0);
      let pulsesSum = 0;
      for (let j = 0; j < N; j += 4) {
        for (let l = 0; l < 4; l++) {
          const x = X[j + l];
          const rx = f(x * rcp4);
          const v = Math.trunc(rx);
          iy[j + l] = v;
          pulsesSum += v;
          lane[l] = f(lane[l] + f(x * v));
          lane2[l] = f(lane2[l] + f(v * v));
          y[j + l] = f(v + v);
        }
      }
      pulsesLeft -= pulsesSum;
      xy = f(f(lane[0] + lane[2]) + f(lane[1] + lane[3]));
      yy = f(f(lane2[0] + lane2[2]) + f(lane2[1] + lane2[3]));
    }
    X[N] = X[N + 1] = X[N + 2] = -100;
    y[N] = y[N + 1] = y[N + 2] = 100;
    // This should never happen, but just in case it does (e.g. on silence)
    // we fill the first bin with pulses.
    if (pulsesLeft > N + 3) {
      const tmp = pulsesLeft;
      yy = f(yy + f(tmp * tmp));
      yy = f(yy + f(tmp * y[0]));
      iy[0] += pulsesLeft;
      pulsesLeft = 0;
    }
    for (let i = 0; i < pulsesLeft; i++) {
      yy = f(yy + 1);
      max.fill(0);
      pos.fill(0);
      for (let j = 0; j < N; j += 4) {
        for (let l = 0; l < 4; l++) {
          const x4 = f(X[j + l] + xy);
          const y4 = rsqrt(f(y[j + l] + yy));
          const r4 = f(x4 * y4);
          if (r4 > max[l]) {
            if (j + l > pos[l]) pos[l] = j + l;
          }
          // _mm_max_ps(max, r4): r4 when max > r4 is false
          max[l] = max[l] > r4 ? max[l] : r4;
        }
      }
      const m01 = max[0] > max[2] ? max[0] : max[2];
      const m13 = max[1] > max[3] ? max[1] : max[3];
      const g = m01 > m13 ? m01 : m13;
      let bestId = 0;
      for (let l = 0; l < 4; l++) if (max[l] === g && pos[l] > bestId) bestId = pos[l];
      xy = f(xy + X[bestId]);
      yy = f(yy + y[bestId]);
      y[bestId] += 2;
      iy[bestId]++;
    }
    // Put the original sign back
    for (let j = 0; j < N; j++) iy[j] = (iy[j] + signy[j]) ^ signy[j];
    return yy;
  };
}
