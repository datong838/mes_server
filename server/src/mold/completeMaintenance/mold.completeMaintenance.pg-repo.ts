/**
 * mold.completeMaintenance.pg-repo.ts —— 模具维修完成（K2 聚合提交 + K1 回执）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · mold        → `mold`（K2 共享实体，写必须 load→打补丁→带 expectedVersion CAS）
 *   · maintenance → `maintenance`（K2 共享实体，同上）
 *   · execution   → `maintenanceExecution`（K2 共享实体，同上）
 *   · receipt     → `receipt:mold.completeMaintenance`（K1，按 api 分，整条 replace）
 *
 * 约定：
 *   ① 业务结果用返回值（CAS 返 boolean / Record），只有基础设施/契约破坏才 throw repoErrors.*
 *   ② commit 用 withTx(deps.pool, ...) 单事务：写回执 + 推进三个聚合实体版本
 *   ③ created_at 一律用 deps.now()
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  withTx,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  CompleteMaintenanceRepo,
  CommitCompletionInput,
  MoldAggregateState,
  StoredReceipt,
} from './mold.completeMaintenance.handler.js';

const KIND = {
  mold: 'mold',
  maintenance: 'maintenance',
  execution: 'maintenanceExecution',
  receipt: 'receipt:mold.completeMaintenance',
} as const;

/** 聚合实体在 records_data 里的行形状（K2：key 归一到实体主键 id）。 */
interface MoldRow {
  readonly id: string;
  readonly version: string;
  readonly moldId: string;
  readonly requestId: string;
  readonly requestVersion: string;
  readonly maintenanceId: string;
  readonly maintenanceVersion: string;
  readonly maintenanceKind: MoldAggregateState['maintenanceKind'];
  readonly plannedStartAt: string | null;
  readonly plannedFinishAt: string | null;
  readonly requestDocument: MoldAggregateState['requestDocument'];
  readonly currentApprovalBindingId: string | null;
  readonly executionId: string;
  readonly executionVersion: string;
  readonly executionStartedAt: string;
}

interface MaintenanceRow {
  readonly id: string;
  readonly version: string;
  readonly moldId: string;
  readonly requestId: string;
  readonly requestVersion: string;
  readonly maintenanceKind: MoldAggregateState['maintenanceKind'];
  readonly plannedStartAt: string | null;
  readonly plannedFinishAt: string | null;
  readonly requestDocument: MoldAggregateState['requestDocument'];
  readonly currentApprovalBindingId: string | null;
  readonly executionId: string;
  readonly executionVersion: string;
  readonly executionStartedAt: string;
}

interface ExecutionRow {
  readonly id: string;
  readonly version: string;
  readonly requestId: string;
  readonly moldId: string;
  readonly status: 'completed';
  readonly startedAt: string;
  readonly finishedAt: string;
}

/** 回执行形状（K1：整条 replace，key = idempotencyKey）。 */
interface ReceiptRow {
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly completedAt: string;
  readonly response: StoredReceipt['response'];
}

function toMoldRow(state: MoldAggregateState): MoldRow {
  return {
    id: state.moldId,
    version: state.moldVersion,
    moldId: state.moldId,
    requestId: state.requestId,
    requestVersion: state.requestVersion,
    maintenanceId: state.maintenanceId,
    maintenanceVersion: state.maintenanceVersion,
    maintenanceKind: state.maintenanceKind,
    plannedStartAt: state.plannedStartAt,
    plannedFinishAt: state.plannedFinishAt,
    requestDocument: state.requestDocument,
    currentApprovalBindingId: state.currentApprovalBindingId,
    executionId: state.executionId,
    executionVersion: state.executionVersion,
    executionStartedAt: state.executionStartedAt,
  };
}

function toMaintenanceRow(state: MoldAggregateState): MaintenanceRow {
  return {
    id: state.requestId,
    version: state.requestVersion,
    moldId: state.moldId,
    requestId: state.requestId,
    requestVersion: state.requestVersion,
    maintenanceKind: state.maintenanceKind,
    plannedStartAt: state.plannedStartAt,
    plannedFinishAt: state.plannedFinishAt,
    requestDocument: state.requestDocument,
    currentApprovalBindingId: state.currentApprovalBindingId,
    executionId: state.executionId,
    executionVersion: state.executionVersion,
    executionStartedAt: state.executionStartedAt,
  };
}

function toExecutionRow(state: MoldAggregateState, finishedAt: string): ExecutionRow {
  return {
    id: state.executionId,
    version: state.executionVersion,
    requestId: state.requestId,
    moldId: state.moldId,
    status: 'completed',
    startedAt: state.executionStartedAt,
    finishedAt,
  };
}

function toReceiptRow(receipt: StoredReceipt): ReceiptRow {
  return {
    idempotencyKey: receipt.idempotencyKey,
    requestDigest: receipt.requestDigest,
    completedAt: receipt.completedAt,
    response: receipt.response,
  };
}

