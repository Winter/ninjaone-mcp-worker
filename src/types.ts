/** Risk class of a tool. Every tool has exactly one. */
export type Access = 'read' | 'write' | 'delete' | 'execute' | 'admin';

export const ACCESS_CLASSES: readonly Access[] = ['read', 'write', 'delete', 'execute', 'admin'];

export const ACCESS_DESCRIPTIONS: Record<Access, string> = {
  read: 'Look things up. Changes nothing in NinjaOne.',
  write: 'Create and update records (tickets, organizations, documents, custom fields, ...).',
  delete: 'Delete, decommission or remove records.',
  execute: 'Act on endpoints: run scripts, reboot, install patches, control Windows services, add policy conditions that run scripts.',
  admin: 'Accounts and access: technicians, end users, roles, device approval, installers, webhooks.',
};

export type JsonSchema = { [key: string]: any };

export interface CatalogParam {
  name: string;
  in: 'path' | 'query';
  required: boolean;
  schema: JsonSchema;
}

export interface MultipartField {
  name: string;
  /** file/files are uploads; json is a JSON-encoded part; text is a plain form field. */
  kind: 'file' | 'files' | 'json' | 'text';
  required: boolean;
  schema?: JsonSchema;
}

export type CatalogBody =
  | { kind: 'json'; required: boolean; schema: JsonSchema }
  | { kind: 'multipart'; required: boolean; fields: MultipartField[] };

export interface CatalogTool {
  /** MCP tool name, and the key used in permissions.json. */
  name: string;
  /** operationId in NinjaOne's OpenAPI document. */
  operationId: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  category: string;
  access: Access;
  title: string;
  description: string;
  params: CatalogParam[];
  body?: CatalogBody;
  response: 'json' | 'binary';
  deprecated?: boolean;
  /** Extra words ninjaone_find_tools matches on. Search only; no effect on permissions. */
  keywords?: string[];
}

export interface Catalog {
  meta: { source: string; specVersion: string; specSha256: string; toolCount: number };
  tools: CatalogTool[];
}
