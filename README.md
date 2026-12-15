# operarius.js

## Goal

A hand-written, pure-JavaScript Opus codec for the browser: no WebAssembly and
no compiled C, only plain JavaScript with JSDoc types, no build step, and
separate dependency-free ES modules.

- **Decoder**: every Opus mode (SILK, hybrid, CELT), all bandwidths, frame
  sizes from 2.5 to 60 ms, mono, stereo and multistream (up to 255 channels),
  output at 8, 12, 16, 24 or 48 kHz, packet loss concealment and in-band FEC.
- **Encoder**: CELT-only first (fullband, 2.5–20 ms, mono, stereo and
  multistream up to 8 channels, CBR and VBR).
- **Ogg Opus**: read and write, channel mapping families 0, 1 and 255.

Sources: RFC 6716 (with its test vectors and `opus_compare`), RFC 8251,
RFC 7845, and the libopus float build. Tests run in Node; Node is not a
target runtime.

## Status

**Stage 4 of 7** — the CELT-only encoder (on top of the Stage 3 decoder:
SILK, hybrid and CELT, the Stage 2 CELT decoder, and the Stage 1 range coder
and packet layer).

- `encoder.js`: `OpusEncoder({ channels, bitrate, frameMs, vbr })` —
  `encode(channels)` takes one `Float32Array` of 48 kHz samples per channel
  (mono or stereo, 2.5, 5, 10 or 20 ms) and returns one CELT-only fullband
  Opus packet (code 0; CBR packets are padded to size with code 3, as
  libopus does). `bitrate` is in bit/s (clamped to 500–750000 per channel as
  `OPUS_SET_BITRATE` does), `'auto'` or `'max'`; `vbr` is `true`, `false`
  (CBR) or `'constrained'` (the default). `encodeInto(channels, out)`
  writes into a caller's buffer without allocating; `setBitrate()`,
  `reset()`, `finalRange`, `lookahead` (120 samples). It is libopus 1.6.1's
  `opus_encode_float()` for `OPUS_APPLICATION_RESTRICTED_CELT` at
  complexity 10 with the tonality analysis off: DC rejection, the non-finite
  input guard, the stereo width and fade, CBR/VBR/constrained VBR. Bad
  options and input throw `TypeError` or `RangeError`; NaN, infinite and
  huge samples are handled as libopus handles them.
- `celt/celt_encoder.js` (`CeltEncoder`: transient and tone analysis,
  pre-filter with pitch search, forward MDCT, band energies, TF analysis,
  dynamic allocation, spreading, intensity and dual stereo, allocation trim,
  the VBR target and reservoir, anti-collapse), `celt/bands_enc.js` (band
  quantisation with the stereo angle search), and encoder parts added to
  `quant_bands.js` (coarse energy with the intra/inter two-pass choice, fine
  energy, finalisation), `vq.js` (PVQ search), `cwrs.js`, `rate.js`,
  `mdct.js` (forward MDCT), `pitch.js`, `mathops.js` and `core/entenc.js`.
  Ported from the libopus 1.6.1 float build with the same float rounding,
  so with the reference build's PVQ search (see below) the packets are
  byte-identical to libopus's.
- SILK and hybrid encoding, DTX, in-band FEC and the tonality analysis are
  not part of this stage.

