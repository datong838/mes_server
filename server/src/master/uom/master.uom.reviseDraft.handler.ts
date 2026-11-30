import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'replayed';

export interface ReviseDraftRequest {
  /** 草稿 id */
  id: string;
  /** 客户端期望的当前版本号，用于乐观并发控制 */
  expectedVersion: number;
  /** 幂等键，重复提交返回同一回执 */
  idempotencyKey: string;
  /** 修订内容 */
  patch: {
    code?: string;
    name?: string;
    /** 换算比例：1 本 UOM = ratio 基准 UOM */
    ratio?: number;
    /** 精度（小数位） */
    precision?: number;
    remark?: string;
  };
}

export interface ReviseDraftResponse {
  ok: boolean;
  code: string;
  message?: string;
  receiptId?: string;
  idempotencyKey?: string;
  resultKind?: ResultKind;
  data?: {
    id: string;
    version: number;
    code: string;
    name: string;
    ratio: number;
    precision: number;
    remark: string;
    status: 'draft';
    updatedAt: string;
  };
}

export interface UomDraftRecord {
  id: string;
  version: number;
  code: string;
  name: string;
  ratio: number;
  precision: number;
  remark: string;
  status: 'draft';
  updatedAt: string;
}

export const UomReviseErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_FOUND: 'NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type UomReviseErrorCode =
  (typeof UomReviseErrorCode)[keyof typeof UomReviseErrorCode];

interface IdempotencyEntry {
  fingerprint: string;
  response: ReviseDraftResponse;
}

export class UomDraftRepo {
  private readonly records = new Map<string, UomDraftRecord>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();

  seed(record: UomDraftRecord): void {
    this.records.set(record.id, { ...record });
  }

  findById(id: string): UomDraftRecord | undefined {
    const found = this.records.get(id);
    return found ? { ...found } : undefined;
  }

  getIdempotent(key: string): IdempotencyEntry | undefined {
    const found = this.idempotency.get(key);
    return found ? { fingerprint: found.fingerprint, response: { ...found.response } } : undefined;
  }

  saveIdempotent(key: string, fingerprint: string, response: ReviseDraftResponse): void {
    this.idempotency.set(key, { fingerprint, response: { ...response } });
  }

  update(
    id: string,
    expectedVersion: number,
    patch: ReviseDraftRequest['patch'],
    updatedAt: string,
  ): UomDraftRecord | undefined {
    const current = this.records.get(id);
    if (!current) {
      return undefined;
    }
    if (current.version !== expectedVersion) {
      return undefined;
    }
    const next: UomDraftRecord = {
      id: current.id,
      version: current.version + 1,
      code: patch.code !== undefined ? patch.code : current.code,
      name: patch.name !== undefined ? patch.name : current.name,
      ratio: patch.ratio !== undefined ? patch.ratio : current.ratio,
      precision: patch.precision !== undefined ? patch.precision : current.precision,
      remark: patch.remark !== undefined ? patch.remark : current.remark,
      status: 'draft',
      updatedAt,
    };
    this.records.set(id, next);
    return { ...next };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ValidatedInput {
  request: ReviseDraftRequest;
}

function fail(code: UomReviseErrorCode, message: string): ReviseDraftResponse {
  return { ok: false, code, message };
}

function validate(input: unknown): ReviseDraftResponse | ValidatedInput {
  if (!isRecord(input)) {
    return fail(UomReviseErrorCode.INVALID_INPUT, 'input must be an object');
  }
  const id = input['id'];
  if (typeof id !== 'string' || id.trim().length === 0) {
    return fail(UomReviseErrorCode.INVALID_INPUT, 'id is required');
  }
  const expectedVersion = input['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return fail(UomReviseErrorCode.INVALID_INPUT, 'expectedVersion must be a non-negative integer');
  }
  const idempotencyKey = input['idempotencyKey'];
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    return fail(UomReviseErrorCode.INVALID_INPUT, 'idempotencyKey is required');
  }
  const rawPatch = input['patch'];
  if (!isRecord(rawPatch)) {
    return fail(UomReviseErrorCode.INVALID_INPUT, 'patch must be an object');
  }
  const patch: ReviseDraftRequest['patch'] = {};
  const code = rawPatch['code'];
  if (code !== undefined) {
    if (typeof code !== 'string' || code.trim().length === 0) {
      return fail(UomReviseErrorCode.INVALID_INPUT, 'patch.code must be a non-empty string');
    }
    patch.code = code;
  }
  const name = rawPatch['name'];
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim().length === 0) {
      return fail(UomReviseErrorCode.INVALID_INPUT, 'patch.name must be a non-empty string');
    }
    patch.name = name;
  }
  const ratio = rawPatch['ratio'];
  if (ratio !== undefined) {
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) {
      return fail(UomReviseErrorCode.INVALID_INPUT, 'patch.ratio must be a positive number');
    }
    patch.ratio = ratio;
  }
  const precision = rawPatch['precision'];
  if (precision !== undefined) {
    if (typeof precision !== 'number' || !Number.isInteger(precision) || precision < 0 || precision > 8) {
      return fail(UomReviseErrorCode.INVALID_INPUT, 'patch.precision must be an integer between 0 and 8');
    }
    patch.precision = precision;
  }
  const remark = rawPatch['remark'];
  if (remark !== undefined) {
    if (typeof remark !== 'string') {
      return fail(UomReviseErrorCode.INVALID_INPUT, 'patch.remark must be a string');
    }
    patch.remark = remark;
  }
  return {
    request: {
      id,
      expectedVersion,
      idempotencyKey,
      patch,
    },
  };
}

