/**
 * Z1-anticonv: 反转换适配器（kernel 域，模块 K-OBJ）。
 *
 * 职责：把外部/历史数据形态（宽松、可能带别名、可能带未知字段）转换为
 * 上游 T-Z1-object-model 定义的强类型对象模型实体，并在转换过程中执行
 * 拒绝策略（deny.md 中列出的规则）。
 *
 * 分层：
 *  - handler: convertObject / convertRelation / convertDecision —— 入参校验 + 编排 + 错误码
 *  - service: 归一化与字段映射（normalize*）
 *  - repo: 本卡不落库，仅提供纯函数式转换，repo 由上游 object-model 负责。
 */

import { randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 错误码与错误类型                                                    */
/* ------------------------------------------------------------------ */

export const AnticonvErrorCode = {
  INVALID_INPUT: 'ANTICONV_INVALID_INPUT',
  UNKNOWN_KIND: 'ANTICONV_UNKNOWN_KIND',
  MISSING_FIELD: 'ANTICONV_MISSING_FIELD',
  FIELD_TYPE_MISMATCH: 'ANTICONV_FIELD_TYPE_MISMATCH',
  DENIED_FIELD: 'ANTICONV_DENIED_FIELD',
  DUPLICATE_ID: 'ANTICONV_DUPLICATE_ID',
  VERSION_CONFLICT: 'ANTICONV_VERSION_CONFLICT',
} as const;

export type AnticonvErrorCode =
  (typeof AnticonvErrorCode)[keyof typeof AnticonvErrorCode];

export interface AnticonvError {
  readonly code: AnticonvErrorCode;
  readonly message: string;
  readonly field?: string;
}

/** 泛型化守卫：入参类型必须泛型，避免收窄失败（TS2345）。 */
export function isAnticonvError<T>(v: T | AnticonvError): v is AnticonvError {
  if (v == null || typeof v !== 'object') return false;
  const maybe = v as { code?: unknown; message?: unknown };
  return (
    typeof maybe.code === 'string' &&
    typeof maybe.message === 'string' &&
    (Object.values(AnticonvErrorCode) as string[]).includes(maybe.code)
  );
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: AnticonvError };

function fail(
  code: AnticonvErrorCode,
  message: string,
  field?: string,
): { readonly ok: false; readonly error: AnticonvError } {
  const error: AnticonvError =
    field === undefined ? { code, message } : { code, message, field };
  return { ok: false, error };
}

/* ------------------------------------------------------------------ */
/* 上游对象模型（T-Z1-object-model）的本地镜像类型                      */
/* ------------------------------------------------------------------ */

export type ObjectKind = 'object' | 'version' | 'relation' | 'decision' | 'ledger';

export interface ObjectEntity {
  readonly id: string;
  readonly kind: ObjectKind;
  readonly name: string;
  readonly version: number;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly createdAt: string;
}

export interface RelationEntity {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly type: string;
  readonly createdAt: string;
}

export interface DecisionEntity {
  readonly id: string;
  readonly subjectId: string;
  readonly outcome: 'approve' | 'reject' | 'defer';
  readonly reason: string;
  readonly createdAt: string;
}

/* ------------------------------------------------------------------ */
/* 输入类型（宽松形态）                                                */
/* ------------------------------------------------------------------ */

export interface RawObjectInput {
  readonly id?: unknown;
  readonly kind?: unknown;
  readonly name?: unknown;
  readonly version?: unknown;
  readonly attributes?: unknown;
  readonly createdAt?: unknown;
  readonly [extra: string]: unknown;
}

export interface RawRelationInput {
  readonly id?: unknown;
  readonly fromId?: unknown;
  readonly toId?: unknown;
  readonly type?: unknown;
  readonly createdAt?: unknown;
  readonly [extra: string]: unknown;
}

export interface RawDecisionInput {
  readonly id?: unknown;
  readonly subjectId?: unknown;
  readonly outcome?: unknown;
  readonly reason?: unknown;
  readonly createdAt?: unknown;
  readonly [extra: string]: unknown;
}

/* ------------------------------------------------------------------ */
/* 拒绝策略（与 deny.md 一一对应）                                     */
/* ------------------------------------------------------------------ */

/** 一律拒绝的字段名（大小写不敏感）。 */
export const DENIED_FIELDS: readonly string[] = [
  '__proto__',
  'prototype',
  'constructor',
  'password',
  'secret',
  'token',
  'apiKey',
  'privateKey',
];

const DENIED_FIELD_SET: ReadonlySet<string> = new Set(
  DENIED_FIELDS.map((f) => f.toLowerCase()),
);

export function isDeniedField(name: string): boolean {
  return DENIED_FIELD_SET.has(name.toLowerCase());
}

/** 允许的对象 kind 白名单。 */
export const ALLOWED_KINDS: readonly ObjectKind[] = [
  'object',
  'version',
  'relation',
  'decision',
  'ledger',
];

const ALLOWED_KIND_SET: ReadonlySet<string> = new Set(ALLOWED_KINDS);

/** 允许的 decision outcome 白名单。 */
export const ALLOWED_OUTCOMES: readonly DecisionEntity['outcome'][] = [
  'approve',
  'reject',
  'defer',
];

const ALLOWED_OUTCOME_SET: ReadonlySet<string> = new Set(ALLOWED_OUTCOMES);

/* ------------------------------------------------------------------ */
/* 依赖注入（便于测试与幂等）                                          */
/* ------------------------------------------------------------------ */

export interface AnticonvDeps {
  /** 生成新 id；默认 randomUUID。两边都是函数，禁止写成三元返回 string。 */
  readonly newId?: () => string;
  /** 当前时间 ISO 字符串；默认 new Date().toISOString()。 */
  readonly now?: () => string;
  /** 已存在的 id 集合，用于重复提交检测（幂等）。 */
  readonly existingIds?: ReadonlySet<string>;
}

function resolveNewId(deps: AnticonvDeps): () => string {
  return deps.newId ?? randomUUID;
}

function resolveNow(deps: AnticonvDeps): () => string {
  return deps.now ?? (() => new Date().toISOString());
}

/* ------------------------------------------------------------------ */
/* 运行时校验工具                                                      */
/* ------------------------------------------------------------------ */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isIsoDateString(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) return false;
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function isScalar(v: unknown): v is string | number | boolean {
  return (
    typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'boolean'
  );
}

/** 扫描输入对象的键，命中拒绝字段即返回该字段名。 */
function findDeniedField(input: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(input)) {
    if (isDeniedField(key)) return key;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* service: 归一化                                                      */
/* ------------------------------------------------------------------ */

function normalizeAttributes(
  raw: unknown,
): { ok: true; data: Record<string, string | number | boolean> } | { ok: false; error: AnticonvError } {
  if (raw === undefined) return { ok: true, data: {} };
  if (!isPlainObject(raw)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'attributes must be a plain object',
      'attributes',
    );
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isDeniedField(key)) {
      return fail(
        AnticonvErrorCode.DENIED_FIELD,
        `attribute "${key}" is denied by policy`,
        `attributes.${key}`,
      );
    }
    if (!isScalar(value)) {
      return fail(
        AnticonvErrorCode.FIELD_TYPE_MISMATCH,
        `attribute "${key}" must be string|number|boolean`,
        `attributes.${key}`,
      );
    }
    out[key] = value;
  }
  return { ok: true, data: out };
}

