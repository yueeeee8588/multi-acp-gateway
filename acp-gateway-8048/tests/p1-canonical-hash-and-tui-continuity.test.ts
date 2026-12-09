import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs, { mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LoopbackMcpServer, SessionToolBroker, ToolResultPayload } from '../src/acp/loopback-mcp';
import {
  computeChatKey,
  computeReplyKey,
  TuiConversationStore,
  type TuiNormalizedMessage,
} from '../src/tui/conversation-store';
import { LiveDbWatcher, type LiveDbWatcherOptions } from '../src/tui/live-db';
import { ParkedTurnManager } from '../src/tui/mcp-bridge';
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
  const dir = mkdtempSync(join(tmpdir(), 'agy-p1-continuity-'));
  const prev = process.env.AGY_8048_CONVERSATIONS_DIR;
  delete process.env.AGY_8048_CONVERSATIONS_DIR;
  try {
    return await run(dir);
  } finally {
    if (prev !== undefined) process.env.AGY_8048_CONVERSATIONS_DIR = prev;
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
}

const user = (text: string): TuiNormalizedMessage => ({ role: 'user', text });
const assistant = (text: string, toolCalls?: unknown[]): TuiNormalizedMessage => ({
  role: 'assistant',
  text,
  ...(toolCalls ? { toolCalls } : {}),
});
const toolMsg = (text: string, toolCallId = 'fc_1'): TuiNormalizedMessage => ({
  role: 'tool',
  text,
  toolCallId,
});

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
  const delivered: ToolResultPayload[][] = [];
  const server = {
    registerSession(b: SessionToolBroker) {
      broker = b;
      const origDeliver = b.deliverResults.bind(b);
      b.deliverResults = (payloads) => {
        delivered.push(payloads);
        return origDeliver(payloads);
      };
      void b.handleJsonRpc({ method: 'tools/list', id: 0 });
      return {
        token: 'fixture',
        url: 'http://127.0.0.1/offline',
        unregister: () => { b.cancelAllPending('test cleanup'); },
      };
    },
  } as LoopbackMcpServer;
  const invoke = (name?: string, args: Record<string, unknown> = {}) =>
    broker.handleJsonRpc({
      method: 'tools/call',
      id: Math.random(),
      params: { name: name ?? (broker.listMcpTools()[0]!.name as string), arguments: args },
    });
  return { server, invoke, delivered, get broker() { return broker; } };
}

function encodeVarint(n: number): Uint8Array {
  const bytes: number[] = [];
  let v = n;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Uint8Array.from(bytes);
}

