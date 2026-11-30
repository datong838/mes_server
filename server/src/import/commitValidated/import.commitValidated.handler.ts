import { createHash } from 'node:crypto';

/**
 * import.commitValidated
 *
 * 将已通过校验的导入批次（staging 行）提交到正式表。
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）。
 * 数据访问通过注入的 ImportRepo 抽象完成，便于测试与真实 DB 适配。
 */

export type ImportRowStatus = 'validated' | 'committed' | 'rejected';

export interface StagingRow {
  readonly rowId: string;
  readonly batchId: string;
  readonly status: ImportRowStatus;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface CommitResult {
  readonly batchId: string;
  readonly committedCount: number;
  readonly skippedCount: number;
  readonly idempotencyKey: string;
  readonly alreadyCommitted: boolean;
}

/** 数据访问层抽象（repo）。 */
export interface ImportRepo {
  findBatch(batchId: string): Promise<{ readonly batchId: string; readonly status: string } | null>;
  listValidatedRows(batchId: string): Promise<readonly StagingRow[]>;
  findCommitRecord(idempotencyKey: string): Promise<CommitResult | null>;
  commitRows(batchId: string, rows: readonly StagingRow[], idempotencyKey: string): Promise<CommitResult>;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BATCH_NOT_FOUND'
  | 'BATCH_NOT_COMMITTABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
}

export interface HandlerSuccess {
  readonly ok: true;
  readonly data: CommitResult;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface CommitValidatedInput {
  readonly batchId: unknown;
  readonly idempotencyKey: unknown;
  readonly operatorId?: unknown;
}

const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

interface ValidatedInput {
  readonly batchId: string;
  readonly idempotencyKey: string;
  readonly operatorId: string | null;
}

/** handler 层：入参校验。 */
export function validateInput(input: CommitValidatedInput): { ok: true; value: ValidatedInput } | HandlerError {
  if (input === null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'input must be an object');
  }
  const { batchId, idempotencyKey, operatorId } = input;
  if (typeof batchId !== 'string' || !BATCH_ID_RE.test(batchId)) {
    return fail('INVALID_ARGUMENT', 'batchId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must match /^[A-Za-z0-9:_-]{8,128}$/');
  }
  if (operatorId !== undefined && operatorId !== null && typeof operatorId !== 'string') {
    return fail('INVALID_ARGUMENT', 'operatorId must be a string when provided');
  }
  return {
    ok: true,
    value: {
      batchId,
      idempotencyKey,
      operatorId: typeof operatorId === 'string' ? operatorId : null,
    },
  };
}

/** service 层：业务编排。 */
export class CommitValidatedService {
  constructor(private readonly repo: ImportRepo) {}

  async commit(input: ValidatedInput): Promise<HandlerResult> {
    const existing = await this.repo.findCommitRecord(input.idempotencyKey);
    if (existing !== null) {
      if (existing.batchId !== input.batchId) {
        return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another batch');
      }
      return { ok: true, data: { ...existing, alreadyCommitted: true } };
    }

    const batch = await this.repo.findBatch(input.batchId);
    if (batch === null) {
      return fail('BATCH_NOT_FOUND', `batch ${input.batchId} not found`);
    }
    if (batch.status !== 'validated' && batch.status !== 'committing') {
      return fail('BATCH_NOT_COMMITTABLE', `batch ${input.batchId} status is ${batch.status}`);
    }

    const rows = await this.repo.listValidatedRows(input.batchId);
    const result = await this.repo.commitRows(input.batchId, rows, input.idempotencyKey);
    return { ok: true, data: { ...result, alreadyCommitted: false } };
  }
}

/** handler 层：编排入口。 */
export async function handleCommitValidated(
  repo: ImportRepo,
  input: CommitValidatedInput,
): Promise<HandlerResult> {
  const validated = validateInput(input);
  if (!('ok' in validated) || validated.ok !== true) {
    return validated as HandlerError;
  }
  const service = new CommitValidatedService(repo);
  return service.commit(validated.value);
}

/** 生成稳定的幂等键（供调用方使用）。 */
export function buildIdempotencyKey(batchId: string, operatorId: string | null): string {
  const h = createHash('sha256');
  h.update(batchId);
  h.update('|');
  h.update(operatorId ?? 'anonymous');
  return `imp:${h.digest('hex').slice(0, 40)}`;
}
