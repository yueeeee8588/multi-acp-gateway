import { DualEnginePool } from './engine/dual-pool';
import { resolveTuiMinimalMode } from './tui/isolation';
import { TuiWorkerPool } from './tui/pool';
import { getDataRoot } from './acp/env';
import type { EngineKind } from './engine/types';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import {
  AccountManager,
  OAuthIdentityVerificationError,
  OAuthRefreshError,
  RESTRICTION_COOLDOWN_REASONS,
} from './accounts/manager';
import { normalizeModelAccessRule, normalizeModelAccountBindings } from './accounts/model-binding';
import {
  authorizeChromeProfiles,
  openUrlInAccountChrome,
  scanChromeProfiles,
  type ChromeOAuthProfileRequest,
} from './accounts/chrome-scan';
import {
  AccountQueueTimeoutError,
  AccountScheduler,
  accountScheduler as globalAccountScheduler,
  AllAccountsCooldownError,
  ExclusiveModelBindingError,
  NoReadyAccountsError,
  isFullProAccount,
} from './accounts/scheduler';
import { aggregateExits } from './accounts/exit-probe';
import { LoopbackMcpServer } from './acp/loopback-mcp';
import { AcpWorkerPool } from './acp/pool';
import { isEmptyOrThoughtOnlyError } from './engine/errors';
import {
  getConfig,
  getPublicConfig,
  resolveEffectiveProxy,
  updateConfig,
  validateRiskControlPatch,
  validateEngineConfigPatch,
  validateSensitiveFilterPatch,
} from './config/settings';
import { store } from './db/store';
import { createAnthropicHandler } from './anthropic/handler';
import { createOpenAiHandler } from './openai/handler';
import {
  createGeminiHandler,
  discoverAgyModels,
  isForceRefresh,
  type GeminiHandlerDeps,
  type ModelLimitEntry,
  type ModelLimitsMap,
  type SchedulerLike,
  type SchedulerSelectResult,
  type WorkerHandle,
  type WorkerPoolLike,
} from './gemini/handler';
import { eventBus } from './logs/events';
import type { AccountRecord, AccountStatus, AccountTier, GatewayConfig } from './types';

const VALID_ACCOUNT_STATUSES = new Set<AccountStatus>([
  'ready',
  'disabled',
  'auth_required',
  'restricted',
]);

function safeDecodeParam(
  raw: string,
): { ok: true; value: string } | { ok: false; response: Response } {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch (err) {
    if (err instanceof URIError) {
      return {
        ok: false,
        response: Response.json({ error: 'Bad Request: malformed URL parameter' }, { status: 400 }),
      };
    }
    throw err;
  }
}

async function parseJsonObject(
  req: Request,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return {
      ok: false,
      response: Response.json({ error: 'Invalid JSON request body' }, { status: 400 }),
    };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      response: Response.json({ error: 'Request body must be a JSON object' }, { status: 400 }),
    };
  }
  return { ok: true, data: body as Record<string, unknown> };
}

function mapSchedulerError(err: unknown): SchedulerSelectResult {
  if (err instanceof AccountQueueTimeoutError) {
    return { account: null, queueTimedOut: true };
  }
  if (err instanceof AllAccountsCooldownError) {
    return { account: null, retryAfterSeconds: err.retryAfterSeconds };
  }
  if (err instanceof NoReadyAccountsError && !(err instanceof ExclusiveModelBindingError)) {
    return { account: null };
  }
  throw err;
}

function getManagementConfig() {
  const config = getPublicConfig();
  return { ...config, modelAccountBindings: config.modelAccountBindings ?? [] };
}

interface ThoughtFallbackState {
  accountId: string;
  attempted: boolean;
}

function adaptScheduler(
  scheduler: AccountScheduler,
  thoughtFallbacks: WeakMap<AbortSignal, ThoughtFallbackState>,
): SchedulerLike {
  return {
    async selectAccount({ family, sessionHash, excludeAccountIds, signal }) {
      try {
        const { account, release, onWorkerAcquired, pacingPlannedMs, pacingActualMs } = await scheduler.acquireAccountLease(
          family,
          sessionHash,
          new Set(excludeAccountIds),
          signal,
        );
        return {
          account,
          release,
          onWorkerAcquired,
          ...(pacingPlannedMs !== undefined ? { pacingPlannedMs } : {}),
          ...(pacingActualMs !== undefined ? { pacingActualMs } : {}),
        };
      } catch (err) {
        const fallback = signal && thoughtFallbacks.get(signal);
        // Let the protocol handler request its one same-account retry after an empty turn.
        if (err instanceof ExclusiveModelBindingError && fallback && !fallback.attempted &&
            excludeAccountIds.includes(fallback.accountId)) {
          return { account: null };
        }
        return mapSchedulerError(err);
      }
    },
    async selectFallbackAccount({ accountId, family, sessionHash, signal }) {
      const fallback = signal && thoughtFallbacks.get(signal);
      if (fallback) fallback.attempted = true;
      try {
        const { account, release, onWorkerAcquired, pacingPlannedMs, pacingActualMs } = await scheduler.acquireFallbackAccountLease(
          accountId,
          family,
          sessionHash,
          signal,
        );
        return {
          account,
          release,
          onWorkerAcquired,
          ...(pacingPlannedMs !== undefined ? { pacingPlannedMs } : {}),
          ...(pacingActualMs !== undefined ? { pacingActualMs } : {}),
        };
      } catch (err) {
        return mapSchedulerError(err);
      }
    },
    reportSuccess(accountId, family, sessionHash, usage) {
      scheduler.recordSuccess(accountId, family, sessionHash, usage);
    },
    abandonSession(sessionHash, family) {
      scheduler.abandonSession(sessionHash, family);
    },
    reportFailure({
      accountId,
      family,
      status,
      reasonCode,
      errorMessage,
      rawError,
      accountImpact,
      isLocalRateLimit,
      errorSource,
      errorStage,
      retryAfterMs,
    }) {
      const retryAt = scheduler.recordFailure(accountId, family, {
        upstreamStatus: status,
        reasonCode,
        rawError: rawError ?? errorMessage,
        accountImpact,
        isLocalRateLimit,
        errorSource,
        errorStage,
        retryAfterMs,
      });
      if (retryAt !== undefined) {
        return { retryAfterSeconds: Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) };
      }
    },
  };
}

