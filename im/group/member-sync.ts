/**
 * member-sync.ts — 群成员同步（Q1-member-sync）
 *
 * 分层：
 * - handler: syncMembers / handleSyncRequest —— 入参校验 + 编排 + 错误码
 * - service: MemberSyncService —— 业务规则（新增/更新/移除成员，幂等）
 * - repo:    MemberRepo / GroupMemberRepo —— 数据访问（内存实现，可注入）
 *
 * 依赖上游 T-Q1-group-model 的群模型概念：群绑定域与项目，成员同步只作用于指定群。
 */

import { IdMap, IdMapError } from './idmap.js';

export type MemberRole = 'owner' | 'admin' | 'member';

export type MemberSyncErrorCode =
  | 'INVALID_ARGUMENT'
  | 'GROUP_NOT_FOUND'
  | 'MEMBER_NOT_FOUND'
  | 'CONFLICT';

export class MemberSyncError extends Error {
  public readonly code: MemberSyncErrorCode;

  constructor(code: MemberSyncErrorCode, message: string) {
    super(message);
    this.name = 'MemberSyncError';
    this.code = code;
  }
}

export interface GroupMember {
  readonly groupId: string;
  readonly memberId: string;
  readonly externalId: string;
  readonly role: MemberRole;
  readonly updatedAt: number;
}

export interface IncomingMember {
  readonly externalId: string;
  readonly role?: MemberRole;
}

export interface SyncMembersInput {
  readonly groupId: string;
  readonly members: readonly IncomingMember[];
  /** true 时以入参为全量快照，未出现的成员会被移除；默认 false 为增量合并。 */
  readonly replace?: boolean;
}

export interface SyncMembersResult {
  readonly groupId: string;
  readonly added: string[];
  readonly updated: string[];
  readonly removed: string[];
  readonly unchanged: string[];
  readonly total: number;
  /** true 表示命中幂等缓存（同一 requestId 的重复提交） */
  readonly replayed: boolean;
}

/* ------------------------------- repo 层 ------------------------------- */

export interface GroupMemberRepo {
  groupExists(groupId: string): boolean;
  listByGroup(groupId: string): GroupMember[];
  get(groupId: string, memberId: string): GroupMember | undefined;
  upsert(member: GroupMember): void;
  remove(groupId: string, memberId: string): boolean;
}

export interface InMemoryGroupMemberRepoOptions {
  readonly knownGroups?: readonly string[];
}

export function createInMemoryGroupMemberRepo(
  options: InMemoryGroupMemberRepoOptions = {},
): GroupMemberRepo {
  const groups = new Set<string>(options.knownGroups ?? []);
  const members = new Map<string, Map<string, GroupMember>>();

  const keyOf = (groupId: string): string => groupId;

  return {
    groupExists(groupId: string): boolean {
      return groups.has(keyOf(groupId));
    },
    listByGroup(groupId: string): GroupMember[] {
      const bucket = members.get(keyOf(groupId));
      if (bucket === undefined) {
        return [];
      }
      return Array.from(bucket.values());
    },
    get(groupId: string, memberId: string): GroupMember | undefined {
      const bucket = members.get(keyOf(groupId));
      if (bucket === undefined) {
        return undefined;
      }
      return bucket.get(memberId);
    },
    upsert(member: GroupMember): void {
      const key = keyOf(member.groupId);
      groups.add(key);
      let bucket = members.get(key);
      if (bucket === undefined) {
        bucket = new Map<string, GroupMember>();
        members.set(key, bucket);
      }
      bucket.set(member.memberId, member);
    },
    remove(groupId: string, memberId: string): boolean {
      const bucket = members.get(keyOf(groupId));
      if (bucket === undefined) {
        return false;
      }
      return bucket.delete(memberId);
    },
  };
}

/* ------------------------------ service 层 ----------------------------- */

