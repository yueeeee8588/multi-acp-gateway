import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectConversationDbSchema, probeTuiCompatibility, TuiCompatGate } from '../src/tui/compat';
import { decodeStep15Payload, LiveDbWatcher } from '../src/tui/live-db';
import { VtScreen } from '../src/tui/pty';

async function inTemp<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compat-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const help = '  --settings <json>\n  --model <name>\n  --log-file <path>\n  --conversation <id>';

for (const [version, compatible] of [
  ['1.5.18', false], ['1.5.19', true], ['1.5.20', true], ['1.6.0', true],
  ['1.5.19-rc.2+build', false], ['1.5.19+build.9', true], ['1.5.20-rc.1', true], ['1.5.19-01', false],
] as const) {
  test(`compat semver floor: ${version}`, () => inTemp(async dir => {
    const agyPath = join(dir, 'agy.exe'); writeFileSync(agyPath, 'binary');
    const report = await probeTuiCompatibility({ agyPath, execProbe: async (_bin, flag) => flag === '--version' ? `agy v${version}` : help });
    expect(report.compatible).toBe(compatible);
  }));
}

test('help flags are exact, gate re-probes a changed binary, and refresh overrides cache', () => inTemp(async dir => {
  const agyPath = join(dir, 'agy.exe'); writeFileSync(agyPath, 'v1');
  let calls = 0, helpText = help;
  const opts = { agyPath, execProbe: async (_bin: string, flag: '--version' | '--help') => { calls++; return flag === '--version' ? '1.5.20' : helpText; } };
  const gate = new TuiCompatGate(() => opts);
  expect(gate.isCompatible()).toBe(false);
  expect((await gate.prewarm()).compatible).toBe(true);
  expect(gate.isCompatible()).toBe(true);
  expect(calls).toBe(2);
  helpText = '--settings --model-format';
  writeFileSync(agyPath, 'new contents');
  expect(gate.isCompatible()).toBe(false);
  const report = await gate.prewarm();
  expect(report.compatible).toBe(false);
  expect(report.diagnostics.join(' ')).toContain('--model');
  expect(calls).toBe(4);
  helpText = help;
  expect((await gate.prewarm(true)).compatible).toBe(true);
  expect(calls).toBe(6);
}));

test('footer recognizes exact old and minor variants, not text quoting them', () => {
  for (const [text, ready, busy, media] of [
    ['─'.repeat(20) + '\r\n? for shortcuts', true, false, 0],
    ['─'.repeat(20) + '\r\n? for keyboard shortcuts', true, false, 0],
    ['─'.repeat(20) + '\r\nEsc to stop  📎 2 media items attached', false, true, 2],
    ['The footer says ? for shortcuts and esc to cancel 📎 8 media attached.', false, false, 0],
  ] as const) {
    const screen = new VtScreen(120, 32); screen.feed(text);
    expect(screen.isReady()).toBe(ready);
    expect(screen.isBusy()).toBe(busy);
    expect(screen.attachedMediaCount()).toBe(media);
  }
});

const blob = new Uint8Array([162, 1, 3, 10, 1, 97, 216, 7, 1]); // field 20 with text "a", then unknown field 123.
test('WAL reader accepts missing optional columns and skips unknown protobuf fields', () => inTemp(dir => {
  const dbDir = join(dir, '.gemini', 'antigravity-cli', 'conversations'); mkdirSync(dbDir, { recursive: true });
  const db = new Database(join(dbDir, 'case.db'));
  try {
    db.run('PRAGMA journal_mode=WAL');
    db.run('CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, status INTEGER)');
    expect(inspectConversationDbSchema(db)).toMatchObject({ compatible: true, optionalColumns: ['status'] });
    const seen: string[] = [];
    const watcher = new LiveDbWatcher({ homeDir: dir, knownConvId: 'case', onPart: part => seen.push(part.text) });
    db.query('INSERT INTO steps VALUES (1, 15, ?, 2)').run(blob);
    db.query('INSERT INTO steps VALUES (2, 15, ?, 2)').run(new Uint8Array([162, 1, 127]));
    watcher.poll();
    expect(watcher.getPollError()).toBeUndefined();
    expect(seen).toEqual(['a']);
    expect(watcher.isStepInProgress()).toBe(true);
    expect(decodeStep15Payload(blob).text).toBe('a');
    expect(decodeStep15Payload(new Uint8Array([162, 1, 127])).text).toBe('');
    watcher.stop();
  } finally { db.close(); }
}));

