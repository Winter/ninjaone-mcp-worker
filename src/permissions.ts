/**
 * The permission manifest: what this server is allowed to do in NinjaOne.
 *
 * Rules, in order of precedence:
 *   1. READ_ONLY=true disables every tool that is not access class "read".
 *   2. tools.<name>: true / false (or { enabled }) decides for that one tool.
 *   3. categories.<category> lists the access classes allowed in a category.
 *   4. categories."*" is the fallback for categories that are not listed.
 *   5. Anything else is denied.
 *
 * A manifest that mentions a tool, category, access class or argument that
 * does not exist is rejected outright. A typo must never widen or silently
 * narrow what the server can do.
 */
import { ACCESS_CLASSES, type Access, type CatalogTool, type JsonSchema } from './types.ts';

export type Primitive = string | number | boolean;

export interface ToolRule {
  /** Omit to keep whatever the tool's category says. */
  enabled?: boolean;
  /** argument path -> the only values a call may use. The argument becomes mandatory. */
  allowedValues?: Record<string, Primitive[]>;
  /** argument path -> value the server always sends, whatever the caller asked for. */
  forcedValues?: Record<string, Primitive>;
}

export interface Manifest {
  version: 1;
  categories: Record<string, 'none' | 'all' | Access[]>;
  tools?: Record<string, boolean | ToolRule>;
  /** Let tools return secure custom field values (showSecureValues). Default false. */
  exposeSecureFieldValues?: boolean;
}

export interface ResolvedTool {
  tool: CatalogTool;
  enabled: boolean;
  /** Human-readable explanation of why the tool is on or off. */
  reason: string;
  allowedValues: Record<string, Primitive[]>;
  forcedValues: Record<string, Primitive>;
}

export interface Permissions {
  tools: Map<string, ResolvedTool>;
  readOnly: boolean;
  /** Access classes that at least one enabled tool uses. */
  accessInUse: Access[];
}

export class ManifestError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`permissions.json is invalid:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

const SECURE_VALUES_PARAM = 'showSecureValues';
// Argument paths never touch prototype keys, so a rule can't be satisfied or
// bypassed through "__proto__" and friends.
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const TOP_LEVEL_KEYS = ['$schema', 'version', 'categories', 'tools', 'exposeSecureFieldValues'];
const RULE_KEYS = ['enabled', 'allowedValues', 'forcedValues'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is Primitive {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length]!;
}

function suggest(name: string, candidates: Iterable<string>): string {
  let best: string | undefined;
  let bestDistance = Math.max(3, Math.floor(name.length / 3));
  for (const candidate of candidates) {
    const distance = editDistance(name, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best ? ` Did you mean "${best}"?` : '';
}

type FieldMap = Record<string, JsonSchema>;

function fieldsOf(schema: JsonSchema | undefined): FieldMap | undefined {
  return isObject(schema) && isObject(schema.properties) ? (schema.properties as FieldMap) : undefined;
}

/** The named fields at the top of a tool's request body, when NinjaOne's API description gives them. */
function bodyFields(tool: CatalogTool): FieldMap | undefined {
  if (!tool.body) return undefined;
  if (tool.body.kind === 'json') return fieldsOf(tool.body.schema);
  return Object.fromEntries(tool.body.fields.map((field) => [field.name, field.kind === 'json' ? (field.schema ?? {}) : {}]));
}

/**
 * Checks an argument path a rule refers to: a parameter name, or
 * "body.<field>[.<field>...]". Every body field must exist in the API
 * description, so a misspelt rule is an error rather than a rule that never applies.
 * Returns what is wrong, or undefined when the path is fine.
 */
function argumentPathProblem(tool: CatalogTool, path: string): string | undefined {
  const [head, ...rest] = path.split('.');
  if (!head || rest.some((segment) => !segment) || [head, ...rest].some((segment) => FORBIDDEN_SEGMENTS.has(segment))) {
    return `"${path}" is not a valid argument name`;
  }
  if (head !== 'body' || !tool.body) {
    const names = [...tool.params.map((param) => param.name), ...Object.keys(bodyFields(tool) ?? {}).map((field) => `body.${field}`)];
    if (head !== 'body' && rest.length === 0 && tool.params.some((param) => param.name === head)) return undefined;
    return `"${path}" is not an argument of this tool (it has: ${names.join(', ') || 'none'}).${suggest(path, names)}`;
  }
  if (rest.length === 0) return `"body" is the whole request body; name a field in it, such as "body.<field>"`;
  let fields = bodyFields(tool);
  let walked = 'body';
  for (const segment of rest) {
    if (!fields || !Object.keys(fields).length) {
      return `"${path}": NinjaOne's API description lists no named fields under "${walked}", so it cannot be limited`;
    }
    if (!Object.hasOwn(fields, segment)) {
      const names = Object.keys(fields);
      return `"${path}": "${walked}" has no field "${segment}" (it has: ${names.join(', ')}).${suggest(segment, names)}`;
    }
    fields = fieldsOf(fields[segment]);
    walked += `.${segment}`;
  }
  return undefined;
}

