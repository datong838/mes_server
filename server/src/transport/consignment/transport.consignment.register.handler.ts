import { randomUUID } from 'node:crypto';

export type ConsignmentStatus = 'draft' | 'registered' | 'cancelled';

export interface ConsignmentRegisterRequest {
  consignmentNo: string;
  carrierCode: string;
  originCode: string;
  destinationCode: string;
  cargoName: string;
  weightKg: number;
  volumeM3?: number;
  pieces: number;
  shipperName: string;
  consigneeName: string;
  requestedPickupAt?: string;
  remark?: string;
}

export interface ConsignmentRecord {
  id: string;
  consignmentNo: string;
  carrierCode: string;
  originCode: string;
  destinationCode: string;
  cargoName: string;
  weightKg: number;
  volumeM3: number | null;
  pieces: number;
  shipperName: string;
  consigneeName: string;
  requestedPickupAt: string | null;
  remark: string | null;
  status: ConsignmentStatus;
  createdAt: string;
}

export interface ConsignmentRegisterResponse {
  id: string;
  consignmentNo: string;
  status: ConsignmentStatus;
  createdAt: string;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'DUPLICATE_CONSIGNMENT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, string>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ConsignmentRepo {
  findByConsignmentNo(consignmentNo: string): Promise<ConsignmentRecord | null>;
  insert(record: ConsignmentRecord): Promise<ConsignmentRecord>;
}

export interface HandlerDeps {
  repo: ConsignmentRepo;
  newId?: () => string;
  now?: () => Date;
}

const CONSIGNMENT_NO_PATTERN = /^[A-Z0-9][A-Z0-9-]{3,31}$/;
const CODE_PATTERN = /^[A-Z0-9_]{2,16}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPositiveInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value > 0;
}

function isIsoDateString(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false;
  }
  const ts = Date.parse(value);
  return Number.isFinite(ts);
}

function fail(code: ErrorCode, message: string, details?: Record<string, string>): HandlerResult<never> {
  const error: HandlerError = details ? { code, message, details } : { code, message };
  return { ok: false, error };
}

interface ValidatedInput {
  consignmentNo: string;
  carrierCode: string;
  originCode: string;
  destinationCode: string;
  cargoName: string;
  weightKg: number;
  volumeM3: number | null;
  pieces: number;
  shipperName: string;
  consigneeName: string;
  requestedPickupAt: string | null;
  remark: string | null;
}

