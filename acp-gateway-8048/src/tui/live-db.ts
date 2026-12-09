import { Database, constants } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildTurnUsageFromSteps, conversationsDir, sessionDbPath, modelUsageCursor, modelUsageAfter, type ModelUsageCursor } from "../acp/step-usage";

export interface Step15ToolCall { id: string; name: string; args: unknown }
export interface Step15Payload { text: string; thinking: string; displayText: string; thoughtSignature?: string; toolCalls: Step15ToolCall[] }

function readVarint(buf: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0; let factor = 1;
  for (let i = 0; i < 10 && offset + i < buf.length; i++) { const b = buf[offset + i]; value += (b & 127) * factor; if (!(b & 128)) return Number.isSafeInteger(value) ? { value, next: offset + i + 1 } : null; factor *= 128; }
  return null;
}
function walk(buf: Uint8Array, visit: (field: number, bytes: Uint8Array) => void): boolean {
  let at = 0;
  while (at < buf.length) {
    const tag = readVarint(buf, at); if (!tag || tag.value < 8) return false; at = tag.next;
    const field = Math.floor(tag.value / 8), wire = tag.value % 8;
    if (wire === 0) { const n = readVarint(buf, at); if (!n) return false; at = n.next; }
    else if (wire === 2) { const len = readVarint(buf, at); if (!len || len.value > buf.length - len.next) return false; visit(field, buf.subarray(len.next, len.next + len.value)); at = len.next + len.value; }
    else if (wire === 1 || wire === 5) { at += wire === 1 ? 8 : 4; if (at > buf.length) return false; }
    else return false;
  }
  return true;
}
export function decodeStep15Payload(buf: Uint8Array): Step15Payload {
  const result: Step15Payload = { text: "", thinking: "", displayText: "", toolCalls: [] };
  const decoder = new TextDecoder();
  walk(buf, (field, payload) => {
    if (field !== 20) return;
    walk(payload, (key, value) => {
      if (key === 1) result.text = decoder.decode(value);
      else if (key === 3) result.thinking = decoder.decode(value);
      else if (key === 8) result.displayText = decoder.decode(value);
      else if (key === 14) result.thoughtSignature = Buffer.from(value).toString("base64");
      else if (key === 7) {
        const call: Step15ToolCall = { id: "", name: "", args: {} }; let rawArgs = "";
        walk(value, (k, bytes) => { if (k === 1) call.id = decoder.decode(bytes); else if (k === 2) call.name = decoder.decode(bytes); else if (k === 3) rawArgs = decoder.decode(bytes); });
        if (rawArgs) { try { call.args = JSON.parse(rawArgs); } catch { call.args = rawArgs; } }
        result.toolCalls.push(call);
      }
    });
  });
  return result;
}

export function decodeErrorDetails(buf: Uint8Array): string {
  const decoder = new TextDecoder();
  let field1 = "";
  let field2 = "";
  let field3 = "";
  walk(buf, (field, bytes) => {
    const text = decoder.decode(bytes).trim();
    if (!text) return;
    if (field === 2 && !field2) field2 = text;
    else if (field === 3 && !field3) field3 = text;
    else if (field === 1 && !field1) field1 = text;
  });
  return field2 || field3 || field1;
}

export interface StepErrorRecord { idx: number; stepType: number; status: number; message: string }
export interface LiveDbPart { text: string; thought?: true }
export class LiveDbPollError extends Error {
  readonly code?: string;

  constructor(
    readonly filePath: string,
    readonly operation: string,
    readonly consecutiveFailures: number,
    readonly cause?: unknown,
  ) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`Live DB ${operation} failed for ${filePath}: ${message}`, { cause });
    this.name = "LiveDbPollError";
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
  }
}

export interface LiveDbWatcherOptions { homeDir: string; knownConvId?: string; existingDbPathsBeforeTurn?: Iterable<string>; promptAnchor?: string; minTranscriptLine?: number; pollMs?: number; onPart?: (part: LiveDbPart) => void; onStepError?: (error: StepErrorRecord) => void; onPollError?: (error: LiveDbPollError) => void; maxPollIoRetries?: number; onConversationId?: (id: string) => void }
export interface StepBaseline { idx: number; usageCursor: ModelUsageCursor | null }
export interface TranscriptTerminalState { terminal: boolean; text?: string; thinking?: string; size?: number; mtimeMs?: number }
export interface FinalAndUsage { convId?: string; text: string; thinking: string; toolCalls: Step15ToolCall[]; thoughtSignature?: string; error?: StepErrorRecord; usageMetadata?: { promptTokenCount: number; candidatesTokenCount: number; thoughtsTokenCount: number; totalTokenCount: number; cachedContentTokenCount?: number; cacheCreationTokenCount?: number }; cachedTokens?: number }

