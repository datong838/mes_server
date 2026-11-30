import { randomUUID } from 'node:crypto';

export type AgreementStatus = 'draft' | 'materialized';

export interface AgreementDraftRow {
  id: string;
  tenantId: string;
  title: string;
  body: string;
  status: AgreementStatus;
  version: number;
  materializedAt: string | null;
  updatedAt: string;
}

export interface MaterializeDraftRequest {
  tenantId: string;
  draftId: string;
  idempotencyKey: string;
  actorId: string;
}

export interface MaterializeDraftResponse {
  agreementId: string;
  tenantId: string;
  status: AgreementStatus;
  version: number;
  materializedAt: string;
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

export interface ServiceSuccess<T> {
  ok: true;
  data: T;
}

export type ServiceResult<T> = ServiceSuccess<T> | ServiceError;

export interface AgreementRepo {
  findById(tenantId: string, draftId: string): Promise<AgreementDraftRow | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<MaterializeDraftResponse | null>;
  saveMaterialized(
    row: AgreementDraftRow,
    idempotencyKey: string,
    actorId: string,
    result: MaterializeDraftResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: AgreementRepo;
  clock?: Clock;
  ids?: IdGenerator;
}

const TENANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9:_-]{8,128}$/;

export function validateRequest(
  input: unknown,
): ServiceResult<MaterializeDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  const tenantId = raw['tenantId'];
  const draftId = raw['draftId'];
  const idempotencyKey = raw['idempotencyKey'];
  const actorId = raw['actorId'];

  if (typeof tenantId !== 'string' || !TENANT_RE.test(tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is invalid' };
  }
  if (typeof draftId !== 'string' || !ID_RE.test(draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is invalid' };
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_RE.test(idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' };
  }
  if (typeof actorId !== 'string' || !ID_RE.test(actorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'actorId is invalid' };
  }

  return { ok: true, data: { tenantId, draftId, idempotencyKey, actorId } };
}

export class MaterializeDraftService {
  private readonly repo: AgreementRepo;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;

  constructor(deps: HandlerDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.ids = deps.ids ?? { next: () => randomUUID() };
  }

  async materialize(
    req: MaterializeDraftRequest,
  ): Promise<ServiceResult<MaterializeDraftResponse>> {
    const replay = await this.repo.findByIdempotencyKey(
      req.tenantId,
      req.idempotencyKey,
    );
    if (replay) {
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const draft = await this.repo.findById(req.tenantId, req.draftId);
    if (!draft) {
      return { ok: false, code: 'NOT_FOUND', message: 'agreement draft not found' };
    }
    if (draft.status === 'materialized') {
      return {
        ok: false,
        code: 'CONFLICT',
        message: 'agreement draft already materialized',
      };
    }
    if (draft.body.trim().length === 0) {
      return {
        ok: false,
        code: 'CONFLICT',
        message: 'agreement draft body is empty',
      };
    }

    const nowIso = this.clock.now().toISOString();
    const agreementId = this.ids.next();
    const result: MaterializeDraftResponse = {
      agreementId,
      tenantId: draft.tenantId,
      status: 'materialized',
      version: draft.version + 1,
      materializedAt: nowIso,
      idempotentReplay: false,
    };

    const updated: AgreementDraftRow = {
      ...draft,
      id: agreementId,
      status: 'materialized',
      version: draft.version + 1,
      materializedAt: nowIso,
      updatedAt: nowIso,
    };

    await this.repo.saveMaterialized(
      updated,
      req.idempotencyKey,
      req.actorId,
      result,
    );

    return { ok: true, data: result };
  }
}

export interface HandlerContext {
  body: unknown;
}

export interface HandlerResponse {
  status: number;
  body: unknown;
}

export function createMaterializeDraftHandler(deps: HandlerDeps) {
  const service = new MaterializeDraftService(deps);
  return async function handler(ctx: HandlerContext): Promise<HandlerResponse> {
    const validated = validateRequest(ctx.body);
    if (!validated.ok) {
      return {
        status: 400,
        body: { error: { code: validated.code, message: validated.message } },
      };
    }
    try {
      const result = await service.materialize(validated.data);
      if (!result.ok) {
        const status = result.code === 'NOT_FOUND' ? 404 : result.code === 'CONFLICT' ? 409 : 500;
        return {
          status,
          body: { error: { code: result.code, message: result.message } },
        };
      }
      return { status: result.data.idempotentReplay ? 200 : 201, body: result.data };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        status: 500,
        body: { error: { code: 'INTERNAL', message } },
      };
    }
  };
}
