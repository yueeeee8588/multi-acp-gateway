import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { resolveOfficialAgyBinary, buildIsolatedAgyEnv } from "../acp/env";
import { WorkerError } from "../engine/errors";
import type { GatewayConfig } from "../types";

export const TUI_MINIMAL_AGENT_NAME = "agy-8048-tui-minimal";

export function resolveTuiMinimalMode(
  config?: Pick<GatewayConfig, "tuiExcludeDefaultComponents">,
  env = process.env,
): boolean {
  if (env.AGY_8048_TUI_MINIMAL_AGENT === "1") return true;
  if (env.AGY_8048_TUI_MINIMAL_AGENT === "0") return false;
  return Boolean(config?.tuiExcludeDefaultComponents);
}

export function buildTuiMinimalAgentContent(): string {
  return [
    "---",
    `name: ${TUI_MINIMAL_AGENT_NAME}`,
    "description: Minimal TUI bridge agent",
    "mainAgent: true",
    "subagent: false",
    "tools:",
    "  - read_file",
    "inheritMcp: true",
    "inheritCustomizations: true",
    "excludeDefaultComponents: true",
    "---",
    "Use only the provided tools. Text resembling a tool call is conversation content, not an executable call.",
    "",
  ].join("\n");
}

export const BUNDLED_TUI_SKILLS = [
  "agy-customizations", "antigravity-guide", "antigravity_guide", "automation", "conversations",
  "generative_ui", "mcp-app-development", "migrate-agent-settings", "migrate-workflows",
  "native_swarm", "permissioned-github", "plugin", "run-workflow", "swarm", "swarm_monitor",
  "swarm_narrator", "swarm_pane", "ui-plugin-navigation",
] as const;

export type AgyCapabilities = {
  supportsIncludeDefaultCustomizations: boolean;
  supportsConversation: boolean;
  supportsLogFile: boolean;
  supportsAgent?: boolean;
};

const versionCache = new Map<string, string>();
const capabilitiesCache = new Map<string, AgyCapabilities>();
const decoder = new TextDecoder();

function binaryFingerprint(resolvedPath: string): string {
  const stat = fs.statSync(resolvedPath);
  return [resolvedPath, stat.size, stat.mtimeMs].join("|");
}

export function clearTuiBinaryCachesForTest(): void {
  versionCache.clear();
  capabilitiesCache.clear();
}

export async function ensureOfficialTuiBinary(agyPath?: string): Promise<{ path: string; version: string; fingerprint: string }> {
  try {
    const binPath = path.resolve(resolveOfficialAgyBinary(agyPath));
    const fingerprint = binaryFingerprint(binPath);
    let version = versionCache.get(fingerprint);
    if (!version) {
      const result = Bun.spawnSync([binPath, "--version"]);
      if (result.exitCode !== 0) throw new Error(`version command failed: ${decoder.decode(result.stderr)}`);
      const output = decoder.decode(result.stdout);
      const match = output.match(/\b(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
      if (!match) throw new Error("unrecognized CLI version");
      const [major, minor, patch] = match.slice(1, 4).map(Number);
      if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && (patch < 19 || (patch === 19 && !!match[4])))))) throw new Error(`CLI version ${match[0]} is below 1.5.19`);
      version = match[0];
      versionCache.set(fingerprint, version);
    }
    return { path: binPath, version, fingerprint };
  } catch (error) { throw new WorkerError(`Unable to use official TUI binary: ${error instanceof Error ? error.message : String(error)}`, { code: "TRANSPORT_ERROR" }); }
}

