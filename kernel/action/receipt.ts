import { randomUUID } from 'crypto';

/**
 * 回执仓储接口：负责持久化回执号与请求的映射。
 */
export interface ReceiptRepo {
  /** 根据幂等键获取已存在的回执号，不存在返回 undefined */
  get(key: string): string | undefined;
  /** 保存幂等键与回执号的映射，若已存在则抛出错误 */
  save(key: string, receiptNo: string): void;
  /** 检查幂等键是否已存在 */
  has(key: string): boolean;
}

/**
 * 内存回执仓储实现，用于测试或单机场景。
 */
export class InMemoryReceiptRepo implements ReceiptRepo {
  private readonly store = new Map<string, string>();

  get(key: string): string | undefined {
    return this.store.get(key);
  }

  save(key: string, receiptNo: string): void {
    if (this.store.has(key)) {
      throw new Error(`Receipt already exists for key: ${key}`);
    }
    this.store.set(key, receiptNo);
  }

  has(key: string): boolean {
    return this.store.has(key);
  }
}

/**
 * 回执号生成器类型。
 */
export type ReceiptNoGenerator = () => string;

/**
 * 默认回执号生成器：基于时间戳与随机 UUID 生成唯一回执号。
 */
export function defaultReceiptNoGenerator(): string {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase();
  return `RCPT-${timestamp}-${random}`;
}

/**
 * 动作请求：包含幂等键、动作名、操作者与负载。
 */
export interface ActionRequest {
  /** 幂等键，用于去重 */
  idempotencyKey: string;
  /** 动作名称，如 'create', 'update' */
  action: string;
  /** 操作者标识 */
  actor: string;
  /** 请求负载，任意 JSON 可序列化对象 */
  payload: Record<string, unknown>;
}

/**
 * 动作结果：包含回执号、是否重复请求、以及可能的错误信息。
 */
export interface ActionOutcome {
  /** 回执号 */
  receiptNo: string;
  /** 是否为重复请求（幂等命中） */
  duplicate: boolean;
  /** 错误信息，成功时为 undefined */
  error?: string;
}

/**
 * 动作服务：处理动作请求，保证幂等性并生成回执。
 */
export class ActionService {
  private readonly repo: ReceiptRepo;
  private readonly generateReceiptNo: ReceiptNoGenerator;

  constructor(repo: ReceiptRepo, generateReceiptNo: ReceiptNoGenerator = defaultReceiptNoGenerator) {
    this.repo = repo;
    this.generateReceiptNo = generateReceiptNo;
  }

  /**
   * 执行动作请求。
   * 若幂等键已存在，返回原回执号并标记 duplicate=true。
   * 否则生成新回执号并保存映射。
   */
  execute(request: ActionRequest): ActionOutcome {
    // 基础校验
    if (!request.idempotencyKey || typeof request.idempotencyKey !== 'string') {
      return { receiptNo: '', duplicate: false, error: 'idempotencyKey is required and must be a string' };
    }
    if (!request.action || typeof request.action !== 'string') {
      return { receiptNo: '', duplicate: false, error: 'action is required and must be a string' };
    }
    if (!request.actor || typeof request.actor !== 'string') {
      return { receiptNo: '', duplicate: false, error: 'actor is required and must be a string' };
    }
    if (request.payload === null || typeof request.payload !== 'object' || Array.isArray(request.payload)) {
      return { receiptNo: '', duplicate: false, error: 'payload must be a non-null object' };
    }

    const existing = this.repo.get(request.idempotencyKey);
    if (existing !== undefined) {
      return { receiptNo: existing, duplicate: true };
    }

    let receiptNo: string;
    try {
      receiptNo = this.generateReceiptNo();
    } catch (err) {
      return { receiptNo: '', duplicate: false, error: `Failed to generate receipt number: ${(err as Error).message}` };
    }

    if (!receiptNo || typeof receiptNo !== 'string') {
      return { receiptNo: '', duplicate: false, error: 'Generated receipt number is invalid' };
    }

    try {
      this.repo.save(request.idempotencyKey, receiptNo);
    } catch (err) {
      // 并发情况下可能已被其他请求保存，重新读取
      const raced = this.repo.get(request.idempotencyKey);
      if (raced !== undefined) {
        return { receiptNo: raced, duplicate: true };
      }
      return { receiptNo: '', duplicate: false, error: `Failed to save receipt: ${(err as Error).message}` };
    }

    return { receiptNo, duplicate: false };
  }
}

/**
 * 便捷函数：使用默认内存仓储执行一次动作请求。
 * 注意：每次调用都会创建新的仓储，因此幂等性仅在单次调用内有效。
 * 生产环境应使用共享的 ActionService 实例。
 */
export function runAction(
  request: ActionRequest,
  repo: ReceiptRepo = new InMemoryReceiptRepo(),
  generateReceiptNo: ReceiptNoGenerator = defaultReceiptNoGenerator
): ActionOutcome {
  const service = new ActionService(repo, generateReceiptNo);
  return service.execute(request);
}
