import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryDraftRepository,
  ProductionReportError,
  createCreateDraftHandler,
  parseCreateDraftRequest,
} from './production.report.createDraft.handler.js';
import type { CreateDraftHandler, CreateDraftResponse } from './production.report.createDraft.handler.js';

type AnyRecord = Record<string, any>;

const SITE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORK_OPERATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UOM_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const APPROVAL_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SNAPSHOT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIXED_NOW = new Date('2024-05-01T08:30:00.000Z');

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function validRequest(): AnyRecord {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-01',
    reason: 'end of shift report',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      site: { id: SITE_ID, expectedVersion: 1 },
      body: {
        workOperation: { id: WORK_OPERATION_ID, expectedVersion: 1 },
        occurredAt: '2024-05-01T08:00:00Z',
        outputs: [
          {
            clientLineKey: 'line-1',
            lotId: LOT_ID,
            output: { value: '12.500000', uomId: UOM_ID },
            pieceCount: 5,
            weightKg: '10.250000',
            lengthMm: '0',
            qualityStatus: 'good',
          },
        ],
      },
    },
  };
}

interface Harness {
  handler: CreateDraftHandler;
  repo: InMemoryDraftRepository;
}

function makeHarness(): Harness {
  const repo = new InMemoryDraftRepository();
  let sequence = 0;
  const handler = createCreateDraftHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
    },
  });
  return { handler, repo };
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<ProductionReportError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProductionReportError);
    const failure = error as ProductionReportError;
    expect(failure.code).toBe(code);
    return failure;
  }
  throw new Error(`expected ProductionReportError with code ${code}`);
}

describe('production.report.createDraft', () => {
  it('creates a draft report and returns a completed command receipt', async () => {
    const { handler, repo } = makeHarness();

    const response: CreateDraftResponse = await handler(validRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-01T08:30:00.000Z');
    expect(response.receipt.receiptId).toMatch(UUID_RE);
    expect(response.receipt.affectedObjects.length).toBeGreaterThanOrEqual(1);
    expect(response.receipt.affectedObjects[0]?.objectType).toBe('production.report.draft');
    expect(response.receipt.affectedObjects[0]?.objectId).toBe(response.result.draftId);
    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe(1);
    expect(response.result.draftId).toMatch(UUID_RE);
    expect(repo.size).toBe(1);
  });

  it('rejects illegal parameters with VALIDATION_ERROR and writes nothing', async () => {
    const { handler, repo } = makeHarness();

    const missingSite = clone(validRequest());
    delete missingSite.payload.site;
    await expectErrorCode(handler(missingSite), 'VALIDATION_ERROR');

    const badSiteId = clone(validRequest());
    badSiteId.payload.site.id = 'not-a-uuid';
    await expectErrorCode(handler(badSiteId), 'VALIDATION_ERROR');

    const badVersion = clone(validRequest());
    badVersion.payload.site.expectedVersion = 0;
    await expectErrorCode(handler(badVersion), 'VALIDATION_ERROR');

    const extraProperty = clone(validRequest());
    extraProperty.unexpectedField = true;
    await expectErrorCode(handler(extraProperty), 'VALIDATION_ERROR');

    const zeroOutput = clone(validRequest());
    zeroOutput.payload.body.outputs[0].output.value = '0';
    await expectErrorCode(handler(zeroOutput), 'VALIDATION_ERROR');

    const badTimestamp = clone(validRequest());
    badTimestamp.payload.body.occurredAt = '2024-05-01 08:00:00';
    await expectErrorCode(handler(badTimestamp), 'VALIDATION_ERROR');

    const duplicateLineKey = clone(validRequest());
    duplicateLineKey.payload.body.outputs.push(clone(duplicateLineKey.payload.body.outputs[0]));
    await expectErrorCode(handler(duplicateLineKey), 'VALIDATION_ERROR');

    await expectErrorCode(handler('not-an-object'), 'VALIDATION_ERROR');
    await expectErrorCode(handler(null), 'VALIDATION_ERROR');

    expect(repo.size).toBe(0);
  });

  it('replays the stored receipt when the same idempotencyKey is submitted again', async () => {
    const { handler, repo } = makeHarness();

    const first = await handler(validRequest());
    const second = await handler(clone(validRequest()));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);
    expect(repo.size).toBe(1);
  });

  it('rejects a reused idempotencyKey that carries a different payload', async () => {
    const { handler, repo } = makeHarness();

    await handler(validRequest());

    const conflicting = clone(validRequest());
    conflicting.reason = 'a completely different reason';

    await expectErrorCode(handler(conflicting), 'IDEMPOTENCY_KEY_REUSED');
    expect(repo.size).toBe(1);
  });

  it('keeps a single command record under concurrent double submission', async () => {
    const { handler, repo } = makeHarness();

    const [first, second] = await Promise.all([
      handler(validRequest()),
      handler(clone(validRequest())),
    ]);

    expect(first.receipt.receiptId).toBe(second.receipt.receiptId);
    expect([first.receipt.replayed, second.receipt.replayed].filter(Boolean)).toHaveLength(1);
    expect(repo.size).toBe(1);
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT', async () => {
    const { handler, repo } = makeHarness();
    await repo.setObjectVersion('site', SITE_ID, 3);

    await expectErrorCode(handler(validRequest()), 'VERSION_CONFLICT');
    expect(repo.size).toBe(0);
  });

  it('normalizes a valid request through the parser', () => {
    const parsed = parseCreateDraftRequest(validRequest());

    expect(parsed.schemaVersion).toBe('u21-core.1');
    expect(parsed.payload.site).toEqual({ id: SITE_ID, expectedVersion: 1 });
    expect(parsed.payload.body.workOperation).toEqual({ id: WORK_OPERATION_ID, expectedVersion: 1 });
    expect(parsed.payload.body.outputs).toHaveLength(1);
    expect(parsed.payload.body.outputs[0]?.output.value).toBe('12.500000');
    expect(parsed.payload.body.outputs[0]?.qualityStatus).toBe('good');
  });
});