function encodeFieldBytes(field: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((field << 3) | 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function encodeStep15Text(text: string): Uint8Array {
  const inner = encodeFieldBytes(1, new TextEncoder().encode(text));
  return encodeFieldBytes(20, inner);
}

// ============================================================================
// P1-1: Canonical toolsHash in TuiSessionWorker
// ============================================================================

test('P1-1: TuiSessionWorker canonicalizes toolsHash across object key reordering while rejecting semantic changes', () => inTemp(async root => {
  const homeDir = join(root, 'home');
  const cli = join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), 'offline-token');
  const account = { id: 'acc-p1-1', homeDir, proxyUrl: '' } as AccountRecord;
  const config = {
    tuiTurnTimeoutMs: 2500,
    tuiParkTimeoutMs: 5000,
    tuiSparesMax: 0,
    tuiCarryConversations: false,
    tuiAllowAttachmentRead: true,
  } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const parkedTurns = new ParkedTurnManager();
  const b = brokerHarness();
  let watchedText = '';
  let watcherOpts: LiveDbWatcherOptions | undefined;
  const launches: Array<ReturnType<typeof fakePty> & { opts: TuiPtyOptions }> = [];
  const leaving = new Set<Promise<void>>();

  const createWorker = () =>
    new TuiSessionWorker({
      account,
      getConfig: () => config,
      dataRoot: root,
      conversationStore,
      parkedTurns,
      probeCapabilities: () => capabilities,
      ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
      waitForExperiments: async () => 'ready',
      forgetWhenUnprotected: () => {},
      trackLeaving: (task) => {
        const p = task.then(() => {}, () => {});
        leaving.add(p);
        void p.then(() => leaving.delete(p));
        return p;
      },
      mcpServer: b.server,
      launchPty: (opts) => {
        const first = launches.length === 0;
        const h = fakePty(opts, (key, show) => {
          if (key !== '\r') return;
          if (first) {
            show(busyScreen);
            void b.invoke('get_weather', { city: 'Tokyo' }).then(() => {
              watchedText = 'Tokyo is 22C';
              watcherOpts?.onPart?.({ text: watchedText });
              show(readyScreen);
            });
          } else {
            watchedText = 'Recovered new session';
            watcherOpts?.onPart?.({ text: watchedText });
            show(readyScreen);
          }
        });
        launches.push({ ...h, get killed() { return h.killed; }, opts });
        return h.pty;
      },
      createWatcher: (opts) => {
        watcherOpts = opts;
        watchedText = '';
        return {
          convId: opts.knownConvId,
          start() {},
          stop() {},
          poll() {},
          hasTurnActivity: () => !!watchedText,
          markTurnBoundary() { watchedText = ''; },
          setOnPart(cb) { opts.onPart = cb; },
          readTranscriptAnswer: () => undefined,
          async waitForFinalAndUsage() { return { text: watchedText, thinking: '', toolCalls: [], convId: opts.knownConvId }; },
          snapshotStepBaseline: () => ({ idx: 0, usageCursor: { source: null, idx: -1, generationIdx: -1 } }),
        } as unknown as LiveDbWatcher;
      },
    });

  try {
    const toolsOrderA: GeminiGenerateRequest['tools'] = [{
      functionDeclarations: [{
        name: 'get_weather',
        description: 'Weather lookup',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string', description: 'City' } },
          required: ['city'],
        },
      }],
    }];
    // Same schema with reordered keys at multiple nesting depths.
    const toolsOrderB: GeminiGenerateRequest['tools'] = [{
      functionDeclarations: [{
        parameters: {
          required: ['city'],
          properties: { city: { description: 'City', type: 'string' } },
          type: 'object',
        },
        description: 'Weather lookup',
        name: 'get_weather',
      }],
    }];

    const r1 = await createWorker().generate({
      model,
      sessionHash: 's1',
      stream: false,
      request: { contents: [{ role: 'user', parts: [{ text: 'Weather?' }] }], tools: toolsOrderA },
    });
    const fc = r1.candidates[0]!.content.parts.find(p => p.functionCall)?.functionCall!;
    expect(fc).toBeDefined();

    // Resuming with reordered keys must hit the same parked PTY (no extra launch!).
    const r2 = await createWorker().generate({
      model,
      sessionHash: 's1',
      stream: false,
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Weather?' }] },
          { role: 'model', parts: [{ functionCall: fc }] },
          { role: 'user', parts: [{ functionResponse: { id: fc.id, name: fc.name, response: { temp: 22 } } }] },
        ],
        tools: toolsOrderB,
      },
    });
    expect(launches).toHaveLength(1);
    expect(r2.candidates[0]!.content.parts.map(p => p.text ?? '').join('')).toBe('Tokyo is 22C');
  } finally {
    await parkedTurns.shutdownAll();
    await Promise.all([...leaving]);
  }
}));

// ============================================================================
// agy-tui 0.1.44: TuiConversationStore constrained continuation
// ============================================================================

