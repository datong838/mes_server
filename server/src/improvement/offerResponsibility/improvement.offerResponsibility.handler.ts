import { randomUUID } from 'node:crypto';

/**
 * improvement.offerResponsibility
 *
 * 责任归属（offer responsibility）登记：为某条改进项（improvement）指定责任方。
 * 分层：handler（校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 数据访问通过注入的 repo 端口完成，默认提供内存实现，便于测试与本地运行；
 * 生产环境由 DDL 冻结表结构对应的适配器实现同一端口。
 */

export type ResponsibilityKind = 'owner' | 'assignee' | 'reviewer';

export interface OfferResponsibilityRequest {
  improvementId: string;
  responsibilityKind: ResponsibilityKind;
  partyId: string;
  partyName?: string;
  note?: string;
  requestId?: string;
}

export interface OfferResponsibilityRecord {
  id: string;
  improvementId: string;
  responsibilityKind: ResponsibilityKind;
  partyId: string;
  partyName: string | null;
  note: string | null;
  requestId: string;
  createdAt: string;
}

export interface OfferResponsibilityResponse {
  code: 'OK';
  data: OfferResponsibilityRecord;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_KIND'
  | 'DUPLICATE_SUBMISSION'
  | 'INTERNAL_ERROR';

export interface ErrorResult {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult =
  | { ok: true; value: OfferResponsibilityResponse }
  | { ok: false; error: ErrorResult };

/** repo 端口：按冻结表结构实现，不 mock 业务语义。 */
export interface OfferResponsibilityRepo {
  findByIdempotencyKey(requestId: string): Promise<OfferResponsibilityRecord | null>;
  insert(record: OfferResponsibilityRecord): Promise<OfferResponsibilityRecord>;
}

const KINDS: readonly ResponsibilityKind[] = ['owner', 'assignee', 'reviewer'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isKind(v: unknown): v is ResponsibilityKind {
  return typeof v === 'string' && (KINDS as readonly string[]).includes(v);
}

/** 输入校验：返回规范化后的请求或错误。 */
export function validateRequest(input: unknown):
  | { ok: true; value: OfferResponsibilityRequest }
  | { ok: false; error: ErrorResult } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.improvementId)) {
    return { ok: false, error: { code: 'MISSING_FIELD', message: 'improvementId is required', details: { field: 'improvementId' } } };
  }
  if (!isNonEmptyString(raw.partyId)) {
    return { ok: false, error: { code: 'MISSING_FIELD', message: 'partyId is required', details: { field: 'partyId' } } };
  }
  if (!isKind(raw.responsibilityKind)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_KIND',
        message: `responsibilityKind must be one of ${KINDS.join(', ')}`,
        details: { field: 'responsibilityKind', received: raw.responsibilityKind },
      },
    };
  }
  if (raw.partyName !== undefined && raw.partyName !== null && typeof raw.partyName !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'partyName must be a string', details: { field: 'partyName' } } };
  }
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'note must be a string', details: { field: 'note' } } };
  }
  if (raw.requestId !== undefined && raw.requestId !== null && !isNonEmptyString(raw.requestId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string', details: { field: 'requestId' } } };
  }

  return {
    ok: true,
    value: {
      improvementId: raw.improvementId.trim(),
      responsibilityKind: raw.responsibilityKind,
      partyId: raw.partyId.trim(),
      partyName: typeof raw.partyName === 'string' ? raw.partyName.trim() : undefined,
      note: typeof raw.note === 'string' ? raw.note.trim() : undefined,
      requestId: isNonEmptyString(raw.requestId) ? raw.requestId.trim() : undefined,
    },
  };
}

/** service：业务编排 + 幂等。 */
export class OfferResponsibilityService {
  constructor(private readonly repo: OfferResponsibilityRepo) {}

  async execute(req: OfferResponsibilityRequest): Promise<HandlerResult> {
    const requestId = req.requestId ?? randomUUID();

    const existing = await this.repo.findByIdempotencyKey(requestId);
    if (existing) {
      return { ok: true, value: { code: 'OK', data: existing, idempotentReplay: true } };
    }

    const record: OfferResponsibilityRecord = {
      id: randomUUID(),
      improvementId: req.improvementId,
      responsibilityKind: req.responsibilityKind,
      partyId: req.partyId,
      partyName: req.partyName ?? null,
      note: req.note ?? null,
      requestId,
      createdAt: new Date().toISOString(),
    };

    const saved = await this.repo.insert(record);
    return { ok: true, value: { code: 'OK', data: saved, idempotentReplay: false } };
  }
}

/** 默认内存 repo：requestId 唯一约束模拟数据库唯一索引。 */
export class InMemoryOfferResponsibilityRepo implements OfferResponsibilityRepo {
  private readonly byRequestId = new Map<string, OfferResponsibilityRecord>();

  async findByIdempotencyKey(requestId: string): Promise<OfferResponsibilityRecord | null> {
    return this.byRequestId.get(requestId) ?? null;
  }

  async insert(record: OfferResponsibilityRecord): Promise<OfferResponsibilityRecord> {
    const existing = this.byRequestId.get(record.requestId);
    if (existing) {
      return existing;
    }
    this.byRequestId.set(record.requestId, record);
    return record;
  }
}

/** handler：入参校验 + 编排，返回统一结果对象。 */
export async function offerResponsibilityHandler(
  input: unknown,
  repo: OfferResponsibilityRepo = new InMemoryOfferResponsibilityRepo(),
): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    const service = new OfferResponsibilityService(repo);
    return await service.execute(validated.value);
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'unexpected error',
      },
    };
  }
}
