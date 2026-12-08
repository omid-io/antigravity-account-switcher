/**
 * Zero-dependency ASAR reader, writer, and self-healing bootloader manager
 * for Antigravity Account Switcher.
 *
 * Hooks `dist/main.js` with an idempotent 1-line require to `agy-switcher-boot.js`
 * so it coexists cleanly with other ASAR bootloaders (e.g. antigravity-ui).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024;
const BOOTLOADER_ENTRY = 'agy-switcher-boot.js';
const ORIGINAL_MAIN_ENTRY = 'dist/main.js';
const HOOK_PREFIX = "/* AGY_SWITCHER_BOOTLOADER v1 */ try{require('../agy-switcher-boot.js');}catch(_){}\n";
const HOOK_REGEX = /^\/\* AGY_SWITCHER_BOOTLOADER[^*]*\*\/[^\n]*\n/;
const BOOTLOADER_MARKER = '/* AGY SWITCHER BOOTLOADER';

function withNoAsar(fn) {
  const prev = process.noAsar;
  process.noAsar = true;
  try {
    return fn();
  } finally {
    process.noAsar = prev;
  }
}

function align4(n) {
  return n + ((4 - (n % 4)) % 4);
}

function createHeaderBuffers(headerObj) {
  const jsonStr = JSON.stringify(headerObj);
  const strBuf = Buffer.from(jsonStr, 'utf8');
  const headerPayloadSize = 4 + align4(strBuf.length);
  const headerBuf = Buffer.alloc(4 + headerPayloadSize, 0);
  headerBuf.writeUInt32LE(headerPayloadSize, 0);
  headerBuf.writeInt32LE(strBuf.length, 4);
  strBuf.copy(headerBuf, 8);

  const sizeBuf = Buffer.alloc(8, 0);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);

  return { sizeBuf, headerBuf };
}

function computeFileIntegrity(buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(hash);
  } else {
    for (let offset = 0; offset < buf.length; offset += INTEGRITY_BLOCK_SIZE) {
      const slice = buf.subarray(offset, Math.min(offset + INTEGRITY_BLOCK_SIZE, buf.length));
      blocks.push(crypto.createHash('sha256').update(slice).digest('hex'));
    }
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize: INTEGRITY_BLOCK_SIZE,
    blocks,
  };
}

export function resolveDefaultAsarPath(platform = os.platform()) {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidates = [
      path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app.asar'),
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app.asar'),
    ];
    return candidates.find((p) => withNoAsar(() => fs.existsSync(p))) || candidates[0];
  }
  if (platform === 'darwin') {
    return '/Applications/Antigravity.app/Contents/Resources/app.asar';
  }
  const linuxCandidates = [
    '/opt/Antigravity/resources/app.asar',
    '/usr/lib/antigravity/resources/app.asar',
  ];
  return linuxCandidates.find((p) => withNoAsar(() => fs.existsSync(p))) || linuxCandidates[0];
}

export function readAsarArchiveHeader(asarPath) {
  return withNoAsar(() => {
    const fd = fs.openSync(asarPath, 'r');
    try {
      const sizeBuf = Buffer.alloc(8);
      if (fs.readSync(fd, sizeBuf, 0, 8, 0) !== 8) {
        throw new Error('Unable to read ASAR header size');
      }
      const headerSize = sizeBuf.readUInt32LE(4);
      const headerBuf = Buffer.alloc(headerSize);
      if (fs.readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) {
        throw new Error('Unable to read ASAR header payload');
      }
      const strLen = headerBuf.readInt32LE(4);
      const headerString = headerBuf.subarray(8, 8 + strLen).toString('utf8');
      return {
        header: JSON.parse(headerString),
        headerSize,
        dataOffset: 8 + headerSize,
      };
    } finally {
      fs.closeSync(fd);
    }
  });
}

function getHeaderEntry(header, entryPath) {
  const parts = entryPath.split('/').filter(Boolean);
  let node = header;
  for (const part of parts) {
    if (!node || !node.files || !Object.prototype.hasOwnProperty.call(node.files, part)) {
      return null;
    }
    node = node.files[part];
  }
  return node;
}

