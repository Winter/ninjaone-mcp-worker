/**
 * Generates src/generated/catalog.json from the NinjaOne Public API v2 OpenAPI document.
 *
 *   npm run generate                      # downloads the spec from NinjaOne
 *   npm run generate -- --spec ./spec.json   # or use a local copy
 *
 * The catalogue is the single source of truth for which tools exist, what
 * category they belong to and how risky they are. It is committed so that a
 * deploy never depends on NinjaOne's documentation site being reachable.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCESS_OVERRIDES, CATEGORY_RULES, KEYWORD_RULES, NAME_OVERRIDES } from './catalog-rules.ts';
import type { Access, CatalogBody, CatalogParam, CatalogTool, JsonSchema, MultipartField } from '../src/types.ts';

const DEFAULT_SPEC_URL = 'https://app.ninjarmm.com/apidocs/NinjaRMM-API-v2.json';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'src/generated/catalog.json');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const MAX_SCHEMA_DEPTH = 6;
const MAX_BODY_SCHEMA_CHARS = 9000;

type Raw = Record<string, any>;

/** Search words for a tool, from every keyword rule its name matches, minus words the name already has. */
function keywordsFor(name: string): string[] {
  const inName = new Set(name.split('_'));
  const found = new Set<string>();
  for (const [pattern, words] of KEYWORD_RULES) {
    if (!pattern.test(name)) continue;
    for (const word of words.split(/\s+/)) if (word && !inName.has(word)) found.add(word);
  }
  return [...found];
}

function fail(message: string): never {
  console.error(`generate-catalog: ${message}`);
  process.exit(1);
  throw new Error(message);
}

async function loadSpec(source: string): Promise<{ text: string; origin: string }> {
  if (/^https?:\/\//.test(source)) {
    const response = await fetch(source);
    if (!response.ok) fail(`could not download ${source}: HTTP ${response.status}`);
    return { text: await response.text(), origin: source };
  }
  return { text: await readFile(resolve(source), 'utf8'), origin: DEFAULT_SPEC_URL };
}

// --- naming ---------------------------------------------------------------

