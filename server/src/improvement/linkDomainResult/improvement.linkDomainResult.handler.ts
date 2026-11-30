import { createHash } from 'node:crypto';

/**
 * improvement.linkDomainResult
 *
 * 将一条 improvement（改进项）关联到某个 domain 结果记录。
 * 分层：handler（校验+编排） / service（业务） / repo（数据访问）。
 * 数据访问通过注入的 repo 接口完成，便于测试与真实 DB 适配。
 */

export type ImprovementId = string;
export type DomainResultId = string;

export interface LinkDomainResultRequest {
  improvementId: ImprovementId;
  domainResultId: DomainResultId;
  linkedBy: string;
  idempotencyKey?: string;
}

export interface LinkDomainResultResponse {
  linkId: string;
  improvementId: ImprovementId;
  domainResultId: DomainResultId;
  linkedBy: string;
  linkedAt: string;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IMPROVEMENT_NOT_FOUND'
  | 'DOMAIN_RESULT_NOT_FOUND'
  | 'ALREADY_LINKED'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface LinkRecord {
  linkId: string;
  improvementId: ImprovementId;
  domainResultId: DomainResultId;
  linkedBy: string;
  linkedAt: string;
  idempotencyKey: string | null;
}

/** 数据访问层接口（repo）。 */
export interface LinkDomainResultRepo {
  improvementExists(improvementId: ImprovementId): Promise<boolean>;
  domainResultExists(domainResultId: DomainResultId): Promise<boolean>;
  findByIdempotencyKey(key: string): Promise<LinkRecord | null>;
  findByPair(
    improvementId: ImprovementId,
    domainResultId: DomainResultId,
  ): Promise<LinkRecord | null>;
  insert(record: LinkRecord): Promise<LinkRecord>;
}

/** 业务层。 */
export class LinkDomainResultService {
  constructor(
    private readonly repo: LinkDomainResultRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async link(input: LinkDomainResultRequest): Promise<HandlerResult<LinkDomainResultResponse>> {
    const idempotencyKey = input.idempotencyKey ?? null;

    if (idempotencyKey !== null) {
      const existing = await this.repo.findByIdempotencyKey(idempotencyKey);
      if (existing) {
        return { ok: true, value: toResponse(existing, true) };
      }
    }

    const improvementOk = await this.repo.improvementExists(input.improvementId);
    if (!improvementOk) {
      return {
        ok: false,
        error: {
          code: 'IMPROVEMENT_NOT_FOUND',
          message: `improvement not found: ${input.improvementId}`,
          details: { improvementId: input.improvementId },
        },
      };
    }

    const domainResultOk = await this.repo.domainResultExists(input.domainResultId);
    if (!domainResultOk) {
      return {
        ok: false,
        error: {
          code: 'DOMAIN_RESULT_NOT_FOUND',
          message: `domain result not found: ${input.domainResultId}`,
          details: { domainResultId: input.domainResultId },
        },
      };
    }

    const pairExisting = await this.repo.findByPair(input.improvementId, input.domainResultId);
    if (pairExisting) {
      return { ok: true, value: toResponse(pairExisting, true) };
    }

    const record: LinkRecord = {
      linkId: buildLinkId(input.improvementId, input.domainResultId),
      improvementId: input.improvementId,
      domainResultId: input.domainResultId,
      linkedBy: input.linkedBy,
      linkedAt: this.now().toISOString(),
      idempotencyKey,
    };

    try {
      const saved = await this.repo.insert(record);
      return { ok: true, value: toResponse(saved, false) };
    } catch (err) {
      // 并发下唯一约束冲突：回查幂等结果。
      if (idempotencyKey !== null) {
        const raced = await this.repo.findByIdempotencyKey(idempotencyKey);
        if (raced) {
          return { ok: true, value: toResponse(raced, true) };
        }
      }
      const racedPair = await this.repo.findByPair(input.improvementId, input.domainResultId);
      if (racedPair) {
        return { ok: true, value: toResponse(racedPair, true) };
      }
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unknown error',
        },
      };
    }
  }
}

function toResponse(record: LinkRecord, idempotent: boolean): LinkDomainResultResponse {
  return {
    linkId: record.linkId,
    improvementId: record.improvementId,
    domainResultId: record.domainResultId,
    linkedBy: record.linkedBy,
    linkedAt: record.linkedAt,
    idempotent,
  };
}

function buildLinkId(improvementId: string, domainResultId: string): string {
  const h = createHash('sha256').update(`${improvementId}\u0000${domainResultId}`).digest('hex');
  return `lnk_${h.slice(0, 32)}`;
}

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** handler：入参校验 + 编排。 */
export class LinkDomainResultHandler {
  constructor(private readonly service: LinkDomainResultService) {}

  async handle(raw: unknown): Promise<HandlerResult<LinkDomainResultResponse>> {
    const validation = validateRequest(raw);
    if (!validation.ok) {
      return validation;
    }
    return this.service.link(validation.value);
  }
}

export function validateRequest(raw: unknown): HandlerResult<LinkDomainResultRequest> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body.improvementId) || !ID_PATTERN.test(body.improvementId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'improvementId is required and must match [A-Za-z0-9_.:-]{1,128}',
        details: { field: 'improvementId' },
      },
    };
  }

  if (!isNonEmptyString(body.domainResultId) || !ID_PATTERN.test(body.domainResultId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'domainResultId is required and must match [A-Za-z0-9_.:-]{1,128}',
        details: { field: 'domainResultId' },
      },
    };
  }

  if (!isNonEmptyString(body.linkedBy) || body.linkedBy.length > 128) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'linkedBy is required and must be a non-empty string (<=128 chars)',
        details: { field: 'linkedBy' },
      },
    };
  }

  let idempotencyKey: string | undefined;
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
    if (!isNonEmptyString(body.idempotencyKey) || body.idempotencyKey.length > 200) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey must be a non-empty string (<=200 chars) when provided',
          details: { field: 'idempotencyKey' },
        },
      };
    }
    idempotencyKey = body.idempotencyKey;
  }

  return {
    ok: true,
    value: {
      improvementId: body.improvementId,
      domainResultId: body.domainResultId,
      linkedBy: body.linkedBy,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    },
  };
}
