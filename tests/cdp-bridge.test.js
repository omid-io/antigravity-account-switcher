import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { CdpBridge, getRendererOrigin, panelInitExpression } from '../src/sidecar/cdp-bridge.js';

test('panel initialization supplies credentials only to the selected local renderer', () => {
  const origin = getRendererOrigin('https://127.0.0.1:49152/workspace');
  assert.equal(origin, 'https://127.0.0.1:49152');
  assert.equal(getRendererOrigin('https://127.0.0.1.example.test/'), null);
  assert.equal(getRendererOrigin('https://example.test/?next=127.0.0.1'), null);
  const calls = [];
  const window = {
    location: { origin: 'https://example.test' },
    __AGY_SWITCHER__: { init: (...args) => calls.push(args) }
  };
  const expression = panelInitExpression('css', 'test-token', origin);
  vm.runInNewContext(expression, { window });
  assert.equal(calls.length, 0);
  window.location.origin = origin;
  vm.runInNewContext(expression, { window });
  assert.deepEqual(calls, [['css', 'test-token']]);
});

test('logout waits for the Antigravity response and uses the renderer session token', async () => {
  const cdp = new CdpBridge();
  const window = { localStorage: { getItem: () => 'stored-session' } };
  let status = 200;
  let request;

  cdp.evaluate = (expression, awaitPromise) => {
    assert.equal(awaitPromise, true);
    return vm.runInNewContext(expression, {
      window,
      AbortSignal,
      fetch: async (url, options) => {
        request = { url, options };
        return new Response(null, { status });
      }
    });
  };

  await cdp.requestLogout();
  assert.equal(request.url, '/exa.language_server_pb.LanguageServerService/AuthLogout');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers['x-codeium-csrf-token'], 'stored-session');

  window.__APP_CONFIG__ = { csrfToken: 'configured-session' };
  status = 403;
  await assert.rejects(cdp.requestLogout(), /HTTP 403/);
  assert.equal(request.options.headers['x-codeium-csrf-token'], 'configured-session');

  delete window.__APP_CONFIG__;
  window.localStorage.getItem = () => null;
  request = null;
  await assert.rejects(cdp.requestLogout(), /session token is unavailable/);
  assert.equal(request, null);
});
