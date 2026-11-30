import { randomUUID } from 'node:crypto';

/**
 * subcontract.changeFutureCommercial
 *
 * 变更未来商务条款（分包合同）。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码明确。
 */

// ---------------------------------------------------------------------------
// 错误码与错误类型
// ---------------------------------------------------------------------------

export const ChangeFutureCommercialErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  IDEMPOTENT_REPLAY: 'IDEMPOTENT_REPLAY',
  INTERNAL: 'INTERNAL',
} as const;

export type ChangeFutureCommercialErrorCode =
  (typeof ChangeFutureCommercialErrorCode)[keyof typeof ChangeFutureCommercialErrorCode];

export interface ChangeFutureCommercialError {
  readonly code: ChangeFutureCommercialErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

/** 泛型化类型守卫：入参类型必须泛型化，避免收窄失败。 */
export function isChangeFutureCommercialError<T>(
  value: T | ChangeFutureCommercialError,
): value is ChangeFutureCommercialError {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { code?: unknown; message?: unknown };
  return (
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string' &&
    (Object.values(ChangeFutureCommercialErrorCode) as string[]).includes(candidate.code)
  );
}

// ---------------------------------------------------------------------------
// 领域模型
// ---------------------------------------------------------------------------

export type CommercialTermStatus = 'DRAFT' | 'EFFECTIVE' | 'SUPERSEDED';

export interface CommercialTerm {
  readonly termId: string;
  readonly subcontractId: string;
  readonly effectiveFrom: string; // ISO date (YYYY-MM-DD)
  readonly currency: string; // ISO 4217
  readonly unitPrice: number;
  readonly quantity: number;
  readonly paymentTerms: string;
  readonly status: CommercialTermStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChangeFutureCommercialRequest {
  readonly subcontractId: string;
  readonly effectiveFrom: string;
  readonly currency: string;
  readonly unitPrice: number;
  readonly quantity: number;
  readonly paymentTerms: string;
  /** 幂等键：同一 key 重复提交返回首次结果。 */
  readonly idempotencyKey: string;
  /** 期望的当前版本号，用于乐观并发控制。 */
  readonly expectedVersion: number;
}

export interface ChangeFutureCommercialResponse {
  readonly term: CommercialTerm;
  readonly previousTermId: string | null;
  readonly idempotentReplay: boolean;
}

// ---------------------------------------------------------------------------
// 依赖注入（repo / 时钟 / id 生成器）
// ---------------------------------------------------------------------------

export interface CommercialTermRepo {
  findById(termId: string): Promise<CommercialTerm | null>;
  findCurrentBySubcontract(subcontractId: string): Promise<CommercialTerm | null>;
  findByIdempotencyKey(key: string): Promise<CommercialTerm | null>;
  save(term: CommercialTerm, idempotencyKey: string): Promise<void>;
  markSuperseded(termId: string, updatedAt: string): Promise<void>;
}

export interface ChangeFutureCommercialDeps {
  readonly repo: CommercialTermRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

function invalid(message: string, details?: Record<string, unknown>): ChangeFutureCommercialError {
  return { code: ChangeFutureCommercialErrorCode.INVALID_ARGUMENT, message, details };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 运行时校验。强类型入参只做判空与字段级校验，不改变静态类型。
 */
export function validateRequest(
  input: ChangeFutureCommercialRequest,
): ChangeFutureCommercialError | null {
  if (input == null || typeof input !== 'object') {
    return invalid('request body is required');
  }
  if (!isNonEmptyString(input.subcontractId)) {
    return invalid('subcontractId is required');
  }
  if (!isNonEmptyString(input.effectiveFrom) || !ISO_DATE_RE.test(input.effectiveFrom)) {
    return invalid('effectiveFrom must be an ISO date (YYYY-MM-DD)');
  }
  if (!isNonEmptyString(input.currency) || !CURRENCY_RE.test(input.currency)) {
    return invalid('currency must be a 3-letter ISO 4217 code');
  }
  if (!isFiniteNumber(input.unitPrice) || input.unitPrice < 0) {
    return invalid('unitPrice must be a non-negative finite number');
  }
  if (!isFiniteNumber(input.quantity) || input.quantity <= 0) {
    return invalid('quantity must be a positive finite number');
  }
  if (!isNonEmptyString(input.paymentTerms)) {
    return invalid('paymentTerms is required');
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return invalid('idempotencyKey is required');
  }
  if (!isFiniteNumber(input.expectedVersion) || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
    return invalid('expectedVersion must be a non-negative integer');
  }
  return null;
}

// ---------------------------------------------------------------------------
// service：业务规则
// ---------------------------------------------------------------------------

export interface ChangeFutureCommercialService {
  execute(
    input: ChangeFutureCommercialRequest,
  ): Promise<ChangeFutureCommercialResponse | ChangeFutureCommercialError>;
}

export function createChangeFutureCommercialService(
  deps: ChangeFutureCommercialDeps,
): ChangeFutureCommercialService {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return {
    async execute(
      input: ChangeFutureCommercialRequest,
    ): Promise<ChangeFutureCommercialResponse | ChangeFutureCommercialError> {
      const { repo } = deps;

      // 1) 幂等：同一 idempotencyKey 直接返回首次结果
      const replay = await repo.findByIdempotencyKey(input.idempotencyKey);
      if (replay != null) {
        return {
          term: replay,
          previousTermId: null,
          idempotentReplay: true,
        };
      }

      // 2) 取当前生效条款，做乐观并发校验
      const current = await repo.findCurrentBySubcontract(input.subcontractId);
      if (current == null) {
        return {
          code: ChangeFutureCommercialErrorCode.NOT_FOUND,
          message: `no commercial term found for subcontract ${input.subcontractId}`,
        };
      }
      if (current.version !== input.expectedVersion) {
        return {
          code: ChangeFutureCommercialErrorCode.CONFLICT,
          message: 'version conflict: commercial term has been modified',
          details: { expectedVersion: input.expectedVersion, actualVersion: current.version },
        };
      }

      // 3) 未来生效日必须晚于当前条款生效日
      if (input.effectiveFrom <= current.effectiveFrom) {
        return invalid('effectiveFrom must be later than the current effective date', {
          currentEffectiveFrom: current.effectiveFrom,
        });
      }

      // 4) 落库：旧条款置为 SUPERSEDED，新条款 EFFECTIVE
      const timestamp = now().toISOString();
      const term: CommercialTerm = {
        termId: newId(),
        subcontractId: input.subcontractId,
        effectiveFrom: input.effectiveFrom,
        currency: input.currency,
        unitPrice: input.unitPrice,
        quantity: input.quantity,
        paymentTerms: input.paymentTerms,
        status: 'EFFECTIVE',
        version: current.version + 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      await repo.markSuperseded(current.termId, timestamp);
      await repo.save(term, input.idempotencyKey);

      return {
        term,
        previousTermId: current.termId,
        idempotentReplay: false,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// handler：入参校验 + 编排
// ---------------------------------------------------------------------------

export interface ChangeFutureCommercialHandler {
  handle(
    input: ChangeFutureCommercialRequest,
  ): Promise<ChangeFutureCommercialResponse | ChangeFutureCommercialError>;
}

export function createChangeFutureCommercialHandler(
  deps: ChangeFutureCommercialDeps,
): ChangeFutureCommercialHandler {
  const service = createChangeFutureCommercialService(deps);

  return {
    async handle(
      input: ChangeFutureCommercialRequest,
    ): Promise<ChangeFutureCommercialResponse | ChangeFutureCommercialError> {
      const validationError = validateRequest(input);
      if (validationError != null) {
        return validationError;
      }
      try {
        return await service.execute(input);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unexpected error';
        return { code: ChangeFutureCommercialErrorCode.INTERNAL, message };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 内存 repo（供测试与本地运行；生产由 DDL 底座实现替换）
// ---------------------------------------------------------------------------

export interface InMemoryCommercialTermRepo extends CommercialTermRepo {
  readonly terms: Map<string, CommercialTerm>;
  readonly idempotency: Map<string, string>;
}

export function createInMemoryCommercialTermRepo(
  seed: readonly CommercialTerm[] = [],
): InMemoryCommercialTermRepo {
  const terms = new Map<string, CommercialTerm>();
  const idempotency = new Map<string, string>();
  for (const term of seed) {
    terms.set(term.termId, term);
  }

  return {
    terms,
    idempotency,
    async findById(termId: string): Promise<CommercialTerm | null> {
      return terms.get(termId) ?? null;
    },
    async findCurrentBySubcontract(subcontractId: string): Promise<CommercialTerm | null> {
      let found: CommercialTerm | null = null;
      for (const term of terms.values()) {
        if (term.subcontractId === subcontractId && term.status === 'EFFECTIVE') {
          if (found == null || term.version > found.version) {
            found = term;
          }
        }
      }
      return found;
    },
    async findByIdempotencyKey(key: string): Promise<CommercialTerm | null> {
      const termId = idempotency.get(key);
      if (termId == null) {
        return null;
      }
      return terms.get(termId) ?? null;
    },
    async save(term: CommercialTerm, idempotencyKey: string): Promise<void> {
      terms.set(term.termId, term);
      idempotency.set(idempotencyKey, term.termId);
    },
    async markSuperseded(termId: string, updatedAt: string): Promise<void> {
      const existing = terms.get(termId);
      if (existing == null) {
        return;
      }
      terms.set(termId, { ...existing, status: 'SUPERSEDED', updatedAt });
    },
  };
}