test('0.1.44: preserves exact computeChatKey & disk privacy while allowing consistent placeholders and last-turn block removal', () => inTemp(root => {
  const store = new TuiConversationStore(root);
  const pre: TuiNormalizedMessage[] = [
    user('Turn 1 token=[REDACTED] ok'),
    assistant('A1'),
    user('Turn 2 question\n<file path="a.ts">\nconst x = 1;\n</file>\n\n<attached-context id="1" />\nPlease explain.'),
  ];
  const anchor = assistant('Final explanation.');
  store.saveConversation('acc', {
    chatKey: computeChatKey(pre),
    replyKey: computeReplyKey(anchor),
    conversationId: 'conv-44',
    updatedAt: Date.now(),
  }, pre);

  // Disk file must NOT store normalized message text summaries.
  const diskData = JSON.parse(readFileSync(join(root, 'tui-conversations', 'acc.json'), 'utf8'));
  expect(diskData.entries[0].messages).toBeUndefined();

  // Exact match works even from a fresh store instance loaded from disk.
  const freshStore = new TuiConversationStore(root);
  expect(freshStore.takeMatchingConversation('acc', [...pre, anchor, user('Follow up')])?.conversationId).toBe('conv-44');

  // Positive 1: consistent placeholder boundary difference in earlier turn + last-turn block removal.
  const equivalentMsg: TuiNormalizedMessage[] = [
    user('Turn 1 token= [REDACTED] ok'),
    assistant('A1'),
    user('Turn 2 question\nPlease explain.'),
  ];
  expect(store.takeMatchingConversation('acc', [...equivalentMsg, anchor, user('Follow up')])?.conversationId).toBe('conv-44');

  // Positive 2: remove only 1 of 2 blocks in last turn.
  const oneBlockLeft: TuiNormalizedMessage[] = [
    user('Turn 1 token=[REDACTED] ok'),
    assistant('A1'),
    user('Turn 2 question\n<attached-context id="1" />\nPlease explain.'),
  ];
  expect(store.takeMatchingConversation('acc', [...oneBlockLeft, anchor, user('Follow up')])?.conversationId).toBe('conv-44');

  // Negative 1: different redaction placeholder must NOT match.
  const diffPlaceholder: TuiNormalizedMessage[] = [
    user('Turn 1 token= [MASKED] ok'),
    assistant('A1'),
    user('Turn 2 question\nPlease explain.'),
  ];
  expect(store.takeMatchingConversation('acc', [...diffPlaceholder, anchor, user('Follow up')])).toBeNull();

  // Negative 2: removing a block in an earlier turn MUST NOT match.
  const preEarlyBlock: TuiNormalizedMessage[] = [
    user('Turn 1\n<file path="old.ts">\nsecret\n</file>\nhi'),
    assistant('A1'),
    user('Turn 2'),
  ];
  store.saveConversation('acc', {
    chatKey: computeChatKey(preEarlyBlock),
    replyKey: computeReplyKey(anchor),
    conversationId: 'conv-44-early',
    updatedAt: Date.now(),
  }, preEarlyBlock);
  expect(
    store.takeMatchingConversation('acc', [user('Turn 1\nhi'), assistant('A1'), user('Turn 2'), anchor, user('Next')]),
  ).toBeNull();

  // Negative 3: inline block removal (not complete lines) or added/swapped block MUST NOT match.
  const preInline: TuiNormalizedMessage[] = [user('Hello <file>x</file> world')];
  store.saveConversation('acc', {
    chatKey: computeChatKey(preInline),
    replyKey: computeReplyKey(anchor),
    conversationId: 'conv-44-inline',
    updatedAt: Date.now(),
  }, preInline);
  expect(store.takeMatchingConversation('acc', [user('Hello  world'), anchor, user('Next')])).toBeNull();
  expect(store.takeMatchingConversation('acc', [...pre, anchor, user('Follow up')])).not.toBeNull();
  expect(
    store.takeMatchingConversation('acc', [
      user('Turn 1 token=[REDACTED] ok'),
      assistant('A1'),
      user('Turn 2 question\n<file path="b.ts">\nchanged\n</file>\nPlease explain.'),
      anchor,
      user('Follow up'),
    ]),
  ).toBeNull();

  // Positive 3: last-turn tool message removing complete-line self-contained block matches.
  const preToolLast: TuiNormalizedMessage[] = [
    user('Run tool'),
    assistant('', [{ id: 'fc_1', name: 'read', args: {} }]),
    toolMsg('Tool output\n<file path="x.ts">\ndata\n</file>', 'fc_1'),
  ];
  store.saveConversation('acc', {
    chatKey: computeChatKey(preToolLast),
    replyKey: computeReplyKey(anchor),
    conversationId: 'conv-44-tool',
    updatedAt: Date.now(),
  }, preToolLast);
  expect(
    store.takeMatchingConversation('acc', [
      user('Run tool'),
      assistant('', [{ id: 'fc_1', name: 'read', args: {} }]),
      toolMsg('Tool output', 'fc_1'),
      anchor,
      user('Next'),
    ])?.conversationId,
  ).toBe('conv-44-tool');
}));

// ============================================================================
// agy-tui 0.1.45: ParkedTurnManager history_cut
// ============================================================================

