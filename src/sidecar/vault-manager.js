import fs from 'fs';
import path from 'path';
import os from 'os';
import { readActiveCredential, writeActiveCredential, protectSessionData, unprotectSessionData } from './cred-manager.js';
import { logger } from './logger.js';

const VAULT_DIR = path.join(os.homedir(), '.gemini', 'antigravity-switcher', 'vault');
const PROFILES_INDEX = path.join(VAULT_DIR, 'profiles.json');
const SESSIONS_DIR = path.join(VAULT_DIR, 'sessions');

function resolveAppStoragePath() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Antigravity', 'app_storage.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'app_storage.json');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Antigravity', 'app_storage.json');
}

const APP_STORAGE_PATH = resolveAppStoragePath();

/**
 * Writes a session credential object to disk encrypted via Windows DPAPI.
 * Falls back to plaintext only if DPAPI is unavailable.
 */
export function writeSessionFile(sessionPath, credObj) {
  const envelope = protectSessionData(credObj);
  if (envelope) {
    fs.writeFileSync(sessionPath, JSON.stringify(envelope, null, 2), 'utf8');
    return true;
  }
  logger.warn('vault-manager', `Session encryption unavailable for ${path.basename(sessionPath)}; writing plaintext fallback.`);
  fs.writeFileSync(sessionPath, JSON.stringify(credObj, null, 2), 'utf8');
  return true;
}

/**
 * Reads a session credential object from disk (supports DPAPI, AES-256-GCM, and legacy plaintext).
 * Transparently migrates legacy plaintext session files to protected format on read.
 */
export function readSessionFile(sessionPath) {
  if (!fs.existsSync(sessionPath)) return null;
  const raw = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  if (raw && (raw.enc === 'dpapi' || raw.enc === 'aes-256-gcm') && typeof raw.data === 'string') {
    return unprotectSessionData(raw);
  }
  // Legacy plaintext session: migrate in-place
  if (raw && typeof raw === 'object' && (raw.token || raw.id_token_email)) {
    try {
      writeSessionFile(sessionPath, raw);
    } catch {}
  }
  return raw;
}

function normalizeEmail(email) {
  return String(email || '')
    .trim()
    .toLowerCase()
    .replace(/@googlemail\.com$/, '@gmail.com');
}

function findProfileByEmail(index, email) {
  const norm = normalizeEmail(email);
  if (!norm) return null;
  return index.find(p => p.email && normalizeEmail(p.email) === norm) || null;
}

/**
 * Initializes the Vault directory and registers the current active account if empty.
 */
export function initVault() {
  if (!fs.existsSync(VAULT_DIR)) {
    fs.mkdirSync(VAULT_DIR, { recursive: true });
  }
  if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  }

  // Migrate any legacy plaintext session files in SESSIONS_DIR to DPAPI
  try {
    const files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json'));
    for (const file of files) {
      const fullPath = path.join(SESSIONS_DIR, file);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (parsed && parsed.enc !== 'dpapi' && parsed.enc !== 'aes-256-gcm' && (parsed.token || parsed.id_token_email)) {
          writeSessionFile(fullPath, parsed);
        }
      } catch {}
    }
  } catch {}

  let index = [];
  if (fs.existsSync(PROFILES_INDEX)) {
    try {
      index = JSON.parse(fs.readFileSync(PROFILES_INDEX, 'utf8'));
    } catch {
      index = [];
    }
  }

  // If vault is completely empty, automatically capture current active account
  if (index.length === 0) {
    const cred = readActiveCredential();
    const activeEmail = cred?.id_token_email || getActiveEmailFromAppStorage() || 'primary@google.com';
    const initialId = 'acc_' + Date.now();
    const profile = {
      id: initialId,
      label: activeEmail,
      email: activeEmail,
      plan: 'Free',
      isActive: true,
      lastQuota: 1.0,
      resetTime: null,
      addedAt: new Date().toISOString()
    };
    
    if (cred) {
      fs.writeFileSync(path.join(SESSIONS_DIR, `${initialId}.json`), JSON.stringify(cred, null, 2), 'utf8');
    }
    index.push(profile);
    fs.writeFileSync(PROFILES_INDEX, JSON.stringify(index, null, 2), 'utf8');
  }

  return index;
}

