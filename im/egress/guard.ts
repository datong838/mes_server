import { randomUUID } from 'node:crypto';

/**
 * T-Q3-egress-check
 * 出站（egress）消息守卫：在消息离开 MES 域、投递到 IM 之前做最后一道裁剪与审计。
 *
 * 依赖约定：
 * - T-Z2-visibility: project(reply, members) 按最窄权限成员裁剪，隐藏正文/标题/数量/片段，
 *   超范围降级为定向（targeted）。
 * - T-Q1-staff-identity: 员工微信 unionid / 企微 userid -> MES 工号 -> IM UserID（m_ 前缀）。
 *   角色直接取 MES IAM 岗位角色；群内不设访客角色；绑定须在已登录端确认工号，不接受群内自证。
 */

/** 可见性投影结果（来自 T-Z2-visibility）。 */
export interface ProjectedReply {
  /** 裁剪后的正文，可能为空串（被隐藏）。 */
  body: string;
  /** 裁剪后的标题，可能为空串（被隐藏）。 */
  title: string;
  /** 裁剪后的数量字段，可能为 null（被隐藏）。 */
  count: number | null;
  /** 裁剪后的片段，可能为空数组（被隐藏）。 */
  snippets: string[];
  /** 是否因超范围而降级为定向投递。 */
  targeted: boolean;
  /** 定向投递的接收者 IM UserID 列表（targeted=true 时非空）。 */
  targetUserIds: string[];
}

/** 群成员（来自 T-Z2-visibility 的 members 入参形态）。 */
export interface GroupMember {
  /** IM UserID，m_ 前缀。 */
  userId: string;
  /** MES IAM 岗位角色。 */
  role: string;
  /** 是否访客；群内不设访客角色，出现即视为非法。 */
  guest?: boolean;
}

/** 待出站的消息。 */
export interface EgressMessage {
  /** 消息所属会话/群 ID。 */
  conversationId: string;
  /** 原始回复内容。 */
  reply: {
    body: string;
    title: string;
    count: number | null;
    snippets: string[];
  };
  /** 群成员列表。 */
  members: GroupMember[];
}

/** 出站守卫结果。 */
export interface EgressResult {
  /** 是否允许出站。 */
  allowed: boolean;
  /** 错误码，allowed=false 时非空。 */
  code: EgressErrorCode | null;
  /** 人类可读说明。 */
  message: string;
  /** 实际投递的投影结果，allowed=false 时为 null。 */
  projected: ProjectedReply | null;
  /** 审计追踪 ID。 */
  traceId: string;
}

/** 错误码。 */
export type EgressErrorCode =
  | 'INVALID_INPUT'
  | 'EMPTY_MEMBERS'
  | 'GUEST_ROLE_FORBIDDEN'
  | 'INVALID_USER_ID'
  | 'DUPLICATE_SUBMIT';

/** 可见性投影函数签名（T-Z2-visibility 的 project）。 */
export type ProjectFn = (
  reply: EgressMessage['reply'],
  members: GroupMember[],
) => ProjectedReply;

/** 守卫依赖。 */
export interface EgressDeps {
  /** 可见性投影实现，默认使用内置 fallbackProject。 */
  project?: ProjectFn;
  /** 幂等键生成器，默认 randomUUID。 */
  newId?: () => string;
  /** 幂等存储，默认进程内 Map。 */
  seen?: Set<string>;
}

const IM_USER_ID_PREFIX = 'm_';

/** 运行时判空（不改变静态类型）。 */
function isObjectLike(v: unknown): boolean {
  return v != null && typeof v === 'object';
}

/** 校验 IM UserID 形态：m_ 前缀 + 非空主体。 */
export function isValidImUserId(userId: string): boolean {
  return typeof userId === 'string' && userId.startsWith(IM_USER_ID_PREFIX) && userId.length > IM_USER_ID_PREFIX.length;
}

/**
 * 内置可见性投影 fallback：
 * 按最窄权限成员裁剪；隐藏正文/标题/数量/片段；超范围降级为定向。
 * 真实实现由 T-Z2-visibility 注入，此处保证守卫可独立运行。
 */
