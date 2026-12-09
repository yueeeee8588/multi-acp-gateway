import { createHash } from "node:crypto";
import { sanitizePatternFields } from "./re2-pattern";
import { ensureGeminiArrayItems } from "./schema-array-items";
import { expandToolSchema, isObject } from "./schema-expand";

export { mergeUnionBranches } from "./schema-expand";

export type JsonSchema = Record<string, unknown>;

export interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: JsonSchema;
  parametersJsonSchema?: JsonSchema;
}

export interface SanitizedToolDefinition {
  originalName: string;
  mcpName: string;
  description: string;
  inputSchema: JsonSchema;
  expectsToolSummary?: boolean;
}

export interface SanitizedToolsResult {
  tools: SanitizedToolDefinition[];
  mcpToOriginal: Map<string, string>;
  originalToMcp: Map<string, string>;
}

export const RESERVED_MCP_TOOL_NAMES = ["await_result"] as const;

const MAX_TOOL_NAME_LEN = 50;

const ARRAY_ONLY_KEYWORDS = [
  "items", "prefixItems", "minItems", "maxItems", "uniqueItems",
  "contains", "minContains", "maxContains", "additionalItems", "unevaluatedItems",
] as const;

const OBJECT_ONLY_KEYWORDS = [
  "properties", "patternProperties", "required", "minProperties", "maxProperties",
  "dependentRequired", "dependentSchemas", "dependencies", "additionalProperties",
  "unevaluatedProperties", "propertyNames",
] as const;

const NUMERIC_ONLY_KEYWORDS = [
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
] as const;

const STRING_ONLY_KEYWORDS = [
  "minLength", "maxLength", "pattern", "contentEncoding", "contentMediaType",
] as const;

const NUMERIC_FORMATS = new Set(["int32", "int64", "float", "double"]);

function appendSchemaHint(node: JsonSchema, hint: string): void {
  if (!hint) return;
  if (typeof node.description === "string" && node.description.trim()) {
    if (!node.description.includes(hint)) {
      node.description = `${node.description} (${hint})`;
    }
  } else {
    node.description = hint;
  }
}

function emptyObjectIsOpen(node: JsonSchema): void {
  const types = Array.isArray(node.type) ? node.type.filter((t) => t !== "null") : [node.type];
  const object = (types.length === 1 && types[0] === "object") ||
    (node.type === undefined && isObject(node.properties));
  if (!object || node.additionalProperties !== undefined ||
      (node.unevaluatedProperties !== undefined && node.unevaluatedProperties !== true)) return;
  if (node.properties !== undefined && !isObject(node.properties)) return;
  if (isObject(node.properties) && Object.keys(node.properties).length) return;
  if (isObject(node.patternProperties) && Object.keys(node.patternProperties).length) return;
  node.additionalProperties = true;
}

function sanitizeSchemaMap(
  map: Record<string, unknown>,
  seen: WeakSet<JsonSchema>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = sanitizeInputSchemaNode(value, seen);
  }
  return out;
}

