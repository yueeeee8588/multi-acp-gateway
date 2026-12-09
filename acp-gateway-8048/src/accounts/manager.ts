import type { EngineKind } from "../engine/types";
import { MAX_URL_REASON_TEXT_LEN, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN, truncateWithUrlProtection } from "../engine/errors";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpConnection } from "../acp/connection";
import { ensureIsolatedHomeStructure, getDataRoot } from "../acp/env";
import { getConfig, resolveEffectiveProxy } from "../config/settings";
import { resolveEffectiveProxy as resolveOutboundProxy } from "./system-proxy";
import { store } from "../db/store";
import { eventBus } from "../logs/events";
import { checkProxyReachable, detectExitIpDrift, probeAccountExit } from "./exit-probe";
import { authorizeSingleAccountOAuth } from "./chrome-scan";
import {
  buildCodeAssistUserAgent,
  createUsageReader,
  fetchAccountQuota,
  isLegacyDirectQuotaEnabled,
  mergeUsageSnapshotWithPreviousModels,
  mergeProtectedQuotaSnapshot,
  parseCodeAssistTier as parseCodeAssistTierFromQuota,
  type Quota403Restriction,
  type UsageReader,
} from "./quota";
import { normalizeModelAccessRule } from "./model-binding";
import type { AccountQuotaSnapshot, AccountRecord, AccountStatus, AccountTier, CooldownRecord, ModelAccessRule } from "../types";

export const GOOGLE_CLIENT_ID =
  process.env.AGY_GOOGLE_CLIENT_ID ||
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep" + ".apps.googleusercontent.com";
export const GOOGLE_CLIENT_SECRET =
  process.env.AGY_GOOGLE_CLIENT_SECRET ||
  ["GOCSPX", "K58FWR486LdLJ1mLB8sXC4z6qDAf"].join("-");
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";
const LOAD_CODE_ASSIST_URLS = [
  "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:loadCodeAssist",
  "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
] as const;

/** 探测入口可注入，便于离线单测；默认走官方 loadCodeAssist。 */
export type TierDetectFetcher = typeof fetch;
let tierDetectFetcher: TierDetectFetcher = fetch;

/** 仅用于测试替换网络层；生产不调用。 */
export function __setTierDetectFetcher(next: TierDetectFetcher): void {
  tierDetectFetcher = next;
}

export const ACP_PROBE_TIMEOUT_MS = 50_000;

export interface AcpProbeConnectionLike {
  initialize(): Promise<unknown>;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  close(): void;
}

export interface AcpProbeDeps {
  createConnection?: (opts: ConstructorParameters<typeof AcpConnection>[0]) => AcpProbeConnectionLike;
  timeoutMs?: number;
  probeExit?: typeof probeAccountExit;
}

let acpProbeDeps: AcpProbeDeps = {};

/** 仅用于测试注入 ACP 探活依赖；生产不调用。 */
export function __setAcpProbeDepsForTest(deps: AcpProbeDeps): void {
  acpProbeDeps = deps;
}

function formatQuotaRestrictionReason(restriction: Quota403Restriction): string {
  const prefix =
    restriction.kind === "validation_required"
      ? "Account verification required"
      : "Account restricted (ToS violation)";
  const base = `${prefix}: ${restriction.message}`.replace(/\\u0026/gi, "&");
  const url = restriction.validationUrl;
  const withUrl =
    url && !base.includes(url)
      ? `${base} (${url})`
      : base;
  if (withUrl.length <= MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN) {
    return withUrl;
  }
  if (url) {
    const suffix = ` (${url})`;
    const urlEnd = base.indexOf(url) + url.length;
    if (base.includes(url) && urlEnd <= MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN) {
      return withUrl.slice(0, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN);
    }
    const baseWithoutUrl = base.includes(url) ? base.slice(0, base.indexOf(url)).trimEnd() : base;
    const maxBaseLen = Math.max(0, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN - suffix.length);
    const trimmedBase = baseWithoutUrl.slice(0, maxBaseLen).trimEnd();
    return trimmedBase ? `${trimmedBase}${suffix}` : url;
  }
  return truncateWithUrlProtection(withUrl, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN);
}

let testUsageReader: UsageReader | undefined;

/** 仅用于测试注入配额读取器；生产不调用。 */
export function __setUsageReaderForTest(reader?: UsageReader): void {
  testUsageReader = reader;
}

/**
 * 精确分流纯血 ACP 探活异常：
 * - 401/认证类错误 → auth_required
 * - 明确风控/封禁语义（403/validation_required/restricted 等）→ restricted
 * - 超时或瞬态网络异常 → 绝不误杀为 restricted，保持原状态并记录异常原因
 */
export function classifyAcpProbeError(
  err: unknown,
  currentStatus: AccountStatus
): { status: AccountStatus; reason: string } {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  const reason = msg.slice(0, 1000);

  if (
    /403|forbidden|restricted|validation_required|verify your account|account verification|violation of terms|service has been disabled|account has been disabled|suspended|banned|submit an appeal/.test(
      lower
    )
  ) {
    return { status: "restricted", reason };
  }
  if (
    /401|unauthorized|unauthenticated|invalid_grant|invalid_client|unauthorized_client|please login|not logged in|invalid credentials/.test(
      lower
    )
  ) {
    return { status: "auth_required", reason };
  }
  return { status: currentStatus, reason };
}

/**
 * 从 loadCodeAssist 响应中解析账号等级（转调 quota.ts 统一实现）。
 */
export function parseCodeAssistTier(payload: Record<string, unknown>): AccountTier | null {
  return parseCodeAssistTierFromQuota(payload);
}

/**
 * 真实调用 Google Cloud Code loadCodeAssist 探测账号等级。
 * 按 daily-cloudcode-pa -> daily-cloudcode-pa.sandbox -> cloudcode-pa 顺序回退；
 * 网络/HTTP 失败一律返回 null，由调用方决定是否保留原值。
 */
export async function detectAccountTier(
  accessToken: string,
  proxyUrl?: string
): Promise<AccountTier | null> {
  const token = accessToken?.trim();
  if (!token) return null;

  const effectiveProxy = resolveOutboundProxy(proxyUrl) ?? "";
  const userAgent = buildCodeAssistUserAgent();

  for (const url of LOAD_CODE_ASSIST_URLS) {
    const init: RequestInit & { proxy?: string } = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": userAgent,
      },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      signal: AbortSignal.timeout(8000),
    };
    if (effectiveProxy) init.proxy = effectiveProxy;

    try {
      const resp = await tierDetectFetcher(url, init);
      if (!resp.ok) continue;
      const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
      if (!json || typeof json !== "object") continue;
      const tier = parseCodeAssistTier(json);
      if (tier) return tier;
    } catch {
      // 单个端点失败时继续回退下一个端点
    }
  }
  return null;
}

export interface ImportTokenItemResult {
  index: number;
  email: string;
  id: string;
  action: "imported" | "updated" | "failed";
  ok: boolean;
  error?: string;
}

export interface ImportRefreshTokensResult {
  imported: number;
  updated: number;
  failed: number;
  results: ImportTokenItemResult[];
}

export interface SyncDesktopOAuthTokenInput {
  refreshToken: string;
  accessToken?: string;
  expiresIn?: number;
  idToken?: string;
  email?: string;
  proxyUrl?: string;
}

export interface SyncDesktopOAuthTokenResult {
  ok: true;
  action: "updated" | "created";
  id: string;
  email: string;
  status: "ready";
  token: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    idToken: string | null;
  };
}

export const OAUTH_EXPIRED_REASON = "OAuth refresh_token 已失效 (invalid_grant)，请重新登录";
export const OAUTH_MISSING_REASON = "Missing OAuth refresh_token，请重新登录";

export function isOAuthRelatedReason(reason: string): boolean {
  const trimmed = reason.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    /terms of service|violation|eligibility check|validation_required|suspended|banned|403|forbidden/.test(
      lower
    )
  ) {
    return false;
  }
  return /invalid_grant|refresh_token|missing oauth|oauth|401|unauthenticated/.test(lower);
}

export function applyOAuthHealthToAccount(
  accountId: string,
  expectedHomeDir: string,
  outcome: "valid" | "expired" | "missing"
): boolean {
  const latest = store.getAccount(accountId);
  if (!latest || latest.homeDir !== expectedHomeDir) return false;

  let nextStatus: AccountStatus = latest.status;
  let nextStatusReason = latest.statusReason;

  if (outcome === "expired" || outcome === "missing") {
    const reason = outcome === "expired" ? OAUTH_EXPIRED_REASON : OAUTH_MISSING_REASON;
    if (latest.status === "disabled") {
      if (!latest.statusReason.trim() || isOAuthRelatedReason(latest.statusReason)) {
        nextStatusReason = reason;
      }
    } else if (latest.status === "ready" || latest.status === "auth_required") {
      nextStatus = "auth_required";
      nextStatusReason = reason;
    } else if (latest.status === "restricted") {
      if (!latest.statusReason.trim() || isOAuthRelatedReason(latest.statusReason)) {
        nextStatusReason = reason;
      }
    }
  } else {
    if (latest.status === "disabled") {
      if (isOAuthRelatedReason(latest.statusReason)) {
        nextStatusReason = "";
      }
    } else if (latest.status === "auth_required") {
      nextStatus = "ready";
      nextStatusReason = "";
    } else if (latest.status === "ready" && isOAuthRelatedReason(latest.statusReason)) {
      nextStatusReason = "";
    }
  }

  if (nextStatus === latest.status && nextStatusReason === latest.statusReason) {
    return false;
  }

  const now = Date.now();
  store.upsertAccount({
    ...latest,
    status: nextStatus,
    statusReason: nextStatusReason,
    updatedAt: now,
  });
  if (outcome === "valid" && latest.status === "auth_required") {
    if (store.deleteCooldown(latest.id, "*", "global")) {
      eventBus.emit("cooldowns", store.listCooldowns(now));
    }
  }
  return true;
}

