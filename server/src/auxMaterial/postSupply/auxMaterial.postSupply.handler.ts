export type AuxMaterialSupplyStatus = 'POSTED' | 'DUPLICATE';

export interface AuxMaterialPostSupplyRequest {
  readonly tenantId: string;
  readonly materialId: string;
  readonly supplyOrderNo: string;
  readonly quantity: number;
  readonly unit: string;
  readonly supplierId: string;
  readonly postedAt: string;
  readonly idempotencyKey: string;
  readonly remark?: string;
}

export interface AuxMaterialPostSupplyResponse {
  readonly supplyId: string;
  readonly status: AuxMaterialSupplyStatus;
  readonly materialId: string;
  readonly supplyOrderNo: string;
  readonly quantity: number;
  readonly unit: string;
  readonly supplierId: string;
  readonly postedAt: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export type AuxMaterialPostSupplyErrorCode =
  | 'INVALID_INPUT'
  | 'MISSING_FIELD'
  | 'INVALID_QUANTITY'
  | 'INVALID_TIMESTAMP'
  | 'CONFLICT'
  | 'INTERNAL_ERROR';

export interface AuxMaterialPostSupplyError {
  readonly code: AuxMaterialPostSupplyErrorCode;
  readonly message: string;
  readonly field?: string;
}

export type AuxMaterialPostSupplyResult =
  | { readonly ok: true; readonly data: AuxMaterialPostSupplyResponse }
  | { readonly ok: false; readonly error: AuxMaterialPostSupplyError };

export interface AuxMaterialSupplyRecord {
  readonly supplyId: string;
  readonly tenantId: string;
  readonly materialId: string;
  readonly supplyOrderNo: string;
  readonly quantity: number;
  readonly unit: string;
  readonly supplierId: string;
  readonly postedAt: string;
  readonly idempotencyKey: string;
  readonly remark: string | null;
  readonly createdAt: string;
}

export interface AuxMaterialSupplyRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AuxMaterialSupplyRecord | null>;
  insert(record: AuxMaterialSupplyRecord): Promise<AuxMaterialSupplyRecord>;
}

export interface AuxMaterialPostSupplyDeps {
  readonly repo: AuxMaterialSupplyRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(
  code: AuxMaterialPostSupplyErrorCode,
  message: string,
  field?: string,
): AuxMaterialPostSupplyResult {
  const error: AuxMaterialPostSupplyError =
    field === undefined ? { code, message } : { code, message, field };
  return { ok: false, error };
}

function validate(
  input: unknown,
): AuxMaterialPostSupplyResult | AuxMaterialPostSupplyRequest {
  if (!isPlainObject(input)) {
    return fail('INVALID_INPUT', 'input must be an object');
  }

  const required: ReadonlyArray<keyof AuxMaterialPostSupplyRequest> = [
    'tenantId',
    'materialId',
    'supplyOrderNo',
    'unit',
    'supplierId',
    'postedAt',
    'idempotencyKey',
  ];

  for (const field of required) {
    const value = input[field];
    if (!isNonEmptyString(value)) {
      return fail('MISSING_FIELD', `field ${field} is required`, field);
    }
  }

  const quantityRaw = input['quantity'];
  if (typeof quantityRaw !== 'number' || !Number.isFinite(quantityRaw)) {
    return fail('INVALID_QUANTITY', 'quantity must be a finite number', 'quantity');
  }
  if (quantityRaw <= 0) {
    return fail('INVALID_QUANTITY', 'quantity must be greater than 0', 'quantity');
  }

  const postedAtRaw = input['postedAt'];
  if (typeof postedAtRaw !== 'string' || Number.isNaN(Date.parse(postedAtRaw))) {
    return fail('INVALID_TIMESTAMP', 'postedAt must be a valid ISO timestamp', 'postedAt');
  }

  const remarkRaw = input['remark'];
  if (remarkRaw !== undefined && typeof remarkRaw !== 'string') {
    return fail('INVALID_INPUT', 'remark must be a string when provided', 'remark');
  }

  const request: AuxMaterialPostSupplyRequest = {
    tenantId: input['tenantId'] as string,
    materialId: input['materialId'] as string,
    supplyOrderNo: input['supplyOrderNo'] as string,
    quantity: quantityRaw,
    unit: input['unit'] as string,
    supplierId: input['supplierId'] as string,
    postedAt: postedAtRaw,
    idempotencyKey: input['idempotencyKey'] as string,
    ...(remarkRaw === undefined ? {} : { remark: remarkRaw }),
  };

  return request;
}

function toResponse(
  record: AuxMaterialSupplyRecord,
  status: AuxMaterialSupplyStatus,
): AuxMaterialPostSupplyResponse {
  return {
    supplyId: record.supplyId,
    status,
    materialId: record.materialId,
    supplyOrderNo: record.supplyOrderNo,
    quantity: record.quantity,
    unit: record.unit,
    supplierId: record.supplierId,
    postedAt: record.postedAt,
    idempotencyKey: record.idempotencyKey,
    createdAt: record.createdAt,
  };
}

export async function postSupply(
  input: unknown,
  deps: AuxMaterialPostSupplyDeps,
): Promise<AuxMaterialPostSupplyResult> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as AuxMaterialPostSupplyResult;
  }
  const request = validated as AuxMaterialPostSupplyRequest;

  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => `sup_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);

  try {
    const existing = await deps.repo.findByIdempotencyKey(
      request.tenantId,
      request.idempotencyKey,
    );
    if (existing !== null) {
      return { ok: true, data: toResponse(existing, 'DUPLICATE') };
    }

    const createdAt = now().toISOString();
    const record: AuxMaterialSupplyRecord = {
      supplyId: newId(),
      tenantId: request.tenantId,
      materialId: request.materialId,
      supplyOrderNo: request.supplyOrderNo,
      quantity: request.quantity,
      unit: request.unit,
      supplierId: request.supplierId,
      postedAt: request.postedAt,
      idempotencyKey: request.idempotencyKey,
      remark: request.remark === undefined ? null : request.remark,
      createdAt,
    };

    const inserted = await deps.repo.insert(record);
    return { ok: true, data: toResponse(inserted, 'POSTED') };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected repository failure';
    return fail('INTERNAL_ERROR', message);
  }
}

export function createInMemoryAuxMaterialSupplyRepo(): AuxMaterialSupplyRepo {
  const store = new Map<string, AuxMaterialSupplyRecord>();
  const keyOf = (tenantId: string, idempotencyKey: string): string =>
    `${tenantId}::${idempotencyKey}`;

  return {
    async findByIdempotencyKey(
      tenantId: string,
      idempotencyKey: string,
    ): Promise<AuxMaterialSupplyRecord | null> {
      const found = store.get(keyOf(tenantId, idempotencyKey));
      return found === undefined ? null : found;
    },
    async insert(record: AuxMaterialSupplyRecord): Promise<AuxMaterialSupplyRecord> {
      const key = keyOf(record.tenantId, record.idempotencyKey);
      const existing = store.get(key);
      if (existing !== undefined) {
        return existing;
      }
      store.set(key, record);
      return record;
    },
  };
}
