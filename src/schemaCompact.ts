type JsonObj = Record<string, unknown>;

const STRIP_KEYS = new Set([
  'maxLength', 'maxItems', '$id',
]);

const MAX_KEPT_PATTERN_LENGTH = 40;

function isObj(value: unknown): value is JsonObj {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (!isObj(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function stripNoise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNoise);
  if (!isObj(value)) return value;
  const out: JsonObj = {};
  for (const [key, child] of Object.entries(value)) {
    if (STRIP_KEYS.has(key)) continue;
    // Drop verbose Zod UUID regexes (format:"uuid" suffices) while keeping short ID slug patterns.
    if (key === 'pattern' && typeof child === 'string' && child.length > MAX_KEPT_PATTERN_LENGTH) continue;
    // Normalize oneOf -> anyOf so OpenAI/Codex/Gemini MCP schema converters do not drop union properties (e.g. basis, answer).
    const targetKey = key === 'oneOf' ? 'anyOf' : key;
    out[targetKey] = stripNoise(child);
  }
  return out;
}

function replaceMatches(value: unknown, signatures: Map<string, string>, used: Set<string>): unknown {
  if (Array.isArray(value)) return value.map(item => replaceMatches(item, signatures, used));
  if (!isObj(value)) return value;
  const hit = signatures.get(stableStringify(value));
  if (hit) {
    used.add(hit);
    return { $ref: '#/$defs/' + hit };
  }
  const out: JsonObj = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = replaceMatches(child, signatures, used);
  }
  return out;
}

/** Compact a Zod-emitted JSON Schema for MCP tools/list without weakening server Zod parsing. */
export function compactPublishedSchema(
  schema: JsonObj,
  defs: Record<string, JsonObj> = {},
): JsonObj {
  const cleaned = stripNoise(schema) as JsonObj;
  const existingDefs = isObj(cleaned.$defs) ? cleaned.$defs : {};
  const body = { ...cleaned };
  delete body.$defs;

  const signatures = new Map<string, string>();
  const cleanedDefs: Record<string, JsonObj> = {};
  for (const [name, rawDef] of Object.entries(defs)) {
    const cleanDef = stripNoise(rawDef) as JsonObj;
    cleanedDefs[name] = cleanDef;
    signatures.set(stableStringify(cleanDef), name);
  }

  const used = new Set<string>();
  const compacted = replaceMatches(body, signatures, used) as JsonObj;
  const finalDefs: Record<string, unknown> = { ...existingDefs };
  for (const name of used) finalDefs[name] = cleanedDefs[name];
  if (Object.keys(finalDefs).length) compacted.$defs = finalDefs;
  return compacted;
}