export function adaptWorkerPool(
  pool: AcpWorkerPool,
  onRelease?: (accountId: string) => void,
  onAcquire?: (accountId: string) => void,
  onThoughtOnly?: (signal: AbortSignal, accountId: string) => void,
): WorkerPoolLike {
  const releaseMap = new WeakMap<WorkerHandle, () => void>();
  return {
    async acquire({ account, sessionHash, model, request, stateless }) {
      const { worker, release } = stateless
        ? await pool.acquireWorker(account, model, request, sessionHash, { stateless: true })
        : pool.acquireWorker(account, model, request, sessionHash);
      onAcquire?.(account.id);
      const engine = (worker as { engine?: EngineKind }).engine;
      const handle: WorkerHandle = {
        id: `${account.id}:${sessionHash}`,
        accountId: account.id,
        ...(engine ? { engine } : {}),
        async generate(params) {
          const result = await worker.executePrompt(
            params.request,
            {
              onToolCall: (params as typeof params & { onToolCall?: () => void }).onToolCall,
              onPart: params.onChunk
                ? (part) => {
                    params.onChunk?.({
                      candidates: [{ content: { role: 'model', parts: [part] }, index: 0 }],
                    });
                  }
                : undefined,
            },
            params.signal,
          ).catch((err: unknown) => {
            if (params.signal && isEmptyOrThoughtOnlyError(err)) {
              onThoughtOnly?.(params.signal, account.id);
            }
            throw err;
          });
          return {
            candidates: [
              {
                content: { role: 'model', parts: result.parts },
                finishReason: result.finishReason,
                index: 0,
              },
            ],
            usageMetadata: result.usageMetadata,
            ...(typeof result.cacheHit === 'boolean' ? { cacheHit: result.cacheHit } : {}),
            ...(typeof result.cachedTokens === 'number' ? { cachedTokens: result.cachedTokens } : {}),
            timings: result.timings,
            modelSelection: result.modelSelection,
          };
        },
      };
      releaseMap.set(handle, release);
      return handle;
    },
    release(worker) {
      const fn = releaseMap.get(worker);
      if (fn) {
        releaseMap.delete(worker);
        fn();
        onRelease?.(worker.accountId);
      }
    },
  };
}

export interface AppOptions {
  geminiDeps?: GeminiHandlerDeps;
  accountManager?: AccountManager;
  webDistDir?: string;
  prewarm?: boolean;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export interface RequestServerLike {
  requestIP?: (req: Request) => { address?: string } | null | undefined;
}

const DIRECT_LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const FORBIDDEN_DIRECT_LOOPBACK_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'via',
  'origin',
  'referer',
  'cookie',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
] as const;

function isLoopbackRequest(req: Request, url: URL): boolean {
  const allowed = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  const urlHost = url.hostname.toLowerCase();
  if (!allowed.has(urlHost)) return false;
  const hostHeader = req.headers.get('host');
  if (hostHeader) {
    const parsedHost = hostHeader.trim().toLowerCase();
    const hostnameOnly = parsedHost.startsWith('[')
      ? parsedHost.slice(0, parsedHost.indexOf(']') + 1)
      : parsedHost.split(':')[0];
    if (!allowed.has(hostnameOnly)) return false;
  }
  return true;
}

function isDirectLoopbackRequest(req: Request, url: URL, server?: RequestServerLike): boolean {
  if (!isLoopbackRequest(req, url)) return false;
  const peerAddress = server?.requestIP?.(req)?.address;
  if (peerAddress !== undefined) {
    if (!DIRECT_LOOPBACK_IPS.has(peerAddress.trim().toLowerCase())) {
      return false;
    }
  }
  for (const header of FORBIDDEN_DIRECT_LOOPBACK_HEADERS) {
    if (req.headers.has(header)) {
      return false;
    }
  }
  return true;
}