const MEDIA_MARK = /\[(?:Image|Video) \d+\]/gu;

export function computePromptAnchor(prompt: string): string {
  return prompt.replace(MEDIA_MARK, "").split(/\r?\n/u).map(line => line.trim()).find(Boolean)?.slice(0, 60) ?? "";
}

const cliDir = (homeDir: string): string => path.resolve(homeDir, ".gemini", "antigravity-cli");
const transcriptPath = (homeDir: string, id: string): string =>
  path.join(cliDir(homeDir), "brain", id, ".system_generated", "logs", "transcript_full.jsonl");

function* transcriptRows(homeDir: string, id: string, from: number) {
  let lines: string[];
  try { lines = fs.readFileSync(transcriptPath(homeDir, id), "utf8").split(/\r?\n/u); }
  catch { return; }
  for (let i = Math.max(0, Math.trunc(from) || 0); i < lines.length; i++) {
    try {
      const row = JSON.parse(lines[i]!);
      const type = row.type ?? row.Type ?? row.role ?? row.message?.role ?? row.event ?? row.kind;
      const content = row.content ?? row.Content ?? row.message?.content;
      const thinking = row.thinking ?? row.Thinking ?? row.message?.thinking;
      yield { type, content: typeof content === "string" ? content : "", thinking: typeof thinking === "string" ? thinking : "" };
    } catch { /* Ignore malformed or partially written lines. */ }
  }
}

const isUserInput = (type: unknown) => type === "USER_INPUT" || type === "user";
const matchesAnchor = (text: string, anchor: string) => !anchor || text.includes(anchor) || text.replace(MEDIA_MARK, "").includes(anchor);

function transcriptHasUserInput(homeDir: string, id: string, anchor: string, from: number): boolean {
  for (const row of transcriptRows(homeDir, id, from)) {
    if (isUserInput(row.type) && matchesAnchor(row.content, anchor)) return true;
  }
  return false;
}

class StepDbIoError extends Error {
  constructor(readonly filePath: string, readonly operation: string, readonly cause: unknown) {
    super(`Live DB ${operation} failed for ${filePath}`, { cause });
  }
}

function stepDbIo<T>(file: string, operation: string, run: () => T): T {
  try { return run(); }
  catch (error) { throw new StepDbIoError(file, operation, error); }
}

function isCheckpointedWal(file: string): boolean {
  if (["-wal", "-shm", "-journal"].some(suffix => fs.existsSync(file + suffix))) return false;
  const fd = stepDbIo(file, "openSync", () => fs.openSync(file, "r"));
  try {
    const version = Buffer.alloc(2);
    const count = stepDbIo(file, "readSync", () => fs.readSync(fd, version, 0, version.length, 18));
    return count === 2 && version[0] === 2 && version[1] === 2;
  } finally { fs.closeSync(fd); }
}

const TRANSIENT_POLL_CODE = /^(?:ENOENT|EBUSY|SQLITE_BUSY(?:_\w+)?|SQLITE_LOCKED(?:_\w+)?)$/u;
const TRANSIENT_POLL_MESSAGE = /\b(?:ENOENT|EBUSY|SQLITE_BUSY|SQLITE_LOCKED)\b|database (?:table )?is locked|no such table|unable to open database/iu;

function isTransientPollError(error: unknown): boolean {
  const cause = error instanceof StepDbIoError ? error.cause : error;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return TRANSIENT_POLL_CODE.test(code ?? "")
    || ((!code || code.startsWith("SQLITE_")) && TRANSIENT_POLL_MESSAGE.test(String(cause)));
}

function warnPoll(message: string, error: unknown): void {
  try { console.warn(message, error); } catch { /* Logging must not break polling. */ }
}

