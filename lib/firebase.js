'use strict';

const { FIREBASE, TOKEN_REFRESH_MARGIN_MS } = require('./constants');

class FirebaseError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'FirebaseError';
    this.code = code;
    this.status = status;
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const code = data?.error?.message || `http_${res.status}`;
    throw new FirebaseError(`Firebase ${code}`, code, res.status);
  }
  return data;
}

async function signInAnonymously(apiKey = FIREBASE.webApiKey) {
  const data = await postJson(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`,
    { returnSecureToken: true }
  );
  return {
    uid: data.localId,
    apiKey,
    idToken: data.idToken,
    refreshToken: data.refreshToken,
    idTokenExpiresAt: Date.now() + Number(data.expiresIn) * 1000,
  };
}

async function refreshIdToken(session) {
  const res = await fetch(
    `https://securetoken.googleapis.com/v1/token?key=${session.apiKey || FIREBASE.webApiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
      }),
      signal: AbortSignal.timeout(30000),
    }
  );
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const code = data?.error?.message || data?.error || `http_${res.status}`;
    throw new FirebaseError(`Firebase refresh failed: ${code}`, String(code), res.status);
  }
  const expiresIn = Number(data.expires_in);
  return {
    ...session,
    idToken: data.id_token,
    refreshToken: data.refresh_token,
    idTokenExpiresAt: Date.now() + expiresIn * 1000,
  };
}

function idTokenNeedsRefresh(session) {
  if (!session?.idToken || !session?.idTokenExpiresAt) return true;
  return Date.now() >= session.idTokenExpiresAt - TOKEN_REFRESH_MARGIN_MS;
}

module.exports = {
  FirebaseError,
  signInAnonymously,
  refreshIdToken,
  idTokenNeedsRefresh,
};
