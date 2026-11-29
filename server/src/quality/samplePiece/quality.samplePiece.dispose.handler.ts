/**
 * M-quality / quality.samplePiece.dispose
 *
 * 物理抽样样本小样销毁（destroyed / controlled_loss）命令处理器。
 *
 * 分层（合并在本文件内，边界清晰）：
 *  - handler : 入参校验（对齐冻结 request schema）+ 编排 + 幂等重放
 *  - service : 业务规则（状态机、CAS 版本推进、影响对象清单）
 *  - repo    : DisposePieceStore 接口 + 内存实现（commit 内做 CAS 复核，模拟单事务）
 *
 * 契约：cloud/contracts/schemas/quality.samplePiece.dispose.request.schema.json
 *       cloud/contracts/schemas/quality.samplePiece.dispose.response.schema.json
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.samplePiece.dispose' as const;
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;
export const RESULT_KIND = 'sample_disposal_recorded' as const;

export type DisposalMode = 'destroyed' | 'controlled_loss';

export type CasObjectKind =
  | 'quality_sampling_collection_control'
  | 'quality_measurement_attempt_control'
  | 'approval_command_binding';

export type AffectedObjectType = 'quality_sample_piece_control' | CasObjectKind;

export interface AffectedObject {
  readonly objectType: AffectedObjectType;
  readonly objectId: string;
  readonly revisionRef: { readonly kind: 'cas'; readonly committedVersion: string };
}

export interface DisposeReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: AffectedObject[];
}

export interface DisposeResponse {
  readonly status: 'completed';
  readonly receipt: DisposeReceipt;
  readonly result: { readonly piece: { readonly pieceId: string; readonly controlId: string; readonly version: string } };
}

export interface DisposeApprovalInput {
  readonly approvalBinding: { readonly id: string; readonly expectedVersion: bigint };
  readonly dependencySnapshot?: { readonly id: string; readonly expectedVersion: bigint };
}

export interface DisposeCommand {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: {
    readonly pieceControl: { readonly id: string; readonly expectedVersion: bigint };
    readonly sourceInputRevisionId?: string;
    readonly actualStateOperatorId: string;
    readonly disposedAt: string;
    readonly disposalMode: DisposalMode;
    readonly disposalApproval?: DisposeApprovalInput;
  };
}

export type DisposeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_DISPOSED'
  | 'IDEMPOTENCY_KEY_REUSED';

export class CommandError extends Error {
  readonly code: DisposeErrorCode;
  readonly httpStatus: number;
  readonly details: readonly string[];

  constructor(code: DisposeErrorCode, httpStatus: number, message: string, details: readonly string[] = []) {
    super(details.length > 0 ? `${message} [${details.join('; ')}]` : message);
    this.name = 'CommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    Object.setPrototypeOf(this, CommandError.prototype);
  }
}

/* ------------------------------------------------------------------ */
/* repo                                                                */
/* ------------------------------------------------------------------ */

export interface PieceControlRecord {
  readonly id: string;
  readonly pieceId: string;
  version: bigint;
  disposedAt: string | null;
  disposalRecordId: string | null;
  disposalMode: DisposalMode | null;
}

export interface CasObjectRecord {
  readonly id: string;
  readonly kind: CasObjectKind;
  version: bigint;
}

export interface StoredReceipt {
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly response: DisposeResponse;
}

export interface DisposalRecord {
  readonly receiptId: string;
  readonly pieceControlId: string;
  readonly pieceId: string;
  readonly businessDate: string;
  readonly disposalMode: DisposalMode;
  readonly disposedAt: string;
  readonly reason: string;
  readonly operatorId: string;
  readonly committedVersion: string;
  readonly completedAt: string;
}

export interface CasUpdate {
  readonly objectId: string;
  readonly expectedVersion: bigint;
  readonly nextVersion: bigint;
}

export interface DisposeCommitUnit {
  readonly pieceControlId: string;
  readonly expectedPieceVersion: bigint;
  readonly nextPieceVersion: bigint;
  readonly disposal: DisposalRecord;
  readonly casUpdates: readonly CasUpdate[];
  readonly receipt: StoredReceipt;
}

