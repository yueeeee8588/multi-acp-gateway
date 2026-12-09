import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AccountRecord, GeminiGenerateResponse } from '../src/types';

// Protect the live gateway DB even if AGY_DB_PATH is set in the shell.
const priorDbPath = process.env.AGY_DB_PATH;
process.env.AGY_DB_PATH = ':memory:';
const { store } = await import('../src/db/store').finally(() => {
  if (priorDbPath === undefined) delete process.env.AGY_DB_PATH;
  else process.env.AGY_DB_PATH = priorDbPath;
});
const { DEFAULT_CONFIG, invalidateConfigCache } = await import('../src/config/settings');
const { AccountScheduler } = await import('../src/accounts/scheduler');
const { WorkerError, formatCleanReasonText } = await import('../src/engine/errors');
const { classifyUpstreamError, classifyVerifiedUpstreamError } = await import('../src/acp/worker');
const {
  OpenAiStreamSerializer,
  convertGeminiToOpenAiResponse,
  extractOpenAiUsage,
} = await import('../src/openai/protocol');
const { createOpenAiHandler } = await import('../src/openai/handler');
const { createAnthropicHandler } = await import('../src/anthropic/handler');
const {
  createGeminiHandler,
  resetModelCatalogCacheForTest,
  setModelsFetcherForTest,
} = await import('../src/gemini/handler');

let configBefore: { value_json: string; updated_at: number } | null = null;
let tempRoot = '';
const createdAccountIds: string[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(`${tmpdir()}/agy-err-usage-`);
  configBefore = store.db
    .query<{ value_json: string; updated_at: number }, []>(
      "SELECT value_json, updated_at FROM config_kv WHERE key = 'gateway_config'"
    )
    .get();
  store.setConfigValue('gateway_config', {
    ...DEFAULT_CONFIG,
    apiKey: '',
    accountFailover: true,
    maxAccountSwitches: 3,
    maxQuotaAccountSwitches: 3,
  });
  invalidateConfigCache();
  setModelsFetcherForTest(async () => ['gemini-2.5-pro']);
});

afterEach(() => {
  setModelsFetcherForTest(null);
  resetModelCatalogCacheForTest();
  if (configBefore) {
    store.db
      .query("INSERT OR REPLACE INTO config_kv (key, value_json, updated_at) VALUES ('gateway_config', ?, ?)")
      .run(configBefore.value_json, configBefore.updated_at);
  } else {
    store.db.query("DELETE FROM config_kv WHERE key = 'gateway_config'").run();
  }
  invalidateConfigCache();
  for (const id of createdAccountIds.splice(0)) {
    store.deleteCooldown(id, '*', 'global');
    store.deleteAccount(id);
  }
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = '';
  }
});

