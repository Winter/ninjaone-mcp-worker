/**
 * Validates permissions.json and shows what it allows.
 *
 *   npm run check          # summary; exits 1 if the manifest is invalid
 *   npm run permissions    # every tool, on or off, and why
 *
 * Runs before every deploy (see "build" in wrangler.jsonc), so a manifest
 * with a typo never reaches production.
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ManifestError, resolvePermissions, type Permissions } from '../src/permissions.ts';
import { ACCESS_CLASSES, type Catalog } from '../src/types.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(resolve(ROOT, path), 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    console.error(`${path} is not valid JSON: ${(error as Error).message}`);
    process.exit(1);
  }
}

const catalog = (await readJson('src/generated/catalog.json')) as Catalog;
const manifest = await readJson('permissions.json');

let permissions: Permissions;
try {
  permissions = resolvePermissions(manifest, catalog.tools);
} catch (error) {
  if (!(error instanceof ManifestError)) throw error;
  console.error(error.message);
  process.exit(1);
  throw error;
}

const resolved = [...permissions.tools.values()];
const enabled = resolved.filter((entry) => entry.enabled);

if (process.argv.includes('--list')) {
  let category = '';
  for (const entry of resolved) {
    if (entry.tool.category !== category) {
      category = entry.tool.category;
      console.log(`\n${category}`);
    }
    const limits = [
      ...Object.entries(entry.allowedValues).map(([path, values]) => `${path} in ${JSON.stringify(values)}`),
      ...Object.entries(entry.forcedValues).map(([path, value]) => `${path} = ${JSON.stringify(value)}`),
    ];
    console.log(
      `  ${entry.enabled ? 'ON ' : 'off'}  ${entry.tool.access.padEnd(7)} ${entry.tool.name.padEnd(50)} ${entry.reason}` +
        (entry.enabled && limits.length ? `  [${limits.join('; ')}]` : ''),
    );
  }
  console.log('');
}

console.log(`permissions.json is valid: ${enabled.length} of ${resolved.length} tools enabled.`);
for (const access of ACCESS_CLASSES) {
  const total = enabled.filter((entry) => entry.tool.access === access).length;
  if (total) console.log(`  ${access.padEnd(7)} ${total}`);
}
const risky = enabled.filter((entry) => entry.tool.access === 'execute' || entry.tool.access === 'admin');
if (risky.length) {
  console.log(`\nHigh-impact tools enabled: ${risky.map((entry) => entry.tool.name).join(', ')}`);
}
