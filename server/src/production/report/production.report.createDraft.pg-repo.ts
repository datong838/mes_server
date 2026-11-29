/**
 * production.report.createDraft.pg-repo.ts —— M-production / production 域。
 *
 * 实现 handler 中冻结的 DraftRepository 接口：
 *   · findCommand / saveCommand —— 幂等命令存储（K1，按 api 分，整条 replace）
 *   · getObjectVersion / setObjectVersion —— 对象版本（K2 共享实体，写必须 CAS）
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · idempotency → `idempotency:production.report.createDraft`（K1，整条 replace）
 *   · objectVersion → `objectVersion`（K2 共享实体，写必须 load→打补丁→带 expectedVersion CAS）
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, repoErrors, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  DraftRepository,
  StoredCommand,
} from './production.report.createDraft.handler.js';

const KIND = {
  idempotency: 'idempotency:production.report.createDraft',
  objectVersion: 'objectVersion',
} as const;

interface ObjectVersionRecord {
  id: string;
  objectType: string;
  objectId: string;
  version: number;
}

function objectVersionKey(objectType: string, objectId: string): string {
  return `${objectType}:${objectId}`;
}

export const createProductionReportCreateDraftPgRepo = definePgRepo<DraftRepository>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findCommand(idempotencyKey: string): Promise<StoredCommand | undefined> {
        const row = await store.get<StoredCommand>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async saveCommand(command: StoredCommand): Promise<void> {
        await store.put<StoredCommand>(KIND.idempotency, command.idempotencyKey, command);
      },

      async getObjectVersion(objectType: string, objectId: string): Promise<number | undefined> {
        const key = objectVersionKey(objectType, objectId);
        const row = await store.get<ObjectVersionRecord>(KIND.objectVersion, key);
        return row?.doc.version;
      },

      async setObjectVersion(
        objectType: string,
        objectId: string,
        version: number,
      ): Promise<void> {
        const key = objectVersionKey(objectType, objectId);
        const existing = await store.get<ObjectVersionRecord>(KIND.objectVersion, key);

        if (existing === undefined) {
          await store.insert<ObjectVersionRecord>(KIND.objectVersion, key, {
            id: key,
            objectType,
            objectId,
            version,
          });
          return;
        }

        const expectedVersion = String(existing.doc.version);
        const next = await store.patch<ObjectVersionRecord>(
          KIND.objectVersion,
          key,
          expectedVersion,
          (current) => ({ ...current, version }),
        );

        if (next === undefined) {
          throw repoErrors.versionConflict(
            'objectVersion',
            key,
            expectedVersion,
            version,
          );
        }
      },
    };
  },
);