function makeAccount(id: string): AccountRecord {
  return {
    id,
    label: id,
    email: `${id}@example.test`,
    status: 'ready',
    statusReason: '',
    homeDir: tempRoot,
    proxyUrl: '',
    tier: 'standard',
    source: 'manual',
    concurrencyLimit: 2,
    activeWorkers: 0,
    exitIp: '',
    exitCountry: '',
    quota: null,
    modelAccessRule: { mode: 'all', patterns: [] },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test('upstream error classifier covers content safety, quota/credits with reset duration, busy, #3501/ToS, and region', () => {
  const safetyMsg =
    'agent executor error: generating and executing: A response attempt was blocked by content safety filters: violates Generative AI Prohibited Use policy';
  expect(classifyUpstreamError(safetyMsg)).toEqual({
    code: 'CONTENT_FILTER',
    upstreamStatus: 400,
  });
  expect(classifyUpstreamError('Your request was blocked by filters')).toEqual({
    code: 'CONTENT_FILTER',
    upstreamStatus: 400,
  });
  expect(classifyVerifiedUpstreamError(safetyMsg, 'tui_cli_log')).toEqual({
    code: 'CONTENT_FILTER',
    upstreamStatus: 400,
    category: 'content_filter',
    accountImpact: 'none',
  });

  expect(classifyUpstreamError('⚠ Individual quota reached. Resets in 4h41m53s.')).toEqual({
    code: 'QUOTA_EXHAUSTED',
    upstreamStatus: 429,
    retryAfterMs: (4 * 3600 + 41 * 60 + 53) * 1000,
  });
  expect(classifyUpstreamError('Your quota will reset after 2h7m3.5s')).toEqual({
    code: 'QUOTA_EXHAUSTED',
    upstreamStatus: 429,
    retryAfterMs: Math.ceil(2 * 3600 + 7 * 60 + 3.5) * 1000,
  });
  expect(classifyUpstreamError('⚠ Your AI credits balance is too low to continue')).toEqual({
    code: 'QUOTA_EXHAUSTED',
    upstreamStatus: 429,
  });
  expect(classifyUpstreamError('HTTP 429 Too Many Requests; previous HTTP 403')).toEqual({
    code: 'QUOTA_EXHAUSTED',
    upstreamStatus: 429,
  });

  for (const busy of [
    '⚠ Our servers are experiencing high traffic right now',
    'Server is busy, please retry',
    'model overloaded',
    '{"status":503}',
    'MODEL_CAPACITY_EXHAUSTED',
    'RESOURCE_EXHAUSTED: no model capacity available',
  ]) {
    expect(classifyVerifiedUpstreamError(busy, 'acp_error_frame')).toMatchObject({
      code: 'CAPACITY_UNAVAILABLE',
      upstreamStatus: 503,
      category: 'upstream_capacity',
      accountImpact: 'family_short',
    });
  }

  for (const restricted of [
    'Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. (#3501). Please log out (/logout) and log back in (/login).',
    'PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.',
  ]) {
    expect(classifyVerifiedUpstreamError(restricted, 'tui_cli_log')).toMatchObject({
      code: 'RESTRICTED',
      upstreamStatus: 403,
      category: 'upstream_restricted',
      accountImpact: 'account_restricted',
    });
  }

  for (const regionMsg of [
    'PERMISSION_DENIED (code 403): User location is not supported for the API use.',
    'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
    'Antigravity is not currently available in your location.',
  ]) {
    const classified = classifyVerifiedUpstreamError(regionMsg, 'acp_error_frame');
    expect(classified?.code).not.toBe('RESTRICTED');
    expect(classified).toMatchObject({
      code: 'TRANSPORT_ERROR',
      upstreamStatus: 502,
      accountImpact: 'family_short',
    });
    const cleanText = formatCleanReasonText(
      new WorkerError(regionMsg, {
        ...classified!,
        source: 'acp_error_frame',
      })
    );
    expect(cleanText.toLowerCase()).toContain('proxy');
    expect(cleanText.toLowerCase()).toContain('region');
  }
});

test('three protocol handlers return 400 with x-should-retry: false on CONTENT_FILTER without switching accounts', async () => {
  const endpoints = [
    [
      'openai',
      'http://localhost/v1/chat/completions',
      { model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'blocked prompt' }] },
    ],
    [
      'anthropic',
      'http://localhost/v1/messages',
      { model: 'gemini-2.5-pro', max_tokens: 64, messages: [{ role: 'user', content: 'blocked prompt' }] },
    ],
    [
      'gemini',
      'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      { contents: [{ role: 'user', parts: [{ text: 'blocked prompt' }] }] },
    ],
  ] as const;

  for (const stream of [false, true]) {
    for (const [protocol, address, baseBody] of endpoints) {
      const accounts = [makeAccount(`${protocol}-cf-1`), makeAccount(`${protocol}-cf-2`)];
      let picks = 0;
      let failureReports = 0;
      const deps = {
        scheduler: {
          selectAccount: ({ excludeAccountIds }: { excludeAccountIds: string[] }) => {
            const next = accounts.find((a) => !excludeAccountIds.includes(a.id)) ?? null;
            if (next) picks++;
            return { account: next };
          },
          reportFailure: () => {
            failureReports++;
          },
        },
        workerPool: {
          acquire: async ({ account }: { account: AccountRecord }) => ({
            id: `w-${account.id}`,
            accountId: account.id,
            engine: 'tui' as const,
            generate: async () => {
              throw new WorkerError('A response attempt was blocked by content safety filters', {
                code: 'CONTENT_FILTER',
                upstreamStatus: 400,
                category: 'content_filter',
                accountImpact: 'none',
                source: 'tui_cli_log',
                engine: 'tui',
              });
            },
          }),
          release: () => {},
        },
      };

      const handler =
        protocol === 'openai'
          ? createOpenAiHandler(deps)
          : protocol === 'anthropic'
            ? createAnthropicHandler(deps)
            : createGeminiHandler(deps);

      const url =
        protocol === 'gemini' && stream
          ? 'http://localhost/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse'
          : address;
      const body =
        protocol === 'gemini' ? baseBody : { ...baseBody, stream };

      const res = await handler!(
        new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        new URL(url)
      );

      expect(res).not.toBeNull();
      expect(res!.status).toBe(400);
      expect(res!.headers.get('x-should-retry')).toBe('false');
      expect(picks).toBe(1);
      expect(failureReports).toBe(0);

      const payload = (await res!.json()) as Record<string, any>;
      if (protocol === 'openai') {
        expect(payload.error?.type).toBe('invalid_request_error');
        expect(payload.error?.code).toBe('content_filter');
      } else if (protocol === 'anthropic') {
        expect(payload.type).toBe('error');
        expect(payload.error?.type).toBe('invalid_request_error');
      } else {
        expect(payload.error?.code).toBe(400);
        expect(payload.error?.status).toBe('CONTENT_FILTER');
      }
    }
  }
});

