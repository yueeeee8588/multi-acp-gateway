import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LoopbackMcpServer, SessionToolBroker, type ExposedToolCall, type ToolResultPayload } from '../src/acp/loopback-mcp';
import type { SanitizedToolDefinition } from '../src/acp/schema-sanitizer';
import {
  extractTrailingTextToolCalls,
  fitPromptToBudget,
  normalizeGeminiRequestToMessages,
  TuiConversationStore,
  type TuiNormalizedMessage,
} from '../src/tui/conversation-store';
import {
  appendTrailingNotesToPayload,
  extractToolContinuation,
  ParkedTurnManager,
  PendingQuestionManager,
} from '../src/tui/mcp-bridge';
import { TuiPtyProcess, type TuiPtyOptions } from '../src/tui/pty';
import type { LiveDbWatcher, LiveDbWatcherOptions } from '../src/tui/live-db';
import type { AccountRecord, GatewayConfig, GeminiContent, GeminiGenerateRequest, GeminiGenerateResponse } from '../src/types';

// Isolate store path before importing worker.
const oldDbPath = process.env.AGY_DB_PATH;
const oldConversationsDir = process.env.AGY_8048_CONVERSATIONS_DIR;
process.env.AGY_DB_PATH = ':memory:';
delete process.env.AGY_8048_CONVERSATIONS_DIR;
const { mapTuiFailureToWorkerError, TuiSessionWorker } = await import('../src/tui/worker');
if (oldDbPath === undefined) delete process.env.AGY_DB_PATH;
else process.env.AGY_DB_PATH = oldDbPath;
if (oldConversationsDir !== undefined) process.env.AGY_8048_CONVERSATIONS_DIR = oldConversationsDir;

async function inTemp<T>(run: (root: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tui-tools-replay-'));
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

function workerFixture(root: string) {
  const homeDir = join(root, 'home');
  const cli = join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), 'offline-token-fixture');
  const account = { id: 'acc-1', homeDir, proxyUrl: '' } as AccountRecord;
  const config = {
    tuiTurnTimeoutMs: 2500,
    tuiParkTimeoutMs: 2000,
    tuiSparesMax: 0,
    tuiCarryConversations: false,
    tuiAllowAttachmentRead: true,
  } as GatewayConfig;
  const conversationStore = new TuiConversationStore(root);
  const pendingQuestions = new PendingQuestionManager();
  const parkedTurns = new ParkedTurnManager();
  let watcherOpts: LiveDbWatcherOptions | undefined;
  let watchedText = '';
  let convId: string | undefined;
  const launches: Array<ReturnType<typeof fakePty> & { opts: TuiPtyOptions }> = [];
  const watcher = (opts: LiveDbWatcherOptions): LiveDbWatcher => {
    watcherOpts = opts;
    watchedText = '';
    convId = opts.knownConvId;
    return {
      get convId() { return convId; },
      start() {},
      stop() {},
      poll() {},
      hasTurnActivity: () => !!watchedText,
      markTurnBoundary() { watchedText = ''; },
      setOnPart(cb) { opts.onPart = cb; },
      readTranscriptAnswer: () => undefined,
      async waitForFinalAndUsage() { return { text: watchedText, thinking: '', toolCalls: [], convId }; },
      snapshotStepBaseline: () => ({ idx: 0, usageCursor: { source: null, idx: -1, generationIdx: -1 } }),
    } as Pick<LiveDbWatcher, 'convId' | 'start' | 'stop' | 'poll' | 'hasTurnActivity' | 'markTurnBoundary' | 'setOnPart' | 'readTranscriptAnswer' | 'waitForFinalAndUsage' | 'snapshotStepBaseline'> as LiveDbWatcher;
  };
  const setText = (text: string) => {
    watchedText = text;
    watcherOpts?.onPart?.({ text });
  };
  const emitChunk = (chunk: string) => {
    watchedText += chunk;
    watcherOpts?.onPart?.({ text: chunk });
  };
  const setConvId = (id: string) => {
    convId = id;
    watcherOpts?.onConversationId?.(id);
  };
  const boot = (factory: (opts: TuiPtyOptions) => ReturnType<typeof fakePty>) => (opts: TuiPtyOptions) => {
    const h = factory(opts);
    launches.push({ ...h, get killed() { return h.killed; }, opts });
    return h.pty;
  };
  const leaving = new Set<Promise<void>>();
  const createWorker = (
    launchPty: (opts: TuiPtyOptions) => TuiPtyProcess,
    extra: Partial<ConstructorParameters<typeof TuiSessionWorker>[0]> = {},
  ) => new TuiSessionWorker({
    account,
    getConfig: () => config,
    dataRoot: root,
    conversationStore,
    pendingQuestions,
    parkedTurns,
    probeCapabilities: () => capabilities,
    ensureBinary: async () => ({ path: 'fake-agy', fingerprint: 'offline', version: '1.5.20' }),
    waitForExperiments: async () => 'ready',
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
    ...extra,
  });
  const cleanup = async () => {
    await Promise.all([pendingQuestions.shutdownAll(), parkedTurns.shutdownAll()]);
    await Promise.all([...leaving]);
  };
  return { account, cli, config, conversationStore, parkedTurns, launches, setText, emitChunk, setConvId, boot, createWorker, cleanup };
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
      params: { name: name ?? broker.listMcpTools()[0]!.name as string, arguments: args },
    });
  return { server, invoke, get broker() { return broker; }, delivered };
}

