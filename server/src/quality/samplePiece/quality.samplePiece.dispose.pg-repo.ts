/**
 * quality.samplePiece.dispose.pg-repo.ts —— 样品件处置（pending→disposed，不可逆）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · pieceControl → `qualitySamplePieceControl`（K2 共享实体，写必须 patch + CAS）
 *   · cas 对象     → 按 kind 映射到共享实体（K2，写必须 patch + CAS）
 *   · disposal     → `qualitySamplePieceDisposal`（K1，按 api 分，整条 replace）
 *   · receipt      → `idempotency:quality.samplePiece.dispose`（K1，整条 replace）
 *
 * 约定：
 *   ① CAS 键是 doc 里的业务版本（bigint 序列化为字符串），不是行计数器
 *   ② 业务结果用返回值（getPieceControl/getCasObject/findReceipt 返回 undefined 表示不存在）
 *   ③ 只有基础设施/契约破坏才 throw repoErrors.*
 *   ④ commit 用 withTx 单事务写全部底层实体，不自建 Pool
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  withTx,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  CasObjectKind,
  CasObjectRecord,
  DisposeCommitUnit,
  DisposePieceStore,
  DisposalRecord,
  PieceControlRecord,
  StoredReceipt,
} from './quality.samplePiece.dispose.handler.js';

const KIND = {
  pieceControl: 'qualitySamplePieceControl',
  disposal: 'qualitySamplePieceDisposal',
  receipt: 'idempotency:quality.samplePiece.dispose',
} as const;

/** CasObjectKind → 共享实体 kind（K2）。 */
const CAS_KIND: Record<CasObjectKind, string> = {
  quality_sampling_collection_control: 'qualitySamplingCollectionControl',
  quality_measurement_attempt_control: 'qualityMeasurementAttemptControl',
  approval_command_binding: 'approvalCommandBinding',
};

/** 落库形态：bigint 版本序列化为字符串，避免 JSON 精度丢失。 */
interface PieceControlDoc {
  readonly id: string;
  readonly pieceId: string;
  version: string;
  disposedAt: string | null;
  disposalRecordId: string | null;
  disposalMode: PieceControlRecord['disposalMode'];
}

interface CasObjectDoc {
  readonly id: string;
  readonly kind: CasObjectKind;
  version: string;
}

function toPieceDoc(record: PieceControlRecord): PieceControlDoc {
  return {
    id: record.id,
    pieceId: record.pieceId,
    version: record.version.toString(),
    disposedAt: record.disposedAt,
    disposalRecordId: record.disposalRecordId,
    disposalMode: record.disposalMode,
  };
}

function fromPieceDoc(doc: PieceControlDoc): PieceControlRecord {
  return {
    id: doc.id,
    pieceId: doc.pieceId,
    version: BigInt(doc.version),
    disposedAt: doc.disposedAt,
    disposalRecordId: doc.disposalRecordId,
    disposalMode: doc.disposalMode,
  };
}

function fromCasDoc(doc: CasObjectDoc): CasObjectRecord {
  return { id: doc.id, kind: doc.kind, version: BigInt(doc.version) };
}

function casKindOf(kind: CasObjectKind): string {
  const resolved = CAS_KIND[kind];
  if (resolved === undefined) {
    throw repoErrors.unsupported(`cas object kind ${String(kind)}`);
  }
  return resolved;
}

export const createQualitySamplePieceDisposePgRepo = definePgRepo<DisposePieceStore>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async getPieceControl(pieceControlId: string): Promise<PieceControlRecord | undefined> {
        const row = await store.get<PieceControlDoc>(KIND.pieceControl, pieceControlId);
        return row === undefined ? undefined : fromPieceDoc(row.doc);
      },

      async getCasObject(objectId: string): Promise<CasObjectRecord | undefined> {
        for (const kind of Object.values(CAS_KIND)) {
          const row = await store.get<CasObjectDoc>(kind, objectId);
          if (row !== undefined) return fromCasDoc(row.doc);
        }
        return undefined;
      },

      async findReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
        const row = await store.get<StoredReceipt>(KIND.receipt, idempotencyKey);
        return row?.doc;
      },

      async commit(unit: DisposeCommitUnit): Promise<void> {
        await withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          // ① 样品件控制：pending → disposed（不可逆），带 expectedVersion CAS
          const pieceNext = await txStore.patch<PieceControlDoc>(
            KIND.pieceControl,
            unit.pieceControlId,
            unit.expectedPieceVersion.toString(),
            (current) => ({
              ...current,
              version: unit.nextPieceVersion.toString(),
              disposedAt: unit.disposal.disposedAt,
              disposalRecordId: unit.disposal.receiptId,
              disposalMode: unit.disposal.disposalMode,
            }),
          );
          if (pieceNext === undefined) {
            throw repoErrors.versionConflict(
              'qualitySamplePieceControl',
              unit.pieceControlId,
              unit.expectedPieceVersion.toString(),
              'unknown',
            );
          }

          // ② CAS 关联对象：逐个带 expectedVersion 打补丁
          for (const update of unit.casUpdates) {
            const casKind = casKindOf(
              (await resolveCasKind(txStore, update.objectId)) ?? 'quality_sampling_collection_control',
            );
            const next = await txStore.patch<CasObjectDoc>(
              casKind,
              update.objectId,
              update.expectedVersion.toString(),
              (current) => ({ ...current, version: update.nextVersion.toString() }),
            );
            if (next === undefined) {
              throw repoErrors.versionConflict(
                casKind,
                update.objectId,
                update.expectedVersion.toString(),
                'unknown',
              );
            }
          }

          // ③ 处置记录（K1，按 api 分，整条 replace）
          const disposal: DisposalRecord = unit.disposal;
          await txStore.put<DisposalRecord>(KIND.disposal, disposal.receiptId, disposal);

          // ④ 幂等回执（K1，整条 replace）
          await txStore.put<StoredReceipt>(
            KIND.receipt,
            unit.receipt.idempotencyKey,
            unit.receipt,
          );
        });
      },
    };
  },
);

/** 在事务内定位 CAS 对象所属的共享实体 kind。 */
async function resolveCasKind(
  txStore: ReturnType<typeof createJsonStore>,
  objectId: string,
): Promise<CasObjectKind | undefined> {
  for (const kind of Object.keys(CAS_KIND) as CasObjectKind[]) {
    const row = await txStore.get<CasObjectDoc>(CAS_KIND[kind], objectId);
    if (row !== undefined) return kind;
  }
  return undefined;
}
