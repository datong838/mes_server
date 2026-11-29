/**
 * mold.correctCustodyRecord.pg-repo.test.ts —— 真库测试（事件流追加 + 幂等回执）。
 *
 * 断言：
 *   ① 事件流版本连续：currentStreamVersion 从 0 起，appendEvent 后推进
 *   ② 版本不连续 → 抛 VERSION_CONFLICT（PgRepoError）
 *   ③ 回执 put → get 往返（K1 按 api 分）
 *   ④ 更正事件可按 correctedFromEventId 反查
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createMoldCorrectCustodyRecordPgRepo } from './mold.correctCustodyRecord.pg-repo.js';
import type {
  CustodyEventRecord,
  StoredReceipt,
} from './mold.correctCustodyRecord.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[mold.correctCustodyRecord.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_EVENT = 'custodyEvent';
const KIND_EVIDENCE = 'evidenceRevision';
const KIND_IDEM = 'idempotency:mold.correctCustodyRecord';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createMoldCorrectCustodyRecordPgRepo>;

function makeEvent(overrides: Partial<CustodyEventRecord> & Pick<CustodyEventRecord, 'eventId' | 'revision'>): CustodyEventRecord {
  return {
    eventId: overrides.eventId,
    moldId: overrides.moldId ?? 'MOLD-1',
    subjectId: overrides.subjectId ?? 'SUBJ-1',
    kind: overrides.kind ?? 'custody_assigned',
    position: overrides.position ?? { siteId: 'SITE-1', locationCode: 'LOC-A' },
    revision: overrides.revision,
    recordedAt: overrides.recordedAt ?? NOW.toISOString(),
    correctedFromEventId: overrides.correctedFromEventId ?? null,
  };
}

describe('mold.correctCustodyRecord pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createMoldCorrectCustodyRecordPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
        [TENANT_ID, KIND_EVENT, KIND_EVIDENCE, KIND_IDEM],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
      [TENANT_ID, KIND_EVENT, KIND_EVIDENCE, KIND_IDEM],
    );
  });

  it('事件流版本连续：0 → append → 1 → append → 2', async () => {
    expect(await repo.currentStreamVersion('MOLD-1')).toBe(0);

    await repo.appendEvent(makeEvent({ eventId: 'EV-1', revision: 1 }));
    expect(await repo.currentStreamVersion('MOLD-1')).toBe(1);

    await repo.appendEvent(makeEvent({ eventId: 'EV-2', revision: 2, kind: 'custody_transferred' }));
    expect(await repo.currentStreamVersion('MOLD-1')).toBe(2);

    const ev = await repo.getEvent('EV-2');
    expect(ev).toMatchObject({ eventId: 'EV-2', moldId: 'MOLD-1', revision: 2 });
  });

  it('版本不连续 → 抛 VERSION_CONFLICT', async () => {
    await repo.appendEvent(makeEvent({ eventId: 'EV-1', revision: 1 }));

    await expect(
      repo.appendEvent(makeEvent({ eventId: 'EV-3', revision: 3 })),
    ).rejects.toBeInstanceOf(PgRepoError);

    await expect(
      repo.appendEvent(makeEvent({ eventId: 'EV-3', revision: 3 })),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    expect(await repo.currentStreamVersion('MOLD-1')).toBe(1);
  });

  it('更正事件可按 correctedFromEventId 反查', async () => {
    await repo.appendEvent(makeEvent({ eventId: 'EV-1', revision: 1 }));
    await repo.appendEvent(
      makeEvent({
        eventId: 'EV-2',
        revision: 2,
        kind: 'custody_corrected',
        correctedFromEventId: 'EV-1',
      }),
    );

    const found = await repo.findCorrectionForOriginalEvent('EV-1');
    expect(found).toMatchObject({ eventId: 'EV-2', kind: 'custody_corrected' });
    expect(await repo.findCorrectionForOriginalEvent('EV-404')).toBeUndefined();
  });

  it('回执：save → get 往返（K1 按 api 分）', async () => {
    const receipt = {
      idempotencyKey: 'idem-mold-1',
      requestDigest: 'd'.repeat(64),
      response: {
        wireVersion: 'u22-mold-custody.design.1',
        commandCode: 'mold.correctCustodyRecord',
        receiptId: 'RCPT-1',
        commandRevisionId: 'REV-1',
        requestDigest: 'd'.repeat(64),
        committedAt: NOW.toISOString(),
        result: {
          moldId: 'MOLD-1',
          subjectId: 'SUBJ-1',
          control: {
            custodyStatus: 'in_custody',
            custodianSubjectId: 'SUBJ-1',
            position: { siteId: 'SITE-1', locationCode: 'LOC-A' },
            lastEventId: 'EV-2',
            revision: 2,
          },
          transfer: null,
          eventId: 'EV-2',
          eventKind: 'custody_corrected',
          financialEffect: false,
          technicalEligibilityEffect: 'unchanged',
        },
      },
    } as unknown as StoredReceipt;

    await repo.saveReceipt(receipt);
    expect(await repo.getReceipt('idem-mold-1')).toEqual(receipt);
    expect(await repo.getReceipt('idem-none')).toBeUndefined();
  });

  it('getEvidence 读回证据修订状态', async () => {
    await store.insert(KIND_EVIDENCE, 'REV-1', { revisionId: 'REV-1', status: 'complete' });
    expect(await repo.getEvidence('REV-1')).toMatchObject({ revisionId: 'REV-1', status: 'complete' });
    expect(await repo.getEvidence('REV-404')).toBeUndefined();
  });

  it('类型上满足 MoldCustodyRepo（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'appendEvent',
      'currentStreamVersion',
      'findCorrectionForOriginalEvent',
      'getEvent',
      'getEvidence',
      'getReceipt',
      'saveReceipt',
    ]);
  });
});
