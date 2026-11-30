/**
 * Z2-task-domain — 模块 A-TASK / 域 agent 的任务领域模型。
 *
 * 本文件定义任务（Task）领域实体、状态机、输入校验与错误码，
 * 并复用上游 T-Z1-action-api 的接口契约（cloud/kernel/action/contracts.ts）。
 *
 * 设计要点：
 * - 纯领域层：不依赖数据库/网络，便于单测与复用。
 * - 所有外部输入经 parseTaskInput / parseTaskTransition 校验，失败抛 TaskDomainError。
 * - 幂等：以 idempotencyKey 去重，重复提交返回既有任务而非新建。
 */

import type { ActionContract, ActionReceipt } from "../../kernel/action/contracts.js";

/** 任务状态机取值。 */
export const TASK_STATUSES = ["pending", "running", "succeeded", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** 任务优先级。 */
export const TASK_PRIORITIES = ["low", "normal", "high", "critical"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/** 领域错误码。 */
export const TaskErrorCode = {
  INVALID_INPUT: "TASK_INVALID_INPUT",
  INVALID_TRANSITION: "TASK_INVALID_TRANSITION",
  NOT_FOUND: "TASK_NOT_FOUND",
  DUPLICATE_IDEMPOTENCY_KEY: "TASK_DUPLICATE_IDEMPOTENCY_KEY",
  CONTRACT_MISMATCH: "TASK_CONTRACT_MISMATCH",
} as const;
export type TaskErrorCode = (typeof TaskErrorCode)[keyof typeof TaskErrorCode];

/** 领域异常，携带稳定错误码。 */
export class TaskDomainError extends Error {
  public readonly code: TaskErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: TaskErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "TaskDomainError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** 任务实体。 */
export interface Task {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly priority: TaskPriority;
  readonly status: TaskStatus;
  readonly agentId: string;
  readonly actionName: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly receipt?: ActionReceipt;
}

/** 创建任务的输入（未校验）。 */
export interface TaskInput {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly priority?: unknown;
  readonly agentId?: unknown;
  readonly actionName?: unknown;
  readonly idempotencyKey?: unknown;
}

/** 校验后的创建任务输入。 */
export interface ValidatedTaskInput {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly priority: TaskPriority;
  readonly agentId: string;
  readonly actionName: string;
  readonly idempotencyKey: string;
}

/** 状态迁移输入（未校验）。 */
export interface TaskTransitionInput {
  readonly taskId?: unknown;
  readonly to?: unknown;
  readonly receipt?: unknown;
}

/** 校验后的状态迁移输入。 */
export interface ValidatedTaskTransition {
  readonly taskId: string;
  readonly to: TaskStatus;
  readonly receipt?: ActionReceipt;
}

/** 合法状态迁移表。 */
const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ["running", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: ["running", "cancelled"],
  cancelled: [],
};

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 4000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function assertId(value: unknown, field: string): string {
  if (!isNonEmptyString(value) || !ID_PATTERN.test(value)) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, `${field} 非法：需匹配 ${ID_PATTERN.source}`, {
      field,
      value,
    });
  }
  return value;
}

function assertBoundedString(value: unknown, field: string, max: number, required: boolean): string {
  if (value === undefined || value === null) {
    if (required) {
      throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, `${field} 必填`, { field });
    }
    return "";
  }
  if (typeof value !== "string") {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, `${field} 必须为字符串`, { field });
  }
  const trimmed = value.trim();
  if (required && trimmed.length === 0) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, `${field} 不能为空`, { field });
  }
  if (trimmed.length > max) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, `${field} 超长（>${max}）`, { field, length: trimmed.length });
  }
  return trimmed;
}

function assertPriority(value: unknown): TaskPriority {
  if (value === undefined || value === null) {
    return "normal";
  }
  if (typeof value !== "string" || !(TASK_PRIORITIES as readonly string[]).includes(value)) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, `priority 非法：${String(value)}`, {
      allowed: TASK_PRIORITIES,
    });
  }
  return value as TaskPriority;
}

function assertStatus(value: unknown): TaskStatus {
  if (typeof value !== "string" || !(TASK_STATUSES as readonly string[]).includes(value)) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, `status 非法：${String(value)}`, {
      allowed: TASK_STATUSES,
    });
  }
  return value as TaskStatus;
}

function isReceipt(value: unknown): value is ActionReceipt {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r["actionName"] === "string" &&
    typeof r["status"] === "string" &&
    typeof r["ledgerNo"] === "string" &&
    typeof r["issuedAt"] === "string"
  );
}

