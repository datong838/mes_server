import { randomUUID } from 'node:crypto';

export type PolicyStatus = 'draft' | 'published' | 'archived';

export interface PolicyRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly policyKey: string;
  readonly version: number;
  readonly status: PolicyStatus;
  readonly title: string;
  readonly content: string;
  readonly publishedAt: string | null;
  readonly publishedBy: string | null;
  readonly updatedAt: string;
}

export interface PublishPolicyRequest {
  readonly tenantId: string;
  readonly policyKey: string;
  readonly version: number;
  readonly title: string;
  readonly content: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
}

export interface PublishPolicyResponse {
  readonly policyId: string;
  readonly tenantId: string;
  readonly policyKey: string;
  readonly version: number;
  readonly status: PolicyStatus;
  readonly publishedAt: string;
  readonly publishedBy: string;
  readonly idempotentReplay: boolean;
}

export type PolicyErrorCode =
  | 'INVALID_ARGUMENT'
  | 'POLICY_NOT_FOUND'
  | 'POLICY_ALREADY_PUBLISHED'
  | 'POLICY_ARCHIVED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface PolicyError {
  readonly code: PolicyErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type PolicyResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: PolicyError };

export interface PolicyRepo {
  findById(tenantId: string, policyKey: string, version: number): Promise<PolicyRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<PublishPolicyResponse | null>;
  savePublished(
    record: PolicyRecord,
    idempotencyKey: string,
    response: PublishPolicyResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export const defaultClock: Clock = { now: () => new Date() };

export const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export class InMemoryPolicyRepo implements PolicyRepo {
  private readonly policies = new Map<string, PolicyRecord>();
  private readonly idempotency = new Map<string, PublishPolicyResponse>();

  private policyKeyOf(tenantId: string, policyKey: string, version: number): string {
    return `${tenantId}::${policyKey}::${version}`;
  }

  private idemKeyOf(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  seed(record: PolicyRecord): void {
    this.policies.set(this.policyKeyOf(record.tenantId, record.policyKey, record.version), record);
  }

  async findById(tenantId: string, policyKey: string, version: number): Promise<PolicyRecord | null> {
    return this.policies.get(this.policyKeyOf(tenantId, policyKey, version)) ?? null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PublishPolicyResponse | null> {
    return this.idempotency.get(this.idemKeyOf(tenantId, idempotencyKey)) ?? null;
  }

  async savePublished(
    record: PolicyRecord,
    idempotencyKey: string,
    response: PublishPolicyResponse,
  ): Promise<void> {
    this.policies.set(this.policyKeyOf(record.tenantId, record.policyKey, record.version), record);
    this.idempotency.set(this.idemKeyOf(record.tenantId, idempotencyKey), response);
  }
}

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const POLICY_KEY_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): PolicyResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validatePublishRequest(input: unknown): PolicyResult<PublishPolicyRequest> {
  if (typeof input !== 'object' || input === null) {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId) || !TENANT_ID_RE.test(raw.tenantId)) {
    return invalid('tenantId is invalid', { field: 'tenantId' });
  }
  if (!isNonEmptyString(raw.policyKey) || !POLICY_KEY_RE.test(raw.policyKey)) {
    return invalid('policyKey is invalid', { field: 'policyKey' });
  }
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
    return invalid('version must be a positive integer', { field: 'version' });
  }
  if (!isNonEmptyString(raw.title) || raw.title.length > 512) {
    return invalid('title is invalid', { field: 'title' });
  }
  if (!isNonEmptyString(raw.content)) {
    return invalid('content is invalid', { field: 'content' });
  }
  if (!isNonEmptyString(raw.actorId)) {
    return invalid('actorId is invalid', { field: 'actorId' });
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_KEY_RE.test(raw.idempotencyKey)) {
    return invalid('idempotencyKey is invalid', { field: 'idempotencyKey' });
  }

  return {
    ok: true,
    value: {
      tenantId: raw.tenantId,
      policyKey: raw.policyKey,
      version: raw.version,
      title: raw.title,
      content: raw.content,
      actorId: raw.actorId,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

export interface PublishPolicyDeps {
  readonly repo: PolicyRepo;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
}

export async function publishPolicy(
  request: PublishPolicyRequest,
  deps: PublishPolicyDeps,
): Promise<PolicyResult<PublishPolicyResponse>> {
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  const replay = await deps.repo.findByIdempotencyKey(request.tenantId, request.idempotencyKey);
  if (replay) {
    if (
      replay.policyKey !== request.policyKey ||
      replay.version !== request.version
    ) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different policy version',
          details: { policyKey: replay.policyKey, version: replay.version },
        },
      };
    }
    return { ok: true, value: { ...replay, idempotentReplay: true } };
  }

  const existing = await deps.repo.findById(request.tenantId, request.policyKey, request.version);
  if (!existing) {
    return {
      ok: false,
      error: {
        code: 'POLICY_NOT_FOUND',
        message: 'policy version not found',
        details: { policyKey: request.policyKey, version: request.version },
      },
    };
  }
  if (existing.status === 'archived') {
    return {
      ok: false,
      error: {
        code: 'POLICY_ARCHIVED',
        message: 'archived policy cannot be published',
        details: { policyId: existing.id },
      },
    };
  }
  if (existing.status === 'published') {
    return {
      ok: false,
      error: {
        code: 'POLICY_ALREADY_PUBLISHED',
        message: 'policy version already published',
        details: { policyId: existing.id },
      },
    };
  }

  const nowIso = clock.now().toISOString();
  const published: PolicyRecord = {
    ...existing,
    title: request.title,
    content: request.content,
    status: 'published',
    publishedAt: nowIso,
    publishedBy: request.actorId,
    updatedAt: nowIso,
  };

  const response: PublishPolicyResponse = {
    policyId: existing.id || idGenerator.next(),
    tenantId: published.tenantId,
    policyKey: published.policyKey,
    version: published.version,
    status: 'published',
    publishedAt: nowIso,
    publishedBy: request.actorId,
    idempotentReplay: false,
  };

  await deps.repo.savePublished(published, request.idempotencyKey, response);
  return { ok: true, value: response };
}

export interface HandlerContext {
  readonly requestId?: string;
}

export interface HandlerOutput {
  readonly status: number;
  readonly body: PublishPolicyResponse | PolicyError;
}

export async function policyPublishHandler(
  input: unknown,
  deps: PublishPolicyDeps,
  _ctx: HandlerContext = {},
): Promise<HandlerOutput> {
  const validated = validatePublishRequest(input);
  if (!validated.ok) {
    return { status: 400, body: validated.error };
  }

  try {
    const result = await publishPolicy(validated.value, deps);
    if (!result.ok) {
      const statusByCode: Record<PolicyErrorCode, number> = {
        INVALID_ARGUMENT: 400,
        POLICY_NOT_FOUND: 404,
        POLICY_ALREADY_PUBLISHED: 409,
        POLICY_ARCHIVED: 409,
        IDEMPOTENCY_CONFLICT: 409,
        INTERNAL_ERROR: 500,
      };
      return { status: statusByCode[result.error.code], body: result.error };
    }
    return { status: result.value.idempotentReplay ? 200 : 201, body: result.value };
  } catch (err) {
    return {
      status: 500,
      body: {
        code: 'INTERNAL_ERROR',
        message: 'unexpected error while publishing policy',
        details: { reason: err instanceof Error ? err.message : String(err) },
      },
    };
  }
}
