import { createHash, randomUUID } from 'node:crypto';
import { sanitizeToolDeclarations, type GeminiFunctionDeclaration, type SanitizedToolDefinition } from '../acp/schema-sanitizer';
import type { McpContent, ToolResultPayload } from '../acp/loopback-mcp';
import type { GeminiContent, GeminiFunctionResponse, GeminiGenerateRequest, GeminiPart } from '../types';
import { fitTools } from '../acp/tool-budget';
import { selectToolDeclarations } from '../acp/tool-preparation';
import { functionResponseToToolResult } from '../acp/tool-result-content';
import type { TuiTurnResources } from './worker';
import type { AskQuestionPrompt } from './pty';
import { computeChatKey, computeReplyKey, type TuiNormalizedMessage } from './conversation-store';

export function extractGeminiFunctionDeclarations(request: GeminiGenerateRequest): GeminiFunctionDeclaration[] {
  return selectToolDeclarations(request);
}

export function budgetToolsWithReport(declarations: GeminiFunctionDeclaration[], maxTokens = 18_000) {
  return fitTools(sanitizeToolDeclarations(declarations).tools, maxTokens);
}

export function sanitizeAndBudgetTools(declarations: GeminiFunctionDeclaration[], maxTokens = 18_000): SanitizedToolDefinition[] {
  return budgetToolsWithReport(declarations, maxTokens).tools;
}

export interface TuiTrailingNote {
  role: 'user' | 'system' | 'developer';
  text: string;
}

export interface TuiToolContinuation {
  responses: GeminiFunctionResponse[];
  trailingNotes: TuiTrailingNote[];
  tailContents: GeminiContent[];
}

/**
 * Upstream v0.1.21 (#1967): Extract all tool responses and any trailing user/system/developer
 * reminder messages following the last model/assistant turn so tool continuation resumes the
 * parked TUI session instead of falling back to full-history replay.
 */
export function extractToolContinuation(contents: readonly GeminiContent[] | undefined): TuiToolContinuation | null {
  if (!Array.isArray(contents) || !contents.length) return null;
  const lastModelIdx = contents.findLastIndex(c => c?.role === 'model' || c?.role === 'assistant');
  let tailContents: GeminiContent[];
  if (lastModelIdx >= 0) {
    tailContents = contents.slice(lastModelIdx + 1);
  } else {
    const lastRespIdx = contents.findLastIndex(c => (c?.parts ?? []).some((p: GeminiPart) => Boolean(p?.functionResponse)));
    if (lastRespIdx < 0) return null;
    let startIdx = lastRespIdx;
    while (startIdx > 0 && (contents[startIdx - 1]?.parts ?? []).some((p: GeminiPart) => Boolean(p?.functionResponse))) {
      startIdx--;
    }
    tailContents = contents.slice(startIdx);
  }
  if (!tailContents.length) return null;

  const responses: GeminiFunctionResponse[] = [];
  const trailingNotes: TuiTrailingNote[] = [];
  let sawNonResponseTurn = false;

  for (const content of tailContents) {
    const rawRole = content?.role ?? 'user';
    if (rawRole !== 'user' && rawRole !== 'system' && rawRole !== 'developer' && rawRole !== 'tool') {
      return null;
    }
    const parts: GeminiPart[] = Array.isArray(content?.parts) ? content.parts : [];
    const contentResponses = parts.flatMap(p => (p?.functionResponse ? [p.functionResponse] : []));
    const noteRole: TuiTrailingNote['role'] = rawRole === 'system' ? 'system' : rawRole === 'developer' ? 'developer' : 'user';
    const textChunk = parts
      .filter(p => !p?.thought && typeof p?.text === 'string')
      .map(p => p.text!)
      .join('');

    if (contentResponses.length > 0) {
      if (sawNonResponseTurn) return null;
      responses.push(...contentResponses);
      if (textChunk.trim()) {
        trailingNotes.push({ role: noteRole, text: textChunk.trim() });
      }
    } else {
      if (responses.length === 0) return null;
      sawNonResponseTurn = true;
      if (textChunk.trim()) {
        trailingNotes.push({ role: noteRole, text: textChunk.trim() });
      }
    }
  }

  if (!responses.length) return null;
  return { responses, trailingNotes, tailContents };
}

