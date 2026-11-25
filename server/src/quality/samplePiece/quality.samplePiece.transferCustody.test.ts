import { describe, expect, it } from 'vitest';

import {
  createTransferCustodyHandler,
  InMemoryTransferCustodyRepo,
  isTransferCustodyError,
  type TransferCustodyError,
  type ValidationIssue,
} from './quality.samplePiece.transferCustody.handler.js';

const PIECE_CONTROL_ID = '11111111-1111-4111-8111-111111111111';
const PIECE_ID = '22222222-2222-4222-8222-222222222222';
const OPERATOR_ID = '33333333-3333-4333-8333-333333333333';
const REVISION_ID = '44444444-4444-4444-8444-444444444444';
const KEEPER_ID = '55555555-5555-4555-8555-555555555555';
const LOCATION_ID = '66666666-6666-4666-8666-666666666666';
const RECEIPT_REVISION_ID = '77777777-7777-4777-8777-777777777777';

interface BuildOverrides {
  idempotencyKey?: string;
  reason?: string;
  expectedVersion?: string;
  handover?: unknown;
}

function buildRequest(overrides: BuildOverrides = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u21-physical-sampling.1',
    idempotencyKey: overrides.idempotencyKey ?? 'idem-transfer-0001',
    businessDate: '2024-05-01',
    reason: overrides.reason ?? '样品移交至留样柜',
    payload: {
      pieceControl: {
        id: PIECE_CONTROL_ID,
        expectedVersion: overrides.expectedVersion ?? '3',
      },
      sourceInputRevisionId: REVISION_ID,
      actualStateOperatorId: OPERATOR_ID,
      handedAt: '2024-05-01T08:30:00.000000Z',
      handover: overrides.handover ?? {
        kind: 'confirmed_storage',
        toKeeperId: KEEPER_ID,
        toStorageLocationId: LOCATION_ID,
        receiptInputRevisionId: RECEIPT_REVISION_ID,
      },
    },
  };
}

function setup(options: { version?: string; seed?: boolean } = {}) {
  const repo = new InMemoryTransferCustodyRepo();
  if (options.seed !== false) {
    repo.seedPieceControl({
      id: PIECE_CONTROL_ID,
      pieceId: PIECE_ID,
      version: BigInt(options.version ?? '3'),
      custodyState: 'in_lab',
      keeperId: null,
      storageLocationId: null,
    });
  }

  let sequence = 0;
  const handler = createTransferCustodyHandler({
    repo,
    clock: () => new Date('2024-05-01T08:31:00.000Z'),
    newId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
  });

  return { repo, handler };
}

async function captureError(work: () => Promise<unknown>): Promise<TransferCustodyError> {
  try {
    await work();
  } catch (error) {
    if (isTransferCustodyError(error)) return error;
    throw error;
  }
  throw new Error('expected the handler to reject, but it resolved');
}

function issuesOf(error: TransferCustodyError): ValidationIssue[] {
  const issues = error.details.issues;
  return Array.isArray(issues) ? (issues as ValidationIssue[]) : [];
}

