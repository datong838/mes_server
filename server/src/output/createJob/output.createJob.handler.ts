import { randomUUID } from 'node:crypto';

export type OutputJobKind = 'report' | 'export' | 'sync';

export interface CreateJobInput {
  tenantId: string;
  requestedBy: string;
  kind: OutputJobKind;
  payload: Record<string, unknown>;
  idempotencyKey: string;
}

export interface OutputJobRecord {
  jobId: string;
  tenantId: string;
  requestedBy: string;
  kind: OutputJobKind;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  status: 'queued';
  createdAt: string;
}

export interface CreateJobResult {
  jobId: string;
  status: 'queued';
  createdAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'UNSUPPORTED_KIND'
  | 'CONFLICT_IDEMPOTENCY';

export class OutputError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OutputError';
    this.code = code;
    this.details = details;
  }
}

const JOB_KINDS: readonly OutputJobKind[] = ['report', 'export', 'sync'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateCreateJobInput(raw: unknown): CreateJobInput {
  if (!isPlainObject(raw)) {
    throw new OutputError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const missing: string[] = [];
  if (!isNonEmptyString(raw.tenantId)) missing.push('tenantId');
  if (!isNonEmptyString(raw.requestedBy)) missing.push('requestedBy');
  if (!isNonEmptyString(raw.kind)) missing.push('kind');
  if (!isNonEmptyString(raw.idempotencyKey)) missing.push('idempotencyKey');
  if (missing.length > 0) {
    throw new OutputError('MISSING_FIELD', `missing required field(s): ${missing.join(', ')}`, {
      missing,
    });
  }
  const kind = raw.kind as string;
  if (!JOB_KINDS.includes(kind as OutputJobKind)) {
    throw new OutputError('UNSUPPORTED_KIND', `unsupported job kind: ${kind}`, {
      allowed: JOB_KINDS,
    });
  }
  if (raw.payload !== undefined && !isPlainObject(raw.payload)) {
    throw new OutputError('INVALID_ARGUMENT', 'payload must be a plain object when provided');
  }
  return {
    tenantId: (raw.tenantId as string).trim(),
    requestedBy: (raw.requestedBy as string).trim(),
    kind: kind as OutputJobKind,
    payload: isPlainObject(raw.payload) ? raw.payload : {},
    idempotencyKey: (raw.idempotencyKey as string).trim(),
  };
}

export interface OutputJobRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<OutputJobRecord | null>;
  insert(record: OutputJobRecord): Promise<OutputJobRecord>;
}

export class InMemoryOutputJobRepo implements OutputJobRepo {
  private readonly byKey = new Map<string, OutputJobRecord>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<OutputJobRecord | null> {
    return this.byKey.get(this.key(tenantId, idempotencyKey)) ?? null;
  }

  async insert(record: OutputJobRecord): Promise<OutputJobRecord> {
    const k = this.key(record.tenantId, record.idempotencyKey);
    const existing = this.byKey.get(k);
    if (existing) {
      return existing;
    }
    this.byKey.set(k, record);
    return record;
  }
}

export interface CreateJobDeps {
  repo: OutputJobRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function createJobService(
  input: CreateJobInput,
  deps: CreateJobDeps,
): Promise<CreateJobResult> {
  const existing = await deps.repo.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
  if (existing) {
    if (existing.kind !== input.kind) {
      throw new OutputError(
        'CONFLICT_IDEMPOTENCY',
        'idempotency key already used with a different job kind',
        { idempotencyKey: input.idempotencyKey },
      );
    }
    return {
      jobId: existing.jobId,
      status: existing.status,
      createdAt: existing.createdAt,
      idempotentReplay: true,
    };
  }
  const now = (deps.now ?? (() => new Date()))();
  const record: OutputJobRecord = {
    jobId: (deps.newId ?? randomUUID)(),
    tenantId: input.tenantId,
    requestedBy: input.requestedBy,
    kind: input.kind,
    payload: input.payload,
    idempotencyKey: input.idempotencyKey,
    status: 'queued',
    createdAt: now.toISOString(),
  };
  const saved = await deps.repo.insert(record);
  return {
    jobId: saved.jobId,
    status: saved.status,
    createdAt: saved.createdAt,
    idempotentReplay: saved.jobId !== record.jobId,
  };
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export async function outputCreateJobHandler(
  raw: unknown,
  deps: CreateJobDeps,
): Promise<HandlerResponse> {
  try {
    const input = validateCreateJobInput(raw);
    const result = await createJobService(input, deps);
    return {
      status: result.idempotentReplay ? 200 : 201,
      body: {
        jobId: result.jobId,
        status: result.status,
        createdAt: result.createdAt,
        idempotentReplay: result.idempotentReplay,
      },
    };
  } catch (err) {
    if (err instanceof OutputError) {
      const status = err.code === 'CONFLICT_IDEMPOTENCY' ? 409 : 400;
      return {
        status,
        body: { error: { code: err.code, message: err.message, details: err.details ?? {} } },
      };
    }
    return {
      status: 500,
      body: { error: { code: 'INTERNAL', message: 'unexpected error' } },
    };
  }
}
