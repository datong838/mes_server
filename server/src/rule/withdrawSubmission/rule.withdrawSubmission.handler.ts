import { randomUUID } from 'node:crypto';

export type RuleStatus = 'DRAFT' | 'SUBMITTED' | 'WITHDRAWN' | 'PUBLISHED' | 'ARCHIVED';

export interface RuleRecord {
  ruleId: string;
  tenantId: string;
  status: RuleStatus;
  version: number;
  updatedAt: string;
}

export interface WithdrawSubmissionRequest {
  ruleId: string;
  tenantId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface WithdrawSubmissionResponse {
  ruleId: string;
  status: RuleStatus;
  version: number;
  withdrawnAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RULE_NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class RuleError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string, status: number) {
    super(message);
    this.name = 'RuleError';
    this.code = code;
    this.status = status;
  }
}

export interface RuleRepo {
  findById(tenantId: string, ruleId: string): Promise<RuleRecord | null>;
  updateStatus(
    tenantId: string,
    ruleId: string,
    expectedVersion: number,
    nextStatus: RuleStatus,
  ): Promise<RuleRecord | null>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<WithdrawSubmissionResponse | null>;
  put(tenantId: string, key: string, value: WithdrawSubmissionResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  ruleRepo: RuleRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const RULE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TENANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9:_-]{8,128}$/;

function assertString(value: unknown, field: string, re: RegExp): string {
  if (typeof value !== 'string' || !re.test(value)) {
    throw new RuleError('INVALID_ARGUMENT', `invalid field: ${field}`, 400);
  }
  return value;
}

export function validateRequest(input: unknown): WithdrawSubmissionRequest {
  if (typeof input !== 'object' || input === null) {
    throw new RuleError('INVALID_ARGUMENT', 'request body must be an object', 400);
  }
  const raw = input as Record<string, unknown>;
  const ruleId = assertString(raw['ruleId'], 'ruleId', RULE_ID_RE);
  const tenantId = assertString(raw['tenantId'], 'tenantId', TENANT_RE);
  const operatorId = assertString(raw['operatorId'], 'operatorId', RULE_ID_RE);
  const idempotencyKey = assertString(raw['idempotencyKey'], 'idempotencyKey', IDEMPOTENCY_RE);
  let reason: string | undefined;
  if (raw['reason'] !== undefined) {
    if (typeof raw['reason'] !== 'string' || raw['reason'].length > 512) {
      throw new RuleError('INVALID_ARGUMENT', 'invalid field: reason', 400);
    }
    reason = raw['reason'];
  }
  const req: WithdrawSubmissionRequest = { ruleId, tenantId, operatorId, idempotencyKey };
  if (reason !== undefined) {
    req.reason = reason;
  }
  return req;
}

export async function withdrawSubmission(
  deps: HandlerDeps,
  input: unknown,
): Promise<WithdrawSubmissionResponse> {
  const req = validateRequest(input);

  const cached = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (cached) {
    if (cached.ruleId !== req.ruleId) {
      throw new RuleError(
        'IDEMPOTENCY_CONFLICT',
        'idempotency key reused with different ruleId',
        409,
      );
    }
    return { ...cached, idempotentReplay: true };
  }

  const rule = await deps.ruleRepo.findById(req.tenantId, req.ruleId);
  if (!rule) {
    throw new RuleError('RULE_NOT_FOUND', `rule not found: ${req.ruleId}`, 404);
  }
  if (rule.status !== 'SUBMITTED') {
    throw new RuleError(
      'INVALID_STATE_TRANSITION',
      `cannot withdraw rule in status ${rule.status}`,
      409,
    );
  }

  const updated = await deps.ruleRepo.updateStatus(
    req.tenantId,
    req.ruleId,
    rule.version,
    'WITHDRAWN',
  );
  if (!updated) {
    throw new RuleError(
      'INVALID_STATE_TRANSITION',
      'concurrent modification detected, retry',
      409,
    );
  }

  const resp: WithdrawSubmissionResponse = {
    ruleId: updated.ruleId,
    status: updated.status,
    version: updated.version,
    withdrawnAt: deps.clock.now().toISOString(),
    idempotentReplay: false,
  };
  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, resp);
  return resp;
}

export interface InMemoryStore {
  rules: Map<string, RuleRecord>;
  idempotency: Map<string, WithdrawSubmissionResponse>;
}

function ruleKey(tenantId: string, ruleId: string): string {
  return `${tenantId}::${ruleId}`;
}

export function createInMemoryDeps(store: InMemoryStore, clock?: Clock): HandlerDeps {
  const ruleRepo: RuleRepo = {
    async findById(tenantId, ruleId) {
      const found = store.rules.get(ruleKey(tenantId, ruleId));
      return found ? { ...found } : null;
    },
    async updateStatus(tenantId, ruleId, expectedVersion, nextStatus) {
      const key = ruleKey(tenantId, ruleId);
      const current = store.rules.get(key);
      if (!current || current.version !== expectedVersion) {
        return null;
      }
      const next: RuleRecord = {
        ...current,
        status: nextStatus,
        version: current.version + 1,
        updatedAt: (clock ?? { now: () => new Date() }).now().toISOString(),
      };
      store.rules.set(key, next);
      return { ...next };
    },
  };
  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      const found = store.idempotency.get(`${tenantId}::${key}`);
      return found ? { ...found } : null;
    },
    async put(tenantId, key, value) {
      store.idempotency.set(`${tenantId}::${key}`, { ...value });
    },
  };
  return {
    ruleRepo,
    idempotencyRepo,
    clock: clock ?? { now: () => new Date() },
  };
}

export function newRuleId(): string {
  return randomUUID();
}
