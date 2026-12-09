import { expect, test } from 'bun:test';
import { DualEnginePool, shouldFallbackAcpToTui } from '../src/engine/dual-pool';
import { WorkerError, type WorkerErrorCode } from '../src/engine/errors';
import type { WorkerGenerateParams, WorkerHandle, WorkerPoolLike } from '../src/gemini/handler';
import type { AccountRecord, GatewayConfig } from '../src/types';

// Import the singleton store against an in-memory database, even when launched from A.
const dbPath = process.env.AGY_DB_PATH;
process.env.AGY_DB_PATH = ':memory:';
const { AcpConnection } = await import('../src/acp/connection');
const { LoopbackMcpServer, SessionToolBroker } = await import('../src/acp/loopback-mcp');
const { DEFAULT_CONFIG, validateEngineConfigPatch, updateConfig, getPublicConfig, invalidateConfigCache } = await import('../src/config/settings');
const { AgySessionWorker, classifyVerifiedUpstreamError } = await import('../src/acp/worker');
const { createGeminiHandler, resetModelCatalogCacheForTest, setModelsFetcherForTest } = await import('../src/gemini/handler');
const { createOpenAiHandler } = await import('../src/openai/handler');
const { createAnthropicHandler } = await import('../src/anthropic/handler');
const { store } = await import('../src/db/store');
if (dbPath === undefined) delete process.env.AGY_DB_PATH; else process.env.AGY_DB_PATH = dbPath;

const baseConfig = () => ({ ...DEFAULT_CONFIG, defaultEngine: 'acp' as const });
const params = { account: { id: 'test' } as AccountRecord, model: 'gemini-test', sessionHash: 'turn', request: { contents: [] } };
const generate = { ...params, stream: true };
const success = { candidates: [] };
const fail = (code: WorkerErrorCode, other: Partial<ConstructorParameters<typeof WorkerError>[1]> = {}) => new WorkerError(code, { ...other, code });
const ctx = { engine: 'acp' as const, committed: false, closed: false, released: false, aborted: false, tuiReady: true, tuiCompatible: true, alreadyFellBack: false };
const handle = (engine: 'acp' | 'tui', fn: WorkerHandle['generate']): WorkerHandle => ({ id: engine, accountId: params.account.id, engine, generate: fn });
const pool = (acquire: WorkerPoolLike['acquire']) => {
  const released: WorkerHandle[] = [];
  let acquires = 0;
  return { released, get acquires() { return acquires; }, acquire: (args: Parameters<WorkerPoolLike['acquire']>[0]) => { acquires++; return acquire(args); },
    release: (h: WorkerHandle) => { released.push(h); }, getActiveCount: () => 0, shutdownAll: async () => {} };
};
const reject = (error: unknown) => async () => { throw error; };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

test('fallback config defaults are permissive only for the three approved reasons; patch is strict', () => {
  expect(DEFAULT_CONFIG.tuiFallbackFromAcp).toBe(true);
  expect(DEFAULT_CONFIG.tuiFallbackReasons).toEqual(['model_selection','capacity','worker_failure']);
  for (const value of [null, '', [123], ['unknown'], [undefined]]) {
    expect(() => validateEngineConfigPatch({ tuiFallbackReasons: value })).toThrow();
  }
  expect(() => validateEngineConfigPatch({ tuiFallbackReasons: ['capacity', 'capacity'] })).not.toThrow();
});

for (const raw of ['HTTP 503', '{"status":503}', 'MODEL_CAPACITY_EXHAUSTED', 'overloaded', 'capacity', 'RESOURCE_EXHAUSTED: no model capacity available']) {
  test(`ACP acquire falls back on capacity: ${raw}`, async () => {
    const classified = classifyVerifiedUpstreamError(raw, 'acp_error_frame');
    expect(classified?.category).toBe('upstream_capacity');
    const acp = pool(reject(new WorkerError(raw, classified!)));
    const tui = pool(async () => handle('tui', async () => success));
    const events: string[] = [];
    const dual = new DualEnginePool(acp, baseConfig, tui, { onFallback: info => events.push(info.reason) });
    const worker = await dual.acquire(params);
    expect(worker.engine).toBe('tui');
    expect(await worker.generate(generate)).toBe(success);
    dual.release(worker);
    expect(tui.released).toHaveLength(1);
    expect(events).toEqual(['capacity']);
  });
}

