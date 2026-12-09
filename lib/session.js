'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokenExpiresAt } = require('./jwt');
const { TOKEN_REFRESH_MARGIN_MS } = require('./constants');

function configDir() {
  if (process.env.CREART_CONFIG_DIR) return process.env.CREART_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'creart');
}

function sessionPath() {
  return path.join(configDir(), 'session.json');
}

function loadSession() {
  try {
    const raw = fs.readFileSync(sessionPath(), 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Cannot read session at ${sessionPath()}: ${err.message}`);
  }
}

function saveSession(session) {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = sessionPath();
  fs.writeFileSync(file, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows has no POSIX mode bits; the file still lives in the user profile.
  }
  return file;
}

function clearSession() {
  try {
    fs.unlinkSync(sessionPath());
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

function withAppCheck(session, token) {
  const expiresAt = tokenExpiresAt(token);
  const next = {
    ...session,
    appCheckToken: token,
    appCheckExpiresAt: expiresAt || Date.now() + 3600 * 1000,
  };
  saveSession(next);
  return next;
}

function appCheckNeedsRefresh(session) {
  if (!session?.appCheckToken) return true;
  if (!session.appCheckExpiresAt) return true;
  return Date.now() >= session.appCheckExpiresAt - TOKEN_REFRESH_MARGIN_MS;
}

module.exports = {
  configDir,
  sessionPath,
  loadSession,
  saveSession,
  clearSession,
  withAppCheck,
  appCheckNeedsRefresh,
};
