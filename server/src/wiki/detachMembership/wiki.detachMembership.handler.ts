import { randomUUID } from 'node:crypto';

export type WikiMembershipRole = 'owner' | 'editor' | 'viewer';

export interface DetachMembershipRequest {
  wikiId: string;
  memberId: string;
  actorId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface DetachMembershipResponse {
  wikiId: string;
  memberId: string;
  detached: boolean;
  detachedAt: string;
  idempotencyKey: string;
}

export interface WikiMembershipRecord {
  wikiId: string;
  memberId: string;
  role: WikiMembershipRole;
  attachedAt: string;
  detachedAt: string | null;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'MEMBERSHIP_NOT_FOUND'
  | 'ALREADY_DETACHED'
  | 'LAST_OWNER_PROTECTED'
  | 'INTERNAL_ERROR';

export class WikiDetachMembershipError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'WikiDetachMembershipError';
    this.code = code;
    this.status = status;
  }
}

export interface MembershipRepo {
  findMembership(wikiId: string, memberId: string): Promise<WikiMembershipRecord | null>;
  countActiveOwners(wikiId: string): Promise<number>;
  markDetached(wikiId: string, memberId: string, detachedAt: string): Promise<void>;
  findIdempotentResult(idempotencyKey: string): Promise<DetachMembershipResponse | null>;
  saveIdempotentResult(idempotencyKey: string, result: DetachMembershipResponse): Promise<void>;
}

export class InMemoryMembershipRepo implements MembershipRepo {
  private readonly memberships = new Map<string, WikiMembershipRecord>();
  private readonly idempotent = new Map<string, DetachMembershipResponse>();

  constructor(seed: WikiMembershipRecord[] = []) {
    for (const record of seed) {
      this.memberships.set(this.key(record.wikiId, record.memberId), { ...record });
    }
  }

  private key(wikiId: string, memberId: string): string {
    return `${wikiId}::${memberId}`;
  }

  async findMembership(wikiId: string, memberId: string): Promise<WikiMembershipRecord | null> {
    const found = this.memberships.get(this.key(wikiId, memberId));
    return found ? { ...found } : null;
  }

  async countActiveOwners(wikiId: string): Promise<number> {
    let count = 0;
    for (const record of this.memberships.values()) {
      if (record.wikiId === wikiId && record.role === 'owner' && record.detachedAt === null) {
        count += 1;
      }
    }
    return count;
  }

  async markDetached(wikiId: string, memberId: string, detachedAt: string): Promise<void> {
    const k = this.key(wikiId, memberId);
    const found = this.memberships.get(k);
    if (!found) {
      throw new WikiDetachMembershipError('MEMBERSHIP_NOT_FOUND', 'membership not found', 404);
    }
    this.memberships.set(k, { ...found, detachedAt });
  }

  async findIdempotentResult(idempotencyKey: string): Promise<DetachMembershipResponse | null> {
    const found = this.idempotent.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async saveIdempotentResult(idempotencyKey: string, result: DetachMembershipResponse): Promise<void> {
    this.idempotent.set(idempotencyKey, { ...result });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateDetachMembershipRequest(input: unknown): DetachMembershipRequest {
  if (input == null || typeof input !== 'object') {
    throw new WikiDetachMembershipError('INVALID_REQUEST', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.wikiId)) {
    throw new WikiDetachMembershipError('INVALID_REQUEST', 'wikiId is required');
  }
  if (!isNonEmptyString(raw.memberId)) {
    throw new WikiDetachMembershipError('INVALID_REQUEST', 'memberId is required');
  }
  if (!isNonEmptyString(raw.actorId)) {
    throw new WikiDetachMembershipError('INVALID_REQUEST', 'actorId is required');
  }

  const request: DetachMembershipRequest = {
    wikiId: raw.wikiId,
    memberId: raw.memberId,
    actorId: raw.actorId,
  };

  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string') {
      throw new WikiDetachMembershipError('INVALID_REQUEST', 'reason must be a string');
    }
    request.reason = raw.reason;
  }

  if (raw.idempotencyKey !== undefined) {
    if (!isNonEmptyString(raw.idempotencyKey)) {
      throw new WikiDetachMembershipError('INVALID_REQUEST', 'idempotencyKey must be a non-empty string');
    }
    request.idempotencyKey = raw.idempotencyKey;
  }

  return request;
}

export interface DetachMembershipServiceOptions {
  repo: MembershipRepo;
  now?: () => Date;
  newKey?: () => string;
}

export class DetachMembershipService {
  private readonly repo: MembershipRepo;
  private readonly now: () => Date;
  private readonly newKey: () => string;

  constructor(options: DetachMembershipServiceOptions) {
    this.repo = options.repo;
    this.now = options.now ?? (() => new Date());
    this.newKey = options.newKey ?? randomUUID;
  }

  async detach(request: DetachMembershipRequest): Promise<DetachMembershipResponse> {
    const idempotencyKey = request.idempotencyKey ?? this.newKey();

    const existing = await this.repo.findIdempotentResult(idempotencyKey);
    if (existing) {
      return existing;
    }

    const membership = await this.repo.findMembership(request.wikiId, request.memberId);
    if (!membership) {
      throw new WikiDetachMembershipError('MEMBERSHIP_NOT_FOUND', 'membership not found', 404);
    }
    if (membership.detachedAt !== null) {
      throw new WikiDetachMembershipError('ALREADY_DETACHED', 'membership already detached', 409);
    }

    if (membership.role === 'owner') {
      const activeOwners = await this.repo.countActiveOwners(request.wikiId);
      if (activeOwners <= 1) {
        throw new WikiDetachMembershipError(
          'LAST_OWNER_PROTECTED',
          'cannot detach the last active owner of the wiki',
          409,
        );
      }
    }

    const detachedAt = this.now().toISOString();
    await this.repo.markDetached(request.wikiId, request.memberId, detachedAt);

    const result: DetachMembershipResponse = {
      wikiId: request.wikiId,
      memberId: request.memberId,
      detached: true,
      detachedAt,
      idempotencyKey,
    };

    await this.repo.saveIdempotentResult(idempotencyKey, result);
    return result;
  }
}

export interface HandlerResult {
  status: number;
  body: DetachMembershipResponse | { code: ErrorCode; message: string };
}

export interface DetachMembershipHandlerDeps {
  service: DetachMembershipService;
}

export function createDetachMembershipHandler(deps: DetachMembershipHandlerDeps) {
  return async function detachMembershipHandler(input: unknown): Promise<HandlerResult> {
    let request: DetachMembershipRequest;
    try {
      request = validateDetachMembershipRequest(input);
    } catch (err) {
      if (err instanceof WikiDetachMembershipError) {
        return { status: err.status, body: { code: err.code, message: err.message } };
      }
      return {
        status: 500,
        body: { code: 'INTERNAL_ERROR', message: 'unexpected validation failure' },
      };
    }

    try {
      const result = await deps.service.detach(request);
      return { status: 200, body: result };
    } catch (err) {
      if (err instanceof WikiDetachMembershipError) {
        return { status: err.status, body: { code: err.code, message: err.message } };
      }
      return {
        status: 500,
        body: { code: 'INTERNAL_ERROR', message: 'unexpected detach failure' },
      };
    }
  };
}
