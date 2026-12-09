import type { JsonSchema } from "./schema-sanitizer";

export const MAX_INLINED_NODES = 8192;
export const MAX_INLINED_BYTES = 256 * 1024;
const MAX_TRAVERSAL_NODES = 16_384;
const MAX_DEPTH = 64;
const MAX_COMBINATOR_BRANCHES = 1024;
const JSON_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const LIMIT_HINT = "Schema expansion limit reached; follow the tool’s original argument contract.";
const RECURSIVE_HINT = "Recursive schema reference; follow the tool’s original argument contract.";
const NO_VALUE_HINT = "No value is allowed by the original schema.";

export const SCHEMA_MAP_KEYS = ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"] as const;
export const SCHEMA_CHILD_KEYS = [
  "additionalProperties", "unevaluatedProperties", "unevaluatedItems",
  "propertyNames", "contains", "if", "then", "else", "not", "items", "additionalItems",
] as const;
export const SCHEMA_ARRAY_KEYS = ["prefixItems", "anyOf", "oneOf", "allOf"] as const;
const POINTER_MAP_KEYS = new Set<string>(SCHEMA_MAP_KEYS);
const CHILD_KEYS = new Set<string>([...SCHEMA_CHILD_KEYS, ...SCHEMA_ARRAY_KEYS, ...SCHEMA_MAP_KEYS]);
const BOUNDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties",
  "minContains", "maxContains"] as const;
const MERGED_KEYS = new Set<string>(["description", "type", "properties", "required", "enum", "const",
  "items", "patternProperties", "additionalProperties", ...BOUNDS]);

export function isObject(value: unknown): value is JsonSchema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function appendHint(existing: unknown, hint: string): string {
  const base = typeof existing === "string" ? existing.trim() : "";
  return !base ? hint : base.includes(hint) ? base : base + " " + hint;
}

function resolvePointer(root: JsonSchema, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let parts: string[];
  try { parts = decodeURIComponent(ref.slice(2)).split("/"); } catch { return undefined; }
  let node: unknown = root;
  let inMap = false;
  for (const part of parts) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if ((!isObject(node) && !Array.isArray(node)) || !Object.hasOwn(node, key)) return undefined;
    const entersMap: boolean = !inMap && isObject(node) && POINTER_MAP_KEYS.has(key);
    node = (node as JsonSchema)[key];
    inMap = entersMap;
  }
  return !inMap && (isObject(node) || typeof node === "boolean") ? node : undefined;
}

export function structuralFallback(node: unknown, hint: string): JsonSchema {
  if (!isObject(node)) return { description: hint };
  if (typeof node.type === "string" && JSON_TYPES.has(node.type)) return { type: node.type, description: hint };
  if (Array.isArray(node.type)) {
    const types = [...new Set(node.type.slice(0, JSON_TYPES.size).filter((t) => JSON_TYPES.has(t)))];
    if (types.length) return { type: types, description: hint };
  }
  if (Object.hasOwn(node, "items") || Array.isArray(node.prefixItems)) return { type: "array", description: hint };
  if (isObject(node.properties) || isObject(node.patternProperties) || Array.isArray(node.required) ||
      Object.hasOwn(node, "additionalProperties")) return { type: "object", description: hint };
  return { description: hint };
}

function constConflict(out: JsonSchema): void {
  if (!Array.isArray(out.enum)) return;
  if (!out.enum.includes(out.const)) {
    out.description = appendHint(out.description, `Conflicting const and enum constraints; const is ${JSON.stringify(out.const)}.`);
  }
  delete out.enum;
}