/**
 * Reads user email from app_storage.json as fallback.
 */
function getActiveEmailFromAppStorage() {
  if (!fs.existsSync(APP_STORAGE_PATH)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(APP_STORAGE_PATH, 'utf8'));
    return data['agy.onboarding.lastLoginUsername'] || data['jetski.onboarding.lastLoginUsername'] || null;
  } catch {
    return null;
  }
}

/**
 * Updates user email in app_storage.json upon switch.
 */
function updateAppStorageEmail(email) {
  if (!fs.existsSync(APP_STORAGE_PATH) || !email) return false;
  try {
    const data = JSON.parse(fs.readFileSync(APP_STORAGE_PATH, 'utf8'));
    data['agy.onboarding.lastLoginUsername'] = email;
    if ('jetski.onboarding.lastLoginUsername' in data) {
      data['jetski.onboarding.lastLoginUsername'] = email;
    }
    fs.writeFileSync(APP_STORAGE_PATH, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[vault-manager] Error updating app_storage.json:', err.message);
    return false;
  }
}

/**
 * Automatically synchronizes the currently active Windows session with the vault:
 * 1. If active credential exists and is NOT in profiles.json, adds it as a new profile and saves its session.
 * 2. If it is already in profiles.json, ensures isActive=true and updates its session file with latest tokens.
 */
export function syncActiveSession() {
  initVault();
  const cred = readActiveCredential();
  if (!cred || !cred.token) return listProfilesDirect();

  const activeEmail = (cred.id_token_email || getActiveEmailFromAppStorage() || '').trim();
  if (!activeEmail) return listProfilesDirect();

  let index = [];
  try {
    index = JSON.parse(fs.readFileSync(PROFILES_INDEX, 'utf8'));
  } catch {
    index = [];
  }

  const existingIndex = index.findIndex(p => p.email && normalizeEmail(p.email) === normalizeEmail(activeEmail));

  if (existingIndex !== -1) {
    const existing = index[existingIndex];
    // Save fresh tokens to session file
    try {
      const credToSave = cred.id_token_email ? cred : { ...cred, id_token_email: activeEmail };
      writeSessionFile(path.join(SESSIONS_DIR, `${existing.id}.json`), credToSave);
    } catch {}

    // Ensure active flag is accurate and clear stale needsRelogin when active token is valid
    let changed = false;
    if (existing.needsRelogin && cred.token && (cred.token.refresh_token || cred.token.access_token)) {
      existing.needsRelogin = false;
      changed = true;
    }
    index.forEach(p => {
      const shouldBeActive = (p.id === existing.id);
      if (p.isActive !== shouldBeActive) {
        p.isActive = shouldBeActive;
        changed = true;
      }
    });

    if (changed) {
      saveProfiles(index);
    }
  } else {
    // New account logged into Antigravity!
    console.log(`[vault-manager] New active account detected: ${activeEmail}. Registering into vault.`);
    const newId = 'acc_' + Date.now();
    const newProfile = {
      id: newId,
      label: activeEmail,
      email: activeEmail,
      plan: 'Free',
      isActive: true,
      lastQuota: 1.0,
      resetTime: null,
      addedAt: new Date().toISOString()
    };

    index.forEach(p => { p.isActive = false; });
    index.push(newProfile);

    try {
      const credToSave = cred.id_token_email ? cred : { ...cred, id_token_email: activeEmail };
      writeSessionFile(path.join(SESSIONS_DIR, `${newId}.json`), credToSave);
      saveProfiles(index);
      console.log(`[vault-manager] Successfully saved new account ${newId} (${activeEmail})`);
    } catch (err) {
      console.error('[vault-manager] Error registering new account:', err.message);
    }
  }

  return index;
}

/**
 * Direct file read of profiles index without sync loop.
 */
export function listProfilesDirect() {
  try {
    return JSON.parse(fs.readFileSync(PROFILES_INDEX, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Lists all profiles with their active state and quotas.
 */
export function listProfiles() {
  initVault();
  return listProfilesDirect();
}

/**
 * Persists the profiles array to profiles.json atomically (temp file + rename)
 * so abrupt shutdowns never corrupt the vault database.
 */
export function saveProfiles(profiles) {
  initVault();
  const tmpPath = `${PROFILES_INDEX}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(profiles, null, 2), 'utf8');
  fs.renameSync(tmpPath, PROFILES_INDEX);
}

/**
 * Captures current active session into vault as a new profile or updates existing.
 */
export function snapshotCurrentSession(label) {
  initVault();
  const cred = readActiveCredential();
  if (!cred) {
    throw new Error('No active Google session found in Windows Credential Manager.');
  }

  const email = cred.id_token_email || getActiveEmailFromAppStorage() || 'account@google.com';
  let index = listProfiles();

  // Check if profile with this email already exists
  let profile = findProfileByEmail(index, email);
  const id = profile ? profile.id : 'acc_' + Date.now();

  if (!profile) {
    profile = {
      id,
      label: email,
      email,
      plan: 'Free',
      isActive: true,
      lastQuota: 1.0,
      resetTime: null,
      addedAt: new Date().toISOString()
    };
    // Mark others as inactive
    index.forEach(p => p.isActive = false);
    index.push(profile);
  } else {
    if (label) profile.label = label;
    profile.isActive = true;
    index.forEach(p => { if (p.id !== id) p.isActive = false; });
  }

  writeSessionFile(path.join(SESSIONS_DIR, `${id}.json`), cred);
  saveProfiles(index);

  return profile;
}

/**
 * Updates profile metadata (e.g. quota, resetTime, plan, session status).
 */
export function updateProfileQuota(email, quotaFraction, resetTime, planName, profilePictureUrl, name, weeklyQuota, weeklyResetTime, fiveHourDesc, weeklyDesc, needsRelogin) {
  let index = listProfiles();
  let changed = false;

  let target = findProfileByEmail(index, email);
  if (!target) {
    const activeCred = readActiveCredential();
    if (!activeCred || !activeCred.token || (!activeCred.token.refresh_token && !activeCred.token.access_token)) {
      logger.warn('vault-manager', `Skipping profile creation for ${email}: active credential has no valid token yet.`);
      return index;
    }
    const newId = 'acc_' + Date.now();
    target = {
      id: newId,
      label: email,
      email: email,
      plan: planName || 'Free',
      isActive: true,
      lastQuota: quotaFraction ?? 1.0,
      resetTime: resetTime || null,
      addedAt: new Date().toISOString()
    };
    const credToSave = activeCred.id_token_email ? activeCred : { ...activeCred, id_token_email: email };
    writeSessionFile(path.join(SESSIONS_DIR, `${newId}.json`), credToSave);
    index.forEach(p => { p.isActive = false; });
    index.push(target);
    changed = true;
  }

  for (const p of index) {
    if (p.email && normalizeEmail(p.email) === normalizeEmail(email)) {
      if (typeof quotaFraction === 'number') {
        p.lastQuota = quotaFraction;
        p.fiveHourQuota = quotaFraction;
      }
      if (resetTime !== undefined) {
        p.resetTime = resetTime;
        p.fiveHourResetTime = resetTime;
      }
      if (typeof weeklyQuota === 'number') {
        p.weeklyQuota = weeklyQuota;
      }
      if (weeklyResetTime !== undefined) {
        p.weeklyResetTime = weeklyResetTime;
      }
      if (fiveHourDesc !== undefined) {
        p.fiveHourDesc = fiveHourDesc;
      }
      if (weeklyDesc !== undefined) {
        p.weeklyDesc = weeklyDesc;
      }
      if (planName) p.plan = planName;
      if (profilePictureUrl) p.profilePictureUrl = profilePictureUrl;
      if (name) p.name = name;
      if (p.isActive) {
        const sessFile = path.join(SESSIONS_DIR, `${p.id}.json`);
        if (!fs.existsSync(sessFile)) {
          try {
            const activeCred = readActiveCredential();
            if (activeCred && activeCred.token) {
              const credToSave = activeCred.id_token_email ? activeCred : { ...activeCred, id_token_email: p.email };
              writeSessionFile(sessFile, credToSave);
            }
          } catch {}
        }
      }
      if (needsRelogin !== undefined) p.needsRelogin = !!needsRelogin;
      p.lastQuotaCheck = new Date().toISOString();
      changed = true;
    }
  }

  if (changed) {
    saveProfiles(index);
  }
  return index;
}

/**
 * Updates an account's user-facing label.
 */
export function updateProfileLabel(id, newLabel) {
  let index = listProfiles();
  const profile = index.find(p => p.id === id);
  if (!profile) return false;
  profile.label = newLabel.trim() || profile.label;
  saveProfiles(index);
  return profile;
}

/**
 * Performs atomic switch to target profile.
 * Writes credentials, updates app_storage, updates active flag.
 */
export function switchProfile(targetId) {
  initVault();
  let index = listProfiles();
  const targetProfile = index.find(p => p.id === targetId);

  if (!targetProfile) {
    throw new Error(`Profile ${targetId} not found in vault.`);
  }

  // Fast-path: If the selected account is already active, avoid unnecessary writes and reloads
  const currentActive = index.find(p => p.isActive);
  if (currentActive && currentActive.id === targetId) {
    logger.info('vault-manager', `Profile ${targetProfile.email} (${targetId}) is already active. Returning fast-path.`);
    return { ...targetProfile, alreadyActive: true };
  }

  const sessionFile = path.join(SESSIONS_DIR, `${targetId}.json`);
  if (!fs.existsSync(sessionFile)) {
    throw new Error(`Session file for profile ${targetId} missing.`);
  }

  // 1. Snapshot current active session before switching (prevent cross-account pollution)
  if (currentActive) {
    const currentCred = readActiveCredential();
    if (currentCred) {
      const activeCredEmail = (currentCred.id_token_email || '').trim().toLowerCase();
      const storageEmail = (getActiveEmailFromAppStorage() || '').trim().toLowerCase();
      const currentActiveEmail = (currentActive.email || '').trim().toLowerCase();
      const matchesIdentity = currentActiveEmail && (
        activeCredEmail === currentActiveEmail ||
        (!activeCredEmail && (!storageEmail || storageEmail === currentActiveEmail))
      );
      if (matchesIdentity) {
        const credToSave = currentCred.id_token_email ? currentCred : { ...currentCred, id_token_email: currentActive.email };
        writeSessionFile(path.join(SESSIONS_DIR, `${currentActive.id}.json`), credToSave);
        logger.info('vault-manager', `Updated session backup for outgoing profile: ${currentActive.email}`);
      } else {
        logger.warn('vault-manager', `Skipped session backup for outgoing profile ${currentActive.email} because active Windows credential belongs to "${activeCredEmail || 'unknown'}"`);
      }
    }
  }

  // 2. Load target session
  const targetCred = readSessionFile(sessionFile);
  if (!targetCred) {
    throw new Error(`Failed to decrypt or parse session file for profile ${targetId}.`);
  }

  // 3. Write target session to Windows Credential Manager
  const written = writeActiveCredential(targetCred, 'antigravity');
  if (!written) {
    logger.error('vault-manager', 'Failed to write target session to Windows Credential Manager');
    throw new Error('Failed to write target session to Windows Credential Manager.');
  }

  // 4. Update app_storage.json with new email
  updateAppStorageEmail(targetProfile.email);

  // 5. Update active status in profiles.json
  index.forEach(p => {
    p.isActive = (p.id === targetId);
  });
  saveProfiles(index);

  logger.info('vault-manager', `Switched successfully to ${targetProfile.label} (${targetProfile.email})`);
  return targetProfile;
}

/**
 * Removes an account from the vault (cannot remove active account).
 */
export function removeProfile(id) {
  let index = listProfiles();
  const target = index.find(p => p.id === id);
  if (!target) return false;
  if (target.isActive) {
    throw new Error('Cannot delete currently active account. Switch to another account first.');
  }

  index = index.filter(p => p.id !== id);
  saveProfiles(index);

  const sessionFile = path.join(SESSIONS_DIR, `${id}.json`);
  if (fs.existsSync(sessionFile)) {
    try { fs.unlinkSync(sessionFile); } catch {}
  }

  return true;
}