export function fallbackProject(
  reply: EgressMessage['reply'],
  members: GroupMember[],
): ProjectedReply {
  const hasGuest = members.some((m) => m.guest === true);
  const roles = new Set(members.map((m) => m.role));
  // 最窄权限：只要存在非管理角色，就按最窄裁剪。
  const narrow = hasGuest || roles.size > 1 || roles.has('guest');
  if (!narrow) {
    return {
      body: reply.body,
      title: reply.title,
      count: reply.count,
      snippets: reply.snippets.slice(),
      targeted: false,
      targetUserIds: [],
    };
  }
  return {
    body: '',
    title: '',
    count: null,
    snippets: [],
    targeted: true,
    targetUserIds: members.filter((m) => m.role === 'admin').map((m) => m.userId),
  };
}

/** 入参校验：返回错误码或 null。 */
export function validateEgressMessage(msg: EgressMessage): EgressErrorCode | null {
  if (!isObjectLike(msg)) {
    return 'INVALID_INPUT';
  }
  if (typeof msg.conversationId !== 'string' || msg.conversationId.length === 0) {
    return 'INVALID_INPUT';
  }
  if (!isObjectLike(msg.reply)) {
    return 'INVALID_INPUT';
  }
  if (typeof msg.reply.body !== 'string' || typeof msg.reply.title !== 'string') {
    return 'INVALID_INPUT';
  }
  if (msg.reply.count !== null && typeof msg.reply.count !== 'number') {
    return 'INVALID_INPUT';
  }
  if (!Array.isArray(msg.reply.snippets) || msg.reply.snippets.some((s) => typeof s !== 'string')) {
    return 'INVALID_INPUT';
  }
  if (!Array.isArray(msg.members)) {
    return 'INVALID_INPUT';
  }
  if (msg.members.length === 0) {
    return 'EMPTY_MEMBERS';
  }
  for (const m of msg.members) {
    if (!isObjectLike(m)) {
      return 'INVALID_INPUT';
    }
    if (typeof m.userId !== 'string' || typeof m.role !== 'string' || m.role.length === 0) {
      return 'INVALID_INPUT';
    }
    if (!isValidImUserId(m.userId)) {
      return 'INVALID_USER_ID';
    }
    if (m.guest === true) {
      return 'GUEST_ROLE_FORBIDDEN';
    }
  }
  return null;
}

/** 幂等键：会话 + 正文摘要。 */
export function idempotencyKey(msg: EgressMessage): string {
  return `${msg.conversationId}::${msg.reply.title}::${msg.reply.body}`;
}

/**
 * 出站守卫主入口：校验 -> 幂等 -> 投影 -> 审计。
 */
export function checkEgress(msg: EgressMessage, deps: EgressDeps = {}): EgressResult {
  const newId = deps.newId ?? randomUUID;
  const traceId = newId();
  const project = deps.project ?? fallbackProject;
  const seen = deps.seen ?? defaultSeen;

  const invalid = validateEgressMessage(msg);
  if (invalid !== null) {
    return {
      allowed: false,
      code: invalid,
      message: `egress rejected: ${invalid}`,
      projected: null,
      traceId,
    };
  }

  const key = idempotencyKey(msg);
  if (seen.has(key)) {
    return {
      allowed: false,
      code: 'DUPLICATE_SUBMIT',
      message: 'egress rejected: duplicate submit',
      projected: null,
      traceId,
    };
  }
  seen.add(key);

  const projected = project(msg.reply, msg.members);
  return {
    allowed: true,
    code: null,
    message: projected.targeted ? 'egress allowed (targeted)' : 'egress allowed',
    projected,
    traceId,
  };
}

/** 默认幂等存储（进程内）。 */
const defaultSeen: Set<string> = new Set<string>();

/** 清空默认幂等存储，供测试使用。 */
export function resetDefaultSeen(): void {
  defaultSeen.clear();
}
