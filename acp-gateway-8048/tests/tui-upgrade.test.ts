import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { SessionToolBroker, LoopbackMcpServer } from '../src/acp/loopback-mcp';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTuiLaunchArgs, classifyExperimentsLogChunk, prepareWorkspaceControlFiles, resolveExperimentsTimeoutMs, TUI_DENIED_PERMISSIONS, waitForExperimentsReady } from '../src/tui/isolation';
import { computeChatKey, computeReplyKey, extractPreToolUseHistory, isSideChannelRequest, TuiConversationStore, type TuiNormalizedMessage } from '../src/tui/conversation-store';
import { TuiPtyProcess, VtScreen, type TuiPtyOptions } from '../src/tui/pty';
import { ParkedTurnManager, PendingQuestionManager } from '../src/tui/mcp-bridge';
import type { TuiSessionWorker as Worker, TuiSpare, TuiWarmRequest } from '../src/tui/worker';
import type { AccountRecord, GatewayConfig, GeminiContent, GeminiGenerateRequest } from '../src/types';
import type { LiveDbWatcher, LiveDbWatcherOptions } from '../src/tui/live-db';

// The gateway store is constructed on import. Never inherit a live DB path
// when running this file in a shell with gateway variables already set.
const oldDbPath = process.env.AGY_DB_PATH;
const oldConversationsDir = process.env.AGY_8048_CONVERSATIONS_DIR;
process.env.AGY_DB_PATH = ':memory:';
delete process.env.AGY_8048_CONVERSATIONS_DIR;
const { TuiWorkerPool } = await import('../src/tui/pool');
const { createTuiSpare, prepareTurnAttachments, TuiSessionWorker } = await import('../src/tui/worker');
if (oldDbPath === undefined) delete process.env.AGY_DB_PATH;
else process.env.AGY_DB_PATH = oldDbPath;
if (oldConversationsDir !== undefined) process.env.AGY_8048_CONVERSATIONS_DIR = oldConversationsDir;

