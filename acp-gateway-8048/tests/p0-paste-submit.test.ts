import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/config/settings';
import { TUI_BOOT_TIMEOUT_MS, TuiWorkerPool, type SpareMissReason } from '../src/tui/pool';
import {
  TuiPtyCancelledError,
  TuiPtyExitError,
  TuiPtyProcess,
  attachmentPaste,
  type TuiPtyOptions,
} from '../src/tui/pty';
import type { TuiSpare, TuiWarmRequest } from '../src/tui/worker';
import type { AccountRecord, GatewayConfig } from '../src/types';

function createControlledPty(
  onWrite?: (chunk: string, helpers: { show: (s: string) => void; feedBytes: (b: Uint8Array) => void; exit: (code?: number | null) => void }) => void,
  initial = '? for shortcuts',
) {
  const writes: string[] = [];
  let feedRaw!: (bytes: Uint8Array) => void;
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  const encoder = new TextEncoder();
  const feedBytes = (bytes: Uint8Array) => feedRaw(bytes);
  const show = (s: string) => feedRaw(encoder.encode('\x1b[2J\x1b[H' + s));
  const exit = (code: number | null = 1) => resolveExit(code);

  const term = {
    write(chunk: string) {
      writes.push(chunk);
      onWrite?.(chunk, { show, feedBytes, exit });
    },
    close() {},
  };

  const opts: TuiPtyOptions = { agyBin: 'never-spawn', cwd: '.', env: {} };
  const pty = new TuiPtyProcess(opts, (_argv, { terminal }) => {
    feedRaw = (bytes) => terminal.data(term, bytes);
    return {
      terminal: term,
      exited,
      kill() {
        resolveExit(0);
      },
    };
  });
  show(initial);
  return { pty, writes, show, feedBytes, exit };
}

function trackSignal(controller: AbortController) {
  let active = 0;
  const signal = controller.signal;
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  const wrapped = new Map<EventListenerOrEventListenerObject, EventListenerOrEventListenerObject>();

  signal.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (listener && type === 'abort') {
      active++;
      const proxy: EventListener = (ev) => {
        active = Math.max(0, active - 1);
        wrapped.delete(listener);
        if (typeof listener === 'function') listener(ev);
        else listener.handleEvent(ev);
      };
      wrapped.set(listener, proxy);
      return origAdd(type, proxy, options);
    }
    return origAdd(type, listener, options);
  }) as typeof signal.addEventListener;

  signal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) => {
    if (listener && type === 'abort') {
      const proxy = wrapped.get(listener);
      if (proxy) {
        active = Math.max(0, active - 1);
        wrapped.delete(listener);
        return origRemove(type, proxy, options);
      }
    }
    return origRemove(type, listener, options);
  }) as typeof signal.removeEventListener;

  return {
    signal,
    getActiveCount: () => active,
  };
}

function listenerCounts(pty: TuiPtyProcess): { data: number; exit: number } {
  const events = (pty as unknown as { events: { listenerCount(name: string): number } }).events;
  return {
    data: events.listenerCount('data'),
    exit: events.listenerCount('exit'),
  };
}

