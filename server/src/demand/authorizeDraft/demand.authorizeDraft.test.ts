import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEMAND_AUTHORIZE_DRAFT_COMMAND_CODE,
  createDemandAuthorizeDraftHandler,
  handleDemandAuthorizeDraft,
  resetDemandAuthorizeDraftStore,
} from './demand.authorizeDraft.handler.js';

/** 契约形状测试（2026-12-10 重写）。原测试测的是普通 DTO + Service/Handler 分层，已废弃。 */
const DOC = { refId: 'urn:test:doc:1', refType: 'document', schemaVersion: 'v1' };
const GUARD_WITH_APPROVAL = { refId: 'urn:test:guard:1', refType: 'guard', approvalRef: 'APR-2026-001' };

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u22-sales-engineering-plan.design.1',
    commandCode: DEMAND_AUTHORIZE_DRAFT_COMMAND_CODE,
    businessIntent: DOC,
    source: DOC,
    guard: GUARD_WITH_APPROVAL,
    nativeRequest: { idempotencyKey: 'auth-1', draftId: 'draft-A' },
    ...overrides,
  };
}

beforeEach(() => {
  resetDemandAuthorizeDraftStore();
});

describe('demand.authorizeDraft · 校验', () => {
  it('空对象 → INVALID_REQUEST 指到 $.schemaVersion', async () => {
    const r = await handleDemandAuthorizeDraft({});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('DEMAND_AUTHORIZE_DRAFT_INVALID_REQUEST');
    expect(r.error.path).toBe('$.schemaVersion');
  });

  it('commandCode 不对 → 拒绝', async () => {
    const r = await handleDemandAuthorizeDraft(buildRequest({ commandCode: 'demand.reviseDraft' }));
    expect(r.ok).toBe(false);
  });

  it('未知字段 → 拒绝', async () => {
    const r = await handleDemandAuthorizeDraft(buildRequest({ extra: 1 }));
    expect(r.ok).toBe(false);
  });
});

describe('demand.authorizeDraft · 行为', () => {
  it('响应只有六字段（没有 draftContent，别抄 createDraft）', async () => {
    const r = await handleDemandAuthorizeDraft(buildRequest());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.value.response).sort()).toEqual(
      ['commandCode', 'diagnostic', 'effectDecision', 'nativeResponse', 'schemaVersion', 'sourceUsed'],
    );
    expect('draftContent' in r.value.response).toBe(false);
  });

  it('草稿 + 批准依据齐全 → DEMAND_AUTHORIZED，给出 formalDemandRef 与映射摘要', async () => {
    const r = await handleDemandAuthorizeDraft(buildRequest());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const nr = r.value.response.nativeResponse as Record<string, unknown>;
    expect(nr.status).toBe('DEMAND_AUTHORIZED');
    expect(String(nr.formalDemandRef)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(String(nr.authorizeDigest)).toHaveLength(64);
    expect(String(nr.draftToDemandMappingDigest)).toHaveLength(64);
    expect(nr.approvalRef).toBe('APR-2026-001');
    expect(r.value.response.diagnostic).toBeNull();
  });

  it('缺批准依据 → 带 diagnostic，且 status 标成 AUTHORIZED_WITH_DIAGNOSTIC（不假装完整授权）', async () => {
    const r = await handleDemandAuthorizeDraft(buildRequest({ guard: { refId: 'urn:test:guard:2', refType: 'guard' } }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const nr = r.value.response.nativeResponse as Record<string, unknown>;
    expect(nr.status).toBe('AUTHORIZED_WITH_DIAGNOSTIC');
    expect((r.value.response.diagnostic as Record<string, unknown>).code).toBe('AUTHORIZE_BASIS_INCOMPLETE');
  });

  it('换批准依据 → formalDemandRef 变（不是同一份授权结果）', async () => {
    const a = await handleDemandAuthorizeDraft(buildRequest());
    const b = await handleDemandAuthorizeDraft(
      buildRequest({
        guard: { refId: 'urn:test:guard:3', refType: 'guard', approvalRef: 'APR-2026-002' },
        nativeRequest: { idempotencyKey: 'auth-2', draftId: 'draft-A' },
      }),
    );
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect((b.value.response.nativeResponse as Record<string, unknown>).formalDemandRef)
      .not.toBe((a.value.response.nativeResponse as Record<string, unknown>).formalDemandRef);
  });

  it('同键同载荷 → 重放；同键不同载荷 → 冲突', async () => {
    const a = await handleDemandAuthorizeDraft(buildRequest());
    const b = await handleDemandAuthorizeDraft(buildRequest());
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(b.value.replayed).toBe(true);

    const c = await handleDemandAuthorizeDraft(
      buildRequest({ nativeRequest: { idempotencyKey: 'auth-1', draftId: 'draft-B' } }),
    );
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.error.code).toBe('DEMAND_AUTHORIZE_DRAFT_IDEMPOTENCY_CONFLICT');
  });

  it('工厂可调用', async () => {
    const h = createDemandAuthorizeDraftHandler();
    expect((await h(buildRequest())).ok).toBe(true);
  });
});