function setHeaderFileEntry(header, entryPath, fileMeta) {
  const parts = entryPath.split('/').filter(Boolean);
  let node = header;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!node.files) node.files = {};
    if (!node.files[part]) node.files[part] = { files: {} };
    node = node.files[part];
  }
  if (!node.files) node.files = {};
  node.files[parts[parts.length - 1]] = fileMeta;
}

export function readAsarEntryBuffer(asarPath, entryPath) {
  return withNoAsar(() => {
    const { header, dataOffset } = readAsarArchiveHeader(asarPath);
    const entry = getHeaderEntry(header, entryPath);
    if (!entry || entry.files) return null;
    if (entry.unpacked) {
      const unpackedPath = path.join(`${asarPath}.unpacked`, ...entryPath.split('/'));
      return fs.existsSync(unpackedPath) ? fs.readFileSync(unpackedPath) : null;
    }
    const size = entry.size || 0;
    const offset = parseInt(entry.offset || '0', 10);
    const buf = Buffer.alloc(size);
    if (size === 0) return buf;
    const fd = fs.openSync(asarPath, 'r');
    try {
      fs.readSync(fd, buf, 0, size, dataOffset + offset);
      return buf;
    } finally {
      fs.closeSync(fd);
    }
  });
}

export function rebuildAsarWithEntries(sourceAsarPath, destAsarPath, replacements = {}) {
  return withNoAsar(() => {
    const { header, dataOffset } = readAsarArchiveHeader(sourceAsarPath);
    const newHeader = JSON.parse(JSON.stringify(header));
    const chunks = [];
    let currentOffset = 0;
    const fdIn = fs.openSync(sourceAsarPath, 'r');

    try {
      const walk = (node, prefix = '') => {
        if (!node || !node.files) return;
        for (const name of Object.keys(node.files)) {
          const entry = node.files[name];
          const relPath = prefix ? `${prefix}/${name}` : name;
          if (entry.files) {
            walk(entry, relPath);
            continue;
          }
          if (entry.unpacked) continue;

          if (Object.prototype.hasOwnProperty.call(replacements, relPath)) {
            const buf = replacements[relPath];
            entry.offset = String(currentOffset);
            entry.size = buf.length;
            entry.integrity = computeFileIntegrity(buf);
            chunks.push(buf);
            currentOffset += buf.length;
          } else {
            const size = entry.size || 0;
            const oldOffset = parseInt(entry.offset || '0', 10);
            const buf = Buffer.alloc(size);
            if (size > 0) {
              fs.readSync(fdIn, buf, 0, size, dataOffset + oldOffset);
            }
            entry.offset = String(currentOffset);
            chunks.push(buf);
            currentOffset += size;
          }
        }
      };

      walk(newHeader, '');

      for (const relPath of Object.keys(replacements)) {
        if (!getHeaderEntry(newHeader, relPath)) {
          const buf = replacements[relPath];
          setHeaderFileEntry(newHeader, relPath, {
            offset: String(currentOffset),
            size: buf.length,
            integrity: computeFileIntegrity(buf),
          });
          chunks.push(buf);
          currentOffset += buf.length;
        }
      }
    } finally {
      fs.closeSync(fdIn);
    }

    const { sizeBuf, headerBuf } = createHeaderBuffers(newHeader);
    const tempOut = `${destAsarPath}.tmp.${process.pid}`;
    const fdOut = fs.openSync(tempOut, 'w');
    try {
      fs.writeSync(fdOut, sizeBuf);
      fs.writeSync(fdOut, headerBuf);
      for (const c of chunks) {
        if (c.length > 0) fs.writeSync(fdOut, c);
      }
    } finally {
      fs.closeSync(fdOut);
    }

    fs.renameSync(tempOut, destAsarPath);
    return { asarSize: 8 + headerBuf.length + currentOffset };
  });
}

export function getDefaultBootloaderCode(bootPath = path.join(__dirname, BOOTLOADER_ENTRY)) {
  return fs.readFileSync(bootPath, 'utf8');
}

