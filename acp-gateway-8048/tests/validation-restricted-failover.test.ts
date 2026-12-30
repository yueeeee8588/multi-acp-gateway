import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountRecord } from '../src/types';

const priorDb = process.env.AGY_DB_PATH;
process.env.AGY_DB_PATH = ':memory:';
const { store } = await import('../src/db/store').finally(() => {
  if (priorDb === undefined) delete process.env.AGY_DB_PATH; else process.env.AGY_DB_PATH = priorDb;
});
const mainDb = store.db.query<{ name: string; file: string }, []>('PRAGMA database_list').all().find(row => row.name === 'main');
if (!mainDb || mainDb.file !== '') throw new Error('Refusing to run: gateway store is not an in-memory database');
const { classifyUpstreamError, classifyVerifiedUpstreamError } = await import('../src/acp/worker');
const { selectPriorityCliLogError, mapTuiFailureToWorkerError, collectVerifiedTuiError } = await import('../src/tui/worker');
const { createUsageReader, classifyUsageRestrictionText } = await import('../src/accounts/quota');
const { AccountManager, __setUsageReaderForTest, __setTierDetectFetcher, writeIsolatedAgyOAuthToken } = await import('../src/accounts/manager');
const { DEFAULT_CONFIG, invalidateConfigCache } = await import('../src/config/settings');
const { WorkerError } = await import('../src/engine/errors');
const { createGeminiHandler, setModelsFetcherForTest, resetModelCatalogCacheForTest } = await import('../src/gemini/handler');
const { createOpenAiHandler } = await import('../src/openai/handler');
const { createAnthropicHandler } = await import('../src/anthropic/handler');

const ids: string[] = [];
let root: string;
let savedData: string | undefined;
let savedLegacy: string | undefined;
let configBefore: { value_json: string; updated_at: number } | null;
const verification = 'Failed to retrieve user quota summary: PERMISSION_DENIED (code 403): Verify your account to continue.';
const modelError = 'model gemini-4-hydrogen-low is not recognized as a known model or custom model in settings';
const url = 'https://example.test/verify';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agy-restriction-'));
  savedData = process.env.AGY_8048_DATA_DIR;
  savedLegacy = process.env.AGY_LEGACY_DIRECT_QUOTA;
  process.env.AGY_8048_DATA_DIR = root;
  delete process.env.AGY_LEGACY_DIRECT_QUOTA;
  configBefore = store.db.query<{ value_json: string; updated_at: number }, []>("SELECT value_json, updated_at FROM config_kv WHERE key = 'gateway_config'").get();
});
afterEach(() => {
  mock.restore();
  __setUsageReaderForTest(undefined);
  __setTierDetectFetcher(fetch);
  setModelsFetcherForTest(null);
  resetModelCatalogCacheForTest();
  if (configBefore) {
    store.db.query("INSERT OR REPLACE INTO config_kv (key, value_json, updated_at) VALUES ('gateway_config', ?, ?)").run(configBefore.value_json, configBefore.updated_at);
  } else {
    store.db.query("DELETE FROM config_kv WHERE key = 'gateway_config'").run();
  }
  invalidateConfigCache();
  for (const id of ids.splice(0)) {
    store.deleteOperationCooldown(id, 'usage_error');
    store.deleteOperationCooldown(id, 'usage_timeout');
    store.deleteCooldown(id, '*', 'global');
    store.deleteAccount(id);
  }
  if (savedData === undefined) delete process.env.AGY_8048_DATA_DIR; else process.env.AGY_8048_DATA_DIR = savedData;
  if (savedLegacy === undefined) delete process.env.AGY_LEGACY_DIRECT_QUOTA; else process.env.AGY_LEGACY_DIRECT_QUOTA = savedLegacy;
  rmSync(root, { recursive: true, force: true });
});

function account(manager: InstanceType<typeof AccountManager>, status: 'ready' | 'restricted' = 'ready', email = '') {
  const id = 'vr-' + crypto.randomUUID();
  ids.push(id);
  const item = manager.createAccount({ id, label: id, email, status, homeDir: join(root, id), proxyUrl: '' });
  writeIsolatedAgyOAuthToken(item.homeDir, { accessToken: 'test-access', refreshToken: 'test-refresh', expiresIn: 3600 });
  return item;
}

