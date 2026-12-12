import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEMAND_IMPORT_PREVIEW_COMMAND_CODE,
  handleDemandImportPreview,
  resetDemandImportPreviewStore,
  createDemandImportPreviewHandler,
} from './demand.importPreview.handler.js';

/**
 * 契约形状测试（2026-12-10 重写）。
 * 原测试测的是普通 DTO（tenantId/fileName/rows[]），与冻结契约字段不同，已废弃。
 */
const DOC = { refId: 'urn:test:doc:1', refType: 'document', schemaVersion: 'v1' };

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u22-sales-engineering-plan.design.1',
    commandCode: DEMAND_IMPORT_PREVIEW_COMMAND_CODE,
    businessIntent: DOC,
    source: DOC,
    guard: DOC,
    nativeRequest: { idempotencyKey: 'imp-1', fileRef: 'MY-4ROWS-R2' },
    ...overrides,
  };
}

beforeEach(() => {
  resetDemandImportPreviewStore();
});

describe('demand.importPreview · 校验', () => {
  it('空对象 → 指出 $.schemaVersion', async () => {
    const r = await handleDemandImportPreview({});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('DEMAND_IMPORT_PREVIEW_INVALID_REQUEST');
    expect(r.error.path).toBe('$.schemaVersion');
  });

  it('commandCode 不是 importPreview → 拒绝', async () => {
    const r = await handleDemandImportPreview(buildRequest({ commandCode: 'demand.createDraft' }));
    expect(r.ok).toBe(false);
  });

  it('未知字段 → 拒绝', async () => {
    const r = await handleDemandImportPreview(buildRequest({ extra: true }));
    expect(r.ok).toBe(false);
  });
});

describe('demand.importPreview · 行为', () => {
  it('合法入参 → 六字段响应，effectDecision 是 diagnostic_record_only（预览不改正式数据）', async () => {
    const r = await handleDemandImportPreview(buildRequest());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const { response } = r.value;
    expect(response.commandCode).toBe('demand.importPreview');
    expect(response.effectDecision).toBe('diagnostic_record_only');
    expect(response.diagnostic).toBeNull();
    expect(Object.keys(response).sort()).toEqual(
      ['commandCode', 'diagnostic', 'effectDecision', 'nativeResponse', 'schemaVersion', 'sourceUsed'],
    );
    const nr = response.nativeResponse as Record<string, unknown>;
    expect(nr.status).toBe('PREVIEW_GENERATED');
    expect(nr.formalDemandCreated).toBe(false);
    expect(String(nr.previewBatchId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('同键同载荷 → 重放，previewBatchId 不变', async () => {
    const a = await handleDemandImportPreview(buildRequest());
    const b = await handleDemandImportPreview(buildRequest());
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.value.replayed).toBe(true);
    expect((b.value.response.nativeResponse as Record<string, unknown>).previewBatchId)
      .toBe((a.value.response.nativeResponse as Record<string, unknown>).previewBatchId);
  });

  it('同键不同载荷 → 幂等冲突', async () => {
    await handleDemandImportPreview(buildRequest());
    const c = await handleDemandImportPreview(buildRequest({ nativeRequest: { idempotencyKey: 'imp-1', fileRef: 'OTHER' } }));
    expect(c.ok).toBe(false);
    if (c.ok) return;
    expect(c.error.code).toBe('DEMAND_IMPORT_PREVIEW_IDEMPOTENCY_CONFLICT');
  });

  it('注入独立 repo 时互不干扰', async () => {
    const h = createDemandImportPreviewHandler();
    const r = await h(buildRequest());
    expect(r.ok).toBe(true);
  });
});
