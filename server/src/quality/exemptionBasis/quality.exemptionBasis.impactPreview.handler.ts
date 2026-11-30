import { randomUUID } from 'node:crypto';

export interface ImpactPreviewRequest {
  exemptionBasisId: string;
  changeSet?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface ImpactPreviewItem {
  entityType: string;
  entityId: string;
  impactLevel: 'none' | 'low' | 'medium' | 'high';
  reason: string;
}

export interface ImpactPreviewResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: 'impactPreview';
  exemptionBasisId: string;
  totalAffected: number;
  items: ImpactPreviewItem[];
  generatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ImpactPreviewResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface ExemptionBasisRecord {
  id: string;
  code: string;
  status: 'draft' | 'active' | 'retired';
  affectedEntityTypes: string[];
}

export interface ExemptionBasisRepo {
  findById(id: string): Promise<ExemptionBasisRecord | null>;
  listAffectedEntities(
    id: string,
    entityTypes: string[],
  ): Promise<Array<{ entityType: string; entityId: string }>>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ImpactPreviewResponse | null>;
  set(key: string, value: ImpactPreviewResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: ExemptionBasisRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

const IMPACT_LEVEL_BY_STATUS: Record<
  ExemptionBasisRecord['status'],
  ImpactPreviewItem['impactLevel']
> = {
  draft: 'low',
  active: 'high',
  retired: 'none',
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(req: unknown): HandlerResult | ImpactPreviewRequest {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const candidate = req as Record<string, unknown>;
  if (!isNonEmptyString(candidate.exemptionBasisId)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'exemptionBasisId is required and must be a non-empty string',
    };
  }
  if (
    candidate.changeSet !== undefined &&
    (typeof candidate.changeSet !== 'object' ||
      candidate.changeSet === null ||
      Array.isArray(candidate.changeSet))
  ) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'changeSet must be a plain object when provided',
    };
  }
  if (candidate.idempotencyKey !== undefined && !isNonEmptyString(candidate.idempotencyKey)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'idempotencyKey must be a non-empty string when provided',
    };
  }
  return {
    exemptionBasisId: candidate.exemptionBasisId,
    changeSet: candidate.changeSet as Record<string, unknown> | undefined,
    idempotencyKey: candidate.idempotencyKey as string | undefined,
  };
}

function buildIdempotencyKey(req: ImpactPreviewRequest): string {
  if (req.idempotencyKey) {
    return req.idempotencyKey;
  }
  const changeSetPart = req.changeSet ? JSON.stringify(req.changeSet) : '';
  return `impactPreview:${req.exemptionBasisId}:${changeSetPart}`;
}

export function createImpactPreviewHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handler(req: unknown): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if ('ok' in validated) {
      return validated;
    }

    const idempotencyKey = buildIdempotencyKey(validated);

    try {
      const cached = await deps.idempotency.get(idempotencyKey);
      if (cached) {
        return { ok: true, data: cached };
      }

      const record = await deps.repo.findById(validated.exemptionBasisId);
      if (!record) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: `exemptionBasis ${validated.exemptionBasisId} not found`,
        };
      }

      const entityTypes = record.affectedEntityTypes;
      const affected = await deps.repo.listAffectedEntities(record.id, entityTypes);
      const impactLevel = IMPACT_LEVEL_BY_STATUS[record.status];

      const items: ImpactPreviewItem[] = affected.map((entity) => ({
        entityType: entity.entityType,
        entityId: entity.entityId,
        impactLevel,
        reason: `exemptionBasis ${record.code} is ${record.status}`,
      }));

      const response: ImpactPreviewResponse = {
        receiptId: newId(),
        idempotencyKey,
        resultKind: 'impactPreview',
        exemptionBasisId: record.id,
        totalAffected: items.length,
        items,
        generatedAt: now().toISOString(),
      };

      await deps.idempotency.set(idempotencyKey, response);
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export const handler = createImpactPreviewHandler({
  repo: {
    async findById(): Promise<ExemptionBasisRecord | null> {
      return null;
    },
    async listAffectedEntities(): Promise<Array<{ entityType: string; entityId: string }>> {
      return [];
    },
  },
  idempotency: {
    async get(): Promise<ImpactPreviewResponse | null> {
      return null;
    },
    async set(): Promise<void> {
      return;
    },
  },
});
