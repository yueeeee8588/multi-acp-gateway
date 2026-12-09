import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkerError } from '../engine/errors';
import type { GeminiContent, GeminiGenerateRequest } from '../types';

type TuiAttachment = { inlineData: NonNullable<GeminiContent['parts'][number]['inlineData']> } | { fileData: unknown };
type TuiOrderedPart = { text: string } | TuiAttachment;

export interface TuiNormalizedMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  toolCalls?: unknown[];
  toolCallId?: string;
  attachments?: unknown[];
  orderedParts?: TuiOrderedPart[];
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
  return value;
}
function normalizeCall(value: unknown): unknown {
  if (typeof value === 'string') { try { return canonical(JSON.parse(value)); } catch { return value; } }
  return canonical(value);
}

export function normalizeGeminiRequestToMessages(request: GeminiGenerateRequest): TuiNormalizedMessage[] {
  const out: TuiNormalizedMessage[] = [];
  const add = (content: GeminiContent | { parts: GeminiContent['parts'] }, forceSystem = false) => {
    const role = forceSystem ? 'system' : 'role' in content && (content.role === 'system' || content.role === 'developer') ? 'system' : 'role' in content && (content.role === 'model' || content.role === 'assistant') ? 'assistant' : 'user';
    let message: TuiNormalizedMessage = { role, text: '' };
    const flush = () => { if (message.text || message.toolCalls?.length || message.attachments?.length) out.push(message); message = { role, text: '' }; };
    for (const part of content.parts ?? []) {
      if (part.functionResponse) {
        flush();
        const response = part.functionResponse as unknown as Record<string, unknown>;
        const text = JSON.stringify(canonical(response));
        out.push({ role: 'tool', text, ...(typeof response.id === 'string' ? { toolCallId: response.id } : {}), orderedParts: [{ text }] });
        continue;
      }
      if (typeof part.text === 'string' && !part.thought) {
        message.text += part.text;
        (message.orderedParts ??= []).push({ text: part.text });
      }
      if (part.functionCall) (message.toolCalls ??= []).push(normalizeCall(part.functionCall));
      const addAttachment = (attachment: TuiAttachment) => {
        (message.attachments ??= []).push(attachment);
        (message.orderedParts ??= []).push(attachment);
      };
      const media = part as typeof part & { fileData?: unknown };
      if (media.inlineData) addAttachment({ inlineData: media.inlineData });
      if (media.fileData) addAttachment({ fileData: media.fileData });
    }
    flush();
  };
  if (request.systemInstruction) add(request.systemInstruction, true);
  for (const content of request.contents ?? []) add(content);
  return out;
}

export function computeChatKey(messages: readonly TuiNormalizedMessage[]): string {
  return hash(JSON.stringify(messages.map(({ orderedParts: _orderedParts, ...m }) => ({
    ...m, role: (m.role as string) === 'developer' ? 'system' : m.role,
    ...(m.toolCalls ? { toolCalls: m.toolCalls.map(normalizeCall) } : {}),
  }))));
}
export function computeReplyKey(message: TuiNormalizedMessage): string {
  return hash(message.text.replace(/\s+/gu, ' ').trim());
}

export function extractPreToolUseHistory(messages: readonly TuiNormalizedMessage[]): TuiNormalizedMessage[] | null {
  const i = messages.findLastIndex(message => message.role === 'assistant' && !!message.toolCalls?.length);
  return i < 0 ? null : messages.slice(0, i);
}

export function isSideChannelRequest(messages: readonly TuiNormalizedMessage[], pendingMessages?: readonly TuiNormalizedMessage[], opts?: { stateless?: boolean }): boolean {
  if (opts?.stateless) return true;
  let endOfHistory = messages.length;
  while (endOfHistory > 0 && messages[endOfHistory - 1]?.role === 'user') endOfHistory--;
  const pending = pendingMessages ?? messages.slice(endOfHistory);
  if (pending.length !== 1 || pending[0]?.role !== 'user') return false;
  const text = pending[0].text.trim().replace(/^(?:#{1,4}\s*)?(?:task|instruction)\s*:\s*/iu, '');
  return /^\/btw\b/iu.test(text)
    || /^(?:please\s+)?(?:generate|create|write|return|provide|give|suggest)\b[^\n]{0,75}\b(?:title|summary)\b[^\n]{0,100}\b(?:conversation|chat|thread)\b/iu.test(text)
    || /^(?:please\s+)?summari[sz]e\s+(?:this|the|our)\s+(?:conversation|chat|thread)\b/iu.test(text)
    || /^(?:请)?(?:为|给)(?:这(?:段|个)|本次|当前|以上)(?:对话|聊天|会话)[^\n]{0,35}(?:标题|摘要|总结)/u.test(text)
    || /^(?:请)?(?:生成|创建|撰写|返回)[^\n]{0,30}(?:对话|聊天|会话)[^\n]{0,16}(?:标题|摘要|总结)/u.test(text);
}

export interface TuiNormalizedMessageSummary {
  role: 'system' | 'user' | 'assistant' | 'tool';
  text: string;
  toolCallsHash?: string;
  toolCallId?: string;
  attachmentHashes?: string[];
  exactHash: string;
}

const PLACEHOLDER_BOUNDARY_RE =
  /\s*(\[(?:REDACTED|FILTERED|MASKED|SENSITIVE|已脱敏|脱敏)[^\]]*\]|<(?:REDACTED|FILTERED|MASKED|SENSITIVE|已脱敏|脱敏)(?:\s[^>]*)?>|\*{3,})\s*/gi;
const PLACEHOLDER_DETECT_RE =
  /\[(?:REDACTED|FILTERED|MASKED|SENSITIVE|已脱敏|脱敏)[^\]]*\]|<(?:REDACTED|FILTERED|MASKED|SENSITIVE|已脱敏|脱敏)(?:\s[^>]*)?>|\*{3,}/i;

