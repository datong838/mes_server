import { randomUUID } from 'node:crypto';

export type VisibilityLevel = 'public' | 'internal' | 'private' | 'targeted';

export interface Member {
  readonly id: string;
  /** 权限等级，数值越小权限越窄（0 = 最窄）。 */
  readonly level: number;
}

export interface Reply {
  readonly id: string;
  readonly title?: string;
  readonly body?: string;
  readonly count?: number;
  readonly snippet?: string;
  readonly visibility: VisibilityLevel;
  /** 定向投递的接收人；visibility === 'targeted' 时必填。 */
  readonly targets?: readonly string[];
}

export interface ProjectedReply {
  readonly id: string;
  readonly visibility: VisibilityLevel;
  readonly title?: string;
  readonly body?: string;
  readonly count?: number;
  readonly snippet?: string;
  readonly targets?: readonly string[];
  /** 被裁剪掉的字段名，便于审计。 */
  readonly redacted: readonly string[];
}

export type ProjectFn = (
  reply: Reply,
  members: readonly Member[],
) => ProjectedReply;

export const FALLBACK_ERRORS = {
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_REPLY: 'INVALID_REPLY',
  INVALID_MEMBERS: 'INVALID_MEMBERS',
  PROJECT_FAILED: 'PROJECT_FAILED',
  DUPLICATE_REQUEST: 'DUPLICATE_REQUEST',
} as const;

export type FallbackErrorCode =
  (typeof FALLBACK_ERRORS)[keyof typeof FALLBACK_ERRORS];

export class FallbackError extends Error {
  readonly code: FallbackErrorCode;

  constructor(code: FallbackErrorCode, message: string) {
    super(message);
    this.name = 'FallbackError';
    this.code = code;
  }
}

export interface FallbackRecord {
  readonly requestId: string;
  readonly replyId: string;
  readonly result: ProjectedReply;
  readonly reason: string;
  readonly createdAt: number;
}

export interface FallbackRepo {
  findByRequestId(requestId: string): FallbackRecord | undefined;
  save(record: FallbackRecord): void;
  list(): readonly FallbackRecord[];
}

export function createInMemoryFallbackRepo(): FallbackRepo {
  const store = new Map<string, FallbackRecord>();

  return {
    findByRequestId(requestId: string): FallbackRecord | undefined {
      return store.get(requestId);
    },
    save(record: FallbackRecord): void {
      store.set(record.requestId, record);
    },
    list(): readonly FallbackRecord[] {
      return Array.from(store.values());
    },
  };
}

export interface FallbackServiceDeps {
  readonly project: ProjectFn;
  readonly repo: FallbackRepo;
  readonly now?: () => number;
}

export interface FallbackInput {
  readonly requestId: string;
  readonly reply: Reply;
  readonly members: readonly Member[];
}

export interface FallbackOutcome {
  readonly requestId: string;
  readonly result: ProjectedReply;
  readonly reason: string;
  readonly idempotent: boolean;
}

const VISIBILITY_LEVELS: readonly VisibilityLevel[] = [
  'public',
  'internal',
  'private',
  'targeted',
];

function isVisibilityLevel(value: unknown): value is VisibilityLevel {
  return (
    typeof value === 'string' &&
    (VISIBILITY_LEVELS as readonly string[]).includes(value)
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isMember(value: unknown): value is Member {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { id?: unknown; level?: unknown };
  return (
    isNonEmptyString(candidate.id) &&
    typeof candidate.level === 'number' &&
    Number.isFinite(candidate.level)
  );
}

function isReply(value: unknown): value is Reply {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as {
    id?: unknown;
    visibility?: unknown;
    targets?: unknown;
  };
  if (!isNonEmptyString(candidate.id)) {
    return false;
  }
  if (!isVisibilityLevel(candidate.visibility)) {
    return false;
  }
  if (candidate.targets !== undefined) {
    if (!Array.isArray(candidate.targets)) {
      return false;
    }
    for (const target of candidate.targets) {
      if (!isNonEmptyString(target)) {
        return false;
      }
    }
  }
  return true;
}

function validateInput(input: FallbackInput): FallbackInput {
  if (input == null || typeof input !== 'object') {
    throw new FallbackError(
      FALLBACK_ERRORS.INVALID_INPUT,
      'input must be an object',
    );
  }
  if (!isNonEmptyString(input.requestId)) {
    throw new FallbackError(
      FALLBACK_ERRORS.INVALID_INPUT,
      'requestId must be a non-empty string',
    );
  }
  if (!isReply(input.reply)) {
    throw new FallbackError(
      FALLBACK_ERRORS.INVALID_REPLY,
      'reply is invalid',
    );
  }
  if (!Array.isArray(input.members)) {
    throw new FallbackError(
      FALLBACK_ERRORS.INVALID_MEMBERS,
      'members must be an array',
    );
  }
  for (const member of input.members) {
    if (!isMember(member)) {
      throw new FallbackError(
        FALLBACK_ERRORS.INVALID_MEMBERS,
        'member is invalid',
      );
    }
  }
  return input;
}

function describeReason(reply: Reply, result: ProjectedReply): string {
  if (result.redacted.length === 0) {
    return `projected as ${result.visibility}`;
  }
  return `projected as ${result.visibility} (from ${reply.visibility}); redacted: ${result.redacted.join(',')}`;
}

export function createFallbackService(deps: FallbackServiceDeps) {
  const now = deps.now ?? (() => Date.now());

  return {
    project(input: FallbackInput): FallbackOutcome {
      const validated = validateInput(input);

      const existing = deps.repo.findByRequestId(validated.requestId);
      if (existing !== undefined) {
        return {
          requestId: existing.requestId,
          result: existing.result,
          reason: existing.reason,
          idempotent: true,
        };
      }

      let result: ProjectedReply;
      try {
        result = deps.project(validated.reply, validated.members);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new FallbackError(
          FALLBACK_ERRORS.PROJECT_FAILED,
          `project failed: ${message}`,
        );
      }

      const reason = describeReason(validated.reply, result);
      const record: FallbackRecord = {
        requestId: validated.requestId,
        replyId: validated.reply.id,
        result,
        reason,
        createdAt: now(),
      };
      deps.repo.save(record);

      return {
        requestId: record.requestId,
        result: record.result,
        reason: record.reason,
        idempotent: false,
      };
    },
  };
}

export interface FallbackHandlerDeps extends FallbackServiceDeps {}

export type HandlerResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: { readonly code: FallbackErrorCode; readonly message: string } };

export function createFallbackHandler(deps: FallbackHandlerDeps) {
  const service = createFallbackService(deps);

  return {
    async handle(input: FallbackInput): Promise<HandlerResult<FallbackOutcome>> {
      try {
        const outcome = service.project(input);
        return { ok: true, data: outcome };
      } catch (err) {
        if (err instanceof FallbackError) {
          return {
            ok: false,
            error: { code: err.code, message: err.message },
          };
        }
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: { code: FALLBACK_ERRORS.PROJECT_FAILED, message },
        };
      }
    },
  };
}

export function createDefaultHandler(
  project: ProjectFn,
  repo: FallbackRepo = createInMemoryFallbackRepo(),
) {
  return createFallbackHandler({ project, repo });
}

export function createRequestId(): string {
  return randomUUID();
}
