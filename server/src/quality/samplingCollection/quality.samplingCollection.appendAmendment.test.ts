import { describe, expect, it } from 'vitest';

import {
  AppendAmendmentError,
  InMemoryIdempotencyStore,
  InMemorySamplingCollectionRepo,
  createAppendAmendmentHandler,
  type AppendAmendmentHandler,
  type AppendAmendmentResponse,
} from './quality.samplingCollection.appendAmendment.handler.js';

type JsonObject = Record<string, unknown>;

const COLLECTION_ID = '11111111-1111-4111-8111-111111111111';
const UNKNOWN_COLLECTION_ID = '99999999-9999-4999-8999-999999999999';
const APPROVAL_BINDING_ID = '22222222-2222-4222-8222-222222222222';
const SOURCE_INPUT_REVISION_ID = '33333333-3333-4333-8333-333333333333';
const IMPACT_SNAPSHOT_ID = '44444444-4444-4444-8444-444444444444';
const PREVIOUS_AMENDMENT_ID = '55555555-5555-4555-8555-555555555555';
const ORIGINAL_COLLECTOR_ID = '66666666-6666-4666-8666-666666666666';
const CORRECTED_COLLECTOR_ID = '77777777-7777-4777-8777-777777777777';
const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');

const DESCRIPTION_AMENDMENT: JsonObject = {
  schemaVersion: 'quality.collection-amendment.1',
  kind: 'description_supplement',
  reason: '原始描述缺失',
  sourceInputRevisionId: SOURCE_INPUT_REVISION_ID,
  approvalBindingId: APPROVAL_BINDING_ID,
  impactSnapshotId: IMPACT_SNAPSHOT_ID,
  description: '补充后的采样说明',
};

interface HarnessOptions {
  readonly version?: string;
  readonly currentAmendmentId?: string | null;
  readonly currentRevisionNo?: number;
}

interface Harness {
  readonly handler: AppendAmendmentHandler;
  readonly repo: InMemorySamplingCollectionRepo;
}

function makeIdFactory(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    return `aaaaaaaa-aaaa-4aaa-8aaa-${String(counter).padStart(12, '0')}`;
  };
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const repo = new InMemorySamplingCollectionRepo();
  repo.seed({
    id: COLLECTION_ID,
    version: options.version ?? '7',
    currentAmendmentId: options.currentAmendmentId ?? null,
    currentRevisionNo: options.currentRevisionNo ?? 0,
  });
  const handler = createAppendAmendmentHandler({
    repo,
    idempotency: new InMemoryIdempotencyStore(),
    now: () => FIXED_NOW,
    generateId: makeIdFactory(),
  });
  return { handler, repo };
}

function baseRequest(): JsonObject {
  return {
    schemaVersion: 'u21-physical-sampling.1',
    idempotencyKey: 'idem-key-001',
    businessDate: '2024-05-06',
    reason: '补充采样说明',
    payload: {
      collectionControl: { id: COLLECTION_ID, expectedVersion: '7' },
      previousAmendment: null,
      amendment: { ...DESCRIPTION_AMENDMENT },
    },
  };
}

function withRoot(patch: JsonObject): JsonObject {
  return { ...baseRequest(), ...patch };
}

function withAmendment(amendment: JsonObject): JsonObject {
  const request = baseRequest();
  const payload = request.payload as JsonObject;
  payload.amendment = amendment;
  return request;
}

function withCollectionControl(control: JsonObject): JsonObject {
  const request = baseRequest();
  const payload = request.payload as JsonObject;
  payload.collectionControl = control;
  return request;
}

function withPreviousAmendment(previousAmendment: JsonObject | null): JsonObject {
  const request = baseRequest();
  const payload = request.payload as JsonObject;
  payload.previousAmendment = previousAmendment;
  return request;
}

