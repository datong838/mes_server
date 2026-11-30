import { randomUUID } from 'node:crypto';

export type HedgeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HedgeError {
  code: HedgeErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface AllocateCloseLegsRequest {
  hedgeId: string;
  closeLegIds: string[];
  idempotencyKey: string;
  operatorId?: string;
}

export interface CloseLegAllocation {
  closeLegId: string;
  hedgeId: string;
  allocatedQty: number;
  allocationId: string;
}

export interface AllocateCloseLegsResponse {
  hedgeId: string;
  allocations: CloseLegAllocation[];
  idempotencyKey: string;
  replayed: boolean;
}

export interface CloseLegRecord {
  closeLegId: string;
  hedgeId: string;
  qty: number;
  status: 'OPEN' | 'ALLOCATED' | 'CLOSED';
}

export interface AllocationRecord {
  allocationId: string;
  hedgeId: string;
  closeLegId: string;
  allocatedQty: number;
  idempotencyKey: string;
}

export interface HedgeRepo {
  findCloseLeg(closeLegId: string): Promise<CloseLegRecord | null>;
  listAllocationsByIdempotencyKey(idempotencyKey: string): Promise<AllocationRecord[]>;
  saveAllocations(records: AllocationRecord[]): Promise<void>;
}

export interface HandlerDeps {
  repo: HedgeRepo;
  newId?: () => string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HedgeError };

export function isHedgeError<T>(v: T | HedgeError): v is HedgeError {
  if (v == null || typeof v !== 'object') {
    return false;
  }
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function fail(code: HedgeErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  const error: HedgeError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<AllocateCloseLegsRequest> {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw['hedgeId'])) {
    return fail('INVALID_ARGUMENT', 'hedgeId is required');
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  const closeLegIdsRaw = raw['closeLegIds'];
  if (!Array.isArray(closeLegIdsRaw) || closeLegIdsRaw.length === 0) {
    return fail('INVALID_ARGUMENT', 'closeLegIds must be a non-empty array');
  }
  const closeLegIds: string[] = [];
  const seen = new Set<string>();
  for (const item of closeLegIdsRaw) {
    if (!isNonEmptyString(item)) {
      return fail('INVALID_ARGUMENT', 'closeLegIds must contain non-empty strings');
    }
    if (seen.has(item)) {
      return fail('INVALID_ARGUMENT', 'closeLegIds must not contain duplicates', { closeLegId: item });
    }
    seen.add(item);
    closeLegIds.push(item);
  }
  const operatorIdRaw = raw['operatorId'];
  if (operatorIdRaw !== undefined && !isNonEmptyString(operatorIdRaw)) {
    return fail('INVALID_ARGUMENT', 'operatorId must be a non-empty string when provided');
  }
  const request: AllocateCloseLegsRequest = {
    hedgeId: raw['hedgeId'],
    closeLegIds,
    idempotencyKey: raw['idempotencyKey'],
  };
  if (operatorIdRaw !== undefined) {
    request.operatorId = operatorIdRaw;
  }
  return { ok: true, value: request };
}

export async function allocateCloseLegs(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<AllocateCloseLegsResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const newId = deps.newId ?? randomUUID;

  try {
    const existing = await deps.repo.listAllocationsByIdempotencyKey(req.idempotencyKey);
    if (existing.length > 0) {
      const allocations: CloseLegAllocation[] = existing.map((rec) => ({
        closeLegId: rec.closeLegId,
        hedgeId: rec.hedgeId,
        allocatedQty: rec.allocatedQty,
        allocationId: rec.allocationId,
      }));
      return {
        ok: true,
        value: {
          hedgeId: req.hedgeId,
          allocations,
          idempotencyKey: req.idempotencyKey,
          replayed: true,
        },
      };
    }

    const pending: AllocationRecord[] = [];
    for (const closeLegId of req.closeLegIds) {
      const leg = await deps.repo.findCloseLeg(closeLegId);
      if (leg == null) {
        return fail('NOT_FOUND', 'close leg not found', { closeLegId });
      }
      if (leg.hedgeId !== req.hedgeId) {
        return fail('CONFLICT', 'close leg belongs to another hedge', {
          closeLegId,
          expectedHedgeId: req.hedgeId,
          actualHedgeId: leg.hedgeId,
        });
      }
      if (leg.status !== 'OPEN') {
        return fail('CONFLICT', 'close leg is not open for allocation', {
          closeLegId,
          status: leg.status,
        });
      }
      if (!(leg.qty > 0)) {
        return fail('CONFLICT', 'close leg has no allocatable quantity', { closeLegId });
      }
      pending.push({
        allocationId: newId(),
        hedgeId: req.hedgeId,
        closeLegId,
        allocatedQty: leg.qty,
        idempotencyKey: req.idempotencyKey,
      });
    }

    await deps.repo.saveAllocations(pending);

    const allocations: CloseLegAllocation[] = pending.map((rec) => ({
      closeLegId: rec.closeLegId,
      hedgeId: rec.hedgeId,
      allocatedQty: rec.allocatedQty,
      allocationId: rec.allocationId,
    }));

    return {
      ok: true,
      value: {
        hedgeId: req.hedgeId,
        allocations,
        idempotencyKey: req.idempotencyKey,
        replayed: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL', message);
  }
}

export function createInMemoryHedgeRepo(seed: CloseLegRecord[] = []): HedgeRepo {
  const legs = new Map<string, CloseLegRecord>();
  for (const leg of seed) {
    legs.set(leg.closeLegId, { ...leg });
  }
  const allocations: AllocationRecord[] = [];
  return {
    async findCloseLeg(closeLegId: string): Promise<CloseLegRecord | null> {
      const found = legs.get(closeLegId);
      return found === undefined ? null : { ...found };
    },
    async listAllocationsByIdempotencyKey(idempotencyKey: string): Promise<AllocationRecord[]> {
      return allocations
        .filter((rec) => rec.idempotencyKey === idempotencyKey)
        .map((rec) => ({ ...rec }));
    },
    async saveAllocations(records: AllocationRecord[]): Promise<void> {
      for (const rec of records) {
        allocations.push({ ...rec });
        const leg = legs.get(rec.closeLegId);
        if (leg !== undefined) {
          leg.status = 'ALLOCATED';
        }
      }
    },
  };
}
