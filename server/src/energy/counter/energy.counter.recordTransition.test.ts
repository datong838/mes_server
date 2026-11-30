import { describe, expect, it } from 'vitest';
import {
  InMemoryCounterRepo,
  createHandler,
  handleRecordTransition,
  validateRequest,
  type RecordTransitionRequest,
} from './energy.counter.recordTransition.handler.js';

function makeCtx(seed: Record<string, 'ACTIVE' | 'SUSPENDED' | 'CLOSED'> = { c1: 'ACTIVE' }) {
  return createHandler(new InMemoryCounterRepo(seed));
}

function baseRequest(overrides: Partial<RecordTransitionRequest> = {}): RecordTransitionRequest {
  return {
    counterId: 'c1',
    fromState: 'ACTIVE',
    toState: 'SUSPENDED',
    idempotencyKey: 'idem-1',
    reason: 'maintenance',
    occurredAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('energy.counter.recordTransition', () => {
  it('records a legal transition (happy path)', () => {
    const ctx = makeCtx();
    const result = handleRecordTransition(ctx, baseRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.counterId).toBe('c1');
    expect(result.value.fromState).toBe('ACTIVE');
    expect(result.value.toState).toBe('SUSPENDED');
    expect(result.value.replayed).toBe(false);
    expect(result.value.transitionId).toMatch(/[0-9a-f-]{36}/);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', () => {
    const ctx = makeCtx();

    const missingKey = handleRecordTransition(ctx, {
      counterId: 'c1',
      fromState: 'ACTIVE',
      toState: 'SUSPENDED',
    });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const badState = handleRecordTransition(ctx, baseRequest({ toState: 'BOGUS' as never }));
    expect(badState.ok).toBe(false);
    if (!badState.ok) expect(badState.code).toBe('INVALID_ARGUMENT');

    const sameState = handleRecordTransition(ctx, baseRequest({ toState: 'ACTIVE' }));
    expect(sameState.ok).toBe(false);
    if (!sameState.ok) expect(sameState.code).toBe('INVALID_ARGUMENT');

    const badTimestamp = handleRecordTransition(ctx, baseRequest({ occurredAt: 'not-a-date' }));
    expect(badTimestamp.ok).toBe(false);
    if (!badTimestamp.ok) expect(badTimestamp.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', () => {
    const ctx = makeCtx();
    const req = baseRequest();

    const first = handleRecordTransition(ctx, req);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = handleRecordTransition(ctx, req);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.transitionId).toBe(first.value.transitionId);
    expect(second.value.replayed).toBe(true);
  });

  it('rejects idempotency key reuse for a different transition', () => {
    const ctx = makeCtx({ c1: 'ACTIVE', c2: 'ACTIVE' });
    const first = handleRecordTransition(ctx, baseRequest());
    expect(first.ok).toBe(true);

    const conflict = handleRecordTransition(
      ctx,
      baseRequest({ counterId: 'c2', idempotencyKey: 'idem-1' }),
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('rejects unknown counter and illegal transitions', () => {
    const ctx = makeCtx({ c1: 'CLOSED' });

    const notFound = handleRecordTransition(ctx, baseRequest({ counterId: 'missing' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('COUNTER_NOT_FOUND');

    const illegal = handleRecordTransition(ctx, baseRequest({ fromState: 'CLOSED', toState: 'ACTIVE' }));
    expect(illegal.ok).toBe(false);
    if (!illegal.ok) expect(illegal.code).toBe('ILLEGAL_TRANSITION');
  });

  it('validateRequest accepts a well-formed payload', () => {
    const validated = validateRequest(baseRequest());
    expect(validated.ok).toBe(true);
    if (validated.ok) expect(validated.value.counterId).toBe('c1');
  });
});
