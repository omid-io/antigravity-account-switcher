import { execFileSync, execSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PS1_PATH = path.join(__dirname, 'wincred.ps1');
const LINUX_HELPER_PATH = path.join(__dirname, 'linux-cred.py');

const TARGET_NAME = 'LegacyGeneric:target=gemini:antigravity';
const isLinux = process.platform === 'linux';
export const credentialStoreName = isLinux ? 'Linux Secret Service' : 'Windows Credential Manager';

function runSecretService(action, input) {
  return execFileSync('python3', [LINUX_HELPER_PATH, action], {
    encoding: 'utf8', input, timeout: 10000, stdio: ['pipe', 'pipe', 'pipe']
  });
}

function hasSessionToken(session) {
  const token = session?.token;
  return typeof token === 'string'
    ? token.length > 0
    : [token?.access_token, token?.refresh_token].some(value => typeof value === 'string' && value.length > 0);
}

function logCredentialError(action, err) {
  const missingDependency = isLinux && (err.code === 'ENOENT' || err.status === 2);
  const help = missingDependency
    ? ' Install Python 3, PyGObject and the libsecret introspection package.'
    : (isLinux && (err.status === 3 || err.code === 'ETIMEDOUT')
      ? ' Check the desktop D-Bus session and unlock your keyring.' : '');
  // Child process errors and JSON parse errors can contain the credential.
  logger.error('cred-manager', `Could not ${action} Antigravity credentials in ${credentialStoreName}.${help}`);
}

/**
 * Reads the active Antigravity OAuth session from the system credential store.
 * @returns {object|null} Parsed credential object or null
 */
export function readActiveCredential() {
  try {
    let rawJson;
    if (isLinux) {
      rawJson = runSecretService('read').trim();
    } else {
      const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PS1_PATH}" -Action read -Target "${TARGET_NAME}"`;
      const output = execSync(cmd, { encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
      rawJson = Buffer.from(output, 'base64').toString('utf8');
    }

    if (!rawJson) return null;
    const parsed = JSON.parse(rawJson);
    if (isLinux && !hasSessionToken(parsed)) {
      throw new Error('Invalid session');
    }
    logger.debug('cred-manager', `Active credential read: ${parsed?.id_token_email || 'unknown'}`);
    return parsed;
  } catch (err) {
    logCredentialError('read', err);
    return null;
  }
}

/**
 * Writes an OAuth session into the system credential store for Antigravity.
 * @param {object|string} credentialObj - The session JSON object or string
 * @param {string} userName - The username/email associated with the credential
 * @returns {boolean} True if successfully written
 */
export function writeActiveCredential(credentialObj, userName = 'antigravity') {
  try {
    const rawJson = typeof credentialObj === 'string' ? credentialObj : JSON.stringify(credentialObj);
    if (isLinux) {
      const session = JSON.parse(rawJson);
      if (!hasSessionToken(session)) throw new Error('Invalid session');
      runSecretService('write', rawJson);
      return true;
    }

    const b64 = Buffer.from(rawJson, 'utf8').toString('base64');
    const cmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PS1_PATH}" -Action write -Target "${TARGET_NAME}" -UserName "${userName}" -Base64Payload "${b64}"`;
    const output = execSync(cmd, { encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();

    const ok = output.toLowerCase().includes('true');
    logger.info('cred-manager', `Wrote active credential for ${userName}: success=${ok}`);
    return ok;
  } catch (err) {
    logCredentialError('write', err);
    return false;
  }
}
