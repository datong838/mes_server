import { describe, expect, it } from 'vitest';

import {
  InMemoryCreateDraftRepo,
  SCHEMA_VERSION,
  createCreateDraftHandler,
  parseCreateDraftRequest,
  type CreateDraftHandler,
  type CreateDraftResponse,
  type DeliveryNoticeError,
} from './delivery.notice.createDraft.handler.js';

type HandlerResult = Awaited<ReturnType<CreateDraftHandler>>;

const FIXED_NOW = new Date('2024-05-01T12:00:00.000Z');

const POLICY_REVISION_ID = '11111111-1111-4111-8111-111111111111';
const SOURCE_DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';

function makeHandler(): { handler: CreateDraftHandler; repo: InMemoryCreateDraftRepo } {
  const repo = new InMemoryCreateDraftRepo();
  const handler = createCreateDraftHandler({ repo, now: () => FIXED_NOW });
  return { handler, repo };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-notice-draft-0001',
    policyRevisionId: POLICY_REVISION_ID,
    sourceContext: { id: SOURCE_DOCUMENT_ID, committedVersion: '3' },
    reason: '客户要求提前一天到货，生成通知草稿',
    body: { noticeType: 'delivery_delay', lines: [] },
    ...overrides,
  };
}

function unwrap(result: HandlerResult): CreateDraftResponse {
  if (!result.ok) {
    throw new Error(`expected ok, received ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function unwrapError(result: HandlerResult): DeliveryNoticeError {
  if (result.ok) {
    throw new Error('expected an error result, received ok');
  }
  return result.error;
}

describe('delivery.notice.createDraft', () => {
  it('正常路径：创建草稿并返回符合冻结契约的回执', async () => {
    const { handler, repo } = makeHandler();

    const response = unwrap(await handler(validRequest()));

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.replayed).toBe(false);
    expect(response.completedAt).toBe('2024-05-01T12:00:00.000Z');
    expect(response.receiptId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(response.snapshotId).toMatch(/^[0-9a-f-]{36}$/i);

    expect(response.result.disposition).toBe('draft_saved');
    expect(response.result.noticeIds).toEqual([]);
    expect(response.result.createdClosureIds).toEqual([]);
    expect(response.result.carryoverIds).toEqual([]);
    expect(response.result.sourceNoticeVersions).toEqual([]);
    expect(response.result.newNoticeLineIds).toEqual([]);
    expect(response.result.changeId).toBeNull();
    expect(response.result.customerEligibilityArchive).toBeNull();
    expect(response.result.orderCommitmentChanged).toBe(false);
    expect(response.result.inventoryEffect).toBe('none');
    expect(response.result.externalMessagesSent).toBe(false);
    expect(response.result.newDraftId).not.toBe(response.result.draftRevisionId);

    expect(repo.draftCount).toBe(1);
    expect(repo.idempotencyCount).toBe(1);
  });

  it('参数非法：非对象入参被拒绝', async () => {
    const { handler } = makeHandler();

    const error = unwrapError(await handler(null));

    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.issues[0]?.path).toBe('$');
  });

  it('参数非法：缺少 reason / 非法 uuid / 未知属性均返回字段级错误码', async () => {
    const { handler } = makeHandler();

    const missingReason = validRequest();
    delete missingReason.reason;
    const errorMissing = unwrapError(await handler(missingReason));
    expect(errorMissing.code).toBe('INVALID_ARGUMENT');
    expect(errorMissing.issues.some((issue) => issue.path === '$.reason')).toBe(true);

    const errorUuid = unwrapError(await handler(validRequest({ policyRevisionId: 'not-a-uuid' })));
    expect(errorUuid.code).toBe('INVALID_ARGUMENT');
    expect(errorUuid.issues.some((issue) => issue.path === '$.policyRevisionId')).toBe(true);

    const errorExtra = unwrapError(await handler(validRequest({ unexpectedField: true })));
    expect(errorExtra.code).toBe('INVALID_ARGUMENT');
    expect(errorExtra.issues.some((issue) => issue.path === '$.unexpectedField')).toBe(true);

    const parseResult = parseCreateDraftRequest(validRequest({ body: 'oops' }));
    expect(parseResult.ok).toBe(false);
  });

  it('参数非法：schemaVersion 不匹配返回 UNSUPPORTED_SCHEMA_VERSION', async () => {
    const { handler } = makeHandler();

    const error = unwrapError(await handler(validRequest({ schemaVersion: 'u21-delivery-notice.design.0' })));

    expect(error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
    expect(error.issues.some((issue) => issue.path === '$.schemaVersion')).toBe(true);
  });

  it('重复提交：相同 idempotencyKey + 相同报文返回完全相同的回执（幂等）', async () => {
    const { handler, repo } = makeHandler();

    const first = unwrap(await handler(validRequest()));
    const second = unwrap(await handler(validRequest()));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.completedAt).toBe(first.completedAt);
    expect(second.result.newDraftId).toBe(first.result.newDraftId);
    expect(second.result.draftRevisionId).toBe(first.result.draftRevisionId);

    expect(repo.draftCount).toBe(1);
    expect(repo.idempotencyCount).toBe(1);
  });

  it('重复提交：相同 idempotencyKey 但报文不同返回 IDEMPOTENCY_KEY_CONFLICT', async () => {
    const { handler } = makeHandler();

    unwrap(await handler(validRequest()));
    const error = unwrapError(await handler(validRequest({ reason: '换了理由的重复提交' })));

    expect(error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(error.issues.some((issue) => issue.path === '$.idempotencyKey')).toBe(true);
  });

  it('同一 policyRevision + 源单据下换幂等键：复用草稿 id、推进 revision', async () => {
    const { handler, repo } = makeHandler();

    const first = unwrap(await handler(validRequest()));
    const second = unwrap(await handler(validRequest({ idempotencyKey: 'idem-notice-draft-0002' })));

    expect(second.result.newDraftId).toBe(first.result.newDraftId);
    expect(second.result.draftRevisionId).not.toBe(first.result.draftRevisionId);
    expect(second.receiptId).not.toBe(first.receiptId);

    expect(repo.draftCount).toBe(1);
    expect(repo.idempotencyCount).toBe(2);
  });
});
