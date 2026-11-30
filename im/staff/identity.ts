import { randomUUID } from 'node:crypto';

/**
 * I-STAFF 域：员工统一身份（IM 侧）
 *
 * 设计要点：
 * - 员工身份以 tenantId + staffNo 为业务唯一键，内部 id 由注入的 id 生成器产生。
 * - 状态机：active -> disabled -> active（可恢复），deleted 为终态。
 * - 所有写操作幂等：同 key 重复创建返回既有记录（idempotent=true）。
 * - 错误以 StaffError 抛出，携带稳定错误码，便于 handler 映射 HTTP 状态。
 */

export type StaffStatus = 'active' | 'disabled' | 'deleted';

export interface StaffIdentity {
  readonly id: string;
  readonly tenantId: string;
  readonly staffNo: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly status: StaffStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type StaffErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'ILLEGAL_STATE';

export class StaffError extends Error {
  readonly code: StaffErrorCode;

  constructor(code: StaffErrorCode, message: string) {
    super(message);
    this.name = 'StaffError';
    this.code = code;
  }
}

export interface CreateStaffInput {
  tenantId: string;
  staffNo: string;
  displayName: string;
  email?: string | null;
  phone?: string | null;
}

export interface UpdateStaffInput {
  displayName?: string;
  email?: string | null;
  phone?: string | null;
}

export interface StaffRepo {
  findByKey(tenantId: string, staffNo: string): Promise<StaffIdentity | null>;
  findById(id: string): Promise<StaffIdentity | null>;
  insert(record: StaffIdentity): Promise<void>;
  update(record: StaffIdentity): Promise<void>;
  listByTenant(tenantId: string): Promise<StaffIdentity[]>;
}

export interface StaffServiceDeps {
  repo: StaffRepo;
  newId?: () => string;
  now?: () => Date;
}

export interface CreateStaffResult {
  staff: StaffIdentity;
  idempotent: boolean;
}

const STAFF_NO_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9]{6,20}$/;

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StaffError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeOptionalEmail(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!EMAIL_RE.test(trimmed)) {
    throw new StaffError('INVALID_ARGUMENT', 'email format is invalid');
  }
  return trimmed.toLowerCase();
}

function normalizeOptionalPhone(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!PHONE_RE.test(trimmed)) {
    throw new StaffError('INVALID_ARGUMENT', 'phone format is invalid');
  }
  return trimmed;
}

function assertObject(value: unknown, field: string): void {
  if (value == null || typeof value !== 'object') {
    throw new StaffError('INVALID_ARGUMENT', `${field} must be an object`);
  }
}

