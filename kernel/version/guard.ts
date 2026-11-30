/**
 * Z1 · 版本守卫（Version Rule Guard）
 * 模块：K-OBJ · 域：kernel · 卡号：T-Z1-version-rule
 *
 * rule.md 中 VR-1..VR-5 的可执行实现：纯函数、无副作用、无外部依赖，
 * 可在 handler / repo / 迁移脚本中直接复用。
 *
 * 所有校验函数返回 GuardResult<T>：成功为 { ok: true, value }，
 * 失败为 VersionError（ok: false + 错误码 + 说明）。
 */

export const VERSION_RULE_ID = 'Z1-VR-1';

export const VERSION_STATUSES = ['draft', 'active', 'superseded', 'revoked'] as const;

export type VersionStatus = (typeof VERSION_STATUSES)[number];

export const MAX_OBJECT_ID_LENGTH = 128;

/** VR-5：objectId 约束 */
const OBJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** VR-5：checksum 约束（64 位小写十六进制） */
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/;
/** VR-5：ISO-8601 UTC 时间戳（秒级，可带 1..3 位毫秒，必须 Z 结尾） */
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface VersionRecord {
  readonly objectId: string;
  readonly version: number;
  readonly status: VersionStatus;
  readonly parentVersion: number | null;
  readonly createdAt: string;
  readonly checksum: string;
}

export type VersionErrorCode =
  | 'VR_INVALID_RECORD'
  | 'VR_INVALID_OBJECT_ID'
  | 'VR_INVALID_VERSION'
  | 'VR_INVALID_STATUS'
  | 'VR_INVALID_PARENT'
  | 'VR_PARENT_SELF_REFERENCE'
  | 'VR_PARENT_NOT_FOUND'
  | 'VR_PARENT_NOT_HEAD'
  | 'VR_INVALID_TIMESTAMP'
  | 'VR_INVALID_CHECKSUM'
  | 'VR_VERSION_DUPLICATE'
  | 'VR_VERSION_GAP'
  | 'VR_ILLEGAL_TRANSITION';

export interface VersionError {
  readonly ok: false;
  readonly code: VersionErrorCode;
  readonly message: string;
}

export interface VersionOk<T> {
  readonly ok: true;
  readonly value: T;
}

export type GuardResult<T> = VersionOk<T> | VersionError;

function fail(code: VersionErrorCode, message: string): VersionError {
  return { ok: false, code, message };
}

function ok<T>(value: T): VersionOk<T> {
  return { ok: true, value };
}

/**
 * Result 判别守卫。入参泛型化，可安全用于任意 Result 联合类型。
 */
export function isVersionError<T>(value: T | VersionError): value is VersionError {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { ok?: unknown; code?: unknown };
  return candidate.ok === false && typeof candidate.code === 'string';
}

/** VR-2：状态枚举校验 */
export function isVersionStatus(value: unknown): value is VersionStatus {
  return typeof value === 'string' && (VERSION_STATUSES as readonly string[]).includes(value);
}

/** VR-5：ISO-8601 UTC 时间戳校验 */
export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (!ISO_TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

/** VR-5：objectId 校验 */
export function isValidObjectId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length > MAX_OBJECT_ID_LENGTH) {
    return false;
  }
  return OBJECT_ID_PATTERN.test(value);
}

/** VR-5：checksum 校验 */
export function isValidChecksum(value: unknown): value is string {
  return typeof value === 'string' && CHECKSUM_PATTERN.test(value);
}

/** VR-3：父子关系校验（供 validateVersionRecord 复用） */
function checkParent(record: VersionRecord): GuardResult<null> {
  const parent = record.parentVersion;
  if (parent === null) {
    if (record.version !== 1) {
      return fail('VR_INVALID_PARENT', 'non-root version must reference a parent version');
    }
    return ok(null);
  }
  if (record.version === 1) {
    return fail('VR_INVALID_PARENT', 'root version must not reference a parent version');
  }
  if (parent === record.version) {
    return fail('VR_PARENT_SELF_REFERENCE', 'version must not be its own parent');
  }
  if (parent !== record.version - 1) {
    return fail(
      'VR_INVALID_PARENT',
      `parentVersion must be ${record.version - 1}, received ${parent}`,
    );
  }
  return ok(null);
}

/**
 * VR-5 + VR-3：校验一条版本记录的结构与自洽性（不依赖链上其它记录）。
 * 入参为 unknown，内部逐字段做运行时收窄，不对调用方强类型做守卫污染。
 */
export function validateVersionRecord(input: unknown): GuardResult<VersionRecord> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return fail('VR_INVALID_RECORD', 'version record must be a plain object');
  }
  const raw = input as Record<string, unknown>;

  const rawObjectId = raw.objectId;
  if (!isValidObjectId(rawObjectId)) {
    return fail(
      'VR_INVALID_OBJECT_ID',
      'objectId must be 1..128 chars and match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
    );
  }
  const objectId: string = rawObjectId;

  const rawVersion = raw.version;
  if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
    return fail('VR_INVALID_VERSION', 'version must be a positive integer starting at 1');
  }
  const version: number = rawVersion;

  const rawStatus = raw.status;
  if (!isVersionStatus(rawStatus)) {
    return fail(
      'VR_INVALID_STATUS',
      `status must be one of ${VERSION_STATUSES.join(' | ')}`,
    );
  }
  const status: VersionStatus = rawStatus;

  const rawParent = raw.parentVersion;
  let parentVersion: number | null = null;
  if (rawParent !== undefined && rawParent !== null) {
    if (typeof rawParent !== 'number' || !Number.isInteger(rawParent) || rawParent < 1) {
      return fail('VR_INVALID_PARENT', 'parentVersion must be null or a positive integer');
    }
    parentVersion = rawParent;
  }

  const rawCreatedAt = raw.createdAt;
  if (!isIsoTimestamp(rawCreatedAt)) {
    return fail('VR_INVALID_TIMESTAMP', 'createdAt must be an ISO-8601 UTC timestamp');
  }
  const createdAt: string = rawCreatedAt;

  const rawChecksum = raw.checksum;
  if (!isValidChecksum(rawChecksum)) {
    return fail('VR_INVALID_CHECKSUM', 'checksum must be 64 lowercase hex characters');
  }
  const checksum: string = rawChecksum;

  const candidate: VersionRecord = {
    objectId,
    version,
    status,
    parentVersion,
    createdAt,
    checksum,
  };

  const parentCheck = checkParent(candidate);
  if (!parentCheck.ok) {
    return parentCheck;
  }

  return ok(candidate);
}