function normalizeMsgRole(role: string): 'system' | 'user' | 'assistant' | 'tool' {
  return role === 'developer' ? 'system' : (role as 'system' | 'user' | 'assistant' | 'tool');
}

function summarizeMessage(m: TuiNormalizedMessage): TuiNormalizedMessageSummary {
  const { orderedParts: _orderedParts, ...rest } = m;
  const role = normalizeMsgRole(m.role as string);
  const canonicalCalls = m.toolCalls?.length ? m.toolCalls.map(normalizeCall) : undefined;
  const exactHash = hash(JSON.stringify({
    ...rest,
    role,
    ...(canonicalCalls ? { toolCalls: canonicalCalls } : {}),
  }));
  return {
    role,
    text: m.text,
    ...(canonicalCalls ? { toolCallsHash: hash(JSON.stringify(canonicalCalls)) } : {}),
    ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
    ...(m.attachments?.length ? { attachmentHashes: m.attachments.map(a => hash(JSON.stringify(canonical(a)))) } : {}),
    exactHash,
  };
}

function isMessageSummary(v: TuiNormalizedMessage | TuiNormalizedMessageSummary): v is TuiNormalizedMessageSummary {
  return 'exactHash' in v && typeof v.exactHash === 'string';
}

function summarizeMessages(messages: readonly (TuiNormalizedMessage | TuiNormalizedMessageSummary)[]): TuiNormalizedMessageSummary[] {
  return messages.map(m => (isMessageSummary(m) ? m : summarizeMessage(m)));
}

function stringArraysEqual(a?: readonly string[], b?: readonly string[]): boolean {
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizePlaceholderText(text: string): string {
  return text.replace(PLACEHOLDER_BOUNDARY_RE, ' $1 ').trim();
}

function arePlaceholderEquivalent(savedText: string, incomingText: string): boolean {
  if (savedText === incomingText) return true;
  if (!PLACEHOLDER_DETECT_RE.test(savedText) || !PLACEHOLDER_DETECT_RE.test(incomingText)) {
    return false;
  }
  return normalizePlaceholderText(savedText) === normalizePlaceholderText(incomingText);
}

const SELF_CLOSING_LINE_RE =
  /^[ \t]*<([A-Za-z][A-Za-z0-9._:-]*)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\/>[ \t]*$/;
const SINGLE_LINE_BLOCK_RE =
  /^[ \t]*<([A-Za-z][A-Za-z0-9._:-]*)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>[\s\S]*<\/\1>[ \t]*$/;
const OPEN_BLOCK_LINE_RE =
  /^[ \t]*<([A-Za-z][A-Za-z0-9._:-]*)(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>/;

function countTagBalance(line: string, tagName: string, initialDepth = 0): { net: number; endsWithClose: boolean } | null {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tagRe = new RegExp(`<(\\/)?${escaped}(?=\\s|>|\\/>)(?:[^>"']|"[^"]*"|'[^']*')*(\\/)?>`, 'g');
  let net = initialDepth;
  let sawOpen = false;
  let lastCloseEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(line)) !== null) {
    const isClose = m[1] === '/';
    const isSelfClose = m[2] === '/';
    if (isSelfClose) continue;
    if (isClose) {
      net--;
      if (net < 0) return null;
      lastCloseEnd = m.index + m[0].length;
    } else {
      sawOpen = true;
      net++;
    }
  }
  const endsWithClose = sawOpen || lastCloseEnd >= 0
    ? lastCloseEnd >= 0 && /^[ \t]*$/.test(line.slice(lastCloseEnd))
    : false;
  return { net, endsWithClose };
}

type LineSegment =
  | { kind: 'blank' }
  | { kind: 'line'; text: string }
  | { kind: 'block'; lines: string[] };

