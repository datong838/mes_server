/**
 * mold.correctCustodyRecord.pg-repo.ts —— 保管记录更正（mold 域）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · custodyEvent  → `custodyEvent`（K2 共享实体，事件流；写必须 patch 带 expectedVersion CAS）
 *   · evidenceRevision → `evidenceRevision`（K2 共享实体，只读）
 *   · idempotency   → `idempotency:mold.correctCustodyRecord`（K1，整条 replace）
 *
 * 事件流追加语义：
 *   · currentStreamVersion 返回该 mold 事件流当前最大 revision（无事件 → 0）
 *   · appendEvent 以 revision 为 CAS 键写入；revision 必须 = 当前版本 + 1，否则抛 VERSION_CONFLICT
 *   · 事件主键归一到实体主键 `id`（CustodyEventRecord.eventId → id）
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  CustodyEventRecord,
  EvidenceRevisionRecord,
  MoldCustodyRepo,
  StoredReceipt,
} from './mold.correctCustodyRecord.handler.js';

const KIND = {
  custodyEvent: 'custodyEvent',
  evidenceRevision: 'evidenceRevision',
  idempotency: 'idempotency:mold.correctCustodyRecord',
} as const;

interface CustodyEventDoc extends CustodyEventRecord {
  readonly id: string;
  readonly moldId: string;
  readonly revision: number;
}

function toDoc(event: CustodyEventRecord): CustodyEventDoc {
  return { ...event, id: event.eventId };
}

function fromDoc(doc: CustodyEventDoc): CustodyEventRecord {
  return {
    eventId: doc.eventId,
    moldId: doc.moldId,
    subjectId: doc.subjectId,
    kind: doc.kind,
    position: doc.position,
    revision: doc.revision,
    recordedAt: doc.recordedAt,
    correctedFromEventId: doc.correctedFromEventId,
  };
}

export const createMoldCorrectCustodyRecordPgRepo = definePgRepo<MoldCustodyRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    async function listMoldEvents(moldId: string): Promise<CustodyEventDoc[]> {
      const rows = await store.list<CustodyEventDoc>(KIND.custodyEvent);
      return rows
        .map((row) => row.doc)
        .filter((doc) => doc.moldId === moldId)
        .sort((a, b) => a.revision - b.revision);
    }

    return {
      async getEvent(eventId: string): Promise<CustodyEventRecord | undefined> {
        const row = await store.get<CustodyEventDoc>(KIND.custodyEvent, eventId);
        return row === undefined ? undefined : fromDoc(row.doc);
      },

      async getEvidence(revisionId: string): Promise<EvidenceRevisionRecord | undefined> {
        const row = await store.get<EvidenceRevisionRecord>(KIND.evidenceRevision, revisionId);
        return row?.doc;
      },

      async findCorrectionForOriginalEvent(
        originalEventId: string,
      ): Promise<CustodyEventRecord | undefined> {
        const rows = await store.list<CustodyEventDoc>(KIND.custodyEvent);
        const hit = rows
          .map((row) => row.doc)
          .filter(
            (doc) =>
              doc.kind === 'custody_corrected' && doc.correctedFromEventId === originalEventId,
          )
          .sort((a, b) => a.revision - b.revision)[0];
        return hit === undefined ? undefined : fromDoc(hit);
      },

      async currentStreamVersion(moldId: string): Promise<number> {
        const events = await listMoldEvents(moldId);
        if (events.length === 0) return 0;
        return events[events.length - 1]!.revision;
      },

      async appendEvent(event: CustodyEventRecord): Promise<void> {
        const events = await listMoldEvents(event.moldId);
        const current = events.length === 0 ? 0 : events[events.length - 1]!.revision;
        const expected = current + 1;
        if (event.revision !== expected) {
          throw repoErrors.versionConflict(
            'custodyEvent',
            event.eventId,
            expected,
            event.revision,
          );
        }

        const doc = toDoc(event);
        if (current === 0) {
          await store.insert<CustodyEventDoc>(KIND.custodyEvent, event.eventId, doc);
          return;
        }

        const last = events[events.length - 1]!;
        const patched = await store.patch<CustodyEventDoc>(
          KIND.custodyEvent,
          last.id,
          String(last.revision),
          (prev) => prev,
        );
        if (patched === undefined) {
          throw repoErrors.versionConflict('custodyEvent', last.id, last.revision, current);
        }
        await store.insert<CustodyEventDoc>(KIND.custodyEvent, event.eventId, doc);
      },

      async getReceipt(idempotencyKey: string): Promise<StoredReceipt | undefined> {
        const row = await store.get<StoredReceipt>(KIND.idempotency, idempotencyKey);
        return row?.doc;
      },

      async saveReceipt(receipt: StoredReceipt): Promise<void> {
        await store.put<StoredReceipt>(KIND.idempotency, receipt.idempotencyKey, receipt);
      },
    };
  },
);
