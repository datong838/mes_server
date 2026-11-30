import { randomUUID } from 'node:crypto';

/**
 * wiki.attachApprovedMembership
 *
 * 将已审批通过的成员关系（membership）挂载到 wiki 空间上。
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）
 * 全部合并在本文件内，但职责边界清晰。
 */

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------

export const WikiAttachMembershipErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

export type WikiAttachMembershipErrorCode =
  (typeof WikiAttachMembershipErrorCode)[keyof typeof WikiAttachMembershipErrorCode];

export interface HandlerError {
  code: WikiAttachMembershipErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

/** 泛型化类型守卫：入参类型必须泛型化，避免收窄失败（TS2345）。 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type MembershipRole = 'owner' | 'editor' | 'viewer';

export interface AttachApprovedMembershipRequest {
  wikiSpaceId: string;
  membershipId: string;
  userId: string;
  role: MembershipRole;
  approvedBy: string;
  approvedAt: string;
}

export interface AttachApprovedMembershipResponse {
  attachmentId: string;
  wikiSpaceId: string;
  membershipId: string;
  userId: string;
  role: MembershipRole;
  attachedAt: string;
}

/** 已审批成员关系记录（来自审批域，冻结表结构）。 */
export interface ApprovedMembershipRecord {
  membershipId: string;
  userId: string;
  role: MembershipRole;
  status: 'approved' | 'pending' | 'revoked';
  approvedBy: string;
  approvedAt: string;
}

/** 挂载记录（wiki 域持久化）。 */
export interface MembershipAttachmentRecord {
  attachmentId: string;
  wikiSpaceId: string;
  membershipId: string;
  userId: string;
  role: MembershipRole;
  attachedAt: string;
}

export interface WikiSpaceRecord {
  wikiSpaceId: string;
  tenantId: string;
  archived: boolean;
}

// ---------------------------------------------------------------------------
// Repo 层
// ---------------------------------------------------------------------------

export interface WikiAttachMembershipRepo {
  getWikiSpace(wikiSpaceId: string): Promise<WikiSpaceRecord | null>;
  getApprovedMembership(membershipId: string): Promise<ApprovedMembershipRecord | null>;
  findAttachment(
    wikiSpaceId: string,
    membershipId: string,
  ): Promise<MembershipAttachmentRecord | null>;
  insertAttachment(record: MembershipAttachmentRecord): Promise<MembershipAttachmentRecord>;
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface WikiAttachMembershipDeps {
  repo: WikiAttachMembershipRepo;
  /** 生成新 id；默认 randomUUID（两边都是函数，类型一致）。 */
  newId?: () => string;
  /** 当前时间 ISO 字符串；默认 new Date().toISOString。 */
  now?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

const ROLES: readonly MembershipRole[] = ['owner', 'editor', 'viewer'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isMembershipRole(v: unknown): v is MembershipRole {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

function isIsoDateString(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t);
}

function validateRequest(input: unknown): HandlerResult<AttachApprovedMembershipRequest> {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: {
        code: WikiAttachMembershipErrorCode.INVALID_ARGUMENT,
        message: 'request body must be an object',
      },
    };
  }

  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.wikiSpaceId)) {
    return {
      ok: false,
      error: {
        code: WikiAttachMembershipErrorCode.INVALID_ARGUMENT,
        message: 'wikiSpaceId is required',
        details: { field: 'wikiSpaceId' },
      },
    };
  }
  if (!isNonEmptyString(raw.membershipId)) {
    return {
      ok: false,
      error: {
        code: WikiAttachMembershipErrorCode.INVALID_ARGUMENT,
        message: 'membershipId is required',
        details: { field: 'membershipId' },
      },
    };
  }
  if (!isNonEmptyString(raw.userId)) {
    return {
      ok: false,
      error: {
        code: WikiAttachMembershipErrorCode.INVALID_ARGUMENT,
        message: 'userId is required',
        details: { field: 'userId' },
      },
    };
  }
  if (!isMembershipRole(raw.role)) {
    return {
      ok: false,
      error: {
        code: WikiAttachMembershipErrorCode.INVALID_ARGUMENT,
        message: `role must be one of ${ROLES.join(', ')}`,
        details: { field: 'role' },
      },
    };
  }
  if (!isNonEmptyString(raw.approvedBy)) {
    return {
      ok: false,
      error: {
        code: WikiAttachMembershipErrorCode.INVALID_ARGUMENT,
        message: 'approvedBy is required',
        details: { field: 'approvedBy' },
      },
    };
  }
  if (!isIsoDateString(raw.approvedAt)) {
    return {
      ok: false,
      error: {
        code: WikiAttachMembershipErrorCode.INVALID_ARGUMENT,
        message: 'approvedAt must be a valid ISO date string',
        details: { field: 'approvedAt' },
      },
    };
  }

  return {
    ok: true,
    value: {
      wikiSpaceId: raw.wikiSpaceId,
      membershipId: raw.membershipId,
      userId: raw.userId,
      role: raw.role,
      approvedBy: raw.approvedBy,
      approvedAt: raw.approvedAt,
    },
  };
}

// ---------------------------------------------------------------------------
// Service 层
// ---------------------------------------------------------------------------