test('0.1.45: ParkedTurnManager history_cut matches only when holding===true, pendingCalls match, and single contiguous cut shrinks', async () => {
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warns.push(String(args[0])); };
  try {
    const baseMsgs: TuiNormalizedMessage[] = [
      user('System start'),
      assistant('Long middle explanation '.repeat(10), [{ id: 'fc_old', name: 'read', args: { p: 'a' } }]),
      toolMsg('Very long tool result payload '.repeat(20), 'fc_old'),
      user('Now call get_weather'),
    ];
    const pendingCalls = [{ id: 'fc_new', name: 'get_weather', args: { city: 'Tokyo', unit: 'C' } }];

    const parkOne = (mgr: ParkedTurnManager, holding: boolean, disposed: { count: number }) => {
      mgr.park({
        accountId: 'a',
        model: 'gemini',
        resources: {} as any,
        pendingCallIds: ['fc_new'],
        pendingCallNames: { fc_new: 'get_weather' },
        pendingCallArgs: { fc_new: { city: 'Tokyo', unit: 'C' } },
        pendingCalls,
        messages: baseMsgs,
        holding,
        historyFingerprint: computeChatKey(baseMsgs),
        toolsHash: 't1',
        dispose: () => { disposed.count++; },
      });
    };

    // Positive 1: middle interval dropped (fewer messages, smaller bytes, anchors match).
    {
      const mgr = new ParkedTurnManager();
      const disposed = { count: 0 };
      parkOne(mgr, true, disposed);
      const cutMsgs = [baseMsgs[0]!, user('[compacted]'), baseMsgs[3]!];
      const claim = mgr.claimMatching({
        accountId: 'a',
        model: 'gemini',
        responses: [{ id: 'fc_new', name: 'get_weather', response: { ok: true } }],
        historyFingerprint: computeChatKey(cutMsgs),
        toolsHash: 't1',
        messages: cutMsgs,
        pendingCalls: [{ id: 'fc_new', name: 'get_weather', args: { unit: 'C', city: 'Tokyo' } }],
      });
      expect(claim?.status).toBe('matched');
      if (claim?.status === 'matched') expect(claim.matchReason).toBe('history_cut');
      expect(disposed.count).toBe(0);
    }

    // Positive 2: equal message count where ONLY tool result text is cleared/shortened.
    {
      const mgr = new ParkedTurnManager();
      const disposed = { count: 0 };
      parkOne(mgr, true, disposed);
      const clearedToolMsgs = [baseMsgs[0]!, baseMsgs[1]!, toolMsg('', 'fc_old'), baseMsgs[3]!];
      const claim = mgr.claimMatching({
        accountId: 'a',
        model: 'gemini',
        responses: [{ id: 'fc_new', name: 'get_weather', response: { ok: true } }],
        historyFingerprint: computeChatKey(clearedToolMsgs),
        toolsHash: 't1',
        messages: clearedToolMsgs,
        pendingCalls,
      });
      expect(claim?.status).toBe('matched');
      if (claim?.status === 'matched') expect(claim.matchReason).toBe('history_cut');
    }

    // Negative 1: holding !== true rejects with history_changed and disposes.
    {
      const mgr = new ParkedTurnManager();
      const disposed = { count: 0 };
      parkOne(mgr, false, disposed);
      const cutMsgs = [baseMsgs[0]!, baseMsgs[3]!];
      const claim = mgr.claimMatching({
        accountId: 'a',
        model: 'gemini',
        responses: [{ id: 'fc_new', name: 'get_weather', response: { ok: true } }],
        historyFingerprint: computeChatKey(cutMsgs),
        toolsHash: 't1',
        messages: cutMsgs,
        pendingCalls,
      });
      expect(claim).toEqual({ status: 'history_changed' });
      expect(disposed.count).toBe(1);
    }

    // Negative 2: pendingCalls canonical args mismatch rejects.
    {
      const mgr = new ParkedTurnManager();
      const disposed = { count: 0 };
      parkOne(mgr, true, disposed);
      const cutMsgs = [baseMsgs[0]!, baseMsgs[3]!];
      const claim = mgr.claimMatching({
        accountId: 'a',
        model: 'gemini',
        responses: [{ id: 'fc_new', name: 'get_weather', response: { ok: true } }],
        historyFingerprint: computeChatKey(cutMsgs),
        toolsHash: 't1',
        messages: cutMsgs,
        pendingCalls: [{ id: 'fc_new', name: 'get_weather', args: { city: 'Osaka', unit: 'C' } }],
      });
      expect(claim).toEqual({ status: 'history_changed' });
      expect(disposed.count).toBe(1);
    }

    // Negative 3: equal count where user message (not tool) is shortened rejects.
    {
      const mgr = new ParkedTurnManager();
      const disposed = { count: 0 };
      parkOne(mgr, true, disposed);
      const userEdited = [baseMsgs[0]!, baseMsgs[1]!, baseMsgs[2]!, user('Now')];
      const claim = mgr.claimMatching({
        accountId: 'a',
        model: 'gemini',
        responses: [{ id: 'fc_new', name: 'get_weather', response: { ok: true } }],
        historyFingerprint: computeChatKey(userEdited),
        toolsHash: 't1',
        messages: userEdited,
        pendingCalls,
      });
      expect(claim).toEqual({ status: 'history_changed' });
      expect(disposed.count).toBe(1);
    }

    // Negative 4: cut interval does not shrink bytes rejects.
    {
      const mgr = new ParkedTurnManager();
      const disposed = { count: 0 };
      parkOne(mgr, true, disposed);
      const bloated = [baseMsgs[0]!, user('X'.repeat(5000)), baseMsgs[3]!];
      const claim = mgr.claimMatching({
        accountId: 'a',
        model: 'gemini',
        responses: [{ id: 'fc_new', name: 'get_weather', response: { ok: true } }],
        historyFingerprint: computeChatKey(bloated),
        toolsHash: 't1',
        messages: bloated,
        pendingCalls,
      });
      expect(claim).toEqual({ status: 'history_changed' });
      expect(disposed.count).toBe(1);
    }

    // Negative 5: discontinuous edits (two tool results separated by unchanged assistant message) reject.
    {
      const mgr = new ParkedTurnManager();
      const disposed = { count: 0 };
      const twoTools: TuiNormalizedMessage[] = [
        user('Start'),
        toolMsg('long tool 1 '.repeat(10), 't1'),
        assistant('Middle unchanged'),
        toolMsg('long tool 2 '.repeat(10), 't2'),
        user('End'),
      ];
      mgr.park({
        accountId: 'a',
        model: 'gemini',
        resources: {} as any,
        pendingCallIds: ['fc_new'],
        pendingCallNames: { fc_new: 'get_weather' },
        pendingCalls,
        messages: twoTools,
        holding: true,
        historyFingerprint: computeChatKey(twoTools),
        toolsHash: 't1',
        dispose: () => { disposed.count++; },
      });
      const editedBoth: TuiNormalizedMessage[] = [
        user('Start'),
        toolMsg('short', 't1'),
        assistant('Middle unchanged'),
        toolMsg('short', 't2'),
        user('End'),
      ];
      const claim = mgr.claimMatching({
        accountId: 'a',
        model: 'gemini',
        responses: [{ id: 'fc_new', name: 'get_weather', response: { ok: true } }],
        historyFingerprint: computeChatKey(editedBoth),
        toolsHash: 't1',
        messages: editedBoth,
        pendingCalls,
      });
      expect(claim).toEqual({ status: 'history_changed' });
      expect(disposed.count).toBe(1);
    }
  } finally {
    console.warn = origWarn;
  }
});

