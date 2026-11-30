import { randomUUID } from 'node:crypto';

export type DeliveryCloseNoticeScopeRequest = {
  tenantId: string;
  noticeId: string;
  scopeType: 'TENANT' | 'ORG' | 'ROLE' | 'USER';
  scopeIds: string[];
  operatorId: string;
  idempotencyKey: string;
};

export type DeliveryCloseNoticeScopeResponse = {
  noticeId: string;
  scopeType: DeliveryCloseNoticeScopeRequest['scopeType'];
  scopeIds: string[];
  closed: boolean;
  closedAt: string;
  idempotentReplay: boolean;
};

export type DeliveryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOTICE_NOT_FOUND'
  | 'SCOPE_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export class DeliveryError extends Error {
  readonly code: DeliveryErrorCode;
  readonly status: number;
  constructor(code: DeliveryErrorCode, message: string, status: number) {
    super(message);
    this.name = 'DeliveryError';
    this.code = code;
    this.status = status;
  }
}

export interface NoticeRepo {
  findNotice(tenantId: string, noticeId: string): Promise<{ noticeId: string; status: string } | null>;
  closeScope(input: {
    tenantId: string;
    noticeId: string;
    scopeType: DeliveryCloseNoticeScopeRequest['scopeType'];
    scopeIds: string[];
    operatorId: string;
    closedAt: string;
  }): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<{ requestHash: string; response: DeliveryCloseNoticeScopeResponse } | null>;
  put(tenantId: string, key: string, requestHash: string, response: DeliveryCloseNoticeScopeResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface DeliveryCloseNoticeScopeDeps {
  noticeRepo: NoticeRepo;
  idempotencyRepo: IdempotencyRepo;
  clock?: Clock;
}

const SCOPE_TYPES: ReadonlyArray<DeliveryCloseNoticeScopeRequest['scopeType']> = [
  'TENANT',
  'ORG',
  'ROLE',
  'USER',
];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertRequest(input: unknown): DeliveryCloseNoticeScopeRequest {
  if (typeof input !== 'object' || input === null) {
    throw new DeliveryError('INVALID_ARGUMENT', 'request body must be an object', 400);
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    throw new DeliveryError('INVALID_ARGUMENT', 'tenantId is required', 400);
  }
  if (!isNonEmptyString(raw.noticeId)) {
    throw new DeliveryError('INVALID_ARGUMENT', 'noticeId is required', 400);
  }
  if (!isNonEmptyString(raw.operatorId)) {
    throw new DeliveryError('INVALID_ARGUMENT', 'operatorId is required', 400);
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new DeliveryError('INVALID_ARGUMENT', 'idempotencyKey is required', 400);
  }
  if (typeof raw.scopeType !== 'string' || !SCOPE_TYPES.includes(raw.scopeType as DeliveryCloseNoticeScopeRequest['scopeType'])) {
    throw new DeliveryError('INVALID_ARGUMENT', 'scopeType must be one of TENANT|ORG|ROLE|USER', 400);
  }
  const scopeType = raw.scopeType as DeliveryCloseNoticeScopeRequest['scopeType'];
  if (!Array.isArray(raw.scopeIds) || raw.scopeIds.length === 0) {
    throw new DeliveryError('INVALID_ARGUMENT', 'scopeIds must be a non-empty array', 400);
  }
  const scopeIds: string[] = [];
  for (const item of raw.scopeIds) {
    if (!isNonEmptyString(item)) {
      throw new DeliveryError('INVALID_ARGUMENT', 'scopeIds must contain non-empty strings', 400);
    }
    scopeIds.push(item.trim());
  }
  if (scopeType === 'TENANT' && scopeIds.length !== 1) {
    throw new DeliveryError('INVALID_ARGUMENT', 'TENANT scope requires exactly one scopeId', 400);
  }
  const unique = Array.from(new Set(scopeIds));
  if (unique.length !== scopeIds.length) {
    throw new DeliveryError('INVALID_ARGUMENT', 'scopeIds must not contain duplicates', 400);
  }
  return {
    tenantId: raw.tenantId.trim(),
    noticeId: raw.noticeId.trim(),
    scopeType,
    scopeIds: unique.sort(),
    operatorId: raw.operatorId.trim(),
    idempotencyKey: raw.idempotencyKey.trim(),
  };
}

function hashRequest(req: DeliveryCloseNoticeScopeRequest): string {
  return [req.tenantId, req.noticeId, req.scopeType, req.scopeIds.join(','), req.operatorId].join('|');
}

export class DeliveryCloseNoticeScopeService {
  private readonly noticeRepo: NoticeRepo;
  private readonly idempotencyRepo: IdempotencyRepo;
  private readonly clock: Clock;

  constructor(deps: DeliveryCloseNoticeScopeDeps) {
    this.noticeRepo = deps.noticeRepo;
    this.idempotencyRepo = deps.idempotencyRepo;
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  async execute(input: unknown): Promise<DeliveryCloseNoticeScopeResponse> {
    const req = assertRequest(input);
    const requestHash = hashRequest(req);

    const existing = await this.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new DeliveryError('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with different payload', 409);
      }
      return { ...existing.response, idempotentReplay: true };
    }

    const notice = await this.noticeRepo.findNotice(req.tenantId, req.noticeId);
    if (!notice) {
      throw new DeliveryError('NOTICE_NOT_FOUND', `notice ${req.noticeId} not found`, 404);
    }
    if (notice.status === 'CLOSED') {
      throw new DeliveryError('SCOPE_CONFLICT', `notice ${req.noticeId} already closed`, 409);
    }

    const closedAt = this.clock.now().toISOString();
    await this.noticeRepo.closeScope({
      tenantId: req.tenantId,
      noticeId: req.noticeId,
      scopeType: req.scopeType,
      scopeIds: req.scopeIds,
      operatorId: req.operatorId,
      closedAt,
    });

    const response: DeliveryCloseNoticeScopeResponse = {
      noticeId: req.noticeId,
      scopeType: req.scopeType,
      scopeIds: req.scopeIds,
      closed: true,
      closedAt,
      idempotentReplay: false,
    };
    await this.idempotencyRepo.put(req.tenantId, req.idempotencyKey, requestHash, response);
    return response;
  }
}

export type HandlerResult =
  | { ok: true; status: number; body: DeliveryCloseNoticeScopeResponse }
  | { ok: false; status: number; body: { code: DeliveryErrorCode; message: string; traceId: string } };

export function createDeliveryCloseNoticeScopeHandler(deps: DeliveryCloseNoticeScopeDeps) {
  const service = new DeliveryCloseNoticeScopeService(deps);
  return async function handler(input: unknown): Promise<HandlerResult> {
    const traceId = randomUUID();
    try {
      const body = await service.execute(input);
      return { ok: true, status: 200, body };
    } catch (err) {
      if (err instanceof DeliveryError) {
        return { ok: false, status: err.status, body: { code: err.code, message: err.message, traceId } };
      }
      const message = err instanceof Error ? err.message : 'internal error';
      return { ok: false, status: 500, body: { code: 'INVALID_ARGUMENT', message, traceId } };
    }
  };
}
