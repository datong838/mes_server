import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  ErrorCodes,
  InMemoryReverseExemptQuantityRepo,
  RESULT_KIND,
  ReverseExemptQuantityError,
  createReverseExemptQuantityHandler,
  formatCompletedAt,
  fromMicroUnits,
  parseReverseExemptQuantityRequest,
  toMicroUnits,
  toErrorEnvelope,
} from './quality.reverseExemptQuantity.handler.js';

const CONTROL_ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_BINDING_ID = '22222222-2222-4222-8222-222222222222';
const BASIS_REVISION_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const BASIS_USE_ID = 'bbbbbbbb-1111-4111-8111-111111111111';
const RELEASE_ID = 'cccccccc-1111-4111-8111-111111111111';
const UOM_ID = 'dddddddd-1111-4111-8111-111111111111';
const SNAPSHOT_ID = 'eeeeeeee-1111-4111-8111-111111111111';
const VALIDATION_REPORT_ID = 'ffffffff-1111-4111-8111-111111111111';

const EXEMPTED_MICRO = 100_000_000n; // 100.000000

type JsonRecord = Record<string, any>;

function makeRequest(): JsonRecord {
  return {
    schemaVersion: 'u21-exemption-candidate.1',
    idempotencyKey: 'idem-reverse-0001',
    businessDate: '2025-03-04',
    reason: 'reverse exempted quantity after re-inspection',
    payload: {
      basisRevisionId: BASIS_REVISION_ID,
      basisUseId: BASIS_USE_ID,
      releaseId: RELEASE_ID,
      control: { id: CONTROL_ID, expectedVersion: '3' },
      quantity: { value: '12.5', uomId: UOM_ID },
      approval: {
        approvalBinding: { id: APPROVAL_BINDING_ID, expectedVersion: '2' },
        dependencySnapshotId: SNAPSHOT_ID,
        validationReportId: VALIDATION_REPORT_ID,
      },
    },
  };
}

function setup() {
  const repo = new InMemoryReverseExemptQuantityRepo();
  repo.seedControl({
    id: CONTROL_ID,
    basisRevisionId: BASIS_REVISION_ID,
    basisUseId: BASIS_USE_ID,
    releaseId: RELEASE_ID,
    version: 3n,
    exemptedQuantityMicro: EXEMPTED_MICRO,
  });
  repo.seedApprovalBinding({ id: APPROVAL_BINDING_ID, version: 2n });
  const handler = createReverseExemptQuantityHandler({
    repo,
    now: () => new Date('2025-03-04T10:20:30.123Z'),
  });
  return { repo, handler };
}

describe('decimal helpers', () => {
  it('round-trips decimal quantity strings through micro units', () => {
    expect(toMicroUnits('12.5')).toBe(12_500_000n);
    expect(toMicroUnits('0.000001')).toBe(1n);
    expect(fromMicroUnits(12_500_000n)).toBe('12.5');
    expect(fromMicroUnits(1n)).toBe('0.000001');
    expect(fromMicroUnits(87_500_000n)).toBe('87.5');
  });
});