test('429, quota, authentication, account restrictions, cancellation and ambiguous timeouts never replay', () => {
  for (const raw of ['429 MODEL_CAPACITY_EXHAUSTED', 'RESOURCE_EXHAUSTED: account quota exhausted', 'RESOURCE_EXHAUSTED']) {
    expect(classifyVerifiedUpstreamError(raw, 'acp_stderr')?.code).toBe('QUOTA_EXHAUSTED');
  }
  for (const err of [
    new Error('transport'), fail('CAPACITY_UNAVAILABLE', { upstreamStatus: 429 }), fail('QUOTA_EXHAUSTED'),
    fail('AUTH_REQUIRED'), fail('VALIDATION_REQUIRED'), fail('ACCOUNT_DISABLED_REFUSED'), fail('TIMEOUT'), fail('CANCELLED'),
    fail('TRANSPORT_ERROR', { category: 'local_rate_limit' }), fail('TRANSPORT_ERROR', { category: 'empty_response' }),
    ...(['account_auth','account_restricted','family_quota'] as const).map(accountImpact => fail('RESTRICTED', { accountImpact })),
  ]) expect(shouldFallbackAcpToTui(err, { ...baseConfig(), tuiFallbackReasons: [...baseConfig().tuiFallbackReasons, 'restricted_model'] }, ctx).allow).toBe(false);
  expect(shouldFallbackAcpToTui(fail('RESTRICTED'), baseConfig(), ctx).allow).toBe(false);
  expect(shouldFallbackAcpToTui(fail('RESTRICTED'), { ...baseConfig(), tuiFallbackReasons: ['restricted_model'] }, ctx).reason).toBe('restricted_model');
});

for (const code of ['MODEL_SELECTION_FAILED','TRANSPORT_ERROR'] as const) {
  test(`before commit ${code} reads hot config and does not loop on TUI failure`, async () => {
    let config: GatewayConfig = { ...baseConfig(), tuiFallbackFromAcp: false };
    const acp = pool(async () => handle('acp', reject(fail(code))));
    const tuiError = fail('TRANSPORT_ERROR');
    const tui = pool(async () => handle('tui', reject(tuiError)));
    const events: string[] = [];
    const dual = new DualEnginePool(acp, () => config, tui, { onFallback: evt => events.push(evt.reason) });
    const worker = await dual.acquire(params);
    config = { ...config, tuiFallbackFromAcp: true };
    await expect(worker.generate(generate)).rejects.toBe(tuiError);
    expect(acp.released).toHaveLength(1);
    expect(tui.acquires).toBe(1);
    expect(events).toEqual([code === 'TRANSPORT_ERROR' ? 'worker_failure' : 'model_selection']);
    dual.release(worker);
    expect(tui.released).toHaveLength(1);
  });
}

for (const commit of ['text','thought','tool'] as const) {
  test(`no fallback after ${commit} commit`, async () => {
    const error = fail('MODEL_SELECTION_FAILED');
    const acp = pool(async () => handle('acp', async (args: WorkerGenerateParams) => {
      if (commit === 'tool') args.onToolCall?.();
      else args.onChunk?.({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'x', thought: commit === 'thought' }] } }] });
      throw error;
    }));
    const tui = pool(async () => handle('tui', async () => success));
    const dual = new DualEnginePool(acp, baseConfig, tui);
    const worker = await dual.acquire(params);
    await expect(worker.generate(generate)).rejects.toBe(error);
    expect(tui.acquires).toBe(0);
    dual.release(worker);
  });
}

for (const phase of ['acquire-abort', 'generate-abort', 'generate-release', 'acquire-shutdown'] as const) {
  test(`late TUI handle is released exactly once: ${phase}`, async () => {
    const error = fail('TRANSPORT_ERROR', { source: 'acp_transport' });
    const acp = pool(phase.startsWith('acquire') ? reject(error) : async () => handle('acp', reject(error)));
    const entered = deferred<void>(), pending = deferred<WorkerHandle>();
    const tui = pool(async () => { entered.resolve(); return pending.promise; });
    const dual = new DualEnginePool(acp, baseConfig, tui);
    const ctl = new AbortController();
    const next = handle('tui', async () => { throw Error('must not generate'); });
    try {
      const worker = phase.startsWith('generate') ? await dual.acquire(params) : null;
      const result = worker ? worker.generate({ ...generate, signal: ctl.signal }) : dual.acquire({ ...params, signal: ctl.signal });
      // Bun 1.4.5's expect(p).rejects blocks synchronously on p; attach a settlement
      // observer first and only assert after resolving `pending`.
      const settled = result.then(
        value => ({ ok: true as const, value }),
        err => ({ ok: false as const, err }),
      );
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const withTimeout = <T>(p: Promise<T>, label: string): Promise<T> => Promise.race([
        p,
        new Promise<never>((_, rej) => { timeout = setTimeout(() => rej(new Error(`Timed out waiting for ${label}`)), 2000); }),
      ]).finally(() => { if (timeout) clearTimeout(timeout); });
      await withTimeout(entered.promise, `${phase} entered`);
      if (phase === 'generate-release') dual.release(worker!);
      else if (phase === 'acquire-shutdown') await dual.shutdownAll();
      else ctl.abort();
      pending.resolve(next);
      const outcome = await withTimeout(settled, `${phase} result`);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.err).toMatchObject({ code: 'CANCELLED' });
      expect(tui.released).toEqual([next]);
    } finally {
      pending.resolve(next);
      await dual.shutdownAll();
    }
  });
}

