import { randomUUID } from 'node:crypto';

/**
 * subcontract.dispatch
 *
 * 分包派工：把一条分包任务派发给指定分包商/班组。
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 三层合并在本文件内，但职责边界清晰，错误码显式。
 */

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------
export const DispatchErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  IDEMPOTENT_REPLAY: 'IDEMPOTENT_REPLAY',
  INTERNAL: 'INTERNAL',
} as const;

export type DispatchErrorCode =
  (typeof DispatchErrorCode)[keyof typeof DispatchErrorCode];

export class DispatchError extends Error {
  readonly code: DispatchErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: DispatchErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DispatchError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------
export type DispatchStatus = 'dispatched' | 'replayed';

export interface SubcontractTaskRecord {
  readonly taskId: string;
  readonly projectId: string;
  readonly subcontractorId: string;
  readonly status: 'pending' | 'dispatched' | 'completed';
  readonly dispatchedAt: string | null;
}

export interface DispatchRecord {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly subcontractorId: string;
  readonly idempotencyKey: string;
  readonly remark: string | null;
  readonly dispatchedAt: string;
}

export interface DispatchRequest {
  readonly taskId: string;
  readonly projectId: string;
  readonly subcontractorId: string;
  readonly idempotencyKey: string;
  readonly remark?: string;
}

export interface DispatchResponse {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly subcontractorId: string;
  readonly status: DispatchStatus;
  readonly dispatchedAt: string;
}

// ---------------------------------------------------------------------------
// Repo 层（数据访问抽象，便于测试注入内存实现）
// ---------------------------------------------------------------------------
export interface DispatchRepo {
  findTaskById(taskId: string): Promise<SubcontractTaskRecord | null>;
  findDispatchByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<DispatchRecord | null>;
  markTaskDispatched(
    taskId: string,
    subcontractorId: string,
    dispatchedAt: string,
  ): Promise<void>;
  insertDispatch(record: DispatchRecord): Promise<void>;
}

/**
 * 内存实现：用于单测与本地运行。生产环境替换为基于冻结 DDL 的 PG 实现。
 */
export class InMemoryDispatchRepo implements DispatchRepo {
  private readonly tasks = new Map<string, SubcontractTaskRecord>();
  private readonly dispatches = new Map<string, DispatchRecord>();

  seedTask(task: SubcontractTaskRecord): void {
    this.tasks.set(task.taskId, task);
  }

  async findTaskById(taskId: string): Promise<SubcontractTaskRecord | null> {
    return this.tasks.get(taskId) ?? null;
  }

  async findDispatchByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<DispatchRecord | null> {
    return this.dispatches.get(idempotencyKey) ?? null;
  }

  async markTaskDispatched(
    taskId: string,
    subcontractorId: string,
    dispatchedAt: string,
  ): Promise<void> {
    const current = this.tasks.get(taskId);
    if (current === undefined) {
      throw new DispatchError(
        DispatchErrorCode.NOT_FOUND,
        `task not found: ${taskId}`,
      );
    }
    this.tasks.set(taskId, {
      ...current,
      subcontractorId,
      status: 'dispatched',
      dispatchedAt,
    });
  }

  async insertDispatch(record: DispatchRecord): Promise<void> {
    if (this.dispatches.has(record.idempotencyKey)) {
      throw new DispatchError(
        DispatchErrorCode.CONFLICT,
        `duplicate idempotencyKey: ${record.idempotencyKey}`,
      );
    }
    this.dispatches.set(record.idempotencyKey, record);
  }
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const REMARK_MAX_LENGTH = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertIdField(name: string, value: unknown): string {
  if (!isNonEmptyString(value) || !ID_PATTERN.test(value)) {
    throw new DispatchError(
      DispatchErrorCode.INVALID_ARGUMENT,
      `invalid ${name}: must match ${ID_PATTERN.source}`,
      { field: name },
    );
  }
  return value;
}

export function validateDispatchRequest(input: unknown): DispatchRequest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new DispatchError(
      DispatchErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }
  const raw = input as Record<string, unknown>;

  const taskId = assertIdField('taskId', raw['taskId']);
  const projectId = assertIdField('projectId', raw['projectId']);
  const subcontractorId = assertIdField(
    'subcontractorId',
    raw['subcontractorId'],
  );

  const idempotencyKey = raw['idempotencyKey'];
  if (
    !isNonEmptyString(idempotencyKey) ||
    !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)
  ) {
    throw new DispatchError(
      DispatchErrorCode.INVALID_ARGUMENT,
      `invalid idempotencyKey: must match ${IDEMPOTENCY_KEY_PATTERN.source}`,
      { field: 'idempotencyKey' },
    );
  }

  const remarkRaw = raw['remark'];
  let remark: string | undefined;
  if (remarkRaw !== undefined && remarkRaw !== null) {
    if (typeof remarkRaw !== 'string') {
      throw new DispatchError(
        DispatchErrorCode.INVALID_ARGUMENT,
        'remark must be a string',
        { field: 'remark' },
      );
    }
    if (remarkRaw.length > REMARK_MAX_LENGTH) {
      throw new DispatchError(
        DispatchErrorCode.INVALID_ARGUMENT,
        `remark exceeds ${REMARK_MAX_LENGTH} characters`,
        { field: 'remark' },
      );
    }
    remark = remarkRaw;
  }

