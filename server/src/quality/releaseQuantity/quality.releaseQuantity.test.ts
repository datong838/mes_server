import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_RELEASE_QUANTITY,
  SCHEMA_VERSION,
  createInMemoryReleaseQuantityRepo,
  createReleaseQuantityHandler,
  parseReleaseQuantityRequest,
} from './quality.releaseQuantity.handler.js';
import type {
  HandlerFailure,
  HandlerOutcome,
  HandlerSuccess,
  ReleaseQuantityHandler,
} from './quality.releaseQuantity.handler.js';

const FIXED_NOW = '2024-05-01T10:00:00.000Z';

interface RequestOverrides {
  readonly schemaVersion?: unknown;
  readonly baseRequest?: Record<string, unknown>;
  readonly normalQualityAdmission?: Record<string, unknown>;
  readonly topLevel?: Record<string, unknown>;
}

function buildRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  const baseRequest: Record<string, unknown> = {
    requestId: 'req-1',
    lotId: 'LOT-1',
    groupVersions: { master: 'v1', routing: 'v2' },
    ...overrides.baseRequest,
  };
  const normalQualityAdmission: Record<string, unknown> = {
    admissionId: 'ADM-1',
    quantity: 12.5,
    unit: 'KG',
    inspectionId: 'INSP-1',
    ...overrides.normalQualityAdmission,
  };
  return {
    schemaVersion: overrides.schemaVersion ?? SCHEMA_VERSION,
    baseRequest,
    normalQualityAdmission,
    ...overrides.topLevel,
  };
}

function expectSuccess(outcome: HandlerOutcome): HandlerSuccess {
  if (!outcome.ok) {
    throw new Error(`expected success but got ${outcome.status}: ${outcome.body.code}`);
  }
  return outcome;
}

function expectFailure(outcome: HandlerOutcome): HandlerFailure {
  if (outcome.ok) {
    throw new Error('expected a failure outcome but the handler succeeded');
  }
  return outcome;
}

let handler: ReleaseQuantityHandler;

beforeEach(() => {
  handler = createReleaseQuantityHandler({ now: () => FIXED_NOW });
});

describe('quality.releaseQuantity handler', () => {
  it('releases the requested quantity on the happy path', () => {
    const outcome = expectSuccess(handler.handle(buildRequest()));

    expect(outcome.status).toBe(200);
    expect(outcome.replayed).toBe(false);
    expect(outcome.body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(outcome.body.baseResult).toEqual({
      requestId: 'req-1',
      lotId: 'LOT-1',
      status: 'RELEASED',
      releasedQuantity: 12.5,
      unit: 'KG',
      releasedAt: FIXED_NOW,
    });
    expect(outcome.body.normalQualityResult.accepted).toBe(true);
    expect(outcome.body.normalQualityResult.admissionId).toBe('ADM-1');
    expect(outcome.body.normalQualityResult.inspectionId).toBe('INSP-1');
    expect(outcome.body.normalQualityResult.releasedQuantity).toBe(12.5);
    expect(handler.repo.size()).toBe(1);
  });

  it('applies defaults when optional admission fields are omitted', () => {
    const request = buildRequest({
      baseRequest: { lotId: undefined, groupVersions: undefined },
      normalQualityAdmission: { unit: undefined, inspectionId: undefined },
    });

    const outcome = expectSuccess(handler.handle(request));
    expect(outcome.body.baseResult.lotId).toBe('');
    expect(outcome.body.baseResult.unit).toBe('PCS');
    expect(outcome.body.normalQualityResult.inspectionId).toBeNull();
  });

  it('rejects malformed payloads with E_INVALID_ARGUMENT (400)', () => {
    const cases: unknown[] = [
      null,
      'not-an-object',
      [],
      buildRequest({ schemaVersion: 'u21-normal-consumer.design.0' }),
      buildRequest({ topLevel: { unexpected: true } }),
      buildRequest({ baseRequest: { requestId: '' } }),
      buildRequest({ baseRequest: { requestId: undefined } }),
      buildRequest({ normalQualityAdmission: { admissionId: '' } }),
      buildRequest({ normalQualityAdmission: { quantity: 0 } }),
      buildRequest({ normalQualityAdmission: { quantity: -3 } }),
      buildRequest({ normalQualityAdmission: { quantity: 'ten' } }),
      buildRequest({ normalQualityAdmission: { quantity: Number.NaN } }),
      buildRequest({ normalQualityAdmission: { quantity: MAX_RELEASE_QUANTITY + 1 } }),
      buildRequest({ normalQualityAdmission: { unit: '   ' } }),
      buildRequest({ baseRequest: { groupVersions: { master: '' } } }),
    ];

    for (const payload of cases) {
      const outcome = expectFailure(handler.handle(payload));
      expect(outcome.status).toBe(400);
      expect(outcome.body.code).toBe('E_INVALID_ARGUMENT');
      expect(outcome.body.message.length).toBeGreaterThan(0);
    }

    expect(handler.repo.size()).toBe(0);
    const parsed = parseReleaseQuantityRequest(buildRequest());
    expect(parsed.ok).toBe(true);
    const rejected = parseReleaseQuantityRequest(buildRequest({ normalQualityAdmission: { quantity: 0 } }));
    expect(rejected.ok).toBe(false);
  });

  it('replays an identical submission idempotently', () => {
    const request = buildRequest();
    const first = expectSuccess(handler.handle(request));
    const second = expectSuccess(handler.handle(request));

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.body).toEqual(first.body);
    expect(handler.repo.size()).toBe(1);
  });

  it('rejects a replayed requestId with a different payload (409)', () => {
    expectSuccess(handler.handle(buildRequest()));

    const conflicting = expectFailure(
      handler.handle(buildRequest({ normalQualityAdmission: { quantity: 99 } })),
    );

    expect(conflicting.status).toBe(409);
    expect(conflicting.body.code).toBe('E_IDEMPOTENCY_CONFLICT');
    expect(conflicting.body.details).toEqual({ requestId: 'req-1' });
    expect(handler.repo.size()).toBe(1);
  });

  it('keeps separate handler instances isolated', () => {
    const otherRepo = createInMemoryReleaseQuantityRepo();
    const other = createReleaseQuantityHandler({ repo: otherRepo, now: () => FIXED_NOW });

    expectSuccess(handler.handle(buildRequest()));
    // Same requestId + payload is accepted by a different store instance.
    const fresh = expectSuccess(other.handle(buildRequest()));
    expect(fresh.replayed).toBe(false);
    expect(other.repo.size()).toBe(1);
    expect(handler.repo.size()).toBe(1);
    expect(otherRepo.size()).toBe(1);
  });
});
