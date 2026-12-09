import type { WorkerTimings, WorkerModelSelection } from "../acp/worker";
import type { EngineKind } from "./types";

export type WorkerErrorCode =
  | "QUOTA_EXHAUSTED"
  | "CAPACITY_UNAVAILABLE"
  | "AUTH_REQUIRED"
  | "VALIDATION_REQUIRED"
  | "ACCOUNT_DISABLED_REFUSED"
  | "RESTRICTED"
  | "CONTENT_FILTER"
  | "SOFT_ERROR"
  | "TRANSPORT_ERROR"
  | "MODEL_SELECTION_FAILED"
  | "TIMEOUT"
  | "CANCELLED";

export type ErrorSource =
  | "acp_error_frame"
  | "acp_cli_warning"
  | "acp_stderr"
  | "acp_exit"
  | "acp_transport"
  | "acp_local_limit"
  | "tui_pty_exit"
  | "tui_timeout"
  | "tui_db_error"
  | "tui_live_db_io"
  | "tui_cli_log"
  | "tui_warning_modal"
  | "tui_trust_prompt"
  | "tui_empty_response"
  | "tui_local_limit"
  | "tui_token_missing"
  | "tui_token_io"
  | "tui_isolation"
  | "tui_cancelled"
  | "tui_transport"
  | "unknown";

export type ErrorStage =
  | "prepare_home"
  | "token_check"
  | "spawn"
  | "boot"
  | "submit"
  | "wait_activity"
  | "wait_final"
  | "tool_resume"
  | "question_resume"
  | "cleanup"
  | "unknown";

export type FailureCategory =
  | "upstream_quota"
  | "upstream_capacity"
  | "upstream_auth"
  | "upstream_restricted"
  | "upstream_validation"
  | "upstream_disabled"
  | "upstream_transport"
  | "upstream_model"
  | "content_filter"
  | "empty_response"
  | "local_rate_limit"
  | "local_io"
  | "process_exit"
  | "timeout"
  | "cancelled"
  | "soft_error"
  | "transport";

export type AccountImpact =
  | "none"
  | "family_short"
  | "family_quota"
  | "account_auth"
  | "account_restricted";

export const VERIFIED_UPSTREAM_ERROR_SOURCES: ReadonlySet<ErrorSource> = new Set([
  "acp_error_frame",
  "acp_cli_warning",
  "acp_stderr",
  "acp_exit",
  "acp_transport",
  "tui_db_error",
  "tui_cli_log",
  "tui_warning_modal",
]);

export function isVerifiedUpstreamErrorSource(source?: ErrorSource): boolean {
  return source !== undefined && VERIFIED_UPSTREAM_ERROR_SOURCES.has(source);
}

export class WorkerError extends Error {
  public readonly code: WorkerErrorCode;
  public readonly upstreamStatus?: number;
  public readonly retryAfterMs?: number;
  public readonly rawError?: string;
  public readonly source?: ErrorSource;
  public readonly stage?: ErrorStage;
  public readonly category?: FailureCategory;
  public readonly accountImpact?: AccountImpact;
  public readonly exitCode?: number | null;
  public readonly signal?: string | null;
  public readonly engine?: EngineKind;
  public readonly diagnostics?: { sawBusy?: boolean; firstEventMs?: number; idleTriggeredMs?: number };
  public timings?: WorkerTimings;
  public modelSelection?: WorkerModelSelection;

  constructor(
    message: string,
    opts: {
      code: WorkerErrorCode;
      upstreamStatus?: number;
      retryAfterMs?: number;
      rawError?: string;
      source?: ErrorSource;
      stage?: ErrorStage;
      category?: FailureCategory;
      accountImpact?: AccountImpact;
      exitCode?: number | null;
      signal?: string | null;
      engine?: EngineKind;
      diagnostics?: WorkerError["diagnostics"];
    },
  ) {
    super(message);
    this.name = "WorkerError";
    this.code = opts.code;
    this.upstreamStatus = opts.upstreamStatus;
    this.retryAfterMs = opts.retryAfterMs;
    this.rawError = opts.rawError;
    this.source = opts.source;
    this.stage = opts.stage;
    this.category = opts.category;
    this.accountImpact = opts.accountImpact;
    this.exitCode = opts.exitCode;
    this.signal = opts.signal;
    this.engine = opts.engine;
    this.diagnostics = opts.diagnostics;
  }
}

export function isEmptyOrThoughtOnlyError(err: unknown): boolean {
  return (
    err instanceof WorkerError &&
    (err.category === "empty_response" ||
      err.source === "tui_empty_response" ||
      err.rawError === "EMPTY_OR_THOUGHT_ONLY_RESPONSE")
  );
}

export function isLocalRateLimitError(err: unknown): boolean {
  return (
    err instanceof WorkerError &&
    (err.category === "local_rate_limit" ||
      err.source === "tui_local_limit" ||
      err.source === "acp_local_limit")
  );
}

const ANSI_ESCAPE_RE =
  /\u001b\](?:[^\u0007\u001b]|\u001b[^\\])*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[PX^_](?:[^\u001b]|\u001b[^\\])*(?:\u001b\\)?|\u001b(?:[ -/]*[@-~]|.)/g;