export type CheckOAuthTokenOutcome = "valid" | "expired" | "missing" | "transient";

export interface CheckOAuthDetail {
  id: string;
  email: string;
  status: AccountStatus;
  result: CheckOAuthTokenOutcome;
}

export interface CheckAllOAuthResult {
  total: number;
  valid: number;
  expired: number;
  missing: number;
  transient: number;
  changed: number;
  details: CheckOAuthDetail[];
}

export interface DetectTierDetail {
  id: string;
  label: string;
  email: string;
  ok: boolean;
  tier: AccountTier | null;
  reason?: string;
}

export interface DetectAllTiersResult {
  total: number;
  updated: number;
  pro: number;
  standard: number;
  failed: number;
  details: DetectTierDetail[];
}

const MAX_QUOTA_CONCURRENCY = 4;
const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 30_000;

// The cooldown row has no write timestamp and an upsert can leave every field unchanged.
interface CooldownProbe {
  before: CooldownRecord | undefined;
  rewritten: boolean;
}
const activeCooldownProbes = new Map<string, CooldownProbe>();
const upsertCooldown = store.upsertCooldown.bind(store);
store.upsertCooldown = (cooldown) => {
  upsertCooldown(cooldown);
  if (cooldown.family === "*" && cooldown.scopeType === "global") {
    const probe = activeCooldownProbes.get(cooldown.accountId);
    if (probe) probe.rewritten = true;
  }
};

export const RESTRICTION_COOLDOWN_REASONS: ReadonlySet<string> = new Set([
  "VALIDATION_REQUIRED",
  "ACCOUNT_DISABLED_REFUSED",
  "RESTRICTED",
]);

function findGlobalCooldown(accountId: string, now?: number): CooldownRecord | undefined {
  return store.listCooldowns(now).find((entry) =>
    entry.accountId === accountId && entry.family === "*" && entry.scopeType === "global");
}

const PROBE_ERROR_COOLDOWN_MS = 60_000;

function recordOAuthProbeError(accountId: string, err: unknown): void {
  const now = Date.now();
  const code = err instanceof OAuthRefreshError && err.kind === "transient"
    ? "OAUTH_REFRESH_TRANSIENT"
    : "OAUTH_REFRESH_ERROR";
  const message = err instanceof Error ? err.message : String(err);
  store.setOperationCooldown(accountId, "probe_error", now + PROBE_ERROR_COOLDOWN_MS, (code + ": " + message).slice(0, 200), now);
}

const quotaWaiters: Array<() => void> = [];
let activeQuotaJobs = 0;

function readOAuthCredentials(homeDir: string) {
  if (!homeDir.trim()) return null;
  const tokenFile = path.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  try {
    const parsed = JSON.parse(fs.readFileSync(tokenFile, "utf8")) as Record<string, unknown>;
    const token = parsed.token && typeof parsed.token === "object"
      ? (parsed.token as Record<string, unknown>)
      : parsed;
    const expiry = token.expiry ?? token.expiry_date ?? token.expires_at;
    const expiryNumber = typeof expiry === "number" ? expiry : typeof expiry === "string" ? Date.parse(expiry) : NaN;
    const expiresAt = typeof expiry === "number" && expiry < 1e12 ? expiryNumber * 1000 : expiryNumber;
    return {
      accessToken: typeof token.access_token === "string" ? token.access_token.trim() : "",
      refreshToken: typeof token.refresh_token === "string" ? token.refresh_token.trim() : "",
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    };
  } catch {
    return null;
  }
}

function readOAuthRefreshToken(homeDir: string): string | null {
  return readOAuthCredentials(homeDir)?.refreshToken || null;
}

export class OAuthRefreshError extends Error {
  readonly httpStatus?: number;
  readonly oauthCode?: string;

  constructor(
    message: string,
    readonly kind: "permanent" | "transient" | "other",
    options?: ErrorOptions & { httpStatus?: number; oauthCode?: string }
  ) {
    super(message, options);
    this.httpStatus = options?.httpStatus;
    this.oauthCode = options?.oauthCode;
  }
}

export class OAuthIdentityVerificationError extends Error {}

const SAFE_OAUTH_ERROR_CODES = new Set([
  "invalid_grant",
  "unauthorized_client",
  "invalid_client",
  "access_denied",
  "invalid_request",
  "unsupported_grant_type",
  "invalid_scope",
  "temporarily_unavailable",
  "server_error",
]);

function sanitizeOAuthErrorDetail(
  rawCode: string,
  httpStatus: number
): { safeCode: string; detail: string } {
  const normalized = rawCode.trim().toLowerCase();
  if (SAFE_OAUTH_ERROR_CODES.has(normalized)) {
    return { safeCode: normalized, detail: normalized };
  }
  if (!normalized && Number.isInteger(httpStatus) && httpStatus >= 400) {
    return { safeCode: `http_${httpStatus}`, detail: `HTTP ${httpStatus}` };
  }
  return { safeCode: "oauth_error", detail: "oauth_error" };
}

function sanitizeNetworkErrorMessage(cause: unknown, secretToRedact: string): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  const trimmed = raw.trim();
  if (!trimmed) return "network_error";
  if (
    (secretToRedact && trimmed.includes(secretToRedact)) ||
    trimmed.length > 100 ||
    /[\r\n]/.test(trimmed) ||
    /https?:\/\/|refresh_token|access_token|id_token|client_secret|bearer\s+|1\/\/|ya29\./i.test(trimmed)
  ) {
    const errCode =
      cause &&
      typeof cause === "object" &&
      "code" in cause &&
      typeof (cause as { code?: unknown }).code === "string"
        ? (cause as { code: string }).code.trim()
        : "";
    return errCode && /^[A-Za-z0-9_.-]{1,40}$/.test(errCode) ? errCode : "network_error";
  }
  return trimmed;
}

async function exchangeOAuthRefreshToken(refreshToken: string, proxy?: string) {
  const init: RequestInit & { proxy?: string } = {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  };
  if (proxy) init.proxy = proxy;

  let response: Response;
  try {
    response = await fetch(GOOGLE_TOKEN_URL, init);
  } catch (cause) {
    const message = sanitizeNetworkErrorMessage(cause, refreshToken);
    throw new OAuthRefreshError(message, "transient", { cause });
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const accessToken = typeof data?.access_token === "string" ? data.access_token.trim() : "";
  if (!response.ok || !accessToken) {
    const rawCode = typeof data?.error === "string" ? data.error : "";
    const { safeCode, detail } = sanitizeOAuthErrorDetail(rawCode, response.status);
    const permanent = safeCode === "invalid_grant";
    const transient = response.status === 408 || response.status === 429 || response.status >= 500;
    const kind = permanent ? "permanent" : transient ? "transient" : "other";
    throw new OAuthRefreshError(`OAuth refresh failed (${detail})`, kind, {
      httpStatus: response.status,
      oauthCode: safeCode,
    });
  }

  return {
    accessToken,
    refreshToken: typeof data?.refresh_token === "string" ? data.refresh_token.trim() || refreshToken : refreshToken,
    expiresIn: typeof data?.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3600,
    idToken: typeof data?.id_token === "string" ? data.id_token.trim() || undefined : undefined,
  };
}

function extractEmailFromIdToken(idToken?: string): string {
  const raw = typeof idToken === "string" ? idToken.trim() : "";
  if (!raw) return "";
  const parts = raw.split(".");
  if (parts.length < 2 || !parts[1]) return "";
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const email = typeof payload?.email === "string" ? payload.email.trim() : "";
    return email.includes("@") ? email : "";
  } catch {
    return "";
  }
}