function snake(value: string): string {
  return value
    .replace(/PublicApi/g, '')
    .replace(/ById$/, '')
    .replace(/OS/g, 'Os')
    .replace(/RAID/g, 'Raid')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function toolName(operationId: string, path: string, category: string): string {
  const override = NAME_OVERRIDES[operationId];
  if (override) return override;
  if (path.startsWith('/v2/queries/')) return `query_${snake(path.slice('/v2/queries/'.length))}`;
  let name = snake(operationId);
  if (category === 'billing' && !name.includes('billing')) {
    const [verb, ...rest] = name.split('_');
    name = [verb, 'billing', ...rest].join('_');
  }
  return name;
}

function categoryFor(path: string): string {
  for (const [pattern, category] of CATEGORY_RULES) {
    if (pattern.test(path)) return category;
  }
  fail(`no category rule matches ${path}; add one to scripts/catalog-rules.ts`);
}

function accessFor(operationId: string, method: string, path: string): Access {
  const override = ACCESS_OVERRIDES[operationId];
  if (override) return override;
  if (method === 'GET') return 'read';
  if (method === 'DELETE') return 'delete';
  if (/\/delete$/.test(path) || /decommission/i.test(path)) return 'delete';
  return 'write';
}

// --- schema clean-up ------------------------------------------------------

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const flat = value
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function isBinary(schema: Raw | undefined): boolean {
  if (!schema) return false;
  if (schema.type === 'string' && schema.format === 'binary') return true;
  // NinjaOne's spec leaks the server-side multipart type for file parts.
  return schema.type === 'object' && !!schema.properties?.contentDisposition;
}

function makeCleaner(schemas: Record<string, Raw>, maxDepth: number) {
  const clean = (schema: Raw | undefined, seen: string[], depth: number): JsonSchema => {
    if (!schema || typeof schema !== 'object') return {};
    if (schema.$ref) {
      const name = String(schema.$ref).split('/').pop()!;
      const target = schemas[name];
      if (!target) fail(`unresolved $ref ${schema.$ref}`);
      if (seen.includes(name) || depth >= maxDepth) {
        return { type: 'object', description: `${name} object (nested; see the NinjaOne API docs for its fields)` };
      }
      return clean(target, [...seen, name], depth);
    }
    const out: JsonSchema = {};
    if (typeof schema.type === 'string') out.type = schema.nullable ? [schema.type, 'null'] : schema.type;
    for (const key of ['format', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
      if (schema[key] !== undefined && key !== 'format') out[key] = schema[key];
      if (key === 'format' && typeof schema.format === 'string') out.format = schema.format;
    }
    if (Array.isArray(schema.enum)) out.enum = schema.enum;
    const description = text(schema.description, 300);
    if (description) out.description = description;
    if (schema.default !== undefined && typeof schema.default !== 'object') out.default = schema.default;
    if (schema.example !== undefined && typeof schema.example !== 'object' && String(schema.example).length <= 80) {
      out.examples = [schema.example];
    }
    if (schema.properties) {
      if (depth >= maxDepth) {
        out.type = 'object';
        out.description = [out.description, '(nested fields omitted; see the NinjaOne API docs)'].filter(Boolean).join(' ');
        return out;
      }
      const properties: Record<string, JsonSchema> = {};
      for (const [key, value] of Object.entries<Raw>(schema.properties)) {
        if (value?.readOnly) continue;
        properties[key] = clean(value, seen, depth + 1);
      }
      out.properties = properties;
      const required = (schema.required ?? []).filter((key: string) => key in properties);
      if (required.length) out.required = required;
    }
    if (schema.items) out.items = clean(schema.items, seen, depth + 1);
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      out.additionalProperties = clean(schema.additionalProperties, seen, depth + 1);
    }
    for (const key of ['allOf', 'oneOf', 'anyOf'] as const) {
      if (Array.isArray(schema[key])) out[key] = schema[key].map((entry: Raw) => clean(entry, seen, depth + 1));
    }
    return out;
  };
  return (schema: Raw | undefined) => clean(schema, [], 0);
}

/** Cleans a body schema, trading nesting depth for size when a schema is huge. */
function cleanBody(schemas: Record<string, Raw>, schema: Raw | undefined): JsonSchema {
  for (let depth = MAX_SCHEMA_DEPTH; depth >= 1; depth--) {
    const cleaned = makeCleaner(schemas, depth)(schema);
    if (JSON.stringify(cleaned).length <= MAX_BODY_SCHEMA_CHARS || depth === 1) return cleaned;
  }
  return {};
}

// --- operations -----------------------------------------------------------

const DEVICE_FILTER_HELP =
  'Device filter expression, e.g. `org = 12`, `loc = 3`, `class in (WINDOWS_SERVER, WINDOWS_WORKSTATION)`, ' +
  '`status = APPROVED`, `online`, `offline`; combine with AND. See NinjaOne "Device Filter Syntax".';

function buildParams(spec: Raw, pathItem: Raw, operation: Raw, where: string): CatalogParam[] {
  const cleaner = makeCleaner(spec.components.schemas, 3);
  const merged = new Map<string, Raw>();
  for (const raw of [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])]) {
    const param = raw.$ref ? spec.components.parameters[String(raw.$ref).split('/').pop()!] : raw;
    if (!param || !['path', 'query'].includes(param.in)) continue;
    merged.set(`${param.in}:${param.name}`, param);
  }
  const params: CatalogParam[] = [];
  const names = new Set<string>();
  for (const param of merged.values()) {
    if (names.has(param.name) || param.name === 'body') fail(`${where}: parameter name "${param.name}" is ambiguous`);
    names.add(param.name);
    const schema = cleaner(param.schema ?? { type: 'string' });
    let description = text(param.description, 300);
    if (param.in === 'query' && param.name === 'df') description = DEVICE_FILTER_HELP;
    if (description) schema.description = description;
    params.push({ name: param.name, in: param.in, required: param.in === 'path' || !!param.required, schema });
  }
  return params;
}

function buildBody(spec: Raw, operation: Raw, where: string): CatalogBody | undefined {
  const requestBody = operation.requestBody;
  if (!requestBody) return undefined;
  const content: Record<string, Raw> = requestBody.content ?? {};
  const types = Object.keys(content);
  if (types.includes('multipart/form-data')) {
    const schema = content['multipart/form-data']?.schema ?? {};
    const required: string[] = schema.required ?? [];
    const cleaner = makeCleaner(spec.components.schemas, MAX_SCHEMA_DEPTH);
    const fields: MultipartField[] = [];
    for (const [name, value] of Object.entries<Raw>(schema.properties ?? {})) {
      const isRequired = required.includes(name);
      if (isBinary(value)) fields.push({ name, kind: 'file', required: isRequired });
      else if (value.type === 'array' && isBinary(value.items)) fields.push({ name, kind: 'files', required: isRequired });
      else if (value.type === 'object' || value.$ref) fields.push({ name, kind: 'json', required: isRequired, schema: cleaner(value) });
      else fields.push({ name, kind: 'text', required: isRequired, schema: cleaner(value) });
    }
    if (!fields.length) fail(`${where}: multipart body has no fields`);
    return { kind: 'multipart', required: fields.some((field) => field.required), fields };
  }
  const type = types.find((entry) => entry === 'application/json') ?? types.find((entry) => entry === '*/*');
  if (!type) fail(`${where}: unsupported request body content types ${types.join(', ')}`);
  return {
    kind: 'json',
    required: !!requestBody.required,
    schema: cleanBody(spec.components.schemas, content[type]?.schema),
  };
}

