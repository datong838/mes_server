/**
 * demand.authorizeDraft handler
 * 分层：handler（校验+编排） / service（业务） / repo（数据访问）
 */

export type DemandStatus = 'draft' | 'authorized' | 'rejected';

export interface DemandRecord {
  demandId: string;
  tenantId: string;
  status: DemandStatus;
  authorizedBy: string | null;
  authorizedAt: string | null;
  version: number;
}

export interface AuthorizeDraftRequest {
  demandId: string;
  tenantId: string;
  operatorId: string;
  idempotencyKey: string;
  remark?: string;
}

export interface AuthorizeDraftResponse {
  demandId: string;
  status: DemandStatus;
  authorizedBy: string;
  authorizedAt: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ServiceError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface ServiceSuccess {
  ok: true;
  data: AuthorizeDraftResponse;
}

export type ServiceResult = ServiceSuccess | ServiceError;

export interface DemandRepo {
  findById(tenantId: string, demandId: string): Promise<DemandRecord | null>;
  findIdempotentResult(tenantId: string, idempotencyKey: string): Promise<AuthorizeDraftResponse | null>;
  saveAuthorized(
    tenantId: string,
    demandId: string,
    operatorId: string,
    authorizedAt: string,
    idempotencyKey: string,
  ): Promise<DemandRecord>;
}

interface IdempotencyEntry {
  key: string;
  response: AuthorizeDraftResponse;
}

export class InMemoryDemandRepo implements DemandRepo {
  private readonly records = new Map<string, DemandRecord>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();

  constructor(seed?: DemandRecord[]) {
    if (seed) {
      for (const rec of seed) {
        this.records.set(this.recordKey(rec.tenantId, rec.demandId), { ...rec });
      }
    }
  }

  private recordKey(tenantId: string, demandId: string): string {
    return `${tenantId}::${demandId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findById(tenantId: string, demandId: string): Promise<DemandRecord | null> {
    const rec = this.records.get(this.recordKey(tenantId, demandId));
    return rec ? { ...rec } : null;
  }

  async findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AuthorizeDraftResponse | null> {
    const entry = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    return entry ? { ...entry.response } : null;
  }

  async saveAuthorized(
    tenantId: string,
    demandId: string,
    operatorId: string,
    authorizedAt: string,
    idempotencyKey: string,
  ): Promise<DemandRecord> {
    const key = this.recordKey(tenantId, demandId);
    const existing = this.records.get(key);
    if (!existing) {
      throw new Error(`demand not found: ${tenantId}/${demandId}`);
    }
    const updated: DemandRecord = {
      ...existing,
      status: 'authorized',
      authorizedBy: operatorId,
      authorizedAt,
      version: existing.version + 1,
    };
    this.records.set(key, updated);
    const response: AuthorizeDraftResponse = {
      demandId: updated.demandId,
      status: updated.status,
      authorizedBy: operatorId,
      authorizedAt,
      version: updated.version,
      idempotentReplay: false,
    };
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), {
      key: idempotencyKey,
      response,
    });
    return { ...updated };
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function validateRequest(
  input: unknown,
): { ok: true; value: AuthorizeDraftRequest } | ServiceError {
  if (input == null || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.demandId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'demandId is required' };
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'remark must be a string' };
  }
  const value: AuthorizeDraftRequest = {
    demandId: raw.demandId,
    tenantId: raw.tenantId,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.remark === 'string') {
    value.remark = raw.remark;
  }
  return { ok: true, value };
}

export class AuthorizeDraftService {
  constructor(
    private readonly repo: DemandRepo,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async authorize(req: AuthorizeDraftRequest): Promise<ServiceResult> {
    const replay = await this.repo.findIdempotentResult(req.tenantId, req.idempotencyKey);
    if (replay) {
      return {
        ok: true,
        data: { ...replay, idempotentReplay: true },
      };
    }

    const record = await this.repo.findById(req.tenantId, req.demandId);
    if (!record) {
      return { ok: false, code: 'NOT_FOUND', message: `demand not found: ${req.demandId}` };
    }
    if (record.status === 'authorized') {
      return {
        ok: false,
        code: 'CONFLICT',
        message: `demand already authorized: ${req.demandId}`,
      };
    }
    if (record.status === 'rejected') {
      return {
        ok: false,
        code: 'CONFLICT',
        message: `demand rejected, cannot authorize: ${req.demandId}`,
      };
    }

    const authorizedAt = this.now();
    try {
      const saved = await this.repo.saveAuthorized(
        req.tenantId,
        req.demandId,
        req.operatorId,
        authorizedAt,
        req.idempotencyKey,
      );
      return {
        ok: true,
        data: {
          demandId: saved.demandId,
          status: saved.status,
          authorizedBy: saved.authorizedBy ?? req.operatorId,
          authorizedAt: saved.authorizedAt ?? authorizedAt,
          version: saved.version,
          idempotentReplay: false,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, code: 'INTERNAL', message };
    }
  }
}

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
      return 409;
    case 'INTERNAL':
      return 500;
    default:
      return 500;
  }
}

export class AuthorizeDraftHandler {
  private readonly service: AuthorizeDraftService;

  constructor(repo: DemandRepo, now?: () => string) {
    this.service = new AuthorizeDraftService(repo, now);
  }

  async handle(input: unknown, ctx?: HandlerContext): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      const err = validated as ServiceError;
      return {
        status: statusForCode(err.code),
        body: {
          ok: false,
          code: err.code,
          message: err.message,
          requestId: ctx?.requestId ?? null,
        },
      };
    }
    const req = (validated as { ok: true; value: AuthorizeDraftRequest }).value;
    const result = await this.service.authorize(req);
    if (result.ok) {
      return {
        status: 200,
        body: {
          ok: true,
          data: result.data,
          requestId: ctx?.requestId ?? null,
        },
      };
    }
    return {
      status: statusForCode(result.code),
      body: {
        ok: false,
        code: result.code,
        message: result.message,
        requestId: ctx?.requestId ?? null,
      },
    };
  }
}

export function createAuthorizeDraftHandler(
  repo: DemandRepo,
  now?: () => string,
): AuthorizeDraftHandler {
  return new AuthorizeDraftHandler(repo, now);
}