/** 校验创建任务输入。 */
export function parseTaskInput(input: TaskInput): ValidatedTaskInput {
  if (typeof input !== "object" || input === null) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, "输入必须为对象");
  }
  return {
    id: assertId(input.id, "id"),
    title: assertBoundedString(input.title, "title", MAX_TITLE, true),
    description: assertBoundedString(input.description, "description", MAX_DESCRIPTION, false),
    priority: assertPriority(input.priority),
    agentId: assertId(input.agentId, "agentId"),
    actionName: assertId(input.actionName, "actionName"),
    idempotencyKey: assertId(input.idempotencyKey, "idempotencyKey"),
  };
}

/** 校验状态迁移输入。 */
export function parseTaskTransition(input: TaskTransitionInput): ValidatedTaskTransition {
  if (typeof input !== "object" || input === null) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, "输入必须为对象");
  }
  const taskId = assertId(input.taskId, "taskId");
  const to = assertStatus(input.to);
  if (input.receipt === undefined || input.receipt === null) {
    return { taskId, to };
  }
  if (!isReceipt(input.receipt)) {
    throw new TaskDomainError(TaskErrorCode.INVALID_INPUT, "receipt 结构非法", { field: "receipt" });
  }
  return { taskId, to, receipt: input.receipt };
}

/** 判断状态迁移是否合法。 */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** 校验动作契约与任务是否匹配（复用上游 T-Z1 契约）。 */
export function assertContractMatches(task: Task, contract: ActionContract): void {
  if (contract.action !== task.actionName) {
    throw new TaskDomainError(
      TaskErrorCode.CONTRACT_MISMATCH,
      `契约动作名不匹配：期望 ${task.actionName}，实际 ${contract.action}`,
      { expected: task.actionName, actual: contract.action },
    );
  }
}

/** 由校验后的输入构造新任务（初始状态 pending）。 */
export function createTask(input: ValidatedTaskInput, now: Date = new Date()): Task {
  const iso = now.toISOString();
  return {
    id: input.id,
    title: input.title,
    description: input.description,
    priority: input.priority,
    status: "pending",
    agentId: input.agentId,
    actionName: input.actionName,
    idempotencyKey: input.idempotencyKey,
    createdAt: iso,
    updatedAt: iso,
  };
}

/** 应用状态迁移，返回新任务（不可变）。 */
export function applyTransition(
  task: Task,
  transition: ValidatedTaskTransition,
  now: Date = new Date(),
): Task {
  if (task.id !== transition.taskId) {
    throw new TaskDomainError(TaskErrorCode.NOT_FOUND, `任务不存在：${transition.taskId}`, {
      taskId: transition.taskId,
    });
  }
  if (!canTransition(task.status, transition.to)) {
    throw new TaskDomainError(
      TaskErrorCode.INVALID_TRANSITION,
      `非法状态迁移：${task.status} -> ${transition.to}`,
      { from: task.status, to: transition.to },
    );
  }
  const next: Task = {
    ...task,
    status: transition.to,
    updatedAt: now.toISOString(),
    ...(transition.receipt !== undefined ? { receipt: transition.receipt } : {}),
  };
  return next;
}

/** 内存任务仓储（幂等去重）。 */
export class InMemoryTaskRepository {
  private readonly byId = new Map<string, Task>();
  private readonly byIdempotencyKey = new Map<string, string>();

  /** 幂等创建：相同 idempotencyKey 返回既有任务。 */
  save(input: ValidatedTaskInput, now: Date = new Date()): { task: Task; created: boolean } {
    const existingId = this.byIdempotencyKey.get(input.idempotencyKey);
    if (existingId !== undefined) {
      const existing = this.byId.get(existingId);
      if (existing !== undefined) {
        return { task: existing, created: false };
      }
    }
    if (this.byId.has(input.id)) {
      throw new TaskDomainError(TaskErrorCode.DUPLICATE_IDEMPOTENCY_KEY, `任务 id 已存在：${input.id}`, {
        id: input.id,
      });
    }
    const task = createTask(input, now);
    this.byId.set(task.id, task);
    this.byIdempotencyKey.set(task.idempotencyKey, task.id);
    return { task, created: true };
  }

  get(id: string): Task | undefined {
    return this.byId.get(id);
  }

  update(task: Task): Task {
    if (!this.byId.has(task.id)) {
      throw new TaskDomainError(TaskErrorCode.NOT_FOUND, `任务不存在：${task.id}`, { taskId: task.id });
    }
    this.byId.set(task.id, task);
    return task;
  }

  list(): readonly Task[] {
    return [...this.byId.values()];
  }
}
