import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CommandError,
  CreateDraftStore,
  createCreateDraftHandler,
  digestOf,
  type CreateDraftResponse,
} from './quality.samplingMethod.createDraft.handler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface MutableInstrumentLine {
  clientLineKey: string;
  instrumentId: string;
  sortNo: number;
}

interface MutableBody {
  schemaVersion: string;
  methodCode: string;
  methodName: string;
  baseMethodRevisionId: string | null;
  destructive: boolean;
  sharingAllowed: boolean;
  samplePieceUomId: string;
  applicableValueKinds: string[];
  windowPolicyCode: string;
  requiresInstrument: boolean;
  sopDocumentRevisionId: string;
  instruments: MutableInstrumentLine[];
}

interface MutableRequest {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: { body: MutableBody };
}

function baseRequest(): MutableRequest {
  return {
    schemaVersion: 'u21-sampling-method.1',
    idempotencyKey: 'idem-0001',
    businessDate: '2025-03-04',
    reason: '新建抽样方法草案',
    payload: {
      body: {
        schemaVersion: 'quality.sampling-method-draft.1',
        methodCode: 'SM-001',
        methodName: '来料抽样法',
        baseMethodRevisionId: null,
        destructive: false,
        sharingAllowed: true,
        samplePieceUomId: '11111111-1111-4111-8111-111111111111',
        applicableValueKinds: ['numeric'],
        windowPolicyCode: 'WIN-DEFAULT',
        requiresInstrument: true,
        sopDocumentRevisionId: '22222222-2222-4222-8222-222222222222',
        instruments: [
          {
            clientLineKey: 'line-1',
            instrumentId: '33333333-3333-4333-8333-333333333333',
            sortNo: 1,
          },
        ],
      },
    },
  };
}

async function captureError(promise: Promise<unknown>): Promise<CommandError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CommandError);
    return error as CommandError;
  }
  throw new Error('expected the command to fail but it resolved successfully');
}

describe('quality.samplingMethod.createDraft', () => {
  it('creates a sampling method draft and returns a completed receipt', async () => {
    const store = new CreateDraftStore();
    const handler = createCreateDraftHandler({
      store,
      now: (): Date => new Date('2025-03-04T10:00:00.000Z'),
    });
    const request = baseRequest();

    const response: CreateDraftResponse = await handler(request);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.receiptId).toMatch(UUID_RE);
    expect(response.receipt.completedAt).toBe('2025-03-04T10:00:00.000Z');
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const affected = response.receipt.affectedObjects[0];
    expect(affected?.objectType).toBe('domain_draft');
    expect(affected?.objectId).toBe(response.result.draftId);
    expect(affected?.revisionRef.kind).toBe('cas');
    expect(affected?.revisionRef.committedVersion).toBe('1');

    expect(response.result.draftType).toBe('quality.samplingMethod');
    expect(response.result.draftVersion).toBe('1');
    expect(response.result.draftId).toMatch(UUID_RE);
    expect(response.result.draftRevisionId).toMatch(UUID_RE);
    expect(response.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.result.contentDigest).toBe(digestOf(request.payload.body));

    expect(store.size).toBe(1);
    expect(store.commandCount).toBe(1);
    expect(store.getDraft(response.result.draftId)).toEqual(request.payload.body);
  });

  it('rejects invalid params with INVALID_REQUEST and stores nothing', async () => {
    const store = new CreateDraftStore();
    const handler = createCreateDraftHandler({ store });

    const missingReason = baseRequest();
    delete (missingReason as { reason?: string }).reason;
    expect((await captureError(handler(missingReason))).code).toBe('INVALID_REQUEST');

    const badUuid = baseRequest();
    badUuid.payload.body.samplePieceUomId = 'not-a-uuid';
    expect((await captureError(handler(badUuid))).code).toBe('INVALID_REQUEST');

    const badDate = baseRequest();
    badDate.businessDate = '2025-02-30';
    expect((await captureError(handler(badDate))).code).toBe('INVALID_REQUEST');

    const badSchemaVersion = baseRequest();
    badSchemaVersion.schemaVersion = 'u21-sampling-method.2';
    expect((await captureError(handler(badSchemaVersion))).code).toBe('INVALID_REQUEST');

    const destructiveSharing = baseRequest();
    destructiveSharing.payload.body.destructive = true;
    destructiveSharing.payload.body.sharingAllowed = true;
    expect((await captureError(handler(destructiveSharing))).code).toBe('INVALID_REQUEST');

    const numericWithoutInstrument = baseRequest();
    numericWithoutInstrument.payload.body.requiresInstrument = false;
    numericWithoutInstrument.payload.body.instruments = [];
    expect((await captureError(handler(numericWithoutInstrument))).code).toBe('INVALID_REQUEST');

    const instrumentWithoutLines = baseRequest();
    instrumentWithoutLines.payload.body.instruments = [];
    expect((await captureError(handler(instrumentWithoutLines))).code).toBe('INVALID_REQUEST');

    const duplicateValueKinds = baseRequest();
    duplicateValueKinds.payload.body.applicableValueKinds = ['text', 'text'];
    expect((await captureError(handler(duplicateValueKinds))).code).toBe('INVALID_REQUEST');

    const extraKey = baseRequest() as MutableRequest & { extra?: string };
    extraKey.extra = 'not-allowed';
    expect((await captureError(handler(extraKey))).code).toBe('INVALID_REQUEST');

    expect(store.size).toBe(0);
    expect(store.commandCount).toBe(0);
  });

  it('replays the same request idempotently without creating a second draft', async () => {
    const store = new CreateDraftStore();
    const handler = createCreateDraftHandler({ store });
    const request = baseRequest();

    const first = await handler(request);
    const second = await handler(request);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftRevisionId).toBe(first.result.draftRevisionId);
    expect(second.result.contentDigest).toBe(first.result.contentDigest);

    expect(store.size).toBe(1);
    expect(store.commandCount).toBe(1);
  });

  it('rejects reusing an idempotency key with a different payload', async () => {
    const store = new CreateDraftStore();
    const handler = createCreateDraftHandler({ store });

    await handler(baseRequest());

    const conflicting = baseRequest();
    conflicting.payload.body.methodName = '另一个抽样方法';

    const error = await captureError(handler(conflicting));
    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details?.idempotencyKey).toBe('idem-0001');

    expect(store.size).toBe(1);
  });

  it('accepts a non-destructive shared method without numeric kinds and no instruments', async () => {
    const store = new CreateDraftStore();
    const handler = createCreateDraftHandler({ store });

    const request = baseRequest();
    request.payload.body.applicableValueKinds = ['text', 'evidence'];
    request.payload.body.requiresInstrument = false;
    request.payload.body.instruments = [];
    request.payload.body.sharingAllowed = true;

    const response = await handler(request);

    expect(response.status).toBe('completed');
    expect(response.receipt.affectedObjects[0]?.revisionRef.committedVersion).toBe('1');
    expect(store.getDraft(response.result.draftId)?.instruments).toEqual([]);
  });
});
