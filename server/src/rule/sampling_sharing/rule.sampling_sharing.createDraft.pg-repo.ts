/**
 * rule.sampling_sharing.createDraft.pg-repo.ts
 *
 * 实现 handler 中冻结的 DraftCommandRepo 接口（单 CAS + K1 幂等）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，写必须 patch/CAS）
 *   · idempotency    → `idempotency:rule.sampling_sharing.createDraft`（K1，整条 replace）
 *
 * 约定：
 *   ① CAS 键是 doc 里的业务版本（'3'→'4'），不是行计数器
 *   ② setRuleVersion 成功返回 void；版本不匹配抛 repoErrors.versionConflict
 *   ③ 只改 version 字段，保留其它投影字段
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, repoErrors, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type { DraftCommandRepo, StoredReceipt } from './rule.sampling_sharing.createDraft.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  idempotency: 'idempotency:rule.sampling_sharing.createDraft',
} as const;

interface RuleDefinitionDoc {
  id: string;
  version: string;
  [key: string]: unknown;
}

export const createRuleSamplingSharingCreateDraftPgRepo = definePgRepo<DraftCommandRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
        const row = await store.get<StoredReceipt>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async saveReceipt(record: StoredReceipt): Promise<void> {
        await store.put(KIND.idempotency, record.idempotencyKey, record);
      },

      async getCurrentRuleVersion(ruleId: string): Promise<string | undefined> {
        const row = await store.get<RuleDefinitionDoc>(KIND.ruleDefinition, ruleId);
        return row?.doc.version;
      },

      async setRuleVersion(ruleId: string, version: string): Promise<void> {
        const current = await store.get<RuleDefinitionDoc>(KIND.ruleDefinition, ruleId);
        if (current === undefined) {
          throw repoErrors.notFound('ruleDefinition', ruleId);
        }
        const expectedVersion = current.doc.version;
        const next = await store.patch<RuleDefinitionDoc>(
          KIND.ruleDefinition,
          ruleId,
          expectedVersion,
          (doc) => ({ ...doc, version }),
        );
        if (next === undefined) {
          throw repoErrors.versionConflict('ruleDefinition', ruleId, expectedVersion, version);
        }
      },
    };
  },
);