export interface MemberSyncServiceDeps {
  readonly repo: GroupMemberRepo;
  readonly idMap: IdMap;
  readonly now?: () => number;
}

const VALID_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];

function isMemberRole(value: unknown): value is MemberRole {
  return typeof value === 'string' && (VALID_ROLES as readonly string[]).includes(value);
}

export class MemberSyncService {
  private readonly repo: GroupMemberRepo;
  private readonly idMap: IdMap;
  private readonly now: () => number;

  constructor(deps: MemberSyncServiceDeps) {
    this.repo = deps.repo;
    this.idMap = deps.idMap;
    this.now = deps.now ?? Date.now;
  }

  sync(input: SyncMembersInput): SyncMembersResult {
    const { groupId, members } = input;
    const replace = input.replace === true;

    if (!this.repo.groupExists(groupId)) {
      throw new MemberSyncError('GROUP_NOT_FOUND', `group ${groupId} not found`);
    }

    const added: string[] = [];
    const updated: string[] = [];
    const unchanged: string[] = [];
    const seen = new Set<string>();
    const timestamp = this.now();

    for (const incoming of members) {
      const memberId = this.resolveMemberId(incoming.externalId);
      if (seen.has(memberId)) {
        throw new MemberSyncError(
          'CONFLICT',
          `duplicate member in payload: ${incoming.externalId}`,
        );
      }
      seen.add(memberId);

      const role: MemberRole = incoming.role ?? 'member';
      const existing = this.repo.get(groupId, memberId);

      if (existing === undefined) {
        this.repo.upsert({
          groupId,
          memberId,
          externalId: incoming.externalId,
          role,
          updatedAt: timestamp,
        });
        added.push(memberId);
        continue;
      }

      if (existing.role === role && existing.externalId === incoming.externalId) {
        unchanged.push(memberId);
        continue;
      }

      this.repo.upsert({
        groupId,
        memberId,
        externalId: incoming.externalId,
        role,
        updatedAt: timestamp,
      });
      updated.push(memberId);
    }

    const removed: string[] = [];
    if (replace) {
      for (const existing of this.repo.listByGroup(groupId)) {
        if (!seen.has(existing.memberId)) {
          this.repo.remove(groupId, existing.memberId);
          removed.push(existing.memberId);
        }
      }
    }

    const total = this.repo.listByGroup(groupId).length;

    return { groupId, added, updated, removed, unchanged, total, replayed: false };
  }

  private resolveMemberId(externalId: string): string {
    try {
      return this.idMap.resolveMemberId(externalId);
    } catch (error) {
      if (error instanceof IdMapError && error.code === 'NOT_FOUND') {
        throw new MemberSyncError(
          'MEMBER_NOT_FOUND',
          `external member ${externalId} is not mapped`,
        );
      }
      throw error;
    }
  }
}

/* ------------------------------ handler 层 ----------------------------- */

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MemberSyncError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value;
}

function parseIncomingMember(raw: unknown, index: number): IncomingMember {
  if (raw === null || typeof raw !== 'object') {
    throw new MemberSyncError('INVALID_ARGUMENT', `members[${index}] must be an object`);
  }
  const record = raw as { externalId?: unknown; role?: unknown };
  const externalId = assertNonEmptyString(record.externalId, `members[${index}].externalId`);
  if (record.role !== undefined && !isMemberRole(record.role)) {
    throw new MemberSyncError(
      'INVALID_ARGUMENT',
      `members[${index}].role must be one of owner|admin|member`,
    );
  }
  const role: MemberRole | undefined = isMemberRole(record.role) ? record.role : undefined;
  return role === undefined ? { externalId } : { externalId, role };
}

