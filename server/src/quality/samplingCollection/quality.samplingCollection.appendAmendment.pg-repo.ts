/**
 * quality.samplingCollection.appendAmendment.pg-repo.ts —— 追加修改（append-only amendment）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · collectionControl → `qualitySamplingCollectionControl`（K2 共享实体，写必须 patch + CAS）
 *   · collectionAmendment → `qualitySamplingCollectionAmendment`（K1 追加记录，insert 只插一次）
 *   · idempotency → `idempotency:quality.samplingCollection.appendAmendment`（K1，整条 replace）
 *
 * 业务要点：
 *   ① applyAmendment 在同一事务内：CAS 推进 collectionControl 的 version/currentAmendmentId/
 *      currentRevisionNo，并 insert 一条不可变的 amendment 记录；原条目不可改。
 *   ② 版本不匹配 → 抛 repoErrors.versionConflict（handler 据此返 VERSION_CONFLICT）。
 *   ③ collection 不存在 → 抛 repoErrors.notFound。
 *   ④ created_at 一律用 deps.now() 赋值。
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  repoErrors,
  withTx,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  AppendAmendmentResponse,
  ApplyAmendmentInput,
  CollectionAmendmentRecord,
  CollectionControlRecord,
  IdempotencyRecord,
  SamplingCollectionRepo,
} from './quality.samplingCollection.appendAmendment.handler.js';

const KIND = {
  collectionControl: 'qualitySamplingCollectionControl',
  collectionAmendment: 'qualitySamplingCollectionAmendment',
  idempotency: 'idempotency:quality.samplingCollection.appendAmendment',
} as const;

interface CollectionControlDoc {
  id: string;
  version: string;
  currentAmendmentId: string | null;
  currentRevisionNo: number;
}

interface CollectionAmendmentDoc {
  id: string;
  collectionId: string;
  revisionNo: number;
  previousAmendmentId: string | null;
  contentDigest: string;
  amendment: CollectionAmendmentRecord['amendment'];
  committedAt: string;
}

interface IdempotencyDoc {
  idempotencyKey: string;
  fingerprint: string;
  response: AppendAmendmentResponse;
}

function toControlRecord(doc: CollectionControlDoc): CollectionControlRecord {
  return {
    id: doc.id,
    version: doc.version,
    currentAmendmentId: doc.currentAmendmentId,
    currentRevisionNo: doc.currentRevisionNo,
  };
}

function toAmendmentRecord(doc: CollectionAmendmentDoc): CollectionAmendmentRecord {
  return {
    id: doc.id,
    collectionId: doc.collectionId,
    revisionNo: doc.revisionNo,
    previousAmendmentId: doc.previousAmendmentId,
    contentDigest: doc.contentDigest,
    amendment: doc.amendment,
    committedAt: doc.committedAt,
  };
}

export const createQualitySamplingCollectionAppendAmendmentPgRepo = definePgRepo<SamplingCollectionRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findCollection(collectionId: string): Promise<CollectionControlRecord | undefined> {
        const row = await store.get<CollectionControlDoc>(KIND.collectionControl, collectionId);
        return row === undefined ? undefined : toControlRecord(row.doc);
      },

      async applyAmendment(input: ApplyAmendmentInput): Promise<CollectionControlRecord> {
        return withTx(deps.pool, async (c) => {
          const txStore = createJsonStore({
            db: c,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          const existing = await txStore.get<CollectionControlDoc>(
            KIND.collectionControl,
            input.collectionId,
          );
          if (existing === undefined) {
            throw repoErrors.notFound('collection', input.collectionId);
          }
          if (existing.doc.version !== input.expectedVersion) {
            throw repoErrors.versionConflict(
              'collection',
              input.collectionId,
              input.expectedVersion,
              existing.doc.version,
            );
          }

          const nextVersion = String(Number(existing.doc.version) + 1);
          const patched = await txStore.patch<CollectionControlDoc>(
            KIND.collectionControl,
            input.collectionId,
            input.expectedVersion,
            (current) => ({
              ...current,
              version: nextVersion,
              currentAmendmentId: input.amendmentId,
              currentRevisionNo: input.revisionNo,
            }),
          );
          if (patched === undefined) {
            throw repoErrors.versionConflict(
              'collection',
              input.collectionId,
              input.expectedVersion,
              existing.doc.version,
            );
          }

          const amendmentDoc: CollectionAmendmentDoc = {
            id: input.amendmentId,
            collectionId: input.collectionId,
            revisionNo: input.revisionNo,
            previousAmendmentId: input.previousAmendmentId,
            contentDigest: input.contentDigest,
            amendment: input.amendment,
            committedAt: input.committedAt,
          };
          await txStore.insert<CollectionAmendmentDoc>(
            KIND.collectionAmendment,
            input.amendmentId,
            amendmentDoc,
          );

          return toControlRecord(patched);
        });
      },

      async listAmendments(collectionId: string): Promise<CollectionAmendmentRecord[]> {
        const rows = await store.list<CollectionAmendmentDoc>(KIND.collectionAmendment);
        return rows
          .map((row) => row.doc)
          .filter((doc) => doc.collectionId === collectionId)
          .sort((a, b) => a.revisionNo - b.revisionNo)
          .map(toAmendmentRecord);
      },
    };
  },
);

export const createAppendAmendmentIdempotencyStore = (deps: PgRepoDeps) => {
  const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });
  return {
    async get(key: string): Promise<IdempotencyRecord | undefined> {
      const row = await store.get<IdempotencyDoc>(KIND.idempotency, key);
      if (row === undefined) return undefined;
      return { fingerprint: row.doc.fingerprint, response: row.doc.response };
    },
    async put(key: string, record: IdempotencyRecord): Promise<void> {
      const doc: IdempotencyDoc = {
        idempotencyKey: key,
        fingerprint: record.fingerprint,
        response: record.response,
      };
      await store.put(KIND.idempotency, key, doc);
    },
  };
};
