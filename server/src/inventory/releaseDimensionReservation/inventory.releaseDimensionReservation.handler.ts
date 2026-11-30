import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RESERVATION_NOT_FOUND'
  | 'RESERVATION_ALREADY_RELEASED'
  | 'DIMENSION_MISMATCH'
  | 'INTERNAL_ERROR';

export interface ReleaseDimensionReservationRequest {
  reservationId: string;
  dimension: string;
  quantity: number;
  reason?: string;
  idempotencyKey: string;
}

export interface ReleaseDimensionReservationResponse {
  reservationId: string;
  dimension: string;
  releasedQuantity: number;
  remainingQuantity: number;
  status: 'RELEASED' | 'PARTIALLY_RELEASED';
  releasedAt: string;
}

export interface ReservationRecord {
  reservationId: string;
  dimension: string;
  reservedQuantity: number;
  releasedQuantity: number;
  status: 'ACTIVE' | 'RELEASED' | 'PARTIALLY_RELEASED';
  updatedAt: string;
}

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  response: ReleaseDimensionReservationResponse;
}

export interface ReservationRepo {
  findById(reservationId: string): Promise<ReservationRecord | null>;
  save(record: ReservationRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface HandlerDeps {
  reservationRepo: ReservationRepo;
  idempotencyRepo: IdempotencyRepo;
  now?: () => Date;
}

export type HandlerResult =
  | { ok: true; data: ReleaseDimensionReservationResponse }
  | { ok: false; code: ErrorCode; message: string };

const DIMENSION_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): { ok: true; value: ReleaseDimensionReservationRequest } | { ok: false; message: string } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.reservationId)) {
    return { ok: false, message: 'reservationId is required' };
  }
  if (!isNonEmptyString(raw.dimension) || !DIMENSION_PATTERN.test(raw.dimension)) {
    return { ok: false, message: 'dimension is invalid' };
  }
  if (typeof raw.quantity !== 'number' || !Number.isFinite(raw.quantity) || raw.quantity <= 0) {
    return { ok: false, message: 'quantity must be a positive number' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, message: 'idempotencyKey is required' };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return { ok: false, message: 'reason must be a string when provided' };
  }
  return {
    ok: true,
    value: {
      reservationId: raw.reservationId,
      dimension: raw.dimension,
      quantity: raw.quantity,
      reason: raw.reason as string | undefined,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

function hashRequest(req: ReleaseDimensionReservationRequest): string {
  return [req.reservationId, req.dimension, String(req.quantity), req.reason ?? ''].join('|');
}

function roundQuantity(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function createReleaseDimensionReservationHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());

  return async function releaseDimensionReservation(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: validated.message };
    }
    const req = validated.value;
    const requestHash = hashRequest(req);

    try {
      const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          return {
            ok: false,
            code: 'INVALID_ARGUMENT',
            message: 'idempotencyKey reused with different payload',
          };
        }
        return { ok: true, data: existing.response };
      }

      const reservation = await deps.reservationRepo.findById(req.reservationId);
      if (!reservation) {
        return { ok: false, code: 'RESERVATION_NOT_FOUND', message: 'reservation not found' };
      }
      if (reservation.dimension !== req.dimension) {
        return { ok: false, code: 'DIMENSION_MISMATCH', message: 'dimension does not match reservation' };
      }
      if (reservation.status === 'RELEASED') {
        return { ok: false, code: 'RESERVATION_ALREADY_RELEASED', message: 'reservation already fully released' };
      }

      const remainingBefore = roundQuantity(reservation.reservedQuantity - reservation.releasedQuantity);
      if (req.quantity > remainingBefore) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: `quantity exceeds remaining reserved quantity ${remainingBefore}`,
        };
      }

      const releasedQuantity = roundQuantity(reservation.releasedQuantity + req.quantity);
      const remainingQuantity = roundQuantity(reservation.reservedQuantity - releasedQuantity);
      const status: ReservationRecord['status'] = remainingQuantity === 0 ? 'RELEASED' : 'PARTIALLY_RELEASED';
      const releasedAt = now().toISOString();

      const updated: ReservationRecord = {
        ...reservation,
        releasedQuantity,
        status,
        updatedAt: releasedAt,
      };
      await deps.reservationRepo.save(updated);

      const response: ReleaseDimensionReservationResponse = {
        reservationId: reservation.reservationId,
        dimension: reservation.dimension,
        releasedQuantity: req.quantity,
        remainingQuantity,
        status,
        releasedAt,
      };

      await deps.idempotencyRepo.save({ key: req.idempotencyKey, requestHash, response });
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export class InMemoryReservationRepo implements ReservationRepo {
  private readonly store = new Map<string, ReservationRecord>();

  constructor(seed: ReservationRecord[] = []) {
    for (const record of seed) {
      this.store.set(record.reservationId, { ...record });
    }
  }

  async findById(reservationId: string): Promise<ReservationRecord | null> {
    const found = this.store.get(reservationId);
    return found ? { ...found } : null;
  }

  async save(record: ReservationRecord): Promise<void> {
    this.store.set(record.reservationId, { ...record });
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, IdempotencyRecord>();

  async find(key: string): Promise<IdempotencyRecord | null> {
    const found = this.store.get(key);
    return found ? { ...found, response: { ...found.response } } : null;
  }

  async save(record: IdempotencyRecord): Promise<void> {
    this.store.set(record.key, { ...record, response: { ...record.response } });
  }
}

export function newReservationId(): string {
  return randomUUID();
}
