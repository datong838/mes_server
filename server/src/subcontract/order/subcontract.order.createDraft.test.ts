import { describe, expect, it } from 'vitest';
import {
  CREATE_DRAFT_SCHEMA_VERSION,
  InMemoryDraftOrderRepo,
  SubcontractOrderError,
  createDraft,
  handleCreateDraft,
  type CreateDraftResponse,
} from './subcontract.order.createDraft.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fixedClock = (): Date => new Date('2024-05-01T08:00:00.000Z');

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    idempotencyKey: 'subcontract-order-draft-0001',
    body: {
      orderNo: 'SO-2024-0001',
      customerId: 'CUST-001',
      contractNo: 'CT-2024-0007',
      remark: '外协首单试样',
      items: [{ materialId: 'MAT-001', quantity: 10, unit: 'PCS' }],
    },
    sourceContext: {
      docType: 'subcontract.order.request',
      docId: 'DOC-20240501-0001',
      docVersion: '3',
    },
    ...overrides,
  };
}

function captureError(action: () => unknown): SubcontractOrderError {
  try {
    action();
  } catch (error) {
    if (error instanceof SubcontractOrderError) {
      return error;
    }
    throw error;
  }
  throw new Error('预期抛出 SubcontractOrderError，但函数正常返回');
}

function expectValidResponse(response: CreateDraftResponse): void {
  expect(response.schemaVersion).toBe(CREATE_DRAFT_SCHEMA_VERSION);
  expect(response.replayed).toBe(false);
  expect(response.completedAt.endsWith('Z')).toBe(true);
  expect(UUID_PATTERN.test(response.receiptId)).toBe(true);
  expect(UUID_PATTERN.test(response.snapshotId)).toBe(true);
  expect(response.result.state).toBe('draft');
  expect(response.result.formalCreated).toBe(false);
  expect(UUID_PATTERN.test(response.result.draftId)).toBe(true);
  expect(UUID_PATTERN.test(response.result.revisionId)).toBe(true);
  // response schema: additionalProperties = false，且 required 字段齐全
  expect(Object.keys(response).sort()).toEqual([
    'completedAt',
    'receiptId',
    'replayed',
    'result',
    'schemaVersion',
    'snapshotId',
  ]);
  expect(Object.keys(response.result).sort()).toEqual([
    'draftId',
    'formalCreated',
    'revisionId',
    'state',
    'version',
  ]);
}

describe('subcontract.order.createDraft', () => {
  it('正常路径：按冻结契约创建草稿并返回回执', () => {
    const repo = new InMemoryDraftOrderRepo();

    const response = createDraft(baseRequest(), { repo, clock: fixedClock });

    expectValidResponse(response);
    expect(response.result.version).toBe('1');
    expect(response.completedAt).toBe('2024-05-01T08:00:00.000Z');
    expect(repo.size()).toBe(1);

    const stored = repo.findByIdempotencyKey('subcontract-order-draft-0001');
    expect(stored).toBeDefined();
    expect(stored?.draftId).toBe(response.result.draftId);
    expect(stored?.snapshotId).toBe(response.snapshotId);
    expect(stored?.createdAt).toBe('2024-05-01T08:00:00.000Z');
  });

  it('参数非法：缺少 idempotencyKey / 未定义字段 / schemaVersion 错误时返回 INVALID_REQUEST', () => {
    const repo = new InMemoryDraftOrderRepo();

    const missingKey = baseRequest();
    delete missingKey.idempotencyKey;
    const error1 = captureError(() => createDraft(missingKey, { repo, clock: fixedClock }));
    expect(error1.code).toBe('INVALID_REQUEST');
    expect(error1.status).toBe(400);

    const extraField = baseRequest({ unknownField: true });
    const error2 = captureError(() => createDraft(extraField, { repo, clock: fixedClock }));
    expect(error2.code).toBe('INVALID_REQUEST');

    const badSchema = baseRequest({ schemaVersion: 'u21-material-conversion-draft.0' });
    const error3 = captureError(() => createDraft(badSchema, { repo, clock: fixedClock }));
    expect(error3.code).toBe('INVALID_REQUEST');
    expect(error3.message).toContain('schemaVersion');

    // body / sourceContext 校验
    const badBody = baseRequest({ body: { items: 'not-an-array' } });
    expect(captureError(() => createDraft(badBody, { repo, clock: fixedClock })).code).toBe('INVALID_REQUEST');

    const badRef = baseRequest({ sourceContext: { docType: 'subcontract.order.request' } });
    expect(captureError(() => createDraft(badRef, { repo, clock: fixedClock })).code).toBe('INVALID_REQUEST');

    // 非法入参不得落库
    expect(repo.size()).toBe(0);
  });

  it('重复提交（幂等）：同一幂等键与报文复用同一草稿，不重复落库', () => {
    const repo = new InMemoryDraftOrderRepo();

    const first = createDraft(baseRequest(), { repo, clock: fixedClock });
    const second = createDraft(baseRequest(), {
      repo,
      clock: () => new Date('2024-05-01T09:30:00.000Z'),
    });

    expectValidResponse(second);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.revisionId).toBe(first.result.revisionId);
    expect(second.result.version).toBe(first.result.version);
    expect(second.snapshotId).toBe(first.snapshotId);
    // 每次提交签发独立回执，但草稿本身不新建
    expect(second.receiptId).not.toBe(first.receiptId);
    expect(second.completedAt).toBe('2024-05-01T09:30:00.000Z');
    expect(repo.size()).toBe(1);
  });

  it('重复提交（冲突）：同一幂等键但报文不同返回 IDEMPOTENCY_KEY_REUSED(409)', () => {
    const repo = new InMemoryDraftOrderRepo();
    createDraft(baseRequest(), { repo, clock: fixedClock });

    const changed = baseRequest({
      body: {
        orderNo: 'SO-2024-0002',
        customerId: 'CUST-001',
        items: [{ materialId: 'MAT-002', quantity: 5, unit: 'PCS' }],
      },
    });
    const error = captureError(() => createDraft(changed, { repo, clock: fixedClock }));

    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.status).toBe(409);
    expect(repo.size()).toBe(1);
  });

  it('handler 包装：成功返回 ok=true，校验失败映射为结构化错误码', () => {
    const repo = new InMemoryDraftOrderRepo();

    const success = handleCreateDraft(baseRequest(), { repo, clock: fixedClock });
    expect(success.ok).toBe(true);
    if (success.ok) {
      expectValidResponse(success.value);
    }

    const failure = handleCreateDraft({ schemaVersion: CREATE_DRAFT_SCHEMA_VERSION });
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.error.code).toBe('INVALID_REQUEST');
      expect(failure.error.status).toBe(400);
    }
  });
});