describe('quality.samplingCollection.appendAmendment', () => {
  it('正常路径：追加修订并返回 completed 回执', async () => {
    const { handler, repo } = makeHarness();

    const response: AppendAmendmentResponse = await handler.execute(baseRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.samplingCollection.appendAmendment');
    expect(response.receipt.resultKind).toBe('sampling_amendment_recorded');
    expect(response.receipt.idempotencyKey).toBe('idem-key-001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-06T07:08:09.123000Z');
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    expect(response.result.collectionId).toBe(COLLECTION_ID);
    expect(response.result.revisionNo).toBe(1);
    expect(response.result.previousAmendmentId).toBeNull();
    expect(response.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);

    const bindingObjects = response.receipt.affectedObjects.filter(
      (item) => item.objectType === 'approval_command_binding',
    );
    expect(bindingObjects).toHaveLength(1);
    expect(bindingObjects[0]?.objectId).toBe(APPROVAL_BINDING_ID);

    const controlObject = response.receipt.affectedObjects.find(
      (item) => item.objectType === 'quality_sampling_collection_control',
    );
    expect(controlObject?.objectId).toBe(COLLECTION_ID);
    expect(controlObject?.revisionRef.committedVersion).toBe('8');

    expect((await repo.findCollection(COLLECTION_ID))?.version).toBe('8');
    expect(await repo.listAmendments(COLLECTION_ID)).toHaveLength(1);
  });

  it('正常路径：支持 collector_evidence_correction 修订类型', async () => {
    const { handler } = makeHarness();
    const request = withRoot({ idempotencyKey: 'idem-key-collector' });
    (request.payload as JsonObject).amendment = {
      schemaVersion: 'quality.collection-amendment.1',
      kind: 'collector_evidence_correction',
      reason: '采样人证据录入错误',
      sourceInputRevisionId: SOURCE_INPUT_REVISION_ID,
      approvalBindingId: APPROVAL_BINDING_ID,
      impactSnapshotId: IMPACT_SNAPSHOT_ID,
      originalCollectorId: ORIGINAL_COLLECTOR_ID,
      correctedCollectorId: CORRECTED_COLLECTOR_ID,
    };

    const response = await handler.execute(request);

    expect(response.status).toBe('completed');
    expect(response.result.revisionNo).toBe(1);
    expect(response.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('参数非法：schema 版本 / 缺字段 / 多余属性 / 非法 BIGINT 版本号均抛 INVALID_ARGUMENT', async () => {
    const { handler } = makeHarness();

    await expect(
      handler.execute(withRoot({ schemaVersion: 'u21-physical-sampling.2' })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(handler.execute(withRoot({ businessDate: '2024-13-40' }))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await expect(handler.execute(withRoot({ unexpected: true }))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await expect(
      handler.execute(
        withAmendment({
          schemaVersion: 'quality.collection-amendment.1',
          kind: 'description_supplement',
          reason: '原始描述缺失',
          sourceInputRevisionId: SOURCE_INPUT_REVISION_ID,
          approvalBindingId: APPROVAL_BINDING_ID,
          impactSnapshotId: IMPACT_SNAPSHOT_ID,
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      handler.execute(withCollectionControl({ id: 'not-a-uuid', expectedVersion: '7' })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      handler.execute(withCollectionControl({ id: COLLECTION_ID, expectedVersion: '0' })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const error = await handler
      .execute(withRoot({ idempotencyKey: '' }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppendAmendmentError);
    expect((error as AppendAmendmentError).code).toBe('INVALID_ARGUMENT');
  });

  it('幂等重复提交：相同幂等键与相同载荷返回同一回执并标记 replayed', async () => {
    const { handler, repo } = makeHarness();

    const first = await handler.execute(baseRequest());
    const second = await handler.execute(baseRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result).toEqual(first.result);
    expect((await repo.findCollection(COLLECTION_ID))?.version).toBe('8');
    expect(await repo.listAmendments(COLLECTION_ID)).toHaveLength(1);
  });

  it('幂等键复用但载荷不同：抛 IDEMPOTENCY_KEY_REUSED', async () => {
    const { handler } = makeHarness();

    await handler.execute(baseRequest());

    await expect(
      handler.execute(
        withAmendment({ ...DESCRIPTION_AMENDMENT, description: '完全不同的补充说明' }),
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('CAS 版本冲突：抛 VERSION_CONFLICT', async () => {
    const { handler, repo } = makeHarness();

    await expect(
      handler.execute(withCollectionControl({ id: COLLECTION_ID, expectedVersion: '6' })),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    expect((await repo.findCollection(COLLECTION_ID))?.version).toBe('7');
    expect(await repo.listAmendments(COLLECTION_ID)).toHaveLength(0);
  });

  it('集合不存在或修订链不匹配：抛 COLLECTION_NOT_FOUND / AMENDMENT_CHAIN_CONFLICT', async () => {
    const { handler } = makeHarness();

    await expect(
      handler.execute(
        withCollectionControl({ id: UNKNOWN_COLLECTION_ID, expectedVersion: '7' }),
      ),
    ).rejects.toMatchObject({ code: 'COLLECTION_NOT_FOUND' });

    await expect(
      handler.execute(
        withPreviousAmendment({ id: PREVIOUS_AMENDMENT_ID, revisionNo: 3 }),
      ),
    ).rejects.toMatchObject({ code: 'AMENDMENT_CHAIN_CONFLICT' });
  });

  it('第二条修订：revisionNo 递增并回填 previousAmendmentId', async () => {
    const { handler, repo } = makeHarness({
      version: '8',
      currentAmendmentId: PREVIOUS_AMENDMENT_ID,
      currentRevisionNo: 1,
    });

    const request = withCollectionControl({ id: COLLECTION_ID, expectedVersion: '8' });
    (request.payload as JsonObject).previousAmendment = {
      id: PREVIOUS_AMENDMENT_ID,
      revisionNo: 1,
    };

    const response = await handler.execute(request);

    expect(response.result.revisionNo).toBe(2);
    expect(response.result.previousAmendmentId).toBe(PREVIOUS_AMENDMENT_ID);

    const controlObject = response.receipt.affectedObjects.find(
      (item) => item.objectType === 'quality_sampling_collection_control',
    );
    expect(controlObject?.revisionRef.committedVersion).toBe('9');
    expect((await repo.findCollection(COLLECTION_ID))?.currentRevisionNo).toBe(2);
    expect((await repo.findCollection(COLLECTION_ID))?.currentAmendmentId).toBe(
      response.result.amendmentId,
    );
  });
});