export function createApp(options: AppOptions = {}) {
  const config = getConfig();
  const inFlightControllers = options.geminiDeps?.inFlightControllers ?? new Map<string, AbortController>();
  const accountManager = options.accountManager ?? new AccountManager();
  const mcpServer = options.geminiDeps?.workerPool ? null : new LoopbackMcpServer();
  let accountScheduler: AccountScheduler | null = null;
  let dualPool: DualEnginePool | null = null;
  const acpPool = options.geminiDeps?.workerPool
    ? null
    : new AcpWorkerPool({
        mcpServer: mcpServer!,
        agyPath: config.agyPath || undefined,
        softErrorCutoffMs: () => getConfig().softErrorCutoffMs,
        tryAcquireWorkerSpawn: (accountId) =>
          (accountScheduler ?? globalAccountScheduler).tryConsumeWorkerSpawn(accountId),
      });
  accountScheduler = options.geminiDeps?.scheduler
    ? null
    : new AccountScheduler({
        getActiveCount: acpPool ? (id) => dualPool?.getActiveCount(id) ?? 0 : undefined,
      });
  const thoughtFallbacks = new WeakMap<AbortSignal, ThoughtFallbackState>();
  function recordThoughtFallback(signal: AbortSignal, accountId: string): void {
    if (!thoughtFallbacks.get(signal)?.attempted) {
      thoughtFallbacks.set(signal, { accountId, attempted: false });
    }
  }
  const scheduler = options.geminiDeps?.scheduler ?? adaptScheduler(accountScheduler!, thoughtFallbacks);
  eventBus.setActiveCountProvider(acpPool ? (id) => dualPool?.getActiveCount(id) ?? 0 : undefined);
  const enrichAccount = (account: AccountRecord): AccountRecord =>
    dualPool ? { ...account, activeWorkers: dualPool.getActiveCount(account.id) } : account;
  const enrichAccounts = (accounts: AccountRecord[]): AccountRecord[] =>
    acpPool ? accounts.map(enrichAccount) : accounts;
  const emitAccountsIfSubscribed = () => {
    if (eventBus.subscriberCount > 0) {
      eventBus.emit('accounts', accountManager.listAccounts());
    }
  };
  let tuiPool: TuiWorkerPool | undefined;
  if (acpPool) {
    const adapter = adaptWorkerPool(
      acpPool,
      () => emitAccountsIfSubscribed(),
      () => emitAccountsIfSubscribed(),
      recordThoughtFallback,
    );
    tuiPool = new TuiWorkerPool({
      getConfig,
      dataRoot: getDataRoot(),
      mcpServer,
      tryAcquireWorkerSpawn: (accountId) =>
        (accountScheduler ?? globalAccountScheduler).tryConsumeWorkerSpawn(accountId),
    });
    dualPool = new DualEnginePool({
      ...adapter,
      getActiveCount: (id) => acpPool.getActiveCount(id),
      shutdownAll: () => acpPool.shutdownAll(),
    }, getConfig, tuiPool, { onThoughtOnly: recordThoughtFallback });
  }
  const workerPool = options.geminiDeps?.workerPool ?? dualPool!;

  let tuiOrphansSwept = false;
  const prewarm = async (): Promise<void> => {
    if (!acpPool) return;
    if (!tuiOrphansSwept) {
      tuiPool?.sweepOrphansForAccounts(options.accountManager?.listAccounts() ?? store.listAccounts());
      tuiOrphansSwept = true;
    }
    const readyAccounts = store
      .listAccounts()
      .filter((a) => a.status === 'ready' && isFullProAccount(a));
    if (readyAccounts.length === 0) return;
    await acpPool.ensurePrewarm(readyAccounts);
  };

  if (options.prewarm) {
    void prewarm();
  }

  let drainPromise: Promise<{ drained: boolean; cancelledPending: number; abortedInFlight: number }> | null = null;
  const drain = async (
    reason = 'Gateway restarting',
  ): Promise<{ drained: boolean; cancelledPending: number; abortedInFlight: number }> => {
    if (drainPromise) return drainPromise;
    drainPromise = Promise.resolve().then(async () => {
      let abortedInFlight = 0;
      const entries = Array.from(inFlightControllers.entries());
      inFlightControllers.clear();
      for (const [, controller] of entries) {
        if (!controller.signal.aborted) {
          abortedInFlight += 1;
          try {
            controller.abort(new Error(reason));
          } catch {
            // ignore abort errors
          }
        }
      }
      for (const [requestId] of entries) {
        eventBus.ensureRequestFinished(requestId, { state: 'failed', httpStatus: 503 });
      }
      const cancelledPending = mcpServer ? mcpServer.stop(reason) : 0;
      await dualPool?.shutdownAll();
      return { drained: true, cancelledPending, abortedInFlight };
    });
    return drainPromise;
  };

  const handleGemini = createGeminiHandler({
    ...options.geminiDeps,
    scheduler,
    workerPool,
    inFlightControllers,
  });
  const handleAnthropic = createAnthropicHandler({
    scheduler,
    workerPool,
    inFlightControllers,
  });
  const handleOpenAi = createOpenAiHandler({
    scheduler,
    workerPool,
    inFlightControllers,
  });
  const webDistDir = resolve(options.webDistDir ?? join(process.cwd(), 'web', 'dist'));

  async function fetch(req: Request, server?: RequestServerLike): Promise<Response> {
    try {
      return await routeRequest(req, server);
    } catch (err) {
      console.error('[agy-gemini-8048] unhandled error in fetch:', err);
      return Response.json(
        {
          error: 'Internal Server Error',
          message: err instanceof Error ? err.message : String(err),
        },
        { status: 500 },
      );
    }
  }

  async function routeRequest(req: Request, server?: RequestServerLike): Promise<Response> {
    const url = new URL(req.url);

    if (drainPromise && (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/v1beta/'))) {
      return Response.json({ error: 'Service Unavailable', message: 'Gateway is draining' }, { status: 503 });
    }

    try {
      if (url.pathname.startsWith('/v1beta')) {
        const res = await handleGemini(req, url);
        if (res) return res;
      }
      if (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens' ||
          url.pathname === '/v1/models') {
        const res = await handleAnthropic(req, url);
        if (res) return res;
      }
      if (url.pathname === '/v1/chat/completions') {
        const res = await handleOpenAi(req, url);
        if (res) return res;
      }
    } catch (err) {
      if (!(err instanceof ExclusiveModelBindingError)) throw err;
      const message = err.message;
      if (url.pathname.startsWith('/v1beta')) {
        return Response.json({ error: { code: 503, status: 'UNAVAILABLE', message } }, { status: 503 });
      }
      if (url.pathname === '/v1/chat/completions') {
        return Response.json({ error: { type: 'server_error', code: 'service_unavailable', message } }, { status: 503 });
      }
      return Response.json({ type: 'error', error: { type: 'overloaded_error', message } }, { status: 503 });
    }

    // 2. Management /api routes
    if (url.pathname.startsWith('/api/')) {
      // GET /api/events (SSE)
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const encoder = new TextEncoder();
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        let pingTimer: ReturnType<typeof setInterval> | null = null;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
            eventBus.subscribe(controller);
            pingTimer = setInterval(() => {
              try {
                const payload = JSON.stringify({ type: 'ping', data: { ts: Date.now() }, timestamp: Date.now() });
                controller.enqueue(encoder.encode(`event: ping\ndata: ${payload}\n\n`));
              } catch {
                if (pingTimer) clearInterval(pingTimer);
                if (controllerRef) eventBus.unsubscribe(controllerRef);
              }
            }, 15000);
          },
          cancel() {
            if (pingTimer) clearInterval(pingTimer);
            if (controllerRef) eventBus.unsubscribe(controllerRef);
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          },
        });
      }

      // GET /api/status
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const now = Date.now();
        const accounts = store.listAccounts();
        const cooldowns = store.listCooldowns(now);
        return Response.json({
          ok: true,
          uptimeMs: Math.floor(process.uptime() * 1000),
          accountsTotal: accounts.length,
          accountsReady: accounts.filter((a) => a.status === 'ready').length,
          activeCooldowns: cooldowns.length,
          inFlightRequests: inFlightControllers.size,
          subscribers: eventBus.subscriberCount,
          timestamp: now,
          engines: {
            defaultEngine: getConfig().defaultEngine,
            activeByEngine: dualPool?.getActiveByEngine() ?? { acp: 0, tui: 0 },
            tuiReady: dualPool?.isTuiReady() ?? false,
          },
        });
      }

      // POST /api/drain
      if (req.method === 'POST' && url.pathname === '/api/drain') {
        if (!isLoopbackRequest(req, url)) {
          return Response.json({ error: 'Forbidden: loopback host required' }, { status: 403 });
        }
        const body = (await req.json().catch(() => ({}))) as { reason?: unknown };
        const reason =
          typeof body?.reason === 'string' && body.reason.trim()
            ? body.reason.trim()
            : 'Gateway restarting';
        const stats = await drain(reason);
        return Response.json({ ok: true, ...stats });
      }

      // GET /api/accounts
      if (req.method === 'GET' && url.pathname === '/api/accounts') {
        return Response.json(enrichAccounts(accountManager.listAccounts()));
      }

      // GET /api/accounts/exits
      if (req.method === 'GET' && url.pathname === '/api/accounts/exits') {
        const accounts = accountManager.listAccounts();
        return Response.json(aggregateExits(accounts));
      }

      // POST /api/accounts
      if (req.method === 'POST' && url.pathname === '/api/accounts') {
        const parsed = await parseJsonObject(req);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;

        if (body.engineOverride !== undefined && body.engineOverride !== null && body.engineOverride !== 'acp' && body.engineOverride !== 'tui') {
          return Response.json({ error: 'engineOverride must be acp, tui or null' }, { status: 400 });
        }

        for (const field of ['id', 'label', 'email', 'source', 'homeDir', 'proxyUrl'] as const) {
          if (field in body && body[field] !== undefined && typeof body[field] !== 'string') {
            return Response.json({ error: `${field} must be a string` }, { status: 400 });
          }
        }
        if ('status' in body && body.status !== undefined) {
          if (
            typeof body.status !== 'string' ||
            !VALID_ACCOUNT_STATUSES.has(body.status as AccountStatus)
          ) {
            return Response.json(
              { error: 'status must be one of ready, disabled, auth_required, restricted' },
              { status: 400 },
            );
          }
        }
        if ('tier' in body && body.tier !== undefined && body.tier !== 'pro' && body.tier !== 'standard') {
          return Response.json({ error: "tier must be 'pro' or 'standard'" }, { status: 400 });
        }
        if ('concurrencyLimit' in body && body.concurrencyLimit !== undefined) {
          if (
            typeof body.concurrencyLimit !== 'number' ||
            !Number.isInteger(body.concurrencyLimit) ||
            body.concurrencyLimit < 1 ||
            body.concurrencyLimit > 64
          ) {
            return Response.json(
              { error: 'concurrencyLimit must be an integer between 1 and 64' },
              { status: 400 },
            );
          }
        }

        const label =
          typeof body.label === 'string' && body.label.length > 0
            ? body.label
            : typeof body.email === 'string' && body.email.length > 0
              ? body.email
              : `account-${randomUUID().slice(0, 6)}`;

        const account = accountManager.createAccount({
          id: body.id as string | undefined,
          engineOverride: body.engineOverride as EngineKind | null | undefined,
          label,
          email: body.email as string | undefined,
          source: body.source as string | undefined,
          homeDir: body.homeDir as string | undefined,
          proxyUrl: body.proxyUrl as string | undefined,
          status: (body.status as AccountStatus | undefined) ?? 'ready',
          tier: (body.tier as AccountTier | undefined) ?? 'standard',
          concurrencyLimit: body.concurrencyLimit as number | undefined,
        });
        eventBus.emit('accounts', accountManager.listAccounts());
        return Response.json(enrichAccount(account), { status: 201 });
      }

      // POST /api/accounts/import-local
      if (req.method === 'POST' && url.pathname === '/api/accounts/import-local') {
        const imported = accountManager.importLocalAccounts();
        const accounts = enrichAccounts(accountManager.listAccounts());
        eventBus.emit('accounts', accounts);
        return Response.json({ imported: imported.length, accounts });
      }

      // POST /api/accounts/import-tokens
      if (req.method === 'POST' && url.pathname === '/api/accounts/import-tokens') {
        const body = (await req.json().catch(() => ({}))) as {
          tokens?: string;
          proxyUrl?: string;
        };
        if (!body.tokens || typeof body.tokens !== 'string') {
          return Response.json({ error: 'tokens string is required' }, { status: 400 });
        }
        const result = await accountManager.importRefreshTokens(body.tokens, {
          proxyUrl: body.proxyUrl,
        });
        return Response.json(result);
      }

      // POST /api/accounts/sync-oauth-token
      if (req.method === 'POST' && url.pathname === '/api/accounts/sync-oauth-token') {
        if (!isDirectLoopbackRequest(req, url, server)) {
          return Response.json(
            { error: 'Forbidden: direct loopback host required' },
            { status: 403 },
          );
        }
        const parsed = await parseJsonObject(req);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;

        if (typeof body.refreshToken !== 'string' || !body.refreshToken.trim()) {
          return Response.json({ error: 'refreshToken must be a non-empty string' }, { status: 400 });
        }
        for (const field of ['accessToken', 'idToken', 'email', 'proxyUrl'] as const) {
          if (field in body && body[field] !== undefined && typeof body[field] !== 'string') {
            return Response.json({ error: `${field} must be a string` }, { status: 400 });
          }
        }
        if ('expiresIn' in body && body.expiresIn !== undefined) {
          if (
            typeof body.expiresIn !== 'number' ||
            !Number.isFinite(body.expiresIn) ||
            body.expiresIn < 0
          ) {
            return Response.json(
              { error: 'expiresIn must be a non-negative finite number' },
              { status: 400 },
            );
          }
        }

        try {
          const result = await accountManager.syncDesktopOAuthToken({
            refreshToken: body.refreshToken,
            accessToken: body.accessToken as string | undefined,
            expiresIn: body.expiresIn as number | undefined,
            idToken: body.idToken as string | undefined,
            email: body.email as string | undefined,
            proxyUrl: body.proxyUrl as string | undefined,
          });
          return Response.json(result);
        } catch (err) {
          if (err instanceof OAuthRefreshError) {
            if (err.kind === 'permanent') {
              return Response.json(
                { error: 'Refresh token expired or revoked', code: 'REFRESH_TOKEN_EXPIRED' },
                { status: 400 },
              );
            }
            if (err.kind === 'transient') {
              return Response.json(
                { error: 'Upstream OAuth service unavailable', code: 'OAUTH_UPSTREAM_UNAVAILABLE' },
                { status: 502 },
              );
            }
            return Response.json(
              { error: 'Upstream OAuth request rejected', code: 'OAUTH_UPSTREAM_REJECTED' },
              { status: 502 },
            );
          }
          if (err instanceof OAuthIdentityVerificationError) {
            return Response.json(
              { error: 'Unable to verify Google account identity', code: 'OAUTH_IDENTITY_UNVERIFIED' },
              { status: 502 },
            );
          }
          return Response.json(
            { error: 'Failed to sync OAuth token', code: 'OAUTH_SYNC_FAILED' },
            { status: 500 },
          );
        }
      }

      // POST /api/accounts/detect-tiers
      if (req.method === 'POST' && url.pathname === '/api/accounts/detect-tiers') {
        const result = await accountManager.detectAllAccountTiers();
        eventBus.emit('accounts', accountManager.listAccounts());
        return Response.json(result);
      }

      // POST /api/accounts/check-oauth
      if (req.method === 'POST' && url.pathname === '/api/accounts/check-oauth') {
        const rawText = await req.text().catch(() => '');
        let body: Record<string, unknown> = {};
        if (rawText.trim()) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            return Response.json({ error: 'Invalid JSON request body' }, { status: 400 });
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ error: 'Request body must be a JSON object' }, { status: 400 });
          }
          body = parsed as Record<string, unknown>;
        }

        if (
          'includeDisabled' in body &&
          body.includeDisabled !== undefined &&
          typeof body.includeDisabled !== 'boolean'
        ) {
          return Response.json({ error: 'includeDisabled must be a boolean' }, { status: 400 });
        }
        if ('concurrency' in body && body.concurrency !== undefined) {
          if (
            typeof body.concurrency !== 'number' ||
            !Number.isInteger(body.concurrency) ||
            body.concurrency < 1 ||
            body.concurrency > 8
          ) {
            return Response.json(
              { error: 'concurrency must be an integer between 1 and 8' },
              { status: 400 },
            );
          }
        }

        const result = await accountManager.checkAllOAuthTokens({
          includeDisabled: body.includeDisabled === true,
          concurrency: typeof body.concurrency === 'number' ? body.concurrency : undefined,
        });
        return Response.json(result);
      }

      // POST /api/accounts/quota/refresh-all
      if (req.method === 'POST' && url.pathname === '/api/accounts/quota/refresh-all') {
        const result = await accountManager.refreshAllQuotas();
        return Response.json(result);
      }

      // GET /api/accounts/chrome-profiles
      if (req.method === 'GET' && url.pathname === '/api/accounts/chrome-profiles') {
        return Response.json(scanChromeProfiles());
      }

      // POST /api/accounts/chrome-oauth
      if (req.method === 'POST' && url.pathname === '/api/accounts/chrome-oauth') {
        const body = (await req.json().catch(() => ({}))) as {
          profiles?: ChromeOAuthProfileRequest[];
        };
        if (!Array.isArray(body.profiles)) {
          return Response.json({ error: 'profiles array is required' }, { status: 400 });
        }
        try {
          const result = await authorizeChromeProfiles(body.profiles, { accountManager });
          return Response.json(result);
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 400 }
          );
        }
      }

      // Account-specific routes: /api/accounts/:id/...
      const accMatch = url.pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(.*))?$/);
      if (accMatch) {
        const decodedAccountId = safeDecodeParam(accMatch[1]);
        if (!decodedAccountId.ok) return decodedAccountId.response;
        const accountId = decodedAccountId.value;
        const subPath = accMatch[2] || '';

        if (req.method === 'PUT' && !subPath) {
          const existing = accountManager.getAccount(accountId);
          if (!existing) return Response.json({ error: 'Account not found' }, { status: 404 });
          const parsed = await parseJsonObject(req);
          if (!parsed.ok) return parsed.response;
          const patch = parsed.data;

          if (patch.engineOverride !== undefined && patch.engineOverride !== null && patch.engineOverride !== 'acp' && patch.engineOverride !== 'tui') {
            return Response.json({ error: 'engineOverride must be acp, tui or null' }, { status: 400 });
          }

          for (const field of [
            'label',
            'email',
            'source',
            'homeDir',
            'proxyUrl',
            'statusReason',
          ] as const) {
            if (field in patch && patch[field] !== undefined && typeof patch[field] !== 'string') {
              return Response.json({ error: `${field} must be a string` }, { status: 400 });
            }
          }
          if ('status' in patch && patch.status !== undefined) {
            if (
              typeof patch.status !== 'string' ||
              !VALID_ACCOUNT_STATUSES.has(patch.status as AccountStatus)
            ) {
              return Response.json(
                { error: 'status must be one of ready, disabled, auth_required, restricted' },
                { status: 400 },
              );
            }
          }
          if (
            'tier' in patch &&
            patch.tier !== undefined &&
            patch.tier !== 'pro' &&
            patch.tier !== 'standard'
          ) {
            return Response.json({ error: "tier must be 'pro' or 'standard'" }, { status: 400 });
          }
          if ('concurrencyLimit' in patch && patch.concurrencyLimit !== undefined) {
            if (
              typeof patch.concurrencyLimit !== 'number' ||
              !Number.isInteger(patch.concurrencyLimit) ||
              patch.concurrencyLimit < 1 ||
              patch.concurrencyLimit > 64
            ) {
              return Response.json(
                { error: 'concurrencyLimit must be an integer between 1 and 64' },
                { status: 400 },
              );
            }
          }

          let modelAccessRule = existing.modelAccessRule;
          if ('modelAccessRule' in patch) {
            try {
              modelAccessRule = normalizeModelAccessRule(patch.modelAccessRule);
            } catch (err) {
              return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
            }
          }

          const nextStatus =
            patch.status !== undefined ? (patch.status as AccountStatus) : existing.status;
          const nextStatusReason =
            patch.statusReason !== undefined
              ? (patch.statusReason as string)
              : nextStatus === 'ready' && patch.status === 'ready'
                ? ''
                : existing.statusReason;
          const updated: AccountRecord = {
            ...existing,
            label: patch.label !== undefined ? (patch.label as string) : existing.label,
            email: patch.email !== undefined ? (patch.email as string) : existing.email,
            source: patch.source !== undefined ? (patch.source as string) : existing.source,
            homeDir: patch.homeDir !== undefined ? (patch.homeDir as string) : existing.homeDir,
            proxyUrl: patch.proxyUrl !== undefined ? (patch.proxyUrl as string) : existing.proxyUrl,
            status: nextStatus,
            statusReason: nextStatusReason,
            modelAccessRule,
            engineOverride: patch.engineOverride !== undefined ? patch.engineOverride as EngineKind | null : existing.engineOverride,
            tier: patch.tier !== undefined ? (patch.tier as AccountTier) : existing.tier,
            concurrencyLimit:
              patch.concurrencyLimit !== undefined
                ? (patch.concurrencyLimit as number)
                : existing.concurrencyLimit,
            id: existing.id,
            updatedAt: Date.now(),
          };
          store.upsertAccount(updated);
          const becameReady = patch.status === 'ready' && existing.status !== 'ready';
          const credentialsChanged = updated.homeDir !== existing.homeDir;
          const proxyChanged = resolveEffectiveProxy(updated.proxyUrl) !== resolveEffectiveProxy(existing.proxyUrl);
          if (becameReady || credentialsChanged || proxyChanged) {
            if (accountScheduler) {
              accountScheduler.clearCooldown(accountId, '*', 'global');
              if (becameReady) {
                for (const cd of store.listCooldowns(Date.now())) {
                  if (cd.accountId === accountId && RESTRICTION_COOLDOWN_REASONS.has(cd.reason)) {
                    if (cd.scopeType === 'global') {
                      accountScheduler.clearCooldown(cd.accountId, '*', 'global');
                    } else if (cd.scopeType === 'family') {
                      const cleared = accountScheduler.clearCooldown(cd.accountId, cd.family, 'family');
                      if (!cleared && store.deleteCooldown(cd.accountId, cd.family, cd.scopeType)) {
                        eventBus.emit('cooldowns', store.listCooldowns(Date.now()));
                      }
                    } else if (store.deleteCooldown(cd.accountId, cd.family, cd.scopeType)) {
                      eventBus.emit('cooldowns', store.listCooldowns(Date.now()));
                    }
                  }
                }
              }
            } else {
              let deleted = store.deleteCooldown(accountId, '*', 'global');
              if (becameReady) {
                for (const cd of store.listCooldowns(Date.now())) {
                  if (cd.accountId === accountId && RESTRICTION_COOLDOWN_REASONS.has(cd.reason)) {
                    if (store.deleteCooldown(cd.accountId, cd.family, cd.scopeType)) {
                      deleted = true;
                    }
                  }
                }
              }
              if (deleted) {
                eventBus.emit('cooldowns', store.listCooldowns(Date.now()));
              }
            }
          }
          eventBus.emit('accounts', accountManager.listAccounts());
          return Response.json(enrichAccount(updated));
        }

        if (req.method === 'DELETE' && !subPath) {
          accountManager.deleteAccount(accountId);
          eventBus.emit('accounts', accountManager.listAccounts());
          return Response.json({ ok: true });
        }

        if (req.method === 'POST' && subPath === 'login') {
          const existing = accountManager.getAccount(accountId);
          if (!existing) return Response.json({ error: 'Account not found' }, { status: 404 });
          const result = await accountManager.triggerCliLogin(accountId);
          const updated = accountManager.getAccount(accountId) ?? existing;
          eventBus.emit('accounts', accountManager.listAccounts());
          return Response.json({ ok: result.ok, message: result.message, account: enrichAccount(updated) });
        }

        if (req.method === 'POST' && subPath === 'refresh') {
          const body = (await req.json().catch(() => ({}))) as { clearRestriction?: unknown } | null;
          const clearRestriction = body?.clearRestriction === true;
          const updated = await accountManager.refreshAccount(accountId, { clearRestriction });
          if (!updated) return Response.json({ error: 'Account not found' }, { status: 404 });
          eventBus.emit('accounts', accountManager.listAccounts());
          return Response.json(enrichAccount(updated));
        }

        if (req.method === 'POST' && subPath === 'quota') {
          const updated = await accountManager.refreshAccountQuota(accountId);
          if (!updated) return Response.json({ error: 'Account not found' }, { status: 404 });
          return Response.json(enrichAccount(updated));
        }

        if (req.method === 'POST' && subPath === 'open-url') {
          const body = (await req.json().catch(() => ({}))) as { url?: unknown };
          const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
          if (!rawUrl || /[\r\n\0]/.test(rawUrl) || !/^https?:\/\//i.test(rawUrl)) {
            return Response.json(
              { error: 'Valid http:// or https:// url is required' },
              { status: 400 }
            );
          }
          const existing = store.getAccount(accountId);
          if (!existing) {
            return Response.json({ error: 'Account not found' }, { status: 404 });
          }
          try {
            const result = openUrlInAccountChrome(existing.email || '', rawUrl);
            return Response.json(result);
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 400 }
            );
          }
        }

        const cdMatch = subPath.match(/^cooldowns\/(.+)$/);
        if (req.method === 'DELETE' && cdMatch) {
          const decodedScope = safeDecodeParam(cdMatch[1]);
          if (!decodedScope.ok) return decodedScope.response;
          const scope = decodedScope.value;
          const colonIdx = scope.lastIndexOf(':');
          const family = colonIdx >= 0 ? scope.slice(0, colonIdx) : scope;
          const scopeType =
            colonIdx >= 0
              ? scope.slice(colonIdx + 1)
              : scope === 'global'
                ? 'global'
                : 'family';
          const normalizedScopeType = scopeType === 'global' ? 'global' : 'family';
          let deleted = false;
          if (accountScheduler) {
            deleted = accountScheduler.clearCooldown(
              accountId,
              normalizedScopeType === 'global' ? '*' : family,
              normalizedScopeType,
            );
          } else {
            deleted = store.deleteCooldown(
              accountId,
              normalizedScopeType === 'global' ? '*' : family,
              normalizedScopeType,
            );
            if (deleted) {
              eventBus.emit('cooldowns', store.listCooldowns(Date.now()));
              options.geminiDeps?.scheduler?.releaseSlot?.(accountId);
            }
          }
          return Response.json({ ok: true, deleted });
        }
      }

      // GET /api/cooldowns
      if (req.method === 'GET' && url.pathname === '/api/cooldowns') {
        return Response.json(store.listCooldowns(Date.now()));
      }

      // GET /api/requests
      if (req.method === 'GET' && url.pathname === '/api/requests') {
        const rawLimit = url.searchParams.get('limit');
        let limit = 100;
        if (rawLimit !== null && rawLimit !== '') {
          const parsed = Number(rawLimit);
          if (!Number.isInteger(parsed) || parsed < 1) {
            return Response.json({ error: 'limit must be a positive integer' }, { status: 400 });
          }
          limit = Math.min(parsed, 1000);
        }
        return Response.json(eventBus.getRecentRequests(limit));
      }

      // POST /api/requests/:id/cancel
      const cancelMatch = url.pathname.match(/^\/api\/requests\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const decodedRequestId = safeDecodeParam(cancelMatch[1]);
        if (!decodedRequestId.ok) return decodedRequestId.response;
        const requestId = decodedRequestId.value;
        const controller = inFlightControllers.get(requestId);
        if (controller) {
          if (!controller.signal.aborted) {
            controller.abort();
            return Response.json({ ok: true, cancelled: true });
          }
          eventBus.ensureRequestFinished(requestId, { state: 'cancelled', httpStatus: 499 });
          inFlightControllers.delete(requestId);
          return Response.json({ ok: true, cancelled: true, forced: true });
        }
        const existing = eventBus.getRequest(requestId);
        if (existing && existing.state === 'running') {
          eventBus.finishRequest(requestId, { state: 'cancelled', httpStatus: 499 });
          return Response.json({ ok: true, cancelled: true, reconciled: true });
        }
        if (existing) {
          return Response.json({
            ok: true,
            cancelled: false,
            alreadyFinished: true,
            state: existing.state,
          });
        }
        return Response.json(
          { ok: false, cancelled: false, error: 'Request not found' },
          { status: 404 },
        );
      }

      // The 8046 console proxies this read-only catalog after console authentication.
      if (req.method === 'GET' && url.pathname === '/api/models/catalog') {
        return Response.json({ models: await discoverAgyModels(isForceRefresh(url)) });
      }

      // GET /api/models/limits
      if (req.method === 'GET' && url.pathname === '/api/models/limits') {
        const limits = store.getConfigValue<ModelLimitsMap>('model_limits') ?? {};
        return Response.json({ limits });
      }

      // PUT /api/models/:id/limits
      const modelLimitsMatch = url.pathname.match(/^\/api\/models\/([^/]+)\/limits$/);
      if (req.method === 'PUT' && modelLimitsMatch) {
        const decodedModelId = safeDecodeParam(modelLimitsMatch[1]);
        if (!decodedModelId.ok) return decodedModelId.response;
        const modelId = decodedModelId.value;
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return Response.json({ error: 'Invalid JSON request body' }, { status: 400 });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return Response.json({ error: 'Request body must be a JSON object' }, { status: 400 });
        }

        const record = body as Record<string, unknown>;
        const parseLimitField = (
          field: 'inputTokenLimit' | 'outputTokenLimit'
        ): { ok: true; value?: number } | { ok: false; error: string } => {
          const raw = record[field];
          if (raw === undefined || raw === null || raw === '') {
            return { ok: true, value: undefined };
          }
          if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
            return { ok: true, value: raw };
          }
          return {
            ok: false,
            error: `${field} must be a positive integer, null, or empty`,
          };
        };

        const inputParsed = parseLimitField('inputTokenLimit');
        if (!inputParsed.ok) {
          return Response.json({ error: inputParsed.error }, { status: 400 });
        }
        const outputParsed = parseLimitField('outputTokenLimit');
        if (!outputParsed.ok) {
          return Response.json({ error: outputParsed.error }, { status: 400 });
        }

        const allLimits: ModelLimitsMap = {
          ...(store.getConfigValue<ModelLimitsMap>('model_limits') ?? {}),
        };
        const updatedEntry: ModelLimitEntry = {};
        if (inputParsed.value !== undefined) {
          updatedEntry.inputTokenLimit = inputParsed.value;
        }
        if (outputParsed.value !== undefined) {
          updatedEntry.outputTokenLimit = outputParsed.value;
        }

        if (Object.keys(updatedEntry).length === 0) {
          delete allLimits[modelId];
          store.setConfigValue('model_limits', allLimits);
          return Response.json({ ok: true, model: modelId, limits: null });
        }

        allLimits[modelId] = updatedEntry;
        store.setConfigValue('model_limits', allLimits);
        return Response.json({ ok: true, model: modelId, limits: updatedEntry });
      }

      // GET /api/config
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return Response.json(getManagementConfig());
      }

      // PUT /api/config
      if (req.method === 'PUT' && url.pathname === '/api/config') {
        const parsed = await parseJsonObject(req);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;
        for (const field of ['apiKey', 'defaultProxy'] as const) {
          if (field in body && typeof (body as Record<string, unknown>)[field] !== 'string') {
            return Response.json({ error: `${field} must be a string` }, { status: 400 });
          }
        }
        const patch = body as Partial<GatewayConfig>;
        try {
          validateSensitiveFilterPatch(body as Record<string, unknown>);
          validateRiskControlPatch(body as Record<string, unknown>);
          validateEngineConfigPatch(body as Record<string, unknown>);
          if ('modelAccountBindings' in patch) {
            patch.modelAccountBindings = normalizeModelAccountBindings(patch.modelAccountBindings);
          }
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 400 },
          );
        }
        updateConfig(patch);
        tuiPool?.dropMismatchedMinimalSpares(resolveTuiMinimalMode(getConfig()));
        const pub = getManagementConfig();
        eventBus.emit('config', pub);
        return Response.json(pub);
      }

      // GET /api/metrics
      if (req.method === 'GET' && url.pathname === '/api/metrics') {
        const now = Date.now();
        const requests = eventBus.getRecentRequests(500);
        const total = requests.length;
        const completed = requests.filter((r) => r.state === 'completed').length;
        const failed = requests.filter((r) => r.state === 'failed').length;
        const successRate = total > 0 ? completed / total : 1;

        const firstEventLatencies = requests
          .flatMap((r) => r.attempts.map((a) => a.phaseTimingsMs.firstEvent))
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
          .sort((a, b) => a - b);

        const cooldowns = store.listCooldowns(now);
        const cooledAccounts = new Set(cooldowns.map((c) => c.accountId)).size;

        // 1-minute buckets for last 15 minutes
        const bucketMs = 60_000;
        const bucketCount = 15;
        const startBucket = Math.floor(now / bucketMs) * bucketMs - (bucketCount - 1) * bucketMs;
        const buckets = Array.from({ length: bucketCount }, (_, i) => ({
          ts: startBucket + i * bucketMs,
          total: 0,
          success: 0,
          failed: 0,
        }));

        for (const r of requests) {
          const idx = Math.floor((r.startedAt - startBucket) / bucketMs);
          if (idx >= 0 && idx < bucketCount) {
            buckets[idx].total += 1;
            if (r.state === 'completed') buckets[idx].success += 1;
            else if (r.state === 'failed') buckets[idx].failed += 1;
          }
        }

        return Response.json({
          totalRequests: total,
          completedRequests: completed,
          failedRequests: failed,
          successRate,
          firstEventP50Ms: percentile(firstEventLatencies, 50),
          firstEventP95Ms: percentile(firstEventLatencies, 95),
          cooledAccounts,
          buckets,
        });
      }

      return Response.json({ error: 'API endpoint not found' }, { status: 404 });
    }

    // 3. Static hosting for web/dist
    if (existsSync(webDistDir)) {
      const safePath = url.pathname === '/' ? '/index.html' : url.pathname;
      const candidate = resolve(webDistDir, `.${safePath}`);
      if (candidate.startsWith(webDistDir) && existsSync(candidate) && statSync(candidate).isFile()) {
        const ext = extname(candidate).toLowerCase();
        return new Response(Bun.file(candidate), {
          headers: { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' },
        });
      }
      const indexHtml = join(webDistDir, 'index.html');
      if (existsSync(indexHtml)) {
        return new Response(Bun.file(indexHtml), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
    }

    return new Response('Not Found', { status: 404 });
  }

  return { fetch, prewarm, drain };
}

let processErrorGuardsInstalled = false;

export function isBenignPipeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && /epipe|broken pipe/i.test(err);
  }
  const record = err as { code?: unknown; errno?: unknown; message?: unknown };
  if (record.code === 'EPIPE' || record.errno === -32) {
    return true;
  }
  if (typeof record.message === 'string' && /epipe|broken pipe/i.test(record.message)) {
    return true;
  }
  return false;
}