function responseKind(operation: Raw, path: string): 'json' | 'binary' {
  return /\/download$/.test(path) ? 'binary' : 'json';
}

function describe(operation: Raw): { title: string; description: string } {
  const summary = text(operation.summary, 120) ?? operation.operationId;
  const detail = text(operation.description, 500);
  const description = detail && detail.toLowerCase() !== summary.toLowerCase() ? `${summary}. ${detail}` : summary;
  return { title: summary, description };
}

async function main() {
  const specFlag = process.argv.indexOf('--spec');
  const source = specFlag > -1 ? process.argv[specFlag + 1] : DEFAULT_SPEC_URL;
  if (!source) fail('--spec needs a path or URL');
  const { text: specText, origin } = await loadSpec(source);
  const spec: Raw = JSON.parse(specText);

  const tools: CatalogTool[] = [];
  const seenNames = new Map<string, string>();
  for (const [path, pathItem] of Object.entries<Raw>(spec.paths)) {
    for (const method of METHODS) {
      const operation: Raw | undefined = pathItem[method];
      if (!operation) continue;
      const operationId: string = operation.operationId;
      const where = `${method.toUpperCase()} ${path}`;
      if (!operationId) fail(`${where}: missing operationId`);
      const category = categoryFor(path);
      const name = toolName(operationId, path, category);
      if (!/^[a-z][a-z0-9_]{2,62}$/.test(name)) fail(`${where}: tool name "${name}" is not a valid MCP tool name`);
      if (seenNames.has(name)) fail(`tool name "${name}" is used by both ${seenNames.get(name)} and ${operationId}`);
      seenNames.set(name, operationId);
      const tool: CatalogTool = {
        name,
        operationId,
        method: method.toUpperCase() as CatalogTool['method'],
        path,
        category,
        access: accessFor(operationId, method.toUpperCase(), path),
        ...describe(operation),
        params: buildParams(spec, pathItem, operation, where),
        response: responseKind(operation, path),
      };
      const body = buildBody(spec, operation, where);
      if (body) tool.body = body;
      if (operation.deprecated) tool.deprecated = true;
      const keywords = keywordsFor(name);
      if (keywords.length) tool.keywords = keywords;
      tools.push(tool);
    }
  }

  for (const [pattern] of KEYWORD_RULES) {
    if (!tools.some((tool) => pattern.test(tool.name))) fail(`scripts/catalog-rules.ts keyword rule ${pattern} matches no tool`);
  }
  for (const table of [NAME_OVERRIDES, ACCESS_OVERRIDES]) {
    for (const operationId of Object.keys(table)) {
      if (![...seenNames.values()].includes(operationId)) {
        fail(`scripts/catalog-rules.ts mentions operation "${operationId}", which is no longer in the spec`);
      }
    }
  }

  tools.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));

  const header = {
    source: origin,
    specVersion: spec.info?.version ?? 'unknown',
    specSha256: createHash('sha256').update(specText).digest('hex'),
    toolCount: tools.length,
  };
  // One tool per line keeps the file compact and its diffs reviewable.
  const lines = tools.map((tool) => `    ${JSON.stringify(tool)}`).join(',\n');
  const output = `{\n  "meta": ${JSON.stringify(header)},\n  "tools": [\n${lines}\n  ]\n}\n`;
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, output);

  const count = (key: 'category' | 'access') =>
    Object.entries(
      tools.reduce<Record<string, number>>((acc, tool) => ({ ...acc, [tool[key]]: (acc[tool[key]] ?? 0) + 1 }), {}),
    )
      .sort()
      .map(([label, total]) => `${label}=${total}`)
      .join(' ');
  console.log(`wrote ${tools.length} tools (${(output.length / 1024).toFixed(0)} KiB) from spec ${header.specVersion}`);
  console.log(`access:     ${count('access')}`);
  console.log(`categories: ${count('category')}`);
}

await main();
