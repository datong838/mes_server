/**
 * rule.retireFuture.pg-repo.ts —— 规则修订「退役未来版本」的 PG 仓储实现。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，写必须 patch + expectedVersion CAS）
 *   · ruleRevisionControl → `ruleRevisionControl`（K2 共享实体，写必须 patch + expectedVersion CAS）
 *   · idempotency → `idempotency:rule.retireFuture`（K1，整条 replace）
 *
 * 约定：
 *   ① CAS 键是 doc 里的业务版本（rowVersion），不是行计数器
 *   ② 业务失败用返回值（CommitResult 的 ok:false 分支），不抛异常
 *   ③ 只有基础设施/契约破坏才 throw repoErrors.*
 *   ④ 两个 CAS 在同一事务内提交（withTx），任一失败整体回滚
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  withTx,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  CasRef,
  CommitResult,
  RetireFutureRepo,
  StoredIdempotencyRecord,
} from './rule.retireFuture.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  ruleRevisionControl: 'ruleRevisionControl',
  idempotency: 'idempotency:rule.retireFuture',
} as const;

interface RuleDefinitionDoc {
  readonly id: string;
  readonly rowVersion: string;
  readonly [key: string]: unknown;
}

interface RuleRevisionControlDoc {
  readonly id: string;
  readonly rowVersion: string;
  readonly [key: string]: unknown;
}

export const createRuleRetireFuturePgRepo = definePgRepo<RetireFutureRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({
      db: deps.pool,
      tenantId: deps.tenantId,
      now: deps.now,
    });

    return {
      async getIdempotency(key: string): Promise<StoredIdempotencyRecord | undefined> {
        const row = await store.get<StoredIdempotencyRecord>(KIND.idempotency, key);
        return row?.doc;
      },

      async saveIdempotency(key: string, record: StoredIdempotencyRecord): Promise<void> {
        await store.put(KIND.idempotency, key, record);
      },

      async commitRetire(input: {
        readonly ruleRevision: CasRef;
        readonly ruleControl: CasRef;
      }): Promise<CommitResult> {
        // 双 CAS 原子性（2026-11-29 事故）：修订 patch 成功后控制 patch 失败时，
        // "返回 {ok:false}" 会让 withTx 照常 commit → 修订的 3→4 已落库（半写）。
        // 正确写法：失败分支抛 sentinel 让 withTx rollback，再在事务外转成
        // 业务返回值——业务结果仍是返回值（纪律不破），事务原子性也保住。
        const ROLLBACK = Symbol('commitRetire-rollback');
        let early: CommitResult | undefined;
        try {
          return await withTx(deps.pool, async (client) => {
            const txStore = createJsonStore({
              db: client,
              tenantId: deps.tenantId,
              now: deps.now,
            });

            const revisionRow = await txStore.get<RuleDefinitionDoc>(
              KIND.ruleDefinition,
              input.ruleRevision.id,
            );
            if (revisionRow === undefined) {
              early = {
                ok: false,
                code: 'RULE_REVISION_NOT_FOUND',
                objectId: input.ruleRevision.id,
              };
              throw ROLLBACK;
            }

            const controlRow = await txStore.get<RuleRevisionControlDoc>(
              KIND.ruleRevisionControl,
              input.ruleControl.id,
            );
            if (controlRow === undefined) {
              early = {
                ok: false,
                code: 'RULE_CONTROL_NOT_FOUND',
                objectId: input.ruleControl.id,
              };
              throw ROLLBACK;
            }

            const nextRevisionVersion = bumpVersion(input.ruleRevision.expectedVersion);
            const patchedRevision = await txStore.patch<RuleDefinitionDoc>(
              KIND.ruleDefinition,
              input.ruleRevision.id,
              input.ruleRevision.expectedVersion,
              (current) => ({ ...current, rowVersion: nextRevisionVersion }),
            );
            if (patchedRevision === undefined) {
              early = {
                ok: false,
                code: 'RULE_REVISION_VERSION_CONFLICT',
                objectId: input.ruleRevision.id,
              };
              throw ROLLBACK;
            }

            const nextControlVersion = bumpVersion(input.ruleControl.expectedVersion);
            const patchedControl = await txStore.patch<RuleRevisionControlDoc>(
              KIND.ruleRevisionControl,
              input.ruleControl.id,
              input.ruleControl.expectedVersion,
              (current) => ({ ...current, rowVersion: nextControlVersion }),
            );
            if (patchedControl === undefined) {
              early = {
                ok: false,
                code: 'RULE_CONTROL_VERSION_CONFLICT',
                objectId: input.ruleControl.id,
              };
              throw ROLLBACK; // 修订的 3→4 必须随 rollback 撤销
            }

            return {
              ok: true,
              ruleRevision: { id: patchedRevision.id, rowVersion: patchedRevision.rowVersion },
              ruleControl: { id: patchedControl.id, rowVersion: patchedControl.rowVersion },
            };
          });
        } catch (e) {
          if (e === ROLLBACK && early !== undefined) {
            return early; // 事务已回滚，失败分支以返回值表达（业务纪律不破）
          }
          throw e;
        }
      },
    };
  },
);

/**
 * 业务版本推进：纯数字串 +1；非数字串则追加 `-next` 后缀（保持字符串语义）。
 * 版本推进规则由 handler 侧决定，这里只保证「与 expectedVersion 不同」。
 */
function bumpVersion(expected: string): string {
  if (/^\d+$/.test(expected)) {
    return String(Number(expected) + 1);
  }
  return `${expected}-next`;
}

/** 供测试/装配自检使用：确认 repoErrors 被正确引用（避免未使用告警）。 */
export const retireFutureRepoErrors = repoErrors;