function parseCompleteLineSegments(text: string): LineSegment[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized === '') return [];
  const lines = normalized.split('\n');
  const segments: LineSegment[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line === '') {
      segments.push({ kind: 'blank' });
      i++;
      continue;
    }
    if (SELF_CLOSING_LINE_RE.test(line)) {
      segments.push({ kind: 'block', lines: [line] });
      i++;
      continue;
    }
    const single = SINGLE_LINE_BLOCK_RE.exec(line);
    if (single) {
      const balance = countTagBalance(line, single[1]!);
      if (balance && balance.net === 0 && balance.endsWithClose) {
        segments.push({ kind: 'block', lines: [line] });
        i++;
        continue;
      }
    }
    const openMatch = OPEN_BLOCK_LINE_RE.exec(line);
    if (openMatch) {
      const tagName = openMatch[1]!;
      const firstBal = countTagBalance(line, tagName);
      if (firstBal && firstBal.net > 0) {
        let depth = firstBal.net;
        let endIdx = -1;
        for (let j = i + 1; j < lines.length; j++) {
          const bal = countTagBalance(lines[j]!, tagName, depth);
          if (!bal) break;
          depth = bal.net;
          if (depth === 0) {
            if (bal.endsWithClose) endIdx = j;
            break;
          }
        }
        if (endIdx > i) {
          segments.push({ kind: 'block', lines: lines.slice(i, endIdx + 1) });
          i = endIdx + 1;
          continue;
        }
      }
    }
    segments.push({ kind: 'line', text: line });
    i++;
  }
  return segments;
}

