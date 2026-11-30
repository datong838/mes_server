/**
 * idmap.ts — 群成员身份映射（外部 IM 用户 ID <-> 内部成员 ID）
 *
 * 设计要点：
 * - 纯内存实现，可注入存储以便测试与后续替换为持久化 repo。
 * - 双向映射，保证同一外部 ID 只对应一个内部成员，反之亦然。
 * - 所有入参做运行时校验，非法输入抛带错误码的 IdMapError。
 */

export type IdMapErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CONFLICT'
  | 'NOT_FOUND';

export class IdMapError extends Error {
  public readonly code: IdMapErrorCode;

  constructor(code: IdMapErrorCode, message: string) {
    super(message);
    this.name = 'IdMapError';
    this.code = code;
  }
}

export interface IdMapping {
  readonly externalId: string;
  readonly memberId: string;
}

export interface IdMapStore {
  getByExternal(externalId: string): string | undefined;
  getByMember(memberId: string): string | undefined;
  set(externalId: string, memberId: string): void;
  deleteByExternal(externalId: string): void;
  deleteByMember(memberId: string): void;
  entries(): IdMapping[];
}

export function createInMemoryIdMapStore(): IdMapStore {
  const byExternal = new Map<string, string>();
  const byMember = new Map<string, string>();

  return {
    getByExternal(externalId: string): string | undefined {
      return byExternal.get(externalId);
    },
    getByMember(memberId: string): string | undefined {
      return byMember.get(memberId);
    },
    set(externalId: string, memberId: string): void {
      byExternal.set(externalId, memberId);
      byMember.set(memberId, externalId);
    },
    deleteByExternal(externalId: string): void {
      const memberId = byExternal.get(externalId);
      if (memberId !== undefined) {
        byExternal.delete(externalId);
        byMember.delete(memberId);
      }
    },
    deleteByMember(memberId: string): void {
      const externalId = byMember.get(memberId);
      if (externalId !== undefined) {
        byMember.delete(memberId);
        byExternal.delete(externalId);
      }
    },
    entries(): IdMapping[] {
      const result: IdMapping[] = [];
      for (const [externalId, memberId] of byExternal.entries()) {
        result.push({ externalId, memberId });
      }
      return result;
    },
  };
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new IdMapError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value;
}

export interface IdMapOptions {
  readonly store?: IdMapStore;
}

export class IdMap {
  private readonly store: IdMapStore;

  constructor(options: IdMapOptions = {}) {
    this.store = options.store ?? createInMemoryIdMapStore();
  }

  /** 绑定外部 ID 与内部成员 ID；已存在相同绑定则幂等返回。 */
  bind(externalId: string, memberId: string): IdMapping {
    const ext = assertNonEmptyString(externalId, 'externalId');
    const mem = assertNonEmptyString(memberId, 'memberId');

    const existingMember = this.store.getByExternal(ext);
    if (existingMember !== undefined) {
      if (existingMember === mem) {
        return { externalId: ext, memberId: mem };
      }
      throw new IdMapError(
        'CONFLICT',
        `externalId ${ext} already bound to memberId ${existingMember}`,
      );
    }

    const existingExternal = this.store.getByMember(mem);
    if (existingExternal !== undefined) {
      throw new IdMapError(
        'CONFLICT',
        `memberId ${mem} already bound to externalId ${existingExternal}`,
      );
    }

    this.store.set(ext, mem);
    return { externalId: ext, memberId: mem };
  }

  /** 通过外部 ID 查内部成员 ID。 */
  resolveMemberId(externalId: string): string {
    const ext = assertNonEmptyString(externalId, 'externalId');
    const memberId = this.store.getByExternal(ext);
    if (memberId === undefined) {
      throw new IdMapError('NOT_FOUND', `no member bound to externalId ${ext}`);
    }
    return memberId;
  }

  /** 通过内部成员 ID 查外部 ID。 */
  resolveExternalId(memberId: string): string {
    const mem = assertNonEmptyString(memberId, 'memberId');
    const externalId = this.store.getByMember(mem);
    if (externalId === undefined) {
      throw new IdMapError('NOT_FOUND', `no externalId bound to memberId ${mem}`);
    }
    return externalId;
  }

  /** 查询绑定，不存在返回 undefined。 */
  findMemberId(externalId: string): string | undefined {
    const ext = assertNonEmptyString(externalId, 'externalId');
    return this.store.getByExternal(ext);
  }

  /** 解绑，返回是否实际删除。 */
  unbindByExternal(externalId: string): boolean {
    const ext = assertNonEmptyString(externalId, 'externalId');
    const existed = this.store.getByExternal(ext) !== undefined;
    this.store.deleteByExternal(ext);
    return existed;
  }

  /** 解绑，返回是否实际删除。 */
  unbindByMember(memberId: string): boolean {
    const mem = assertNonEmptyString(memberId, 'memberId');
    const existed = this.store.getByMember(mem) !== undefined;
    this.store.deleteByMember(mem);
    return existed;
  }

  list(): IdMapping[] {
    return this.store.entries();
  }
}
