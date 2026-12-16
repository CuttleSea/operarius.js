// SPDX-License-Identifier: LGPL-3.0-or-later
// operarius.js demo: the page.
//
// The codec runs in a module worker (codec-worker.js); audio goes in and out
// through Web Audio and two AudioWorklets (capture-worklet.js,
// stream-player-worklet.js). Playback runs in one AudioContext at 48 kHz;
// each recording runs in its own AudioContext at the microphone track's
// rate (Firefox refuses to connect a microphone to a context at another
// rate), and the worker resamples it to 48 kHz (resampler.js). Everything shown from a file (its tags above
// all) is set with textContent, never as HTML. Each status element carries
// its state in data- attributes, which test/browser/demo.mjs reads.

/** Tags shown at most, and characters per tag. */
const MAX_TAGS_SHOWN = 50;
const MAX_TAG_CHARS = 300;

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

/** @type {AudioContext | null} */
let ctx = null;
/** @type {Promise<void> | null} */
let worklets = null;

/** The AudioContext at 48 kHz (the codec's rate; the browser resamples the microphone and the output). */
function audio() {
  if (ctx === null) {
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    worklets = Promise.all([
      ctx.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url)),
      ctx.audioWorklet.addModule(new URL('./stream-player-worklet.js', import.meta.url)),
    ]).then(() => undefined);
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

async function audioReady() {
  const c = audio();
  await worklets;
  return c;
}

// --- the worker ---------------------------------------------------------------------

/** @type {Worker | null} */
let worker = null;
let nextId = 1;
/** @type {Map<number, (msg: any) => void>} */
const handlers = new Map();