function validate(input: ConsignmentRegisterRequest): HandlerResult<ValidatedInput> {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }

  const details: Record<string, string> = {};

  if (!isNonEmptyString(input.consignmentNo)) {
    details.consignmentNo = 'required non-empty string';
  } else if (!CONSIGNMENT_NO_PATTERN.test(input.consignmentNo)) {
    details.consignmentNo = 'must match ^[A-Z0-9][A-Z0-9-]{3,31}$';
  }

  if (!isNonEmptyString(input.carrierCode)) {
    details.carrierCode = 'required non-empty string';
  } else if (!CODE_PATTERN.test(input.carrierCode)) {
    details.carrierCode = 'must match ^[A-Z0-9_]{2,16}$';
  }

  if (!isNonEmptyString(input.originCode)) {
    details.originCode = 'required non-empty string';
  } else if (!CODE_PATTERN.test(input.originCode)) {
    details.originCode = 'must match ^[A-Z0-9_]{2,16}$';
  }

  if (!isNonEmptyString(input.destinationCode)) {
    details.destinationCode = 'required non-empty string';
  } else if (!CODE_PATTERN.test(input.destinationCode)) {
    details.destinationCode = 'must match ^[A-Z0-9_]{2,16}$';
  }

  if (!isNonEmptyString(input.cargoName)) {
    details.cargoName = 'required non-empty string';
  }

  if (!isFiniteNumber(input.weightKg) || input.weightKg <= 0) {
    details.weightKg = 'required positive number';
  }

  if (input.volumeM3 !== undefined && input.volumeM3 !== null) {
    if (!isFiniteNumber(input.volumeM3) || input.volumeM3 < 0) {
      details.volumeM3 = 'must be a non-negative number when provided';
    }
  }

  if (!isPositiveInteger(input.pieces)) {
    details.pieces = 'required positive integer';
  }

  if (!isNonEmptyString(input.shipperName)) {
    details.shipperName = 'required non-empty string';
  }

  if (!isNonEmptyString(input.consigneeName)) {
    details.consigneeName = 'required non-empty string';
  }

  if (input.requestedPickupAt !== undefined && input.requestedPickupAt !== null) {
    if (!isIsoDateString(input.requestedPickupAt)) {
      details.requestedPickupAt = 'must be an ISO-8601 date string';
    }
  }

  if (input.remark !== undefined && input.remark !== null && typeof input.remark !== 'string') {
    details.remark = 'must be a string when provided';
  }

  if (Object.keys(details).length > 0) {
    return fail('MISSING_FIELD', 'invalid consignment register payload', details);
  }

  const volumeM3 =
    input.volumeM3 === undefined || input.volumeM3 === null ? null : input.volumeM3;
  const requestedPickupAt =
    input.requestedPickupAt === undefined || input.requestedPickupAt === null
      ? null
      : new Date(input.requestedPickupAt).toISOString();
  const remark =
    input.remark === undefined || input.remark === null || input.remark.trim().length === 0
      ? null
      : input.remark.trim();

  return {
    ok: true,
    data: {
      consignmentNo: input.consignmentNo.trim(),
      carrierCode: input.carrierCode.trim(),
      originCode: input.originCode.trim(),
      destinationCode: input.destinationCode.trim(),
      cargoName: input.cargoName.trim(),
      weightKg: input.weightKg,
      volumeM3,
      pieces: input.pieces,
      shipperName: input.shipperName.trim(),
      consigneeName: input.consigneeName.trim(),
      requestedPickupAt,
      remark,
    },
  };
}

export async function registerConsignment(
  input: ConsignmentRegisterRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<ConsignmentRegisterResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    const existing = await deps.repo.findByConsignmentNo(validated.data.consignmentNo);
    if (existing !== null) {
      return {
        ok: true,
        data: {
          id: existing.id,
          consignmentNo: existing.consignmentNo,
          status: existing.status,
          createdAt: existing.createdAt,
          idempotent: true,
        },
      };
    }

    const createdAt = now().toISOString();
    const record: ConsignmentRecord = {
      id: newId(),
      consignmentNo: validated.data.consignmentNo,
      carrierCode: validated.data.carrierCode,
      originCode: validated.data.originCode,
      destinationCode: validated.data.destinationCode,
      cargoName: validated.data.cargoName,
      weightKg: validated.data.weightKg,
      volumeM3: validated.data.volumeM3,
      pieces: validated.data.pieces,
      shipperName: validated.data.shipperName,
      consigneeName: validated.data.consigneeName,
      requestedPickupAt: validated.data.requestedPickupAt,
      remark: validated.data.remark,
      status: 'registered',
      createdAt,
    };

    const inserted = await deps.repo.insert(record);

    return {
      ok: true,
      data: {
        id: inserted.id,
        consignmentNo: inserted.consignmentNo,
        status: inserted.status,
        createdAt: inserted.createdAt,
        idempotent: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected repository failure';
    return fail('INTERNAL_ERROR', message);
  }
}

export function createInMemoryConsignmentRepo(): ConsignmentRepo {
  const store = new Map<string, ConsignmentRecord>();
  return {
    async findByConsignmentNo(consignmentNo: string): Promise<ConsignmentRecord | null> {
      const found = store.get(consignmentNo);
      return found === undefined ? null : { ...found };
    },
    async insert(record: ConsignmentRecord): Promise<ConsignmentRecord> {
      const existing = store.get(record.consignmentNo);
      if (existing !== undefined) {
        throw new Error(`duplicate consignmentNo: ${record.consignmentNo}`);
      }
      store.set(record.consignmentNo, { ...record });
      return { ...record };
    },
  };
}