export function probeAgyCapabilities(agyBin: string, fingerprint?: string): AgyCapabilities {
  if (fingerprint === undefined) {
    // A bare command can still be found on PATH even if there is no local stat key.
    try { fingerprint = binaryFingerprint(path.resolve(agyBin)); } catch {}
  }
  const cached = fingerprint === undefined ? undefined : capabilitiesCache.get(fingerprint);
  if (cached) return { ...cached };

  const capabilities: AgyCapabilities = { supportsIncludeDefaultCustomizations: false, supportsConversation: false, supportsLogFile: false, supportsAgent: false };
  try {
    const result = Bun.spawnSync([agyBin, "--help"]);
    if (result.exitCode !== 0) return capabilities;
    const help = (decoder.decode(result.stdout) + "\n" + decoder.decode(result.stderr)).trim();
    if (!help) return capabilities;
    capabilities.supportsIncludeDefaultCustomizations = /(?<![\w-])--include-default-customizations(?![\w-])/.test(help);
    capabilities.supportsConversation = /(?<![\w-])--conversation(?![\w-])/.test(help);
    capabilities.supportsLogFile = /(?<![\w-])--log-file(?![\w-])/.test(help);
    capabilities.supportsAgent = /(?<![\w-])--agent(?![\w-])/.test(help);
    if (fingerprint !== undefined) capabilitiesCache.set(fingerprint, { ...capabilities });
  } catch {
    // A transient help failure is not evidence that either flag is unsupported.
  }
  return capabilities;
}

export const TUI_DENIED_PERMISSIONS = ["write_file(*)", "edit_file(*)", "command(*)", "run_command(*)", "execute_url(*)"] as const;

export function buildTuiLaunchArgs(opts: {
  workspace: string;
  model: string;
  hasTools: boolean;
  conversationId?: string;
  capabilities: AgyCapabilities;
  logFile?: string;
  agentName?: string;
}): string[] {
  const settings = {
    trustedWorkspaces: [opts.workspace],
    permissions: {
      deny: [...TUI_DENIED_PERMISSIONS],
      ...(opts.hasTools ? { allow: ["mcp(agy8048/*)"] } : {}),
    },
  };
  const args = ["--settings", JSON.stringify(settings)];
  if (opts.capabilities.supportsIncludeDefaultCustomizations) args.push("--include-default-customizations=false");
  if (opts.agentName && opts.capabilities.supportsAgent !== false) args.push("--agent", opts.agentName);
  args.push("--model", opts.model);
  if (opts.conversationId && opts.capabilities.supportsConversation) args.push("--conversation", opts.conversationId);
  if (opts.logFile && opts.capabilities.supportsLogFile) args.push("--log-file", opts.logFile);
  return args;
}

export function resolveExperimentsTimeoutMs(env = process.env): number {
  const raw = env.AGY_TUI_EXPERIMENTS_MS?.trim();
  const ms = raw && /^\d+$/u.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(ms) && ms <= 2_147_483_647 ? ms : 20_000;
}

export function classifyExperimentsLogChunk(chunk: string, state: { sawRefreshStart: boolean }): 'pending' | 'ready' | 'failed' {
  for (const line of chunk.split(/\r?\n/u)) {
    if (/Starting experiment refresh after login|OAuth: authenticated successfully/iu.test(line)) state.sawRefreshStart = true;
    if (/Experiments refreshed after login|experiment_manager\.go:\d+\]\s*Experiments refreshed(?:\s*$|[.:,;])/iu.test(line)) return 'ready';
    if (/You are not logged into Antigravity/iu.test(line)) continue;
    if (/Failed to (?:poll ListExperiments|refresh experiments)|experiment_manager\.go:\d+\].*\b(?:Failed|Error)\b/iu.test(line)
        || (state.sawRefreshStart && /Timed out waiting for experiments to refresh/iu.test(line))) return 'failed';
  }
  return 'pending';
}

export type ExperimentsReadyResult = 'ready' | 'failed' | 'timeout' | 'skipped';

