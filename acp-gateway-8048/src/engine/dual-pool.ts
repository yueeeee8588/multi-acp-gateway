import { isEmptyOrThoughtOnlyError, WorkerError } from './errors';
import { resolveEngineForRequest } from './router';
import type { EngineKind } from './types';
import type { GatewayConfig } from '../types';
import type { WorkerHandle, WorkerPoolLike, WorkerGenerateParams } from '../gemini/handler';

export interface DualWorkerHandle extends WorkerHandle {
  readonly engine: EngineKind;
}

export interface TuiPoolLike extends WorkerPoolLike {
  getActiveCount(accountId: string): number;
  shutdownAll(): Promise<void>;
  isReady?(): boolean;
}

export type AcpPoolLike = TuiPoolLike;

type SideEffectParams = WorkerGenerateParams & { onToolCall?: () => void };

function readHandleEngine(handle: WorkerHandle, fallback: EngineKind): EngineKind {
  const candidate = (handle as { engine?: unknown }).engine;
  return candidate === 'acp' || candidate === 'tui' ? candidate : fallback;
}

export class DualEnginePool implements WorkerPoolLike {
  private readonly handles = new WeakMap<WorkerHandle, { pool: WorkerPoolLike; handle: WorkerHandle; released: boolean; closed: boolean; engine: EngineKind }>();
  private readonly accountIds = new Set<string>();

  constructor(
    private readonly acpPool: AcpPoolLike,
    private readonly getConfig: () => GatewayConfig,
    private readonly tuiPool?: TuiPoolLike,
    private readonly opts?: { onThoughtOnly?: (signal: AbortSignal, accountId: string) => void },
  ) {}

  isTuiReady(): boolean {
    return !!this.tuiPool && (this.tuiPool.isReady?.() ?? true);
  }

  async acquire(params: Parameters<WorkerPoolLike['acquire']>[0]): Promise<DualWorkerHandle> {
    const config = this.getConfig();
    const selection = resolveEngineForRequest({ model: params.model, account: params.account, config });
    const initialPool = selection.engine === 'tui' ? this.tuiPool : this.acpPool;
    if (!initialPool || (selection.engine === 'tui' && !this.isTuiReady())) {
      throw new WorkerError('TUI worker pool is not ready', { code: 'TRANSPORT_ERROR' });
    }
    const initial = await initialPool.acquire(params);
    this.accountIds.add(params.account.id);
    const initialEngine = readHandleEngine(initial, selection.engine);
    const state: { pool: WorkerPoolLike; handle: WorkerHandle; released: boolean; closed: boolean; engine: EngineKind } = {
      pool: initialPool,
      handle: initial,
      released: false,
      closed: false,
      engine: initialEngine,
    };
    const wrapped: DualWorkerHandle = {
      id: initial.id,
      accountId: initial.accountId,
      engine: initialEngine,
      generate: async (generateParams) => {
        let committed = false;
        const observed: SideEffectParams = {
          ...generateParams,
          onChunk: (chunk) => {
            if ((chunk.candidates?.[0]?.content?.parts?.length ?? 0) > 0) committed = true;
            generateParams.onChunk?.(chunk);
          },
          onToolCall: () => { committed = true; },
        };
        try {
          try {
            return await state.handle.generate(observed);
          } catch (err) {
            if (state.engine !== 'acp' || !config.tuiFallbackFromAcp || !this.isTuiReady() ||
                committed || state.closed || state.released || generateParams.signal?.aborted || !(err instanceof WorkerError) ||
                (err.code !== 'MODEL_SELECTION_FAILED' && err.code !== 'RESTRICTED')) throw err;
            state.pool.release(state.handle);
            state.released = true;
            const fallback = await this.tuiPool!.acquire(params);
            if (state.closed) {
              this.tuiPool!.release(fallback);
              throw new WorkerError('Worker released during fallback', { code: 'CANCELLED' });
            }
            const fallbackEngine = readHandleEngine(fallback, 'tui');
            state.engine = fallbackEngine;
            state.pool = this.tuiPool!;
            state.handle = fallback;
            state.released = false;
            (wrapped as { engine: EngineKind }).engine = fallbackEngine;
            return await fallback.generate(generateParams);
          }
        } catch (err) {
          if (generateParams.signal && isEmptyOrThoughtOnlyError(err)) {
            this.opts?.onThoughtOnly?.(generateParams.signal, params.account.id);
          }
          throw err;
        }
      },
    };
    this.handles.set(wrapped, state);
    return wrapped;
  }

  release(worker: WorkerHandle): void {
    const state = this.handles.get(worker);
    if (!state || state.closed) return;
    state.closed = true;
    this.handles.delete(worker);
    if (!state.released) {
      state.released = true;
      state.pool.release(state.handle);
    }
  }

  getActiveCount(accountId: string): number {
    return this.acpPool.getActiveCount(accountId) + (this.tuiPool?.getActiveCount(accountId) ?? 0);
  }

  getActiveByEngine(): { acp: number; tui: number } {
    let acp = 0;
    let tui = 0;
    for (const id of this.accountIds) {
      acp += this.acpPool.getActiveCount(id);
      tui += this.tuiPool?.getActiveCount(id) ?? 0;
    }
    return { acp, tui };
  }

  async shutdownAll(): Promise<void> {
    await Promise.all([this.acpPool.shutdownAll(), this.tuiPool?.shutdownAll()]);
  }
}