function sanitizeInputSchemaNode(schema: unknown, seen: WeakSet<JsonSchema>): unknown {
  if (!isObject(schema)) return schema;
  if (seen.has(schema)) return schema;

  const out: JsonSchema = { ...schema };
  seen.add(schema);
  seen.add(out);

  if (out.type === "null") {
    delete out.type;
    appendSchemaHint(out, "Must be null.");
  } else if (Array.isArray(out.type)) {
    const types = [...new Set(out.type.filter((item): item is string => typeof item === "string"))];
    const nullable = types.includes("null");
    const nonNull = types.filter((item) => item !== "null");
    if (nonNull.length > 1) {
      let chosen = nonNull[0]!;
      if (nonNull.includes("array") && out.items !== undefined) {
        chosen = "array";
      } else if (nonNull.includes("object") && (out.properties !== undefined || out.additionalProperties !== undefined)) {
        chosen = "object";
      } else if (nonNull.length === 2 && nonNull.includes("number") && nonNull.includes("integer")) {
        chosen = "number";
      }
      out.type = nullable ? [chosen, "null"] : chosen;
      appendSchemaHint(out, `Accepts types: ${types.join(" | ")}`);
    } else if (nonNull.length === 1) {
      out.type = nullable ? [nonNull[0]!, "null"] : nonNull[0]!;
    } else if (nullable) {
      delete out.type;
      appendSchemaHint(out, "Must be null.");
    } else {
      delete out.type;
    }
  }

  const resolvedType = typeof out.type === "string"
    ? out.type
    : Array.isArray(out.type)
      ? out.type.find((item): item is string => typeof item === "string" && item !== "null") ?? null
      : null;

  if (resolvedType && resolvedType !== "array") {
    for (const key of ARRAY_ONLY_KEYWORDS) delete out[key];
  }
  if (resolvedType && resolvedType !== "object") {
    for (const key of OBJECT_ONLY_KEYWORDS) delete out[key];
  }
  if (resolvedType && resolvedType !== "number" && resolvedType !== "integer") {
    for (const key of NUMERIC_ONLY_KEYWORDS) delete out[key];
  }
  if (resolvedType && resolvedType !== "string") {
    for (const key of STRING_ONLY_KEYWORDS) delete out[key];
    if (resolvedType !== "number" && resolvedType !== "integer") {
      delete out.format;
    } else if (typeof out.format === "string" && !NUMERIC_FORMATS.has(out.format.toLowerCase())) {
      delete out.format;
    }
  }

  if (Array.isArray(out.enum)) {
    const invalidEnum =
      out.enum.length === 0 ||
      (resolvedType !== null && resolvedType !== "string") ||
      out.enum.some((item) => typeof item !== "string" || item.length === 0);
    if (invalidEnum) {
      if (out.enum.length > 0) {
        appendSchemaHint(out, `Allowed values: ${out.enum.map((item) => JSON.stringify(item)).join(", ")}`);
      }
      delete out.enum;
    } else {
      out.enum = [...new Set(out.enum as string[])];
      if (out.type === undefined) out.type = "string";
    }
  } else if (Object.hasOwn(out, "enum")) {
    delete out.enum;
  }

  if (Object.hasOwn(out, "const") && out.const !== undefined) {
    if (typeof out.const === "string" && out.const.length > 0 && (!resolvedType || resolvedType === "string")) {
      if (Array.isArray(out.enum) && !out.enum.includes(out.const)) {
        appendSchemaHint(out, `Conflicting const and enum constraints; const is ${JSON.stringify(out.const)}.`);
      }
      out.type ??= "string";
      out.enum = [out.const];
      delete out.const;
    } else {
      appendSchemaHint(out, `Must equal: ${JSON.stringify(out.const)}`);
      delete out.const;
    }
  }

  if (isObject(out.properties)) {
    out.properties = sanitizeSchemaMap(out.properties, seen);
    if (Array.isArray(out.required)) {
      const props = out.properties as Record<string, unknown>;
      const filtered = out.required.filter((key): key is string => typeof key === "string" && Object.hasOwn(props, key));
      if (filtered.length > 0) out.required = filtered;
      else delete out.required;
    }
  }
  if (isObject(out.patternProperties)) {
    out.patternProperties = sanitizeSchemaMap(out.patternProperties, seen);
  }
  if (isObject(out.additionalProperties)) {
    out.additionalProperties = sanitizeInputSchemaNode(out.additionalProperties, seen);
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.map((item) => sanitizeInputSchemaNode(item, seen));
  } else if (isObject(out.items)) {
    out.items = sanitizeInputSchemaNode(out.items, seen);
  }
  if (Array.isArray(out.prefixItems)) {
    out.prefixItems = out.prefixItems.map((item) => sanitizeInputSchemaNode(item, seen));
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(out[key])) {
      out[key] = (out[key] as unknown[]).map((item) => sanitizeInputSchemaNode(item, seen));
    }
  }
  for (const defsKey of ["$defs", "definitions"] as const) {
    if (isObject(out[defsKey])) {
      out[defsKey] = sanitizeSchemaMap(out[defsKey], seen);
    }
  }
  for (const key of [
    "not", "propertyNames", "contains", "if", "then", "else",
    "unevaluatedProperties", "unevaluatedItems", "additionalItems",
  ] as const) {
    if (isObject(out[key])) {
      out[key] = sanitizeInputSchemaNode(out[key], seen);
    }
  }
  if (isObject(out.dependentSchemas)) {
    out.dependentSchemas = sanitizeSchemaMap(out.dependentSchemas, seen);
  }

  sanitizePatternFields(out);
  emptyObjectIsOpen(out);
  return out;
}

