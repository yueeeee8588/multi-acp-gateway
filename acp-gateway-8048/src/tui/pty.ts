import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export interface ApprovalPromptMatch { snippet: string; denyOptionIndex?: number }
export interface AskQuestionPrompt {
  questionHeader?: string;
  questionText: string;
  options: Array<{ index: number; label: string; isWriteIn: boolean }>;
  rawSnippet: string;
}
export type TuiInteraction =
  | { kind: 'workspaceTrust'; snippet: string }
  | { kind: 'approval'; match: ApprovalPromptMatch }
  | { kind: 'askQuestion'; prompt: AskQuestionPrompt };
export interface TuiInteractionOptions {
  askQuestionDebounceMs?: number;
  ignoreAskQuestion?: AskQuestionPrompt;
  minRevision?: number;
  shouldDeferIdle?: () => boolean;
}
export class WorkspaceTrustPromptError extends Error {
  constructor(readonly snippet: string) {
    super('TUI workspace trust prompt detected; workspace is not trusted');
  }
}

export type TuiPtyStage =
  | "boot"
  | "media"
  | "submit"
  | "wait_activity"
  | "wait_idle"
  | "wait_interaction"
  | "wait_trust";

export class TuiPtyExitError extends Error {
  readonly stage: TuiPtyStage;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly processError?: unknown;

  constructor(stage: TuiPtyStage, exitCode: number | null, signal: string | null, processError?: unknown) {
    super(`TUI process exited during ${stage} (code=${exitCode ?? "null"}, signal=${signal ?? "none"})`);
    this.name = "TuiPtyExitError";
    this.stage = stage;
    this.exitCode = exitCode;
    this.signal = signal;
    this.processError = processError;
  }
}

export class TuiPtyTimeoutError extends Error {
  readonly stage: TuiPtyStage;
  readonly timeoutMs: number;

  constructor(stage: TuiPtyStage, timeoutMs: number) {
    super(`TUI wait timed out during ${stage} after ${timeoutMs}ms`);
    this.name = "TuiPtyTimeoutError";
    this.stage = stage;
    this.timeoutMs = timeoutMs;
  }
}

export class TuiPtyCancelledError extends Error {
  readonly stage: TuiPtyStage;

  constructor(stage: TuiPtyStage, cause?: unknown) {
    super(`TUI wait cancelled during ${stage}`, cause !== undefined ? { cause } : undefined);
    this.name = "TuiPtyCancelledError";
    this.stage = stage;
  }
}

// Strip dialog borders/selection markers, not punctuation inside a question.
const dialogLine = (line: string) => line.trim().replace(/^[│┃║╎│▏>❯›►▶●○◆◇*\s]+|[│┃║╎▏\s]+$/gu, '');
const dialogOption = /^(\d+)[.)]\s+(.+)$/u;
const questionHeader = /^Question\s+\d+\s*\/\s*\d+\b/iu;
const writeInOption = /\bwrite[ -]?in\b|^other\s*\(\s*typ(?:e|ing)\b/iu;
const trustTitle = /^(?:Trust this folder|Do you trust the files in this|Trust (?:this )?workspace)\b/iu;
const trustChoice = /^(?:\d+[.)]\s+)?Yes,?\s+trust this folder\b/iu;
const approvalTitle = /^(?:(?:Allow access|Allow once|Allow always|Permission required)\b|Approve\s+\S)/iu;
const approvalYes = /^yes\b|^allow\s+(?:once|always|access)\b/iu;
const approvalNo = /^(?:no|deny|cancel|reject|decline)\b|^do not (?:allow|approve|run|execute)\b/iu;
const approvesInDisguise = /\b(?:always allow|allow always|never ask|no further (?:prompts|confirmations)|auto[- ]approve)\b/iu;
const warningHeader = /^\s*(?:[│┃║╎▏]\s*)?⚠/u;
const codeFence = /^\s*(`{3,}|~{3,})/u;
const warningBorder = /^\s*[│┃║╎▏]/u;
const noticeHeader = /^\s*(?:[│┃║╎▏]\s*)?⚠\S*\s*(?:sign-in update needed|update available|.*now available!)/iu;
const noticeKeywords = /sign-in update needed|update available|now available!/iu;
const fatalWarningTerms = /eligibility check failed|model\s+\S+\s+is not recognized|\b(?:429|401|403|503)\b|quota|rate limit|resource_exhausted|permission_denied|unauthenticated|validation_required|account_disabled|failed_precondition|user location is not supported|not currently available in your location|#3501|valid license|content safety|blocked by|credits|overloaded|high traffic|terms of service|\bdisabled\b|verification required|authentication expired/iu;
const noticeLinkLine = /^[A-Z][A-Za-z ]{0,40}:\s*https?:\/\/\S+$/u;
const noticeIdLine = /^Error ID:\s*[\w-]+$/iu;
const noticeRetriesLine = /^Output retries exhausted after \d+ attempts?\.?$/iu;
const surveyHeader = /^How(?:'s|’s|\s+is)\s+(?:the\s+CLI\s+experience\s+so\s+far|agy\s+doing)\b/iu;
const surveyBracketOptions = /^(?:\[\d+\]\s*[A-Za-z]+\s*){2,}$/u;
const surveyColonOptions = /^(?:\d+:\s*[A-Za-z][A-Za-z -]*\s*){2,}$/u;
const surveyColonRating = /^\d+:\s*(?:Good|Fine|Okay|Ok|Great|Bad|Poor|Meh|Skip|Dismiss)\b.*$/iu;
const surveyAnyOption = /^(?:\[\d+\]|\d+[:.)])\s+\S/u;

const stripWarningBorder = (line: string): string => line.trim().replace(/^[│┃║╎▏]\s*|[│┃║╎▏\s]+$/gu, "");
const isNoticeTailLine = (line: string): boolean => {
  const plain = stripWarningBorder(line);
  return noticeLinkLine.test(plain) || noticeIdLine.test(plain) || noticeRetriesLine.test(plain);
};
const isNoticeTerminalLine = (line: string): boolean => {
  const plain = stripWarningBorder(line);
  return noticeIdLine.test(plain) || noticeRetriesLine.test(plain);
};
const isSurveyLine = (plain: string, inSurvey: boolean): boolean => {
  if (!plain) return false;
  if (surveyHeader.test(plain)) return true;
  if (surveyBracketOptions.test(plain) || surveyColonOptions.test(plain) || surveyColonRating.test(plain)) return true;
  return inSurvey && surveyAnyOption.test(plain);
};

export const PASTE_LINES = 20;
export const WIN32_INPUT_BLOCK = 256;

export function pastedPaths(files: readonly string[], platform: NodeJS.Platform = process.platform): string {
  return files.map((f) => {
    if (!/[\s'"\\]/.test(f) || (platform === "win32" && !/[\s'"]/.test(f))) return f;
    return platform === "win32" ? `"${f}"` : `'${f.replace(/'/g, `'\\''`)}'`;
  }).join("\n");
}