function lowerConst(out: JsonSchema): void {
  if (!Object.hasOwn(out, "const") || out.const === undefined) return;
  const value = out.const;
  if (value === null) {
    constConflict(out);
    delete out.const;
    if (out.type === "null" || (Array.isArray(out.type) && out.type.length === 1 && out.type[0] === "null")) {
      delete out.type;
    }
    out.description = appendHint(out.description, "Must be null.");
    return;
  }
  if (typeof value === "string") {
    const types = Array.isArray(out.type)
      ? out.type.filter((t): t is string => typeof t === "string")
      : typeof out.type === "string"
        ? [out.type]
        : null;
    if (types && types.length > 0 && !types.every((t) => t === "string" || t === "null")) {
      constConflict(out);
      return;
    }
    out.type = "string";
    if (value.length === 0) {
      constConflict(out);
      return;
    }
    if (Array.isArray(out.enum) && !out.enum.includes(value)) {
      out.description = appendHint(out.description, `Conflicting const and enum constraints; const is ${JSON.stringify(value)}.`);
    }
    out.enum = [value];
    delete out.const;
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    out.type ??= Number.isInteger(value) ? "integer" : "number";
    constConflict(out);
  } else if (typeof value === "boolean") {
    out.type ??= "boolean";
    constConflict(out);
  } else if (Array.isArray(value)) {
    out.type ??= "array";
    constConflict(out);
  } else if (isObject(value)) {
    out.type ??= "object";
    constConflict(out);
  }
}

// Merge property maps in one pass, rather than scanning every variant for every property.
function schemaGroups(schemas: JsonSchema[], key: string): Map<string, JsonSchema[]> {
  const groups = new Map<string, JsonSchema[]>();
  for (const schema of schemas) {
    const map = schema[key];
    if (!isObject(map)) continue;
    for (const [name, value] of Object.entries(map)) {
      if (!isObject(value)) continue;
      const group = groups.get(name);
      if (group) group.push(value);
      else groups.set(name, [value]);
    }
  }
  return groups;
}

function intersectSchemas(schemas: JsonSchema[]): JsonSchema {
  const out: JsonSchema = {};
  const req = new Set<string>();
  for (const node of schemas) {
    if (typeof node.description === "string") out.description = appendHint(out.description, node.description);
    for (const [key, value] of Object.entries(node)) {
      if (MERGED_KEYS.has(key) || value === undefined) continue;
      if (!Object.hasOwn(out, key)) Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
    }
    if (node.type !== undefined) {
      if (out.type === undefined) out.type = node.type;
      else {
        const a = Array.isArray(out.type) ? out.type : [out.type];
        const b = Array.isArray(node.type) ? node.type : [node.type];
        const common = a.filter((t) => b.includes(t));
        if ((a.includes("number") && b.includes("integer")) || (a.includes("integer") && b.includes("number"))) common.push("integer");
        const types = [...new Set(common)];
        if (types.length) out.type = types.length === 1 ? types[0] : types;
        else out.description = appendHint(out.description, "Conflicting type constraints in allOf.");
      }
    }
    if (Array.isArray(node.required)) for (const key of node.required) if (typeof key === "string") req.add(key);
    if (Array.isArray(node.enum)) {
      const values = new Set(node.enum);
      const same = Array.isArray(out.enum) ? out.enum.filter((v) => values.has(v)) : node.enum;
      if (same.length) out.enum = same;
      else out.description = appendHint(out.description, "Conflicting enum constraints in allOf.");
    }
    if (Object.hasOwn(node, "const") && !Object.hasOwn(out, "const")) out.const = node.const;
    if (node.additionalProperties === false ||
      (node.additionalProperties !== undefined && (out.additionalProperties === undefined || out.additionalProperties === true))) {
      out.additionalProperties = node.additionalProperties;
    } else if (isObject(out.additionalProperties) && isObject(node.additionalProperties)) {
      out.additionalProperties = intersectSchemas([out.additionalProperties, node.additionalProperties]);
    }
    for (const key of BOUNDS) {
      const value = node[key];
      const current = out[key];
      if (typeof value === "number") out[key] = typeof current === "number"
        ? (key.toLowerCase().includes("min") ? Math.max(current, value) : Math.min(current, value)) : value;
    }
  }
  for (const key of ["properties", "patternProperties"]) {
    if (schemas.some((s) => isObject(s[key]))) {
      out[key] = Object.fromEntries([...schemaGroups(schemas, key)].map(([name, group]) => [
        name, group.length === 1 ? group[0] : intersectSchemas(group),
      ]));
    }
  }
  if (req.size) out.required = [...req];
  const items = schemas.map((s) => s.items).filter((v) => v !== undefined);
  const objectItems = items.filter(isObject);
  if (objectItems.length > 1) out.items = intersectSchemas(objectItems);
  else if (objectItems.length === 1) out.items = objectItems[0];
  else if (items.length) out.items = items[0];
  return out;
}

