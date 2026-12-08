import { execSync, execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PS1_PATH = path.join(__dirname, 'wincred.ps1');
const VAULT_KEY_PATH = path.join(os.homedir(), '.gemini', 'antigravity-switcher', 'vault', '.vault.key');

const TARGET_NAME = 'LegacyGeneric:target=gemini:antigravity';
const SERVICE_NAME = 'gemini:antigravity';

function getOrCreateAesKey() {
  const dir = path.dirname(VAULT_KEY_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (fs.existsSync(VAULT_KEY_PATH)) {
    const hex = fs.readFileSync(VAULT_KEY_PATH, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(hex)) {
      return Buffer.from(hex, 'hex');
    }
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(VAULT_KEY_PATH, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(VAULT_KEY_PATH, 0o600); } catch {}
  }
  return key;
}

/**
 * Reads the active Antigravity OAuth session from the OS native keyring.
 * Supports Windows (Credential Manager), macOS (Keychain), and Linux (secret-tool).
 * @returns {object|null} Parsed credential object or null
 */
export function readActiveCredential() {
  try {
    let jsonStr = '';

    if (process.platform === 'win32') {
      const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PS1_PATH}" -Action read -Target "${TARGET_NAME}"`;
      const output = execSync(cmd, { encoding: 'utf8', timeout: 10000 }).trim();
      if (!output) return null;
      jsonStr = Buffer.from(output, 'base64').toString('utf8');
    } else if (process.platform === 'darwin') {
      for (const svc of [SERVICE_NAME, 'antigravity']) {
        try {
          const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', svc, '-w'], {
            encoding: 'utf8',
            timeout: 10000,
            stdio: ['ignore', 'pipe', 'ignore']
          }).trim();
          if (out) {
            jsonStr = out;
            break;
          }
        } catch {}
      }
      if (!jsonStr) return null;
    } else {
      for (const args of [
        ['lookup', 'service', SERVICE_NAME],
        ['lookup', 'target', TARGET_NAME]
      ]) {
        try {
          const out = execFileSync('secret-tool', args, {
            encoding: 'utf8',
            timeout: 10000,
            stdio: ['ignore', 'pipe', 'ignore']
          }).trim();
          if (out) {
            jsonStr = out;
            break;
          }
        } catch {}
      }
      if (!jsonStr) return null;
    }

    const parsed = JSON.parse(jsonStr);
    logger.debug('cred-manager', `Active credential read: ${parsed?.id_token_email || 'unknown'}`);
    return parsed;
  } catch (err) {
    logger.error('cred-manager', 'Error reading active credential', err);
    return null;
  }
}

/**
 * Writes an OAuth session into the OS native keyring for Antigravity.
 * @param {object|string} credentialObj - The session JSON object or string
 * @param {string} userName - The username/email associated with the credential
 * @returns {boolean} True if successfully written
 */
export function writeActiveCredential(credentialObj, userName = 'antigravity') {
  try {
    const rawJson = typeof credentialObj === 'string' ? credentialObj : JSON.stringify(credentialObj);

    if (process.platform === 'win32') {
      const b64 = Buffer.from(rawJson, 'utf8').toString('base64');
      const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PS1_PATH}" -Action write -Target "${TARGET_NAME}" -UserName "${userName}" -Base64Payload "${b64}"`;
      const output = execSync(cmd, { encoding: 'utf8', timeout: 10000 }).trim();
      const ok = output.toLowerCase().includes('true');
      logger.info('cred-manager', `Wrote active credential for ${userName}: success=${ok}`);
      return ok;
    }

    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/security', [
        'add-generic-password',
        '-U',
        '-s', SERVICE_NAME,
        '-a', userName,
        '-w', rawJson
      ], { encoding: 'utf8', timeout: 10000 });
      logger.info('cred-manager', `Wrote macOS Keychain credential for ${userName}`);
      return true;
    }

    execFileSync('secret-tool', [
      'store',
      '--label=Antigravity',
      'service', SERVICE_NAME,
      'account', userName
    ], { input: rawJson, encoding: 'utf8', timeout: 10000 });
    logger.info('cred-manager', `Wrote Linux secret-tool credential for ${userName}`);
    return true;
  } catch (err) {
    logger.error('cred-manager', 'Error writing active credential', err);
    return false;
  }
}

/**
 * Encrypts a JSON-serializable object or UTF-8 string using Windows DPAPI (CurrentUser scope).
 * @param {object|string} payload
 * @returns {string|null} Base64-encoded DPAPI ciphertext or null on failure
 */
export function protectSecret(payload) {
  if (process.platform !== 'win32') return null;
  try {
    const rawJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const b64 = Buffer.from(rawJson, 'utf8').toString('base64');
    const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PS1_PATH}" -Action protect -Base64Payload "${b64}"`;
    const output = execSync(cmd, { encoding: 'utf8', timeout: 10000 }).trim();
    return output || null;
  } catch (err) {
    logger.error('cred-manager', 'Error protecting secret with DPAPI', err);
    return null;
  }
}

/**
 * Decrypts a Base64-encoded Windows DPAPI ciphertext back into a parsed object.
 * @param {string} encryptedB64
 * @returns {object|null}
 */
export function unprotectSecret(encryptedB64) {
  if (process.platform !== 'win32') return null;
  try {
    if (!encryptedB64) return null;
    const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PS1_PATH}" -Action unprotect -Base64Payload "${encryptedB64}"`;
    const output = execSync(cmd, { encoding: 'utf8', timeout: 10000 }).trim();
    if (!output) return null;
    const jsonStr = Buffer.from(output, 'base64').toString('utf8');
    return JSON.parse(jsonStr);
  } catch (err) {
    logger.error('cred-manager', 'Error unprotecting DPAPI secret', err);
    return null;
  }
}

/**
 * 3-tier cross-platform session encryption:
 *   Tier 1 (Windows): Windows DPAPI (CurrentUser)
 *   Tier 2 (macOS/Linux or DPAPI fallback): Node.js AES-256-GCM with 0600 local key
 *   Tier 3: Returns null so caller falls back gracefully to plaintext JSON without blocking
 */
export function protectSessionData(payload) {
  if (process.platform === 'win32') {
    const dpapi = protectSecret(payload);
    if (dpapi) {
      return { v: 1, enc: 'dpapi', data: dpapi };
    }
  }

  try {
    const key = getOrCreateAesKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const rawJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const encrypted = Buffer.concat([cipher.update(rawJson, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      enc: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64')
    };
  } catch (err) {
    logger.warn('cred-manager', `AES-256-GCM session protection unavailable, falling back gracefully: ${err.message}`);
    return null;
  }
}

/**
 * Decrypts a session envelope produced by protectSessionData (or returns legacy plaintext).
 */
export function unprotectSessionData(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  if (envelope.enc === 'dpapi' && typeof envelope.data === 'string') {
    return unprotectSecret(envelope.data);
  }
  if (envelope.enc === 'aes-256-gcm' && typeof envelope.data === 'string' && envelope.iv && envelope.tag) {
    try {
      const key = getOrCreateAesKey();
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(envelope.iv, 'base64')
      );
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, 'base64')),
        decipher.final()
      ]).toString('utf8');
      return JSON.parse(decrypted);
    } catch (err) {
      logger.error('cred-manager', `Failed to decrypt AES-256-GCM session: ${err.message}`);
      return null;
    }
  }
  return envelope;
}