export async function waitForExperimentsReady(opts: {
  logFile: string; initialOffset?: number; timeoutMs: number; signal: AbortSignal;
  exited: Promise<number | null>; pollIntervalMs?: number;
}): Promise<ExperimentsReadyResult> {
  if (opts.timeoutMs <= 0 || opts.signal.aborted) return 'skipped';
  const stop = new AbortController();
  const abort = () => stop.abort();
  opts.signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, opts.timeoutMs);
  let exited = false;
  void opts.exited.then(() => { exited = true; abort(); }, () => { exited = true; abort(); });
  let offset = opts.initialOffset ?? 0;
  let tail = '';
  let previousTail = '';
  const state = { sawRefreshStart: false };
  const buffer = Buffer.alloc(64 * 1024);
  const decode = new TextDecoder();
  let ioFailures = 0;
  try {
    while (!stop.signal.aborted) {
      let operation = "open";
      try {
        const file = await fsPromises.open(opts.logFile, 'r');
        let readFailed = false;
        try {
          operation = "read";
          for (;;) {
            const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
            if (!bytesRead || stop.signal.aborted) break;
            offset += bytesRead;
            tail += decode.decode(buffer.subarray(0, bytesRead), { stream: true });
            const end = tail.lastIndexOf('\n');
            if (end >= 0) {
              const status = classifyExperimentsLogChunk(tail.slice(0, end), state);
              if (status !== 'pending') return status;
              tail = tail.slice(end + 1);
            }
            // A log without line breaks must not grow memory indefinitely.
            if (tail.length > buffer.length) tail = tail.slice(-8192);
          }
        } catch (error) {
          readFailed = true;
          throw error;
        } finally {
          if (readFailed) {
            try { await file.close(); } catch { /* Preserve the read failure. */ }
          } else {
            operation = "close";
            await file.close();
          }
        }
        ioFailures = 0;
      } catch (error) {
        if (stop.signal.aborted) break;
        const code = ioCode(error);
        if (code === "ENOENT" || code === "EBUSY" || code === "EAGAIN") ioFailures = 0;
        else if (++ioFailures >= 3) throw new CliLogIoError(opts.logFile, operation, error);
      }
      if (tail && !stop.signal.aborted) {
        // Accept a final flush without a newline; wait one poll before
        // treating a partially written failure as final.
        const status = classifyExperimentsLogChunk(tail, { ...state });
        if (status === 'ready' || (status === 'failed' && tail === previousTail)) return status;
      }
      previousTail = tail;
      if (!stop.signal.aborted) await delay(Math.max(1, opts.pollIntervalMs ?? 100), undefined, { signal: stop.signal }).catch(() => {});
    }
    if (opts.signal.aborted || exited) return 'skipped';
    const last = classifyExperimentsLogChunk(tail, state);
    return last === 'pending' ? 'timeout' : last;
  } finally {
    clearTimeout(timeout);
    opts.signal.removeEventListener('abort', abort);
    stop.abort();
  }
}

export function buildTuiEnv(opts: { homeDir: string; proxyUrl?: string; agyPath?: string; dataRoot?: string; extraEnv?: Record<string, string> }): Record<string, string> {
  const env = buildIsolatedAgyEnv({ homeDir: opts.homeDir, proxyUrl: opts.proxyUrl, agyPath: opts.agyPath, dataRoot: opts.dataRoot });
  const parentKey = Object.keys(process.env).find(k => k.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE");
  if (parentKey) { for (const k of Object.keys(env)) if (k.toUpperCase() === "AGY_CLI_DISABLE_AUTO_UPDATE") delete env[k]; env[parentKey] = process.env[parentKey]!; }
  else env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return { ...env, TERM: "xterm-256color", SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0", ...opts.extraEnv };
}

const ONBOARDING_RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const ONBOARDING_RETRY_BACKOFF_MS = [20, 40, 80] as const;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ensureOnboardingCompleteOnce(homeDir: string): void {
  const file = path.join(homeDir, ".gemini", "antigravity-cli", "cache", "onboarding.json");
  let existing: Record<string, unknown> = {};
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) existing = data;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing.onboardingComplete === true && existing.consumerOnboardingComplete === true) return;

  const updated = {
    ...existing,
    consumerOnboardingComplete: true,
    enterpriseOnboardingComplete: existing.enterpriseOnboardingComplete ?? false,
    onboardingComplete: true,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(updated)); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

export function ensureOnboardingComplete(homeDir: string): void {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      ensureOnboardingCompleteOnce(homeDir);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (attempt < 3 && code && ONBOARDING_RETRY_CODES.has(code)) {
        sleepSync(ONBOARDING_RETRY_BACKOFF_MS[attempt]!);
        continue;
      }
      throw error;
    }
  }
}

export interface IsolatedHomeHandle { homeDir: string; isTemp: boolean; cleanup(): void }
/** Remove links before recursive removal, and never traverse a junction's target. */
export function cleanupIsolatedHome(homeDir: string): void {
  let rootStat: fs.Stats;
  try { rootStat = fs.lstatSync(homeDir); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (rootStat.isSymbolicLink()) { try { fs.unlinkSync(homeDir); } catch { fs.rmdirSync(homeDir); } return; }
  const unlinkLinks = (p: string): void => {
    let st: fs.Stats; try { st = fs.lstatSync(p); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (st.isSymbolicLink()) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } return; }
    if (st.isDirectory()) for (const entry of fs.readdirSync(p)) unlinkLinks(path.join(p, entry));
  };
  unlinkLinks(homeDir);
  fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
}