export function appendTrailingNotesToPayload(
  payload: ToolResultPayload,
  notes: readonly TuiTrailingNote[],
): ToolResultPayload {
  if (!notes.length) return payload;
  const noteBlocks: McpContent[] = [];
  for (const note of notes) {
    const text = note.text.trim();
    if (!text) continue;
    const roleLabel = note.role === 'system' ? 'System' : note.role === 'developer' ? 'Developer' : 'User';
    noteBlocks.push({ type: 'text', text: `[${roleLabel} message after the tool result]\n${text}` });
  }
  if (!noteBlocks.length) return payload;
  const baseContent: McpContent[] = payload.content
    ? [...payload.content]
    : [{ type: 'text', text: JSON.stringify(payload.response) }];
  return {
    ...payload,
    content: [...baseContent, ...noteBlocks],
  };
}

export function buildTuiMcpConfigJson(opts: {
  bunExe: string;
  bridgeScriptPath: string;
  mcpUrlFile: string;
  tools: SanitizedToolDefinition[];
  parkTimeoutMs?: number;
}): string {
  const timeoutSeconds = Math.max(3600, Math.ceil((opts.parkTimeoutMs ?? 3_600_000) / 1000) + 600);
  return JSON.stringify({ mcpServers: { agy8048: { disabled: false, command: opts.bunExe, args: ['run', opts.bridgeScriptPath], env: { AGY_MCP_URL_FILE: opts.mcpUrlFile }, timeoutSeconds, tools: Object.fromEntries(opts.tools.map(tool => [tool.mcpName, { eager: true }])) } } });
}

export interface ParkedPendingCall {
  id: string;
  name: string;
  args?: Record<string, unknown>;
}

function canonicalVal(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalVal);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonicalVal(v)]),
    );
  }
  return value;
}

function normalizeCallVal(value: unknown): unknown {
  if (typeof value === 'string') {
    try { return canonicalVal(JSON.parse(value)); } catch { return value; }
  }
  return canonicalVal(value);
}

function canonicalMessageJson(m: TuiNormalizedMessage): string {
  const { orderedParts: _orderedParts, ...rest } = m;
  return JSON.stringify({
    ...rest,
    role: (m.role as string) === 'developer' ? 'system' : m.role,
    ...(m.toolCalls ? { toolCalls: m.toolCalls.map(normalizeCallVal) } : {}),
  });
}

function messageHash(m: TuiNormalizedMessage): string {
  return createHash('sha256').update(canonicalMessageJson(m)).digest('hex');
}

function messageBytes(messages: readonly TuiNormalizedMessage[]): number {
  let total = 0;
  for (const m of messages) total += Buffer.byteLength(canonicalMessageJson(m), 'utf8');
  return total;
}

function pendingCallsMatch(turn: ParkedTurn, incoming?: readonly ParkedPendingCall[] | null): boolean {
  if (!Array.isArray(incoming)) return false;
  const expected: ParkedPendingCall[] = turn.pendingCalls
    ? turn.pendingCalls.map(c => ({ id: c.id, name: c.name, args: (canonicalVal(c.args ?? {}) as Record<string, unknown>) }))
    : turn.pendingCallIds.map(id => ({
        id,
        name: turn.pendingCallNames[id] ?? '',
        args: (canonicalVal(turn.pendingCallArgs?.[id] ?? {}) as Record<string, unknown>),
      }));
  if (expected.length === 0 || expected.length !== incoming.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const a = expected[i]!;
    const b = incoming[i]!;
    if (a.id !== b.id || a.name !== b.name) return false;
    if (JSON.stringify(canonicalVal(a.args ?? {})) !== JSON.stringify(canonicalVal(b.args ?? {}))) return false;
  }
  return true;
}

function isSingleContiguousHistoryCut(
  saved: readonly TuiNormalizedMessage[] | undefined,
  incoming: readonly TuiNormalizedMessage[] | null | undefined,
): boolean {
  if (!saved?.length || !incoming?.length) return false;
  const n = saved.length;
  const m = incoming.length;
  const hA = saved.map(messageHash);
  const hB = incoming.map(messageHash);

  let p = 0;
  while (p < n && p < m && hA[p] === hB[p]) p++;

  let s = 0;
  while (s < n - p && s < m - p && hA[n - 1 - s] === hB[m - 1 - s]) s++;

  // Require at least one unchanged anchor message before or after the cut interval.
  if (p + s === 0) return false;

  const cutA = saved.slice(p, n - s);
  const cutB = incoming.slice(p, m - s);
  if (!cutA.length) return false;

  if (messageBytes(cutB) >= messageBytes(cutA)) return false;

  if (cutB.length < cutA.length) return true;
  if (cutB.length > cutA.length) return false;

  // Equal message count: only allow clearing/shrinking tool result text across a single contiguous run.
  for (let k = 0; k < cutA.length; k++) {
    const a = cutA[k]!;
    const b = cutB[k]!;
    if (a.role !== 'tool' || b.role !== 'tool') return false;
    if (a.toolCallId !== b.toolCallId) return false;
    if (JSON.stringify(canonicalVal(a.attachments ?? [])) !== JSON.stringify(canonicalVal(b.attachments ?? []))) return false;
    if (Buffer.byteLength(b.text, 'utf8') >= Buffer.byteLength(a.text, 'utf8')) return false;
  }
  return true;
}

