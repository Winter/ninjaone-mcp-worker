import { describe, expect, it } from 'vitest';
import { catalog } from '../src/catalog.ts';
import defaultManifest from '../permissions.json' with { type: 'json' };
import { applyArgumentRules, isCallable, ManifestError, resolvePermissions } from '../src/permissions.ts';
import { ACCESS_CLASSES } from '../src/types.ts';

const tools = catalog.tools;
const resolve = (manifest: unknown, readOnly = false) => resolvePermissions(manifest, tools, { readOnly });
const enabledNames = (manifest: unknown, readOnly = false) =>
  [...resolve(manifest, readOnly).tools.values()].filter((entry) => entry.enabled).map((entry) => entry.tool.name);
const problemsOf = (manifest: unknown): string[] => {
  try {
    resolve(manifest);
  } catch (error) {
    if (error instanceof ManifestError) return error.problems;
    throw error;
  }
  throw new Error('expected the manifest to be rejected');
};

describe('catalogue', () => {
  it('gives every tool a unique, valid name, a category and an access class', () => {
    expect(tools.length).toBe(catalog.meta.toolCount);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]{2,62}$/);
      expect(ACCESS_CLASSES).toContain(tool.access);
      expect(tool.category).toBeTruthy();
    }
  });

  it('never classes a state-changing HTTP method as read, except the one POST that only reads', () => {
    const readsWithBodyVerb = tools.filter((tool) => tool.access === 'read' && tool.method !== 'GET').map((tool) => tool.name);
    expect(readsWithBodyVerb).toEqual(['get_ticket_board_tickets']);
  });

  it('keeps the dangerous operations out of read and write', () => {
    const access = (name: string) => tools.find((tool) => tool.name === name)?.access;
    expect(access('run_device_script')).toBe('execute');
    expect(access('reboot_device')).toBe('execute');
    expect(access('apply_device_os_patches')).toBe('execute');
    expect(access('decommission_device')).toBe('delete');
    expect(access('create_technician')).toBe('admin');
    expect(access('configure_webhook')).toBe('admin');
    expect(access('generate_installer')).toBe('admin');
    expect(access('get_location_installer')).toBe('admin');
    expect(access('approve_or_reject_devices')).toBe('admin');
  });
});

describe('shipped permissions.json', () => {
  it('is valid and enables only read tools', () => {
    const permissions = resolve(defaultManifest);
    expect(permissions.accessInUse).toEqual(['read']);
    expect(permissions.tools.get('get_devices')?.enabled).toBe(true);
    expect(permissions.tools.get('run_device_script')?.enabled).toBe(false);
    expect(permissions.tools.get('get_device_custom_fields')?.enabled).toBe(false);
    expect(permissions.tools.get('get_device_geolocation_history')?.enabled).toBe(false);
  });
});

