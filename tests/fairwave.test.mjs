/*
 * Fairwave end-to-end test suite.
 *
 * Zero dependencies: Node built-ins + a locally installed Chrome/Edge driven
 * headless over the Chrome DevTools Protocol. Drawing tests use real mouse
 * input (Input.dispatchMouseEvent), not synthetic DOM events. Audio tests
 * render the actual AudioWorklet source through an OfflineAudioContext and
 * analyse the samples sample-by-sample.
 *
 * Run:  node tests/fairwave.test.mjs     (or: npm test)
 * Env:  CHROME_PATH=...  to override browser location
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'output');
fs.mkdirSync(OUT, { recursive: true });

const SR = 48000;
const VIEW_W = 1280;
const VIEW_H = 1000;

/* ------------------------------------------------------------------------ */
/* Tiny test harness                                                        */
/* ------------------------------------------------------------------------ */
const results = [];
let currentGroup = '';
function group(name) {
  currentGroup = name;
  console.log(`\n\u25CF ${name}`);
}
function check(name, ok, detail = '') {
  results.push({ group: currentGroup, name, ok: !!ok, detail: String(detail) });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  \u2014 ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------------ */
/* DSP helpers (Node side)                                                  */
/* ------------------------------------------------------------------------ */
function harmonicSpectrum(buf, count = 32) {
  const N = buf.length;
  const mags = [];
  for (let h = 1; h <= count; h++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < N; i++) {
      const a = (2 * Math.PI * h * i) / N;
      re += buf[i] * Math.cos(a);
      im += buf[i] * Math.sin(a);
    }
    mags.push(((2 / N) * Math.hypot(re, im)) / 128);
  }
  const max = Math.max(...mags) || 1;
  return mags.map((m) => m / max);
}

function correlation(a, b) {
  const n = a.length;
  const ma = a.reduce((s, v) => s + v, 0) / n;
  const mb = b.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return num / Math.sqrt(da * db || 1);
}

function estimatePitch(x, sr) {
  const minLag = Math.floor(sr / 2000);
  const maxLag = Math.ceil(sr / 60);
  const N = x.length - maxLag - 1;
  const acf = new Float64Array(maxLag + 2);
  let e0 = 0;
  for (let i = 0; i < N; i++) e0 += x[i] * x[i];
  for (let lag = minLag; lag <= maxLag + 1; lag++) {
    let s = 0;
    let e1 = 0;
    for (let i = 0; i < N; i++) {
      s += x[i] * x[i + lag];
      e1 += x[i + lag] * x[i + lag];
    }
    acf[lag] = s / Math.sqrt(e0 * e1 || 1);
  }
  let best = -Infinity;
  for (let l = minLag; l <= maxLag; l++) best = Math.max(best, acf[l]);
  // First local peak close to the global max = fundamental period (avoids octave errors).
  let lag = minLag;
  for (let l = minLag + 1; l <= maxLag; l++) {
    if (acf[l] >= 0.97 * best && acf[l] >= acf[l - 1] && acf[l] >= acf[l + 1]) {
      lag = l;
      break;
    }
  }
  const a = acf[lag - 1];
  const b = acf[lag];
  const c = acf[lag + 1];
  const p = 0.5 * (a - c) / (a - 2 * b + c || 1);
  return { freq: sr / (lag + p), clarity: b };
}

function windowPeaks(x, win) {
  const out = [];
  for (let i = 0; i + win <= x.length; i += win) {
    let m = 0;
    for (let j = i; j < i + win; j++) m = Math.max(m, Math.abs(x[j]));
    out.push(m);
  }
  return out;
}

function rms(x, from = 0, to = x.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

function hfEnergyFraction(x, start, sr, aboveHz) {
  const N = 2048;
  let total = 0;
  let hf = 0;
  for (let k = 1; k < N / 2; k++) {
    let re = 0;
    let im = 0;
    for (let n = 0; n < N; n++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (N - 1)); // Hann
      const a = (2 * Math.PI * k * n) / N;
      const v = x[start + n] * w;
      re += v * Math.cos(a);
      im -= v * Math.sin(a);
    }
    const p = re * re + im * im;
    total += p;
    if ((k * sr) / N >= aboveHz) hf += p;
  }
  return hf / (total || 1);
}

const clampInt8 = (v) => Math.max(-128, Math.min(127, Math.round(v)));

function synthHarmonics(h) {
  const raw = [];
  let peak = 0;
  for (let i = 0; i < 128; i++) {
    let s = 0;
    for (let k = 0; k < h.length; k++) if (h[k] > 1e-4) s += h[k] * Math.sin((2 * Math.PI * (k + 1) * i) / 128);
    raw.push(s);
    peak = Math.max(peak, Math.abs(s));
  }
  return raw.map((v) => clampInt8((v * 127) / (peak || 1)));
}