export function installProcessErrorGuards(): void {
  if (processErrorGuardsInstalled) return;
  processErrorGuardsInstalled = true;

  process.on('uncaughtException', (err: Error) => {
    if (isBenignPipeError(err)) {
      console.warn(
        `[agy-gemini-8048] ignored benign EPIPE uncaughtException ts=${new Date().toISOString()} message=${err.message}`,
      );
      return;
    }
    console.error(
      `[agy-gemini-8048] fatal uncaughtException ts=${new Date().toISOString()}`,
      err,
    );
    process.exit(1);
  });

  process.on('unhandledRejection', (reason: unknown) => {
    if (isBenignPipeError(reason)) {
      const message = reason instanceof Error ? reason.message : String(reason);
      console.warn(
        `[agy-gemini-8048] ignored benign EPIPE unhandledRejection ts=${new Date().toISOString()} message=${message}`,
      );
      return;
    }
    console.error(
      `[agy-gemini-8048] fatal unhandledRejection ts=${new Date().toISOString()}`,
      reason,
    );
  });
}

export function isAuthRecoveryPollingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGY_ENABLE_AUTH_RECOVERY_POLLING === 'true';
}

if (import.meta.main) {
  installProcessErrorGuards();
  void new AccountManager()
    .syncMissingAccountEmails()
    .then((n: number) => {
      if (n > 0) console.log(`[agy-gemini-8048] synced missing emails for ${n} account(s)`);
    })
    .catch((err) => {
      console.error('[agy-gemini-8048] failed to sync missing account emails:', err);
    });
  const startupOAuthTimer = setTimeout(() => {
    void new AccountManager()
      .checkAllOAuthTokens({ includeDisabled: false })
      .then((res) => {
        console.log(
          `[agy-gemini-8048] startup OAuth check: total=${res.total} valid=${res.valid} expired=${res.expired} missing=${res.missing} transient=${res.transient} changed=${res.changed}`,
        );
      })
      .catch((err) => {
        console.error('[agy-gemini-8048] startup OAuth check failed:', err);
      });
  }, 2000);
  if (typeof startupOAuthTimer.unref === 'function') startupOAuthTimer.unref();
  const config = getConfig();
  const reconciled = eventBus.reconcileOrphanRunningRequests();
  if (reconciled > 0) {
    console.log(`[agy-gemini-8048] reconciled ${reconciled} orphan running request(s) from previous process`);
  }
  const app = createApp();
  const server = Bun.serve({
    hostname: config.host || '127.0.0.1',
    port: config.port,
    idleTimeout: 255,
    fetch: (req, srv) => app.fetch(req, srv),
  });
  console.log(`[agy-gemini-8048] listening on http://${server.hostname}:${server.port}`);
  void app.prewarm().catch((err) => {
    console.error('[agy-gemini-8048] prewarm failed:', err);
  });

  let authRecoveryTimer: ReturnType<typeof setInterval> | undefined;
  if (isAuthRecoveryPollingEnabled()) {
    // 认证自愈：出口网络恢复后，把因认证失败被下线的账号重新拉回可用池，
    // 避免网络抖动一次就把整池账号留在 auth_required。
    const authRecoveryManager = new AccountManager();
    let authRecoveryInFlight = false;
    authRecoveryTimer = setInterval(async () => {
      if (authRecoveryInFlight) return;
      authRecoveryInFlight = true;
      try {
        const pending = store.listAccounts().filter((account) => account.status === 'auth_required');
        for (const account of pending) {
          try {
            await authRecoveryManager.refreshAccount(account.id);
          } catch {
            // 刷新失败就等下一轮，不影响主服务
          }
        }
      } catch (err) {
        console.error('[agy-gemini-8048] auth recovery failed:', err);
      } finally {
        authRecoveryInFlight = false;
      }
    }, 10 * 60_000);
    authRecoveryTimer.unref?.();
  }

  let shuttingDown = false;
  const handleShutdown = (signalName: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[agy-gemini-8048] received ${signalName}, draining...`);
    clearTimeout(startupOAuthTimer);
    if (authRecoveryTimer) clearInterval(authRecoveryTimer);
    const forceExitTimer = setTimeout(() => {
      console.error('[agy-gemini-8048] graceful shutdown timed out after 5000ms, forcing exit');
      process.exit(1);
    }, 5000);
    if (typeof forceExitTimer.unref === 'function') {
      forceExitTimer.unref();
    }
    void app
      .drain('Gateway shutting down')
      .catch((err) => {
        console.error('[agy-gemini-8048] error during drain:', err);
      })
      .finally(() => {
        server.stop(true);
        try {
          store.close();
        } catch (err) {
          console.error('[agy-gemini-8048] error closing store:', err);
        }
        clearTimeout(forceExitTimer);
        process.exit(0);
      });
  };

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
}
