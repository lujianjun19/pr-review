/**
 * Structural summaries of JSON changes.
 *
 * A line diff of a large JSON document is mostly noise: a generator that
 * reorders keys turns a three-endpoint change into thousands of moved lines,
 * and the reviewer pays for every one of them. Comparing the parsed documents
 * instead ignores key order and reports what actually changed. OpenAPI
 * documents get a dedicated view (operations, parameters, responses, schema
 * properties and required fields), because those are the parts a contract
 * review is about.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const VALUE_CAP = 80;
export const SUMMARY_LINE_CAP = 300;

/** Parses JSON, tolerating a byte-order mark. Undefined when the text is not JSON. */
export function parseJson(text: string): Json | undefined {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, "")) as Json;
  } catch {
    return undefined;
  }
}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function same(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => same(item, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && same(a[k], b[k]));
  }
  return false;
}

function show(value: Json | undefined): string {
  if (isObject(value)) return `{${Object.keys(value).length} keys}`;
  if (Array.isArray(value) && JSON.stringify(value).length > VALUE_CAP) return `[${value.length} items]`;
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > VALUE_CAP ? `${text.slice(0, VALUE_CAP)}…` : text;
}

/** JSON text with object keys sorted, so equal values compare equal regardless of key order. */
function stable(value: Json | undefined): string {
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  }
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return JSON.stringify(value) ?? "null";
}

function clip(text: string): string {
  return text.length > VALUE_CAP ? `${text.slice(0, VALUE_CAP)}…` : text;
}

function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return /^[A-Za-z_$][\w$-]*$/.test(key) ? (path ? `${path}.${key}` : key) : `${path}[${JSON.stringify(key)}]`;
}

/** Key-order-insensitive differences between two JSON values, one line each. */
export function diffJson(a: Json | undefined, b: Json | undefined, path = "", out: string[] = []): string[] {
  if (same(a, b)) return out;
  if (isObject(a) && isObject(b)) {
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!(key in a)) out.push(`+ ${join(path, key)} = ${show(b[key])}`);
      else if (!(key in b)) out.push(`- ${join(path, key)} (was ${show(a[key])})`);
      else diffJson(a[key], b[key], join(path, key), out);
    }
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    // Membership first: an inserted or removed element must not read as every
    // later element having changed.
    const before = a.map(stable);
    const after = b.map(stable);
    const pending = [...after];
    const removed: string[] = [];
    for (const item of before) {
      const at = pending.indexOf(item);
      if (at >= 0) pending.splice(at, 1);
      else removed.push(item);
    }
    const added = pending;
    const scalars = [...a, ...b].every((item) => !isObject(item) && !Array.isArray(item));
    if (scalars || added.length + removed.length < Math.max(a.length, b.length)) {
      const where = path || "(root)";
      if (added.length === 0 && removed.length === 0) out.push(`~ ${where}: order changed`);
      for (const item of added) out.push(`+ ${where} gains ${clip(item)}`);
      for (const item of removed) out.push(`- ${where} loses ${clip(item)}`);
      return out;
    }
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (i >= a.length) out.push(`+ ${join(path, i)} = ${show(b[i])}`);
      else if (i >= b.length) out.push(`- ${join(path, i)} (was ${show(a[i])})`);
      else diffJson(a[i], b[i], join(path, i), out);
    }
    return out;
  }
  out.push(`~ ${path || "(root)"}: ${show(a)} → ${show(b)}`);
  return out;
}

// ---------------------------------------------------------------- OpenAPI

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];

function isOpenApi(doc: Json | undefined): doc is JsonObject {
  return isObject(doc) && (typeof doc.openapi === "string" || typeof doc.swagger === "string");
}

function obj(value: Json | undefined): JsonObject {
  return isObject(value) ? value : {};
}

/** Compact type of a schema: `string`, `int32`, `Foo`, `array<Foo>`, `null|string`. */
function typeOf(schema: Json | undefined): string {
  const s = obj(schema);
  if (typeof s.$ref === "string") return s.$ref.slice(s.$ref.lastIndexOf("/") + 1);
  if (s.type === "array" || (Array.isArray(s.type) && s.type.includes("array"))) {
    return `array<${typeOf(s.items)}>`;
  }
  const type = Array.isArray(s.type) ? s.type.join("|") : typeof s.type === "string" ? s.type : undefined;
  const format = typeof s.format === "string" ? s.format : undefined;
  if (type && format) return `${type}(${format})`;
  if (type) return type;
  for (const combinator of ["oneOf", "anyOf", "allOf"]) {
    if (Array.isArray(s[combinator])) return `${combinator}<${(s[combinator] as Json[]).map(typeOf).join(",")}>`;
  }
  return "object";
}

