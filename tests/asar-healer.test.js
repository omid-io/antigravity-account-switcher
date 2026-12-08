import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  installBootloaderToAsar,
  inspectBootloaderState,
  readAsarEntryBuffer,
} from '../src/sidecar/asar-healer.js';

function createSyntheticAsar(filePath, entries) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;

  for (const [relPath, content] of Object.entries(entries)) {
    const buf = Buffer.from(content, 'utf8');
    const parts = relPath.split('/');
    let node = header;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node.files[parts[i]]) node.files[parts[i]] = { files: {} };
      node = node.files[parts[i]];
    }
    node.files[parts[parts.length - 1]] = {
      size: buf.length,
      offset: String(offset),
    };
    chunks.push(buf);
    offset += buf.length;
  }

  const jsonStr = JSON.stringify(header);
  const strBuf = Buffer.from(jsonStr, 'utf8');
  const alignedLen = strBuf.length + ((4 - (strBuf.length % 4)) % 4);
  const headerPayloadSize = 4 + alignedLen;
  const headerBuf = Buffer.alloc(4 + headerPayloadSize, 0);
  headerBuf.writeUInt32LE(headerPayloadSize, 0);
  headerBuf.writeInt32LE(strBuf.length, 4);
  strBuf.copy(headerBuf, 8);

  const sizeBuf = Buffer.alloc(8, 0);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);

  fs.writeFileSync(filePath, Buffer.concat([sizeBuf, headerBuf, ...chunks]));
}

test('installBootloaderToAsar hooks dist/main.js idempotently without altering package.json main', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-asar-test-'));
  const asarPath = path.join(tmpDir, 'app.asar');

  try {
    createSyntheticAsar(asarPath, {
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.38.0', main: 'agy-boot.js' }),
      'agy-boot.js': '/* ANTIGRAVITY UI BOOTLOADER v1 */\nrequire("./dist/main.js");\n',
      'dist/main.js': '"use strict";\nconsole.log("main");\n',
    });

    const bootCode = '/* AGY SWITCHER BOOTLOADER v1 */\nconsole.log("switcher");\n';

    const first = installBootloaderToAsar({ asarPath, bootCode });
    assert.equal(first.status, 'healed_pending_restart');
    assert.equal(first.healed, true);

    const state = inspectBootloaderState(asarPath, bootCode);
    assert.equal(state.active, true);
    assert.equal(state.upToDate, true);
    assert.equal(state.mainEntry, 'agy-boot.js');

    const patchedMain = readAsarEntryBuffer(asarPath, 'dist/main.js').toString('utf8');
    assert.ok(patchedMain.includes("require('../agy-switcher-boot.js')"));
    assert.ok(patchedMain.includes('console.log("main");'));

    // Second call must be a no-op
    const second = installBootloaderToAsar({ asarPath, bootCode });
    assert.equal(second.status, 'active');
    assert.equal(second.healed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
