import { describe, expect, it } from 'vitest';
import {
  InMemoryActionStateRepo,
  captureActionStateHandler,
  validateCaptureActionStateRequest,
  type CaptureActionStateDeps,
} from './schedule.captureActionState.handler.js';

function makeDeps(scheduleIds: string[] = ['sched-1']): CaptureActionStateDeps {
  let counter = 0;
  return {
    repo: new InMemoryActionStateRepo(scheduleIds),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `cap-${++counter}`,
  };
}

describe('schedule.captureActionState', () => {
  it('captures action state on the happy path', async () => {
    const deps = makeDeps();
    const result = await captureActionStateHandler(
      {
        scheduleId: 'sched-1',
        actionId: 'act-1',
        state: 'running',
        idempotencyKey: 'idem-1',
        payload: { note: 'started' },
      },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.scheduleId).toBe('sched-1');
    expect(result.value.actionId).toBe('act-1');
    expect(result.value.state).toBe('running');
    expect(result.value.capturedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.captureId).toBe('cap-1');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();

    const missingSchedule = await captureActionStateHandler(
      { actionId: 'act-1', state: 'running' },
      deps,
    );
    expect(missingSchedule.ok).toBe(false);
    if (!missingSchedule.ok) {
      expect(missingSchedule.error.code).toBe('INVALID_ARGUMENT');
    }

    const badState = await captureActionStateHandler(
      { scheduleId: 'sched-1', actionId: 'act-1', state: 'unknown' },
      deps,
    );
    expect(badState.ok).toBe(false);
    if (!badState.ok) {
      expect(badState.error.code).toBe('INVALID_ARGUMENT');
      expect(badState.error.details?.field).toBe('state');
    }

    const badTimestamp = await captureActionStateHandler(
      {
        scheduleId: 'sched-1',
        actionId: 'act-1',
        state: 'running',
        capturedAt: 'not-a-date',
      },
      deps,
    );
    expect(badTimestamp.ok).toBe(false);
    if (!badTimestamp.ok) {
      expect(badTimestamp.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = validateCaptureActionStateRequest('nope');
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const req = {
      scheduleId: 'sched-1',
      actionId: 'act-1',
      state: 'succeeded' as const,
      idempotencyKey: 'idem-dup',
    };

    const first = await captureActionStateHandler(req, deps);
    const second = await captureActionStateHandler(req, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.captureId).toBe(first.value.captureId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(first.value.idempotentReplay).toBe(false);
  });

  it('returns NOT_FOUND for unknown schedule and CONFLICT for key reuse', async () => {
    const deps = makeDeps(['sched-1']);

    const notFound = await captureActionStateHandler(
      { scheduleId: 'sched-missing', actionId: 'act-1', state: 'pending' },
      deps,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const first = await captureActionStateHandler(
      { scheduleId: 'sched-1', actionId: 'act-1', state: 'pending', idempotencyKey: 'idem-x' },
      deps,
    );
    expect(first.ok).toBe(true);

    const conflict = await captureActionStateHandler(
      { scheduleId: 'sched-1', actionId: 'act-2', state: 'pending', idempotencyKey: 'idem-x' },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('CONFLICT');
    }
  });
});