export interface WikiAttachMembershipService {
  attach(
    req: AttachApprovedMembershipRequest,
  ): Promise<HandlerResult<AttachApprovedMembershipResponse>>;
}

export function createWikiAttachMembershipService(
  deps: WikiAttachMembershipDeps,
): WikiAttachMembershipService {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => string = deps.now ?? (() => new Date().toISOString());

  return {
    async attach(req) {
      const space = await deps.repo.getWikiSpace(req.wikiSpaceId);
      if (space === null) {
        return {
          ok: false,
          error: {
            code: WikiAttachMembershipErrorCode.NOT_FOUND,
            message: `wiki space not found: ${req.wikiSpaceId}`,
            details: { wikiSpaceId: req.wikiSpaceId },
          },
        };
      }
      if (space.archived) {
        return {
          ok: false,
          error: {
            code: WikiAttachMembershipErrorCode.CONFLICT,
            message: `wiki space is archived: ${req.wikiSpaceId}`,
            details: { wikiSpaceId: req.wikiSpaceId },
          },
        };
      }

      const membership = await deps.repo.getApprovedMembership(req.membershipId);
      if (membership === null) {
        return {
          ok: false,
          error: {
            code: WikiAttachMembershipErrorCode.NOT_FOUND,
            message: `membership not found: ${req.membershipId}`,
            details: { membershipId: req.membershipId },
          },
        };
      }
      if (membership.status !== 'approved') {
        return {
          ok: false,
          error: {
            code: WikiAttachMembershipErrorCode.CONFLICT,
            message: `membership is not approved: ${req.membershipId}`,
            details: { membershipId: req.membershipId, status: membership.status },
          },
        };
      }
      if (membership.userId !== req.userId) {
        return {
          ok: false,
          error: {
            code: WikiAttachMembershipErrorCode.CONFLICT,
            message: 'membership userId does not match request userId',
            details: { membershipId: req.membershipId },
          },
        };
      }
      if (membership.role !== req.role) {
        return {
          ok: false,
          error: {
            code: WikiAttachMembershipErrorCode.CONFLICT,
            message: 'membership role does not match request role',
            details: { membershipId: req.membershipId },
          },
        };
      }

      // 幂等：已挂载则直接返回既有记录
      const existing = await deps.repo.findAttachment(req.wikiSpaceId, req.membershipId);
      if (existing !== null) {
        return {
          ok: true,
          value: {
            attachmentId: existing.attachmentId,
            wikiSpaceId: existing.wikiSpaceId,
            membershipId: existing.membershipId,
            userId: existing.userId,
            role: existing.role,
            attachedAt: existing.attachedAt,
          },
        };
      }

      const record: MembershipAttachmentRecord = {
        attachmentId: newId(),
        wikiSpaceId: req.wikiSpaceId,
        membershipId: req.membershipId,
        userId: req.userId,
        role: req.role,
        attachedAt: now(),
      };

      const inserted = await deps.repo.insertAttachment(record);

      return {
        ok: true,
        value: {
          attachmentId: inserted.attachmentId,
          wikiSpaceId: inserted.wikiSpaceId,
          membershipId: inserted.membershipId,
          userId: inserted.userId,
          role: inserted.role,
          attachedAt: inserted.attachedAt,
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 层
// ---------------------------------------------------------------------------

export interface WikiAttachMembershipHandler {
  handle(input: unknown): Promise<HandlerResult<AttachApprovedMembershipResponse>>;
}

export function createWikiAttachMembershipHandler(
  deps: WikiAttachMembershipDeps,
): WikiAttachMembershipHandler {
  const service = createWikiAttachMembershipService(deps);

  return {
    async handle(input) {
      const validated = validateRequest(input);
      if (!validated.ok) {
        return validated;
      }
      try {
        return await service.attach(validated.value);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unexpected error';
        return {
          ok: false,
          error: {
            code: WikiAttachMembershipErrorCode.INTERNAL,
            message,
          },
        };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 内存 Repo（供测试与本地运行）
// ---------------------------------------------------------------------------

export interface InMemoryRepoSeed {
  spaces?: WikiSpaceRecord[];
  memberships?: ApprovedMembershipRecord[];
  attachments?: MembershipAttachmentRecord[];
}

export function createInMemoryRepo(seed: InMemoryRepoSeed = {}): WikiAttachMembershipRepo {
  const spaces = new Map<string, WikiSpaceRecord>();
  for (const s of seed.spaces ?? []) spaces.set(s.wikiSpaceId, s);

  const memberships = new Map<string, ApprovedMembershipRecord>();
  for (const m of seed.memberships ?? []) memberships.set(m.membershipId, m);

  const attachments: MembershipAttachmentRecord[] = [...(seed.attachments ?? [])];

  return {
    async getWikiSpace(wikiSpaceId) {
      return spaces.get(wikiSpaceId) ?? null;
    },
    async getApprovedMembership(membershipId) {
      return memberships.get(membershipId) ?? null;
    },
    async findAttachment(wikiSpaceId, membershipId) {
      const found = attachments.find(
        (a) => a.wikiSpaceId === wikiSpaceId && a.membershipId === membershipId,
      );
      return found ?? null;
    },
    async insertAttachment(record) {
      attachments.push(record);
      return record;
    },
  };
}