test('account verification outranks quota while quota remains quota', () => {
  expect(classifyUpstreamError('HTTP 429 Too Many Requests; previous HTTP 403')).toMatchObject({ code: 'QUOTA_EXHAUSTED', upstreamStatus: 429 });
  expect(classifyUpstreamError('PERMISSION_DENIED (code 403): User location is not supported for the API use.')?.code).not.toBe('RESTRICTED');
  expect(classifyUpstreamError(verification)).toMatchObject({ code: 'VALIDATION_REQUIRED', upstreamStatus: 403 });
  expect(classifyVerifiedUpstreamError(verification, 'tui_cli_log')).toMatchObject({ code: 'VALIDATION_REQUIRED', upstreamStatus: 403, accountImpact: 'account_restricted' });
  for (const text of ['429', 'quota exceeded', 'RESOURCE_EXHAUSTED']) {
    expect(classifyUpstreamError(text)).toMatchObject({ code: 'QUOTA_EXHAUSTED', upstreamStatus: 429 });
  }
});

test('priority CLI selection and verified mapping keep validation before model error', () => {
  const selected = selectPriorityCliLogError([verification, modelError]);
  expect(selected).toBe(verification);
  expect(mapTuiFailureToWorkerError({ verifiedError: { source: 'tui_cli_log', message: selected! } }).code).toBe('VALIDATION_REQUIRED');
  expect(mapTuiFailureToWorkerError({ verifiedError: { source: 'tui_cli_log', message: verification + ' ' + modelError } }).code).toBe('VALIDATION_REQUIRED');
  expect(mapTuiFailureToWorkerError({ verifiedError: { source: 'tui_cli_log', message: modelError } }).code).toBe('MODEL_SELECTION_FAILED');
  expect(selectPriorityCliLogError(['HTTP 403 permission_denied', 'HTTP 429 quota exceeded'])).toBe('HTTP 429 quota exceeded');
  expect(selectPriorityCliLogError([])).toBeUndefined();
});

test('CLI usage restriction is persisted including URL; ordinary timeout is not', async () => {
  const manager = new AccountManager();
  const restricted = account(manager);
  const timeout = account(manager);
  const reader = createUsageReader({
    detectVersion: () => '1.5.22', resolveBinary: () => 'agy', checkProxy: async () => ({ ok: true }),
    executor: async ({ env }) => env.HOME === restricted.homeDir
      ? { exitCode: 1, stdout: '', stderr: 'Verify your account to continue. validation_url: ' + url }
      : { exitCode: null, stdout: '', stderr: '', timedOut: true },
  });
  __setUsageReaderForTest(reader);
  expect(await manager.refreshAccountQuota(restricted.id)).toMatchObject({ status: 'restricted', statusReason: expect.stringContaining(url) });
  expect(await manager.refreshAccountQuota(timeout.id)).toMatchObject({ status: 'ready' });
  expect(classifyUsageRestrictionText('request timed out')).toBeNull();
});

test('import and desktop sync keep an existing restricted account restricted', async () => {
  const manager = new AccountManager();
  const acc = account(manager, 'restricted', 'restricted@example.test');
  manager.updateAccount(acc.id, { statusReason: 'verification still required' });
  __setTierDetectFetcher(Object.assign(async () => Response.json({}, { status: 503 }), { preconnect: () => {} }) as typeof fetch);
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) =>
    String(input).includes('oauth2.googleapis.com/token')
      ? Response.json({ access_token: 'renewed', expires_in: 3600 })
      : Response.json({ email: 'restricted@example.test' }), { preconnect: () => {} }));
  expect((await manager.importRefreshTokens('1//test-refresh-token-value')).updated).toBe(1);
  expect(store.getAccount(acc.id)).toMatchObject({ status: 'restricted', statusReason: 'verification still required' });
  expect(await manager.syncDesktopOAuthToken({ refreshToken: 'test-refresh', email: acc.email })).toMatchObject({ status: 'restricted' });
  expect(store.getAccount(acc.id)).toMatchObject({ status: 'restricted', statusReason: 'verification still required' });
});

