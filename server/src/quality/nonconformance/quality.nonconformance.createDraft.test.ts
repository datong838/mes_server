import { describe, expect, it } from 'vitest';

import {
  CreateDraftError,
  InMemoryDraftRepository,
  InMemoryReferenceDirectory,
  createDraftHandler,
  type CreateDraftHandler,
} from './quality.nonconformance.createDraft.handler.js';

const LOT_ID = '11111111-1111-4111-8111-111111111111';
const INSPECTION_ID = '22222222-2222-4222-8222-222222222222';
const UOM_ID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE_ID = '44444444-4444-4444-8444-444444444444';
const POLICY_ID = '55555555-5555-4555-8555-555555555555';
const APPROVAL_ID = '66666666-6666-4666-8666-666666666666';
const SNAPSHOT_ID = '77777777-7777-4777-8777-777777777777';
const UNKNOWN_ID = '88888888-8888-4888-8888-888888888888';

interface RequestOverrides {
  readonly schemaVersion?: unknown;
  readonly idempotencyKey?: unknown;
  readonly businessDate?: unknown;
  readonly reason?: unknown;
  readonly payload?: Record<string, unknown>;
}

function buildBasePayload(): Record<string, unknown> {
  return {
    lot: { id: LOT_ID, expectedVersion: 1 },
    inspection: { id: INSPECTION_ID, expectedVersion: 2 },
    defectCode: 'DEFECT-SCRATCH',
    affectedQuantity: { value: '12.5', uomId: UOM_ID },
    evidenceRevisionIds: [EVIDENCE_ID],
    description: '表面划伤超出允收范围',
    draftPolicyRevisionId: POLICY_ID,
  };
}

function buildRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  const { payload: payloadOverride, ...rest } = overrides;
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-06',
    reason: '首件检验发现外观缺陷',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: { ...buildBasePayload(), ...(payloadOverride ?? {}) },
    ...rest,
  };
}

interface Harness {
  readonly handler: CreateDraftHandler;
  readonly repository: InMemoryDraftRepository;
  readonly references: InMemoryReferenceDirectory;
}

function createHarness(): Harness {
  let seq = 0;
  const newId = (): string => {
    seq += 1;
    return `00000000-0000-4000-8000-${seq.toString().padStart(12, '0')}`;
  };
  const references = new InMemoryReferenceDirectory([
    [LOT_ID, { objectType: 'inventory.lot', version: 1 }],
    [INSPECTION_ID, { objectType: 'quality.inspection', version: 2 }],
  ]);
  const repository = new InMemoryDraftRepository();
  const handler = createDraftHandler({
    repository,
    references,
    now: () => new Date('2024-05-06T08:00:00.000Z'),
    newId,
  });
  return { handler, repository, references };
}

function captureError(run: () => unknown): CreateDraftError {
  try {
    run();
  } catch (error) {
    if (error instanceof CreateDraftError) return error;
    throw error;
  }
  throw new Error('expected a CreateDraftError to be thrown');
}

describe('quality.nonconformance.createDraft', () => {
  it('正常路径：建立草稿并返回 completed 回执', () => {
    const { handler, repository } = createHarness();

    const response = handler(buildRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.nonconformance.createDraft');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-06T08:00:00.000Z');
    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toHaveLength(3);
    expect(response.receipt.affectedObjects.map((item) => item.objectType)).toEqual([
      'quality.nonconformance.draft',
      'inventory.lot',
      'quality.inspection',
    ]);

    const draft = repository.findDraft(response.result.draftId);
    expect(draft).toBeDefined();
    expect(draft?.businessDate).toBe('2024-05-06');
    expect(draft?.idempotencyKey).toBe('idem-0001');
    expect(draft?.createdAt).toBe('2024-05-06T08:00:00.000Z');
  });

  it('参数非法：返回 VALIDATION_ERROR 并给出字段路径', () => {
    const { handler } = createHarness();

    const emptyReason = captureError(() => handler(buildRequest({ reason: '' })));
    expect(emptyReason).toBeInstanceOf(CreateDraftError);
    expect(emptyReason.code).toBe('VALIDATION_ERROR');
    expect(emptyReason.issues.map((issue) => issue.path)).toContain('reason');

    const zeroQuantity = captureError(() =>
      handler(buildRequest({ payload: { affectedQuantity: { value: '0.000000', uomId: UOM_ID } } })),
    );
    expect(zeroQuantity.code).toBe('VALIDATION_ERROR');
    expect(zeroQuantity.issues.map((issue) => issue.path)).toContain('payload.affectedQuantity.value');

    const badPrecision = captureError(() =>
      handler(buildRequest({ payload: { affectedQuantity: { value: '1.1234567', uomId: UOM_ID } } })),
    );
    expect(badPrecision.issues.map((issue) => issue.path)).toContain('payload.affectedQuantity.value');

    const badDate = captureError(() => handler(buildRequest({ businessDate: '2024-02-31' })));
    expect(badDate.issues.map((issue) => issue.path)).toContain('businessDate');

    const badSchema = captureError(() => handler(buildRequest({ schemaVersion: 'u21-core.0' })));
    expect(badSchema.issues.map((issue) => issue.path)).toContain('schemaVersion');

    const emptyEvidence = captureError(() =>
      handler(buildRequest({ payload: { evidenceRevisionIds: [] } })),
    );
    expect(emptyEvidence.issues.map((issue) => issue.path)).toContain('payload.evidenceRevisionIds');

    const extraKey = captureError(() => handler({ ...buildRequest(), unexpected: true }));
    expect(extraKey.issues.map((issue) => issue.path)).toContain('unexpected');
  });

  it('重复提交：相同幂等键返回同一回执且 replayed=true', () => {
    const { handler, repository } = createHarness();
    const request = buildRequest();

    const first = handler(request);
    const second = handler(buildRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(1);
    expect(second.result.state).toBe('draft');
    expect(repository.findDraft(first.result.draftId)?.state).toBe('draft');
  });

  it('幂等键复用但请求不同：返回 IDEMPOTENCY_CONFLICT', () => {
    const { handler } = createHarness();

    handler(buildRequest());
    const conflict = captureError(() => handler(buildRequest({ reason: '换一个完全不同的原因' })));

    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.issues.map((issue) => issue.path)).toContain('idempotencyKey');
  });

  it('依赖版本冲突：返回 DEPENDENCY_CONFLICT', () => {
    const { handler } = createHarness();

    const conflict = captureError(() =>
      handler(buildRequest({ payload: { lot: { id: LOT_ID, expectedVersion: 9 } } })),
    );

    expect(conflict.code).toBe('DEPENDENCY_CONFLICT');
    expect(conflict.issues.map((issue) => issue.path)).toContain('payload.lot');
  });

  it('依赖对象不可见：返回 DEPENDENCY_NOT_FOUND', () => {
    const { handler } = createHarness();

    const missing = captureError(() =>
      handler(buildRequest({ payload: { inspection: { id: UNKNOWN_ID, expectedVersion: 1 } } })),
    );

    expect(missing.code).toBe('DEPENDENCY_NOT_FOUND');
    expect(missing.issues.map((issue) => issue.path)).toContain('payload.inspection');
  });
});
