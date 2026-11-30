import { randomUUID } from 'node:crypto';

export type ReceiptTemporaryStatus = 'TEMPORARY';

export interface RegisterTemporaryRequest {
  /** 幂等键，客户端生成，重复提交返回同一结果 */
  requestId: string;
  /** 业务单号（如入库单号/收货单号） */
  bizNo: string;
  /** 收货方/仓库编码 */
  warehouseCode: string;
  /** 供应商编码 */
  supplierCode: string;
  /** 临时收货数量，必须为正整数 */
  quantity: number;
  /** 操作人 */
  operator: string;
  /** 备注，可选 */
  remark?: string;
}

export interface RegisterTemporaryResponse {
  receiptId: string;
  requestId: string;
  bizNo: string;
  warehouseCode: string;
  supplierCode: string;
  quantity: number;
  operator: string;
  remark: string | null;
  status: ReceiptTemporaryStatus;
  createdAt: string;
  /** 是否为幂等重放（true 表示命中已有记录） */
  replayed: boolean;
}

export type ReceiptErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export interface ReceiptError {
  code: ReceiptErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ReceiptError };

/** 仓储层抽象：数据访问 */
export interface ReceiptTemporaryRepo {
  findByRequestId(requestId: string): Promise<RegisterTemporaryResponse | null>;
  insert(record: RegisterTemporaryResponse): Promise<void>;
}

/** 内存实现，供测试与本地运行使用；生产可替换为 DDL 冻结表对应的实现 */
export class InMemoryReceiptTemporaryRepo implements ReceiptTemporaryRepo {
  private readonly byRequestId = new Map<string, RegisterTemporaryResponse>();

  async findByRequestId(requestId: string): Promise<RegisterTemporaryResponse | null> {
    return this.byRequestId.get(requestId) ?? null;
  }

  async insert(record: RegisterTemporaryResponse): Promise<void> {
    this.byRequestId.set(record.requestId, record);
  }
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 入参校验：返回错误列表，空数组表示通过 */
export function validateRequest(input: unknown): ReceiptError | null {
  if (typeof input !== 'object' || input === null) {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = input as Record<string, unknown>;

  if (!isNonEmptyString(body.requestId) || !REQUEST_ID_PATTERN.test(body.requestId)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'requestId is required and must match ^[A-Za-z0-9_-]{8,64}$',
      details: { field: 'requestId' },
    };
  }
  if (!isNonEmptyString(body.bizNo) || body.bizNo.length > 64) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'bizNo is required and length must be <= 64',
      details: { field: 'bizNo' },
    };
  }
  if (!isNonEmptyString(body.warehouseCode) || !CODE_PATTERN.test(body.warehouseCode)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'warehouseCode is required and must match ^[A-Za-z0-9_-]{1,64}$',
      details: { field: 'warehouseCode' },
    };
  }
  if (!isNonEmptyString(body.supplierCode) || !CODE_PATTERN.test(body.supplierCode)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'supplierCode is required and must match ^[A-Za-z0-9_-]{1,64}$',
      details: { field: 'supplierCode' },
    };
  }
  if (
    typeof body.quantity !== 'number' ||
    !Number.isInteger(body.quantity) ||
    body.quantity <= 0
  ) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'quantity is required and must be a positive integer',
      details: { field: 'quantity' },
    };
  }
  if (!isNonEmptyString(body.operator) || body.operator.length > 64) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'operator is required and length must be <= 64',
      details: { field: 'operator' },
    };
  }
  if (body.remark !== undefined && body.remark !== null) {
    if (typeof body.remark !== 'string' || body.remark.length > 512) {
      return {
        code: 'INVALID_ARGUMENT',
        message: 'remark must be a string with length <= 512',
        details: { field: 'remark' },
      };
    }
  }
  return null;
}

/** 业务层：注册临时收货单，按 requestId 幂等 */
export class RegisterTemporaryService {
  constructor(
    private readonly repo: ReceiptTemporaryRepo,
    private readonly now: () => Date = () => new Date(),
    private readonly idGenerator: () => string = () => randomUUID(),
  ) {}

  async execute(req: RegisterTemporaryRequest): Promise<RegisterTemporaryResponse> {
    const existing = await this.repo.findByRequestId(req.requestId);
    if (existing) {
      return { ...existing, replayed: true };
    }

    const record: RegisterTemporaryResponse = {
      receiptId: this.idGenerator(),
      requestId: req.requestId,
      bizNo: req.bizNo,
      warehouseCode: req.warehouseCode,
      supplierCode: req.supplierCode,
      quantity: req.quantity,
      operator: req.operator,
      remark: req.remark ?? null,
      status: 'TEMPORARY',
      createdAt: this.now().toISOString(),
      replayed: false,
    };

    await this.repo.insert(record);
    return record;
  }
}

/** handler：入参校验 + 编排 */
export class RegisterTemporaryHandler {
  constructor(private readonly service: RegisterTemporaryService) {}

  async handle(input: unknown): Promise<HandlerResult<RegisterTemporaryResponse>> {
    const validationError = validateRequest(input);
    if (validationError) {
      return { ok: false, error: validationError };
    }
    const body = input as RegisterTemporaryRequest;
    try {
      const data = await this.service.execute({
        requestId: body.requestId,
        bizNo: body.bizNo,
        warehouseCode: body.warehouseCode,
        supplierCode: body.supplierCode,
        quantity: body.quantity,
        operator: body.operator,
        remark: body.remark,
      });
      return { ok: true, data };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unknown error',
        },
      };
    }
  }
}

/** 默认工厂：便于服务端装配 */
export function createRegisterTemporaryHandler(
  repo: ReceiptTemporaryRepo = new InMemoryReceiptTemporaryRepo(),
): RegisterTemporaryHandler {
  return new RegisterTemporaryHandler(new RegisterTemporaryService(repo));
}