/* ------------------------------------------------------------------ */
/* handler: 对象转换                                                    */
/* ------------------------------------------------------------------ */

export async function convertObject(
  input: RawObjectInput,
  deps: AnticonvDeps = {},
): Promise<HandlerResult<ObjectEntity>> {
  if (input == null || typeof input !== 'object') {
    return fail(AnticonvErrorCode.INVALID_INPUT, 'input must be an object');
  }

  const denied = findDeniedField(input);
  if (denied !== undefined) {
    return fail(
      AnticonvErrorCode.DENIED_FIELD,
      `field "${denied}" is denied by policy`,
      denied,
    );
  }

  const kindRaw = input.kind;
  if (kindRaw === undefined) {
    return fail(AnticonvErrorCode.MISSING_FIELD, 'kind is required', 'kind');
  }
  if (!isNonEmptyString(kindRaw) || !ALLOWED_KIND_SET.has(kindRaw)) {
    return fail(
      AnticonvErrorCode.UNKNOWN_KIND,
      `kind must be one of ${ALLOWED_KINDS.join(', ')}`,
      'kind',
    );
  }
  const kind = kindRaw as ObjectKind;

  if (!isNonEmptyString(input.name)) {
    return fail(
      AnticonvErrorCode.MISSING_FIELD,
      'name is required and must be a non-empty string',
      'name',
    );
  }
  const name = input.name;

  const versionRaw = input.version === undefined ? 1 : input.version;
  if (!isPositiveInt(versionRaw)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'version must be a positive integer',
      'version',
    );
  }
  const version = versionRaw;

  const attrs = normalizeAttributes(input.attributes);
  if (attrs.ok === false) {
    return attrs;
  }

  const createdAtRaw = input.createdAt;
  if (createdAtRaw !== undefined && !isIsoDateString(createdAtRaw)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'createdAt must be an ISO date string',
      'createdAt',
    );
  }

  const newId = resolveNewId(deps);
  const now = resolveNow(deps);

  let id: string;
  if (input.id === undefined) {
    id = newId();
  } else if (!isNonEmptyString(input.id)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'id must be a non-empty string',
      'id',
    );
  } else {
    id = input.id;
  }

  if (deps.existingIds !== undefined && deps.existingIds.has(id)) {
    return fail(
      AnticonvErrorCode.DUPLICATE_ID,
      `object id "${id}" already exists`,
      'id',
    );
  }

  const createdAt = createdAtRaw === undefined ? now() : createdAtRaw;

  const entity: ObjectEntity = {
    id,
    kind,
    name,
    version,
    attributes: attrs.data,
    createdAt,
  };
  return { ok: true, data: entity };
}

