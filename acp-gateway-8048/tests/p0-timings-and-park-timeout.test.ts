import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LoopbackMcpServer, SessionToolBroker } from '../src/acp/loopback-mcp';
import type { SanitizedToolDefinition } from '../src/acp/schema-sanitizer';
import { TuiConversationStore } from '../src/tui/conversation-store';
import type { LiveDbWatcher, LiveDbWatcherOptions } from '../src/tui/live-db';
import { buildTuiMcpConfigJson, ParkedTurnManager, PendingQuestionManager } from '../src/tui/mcp-bridge';
import { TuiPtyProcess, type TuiPtyOptions } from '../src/tui/pty';
import type { AccountRecord, GatewayConfig, GeminiContent, GeminiGenerateRequest } from '../src/types';

const oldDbPath = process.env.AGY_DB_PATH;
const oldConversationsDir = process.env.AGY_8048_CONVERSATIONS_DIR;
process.env.AGY_DB_PATH = ':memory:';
delete process.env.AGY_8048_CONVERSATIONS_DIR;
const { TuiSessionWorker } = await import('../src/tui/worker');
if (oldDbPath === undefined) delete process.env.AGY_DB_PATH;
else process.env.AGY_DB_PATH = oldDbPath;
if (oldConversationsDir !== undefined) process.env.AGY_8048_CONVERSATIONS_DIR = oldConversationsDir;

async function inTemp<T>(run: (root: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'agy-p0-timings-'));
  const prev = process.env.AGY_8048_CONVERSATIONS_DIR;
  delete process.env.AGY_8048_CONVERSATIONS_DIR;
  try {
    return await run(dir);
  } finally {
    if (prev !== undefined) process.env.AGY_8048_CONVERSATIONS_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

const capabilities = { supportsConversation: true, supportsIncludeDefaultCustomizations: true, supportsLogFile: true };
const readyScreen = '? for shortcuts';
const busyScreen = 'esc to cancel';
const model = 'gemini';

function fakePty(opts: TuiPtyOptions, onKey?: (key: string, show: (screen: string) => void) => void, initial = readyScreen) {
  const keys: string[] = [];
  let killed = 0;
  let ended = false;
  let feed!: (s: string) => void;
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>(resolve => { resolveExit = resolve; });
  const exit = (code: number | null = 0) => { if (!ended) { ended = true; resolveExit(code); } };
  const show = (s: string) => feed('\x1b[2J\x1b[H' + s);
  const term = { write(key: string) { keys.push(key); onKey?.(key, show); }, close() {} };
  const pty = new TuiPtyProcess(opts, (_argv, { terminal }) => {
    feed = s => terminal.data(term, new TextEncoder().encode(s));
    return { terminal: term, exited, kill() { killed++; exit(0); } };
  });
  show(initial);
  return { pty, keys, show, exit, get killed() { return killed; } };
}

function brokerHarness() {
  let broker!: SessionToolBroker;
  const server = {
    registerSession(b: SessionToolBroker) {
      broker = b;
      setTimeout(() => { void b.handleJsonRpc({ method: 'tools/list', id: 0 }); }, 15);
      return {
        token: 'fixture',
        url: 'http://127.0.0.1/offline',
        unregister: () => { b.cancelAllPending('test cleanup'); },
      };
    },
  } as LoopbackMcpServer;
  return { server, get broker() { return broker; } };
}

function fixture(root: string, overrides: Partial<ConstructorParameters<typeof TuiSessionWorker>[0]> = {}) {
  const homeDir = join(root, 'home');
  const cli = join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), 'secret-oauth-token-should-never-leak');
  const account = { id: 'acc-p0', homeDir, proxyUrl: 'http://127.0.0.1:9999' } as AccountRecord;
  const config = {
    tuiTurnTimeoutMs: 2500,
    tuiParkTimeoutMs: 3_600_000,
    tuiSparesMax: 1,
    tuiCarryConversations: false,
    tuiAllowAttachmentRead: true,
  } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const pendingQuestions = new PendingQuestionManager();
  const parkedTurns = new ParkedTurnManager();
  let watcherOpts: LiveDbWatcherOptions | undefined;
  let watchedText = '';
  let watchedThinking = '';
  const launches: Array<ReturnType<typeof fakePty> & { opts: TuiPtyOptions }> = [];

  const watcher = (opts: LiveDbWatcherOptions): LiveDbWatcher => {
    watcherOpts = opts;
    watchedText = '';
    watchedThinking = '';
    return {
      convId: opts.knownConvId,
      start() {},
      stop() {},
      poll() {},
      hasTurnActivity: () => Boolean(watchedText || watchedThinking),
      markTurnBoundary() { watchedText = ''; watchedThinking = ''; },
      setOnPart(cb) { opts.onPart = cb; },
      readTranscriptAnswer: () => undefined,
      async waitForFinalAndUsage() {
        return { text: watchedText, thinking: watchedThinking, toolCalls: [], convId: opts.knownConvId };
      },
      snapshotStepBaseline: () => ({ idx: 0, usageCursor: { source: null, idx: -1, generationIdx: -1 } }),
    } as unknown as LiveDbWatcher;
  };

  const emitThinking = (thinking: string) => {
    watchedThinking += thinking;
    watcherOpts?.onPart?.({ text: thinking, thought: true });
  };
  const emitText = (text: string) => {
    watchedText += text;
    watcherOpts?.onPart?.({ text });
  };

  const boot = (factory: (opts: TuiPtyOptions) => ReturnType<typeof fakePty>) => (opts: TuiPtyOptions) => {
    const h = factory(opts);
    launches.push({ ...h, get killed() { return h.killed; }, opts });
    return h.pty;
  };

  const leaving = new Set<Promise<void>>();
  const worker = (launchPty: (opts: TuiPtyOptions) => TuiPtyProcess, extra: typeof overrides = {}) =>
    new TuiSessionWorker({
      account,
      getConfig: () => config,
      dataRoot: root,
      conversationStore,
      pendingQuestions,
      parkedTurns,
      probeCapabilities: () => capabilities,
      ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
      waitForExperiments: async () => { await Bun.sleep(15); return 'ready'; },
      askQuestionDebounceMs: 5,
      forgetWhenUnprotected: () => {},
      trackLeaving: (task) => {
        const settled = task.then(() => {}, () => {});
        leaving.add(settled);
        void settled.then(() => leaving.delete(settled));
        return settled;
      },
      launchPty,
      createWatcher: watcher,
      ...overrides,
      ...extra,
    });

  const cleanup = async () => {
    await Promise.all([pendingQuestions.shutdownAll(), parkedTurns.shutdownAll()]);
    await Promise.all([...leaving]);
  };

  return { account, config, parkedTurns, pendingQuestions, launches, emitThinking, emitText, boot, worker, cleanup };
}