export interface DisposePieceStore {
  getPieceControl(pieceControlId: string): Promise<PieceControlRecord | undefined>;
  getCasObject(objectId: string): Promise<CasObjectRecord | undefined>;
  findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  commit(unit: DisposeCommitUnit): Promise<void>;
}

export interface InMemoryDisposeStoreSeed {
  readonly pieceControls?: ReadonlyArray<{ readonly id: string; readonly pieceId: string; readonly version: bigint | string }>;
  readonly casObjects?: ReadonlyArray<{ readonly id: string; readonly kind: CasObjectKind; readonly version: bigint | string }>;
}

export interface InMemoryDisposeStore extends DisposePieceStore {
  listDisposals(): Promise<readonly DisposalRecord[]>;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MICROSECOND_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const CAS_VERSION_RE = /^[1-9][0-9]{0,18}$/;
const MAX_I64 = 9223372036854775807n;

function normaliseVersion(input: bigint | string, label: string): bigint {
  let value: bigint;
  if (typeof input === 'bigint') {
    value = input;
  } else {
    if (!CAS_VERSION_RE.test(input)) {
      throw new Error(`${label}: expected a positive BIGINT decimal string, received "${input}"`);
    }
    value = BigInt(input);
  }
  if (value <= 0n || value > MAX_I64) {
    throw new Error(`${label}: version ${value.toString()} is outside the positive BIGINT range`);
  }
  return value;
}

/**
 * 内存实现：commit 内部先复核所有 CAS 版本再统一落账，等价于单事务提交。
 */
export function createInMemoryDisposeStore(seed: InMemoryDisposeStoreSeed = {}): InMemoryDisposeStore {
  const pieceControls = new Map<string, PieceControlRecord>();
  for (const item of seed.pieceControls ?? []) {
    pieceControls.set(item.id, {
      id: item.id,
      pieceId: item.pieceId,
      version: normaliseVersion(item.version, `pieceControls[${item.id}].version`),
      disposedAt: null,
      disposalRecordId: null,
      disposalMode: null,
    });
  }

  const casObjects = new Map<string, CasObjectRecord>();
  for (const item of seed.casObjects ?? []) {
    casObjects.set(item.id, {
      id: item.id,
      kind: item.kind,
      version: normaliseVersion(item.version, `casObjects[${item.id}].version`),
    });
  }

  const receipts = new Map<string, StoredReceipt>();
  const disposals: DisposalRecord[] = [];

  return {
    async getPieceControl(pieceControlId: string): Promise<PieceControlRecord | undefined> {
      const record = pieceControls.get(pieceControlId);
      return record === undefined ? undefined : { ...record };
    },
    async getCasObject(objectId: string): Promise<CasObjectRecord | undefined> {
      const record = casObjects.get(objectId);
      return record === undefined ? undefined : { ...record };
    },
    async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
      return receipts.get(idempotencyKey);
    },
    async commit(unit: DisposeCommitUnit): Promise<void> {
      if (receipts.has(unit.receipt.idempotencyKey)) {
        throw new Error(`commit: idempotencyKey "${unit.receipt.idempotencyKey}" already committed`);
      }
      const piece = pieceControls.get(unit.pieceControlId);
      if (piece === undefined) {
        throw new Error(`commit: piece control "${unit.pieceControlId}" disappeared`);
      }
      if (piece.disposedAt !== null) {
        throw new Error(`commit: piece control "${piece.id}" already disposed`);
      }
      if (piece.version !== unit.expectedPieceVersion) {
        throw new Error(
          `commit: CAS mismatch on piece control "${piece.id}" (expected ${unit.expectedPieceVersion.toString()}, current ${piece.version.toString()})`,
        );
      }
      for (const update of unit.casUpdates) {
        const target = casObjects.get(update.objectId);
        if (target === undefined) {
          throw new Error(`commit: CAS object "${update.objectId}" disappeared`);
        }
        if (target.version !== update.expectedVersion) {
          throw new Error(
            `commit: CAS mismatch on "${update.objectId}" (expected ${update.expectedVersion.toString()}, current ${target.version.toString()})`,
          );
        }
      }

      for (const update of unit.casUpdates) {
        const target = casObjects.get(update.objectId);
        if (target !== undefined) {
          target.version = update.nextVersion;
        }
      }
      piece.version = unit.nextPieceVersion;
      piece.disposedAt = unit.disposal.disposedAt;
      piece.disposalRecordId = unit.disposal.receiptId;
      piece.disposalMode = unit.disposal.disposalMode;

      disposals.push({ ...unit.disposal });
      receipts.set(unit.receipt.idempotencyKey, unit.receipt);
    },
    async listDisposals(): Promise<readonly DisposalRecord[]> {
      return disposals.map((item) => ({ ...item }));
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler / service                                                   */
/* ------------------------------------------------------------------ */

interface StringRule {
  readonly min?: number;
  readonly max?: number;
  readonly pattern?: RegExp;
  readonly hint?: string;
}

class IssueCollector {
  private readonly issues: string[] = [];

  add(path: string, message: string): void {
    this.issues.push(`${path} ${message}`);
  }

  throwIfAny(message: string): void {
    if (this.issues.length > 0) {
      throw new CommandError('INVALID_ARGUMENT', 400, message, [...this.issues]);
    }
  }
}

function asRecord(value: unknown, path: string, issues: IssueCollector): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    issues.add(path, 'must be an object');
    return undefined;
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: IssueCollector,
): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      issues.add(`${path}.${key}`, 'is not an allowed property');
    }
  }
}