test('incompatible TUI blocks fallback and explicit routing', async () => {
  const error = fail('CAPACITY_UNAVAILABLE');
  const acp = pool(async () => handle('acp', reject(error)));
  const tui = pool(async () => handle('tui', async () => success));
  let config: GatewayConfig = baseConfig();
  const dual = new DualEnginePool(acp, () => config, tui, { isTuiCompatible: () => false });
  const worker = await dual.acquire(params);
  await expect(worker.generate(generate)).rejects.toBe(error);
  dual.release(worker);
  config = { ...config, defaultEngine: 'tui' };
  await expect(dual.acquire(params)).rejects.toThrow('compatibility');
  expect(tui.acquires).toBe(0);
});

test('config update deduplicates in order and returned arrays cannot change cached config', () => {
  const prior = getPublicConfig();
  try {
    const updated = updateConfig({ tuiFallbackFromAcp: false, tuiFallbackReasons: ['worker_failure', 'capacity', 'worker_failure'] });
    expect(updated.tuiFallbackReasons).toEqual(['worker_failure', 'capacity']);
    updated.tuiFallbackReasons.length = 0;
    expect(getPublicConfig().tuiFallbackReasons).toEqual(['worker_failure', 'capacity']);
    expect(getPublicConfig().tuiFallbackFromAcp).toBe(false);
  } finally { updateConfig({ tuiFallbackFromAcp: prior.tuiFallbackFromAcp, tuiFallbackReasons: prior.tuiFallbackReasons }); }
});

test('outer retry with the same request signal stays on TUI after the one transition', async () => {
  const acp = pool(reject(fail('CAPACITY_UNAVAILABLE')));
  const tui = pool(async () => handle('tui', async () => success));
  const events: string[] = [];
  const dual = new DualEnginePool(acp, baseConfig, tui, { onFallback: evt => events.push(evt.reason) });
  const signal = new AbortController().signal;
  dual.release(await dual.acquire({ ...params, signal }));
  dual.release(await dual.acquire({ ...params, signal }));
  expect(acp.acquires).toBe(1);
  expect(tui.acquires).toBe(2);
  expect(events).toEqual(['capacity']);
});

test('legacy config retains explicit false; malformed persisted reasons and tuiFallbackFromAcp fail closed', () => {
  const old = store.getConfigValue<unknown>('gateway_config');
  const load = (value: unknown) => { store.setConfigValue('gateway_config', value); invalidateConfigCache(); return getPublicConfig(); };
  try {
    expect(load({}).tuiFallbackFromAcp).toBe(true);
    const legacy = load({ tuiFallbackFromAcp: false });
    expect(legacy.tuiFallbackFromAcp).toBe(false);
    expect(legacy.tuiFallbackReasons).toEqual(['model_selection', 'capacity', 'worker_failure']);
    for (const bad of [null, 'false', 'true', 0, 1, {}, []]) {
      expect(load({ tuiFallbackFromAcp: bad }).tuiFallbackFromAcp).toBe(false);
    }
    expect(load({ tuiFallbackReasons: ['capacity', 'INVALID'] }).tuiFallbackReasons).toEqual([]);
    expect(load({ tuiFallbackReasons: ['capacity', 'capacity', 'model_selection'] }).tuiFallbackReasons).toEqual(['capacity', 'model_selection']);
  } finally { load(old ?? {}); }
});