function readSteps<T>(file: string, read: (db: Database) => T): T {
  const run = (target: string, flags: number) => {
    const db = new Database(target, constants.SQLITE_OPEN_READONLY | flags);
    try { return read(db); } finally { db.close(); }
  };
  // An immutable read avoids creating sidecars in a checkpointed WAL store,
  // but would hide uncheckpointed steps in a live WAL.
  if (isCheckpointedWal(file)) {
    const resolved = path.resolve(file);
    const uri = process.platform === "win32" && resolved.startsWith("\\\\")
      ? "file:" + resolved.replace(/[%?# ]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
      : pathToFileURL(resolved).href;
    try {
      const result = run(uri + "?immutable=1", constants.SQLITE_OPEN_URI);
      if (!fs.existsSync(file + "-wal")) return result;
    } catch (err) { if (!fs.existsSync(file + "-wal")) throw err; }
  }
  return run(file, 0);
}

function lastStepIdx(file: string): number {
  return readSteps(file, db => {
    const row = db.query("SELECT COALESCE(MAX(idx), -1) AS idx FROM steps").get() as { idx: number } | null;
    return Number(row?.idx ?? -1);
  });
}

function stepsContainAnchor(file: string, anchor: string, throwOnIoError = false): boolean {
  try {
    return readSteps(file, db => {
      for (const row of db.query("SELECT step_payload FROM steps WHERE step_type <> 15").iterate() as Iterable<{ step_payload: Uint8Array | string | null }>) {
        const data = row.step_payload;
        const text = typeof data === "string" ? data : data instanceof Uint8Array ? Buffer.from(data).toString("utf8") : "";
        if (matchesAnchor(text, anchor)) return true;
      }
      return false;
    });
  } catch (error) {
    if (!throwOnIoError || isTransientPollError(error)) return false;
    throw error instanceof StepDbIoError ? error : new StepDbIoError(file, "readSteps", error);
  }
}

export function findConversationDbs(homeDir: string, options?: { throwOnIoError?: boolean }): string[] {
  const dir = conversationsDir(homeDir);
  if (!dir) return [];
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith(".db")).map((name) => path.resolve(dir, name));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (!options?.throwOnIoError || code === "ENOENT") return [];
    throw new StepDbIoError(dir, "readdirSync", error);
  }
}

const claimedDbPaths = new Set<string>();
const idKey = (id: string): string => process.platform === "win32" ? id.toLowerCase() : id;
function normDbKey(file: string): string {
  try { return idKey(fs.realpathSync(file)); }
  catch { return idKey(path.resolve(file)); }
}

export const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function isConversationId(id: string): boolean {
  return CONVERSATION_ID_RE.test(id) && (process.platform !== "win32"
    || (!id.endsWith(".") && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)));
}

const DB_SUFFIXES = [".db", ".db-wal", ".db-shm", ".db-journal"] as const;