function isNullBranch(node: unknown): boolean {
  if (!isObject(node)) return false;
  if (node.type === "null") return true;
  if (Array.isArray(node.type) && node.type.length === 1 && node.type[0] === "null") return true;
  return node.const === null || (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === null);
}

function hasNullType(schema: JsonSchema): boolean {
  if (schema.type === "null") return true;
  return Array.isArray(schema.type) && schema.type.includes("null");
}

function collectTypes(schemas: JsonSchema[], hasNull: boolean): string | string[] | undefined {
  const types = new Set<string>();
  for (const s of schemas) {
    if (typeof s.type === "string") {
      types.add(s.type);
    } else if (Array.isArray(s.type)) {
      for (const t of s.type) {
        if (typeof t === "string") types.add(t);
      }
    }
  }
  if (hasNull) types.add("null");
  if (types.size === 0) return undefined;
  const arr = Array.from(types);
  return arr.length === 1 ? arr[0] : arr;
}

function mergeDescriptions(schemas: JsonSchema[]): string | undefined {
  let desc = "";
  for (const s of schemas) {
    if (typeof s.description === "string" && s.description.trim()) {
      desc = appendHint(desc, s.description);
    }
  }
  return desc || undefined;
}

function dedupeEnums(schemas: JsonSchema[]): unknown[] {
  const seen = new Set<unknown>();
  for (const s of schemas) {
    if (!Array.isArray(s.enum)) continue;
    for (const val of s.enum) {
      seen.add(val);
    }
  }
  return Array.from(seen);
}

function isObjectBranch(schema: JsonSchema): boolean {
  if (typeof schema.type === "string") {
    return schema.type === "object";
  }
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((t) => t !== "null");
    return nonNull.length > 0 && nonNull.every((t) => t === "object");
  }
  return isObject(schema.properties);
}

function mergePropertySchemas(schemas: JsonSchema[]): JsonSchema {
  if (schemas.length === 1) return schemas[0]!;

  const allHaveEnum = schemas.every((s) => Array.isArray(s.enum) && s.enum.length > 0);
  if (allHaveEnum) {
    const merged: JsonSchema = {};
    const t = collectTypes(schemas, false);
    if (t !== undefined) merged.type = t;
    merged.enum = dedupeEnums(schemas);
    const desc = mergeDescriptions(schemas);
    if (desc) merged.description = desc;
    return merged;
  }

  const allObjectWithProps = schemas.every((s) => isObjectBranch(s) && isObject(s.properties));
  if (allObjectWithProps) {
    return mergeObjectBranches(schemas, false, false);
  }

  const merged: JsonSchema = {};
  const t = collectTypes(schemas, false);
  if (t !== undefined) merged.type = t;

  const props = mergePropertiesMap(schemas);
  if (Object.keys(props).length > 0) {
    merged.properties = props;
  }

  const itemSchemas = schemas.map((s) => s.items).filter(isObject);
  if (itemSchemas.length === 1) {
    merged.items = itemSchemas[0];
  } else if (itemSchemas.length > 1) {
    merged.items = mergeUnionBranches(itemSchemas, false);
  }

  const desc = mergeDescriptions(schemas);
  if (desc) merged.description = desc;
  return merged;
}