function matchesWithRemovedCompleteLineBlocks(savedText: string, incomingText: string): boolean {
  const segments = parseCompleteLineSegments(savedText);
  if (!segments.some(seg => seg.kind === 'block')) return false;
  const incNormalized = incomingText.replace(/\r\n?/g, '\n');
  const incLines = incNormalized === '' ? [] : incNormalized.split('\n');
  const memo = new Map<string, boolean>();

  const lineEq = (a: string, b: string) => a === b || arePlaceholderEquivalent(a, b);

  const dfs = (segIdx: number, incIdx: number, removed: boolean, canSkipBlank: boolean, pendingBlockRemoval: boolean): boolean => {
    const key = `${segIdx}:${incIdx}:${Number(removed)}:${Number(canSkipBlank)}:${Number(pendingBlockRemoval)}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let ok = false;
    if (segIdx === segments.length) {
      ok = !pendingBlockRemoval && incIdx === incLines.length && removed;
      memo.set(key, ok);
      return ok;
    }

    const seg = segments[segIdx]!;
    if (seg.kind === 'block') {
      // Option A: remove this complete-line block.
      if (dfs(segIdx + 1, incIdx, true, true, false)) {
        ok = true;
      } else if (!pendingBlockRemoval && incIdx + seg.lines.length <= incLines.length) {
        // Option B: keep this complete-line block.
        let allMatch = true;
        for (let k = 0; k < seg.lines.length; k++) {
          if (!lineEq(seg.lines[k]!, incLines[incIdx + k]!)) {
            allMatch = false;
            break;
          }
        }
        if (allMatch && dfs(segIdx + 1, incIdx + seg.lines.length, removed, false, false)) {
          ok = true;
        }
      }
    } else if (seg.kind === 'blank') {
      if (pendingBlockRemoval) {
        ok = false;
      } else {
        // Skip blank line immediately after a removed block, or skip a blank line immediately before a removed block.
        if (canSkipBlank && dfs(segIdx + 1, incIdx, removed, true, false)) {
          ok = true;
        } else if (segments[segIdx + 1]?.kind === 'block' && dfs(segIdx + 1, incIdx, removed, canSkipBlank, true)) {
          ok = true;
        } else if (incIdx < incLines.length && incLines[incIdx] === '' && dfs(segIdx + 1, incIdx + 1, removed, false, false)) {
          ok = true;
        }
      }
    } else {
      if (!pendingBlockRemoval && incIdx < incLines.length && lineEq(seg.text, incLines[incIdx]!)) {
        ok = dfs(segIdx + 1, incIdx + 1, removed, false, false);
      }
    }

    memo.set(key, ok);
    return ok;
  };

  return dfs(0, 0, false, false, false);
}

function messagesMatchConstrainedFallback(
  savedMessages: readonly TuiNormalizedMessageSummary[],
  prefix: readonly TuiNormalizedMessage[],
): boolean {
  if (!savedMessages.length || savedMessages.length !== prefix.length) return false;
  let lastBoundaryIdx = -1;
  for (let k = prefix.length - 1; k >= 0; k--) {
    const r = normalizeMsgRole(prefix[k]!.role as string);
    if (r === 'assistant' || r === 'system') {
      lastBoundaryIdx = k;
      break;
    }
  }
  for (let k = 0; k < prefix.length; k++) {
    const saved = savedMessages[k]!;
    const inc = summarizeMessage(prefix[k]!);
    if (
      saved.role !== inc.role ||
      saved.toolCallId !== inc.toolCallId ||
      saved.toolCallsHash !== inc.toolCallsHash ||
      !stringArraysEqual(saved.attachmentHashes, inc.attachmentHashes)
    ) {
      return false;
    }
    if (saved.exactHash === inc.exactHash) continue;
    if (arePlaceholderEquivalent(saved.text, inc.text)) continue;

    const isLastTurnUserOrTool =
      (saved.role === 'user' && k === prefix.length - 1 && k > lastBoundaryIdx) ||
      (saved.role === 'tool' && k > lastBoundaryIdx);
    if (!isLastTurnUserOrTool) return false;
    if (!matchesWithRemovedCompleteLineBlocks(saved.text, inc.text)) return false;
  }
  return true;
}

export interface TuiConversationEntry {
  chatKey: string; replyKey: string; conversationId: string;
  stepBaseline?: number; transcriptLine?: number; updatedAt: number;
  hitCount?: number; turnDepth?: number; lastMatchedAt?: number;
  minimalMode?: boolean;
  messages?: TuiNormalizedMessageSummary[];
}
export interface TuiConversationMatch {
  conversationId: string; pendingMessages: TuiNormalizedMessage[];
  stepBaseline?: number; transcriptLine?: number;
  entry: TuiConversationEntry;
}
interface AccountConversations { entries: TuiConversationEntry[]; trackedIds: string[] }
const KEEP_MS = 24 * 60 * 60_000;
const MAX_KEPT = 32;
const lastUsed = (e: TuiConversationEntry) => Math.max(e.updatedAt, e.lastMatchedAt ?? 0);
const mainline = (e: TuiConversationEntry) => Number((e.hitCount ?? 0) > 0 || (e.turnDepth ?? 0) >= 4);
function liveEntries(entries: TuiConversationEntry[], now = Date.now()): TuiConversationEntry[] {
  return entries.filter(e => now - lastUsed(e) < KEEP_MS);
}

export class TuiConversationStore {
  private readonly cache = new Map<string, AccountConversations>();
  private readonly dir: string;
  constructor(dataRoot: string, private readonly carryConversations = true,
    private readonly onEvict?: (accountId: string, convIds: string[]) => void) {
    this.dir = join(dataRoot, 'tui-conversations');
  }
  private file(accountId: string): string {
    if (!accountId || accountId === '.' || accountId === '..' || /[\\/\0:<>"|?*]/.test(accountId) || /[. ]$/.test(accountId)) throw new Error('Invalid account ID');
    return join(this.dir, accountId + '.json');
  }
  private load(id: string): AccountConversations {
    const cached = this.cache.get(id); if (cached) return cached;
    let data: unknown;
    try { data = JSON.parse(readFileSync(this.file(id), 'utf8')); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    const record = data && typeof data === 'object' ? data as Partial<AccountConversations> : undefined;
    const rawEntries: unknown[] = Array.isArray(data) ? data : Array.isArray(record?.entries) ? record.entries : [];
    const entries = rawEntries.filter((value): value is TuiConversationEntry => {
      const e = value as Partial<TuiConversationEntry> | null;
      return !!e && typeof e.conversationId === 'string' && typeof e.updatedAt === 'number'
        && Number.isFinite(e.updatedAt) && typeof e.chatKey === 'string' && typeof e.replyKey === 'string';
    });
    const priorIds = Array.isArray(record?.trackedIds) ? record.trackedIds.filter(id => typeof id === 'string') : [];
    const trackedIds = [...new Set([...priorIds, ...entries.map(e => e.conversationId)])];
    const state = { entries, trackedIds };
    this.cache.set(id, state);
    return state;
  }
  private persist(id: string, state: AccountConversations): void {
    const file = this.file(id); mkdirSync(this.dir, { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    const diskState: AccountConversations = {
      entries: state.entries.map(({ messages: _messages, ...rest }) => rest),
      trackedIds: state.trackedIds,
    };
    try { writeFileSync(temp, JSON.stringify(diskState), { mode: 0o600 }); renameSync(temp, file); }
    finally { try { unlinkSync(temp); } catch {} }
    this.cache.set(id, state);
  }
  private commit(id: string, previous: AccountConversations, entries: TuiConversationEntry[], trackedIds = previous.trackedIds, removed = previous.entries): void {
    this.persist(id, { entries, trackedIds });
    if (!this.onEvict) return;
    const kept = new Set(entries.map(e => e.conversationId));
    const evicted = [...new Set(removed.map(e => e.conversationId))].filter(convId => !kept.has(convId));
    if (evicted.length) this.onEvict(id, evicted);
  }
  private prune(id: string): AccountConversations {
    const previous = this.load(id);
    const entries = liveEntries(previous.entries);
    if (entries.length === previous.entries.length) return previous;
    this.commit(id, previous, entries);
    return this.load(id);
  }
  getKeptConversationIds(accountId: string): string[] {
    return [...new Set(this.prune(accountId).entries.map(e => e.conversationId))];
  }
  getTrackedTuiIds(accountId: string): string[] {
    return [...this.prune(accountId).trackedIds];
  }
  /** Record ownership even when a turn ends before a reusable reply is saved. */
  trackConversation(accountId: string, conversationId: string): void {
    const state = this.load(accountId);
    if (!state.trackedIds.includes(conversationId)) {
      this.persist(accountId, { ...state, trackedIds: [...state.trackedIds, conversationId] });
    }
  }
  takeMatchingConversation(accountId: string, messages: TuiNormalizedMessage[], opts?: { minimalMode?: boolean }): TuiConversationMatch | null {
    if (!this.carryConversations) return null;
    const state = this.prune(accountId);
    // Only a terminal run of user messages may follow the assistant anchor.
    let i = messages.length - 1;
    while (i >= 0 && messages[i]!.role === 'user') i--;
    const anchor = messages[i];
    if (i === messages.length - 1 || anchor?.role !== 'assistant' || anchor.toolCalls?.length) return null;
    const prefix = messages.slice(0, i);
    const chatKey = computeChatKey(prefix), replyKey = computeReplyKey(anchor);
    let index = state.entries.findIndex(e => e.chatKey === chatKey && e.replyKey === replyKey
      && (opts?.minimalMode === undefined || Boolean(e.minimalMode) === opts.minimalMode));
    if (index < 0) {
      index = state.entries.findIndex(e => e.replyKey === replyKey
        && (opts?.minimalMode === undefined || Boolean(e.minimalMode) === opts.minimalMode)
        && Array.isArray(e.messages)
        && messagesMatchConstrainedFallback(e.messages, prefix));
    }
    if (index < 0) return null;
    const previous = state.entries[index]!;
    const entry = { ...previous, hitCount: (previous.hitCount ?? 0) + 1, lastMatchedAt: Date.now() };
    this.persist(accountId, { ...state, entries: state.entries.map((e, j) => j === index ? entry : e) });
    return { conversationId: entry.conversationId, pendingMessages: messages.slice(i + 1),
      stepBaseline: entry.stepBaseline, transcriptLine: entry.transcriptLine, entry };
  }
  invalidateConversation(accountId: string, conversationId: string): void {
    const state = this.load(accountId);
    const remaining = state.entries.filter(e => e.conversationId !== conversationId);
    if (remaining.length !== state.entries.length) this.commit(accountId, state, remaining);
  }
  saveConversation(accountId: string, entry: TuiConversationEntry, messages?: readonly TuiNormalizedMessage[]): void {
    const withSummaries = messages
      ? { ...entry, messages: summarizeMessages(messages) }
      : entry.messages
        ? { ...entry, messages: summarizeMessages(entry.messages as readonly (TuiNormalizedMessage | TuiNormalizedMessageSummary)[]) }
        : entry;
    this.save(accountId, withSummaries, false);
  }
  restoreConversation(accountId: string, entry: TuiConversationEntry): void { this.save(accountId, entry, true); }
  private save(accountId: string, entry: TuiConversationEntry, restoring: boolean): void {
    const state = this.load(accountId);
    const same = (e: TuiConversationEntry) => e.chatKey === entry.chatKey && e.replyKey === entry.replyKey
      && Boolean(e.minimalMode) === Boolean(entry.minimalMode);
    const now = Date.now();
    const live = liveEntries(state.entries, now);
    const previous = live.find(same);
    const trackedIds = [...new Set([...state.trackedIds, entry.conversationId])];
    const preservedMessages = entry.messages ?? (previous?.chatKey === entry.chatKey ? previous.messages : undefined);
    const recent = now - lastUsed(entry) >= KEEP_MS || (restoring && previous && previous.updatedAt >= entry.updatedAt)
      ? live : [{
        ...entry,
        ...(preservedMessages ? { messages: preservedMessages } : {}),
        hitCount: Math.max(entry.hitCount ?? 0, previous?.hitCount ?? 0),
        lastMatchedAt: Math.max(entry.lastMatchedAt ?? 0, previous?.lastMatchedAt ?? 0) || undefined,
      }, ...live.filter(e => !same(e))];
    const counts = new Map<string, number>();
    const entries = recent.sort((a, b) => b.updatedAt - a.updatedAt).filter(e => {
      const count = (counts.get(e.conversationId) ?? 0) + 1;
      counts.set(e.conversationId, count);
      return count <= 6;
    }).sort((a, b) => mainline(b) - mainline(a) || lastUsed(b) - lastUsed(a)).slice(0, MAX_KEPT);
    this.commit(accountId, state, entries, trackedIds, [...state.entries, entry]);
  }
}
const OMITTED = '[Earlier conversation history omitted due to context budget]';
const OVERFLOW_PROMPT = 'Read the complete request from the provided attachment file before responding.';
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

export interface TuiMediaSlot {
  kind: 'image' | 'video';
  index: number;
  mimeType: string;
  attachment: TuiAttachment;
  /** Content digest when bytes are supplied inline. Remote file references are not fetched. */
  sha256?: string;
}
interface PromptMedia {
  kind: TuiMediaSlot['kind'];
  mimeType: string;
  attachment: TuiAttachment;
}
function promptMedia(attachment: unknown): PromptMedia | undefined {
  if (!attachment || typeof attachment !== 'object') return;
  const { inlineData, fileData } = attachment as {
    inlineData?: { mimeType?: unknown }; fileData?: { mimeType?: unknown };
  };
  const rawMime = inlineData?.mimeType ?? fileData?.mimeType;
  if (typeof rawMime !== 'string') return;
  const mimeType = rawMime.split(';')[0]!.trim().toLowerCase();
  const kind = mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('video/') ? 'video' : undefined;
  if (kind) return { kind, mimeType, attachment: attachment as TuiAttachment };
}
const mediaMark = (kind: PromptMedia['kind'], index: number) =>
  '[' + (kind === 'image' ? 'Image' : 'Video') + ' ' + index + ']';

interface NormalizedCallMeta {
  id?: string;
  name: string;
  argsJson: string;
}

function extractCallMeta(call: unknown): NormalizedCallMeta {
  if (!call || typeof call !== 'object') return { name: 'a_tool', argsJson: '{}' };
  const record = call as Record<string, unknown>;
  const fn = record.function && typeof record.function === 'object' ? (record.function as Record<string, unknown>) : undefined;
  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : undefined;
  const rawName = typeof record.name === 'string' ? record.name : typeof fn?.name === 'string' ? fn.name : '';
  const name = rawName.trim() || 'a_tool';
  const rawArgs = record.args !== undefined ? record.args : record.arguments !== undefined ? record.arguments : fn?.arguments;
  let argsJson = '{}';
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed) {
      try { argsJson = JSON.stringify(canonical(JSON.parse(trimmed))); } catch { argsJson = trimmed; }
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    argsJson = JSON.stringify(canonical(rawArgs));
  }
  return { ...(id ? { id } : {}), name, argsJson };
}

function parseToolMeta(message: TuiNormalizedMessage): { id?: string; name?: string; isError: boolean } {
  let id = message.toolCallId;
  let name: string | undefined;
  let isError = false;
  try {
    const parsed = JSON.parse(message.text) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object') {
      if (!id && typeof parsed.id === 'string') id = parsed.id;
      if (typeof parsed.name === 'string') name = parsed.name;
      const resp = parsed.response && typeof parsed.response === 'object' ? (parsed.response as Record<string, unknown>) : parsed;
      isError = resp.is_error === true || resp.isError === true || parsed.is_error === true || parsed.isError === true;
    }
  } catch {
    // Plain text tool message.
  }
  return { id, name, isError };
}

function buildToolContext(messages: readonly TuiNormalizedMessage[]) {
  const byId = new Map<string, NormalizedCallMeta>();
  const answeredIds = new Set<string>();
  const answeredNames = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      for (const raw of m.toolCalls) {
        const meta = extractCallMeta(raw);
        if (meta.id) byId.set(meta.id, meta);
      }
    } else if (m.role === 'tool') {
      const toolMeta = parseToolMeta(m);
      if (toolMeta.id) answeredIds.add(toolMeta.id);
      if (toolMeta.name) answeredNames.add(toolMeta.name);
    }
  }
  return { byId, answeredIds, answeredNames };
}

function formatCallSummary(meta: NormalizedCallMeta): string {
  return `the assistant's call ${meta.name} ${meta.argsJson} (${meta.id ?? 'no id'})`;
}

function promptBlock(message: TuiNormalizedMessage, owedPrefix = '', toolCtx?: ReturnType<typeof buildToolContext>) {
  const parts: Array<string | PromptMedia> = [];
  const withAttachments = !!message.attachments?.length;
  if (owedPrefix) parts.push(owedPrefix);
  if (message.role === 'tool' && toolCtx && !message.text.startsWith('[result of ') && !message.text.startsWith('[error result of ')) {
    const toolMeta = parseToolMeta(message);
    const callMeta = toolMeta.id ? toolCtx.byId.get(toolMeta.id) : undefined;
    const status = toolMeta.isError ? 'error result' : 'result';
    const target = callMeta ? formatCallSummary(callMeta) : (toolMeta.id ?? toolMeta.name ?? 'a call');
    parts.push(`[${status} of ${target}]\n`);
  }
  if (message.orderedParts) {
    for (const part of message.orderedParts) {
      if ('text' in part) parts.push(part.text);
      // Keep the legacy caller's ability to delegate attachment rendering by
      // omitting attachments from its normalized message.
      else if (withAttachments) {
        const media = promptMedia(part); if (media) parts.push(media);
      }
    }
  } else {
    parts.push(message.text);
    for (const attachment of message.attachments ?? []) {
      const media = promptMedia(attachment);
      if (media) { if (message.text || parts.length > 1) parts.push('\n'); parts.push(media); }
    }
  }
  // Never serialize assistant toolCalls as pseudo-calls or raw JSON in [assistant]
  // turns during replay, so the model does not imitate tool call text (upstream #2023).
  const hasContent = parts.some(part => typeof part !== 'string' || part.length > 0);
  const empty = message.role === 'assistant' && !hasContent;
  const header = '[' + message.role + ']\n';
  const minBytes = empty ? 0 : bytes(header) + parts.reduce((total, part) => total + bytes(typeof part === 'string' ? part : mediaMark(part.kind, 1)), 0);
  return { header, parts, minBytes, empty, bareUser: message.role === 'user' && !message.toolCalls?.length && !owedPrefix };
}

export interface TuiBudgetedPrompt {
  prompt: string;
  overflowText?: string;
  selectedMessages: TuiNormalizedMessage[];
  mediaSlots: TuiMediaSlot[];
}
export function fitPromptToBudget(opts: { messages: TuiNormalizedMessage[]; maxBytes?: number; allowOverflowFile?: boolean }): TuiBudgetedPrompt {
  const max = Math.min(opts.maxBytes ?? 180_000, 180_000);
  const toolCtx = buildToolContext(opts.messages);
  let owed: string[] = [];
  const blocks = opts.messages.map((message) => {
    if (message.role === 'assistant') {
      const block = promptBlock(message);
      if (message.toolCalls?.length) {
        for (const raw of message.toolCalls) {
          const meta = extractCallMeta(raw);
          const answered = meta.id ? toolCtx.answeredIds.has(meta.id) : toolCtx.answeredNames.has(meta.name);
          if (!answered) owed.push(`[${formatCallSummary(meta)} has no result]`);
        }
      }
      return block;
    }
    const prefix = owed.length ? owed.join('\n') + '\n' : '';
    owed = [];
    return promptBlock(message, prefix, toolCtx);
  });
  const trailingOwed = owed.length ? owed.join('\n') : '';
  const last = blocks.length - 1;
  const selected = new Set<number>();
  let total = 0, visibleSelected = 0, omittedRuns = last >= 0 ? 1 : 0;
  const select = (i: number, keep: boolean) => {
    const adjacentOmitted = Number(i > 0 && !selected.has(i - 1)) + Number(i < last && !selected.has(i + 1));
    const sign = keep ? 1 : -1;
    omittedRuns += sign * (adjacentOmitted - 1);
    total += sign * blocks[i]!.minBytes;
    if (!blocks[i]!.empty) visibleSelected += sign;
    if (keep) selected.add(i); else selected.delete(i);
  };
  const isBare = () => {
    if (visibleSelected !== 1) return false;
    for (const idx of selected) {
      if (!blocks[idx]!.empty) return blocks[idx]!.bareUser;
    }
    return false;
  };
  const trailingOwedBytes = trailingOwed ? bytes('[tool]\n' + trailingOwed) + (visibleSelected > 0 ? 2 : 0) : 0;
  const estimate = () => total + trailingOwedBytes + omittedRuns * bytes(OMITTED) + 2 * Math.max(0, visibleSelected + omittedRuns - 1)
    - (isBare() ? bytes('[user]\n') : 0);

  // Weigh only text, headers and the shortest possible media markers. No
  // attachment bytes are decoded or hashed until the kept indices are known.
  const nonEmptyCount = blocks.filter(b => !b.empty).length;
  const allBytes = blocks.reduce((sum, block) => sum + block.minBytes, 0) + trailingOwedBytes + 2 * Math.max(0, nonEmptyCount - 1)
    - (nonEmptyCount === 1 && blocks.find(b => !b.empty)?.bareUser ? bytes('[user]\n') : 0);
  const mandatory = (i: number) => i === last || opts.messages[i]!.role === 'system' || blocks[i]!.empty;
  for (let i = 0; i <= last; i++) if (allBytes <= max || mandatory(i)) select(i, true);
  for (let i = last - 1; i >= 0; i--) {
    if (selected.has(i)) continue;
    select(i, true);
    if (estimate() > max) select(i, false);
  }

  const digests = new WeakMap<PromptMedia, string>();
  const render = (): TuiBudgetedPrompt => {
    const mediaSlots: TuiMediaSlot[] = [], seen = new Map<string, TuiMediaSlot>();
    const nextIndex = { image: 1, video: 1 };
    const mark = (media: PromptMedia) => {
      const { kind, mimeType, attachment } = media;
      const data = 'inlineData' in attachment ? attachment.inlineData?.data : undefined;
      const uri = 'fileData' in attachment ? (attachment.fileData as { fileUri?: unknown } | null)?.fileUri : undefined;
      if (typeof data !== 'string' && typeof uri !== 'string') return '';
      let sha256 = digests.get(media);
      if (sha256 === undefined && typeof data === 'string') {
        sha256 = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex');
        digests.set(media, sha256);
      }
      // Each media kind has its own index space; URI identity is not a content hash.
      const key = kind + (sha256 === undefined ? ':uri:' + uri : ':sha256:' + sha256);
      let slot = seen.get(key);
      if (!slot) {
        slot = { kind, index: nextIndex[kind]++, mimeType, attachment, ...(sha256 !== undefined ? { sha256 } : {}) };
        seen.set(key, slot); mediaSlots.push(slot);
      }
      return mediaMark(kind, slot.index);
    };
    const bare = isBare();
    const chunks: string[] = [], selectedMessages: TuiNormalizedMessage[] = [];
    let inGap = false;
    for (let i = 0; i <= last; i++) {
      if (!selected.has(i)) {
        if (!inGap) chunks.push(OMITTED);
        inGap = true;
        continue;
      }
      inGap = false;
      selectedMessages.push(opts.messages[i]!);
      if (blocks[i]!.empty) continue;
      const { header, parts } = blocks[i]!;
      chunks.push((bare ? '' : header) + parts.map(part => typeof part === 'string' ? part : mark(part)).join(''));
    }
    if (trailingOwed) chunks.push('[tool]\n' + trailingOwed);
    return { prompt: chunks.join('\n\n'), selectedMessages, mediaSlots };
  };

  let result = render();
  // More than nine unique items of either kind can grow the exact marker
  // sizes. Re-render after trimming old optional history to renumber media.
  for (let i = 0; bytes(result.prompt) > max && i < last; i++) {
    if (selected.has(i) && !mandatory(i)) { select(i, false); result = render(); }
  }
  if (bytes(result.prompt) <= max) return result;
  if (opts.allowOverflowFile && bytes(OVERFLOW_PROMPT) <= max) {
    // An overflow file represents the complete request, so its media and
    // selected messages correspond to all messages rather than a truncated prompt.
    for (let i = 0; i <= last; i++) if (!selected.has(i)) select(i, true);
    const complete = render();
    return { ...complete, prompt: OVERFLOW_PROMPT, overflowText: complete.prompt };
  }
  throw new WorkerError('Prompt exceeds TUI 180KB single-message limit', { code: 'SOFT_ERROR', upstreamStatus: 400 });
}

const CALLED_PREFIX = '[called ';
const CALLED_LINE_RE = /^\[called ([A-Za-z0-9_.:-]+) (\{.*\}) as [A-Za-z0-9_.:-]{1,128}\]$/;

export interface RecoveredTextToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

function hasUnclosedFence(lines: readonly string[]): boolean {
  let openFence: { char: string; len: number } | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    const marker = m[1]!;
    const rest = m[2] ?? '';
    if (!openFence) {
      if (marker[0] === '`' && rest.includes('`')) continue;
      openFence = { char: marker[0]!, len: marker.length };
    } else if (marker[0] === openFence.char && marker.length >= openFence.len && /^\s*$/.test(rest)) {
      openFence = null;
    }
  }
  return openFence !== null;
}