async function inTemp<T>(run: (root: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tui-upgrade-'));
  const conversationsDir = process.env.AGY_8048_CONVERSATIONS_DIR;
  delete process.env.AGY_8048_CONVERSATIONS_DIR;
  try { return await run(dir); } finally {
    if (conversationsDir !== undefined) process.env.AGY_8048_CONVERSATIONS_DIR = conversationsDir;
    rmSync(dir, { recursive: true, force: true });
  }
}
const capabilities = { supportsConversation: true, supportsIncludeDefaultCustomizations: true, supportsLogFile: true };
const neverExit = new Promise<number | null>(() => {});
const user = (text: string): TuiNormalizedMessage => ({ role: 'user', text });
const assistant = (text: string): TuiNormalizedMessage => ({ role: 'assistant', text });

test('TUI permissions keep Windows media tool gating and MCP allow', () => inTemp(async root => {
  for (const hasTools of [false, true]) {
    const args = buildTuiLaunchArgs({ workspace: root, model: 'gemini', hasTools, capabilities, logFile: join(root, 'log') });
    const { permissions } = JSON.parse(args[args.indexOf('--settings') + 1]!);
    expect(permissions.deny).toEqual([...TUI_DENIED_PERMISSIONS]);
    expect(permissions.deny).not.toContain('read_file(*)');
    expect(permissions.deny).not.toContain('view_file(*)');
    expect(permissions.allow).toEqual(hasTools ? ['mcp(agy8048/*)'] : undefined);
    expect(args[args.indexOf('--log-file') + 1]).toBe(join(root, 'log'));
  }
  const { allowedReadFiles } = await prepareTurnAttachments({ workspace: root, model: 'gemini', allowAttachmentRead: true,
    preferReadFileForMedia: true, messages: [{ ...user('image'), attachments: [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] }] });
  const denied = join(root, 'unlisted.png'); writeFileSync(denied, 'not on the allowlist');
  const gate = prepareWorkspaceControlFiles({ workspaceDir: root, allowedReadFiles });
  expect(JSON.parse(readFileSync(join(root, '.agents', 'allowed-files.json'), 'utf8'))).toEqual(allowedReadFiles);
  expect(readFileSync(join(root, '.agents', 'hooks.json'), 'utf8')).toContain('PreToolUse');
  if (process.platform === 'win32') expect(gate.hookGateCmdPath.endsWith('tool-gate.cmd')).toBe(true);
  for (const [file, decision] of [[allowedReadFiles[0], 'allow'], [denied, 'deny']]) {
    const result = Bun.spawnSync([process.execPath, 'run', gate.hookGateScriptPath], {
      cwd: root, stdin: Buffer.from(JSON.stringify({ tool_name: 'read_file', tool_input: { Path: file } })),
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString()).decision).toBe(decision);
  }
}));

const noise = 'E... errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.\n';
const refresh = 'I... experiment_manager.go:66] Starting experiment refresh after login\n';
const success = 'I... experiment_manager.go:70] Experiments refreshed after login\n';
const timeoutLog = 'E... experiment_manager.go:56] Timed out waiting for experiments to refresh\n';

test('experiments classify only post-login timeout and real failures as terminal', () => {
  const state = { sawRefreshStart: false };
  expect(classifyExperimentsLogChunk(noise + timeoutLog, state)).toBe('pending');
  expect(classifyExperimentsLogChunk(refresh, state)).toBe('pending');
  expect(classifyExperimentsLogChunk(timeoutLog, state)).toBe('failed');
  expect(classifyExperimentsLogChunk('E... errorreport.go:282] Failed to poll ListExperiments: upstream\n', state)).toBe('failed');
  expect(classifyExperimentsLogChunk(success, state)).toBe('ready');
  expect(resolveExperimentsTimeoutMs({})).toBe(10_000);
  expect(resolveExperimentsTimeoutMs({ AGY_TUI_EXPERIMENTS_MS: 'bad' })).toBe(10_000);
  expect(resolveExperimentsTimeoutMs({ AGY_TUI_EXPERIMENTS_MS: '0' })).toBe(0);
});

test('experiments tail ignores stale success and accepts a split appended success', () => inTemp(async root => {
  const logFile = join(root, 'cli.log');
  writeFileSync(logFile, success + noise + timeoutLog);
  const initialOffset = readFileSync(logFile).length;
  const opts = { logFile, initialOffset, timeoutMs: 5000, signal: new AbortController().signal, exited: neverExit, pollIntervalMs: 5 };
  const done = waitForExperimentsReady(opts);
  appendFileSync(logFile, noise + timeoutLog + refresh + success.slice(0, -10));
  let resolved = false;
  void done.then(() => { resolved = true; });
  await Bun.sleep(30);
  expect(resolved).toBe(false);
  appendFileSync(logFile, success.slice(-10));
  expect(await done).toBe('ready');
  expect(await waitForExperimentsReady({ ...opts, initialOffset: readFileSync(logFile).length,
    timeoutMs: resolveExperimentsTimeoutMs({ AGY_TUI_EXPERIMENTS_MS: '15' }) })).toBe('timeout');
  appendFileSync(logFile, timeoutLog);
  expect(await waitForExperimentsReady(opts)).toBe('ready');
  writeFileSync(logFile, refresh + timeoutLog);
  expect(await waitForExperimentsReady({ ...opts, initialOffset: 0 })).toBe('failed');
  expect(await waitForExperimentsReady({ ...opts, timeoutMs: 0 })).toBe('skipped');
  expect(await waitForExperimentsReady({ ...opts, exited: Promise.resolve(0) })).toBe('skipped');
}));

test('checkpoints retain hits and ancestors across a side lookup and a mainline save', () => inTemp(root => {
  const store = new TuiConversationStore(root);
  const pre = [user('main')], anchor = assistant('main answer');
  const entry = { chatKey: computeChatKey(pre), replyKey: computeReplyKey(anchor), conversationId: 'C1', updatedAt: Date.now() };
  store.saveConversation('a', entry);
  const branch = [...pre, anchor, user('/btw side question')];
  const match = store.takeMatchingConversation('a', branch)!;
  expect(isSideChannelRequest(branch, match.pendingMessages)).toBe(true);
  expect(isSideChannelRequest(pre, pre, { stateless: true })).toBe(true);
  expect(isSideChannelRequest([user('Generate a concise title for this conversation: hello')], undefined)).toBe(true);
  expect(match.entry.hitCount).toBe(1);
  const continued = [...pre, anchor, user('main follow-up')];
  expect(new TuiConversationStore(root).takeMatchingConversation('a', continued)?.entry.hitCount).toBe(2);
  const persisted = new TuiConversationStore(root);
  persisted.saveConversation('a', { ...entry, chatKey: computeChatKey(continued), turnDepth: 4 });
  expect(persisted.takeMatchingConversation('a', continued)?.conversationId).toBe('C1');
  persisted.invalidateConversation('a', 'C1');
  expect(persisted.takeMatchingConversation('a', continued)).toBeNull();
}));

const readyScreen = '? for shortcuts';
const busyScreen = 'esc to cancel';
const approvalScreen = 'Permission required\r\n1. Allow once\r\n2. No, deny';
const trustScreen = 'Do you trust the files in this folder?\r\n1. Yes, trust this folder\r\n2. No';
const questionScreen = (n = 1) => 'Question ' + n + '/2\r\nWhich option ' + n + '?\r\n1. Alpha\r\n2. Beta\r\n3. Other (type your answer)';

function fakePty(opts: TuiPtyOptions, onKey?: (key: string, show: (screen: string) => void) => void, initial = readyScreen) {
  const keys: string[] = [];
  let killed = 0;
  let ended = false;
  let feed!: (s: string) => void;
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>(resolve => { resolveExit = resolve; });
  const exit = () => { if (!ended) { ended = true; resolveExit(0); } };
  const show = (s: string) => feed('\x1b[2J\x1b[H' + s);
  const term = { write(key: string) { keys.push(key); onKey?.(key, show); }, close() {} };
  const pty = new TuiPtyProcess(opts, (_argv, { terminal }) => {
    feed = s => terminal.data(term, new TextEncoder().encode(s));
    return { terminal: term, exited, kill() { killed++; exit(); } };
  });
  show(initial);
  return { pty, keys, show, exit, get killed() { return killed; } };
}

const role = (role: 'user' | 'model', text: string): GeminiContent => ({ role, parts: [{ text }] });
const model = 'gemini';
const call = (worker: Worker, contents: GeminiContent[], tools?: GeminiGenerateRequest['tools']) =>
  worker.generate({ model, sessionHash: 'test', stream: false, request: { contents, tools } });
const answer = (r: Awaited<ReturnType<typeof call>>) => r.candidates[0]!.content.parts.filter(p => !p.thought).map(p => p.text ?? '').join('');
const rawPtyOptions: TuiPtyOptions = { agyBin: 'never-spawn', cwd: '.', env: {} };

function fixture(root: string, overrides: Partial<ConstructorParameters<typeof TuiSessionWorker>[0]> = {}) {
  const homeDir = join(root, 'home');
  const cli = join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), 'offline-token-fixture');
  const account = { id: 'a', homeDir, proxyUrl: '' } as AccountRecord;
  const config = { tuiTurnTimeoutMs: 2200, tuiParkTimeoutMs: 1700, tuiSparesMax: 2,
    tuiCarryConversations: false, tuiAllowAttachmentRead: true } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const pendingQuestions = new PendingQuestionManager();
  const parkedTurns = new ParkedTurnManager();
  let watcherOptions: LiveDbWatcherOptions | undefined;
  let watchedText = '';
  let marks = 0;
  const launches: Array<ReturnType<typeof fakePty> & { opts: TuiPtyOptions }> = [];
  const watcher = (opts: LiveDbWatcherOptions): LiveDbWatcher => {
    watcherOptions = opts;
    watchedText = '';
    return {
      convId: opts.knownConvId,
      start() {}, stop() {}, poll() {}, hasTurnActivity: () => !!watchedText,
      markTurnBoundary() { marks++; watchedText = ''; },
      setOnPart(cb) { opts.onPart = cb; },
      readTranscriptAnswer: () => undefined,
      async waitForFinalAndUsage() { return { text: watchedText, thinking: '', toolCalls: [], convId: opts.knownConvId }; },
      snapshotStepBaseline: () => ({ idx: 0, usageCursor: { source: null, idx: -1, generationIdx: -1 } }),
    } as Pick<LiveDbWatcher, 'convId' | 'start' | 'stop' | 'poll' | 'hasTurnActivity' | 'markTurnBoundary'
      | 'setOnPart' | 'readTranscriptAnswer' | 'waitForFinalAndUsage' | 'snapshotStepBaseline'> as LiveDbWatcher;
  };
  const setText = (text: string) => { watchedText = text; watcherOptions?.onPart?.({ text }); };
  const boot = (factory: (opts: TuiPtyOptions) => ReturnType<typeof fakePty>) => (opts: TuiPtyOptions) => {
    const handle = factory(opts);
    launches.push({ ...handle, get killed() { return handle.killed; }, opts });
    return handle.pty;
  };
  const leaving = new Set<Promise<void>>();
  const worker = (launchPty: (opts: TuiPtyOptions) => TuiPtyProcess, extra: typeof overrides = {}) => new TuiSessionWorker({
    account, getConfig: () => config, dataRoot: root, conversationStore, pendingQuestions, parkedTurns,
    probeCapabilities: () => capabilities, ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
    waitForExperiments: async () => 'ready', askQuestionDebounceMs: 5, forgetWhenUnprotected: () => {},
    trackLeaving: (task) => {
      const settled = task.then(() => {}, () => {});
      leaving.add(settled);
      void settled.then(() => leaving.delete(settled));
      return settled;
    },
    launchPty, createWatcher: watcher, ...overrides, ...extra,
  });
  const cleanup = async () => {
    await Promise.all([pendingQuestions.shutdownAll(), parkedTurns.shutdownAll()]);
    await Promise.all([...leaving]);
  };
  return { account, cli, config, conversationStore, pendingQuestions, parkedTurns, worker, boot, launches, setText, cleanup,
    get marks() { return marks; } };
}

