import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import childProcess from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AccountStatus } from '../src/types';

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

// Protect the live database even if the invoking shell has AGY_DB_PATH set.
const priorDbPath = process.env.AGY_DB_PATH;
process.env.AGY_DB_PATH = ':memory:';
const gateway = await import('../src/db/store').finally(() => setEnv('AGY_DB_PATH', priorDbPath));
const { GatewayStore, store } = gateway;
const { AccountManager, GOOGLE_TOKEN_URL, writeIsolatedAgyOAuthToken, __setAcpProbeDepsForTest } =
  await import('../src/accounts/manager');
const { __setTcpConnectProbeForTest } = await import('../src/accounts/exit-probe');
const { buildIsolatedAgyEnv } = await import('../src/acp/env');
const { isAuthRecoveryPollingEnabled } = await import('../src/server');
const { createUsageReader, parseUsageOutput, probeAgyVersionForQuota, clearQuotaVersionCacheForTest, isSemverGte } =
  await import('../src/accounts/quota');

const ids: string[] = [];
let fixture: string;
let savedEnv: Record<string, string | undefined>;
const envKeys = [
  'AGY_8048_DATA_DIR', 'AGY_LEGACY_DIRECT_QUOTA', 'AGY_ENABLE_AUTH_RECOVERY_POLLING', 'GEMINI_CLI_HOME', 'AGY_DIR',
  'gemini_cli_home', 'agy_dir',
];
const legacyOutput = 'Gemini Models\n5h: 45% remaining\nWeekly: 73% remaining';
const success = { exitCode: 0, stdout: legacyOutput, stderr: '' };
const exit = { exitIp: '192.0.2.1', exitCountry: 'TEST', probeOk: true };

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'agy-offline-'));
  savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.AGY_8048_DATA_DIR = fixture;
  delete process.env.AGY_LEGACY_DIRECT_QUOTA;
});

afterEach(() => {
  mock.restore();
  __setAcpProbeDepsForTest({});
  __setTcpConnectProbeForTest(null);
  clearQuotaVersionCacheForTest();
  for (const id of ids.splice(0)) {
    store.deleteOperationCooldown(id, 'probe_error');
    store.deleteCooldown(id, '*', 'global');
    store.deleteAccount(id);
  }
  for (const [key, value] of Object.entries(savedEnv)) setEnv(key, value);
  rmSync(fixture, { recursive: true, force: true });
});

function createAccount(manager: InstanceType<typeof AccountManager>, status: AccountStatus, email?: string) {
  const id = 'offline-' + crypto.randomUUID();
  ids.push(id);
  const acc = manager.createAccount({
    id, label: email || id, email, status, proxyUrl: 'http://127.0.0.1:8123',
    homeDir: join(fixture, id),
  });
  writeIsolatedAgyOAuthToken(acc.homeDir, { accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresIn: 0 });
  return acc;
}

function request(accountId = 'quota-account') {
  return {
    accountId,
    homeDir: join(fixture, accountId),
    strictProxyBinding: false,
    credentials: { accessToken: 'offline', refreshToken: 'offline-renew', expiresAt: null },
  };
}

function stubFetch(renew: () => Response) {
  const fetcher = spyOn(globalThis, 'fetch');
  fetcher.mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    expect(String(input)).toBe(GOOGLE_TOKEN_URL);
    return renew();
  }, { preconnect: () => {} }));
  return fetcher;
}

