import { randomUUID } from 'node:crypto';

export interface ReassignUseCostRequest {
  tenantId: string;
  materialId: string;
  fromCostCenterId: string;
  toCostCenterId: string;
  reason?: string;
  requestId?: string;
}

export interface ReassignUseCostResult {
  reassignmentId: string;
  tenantId: string;
  materialId: string;
  fromCostCenterId: string;
  toCostCenterId: string;
  reason: string | null;
  status: 'applied';
  appliedAt: string;
}

export type HandlerErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface MaterialCostRecord {
  tenantId: string;
  materialId: string;
  costCenterId: string;
}

export interface ReassignmentRecord {
  reassignmentId: string;
  tenantId: string;
  materialId: string;
  fromCostCenterId: string;
  toCostCenterId: string;
  reason: string | null;
  status: 'applied';
  appliedAt: string;
  requestId: string | null;
}

export interface MaterialRepo {
  findMaterialCost(
    tenantId: string,
    materialId: string,
  ): Promise<MaterialCostRecord | null>;
  findReassignmentByRequestId(
    tenantId: string,
    requestId: string,
  ): Promise<ReassignmentRecord | null>;
  applyReassignment(record: ReassignmentRecord): Promise<ReassignmentRecord>;
}

export interface HandlerDeps {
  repo: MaterialRepo;
  newId?: () => string;
  now?: () => Date;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isHandlerError<T>(value: T | HandlerError): value is HandlerError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

function validate(
  input: unknown,
): ReassignUseCostRequest | HandlerError {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_INPUT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { code: 'INVALID_INPUT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.materialId)) {
    return { code: 'INVALID_INPUT', message: 'materialId is required' };
  }
  if (!isNonEmptyString(raw.fromCostCenterId)) {
    return { code: 'INVALID_INPUT', message: 'fromCostCenterId is required' };
  }
  if (!isNonEmptyString(raw.toCostCenterId)) {
    return { code: 'INVALID_INPUT', message: 'toCostCenterId is required' };
  }
  if (raw.fromCostCenterId === raw.toCostCenterId) {
    return {
      code: 'INVALID_INPUT',
      message: 'fromCostCenterId and toCostCenterId must differ',
    };
  }
  if (raw.reason != null && typeof raw.reason !== 'string') {
    return { code: 'INVALID_INPUT', message: 'reason must be a string' };
  }
  if (raw.requestId != null && !isNonEmptyString(raw.requestId)) {
    return { code: 'INVALID_INPUT', message: 'requestId must be a non-empty string' };
  }
  return {
    tenantId: raw.tenantId,
    materialId: raw.materialId,
    fromCostCenterId: raw.fromCostCenterId,
    toCostCenterId: raw.toCostCenterId,
    reason: typeof raw.reason === 'string' ? raw.reason : undefined,
    requestId: typeof raw.requestId === 'string' ? raw.requestId : undefined,
  };
}

export function createReassignUseCostHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function reassignUseCost(
    input: unknown,
  ): Promise<HandlerResult<ReassignUseCostResult>> {
    const validated = validate(input);
    if (isHandlerError(validated)) {
      return { ok: false, error: validated };
    }
    const req = validated;

    try {
      if (req.requestId != null) {
        const existing = await deps.repo.findReassignmentByRequestId(
          req.tenantId,
          req.requestId,
        );
        if (existing != null) {
          return {
            ok: true,
            data: {
              reassignmentId: existing.reassignmentId,
              tenantId: existing.tenantId,
              materialId: existing.materialId,
              fromCostCenterId: existing.fromCostCenterId,
              toCostCenterId: existing.toCostCenterId,
              reason: existing.reason,
              status: existing.status,
              appliedAt: existing.appliedAt,
            },
          };
        }
      }

      const cost = await deps.repo.findMaterialCost(
        req.tenantId,
        req.materialId,
      );
      if (cost == null) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `material ${req.materialId} not found for tenant ${req.tenantId}`,
          },
        };
      }
      if (cost.costCenterId !== req.fromCostCenterId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'material is not currently assigned to fromCostCenterId',
            details: {
              currentCostCenterId: cost.costCenterId,
              expectedCostCenterId: req.fromCostCenterId,
            },
          },
        };
      }

      const record: ReassignmentRecord = {
        reassignmentId: newId(),
        tenantId: req.tenantId,
        materialId: req.materialId,
        fromCostCenterId: req.fromCostCenterId,
        toCostCenterId: req.toCostCenterId,
        reason: req.reason ?? null,
        status: 'applied',
        appliedAt: now().toISOString(),
        requestId: req.requestId ?? null,
      };

      const saved = await deps.repo.applyReassignment(record);

      return {
        ok: true,
        data: {
          reassignmentId: saved.reassignmentId,
          tenantId: saved.tenantId,
          materialId: saved.materialId,
          fromCostCenterId: saved.fromCostCenterId,
          toCostCenterId: saved.toCostCenterId,
          reason: saved.reason,
          status: saved.status,
          appliedAt: saved.appliedAt,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        ok: false,
        error: { code: 'INTERNAL', message },
      };
    }
  };
}

export type ReassignUseCostHandler = ReturnType<
  typeof createReassignUseCostHandler
>;