describe('quality.reverseExemptQuantity handler', () => {
  it('reverses the exempt quantity and returns a completed receipt', async () => {
    const { repo, handler } = setup();

    const response = await handler(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe(RESULT_KIND);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-reverse-0001');
    expect(response.receipt.completedAt).toBe('2025-03-04T10:20:30.123000Z');
    expect(response.receipt.affectedObjects).toHaveLength(6);
    expect(response.receipt.affectedObjects.map((item) => item.objectType)).toEqual([
      'domain_draft',
      'quality_exemption_basis_control',
      'approval_command_binding',
      'inventory_balance',
      'inventory_dimension_balance',
      'inventory_dimension_availability_state',
    ]);
    expect(response.receipt.affectedObjects[1]).toEqual({
      objectType: 'quality_exemption_basis_control',
      objectId: CONTROL_ID,
      revisionRef: { kind: 'cas', committedVersion: '4' },
    });

    expect(response.result.basisRevisionId).toBe(BASIS_REVISION_ID);
    expect(response.result.basisUseId).toBe(BASIS_USE_ID);
    expect(response.result.releaseId).toBe(RELEASE_ID);
    expect(response.result.releaseReversalId).toBeTypeOf('string');
    expect(response.result.control).toEqual({
      basisRevisionId: BASIS_REVISION_ID,
      controlId: CONTROL_ID,
      version: '4',
    });

    const control = repo.peekControl(CONTROL_ID);
    expect(control?.version).toBe(4n);
    expect(control?.exemptedQuantityMicro).toBe(87_500_000n);
    expect(repo.peekApprovalBinding(APPROVAL_BINDING_ID)?.version).toBe(3n);
  });

  it('is idempotent when the same key and payload are submitted twice', async () => {
    const { repo, handler } = setup();
    const request = makeRequest();

    const first = await handler(request);
    const second = await handler(makeRequest());

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.replayed).toBe(true);
    expect(first.receipt.replayed).toBe(false);
    expect(second.result).toEqual(first.result);

    // side effects applied exactly once
    const control = repo.peekControl(CONTROL_ID);
    expect(control?.version).toBe(4n);
    expect(control?.exemptedQuantityMicro).toBe(87_500_000n);
  });

  it('rejects a request without idempotencyKey (parameter validation)', async () => {
    const { handler } = setup();
    const request = makeRequest();
    delete request.idempotencyKey;

    await expect(handler(request)).rejects.toMatchObject({
      name: 'ReverseExemptQuantityError',
      code: ErrorCodes.VALIDATION_FAILED,
      status: 400,
      details: { path: '$.idempotencyKey' },
    });
  });

  it('rejects a non-positive quantity value', async () => {
    const { handler } = setup();
    const request = makeRequest();
    request.payload.quantity.value = '0.000000';

    await expect(handler(request)).rejects.toMatchObject({
      code: ErrorCodes.VALIDATION_FAILED,
      status: 400,
      details: { path: '$.payload.quantity.value' },
    });
  });

  it('rejects malformed UUIDs and unknown properties', async () => {
    const { handler } = setup();

    const badUuid = makeRequest();
    badUuid.payload.control.id = 'not-a-uuid';
    await expect(handler(badUuid)).rejects.toMatchObject({
      code: ErrorCodes.VALIDATION_FAILED,
      details: { path: '$.payload.control.id' },
    });

    const unknownProp = makeRequest();
    unknownProp.payload.unexpectedField = 1;
    await expect(handler(unknownProp)).rejects.toMatchObject({
      code: ErrorCodes.VALIDATION_FAILED,
      details: { path: '$.payload.unexpectedField' },
    });
  });

  it('rejects reuse of an idempotencyKey with a different payload', async () => {
    const { handler } = setup();
    await handler(makeRequest());

    const conflicting = makeRequest();
    conflicting.payload.quantity.value = '13';

    await expect(handler(conflicting)).rejects.toMatchObject({
      code: ErrorCodes.IDEMPOTENCY_CONFLICT,
      status: 409,
    });
  });

  it('rejects a stale control expectedVersion (CAS conflict)', async () => {
    const { handler } = setup();
    const request = makeRequest();
    request.payload.control.expectedVersion = '2';

    await expect(handler(request)).rejects.toMatchObject({
      code: ErrorCodes.VERSION_CONFLICT,
      status: 409,
      details: { controlId: CONTROL_ID, expectedVersion: '2', actualVersion: '3' },
    });
  });

  it('rejects a reversal larger than the remaining exempted quantity', async () => {
    const { repo, handler } = setup();
    repo.seedControl({
      id: CONTROL_ID,
      basisRevisionId: BASIS_REVISION_ID,
      basisUseId: BASIS_USE_ID,
      releaseId: RELEASE_ID,
      version: 3n,
      exemptedQuantityMicro: 1_000_000n, // 1.000000
    });

    await expect(handler(makeRequest())).rejects.toMatchObject({
      code: ErrorCodes.QUANTITY_EXCEEDS_EXEMPTED,
      status: 409,
    });
  });

  it('omits release reversal ids when no release is referenced', async () => {
    const { handler } = setup();
    const request = makeRequest();
    delete request.payload.releaseId;

    const response = await handler(request);

    expect(response.result.releaseId).toBeUndefined();
    expect(response.result.releaseReversalId).toBeUndefined();
    expect(response.receipt.affectedObjects).toHaveLength(6);
  });
});

describe('parseReverseExemptQuantityRequest', () => {
  it('accepts a well formed request', () => {
    const parsed = parseReverseExemptQuantityRequest(makeRequest());
    expect(parsed.schemaVersion).toBe('u21-exemption-candidate.1');
    expect(parsed.payload.quantity.value).toBe('12.5');
    expect(parsed.payload.control.expectedVersion).toBe('3');
  });

  it('rejects an unknown schemaVersion', () => {
    const request = makeRequest();
    request.schemaVersion = 'u21-exemption-candidate.0';
    expect(() => parseReverseExemptQuantityRequest(request)).toThrowError(ReverseExemptQuantityError);
    expect(() => parseReverseExemptQuantityRequest(request)).toThrowError(/schemaVersion/);
  });

  it('rejects an invalid calendar businessDate', () => {
    const request = makeRequest();
    request.businessDate = '2025-02-30';
    expect(() => parseReverseExemptQuantityRequest(request)).toThrowError(/businessDate/);
  });

  it('rejects a version expressed as a JS number', () => {
    const request = makeRequest();
    request.payload.control.expectedVersion = 3;
    expect(() => parseReverseExemptQuantityRequest(request)).toThrowError(/expectedVersion/);
  });
});

describe('error envelope + timestamp helpers', () => {
  it('maps a domain error to an HTTP envelope', () => {
    const envelope = toErrorEnvelope(
      new ReverseExemptQuantityError(ErrorCodes.VERSION_CONFLICT, 'conflict', 409, { a: 1 }),
    );
    expect(envelope).toEqual({
      status: 409,
      body: { error: { code: 'VERSION_CONFLICT', message: 'conflict', details: { a: 1 } } },
    });
  });

  it('maps an unknown error to a 500 envelope', () => {
    expect(toErrorEnvelope(new Error('boom')).status).toBe(500);
    expect(toErrorEnvelope(new Error('boom')).body.error.code).toBe('INTERNAL_ERROR');
  });

  it('formats completedAt with microsecond precision', () => {
    const text = formatCompletedAt(new Date('2025-03-04T10:20:30.123Z'));
    expect(text).toBe('2025-03-04T10:20:30.123000Z');
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });
});