- `decoder.js`: `OpusDecoder` — `decodeFloat(packet, len, pcm, frameSize,
  decodeFec)` decodes any Opus packet (all 32 configurations: SILK-only,
  hybrid and CELT-only, 2.5–60 ms frames, so 2.5–120 ms packets, mono and
  stereo, output at 8, 12, 16, 24 or 48 kHz) into interleaved float PCM as
  libopus's `opus_decode_float()` does (same return values and errors). It
  handles mode switches as libopus does (redundant CELT frames, the
  transition concealment and cross-fades, the CELT fade-out on a hybrid to
  SILK switch), decodes in-band FEC (`decodeFec` = 1: the lost frame is
  rebuilt from the next packet's LBRR data), and conceals a lost packet
  (`null`, length 0); `setGain()` (`OPUS_SET_GAIN`), `finalRange`,
  `lastPacketDuration`, `reset()`. `packet.js` adds `packetHasLbrr()`
  (`opus_packet_has_lbrr`).
- `silk/`: the SILK decoder ported from libopus 1.6.1 (fixed-point, as in
  every libopus build) — `tables.js` (generated from libopus by
  `tools/gen-silk-tables.mjs`), `macros.js` (the fixed-point arithmetic,
  64-bit products included, exact in 32-bit JavaScript integers),
  `lpc.js` (NLSF decoding and stabilisation, NLSF to LPC, the stability
  test), `resampler.js` (to the output rate), `decoder.js` (one channel:
  side information, excitation, synthesis, concealment, comfort noise) and
  `silk.js` (`SilkDecoder`: frames, LBRR, stereo prediction).
- `celt/` (Stage 2): the CELT decoder ported from the libopus 1.6.1 float
  build — `tables.js` (the static 48 kHz mode, generated from libopus by
  `tools/gen-celt-tables.mjs`), `quant_bands.js` (energy), `rate.js` (bit
  allocation), `bands.js`, `vq.js`, `cwrs.js` (PVQ, spreading, folding,
  stereo, anti-collapse), `kiss_fft.js` + `mdct.js` (inverse MDCT), `celt.js`
  (post-filter), `pitch.js` + `celt_lpc.js` (concealment), `mathops.js`,
  and `celt_decoder.js` (`CeltDecoder`: frame decode, de-emphasis,
  downsampling, concealment, adding to the SILK output in hybrid mode).
  Float operations are rounded to 32 bits in libopus's order, including the
  summation order of the SSE/AVX2 kernels the reference x86-64 build runs,
  so the output is bit-exact with it. Nothing depends on the host's byte
  order.
- `core/`, `packet.js` (Stage 1): the range encoder and decoder (RFC 6716
  §4.1, §5.1), Laplace coding, the TOC, framing codes 0–3 with padding,
  parsing with libopus's exact errors, and the repacketizer.

Checked against libopus: `tools/encoder-reference.mjs` (the Gate 4 harness)
encodes generated signals and excerpts of freely licensed recordings in every
frame size, mono and stereo, CBR, VBR and constrained VBR, from 6 to
510 kbit/s and at the clamped and automatic bitrates, and hostile input (NaN,
infinities, huge, denormal and DC samples). libopus must decode every packet
(no error, the right sample count, the encoder's final range), `decoder.js`
must decode it bit-exactly like libopus, and with the PVQ search of the
reference x86-64 build installed every packet must be byte-identical to
libopus's. That search uses the CPU's approximate reciprocals (`rcpps`,
`rsqrtps`), which x86 does not specify bit for bit, so the library ships the
portable search (libopus's `op_pvq_search_c`, checked vector by vector) and
the harness emulates the SSE2 one from tables the driver reads on the
reference machine (`tools/pvq-sse2.mjs`). It also prints a quality table
(SNR, segmental SNR, log-spectral distance and `opus_compare`, with the
actual bitrate) against libopus's own encoder, for information.
`tools/encoder-mutations.mjs` checks that deliberate breaks in the encoder
each fail it.
`tools/opus-reference.mjs` (the Gate 3 harness)
decodes every reference stream (every decode in the manifest, then every
stream at every other output rate and channel count), the RFC 8251 test
vectors (mono and stereo, 48 to 8 kHz; the RFC 6716 set for information),
real streams with scripted packet loss and FEC recovery, the vectors that
switch modes, streams spliced from every mode, the decoder gain, and seeded
malformed SILK and hybrid packets, with `decoder.js` and with libopus. It
compares every decode call (return value, final range, float samples), runs
`opus_compare` on the output, and reports the code coverage of the
transition, redundancy, cross-fade, FEC and concealment code.
`tools/opus-mutations.mjs` checks that deliberate breaks in the SILK
decoder, the hybrid layer, the transitions and the FEC path each fail it.
`tools/celt-reference.mjs` (Gate 2) checks the CELT layer frame by frame;
`tools/ec-reference.mjs` and `tools/packet-reference.mjs` check the range
coder and the packet layer symbol by symbol and packet by packet. They use
small drivers of our own (`tools/drivers/*.c`) that `tools/fetch-reference.sh`
builds against the reference libopus into `$OPERARIUS_REF/drivers/`; without
them those tests skip and the tests on the committed fixtures in
`test/fixtures/` (libopus output for short range coder scripts, synthetic
packets, synthetic CELT packets and synthetic SILK, hybrid and CELT packets —
random payloads, no audio; written by `tools/gen-fixtures.mjs`) still run.

### Reference and test harness

The reference material is downloaded and built locally; none of it is
committed. It lives in `reference/` (git-ignored), or wherever
`OPERARIUS_REF` points.

```sh
tools/fetch-reference.sh     # libopus + official test vectors + test audio: download, verify SHA-256, build; comparison drivers
tools/check-vectors.sh       # libopus opus_demo + opus_compare on the 12 official vectors
node tools/gen-streams.mjs   # test streams for every mode, reference decodes, COVERAGE.md
node tools/celt-reference.mjs  # Gate 2: the CELT decoder against libopus on every CELT-only stream
node tools/opus-reference.mjs  # Gate 3: the whole decoder against libopus (SILK, hybrid, CELT, loss, FEC)
node tools/opus-mutations.mjs  # deliberate breaks must fail the Gate 3 harness
node tools/encoder-reference.mjs  # Gate 4: the encoder against libopus (decode, byte identity, hostile input, quality)
node tools/encoder-mutations.mjs  # deliberate breaks must fail the Gate 4 harness
npm test                     # node --test
```

- `tools/reference.conf` pins the libopus release and the test-vector
  archives by SHA-256; the libopus tarball is also checked against xiph's
  published `SHA256SUMS.txt`. Building needs a C compiler and make.
- `tools/fetch-reference.sh` also checks every test vector against the SHA-1
  list published in its RFC (`tools/vectors-rfc6716.sha1`,
  `tools/vectors-rfc8251.sha1`).
- `tools/check-vectors.sh` decodes each vector mono and stereo and compares it
  with the reference decodes using `opus_compare`. The RFC 8251 set is the
  gate; the original RFC 6716 set can be checked by passing its directory.
  RFC 8251 §11: its decoder changes make some of the original reference
  decodes fail, and passing either set is compliant. `OPERARIUS_RATES`
  selects the output rates.
- `tools/gen-streams.mjs` encodes deterministic synthetic signals with
  `opus_demo`: one stream for every mode × bandwidth × frame size × channel
  count × CBR/VBR, SILK and hybrid streams with in-band FEC and packet loss,
  the same audio re-framed as code 1, 2 and 3 packets with padding, streams
  with deliberately malformed packets, and opus_demo's forced-mode switching
  tests. It stores libopus's decodes next to each stream and writes
  `streams/COVERAGE.md`, derived by parsing every generated packet.
- The encoder gate's test audio is two freely licensed film soundtracks
  from the Blender Foundation (Sintel trailer, Tears of Steel; Creative
  Commons Attribution 3.0), as mirrored at `media.xiph.org`, pinned by
  SHA-256 in `tools/reference.conf`; the harness reads short excerpts with
  its own small FLAC reader (`tools/flac.mjs`, MD5-checked). No audio is
  committed.
- Tests that need the reference skip when it is absent.

## Licence

operarius.js is free software: you can redistribute it and/or modify it under
the terms of the GNU Lesser General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version (`LGPL-3.0-or-later`). See `COPYING.LESSER` and `COPYING`.

Files ported from libopus keep libopus's copyright notice and its
BSD-3-Clause licence text (SPDX `LGPL-3.0-or-later AND BSD-3-Clause`).
