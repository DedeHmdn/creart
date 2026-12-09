'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { FIREBASE, FIREBASE_APP_CHECK_EXCHANGE } = require('./constants');
const { tokenExpiresAt } = require('./jwt');

class AppCheckError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AppCheckError';
  }
}

function commandPath(name) {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(finder, [name], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  const first = res.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  return first || null;
}

function findChrome() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Chromium', 'Application', 'chrome.exe'),
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      );
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium'
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome', 'msedge']) {
    const found = commandPath(name);
    if (found) return found;
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHttp(url, { tries = 80, interval = 250 } = {}) {
  let lastError = null;
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return res;
    } catch (err) {
      lastError = err;
    }
    await delay(interval);
  }
  throw new AppCheckError(`Browser did not expose its debugging port: ${lastError?.message || 'timeout'}`);
}

function configDirSafe() {
  if (process.env.CREART_CONFIG_DIR) return process.env.CREART_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'creart');
}

function browserProfileDir() {
  if (process.env.CREART_CHROME_PROFILE) {
    const dir = process.env.CREART_CHROME_PROFILE;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const dir = path.join(configDirSafe(), 'chrome-profile');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function startXvfb(log) {
  const existing = process.env.DISPLAY;
  if (process.platform !== 'linux' || existing) return null;
  const xvfb = commandPath('Xvfb');
  if (!xvfb) {
    throw new AppCheckError(
      'No display and Xvfb is not installed. Install xvfb (apt install xvfb) or run with DISPLAY set, or pass --appcheck <token>.'
    );
  }
  for (let display = 99; display < 120; display += 1) {
    const lock = `/tmp/.X${display}-lock`;
    const socket = `/tmp/.X11-unix/X${display}`;
    if (fs.existsSync(lock) || fs.existsSync(socket)) continue;
    const child = spawn(xvfb, [`:${display}`, '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], {
      stdio: 'ignore',
      detached: false,
    });
    const started = Date.now();
    while (Date.now() - started < 5000) {
      if (fs.existsSync(socket)) {
        log(`Xvfb :${display} started`);
        return { child, display: `:${display}` };
      }
      if (child.exitCode != null) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    child.kill('SIGTERM');
  }
  throw new AppCheckError('Could not start Xvfb on displays :99-:119.');
}

function killTree(child) {
  if (!child || child.exitCode != null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    } else {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode == null) child.kill('SIGKILL');
      }, 2000).unref();
    }
  } catch {
    // Process teardown is best effort; the OS reclaims it either way.
  }
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async open() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new AppCheckError('CDP connection timed out')), 10000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new AppCheckError('CDP connection failed'));
      });
    });
    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new AppCheckError(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) {
        reject(new AppCheckError('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new AppCheckError('CDP connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppCheckError(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }
}

function buildExpression() {
  return `(async () => {
    try {
      if (location.origin !== 'https://creartai.com') {
        throw new Error('wrong origin: ' + location.origin);
      }
      if (typeof grecaptcha === 'undefined' || !grecaptcha.enterprise) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'https://www.google.com/recaptcha/enterprise.js?render=${FIREBASE.recaptchaSiteKey}';
          s.onload = resolve;
          s.onerror = () => reject(new Error('reCAPTCHA script failed to load'));
          document.head.appendChild(s);
        });
      }
      await new Promise((resolve) => grecaptcha.enterprise.ready(resolve));
      const captcha = await grecaptcha.enterprise.execute('${FIREBASE.recaptchaSiteKey}', { action: 'firebase_app_check' });
      const res = await fetch(${JSON.stringify(FIREBASE_APP_CHECK_EXCHANGE)}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ recaptcha_enterprise_token: captcha })
      });
      const body = await res.json();
      if (!res.ok || !body.token) {
        throw new Error('App Check exchange ' + res.status + ': ' + JSON.stringify(body));
      }
      return { token: body.token, ttl: body.ttl || null };
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  })()`;
}

async function mintAppCheckToken({ verbose = false, timeoutMs = 120000, chromePath } = {}) {
  const log = verbose ? (msg) => process.stderr.write(`[appcheck] ${msg}\n`) : () => {};
  const chrome = chromePath || findChrome();
  if (!chrome) {
    throw new AppCheckError(
      'Chrome or Chromium not found. Install Chrome/Chromium, set CHROME_PATH, or pass --appcheck <token>.'
    );
  }

  const xvfb = startXvfb(log);
  const display = process.env.DISPLAY || xvfb?.display;
  const port = await freePort();
  const tempProfile = process.env.CREART_TEMP_PROFILE === '1';
  const profile = tempProfile
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'creart-appcheck-'))
    : browserProfileDir();
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,MediaRouter',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--window-size=1280,900',
    'about:blank',
  ];

  log(`launching ${chrome}`);
  for (const lock of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.rmSync(path.join(profile, lock), { force: true });
    } catch {
      // A stale profile lock is recoverable; Chrome recreates these files.
    }
  }
  const child = spawn(chrome, args, {
    detached: false,
    stdio: 'ignore',
    env: { ...process.env, ...(display ? { DISPLAY: display } : {}) },
  });

  let targetId = null;
  let cdp = null;
  const started = Date.now();

  async function humanWarmup() {
    // reCAPTCHA scores behavior, not just the token request. A few pointer and
    // wheel events plus a pause reliably lift the score above Firebase's bar.
    const points = [
      [420, 260], [560, 330], [700, 410], [640, 520], [500, 480], [380, 390],
    ];
    for (const [x, y] of points) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 }).catch(() => {});
      await delay(120 + Math.floor(Math.random() * 180));
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: 640, y: 480, deltaX: 0, deltaY: 260,
    }).catch(() => {});
    await delay(1200 + Math.floor(Math.random() * 1200));
  }

  async function waitForPage() {
    for (let i = 0; i < 80; i += 1) {
      const state = await cdp.send('Runtime.evaluate', {
        expression: 'document.readyState + "|" + location.href',
        returnByValue: true,
      });
      const value = state?.result?.value || '';
      if (value.startsWith('complete|https://creartai.com/')) return;
      await delay(250);
    }
    throw new AppCheckError('creartai.com did not finish loading');
  }

  try {
    await waitForHttp(`http://127.0.0.1:${port}/json/version`);
    log('browser ready, opening creartai.com');

    const targetRes = await fetch(
      `http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`,
      { method: 'PUT', signal: AbortSignal.timeout(10000) }
    );
    const target = await targetRes.json();
    targetId = target.id;

    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: "Object.defineProperty(navigator, 'webdriver', { get: () => undefined });",
    });
    await cdp.send('Page.navigate', { url: 'https://creartai.com/profile' });
    await waitForPage();
    await delay(3000);
    await humanWarmup();

    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const remaining = Math.max(10000, timeoutMs - (Date.now() - started));
      log(`solving reCAPTCHA Enterprise (attempt ${attempt}/3)`);
      const evaluated = await cdp.send(
        'Runtime.evaluate',
        { expression: buildExpression(), awaitPromise: true, returnByValue: true },
        remaining
      );
      const value = evaluated?.result?.value;
      if (!value) {
        lastError = new Error(evaluated?.exceptionDetails?.text || 'empty response');
      } else if (value.error) {
        lastError = new Error(value.error);
      } else if (!value.token) {
        lastError = new Error('App Check exchange returned no token');
      } else {
        const expiresAt = tokenExpiresAt(value.token) || Date.now() + 3600 * 1000;
        log(`token minted, expires ${new Date(expiresAt).toISOString()}`);
        return { token: value.token, expiresAt, ttl: value.ttl };
      }

      log(`attempt ${attempt} failed: ${lastError.message}`);
      if (attempt < 3 && /attestation|403|captcha|recaptcha/i.test(lastError.message)) {
        await delay(4000 + Math.floor(Math.random() * 3000));
        await cdp.send('Page.reload').catch(() => {});
        await delay(3500);
        await humanWarmup();
      }
    }
    throw new AppCheckError(
      `${lastError?.message || 'reCAPTCHA failed'}. Try again in a few minutes, use a logged-in Chrome profile (CREART_CHROME_PROFILE), or pass --appcheck <token>.`
    );
  } finally {
    if (cdp) cdp.close();
    if (targetId) {
      try {
        await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`, { signal: AbortSignal.timeout(3000) });
      } catch {
        // Browser may already be gone.
      }
    }
    killTree(child);
    if (xvfb) killTree(xvfb.child);
    if (tempProfile) {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
      } catch {
        // Temp profile cleanup is best effort.
      }
    }
  }
}

module.exports = { AppCheckError, findChrome, mintAppCheckToken };