function readString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: IssueCollector,
  rule: StringRule = {},
): string | undefined {
  const value = source[key];
  const at = `${path}.${key}`;
  if (value === undefined) {
    issues.add(at, 'is required');
    return undefined;
  }
  if (typeof value !== 'string') {
    issues.add(at, 'must be a string');
    return undefined;
  }
  if (rule.min !== undefined && value.length < rule.min) {
    issues.add(at, `must contain at least ${rule.min} characters`);
  }
  if (rule.max !== undefined && value.length > rule.max) {
    issues.add(at, `must contain at most ${rule.max} characters`);
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    issues.add(at, rule.hint ?? 'has an invalid format');
  }
  return value;
}

function readOptionalString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: IssueCollector,
  rule: StringRule = {},
): string | undefined {
  if (source[key] === undefined) {
    return undefined;
  }
  return readString(source, key, path, issues, rule);
}

function readCasVersion(
  source: Record<string, unknown>,
  key: string,
  path: string,
  issues: IssueCollector,
): bigint | undefined {
  const raw = readString(source, key, path, issues, {
    min: 1,
    max: 19,
    pattern: CAS_VERSION_RE,
    hint: 'must be a positive BIGINT decimal string (no leading zero, max 9223372036854775807)',
  });
  if (raw === undefined || !CAS_VERSION_RE.test(raw)) {
    return undefined;
  }
  const parsed = BigInt(raw);
  if (parsed > MAX_I64) {
    issues.add(`${path}.${key}`, 'must not exceed 9223372036854775807');
    return undefined;
  }
  return parsed;
}

const EMPTY_COMMAND: DisposeCommand = {
  schemaVersion: SCHEMA_VERSION,
  idempotencyKey: '',
  businessDate: '',
  reason: '',
  payload: {
    pieceControl: { id: '', expectedVersion: 0n },
    actualStateOperatorId: '',
    disposedAt: '',
    disposalMode: 'destroyed',
  },
};

function parseDisposalApproval(value: unknown, issues: IssueCollector): DisposeApprovalInput | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = asRecord(value, '$.payload.disposalApproval', issues);
  if (record === undefined) {
    return undefined;
  }
  // disposalApproval 内部字段在冻结 schema 中被截断，这里只校验已知字段，保留前向兼容。
  const binding = asRecord(record['approvalBinding'], '$.payload.disposalApproval.approvalBinding', issues);
  if (binding === undefined) {
    return undefined;
  }
  const id = readString(binding, 'id', '$.payload.disposalApproval.approvalBinding', issues, {
    pattern: UUID_RE,
    hint: 'must be a UUID',
  }) ?? '';
  const expectedVersion =
    readCasVersion(binding, 'expectedVersion', '$.payload.disposalApproval.approvalBinding', issues) ?? 0n;

  const snapshotRaw = record['dependencySnapshot'];
  let dependencySnapshot: { id: string; expectedVersion: bigint } | undefined;
  if (snapshotRaw !== undefined) {
    const snapshot = asRecord(snapshotRaw, '$.payload.disposalApproval.dependencySnapshot', issues);
    if (snapshot !== undefined) {
      const snapshotId = readString(snapshot, 'id', '$.payload.disposalApproval.dependencySnapshot', issues, {
        pattern: UUID_RE,
        hint: 'must be a UUID',
      }) ?? '';
      const snapshotVersion =
        readCasVersion(snapshot, 'expectedVersion', '$.payload.disposalApproval.dependencySnapshot', issues) ?? 0n;
      dependencySnapshot = { id: snapshotId, expectedVersion: snapshotVersion };
    }
  }

  return {
    approvalBinding: { id, expectedVersion },
    ...(dependencySnapshot === undefined ? {} : { dependencySnapshot }),
  };
}

