import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemorySelectionExecutionRepository,
  createPrepareConsumerSelectionHandler,
  type ApiError,
  type PrepareConsumerSelectionResponse,
  type Result,
} from './quality.prepareConsumerSelection.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');
const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

let uuidSeq = 0;
function nextUuid(): string {
  uuidSeq += 1;
  return `11111111-1111-4111-8111-${uuidSeq.toString().padStart(12, '0')}`;
}

function buildRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-quality-selection-prepare.1',
    idempotencyKey: 'idem-prepare-consumer-selection-1',
    businessDate: '2024-05-01',
    reason: 'prepare consumer selection for location move',
    payload: {
      targetCommandCode: 'inventory.moveLocation',
      targetCommandRevisionId: nextUuid(),
      targetRequest: {
        schemaVersion: 'u21-quality-scope-caller.1',
        idempotencyKey: 'idem-target-move-location-1',
        businessDate: '2024-05-01',
        reason: 'move location for quality consumption',
        approvalRef: nextUuid(),
        dependencySnapshotId: nextUuid(),
        payload: {
          policyRevisionId: nextUuid(),
          occurredAt: '2024-05-01T09:30:00.000000Z',
          lines: [
            {
              clientLineKey: 'line-1',
              dimensionGroupId: nextUuid(),
              sourceParentBalance: { id: nextUuid(), expectedVersion: '7' },
              sourceDimensionBalance: { id: nextUuid(), expectedVersion: '12' },
            },
            {
              clientLineKey: 'line-2',
              dimensionGroupId: nextUuid(),
              sourceParentBalance: { id: nextUuid(), expectedVersion: '9223372036854775807' },
              sourceDimensionBalance: { id: nextUuid(), expectedVersion: '1' },
            },
          ],
        },
      },
    },
  };
}

function newHandler(): ReturnType<typeof createPrepareConsumerSelectionHandler> {
  return createPrepareConsumerSelectionHandler({
    repository: new InMemorySelectionExecutionRepository(),
    clock: () => FIXED_NOW,
  });
}

function expectOk(result: Result<PrepareConsumerSelectionResponse>): PrepareConsumerSelectionResponse {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function expectErr(result: Result<PrepareConsumerSelectionResponse>): ApiError {
  if (result.ok) {
    throw new Error('expected a failure result, got success');
  }
  return result.error;
}

describe('quality.prepareConsumerSelection handler', () => {
  it('prepares a consumer selection draft on the happy path', () => {
    const handler = newHandler();
    const request = buildRequest();

    const response = expectOk(handler(request));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe(request['idempotencyKey']);
    expect(response.receipt.resultKind).toBe('quality_selection_prepared');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-01T10:00:00.000000Z');
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const affected = response.receipt.affectedObjects[0];
    expect(affected).toBeDefined();
    if (affected === undefined) {
      throw new Error('missing affected object');
    }
    expect(affected.objectType).toBe('domain_draft');
    expect(affected.objectId).toBe(response.result.draftId);
    expect(affected.revisionRef.kind).toBe('cas');
    expect(affected.revisionRef.committedVersion).toBe('1');

    expect(response.result.draftType).toBe('quality_consumption_selection');
    expect(response.result.draftVersion).toBe('1');
    expect(response.result.draftContentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.result.draftId).not.toBe(response.result.draftRevisionId);
  });

  it('rejects a request with an invalid schemaVersion', () => {
    const handler = newHandler();
    const request = buildRequest();
    request['schemaVersion'] = 'u21-quality-selection-prepare.0';

    const error = expectErr(handler(request));

    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['field']).toBe('schemaVersion');
    expect(error.message).toContain('u21-quality-selection-prepare.1');
  });

  it('rejects an impossible businessDate and an empty line set', () => {
    const handler = newHandler();

    const badDate = buildRequest();
    badDate['businessDate'] = '2024-02-30';
    const dateError = expectErr(handler(badDate));
    expect(dateError.code).toBe('INVALID_ARGUMENT');
    expect(dateError.details?.['field']).toBe('businessDate');

    const noLines = buildRequest();
    const payload = noLines['payload'] as Record<string, unknown>;
    const targetRequest = payload['targetRequest'] as Record<string, unknown>;
    const targetPayload = targetRequest['payload'] as Record<string, unknown>;
    targetPayload['lines'] = [];
    const linesError = expectErr(handler(noLines));
    expect(linesError.code).toBe('INVALID_ARGUMENT');
    expect(linesError.details?.['field']).toBe('payload.targetRequest.payload.lines');
  });

  it('rejects an unsupported target command', () => {
    const handler = newHandler();
    const request = buildRequest();
    const payload = request['payload'] as Record<string, unknown>;
    payload['targetCommandCode'] = 'inventory.splitLot';

    const error = expectErr(handler(request));

    expect(error.code).toBe('UNSUPPORTED_TARGET_COMMAND');
    expect(error.details?.['field']).toBe('payload.targetCommandCode');
  });

  it('replays the stored receipt for a duplicate submission (idempotency)', () => {
    const repository = new InMemorySelectionExecutionRepository();
    const handler = createPrepareConsumerSelectionHandler({
      repository,
      clock: () => FIXED_NOW,
    });
    const request = buildRequest();

    const first = expectOk(handler(request));
    const second = expectOk(handler(request));

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.idempotencyKey).toBe(first.receipt.idempotencyKey);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftRevisionId).toBe(first.result.draftRevisionId);
    expect(second.result.draftContentDigest).toBe(first.result.draftContentDigest);
    expect(repository.size).toBe(1);
  });

  it('rejects reuse of an idempotency key with a different payload', () => {
    const handler = newHandler();
    const first = buildRequest();
    expectOk(handler(first));

    const conflicting = buildRequest();
    conflicting['idempotencyKey'] = first['idempotencyKey'];
    conflicting['reason'] = 'a completely different reason';

    const error = expectErr(handler(conflicting));

    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.details?.['idempotencyKey']).toBe(first['idempotencyKey']);
  });

  it('rejects a malformed input envelope', () => {
    const handler = newHandler();

    const nullError = expectErr(handler(null));
    expect(nullError.code).toBe('INVALID_ARGUMENT');
    expect(nullError.details?.['field']).toBe('request');

    const extraKey = buildRequest();
    extraKey['unexpected'] = true;
    const extraError = expectErr(handler(extraKey));
    expect(extraError.code).toBe('INVALID_ARGUMENT');
    expect(extraError.details?.['field']).toBe('request.unexpected');
  });
});