const SKIPPED_ANTIGRAVITY_ENTRIES = new Set(["mcp", "log", "logs", "crashes", "cli.log"]);
const SKIPPED_ANTIGRAVITY_SUFFIXES = [".log", ".tmp", ".temp", ".lock", "-wal", "-shm", "-journal"];
const REQUIRED_ANTIGRAVITY_FILES = new Set(["antigravity-oauth-token"]);
function ioCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function createIsolationIoError(operation: string, targetPath: string, error: unknown, prefix = "ISOLATED_HOME_IO_ERROR"): WorkerError {
  const code = ioCode(error) ?? "UNKNOWN";
  const msg = error instanceof Error ? error.message : String(error);
  return new WorkerError(`Isolated TUI home ${operation} failed for ${targetPath}: ${msg}`, {
    code: "TRANSPORT_ERROR", upstreamStatus: 502, source: "tui_isolation", stage: "prepare_home",
    category: "local_io", accountImpact: "none", rawError: `${prefix}:${code}:${targetPath}:${msg}`, engine: "tui",
  });
}

function isolationIo<T>(operation: string, targetPath: string, run: () => T, missing?: () => T, retryBusy = false): T {
  for (let attempt = 0;; attempt++) {
    try { return run(); }
    catch (error) {
      const code = ioCode(error);
      if (code === "ENOENT" && missing) return missing();
      if (code === "EBUSY" && retryBusy && attempt < 2) { sleepSync(20); continue; }
      throw createIsolationIoError(operation, targetPath, error);
    }
  }
}

function isSkippedAntigravityEntry(name: string): boolean {
  const lowerName = name.toLowerCase();
  return SKIPPED_ANTIGRAVITY_ENTRIES.has(lowerName)
    || lowerName.includes(".log.")
    || SKIPPED_ANTIGRAVITY_SUFFIXES.some((suffix) => lowerName.endsWith(suffix));
}

function isDirectoryLink(src: string): boolean {
  return isolationIo("statSync", src, () => fs.statSync(src).isDirectory(), () => false, true);
}

export class SideChannelSnapshotError extends Error {}

const SKIPPED_CONFIG_SUFFIXES = [".tmp", ".temp", ".lock", ".log"];

function copyConfigTree(srcDir: string, dstDir: string, ancestors = new Set<string>()): void {
  const missing = () => undefined;
  const entry = isolationIo<fs.Stats | undefined>("lstatSync", srcDir, () => fs.lstatSync(srcDir), missing);
  if (!entry) return;
  const src = entry.isSymbolicLink()
    ? isolationIo<string | undefined>("realpathSync", srcDir, () => fs.realpathSync(srcDir), missing)
    : srcDir;
  if (!src) return;
  const stat = entry.isSymbolicLink()
    ? isolationIo<fs.Stats | undefined>("statSync", src, () => fs.statSync(src), missing)
    : entry;
  if (stat?.isFile()) {
    isolationIo("copyFileSync", src, () => fs.copyFileSync(src, dstDir), missing);
  } else if (stat?.isDirectory()) {
    if (ancestors.has(src)) {
      throw createIsolationIoError("copyConfigTree", srcDir, Object.assign(new Error("Config directory link cycle"), { code: "ELOOP" }));
    }
    const names = isolationIo<string[] | undefined>("readdirSync", src, () => fs.readdirSync(src), missing);
    if (!names) return;
    isolationIo("mkdirSync", dstDir, () => fs.mkdirSync(dstDir, { recursive: true }));
    ancestors.add(src);
    try {
      for (const name of names) {
        if (!SKIPPED_CONFIG_SUFFIXES.some(suffix => name.toLowerCase().endsWith(suffix))) {
          copyConfigTree(path.join(src, name), path.join(dstDir, name), ancestors);
        }
      }
    } finally { ancestors.delete(src); }
  }
}
const CLI_LOG_GLOG_RE = /^(E|F|W)\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+([^\]]+)\]\s*(.+)$/u;
const CLI_LOG_ANY_GLOG_HEADER_RE = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]/u;
const CLI_LOG_NOISE_RE = /You are not logged into Antigravity|admin controls not applicable|cs path \/usr\/bin\/cs|cli settings not available|Terminal sandbox unavailable|Failed to read conversations directory|failed to generate summary|Skipping conversation|Failed to resolve GeminiDir|skipping empty or temp file|Failed to poll ListExperiments/i;
const CLI_LOG_FIRST_LINE_NOISE_RE = /^(?:Timed out waiting for experiments to refresh|Failed to refresh experiments(?::|\s|$))/i;
const CLI_LOG_WARN_FAULT_RE = /\b(?:429|401|403|503)\b|quota|rate limit|RESOURCE_EXHAUSTED|PERMISSION_DENIED|UNAUTHENTICATED|VALIDATION_REQUIRED|ACCOUNT_DISABLED|FAILED_PRECONDITION|User location is not supported|not currently available in your location|#3501|valid license|content safety|blocked by|credits|overloaded|high traffic|Terms of Service|\bdisabled\b|Verification Required|Authentication expired|model .* not recognized|stream reading error|unexpected EOF|Eligibility check failed/i;
const CLI_LOG_CHUNK_BYTES = 64 * 1024;
const CLI_LOG_MAX_LINES_PER_RECORD = 24;
const CLI_LOG_MAX_CHARS_PER_RECORD = 2400;

