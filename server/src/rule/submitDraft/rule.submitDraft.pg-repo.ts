/**
 * rule.submitDraft.pg-repo.ts —— 提交草稿（多实体 CAS + 幂等 + 回执 + outbox）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · businessRuleRevision → `businessRuleRevision`（K2 共享实体，写必须 patch）
 *   · ruleRevisionControl  → `ruleRevisionControl`（K2 共享实体，写必须 patch）
 *   · approvalInstance     → `approvalInstance`（K2 共享实体，写必须 patch）
 *   · approvalStep         → `approvalStep`（K2 共享实体，写必须 patch）
 *   · ruleApprovalBinding  → `ruleApprovalBinding`（K2 共享实体，写必须 patch）
 *   · businessRuleBinding  → `businessRuleBinding`（K2 共享实体，写必须 patch）
 *   · idempotency          → `idempotency:rule.submitDraft`（K1，整条 replace）
 *
 * 约定：
 *   ① CAS 键是 doc 里的业务版本（rowVersion），不是行计数器
 *   ② 版本不匹配返回 { kind: 'version_conflict', ... }，不抛异常
 *   ③ 只改必要字段，保留其它投影字段
 *   ④ 全部写操作在同一事务内（withTx）
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, withTx, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  AffectedObject,
  ApplySubmitDraftCommand,
  ApplySubmitDraftOutcome,
  ApplySubmitDraftResult,
  CasRef,
  StoredIdempotencyRecord,
  SubmitDraftObjectType,
  SubmitDraftRepo,
  SubmitDraftResultRevision,
} from './rule.submitDraft.handler.js';

const KIND = {
  businessRuleRevision: 'businessRuleRevision',
  ruleRevisionControl: 'ruleRevisionControl',
  approvalInstance: 'approvalInstance',
  approvalStep: 'approvalStep',
  ruleApprovalBinding: 'ruleApprovalBinding',
  businessRuleBinding: 'businessRuleBinding',
  idempotency: 'idempotency:rule.submitDraft',
} as const;

interface RevisionDoc {
  id: string;
  version: string;
  status: string;
  [key: string]: unknown;
}

interface ControlDoc {
  id: string;
  version: string;
  status: string;
  [key: string]: unknown;
}

interface ApprovalInstanceDoc {
  id: string;
  version: string;
  status: string;
  [key: string]: unknown;
}

interface ApprovalStepDoc {
  id: string;
  version: string;
  status: string;
  [key: string]: unknown;
}

interface RuleApprovalBindingDoc {
  id: string;
  version: string;
  status: string;
  [key: string]: unknown;
}

interface BusinessRuleBindingDoc {
  id: string;
  version: string;
  status: string;
  [key: string]: unknown;
}

function nextVersion(current: string): string {
  const n = Number.parseInt(current, 10);
  if (!Number.isFinite(n)) return `${current}.1`;
  return String(n + 1);
}

function casRef(objectId: string, committedVersion: string): CasRef {
  return { kind: 'cas', committedVersion };
}

function toResultRevision(doc: { id: string; version: string; status: string }): SubmitDraftResultRevision {
  return { id: doc.id, rowVersion: doc.version, status: doc.status };
}

export const createRuleSubmitDraftPgRepo = definePgRepo<SubmitDraftRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async getIdempotencyRecord(
        idempotencyKey: string,
      ): Promise<StoredIdempotencyRecord | null> {
        const row = await store.get<StoredIdempotencyRecord>(KIND.idempotency, idempotencyKey);
        return row?.doc ?? null;
      },

      async saveIdempotencyRecord(record: StoredIdempotencyRecord): Promise<void> {
        await store.put(KIND.idempotency, record.idempotencyKey, record);
      },

      async applySubmitDraft(command: ApplySubmitDraftCommand): Promise<ApplySubmitDraftResult> {
        const { request } = command;
        const payload = request.payload;

        return withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          const conflict = (
            objectType: SubmitDraftObjectType,
            objectId: string,
            expectedVersion: string,
            actualVersion: string,
          ): ApplySubmitDraftResult => ({
            kind: 'version_conflict',
            objectType,
            objectId,
            expectedVersion,
            actualVersion,
          });

          // ── 1. businessRuleRevision CAS ──
          const revisionRow = await txStore.get<RevisionDoc>(
            KIND.businessRuleRevision,
            payload.ruleRevision.id,
          );
          if (revisionRow === undefined) {
            return conflict(
              'business_rule_revision',
              payload.ruleRevision.id,
              payload.ruleRevision.expectedVersion,
              '',
            );
          }
          if (revisionRow.doc.version !== payload.ruleRevision.expectedVersion) {
            return conflict(
              'business_rule_revision',
              payload.ruleRevision.id,
              payload.ruleRevision.expectedVersion,
              revisionRow.doc.version,
            );
          }
          const nextRevisionVersion = nextVersion(revisionRow.doc.version);
          const patchedRevision = await txStore.patch<RevisionDoc>(
            KIND.businessRuleRevision,
            payload.ruleRevision.id,
            payload.ruleRevision.expectedVersion,
            (current) => ({
              ...current,
              version: nextRevisionVersion,
              status: 'submitted',
              contentDigest: payload.contentDigest,
              scopeDigest: payload.scopeDigest,
              validationRunId: payload.validationRunId,
              simulationRunId: payload.simulationRunId,
              scopeConflictRunId: payload.scopeConflictRunId,
              workflowPolicyRevisionId: payload.workflowPolicyRevision.id,
              workflowPolicyRevisionVersion: payload.workflowPolicyRevision.expectedVersion,
              submittedAt: command.receivedAt,
            }),
          );
          if (patchedRevision === undefined) {
            return conflict(
              'business_rule_revision',
              payload.ruleRevision.id,
              payload.ruleRevision.expectedVersion,
              revisionRow.doc.version,
            );
          }

          // ── 2. ruleRevisionControl CAS ──
          const controlRow = await txStore.get<ControlDoc>(
            KIND.ruleRevisionControl,
            payload.ruleControl.id,
          );
          if (controlRow === undefined) {
            return conflict(
              'rule_revision_control',
              payload.ruleControl.id,
              payload.ruleControl.expectedVersion,
              '',
            );
          }
          if (controlRow.doc.version !== payload.ruleControl.expectedVersion) {
            return conflict(
              'rule_revision_control',
              payload.ruleControl.id,
              payload.ruleControl.expectedVersion,
              controlRow.doc.version,
            );
          }
          const nextControlVersion = nextVersion(controlRow.doc.version);
          const patchedControl = await txStore.patch<ControlDoc>(
            KIND.ruleRevisionControl,
            payload.ruleControl.id,
            payload.ruleControl.expectedVersion,
            (current) => ({
              ...current,
              version: nextControlVersion,
              status: 'submitted',
              currentRevisionId: payload.ruleRevision.id,
              currentRevisionVersion: nextRevisionVersion,
              submittedAt: command.receivedAt,
            }),
          );
          if (patchedControl === undefined) {
            return conflict(
              'rule_revision_control',
              payload.ruleControl.id,
              payload.ruleControl.expectedVersion,
              controlRow.doc.version,
            );
          }

          const affectedObjects: AffectedObject[] = [
            {
              objectType: 'business_rule_revision',
              objectId: patchedRevision.id,
              revisionRef: casRef(patchedRevision.id, patchedRevision.version),
            },
            {
              objectType: 'rule_revision_control',
              objectId: patchedControl.id,
              revisionRef: casRef(patchedControl.id, patchedControl.version),
            },
          ];

          const outcome: ApplySubmitDraftOutcome = {
            affectedObjects,
            ruleRevision: toResultRevision(patchedRevision),
            ruleControl: toResultRevision(patchedControl),
          };

          return { kind: 'applied', outcome };
        });
      },
    };
  },
);
