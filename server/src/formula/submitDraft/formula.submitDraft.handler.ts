import { createHash } from 'node:crypto';

/**
 * formula.submitDraft
 * 模块: M-formula / 域: formula
 *
 * 分层:
 *  - handler: 入参校验 + 编排 + 错误码
 *  - service: 业务规则（草稿状态机、幂等键）
 *  - repo:    数据访问（内存实现，接口可替换为真实 DDL 表访问）
 */

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------
export const FormulaSubmitDraftErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  FORMULA_NOT_FOUND: 'FORMULA_NOT_FOUND',
  DRAFT_CONFLICT: 'DRAFT_CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

export type FormulaSubmitDraftErrorCode =
  (typeof FormulaSubmitDraftErrorCode)[keyof typeof FormulaSubmitDraftErrorCode];

export class FormulaSubmitDraftError extends Error {
  public readonly code: FormulaSubmitDraftErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: FormulaSubmitDraftErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FormulaSubmitDraftError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

// ---------------------------------------------------------------------------
// 契约类型（formula.submitDraft.request / response）
// ---------------------------------------------------------------------------
export interface FormulaSubmitDraftRequest {
  /** 公式业务主键 */
  formulaId: string;
  /** 草稿内容（表达式文本） */
  expression: string;
  /** 草稿版本号，用于乐观并发控制 */
  draftVersion: number;
  /** 幂等键，重复提交同一键返回首次结果 */
  idempotencyKey: string;
  /** 操作人 */
  operatorId: string;
  /** 备注，可选 */
  remark?: string;
}

export interface FormulaSubmitDraftResponse {
  formulaId: string;
  draftId: string;
  draftVersion: number;
  status: 'DRAFT';
  contentHash: string;
  submittedAt: string;
  /** 是否为幂等重放（true 表示命中已提交记录） */
  replayed: boolean;
}

// ---------------------------------------------------------------------------
// repo 层
// ---------------------------------------------------------------------------
export interface FormulaDraftRecord {
  draftId: string;
  formulaId: string;
  expression: string;
  draftVersion: number;
  status: 'DRAFT';
  contentHash: string;
  operatorId: string;
  remark?: string;
  submittedAt: string;
  idempotencyKey: string;
}

export interface FormulaDraftRepo {
  findFormula(formulaId: string): Promise<{ formulaId: string; currentDraftVersion: number } | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<FormulaDraftRecord | null>;
  saveDraft(record: FormulaDraftRecord): Promise<void>;
}

export class InMemoryFormulaDraftRepo implements FormulaDraftRepo {
  private readonly formulas = new Map<string, { formulaId: string; currentDraftVersion: number }>();
  private readonly byIdempotencyKey = new Map<string, FormulaDraftRecord>();

  constructor(seedFormulas: Array<{ formulaId: string; currentDraftVersion: number }> = []) {
    for (const f of seedFormulas) {
      this.formulas.set(f.formulaId, { ...f });
    }
  }

