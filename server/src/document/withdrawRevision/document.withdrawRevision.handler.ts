import { randomUUID } from 'node:crypto';

export type WithdrawRevisionRequest = {
  documentId: string;
  revisionId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
};

export type WithdrawRevisionResponse = {
  documentId: string;
  revisionId: string;
  status: 'withdrawn';
  withdrawnAt: string;
  idempotentReplay: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DOCUMENT_NOT_FOUND'
  | 'REVISION_NOT_FOUND'
  | 'REVISION_NOT_WITHDRAWABLE'
  | 'IDEMPOTENCY_CONFLICT';

export class ServiceError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string, status: number) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.status = status;
  }
}

export type RevisionStatus = 'draft' | 'published' | 'withdrawn';

export type RevisionRecord = {
  documentId: string;
  revisionId: string;
  status: RevisionStatus;
  withdrawnAt: string | null;
};

export type IdempotencyRecord = {
  key: string;
  requestHash: string;
  response: WithdrawRevisionResponse;
};

export interface DocumentRepo {
  findRevision(documentId: string, revisionId: string): Promise<RevisionRecord | null>;
  markWithdrawn(documentId: string, revisionId: string, withdrawnAt: string): Promise<RevisionRecord>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<IdempotencyRecord | null>;
  put(record: IdempotencyRecord): Promise<void>;
}

export type Deps = {
  documentRepo: DocumentRepo;
  idempotencyRepo: IdempotencyRepo;
  now: () => Date;
  newId: () => string;
};

const WITHDRAWABLE: ReadonlySet<RevisionStatus> = new Set<RevisionStatus>(['draft', 'published']);

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function validateRequest(input: unknown): WithdrawRevisionRequest {
  if (typeof input !== 'object' || input === null) {
    throw new ServiceError('INVALID_ARGUMENT', 'request body must be an object', 400);
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw['documentId'])) {
    throw new ServiceError('INVALID_ARGUMENT', 'documentId is required', 400);
  }
  if (!isNonEmptyString(raw['revisionId'])) {
    throw new ServiceError('INVALID_ARGUMENT', 'revisionId is required', 400);
  }
  if (!isNonEmptyString(raw['operatorId'])) {
    throw new ServiceError('INVALID_ARGUMENT', 'operatorId is required', 400);
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    throw new ServiceError('INVALID_ARGUMENT', 'idempotencyKey is required', 400);
  }
  if (raw['reason'] !== undefined && typeof raw['reason'] !== 'string') {
    throw new ServiceError('INVALID_ARGUMENT', 'reason must be a string', 400);
  }
  const req: WithdrawRevisionRequest = {
    documentId: raw['documentId'],
    revisionId: raw['revisionId'],
    operatorId: raw['operatorId'],
    idempotencyKey: raw['idempotencyKey'],
  };
  if (typeof raw['reason'] === 'string') {
    req.reason = raw['reason'];
  }
  return req;
}

function requestHash(req: WithdrawRevisionRequest): string {
  return [req.documentId, req.revisionId, req.operatorId, req.reason ?? ''].join('\u0001');
}

export async function withdrawRevision(
  deps: Deps,
  input: unknown,
): Promise<WithdrawRevisionResponse> {
  const req = validateRequest(input);
  const hash = requestHash(req);

  const existing = await deps.idempotencyRepo.get(req.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== hash) {
      throw new ServiceError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey reused with different payload',
        409,
      );
    }
    return { ...existing.response, idempotentReplay: true };
  }

  const revision = await deps.documentRepo.findRevision(req.documentId, req.revisionId);
  if (!revision) {
    throw new ServiceError('REVISION_NOT_FOUND', 'revision not found', 404);
  }
  if (!WITHDRAWABLE.has(revision.status)) {
    throw new ServiceError(
      'REVISION_NOT_WITHDRAWABLE',
      `revision in status ${revision.status} cannot be withdrawn`,
      409,
    );
  }

  const withdrawnAt = deps.now().toISOString();
  const updated = await deps.documentRepo.markWithdrawn(
    req.documentId,
    req.revisionId,
    withdrawnAt,
  );

  const response: WithdrawRevisionResponse = {
    documentId: updated.documentId,
    revisionId: updated.revisionId,
    status: 'withdrawn',
    withdrawnAt: updated.withdrawnAt ?? withdrawnAt,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.put({
    key: req.idempotencyKey,
    requestHash: hash,
    response,
  });

  return response;
}

export type HandlerResult = {
  status: number;
  body: WithdrawRevisionResponse | { code: ErrorCode; message: string };
};

export async function handler(deps: Deps, input: unknown): Promise<HandlerResult> {
  try {
    const body = await withdrawRevision(deps, input);
    return { status: 200, body };
  } catch (err) {
    if (err instanceof ServiceError) {
      return { status: err.status, body: { code: err.code, message: err.message } };
    }
    throw err;
  }
}

export function createInMemoryDeps(seed: RevisionRecord[] = []): Deps {
  const revisions = new Map<string, RevisionRecord>();
  for (const r of seed) {
    revisions.set(`${r.documentId}::${r.revisionId}`, { ...r });
  }
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    documentRepo: {
      async findRevision(documentId, revisionId) {
        const found = revisions.get(`${documentId}::${revisionId}`);
        return found ? { ...found } : null;
      },
      async markWithdrawn(documentId, revisionId, withdrawnAt) {
        const key = `${documentId}::${revisionId}`;
        const found = revisions.get(key);
        if (!found) {
          throw new ServiceError('REVISION_NOT_FOUND', 'revision not found', 404);
        }
        const next: RevisionRecord = { ...found, status: 'withdrawn', withdrawnAt };
        revisions.set(key, next);
        return { ...next };
      },
    },
    idempotencyRepo: {
      async get(key) {
        const found = idempotency.get(key);
        return found ? { ...found, response: { ...found.response } } : null;
      },
      async put(record) {
        idempotency.set(record.key, { ...record, response: { ...record.response } });
      },
    },
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => randomUUID(),
  };
}
