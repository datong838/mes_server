import { randomUUID } from 'node:crypto';

export type MembershipRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface ResolveTeamMembershipRequest {
  tenantId: string;
  teamId: string;
  userId: string;
  requestId?: string;
}

export interface TeamMembershipRecord {
  tenantId: string;
  teamId: string;
  userId: string;
  role: MembershipRole;
  active: boolean;
  updatedAt: string;
}

export interface ResolveTeamMembershipResponse {
  tenantId: string;
  teamId: string;
  userId: string;
  member: boolean;
  role: MembershipRole | null;
  resolvedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface MembershipRepo {
  findByTeamAndUser(
    tenantId: string,
    teamId: string,
    userId: string,
  ): Promise<TeamMembershipRecord | null>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ResolveTeamMembershipResponse | null>;
  set(key: string, value: ResolveTeamMembershipResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: MembershipRepo;
  idempotency: IdempotencyStore;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ResolveTeamMembershipRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const fields: Array<keyof ResolveTeamMembershipRequest> = ['tenantId', 'teamId', 'userId'];
  for (const field of fields) {
    const value = raw[field];
    if (!isNonEmptyString(value)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `${field} is required and must be a non-empty string`,
          details: { field },
        },
      };
    }
    if (!ID_PATTERN.test(value)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `${field} has invalid format`,
          details: { field },
        },
      };
    }
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'requestId must be a non-empty string when provided',
        details: { field: 'requestId' },
      },
    };
  }
  return {
    ok: true,
    value: {
      tenantId: raw.tenantId as string,
      teamId: raw.teamId as string,
      userId: raw.userId as string,
      requestId: raw.requestId as string | undefined,
    },
  };
}

function idempotencyKey(req: ResolveTeamMembershipRequest): string {
  return `resource.resolveTeamMembership:${req.tenantId}:${req.teamId}:${req.userId}:${req.requestId ?? 'default'}`;
}

export class ResolveTeamMembershipService {
  private readonly repo: MembershipRepo;
  private readonly idempotency: IdempotencyStore;
  private readonly clock: Clock;

  constructor(deps: HandlerDeps) {
    this.repo = deps.repo;
    this.idempotency = deps.idempotency;
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  async resolve(req: ResolveTeamMembershipRequest): Promise<HandlerResult<ResolveTeamMembershipResponse>> {
    const key = idempotencyKey(req);
    const cached = await this.idempotency.get(key);
    if (cached) {
      return { ok: true, value: cached };
    }

    let record: TeamMembershipRecord | null;
    try {
      record = await this.repo.findByTeamAndUser(req.tenantId, req.teamId, req.userId);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'failed to load team membership',
          details: { cause: err instanceof Error ? err.message : String(err) },
        },
      };
    }

    const resolvedAt = this.clock.now().toISOString();
    const member = record !== null && record.active;
    const response: ResolveTeamMembershipResponse = {
      tenantId: req.tenantId,
      teamId: req.teamId,
      userId: req.userId,
      member,
      role: member && record ? record.role : null,
      resolvedAt,
    };

    await this.idempotency.set(key, response);
    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  traceId?: string;
}

export function createResolveTeamMembershipHandler(deps: HandlerDeps) {
  const service = new ResolveTeamMembershipService(deps);
  return async function handle(
    input: unknown,
    _ctx: HandlerContext = {},
  ): Promise<HandlerResult<ResolveTeamMembershipResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    return service.resolve(validated.value);
  };
}

export class InMemoryMembershipRepo implements MembershipRepo {
  private readonly rows = new Map<string, TeamMembershipRecord>();

  private static key(tenantId: string, teamId: string, userId: string): string {
    return `${tenantId}|${teamId}|${userId}`;
  }

  seed(record: TeamMembershipRecord): void {
    this.rows.set(InMemoryMembershipRepo.key(record.tenantId, record.teamId, record.userId), record);
  }

  async findByTeamAndUser(
    tenantId: string,
    teamId: string,
    userId: string,
  ): Promise<TeamMembershipRecord | null> {
    return this.rows.get(InMemoryMembershipRepo.key(tenantId, teamId, userId)) ?? null;
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly store = new Map<string, ResolveTeamMembershipResponse>();
  public writes = 0;

  async get(key: string): Promise<ResolveTeamMembershipResponse | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: ResolveTeamMembershipResponse): Promise<void> {
    this.writes += 1;
    this.store.set(key, value);
  }
}

export function newRequestId(): string {
  return randomUUID();
}
