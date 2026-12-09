import { isObject, SCHEMA_ARRAY_KEYS, SCHEMA_CHILD_KEYS, SCHEMA_MAP_KEYS } from "./schema-expand";
import type { JsonSchema } from "./schema-sanitizer";

// 预留 2,000 tokens 余量给 agy 注入的 MCP 服务名前缀与自身序列化开销（上限 20,000）。
export const DEFAULT_TOOL_TOKEN_BUDGET = 18_000;
const DECOR = new Set(["$schema", "title", "examples", "example"]);
const MIN_TEXT = 24;
const CONTRACT_WEIGHT = 11;
const TOOL_WEIGHT = 2.5;
const bytes = (value: string) => Buffer.byteLength(value, "utf8");

type BudgetTool = { description?: string; inputSchema: JsonSchema } &
  ({ name: string; mcpName?: never } | { mcpName: string; name?: never });

export function estimateMcpToolTokens(tool: BudgetTool): number;
export function estimateMcpToolTokens(tools: readonly BudgetTool[]): number;
export function estimateMcpToolTokens(input: BudgetTool | readonly BudgetTool[]): number {
  const tools = Array.isArray(input) ? input : [input as BudgetTool];
  return tools.reduce((sum, tool) => sum + Math.ceil(bytes(JSON.stringify({
    name: tool.mcpName ?? tool.name, description: tool.description, inputSchema: tool.inputSchema,
  })) / 3), 0);
}

function isContract(node: JsonSchema): boolean {
  if (typeof node.description === "string" && /\b(Variants|Accepts anyOf):/.test(node.description)) return true;
  const types = Array.isArray(node.type) ? node.type : [node.type];
  return types.includes("object") && (!isObject(node.properties) || Object.keys(node.properties).length === 0);
}

function trim(text: string, max: number): string | undefined {
  if (bytes(text) <= max) return text;
  if (max < MIN_TEXT) return undefined;
  const bare = text.replace(/\s*\bExamples?:[\s\S]*$/i, "").trimEnd();
  if (bare && bytes(bare) <= max) return bare;
  let out = "";
  let used = 0;
  const available = max - bytes("…");
  for (const ch of bare || text) {
    used += bytes(ch);
    if (used > available) break;
    out += ch;
  }
  const stop = Math.max(...[". ", "! ", "? ", "; ", "。", "；", "！", "？"].map((p) => out.lastIndexOf(p)));
  if (stop > out.length / 2) out = out.slice(0, stop + 1);
  return out.trimEnd() + "…";
}

const maps = new Set<string>(SCHEMA_MAP_KEYS);
const children = new Set<string>([...SCHEMA_CHILD_KEYS, ...SCHEMA_ARRAY_KEYS]);

function shapeSchema(node: unknown, cap: (schema: JsonSchema) => number): unknown {
  if (Array.isArray(node)) return node.map((item) => shapeSchema(item, cap));
  if (!isObject(node)) return node;
  const out: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(node)) {
    if (DECOR.has(key)) continue;
    if (key === "description" && typeof value === "string") {
      const text = trim(value, cap(node));
      if (text !== undefined) out.push([key, text]);
    } else if (maps.has(key) && isObject(value)) {
      out.push([key, Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, shapeSchema(schema, cap)]))]);
    } else {
      // Contract data (including enum, const and default objects) is not a schema subtree.
      out.push([key, children.has(key) ? shapeSchema(value, cap) : value]);
    }
  }
  return Object.fromEntries(out);
}

export function fitTools<T extends BudgetTool>(tools: readonly T[], maxTokens = DEFAULT_TOOL_TOKEN_BUDGET): {
  tools: T[]; estimatedTokens: number; overflow: boolean;
} {
  const budget = typeof maxTokens === "number" && !Number.isNaN(maxTokens) ? maxTokens : DEFAULT_TOOL_TOKEN_BUDGET;
  function measure(candidate: T[]) {
    const estimatedTokens = estimateMcpToolTokens(candidate);
    return { tools: candidate, estimatedTokens, overflow: estimatedTokens > budget };
  }
  function shape(level: number, lean = false): T[] {
    const cap = (node: JsonSchema) => level === Infinity ? level
      : isContract(node) ? CONTRACT_WEIGHT * level : lean ? MIN_TEXT - 1 : level;
    return tools.map((tool) => {
      const inputSchema = shapeSchema(tool.inputSchema, cap) as JsonSchema;
      const description = typeof tool.description === "string" ? trim(tool.description, TOOL_WEIGHT * level) : undefined;
      const out = { ...tool, inputSchema };
      if (description === undefined) {
        // The gateway lists an empty description for internal tools; public tools may omit it.
        if (tool.mcpName !== undefined) out.description = "";
        else delete out.description;
      } else out.description = description;
      return out;
    });
  }
  const original = measure([...tools]);
  if (!original.overflow) return original;
  const stripped = measure(shape(Infinity));
  if (!stripped.overflow) return stripped;
  const minimum = measure(shape(0));
  if (minimum.overflow) return minimum;
  function search(lean: boolean, base: ReturnType<typeof measure>) {
    let lo = 0, hi = Math.max(0, Math.floor(budget * 3)), best = base;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const result = measure(shape(mid, lean));
      if (result.overflow) hi = mid - 1;
      else { lo = mid; best = result; }
    }
    return { level: lo, best };
  }
  const standard = search(false, minimum);
  if (standard.level >= MIN_TEXT) return standard.best;
  const lean = measure(shape(0, true));
  return lean.overflow ? standard.best : search(true, lean).best;
}
