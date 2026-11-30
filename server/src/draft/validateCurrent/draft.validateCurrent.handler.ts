/**
 * draft.validateCurrent handler
 *
 * 校验草稿当前版本的结构完整性（必填字段是否齐全），并在通过时把草稿标记为 validated。
 * 分层：handler（入参校验 + 编排） / service（validateCurrent 业务） / repo（DraftRepo / IdempotencyRepo）。
 */

export const DraftValidateCurrentErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  DRAFT_NOT_FOUND: 'DRAFT_NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  DRAFT_ARCHIVED: 'DRAFT_ARCHIVED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type DraftValidateCurrentErrorCode =
  (typeof DraftValidateCurrentErrorCode)[keyof typeof DraftValidateCurrentErrorCode];

export class DraftValidateCurrentError extends Error {
  readonly code: DraftValidateCurrentErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: DraftValidateCurrentErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DraftValidateCurrentError';
    this.code = code;
    this.details = details;
  }
}

export interface DraftRecord {
  readonly draftId: string;
  readonly tenantId: string;
  readonly currentVersion: number;
  readonly status: 'draft' | 'validated' | 'published' | 'archived';
  readonly updatedAt: string;
  /** 结构校验所需的必填字段集合（来自冻结表结构）。 */
  readonly requiredFields: readonly string[];
  /** 当前版本实际填充的字段集合。 */
  readonly presentFields: readonly string[];
}

export interface ValidateCurrentRequest {
  readonly tenantId: string;
  readonly draftId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface ValidateCurrentResponse {
  readonly draftId: string;
  readonly tenantId: string;
  readonly version: number;
  readonly valid: boolean;
  readonly missingFields: readonly string[];
  readonly validatedAt: string;
  readonly idempotencyKey: string;
  readonly replayed: boolean;
}

export interface DraftRepo {
  findById(tenantId: string, draftId: string): Promise<DraftRecord | null>;
  markValidated(
    tenantId: string,
    draftId: string,
    version: number,
    validatedAt: string,
  ): Promise<void>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<ValidateCurrentResponse | null>;
  put(key: string, value: ValidateCurrentResponse): Promise<void>;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, DraftRecord>();

  constructor(seed: readonly DraftRecord[] = []) {
    for (const record of seed) {
      this.store.set(this.key(record.tenantId, record.draftId), record);
    }
  }

  private key(tenantId: string, draftId: string): string {
    return `${tenantId}::${draftId}`;
  }

  async findById(tenantId: string, draftId: string): Promise<DraftRecord | null> {
    return this.store.get(this.key(tenantId, draftId)) ?? null;
  }

  async markValidated(
    tenantId: string,
    draftId: string,
    version: number,
    validatedAt: string,
  ): Promise<void> {
    const existing = this.store.get(this.key(tenantId, draftId));
    if (existing == null) {
      return;
    }
    this.store.set(this.key(tenantId, draftId), {
      ...existing,
      currentVersion: version,
      status: 'validated',
      updatedAt: validatedAt,
    });
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, ValidateCurrentResponse>();

  async get(key: string): Promise<ValidateCurrentResponse | null> {
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: ValidateCurrentResponse): Promise<void> {
    this.store.set(key, value);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function parseValidateCurrentRequest(input: unknown): ValidateCurrentRequest {
  if (input == null || typeof input !== 'object') {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.INVALID_INPUT,
      'request body must be an object',
    );
  }

  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.INVALID_INPUT,
      'tenantId is required and must be a non-empty string',
      { field: 'tenantId' },
    );
  }
  if (!isNonEmptyString(raw.draftId)) {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.INVALID_INPUT,
      'draftId is required and must be a non-empty string',
      { field: 'draftId' },
    );
  }
  if (!isPositiveInteger(raw.expectedVersion)) {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.INVALID_INPUT,
      'expectedVersion is required and must be a positive integer',
      { field: 'expectedVersion' },
    );
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.INVALID_INPUT,
      'idempotencyKey is required and must be a non-empty string',
      { field: 'idempotencyKey' },
    );
  }

  return {
    tenantId: raw.tenantId,
    draftId: raw.draftId,
    expectedVersion: raw.expectedVersion,
    idempotencyKey: raw.idempotencyKey,
  };
}

