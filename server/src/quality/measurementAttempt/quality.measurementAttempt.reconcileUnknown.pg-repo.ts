/**
 * quality.measurementAttempt.reconcileUnknown.pg-repo.ts
 *
 * 实现 ReconcileUnknownStore（handler 冻结接口）。
 *
 * kind（见 src/db/entity-kinds.json）：
 *   · attemptControl        → `qualityMeasurementAttemptControl`（K2 共享实体，写必须 patch）
 *   · samplePieceControl    → `qualitySamplePieceControl`（K2 共享实体，写必须 patch）
 *   · approvalBinding       → `approvalCommandBinding`（K2 共享实体，写必须 patch）
 *   · idempotency           → `idempotency:quality.measurementAttempt.reconcileUnknown`（K1，整条 replace）
 *   · receipt               → `receipt:quality.measurementAttempt.reconcileUnknown`（K1，整条 replace）
 *   · outbox                → `outbox_data`（事务内追加）
 *
 * commit 在单事务内：
 *   ① 三个 K2 实体按 expectedVersion 做 CAS（load→打补丁→带 expectedVersion），失败抛 VERSION_CONFLICT
 *   ② 写 receipt（K1）
 *   ③ 追加 outbox 事件
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  withTx,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  ApprovalBindingRecord,
  AttemptControlRecord,
  IdempotencyRecord,
  ReconcileCommitPlan,
  ReconcileCommitResult,
  ReconcileUnknownResponse,
  ReconcileUnknownStore,
  SamplePieceControlRecord,
} from './quality.measurementAttempt.reconcileUnknown.handler.js';

const KIND = {
  attemptControl: 'qualityMeasurementAttemptControl',
  samplePieceControl: 'qualitySamplePieceControl',
  approvalBinding: 'approvalCommandBinding',
  idempotency: 'idempotency:quality.measurementAttempt.reconcileUnknown',
  receipt: 'receipt:quality.measurementAttempt.reconcileUnknown',
  outbox: 'outbox_data',
} as const;

interface ReceiptDoc {
  receiptId: string;
  commandCode: string;
  idempotencyKey: string;
  resultKind: string;
  completedAt: string;
  replayed: boolean;
  affectedObjects: Array<{
    objectType: string;
    objectId: string;
    revisionRef: { kind: 'cas'; committedVersion: string };
  }>;
}

interface OutboxDoc {
  eventId: string;
  commandCode: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

function nextVersion(current: string): string {
  const n = Number.parseInt(current, 10);
  if (!Number.isFinite(n)) return `${current}.1`;
  return String(n + 1);
}

export const createQualityMeasurementAttemptReconcileUnknownPgRepo = definePgRepo<ReconcileUnknownStore>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async getAttemptControl(id: string): Promise<AttemptControlRecord | undefined> {
        const row = await store.get<AttemptControlRecord>(KIND.attemptControl, id);
        return row?.doc;
      },

      async getSamplePieceControl(id: string): Promise<SamplePieceControlRecord | undefined> {
        const row = await store.get<SamplePieceControlRecord>(KIND.samplePieceControl, id);
        return row?.doc;
      },

      async getApprovalBinding(id: string): Promise<ApprovalBindingRecord | undefined> {
        const row = await store.get<ApprovalBindingRecord>(KIND.approvalBinding, id);
        return row?.doc;
      },

      async commit(plan: ReconcileCommitPlan): Promise<ReconcileCommitResult> {
        return withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          const attemptNextVersion = nextVersion(plan.expectedAttemptVersion);
          const sampleNextVersion = nextVersion(plan.expectedSamplePieceVersion);
          const approvalNextVersion = nextVersion(plan.expectedApprovalVersion);

          const attemptPatched = await txStore.patch<AttemptControlRecord>(
            KIND.attemptControl,
            plan.attemptControlId,
            plan.expectedAttemptVersion,
            (current) => ({
              ...current,
              version: attemptNextVersion,
              state: 'reconciled',
            }),
          );
          if (attemptPatched === undefined) {
            throw repoErrors.versionConflict(
              'qualityMeasurementAttemptControl',
              plan.attemptControlId,
              plan.expectedAttemptVersion,
              undefined,
            );
          }

          const samplePatched = await txStore.patch<SamplePieceControlRecord>(
            KIND.samplePieceControl,
            plan.samplePieceControlId,
            plan.expectedSamplePieceVersion,
            (current) => ({
              ...current,
              version: sampleNextVersion,
              state: 'measured',
            }),
          );
          if (samplePatched === undefined) {
            throw repoErrors.versionConflict(
              'qualitySamplePieceControl',
              plan.samplePieceControlId,
              plan.expectedSamplePieceVersion,
              undefined,
            );
          }

          const approvalPatched = await txStore.patch<ApprovalBindingRecord>(
            KIND.approvalBinding,
            plan.approvalBindingId,
            plan.expectedApprovalVersion,
            (current) => ({
              ...current,
              version: approvalNextVersion,
            }),
          );
          if (approvalPatched === undefined) {
            throw repoErrors.versionConflict(
              'approvalCommandBinding',
              plan.approvalBindingId,
              plan.expectedApprovalVersion,
              undefined,
            );
          }

          const receipt: ReceiptDoc = {
            receiptId: plan.receiptId,
            commandCode: 'quality.measurementAttempt.reconcileUnknown',
            idempotencyKey: plan.originalExecutionKey,
            resultKind: 'measurement_reconciled',
            completedAt: plan.reconciledAt,
            replayed: false,
            affectedObjects: [
              {
                objectType: 'quality_measurement_attempt_control',
                objectId: plan.attemptControlId,
                revisionRef: { kind: 'cas', committedVersion: attemptNextVersion },
              },
              {
                objectType: 'quality_sample_piece_control',
                objectId: plan.samplePieceControlId,
                revisionRef: { kind: 'cas', committedVersion: sampleNextVersion },
              },
              {
                objectType: 'approval_command_binding',
                objectId: plan.approvalBindingId,
                revisionRef: { kind: 'cas', committedVersion: approvalNextVersion },
              },
            ],
          };
          await txStore.put<ReceiptDoc>(KIND.receipt, plan.receiptId, receipt);

          const outbox: OutboxDoc = {
            eventId: `${plan.receiptId}:reconciled`,
            commandCode: 'quality.measurementAttempt.reconcileUnknown',
            aggregateType: 'quality_measurement_attempt_control',
            aggregateId: plan.attemptControlId,
            payload: {
              receiptId: plan.receiptId,
              attemptId: attemptPatched.attemptId,
              attemptVersion: attemptNextVersion,
              samplePieceControlId: plan.samplePieceControlId,
              samplePieceVersion: sampleNextVersion,
              approvalBindingId: plan.approvalBindingId,
              approvalVersion: approvalNextVersion,
              operatorId: plan.operatorId,
              reason: plan.reason,
              businessDate: plan.businessDate,
              sourceInputRevisionId: plan.sourceInputRevisionId,
              originalExecutionKey: plan.originalExecutionKey,
              reconciledAt: plan.reconciledAt,
            },
            occurredAt: plan.reconciledAt,
          };
          await txStore.put<OutboxDoc>(KIND.outbox, outbox.eventId, outbox);

          return {
            attemptVersion: attemptNextVersion,
            samplePieceVersion: sampleNextVersion,
            approvalVersion: approvalNextVersion,
          };
        });
      },

      async getIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined> {
        const row = await store.get<IdempotencyRecord>(KIND.idempotency, key);
        return row?.doc;
      },

      async putIdempotencyRecord(key: string, record: IdempotencyRecord): Promise<void> {
        await store.put<IdempotencyRecord>(KIND.idempotency, key, record);
      },
    };
  },
);

export type { ReconcileUnknownResponse };
