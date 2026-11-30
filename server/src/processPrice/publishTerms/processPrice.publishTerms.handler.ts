import { randomUUID } from 'node:crypto';

export type PublishTermsStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export interface PublishTermsRequest {
  readonly tenantId: string;
  readonly processPriceId: string;
  readonly termsVersion: number;
  readonly idempotencyKey: string;
  readonly operatorId: string;
  readonly effectiveFrom?: string;
  readonly remark?: string;
}

export interface PublishTermsResponse {
  readonly processPriceId: string;
  readonly termsVersion: number;
  readonly status: PublishTermsStatus;
  readonly publishedAt: string;
  readonly publishedBy: string;
  readonly idempotencyKey: string;
  readonly replayed: boolean;
}

export type PublishTermsErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'ALREADY_PUBLISHED'
  | 'VERSION_CONFLICT'
  | 'REPO_ERROR';

export interface PublishTermsError {
  readonly code: PublishTermsErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type PublishTermsResult =
  | { readonly ok: true; readonly data: PublishTermsResponse }
  | { readonly ok: false; readonly error: PublishTermsError };

export interface ProcessPriceTermsRecord {
  readonly tenantId: string;
  readonly processPriceId: string;
  readonly termsVersion: number;
  readonly status: PublishTermsStatus;
  readonly publishedAt: string | null;
  readonly publishedBy: string | null;
}

export interface PublishTermsRepo {
  findTerms(tenantId: string, processPriceId: string, termsVersion: number): Promise<ProcessPriceTermsRecord | null>;
  markPublished(
    tenantId: string,
    processPriceId: string,
    termsVersion: number,
    publishedAt: string,
    publishedBy: string,
  ): Promise<ProcessPriceTermsRecord>;
  findIdempotentResult(tenantId: string, idempotencyKey: string): Promise<PublishTermsResponse | null>;
  saveIdempotentResult(tenantId: string, idempotencyKey: string, response: PublishTermsResponse): Promise<void>;
}

export interface PublishTermsDeps {
  readonly repo: PublishTermsRepo;
  readonly now?: () => Date;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, details?: Record<string, unknown>): PublishTermsResult {
  return { ok: false, error: { code: 'INVALID_INPUT', message, ...(details ? { details } : {}) } };
}

function validate(input: unknown): PublishTermsResult | PublishTermsRequest {
  if (!isPlainObject(input)) {
    return invalid('input must be an object');
  }
  const tenantId = input['tenantId'];
  const processPriceId = input['processPriceId'];
  const termsVersion = input['termsVersion'];
  const idempotencyKey = input['idempotencyKey'];
  const operatorId = input['operatorId'];
  const effectiveFrom = input['effectiveFrom'];
  const remark = input['remark'];

  if (!isNonEmptyString(tenantId)) {
    return invalid('tenantId is required');
  }
  if (!isNonEmptyString(processPriceId)) {
    return invalid('processPriceId is required');
  }
  if (typeof termsVersion !== 'number' || !Number.isInteger(termsVersion) || termsVersion <= 0) {
    return invalid('termsVersion must be a positive integer');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return invalid('idempotencyKey is required');
  }
  if (!isNonEmptyString(operatorId)) {
    return invalid('operatorId is required');
  }
  if (effectiveFrom !== undefined && !isNonEmptyString(effectiveFrom)) {
    return invalid('effectiveFrom must be a non-empty string when provided');
  }
  if (remark !== undefined && typeof remark !== 'string') {
    return invalid('remark must be a string when provided');
  }

  const request: PublishTermsRequest = {
    tenantId,
    processPriceId,
    termsVersion,
    idempotencyKey,
    operatorId,
    ...(effectiveFrom !== undefined ? { effectiveFrom } : {}),
    ...(remark !== undefined ? { remark } : {}),
  };
  return request;
}

function isResult(value: PublishTermsResult | PublishTermsRequest): value is PublishTermsResult {
  return (value as { ok?: unknown }).ok === false;
}

export async function publishTerms(input: unknown, deps: PublishTermsDeps): Promise<PublishTermsResult> {
  const validated = validate(input);
  if (isResult(validated)) {
    return validated;
  }
  const request = validated;

  const now = deps.now ?? (() => new Date());

  try {
    const existingIdempotent = await deps.repo.findIdempotentResult(request.tenantId, request.idempotencyKey);
    if (existingIdempotent !== null) {
      return { ok: true, data: { ...existingIdempotent, replayed: true } };
    }

    const record = await deps.repo.findTerms(request.tenantId, request.processPriceId, request.termsVersion);
    if (record === null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'process price terms not found',
          details: { processPriceId: request.processPriceId, termsVersion: request.termsVersion },
        },
      };
    }