test('disabled account makes no OAuth, proxy or exit requests by default', async () => {
  const manager = new AccountManager();
  const acc = createAccount(manager, 'disabled');
  const fetcher = stubFetch(() => Response.json({ access_token: 'renewed' }));
  const checkProxy = mock(async () => ({ ok: true }));
  const probeExit = mock(async () => exit);
  __setTcpConnectProbeForTest(checkProxy);
  __setAcpProbeDepsForTest({ probeExit });

  const persisted = store.getAccount(acc.id)!;
  expect((await manager.checkAllOAuthTokens()).details.find(item => item.id === acc.id)).toBeUndefined();
  expect(await manager.refreshAccount(acc.id)).toEqual(persisted);
  expect(store.getAccount(acc.id)).toEqual(persisted);
  await manager.syncMissingAccountEmails();
  expect(fetcher).not.toHaveBeenCalled();
  expect(checkProxy).not.toHaveBeenCalled();
  expect(probeExit).not.toHaveBeenCalled();

  expect((await manager.checkAllOAuthTokens({ includeDisabled: true })).details)
    .toContainEqual({ id: acc.id, email: '', status: 'disabled', result: 'valid' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('manual OAuth refresh never starts ACP and preserves restricted status and reason', async () => {
  const manager = new AccountManager();
  const ready = createAccount(manager, 'auth_required', 'ready@example.test');
  const restricted = createAccount(manager, 'restricted', 'restricted@example.test');
  manager.updateAccount(restricted.id, { statusReason: 'Previously restricted upstream' });
  store.upsertCooldown({
    accountId: ready.id, family: '*', scopeType: 'global', untilMs: Date.now() + 60_000,
    reason: 'legacy', consecutiveFailures: 1, lastError: '',
  });
  const fetcher = stubFetch(() => Response.json({ access_token: 'renewed' }));
  const createConnection = mock((): never => { throw new Error('unexpected ACP probe'); });
  __setAcpProbeDepsForTest({ probeExit: async () => exit, createConnection });
  __setTcpConnectProbeForTest(async () => ({ ok: true }));

  expect(await manager.refreshAccount(ready.id)).toMatchObject({ status: 'ready', statusReason: '' });
  expect(store.listCooldowns().some(x => x.accountId === ready.id)).toBe(false);
  expect(await manager.refreshAccount(restricted.id)).toMatchObject({
    status: 'restricted', statusReason: 'Previously restricted upstream',
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(createConnection).not.toHaveBeenCalled();
});

test('transient OAuth renewal persists backoff and leaves the account unchanged', async () => {
  const manager = new AccountManager();
  const acc = createAccount(manager, 'ready', 'transient@example.test');
  const fetcher = stubFetch(() => Response.json({}, { status: 503 }));
  __setAcpProbeDepsForTest({ probeExit: async () => exit });
  __setTcpConnectProbeForTest(async () => ({ ok: true }));
  const startedAt = Date.now();
  const persisted = store.getAccount(acc.id)!;

  expect(await manager.refreshAccount(acc.id)).toEqual(persisted);
  expect(store.getAccount(acc.id)).toEqual(persisted);
  expect(store.getOperationCooldown(acc.id, 'probe_error')).toMatchObject({
    reason: expect.stringContaining('OAUTH_REFRESH_TRANSIENT'),
    untilMs: expect.any(Number),
  });
  expect(store.getOperationCooldown(acc.id, 'probe_error')!.untilMs).toBeGreaterThanOrEqual(startedAt + 60_000);
  expect((await new AccountManager().checkAllOAuthTokens()).details.find(x => x.id === acc.id)).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('background auth recovery requires the exact opt-in', () => {
  delete process.env.AGY_ENABLE_AUTH_RECOVERY_POLLING;
  expect(isAuthRecoveryPollingEnabled()).toBe(false);
  expect(isAuthRecoveryPollingEnabled({ AGY_ENABLE_AUTH_RECOVERY_POLLING: 'true' })).toBe(true);
  expect(isAuthRecoveryPollingEnabled({ AGY_ENABLE_AUTH_RECOVERY_POLLING: 'TRUE' })).toBe(false);
});

test('opening an old SQLite file adds an independent, idempotent cooldown table', () => {
  const filename = join(fixture, 'legacy.db');
  const old = new Database(filename, { create: true });
  try {
    old.exec("CREATE TABLE cooldowns (account_id TEXT, family TEXT, scope_type TEXT, reason TEXT, until_ms INTEGER, consecutive_failures INTEGER, last_error TEXT, PRIMARY KEY (account_id, family, scope_type)); INSERT INTO cooldowns VALUES ('legacy', '*', 'global', 'keep', 1000, 1, '')");
  } finally {
    old.close();
  }

  const first = new GatewayStore(filename);
  try {
    first.setOperationCooldown('legacy', 'probe_error', 12, 'first', 0);
    first.setOperationCooldown('legacy', 'probe_error', 20, 'updated', 1);
  } finally {
    first.close();
  }
  const reopened = new GatewayStore(filename);
  try {
    expect(reopened.listOperationCooldowns('probe_error', 10)).toEqual([
      { accountId: 'legacy', kind: 'probe_error', untilMs: 20, reason: 'updated', updatedAt: 1 },
    ]);
    expect(reopened.listOperationCooldowns('usage_error', 10)).toEqual([]);
    expect(reopened.pruneExpiredOperationCooldowns(20)).toBe(1);
    expect(reopened.getOperationCooldown('legacy', 'probe_error', 20)).toBeNull();
    expect(reopened.deleteOperationCooldown('legacy', 'probe_error')).toBe(false);
    expect(reopened.listCooldowns(20)).toMatchObject([{ accountId: 'legacy', reason: 'keep' }]);
  } finally {
    reopened.close();
  }
});

test('timeout and execution-error cooldowns survive reader and SQLite reopen', async () => {
  const filename = join(fixture, 'quota.db');
  let time = 1000;
  const options = { now: () => time, resolveBinary: () => 'agy', detectVersion: () => null };
  const first = new GatewayStore(filename);
  try {
    const reader = createUsageReader({
      ...options, cooldownStore: first,
      executor: async ({ env }) => env.HOME.endsWith('timeout')
        ? { exitCode: null, stdout: '', stderr: '', timedOut: true }
        : { exitCode: 2, stdout: '', stderr: 'usage failed' },
    });
    expect((await reader.readUsage(request('timeout'))).status).toBe('ERROR');
    expect((await reader.readUsage(request('error'))).status).toBe('ERROR');
    expect(first.getOperationCooldown('timeout', 'usage_timeout', time)?.untilMs).toBe(61_000);
    expect(first.getOperationCooldown('error', 'usage_error', time)?.untilMs).toBe(31_000);
    // When both kinds exist for one account, the longer one wins.
    first.setOperationCooldown('timeout', 'usage_error', 31_000, 'shorter', time);
  } finally {
    first.close();
  }
  const reopened = new GatewayStore(filename);
  try {
    const executor = mock(async () => success);
    const reader = createUsageReader({ ...options, cooldownStore: reopened, executor });
    expect((await reader.readUsage(request('timeout'))).status).toBe('COOLDOWN');
    expect((await reader.readUsage(request('error'))).status).toBe('COOLDOWN');
    expect(executor).not.toHaveBeenCalled();
    time = 31_000;
    expect((await reader.readUsage(request('error'))).status).toBe('ok');
    expect((await reader.readUsage(request('timeout'))).status).toBe('COOLDOWN');
    time = 61_000;
    expect((await reader.readUsage(request('timeout'))).status).toBe('ok');
    expect(executor).toHaveBeenCalledTimes(2);
    expect(reopened.pruneExpiredOperationCooldowns(time)).toBe(0);
  } finally {
    reopened.close();
  }
});

test('DUE_FOR_RENEWAL does not create a cooldown or prevent an immediate retry', async () => {
  const db = new GatewayStore(':memory:');
  try {
    const executor = mock(async () => success);
    const req = request();
    const reader = createUsageReader({ cooldownStore: db, executor, resolveBinary: () => 'agy', detectVersion: () => null });
    expect((await reader.readUsage({ ...req, credentials: { ...req.credentials, expiresAt: 0 } })).status)
      .toBe('DUE_FOR_RENEWAL');
    expect(executor).not.toHaveBeenCalled();
    expect(db.listOperationCooldowns()).toEqual([]);
    expect((await reader.readUsage(req)).status).toBe('ok');
    expect(executor).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

test.each([
  ['1.5.22', ['usage', '--output-format', 'json']],
  ['1.6.0', ['usage', '--output-format', 'json']],
  ['1.5.20', ['-p', '/usage']],
  ['1.5.22-rc.1', ['-p', '/usage']],
  [null, ['-p', '/usage']],
] as const)('version %s selects only the supported command arguments', async (version, args) => {
  const executor = mock(async (opts: { args: string[] }) => {
    expect(opts.args).toEqual([...args]);
    return success;
  });
  const reader = createUsageReader({ executor, resolveBinary: () => 'agy', detectVersion: () => version });
  expect((await reader.readUsage(request(crypto.randomUUID()))).status).toBe('ok');
  expect(executor).toHaveBeenCalledTimes(1);
});

test('semver compares prerelease identifiers numerically and ignores build metadata', () => {
  expect(isSemverGte('1.5.22-rc.1', '1.5.22')).toBe(false);
  expect(isSemverGte('1.5.22-rc.10', '1.5.22-rc.2')).toBe(true);
  expect(isSemverGte('v1.5.22+local', '1.5.22')).toBe(true);
  expect(isSemverGte('1.5.22-rc.01', '1.5.22')).toBe(false);
});

test('version probe caches a resolved file fingerprint and refreshes it after replacement', () => {
  const bin = join(fixture, 'agy-fake');
  writeFileSync(bin, 'original');
  const execute = spyOn(childProcess, 'execFileSync').mockReturnValue('agy 1.5.22\n');
  expect(probeAgyVersionForQuota(bin)).toBe('1.5.22');
  expect(probeAgyVersionForQuota(bin)).toBe('1.5.22');
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledWith(realpathSync(bin), ['--version'], expect.objectContaining({ timeout: 3000, windowsHide: true }));
  writeFileSync(bin, 'different size');
  execute.mockReturnValue('agy 1.6.0\n');
  expect(probeAgyVersionForQuota(bin)).toBe('1.6.0');
  clearQuotaVersionCacheForTest();
  expect(probeAgyVersionForQuota(bin)).toBe('1.6.0');
  expect(execute).toHaveBeenCalledTimes(3);
});

test('usage parser accepts legacy text and JSON envelopes, maps and arrays', () => {
  const resetTime = '2030-01-01T00:00:00Z';
  const model = { modelId: 'claude-sonnet-4', remainingPercentage: 45, resetTime };
  for (const output of [
    JSON.stringify({ response: legacyOutput }),
    JSON.stringify({ result: { models: { 'gemini-flash': { quotaInfo: { remainingFraction: 0.45 } } } } }),
    JSON.stringify({ response: { models: [{ modelId: 'gemini-flash', remainingFraction: 0.45 }] } }),
    JSON.stringify({ quotas: [{ pool: 'gemini_flash', remainingPercentage: 45 }] }),
    JSON.stringify({ buckets: [{ id: 'gemini-5h', remainingFraction: 0.45, resetTime }] }),
    legacyOutput,
  ]) {
    expect(parseUsageOutput(output).pools.gemini_flash?.percentage).toBe(45);
  }
  expect(parseUsageOutput(JSON.stringify([model])).pools.third_party?.models[0]).toMatchObject({
    id: model.modelId, percentage: 45, resetTime,
  });
  expect(() => parseUsageOutput(JSON.stringify({ result: { error: 'real server reason' } })))
    .toThrow('real server reason');
});

test.each([
  [0, '   ', 'stderr: missing credentials'],
  [7, 'conflicting stdout', 'stderr: actual failure'],
  [0, 'unparseable stdout', 'stderr: parser context'],
] as const)('usage failure exposes stderr (exit %s)', async (exitCode, stdout, stderr) => {
  const reader = createUsageReader({
    resolveBinary: () => 'agy',
    detectVersion: () => '1.5.22',
    executor: async () => ({ exitCode, stdout, stderr }),
  });
  const response = await reader.readUsage(request(crypto.randomUUID()));
  expect(response.status).toBe('ERROR');
  expect(response.error).toContain(stderr);
  expect(response.error).toContain('agy usage');
  if (exitCode !== 0) expect(response.error).not.toContain(stdout);
});

test('isolated home removes inherited directory overrides and blocks browser launch', () => {
  process.env.GEMINI_CLI_HOME = 'inherited';
  process.env.agy_dir = 'inherited';
  const homeDir = join(fixture, 'home');
  const env = buildIsolatedAgyEnv({ homeDir, dataRoot: fixture });
  const shim = join(fixture, 'bin-shims');
  expect(env.HOME).toBe(homeDir);
  expect(env.USERPROFILE).toBe(homeDir);
  expect(env.XDG_CONFIG_HOME).toBe(join(homeDir, '.config'));
  expect(env.PATH.split(delimiter)[0]).toBe(shim);
  expect(Object.keys(env).map(key => key.toUpperCase())).not.toContain('GEMINI_CLI_HOME');
  expect(Object.keys(env).map(key => key.toUpperCase())).not.toContain('AGY_DIR');
  if (process.platform === 'win32') {
    expect(env.Path).toBe(env.PATH);
    expect(env.BROWSER).toBe(join(shim, 'open.cmd'));
    expect(readFileSync(env.BROWSER, 'utf8')).toBe('@echo off\r\nexit /b 1\r\n');
  } else {
    expect(env.BROWSER).toBe('/usr/bin/false');
  }
});
