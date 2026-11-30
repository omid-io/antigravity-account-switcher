import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-api-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const {
  API_HOST, API_PORT, authorizeApiRequest, createApiToken, publishApiToken, readApiToken
} = await import('../src/sidecar/api-auth.js');

test('the local sidecar token rotates and is private on POSIX', () => {
  assert.equal(readApiToken(), null);
  const first = createApiToken();
  const second = createApiToken();
  assert.notEqual(first, second);
  publishApiToken(first);
  assert.equal(readApiToken(), first);
  publishApiToken(second);
  assert.equal(readApiToken(), second);
  if (process.platform !== 'win32') {
    const tokenPath = path.join(home, '.gemini', 'antigravity-switcher', 'vault', 'api-token');
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
    fs.chmodSync(tokenPath, 0o644);
    assert.throws(readApiToken, /unsafe/);
  }
});

test('the API rejects unauthenticated requests and only admits the panel origin and authenticated CLI', async t => {
  const token = createApiToken();
  const origin = 'https://127.0.0.1:48123';
  const host = `${API_HOST}:${API_PORT}`;
  let handled = 0;
  const server = http.createServer((req, res) => {
    if (authorizeApiRequest(req, res, token, origin)) {
      handled++;
      res.end('fixture response');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, API_HOST, resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  function call(method, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: API_HOST, port: server.address().port, method, headers: { host, ...headers }
      }, res => {
        res.resume();
        res.on('end', () => resolve(res));
      });
      req.on('error', reject);
      req.end();
    });
  }

  assert.equal((await call('GET')).statusCode, 401);
  assert.equal((await call('POST', { origin })).statusCode, 401);
  assert.equal((await call('GET', { authorization: `Bearer ${createApiToken()}` })).statusCode, 401);
  const authorization = `Bearer ${token}`;
  const foreign = await call('POST', { origin: 'https://example.test', authorization });
  assert.equal(foreign.statusCode, 403);
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);
  assert.equal((await call('GET', { host: 'example.test', authorization })).statusCode, 403);

  const preflight = await call('OPTIONS', { origin });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], origin);
  assert.match(preflight.headers['access-control-allow-headers'], /Authorization/);
  assert.equal(handled, 0);

  const fromPanel = await call('POST', { origin, authorization });
  assert.equal(fromPanel.statusCode, 200);
  assert.equal(fromPanel.headers['access-control-allow-origin'], origin);
  assert.equal(fromPanel.headers['cache-control'], 'no-store');
  const fromCli = await call('GET', { authorization });
  assert.equal(fromCli.statusCode, 200);
  assert.equal(fromCli.headers['access-control-allow-origin'], undefined);
  assert.equal(handled, 2);
});