export interface ParkedTurn {
  accountId: string;
  model: string;
  resources: TuiTurnResources;
  pendingCallIds: string[];
  pendingCallNames: Record<string, string>;
  pendingCallArgs?: Record<string, Record<string, unknown>>;
  pendingCalls?: ParkedPendingCall[];
  messages?: readonly TuiNormalizedMessage[];
  holding?: boolean;
  historyFingerprint?: string;
  toolsHash?: string;
  dispose(): void | Promise<void>;
  createdAt: number;
  timer: ReturnType<typeof setTimeout>;
}
export type ParkedTurnClaim =
  | { status: 'matched'; turn: ParkedTurn; matchedPayloads: ToolResultPayload[]; unmatchedIds: string[]; matchReason?: 'exact' | 'history_cut' }
  | { status: 'history_changed' };

export class ParkedTurnManager {
  private readonly parked = new Map<string, ParkedTurn>();
  private readonly disposing = new Map<Promise<void>, string>();
  constructor(readonly maxParked = 8, readonly defaultTimeoutMs = 3_600_000) {}
  get size(): number { return this.parked.size; }
  private remove(key: string, dispose: boolean): ParkedTurn | undefined {
    const turn = this.parked.get(key); if (!turn) return;
    this.parked.delete(key); clearTimeout(turn.timer);
    if (dispose) {
      let task: Promise<void>;
      try { task = Promise.resolve(turn.dispose()).catch(() => {}); }
      catch { task = Promise.resolve(); }
      this.disposing.set(task, turn.accountId); void task.finally(() => this.disposing.delete(task));
    }
    return turn;
  }
  park(input: Omit<ParkedTurn, 'createdAt' | 'timer'>, timeoutMs = this.defaultTimeoutMs): void {
    while (this.parked.size >= Math.max(1, this.maxParked)) this.remove(this.parked.keys().next().value!, true);
    const key = randomUUID();
    const turn: ParkedTurn = { ...input, createdAt: Date.now(), timer: setTimeout(() => this.remove(key, true), Math.max(1, timeoutMs)) };
    turn.timer.unref?.();
    this.parked.set(key, turn);
  }
  claimMatching(opts: {
    accountId: string;
    model: string;
    responses: Array<Omit<GeminiFunctionResponse, "name"> & { name?: string }>;
    historyFingerprint?: string | null;
    toolsHash?: string;
    messages?: readonly TuiNormalizedMessage[] | null;
    pendingCalls?: readonly ParkedPendingCall[] | null;
  }): ParkedTurnClaim | null {
    const candidates = [...this.parked.entries()].filter(([, turn]) => turn.accountId === opts.accountId && turn.model === opts.model);
    const assigned = new Map<string, ToolResultPayload[]>();
    const seen = new Set<string>();
    const unmatchedIds: string[] = [];
    for (const response of opts.responses) {
      let matches: Array<{ key: string; id: string }> = [];
      if (response.id) {
        matches = candidates.flatMap(([key, turn]) => turn.pendingCallIds.includes(response.id!) && (!response.name || turn.pendingCallNames[response.id!] === response.name) ? [{ key, id: response.id! }] : []);
      } else if (response.name) {
        matches = candidates.flatMap(([key, turn]) => turn.pendingCallIds.filter(id => turn.pendingCallNames[id] === response.name && !seen.has(id)).map(id => ({ key, id })));
      }
      if (matches.length !== 1 || seen.has(matches[0]!.id)) { unmatchedIds.push(response.id ?? response.name ?? ''); continue; }
      const match = matches[0]!; seen.add(match.id);
      const list = assigned.get(match.key) ?? []; list.push(functionResponseToToolResult(match.id, response)); assigned.set(match.key, list);
    }
    if (assigned.size !== 1 || unmatchedIds.length) return null;
    const [key, matchedPayloads] = [...assigned.entries()][0]!;
    const turn = this.parked.get(key)!;
    const hasFingerprint = turn.historyFingerprint !== undefined || turn.toolsHash !== undefined;
    const historyMatched = !hasFingerprint || opts.historyFingerprint === turn.historyFingerprint;
    const toolsMatched = turn.toolsHash === undefined || opts.toolsHash === undefined || turn.toolsHash === opts.toolsHash;
    if (historyMatched && toolsMatched) {
      this.remove(key, false);
      return { status: 'matched', turn, matchedPayloads, unmatchedIds, matchReason: 'exact' };
    }
    if (
      toolsMatched &&
      turn.holding === true &&
      pendingCallsMatch(turn, opts.pendingCalls) &&
      isSingleContiguousHistoryCut(turn.messages, opts.messages)
    ) {
      this.remove(key, false);
      return { status: 'matched', turn, matchedPayloads, unmatchedIds, matchReason: 'history_cut' };
    }
    this.remove(key, true);
    console.warn(JSON.stringify({ event: 'tui_parked_turn_rejected', reason: 'history_changed',
      accountId: opts.accountId, model: opts.model, callIds: turn.pendingCallIds, historyMatched, toolsMatched }));
    return { status: 'history_changed' };
  }
  async disposeAccount(accountId: string): Promise<void> {
    const turns = [...this.parked.entries()].filter(([, turn]) => turn.accountId === accountId).map(([key]) => this.remove(key, false)!);
    await Promise.allSettled([...turns.map(turn => Promise.resolve().then(() => turn.dispose())),
      ...[...this.disposing].filter(([, owner]) => owner === accountId).map(([task]) => task)]);
  }
  async shutdownAll(): Promise<void> {
    const turns = [...this.parked.keys()].map(key => this.remove(key, false)!);
    await Promise.allSettled([...this.disposing.keys(), ...turns.map(turn => Promise.resolve().then(() => turn.dispose()))]);
  }
}