// ============================================================================
// agy-tui 0.1.47: LiveDbWatcher probes (size+mtime cache & step status)
// ============================================================================

test('0.1.47: LiveDbWatcher probes transcript terminal state with size+mtime cache and model step status 3 vs 8', () => inTemp(root => {
  const convId = 'conv-47-probe';
  const homeDir = join(root, 'home');
  const convDir = join(homeDir, '.gemini', 'antigravity-cli', 'conversations');
  const logDir = join(homeDir, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const dbPath = join(convDir, `${convId}.db`);
  const db = new Database(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB, error_details BLOB)');
  // Turn 0 baseline step (already completed)
  const stmt0 = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)');
  stmt0.run(0, encodeStep15Text('old'));
  stmt0.finalize();

  // Baseline captures idx = 0 from prior turn.
  const watcher = new LiveDbWatcher({ homeDir, knownConvId: convId, minTranscriptLine: 1 });
  expect(watcher.readLatestModelStepStatus()).toBeNull();

  // Turn 1 new step initially running (status = 8)
  const stmt1 = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 8, ?)');
  stmt1.run(1, encodeStep15Text(''));
  stmt1.finalize();

  expect(watcher.readLatestModelStepStatus()).toBe(8);
  expect(watcher.readLatestModelStepStatus(0)).toBe(8);
  expect(watcher.isStepInProgress()).toBe(false);
  watcher.poll();
  expect(watcher.isStepInProgress()).toBe(true);

  // Update step 1 to DONE (status = 3)
  const stmt2 = db.prepare('UPDATE steps SET status = 3, step_payload = ? WHERE idx = 1');
  stmt2.run(encodeStep15Text('Final text'));
  stmt2.finalize();
  expect(watcher.readLatestModelStepStatus()).toBe(3);
  db.close(true);

  const tFile = join(logDir, 'transcript_full.jsonl');
  // Line 0 belongs to prior turn; minTranscriptLine = 1 ignores it.
  writeFileSync(tFile, JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old turn answer' }) + '\n');
  expect(watcher.readTranscriptTerminalState(1).terminal).toBe(false);

  // Line 1 has tool_calls -> NOT terminal
  writeFileSync(
    tFile,
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old turn answer' }) + '\n' +
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Calling tool', tool_calls: [{ name: 'foo' }] }) + '\n',
  );
  expect(watcher.readTranscriptTerminalState(1).terminal).toBe(false);

  // Line 2 is terminal PLANNER_RESPONSE DONE with text and no tool_calls
  writeFileSync(
    tFile,
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old turn answer' }) + '\n' +
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Final text', thinking: 'Deep thought' }) + '\n',
  );

  const readSpy = spyOn(fs, 'readFileSync');
  try {
    const firstProbe = watcher.readTranscriptTerminalState(1);
    expect(firstProbe.terminal).toBe(true);
    expect(firstProbe.text).toBe('Final text');
    expect(firstProbe.thinking).toBe('Deep thought');
    const callsAfterFirst = readSpy.mock.calls.filter(c => String(c[0]) === tFile).length;
    expect(callsAfterFirst).toBe(1);

    // Repeated probes during stillness (same size + mtimeMs) must NOT re-read file.
    expect(watcher.readTranscriptTerminalState(1).terminal).toBe(true);
    expect(watcher.readTranscriptTerminalState(1).terminal).toBe(true);
    const callsAfterRepeat = readSpy.mock.calls.filter(c => String(c[0]) === tFile).length;
    expect(callsAfterRepeat).toBe(1);

    // Touching mtime / changing file invalidates cache and triggers a fresh read.
    const nowSec = (Date.now() + 5000) / 1000;
    utimesSync(tFile, nowSec, nowSec);
    expect(watcher.readTranscriptTerminalState(1).terminal).toBe(true);
    const callsAfterTouch = readSpy.mock.calls.filter(c => String(c[0]) === tFile).length;
    expect(callsAfterTouch).toBe(2);
  } finally {
    readSpy.mockRestore();
    watcher.stop();
  }
}));

