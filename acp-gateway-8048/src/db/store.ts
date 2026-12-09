import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { normalizeModelAccessRule } from '../accounts/model-binding';
import { mergeProtectedQuotaSnapshot } from '../accounts/quota-protection';
import type { HistoryMessageSummary } from '../acp/history-matcher';
import type {
  AccountQuotaSnapshot,
  AccountRecord,
  AccountStatus,
  CooldownRecord,
  RequestAttempt,
  RequestLog,
  RequestLogState,
} from '../types';

interface AccountRow {
  id: string;
  label: string;
  email: string;
  source: string;
  home_dir: string;
  proxy_url: string;
  status: string;
  status_reason: string;
  tier: string;
  exit_ip: string;
  exit_country: string;
  concurrency_limit: number;
  active_workers: number;
  last_verified_at: number | null;
  quota_json: string | null;
  model_access_json: string | null;
  engine_override: string | null;
  created_at: number;
  updated_at: number;
}

interface CooldownRow {
  account_id: string;
  family: string;
  scope_type: string;
  reason: string;
  until_ms: number;
  consecutive_failures: number;
  last_error: string;
}

export interface OperationCooldownRecord {
  accountId: string;
  kind: string;
  untilMs: number;
  reason: string;
  updatedAt: number;
}

interface RequestLogRow {
  id: string;
  model: string;
  family: string;
  endpoint: string;
  stream: number;
  state: string;
  http_status: number | null;
  started_at: number;
  duration_ms: number | null;
  switch_count: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_hit: number | null;
  cached_tokens: number | null;
  attempts_json: string;
}

interface ConfigKvRow {
  key: string;
  value_json: string;
  updated_at: number;
}

interface StickyAffinityRow {
  sticky_key: string;
  account_id: string;
  last_used_at: number;
  cached_tokens: number;
  cache_written_at: number;
}

export interface StickyAffinityRecord {
  stickyKey: string;
  accountId: string;
  lastUsedAt: number;
  cachedTokens: number;
  cacheWrittenAt: number;
}

export const DEFAULT_ACP_SESSION_TTL_MS = 6 * 60 * 60 * 1000;

export interface AcpSessionMidTurnMeta {
  awaitingTools: Array<{
    id: string;
    name: string;
    mcpName: string;
    args: Record<string, unknown>;
  }>;
}

interface AcpSessionRow {
  sticky_key: string;
  session_id: string;
  account_id: string;
  home_dir?: string | null;
  proxy_url?: string | null;
  model: string;
  system_hash: string;
  tools_hash: string;
  sensitive_filter_fingerprint: string;
  committed_hashes_json: string;
  committed_normalized_json?: string | null;
  committed_summaries_json?: string;
  mid_turn?: number;
  committed_count?: number;
  mid_turn_meta_json?: string | null;
  updated_at: number;
}

export interface AcpSessionRecord {
  stickyKey: string;
  sessionId: string;
  accountId: string;
  homeDir?: string;
  proxy?: string | null;
  model: string;
  systemHash: string;
  toolsHash: string;
  sensitiveFilterFingerprint?: string;
  committedHashes: string[];
  committedNormalized?: string[];
  committedSummaries?: HistoryMessageSummary[];
  midTurn?: boolean;
  committedCount?: number;
  midTurnMeta?: AcpSessionMidTurnMeta | null;
  updatedAt: number;
}

function encodeCompactText(text: string): string {
  return `z1:${deflateSync(Buffer.from(text, 'utf8')).toString('base64')}`;
}

function decodeCompactText(value: string): string {
  if (!value.startsWith('z1:')) {
    return value;
  }
  return inflateSync(Buffer.from(value.slice(3), 'base64')).toString('utf8');
}

