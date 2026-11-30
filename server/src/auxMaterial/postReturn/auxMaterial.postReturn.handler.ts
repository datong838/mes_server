import { randomUUID } from 'node:crypto';

export type AuxMaterialReturnLine = {
  materialCode: string;
  quantity: number;
  unit: string;
  batchNo?: string;
};

export type PostReturnRequest = {
  requestId: string;
  tenantId: string;
  operatorId: string;
  warehouseCode: string;
  returnReason: string;
  lines: AuxMaterialReturnLine[];
};

export type PostReturnResponse = {
  returnId: string;
  requestId: string;
  status: 'POSTED';
  totalQuantity: number;
  postedAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export interface ReturnRepo {
  findPostedByRequestId(tenantId: string, requestId: string): Promise<PostReturnResponse | null>;
  insertPosted(tenantId: string, record: PostReturnResponse): Promise<void>;
}

export class InMemoryReturnRepo implements ReturnRepo {
  private readonly store = new Map<string, PostReturnResponse>();

  private key(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findPostedByRequestId(tenantId: string, requestId: string): Promise<PostReturnResponse | null> {
    return this.store.get(this.key(tenantId, requestId)) ?? null;
  }

  async insertPosted(tenantId: string, record: PostReturnResponse): Promise<void> {
    this.store.set(this.key(tenantId, record.requestId), record);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function validatePostReturnRequest(input: unknown): HandlerResult<PostReturnRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.requestId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'requestId is required' };
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isNonEmptyString(raw.warehouseCode)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'warehouseCode is required' };
  }
  if (!isNonEmptyString(raw.returnReason)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'returnReason is required' };
  }
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }

  const lines: AuxMaterialReturnLine[] = [];
  for (let i = 0; i < raw.lines.length; i += 1) {
    const lineRaw = raw.lines[i];
    if (typeof lineRaw !== 'object' || lineRaw === null) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}] must be an object` };
    }
    const line = lineRaw as Record<string, unknown>;
    if (!isNonEmptyString(line.materialCode)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].materialCode is required` };
    }
    if (!isPositiveNumber(line.quantity)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].quantity must be a positive number` };
    }
    if (!isNonEmptyString(line.unit)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].unit is required` };
    }
    if (line.batchNo !== undefined && !isNonEmptyString(line.batchNo)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `lines[${i}].batchNo must be a non-empty string when provided` };
    }
    const parsed: AuxMaterialReturnLine = {
      materialCode: line.materialCode,
      quantity: line.quantity,
      unit: line.unit,
    };
    if (line.batchNo !== undefined) {
      parsed.batchNo = line.batchNo as string;
    }
    lines.push(parsed);
  }

  return {
    ok: true,
    data: {
      requestId: raw.requestId,
      tenantId: raw.tenantId,
      operatorId: raw.operatorId,
      warehouseCode: raw.warehouseCode,
      returnReason: raw.returnReason,
      lines,
    },
  };
}

export class AuxMaterialPostReturnService {
  constructor(private readonly repo: ReturnRepo) {}

  async postReturn(req: PostReturnRequest): Promise<HandlerResult<PostReturnResponse>> {
    const existing = await this.repo.findPostedByRequestId(req.tenantId, req.requestId);
    if (existing !== null) {
      return { ok: true, data: existing };
    }

    const totalQuantity = req.lines.reduce((sum, line) => sum + line.quantity, 0);
    const record: PostReturnResponse = {
      returnId: randomUUID(),
      requestId: req.requestId,
      status: 'POSTED',
      totalQuantity,
      postedAt: new Date().toISOString(),
    };

    await this.repo.insertPosted(req.tenantId, record);
    return { ok: true, data: record };
  }
}

export function createPostReturnHandler(
  repo: ReturnRepo = new InMemoryReturnRepo(),
): (input: unknown) => Promise<HandlerResult<PostReturnResponse>> {
  const service = new AuxMaterialPostReturnService(repo);
  return async (input: unknown): Promise<HandlerResult<PostReturnResponse>> => {
    const validated = validatePostReturnRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.postReturn(validated.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export const postReturnHandler = createPostReturnHandler();