for (const ddl of ['', 'CREATE TABLE steps (idx INTEGER, step_payload BLOB)', 'corrupt'] as const) {
  test(`live DB rejects incompatible schema at open: ${ddl || 'no steps table'}`, () => inTemp(dir => {
    const dbDir = join(dir, '.gemini', 'antigravity-cli', 'conversations'); mkdirSync(dbDir, { recursive: true });
    const file = join(dbDir, 'bad.db');
    if (ddl === 'corrupt') writeFileSync(file, 'this is not a sqlite database');
    else {
      const db = new Database(file);
      try {
        if (ddl) db.run(ddl); else db.run('CREATE TABLE unrelated (id INTEGER)');
        const schema = inspectConversationDbSchema(db);
        expect(schema.compatible).toBe(false);
        expect(schema.missingRequiredColumns).toContain('step_type');
      } finally { db.close(); }
    }
    let caught: unknown;
    try { new LiveDbWatcher({ homeDir: dir, knownConvId: 'bad' }); } catch (e) { caught = e; }
    expect(caught).toMatchObject({ code: 'TRANSPORT_ERROR', source: 'tui_live_db_io' });
  }));
}

test('modal pattern variants retain controls and ignore fenced or prose examples', () => {
  const screen = new VtScreen();
  const show = (frame: string) => screen.feed('\x1b[2J\x1b[H' + frame);
  show('Trust this workspace?\r\n1. Yes, trust this workspace\r\n2. No');
  expect(screen.detectWorkspaceTrustPrompt()).not.toBeNull();
  show('Approval required\r\n1. Allow once\r\n2. No, deny');
  expect(screen.detectApprovalPrompt()?.denyOptionIndex).toBe(2);
  show('Question 1 of 2: Pick a color\r\n1. Red\r\n2. Other (type your answer)');
  expect(screen.detectAskQuestionPrompt()?.questionText).toBe('Pick a color');
  show('│ ⚠ Error: HTTP 503\r\n│ Service unavailable');
  expect(screen.extractActionableWarningSnippet()).toContain('503');
  show('⚠ This tutorial mentions the word quota.');
  expect(screen.extractActionableWarningSnippet()).toBeNull();
  const fence = '~'.repeat(3);
  show(fence + '\r\n? for shortcuts\r\nesc to cancel\r\n📎 4 media attached\r\nPermission required\r\n1. Allow once\r\n2. Deny\r\n' + fence);
  expect(screen.isReady()).toBe(false);
  expect(screen.isBusy()).toBe(false);
  expect(screen.attachedMediaCount()).toBe(0);
  expect(screen.detectApprovalPrompt()).toBeNull();
});

test('optional DB sample participates in the whole report without contaminating binary cache', () => inTemp(async dir => {
  const agyPath = join(dir, 'agy.exe'), sampleDbPath = join(dir, 'sample.db');
  writeFileSync(agyPath, 'fake');
  let calls = 0;
  const execProbe = async (_path: string, flag: '--version' | '--help') => { calls++; return flag === '--version' ? '1.5.20' : help; };
  const db = new Database(sampleDbPath);
  try {
    db.run('CREATE TABLE steps (idx INTEGER, step_type INTEGER)');
    expect(await probeTuiCompatibility({ agyPath, execProbe, sampleDbPath })).toMatchObject({
      compatible: false, dbSchema: { missingRequiredColumns: ['step_payload'] },
    });
    db.run('ALTER TABLE steps ADD COLUMN step_payload BLOB');
    expect((await probeTuiCompatibility({ agyPath, execProbe, sampleDbPath })).compatible).toBe(true);
    expect(calls).toBe(2);
  } finally { db.close(); }
}));

