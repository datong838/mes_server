import { randomUUID } from 'node:crypto';

export type DeclineResponsibilityRequest = {
  improvementId: string;
  responsibilityId: string;
  operatorId: string;
  reason: string;
  idempotencyKey: string;
};

export type DeclineResponsibilityResponse = {
  improvementId: string;
  responsibilityId: string;
  status: 'DECLINED';
  declinedAt: string;
  idempotencyKey: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export type ResponsibilityRecord = {
  improvementId: string;
  responsibilityId: string;
  status: 'PENDING' | 'DECLINED';
  declinedAt: string | null;
  idempotencyKey: string | null;
};

export interface ResponsibilityRepo {
  findById(
    improvementId: string,
    responsibilityId: string,
  ): Promise<ResponsibilityRecord | null>;
  findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ResponsibilityRecord | null>;
  markDeclined(
    improvementId: string,
    responsibilityId: string,
    declinedAt: string,
    idempotencyKey: string,
  ): Promise<ResponsibilityRecord>;
}

export class InMemoryResponsibilityRepo implements ResponsibilityRepo {
  private readonly records = new Map<string, ResponsibilityRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  constructor(seed: ResponsibilityRecord[] = []) {
    for (const record of seed) {
      this.records.set(this.key(record.improvementId, record.responsibilityId), {
        ...record,
      });
      if (record.idempotencyKey) {
        this.byIdempotencyKey.set(
          record.idempotencyKey,
          this.key(record.improvementId, record.responsibilityId),
        );
      }
    }
  }

  private key(improvementId: string, responsibilityId: string): string {
    return `${improvementId}::${responsibilityId}`;
  }

  async findById(
    improvementId: string,
    responsibilityId: string,
  ): Promise<ResponsibilityRecord | null> {
    const found = this.records.get(this.key(improvementId, responsibilityId));
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ResponsibilityRecord | null> {
    const recordKey = this.byIdempotencyKey.get(idempotencyKey);
    if (!recordKey) {
      return null;
    }
    const found = this.records.get(recordKey);
    return found ? { ...found } : null;
  }

  async markDeclined(
    improvementId: string,
    responsibilityId: string,
    declinedAt: string,
    idempotencyKey: string,
  ): Promise<ResponsibilityRecord> {
    const recordKey = this.key(improvementId, responsibilityId);
    const existing = this.records.get(recordKey);
    if (!existing) {
      throw new Error('NOT_FOUND: responsibility record missing');
    }
    const updated: ResponsibilityRecord = {
      ...existing,
      status: 'DECLINED',
      declinedAt,
      idempotencyKey,
    };
    this.records.set(recordKey, updated);
    this.byIdempotencyKey.set(idempotencyKey, recordKey);
    return { ...updated };
  }
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const validateRequest = (
  input: unknown,
): HandlerResult<DeclineResponsibilityRequest> => {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const raw = input as Record<string, unknown>;
  const fields: Array<keyof DeclineResponsibilityRequest> = [
    'improvementId',
    'responsibilityId',
    'operatorId',
    'reason',
    'idempotencyKey',
  ];
  for (const field of fields) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `field ${field} must be a non-empty string`,
      };
    }
  }
  return {
    ok: true,
    value: {
      improvementId: (raw.improvementId as string).trim(),
      responsibilityId: (raw.responsibilityId as string).trim(),
      operatorId: (raw.operatorId as string).trim(),
      reason: (raw.reason as string).trim(),
      idempotencyKey: (raw.idempotencyKey as string).trim(),
    },
  };
};

export type DeclineResponsibilityDeps = {
  repo: ResponsibilityRepo;
  now?: () => Date;
};

export const createDeclineResponsibilityHandler = (
  deps: DeclineResponsibilityDeps,
) => {
  const now = deps.now ?? (() => new Date());

  return async (
    input: unknown,
  ): Promise<HandlerResult<DeclineResponsibilityResponse>> => {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    try {
      const existingByKey = await deps.repo.findByIdempotencyKey(
        req.idempotencyKey,
      );
      if (existingByKey) {
        if (
          existingByKey.improvementId !== req.improvementId ||
          existingByKey.responsibilityId !== req.responsibilityId
        ) {
          return {
            ok: false,
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different responsibility',
          };
        }
        return {
          ok: true,
          value: {
            improvementId: existingByKey.improvementId,
            responsibilityId: existingByKey.responsibilityId,
            status: 'DECLINED',
            declinedAt: existingByKey.declinedAt ?? now().toISOString(),
            idempotencyKey: req.idempotencyKey,
          },
        };
      }

      const record = await deps.repo.findById(
        req.improvementId,
        req.responsibilityId,
      );
      if (!record) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: 'responsibility not found',
        };
      }
      if (record.status === 'DECLINED') {
        return {
          ok: false,
          code: 'CONFLICT',
          message: 'responsibility already declined',
        };
      }

      const declinedAt = now().toISOString();
      const updated = await deps.repo.markDeclined(
        req.improvementId,
        req.responsibilityId,
        declinedAt,
        req.idempotencyKey,
      );

      return {
        ok: true,
        value: {
          improvementId: updated.improvementId,
          responsibilityId: updated.responsibilityId,
          status: 'DECLINED',
          declinedAt: updated.declinedAt ?? declinedAt,
          idempotencyKey: req.idempotencyKey,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, code: 'INTERNAL', message };
    }
  };
};

export const newIdempotencyKey = (): string => randomUUID();