test('timeout and cancellation errors classify accurately and never trigger ACP-to-TUI replay', async () => {
  for (const raw of [
    'dial tcp 10.0.0.1:443: i/o timeout',
    'rpc error: code = DeadlineExceeded desc = context deadline exceeded',
    'DEADLINE_EXCEEDED',
    'HTTP 504 Gateway Timeout',
    'upstream request timed out after 30000ms',
  ]) {
    const classified = classifyVerifiedUpstreamError(raw, 'acp_transport');
    expect(classified).toMatchObject({ code: 'TIMEOUT', category: 'timeout', upstreamStatus: 504 });
    expect(shouldFallbackAcpToTui(new WorkerError(raw, classified!), baseConfig(), ctx)).toEqual({
      allow: false, denyReason: 'unsafe_to_replay',
    });
  }

  for (const raw of ['CANCELLED', 'rpc error: code = Canceled desc = context canceled', 'operation was aborted']) {
    const classified = classifyVerifiedUpstreamError(raw, 'acp_transport');
    expect(classified).toMatchObject({ code: 'CANCELLED', category: 'cancelled' });
    expect(shouldFallbackAcpToTui(new WorkerError(raw, classified!), baseConfig(), ctx)).toEqual({
      allow: false, denyReason: 'unsafe_to_replay',
    });
  }

  for (const err of [
    fail('TRANSPORT_ERROR', { upstreamStatus: 504 }),
    new WorkerError('read tcp: i/o timeout', { code: 'TRANSPORT_ERROR' }),
    fail('TRANSPORT_ERROR', { rawError: 'context deadline exceeded' }),
    fail('TRANSPORT_ERROR', { rawError: '504 Gateway Timeout' }),
    fail('TRANSPORT_ERROR', { rawError: 'context canceled' }),
    new WorkerError('request cancelled by upstream', { code: 'TRANSPORT_ERROR' }),
  ]) {
    expect(shouldFallbackAcpToTui(err, baseConfig(), ctx)).toEqual({
      allow: false, denyReason: 'unsafe_to_replay',
    });
  }

  // Verify AgySessionWorker.executePrompt does not wrap RPC timeout/cancel into TRANSPORT_ERROR.
  for (const [rpcMsg, expectedCode, expectedCategory] of [
    ['read tcp 1.2.3.4:443: i/o timeout', 'TIMEOUT', 'timeout'],
    ['context deadline exceeded', 'TIMEOUT', 'timeout'],
    ['504 Gateway Timeout', 'TIMEOUT', 'timeout'],
    ['context canceled', 'CANCELLED', 'cancelled'],
    ['operation aborted', 'CANCELLED', 'cancelled'],
  ] as const) {
    const worker = new AgySessionWorker({
      account: { id: 'acc-rpc', label: 'acc-rpc', homeDir: process.cwd(), proxyUrl: '' } as AccountRecord,
      model: 'gemini-test',
      mcpServer: { registerSession: () => ({ token: 't', url: 'http://127.0.0.1/mcp', unregister: () => {} }) } as never,
      prewarmedTransport: {
        envHomeDir: process.cwd(),
        initCaps: { mcpCapabilities: { http: true }, promptCapabilities: { image: false }, sessionCapabilities: { resume: false } },
        transport: {
          initialize: async () => ({}),
          newSession: async () => ({ sessionId: 'sess-1', models: { currentModelId: 'gemini-test' } }),
          prompt: async () => { throw new Error(rpcMsg); },
          cancel: async () => {},
          close: async () => {},
          isAlive: () => true,
        },
      },
    });
    const caught = await worker.executePrompt({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })
      .then(() => null, (e: unknown) => e);
    expect(caught).toBeInstanceOf(WorkerError);
    expect(caught).toMatchObject({ code: expectedCode, category: expectedCategory });
    expect((caught as WorkerError).code).not.toBe('TRANSPORT_ERROR');
  }
});

