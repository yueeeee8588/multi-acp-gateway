import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  SessionToolBroker,
  type BatchFlushContext,
  type BatchFlushDecision,
  type ExposedToolCall,
  type RegisteredSession,
  type LoopbackMcpServer,
  type ToolResultPayload,
} from '../acp/loopback-mcp';
import type { SanitizedToolDefinition } from '../acp/schema-sanitizer';
import {
  appendTrailingNotesToPayload,
  budgetToolsWithReport,
  buildTuiMcpConfigJson,
  extractGeminiFunctionDeclarations,
  extractToolContinuation,
  type ParkedPendingCall,
  type ParkedTurnManager,
  type PendingQuestionManager,
} from './mcp-bridge';
import { classifyVerifiedUpstreamError, type WorkerTimings } from '../acp/worker';
import {
  MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN,
  WorkerError,
  sanitizeDiagnosticText,
  type ErrorStage,
} from '../engine/errors';
import { resolveEffectiveProxy } from '../config/settings';
import type { WorkerGenerateParams, WorkerHandle } from '../gemini/handler';
import type { AccountRecord, GatewayConfig, GeminiPart, PhaseTimingsMs } from '../types';
import {
  TuiPtyProcess,
  TuiPtyExitError,
  TuiPtyTimeoutError,
  TuiPtyCancelledError,
  WorkspaceTrustPromptError,
  type AskQuestionPrompt,
  type TuiInteraction,
  type TuiInteractionOptions,
  type TuiPtyOptions,
  type TuiPtyStage,
} from './pty';
import {
  TUI_MINIMAL_AGENT_NAME,
  buildTuiEnv,
  buildTuiLaunchArgs,
  buildTuiMinimalAgentContent,
  probeAgyCapabilities,
  type AgyCapabilities,
  ensureOfficialTuiBinary,
  prepareIsolatedHome,
  prepareWorkspaceControlFiles,
  resolveTuiMinimalMode,
  updateWorkspaceAllowedFiles,
  resolveExperimentsTimeoutMs,
  waitForExperimentsReady,
  SideChannelSnapshotError,
  CliLogIoError,
  getLogFileSize,
  readCliLogErrorsSince,
  type IsolatedHomeHandle,
} from './isolation';
import {
  computePromptAnchor,
  CONVERSATION_ID_RE,
  findConversationDbs,
  forgetConversation,
  LiveDbPollError,
  LiveDbWatcher,
  type LiveDbWatcherOptions,
  type FinalAndUsage,
  type StepErrorRecord,
} from './live-db';
import {
  computeChatKey,
  computeReplyKey,
  extractPreToolUseHistory,
  extractTrailingTextToolCalls,
  fitPromptToBudget,
  heldFromTrailingToolCalls,
  isSideChannelRequest,
  normalizeGeminiRequestToMessages,
  type TuiConversationEntry,
  type TuiConversationMatch,
  type TuiConversationStore,
  type TuiNormalizedMessage,
} from './conversation-store';

export type VerifiedTuiError = {
  source: 'tui_db_error' | 'tui_cli_log' | 'tui_warning_modal';
  message: string;
};

export interface TuiFailureInput {
  error?: unknown;
  verifiedError?: VerifiedTuiError | null;
  stage?: ErrorStage;
  exitCode?: number | null;
  signal?: string | null;
  cancelled?: boolean;
  timedOut?: boolean;
  timeoutMs?: number;
  empty?: boolean;
  diagnostics?: {
    sawBusy?: boolean;
    firstEventMs?: number;
    idleTriggeredMs?: number;
  };
}

function formatDiagnosticSuffix(diagnostics?: TuiFailureInput['diagnostics']): string {
  if (!diagnostics) return '';
  const parts: string[] = [];
  if (diagnostics.sawBusy !== undefined) parts.push(`sawBusy=${diagnostics.sawBusy}`);
  if (diagnostics.firstEventMs !== undefined) parts.push(`firstEventMs=${diagnostics.firstEventMs}`);
  if (diagnostics.idleTriggeredMs !== undefined) parts.push(`idleMs=${diagnostics.idleTriggeredMs}`);
  return parts.join(' ');
}

function ptyStageToErrorStage(ptyStage: TuiPtyStage): ErrorStage {
  switch (ptyStage) {
    case 'boot':
    case 'wait_trust':
      return 'boot';
    case 'media':
    case 'submit':
      return 'submit';
    case 'wait_activity':
      return 'wait_activity';
    case 'wait_idle':
    case 'wait_interaction':
      return 'wait_final';
  }
}

function errorStageToPtyStage(stage: ErrorStage): TuiPtyStage {
  switch (stage) {
    case 'boot':
      return 'boot';
    case 'submit':
      return 'submit';
    case 'wait_activity':
      return 'wait_activity';
    default:
      return 'wait_idle';
  }
}

export function mapTuiFailureToWorkerError(opts: TuiFailureInput): WorkerError {
  const resolvedStage: ErrorStage =
    opts.stage ??
    (opts.error instanceof TuiPtyExitError ||
    opts.error instanceof TuiPtyTimeoutError ||
    opts.error instanceof TuiPtyCancelledError
      ? ptyStageToErrorStage(opts.error.stage)
      : 'unknown');

  const isExternalCancel = opts.cancelled === true;

  if (!isExternalCancel && (opts.timedOut || opts.error instanceof TuiPtyTimeoutError)) {
    const timeoutMs = opts.error instanceof TuiPtyTimeoutError ? opts.error.timeoutMs : opts.timeoutMs;
    const rawBase = timeoutMs !== undefined ? `TUI_TIMEOUT:${resolvedStage}:${timeoutMs}ms` : `TUI_TIMEOUT:${resolvedStage}`;
    const diagSuffix = formatDiagnosticSuffix(opts.diagnostics);
    return new WorkerError(
      timeoutMs !== undefined ? `TUI request timed out after ${timeoutMs}ms` : 'TUI request timed out',
      {
        code: 'TIMEOUT',
        upstreamStatus: 504,
        source: 'tui_timeout',
        stage: resolvedStage,
        category: 'timeout',
        accountImpact: 'none',
        rawError: diagSuffix ? `${rawBase} ${diagSuffix}` : rawBase,
        diagnostics: opts.diagnostics,
        engine: 'tui',
      },
    );
  }

  if (isExternalCancel || opts.error instanceof TuiPtyCancelledError) {
    return new WorkerError('TUI request cancelled', {
      code: 'CANCELLED',
      upstreamStatus: 499,
      source: 'tui_cancelled',
      stage: resolvedStage,
      category: 'cancelled',
      accountImpact: 'none',
      rawError: 'TUI_REQUEST_CANCELLED',
      diagnostics: opts.diagnostics,
      engine: 'tui',
    });
  }

  if (opts.error instanceof WorkerError) {
    if (!opts.diagnostics || opts.error.diagnostics) return opts.error;
    const cloned = new WorkerError(opts.error.message, {
      code: opts.error.code,
      upstreamStatus: opts.error.upstreamStatus,
      retryAfterMs: opts.error.retryAfterMs,
      rawError: opts.error.rawError,
      source: opts.error.source,
      stage: opts.error.stage,
      category: opts.error.category,
      accountImpact: opts.error.accountImpact,
      exitCode: opts.error.exitCode,
      signal: opts.error.signal,
      engine: opts.error.engine,
      diagnostics: opts.diagnostics,
    });
    cloned.timings = opts.error.timings;
    cloned.modelSelection = opts.error.modelSelection;
    return cloned;
  }

  if (opts.error instanceof WorkspaceTrustPromptError) {
    return new WorkerError('TUI workspace trust prompt detected; workspace is not trusted', {
      code: 'TRANSPORT_ERROR',
      upstreamStatus: 502,
      source: 'tui_trust_prompt',
      stage: opts.stage ?? 'boot',
      category: 'transport',
      accountImpact: 'none',
      rawError: sanitizeDiagnosticText(opts.error.snippet, 300),
      diagnostics: opts.diagnostics,
      engine: 'tui',
    });
  }

  if (opts.error instanceof LiveDbPollError) {
    return new WorkerError(sanitizeDiagnosticText(opts.error.message, 300) || 'TUI live DB unreadable (I/O error)', {
      code: 'TRANSPORT_ERROR',
      upstreamStatus: 502,
      source: 'tui_live_db_io',
      stage: resolvedStage,
      category: 'local_io',
      accountImpact: 'none',
      rawError: `LIVE_DB_IO_ERROR:${opts.error.code ?? 'UNKNOWN'}:${sanitizeDiagnosticText(opts.error.message, 250)}`,
      diagnostics: opts.diagnostics,
      engine: 'tui',
    });
  }

  if (opts.error instanceof CliLogIoError) {
    return new WorkerError(sanitizeDiagnosticText(opts.error.message, 300) || 'CLI log unreadable (I/O error)', {
      code: 'TRANSPORT_ERROR',
      upstreamStatus: 502,
      source: 'tui_transport',
      stage: resolvedStage,
      category: 'local_io',
      accountImpact: 'none',
      rawError: `CLI_LOG_IO_ERROR:${opts.error.code ?? 'UNKNOWN'}:${sanitizeDiagnosticText(opts.error.message, 250)}`,
      diagnostics: opts.diagnostics,
      engine: 'tui',
    });
  }

  if (opts.verifiedError) {
    const cleanMsg = sanitizeDiagnosticText(opts.verifiedError.message, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN);
    if (/model\s+\S+\s+is not recognized as a known model/i.test(cleanMsg)) {
      return new WorkerError(cleanMsg, {
        code: 'MODEL_SELECTION_FAILED',
        upstreamStatus: 502,
        source: opts.verifiedError.source,
        stage: resolvedStage,
        category: 'upstream_model',
        accountImpact: 'none',
        rawError: cleanMsg,
        diagnostics: opts.diagnostics,
        engine: 'tui',
      });
    }
    if (/content safety filters|blocked by (?:gemini's )?filters|safety filter/i.test(cleanMsg)) {
      return new WorkerError(cleanMsg, {
        code: 'CONTENT_FILTER',
        upstreamStatus: 400,
        source: opts.verifiedError.source,
        stage: resolvedStage,
        category: 'content_filter',
        accountImpact: 'none',
        rawError: cleanMsg,
        diagnostics: opts.diagnostics,
        engine: 'tui',
      });
    }
    const classified = classifyVerifiedUpstreamError(cleanMsg, opts.verifiedError.source);
    if (classified) {
      return new WorkerError(cleanMsg, {
        code: classified.code,
        upstreamStatus: classified.upstreamStatus,
        retryAfterMs: classified.retryAfterMs,
        source: opts.verifiedError.source,
        stage: resolvedStage,
        category: classified.category,
        accountImpact: classified.accountImpact,
        rawError: cleanMsg,
        diagnostics: opts.diagnostics,
        engine: 'tui',
      });
    }
    return new WorkerError(cleanMsg || 'TUI upstream transport error', {
      code: 'TRANSPORT_ERROR',
      upstreamStatus: 502,
      source: opts.verifiedError.source,
      stage: resolvedStage,
      category: 'upstream_transport',
      accountImpact: 'family_short',
      rawError: cleanMsg || undefined,
      diagnostics: opts.diagnostics,
      engine: 'tui',
    });
  }

  if (opts.error instanceof TuiPtyExitError || opts.exitCode != null || opts.signal != null) {
    const code = opts.error instanceof TuiPtyExitError ? opts.error.exitCode : (opts.exitCode ?? null);
    const sig = opts.error instanceof TuiPtyExitError ? opts.error.signal : (opts.signal ?? null);
    const diagParts = [
      `exitCode=${code ?? 'null'}`,
      `signal=${sig ?? 'none'}`,
      `stage=${resolvedStage}`,
    ];
    const diagSuffix = formatDiagnosticSuffix(opts.diagnostics);
    if (diagSuffix) diagParts.push(diagSuffix);
    const diag = diagParts.join(' ');
    return new WorkerError(
      `TUI process exited during ${resolvedStage} (code=${code ?? 'null'}, signal=${sig ?? 'none'})`,
      {
        code: 'TRANSPORT_ERROR',
        upstreamStatus: 502,
        source: 'tui_pty_exit',
        stage: resolvedStage,
        category: 'process_exit',
        accountImpact: 'none',
        exitCode: code,
        signal: sig,
        rawError: diag,
        diagnostics: opts.diagnostics,
        engine: 'tui',
      },
    );
  }

  if (opts.empty) {
    return new WorkerError('Empty or thought-only TUI response', {
      code: 'SOFT_ERROR',
      source: 'tui_empty_response',
      stage: opts.stage ?? 'wait_final',
      category: 'empty_response',
      accountImpact: 'none',
      rawError: 'EMPTY_OR_THOUGHT_ONLY_RESPONSE',
      diagnostics: opts.diagnostics,
      engine: 'tui',
    });
  }

  const msg = opts.error instanceof Error ? opts.error.message : String(opts.error ?? 'TUI request failed');
  const sanitized = sanitizeDiagnosticText(msg, 300);
  const diagSuffix = formatDiagnosticSuffix(opts.diagnostics);
  return new WorkerError(sanitized || 'TUI request failed', {
    code: 'TRANSPORT_ERROR',
    upstreamStatus: 502,
    source: 'tui_transport',
    stage: resolvedStage,
    category: 'transport',
    accountImpact: 'none',
    rawError: [sanitized, diagSuffix].filter(Boolean).join(' ') || undefined,
    diagnostics: opts.diagnostics,
    engine: 'tui',
  });
}


const MEDIA_EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/tif': 'tiff', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/mov': 'mov', 'video/webm': 'webm', 'video/x-msvideo': 'avi', 'video/msvideo': 'avi', 'video/avi': 'avi',
  'application/pdf': 'pdf', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/flac': 'flac',
};
export async function prepareTurnAttachments(opts: { messages: readonly TuiNormalizedMessage[]; workspace: string; model: string; allowAttachmentRead: boolean; overflowText?: string; preferReadFileForMedia?: boolean }): Promise<{ mediaPaths: string[]; allowedReadFiles: string[]; promptSuffix: string }> {
  const invalid = (reason: string): never => { throw new WorkerError(reason, { code: 'SOFT_ERROR', upstreamStatus: 400 }); };
  const gemini = /(?:^|[\/._-])gemini(?:[\/._-]|$)/i.test(opts.model);
  const preferReadFile = opts.preferReadFileForMedia ?? (process.platform === 'win32');
  const prepared: Array<{ bytes: Buffer; ext: string; read: boolean }> = [];
  for (const message of opts.messages) for (const attachment of message.attachments ?? []) {
    const item = attachment as Pick<GeminiPart, 'inlineData'> & { fileData?: unknown };
    if ('fileData' in item) invalid('fileData attachments are not supported');
    if (!item.inlineData) continue;
    const { mimeType, data } = item.inlineData;
    if (typeof mimeType !== 'string' || typeof data !== 'string') invalid('Invalid inlineData');
    const mime = mimeType.toLowerCase().split(';')[0]!.trim();
    const image = mime.startsWith('image/') && !!MEDIA_EXTENSIONS[mime];
    const video = mime.startsWith('video/') && !!MEDIA_EXTENSIONS[mime];
    const readOnlyAttachment = mime === 'application/pdf' || mime.startsWith('audio/');
    if (!image && !video && !readOnlyAttachment) invalid('Unsupported attachment MIME type: ' + mime);
    if ((video || readOnlyAttachment) && !gemini) invalid('This attachment requires a Gemini model');
    const read = readOnlyAttachment || (preferReadFile && (image || video));
    if (read && !opts.allowAttachmentRead) invalid('Attachment reading is disabled');
    const encoded = data.replace(/\s/g, '');
    const max = (image ? 10 : 50) * 1024 * 1024;
    if (encoded.length > Math.ceil(max / 3) * 4) invalid('Attachment exceeds size limit');
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) invalid('Invalid base64 attachment');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > max) invalid('Attachment exceeds size limit');
    prepared.push({ bytes, ext: MEDIA_EXTENSIONS[mime] ?? 'bin', read });
  }
  if (opts.overflowText !== undefined) {
    if (!opts.allowAttachmentRead) invalid('Attachment reading is disabled');
    prepared.push({ bytes: Buffer.from(opts.overflowText, 'utf8'), ext: 'txt', read: true });
  }
  const mediaPaths: string[] = []; const allowedReadFiles: string[] = [];
  if (prepared.length) await mkdir(join(opts.workspace, 'attachments'), { recursive: true });
  const seenMedia = new Set<string>();
  for (const item of prepared) {
    const digest = createHash('sha256').update(item.bytes).digest('hex');
    // Match the budgeter's identity within each image/video slot namespace.
    const kind = /^(mp4|mov|webm|avi)$/.test(item.ext) ? 'video' : 'image';
    if (!item.read) {
      const key = kind + ':' + digest;
      if (seenMedia.has(key)) continue;
      seenMedia.add(key);
    }
    const filename = digest + '.' + item.ext;
    const file = resolve(opts.workspace, 'attachments', filename);
    await writeFile(file, item.bytes, { mode: 0o600 });
    const list = item.read ? allowedReadFiles : mediaPaths;
    if (!list.includes(file)) list.push(file);
  }
  return { mediaPaths, allowedReadFiles, promptSuffix: allowedReadFiles.map(file => '\n[Read the attached file via read_file before answering: ' + file + ']').join('') };
}


