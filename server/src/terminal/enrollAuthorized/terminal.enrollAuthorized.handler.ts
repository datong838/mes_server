import { randomUUID } from 'node:crypto';

export type TerminalEnrollAuthorizedStatus = 'authorized' | 'already_authorized';

export interface TerminalEnrollAuthorizedRequest {
  tenantId: string;
  terminalId: string;
  deviceFingerprint: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface TerminalEnrollAuthorizedResponse {
  enrollmentId: string;
  tenantId: string;
  terminalId: string;
  status: TerminalEnrollAuthorizedStatus;
  authorizedAt: string;
}

export type TerminalEnrollAuthorizedErrorCode =
  | 'INVALID_REQUEST'
  | 'TERMINAL_NOT_FOUND'
  | 'TERMINAL_DISABLED'
  | 'FINGERPRINT_MISMATCH'
  | 'IDEMPOTENCY_CONFLICT';

export class TerminalEnrollAuthorizedError extends Error {
  readonly code: TerminalEnrollAuthorizedErrorCode;
  readonly status: number;

  constructor(code: TerminalEnrollAuthorizedErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'TerminalEnrollAuthorizedError';
    this.code = code;
    this.status = status;
  }
}

export interface TerminalRecord {
  tenantId: string;
  terminalId: string;
  deviceFingerprint: string;
  status: 'active' | 'disabled' | 'pending';
  authorizedAt: string | null;
}

export interface EnrollmentRecord {
  enrollmentId: string;
  tenantId: string;
  terminalId: string;
  operatorId: string;
  idempotencyKey: string;
  status: TerminalEnrollAuthorizedStatus;
  authorizedAt: string;
}

export interface TerminalRepo {
  findTerminal(tenantId: string, terminalId: string): Promise<TerminalRecord | null>;
  markAuthorized(tenantId: string, terminalId: string, authorizedAt: string): Promise<void>;
}

export interface EnrollmentRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EnrollmentRecord | null>;
  insert(record: EnrollmentRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface TerminalEnrollAuthorizedDeps {
  terminalRepo: TerminalRepo;
  enrollmentRepo: EnrollmentRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const REQUIRED_FIELDS: ReadonlyArray<keyof TerminalEnrollAuthorizedRequest> = [
  'tenantId',
  'terminalId',
  'deviceFingerprint',
  'operatorId',
  'idempotencyKey',
];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateEnrollAuthorizedRequest(
  input: unknown,
): TerminalEnrollAuthorizedRequest {
  if (input == null || typeof input !== 'object') {
    throw new TerminalEnrollAuthorizedError(
      'INVALID_REQUEST',
      'request body must be an object',
      400,
    );
  }
  const source = input as Record<string, unknown>;
  for (const field of REQUIRED_FIELDS) {
    if (!isNonEmptyString(source[field])) {
      throw new TerminalEnrollAuthorizedError(
        'INVALID_REQUEST',
        `field '${field}' is required and must be a non-empty string`,
        400,
      );
    }
  }
  return {
    tenantId: (source.tenantId as string).trim(),
    terminalId: (source.terminalId as string).trim(),
    deviceFingerprint: (source.deviceFingerprint as string).trim(),
    operatorId: (source.operatorId as string).trim(),
    idempotencyKey: (source.idempotencyKey as string).trim(),
  };
}

export class TerminalEnrollAuthorizedService {
  private readonly terminalRepo: TerminalRepo;
  private readonly enrollmentRepo: EnrollmentRepo;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;

  constructor(deps: TerminalEnrollAuthorizedDeps) {
    this.terminalRepo = deps.terminalRepo;
    this.enrollmentRepo = deps.enrollmentRepo;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGenerator = deps.idGenerator ?? { next: () => randomUUID() };
  }

  async enroll(
    request: TerminalEnrollAuthorizedRequest,
  ): Promise<TerminalEnrollAuthorizedResponse> {
    const existing = await this.enrollmentRepo.findByIdempotencyKey(
      request.tenantId,
      request.idempotencyKey,
    );
    if (existing != null) {
      if (
        existing.terminalId !== request.terminalId ||
        existing.operatorId !== request.operatorId
      ) {
        throw new TerminalEnrollAuthorizedError(
          'IDEMPOTENCY_CONFLICT',
          'idempotency key already used for a different enrollment',
          409,
        );
      }
      return {
        enrollmentId: existing.enrollmentId,
        tenantId: existing.tenantId,
        terminalId: existing.terminalId,
        status: 'already_authorized',
        authorizedAt: existing.authorizedAt,
      };
    }

    const terminal = await this.terminalRepo.findTerminal(
      request.tenantId,
      request.terminalId,
    );
    if (terminal == null) {
      throw new TerminalEnrollAuthorizedError(
        'TERMINAL_NOT_FOUND',
        `terminal '${request.terminalId}' not found`,
        404,
      );
    }
    if (terminal.status === 'disabled') {
      throw new TerminalEnrollAuthorizedError(
        'TERMINAL_DISABLED',
        `terminal '${request.terminalId}' is disabled`,
        409,
      );
    }
    if (terminal.deviceFingerprint !== request.deviceFingerprint) {
      throw new TerminalEnrollAuthorizedError(
        'FINGERPRINT_MISMATCH',
        'device fingerprint does not match terminal record',
        409,
      );
    }

    const authorizedAt = this.clock.now().toISOString();
    const enrollmentId = this.idGenerator.next();
    const record: EnrollmentRecord = {
      enrollmentId,
      tenantId: request.tenantId,
      terminalId: request.terminalId,
      operatorId: request.operatorId,
      idempotencyKey: request.idempotencyKey,
      status: 'authorized',
      authorizedAt,
    };
    await this.enrollmentRepo.insert(record);
    await this.terminalRepo.markAuthorized(
      request.tenantId,
      request.terminalId,
      authorizedAt,
    );

    return {
      enrollmentId,
      tenantId: request.tenantId,
      terminalId: request.terminalId,
      status: 'authorized',
      authorizedAt,
    };
  }
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export function createTerminalEnrollAuthorizedHandler(deps: TerminalEnrollAuthorizedDeps) {
  const service = new TerminalEnrollAuthorizedService(deps);

  return async function handle(
    input: unknown,
  ): Promise<HandlerResult> {
    let request: TerminalEnrollAuthorizedRequest;
    try {
      request = validateEnrollAuthorizedRequest(input);
    } catch (err) {
      if (err instanceof TerminalEnrollAuthorizedError) {
        return {
          status: err.status,
          body: { ok: false, code: err.code, message: err.message },
        };
      }
      return {
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', message: 'invalid request' },
      };
    }

    try {
      const result = await service.enroll(request);
      return {
        status: result.status === 'authorized' ? 201 : 200,
        body: { ok: true, data: result },
      };
    } catch (err) {
      if (err instanceof TerminalEnrollAuthorizedError) {
        return {
          status: err.status,
          body: { ok: false, code: err.code, message: err.message },
        };
      }
      return {
        status: 500,
        body: { ok: false, code: 'INTERNAL_ERROR', message: 'internal error' },
      };
    }
  };
}
