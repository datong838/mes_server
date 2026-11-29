/**
 * master.team.createDraft —— PG 仓库实现。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · teamDefinition → `teamDefinition`（K2 共享实体，写必须 load→打补丁→CAS）
 *   · idempotency    → `idempotency:master.team.createDraft`（K1，整条 replace）
 *
 * 约定：
 *   ① 业务结果用返回值（CAS 返 boolean / Record，不抛异常）
 *   ② 只有基础设施/契约破坏才 throw repoErrors.*
 *   ③ created_at 由 deps.now() 赋值
 *   ④ 只实现 handler 里 TeamMasterDataRepository 声明的方法，不额外暴露键
 */
import { createJsonStore } from '../../db/json-store.js';
import { definePgRepo, repoErrors, type PgRepoDeps } from '../../db/pg-repo.contract.js';
import type {
  PersistDraftCommand,
  StoredCommand,
  TeamMasterDataRepository,
} from './master.team.createDraft.handler.js';

const KIND = {
  teamDefinition: 'teamDefinition',
  idempotency: 'idempotency:master.team.createDraft',
} as const;

/** teamDefinition 的存储文档形状（K2 共享实体）。 */
interface TeamDefinitionDoc {
  id: string;
  version: number;
  siteId: string;
  departmentId: string;
  code: string;
  name: string;
  changeKind: 'create' | 'amend';
  updatedAt: string;
}

/** 幂等记录文档形状（K1）。 */
interface IdempotencyDoc {
  tenantId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  receipt: StoredCommand['receipt'];
  result: StoredCommand['result'];
}

function toStoredCommand(doc: IdempotencyDoc): StoredCommand {
  return {
    tenantId: doc.tenantId,
    idempotencyKey: doc.idempotencyKey,
    requestFingerprint: doc.requestFingerprint,
    receipt: doc.receipt,
    result: doc.result,
  };
}

export const createMasterTeamCreateDraftPgRepo = definePgRepo<TeamMasterDataRepository>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findCommand(
        tenantId: string,
        idempotencyKey: string,
      ): Promise<StoredCommand | undefined> {
        const row = await store.get<IdempotencyDoc>(KIND.idempotency, idempotencyKey);
        if (row === undefined) return undefined;
        if (row.doc.tenantId !== tenantId) return undefined;
        return toStoredCommand(row.doc);
      },

      async hasPolicyRevision(tenantId: string, policyRevisionId: string): Promise<boolean> {
        if (tenantId !== deps.tenantId) return false;
        return store.has(KIND.teamDefinition, `policy:${policyRevisionId}`);
      },

      async listAccessibleEvidenceRevisions(
        tenantId: string,
        revisionIds: readonly string[],
      ): Promise<string[]> {
        if (tenantId !== deps.tenantId) return [];
        const accessible: string[] = [];
        for (const revisionId of revisionIds) {
          const exists = await store.has(KIND.teamDefinition, `evidence:${revisionId}`);
          if (exists) accessible.push(revisionId);
        }
        return accessible;
      },

      async hasDependencySnapshot(tenantId: string, snapshotId: string): Promise<boolean> {
        if (tenantId !== deps.tenantId) return false;
        return store.has(KIND.teamDefinition, `snapshot:${snapshotId}`);
      },

      async getTeamVersion(tenantId: string, teamObjectId: string): Promise<number | undefined> {
        if (tenantId !== deps.tenantId) return undefined;
        const row = await store.get<TeamDefinitionDoc>(KIND.teamDefinition, teamObjectId);
        return row?.doc.version;
      },

      async findTeamByCode(
        tenantId: string,
        code: string,
      ): Promise<{ objectId: string; version: number } | undefined> {
        if (tenantId !== deps.tenantId) return undefined;
        const rows = await store.list<TeamDefinitionDoc>(KIND.teamDefinition);
        for (const row of rows) {
          if (row.doc.code === code) {
            return { objectId: row.doc.id, version: row.doc.version };
          }
        }
        return undefined;
      },

      async persistDraft(command: PersistDraftCommand): Promise<StoredCommand> {
        if (command.tenantId !== deps.tenantId) {
          throw repoErrors.unsupported('cross-tenant persistDraft');
        }

        const existing = await store.get<IdempotencyDoc>(
          KIND.idempotency,
          command.idempotencyKey,
        );
        if (existing !== undefined) {
          return toStoredCommand(existing.doc);
        }

        const draftId = command.draftId;
        const currentRow = await store.get<TeamDefinitionDoc>(KIND.teamDefinition, draftId);

        let draftVersion: number;
        if (command.changeKind === 'create') {
          if (currentRow !== undefined) {
            throw repoErrors.versionConflict('team', draftId, 0, currentRow.doc.version);
          }
          const doc: TeamDefinitionDoc = {
            id: draftId,
            version: 1,
            siteId: command.fields.siteId.id,
            departmentId: command.fields.departmentId.id,
            code: command.fields.code,
            name: command.fields.name,
            changeKind: command.changeKind,
            updatedAt: command.completedAt,
          };
          draftVersion = await store.insert(KIND.teamDefinition, draftId, doc);
        } else {
          if (currentRow === undefined) {
            throw repoErrors.notFound('team', draftId);
          }
          const expectedVersion = command.target?.expectedVersion ?? currentRow.doc.version;
          const nextVersion = expectedVersion + 1;
          const patched = await store.patch<TeamDefinitionDoc>(
            KIND.teamDefinition,
            draftId,
            String(expectedVersion),
            (current) => ({
              ...current,
              siteId: command.fields.siteId.id,
              departmentId: command.fields.departmentId.id,
              code: command.fields.code,
              name: command.fields.name,
              changeKind: command.changeKind,
              version: nextVersion,
              updatedAt: command.completedAt,
            }),
          );
          if (patched === undefined) {
            throw repoErrors.versionConflict(
              'team',
              draftId,
              expectedVersion,
              currentRow.doc.version,
            );
          }
          draftVersion = nextVersion;
        }

        const receipt = {
          receiptId: command.receiptId,
          commandCode: 'master.team.createDraft' as const,
          idempotencyKey: command.idempotencyKey,
          resultKind: 'draft' as const,
          completedAt: command.completedAt,
          replayed: false,
          affectedObjects: [
            { objectType: 'team', objectId: draftId, version: draftVersion },
          ],
        };

        const result = {
          draftId,
          draftVersion,
          changeKind: command.changeKind,
        };

        const idemDoc: IdempotencyDoc = {
          tenantId: command.tenantId,
          idempotencyKey: command.idempotencyKey,
          requestFingerprint: command.requestFingerprint,
          receipt,
          result,
        };
        await store.put(KIND.idempotency, command.idempotencyKey, idemDoc);

        return toStoredCommand(idemDoc);
      },
    };
  },
);
