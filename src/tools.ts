/** Turns catalogue entries into MCP tool definitions. */
import { catalog } from './catalog.ts';
import type { CatalogTool, JsonSchema } from './types.ts';

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, JsonSchema>; required?: string[]; additionalProperties: false };
  annotations: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

const FILE_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'A file to upload. Give "text" for plain text or "base64" for anything else.',
  properties: {
    filename: { type: 'string' },
    contentType: { type: 'string', description: 'MIME type, e.g. text/csv. Defaults to application/octet-stream.' },
    text: { type: 'string' },
    base64: { type: 'string' },
  },
  required: ['filename'],
};

const ACCESS_NOTES: Record<CatalogTool['access'], string> = {
  read: '',
  write: ' Changes data in NinjaOne.',
  delete: ' Destructive: removes data in NinjaOne and may not be reversible.',
  execute: ' Acts on a real endpoint: confirm the target and intent with the user first.',
  admin: ' Changes accounts, access or integrations: confirm with the user first.',
};

function bodySchema(tool: CatalogTool): JsonSchema | undefined {
  if (!tool.body) return undefined;
  if (tool.body.kind === 'json') return { description: 'Request body.', ...tool.body.schema };
  const properties: Record<string, JsonSchema> = {};
  for (const field of tool.body.fields) {
    if (field.kind === 'file') properties[field.name] = FILE_SCHEMA;
    else if (field.kind === 'files') properties[field.name] = { type: 'array', items: FILE_SCHEMA };
    else properties[field.name] = field.schema ?? {};
  }
  const required = tool.body.fields.filter((field) => field.required).map((field) => field.name);
  return { type: 'object', description: 'Form fields.', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

function define(tool: CatalogTool): ToolDefinition {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const param of tool.params) {
    properties[param.name] = param.schema;
    if (param.required) required.push(param.name);
  }
  const body = bodySchema(tool);
  if (body) {
    properties.body = body;
    if (tool.body!.required) required.push('body');
  }
  return {
    name: tool.name,
    title: tool.title,
    description: `${tool.description}${tool.description.endsWith('.') ? '' : '.'}${ACCESS_NOTES[tool.access]}${tool.deprecated ? ' Deprecated by NinjaOne.' : ''} [${tool.access}: ${tool.method} ${tool.path}]`,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: {
      title: tool.title,
      readOnlyHint: tool.access === 'read',
      destructiveHint: tool.access === 'delete' || tool.access === 'execute' || tool.access === 'admin',
      idempotentHint: tool.method === 'GET' || tool.method === 'PUT' || tool.method === 'DELETE',
      openWorldHint: true,
    },
  };
}

/** Definitions are built once per isolate; the catalogue never changes at runtime. */
export const toolDefinitions: ReadonlyMap<string, ToolDefinition> = new Map(catalog.tools.map((tool) => [tool.name, define(tool)]));