/* ------------------------------------------------------------------------ */
/* Static file server (same process, so the sandbox can reach it)           */
/* ------------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.json': 'application/json'
};
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p === '/') p = '/index.html';
      const fp = path.join(ROOT, p);
      if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
      fs.createReadStream(fp).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

/* ------------------------------------------------------------------------ */
/* Minimal CDP client                                                       */
/* ------------------------------------------------------------------------ */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    };
  }
  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve(new CDP(ws));
      ws.onerror = () => reject(new Error(`WebSocket connection failed: ${url}`));
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  on(fn) {
    this.listeners.push(fn);
  }
  waitFor(method, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), timeout);
      this.on((m) => {
        if (m.method === method) {
          clearTimeout(t);
          resolve(m.params);
        }
      });
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result.value;
  }
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------------ */
/* In-page helpers (serialised into the page)                               */
/* ------------------------------------------------------------------------ */
function installPageHelpers() {
  const fw = window.fairwave;
  if (!fw) return false;
  window.__sent = [];
  window.__t = {
    snapshot() {
      return {
        A: Array.from(fw.bufferA),
        B: Array.from(fw.bufferB),
        M: Array.from(fw.morphedBuffer),
        hA: Array.from(fw.harmonicsA),
        hB: Array.from(fw.harmonicsB),
        page: fw.state.page,
        slot: fw.state.activeSlot,
        morph: fw.state.morph,
        notes: [...fw.state.activeNotes.keys()],
        readout: document.getElementById('cursor-readout').textContent,
        voiceReadout: document.getElementById('voice-readout').textContent,
        octave: document.getElementById('octave-label').textContent,
        pressedKeys: [...document.querySelectorAll('.key.pressed')].map((k) => Number(k.dataset.midi))
      };
    },
    async startAudio() {
      const ok = await fw.ensureAudioReady();
      if (ok && !this.spy) {
        const port = fw.workletNode.port;
        const orig = port.postMessage.bind(port);
        port.postMessage = (m) => {
          window.__sent.push({
            type: m.type,
            buffer: m.buffer ? Array.from(m.buffer) : undefined,
            midi: m.midi,
            freq: m.freq,
            velocity: m.velocity
          });
          return orig(m);
        };
        this.spy = true;
      }
      return { ok, state: fw.audioCtx && fw.audioCtx.state, sampleRate: fw.audioCtx && fw.audioCtx.sampleRate };
    },
    lastSent(type) {
      for (let i = window.__sent.length - 1; i >= 0; i--) if (window.__sent[i].type === type) return window.__sent[i];
      return null;
    },
    rect(sel) {
      const el = document.querySelector(sel);
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    },
    amberPixels(x0, y0, x1, y1) {
      const c = document.getElementById('editor-canvas');
      const ctx = c.getContext('2d');
      const s = c.width / c.getBoundingClientRect().width;
      const img = ctx.getImageData(Math.round(x0 * s), Math.round(y0 * s), Math.max(1, Math.round((x1 - x0) * s)), Math.max(1, Math.round((y1 - y0) * s)));
      let n = 0;
      for (let i = 0; i < img.data.length; i += 4) {
        const r = img.data[i];
        const g = img.data[i + 1];
        const b = img.data[i + 2];
        if (r > 190 && g > 90 && g < 150 && b < 70) n++;
      }
      return n;
    },
    setRange(id, value) {
      const el = document.getElementById(id);
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return el.value;
    },
    liveRms() {
      const a = fw.analyserNode;
      if (!a) return null;
      const d = new Float32Array(a.fftSize);
      a.getFloatTimeDomainData(d);
      let s = 0;
      for (const v of d) s += v * v;
      return Math.sqrt(s / d.length);
    },
    async render(opts = {}) {
      const sr = opts.sampleRate || 48000;
      const seconds = opts.seconds || 1;
      const ctx = new OfflineAudioContext(1, Math.round(sr * seconds), sr);
      const url = URL.createObjectURL(new Blob([fw.WORKLET_SOURCE], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const node = new AudioWorkletNode(ctx, 'fairwave-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1]
      });
      let last = node;
      const useFilter = opts.filter ?? fw.state.filterEnabled;
      if (useFilter) {
        const f = ctx.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.value = opts.cutoff ?? fw.state.filterCutoff;
        f.Q.value = opts.Q ?? fw.state.filterQ;
        node.connect(f);
        last = f;
      }
      last.connect(ctx.destination);
      const wave = new Int8Array(opts.wave ?? fw.morphedBuffer);
      const adsr = opts.adsr ?? { ...fw.state.adsr };
      const tick = () => new Promise((r) => setTimeout(r, 40));
      ctx.suspend(0).then(async () => {
        node.port.postMessage({ type: 'wave', buffer: wave });
        node.port.postMessage({ type: 'adsr', ...adsr });
        node.port.postMessage({ type: 'noteOn', midi: 69, freq: opts.freq ?? 440, velocity: opts.velocity ?? 1 });
        await tick();
        ctx.resume();
      });
      if (opts.noteOffAt) {
        ctx.suspend(opts.noteOffAt).then(async () => {
          node.port.postMessage({ type: 'noteOff', midi: 69 });
          await tick();
          ctx.resume();
        });
      }
      const out = await ctx.startRendering();
      return { samples: Array.from(out.getChannelData(0)), wave: Array.from(wave), adsr };
    }
  };
  return true;
}

/* ------------------------------------------------------------------------ */
/* Browser launch                                                           */
/* ------------------------------------------------------------------------ */
function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

async function launchBrowser(url) {
  const exe = findBrowser();
  if (!exe) throw new Error('No Chrome/Edge found. Set CHROME_PATH.');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fairwave-cdp-'));
  const proc = spawn(exe, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    `--window-size=${VIEW_W},${VIEW_H}`,
    url
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error(`Browser did not expose DevTools in time.\n${buf}`)), 30000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(t);
      reject(new Error(`Browser exited early (code ${code}).\n${buf}`));
    });
  });

  const port = new URL(wsUrl).port;
  let pageWs = null;
  for (let i = 0; i < 50 && !pageWs; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.startsWith(url.split('/index')[0]));
      if (page) pageWs = page.webSocketDebuggerUrl;
    } catch { /* not ready yet */ }
    if (!pageWs) await sleep(100);
  }
  if (!pageWs) throw new Error('Could not find Fairwave page target');
  return { proc, profile, pageWs, exe };
}

