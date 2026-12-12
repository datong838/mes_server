import { describe, expect, it, beforeEach } from 'vitest';
import {
  DEMAND_CREATE_DRAFT_COMMAND_CODE,
  DEMAND_CREATE_DRAFT_SCHEMA_VERSION,
  DemandCreateDraftRepo,
  createDemandCreateDraftHandler,
  handleDemandCreateDraft,
  resetDemandCreateDraftStore,
  validateDemandCreateDraftRequest,
} from './demand.createDraft.handler.js';

/**
 * 契约形状测试（2026-12-10 重写）。
 * 原测试测的是普通 DTO（tenantId/requesterId/title/priority）——那套实现与
 * cloud/contracts/schemas/demand.createDraft.*.json 的冻结契约字段完全不同，已废弃。
 */

const DOC = { refId: 'urn:test:doc:1', refType: 'document', schemaVersion: 'v1' };

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: DEMAND_CREATE_DRAFT_SCHEMA_VERSION,
    commandCode: DEMAND_CREATE_DRAFT_COMMAND_CODE,
    businessIntent: DOC,
    source: DOC,
    guard: DOC,
    nativeRequest: { idempotencyKey: 'key-1', quantity: '300' },
    ...overrides,
  };
}

beforeEach(() => {
  resetDemandCreateDraftStore();
});

describe('demand.createDraft · 入参校验（冻结契约）', () => {
  it('空对象 → 报 INVALID_REQUEST 并指出 $.schemaVersion', () => {
    let caught: unknown;
    try {
      validateDemandCreateDraftRequest({});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('$.schemaVersion');
  });

  it('commandCode 不对 → 拒绝', () => {
    expect(() => validateDemandCreateDraftRequest(buildRequest({ commandCode: 'demand.other' })))
      .toThrow(/commandCode/);
  });

  it('多一个未知字段 → 拒绝（additionalProperties: false）', () => {
    expect(() => validateDemandCreateDraftRequest(buildRequest({ extra: 1 })))
      .toThrow(/not allowed/);
  });

  it('document.ref 为空对象 → 拒绝（必须非空引用）', () => {
    expect(() => validateDemandCreateDraftRequest(buildRequest({ source: {} })))
      .toThrow(/non-empty document reference/);
  });

  it('幂等键是空白串 → 拒绝', () => {
    expect(() => validateDemandCreateDraftRequest(buildRequest({ nativeRequest: { idempotencyKey: '   ' } })))
      .toThrow(/idempotencyKey/);
  });
});

describe('demand.createDraft · 行为', () => {
  it('合法入参 → 返回契约形状响应（draftContent 六个字段齐全）', async () => {
    const result = await handleDemandCreateDraft(buildRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { response, replayed } = result.value;
    expect(replayed).toBe(false);
    expect(response.commandCode).toBe('demand.createDraft');
    expect(response.effectDecision).toBe('allowed_domain_effect');
    expect(response.diagnostic).toBeNull();
    expect(response.draftContent.contentContractCode).toBe('chain436-draft-content/demand.1');
    expect(response.draftContent.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.draftContent.draftId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(response.draftContent.draftRevisionId).not.toBe(response.draftContent.draftId);
    expect(response.sourceUsed).toEqual(DOC);
  });

  it('同一幂等键 + 同载荷 → 重放，draftId 不变', async () => {
    const first = await handleDemandCreateDraft(buildRequest());
    const second = await handleDemandCreateDraft(buildRequest());
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.replayed).toBe(true);
    expect(second.value.response.draftContent.draftId).toBe(first.value.response.draftContent.draftId);
  });

  it('同一幂等键 + 不同载荷 → 幂等冲突', async () => {
    await handleDemandCreateDraft(buildRequest());
    const conflict = await handleDemandCreateDraft(
      buildRequest({ nativeRequest: { idempotencyKey: 'key-1', quantity: '999' } }),
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('DEMAND_CREATE_DRAFT_IDEMPOTENCY_CONFLICT');
    expect(conflict.error.path).toBe('$.nativeRequest');
  });

  it('没有幂等键 → 按内容摘要定位，同内容仍重放', async () => {
    const noKey = buildRequest({ nativeRequest: { quantity: '300' } });
    const first = await handleDemandCreateDraft(noKey);
    const second = await handleDemandCreateDraft(noKey);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.replayed).toBe(true);
    expect(first.value.idempotencyKey.startsWith('content:')).toBe(true);
  });

  it('注入独立 repo 时互不干扰（不落业务表，仅内存）', async () => {
    const repo = new DemandCreateDraftRepo();
    const handler = createDemandCreateDraftHandler({ repo });
    await handler(buildRequest());
    expect(repo.size()).toBe(1);
    expect(createDemandCreateDraftHandler({ repo: new DemandCreateDraftRepo() })).toBeTypeOf('function');
  });
});