/**
 * Upstream v0.1.33 (#2023): Recover trailing `[called <name> <json> as <id>]` lines
 * as real tool calls only when every trailing line strictly matches an offered tool
 * with a valid JSON object payload and is not inside prose or a code fence.
 */
export function extractTrailingTextToolCalls(
  text: string,
  offeredToolNames: ReadonlySet<string>,
  parallel = true,
): { text: string; calls: RecoveredTextToolCall[] } | null {
  if (!offeredToolNames.size || typeof text !== 'string') return null;
  const lines = text.trimEnd().split('\n');
  const calls: RecoveredTextToolCall[] = [];
  while (lines.length) {
    const line = lines.at(-1)!.replace(/\r$/, '');
    const m = CALLED_LINE_RE.exec(line);
    if (!m) break;
    const name = m[1]!;
    if (!offeredToolNames.has(name)) return null;
    let args: unknown;
    try { args = JSON.parse(m[2]!); } catch { return null; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    calls.unshift({ id: `fc_${randomBytes(12).toString('hex')}`, name, args: args as Record<string, unknown> });
    lines.pop();
  }
  if (!calls.length || lines.at(-1)?.replace(/\r$/, '').startsWith(CALLED_PREFIX)) return null;
  if (!parallel && calls.length > 1) return null;
  if (hasUnclosedFence(lines)) return null;
  return { text: lines.join('\n').trimEnd(), calls };
}

/**
 * Upstream v0.1.33 (#2023): Offset before trailing lines that are or may become
 * `[called ...]` pseudo-calls, plus preceding whitespace, held back while streaming.
 */
export function heldFromTrailingToolCalls(text: string): number {
  let at = text.length;
  let end = text.length;
  for (;;) {
    const start = text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(start, end).replace(/\r$/, '');
    const maybe = end === text.length
      ? line.startsWith(CALLED_PREFIX) || CALLED_PREFIX.startsWith(line)
      : line.startsWith(CALLED_PREFIX);
    if (!maybe) break;
    at = start;
    if (start === 0) break;
    end = start - 1;
  }
  while (at > 0 && /\s/.test(text[at - 1]!)) at--;
  return at;
}