/* ------------------------------------------------------------------------ */
/* Main                                                                     */
/* ------------------------------------------------------------------------ */
const server = await startServer();
const baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
let browser = null;
let cdp = null;

const hardTimeout = setTimeout(() => {
  console.error('\nHard timeout (180s) reached.');
  cleanup().then(() => process.exit(2));
}, 180000);

async function cleanup() {
  clearTimeout(hardTimeout);
  if (cdp) cdp.close();
  if (browser) {
    try { browser.proc.kill(); } catch { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(browser.profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }
  server.close();
}

try {
  browser = await launchBrowser(baseUrl);
  cdp = await CDP.connect(browser.pageWs);
  console.log(`Browser: ${browser.exe}\nURL:     ${baseUrl}`);

  /* Collect console errors, exceptions, failed or external network requests */
  const consoleErrors = [];
  const externalRequests = [];
  const failedRequests = [];
  cdp.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(m.params.entry.text);
    if (m.method === 'Network.requestWillBeSent') {
      const u = m.params.request.url;
      if (!/^(http:\/\/127\.0\.0\.1|data:|blob:)/.test(u)) externalRequests.push(u);
    }
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) failedRequests.push(`${m.params.response.status} ${m.params.response.url}`);
    if (m.method === 'Network.loadingFailed' && !m.params.canceled) failedRequests.push(`${m.params.errorText} ${m.params.requestId}`);
  });

  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEW_W, height: VIEW_H, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  const loaded = cdp.waitFor('Page.loadEventFired');
  await cdp.send('Page.reload', { ignoreCache: true });
  await loaded;
  await cdp.eval('document.fonts.ready.then(() => true)');
  await sleep(300);

  const installed = await cdp.eval(`(${installPageHelpers.toString()})()`);
  const snap = () => cdp.eval('window.__t.snapshot()');
  const rect = (sel) => cdp.eval(`window.__t.rect(${JSON.stringify(sel)})`);

  async function screenshot(name) {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  }

  /* Real mouse input */
  async function mouse(type, x, y, pressed) {
    await cdp.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: pressed || type !== 'mouseMoved' ? 'left' : 'none',
      buttons: pressed ? 1 : 0,
      clickCount: type === 'mouseMoved' ? 0 : 1,
      pointerType: 'mouse'
    });
  }
  async function click(x, y) {
    await mouse('mouseMoved', x, y, false);
    await mouse('mousePressed', x, y, true);
    await mouse('mouseReleased', x, y, false);
    await sleep(30);
  }
  async function clickSel(sel) {
    const r = await rect(sel);
    await click(r.x + r.width / 2, r.y + r.height / 2);
  }
  async function drag(points) {
    const [first, ...rest] = points;
    await mouse('mouseMoved', first[0], first[1], false);
    await mouse('mousePressed', first[0], first[1], true);
    for (const [x, y] of rest) await mouse('mouseMoved', x, y, true);
    const last = points[points.length - 1];
    await mouse('mouseReleased', last[0], last[1], false);
    await sleep(40);
  }
  async function key(type, keyName, code, vk) {
    await cdp.send('Input.dispatchKeyEvent', {
      type,
      key: keyName,
      code,
      windowsVirtualKeyCode: vk,
      ...(type === 'keyDown' ? { text: keyName } : {})
    });
  }

  /* Page 6 coordinate mapping (mirrors the app: padY = 14) */
  async function page6Mapper() {
    const r = await rect('#editor-canvas');
    const padY = 14;
    const usableH = r.height - padY * 2;
    return {
      r,
      x: (idx) => r.x + ((idx + 0.5) * r.width) / 128,
      y: (val) => r.y + padY + (1 - val / 128) * (usableH / 2),
      top: r.y + 1,
      bottom: r.y + r.height - 1,
      left: r.x + 1,
      right: r.x + r.width - 1
    };
  }

  /* ====================================================================== */
  group('1. Load, assets & zero-network contract');
  /* ====================================================================== */
  check('Page script initialises without errors', consoleErrors.length === 0, consoleErrors.join(' | ') || 'clean');
  check('Inspection hook window.fairwave is available', installed === true);
  if (!installed) throw new Error('Cannot continue: app script did not initialise');
  const fontsLoaded = await cdp.eval(`[
    document.fonts.check('700 12px Syncopate'),
    document.fonts.check('400 16px Jost'),
    document.fonts.check('500 12px "Plex Mono"')
  ]`);
  check('Self-hosted fonts loaded (Syncopate, Jost, Plex Mono)', fontsLoaded.every(Boolean), JSON.stringify(fontsLoaded));
  check('No external network requests', externalRequests.length === 0, externalRequests.join(', ') || '0 external');
  check('No failed (4xx/5xx) requests', failedRequests.length === 0, failedRequests.join(', ') || 'none');
  const shotDefault = await screenshot('01-default-patch');
  check('Screenshot: default patch', fs.existsSync(shotDefault), path.relative(ROOT, shotDefault));

  /* ====================================================================== */
  group('2. Default patch \u2014 state & 128-byte buffers');
  /* ====================================================================== */
  const st = await cdp.eval(`(() => { const s = window.fairwave.state; return {
    page: s.page, slot: s.activeSlot, morph: s.morph, filterEnabled: s.filterEnabled,
    cutoff: s.filterCutoff, Q: s.filterQ, gain: s.masterGain, adsr: s.adsr, octave: s.baseOctave,
    cutoffText: document.getElementById('cutoff-out').textContent,
    isInt8A: window.fairwave.bufferA instanceof Int8Array, lenA: window.fairwave.bufferA.length,
    isInt8B: window.fairwave.bufferB instanceof Int8Array, lenB: window.fairwave.bufferB.length,
    f69: window.fairwave.midiToFreq(69), f60: window.fairwave.midiToFreq(60), f48: window.fairwave.midiToFreq(48)
  }; })()`);
  check('Buffers are Int8Array(128)', st.isInt8A && st.lenA === 128 && st.isInt8B && st.lenB === 128);
  check('Opens on Page 6, editing Slot A, morph 0%', st.page === 'page6' && st.slot === 'A' && st.morph === 0);
  check('DAC low-pass filter enabled, cutoff within 4\u20138 kHz', st.filterEnabled && st.cutoff >= 4000 && st.cutoff <= 8000, `${st.cutoff.toFixed(0)} Hz (UI: ${st.cutoffText}), Q ${st.Q}`);
  check('Default ADSR = 12 ms / 240 ms / 68% / 320 ms',
    st.adsr.attack === 0.012 && st.adsr.decay === 0.24 && st.adsr.sustain === 0.68 && st.adsr.release === 0.32,
    JSON.stringify(st.adsr));
  check('12-TET tuning: A4=440, C4=261.63, C3=130.81',
    Math.abs(st.f69 - 440) < 1e-9 && Math.abs(st.f60 - 261.6256) < 1e-3 && Math.abs(st.f48 - 130.8128) < 1e-3,
    `${st.f69} / ${st.f60.toFixed(4)} / ${st.f48.toFixed(4)}`);

  let s0 = await snap();
  const inRange = (b) => b.every((v) => Number.isInteger(v) && v >= -128 && v <= 127);
  check('Slot A values are signed 8-bit integers', inRange(s0.A));
  const peakA = Math.max(...s0.A.map(Math.abs));
  const dcA = s0.A.reduce((a, b) => a + b, 0) / 128;
  check('Slot A (Choir) is normalised to full 8-bit scale', peakA >= 127, `peak ${peakA}`);
  check('Slot A has negligible DC offset', Math.abs(dcA) < 1.5, `mean ${dcA.toFixed(3)}`);

  const choirTarget = { 1: 1.0, 2: 0.72, 3: 0.56, 4: 0.34, 5: 0.62, 6: 0.45, 7: 0.18, 9: 0.28, 11: 0.22, 13: 0.14, 16: 0.11 };
  const specA = harmonicSpectrum(s0.A);
  let choirErr = 0;
  for (let h = 1; h <= 32; h++) choirErr = Math.max(choirErr, Math.abs(specA[h - 1] - (choirTarget[h] ?? 0)));
  check('Slot A spectrum matches the Choir formant recipe (all 32 harmonics)', choirErr < 0.02, `max error ${choirErr.toFixed(4)}`);

  const brassSpec = harmonicSpectrum(s0.B);
  let brassErr = 0;
  for (let h = 1; h <= 32; h++) {
    const t = h <= 20 ? Math.pow(1 / h, 0.68) * (h % 2 ? 1 : 0.78) : 0;
    brassErr = Math.max(brassErr, Math.abs(brassSpec[h - 1] - t));
  }
  check('Slot B spectrum matches the Brass recipe', brassErr < 0.02, `max error ${brassErr.toFixed(4)}`);
  check('Morphed (playback) buffer equals Slot A at morph 0%', s0.M.every((v, i) => v === s0.A[i]));

  /* ====================================================================== */
  group('3. Default patch \u2014 rendered audio (real AudioWorklet, offline)');
  /* ====================================================================== */
  const def = await cdp.eval('window.__t.render({ seconds: 1.0, noteOffAt: 0.6, freq: 440, velocity: 1 })');
  const x = def.samples;
  const peak = Math.max(...x.map(Math.abs));
  check('Default patch produces sound without clipping', peak > 0.05 && peak < 1, `peak ${peak.toFixed(3)}`);

  const pitch = estimatePitch(x.slice(Math.round(0.3 * SR), Math.round(0.55 * SR)), SR);
  check('A4 plays at 440 Hz (autocorrelation pitch)', Math.abs(pitch.freq - 440) < 1.5, `${pitch.freq.toFixed(2)} Hz, clarity ${pitch.clarity.toFixed(3)}`);

  const win = 110; // ~1 period @ 440 Hz
  const env = windowPeaks(x, win);
  const tOf = (i) => (i * win) / SR;
  const maxEnv = Math.max(...env.slice(0, Math.round((0.3 * SR) / win)));
  const attackIdx = env.findIndex((v) => v >= 0.9 * maxEnv);
  check('Attack reaches 90% within ~12 ms (+ filter settle)', tOf(attackIdx) <= 0.03, `${(tOf(attackIdx) * 1000).toFixed(1)} ms`);
  const susSlice = env.slice(Math.round((0.4 * SR) / win), Math.round((0.55 * SR) / win));
  const susRatio = susSlice.reduce((a, b) => a + b, 0) / susSlice.length / maxEnv;
  check('Decay settles at 68% sustain', Math.abs(susRatio - 0.68) < 0.05, `ratio ${susRatio.toFixed(3)}`);
  const afterOff = Math.round((0.6 * SR) / win);
  let lastAudible = afterOff;
  for (let i = afterOff; i < env.length; i++) if (env[i] > 0.01 * maxEnv) lastAudible = i;
  const relTime = tOf(lastAudible) - 0.6;
  check('Release fades out after note-off (linear, 320 ms from full)', relTime > 0.15 && relTime < 0.33, `${(relTime * 1000).toFixed(0)} ms from 68% sustain`);
  check('Voice is silent after release', rms(x, Math.round(0.9 * SR)) < 1e-4, `tail RMS ${rms(x, Math.round(0.9 * SR)).toExponential(2)}`);

  /* ====================================================================== */
  group('4. Zero-order-hold engine (Fairlight stair-step, no interpolation)');
  /* ====================================================================== */
  const adsrFlat = { attack: 0.002, decay: 0.005, sustain: 1, release: 0.01 };
  const gainK = 0.28; // worklet headroom scale at velocity 1, sustain 1
  const zoh = await cdp.eval(`window.__t.render({ seconds: 0.2, freq: 375, filter: false, adsr: ${JSON.stringify(adsrFlat)} })`);
  // At 375 Hz and 48 kHz, phaseInc = 375*128/48000 = 1.0 exactly -> sample n == table[n & 127]
  const from = Math.round(0.05 * SR);
  let exact = true;
  let firstBad = -1;
  for (let n = from; n < from + 1024; n++) {
    const byte = Math.round((zoh.samples[n] / gainK) * 128);
    if (byte !== zoh.wave[n & 127]) { exact = false; firstBad = n; break; }
  }
  check('phaseInc = freq*128/sr: at 375 Hz each output sample is exactly table[n & 127]', exact, exact ? '1024/1024 samples bit-exact' : `mismatch at ${firstBad}`);

  const half = await cdp.eval(`window.__t.render({ seconds: 0.2, freq: 187.5, filter: false, adsr: ${JSON.stringify(adsrFlat)} })`);
  let held = true;
  for (let n = from; n < from + 1024; n += 2) if (half.samples[n] !== half.samples[n + 1]) { held = false; break; }
  check('At 187.5 Hz (phaseInc 0.5) every byte is held for exactly 2 samples', held);

  const odd = await cdp.eval(`window.__t.render({ seconds: 0.2, freq: 440, filter: false, adsr: ${JSON.stringify(adsrFlat)} })`);
  const tableSet = new Set(odd.wave);
  let onlyTableValues = true;
  for (let n = from; n < from + 4800; n++) {
    const b = (odd.samples[n] / gainK) * 128;
    if (Math.abs(b - Math.round(b)) > 1e-3 || !tableSet.has(Math.round(b))) { onlyTableValues = false; break; }
  }
  check('At 440 Hz (fractional phaseInc) every sample is a raw table byte \u2014 no lerp/cubic', onlyTableValues, '4800 samples checked');

  const filt = await cdp.eval(`window.__t.render({ seconds: 0.2, freq: 440, filter: true, adsr: ${JSON.stringify(adsrFlat)} })`);
  const hfRaw = hfEnergyFraction(odd.samples, from, SR, 10000);
  const hfFilt = hfEnergyFraction(filt.samples, from, SR, 10000);
  check('DAC low-pass removes >90% of energy above 10 kHz (aliasing crunch tamed)', hfFilt < hfRaw * 0.1,
    `raw ${(hfRaw * 100).toFixed(3)}% \u2192 filtered ${(hfFilt * 100).toFixed(4)}%`);

  /* ====================================================================== */
  group('5. Page 6 waveform drawing (real mouse input)');
  /* ====================================================================== */
  const audio = await cdp.eval('window.__t.startAudio()');
  check('AudioContext + AudioWorklet start from Blob URL', audio.ok, `state: ${audio.state}, ${audio.sampleRate} Hz`);

  await clickSel('#clear-btn');
  s0 = await snap();
  check('CLEAR zeroes the active 128-byte buffer', s0.A.every((v) => v === 0));
  check('CLEAR posts the zeroed buffer to the worklet', (await cdp.eval("window.__t.lastSent('wave')"))?.buffer.every((v) => v === 0));

  // 5a. Draw a square wave: top across the left half, drop, bottom across right half.
  //     Coarse moves (~40 px = ~7 bytes) also verify gap interpolation between pointer events.
  let m = await page6Mapper();
  const pts = [];
  for (let px = m.left; px < m.r.x + m.r.width / 2 - 2; px += 40) pts.push([px, m.top]);
  pts.push([m.r.x + (63.5 * m.r.width) / 128, m.top]);
  pts.push([m.r.x + (64.5 * m.r.width) / 128, m.bottom]);
  for (let px = m.r.x + m.r.width / 2 + 40; px < m.right; px += 40) pts.push([px, m.bottom]);
  pts.push([m.right, m.bottom]);
  await drag(pts);
  s0 = await snap();
  const square = Array.from({ length: 128 }, (_, i) => (i < 64 ? 127 : -128));
  const sqMismatch = s0.A.reduce((n, v, i) => n + (v !== square[i] ? 1 : 0), 0);
  check('Drawn square: bytes 0\u201363 = +127, 64\u2013127 = \u2212128 (incl. gap filling)', sqMismatch === 0, `${128 - sqMismatch}/128 bytes match`);
  check('Cursor readout tracks the pen', /BYTE 127 · VAL -128/.test(s0.readout), s0.readout);
  const sentSq = await cdp.eval("window.__t.lastSent('wave')");
  check('Live update: worklet received the drawn buffer via port.postMessage', sentSq && sentSq.buffer.every((v, i) => v === s0.A[i]));
  const leftAmber = await cdp.eval(`window.__t.amberPixels(4, 4, ${m.r.width / 2 - 4}, 26)`);
  const rightAmber = await cdp.eval(`window.__t.amberPixels(${m.r.width / 2 + 4}, 4, ${m.r.width - 4}, 26)`);
  check('Canvas redraws the amber stair trace where it was drawn', leftAmber > 200 && rightAmber < leftAmber * 0.1, `top band amber px: left ${leftAmber}, right ${rightAmber}`);
  const shotSquare = await screenshot('02-drawn-square');
  check('Screenshot: drawn square', fs.existsSync(shotSquare), path.relative(ROOT, shotSquare));

  const sqAudio = await cdp.eval(`window.__t.render({ seconds: 0.2, freq: 375, filter: false, adsr: ${JSON.stringify(adsrFlat)} })`);
  let heard = true;
  for (let n = from; n < from + 256; n++) if (Math.round((sqAudio.samples[n] / gainK) * 128) !== square[n & 127]) { heard = false; break; }
  check('What you draw is what you hear: rendered audio reproduces the drawn bytes', heard);
  const sqFilt = await cdp.eval('window.__t.render({ seconds: 0.5, freq: 440 })');
  const sqPitch = estimatePitch(sqFilt.samples.slice(Math.round(0.3 * SR), Math.round(0.48 * SR)), SR);
  check('Drawn square plays at the keyed pitch (A4)', Math.abs(sqPitch.freq - 440) < 1.5, `${sqPitch.freq.toFixed(2)} Hz`);

  // 5b. Page 6 -> Page 4 sync: square wave = odd harmonics 1/n
  await clickSel('#tab-page4');
  s0 = await snap();
  const hA = s0.hA;
  check('Page 4 DFT of drawn square: odd harmonics \u2248 1/n, even \u2248 0',
    Math.abs(hA[2] - 1 / 3) < 0.03 && Math.abs(hA[4] - 1 / 5) < 0.03 && hA[1] < 0.03 && hA[3] < 0.03,
    `H1 ${hA[0].toFixed(2)} H2 ${hA[1].toFixed(3)} H3 ${hA[2].toFixed(3)} H4 ${hA[3].toFixed(3)} H5 ${hA[4].toFixed(3)}`);
  await clickSel('#tab-page6');

  // 5c. Diagonal stroke -> sawtooth ramp
  await clickSel('#clear-btn');
  m = await page6Mapper();
  const ramp = [];
  for (let k = 0; k <= 16; k++) ramp.push([m.left + ((m.right - m.left) * k) / 16, m.y(-128) + ((m.y(127) - m.y(-128)) * k) / 16]);
  await drag(ramp);
  s0 = await snap();
  let monotonic = true;
  for (let i = 1; i < 128; i++) if (s0.A[i] < s0.A[i - 1] - 1) monotonic = false;
  const ideal = Array.from({ length: 128 }, (_, i) => -128 + (255 * i) / 127);
  const rampCorr = correlation(s0.A, ideal);
  check('Diagonal stroke draws a monotonic ramp (sawtooth)', monotonic && rampCorr > 0.999, `corr ${rampCorr.toFixed(5)}, ends ${s0.A[0]} \u2192 ${s0.A[127]}`);

  // 5d. Single click maps x -> byte index and y -> signed value
  await click(m.x(32), m.y(64));
  s0 = await snap();
  check('Click at byte 32, level +64 writes \u2248 +64 into byte 32', Math.abs(s0.A[32] - 64) <= 2 && /BYTE 032/.test(s0.readout), `${s0.A[32]} (${s0.readout})`);
  await click(m.x(100), m.y(-96));
  s0 = await snap();
  check('Click at byte 100, level \u221296 writes \u2248 \u221296 into byte 100', Math.abs(s0.A[100] + 96) <= 2, `${s0.A[100]}`);

  // 5e. Freehand sine traced with 48 pointer moves
  await clickSel('#clear-btn');
  const sinePts = [];
  for (let k = 0; k <= 48; k++) {
    const idx = (127 * k) / 48;
    sinePts.push([m.r.x + ((idx + 0.5) * m.r.width) / 128, m.y(120 * Math.sin((2 * Math.PI * idx) / 128))]);
  }
  await drag(sinePts);
  s0 = await snap();
  const sineIdeal = Array.from({ length: 128 }, (_, i) => 120 * Math.sin((2 * Math.PI * i) / 128));
  const sineSpec = harmonicSpectrum(s0.A);
  const sineCorr = correlation(s0.A, sineIdeal);
  check('Freehand traced sine is captured (corr > 0.995, H1 dominant)', sineCorr > 0.995 && Math.max(...sineSpec.slice(1)) < 0.05,
    `corr ${sineCorr.toFixed(5)}, max overtone ${Math.max(...sineSpec.slice(1)).toFixed(3)}`);
  const shotSine = await screenshot('03-drawn-sine');
  check('Screenshot: traced sine', fs.existsSync(shotSine), path.relative(ROOT, shotSine));

  /* ====================================================================== */
  group('6. Tools, A/B slots & morph');
  /* ====================================================================== */
  const beforeInv = (await snap()).A;
  await clickSel('#invert-btn');
  s0 = await snap();
  check('INVERT flips polarity of every byte', s0.A.every((v, i) => v === clampInt8(-beforeInv[i])));
  await clickSel('[data-preset="square"]');
  const beforeSmooth = (await snap()).A;
  await clickSel('#smooth-btn');
  s0 = await snap();
  const expectSmooth = beforeSmooth.map((v, i) => clampInt8((beforeSmooth[(i + 127) & 127] + 2 * v + beforeSmooth[(i + 1) & 127]) / 4));
  check('SMOOTH applies a circular [1 2 1]/4 kernel', s0.A.every((v, i) => v === expectSmooth[i]));

  await clickSel('[data-preset="square"]');
  await clickSel('#slot-b-btn');
  s0 = await snap();
  check('EDIT B selects Slot B and snaps morph to 100% so edits are heard', s0.slot === 'B' && s0.morph === 1);
  await clickSel('[data-preset="saw"]');
  await cdp.eval("window.__t.setRange('morph-slider', 50)");
  s0 = await snap();
  const expectMorph = s0.A.map((a, i) => clampInt8(a * 0.5 + s0.B[i] * 0.5));
  check('Morph 50% = per-byte quantised blend of A (square) and B (saw)', s0.M.every((v, i) => v === expectMorph[i]));
  const sentMorph = await cdp.eval("window.__t.lastSent('wave')");
  check('Morph updates are streamed to the worklet', sentMorph && sentMorph.buffer.every((v, i) => v === s0.M[i]));
  await cdp.eval("window.__t.setRange('morph-slider', 0)");
  await clickSel('#slot-a-btn');

  /* ====================================================================== */
  group('7. Page 4 \u2014 32-harmonic additive bar editor');
  /* ====================================================================== */
  await clickSel('#tab-page4');
  await clickSel('#clear-btn');
  const r4 = await rect('#editor-canvas');
  const barX = (h) => r4.x + 16 + ((h - 0.5) * (r4.width - 32)) / 32;
  const barY = (amp) => r4.y + 18 + (1 - amp) * (r4.height - 44);
  await click(barX(1), r4.y + 2);
  s0 = await snap();
  const pureSine = synthHarmonics([1]);
  check('Raising H1 to 100% writes a pure 8-bit sine into the buffer', s0.A.every((v, i) => Math.abs(v - pureSine[i]) <= 1), `byte 32 = ${s0.A[32]}`);
  await click(barX(3), barY(0.5));
  s0 = await snap();
  const spec4 = harmonicSpectrum(s0.A);
  check('Adding H3 at 50% gives H3/H1 \u2248 0.5 in the quantised buffer', Math.abs(spec4[2] - 0.5) < 0.03 && spec4[1] < 0.02, `H3/H1 ${spec4[2].toFixed(3)}`);
  const sent4 = await cdp.eval("window.__t.lastSent('wave')");
  check('Page 4 edits stream to the worklet', sent4 && sent4.buffer.every((v, i) => v === s0.M[i]));
  const shotP4 = await screenshot('04-page4-harmonics');
  check('Screenshot: Page 4 harmonics', fs.existsSync(shotP4), path.relative(ROOT, shotP4));
  await clickSel('#tab-page6');

  /* ====================================================================== */
  group('8. Keyboard, QWERTY & live output');
  /* ====================================================================== */
  await key('keyDown', 'a', 'KeyA', 65);
  await sleep(80);
  s0 = await snap();
  const on = await cdp.eval("window.__t.lastSent('noteOn')");
  check('QWERTY "A" triggers C3 (MIDI 48, 130.81 Hz)', s0.notes.includes(48) && on && Math.abs(on.freq - 130.8128) < 1e-3, `notes ${JSON.stringify(s0.notes)}, ${s0.voiceReadout}`);
  check('On-screen key lights up for QWERTY input', s0.pressedKeys.includes(48));
  await key('keyUp', 'a', 'KeyA', 65);
  await sleep(50);
  s0 = await snap();
  check('Key up releases the voice', s0.notes.length === 0 && (await cdp.eval("window.__t.lastSent('noteOff')"))?.midi === 48);

  const kr = await rect('.key.white[data-midi="52"]');
  await mouse('mouseMoved', kr.x + kr.width / 2, kr.y + kr.height * 0.85, false);
  await mouse('mousePressed', kr.x + kr.width / 2, kr.y + kr.height * 0.85, true);
  await sleep(80);
  s0 = await snap();
  check('Clicking on-screen E3 key plays MIDI 52', s0.notes.includes(52));
  await mouse('mouseReleased', kr.x + kr.width / 2, kr.y + kr.height * 0.85, false);
  await sleep(50);
  check('Releasing the mouse stops the note', (await snap()).notes.length === 0);

  await key('keyDown', 'x', 'KeyX', 88);
  await key('keyUp', 'x', 'KeyX', 88);
  await sleep(40);
  s0 = await snap();
  check('"X" shifts octave up', s0.octave.includes('C4') && s0.octave.includes('C6'), s0.octave);
  await key('keyDown', 'z', 'KeyZ', 90);
  await key('keyUp', 'z', 'KeyZ', 90);

  await clickSel('[data-preset="choir"]');
  await clickSel('#audition-btn');
  await sleep(500);
  const liveState = await cdp.eval('window.fairwave.audioCtx.state');
  const liveRms = await cdp.eval('window.__t.liveRms()');
  s0 = await snap();
  if (liveState === 'running') {
    check('HOLD TONE: live graph outputs audio through analyser', liveRms > 0.005, `RMS ${liveRms.toFixed(4)}, ${s0.voiceReadout}`);
  } else {
    check('HOLD TONE: live graph (skipped \u2014 headless audio device unavailable)', true, `state ${liveState}`);
  }
  const shotLive = await screenshot('05-hold-tone');
  await clickSel('#audition-btn');
  await sleep(50);
  check('Screenshot: Hold Tone active', fs.existsSync(shotLive), path.relative(ROOT, shotLive));

  /* ====================================================================== */
  group('9. Runtime health');
  /* ====================================================================== */
  check('No console errors or uncaught exceptions', consoleErrors.length === 0, consoleErrors.join(' | ') || 'clean');
  check('Still zero external requests after full session', externalRequests.length === 0);

  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await clickSel('[data-preset="choir"]');
  await cdp.eval('window.scrollTo(0, 0)');
  await sleep(150);
  const shotDark = await screenshot('06-dark-mode');
  check('Screenshot: Smoked Acrylic dark mode', fs.existsSync(shotDark), path.relative(ROOT, shotDark));
} catch (err) {
  check('Test run completed without crashing', false, err.stack || err.message);
} finally {
  await cleanup();
}

const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ date: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `, ${failed.length} FAILED` : ''}`);
console.log(`Report: ${path.relative(ROOT, path.join(OUT, 'report.json'))}`);
process.exit(failed.length ? 1 : 0);