const IDLE_MS = 5_000;
const BOOT_MS = 60_000;
const PARK_MS = 3_600_000;
const TURN_MS = 300_000;

export type TuiSpareMissReason =
  | 'no_entry'
  | 'account_mismatch'
  | 'start_failed'
  | 'not_alive'
  | 'expired'
  | 'aborted'
  | 'side_channel'
  | 'history_changed';

export interface TuiLaunchTimings {
  spawnMs?: number;
  ptyReadyMs?: number;
  experimentsMs?: number;
  toolsListMs?: number;
}

export interface TuiTurnTimings extends TuiLaunchTimings {
  pasteSubmitMs?: number;
  firstTokenMs?: number;
  spareMissReason?: TuiSpareMissReason;
}

const roundMs = (ms: number): number => Math.max(0, Math.round(ms));

function resolveTuiStillMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGY_TUI_STILL_MS?.trim();
  if (!raw) return 10_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10_000;
}

export interface TuiWarmRequest {
  account: AccountRecord; model: string; agyBin: string; fingerprint: string; toolsHash: string;
  tools?: SanitizedToolDefinition[]; conversationId?: string; proxyUrl?: string;
  priority?: number; lastUsedAt?: number; isSideChannel?: boolean; minimalMode?: boolean;
  parkTimeoutMs?: number;
}

export interface TuiLaunchDependencies {
  launchPty?: (options: TuiPtyOptions) => TuiPtyProcess;
  probeCapabilities?: typeof probeAgyCapabilities;
  waitForExperiments?: typeof waitForExperimentsReady;
}
const TUI_BATCH_QUIET_WINDOW_MS = 50;
const TUI_BATCH_MAX_WAIT_MS = 700;
const TUI_BATCH_POLL_MS = 50;

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonicalJsonValue(v)]),
    );
  }
  return value;
}

function normalizeBatchToolKey(name: string, args: Record<string, unknown> | undefined): string {
  const { toolSummary: _ignored, ...rest } = args ?? {};
  const cleanName = name.replace(/^mcp_agy8048_/u, '');
  return JSON.stringify([cleanName, canonicalJsonValue(rest)]);
}

function readTranscriptToolBatch(
  homeDir: string,
  convId: string | undefined,
  afterStep: number,
): { step: number; keys: string[] } | null {
  if (!convId || !CONVERSATION_ID_RE.test(convId)) return null;
  let lines: string[];
  try {
    lines = readFileSync(transcriptPath(homeDir, convId), 'utf8').trimEnd().split(/\r?\n/u);
  } catch {
    return null;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(lines[i]!) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row?.type !== 'PLANNER_RESPONSE') continue;
    const stepIndex = row.step_index;
    const toolCalls = row.tool_calls;
    if (
      row.status !== 'DONE' ||
      typeof stepIndex !== 'number' ||
      !Number.isInteger(stepIndex) ||
      stepIndex <= afterStep ||
      !Array.isArray(toolCalls) ||
      toolCalls.length === 0
    ) {
      return null;
    }
    const keys = toolCalls.map((call) => {
      const c = call as { name?: unknown; args?: unknown };
      const name = typeof c?.name === 'string' ? c.name : '';
      const args = c?.args && typeof c.args === 'object' && !Array.isArray(c.args)
        ? (c.args as Record<string, unknown>)
        : undefined;
      return normalizeBatchToolKey(name, args);
    });
    return { step: stepIndex, keys };
  }
  return null;
}

function queuedCallsMatchExpectedBatch(
  queuedCalls: readonly ExposedToolCall[],
  expectedKeys: readonly string[],
): { allQueuedRecognized: boolean; complete: boolean } {
  const remaining = [...expectedKeys];
  for (const call of queuedCalls) {
    const keyByOrig = normalizeBatchToolKey(call.name, call.args);
    const keyByMcp = normalizeBatchToolKey(call.mcpName, call.args);
    let idx = remaining.indexOf(keyByOrig);
    if (idx < 0 && keyByMcp !== keyByOrig) idx = remaining.indexOf(keyByMcp);
    if (idx < 0) return { allQueuedRecognized: false, complete: false };
    remaining.splice(idx, 1);
  }
  return { allQueuedRecognized: true, complete: remaining.length === 0 };
}

interface TuiSession {
  pty: TuiPtyProcess; home: IsolatedHomeHandle; workspace: string;
  broker?: SessionToolBroker; reg?: RegisteredSession; mcpUrlFile?: string;
  privateLogFile?: string;
  timings?: TuiLaunchTimings;
  bindMailbox(mailbox: BatchMailbox): void;
  bindConvIdResolver?(getConvId: () => string | undefined, stepBaseline?: number): void;
  dispose(): Promise<void>;
}
export interface TuiSpare extends TuiSession {
  key: string; accountId: string; agyBin: string; model: string; proxyUrl?: string; createdAt: number;
}

class BatchMailbox {
  private queue: ExposedToolCall[][] = [];
  private wake?: () => void;
  push(calls: ExposedToolCall[]): void { this.queue.push(calls); this.wake?.(); }
  get hasPending(): boolean { return this.queue.length > 0; }
  takeNow(): ExposedToolCall[] | undefined { return this.queue.shift(); }
  wait(signal: AbortSignal): Promise<ExposedToolCall[]> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { this.wake = undefined; signal.removeEventListener('abort', abort); };
      const abort = () => { cleanup(); reject(signal.reason ?? new Error('Aborted')); };
      const check = () => { const batch = this.takeNow(); if (batch) { cleanup(); resolve(batch); } };
      this.wake = check;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort(); else check();
    });
  }
}

export interface TuiTurnResources {
  pty: TuiPtyProcess; watcher: LiveDbWatcher; home: IsolatedHomeHandle; workspace: string;
  broker?: SessionToolBroker; reg?: RegisteredSession; mcpUrlFile?: string; toolsHash: string;
  mailbox: BatchMailbox; allowedReadFiles: string[]; conversationId?: string;
  promptAnchor: string; minTranscriptLine: number;
  privateLogFile?: string;
  logOffsetBeforeTurn: number | undefined;
  logBaselineError?: unknown;
  submitRevision: number;
  warningSnippetBeforeTurn?: string | null;
  sawBusy: boolean;
  submitAtMs?: number;
  firstEventAtMs?: number;
  idleTriggeredAtMs?: number;
  warmRequest?: TuiWarmRequest; resumeSupported?: boolean; releaseConversation?: () => void;
  dispose(): Promise<void>;
}

