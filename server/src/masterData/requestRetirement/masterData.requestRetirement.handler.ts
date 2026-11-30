import { randomUUID } from 'node:crypto';

/** 主数据实体行（冻结表结构映射） */
export interface MasterDataEntityRow {
  id: string;
  masterDataType: string;
  code: string;
  name: string;
  status: string;
  retiredAt: string | null;
  updatedAt: string;
}

/** 主数据仓储接口 */
export interface MasterDataRepo {
  findById(masterDataType: string, masterDataId: string): Promise<MasterDataEntityRow | null>;
  findPendingRetirement(masterDataType: string, masterDataId: string): Promise<MasterDataRequestRetirementRecord | null>;
  insertRetirement(record: MasterDataRequestRetirementRecord): Promise<MasterDataRequestRetirementRecord>;
}

/** 退役申请状态 */
export type MasterDataRequestRetirementStatus = 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

/** 退役申请记录 */
export interface MasterDataRequestRetirementRecord {
  id: string;
  masterDataType: string;
  masterDataId: string;
  reason: string;
  requestedBy: string;
  effectiveDate: string | null;
  status: MasterDataRequestRetirementStatus;
  createdAt: string;
}

/** 退役申请入参 */
export interface MasterDataRequestRetirementInput {
  masterDataType: string;
  masterDataId: string;
  reason: string;
  requestedBy: string;
  effectiveDate?: string;
}

/** 错误码 */
export type MasterDataRequestRetirementErrorCode =
  | 'INVALID_INPUT'
  | 'MASTER_DATA_NOT_FOUND'
  | 'ALREADY_RETIRED'
  | 'DUPLICATE_REQUEST';

/** 业务错误 */
export class MasterDataRequestRetirementError extends Error {
  readonly code: MasterDataRequestRetirementErrorCode;

  constructor(code: MasterDataRequestRetirementErrorCode, message: string) {
    super(message);
    this.name = 'MasterDataRequestRetirementError';
    this.code = code;
  }
}

/** 依赖注入 */
export interface MasterDataRequestRetirementDeps {
  repo: MasterDataRepo;
  newId?: () => string;
  now?: () => Date;
}

/** 服务返回结果 */
export interface MasterDataRequestRetirementResult {
  record: MasterDataRequestRetirementRecord;
  idempotent: boolean;
}

/** handler 响应 */
export interface MasterDataRequestRetirementHandlerResponse {
  ok: boolean;
  data?: MasterDataRequestRetirementResult;
  error?: { code: MasterDataRequestRetirementErrorCode; message: string };
}

/** 服务接口 */
export interface MasterDataRequestRetirementService {
  requestRetirement(input: MasterDataRequestRetirementInput): Promise<MasterDataRequestRetirementResult>;
}

/** handler 接口 */
export interface MasterDataRequestRetirementHandler {
  handle(input: unknown): Promise<MasterDataRequestRetirementHandlerResponse>;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 入参校验：返回规范化后的输入，非法则抛 INVALID_INPUT */
export function validateMasterDataRequestRetirementInput(
  input: unknown,
): MasterDataRequestRetirementInput {
  if (input == null || typeof input !== 'object') {
    throw new MasterDataRequestRetirementError('INVALID_INPUT', 'input must be an object');
  }
  const raw = input as Record<string, unknown>;
  const masterDataType = raw.masterDataType;
  const masterDataId = raw.masterDataId;
  const reason = raw.reason;
  const requestedBy = raw.requestedBy;
  const effectiveDate = raw.effectiveDate;

  if (!isNonEmptyString(masterDataType)) {
    throw new MasterDataRequestRetirementError('INVALID_INPUT', 'masterDataType is required');
  }
  if (!isNonEmptyString(masterDataId)) {
    throw new MasterDataRequestRetirementError('INVALID_INPUT', 'masterDataId is required');
  }
  if (!isNonEmptyString(reason)) {
    throw new MasterDataRequestRetirementError('INVALID_INPUT', 'reason is required');
  }
  if (!isNonEmptyString(requestedBy)) {
    throw new MasterDataRequestRetirementError('INVALID_INPUT', 'requestedBy is required');
  }
  if (effectiveDate !== undefined && effectiveDate !== null) {
    if (typeof effectiveDate !== 'string' || !DATE_RE.test(effectiveDate)) {
      throw new MasterDataRequestRetirementError(
        'INVALID_INPUT',
        'effectiveDate must be YYYY-MM-DD',
      );
    }
  }

  const normalized: MasterDataRequestRetirementInput = {
    masterDataType: masterDataType.trim(),
    masterDataId: masterDataId.trim(),
    reason: reason.trim(),
    requestedBy: requestedBy.trim(),
  };
  if (typeof effectiveDate === 'string') {
    normalized.effectiveDate = effectiveDate;
  }
  return normalized;
}

/** 创建服务实现 */
export function createMasterDataRequestRetirementService(
  deps: MasterDataRequestRetirementDeps,
): MasterDataRequestRetirementService {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return {
    async requestRetirement(input: MasterDataRequestRetirementInput): Promise<MasterDataRequestRetirementResult> {
      const entity = await deps.repo.findById(input.masterDataType, input.masterDataId);
      if (entity == null) {
        throw new MasterDataRequestRetirementError(
          'MASTER_DATA_NOT_FOUND',
          `master data ${input.masterDataType}/${input.masterDataId} not found`,
        );
      }
      if (entity.retiredAt != null || entity.status === 'RETIRED') {
        throw new MasterDataRequestRetirementError(
          'ALREADY_RETIRED',
          `master data ${input.masterDataType}/${input.masterDataId} already retired`,
        );
      }

      const pending = await deps.repo.findPendingRetirement(
        input.masterDataType,
        input.masterDataId,
      );
      if (pending != null) {
        return { record: pending, idempotent: true };
      }

      const record: MasterDataRequestRetirementRecord = {
        id: newId(),
        masterDataType: input.masterDataType,
        masterDataId: input.masterDataId,
        reason: input.reason,
        requestedBy: input.requestedBy,
        effectiveDate: input.effectiveDate ?? null,
        status: 'REQUESTED',
        createdAt: now().toISOString(),
      };
      const saved = await deps.repo.insertRetirement(record);
      return { record: saved, idempotent: false };
    },
  };
}

/** 创建 handler */
export function createMasterDataRequestRetirementHandler(
  deps: MasterDataRequestRetirementDeps,
): MasterDataRequestRetirementHandler {
  const service = createMasterDataRequestRetirementService(deps);

  return {
    async handle(input: unknown): Promise<MasterDataRequestRetirementHandlerResponse> {
      try {
        const validated = validateMasterDataRequestRetirementInput(input);
        const result = await service.requestRetirement(validated);
        return { ok: true, data: result };
      } catch (err) {
        if (err instanceof MasterDataRequestRetirementError) {
          return { ok: false, error: { code: err.code, message: err.message } };
        }
        const message = err instanceof Error ? err.message : 'unknown error';
        return { ok: false, error: { code: 'INVALID_INPUT', message } };
      }
    },
  };
}