function mergePropertiesMap(branches: JsonSchema[]): Record<string, JsonSchema> {
  const grouped = new Map<string, JsonSchema[]>();
  for (const b of branches) {
    if (!isObject(b.properties)) continue;
    for (const [key, val] of Object.entries(b.properties)) {
      if (!isObject(val)) continue;
      let list = grouped.get(key);
      if (!list) {
        list = [];
        grouped.set(key, list);
      }
      list.push(val);
    }
  }
  const result: Record<string, JsonSchema> = Object.create(null);
  for (const [key, list] of grouped.entries()) {
    result[key] = mergePropertySchemas(list);
  }
  return { ...result };
}

function intersectRequired(branches: JsonSchema[], validProps: Record<string, JsonSchema>): string[] {
  if (branches.length === 0) return [];
  const sets = branches.map((b) =>
    Array.isArray(b.required)
      ? new Set(b.required.filter((r): r is string => typeof r === "string"))
      : new Set<string>(),
  );
  const first = sets[0]!;
  const result: string[] = [];
  for (const field of first) {
    if (Object.hasOwn(validProps, field) && sets.every((s) => s.has(field))) {
      result.push(field);
    }
  }
  return result;
}

function buildUnionVariantHint(branches: JsonSchema[]): string | undefined {
  const summaries: string[] = [];
  for (const b of branches) {
    let discriminator: string | undefined;
    if (isObject(b.properties)) {
      for (const [k, v] of Object.entries(b.properties)) {
        if (isObject(v) && Array.isArray(v.enum) && v.enum.length === 1) {
          discriminator = `${k}=${JSON.stringify(v.enum[0])}`;
          break;
        }
        if (isObject(v) && Object.hasOwn(v, "const") && v.const !== undefined) {
          discriminator = `${k}=${JSON.stringify(v.const)}`;
          break;
        }
      }
    }
    const req = Array.isArray(b.required)
      ? b.required.filter((r): r is string => typeof r === "string")
      : [];
    if (discriminator && req.length > 0) {
      summaries.push(`${discriminator} (requires: ${req.join(", ")})`);
    } else if (discriminator) {
      summaries.push(discriminator);
    } else if (req.length > 0) {
      summaries.push(`(${req.join(", ")})`);
    }
  }
  if (summaries.length < 2 || new Set(summaries).size <= 1) {
    return undefined;
  }
  const full = `Variants: ${summaries.join("; ")}`;
  return full.length > 240 ? `${full.slice(0, 237)}...` : full;
}

function mergeObjectBranches(
  branches: JsonSchema[],
  hasNull: boolean,
  includeVariantHint: boolean,
): JsonSchema {
  const effectiveNull = hasNull || branches.some(hasNullType);
  const out: JsonSchema = {
    type: effectiveNull ? ["object", "null"] : "object",
  };
  const mergedProps = mergePropertiesMap(branches);
  if (Object.keys(mergedProps).length > 0) {
    out.properties = mergedProps;
    const req = intersectRequired(branches, mergedProps);
    if (req.length > 0) {
      out.required = req;
    }
  }
  let desc = mergeDescriptions(branches);
  if (includeVariantHint) {
    const hint = buildUnionVariantHint(branches);
    if (hint) desc = appendHint(desc, hint);
  }
  if (desc) out.description = desc;
  if (branches.every((b) => b.additionalProperties === false)) out.additionalProperties = false;
  else if (branches.some((b) => b.additionalProperties === true)) out.additionalProperties = true;
  else if (branches.every((b) => isObject(b.additionalProperties))) {
    out.additionalProperties = mergeUnionBranches(branches.map((b) => b.additionalProperties as JsonSchema), false);
  }
  return out;
}