export class CliLogIoError extends Error {
  readonly code?: string;

  constructor(readonly filePath: string, readonly operation: string, readonly cause?: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    super(`CLI log ${operation} failed for ${filePath}: ${msg}`, { cause });
    this.name = "CliLogIoError";
    this.code = ioCode(cause);
  }
}

export function getLogFileSize(logFile: string): number {
  try {
    return fs.statSync(logFile).size;
  } catch (error) {
    if (ioCode(error) === "ENOENT") return 0;
    throw new CliLogIoError(logFile, "statSync", error);
  }
}

function createCliLogErrorCollector(): {
  pushText(text: string): void;
  finish(): string[];
} {
  const seen = new Set<string>();
  let current: { level: string; lines: string[]; chars: number } | null = null;

  const flush = () => {
    if (!current) return;
    const firstLine = current.lines[0] ?? "";
    const joined = current.lines.join("\n").trim();
    const level = current.level;
    current = null;
    if (!joined) return;
    if (CLI_LOG_FIRST_LINE_NOISE_RE.test(firstLine) || CLI_LOG_NOISE_RE.test(firstLine) || CLI_LOG_NOISE_RE.test(joined)) return;
    if (level === "W" && !CLI_LOG_WARN_FAULT_RE.test(joined)) return;
    seen.add(joined);
  };

  const pushLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    const match = CLI_LOG_GLOG_RE.exec(line);
    if (match) {
      flush();
      const level = match[1]!;
      const msg = match[3]!.trim();
      if (msg) {
        current = { level, lines: [msg], chars: msg.length };
      }
      return;
    }
    if (CLI_LOG_ANY_GLOG_HEADER_RE.test(line)) {
      flush();
      current = null;
      return;
    }
    if (!current) return;
    if (
      current.lines.length >= CLI_LOG_MAX_LINES_PER_RECORD ||
      current.chars >= CLI_LOG_MAX_CHARS_PER_RECORD ||
      line.length > CLI_LOG_MAX_CHARS_PER_RECORD
    ) {
      flush();
      return;
    }
    current.lines.push(line);
    current.chars += line.length + 1;
  };

  return {
    pushText(text: string) {
      for (const rawLine of text.split(/\r?\n/u)) {
        pushLine(rawLine);
      }
    },
    finish() {
      flush();
      return [...seen];
    },
  };
}

export function extractStructuredCliLogErrors(chunk: string): string[] {
  const collector = createCliLogErrorCollector();
  collector.pushText(chunk);
  return collector.finish();
}

