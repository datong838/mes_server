import { randomUUID } from 'node:crypto';

export type IssueReservedErrorCode =
  | 'INVALID_INPUT'
  | 'RESERVATION_NOT_FOUND'
  | 'INSUFFICIENT_RESERVED'
  | 'TENANT_MISMATCH'
  | 'WAREHOUSE_MISMATCH'
  | 'SKU_MISMATCH'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface IssueReservedRequest {
  readonly tenantId: string;
  readonly warehouseId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly reservationId: string;
  readonly idempotencyKey: string;
  readonly operatorId: string;
  readonly reason?: string;
}

export interface IssueReservedResponse {
  readonly issueId: string;
  readonly reservationId: string;
  readonly tenantId: string;
  readonly warehouseId: string;
  readonly sku: string;
  readonly issuedQuantity: number;
  readonly remainingReserved: number;
  readonly status: 'ISSUED';
  readonly idempotencyKey: string;
  readonly issuedAt: string;
}

export interface ReservationRecord {
  readonly reservationId: string;
  readonly tenantId: string;
  readonly warehouseId: string;
  readonly sku: string;
  reservedQuantity: number;
  issuedQuantity: number;
}

export interface IssueRecord {
  readonly issueId: string;
  readonly idempotencyKey: string;
  readonly reservationId: string;
  readonly tenantId: string;
  readonly warehouseId: string;
  readonly sku: string;
  readonly issuedQuantity: number;
  readonly remainingReserved: number;
  readonly operatorId: string;
  readonly reason: string | null;
  readonly issuedAt: string;
}

export interface InventoryRepo {
  findReservation(reservationId: string): Promise<ReservationRecord | undefined>;
  findIssueByIdempotencyKey(idempotencyKey: string): Promise<IssueRecord | undefined>;
  saveIssue(issue: IssueRecord): Promise<void>;
  updateReservation(reservation: ReservationRecord): Promise<void>;
}

export class InMemoryInventoryRepo implements InventoryRepo {
  private readonly reservations = new Map<string, ReservationRecord>();
  private readonly issues = new Map<string, IssueRecord>();

  constructor(initialReservations: readonly ReservationRecord[] = []) {
    for (const reservation of initialReservations) {
      this.reservations.set(reservation.reservationId, { ...reservation });
    }
  }

  async findReservation(reservationId: string): Promise<ReservationRecord | undefined> {
    const found = this.reservations.get(reservationId);
    return found === undefined ? undefined : { ...found };
  }

  async findIssueByIdempotencyKey(idempotencyKey: string): Promise<IssueRecord | undefined> {
    const found = this.issues.get(idempotencyKey);
    return found === undefined ? undefined : { ...found };
  }

  async saveIssue(issue: IssueRecord): Promise<void> {
    this.issues.set(issue.idempotencyKey, { ...issue });
  }

  async updateReservation(reservation: ReservationRecord): Promise<void> {
    this.reservations.set(reservation.reservationId, { ...reservation });
  }
}

export class IssueReservedError extends Error {
  readonly code: IssueReservedErrorCode;

  constructor(code: IssueReservedErrorCode, message: string) {
    super(message);
    this.name = 'IssueReservedError';
    this.code = code;
  }
}

export type ValidationResult =
  | { readonly ok: true; readonly value: IssueReservedRequest }
  | { readonly ok: false; readonly error: IssueReservedError };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function validateIssueReservedRequest(input: unknown): ValidationResult {
  if (input === null || typeof input !== 'object') {
    return {
      ok: false,
      error: new IssueReservedError('INVALID_INPUT', 'request body must be an object'),
    };
  }

  const raw = input as Record<string, unknown>;

  const tenantId = raw['tenantId'];
  const warehouseId = raw['warehouseId'];
  const sku = raw['sku'];
  const quantity = raw['quantity'];
  const reservationId = raw['reservationId'];
  const idempotencyKey = raw['idempotencyKey'];
  const operatorId = raw['operatorId'];
  const reason = raw['reason'];

  if (!isNonEmptyString(tenantId)) {
    return { ok: false, error: new IssueReservedError('INVALID_INPUT', 'tenantId is required') };
  }
  if (!isNonEmptyString(warehouseId)) {
    return { ok: false, error: new IssueReservedError('INVALID_INPUT', 'warehouseId is required') };
  }
  if (!isNonEmptyString(sku)) {
    return { ok: false, error: new IssueReservedError('INVALID_INPUT', 'sku is required') };
  }
  if (!isPositiveInteger(quantity)) {
    return {
      ok: false,
      error: new IssueReservedError('INVALID_INPUT', 'quantity must be a positive integer'),
    };
  }
  if (!isNonEmptyString(reservationId)) {
    return { ok: false, error: new IssueReservedError('INVALID_INPUT', 'reservationId is required') };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return { ok: false, error: new IssueReservedError('INVALID_INPUT', 'idempotencyKey is required') };
  }
  if (!isNonEmptyString(operatorId)) {
    return { ok: false, error: new IssueReservedError('INVALID_INPUT', 'operatorId is required') };
  }
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    return { ok: false, error: new IssueReservedError('INVALID_INPUT', 'reason must be a string') };
  }

  const value: IssueReservedRequest = {
    tenantId,
    warehouseId,
    sku,
    quantity,
    reservationId,
    idempotencyKey,
    operatorId,
    ...(typeof reason === 'string' ? { reason } : {}),
  };

  return { ok: true, value };
}