function codec() {
  if (worker === null) {
    worker = new Worker(new URL('./codec-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const h = handlers.get(e.data.id);
      if (h) h(e.data);
    };
    worker.onerror = (e) => {
      setStatus($('support'), 'error', `The codec worker failed to start: ${e.message || 'module workers may be unsupported'}`);
    };
  }
  return worker;
}

/**
 * Start a job; `onMsg` gets every message for it.
 * @param {object} job
 * @param {(msg: any) => void} onMsg
 * @param {Transferable[]} [transfer]
 */
function startJob(job, onMsg, transfer = []) {
  const id = nextId++;
  handlers.set(id, onMsg);
  codec().postMessage({ ...job, id }, transfer);
  return id;
}

// --- helpers ----------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {string} state
 * @param {string} text
 * @param {Record<string, string | number>} [data]
 */
function setStatus(el, state, text, data = {}) {
  el.textContent = text;
  el.dataset.state = state;
  for (const [k, v] of Object.entries(data)) el.dataset[k] = String(v);
  el.classList.toggle('error', state === 'error');
}

/** @param {string} s */
function cap(s) {
  return s.length > MAX_TAG_CHARS ? `${s.slice(0, MAX_TAG_CHARS)}…` : s;
}

/** @param {number} samples */
function seconds(samples) {
  return `${(samples / 48000).toFixed(3)} s`;
}

/**
 * Show the stream's headers, as text only.
 * @param {{ channels: number, preSkip: number, inputSampleRate: number, family: number }} head
 * @param {{ vendor: string, comments: string[] }} tags
 */
function showHeaders(head, tags) {
  const info = $('file-info');
  info.replaceChildren();
  const rows = [
    ['Channels', String(head.channels)],
    ['Mapping family', String(head.family)],
    ['Original rate', head.inputSampleRate ? `${head.inputSampleRate} Hz` : 'not given'],
    ['Pre-skip', `${head.preSkip} samples`],
    ['Vendor', cap(tags.vendor)],
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    info.append(dt, dd);
  }
  const list = $('file-tags');
  list.replaceChildren();
  for (const c of tags.comments.slice(0, MAX_TAGS_SHOWN)) {
    const li = document.createElement('li');
    li.textContent = cap(c);
    list.append(li);
  }
  if (tags.comments.length > MAX_TAGS_SHOWN) {
    const li = document.createElement('li');
    li.textContent = `… and ${tags.comments.length - MAX_TAGS_SHOWN} more`;
    list.append(li);
  }
}

/**
 * Decode a Blob in the worker into one AudioBuffer.
 * @param {Blob} blob
 * @param {(head: any, tags: any) => void} [onHead]
 * @returns {Promise<{ buffer: AudioBuffer, samples: number, hash: string, ms: number, channels: number }>}
 */
async function decodeToBuffer(blob, onHead) {
  const c = await audioReady();
  return new Promise((resolve, reject) => {
    /** @type {Float32Array[][]} */
    const blocks = [];
    let channels = 0;
    const id = startJob({ type: 'decode', file: blob }, (m) => {
      if (m.type === 'head') {
        channels = m.head.channels;
        if (onHead) onHead(m.head, m.tags);
      } else if (m.type === 'block') {
        blocks.push(m.block);
      } else if (m.type === 'done') {
        handlers.delete(id);
        const buffer = c.createBuffer(channels, Math.max(1, m.samples), 48000);
        let at = 0;
        for (const b of blocks) {
          for (let ch = 0; ch < channels; ch++) buffer.copyToChannel(b[ch], ch, at);
          at += b[0].length;
        }
        resolve({ buffer, samples: m.samples, hash: m.hash, ms: m.ms, channels });
      } else if (m.type === 'error') {
        handlers.delete(id);
        reject(new Error(m.message));
      }
    });
  });
}

/** @type {AudioBufferSourceNode | null} */
let playing = null;

/**
 * Play an AudioBuffer; resolves when it ends.
 * @param {AudioBuffer} buffer
 */
function play(buffer) {
  const c = audio();
  if (playing) playing.stop();
  const src = c.createBufferSource();
  src.buffer = buffer;
  src.connect(c.destination);
  playing = src;
  return new Promise((resolve) => {
    src.onended = () => {
      if (playing === src) playing = null;
      src.disconnect();
      resolve(undefined);
    };
    src.start();
  });
}

// --- 1. decode and play a file ----------------------------------------------------

/** @type {File | null} */
let file = null;
/** @type {AudioBuffer | null} */
let fileBuffer = null;

async function decodeFile() {
  if (!file) return;
  const el = $('file-status');
  fileBuffer = null;
  $('play-file').toggleAttribute('disabled', true);
  $('file-info').replaceChildren();
  $('file-tags').replaceChildren();
  setStatus(el, 'decoding', 'Decoding…');
  try {
    const r = await decodeToBuffer(file, showHeaders);
    fileBuffer = r.buffer;
    const data = { samples: r.samples, channels: r.channels, hash: r.hash, ms: Math.round(r.ms) };
    const text = `${r.channels} channel(s), ${seconds(r.samples)} (${r.samples} samples at 48 kHz), decoded in ${Math.round(r.ms)} ms`;
    setStatus(el, 'playing', `${text}; playing…`, data);
    $('play-file').toggleAttribute('disabled', false);
    $('stop-file').toggleAttribute('disabled', false);
    $('stream-file').toggleAttribute('disabled', false);
    await play(r.buffer);
    setStatus(el, 'played', `${text}; played.`, data);
  } catch (err) {
    setStatus(el, 'error', `Could not decode: ${/** @type {Error} */ (err).message}`);
  }
}

// --- 2. record from the microphone ------------------------------------------------

/** @type {{ id: number, stream: MediaStream, cap: AudioContext, node: AudioWorkletNode, source: MediaStreamAudioSourceNode, mute: GainNode } | null} */
let rec = null;
/** @type {Uint8Array | null} */
let recording = null;

async function recordStart() {
  const el = $('rec-status');
  $('rec-start').toggleAttribute('disabled', true);
  /** @type {MediaStream | null} */
  let stream = null;
  /** @type {AudioContext | null} */
  let cap = null;
  try {
    await audioReady(); // the playback context, started by this click
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    // The capture context runs at the track's own rate (the browser's default rate when the track does not say).
    const track = stream.getAudioTracks()[0];
    const want = track && typeof track.getSettings === 'function' ? track.getSettings().sampleRate : undefined;
    cap = typeof want === 'number' && want > 0
      ? new AudioContext({ sampleRate: want, latencyHint: 'interactive' })
      : new AudioContext({ latencyHint: 'interactive' });
    if (cap.state === 'suspended') cap.resume();
    await cap.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url));
    const c = cap;
    const rate = Math.round(c.sampleRate);
    const source = c.createMediaStreamSource(stream);
    // One output, muted and connected, so that every browser runs process().
    const node = new AudioWorkletNode(c, 'operarius-capture', { numberOfInputs: 1, numberOfOutputs: 1 });
    const mute = c.createGain();
    mute.gain.value = 0;
    const ch = new MessageChannel();
    node.port.postMessage(ch.port1, [ch.port1]);
    const bitrate = Number(/** @type {HTMLSelectElement} */ ($('bitrate')).value);
    const id = startJob({ type: 'rec-start', port: ch.port2, bitrate, rate }, (m) => {
      if (m.type === 'rec-started') {
        source.connect(node);
        node.connect(mute);
        mute.connect(c.destination);
        setStatus(el, 'recording', `Recording at ${bitrate / 1000} kbit/s…`);
        $('rec-stop').toggleAttribute('disabled', false);
      } else if (m.type === 'recorded') {
        handlers.delete(id);
        recordDone(m.bytes, m.samples, m.dropped, m.captured, m.rate);
      } else if (m.type === 'error') {
        handlers.delete(id);
        recordCleanup();
        setStatus(el, 'error', `Recording failed: ${m.message}`);
        $('rec-start').toggleAttribute('disabled', false);
      }
    }, [ch.port2]);
    rec = { id, stream, cap, node, source, mute };
  } catch (err) {
    if (rec) recordCleanup();
    else {
      if (stream) for (const t of stream.getTracks()) t.stop();
      if (cap) cap.close();
    }
    setStatus(el, 'error', `Could not record: ${/** @type {Error} */ (err).message}`);
    $('rec-start').toggleAttribute('disabled', false);
  }
}

