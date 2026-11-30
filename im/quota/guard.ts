import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_MEMBERS_PER_GROUP = 20;
export const MAX_TOTAL_ACCOUNTS = 100;

export const QuotaErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  GROUP_NOT_FOUND: 'GROUP_NOT_FOUND',
  GROUP_ALREADY_EXISTS: 'GROUP_ALREADY_EXISTS',
  MEMBER_LIMIT_EXCEEDED: 'MEMBER_LIMIT_EXCEEDED',
  ACCOUNT_LIMIT_EXCEEDED: 'ACCOUNT_LIMIT_EXCEEDED',
  ALREADY_MEMBER: 'ALREADY_MEMBER',
} as const;

export type QuotaErrorCode = (typeof QuotaErrorCode)[keyof typeof QuotaErrorCode];

export class QuotaError extends Error {
  readonly code: QuotaErrorCode;

  constructor(code: QuotaErrorCode, message: string) {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
  }
}

export interface GroupRecord {
  groupId: string;
  members: string[];
}

export interface QuotaState {
  /** 累计已开通的 IM 账号（userId 集合） */
  accounts: string[];
  /** 群记录 */
  groups: GroupRecord[];
}

export interface JoinGroupInput {
  groupId: string;
  userId: string;
}

export interface CreateGroupInput {
  groupId: string;
  ownerUserId: string;
  memberUserIds?: string[];
}

export interface QuotaResult {
  ok: true;
  state: QuotaState;
}

export interface QuotaRepo {
  load(): QuotaState;
  save(state: QuotaState): void;
}

export function createEmptyState(): QuotaState {
  return { accounts: [], groups: [] };
}

function cloneState(state: QuotaState): QuotaState {
  return {
    accounts: [...state.accounts],
    groups: state.groups.map((g) => ({ groupId: g.groupId, members: [...g.members] })),
  };
}

export class InMemoryQuotaRepo implements QuotaRepo {
  private state: QuotaState;

  constructor(initial?: QuotaState) {
    this.state = initial ? cloneState(initial) : createEmptyState();
  }

  load(): QuotaState {
    return cloneState(this.state);
  }

  save(state: QuotaState): void {
    this.state = cloneState(state);
  }
}

export class FileQuotaRepo implements QuotaRepo {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  load(): QuotaState {
    if (!existsSync(this.filePath)) {
      return createEmptyState();
    }
    const raw = readFileSync(this.filePath, 'utf8');
    if (raw.trim() === '') {
      return createEmptyState();
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed == null || typeof parsed !== 'object') {
      return createEmptyState();
    }
    const obj = parsed as { accounts?: unknown; groups?: unknown };
    const accounts = Array.isArray(obj.accounts)
      ? obj.accounts.filter((a): a is string => typeof a === 'string')
      : [];
    const groups: GroupRecord[] = Array.isArray(obj.groups)
      ? obj.groups
          .filter((g): g is { groupId: unknown; members: unknown } => g != null && typeof g === 'object')
          .map((g) => ({
            groupId: typeof g.groupId === 'string' ? g.groupId : '',
            members: Array.isArray(g.members)
              ? g.members.filter((m): m is string => typeof m === 'string')
              : [],
          }))
          .filter((g) => g.groupId !== '')
      : [];
    return { accounts, groups };
  }

  save(state: QuotaState): void {
    const dir = dirname(this.filePath);
    if (dir !== '' && dir !== '.' && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(this.filePath, JSON.stringify(state, null, 2), 'utf8');
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

export function validateJoinGroupInput(input: unknown): JoinGroupInput {
  if (input == null || typeof input !== 'object') {
    throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'joinGroup input must be an object');
  }
  const obj = input as { groupId?: unknown; userId?: unknown };
  if (!isNonEmptyString(obj.groupId)) {
    throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'groupId must be a non-empty string');
  }
  if (!isNonEmptyString(obj.userId)) {
    throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'userId must be a non-empty string');
  }
  return { groupId: obj.groupId, userId: obj.userId };
}

