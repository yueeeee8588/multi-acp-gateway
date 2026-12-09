import { WorkerError } from "../engine/errors";
import type { GeminiGenerateRequest } from "../types";
import type { GeminiFunctionDeclaration } from "./schema-sanitizer";

function invalid(message: string): never {
  throw new WorkerError(message, { code: "SOFT_ERROR", upstreamStatus: 400 });
}

/** Select by the original tool names, before MCP name normalization or registration. */
export function selectToolDeclarations(request: GeminiGenerateRequest): GeminiFunctionDeclaration[] {
  const config = request.toolConfig?.functionCallingConfig;
  if (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config))) {
    invalid("toolConfig.functionCallingConfig must be an object");
  }
  const { mode, allowedFunctionNames } = (config ?? {}) as Record<string, unknown>;
  if (mode === "NONE") return [];

  const byName = new Map<string, GeminiFunctionDeclaration>();
  for (const tool of request.tools ?? []) {
    if (!Array.isArray(tool?.functionDeclarations)) continue;
    for (const declaration of tool.functionDeclarations) {
      const name = typeof declaration?.name === "string" ? declaration.name.trim() : "";
      if (!name) continue;
      if (byName.has(name)) invalid("Duplicate tool function name: " + name);
      byName.set(name, declaration);
    }
  }
  if (allowedFunctionNames === undefined) return [...byName.values()];
  if (mode !== "AUTO" && mode !== "ANY") invalid("allowedFunctionNames requires function calling mode AUTO or ANY");
  if (!Array.isArray(allowedFunctionNames)) invalid("allowedFunctionNames must be an array of tool names");
  const allowed = new Set<string>();
  for (const name of allowedFunctionNames) {
    if (typeof name !== "string" || !name.trim()) invalid("allowedFunctionNames must contain non-empty tool names");
    const trimmed = name.trim();
    if (!byName.has(trimmed)) invalid("Unknown tool in allowedFunctionNames: " + trimmed);
    allowed.add(trimmed);
  }
  return [...byName].filter(([name]) => allowed.has(name)).map(([, declaration]) => declaration);
}
