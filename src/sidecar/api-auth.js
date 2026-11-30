import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const API_HOST = '127.0.0.1';
export const API_PORT = 51444;
export const API_BASE = `http://${API_HOST}:${API_PORT}`;
const VAULT_DIR = path.join(os.homedir(), '.gemini', 'antigravity-switcher', 'vault');
const TOKEN_PATH = path.join(VAULT_DIR, 'api-token');
const tokenPattern = /^[a-f0-9]{64}$/;

export function publishApiToken(token) {
  fs.mkdirSync(VAULT_DIR, { recursive: true, mode: 0o700 });
  const vault = fs.lstatSync(VAULT_DIR);
  if (!vault.isDirectory() || (process.getuid && (vault.uid !== process.getuid() || (vault.mode & 0o022)))) {
    throw new Error('The switcher vault must be writable only by its owner.');
  }

  const staging = fs.mkdtempSync(path.join(VAULT_DIR, '.api-token-'));
  const stagedToken = path.join(staging, 'token');
  try {
    fs.writeFileSync(stagedToken, token, { flag: 'wx', mode: 0o600 });
    fs.renameSync(stagedToken, TOKEN_PATH);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function readApiToken() {
  let handle;
  try {
    handle = fs.openSync(TOKEN_PATH, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.size !== 64 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      throw new Error('The local API token file is unsafe. Restart the switcher.');
    }
    const token = fs.readFileSync(handle, 'utf8');
    if (!tokenPattern.test(token)) throw new Error('The local API token is invalid. Restart the switcher.');
    return token;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

export function createApiToken() {
  return randomBytes(32).toString('hex');
}

export function authorizeApiRequest(req, res, token, rendererOrigin) {
  const { origin, host, authorization } = req.headers;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Origin');

  if (host !== `${API_HOST}:${API_PORT}` || (origin !== undefined && origin !== rendererOrigin)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden local API request.' }));
    return false;
  }
  if (origin !== undefined) res.setHeader('Access-Control-Allow-Origin', origin);

  if (req.method === 'OPTIONS' && origin !== undefined) {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    res.writeHead(204);
    res.end();
    return false;
  }

  const supplied = /^Bearer ([a-f0-9]{64})$/.exec(authorization ?? '')?.[1];
  if (supplied && timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) return true;
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Local API authentication required.' }));
  return false;
}
