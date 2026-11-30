/**
 * Z1-state-machine — 模块 K-OBJ / 域 kernel
 *
 * 通用有限状态机内核：用于对象生命周期、版本状态、决定状态等状态流转。
 * 与 T-Z1-object-model 的五类实体（对象/版本/关系/决定/账本）配合使用。
 *
 * 设计要点：
 *  - 纯函数式内核，无外部依赖，便于在 handler/service/repo 各层复用。
 *  - 状态与事件均为字符串字面量，通过泛型约束保证类型安全。
 *  - 所有非法输入抛出带错误码的 StateMachineError。
 */

export type StateMachineErrorCode =
  | 'INVALID_MACHINE'
  | 'INVALID_STATE'
  | 'INVALID_EVENT'
  | 'NO_TRANSITION'
  | 'GUARD_REJECTED';

export class StateMachineError extends Error {
  readonly code: StateMachineErrorCode;

  constructor(code: StateMachineErrorCode, message: string) {
    super(message);
    this.name = 'StateMachineError';
    this.code = code;
  }
}

export interface Transition<S extends string, E extends string> {
  readonly from: S;
  readonly event: E;
  readonly to: S;
  /** 可选守卫：返回 false 表示拒绝该次流转。 */
  readonly guard?: (context: Readonly<Record<string, unknown>>) => boolean;
}

export interface MachineDefinition<S extends string, E extends string> {
  readonly name: string;
  readonly initial: S;
  readonly states: readonly S[];
  readonly transitions: readonly Transition<S, E>[];
}

export interface TransitionResult<S extends string> {
  readonly from: S;
  readonly to: S;
  readonly changed: boolean;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * 校验状态机定义的结构合法性。
 * 抛出 StateMachineError('INVALID_MACHINE') 表示定义非法。
 */
export function validateMachine<S extends string, E extends string>(
  def: MachineDefinition<S, E>,
): void {
  if (def == null || typeof def !== 'object') {
    throw new StateMachineError('INVALID_MACHINE', 'machine definition is required');
  }
  if (!isNonEmptyString(def.name)) {
    throw new StateMachineError('INVALID_MACHINE', 'machine name must be a non-empty string');
  }
  if (!Array.isArray(def.states) || def.states.length === 0) {
    throw new StateMachineError('INVALID_MACHINE', 'machine states must be a non-empty array');
  }
  const stateSet = new Set<string>();
  for (const s of def.states) {
    if (!isNonEmptyString(s)) {
      throw new StateMachineError('INVALID_MACHINE', 'each state must be a non-empty string');
    }
    if (stateSet.has(s)) {
      throw new StateMachineError('INVALID_MACHINE', `duplicate state: ${s}`);
    }
    stateSet.add(s);
  }
  if (!isNonEmptyString(def.initial) || !stateSet.has(def.initial)) {
    throw new StateMachineError('INVALID_MACHINE', 'initial state must be one of the declared states');
  }
  if (!Array.isArray(def.transitions)) {
    throw new StateMachineError('INVALID_MACHINE', 'machine transitions must be an array');
  }
  const seen = new Set<string>();
  for (const t of def.transitions) {
    if (t == null || typeof t !== 'object') {
      throw new StateMachineError('INVALID_MACHINE', 'transition must be an object');
    }
    if (!stateSet.has(t.from)) {
      throw new StateMachineError('INVALID_MACHINE', `transition from unknown state: ${String(t.from)}`);
    }
    if (!stateSet.has(t.to)) {
      throw new StateMachineError('INVALID_MACHINE', `transition to unknown state: ${String(t.to)}`);
    }
    if (!isNonEmptyString(t.event)) {
      throw new StateMachineError('INVALID_MACHINE', 'transition event must be a non-empty string');
    }
    const key = `${t.from}\u0000${t.event}`;
    if (seen.has(key)) {
      throw new StateMachineError(
        'INVALID_MACHINE',
        `duplicate transition for state=${t.from} event=${t.event}`,
      );
    }
    seen.add(key);
  }
}

/**
 * 状态机实例：持有当前状态，提供 can / send / reset 操作。
 */
export class StateMachine<S extends string, E extends string> {
  private readonly def: MachineDefinition<S, E>;
  private readonly index: Map<string, Transition<S, E>>;
  private current: S;