function parseCategoryValue(value: unknown, where: string, problems: string[]): Access[] {
  if (value === 'none') return [];
  if (value === 'all') return [...ACCESS_CLASSES];
  if (!Array.isArray(value)) {
    problems.push(`${where} must be "none", "all" or a list such as ["read", "write"]`);
    return [];
  }
  const classes: Access[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && (ACCESS_CLASSES as readonly string[]).includes(entry)) {
      if (!classes.includes(entry as Access)) classes.push(entry as Access);
    } else {
      problems.push(`${where} contains ${JSON.stringify(entry)}; allowed values are ${ACCESS_CLASSES.join(', ')}`);
    }
  }
  return classes;
}

/**
 * Validates a manifest against the catalogue and works out, tool by tool,
 * what is allowed. Throws ManifestError listing every problem found.
 */
export function resolvePermissions(
  manifest: unknown,
  catalog: readonly CatalogTool[],
  options: { readOnly?: boolean } = {},
): Permissions {
  const problems: string[] = [];
  const readOnly = options.readOnly ?? false;
  if (!isObject(manifest)) throw new ManifestError(['the file must contain a JSON object']);

  for (const key of Object.keys(manifest)) {
    if (!TOP_LEVEL_KEYS.includes(key)) problems.push(`unknown setting "${key}".${suggest(key, TOP_LEVEL_KEYS)}`);
  }
  if (manifest.version !== 1) problems.push('"version" must be 1');
  if (manifest.exposeSecureFieldValues !== undefined && typeof manifest.exposeSecureFieldValues !== 'boolean') {
    problems.push('"exposeSecureFieldValues" must be true or false');
  }
  const exposeSecure = manifest.exposeSecureFieldValues === true;

  const byName = new Map(catalog.map((tool) => [tool.name, tool]));
  const knownCategories = new Set(catalog.map((tool) => tool.category));

  const categories = new Map<string, Access[]>();
  if (!isObject(manifest.categories)) {
    problems.push('"categories" is required and must be an object');
  } else {
    for (const [category, value] of Object.entries(manifest.categories)) {
      if (category !== '*' && !knownCategories.has(category)) {
        problems.push(`unknown category "${category}".${suggest(category, knownCategories)}`);
        continue;
      }
      categories.set(category, parseCategoryValue(value, `categories.${category}`, problems));
    }
  }

  const rules = new Map<string, ToolRule>();
  if (manifest.tools !== undefined && !isObject(manifest.tools)) {
    problems.push('"tools" must be an object');
  } else if (isObject(manifest.tools)) {
    for (const [name, value] of Object.entries(manifest.tools)) {
      const tool = byName.get(name);
      if (!tool) {
        problems.push(`unknown tool "${name}".${suggest(name, byName.keys())}`);
        continue;
      }
      if (typeof value === 'boolean') {
        rules.set(name, { enabled: value });
        continue;
      }
      if (!isObject(value)) {
        problems.push(`tools.${name} must be true, false or an object`);
        continue;
      }
      const rule: ToolRule = {};
      for (const key of Object.keys(value)) {
        if (!RULE_KEYS.includes(key)) problems.push(`tools.${name}: unknown setting "${key}".${suggest(key, RULE_KEYS)}`);
      }
      if (value.enabled !== undefined) {
        if (typeof value.enabled === 'boolean') rule.enabled = value.enabled;
        else problems.push(`tools.${name}.enabled must be true or false`);
      }
      for (const kind of ['allowedValues', 'forcedValues'] as const) {
        const entries = value[kind];
        if (entries === undefined) continue;
        if (!isObject(entries)) {
          problems.push(`tools.${name}.${kind} must be an object`);
          continue;
        }
        for (const [path, entry] of Object.entries(entries)) {
          const pathProblem = argumentPathProblem(tool, path);
          if (pathProblem) {
            problems.push(`tools.${name}.${kind}: ${pathProblem}`);
            continue;
          }
          if (kind === 'allowedValues') {
            if (!Array.isArray(entry) || entry.length === 0 || !entry.every(isPrimitive)) {
              problems.push(`tools.${name}.allowedValues.${path} must be a non-empty list of strings, numbers or booleans`);
              continue;
            }
            (rule.allowedValues ??= {})[path] = entry;
          } else {
            if (!isPrimitive(entry)) {
              problems.push(`tools.${name}.forcedValues.${path} must be a string, number or boolean`);
              continue;
            }
            (rule.forcedValues ??= {})[path] = entry;
          }
        }
      }
      rules.set(name, rule);
    }
  }

  if (problems.length) throw new ManifestError(problems);

  const tools = new Map<string, ResolvedTool>();
  const accessInUse = new Set<Access>();
  for (const tool of catalog) {
    const rule = rules.get(tool.name);
    const listed = categories.has(tool.category);
    const categoryAccess = categories.get(tool.category) ?? categories.get('*') ?? [];
    const categoryLabel = listed ? `categories.${tool.category}` : categories.has('*') ? 'categories.*' : undefined;

    let enabled: boolean;
    let reason: string;
    if (rule?.enabled !== undefined) {
      enabled = rule.enabled;
      reason = `tools.${tool.name} is ${rule.enabled}`;
    } else if (categoryAccess.includes(tool.access)) {
      enabled = true;
      reason = `${categoryLabel} allows "${tool.access}"`;
    } else {
      enabled = false;
      reason = categoryLabel
        ? `${categoryLabel} does not allow "${tool.access}"`
        : `category "${tool.category}" is not listed`;
    }
    if (enabled && readOnly && tool.access !== 'read') {
      enabled = false;
      reason = `READ_ONLY is on (would otherwise be allowed: ${reason})`;
    }

    const forcedValues = { ...rule?.forcedValues };
    if (!exposeSecure && tool.params.some((param) => param.name === SECURE_VALUES_PARAM)) {
      forcedValues[SECURE_VALUES_PARAM] = false;
    }
    if (enabled) accessInUse.add(tool.access);
    tools.set(tool.name, { tool, enabled, reason, allowedValues: { ...rule?.allowedValues }, forcedValues });
  }

  return { tools, readOnly, accessInUse: ACCESS_CLASSES.filter((access) => accessInUse.has(access)) };
}

