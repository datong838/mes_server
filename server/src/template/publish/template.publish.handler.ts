import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export type TemplateStatus = 'draft' | 'published' | 'archived';

export interface TemplateRecord {
  templateId: string;
  tenantId: string;
  name: string;
  version: number;
  status: TemplateStatus;
  publishedAt: string | null;
  publishedBy: string | null;
  contentHash: string | null;
  updatedAt: string;
}

export interface PublishTemplateRequest {
  templateId: string;
  tenantId: string;
  operatorId: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}

export interface PublishTemplateResponse {
  templateId: string;
  tenantId: string;
  version: number;
  status: TemplateStatus;
  publishedAt: string;
  publishedBy: string;
  contentHash: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TEMPLATE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface TemplateRepo {
  findById(tenantId: string, templateId: string): Promise<TemplateRecord | null>;
  save(record: TemplateRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<PublishTemplateResponse | null>;
  put(key: string, value: PublishTemplateResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: TemplateRepo;
  idempotency: IdempotencyStore;
  clock: Clock;
}

const TEMPLATE_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const TENANT_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9_.@-]{2,128}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

export function validatePublishRequest(input: unknown): HandlerResult<PublishTemplateRequest> {
  if (!isPlainObject(input)) {
    return invalid('request body must be an object');
  }
  const { templateId, tenantId, operatorId, expectedVersion, idempotencyKey } = input;

  if (typeof templateId !== 'string' || !TEMPLATE_ID_RE.test(templateId)) {
    return invalid('templateId is invalid', { field: 'templateId' });
  }
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    return invalid('tenantId is invalid', { field: 'tenantId' });
  }
  if (typeof operatorId !== 'string' || !OPERATOR_ID_RE.test(operatorId)) {
    return invalid('operatorId is invalid', { field: 'operatorId' });
  }
  if (expectedVersion !== undefined) {
    if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
      return invalid('expectedVersion must be a positive integer', { field: 'expectedVersion' });
    }
  }
  if (idempotencyKey !== undefined) {
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      return invalid('idempotencyKey is invalid', { field: 'idempotencyKey' });
    }
  }

  const req: PublishTemplateRequest = { templateId, tenantId, operatorId };
  if (expectedVersion !== undefined) req.expectedVersion = expectedVersion;
  if (idempotencyKey !== undefined) req.idempotencyKey = idempotencyKey;
  return { ok: true, value: req };
}

function computeContentHash(record: TemplateRecord): string {
  const payload = JSON.stringify({
    templateId: record.templateId,
    tenantId: record.tenantId,
    name: record.name,
    version: record.version,
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function idempotencyScope(req: PublishTemplateRequest): string {
  return `template.publish:${req.tenantId}:${req.templateId}:${req.idempotencyKey ?? 'none'}`;
}

export async function publishTemplate(
  deps: HandlerDeps,
  rawInput: unknown,
): Promise<HandlerResult<PublishTemplateResponse>> {
  const validated = validatePublishRequest(rawInput);
  if (!validated.ok) return validated;
  const req = validated.value;

  const scope = req.idempotencyKey ? idempotencyScope(req) : null;
  if (scope) {
    const cached = await deps.idempotency.get(scope);
    if (cached) {
      if (cached.templateId !== req.templateId || cached.tenantId !== req.tenantId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key reused with different target',
          },
        };
      }
      return { ok: true, value: { ...cached, idempotentReplay: true } };
    }
  }

  const record = await deps.repo.findById(req.tenantId, req.templateId);
  if (!record) {
    return {
      ok: false,
      error: { code: 'TEMPLATE_NOT_FOUND', message: 'template not found', details: { templateId: req.templateId } },
    };
  }

  if (req.expectedVersion !== undefined && record.version !== req.expectedVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'template version mismatch',
        details: { expected: req.expectedVersion, actual: record.version },
      },
    };
  }

  if (record.status === 'archived') {
    return {
      ok: false,
      error: { code: 'INVALID_STATE', message: 'archived template cannot be published', details: { status: record.status } },
    };
  }

  const now = deps.clock.now().toISOString();
  const nextVersion = record.status === 'published' ? record.version : record.version + 1;
  const updated: TemplateRecord = {
    ...record,
    version: nextVersion,
    status: 'published',
    publishedAt: now,
    publishedBy: req.operatorId,
    contentHash: computeContentHash({ ...record, version: nextVersion }),
    updatedAt: now,
  };

  await deps.repo.save(updated);

  const response: PublishTemplateResponse = {
    templateId: updated.templateId,
    tenantId: updated.tenantId,
    version: updated.version,
    status: updated.status,
    publishedAt: now,
    publishedBy: req.operatorId,
    contentHash: updated.contentHash ?? computeContentHash(updated),
    idempotentReplay: false,
  };

  if (scope) {
    await deps.idempotency.put(scope, response);
  }

  return { ok: true, value: response };
}

export interface ContractSchemaRef {
  apiId: string;
  requestSchemaPath: string;
  responseSchemaPath: string;
}

export async function loadContractSchemaRef(apiId: string): Promise<ContractSchemaRef> {
  const here = dirname(fileURLToPath(import.meta.url));
  const indexPath = resolve(here, '../../../../contracts/schemas/INDEX.json');
  const raw = await readFile(indexPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error('contracts INDEX.json is not an object');
  }
  const entry = parsed[apiId];
  if (typeof entry === 'string') {
    return { apiId, requestSchemaPath: entry, responseSchemaPath: entry };
  }
  if (isPlainObject(entry)) {
    const req = entry['request'];
    const resp = entry['response'];
    if (typeof req === 'string' && typeof resp === 'string') {
      return { apiId, requestSchemaPath: req, responseSchemaPath: resp };
    }
  }
  throw new Error(`contract schema entry missing for api ${apiId}`);
}