export function sanitizeInputSchema<T>(schema: T): T {
  return sanitizeInputSchemaNode(schema, new WeakSet<JsonSchema>()) as T;
}

function isNameAvailable(name: string, usedNames: Set<string>): boolean {
  return (
    !usedNames.has(name) &&
    !RESERVED_MCP_TOOL_NAMES.includes(name as (typeof RESERVED_MCP_TOOL_NAMES)[number])
  );
}

export function normalizeMcpToolName(originalName: string, usedNames: Set<string>): string {
  let base = originalName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_TOOL_NAME_LEN);
  if (!base) base = "tool";

  if (isNameAvailable(base, usedNames)) {
    usedNames.add(base);
    return base;
  }

  const hash = createHash("sha256").update(originalName).digest("hex").slice(0, 6);
  let candidate = `${base.slice(0, MAX_TOOL_NAME_LEN - 7)}_${hash}`;
  let suffix = 2;
  while (!isNameAvailable(candidate, usedNames)) {
    const suffixStr = `_${suffix}`;
    const prefixMaxLen = Math.max(1, MAX_TOOL_NAME_LEN - 7 - suffixStr.length);
    candidate = `${base.slice(0, prefixMaxLen)}_${hash}${suffixStr}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

export function sanitizeToolDeclarations(
  declarations: GeminiFunctionDeclaration[],
): SanitizedToolsResult {
  const usedNames = new Set<string>(RESERVED_MCP_TOOL_NAMES);
  const mcpToOriginal = new Map<string, string>();
  const originalToMcp = new Map<string, string>();
  const tools: SanitizedToolDefinition[] = [];

  for (const decl of declarations) {
    if (!decl || typeof decl.name !== "string" || !decl.name.trim()) continue;
    const originalName = decl.name.trim();
    const mcpName = normalizeMcpToolName(originalName, usedNames);

    mcpToOriginal.set(mcpName, originalName);
    originalToMcp.set(originalName, mcpName);

    const rawSchema = decl.parametersJsonSchema ?? decl.parameters ?? { type: "object", properties: {} };
    const expanded = expandToolSchema(rawSchema);
    const sanitized = sanitizeInputSchema(expanded);

    sanitized.type = "object";
    if (!isObject(sanitized.properties)) {
      sanitized.properties = {};
    }
    sanitizePatternFields(sanitized);
    emptyObjectIsOpen(sanitized);
    ensureGeminiArrayItems(sanitized);
    const props = sanitized.properties as Record<string, unknown>;
    const expectsToolSummary = Object.hasOwn(props, "toolSummary");
    if (Array.isArray(sanitized.required)) {
      sanitized.required = sanitized.required.filter(
        (r): r is string => typeof r === "string" && r !== "toolSummary" && Object.hasOwn(props, r),
      );
      if ((sanitized.required as string[]).length === 0) {
        delete sanitized.required;
      }
    }

    tools.push({
      originalName,
      mcpName,
      description: typeof decl.description === "string" ? decl.description : "",
      inputSchema: sanitized,
      expectsToolSummary,
    });
  }

  return { tools, mcpToOriginal, originalToMcp };
}