test('three protocol handlers allow one verification or model switch, but not a quota switch', async () => {
  store.setConfigValue('gateway_config', { ...DEFAULT_CONFIG, accountFailover: false, maxAccountSwitches: 3 });
  invalidateConfigCache();
  setModelsFetcherForTest(async () => ['gemini-2.5-pro']);
  const endpoints = [
    ['gemini', 'http://localhost/v1beta/models/gemini-2.5-pro:generateContent', { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }],
    ['openai', 'http://localhost/v1/chat/completions', { model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hello' }] }],
    ['anthropic', 'http://localhost/v1/messages', { model: 'gemini-2.5-pro', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }],
  ] as const;
  for (const [protocol, address, body] of endpoints) {
    for (const [kind, failures, status, expectedPicks] of [
      ['validation', 1, 200, 2], ['validation', 2, 403, 2],
      ['quota', 1, 429, 1], ['model', 1, 200, 2], ['model', 2, 502, 2],
    ] as const) {
      const accounts = [1, 2, 3].map(n => ({ id: protocol + '-' + kind + '-' + n, label: String(n), status: 'ready', homeDir: root, proxyUrl: '' } as AccountRecord));
      let picks = 0;
      const affected: string[] = [];
      const deps = {
        scheduler: {
          selectAccount: ({ excludeAccountIds }: { excludeAccountIds: string[] }) => {
            const next = accounts.find(a => !excludeAccountIds.includes(a.id)) ?? null;
            if (next) picks++;
            return { account: next };
          },
          reportFailure: (failure: { accountId: string; accountImpact?: string }) => {
            if (failure.accountImpact === 'account_restricted') {
              affected.push(failure.accountId);
              const target = accounts.find(a => a.id === failure.accountId);
              if (target) target.status = 'restricted';
            }
            return undefined;
          },
        },
        workerPool: {
          acquire: async ({ account: selected }: { account: AccountRecord }) => ({
            id: 'worker-' + selected.id, accountId: selected.id, engine: 'acp' as const,
            generate: async () => {
              if (picks <= failures) {
                if (kind === 'validation') throw new WorkerError(verification, { code: 'VALIDATION_REQUIRED', upstreamStatus: 403, accountImpact: 'account_restricted' });
                if (kind === 'quota') throw new WorkerError('quota exceeded', { code: 'QUOTA_EXHAUSTED', upstreamStatus: 429, accountImpact: 'family_quota' });
                throw new WorkerError(modelError, { code: 'MODEL_SELECTION_FAILED', upstreamStatus: 502, accountImpact: 'none' });
              }
              return { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
            },
          }),
          release: () => {},
        },
      };
      const handler = protocol === 'gemini' ? createGeminiHandler(deps) : protocol === 'openai' ? createOpenAiHandler(deps) : createAnthropicHandler(deps);
      const req = new Request(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const response = await handler(req, new URL(address));
      expect(response?.status).toBe(status);
      expect(picks).toBe(expectedPicks);
      if (kind === 'validation') {
        expect(affected).toEqual(accounts.slice(0, failures).map(a => a.id));
        expect(accounts[0]!.status).toBe('restricted');
      }
    }
  }
});


test('priority CLI verification overrides a database error but a generic 403 does not', () => {
  const file = join(root, 'cli.log');
  const context = { watcher: { getLatestError: () => ({ message: modelError }) }, privateLogFile: file, logOffsetBeforeTurn: 0 } as never;
  writeFileSync(file, 'E1206 12:00:00.000 1 cli.cc:1] ' + verification + '\nE1206 12:00:01.000 1 cli.cc:2] HTTP 429 quota exceeded\n');
  expect(collectVerifiedTuiError(context)).toEqual({ source: 'tui_cli_log', message: verification });
  writeFileSync(file, 'E1206 12:00:00.000 1 cli.cc:1] HTTP 403 permission_denied\n');
  expect(collectVerifiedTuiError(context)).toEqual({ source: 'tui_db_error', message: modelError });
});

test('403 tier restriction is persisted by refresh token import and desktop sync', async () => {
  const manager = new AccountManager();
  const existing = account(manager, 'ready', 'blocked@example.test');
  __setTierDetectFetcher(Object.assign(async () => Response.json({ error: { message: 'VALIDATION_REQUIRED', validation_url: url } }, { status: 403 }), { preconnect: () => {} }) as typeof fetch);
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) =>
    String(input).includes('oauth2.googleapis.com/token')
      ? Response.json({ access_token: 'renewed', expires_in: 3600 })
      : Response.json({ email: 'blocked@example.test' }), { preconnect: () => {} }));
  expect((await manager.importRefreshTokens('1//test-refresh-token-value')).updated).toBe(1);
  expect(store.getAccount(existing.id)).toMatchObject({ status: 'restricted', statusReason: expect.stringContaining(url) });
  manager.updateAccount(existing.id, { status: 'ready' });
  expect(await manager.syncDesktopOAuthToken({ refreshToken: 'test-refresh', email: existing.email })).toMatchObject({ status: 'restricted' });
  expect(store.getAccount(existing.id)).toMatchObject({ status: 'restricted', statusReason: expect.stringContaining(url) });
});

test('late background restriction is persisted after foreground timeout', async () => {
  const manager = new AccountManager();
  const acc = account(manager);
  let finish!: (result: { status: 'ERROR'; error: string; restriction: { kind: 'validation_required'; message: string; validationUrl: string } }) => void;
  const background = new Promise<{ status: 'ERROR'; error: string; restriction: { kind: 'validation_required'; message: string; validationUrl: string } }>(resolve => { finish = resolve; });
  __setUsageReaderForTest({ readUsage: async () => ({ status: 'STILL_READING', backgroundCompletion: background }) });
  expect(await manager.refreshAccountQuota(acc.id)).toMatchObject({ status: 'ready' });
  finish({ status: 'ERROR', error: 'verification required', restriction: { kind: 'validation_required', message: 'verification required', validationUrl: url } });
  await background;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(store.getAccount(acc.id)).toMatchObject({ status: 'restricted', statusReason: expect.stringContaining(url) });
});


test('new imported and desktop accounts keep detected verification restrictions', async () => {
  const manager = new AccountManager();
  let email = 'new-import@example.test';
  __setTierDetectFetcher(Object.assign(async () => Response.json({ error: { message: 'VALIDATION_REQUIRED', validation_url: url } }, { status: 403 }), { preconnect: () => {} }) as typeof fetch);
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) =>
    String(input).includes('oauth2.googleapis.com/token')
      ? Response.json({ access_token: 'renewed', expires_in: 3600 })
      : Response.json({ email }), { preconnect: () => {} }));
  const result = await manager.importRefreshTokens('1//test-refresh-token-value');
  expect(result.imported).toBe(1);
  const importedId = result.results[0]!.id;
  ids.push(importedId);
  expect(store.getAccount(importedId)).toMatchObject({ status: 'restricted', statusReason: expect.stringContaining(url) });
  email = 'new-desktop@example.test';
  const synced = await manager.syncDesktopOAuthToken({ refreshToken: 'test-refresh', email });
  ids.push(synced.id);
  expect(synced.status).toBe('restricted');
  expect(store.getAccount(synced.id)).toMatchObject({ status: 'restricted', statusReason: expect.stringContaining(url) });
});