function lstatIfPresent(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

function localDirectory(dir: string): boolean {
  // Refuse redirected parent directories; only the owned leaf may be a link.
  const stat = lstatIfPresent(dir);
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Conversation storage directory is not a local directory");
  return true;
}

function conversationArtifacts(homeDir: string, id: string, convWorkspacesDir?: string) {
  const cli = cliDir(homeDir);
  const brain = path.join(cli, "brain"), databases = path.join(cli, "conversations");
  const artifacts: Array<{ file: string; allowDirectory: boolean }> = [];
  if (localDirectory(path.dirname(cli)) && localDirectory(cli)) {
    if (localDirectory(brain)) artifacts.push({ file: path.join(brain, id), allowDirectory: true });
    if (localDirectory(databases)) {
      for (const suffix of DB_SUFFIXES) artifacts.push({ file: path.join(databases, id + suffix), allowDirectory: false });
    }
  }
  if (convWorkspacesDir && localDirectory(convWorkspacesDir)) {
    artifacts.push({ file: path.join(convWorkspacesDir, id), allowDirectory: true });
  }
  return artifacts;
}

function removeArtifacts(artifacts: ReturnType<typeof conversationArtifacts>): boolean {
  let removed = true;
  for (const { file, allowDirectory } of artifacts) {
    try {
      const stat = lstatIfPresent(file);
      if (!stat) continue;
      if (stat.isSymbolicLink() || stat.isFile()) fs.unlinkSync(file);
      else if (allowDirectory && stat.isDirectory()) fs.rmSync(file, { recursive: true, force: true });
      else removed = false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") removed = false;
    }
  }
  return removed;
}

export function forgetConversation(homeDir: string, convId: string, convWorkspacesDir?: string): boolean {
  if (!isConversationId(convId)) return false;
  try { return removeArtifacts(conversationArtifacts(homeDir, convId, convWorkspacesDir)); }
  catch { return false; }
}

export function sweepOrphanTuiConversations(opts: {
  homeDir: string; knownTuiIds: Iterable<string>; protectedIds: Iterable<string>; maxAgeMs?: number; convWorkspacesDir?: string;
}): string[] {
  const { homeDir, convWorkspacesDir } = opts;
  const maxAgeMs = opts.maxAgeMs ?? 24 * 60 * 60_000;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return [];
  const cutoff = Date.now() - maxAgeMs;
  const protectedIds = new Set(Array.from(opts.protectedIds, idKey));
  const owned = new Map<string, string>();
  for (const id of opts.knownTuiIds) {
    if (isConversationId(id)) owned.set(idKey(id), id);
  }
  const cleaned: string[] = [];
  const isProtected = (id: string) => protectedIds.has(idKey(id))
    || claimedDbPaths.has(normDbKey(path.join(cliDir(homeDir), "conversations", id + ".db")));
  for (const id of owned.values()) {
    if (isProtected(id)) continue;
    try {
      const artifacts = conversationArtifacts(homeDir, id, convWorkspacesDir);
      const stats = artifacts.map(({ file }) => lstatIfPresent(file)).filter((stat): stat is fs.Stats => stat !== undefined);
      if (stats.length && stats.every(stat => stat.mtimeMs < cutoff) && removeArtifacts(artifacts)) cleaned.push(id);
    } catch { /* Unknown freshness: do not delete any artifacts for this ID. */ }
  }
  // Shared workspaces do not establish TUI ownership in this account.
  try {
    if (convWorkspacesDir && localDirectory(convWorkspacesDir)) {
      for (const entry of fs.readdirSync(convWorkspacesDir, { withFileTypes: true })) {
        const id = entry.name;
        if (!entry.isDirectory() || !isConversationId(id) || isProtected(id)) continue;
        const file = path.join(convWorkspacesDir, id);
        try {
          const stat = lstatIfPresent(file);
          if (stat?.isDirectory() && stat.mtimeMs < cutoff && removeArtifacts([{ file, allowDirectory: true }])) cleaned.push(id);
        } catch { /* Skip unreadable workspaces without skipping other IDs. */ }
      }
    }
  } catch { /* Missing or unreadable workspace root. */ }
  return cleaned;
}

export class LiveDbWatcher {
  private readonly options: LiveDbWatcherOptions;
  private readonly existing: Set<string>;
  private readonly existingBrainIds = new Set<string>();
  private readonly existingUnanchoredDbs?: ReadonlySet<string>;
  private claimedKey?: string;
  private timer?: ReturnType<typeof setInterval>;
  private dbPath?: string;
  private baseline = -1;
  private activityBaseline = -1;
  private errorBaseline = -1;
  private maxObservedStepIdx = -1;
  private lastPollError?: LiveDbPollError;
  private transientFailures = 0;
  private ioFailures = 0;
  private emittedTextStepIdx?: number;
  private emittedThinkingStepIdx?: number;
  private latestStep15Status?: number;
  private lastErrorStep?: StepErrorRecord;
  private readonly errorColumnsCache = new Map<string, boolean>();
  private readonly statusColumnCache = new Map<string, boolean>();
  private transcriptTerminalCache?: { file: string; minTranscriptLine: number; size: number; mtimeMs: number; state: TranscriptTerminalState };
  private usageCursor: ModelUsageCursor | null = null;
  private readonly turnOffsets = new Map<number, { text: number; thinking: number }>();
  private readonly states = new Map<number, { text: string; thinking: string; emittedTextLen: number; emittedThinkingLen: number; thoughtSignature?: string; toolCalls: Step15ToolCall[] }>();
  constructor(opts: LiveDbWatcherOptions) {
    this.options = opts;
    this.existing = new Set(Array.from(opts.existingDbPathsBeforeTurn ?? [], normDbKey));
    if (opts.knownConvId) this.snapshotStepBaseline(opts.knownConvId);
    else if (!opts.promptAnchor?.trim()) {
      if (opts.existingDbPathsBeforeTurn === undefined) {
        // A later call with a prompt anchor may still identify these by content.
        this.existingUnanchoredDbs = new Set(findConversationDbs(opts.homeDir).map(normDbKey));
      }
      try {
        const brain = path.join(cliDir(opts.homeDir), "brain");
        for (const entry of fs.readdirSync(brain, { withFileTypes: true })) {
          if (entry.isDirectory() || entry.isSymbolicLink()) this.existingBrainIds.add(idKey(entry.name));
        }
      } catch { /* The brain directory may not exist yet. */ }
    }
  }
  setOnPart(cb?: (part: LiveDbPart) => void): void { this.options.onPart = cb; }
  setOnStepError(cb?: (error: StepErrorRecord) => void): void { this.options.onStepError = cb; }
  setOnPollError(cb?: (error: LiveDbPollError) => void): void { this.options.onPollError = cb; }
  getPollError(): LiveDbPollError | undefined { return this.lastPollError; }
  getLatestError(): StepErrorRecord | undefined { return this.lastErrorStep; }
  isStepInProgress(): boolean { return this.latestStep15Status === 1 || this.latestStep15Status === 2 || this.latestStep15Status === 8; }
  markTurnBoundary(): void {
    this.poll(); this.turnOffsets.clear();
    if (this.dbPath) {
      try { this.activityBaseline = lastStepIdx(this.dbPath); } catch { /* A busy store leaves the last known boundary unchanged. */ }
    }
    this.emittedTextStepIdx = this.emittedThinkingStepIdx = undefined;
    this.latestStep15Status = undefined;
    this.errorBaseline = Math.max(this.errorBaseline, this.activityBaseline, this.maxObservedStepIdx, this.lastErrorStep?.idx ?? -1);
    this.lastErrorStep = this.lastPollError = undefined;
    this.transientFailures = this.ioFailures = 0;
    for (const [idx, state] of this.states) this.turnOffsets.set(idx, { text: state.text.length, thinking: state.thinking.length });
  }
  get convId(): string | undefined { return this.dbPath ? path.basename(this.dbPath, ".db") : undefined; }
  start(): void {
    if (this.timer || this.lastPollError) return;
    this.pollFromTimer();
    if (!this.lastPollError) this.timer = setInterval(() => this.pollFromTimer(), this.options.pollMs ?? 100);
  }
  private pollFromTimer(): void {
    try { this.poll(); }
    catch (error) { warnPoll("[live-db] Unexpected polling failure", error); }
  }
  private clearTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  stop(): void {
    this.clearTimer();
    if (this.claimedKey) { claimedDbPaths.delete(this.claimedKey); this.claimedKey = undefined; }
  }
  snapshotStepBaseline(convId: string): StepBaseline {
    const file = isConversationId(convId) && sessionDbPath(convId, this.options.homeDir);
    if (!file) throw new Error("Invalid conversation id");
    const idx = fs.existsSync(file) ? lastStepIdx(file) : -1;
    this.dbPath = file;
    this.baseline = this.activityBaseline = this.errorBaseline = this.maxObservedStepIdx = idx;
    this.usageCursor = modelUsageCursor(file); this.states.clear(); this.turnOffsets.clear();
    this.emittedTextStepIdx = this.emittedThinkingStepIdx = undefined;
    this.latestStep15Status = undefined;
    this.lastErrorStep = undefined;
    this.transcriptTerminalCache = undefined;
    return { idx, usageCursor: this.usageCursor };
  }
  private discover(opts?: { promptAnchor?: string; minTranscriptLine?: number; throwOnIoError?: boolean }): void {
    if (this.dbPath) return;
    const promptAnchor = opts?.promptAnchor ?? this.options.promptAnchor ?? "";
    const minTranscriptLine = opts?.minTranscriptLine ?? this.options.minTranscriptLine ?? 0;
    const throwOnIoError = opts?.throwOnIoError ?? false;
    const anchor = this.options.promptAnchor?.trim() || promptAnchor.trim();
    const from = this.options.minTranscriptLine ?? minTranscriptLine;
    const candidates = findConversationDbs(this.options.homeDir, { throwOnIoError }).flatMap(file => {
      const id = path.basename(file, ".db"), key = normDbKey(file);
      if (!isConversationId(id) || this.existing.has(key) || claimedDbPaths.has(key)) return [];
      try {
        const stat = fs.statSync(file);
        return stat.isFile() ? [{ file, id, key, mtime: stat.mtimeMs }] : [];
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (!throwOnIoError || code === "ENOENT") return [];
        throw new StepDbIoError(file, "statSync", error);
      }
    }).sort((a, b) => b.mtime - a.mtime);
    const owned = candidates.find(({ file, id, key }) => anchor
      ? transcriptHasUserInput(this.options.homeDir, id, anchor, from) || stepsContainAnchor(file, anchor, throwOnIoError)
      : !this.existingUnanchoredDbs?.has(key) && !this.existingBrainIds.has(idKey(id))
        && (this.existing.size > 0 || !fs.existsSync(path.join(cliDir(this.options.homeDir), "brain", id))));
    if (!owned) return;
    this.dbPath = owned.file;
    this.claimedKey = owned.key;
    claimedDbPaths.add(owned.key);
    this.usageCursor = { source: null, idx: -1, generationIdx: -1 };
    this.options.onConversationId?.(owned.id);
  }
  hasTurnActivity(promptAnchor = this.options.promptAnchor ?? "", minTranscriptLine = this.options.minTranscriptLine ?? 0): boolean {
    this.discover({ promptAnchor, minTranscriptLine });
    if (this.dbPath) {
      try { if (lastStepIdx(this.dbPath) > this.activityBaseline) return true; } catch { /* Try the transcript. */ }
    }
    const id = this.convId;
    return id !== undefined && transcriptHasUserInput(this.options.homeDir, id, promptAnchor, minTranscriptLine);
  }
  private hasErrorColumns(db: Database, dbPath: string): boolean {
    const cached = this.errorColumnsCache.get(dbPath);
    if (cached !== undefined) return cached;
    const stmt = db.prepare("PRAGMA table_info(steps)");
    const cols = (() => { try { return stmt.all() as Array<{ name?: string }>; } finally { stmt.finalize(); } })();
    if (cols.length === 0) return false;
    const names = new Set(cols.map(c => c.name));
    const has = names.has("status") && names.has("error_details");
    this.errorColumnsCache.set(dbPath, has);
    this.statusColumnCache.set(dbPath, names.has("status"));
    return has;
  }
  private hasStatusColumn(db: Database, dbPath: string): boolean {
    const cached = this.statusColumnCache.get(dbPath);
    if (cached !== undefined) return cached;
    const stmt = db.prepare("PRAGMA table_info(steps)");
    const cols = (() => { try { return stmt.all() as Array<{ name?: string }>; } finally { stmt.finalize(); } })();
    if (cols.length === 0) return false;
    const names = new Set(cols.map(c => c.name));
    const has = names.has("status");
    this.statusColumnCache.set(dbPath, has);
    return has;
  }
  private handlePollReadError(dbPath: string, error: unknown): void {
    const cause = error instanceof StepDbIoError ? error.cause : error;
    if (isTransientPollError(error)) {
      this.ioFailures = 0;
      if (++this.transientFailures % 20 === 0) {
        warnPoll(`[live-db] ${this.transientFailures} consecutive transient failures for ${dbPath}`, cause);
      }
      return;
    }
    this.transientFailures = 0;
    const maxRetries = this.options.maxPollIoRetries ?? 3;
    const pollError = new LiveDbPollError(
      error instanceof StepDbIoError ? error.filePath : dbPath,
      error instanceof StepDbIoError ? error.operation : "readSteps",
      ++this.ioFailures,
      cause,
    );
    if (this.ioFailures < maxRetries) {
      warnPoll(`[live-db] Poll failed (${this.ioFailures}/${maxRetries}); will retry`, pollError);
      return;
    }
    this.lastPollError = pollError;
    this.clearTimer();
    warnPoll("[live-db] Polling stopped after persistent failures", pollError);
    try { this.options.onPollError?.(pollError); }
    catch (callbackError) { warnPoll("[live-db] onPollError callback failed", callbackError); }
  }
  poll(): void {
    if (this.lastPollError) return;
    if (!this.dbPath) {
      const discoveryTarget = conversationsDir(this.options.homeDir) || this.options.homeDir;
      try { this.discover({ throwOnIoError: true }); }
      catch (error) { this.handlePollReadError(discoveryTarget, error); return; }
      if (!this.dbPath) {
        this.transientFailures = this.ioFailures = 0;
        return;
      }
    }
    const dbPath = this.dbPath;
    const read = () => readSteps(dbPath, db => {
      const hasErrCols = this.hasErrorColumns(db, dbPath);
      const sql = hasErrCols
        ? "SELECT idx, step_type, status, step_payload, error_details FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx"
        : "SELECT idx, step_payload FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx";
      const rows = db.query(sql).all(this.baseline) as unknown as Array<{
        idx: number;
        step_type?: number;
        status?: number;
        step_payload: Uint8Array | null;
        error_details?: Uint8Array | null;
      }>;
      return { hasErrCols, rows };
    });
    let result: ReturnType<typeof read>;
    try { result = read(); }
    catch (error) { this.handlePollReadError(dbPath, error); return; }
    this.transientFailures = this.ioFailures = 0;
    const { hasErrCols, rows } = result;
    for (const row of rows) {
      this.maxObservedStepIdx = Math.max(this.maxObservedStepIdx, row.idx);
      if (hasErrCols) {
        if (typeof row.status === "number") this.latestStep15Status = row.status;
        if (row.status === 7 && row.idx > this.errorBaseline && row.error_details instanceof Uint8Array) {
          const msg = decodeErrorDetails(row.error_details);
          if (msg && (this.lastErrorStep?.idx !== row.idx || this.lastErrorStep?.message !== msg)) {
            const errRec: StepErrorRecord = {
              idx: row.idx,
              stepType: row.step_type ?? 15,
              status: row.status,
              message: msg,
            };
            this.lastErrorStep = errRec;
            this.options.onStepError?.(errRec);
          }
        }
      }
      if (!(row.step_payload instanceof Uint8Array)) continue;
      const decoded = decodeStep15Payload(row.step_payload); const text = decoded.text || decoded.displayText;
      const state = this.states.get(row.idx) ?? { text: "", thinking: "", emittedTextLen: 0, emittedThinkingLen: 0, toolCalls: [] };
      if (decoded.thinking.startsWith(state.thinking) && decoded.thinking.length > state.emittedThinkingLen) {
        const delta = decoded.thinking.slice(state.emittedThinkingLen);
        const previous = this.emittedThinkingStepIdx;
        if (previous === undefined || row.idx > previous) this.emittedThinkingStepIdx = row.idx;
        state.thinking = decoded.thinking; state.emittedThinkingLen = decoded.thinking.length;
        this.options.onPart?.({ text: previous !== undefined && row.idx > previous ? "\n\n" + delta : delta, thought: true });
      }
      if (text.startsWith(state.text) && text.length > state.emittedTextLen) {
        const delta = text.slice(state.emittedTextLen);
        const previous = this.emittedTextStepIdx;
        if (previous === undefined || row.idx > previous) this.emittedTextStepIdx = row.idx;
        state.text = text; state.emittedTextLen = text.length;
        this.options.onPart?.({ text: previous !== undefined && row.idx > previous ? "\n\n" + delta : delta });
      }
      if (decoded.thoughtSignature) state.thoughtSignature = decoded.thoughtSignature;
      state.toolCalls = decoded.toolCalls; this.states.set(row.idx, state);
    }
  }
  private snapshot(): FinalAndUsage {
    const states = [...this.states.entries()].sort((a, b) => a[0] - b[0]).map(([idx, state]) => ({ ...state, text: state.text.slice(this.turnOffsets.get(idx)?.text ?? 0), thinking: state.thinking.slice(this.turnOffsets.get(idx)?.thinking ?? 0) }));
    return {
      convId: this.convId,
      text: states.map(s => s.text).filter(Boolean).join("\n\n"),
      thinking: states.map(s => s.thinking).filter(Boolean).join("\n\n"),
      toolCalls: states.flatMap(s => s.toolCalls),
      thoughtSignature: [...states].reverse().find(s => s.thoughtSignature)?.thoughtSignature,
      ...(this.lastErrorStep ? { error: this.lastErrorStep } : {}),
    };
  }
  readTranscriptAnswer(promptAnchor: string, minTranscriptLine: number): { text: string; thinking: string } | undefined {
    this.discover({ promptAnchor, minTranscriptLine });
    const convId = this.convId; if (!convId) return;
    let matched = false;
    let result: { text: string; thinking: string } | undefined;
    for (const row of transcriptRows(this.options.homeDir, convId, minTranscriptLine)) {
      if (isUserInput(row.type)) {
        matched = matchesAnchor(row.content, promptAnchor);
        if (matched) result = undefined;
      } else if (matched && row.type === "PLANNER_RESPONSE" && row.content) {
        result = { text: row.content, thinking: row.thinking };
      }
    }
    return result;
  }
  readTranscriptTerminalState(minTranscriptLine = this.options.minTranscriptLine ?? 0): TranscriptTerminalState {
    if (!this.dbPath) this.discover({ minTranscriptLine });
    const convId = this.convId;
    if (!convId || !CONVERSATION_ID_RE.test(convId)) return { terminal: false };
    const file = transcriptPath(this.options.homeDir, convId);
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return { terminal: false }; }
    const from = Math.max(0, Math.trunc(minTranscriptLine) || 0);
    const cached = this.transcriptTerminalCache;
    if (cached && cached.file === file && cached.minTranscriptLine === from && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.state;
    }
    let raw: string;
    try { raw = fs.readFileSync(file, "utf8"); } catch { return { terminal: false }; }
    const lines = raw.split(/\r?\n/u).slice(from);
    let lastLine = "";
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = lines[i]?.trim();
      if (candidate) { lastLine = candidate; break; }
    }
    let state: TranscriptTerminalState = { terminal: false, size: st.size, mtimeMs: st.mtimeMs };
    if (lastLine) {
      try {
        const row = JSON.parse(lastLine) as Record<string, unknown>;
        const msg = row.message && typeof row.message === "object" ? row.message as Record<string, unknown> : undefined;
        const type = row.type ?? row.Type ?? row.role ?? msg?.role ?? row.event ?? row.kind;
        const status = row.status ?? row.Status;
        const content = row.content ?? row.Content ?? msg?.content;
        const thinking = row.thinking ?? row.Thinking ?? msg?.thinking;
        const toolCalls = row.tool_calls ?? row.toolCalls;
        const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
        if (
          type === "PLANNER_RESPONSE" &&
          status === "DONE" &&
          typeof content === "string" &&
          content.trim().length > 0 &&
          !hasToolCalls
        ) {
          state = {
            terminal: true,
            text: content,
            thinking: typeof thinking === "string" ? thinking : "",
            size: st.size,
            mtimeMs: st.mtimeMs,
          };
        }
      } catch { /* Partial or malformed line: not terminal yet. */ }
    }
    this.transcriptTerminalCache = { file, minTranscriptLine: from, size: st.size, mtimeMs: st.mtimeMs, state };
    return state;
  }
  readLatestModelStepStatus(stepBaseline?: number): number | null {
    if (!this.dbPath) this.discover();
    const dbPath = this.dbPath;
    if (!dbPath) return null;
    const baseline = stepBaseline ?? Math.max(this.baseline, this.activityBaseline);
    try {
      return readSteps(dbPath, db => {
        if (!this.hasStatusColumn(db, dbPath)) return null;
        const stmt = db.prepare("SELECT status FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx DESC LIMIT 1");
        const row = (() => { try { return stmt.get(baseline) as { status?: unknown } | null; } finally { stmt.finalize(); } })();
        return typeof row?.status === "number" ? row.status : null;
      });
    } catch {
      return null;
    }
  }
  async waitForFinalAndUsage(opts: { promptAnchor: string; minTranscriptLine: number; graceMs?: number; signal?: AbortSignal; skipTranscript?: boolean }): Promise<FinalAndUsage> {
    const checkAbort = () => { if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("Aborted"); };
    const sleep = (ms: number) => new Promise<void>((resolve, reject) => {
      const done = () => { opts.signal?.removeEventListener("abort", abort); resolve(); };
      const timer = setTimeout(done, ms);
      const abort = () => { clearTimeout(timer); opts.signal?.removeEventListener("abort", abort); reject(opts.signal?.reason ?? new Error("Aborted")); };
      opts.signal?.addEventListener("abort", abort, { once: true });
      if (opts.signal?.aborted) abort();
    });
    const checkPollError = () => { if (this.lastPollError) throw this.lastPollError; };
    const pollSnapshot = () => { this.poll(); checkPollError(); return this.snapshot(); };
    checkPollError();
    checkAbort();
    let result = pollSnapshot();
    const deadline = Date.now() + (opts.graceMs ?? 5000);
    while (!result.text.trim() && !result.error && Date.now() < deadline) {
      const recovered = opts.skipTranscript ? undefined : this.readTranscriptAnswer(opts.promptAnchor, opts.minTranscriptLine);
      if (recovered?.text.trim()) { result = { ...result, text: recovered.text, thinking: result.thinking || recovered.thinking }; break; }
      await sleep(Math.min(100, Math.max(0, deadline - Date.now()))); result = pollSnapshot();
    }
    if (!result.error) {
      for (let i = 0; i < 15; i++) {
        checkPollError();
        checkAbort();
        const usage = modelUsageAfter(this.dbPath, this.usageCursor);
        const turnUsage = usage && !usage.pending ? buildTurnUsageFromSteps(usage.steps) : null;
        if (turnUsage) {
          result.cachedTokens = turnUsage.cachedTokens;
          result.usageMetadata = turnUsage.usageMetadata;
          break;
        }
        if (i < 14) await sleep(100);
      }
    }
    return result;
  }
}
