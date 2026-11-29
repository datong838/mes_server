/**
 * purchase.adoptSupplierQuotation.pg-repo.test.ts —— 真库测试（commit + scopeState 状态机）。
 *
 * 断言：
 *   ① 正常路径：commit 推进作用域状态并写入幂等记录
 *   ② 参数非法/不存在：commit 抛 PgRepoError（QUOTESCOPESTATE_NOT_FOUND）
 *   ③ 重复提交（幂等）：同 key 再 commit 覆盖幂等记录，findIdempotencyRecord 读回最新
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createPurchaseAdoptSupplierQuotationPgRepo } from './purchase.adoptSupplierQuotation.pg-repo.js';
import type {
  AdoptionCommit,
  AdoptSupplierQuotationResponse,
  QuoteScopeState,
} from './purchase.adoptSupplierQuotation.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[adoptSupplierQuotation.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_SCOPE = 'quoteScopeState';
const KIND_IDEM = 'idempotency:purchase.adoptSupplierQuotation';

const SCOPE_ID = '11111111-1111-4111-8111-111111111111';

function makeScopeDoc(overrides: Partial<QuoteScopeState & { version: string }> = {}) {
  return {
    quoteScopeId: SCOPE_ID,
    purchaseOrderId: '22222222-2222-4222-8222-222222222201',
    purchaseOrderLineId: '22222222-2222-4222-8222-222222222202',
    policyRevisionId: '22222222-2222-4222-8222-222222222203',
    approvalBindingId: '22222222-2222-4222-8222-222222222204',
    activeApprovalDecisionId: '22222222-2222-4222-8222-222222222205',
    commercialRevisionId: '22222222-2222-4222-8222-222222222206',
    quoteIds: ['22222222-2222-4222-8222-222222222207'],
    adoptedQuoteId: null,
    version: '1',
    ...overrides,
  };
}

function makeResponse(quoteId: string): AdoptSupplierQuotationResponse {
  return {
    schemaVersion: 'u21-supplier-quotation.design.1',
    receiptId: '33333333-3333-4333-8333-333333333301',
    snapshotId: '33333333-3333-4333-8333-333333333302',
    completedAt: NOW.toISOString(),
    replayed: false,
    result: {
      quoteScopeId: SCOPE_ID,
      purchaseOrderId: '22222222-2222-4222-8222-222222222201',
      purchaseOrderLineId: '22222222-2222-4222-8222-222222222202',
      quoteId,
      policyRevisionId: '22222222-2222-4222-8222-222222222203',
      approvalBindingId: '22222222-2222-4222-8222-222222222204',
      activeApprovalDecisionId: '22222222-2222-4222-8222-222222222205',
      previousCommercialRevisionId: '22222222-2222-4222-8222-222222222206',
      commercialRevisionId: '22222222-2222-4222-8222-222222222208',
      pricingQuantity: '10.0000',
      sourceContextId: '33333333-3333-4333-8333-333333333303',
      targetScopeId: SCOPE_ID,
      commercialImpactId: '33333333-3333-4333-8333-333333333304',
      reason: 'lowest price',
    },
  };
}

function makeCommit(quoteId: string, idempotencyKey: string): AdoptionCommit {
  return {
    idempotencyKey,
    fingerprint: 'f'.repeat(64),
    response: makeResponse(quoteId),
    scopeUpdate: {
      quoteScopeId: SCOPE_ID,
      commercialRevisionId: '22222222-2222-4222-8222-222222222208',
      adoptedQuoteId: quoteId,
    },
  };
}

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createPurchaseAdoptSupplierQuotationPgRepo>;

describe('adoptSupplierQuotation pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createPurchaseAdoptSupplierQuotationPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
        [TENANT_ID, KIND_SCOPE, KIND_IDEM],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
      [TENANT_ID, KIND_SCOPE, KIND_IDEM],
    );
  });

  it('正常路径：commit 推进作用域状态并写入幂等记录', async () => {
    await store.insert(KIND_SCOPE, SCOPE_ID, makeScopeDoc());

    const quoteId = '22222222-2222-4222-8222-222222222207';
    await repo.commit(makeCommit(quoteId, 'idem-adopt-1'));

    const state = await repo.getQuoteScopeState(SCOPE_ID);
    expect(state).toBeDefined();
    expect(state?.adoptedQuoteId).toBe(quoteId);
    expect(state?.commercialRevisionId).toBe('22222222-2222-4222-8222-222222222208');

    const idem = await repo.findIdempotencyRecord('idem-adopt-1');
    expect(idem).toBeDefined();
    expect(idem?.fingerprint).toBe('f'.repeat(64));
    expect(idem?.response.result.quoteId).toBe(quoteId);
  });

  it('参数非法/不存在：commit 抛 PgRepoError（QUOTESCOPESTATE_NOT_FOUND）', async () => {
    const commit = makeCommit('22222222-2222-4222-8222-222222222207', 'idem-adopt-missing');
    await expect(repo.commit(commit)).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commit(commit)).rejects.toMatchObject({
      code: 'QUOTESCOPESTATE_NOT_FOUND',
    });

    expect(await repo.getQuoteScopeState(SCOPE_ID)).toBeUndefined();
    expect(await repo.findIdempotencyRecord('idem-adopt-missing')).toBeUndefined();
  });

  it('重复提交（幂等）：同 key 再 commit 覆盖幂等记录，读回最新', async () => {
    await store.insert(KIND_SCOPE, SCOPE_ID, makeScopeDoc());

    const firstQuote = '22222222-2222-4222-8222-222222222207';
    await repo.commit(makeCommit(firstQuote, 'idem-adopt-dup'));
    const first = await repo.findIdempotencyRecord('idem-adopt-dup');
    expect(first?.response.result.quoteId).toBe(firstQuote);

    const secondQuote = '22222222-2222-4222-8222-222222222209';
    await repo.commit(makeCommit(secondQuote, 'idem-adopt-dup'));
    const second = await repo.findIdempotencyRecord('idem-adopt-dup');
    expect(second?.response.result.quoteId).toBe(secondQuote);

    const state = await repo.getQuoteScopeState(SCOPE_ID);
    expect(state?.adoptedQuoteId).toBe(secondQuote);
  });
});
