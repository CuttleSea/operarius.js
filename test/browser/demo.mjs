// SPDX-License-Identifier: LGPL-3.0-or-later
// The browser test of demo/ (Stage 6.2), run outside `node --test`:
//
//   node test/browser/demo.mjs        (with Playwright and its Chromium resolvable, see README)
//
// It starts a static server on 127.0.0.1 (a free port) that serves demo/ and
// the library modules with the demo's Content-Security-Policy as a response
// header (plus a report-uri on the same server), opens the demo in headless
// Chromium with a fake microphone, and checks:
//   1. a JS-written file (mode 'auto', with hostile tags) and an
//      opusenc-written one (when $OPERARIUS_REF has opusenc) decode in the
//      page's worker bit-exactly as in Node, and play to the end; the tags
//      appear as text, never as markup;
//   2. the same files streamed through the AudioWorklet ring play every sample;
//   3. a recording from the fake microphone (record -> encode -> decode;
//      Chromium's fake device says 44100 Hz, so it runs in a 44.1 kHz capture
//      context and the worker resamples it) comes back with
//      ceil(captured x 48000 / rate) samples, nothing dropped; it plays, it
//      streams, and it downloads with the same bytes; then, with the track's
//      rate stubbed (getSettings) to 48000, 44100 and 16000, the capture context
//      runs at that rate and the round trip length is captured x 48000 / rate
//      within one capture block (48000: exactly the samples captured);
//   4. no CSP violation (securitypolicyviolation events, CSP reports, console),
//      no console error, no page error, no request leaving the server.
// The server is closed at the end, and the test checks that its port is no
// longer listening.
//
// Under `node --test` (which also picks up files in test/) it registers one
// skipped test and does nothing else.

import { createServer } from 'node:http';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_TEST_CONTEXT) {
  const { test } = await import('node:test');
  test('browser demo (run it outside node --test: node test/browser/demo.mjs)', { skip: true });
} else {
  await main();
}

