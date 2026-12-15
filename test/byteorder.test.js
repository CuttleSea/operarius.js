// SPDX-License-Identifier: LGPL-3.0-or-later
//
// Byte-order independence of celt/pitch.js's fmaf: it edits the low word of
// a double through a Uint32Array over the same bytes, so which index is the
// low word depends on the host. The host layout and the other one (a
// simulated big-endian memory) must give the same results, bit for bit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST_LITTLE_ENDIAN, fma, makeFma } from '../celt/pitch.js';
import { prng } from '../tools/ec-reference.mjs';

/**
 * One double and its two 32-bit words in big-endian memory: word 0 is the
 * high word, word 1 the low word.
 */
function bigEndianViews() {
  const mem = new DataView(new ArrayBuffer(8));
  const f64 = {
    get 0() { return mem.getFloat64(0, false); },
    set 0(v) { mem.setFloat64(0, v, false); },
  };
  const u32 = {
    get 0() { return mem.getUint32(0, false); },
    set 0(v) { mem.setUint32(0, v >>> 0, false); },
    get 1() { return mem.getUint32(4, false); },
    set 1(v) { mem.setUint32(4, v >>> 0, false); },
  };
  return { f64, u32 };
}

/** Little-endian memory, likewise simulated. */
function littleEndianViews() {
  const mem = new DataView(new ArrayBuffer(8));
  const f64 = {
    get 0() { return mem.getFloat64(0, true); },
    set 0(v) { mem.setFloat64(0, v, true); },
  };
  const u32 = {
    get 0() { return mem.getUint32(0, true); },
    set 0(v) { mem.setUint32(0, v >>> 0, true); },
    get 1() { return mem.getUint32(4, true); },
    set 1(v) { mem.setUint32(4, v >>> 0, true); },
  };
  return { f64, u32 };
}

const bits = (/** @type {number} */ x) => new Uint32Array(Float32Array.of(x).buffer)[0];

/** Operands that need the rounding to odd (inexact sums), from all magnitudes. */
function operands() {
  const r = prng(20261215);
  const f = Math.fround;
  /** @type {number[][]} */
  const out = [];
  const pick = () => {
    const m = r.next() * 2 - 1;
    return f(m * 2 ** r.int(-40, 40));
  };
  for (let k = 0; k < 20000; k++) out.push([pick(), pick(), pick()]);
  // Double rounding cases: a = b = 1 + k 2^-12 with k odd makes a*b an exact
  // midpoint between two floats; a tiny c moves the exact sum just off it,
  // which a plain fround(a*b + c) loses (the double sum lands on the midpoint).
  for (let n = 0; n < 5000; n++) {
    const k = 2 * r.int(0, 800) + 1;
    const e = r.int(-30, 30);
    const a = f((1 + k * 2 ** -12) * 2 ** e);
    const b = f((r.next() < 0.5 ? -1 : 1) * (1 + k * 2 ** -12));
    const c = f((r.next() < 0.5 ? -1 : 1) * 2 ** (2 * e - 60 + r.int(0, 5)));
    out.push([a, b, c], [b, a, f(-c)]);
  }
  return out;
}

test('host byte order is detected', () => {
  const le = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
  assert.equal(HOST_LITTLE_ENDIAN, le);
});

test('fmaf gives the same bits with the low word at index 0 (little-endian) or index 1 (big-endian)', () => {
  const be = bigEndianViews();
  const le = littleEndianViews();
  const fmaBE = makeFma(be.f64, be.u32, 1, 0);
  const fmaLE = makeFma(le.f64, le.u32, 0, 1);
  // The swapped layout on big-endian memory edits the sign/exponent word: it
  // must give a different result somewhere, which shows these operands reach
  // the word edit.
  const wrong = bigEndianViews();
  const fmaWrong = makeFma(wrong.f64, wrong.u32, 0, 1);
  let differ = 0;
  let edited = 0;
  for (const [a, b, c] of operands()) {
    const want = fma(a, b, c);
    assert.equal(bits(fmaBE(a, b, c)), bits(want), `big-endian layout: fma(${a}, ${b}, ${c})`);
    assert.equal(bits(fmaLE(a, b, c)), bits(want), `little-endian layout: fma(${a}, ${b}, ${c})`);
    if (bits(fmaWrong(a, b, c)) !== bits(want)) differ++;
    if (bits(want) !== bits(Math.fround(a * b + c))) edited++;
  }
  assert.ok(differ > 0, 'the swapped layout never changed a result: the test does not reach the word edit');
  assert.ok(edited > 0, 'no operand needed the rounding to odd');
});