export interface ValidateCurrentDeps {
  readonly draftRepo: DraftRepo;
  readonly idempotencyRepo: IdempotencyRepo;
  readonly now?: () => Date;
}

function computeMissingFields(record: DraftRecord): string[] {
  const present = new Set(record.presentFields);
  const missing: string[] = [];
  for (const field of record.requiredFields) {
    if (!present.has(field)) {
      missing.push(field);
    }
  }
  return missing;
}

export async function validateCurrent(
  input: unknown,
  deps: ValidateCurrentDeps,
): Promise<ValidateCurrentResponse> {
  const request = parseValidateCurrentRequest(input);

  const cached = await deps.idempotencyRepo.get(request.idempotencyKey);
  if (cached != null) {
    return { ...cached, replayed: true };
  }

  const record = await deps.draftRepo.findById(request.tenantId, request.draftId);
  if (record == null) {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.DRAFT_NOT_FOUND,
      `draft ${request.draftId} not found for tenant ${request.tenantId}`,
      { draftId: request.draftId, tenantId: request.tenantId },
    );
  }

  if (record.status === 'archived') {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.DRAFT_ARCHIVED,
      `draft ${request.draftId} is archived and cannot be validated`,
      { draftId: request.draftId, status: record.status },
    );
  }

  if (record.currentVersion !== request.expectedVersion) {
    throw new DraftValidateCurrentError(
      DraftValidateCurrentErrorCode.VERSION_CONFLICT,
      `expected version ${request.expectedVersion} but current version is ${record.currentVersion}`,
      { expectedVersion: request.expectedVersion, currentVersion: record.currentVersion },
    );
  }

  const missingFields = computeMissingFields(record);
  const valid = missingFields.length === 0;
  const nowFn = deps.now ?? (() => new Date());
  const validatedAt = nowFn().toISOString();

  if (valid) {
    await deps.draftRepo.markValidated(
      request.tenantId,
      request.draftId,
      record.currentVersion,
      validatedAt,
    );
  }

  const response: ValidateCurrentResponse = {
    draftId: request.draftId,
    tenantId: request.tenantId,
    version: record.currentVersion,
    valid,
    missingFields,
    validatedAt,
    idempotencyKey: request.idempotencyKey,
    replayed: false,
  };

  await deps.idempotencyRepo.put(request.idempotencyKey, response);

  return response;
}

export interface HandlerResult {
  readonly status: number;
  readonly body:
    | ValidateCurrentResponse
    | { code: string; message: string; details?: Record<string, unknown> };
}

function statusForErrorCode(code: DraftValidateCurrentErrorCode): number {
  switch (code) {
    case DraftValidateCurrentErrorCode.INVALID_INPUT:
      return 400;
    case DraftValidateCurrentErrorCode.DRAFT_NOT_FOUND:
      return 404;
    case DraftValidateCurrentErrorCode.VERSION_CONFLICT:
      return 409;
    case DraftValidateCurrentErrorCode.DRAFT_ARCHIVED:
      return 409;
    case DraftValidateCurrentErrorCode.INTERNAL_ERROR:
    default:
      return 500;
  }
}

export function createValidateCurrentHandler(deps: ValidateCurrentDeps) {
  return async function handle(input: unknown): Promise<HandlerResult> {
    try {
      const result = await validateCurrent(input, deps);
      return { status: 200, body: result };
    } catch (error) {
      if (error instanceof DraftValidateCurrentError) {
        return {
          status: statusForErrorCode(error.code),
          body: {
            code: error.code,
            message: error.message,
            ...(error.details != null ? { details: error.details } : {}),
          },
        };
      }
      const message = error instanceof Error ? error.message : 'unexpected error';
      return {
        status: 500,
        body: { code: DraftValidateCurrentErrorCode.INTERNAL_ERROR, message },
      };
    }
  };
}
