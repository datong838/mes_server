import { describe, expect, it } from 'vitest';
import {
  createInMemoryCompletionRepo,
  submitCompletion,
  validateSubmitCompletionRequest,
  type CompletionRecord,
  type MaintenanceTaskRecord,
  type SubmitCompletionDeps,
} from './maintenance.submitCompletion.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function makeDeps(seed?: {
  tasks?: readonly MaintenanceTaskRecord[];
  completions?: readonly CompletionRecord[];
}): SubmitCompletionDeps {
  let counter = 0;
  return {
    repo: createInMemoryCompletionRepo(seed),
    clock: { now: () => FIXED_NOW },
    idGenerator: { next: () => `completion-${++counter}` },
  };
}

const baseTask: MaintenanceTaskRecord = {
  taskId: 'task-1',
  workOrderId: 'wo-1',
  status: 'open',
};

const validRequest = {
  taskId: 'task-1',
  workOrderId: 'wo-1',
  operatorId: 'op-1',
  completedAt: '2024-05-01T09:30:00.000Z',
  summary: 'Replaced worn bearing and re-lubricated assembly.',
  idempotencyKey: 'idem-1',
};

describe('maintenance.submitCompletion', () => {
  it('submits a completion for an open task (happy path)', async () => {
    const deps = makeDeps({ tasks: [baseTask] });
    const result = await submitCompletion(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('submitted');
    expect(result.value.taskId).toBe('task-1');
    expect(result.value.workOrderId).toBe('wo-1');
    expect(result.value.completionId).toBe('completion-1');
    expect(result.value.recordedAt).toBe(FIXED_NOW.toISOString());

    const task = await deps.repo.findTask('task-1');
    expect(task?.status).toBe('completed');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps({ tasks: [baseTask] });

    const missing = await submitCompletion({ ...validRequest, taskId: '' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(missing.error.details?.['field']).toBe('taskId');
    }

    const badDate = await submitCompletion({ ...validRequest, completedAt: 'not-a-date' }, deps);
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_ARGUMENT');
      expect(badDate.error.details?.['field']).toBe('completedAt');
    }

    const notObject = await submitCompletion(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const validated = validateSubmitCompletionRequest(validRequest);
    expect(validated.ok).toBe(true);
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', async () => {
    const deps = makeDeps({ tasks: [baseTask] });

    const first = await submitCompletion(validRequest, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await submitCompletion(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.status).toBe('duplicate');
    expect(second.value.completionId).toBe(first.value.completionId);
    expect(second.value.recordedAt).toBe(first.value.recordedAt);
  });

  it('returns NOT_FOUND when the task does not exist', async () => {
    const deps = makeDeps();
    const result = await submitCompletion(validRequest, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('returns CONFLICT when idempotencyKey is reused for another task', async () => {
    const deps = makeDeps({
      tasks: [baseTask, { taskId: 'task-2', workOrderId: 'wo-2', status: 'open' }],
    });

    const first = await submitCompletion(validRequest, deps);
    expect(first.ok).toBe(true);

    const conflicting = await submitCompletion(
      { ...validRequest, taskId: 'task-2', workOrderId: 'wo-2' },
      deps,
    );
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('CONFLICT');
    }
  });
});