const sampleTools: SanitizedToolDefinition[] = [
  { originalName: 'get_weather', mcpName: 'get_weather', description: 'Weather lookup', inputSchema: { type: 'object', properties: { city: { type: 'string' } } } },
  { originalName: 'read_file', mcpName: 'read_file', description: 'Read file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
];

test('replay rendering omits assistant toolCalls text and records calls inside tool/next turns', () => {
  const contents: GeminiContent[] = [
    { role: 'user', parts: [{ text: 'Check Tokyo weather and read foo.ts' }] },
    {
      role: 'model',
      parts: [
        { text: 'Let me check that.' },
        { functionCall: { id: 'fc_1', name: 'get_weather', args: { city: 'Tokyo' } } },
        { functionCall: { id: 'fc_2', name: 'read_file', args: { path: 'foo.ts' } } },
      ],
    },
    {
      role: 'user',
      parts: [{ functionResponse: { id: 'fc_1', name: 'get_weather', response: { temp: 22 } } }],
    },
    { role: 'user', parts: [{ text: 'Continue anyway.' }] },
  ];
  const messages = normalizeGeminiRequestToMessages({ contents });
  const { prompt } = fitPromptToBudget({ messages });

  // [assistant] must only contain assistant prose, never pseudo-calls or raw toolCalls JSON.
  const assistantSection = prompt.split('[tool]')[0]!;
  expect(assistantSection).toContain('[assistant]\nLet me check that.');
  expect(assistantSection).not.toContain('get_weather');
  expect(assistantSection).not.toContain('[called ');
  expect(assistantSection).not.toContain('fc_1');

  // Answered call goes into [tool], unanswered call goes into next user turn.
  expect(prompt).toContain("[result of the assistant's call get_weather {\"city\":\"Tokyo\"} (fc_1)]");
  expect(prompt).toContain("[the assistant's call read_file {\"path\":\"foo.ts\"} (fc_2) has no result]");
  expect(prompt).toContain('Continue anyway.');
  expect(prompt).not.toContain('[Earlier conversation history omitted due to context budget]');

  // Tool-only assistant turn produces no empty [assistant] section and no omission marker.
  const toolOnlyMessages: TuiNormalizedMessage[] = [
    { role: 'user', text: 'Run tool' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'fc_x', name: 'get_weather', args: { city: 'Paris' } }] },
    { role: 'tool', text: '{"id":"fc_x","name":"get_weather","response":{"temp":18}}', toolCallId: 'fc_x' },
  ];
  const toolOnlyPrompt = fitPromptToBudget({ messages: toolOnlyMessages }).prompt;
  expect(toolOnlyPrompt).not.toContain('[assistant]');
  expect(toolOnlyPrompt).not.toContain('[Earlier conversation history omitted');
  expect(toolOnlyPrompt).toContain("[result of the assistant's call get_weather {\"city\":\"Paris\"} (fc_x)]");
});