test('screen distinguishes approval, workspace trust and numbered questions', async () => {
  const screen = new VtScreen();
  const show = (s: string) => screen.feed('\x1b[2J\x1b[H' + s);
  show(approvalScreen);
  expect(screen.detectApprovalPrompt()?.denyOptionIndex).toBe(2);
  show('1. Yes, continue\r\n2. No, reject');
  expect(screen.detectApprovalPrompt()?.denyOptionIndex).toBe(2);
  show(trustScreen);
  expect(screen.detectWorkspaceTrustPrompt()).toContain('trust');
  expect(screen.detectApprovalPrompt()).toBeNull();
  show('Question 1/2\r\nChoose a setting\r\n1. Yes, continue\r\n2. No, reject\r\n3. Write-in');
  expect(screen.detectApprovalPrompt()).toBeNull();
  expect(screen.detectAskQuestionPrompt()?.options[2]).toEqual({ index: 3, label: 'Write-in', isWriteIn: true });
  show('Pick a color\r\n1. Red\r\n2. Write-in');
  expect(screen.detectAskQuestionPrompt()?.questionText).toBe('Pick a color');
  const h = fakePty(rawPtyOptions, undefined, trustScreen);
  try {
    await expect(h.pty.waitForReady(2000)).rejects.toThrow('workspace trust prompt');
    h.pty.denyApprovalPrompt({ snippet: 'Allow access' });
    expect(h.keys).toEqual(['\x1b']);
  } finally { await h.pty.dispose(); }
});

