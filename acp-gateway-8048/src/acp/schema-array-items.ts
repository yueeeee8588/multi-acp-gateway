import type { JsonSchema } from "./schema-sanitizer";
import { isObject, SCHEMA_ARRAY_KEYS, SCHEMA_CHILD_KEYS, SCHEMA_MAP_KEYS } from "./schema-expand";

const LEAF_TYPES = ["string", "number", "integer", "boolean", "object", "null"];
export const PERMISSIVE_ARRAY_DEPTH = 8;
const UNTYPED_HINT = "Array items were untyped; a permissive items schema was added.";

function isArraySchema(node: JsonSchema): boolean {
  return node.type === "array" || (Array.isArray(node.type) && node.type.includes("array"));
}

function typeless(items: unknown): boolean {
  return items === undefined || items === null || items === true ||
    (isObject(items) && !items.$ref && !(typeof items.type === "string" && items.type) &&
      !(Array.isArray(items.type) && items.type.length) &&
      !items.anyOf && !items.oneOf && !items.allOf);
}

function inferFromCombos(node: JsonSchema): JsonSchema | undefined {
  const candidates = new Map<string, JsonSchema>();
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (branch === true && key !== "allOf") return undefined;
      if (!isObject(branch) || (branch.type !== undefined && !isArraySchema(branch))) continue;
      if (typeless(branch.items) || Array.isArray(branch.items)) {
        const inferred = isObject(branch.items) ? inferFromLiterals(branch.items) : undefined;
        if (inferred) candidates.set(JSON.stringify(inferred), inferred);
        else if (key !== "allOf") return undefined;
      } else if (isObject(branch.items)) {
        candidates.set(JSON.stringify(branch.items), branch.items);
      }
    }
  }
  const unique = [...candidates.values()];
  if (unique.length === 1) return structuredClone(unique[0]);
  if (unique.length > 1) return { anyOf: structuredClone(unique) };
  return undefined;
}

function inferFromLiterals(existing: JsonSchema): JsonSchema | undefined {
  const literals = Array.isArray(existing.enum) ? existing.enum : Object.hasOwn(existing, "const") ? [existing.const] : [];
  if (literals.length === 0) return undefined;
  const types = new Set(literals.map((value) => value === null ? "null" : Array.isArray(value) ? "array" :
    typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value));
  if (types.has("number")) types.delete("integer");
  if (types.has("array")) return undefined; // use the bounded recursive value schema for nested literals
  const list = [...types];
  const type = list.length === 1 ? list[0] : list;
  return types.has("object") && existing.additionalProperties === undefined &&
    (existing.unevaluatedProperties === undefined || existing.unevaluatedProperties === true) &&
    !existing.properties && !existing.patternProperties ? { type, additionalProperties: true } : { type };
}

function permissiveValue(depth: number): JsonSchema {
  const anyOf: JsonSchema[] = LEAF_TYPES.map((type) => type === "object" ? { type, additionalProperties: true } : { type });
  if (depth > 0) anyOf.push({ type: "array", items: permissiveValue(depth - 1) });
  return { anyOf };
}

function fill(node: JsonSchema): void {
  if (!isArraySchema(node)) return;
  if (Array.isArray(node.items) || Array.isArray(node.prefixItems)) {
    const hint = "Positional tuple items may not be honored.";
    if (typeof node.description !== "string" || !node.description.includes(hint)) {
      node.description = typeof node.description === "string" && node.description ? node.description + " " + hint : hint;
    }
  }
  if (!typeless(node.items)) return;
  const existing = isObject(node.items) ? node.items : {};
  const inferred = inferFromLiterals(existing) ?? inferFromCombos(node);
  // Lifting a branch must preserve constraints already present on the sibling items.
  node.items = { ...existing, ...(inferred ?? permissiveValue(PERMISSIVE_ARRAY_DEPTH)) };
  if (!inferred && (typeof node.description !== "string" || !node.description.includes(UNTYPED_HINT))) {
    node.description = typeof node.description === "string" && node.description
      ? node.description + " " + UNTYPED_HINT : UNTYPED_HINT;
  }
}

/** Mutates only schema nodes, never enum/default/example payloads. */
export function ensureGeminiArrayItems<T>(root: T): T {
  const seen = new WeakSet<JsonSchema>();
  function walk(node: unknown): void {
    if (!isObject(node) || seen.has(node)) return;
    seen.add(node);
    // Inference must see the original open branches, before their items are filled.
    fill(node);
    for (const key of SCHEMA_MAP_KEYS) {
      const map = node[key];
      if (isObject(map)) for (const child of Object.values(map)) walk(child);
    }
    for (const key of [...SCHEMA_ARRAY_KEYS, ...SCHEMA_CHILD_KEYS]) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(walk);
      else walk(child);
    }
  }
  walk(root);
  return root;
}
