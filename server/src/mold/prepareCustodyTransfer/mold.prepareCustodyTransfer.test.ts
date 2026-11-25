import { beforeEach, describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  WIRE_VERSION,
  createInMemoryMoldCustodyStore,
  createPrepareCustodyTransferHandler,
  type MoldCustodyStore,
  type MoldSubjectRecord,
  type PrepareCustodyTransferHandler,
  type PrepareCustodyTransferRequest,
} from './mold.prepareCustodyTransfer.handler.js';

const SUBJECT: MoldSubjectRecord = {
  sourceNamespace: 'erp.mold',
  sourceKey: 'MOLD-0001',
  moldId: '11111111-1111-4111-8111-111111111111',
  subjectId: '22222222-2222-4222-8222-222222222222',
  controlRevisionId: '33333333-3333-4333-8333-333333333333',
  custodyState: 'in_custody',
  holderLocationId: '44444444-4444-4444-8444-444444444444',
  holderPartnerId: null,
};

const PARTNER_ID = '77777777-7777-4777-8777-777777777777';
const MAINTENANCE_REQUEST_ID = '88888888-8888-4888-8888-888888888888';
const EVIDENCE_REVISION_ID = '99999999-9999-4999-8999-999999999999';

function buildRequest(
  payloadOverrides: Partial<PrepareCustodyTransferRequest['payload']> = {},
): PrepareCustodyTransferRequest {
  return {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header: {
      requestId: '55555555-5555-4555-8555-555555555555',
      idempotencyKey: 'idem-mold-0001',
      actorId: '66666666-6666-4666-8666-666666666666',
    },
    payload: {
      expected: { controlRevisionId: SUBJECT.controlRevisionId },
      intent: {
        direction: 'send_for_repair',
        fromLocationId: SUBJECT.holderLocationId,
        toLocationId: null,
        externalPartnerId: PARTNER_ID,
      },
      maintenanceRequestId: MAINTENANCE_REQUEST_ID,
      maintenanceId: null,
      expectedReceiverEvidenceRevisionId: EVIDENCE_REVISION_ID,
      sourceNamespace: SUBJECT.sourceNamespace,
      sourceKey: SUBJECT.sourceKey,
      ...payloadOverrides,
    },
  };
}

let store: MoldCustodyStore;
let handler: PrepareCustodyTransferHandler;

beforeEach(() => {
  store = createInMemoryMoldCustodyStore([SUBJECT]);
  handler = createPrepareCustodyTransferHandler(store, {
    now: () => new Date('2024-05-01T10:00:00.000Z'),
  });
});

