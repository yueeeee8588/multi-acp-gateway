import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { LoopbackMcpServer } from '../acp/loopback-mcp';
import { ParkedTurnManager, PendingQuestionManager } from './mcp-bridge';
import { WorkerError } from '../engine/errors';
import type { TuiPoolLike } from '../engine/dual-pool';
import type { WorkerHandle, WorkerPoolLike } from '../gemini/handler';
import type { AccountRecord, GatewayConfig } from '../types';
import { TuiConversationStore } from './conversation-store';
import { forgetConversation, sweepOrphanTuiConversations } from './live-db';
import { createTuiSpare, TuiSessionWorker, type TuiSpare, type TuiWarmRequest } from './worker';

type SpareKeyParts = Pick<TuiWarmRequest, 'agyBin' | 'fingerprint' | 'model' | 'toolsHash' | 'conversationId' | 'proxyUrl' | 'minimalMode'> & { account: Pick<AccountRecord, 'homeDir'> };
export function computeSpareKey({ agyBin, fingerprint, account, model, toolsHash, conversationId, proxyUrl, minimalMode }: SpareKeyParts): string {
  return createHash('sha256').update(JSON.stringify([agyBin, fingerprint, account.homeDir, model, toolsHash, conversationId ?? '', proxyUrl ?? '', Boolean(minimalMode)])).digest('hex');
}

const sparePriority = (request: TuiWarmRequest) => request.priority ?? (request.conversationId ? 2 : 0);
const DEFAULT_SPARE_IDLE_MS = 3_600_000;
export const TUI_BOOT_TIMEOUT_MS = 60_000;
export type SpareMissReason =
  | 'no_entry'
  | 'account_mismatch'
  | 'start_failed'
  | 'not_alive'
  | 'expired'
  | 'aborted';
type SpareEntry = {
  started: Promise<TuiSpare>; controller: AbortController; timer: ReturnType<typeof setTimeout>;
  accountId: string; conversationId?: string; toolsHash: string; proxyUrl?: string; minimalMode: boolean; createdAt: number; priority?: number; lastUsedAt: number;
};
type PoolOptions = {
  getConfig: () => GatewayConfig; dataRoot: string; mcpServer?: LoopbackMcpServer | null;
  tryAcquireWorkerSpawn?: (accountId: string) => boolean; createSpare?: typeof createTuiSpare;
  forgetConversation?: (...args: Parameters<typeof forgetConversation>) => boolean | void;
};

export class TuiWorkerPool implements TuiPoolLike {
  readonly parkedTurns = new ParkedTurnManager();
  readonly pendingQuestions = new PendingQuestionManager();
  readonly conversationStore: TuiConversationStore;
  private readonly active = new Map<string, number>();
  private readonly workers = new Set<TuiSessionWorker>();
  private readonly spares = new Map<string, SpareEntry>();
  private readonly taking = new Map<SpareEntry, Promise<void>>();
  private readonly leaving = new Map<Promise<void>, string | undefined>();
  private readonly barriers = new Map<string, Map<string, Promise<void>>>();
  // The same lease travels with the process when a turn is parked and claimed.
  private readonly leases = new Map<string, Map<string, number>>();
  private readonly homes = new Map<string, string>();
  private readonly pendingForgets = new Map<string, Set<string>>();
  private readonly disposingAccounts = new Set<string>();
  private readonly convWorkspacesDir: string;
  private maxOverride?: number;
  private stopped = false;

  constructor(private readonly opts: PoolOptions) {
    this.convWorkspacesDir = join(opts.dataRoot, 'tui-conv-workspaces');
    this.conversationStore = new TuiConversationStore(opts.dataRoot, true, (accountId, ids) => {
      for (const id of ids) this.scheduleForget(accountId, id);
    });
  }

  isReady(): boolean { return !this.stopped; }
  getActiveCount(accountId: string): number { return this.active.get(accountId) ?? 0; }
  private limit(): number {
    const max = this.maxOverride ?? this.opts.getConfig().tuiSparesMax ?? 2;
    return Number.isFinite(max) ? Math.min(4, Math.max(0, Math.floor(max))) : 0;
  }
  private spareIdleMs(): number {
    const ms = this.opts.getConfig().tuiSpareIdleMs;
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_SPARE_IDLE_MS;
  }
  setSparesMax(max: number): void {
    this.maxOverride = Number.isFinite(max) ? Math.min(4, Math.max(0, Math.floor(max))) : 0;
    this.trimSpares(this.limit());
  }