  async findFormula(
    formulaId: string,
  ): Promise<{ formulaId: string; currentDraftVersion: number } | null> {
    const found = this.formulas.get(formulaId);
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<FormulaDraftRecord | null> {
    const found = this.byIdempotencyKey.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async saveDraft(record: FormulaDraftRecord): Promise<void> {
    this.byIdempotencyKey.set(record.idempotencyKey, { ...record });
    const formula = this.formulas.get(record.formulaId);
    if (formula) {
      formula.currentDraftVersion = record.draftVersion;
    } else {
      this.formulas.set(record.formulaId, {
        formulaId: record.formulaId,
        currentDraftVersion: record.draftVersion,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// service 层
// ---------------------------------------------------------------------------
export interface FormulaSubmitDraftServiceDeps {
  repo: FormulaDraftRepo;
  now?: () => Date;
  newDraftId?: (formulaId: string, draftVersion: number) => string;
}

export class FormulaSubmitDraftService {
  private readonly repo: FormulaDraftRepo;
  private readonly now: () => Date;
  private readonly newDraftId: (formulaId: string, draftVersion: number) => string;

  constructor(deps: FormulaSubmitDraftServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newDraftId =
      deps.newDraftId ??
      ((formulaId, draftVersion) => `draft_${formulaId}_v${draftVersion}`);
  }

  async submitDraft(input: FormulaSubmitDraftRequest): Promise<FormulaSubmitDraftResponse> {
    // 幂等：同一 idempotencyKey 直接返回首次结果
    const existing = await this.repo.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      if (existing.formulaId !== input.formulaId) {
        throw new FormulaSubmitDraftError(
          FormulaSubmitDraftErrorCode.DRAFT_CONFLICT,
          'idempotencyKey 已被其他公式占用',
          { idempotencyKey: input.idempotencyKey, formulaId: existing.formulaId },
        );
      }
      return toResponse(existing, true);
    }

    const formula = await this.repo.findFormula(input.formulaId);
    if (!formula) {
      throw new FormulaSubmitDraftError(
        FormulaSubmitDraftErrorCode.FORMULA_NOT_FOUND,
        `公式不存在: ${input.formulaId}`,
        { formulaId: input.formulaId },
      );
    }

    // 乐观并发：提交的 draftVersion 必须等于当前版本 + 1
    if (input.draftVersion !== formula.currentDraftVersion + 1) {
      throw new FormulaSubmitDraftError(
        FormulaSubmitDraftErrorCode.DRAFT_CONFLICT,
        '草稿版本冲突',
        {
          formulaId: input.formulaId,
          expectedDraftVersion: formula.currentDraftVersion + 1,
          actualDraftVersion: input.draftVersion,
        },
      );
    }

    const contentHash = createHash('sha256').update(input.expression, 'utf8').digest('hex');
    const record: FormulaDraftRecord = {
      draftId: this.newDraftId(input.formulaId, input.draftVersion),
      formulaId: input.formulaId,
      expression: input.expression,
      draftVersion: input.draftVersion,
      status: 'DRAFT',
      contentHash,
      operatorId: input.operatorId,
      submittedAt: this.now().toISOString(),
      idempotencyKey: input.idempotencyKey,
      ...(input.remark !== undefined ? { remark: input.remark } : {}),
    };

    await this.repo.saveDraft(record);
    return toResponse(record, false);
  }
}

function toResponse(record: FormulaDraftRecord, replayed: boolean): FormulaSubmitDraftResponse {
  return {
    formulaId: record.formulaId,
    draftId: record.draftId,
    draftVersion: record.draftVersion,
    status: 'DRAFT',
    contentHash: record.contentHash,
    submittedAt: record.submittedAt,
    replayed,
  };
}

// ---------------------------------------------------------------------------
// handler 层：入参校验 + 编排
// ---------------------------------------------------------------------------
export interface FormulaSubmitDraftHandlerDeps {
  service: FormulaSubmitDraftService;
}

export type FormulaSubmitDraftResult =
  | { ok: true; data: FormulaSubmitDraftResponse }
  | { ok: false; code: FormulaSubmitDraftErrorCode; message: string; details?: Record<string, unknown> };

const MAX_EXPRESSION_LENGTH = 64 * 1024;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(raw: unknown): FormulaSubmitDraftRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      '请求体必须是对象',
    );
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body['formulaId'])) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      'formulaId 必须是非空字符串',
      { field: 'formulaId' },
    );
  }
  if (!isNonEmptyString(body['expression'])) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      'expression 必须是非空字符串',
      { field: 'expression' },
    );
  }
  if ((body['expression'] as string).length > MAX_EXPRESSION_LENGTH) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      `expression 长度不得超过 ${MAX_EXPRESSION_LENGTH}`,
      { field: 'expression' },
    );
  }
  const draftVersion = body['draftVersion'];
  if (typeof draftVersion !== 'number' || !Number.isInteger(draftVersion) || draftVersion < 1) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      'draftVersion 必须是 >= 1 的整数',
      { field: 'draftVersion' },
    );
  }
  if (!isNonEmptyString(body['idempotencyKey'])) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      'idempotencyKey 必须是非空字符串',
      { field: 'idempotencyKey' },
    );
  }
  if ((body['idempotencyKey'] as string).length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      `idempotencyKey 长度不得超过 ${MAX_IDEMPOTENCY_KEY_LENGTH}`,
      { field: 'idempotencyKey' },
    );
  }
  if (!isNonEmptyString(body['operatorId'])) {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      'operatorId 必须是非空字符串',
      { field: 'operatorId' },
    );
  }
  const remark = body['remark'];
  if (remark !== undefined && typeof remark !== 'string') {
    throw new FormulaSubmitDraftError(
      FormulaSubmitDraftErrorCode.INVALID_ARGUMENT,
      'remark 必须是字符串',
      { field: 'remark' },
    );
  }

  const req: FormulaSubmitDraftRequest = {
    formulaId: body['formulaId'] as string,
    expression: body['expression'] as string,
    draftVersion: draftVersion as number,
    idempotencyKey: body['idempotencyKey'] as string,
    operatorId: body['operatorId'] as string,
  };
  if (typeof remark === 'string') {
    req.remark = remark;
  }
  return req;
}

export class FormulaSubmitDraftHandler {
  private readonly service: FormulaSubmitDraftService;

  constructor(deps: FormulaSubmitDraftHandlerDeps) {
    this.service = deps.service;
  }

  async handle(raw: unknown): Promise<FormulaSubmitDraftResult> {
    let req: FormulaSubmitDraftRequest;
    try {
      req = validate(raw);
    } catch (err) {
      if (err instanceof FormulaSubmitDraftError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        };
      }
      return {
        ok: false,
        code: FormulaSubmitDraftErrorCode.INTERNAL,
        message: '参数校验内部错误',
      };
    }

    try {
      const data = await this.service.submitDraft(req);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof FormulaSubmitDraftError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        };
      }
      return {
        ok: false,
        code: FormulaSubmitDraftErrorCode.INTERNAL,
        message: err instanceof Error ? err.message : '未知错误',
      };
    }
  }
}

export function createFormulaSubmitDraftHandler(
  repo: FormulaDraftRepo = new InMemoryFormulaDraftRepo(),
): FormulaSubmitDraftHandler {
  return new FormulaSubmitDraftHandler({
    service: new FormulaSubmitDraftService({ repo }),
  });
}
