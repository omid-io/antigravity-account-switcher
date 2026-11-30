import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { readApiToken } from '../src/sidecar/api-auth.js';
import { CdpBridge, getRendererOrigin, panelInitExpression } from '../src/sidecar/cdp-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

export const PLUGIN_NAME = 'antigravity-account-switcher';
export const PLUGINS_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins');
export const TARGET_DIR = path.join(PLUGINS_DIR, PLUGIN_NAME);

/**
 * Returns installed version of the plugin if present.
 */
export function getInstalledVersion() {
  const pkgPath = path.join(TARGET_DIR, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return data.version || null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Copies directory recursively skipping non-essential directories.
 */
export function copyDirRecursive(src, dest) {
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.test-artifacts') continue;

    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      try {
        fs.copyFileSync(srcPath, destPath);
      } catch (e) {
        // file might be locked or busy
      }
    }
  }
}

/**
 * Injects latest CSS and JS directly into live Antigravity desktop window via CDP.
 */
export async function triggerLiveReload() {
  try {
    const token = readApiToken();
    if (!token) return false;
    const page = await new CdpBridge().findMainTarget();
    const origin = getRendererOrigin(page?.url);
    if (!origin) return false;

    const cssPath = path.join(TARGET_DIR, 'src', 'injector', 'modal.css');
    const jsPath = path.join(TARGET_DIR, 'src', 'injector', 'modal-ui.js');
    if (!fs.existsSync(cssPath) || !fs.existsSync(jsPath)) return false;

    const css = fs.readFileSync(cssPath, 'utf8');
    const js = fs.readFileSync(jsPath, 'utf8');

    const ws = new globalThis.WebSocket(page.webSocketDebuggerUrl);
    await new Promise(r => ws.onopen = r);

    let reqId = 1;
    function send(method, params = {}) {
      return new Promise((resolve) => {
        const id = reqId++;
        const handler = (evt) => {
          const msg = JSON.parse(evt.data);
          if (msg.id === id) {
            ws.removeEventListener('message', handler);
            resolve(msg.result);
          }
        };
        ws.addEventListener('message', handler);
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    // Clean old DOM nodes
    await send('Runtime.evaluate', {
      expression: `(() => {
        const p = document.getElementById('agy-account-switcher-popover');
        if (p) p.remove();
        const b = document.getElementById('agy-avatar-trigger-btn');
        if (b) b.remove();
        const s = document.getElementById('agy-switcher-styles');
        if (s) s.remove();
      })()`
    });

    // Re-inject and initialize
    await send('Runtime.evaluate', { expression: js });
    await send('Runtime.evaluate', { expression: panelInitExpression(css, token, origin) });

    ws.close();
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * Copies plugin files into official plugin directory and triggers live reload.
 */
export async function install({ silent = false } = {}) {
  if (!fs.existsSync(PLUGINS_DIR)) {
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  }

  copyDirRecursive(ROOT_DIR, TARGET_DIR);

  const reloaded = await triggerLiveReload();
  if (!silent) {
    if (reloaded) {
      console.log('⚡ Live hot-reload triggered directly in Antigravity window!');
    }
  }
  return true;
}

// Auto-run if executed directly as main script
const isMain = process.argv[1] && (path.resolve(process.argv[1]) === __filename || path.resolve(process.argv[1]) === path.resolve(__dirname, 'install-plugin.js'));
if (isMain) {
  install().then(() => {
    console.log(`✅ ${PLUGIN_NAME} installed successfully.`);
    process.exit(0);
  }).catch(err => {
    console.error('Install failed:', err.message);
    process.exit(1);
  });
}