function recordStop() {
  if (!rec) return;
  $('rec-stop').toggleAttribute('disabled', true);
  setStatus($('rec-status'), 'stopping', 'Finishing the file…');
  codec().postMessage({ type: 'rec-stop', id: rec.id });
}

function recordCleanup() {
  if (!rec) return;
  for (const t of rec.stream.getTracks()) t.stop();
  rec.source.disconnect();
  rec.node.disconnect();
  rec.mute.disconnect();
  rec.cap.close();
  rec = null;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} samples at 48 kHz
 * @param {number} dropped
 * @param {number} captured at the microphone's rate
 * @param {number} rate the microphone's (the capture context's) rate
 */
function recordDone(bytes, samples, dropped, captured, rate) {
  recordCleanup();
  revokeDownload();
  recording = bytes;
  const lost = dropped > 0 ? `; ${dropped} audio quanta dropped (the encoder fell behind)` : '';
  const from = rate !== 48000 ? `; the microphone ran at ${rate} Hz, resampled to 48 kHz` : '';
  setStatus($('rec-status'), 'recorded', `${seconds(samples)} recorded (${samples} samples), ${bytes.length} bytes${from}${lost}.`, {
    samples, captured, rate, bytes: bytes.length, dropped,
  });
  $('rec-start').toggleAttribute('disabled', false);
  $('rec-play').toggleAttribute('disabled', false);
  $('rec-download').toggleAttribute('disabled', false);
  $('stream-rec').toggleAttribute('disabled', false);
}

async function recordPlay() {
  if (!recording) return;
  const el = $('rec-status');
  try {
    const r = await decodeToBuffer(new Blob([recording], { type: 'audio/ogg' }));
    setStatus(el, 'playing', `Decoded ${r.samples} samples in ${Math.round(r.ms)} ms; playing…`, { decoded: r.samples });
    await play(r.buffer);
    setStatus(el, 'played', `Decoded ${r.samples} samples in ${Math.round(r.ms)} ms; played.`, { decoded: r.samples });
  } catch (err) {
    setStatus(el, 'error', `Could not play the recording: ${/** @type {Error} */ (err).message}`);
  }
}

