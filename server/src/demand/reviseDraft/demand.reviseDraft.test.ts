import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEMAND_REVISE_DRAFT_COMMAND_CODE,
  createDemandReviseDraftHandler,
  handleDemandReviseDraft,
  resetDemandReviseDraftStore,
} from './demand.reviseDraft.handler.js';

/** 契约形状测试（2026-12-10 重写）。原测试测的是普通 DTO，与冻结契约字段不同，已废弃。 */
const DOC = { refId: 'urn:test:doc:1', refType: 'document', schemaVersion: 'v1' };

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u22-sales-engineering-plan.design.1',
    commandCode: DEMAND_REVISE_DRAFT_COMMAND_CODE,
    businessIntent: DOC,
    source: DOC,
    guard: DOC,
    nativeRequest: { idempotencyKey: 'rev-1', draftId: 'draft-A', quantity: '300' },
    ...overrides,
  };
}

beforeEach(() => {
  resetDemandReviseDraftStore();
});

describe('demand.reviseDraft · 校验', () => {
  it('空对象 → INVALID_REQUEST 指到 $.schemaVersion', async () => {
    const r = await handleDemandReviseDraft({});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('DEMAND_REVISE_DRAFT_INVALID_REQUEST');
    expect(r.error.path).toBe('$.schemaVersion');
  });

  it('commandCode 不是 reviseDraft → 拒绝', async () => {
    const r = await handleDemandReviseDraft(buildRequest({ commandCode: 'demand.createDraft' }));
    expect(r.ok).toBe(false);
  });

  it('未知字段 → 拒绝', async () => {
    const r = await handleDemandReviseDraft(buildRequest({ zzz: 1 }));
    expect(r.ok).toBe(false);
  });
});

describe('demand.reviseDraft · 行为', () => {
  it('给了基础草稿 → 响应七字段齐全，draftId 随基准草稿稳定，revision 换新', async () => {
    const r = await handleDemandReviseDraft(buildRequest());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { response } = r.value;
    expect(response.commandCode).toBe('demand.reviseDraft');
    expect(response.effectDecision).toBe('allowed_domain_effect');
    expect(response.diagnostic).toBeNull();
    expect(Object.keys(response).sort()).toEqual(
      ['commandCode', 'diagnostic', 'draftContent', 'effectDecision', 'nativeResponse', 'schemaVersion', 'sourceUsed'],
    );
    expect(response.draftContent.contentContractCode).toBe('chain436-draft-content/demand.1');
    const nr = response.nativeResponse as Record<string, unknown>;
    expect(nr.status).toBe('DRAFT_REVISED');
    expect(nr.replacedWholeContent).toBe(true);
    expect(nr.draftId).toBe(response.draftContent.draftId);
  });

  it('同一基准草稿、不同内容 → draftId 不变但 draftRevisionId 变', async () => {
    const a = await handleDemandReviseDraft(buildRequest());
    const b = await handleDemandReviseDraft(
      buildRequest({ nativeRequest: { idempotencyKey: 'rev-2', draftId: 'draft-A', quantity: '500' } }),
    );
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.value.response.draftContent.draftId).toBe(a.value.response.draftContent.draftId);
    expect(b.value.response.draftContent.draftRevisionId).not.toBe(a.value.response.draftContent.draftRevisionId);
    expect(b.value.response.draftContent.contentDigest).not.toBe(a.value.response.draftContent.contentDigest);
  });

  it('没给基础草稿 → 仍可用，但 diagnostic 明确说"不能当作原草稿的延续"', async () => {
    const r = await handleDemandReviseDraft(buildRequest({ nativeRequest: { idempotencyKey: 'rev-3' } }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.response.diagnostic).not.toBeNull();
    expect((r.value.response.diagnostic as Record<string, unknown>).code).toBe('BASE_DRAFT_NOT_PROVIDED');
  });

  it('同键同载荷 → 重放；同键不同载荷 → 冲突', async () => {
    const a = await handleDemandReviseDraft(buildRequest());
    const b = await handleDemandReviseDraft(buildRequest());
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(b.value.replayed).toBe(true);

    const c = await handleDemandReviseDraft(
      buildRequest({ nativeRequest: { idempotencyKey: 'rev-1', draftId: 'draft-A', quantity: '999' } }),
    );
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.error.code).toBe('DEMAND_REVISE_DRAFT_IDEMPOTENCY_CONFLICT');
  });

  it('工厂可注入独立 repo', async () => {
    const h = createDemandReviseDraftHandler();
    expect(h).toBeTypeOf('function');
    expect((await h(buildRequest())).ok).toBe(true);
  });
});
