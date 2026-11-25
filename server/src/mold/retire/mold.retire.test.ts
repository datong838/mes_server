import { describe, expect, it } from 'vitest';

import {
  createDependencyGateway,
  createInMemoryMoldRepository,
  createInMemoryReceiptRepository,
  moldRetire,
  type MoldRecord,
  type MoldRetireDeps,
  type MoldRetireRequest,
} from './mold.retire.handler.js';

const MOLD_ID = '11111111-1111-4111-8111-111111111111';
const IMPACT_ID = '22222222-2222-4222-8222-222222222222';
const EVIDENCE_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_ID = '55555555-5555-4555-8555-555555555555';
const SNAPSHOT_ID = '66666666-6666-4666-8666-666666666666';
const FIXED_NOW = '2024-05-20T09:00:00.000Z';

function buildRequest(overrides: Partial<MoldRetireRequest> = {}): MoldRetireRequest {
  const base: MoldRetireRequest = {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-mold-retire-0001',
    businessDate: '2024-05-20',
    reason: '模具型腔疲劳开裂，无法修复',
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      mold: { id: MOLD_ID, expectedVersion: 1 },
      impactSnapshotId: IMPACT_ID,
      disposalEvidenceRevisionIds: [EVIDENCE_ID],
      retirementPolicyRevisionId: POLICY_ID,
      retiredAt: '2024-05-20T08:30:00Z',
    },
  };
  return { ...base, ...overrides };
}

interface SetupOptions {
  seed?: readonly MoldRecord[] | undefined;
  acceptedApprovalRefs?: readonly string[] | undefined;
  acceptedEvidenceIds?: readonly string[] | undefined;
  acceptedPolicyRevisionIds?: readonly string[] | undefined;
  now?: (() => Date) | undefined;
}

function setup(options: SetupOptions = {}): MoldRetireDeps {
  return {
    molds: createInMemoryMoldRepository(
      options.seed ?? [{ id: MOLD_ID, version: 1, status: 'active' }],
    ),
    receipts: createInMemoryReceiptRepository(),
    dependencies: createDependencyGateway({
      acceptedApprovalRefs: options.acceptedApprovalRefs,
      acceptedEvidenceIds: options.acceptedEvidenceIds,
      acceptedPolicyRevisionIds: options.acceptedPolicyRevisionIds,
    }),
    now: options.now ?? (() => new Date(FIXED_NOW)),
  };
}

function cloneRaw(request: MoldRetireRequest): Record<string, unknown> {
  return JSON.parse(JSON.stringify(request)) as Record<string, unknown>;
}

describe('mold.retire', () => {
  it('正常路径：报废成功、版本推进且回执字段完整', async () => {
    const deps = setup();

    const result = await moldRetire(buildRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.status).toBe('completed');
    expect(result.value.receipt.commandCode).toBe('mold.retire');
    expect(result.value.receipt.resultKind).toBe('posted');
    expect(result.value.receipt.idempotencyKey).toBe('idem-mold-retire-0001');
    expect(result.value.receipt.replayed).toBe(false);
    expect(result.value.receipt.completedAt).toBe(FIXED_NOW);
    expect(result.value.receipt.affectedObjects).toHaveLength(1);
    expect(result.value.receipt.affectedObjects[0]?.objectType).toBe('mold');
    expect(result.value.receipt.affectedObjects[0]?.objectId).toBe(MOLD_ID);
    expect(result.value.receipt.affectedObjects[0]?.version).toBe(2);
    expect(result.value.result.moldId).toBe(MOLD_ID);

    const stored = await deps.molds.findById(MOLD_ID);
    expect(stored?.version).toBe(2);
    expect(stored?.status).toBe('retired');
    expect(stored?.retiredAt).toBe('2024-05-20T08:30:00Z');
  });

  it('参数非法：缺少 reason 时返回 INVALID_ARGUMENT', async () => {
    const deps = setup();
    const raw = cloneRaw(buildRequest());
    delete raw['reason'];

    const result = await moldRetire(raw, deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MOLD_RETIRE_INVALID_ARGUMENT');
    expect(result.error.field).toBe('reason');
  });

  it('参数非法：schemaVersion 不匹配时被拒绝', async () => {
    const deps = setup();
    const raw = cloneRaw(buildRequest());
    raw['schemaVersion'] = 'u21-core.2';

    const result = await moldRetire(raw, deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MOLD_RETIRE_INVALID_ARGUMENT');
    expect(result.error.field).toBe('schemaVersion');
  });

  it('参数非法：payload.mold.id 非 UUID 时被拒绝', async () => {
    const deps = setup();
    const raw = cloneRaw(buildRequest());
    const payload = raw['payload'] as Record<string, unknown>;
    const mold = payload['mold'] as Record<string, unknown>;
    mold['id'] = 'not-a-uuid';

    const result = await moldRetire(raw, deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MOLD_RETIRE_INVALID_ARGUMENT');
    expect(result.error.field).toBe('payload.mold.id');
  });

  it('重复提交：同幂等键返回同一 receiptId 且 replayed=true', async () => {
    const deps = setup();

    const first = await moldRetire(buildRequest(), deps);
    const second = await moldRetire(buildRequest(), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.value.receipt.replayed).toBe(false);
    expect(second.value.receipt.replayed).toBe(true);
    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.completedAt).toBe(first.value.receipt.completedAt);

    const stored = await deps.molds.findById(MOLD_ID);
    expect(stored?.version).toBe(2);
  });

  it('幂等冲突：同键不同载荷返回 IDEMPOTENCY_CONFLICT', async () => {
    const deps = setup();

    const first = await moldRetire(buildRequest(), deps);
    expect(first.ok).toBe(true);

    const second = await moldRetire(buildRequest({ reason: '同键但不同原因' }), deps);

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('MOLD_RETIRE_IDEMPOTENCY_CONFLICT');
    expect(second.error.field).toBe('idempotencyKey');
  });

  it('版本冲突：expectedVersion 过期返回 VERSION_CONFLICT', async () => {
    const deps = setup();
    const base = buildRequest();
    const stale: MoldRetireRequest = {
      ...base,
      payload: { ...base.payload, mold: { id: MOLD_ID, expectedVersion: 7 } },
    };

    const result = await moldRetire(stale, deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MOLD_RETIRE_VERSION_CONFLICT');
    expect(result.error.field).toBe('payload.mold.expectedVersion');
  });

  it('前置校验失败：证据修订未受权返回 PRECONDITION_FAILED', async () => {
    const deps = setup({ acceptedEvidenceIds: [] });

    const result = await moldRetire(buildRequest(), deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MOLD_RETIRE_PRECONDITION_FAILED');
    expect(result.error.field).toBe('payload.disposalEvidenceRevisionIds');

    const stored = await deps.molds.findById(MOLD_ID);
    expect(stored?.version).toBe(1);
    expect(stored?.status).toBe('active');
  });
});