export function win32KeyEvent(code: number, pad = 0): string {
  const params = ["0", "0", String(code), "1", "0", "1"];
  const slots = [0, 1, 3, 4, 5] as const;
  for (let i = 0; i < pad; i++) {
    const slot = slots[i % slots.length]!;
    params[slot] = "0" + params[slot];
  }
  return `\x1b[${params.join(";")}_`;
}

export function attachmentPaste(files: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const paste = `\x1b[200~${pastedPaths(files, platform)}\x1b[201~`;
  if (platform !== "win32") return paste;
  // ConPTY drops bracketed-paste markers from ordinary VT input; Win32 input
  // mode sends each UTF-16 code unit as a Unicode key-down event, and padding
  // parameters (never Uc, never the last record) aligns every record to 256B (#1967, #2072).
  let input = "";
  let block = 0;
  for (let i = 0; i < paste.length; i++) {
    const code = paste.charCodeAt(i);
    const rec = win32KeyEvent(code);
    const nextLen = i + 1 < paste.length ? win32KeyEvent(paste.charCodeAt(i + 1)).length : 0;
    if (nextLen && block + rec.length + nextLen > WIN32_INPUT_BLOCK) {
      input += win32KeyEvent(code, WIN32_INPUT_BLOCK - block - rec.length);
      block = 0;
    } else {
      input += rec;
      block = (block + rec.length) % WIN32_INPUT_BLOCK;
    }
  }
  return input;
}

export function attachmentPastes(files: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const out: string[] = [];
  for (let i = 0; i < files.length; i += PASTE_LINES) {
    out.push(attachmentPaste(files.slice(i, i + PASTE_LINES), platform));
  }
  return out;
}

/** Small, stateful screen emulator for the CLI's redraw-oriented output. */
export class VtScreen {
  private cells: string[][];
  private row = 0;
  private col = 0;
  private savedRow = 0;
  private savedCol = 0;
  private pending = "";
  private alternate: { cells: string[][]; row: number; col: number } | undefined;
  private _revision = 0;

  get revision(): number {
    return this._revision;
  }