test('three protocol handlers keep account-level 403 failover and emit x-should-retry: false when pool exhausted', async () => {
  const endpoints = [
    [
      'openai',
      'http://localhost/v1/chat/completions',
      { model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hello' }] },
    ],
    [
      'anthropic',
      'http://localhost/v1/messages',
      { model: 'gemini-2.5-pro', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] },
    ],
    [
      'gemini',
      'http://localhost/v1beta/models/gemini-2.5-pro:generateContent',
      { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
    ],
  ] as const;

  for (const code of ['RESTRICTED', 'VALIDATION_REQUIRED', 'ACCOUNT_DISABLED_REFUSED'] as const) {
    for (const [protocol, address, body] of endpoints) {
      for (const failCount of [1, 2] as const) {
        const accounts = [makeAccount(`${protocol}-${code}-1`), makeAccount(`${protocol}-${code}-2`)];
        let picks = 0;
        const reportedAccounts: string[] = [];
        const deps = {
          scheduler: {
            selectAccount: ({ excludeAccountIds }: { excludeAccountIds: string[] }) => {
              const next = accounts.find((a) => !excludeAccountIds.includes(a.id)) ?? null;
              if (next) picks++;
              return { account: next };
            },
            reportFailure: (failure: { accountId: string }) => {
              reportedAccounts.push(failure.accountId);
              return undefined;
            },
          },
          workerPool: {
            acquire: async ({ account }: { account: AccountRecord }) => ({
              id: `w-${account.id}`,
              accountId: account.id,
              engine: 'acp' as const,
              generate: async () => {
                if (picks <= failCount) {
                  throw new WorkerError(`Upstream ${code}`, {
                    code,
                    upstreamStatus: 403,
                    accountImpact: 'account_restricted',
                    source: 'acp_error_frame',
                    engine: 'acp',
                  });
                }
                return {
                  candidates: [
                    { index: 0, content: { role: 'model', parts: [{ text: 'recovered' }] }, finishReason: 'STOP' },
                  ],
                };
              },
            }),
            release: () => {},
          },
        };

        const handler =
          protocol === 'openai'
            ? createOpenAiHandler(deps)
            : protocol === 'anthropic'
              ? createAnthropicHandler(deps)
              : createGeminiHandler(deps);

        const res = await handler!(
          new Request(address, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          new URL(address)
        );

        expect(res).not.toBeNull();
        expect(picks).toBe(2);
        expect(reportedAccounts).toEqual(accounts.slice(0, failCount).map((a) => a.id));
        if (failCount === 1) {
          expect(res!.status).toBe(200);
        } else {
          expect(res!.status).toBe(403);
          expect(res!.headers.get('x-should-retry')).toBe('false');
        }
      }
    }
  }
});

test('region refusal across scheduler and handlers never permanently restricts accounts and returns proxy diagnostic', async () => {
  const id = `region-${crypto.randomUUID()}`;
  createdAccountIds.push(id);
  const acc = makeAccount(id);
  store.upsertAccount(acc);

  const scheduler = new AccountScheduler({ dbStore: store });
  const regionMsg = 'Antigravity is not currently available in your location.';
  const classified = classifyVerifiedUpstreamError(regionMsg, 'tui_cli_log')!;
  scheduler.recordFailure(acc.id, 'gemini-2.5-pro', {
    reasonCode: classified.code,
    upstreamStatus: classified.upstreamStatus,
    rawError: regionMsg,
    accountImpact: classified.accountImpact,
    errorSource: 'tui_cli_log',
  });
  expect(store.getAccount(acc.id)?.status).toBe('ready');

  const deps = {
    scheduler: {
      selectAccount: ({ excludeAccountIds }: { excludeAccountIds: string[] }) => ({
        account: excludeAccountIds.includes(acc.id) ? null : acc,
      }),
      reportFailure: () => undefined,
    },
    workerPool: {
      acquire: async () => ({
        id: 'w-region',
        accountId: acc.id,
        engine: 'tui' as const,
        generate: async () => {
          throw new WorkerError(regionMsg, {
            ...classified,
            source: 'tui_cli_log',
            engine: 'tui',
          });
        },
      }),
      release: () => {},
    },
  };
  const handler = createOpenAiHandler(deps);
  const res = await handler(
    new Request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] }),
    }),
    new URL('http://localhost/v1/chat/completions')
  );
  expect(res?.status).toBe(502);
  expect(res?.headers.get('x-should-retry')).toBeNull();
  const body = (await res!.json()) as { error?: { message?: string } };
  expect(body.error?.message?.toLowerCase()).toContain('proxy');
});

