/**
 * quality.samplePiece.extendRetention.pg-repo.ts —— 尖兵①（双 CAS）。
 *
 * kind 取自 `src/db/entity-kinds.json`：
 *   · idempotency        → `idempotency:quality.samplePiece.extendRetention`（K1，整条 replace）
 *   · pieceControl       → `pieceControl`（K2 共享实体，写必须 patch）
 *   · approvalBinding    → `approvalBinding`（K2 共享实体，写必须 patch）
 *   · dependencySnapshot → `dependencySnapshot`（只读）
 *
 * **与内存实现的一处刻意差异**：内存版 `casPieceControl` 会把记录重建成只剩
 * `{id,pieceId,version,retentionUntil,updatedAt}` 五个字段——在「每个 api 一份内存」
 * 的世界里没问题，但在共享 kind 的世界里会把 dispose 写的 `disposedAt/disposalRecordId/
 * disposalMode` 抹掉。所以这里用 store.patch（读→合并→CAS），只改本 api 的字段。
 * 同理 `casApprovalBinding` 保留 `status`（以及 reconcileUnknown 视角的 `commandCode`）。
 *
 * **版本只有一份**：`records_data.version` 是权威，投影里的 `version` 在**读取时派生**
 * （`String(row.version)`）。不要把 doc 里的 version 当权威——它是副本，任何一次
 * 「别的 api 只改了 doc 没同步 version」都会让 CAS 永远失败。实测踩过：种子行
 * doc.version='7' 而行版本=1，CAS 直接打空。
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import {
  type ApprovalBindingRecord,
  type DependencySnapshotRecord,
  type ExtensionRepo,
  type IdempotencyRecord,
  type PieceControlPatch,
  type PieceControlRecord,
} from './quality.samplePiece.extendRetention.handler.js';

/** kind 常量（与 entity-kinds.json 一致；改名会被 check-pg-repo-protocol 抓到）。 */
const KIND = {
  idempotency: 'idempotency:quality.samplePiece.extendRetention',
  pieceControl: 'pieceControl',
  approvalBinding: 'approvalBinding',
  dependencySnapshot: 'dependencySnapshot',
} as const;

export const createQualitySamplePieceExtendRetentionPgRepo = definePgRepo<ExtensionRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
        const row = await store.get<IdempotencyRecord>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async saveIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
        // K1：只有本 api 读这份记录，整条 replace 是安全的
        await store.put(KIND.idempotency, idempotencyKey, record);
      },

      async getPieceControl(id: string): Promise<PieceControlRecord | undefined> {
        const row = await store.get<PieceControlRecord>(KIND.pieceControl, id);
        return row === undefined ? undefined : { ...row.doc, version: String(row.version) };
      },

      async casPieceControl(
        id: string,
        expectedVersion: string,
        patch: PieceControlPatch,
      ): Promise<PieceControlRecord | undefined> {
        const out = await store.patch<PieceControlRecord>(
          KIND.pieceControl,
          id,
          Number(expectedVersion),
          (current) => ({
            ...current, // 保留别的 api 写的字段（disposedAt / disposalMode / …）
            retentionUntil: patch.retentionUntil,
            updatedAt: patch.updatedAt,
          }),
        );
        // 版本取行版本，不信 doc 里的副本
        return out === undefined ? undefined : { ...out.doc, version: String(out.version) };
      },

      async getApprovalBinding(id: string): Promise<ApprovalBindingRecord | undefined> {
        const row = await store.get<ApprovalBindingRecord>(KIND.approvalBinding, id);
        return row === undefined ? undefined : { ...row.doc, version: String(row.version) };
      },

      async casApprovalBinding(
        id: string,
        expectedVersion: string,
        updatedAt: string,
      ): Promise<ApprovalBindingRecord | undefined> {
        const out = await store.patch<ApprovalBindingRecord>(
          KIND.approvalBinding,
          id,
          Number(expectedVersion),
          (current) => ({
            ...current, // 保留 status / commandCode 等其它投影的字段
            updatedAt,
          }),
        );
        return out === undefined ? undefined : { ...out.doc, version: String(out.version) };
      },

      async getDependencySnapshot(id: string): Promise<DependencySnapshotRecord | undefined> {
        const row = await store.get<DependencySnapshotRecord>(KIND.dependencySnapshot, id);
        return row?.doc;
      },
    };
  },
);