  constructor(def: MachineDefinition<S, E>) {
    validateMachine(def);
    this.def = def;
    this.current = def.initial;
    this.index = new Map<string, Transition<S, E>>();
    for (const t of def.transitions) {
      this.index.set(`${t.from}\u0000${t.event}`, t);
    }
  }

  get name(): string {
    return this.def.name;
  }

  get state(): S {
    return this.current;
  }

  get states(): readonly S[] {
    return this.def.states;
  }

  /** 判断当前状态下某事件是否可触发（不执行守卫）。 */
  can(event: E): boolean {
    if (!isNonEmptyString(event)) {
      return false;
    }
    return this.index.has(`${this.current}\u0000${event}`);
  }

  /**
   * 触发事件。
   *  - 事件非法 -> INVALID_EVENT
   *  - 当前状态无该事件 -> NO_TRANSITION
   *  - 守卫拒绝 -> GUARD_REJECTED
   */
  send(event: E, context: Readonly<Record<string, unknown>> = {}): TransitionResult<S> {
    if (!isNonEmptyString(event)) {
      throw new StateMachineError('INVALID_EVENT', 'event must be a non-empty string');
    }
    const transition = this.index.get(`${this.current}\u0000${event}`);
    if (transition === undefined) {
      throw new StateMachineError(
        'NO_TRANSITION',
        `no transition for state=${this.current} event=${event}`,
      );
    }
    if (transition.guard !== undefined && !transition.guard(context)) {
      throw new StateMachineError(
        'GUARD_REJECTED',
        `guard rejected transition state=${this.current} event=${event}`,
      );
    }
    const from = this.current;
    this.current = transition.to;
    return { from, to: transition.to, changed: from !== transition.to };
  }

  /** 重置到初始状态。 */
  reset(): S {
    this.current = this.def.initial;
    return this.current;
  }
}

/** 便捷工厂。 */
export function createMachine<S extends string, E extends string>(
  def: MachineDefinition<S, E>,
): StateMachine<S, E> {
  return new StateMachine(def);
}

/**
 * 对象生命周期状态机（与 T-Z1-object-model 的对象实体对齐）。
 * draft -> active -> archived，active 可被 suspend 后恢复。
 */
export type ObjectState = 'draft' | 'active' | 'suspended' | 'archived';
export type ObjectEvent = 'activate' | 'suspend' | 'resume' | 'archive';

export const OBJECT_LIFECYCLE: MachineDefinition<ObjectState, ObjectEvent> = {
  name: 'object-lifecycle',
  initial: 'draft',
  states: ['draft', 'active', 'suspended', 'archived'],
  transitions: [
    { from: 'draft', event: 'activate', to: 'active' },
    { from: 'active', event: 'suspend', to: 'suspended' },
    { from: 'suspended', event: 'resume', to: 'active' },
    { from: 'active', event: 'archive', to: 'archived' },
    { from: 'suspended', event: 'archive', to: 'archived' },
  ],
};

/**
 * 版本状态机（与 T-Z1-object-model 的版本实体对齐）。
 * pending -> published -> superseded；pending 可被 rejected。
 */
export type VersionState = 'pending' | 'published' | 'superseded' | 'rejected';
export type VersionEvent = 'publish' | 'supersede' | 'reject';

export const VERSION_LIFECYCLE: MachineDefinition<VersionState, VersionEvent> = {
  name: 'version-lifecycle',
  initial: 'pending',
  states: ['pending', 'published', 'superseded', 'rejected'],
  transitions: [
    { from: 'pending', event: 'publish', to: 'published' },
    { from: 'pending', event: 'reject', to: 'rejected' },
    { from: 'published', event: 'supersede', to: 'superseded' },
  ],
};

/**
 * 决定状态机（与 T-Z1-object-model 的决定实体对齐）。
 * proposed -> accepted | rejected；accepted 可被 revoke。
 */
export type DecisionState = 'proposed' | 'accepted' | 'rejected' | 'revoked';
export type DecisionEvent = 'accept' | 'reject' | 'revoke';

export const DECISION_LIFECYCLE: MachineDefinition<DecisionState, DecisionEvent> = {
  name: 'decision-lifecycle',
  initial: 'proposed',
  states: ['proposed', 'accepted', 'rejected', 'revoked'],
  transitions: [
    { from: 'proposed', event: 'accept', to: 'accepted' },
    { from: 'proposed', event: 'reject', to: 'rejected' },
    { from: 'accepted', event: 'revoke', to: 'revoked' },
  ],
};
