/**
 * Z1-object-model — kernel object model types, validation and factories.
 *
 * Domain: kernel / module K-OBJ.
 * Pure TypeScript (strict) with no runtime dependencies so it can be shared
 * between handlers, services and repos.
 */

import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

export const ObjectErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_ID: 'INVALID_ID',
  INVALID_STATUS: 'INVALID_STATUS',
  INVALID_VERSION: 'INVALID_VERSION',
  DUPLICATE: 'DUPLICATE',
  NOT_FOUND: 'NOT_FOUND',
} as const;

export type ObjectErrorCode = (typeof ObjectErrorCode)[keyof typeof ObjectErrorCode];

export class ObjectModelError extends Error {
  public readonly code: ObjectErrorCode;
  public readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ObjectErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ObjectModelError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

export const OBJECT_STATUSES = ['active', 'archived', 'deleted'] as const;
export type ObjectStatus = (typeof OBJECT_STATUSES)[number];

export function isObjectStatus(value: unknown): value is ObjectStatus {
  return typeof value === 'string' && (OBJECT_STATUSES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Core entities
// ---------------------------------------------------------------------------

export interface ObjectType {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly displayName: string;
  readonly description: string | null;
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KernelObject {
  readonly id: string;
  readonly tenantId: string;
  readonly objectTypeId: string;
  readonly externalKey: string | null;
  readonly status: ObjectStatus;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ObjectLink {
  readonly id: string;
  readonly tenantId: string;
  readonly fromObjectId: string;
  readonly toObjectId: string;
  readonly relation: string;
  readonly createdAt: string;
}

export interface ObjectEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly objectId: string;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

// ---------------------------------------------------------------------------
// Input DTOs
// ---------------------------------------------------------------------------

export interface CreateObjectTypeInput {
  readonly tenantId: string;
  readonly name: string;
  readonly displayName: string;
  readonly description?: string | null;
  readonly schemaVersion?: number;
}

export interface CreateObjectInput {
  readonly tenantId: string;
  readonly objectTypeId: string;
  readonly externalKey?: string | null;
  readonly status?: ObjectStatus;
  readonly attributes?: Record<string, unknown>;
}

export interface CreateObjectLinkInput {
  readonly tenantId: string;
  readonly fromObjectId: string;
  readonly toObjectId: string;
  readonly relation: string;
}

export interface CreateObjectEventInput {
  readonly tenantId: string;
  readonly objectId: string;
  readonly eventType: string;
  readonly payload?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Dependency injection
// ---------------------------------------------------------------------------

export interface ObjectModelDeps {
  /** Clock returning an ISO-8601 timestamp. Defaults to `new Date().toISOString`. */
  readonly now?: () => string;
  /** Id generator. Defaults to `randomUUID`. */
  readonly newId?: () => string;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function requireUuid(value: unknown, field: string): string {
  if (!isUuid(value)) {
    throw new ObjectModelError(ObjectErrorCode.INVALID_ID, `${field} must be a UUID`, { field });
  }
  return value;
}

function requireNonBlank(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ObjectModelError(ObjectErrorCode.INVALID_INPUT, `${field} must be a non-blank string`, {
      field,
    });
  }
  return value.trim();
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ObjectModelError(ObjectErrorCode.INVALID_VERSION, `${field} must be a positive integer`, {
      field,
    });
  }
  return value;
}

function requirePlainObject(value: unknown, field: string): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ObjectModelError(ObjectErrorCode.INVALID_INPUT, `${field} must be a plain object`, {
      field,
    });
  }
  return value as Record<string, unknown>;
}

function optionalNullableString(value: unknown, field: string): string | null {
  if (value == null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ObjectModelError(ObjectErrorCode.INVALID_INPUT, `${field} must be a string or null`, {
      field,
    });
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

export function createObjectType(input: CreateObjectTypeInput, deps: ObjectModelDeps = {}): ObjectType {
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? randomUUID;

  const tenantId = requireUuid(input.tenantId, 'tenantId');
  const name = requireNonBlank(input.name, 'name');
  const displayName = requireNonBlank(input.displayName, 'displayName');
  const description = optionalNullableString(input.description, 'description');
  const schemaVersion =
    input.schemaVersion == null ? 1 : requirePositiveInt(input.schemaVersion, 'schemaVersion');
  const timestamp = now();

  return {
    id: newId(),
    tenantId,
    name,
    displayName,
    description,
    schemaVersion,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function createObject(input: CreateObjectInput, deps: ObjectModelDeps = {}): KernelObject {
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? randomUUID;

  const tenantId = requireUuid(input.tenantId, 'tenantId');
  const objectTypeId = requireUuid(input.objectTypeId, 'objectTypeId');
  const externalKey = optionalNullableString(input.externalKey, 'externalKey');

  let status: ObjectStatus = 'active';
  if (input.status != null) {
    if (!isObjectStatus(input.status)) {
      throw new ObjectModelError(ObjectErrorCode.INVALID_STATUS, 'status is not allowed', {
        field: 'status',
        allowed: OBJECT_STATUSES,
      });
    }
    status = input.status;
  }

  const attributes =
    input.attributes == null ? {} : requirePlainObject(input.attributes, 'attributes');
  const timestamp = now();

  return {
    id: newId(),
    tenantId,
    objectTypeId,
    externalKey,
    status,
    attributes: { ...attributes },
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function createObjectLink(input: CreateObjectLinkInput, deps: ObjectModelDeps = {}): ObjectLink {
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? randomUUID;

  const tenantId = requireUuid(input.tenantId, 'tenantId');
  const fromObjectId = requireUuid(input.fromObjectId, 'fromObjectId');
  const toObjectId = requireUuid(input.toObjectId, 'toObjectId');
  const relation = requireNonBlank(input.relation, 'relation');

  if (fromObjectId === toObjectId) {
    throw new ObjectModelError(ObjectErrorCode.INVALID_INPUT, 'object cannot link to itself', {
      field: 'toObjectId',
    });
  }

  return {
    id: newId(),
    tenantId,
    fromObjectId,
    toObjectId,
    relation,
    createdAt: now(),
  };
}

export function createObjectEvent(
  input: CreateObjectEventInput,
  deps: ObjectModelDeps = {},
): ObjectEvent {
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? randomUUID;

  const tenantId = requireUuid(input.tenantId, 'tenantId');
  const objectId = requireUuid(input.objectId, 'objectId');
  const eventType = requireNonBlank(input.eventType, 'eventType');
  const payload = input.payload == null ? {} : requirePlainObject(input.payload, 'payload');

  return {
    id: newId(),
    tenantId,
    objectId,
    eventType,
    payload: { ...payload },
    occurredAt: now(),
  };
}

// ---------------------------------------------------------------------------
// Mutation helpers
// ---------------------------------------------------------------------------

export function bumpObjectVersion(
  object: KernelObject,
  patch: { attributes?: Record<string, unknown>; status?: ObjectStatus } = {},
  deps: ObjectModelDeps = {},
): KernelObject {
  const now = deps.now ?? (() => new Date().toISOString());

  let status: ObjectStatus = object.status;
  if (patch.status != null) {
    if (!isObjectStatus(patch.status)) {
      throw new ObjectModelError(ObjectErrorCode.INVALID_STATUS, 'status is not allowed', {
        field: 'status',
        allowed: OBJECT_STATUSES,
      });
    }
    status = patch.status;
  }

  const attributes =
    patch.attributes == null
      ? object.attributes
      : { ...object.attributes, ...requirePlainObject(patch.attributes, 'attributes') };

  return {
    ...object,
    status,
    attributes,
    version: object.version + 1,
    updatedAt: now(),
  };
}

// ---------------------------------------------------------------------------
// Idempotency key helper (used by handlers to reject duplicate submissions)
// ---------------------------------------------------------------------------

export function objectIdempotencyKey(tenantId: string, externalKey: string | null): string {
  const tenant = requireUuid(tenantId, 'tenantId');
  const key = externalKey == null ? '' : externalKey.trim();
  return `${tenant}:${key}`;
}