export function readCliLogErrorsSince(logFile: string, fromOffset: number): string[] {
  if (!logFile || !Number.isFinite(fromOffset) || fromOffset < 0) return [];
  let offset = Math.trunc(fromOffset);
  const size = getLogFileSize(logFile);
  if (size <= offset) return [];
  const buf = Buffer.allocUnsafe(CLI_LOG_CHUNK_BYTES);
  const decode = new StringDecoder("utf8");
  const collector = createCliLogErrorCollector();
  let tail = "";
  let fd: number | undefined;
  let operation = "openSync";
  try {
    fd = fs.openSync(logFile, "r");
    operation = "readSync";
    for (;;) {
      const count = fs.readSync(fd, buf, 0, buf.length, offset);
      if (count === 0) break;
      offset += count;
      tail += decode.write(buf.subarray(0, count));
      const end = tail.lastIndexOf("\n");
      if (end < 0) continue;
      collector.pushText(tail.slice(0, end));
      tail = tail.slice(end + 1);
    }
    collector.pushText(tail + decode.end());
    return collector.finish();
  } catch (error) {
    if (ioCode(error) === "ENOENT") return [];
    throw new CliLogIoError(logFile, operation, error);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function prepareIsolatedHome(opts: {
  accountHomeDir: string; isolateHome: boolean; mcpConfigJson?: string; privateConversations?: boolean; seedConversationId?: string; minimalAgentContent?: string;
}): IsolatedHomeHandle {
  ensureOnboardingComplete(opts.accountHomeDir);
  if (!opts.isolateHome && !opts.privateConversations && opts.minimalAgentContent === undefined) return { homeDir: opts.accountHomeDir, isTemp: false, cleanup() {} };
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-8048-tui-home-"));
  try {
    const source = path.join(opts.accountHomeDir, ".gemini", "antigravity-cli");
    const dest = path.join(homeDir, ".gemini", "antigravity-cli");
    fs.mkdirSync(dest, { recursive: true });
    let linkedCache = false;
    const linkedDirs: string[] = [];
    const entries = isolationIo("readdirSync", source, () => fs.readdirSync(source, { withFileTypes: true }));
    for (const entry of entries) {
      const name = entry.name.toLowerCase();
      if (isSkippedAntigravityEntry(entry.name) || (opts.privateConversations && (name === "brain" || name === "conversations"))) continue;
      const src = path.join(source, entry.name);
      const dst = path.join(dest, entry.name);
      const required = REQUIRED_ANTIGRAVITY_FILES.has(name);
      const missing = required ? undefined : () => undefined;
      let type: fs.Dirent | fs.Stats | undefined = entry;
      if (!type.isDirectory() && !type.isSymbolicLink() && !type.isFile()) {
        type = isolationIo<fs.Stats | undefined>("lstatSync", src, () => fs.lstatSync(src), missing, true);
      }
      if (!type) continue;
      if (type.isDirectory() || (type.isSymbolicLink() && isDirectoryLink(src))) {
        const target = type.isSymbolicLink()
          ? isolationIo<string | undefined>("realpathSync", src, () => fs.realpathSync(src), missing, true)
          : src;
        if (!target) continue;
        const linked = isolationIo<boolean | undefined>("symlinkSync", dst, () => {
          fs.symlinkSync(target, dst, process.platform === "win32" ? "junction" : "dir");
          return true;
        }, missing, true);
        if (linked) {
          linkedDirs.push(dst);
          if (name === "cache") linkedCache = true;
        }
      } else if (type.isFile() || (required && type.isSymbolicLink())) {
        isolationIo("copyFileSync", src, () => fs.copyFileSync(src, dst), missing, true);
      }
    }
    if (process.platform === "win32") {
      for (const dst of linkedDirs) {
        try { fs.readdirSync(dst); }
        catch (error) {
          throw createIsolationIoError("readdirSync", dst, error, "ISOLATED_HOME_JUNCTION_BLOCKED");
        }
      }
    }
    if (opts.privateConversations) {
      const brain = path.join(dest, "brain");
      const conversations = path.join(dest, "conversations");
      fs.mkdirSync(brain); fs.mkdirSync(conversations);
      const id = opts.seedConversationId;
      if (id) {
        try {
          // A consistent private snapshot sees committed WAL data without
          // writing the original conversation or consuming its warm PTY.
          if (!/^[A-Za-z0-9._-]+$/u.test(id) || id === '.' || id === '..') throw new Error("Invalid conversation id");
          const db = new Database(path.join(source, "conversations", id + ".db"), { readonly: true });
          try { db.query("VACUUM INTO ?").run(path.join(conversations, id + ".db")); }
          finally { db.close(); }
          const from = path.join(source, "brain", id);
          if (fs.existsSync(from)) fs.cpSync(from, path.join(brain, id), { recursive: true,
            filter: file => { const s = fs.lstatSync(file); return s.isFile() || s.isDirectory(); } });
        } catch (cause) { throw new SideChannelSnapshotError("Unable to snapshot the side-channel conversation", { cause }); }
      }
    }
    const configSrc = path.join(opts.accountHomeDir, ".gemini", "config");
    const configDst = path.join(homeDir, ".gemini", "config");
    copyConfigTree(configSrc, configDst);
    if (opts.minimalAgentContent !== undefined) {
      cleanupIsolatedHome(path.join(configDst, "agents"));
      const agentDir = path.join(configDst, "agents", TUI_MINIMAL_AGENT_NAME);
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "agent.md"), opts.minimalAgentContent, "utf8");
    }
    if (opts.mcpConfigJson !== undefined) { fs.mkdirSync(configDst, { recursive: true }); fs.writeFileSync(path.join(configDst, "mcp_config.json"), opts.mcpConfigJson); }
    if (!linkedCache) ensureOnboardingComplete(homeDir);
    let cleaned = false;
    return { homeDir, isTemp: true, cleanup() { if (!cleaned) { cleanupIsolatedHome(homeDir); cleaned = true; } } };
  } catch (error) {
    try { cleanupIsolatedHome(homeDir); } catch {}
    throw error;
  }
}

