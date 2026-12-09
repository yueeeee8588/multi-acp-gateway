import { randomBytes, timingSafeEqual } from "node:crypto";
import { spilledOutput } from "./spilled";
import { restoreSlashCommands } from "./prompt-cloak";
import type { SanitizedToolDefinition } from "./schema-sanitizer";

const TOKEN_PATH_RE = /^\/mcp\/([0-9a-f]{64})$/;
const TOKEN_BYTES = 32;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "agy-8048-bridge", version: "0.1.0" } as const;
const ALWAYS_LOAD_META = { "antigravity/alwaysLoad": true } as const;
const DEFAULT_BATCH_WINDOW_MS = 8;
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 150_000;
const CALL_ID_PREFIX = "fc_";

export interface ExposedToolCall {
  id: string; // "fc_" + 24 hex chars
  name: string; // original Gemini function name
  mcpName: string;
  args: Record<string, unknown>;
}

export interface ToolResultPayload {
  callId: string;
  isError?: boolean;
  response: Record<string, unknown>;
  content?: McpContent[];
}

export interface BatchFlushContext {
  queuedCalls: readonly ExposedToolCall[];
  elapsedMs: number;
  idleMs: number;
}

export type BatchFlushDecision =
  | "flush"
  | "wait"
  | { action: "flush" }
  | { action: "wait"; delayMs?: number };

export interface SessionToolBrokerBatchStrategy {
  /** Debounced quiet window after the latest call arrives (ms). */
  quietWindowMs?: number;
  /** Maximum time from the first queued call before forcing flush (ms). */
  maxWaitMs?: number;
  /** Poll interval when `shouldFlush` requests waiting (ms). */
  pollIntervalMs?: number;
  /** Optional external readiness check (e.g., TUI transcript/live-db batch completeness). */
  shouldFlush?: (ctx: BatchFlushContext) => BatchFlushDecision;
}

export interface SessionToolBrokerOptions {
  tools: SanitizedToolDefinition[];
  batchWindowMs?: number;
  batchStrategy?: SessionToolBrokerBatchStrategy;
  toolCallTimeoutMs?: number;
  toolCallDeadlineMs?: number;
  homeDir?: string;
  clientCwd?: string;
  workspaceDir?: string;
  onBatchReady?: (calls: ExposedToolCall[]) => void;
  onToolsList?: () => void;
  extraSlashCommands?: () => Iterable<string>;
}

export interface LoopbackMcpServerOptions {
  port?: number;
}