export function parseSyncMembersInput(raw: unknown): SyncMembersInput {
  if (raw === null || typeof raw !== 'object') {
    throw new MemberSyncError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const record = raw as { groupId?: unknown; members?: unknown; replace?: unknown };
  const groupId = assertNonEmptyString(record.groupId, 'groupId');

  if (!Array.isArray(record.members)) {
    throw new MemberSyncError('INVALID_ARGUMENT', 'members must be an array');
  }
  const members = record.members.map((item: unknown, index: number) =>
    parseIncomingMember(item, index),
  );

  if (record.replace !== undefined && typeof record.replace !== 'boolean') {
    throw new MemberSyncError('INVALID_ARGUMENT', 'replace must be a boolean');
  }
  const replace = record.replace === true;

  return { groupId, members, replace };
}

export interface SyncMembersHandlerDeps {
  readonly service: MemberSyncService;
}

export interface HandlerResponse<T> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: { readonly code: MemberSyncErrorCode; readonly message: string };
}

/** handler：校验入参并编排 service，统一返回错误码。 */
export function handleSyncRequest(
  deps: SyncMembersHandlerDeps,
  raw: unknown,
): HandlerResponse<SyncMembersResult> {
  try {
    const input = parseSyncMembersInput(raw);
    const data = deps.service.sync(input);
    return { ok: true, data };
  } catch (error) {
    if (error instanceof MemberSyncError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    if (error instanceof IdMapError) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: error.message } };
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message } };
  }
}

/* ==================================================================== */
/* 契约层（以 group/member-sync.test.ts 为准）：成员全量快照同步           */
/* ==================================================================== */

export type SyncPlatform = 'wecom' | 'dingtalk' | 'feishu' | 'qq';

const SYNC_PLATFORMS: readonly SyncPlatform[] = ['wecom', 'dingtalk', 'feishu', 'qq'];

function isSyncPlatform(value: unknown): value is SyncPlatform {
  return typeof value === 'string' && (SYNC_PLATFORMS as readonly string[]).includes(value);
}

/** 同步依赖：repo 需要在 (groupId, memberId) 上可读写；now 可注入。 */
export interface MemberSyncDeps {
  readonly repo: GroupMemberRepo;
  readonly now?: () => number;
}

/** 构造默认依赖（内存 repo）。 */
export function createMemberSyncDeps(): MemberSyncDeps {
  return { repo: createInMemoryGroupMemberRepo() };
}

interface SyncPayloadMember {
  readonly externalId: string;
  readonly memberId: string;
  readonly role?: MemberRole;
}

interface SyncPayload {
  readonly groupId: string;
  readonly platform: SyncPlatform;
  readonly members: readonly SyncPayloadMember[];
  readonly requestId?: string;
  readonly now?: number;
}

const idempotencyCache = new Map<string, { signature: string; result: SyncMembersResult }>();

/** 清空幂等缓存（测试用；进程重启同样会清空）。 */
export function clearIdempotencyCache(): void {
  idempotencyCache.clear();
}