export function writeIsolatedAgyOAuthToken(
  isolatedHomeDir: string,
  params: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    idToken?: string;
    idTokenEmail?: string;
    preserveExistingMeta?: boolean;
  }
): void {
  const appDataDir = path.join(isolatedHomeDir, ".gemini", "antigravity-cli");
  const cacheDir = path.join(appDataDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

  const tokenFile = path.join(appDataDir, "antigravity-oauth-token");
  let existingIdToken = "";
  let existingIdTokenEmail = "";
  if (params.preserveExistingMeta !== false) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tokenFile, "utf8")) as Record<string, unknown>;
      const nestedToken =
        parsed?.token && typeof parsed.token === "object"
          ? (parsed.token as Record<string, unknown>)
          : undefined;
      const rawIdToken =
        typeof parsed?.id_token === "string"
          ? parsed.id_token
          : typeof nestedToken?.id_token === "string"
            ? nestedToken.id_token
            : "";
      const rawIdTokenEmail =
        typeof parsed?.id_token_email === "string"
          ? parsed.id_token_email
          : typeof nestedToken?.id_token_email === "string"
            ? nestedToken.id_token_email
            : "";
      existingIdToken = rawIdToken.trim();
      existingIdTokenEmail = rawIdTokenEmail.trim();
    } catch {
      // Ignore missing or malformed existing token files.
    }
  }

  const resolvedIdToken = params.idToken?.trim() || existingIdToken;
  const resolvedIdTokenEmail = params.idTokenEmail?.trim() || existingIdTokenEmail;

  const expiresIn = Math.max(0, Math.trunc(params.expiresIn));
  const expiryIso = new Date(Date.now() + expiresIn * 1000).toISOString();
  const payloadObj: Record<string, unknown> = {
    token: {
      access_token: params.accessToken,
      token_type: "Bearer",
      refresh_token: params.refreshToken,
      expiry: expiryIso,
      expires_in: expiresIn,
    },
    auth_method: "consumer",
  };
  if (resolvedIdToken) payloadObj.id_token = resolvedIdToken;
  if (resolvedIdTokenEmail) payloadObj.id_token_email = resolvedIdTokenEmail;
  const tokenPayload = JSON.stringify(payloadObj);

  const tokenTmp = `${tokenFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tokenTmp, tokenPayload, { mode: 0o600 });
  fs.renameSync(tokenTmp, tokenFile);

  const acpStateFile = path.join(cacheDir, "acp-auth-state.json");
  const acpStateTmp = `${acpStateFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(acpStateTmp, JSON.stringify({ methodId: "oauth-personal" }), {
    mode: 0o600,
  });
  fs.renameSync(acpStateTmp, acpStateFile);
}

function parseRefreshTokens(rawText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushToken = (candidate: string) => {
    const cleaned = candidate.split("|")[0]?.trim() || "";
    if (cleaned.startsWith("1//") && cleaned.length > 16 && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  };

  const trimmed = rawText.trim();
  if (!trimmed) return out;

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string") pushToken(item);
          else if (item && typeof item === "object" && "refresh_token" in item) {
            const rt = (item as Record<string, unknown>).refresh_token;
            if (typeof rt === "string") pushToken(rt);
          }
        }
        if (out.length > 0) return out;
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.refresh_token === "string") pushToken(obj.refresh_token);
        if (Array.isArray(obj.tokens)) {
          for (const item of obj.tokens) {
            if (typeof item === "string") pushToken(item);
          }
        }
        if (out.length > 0) return out;
      }
    } catch {
      // 回退到按行解析
    }
  }

  for (const line of trimmed.split(/\r?\n/)) {
    for (const part of line.split(/[,\s]+/)) {
      if (part) pushToken(part);
    }
  }
  return out;
}

export interface CreateAccountInput {
  engineOverride?: EngineKind | null;
  id?: string;
  label: string;
  email?: string;
  source?: string;
  homeDir?: string;
  proxyUrl?: string;
  status?: AccountStatus;
  tier?: AccountTier;
  concurrencyLimit?: number;
}

export interface UpdateAccountPatch {
  engineOverride?: EngineKind | null;
  label?: string;
  email?: string;
  proxyUrl?: string;
  status?: AccountStatus;
  statusReason?: string;
  tier?: AccountTier;
  modelAccessRule?: ModelAccessRule;
  concurrencyLimit?: number;
}

function getAccountsBaseDir(): string {
  const dir = path.join(getDataRoot(), "accounts");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function copyDirSafe(src: string, dst: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirSafe(srcPath, dstPath);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".log")) continue;
      try {
        fs.copyFileSync(srcPath, dstPath);
      } catch {
        // 忽略被占用或无权限的临时/日志文件
      }
    }
  }
}

function loadAgyAccountIndexMap(): Map<string, string> {
  const map = new Map<string, string>();
  const userHome = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(userHome, "AppData", "Local");
  const indexPaths = [
    path.join(localAppData, "agy-acp", "account-index.json"),
    path.join(userHome, ".local", "share", "agy-acp", "account-index.json"),
  ];
  for (const idxPath of indexPaths) {
    try {
      if (!fs.existsSync(idxPath)) continue;
      const raw = JSON.parse(fs.readFileSync(idxPath, "utf-8")) as Record<string, unknown>;
      for (const [email, uuid] of Object.entries(raw)) {
        if (typeof uuid === "string" && uuid.trim() && email.includes("@")) {
          map.set(uuid.trim().toLowerCase(), email.trim());
        }
      }
    } catch {
      // ignore malformed index
    }
  }
  return map;
}

function isUuidLike(value: string): boolean {
  const trimmed = value.trim().replace(/^magpie_/, "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
}

function readEmailFromAgyDir(dirPath: string): string {
  const candidates = [
    path.join(dirPath, "user.json"),
    path.join(dirPath, "account.json"),
    path.join(dirPath, "auth.json"),
    path.join(dirPath, ".gemini", "antigravity-cli", "user.json"),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
      if (typeof raw.email === "string" && raw.email.trim()) {
        return raw.email.trim();
      }
    } catch {}
  }
  const indexMap = loadAgyAccountIndexMap();
  const baseName = path.basename(dirPath).replace(/^magpie_/, "").toLowerCase();
  return indexMap.get(baseName) || "";
}

async function readEmailFromOAuthToken(dirPath: string, proxyUrl?: string): Promise<string> {
  const tokenCandidates = [
    path.join(dirPath, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    path.join(dirPath, "antigravity-oauth-token"),
  ];
  let accessToken = "";
  let refreshToken = "";
  for (const file of tokenCandidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
      const tokenObj = (raw.token && typeof raw.token === "object" ? raw.token : raw) as Record<string, unknown>;
      if (typeof tokenObj.access_token === "string" && tokenObj.access_token.trim()) {
        accessToken = tokenObj.access_token.trim();
      }
      if (typeof tokenObj.refresh_token === "string" && tokenObj.refresh_token.trim()) {
        refreshToken = tokenObj.refresh_token.trim();
      }
      if (accessToken || refreshToken) break;
    } catch {}
  }

  if (!accessToken && !refreshToken) return "";

  const effectiveProxy = resolveOutboundProxy(proxyUrl) ?? "";
  const fetchUserInfo = async (token: string): Promise<string> => {
    const init: RequestInit & { proxy?: string } = {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    };
    if (effectiveProxy) init.proxy = effectiveProxy;
    const resp = await fetch(GOOGLE_USERINFO_URL, init);
    if (!resp.ok) return "";
    const data = (await resp.json()) as { email?: string };
    return typeof data.email === "string" && data.email.trim() ? data.email.trim() : "";
  };

  if (accessToken) {
    try {
      const email = await fetchUserInfo(accessToken);
      if (email) return email;
    } catch {}
  }

  if (refreshToken) {
    try {
      const body = new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      });
      const init: RequestInit & { proxy?: string } = {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(8000),
      };
      if (effectiveProxy) init.proxy = effectiveProxy;
      const tokenResp = await fetch(GOOGLE_TOKEN_URL, init);
      if (tokenResp.ok) {
        const tokenData = (await tokenResp.json()) as { access_token?: string };
        if (tokenData.access_token) {
          const email = await fetchUserInfo(tokenData.access_token);
          if (email) return email;
        }
      }
    } catch {}
  }

  return "";
}

type OAuthTokens = Awaited<ReturnType<typeof exchangeOAuthRefreshToken>>;
interface AccountAuthQueue {
  tail: Promise<void>;
  renewal?: {
    homeDir: string;
    proxy?: string;
    refreshToken: string;
    result: Promise<OAuthTokens | null>;
  };
}

// The API and the background recovery job use different AccountManager instances.
const accountAuthQueues = new Map<string, AccountAuthQueue>();

async function withAccountAuthLock<T>(accountId: string, work: (queue: AccountAuthQueue) => Promise<T>): Promise<T> {
  const queue = accountAuthQueues.get(accountId) ?? { tail: Promise.resolve() };
  const previous = queue.tail;
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  queue.tail = turn;
  accountAuthQueues.set(accountId, queue);
  await previous;
  try {
    return await work(queue);
  } finally {
    if (queue.tail === turn) accountAuthQueues.delete(accountId);
    release();
  }
}