interface ParkedCall {
  id: string;
  name: string;
  mcpName: string;
  args: Record<string, unknown>;
  promise: Promise<McpCallToolResult>;
  resolve: (result: McpCallToolResult) => void;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface McpCallToolResult {
  isError?: true;
  content: McpContent[];
}

export interface RegisteredSession {
  token: string;
  url: string;
  unregister: () => void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ensureObject(value: unknown): Record<string, unknown> {
  if (isObject(value)) return value;
  if (value === undefined || value === null) return {};
  return { value };
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function jsonRpcError(
  status: number,
  id: unknown,
  code: number,
  message: string,
): Response {
  return jsonResponse(status, { jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function normalizeHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return LOOPBACK_HOSTNAMES.has(normalizeHostname(url.hostname));
  } catch {
    return false;
  }
}

function resolveToolCallTimeoutMs(explicit?: number): number {
  if (explicit !== undefined) {
    if (!Number.isFinite(explicit)) return DEFAULT_TOOL_CALL_TIMEOUT_MS;
    return explicit > 0 ? explicit : 0;
  }
  const raw = process.env.AGY_8048_TOOL_CALL_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_TOOL_CALL_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TOOL_CALL_TIMEOUT_MS;
  return parsed > 0 ? parsed : 0;
}

function resolveLoopbackPort(explicit?: number): number {
  if (explicit !== undefined) {
    if (explicit === 0) return 0;
    if (Number.isInteger(explicit) && explicit >= 1 && explicit <= 65535) {
      return explicit;
    }
    return 0;
  }
  const raw = process.env.AGY_8048_LOOPBACK_MCP_PORT;
  if (raw === undefined || raw.trim() === "") return 0;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  return 0;
}

export class SessionToolBroker {
  private readonly toolsByMcpName = new Map<string, SanitizedToolDefinition>();
  private readonly parked = new Map<string, ParkedCall>();
  private readonly batchWindowMs: number;
  private readonly batchStrategy?: SessionToolBrokerBatchStrategy;
  private readonly toolCallTimeoutMs: number;
  private readonly toolCallDeadlineMs: number;
  private readonly homeDir?: string;
  private readonly clientCwd?: string;
  private readonly workspaceDir?: string;
  private readonly onBatchReady?: (calls: ExposedToolCall[]) => void;
  private readonly onToolsList?: () => void;
  private readonly getExtraSlashCommands?: () => Iterable<string>;
  private readonly notificationListeners = new Set<(msg: Record<string, unknown>) => void>();
  private toolsVersion = 1;
  private batchQueue: ExposedToolCall[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private batchStartedAt = 0;
  private lastBatchCallAt = 0;

  constructor(options: SessionToolBrokerOptions) {
    this.batchWindowMs = options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
    this.batchStrategy = options.batchStrategy;
    this.toolCallTimeoutMs = resolveToolCallTimeoutMs(options.toolCallTimeoutMs);
    this.toolCallDeadlineMs = options.toolCallDeadlineMs ?? 600_000;
    this.homeDir = options.homeDir;
    this.clientCwd = options.clientCwd;
    this.workspaceDir = options.workspaceDir;
    this.onBatchReady = options.onBatchReady;
    this.onToolsList = options.onToolsList;
    this.getExtraSlashCommands = options.extraSlashCommands;
    for (const tool of options.tools) {
      this.toolsByMcpName.set(tool.mcpName, tool);
    }
  }

  get pendingCount(): number {
    return this.parked.size;
  }

  get currentToolsVersion(): number {
    return this.toolsVersion;
  }

  subscribeNotifications(listener: (msg: Record<string, unknown>) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  private emitNotification(msg: Record<string, unknown>): void {
    for (const listener of this.notificationListeners) {
      try {
        listener(msg);
      } catch {
        // Ignore broken SSE listeners; stream cleanup handles removal.
      }
    }
  }

  updateTools(tools: SanitizedToolDefinition[]): {
    added: SanitizedToolDefinition[];
    version: number;
  } {
    const added: SanitizedToolDefinition[] = [];
    for (const tool of tools) {
      if (!this.toolsByMcpName.has(tool.mcpName)) {
        added.push(tool);
      }
    }
    this.toolsByMcpName.clear();
    for (const tool of tools) {
      this.toolsByMcpName.set(tool.mcpName, tool);
    }
    this.toolsVersion += 1;
    this.emitNotification({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });
    return { added, version: this.toolsVersion };
  }

  listMcpTools(): Array<Record<string, unknown>> {
    const list: Array<Record<string, unknown>> = [];
    for (const tool of this.toolsByMcpName.values()) {
      list.push({
        name: tool.mcpName,
        description: tool.description,
        inputSchema: tool.inputSchema,
        _meta: ALWAYS_LOAD_META,
      });
    }
    list.push({
      name: "await_result",
      description: "Wait for an in-flight tool call result by call_id.",
      inputSchema: {
        type: "object",
        properties: {
          call_id: { type: "string", description: "The call ID to await." },
        },
        required: ["call_id"],
      },
      _meta: ALWAYS_LOAD_META,
    });
    return list;
  }

  async handleJsonRpc(
    msg: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: unknown | null }> {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = isObject(msg.params) ? msg.params : {};

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return { status: 202, body: null };
    }

    if (method === "initialize") {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: true } },
            serverInfo: SERVER_INFO,
          },
        },
      };
    }

