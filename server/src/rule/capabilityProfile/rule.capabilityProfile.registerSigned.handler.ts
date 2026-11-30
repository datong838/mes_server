import { randomUUID } from 'node:crypto';

/**
 * rule.capabilityProfile.registerSigned
 *
 * 注册一个已签名的能力档案（capability profile）。
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码明确。
 */

// ---------------------------------------------------------------------------
// 错误码与错误类型
// ---------------------------------------------------------------------------

export const CapabilityProfileErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  ALREADY_EXISTS: 'ALREADY_EXISTS',
  INTERNAL: 'INTERNAL',
} as const;

export type CapabilityProfileErrorCode =
  (typeof CapabilityProfileErrorCode)[keyof typeof CapabilityProfileErrorCode];

export interface CapabilityProfileError {
  readonly code: CapabilityProfileErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

/** 泛型化类型守卫：入参类型必须泛型化，避免收窄失败。 */
export function isCapabilityProfileError<T>(
  value: T | CapabilityProfileError,
): value is CapabilityProfileError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    'message' in value &&
    typeof (value as { code: unknown }).code === 'string' &&
    typeof (value as { message: unknown }).message === 'string'
  );
}

// ---------------------------------------------------------------------------
// 领域模型
// ---------------------------------------------------------------------------

export interface CapabilityProfileSignature {
  readonly algorithm: string;
  readonly keyId: string;
  readonly value: string;
}

export interface CapabilityProfileRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly profileKey: string;
  readonly version: number;
  readonly capabilities: readonly string[];
  readonly signature: CapabilityProfileSignature;
  readonly signedAt: string;
  readonly createdAt: string;
}

export interface RegisterSignedCapabilityProfileRequest {
  readonly tenantId: string;
  readonly profileKey: string;
  readonly version: number;
  readonly capabilities: readonly string[];
  readonly signature: CapabilityProfileSignature;
  readonly signedAt: string;
}

export interface RegisterSignedCapabilityProfileResponse {
  readonly id: string;
  readonly tenantId: string;
  readonly profileKey: string;
  readonly version: number;
  readonly createdAt: string;
}

// ---------------------------------------------------------------------------
// 依赖注入（repo / 时钟 / id 生成器）
// ---------------------------------------------------------------------------

export interface CapabilityProfileRepo {
  findByKey(
    tenantId: string,
    profileKey: string,
    version: number,
  ): Promise<CapabilityProfileRecord | null>;
  insert(record: CapabilityProfileRecord): Promise<CapabilityProfileRecord>;
}

export interface RegisterSignedDeps {
  readonly repo: CapabilityProfileRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSignature(
  raw: unknown,
): CapabilityProfileSignature | CapabilityProfileError {
  if (!isPlainObject(raw)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'signature must be an object',
    };
  }
  const algorithm = raw['algorithm'];
  const keyId = raw['keyId'];
  const value = raw['value'];
  if (!isNonEmptyString(algorithm)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'signature.algorithm must be a non-empty string',
    };
  }
  if (!isNonEmptyString(keyId)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'signature.keyId must be a non-empty string',
    };
  }
  if (!isNonEmptyString(value)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'signature.value must be a non-empty string',
    };
  }
  return { algorithm, keyId, value };
}

function validateRequest(
  raw: unknown,
): RegisterSignedCapabilityProfileRequest | CapabilityProfileError {
  if (!isPlainObject(raw)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'request body must be an object',
    };
  }

  const tenantId = raw['tenantId'];
  if (!isNonEmptyString(tenantId)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'tenantId must be a non-empty string',
    };
  }

  const profileKey = raw['profileKey'];
  if (!isNonEmptyString(profileKey)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'profileKey must be a non-empty string',
    };
  }

  const version = raw['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'version must be a positive integer',
    };
  }

  const capabilitiesRaw = raw['capabilities'];
  if (!Array.isArray(capabilitiesRaw) || capabilitiesRaw.length === 0) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'capabilities must be a non-empty array',
    };
  }
  const capabilities: string[] = [];
  for (const item of capabilitiesRaw) {
    if (!isNonEmptyString(item)) {
      return {
        code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
        message: 'capabilities items must be non-empty strings',
      };
    }
    capabilities.push(item);
  }

  const signature = validateSignature(raw['signature']);
  if (isCapabilityProfileError(signature)) {
    return signature;
  }

  const signedAt = raw['signedAt'];
  if (!isNonEmptyString(signedAt)) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'signedAt must be a non-empty ISO timestamp string',
    };
  }
  if (Number.isNaN(Date.parse(signedAt))) {
    return {
      code: CapabilityProfileErrorCode.INVALID_ARGUMENT,
      message: 'signedAt must be a valid ISO timestamp',
    };
  }

  return {
    tenantId,
    profileKey,
    version,
    capabilities,
    signature,
    signedAt,
  };
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

export interface RegisterSignedServiceResult {
  readonly record: CapabilityProfileRecord;
  readonly created: boolean;
}

export async function registerSignedCapabilityProfile(
  deps: RegisterSignedDeps,
  request: RegisterSignedCapabilityProfileRequest,
): Promise<RegisterSignedServiceResult> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  const existing = await deps.repo.findByKey(
    request.tenantId,
    request.profileKey,
    request.version,
  );
  if (existing !== null) {
    // 幂等：相同 (tenantId, profileKey, version) 已存在则直接返回既有记录。
    return { record: existing, created: false };
  }

  const createdAt = now().toISOString();
  const record: CapabilityProfileRecord = {
    id: newId(),
    tenantId: request.tenantId,
    profileKey: request.profileKey,
    version: request.version,
    capabilities: [...request.capabilities],
    signature: request.signature,
    signedAt: request.signedAt,
    createdAt,
  };

  const inserted = await deps.repo.insert(record);
  return { record: inserted, created: true };
}

// ---------------------------------------------------------------------------
// handler
// ---------------------------------------------------------------------------

export interface RegisterSignedHandlerResult {
  readonly status: number;
  readonly body: RegisterSignedCapabilityProfileResponse | CapabilityProfileError;
}

export async function handleRegisterSignedCapabilityProfile(
  deps: RegisterSignedDeps,
  rawBody: unknown,
): Promise<RegisterSignedHandlerResult> {
  const validated = validateRequest(rawBody);
  if (isCapabilityProfileError(validated)) {
    return { status: 400, body: validated };
  }

  try {
    const result = await registerSignedCapabilityProfile(deps, validated);
    const body: RegisterSignedCapabilityProfileResponse = {
      id: result.record.id,
      tenantId: result.record.tenantId,
      profileKey: result.record.profileKey,
      version: result.record.version,
      createdAt: result.record.createdAt,
    };
    return { status: result.created ? 201 : 200, body };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      status: 500,
      body: {
        code: CapabilityProfileErrorCode.INTERNAL,
        message,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// 内存 repo（供测试与本地运行；生产由 DDL 冻结表结构实现替换）
// ---------------------------------------------------------------------------

export function createInMemoryCapabilityProfileRepo(): CapabilityProfileRepo {
  const store = new Map<string, CapabilityProfileRecord>();
  const keyOf = (tenantId: string, profileKey: string, version: number): string =>
    `${tenantId}\u0000${profileKey}\u0000${version}`;

  return {
    async findByKey(tenantId, profileKey, version) {
      const found = store.get(keyOf(tenantId, profileKey, version));
      return found ?? null;
    },
    async insert(record) {
      const key = keyOf(record.tenantId, record.profileKey, record.version);
      const existing = store.get(key);
      if (existing !== undefined) {
        return existing;
      }
      store.set(key, record);
      return record;
    },
  };
}