test('worker denies a built-in approval, returns existing text and releases PTY', () => inTemp(async root => {
  const f = fixture(root);
  try {
    const launch = f.boot(opts => fakePty(opts, (key, show) => {
      if (key === '\r') { f.setText('Before approval.'); show(approvalScreen); }
    }));
    const result = await call(f.worker(launch), [role('user', 'Run a turn')]);
    expect(result.candidates[0]?.finishReason).toBe('STOP');
    expect(answer(result)).toBe('Before approval.\n\n[Gateway notice: Built-in tool approval prompt was automatically denied for safety.]');
    expect(f.launches[0]?.keys.at(-1)).toBe('2\r');
    expect(f.launches[0]?.killed).toBe(1);
  } finally { await f.cleanup(); }
}));

test('worker immediately escapes a trust screen during startup and never submits', () => inTemp(async root => {
  const f = fixture(root);
  try {
    const launch = f.boot(opts => fakePty(opts, undefined, trustScreen));
    let waitedForExperiments = false;
    const worker = f.worker(launch, { waitForExperiments: async () => { waitedForExperiments = true; return 'ready'; } });
    await expect(call(worker, [role('user', 'do not submit')])).rejects.toMatchObject({
      code: 'TRANSPORT_ERROR', message: 'TUI workspace trust prompt detected; workspace is not trusted', rawError: expect.stringContaining('trust'),
    });
    expect(f.launches[0]?.keys).toEqual(['\x1b']);
    expect(f.launches[0]?.killed).toBe(1);
    expect(waitedForExperiments).toBe(false);
  } finally { await f.cleanup(); }
}));

test('two native questions resume same PTY with a numbered choice and a literal write-in', () => inTemp(async root => {
  const f = fixture(root);
  try {
    let phase = 0;
    const launch = f.boot(opts => fakePty(opts, (key, show) => {
      if (phase === 0 && key === '\r') {
        phase++; f.setText('I need input.'); show(questionScreen());
      } else if (phase === 1 && key === '2\r') {
        phase++; show(questionScreen(2));
      } else if (phase === 2 && key === '3\r') {
        phase++; show('Type your answer');
      } else if (phase === 3 && key === '\r') {
        phase++; f.setText('Finished.'); show(readyScreen);
      }
    }));
    const contents = [role('user', 'Ask two questions')];
    const worker = f.worker(launch);
    const first = await call(worker, contents);
    expect(first.candidates[0]?.finishReason).toBe('STOP');
    expect(answer(first)).toBe('I need input.\n\nQuestion 1/2\nWhich option 1?\n1. Alpha\n2. Beta\n3. Other (type your answer)');
    expect(worker.isParked()).toBe(true);
    expect(f.pendingQuestions.size).toBe(1);
    expect(f.launches[0]?.pty.isAlive).toBe(true);
    contents.push(role('model', answer(first)), role('user', '2'));
    const second = await call(f.worker(launch), contents);
    expect(answer(second)).toStartWith('Question 2/2');
    contents.push(role('model', answer(second)), role('user', 'Custom answer'));
    expect(answer(await call(f.worker(launch), contents))).toBe('Finished.');
    expect(f.launches).toHaveLength(1);
    expect(f.launches[0]?.keys.slice(-4)).toEqual(['2\r', '3\r', '\x1b[200~Custom answer\x1b[201~', '\r']);
    expect(f.marks).toBe(4);
    expect(f.pendingQuestions.size).toBe(0);
  } finally { await f.cleanup(); }
}));

test('an exited question PTY is cleared and the next turn starts with full history', () => inTemp(async root => {
  const f = fixture(root);
  try {
    const launch = f.boot(opts => {
      const first = f.launches.length === 0;
      return fakePty(opts, (key, show) => {
        if (key !== '\r') return;
        if (first) show(questionScreen());
        else { f.setText('Rebuilt.'); show(readyScreen); }
      });
    });
    const contents = [role('user', 'Original input')];
    const first = await call(f.worker(launch), contents);
    f.launches[0]!.exit();
    await f.launches[0]!.pty.exited;
    contents.push(role('model', answer(first)), role('user', 'Alpha'));
    expect(answer(await call(f.worker(launch), contents))).toBe('Rebuilt.');
    expect(f.launches).toHaveLength(2);
    expect(f.launches[1]?.keys[0]).toContain('Original input');
    expect(f.launches[1]?.keys[0]).toContain('Which option 1?');
    expect(f.pendingQuestions.size).toBe(0);
  } finally { await f.cleanup(); }
}));