test('P0-2: ParkedTurnManager, PendingQuestionManager, and buildTuiMcpConfigJson default to 1h / 4200s and scale dynamically', () => {
  const parked = new ParkedTurnManager();
  const questions = new PendingQuestionManager();
  expect(parked.defaultTimeoutMs).toBe(3_600_000);
  expect(questions.defaultTimeoutMs).toBe(3_600_000);

  const tools: SanitizedToolDefinition[] = [
    { originalName: 'ping', mcpName: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } },
  ];
  const defCfg = JSON.parse(buildTuiMcpConfigJson({
    bunExe: 'bun',
    bridgeScriptPath: '/tmp/bridge.ts',
    mcpUrlFile: '/tmp/url',
    tools,
  }));
  expect(defCfg.mcpServers.agy8048.timeoutSeconds).toBe(4200);

  const smallCfg = JSON.parse(buildTuiMcpConfigJson({
    bunExe: 'bun',
    bridgeScriptPath: '/tmp/bridge.ts',
    mcpUrlFile: '/tmp/url',
    tools,
    parkTimeoutMs: 30_000,
  }));
  expect(smallCfg.mcpServers.agy8048.timeoutSeconds).toBe(3600);

  const largeCfg = JSON.parse(buildTuiMcpConfigJson({
    bunExe: 'bun',
    bridgeScriptPath: '/tmp/bridge.ts',
    mcpUrlFile: '/tmp/url',
    tools,
    parkTimeoutMs: 4_200_001,
  }));
  expect(largeCfg.mcpServers.agy8048.timeoutSeconds).toBe(4801);
});