function fingerprintOf(request: ReviseDraftRequest): string {
  return JSON.stringify({
    id: request.id,
    expectedVersion: request.expectedVersion,
    patch: request.patch,
  });
}

export class ReviseDraftService {
  constructor(
    private readonly repo: UomDraftRepo,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  revise(request: ReviseDraftRequest): ReviseDraftResponse {
    const fingerprint = fingerprintOf(request);
    const existing = this.repo.getIdempotent(request.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return fail(
          UomReviseErrorCode.IDEMPOTENCY_CONFLICT,
          'idempotencyKey reused with different payload',
        );
      }
      return {
        ...existing.response,
        resultKind: 'replayed',
      };
    }

    const current = this.repo.findById(request.id);
    if (!current) {
      return fail(UomReviseErrorCode.NOT_FOUND, `uom draft ${request.id} not found`);
    }
    if (current.version !== request.expectedVersion) {
      return fail(
        UomReviseErrorCode.VERSION_CONFLICT,
        `expected version ${request.expectedVersion} but current is ${current.version}`,
      );
    }

    const updated = this.repo.update(
      request.id,
      request.expectedVersion,
      request.patch,
      this.now(),
    );
    if (!updated) {
      return fail(UomReviseErrorCode.VERSION_CONFLICT, 'concurrent modification detected');
    }

    const response: ReviseDraftResponse = {
      ok: true,
      code: 'OK',
      receiptId: this.newId(),
      idempotencyKey: request.idempotencyKey,
      resultKind: 'revised',
      data: {
        id: updated.id,
        version: updated.version,
        code: updated.code,
        name: updated.name,
        ratio: updated.ratio,
        precision: updated.precision,
        remark: updated.remark,
        status: updated.status,
        updatedAt: updated.updatedAt,
      },
    };
    this.repo.saveIdempotent(request.idempotencyKey, fingerprint, response);
    return response;
  }
}

export const defaultUomDraftRepo = new UomDraftRepo();

export function handler(
  input: unknown,
  repo: UomDraftRepo = defaultUomDraftRepo,
): ReviseDraftResponse {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as ReviseDraftResponse;
  }
  const service = new ReviseDraftService(repo);
  try {
    return service.revise((validated as ValidatedInput).request);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail(UomReviseErrorCode.INTERNAL_ERROR, message);
  }
}

export default handler;