// ============================================================================
// agy-tui 0.1.47: driftedDone in TuiSessionWorker (positive & negative)
// ============================================================================

test('0.1.47: driftedDone triggers after stillness + transcript terminal + store status===3, destroys PTY without warming spare, and keeps conversationId', () => inTemp(async root => {
  const prevStill = process.env.AGY_TUI_STILL_MS;
  process.env.AGY_TUI_STILL_MS = '60';
  const convId = 'conv-drifted-done';
  const homeDir = join(root, 'home');
  const cliDir = join(homeDir, '.gemini', 'antigravity-cli');
  const convDir = join(cliDir, 'conversations');
  const logDir = join(cliDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(cliDir, 'antigravity-oauth-token'), 'offline-token');

  const dbPath = join(convDir, `${convId}.db`);
  const tFile = join(logDir, 'transcript_full.jsonl');
  let db: Database | undefined;

  const account = { id: 'acc-drift', homeDir, proxyUrl: '' } as AccountRecord;
  const config = {
    tuiTurnTimeoutMs: 4000,
    tuiParkTimeoutMs: 5000,
    tuiSparesMax: 1,
    tuiCarryConversations: true,
    tuiAllowAttachmentRead: true,
  } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const forgotten: string[] = [];
  const warmed: unknown[] = [];
  const launches: Array<ReturnType<typeof fakePty>> = [];
  const leaving = new Set<Promise<void>>();

  const worker = new TuiSessionWorker({
    account,
    getConfig: () => config,
    dataRoot: root,
    conversationStore,
    probeCapabilities: () => capabilities,
    ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
    waitForExperiments: async () => 'ready',
    forgetWhenUnprotected: (id) => { forgotten.push(id); },
    warmSpare: (req) => { warmed.push(req); },
    trackLeaving: (task) => {
      const p = task.then(() => {}, () => {});
      leaving.add(p);
      void p.then(() => leaving.delete(p));
      return p;
    },
    launchPty: (opts) => {
      const h = fakePty(opts, (key, show) => {
        if (key !== '\r') return;
        // Screen stays stuck on busyScreen (drifted!) and never returns to readyScreen.
        show(busyScreen);
        setTimeout(() => {
          writeFileSync(
            tFile,
            JSON.stringify({ type: 'USER_INPUT', content: 'Drift test' }) + '\n' +
            JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Recovered drifted answer' }) + '\n',
          );
          db = new Database(dbPath);
          db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB, error_details BLOB)');
          db.query('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)').run(0, encodeStep15Text('Recovered drifted answer'));
        }, 25);
      });
      launches.push(h);
      return h.pty;
    },
  });

  try {
    const res = await worker.generate({
      model,
      sessionHash: 's-drift',
      stream: false,
      request: { contents: [{ role: 'user', parts: [{ text: 'Drift test' }] }] },
    });
    expect(res.candidates[0]!.content.parts.map(p => p.text ?? '').join('')).toBe('Recovered drifted answer');
    await Promise.all([...leaving]);
    // Drifted PTY is destroyed, NOT warmed for the drifted conversationId, and conversationId is preserved.
    expect(launches[0]!.killed).toBe(1);
    expect(warmed.filter((w: any) => w.conversationId === convId)).toHaveLength(0);
    expect(forgotten).not.toContain(convId);
    expect(conversationStore.getKeptConversationIds(account.id)).toContain(convId);
  } finally {
    db?.close();
    if (prevStill === undefined) delete process.env.AGY_TUI_STILL_MS;
    else process.env.AGY_TUI_STILL_MS = prevStill;
  }
}));

