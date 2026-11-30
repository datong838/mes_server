import { randomUUID } from 'node:crypto';

export type QualityCaseStatus = 'draft' | 'active' | 'archived';

export interface QualityCaseRegisterRequest {
  readonly caseCode: string;
  readonly title: string;
  readonly description?: string;
  readonly severity: 'low' | 'medium' | 'high' | 'critical';
  readonly status?: QualityCaseStatus;
  readonly ownerId: string;
  readonly tags?: readonly string[];
  readonly idempotencyKey: string;
}

export interface QualityCaseRecord {
  readonly id: string;
  readonly caseCode: string;
  readonly title: string;
  readonly description: string;
  readonly severity: 'low' | 'medium' | 'high' | 'critical';
  readonly status: QualityCaseStatus;
  readonly ownerId: string;
  readonly tags: readonly string[];
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface QualityCaseRegisterResponse {
  readonly ok: true;
  readonly data: QualityCaseRecord;
  readonly idempotentReplay: boolean;
}

export type QualityCaseErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_CASE_CODE'
  | 'IDEMPOTENCY_CONFLICT';

export interface QualityCaseErrorResponse {
  readonly ok: false;
  readonly error: {
    readonly code: QualityCaseErrorCode;
    readonly message: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
}

export type QualityCaseRegisterResult =
  | QualityCaseRegisterResponse
  | QualityCaseErrorResponse;

export interface QualityCaseRepo {
  findByIdempotencyKey(key: string): Promise<QualityCaseRecord | undefined>;
  findByCaseCode(caseCode: string): Promise<QualityCaseRecord | undefined>;
  insert(record: QualityCaseRecord): Promise<QualityCaseRecord>;
}

export class InMemoryQualityCaseRepo implements QualityCaseRepo {
  private readonly byIdempotencyKey = new Map<string, QualityCaseRecord>();
  private readonly byCaseCode = new Map<string, QualityCaseRecord>();

  async findByIdempotencyKey(key: string): Promise<QualityCaseRecord | undefined> {
    return this.byIdempotencyKey.get(key);
  }

  async findByCaseCode(caseCode: string): Promise<QualityCaseRecord | undefined> {
    return this.byCaseCode.get(caseCode);
  }

  async insert(record: QualityCaseRecord): Promise<QualityCaseRecord> {
    this.byIdempotencyKey.set(record.idempotencyKey, record);
    this.byCaseCode.set(record.caseCode, record);
    return record;
  }
}

const CASE_CODE_PATTERN = /^[A-Z][A-Z0-9_-]{2,63}$/;
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const STATUSES = new Set<QualityCaseStatus>(['draft', 'active', 'archived']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): QualityCaseErrorResponse {
  return {
    ok: false,
    error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) },
  };
}

export function validateRegisterRequest(
  input: unknown,
): { ok: true; value: QualityCaseRegisterRequest } | QualityCaseErrorResponse {
  if (typeof input !== 'object' || input === null) {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.caseCode)) {
    return invalid('caseCode is required', { field: 'caseCode' });
  }
  if (!CASE_CODE_PATTERN.test(raw.caseCode)) {
    return invalid('caseCode must match ^[A-Z][A-Z0-9_-]{2,63}$', { field: 'caseCode' });
  }
  if (!isNonEmptyString(raw.title)) {
    return invalid('title is required', { field: 'title' });
  }
  if (raw.title.trim().length > 200) {
    return invalid('title must be at most 200 chars', { field: 'title' });
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    return invalid('description must be a string', { field: 'description' });
  }
  if (typeof raw.severity !== 'string' || !SEVERITIES.has(raw.severity)) {
    return invalid('severity must be one of low|medium|high|critical', { field: 'severity' });
  }
  if (raw.status !== undefined && (typeof raw.status !== 'string' || !STATUSES.has(raw.status as QualityCaseStatus))) {
    return invalid('status must be one of draft|active|archived', { field: 'status' });
  }
  if (!isNonEmptyString(raw.ownerId)) {
    return invalid('ownerId is required', { field: 'ownerId' });
  }
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.some((t) => !isNonEmptyString(t))) {
      return invalid('tags must be an array of non-empty strings', { field: 'tags' });
    }
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return invalid('idempotencyKey is required', { field: 'idempotencyKey' });
  }

  return {
    ok: true,
    value: {
      caseCode: raw.caseCode,
      title: raw.title.trim(),
      description: typeof raw.description === 'string' ? raw.description : '',
      severity: raw.severity as QualityCaseRegisterRequest['severity'],
      status: (raw.status as QualityCaseStatus | undefined) ?? 'draft',
      ownerId: raw.ownerId,
      tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : [],
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

export interface QualityCaseRegisterDeps {
  readonly repo: QualityCaseRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export async function registerQualityCase(
  input: unknown,
  deps: QualityCaseRegisterDeps,
): Promise<QualityCaseRegisterResult> {
  const validated = validateRegisterRequest(input);
  if (!('ok' in validated) || validated.ok !== true) {
    return validated as QualityCaseErrorResponse;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const existingByKey = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
  if (existingByKey) {
    if (existingByKey.caseCode !== req.caseCode) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different caseCode',
          details: { idempotencyKey: req.idempotencyKey, caseCode: existingByKey.caseCode },
        },
      };
    }
    return { ok: true, data: existingByKey, idempotentReplay: true };
  }

  const existingByCode = await deps.repo.findByCaseCode(req.caseCode);
  if (existingByCode) {
    return {
      ok: false,
      error: {
        code: 'DUPLICATE_CASE_CODE',
        message: 'caseCode already registered',
        details: { caseCode: req.caseCode },
      },
    };
  }

  const record: QualityCaseRecord = {
    id: newId(),
    caseCode: req.caseCode,
    title: req.title,
    description: req.description ?? '',
    severity: req.severity,
    status: req.status ?? 'draft',
    ownerId: req.ownerId,
    tags: req.tags ?? [],
    idempotencyKey: req.idempotencyKey,
    createdAt: now().toISOString(),
  };

  const saved = await deps.repo.insert(record);
  return { ok: true, data: saved, idempotentReplay: false };
}

export const qualityCaseRegisterHandler = registerQualityCase;
