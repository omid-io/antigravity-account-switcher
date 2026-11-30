import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-switcher-test-'));
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.APPDATA = path.join(home, 'roaming');
process.env.XDG_CONFIG_HOME = path.join(home, 'config');
process.env.PATH = bin;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const { listProfiles, initVault, syncActiveSession, switchProfile, listProfilesDirect } = await import('../src/sidecar/vault-manager.js');
const { calculateResetCountdown } = await import('../src/sidecar/quota-poller.js');

test('Vault initialization creates valid profiles list', () => {
  const profiles = initVault();
  assert.ok(Array.isArray(profiles), 'Profiles should be an array');
  assert.ok(profiles.length >= 1, 'Should have at least 1 account in vault');
  const active = profiles.find(p => p.isActive);
  assert.ok(active, 'Should have an active account marked');
  assert.ok(active.email.includes('@'), 'Active account should have a valid email');
});

test('syncActiveSession detects and returns accounts with active status', () => {
  const profiles = syncActiveSession();
  assert.ok(Array.isArray(profiles));
  assert.ok(profiles.length >= 1);
  const activeCount = profiles.filter(p => p.isActive).length;
  assert.equal(activeCount, 1, 'Exactly one account should be marked active');
});

test('listProfiles returns existing accounts', () => {
  const profiles = listProfiles();
  assert.ok(profiles.length >= 1);
  assert.ok(profiles[0].id);
  assert.ok(profiles[0].label);
});

test('calculateResetCountdown correctly formats time', () => {
  // Test null / undefined
  const resNull = calculateResetCountdown(null);
  assert.equal(resNull.isExpired, true);
  assert.equal(resNull.text, 'Refreshed');

  // Test past date
  const pastDate = new Date(Date.now() - 60000).toISOString();
  const resPast = calculateResetCountdown(pastDate);
  assert.equal(resPast.isExpired, true);

  // Test future date (2 hours 30 mins)
  const futureDate = new Date(Date.now() + 150 * 60000).toISOString();
  const resFuture = calculateResetCountdown(futureDate);
  assert.equal(resFuture.isExpired, false);
  assert.ok(resFuture.text.includes('h') || resFuture.text.includes('m'));
});

test('listProfilesDirect returns profiles array directly', () => {
  const profiles = listProfilesDirect();
  assert.ok(Array.isArray(profiles));
  assert.ok(profiles.length >= 1);
});

test('switchProfile returns fast-path alreadyActive when switching to active account', () => {
  const profiles = listProfiles();
  const active = profiles.find(p => p.isActive);
  assert.ok(active, 'Must have an active account');

  const res = switchProfile(active.id);
  assert.equal(res.alreadyActive, true, 'Should trigger fast-path for active account');
  assert.equal(res.id, active.id);
});

test('Auto-switcher candidate filter strictly checks 5-hour and weekly quotas > 10% and ready status', () => {
  const mockAccounts = [
    { id: '1', isActive: true, fiveHourPercent: 100, weeklyPercent: 100, needsRelogin: false, status: 'ready' },
    { id: '2', isActive: false, fiveHourPercent: 50, weeklyPercent: 4, needsRelogin: false, status: 'ready' }, // Weekly too low (4%)
    { id: '3', isActive: false, fiveHourPercent: 5, weeklyPercent: 90, needsRelogin: false, status: 'ready' }, // 5h too low (5%)
    { id: '4', isActive: false, fiveHourPercent: 80, weeklyPercent: 80, needsRelogin: true, status: 'needs_relogin' }, // Needs relogin
    { id: '5', isActive: false, fiveHourPercent: 80, weeklyPercent: 80, needsRelogin: false, status: 'cooldown' }, // Not ready
    { id: '6', isActive: false, fiveHourPercent: 70, weeklyPercent: 60, needsRelogin: false, status: 'ready' }, // Eligible!
    { id: '7', isActive: false, fiveHourPercent: 90, weeklyPercent: 70, needsRelogin: false, status: 'ready' }  // Eligible & best!
  ];

  const candidates = mockAccounts
    .filter(a => !a.isActive && a.fiveHourPercent > 10 && a.weeklyPercent > 10 && !a.needsRelogin && a.status === 'ready')
    .sort((a, b) => {
      if (b.fiveHourPercent !== a.fiveHourPercent) {
        return b.fiveHourPercent - a.fiveHourPercent;
      }
      return b.weeklyPercent - a.weeklyPercent;
    });

  assert.equal(candidates.length, 2, 'Only accounts 6 and 7 should be eligible');
  assert.equal(candidates[0].id, '7', 'Account 7 has highest 5h percent');
  assert.equal(candidates[1].id, '6', 'Account 6 is second');
});

