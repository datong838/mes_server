/**
 * delegation.grantLimited.pg-repo.ts —— 委托授予（受限）PG 仓储。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ceiling      → `delegationCeiling`（K2 共享实体：按 sourceAssignmentRevisionId 唯一，
 *                    写必须 load→打补丁→带 expectedVersion CAS，禁止整条覆盖）
 *   · delegation   → `delegation`（K1，按 api 分：`delegation:delegation.grantLimited`，整条 replace）
 *   · idempotency  → `idempotency:delegation.grantLimited`（K1，整条 replace）
 *
 * 业务约定：
 *   ① registerCeiling 用 insert 保证「只能建一次」；已存在则抛 RECORD_ALREADY_EXISTS
 *      （handler 据此返 409），不静默覆盖。
 *   ② 业务结果用返回值（getCeiling 返 undefined 表示不存在），只有基础设施/契约破坏才 throw repoErrors.*。
 *   ③ created_at 由 deps.now() 赋值（createJsonStore 内部使用 deps.now）。
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, repoErrors, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  CeilingRecord,
  DelegationRecord,
  GrantLimitedRepo,
  IdempotencyRecord,
} from './delegation.grantLimited.handler.js';

const KIND = {
  ceiling: 'delegationCeiling',
  delegation: 'delegation:delegation.grantLimited',
  idempotency: 'idempotency:delegation.grantLimited',
} as const;

export const createDelegationGrantLimitedPgRepo = definePgRepo<GrantLimitedRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async getCeiling(sourceAssignmentRevisionId: string): Promise<CeilingRecord | undefined> {
        if (typeof sourceAssignmentRevisionId !== 'string' || sourceAssignmentRevisionId.length === 0) {
          throw repoErrors.keyUnresolved('getCeiling', 'sourceAssignmentRevisionId is empty');
        }
        const row = await store.get<CeilingRecord>(KIND.ceiling, sourceAssignmentRevisionId);
        return row?.doc;
      },

      async registerCeiling(record: CeilingRecord): Promise<void> {
        if (record === null || typeof record !== 'object') {
          throw repoErrors.keyUnresolved('registerCeiling', 'record is not an object');
        }
        const key = record.sourceAssignmentRevisionId;
        if (typeof key !== 'string' || key.length === 0) {
          throw repoErrors.keyUnresolved('registerCeiling', 'sourceAssignmentRevisionId is empty');
        }
        // 唯一约束防重复授权：insert 已存在则抛 RECORD_ALREADY_EXISTS（handler 据此返 409）。
        await store.insert<CeilingRecord>(KIND.ceiling, key, record);
      },

      async getIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
        if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
          throw repoErrors.keyUnresolved('getIdempotency', 'idempotencyKey is empty');
        }
        const row = await store.get<IdempotencyRecord>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async putIdempotency(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
        if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
          throw repoErrors.keyUnresolved('putIdempotency', 'idempotencyKey is empty');
        }
        if (record === null || typeof record !== 'object') {
          throw repoErrors.keyUnresolved('putIdempotency', 'record is not an object');
        }
        await store.put<IdempotencyRecord>(KIND.idempotency, idempotencyKey, record);
      },

      async putDelegation(record: DelegationRecord): Promise<void> {
        if (record === null || typeof record !== 'object') {
          throw repoErrors.keyUnresolved('putDelegation', 'record is not an object');
        }
        const key = record.id;
        if (typeof key !== 'string' || key.length === 0) {
          throw repoErrors.keyUnresolved('putDelegation', 'id is empty');
        }
        await store.put<DelegationRecord>(KIND.delegation, key, record);
      },

      async listDelegations(): Promise<readonly DelegationRecord[]> {
        const rows = await store.list<DelegationRecord>(KIND.delegation);
        return rows.map((row) => row.doc);
      },
    };
  },
);