function fromMoldRow(row: MoldRow): MoldAggregateState {
  return {
    moldId: row.moldId,
    moldVersion: row.version,
    requestId: row.requestId,
    requestVersion: row.requestVersion,
    maintenanceId: row.maintenanceId,
    maintenanceVersion: row.maintenanceVersion,
    maintenanceKind: row.maintenanceKind,
    plannedStartAt: row.plannedStartAt,
    plannedFinishAt: row.plannedFinishAt,
    requestDocument: row.requestDocument,
    currentApprovalBindingId: row.currentApprovalBindingId,
    executionId: row.executionId,
    executionVersion: row.executionVersion,
    executionStartedAt: row.executionStartedAt,
  };
}

export const createMoldCompleteMaintenancePgRepo = definePgRepo<CompleteMaintenanceRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findReceipt(idempotencyKey: string): Promise<StoredReceipt | null> {
        if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
          throw repoErrors.keyUnresolved('findReceipt', 'idempotencyKey is empty');
        }
        const row = await store.get<ReceiptRow>(KIND.receipt, idempotencyKey);
        if (row === undefined) return null;
        return {
          idempotencyKey: row.doc.idempotencyKey,
          requestDigest: row.doc.requestDigest,
          completedAt: row.doc.completedAt,
          response: row.doc.response,
        };
      },

      async loadMold(moldId: string): Promise<MoldAggregateState | null> {
        if (typeof moldId !== 'string' || moldId.length === 0) {
          throw repoErrors.keyUnresolved('loadMold', 'moldId is empty');
        }
        const row = await store.get<MoldRow>(KIND.mold, moldId);
        if (row === undefined) return null;
        return fromMoldRow(row.doc);
      },

      async commit(input: CommitCompletionInput): Promise<void> {
        const { state, receipt } = input;
        if (state === null || typeof state !== 'object') {
          throw repoErrors.keyUnresolved('commit', 'state is missing');
        }
        if (receipt === null || typeof receipt !== 'object') {
          throw repoErrors.keyUnresolved('commit', 'receipt is missing');
        }
        if (typeof state.moldId !== 'string' || state.moldId.length === 0) {
          throw repoErrors.keyUnresolved('commit', 'state.moldId is empty');
        }
        if (typeof state.requestId !== 'string' || state.requestId.length === 0) {
          throw repoErrors.keyUnresolved('commit', 'state.requestId is empty');
        }
        if (typeof state.executionId !== 'string' || state.executionId.length === 0) {
          throw repoErrors.keyUnresolved('commit', 'state.executionId is empty');
        }
        if (typeof receipt.idempotencyKey !== 'string' || receipt.idempotencyKey.length === 0) {
          throw repoErrors.keyUnresolved('commit', 'receipt.idempotencyKey is empty');
        }

        const finishedAt = receipt.completedAt;

        await withTx(deps.pool, async (c) => {
          const txStore = createJsonStore({ db: c, tenantId: deps.tenantId, now: deps.now });

          // ① 回执落库（K1：整条 replace，key = idempotencyKey）
          await txStore.put<ReceiptRow>(
            KIND.receipt,
            receipt.idempotencyKey,
            toReceiptRow(receipt),
          );

          // ② 模具聚合推进（K2：CAS，expectedVersion = 当前 moldVersion）
          const moldRow = toMoldRow(state);
          const moldPatched = await txStore.patch<MoldRow>(
            KIND.mold,
            state.moldId,
            state.moldVersion,
            (current) => ({
              ...current,
              ...moldRow,
              version: state.moldVersion,
            }),
          );
          if (moldPatched === undefined) {
            throw repoErrors.versionConflict(
              'mold',
              state.moldId,
              state.moldVersion,
              'unknown',
            );
          }

          // ③ 维修请求推进（K2：CAS，expectedVersion = 当前 requestVersion）
          const maintenanceRow = toMaintenanceRow(state);
          const maintenancePatched = await txStore.patch<MaintenanceRow>(
            KIND.maintenance,
            state.requestId,
            state.requestVersion,
            (current) => ({
              ...current,
              ...maintenanceRow,
              version: state.requestVersion,
            }),
          );
          if (maintenancePatched === undefined) {
            throw repoErrors.versionConflict(
              'maintenance',
              state.requestId,
              state.requestVersion,
              'unknown',
            );
          }

          // ④ 执行记录推进（K2：CAS，expectedVersion = 当前 executionVersion）
          const executionRow = toExecutionRow(state, finishedAt);
          const executionPatched = await txStore.patch<ExecutionRow>(
            KIND.execution,
            state.executionId,
            state.executionVersion,
            (current) => ({
              ...current,
              ...executionRow,
              version: state.executionVersion,
            }),
          );
          if (executionPatched === undefined) {
            throw repoErrors.versionConflict(
              'execution',
              state.executionId,
              state.executionVersion,
              'unknown',
            );
          }
        });
      },
    };
  },
);