  constructor(public readonly cols = 200, public readonly rows = 50) {
    if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) throw new RangeError("Invalid terminal dimensions");
    this.cells = this.blank();
  }
  private blank(): string[][] { return Array.from({ length: this.rows }, () => Array(this.cols).fill(" ")); }
  private clamp(): void { this.row = Math.max(0, Math.min(this.rows - 1, this.row)); this.col = Math.max(0, Math.min(this.cols - 1, this.col)); }
  private newline(): void {
    if (this.row === this.rows - 1) { this.cells.shift(); this.cells.push(Array(this.cols).fill(" ")); }
    else this.row++;
  }
  private eraseRow(row: number, from: number, to: number): void {
    for (let c = Math.max(0, from); c <= Math.min(this.cols - 1, to); c++) this.cells[row][c] = " ";
  }
  private csi(raw: string, final: string): void {
    if (raw.startsWith("?")) {
      if (raw.slice(1).split(";").includes("1049")) {
        if (final === "h" && !this.alternate) { this.alternate = { cells: this.cells, row: this.row, col: this.col }; this.cells = this.blank(); this.row = this.col = 0; }
        if (final === "l" && this.alternate) { const prev = this.alternate; this.cells = prev.cells; this.row = prev.row; this.col = prev.col; this.alternate = undefined; }
      }
      return;
    }
    const p = raw.split(";").map(x => Number.parseInt(x, 10) || 0);
    const n = (i: number) => p[i] || 1;
    switch (final) {
      case "H": case "f": this.row = n(0) - 1; this.col = n(1) - 1; break;
      case "A": this.row -= n(0); break; case "B": this.row += n(0); break;
      case "C": this.col += n(0); break; case "D": this.col -= n(0); break;
      case "G": this.col = n(0) - 1; break; case "d": this.row = n(0) - 1; break;
      case "s": this.savedRow = this.row; this.savedCol = this.col; break;
      case "u": this.row = this.savedRow; this.col = this.savedCol; break;
      case "J":
        if (p[0] === 2) this.cells = this.blank();
        else if (p[0] === 1) { for (let r = 0; r < this.row; r++) this.eraseRow(r, 0, this.cols - 1); this.eraseRow(this.row, 0, this.col); }
        else if (p[0] === 0) { this.eraseRow(this.row, this.col, this.cols - 1); for (let r = this.row + 1; r < this.rows; r++) this.eraseRow(r, 0, this.cols - 1); }
        break;
      case "K": if (p[0] === 2) this.eraseRow(this.row, 0, this.cols - 1); else if (p[0] === 1) this.eraseRow(this.row, 0, this.col); else if (p[0] === 0) this.eraseRow(this.row, this.col, this.cols - 1); break;
    }
    this.clamp();
  }
  feed(chunk: string): void {
    if (chunk.length > 0) this._revision++;
    const input = this.pending + chunk; this.pending = "";
    for (let i = 0; i < input.length;) {
      const ch = input[i];
      if (ch === "\x1b") {
        if (i + 1 >= input.length) { this.pending = input.slice(i); break; }
        if (input[i + 1] === "[") {
          let end = i + 2; while (end < input.length && !(input.charCodeAt(end) >= 0x40 && input.charCodeAt(end) <= 0x7e)) end++;
          if (end === input.length) { this.pending = input.slice(i).slice(-4096); break; }
          this.csi(input.slice(i + 2, end), input[end]); i = end + 1; continue;
        }
        if (input[i + 1] === "]") {
          let end = i + 2;
          while (end < input.length && input[end] !== "\x07" && !(input[end] === "\x1b" && input[end + 1] === "\\")) end++;
          if (end >= input.length) { this.pending = input.slice(i).slice(-4096); break; }
          i = end + (input[end] === "\x07" ? 1 : 2); continue;
        }
        if (input[i + 1] === "7") { this.savedRow = this.row; this.savedCol = this.col; }
        else if (input[i + 1] === "8") { this.row = this.savedRow; this.col = this.savedCol; this.clamp(); }
        i += 2; continue;
      }
      if (ch === "\r") this.col = 0;
      else if (ch === "\n") this.newline();
      else if (ch === "\b") this.col = Math.max(0, this.col - 1);
      else if (ch === "\t") this.col = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8);
      else if (ch >= " " && ch !== "\x7f") {
        const cp = input.codePointAt(i)!; const char = String.fromCodePoint(cp);
        const wide = cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd));
        if (this.col >= this.cols || (wide && this.col === this.cols - 1)) { this.col = 0; this.newline(); }
        this.cells[this.row][this.col++] = char;
        if (wide && this.col < this.cols) this.cells[this.row][this.col++] = "";
        i += char.length; continue;
      }
      i++;
    }
  }
  getLines(): string[] { return this.cells.map(row => row.join("").replace(/\s+$/u, "")); }
  getScreenText(): string { return this.getLines().join("\n"); }
  private nonEmptyLines(): string[] {
    return this.getLines().filter(line => line.trim().length > 0);
  }
  private footerLines(): string[] {
    const nonEmpty = this.nonEmptyLines();
    const tail12 = nonEmpty.slice(-12);
    const sepIdx = tail12.findLastIndex(line => /^[─━═-]{3,}$/u.test(line.trim()));
    if (sepIdx >= 0 && sepIdx < tail12.length - 1) {
      return tail12.slice(sepIdx + 1);
    }
    return nonEmpty.slice(-3);
  }
  isReady(): boolean {
    const s = this.footerLines().join("\n").toLowerCase();
    return s.includes("? for shortcuts") && !s.includes("esc to cancel");
  }
  isBusy(): boolean {
    return this.footerLines().join("\n").toLowerCase().includes("esc to cancel");
  }
  private stripSurveyDialogLines(lines: string[]): string[] {
    const out: string[] = [];
    let inSurvey = false;
    for (const line of lines) {
      if (isSurveyLine(line, inSurvey)) {
        inSurvey = true;
        continue;
      }
      inSurvey = false;
      out.push(line);
    }
    return out;
  }
  private dialogLines(): string[] {
    const outsideCodeFence: string[] = [];
    let inFence = false;
    for (const rawLine of this.getLines()) {
      const trimmed = rawLine.trim();
      if (/^```/.test(trimmed)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && trimmed.length > 0) {
        outsideCodeFence.push(rawLine);
      }
    }
    return this.stripSurveyDialogLines(
      outsideCodeFence
        .slice(-24)
        .map(dialogLine)
        .filter(line => line && !/^[─━═┌┐└┘╭╮╰╯─+┏┓┗┛ -]+$/u.test(line)),
    );
  }
  detectWorkspaceTrustPrompt(): string | null {
    const lines = this.dialogLines();
    const at = lines.findLastIndex(line => trustTitle.test(line) || trustChoice.test(line));
    const questionAt = lines.findLastIndex(line => questionHeader.test(line));
    if (at < 0 || questionAt > at) return null;
    const matchedChoice = trustChoice.test(lines[at]!);
    if (!matchedChoice && !lines.slice(at + 1, at + 7).some(line =>
      dialogOption.test(line) || trustChoice.test(line) || /\b(?:yes|no|enter to confirm|esc to cancel)\b/iu.test(line)
    )) return null;
    return lines.slice(Math.max(0, at - (matchedChoice ? 2 : 0)), at + (matchedChoice ? 5 : 7)).join("\n");
  }
  detectApprovalPrompt(): ApprovalPromptMatch | null {
    if (this.detectWorkspaceTrustPrompt()) return null;
    const lines = this.dialogLines();
    const title = lines.findLastIndex(line => approvalTitle.test(line));
    const questionAt = lines.findLastIndex(line => questionHeader.test(line));
    let at = title;
    if (at < 0) {
      at = lines.findLastIndex(line => approvalYes.test(dialogOption.exec(line)?.[2] ?? ''));
      if (questionAt >= 0 || at < 0 || !lines.slice(at + 1, at + 8).some(line => {
        const label = dialogOption.exec(line)?.[2];
        return label !== undefined && approvalNo.test(label);
      })) return null;
    }
    if (questionAt >= 0 && (questionAt >= at || !lines.slice(questionAt + 1, at).some(line => dialogOption.test(line)))) return null;
    const snippetLines = lines.slice(at, at + 12);
    // Some titles also match approvalYes (e.g. "Allow access"), so a title
    // only counts as a confirmation if it contains an explicit key hint.
    if (!snippetLines.some((line, index) =>
      dialogOption.test(line) ||
      /\b(?:y\/n|yes\/no|esc to cancel)\b/iu.test(line) ||
      (at + index !== title && (approvalYes.test(line) || approvalNo.test(line)))
    )) return null;
    const options = snippetLines.flatMap(line => {
      const option = dialogOption.exec(line);
      return option ? [{ index: Number(option[1]), label: option[2]! }] : [];
    });
    const deny = options.find(option => !approvalYes.test(option.label) && approvalNo.test(option.label) && !approvesInDisguise.test(option.label));
    return { snippet: snippetLines.join("\n"), ...(deny ? { denyOptionIndex: deny.index } : {}) };
  }
  detectAskQuestionPrompt(): AskQuestionPrompt | null {
    if (this.detectWorkspaceTrustPrompt() || this.detectApprovalPrompt()) return null;
    const lines = this.dialogLines();
    const headerAt = lines.findLastIndex(line => questionHeader.test(line));
    const writeInAt = lines.findLastIndex(line => writeInOption.test(dialogOption.exec(line)?.[2] ?? ''));
    if (headerAt < 0 && writeInAt < 0) return null;
    let first: number;
    if (headerAt >= 0) {
      first = lines.findIndex((line, index) => index > headerAt && dialogOption.test(line));
    } else {
      first = writeInAt;
      while (first > 0 && dialogOption.test(lines[first - 1]!)) first--;
    }
    if (first < 0 || first === lines.length) return null;
    let end = first;
    const options: AskQuestionPrompt['options'] = [];
    for (; end < lines.length; end++) {
      const option = dialogOption.exec(lines[end]!);
      if (!option) break;
      const label = option[2]!;
      options.push({ index: Number(option[1]), label, isWriteIn: writeInOption.test(label) });
    }
    if (headerAt < 0 && !options.some(option => option.isWriteIn)) return null;
    const start = headerAt >= 0 ? headerAt : Math.max(0, first - 1);
    const header = headerAt >= 0 ? questionHeader.exec(lines[headerAt]!)?.[0] : undefined;
    const inline = header ? lines[headerAt]!.slice(header.length).replace(/^\s*[:—–-]\s*/u, '').trim() : '';
    const questionText = [inline, ...lines.slice(headerAt >= 0 ? headerAt + 1 : start, first)].filter(Boolean).join("\n");
    return { ...(header ? { questionHeader: header } : {}), questionText, options, rawSnippet: lines.slice(start, end).join("\n") };
  }
  attachedMediaCount(): number { return Number(this.getScreenText().match(/📎\s*(\d+)\s+media attached/i)?.[1] ?? 0); }
  hasWarningSnippet(): boolean { return this.extractWarningSnippet() !== null; }
  extractWarningSnippet(): string | null {
    const lines = this.getLines();
    let start = -1;
    let openFence: string | undefined;
    for (const [index, line] of lines.entries()) {
      const fence = codeFence.exec(line);
      if (fence) {
        const delimiter = fence[1]!;
        if (!openFence) openFence = delimiter;
        else if (delimiter.startsWith(openFence) && !line.slice(fence[0].length).trim()) openFence = undefined;
      } else if (!openFence && warningHeader.test(line)) {
        start = index;
      }
    }
    if (start < 0) return null;
    const header = lines[start]!;
    const collected = [header];
    const boxed = warningBorder.test(header);
    const notice = !boxed && noticeHeader.test(header);
    const dismiss = /\besc to dismiss\b/iu;
    if (!boxed && dismiss.test(header)) return header.trim();
    const isCommonStop = (line: string): boolean => (
      !line.trim() || codeFence.test(line) ||
      /^\s*[─━═┌┐└┘╭╮╰╯┏┓┗┛-]{3,}/u.test(line) ||
      /^\s*[>❯›]|\? for shortcuts|esc to cancel|📎\s*\d+\s+media attached/iu.test(line) ||
      /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s/u.test(line) ||
      /^\s*[▸▾▶▼]\s*Thought\b|^\s*Thought for\b|^\s*Thinking\b/iu.test(line) ||
      /^\s*┃/u.test(line) ||
      /^\s*[└╰]\s*Tip:/iu.test(line) ||
      /^\s*Tip:/iu.test(line) ||
      /^\s*\[(?:\/?hana_context|user|assistant|system|tool)\]/iu.test(line)
    );
    const isMarkdownOrRoleStop = (line: string): boolean =>
      /^\s*#{1,6}(?:\s|$)|^\s*[-*+]\s|^\s*\d+[.)]\s|^\s*(?:user|assistant|system|tool)\s*:/iu.test(line);
    const isWrappedUrlContinuation = (prevLine: string, prevRawLen: number, nextLine: string): boolean => {
      if (!/https?:\/\/\S*$/i.test(prevLine)) return false;
      const trimmed = nextLine.trim();
      if (!trimmed || !/^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/u.test(trimmed)) return false;
      if (prevRawLen >= this.cols && !/^\s/u.test(nextLine)) return true;
      return /[/?&=_%#0-9]/.test(trimmed) || /[/?&=_%+-]$/.test(prevLine);
    };
    let sawIndented = false;
    let sawNoticeEnd = false;
    let inSurvey = false;
    let sawSurvey = false;
    let lastRawLen = header.length;
    for (let i = start + 1; i < lines.length && collected.length < 16; i++) {
      const line = lines[i]!;
      const plain = stripWarningBorder(line);
      if (!line.trim()) {
        inSurvey = false;
        if (boxed || notice) break;
        let emptyCount = 0;
        let peek = i;
        while (peek < lines.length && !lines[peek]!.trim() && emptyCount < 2) {
          emptyCount++;
          peek++;
        }
        const nextLine = peek < lines.length ? lines[peek]! : "";
        if (!nextLine.trim() || isCommonStop(nextLine)) break;
        if (isSurveyLine(stripWarningBorder(nextLine), false)) {
          i = peek - 1;
          continue;
        }
        if (
          sawSurvey ||
          (sawNoticeEnd && !isNoticeTailLine(nextLine)) ||
          isMarkdownOrRoleStop(nextLine) ||
          (!/^\s{2,}\S/u.test(nextLine) && !/^\s*https?:\/\//i.test(nextLine) && !isNoticeTailLine(nextLine))
        ) {
          break;
        }
        i = peek - 1;
        continue;
      }
      if (isCommonStop(line)) break;
      if (isSurveyLine(plain, inSurvey)) {
        inSurvey = true;
        sawSurvey = true;
        continue;
      }
      inSurvey = false;
      const isNoticeTail = isNoticeTailLine(line);
      if (boxed) {
        if (!warningBorder.test(line)) break;
        if ((sawSurvey || sawNoticeEnd) && !isNoticeTail) break;
        collected.push(line);
        if (isNoticeTerminalLine(line)) sawNoticeEnd = true;
        lastRawLen = line.length;
      } else {
        if ((sawSurvey || sawNoticeEnd) && !isNoticeTail) break;
        if (!notice && !isNoticeTail && isMarkdownOrRoleStop(line)) break;
        const prevLine = collected[collected.length - 1]!;
        if (!notice && !sawNoticeEnd && isWrappedUrlContinuation(prevLine, lastRawLen, line)) {
          collected[collected.length - 1] = prevLine + line.trim();
          lastRawLen = line.length;
          sawIndented ||= /^\s{2,}\S|^\s*⎿/u.test(line);
          if (dismiss.test(line)) break;
          continue;
        }
        const indented = /^\s{2,}\S|^\s*⎿/u.test(line);
        if (notice && !indented && !isNoticeTail) break;
        if (!notice && sawIndented && !indented && /^\S/u.test(line) && !/^\s*https?:\/\//i.test(line) && !isNoticeTail) {
          break;
        }
        sawIndented ||= indented;
        collected.push(line);
        if (isNoticeTerminalLine(line)) sawNoticeEnd = true;
        lastRawLen = line.length;
      }
      if (!boxed && dismiss.test(line)) break;
    }
    return collected.join("\n").trim();
  }
  isNonFatalWarningBanner(snippet: string): boolean {
    const firstLine = snippet.split("\n")[0] ?? "";
    return noticeKeywords.test(firstLine) && !fatalWarningTerms.test(snippet);
  }
  extractActionableWarningSnippet(): string | null {
    const snippet = this.extractWarningSnippet();
    if (!snippet || this.isNonFatalWarningBanner(snippet)) return null;
    return snippet;
  }
  extractErrorSnippet(): string {
    return this.extractActionableWarningSnippet() ?? "";
  }
}

export interface TuiPtyOptions { agyBin: string; args?: string[]; cwd: string; env: Record<string, string>; cols?: number; rows?: number }
type Terminal = { write(data: string): unknown; close(): unknown };
type PtyChild = { pid?: number; exitCode?: number | null; signalCode?: number | string | null; terminal?: Terminal | null; exited: Promise<number | null>; kill(signal: 'SIGTERM' | 'SIGKILL'): unknown };
type SpawnPty = (argv: string[], opts: { cwd: string; env: Record<string, string>;
  terminal: { cols: number; rows: number; data(term: Terminal, chunk: Uint8Array): void };
}) => PtyChild;
export class TuiPtyProcess {
  readonly screen: VtScreen;
  readonly exited: Promise<number | null>;
  private readonly events = new EventEmitter();
  private readonly proc: PtyChild;
  private terminal?: Terminal;
  private alive = true;
  private _exitCode: number | null = null;
  private _exitSignal: string | null = null;
  private _exitError?: unknown;
  private disposePromise?: Promise<void>;
  private decoder = new TextDecoder();
  private queryTail = "";
  private answeredPrompt?: AskQuestionPrompt;
  constructor(opts: TuiPtyOptions, spawn: SpawnPty = (argv, options) => Bun.spawn(argv, options)) {
    const { agyBin, args = [], cwd, env, cols = 200, rows = 50 } = opts;
    this.screen = new VtScreen(cols, rows);
    const replies: Record<string, string> = { "\x1b[>c": "\x1b[>1;10;0c", "\x1b[0c": "\x1b[?62;c", "\x1b[c": "\x1b[?62;c", "\x1b[6n": "\x1b[1;1R", "\x1b]11;?\x07": "\x1b]11;rgb:0000/0000/0000\x1b\\", "\x1b]10;?\x07": "\x1b]10;rgb:ffff/ffff/ffff\x1b\\" };
    this.proc = spawn([agyBin, ...args], { cwd, env, terminal: { cols, rows, data: (term, chunk) => {
      this.terminal = term;
      const data = this.decoder.decode(chunk, { stream: true });
      const combined = this.queryTail + data; const oldLength = this.queryTail.length;
      for (const [query, reply] of Object.entries(replies)) {
        let at = combined.indexOf(query);
        while (at !== -1) { if (at + query.length > oldLength) { try { term.write(reply); } catch {} } at = combined.indexOf(query, at + 1); }
      }
      this.queryTail = combined.slice(-32);
      this.screen.feed(data);
      if (this.answeredPrompt && this.screen.detectAskQuestionPrompt()?.rawSnippet !== this.answeredPrompt.rawSnippet) this.answeredPrompt = undefined;
      this.events.emit("data", data);
    } } });
    this.terminal = this.proc.terminal ?? this.terminal;
    this.exited = this.proc.exited.then(
      code => {
        this._exitCode = code ?? this.proc.exitCode ?? null;
        this._exitSignal = this.proc.signalCode != null ? String(this.proc.signalCode) : null;
        this.alive = false;
        this.events.emit("exit");
        return code;
      },
      error => {
        this._exitError = error;
        this._exitCode = this.proc.exitCode ?? null;
        this._exitSignal = this.proc.signalCode != null ? String(this.proc.signalCode) : null;
        this.alive = false;
        this.events.emit("exit");
        throw error;
      },
    );
  }
  get isAlive(): boolean { return this.alive; }
  get pid(): number | undefined { return this.proc.pid; }
  get exitCode(): number | null { return this._exitCode; }
  get exitSignal(): string | null { return this._exitSignal; }
  get exitError(): unknown { return this._exitError; }
  private waitFor(cond: () => boolean, timeoutMs: number, signal?: AbortSignal, pollMs = 150, stage: TuiPtyStage = "wait_activity"): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>; let poll: ReturnType<typeof setInterval>;
      const cleanup = () => { clearTimeout(timer); clearInterval(poll); this.events.off("data", check); this.events.off("exit", check); signal?.removeEventListener("abort", abort); };
      const abort = () => { cleanup(); reject(new TuiPtyCancelledError(stage, signal?.reason)); };
      const check = () => {
        try {
          if (signal?.aborted) return abort();
          if (!this.alive) {
            cleanup();
            reject(new TuiPtyExitError(stage, this._exitCode, this._exitSignal, this._exitError));
            return;
          }
          if (cond()) {
            cleanup();
            resolve();
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      timer = setTimeout(() => { cleanup(); reject(new TuiPtyTimeoutError(stage, timeoutMs)); }, timeoutMs);
      poll = setInterval(check, pollMs); this.events.on("data", check); this.events.on("exit", check); signal?.addEventListener("abort", abort, { once: true }); check();
    });
  }
  private interactionReader(opts: TuiInteractionOptions) {
    let observed: string | undefined;
    let since = 0;
    let ignored = this.answeredPrompt === opts.ignoreAskQuestion ? opts.ignoreAskQuestion : undefined;
    return (): TuiInteraction | 'rendering' | undefined => {
      const trust = this.screen.detectWorkspaceTrustPrompt();
      if (trust) return { kind: 'workspaceTrust', snippet: trust };
      const approval = this.screen.detectApprovalPrompt();
      if (approval) return { kind: 'approval', match: approval };
      const prompt = this.screen.detectAskQuestionPrompt();
      if (!prompt || prompt.rawSnippet !== ignored?.rawSnippet || this.answeredPrompt !== ignored) ignored = undefined;
      if (!prompt || ignored !== undefined) { observed = undefined; return; }
      if (observed !== prompt.rawSnippet) { observed = prompt.rawSnippet; since = Date.now(); }
      return Date.now() - since >= (opts.askQuestionDebounceMs ?? 150) ? { kind: 'askQuestion', prompt } : 'rendering';
    };
  }
  waitForReady(timeoutMs = 90_000, signal?: AbortSignal): Promise<void> {
    return this.waitFor(() => {
      const trust = this.screen.detectWorkspaceTrustPrompt();
      if (trust) throw new WorkspaceTrustPromptError(trust);
      return this.screen.isReady();
    }, timeoutMs, signal, 150, "boot");
  }
  waitForWorkspaceTrust(signal: AbortSignal): Promise<void> {
    return this.waitFor(() => {
      const trust = this.screen.detectWorkspaceTrustPrompt();
      if (trust) throw new WorkspaceTrustPromptError(trust);
      return false;
    }, 2_147_483_647, signal, 150, "wait_trust");
  }
  private async waitForState(cond: () => boolean, timeoutMs: number, signal: AbortSignal | undefined, opts: TuiInteractionOptions, stage: TuiPtyStage): Promise<TuiInteraction | undefined> {
    const read = this.interactionReader(opts);
    let interaction: TuiInteraction | undefined;
    await this.waitFor(() => {
      const current = read();
      if (current === 'rendering') return false;
      interaction = current;
      return !!interaction || cond();
    }, timeoutMs, signal, Math.min(150, Math.max(10, opts.askQuestionDebounceMs ?? 25)), stage);
    return interaction;
  }
  waitForBusyOrCondition(cond: () => boolean, timeoutMs = 60_000, signal?: AbortSignal, opts: TuiInteractionOptions = {}): Promise<TuiInteraction | undefined> {
    return this.waitForState(() => this.screen.isBusy() || cond(), timeoutMs, signal, opts, "wait_activity");
  }
  waitForIdle(timeoutMs = 900_000, signal?: AbortSignal, opts: TuiInteractionOptions = {}): Promise<TuiInteraction | undefined> {
    return this.waitForState(
      () => this.screen.isReady() && (opts.minRevision === undefined || this.screen.revision > opts.minRevision) && !opts.shouldDeferIdle?.(),
      timeoutMs,
      signal,
      opts,
      "wait_idle",
    );
  }
  waitForInteraction(timeoutMs: number, signal: AbortSignal, opts: TuiInteractionOptions = {}): Promise<TuiInteraction | undefined> {
    return this.waitForState(() => false, timeoutMs, signal, opts, "wait_interaction");
  }
  private write(text: string, stage: TuiPtyStage = "submit"): void {
    if (!this.alive || !this.terminal) {
      throw new TuiPtyExitError(stage, this._exitCode, this._exitSignal, this._exitError);
    }
    this.terminal.write(text);
  }
  sendKeys(keys: string, stage: TuiPtyStage = "submit"): void { this.write(keys, stage); }
  denyApprovalPrompt(match: ApprovalPromptMatch): void {
    this.sendKeys(match.denyOptionIndex === undefined ? "\x1b" : String(match.denyOptionIndex) + "\r");
  }
  async answerAskQuestion(answerText: string, prompt: AskQuestionPrompt, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.answeredPrompt = prompt;
    const answer = answerText.trim();
    const option = prompt.options.find(option => !option.isWriteIn && (String(option.index) === answer || option.label === answer));
    if (option) { this.sendKeys(String(option.index) + "\r"); return; }
    const writeIn = prompt.options.find(option => option.isWriteIn);
    if (writeIn) {
      this.sendKeys(String(writeIn.index) + "\r");
      await delay(80, undefined, { signal });
    }
    // Treat the reply as literal text, never as terminal escape/key sequences.
    const literal = answerText.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, '');
    this.sendKeys("\x1b[200~" + literal + "\x1b[201~");
    this.sendKeys("\r");
  }
  async pasteAndSubmit(
    text: string,
    mediaPaths?: string[],
    mediaTimeoutMs = 15_000,
    signal?: AbortSignal,
    platform: NodeJS.Platform = process.platform,
  ): Promise<void> {
    if (signal?.aborted) throw new TuiPtyCancelledError(mediaPaths?.length ? "media" : "submit", signal.reason);
    if (mediaPaths?.length) {
      let sent = 0;
      for (const paste of attachmentPastes(mediaPaths, platform)) {
        this.write(paste, "media");
        sent = Math.min(mediaPaths.length, sent + PASTE_LINES);
        await this.waitFor(() => this.screen.attachedMediaCount() >= sent, mediaTimeoutMs, signal, 150, "media");
      }
    }
    const startRevision = this.screen.revision;
    this.write(`\x1b[200~${text}\x1b[201~`, "submit");
    const quietMs = text.length <= 4096 ? 35 : 50;
    const maxWaitMs = 300;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let lastRevision = startRevision;
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      let maxTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (quietTimer !== undefined) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
        if (maxTimer !== undefined) {
          clearTimeout(maxTimer);
          maxTimer = undefined;
        }
        this.events.off("data", onData);
        this.events.off("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const scheduleQuiet = () => {
        if (settled) return;
        if (quietTimer !== undefined) clearTimeout(quietTimer);
        quietTimer = setTimeout(finish, quietMs);
      };
      const onData = (chunk?: string) => {
        if (settled) return;
        if (!this.alive) {
          fail(new TuiPtyExitError("submit", this._exitCode, this._exitSignal, this._exitError));
          return;
        }
        if (this.screen.revision > lastRevision || (typeof chunk === "string" && chunk.length > 0)) {
          lastRevision = this.screen.revision;
          scheduleQuiet();
        }
      };
      const onExit = () => {
        fail(new TuiPtyExitError("submit", this._exitCode, this._exitSignal, this._exitError));
      };
      const onAbort = () => {
        fail(new TuiPtyCancelledError("submit", signal?.reason));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (!this.alive) {
        onExit();
        return;
      }

      this.events.on("data", onData);
      this.events.on("exit", onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
      maxTimer = setTimeout(finish, maxWaitMs);

      if (this.screen.revision > lastRevision) {
        lastRevision = this.screen.revision;
        scheduleQuiet();
      }
    });
    this.write("\r", "submit");
  }
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = (async () => {
      const wait = (ms: number) => {
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
        const exited = this.exited.then(() => true, () => true).finally(() => clearTimeout(timer));
        return Promise.race([exited, timeout]);
      };
      try {
        if (this.alive) {
          try { this.proc.kill("SIGTERM"); } catch {}
          if (!(await wait(3000))) {
            try { this.proc.kill("SIGKILL"); } catch {}
            if (!(await wait(1500)) && process.platform === "win32" && this.proc.pid) {
              try { Bun.spawnSync(["taskkill", "/PID", String(this.proc.pid), "/T", "/F"]); } catch {}
              await wait(1000);
            }
          }
        }
      }
      finally { try { this.terminal?.close(); } catch {} }
    })();
    return this.disposePromise;
  }
}