/** VR-1：计算某个对象的下一个可用版本号（空链为 1） */
export function nextVersionNumber(existing: readonly VersionRecord[], objectId: string): number {
  let head = 0;
  for (const record of existing) {
    if (record.objectId === objectId && record.version > head) {
      head = record.version;
    }
  }
  return head + 1;
}

/** VR-4：提交新版本（结构校验 + 重复检测 + 连续性 + 父版本 + 父状态） */
export function commitVersion(
  existing: readonly VersionRecord[],
  next: unknown,
): GuardResult<VersionRecord> {
  const validated = validateVersionRecord(next);
  if (!validated.ok) {
    return validated;
  }
  const record = validated.value;

  const chain = existing.filter((item) => item.objectId === record.objectId);

  // VR-4 第 2 步：重复提交 / 版本号复用
  if (chain.some((item) => item.version === record.version)) {
    return fail(
      'VR_VERSION_DUPLICATE',
      `version ${record.version} already exists for object ${record.objectId}`,
    );
  }

  const head = chain.reduce<VersionRecord | null>(
    (max, item) => (max === null || item.version > max.version ? item : max),
    null,
  );

  // VR-4 第 3 步：必须紧接链头，不允许跳号
  const expected = head === null ? 1 : head.version + 1;
  if (record.version !== expected) {
    return fail(
      'VR_VERSION_GAP',
      `expected next version ${expected}, received ${record.version}`,
    );
  }

  if (record.version === 1) {
    return ok(record);
  }

  if (record.parentVersion === null) {
    return fail('VR_INVALID_PARENT', 'non-root version must reference a parent version');
  }

  const parent = chain.find((item) => item.version === record.parentVersion);
  if (parent === undefined) {
    return fail(
      'VR_PARENT_NOT_FOUND',
      `parent version ${record.parentVersion} not found for object ${record.objectId}`,
    );
  }
  if (head !== null && parent.version !== head.version) {
    return fail('VR_PARENT_NOT_HEAD', `parent version must be head version ${head.version}`);
  }
  // VR-3：终态父版本不可被扩展
  if (parent.status === 'revoked' || parent.status === 'superseded') {
    return fail(
      'VR_ILLEGAL_TRANSITION',
      `parent version ${parent.version} is ${parent.status} and cannot be extended`,
    );
  }

  return ok(record);
}

/** VR-2：合法状态迁移表（终态无出边） */
const LEGAL_TRANSITIONS: Readonly<Record<VersionStatus, readonly VersionStatus[]>> = {
  draft: ['active', 'revoked'],
  active: ['superseded', 'revoked'],
  superseded: [],
  revoked: [],
};

/** VR-2：判断状态迁移是否合法（自迁移视为非法） */
export function isLegalTransition(from: VersionStatus, to: VersionStatus): boolean {
  if (from === to) {
    return false;
  }
  return LEGAL_TRANSITIONS[from].includes(to);
}

/** VR-2：执行一次状态迁移，返回新记录（不修改入参） */
export function transitionVersion(
  record: VersionRecord,
  to: VersionStatus,
): GuardResult<VersionRecord> {
  if (!isVersionStatus(to)) {
    return fail('VR_INVALID_STATUS', `unknown status ${String(to)}`);
  }
  if (!isLegalTransition(record.status, to)) {
    return fail(
      'VR_ILLEGAL_TRANSITION',
      `cannot move version ${record.version} from ${record.status} to ${to}`,
    );
  }
  return ok({ ...record, status: to });
}

/**
 * VR-1..VR-3：校验单个对象的整条版本链是否自洽。
 * 返回链长（版本条数），空链返回 0。
 */
export function validateChain(records: readonly VersionRecord[]): GuardResult<number> {
  const first = records[0];
  if (first === undefined) {
    return ok(0);
  }
  const objectId = first.objectId;
  const sorted = [...records].sort((a, b) => a.version - b.version);
  const seen = new Set<number>();
  let expectedParent: number | null = null;

  for (const record of sorted) {
    if (record.objectId !== objectId) {
      return fail(
        'VR_INVALID_OBJECT_ID',
        `chain must contain a single objectId, found ${objectId} and ${record.objectId}`,
      );
    }
    if (seen.has(record.version)) {
      return fail('VR_VERSION_DUPLICATE', `duplicated version ${record.version}`);
    }
    const expectedVersion = seen.size + 1;
    if (record.version !== expectedVersion) {
      return fail(
        'VR_VERSION_GAP',
        `expected version ${expectedVersion}, received ${record.version}`,
      );
    }
    if (record.parentVersion !== expectedParent) {
      const expectedText = expectedParent === null ? 'null' : String(expectedParent);
      return fail(
        'VR_INVALID_PARENT',
        `version ${record.version} parentVersion must be ${expectedText}`,
      );
    }
    seen.add(record.version);
    expectedParent = record.version;
  }

  return ok(sorted.length);
}