test('unclosed code fence preserves footer/modals and bare warning banners are detected', () => {
  const screen = new VtScreen(120, 32);
  const show = (frame: string) => screen.feed('\x1b[2J\x1b[H' + frame);

  show('```ts\r\nconst partial = 1;\r\n' + '─'.repeat(20) + '\r\n? for shortcuts');
  expect(screen.isReady()).toBe(true);

  show('```ts\r\nconst x = 1;\r\nPermission required\r\n1. Allow once\r\n2. No, deny');
  expect(screen.detectApprovalPrompt()?.denyOptionIndex).toBe(2);

  for (const bare of [
    '⚠ 429 Too Many Requests',
    '⚠️ 429 Too Many Requests',
    '⚠ Rate limit exceeded',
    '⚠ Quota exhausted',
    '⚠ Service unavailable',
    '⚠ Model overloaded',
    '⚠ Account restricted',
    '⚠ Sign-in required',
    '⚠ Request failed',
    '⚠ API error: upstream 502',
  ]) {
    show('```md\r\nunclosed sample\r\n' + bare);
    expect(screen.extractActionableWarningSnippet()).toContain(bare.replace(/^⚠\uFE0F?\s*/u, ''));
  }

  // Closed code fences still hide examples.
  show('```md\r\n⚠ 429 Too Many Requests\r\n```\r\n────────────────────\r\n? for shortcuts');
  expect(screen.extractActionableWarningSnippet()).toBeNull();
  expect(screen.isReady()).toBe(true);
});