export function mergeUnionBranches(branches: JsonSchema[], hasNull: boolean): JsonSchema {
  if (branches.length === 0) {
    return { type: "null" };
  }
  if (branches.length === 1) {
    const single = { ...branches[0]! };
    if (hasNull && typeof single.type === "string" && single.type !== "null") {
      single.type = [single.type, "null"];
    } else if (hasNull && Array.isArray(single.type) && !single.type.includes("null")) {
      single.type = [...single.type, "null"];
    }
    if (hasNull && Array.isArray(single.enum) && !single.enum.includes(null)) {
      single.enum = [...single.enum, null];
    }
    return single;
  }

  // a) Pure enum / constant union with a single shared base type
  const allLiteralBranches = branches.every(
    (b) => !isObject(b.properties) && ((Array.isArray(b.enum) && b.enum.length > 0) || (Object.hasOwn(b, "const") && b.const !== undefined)),
  );
  if (allLiteralBranches) {
    const nonNullTypes = new Set<string>();
    let branchHasNull = false;
    for (const b of branches) {
      if (typeof b.type === "string") {
        if (b.type === "null") branchHasNull = true;
        else nonNullTypes.add(b.type);
      } else if (Array.isArray(b.type)) {
        for (const t of b.type) {
          if (t === "null") branchHasNull = true;
          else if (typeof t === "string") nonNullTypes.add(t);
        }
      }
    }
    if (nonNullTypes.size === 1) {
      const baseType = Array.from(nonNullTypes)[0]!;
      const effectiveNull = hasNull || branchHasNull;
      const seen = new Set<unknown>();
      for (const b of branches) {
        if (Array.isArray(b.enum)) {
          for (const val of b.enum) seen.add(val);
        } else if (Object.hasOwn(b, "const") && b.const !== undefined) {
          seen.add(b.const);
        }
      }
      const values = Array.from(seen);
      if (effectiveNull && !values.includes(null)) values.push(null);
      const out: JsonSchema = {
        type: effectiveNull ? [baseType, "null"] : baseType,
      };
      const desc = mergeDescriptions(branches);
      if (desc) out.description = desc;
      if (baseType === "string" && values.every((v) => typeof v === "string" && v.length > 0)) {
        out.enum = values;
      } else {
        out.description = appendHint(out.description, `Allowed values: ${values.map((v) => JSON.stringify(v)).join(", ")}`);
      }
      return out;
    }
  }

  // b) All-object union
  if (branches.every(isObjectBranch)) {
    return mergeObjectBranches(branches, hasNull, true);
  }

  // c) Mixed-type union
  const out: JsonSchema = {};
  const t = collectTypes(branches, hasNull);
  if (t !== undefined) out.type = t;

  const mergedProps = mergePropertiesMap(branches);
  if (Object.keys(mergedProps).length > 0) {
    out.properties = mergedProps;
  }

  const itemSchemas = branches.map((b) => b.items).filter(isObject);
  if (itemSchemas.length === 1) {
    out.items = itemSchemas[0];
  } else if (itemSchemas.length > 1) {
    out.items = mergeUnionBranches(itemSchemas, false);
  }

  const desc = mergeDescriptions(branches);
  if (desc) out.description = desc;
  return out;
}