    if (record.status === 'PUBLISHED') {
      return {
        ok: false,
        error: {
          code: 'ALREADY_PUBLISHED',
          message: 'terms version already published',
          details: { processPriceId: request.processPriceId, termsVersion: request.termsVersion },
        },
      };
    }

    if (record.status === 'ARCHIVED') {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'terms version is archived and cannot be published',
          details: { processPriceId: request.processPriceId, termsVersion: request.termsVersion },
        },
      };
    }

    const publishedAt = now().toISOString();
    const updated = await deps.repo.markPublished(
      request.tenantId,
      request.processPriceId,
      request.termsVersion,
      publishedAt,
      request.operatorId,
    );

    const response: PublishTermsResponse = {
      processPriceId: updated.processPriceId,
      termsVersion: updated.termsVersion,
      status: updated.status,
      publishedAt: updated.publishedAt ?? publishedAt,
      publishedBy: updated.publishedBy ?? request.operatorId,
      idempotencyKey: request.idempotencyKey,
      replayed: false,
    };

    await deps.repo.saveIdempotentResult(request.tenantId, request.idempotencyKey, response);

    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected repository error';
    return { ok: false, error: { code: 'REPO_ERROR', message } };
  }
}

export interface InMemoryPublishTermsRepoOptions {
  readonly records?: readonly ProcessPriceTermsRecord[];
}

export class InMemoryPublishTermsRepo implements PublishTermsRepo {
  private readonly records: Map<string, ProcessPriceTermsRecord>;
  private readonly idempotent: Map<string, PublishTermsResponse>;

  constructor(options: InMemoryPublishTermsRepoOptions = {}) {
    this.records = new Map();
    this.idempotent = new Map();
    for (const record of options.records ?? []) {
      this.records.set(this.recordKey(record.tenantId, record.processPriceId, record.termsVersion), record);
    }
  }

  private recordKey(tenantId: string, processPriceId: string, termsVersion: number): string {
    return `${tenantId}::${processPriceId}::${termsVersion}`;
  }

  private idempotentKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findTerms(
    tenantId: string,
    processPriceId: string,
    termsVersion: number,
  ): Promise<ProcessPriceTermsRecord | null> {
    return this.records.get(this.recordKey(tenantId, processPriceId, termsVersion)) ?? null;
  }

  async markPublished(
    tenantId: string,
    processPriceId: string,
    termsVersion: number,
    publishedAt: string,
    publishedBy: string,
  ): Promise<ProcessPriceTermsRecord> {
    const key = this.recordKey(tenantId, processPriceId, termsVersion);
    const existing = this.records.get(key);
    if (existing === undefined) {
      throw new Error(`terms record not found: ${key}`);
    }
    const updated: ProcessPriceTermsRecord = {
      tenantId: existing.tenantId,
      processPriceId: existing.processPriceId,
      termsVersion: existing.termsVersion,
      status: 'PUBLISHED',
      publishedAt,
      publishedBy,
    };
    this.records.set(key, updated);
    return updated;
  }

  async findIdempotentResult(tenantId: string, idempotencyKey: string): Promise<PublishTermsResponse | null> {
    return this.idempotent.get(this.idempotentKey(tenantId, idempotencyKey)) ?? null;
  }

  async saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    response: PublishTermsResponse,
  ): Promise<void> {
    this.idempotent.set(this.idempotentKey(tenantId, idempotencyKey), response);
  }
}

export function createPublishTermsDeps(options: InMemoryPublishTermsRepoOptions = {}): PublishTermsDeps {
  return { repo: new InMemoryPublishTermsRepo(options), now: () => new Date() };
}

export const __internal = { validate, isResult, randomUUID };
