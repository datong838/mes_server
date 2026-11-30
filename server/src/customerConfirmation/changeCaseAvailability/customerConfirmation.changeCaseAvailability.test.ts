import { describe, expect, it } from 'vitest';
import {
  InMemoryCaseAvailabilityRepo,
  changeCaseAvailabilityHandler,
  type CaseRecord,
} from './customerConfirmation.changeCaseAvailability.handler.js';

function makeRepo(): InMemoryCaseAvailabilityRepo {
  const seed: CaseRecord[] = [
    { caseId: 'case-1', availability: 'AVAILABLE', updatedAt: '2024-01-01T00:00:00.000Z' },
    { caseId: 'case-2', availability: 'UNAVAILABLE', updatedAt: '2024-01-01T00:00:00.000Z' },
  ];
  return new InMemoryCaseAvailabilityRepo(seed);
}

const fixedNow = () => new Date('2024-06-01T12:00:00.000Z');

describe('customerConfirmation.changeCaseAvailability', () => {
  it('changes availability on the happy path', async () => {
    const repo = makeRepo();
    const result = await changeCaseAvailabilityHandler(
      { caseId: 'case-1', availability: 'UNAVAILABLE', reason: 'customer requested' },
      { repo, now: fixedNow },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.caseId).toBe('case-1');
    expect(result.value.availability).toBe('UNAVAILABLE');
    expect(result.value.previousAvailability).toBe('AVAILABLE');
    expect(result.value.changedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await repo.findCase('case-1');
    expect(stored?.availability).toBe('UNAVAILABLE');
  });

  it('rejects invalid arguments', async () => {
    const repo = makeRepo();

    const missingCase = await changeCaseAvailabilityHandler(
      { availability: 'AVAILABLE' },
      { repo, now: fixedNow },
    );
    expect(missingCase.ok).toBe(false);
    if (!missingCase.ok) {
      expect(missingCase.error.code).toBe('INVALID_ARGUMENT');
    }

    const badStatus = await changeCaseAvailabilityHandler(
      { caseId: 'case-1', availability: 'MAYBE' },
      { repo, now: fixedNow },
    );
    expect(badStatus.ok).toBe(false);
    if (!badStatus.ok) {
      expect(badStatus.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await changeCaseAvailabilityHandler('nope', { repo, now: fixedNow });
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('returns CASE_NOT_FOUND for unknown case', async () => {
    const repo = makeRepo();
    const result = await changeCaseAvailabilityHandler(
      { caseId: 'missing', availability: 'AVAILABLE' },
      { repo, now: fixedNow },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CASE_NOT_FOUND');
    }
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const repo = makeRepo();
    const payload = {
      caseId: 'case-1',
      availability: 'UNAVAILABLE' as const,
      requestId: 'req-123',
    };

    const first = await changeCaseAvailabilityHandler(payload, { repo, now: fixedNow });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotentReplay).toBe(false);

    const second = await changeCaseAvailabilityHandler(payload, { repo, now: fixedNow });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.changedAt).toBe(first.value.changedAt);
    expect(second.value.previousAvailability).toBe(first.value.previousAvailability);
  });

  it('rejects reused requestId with a different payload', async () => {
    const repo = makeRepo();
    const first = await changeCaseAvailabilityHandler(
      { caseId: 'case-1', availability: 'UNAVAILABLE', requestId: 'req-dup' },
      { repo, now: fixedNow },
    );
    expect(first.ok).toBe(true);

    const conflict = await changeCaseAvailabilityHandler(
      { caseId: 'case-2', availability: 'AVAILABLE', requestId: 'req-dup' },
      { repo, now: fixedNow },
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