function lowerUnion(node: JsonSchema, key: "anyOf" | "oneOf"): JsonSchema {
  const union = node[key];
  if (!Array.isArray(union) || !union.length || !union.every(isObject)) return node;
  const nonNull = union.filter((branch) => !isNullBranch(branch));
  const arrays = union.some((branch) => branch.type === "array" || (Array.isArray(branch.type) && branch.type.includes("array")));
  const arrayParent = node.type === "array" || (Array.isArray(node.type) && node.type.includes("array"));
  const retain = (schema: JsonSchema) => {
    if (key !== "oneOf" || Array.isArray(schema.anyOf)) return schema;
    const { oneOf, ...rest } = schema;
    return { ...rest, anyOf: oneOf };
  };
  // Keep the branches around for item inference, including any typeless/open alternatives.
  if (arrayParent) return retain(node);
  const open = nonNull.some((branch) => branch.type === undefined && !isObjectBranch(branch));
  if (open) return retain(node);
  const merged = mergeUnionBranches(nonNull, nonNull.length !== union.length);
  if (nonNull.length > 1 && !nonNull.every(isObjectBranch)) {
    const types = collectTypes(nonNull, nonNull.length !== union.length);
    if (types !== undefined) merged.type = types;
  }
  if (arrays) delete merged.items; // infer across all array branches, not just the closed ones
  const rest = { ...node };
  const homogenous = !Array.isArray(merged.type) || (merged.type.length === 2 && merged.type.includes("null"));
  if (!arrays && homogenous) delete rest[key];
  const combined = intersectSchemas([rest, merged]);
  return Object.hasOwn(rest, key) ? retain(combined) : combined;
}

export interface SchemaExpansionLimits {
  maxInlinedNodes?: number;
  maxInlinedBytes?: number;
  maxTraversalNodes?: number;
  maxDepth?: number;
}

type CachedRef = { schema: JsonSchema; nodes: number; bytes: number; height: number };
const INLINE_LIMIT = Symbol("inline limit");
const TRAVERSAL_LIMIT = Symbol("traversal limit");
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