function buildDraft(input: unknown, issues: IssueCollector): DisposeCommand {
  const root = asRecord(input, '$', issues);
  if (root === undefined) {
    return EMPTY_COMMAND;
  }
  rejectUnknownKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], '$', issues);

  const schemaVersion = readString(root, 'schemaVersion', '$', issues, { min: 1, max: 64 });
  if (schemaVersion !== undefined && schemaVersion !== SCHEMA_VERSION) {
    issues.add('$.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }
  const idempotencyKey = readString(root, 'idempotencyKey', '$', issues, { min: 1, max: 128 }) ?? '';
  const businessDate = readString(root, 'businessDate', '$', issues, {
    pattern: DATE_RE,
    hint: 'must be a calendar date formatted YYYY-MM-DD',
  }) ?? '';
  const reason = readString(root, 'reason', '$', issues, { min: 1, max: 2000 }) ?? '';

  const payload = asRecord(root['payload'], '$.payload', issues);
  if (payload === undefined) {
    return { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload: EMPTY_COMMAND.payload };
  }
  rejectUnknownKeys(
    payload,
    ['pieceControl', 'sourceInputRevisionId', 'actualStateOperatorId', 'disposedAt', 'disposalMode', 'disposalApproval'],
    '$.payload',
    issues,
  );

  let pieceControlId = '';
  let pieceExpectedVersion = 0n;
  const pieceControl = asRecord(payload['pieceControl'], '$.payload.pieceControl', issues);
  if (pieceControl !== undefined) {
    rejectUnknownKeys(pieceControl, ['id', 'expectedVersion'], '$.payload.pieceControl', issues);
    pieceControlId = readString(pieceControl, 'id', '$.payload.pieceControl', issues, {
      pattern: UUID_RE,
      hint: 'must be a UUID',
    }) ?? '';
    pieceExpectedVersion = readCasVersion(pieceControl, 'expectedVersion', '$.payload.pieceControl', issues) ?? 0n;
  }

  const sourceInputRevisionId = readOptionalString(payload, 'sourceInputRevisionId', '$.payload', issues, {
    pattern: UUID_RE,
    hint: 'must be a UUID',
  });
  const actualStateOperatorId = readString(payload, 'actualStateOperatorId', '$.payload', issues, {
    pattern: UUID_RE,
    hint: 'must be a UUID',
  }) ?? '';
  const disposedAt = readString(payload, 'disposedAt', '$.payload', issues, {
    pattern: MICROSECOND_TIMESTAMP_RE,
    hint: 'must be an RFC3339 UTC timestamp with microsecond precision',
  }) ?? '';

  const rawMode = payload['disposalMode'];
  let disposalMode: DisposalMode = 'destroyed';
  if (rawMode !== 'destroyed' && rawMode !== 'controlled_loss') {
    issues.add('$.payload.disposalMode', 'must be one of "destroyed" | "controlled_loss"');
  } else {
    disposalMode = rawMode;
  }

  const approval = parseDisposalApproval(payload['disposalApproval'], issues);

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      pieceControl: { id: pieceControlId, expectedVersion: pieceExpectedVersion },
      ...(sourceInputRevisionId === undefined ? {} : { sourceInputRevisionId }),
      actualStateOperatorId,
      disposedAt,
      disposalMode,
      ...(approval === undefined ? {} : { disposalApproval: approval }),
    },
  };
}