test('pending question manager rejects changed history and expires the retained lease', () => inTemp(async root => {
  const f = fixture(root);
  try {
    f.config.tuiParkTimeoutMs = 70;
    const launch = f.boot(opts => fakePty(opts, (key, show) => { if (key === '\r') show(questionScreen()); }));
    const result = await call(f.worker(launch, { askQuestionDebounceMs: 0 }), [role('user', 'original')]);
    const claim = (text: string) => f.pendingQuestions.claimMatching({ accountId: f.account.id, model,
      messages: [user(text), assistant(answer(result)), user('Alpha')] });
    expect(claim('tampered')).toBeNull();
    expect(f.pendingQuestions.size).toBe(1);
    await Bun.sleep(100);
    expect(claim('original')).toBeNull();
    expect(f.launches[0]?.killed).toBe(1);
  } finally { await f.cleanup(); }
}));

test('new, resumed, and spare launches all await their own experiments gate; fallback starts at EOF', () => inTemp(async root => {
  const f = fixture(root);
  try {
    const options: Parameters<typeof waitForExperimentsReady>[0][] = [];
    const logByPty: string[] = [];
    let releaseGate!: () => void;
    let enterGate!: () => void;
    let entered = new Promise<void>(resolve => { enterGate = resolve; });
    const waitForExperiments = async (opts: Parameters<typeof waitForExperimentsReady>[0]) => {
      options.push(opts);
      await new Promise<void>(resolve => { releaseGate = resolve; enterGate(); });
      return 'ready' as const;
    };
    const launch = f.boot(opts => {
      const log = opts.args?.indexOf('--log-file') ?? -1;
      if (log >= 0) {
        logByPty.push(opts.args![log + 1]!);
        writeFileSync(logByPty.at(-1)!, success);
      }
      return fakePty(opts, key => { if (key === '\r') f.setText('ready'); });
    });
    const first = call(f.worker(launch, { waitForExperiments }), [role('user', 'First turn')]);
    await entered;
    expect(f.launches[0]?.keys).toHaveLength(0);
    expect(options[0]?.initialOffset).toBe(0);
    releaseGate(); await first;
    f.config.tuiCarryConversations = true;
    f.conversationStore.saveConversation('a', { chatKey: computeChatKey([user('seed')]), replyKey: computeReplyKey(assistant('reply')),
      conversationId: 'C1', updatedAt: Date.now() });
    const fallbackLog = join(f.cli, 'cli.log');
    writeFileSync(fallbackLog, success);
    entered = new Promise<void>(resolve => { enterGate = resolve; });
    const resumed = call(f.worker(launch, { waitForExperiments, probeCapabilities: () => ({ ...capabilities, supportsLogFile: false }) }),
      [role('user', 'seed'), role('model', 'reply'), role('user', 'follow-up')]);
    await entered;
    expect(f.launches[1]?.opts.args).toContain('--conversation');
    expect(f.launches[1]?.keys).toHaveLength(0);
    expect(options[1]?.logFile).toBe(fallbackLog);
    expect(options[1]?.initialOffset).toBe(Buffer.byteLength(success));
    releaseGate(); await resumed;
    entered = new Promise<void>(resolve => { enterGate = resolve; });
    let spareReady = false;
    const pendingSpare = createTuiSpare({ account: f.account, model, agyBin: 'fake-agy', fingerprint: 'offline',
      toolsHash: '', conversationId: 'C2', lastUsedAt: Date.now(), dataRoot: root, timeoutMs: 1700, key: 'test',
      launchPty: launch, probeCapabilities: () => capabilities, waitForExperiments }).then(s => { spareReady = true; return s; });
    await entered;
    expect(spareReady).toBe(false);
    expect(logByPty[1]).not.toBe(logByPty[0]);
    releaseGate();
    const spare = await pendingSpare;
    await spare.dispose();
    expect(() => readFileSync(logByPty[1]!)).toThrow();
  } finally { await f.cleanup(); }
}));

test('side continuation uses a private snapshot and does not consume or replace C1', () => inTemp(async root => {
  const f = fixture(root);
  try {
    f.config.tuiCarryConversations = true;
    const dbDir = join(f.cli, 'conversations'); mkdirSync(dbDir);
    const dbFile = join(dbDir, 'C1.db');
    const create = new Database(dbFile);
    create.run('CREATE TABLE fixture (value TEXT)');
    create.run("INSERT INTO fixture VALUES ('main')");
    create.close();
    const pre = [user('Main question')], reply = assistant('Main reply');
    f.conversationStore.saveConversation('a', { chatKey: computeChatKey(pre), replyKey: computeReplyKey(reply),
      conversationId: 'C1', updatedAt: Date.now() });
    let takes = 0;
    const warm: TuiWarmRequest[] = [];
    const launch = f.boot(opts => {
      if (f.launches.length === 0) {
        expect(opts.args?.slice(-4)).toContain('C1');
        const tempHome = opts.env.HOME!;
        const fork = new Database(join(tempHome, '.gemini', 'antigravity-cli', 'conversations', 'C1.db'), { readwrite: true });
        try { fork.run("INSERT INTO fixture VALUES ('branch')"); }
        finally { fork.close(); }
      }
      return fakePty(opts, key => { if (key === '\r') f.setText('Answered.'); });
    });
    const extra = { takeSpare: async (request: TuiWarmRequest) => { expect(request.conversationId).toBe('C1'); takes++; return undefined; },
      warmSpare: (request: TuiWarmRequest) => { warm.push(request); } };
    const prefix = [role('user', pre[0]!.text), role('model', reply.text)];
    expect(answer(await call(f.worker(launch, extra), [...prefix, role('user', '/btw question')]))).toBe('Answered.');
    expect(takes).toBe(0);
    expect(warm).toHaveLength(0);
    expect(f.conversationStore.takeMatchingConversation('a', [...pre, reply, user('normal follow-up')])?.conversationId).toBe('C1');
    const source = new Database(dbFile, { readonly: true });
    try { expect(source.query<{ value: string }, []>('SELECT value FROM fixture').all().map(row => row.value)).toEqual(['main']); }
    finally { source.close(); }
    expect(answer(await call(f.worker(launch, extra), [...prefix, role('user', 'Main follow-up')]))).toBe('Answered.');
    expect(takes).toBe(1);
    expect(f.launches[1]?.opts.args).toContain('C1');
  } finally { await f.cleanup(); }
}));

