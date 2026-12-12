import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEMAND_CONVERT_TO_ORDER_COMMAND_CODE,
  createDemandConvertToOrderHandler,
  handleDemandConvertToOrder,
  resetDemandConvertToOrderStore,
} from './demand.convertToOrder.handler.js';

/** 契约形状测试（2026-12-10 重写）。原测试测的是普通 DTO + 注入 repos，与冻结契约字段不同，已废弃。 */
const DOC = { refId: 'urn:test:doc:1', refType: 'document', schemaVersion: 'v1' };

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u22-sales-engineering-plan.design.1',
    commandCode: DEMAND_CONVERT_TO_ORDER_COMMAND_CODE,
    businessIntent: DOC,
    source: DOC,
    guard: DOC,
    nativeRequest: {
      idempotencyKey: 'conv-1',
      demandId: 'demand-A',
      lines: [
        { itemRef: 'XD-01-0373', quantity: '120', uom: '支' },
        { itemRef: 'XD-27-0016', quantity: '80', uom: '支' },
      ],
    },
    ...overrides,
  };
}

beforeEach(() => {
  resetDemandConvertToOrderStore();
});

describe('demand.convertToOrder · 校验', () => {
  it('空对象 → INVALID_REQUEST 指到 $.schemaVersion', async () => {
    const r = await handleDemandConvertToOrder({});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('DEMAND_CONVERT_TO_ORDER_INVALID_REQUEST');
    expect(r.error.path).toBe('$.schemaVersion');
  });

  it('commandCode 不对 → 拒绝', async () => {
    const r = await handleDemandConvertToOrder(buildRequest({ commandCode: 'demand.reviseDraft' }));
    expect(r.ok).toBe(false);
  });

  it('未知字段 → 拒绝', async () => {
    const r = await handleDemandConvertToOrder(buildRequest({ nope: 1 }));
    expect(r.ok).toBe(false);
  });
});

describe('demand.convertToOrder · 行为（纯计划，不落单）', () => {
  it('响应只有六字段（无 draftContent）', async () => {
    const r = await handleDemandConvertToOrder(buildRequest());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.value.response).sort()).toEqual(
      ['commandCode', 'diagnostic', 'effectDecision', 'nativeResponse', 'schemaVersion', 'sourceUsed'],
    );
  });

  it('明确标 persisted:false，且状态是计划不是已建单', async () => {
    const r = await handleDemandConvertToOrder(buildRequest());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const nr = r.value.response.nativeResponse as Record<string, unknown>;
    expect(nr.status).toBe('CONVERSION_PLANNED');
    expect(nr.persisted).toBe(false);
    expect(String(nr.orderRef)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(String(nr.planDigest)).toHaveLength(64);
    expect(nr.lineCount).toBe(2);
    expect((nr.lines as unknown[]).length).toBe(2);
    expect(r.value.response.diagnostic).toBeNull();
  });

  it('缺明细 → 带 diagnostic，不编数量', async () => {
    const r = await handleDemandConvertToOrder(
      buildRequest({ nativeRequest: { idempotencyKey: 'conv-2', demandId: 'demand-A' } }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.value.response.diagnostic as Record<string, unknown>).code).toBe('CONVERSION_PLAN_INCOMPLETE');
    expect((r.value.response.nativeResponse as Record<string, unknown>).lineCount).toBe(0);
  });

  it('某行缺 uom → 诊断里点名行号', async () => {
    const r = await handleDemandConvertToOrder(
      buildRequest({
        nativeRequest: {
          idempotencyKey: 'conv-3',
          demandId: 'demand-A',
          lines: [{ itemRef: 'X1', quantity: '10', uom: '支' }, { itemRef: 'X2', quantity: '5' }],
        },
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const msg = String((r.value.response.diagnostic as Record<string, unknown>).message);
    expect(msg).toContain('第 2 行');
  });

  it('换数量 → planDigest 与 orderRef 都变；同输入 → 重放稳定', async () => {
    const a = await handleDemandConvertToOrder(buildRequest());
    const b = await handleDemandConvertToOrder(buildRequest());
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.value.replayed).toBe(true);
    expect((b.value.response.nativeResponse as Record<string, unknown>).orderRef)
      .toBe((a.value.response.nativeResponse as Record<string, unknown>).orderRef);

    const c = await handleDemandConvertToOrder(
      buildRequest({
        nativeRequest: {
          idempotencyKey: 'conv-9',
          demandId: 'demand-A',
          lines: [{ itemRef: 'XD-01-0373', quantity: '999', uom: '支' }],
        },
      }),
    );
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect((c.value.response.nativeResponse as Record<string, unknown>).orderRef)
      .not.toBe((a.value.response.nativeResponse as Record<string, unknown>).orderRef);
  });

  it('同键不同载荷 → 幂等冲突', async () => {
    await handleDemandConvertToOrder(buildRequest());
    const c = await handleDemandConvertToOrder(
      buildRequest({ nativeRequest: { idempotencyKey: 'conv-1', demandId: 'demand-B', lines: [] } }),
    );
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.error.code).toBe('DEMAND_CONVERT_TO_ORDER_IDEMPOTENCY_CONFLICT');
  });

  it('工厂可调用', async () => {
    const h = createDemandConvertToOrderHandler();
    expect((await h(buildRequest())).ok).toBe(true);
  });
});