/* ------------------------------------------------------------------ */
/* handler: 关系转换                                                    */
/* ------------------------------------------------------------------ */

export async function convertRelation(
  input: RawRelationInput,
  deps: AnticonvDeps = {},
): Promise<HandlerResult<RelationEntity>> {
  if (input == null || typeof input !== 'object') {
    return fail(AnticonvErrorCode.INVALID_INPUT, 'input must be an object');
  }

  const denied = findDeniedField(input);
  if (denied !== undefined) {
    return fail(
      AnticonvErrorCode.DENIED_FIELD,
      `field "${denied}" is denied by policy`,
      denied,
    );
  }

  if (!isNonEmptyString(input.fromId)) {
    return fail(
      AnticonvErrorCode.MISSING_FIELD,
      'fromId is required',
      'fromId',
    );
  }
  if (!isNonEmptyString(input.toId)) {
    return fail(AnticonvErrorCode.MISSING_FIELD, 'toId is required', 'toId');
  }
  if (!isNonEmptyString(input.type)) {
    return fail(AnticonvErrorCode.MISSING_FIELD, 'type is required', 'type');
  }
  if (input.fromId === input.toId) {
    return fail(
      AnticonvErrorCode.INVALID_INPUT,
      'self relation is not allowed',
      'toId',
    );
  }

  const createdAtRaw = input.createdAt;
  if (createdAtRaw !== undefined && !isIsoDateString(createdAtRaw)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'createdAt must be an ISO date string',
      'createdAt',
    );
  }

  const newId = resolveNewId(deps);
  const now = resolveNow(deps);

  let id: string;
  if (input.id === undefined) {
    id = newId();
  } else if (!isNonEmptyString(input.id)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'id must be a non-empty string',
      'id',
    );
  } else {
    id = input.id;
  }

  if (deps.existingIds !== undefined && deps.existingIds.has(id)) {
    return fail(
      AnticonvErrorCode.DUPLICATE_ID,
      `relation id "${id}" already exists`,
      'id',
    );
  }

  const entity: RelationEntity = {
    id,
    fromId: input.fromId,
    toId: input.toId,
    type: input.type,
    createdAt: createdAtRaw === undefined ? now() : createdAtRaw,
  };
  return { ok: true, data: entity };
}

/* ------------------------------------------------------------------ */
/* handler: 决定转换                                                    */
/* ------------------------------------------------------------------ */