export function expandToolSchema(root: JsonSchema, limits?: SchemaExpansionLimits): JsonSchema;
export function expandToolSchema(root: unknown, limits?: SchemaExpansionLimits): JsonSchema;
export function expandToolSchema(root: unknown, limits: SchemaExpansionLimits = {}): JsonSchema {
  const clamp = (value: number | undefined, cap: number) =>
    value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(cap, Math.floor(value))) : cap;
  const maxDepth = clamp(limits.maxDepth, MAX_DEPTH);
  const inlineNodeCap = clamp(limits.maxInlinedNodes, MAX_INLINED_NODES);
  const inlineByteCap = clamp(limits.maxInlinedBytes, MAX_INLINED_BYTES);
  let traversed = 0, inlined = 0, inlinedBytes = 0, degraded = 0, deepest = 0;
  const traversalCap = clamp(limits.maxTraversalNodes, MAX_TRAVERSAL_NODES);
  const cache = new Map<JsonSchema, CachedRef>();
  const active = new Set<JsonSchema>();
  const degrade = (node: unknown, hint = LIMIT_HINT) => { degraded++; return structuralFallback(node, hint); };
  const walkCharge = (count: number) => {
    if (traversed + count > traversalCap) throw TRAVERSAL_LIMIT;
    traversed += count;
  };
  const inlineCharge = (nodes: number, bytes: number) => {
    if (inlined + nodes > inlineNodeCap || inlinedBytes + bytes > inlineByteCap) throw INLINE_LIMIT;
    inlined += nodes;
    inlinedBytes += bytes;
  };

  function inline(target: unknown, depth: number, ref: boolean): JsonSchema {
    if (isObject(target) && active.has(target)) return degrade(target, RECURSIVE_HINT);
    if (depth > maxDepth) return degrade(target);
    const startNodes = inlined, startBytes = inlinedBytes, startDegraded = degraded, startDeepest = deepest;
    try {
      const hit = ref && isObject(target) ? cache.get(target) : undefined;
      if (hit && depth + hit.height <= maxDepth) {
        inlineCharge(hit.nodes, hit.bytes);
        walkCharge(hit.nodes);
        deepest = Math.max(deepest, depth + hit.height);
        return structuredClone(hit.schema);
      }
      deepest = depth;
      const schema = visit(target, depth, true);
      const bytes = Math.max(inlinedBytes - startBytes, bytesOf(schema));
      inlineCharge(0, bytes - (inlinedBytes - startBytes));
      if (ref && isObject(target) && degraded === startDegraded) {
        cache.set(target, { schema: structuredClone(schema), nodes: inlined - startNodes, bytes, height: deepest - depth });
      }
      return schema;
    } catch (err) {
      if (err !== INLINE_LIMIT) throw err;
      return degrade(target);
    } finally {
      deepest = Math.max(deepest, startDeepest);
    }
  }

  function visit(node: unknown, depth: number, charged: boolean): JsonSchema {
    if (depth > maxDepth) return degrade(node);
    deepest = Math.max(deepest, depth);
    walkCharge(1);
    if (charged) inlineCharge(1, 2);
    if (node === true) return {};
    if (node === false) return { description: NO_VALUE_HINT };
    if (!isObject(node)) return {};
    if (active.has(node)) return degrade(node, RECURSIVE_HINT);
    active.add(node);
    try {
      let out: JsonSchema = {};
      const schemaEntries: Array<[string, unknown]> = [];
      const child = (value: unknown) => visit(value, depth + 1, charged);
      for (const key in node) {
        if (!Object.hasOwn(node, key) || key === "$schema" || key === "$defs" || key === "definitions" ||
          key === "$ref" || key === "allOf" || key === "$id") continue;
        const val = node[key];
        if (charged) inlineCharge(0, bytesOf(key) + 2 + (CHILD_KEYS.has(key) ? 0 : bytesOf(val)));
        if (POINTER_MAP_KEYS.has(key) && isObject(val)) {
          const children: Array<[string, JsonSchema]> = [];
          for (const name in val) {
            if (!Object.hasOwn(val, name)) continue;
            if (charged) inlineCharge(0, bytesOf(name) + 2);
            children.push([name, child(val[name])]);
          }
          schemaEntries.push([key, Object.fromEntries(children)]);
        } else if (CHILD_KEYS.has(key) && Array.isArray(val)) {
          if (val.length > MAX_COMBINATOR_BRANCHES) return degrade(node);
          schemaEntries.push([key, val.map(child)]);
        } else if (CHILD_KEYS.has(key) && isObject(val)) {
          schemaEntries.push([key, child(val)]);
        } else {
          schemaEntries.push([key, val !== null && typeof val === "object" ? structuredClone(val) : val]);
        }
      }
      out = Object.fromEntries(schemaEntries);
      // Materialize the tuple's length bound before a composed items schema
      // can replace items:false. Bounds then intersect normally.
      if (out.items === false) {
        const prefix = Array.isArray(out.prefixItems) ? out.prefixItems : [];
        out.maxItems = typeof out.maxItems === "number" ? Math.min(out.maxItems, prefix.length) : prefix.length;
        out.items = prefix.length === 0 ? { type: "string", description: NO_VALUE_HINT }
          : prefix.length === 1 ? structuredClone(prefix[0]) : { anyOf: structuredClone(prefix) };
        delete out.prefixItems;
      }
      if (typeof node.$ref === "string") {
        const target = isObject(root) ? resolvePointer(root, node.$ref) : undefined;
        if (target === undefined) out.description = appendHint(out.description, "Unresolved schema reference: " + node.$ref);
        else out = intersectSchemas([out, inline(target, depth + 1, true)]);
      }
      if (Array.isArray(node.allOf) && node.allOf.length) {
        if (node.allOf.length > MAX_COMBINATOR_BRANCHES) return degrade(node);
        out = intersectSchemas([out, ...node.allOf.map((branch) => inline(branch, depth + 1, false))]);
      }
      if ((out.items !== undefined || Array.isArray(out.prefixItems)) && out.type === undefined) out.type = "array";
      if (out.properties !== undefined && out.type === undefined) out.type = "object";
      lowerConst(out);
      return lowerUnion(lowerUnion(out, "oneOf"), "anyOf");
    } finally {
      active.delete(node);
    }
  }

  try { return visit(root, 0, false); }
  catch (err) {
    if (err === TRAVERSAL_LIMIT) return degrade(root);
    throw err;
  }
}
