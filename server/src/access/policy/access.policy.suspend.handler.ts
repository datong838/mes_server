import { createHash } from 'node:crypto';

/**
 * access.policy.suspend
 *
 * Suspends an existing access policy. The handler is self-contained and layered:
 *  - handler: input validation + orchestration + error codes
 *  - service: business rules (state machine, idempotency)
 *  - repo:   in-memory persistence (pluggable via PolicySuspendRepo)
 *
 * Contract (frozen):
 *   request  { policyId: string, reason?: string, idempotencyKey?: string }
 *   response { receiptId: string, idempotencyKey: string, resultKind: 'suspended' | 'already_suspended', policyId: string, suspendedAt: string }
 */

export type ResultKind = 'suspended' | 'already_suspended';

export interface SuspendPolicyRequest {
  policyId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface SuspendPolicyResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  policyId: string;
  suspendedAt: string;
}

export type PolicyStatus = 'draft' | 'active' | 'suspended' | 'archived';

export interface PolicyRecord {
  policyId: string;
  status: PolicyStatus;
  suspendedAt?: string;
  suspendReason?: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'POLICY_NOT_FOUND'
  | 'POLICY_ARCHIVED'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: SuspendPolicyResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

/** Repository abstraction (data access layer). */
export interface PolicySuspendRepo {
  findById(policyId: string): Promise<PolicyRecord | undefined>;
  save(record: PolicyRecord): Promise<void>;
  findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<SuspendPolicyResponse | undefined>;
  saveReceipt(idempotencyKey: string, response: SuspendPolicyResponse): Promise<void>;
}

/** In-memory repo used by default and by tests. */
export class InMemoryPolicySuspendRepo implements PolicySuspendRepo {
  private readonly policies = new Map<string, PolicyRecord>();
  private readonly receipts = new Map<string, SuspendPolicyResponse>();

  constructor(seed: PolicyRecord[] = []) {
    for (const record of seed) {
      this.policies.set(record.policyId, { ...record });
    }
  }

  async findById(policyId: string): Promise<PolicyRecord | undefined> {
    const found = this.policies.get(policyId);
    return found ? { ...found } : undefined;
  }

  async save(record: PolicyRecord): Promise<void> {
    this.policies.set(record.policyId, { ...record });
  }

  async findReceiptByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<SuspendPolicyResponse | undefined> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : undefined;
  }

  async saveReceipt(
    idempotencyKey: string,
    response: SuspendPolicyResponse,
  ): Promise<void> {
    this.receipts.set(idempotencyKey, { ...response });
  }
}

const POLICY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_REASON_LENGTH = 512;

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function deriveIdempotencyKey(req: SuspendPolicyRequest): string {
  if (typeof req.idempotencyKey === 'string' && req.idempotencyKey.length > 0) {
    return req.idempotencyKey;
  }
  const digest = createHash('sha256')
    .update(`access.policy.suspend:${req.policyId}`)
    .digest('hex')
    .slice(0, 32);
  return `auto-${digest}`;
}

function makeReceiptId(policyId: string, idempotencyKey: string): string {
  const digest = createHash('sha256')
    .update(`${policyId}:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 24);
  return `rcpt_suspend_${digest}`;
}

/** Input validation layer. */
export function validateRequest(input: unknown): HandlerError | SuspendPolicyRequest {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (typeof raw.policyId !== 'string' || raw.policyId.length === 0) {
    return fail('INVALID_ARGUMENT', 'policyId is required and must be a non-empty string');
  }
  if (!POLICY_ID_PATTERN.test(raw.policyId)) {
    return fail('INVALID_ARGUMENT', 'policyId has an invalid format');
  }

  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string') {
      return fail('INVALID_ARGUMENT', 'reason must be a string when provided');
    }
    if (raw.reason.length > MAX_REASON_LENGTH) {
      return fail('INVALID_ARGUMENT', `reason must be at most ${MAX_REASON_LENGTH} characters`);
    }
  }

  if (raw.idempotencyKey !== undefined) {
    if (typeof raw.idempotencyKey !== 'string' || raw.idempotencyKey.length === 0) {
      return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string when provided');
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(raw.idempotencyKey)) {
      return fail('INVALID_ARGUMENT', 'idempotencyKey has an invalid format');
    }
  }

  const req: SuspendPolicyRequest = { policyId: raw.policyId };
  if (typeof raw.reason === 'string') {
    req.reason = raw.reason;
  }
  if (typeof raw.idempotencyKey === 'string') {
    req.idempotencyKey = raw.idempotencyKey;
  }
  return req;
}

/** Business layer. */
export class PolicySuspendService {
  constructor(
    private readonly repo: PolicySuspendRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async suspend(req: SuspendPolicyRequest): Promise<HandlerResult> {
    const idempotencyKey = deriveIdempotencyKey(req);

    const existingReceipt = await this.repo.findReceiptByIdempotencyKey(idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.policyId !== req.policyId) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey was already used for a different policy',
        );
      }
      return { ok: true, data: existingReceipt };
    }

    const policy = await this.repo.findById(req.policyId);
    if (!policy) {
      return fail('POLICY_NOT_FOUND', `policy ${req.policyId} not found`);
    }
    if (policy.status === 'archived') {
      return fail('POLICY_ARCHIVED', `policy ${req.policyId} is archived and cannot be suspended`);
    }

    let resultKind: ResultKind;
    let suspendedAt: string;

    if (policy.status === 'suspended') {
      resultKind = 'already_suspended';
      suspendedAt = policy.suspendedAt ?? this.now().toISOString();
    } else {
      resultKind = 'suspended';
      suspendedAt = this.now().toISOString();
      const updated: PolicyRecord = {
        policyId: policy.policyId,
        status: 'suspended',
        suspendedAt,
      };
      if (req.reason !== undefined) {
        updated.suspendReason = req.reason;
      }
      await this.repo.save(updated);
    }

    const response: SuspendPolicyResponse = {
      receiptId: makeReceiptId(req.policyId, idempotencyKey),
      idempotencyKey,
      resultKind,
      policyId: req.policyId,
      suspendedAt,
    };
    await this.repo.saveReceipt(idempotencyKey, response);
    return { ok: true, data: response };
  }
}

/** Default singleton wiring for the module. */
const defaultRepo = new InMemoryPolicySuspendRepo();
const defaultService = new PolicySuspendService(defaultRepo);

/**
 * Handler entrypoint: validates input, then delegates to the service.
 * Returns a discriminated union so callers can map to HTTP status codes.
 */
export async function handler(
  input: unknown,
  service: PolicySuspendService = defaultService,
): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if ('ok' in validated) {
    return validated;
  }
  return service.suspend(validated);
}

export default handler;