function parsePayload(raw: unknown): SyncPayload {
  if (raw === null || typeof raw !== 'object') {
    throw new MemberSyncError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const rec = raw as Record<string, unknown>;

  const groupId = assertNonEmptyString(rec['groupId'], 'groupId');

  const platform = rec['platform'];
  if (!isSyncPlatform(platform)) {
    throw new MemberSyncError(
      'INVALID_ARGUMENT',
      `platform must be one of ${SYNC_PLATFORMS.join('|')}（收到 ${String(platform)}）`,
    );
  }

  const rawMembers = rec['members'];
  if (!Array.isArray(rawMembers)) {
    throw new MemberSyncError('INVALID_ARGUMENT', 'members must be an array');
  }

  const seenExternal = new Set<string>();
  const members: SyncPayloadMember[] = [];
  rawMembers.forEach((item: unknown, index: number) => {
    if (item === null || typeof item !== 'object') {
      throw new MemberSyncError('INVALID_ARGUMENT', `members[${index}] must be an object`);
    }
    const m = item as Record<string, unknown>;
    const externalId = assertNonEmptyString(m['externalId'], `members[${index}].externalId`);
    const memberId = assertNonEmptyString(m['memberId'], `members[${index}].memberId`);
    if (seenExternal.has(externalId)) {
      throw new MemberSyncError(
        'INVALID_ARGUMENT',
        `duplicate externalId in payload: ${externalId}`,
      );
    }
    seenExternal.add(externalId);

    const role = m['role'];
    if (role !== undefined && !isMemberRole(role)) {
      throw new MemberSyncError(
        'INVALID_ARGUMENT',
        `members[${index}].role must be one of owner|admin|member`,
      );
    }
    members.push(role === undefined ? { externalId, memberId } : { externalId, memberId, role });
  });

  const requestId = rec['requestId'];
  if (requestId !== undefined && (typeof requestId !== 'string' || requestId.trim().length === 0)) {
    throw new MemberSyncError('INVALID_ARGUMENT', 'requestId must be a non-empty string');
  }
  const now = rec['now'];
  if (now !== undefined && (typeof now !== 'number' || !Number.isFinite(now))) {
    throw new MemberSyncError('INVALID_ARGUMENT', 'now must be a finite number');
  }

  return {
    groupId,
    platform,
    members,
    ...(typeof requestId === 'string' ? { requestId: requestId.trim() } : {}),
    ...(typeof now === 'number' ? { now } : {}),
  };
}

function payloadSignature(p: SyncPayload): string {
  const members = [...p.members]
    .map((m) => `${m.externalId}|${m.memberId}|${m.role ?? 'member'}`)
    .sort();
  return JSON.stringify({ groupId: p.groupId, platform: p.platform, members });
}

/**
 * 群成员同步：以入参为**全量快照**（未出现的成员被移除）。
 * - 同一 requestId + 相同 payload → 幂等返回首次结果（replayed=true）
 * - 同一 requestId + 不同 payload → 抛 MemberSyncError（reused with different payload）
 */
export function syncMembers(deps: MemberSyncDeps, raw: unknown): SyncMembersResult {
  const payload = parsePayload(raw);

  const signature = payloadSignature(payload);
  if (payload.requestId !== undefined) {
    const cached = idempotencyCache.get(payload.requestId);
    if (cached !== undefined) {
      if (cached.signature !== signature) {
        throw new MemberSyncError(
          'CONFLICT',
          `requestId ${payload.requestId} reused with different payload`,
        );
      }
      return { ...cached.result, replayed: true };
    }
  }

  const timestamp = payload.now ?? deps.now?.() ?? Date.now();
  const incoming = new Map(payload.members.map((m) => [m.memberId, m]));

  const added: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];

  for (const [memberId, m] of incoming) {
    const role: MemberRole = m.role ?? 'member';
    const existing = deps.repo.get(payload.groupId, memberId);
    if (existing === undefined) {
      deps.repo.upsert({
        groupId: payload.groupId,
        memberId,
        externalId: m.externalId,
        role,
        updatedAt: timestamp,
      });
      added.push(memberId);
      continue;
    }
    if (existing.role === role && existing.externalId === m.externalId) {
      unchanged.push(memberId);
      continue;
    }
    deps.repo.upsert({
      groupId: payload.groupId,
      memberId,
      externalId: m.externalId,
      role,
      updatedAt: timestamp,
    });
    updated.push(memberId);
  }

  const removed: string[] = [];
  for (const existing of deps.repo.listByGroup(payload.groupId)) {
    if (!incoming.has(existing.memberId)) {
      deps.repo.remove(payload.groupId, existing.memberId);
      removed.push(existing.memberId);
    }
  }

  const result: SyncMembersResult = {
    groupId: payload.groupId,
    added: added.sort(),
    updated: updated.sort(),
    removed: removed.sort(),
    unchanged: unchanged.sort(),
    total: deps.repo.listByGroup(payload.groupId).length,
    replayed: false,
  };

  if (payload.requestId !== undefined) {
    idempotencyCache.set(payload.requestId, { signature, result });
  }
  return result;
}
