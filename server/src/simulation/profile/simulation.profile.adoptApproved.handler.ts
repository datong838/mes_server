import { randomUUID } from 'node:crypto';

/**
 * simulation.profile.adoptApproved
 *
 * 采纳一个已审批通过的仿真档案（profile）版本，将其标记为当前生效版本。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但保持职责边界清晰。
 */

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------

export const AdoptApprovedErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  VERSION_NOT_FOUND: 'VERSION_NOT_FOUND',
  VERSION_NOT_APPROVED: 'VERSION_NOT_APPROVED',
  ALREADY_ADOPTED: 'ALREADY_ADOPTED',
  CONFLICT: 'CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

export type AdoptApprovedErrorCode =
  (typeof AdoptApprovedErrorCode)[keyof typeof AdoptApprovedErrorCode];

export class AdoptApprovedError extends Error {
  readonly code: AdoptApprovedErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: AdoptApprovedErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AdoptApprovedError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type ProfileVersionStatus = 'draft' | 'pending' | 'approved' | 'rejected';

export interface ProfileVersionRecord {
  readonly versionId: string;
  readonly profileId: string;
  readonly tenantId: string;
  readonly status: ProfileVersionStatus;
  readonly adopted: boolean;
  readonly revision: number;
  readonly approvedAt: string | null;
}

export interface ProfileRecord {
  readonly profileId: string;
  readonly tenantId: string;
  readonly currentVersionId: string | null;
  readonly revision: number;
}

export interface AdoptApprovedRequest {
  readonly tenantId: string;
  readonly profileId: string;
  readonly versionId: string;
  /** 幂等键：同一 key 重复提交返回首次结果。 */
  readonly idempotencyKey: string;
  /** 期望的 profile 当前 revision，用于乐观并发控制（可选）。 */
  readonly expectedRevision?: number;
  readonly actorId?: string;
}

export interface AdoptApprovedResponse {
  readonly profileId: string;
  readonly adoptedVersionId: string;
  readonly previousVersionId: string | null;
  readonly revision: number;
  readonly adoptedAt: string;
  readonly idempotentReplay: boolean;
}

// ---------------------------------------------------------------------------
// Repo 层（数据访问抽象）
// ---------------------------------------------------------------------------

export interface ProfileRepo {
  getProfile(tenantId: string, profileId: string): Promise<ProfileRecord | null>;
  getVersion(
    tenantId: string,
    profileId: string,
    versionId: string,
  ): Promise<ProfileVersionRecord | null>;
  /** 原子地把 profile 的 currentVersionId 切到 versionId，返回更新后的 profile。 */
  adoptVersionAtomic(input: {
    tenantId: string;
    profileId: string;
    versionId: string;
    expectedRevision: number;
    adoptedAt: string;
  }): Promise<ProfileRecord>;
}

export interface IdempotencyStore {
  get(key: string): Promise<AdoptApprovedResponse | null>;
  put(key: string, value: AdoptApprovedResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface AdoptApprovedDeps {
  readonly profileRepo: ProfileRepo;
  readonly idempotencyStore: IdempotencyStore;
  readonly clock?: Clock;
  readonly newId?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertRequest(input: unknown): AdoptApprovedRequest {
  if (input == null || typeof input !== 'object') {
    throw new AdoptApprovedError(
      AdoptApprovedErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    throw new AdoptApprovedError(
      AdoptApprovedErrorCode.INVALID_ARGUMENT,
      'tenantId is required and must be a non-empty string',
      { field: 'tenantId' },
    );
  }
  if (!isNonEmptyString(raw.profileId)) {
    throw new AdoptApprovedError(
      AdoptApprovedErrorCode.INVALID_ARGUMENT,
      'profileId is required and must be a non-empty string',
      { field: 'profileId' },
    );
  }
  if (!isNonEmptyString(raw.versionId)) {
    throw new AdoptApprovedError(
      AdoptApprovedErrorCode.INVALID_ARGUMENT,
      'versionId is required and must be a non-empty string',
      { field: 'versionId' },
    );
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new AdoptApprovedError(
      AdoptApprovedErrorCode.INVALID_ARGUMENT,
      'idempotencyKey is required and must be a non-empty string',
      { field: 'idempotencyKey' },
    );
  }

  let expectedRevision: number | undefined;
  if (raw.expectedRevision !== undefined && raw.expectedRevision !== null) {
    if (
      typeof raw.expectedRevision !== 'number' ||
      !Number.isInteger(raw.expectedRevision) ||
      raw.expectedRevision < 0
    ) {
      throw new AdoptApprovedError(
        AdoptApprovedErrorCode.INVALID_ARGUMENT,
        'expectedRevision must be a non-negative integer',
        { field: 'expectedRevision' },
      );
    }
    expectedRevision = raw.expectedRevision;
  }

  let actorId: string | undefined;
  if (raw.actorId !== undefined && raw.actorId !== null) {
    if (!isNonEmptyString(raw.actorId)) {
      throw new AdoptApprovedError(
        AdoptApprovedErrorCode.INVALID_ARGUMENT,
        'actorId must be a non-empty string when provided',
        { field: 'actorId' },
      );
    }
    actorId = raw.actorId;
  }

  const req: AdoptApprovedRequest = {
    tenantId: raw.tenantId,
    profileId: raw.profileId,
    versionId: raw.versionId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (expectedRevision !== undefined) {
    (req as { expectedRevision?: number }).expectedRevision = expectedRevision;
  }
  if (actorId !== undefined) {
    (req as { actorId?: string }).actorId = actorId;
  }
  return req;
}

// ---------------------------------------------------------------------------
// Service 层（业务规则）
// ---------------------------------------------------------------------------

export class AdoptApprovedService {
  private readonly profileRepo: ProfileRepo;
  private readonly idempotencyStore: IdempotencyStore;
  private readonly clock: Clock;

  constructor(deps: AdoptApprovedDeps) {
    this.profileRepo = deps.profileRepo;
    this.idempotencyStore = deps.idempotencyStore;
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  async execute(req: AdoptApprovedRequest): Promise<AdoptApprovedResponse> {
    const idemKey = `${req.tenantId}:${req.idempotencyKey}`;

    const cached = await this.idempotencyStore.get(idemKey);
    if (cached !== null) {
      return { ...cached, idempotentReplay: true };
    }

    const profile = await this.profileRepo.getProfile(req.tenantId, req.profileId);
    if (profile === null) {
      throw new AdoptApprovedError(
        AdoptApprovedErrorCode.PROFILE_NOT_FOUND,
        `profile ${req.profileId} not found`,
        { profileId: req.profileId },
      );
    }

    const version = await this.profileRepo.getVersion(
      req.tenantId,
      req.profileId,
      req.versionId,
    );
    if (version === null) {
      throw new AdoptApprovedError(
        AdoptApprovedErrorCode.VERSION_NOT_FOUND,
        `version ${req.versionId} not found for profile ${req.profileId}`,
        { profileId: req.profileId, versionId: req.versionId },
      );
    }

    if (version.status !== 'approved') {
      throw new AdoptApprovedError(
        AdoptApprovedErrorCode.VERSION_NOT_APPROVED,
        `version ${req.versionId} is not approved (status=${version.status})`,
        { versionId: req.versionId, status: version.status },
      );
    }

    if (profile.currentVersionId === req.versionId) {
      const replay: AdoptApprovedResponse = {
        profileId: profile.profileId,
        adoptedVersionId: req.versionId,
        previousVersionId: profile.currentVersionId,
        revision: profile.revision,
        adoptedAt: version.approvedAt ?? this.clock.now().toISOString(),
        idempotentReplay: true,
      };
      await this.idempotencyStore.put(idemKey, replay);
      return replay;
    }

    const expectedRevision = req.expectedRevision ?? profile.revision;
    if (expectedRevision !== profile.revision) {
      throw new AdoptApprovedError(
        AdoptApprovedErrorCode.CONFLICT,
        `revision mismatch: expected ${expectedRevision}, actual ${profile.revision}`,
        { expectedRevision, actualRevision: profile.revision },
      );
    }

    const adoptedAt = this.clock.now().toISOString();
    const updated = await this.profileRepo.adoptVersionAtomic({
      tenantId: req.tenantId,
      profileId: req.profileId,
      versionId: req.versionId,
      expectedRevision,
      adoptedAt,
    });

    const response: AdoptApprovedResponse = {
      profileId: updated.profileId,
      adoptedVersionId: req.versionId,
      previousVersionId: profile.currentVersionId,
      revision: updated.revision,
      adoptedAt,
      idempotentReplay: false,
    };

    await this.idempotencyStore.put(idemKey, response);
    return response;
  }
}

// ---------------------------------------------------------------------------
// Handler 层（入参校验 + 编排）
// ---------------------------------------------------------------------------

export interface HandlerResult {
  readonly status: number;
  readonly body: AdoptApprovedResponse | { code: string; message: string; details?: Record<string, unknown> };
}

export interface AdoptApprovedHandler {
  handle(input: unknown): Promise<HandlerResult>;
}

export function createAdoptApprovedHandler(deps: AdoptApprovedDeps): AdoptApprovedHandler {
  const service = new AdoptApprovedService(deps);

  return {
    async handle(input: unknown): Promise<HandlerResult> {
      let req: AdoptApprovedRequest;
      try {
        req = assertRequest(input);
      } catch (err) {
        if (err instanceof AdoptApprovedError) {
          return {
            status: 400,
            body: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
          };
        }
        return {
          status: 500,
          body: { code: AdoptApprovedErrorCode.INTERNAL, message: 'unexpected validation failure' },
        };
      }

      try {
        const result = await service.execute(req);
        return { status: 200, body: result };
      } catch (err) {
        if (err instanceof AdoptApprovedError) {
          const status = mapErrorToStatus(err.code);
          return {
            status,
            body: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
          };
        }
        return {
          status: 500,
          body: { code: AdoptApprovedErrorCode.INTERNAL, message: 'internal error' },
        };
      }
    },
  };
}

function mapErrorToStatus(code: AdoptApprovedErrorCode): number {
  switch (code) {
    case AdoptApprovedErrorCode.INVALID_ARGUMENT:
      return 400;
    case AdoptApprovedErrorCode.PROFILE_NOT_FOUND:
    case AdoptApprovedErrorCode.VERSION_NOT_FOUND:
      return 404;
    case AdoptApprovedErrorCode.VERSION_NOT_APPROVED:
      return 409;
    case AdoptApprovedErrorCode.ALREADY_ADOPTED:
    case AdoptApprovedErrorCode.CONFLICT:
      return 409;
    case AdoptApprovedErrorCode.INTERNAL:
    default:
      return 500;
  }
}

// ---------------------------------------------------------------------------
// 内存实现（供测试与本地运行使用；生产由 DDL 层注入真实 repo）
// ---------------------------------------------------------------------------

export interface InMemorySeed {
  readonly profiles?: readonly ProfileRecord[];
  readonly versions?: readonly ProfileVersionRecord[];
}

export interface InMemoryStores {
  readonly profileRepo: ProfileRepo;
  readonly idempotencyStore: IdempotencyStore;
}

export function createInMemoryStores(seed: InMemorySeed = {}): InMemoryStores {
  const profiles = new Map<string, ProfileRecord>();
  const versions = new Map<string, ProfileVersionRecord>();
  const idem = new Map<string, AdoptApprovedResponse>();

  const profileKey = (tenantId: string, profileId: string): string => `${tenantId}::${profileId}`;
  const versionKey = (tenantId: string, profileId: string, versionId: string): string =>
    `${tenantId}::${profileId}::${versionId}`;

  for (const p of seed.profiles ?? []) {
    profiles.set(profileKey(p.tenantId, p.profileId), p);
  }
  for (const v of seed.versions ?? []) {
    versions.set(versionKey(v.tenantId, v.profileId, v.versionId), v);
  }

  const profileRepo: ProfileRepo = {
    async getProfile(tenantId: string, profileId: string): Promise<ProfileRecord | null> {
      return profiles.get(profileKey(tenantId, profileId)) ?? null;
    },
    async getVersion(
      tenantId: string,
      profileId: string,
      versionId: string,
    ): Promise<ProfileVersionRecord | null> {
      return versions.get(versionKey(tenantId, profileId, versionId)) ?? null;
    },
    async adoptVersionAtomic(input: {
      tenantId: string;
      profileId: string;
      versionId: string;
      expectedRevision: number;
      adoptedAt: string;
    }): Promise<ProfileRecord> {
      const key = profileKey(input.tenantId, input.profileId);
      const current = profiles.get(key);
      if (current === undefined) {
        throw new AdoptApprovedError(
          AdoptApprovedErrorCode.PROFILE_NOT_FOUND,
          `profile ${input.profileId} not found`,
        );
      }
      if (current.revision !== input.expectedRevision) {
        throw new AdoptApprovedError(
          AdoptApprovedErrorCode.CONFLICT,
          `revision mismatch during adopt: expected ${input.expectedRevision}, actual ${current.revision}`,
        );
      }
      const next: ProfileRecord = {
        profileId: current.profileId,
        tenantId: current.tenantId,
        currentVersionId: input.versionId,
        revision: current.revision + 1,
      };
      profiles.set(key, next);
      return next;
    },
  };

  const idempotencyStore: IdempotencyStore = {
    async get(key: string): Promise<AdoptApprovedResponse | null> {
      return idem.get(key) ?? null;
    },
    async put(key: string, value: AdoptApprovedResponse): Promise<void> {
      idem.set(key, value);
    },
  };

  return { profileRepo, idempotencyStore };
}

/** 生成一个幂等键（供调用方使用）。 */
export function newIdempotencyKey(newId?: () => string): string {
  const gen = newId ?? randomUUID;
  return gen();
}