export async function convertDecision(
  input: RawDecisionInput,
  deps: AnticonvDeps = {},
): Promise<HandlerResult<DecisionEntity>> {
  if (input == null || typeof input !== 'object') {
    return fail(AnticonvErrorCode.INVALID_INPUT, 'input must be an object');
  }

  const denied = findDeniedField(input);
  if (denied !== undefined) {
    return fail(
      AnticonvErrorCode.DENIED_FIELD,
      `field "${denied}" is denied by policy`,
      denied,
    );
  }

  if (!isNonEmptyString(input.subjectId)) {
    return fail(
      AnticonvErrorCode.MISSING_FIELD,
      'subjectId is required',
      'subjectId',
    );
  }

  const outcomeRaw = input.outcome;
  if (outcomeRaw === undefined) {
    return fail(
      AnticonvErrorCode.MISSING_FIELD,
      'outcome is required',
      'outcome',
    );
  }
  if (!isNonEmptyString(outcomeRaw) || !ALLOWED_OUTCOME_SET.has(outcomeRaw)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      `outcome must be one of ${ALLOWED_OUTCOMES.join(', ')}`,
      'outcome',
    );
  }
  const outcome = outcomeRaw as DecisionEntity['outcome'];

  const reasonRaw = input.reason === undefined ? '' : input.reason;
  if (typeof reasonRaw !== 'string') {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'reason must be a string',
      'reason',
    );
  }

  const createdAtRaw = input.createdAt;
  if (createdAtRaw !== undefined && !isIsoDateString(createdAtRaw)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'createdAt must be an ISO date string',
      'createdAt',
    );
  }

  const newId = resolveNewId(deps);
  const now = resolveNow(deps);

  let id: string;
  if (input.id === undefined) {
    id = newId();
  } else if (!isNonEmptyString(input.id)) {
    return fail(
      AnticonvErrorCode.FIELD_TYPE_MISMATCH,
      'id must be a non-empty string',
      'id',
    );
  } else {
    id = input.id;
  }

  if (deps.existingIds !== undefined && deps.existingIds.has(id)) {
    return fail(
      AnticonvErrorCode.DUPLICATE_ID,
      `decision id "${id}" already exists`,
      'id',
    );
  }

  const entity: DecisionEntity = {
    id,
    subjectId: input.subjectId,
    outcome,
    reason: reasonRaw,
    createdAt: createdAtRaw === undefined ? now() : createdAtRaw,
  };
  return { ok: true, data: entity };
}

/* ------------------------------------------------------------------ */
/* 批量转换（编排）                                                    */
/* ------------------------------------------------------------------ */
export interface BatchConvertResult {
  readonly objects: readonly ObjectEntity[];
  readonly relations: readonly RelationEntity[];
  readonly decisions: readonly DecisionEntity[];
  readonly errors: readonly AnticonvError[];
}

export interface BatchConvertInput {
  readonly objects?: readonly RawObjectInput[];
  readonly relations?: readonly RawRelationInput[];
  readonly decisions?: readonly RawDecisionInput[];
}

export async function convertBatch(
  input: BatchConvertInput,
  deps: AnticonvDeps = {},
): Promise<HandlerResult<BatchConvertResult>> {
  if (input == null || typeof input !== 'object') {
    return fail(AnticonvErrorCode.INVALID_INPUT, 'input must be an object');
  }

  const objects: ObjectEntity[] = [];
  const relations: RelationEntity[] = [];
  const decisions: DecisionEntity[] = [];
  const errors: AnticonvError[] = [];

  const seen: Set<string> = new Set(deps.existingIds ?? []);
  const scopedDeps: AnticonvDeps = {
    newId: resolveNewId(deps),
    now: resolveNow(deps),
    existingIds: seen,
  };

  for (const raw of input.objects ?? []) {
    const r = await convertObject(raw, scopedDeps);
    if (r.ok) {
      objects.push(r.data);
      seen.add(r.data.id);
    } else {
      errors.push(r.error);
    }
  }

  for (const raw of input.relations ?? []) {
    const r = await convertRelation(raw, scopedDeps);
    if (r.ok) {
      relations.push(r.data);
      seen.add(r.data.id);
    } else {
      errors.push(r.error);
    }
  }

  for (const raw of input.decisions ?? []) {
    const r = await convertDecision(raw, scopedDeps);
    if (r.ok) {
      decisions.push(r.data);
      seen.add(r.data.id);
    } else {
      errors.push(r.error);
    }
  }

  return { ok: true, data: { objects, relations, decisions, errors } };
}