export class StaffIdentityService {
  private readonly repo: StaffRepo;
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(deps: StaffServiceDeps) {
    if (deps == null || typeof deps !== 'object' || deps.repo == null) {
      throw new StaffError('INVALID_ARGUMENT', 'repo is required');
    }
    this.repo = deps.repo;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  async create(input: CreateStaffInput): Promise<CreateStaffResult> {
    assertObject(input, 'input');
    const tenantId = requireNonEmpty(input.tenantId, 'tenantId');
    const staffNo = requireNonEmpty(input.staffNo, 'staffNo');
    if (!STAFF_NO_RE.test(staffNo)) {
      throw new StaffError('INVALID_ARGUMENT', 'staffNo format is invalid');
    }
    const displayName = requireNonEmpty(input.displayName, 'displayName');
    const email = normalizeOptionalEmail(input.email);
    const phone = normalizeOptionalPhone(input.phone);

    const existing = await this.repo.findByKey(tenantId, staffNo);
    if (existing != null) {
      if (existing.status === 'deleted') {
        throw new StaffError('CONFLICT', 'staffNo already used by a deleted staff');
      }
      return { staff: existing, idempotent: true };
    }

    const ts = this.now().toISOString();
    const record: StaffIdentity = {
      id: this.newId(),
      tenantId,
      staffNo,
      displayName,
      email,
      phone,
      status: 'active',
      createdAt: ts,
      updatedAt: ts,
    };
    await this.repo.insert(record);
    return { staff: record, idempotent: false };
  }

  async getById(id: string): Promise<StaffIdentity> {
    const staffId = requireNonEmpty(id, 'id');
    const found = await this.repo.findById(staffId);
    if (found == null) {
      throw new StaffError('NOT_FOUND', `staff ${staffId} not found`);
    }
    return found;
  }

  async getByKey(tenantId: string, staffNo: string): Promise<StaffIdentity> {
    const t = requireNonEmpty(tenantId, 'tenantId');
    const s = requireNonEmpty(staffNo, 'staffNo');
    const found = await this.repo.findByKey(t, s);
    if (found == null) {
      throw new StaffError('NOT_FOUND', `staff ${t}/${s} not found`);
    }
    return found;
  }

  async update(id: string, patch: UpdateStaffInput): Promise<StaffIdentity> {
    const staffId = requireNonEmpty(id, 'id');
    assertObject(patch, 'patch');
    const current = await this.repo.findById(staffId);
    if (current == null) {
      throw new StaffError('NOT_FOUND', `staff ${staffId} not found`);
    }
    if (current.status === 'deleted') {
      throw new StaffError('ILLEGAL_STATE', 'cannot update a deleted staff');
    }

    const displayName =
      patch.displayName === undefined
        ? current.displayName
        : requireNonEmpty(patch.displayName, 'displayName');
    const email =
      patch.email === undefined ? current.email : normalizeOptionalEmail(patch.email);
    const phone =
      patch.phone === undefined ? current.phone : normalizeOptionalPhone(patch.phone);

    const next: StaffIdentity = {
      ...current,
      displayName,
      email,
      phone,
      updatedAt: this.now().toISOString(),
    };
    await this.repo.update(next);
    return next;
  }

  async disable(id: string): Promise<StaffIdentity> {
    return this.transition(id, 'disabled');
  }

  async enable(id: string): Promise<StaffIdentity> {
    return this.transition(id, 'active');
  }

  async remove(id: string): Promise<StaffIdentity> {
    return this.transition(id, 'deleted');
  }

  async list(tenantId: string): Promise<StaffIdentity[]> {
    const t = requireNonEmpty(tenantId, 'tenantId');
    return this.repo.listByTenant(t);
  }

  private async transition(id: string, target: StaffStatus): Promise<StaffIdentity> {
    const staffId = requireNonEmpty(id, 'id');
    const current = await this.repo.findById(staffId);
    if (current == null) {
      throw new StaffError('NOT_FOUND', `staff ${staffId} not found`);
    }
    if (current.status === target) {
      return current;
    }
    if (current.status === 'deleted') {
      throw new StaffError('ILLEGAL_STATE', 'deleted staff is terminal');
    }
    const next: StaffIdentity = {
      ...current,
      status: target,
      updatedAt: this.now().toISOString(),
    };
    await this.repo.update(next);
    return next;
  }
}

export class InMemoryStaffRepo implements StaffRepo {
  private readonly byId = new Map<string, StaffIdentity>();
  private readonly byKey = new Map<string, string>();

  private static key(tenantId: string, staffNo: string): string {
    return `${tenantId}\u0000${staffNo}`;
  }

  async findByKey(tenantId: string, staffNo: string): Promise<StaffIdentity | null> {
    const id = this.byKey.get(InMemoryStaffRepo.key(tenantId, staffNo));
    if (id === undefined) return null;
    return this.byId.get(id) ?? null;
  }

  async findById(id: string): Promise<StaffIdentity | null> {
    return this.byId.get(id) ?? null;
  }

  async insert(record: StaffIdentity): Promise<void> {
    const k = InMemoryStaffRepo.key(record.tenantId, record.staffNo);
    if (this.byKey.has(k)) {
      throw new StaffError('CONFLICT', 'duplicate staff key');
    }
    this.byId.set(record.id, record);
    this.byKey.set(k, record.id);
  }

  async update(record: StaffIdentity): Promise<void> {
    if (!this.byId.has(record.id)) {
      throw new StaffError('NOT_FOUND', `staff ${record.id} not found`);
    }
    this.byId.set(record.id, record);
  }

  async listByTenant(tenantId: string): Promise<StaffIdentity[]> {
    const out: StaffIdentity[] = [];
    for (const record of this.byId.values()) {
      if (record.tenantId === tenantId) out.push(record);
    }
    return out;
  }
}
