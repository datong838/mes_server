/**
 * rule.interestCommission.createDraft.pg-repo.ts —— 利息佣金规则草稿创建（单 CAS + K1 幂等）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，写必须 patch）
 *   · ruleRevisionControl → `ruleRevisionControl`（K2 共享实体，写必须 patch）
 *   · idempotency → `idempotency:rule.interestCommission.createDraft`（K1，整条 replace）
 *
 * 约定：
 *   ① CAS 键是 doc 里的业务版本（'3'→'4'），不是行计数器
 *   ② 业务结果用返回值（CAS 返 boolean / Record），不抛异常
 *   ③ 只有基础设施/契约破坏才 throw repoErrors.*
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, repoErrors, withTx, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  CreateDraftRepo,
  RuleControlRecord,
  StoredDraft,
} from './rule.interestCommission.createDraft.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  ruleRevisionControl: 'ruleRevisionControl',
  idempotency: 'idempotency:rule.interestCommission.createDraft',
} as const;

interface RuleDefinitionDoc {
  id: string;
  version: string;
  [key: string]: unknown;
}

interface RuleRevisionControlDoc {
  id: string;
  ruleId: string;
  controlObjectId: string;
  version: string;
  [key: string]: unknown;
}

export const createRuleInterestCommissionCreateDraftPgRepo = definePgRepo<CreateDraftRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findDraftByIdempotencyKey(idempotencyKey: string): Promise<StoredDraft | undefined> {
        if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
          throw repoErrors.keyUnresolved('findDraftByIdempotencyKey', 'empty idempotencyKey');
        }
        const row = await store.get<StoredDraft>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async getRuleControl(ruleId: string): Promise<RuleControlRecord | undefined> {
        if (typeof ruleId !== 'string' || ruleId.length === 0) {
          throw repoErrors.keyUnresolved('getRuleControl', 'empty ruleId');
        }
        const row = await store.get<RuleRevisionControlDoc>(KIND.ruleRevisionControl, ruleId);
        if (row === undefined) return undefined;
        const doc = row.doc;
        return {
          ruleId: doc.ruleId,
          controlObjectId: doc.controlObjectId,
          version: doc.version,
        };
      },

      async commitDraft(record: StoredDraft, expectedVersion: string): Promise<void> {
        if (record === null || typeof record !== 'object') {
          throw repoErrors.keyUnresolved('commitDraft', 'record missing');
        }
        if (typeof record.idempotencyKey !== 'string' || record.idempotencyKey.length === 0) {
          throw repoErrors.keyUnresolved('commitDraft', 'empty idempotencyKey');
        }
        if (typeof record.ruleId !== 'string' || record.ruleId.length === 0) {
          throw repoErrors.keyUnresolved('commitDraft', 'empty ruleId');
        }
        if (typeof expectedVersion !== 'string' || expectedVersion.length === 0) {
          throw repoErrors.keyUnresolved('commitDraft', 'empty expectedVersion');
        }

        const nextVersion = record.ruleVersion;

        await withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          // ① 幂等记录（K1，整条 replace）
          await txStore.put<StoredDraft>(KIND.idempotency, record.idempotencyKey, record);

          // ② 规则定义（K2，CAS 推进业务版本）
          const defNext = await txStore.patch<RuleDefinitionDoc>(
            KIND.ruleDefinition,
            record.ruleId,
            expectedVersion,
            (current) => ({ ...current, version: nextVersion }),
          );
          if (defNext === undefined) {
            throw repoErrors.versionConflict(
              'ruleDefinition',
              record.ruleId,
              expectedVersion,
              nextVersion,
            );
          }

          // ③ 规则修订控制（K2，CAS 推进业务版本）
          const ctrlNext = await txStore.patch<RuleRevisionControlDoc>(
            KIND.ruleRevisionControl,
            record.ruleId,
            expectedVersion,
            (current) => ({ ...current, version: nextVersion }),
          );
          if (ctrlNext === undefined) {
            throw repoErrors.versionConflict(
              'ruleRevisionControl',
              record.ruleId,
              expectedVersion,
              nextVersion,
            );
          }
        });
      },
    };
  },
);