test('spare admission and trimming keep higher priority and newer same-tier mainlines', () => inTemp(async root => {
  const f = fixture(root);
  const made = new Map<string, ReturnType<typeof fakePty>>();
  const pool = new TuiWorkerPool({ dataRoot: root, getConfig: () => f.config,
    createSpare: async (request) => {
      const h = fakePty(rawPtyOptions); made.set(request.conversationId ?? '', h);
      return { pty: h.pty, key: request.key, accountId: request.account.id, createdAt: Date.now(),
        dispose: () => h.pty.dispose() } as TuiSpare;
    },
  });
  const make = (conversationId: string | undefined, priority: number, lastUsedAt = 10): TuiWarmRequest => ({
    agyBin: 'fake', fingerprint: 'v1', account: f.account, model, toolsHash: '', conversationId, priority, lastUsedAt,
  });
  try {
    const older = make('C1', 2, 10), newer = make('C2', 2, 20);
    pool.warmSpare(older); pool.warmSpare(newer);
    await Bun.sleep(0);
    pool.warmSpare(make(undefined, 0));
    pool.warmSpare({ ...make('side', 3), isSideChannel: true });
    await Bun.sleep(0);
    expect([...made.keys()]).toEqual(['C1', 'C2']);
    pool.setSparesMax(1);
    const h = await pool.takeSpare(newer);
    expect(h?.pty).toBe(made.get('C2')?.pty);
    expect(await pool.takeSpare(older)).toBeUndefined();
    expect(made.get('C1')?.killed).toBe(1);
    await h?.dispose();
  } finally { await pool.shutdownAll(); await f.cleanup(); }
}));

const tool = (description: string) => [{ functionDeclarations: [{ name: 'get_value', description, parameters: { type: 'object' } }] }];
const toolResult = (id: string) => ({ id, name: 'get_value', response: { value: 'latest tool result' } });
const asTool = (id: string): GeminiContent => ({ role: 'user', parts: [{ functionResponse: toolResult(id) }] });
const toolCall = (result: Awaited<ReturnType<typeof call>>) => result.candidates[0]!.content.parts.find(p => p.functionCall)?.functionCall;
function brokerFixture() {
  let broker: SessionToolBroker;
  let deliveries = 0;
  let unregisters = 0;
  const server = { registerSession(b: SessionToolBroker) {
    broker = b;
    const deliver = b.deliverResults.bind(b);
    b.deliverResults = payloads => { deliveries++; return deliver(payloads); };
    void b.handleJsonRpc({ method: 'tools/list', id: 0 });
    return { token: 'fixture', url: 'http://127.0.0.1/offline', unregister: () => { unregisters++; b.cancelAllPending('test cleanup'); } };
  } } as LoopbackMcpServer;
  const invoke = () => broker.handleJsonRpc({ method: 'tools/call', id: 1,
    params: { name: broker.listMcpTools()[0]?.name, arguments: {} } });
  return { server, invoke, get deliveries() { return deliveries; }, get unregisters() { return unregisters; } };
}
const successfulToolResponse = (rpc: Awaited<ReturnType<SessionToolBroker['handleJsonRpc']>>) =>
  !(rpc.body as { result?: { isError?: boolean } }).result?.isError;

test('parked fingerprint includes the previous tool cycle and permits two consecutive unchanged claims', () => inTemp(async root => {
  const f = fixture(root);
  const b = brokerFixture();
  try {
    const launch = f.boot(opts => fakePty(opts, (key, show) => {
      if (key !== '\r') return;
      show(busyScreen);
      void b.invoke().then(result => successfulToolResponse(result) ? b.invoke() : undefined).then(result => {
        if (result && successfulToolResponse(result)) { f.setText('Two calls completed.'); show(readyScreen); }
      });
    }));
    const tools = tool('version one');
    const history = [role('user', 'Fetch values')];
    const gen = () => call(f.worker(launch, { mcpServer: b.server }), history, tools);
    const first = toolCall(await gen())!;
    expect(first.name).toBe('get_value');
    history.push({ role: 'model', parts: [{ functionCall: first }] }, asTool(first.id!));
    const second = toolCall(await gen())!;
    expect(second.id).not.toBe(first.id);
    history.push({ role: 'model', parts: [{ functionCall: second }] }, asTool(second.id!));
    expect(answer(await gen())).toBe('Two calls completed.');
    expect(b.deliveries).toBe(2);
    expect(f.launches).toHaveLength(1);
    expect(f.parkedTurns.size).toBe(0);
  } finally { await f.cleanup(); }
}));