test('extractTrailingTextToolCalls enforces strict upstream #2023 rules and rejects prose/code negatives', () => {
  const offered = new Set(['get_weather', 'read_file']);

  // Positive: single and multiple trailing pseudo-calls.
  const single = extractTrailingTextToolCalls(
    'Checking now.\n[called get_weather {"city":"Tokyo"} as call_fake_1]',
    offered,
  );
  expect(single).not.toBeNull();
  expect(single!.text).toBe('Checking now.');
  expect(single!.calls).toHaveLength(1);
  expect(single!.calls[0]!.name).toBe('get_weather');
  expect(single!.calls[0]!.args).toEqual({ city: 'Tokyo' });
  expect(single!.calls[0]!.id).toMatch(/^fc_[0-9a-f]{24}$/);
  expect(single!.calls[0]!.id).not.toBe('call_fake_1');

  const multi = extractTrailingTextToolCalls(
    '[called get_weather {"city":"Tokyo"} as c1]\n[called read_file {"path":"a.ts"} as c2]',
    offered,
  );
  expect(multi?.text).toBe('');
  expect(multi?.calls.map(c => c.name)).toEqual(['get_weather', 'read_file']);

  // Negatives that must remain plain text.
  const negatives = [
    'We [called it a day]',
    'Example:\n[called get_weather {"city":"Tokyo"} as c1]\nTrailing prose.',
    '  [called get_weather {"city":"Tokyo"} as c1]',
    '[called unknown_tool {"city":"Tokyo"} as c1]',
    '[called get_weather {bad json} as c1]',
    '[called get_weather ["Tokyo"] as c1]',
    '```\n[called get_weather {"city":"Tokyo"} as c1]\n```',
    '```md\n[called get_weather {"city":"Tokyo"} as c1]',
    '[called get_weather {broken} as c0]\n[called get_weather {"city":"Tokyo"} as c1]',
  ];
  for (const sample of negatives) {
    expect(extractTrailingTextToolCalls(sample, offered)).toBeNull();
  }
  // parallel=false rejects multiple trailing calls.
  expect(
    extractTrailingTextToolCalls(
      '[called get_weather {"city":"Tokyo"} as c1]\n[called read_file {"path":"a.ts"} as c2]',
      offered,
      false,
    ),
  ).toBeNull();
  // Empty offered set rejects.
  expect(extractTrailingTextToolCalls('[called get_weather {"city":"Tokyo"} as c1]', new Set())).toBeNull();
});

test('TuiSessionWorker holds back streaming [called ...] lines and recovers valid trailing calls end-to-end', () => inTemp(async root => {
  const f = workerFixture(root);
  const b = brokerHarness();
  try {
    const tools: GeminiGenerateRequest['tools'] = [
      { functionDeclarations: [{ name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }] },
    ];

    // Case 1: valid trailing pseudo-call is held back during streaming and converted to functionCall.
    let phase = 0;
    const launch = f.boot(opts => fakePty(opts, key => {
      if (key !== '\r') return;
      if (phase === 0) {
        phase++;
        f.emitChunk('Let me look.\n');
        f.emitChunk('[called get_weather {"city":"Tokyo"} as fake_id_01]');
      } else {
        f.emitChunk('Done.\n[called it a day]');
      }
    }));

    const chunks1: GeminiGenerateResponse[] = [];
    const res1 = await f.createWorker(launch, { mcpServer: b.server }).generate({
      model,
      sessionHash: 's1',
      stream: true,
      request: { contents: [{ role: 'user', parts: [{ text: 'weather?' }] }], tools },
      onChunk: c => chunks1.push(c),
    });

    const parts1 = res1.candidates![0]!.content!.parts;
    expect(parts1.some(p => p.text?.includes('[called'))).toBe(false);
    expect(parts1.find(p => p.text)?.text).toBe('Let me look.');
    const fc = parts1.find(p => p.functionCall)?.functionCall;
    expect(fc?.name).toBe('get_weather');
    expect(fc?.args).toEqual({ city: 'Tokyo' });
    expect(fc?.id).toMatch(/^fc_[0-9a-f]{24}$/);

    const streamedText1 = chunks1.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).filter(p => p.text).map(p => p.text!).join('');
    expect(streamedText1).toBe('Let me look.');
    expect(chunks1.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).some(p => p.functionCall?.name === 'get_weather')).toBe(true);

    // Case 2: negative case "[called it a day]" is flushed cleanly as normal text and not turned into toolCalls.
    const chunks2: GeminiGenerateResponse[] = [];
    const res2 = await f.createWorker(launch, { mcpServer: b.server }).generate({
      model,
      sessionHash: 's2',
      stream: true,
      request: { contents: [{ role: 'user', parts: [{ text: 'status?' }] }], tools },
      onChunk: c => chunks2.push(c),
    });
    const parts2 = res2.candidates![0]!.content!.parts;
    expect(parts2.some(p => p.functionCall)).toBe(false);
    const full2 = parts2.map(p => p.text ?? '').join('');
    expect(full2).toBe('Done.\n[called it a day]');
    const streamedText2 = chunks2.flatMap(c => c.candidates?.[0]?.content?.parts ?? []).filter(p => p.text).map(p => p.text!).join('');
    expect(streamedText2).toBe('Done.\n[called it a day]');
  } finally {
    await f.cleanup();
  }
}));