export interface IssueReservedDeps {
  readonly repo: InventoryRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export class IssueReservedService {
  private readonly repo: InventoryRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: IssueReservedDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  async issueReserved(request: IssueReservedRequest): Promise<IssueReservedResponse> {
    const existing = await this.repo.findIssueByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (
        existing.reservationId !== request.reservationId ||
        existing.tenantId !== request.tenantId ||
        existing.warehouseId !== request.warehouseId ||
        existing.sku !== request.sku ||
        existing.issuedQuantity !== request.quantity
      ) {
        throw new IssueReservedError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with different payload',
        );
      }
      return {
        issueId: existing.issueId,
        reservationId: existing.reservationId,
        tenantId: existing.tenantId,
        warehouseId: existing.warehouseId,
        sku: existing.sku,
        issuedQuantity: existing.issuedQuantity,
        remainingReserved: existing.remainingReserved,
        status: 'ISSUED',
        idempotencyKey: existing.idempotencyKey,
        issuedAt: existing.issuedAt,
      };
    }

    const reservation = await this.repo.findReservation(request.reservationId);
    if (reservation === undefined) {
      throw new IssueReservedError('RESERVATION_NOT_FOUND', 'reservation not found');
    }
    if (reservation.tenantId !== request.tenantId) {
      throw new IssueReservedError('TENANT_MISMATCH', 'tenant mismatch with reservation');
    }
    if (reservation.warehouseId !== request.warehouseId) {
      throw new IssueReservedError('WAREHOUSE_MISMATCH', 'warehouse mismatch with reservation');
    }
    if (reservation.sku !== request.sku) {
      throw new IssueReservedError('SKU_MISMATCH', 'sku mismatch with reservation');
    }

    const remainingBefore = reservation.reservedQuantity - reservation.issuedQuantity;
    if (request.quantity > remainingBefore) {
      throw new IssueReservedError(
        'INSUFFICIENT_RESERVED',
        `insufficient reserved quantity: requested ${request.quantity}, available ${remainingBefore}`,
      );
    }

    const issuedAt = this.now().toISOString();
    const remainingReserved = remainingBefore - request.quantity;
    const issue: IssueRecord = {
      issueId: this.newId(),
      idempotencyKey: request.idempotencyKey,
      reservationId: reservation.reservationId,
      tenantId: reservation.tenantId,
      warehouseId: reservation.warehouseId,
      sku: reservation.sku,
      issuedQuantity: request.quantity,
      remainingReserved,
      operatorId: request.operatorId,
      reason: request.reason ?? null,
      issuedAt,
    };

    reservation.issuedQuantity = reservation.issuedQuantity + request.quantity;

    await this.repo.saveIssue(issue);
    await this.repo.updateReservation(reservation);

    return {
      issueId: issue.issueId,
      reservationId: issue.reservationId,
      tenantId: issue.tenantId,
      warehouseId: issue.warehouseId,
      sku: issue.sku,
      issuedQuantity: issue.issuedQuantity,
      remainingReserved: issue.remainingReserved,
      status: 'ISSUED',
      idempotencyKey: issue.idempotencyKey,
      issuedAt: issue.issuedAt,
    };
  }
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: { readonly code: IssueReservedErrorCode; readonly message: string } };

export function createIssueReservedHandler(deps: IssueReservedDeps) {
  const service = new IssueReservedService(deps);

  return async function handleIssueReserved(
    input: unknown,
  ): Promise<HandlerResult<IssueReservedResponse>> {
    const validated = validateIssueReservedRequest(input);
    if ((validated as { ok?: unknown }).ok === false) {
      const failure = validated as { ok: false; error: IssueReservedError };
      return { ok: false, error: { code: failure.error.code, message: failure.error.message } };
    }
    const request = (validated as { ok: true; value: IssueReservedRequest }).value;

    try {
      const response = await service.issueReserved(request);
      return { ok: true, data: response };
    } catch (err) {
      if (err instanceof IssueReservedError) {
        return { ok: false, error: { code: err.code, message: err.message } };
      }
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export const apiId = 'inventory.issueReserved' as const;