test('location errors are transport failures even when quota and 403 appear', () => {
  for (const location of ['User location is not supported', 'location is not supported', 'not available in your country', 'region not supported']) {
    expect(classifyUpstreamError('quota summary: PERMISSION_DENIED 403: ' + location)).toMatchObject({ code: 'TRANSPORT_ERROR', upstreamStatus: 502 });
  }
});

test('verified account error takes precedence over startup timeout, not external cancel', () => {
  const verifiedError = { source: 'tui_cli_log' as const, message: verification };
  expect(mapTuiFailureToWorkerError({ stage: 'boot', timedOut: true, verifiedError })).toMatchObject({ code: 'VALIDATION_REQUIRED', accountImpact: 'account_restricted' });
  expect(mapTuiFailureToWorkerError({ stage: 'boot', timedOut: true })).toMatchObject({ code: 'TIMEOUT' });
  expect(mapTuiFailureToWorkerError({ stage: 'boot', timedOut: true, cancelled: true, verifiedError })).toMatchObject({ code: 'CANCELLED' });
});

test('database validation error is not displaced by CLI authentication failure', () => {
  const file = join(root, 'cli-auth.log');
  writeFileSync(file, 'E1206 12:00:00.000 1 cli.cc:1] UNAUTHENTICATED\n');
  const context = { watcher: { getLatestError: () => ({ message: verification }) }, privateLogFile: file, logOffsetBeforeTurn: 0 } as never;
  expect(collectVerifiedTuiError(context)).toEqual({ source: 'tui_db_error', message: verification });
});