  trackLeaving(task: Promise<void>, accountId?: string, conversationId?: string): Promise<void> {
    const byId = accountId && conversationId ? this.barriers.get(accountId) ?? new Map<string, Promise<void>>() : undefined;
    const prior = conversationId ? byId?.get(conversationId) : undefined;
    // A caller can register a second disposal before the first completes.
    const ready = (prior ? Promise.allSettled([prior, task]) : Promise.allSettled([task])).then(() => {});
    if (byId && accountId && conversationId) {
      this.barriers.set(accountId, byId);
      byId.set(conversationId, ready);
    }
    this.leaving.set(ready, accountId);
    void ready.then(() => {
      this.leaving.delete(ready);
      if (byId && accountId && conversationId && byId.get(conversationId) === ready) {
        byId.delete(conversationId);
        if (!byId.size) this.barriers.delete(accountId);
        this.flushForget(accountId, conversationId);
      }
    });
    return ready;
  }

  async waitForConversationBarrier(accountId: string, conversationId: string): Promise<void> {
    for (let ready = this.barriers.get(accountId)?.get(conversationId); ready; ready = this.barriers.get(accountId)?.get(conversationId)) await ready;
  }

  leaseConversation(accountId: string, conversationId: string): () => void {
    const byId = this.leases.get(accountId) ?? new Map<string, number>();
    this.leases.set(accountId, byId);
    byId.set(conversationId, (byId.get(conversationId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (byId.get(conversationId) ?? 1) - 1;
      if (count) byId.set(conversationId, count); else byId.delete(conversationId);
      if (!byId.size) this.leases.delete(accountId);
      this.flushForget(accountId, conversationId);
    };
  }

  private protectedIds(accountId: string): Set<string> {
    const ids = new Set([...this.leases.get(accountId)?.keys() ?? [], ...this.barriers.get(accountId)?.keys() ?? []]);
    for (const spare of [...this.spares.values(), ...this.taking.keys()]) {
      if (spare.accountId === accountId && spare.conversationId) ids.add(spare.conversationId);
    }
    return ids;
  }

  isProtectedConversation(accountId: string, conversationId: string): boolean {
    return this.protectedIds(accountId).has(conversationId);
  }

  private scheduleForget(accountId: string, conversationId: string): void {
    const ids = this.pendingForgets.get(accountId) ?? new Set<string>();
    ids.add(conversationId);
    this.pendingForgets.set(accountId, ids);
    this.flushForget(accountId, conversationId);
  }

  private flushForget(accountId: string, conversationId: string): void {
    const ids = this.pendingForgets.get(accountId);
    const home = this.homes.get(accountId);
    if (!ids?.has(conversationId) || !home || this.isProtectedConversation(accountId, conversationId)) return;
    // Defer until after the current store mutation / lease handoff.
    const task = Promise.resolve().then(() => {
      if (!ids.has(conversationId) || this.isProtectedConversation(accountId, conversationId)) return;
      if (!this.conversationStore.getKeptConversationIds(accountId).includes(conversationId)) {
        const forget = this.opts.forgetConversation ?? forgetConversation;
        // An explicit failure (e.g. a locked file) is retried; older helpers return void.
        if (forget(home, conversationId, this.convWorkspacesDir) === false) return;
      }
      ids.delete(conversationId);
      if (!ids.size) this.pendingForgets.delete(accountId);
    });
    this.trackLeaving(task, accountId);
  }

  sweepOrphansForAccounts(accounts: readonly AccountRecord[]): void {
    for (const account of accounts) this.homes.set(account.id, account.homeDir);
    // The fixed-workspace root is shared: protect kept/live IDs across all accounts.
    const protectedIds = new Set<string>();
    const tracked = new Map<string, string[]>();
    for (const accountId of this.homes.keys()) {
      for (const id of this.protectedIds(accountId)) protectedIds.add(id);
      try {
        for (const id of this.conversationStore.getKeptConversationIds(accountId)) protectedIds.add(id);
        tracked.set(accountId, this.conversationStore.getTrackedTuiIds(accountId));
      } catch {
        // Without a readable retention index, do not sweep the shared root.
        return;
      }
    }
    for (const account of accounts) {
      sweepOrphanTuiConversations({ homeDir: account.homeDir, knownTuiIds: tracked.get(account.id) ?? [], protectedIds, convWorkspacesDir: this.convWorkspacesDir });
    }
  }

  private dropSpare(key: string): Promise<void> {
    const entry = this.spares.get(key);
    if (!entry) return Promise.resolve();
    this.spares.delete(key);
    clearTimeout(entry.timer);
    entry.controller.abort();
    return this.trackLeaving(entry.started.then(spare => spare.dispose(), () => {}), entry.accountId, entry.conversationId);
  }

  private trimSpares(max: number): void {
    while (this.spares.size > max) {
      const [key] = [...this.spares].sort(([, a], [, b]) =>
        (a.priority ?? 0) - (b.priority ?? 0) || a.lastUsedAt - b.lastUsedAt)[0]!;
      void this.dropSpare(key);
    }
  }

  async dropIncompatibleSpares(request: TuiWarmRequest): Promise<void> {
    if (!request.conversationId) return;
    const wantedKey = computeSpareKey(request);
    await Promise.all([...this.spares].filter(([key, entry]) => key !== wantedKey
      && entry.accountId === request.account.id && entry.conversationId === request.conversationId).map(([key]) => this.dropSpare(key)));
  }

  dropMismatchedMinimalSpares(minimalMode: boolean): void {
    for (const [key, entry] of this.spares) {
      if (entry.minimalMode !== minimalMode) void this.dropSpare(key);
    }
  }

  async takeSpare(
    request: TuiWarmRequest,
    signal?: AbortSignal,
    onMiss?: (reason: SpareMissReason) => void,
  ): Promise<TuiSpare | undefined> {
    this.trimSpares(this.limit());
    const key = computeSpareKey(request);
    const entry = this.spares.get(key);
    if (!entry) {
      onMiss?.('no_entry');
      return;
    }
    if (entry.accountId !== request.account.id) {
      onMiss?.('account_mismatch');
      return;
    }
    this.spares.delete(key);
    clearTimeout(entry.timer);
    let finishTaking!: () => void;
    this.taking.set(entry, new Promise<void>(resolve => { finishTaking = resolve; }));
    const abort = () => entry.controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const spare = await entry.started.catch(() => null);
      if (!spare) {
        onMiss?.(entry.controller.signal.aborted || signal?.aborted ? 'aborted' : 'start_failed');
        return;
      }
      if (entry.controller.signal.aborted || signal?.aborted) {
        onMiss?.('aborted');
      } else if (!spare.pty.isAlive) {
        onMiss?.('not_alive');
      } else if (Date.now() - Math.min(entry.createdAt, spare.createdAt) >= this.spareIdleMs()) {
        onMiss?.('expired');
      } else {
        return spare;
      }
      this.trackLeaving(spare.dispose(), entry.accountId, entry.conversationId);
    } finally {
      signal?.removeEventListener('abort', abort);
      this.taking.delete(entry);
      finishTaking();
      if (entry.conversationId) this.flushForget(entry.accountId, entry.conversationId);
    }
  }

  warmSpare(request: TuiWarmRequest): void {
    if (request.isSideChannel) return;
    const limit = this.limit();
    const { account, conversationId } = request;
    const key = computeSpareKey(request);
    if (this.stopped || this.disposingAccounts.has(account.id) || !limit) return;
    this.trimSpares(limit);
    const priority = sparePriority(request);
    const existing = this.spares.get(key);
    if (existing) {
      existing.lastUsedAt = Date.now();
      existing.priority = Math.max(existing.priority ?? 0, priority);
      return;
    }
    if (this.spares.size >= limit && [...this.spares.values()].every(e => priority < (e.priority ?? 0))) return;
    if (conversationId && (this.leases.get(account.id)?.has(conversationId)
      || [...this.spares.values(), ...this.taking.keys()].some(entry => entry.accountId === account.id && entry.conversationId === conversationId))) return;
    this.homes.set(account.id, account.homeDir);
    this.trimSpares(limit - 1);
    const controller = new AbortController();
    // Capture the existing exit barrier before publishing this entry; dropping
    // this entry may add another barrier that depends on its startup promise.
    const previousExit = conversationId ? this.barriers.get(account.id)?.get(conversationId) : undefined;
    const createdAt = Date.now();
    const started = Promise.resolve(previousExit).then(() => {
      controller.signal.throwIfAborted();
      return (this.opts.createSpare ?? createTuiSpare)({ ...request, dataRoot: this.opts.dataRoot, key,
        mcpServer: this.opts.mcpServer, timeoutMs: TUI_BOOT_TIMEOUT_MS,
        signal: controller.signal, tryAcquireWorkerSpawn: this.opts.tryAcquireWorkerSpawn });
    });
    const timer = setTimeout(() => { void this.dropSpare(key); }, this.spareIdleMs());
    timer.unref?.();
    const entry: SpareEntry = { started, timer, controller, accountId: account.id, conversationId, toolsHash: request.toolsHash,
      proxyUrl: request.proxyUrl, minimalMode: Boolean(request.minimalMode), createdAt, priority, lastUsedAt: request.lastUsedAt ?? createdAt };
    this.spares.set(key, entry);
    void started.catch(() => { if (this.spares.get(key) === entry) void this.dropSpare(key); });
    void started.then(spare => {
      void spare.pty.exited.then(() => { if (this.spares.get(key) === entry) void this.dropSpare(key); }, () => {});
    }, () => {});
  }

  async acquire(params: Parameters<WorkerPoolLike['acquire']>[0]): Promise<WorkerHandle> {
    if (this.stopped || this.disposingAccounts.has(params.account.id)) throw new WorkerError('TUI worker pool is unavailable', { code: 'TRANSPORT_ERROR' });
    const { account } = params;
    this.homes.set(account.id, account.homeDir);
    this.trimSpares(this.limit());
    const worker = new TuiSessionWorker({
      account, getConfig: this.opts.getConfig, dataRoot: this.opts.dataRoot, conversationStore: this.conversationStore,
      mcpServer: this.opts.mcpServer, parkedTurns: this.parkedTurns, pendingQuestions: this.pendingQuestions,
      stateless: params.stateless,
      takeSpare: (
        request: TuiWarmRequest,
        signal?: AbortSignal,
        onMiss?: (reason: SpareMissReason) => void,
      ) => this.takeSpare(request, signal, onMiss),
      warmSpare: request => this.warmSpare(request), tryAcquireWorkerSpawn: this.opts.tryAcquireWorkerSpawn,
      trackLeaving: (task, id) => this.trackLeaving(task, account.id, id),
      waitForConversationBarrier: id => this.waitForConversationBarrier(account.id, id),
      dropIncompatibleSpares: request => this.dropIncompatibleSpares(request),
      leaseConversation: id => this.leaseConversation(account.id, id),
      forgetWhenUnprotected: id => this.scheduleForget(account.id, id),
    });
    this.workers.add(worker);
    this.active.set(account.id, this.getActiveCount(account.id) + 1);
    return worker;
  }

  release(handle: WorkerHandle): void {
    const worker = handle as TuiSessionWorker;
    if (!this.workers.delete(worker)) return;
    const count = this.getActiveCount(worker.accountId) - 1;
    if (count > 0) this.active.set(worker.accountId, count); else this.active.delete(worker.accountId);
    if (!worker.isParked()) this.trackLeaving(worker.dispose(), worker.accountId);
  }

  private async settleLeaving(accountId?: string): Promise<void> {
    while (true) {
      const tasks = [...this.leaving].filter(([, owner]) => accountId === undefined || owner === accountId).map(([task]) => task);
      if (!tasks.length) return;
      await Promise.allSettled(tasks);
    }
  }

  private async retryPendingForgets(accountId?: string): Promise<void> {
    await this.settleLeaving(accountId);
    for (const [owner, ids] of this.pendingForgets) {
      if (accountId === undefined || owner === accountId) {
        for (const id of ids) this.flushForget(owner, id);
      }
    }
    await this.settleLeaving(accountId);
  }

  async disposeAccount(accountId: string): Promise<void> {
    this.disposingAccounts.add(accountId);
    try {
      for (const [key, entry] of this.spares) if (entry.accountId === accountId) void this.dropSpare(key);
      const takeovers = [...this.taking].filter(([entry]) => entry.accountId === accountId);
      for (const [entry] of takeovers) entry.controller.abort();
      const workers = [...this.workers].filter(worker => worker.accountId === accountId);
      for (const worker of workers) this.workers.delete(worker);
      this.active.delete(accountId);
      await Promise.allSettled([this.parkedTurns.disposeAccount(accountId), this.pendingQuestions.disposeAccount(accountId), ...workers.map(worker => worker.dispose()), ...takeovers.map(([, done]) => done)]);
      await this.retryPendingForgets(accountId);
    } finally {
      this.disposingAccounts.delete(accountId);
    }
  }

  async shutdownAll(): Promise<void> {
    this.stopped = true;
    for (const key of this.spares.keys()) void this.dropSpare(key);
    const takeovers = [...this.taking];
    for (const [entry] of takeovers) entry.controller.abort();
    const workers = [...this.workers];
    this.workers.clear(); this.active.clear();
    await Promise.allSettled([this.parkedTurns.shutdownAll(), this.pendingQuestions.shutdownAll(), ...workers.map(worker => worker.dispose()), ...takeovers.map(([, done]) => done)]);
    await this.retryPendingForgets();
  }
}