export function inspectBootloaderState(asarPath = resolveDefaultAsarPath(), expectedBootCode = null) {
  return withNoAsar(() => {
    if (!asarPath || !fs.existsSync(asarPath)) {
      return { exists: false, asarPath, active: false, upToDate: false, appVersion: null };
    }
    const pkgBuf = readAsarEntryBuffer(asarPath, 'package.json');
    const pkg = pkgBuf ? JSON.parse(pkgBuf.toString('utf8')) : {};
    const bootBuf = readAsarEntryBuffer(asarPath, BOOTLOADER_ENTRY);
    const bootStr = bootBuf ? bootBuf.toString('utf8') : '';
    const mainBuf = readAsarEntryBuffer(asarPath, ORIGINAL_MAIN_ENTRY);
    const mainStr = mainBuf ? mainBuf.toString('utf8') : '';

    const hasBootFile = bootStr.includes(BOOTLOADER_MARKER);
    const hasMainHook = mainStr.startsWith(HOOK_PREFIX);
    const active = hasBootFile && hasMainHook;

    let upToDate = active;
    if (active && expectedBootCode) {
      const actualHash = crypto.createHash('sha256').update(bootStr, 'utf8').digest('hex');
      const expectedHash = crypto.createHash('sha256').update(expectedBootCode, 'utf8').digest('hex');
      upToDate = actualHash === expectedHash;
    }

    return {
      exists: true,
      asarPath,
      active,
      upToDate,
      mainEntry: pkg.main || null,
      appVersion: pkg.version || null,
      hasStaged: fs.existsSync(`${asarPath}.switcher.staged`),
    };
  });
}

function spawnDetachedExitSwapper(asarPath, stagedPath, targetPid) {
  try {
    const script = [
      "const fs = require('fs');",
      `const asarPath = ${JSON.stringify(asarPath)};`,
      `const stagedPath = ${JSON.stringify(stagedPath)};`,
      `const targetPid = ${Number(targetPid) || 0};`,
      'let tries = 0;',
      'const timer = setInterval(() => {',
      '  tries++;',
      '  if (tries > 3600) { clearInterval(timer); process.exit(0); }',
      '  let alive = false;',
      '  if (targetPid > 0) {',
      '    try { process.kill(targetPid, 0); alive = true; } catch { alive = false; }',
      '  }',
      '  if (!alive) {',
      '    clearInterval(timer);',
      '    setTimeout(() => {',
      '      try { if (fs.existsSync(stagedPath)) { fs.copyFileSync(stagedPath, asarPath); fs.unlinkSync(stagedPath); } } catch {}',
      '      process.exit(0);',
      '    }, 450);',
      '  }',
      '}, 500);',
    ].join(' ');

    const child = spawn(process.execPath, ['-e', script], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function installBootloaderToAsar({
  asarPath = resolveDefaultAsarPath(),
  bootCode = getDefaultBootloaderCode(),
  parentPid = process.ppid,
} = {}) {
  return withNoAsar(() => {
    if (!asarPath || !fs.existsSync(asarPath)) {
      return { status: 'missing_asar', healed: false, restartRequired: false, asarPath };
    }

    const state = inspectBootloaderState(asarPath, bootCode);
    if (state.upToDate) {
      return {
        status: 'active',
        healed: false,
        restartRequired: false,
        appVersion: state.appVersion,
        asarPath,
      };
    }

    const mainBuf = readAsarEntryBuffer(asarPath, ORIGINAL_MAIN_ENTRY);
    if (!mainBuf) {
      throw new Error(`${ORIGINAL_MAIN_ENTRY} not found inside app.asar`);
    }

    const cleanMain = mainBuf.toString('utf8').replace(HOOK_REGEX, '');
    const patchedMain = HOOK_PREFIX + cleanMain;

    const replacements = {
      [ORIGINAL_MAIN_ENTRY]: Buffer.from(patchedMain, 'utf8'),
      [BOOTLOADER_ENTRY]: Buffer.from(bootCode, 'utf8'),
    };

    const stagedPath = `${asarPath}.switcher.staged`;
    rebuildAsarWithEntries(asarPath, stagedPath, replacements);

    try {
      fs.copyFileSync(stagedPath, asarPath);
      try { fs.unlinkSync(stagedPath); } catch {}
      return {
        status: 'healed_pending_restart',
        healed: true,
        restartRequired: true,
        appVersion: state.appVersion,
        asarPath,
      };
    } catch {
      spawnDetachedExitSwapper(asarPath, stagedPath, parentPid);
      return {
        status: 'staged_pending_exit',
        healed: true,
        restartRequired: true,
        appVersion: state.appVersion,
        asarPath,
      };
    }
  });
}
