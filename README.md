# operarius.js

## Goal

A hand-written, pure-JavaScript Opus codec for the browser: no WebAssembly and
no compiled C, only plain JavaScript with JSDoc types, no build step, and
separate dependency-free ES modules.

- **Decoder**: every Opus mode (SILK, hybrid, CELT), all bandwidths, frame
  sizes from 2.5 to 60 ms, mono, stereo and multistream (up to 255 channels),
  output at 8, 12, 16, 24 or 48 kHz, packet loss concealment and in-band FEC.
- **Encoder**: CELT-only first (fullband, 2.5–20 ms, mono, stereo and
  multistream up to 8 channels, CBR and VBR), then SILK and hybrid
  (Stage 5.1: 2.5–60 ms, the mode and bandwidth chosen as libopus chooses
  them).
- **Ogg Opus**: read and write, channel mapping families 0, 1 and 255.

Sources: RFC 6716 (with its test vectors and `opus_compare`), RFC 8251,
RFC 7845, and the libopus float build. Tests run in Node; Node is not a
target runtime.

## Status

**Stage 5.1 of 7** — SILK and hybrid encoding and a live Ogg reading mode
(on top of the Stage 5 Ogg Opus files and multistream, the Stage 4
CELT-only encoder, the Stage 3 decoder: SILK, hybrid and CELT, the Stage 2
CELT decoder, and the Stage 1 range coder and packet layer).

### Stage 6.2 — browser demo

`demo/` is a page that uses the library as it is, with no build step:

1. **Decode and play a file**: a local `.opus` file is read in chunks by
   `OggOpus.Reader` in a module worker (`demo/codec-worker.js`) and played
   through Web Audio; the page shows the channels, the duration, the decode
   time and the tags (as text only, capped, never as HTML).
2. **Record from the microphone**: `getUserMedia` → an AudioWorklet
   (`demo/capture-worklet.js`) that copies the input into blocks from a
   pool made once and transfers them to the worker over a `MessagePort`
   → a resampler to 48 kHz (`demo/resampler.js`: windowed sinc, centred,
   untouched at 48 kHz) → `OggOpus.Writer` (mode `'auto'`, the bitrate
   selectable) → the file
   is played back by decoding it again, and downloaded through a Blob URL
   that is revoked after use, when replaced and when the page goes away.
   The recording runs in its own AudioContext at the microphone track's
   rate (`getSettings().sampleRate`, else the browser's default rate):
   Firefox refuses to connect a microphone to a context at another rate
   (`NotSupportedError`; 44.1 kHz and Bluetooth 16 or 24 kHz microphones are
   common). Playback runs in a context at 48 kHz.
3. **Stream through an AudioWorklet**: the reader in the worker feeds a
   ring buffer inside an AudioWorklet (`demo/stream-player-worklet.js`),
   paced by the worklet's reports, which plays it as it arrives.

The worklets' `process()` allocates nothing; the encoder and the decoder run
in the worker, off the main thread and off the audio thread.

**Opening it locally.** Serve the repository's root over HTTP (module
scripts, workers and worklets do not load from `file://`) and open
`/demo/index.html` on `localhost` (microphone access needs a secure
context: `https` or `localhost`). Any static server will do, for example
`python3 -m http.server --bind 127.0.0.1 8000`. Nothing is uploaded or
fetched from anywhere else.

**Content Security Policy.** The page runs under

```
default-src 'self'; script-src 'self'; worker-src 'self'
```

with no inline script or style, no `eval`, no WebAssembly, no `blob:`
workers and no external resource (no CDN, fonts or analytics). It needs the
library's modules (`*.js`, `core/`, `celt/`, `silk/`) on the same origin as
`demo/`. No cross-origin isolation (COOP/COEP) is needed: the worklets talk
to the worker over message ports, not `SharedArrayBuffer`.

**The browser test.** `test/browser/demo.mjs` runs outside `node --test`
(under `node --test` it registers one skipped test). Playwright is not a
dependency of this repository: the test resolves it from `$PLAYWRIGHT_DIR`
(or the current directory) and uses whatever Chromium that Playwright has.

```sh
PLAYWRIGHT_DIR=/path/to/a/playwright/install node test/browser/demo.mjs
```