test('anchor scan skips corrupt unrelated DBs, keeps polling until valid DB appears, and fails fast on owned DB', () => inTemp(dir => {
  const dbDir = join(dir, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dbDir, { recursive: true });
  const bad1 = join(dbDir, 'unrelated-corrupt.db');
  writeFileSync(bad1, 'not a sqlite db');
  const bad2 = join(dbDir, 'unrelated-bad-schema.db');
  const sdb = new Database(bad2);
  sdb.run('CREATE TABLE steps (idx INTEGER, step_payload BLOB)');
  sdb.close();

  const seen: string[] = [];
  const pollErrors: unknown[] = [];
  const watcher = new LiveDbWatcher({
    homeDir: dir,
    promptAnchor: 'find-this-anchor',
    onPart: part => seen.push(part.text),
    onPollError: err => pollErrors.push(err),
  });

  // First tick: only unowned corrupt/incompatible DBs exist; must NOT abort polling.
  watcher.poll();
  expect(watcher.convId).toBeUndefined();
  expect(watcher.getPollError()).toBeUndefined();
  expect(pollErrors).toHaveLength(0);

  // Next tick: a valid DB belonging to this turn appears behind newer corrupt DBs.
  const good = join(dbDir, 'actual-turn.db');
  const gdb = new Database(good);
  try {
    gdb.run('CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)');
    gdb.query('INSERT INTO steps VALUES (1, 1, ?)').run(Buffer.from('find-this-anchor'));
    gdb.query('INSERT INTO steps VALUES (2, 15, ?)').run(blob);

    const nowSec = Date.now() / 1000;
    utimesSync(bad1, nowSec + 20, nowSec + 20);
    utimesSync(bad2, nowSec + 10, nowSec + 10);

    watcher.poll();
    expect(watcher.convId).toBe('actual-turn');
    expect(watcher.getPollError()).toBeUndefined();
    expect(pollErrors).toHaveLength(0);
    expect(seen).toEqual(['a']);

    // Once owned DB is corrupt/incompatible, fail fast immediately.
    gdb.run('DROP TABLE steps');
    watcher.poll();
    expect(watcher.getPollError()).toMatchObject({ code: 'TRANSPORT_ERROR', source: 'tui_live_db_io' });
    expect(pollErrors).toHaveLength(1);
    watcher.stop();
  } finally {
    gdb.close();
  }

  // Owned via transcript anchor with corrupt DB also fails fast immediately.
  const ownedCorruptDir = join(dir, 'owned-corrupt');
  const ownedDbDir = join(ownedCorruptDir, '.gemini', 'antigravity-cli', 'conversations');
  const ownedLogsDir = join(ownedCorruptDir, '.gemini', 'antigravity-cli', 'brain', 'owned-conv', '.system_generated', 'logs');
  mkdirSync(ownedDbDir, { recursive: true });
  mkdirSync(ownedLogsDir, { recursive: true });
  writeFileSync(join(ownedDbDir, 'owned-conv.db'), 'garbage');
  writeFileSync(join(ownedLogsDir, 'transcript_full.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'owned-anchor' }) + '\n');
  const ownedWatcher = new LiveDbWatcher({ homeDir: ownedCorruptDir, promptAnchor: 'owned-anchor' });
  ownedWatcher.poll();
  expect(ownedWatcher.getPollError()).toMatchObject({ code: 'TRANSPORT_ERROR', source: 'tui_live_db_io' });
  ownedWatcher.stop();
}));

test('compat probe rejects unindented/prose flags, prefers agy version line, and never permanently caches transient failures', () => inTemp(async dir => {
  const prosePath = join(dir, 'agy-prose.exe');
  writeFileSync(prosePath, 'binary-prose');

  // Unindented top-level prose and indented description prose must not pass; runtime version must not shadow agy 1.5.18.
  const proseReport = await probeTuiCompatibility({
    agyPath: prosePath,
    execProbe: async (_bin, flag) => flag === '--version'
      ? 'runtime 2.0.0\nagy 1.5.18'
      : '--model is not supported in this build.\nUsage: agy\n  --other   Use --settings and --model in config files',
  });
  expect(proseReport.compatible).toBe(false);
  expect(proseReport.version).toBe('1.5.18');
  expect(proseReport.requiredFlags).toEqual({ '--settings': false, '--model': false });

  // Also test unindented and indented wrapped prose --model even when --settings is properly declared.
  const unindentedPath = join(dir, 'agy-unindented.exe');
  writeFileSync(unindentedPath, 'binary-unindented');
  const unindentedReport = await probeTuiCompatibility({
    agyPath: unindentedPath,
    execProbe: async (_bin, flag) => flag === '--version'
      ? 'agy 1.5.20'
      : '--model is not supported in this build.\n  --settings <json>',
  });
  expect(unindentedReport.compatible).toBe(false);
  expect(unindentedReport.requiredFlags).toEqual({ '--settings': true, '--model': false });

  const indentedProsePath = join(dir, 'agy-indented-prose.exe');
  writeFileSync(indentedProsePath, 'binary-indented-prose');
  const indentedProseReport = await probeTuiCompatibility({
    agyPath: indentedProsePath,
    execProbe: async (_bin, flag) => flag === '--version'
      ? 'agy 1.5.20'
      : '  --model is not supported in this build.\n  --settings <json>',
  });
  expect(indentedProseReport.compatible).toBe(false);
  expect(indentedProseReport.requiredFlags).toEqual({ '--settings': true, '--model': false });

  // Isolated direct probe recovery (separate binary path and execProbe).
  const directPath = join(dir, 'agy-direct.exe');
  writeFileSync(directPath, 'binary-direct');
  let directCalls = 0;
  const directExec = async (_bin: string, flag: '--version' | '--help') => {
    directCalls++;
    if (directCalls <= 2) throw new Error('ETIMEDOUT');
    return flag === '--version' ? 'runtime 2.0.0\n1.5.20' : '  -s, --settings <json>\n  -m, --model <name>';
  };
  expect((await probeTuiCompatibility({ agyPath: directPath, execProbe: directExec })).compatible).toBe(false);
  expect(directCalls).toBe(2);
  const directRecovered = await probeTuiCompatibility({ agyPath: directPath, execProbe: directExec });
  expect(directRecovered.compatible).toBe(true);
  expect(directRecovered.version).toBe('1.5.20');
  expect(directCalls).toBe(4);
  // Deterministic success stays cached.
  expect((await probeTuiCompatibility({ agyPath: directPath, execProbe: directExec })).compatible).toBe(true);
  expect(directCalls).toBe(4);

  // Isolated TuiCompatGate recovery (separate binary path and execProbe).
  const gatePath = join(dir, 'agy-gate.exe');
  writeFileSync(gatePath, 'binary-gate');
  let gateCalls = 0;
  const gateExec = async (_bin: string, flag: '--version' | '--help') => {
    gateCalls++;
    if (gateCalls <= 2) throw new Error('ETIMEDOUT');
    return flag === '--version' ? '1.5.20' : '  --settings <json>\n  --model <name>';
  };
  const gate = new TuiCompatGate(() => ({ agyPath: gatePath, execProbe: gateExec }));
  expect((await gate.prewarm()).compatible).toBe(false);
  expect(gateCalls).toBe(2);
  expect(gate.isCompatible()).toBe(false);
  const gateRecovered = await gate.prewarm();
  expect(gateRecovered.compatible).toBe(true);
  expect(gateCalls).toBe(4);
  expect(gate.isCompatible()).toBe(true);
  expect(gateCalls).toBe(4);
}));
