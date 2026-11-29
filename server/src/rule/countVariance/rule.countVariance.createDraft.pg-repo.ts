/**
 * rule.countVariance.createDraft.pg-repo.ts —— countVariance 建草稿（单 CAS + 事务提交 + outbox）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，写必须 patch + expectedVersion CAS）
 *   · ruleRevision   → `ruleRevision`（K2 共享实体，按主键 id 归一）
 *   · ruleRevisionControl → `ruleRevisionControl`（K2 共享实体，按主键 id 归一）
 *   · idempotency    → `idempotency:rule.countVariance.createDraft`（K1，整条 replace）
 *   · outbox         → `outbox:rule.countVariance.createDraft`（K1，整条 replace）
 *
 * 约定：
 *   ① CAS 键是 doc 里的业务版本（'3'→'4'），不是行计数器
 *   ② 业务结果用返回值；只有基础设施/契约破坏才 throw repoErrors.*
 *   ③ commit 在 withTx 内完成：CAS 定义版本 + 写 revision + 写 control + 写 outbox
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  withTx,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  CommitInput,
  ControlRecord,
  CountVarianceRepo,
  RevisionRecord,
  RuleDefinitionRecord,
  StoredReceipt,
} from './rule.countVariance.createDraft.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  ruleRevision: 'ruleRevision',
  ruleRevisionControl: 'ruleRevisionControl',
  idempotency: 'idempotency:rule.countVariance.createDraft',
  outbox: 'outbox:rule.countVariance.createDraft',
} as const;

interface OutboxRecord {
  id: string;
  commandCode: string;
  tenantId: string;
  definitionId: string;
  ruleRevisionId: string;
  ruleVersion: string;
  createdAt: string;
}

export const createRuleCountVarianceCreateDraftPgRepo = definePgRepo<CountVarianceRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findDefinition(id: string): Promise<RuleDefinitionRecord | undefined> {
        const row = await store.get<RuleDefinitionRecord>(KIND.ruleDefinition, id);
        return row?.doc;
      },

      async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
        const row = await store.get<StoredReceipt>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async commit(input: CommitInput): Promise<void> {
        const { definitionId, expectedVersion, nextVersion, revision, control } = input;

        await withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          const patched = await txStore.patch<RuleDefinitionRecord>(
            KIND.ruleDefinition,
            definitionId,
            expectedVersion,
            (current) => ({ ...current, version: nextVersion }),
          );
          if (patched === undefined) {
            throw repoErrors.versionConflict(
              'ruleDefinition',
              definitionId,
              expectedVersion,
              nextVersion,
            );
          }

          const revisionDoc: RevisionRecord = {
            ruleRevisionId: revision.ruleRevisionId,
            definitionId: revision.definitionId,
            ruleVersion: revision.ruleVersion,
            businessDate: revision.businessDate,
            reason: revision.reason,
            parameters: revision.parameters,
            scope: revision.scope,
          };
          await txStore.put<RevisionRecord>(
            KIND.ruleRevision,
            revisionDoc.ruleRevisionId,
            revisionDoc,
          );

          const controlDoc: ControlRecord = {
            controlId: control.controlId,
            definitionId: control.definitionId,
            committedVersion: control.committedVersion,
          };
          await txStore.put<ControlRecord>(
            KIND.ruleRevisionControl,
            controlDoc.controlId,
            controlDoc,
          );

          const outbox: OutboxRecord = {
            id: `${revision.ruleRevisionId}:${nextVersion}`,
            commandCode: 'rule.countVariance.createDraft',
            tenantId: deps.tenantId,
            definitionId,
            ruleRevisionId: revision.ruleRevisionId,
            ruleVersion: revision.ruleVersion,
            createdAt: deps.now().toISOString(),
          };
          await txStore.put<OutboxRecord>(KIND.outbox, outbox.id, outbox);
        });
      },

      async saveReceipt(receipt: StoredReceipt): Promise<void> {
        await store.put<StoredReceipt>(KIND.idempotency, receipt.idempotencyKey, receipt);
      },
    };
  },
);
