import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { logger } from './logger.js';

const DEVTOOLS_PORT_PATH = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'Antigravity',
  'DevToolsActivePort'
);

/**
 * Selects the primary Antigravity renderer target from CDP /json/list output,
 * skipping blank pages, data URLs, and unrelated embedded localhost apps.
 */
export function selectMainTarget(targets = []) {
  const pages = targets.filter(
    t => t && t.type === 'page' && t.url && !t.url.startsWith('about:') && !t.url.startsWith('data:')
  );
  return (
    pages.find(t => t.url.includes('workbench.html')) ||
    pages.find(t => /^https:\/\/127\.0\.0\.1:\d+\//.test(t.url) && t.title?.includes('Antigravity')) ||
    pages.find(t => /^https:\/\/127\.0\.0\.1:\d+\//.test(t.url)) ||
    pages.find(t => t.title?.includes('Antigravity')) ||
    null
  );
}

export class CdpBridge extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.port = null;
    this.pageUrl = null;
    this.msgId = 1;
    this.pendingCallbacks = new Map();
    this.isConnected = false;
    this.isConnecting = false;
    this.reconnectTimer = null;
    this.bootClients = new Set();
    this.bootEvalPending = new Map();
    this.bootEvalId = 1;
  }

  hasBootTransport() {
    return this.bootClients.size > 0;
  }

  registerBootClient(res) {
    const wasConnected = this.isConnected;
    this.bootClients.add(res);
    this.isConnected = true;

    res.on('close', () => {
      this.bootClients.delete(res);
      if (this.bootClients.size === 0 && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
        this.isConnected = false;
        this.flushBootEvalPending('Bootloader SSE disconnected');
        this.emit('disconnected');
      }
    });

    if (!wasConnected) {
      logger.info('cdp-bridge', 'Connected to Antigravity window via ASAR Bootloader');
      this.emit('connected', { via: 'bootloader' });
    }
  }

  sendBootEvent(eventName, payload = {}) {
    if (this.bootClients.size === 0) return false;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(this.bootClients)) {
      try {
        res.write(frame);
      } catch {
        this.bootClients.delete(res);
      }
    }
    return this.bootClients.size > 0;
  }

  flushBootEvalPending(reason) {
    for (const [id, entry] of this.bootEvalPending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.bootEvalPending.clear();
  }

  resolveBootEval({ id, result, error }) {
    const entry = this.bootEvalPending.get(id);
    if (!entry) return false;
    this.bootEvalPending.delete(id);
    clearTimeout(entry.timer);
    if (error) {
      entry.reject(new Error(error));
    } else {
      entry.resolve(result);
    }
    return true;
  }

  notifyBootPageLoaded(url = '') {
    if (url) this.pageUrl = url;
    this.isConnected = true;
    this.emit('event', { method: 'Page.loadEventFired', params: { url } });
  }

  /**
   * Reads DevToolsActivePort file to get the active DevTools port.
   */
  getDevToolsPort() {
    if (!fs.existsSync(DEVTOOLS_PORT_PATH)) return null;
    try {
      const content = fs.readFileSync(DEVTOOLS_PORT_PATH, 'utf8').trim().split('\n');
      const port = parseInt(content[0], 10);
      return isNaN(port) ? null : port;
    } catch (e) {
      logger.error('cdp-bridge', 'Error reading DevTools port', e);
      return null;
    }
  }

  /**
   * Finds the main Antigravity window target.
   */
  async findMainTarget() {
    this.port = this.getDevToolsPort();
    if (!this.port) return null;

    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/list`, {
        signal: AbortSignal.timeout(3000)
      });
      if (!res.ok) return null;
      const targets = await res.json();
      return selectMainTarget(targets);
    } catch {
      return null;
    }
  }

  /**
   * Connects to the main renderer via WebSocket.
   */
  async connect() {
    if (this.hasBootTransport()) {
      this.isConnected = true;
      return true;
    }
    if (this.isConnected && this.ws?.readyState === WebSocket.OPEN) {
      return true;
    }
    if (this.isConnecting) {
      return false;
    }
    this.isConnecting = true;

    try {
      const target = await this.findMainTarget();
      if (!target || !target.webSocketDebuggerUrl) {
        this.scheduleReconnect();
        return false;
      }

      return await new Promise((resolve) => {
        let settled = false;
        const connectTimeout = setTimeout(() => {
          logger.warn('cdp-bridge', 'WebSocket connection handshake timed out after 6000ms');
          try { this.ws?.close(); } catch {}
          done(false);
        }, 6000);

        const done = (val) => {
          if (!settled) {
            settled = true;
            clearTimeout(connectTimeout);
            resolve(val);
          }
        };

        try {
          this.ws = new WebSocket(target.webSocketDebuggerUrl);

          this.ws.onopen = async () => {
            this.isConnected = true;
            this.pageUrl = target.url;
            logger.info('cdp-bridge', `Connected to Antigravity window: "${target.title}" (Port ${this.port})`);

            // Enable Console, Network and Page domains to observe errors and reloads
            this.send('Console.enable').catch(() => {});
            this.send('Network.enable').catch(() => {});
            this.send('Page.enable').catch(() => {});

            this.emit('connected', target);
            done(true);
          };

          this.ws.onmessage = (event) => {
            try {
              const data = JSON.parse(event.data);
              
              // Handle RPC response callbacks
              if (data.id && this.pendingCallbacks.has(data.id)) {
                const entry = this.pendingCallbacks.get(data.id);
                this.pendingCallbacks.delete(data.id);
                if (entry.timer) clearTimeout(entry.timer);
                entry.callback(data);
                return;
              }

              // Handle Console API messages
              if (data.method === 'Console.messageAdded') {
                this.emit('console', data.params?.message);
                this.checkConsoleForQuotaError(data.params?.message);
              }

              // Handle Network response received
              if (data.method === 'Network.responseReceived') {
                const resp = data.params?.response;
                if (resp?.status === 429) {
                  this.emit('quota-exhausted', { source: 'network', status: 429, url: resp.url });
                }
              }

              this.emit('event', data);
            } catch (e) {
              logger.error('cdp-bridge', 'Error handling incoming message', e);
            }
          };

          this.ws.onclose = () => {
            this.isConnected = false;
            logger.warn('cdp-bridge', 'WebSocket connection closed. Rejecting lingering callbacks.');
            this.flushPendingCallbacks('WebSocket closed before response received');
            this.emit('disconnected');
            this.scheduleReconnect();
            done(false);
          };

          this.ws.onerror = (err) => {
            logger.error('cdp-bridge', 'WebSocket error', err?.message || err);
            done(false);
            this.ws?.close();
          };
        } catch (err) {
          logger.error('cdp-bridge', 'Failed to initiate WebSocket connection', err);
          this.scheduleReconnect();
          done(false);
        }
      });
    } finally {
      this.isConnecting = false;
    }
  }

  flushPendingCallbacks(reason) {
    for (const [id, entry] of this.pendingCallbacks.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.callback({ error: { message: reason } });
    }
    this.pendingCallbacks.clear();
  }

  checkConsoleForQuotaError(msg) {
    if (!msg || !msg.text) return;
    const text = msg.text.toLowerCase();
    if (text.includes('429') || text.includes('quota exceeded') || text.includes('resource_exhausted')) {
      this.emit('quota-exhausted', { source: 'console', text: msg.text });
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.hasBootTransport()) return;
    const delay = this.getDevToolsPort() ? 2000 : 10000;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      await this.connect();
    }, delay);
  }

  /**
   * Low-level send command with strict timeout.
   */
  send(method, params = {}, timeoutMs = 8000) {
    const id = this.msgId++;
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('WebSocket not connected'));
      }

      const timer = setTimeout(() => {
        if (this.pendingCallbacks.has(id)) {
          this.pendingCallbacks.delete(id);
          reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);

      this.pendingCallbacks.set(id, {
        timer,
        callback: (res) => {
          if (res.error) {
            reject(new Error(res.error.message || JSON.stringify(res.error)));
          } else {
            resolve(res.result);
          }
        }
      });

      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluates an expression inside the Antigravity window renderer.
   * @param {string} expression 
   * @param {boolean} awaitPromise 
   * @param {number} timeoutMs
   * @returns {Promise<any>} Evaluated value
   */
  async evaluate(expression, awaitPromise = true, timeoutMs = 8000) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true
      }, timeoutMs);
      return result?.result?.value;
    }

    if (this.hasBootTransport()) {
      const id = `ev_${this.bootEvalId++}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.bootEvalPending.has(id)) {
            this.bootEvalPending.delete(id);
            reject(new Error(`Bootloader eval timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);

        this.bootEvalPending.set(id, { resolve, reject, timer });
        const sent = this.sendBootEvent('eval', { id, expr: expression, awaitPromise });
        if (!sent) {
          this.bootEvalPending.delete(id);
          clearTimeout(timer);
          reject(new Error('No active bootloader SSE client'));
        }
      });
    }

    await this.connect();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true
      }, timeoutMs);
      return result?.result?.value;
    }

    throw new Error('No active Antigravity window bridge (neither Bootloader nor CDP)');
  }

  /**
   * Soft reloads the Antigravity renderer window.
   */
  async reloadWindow() {
    logger.info('cdp-bridge', 'Triggering Antigravity window reload...');
    if (this.hasBootTransport() && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
      return this.sendBootEvent('reload', { ts: Date.now() });
    }
    try {
      await this.evaluate('window.location.reload()', false, 3000);
      return true;
    } catch {
      // In case evaluation fails due to immediate navigation, send Page.reload
      try {
        await this.send('Page.reload', { ignoreCache: true }, 3000);
        return true;
      } catch (e) {
        logger.error('cdp-bridge', 'Error during reload', e);
        return false;
      }
    }
  }
}