test('OpenAI tool handoff counts 1 cached prompt token without context estimation while preserving real usage', async () => {
  expect(extractOpenAiUsage(undefined, { hasToolCalls: true })).toEqual({
    prompt_tokens: 1,
    completion_tokens: 0,
    total_tokens: 1,
    prompt_tokens_details: { cached_tokens: 1 },
  });
  expect(
    extractOpenAiUsage(
      { promptTokenCount: 1200, candidatesTokenCount: 25, cachedContentTokenCount: 800 },
      { hasToolCalls: true }
    )
  ).toEqual({
    prompt_tokens: 1200,
    completion_tokens: 25,
    total_tokens: 1225,
    prompt_tokens_details: { cached_tokens: 800 },
  });
  expect(extractOpenAiUsage(undefined)).toEqual({
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  });

  const handoffGeminiResp: GeminiGenerateResponse = {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts: [{ functionCall: { id: 'call_1', name: 'read_file', args: { path: 'a.ts' } } }],
        },
        finishReason: 'STOP',
      },
    ],
  };
  expect(
    convertGeminiToOpenAiResponse(handoffGeminiResp, { model: 'gemini-2.5-pro' }).usage
  ).toEqual({
    prompt_tokens: 1,
    completion_tokens: 0,
    total_tokens: 1,
    prompt_tokens_details: { cached_tokens: 1 },
  });

  const serializer = new OpenAiStreamSerializer('chatcmpl-test', 'gemini-2.5-pro', 1700000000);
  serializer.processChunk(handoffGeminiResp);
  const sseEnd = serializer.finishStream('STOP', undefined, true);
  const usageLine = sseEnd
    .split('\n\n')
    .find((block) => block.includes('"usage"'))!;
  expect(JSON.parse(usageLine.replace(/^data:\s*/, '')).usage).toEqual({
    prompt_tokens: 1,
    completion_tokens: 0,
    total_tokens: 1,
    prompt_tokens_details: { cached_tokens: 1 },
  });

  const hugePrompt = 'context '.repeat(2000);
  const acc = makeAccount('openai-handoff');
  const reportedUsages: Array<{ inputTokens?: number; cachedTokens?: number }> = [];
  let mode: 'handoff' | 'real_tool' | 'plain_no_usage' | 'plain_real_usage' = 'handoff';

  const handler = createOpenAiHandler({
    scheduler: {
      selectAccount: () => ({ account: acc }),
      reportSuccess: (_accountId, _family, _session, usage) => {
        if (usage) reportedUsages.push(usage);
      },
    },
    workerPool: {
      acquire: async () => ({
        id: 'w-usage',
        accountId: acc.id,
        engine: 'tui' as const,
        generate: async ({ onChunk }) => {
          if (mode === 'handoff') {
            onChunk?.(handoffGeminiResp);
            return handoffGeminiResp;
          }
          if (mode === 'real_tool') {
            return {
              ...handoffGeminiResp,
              cachedTokens: 3200,
              usageMetadata: {
                promptTokenCount: 4000,
                candidatesTokenCount: 30,
                totalTokenCount: 4030,
                cachedContentTokenCount: 3200,
              },
            };
          }
          if (mode === 'plain_real_usage') {
            return {
              candidates: [
                { index: 0, content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' },
              ],
              cachedTokens: 500,
              usageMetadata: {
                promptTokenCount: 1500,
                candidatesTokenCount: 10,
                totalTokenCount: 1510,
                cachedContentTokenCount: 500,
              },
            };
          }
          return {
            candidates: [
              { index: 0, content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' },
            ],
          };
        },
      }),
      release: () => {},
    },
  });

  const postOpenAi = (stream: boolean) =>
    handler(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-2.5-pro',
          stream,
          ...(stream ? { stream_options: { include_usage: true } } : {}),
          messages: [{ role: 'user', content: hugePrompt }],
          tools: [
            {
              type: 'function',
              function: {
                name: 'read_file',
                parameters: { type: 'object', properties: { path: { type: 'string' } } },
              },
            },
          ],
        }),
      }),
      new URL('http://localhost/v1/chat/completions')
    );

  // 1. Non-stream tool handoff without usage
  mode = 'handoff';
  const nonStreamHandoff = (await (await postOpenAi(false))!.json()) as { usage: unknown };
  expect(nonStreamHandoff.usage).toEqual({
    prompt_tokens: 1,
    completion_tokens: 0,
    total_tokens: 1,
    prompt_tokens_details: { cached_tokens: 1 },
  });
  expect(reportedUsages.at(-1)).toEqual({ inputTokens: 1, cachedTokens: 1 });

  // 2. Stream tool handoff without usage
  const streamText = await (await postOpenAi(true))!.text();
  const streamUsageBlock = streamText
    .split('\n\n')
    .filter((b) => b.includes('"usage"'))
    .at(-1)!;
  expect(JSON.parse(streamUsageBlock.replace(/^data:\s*/, '')).usage).toEqual({
    prompt_tokens: 1,
    completion_tokens: 0,
    total_tokens: 1,
    prompt_tokens_details: { cached_tokens: 1 },
  });

  // 3. Tool call with real upstream usage stays intact
  mode = 'real_tool';
  const realToolResp = (await (await postOpenAi(false))!.json()) as { usage: unknown };
  expect(realToolResp.usage).toEqual({
    prompt_tokens: 4000,
    completion_tokens: 30,
    total_tokens: 4030,
    prompt_tokens_details: { cached_tokens: 3200 },
  });

  // 4. Normal reply with real upstream usage stays intact
  mode = 'plain_real_usage';
  const plainRealResp = (await (await postOpenAi(false))!.json()) as { usage: unknown };
  expect(plainRealResp.usage).toEqual({
    prompt_tokens: 1500,
    completion_tokens: 10,
    total_tokens: 1510,
    prompt_tokens_details: { cached_tokens: 500 },
  });

  // 5. Normal reply without usage still estimates prompt tokens
  mode = 'plain_no_usage';
  const plainEstResp = (await (await postOpenAi(false))!.json()) as {
    usage: { prompt_tokens: number; prompt_tokens_details?: unknown };
  };
  expect(plainEstResp.usage.prompt_tokens).toBeGreaterThan(1000);
  expect(plainEstResp.usage.prompt_tokens_details).toBeUndefined();
});