describe('mold.prepareCustodyTransfer', () => {
  it('prepares a custody transfer and returns a schema-conformant receipt', () => {
    const outcome = handler(buildRequest());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error(`unexpected failure: ${outcome.error.code}`);
    const { response } = outcome;

    expect(response.wireVersion).toBe(WIRE_VERSION);
    expect(response.commandCode).toBe(COMMAND_CODE);
    expect(response.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(response.commandRevisionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(response.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.committedAt).toBe('2024-05-01T10:00:00.000000Z');

    expect(response.result.moldId).toBe(SUBJECT.moldId);
    expect(response.result.subjectId).toBe(SUBJECT.subjectId);
    expect(response.result.control.controlRevisionId).toBe(SUBJECT.controlRevisionId);
    expect(response.result.control.holderLocationId).toBe(SUBJECT.holderLocationId);
    expect(response.result.transfer.transferState).toBe('prepared');
    expect(response.result.transfer.direction).toBe('send_for_repair');
    expect(response.result.transfer.externalPartnerId).toBe(PARTNER_ID);
    expect(response.result.eventId).toBeNull();
    expect(response.result.eventKind).toBeNull();
    expect(response.result.financialEffect).toBe(false);
    expect(response.result.technicalEligibilityEffect).toBe('unchanged');
    expect(store.receiptCount()).toBe(1);
  });

  it('rejects an invalid payload with MOLD_INVALID_PAYLOAD and field details', () => {
    const invalidInternalMove = handler(
      buildRequest({
        intent: {
          direction: 'internal_move',
          fromLocationId: SUBJECT.holderLocationId,
          toLocationId: SUBJECT.holderLocationId,
          externalPartnerId: PARTNER_ID,
        },
      }),
    );

    expect(invalidInternalMove.ok).toBe(false);
    if (invalidInternalMove.ok) throw new Error('expected validation failure');
    expect(invalidInternalMove.error.code).toBe('MOLD_INVALID_PAYLOAD');
    expect(invalidInternalMove.error.httpStatus).toBe(400);
    expect(
      invalidInternalMove.error.details.some((detail) =>
        detail.startsWith('payload.intent.externalPartnerId'),
      ),
    ).toBe(true);

    const missingMaintenanceRequest = handler(
      buildRequest({ maintenanceRequestId: null, maintenanceId: null }),
    );
    expect(missingMaintenanceRequest.ok).toBe(false);
    if (missingMaintenanceRequest.ok) throw new Error('expected validation failure');
    expect(missingMaintenanceRequest.error.code).toBe('MOLD_INVALID_PAYLOAD');
    expect(
      missingMaintenanceRequest.error.details.some((detail) =>
        detail.startsWith('payload.maintenanceRequestId'),
      ),
    ).toBe(true);
    expect(store.receiptCount()).toBe(0);
  });

  it('is idempotent: a repeated submission returns the original receipt', () => {
    const first = handler(buildRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected success');

    const second = handler(buildRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('expected success');

    expect(second.response.receiptId).toBe(first.response.receiptId);
    expect(second.response.commandRevisionId).toBe(first.response.commandRevisionId);
    expect(second.response.requestDigest).toBe(first.response.requestDigest);
    expect(second.response.committedAt).toBe(first.response.committedAt);
    expect(store.receiptCount()).toBe(1);
  });

  it('rejects a conflicting resubmission on the same source key with MOLD_IDEMPOTENCY_CONFLICT', () => {
    const first = handler(buildRequest());
    expect(first.ok).toBe(true);

    const conflicting = handler(
      buildRequest({ expectedReceiverEvidenceRevisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    );

    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) throw new Error('expected idempotency conflict');
    expect(conflicting.error.code).toBe('MOLD_IDEMPOTENCY_CONFLICT');
    expect(conflicting.error.httpStatus).toBe(409);
    expect(store.receiptCount()).toBe(1);
  });

  it('rejects an unknown subject and a stale control revision', () => {
    const unknownSubject = handler(buildRequest({ sourceKey: 'MOLD-9999' }));
    expect(unknownSubject.ok).toBe(false);
    if (unknownSubject.ok) throw new Error('expected subject-not-found failure');
    expect(unknownSubject.error.code).toBe('MOLD_SUBJECT_NOT_FOUND');
    expect(unknownSubject.error.httpStatus).toBe(404);

    const stale = handler(
      buildRequest({ expected: { controlRevisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } }),
    );
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error('expected stale revision failure');
    expect(stale.error.code).toBe('MOLD_STALE_CONTROL_REVISION');
    expect(stale.error.httpStatus).toBe(409);
  });

  it('rejects a wrong wire version and a non-object body with envelope error codes', () => {
    const wrongWire = handler({ ...buildRequest(), wireVersion: 'u22-mold-custody.design.0' });
    expect(wrongWire.ok).toBe(false);
    if (wrongWire.ok) throw new Error('expected wire version failure');
    expect(wrongWire.error.code).toBe('MOLD_UNSUPPORTED_WIRE_VERSION');

    const notAnObject = handler('mold.prepareCustodyTransfer');
    expect(notAnObject.ok).toBe(false);
    if (notAnObject.ok) throw new Error('expected request failure');
    expect(notAnObject.error.code).toBe('MOLD_INVALID_REQUEST');
  });
});