test('SessionToolBroker TUI batchStrategy aggregates >8ms calls and transcript-guided batches without breaking ACP default or await_result', async () => {
  // 1. TUI quietWindowMs aggregates two calls arriving 25ms apart (>8ms) into a single batch.
  const tuiBatches: ExposedToolCall[][] = [];
  const tuiBroker = new SessionToolBroker({
    tools: sampleTools,
    toolCallTimeoutMs: 0,
    batchStrategy: { quietWindowMs: 50, maxWaitMs: 400 },
    onBatchReady: calls => tuiBatches.push(calls),
  });
  const p1 = tuiBroker.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_weather', arguments: { city: 'Tokyo' } } });
  await Bun.sleep(25);
  const p2 = tuiBroker.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'a.ts' } } });
  await Bun.sleep(80);
  expect(tuiBatches).toHaveLength(1);
  expect(tuiBatches[0]!.map(c => c.name)).toEqual(['get_weather', 'read_file']);
  tuiBroker.deliverResults(tuiBatches[0]!.map(c => ({ callId: c.id, response: { ok: true } })));
  await Promise.all([p1, p2]);

  // 2. ACP default (no batchStrategy) preserves 8ms window AND await_result timeout relay.
  const acpBatches: ExposedToolCall[][] = [];
  const acpBroker = new SessionToolBroker({
    tools: sampleTools,
    toolCallTimeoutMs: 30,
    onBatchReady: calls => acpBatches.push(calls),
  });
  const acpCall1 = acpBroker.handleJsonRpc({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_weather', arguments: { city: 'Osaka' } } });
  await Bun.sleep(25);
  const acpCall2 = acpBroker.handleJsonRpc({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'b.ts' } } });
  await Bun.sleep(25);
  expect(acpBatches).toHaveLength(2);

  // Verify await_result relay returns call_id instructions on timeout, then resolves final result.
  const relayResp = (await acpCall1).body as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(relayResp.result.isError).toBeUndefined();
  expect(relayResp.result.content[0]!.text).toContain('mcp_agy8048_await_result');
  const firstCallId = acpBatches[0]![0]!.id;
  const awaitPromise = acpBroker.handleJsonRpc({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'await_result', arguments: { call_id: firstCallId } } });
  setTimeout(() => {
    acpBroker.deliverResults([
      { callId: firstCallId, response: { weather: 'sunny' } },
      { callId: acpBatches[1]![0]!.id, response: { file: 'ok' } },
    ]);
  }, 10);
  const awaitedBody = (await awaitPromise).body as { result: { content: Array<{ text: string }> } };
  expect(awaitedBody.result.content[0]!.text).toContain('sunny');
  await acpCall2;
});