  const request: DispatchRequest = {
    taskId,
    projectId,
    subcontractorId,
    idempotencyKey,
    ...(remark !== undefined ? { remark } : {}),
  };
  return request;
}

// ---------------------------------------------------------------------------
// Service 层（业务规则）
// ---------------------------------------------------------------------------
export interface DispatchServiceDeps {
  readonly repo: DispatchRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export class DispatchService {
  private readonly repo: DispatchRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: DispatchServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async dispatch(request: DispatchRequest): Promise<DispatchResponse> {
    // 幂等：同一 idempotencyKey 直接回放既有结果
    const existing = await this.repo.findDispatchByIdempotencyKey(
      request.idempotencyKey,
    );
    if (existing !== null) {
      if (
        existing.taskId !== request.taskId ||
        existing.projectId !== request.projectId ||
        existing.subcontractorId !== request.subcontractorId
      ) {
        throw new DispatchError(
          DispatchErrorCode.CONFLICT,
          'idempotencyKey reused with different payload',
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return {
        dispatchId: existing.dispatchId,
        taskId: existing.taskId,
        projectId: existing.projectId,
        subcontractorId: existing.subcontractorId,
        status: 'replayed',
        dispatchedAt: existing.dispatchedAt,
      };
    }

    const task = await this.repo.findTaskById(request.taskId);
    if (task === null) {
      throw new DispatchError(
        DispatchErrorCode.NOT_FOUND,
        `task not found: ${request.taskId}`,
        { taskId: request.taskId },
      );
    }
    if (task.projectId !== request.projectId) {
      throw new DispatchError(
        DispatchErrorCode.CONFLICT,
        'task does not belong to the given project',
        { taskId: request.taskId, projectId: request.projectId },
      );
    }
    if (task.status === 'completed') {
      throw new DispatchError(
        DispatchErrorCode.CONFLICT,
        'task already completed, cannot dispatch',
        { taskId: request.taskId },
      );
    }
    if (task.status === 'dispatched') {
      throw new DispatchError(
        DispatchErrorCode.CONFLICT,
        'task already dispatched',
        { taskId: request.taskId },
      );
    }

    const dispatchedAt = this.now().toISOString();
    const dispatchId = this.newId();

    await this.repo.markTaskDispatched(
      request.taskId,
      request.subcontractorId,
      dispatchedAt,
    );
    await this.repo.insertDispatch({
      dispatchId,
      taskId: request.taskId,
      projectId: request.projectId,
      subcontractorId: request.subcontractorId,
      idempotencyKey: request.idempotencyKey,
      remark: request.remark ?? null,
      dispatchedAt,
    });

    return {
      dispatchId,
      taskId: request.taskId,
      projectId: request.projectId,
      subcontractorId: request.subcontractorId,
      status: 'dispatched',
      dispatchedAt,
    };
  }
}

// ---------------------------------------------------------------------------
// Handler 层（入参校验 + 编排）
// ---------------------------------------------------------------------------
export interface HandlerResult {
  readonly ok: boolean;
  readonly status: number;
  readonly body: DispatchResponse | { code: DispatchErrorCode; message: string };
}

export interface DispatchHandlerDeps {
  readonly service: DispatchService;
}

export class DispatchHandler {
  private readonly service: DispatchService;

  constructor(deps: DispatchHandlerDeps) {
    this.service = deps.service;
  }

  async handle(input: unknown): Promise<HandlerResult> {
    try {
      const request = validateDispatchRequest(input);
      const response = await this.service.dispatch(request);
      return { ok: true, status: 200, body: response };
    } catch (err) {
      if (err instanceof DispatchError) {
        const status = statusForCode(err.code);
        return {
          ok: false,
          status,
          body: { code: err.code, message: err.message },
        };
      }
      return {
        ok: false,
        status: 500,
        body: {
          code: DispatchErrorCode.INTERNAL,
          message: err instanceof Error ? err.message : 'internal error',
        },
      };
    }
  }
}

function statusForCode(code: DispatchErrorCode): number {
  switch (code) {
    case DispatchErrorCode.INVALID_ARGUMENT:
      return 400;
    case DispatchErrorCode.NOT_FOUND:
      return 404;
    case DispatchErrorCode.CONFLICT:
    case DispatchErrorCode.IDEMPOTENT_REPLAY:
      return 409;
    case DispatchErrorCode.INTERNAL:
    default:
      return 500;
  }
}

/** 便捷工厂：默认内存 repo 的 handler（供本地运行/集成测试）。 */
export function createDispatchHandler(
  repo: DispatchRepo = new InMemoryDispatchRepo(),
): DispatchHandler {
  return new DispatchHandler({ service: new DispatchService({ repo }) });
}