It serves `demo/` and the modules from a static server of its own on
127.0.0.1 with the CSP above as a response header (and a `report-uri` on the
same server), opens the page in headless Chromium with a fake microphone
(`--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`) and
checks: a JS-written file (mode `'auto'`, with a hostile tag) and an
`opusenc`-written one (when `$OPERARIUS_REF` has `opusenc`) decode in the
page bit-exactly as in Node and play to the end, the hostile tag appears as
text and makes no element, both stream through the worklet ring with every
sample played; a recording comes back from record → encode → decode with
ceil(captured × 48000 / rate) samples (none dropped; Chromium's fake device
says 44.1 kHz, so this goes through the resampler), plays, streams and
downloads with the same bytes; with the track's rate stubbed to 48000, 44100
and 16000 the capture context runs at that rate and the round trip length is
captured × 48000 / rate within one capture block (exactly the samples
captured at 48000); no CSP violation (events, reports, console), no
console or page error, no request leaving the server. It closes the server
and checks that its port is no longer listening.

**Browser support.**

| Browser | Status | Needs (MDN browser-compat-data) |
|---|---|---|
| Chromium | tested: Chromium 151 headless, all checks pass | AudioWorklet 66, module workers 80, `Blob.stream()` 76, `AudioContext` `sampleRate` option 74 |
| Firefox | not tested yet (manual check below) | module workers **114**, AudioWorklet 76, `Blob.stream()` 69, `sampleRate` option 61, `getUserMedia` 36 |
| Safari | not tested yet (manual check below) | module workers **15**, AudioWorklet 14.1, `Blob.stream()` 14.1, `sampleRate` option 14.1, `getUserMedia` 11 |

The oldest versions that run the demo are therefore Firefox 114 and
Safari 15 (iOS 15), set by module workers. Manual check in Firefox and
Safari (desktop and mobile), on a local server as above:

1. Open the page: the line under the title says all features are present.
2. Pick an `.opus` file (stereo, a few seconds): channels, duration and tags
   appear, and it plays to the end; "Stream the file" plays it again
   without clicks or gaps.
3. Record about 5 s at 24 kbit/s: the browser asks for the microphone once;
   the status shows the length, the size and no dropped quanta. "Play the
   recording" plays it back; "Stream the recording" too; "Download .opus"
   saves a file another player (VLC, `opusinfo`) opens.
4. Record again at 96 kbit/s: no dropped quanta (the encoder keeps up).
5. Open the developer console: no errors and no CSP messages.