test('TuiSessionWorker aggregates >8ms concurrent tool calls and transcript-declared batches into one response', () => inTemp(async root => {
  const f = workerFixture(root);
  const b = brokerHarness();
  try {
    const tools: GeminiGenerateRequest['tools'] = [{
      functionDeclarations: [
        { name: 'get_weather', parameters: { type: 'object' } },
        { name: 'read_file', parameters: { type: 'object' } },
      ],
    }];
    let homeDirForTranscript = '';
    const launch = f.boot(opts => {
      homeDirForTranscript = opts.env.HOME!;
      return fakePty(opts, (key, show) => {
        if (key !== '\r') return;
        show(busyScreen);
        // Simulate transcript declaring a 2-call step while call 2 arrives 90ms after call 1.
        const convId = 'conv-batch-1';
        const logsDir = join(homeDirForTranscript, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(
          join(logsDir, 'transcript_full.jsonl'),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            step_index: 1,
            tool_calls: [
              { name: 'mcp_agy8048_get_weather', args: { city: 'Tokyo' } },
              { name: 'mcp_agy8048_read_file', args: { path: 'x.ts' } },
            ],
          }) + '\n',
        );
        f.setConvId(convId);
        void b.invoke('get_weather', { city: 'Tokyo' });
        setTimeout(() => { void b.invoke('read_file', { path: 'x.ts' }); }, 90);
      });
    });

    const res = await f.createWorker(launch, { mcpServer: b.server }).generate({
      model,
      sessionHash: 'batch-1',
      stream: false,
      request: { contents: [{ role: 'user', parts: [{ text: 'do both' }] }], tools },
    });
    const fnCalls = res.candidates![0]!.content!.parts.flatMap(p => p.functionCall ? [p.functionCall] : []);
    expect(fnCalls).toHaveLength(2);
    expect(fnCalls.map(c => c.name)).toEqual(['get_weather', 'read_file']);
    expect(f.launches).toHaveLength(1);

    // Also verify quiet-window batching without transcript when two calls arrive 25ms apart (>8ms).
    const bNoTranscript = brokerHarness();
    const launchQuiet = f.boot(opts => fakePty(opts, (key, show) => {
      if (key !== '\r') return;
      show(busyScreen);
      void bNoTranscript.invoke('get_weather', { city: 'Osaka' });
      setTimeout(() => { void bNoTranscript.invoke('read_file', { path: 'y.ts' }); }, 25);
    }));
    const resQuiet = await f.createWorker(launchQuiet, { mcpServer: bNoTranscript.server }).generate({
      model,
      sessionHash: 'batch-quiet',
      stream: false,
      request: { contents: [{ role: 'user', parts: [{ text: 'do both quiet' }] }], tools },
    });
    const quietCalls = resQuiet.candidates![0]!.content!.parts.flatMap(p => p.functionCall ? [p.functionCall] : []);
    expect(quietCalls).toHaveLength(2);
    expect(quietCalls.map(c => c.name)).toEqual(['get_weather', 'read_file']);
  } finally {
    await f.cleanup();
  }
}));