async function main() {
  const { OggOpus } = await import('../../ogg.js');
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const refDir = resolve(process.env.OPERARIUS_REF ?? join(repo, 'reference'));
  const opusenc = join(refDir, 'deps', 'bin', 'opusenc');

  // Playwright is not a dependency of this repo: it is resolved from
  // $PLAYWRIGHT_DIR, else from the current directory.
  const req = createRequire(join(resolve(process.env.PLAYWRIGHT_DIR ?? process.cwd()), 'package.json'));
  /** @type {typeof import('playwright')} */
  const { chromium } = req('playwright');

  const CSP = "default-src 'self'; script-src 'self'; worker-src 'self'";

  let failures = 0;
  /** @param {boolean} ok @param {string} what */
  const check = (ok, what) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok) failures++;
  };

  // --- the files ---------------------------------------------------------------

  /** The same FNV-1a over float bits as demo/codec-worker.js. */
  const hashOf = (/** @type {Float32Array[][]} */ blocks) => {
    let h = 0x811c9dc5;
    for (const block of blocks) {
      for (const f of block) {
        const u = new Uint32Array(f.buffer, f.byteOffset, f.length);
        for (let i = 0; i < u.length; i++) {
          const v = u[i];
          h = Math.imul(h ^ (v & 0xff), 0x01000193);
          h = Math.imul(h ^ ((v >>> 8) & 0xff), 0x01000193);
          h = Math.imul(h ^ ((v >>> 16) & 0xff), 0x01000193);
          h = Math.imul(h ^ (v >>> 24), 0x01000193);
        }
      }
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };
  /** Node's decode, block by block as the page's worker reads it. */
  const nodeDecode = (/** @type {Uint8Array} */ bytes) => {
    const r = new OggOpus.Reader();
    const blocks = r.push(bytes);
    r.end();
    return { samples: r.samples, channels: /** @type {any} */ (r.head).channels, hash: hashOf(blocks) };
  };

  // 2 s of generated stereo: a chirp on the left, two tones on the right.
  const N = 96000;
  const left = new Float32Array(N);
  const right = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const t = i / 48000;
    left[i] = 0.4 * Math.sin(2 * Math.PI * (200 * t + 900 * t * t));
    right[i] = 0.25 * Math.sin(2 * Math.PI * 440 * t) + 0.15 * Math.sin(2 * Math.PI * 1320 * t);
  }
  const hostileTag = 'TITLE=<img src=x id=injected onerror="document.title=1"><script>document.title=2</script>';
  const jsFile = OggOpus.encode([left, right], {
    mode: 'auto', bitrate: 64000, serial: 1, tags: { comments: [hostileTag, 'ARTIST=Generated test signal — チャープ'] },
  });
  /** @type {{ name: string, bytes: Uint8Array }[]} */
  const files = [{ name: 'js-auto-64k.opus', bytes: jsFile }];

  let tmp = '';
  if (existsSync(opusenc)) {
    tmp = await mkdtemp(join(tmpdir(), 'operarius-demo-'));
    const raw = Buffer.alloc(N * 4);
    for (let i = 0; i < N; i++) {
      raw.writeInt16LE(Math.round(left[i] * 32767), 4 * i);
      raw.writeInt16LE(Math.round(right[i] * 32767), 4 * i + 2);
    }
    await writeFile(join(tmp, 'in.raw'), raw);
    const r = spawnSync(opusenc, ['--quiet', '--raw', '--raw-bits', '16', '--raw-rate', '48000', '--raw-chan', '2',
      '--bitrate', '96', join(tmp, 'in.raw'), join(tmp, 'out.opus')], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`opusenc failed: ${r.stderr}`);
    files.push({ name: 'opusenc-96k.opus', bytes: new Uint8Array(await readFile(join(tmp, 'out.opus'))) });
  } else {
    console.log(`skip opusenc-written file: no opusenc under OPERARIUS_REF (${refDir === join(repo, 'reference') ? 'reference/' : 'OPERARIUS_REF'})`);
  }

  // --- the server --------------------------------------------------------------

  const TYPES = new Map([['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8']]);
  /** @type {string[]} */
  const cspReports = [];
  /** @type {string[]} */
  const served = [];
  const server = createServer(async (rq, rs) => {
    const url = new URL(rq.url ?? '/', 'http://localhost');
    if (rq.method === 'POST' && url.pathname === '/csp-report') {
      let body = '';
      for await (const c of rq) body += c;
      cspReports.push(body);
      rs.writeHead(204).end();
      return;
    }
    const path = resolve(repo, `.${decodeURIComponent(url.pathname)}`);
    const type = TYPES.get(extname(path));
    // Only demo/ and the library's modules: never tools/, test/ or reference/.
    const rel = path.slice(repo.length + 1);
    const allowed = path.startsWith(repo + sep) && type !== undefined
      && (/^(demo|core|celt|silk)\//.test(rel.split(sep).join('/')) || /^[a-z]+\.js$/.test(rel));
    if (rq.method !== 'GET' || !allowed || !existsSync(path)) {
      rs.writeHead(404).end();
      return;
    }
    served.push(rel);
    rs.writeHead(200, {
      'Content-Type': type,
      'Content-Security-Policy': `${CSP}; report-uri /csp-report`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    rs.end(await readFile(path));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const origin = `http://127.0.0.1:${port}`;

  // --- the browser -------------------------------------------------------------

  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  /** @type {string[]} */
  const consoleErrors = [];
  /** @type {string[]} */
  const pageErrors = [];
  /** @type {string[]} */
  const foreign = [];
  try {
    console.log(`# Chromium ${browser.version()} (Playwright, headless)`);
    const context = await browser.newContext({ acceptDownloads: true });
    await context.grantPermissions(['microphone'], { origin });
    const page = await context.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('worker', (w) => w.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(`worker: ${m.text()}`);
    }));
    page.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(`${origin}/`) && !u.startsWith('blob:') && !u.startsWith('data:')) foreign.push(u);
    });
    // Collect every securitypolicyviolation of the document.
    await page.addInitScript(() => {
      /** @type {any} */ (window).cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        /** @type {any} */ (window).cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    await page.goto(`${origin}/demo/index.html`);
    await page.waitForFunction(() => document.getElementById('support')?.dataset.state);
    const support = await page.$eval('#support', (e) => [e.dataset.state, e.textContent]);
    check(support[0] === 'ok', `feature check: ${support[1]}`);

    /** Wait until #id's data-state is `state` (or 'error'); returns its dataset. */
    const waitState = async (/** @type {string} */ id, /** @type {string} */ state) => {
      await page.waitForFunction(([i, s]) => {
        const st = document.getElementById(i)?.dataset.state;
        return st === s || st === 'error';
      }, [id, state], { timeout: 120000 });
      return page.$eval(`#${id}`, (e) => ({ ...e.dataset, text: e.textContent }));
    };

    // 1 + 2: files.
    for (const f of files) {
      const want = nodeDecode(f.bytes);
      await page.setInputFiles('#file', { name: f.name, mimeType: 'audio/ogg', buffer: Buffer.from(f.bytes) });
      const d = await waitState('file-status', 'played');
      check(d.state === 'played', `${f.name}: decoded and played to the end (${d.text})`);
      check(Number(d.samples) === want.samples && Number(d.channels) === want.channels,
        `${f.name}: ${d.samples} samples × ${d.channels} channels (Node: ${want.samples} × ${want.channels})`);
      check(d.hash === want.hash, `${f.name}: decode bit-exact with Node (hash ${d.hash}, Node ${want.hash})`);
      if (f.name.startsWith('js-')) {
        const tags = await page.$$eval('#file-tags li', (lis) => lis.map((li) => li.textContent));
        const markup = await page.$$eval('#file-tags *', (els) => els.filter((e) => e.tagName !== 'LI').length);
        const title = await page.title();
        check(tags[0] === hostileTag && markup === 0 && !(await page.$('#injected')) && title.startsWith('operarius.js'),
          `${f.name}: hostile tag shown as text only (no element made, no script run)`);
      }
      await page.click('#stream-file');
      const s = await waitState('stream-status', 'played');
      check(s.state === 'played' && Number(s.played) === want.samples && s.hash === want.hash,
        `${f.name}: streamed through the AudioWorklet: ${s.played} of ${want.samples} samples played, ${s.underruns} underrun(s), hash ${s.hash}`);
    }

    // 3: record -> encode -> decode.
    await page.selectOption('#bitrate', '32000');
    await page.click('#rec-start');
    const started = await waitState('rec-status', 'recording');
    check(started.state === 'recording', `recording started (${started.text})`);
    await page.waitForTimeout(3000);
    await page.click('#rec-stop');
    const r = await waitState('rec-status', 'recorded');
    const captured = Number(r.captured);
    const rate = Number(r.rate);
    const encoded = Number(r.samples);
    check(r.state === 'recorded' && encoded >= 48000 * 2, `recorded: ${r.text}`);
    check(rate > 0 && encoded === Math.ceil((captured * 48000) / rate), `captured at the track's rate: ${captured} at ${rate} Hz -> ${encoded} at 48 kHz`);
    check(Number(r.dropped) === 0, `capture worklet: ${r.dropped} quanta dropped`);
    await page.click('#rec-play');
    const p = await waitState('rec-status', 'played');
    check(p.state === 'played' && Number(p.decoded) === encoded, `round trip: ${p.decoded} samples decoded and played, ${encoded} encoded`);
    await page.click('#stream-rec');
    const s = await waitState('stream-status', 'played');
    check(s.state === 'played' && Number(s.played) === encoded, `recording streamed through the AudioWorklet: ${s.played} of ${encoded} samples, ${s.underruns} underrun(s)`);
    const dl = page.waitForEvent('download');
    await page.click('#rec-download');
    const download = await dl;
    const stream = await download.createReadStream();
    let dlBytes = 0;
    for await (const c of stream) dlBytes += c.length;
    check(download.suggestedFilename() === 'recording.opus' && dlBytes === Number(r.bytes),
      `download: ${download.suggestedFilename()}, ${dlBytes} bytes (recording ${r.bytes} bytes)`);

    // 3b: the microphone at 48000, 44100 and 16000 Hz (the track's rate stubbed; Chromium
    // resamples its fake device to the capture context).
    for (const micRate of [48000, 44100, 16000]) {
      const p2 = await context.newPage();
      p2.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(m.text());
      });
      p2.on('pageerror', (e) => pageErrors.push(String(e)));
      await p2.addInitScript((mr) => {
        const gs = MediaStreamTrack.prototype.getSettings;
        MediaStreamTrack.prototype.getSettings = function () {
          const o = gs.call(this);
          if (this.kind === 'audio') o.sampleRate = mr;
          return o;
        };
        /** @type {any} */ (window).capRates = [];
        const AC = window.AudioContext;
        window.AudioContext = class extends AC {
          /** @param {AudioContextOptions} [o] */
          constructor(o) {
            super(o);
            /** @type {any} */ (window).capRates.push(this.sampleRate);
          }
        };
        /** @type {any} */ (window).cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          /** @type {any} */ (window).cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
        });
      }, micRate);
      await p2.goto(`${origin}/demo/index.html`);
      const wait2 = async (/** @type {string} */ id, /** @type {string} */ state) => {
        await p2.waitForFunction(([i, st]) => {
          const x = document.getElementById(i)?.dataset.state;
          return x === st || x === 'error';
        }, [id, state], { timeout: 120000 });
        return p2.$eval(`#${id}`, (e) => ({ ...e.dataset, text: e.textContent }));
      };
      await p2.click('#rec-start');
      await wait2('rec-status', 'recording');
      await p2.waitForTimeout(2500);
      await p2.click('#rec-stop');
      const r2 = await wait2('rec-status', 'recorded');
      await p2.click('#rec-play');
      const p3 = await wait2('rec-status', 'played');
      const cap2 = Number(r2.captured);
      const dec = Number(p3.decoded);
      const want = (cap2 * 48000) / micRate;
      const rates = await p2.evaluate(() => /** @type {any} */ (window).capRates);
      check(rates.includes(micRate) && Number(r2.rate) === micRate, `mic at ${micRate} Hz: a capture context at ${micRate} Hz (contexts ${rates.join(', ')})`);
      check(p3.state === 'played' && dec === Number(r2.samples) && Math.abs(dec - want) <= (1920 * 48000) / micRate
        && (micRate !== 48000 || dec === cap2) && cap2 >= 2 * micRate,
        `mic at ${micRate} Hz: ${cap2} captured -> ${dec} decoded (x 48000 / rate = ${want.toFixed(1)})`);
      const v2 = await p2.evaluate(() => /** @type {any} */ (window).cspViolations);
      check(v2.length === 0, `mic at ${micRate} Hz: securitypolicyviolation events: ${v2.length}`);
      await p2.close();
    }

    // 4: CSP, console, network.
    const violations = await page.evaluate(() => /** @type {any} */ (window).cspViolations);
    check(violations.length === 0, `securitypolicyviolation events: ${violations.length}${violations.length ? ` (${violations.join('; ')})` : ''}`);
    check(cspReports.length === 0, `CSP reports received: ${cspReports.length}${cspReports.length ? ` (${cspReports.join('; ')})` : ''}`);
    check(consoleErrors.length === 0, `console errors: ${consoleErrors.length}${consoleErrors.length ? ` (${consoleErrors.join('; ')})` : ''}`);
    check(pageErrors.length === 0, `page errors: ${pageErrors.length}${pageErrors.length ? ` (${pageErrors.join('; ')})` : ''}`);
    check(foreign.length === 0, `requests outside the server: ${foreign.length}${foreign.length ? ` (${foreign.join(' ')})` : ''}`);
    console.log(`# served: ${[...new Set(served)].length} files`);
    await context.close();
  } finally {
    await browser.close();
    await new Promise((ok) => server.close(() => ok(undefined)));
    server.closeAllConnections?.();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
  const ss = spawnSync('ss', ['-tlnH', `sport = :${port}`], { encoding: 'utf8' });
  check(ss.status === 0 && ss.stdout.trim() === '', `server on port ${port} closed (ss -tln shows ${ss.stdout.trim() === '' ? 'nothing' : ss.stdout.trim()})`);

  console.log(failures === 0 ? '# browser demo: all checks passed' : `# browser demo: ${failures} check(s) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}