describe('quality.samplePiece.transferCustody', () => {
  it('records a confirmed storage custody transfer and bumps the CAS version', async () => {
    const { repo, handler } = setup();

    const response = await handler.handle(buildRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.samplePiece.transferCustody');
    expect(response.receipt.resultKind).toBe('sample_custody_recorded');
    expect(response.receipt.idempotencyKey).toBe('idem-transfer-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-01T08:31:00.000000Z');
    expect(response.receipt.receiptId).toBe('00000000-0000-4000-8000-000000000001');
    expect(response.receipt.affectedObjects).toHaveLength(1);
    expect(response.receipt.affectedObjects[0]).toMatchObject({
      objectType: 'quality_sample_piece_control',
      objectId: PIECE_CONTROL_ID,
      revisionRef: { kind: 'cas', committedVersion: '4' },
    });
    expect(response.result.piece).toEqual({
      pieceId: PIECE_ID,
      controlId: PIECE_CONTROL_ID,
      version: '4',
    });

    const stored = await repo.getPieceControl(PIECE_CONTROL_ID);
    expect(stored?.version).toBe(BigInt('4'));
    expect(stored?.custodyState).toBe('confirmed_storage');
    expect(stored?.keeperId).toBe(KEEPER_ID);
    expect(stored?.storageLocationId).toBe(LOCATION_ID);
  });

  it('rejects invalid payloads with VALIDATION_ERROR and keeps the aggregate untouched', async () => {
    const { repo, handler } = setup();

    const emptyReason = await captureError(() => handler.handle(buildRequest({ reason: '' })));
    expect(emptyReason.code).toBe('VALIDATION_ERROR');
    expect(emptyReason.httpStatus).toBe(400);
    expect(issuesOf(emptyReason).map((issue) => issue.path)).toContain('/reason');

    const badUuidRequest = buildRequest();
    (badUuidRequest.payload as Record<string, unknown>).pieceControl = {
      id: 'not-a-uuid',
      expectedVersion: '3',
    };
    const badUuid = await captureError(() => handler.handle(badUuidRequest));
    expect(issuesOf(badUuid).map((issue) => issue.path)).toContain('/payload/pieceControl/id');

    const badVersion = await captureError(() =>
      handler.handle(buildRequest({ expectedVersion: '0003' })),
    );
    expect(issuesOf(badVersion).map((issue) => issue.path)).toContain(
      '/payload/pieceControl/expectedVersion',
    );

    const overflowVersion = await captureError(() =>
      handler.handle(buildRequest({ expectedVersion: '9223372036854775808' })),
    );
    expect(issuesOf(overflowVersion).map((issue) => issue.path)).toContain(
      '/payload/pieceControl/expectedVersion',
    );

    const unknownHandover = await captureError(() =>
      handler.handle(buildRequest({ handover: { kind: 'lost_in_transit' } })),
    );
    expect(issuesOf(unknownHandover).map((issue) => issue.path)).toContain(
      '/payload/handover/kind',
    );

    const extraKeyRequest = buildRequest();
    extraKeyRequest.unexpected = true;
    const extraKey = await captureError(() => handler.handle(extraKeyRequest));
    expect(issuesOf(extraKey).map((issue) => issue.path)).toContain('/unexpected');

    const notAnObject = await captureError(() => handler.handle(null));
    expect(notAnObject.code).toBe('VALIDATION_ERROR');

    const stored = await repo.getPieceControl(PIECE_CONTROL_ID);
    expect(stored?.version).toBe(BigInt('3'));
    expect(stored?.custodyState).toBe('in_lab');

    const replayOfNothing = await repo.findIdempotencyRecord('idem-transfer-0001');
    expect(replayOfNothing).toBeUndefined();
  });

  it('replays the receipt when the same idempotencyKey is submitted again', async () => {
    const { repo, handler } = setup();

    const first = await handler.handle(buildRequest());
    const second = await handler.handle(buildRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.piece.version).toBe('4');

    const stored = await repo.getPieceControl(PIECE_CONTROL_ID);
    expect(stored?.version).toBe(BigInt('4'));
  });

  it('serialises concurrent duplicate submissions into a single commit', async () => {
    const { repo, handler } = setup();

    const [a, b] = await Promise.all([
      handler.handle(buildRequest()),
      handler.handle(buildRequest()),
    ]);

    expect(a.receipt.receiptId).toBe(b.receipt.receiptId);
    expect([a.receipt.replayed, b.receipt.replayed].filter((flag) => flag === false)).toHaveLength(1);

    const stored = await repo.getPieceControl(PIECE_CONTROL_ID);
    expect(stored?.version).toBe(BigInt('4'));
  });

  it('rejects reuse of an idempotencyKey with a different body', async () => {
    const { handler } = setup();

    await handler.handle(buildRequest());
    const error = await captureError(() =>
      handler.handle(buildRequest({ reason: '同 key 不同理由，必须冲突' })),
    );

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details.idempotencyKey).toBe('idem-transfer-0001');
  });

  it('rejects a stale expectedVersion with a CAS conflict', async () => {
    const { repo, handler } = setup();

    const error = await captureError(() => handler.handle(buildRequest({ expectedVersion: '2' })));

    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details).toMatchObject({ expectedVersion: '2', actualVersion: '3' });

    const stored = await repo.getPieceControl(PIECE_CONTROL_ID);
    expect(stored?.version).toBe(BigInt('3'));
  });

  it('reports PIECE_NOT_FOUND when the sample piece control does not exist', async () => {
    const { handler } = setup({ seed: false });

    const error = await captureError(() => handler.handle(buildRequest()));

    expect(error.code).toBe('PIECE_NOT_FOUND');
    expect(error.httpStatus).toBe(404);
    expect(error.details.pieceControlId).toBe(PIECE_CONTROL_ID);
  });

  it('records a pending handover with unresolved keepers', async () => {
    const { repo, handler } = setup();

    const response = await handler.handle(
      buildRequest({
        idempotencyKey: 'idem-transfer-pending',
        handover: {
          kind: 'pending_handover',
          intendedKeeperId: null,
          intendedStorageLocationId: LOCATION_ID,
        },
      }),
    );

    expect(response.status).toBe('completed');
    expect(response.result.piece.version).toBe('4');

    const stored = await repo.getPieceControl(PIECE_CONTROL_ID);
    expect(stored?.custodyState).toBe('pending_handover');
    expect(stored?.keeperId).toBeNull();
    expect(stored?.storageLocationId).toBe(LOCATION_ID);
  });
});