test('tool continuation extracts trailing user/system messages after functionResponse and enforces history fingerprint', () => inTemp(async root => {
  // Unit check for extractToolContinuation & appendTrailingNotesToPayload.
  const validContents: GeminiContent[] = [
    { role: 'user', parts: [{ text: 'hi' }] },
    { role: 'model', parts: [{ functionCall: { id: 'fc_1', name: 'get_weather', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'fc_1', name: 'get_weather', response: { ok: true } } }] },
    { role: 'user', parts: [{ text: 'Keep it brief' }] },
    { role: 'system', parts: [{ text: 'Respond in JSON' }] },
  ];
  const extracted = extractToolContinuation(validContents)!;
  expect(extracted).not.toBeNull();
  expect(extracted.responses).toHaveLength(1);
  expect(extracted.trailingNotes).toEqual([
    { role: 'user', text: 'Keep it brief' },
    { role: 'system', text: 'Respond in JSON' },
  ]);
  const enriched = appendTrailingNotesToPayload({ callId: 'fc_1', response: { ok: true } }, extracted.trailingNotes);
  expect(enriched.content?.map(c => c.type === 'text' ? c.text : '')).toEqual([
    '{"ok":true}',
    '[User message after the tool result]\nKeep it brief',
    '[System message after the tool result]\nRespond in JSON',
  ]);
  // Interleaved functionResponse after user text must be rejected.
  expect(extractToolContinuation([
    ...validContents,
    { role: 'user', parts: [{ functionResponse: { id: 'fc_2', name: 'get_weather', response: {} } }] },
  ])).toBeNull();

  // End-to-end TuiSessionWorker continuation with trailing user + system messages.
  const f = workerFixture(root);
  const b = brokerHarness();
  try {
    const tools: GeminiGenerateRequest['tools'] = [{ functionDeclarations: [{ name: 'get_weather', parameters: { type: 'object' } }] }];
    const launch = f.boot(opts => fakePty(opts, (key, show) => {
      if (key !== '\r') return;
      show(busyScreen);
      void b.invoke('get_weather', {}).then(rpc => {
        const res = rpc.body as { result?: { isError?: boolean } };
        if (!res.result?.isError) {
          f.setText('Continued with notes.');
          show(readyScreen);
        }
      });
    }));

    const baseHistory: GeminiContent[] = [{ role: 'user', parts: [{ text: 'Original prompt' }] }];
    const turn1 = await f.createWorker(launch, { mcpServer: b.server }).generate({
      model,
      sessionHash: 'cont-1',
      stream: false,
      request: { contents: baseHistory, tools },
    });
    const call1 = turn1.candidates![0]!.content!.parts.find(p => p.functionCall)!.functionCall!;

    const followUpContents: GeminiContent[] = [
      ...baseHistory,
      { role: 'model', parts: [{ functionCall: call1 }] },
      { role: 'user', parts: [{ functionResponse: { id: call1.id, name: 'get_weather', response: { temp: 25 } } }] },
      { role: 'user', parts: [{ text: 'User reminder note' }] },
      { role: 'system', parts: [{ text: 'System policy note' }] },
    ];
    const turn2 = await f.createWorker(launch, { mcpServer: b.server }).generate({
      model,
      sessionHash: 'cont-1',
      stream: false,
      request: { contents: followUpContents, tools },
    });
    expect(turn2.candidates![0]!.content!.parts.map(p => p.text ?? '').join('')).toBe('Continued with notes.');
    expect(f.launches).toHaveLength(1); // Resumed parked PTY without relaunch.
    expect(b.delivered).toHaveLength(1);
    const deliveredTexts = b.delivered[0]![0]!.content?.map(c => c.type === 'text' ? c.text : '') ?? [];
    expect(deliveredTexts).toContain('[User message after the tool result]\nUser reminder note');
    expect(deliveredTexts).toContain('[System message after the tool result]\nSystem policy note');

    // Tampered pre-tool history with trailing user note must reject parked turn and rebuild cleanly.
    const f2 = workerFixture(join(root, 'tamper'));
    mkdirSync(join(root, 'tamper'), { recursive: true });
    const launch2 = f2.boot(opts => {
      const isFirst = f2.launches.length === 0;
      return fakePty(opts, (key, show) => {
        if (key !== '\r') return;
        if (isFirst) { show(busyScreen); void b2.invoke('get_weather', {}); }
        else { f2.setText('Rebuilt safely.'); show(readyScreen); }
      });
    });
    const b2 = brokerHarness();
    try {
      const t1 = await f2.createWorker(launch2, { mcpServer: b2.server }).generate({
        model,
        sessionHash: 'tamper',
        stream: false,
        request: { contents: [{ role: 'user', parts: [{ text: 'Initial' }] }], tools },
      });
      const c1 = t1.candidates![0]!.content!.parts.find(p => p.functionCall)!.functionCall!;
      const t2 = await f2.createWorker(launch2, { mcpServer: b2.server }).generate({
        model,
        sessionHash: 'tamper',
        stream: false,
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'Tampered Initial' }] },
            { role: 'model', parts: [{ functionCall: c1 }] },
            { role: 'user', parts: [{ functionResponse: { id: c1.id, name: 'get_weather', response: { ok: true } } }] },
            { role: 'user', parts: [{ text: 'Trailing note' }] },
          ],
          tools,
        },
      });
      expect(t2.candidates![0]!.content!.parts.map(p => p.text ?? '').join('')).toBe('Rebuilt safely.');
      expect(f2.launches).toHaveLength(2);
      expect(b2.delivered).toHaveLength(0);
    } finally {
      await f2.cleanup();
    }
  } finally {
    await f.cleanup();
  }
}));

test('CONTENT_FILTER maps content safety filter errors to 400 content_filter with accountImpact none', () => {
  const err = mapTuiFailureToWorkerError({
    verifiedError: {
      source: 'tui_warning_modal',
      message: "A response attempt was blocked by content safety filters: violates Google's policy.",
    },
    stage: 'wait_final',
  });
  expect(err.code).toBe('CONTENT_FILTER');
  expect(err.upstreamStatus).toBe(400);
  expect(err.category).toBe('content_filter');
  expect(err.accountImpact).toBe('none');
  expect(err.source).toBe('tui_warning_modal');
  expect(err.stage).toBe('wait_final');
  expect(err.engine).toBe('tui');
});