describe('P0 pasteAndSubmit optimization', () => {
  test('submits short text quickly on echo (well below 300ms)', async () => {
    const { pty, writes } = createControlledPty((chunk, { show }) => {
      if (chunk.startsWith('\x1b[200~')) {
        setTimeout(() => show('echoed: hello\r\n? for shortcuts'), 5);
      }
    });

    try {
      const t0 = performance.now();
      await pty.pasteAndSubmit('hello');
      const elapsed = performance.now() - t0;

      expect(writes).toEqual(['\x1b[200~hello\x1b[201~', '\r']);
      expect(elapsed).toBeLessThan(150);
      expect(listenerCounts(pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await pty.dispose();
    }
  });

  test('delays submit until chunked echo settles, and caps continuous output at 300ms', async () => {
    const chunkTimes: number[] = [];
    let submitAt = 0;
    const { pty, writes } = createControlledPty((chunk, { show }) => {
      if (chunk.startsWith('\x1b[200~')) {
        setTimeout(() => {
          chunkTimes.push(performance.now());
          show('chunk-1');
        }, 15);
        setTimeout(() => {
          chunkTimes.push(performance.now());
          show('chunk-2');
        }, 35);
        setTimeout(() => {
          chunkTimes.push(performance.now());
          show('chunk-3');
        }, 55);
      } else if (chunk === '\r') {
        submitAt = performance.now();
      }
    });

    try {
      const t0 = performance.now();
      await pty.pasteAndSubmit('chunked');
      const elapsed = performance.now() - t0;

      expect(writes).toEqual(['\x1b[200~chunked\x1b[201~', '\r']);
      expect(chunkTimes).toHaveLength(3);
      expect(submitAt - chunkTimes[2]!).toBeGreaterThanOrEqual(25);
      expect(elapsed).toBeLessThan(200);
      expect(listenerCounts(pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await pty.dispose();
    }

    // Continuous output every 20ms must still hit the 300ms hard upper bound.
    let timer: ReturnType<typeof setInterval> | undefined;
    const continuous = createControlledPty((chunk, { show }) => {
      if (chunk.startsWith('\x1b[200~')) {
        let n = 0;
        timer = setInterval(() => show(`tick-${++n}`), 20);
      } else if (chunk === '\r') {
        clearInterval(timer);
      }
    });

    try {
      const t0 = performance.now();
      await continuous.pty.pasteAndSubmit('continuous');
      const elapsed = performance.now() - t0;

      expect(continuous.writes).toEqual(['\x1b[200~continuous\x1b[201~', '\r']);
      expect(elapsed).toBeGreaterThanOrEqual(270);
      expect(elapsed).toBeLessThan(450);
      expect(listenerCounts(continuous.pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      clearInterval(timer);
      await continuous.pty.dispose();
    }
  });

  test('falls back to 300ms hard cap when there is no echo', async () => {
    const { pty, writes } = createControlledPty();
    try {
      const t0 = performance.now();
      await pty.pasteAndSubmit('silent input');
      const elapsed = performance.now() - t0;

      expect(writes).toEqual(['\x1b[200~silent input\x1b[201~', '\r']);
      expect(elapsed).toBeGreaterThanOrEqual(275);
      expect(elapsed).toBeLessThan(450);
      expect(listenerCounts(pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await pty.dispose();
    }
  });

  test('handles long Chinese + surrogate pair Unicode, streaming UTF-8 split bytes, and 50ms quiet window (>4096 chars)', async () => {
    const longPrefix = '中文长文本测试'.repeat(600); // 4200 > 4096
    const payload = `${longPrefix}𠮷🔥`;
    expect(payload.length).toBeGreaterThan(4096);

    const utf8Chunk = new TextEncoder().encode('\r\n回显完成：𠮷🔥');
    // Split directly inside multi-byte UTF-8 sequence (middle of '𠮷' / '🔥').
    const splitAt = utf8Chunk.length - 5;
    const part1 = utf8Chunk.slice(0, splitAt);
    const part2 = utf8Chunk.slice(splitAt);

    let part2At = 0;
    let submitAt = 0;
    const { pty, writes } = createControlledPty((chunk, { feedBytes }) => {
      if (chunk.startsWith('\x1b[200~')) {
        setTimeout(() => feedBytes(part1), 5);
        // 42ms after part1 (> 35ms short quiet window, < 50ms long quiet window):
        // proves >4096 uses 50ms quiet window instead of 35ms.
        setTimeout(() => {
          part2At = performance.now();
          feedBytes(part2);
        }, 47);
      } else if (chunk === '\r') {
        submitAt = performance.now();
      }
    });

    try {
      const t0 = performance.now();
      await pty.pasteAndSubmit(payload);
      const elapsed = performance.now() - t0;

      expect(writes).toEqual([`\x1b[200~${payload}\x1b[201~`, '\r']);
      expect(part2At).toBeGreaterThan(0);
      expect(submitAt - part2At).toBeGreaterThanOrEqual(35);
      expect(elapsed).toBeLessThan(220);
      const screenText = pty.screen.getScreenText();
      expect(screenText).toContain('回显完成：𠮷🔥');
      expect(screenText).not.toContain('\ufffd');
      expect(listenerCounts(pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await pty.dispose();
    }
  });

  test('supports multi-batch attachments and fast submit without leaking media revisions into text wait', async () => {
    const files25 = Array.from({ length: 25 }, (_, i) => `/tmp/img-${i + 1}.png`);
    const paste1 = attachmentPaste(files25.slice(0, 20), 'linux');
    const paste2 = attachmentPaste(files25.slice(20), 'linux');

    const { pty, writes } = createControlledPty((chunk, { show }) => {
      if (chunk === paste1) {
        show('📎 20 media attached\r\n? for shortcuts');
      } else if (chunk === paste2) {
        show('📎 25 media attached\r\n? for shortcuts');
      } else if (chunk.startsWith('\x1b[200~describe')) {
        setTimeout(() => show('📎 25 media attached\r\ndescribe\r\n? for shortcuts'), 5);
      }
    });

    try {
      const t0 = performance.now();
      await pty.pasteAndSubmit('describe all', files25, 2_000, undefined, 'linux');
      const elapsed = performance.now() - t0;

      expect(writes).toEqual([paste1, paste2, '\x1b[200~describe all\x1b[201~', '\r']);
      expect(elapsed).toBeLessThan(180);
      expect(listenerCounts(pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await pty.dispose();
    }
  });

  test('cancels cleanly on pre-aborted and mid-wait AbortSignal with zero leaked listeners', async () => {
    const preCtrl = new AbortController();
    preCtrl.abort('already-cancelled');
    const trackedPre = trackSignal(preCtrl);
    const prePty = createControlledPty();
    try {
      await expect(prePty.pty.pasteAndSubmit('never', undefined, 15_000, trackedPre.signal)).rejects.toBeInstanceOf(
        TuiPtyCancelledError,
      );
      expect(prePty.writes).toHaveLength(0);
      expect(trackedPre.getActiveCount()).toBe(0);
      expect(listenerCounts(prePty.pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await prePty.pty.dispose();
    }

    const midCtrl = new AbortController();
    const trackedMid = trackSignal(midCtrl);
    const midPty = createControlledPty();
    setTimeout(() => midCtrl.abort('user-aborted'), 15);

    try {
      const t0 = performance.now();
      await expect(midPty.pty.pasteAndSubmit('abort me', undefined, 15_000, trackedMid.signal)).rejects.toBeInstanceOf(
        TuiPtyCancelledError,
      );
      const elapsed = performance.now() - t0;

      expect(elapsed).toBeLessThan(150);
      expect(midPty.writes).toEqual(['\x1b[200~abort me\x1b[201~']);
      expect(trackedMid.getActiveCount()).toBe(0);
      expect(listenerCounts(midPty.pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await midPty.pty.dispose();
    }
  });

  test('rejects immediately with TuiPtyExitError when PTY exits during wait and cleans all listeners', async () => {
    const ctrl = new AbortController();
    const tracked = trackSignal(ctrl);
    const { pty, writes, exit } = createControlledPty((chunk) => {
      if (chunk.startsWith('\x1b[200~')) {
        setTimeout(() => exit(137), 15);
      }
    });

    try {
      const t0 = performance.now();
      let caught: unknown;
      try {
        await pty.pasteAndSubmit('crash', undefined, 15_000, tracked.signal);
      } catch (err) {
        caught = err;
      }
      const elapsed = performance.now() - t0;

      expect(caught).toBeInstanceOf(TuiPtyExitError);
      expect((caught as TuiPtyExitError).stage).toBe('submit');
      expect((caught as TuiPtyExitError).exitCode).toBe(137);
      expect(elapsed).toBeLessThan(150);
      expect(writes).toEqual(['\x1b[200~crash\x1b[201~']);
      expect(tracked.getActiveCount()).toBe(0);
      expect(listenerCounts(pty)).toEqual({ data: 0, exit: 0 });
    } finally {
      await pty.dispose();
    }
  });
});

describe('Settings & TuiWorkerPool decoupling and spare miss reporting', () => {
  test('DEFAULT_CONFIG.tuiParkTimeoutMs is 3_600_000 while warmSpare boot timeout uses TUI_BOOT_TIMEOUT_MS (60_000)', async () => {
    expect(DEFAULT_CONFIG.tuiParkTimeoutMs).toBe(3_600_000);
    expect(TUI_BOOT_TIMEOUT_MS).toBe(60_000);

    const dataRoot = mkdtempSync(join(tmpdir(), 'tui-pool-p0-'));
    const recordedTimeouts: number[] = [];
    const pool = new TuiWorkerPool({
      dataRoot,
      getConfig: () => ({ ...DEFAULT_CONFIG, tuiParkTimeoutMs: 3_600_000, tuiSparesMax: 2 }),
      createSpare: async (opts) => {
        recordedTimeouts.push(opts.timeoutMs);
        return {
          key: opts.key,
          accountId: opts.account.id,
          agyBin: opts.agyBin,
          model: opts.model,
          proxyUrl: opts.proxyUrl,
          createdAt: Date.now(),
          pty: { isAlive: true, exited: new Promise<number | null>(() => {}) } as unknown as TuiSpare['pty'],
          dispose: async () => {},
        } as TuiSpare;
      },
    });

    const account: AccountRecord = {
      id: 'acc-1',
      label: 'acc-1',
      email: 'acc-1@example.com',
      source: 'manual',
      homeDir: join(dataRoot, 'home-1'),
      proxyUrl: '',
      status: 'active',
      statusReason: '',
      tier: 'pro',
      exitIp: '',
      exitCountry: '',
      concurrencyLimit: 2,
      activeWorkers: 0,
      lastVerifiedAt: null,
      quota: null,
      modelAccess: null,
      engineOverride: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const req: TuiWarmRequest = {
      account,
      agyBin: 'agy',
      fingerprint: 'fp',
      model: 'gemini-2.5-pro',
      toolsHash: 'th',
    };

    try {
      pool.warmSpare(req);
      await new Promise((r) => setTimeout(r, 20));
      expect(recordedTimeouts).toEqual([60_000]);

      // Backward-compatible 2-arg takeSpare hits when alive
      const hit = await pool.takeSpare(req);
      expect(hit).toBeDefined();

      // no_entry
      const misses: SpareMissReason[] = [];
      expect(await pool.takeSpare(req, undefined, (r) => misses.push(r))).toBeUndefined();
      expect(misses).toEqual(['no_entry']);
    } finally {
      await pool.shutdownAll();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  test('takeSpare reports start_failed, not_alive, expired, aborted, and account_mismatch', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'tui-pool-miss-'));
    let mode: 'fail' | 'dead' | 'expired' | 'slow' = 'fail';
    const pool = new TuiWorkerPool({
      dataRoot,
      getConfig: () => ({ ...DEFAULT_CONFIG, tuiSparesMax: 4, tuiSpareIdleMs: 50 }),
      createSpare: async (opts) => {
        if (mode === 'fail') throw new Error('boom');
        if (mode === 'slow') {
          await new Promise((_, reject) => {
            opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return {
          key: opts.key,
          accountId: opts.account.id,
          agyBin: opts.agyBin,
          model: opts.model,
          proxyUrl: opts.proxyUrl,
          createdAt: mode === 'expired' ? Date.now() - 500 : Date.now(),
          pty: { isAlive: mode !== 'dead', exited: new Promise<number | null>(() => {}) } as unknown as TuiSpare['pty'],
          dispose: async () => {},
        } as TuiSpare;
      },
    });

    const mkReq = (id: string, homeSuffix = id): TuiWarmRequest => ({
      account: {
        id,
        label: id,
        email: `${id}@example.com`,
        source: 'manual',
        homeDir: join(dataRoot, homeSuffix),
        proxyUrl: '',
        status: 'active',
        statusReason: '',
        tier: 'pro',
        exitIp: '',
        exitCountry: '',
        concurrencyLimit: 2,
        activeWorkers: 0,
        lastVerifiedAt: null,
        quota: null,
        modelAccess: null,
        engineOverride: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      agyBin: 'agy',
      fingerprint: 'fp',
      model: 'gemini-2.5-pro',
      toolsHash: 'th',
    });

    try {
      const reasons: SpareMissReason[] = [];

      // start_failed
      mode = 'fail';
      const rFail = mkReq('acc-fail');
      pool.warmSpare(rFail);
      expect(await pool.takeSpare(rFail, undefined, (r) => reasons.push(r))).toBeUndefined();

      // not_alive
      mode = 'dead';
      const rDead = mkReq('acc-dead');
      pool.warmSpare(rDead);
      await new Promise((r) => setTimeout(r, 15));
      expect(await pool.takeSpare(rDead, undefined, (r) => reasons.push(r))).toBeUndefined();

      // expired
      mode = 'expired';
      const rExp = mkReq('acc-exp');
      pool.warmSpare(rExp);
      await new Promise((r) => setTimeout(r, 15));
      expect(await pool.takeSpare(rExp, undefined, (r) => reasons.push(r))).toBeUndefined();

      // aborted
      mode = 'slow';
      const rAbort = mkReq('acc-abort');
      pool.warmSpare(rAbort);
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort('cancel'), 10);
      expect(await pool.takeSpare(rAbort, ctrl.signal, (r) => reasons.push(r))).toBeUndefined();

      // account_mismatch (shared homeDir, different account.id)
      mode = 'dead';
      const rOwner = mkReq('acc-owner', 'shared-home');
      const rOther = mkReq('acc-other', 'shared-home');
      pool.warmSpare(rOwner);
      expect(await pool.takeSpare(rOther, undefined, (r) => reasons.push(r))).toBeUndefined();

      expect(reasons).toEqual(['start_failed', 'not_alive', 'expired', 'aborted', 'account_mismatch']);
    } finally {
      await pool.shutdownAll();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