test('successful quota output with verification in stderr persists restriction', async () => {
  const manager = new AccountManager();
  const acc = account(manager);
  const reader = createUsageReader({
    detectVersion: () => '1.5.22', resolveBinary: () => 'agy', checkProxy: async () => ({ ok: true }),
    executor: async () => ({ exitCode: 0, stdout: 'Gemini Models\n5h: 45% remaining\nWeekly: 73% remaining', stderr: 'Verify your account to continue. validation_url: ' + url }),
  });
  __setUsageReaderForTest(reader);
  expect(await manager.refreshAccountQuota(acc.id)).toMatchObject({ status: 'restricted', statusReason: expect.stringContaining(url) });
});

test('late restriction does not overwrite a subsequent manual account update', async () => {
  const manager = new AccountManager();
  const acc = account(manager, 'restricted');
  let finish!: (result: { status: 'ERROR'; error: string }) => void;
  const background = new Promise<{ status: 'ERROR'; error: string }>(resolve => { finish = resolve; });
  __setUsageReaderForTest({ readUsage: async () => ({ status: 'STILL_READING', backgroundCompletion: background }) });
  await manager.refreshAccountQuota(acc.id);
  manager.updateAccount(acc.id, { status: 'ready', statusReason: 'manually recovered' });
  finish({ status: 'ERROR', error: 'VALIDATION_REQUIRED: Verify your account' });
  await background;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(store.getAccount(acc.id)).toMatchObject({ status: 'ready', statusReason: 'manually recovered' });
});

test('late restriction does not overwrite refreshed credentials', async () => {
  const manager = new AccountManager();
  const acc = account(manager);
  let finish!: (result: { status: 'ERROR'; error: string }) => void;
  const background = new Promise<{ status: 'ERROR'; error: string }>(resolve => { finish = resolve; });
  __setUsageReaderForTest({ readUsage: async () => ({ status: 'STILL_READING', backgroundCompletion: background }) });
  await manager.refreshAccountQuota(acc.id);
  writeIsolatedAgyOAuthToken(acc.homeDir, { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 });
  finish({ status: 'ERROR', error: 'VALIDATION_REQUIRED: Verify your account' });
  await background;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(store.getAccount(acc.id)?.status).toBe('ready');
});


test('successful late usage with restriction is not reused after credential change', async () => {
  const manager = new AccountManager();
  const acc = account(manager);
  const output = 'Gemini Models\n5h: 45% remaining\nWeekly: 73% remaining';
  let finish!: (out: { exitCode: number; stdout: string; stderr: string }) => void;
  let calls = 0;
  const reader = createUsageReader({
    foregroundWaitMs: 1, detectVersion: () => '1.5.22', resolveBinary: () => 'agy',
    checkProxy: async () => ({ ok: true }),
    executor: async () => {
      calls++;
      if (calls === 1) return new Promise(resolve => { finish = resolve; });
      return { exitCode: 0, stdout: output, stderr: '' };
    },
  });
  const request = { accountId: acc.id, homeDir: acc.homeDir, strictProxyBinding: false,
    credentials: { accessToken: 'old', refreshToken: 'old-refresh', expiresAt: null } };
  const first = await reader.readUsage(request);
  expect(first.status).toBe('STILL_READING');
  finish({ exitCode: 0, stdout: output, stderr: 'Verify your account. validation_url: ' + url });
  expect(await first.backgroundCompletion).toMatchObject({ status: 'ok', restriction: { kind: 'validation_required' } });
  const next = await reader.readUsage({ ...request, credentials: { accessToken: 'new', refreshToken: 'new-refresh', expiresAt: null } });
  expect(next.status).toBe('ok');
  expect(next.fromLateCache).not.toBe(true);
  expect(next.restriction).toBeUndefined();
  expect(calls).toBe(2);
});

