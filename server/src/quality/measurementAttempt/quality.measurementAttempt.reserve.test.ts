import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { handler, type ReserveRequest } from './quality.measurementAttempt.reserve.handler.js';

function makeRequest(overrides: Partial<ReserveRequest> = {}): ReserveRequest {
  const base: ReserveRequest = {
    schemaVersion: 'u21-physical-sampling.1',
    idempotencyKey: randomUUID(),
    businessDate: '2024-06-01',
    reason: 'reserve measurement attempts',
    payload: {
      inspection: { id: randomUUID(), expectedVersion: '1' },
      collectionControl: { id: randomUUID(), expectedVersion: '1' },
      groupId: randomUUID(),
      pieceControls: [
        { id: randomUUID(), expectedVersion: '1' },
        { id: randomUUID(), expectedVersion: '1' },
      ],
    },
  };
  return { ...base, ...overrides };
}

describe('quality.measurementAttempt.reserve', () => {
  it('reserves a measurement attempt and returns a completed receipt', async () => {
    const request = makeRequest();
    const response = await handler(request);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.measurementAttempt.reserve');
    expect(response.receipt.resultKind).toBe('measurement_attempt_reserved');
    expect(response.receipt.idempotencyKey).toBe(request.idempotencyKey);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.result.attempt.status).toBe('reserved');
    expect(response.result.attempt.version).toBe('1');
    expect(response.result.pieces).toHaveLength(2);
    expect(response.receipt.affectedObjects.some((item) => item.objectType === 'quality_measurement_attempt_control')).toBe(true);
    expect(response.receipt.affectedObjects.filter((item) => item.objectType === 'quality_sample_piece_control')).toHaveLength(2);
  });

  it('rejects invalid request parameters with INVALID_REQUEST', async () => {
    await expect(handler(null)).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
    await expect(handler({ ...makeRequest(), schemaVersion: 'wrong-version' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    const missingPieces = makeRequest();
    missingPieces.payload.pieceControls = [];
    await expect(handler(missingPieces)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    const malformedPiece = makeRequest();
    malformedPiece.payload.pieceControls[0]!.id = 'not-a-uuid';
    await expect(handler(malformedPiece)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('replays an identical request and rejects idempotency key reuse with a different payload', async () => {
    const request = makeRequest();
    const first = await handler(request);
    const second = await handler(request);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.attempt.attemptId).toBe(first.result.attempt.attemptId);

    await expect(handler({ ...request, reason: 'a different reason' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  });

  it('rejects a stale expected version with VERSION_CONFLICT', async () => {
    const request = makeRequest();
    request.payload.pieceControls[0]!.expectedVersion = '5';
    await expect(handler(request)).rejects.toMatchObject({ code: 'VERSION_CONFLICT', status: 409 });
  });

  it('rejects duplicate piece control ids', async () => {
    const pieceId = randomUUID();
    const request = makeRequest();
    request.payload.pieceControls = [
      { id: pieceId, expectedVersion: '1' },
      { id: pieceId, expectedVersion: '1' },
    ];
    await expect(handler(request)).rejects.toMatchObject({ code: 'PIECE_DUPLICATE', status: 400 });
  });
});