function renewAccountOAuth(
  queue: AccountAuthQueue,
  account: AccountRecord,
  refreshToken: string,
  proxy?: string,
): Promise<OAuthTokens | null> {
  const existing = queue.renewal;
  if (existing?.homeDir === account.homeDir && existing.proxy === proxy && existing.refreshToken === refreshToken) {
    return existing.result;
  }

  // Share the result with queued callers, including token rotation or a failed exchange.
  const renewal: NonNullable<AccountAuthQueue["renewal"]> = {
    homeDir: account.homeDir,
    proxy,
    refreshToken,
    result: exchangeOAuthRefreshToken(refreshToken, proxy).then((tokens) => {
      const latest = store.getAccount(account.id);
      if (latest?.homeDir !== account.homeDir) return null;
      writeIsolatedAgyOAuthToken(account.homeDir, {
        ...tokens,
        idTokenEmail: latest.email || account.email || undefined,
      });
      renewal.refreshToken = tokens.refreshToken;
      return tokens;
    }),
  };
  queue.renewal = renewal;
  return renewal.result;
}

export class AccountManager {
  private readonly quotaJobs = new Map<string, Promise<AccountRecord | null>>();
  private bulkQuotaJob?: Promise<{ refreshed: number; failed: number; accounts: AccountRecord[] }>;
  private readonly oauthCheckJobs = new Map<boolean, Promise<CheckAllOAuthResult>>();
  private readonly defaultUsageReader: UsageReader = createUsageReader({
    readCredentials: readOAuthCredentials,
  });
  private usageReaderOverride?: UsageReader;

  /** 仅用于测试在实例级注入 UsageReader。 */
  setUsageReaderForTest(reader?: UsageReader): void {
    this.usageReaderOverride = reader;
  }

  listAccounts(): AccountRecord[] {
    return store.listAccounts();
  }

  getAccount(id: string): AccountRecord | null {
    return store.getAccount(id);
  }

  createAccount(input: CreateAccountInput): AccountRecord {
    const now = Date.now();
    const id = input.id?.trim() || `acc_${randomUUID().slice(0, 8)}`;
    const homeDir = input.homeDir?.trim() || path.join(getAccountsBaseDir(), id);
    ensureIsolatedHomeStructure(homeDir);

    const record: AccountRecord = {
      engineOverride: input.engineOverride ?? null,
      id,
      label: input.label.trim() || id,
      email: input.email?.trim() || "",
      source: input.source?.trim() || "manual",
      homeDir,
      proxyUrl: input.proxyUrl?.trim() || "",
      status: input.status ?? "auth_required",
      statusReason: input.status === "ready" ? "" : "Awaiting login",
      tier: input.tier === "pro" ? "pro" : "standard",
      exitIp: "",
      exitCountry: "",
      concurrencyLimit: input.concurrencyLimit ?? getConfig().perAccountConcurrency ?? 2,
      activeWorkers: 0,
      lastVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    store.upsertAccount(record);
    this.emitAccounts();
    return record;
  }

  updateAccount(id: string, patch: UpdateAccountPatch): AccountRecord | null {
    const existing = store.getAccount(id);
    if (!existing) return null;

    const nextStatusReason =
      patch.statusReason !== undefined
        ? patch.statusReason
        : patch.status === "ready"
          ? ""
          : existing.statusReason;

    const next: AccountRecord = {
      ...existing,
      engineOverride: patch.engineOverride !== undefined ? patch.engineOverride : existing.engineOverride,
      label: patch.label !== undefined ? patch.label : existing.label,
      email: patch.email !== undefined ? patch.email : existing.email,
      proxyUrl: patch.proxyUrl !== undefined ? patch.proxyUrl : existing.proxyUrl,
      status: patch.status !== undefined ? patch.status : existing.status,
      statusReason: nextStatusReason,
      modelAccessRule: normalizeModelAccessRule(
        patch.modelAccessRule === undefined ? existing.modelAccessRule : patch.modelAccessRule,
      ),
      tier: patch.tier !== undefined ? (patch.tier === "pro" ? "pro" : "standard") : existing.tier,
      concurrencyLimit:
        patch.concurrencyLimit !== undefined ? patch.concurrencyLimit : existing.concurrencyLimit,
      updatedAt: Date.now(),
    };

    store.upsertAccount(next);
    if (patch.status === "ready") {
      const deleted = store.deleteCooldown(id, "*", "global");
      if (deleted) {
        eventBus.emit("cooldowns", store.listCooldowns(Date.now()));
      }
    }
    this.emitAccounts();
    return next;
  }

  setAccountStatus(id: string, status: AccountStatus, reason = ""): AccountRecord | null {
    return this.updateAccount(id, { status, statusReason: reason });
  }

  deleteAccount(id: string): boolean {
    const deleted = store.deleteAccount(id);
    if (deleted) {
      this.emitAccounts();
    }
    return deleted;
  }

  /**
   * 自动扫描本机现有 agy 与 magpie-agy-acp 隔离账号目录并安全导入到 data/accounts/<id>
   */
  importLocalAccounts(): AccountRecord[] {
    const imported: AccountRecord[] = [];
    const existing = store.listAccounts();
    const existingSources = new Set<string>();
    for (const acc of existing) {
      existingSources.add(`${acc.source}:${acc.email || acc.label}`);
      if (acc.source === "local-agy") {
        existingSources.add("local-agy:default");
      }
      if (acc.source === "magpie-agy-acp") {
        existingSources.add(`magpie-agy-acp:${acc.id.replace(/^magpie_/, "")}`);
      }
    }

    const userHome = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(userHome, "AppData", "Local");

    // 1. 扫描本机默认 agy 目录 (%USERPROFILE%\.gemini\antigravity-cli)
    const defaultAgyCli = path.join(userHome, ".gemini", "antigravity-cli");
    if (fs.existsSync(defaultAgyCli)) {
      const email = readEmailFromAgyDir(defaultAgyCli);
      const dedupKey = `local-agy:${email || "default"}`;
      if (!existingSources.has(dedupKey)) {
        const id = `agy_local_${randomUUID().slice(0, 6)}`;
        const homeDir = path.join(getAccountsBaseDir(), id);
        ensureIsolatedHomeStructure(homeDir);
        copyDirSafe(defaultAgyCli, path.join(homeDir, ".gemini", "antigravity-cli"));
        const hasToken = Boolean(readOAuthRefreshToken(homeDir));
        const acc = this.createAccount({
          id,
          label: email || "Local agy",
          email,
          source: "local-agy",
          homeDir,
          status: hasToken ? "ready" : "auth_required",
        });
        imported.push(acc);
        existingSources.add(dedupKey);
      }
    }

    // 2. 扫描 magpie-agy-acp 隔离账号目录
    const magpieRoots = [
      path.join(localAppData, "agy-acp", "accounts"),
      path.join(userHome, ".local", "share", "agy-acp", "accounts"),
      path.join(localAppData, "agy-acp"),
      path.join(userHome, ".local", "share", "agy-acp"),
    ];

    for (const root of magpieRoots) {
      if (!fs.existsSync(root)) continue;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const srcDir = path.join(root, entry.name);
        const agySubDir = path.join(srcDir, ".gemini", "antigravity-cli");
        if (!fs.existsSync(agySubDir)) continue;

        const email = readEmailFromAgyDir(srcDir);
        const dedupKey = `magpie-agy-acp:${email || entry.name}`;
        if (existingSources.has(dedupKey)) continue;

        const id = `magpie_${entry.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24)}`;
        const homeDir = path.join(getAccountsBaseDir(), id);
        ensureIsolatedHomeStructure(homeDir);
        copyDirSafe(agySubDir, path.join(homeDir, ".gemini", "antigravity-cli"));

        const hasToken = Boolean(readOAuthRefreshToken(homeDir));
        const acc = this.createAccount({
          id,
          label: email || entry.name,
          email,
          source: "magpie-agy-acp",
          homeDir,
          status: hasToken ? "ready" : "auth_required",
        });
        imported.push(acc);
        existingSources.add(dedupKey);
      }
    }

    if (imported.length > 0) {
      void this.syncMissingAccountEmails();
    }
    return imported;
  }

  async syncMissingAccountEmails(): Promise<number> {
    const indexMap = loadAgyAccountIndexMap();
    const accounts = store.listAccounts();
    let updated = 0;

    for (const acc of accounts) {
      const missingEmail = !acc.email.trim();
      const uuidLabel = isUuidLike(acc.label) || acc.label === acc.id || acc.label === "Local agy";
      if (!missingEmail && !uuidLabel) continue;

      let email = acc.email.trim();
      if (!email) {
        const candidateKeys = [
          acc.id.replace(/^magpie_/, "").toLowerCase(),
          acc.label.replace(/^magpie_/, "").toLowerCase(),
        ];
        for (const key of candidateKeys) {
          const hit = indexMap.get(key);
          if (hit) {
            email = hit;
            break;
          }
        }
      }
      if (!email) {
        email = readEmailFromAgyDir(acc.homeDir);
      }
      if (!email) {
        const current = store.getAccount(acc.id);
        if (current && current.homeDir === acc.homeDir && current.status !== "disabled") {
          email = await readEmailFromOAuthToken(current.homeDir, current.proxyUrl);
        }
      }

      if (email && (email !== acc.email || email !== acc.label)) {
        const latest = store.getAccount(acc.id);
        if (!latest || latest.homeDir !== acc.homeDir || latest.email !== acc.email) continue;
        store.upsertAccount({
          ...latest,
          email,
          label: email,
          updatedAt: Date.now(),
        });
        updated++;
      }
    }

    if (updated > 0) {
      this.emitAccounts();
    }
    return updated;
  }