/** The download's Blob URL, revoked once used, when replaced and when the page goes away. */
let downloadUrl = '';
/** @type {ReturnType<typeof setTimeout> | undefined} */
let revokeTimer;

function revokeDownload() {
  clearTimeout(revokeTimer);
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = '';
}

function recordDownload() {
  if (!recording) return;
  revokeDownload();
  downloadUrl = URL.createObjectURL(new Blob([recording], { type: 'audio/ogg' }));
  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = 'recording.opus';
  a.click();
  // Long enough for every browser to start the download.
  revokeTimer = setTimeout(revokeDownload, 10000);
}

// --- 3. stream through an AudioWorklet --------------------------------------------

/** @param {Blob} blob */
async function stream(blob) {
  const el = $('stream-status');
  if (playing) playing.stop();
  try {
    const c = await audioReady();
    setStatus(el, 'streaming', 'Streaming…');
    const ch = new MessageChannel();
    /** @type {AudioWorkletNode | null} */
    let node = null;
    /** @type {{ samples: number, hash: string, ms: number } | null} */
    let decoded = null;
    /** @type {{ played: number, underruns: number } | null} */
    let played = null;
    const finish = () => {
      if (!decoded || !played) return;
      if (node) node.disconnect();
      setStatus(el, 'played', `Streamed ${played.played} samples (${seconds(played.played)}), ${played.underruns} underrun(s).`, {
        played: played.played, decoded: decoded.samples, underruns: played.underruns, hash: decoded.hash,
      });
    };
    const id = startJob({ type: 'stream', file: blob, port: ch.port2 }, (m) => {
      if (m.type === 'head') {
        node = new AudioWorkletNode(c, 'operarius-stream-player', {
          numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [m.head.channels],
          processorOptions: { channels: m.head.channels },
        });
        node.port.onmessage = (e) => {
          played = e.data;
          finish();
        };
        node.port.postMessage(ch.port1, [ch.port1]);
        node.connect(c.destination);
      } else if (m.type === 'done') {
        handlers.delete(id);
        decoded = m;
        finish();
      } else if (m.type === 'error') {
        handlers.delete(id);
        if (node) node.disconnect();
        setStatus(el, 'error', `Could not stream: ${m.message}`);
      }
    }, [ch.port2]);
  } catch (err) {
    setStatus(el, 'error', `Could not stream: ${/** @type {Error} */ (err).message}`);
  }
}

// --- wiring -----------------------------------------------------------------------

function init() {
  /** @type {string[]} */
  const missing = [];
  if (typeof AudioContext === 'undefined' || !('audioWorklet' in AudioContext.prototype)) missing.push('AudioWorklet');
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') missing.push('microphone access (getUserMedia; needs https or localhost)');
  if (typeof Blob === 'undefined' || typeof Blob.prototype.stream !== 'function') missing.push('Blob.stream()');
  setStatus($('support'), missing.length ? 'missing' : 'ok', missing.length ? `Not available in this browser: ${missing.join(', ')}.` : 'All the features this demo needs are present.');
  try {
    codec();
  } catch (err) {
    setStatus($('support'), 'error', `The codec worker failed to start: ${/** @type {Error} */ (err).message}`);
  }

  const input = /** @type {HTMLInputElement} */ ($('file'));
  input.addEventListener('click', () => audio()); // a user gesture: lets the AudioContext start
  input.addEventListener('change', () => {
    file = input.files && input.files.length > 0 ? input.files[0] : null;
    decodeFile();
  });
  $('play-file').addEventListener('click', () => {
    if (fileBuffer) play(fileBuffer);
  });
  $('stop-file').addEventListener('click', () => {
    if (playing) playing.stop();
  });
  $('rec-start').addEventListener('click', recordStart);
  $('rec-stop').addEventListener('click', recordStop);
  $('rec-play').addEventListener('click', recordPlay);
  $('rec-download').addEventListener('click', recordDownload);
  $('stream-file').addEventListener('click', () => {
    if (file) stream(file);
  });
  $('stream-rec').addEventListener('click', () => {
    if (recording) stream(new Blob([recording], { type: 'audio/ogg' }));
  });
  addEventListener('pagehide', revokeDownload);
}

init();