test('0.1.47: driftedDone does NOT fire when store step status === 8 (still running)', () => inTemp(async root => {
  const prevStill = process.env.AGY_TUI_STILL_MS;
  process.env.AGY_TUI_STILL_MS = '40';
  const convId = 'conv-still-running';
  const homeDir = join(root, 'home');
  const cliDir = join(homeDir, '.gemini', 'antigravity-cli');
  const convDir = join(cliDir, 'conversations');
  const logDir = join(cliDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(cliDir, 'antigravity-oauth-token'), 'offline-token');

  const dbPath = join(convDir, `${convId}.db`);
  const tFile = join(logDir, 'transcript_full.jsonl');
  let db: Database | undefined;

  const account = { id: 'acc-run8', homeDir, proxyUrl: '' } as AccountRecord;
  const config = {
    tuiTurnTimeoutMs: 550,
    tuiParkTimeoutMs: 5000,
    tuiSparesMax: 0,
    tuiCarryConversations: false,
    tuiAllowAttachmentRead: true,
  } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const leaving = new Set<Promise<void>>();

  const worker = new TuiSessionWorker({
    account,
    getConfig: () => config,
    dataRoot: root,
    conversationStore,
    probeCapabilities: () => capabilities,
    ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
    waitForExperiments: async () => 'ready',
    forgetWhenUnprotected: () => {},
    trackLeaving: (task) => {
      const p = task.then(() => {}, () => {});
      leaving.add(p);
      void p.then(() => leaving.delete(p));
      return p;
    },
    launchPty: (opts) => {
      const h = fakePty(opts, (key, show) => {
        if (key !== '\r') return;
        show(busyScreen);
        writeFileSync(
          tFile,
          JSON.stringify({ type: 'USER_INPUT', content: 'Still running' }) + '\n' +
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Premature text' }) + '\n',
        );
        // Step is status 8 (running), NOT 3!
        db = new Database(dbPath);
        db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB, error_details BLOB)');
        db.query('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 8, ?)').run(0, encodeStep15Text(''));
      });
      return h.pty;
    },
  });

  try {
    await expect(
      worker.generate({
        model,
        sessionHash: 's-run8',
        stream: false,
        request: { contents: [{ role: 'user', parts: [{ text: 'Still running' }] }] },
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    await Promise.all([...leaving]);
  } finally {
    db?.close();
    if (prevStill === undefined) delete process.env.AGY_TUI_STILL_MS;
    else process.env.AGY_TUI_STILL_MS = prevStill;
  }
}));

test('0.1.47: driftedDone resets stillness timer when screen revision keeps changing and does not return early', () => inTemp(async root => {
  const prevStill = process.env.AGY_TUI_STILL_MS;
  process.env.AGY_TUI_STILL_MS = '180';
  const convId = 'conv-still-reset';
  const homeDir = join(root, 'home');
  const cliDir = join(homeDir, '.gemini', 'antigravity-cli');
  const convDir = join(cliDir, 'conversations');
  const logDir = join(cliDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(cliDir, 'antigravity-oauth-token'), 'offline-token');

  const dbPath = join(convDir, `${convId}.db`);
  const tFile = join(logDir, 'transcript_full.jsonl');
  let db: Database | undefined;

  const account = { id: 'acc-reset', homeDir, proxyUrl: '' } as AccountRecord;
  const config = {
    tuiTurnTimeoutMs: 700,
    tuiParkTimeoutMs: 5000,
    tuiSparesMax: 0,
    tuiCarryConversations: false,
    tuiAllowAttachmentRead: true,
  } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const leaving = new Set<Promise<void>>();
  let pumpTimer: ReturnType<typeof setInterval> | undefined;

  const worker = new TuiSessionWorker({
    account,
    getConfig: () => config,
    dataRoot: root,
    conversationStore,
    probeCapabilities: () => capabilities,
    ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
    waitForExperiments: async () => 'ready',
    forgetWhenUnprotected: () => {},
    trackLeaving: (task) => {
      const p = task.then(() => {}, () => {});
      leaving.add(p);
      void p.then(() => leaving.delete(p));
      return p;
    },
    launchPty: (opts) => {
      const h = fakePty(opts, (key, show) => {
        if (key !== '\r') return;
        show(busyScreen);
        writeFileSync(
          tFile,
          JSON.stringify({ type: 'USER_INPUT', content: 'Still reset' }) + '\n' +
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Answer text' }) + '\n',
        );
        db = new Database(dbPath);
        db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB, error_details BLOB)');
        db.query('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)').run(0, encodeStep15Text('Answer text'));
        // Keep bumping screen revision every 50ms (< AGY_TUI_STILL_MS=180ms) so stillness never reaches 180ms.
        pumpTimer = setInterval(() => { show(busyScreen + ' '); }, 50);
      });
      return h.pty;
    },
  });

  try {
    await expect(
      worker.generate({
        model,
        sessionHash: 's-reset',
        stream: false,
        request: { contents: [{ role: 'user', parts: [{ text: 'Still reset' }] }] },
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    await Promise.all([...leaving]);
  } finally {
    if (pumpTimer) clearInterval(pumpTimer);
    db?.close();
    if (prevStill === undefined) delete process.env.AGY_TUI_STILL_MS;
    else process.env.AGY_TUI_STILL_MS = prevStill;
  }
}));

test('0.1.45: TuiSessionWorker end-to-end resumes same PTY via history_cut when earlier history interval shrinks', () => inTemp(async root => {
  const homeDir = join(root, 'home');
  const cli = join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), 'offline-token');
  const account = { id: 'acc-cut-e2e', homeDir, proxyUrl: '' } as AccountRecord;
  const config = {
    tuiTurnTimeoutMs: 2500,
    tuiParkTimeoutMs: 5000,
    tuiSparesMax: 0,
    tuiCarryConversations: false,
    tuiAllowAttachmentRead: true,
  } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const parkedTurns = new ParkedTurnManager();
  const b = brokerHarness();
  let watchedText = '';
  let watcherOpts: LiveDbWatcherOptions | undefined;
  const launches: Array<ReturnType<typeof fakePty>> = [];
  const leaving = new Set<Promise<void>>();

  const makeWorker = () =>
    new TuiSessionWorker({
      account,
      getConfig: () => config,
      dataRoot: root,
      conversationStore,
      parkedTurns,
      probeCapabilities: () => capabilities,
      ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
      waitForExperiments: async () => 'ready',
      forgetWhenUnprotected: () => {},
      trackLeaving: (task) => {
        const p = task.then(() => {}, () => {});
        leaving.add(p);
        void p.then(() => leaving.delete(p));
        return p;
      },
      mcpServer: b.server,
      launchPty: (opts) => {
        const h = fakePty(opts, (key, show) => {
          if (key !== '\r') return;
          show(busyScreen);
          void b.invoke('get_weather', { city: 'Tokyo' }).then(() => {
            watchedText = 'Resumed via history_cut!';
            watcherOpts?.onPart?.({ text: watchedText });
            show(readyScreen);
          });
        });
        launches.push(h);
        return h.pty;
      },
      createWatcher: (opts) => {
        watcherOpts = opts;
        watchedText = '';
        return {
          convId: opts.knownConvId,
          start() {},
          stop() {},
          poll() {},
          hasTurnActivity: () => !!watchedText,
          markTurnBoundary() { watchedText = ''; },
          setOnPart(cb) { opts.onPart = cb; },
          readTranscriptAnswer: () => undefined,
          async waitForFinalAndUsage() { return { text: watchedText, thinking: '', toolCalls: [], convId: opts.knownConvId }; },
          snapshotStepBaseline: () => ({ idx: 0, usageCursor: { source: null, idx: -1, generationIdx: -1 } }),
        } as unknown as LiveDbWatcher;
      },
    });

  try {
    const tools: GeminiGenerateRequest['tools'] = [
      { functionDeclarations: [{ name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }] },
    ];
    const initialHistory: GeminiContent[] = [
      { role: 'user', parts: [{ text: 'Anchor system intro' }] },
      { role: 'model', parts: [{ text: 'Long intermediate reasoning '.repeat(20) }] },
      { role: 'user', parts: [{ text: 'Now check Tokyo weather' }] },
    ];
    const r1 = await makeWorker().generate({
      model,
      sessionHash: 's-cut',
      stream: false,
      request: { contents: initialHistory, tools },
    });
    const fc = r1.candidates[0]!.content.parts.find(p => p.functionCall)?.functionCall!;
    expect(fc).toBeDefined();

    // Client compacts middle model turn before returning tool result.
    const compactedHistory: GeminiContent[] = [
      { role: 'user', parts: [{ text: 'Anchor system intro' }] },
      { role: 'user', parts: [{ text: 'Now check Tokyo weather' }] },
      { role: 'model', parts: [{ functionCall: fc }] },
      { role: 'user', parts: [{ functionResponse: { id: fc.id, name: fc.name, response: { temp: 22 } } }] },
    ];
    const r2 = await makeWorker().generate({
      model,
      sessionHash: 's-cut',
      stream: false,
      request: { contents: compactedHistory, tools },
    });
    expect(launches).toHaveLength(1);
    expect(r2.candidates[0]!.content.parts.map(p => p.text ?? '').join('')).toBe('Resumed via history_cut!');
  } finally {
    await parkedTurns.shutdownAll();
    await Promise.all([...leaving]);
  }
}));