  /**
   * 批量导入 Google OAuth refresh_token，换取 access_token 与邮箱后写入隔离目录
   */
  async importTokens(
    tokens: string[],
    opts?: { proxyUrl?: string }
  ): Promise<ImportRefreshTokensResult> {
    const cleaned = tokens.map((t) => t.trim()).filter(Boolean);
    return this.importRefreshTokens(cleaned.join("\n"), opts);
  }

  async importRefreshTokens(
    rawText: string,
    opts?: { proxyUrl?: string }
  ): Promise<ImportRefreshTokensResult> {
    const tokens = parseRefreshTokens(rawText);
    if (tokens.length === 0) {
      return { imported: 0, updated: 0, failed: 0, results: [] };
    }

    const proxy = resolveOutboundProxy(opts?.proxyUrl);

    let imported = 0;
    let updated = 0;
    let failed = 0;
    const results: ImportTokenItemResult[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const refreshToken = tokens[i]!;
      const index = i + 1;

      try {
        const exchanged = await exchangeOAuthRefreshToken(refreshToken, proxy);
        const accessToken = exchanged.accessToken;

        // 顺带真实探测账号等级（失败不阻断导入，保留原值）
        const detectedTier = await detectAccountTier(accessToken, proxy);

        const userFetchInit: RequestInit & { proxy?: string } = {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(10_000),
        };
        if (proxy) userFetchInit.proxy = proxy;

        let email = "";
        const userResp = await fetch(GOOGLE_USERINFO_URL, userFetchInit);
        if (userResp.ok) {
          const userJson = (await userResp.json().catch(() => ({}))) as Record<string, unknown>;
          if (typeof userJson.email === "string") {
            email = userJson.email.trim();
          }
        }

        const existing = email
          ? store
              .listAccounts()
              .find((a) => a.email && a.email.toLowerCase() === email.toLowerCase())
          : undefined;

        if (existing) {
          ensureIsolatedHomeStructure(existing.homeDir);
          writeIsolatedAgyOAuthToken(existing.homeDir, {
            accessToken: exchanged.accessToken,
            refreshToken: exchanged.refreshToken,
            expiresIn: exchanged.expiresIn,
            idToken: exchanged.idToken,
            idTokenEmail: email || existing.email || undefined,
            preserveExistingMeta: false,
          });
          const now = Date.now();
          store.upsertAccount({
            ...existing,
            ...(detectedTier ? { tier: detectedTier } : {}),
            status: "ready",
            statusReason: "",
            lastVerifiedAt: now,
            updatedAt: now,
          });
          if (store.deleteCooldown(existing.id, "*", "global")) {
            eventBus.emit("cooldowns", store.listCooldowns(now));
          }
          updated++;
          results.push({
            index,
            email: existing.email || email,
            id: existing.id,
            action: "updated",
            ok: true,
          });
        } else {
          const id = `rt_${randomUUID().slice(0, 8)}`;
          const homeDir = path.join(getAccountsBaseDir(), id);
          ensureIsolatedHomeStructure(homeDir);
          writeIsolatedAgyOAuthToken(homeDir, {
            accessToken: exchanged.accessToken,
            refreshToken: exchanged.refreshToken,
            expiresIn: exchanged.expiresIn,
            idToken: exchanged.idToken,
            idTokenEmail: email || undefined,
            preserveExistingMeta: false,
          });
          const acc = this.createAccount({
            id,
            label: email || id,
            email,
            source: "refresh-token",
            homeDir,
            proxyUrl: opts?.proxyUrl?.trim() || "",
            status: "ready",
            tier: detectedTier ?? undefined,
          });
          store.upsertAccount({
            ...acc,
            lastVerifiedAt: Date.now(),
          });
          imported++;
          results.push({
            index,
            email: acc.email,
            id: acc.id,
            action: "imported",
            ok: true,
          });
        }
      } catch (err) {
        failed++;
        results.push({
          index,
          email: "",
          id: "",
          action: "failed",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.emitAccounts();
    return { imported, updated, failed, results };
  }

  /**
   * 同步桌面端 OAuth 凭据到网关：验证 refresh_token 后更新已有账号或新建 desktop-sync 账号
   */
  async syncDesktopOAuthToken(
    input: SyncDesktopOAuthTokenInput
  ): Promise<SyncDesktopOAuthTokenResult> {
    const refreshToken = typeof input.refreshToken === "string" ? input.refreshToken.trim() : "";
    if (!refreshToken) {
      throw new Error("refreshToken is required");
    }

    const inputEmail = typeof input.email === "string" ? input.email.trim() : "";
    const preMatched = inputEmail
      ? store.listAccounts().find((a) => a.email && a.email.toLowerCase() === inputEmail.toLowerCase())
      : undefined;
    const cfg = getConfig();
    const proxy =
      resolveEffectiveProxy(preMatched?.proxyUrl?.trim() || input.proxyUrl?.trim(), cfg) ??
      resolveOutboundProxy();

    const tokens = await exchangeOAuthRefreshToken(refreshToken, proxy);

    let verifiedEmail = "";
    try {
      const userInit: RequestInit & { proxy?: string } = {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
        signal: AbortSignal.timeout(10_000),
      };
      if (proxy) userInit.proxy = proxy;
      const userResp = await fetch(GOOGLE_USERINFO_URL, userInit);
      if (userResp.ok) {
        const userJson = (await userResp.json().catch(() => null)) as Record<string, unknown> | null;
        const candidate = typeof userJson?.email === "string" ? userJson.email.trim() : "";
        if (candidate.includes("@")) {
          verifiedEmail = candidate;
        }
      }
    } catch {
      // userinfo 请求失败时回退解析 id_token 或入参 email
    }

    if (!verifiedEmail) {
      verifiedEmail = extractEmailFromIdToken(tokens.idToken);
    }
    if (!verifiedEmail || !verifiedEmail.includes("@")) {
      throw new OAuthIdentityVerificationError("Unable to verify Google account email");
    }

    const matches = store
      .listAccounts()
      .filter((a) => a.email && a.email.trim().toLowerCase() === verifiedEmail.toLowerCase());
    if (matches.length > 1) {
      throw new Error(`Multiple accounts matched email '${verifiedEmail}'`);
    }

    const resolvedIdToken = tokens.idToken;
    const tokenSummary = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      idToken: tokens.idToken ?? null,
    };
    const existing = matches[0];
    if (existing) {
      ensureIsolatedHomeStructure(existing.homeDir);
      writeIsolatedAgyOAuthToken(existing.homeDir, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
        idToken: resolvedIdToken,
        idTokenEmail: verifiedEmail,
        preserveExistingMeta: false,
      });
      const now = Date.now();
      store.upsertAccount({
        ...existing,
        email: verifiedEmail,
        status: "ready",
        statusReason: "",
        lastVerifiedAt: now,
        updatedAt: now,
      });
      if (store.deleteCooldown(existing.id, "*", "global")) {
        eventBus.emit("cooldowns", store.listCooldowns(now));
      }
      this.emitAccounts();
      return {
        ok: true,
        action: "updated",
        id: existing.id,
        email: verifiedEmail,
        status: "ready",
        token: tokenSummary,
      };
    }

    const id = `dt_${randomUUID().slice(0, 8)}`;
    const homeDir = path.join(getAccountsBaseDir(), id);
    ensureIsolatedHomeStructure(homeDir);
    writeIsolatedAgyOAuthToken(homeDir, {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      idToken: resolvedIdToken,
      idTokenEmail: verifiedEmail,
      preserveExistingMeta: false,
    });
    const created = this.createAccount({
      id,
      label: verifiedEmail,
      email: verifiedEmail,
      source: "desktop-sync",
      homeDir,
      proxyUrl: input.proxyUrl?.trim() || "",
      status: "ready",
    });
    const now = Date.now();
    store.upsertAccount({
      ...created,
      lastVerifiedAt: now,
      updatedAt: now,
    });
    this.emitAccounts();
    return {
      ok: true,
      action: "created",
      id,
      email: verifiedEmail,
      status: "ready",
      token: tokenSummary,
    };
  }

  /**
   * 拉起 Chrome 完成单账号 OAuth 授权，换取并写入 Token 后更新状态为 ready
   */
  async triggerCliLogin(accountId: string): Promise<{ ok: boolean; message: string }> {
    const acc = store.getAccount(accountId);
    if (!acc) {
      return { ok: false, message: `Account '${accountId}' not found` };
    }

    const cfg = getConfig();
    const proxyUrl = resolveEffectiveProxy(acc.proxyUrl, cfg);

    try {
      const { refreshToken } = await authorizeSingleAccountOAuth({
        email: acc.email,
        proxyUrl,
      });
      const tokens = await exchangeOAuthRefreshToken(refreshToken, proxyUrl);
      const profileRequest: RequestInit & { proxy?: string } = {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
        signal: AbortSignal.timeout(10_000),
        ...(proxyUrl ? { proxy: proxyUrl } : {}),
      };
      const profileResponse = await fetch(GOOGLE_USERINFO_URL, profileRequest);
      if (!profileResponse.ok) {
        throw new Error(`Could not verify the authorized Google account (HTTP ${profileResponse.status})`);
      }
      const profile = await profileResponse.json() as { email?: unknown };
      const email = typeof profile.email === "string" ? profile.email.trim() : "";
      if (!email || (acc.email && email.toLowerCase() !== acc.email.trim().toLowerCase())) {
        throw new Error("The authorized Google account does not match the selected account");
      }
      const latest = store.getAccount(accountId);
      if (!latest || latest.homeDir !== acc.homeDir || latest.email !== acc.email || latest.status === "disabled") {
        return { ok: false, message: "Account changed during Chrome OAuth login" };
      }
      writeIsolatedAgyOAuthToken(latest.homeDir, {
        ...tokens,
        idTokenEmail: email || latest.email || undefined,
      });

      const now = Date.now();
      store.upsertAccount({
        ...latest,
        email,
        status: "ready",
        statusReason: "",
        lastVerifiedAt: now,
        updatedAt: now,
      });
      const deleted = store.deleteCooldown(acc.id, "*", "global");
      if (deleted) {
        eventBus.emit("cooldowns", store.listCooldowns(now));
      }
      this.emitAccounts();
      return { ok: true, message: "Chrome OAuth login succeeded" };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const latest = store.getAccount(accountId);
      if (latest?.homeDir === acc.homeDir && latest.status !== "disabled") {
        this.setAccountStatus(accountId, "auth_required", reason);
      }
      return { ok: false, message: reason };
    }
  }

  /**
   * 刷新账号出口与 OAuth 健康状态，不启动推理会话。
   */
  refreshAccount(
    accountId: string,
    opts?: { clearRestriction?: boolean },
  ): Promise<AccountRecord | null> {
    const clearRestriction = Boolean(opts?.clearRestriction);
    return withAccountAuthLock(accountId, async (queue) => {
      const probeStartedAt = Date.now();
      const cooldownProbe: CooldownProbe = { before: findGlobalCooldown(accountId, probeStartedAt), rewritten: false };
      activeCooldownProbes.set(accountId, cooldownProbe);
      try {
        return await this.refreshAccountNow(accountId, queue, probeStartedAt, cooldownProbe, clearRestriction);
      } finally {
        activeCooldownProbes.delete(accountId);
      }
    });
  }

  private async refreshAccountNow(
    accountId: string,
    queue: AccountAuthQueue,
    probeStartedAt: number,
    cooldownProbe: CooldownProbe,
    clearRestriction = false,
  ): Promise<AccountRecord | null> {
    const acc = store.getAccount(accountId);
    if (!acc || acc.status === "disabled") return acc;
    if (!clearRestriction && store.getOperationCooldown(accountId, "probe_error")) return acc;

    const cfg = getConfig();
    const proxy = resolveEffectiveProxy(acc.proxyUrl, cfg) ?? resolveOutboundProxy();
    if (proxy && cfg.strictProxyBinding) {
      const reach = await checkProxyReachable(proxy);
      if (!reach.ok) {
        throw new Error(`Proxy unreachable (strictProxyBinding=true): ${reach.error ?? proxy}`);
      }
    }

    const beforeProbe = store.getAccount(accountId);
    if (!beforeProbe || beforeProbe.homeDir !== acc.homeDir) return null;
    if (beforeProbe.status === "disabled") return beforeProbe;
    const probe = await (acpProbeDeps.probeExit ?? probeAccountExit)(proxy, 4000);
    const afterProbe = store.getAccount(accountId);
    if (!afterProbe || afterProbe.homeDir !== acc.homeDir) return null;
    if (afterProbe.status === "disabled") return afterProbe;
    const probeOk = probe.probeOk ?? Boolean(probe.exitIp?.trim());
    if (!probeOk) {
      console.warn(
        `[exit-probe] exit IP probe failed for account=${acc.id}: ${probe.error ?? "empty exit IP"}`,
      );
    }

    const drift = probeOk
      ? detectExitIpDrift(
          { exitIp: acc.exitIp, exitCountry: acc.exitCountry },
          { exitIp: probe.exitIp, exitCountry: probe.exitCountry },
        )
      : null;
    if (drift?.drifted) {
      console.warn(
        `[risk-control] exit IP drift detected for account=${acc.id}: ${drift.previousExitIp} -> ${drift.currentExitIp}`,
      );
    }

    const exitProbedAt = Date.now();
    const saveResult = (
      status: AccountStatus,
      statusReason: string,
      detectedTier?: AccountTier | null,
      quotaSnapshot?: AccountQuotaSnapshot | null,
      preserveExitBaseline = false,
      probeSucceeded = false,
    ): AccountRecord | null => {
      const latest = store.getAccount(accountId);
      if (!latest || latest.homeDir !== acc.homeDir) return null;

      if (latest.status === "disabled") return latest;
      const preserveRestriction = latest.status === "restricted" && !clearRestriction;
      const effectiveStatus = preserveRestriction ? latest.status : status;
      let effectiveReason = preserveRestriction ? latest.statusReason : statusReason;
      if (!probeOk && effectiveStatus === "ready" && !effectiveReason && !preserveRestriction) {
        effectiveReason = `Exit IP probe failed (keeping cached IP): ${probe.error ?? "unknown"}`;
      }
      const shouldUpdateExit = probeOk && !preserveExitBaseline;

      const nextQuota = quotaSnapshot === undefined
        ? undefined
        : quotaSnapshot === null
          ? null
          : mergeProtectedQuotaSnapshot(latest.quota, quotaSnapshot);

      const updated: AccountRecord = {
        ...latest,
        ...(detectedTier ? { tier: detectedTier } : {}),
        ...(nextQuota !== undefined ? { quota: nextQuota } : {}),
        exitIp: shouldUpdateExit ? probe.exitIp : latest.exitIp,
        exitCountry: shouldUpdateExit ? (probe.exitCountry || latest.exitCountry) : latest.exitCountry,
        status: effectiveStatus,
        statusReason: effectiveReason,
        lastVerifiedAt: shouldUpdateExit ? exitProbedAt : latest.lastVerifiedAt,
        updatedAt: Date.now(),
      };
      store.upsertAccount(updated);
      if (probeSucceeded && effectiveStatus === "ready") {
        if (clearRestriction) {
          let anyDeleted = store.deleteCooldown(latest.id, "*", "global");
          for (const cd of store.listCooldowns(Date.now())) {
            if (cd.accountId === latest.id && RESTRICTION_COOLDOWN_REASONS.has(cd.reason)) {
              if (store.deleteCooldown(cd.accountId, cd.family, cd.scopeType)) {
                anyDeleted = true;
              }
            }
          }
          if (anyDeleted) {
            eventBus.emit("cooldowns", store.listCooldowns(Date.now()));
          }
        } else {
          const before = cooldownProbe.before;
          if (before && !cooldownProbe.rewritten) {
            const current = findGlobalCooldown(latest.id, probeStartedAt);
            if (current && current.untilMs === before.untilMs && current.reason === before.reason &&
                current.consecutiveFailures === before.consecutiveFailures && current.lastError === before.lastError &&
                store.deleteCooldown(latest.id, "*", "global")) {
              eventBus.emit("cooldowns", store.listCooldowns());
            }
          }
        }
      }
      this.emitAccounts();
      return updated;
    };

    if (drift?.drifted && cfg.blockOnExitIpDrift) {
      return saveResult("restricted", drift.reason!, undefined, undefined, true);
    }

    // Validate the isolated refresh token. No ACP session or inference is involved.
    const refreshToken = readOAuthRefreshToken(acc.homeDir);
    if (!refreshToken) {
      return saveResult("auth_required", "Missing OAuth token");
    }

    let tokens: OAuthTokens | null;
    try {
      tokens = await renewAccountOAuth(queue, acc, refreshToken, proxy);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        err instanceof OAuthRefreshError &&
        (err.kind === "permanent" || err.httpStatus === 401 || err.httpStatus === 403)
      ) {
        return saveResult("auth_required", msg.slice(0, 200));
      }
      const latest = store.getAccount(accountId);
      if (!latest || latest.homeDir !== acc.homeDir) return null;
      if (latest.status !== "disabled") recordOAuthProbeError(accountId, err);
      return latest;
    }
    if (!tokens) return null;

    let detectedTier: AccountTier | null = null;
    let quotaSnapshot: AccountQuotaSnapshot | undefined;
    const latest = store.getAccount(accountId);
    if (!latest || latest.homeDir !== acc.homeDir) return null;
    if (latest.status === "disabled") return latest;
    if (isLegacyDirectQuotaEnabled()) {
      try {
        const quotaRes = await fetchAccountQuota({
          accessToken: tokens.accessToken,
          proxyUrl: proxy,
          projectId: acc.quota?.projectId,
        });
        quotaSnapshot = quotaRes.snapshot;
        detectedTier = quotaRes.detectedTier ?? null;
      } catch (err) {
        quotaSnapshot = {
          fetchedAt: Date.now(),
          ...(acc.quota?.projectId ? { projectId: acc.quota.projectId } : {}),
          pools: { gemini_flagship: null, gemini_flash: null, third_party: null },
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return saveResult("ready", "", detectedTier, quotaSnapshot, false, true);
  }

  /**
   * 为所有就绪/已有 OAuth token 的账号并发刷新 access_token 并真实探测等级。
   * 探测失败或网络异常时不覆盖原 tier，逐账号汇总结果；
   * 缺失本地 OAuth token 或 OAuth 明确鉴权失效时同步标为 auth_required。
   */
  async detectAllAccountTiers(opts?: { concurrency?: number }): Promise<DetectAllTiersResult> {
    const cfg = getConfig();
    const accounts = store.listAccounts();
    const concurrency = Math.max(1, Math.min(opts?.concurrency ?? 4, 16));
    const details: DetectTierDetail[] = [];
    let updated = 0;
    let statusChanged = false;
    let pro = 0;
    let standard = 0;
    let failed = 0;
    let cursor = 0;

    const markAuthRequired = (acc: AccountRecord, statusReason: string): void => {
      const latest = store.getAccount(acc.id);
      if (!latest || latest.homeDir !== acc.homeDir || latest.status === "disabled") return;
      store.upsertAccount({
        ...latest,
        status: "auth_required",
        statusReason: statusReason.slice(0, 200),
        updatedAt: Date.now(),
      });
      statusChanged = true;
    };

    const runOne = (accountId: string): Promise<void> => withAccountAuthLock(accountId, async (queue) => {
      const acc = store.getAccount(accountId);
      if (!acc) return;
      if (acc.status === "disabled") {
        details.push({
          id: acc.id,
          label: acc.label,
          email: acc.email,
          ok: false,
          tier: acc.tier,
          reason: "disabled, skipped",
        });
        failed++;
        return;
      }

      const refreshToken = readOAuthRefreshToken(acc.homeDir);
      if (!refreshToken) {
        markAuthRequired(acc, "Missing OAuth token, please re-login");
        details.push({
          id: acc.id,
          label: acc.label,
          email: acc.email,
          ok: false,
          tier: acc.tier,
          reason: "missing OAuth token",
        });
        failed++;
        return;
      }

      const proxy = resolveEffectiveProxy(acc.proxyUrl, cfg) ?? resolveOutboundProxy();
      try {
        const tokens = await renewAccountOAuth(queue, acc, refreshToken, proxy);
        if (!tokens) return;
        const detectedTier = await detectAccountTier(tokens.accessToken, proxy);
        if (!detectedTier) {
          details.push({
            id: acc.id,
            label: acc.label,
            email: acc.email,
            ok: false,
            tier: acc.tier,
            reason: "tier detect unavailable",
          });
          failed++;
          return;
        }

        const latest = store.getAccount(acc.id);
        if (!latest || latest.homeDir !== acc.homeDir) return;
        store.upsertAccount({ ...latest, tier: detectedTier, updatedAt: Date.now() });
        updated++;
        if (detectedTier === "pro") pro++;
        else standard++;
        details.push({
          id: acc.id,
          label: acc.label,
          email: acc.email,
          ok: true,
          tier: detectedTier,
        });
      } catch (err) {
        if (err instanceof OAuthRefreshError && err.kind === "permanent") {
          markAuthRequired(acc, `${err.message}; please re-login`);
        }
        details.push({
          id: acc.id,
          label: acc.label,
          email: acc.email,
          ok: false,
          tier: acc.tier,
          reason: err instanceof Error ? err.message : String(err),
        });
        failed++;
      }
    });

    const workerCount = Math.min(concurrency, accounts.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < accounts.length) {
          const acc = accounts[cursor++];
          if (!acc) break;
          await runOne(acc.id);
        }
      })
    );

    if (updated > 0 || statusChanged) this.emitAccounts();
    return { total: accounts.length, updated, pro, standard, failed, details };
  }

  /**
   * 巡检 OAuth refresh_token，有意包含停用账号时才检查这些账号。
   */
  checkAllOAuthTokens(opts?: {
    concurrency?: number;
    includeDisabled?: boolean;
  }): Promise<CheckAllOAuthResult> {
    const includeDisabled = opts?.includeDisabled === true;
    const existing = this.oauthCheckJobs.get(includeDisabled);
    if (existing) return existing;
    const job = Promise.resolve()
      .then(() => this.checkAllOAuthTokensNow(includeDisabled, opts?.concurrency))
      .finally(() => { this.oauthCheckJobs.delete(includeDisabled); });
    this.oauthCheckJobs.set(includeDisabled, job);
    return job;
  }

  private async checkAllOAuthTokensNow(includeDisabled: boolean, requestedConcurrency = 4): Promise<CheckAllOAuthResult> {
    const concurrency = Number.isFinite(requestedConcurrency)
      ? Math.max(1, Math.min(Math.trunc(requestedConcurrency), 8))
      : 4;

    const now = Date.now();
    const targets = store.listAccounts().filter((acc) =>
      (includeDisabled || acc.status !== "disabled") && !store.getOperationCooldown(acc.id, "probe_error", now));

    let valid = 0;
    let expired = 0;
    let missing = 0;
    let transient = 0;
    let changed = 0;
    const details: Array<CheckOAuthDetail | undefined> = new Array(targets.length);
    let cursor = 0;

    const runOne = async (idx: number) => {
      const target = targets[idx];
      if (!target) return;
      await withAccountAuthLock(target.id, async (queue) => {
        const current = store.getAccount(target.id);
        if (!current || (!includeDisabled && current.status === "disabled")) return;
        if (store.getOperationCooldown(current.id, "probe_error")) return;

        const refreshToken = readOAuthRefreshToken(current.homeDir);
        if (!refreshToken) {
          if (applyOAuthHealthToAccount(current.id, current.homeDir, "missing")) {
            changed++;
          }
          missing++;
          const latest = store.getAccount(current.id) ?? current;
          details[idx] = {
            id: latest.id,
            email: latest.email,
            status: latest.status,
            result: "missing",
          };
          return;
        }

        const cfg = getConfig();
        const proxy = resolveEffectiveProxy(current.proxyUrl, cfg) ?? resolveOutboundProxy();
        try {
          const tokens = await renewAccountOAuth(queue, current, refreshToken, proxy);
          if (tokens) {
            if (applyOAuthHealthToAccount(current.id, current.homeDir, "valid")) {
              changed++;
            }
            valid++;
            const latest = store.getAccount(current.id) ?? current;
            details[idx] = {
              id: latest.id,
              email: latest.email,
              status: latest.status,
              result: "valid",
            };
          } else {
            transient++;
            const latest = store.getAccount(current.id) ?? current;
            details[idx] = {
              id: latest.id,
              email: latest.email,
              status: latest.status,
              result: "transient",
            };
          }
        } catch (err) {
          if (err instanceof OAuthRefreshError && err.kind === "permanent") {
            if (applyOAuthHealthToAccount(current.id, current.homeDir, "expired")) {
              changed++;
            }
            expired++;
            const latest = store.getAccount(current.id) ?? current;
            details[idx] = {
              id: latest.id,
              email: latest.email,
              status: latest.status,
              result: "expired",
            };
          } else {
            transient++;
            const latest = store.getAccount(current.id) ?? current;
            if (latest.homeDir === current.homeDir && (includeDisabled || latest.status !== "disabled")) {
              recordOAuthProbeError(current.id, err);
            }
            details[idx] = {
              id: latest.id,
              email: latest.email,
              status: latest.status,
              result: "transient",
            };
          }
        }
      });
    };

    const workerCount = Math.min(concurrency, targets.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targets.length) {
          const idx = cursor++;
          await runOne(idx);
        }
      })
    );

    if (changed > 0) {
      this.emitAccounts();
    }
    return {
      total: targets.length,
      valid,
      expired,
      missing,
      transient,
      changed,
      details: details.filter((item): item is CheckOAuthDetail => Boolean(item)),
    };
  }

  /** 单点和批量刷新共用并发上限，同一账号复用进行中的请求。 */
  refreshAccountQuota(accountId: string): Promise<AccountRecord | null> {
    const existing = this.quotaJobs.get(accountId);
    if (existing) return existing;
    const job = this.withQuotaSlot(
      (holdSlotUntil) => withAccountAuthLock(accountId, (queue) =>
        this.refreshAccountQuotaNow(accountId, queue, holdSlotUntil)),
      () => { this.quotaJobs.delete(accountId); },
    );
    this.quotaJobs.set(accountId, job);
    return job;
  }

  private async withQuotaSlot<T>(
    work: (holdSlotUntil: (completion: Promise<unknown>) => void) => Promise<T>,
    onRelease: () => void,
  ): Promise<T> {
    if (activeQuotaJobs >= MAX_QUOTA_CONCURRENCY) {
      await new Promise<void>((resolve) => quotaWaiters.push(resolve));
    } else {
      activeQuotaJobs++;
    }
    const release = () => {
      onRelease();
      const next = quotaWaiters.shift();
      if (next) next(); // 直接移交并发槽位，避免新任务插队。
      else activeQuotaJobs--;
    };
    let backgroundCompletion: Promise<unknown> | undefined;
    try {
      return await work((completion) => {
        backgroundCompletion = completion.catch((err) => {
          console.error("[quota] Background usage check failed:", err);
        });
      });
    } finally {
      if (backgroundCompletion) void backgroundCompletion.then(release);
      else release();
    }
  }

  private async refreshAccountQuotaNow(
    accountId: string,
    queue: AccountAuthQueue,
    holdSlotUntil: (completion: Promise<unknown>) => void,
  ): Promise<AccountRecord | null> {
    const acc = store.getAccount(accountId);
    if (!acc || acc.status === "disabled") return acc;

    const cfg = getConfig();
    const proxy = resolveEffectiveProxy(acc.proxyUrl, cfg) ?? resolveOutboundProxy();
    const emptyPools = {
      gemini_flagship: null,
      gemini_flash: null,
      third_party: null,
    };

    const persistQuota = (
      snapshot: AccountQuotaSnapshot,
      detectedTier?: AccountTier | null,
      restriction?: Quota403Restriction
    ): AccountRecord | null => {
      const latest = store.getAccount(accountId);
      if (!latest || latest.homeDir !== acc.homeDir) return null;
      const restrictionUpdate =
        restriction && latest.status !== "disabled"
          ? {
              status: "restricted" as const,
              statusReason: formatQuotaRestrictionReason(restriction),
            }
          : {};
      const updated: AccountRecord = {
        ...latest,
        ...(detectedTier ? { tier: detectedTier } : {}),
        ...restrictionUpdate,
        quota: mergeProtectedQuotaSnapshot(latest.quota, snapshot),
        updatedAt: Date.now(),
      };
      store.upsertAccount(updated);
      if (!this.bulkQuotaJob) this.emitAccounts();
      return updated;
    };

    const projectId = acc.quota?.projectId;
    const formatFailureError = (message: string, restriction?: Quota403Restriction): string => {
      const normalized = message.trim();
      const targetUrl = restriction?.validationUrl;
      if (targetUrl) {
        const suffix = ` (${targetUrl})`;
        const decodedNormalized = normalized.replace(/\\u0026/gi, "&");
        const hasUrl = decodedNormalized.includes(targetUrl);
        if (hasUrl && normalized.length <= MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN) {
          return normalized;
        }
        const urlStart = decodedNormalized.indexOf(targetUrl);
        if (hasUrl && urlStart >= 0 && urlStart + targetUrl.length <= MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN) {
          return truncateWithUrlProtection(normalized, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN);
        }
        const prefix = hasUrl ? decodedNormalized.slice(0, urlStart).replace(/\s*\($/, "").trimEnd() : normalized;
        const maxPrefixLen = Math.max(0, MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN - suffix.length);
        const trimmedPrefix = prefix.slice(0, maxPrefixLen).trimEnd();
        return trimmedPrefix ? `${trimmedPrefix}${suffix}` : targetUrl;
      }
      return truncateWithUrlProtection(
        normalized,
        /https?:\/\//i.test(normalized) ? MAX_URL_REASON_TEXT_LEN : 300,
        MAX_VERIFIED_ERROR_DIAGNOSTIC_LEN
      );
    };
    const failure = (message: string, restriction?: Quota403Restriction) => persistQuota(
      {
        fetchedAt: Date.now(),
        ...(projectId ? { projectId } : {}),
        pools: emptyPools,
        error: formatFailureError(message, restriction),
      },
      undefined,
      restriction
    );
    const credentials = readOAuthCredentials(acc.homeDir);

    if (!isLegacyDirectQuotaEnabled()) {
      const reader = testUsageReader ?? this.usageReaderOverride ?? this.defaultUsageReader;
      const runUsage = (creds: ReturnType<typeof readOAuthCredentials>) =>
        reader.readUsage({
          accountId: acc.id,
          homeDir: acc.homeDir,
          proxyUrl: proxy,
          projectId,
          strictProxyBinding: cfg.strictProxyBinding,
          agyPath: cfg.agyPath,
          credentials: creds,
        });
      let usageResult = await runUsage(credentials);
      if (usageResult.status === "DUE_FOR_RENEWAL" && credentials?.refreshToken) {
        try {
          const tokens = await renewAccountOAuth(queue, acc, credentials.refreshToken, proxy);
          if (!tokens) return null;
          const renewed = readOAuthCredentials(acc.homeDir) ?? {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken || credentials.refreshToken,
            expiresAt: Date.now() + tokens.expiresIn * 1000,
          };
          usageResult = await runUsage(renewed);
        } catch (err) {
          if (err instanceof OAuthRefreshError && err.kind === "permanent") {
            applyOAuthHealthToAccount(acc.id, acc.homeDir, "expired");
          }
          const message = err instanceof Error ? err.message : String(err);
          return failure(`OAuth renewal failed before usage check: ${message}`);
        }
      }
      if (usageResult.status === "ok" && usageResult.snapshot) {
        const latestBeforeSave = store.getAccount(accountId);
        const merged = mergeUsageSnapshotWithPreviousModels(latestBeforeSave?.quota, usageResult.snapshot);
        return persistQuota(merged);
      }
      if (usageResult.status === "STILL_READING") {
        if (usageResult.backgroundCompletion) holdSlotUntil(usageResult.backgroundCompletion);
        return failure(usageResult.message ?? "STILL_READING: usage check continuing in background");
      }
      if (usageResult.status === "DUE_FOR_RENEWAL") {
        return failure(
          usageResult.message ?? "DUE_FOR_RENEWAL: access token expired or expiring within 2 minutes"
        );
      }
      return failure(usageResult.error ?? "Usage check failed", usageResult.restriction);
    }

    if (!credentials) return failure("Missing OAuth token");

    const { refreshToken, expiresAt } = credentials;
    const canUseAccessToken = credentials.accessToken && (
      expiresAt === null ? !refreshToken : expiresAt > Date.now() + (refreshToken ? ACCESS_TOKEN_EXPIRY_BUFFER_MS : 0)
    );
    const fetchQuota = (accessToken: string) => fetchAccountQuota({ accessToken, proxyUrl: proxy, projectId });

    let result: Awaited<ReturnType<typeof fetchQuota>>;
    try {
      if (canUseAccessToken) {
        result = await fetchQuota(credentials.accessToken);
        if (!result.accessTokenRejected || !refreshToken) {
          return persistQuota(result.snapshot, result.detectedTier, result.restriction);
        }
      }
      if (!refreshToken) return failure("Missing or expired OAuth access token");

      const tokens = await renewAccountOAuth(queue, acc, refreshToken, proxy);
      if (!tokens) return null;
      result = await fetchQuota(tokens.accessToken);
    } catch (err) {
      if (err instanceof OAuthRefreshError && err.kind === "permanent") {
        applyOAuthHealthToAccount(acc.id, acc.homeDir, "expired");
      }
      const message = err instanceof Error ? err.message : String(err);
      return failure(message);
    }
    return persistQuota(result.snapshot, result.detectedTier, result.restriction);
  }

  /**
   * 并发刷新所有未禁用账号的三号池配额。
   */
  refreshAllQuotas(opts?: { concurrency?: number }) {
    if (this.bulkQuotaJob) return this.bulkQuotaJob;
    const job = Promise.resolve()
      .then(() => this.refreshAllQuotasNow(opts?.concurrency))
      .finally(() => { this.bulkQuotaJob = undefined; });
    this.bulkQuotaJob = job;
    return job;
  }

  private async refreshAllQuotasNow(requestedConcurrency = MAX_QUOTA_CONCURRENCY) {
    const targets = store.listAccounts().filter((account) => account.status !== "disabled");
    const concurrency = Number.isFinite(requestedConcurrency)
      ? Math.max(1, Math.min(Math.trunc(requestedConcurrency), MAX_QUOTA_CONCURRENCY))
      : MAX_QUOTA_CONCURRENCY;
    let refreshed = 0;
    let failed = 0;
    let cursor = 0;

    const workerCount = Math.min(concurrency, targets.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targets.length) {
          const acc = targets[cursor++];
          try {
            const updated = await this.refreshAccountQuota(acc.id);
            if (updated?.quota && !updated.quota.error) refreshed++;
            else failed++;
          } catch {
            failed++;
          }
        }
      })
    );

    const accounts = store.listAccounts();
    eventBus.emit("accounts", accounts);
    return { refreshed, failed, accounts };
  }

  private emitAccounts(): void {
    eventBus.emit("accounts", store.listAccounts());
  }
}

export const accountManager = new AccountManager();