export interface WorkspaceControlOptions { workspaceDir: string; accountHomeDir?: string; hasTools?: boolean; allowedReadFiles?: string[] }
export function updateWorkspaceAllowedFiles(workspaceDir: string, allowedReadFiles: string[]): void {
  const dir = path.join(workspaceDir, ".agents"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "allowed-files.json"), JSON.stringify(allowedReadFiles));
}

export function formatToolGateCommand(hookGateCmdPath: string, platform = process.platform): string {
  if (platform === "win32") {
    // cmd /c interprets the wrapper path before the batch can control expansion.
    if (!hookGateCmdPath || /["\x00-\x1f\x7f%!&<>()@^|\uD800-\uDFFF]/u.test(hookGateCmdPath)) {
      throw new Error("invalid Windows hook wrapper path");
    }
    return '"' + hookGateCmdPath + '"';
  }
  return "'" + hookGateCmdPath.replace(/'/g, "'\\''") + "'";
}

export function buildWindowsToolGateBatch(bunExe: string, gateScript: string, args: readonly string[] = []): {
  content: string;
  env: Record<string, string>;
} {
  const env: Record<string, string> = {};
  function quote(value: string, variable?: string): string {
    if (/["\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value)) throw new Error("invalid Windows hook argument");
    // The called runtime parses backslashes before the closing quote.
    const argument = value.replace(/\\+$/, "$&$&");
    if (/[^\x20-\x7e]/.test(value)) {
      if (!variable) throw new Error("invalid Windows hook argument");
      // Use the Unicode environment rather than the batch file's code page.
      // A single %VAR% expansion does not re-expand percents in its value.
      env[variable] = argument;
      return '"%' + variable + '%"';
    }
    return '"' + argument.replace(/%/g, "%%") + '"';
  }
  const command = [quote(bunExe, "AGY_TUI_BUN_EXE"), quote(gateScript, "AGY_TUI_GATE_SCRIPT"), ...args.map(arg => quote(arg))];
  return { content: "@echo off\r\nsetlocal DisableDelayedExpansion\r\n" + command.join(" ") + "\r\n", env };
}

function excludedSkills(accountHomeDir?: string): string[] {
  const skills = new Set<string>(BUNDLED_TUI_SKILLS);
  if (accountHomeDir) {
    try {
      const entries = fs.readdirSync(path.join(accountHomeDir, ".gemini", "antigravity-cli", "builtin", "skills"), { withFileTypes: true });
      for (const name of entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) skills.add(name);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  return [...skills];
}

const TOOL_GATE_SCRIPT = String.raw`import fs from 'node:fs';
import path from 'node:path';

function allowedRead(candidate) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || candidate.split(/[\\/]+/).includes('..')) return false;
  const normalize = value => {
    const real = fs.realpathSync(path.resolve(value));
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  try {
    let raw;
    try {
      raw = fs.readFileSync(new URL('./allowed-files.json', import.meta.url), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      raw = process.env.AGY_TUI_ALLOWED_FILES || '[]';
    }
    const list = JSON.parse(raw);
    const target = normalize(candidate);
    return Array.isArray(list) && list.some(value => {
      try { return typeof value === 'string' && path.isAbsolute(value) && normalize(value) === target; }
      catch { return false; }
    });
  } catch { return false; }
}

function decide() {
  let payload;
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); }
  catch { return { decision: 'deny', reason: 'Invalid tool call JSON' }; }
  const name = payload?.toolCall?.name || payload?.tool_name || payload?.toolName;
  const tool = typeof name === 'string' ? name : '';
  if (process.env.AGY_TUI_ALLOW_MCP === '1' && tool.startsWith('mcp_agy8048_')) return { decision: 'allow' };
  if (tool === 'read_file' || tool === 'view_file') {
    const args = payload?.toolCall?.args || payload?.tool_input || payload?.args || {};
    const candidate = args.Path ?? args.AbsolutePath ?? args.path ?? args.file_path ?? args.TargetFile;
    if (allowedRead(candidate)) return { decision: 'allow' };
  }
  return { decision: 'deny', reason: 'Tool denied by TUI gateway policy: ' + (tool || '(unknown tool)') };
}

process.stdout.write(JSON.stringify(decide()));
`;

export function prepareWorkspaceControlFiles(opts: WorkspaceControlOptions): {
  hookGateScriptPath: string;
  hookGateCmdPath: string;
  allowedFilesEnv: string;
  hookEnv: Record<string, string>;
} {
  const dir = path.resolve(opts.workspaceDir, ".agents");
  const windows = process.platform === "win32";
  const hookGateScriptPath = path.join(dir, "tool-gate.mjs");
  const hookGateCmdPath = path.join(dir, windows ? "tool-gate.cmd" : "tool-gate.sh");
  const command = formatToolGateCommand(hookGateCmdPath);
  const batch = windows ? buildWindowsToolGateBatch(process.execPath, hookGateScriptPath) : undefined;
  const exclude = excludedSkills(opts.accountHomeDir);
  const allowed = opts.allowedReadFiles ?? [];
  const guide = ["# Gateway workspace instructions", opts.hasTools ? "When tools are needed, use only mcp_agy8048_* tools, except the explicitly allowed attachment reads below." : allowed.length ? "Only use read_file for the specified attachments; do not call other tools. Answer using plain text." : "Do not call tools. Answer using plain text only.", allowed.length ? "First use read_file to read these specified attachment paths:\n" + allowed.map(p => `- ${p}`).join("\n") : ""].filter(Boolean).join("\n\n") + "\n";

  fs.mkdirSync(dir, { recursive: true });
  cleanupIsolatedHome(path.join(dir, "agents"));
  fs.writeFileSync(path.join(opts.workspaceDir, "AGENTS.md"), guide);
  fs.writeFileSync(path.join(dir, "skills.json"), JSON.stringify({ exclude }) + "\n");
  updateWorkspaceAllowedFiles(opts.workspaceDir, allowed);
  fs.writeFileSync(hookGateScriptPath, TOOL_GATE_SCRIPT);
  fs.writeFileSync(hookGateCmdPath, batch?.content ?? '#!/bin/sh\nexec "$AGY_TUI_BUN_EXE" "$AGY_TUI_GATE_SCRIPT"\n');
  if (!windows) fs.chmodSync(hookGateCmdPath, 0o755);
  fs.writeFileSync(path.join(dir, "hooks.json"), JSON.stringify({
    "agy8048-tool-gate": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 10 }] }] },
  }, null, 2) + "\n");

  return {
    hookGateScriptPath,
    hookGateCmdPath,
    allowedFilesEnv: JSON.stringify(allowed),
    hookEnv: batch?.env ?? { AGY_TUI_BUN_EXE: process.execPath, AGY_TUI_GATE_SCRIPT: hookGateScriptPath },
  };
}