for (const tamper of ['history', 'tools'] as const) {
  test('parked ' + tamper + ' change disposes old PTY and rebuilds from full history, not checkpoint', () => inTemp(async root => {
    const f = fixture(root);
    const b = brokerFixture();
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };
    try {
      f.config.tuiCarryConversations = true;
      let checkpointLookups = 0;
      const take = f.conversationStore.takeMatchingConversation.bind(f.conversationStore);
      f.conversationStore.takeMatchingConversation = (...args) => { checkpointLookups++; return take(...args); };
      const launch = f.boot(opts => {
        const first = !f.launches.length;
        return fakePty(opts, (key, show) => {
          if (key !== '\r') return;
          if (first) { show(busyScreen); void b.invoke(); }
          else { f.setText('Recovered with current input.'); show(readyScreen); }
        });
      });
      const gen = (contents: GeminiContent[], tools: GeminiGenerateRequest['tools']) => call(f.worker(launch, { mcpServer: b.server }), contents, tools);
      const initialText = 'original history';
      const first = toolCall(await gen([role('user', initialText)], tool('version one')))!;
      const latestText = tamper === 'history' ? 'edited history' : initialText;
      const latest = [role('user', latestText), { role: 'model', parts: [{ functionCall: first }] }, asTool(first.id!)];
      expect(answer(await gen(latest, tool(tamper === 'tools' ? 'version two' : 'version one')))).toBe('Recovered with current input.');
      expect(checkpointLookups).toBe(1);
      expect(f.launches).toHaveLength(2);
      expect(f.launches[0]?.killed).toBe(1);
      expect(b.unregisters).toBeGreaterThanOrEqual(1);
      expect(b.deliveries).toBe(0);
      expect(f.launches[1]?.opts.args).not.toContain('--conversation');
      expect(f.launches[1]?.keys[0]).toContain(latestText);
      expect(f.launches[1]?.keys[0]).toContain('latest tool result');
      expect(warnings.map(line => JSON.parse(line))).toContainEqual({
        event: 'tui_parked_turn_rejected', reason: 'history_changed', accountId: 'a', model, callIds: [first.id],
        historyMatched: tamper !== 'history', toolsMatched: tamper !== 'tools',
      });
    } finally { console.warn = warn; await f.cleanup(); }
  }));
}

test('pre-tool history uses the last assistant function-call boundary', () => {
  const old: TuiNormalizedMessage = { ...assistant('call 1'), toolCalls: [{ id: '1' }] };
  const response: TuiNormalizedMessage = { role: 'tool', text: 'result 1', toolCallId: '1' };
  const next: TuiNormalizedMessage = { ...assistant('call 2'), toolCalls: [{ id: '2' }] };
  expect(extractPreToolUseHistory([user('start'), old, response, next, { ...response, toolCallId: '2' }])).toEqual([user('start'), old, response]);
  expect(extractPreToolUseHistory([user('no calls')])).toBeNull();
});

test('question debounce waits for options from a later terminal redraw', async () => {
  const h = fakePty(rawPtyOptions);
  try {
    h.show('Question 1/1\r\nPick one\r\n1. Alpha');
    const outcome = h.pty.waitForIdle(1_000, undefined, { askQuestionDebounceMs: 100 });
    await Bun.sleep(10);
    h.show('Question 1/1\r\nPick one\r\n1. Alpha\r\n2. Beta');
    const result = await outcome;
    expect(result?.kind === 'askQuestion' ? result.prompt.options.map(o => o.label) : null).toEqual(['Alpha', 'Beta']);
  } finally { await h.pty.dispose(); }
});

test('workspace trust appearing during experiments promptly cancels startup', () => inTemp(async root => {
  const f = fixture(root);
  try {
    const launch = f.boot(opts => fakePty(opts));
    let requested!: () => void;
    const started = new Promise<void>(resolve => { requested = resolve; });
    const worker = f.worker(launch, { waitForExperiments: ({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve('skipped'), { once: true });
      requested();
    }) });
    const pending = call(worker, [role('user', 'never submit')]);
    await started;
    f.launches[0]!.show(trustScreen);
    await expect(pending).rejects.toMatchObject({ code: 'TRANSPORT_ERROR', rawError: expect.stringContaining('trust') });
    expect(f.launches[0]?.keys).toEqual(['\x1b']);
  } finally { await f.cleanup(); }
}));

test('checkpoint retention caps one conversation at six and protects a hit from cold branches', () => inTemp(root => {
  const store = new TuiConversationStore(root);
  const stamp = Date.now();
  const save = (prefix: string, id: string, turnDepth?: number) => store.saveConversation('a', {
    chatKey: computeChatKey([user(prefix)]), replyKey: computeReplyKey(assistant('reply')),
    updatedAt: stamp, conversationId: id, turnDepth,
  });
  const lookup = (prefix: string) => store.takeMatchingConversation('a', [user(prefix), assistant('reply'), user('more')]);
  for (let i = 1; i <= 7; i++) save('main ' + i, 'C1', 5);
  expect(lookup('main 1')).toBeNull();
  expect(lookup('main 2')?.conversationId).toBe('C1');
  expect(lookup('main 7')?.conversationId).toBe('C1');
  save('old hit', 'hot'); expect(lookup('old hit')?.conversationId).toBe('hot');
  for (let i = 0; i < 35; i++) save('branch ' + i, 'cold-' + i);
  expect(lookup('old hit')?.conversationId).toBe('hot');
  expect(lookup('main 7')?.conversationId).toBe('C1');
  expect(lookup('branch 0')).toBeNull();
}));

