import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryReleaseExemptQuantityRepo,
  QualityCommandError,
  handleReleaseExemptQuantity,
} from './quality.releaseExemptQuantity.handler.js';

const BASIS_ID = '44444444-4444-4444-8444-444444444444';
const CONTROL_ID = '11111111-1111-4111-8111-111111111111';
const LOT_ID = '22222222-2222-4222-8222-222222222222';
const BALANCE_ID = '33333333-3333-4333-8333-333333333333';

const COMPLETED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-exemption-candidate.1',
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-20',
    reason: 'release exempt quantity for lot L-1',
    payload: {
      basisRevisionId: BASIS_ID,
      control: { id: CONTROL_ID, expectedVersion: '7' },
      lot: { id: LOT_ID, expectedVersion: '3' },
      sourceBalance: { id: BALANCE_ID, expectedVersion: '9007199254740993' },
    },
  };
}

function makeIdFactory(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    const suffix = counter.toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${suffix}`;
  };
}

describe('quality.releaseExemptQuantity', () => {
  it('releases the exempt quantity and returns a completed receipt (happy path)', async () => {
    const repo = new InMemoryReleaseExemptQuantityRepo();
    const response = await handleReleaseExemptQuantity(validRequest(), {
      repo,
      now: () => new Date('2024-05-20T10:00:00.123Z'),
      idFactory: makeIdFactory(),
    });

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('exemption_quantity_released');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.completedAt).toBe('2024-05-20T10:00:00.123000Z');
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_RE);

    expect(response.result.basisRevisionId).toBe(BASIS_ID);
    expect(response.result.control).toEqual({
      basisRevisionId: BASIS_ID,
      controlId: CONTROL_ID,
      version: '8',
    });

    expect(response.receipt.affectedObjects).toHaveLength(3);
    expect(response.receipt.affectedObjects.map((object) => object.objectType)).toEqual([
      'quality_exemption_basis_control',
      'inventory_dimension_balance',
      'inventory_balance',
    ]);
    expect(
      response.receipt.affectedObjects.every((object) => object.revisionRef.kind === 'cas'),
    ).toBe(true);

    const balance = response.receipt.affectedObjects.find(
      (object) => object.objectType === 'inventory_balance',
    );
    expect(balance?.objectId).toBe(BALANCE_ID);
    expect(balance?.revisionRef.committedVersion).toBe('9007199254740994');
  });

  it('replays the stored receipt for a duplicate submission (idempotency)', async () => {
    const repo = new InMemoryReleaseExemptQuantityRepo();

    const first = await handleReleaseExemptQuantity(validRequest(), { repo });
    const second = await handleReleaseExemptQuantity(validRequest(), { repo });

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
  });

  it('rejects a reused idempotency key carrying a different body (idempotency conflict)', async () => {
    const repo = new InMemoryReleaseExemptQuantityRepo();
    await handleReleaseExemptQuantity(validRequest(), { repo });

    const conflicting = { ...validRequest(), reason: 'a completely different reason' };
    await expect(handleReleaseExemptQuantity(conflicting, { repo })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      httpStatus: 409,
    });
  });

  it('rejects invalid arguments with INVALID_ARGUMENT (validation)', async () => {
    const repo = new InMemoryReleaseExemptQuantityRepo();

    const invalidBodies: unknown[] = [
      { ...validRequest(), schemaVersion: 'u21-exemption-candidate.0' },
      { ...validRequest(), idempotencyKey: '' },
      { ...validRequest(), businessDate: '2024-02-30' },
      { ...validRequest(), reason: '' },
      { ...validRequest(), unexpectedField: true },
      {
        ...validRequest(),
        payload: {
          basisRevisionId: BASIS_ID,
          control: { id: CONTROL_ID, expectedVersion: '0' },
        },
      },
      {
        ...validRequest(),
        payload: { basisRevisionId: 'not-a-uuid', control: { id: CONTROL_ID, expectedVersion: '7' } },
      },
      {},
    ];

    for (const body of invalidBodies) {
      await expect(handleReleaseExemptQuantity(body, { repo })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        httpStatus: 400,
      });
    }

    await expect(handleReleaseExemptQuantity(null, { repo })).rejects.toBeInstanceOf(
      QualityCommandError,
    );
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT (CAS)', async () => {
    const repo = new InMemoryReleaseExemptQuantityRepo();
    await handleReleaseExemptQuantity(validRequest(), { repo });

    const stale = { ...validRequest(), idempotencyKey: 'idem-0002' };
    await expect(handleReleaseExemptQuantity(stale, { repo })).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      httpStatus: 409,
    });
  });

  it('tolerates forward compatible payload properties outside the frozen excerpt', async () => {
    const repo = new InMemoryReleaseExemptQuantityRepo();
    const base = validRequest();
    const payload = base.payload as Record<string, unknown>;

    const response = await handleReleaseExemptQuantity(
      { ...base, payload: { ...payload, exemptQuantity: '12' } },
      { repo },
    );

    expect(response.status).toBe('completed');
    expect(response.receipt.resultKind).toBe('exemption_quantity_released');
    expect(response.result.control.version).toBe('8');
  });
});