describe('resolvePermissions', () => {
  it('denies everything when no category is listed', () => {
    expect(enabledNames({ version: 1, categories: {} })).toEqual([]);
  });

  it('enables exactly the listed access classes of a category', () => {
    const names = enabledNames({ version: 1, categories: { scripting: ['read'] } });
    expect(names.sort()).toEqual(['get_automation_scripts', 'get_device_scripting_options']);
    expect(enabledNames({ version: 1, categories: { scripting: 'all' } })).toContain('run_device_script');
    expect(enabledNames({ version: 1, categories: { scripting: 'none' } })).toEqual([]);
  });

  it('uses "*" only for categories that are not listed', () => {
    const permissions = resolve({ version: 1, categories: { '*': ['read'], users: 'none' } });
    expect(permissions.tools.get('get_devices')?.enabled).toBe(true);
    expect(permissions.tools.get('get_technicians')?.enabled).toBe(false);
    expect(permissions.tools.get('update_device')?.enabled).toBe(false);
  });

  it('lets a tool rule override its category in both directions', () => {
    const permissions = resolve({
      version: 1,
      categories: { devices: ['read'] },
      tools: { reboot_device: true, get_device_software: false },
    });
    expect(permissions.tools.get('reboot_device')?.enabled).toBe(true);
    expect(permissions.tools.get('get_device_software')?.enabled).toBe(false);
    expect(permissions.tools.get('get_device')?.enabled).toBe(true);
    expect(permissions.tools.get('decommission_device')?.enabled).toBe(false);
  });

  it('does not enable a tool just because it has argument rules', () => {
    const manifest = { version: 1, categories: {}, tools: { run_device_script: { allowedValues: { 'body.id': [42] } } } };
    expect(resolve(manifest).tools.get('run_device_script')?.enabled).toBe(false);
  });

  it('READ_ONLY turns off everything that is not read, including explicit tool rules', () => {
    const manifest = { version: 1, categories: { '*': 'all' }, tools: { reboot_device: true } };
    const permissions = resolve(manifest, true);
    const enabled = [...permissions.tools.values()].filter((entry) => entry.enabled);
    expect(enabled.length).toBe(tools.filter((tool) => tool.access === 'read').length);
    expect(enabled.every((entry) => entry.tool.access === 'read')).toBe(true);
    expect(permissions.tools.get('reboot_device')?.reason).toMatch(/READ_ONLY/);
    expect(permissions.accessInUse).toEqual(['read']);
  });

  it('forces showSecureValues off unless the manifest opts in', () => {
    const base = { version: 1, categories: { 'custom-fields': ['read'] } };
    expect(resolve(base).tools.get('query_custom_fields')?.forcedValues).toEqual({ showSecureValues: false });
    expect(resolve({ ...base, exposeSecureFieldValues: true }).tools.get('query_custom_fields')?.forcedValues).toEqual({});
  });

  it.each([
    ['not an object', [], /JSON object/],
    ['wrong version', { version: 2, categories: {} }, /"version" must be 1/],
    ['missing categories', { version: 1 }, /"categories" is required/],
    ['unknown top-level key', { version: 1, categories: {}, catagories: {} }, /unknown setting "catagories".*Did you mean "categories"/],
    ['unknown category', { version: 1, categories: { device: ['read'] } }, /unknown category "device".*Did you mean "devices"/],
    ['unknown access class', { version: 1, categories: { devices: ['reed'] } }, /categories\.devices contains "reed"/],
    ['bad category value', { version: 1, categories: { devices: 'read' } }, /categories\.devices must be/],
    ['unknown tool', { version: 1, categories: {}, tools: { reboot_devices: true } }, /unknown tool "reboot_devices".*Did you mean "reboot_device"/],
    ['bad tool value', { version: 1, categories: {}, tools: { reboot_device: 'yes' } }, /tools\.reboot_device must be/],
    ['unknown rule key', { version: 1, categories: {}, tools: { reboot_device: { enable: true } } }, /unknown setting "enable"/],
    ['unknown argument', { version: 1, categories: {}, tools: { reboot_device: { allowedValues: { mod: ['NORMAL'] } } } }, /"mod" is not an argument/],
    ['body rule on a tool without a body', { version: 1, categories: {}, tools: { get_device: { forcedValues: { 'body.x': 1 } } } }, /"body\.x" is not an argument/],
    ['prototype path', { version: 1, categories: {}, tools: { run_device_script: { forcedValues: { 'body.__proto__': 1 } } } }, /not a valid argument name/],
    ['misspelt body field', { version: 1, categories: {}, tools: { run_device_script: { forcedValues: { 'body.runAz': 'system' } } } }, /no field "runAz".*Did you mean "runAs"/],
    ['body field below a plain value', { version: 1, categories: {}, tools: { run_device_script: { forcedValues: { 'body.runAs.deep': 1 } } } }, /no named fields under "body\.runAs"/],
    ['whole body', { version: 1, categories: {}, tools: { run_device_script: { forcedValues: { body: 1 } } } }, /name a field in it/],
    ['body field of a list body', { version: 1, categories: {}, tools: { create_node_roles: { forcedValues: { 'body.name': 'x' } } } }, /no named fields under "body"/],
    ['empty allowed list', { version: 1, categories: {}, tools: { reboot_device: { allowedValues: { mode: [] } } } }, /non-empty list/],
    ['non-primitive forced value', { version: 1, categories: {}, tools: { reboot_device: { forcedValues: { mode: {} } } } }, /must be a string, number or boolean/],
    ['bad secure flag', { version: 1, categories: {}, exposeSecureFieldValues: 'no' }, /"exposeSecureFieldValues" must be/],
  ])('rejects a manifest with %s', (_label, manifest, expected) => {
    expect(problemsOf(manifest).join('\n')).toMatch(expected);
  });

  it('reports every problem at once', () => {
    expect(problemsOf({ version: 1, categories: { nope: 'all' }, tools: { also_nope: true } })).toHaveLength(2);
  });
});

describe('applyArgumentRules', () => {
  const scripted = resolve({
    version: 1,
    categories: {},
    tools: { run_device_script: { enabled: true, allowedValues: { 'body.id': [42, 57] }, forcedValues: { 'body.type': 'SCRIPT' } } },
  }).tools.get('run_device_script')!;

  it('accepts an allowed value, as a number or as text', () => {
    expect(applyArgumentRules(scripted, { id: 9, body: { id: 42 } })).toMatchObject({ ok: true });
    expect(applyArgumentRules(scripted, { id: 9, body: { id: '57' } })).toMatchObject({ ok: true });
  });

  it('refuses other values, missing values and non-primitive values', () => {
    for (const body of [{ id: 43 }, {}, { id: [42] }, { id: { valueOf: 42 } }, { id: null }, { id: '42 ' }, { id: 420 }]) {
      const result = applyArgumentRules(scripted, { id: 9, body });
      expect(result.ok, JSON.stringify(body)).toBe(false);
    }
    expect(applyArgumentRules(scripted, { id: 9 }).ok).toBe(false);
    expect(applyArgumentRules(scripted, { id: 9, body: 'id=42' }).ok).toBe(false);
  });

  it('overwrites forced values and leaves the caller\'s object untouched', () => {
    const input = { id: 9, body: { id: 42, type: 'ACTION' } };
    const result = applyArgumentRules(scripted, input);
    expect(result).toEqual({ ok: true, args: { id: 9, body: { id: 42, type: 'SCRIPT' } } });
    expect(input.body.type).toBe('ACTION');
  });

  it('cannot be satisfied through the prototype chain', () => {
    const body = JSON.parse('{"__proto__": {"id": 42}}');
    expect(applyArgumentRules(scripted, { id: 9, body }).ok).toBe(false);
  });
});

describe('isCallable', () => {
  it('needs both the manifest and the connection to allow the access class', () => {
    const permissions = resolve({ version: 1, categories: { devices: ['read', 'execute'] } });
    const reboot = permissions.tools.get('reboot_device')!;
    expect(isCallable(reboot, ['read', 'execute'])).toBe(true);
    expect(isCallable(reboot, ['read'])).toBe(false);
    expect(isCallable(permissions.tools.get('update_device')!, [...ACCESS_CLASSES])).toBe(false);
  });
});