test('outer handlers never switch accounts after upstream commits text, thought, or tool call', async () => {
  const old = store.getConfigValue<unknown>('gateway_config');
  setModelsFetcherForTest(async () => ['gemini-2.5-pro']);
  try {
    store.setConfigValue('gateway_config', {
      ...DEFAULT_CONFIG,
      streamThoughtImmediately: false,
      accountFailover: true,
      maxAccountSwitches: 3,
    });
    invalidateConfigCache();

    const makeDeps = (onGen: (args: WorkerGenerateParams) => Promise<never>) => {
      const accounts = [
        { id: 'acc-1', label: 'acc-1', homeDir: process.cwd(), proxyUrl: '', status: 'ready' } as AccountRecord,
        { id: 'acc-2', label: 'acc-2', homeDir: process.cwd(), proxyUrl: '', status: 'ready' } as AccountRecord,
      ];
      let picks = 0;
      return {
        get picks() { return picks; },
        deps: {
          scheduler: {
            selectAccount: ({ excludeAccountIds }: { excludeAccountIds: string[] }) => {
              const next = accounts.find(a => !excludeAccountIds.includes(a.id)) ?? null;
              if (next) picks++;
              return { account: next };
            },
          },
          workerPool: {
            acquire: async ({ account }: { account: AccountRecord }) => ({
              id: `w-${account.id}`,
              accountId: account.id,
              engine: 'acp' as const,
              generate: onGen,
            }),
            release: () => {},
          },
        },
      };
    };

    const cases: Array<{
      name: string;
      run: (deps: ReturnType<typeof makeDeps>['deps'], stream: boolean) => Promise<Response | null>;
    }> = [
      {
        name: 'gemini',
        run: (deps, stream) => createGeminiHandler(deps)(
          new Request(`http://localhost/v1beta/models/gemini-2.5-pro:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
          }),
          new URL(`http://localhost/v1beta/models/gemini-2.5-pro:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`),
        ),
      },
      {
        name: 'openai',
        run: (deps, stream) => createOpenAiHandler(deps)(
          new Request('http://localhost/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gemini-2.5-pro', stream, messages: [{ role: 'user', content: 'hello' }] }),
          }),
          new URL('http://localhost/v1/chat/completions'),
        ),
      },
      {
        name: 'anthropic',
        run: (deps, stream) => createAnthropicHandler(deps)(
          new Request('http://localhost/v1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gemini-2.5-pro', max_tokens: 64, stream, messages: [{ role: 'user', content: 'hello' }] }),
          }),
          new URL('http://localhost/v1/messages'),
        ),
      },
    ];

    for (const handlerCase of cases) {
      for (const [kind, stream] of [['text', false], ['thought', true], ['tool', false], ['tool', true]] as const) {
        const harness = makeDeps(async (args) => {
          if (kind === 'tool') args.onToolCall?.();
          else args.onChunk?.({
            candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial', thought: kind === 'thought' }] } }],
          });
          throw new WorkerError('mid-turn drop', { code: 'TRANSPORT_ERROR', upstreamStatus: 502, engine: 'acp' });
        });
        const res = await handlerCase.run(harness.deps, stream);
        if (res?.body) await res.text().catch(() => {});
        expect(harness.picks).toBe(1);
      }

      // Sanity check: pre-commit failure without chunks or tool calls can still switch once.
      let attempt = 0;
      const preCommit = makeDeps(async () => {
        attempt++;
        if (attempt === 1) throw new WorkerError('pre-commit drop', { code: 'TRANSPORT_ERROR', upstreamStatus: 502, engine: 'acp' });
        throw new WorkerError('second failure', { code: 'TRANSPORT_ERROR', upstreamStatus: 502, engine: 'acp' });
      });
      await handlerCase.run(preCommit.deps, false);
      expect(preCommit.picks).toBe(2);
    }
  } finally {
    setModelsFetcherForTest(null);
    resetModelCatalogCacheForTest();
    store.setConfigValue('gateway_config', old ?? {});
    invalidateConfigCache();
  }
});