test('definitive experiments failure stops TUI before prompt submission', () => inTemp(async root => {
  const f = fixture(root);
  try {
    const launch = f.boot(opts => fakePty(opts));
    const waitForExperiments = async () => 'failed' as const;
    await expect(call(f.worker(launch, { waitForExperiments }), [role('user', 'Must not submit')])).rejects.toMatchObject({
      code: 'TRANSPORT_ERROR', stage: 'boot', rawError: 'TUI_EXPERIMENTS_REFRESH_FAILED',
    });
    expect(f.launches).toHaveLength(1);
    expect(f.launches[0]?.keys).toHaveLength(0);
  } finally { await f.cleanup(); }
}));

test('VtScreen unclosed fence does not mask bare 429 warning or ready footer', () => {
  const screen = new VtScreen(100, 24);
  screen.feed('\x1b[2J\x1b[H```\r\npartial snippet\r\n⚠ 429 Too Many Requests\r\n────────────────\r\n? for shortcuts');
  expect(screen.isReady()).toBe(true);
  expect(screen.extractActionableWarningSnippet()).toContain('429 Too Many Requests');
});

test('TUI worker invokes onToolCall immediately on MCP call arrival even if DB poll fails immediately', () => inTemp(async root => {
  const f = fixture(root);
  const b = brokerFixture();
  try {
    let toolNotified = 0;
    let pollErrCb: ((err: unknown) => void) | undefined;
    const launch = f.boot(opts => fakePty(opts, (key, show) => {
      if (key !== '\r') return;
      show(busyScreen);
      void b.invoke();
      setTimeout(() => pollErrCb?.(new Error('simulated db read error')), 1);
    }));
    const worker = f.worker(launch, {
      mcpServer: b.server,
      createWatcher: (opts) => ({
        convId: opts.knownConvId,
        start() {}, stop() {}, poll() {}, hasTurnActivity: () => false,
        markTurnBoundary() {}, setOnPart(cb) { opts.onPart = cb; },
        setOnPollError(cb) { pollErrCb = cb as typeof pollErrCb; },
        getPollError: () => undefined,
        readTranscriptAnswer: () => undefined,
        async waitForFinalAndUsage() { return { text: '', thinking: '', toolCalls: [] }; },
        snapshotStepBaseline: () => ({ idx: 0, usageCursor: { source: null, idx: -1, generationIdx: -1 } }),
      } as unknown as LiveDbWatcher),
    });
    const reqParams = {
      model, sessionHash: 'test', stream: false,
      request: { contents: [role('user', 'invoke tool')], tools: tool('desc') },
      onToolCall: () => { toolNotified++; },
    } as Parameters<Worker['generate']>[0];
    await expect(worker.generate(reqParams)).rejects.toThrow('simulated db read error');
    expect(toolNotified).toBeGreaterThanOrEqual(1);
  } finally { await f.cleanup(); }
}));

test('spare PTY exiting after receiving MCP tool call does not rebuild a fresh session', () => inTemp(async root => {
  const f = fixture(root);
  const b = brokerFixture();
  try {
    let toolNotified = 0;
    const launch = f.boot(opts => fakePty(opts));
    const spareLaunch = f.boot(opts => fakePty(opts, (key) => {
      if (key !== '\r') return;
      void b.invoke();
      setTimeout(() => f.launches[0]!.exit(), 2);
    }));
    const spareSession = await createTuiSpare({
      account: f.account, model, agyBin: 'fake-agy', fingerprint: 'offline',
      toolsHash: '', conversationId: undefined, lastUsedAt: Date.now(), dataRoot: root, timeoutMs: 1700, key: 'spare',
      launchPty: spareLaunch, probeCapabilities: () => capabilities, waitForExperiments: async () => 'ready',
      mcpServer: b.server, tools: [{ originalName: 'get_value', mcpName: 'get_value', description: 'd', inputSchema: { type: 'object' }, expectsToolSummary: false }],
    });
    const worker = f.worker(launch, {
      mcpServer: b.server,
      takeSpare: async () => spareSession,
    });
    const reqParams = {
      model, sessionHash: 'test', stream: false,
      request: { contents: [role('user', 'invoke tool on spare')], tools: tool('desc') },
      onToolCall: () => { toolNotified++; },
    } as Parameters<Worker['generate']>[0];
    await expect(worker.generate(reqParams)).rejects.toMatchObject({ code: 'TRANSPORT_ERROR' });
    expect(toolNotified).toBeGreaterThanOrEqual(1);
    // Only the spare launch occurred; no fallback fresh launch was created.
    expect(f.launches).toHaveLength(1);
  } finally { await f.cleanup(); }
}));
