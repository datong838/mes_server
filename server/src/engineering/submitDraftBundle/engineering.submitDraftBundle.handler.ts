import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_ALREADY_SUBMITTED'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface SubmitDraftBundleInput {
  readonly tenantId: string;
  readonly actorId: string;
  readonly draftBundleId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly comment?: string;
}

export interface DraftBundleRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly version: number;
  readonly status: 'DRAFT' | 'SUBMITTED';
  readonly submittedAt: string | null;
  readonly submittedBy: string | null;
}

export interface SubmitDraftBundleResult {
  readonly draftBundleId: string;
  readonly status: 'SUBMITTED';
  readonly version: number;
  readonly submittedAt: string;
  readonly submittedBy: string;
  readonly idempotentReplay: boolean;
}

export type HandlerResponse<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

export interface DraftBundleRepo {
  findById(tenantId: string, draftBundleId: string): Promise<DraftBundleRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<SubmitDraftBundleResult | null>;
  markSubmitted(
    tenantId: string,
    draftBundleId: string,
    expectedVersion: number,
    actorId: string,
    submittedAt: string,
    idempotencyKey: string,
  ): Promise<DraftBundleRecord | null>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  readonly repo: DraftBundleRepo;
  readonly clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_COMMENT_LENGTH = 2000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): { ok: true; value: SubmitDraftBundleInput } | { ok: false; code: ErrorCode; message: string } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'input must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is invalid' };
  }
  if (!isNonEmptyString(raw.actorId) || !ID_PATTERN.test(raw.actorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'actorId is invalid' };
  }
  if (!isNonEmptyString(raw.draftBundleId) || !ID_PATTERN.test(raw.draftBundleId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftBundleId is invalid' };
  }
  if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_PATTERN.test(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' };
  }
  if (raw.comment !== undefined) {
    if (typeof raw.comment !== 'string' || raw.comment.length > MAX_COMMENT_LENGTH) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'comment is invalid' };
    }
  }

  const value: SubmitDraftBundleInput = {
    tenantId: raw.tenantId,
    actorId: raw.actorId,
    draftBundleId: raw.draftBundleId,
    expectedVersion: raw.expectedVersion,
    idempotencyKey: raw.idempotencyKey,
    ...(raw.comment !== undefined ? { comment: raw.comment as string } : {}),
  };
  return { ok: true, value };
}

const defaultClock: Clock = { now: () => new Date() };

export async function submitDraftBundle(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResponse<SubmitDraftBundleResult>> {
  const validated = validate(input);
  if (!validated.ok) {
    return { ok: false, code: validated.code, message: validated.message };
  }
  const cmd = validated.value;
  const clock = deps.clock ?? defaultClock;

  try {
    const replay = await deps.repo.findByIdempotencyKey(cmd.tenantId, cmd.idempotencyKey);
    if (replay !== null) {
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const existing = await deps.repo.findById(cmd.tenantId, cmd.draftBundleId);
    if (existing === null) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: 'draft bundle not found' };
    }
    if (existing.status === 'SUBMITTED') {
      return { ok: false, code: 'DRAFT_ALREADY_SUBMITTED', message: 'draft bundle already submitted' };
    }
    if (existing.version !== cmd.expectedVersion) {
      return { ok: false, code: 'VERSION_CONFLICT', message: 'draft bundle version conflict' };
    }

    const submittedAt = clock.now().toISOString();
    const updated = await deps.repo.markSubmitted(
      cmd.tenantId,
      cmd.draftBundleId,
      cmd.expectedVersion,
      cmd.actorId,
      submittedAt,
      cmd.idempotencyKey,
    );
    if (updated === null) {
      return { ok: false, code: 'VERSION_CONFLICT', message: 'draft bundle version conflict' };
    }

    return {
      ok: true,
      data: {
        draftBundleId: updated.id,
        status: 'SUBMITTED',
        version: updated.version,
        submittedAt: updated.submittedAt ?? submittedAt,
        submittedBy: updated.submittedBy ?? cmd.actorId,
        idempotentReplay: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, code: 'INTERNAL_ERROR', message };
  }
}

export interface InMemoryDraftBundleRepoOptions {
  readonly records?: readonly DraftBundleRecord[];
}

export class InMemoryDraftBundleRepo implements DraftBundleRepo {
  private readonly records = new Map<string, DraftBundleRecord>();
  private readonly idempotency = new Map<string, SubmitDraftBundleResult>();

  constructor(options: InMemoryDraftBundleRepoOptions = {}) {
    for (const record of options.records ?? []) {
      this.records.set(`${record.tenantId}:${record.id}`, record);
    }
  }

  async findById(tenantId: string, draftBundleId: string): Promise<DraftBundleRecord | null> {
    return this.records.get(`${tenantId}:${draftBundleId}`) ?? null;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<SubmitDraftBundleResult | null> {
    return this.idempotency.get(`${tenantId}:${idempotencyKey}`) ?? null;
  }

  async markSubmitted(
    tenantId: string,
    draftBundleId: string,
    expectedVersion: number,
    actorId: string,
    submittedAt: string,
    idempotencyKey: string,
  ): Promise<DraftBundleRecord | null> {
    const key = `${tenantId}:${draftBundleId}`;
    const current = this.records.get(key);
    if (current === undefined || current.version !== expectedVersion || current.status === 'SUBMITTED') {
      return null;
    }
    const updated: DraftBundleRecord = {
      id: current.id,
      tenantId: current.tenantId,
      version: current.version + 1,
      status: 'SUBMITTED',
      submittedAt,
      submittedBy: actorId,
    };
    this.records.set(key, updated);
    this.idempotency.set(`${tenantId}:${idempotencyKey}`, {
      draftBundleId: updated.id,
      status: 'SUBMITTED',
      version: updated.version,
      submittedAt,
      submittedBy: actorId,
      idempotentReplay: false,
    });
    return updated;
  }
}

export function createDraftBundleId(): string {
  return randomUUID();
}