test('database authentication failure does not mask CLI verification', () => {
  const file = join(root, 'cli-validation.log');
  writeFileSync(file, 'E1206 12:00:00.000 1 cli.cc:1] ' + verification + '\nE1206 12:00:01.000 1 cli.cc:2] UNAUTHENTICATED\n');
  const context = { watcher: { getLatestError: () => ({ message: 'UNAUTHENTICATED' }) }, privateLogFile: file, logOffsetBeforeTurn: 0 } as never;
  expect(collectVerifiedTuiError(context)).toEqual({ source: 'tui_cli_log', message: verification });
});

test('eligibility check failed with transport error classifies as TRANSPORT_ERROR without restricting account', () => {
  const eofNotice = '⚠ Eligibility Check\n⎿ Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": EOF';
  expect(classifyUpstreamError(eofNotice)).toEqual({ code: 'TRANSPORT_ERROR', upstreamStatus: 502 });
  expect(classifyVerifiedUpstreamError(eofNotice, 'tui_cli_log')).toMatchObject({
    code: 'TRANSPORT_ERROR',
    upstreamStatus: 502,
    category: 'upstream_transport',
    accountImpact: 'family_short',
  });

  for (const text of [
    'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels": context deadline exceeded',
    'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels": connection reset by peer',
    'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels": proxyconnect tcp: dial tcp 127.0.0.1:7893: connect: connection refused',
    'Eligibility check failed: http2 disabled: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": EOF',
    'Eligibility check failed: read tcp 127.0.0.1:50000->127.0.0.1:7893: wsarecv: An existing connection was forcibly closed by the remote host.',
    'Eligibility check failed: use of closed network connection',
    'Eligibility check failed: write tcp: broken pipe',
    'Eligibility check failed: net/http: TLS handshake timeout',
    'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": net/http: request canceled (Client.Timeout exceeded while awaiting headers)',
    'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": ETIMEDOUT',
    'Eligibility check failed: dial tcp 142.250.1.1:443: connect: network is unreachable',
  ]) {
    expect(classifyUpstreamError(text)).toEqual({ code: 'TRANSPORT_ERROR', upstreamStatus: 502 });
    expect(classifyVerifiedUpstreamError(text, 'tui_cli_log')?.accountImpact).toBe('family_short');
  }

  expect(
    classifyUpstreamError('Error: Eligibility check failed: Your current account is not eligible for Antigravity.'),
  ).toEqual({ code: 'RESTRICTED', upstreamStatus: 403 });
  expect(
    classifyUpstreamError('Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.'),
  ).toMatchObject({ code: 'VALIDATION_REQUIRED', upstreamStatus: 403 });
  expect(
    classifyVerifiedUpstreamError('Error: Eligibility check failed: Verify your account to continue. EOF', 'acp_error_frame'),
  ).toMatchObject({ code: 'VALIDATION_REQUIRED', upstreamStatus: 403, accountImpact: 'account_restricted' });
  expect(
    classifyVerifiedUpstreamError('Error: Eligibility check failed: account_disabled_refused: EOF', 'acp_error_frame'),
  ).toMatchObject({ code: 'ACCOUNT_DISABLED_REFUSED', upstreamStatus: 403, accountImpact: 'account_restricted' });
  expect(
    classifyUpstreamError('Error: Eligibility check failed: HTTP 429 Too Many Requests: EOF'),
  ).toMatchObject({ code: 'QUOTA_EXHAUSTED', upstreamStatus: 429 });
  expect(
    classifyUpstreamError('Error: Eligibility check failed: no detail provided'),
  ).toEqual({ code: 'RESTRICTED', upstreamStatus: 403 });

  for (const text of [
    'Error: Eligibility check failed: Your current account is not eligible for Antigravity. EOF',
    'Error: Eligibility check failed: account ineligible. EOF',
    'Error: Eligibility check failed: Account has been disabled due to tos_violation: EOF',
    'Error: Eligibility check failed: HTTP 403: connection reset by peer',
    'Eligibility check failed: PERMISSION_DENIED: connection reset by peer',
    'Eligibility check failed: #3501 upstream rejected: EOF',
    'Eligibility check failed: RESTRICTED: EOF',
  ]) {
    expect(classifyUpstreamError(text)).toEqual({ code: 'RESTRICTED', upstreamStatus: 403 });
    expect(classifyVerifiedUpstreamError(text, 'acp_error_frame')?.accountImpact).toBe('account_restricted');
  }

  expect(classifyUpstreamError('request canceled')).toBeNull();
});