test('P0-2: bootMs stays decoupled at BOOT_MS (60_000) even when tuiParkTimeoutMs is 3_600_000, while mcp_config gets parkTimeoutMs', () => inTemp(async root => {
  const f = fixture(root);
  const b = brokerHarness();
  f.config.tuiParkTimeoutMs = 3_600_000;
  f.config.tuiTurnTimeoutMs = 250;
  let observedWaitForReadyTimeout: number | undefined;
  let capturedMcpConfig: string | undefined;

  try {
    const launch = (opts: TuiPtyOptions) => {
      const h = fakePty(opts, undefined, 'loading...');
      f.launches.push({ ...h, get killed() { return h.killed; }, opts });
      const origWait = h.pty.waitForReady.bind(h.pty);
      h.pty.waitForReady = (timeoutMs?: number, signal?: AbortSignal) => {
        observedWaitForReadyTimeout = timeoutMs;
        return origWait(timeoutMs, signal);
      };
      const cfgPath = join(opts.env.HOME ?? '', '.gemini', 'config', 'mcp_config.json');
      try { capturedMcpConfig = readFileSync(cfgPath, 'utf8'); } catch {}
      return h.pty;
    };

    const tools: GeminiGenerateRequest['tools'] = [
      { functionDeclarations: [{ name: 'ping', parameters: { type: 'object', properties: {} } }] },
    ];
    await expect(
      f.worker(launch, { mcpServer: b.server }).generate({
        model,
        sessionHash: 's1',
        stream: false,
        request: { contents: [{ role: 'user', parts: [{ text: 'SENSITIVE_USER_PROMPT' }] }], tools },
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(observedWaitForReadyTimeout).toBe(60_000);
    expect(capturedMcpConfig).toBeDefined();
    expect(JSON.parse(capturedMcpConfig!).mcpServers.agy8048.timeoutSeconds).toBe(4200);
  } finally {
    await f.cleanup();
  }
}));

test('P0-1: records spawnMs, ptyReadyMs, experimentsMs, toolsListMs, pasteSubmitMs, firstTokenMs (excluding thought), and spareMissReason without leaking sensitive data', () => inTemp(async root => {
  const f = fixture(root);
  const b = brokerHarness();
  try {
    const launch = f.boot(opts => fakePty(opts, (key, show) => {
      if (key !== '\r') return;
      show(busyScreen);
      setTimeout(() => { f.emitThinking('thinking only...'); }, 15);
      setTimeout(() => {
        f.emitText('Visible answer');
        show(readyScreen);
      }, 65);
    }));
    const tools: GeminiGenerateRequest['tools'] = [
      { functionDeclarations: [{ name: 'ping', parameters: { type: 'object', properties: {} } }] },
    ];
    const res = await f.worker(launch, {
      mcpServer: b.server,
      takeSpare: async (_req, _sig, onMiss) => {
        onMiss?.('no_entry');
        return undefined;
      },
    }).generate({
      model,
      sessionHash: 's2',
      stream: false,
      request: { contents: [{ role: 'user', parts: [{ text: 'SECRET_PROMPT_TEXT' }] }], tools },
    });

    const t = res.timings!;
    expect(t).toBeDefined();
    expect(typeof t.spawnMs).toBe('number');
    expect(typeof t.ptyReadyMs).toBe('number');
    expect(typeof t.experimentsMs).toBe('number');
    expect(typeof t.toolsListMs).toBe('number');
    expect(typeof t.pasteSubmitMs).toBe('number');
    expect(typeof t.firstTokenMs).toBe('number');
    expect(t.firstTokenMs!).toBeGreaterThanOrEqual(40);
    expect(t.spareMissReason).toBe('no_entry');

    // Ensure no sensitive data (prompt, path, proxy, token) appears in serialized timings.
    const serialized = JSON.stringify(t);
    expect(serialized).not.toContain('SECRET_PROMPT_TEXT');
    expect(serialized).not.toContain('secret-oauth-token');
    expect(serialized).not.toContain('127.0.0.1');
    expect(serialized).not.toContain(root);

    // Side-channel request records spareMissReason = 'side_channel' locally without calling takeSpare.
    let takeSpareCalled = false;
    const sideRes = await f.worker(f.boot(opts => fakePty(opts, (key, show) => {
      if (key === '\r') { f.emitText('Side answer'); show(readyScreen); }
    })), {
      takeSpare: async () => { takeSpareCalled = true; return undefined; },
    }).generate({
      model,
      sessionHash: 's3',
      stream: false,
      request: { contents: [{ role: 'user', parts: [{ text: '/btw quick check' }] }] },
    });
    expect(takeSpareCalled).toBe(false);
    expect(sideRes.timings?.spareMissReason).toBe('side_channel');
    expect(sideRes.timings?.toolsListMs).toBeUndefined();
  } finally {
    await f.cleanup();
  }
}));

test('P0-1: WorkerError.timings is attached on failure paths and preserves numeric/enum timings only', () => inTemp(async root => {
  const f = fixture(root);
  f.config.tuiTurnTimeoutMs = 600;
  try {
    const launch = f.boot(opts => fakePty(opts, (key, show) => {
      if (key === '\r') show(busyScreen); // Never completes -> hits segmentTimeoutMs
    }));
    let caught: any;
    try {
      await f.worker(launch, {
        takeSpare: async (_req, _sig, onMiss) => {
          onMiss?.('expired');
          return undefined;
        },
      }).generate({
        model,
        sessionHash: 's4',
        stream: false,
        request: { contents: [{ role: 'user', parts: [{ text: 'PROMPT_MUST_NOT_LEAK' }] }] },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('TIMEOUT');
    expect(caught.timings).toBeDefined();
    expect(typeof caught.timings.spawnMs).toBe('number');
    expect(typeof caught.timings.ptyReadyMs).toBe('number');
    expect(typeof caught.timings.experimentsMs).toBe('number');
    expect(typeof caught.timings.pasteSubmitMs).toBe('number');
    expect(caught.timings.spareMissReason).toBe('expired');
    expect(JSON.stringify(caught.timings)).not.toContain('PROMPT_MUST_NOT_LEAK');
    expect(JSON.stringify(caught.timings)).not.toContain(root);
  } finally {
    await f.cleanup();
  }
}));

test('P0-1: firstTokenMs stays undefined on tool-call-only turn and spareMissReason captures history_changed', () => inTemp(async root => {
  const f = fixture(root);
  let broker!: SessionToolBroker;
  const server = {
    registerSession(b: SessionToolBroker) {
      broker = b;
      setTimeout(() => { void b.handleJsonRpc({ method: 'tools/list', id: 0 }); }, 10);
      return {
        token: 'fixture',
        url: 'http://127.0.0.1/offline',
        unregister: () => { b.cancelAllPending('test cleanup'); },
      };
    },
  } as LoopbackMcpServer;

  const warn = console.warn;
  console.warn = () => {};
  try {
    const launch = f.boot(opts => {
      const first = f.launches.length === 0;
      return fakePty(opts, (key, show) => {
        if (key !== '\r') return;
        if (first) {
          show(busyScreen);
          void broker.handleJsonRpc({
            method: 'tools/call',
            id: 1,
            params: { name: broker.listMcpTools()[0]!.name as string, arguments: {} },
          });
        } else {
          f.emitText('Rebuilt answer');
          show(readyScreen);
        }
      });
    });

    const tools: GeminiGenerateRequest['tools'] = [
      { functionDeclarations: [{ name: 'ping', parameters: { type: 'object', properties: {} } }] },
    ];
    const r1 = await f.worker(launch, { mcpServer: server }).generate({
      model,
      sessionHash: 's5',
      stream: false,
      request: { contents: [{ role: 'user', parts: [{ text: 'original prompt' }] }], tools },
    });
    const fc = r1.candidates[0]!.content.parts.find(p => p.functionCall)?.functionCall!;
    expect(fc).toBeDefined();
    expect(r1.timings?.firstTokenMs).toBeUndefined();

    const r2 = await f.worker(launch, { mcpServer: server }).generate({
      model,
      sessionHash: 's5',
      stream: false,
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'edited prompt' }] },
          { role: 'model', parts: [{ functionCall: fc }] },
          { role: 'user', parts: [{ functionResponse: { id: fc.id, name: fc.name, response: { ok: true } } }] },
        ],
        tools,
      },
    });
    expect(r2.timings?.spareMissReason).toBe('history_changed');
    expect(typeof r2.timings?.firstTokenMs).toBe('number');
  } finally {
    console.warn = warn;
    await f.cleanup();
  }
}));
