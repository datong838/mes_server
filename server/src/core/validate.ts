import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type SchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
export type SchemaKind = 'request' | 'response';

export interface JsonSchema {
  $schema?: string;
  $id?: string;
  title?: string;
  description?: string;
  type?: SchemaType | SchemaType[];
  const?: JsonValue;
  enum?: JsonValue[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
  [keyword: string]: unknown;
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

export class ValidationError extends Error {
  readonly code: string;
  readonly issues: ValidationIssue[];

  constructor(code: string, message: string, issues: ValidationIssue[] = []) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.issues = issues;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesType(type: SchemaType, value: unknown): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
  }
  return false;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key]));
  }
  return false;
}

function childPath(base: string, key: string): string {
  return base === '$' ? `$.${key}` : `${base}.${key}`;
}

function addIssue(issues: ValidationIssue[], path: string, code: string, message: string): void {
  issues.push({ path, code, message });
}

const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

function isValidDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validateNode(schema: JsonSchema, value: unknown, path: string, issues: ValidationIssue[]): void {
  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    addIssue(issues, path, 'CONST_MISMATCH', 'value does not match const');
  }

  if (schema.enum !== undefined && !schema.enum.some((candidate) => deepEqual(candidate, value))) {
    addIssue(issues, path, 'ENUM_MISMATCH', 'value is not one of the allowed enum values');
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(type, value))) {
      addIssue(issues, path, 'TYPE_MISMATCH', `value must be of type ${types.join(' or ')}`);
      return;
    }
  }

  if (isPlainObject(value)) {
    const record = value;
    const properties = schema.properties ?? {};
    if (schema.required !== undefined) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) {
          addIssue(issues, childPath(path, key), 'REQUIRED_PROPERTY_MISSING', `required property ${key} is missing`);
        }
      }
    }
    for (const key of Object.keys(properties)) {
      const propertySchema = properties[key];
      if (propertySchema !== undefined && Object.prototype.hasOwnProperty.call(record, key)) {
        validateNode(propertySchema, record[key], childPath(path, key), issues);
      }
    }
    const additional = schema.additionalProperties;
    if (additional === false) {
      for (const key of Object.keys(record)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          addIssue(issues, childPath(path, key), 'ADDITIONAL_PROPERTY_NOT_ALLOWED', `additional property ${key} is not allowed`);
        }
      }
    } else if (additional !== undefined && additional !== true) {
      for (const key of Object.keys(record)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          validateNode(additional, record[key], childPath(path, key), issues);
        }
      }
    }
  } else if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      addIssue(issues, path, 'ARRAY_MIN_ITEMS', `array must contain at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      addIssue(issues, path, 'ARRAY_MAX_ITEMS', `array must contain at most ${schema.maxItems} item(s)`);
    }
    const items = schema.items;
    if (items !== undefined) {
      value.forEach((item, index) => validateNode(items, item, `${path}[${index}]`, issues));
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      addIssue(issues, path, 'STRING_MIN_LENGTH', `string must have at least ${schema.minLength} character(s)`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      addIssue(issues, path, 'STRING_MAX_LENGTH', `string must have at most ${schema.maxLength} character(s)`);
    }
    if (schema.format === 'date' && !isValidDateString(value)) {
      addIssue(issues, path, 'FORMAT_DATE', 'value must be a valid date (YYYY-MM-DD)');
    }
    if (schema.format === 'uuid' && !UUID_RE.test(value)) {
      addIssue(issues, path, 'FORMAT_UUID', 'value must be a valid UUID');
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      addIssue(issues, path, 'NUMBER_MINIMUM', `number must be greater than or equal to ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      addIssue(issues, path, 'NUMBER_MAXIMUM', `number must be less than or equal to ${schema.maximum}`);
    }
  }
}

export function validateAgainstSchema(schema: JsonSchema, value: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  validateNode(schema, value, '$', issues);
  return { valid: issues.length === 0, issues };
}

export function assertValid(schema: JsonSchema, value: unknown): asserts value is JsonValue {
  const result = validateAgainstSchema(schema, value);
  if (!result.valid) {
    throw new ValidationError('VALIDATION_FAILED', 'request validation failed', result.issues);
  }
}

export interface LoadSchemaOptions {
  rootDir?: string;
  cwd?: string;
}

export function loadSchema(apiId: string, kind: SchemaKind, options: LoadSchemaOptions = {}): JsonSchema {
  if (apiId.trim().length === 0) {
    throw new ValidationError('SCHEMA_INVALID_API_ID', 'apiId must be non-empty');
  }
  const fileName = `${apiId}.${kind}.schema.json`;
  const cwd = options.cwd ?? process.cwd();
  const roots: string[] = [];
  if (options.rootDir !== undefined) roots.push(resolve(options.rootDir));
  const envRoot = process.env.MES_SCHEMA_ROOT;
  if (envRoot !== undefined && envRoot.length > 0) roots.push(resolve(envRoot));
  let cursor = cwd;
  for (let depth = 0; depth < 8; depth += 1) {
    roots.push(join(cursor, 'cloud/contracts/schemas'));
    roots.push(join(cursor, 'contracts/schemas'));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const seen = new Set<string>();
  for (const root of roots) {
    const filePath = join(root, fileName);
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    if (!existsSync(filePath)) continue;
    const text = readFileSync(filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ValidationError('SCHEMA_INVALID_JSON', `schema ${fileName} is not valid JSON`);
    }
    if (!isPlainObject(parsed)) {
      throw new ValidationError('SCHEMA_INVALID_ROOT', `schema ${fileName} must be an object`);
    }
    return parsed as JsonSchema;
  }
  throw new ValidationError('SCHEMA_NOT_FOUND', `schema ${fileName} was not found`);
}

export function validateRequest(apiId: string, value: unknown, options: LoadSchemaOptions = {}): ValidationResult {
  return validateAgainstSchema(loadSchema(apiId, 'request', options), value);
}