const TERMINAL_UI_CHROME_RE =
  /^\s*(?:[└╰]\s*Tip:|\? for shortcuts\b|esc to cancel\b|⚠\uFE0F?\s*sign-in update needed\b|\[\/?hana_context\]|[▸▾▶▼]\s*Thought\b|Thought for\b|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s|📎\s*\d+\s+media attached\b)/iu;

export const MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN = 1600;
export const MAX_URL_REASON_TEXT_LEN = 1200;

export function truncateWithUrlProtection(
  text: string,
  maxLen: number,
  urlProtectionCap = Math.max(maxLen, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN),
): string {
  if (!text || maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  let effectiveMaxLen = maxLen;
  for (const match of text.matchAll(/https?:\/\/\S+/gi)) {
    const start = match.index!;
    const end = start + match[0].length;
    if (start < maxLen && end > maxLen) {
      if (end <= urlProtectionCap) {
        effectiveMaxLen = end;
      }
      break;
    }
    if (start >= maxLen) break;
  }
  return text.slice(0, effectiveMaxLen).trimEnd();
}

export function sanitizeDiagnosticText(raw: string, maxLen = 300): string {
  if (!raw || maxLen <= 0) return "";
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ")
    .split("\n")
    .filter(line => !TERMINAL_UI_CHROME_RE.test(line))
    .join("\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return truncateWithUrlProtection(cleaned, maxLen);
}

const LOCATION_UNSUPPORTED_DIAG_RE =
  /\b(?:user\s+)?location\s+(?:is\s+)?not\s+supported\b|\bnot\s+(?:currently\s+)?available\s+in\s+your\s+(?:country|region|location)\b|\b(?:country|region)\s+(?:is\s+)?not\s+supported\b|\bunsupported\s+(?:country|region|location)\b|地区不支持|当前地区不可用|所在地区不受支持/i;

const LOCATION_PROXY_DIAGNOSTIC_HINT =
  "Antigravity isn't offered in every region, and Google goes by where the request reaches it from: send agy through a VPN or proxy in a region Google serves, or turn off one that puts you in a region it doesn't";

export function formatCleanReasonText(err: unknown, fallbackReasonCode?: string): string {
  const workerErr = err instanceof WorkerError ? err : null;
  const source = workerErr?.source;
  const stage = workerErr?.stage ?? "unknown";
  const code = workerErr?.code ?? fallbackReasonCode ?? "UNKNOWN";

  if (isEmptyOrThoughtOnlyError(err) || source === "tui_empty_response") {
    return "Empty or thought-only response";
  }
  if (isLocalRateLimitError(err) || source === "tui_local_limit" || source === "acp_local_limit") {
    return "Local worker spawn rate limit exceeded";
  }
  if (source === "tui_pty_exit") {
    const exitCode = workerErr?.exitCode ?? "null";
    const signal = workerErr?.signal ?? "none";
    return `TUI process exited (stage=${stage}, code=${exitCode}, signal=${signal})`.slice(0, 200);
  }
  if (source === "tui_timeout") {
    return `TUI request timed out (stage=${stage})`.slice(0, 200);
  }
  if (source === "tui_live_db_io") {
    return "TUI live DB unreadable (I/O error)";
  }
  if (source === "tui_token_missing") {
    return "Account OAuth token missing";
  }
  if (source === "tui_token_io") {
    return "Account OAuth token unreadable (I/O error)";
  }
  if (source === "tui_isolation") {
    return "Isolated TUI home preparation failed";
  }
  if (source === "tui_trust_prompt") {
    return "TUI workspace trust prompt detected";
  }
  if (source === "tui_cancelled" || workerErr?.code === "CANCELLED" || fallbackReasonCode === "CANCELLED") {
    return "Request cancelled";
  }

  if (workerErr && (isVerifiedUpstreamErrorSource(source) || !source || source === "unknown")) {
    const singleLine = sanitizeDiagnosticText(workerErr.message, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN)
      .replace(/\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (singleLine) {
      const isLocationError = LOCATION_UNSUPPORTED_DIAG_RE.test(singleLine);
      const withDiagnostic =
        isLocationError && !/\b(?:vpn|proxy)\b|代理/i.test(singleLine)
          ? `${singleLine} — ${LOCATION_PROXY_DIAGNOSTIC_HINT}`
          : singleLine;
      const limit =
        isLocationError ||
        code === "CONTENT_FILTER" ||
        code === "VALIDATION_REQUIRED" ||
        code === "ACCOUNT_DISABLED_REFUSED" ||
        /https?:\/\//i.test(withDiagnostic)
          ? MAX_URL_REASON_TEXT_LEN
          : 300;
      return truncateWithUrlProtection(withDiagnostic, limit, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN);
    }
    return `Upstream error (code=${code}, source=${source ?? "unknown"}, stage=${stage})`.slice(0, 200);
  }

  if (workerErr) {
    const sourcePart = source && source !== "unknown" ? `, source=${source}` : "";
    return `Worker error (code=${code}${sourcePart}, stage=${stage})`.slice(0, 200);
  }

  return `Worker error (code=${code}, stage=unknown)`.slice(0, 200);
}
