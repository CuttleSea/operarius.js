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

**Stage 0 of 7** — reference and test harness. There is no codec code yet.

### Reference and test harness

The reference material is downloaded and built locally; none of it is
committed. It lives in `reference/` (git-ignored), or wherever
`OPERARIUS_REF` points.

```sh
tools/fetch-reference.sh     # libopus + official test vectors: download, verify SHA-256, build
tools/check-vectors.sh       # libopus opus_demo + opus_compare on the 12 official vectors
node tools/gen-streams.mjs   # test streams for every mode, reference decodes, COVERAGE.md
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
- Tests that need the reference skip when it is absent.

## Licence

operarius.js is free software: you can redistribute it and/or modify it under
the terms of the GNU Lesser General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version (`LGPL-3.0-or-later`). See `COPYING.LESSER` and `COPYING`.

Files ported from libopus will keep libopus's copyright notice and its
BSD-3-Clause licence text.