function paramKey(param: Json): string {
  const p = obj(param);
  if (typeof p.$ref === "string") return p.$ref;
  return `${String(p.in ?? "?")}:${String(p.name ?? "?")}`;
}

function describeParam(param: Json): string {
  const p = obj(param);
  if (typeof p.$ref === "string") return typeOf(p);
  return `${String(p.name)} in ${String(p.in)}: ${typeOf(p.schema)}${p.required === true ? " (required)" : ""}`;
}

function responseSchemas(op: JsonObject): string {
  return Object.entries(obj(op.responses))
    .map(([code, response]) => {
      const content = obj(obj(response).content);
      const media = content["application/json"] ?? Object.values(content)[0];
      const schema = obj(media).schema;
      return schema ? `${code}: ${typeOf(schema)}` : code;
    })
    .join(", ");
}

function describeOperation(op: JsonObject): string {
  const params = (Array.isArray(op.parameters) ? op.parameters : []).map(describeParam);
  const body = obj(obj(obj(op.requestBody).content)["application/json"]).schema;
  return [
    params.length > 0 ? `params: ${params.join("; ")}` : "no params",
    ...(body ? [`body: ${typeOf(body)}`] : []),
    `responses: ${responseSchemas(op)}`,
  ].join(" · ");
}

function describeSchema(schema: JsonObject): string[] {
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const props = Object.entries(obj(schema.properties)).map(
    ([name, prop]) => `${name}${required.has(name) ? "" : "?"}: ${typeOf(prop)}`,
  );
  if (props.length === 0) return [`    ${typeOf(schema)}`];
  return [`    ${props.join(", ")}`];
}

function diffOperation(prefix: string, a: JsonObject, b: JsonObject, out: string[]): void {
  const before = new Map((Array.isArray(a.parameters) ? a.parameters : []).map((p) => [paramKey(p), p]));
  const after = new Map((Array.isArray(b.parameters) ? b.parameters : []).map((p) => [paramKey(p), p]));
  for (const [key, param] of after) {
    if (!before.has(key)) out.push(`${prefix} + param ${describeParam(param)}`);
    else if (!same(before.get(key), param)) {
      out.push(`${prefix} ~ param ${describeParam(before.get(key)!)} → ${describeParam(param)}`);
    }
  }
  for (const [key, param] of before) {
    if (!after.has(key)) out.push(`${prefix} - param ${describeParam(param)}`);
  }
  const ra = obj(a.responses);
  const rb = obj(b.responses);
  for (const code of Object.keys(rb)) {
    if (!(code in ra)) out.push(`${prefix} + response ${code}`);
    else if (!same(ra[code], rb[code])) out.push(`${prefix} ~ response ${code}: ${responseSchemas({ responses: { [code]: rb[code]! } })}`);
  }
  for (const code of Object.keys(ra)) if (!(code in rb)) out.push(`${prefix} - response ${code}`);
  const rest = diffJson(
    Object.fromEntries(Object.entries(a).filter(([k]) => k !== "parameters" && k !== "responses")),
    Object.fromEntries(Object.entries(b).filter(([k]) => k !== "parameters" && k !== "responses")),
  );
  for (const line of rest) out.push(`${prefix} ${line}`);
}

function diffSchema(name: string, a: JsonObject, b: JsonObject, out: string[]): void {
  const pa = obj(a.properties);
  const pb = obj(b.properties);
  const ra = new Set(Array.isArray(a.required) ? a.required.map(String) : []);
  const rb = new Set(Array.isArray(b.required) ? b.required.map(String) : []);
  for (const prop of Object.keys(pb)) {
    if (!(prop in pa)) out.push(`  ~ ${name} + ${prop}${rb.has(prop) ? "" : "?"}: ${typeOf(pb[prop])}`);
    else if (!same(pa[prop], pb[prop])) out.push(`  ~ ${name} ~ ${prop}: ${typeOf(pa[prop])} → ${typeOf(pb[prop])}`);
  }
  for (const prop of Object.keys(pa)) if (!(prop in pb)) out.push(`  ~ ${name} - ${prop}`);
  for (const prop of rb) if (!ra.has(prop) && prop in pa) out.push(`  ~ ${name} now requires ${prop}`);
  for (const prop of ra) if (!rb.has(prop) && prop in pb) out.push(`  ~ ${name} no longer requires ${prop}`);
  const rest = diffJson(
    Object.fromEntries(Object.entries(a).filter(([k]) => k !== "properties" && k !== "required")),
    Object.fromEntries(Object.entries(b).filter(([k]) => k !== "properties" && k !== "required")),
  );
  for (const line of rest) out.push(`  ~ ${name} ${line}`);
}