export function validateCreateGroupInput(input: unknown): CreateGroupInput {
  if (input == null || typeof input !== 'object') {
    throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'createGroup input must be an object');
  }
  const obj = input as { groupId?: unknown; ownerUserId?: unknown; memberUserIds?: unknown };
  if (!isNonEmptyString(obj.groupId)) {
    throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'groupId must be a non-empty string');
  }
  if (!isNonEmptyString(obj.ownerUserId)) {
    throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'ownerUserId must be a non-empty string');
  }
  let memberUserIds: string[] | undefined;
  if (obj.memberUserIds !== undefined) {
    if (!Array.isArray(obj.memberUserIds)) {
      throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'memberUserIds must be an array of strings');
    }
    const list: string[] = [];
    for (const m of obj.memberUserIds) {
      if (!isNonEmptyString(m)) {
        throw new QuotaError(QuotaErrorCode.INVALID_INPUT, 'memberUserIds must contain non-empty strings');
      }
      list.push(m);
    }
    memberUserIds = list;
  }
  const result: CreateGroupInput = { groupId: obj.groupId, ownerUserId: obj.ownerUserId };
  if (memberUserIds !== undefined) {
    result.memberUserIds = memberUserIds;
  }
  return result;
}

function findGroup(state: QuotaState, groupId: string): GroupRecord | undefined {
  return state.groups.find((g) => g.groupId === groupId);
}

function uniqueMembers(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export class QuotaService {
  private readonly repo: QuotaRepo;

  constructor(repo: QuotaRepo) {
    this.repo = repo;
  }

  countAccounts(): number {
    return this.repo.load().accounts.length;
  }

  joinGroup(input: unknown): QuotaResult {
    const validated = validateJoinGroupInput(input);
    const state = this.repo.load();
    const group = findGroup(state, validated.groupId);
    if (group === undefined) {
      throw new QuotaError(QuotaErrorCode.GROUP_NOT_FOUND, `group not found: ${validated.groupId}`);
    }
    if (group.members.includes(validated.userId)) {
      // 幂等：已是成员，直接返回当前状态
      return { ok: true, state };
    }
    if (group.members.length >= MAX_MEMBERS_PER_GROUP) {
      throw new QuotaError(
        QuotaErrorCode.MEMBER_LIMIT_EXCEEDED,
        `group ${validated.groupId} reached max members ${MAX_MEMBERS_PER_GROUP}`,
      );
    }
    const isNewAccount = !state.accounts.includes(validated.userId);
    if (isNewAccount && state.accounts.length >= MAX_TOTAL_ACCOUNTS) {
      throw new QuotaError(
        QuotaErrorCode.ACCOUNT_LIMIT_EXCEEDED,
        `total accounts reached max ${MAX_TOTAL_ACCOUNTS}`,
      );
    }
    group.members.push(validated.userId);
    if (isNewAccount) {
      state.accounts.push(validated.userId);
    }
    this.repo.save(state);
    return { ok: true, state };
  }

  createGroup(input: unknown): QuotaResult {
    const validated = validateCreateGroupInput(input);
    const state = this.repo.load();
    if (findGroup(state, validated.groupId) !== undefined) {
      throw new QuotaError(
        QuotaErrorCode.GROUP_ALREADY_EXISTS,
        `group already exists: ${validated.groupId}`,
      );
    }
    const rawMembers: string[] = [validated.ownerUserId];
    if (validated.memberUserIds !== undefined) {
      for (const m of validated.memberUserIds) {
        rawMembers.push(m);
      }
    }
    const members = uniqueMembers(rawMembers);
    if (members.length > MAX_MEMBERS_PER_GROUP) {
      throw new QuotaError(
        QuotaErrorCode.MEMBER_LIMIT_EXCEEDED,
        `group ${validated.groupId} would have ${members.length} members, max ${MAX_MEMBERS_PER_GROUP}`,
      );
    }
    const existingAccounts = new Set(state.accounts);
    const newAccounts = members.filter((m) => !existingAccounts.has(m));
    if (state.accounts.length + newAccounts.length > MAX_TOTAL_ACCOUNTS) {
      throw new QuotaError(
        QuotaErrorCode.ACCOUNT_LIMIT_EXCEEDED,
        `creating group ${validated.groupId} would exceed total accounts max ${MAX_TOTAL_ACCOUNTS}`,
      );
    }
    state.groups.push({ groupId: validated.groupId, members });
    for (const m of newAccounts) {
      state.accounts.push(m);
    }
    this.repo.save(state);
    return { ok: true, state };
  }
}

export interface QuotaGuard {
  joinGroup(input: unknown): QuotaResult;
  createGroup(input: unknown): QuotaResult;
  countAccounts(): number;
}

export function createQuotaGuard(repo: QuotaRepo): QuotaGuard {
  const service = new QuotaService(repo);
  return {
    joinGroup(input: unknown): QuotaResult {
      return service.joinGroup(input);
    },
    createGroup(input: unknown): QuotaResult {
      return service.createGroup(input);
    },
    countAccounts(): number {
      return service.countAccounts();
    },
  };
}