export interface PendingQuestion {
  accountId: string;
  model: string;
  resources: TuiTurnResources;
  prompt: AskQuestionPrompt;
  preQuestionChatKey: string;
  assistantReplyKey: string;
  dispose(): void | Promise<void>;
}
type QuestionSlot = PendingQuestion & { expiresAt: number; timer: ReturnType<typeof setTimeout> };

export class PendingQuestionManager {
  private readonly pending = new Map<string, QuestionSlot>();
  private readonly disposing = new Map<Promise<void>, string>();
  constructor(readonly maxPending = 8, readonly defaultTimeoutMs = 3_600_000) {}
  get size(): number { return this.pending.size; }
  private remove(key: string, dispose: boolean): QuestionSlot | undefined {
    const slot = this.pending.get(key);
    if (!slot) return;
    this.pending.delete(key);
    clearTimeout(slot.timer);
    if (dispose) {
      let task: Promise<void>;
      try { task = Promise.resolve(slot.dispose()).catch(() => {}); }
      catch { task = Promise.resolve(); }
      this.disposing.set(task, slot.accountId);
      void task.finally(() => this.disposing.delete(task));
    }
    return slot;
  }
  park(input: PendingQuestion, timeoutMs = this.defaultTimeoutMs): void {
    const key = this.key(input.accountId, input.model, input.preQuestionChatKey, input.assistantReplyKey);
    this.remove(key, true);
    while (this.pending.size >= Math.max(1, this.maxPending)) this.remove(this.pending.keys().next().value!, true);
    const ttl = Math.max(1, timeoutMs);
    const timer = setTimeout(() => this.remove(key, true), ttl);
    timer.unref?.();
    const entry = { ...input, expiresAt: Date.now() + ttl, timer };
    this.pending.set(key, entry);
    const cleanupExit = () => { if (this.pending.get(key) === entry) this.remove(key, true); };
    void input.resources.pty.exited.then(cleanupExit, cleanupExit);
  }
  private key(accountId: string, model: string, chatKey: string, replyKey: string): string {
    return JSON.stringify([accountId, model, chatKey, replyKey]);
  }
  claimMatching(opts: { accountId: string; model: string; messages: readonly TuiNormalizedMessage[] }): { question: PendingQuestion; userReplyText: string } | null {
    const last = opts.messages.at(-1), assistant = opts.messages.at(-2);
    if (last?.role !== 'user' || last.attachments?.length || assistant?.role !== 'assistant' || assistant.toolCalls?.length) return null;
    const key = this.key(opts.accountId, opts.model, computeChatKey(opts.messages.slice(0, -2)), computeReplyKey(assistant));
    const entry = this.pending.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now() || !entry.resources.pty.isAlive) {
      this.remove(key, true);
      return null;
    }
    this.remove(key, false);
    return { question: entry, userReplyText: last.text };
  }
  async disposeAccount(accountId: string): Promise<void> {
    for (const [key, entry] of this.pending) if (entry.accountId === accountId) this.remove(key, true);
    await Promise.all([...this.disposing].filter(([, owner]) => owner === accountId).map(([task]) => task));
  }
  async shutdownAll(): Promise<void> {
    for (const key of this.pending.keys()) this.remove(key, true);
    await Promise.all(this.disposing.keys());
  }
}
