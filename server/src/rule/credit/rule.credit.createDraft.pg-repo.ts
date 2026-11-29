/**
 * rule.credit.createDraft.pg-repo.ts —— 信用规则草稿创建（读已提交版本 + 条件提交）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，写必须 patch + CAS）
 *   · ruleRevisionControl → `ruleRevisionControl`（K2 共享实体，写必须 patch + CAS）
 *   · idempotency → `idempotency:rule.credit.createDraft`（K1，整条 replace）
 *
 * 业务要点：
 *   ① readCommittedVersion 读 ruleDefinition 的业务版本（doc.version）
 *   ② commitRevision 在同一事务内：CAS 推进 ruleDefinition 版本 + 写入 ruleRevisionControl
 *      并生成 ruleRevisionId；版本不匹配抛 VERSION_CONFLICT（由 handler 转业务错误）
 *   ③ 幂等记录 K1 按 api 分，整条 replace
 */
import { randomUUID } from 'node:crypto';
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, withTx, repoErrors, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  CommitRevisionInput,
  CommitRevisionResult,
  RuleCreditDraftRepository,
  StoredCommandRecord,
} from './rule.credit.createDraft.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  ruleRevisionControl: 'ruleRevisionControl',
  idempotency: 'idempotency:rule.credit.createDraft',
} as const;

interface RuleDefinitionDoc {
  readonly id: string;
  readonly version: string;
  readonly [key: string]: unknown;
}

interface RuleRevisionControlDoc {
  readonly id: string;
  readonly ruleId: string;
  readonly version: string;
  readonly ruleRevisionId: string;
  readonly [key: string]: unknown;
}

export const createRuleCreditCreateDraftPgRepo = definePgRepo<RuleCreditDraftRepository>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findCommand(idempotencyKey: string): Promise<StoredCommandRecord | undefined> {
        const row = await store.get<StoredCommandRecord>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async saveCommand(record: StoredCommandRecord): Promise<void> {
        await store.put(KIND.idempotency, record.idempotencyKey, record);
      },

      async readCommittedVersion(ruleId: string): Promise<string | undefined> {
        const row = await store.get<RuleDefinitionDoc>(KIND.ruleDefinition, ruleId);
        return row?.doc.version;
      },

      async commitRevision(input: CommitRevisionInput): Promise<CommitRevisionResult> {
        const ruleRevisionId = randomUUID();
        const ruleRevisionControlId = randomUUID();

        return withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          const patched = await txStore.patch<RuleDefinitionDoc>(
            KIND.ruleDefinition,
            input.ruleId,
            input.expectedVersion,
            (current) => ({ ...current, version: input.nextVersion }),
          );

          if (patched === undefined) {
            const current = await txStore.get<RuleDefinitionDoc>(
              KIND.ruleDefinition,
              input.ruleId,
            );
            if (current === undefined) {
              throw repoErrors.notFound('ruleDefinition', input.ruleId);
            }
            throw repoErrors.versionConflict(
              'ruleDefinition',
              input.ruleId,
              input.expectedVersion,
              current.doc.version,
            );
          }

          const controlDoc: RuleRevisionControlDoc = {
            id: ruleRevisionControlId,
            ruleId: input.ruleId,
            version: input.nextVersion,
            ruleRevisionId,
          };
          await txStore.insert<RuleRevisionControlDoc>(
            KIND.ruleRevisionControl,
            ruleRevisionControlId,
            controlDoc,
          );

          return {
            ruleRevisionId,
            ruleRevisionControlId,
            ruleVersion: input.nextVersion,
            controlVersion: input.nextVersion,
          };
        });
      },
    };
  },
);