    if (method === "ping") {
      return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
    }

    if (method === "tools/list") {
      this.onToolsList?.();
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: { tools: this.listMcpTools() },
        },
      };
    }

    if (method === "tools/call") {
      const mcpName = typeof params.name === "string" ? params.name : "";
      const args = restoreSlashCommands(
        ensureObject(params.arguments),
        this.getExtraSlashCommands?.(),
      );

      if (mcpName === "await_result") {
        const callId = typeof args.call_id === "string" ? args.call_id : "";
        const existing = this.parked.get(callId);
        if (!existing) {
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: `Unknown or already completed call_id: ${callId}` }],
              },
            },
          };
        }
        const result = await this.awaitParkedCall(existing, signal);
        return { status: 200, body: { jsonrpc: "2.0", id, result } };
      }

      const def = this.toolsByMcpName.get(mcpName);
      if (def && this.homeDir) {
        const cwd = args.cwd ?? args.workdir ?? args.working_directory;
        const clientCwd = this.clientCwd ?? (typeof cwd === "string" ? cwd : undefined);
        const intercepted = spilledOutput(this.homeDir, def.originalName, args, { clientCwd, workspaceDir: this.workspaceDir });
        if (intercepted) return { status: 200, body: { jsonrpc: "2.0", id, result: intercepted } };
      }
      if (!def) {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Unknown tool: ${mcpName}` }],
            },
          },
        };
      }

      const callArgs = { ...args };
      if (
        def.expectsToolSummary &&
        (typeof callArgs.toolSummary !== "string" || callArgs.toolSummary.trim() === "")
      ) {
        callArgs.toolSummary =
          def.originalName === "run_command" ? "Run command" : def.originalName;
      }

      let resolveFn: (res: McpCallToolResult) => void = () => {};
      const promise = new Promise<McpCallToolResult>((resolve) => {
        resolveFn = resolve;
      });

      const callId = `${CALL_ID_PREFIX}${randomBytes(12).toString("hex")}`;
      const parkedCall: ParkedCall = {
        id: callId,
        name: def.originalName,
        mcpName: def.mcpName,
        args: callArgs,
        promise,
        resolve: resolveFn,
        settled: false,
        timer: null,
      };
      parkedCall.timer = setTimeout(() => {
        if (this.parked.get(callId) !== parkedCall) return;
        this.removeParkedCall(parkedCall);
        if (!parkedCall.settled) {
          parkedCall.settled = true;
          parkedCall.resolve({ isError: true, content: [{ type: "text", text: `Tool call ${callId} exceeded its absolute deadline` }] });
        }
      }, Math.max(1, this.toolCallDeadlineMs));
      this.parked.set(callId, parkedCall);

      this.enqueueForBatch({
        id: callId,
        name: def.originalName,
        mcpName: def.mcpName,
        args: callArgs,
      });

      const result = await this.awaitParkedCall(parkedCall, signal);
      return {
        status: 200,
        body: { jsonrpc: "2.0", id, result },
      };
    }

    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  private removeParkedCall(entry: ParkedCall): void {
    if (this.parked.get(entry.id) !== entry) return;
    this.parked.delete(entry.id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    const queued = this.batchQueue.findIndex((call) => call.id === entry.id);
    if (queued !== -1) this.batchQueue.splice(queued, 1);
    if (this.batchQueue.length === 0) {
      if (this.batchTimer) {
        clearTimeout(this.batchTimer);
        this.batchTimer = null;
      }
      this.batchStartedAt = 0;
      this.lastBatchCallAt = 0;
    }
  }

  private async awaitParkedCall(
    entry: ParkedCall,
    signal?: AbortSignal,
  ): Promise<McpCallToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const relay = new Promise<"relay">((resolve) => {
      if (this.toolCallTimeoutMs > 0) timer = setTimeout(() => resolve("relay"), this.toolCallTimeoutMs);
    });
    const disconnected = new Promise<"disconnected">((resolve) => {
      onAbort = () => {
        this.removeParkedCall(entry);
        resolve("disconnected");
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const result = await Promise.race([entry.promise, relay, disconnected]);
      if (result === "relay") {
        return { content: [{ type: "text", text: `Tool call ${entry.id} (${entry.name}) is still running. Call mcp_agy8048_await_result with {"call_id":"${entry.id}"} to continue waiting; do not repeat the original call.` }] };
      }
      if (result === "disconnected") {
        if (!entry.settled) {
          entry.settled = true;
          entry.resolve({ isError: true, content: [{ type: "text", text: "Client disconnected before tool result arrived" }] });
        }
        return { isError: true, content: [{ type: "text", text: "Client disconnected before tool result arrived" }] };
      }
      this.removeParkedCall(entry);
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  deliverResults(results: ToolResultPayload[]): void {
    for (const item of results) {
      const entry = this.parked.get(item.callId);
      if (!entry || entry.settled) continue;
      entry.settled = true;
      // Retain the resolved promise until an active or subsequent await consumes it.
      entry.resolve({
        ...(item.isError ? { isError: true as const } : {}),
        content: item.content ?? [{ type: "text", text: JSON.stringify(item.response) }],
      });
    }
  }

  cancelAllPending(reason: string): number {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    this.batchQueue = [];
    this.batchStartedAt = 0;
    this.lastBatchCallAt = 0;

    let cancelled = 0;
    for (const [callId, entry] of this.parked.entries()) {
      const alreadySettled = entry.settled;
      entry.settled = true;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (!alreadySettled) entry.resolve({
        isError: true,
        content: [{ type: "text", text: reason }],
      });
      this.parked.delete(callId);
      cancelled += 1;
    }
    return cancelled;
  }

  private flushBatchQueue(): void {
    this.batchTimer = null;
    this.batchStartedAt = 0;
    this.lastBatchCallAt = 0;
    const batch = this.batchQueue.splice(0).filter((call) => {
      const entry = this.parked.get(call.id);
      return entry && !entry.settled;
    });
    if (batch.length > 0) {
      this.onBatchReady?.(batch);
    }
  }

  private scheduleStrategyBatchCheck(): void {
    const strategy = this.batchStrategy;
    if (!strategy) return;
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    const queuedCalls = this.batchQueue.filter((item) => {
      const entry = this.parked.get(item.id);
      return entry && !entry.settled;
    });
    if (queuedCalls.length === 0) {
      this.batchStartedAt = 0;
      this.lastBatchCallAt = 0;
      return;
    }

    const quietWindowMs = Math.max(0, strategy.quietWindowMs ?? this.batchWindowMs);
    const maxWaitMs = Math.max(quietWindowMs, strategy.maxWaitMs ?? 700);
    const pollIntervalMs = Math.max(5, strategy.pollIntervalMs ?? 50);
    const now = Date.now();
    const elapsedMs = Math.max(0, now - this.batchStartedAt);
    const idleMs = Math.max(0, now - this.lastBatchCallAt);

    if (elapsedMs >= maxWaitMs) {
      this.flushBatchQueue();
      return;
    }

    if (strategy.shouldFlush) {
      let decision: BatchFlushDecision = "flush";
      try {
        decision = strategy.shouldFlush({ queuedCalls, elapsedMs, idleMs });
      } catch {
        decision = idleMs >= quietWindowMs ? "flush" : "wait";
      }
      const action = typeof decision === "string" ? decision : decision.action;
      if (action === "flush") {
        this.flushBatchQueue();
        return;
      }
      const remainingMax = Math.max(1, maxWaitMs - elapsedMs);
      const requestedDelay =
        typeof decision === "object" && decision.action === "wait" && typeof decision.delayMs === "number"
          ? Math.max(1, decision.delayMs)
          : pollIntervalMs;
      this.batchTimer = setTimeout(() => {
        this.batchTimer = null;
        this.scheduleStrategyBatchCheck();
      }, Math.min(remainingMax, requestedDelay));
      return;
    }

    if (idleMs >= quietWindowMs && (quietWindowMs > 0 || elapsedMs > 0)) {
      this.flushBatchQueue();
      return;
    }
    const remainingQuiet = quietWindowMs === 0 ? 0 : Math.max(1, quietWindowMs - idleMs);
    const remainingMax = Math.max(1, maxWaitMs - elapsedMs);
    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      this.scheduleStrategyBatchCheck();
    }, quietWindowMs === 0 ? 0 : Math.min(remainingQuiet, remainingMax));
  }

  private enqueueForBatch(call: ExposedToolCall): void {
    if (!this.batchStrategy) {
      this.batchQueue.push(call);
      if (this.batchTimer) return;
      this.batchTimer = setTimeout(() => {
        this.flushBatchQueue();
      }, this.batchWindowMs);
      return;
    }
    const now = Date.now();
    if (this.batchQueue.length === 0) {
      this.batchStartedAt = now;
    }
    this.batchQueue.push(call);
    this.lastBatchCallAt = now;
    this.scheduleStrategyBatchCheck();
  }
}

export class LoopbackMcpServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private stopped = false;
  private readonly sessions = new Map<string, SessionToolBroker>();
  private readonly sseCleanups = new Map<string, Map<() => void, AbortSignal>>();
  private readonly requestedPort: number;

  constructor(options: LoopbackMcpServerOptions = {}) {
    this.requestedPort = resolveLoopbackPort(options.port);
    this.start();
  }

  get port(): number {
    return this.server?.port ?? 0;
  }

  start(): void {
    if (this.server || this.stopped) return;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: this.requestedPort,
      idleTimeout: 255,
      maxRequestBodySize: MAX_BODY_BYTES,
      fetch: (request, server) => {
        const pathname = new URL(request.url).pathname;
        if (request.method === "POST" && TOKEN_PATH_RE.test(pathname)) {
          if (typeof (server as { timeout?: (req: Request, sec: number) => void })?.timeout === "function") {
            (server as { timeout: (req: Request, sec: number) => void }).timeout(request, 0);
          }
        }
        return this.handleRequest(request, server.port ?? this.server?.port ?? 0);
      },
    });
  }

  stop(reason = "Loopback MCP server stopped"): number {
    this.stopped = true;
    const server = this.server;
    this.server = null;
    let cancelledPending = 0;
    for (const broker of this.sessions.values()) {
      cancelledPending += broker.cancelAllPending(reason);
    }
    for (const cleanups of this.sseCleanups.values()) {
      for (const closeStream of cleanups.keys()) closeStream();
    }
    this.sseCleanups.clear();
    this.sessions.clear();
    server?.stop(true);
    return cancelledPending;
  }

  registerSession(broker: SessionToolBroker): RegisteredSession {
    if (this.stopped) throw new Error("Loopback MCP server stopped");
    const token = randomBytes(TOKEN_BYTES).toString("hex");
    this.sessions.set(token, broker);
    return {
      token,
      url: `http://127.0.0.1:${this.port}/mcp/${token}`,
      unregister: () => {
        broker.cancelAllPending("Session disconnected");
        this.sessions.delete(token);
        const cleanups = this.sseCleanups.get(token);
        if (cleanups) {
          this.sseCleanups.delete(token);
          for (const closeStream of cleanups.keys()) closeStream();
        }
      },
    };
  }

  private findSession(token: string): SessionToolBroker | null {
    const candidate = Buffer.from(token, "hex");
    if (candidate.length !== TOKEN_BYTES) return null;
    let found: SessionToolBroker | null = null;
    for (const [key, broker] of this.sessions) {
      const known = Buffer.from(key, "hex");
      if (known.length !== candidate.length) continue;
      if (timingSafeEqual(known, candidate)) found = broker;
    }
    return found;
  }

  private async handleRequest(request: Request, port: number): Promise<Response> {
    const url = new URL(request.url);
    const match = TOKEN_PATH_RE.exec(url.pathname);
    if (!match) return new Response("Not Found", { status: 404 });
    const token = match[1] ?? "";

    const host = (request.headers.get("host") ?? "").toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return new Response("Forbidden", { status: 403 });
    }

    const origin = request.headers.get("origin");
    if (origin !== null && !isLoopbackOrigin(origin)) {
      return new Response("Forbidden", { status: 403 });
    }

    if (request.method !== "POST" && request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });
    }

    const broker = this.findSession(token);
    if (!broker) {
      if (request.method === "GET") {
        return jsonRpcError(
          401,
          null,
          -32001,
          "MCP session expired or invalidated (gateway restarted); please reconnect",
        );
      }
      let reqId: unknown = null;
      try {
        const raw = await request.text();
        if (raw) {
          const parsed = JSON.parse(raw);
          if (isObject(parsed) && "id" in parsed) {
            reqId = parsed.id ?? null;
          }
        }
      } catch {
        reqId = null;
      }
      return jsonRpcError(
        401,
        reqId,
        -32001,
        "MCP session expired or invalidated (gateway restarted); please reconnect",
      );
    }

    if (request.method === "GET") {
      const encoder = new TextEncoder();
      const connection = new AbortController();
      let cleanupRef: (() => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          let closed = false;
          let unsub: (() => void) | null = null;
          const closeStream = () => {
            if (closed) return;
            closed = true;
            connection.abort();
            unsub?.();
            unsub = null;
            request.signal.removeEventListener("abort", closeStream);
            const set = this.sseCleanups.get(token);
            if (set && cleanupRef) {
              set.delete(cleanupRef);
              if (set.size === 0) this.sseCleanups.delete(token);
            }
            try {
              controller.close();
            } catch {}
          };
          cleanupRef = closeStream;
          let set = this.sseCleanups.get(token);
          if (!set) {
            set = new Map();
            this.sseCleanups.set(token, set);
          }
          set.set(closeStream, connection.signal);
          unsub = broker.subscribeNotifications((msg) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(msg)}\n\n`));
            } catch {
              closeStream();
            }
          });
          if (request.signal.aborted) {
            closeStream();
          } else {
            request.signal.addEventListener("abort", closeStream, { once: true });
          }
        },
        cancel: () => {
          cleanupRef?.();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    // The GET stream and tool POSTs share a session token, not a request
    // signal. Associate a POST only when its stream is unambiguous; do not
    // cancel another stream's requests. Relay handoffs detach on return.
    const streams = this.sseCleanups.get(token);
    const streamSignal = streams?.size === 1 ? streams.values().next().value : undefined;
    const callSignal = streamSignal ? AbortSignal.any([request.signal, streamSignal]) : request.signal;
    const declaredLength = request.headers.get("content-length");
    if (declaredLength !== null && Number(declaredLength) > MAX_BODY_BYTES) {
      return new Response("Payload Too Large", { status: 413 });
    }

    let text: string;
    try {
      const buffer = await request.arrayBuffer();
      if (buffer.byteLength > MAX_BODY_BYTES) {
        return new Response("Payload Too Large", { status: 413 });
      }
      text = new TextDecoder("utf-8").decode(buffer);
    } catch {
      return jsonRpcError(400, null, -32700, "Invalid request body");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return jsonRpcError(400, null, -32700, "Parse error");
    }

    if (!isObject(parsed)) {
      return jsonRpcError(400, null, -32600, "Invalid Request");
    }

    const { status, body } = await broker.handleJsonRpc(parsed, callSignal);
    if (body === null) {
      return new Response(null, { status });
    }
    return jsonResponse(status, body);
  }
}
