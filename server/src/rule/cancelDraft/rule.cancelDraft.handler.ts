/**
 * rule.cancelDraft —— 取消规则草稿（u21 native rule lifecycle command）。
 *
 * 分层（同一文件内划分清晰）：
 *  - handler：入参校验 + 编排 + 错误码映射
 *  - service：业务规则（状态机 / CAS / 摘要校验 / 幂等）
 *  - repo：内存实现的数据访问（规则修订、规则控制、回执）
 *
 * 契约字段严格遵循 cloud/contracts/schemas/rule.cancelDraft.request.schema.json
 * 与 rule.cancelDraft.response.schema.json（只读，未做任何修改）。
 */
import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u21-native-rule-lifecycle.2' as const;
export const COMMAND_CODE = 'rule.cancelDraft' as const;
export const RESULT_KIND = 'native_cancelDraft_completed' as const;

export type RuleRevisionStatus = 'draft' | 'published' | 'retired' | 'cancelled';
export type RuleControlStatus = 'draft' | 'active' | 'inactive';

/** 所有对外错误码（handler 层唯一出口）。 */
export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RULE_REVISION_NOT_FOUND'
  | 'RULE_CONTROL_NOT_FOUND'
  | 'RULE_CONTROL_MISMATCH'
  | 'RULE_VERSION_CONFLICT'
  | 'RULE_STATE_INVALID'
  | 'DIGEST_MISMATCH'
  | 'VERSION_OVERFLOW';

export type AffectedObjectType =
  | 'business_rule_revision'
  | 'rule_revision_control'
  | 'approval_instance'
  | 'approval_step'
  | 'rule_approval_binding'
  | 'business_rule_binding';

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: { kind: 'cas'; committedVersion: string };
}

export interface CancelDraftReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  completedAt: string;
  resultKind: typeof RESULT_KIND;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CancelDraftResponse {
  status: 'completed';
  receipt: CancelDraftReceipt;
  result: {
    ruleRevision: { id: string; rowVersion: string; status: 'cancelled' };
    ruleControl: { id: string; rowVersion: string };
  };
}

export interface CancelDraftErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    field?: string;
  };
}

export type CancelDraftOutcome =
  | { ok: true; status: 200; body: CancelDraftResponse }
  | { ok: false; status: 400 | 404 | 409; body: CancelDraftErrorBody };

/* ------------------------------------------------------------------ */
/* 数据模型（repo 层使用的行记录）                                      */
/* ------------------------------------------------------------------ */

export interface RuleRevisionRecord {
  id: string;
  rowVersion: string;
  status: RuleRevisionStatus;
  contentDigest: string;
  scopeDigest: string;
  controlId: string;
}

export interface RuleControlRecord {
  id: string;
  rowVersion: string;
  status: RuleControlStatus;
}

export interface CancelDraftSeed {
  revisions?: RuleRevisionRecord[];
  controls?: RuleControlRecord[];
}

export interface CancelDraftDeps {
  /** 返回 `YYYY-MM-DDTHH:mm:ss.ffffffZ` 的时钟（可注入便于测试）。 */
  now?: () => string;
  /** 回执 ID 生成器（可注入便于测试）。 */
  newId?: () => string;
}

export type CancelDraftHandler = (raw: unknown) => CancelDraftOutcome;

/* ------------------------------------------------------------------ */
/* 校验常量与工具                                                      */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const POSITIVE_BIGINT_RE = /^[1-9]\d{0,18}$/;
const MAX_BIGINT = 9223372036854775807n;
const MAX_IDEMPOTENCY_KEY_LEN = 128;
const MAX_TEXT_LEN = 2000;

interface CasRef {
  id: string;
  expectedVersion: string;
}

interface ParsedRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    ruleRevision: CasRef;
    ruleControl: CasRef;
    contentDigest: string;
    scopeDigest: string;
    resolutionReason: string;
  };
}

interface ValidationOk {
  readonly ok: true;
  readonly value: ParsedRequest;
}

interface ValidationFailure {
  readonly ok: false;
  readonly field: string;
  readonly message: string;
}

function invalid(field: string, message: string): ValidationFailure {
  return { ok: false, field, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) return false;
  // Date.UTC 对 year 0-99 会做 1900 偏移，这里用 setUTCFullYear 规避。
  const probe = new Date(Date.UTC(2000, month, 0));
  probe.setUTCFullYear(year);
  return day <= probe.getUTCDate();
}