A point to watch in Firefox: the page asks for a 48 kHz `AudioContext`
(the codec's only rate); if the microphone runs at another rate, connecting
the browser must resample it, which could not be checked here (Firefox
was not available on the test machine). The recording's status shows the
error if connecting fails.

### Stage 5.1

- `encoder.js`: a new option `mode: 'auto' | 'silk' | 'hybrid' | 'celt'`
  (default `'auto'`).

  ```js
  const enc = new OpusEncoder({ channels: 2, bitrate: 24000, frameMs: 20 }); // mode 'auto'
  const packet = enc.encode([left, right]); // SILK, hybrid or CELT, as libopus picks
  enc.setMode('hybrid');                    // as OPUS_SET_FORCE_MODE; 'auto' again to release
  enc.setBitrate(64000);                    // a mode switch, with libopus's redundancy
  enc.lookahead;                            // 312 samples ('celt': 120)
  ```

  `'auto'`, `'silk'` and `'hybrid'` are libopus 1.6.1's
  `opus_encode_float()` for `OPUS_APPLICATION_AUDIO` at complexity 10 with
  the tonality analysis off (`'silk'` and `'hybrid'` set
  `OPUS_SET_FORCE_MODE`): the SILK float encoder (`silk/encoder.js`,
  `silk/enc_float.js`: VAD, pitch, LPC and noise-shaping analysis,
  `silk/enc_fixed.js`: gains, NLSF and LTP quantisation, stereo
  prediction, the indices and pulses, the resamplers, `silk/nsq.js`: the
  noise-shaping quantiser with delayed decision, `silk/enc_tables.js`
  generated from libopus by `tools/gen-silk-enc-tables.mjs`), the hybrid
  path (the SILK/CELT rate split, the high-band gain, CELT from band 17
  with the SILK signal type), the mode, bandwidth and stereo decisions from
  the bitrate, channels and frame size (with libopus's hysteresis; no
  speech/music analysis, so the voice estimate is libopus's default),
  mode switches with libopus's redundant CELT frames and transitions, and
  frames of 10 to 60 ms (40 and 60 ms SILK and hybrid frames are packets
  of 20 ms frames built as libopus builds them; CELT at 40 and 60 ms is
  repacketised). A forced `'silk'` still becomes hybrid where libopus's
  bandwidth rule asks for a super-wideband or fullband bandwidth (libopus
  does the same). Packets are up to 3828 bytes (`encodeInto` needs that
  much room). `'celt'` is the Stage 4 encoder unchanged
  (`OPUS_APPLICATION_RESTRICTED_CELT`, 2.5–20 ms): its packets are
  byte-identical to Stage 4's. **The default is now `'auto'`**: pass
  `mode: 'celt'` for the Stage 4 behaviour.
- `multistream.js`: `OpusMultistreamEncoder` takes the same `mode`
  (default `'auto'`); in the surround encoder the coupled streams stay
  stereo CELT in `'auto'`, `'silk'` and `'hybrid'` as libopus forces them,
  and the surround analysis covers 40 and 60 ms frames.
- `ogg.js`: `OggOpus.Writer` and `OggOpus.encode` take `mode` too, but keep
  `'celt'` as their default so the strict path writes what it wrote before;
  `mode: 'auto'` writes SILK/hybrid files with a pre-skip of 312.
- `ogg.js`: `OggOpus.LiveReader`, a live reading mode kept apart from the
  strict `OggOpus.Reader` (which is unchanged):

  ```js
  const live = new OggOpus.LiveReader();          // { maxChannels: 8 } by default
  for (const ev of live.push(chunk)) {            // any chunk sizes
    if (ev.type === 'link') setup(ev.head.channels, ev.tags); // a new link (tags null if lost)
    else if (ev.type === 'gap') silence(ev.samples); // a gap beyond the concealment: the caller fills it
    else play(ev.pcm, ev.concealed);              // Float32Array per channel, 48 kHz
  }
  live.end();                                     // never throws; returns []
  live.stats; // bytesSkipped, badPages, pagesLost, pagesDuplicate, pagesIgnored,
              // pagesBudgetLimited, packetsLost, samplesConcealed, samplesSkipped,
              // samplesGap, samplesBudgetLimited
  ```

  It never throws on the stream's content: it skips to the next valid page
  after bytes that are not one (bad CRC, garbage); a gap in the page
  sequence numbers, a packet cut by a lost page or a packet that does not
  decode goes to the decoder as lost, and the granule positions give the
  length of the gap (at most 10 s per gap, the rest skipped; if the first
  audio pages are lost the stream is taken to start at granule position
  0). The decoder conceals at most 120 ms of a gap; the rest comes as a
  `'gap'` event (`link`, `samples`) that the reader does not fill.
  Concealment is paid from a budget earned by the bytes of valid pages
  (256 channel-samples per byte, at most 480 ms per accepted channel
  kept): when it is spent, the rest of a gap, or of a packet that does
  not decode, goes to a `'gap'` event. Only lost packets are
  concealed: an empty packet on a page with no page lost does not fill a
  granule gap. Duplicated and out-of-order pages are dropped; each new
  beginning-of-stream page with an OpusHead starts a new link (a
  `'link'` event: `link`, `serial`, `head`, `tags`); its decoder is made
  at its first audio page and charged to the same budget (4800
  channel-samples per Opus stream; audio pages are dropped while the
  budget is short); a link with more channels than `maxChannels` (default
  8, up to 255 on request) is ignored. Reading starts at the first
  OpusHead, so a stream joined after its headers is skipped until the next
  link; no end-of-stream page is needed. Memory is bounded: two pages of
  input, one packet of at most 61440 bytes per stream, the comment header
  (16 MiB at most) and the audio of one page, decoded straight into its
  output block. The work per input byte is bounded by the budgets (the
  resync's CRC checks, the concealment, the decoders) and by what the
  packets decode to: Opus allows 120 ms from 2 bytes per stream, so a
  page of 64 KiB may still hold seconds of audio on `maxChannels`
  channels. On clean streams and chains
  its output equals opusfile's streaming mode bit for bit; on damaged
  streams it keeps the timeline's length where opusfile reports holes.

Gate 5.1 (`tools/encoder51-reference.mjs`): libopus must decode every packet
of the modes `'auto'`, `'silk'` and `'hybrid'` (no error, the right sample
count, the encoder's final range) and `decoder.js` must decode it
bit-exactly like libopus: mono and stereo, every frame size from 2.5 to
60 ms, CBR, VBR and constrained VBR, 6 to 64 kbit/s and the clamped and
automatic bitrates, streams whose bitrate and forced mode change while
encoding, multistream (families 0, 1 and 255, 1 to 8 channels) and hostile
input; with the reference build's PVQ search every packet must be
byte-identical to libopus's encoder with the same settings (the drivers
`tools/drivers/enc51drv.c` and `msdrv.c`). The live reader is checked
against opusfile's streaming mode (`tools/drivers/ogglivedrv.c`) on clean
streams (JS-written in every mode and `opusenc`'s) and chains of 3 to 5
links with different channel counts (bit-exact, the same links), on
dropped, corrupted and duplicated pages, garbage, cut streams and a stream
joined after its headers (lengths kept, concealment counted, opusfile's
result reported), and on hostile streams fed whole and in chunks (no
exception, bounded time and buffers). A quality table at 8, 12, 16, 24 and
32 kbit/s against libopus's encoder is printed for information.
`tools/encoder51-mutations.mjs` checks that deliberate breaks in the new
code each fail it.

### Stages 1 to 5

- `ogg.js`: Ogg Opus files (`.opus`, RFC 7845), channel mapping families
  0, 1 and 255.

  ```js
  import { OggOpus } from './ogg.js';
  const { channels, sampleRate, tags } = OggOpus.decode(bytes); // Float32Array per channel, 48000, { vendor, comments }
  OggOpus.decode(bytes, { maxChannels: 8, maxSamples: 28800000 }); // the defaults (10 minutes per channel)
  const file = OggOpus.encode(channels, { bitrate: 128000, tags: { comments: ['TITLE=…'] } });

  const reader = new OggOpus.Reader();                  // { maxChannels: 8 } by default
  for (const block of reader.push(chunk)) play(block); // any chunk sizes; blocks of Float32Array per channel
  reader.end();                                         // throws if the file was cut short

  const writer = new OggOpus.Writer({ channels: 6, bitrate: 256000 });
  out.push(writer.write(channels)); // any length; returns the bytes of the finished pages
  out.push(writer.end());
  ```

  The reader follows opusfile's rules for one link: the pre-skip is
  dropped, the output gain (Q7.8 dB) applied, the start offset taken from
  the first page with a finished packet, the end trimmed to the last
  page's granule position. Output is always 48 kHz float (`head` and
  `tags` give the headers). Only the first Opus logical stream is decoded:
  in a multiplexed file the other streams' pages are skipped, and in a
  chained file everything after the first link's last page is ignored.
  It is stricter than opusfile on damage: a bad CRC, a missing,
  repeated or out-of-order page, broken lacing, an oversized packet
  (61440 bytes per stream, the RFC 7845 limit), bad or inconsistent
  headers, granule positions going backwards, a packet that does not
  decode or a file without its last page stop it with an `OggOpusError`
  (opusfile skips damaged pages). At most one page is buffered, and each
  packet is decoded straight into the page's output block (one copy of a
  page's audio). A stream with more channels than `maxChannels` (default
  8; up to 255 on request) is refused with an `OggOpusError`.
  `OggOpus.decode()` reads the file twice: first its structure and length
  without decoding, then it decodes straight into output arrays of that
  length; a stream longer than `maxSamples` samples per channel (default
  28 800 000, 10 minutes; `Infinity` for no limit) is refused before any
  decoding. The comment header's strings (`tags.vendor`,
  `tags.comments`, up to 16 MiB) are untrusted input: render them as
  text (never as HTML) and cap what is shown.
  The writer takes 48 kHz float (`sampleRate` 48000; there is no
  resampler), encodes CELT-only with the multistream encoder (family 0
  for 1 or 2 channels and 1 for 3 to 8 by default, or `family: 255`),
  writes the headers on their own pages, pages of at most one second with
  a granule position on each, a pre-skip of 120 samples (the encoder's
  delay) and a last page whose granule position trims the padding.
  Options: `bitrate` (total, or `'auto'`, `'max'`), `frameMs`, `vbr`,
  `tags` (`vendor`, `comments`), `serial`. opusfile refuses to play
  family 255 files (by design: "general purpose players should not
  attempt" it); this reader plays them.
- `multistream.js`: `OpusMultistreamDecoder({ channels, streams, coupled,
  mapping })` decodes any multistream layout (up to 255 channels, silent
  channels mapped to 255) as `opus_multistream_decode_float()` does;
  `OpusMultistreamEncoder({ channels, family, bitrate, frameMs, vbr })`
  (or an explicit `streams`, `coupled`, `mapping`) encodes 1 to 8
  channels, CELT-only: for family 1 with 3 or more channels it is
  libopus's surround encoder (`opus_multistream_surround_encoder_create`:
  the Vorbis stream layouts, the LFE stream, the surround masking analysis
  and the bitrate split), and the CELT encoder gained the LFE and surround
  masking paths it uses (the surround encoder sets each stream's bandwidth
  from the bitrate, as libopus does). Outside the surround encoder every
  stream is fullband and coupled streams stay stereo, where libopus would
  pick the bandwidth and the stereo mode per stream itself; the gate's
  libopus driver forces the same settings.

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
- SILK and hybrid encoding came in Stage 5.1 (above); DTX, in-band FEC and
  the tonality analysis are not part of the encoder.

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
  `lastPacketDuration`, `reset()`. Arguments of the wrong type or size
  throw `TypeError` or `RangeError` (in `OpusDecoder` and
  `OpusMultistreamDecoder`): `packet` not a `Uint8Array` or `null`, `len`
  not an integer or beyond the packet, a fractional `frameSize`, `pcm` not
  a `Float32Array` of at least `frameSize` × channels samples, `decodeFec`
  not 0, 1 or a boolean; the values libopus answers with `OPUS_BAD_ARG`
  still return it. `packet.js` adds `packetHasLbrr()`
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

Checked against libopus and opusfile: `tools/ogg-reference.mjs` (the Gate 5
harness) reads files written by opus-tools' `opusenc` (mono, stereo, 3, 4,
5.1 and 7.1 channels, every frame size, CBR, VBR and constrained VBR, 6 to
256 kbit/s, odd lengths down to one sample, comments, resampled input,
container delays, with an output gain and with moved granule positions):
the JS reader's sample count must equal opusfile's `op_pcm_total` and its
samples opusfile's, bit for bit. Files written by the JS writer (1 to 8
channels, families 0, 1 and 255, every frame size and mode, lengths from 0
samples, comments spanning pages) must open in opusfile with
`op_pcm_total` equal to the input length and decode exactly as the JS
reader decodes them; the harness checks every page CRC, the page
sequence, BOS/EOS, the pre-skip and the final granule position with its
own page walker. On 5.1 and 7.1 the multistream decoder must match
libopus's channel by channel (with lost packets concealed), libopus must
decode every JS surround packet, and with the reference build's PVQ
search the multistream encoder's packets must be byte-identical to
libopus's surround encoder (families 0, 1 and 255, 1 to 8 channels).
Hostile files (bit flips, truncation, dropped, repeated and swapped pages,
splices, broken lacing, absurd header fields, granule positions going
backwards, huge comment lengths, chained and multiplexed files), fed whole
and in random chunks, must only raise `OggOpusError`, in bounded time and
memory. Crafted streams (`tools/ogg-limits.mjs`, also run by
`test/ogg-limits.test.js`: gaps that ask for seconds of concealment per
28-byte page, one page of 120 ms packets on many channels, links that
each make many decoders, a short file that decodes to hours) are read
each in its own process: output, peak RSS and time must stay within
bounds set by the input size. `tools/ogg-mutations.mjs` checks that deliberate breaks in the
reader, the writer and the multistream code each fail it.
`tools/encoder-reference.mjs` (the Gate 4 harness)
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
node tools/ogg-reference.mjs  # Gate 5: Ogg Opus and multistream against opusfile, opusenc and libopus
node tools/ogg-mutations.mjs  # deliberate breaks must fail the Gate 5 harness
node tools/encoder51-reference.mjs  # Gate 5.1: SILK/hybrid encoding against libopus, the live reader against opusfile
node tools/encoder51-mutations.mjs  # deliberate breaks must fail the Gate 5.1 harness
npm test                     # node --test
```

- `tools/reference.conf` pins the libopus release, the test-vector
  archives and the Ogg reference (libogg, opusfile, libopusenc, opus-tools:
  official xiph release tarballs) by SHA-256; the xiph tarballs are also
  checked against xiph's published checksum lists. Building needs a C
  compiler and make; the Ogg reference is built against the reference
  libopus into `deps/`.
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
  its own small FLAC reader (`tools/flac.mjs`, MD5-checked). The Ogg gate
  and Gate 5.1 (its quality table included) use the same excerpts and
  generated signals. No audio is committed;
  `test/fixtures/ogg.json` and `test/fixtures/encoder51.json` hold only
  SHA-256 hashes of what the writer and the encoder make from generated
  signals.
- Tests that need the reference skip when it is absent.

## Licence

operarius.js is free software: you can redistribute it and/or modify it under
the terms of the GNU Lesser General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version (`LGPL-3.0-or-later`). See `COPYING.LESSER` and `COPYING`.

Files ported from libopus keep libopus's copyright notice and its
BSD-3-Clause licence text (SPDX `LGPL-3.0-or-later AND BSD-3-Clause`).