test('id=429/401/403 timeout logs, bare HTTP 504, stderr exit race, and immediate tool-call commit boundaries', async () => {
  for (const id of [429, 401, 403, 503]) {
    const raw = `ACP request 'session/prompt' (id=${id}) timed out after 60000ms`;
    expect(classifyVerifiedUpstreamError(raw, 'acp_transport')).toMatchObject({
      code: 'TIMEOUT', category: 'timeout', upstreamStatus: 504,
    });
  }

  for (const err of [
    fail('TRANSPORT_ERROR', { rawError: 'HTTP 504' }),
    new WorkerError('504', { code: 'TRANSPORT_ERROR' }),
  ]) {
    expect(shouldFallbackAcpToTui(err, baseConfig(), ctx)).toEqual({
      allow: false, denyReason: 'unsafe_to_replay',
    });
  }

  // AcpConnection drains stderr before rejecting pending RPCs on process exit.
  const conn = new AcpConnection({
    binaryPath: process.execPath,
    args: ['-e', 'process.stderr.write("context deadline exceeded\\n"); setTimeout(() => process.exit(1), 5);'],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
  });
  try {
    conn.start();
    const err = await conn.request('session/prompt', {}, 5_000).then(() => null, e => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('context deadline exceeded');
    expect(classifyVerifiedUpstreamError((err as Error).message, 'acp_transport')).toMatchObject({
      code: 'TIMEOUT', category: 'timeout', upstreamStatus: 504,
    });
  } finally {
    await conn.close();
  }

  // SessionToolBroker + AgySessionWorker fires onToolCall immediately on tools/call before 50ms debounce.
  let registeredBroker: InstanceType<typeof SessionToolBroker> | null = null;
  const fakeServer = {
    registerSession: (broker: InstanceType<typeof SessionToolBroker>) => {
      registeredBroker = broker;
      return { token: 'tok', url: 'http://127.0.0.1/mcp', unregister: () => {} };
    },
  } as unknown as InstanceType<typeof LoopbackMcpServer>;
  let rejectPrompt!: (err: Error) => void;
  const worker = new AgySessionWorker({
    account: { id: 'acc-tool', label: 'acc-tool', homeDir: process.cwd(), proxyUrl: '' } as AccountRecord,
    model: 'gemini-test',
    mcpServer: fakeServer,
    prewarmedTransport: {
      envHomeDir: process.cwd(),
      initCaps: { mcpCapabilities: { http: true }, promptCapabilities: { image: false }, sessionCapabilities: { resume: false } },
      transport: {
        initialize: async () => ({}),
        newSession: async () => ({ sessionId: 'sess-tool', models: { currentModelId: 'gemini-test' } }),
        prompt: () => new Promise((_, rej) => { rejectPrompt = rej; }),
        cancel: async () => {},
        close: async () => {},
        isAlive: () => true,
      },
    },
  });
  let toolCallsNotified = 0;
  const execPromise = worker.executePrompt(
    {
      contents: [{ role: 'user', parts: [{ text: 'call tool' }] }],
      tools: [{ functionDeclarations: [{ name: 'do_side_effect', description: 'side effect', parameters: { type: 'object' } }] }],
    },
    { onToolCall: () => { toolCallsNotified++; } },
  );
  // Wait for newSession + prompt to register broker.
  for (let i = 0; i < 40 && !registeredBroker; i++) await Bun.sleep(5);
  expect(registeredBroker).not.toBeNull();
  // Fire tools/call and immediately reject prompt before the batch timer runs.
  const callRpc = registeredBroker!.handleJsonRpc({
    method: 'tools/call', id: 9, params: { name: 'do_side_effect', arguments: {} },
  });
  expect(toolCallsNotified).toBeGreaterThanOrEqual(1);
  rejectPrompt(new Error('socket hang up'));
  await expect(execPromise).rejects.toMatchObject({ code: 'TRANSPORT_ERROR' });
  await callRpc;

  // Long (>5,000 char) stderr/message ending with context deadline exceeded still classifies as TIMEOUT.
  const longPadding = 'startup log noise '.repeat(300); // >5,400 chars
  const longConn = new AcpConnection({
    binaryPath: process.execPath,
    args: [
      '-e',
      `process.stderr.write(${JSON.stringify(longPadding)} + "\\ncontext deadline exceeded\\n"); setTimeout(() => process.exit(1), 5);`,
    ],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
  });
  try {
    longConn.start();
    const longErr = await longConn.request('session/prompt', {}, 5_000).then(() => null, e => e);
    expect(longErr).toBeInstanceOf(Error);
    expect((longErr as Error).message.length).toBeGreaterThan(5000);
    const longWorker = new AgySessionWorker({
      account: { id: 'acc-long', label: 'acc-long', homeDir: process.cwd(), proxyUrl: '' } as AccountRecord,
      model: 'gemini-test',
      mcpServer: fakeServer,
      prewarmedTransport: {
        envHomeDir: process.cwd(),
        initCaps: { mcpCapabilities: { http: true }, promptCapabilities: { image: false }, sessionCapabilities: { resume: false } },
        transport: {
          initialize: async () => ({}),
          newSession: async () => ({ sessionId: 'sess-long', models: { currentModelId: 'gemini-test' } }),
          prompt: async () => { throw longErr; },
          cancel: async () => {},
          close: async () => {},
          isAlive: () => true,
        },
      },
    });
    const caughtLong = await longWorker.executePrompt({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })
      .then(() => null, (e: unknown) => e);
    expect(caughtLong).toMatchObject({ code: 'TIMEOUT', category: 'timeout', upstreamStatus: 504 });
    expect((caughtLong as WorkerError).code).not.toBe('TRANSPORT_ERROR');
  } finally {
    await longConn.close();
  }
});