function isBoundedText(value: string, maxLength: number): boolean {
  return value.length <= maxLength && value.trim().length >= 1;
}

function isPositiveBigintString(value: string): boolean {
  if (!POSITIVE_BIGINT_RE.test(value)) return false;
  return BigInt(value) <= MAX_BIGINT;
}

function parseCasRef(value: unknown, path: string): { ok: true; value: CasRef } | ValidationFailure {
  if (!isPlainObject(value)) return invalid(path, `${path} must be an object`);
  for (const key of Object.keys(value)) {
    if (key !== 'id' && key !== 'expectedVersion') {
      return invalid(`${path}.${key}`, `unexpected property "${key}" in ${path}`);
    }
  }
  if (typeof value.id !== 'string' || !UUID_RE.test(value.id)) {
    return invalid(`${path}.id`, `${path}.id must be a uuid`);
  }
  if (typeof value.expectedVersion !== 'string' || !isPositiveBigintString(value.expectedVersion)) {
    return invalid(
      `${path}.expectedVersion`,
      `${path}.expectedVersion must be a positive BIGINT decimal string`,
    );
  }
  return { ok: true, value: { id: value.id, expectedVersion: value.expectedVersion } };
}

function validateRequest(raw: unknown): ValidationOk | ValidationFailure {
  if (!isPlainObject(raw)) return invalid('$', 'request body must be a JSON object');

  const topLevelKeys = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
  for (const key of Object.keys(raw)) {
    if (!topLevelKeys.includes(key)) return invalid(key, `unexpected property "${key}"`);
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return invalid('schemaVersion', `schemaVersion must be "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = raw.idempotencyKey;
  if (
    typeof idempotencyKey !== 'string' ||
    idempotencyKey.length < 1 ||
    idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LEN ||
    idempotencyKey.trim().length === 0
  ) {
    return invalid(
      'idempotencyKey',
      `idempotencyKey must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LEN} characters`,
    );
  }

  const businessDate = raw.businessDate;
  if (typeof businessDate !== 'string' || !isCalendarDate(businessDate)) {
    return invalid('businessDate', 'businessDate must be a calendar date formatted YYYY-MM-DD');
  }

  const reason = raw.reason;
  if (typeof reason !== 'string' || !isBoundedText(reason, MAX_TEXT_LEN)) {
    return invalid('reason', `reason must be a non-empty string of at most ${MAX_TEXT_LEN} characters`);
  }

  const payloadRaw = raw.payload;
  if (!isPlainObject(payloadRaw)) return invalid('payload', 'payload must be an object');
  const payloadKeys = ['ruleRevision', 'ruleControl', 'contentDigest', 'scopeDigest', 'resolutionReason'];
  for (const key of Object.keys(payloadRaw)) {
    if (!payloadKeys.includes(key)) return invalid(`payload.${key}`, `unexpected property "${key}" in payload`);
  }

  const ruleRevision = parseCasRef(payloadRaw.ruleRevision, 'payload.ruleRevision');
  if (ruleRevision.ok !== true) return ruleRevision;

  const ruleControl = parseCasRef(payloadRaw.ruleControl, 'payload.ruleControl');
  if (ruleControl.ok !== true) return ruleControl;

  const contentDigest = payloadRaw.contentDigest;
  if (typeof contentDigest !== 'string' || !HEX64_RE.test(contentDigest)) {
    return invalid('payload.contentDigest', 'payload.contentDigest must be 64 lowercase hex characters');
  }

  const scopeDigest = payloadRaw.scopeDigest;
  if (typeof scopeDigest !== 'string' || !HEX64_RE.test(scopeDigest)) {
    return invalid('payload.scopeDigest', 'payload.scopeDigest must be 64 lowercase hex characters');
  }

  const resolutionReason = payloadRaw.resolutionReason;
  if (typeof resolutionReason !== 'string' || !isBoundedText(resolutionReason, MAX_TEXT_LEN)) {
    return invalid(
      'payload.resolutionReason',
      `payload.resolutionReason must be a non-empty string of at most ${MAX_TEXT_LEN} characters`,
    );
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      payload: {
        ruleRevision: ruleRevision.value,
        ruleControl: ruleControl.value,
        contentDigest,
        scopeDigest,
        resolutionReason,
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* repo 层（内存实现）                                                  */
/* ------------------------------------------------------------------ */

interface StoredReceipt {
  fingerprint: string;
  response: CancelDraftResponse;
}

interface CommitCancellationInput {
  revisionId: string;
  revisionVersion: string;
  controlId: string;
  controlVersion: string;
}

class CancelDraftRepo {
  private readonly revisions = new Map<string, RuleRevisionRecord>();
  private readonly controls = new Map<string, RuleControlRecord>();
  private readonly receipts = new Map<string, StoredReceipt>();

  constructor(seed: CancelDraftSeed) {
    for (const revision of seed.revisions ?? []) {
      this.revisions.set(revision.id, { ...revision });
    }
    for (const control of seed.controls ?? []) {
      this.controls.set(control.id, { ...control });
    }
  }

  findRevision(id: string): RuleRevisionRecord | undefined {
    const found = this.revisions.get(id);
    return found === undefined ? undefined : { ...found };
  }

  findControl(id: string): RuleControlRecord | undefined {
    const found = this.controls.get(id);
    return found === undefined ? undefined : { ...found };
  }

  findReceipt(idempotencyKey: string): StoredReceipt | undefined {
    return this.receipts.get(idempotencyKey);
  }

  commitCancellation(input: CommitCancellationInput): void {
    const revision = this.revisions.get(input.revisionId);
    if (revision === undefined) {
      throw new Error(`revision ${input.revisionId} disappeared before commit`);
    }
    const control = this.controls.get(input.controlId);
    if (control === undefined) {
      throw new Error(`control ${input.controlId} disappeared before commit`);
    }
    revision.rowVersion = input.revisionVersion;
    revision.status = 'cancelled';
    control.rowVersion = input.controlVersion;
  }

  saveReceipt(idempotencyKey: string, stored: StoredReceipt): void {
    this.receipts.set(idempotencyKey, stored);
  }
}

/* ------------------------------------------------------------------ */
/* service / handler 工具                                              */
/* ------------------------------------------------------------------ */

function isoMicrosecondNow(): string {
  return new Date().toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

function bumpVersion(current: string): string | null {
  const next = BigInt(current) + 1n;
  if (next > MAX_BIGINT) return null;
  return next.toString();
}

function fingerprintRequest(request: ParsedRequest): string {
  return JSON.stringify([
    request.schemaVersion,
    request.idempotencyKey,
    request.businessDate,
    request.reason,
    request.payload.ruleRevision.id,
    request.payload.ruleRevision.expectedVersion,
    request.payload.ruleControl.id,
    request.payload.ruleControl.expectedVersion,
    request.payload.contentDigest,
    request.payload.scopeDigest,
    request.payload.resolutionReason,
  ]);
}

function cloneResponse(response: CancelDraftResponse, replayed: boolean): CancelDraftResponse {
  return {
    status: 'completed',
    receipt: {
      receiptId: response.receipt.receiptId,
      commandCode: response.receipt.commandCode,
      idempotencyKey: response.receipt.idempotencyKey,
      completedAt: response.receipt.completedAt,
      resultKind: response.receipt.resultKind,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { kind: 'cas' as const, committedVersion: item.revisionRef.committedVersion },
      })),
    },
    result: {
      ruleRevision: { ...response.result.ruleRevision },
      ruleControl: { ...response.result.ruleControl },
    },
  };
}

function failure(
  status: 400 | 404 | 409,
  code: ErrorCode,
  message: string,
  field?: string,
): CancelDraftOutcome {
  const error: { code: ErrorCode; message: string; field?: string } = { code, message };
  if (field !== undefined) error.field = field;
  return { ok: false, status, body: { error } };
}

/* ------------------------------------------------------------------ */
/* handler 工厂                                                        */
/* ------------------------------------------------------------------ */

export function createCancelDraftHandler(
  seed: CancelDraftSeed = {},
  deps: CancelDraftDeps = {},
): CancelDraftHandler {
  const repo = new CancelDraftRepo(seed);
  const now = deps.now ?? isoMicrosecondNow;
  const newId = deps.newId ?? ((): string => randomUUID());

  return function cancelDraft(raw: unknown): CancelDraftOutcome {
    // 1) 入参校验
    const parsed = validateRequest(raw);
    if (parsed.ok !== true) {
      return failure(400, 'VALIDATION_ERROR', parsed.message, parsed.field);
    }
    const request = parsed.value;
    const fingerprint = fingerprintRequest(request);

    // 2) 幂等：命中相同 key 且指纹一致 → 重放；指纹不一致 → 冲突
    const stored = repo.findReceipt(request.idempotencyKey);
    if (stored !== undefined) {
      if (stored.fingerprint !== fingerprint) {
        return failure(
          409,
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey was already used with a different request payload',
          'idempotencyKey',
        );
      }
      return { ok: true, status: 200, body: cloneResponse(stored.response, true) };
    }

    // 3) 存在性
    const revision = repo.findRevision(request.payload.ruleRevision.id);
    if (revision === undefined) {
      return failure(
        404,
        'RULE_REVISION_NOT_FOUND',
        `rule revision ${request.payload.ruleRevision.id} was not found`,
        'payload.ruleRevision.id',
      );
    }
    const control = repo.findControl(request.payload.ruleControl.id);
    if (control === undefined) {
      return failure(
        404,
        'RULE_CONTROL_NOT_FOUND',
        `rule control ${request.payload.ruleControl.id} was not found`,
        'payload.ruleControl.id',
      );
    }

    // 4) 业务状态机
    if (revision.controlId !== control.id) {
      return failure(
        409,
        'RULE_CONTROL_MISMATCH',
        'rule revision does not belong to the supplied rule control',
        'payload.ruleControl.id',
      );
    }
    if (revision.status !== 'draft') {
      return failure(
        409,
        'RULE_STATE_INVALID',
        `rule revision status "${revision.status}" is not cancellable`,
        'payload.ruleRevision.id',
      );
    }
    if (control.status !== 'draft') {
      return failure(
        409,
        'RULE_STATE_INVALID',
        `rule control status "${control.status}" is not cancellable`,
        'payload.ruleControl.id',
      );
    }

    // 5) CAS 乐观锁
    if (revision.rowVersion !== request.payload.ruleRevision.expectedVersion) {
      return failure(
        409,
        'RULE_VERSION_CONFLICT',
        `rule revision version conflict: expected ${request.payload.ruleRevision.expectedVersion}, actual ${revision.rowVersion}`,
        'payload.ruleRevision.expectedVersion',
      );
    }
    if (control.rowVersion !== request.payload.ruleControl.expectedVersion) {
      return failure(
        409,
        'RULE_VERSION_CONFLICT',
        `rule control version conflict: expected ${request.payload.ruleControl.expectedVersion}, actual ${control.rowVersion}`,
        'payload.ruleControl.expectedVersion',
      );
    }

    // 6) 摘要一致性（防止跨版本误取消）
    if (revision.contentDigest !== request.payload.contentDigest) {
      return failure(
        409,
        'DIGEST_MISMATCH',
        'contentDigest does not match the stored draft revision',
        'payload.contentDigest',
      );
    }
    if (revision.scopeDigest !== request.payload.scopeDigest) {
      return failure(
        409,
        'DIGEST_MISMATCH',
        'scopeDigest does not match the stored draft revision',
        'payload.scopeDigest',
      );
    }

    // 7) 提交
    const nextRevisionVersion = bumpVersion(revision.rowVersion);
    const nextControlVersion = bumpVersion(control.rowVersion);
    if (nextRevisionVersion === null || nextControlVersion === null) {
      return failure(409, 'VERSION_OVERFLOW', 'rowVersion cannot be incremented beyond BIGINT range');
    }
    repo.commitCancellation({
      revisionId: revision.id,
      revisionVersion: nextRevisionVersion,
      controlId: control.id,
      controlVersion: nextControlVersion,
    });

    // 8) 回执 + 结果
    const response: CancelDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        completedAt: now(),
        resultKind: RESULT_KIND,
        replayed: false,
        affectedObjects: [
          {
            objectType: 'business_rule_revision',
            objectId: revision.id,
            revisionRef: { kind: 'cas', committedVersion: nextRevisionVersion },
          },
          {
            objectType: 'rule_revision_control',
            objectId: control.id,
            revisionRef: { kind: 'cas', committedVersion: nextControlVersion },
          },
        ],
      },
      result: {
        ruleRevision: { id: revision.id, rowVersion: nextRevisionVersion, status: 'cancelled' },
        ruleControl: { id: control.id, rowVersion: nextControlVersion },
      },
    };

    repo.saveReceipt(request.idempotencyKey, { fingerprint, response });
    return { ok: true, status: 200, body: cloneResponse(response, false) };
  };
}