function fixedWorkspaceFor(dataRoot: string, id: string): string {
  if (!CONVERSATION_ID_RE.test(id) || (process.platform === 'win32'
    && (id.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)))) throw new Error('Invalid conversation id');
  return join(dataRoot, 'tui-conv-workspaces', id);
}

type SessionOptions = TuiWarmRequest & TuiLaunchDependencies & {
  dataRoot: string; timeoutMs: number; signal: AbortSignal; allowedReadFiles?: string[];
  mcpServer?: LoopbackMcpServer | null; tryAcquireWorkerSpawn?: (id: string) => boolean;
  capabilities: AgyCapabilities; workspace: string; beforeLaunch?: (home: IsolatedHomeHandle) => void;
  onStartupDisposal?: (disposal: Promise<void>) => void;
  timingsSink?: TuiLaunchTimings;
};
function removeRandomWorkspace(workspace: string): Promise<void> {
  return rm(workspace, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
}
async function launchTuiSession(opts: SessionOptions): Promise<TuiSession> {
  const { workspace, account, signal } = opts;
  const tools = opts.tools ?? [];
  const hasTools = tools.length > 0;
  let home: IsolatedHomeHandle | undefined;
  let pty: TuiPtyProcess | undefined;
  let reg: RegisteredSession | undefined;
  let broker: SessionToolBroker | undefined;
  let mcpUrlFile: string | undefined;
  let privateLogFile: string | undefined;
  let initialOffset: number | undefined;
  let forward = new BatchMailbox();
  let getTurnConvId: () => string | undefined = () => opts.conversationId;
  let lastBatchStep = -1;
  let spawnMs: number | undefined;
  let ptyReadyMs: number | undefined;
  let experimentsMs: number | undefined;
  let toolsListMs: number | undefined;
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= (async () => {
    try { reg?.unregister(); } catch { /* Always continue to PTY/home cleanup. */ }
    try { await pty?.dispose(); } finally {
      try { home?.cleanup(); } finally {
        if (!opts.conversationId || opts.isSideChannel) await removeRandomWorkspace(workspace);
        else await Promise.all([mcpUrlFile, privateLogFile].map(file => file ? rm(file, { force: true }).catch(() => {}) : undefined));
      }
    }
  })();
  try {
    const launchStartMs = performance.now();
    signal.throwIfAborted();
    let listed: Promise<void> | undefined;
    if (hasTools) {
      if (!opts.mcpServer) throw new WorkerError('TUI MCP server unavailable', { code: 'TRANSPORT_ERROR' });
      let resolveList!: () => void;
      listed = new Promise<void>(resolve => { resolveList = resolve; });
      broker = new SessionToolBroker({
        tools, onBatchReady: calls => forward.push(calls), onToolsList: resolveList,
        toolCallTimeoutMs: 0, toolCallDeadlineMs: Math.max(86_400_000, opts.timeoutMs + 60_000),
        homeDir: account.homeDir,
        batchStrategy: {
          quietWindowMs: TUI_BATCH_QUIET_WINDOW_MS,
          maxWaitMs: TUI_BATCH_MAX_WAIT_MS,
          pollIntervalMs: TUI_BATCH_POLL_MS,
          shouldFlush: ({ queuedCalls, elapsedMs, idleMs }: BatchFlushContext): BatchFlushDecision => {
            const convId = getTurnConvId();
            const transcriptBatch = home ? readTranscriptToolBatch(home.homeDir, convId, lastBatchStep) : null;
            if (transcriptBatch) {
              const match = queuedCallsMatchExpectedBatch(queuedCalls, transcriptBatch.keys);
              if (match.complete) {
                lastBatchStep = transcriptBatch.step;
                return 'flush';
              }
              if (match.allQueuedRecognized && elapsedMs < TUI_BATCH_MAX_WAIT_MS) {
                return { action: 'wait', delayMs: TUI_BATCH_POLL_MS };
              }
            }
            if (idleMs >= TUI_BATCH_QUIET_WINDOW_MS) return 'flush';
            return { action: 'wait', delayMs: Math.max(1, TUI_BATCH_QUIET_WINDOW_MS - idleMs) };
          },
        },
      });
      reg = opts.mcpServer.registerSession(broker);
      mcpUrlFile = join(workspace, '.agy-mcp-url');
      await writeFile(mcpUrlFile, reg.url, { mode: 0o600 });
    } else if (opts.conversationId) {
      // A previous launch in this fixed workspace may have had tools.
      await rm(join(workspace, '.agy-mcp-url'), { force: true });
    }
    const mcpConfigJson = mcpUrlFile ? buildTuiMcpConfigJson({
      bunExe: process.execPath, bridgeScriptPath: fileURLToPath(new URL('./stdio-mcp-bridge.ts', import.meta.url)), mcpUrlFile, tools,
      parkTimeoutMs: opts.parkTimeoutMs ?? PARK_MS,
    }) : undefined;
    if (hasTools) {
      // Stage 1 links existing directories into the isolated home. Create
      // the shared stores before the first tool-enabled turn can open them.
      const cli = join(account.homeDir, '.gemini', 'antigravity-cli');
      await Promise.all(['brain', 'conversations'].map(name => mkdir(join(cli, name), { recursive: true })));
    }
    const useMinimalAgent = Boolean(opts.minimalMode) && opts.capabilities.supportsAgent !== false;
    home = prepareIsolatedHome({ accountHomeDir: account.homeDir, isolateHome: hasTools, mcpConfigJson,
      privateConversations: opts.isSideChannel, seedConversationId: opts.isSideChannel ? opts.conversationId : undefined,
      minimalAgentContent: useMinimalAgent ? buildTuiMinimalAgentContent() : undefined });
    const gate = prepareWorkspaceControlFiles({ workspaceDir: workspace, accountHomeDir: account.homeDir, hasTools, allowedReadFiles: opts.allowedReadFiles });
    if (opts.capabilities.supportsLogFile) privateLogFile = join(workspace, '.agy-tui-' + randomUUID() + '.log');
    const logFile = privateLogFile ?? join(home.homeDir, '.gemini', 'antigravity-cli', 'cli.log');
    const args = buildTuiLaunchArgs({ workspace, model: opts.model, hasTools, conversationId: opts.conversationId,
      capabilities: opts.capabilities, logFile: privateLogFile, agentName: useMinimalAgent ? TUI_MINIMAL_AGENT_NAME : undefined });
    const env = buildTuiEnv({ homeDir: home.homeDir, proxyUrl: opts.proxyUrl, agyPath: opts.agyBin, dataRoot: opts.dataRoot,
      extraEnv: { ...gate.hookEnv, AGY_TUI_ALLOW_MCP: hasTools ? '1' : '0' } });
    signal.throwIfAborted();
    if (opts.tryAcquireWorkerSpawn && !opts.tryAcquireWorkerSpawn(account.id)) {
      throw new WorkerError('TUI worker spawn rate limit exceeded', {
        code: 'SOFT_ERROR',
        upstreamStatus: 429,
        source: 'tui_local_limit',
        stage: 'spawn',
        category: 'local_rate_limit',
        accountImpact: 'none',
        rawError: 'TUI_WORKER_SPAWN_RATE_LIMIT',
        engine: 'tui',
      });
    }
    opts.beforeLaunch?.(home);
    // ENOENT means that all future bytes are new; any other stat failure
    // means we cannot safely distinguish the pre-existing log from a new one.
    initialOffset = privateLogFile ? 0 : await stat(logFile).then(file => file.size,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? 0 : undefined);
    signal.throwIfAborted();
    const launch = { agyBin: opts.agyBin, args, cwd: workspace, env };
    pty = opts.launchPty ? opts.launchPty(launch) : new TuiPtyProcess(launch);
    spawnMs = roundMs(performance.now() - launchStartMs);
    if (opts.timingsSink) opts.timingsSink.spawnMs = spawnMs;
    void pty.exited.catch(() => {});
    const readyStartMs = performance.now();
    try {
      await pty.waitForReady(opts.timeoutMs, signal);
    } finally {
      ptyReadyMs = roundMs(performance.now() - readyStartMs);
      if (opts.timingsSink) opts.timingsSink.ptyReadyMs = ptyReadyMs;
    }
    const startup = new AbortController();
    const stopStartup = () => startup.abort(signal.reason);
    signal.addEventListener('abort', stopStartup, { once: true });
    if (signal.aborted) stopStartup();
    try {
      await Promise.race([
        Promise.all([
          initialOffset === undefined ? undefined : (() => {
            const expStartMs = performance.now();
            return (opts.waitForExperiments ?? waitForExperimentsReady)({
              logFile, initialOffset, timeoutMs: resolveExperimentsTimeoutMs(), signal: startup.signal, exited: pty.exited,
            }).finally(() => {
              experimentsMs = roundMs(performance.now() - expStartMs);
              if (opts.timingsSink) opts.timingsSink.experimentsMs = experimentsMs;
            });
          })(),
          listed ? (() => {
            const toolsStartMs = performance.now();
            return waitForToolsList(listed, startup.signal, pty.exited, pty).finally(() => {
              toolsListMs = roundMs(performance.now() - toolsStartMs);
              if (opts.timingsSink) opts.timingsSink.toolsListMs = toolsListMs;
            });
          })() : undefined,
        ]),
        // An injected PTY may not monitor trust events. In that case only
        // the experiments/tools readiness branch can complete startup.
        pty.waitForWorkspaceTrust?.(startup.signal) ?? new Promise<never>((_, reject) => {
          const abort = () => reject(startup.signal.reason);
          if (startup.signal.aborted) abort();
          else startup.signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
    } finally {
      signal.removeEventListener('abort', stopStartup);
      stopStartup();
    }
    const trust = pty.screen.detectWorkspaceTrustPrompt?.();
    if (trust) throw new WorkspaceTrustPromptError(trust);
    signal.throwIfAborted();
    if (!pty.isAlive) throw new TuiPtyExitError('boot', pty.exitCode ?? null, pty.exitSignal ?? null, pty.exitError);
    const timings: TuiLaunchTimings = {
      ...(spawnMs !== undefined ? { spawnMs } : {}),
      ...(ptyReadyMs !== undefined ? { ptyReadyMs } : {}),
      ...(experimentsMs !== undefined ? { experimentsMs } : {}),
      ...(toolsListMs !== undefined ? { toolsListMs } : {}),
    };
    return { pty, home, workspace, broker, reg, mcpUrlFile, privateLogFile, timings, dispose,
      bindMailbox(mailbox) {
        for (let calls = forward.takeNow(); calls; calls = forward.takeNow()) mailbox.push(calls);
        forward = mailbox;
      },
      bindConvIdResolver(resolver, stepBaseline) {
        getTurnConvId = resolver;
        if (typeof stepBaseline === 'number' && stepBaseline > lastBatchStep) {
          lastBatchStep = stepBaseline;
        }
      },
    };
  } catch (error) {
    const launchTimings: TuiLaunchTimings = {
      ...(spawnMs !== undefined ? { spawnMs } : {}),
      ...(ptyReadyMs !== undefined ? { ptyReadyMs } : {}),
      ...(experimentsMs !== undefined ? { experimentsMs } : {}),
      ...(toolsListMs !== undefined ? { toolsListMs } : {}),
    };
    if (error instanceof WorkspaceTrustPromptError) {
      try { pty?.sendKeys?.('\x1b'); } catch {} // It may have exited while the modal was being detected.
      const disposal = dispose().catch(() => {});
      if (opts.onStartupDisposal) opts.onStartupDisposal(disposal); else await disposal;
      const err = new WorkerError(error.message, {
        code: 'TRANSPORT_ERROR',
        upstreamStatus: 502,
        source: 'tui_trust_prompt',
        stage: 'boot',
        category: 'transport',
        accountImpact: 'none',
        rawError: sanitizeDiagnosticText(error.snippet, 300),
        engine: 'tui',
      });
      err.timings = launchTimings as WorkerTimings;
      throw err;
    }
    let mappedError: WorkerError | undefined;
    if (!(error instanceof WorkerError) && !signal.aborted) {
      let verifiedError: VerifiedTuiError | null = null;
      if (privateLogFile) {
        try {
          const logErrs = readCliLogErrorsSince(privateLogFile, initialOffset ?? 0);
          if (logErrs.length) {
            verifiedError = { source: 'tui_cli_log', message: logErrs[logErrs.length - 1]! };
          }
        } catch (logReadErr) {
          console.warn('[tui] Failed to read private CLI log during boot failure:', logReadErr);
        }
      }
      if (!verifiedError) {
        const warn = pty?.screen.extractActionableWarningSnippet?.();
        if (warn) {
          verifiedError = { source: 'tui_warning_modal', message: warn };
        }
      }
      const hasPtyExitOrTimeout =
        error instanceof TuiPtyExitError ||
        error instanceof TuiPtyTimeoutError ||
        (pty !== undefined && (!pty.isAlive || pty.exitCode != null || pty.exitSignal != null));
      if (verifiedError || hasPtyExitOrTimeout) {
        mappedError = mapTuiFailureToWorkerError({
          error,
          verifiedError,
          stage: 'boot',
          exitCode: pty?.exitCode,
          signal: pty?.exitSignal,
        });
      }
    }
    await dispose().catch(() => {});
    if (mappedError) {
      mappedError.timings = launchTimings as WorkerTimings;
      throw mappedError;
    }
    if (error instanceof WorkerError && !error.timings) {
      error.timings = launchTimings as WorkerTimings;
    }
    throw error;
  }
}

async function createWorkspace(dataRoot: string, conversationId: string | undefined, prefix: string): Promise<string> {
  if (conversationId) {
    const workspace = fixedWorkspaceFor(dataRoot, conversationId);
    await mkdir(workspace, { recursive: true });
    return workspace;
  }
  await mkdir(dataRoot, { recursive: true });
  return mkdtemp(join(dataRoot, prefix));
}

export async function createTuiSpare(opts: TuiWarmRequest & TuiLaunchDependencies & {
  dataRoot: string; key: string; timeoutMs: number; signal?: AbortSignal; mcpServer?: LoopbackMcpServer | null;
  tryAcquireWorkerSpawn?: (id: string) => boolean;
}): Promise<TuiSpare> {
  const signal = opts.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const capabilities = (opts.probeCapabilities ?? probeAgyCapabilities)(opts.agyBin, opts.fingerprint);
  if (opts.conversationId && !capabilities.supportsConversation) throw new Error('AGY does not support conversation resume');
  const workspace = await createWorkspace(opts.dataRoot, opts.isSideChannel ? undefined : opts.conversationId, 'tui-spare-');
  const session = await launchTuiSession({ ...opts, signal, capabilities, workspace });
  return { ...session, key: opts.key, accountId: opts.account.id, agyBin: opts.agyBin, model: opts.model, proxyUrl: opts.proxyUrl, createdAt: Date.now() };
}

type TuiWorkerOptions = TuiLaunchDependencies & {
  account: AccountRecord; getConfig: () => GatewayConfig; dataRoot: string; conversationStore: TuiConversationStore;
  mcpServer?: LoopbackMcpServer | null; parkedTurns?: ParkedTurnManager; pendingQuestions?: PendingQuestionManager;
  stateless?: boolean; askQuestionDebounceMs?: number;
  takeSpare?: (
    request: TuiWarmRequest,
    signal: AbortSignal,
    onMiss?: (reason: 'no_entry' | 'account_mismatch' | 'start_failed' | 'not_alive' | 'expired' | 'aborted') => void,
  ) => Promise<TuiSpare | undefined>;
  warmSpare?: (request: TuiWarmRequest) => void;
  tryAcquireWorkerSpawn?: (id: string) => boolean;
  trackLeaving?: (task: Promise<void>, conversationId?: string) => Promise<void>;
  waitForConversationBarrier?: (conversationId: string) => Promise<void>;
  dropIncompatibleSpares?: (request: TuiWarmRequest) => Promise<void>;
  leaseConversation?: (conversationId: string) => () => void;
  forgetWhenUnprotected?: (conversationId: string) => void;
  ensureBinary?: typeof ensureOfficialTuiBinary;
  createWatcher?: (options: LiveDbWatcherOptions) => LiveDbWatcher;
};

export class TuiSessionWorker implements WorkerHandle {
  public readonly engine = 'tui' as const;
  readonly id = randomUUID();
  readonly accountId: string;
  private abort?: AbortController;
  private pending?: Promise<unknown>;
  private closed = false;
  private parked = false;
  constructor(private readonly opts: TuiWorkerOptions) { this.accountId = opts.account.id; }
  isParked(): boolean { return this.parked; }
  async generate(params: WorkerGenerateParams) {
    if (this.pending || this.closed || this.parked) throw new WorkerError('TUI worker is unavailable', { code: 'TRANSPORT_ERROR' });
    const run = this.execute(params);
    this.pending = run;
    try { return await run; } finally { this.pending = undefined; }
  }

  private leave(task: Promise<void>, conversationId?: string): Promise<void> {
    return this.opts.trackLeaving?.(task, conversationId) ?? task.catch(() => {});
  }

  private finishResources(r: TuiTurnResources, keep: boolean): Promise<void> {
    const id = r.conversationId ?? r.watcher.convId;
    const ready = this.leave(r.dispose(), id);
    r.releaseConversation?.();
    if (!keep && id && !r.warmRequest?.isSideChannel) this.forget(id, ready);
    return ready;
  }

  private forget(id: string, ready: Promise<void>): void {
    if (this.opts.forgetWhenUnprotected) {
      // The pool records intent immediately; the exit barrier holds the artifacts.
      this.opts.forgetWhenUnprotected(id);
    } else {
      void ready.then(() => {
        if (!this.opts.conversationStore.getKeptConversationIds(this.accountId).includes(id)) {
          forgetConversation(this.opts.account.homeDir, id, join(this.opts.dataRoot, 'tui-conv-workspaces'));
        }
      }).catch(() => {});
    }
  }

  private async execute(params: WorkerGenerateParams) {
    const { account, dataRoot, conversationStore, parkedTurns, pendingQuestions } = this.opts;
    const config = this.opts.getConfig();
    const minimalMode = resolveTuiMinimalMode(config);
    const model = params.model.trim().replace(/^models\//, '');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model)) throw new WorkerError('Invalid model name', { code: 'MODEL_SELECTION_FAILED', upstreamStatus: 400 });
    const messages = normalizeGeminiRequestToMessages(params.request);
    const declarations = extractGeminiFunctionDeclarations(params.request);
    const toolBudget = 20_000;
    const { tools, estimatedTokens, overflow } = budgetToolsWithReport(declarations, toolBudget);
    if (overflow) console.warn(`[tui] MCP tool schemas exceed token budget: ${estimatedTokens} estimated / ${toolBudget} budget`);
    if (declarations.length && !tools.length) throw new WorkerError('No valid tool declarations', { code: 'SOFT_ERROR', upstreamStatus: 400 });
    const toolsHash = tools.length ? createHash('sha256').update(JSON.stringify(canonicalJsonValue(tools))).digest('hex') : '';
    const continuation = extractToolContinuation(params.request.contents);
    const responses = continuation?.responses ?? [];
    const controller = new AbortController();
    const signal = controller.signal;
    this.abort = controller;
    const onAbort = () => controller.abort(params.signal?.reason);
    params.signal?.addEventListener('abort', onAbort, { once: true });
    if (params.signal?.aborted || this.closed) onAbort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const segmentTimeoutMs = config.tuiTurnTimeoutMs || TURN_MS;
    // Each generate/claim gets a fresh segment clock; there is no clock while parked.
    let activeStage: ErrorStage = 'boot';
    const startSegment = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new TuiPtyTimeoutError(errorStageToPtyStage(activeStage), segmentTimeoutMs));
      }, segmentTimeoutMs);
    };
    let resources: TuiTurnResources | undefined;
    let detached = false;
    let matched: TuiConversationMatch | null = null;
    let releaseMatch: (() => void) | undefined;
    let claimed = false;
    let sideChannel = isSideChannelRequest(messages, undefined, { stateless: this.opts.stateless });
    let interaction: TuiInteraction | undefined;
    const interactionOpts: TuiInteractionOptions = { askQuestionDebounceMs: this.opts.askQuestionDebounceMs };
    let firstEventAtMs: number | undefined;
    let firstTokenAtMs: number | undefined;
    let launchTimings: TuiLaunchTimings = {};
    let pasteSubmitMs: number | undefined;
    let spareMissReason: TuiSpareMissReason | undefined;
    const parts: GeminiPart[] = [];
    const offeredToolNames = new Set(tools.map(t => t.originalName));
    let streamedAnswerText = '';
    let publishedAnswerText = '';
    const publishPart = (part: GeminiPart) => {
      if (
        firstTokenAtMs === undefined &&
        !part.thought &&
        !part.functionCall &&
        typeof part.text === 'string' &&
        part.text.length > 0
      ) {
        firstTokenAtMs = Date.now();
      }
      params.onChunk?.({ candidates: [{ index: 0, content: { role: 'model', parts: [part] } }] });
    };
    const flushStreamedAnswer = (whole = false) => {
      const target = whole || !offeredToolNames.size
        ? streamedAnswerText
        : streamedAnswerText.slice(0, heldFromTrailingToolCalls(streamedAnswerText));
      if (target.length <= publishedAnswerText.length || !target.startsWith(publishedAnswerText)) return;
      const delta = target.slice(publishedAnswerText.length);
      publishedAnswerText = target;
      if (delta) publishPart({ text: delta });
    };
    const emitPart = (part: GeminiPart) => {
      if (firstEventAtMs === undefined) firstEventAtMs = Date.now();
      if (resources && resources.firstEventAtMs === undefined) resources.firstEventAtMs = firstEventAtMs;
      parts.push(part);
      if (!part.thought && typeof part.text === 'string' && !part.functionCall && offeredToolNames.size > 0) {
        streamedAnswerText += part.text;
        flushStreamedAnswer(false);
        return;
      }
      publishPart(part);
    };
    const buildDiagnostics = (r?: TuiTurnResources) => {
      const submitAt = r?.submitAtMs;
      const firstAt = r?.firstEventAtMs ?? firstEventAtMs;
      const idleAt = r?.idleTriggeredAtMs;
      return {
        ...(r ? { sawBusy: r.sawBusy } : {}),
        ...(submitAt !== undefined && firstAt !== undefined ? { firstEventMs: Math.max(0, firstAt - submitAt) } : {}),
        ...(submitAt !== undefined && idleAt !== undefined ? { idleTriggeredMs: Math.max(0, idleAt - submitAt) } : {}),
      };
    };
    const buildTimings = (): TuiTurnTimings => {
      const submitAt = resources?.submitAtMs;
      const firstTokenMs = submitAt !== undefined && firstTokenAtMs !== undefined
        ? Math.max(0, firstTokenAtMs - submitAt)
        : undefined;
      return {
        ...(launchTimings.spawnMs !== undefined ? { spawnMs: launchTimings.spawnMs } : {}),
        ...(launchTimings.ptyReadyMs !== undefined ? { ptyReadyMs: launchTimings.ptyReadyMs } : {}),
        ...(launchTimings.experimentsMs !== undefined ? { experimentsMs: launchTimings.experimentsMs } : {}),
        ...(launchTimings.toolsListMs !== undefined ? { toolsListMs: launchTimings.toolsListMs } : {}),
        ...(pasteSubmitMs !== undefined ? { pasteSubmitMs } : {}),
        ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
        ...(spareMissReason !== undefined ? { spareMissReason } : {}),
      };
    };
    const hasAnswer = () => parts.some(part => !part.thought && typeof part.text === 'string' && part.text.trim().length > 0);
    const hasFinalOutput = (items: readonly GeminiPart[]) =>
      items.some(part => !!part.functionCall || (!part.thought && typeof part.text === 'string' && part.text.trim().length > 0));
    const bootMs = BOOT_MS;

    try {
      signal.throwIfAborted();
      const preToolUse = responses.length ? extractPreToolUseHistory(messages) : null;
      const pendingCalls = responses.length ? extractPendingToolCalls(messages) : undefined;
      const claim = responses.length && parkedTurns ? parkedTurns.claimMatching({
        accountId: account.id,
        model,
        responses,
        historyFingerprint: preToolUse === null ? null : computeChatKey(preToolUse),
        toolsHash,
        messages: preToolUse,
        pendingCalls,
      }) : null;
      const pending = !responses.length ? pendingQuestions?.claimMatching({ accountId: account.id, model, messages }) : undefined;
      if (claim?.status === 'matched') {
        activeStage = 'tool_resume';
        claimed = true;
        resources = claim.turn.resources;
        sideChannel ||= !!resources.warmRequest?.isSideChannel;
        if (!resources.pty.isAlive) {
          throw new WorkerError('Parked TUI process exited', {
            code: 'TRANSPORT_ERROR',
            upstreamStatus: 502,
            source: 'tui_pty_exit',
            stage: 'tool_resume',
            category: 'process_exit',
            accountImpact: 'none',
            exitCode: resources.pty.exitCode ?? null,
            signal: resources.pty.exitSignal ?? null,
            engine: 'tui',
          });
        }
        if (!resources.broker) throw new WorkerError('Parked MCP broker missing', { code: 'TRANSPORT_ERROR', stage: 'tool_resume', category: 'transport', accountImpact: 'none', engine: 'tui' });
        const attachments = await prepareTurnAttachments({ messages: normalizeGeminiRequestToMessages({ contents: continuation?.tailContents ?? [] }), workspace: resources.workspace, model, allowAttachmentRead: config.tuiAllowAttachmentRead });
        if (attachments.mediaPaths.length) throw new WorkerError('New image/video attachments are not supported during a pending tool call', { code: 'SOFT_ERROR', upstreamStatus: 400, engine: 'tui' });
        resources.allowedReadFiles = [...new Set([...resources.allowedReadFiles, ...attachments.allowedReadFiles])];
        updateWorkspaceAllowedFiles(resources.workspace, resources.allowedReadFiles);
        const logBaseline = captureLogOffset(resources.privateLogFile);
        resources.logOffsetBeforeTurn = logBaseline.offset;
        resources.logBaselineError = logBaseline.error;
        resources.submitRevision = resources.pty.screen.revision;
        resources.warningSnippetBeforeTurn = resources.pty.screen.extractActionableWarningSnippet?.() ?? null;
        resources.sawBusy = false;
        resources.submitAtMs = Date.now();
        resources.firstEventAtMs = undefined;
        resources.idleTriggeredAtMs = undefined;
        resources.watcher.setOnPart(emitPart);
        resources.watcher.start();
        let payloads = [...claim.matchedPayloads];
        if (continuation?.trailingNotes.length && payloads.length > 0) {
          const lastMatchedIdx = payloads.length - 1;
          payloads[lastMatchedIdx] = appendTrailingNotesToPayload(payloads[lastMatchedIdx]!, continuation.trailingNotes);
        }
        payloads = payloads.map((item, index) => index === 0 ? withAttachmentInstructions(item, attachments.promptSuffix) : item);
        const submitted = new Set(payloads.map(item => item.callId));
        for (const missingId of claim.turn.pendingCallIds) {
          if (!submitted.has(missingId)) payloads.push({ callId: missingId, isError: true, response: { error: 'Client omitted tool result for this call' } });
        }
        signal.throwIfAborted();
        startSegment();
        resources.broker.deliverResults(payloads);
        // The terminal can remain busy throughout the MCP call: wait for the
        // new batch or final answer rather than requiring another busy edge.
      } else if (pending) {
        activeStage = 'question_resume';
        const r = resources = pending.question.resources;
        sideChannel ||= !!r.warmRequest?.isSideChannel;
        claimed = true;
        interactionOpts.ignoreAskQuestion = pending.question.prompt;
        r.watcher.markTurnBoundary();
        const id = r.conversationId ?? r.watcher.convId;
        if (id) r.minTranscriptLine = transcriptLineCount(r.home.homeDir, id) ?? r.minTranscriptLine;
        const logBaseline = captureLogOffset(r.privateLogFile);
        r.logOffsetBeforeTurn = logBaseline.offset;
        r.logBaselineError = logBaseline.error;
        r.submitRevision = r.pty.screen.revision;
        r.warningSnippetBeforeTurn = r.pty.screen.extractActionableWarningSnippet?.() ?? null;
        r.sawBusy = false;
        r.submitAtMs = Date.now();
        r.firstEventAtMs = undefined;
        r.idleTriggeredAtMs = undefined;
        r.watcher.setOnPart(emitPart);
        r.watcher.start();
        startSegment();
        const replyAnchor = computePromptAnchor(pending.userReplyText);
        if (replyAnchor) r.promptAnchor = replyAnchor;
        await r.pty.answerAskQuestion(pending.userReplyText, pending.question.prompt, signal);
        activeStage = 'wait_activity';
        interaction = await waitForTurnActivity(r, () => parts.length > 0 || !!readContinuationTranscript(r), bootMs, signal, interactionOpts);
      } else {
        startSegment();
        let tokenContent: string;
        try {
          tokenContent = await readFile(join(account.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8');
        } catch (err) {
          const errno = err as NodeJS.ErrnoException;
          if (errno?.code === 'ENOENT') {
            throw new WorkerError('Account OAuth token missing', {
              code: 'AUTH_REQUIRED',
              upstreamStatus: 401,
              source: 'tui_token_missing',
              stage: 'token_check',
              category: 'upstream_auth',
              accountImpact: 'account_auth',
              rawError: 'ACCOUNT_OAUTH_TOKEN_MISSING',
              engine: 'tui',
            });
          }
          const code = errno?.code ?? 'UNKNOWN';
          const msg = err instanceof Error ? err.message : String(err);
          throw new WorkerError('Failed to read account OAuth token', {
            code: 'TRANSPORT_ERROR',
            upstreamStatus: 502,
            source: 'tui_token_io',
            stage: 'token_check',
            category: 'local_io',
            accountImpact: 'none',
            rawError: `TOKEN_READ_IO_ERROR:${code}:${sanitizeDiagnosticText(msg, 200)}`,
            engine: 'tui',
          });
        }
        if (!tokenContent.trim()) {
          throw new WorkerError('Account OAuth token missing', {
            code: 'AUTH_REQUIRED',
            upstreamStatus: 401,
            source: 'tui_token_missing',
            stage: 'token_check',
            category: 'upstream_auth',
            accountImpact: 'account_auth',
            rawError: 'ACCOUNT_OAUTH_TOKEN_MISSING',
            engine: 'tui',
          });
        }
        if (tools.length && !this.opts.mcpServer) throw new WorkerError('TUI MCP server unavailable', { code: 'TRANSPORT_ERROR', stage: 'spawn', category: 'transport', accountImpact: 'none', engine: 'tui' });
        const binary = await (this.opts.ensureBinary ?? ensureOfficialTuiBinary)(config.agyPath || undefined);
        const capabilities = (this.opts.probeCapabilities ?? probeAgyCapabilities)(binary.path, binary.fingerprint);
        if (claim?.status !== 'history_changed' && config.tuiCarryConversations && capabilities.supportsConversation) {
          matched = conversationStore.takeMatchingConversation(account.id, messages, { minimalMode });
          if (matched) releaseMatch = this.opts.leaseConversation?.(matched.conversationId);
        }
        sideChannel ||= isSideChannelRequest(messages, matched?.pendingMessages, { stateless: this.opts.stateless });
        let budget = fitPromptToBudget({ messages: matched?.pendingMessages ?? messages, allowOverflowFile: config.tuiAllowAttachmentRead });
        const request: TuiWarmRequest = {
          account, model, agyBin: binary.path, fingerprint: binary.fingerprint, proxyUrl: resolveEffectiveProxy(account.proxyUrl, config),
          tools, toolsHash, conversationId: matched?.conversationId, priority: matched ? 2 : 1, lastUsedAt: Date.now(), isSideChannel: sideChannel,
          minimalMode, parkTimeoutMs: config.tuiParkTimeoutMs || PARK_MS,
        };
        if (matched) {
          await this.opts.waitForConversationBarrier?.(matched.conversationId);
          if (!sideChannel) await this.opts.dropIncompatibleSpares?.(request);
        }
        signal.throwIfAborted();

        const begin = async (spare?: TuiSpare) => {
          let session: TuiSession | undefined = spare;
          let watcher: LiveDbWatcher | undefined;
          let workspace: string | undefined = spare?.workspace;
          let currentStage: ErrorStage = 'boot';
          activeStage = 'boot';
          let startupDisposal: Promise<void> | undefined;
          let discoveredId: string | undefined;
          let releaseDiscovered: (() => void) | undefined;
          let turnRes: TuiTurnResources | undefined;
          try {
            if (spare && !spare.pty.isAlive) throw new TuiPtyExitError('boot', spare.pty.exitCode ?? null, spare.pty.exitSignal ?? null, spare.pty.exitError);
            workspace ??= await createWorkspace(dataRoot, sideChannel ? undefined : request.conversationId, 'tui-workspace-');
            const attachments = await prepareTurnAttachments({ messages: budget.selectedMessages, workspace, model,
              allowAttachmentRead: config.tuiAllowAttachmentRead, overflowText: budget.overflowText });
            signal.throwIfAborted();
            let existingDbPathsBeforeTurn: string[] = session ? findConversationDbs(session.home.homeDir) : [];
            if (!session) {
              session = await launchTuiSession({
                ...request, dataRoot, workspace, capabilities, signal, timeoutMs: bootMs,
                allowedReadFiles: attachments.allowedReadFiles, mcpServer: this.opts.mcpServer,
                tryAcquireWorkerSpawn: this.opts.tryAcquireWorkerSpawn, launchPty: this.opts.launchPty,
                waitForExperiments: this.opts.waitForExperiments,
                onStartupDisposal: task => { startupDisposal = task; },
                timingsSink: launchTimings,
                beforeLaunch: home => {
                  existingDbPathsBeforeTurn = findConversationDbs(home.homeDir);
                },
              });
              if (session.timings) launchTimings = session.timings;
            } else {
              prepareWorkspaceControlFiles({ workspaceDir: workspace, accountHomeDir: account.homeDir,
                hasTools: tools.length > 0, allowedReadFiles: attachments.allowedReadFiles });
              if (!session.pty.isAlive) throw new TuiPtyExitError('boot', session.pty.exitCode ?? null, session.pty.exitSignal ?? null, session.pty.exitError);
            }
            const mailbox = new BatchMailbox();
            session.bindMailbox(mailbox);
            const prompt = budget.prompt + attachments.promptSuffix;
            const lastUser = budget.selectedMessages.findLast(message => message.role === 'user');
            const promptAnchor = (!budget.overflowText && lastUser && computePromptAnchor(lastUser.text))
              || computePromptAnchor(prompt.replace(/^\[(?:user|assistant|tool|system)\]$/gmu, ''));
            const minTranscriptLine = matched ? (transcriptLineCount(session.home.homeDir, matched.conversationId) ?? matched.transcriptLine ?? 0) : 0;
            const sessionForTurn = session;
            let r: TuiTurnResources | undefined;
            const watchOptions: LiveDbWatcherOptions = {
              homeDir: session.home.homeDir, knownConvId: matched?.conversationId, existingDbPathsBeforeTurn, promptAnchor, minTranscriptLine, onPart: emitPart,
              onConversationId: id => {
                if (discoveredId || request.conversationId) return;
                discoveredId = id;
                releaseDiscovered = sideChannel ? undefined : this.opts.leaseConversation?.(id);
                if (r) { r.conversationId = id; r.releaseConversation = releaseDiscovered; }
                try { if (!sideChannel) conversationStore.trackConversation(account.id, id); } catch { /* Discovery still protects the active lease. */ }
              },
            };
            watcher = this.opts.createWatcher?.(watchOptions) ?? new LiveDbWatcher(watchOptions);
            const turnWatcher = watcher;
            session.bindConvIdResolver?.(() => r?.conversationId ?? turnWatcher.convId ?? request.conversationId, matched?.stepBaseline);
            const logBaseline = captureLogOffset(session.privateLogFile);
            r = turnRes = {
              pty: session.pty, watcher, home: session.home, workspace, broker: session.broker, reg: session.reg,
              mcpUrlFile: session.mcpUrlFile, toolsHash, mailbox, allowedReadFiles: attachments.allowedReadFiles,
              conversationId: request.conversationId ?? discoveredId, promptAnchor, minTranscriptLine,
              privateLogFile: session.privateLogFile,
              logOffsetBeforeTurn: logBaseline.offset,
              logBaselineError: logBaseline.error,
              submitRevision: session.pty.screen.revision,
              warningSnippetBeforeTurn: session.pty.screen.extractActionableWarningSnippet?.() ?? null,
              sawBusy: false,
              submitAtMs: Date.now(),
              warmRequest: request, resumeSupported: capabilities.supportsConversation,
              releaseConversation: releaseMatch ?? releaseDiscovered,
              dispose() {
                turnWatcher.setOnPart(undefined);
                turnWatcher.setOnStepError?.(undefined);
                turnWatcher.setOnPollError?.(undefined);
                turnWatcher.stop();
                return sessionForTurn.dispose();
              },
            };
            watcher.start();
            currentStage = activeStage = 'submit';
            const pasteStartMs = performance.now();
            await r.pty.pasteAndSubmit(prompt, attachments.mediaPaths, undefined, signal);
            pasteSubmitMs = roundMs(performance.now() - pasteStartMs);
            currentStage = activeStage = 'wait_activity';
            interaction = await waitForTurnActivity(r, () => parts.length > 0, bootMs, signal, interactionOpts);
            return r;
          } catch (error) {
            watcher?.setOnPart(undefined);
            watcher?.setOnStepError?.(undefined);
            watcher?.setOnPollError?.(undefined);
            watcher?.stop();
            const id = request.conversationId ?? discoveredId;
            const disposal = startupDisposal ?? session?.dispose() ?? ((!request.conversationId || sideChannel) && workspace ? removeRandomWorkspace(workspace) : Promise.resolve());
            const done = this.leave(disposal, id);
            releaseDiscovered?.();
            // Never replay a turn that started producing output, or a real
            // upstream warning. Only a failed spare boot/submit is retried.
            const bootFailure = spare && !signal.aborted && !parts.length && !discoveredId
              && !(error instanceof WorkerError) && (
                !spare.pty.isAlive
                || error instanceof TuiPtyExitError
                || error instanceof TuiPtyTimeoutError
                || /\bboot\b|exited|terminal is closed|wait timed out/i.test(String(error))
              );
            if (bootFailure) {
              if (request.conversationId) await done;
              signal.throwIfAborted();
              return undefined;
            }
            if (id && !matched && !sideChannel) this.forget(id, done);
            if (error instanceof SideChannelSnapshotError || (currentStage === 'boot' && error instanceof WorkerError)) throw error;
            const isExternalCancel = !!params.signal?.aborted || (signal.aborted && !timedOut);
            const isInternalTimeout = timedOut && !params.signal?.aborted;
            const skipVerified =
              error instanceof WorkerError ||
              error instanceof TuiPtyTimeoutError ||
              error instanceof TuiPtyCancelledError ||
              error instanceof WorkspaceTrustPromptError ||
              error instanceof LiveDbPollError ||
              error instanceof CliLogIoError ||
              isInternalTimeout ||
              isExternalCancel;
            const verifiedError = skipVerified
              ? null
              : turnRes
                ? collectVerifiedTuiError(turnRes)
                : session
                  ? collectVerifiedTuiError({
                      pty: session.pty,
                      watcher: watcher ?? ({} as LiveDbWatcher),
                      privateLogFile: session.privateLogFile,
                      logOffsetBeforeTurn: undefined,
                    } as TuiTurnResources)
                  : null;
            // Only explicit corruption/not-found diagnostics invalidate a checkpoint.
            if (matched && /database disk image is malformed|conversation(?: id)? (?:was )?not found|failed to find conversation/iu.test(
              [verifiedError?.message ?? '', error instanceof Error ? error.message : ''].join('\n'))) conversationStore.invalidateConversation(account.id, matched.conversationId);
            const stage: ErrorStage = isInternalTimeout
              ? currentStage
              : error instanceof TuiPtyExitError ||
                error instanceof TuiPtyTimeoutError ||
                error instanceof TuiPtyCancelledError
                ? ptyStageToErrorStage(error.stage)
                : currentStage;
            throw mapTuiFailureToWorkerError({
              error,
              verifiedError,
              stage,
              exitCode: session?.pty.exitCode,
              signal: session?.pty.exitSignal,
              timedOut: isInternalTimeout,
              cancelled: isExternalCancel,
              timeoutMs: isInternalTimeout ? segmentTimeoutMs : undefined,
              diagnostics: buildDiagnostics(turnRes),
            });
          }
        };

        if (sideChannel) {
          spareMissReason = 'side_channel';
        } else if (claim?.status === 'history_changed') {
          spareMissReason = 'history_changed';
        }
        const spare = sideChannel || claim?.status === 'history_changed'
          ? undefined
          : await this.opts.takeSpare?.(request, signal, reason => {
              spareMissReason = reason;
            });
        resources = spare ? await begin(spare) : undefined;
        if (spare && !resources && !spareMissReason) {
          spareMissReason = !spare.pty.isAlive ? 'not_alive' : 'start_failed';
        }
        if (!resources) {
          if (matched) await this.opts.waitForConversationBarrier?.(matched.conversationId);
          signal.throwIfAborted();
          try {
            resources = (await begin())!;
          } catch (error) {
            if (!(error instanceof SideChannelSnapshotError) || !matched) throw error;
            // A private seed may be unavailable; never run the branch against
            // the original database. Fall back to the full current history.
            releaseMatch?.(); releaseMatch = undefined; matched = null;
            request.conversationId = undefined;
            budget = fitPromptToBudget({ messages, allowOverflowFile: config.tuiAllowAttachmentRead });
            signal.throwIfAborted();
            resources = (await begin())!;
          }
        }
        if (!matched && !sideChannel && !interaction) this.opts.warmSpare?.(request);
      }

      const r = resources;
      const throwOnDbError = (overrideErr?: StepErrorRecord) => {
        const dbErr = overrideErr ?? r.watcher.getLatestError?.();
        if (dbErr) {
          throw mapTuiFailureToWorkerError({
            verifiedError: { source: 'tui_db_error', message: dbErr.message },
            stage: 'wait_final',
            diagnostics: buildDiagnostics(r),
          });
        }
      };
      activeStage = 'wait_final';
      const outcome = interaction ? { interaction } : await waitForBatchOrFinal(r, segmentTimeoutMs, signal, claimed, hasAnswer, interactionOpts);
      if (outcome.interaction) {
        const modal = outcome.interaction;
        if (modal.kind === 'workspaceTrust') {
          try { r.pty.sendKeys('\x1b'); } catch {}
          throw new WorkerError('TUI workspace trust prompt detected; workspace is not trusted', {
            code: 'TRANSPORT_ERROR',
            upstreamStatus: 502,
            source: 'tui_trust_prompt',
            stage: 'wait_final',
            category: 'transport',
            accountImpact: 'none',
            rawError: sanitizeDiagnosticText(modal.snippet, 300),
            engine: 'tui',
          });
        }
        if (modal.kind === 'approval') {
          try { r.pty.denyApprovalPrompt(modal.match); } catch {} // Exited terminals are disposed below.
          r.watcher.poll();
          throwOnDbError();
          flushStreamedAnswer(true);
          emitPart({ text: (hasAnswer() ? '\n\n' : '') + '[Gateway notice: Built-in tool approval prompt was automatically denied for safety.]' });
          flushStreamedAnswer(true);
        } else {
          r.watcher.poll();
          throwOnDbError();
          r.watcher.markTurnBoundary();
          const prompt = modal.prompt;
          const question = [prompt.questionHeader, prompt.questionText,
            ...prompt.options.map(option => option.index + '. ' + option.label)].filter(Boolean).join('\n');
          flushStreamedAnswer(true);
          emitPart({ text: (hasAnswer() ? '\n\n' : '') + question });
          flushStreamedAnswer(true);
          const id = r.conversationId ?? r.watcher.convId;
          if (id) r.minTranscriptLine = transcriptLineCount(r.home.homeDir, id) ?? r.minTranscriptLine;
          r.watcher.setOnPart(undefined);
          r.watcher.stop();
          if (pendingQuestions && r.pty.isAlive) {
            pendingQuestions.park({ accountId: account.id, model, resources: r, prompt,
              preQuestionChatKey: computeChatKey(messages),
              assistantReplyKey: computeReplyKey({ role: 'assistant', text: parts.filter(p => !p.thought).map(p => p.text ?? '').join('') }),
              dispose: () => this.finishResources(r, false),
            }, config.tuiParkTimeoutMs || PARK_MS);
            this.parked = true;
            detached = true;
          }
        }
        return {
          candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
          modelSelection: { confirmedModel: model },
          timings: buildTimings() as Partial<PhaseTimingsMs>,
        };
      }
      if (outcome.calls) {
        const calls = outcome.calls;
        r.watcher.poll();
        throwOnDbError();
        flushStreamedAnswer(true);
        (params as WorkerGenerateParams & { onToolCall?: () => void }).onToolCall?.();
        for (const call of calls) emitPart({ functionCall: { id: call.id, name: call.name, args: call.args } });
        if (!parkedTurns) throw new WorkerError('TUI Park manager unavailable', { code: 'TRANSPORT_ERROR' });
        r.watcher.markTurnBoundary();
        const id = r.conversationId ?? r.watcher.convId;
        if (id) r.minTranscriptLine = transcriptLineCount(r.home.homeDir, id) ?? r.minTranscriptLine;
        r.watcher.setOnPart(undefined);
        r.watcher.stop();
        parkedTurns.park({
          accountId: account.id,
          model,
          resources: r,
          historyFingerprint: computeChatKey(messages),
          messages,
          toolsHash,
          pendingCallIds: calls.map(c => c.id),
          pendingCallNames: Object.fromEntries(calls.map(c => [c.id, c.name])),
          pendingCallArgs: Object.fromEntries(calls.map(c => [c.id, c.args])),
          pendingCalls: calls.map(c => ({ id: c.id, name: c.name, args: canonicalJsonValue(c.args) as Record<string, unknown> })),
          holding: Boolean(r.pty.isAlive && (!r.broker || r.broker.pendingCount > 0)),
          dispose: () => this.finishResources(r, false),
        }, config.tuiParkTimeoutMs || PARK_MS);
        this.parked = true;
        detached = true;
        return {
          candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
          modelSelection: { confirmedModel: model },
          timings: buildTimings() as Partial<PhaseTimingsMs>,
        };
      }
      const result = outcome.result!;
      throwOnDbError(result.error);
      if (result.thinking && !parts.some(part => part.thought)) {
        const thought = { text: result.thinking, thought: true };
        const firstAnswer = parts.findIndex(part => !part.thought && (part.text || part.functionCall));
        parts.splice(firstAnswer < 0 ? parts.length : firstAnswer, 0, thought);
        publishPart(thought);
      }
      let finalParts = parts;
      let tail = '';
      let orderedFromStream = true;
      if (result.text) {
        const textParts = parts.filter(part => !part.thought && part.text);
        const streamed = textParts.map(part => part.text).join('');
        if (result.text.startsWith(streamed)) {
          tail = result.text.slice(streamed.length);
          if (tail) parts.push({ text: tail });
        } else {
          orderedFromStream = false;
          // The snapshot is in step order; emitted chunks may have arrived out of order.
          const first = textParts[0];
          finalParts = parts.flatMap(part => part === first ? [{ ...part, text: result.text }]
            : !part.thought && part.text ? [] : [part]);
          // An append-only stream cannot reorder its earlier chunks, but can still send the missing tail.
          let covered = 0;
          for (const part of textParts) {
            const piece = part.text!.replace(/^\n\n/u, '');
            // Use the earliest possible match so a repeated phrase can't hide an unsent tail.
            const at = piece ? result.text.indexOf(piece) : -1;
            if (at >= 0) covered = Math.max(covered, at + piece.length);
          }
          tail = result.text.slice(covered);
        }
      }
      const fullAnswerText = finalParts
        .filter(part => !part.thought && typeof part.text === 'string')
        .map(part => part.text!)
        .join('');
      const recoveredTextCalls = offeredToolNames.size
        ? extractTrailingTextToolCalls(fullAnswerText, offeredToolNames)
        : null;
      if (recoveredTextCalls) {
        const thoughtOnly = finalParts.filter(part => part.thought);
        finalParts = [
          ...thoughtOnly,
          ...(recoveredTextCalls.text ? [{ text: recoveredTextCalls.text }] : []),
        ];
        if (
          recoveredTextCalls.text.length > publishedAnswerText.length &&
          recoveredTextCalls.text.startsWith(publishedAnswerText)
        ) {
          const remainingPrefix = recoveredTextCalls.text.slice(publishedAnswerText.length);
          publishedAnswerText = recoveredTextCalls.text;
          if (remainingPrefix) publishPart({ text: remainingPrefix });
        }
        (params as WorkerGenerateParams & { onToolCall?: () => void }).onToolCall?.();
        for (const call of recoveredTextCalls.calls) {
          const fcPart: GeminiPart = { functionCall: { id: call.id, name: call.name, args: call.args } };
          finalParts.push(fcPart);
          publishPart(fcPart);
        }
        if (result.thoughtSignature) {
          const index = finalParts.findLastIndex(part => !part.thought && (part.text || part.functionCall));
          if (index >= 0) finalParts[index] = { ...finalParts[index], thoughtSignature: result.thoughtSignature };
          else finalParts.push({ thoughtSignature: result.thoughtSignature });
        }
      } else {
        if (result.thoughtSignature) {
          const index = finalParts.findLastIndex(part => !part.thought && (part.text || part.functionCall));
          if (index >= 0) finalParts[index] = { ...finalParts[index], thoughtSignature: result.thoughtSignature };
          else finalParts.push({ thoughtSignature: result.thoughtSignature });
        }
        if (orderedFromStream && fullAnswerText.startsWith(publishedAnswerText)) {
          const remaining = fullAnswerText.slice(publishedAnswerText.length);
          publishedAnswerText = fullAnswerText;
          if (remaining) {
            publishPart({ text: remaining, ...(result.thoughtSignature ? { thoughtSignature: result.thoughtSignature } : {}) });
          }
        } else {
          flushStreamedAnswer(true);
          if (tail) publishPart({ text: tail, ...(result.thoughtSignature ? { thoughtSignature: result.thoughtSignature } : {}) });
        }
      }
      if (!hasFinalOutput(finalParts)) {
        if (!r.pty.isAlive) {
          throw mapTuiFailureToWorkerError({
            stage: 'wait_final',
            exitCode: r.pty.exitCode ?? null,
            signal: r.pty.exitSignal ?? null,
            diagnostics: buildDiagnostics(r),
          });
        }
        const verifiedError = collectVerifiedTuiError(r);
        if (verifiedError) {
          throw mapTuiFailureToWorkerError({
            verifiedError,
            stage: 'wait_final',
            diagnostics: buildDiagnostics(r),
          });
        }
        throw mapTuiFailureToWorkerError({
          empty: true,
          stage: 'wait_final',
          diagnostics: buildDiagnostics(r),
        });
      }
      const conversationId = r.conversationId ?? result.convId;
      if (conversationId && !r.conversationId) {
        r.conversationId = conversationId;
        if (!sideChannel) {
          r.releaseConversation = this.opts.leaseConversation?.(conversationId);
          conversationStore.trackConversation(account.id, conversationId);
        }
      }
      const driftedDone = Boolean(outcome.driftedDone);
      if (!recoveredTextCalls && !sideChannel && config.tuiCarryConversations && r.resumeSupported !== false && conversationId && CONVERSATION_ID_RE.test(conversationId)) {
        let stepBaseline: number | undefined;
        try { stepBaseline = r.watcher.snapshotStepBaseline(conversationId).idx; } catch { /* The exit barrier still protects a busy DB. */ }
        const entryMinimalMode = r.warmRequest?.minimalMode ?? minimalMode;
        const entry: TuiConversationEntry = { chatKey: computeChatKey(messages),
          replyKey: computeReplyKey({ role: 'assistant', text: finalParts.filter(p => !p.thought).map(p => p.text ?? '').join('') }),
          conversationId, stepBaseline, transcriptLine: transcriptLineCount(r.home.homeDir, conversationId),
          updatedAt: Date.now(), turnDepth: messages.filter(m => m.role === 'user').length,
          minimalMode: entryMinimalMode,
        };
        // The persisted entry is data-only; the process-exit promise belongs to
        // the pool and is keyed by the same account/conversation.
        conversationStore.saveConversation(account.id, entry, messages);
        const ready = this.finishResources(r, true);
        detached = true;
        const warm = r.warmRequest;
        if (warm && !driftedDone) {
          void ready.then(() => {
            if (conversationStore.getKeptConversationIds(account.id).includes(conversationId)) {
              this.opts.warmSpare?.({ ...warm, conversationId, priority: 2, lastUsedAt: Date.now(), minimalMode: entryMinimalMode });
            }
          }).catch(() => {});
        }
      } else if (driftedDone) {
        this.finishResources(r, !sideChannel);
        detached = true;
      }
      return { candidates: [{ index: 0, content: { role: 'model', parts: finalParts }, finishReason: 'STOP' }],
        usageMetadata: result.usageMetadata, ...(typeof result.cachedTokens === 'number' ? { cacheHit: result.cachedTokens > 0, cachedTokens: result.cachedTokens } : {}),
        modelSelection: { confirmedModel: model },
        timings: buildTimings() as Partial<PhaseTimingsMs> };
    } catch (error) {
      const currentTimings = buildTimings();
      if (error instanceof WorkerError) {
        error.timings = { ...(error.timings ?? {}), ...currentTimings } as WorkerTimings;
        throw error;
      }
      const isExternalCancel = !!params.signal?.aborted || (signal.aborted && !timedOut);
      const isInternalTimeout = timedOut && !params.signal?.aborted;
      const verifiedError =
        error instanceof TuiPtyTimeoutError ||
        error instanceof TuiPtyCancelledError ||
        error instanceof WorkspaceTrustPromptError ||
        error instanceof LiveDbPollError ||
        error instanceof CliLogIoError ||
        isInternalTimeout ||
        isExternalCancel
          ? null
          : (resources ? collectVerifiedTuiError(resources) : null);
      const stage: ErrorStage = isInternalTimeout
        ? activeStage
        : error instanceof TuiPtyExitError ||
          error instanceof TuiPtyTimeoutError ||
          error instanceof TuiPtyCancelledError
          ? ptyStageToErrorStage(error.stage)
          : activeStage;
      const mapped = mapTuiFailureToWorkerError({
        error,
        verifiedError,
        stage,
        exitCode: resources?.pty.exitCode,
        signal: resources?.pty.exitSignal,
        cancelled: isExternalCancel,
        timedOut: isInternalTimeout,
        timeoutMs: isInternalTimeout ? segmentTimeoutMs : undefined,
        diagnostics: buildDiagnostics(resources),
      });
      mapped.timings = currentTimings as WorkerTimings;
      throw mapped;
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      if (!detached) {
        if (resources) this.finishResources(resources, false);
        else releaseMatch?.();
      }
      this.abort = undefined;
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.abort?.abort();
    try { await this.pending; } catch { /* The generate caller owns the error. */ }
  }
}

function withAttachmentInstructions(payload: ToolResultPayload, suffix: string): ToolResultPayload {
  if (!suffix) return payload;
  const instructions = suffix.trim();
  return {
    ...payload, response: { ...payload.response, agyAttachmentReadInstructions: instructions },
    ...(payload.content ? { content: [...payload.content, { type: 'text' as const, text: instructions }] } : {}),
  };
}

function transcriptPath(homeDir: string, id: string): string {
  return join(homeDir, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function transcriptLineCount(homeDir: string, id: string): number | undefined {
  if (!CONVERSATION_ID_RE.test(id)) return;
  try {
    const text = readFileSync(transcriptPath(homeDir, id), 'utf8');
    return text ? text.split(/\r?\n/u).length - Number(text.endsWith('\n')) : 0;
  } catch { return undefined; }
}

function readContinuationTranscript(r: TuiTurnResources): { text: string; thinking: string } | undefined {
  // Tool results can continue an existing prompt without a new USER_INPUT row.
  // Only use this fallback for the known, exclusively leased parked conversation.
  const id = r.conversationId ?? r.watcher.convId;
  if (!id || !CONVERSATION_ID_RE.test(id)) return;
  try {
    const tail = readFileSync(transcriptPath(r.home.homeDir, id), 'utf8').split(/\r?\n/u).slice(r.minTranscriptLine);
    let answer: { text: string; thinking: string } | undefined;
    for (const line of tail) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const type = row?.type ?? row?.Type ?? row?.role ?? row?.message?.role ?? row?.event ?? row?.kind;
      if (type === 'USER_INPUT' || type === 'user') return;
      const text = row?.content ?? row?.Content ?? row?.message?.content;
      const thinking = row?.thinking ?? row?.Thinking ?? row?.message?.thinking;
      if (type === 'PLANNER_RESPONSE' && typeof text === 'string' && text) answer = { text, thinking: typeof thinking === 'string' ? thinking : '' };
    }
    return answer;
  } catch { return undefined; }
}

function captureLogOffset(privateLogFile?: string): { offset?: number; error?: unknown } {
  if (!privateLogFile) return {};
  try {
    return { offset: getLogFileSize(privateLogFile) };
  } catch (error) {
    console.warn('[tui] Failed to sample CLI log baseline offset:', error);
    return { offset: undefined, error };
  }
}

function collectVerifiedTuiError(r: TuiTurnResources): VerifiedTuiError | null {
  const dbErr = r.watcher.getLatestError?.();
  if (dbErr?.message) {
    return { source: 'tui_db_error', message: dbErr.message };
  }
  if (r.privateLogFile && r.logOffsetBeforeTurn !== undefined) {
    try {
      const logErrs = readCliLogErrorsSince(r.privateLogFile, r.logOffsetBeforeTurn);
      if (logErrs.length) {
        return { source: 'tui_cli_log', message: logErrs[logErrs.length - 1]! };
      }
    } catch (error) {
      console.warn('[tui] Failed to read private CLI log errors:', error);
    }
  }
  const warn = r.pty.screen.extractActionableWarningSnippet?.();
  if (warn) {
    const isStaleRevision = r.submitRevision !== undefined && r.pty.screen.revision <= r.submitRevision;
    const isSamePreTurnWarning = Boolean(r.warningSnippetBeforeTurn && warn === r.warningSnippetBeforeTurn);
    if (!isStaleRevision && !isSamePreTurnWarning) {
      return { source: 'tui_warning_modal', message: warn };
    }
  }
  return null;
}

async function waitForTurnActivity(r: TuiTurnResources, emitted: () => boolean, timeoutMs: number, signal: AbortSignal,
  interactionOpts: TuiInteractionOptions): Promise<TuiInteraction | undefined> {
  const ownActivity = () => emitted() || r.mailbox.hasPending || r.watcher.hasTurnActivity(r.promptAnchor, r.minTranscriptLine);
  const checkVerified = () => {
    r.watcher.poll?.();
    return collectVerifiedTuiError(r);
  };
  const interaction = await r.pty.waitForBusyOrCondition(() => {
    if (r.pty.screen.isBusy()) {
      r.sawBusy = true;
      return true;
    }
    if (r.watcher.getPollError?.()) return true;
    if (ownActivity()) return true;
    return checkVerified() !== null || Boolean(r.watcher.getPollError?.());
  }, timeoutMs, signal, interactionOpts);
  if (r.pty.screen.isBusy()) r.sawBusy = true;
  const pollErr = r.watcher.getPollError?.();
  if (pollErr) throw pollErr;
  if (interaction) return interaction;
  const found = collectVerifiedTuiError(r);
  if (found && !r.pty.screen.isBusy() && !ownActivity()) {
    throw mapTuiFailureToWorkerError({
      verifiedError: found,
      stage: 'wait_activity',
      diagnostics: {
        sawBusy: r.sawBusy,
        ...(r.submitAtMs !== undefined && r.firstEventAtMs !== undefined ? { firstEventMs: Math.max(0, r.firstEventAtMs - r.submitAtMs) } : {}),
        ...(r.submitAtMs !== undefined && r.idleTriggeredAtMs !== undefined ? { idleTriggeredMs: Math.max(0, r.idleTriggeredAtMs - r.submitAtMs) } : {}),
      },
    });
  }
}

async function waitForToolsList(listed: Promise<void>, signal: AbortSignal, exited: Promise<number | null>, pty?: TuiPtyProcess): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  try {
    await Promise.race([
      listed,
      exited.then(code => { throw new TuiPtyExitError('boot', code ?? pty?.exitCode ?? null, pty?.exitSignal ?? null); }),
      new Promise<never>((_, reject) => {
        abort = () => reject(new TuiPtyCancelledError('boot', signal.reason));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        timer = setTimeout(() => reject(new TuiPtyTimeoutError('boot', 15_000)), 15_000);
      }),
    ]);
  } finally { clearTimeout(timer); if (abort) signal.removeEventListener('abort', abort); }
}

function extractPendingToolCalls(messages: readonly TuiNormalizedMessage[]): ParkedPendingCall[] | undefined {
  const idx = messages.findLastIndex(m => m.role === 'assistant' && !!m.toolCalls?.length);
  if (idx < 0) return undefined;
  const rawCalls = messages[idx]!.toolCalls ?? [];
  return rawCalls.map(raw => {
    const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const fn = rec.function && typeof rec.function === 'object' ? rec.function as Record<string, unknown> : undefined;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const rawName = typeof rec.name === 'string' ? rec.name : typeof fn?.name === 'string' ? fn.name : '';
    const name = rawName.trim() || 'a_tool';
    const rawArgs = rec.args !== undefined ? rec.args : rec.arguments !== undefined ? rec.arguments : fn?.arguments;
    let args: Record<string, unknown> = {};
    if (typeof rawArgs === 'string') {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = canonicalJsonValue(parsed) as Record<string, unknown>;
        }
      } catch { /* ignore */ }
    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = canonicalJsonValue(rawArgs) as Record<string, unknown>;
    }
    return { id, name, args };
  });
}

type TurnOutcome = { calls?: ExposedToolCall[]; result?: FinalAndUsage; interaction?: TuiInteraction; driftedDone?: boolean };

async function waitForBatchOrFinal(r: TuiTurnResources, timeoutMs: number, signal: AbortSignal, claimed: boolean, hasAnswer: () => boolean,
  interactionOpts: TuiInteractionOptions): Promise<TurnOutcome> {
  signal.throwIfAborted();
  const existingPollErr = r.watcher.getPollError?.();
  if (existingPollErr) throw existingPollErr;
  const existingErr = r.watcher.getLatestError?.();
  if (existingErr) {
    return {
      result: {
        convId: r.watcher.convId,
        text: '',
        thinking: '',
        toolCalls: [],
        error: existingErr,
      },
    };
  }
  const queued = r.mailbox.takeNow();
  if (queued) return { calls: queued };
  const local = new AbortController();
  const abort = () => local.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let resolveStepErr: ((err: StepErrorRecord) => void) | undefined;
  const stepErrorPromise = new Promise<TurnOutcome>(resolve => {
    resolveStepErr = (err) => {
      resolve({
        result: {
          convId: r.watcher.convId,
          text: '',
          thinking: '',
          toolCalls: [],
          error: err,
        },
      });
    };
  });
  let rejectPollErr: ((err: LiveDbPollError) => void) | undefined;
  const pollErrorPromise = new Promise<never>((_, reject) => {
    rejectPollErr = reject;
  });
  r.watcher.setOnStepError?.(err => resolveStepErr?.(err));
  r.watcher.setOnPollError?.(err => rejectPollErr?.(err));
  const idleOpts: TuiInteractionOptions = {
    ...interactionOpts,
    shouldDeferIdle: () => {
      if (r.watcher.isStepInProgress?.()) return true;
      if (!r.sawBusy && !hasAnswer() && !r.watcher.hasTurnActivity(r.promptAnchor, r.minTranscriptLine)) {
        return r.pty.screen.revision <= r.submitRevision;
      }
      return false;
    },
  };
  const stillMs = resolveTuiStillMs();
  const stillPollMs = Math.min(200, Math.max(20, Math.floor(stillMs / 4)));
  const driftedDonePromise = (async (): Promise<TurnOutcome> => {
    let lastRev = r.pty.screen.revision;
    const initialTranscript = r.watcher.readTranscriptTerminalState?.(r.minTranscriptLine);
    let lastSize = initialTranscript?.size;
    let lastMtimeMs = initialTranscript?.mtimeMs;
    let stillSince: number | undefined = initialTranscript?.terminal ? Date.now() : undefined;
    for (;;) {
      await delay(stillPollMs, undefined, { signal: local.signal });
      local.signal.throwIfAborted();
      if (r.mailbox.hasPending) continue;
      r.watcher.poll?.();
      const pollErr = r.watcher.getPollError?.();
      if (pollErr) throw pollErr;
      const latestErr = r.watcher.getLatestError?.();
      if (latestErr) {
        return {
          result: { convId: r.watcher.convId, text: '', thinking: '', toolCalls: [], error: latestErr },
        };
      }
      const rev = r.pty.screen.revision;
      const tState = r.watcher.readTranscriptTerminalState?.(r.minTranscriptLine);
      if (!tState?.terminal) {
        lastRev = rev;
        lastSize = tState?.size;
        lastMtimeMs = tState?.mtimeMs;
        stillSince = undefined;
        continue;
      }
      if (rev !== lastRev || tState.size !== lastSize || tState.mtimeMs !== lastMtimeMs) {
        lastRev = rev;
        lastSize = tState.size;
        lastMtimeMs = tState.mtimeMs;
        stillSince = Date.now();
        continue;
      }
      if (stillSince === undefined) {
        stillSince = Date.now();
        continue;
      }
      if (Date.now() - stillSince < stillMs) continue;
      const stepStatus = r.watcher.readLatestModelStepStatus?.();
      if (stepStatus !== 3) continue;
      const finalResult = await r.watcher.waitForFinalAndUsage({
        promptAnchor: r.promptAnchor,
        minTranscriptLine: r.minTranscriptLine,
        graceMs: 0,
        signal: local.signal,
      });
      if (finalResult.error) return { result: finalResult };
      const resolvedText = finalResult.text.trim() ? finalResult.text : (tState.text ?? '');
      const resolvedThinking = finalResult.thinking || tState.thinking || '';
      return {
        driftedDone: true,
        result: {
          ...finalResult,
          text: resolvedText,
          thinking: resolvedThinking,
        },
      };
    }
  })();
  try {
    const winner = await Promise.race<TurnOutcome>([
      r.mailbox.wait(local.signal).then(calls => ({ calls })),
      stepErrorPromise,
      pollErrorPromise,
      driftedDonePromise,
      // Also watch during the DB/usage grace period after the terminal looks idle.
      r.pty.waitForInteraction(timeoutMs, local.signal, interactionOpts).then(interaction => ({ interaction })),
      r.pty.waitForIdle(timeoutMs, local.signal, idleOpts).then(async interaction => {
        if (interaction) return { interaction };
        r.idleTriggeredAtMs = Date.now();
        const readRecovered = () => r.watcher.readTranscriptAnswer(r.promptAnchor, r.minTranscriptLine)
          ?? (claimed ? readContinuationTranscript(r) : undefined);
        let recovered: ReturnType<typeof readRecovered>;
        if (claimed && !hasAnswer()) {
          // A resumed tool turn may never produce an anchored USER_INPUT row.
          // Look for its committed continuation during the grace, not after it.
          const deadline = Date.now() + IDLE_MS;
          for (;;) {
            local.signal.throwIfAborted();
            r.watcher.poll();
            recovered = readRecovered();
            const remaining = deadline - Date.now();
            if (recovered || hasAnswer() || r.watcher.getLatestError?.() || remaining <= 0) break;
            await delay(Math.min(100, remaining), undefined, { signal: local.signal });
          }
        }
        // Preserve DB metadata and leave the mailbox in the race during usage sampling.
        const result = await r.watcher.waitForFinalAndUsage({
          promptAnchor: r.promptAnchor, minTranscriptLine: r.minTranscriptLine,
          graceMs: claimed || hasAnswer() ? 0 : IDLE_MS, signal: local.signal,
        });
        if (result.error) return { result };
        recovered = readRecovered() ?? recovered;
        if (recovered?.text) {
          return { result: { ...result, text: recovered.text.startsWith(result.text) ? recovered.text : result.text,
            thinking: result.thinking || recovered.thinking } };
        }
        return { result };
      }),
    ]);
    if ('result' in winner && !winner.result?.error) {
      const batch = r.mailbox.takeNow();
      if (batch) return { calls: batch };
    }
    return winner;
  } finally {
    r.watcher.setOnStepError?.(undefined);
    r.watcher.setOnPollError?.(undefined);
    signal.removeEventListener('abort', abort);
    local.abort();
  }
}
