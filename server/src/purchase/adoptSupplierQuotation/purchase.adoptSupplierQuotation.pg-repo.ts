/**
 * purchase.adoptSupplierQuotation.pg-repo.ts —— 供应商报价采纳（commit + scopeState 状态机）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · quoteScopeState → `quoteScopeState`（K2 共享实体，写必须 patch + expectedVersion CAS）
 *   · idempotency     → `idempotency:purchase.adoptSupplierQuotation`（K1，整条 replace）
 *
 * 约定：
 *   ① commit 在单事务内完成：幂等记录写入 + 作用域状态 CAS 推进
 *   ② 业务结果用返回值（CAS 失败抛 versionConflict 属契约破坏，由 handler 转错误码）
 *   ③ created_at 由 deps.now() 赋值（JsonStore 内部使用注入的 now）
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  withTx,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  AdoptionCommit,
  AdoptionRepo,
  IdempotencyRecord,
  QuoteScopeState,
} from './purchase.adoptSupplierQuotation.handler.js';

const KIND = {
  quoteScopeState: 'quoteScopeState',
  idempotency: 'idempotency:purchase.adoptSupplierQuotation',
} as const;

interface QuoteScopeStateDoc extends QuoteScopeState {
  readonly version: string;
}

interface IdempotencyDoc extends IdempotencyRecord {
  readonly idempotencyKey: string;
}

export const createPurchaseAdoptSupplierQuotationPgRepo = definePgRepo<AdoptionRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({
      db: deps.pool,
      tenantId: deps.tenantId,
      now: deps.now,
    });

    return {
      async findIdempotencyRecord(
        idempotencyKey: string,
      ): Promise<IdempotencyRecord | undefined> {
        const row = await store.get<IdempotencyDoc>(KIND.idempotency, idempotencyKey);
        if (row === undefined) return undefined;
        return {
          fingerprint: row.doc.fingerprint,
          response: row.doc.response,
        };
      },

      async getQuoteScopeState(quoteScopeId: string): Promise<QuoteScopeState | undefined> {
        const row = await store.get<QuoteScopeStateDoc>(KIND.quoteScopeState, quoteScopeId);
        if (row === undefined) return undefined;
        const doc = row.doc;
        return {
          quoteScopeId: doc.quoteScopeId,
          purchaseOrderId: doc.purchaseOrderId,
          purchaseOrderLineId: doc.purchaseOrderLineId,
          policyRevisionId: doc.policyRevisionId,
          approvalBindingId: doc.approvalBindingId,
          activeApprovalDecisionId: doc.activeApprovalDecisionId,
          commercialRevisionId: doc.commercialRevisionId,
          quoteIds: doc.quoteIds,
          adoptedQuoteId: doc.adoptedQuoteId,
        };
      },

      async commit(entry: AdoptionCommit): Promise<void> {
        await withTx(deps.pool, async () => {
          const scopeId = entry.scopeUpdate.quoteScopeId;
          const current = await store.get<QuoteScopeStateDoc>(KIND.quoteScopeState, scopeId);
          if (current === undefined) {
            throw repoErrors.notFound('quoteScopeState', scopeId);
          }

          const expectedVersion = current.doc.version;
          const nextVersion = String(Number(expectedVersion) + 1);

          const patched = await store.patch<QuoteScopeStateDoc>(
            KIND.quoteScopeState,
            scopeId,
            expectedVersion,
            (doc) => ({
              ...doc,
              commercialRevisionId: entry.scopeUpdate.commercialRevisionId,
              adoptedQuoteId: entry.scopeUpdate.adoptedQuoteId,
              version: nextVersion,
            }),
          );

          if (patched === undefined) {
            throw repoErrors.versionConflict(
              'quoteScopeState',
              scopeId,
              expectedVersion,
              nextVersion,
            );
          }

          const idemDoc: IdempotencyDoc = {
            idempotencyKey: entry.idempotencyKey,
            fingerprint: entry.fingerprint,
            response: entry.response,
          };
          await store.put<IdempotencyDoc>(KIND.idempotency, entry.idempotencyKey, idemDoc);
        });
      },
    };
  },
);
