'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { API_BASE } = require('./constants');
const { refreshIdToken, idTokenNeedsRefresh } = require('./firebase');
const { saveSession, withAppCheck, appCheckNeedsRefresh } = require('./session');
const { mintAppCheckToken } = require('./appcheck');

class ApiError extends Error {
  constructor(message, { status = 0, code = null, payload = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isUrl(value) {
  return /^https?:\/\//i.test(value);
}

function humanize(data, status) {
  const reason = data?.reason || null;
  const error = data?.error || data?.message || null;
  if (reason === 'pro_required' || data?.requiresUpgrade) {
    return 'This feature requires a Pro subscription on CreArt.';
  }
  if (reason === 'daily_limit_reached') {
    return 'Daily generation limit reached. It resets at midnight UTC.';
  }
  if (reason === 'insufficient_credits' || reason === 'credits_debt') {
    return 'Not enough credits for this generation.';
  }
  if (reason === 'content_blocked' || data?.blocked) {
    return 'The prompt was blocked by CreArt content policy.';
  }
  if (data?.requiresLogin) {
    return 'CreArt requires a signed-in account for this request.';
  }
  if (error) return String(error);
  return `CreArt API request failed with HTTP ${status}`;
}

class CreartClient {
  constructor(session, { verbose = false, noBrowser = false, envAppCheck = null } = {}) {
    this.session = session;
    this.verbose = verbose;
    this.noBrowser = noBrowser;
    this.envAppCheck = envAppCheck;
    this.log = verbose ? (msg) => process.stderr.write(`[api] ${msg}\n`) : () => {};
  }

  async save() {
    saveSession(this.session);
  }

  async ensureAuth() {
    if (this.session?.idToken && !idTokenNeedsRefresh(this.session)) return;
    if (!this.session?.refreshToken) {
      throw new ApiError('No CreArt session. Run: creart login');
    }
    this.log('refreshing Firebase ID token');
    this.session = await refreshIdToken(this.session);
    await this.save();
  }

  async ensureAppCheck({ force = false } = {}) {
    if (!force && this.session?.appCheckToken && !appCheckNeedsRefresh(this.session)) {
      return this.session.appCheckToken;
    }
    if (this.envAppCheck) {
      this.session = withAppCheck(this.session, this.envAppCheck);
      this.envAppCheck = null;
      return this.session.appCheckToken;
    }
    if (this.noBrowser) {
      throw new ApiError(
        'App Check token is missing or expired. Run "creart login" with a browser, or pass --appcheck <token>.'
      );
    }
    this.log('minting App Check token with a headed browser');
    const { token, expiresAt } = await mintAppCheckToken({ verbose: this.verbose });
    this.session = {
      ...this.session,
      appCheckToken: token,
      appCheckExpiresAt: expiresAt || Date.now() + 3600 * 1000,
    };
    await this.save();
    return token;
  }

  async headers({ appCheck = 'optional' } = {}) {
    await this.ensureAuth();
    const headers = {
      Authorization: `Bearer ${this.session.idToken}`,
    };
    if (appCheck === 'required') {
      headers['X-Firebase-AppCheck'] = await this.ensureAppCheck();
    } else if (this.session?.appCheckToken && !appCheckNeedsRefresh(this.session)) {
      headers['X-Firebase-AppCheck'] = this.session.appCheckToken;
    }
    return headers;
  }

  async rawRequest(urlPath, { method = 'GET', body = null, appCheck = 'optional', timeoutMs = 300000, retry = true } = {}) {
    const headers = await this.headers({ appCheck });
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const res = await fetch(`${API_BASE}${urlPath}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text.slice(0, 500) };
    }

    if (res.ok) return data;

    const message = humanize(data, res.status);
    if (retry && res.status === 401) {
      const raw = `${data?.error || ''}`.toLowerCase();
      if (raw.includes('app check') || raw.includes('appcheck')) {
        this.log('App Check token rejected, minting a new one');
        await this.ensureAppCheck({ force: true });
        return this.rawRequest(urlPath, { method, body, appCheck, timeoutMs, retry: false });
      }
      if (raw.includes('token') || raw.includes('unauthorized')) {
        this.log('ID token rejected, refreshing');
        this.session = await refreshIdToken({ ...this.session, idTokenExpiresAt: 0 });
        await this.save();
        return this.rawRequest(urlPath, { method, body, appCheck, timeoutMs, retry: false });
      }
    }

    throw new ApiError(message, { status: res.status, code: data?.reason || data?.error, payload: data });
  }

  request(urlPath, options) {
    return this.rawRequest(urlPath, options);
  }

  async upload(filePath) {
    let buffer;
    try {
      buffer = fs.readFileSync(filePath);
    } catch (err) {
      throw new ApiError(`Cannot read input image ${filePath}: ${err.message}`);
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const name = path.basename(filePath) || `input${ext || '.webp'}`;
    const form = new FormData();
    form.append('image', new Blob([buffer], { type }), name);
    const data = await this.rawRequest('/input-image', {
      method: 'POST',
      body: form,
      appCheck: 'required',
      timeoutMs: 120000,
    });
    if (!data?.inputImageUrl) {
      throw new ApiError('Input image upload returned no URL', { payload: data });
    }
    return data.inputImageUrl;
  }

  async resolveInput(input) {
    if (isUrl(input)) return input;
    if (!fs.existsSync(input)) {
      throw new ApiError(`Input file not found: ${input}`);
    }
    this.log(`uploading ${input}`);
    return this.upload(input);
  }

  async generate(body, { onProgress = null, timeoutMs = 10 * 60 * 1000 } = {}) {
    const data = await this.rawRequest('/generate', {
      method: 'POST',
      body,
      appCheck: 'required',
      timeoutMs: 5 * 60 * 1000,
    });

    if (data?.status === 'completed' && (data.imageUrl || data.videoUrl)) return data;

    if (!data?.id) {
      throw new ApiError('CreArt did not return a generation id', { payload: data });
    }

    const deadline = Date.now() + timeoutMs;
    let last = data;
    while (Date.now() < deadline) {
      await delay(4000);
      const status = await this.rawRequest(`/generations/${encodeURIComponent(data.id)}`, {
        appCheck: 'optional',
        timeoutMs: 30000,
      });
      last = status;
      if (status?.status === 'failed') {
        throw new ApiError(humanize(status, 200), {
          status: 200,
          code: status?.reason || status?.error || 'generation_failed',
          payload: status,
        });
      }
      if (status?.status === 'completed' && (status.imageUrl || status.videoUrl)) return status;
      if (onProgress && (status?.queuePosition != null || status?.queueStage)) {
        onProgress(status);
      }
    }
    throw new ApiError(`Generation ${data.id} timed out`, { payload: last });
  }

  getImageModels() {
    return this.rawRequest('/image-models', { appCheck: 'optional', timeoutMs: 30000 });
  }

  getVideoModels() {
    return this.rawRequest('/video-models', { appCheck: 'optional', timeoutMs: 30000 });
  }

  getStyles() {
    return this.rawRequest('/styles', { appCheck: 'optional', timeoutMs: 30000 });
  }

  getEffects() {
    return this.rawRequest('/effects', { appCheck: 'optional', timeoutMs: 30000 });
  }

  getCredits() {
    return this.rawRequest('/credits', { appCheck: 'optional', timeoutMs: 30000 });
  }

  getLimits() {
    return this.rawRequest('/generation-limits', { appCheck: 'optional', timeoutMs: 30000 });
  }

  getHistory(limit = 20) {
    return this.rawRequest(`/generations?limit=${encodeURIComponent(limit)}`, {
      appCheck: 'optional',
      timeoutMs: 30000,
    });
  }

  getGeneration(id) {
    return this.rawRequest(`/generations/${encodeURIComponent(id)}`, {
      appCheck: 'optional',
      timeoutMs: 30000,
    });
  }
}

module.exports = { ApiError, CreartClient, isUrl, delay };
