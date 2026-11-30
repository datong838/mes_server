import { randomUUID } from 'node:crypto';

export type RegisterApprovedStatus = 'approved' | 'rejected';

export interface RegisterApprovedRequest {
  profileId: string;
  reviewerId: string;
  decision: RegisterApprovedStatus;
  comment?: string;
  idempotencyKey: string;
}

export interface RegisterApprovedResponse {
  profileId: string;
  status: RegisterApprovedStatus;
  reviewedAt: string;
  reviewId: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PROFILE_NOT_FOUND'
  | 'PROFILE_ALREADY_REVIEWED'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ProfileRecord {
  profileId: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewedAt: string | null;
  reviewId: string | null;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: RegisterApprovedResponse;
}

export interface ProfileRepo {
  findById(profileId: string): Promise<ProfileRecord | null>;
  saveReview(record: ProfileRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  profileRepo: ProfileRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_COMMENT_LENGTH = 2000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult<RegisterApprovedRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { profileId, reviewerId, decision, comment, idempotencyKey } = input;
  if (typeof profileId !== 'string' || !ID_PATTERN.test(profileId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'profileId is invalid', details: { field: 'profileId' } } };
  }
  if (typeof reviewerId !== 'string' || !ID_PATTERN.test(reviewerId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reviewerId is invalid', details: { field: 'reviewerId' } } };
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'decision must be approved or rejected', details: { field: 'decision' } } };
  }
  if (comment !== undefined && (typeof comment !== 'string' || comment.length > MAX_COMMENT_LENGTH)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'comment is invalid', details: { field: 'comment' } } };
  }
  if (typeof idempotencyKey !== 'string' || !ID_PATTERN.test(idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }
  const normalized: RegisterApprovedRequest = { profileId, reviewerId, decision, idempotencyKey };
  if (comment !== undefined) {
    normalized.comment = comment;
  }
  return { ok: true, value: normalized };
}

function hashRequest(req: RegisterApprovedRequest): string {
  return [req.profileId, req.reviewerId, req.decision, req.comment ?? ''].join('|');
}

export function createRegisterApprovedHandler(deps: HandlerDeps) {
  return async function registerApproved(input: unknown): Promise<HandlerResult<RegisterApprovedResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;
    const requestHash = hashRequest(req);

    const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: { ...existing.response, idempotentReplay: true } };
    }

    const profile = await deps.profileRepo.findById(req.profileId);
    if (!profile) {
      return {
        ok: false,
        error: { code: 'PROFILE_NOT_FOUND', message: 'profile not found', details: { profileId: req.profileId } },
      };
    }
    if (profile.status !== 'pending') {
      return {
        ok: false,
        error: {
          code: 'PROFILE_ALREADY_REVIEWED',
          message: 'profile already reviewed',
          details: { profileId: req.profileId, status: profile.status },
        },
      };
    }

    const reviewedAt = deps.clock.now().toISOString();
    const reviewId = deps.idGenerator.next();
    const response: RegisterApprovedResponse = {
      profileId: req.profileId,
      status: req.decision,
      reviewedAt,
      reviewId,
      idempotentReplay: false,
    };

    await deps.profileRepo.saveReview({
      profileId: profile.profileId,
      status: req.decision,
      reviewedAt,
      reviewId,
    });
    await deps.idempotencyRepo.save({ idempotencyKey: req.idempotencyKey, requestHash, response });

    return { ok: true, value: response };
  };
}

export interface InMemoryStore {
  profiles: Map<string, ProfileRecord>;
  idempotency: Map<string, IdempotencyRecord>;
}

export function createInMemoryDeps(seedProfiles: ProfileRecord[] = []): HandlerDeps & { store: InMemoryStore } {
  const store: InMemoryStore = {
    profiles: new Map(seedProfiles.map((p) => [p.profileId, { ...p }])),
    idempotency: new Map(),
  };
  const profileRepo: ProfileRepo = {
    async findById(profileId) {
      const found = store.profiles.get(profileId);
      return found ? { ...found } : null;
    },
    async saveReview(record) {
      store.profiles.set(record.profileId, { ...record });
    },
  };
  const idempotencyRepo: IdempotencyRepo = {
    async find(key) {
      const found = store.idempotency.get(key);
      return found ? { ...found, response: { ...found.response } } : null;
    },
    async save(record) {
      store.idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
    },
  };
  const clock: Clock = { now: () => new Date('2024-01-01T00:00:00.000Z') };
  const idGenerator: IdGenerator = { next: () => randomUUID() };
  return { profileRepo, idempotencyRepo, clock, idGenerator, store };
}
