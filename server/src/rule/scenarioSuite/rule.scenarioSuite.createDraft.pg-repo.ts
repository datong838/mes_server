/**
 * rule.scenarioSuite.createDraft.pg-repo.ts —— 场景套件草稿创建（K1 幂等 + K2 定义读取）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · ruleDefinition → `ruleDefinition`（K2 共享实体，只读）
 *   · idempotency    → `idempotency:rule.scenarioSuite.createDraft`（K1，整条 replace）
 *   · draft          → `ruleScenarioSuiteDraft`（K1 草稿实体，按 draftId 存）
 *
 * 约定：
 *   ① 业务结果用返回值（findReceipt/findDraft 返回 undefined 表示不存在），不抛异常
 *   ② 只有基础设施/契约破坏才 throw repoErrors.*
 *   ③ created_at 由 deps.now() 赋值（store 内部使用注入的 now）
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  DefinitionRecord,
  DefinitionRepo,
  DraftRecord,
  DraftRepo,
  StoredReceipt,
} from './rule.scenarioSuite.createDraft.handler.js';

const KIND = {
  ruleDefinition: 'ruleDefinition',
  idempotency: 'idempotency:rule.scenarioSuite.createDraft',
  draft: 'ruleScenarioSuiteDraft',
} as const;

export interface ScenarioSuiteCreateDraftRepo extends DraftRepo, DefinitionRepo {}

export const createRuleScenarioSuiteCreateDraftPgRepo = definePgRepo<ScenarioSuiteCreateDraftRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async get(id: string): Promise<DefinitionRecord | undefined> {
        const row = await store.get<DefinitionRecord>(KIND.ruleDefinition, id);
        return row?.doc;
      },

      async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
        const row = await store.get<StoredReceipt>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async saveReceipt(idempotencyKey: string, receipt: StoredReceipt): Promise<void> {
        await store.put<StoredReceipt>(KIND.idempotency, idempotencyKey, receipt);
      },

      async insertDraft(record: DraftRecord): Promise<void> {
        await store.insert<DraftRecord>(KIND.draft, record.draftId, record);
      },

      async findDraft(draftId: string): Promise<DraftRecord | undefined> {
        const row = await store.get<DraftRecord>(KIND.draft, draftId);
        return row?.doc;
      },
    };
  },
);