// --- call-time argument rules ---------------------------------------------

function readPath(args: Record<string, unknown>, path: string): unknown {
  let current: unknown = args;
  for (const segment of path.split('.')) {
    if (!isObject(current) || FORBIDDEN_SEGMENTS.has(segment) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function writePath(args: Record<string, unknown>, path: string, value: Primitive): void {
  const segments = path.split('.');
  let current = args;
  for (const segment of segments.slice(0, -1)) {
    if (!isObject(current[segment])) current[segment] = {};
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]!] = value;
}

/**
 * A rule on a body field is only worth something if the rest of the body cannot
 * carry a look-alike ("runas" next to a pinned "runAs") or a field nobody
 * reviewed. So wherever a rule reaches into the body, only the fields NinjaOne's
 * API description names are accepted there.
 */
function unexpectedBodyField(tool: CatalogTool, args: Record<string, unknown>, path: string): string | undefined {
  let fields = bodyFields(tool);
  let current: unknown = args.body;
  let walked = 'body';
  for (const segment of path.split('.').slice(1)) {
    if (current === undefined || current === null || !fields) return undefined;
    if (!isObject(current)) return `${walked} must be an object.`;
    const extra = Object.keys(current).filter((key) => !Object.hasOwn(fields!, key));
    if (extra.length) {
      return `This server limits ${tool.name}, so ${walked} may only contain: ${Object.keys(fields).join(', ')}. Not allowed: ${extra.join(', ')}.`;
    }
    current = current[segment];
    fields = fieldsOf(fields[segment]);
    walked += `.${segment}`;
  }
  return undefined;
}

/**
 * Applies a tool's forcedValues and checks its allowedValues.
 * Returns the arguments to use, or a message explaining why the call is refused.
 */
export function applyArgumentRules(
  resolved: ResolvedTool,
  input: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const args = structuredClone(input);
  for (const [path, value] of Object.entries(resolved.forcedValues)) writePath(args, path, value);
  for (const path of [...Object.keys(resolved.forcedValues), ...Object.keys(resolved.allowedValues)]) {
    if (!path.startsWith('body.')) continue;
    const message = unexpectedBodyField(resolved.tool, args, path);
    if (message) return { ok: false, message };
  }
  for (const [path, allowed] of Object.entries(resolved.allowedValues)) {
    const actual = readPath(args, path);
    // Compared as text so that 42 and "42" are the same value; never loosely.
    if (!isPrimitive(actual) || !allowed.some((value) => String(value) === String(actual))) {
      return {
        ok: false,
        message:
          `This server only allows ${resolved.tool.name} with ${path} set to one of: ` +
          `${allowed.map((value) => JSON.stringify(value)).join(', ')}. Received: ${JSON.stringify(actual) ?? 'nothing'}.`,
      };
    }
  }
  return { ok: true, args };
}

/** True when a connection granted `granted` access classes may use this tool. */
export function isCallable(resolved: ResolvedTool, granted: readonly Access[]): boolean {
  return resolved.enabled && granted.includes(resolved.tool.access);
}
