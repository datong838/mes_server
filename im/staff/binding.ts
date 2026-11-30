import {
  StaffError,
  type StaffIdentity,
  type StaffIdentityService,
} from './identity.js';

/**
 * I-STAFF 域：员工身份 ↔ IM 账号绑定
 *
 * 与 T-Q1-member-sync 的约定保持一致：
 * - 绑定以 (tenantId, staffNo) 为员工侧键，以 imUserId 为 IM 侧键，双向唯一。
 * - 同名/相似名不参与映射（映射只认显式绑定），缺失进待核（pending）。
 * - 绑定/解绑幂等：重复绑定同一对返回既有绑定（idempotent=true）。
 */

export type BindingStatus = 'active' | 'revoked';

export interface StaffImBinding {
  readonly id: string;
  readonly tenantId: string;
  readonly staffId: string;
  readonly staffNo: string;
  readonly imUserId: string;
  readonly status: BindingStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PendingBinding {
  readonly tenantId: string;
  readonly staffNo: string;
  readonly reason: 'no_im_account' | 'ambiguous_name' | 'unbound';
  readonly observedAt: string;
}

export interface BindingRepo {
  findByStaff(tenantId: string, staffId: string): Promise<StaffImBinding | null>;
  findByImUser(tenantId: string, imUserId: string): Promise<StaffImBinding | null>;
  insert(record: StaffImBinding): Promise<void>;
  update(record: StaffImBinding): Promise<void>;
  listByTenant(tenantId: string): Promise<StaffImBinding[]>;
}

export interface BindingServiceDeps {
  repo: BindingRepo;
  staffService: StaffIdentityService;
  newId?: () => string;
  now?: () => Date;
}

export interface BindResult {
  binding: StaffImBinding;
  idempotent: boolean;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StaffError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

export class StaffBindingService {
  private readonly repo: BindingRepo;
  private readonly staffService: StaffIdentityService;
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(deps: BindingServiceDeps) {
    if (deps == null || typeof deps !== 'object' || deps.repo == null || deps.staffService == null) {
      throw new StaffError('INVALID_ARGUMENT', 'repo and staffService are required');
    }
    this.repo = deps.repo;
    this.staffService = deps.staffService;
    this.newId = deps.newId ?? (() => `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    this.now = deps.now ?? (() => new Date());
  }

  async bind(tenantId: string, staffNo: string, imUserId: string): Promise<BindResult> {
    const t = requireNonEmpty(tenantId, 'tenantId');
    const s = requireNonEmpty(staffNo, 'staffNo');
    const im = requireNonEmpty(imUserId, 'imUserId');

    const staff: StaffIdentity = await this.staffService.getByKey(t, s);
    if (staff.status !== 'active') {
      throw new StaffError('ILLEGAL_STATE', `staff ${s} is not active`);
    }

    const existingByStaff = await this.repo.findByStaff(t, staff.id);
    if (existingByStaff != null && existingByStaff.status === 'active') {
      if (existingByStaff.imUserId === im) {
        return { binding: existingByStaff, idempotent: true };
      }
      throw new StaffError('CONFLICT', 'staff already bound to another im user');
    }

    const existingByIm = await this.repo.findByImUser(t, im);
    if (existingByIm != null && existingByIm.status === 'active' && existingByIm.staffId !== staff.id) {
      throw new StaffError('CONFLICT', 'im user already bound to another staff');
    }

    const ts = this.now().toISOString();
    if (existingByStaff != null) {
      const revived: StaffImBinding = {
        ...existingByStaff,
        imUserId: im,
        status: 'active',
        updatedAt: ts,
      };
      await this.repo.update(revived);
      return { binding: revived, idempotent: false };
    }

    const record: StaffImBinding = {
      id: this.newId(),
      tenantId: t,
      staffId: staff.id,
      staffNo: staff.staffNo,
      imUserId: im,
      status: 'active',
      createdAt: ts,
      updatedAt: ts,
    };
    await this.repo.insert(record);
    return { binding: record, idempotent: false };
  }

  async unbind(tenantId: string, staffNo: string): Promise<StaffImBinding> {
    const t = requireNonEmpty(tenantId, 'tenantId');
    const s = requireNonEmpty(staffNo, 'staffNo');
    const staff = await this.staffService.getByKey(t, s);
    const existing = await this.repo.findByStaff(t, staff.id);
    if (existing == null) {
      throw new StaffError('NOT_FOUND', `no binding for staff ${s}`);
    }
    if (existing.status === 'revoked') {
      return existing;
    }
    const next: StaffImBinding = {
      ...existing,
      status: 'revoked',
      updatedAt: this.now().toISOString(),
    };
    await this.repo.update(next);
    return next;
  }

  async resolveByImUser(tenantId: string, imUserId: string): Promise<StaffImBinding> {
    const t = requireNonEmpty(tenantId, 'tenantId');
    const im = requireNonEmpty(imUserId, 'imUserId');
    const found = await this.repo.findByImUser(t, im);
    if (found == null || found.status !== 'active') {
      throw new StaffError('NOT_FOUND', `no active binding for im user ${im}`);
    }
    return found;
  }

  async listBindings(tenantId: string): Promise<StaffImBinding[]> {
    const t = requireNonEmpty(tenantId, 'tenantId');
    return this.repo.listByTenant(t);
  }

  /**
   * 计算待核清单：租户下所有 active 员工中，没有 active 绑定的进入待核。
   * 不按名字做任何推断映射（同名/相似名一律不映射）。
   */
  async pendingReview(tenantId: string): Promise<PendingBinding[]> {
    const t = requireNonEmpty(tenantId, 'tenantId');
    const staffList = await this.staffService.list(t);
    const bindings = await this.repo.listByTenant(t);
    const boundStaffIds = new Set<string>();
    for (const b of bindings) {
      if (b.status === 'active') boundStaffIds.add(b.staffId);
    }
    const observedAt = this.now().toISOString();
    const out: PendingBinding[] = [];
    for (const staff of staffList) {
      if (staff.status !== 'active') continue;
      if (boundStaffIds.has(staff.id)) continue;
      out.push({
        tenantId: t,
        staffNo: staff.staffNo,
        reason: 'unbound',
        observedAt,
      });
    }
    return out;
  }
}

export class InMemoryBindingRepo implements BindingRepo {
  private readonly byId = new Map<string, StaffImBinding>();
  private readonly byStaff = new Map<string, string>();
  private readonly byIm = new Map<string, string>();

  private static staffKey(tenantId: string, staffId: string): string {
    return `${tenantId}\u0000${staffId}`;
  }

  private static imKey(tenantId: string, imUserId: string): string {
    return `${tenantId}\u0000${imUserId}`;
  }

  async findByStaff(tenantId: string, staffId: string): Promise<StaffImBinding | null> {
    const id = this.byStaff.get(InMemoryBindingRepo.staffKey(tenantId, staffId));
    if (id === undefined) return null;
    return this.byId.get(id) ?? null;
  }

  async findByImUser(tenantId: string, imUserId: string): Promise<StaffImBinding | null> {
    const id = this.byIm.get(InMemoryBindingRepo.imKey(tenantId, imUserId));
    if (id === undefined) return null;
    return this.byId.get(id) ?? null;
  }

  async insert(record: StaffImBinding): Promise<void> {
    const sk = InMemoryBindingRepo.staffKey(record.tenantId, record.staffId);
    const ik = InMemoryBindingRepo.imKey(record.tenantId, record.imUserId);
    if (this.byStaff.has(sk) || this.byIm.has(ik)) {
      throw new StaffError('CONFLICT', 'duplicate binding');
    }
    this.byId.set(record.id, record);
    this.byStaff.set(sk, record.id);
    this.byIm.set(ik, record.id);
  }

  async update(record: StaffImBinding): Promise<void> {
    const prev = this.byId.get(record.id);
    if (prev == null) {
      throw new StaffError('NOT_FOUND', `binding ${record.id} not found`);
    }
    if (prev.imUserId !== record.imUserId) {
      this.byIm.delete(InMemoryBindingRepo.imKey(prev.tenantId, prev.imUserId));
      this.byIm.set(InMemoryBindingRepo.imKey(record.tenantId, record.imUserId), record.id);
    }
    this.byId.set(record.id, record);
  }

  async listByTenant(tenantId: string): Promise<StaffImBinding[]> {
    const out: StaffImBinding[] = [];
    for (const record of this.byId.values()) {
      if (record.tenantId === tenantId) out.push(record);
    }
    return out;
  }
}
