/**
 * rule.partitionCapacity.createDraft.pg-repo.ts —— 尖兵②（单 CAS）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，写必须 patch）
 *     —— countVariance 也读它，两边共用同一版本序列
 *   · idempotency    → `idempotency:rule.partitionCapacity.createDraft`（K1，整条 replace）
 *
 * `compareAndSwapVersion` 的三点约定：
 *   ① CAS 键是 **doc 里的业务版本**（'3'→'4'），不是行计数器
 *   ② 成功返回 true，版本不匹配返回 false（handler 据此返 VERSION_CONFLICT，不抛异常）
 *   ③ 只改 version 字段，保留 parameterFamily 等其它投影的字段
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  CreateDraftRepo,
  IdempotencyRecord,
  RuleDefinitionRecord,
} from './rule.partitionCapacity.createDraft.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  idempotency: 'idempotency:rule.partitionCapacity.createDraft',
} as const;

export const createRulePartitionCapacityCreateDraftPgRepo = definePgRepo<CreateDraftRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async getDefinition(id: string): Promise<RuleDefinitionRecord | undefined> {
        const row = await store.get<RuleDefinitionRecord>(KIND.ruleDefinition, id);
        return row?.doc;
      },

      async compareAndSwapVersion(
        id: string,
        expectedVersion: string,
        nextVersion: string,
      ): Promise<boolean> {
        const next = await store.patch<RuleDefinitionRecord>(
          KIND.ruleDefinition,
          id,
          expectedVersion,
          (current) => ({ ...current, version: nextVersion }),
        );
        return next !== undefined;
      },

      async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
        const row = await store.get<IdempotencyRecord>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async putIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
        await store.put(KIND.idempotency, record.idempotencyKey, record);
      },
    };
  },
);