export function parseDisposeCommand(input: unknown): DisposeCommand {
  const issues = new IssueCollector();
  const draft = buildDraft(input, issues);
  issues.throwIfAny(`command "${COMMAND_CODE}" violates the frozen request schema ${SCHEMA_VERSION}`);
  return draft;
}

function hashCommand(command: DisposeCommand): string {
  const approval = command.payload.disposalApproval;
  const canonical = {
    schemaVersion: command.schemaVersion,
    idempotencyKey: command.idempotencyKey,
    businessDate: command.businessDate,
    reason: command.reason,
    payload: {
      pieceControl: {
        id: command.payload.pieceControl.id,
        expectedVersion: command.payload.pieceControl.expectedVersion.toString(),
      },
      sourceInputRevisionId: command.payload.sourceInputRevisionId ?? null,
      actualStateOperatorId: command.payload.actualStateOperatorId,
      disposedAt: command.payload.disposedAt,
      disposalMode: command.payload.disposalMode,
      disposalApproval:
        approval === undefined
          ? null
          : {
              approvalBinding: {
                id: approval.approvalBinding.id,
                expectedVersion: approval.approvalBinding.expectedVersion.toString(),
              },
              dependencySnapshot:
                approval.dependencySnapshot === undefined
                  ? null
                  : {
                      id: approval.dependencySnapshot.id,
                      expectedVersion: approval.dependencySnapshot.expectedVersion.toString(),
                    },
            },
    },
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function formatMicroseconds(date: Date): string {
  const iso = date.toISOString();
  return iso.replace(/\.(\d{3})Z$/, (_match: string, fraction: string) => `.${fraction}000Z`);
}

function replayResponse(stored: DisposeResponse): DisposeResponse {
  return {
    status: 'completed',
    receipt: {
      ...stored.receipt,
      replayed: true,
      affectedObjects: stored.receipt.affectedObjects.map((item) => ({
        objectType: item.objectType,
        objectId: item.objectId,
        revisionRef: { kind: 'cas', committedVersion: item.revisionRef.committedVersion },
      })),
    },
    result: { piece: { ...stored.result.piece } },
  };
}

export interface DisposeHandlerDeps {
  readonly store: DisposePieceStore;
  readonly clock?: () => Date;
  readonly generateId?: () => string;
}

export type SamplePieceDisposeHandler = (command: unknown) => Promise<DisposeResponse>;

export function createDisposeHandler(deps: DisposeHandlerDeps): SamplePieceDisposeHandler {
  const store = deps.store;
  const now = deps.clock ?? ((): Date => new Date());
  const generateId = deps.generateId ?? ((): string => randomUUID());

  return async function disposeSamplePiece(rawCommand: unknown): Promise<DisposeResponse> {
    // 1) 入参校验（对齐冻结 request schema）
    const command = parseDisposeCommand(rawCommand);
    const requestHash = hashCommand(command);

    // 2) 幂等：同 key 同载荷 → 重放；同 key 异载荷 → 冲突
    const replay = await store.findReceipt(command.idempotencyKey);
    if (replay !== undefined) {
      if (replay.requestHash !== requestHash) {
        throw new CommandError(
          'IDEMPOTENCY_KEY_REUSED',
          409,
          `idempotencyKey "${command.idempotencyKey}" was already used by a different command payload`,
          [`storedRequestHash=${replay.requestHash}`, `incomingRequestHash=${requestHash}`],
        );
      }
      return replayResponse(replay.response);
    }

    // 3) 状态与 CAS 校验
    const expectedPieceVersion = command.payload.pieceControl.expectedVersion;
    const piece = await store.getPieceControl(command.payload.pieceControl.id);
    if (piece === undefined) {
      throw new CommandError(
        'NOT_FOUND',
        404,
        `quality_sample_piece_control "${command.payload.pieceControl.id}" does not exist`,
      );
    }
    if (piece.disposedAt !== null) {
      throw new CommandError(
        'ALREADY_DISPOSED',
        409,
        `quality_sample_piece_control "${piece.id}" was already disposed at ${piece.disposedAt}`,
        [`disposalRecordId=${piece.disposalRecordId ?? 'unknown'}`],
      );
    }
    if (piece.version !== expectedPieceVersion) {
      throw new CommandError(
        'VERSION_CONFLICT',
        409,
        `quality_sample_piece_control "${piece.id}" optimistic lock failed`,
        [`expectedVersion=${expectedPieceVersion.toString()}`, `committedVersion=${piece.version.toString()}`],
      );
    }

    // 4) 依赖对象 CAS（审批绑定、依赖快照）
    const nextPieceVersion = piece.version + 1n;
    const casUpdates: CasUpdate[] = [];
    const affectedObjects: AffectedObject[] = [
      {
        objectType: 'quality_sample_piece_control',
        objectId: piece.id,
        revisionRef: { kind: 'cas', committedVersion: nextPieceVersion.toString() },
      },
    ];

    const approval = command.payload.disposalApproval;
    if (approval !== undefined) {
      const binding = await store.getCasObject(approval.approvalBinding.id);
      if (binding === undefined) {
        throw new CommandError('NOT_FOUND', 404, `approval binding "${approval.approvalBinding.id}" does not exist`);
      }
      if (binding.kind !== 'approval_command_binding') {
        throw new CommandError(
          'INVALID_ARGUMENT',
          400,
          `object "${binding.id}" is a ${binding.kind}, not an approval_command_binding`,
        );
      }
      if (binding.version !== approval.approvalBinding.expectedVersion) {
        throw new CommandError(
          'VERSION_CONFLICT',
          409,
          `approval binding "${binding.id}" optimistic lock failed`,
          [
            `expectedVersion=${approval.approvalBinding.expectedVersion.toString()}`,
            `committedVersion=${binding.version.toString()}`,
          ],
        );
      }
      const nextBindingVersion = binding.version + 1n;
      casUpdates.push({ objectId: binding.id, expectedVersion: binding.version, nextVersion: nextBindingVersion });
      affectedObjects.push({
        objectType: 'approval_command_binding',
        objectId: binding.id,
        revisionRef: { kind: 'cas', committedVersion: nextBindingVersion.toString() },
      });

      const snapshot = approval.dependencySnapshot;
      if (snapshot !== undefined) {
        const target = await store.getCasObject(snapshot.id);
        if (target === undefined) {
          throw new CommandError('NOT_FOUND', 404, `dependency snapshot "${snapshot.id}" does not exist`);
        }
        if (target.kind === 'approval_command_binding') {
          throw new CommandError(
            'INVALID_ARGUMENT',
            400,
            `dependency snapshot "${target.id}" must reference a control object, not an approval_command_binding`,
          );
        }
        if (target.version !== snapshot.expectedVersion) {
          throw new CommandError(
            'VERSION_CONFLICT',
            409,
            `dependency snapshot "${target.id}" optimistic lock failed`,
            [
              `expectedVersion=${snapshot.expectedVersion.toString()}`,
              `committedVersion=${target.version.toString()}`,
            ],
          );
        }
        const nextSnapshotVersion = target.version + 1n;
        casUpdates.push({ objectId: target.id, expectedVersion: target.version, nextVersion: nextSnapshotVersion });
        affectedObjects.push({
          objectType: target.kind,
          objectId: target.id,
          revisionRef: { kind: 'cas', committedVersion: nextSnapshotVersion.toString() },
        });
      }
    }

    // 5) 组装回执并落账
    const completedAt = formatMicroseconds(now());
    const receiptId = generateId();
    const response: DisposeResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: command.idempotencyKey,
        resultKind: RESULT_KIND,
        completedAt,
        replayed: false,
        affectedObjects,
      },
      result: {
        piece: { pieceId: piece.pieceId, controlId: piece.id, version: nextPieceVersion.toString() },
      },
    };

    await store.commit({
      pieceControlId: piece.id,
      expectedPieceVersion: piece.version,
      nextPieceVersion,
      disposal: {
        receiptId,
        pieceControlId: piece.id,
        pieceId: piece.pieceId,
        businessDate: command.businessDate,
        disposalMode: command.payload.disposalMode,
        disposedAt: command.payload.disposedAt,
        reason: command.reason,
        operatorId: command.payload.actualStateOperatorId,
        committedVersion: nextPieceVersion.toString(),
        completedAt,
      },
      casUpdates,
      receipt: { idempotencyKey: command.idempotencyKey, requestHash, response },
    });

    return response;
  };
}