test('eligibility check preserves 429 without EOF, Retry-After discrimination, Google signin link, and SendUserMessage EOF', () => {
  const sendUserMsgEof =
    'SendUserMessage failed: send failed; already reported to the user: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": EOF';
  expect(classifyUpstreamError(sendUserMsgEof)).toEqual({ code: 'TRANSPORT_ERROR', upstreamStatus: 502 });
  expect(classifyVerifiedUpstreamError(sendUserMsgEof, 'acp_error_frame')).toMatchObject({
    code: 'TRANSPORT_ERROR',
    upstreamStatus: 502,
    category: 'upstream_transport',
    accountImpact: 'family_short',
  });

  for (const plainEof of [
    'Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": EOF',
    'unexpected EOF',
  ]) {
    expect(classifyUpstreamError(plainEof)).toEqual({ code: 'TRANSPORT_ERROR', upstreamStatus: 502 });
  }

  for (const linkMsg of [
    'Eligibility check failed: open https://accounts.google.com/signin/continue EOF',
    '⚠ Eligibility Check\n⎿ Eligibility check failed: open https://accounts.google.com/signin/continue EOF',
  ]) {
    expect(classifyUpstreamError(linkMsg)).toMatchObject({ code: 'VALIDATION_REQUIRED', upstreamStatus: 403 });
    expect(classifyVerifiedUpstreamError(linkMsg, 'acp_cli_warning')).toMatchObject({
      code: 'VALIDATION_REQUIRED',
      upstreamStatus: 403,
      accountImpact: 'account_restricted',
    });
  }

  for (const rateLimited of [
    'Eligibility check failed: HTTP 429 Too Many Requests',
    'Error: Eligibility check failed: HTTP 429 Too Many Requests',
    'Error: Eligibility check failed: HTTP 429',
    'Error: Eligibility check failed: Too Many Requests',
    'Error: Eligibility check failed: HTTP 429 Too Many Requests; previous HTTP 403',
  ]) {
    expect(classifyUpstreamError(rateLimited)).toMatchObject({ code: 'QUOTA_EXHAUSTED', upstreamStatus: 429 });
    expect(classifyVerifiedUpstreamError(rateLimited, 'acp_error_frame')?.accountImpact).toBe('family_quota');
  }

  expect(
    classifyUpstreamError('Error: Eligibility check failed: HTTP 429; Retry-After: 30'),
  ).toMatchObject({ code: 'QUOTA_EXHAUSTED', upstreamStatus: 429, retryAfterMs: 30_000 });
  expect(
    classifyUpstreamError('Error: Eligibility check failed: HTTP 429 Too Many Requests; Retry-After: 403'),
  ).toMatchObject({ code: 'QUOTA_EXHAUSTED', upstreamStatus: 429, retryAfterMs: 403_000 });

  for (const stillRestricted of [
    'Error: Eligibility check failed: Retry-After: 429',
    'Error: Eligibility check failed: HTTP 403 Forbidden: Too Many Requests',
    'Error: Eligibility check failed: PERMISSION_DENIED: Too Many Requests',
    'Error: Eligibility check failed: Your current account is not eligible for Antigravity. HTTP 429',
    'Error: Eligibility check failed: account_disabled_refused: HTTP 429',
  ]) {
    expect(classifyUpstreamError(stillRestricted)?.upstreamStatus).toBe(403);
    expect(classifyVerifiedUpstreamError(stillRestricted, 'acp_error_frame')?.accountImpact).toBe('account_restricted');
  }
  expect(classifyUpstreamError('Error: Eligibility check failed: Retry-After: 429')).toEqual({
    code: 'RESTRICTED',
    upstreamStatus: 403,
  });
  expect(classifyUpstreamError('Error: Eligibility check failed: account_disabled_refused: HTTP 429')).toMatchObject({
    code: 'ACCOUNT_DISABLED_REFUSED',
    upstreamStatus: 403,
  });
});