function openApiSummary(a: JsonObject, b: JsonObject, lineOf: (key: string) => number | undefined): string[] {
  const out: string[] = [];
  const at = (key: string) => {
    const line = lineOf(key);
    return line ? ` (line ${line})` : "";
  };

  const pathsA = obj(a.paths);
  const pathsB = obj(b.paths);
  const pathLines: string[] = [];
  for (const path of [...new Set([...Object.keys(pathsA), ...Object.keys(pathsB)])].sort()) {
    const ia = obj(pathsA[path]);
    const ib = obj(pathsB[path]);
    if (!(path in pathsA)) {
      for (const method of METHODS.filter((m) => m in ib)) {
        pathLines.push(`+ ${method.toUpperCase()} ${path}${at(path)} · ${describeOperation(obj(ib[method]))}`);
      }
      continue;
    }
    if (!(path in pathsB)) {
      pathLines.push(`- ${path} (${METHODS.filter((m) => m in ia).map((m) => m.toUpperCase()).join(", ")})`);
      continue;
    }
    for (const method of METHODS) {
      const prefix = `~ ${method.toUpperCase()} ${path}`;
      if (!(method in ia) && method in ib) pathLines.push(`+ ${method.toUpperCase()} ${path} · ${describeOperation(obj(ib[method]))}`);
      else if (method in ia && !(method in ib)) pathLines.push(`- ${method.toUpperCase()} ${path}`);
      else if (method in ia && !same(ia[method], ib[method])) diffOperation(prefix, obj(ia[method]), obj(ib[method]), pathLines);
    }
    const rest = diffJson(
      Object.fromEntries(Object.entries(ia).filter(([k]) => !METHODS.includes(k))),
      Object.fromEntries(Object.entries(ib).filter(([k]) => !METHODS.includes(k))),
    );
    for (const line of rest) pathLines.push(`~ ${path} ${line}`);
  }
  out.push(`Operations: ${pathLines.length === 0 ? "unchanged" : ""}`.trimEnd(), ...pathLines.map((l) => `  ${l}`));

  const schemasA = obj(obj(a.components).schemas);
  const schemasB = obj(obj(b.components).schemas);
  const schemaLines: string[] = [];
  for (const name of [...new Set([...Object.keys(schemasA), ...Object.keys(schemasB)])].sort()) {
    if (!(name in schemasA)) {
      const schema = obj(schemasB[name]);
      const required = Array.isArray(schema.required) ? ` · required: ${schema.required.join(", ")}` : "";
      schemaLines.push(`  + ${name}${at(name)}${required}`, ...describeSchema(schema));
    } else if (!(name in schemasB)) {
      schemaLines.push(`  - ${name}`);
    } else if (!same(schemasA[name], schemasB[name])) {
      diffSchema(name, obj(schemasA[name]), obj(schemasB[name]), schemaLines);
    }
  }
  out.push(`Schemas: ${schemaLines.length === 0 ? "unchanged" : ""}`.trimEnd(), ...schemaLines);

  const other = diffJson(
    { ...Object.fromEntries(Object.entries(a).filter(([k]) => k !== "paths" && k !== "components")), components: { ...obj(a.components), schemas: null } },
    { ...Object.fromEntries(Object.entries(b).filter(([k]) => k !== "paths" && k !== "components")), components: { ...obj(b.components), schemas: null } },
  );
  out.push(`Other: ${other.length === 0 ? "unchanged" : ""}`.trimEnd(), ...other.map((l) => `  ${l}`));
  return out;
}

/**
 * Summarizes the change between two versions of a JSON document.
 *
 * Undefined when either side is not valid JSON, so the caller can fall back to
 * the line diff. An absent base (an added file) is treated as an empty
 * document. Output is capped; the cap is reported, never silent.
 */
export function summarizeJsonChange(
  baseText: string | undefined,
  headText: string,
  cap = SUMMARY_LINE_CAP,
): string[] | undefined {
  const head = parseJson(headText);
  if (head === undefined) return undefined;
  const base = baseText === undefined || baseText === "" ? undefined : parseJson(baseText);
  if (baseText && base === undefined) return undefined;

  const headLines = headText.split("\n");
  const lineOf = (key: string): number | undefined => {
    const needle = `${JSON.stringify(key)}:`;
    let found: number | undefined;
    for (let i = 0; i < headLines.length; i++) {
      if (headLines[i].trimStart().startsWith(needle)) {
        if (found !== undefined) return undefined;
        found = i + 1;
      }
    }
    return found;
  };

  const lines =
    isOpenApi(head) && (base === undefined || isOpenApi(base))
      ? ["OpenAPI document; key order ignored.", ...openApiSummary(obj(base), head, lineOf)]
      : ["JSON document; key order ignored.", ...diffJson(base ?? {}, head)];
  if (lines.length <= cap) return lines;
  return [...lines.slice(0, cap), `… ${lines.length - cap} more line(s); read the rest with prr diff --path`];
}