function rowToAcpSession(row: AcpSessionRow): AcpSessionRecord | null {
  let committedHashes: string[];
  try {
    const parsed = JSON.parse(row.committed_hashes_json);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
      console.warn(
        `[store] corrupted acp_sessions.committed_hashes_json for sticky_key=${row.sticky_key}; deleting row`
      );
      return null;
    }
    committedHashes = parsed;
  } catch (err) {
    console.warn(
      `[store] failed to parse acp_sessions.committed_hashes_json for sticky_key=${row.sticky_key}: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }

  let committedNormalized: string[] | null = null;
  if (typeof row.committed_normalized_json === 'string' && row.committed_normalized_json.length > 0) {
    try {
      const rawJson = decodeCompactText(row.committed_normalized_json);
      const parsed = JSON.parse(rawJson);
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
        console.warn(
          `[store] corrupted acp_sessions.committed_normalized_json for sticky_key=${row.sticky_key}; deleting row`
        );
        return null;
      }
      committedNormalized = parsed.map((item) => decodeCompactText(item));
    } catch (err) {
      console.warn(
        `[store] failed to parse acp_sessions.committed_normalized_json for sticky_key=${row.sticky_key}: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  let committedSummaries: HistoryMessageSummary[] = [];
  if (typeof row.committed_summaries_json === 'string' && row.committed_summaries_json.length > 0) {
    try {
      const parsed = JSON.parse(row.committed_summaries_json);
      if (!Array.isArray(parsed)) {
        console.warn(
          `[store] corrupted acp_sessions.committed_summaries_json for sticky_key=${row.sticky_key}; deleting row`
        );
        return null;
      }
      committedSummaries = parsed.map((item: unknown) => {
        if (
          !item ||
          typeof item !== 'object' ||
          typeof (item as HistoryMessageSummary).exactHash !== 'string' ||
          typeof (item as HistoryMessageSummary).norm !== 'string' ||
          typeof (item as HistoryMessageSummary).mediaCount !== 'number' ||
          typeof (item as HistoryMessageSummary).hasRawMedia !== 'boolean'
        ) {
          throw new Error('Invalid HistoryMessageSummary item');
        }
        const s = item as HistoryMessageSummary;
        return {
          exactHash: s.exactHash,
          norm: decodeCompactText(s.norm),
          mediaCount: s.mediaCount,
          hasRawMedia: s.hasRawMedia,
        };
      });
    } catch (err) {
      console.warn(
        `[store] failed to parse acp_sessions.committed_summaries_json for sticky_key=${row.sticky_key}: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  let midTurnMeta: AcpSessionMidTurnMeta | null = null;
  if (typeof row.mid_turn_meta_json === 'string' && row.mid_turn_meta_json.length > 0) {
    try {
      const rawJson = decodeCompactText(row.mid_turn_meta_json);
      const parsed = JSON.parse(rawJson) as AcpSessionMidTurnMeta | null;
      if (parsed !== null) {
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.awaitingTools)) {
          throw new Error('Invalid mid_turn_meta_json');
        }
        midTurnMeta = parsed;
      }
    } catch (err) {
      console.warn(
        `[store] failed to parse acp_sessions.mid_turn_meta_json for sticky_key=${row.sticky_key}: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  const resolvedCommittedNormalized =
    committedNormalized && committedNormalized.length > 0
      ? committedNormalized
      : committedSummaries.map((s) => s.norm);

  return {
    stickyKey: row.sticky_key,
    sessionId: row.session_id,
    accountId: row.account_id,
    homeDir: row.home_dir ?? undefined,
    proxy: row.home_dir == null ? undefined : (row.proxy_url ?? null),
    model: row.model,
    systemHash: row.system_hash,
    toolsHash: row.tools_hash,
    sensitiveFilterFingerprint: row.sensitive_filter_fingerprint ?? '',
    committedHashes,
    committedNormalized: resolvedCommittedNormalized,
    committedSummaries,
    midTurn: Boolean(row.mid_turn),
    committedCount:
      typeof row.committed_count === 'number' && row.committed_count > 0
        ? row.committed_count
        : committedHashes.length,
    midTurnMeta,
    updatedAt: row.updated_at,
  };
}

function rowToStickyAffinity(row: StickyAffinityRow): StickyAffinityRecord {
  return {
    stickyKey: row.sticky_key,
    accountId: row.account_id,
    lastUsedAt: row.last_used_at,
    cachedTokens: row.cached_tokens,
    cacheWrittenAt: row.cache_written_at,
  };
}

function parseAccountQuota(row: AccountRow): AccountQuotaSnapshot | null {
  if (!row.quota_json) return null;
  try {
    const snapshot = JSON.parse(row.quota_json) as AccountQuotaSnapshot | null;
    if (snapshot === null) return null;
    if (!Number.isFinite(snapshot.fetchedAt) || !snapshot.pools
      || (snapshot.projectId !== undefined && typeof snapshot.projectId !== 'string')
      || (snapshot.error !== undefined && typeof snapshot.error !== 'string')) {
      throw new Error('Invalid quota snapshot');
    }
    if (
      snapshot.subscriptionTier !== undefined &&
      snapshot.subscriptionTier !== 'ULTRA' &&
      snapshot.subscriptionTier !== 'PRO' &&
      snapshot.subscriptionTier !== 'FREE'
    ) {
      delete (snapshot as unknown as Record<string, unknown>).subscriptionTier;
    }
    for (const key of ['gemini_flagship', 'gemini_flash', 'third_party'] as const) {
      const pool = snapshot.pools[key];
      if (pool === null) continue;
      if (!pool || pool.pool !== key || typeof pool.label !== 'string'
        || !Number.isFinite(pool.percentage) || !Number.isFinite(pool.remainingFraction)
        || (pool.resetTime !== null && typeof pool.resetTime !== 'string')
        || (pool.bottleneckModel !== null && typeof pool.bottleneckModel !== 'string')
        || (pool.window5h !== null && !Number.isFinite(pool.window5h))
        || (pool.windowWeekly !== null && !Number.isFinite(pool.windowWeekly))
        || !Array.isArray(pool.models)) {
        throw new Error('Invalid quota pool');
      }
      for (const model of pool.models) {
        if (!model || typeof model.id !== 'string' || typeof model.displayName !== 'string'
          || !Number.isFinite(model.percentage)) {
          throw new Error('Invalid model quota');
        }
      }
    }
    return snapshot;
  } catch {
    console.warn(`[store] invalid accounts.quota_json for id=${row.id}`);
    return null;
  }
}

function rowToAccount(row: AccountRow): AccountRecord {
  return {
    engineOverride: row.engine_override === 'acp' || row.engine_override === 'tui' ? row.engine_override : null,
    id: row.id,
    label: row.label,
    email: row.email,
    source: row.source,
    homeDir: row.home_dir,
    proxyUrl: row.proxy_url,
    status: row.status as AccountStatus,
    statusReason: row.status_reason,
    tier: row.tier === 'pro' ? 'pro' : 'standard',
    exitIp: row.exit_ip,
    exitCountry: row.exit_country,
    concurrencyLimit: row.concurrency_limit,
    activeWorkers: row.active_workers,
    lastVerifiedAt: row.last_verified_at,
    quota: parseAccountQuota(row),
    modelAccessRule: normalizeModelAccessRule(
      row.model_access_json === null ? undefined : JSON.parse(row.model_access_json),
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCooldown(row: CooldownRow): CooldownRecord {
  return {
    accountId: row.account_id,
    family: row.family,
    scopeType: row.scope_type,
    reason: row.reason,
    untilMs: row.until_ms,
    consecutiveFailures: row.consecutive_failures,
    lastError: row.last_error,
  };
}

function rowToRequestLog(row: RequestLogRow): RequestLog {
  let attempts: RequestAttempt[] = [];
  try {
    const parsed = JSON.parse(row.attempts_json) as unknown;
    attempts = Array.isArray(parsed)
      ? parsed
          .filter((item): item is RequestAttempt => Boolean(item) && typeof item === 'object')
          .map((item) => ({ ...item }))
      : [];
  } catch {
    attempts = [];
  }
  return {
    id: row.id,
    model: row.model,
    family: row.family,
    endpoint: row.endpoint,
    stream: row.stream === 1,
    state: row.state as RequestLogState,
    httpStatus: row.http_status ?? undefined,
    startedAt: row.started_at,
    durationMs: row.duration_ms ?? undefined,
    switchCount: row.switch_count,
    inputTokens: row.input_tokens ?? undefined,
    outputTokens: row.output_tokens ?? undefined,
    cacheHit: row.cache_hit === null || row.cache_hit === undefined ? undefined : row.cache_hit === 1,
    cachedTokens: row.cached_tokens ?? undefined,
    attempts,
  };
}

const DEFAULT_DB_PATH = 'data/gateway.db';

/**
 * 判断当前进程是否跑在 `bun test` 下。
 * 依次覆盖：NODE_ENV=test、Bun.argv 含 `test`、以及直接执行 `.test.ts` 文件。
 */
function isTestRun(): boolean {
  if (process.env.NODE_ENV === 'test') return true;
  const argv =
    typeof Bun !== 'undefined' && Array.isArray(Bun.argv) ? Bun.argv : process.argv;
  return argv.some((a) => a === 'test' || a.endsWith('.test.ts'));
}

/**
 * 解析数据库文件路径。优先级：
 *   1. 构造时显式传入的路径；
 *   2. 环境变量 `AGY_DB_PATH`；
 *   3. 测试运行（bun test）→ `:memory:`，彻底隔离，绝不污染生产库；
 *   4. 默认 `data/gateway.db`。
 */
export function resolveGatewayDbPath(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.AGY_DB_PATH) return process.env.AGY_DB_PATH;
  if (isTestRun()) return ':memory:';
  return DEFAULT_DB_PATH;
}

export class GatewayStore {
  public readonly db: Database;

  constructor(dbPath?: string) {
    const resolved = resolveGatewayDbPath(dbPath);
    if (resolved !== ':memory:') {
      mkdirSync(dirname(resolved), { recursive: true });
    }
    this.db = new Database(resolved, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        home_dir TEXT NOT NULL DEFAULT '',
        proxy_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ready',
        status_reason TEXT NOT NULL DEFAULT '',
        tier TEXT NOT NULL DEFAULT 'standard',
        exit_ip TEXT NOT NULL DEFAULT '',
        exit_country TEXT NOT NULL DEFAULT '',
        concurrency_limit INTEGER NOT NULL DEFAULT 2,
        active_workers INTEGER NOT NULL DEFAULT 0,
        last_verified_at INTEGER,
        quota_json TEXT DEFAULT NULL,
        model_access_json TEXT DEFAULT NULL,
        engine_override TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cooldowns (
        account_id TEXT NOT NULL,
        family TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        until_ms INTEGER NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 1,
        last_error TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (account_id, family, scope_type)
      );

      CREATE INDEX IF NOT EXISTS idx_cooldowns_until ON cooldowns (until_ms);

      CREATE TABLE IF NOT EXISTS operation_cooldowns (
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        until_ms INTEGER NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_operation_cooldowns_until ON operation_cooldowns (until_ms);

      CREATE TABLE IF NOT EXISTS request_logs (
        id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        family TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        stream INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        http_status INTEGER,
        started_at INTEGER NOT NULL,
        duration_ms INTEGER,
        switch_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_hit INTEGER,
        cached_tokens INTEGER,
        attempts_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_request_logs_started ON request_logs (started_at DESC);

      CREATE TABLE IF NOT EXISTS config_kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sticky_affinity (
        sticky_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        last_used_at INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cache_written_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_sticky_affinity_last_used ON sticky_affinity (last_used_at DESC);

      CREATE TABLE IF NOT EXISTS acp_sessions (
        sticky_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        home_dir TEXT DEFAULT NULL,
        proxy_url TEXT DEFAULT NULL,
        model TEXT NOT NULL,
        system_hash TEXT NOT NULL,
        tools_hash TEXT NOT NULL,
        sensitive_filter_fingerprint TEXT NOT NULL DEFAULT '',
        committed_hashes_json TEXT NOT NULL,
        committed_normalized_json TEXT NOT NULL DEFAULT '[]',
        committed_summaries_json TEXT NOT NULL DEFAULT '[]',
        mid_turn INTEGER NOT NULL DEFAULT 0,
        committed_count INTEGER NOT NULL DEFAULT 0,
        mid_turn_meta_json TEXT DEFAULT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_acp_sessions_updated_at ON acp_sessions (updated_at);
    `);

    // 老库平滑升级：若缺少 tier / quota_json 列则补上
    const columns = this.db
      .query<{ name: string }, []>('PRAGMA table_info(accounts)')
      .all();
    if (!columns.some((c) => c.name === 'tier')) {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN tier TEXT NOT NULL DEFAULT 'standard';`);
    }
    if (!columns.some((c) => c.name === 'quota_json')) {
      this.db.exec(`ALTER TABLE accounts ADD COLUMN quota_json TEXT DEFAULT NULL;`);
    }
    if (!columns.some((c) => c.name === 'model_access_json')) {
      try {
        this.db.exec('ALTER TABLE accounts ADD COLUMN model_access_json TEXT DEFAULT NULL');
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes('duplicate column name: model_access_json')) throw err;
      }
    }

    if (!columns.some((c) => c.name === 'engine_override')) {
      try {
        this.db.exec('ALTER TABLE accounts ADD COLUMN engine_override TEXT');
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes('duplicate column name: engine_override')) throw err;
      }
    }

    const requestLogColumns = this.db
      .query<{ name: string }, []>('PRAGMA table_info(request_logs)')
      .all();
    if (!requestLogColumns.some((c) => c.name === 'cache_hit')) {
      this.db.exec(`ALTER TABLE request_logs ADD COLUMN cache_hit INTEGER;`);
    }
    if (!requestLogColumns.some((c) => c.name === 'cached_tokens')) {
      this.db.exec(`ALTER TABLE request_logs ADD COLUMN cached_tokens INTEGER;`);
    }

    const acpSessionColumns = this.db
      .query<{ name: string }, []>('PRAGMA table_info(acp_sessions)')
      .all();
    if (!acpSessionColumns.some((c) => c.name === 'home_dir')) this.db.exec('ALTER TABLE acp_sessions ADD COLUMN home_dir TEXT DEFAULT NULL');
    if (!acpSessionColumns.some((c) => c.name === 'proxy_url')) this.db.exec('ALTER TABLE acp_sessions ADD COLUMN proxy_url TEXT DEFAULT NULL');
    if (!acpSessionColumns.some((c) => c.name === 'sensitive_filter_fingerprint')) {
      this.db.exec(
        `ALTER TABLE acp_sessions ADD COLUMN sensitive_filter_fingerprint TEXT NOT NULL DEFAULT '';`
      );
    }
    if (!acpSessionColumns.some((c) => c.name === 'committed_summaries_json')) {
      this.db.exec(
        `ALTER TABLE acp_sessions ADD COLUMN committed_summaries_json TEXT NOT NULL DEFAULT '[]';`
      );
    }
    if (!acpSessionColumns.some((c) => c.name === 'committed_normalized_json')) {
      this.db.exec(
        `ALTER TABLE acp_sessions ADD COLUMN committed_normalized_json TEXT NOT NULL DEFAULT '[]';`
      );
    }
    if (!acpSessionColumns.some((c) => c.name === 'mid_turn')) {
      this.db.exec(
        `ALTER TABLE acp_sessions ADD COLUMN mid_turn INTEGER NOT NULL DEFAULT 0;`
      );
    }
    if (!acpSessionColumns.some((c) => c.name === 'committed_count')) {
      this.db.exec(
        `ALTER TABLE acp_sessions ADD COLUMN committed_count INTEGER NOT NULL DEFAULT 0;`
      );
    }
    if (!acpSessionColumns.some((c) => c.name === 'mid_turn_meta_json')) {
      this.db.exec(
        `ALTER TABLE acp_sessions ADD COLUMN mid_turn_meta_json TEXT DEFAULT NULL;`
      );
    }
  }

  // --------------------------------------------------------------------------
  // Accounts CRUD
  // --------------------------------------------------------------------------

  listAccounts(): AccountRecord[] {
    const rows = this.db
      .query<AccountRow, []>('SELECT * FROM accounts ORDER BY created_at ASC')
      .all();
    return rows.map(rowToAccount);
  }

  getAccount(id: string): AccountRecord | null {
    const row = this.db
      .query<AccountRow, [string]>('SELECT * FROM accounts WHERE id = ?')
      .get(id);
    return row ? rowToAccount(row) : null;
  }

  upsertAccount(account: AccountRecord, opts?: { allowClearQuota?: boolean }): void {
    // Lock the read/merge/write together to protect against concurrent connections.
    this.db.transaction(() => {
      const existingRow = this.db
        .query<AccountRow, [string]>('SELECT * FROM accounts WHERE id = ?')
        .get(account.id);
      const existing = existingRow && account.quota ? parseAccountQuota(existingRow) : null;
      const quota = account.quota && existing
        ? mergeProtectedQuotaSnapshot(existing, account.quota)
        : account.quota;
      const quotaJson = quota ? JSON.stringify(quota)
        : opts?.allowClearQuota === true ? null : existingRow?.quota_json ?? null;
      // Undefined preserves the existing value; an explicit null clears it.
      const engineOverride = account.engineOverride === undefined
        ? existingRow?.engine_override ?? null
        : account.engineOverride;
      const modelAccessJson = account.modelAccessRule === undefined
        ? null
        : JSON.stringify(normalizeModelAccessRule(account.modelAccessRule));
      this.db
        .query(
          `INSERT INTO accounts (
            id, label, email, source, home_dir, proxy_url, status, status_reason,
            tier, exit_ip, exit_country, concurrency_limit, active_workers,
            last_verified_at, quota_json, model_access_json, engine_override, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            label = excluded.label,
            email = excluded.email,
            source = excluded.source,
            home_dir = excluded.home_dir,
            proxy_url = excluded.proxy_url,
            status = excluded.status,
            status_reason = excluded.status_reason,
            tier = excluded.tier,
            exit_ip = excluded.exit_ip,
            exit_country = excluded.exit_country,
            concurrency_limit = excluded.concurrency_limit,
            active_workers = excluded.active_workers,
            last_verified_at = excluded.last_verified_at,
            quota_json = excluded.quota_json,
            model_access_json = COALESCE(excluded.model_access_json, accounts.model_access_json),
            engine_override = excluded.engine_override,
            updated_at = excluded.updated_at`
        )
        .run(
          account.id,
          account.label,
          account.email,
          account.source,
          account.homeDir,
          account.proxyUrl,
          account.status,
          account.statusReason,
          account.tier,
          account.exitIp,
          account.exitCountry,
          account.concurrencyLimit,
          account.activeWorkers,
          account.lastVerifiedAt,
          quotaJson,
          modelAccessJson,
          engineOverride,
          account.createdAt,
          account.updatedAt
        );
    }).immediate();
  }

  deleteAccount(id: string): boolean {
    const res = this.db.query('DELETE FROM accounts WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // --------------------------------------------------------------------------
  // Cooldowns CRUD
  // --------------------------------------------------------------------------

  listCooldowns(nowMs = Date.now()): CooldownRecord[] {
    const rows = this.db
      .query<CooldownRow, [number]>(
        'SELECT * FROM cooldowns WHERE until_ms > ? ORDER BY until_ms ASC'
      )
      .all(nowMs);
    return rows.map(rowToCooldown);
  }

  upsertCooldown(cd: CooldownRecord): void {
    this.db
      .query(
        `INSERT INTO cooldowns (
          account_id, family, scope_type, reason, until_ms, consecutive_failures, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, family, scope_type) DO UPDATE SET
          reason = excluded.reason,
          until_ms = excluded.until_ms,
          consecutive_failures = excluded.consecutive_failures,
          last_error = excluded.last_error`
      )
      .run(
        cd.accountId,
        cd.family,
        cd.scopeType,
        cd.reason,
        cd.untilMs,
        cd.consecutiveFailures,
        cd.lastError
      );
  }

  deleteCooldown(accountId: string, family: string, scopeType: string): boolean {
    const res = this.db
      .query('DELETE FROM cooldowns WHERE account_id = ? AND family = ? AND scope_type = ?')
      .run(accountId, family, scopeType);
    return res.changes > 0;
  }

  pruneExpiredCooldowns(nowMs = Date.now()): number {
    const res = this.db.query('DELETE FROM cooldowns WHERE until_ms <= ?').run(nowMs);
    return res.changes;
  }

  // Operation backoff is independent of scheduler cooldowns.
  getOperationCooldown(accountId: string, kind: string, nowMs = Date.now()): OperationCooldownRecord | null {
    const record = this.db
      .query<OperationCooldownRecord, [string, string]>(
        'SELECT account_id AS accountId, kind, until_ms AS untilMs, reason, updated_at AS updatedAt FROM operation_cooldowns WHERE account_id = ? AND kind = ?'
      )
      .get(accountId, kind);
    if (!record || record.untilMs > nowMs) return record;
    this.db.query('DELETE FROM operation_cooldowns WHERE account_id = ? AND kind = ? AND until_ms <= ?')
      .run(accountId, kind, nowMs);
    return null;
  }

  setOperationCooldown(accountId: string, kind: string, untilMs: number, reason = '', nowMs = Date.now()): void {
    this.db.query(`
      INSERT INTO operation_cooldowns (account_id, kind, until_ms, reason, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(account_id, kind) DO UPDATE SET
        until_ms = excluded.until_ms, reason = excluded.reason, updated_at = excluded.updated_at
    `).run(accountId, kind, untilMs, reason, nowMs);
  }

  deleteOperationCooldown(accountId: string, kind: string): boolean {
    return this.db.query('DELETE FROM operation_cooldowns WHERE account_id = ? AND kind = ?')
      .run(accountId, kind).changes > 0;
  }

  listOperationCooldowns(kind?: string, nowMs = Date.now()): OperationCooldownRecord[] {
    const select = 'SELECT account_id AS accountId, kind, until_ms AS untilMs, reason, updated_at AS updatedAt FROM operation_cooldowns WHERE until_ms > ?';
    return kind === undefined
      ? this.db.query<OperationCooldownRecord, [number]>(select + ' ORDER BY until_ms ASC').all(nowMs)
      : this.db.query<OperationCooldownRecord, [number, string]>(select + ' AND kind = ? ORDER BY until_ms ASC')
        .all(nowMs, kind);
  }

  pruneExpiredOperationCooldowns(nowMs = Date.now()): number {
    return this.db.query('DELETE FROM operation_cooldowns WHERE until_ms <= ?').run(nowMs).changes;
  }

  // --------------------------------------------------------------------------
  // Request Logs CRUD
  // --------------------------------------------------------------------------

  upsertRequestLog(log: RequestLog): void {
    this.db
      .query(
        `INSERT INTO request_logs (
          id, model, family, endpoint, stream, state, http_status,
          started_at, duration_ms, switch_count, input_tokens, output_tokens, cache_hit, cached_tokens, attempts_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          state = excluded.state,
          http_status = excluded.http_status,
          duration_ms = excluded.duration_ms,
          switch_count = excluded.switch_count,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cache_hit = excluded.cache_hit,
          cached_tokens = excluded.cached_tokens,
          attempts_json = excluded.attempts_json`
      )
      .run(
        log.id,
        log.model,
        log.family,
        log.endpoint,
        log.stream ? 1 : 0,
        log.state,
        log.httpStatus ?? null,
        log.startedAt,
        log.durationMs ?? null,
        log.switchCount,
        log.inputTokens ?? null,
        log.outputTokens ?? null,
        log.cacheHit === undefined ? null : log.cacheHit ? 1 : 0,
        log.cachedTokens ?? null,
        JSON.stringify(log.attempts)
      );
  }

  getRequestLogById(id: string): RequestLog | null {
    const row = this.db
      .query<RequestLogRow, [string]>('SELECT * FROM request_logs WHERE id = ?')
      .get(id);
    return row ? rowToRequestLog(row) : null;
  }

  reconcileOrphanRunningRequests(nowMs = Date.now()): number {
    const res = this.db
      .query(
        `UPDATE request_logs
         SET state = 'failed',
             http_status = COALESCE(http_status, 503),
             duration_ms = COALESCE(duration_ms, MAX(0, ? - started_at))
         WHERE state = 'running'`
      )
      .run(nowMs);
    return res.changes;
  }

  getRecentRequestLogs(limit = 100): RequestLog[] {
    const safeLimit =
      typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
        ? Math.min(Math.floor(limit), 10_000)
        : 100;
    const rows = this.db
      .query<RequestLogRow, [number]>(
        'SELECT * FROM request_logs ORDER BY started_at DESC LIMIT ?'
      )
      .all(safeLimit);
    return rows.map(rowToRequestLog);
  }

  pruneOldRequestLogs(maxRetained: number): number {
    if (maxRetained <= 0) return 0;
    const res = this.db
      .query(
        `DELETE FROM request_logs
         WHERE state != 'running'
           AND id NOT IN (
             SELECT id FROM request_logs WHERE state != 'running' ORDER BY started_at DESC LIMIT ?
           )`
      )
      .run(maxRetained);
    return res.changes;
  }

  // --------------------------------------------------------------------------
  // Config KV CRUD
  // --------------------------------------------------------------------------

  getConfigValue<T>(key: string): T | null {
    const row = this.db
      .query<ConfigKvRow, [string]>('SELECT * FROM config_kv WHERE key = ?')
      .get(key);
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setConfigValue<T>(key: string, value: T): void {
    this.db
      .query(
        `INSERT INTO config_kv (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), Date.now());
  }

  getAllConfigValues(): Record<string, unknown> {
    const rows = this.db.query<ConfigKvRow, []>('SELECT * FROM config_kv').all();
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      try {
        result[row.key] = JSON.parse(row.value_json);
      } catch {
        // ignore malformed json
      }
    }
    return result;
  }

  // --------------------------------------------------------------------------
  // Sticky Affinity CRUD
  // --------------------------------------------------------------------------

  loadStickyAffinities(
    maxAgeMs = 30 * 24 * 60 * 60 * 1000,
    limit = 4096,
    nowMs = Date.now()
  ): StickyAffinityRecord[] {
    const cutoff = nowMs - maxAgeMs;
    const rows = this.db
      .query<StickyAffinityRow, [number, number]>(
        `SELECT * FROM sticky_affinity
         WHERE last_used_at >= ?
         ORDER BY last_used_at DESC
         LIMIT ?`
      )
      .all(cutoff, limit);
    return rows.map(rowToStickyAffinity);
  }

  upsertStickyAffinity(record: StickyAffinityRecord): void {
    this.db
      .query(
        `INSERT INTO sticky_affinity (
          sticky_key, account_id, last_used_at, cached_tokens, cache_written_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(sticky_key) DO UPDATE SET
          account_id = excluded.account_id,
          last_used_at = excluded.last_used_at,
          cached_tokens = excluded.cached_tokens,
          cache_written_at = excluded.cache_written_at`
      )
      .run(
        record.stickyKey,
        record.accountId,
        record.lastUsedAt,
        record.cachedTokens,
        record.cacheWrittenAt
      );
  }

  deleteStickyAffinity(stickyKey: string): boolean {
    const res = this.db
      .query('DELETE FROM sticky_affinity WHERE sticky_key = ?')
      .run(stickyKey);
    return res.changes > 0;
  }

  pruneStickyAffinities(
    maxAgeMs = 30 * 24 * 60 * 60 * 1000,
    maxRows = 4096,
    nowMs = Date.now()
  ): number {
    const cutoff = nowMs - maxAgeMs;
    const expired = this.db
      .query('DELETE FROM sticky_affinity WHERE last_used_at < ?')
      .run(cutoff);
    let excessChanges = 0;
    if (maxRows > 0) {
      const excess = this.db
        .query(
          `DELETE FROM sticky_affinity
           WHERE sticky_key NOT IN (
             SELECT sticky_key FROM sticky_affinity ORDER BY last_used_at DESC LIMIT ?
           )`
        )
        .run(maxRows);
      excessChanges = excess.changes;
    }
    return expired.changes + excessChanges;
  }

  // --------------------------------------------------------------------------
  // ACP Sessions CRUD (cross-restart session/resume persistence)
  // --------------------------------------------------------------------------

  getAcpSession(
    stickyKey: string,
    nowMs = Date.now(),
    ttlMs = DEFAULT_ACP_SESSION_TTL_MS
  ): AcpSessionRecord | null {
    const row = this.db
      .query<AcpSessionRow, [string]>('SELECT * FROM acp_sessions WHERE sticky_key = ?')
      .get(stickyKey);
    if (!row) return null;
    if (nowMs - row.updated_at > ttlMs) {
      this.deleteAcpSession(stickyKey);
      return null;
    }
    const record = rowToAcpSession(row);
    if (!record) {
      this.deleteAcpSession(stickyKey);
      return null;
    }
    return record;
  }

  upsertAcpSession(record: AcpSessionRecord): void {
    const encodedSummaries = (record.committedSummaries ?? []).map((s) => ({
      exactHash: s.exactHash,
      norm: encodeCompactText(s.norm),
      mediaCount: s.mediaCount,
      hasRawMedia: s.hasRawMedia,
    }));
    const encodedMidTurnMeta = record.midTurnMeta
      ? encodeCompactText(JSON.stringify(record.midTurnMeta))
      : null;
    const normalizedList =
      record.committedNormalized ?? record.committedSummaries?.map((s) => s.norm) ?? [];
    const encodedCommittedNormalized =
      normalizedList.length === 0
        ? '[]'
        : encodeCompactText(JSON.stringify(normalizedList));

    this.db
      .query(
        `INSERT INTO acp_sessions (
          sticky_key, session_id, account_id, home_dir, proxy_url, model, system_hash, tools_hash,
          sensitive_filter_fingerprint, committed_hashes_json, committed_normalized_json,
          committed_summaries_json, mid_turn, committed_count, mid_turn_meta_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sticky_key) DO UPDATE SET
          session_id = excluded.session_id,
          account_id = excluded.account_id,
          home_dir = excluded.home_dir,
          proxy_url = excluded.proxy_url,
          model = excluded.model,
          system_hash = excluded.system_hash,
          tools_hash = excluded.tools_hash,
          sensitive_filter_fingerprint = excluded.sensitive_filter_fingerprint,
          committed_hashes_json = excluded.committed_hashes_json,
          committed_normalized_json = excluded.committed_normalized_json,
          committed_summaries_json = excluded.committed_summaries_json,
          mid_turn = excluded.mid_turn,
          committed_count = excluded.committed_count,
          mid_turn_meta_json = excluded.mid_turn_meta_json,
          updated_at = excluded.updated_at`
      )
      .run(
        record.stickyKey,
        record.sessionId,
        record.accountId,
        record.homeDir ?? null,
        record.proxy ?? null,
        record.model,
        record.systemHash,
        record.toolsHash,
        record.sensitiveFilterFingerprint ?? '',
        JSON.stringify(record.committedHashes),
        encodedCommittedNormalized,
        JSON.stringify(encodedSummaries),
        record.midTurn ? 1 : 0,
        record.committedCount ?? record.committedHashes.length,
        encodedMidTurnMeta,
        record.updatedAt
      );
  }

  deleteAcpSession(stickyKey: string): boolean {
    const res = this.db
      .query('DELETE FROM acp_sessions WHERE sticky_key = ?')
      .run(stickyKey);
    return res.changes > 0;
  }

  pruneAcpSessions(ttlMs = DEFAULT_ACP_SESSION_TTL_MS, nowMs = Date.now()): number {
    const cutoff = nowMs - ttlMs;
    const res = this.db.query('DELETE FROM acp_sessions WHERE updated_at < ?').run(cutoff);
    return res.changes;
  }

  close(): void {
    this.db.close();
  }
}

export const store = new GatewayStore();