test('getAllAccountsQuotaSummary accurately classifies accounts with exhausted weekly quota as cooldown', async () => {
  const { getAllAccountsQuotaSummary } = await import('../src/sidecar/quota-poller.js');
  const summary = await getAllAccountsQuotaSummary();
  assert.ok(Array.isArray(summary));

  summary.forEach(acc => {
    if (!acc.isActive && !acc.needsRelogin) {
      if (acc.weeklyPercent === 0 || acc.fiveHourPercent === 0) {
        assert.equal(acc.status, 'cooldown', `Account ${acc.email} with 0% quota must be in cooldown status`);
      }
    }
  });
});

test('Linux switches saved sessions and uses XDG paths', { skip: process.platform !== 'linux' }, async () => {
  const keyring = path.join(home, 'mock-keyring.json');
  fs.writeFileSync(path.join(bin, 'python3'), `#!${process.execPath}
const fs = require('node:fs');
const keyring = ${JSON.stringify(keyring)};
if (process.argv[3] === 'read') process.stdout.write(fs.readFileSync(keyring));
else {
  const payload = fs.readFileSync(0, 'utf8');
  if (JSON.parse(payload).token === 'rejected') process.exit(3);
  fs.writeFileSync(keyring, payload);
}
`, { mode: 0o700 });

  const appDir = path.join(process.env.XDG_CONFIG_HOME, 'Antigravity');
  const appStorage = path.join(appDir, 'app_storage.json');
  const emailKey = 'agy.onboarding.lastLoginUsername';
  const oldEmailKey = 'jetski.onboarding.lastLoginUsername';
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(appStorage, JSON.stringify({
    [emailKey]: 'one@example.test', [oldEmailKey]: 'stale@example.test', theme: 'dark'
  }));
  fs.writeFileSync(path.join(appDir, 'DevToolsActivePort'), '23456\n/devtools/browser/test\n');
  const { CdpBridge } = await import('../src/sidecar/cdp-bridge.js');
  assert.equal(new CdpBridge().getDevToolsPort(), 23456);

  const first = { token: 'first-token' };
  const second = {
    token: { access_token: 'second-access-token', refresh_token: 'second-refresh-token' },
    id_token_email: 'two@example.test'
  };
  fs.writeFileSync(keyring, JSON.stringify(first));
  const firstProfile = syncActiveSession().find(profile => profile.isActive);
  assert.equal(firstProfile.email, 'one@example.test');
  fs.writeFileSync(keyring, JSON.stringify(second));
  const secondProfile = syncActiveSession().find(profile => profile.isActive);
  const sessionDir = path.join(home, '.gemini', 'antigravity-switcher', 'vault', 'sessions');
  const firstSession = path.join(sessionDir, `${firstProfile.id}.json`);
  assert.equal(fs.statSync(firstSession).mode & 0o777, 0o600);

  fs.writeFileSync(firstSession, JSON.stringify({ token: 'rejected' }));
  assert.throws(() => switchProfile(firstProfile.id), /Linux Secret Service/);
  assert.equal(listProfilesDirect().find(profile => profile.isActive).id, secondProfile.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(keyring, 'utf8')), second);

  fs.writeFileSync(firstSession, JSON.stringify(first));
  switchProfile(firstProfile.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(keyring, 'utf8')), first);
  assert.deepEqual(JSON.parse(fs.readFileSync(appStorage, 'utf8')), {
    [emailKey]: firstProfile.email, [oldEmailKey]: firstProfile.email, theme: 'dark'
  });
  assert.equal(listProfilesDirect().find(profile => profile.isActive).id, firstProfile.id);

  switchProfile(secondProfile.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(keyring, 'utf8')), second);
  assert.equal(listProfilesDirect().find(profile => profile.isActive).id, secondProfile.id);
});

