/**
 * rule.profileAdoption.createDraft.pg-repo.ts —— 规则档案采纳草稿提交（事务：草稿 + 版本 + outbox）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，写必须 patch + expectedVersion CAS）
 *   · idempotency    → `idempotency:rule.profileAdoption.createDraft`（K1，整条 replace）
 *   · receipt        → `receipt:rule.profileAdoption.createDraft`（K1，整条 replace）
 *   · outbox         → `outbox`（K1，整条 replace）
 *
 * 业务结果用返回值表达（CAS 失败 → 抛 repoErrors.versionConflict 由 handler 转 VERSION_CONFLICT），
 * 只有基础设施/契约破坏才 throw repoErrors.*。
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, withTx, repoErrors, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  CommitDraftInput,
  ProfileAdoptionDraftRecord,
  ProfileAdoptionDraftRepo,
} from './rule.profileAdoption.createDraft.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  idempotency: 'idempotency:rule.profileAdoption.createDraft',
  receipt: 'receipt:rule.profileAdoption.createDraft',
  outbox: 'outbox',
} as const;

interface RuleDefinitionDoc {
  id: string;
  version: string;
  [key: string]: unknown;
}

interface OutboxDoc {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export const createRuleProfileAdoptionCreateDraftPgRepo = definePgRepo<ProfileAdoptionDraftRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findByIdempotencyKey(
        idempotencyKey: string,
      ): Promise<ProfileAdoptionDraftRecord | undefined> {
        const row = await store.get<ProfileAdoptionDraftRecord>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async getDefinitionVersion(definitionId: string): Promise<string | undefined> {
        const row = await store.get<RuleDefinitionDoc>(KIND.ruleDefinition, definitionId);
        return row?.doc.version;
      },

      async commitDraft(input: CommitDraftInput): Promise<void> {
        const { record, definitionId, expectedVersion, committedVersion } = input;

        await withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          // ① K2 共享实体：load → 打补丁 → 带 expectedVersion CAS，禁止整条覆盖
          const patched = await txStore.patch<RuleDefinitionDoc>(
            KIND.ruleDefinition,
            definitionId,
            expectedVersion,
            (current) => ({ ...current, version: committedVersion }),
          );
          if (patched === undefined) {
            const current = await txStore.get<RuleDefinitionDoc>(
              KIND.ruleDefinition,
              definitionId,
            );
            if (current === undefined) {
              throw repoErrors.notFound('ruleDefinition', definitionId);
            }
            throw repoErrors.versionConflict(
              'ruleDefinition',
              definitionId,
              expectedVersion,
              current.doc.version,
            );
          }

          // ② K1 回执：整条 replace
          await txStore.put<ProfileAdoptionDraftRecord>(
            KIND.receipt,
            record.receiptId,
            record,
          );

          // ③ K1 幂等：整条 replace
          await txStore.put<ProfileAdoptionDraftRecord>(
            KIND.idempotency,
            record.idempotencyKey,
            record,
          );

          // ④ K1 outbox：整条 replace
          const outboxDoc: OutboxDoc = {
            id: record.receiptId,
            topic: 'rule.profileAdoption.draft.committed',
            payload: {
              receiptId: record.receiptId,
              draftId: record.draftId,
              definitionId: record.definitionId,
              committedVersion: record.committedVersion,
              businessDate: record.businessDate,
              completedAt: record.completedAt,
            },
            createdAt: deps.now().toISOString(),
          };
          await txStore.put<OutboxDoc>(KIND.outbox, outboxDoc.id, outboxDoc);
        });
      },
    };
  },
);
