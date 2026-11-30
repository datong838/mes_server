import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'EQUIPMENT_NOT_FOUND'
  | 'QUALIFICATION_NOT_FOUND'
  | 'ALREADY_RESTRICTED'
  | 'INTERNAL_ERROR';

export interface RestrictQualificationRequest {
  equipmentId: string;
  qualificationId: string;
  reason: string;
  operatorId: string;
  requestId?: string;
}

export interface RestrictQualificationResponse {
  restrictionId: string;
  equipmentId: string;
  qualificationId: string;
  status: 'RESTRICTED';
  reason: string;
  operatorId: string;
  createdAt: string;
  idempotent: boolean;
}

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface EquipmentRecord {
  equipmentId: string;
  tenantId: string;
  active: boolean;
}

export interface QualificationRecord {
  qualificationId: string;
  tenantId: string;
  active: boolean;
}

export interface RestrictionRecord {
  restrictionId: string;
  equipmentId: string;
  qualificationId: string;
  status: 'RESTRICTED';
  reason: string;
  operatorId: string;
  createdAt: string;
  requestId: string;
}

export interface EquipmentRepo {
  findEquipment(equipmentId: string): Promise<EquipmentRecord | null>;
}

export interface QualificationRepo {
  findQualification(qualificationId: string): Promise<QualificationRecord | null>;
}

export interface RestrictionRepo {
  findByRequestId(requestId: string): Promise<RestrictionRecord | null>;
  findActiveRestriction(
    equipmentId: string,
    qualificationId: string,
  ): Promise<RestrictionRecord | null>;
  insert(record: RestrictionRecord): Promise<RestrictionRecord>;
}

export interface HandlerDeps {
  equipmentRepo: EquipmentRepo;
  qualificationRepo: QualificationRepo;
  restrictionRepo: RestrictionRepo;
  now?: () => Date;
  newId?: () => string;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const REASON_MAX = 512;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<RestrictQualificationRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.equipmentId) || !ID_PATTERN.test(raw.equipmentId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'equipmentId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'equipmentId' },
      },
    };
  }
  if (!isNonEmptyString(raw.qualificationId) || !ID_PATTERN.test(raw.qualificationId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'qualificationId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'qualificationId' },
      },
    };
  }
  if (!isNonEmptyString(raw.reason) || raw.reason.trim().length > REASON_MAX) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `reason is required and must be at most ${REASON_MAX} characters`,
        details: { field: 'reason' },
      },
    };
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required and must match ^[A-Za-z0-9_-]{1,64}$',
        details: { field: 'operatorId' },
      },
    };
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'requestId must be a non-empty string when provided',
        details: { field: 'requestId' },
      },
    };
  }

  return {
    ok: true,
    data: {
      equipmentId: raw.equipmentId,
      qualificationId: raw.qualificationId,
      reason: raw.reason.trim(),
      operatorId: raw.operatorId,
      requestId: raw.requestId,
    },
  };
}

function toResponse(record: RestrictionRecord, idempotent: boolean): RestrictQualificationResponse {
  return {
    restrictionId: record.restrictionId,
    equipmentId: record.equipmentId,
    qualificationId: record.qualificationId,
    status: record.status,
    reason: record.reason,
    operatorId: record.operatorId,
    createdAt: record.createdAt,
    idempotent,
  };
}

export async function restrictQualification(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RestrictQualificationResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const requestId = req.requestId ?? newId();

  try {
    const existingByRequest = await deps.restrictionRepo.findByRequestId(requestId);
    if (existingByRequest) {
      return { ok: true, data: toResponse(existingByRequest, true) };
    }

    const equipment = await deps.equipmentRepo.findEquipment(req.equipmentId);
    if (!equipment || !equipment.active) {
      return {
        ok: false,
        error: {
          code: 'EQUIPMENT_NOT_FOUND',
          message: `equipment ${req.equipmentId} not found or inactive`,
          details: { equipmentId: req.equipmentId },
        },
      };
    }

    const qualification = await deps.qualificationRepo.findQualification(req.qualificationId);
    if (!qualification || !qualification.active) {
      return {
        ok: false,
        error: {
          code: 'QUALIFICATION_NOT_FOUND',
          message: `qualification ${req.qualificationId} not found or inactive`,
          details: { qualificationId: req.qualificationId },
        },
      };
    }

    if (equipment.tenantId !== qualification.tenantId) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'equipment and qualification belong to different tenants',
          details: {
            equipmentTenantId: equipment.tenantId,
            qualificationTenantId: qualification.tenantId,
          },
        },
      };
    }

    const active = await deps.restrictionRepo.findActiveRestriction(
      req.equipmentId,
      req.qualificationId,
    );
    if (active) {
      return { ok: true, data: toResponse(active, true) };
    }

    const record: RestrictionRecord = {
      restrictionId: newId(),
      equipmentId: req.equipmentId,
      qualificationId: req.qualificationId,
      status: 'RESTRICTED',
      reason: req.reason,
      operatorId: req.operatorId,
      createdAt: now().toISOString(),
      requestId,
    };

    const inserted = await deps.restrictionRepo.insert(record);
    return { ok: true, data: toResponse(inserted, false) };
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

export default restrictQualification;
