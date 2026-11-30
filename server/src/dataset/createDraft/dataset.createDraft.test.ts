import { describe, expect, it } from 'vitest';
import {
  CreateDraftService,
  DatasetError,
  InMemoryDatasetDraftRepo,
  createDatasetCreateDraftHandler,
  validateCreateDraftInput,
} from './dataset.createDraft.handler.js';
import type { Clock, HandlerDeps, IdGenerator } from './dataset.createDraft.handler.js';

function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

function seqIds(prefix: string): IdGenerator {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `${prefix}-${counter}`;
    },
  };
}

function makeDeps(): HandlerDeps {
  return {
    repo: new InMemoryDatasetDraftRepo(),
    clock: fixedClock('2024-01-01T00:00:00.000Z'),
    ids: seqIds('draft'),
  };
}

describe('validateCreateDraftInput', () => {
  it('accepts a valid payload and normalizes fields', () => {
    const input = validateCreateDraftInput({
      tenantId: '  t-1  ',
      name: '  My Dataset  ',
      description: 'desc',
      sourceType: 'csv',
      requestId: 'req-1',
    });
    expect(input.tenantId).toBe('t-1');
    expect(input.name).toBe('My Dataset');
    expect(input.description).toBe('desc');
    expect(input.sourceType).toBe('csv');
    expect(input.requestId).toBe('req-1');
  });

  it('rejects a non-object payload', () => {
    expect(() => validateCreateDraftInput(null)).toThrowError(DatasetError);
    expect(() => validateCreateDraftInput('nope')).toThrowError(DatasetError);
  });

  it('rejects missing tenantId with TENANT_REQUIRED', () => {
    try {
      validateCreateDraftInput({ name: 'n', sourceType: 'csv' });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DatasetError);
      expect((err as DatasetError).code).toBe('TENANT_REQUIRED');
    }
  });

  it('rejects missing name with NAME_REQUIRED', () => {
    try {
      validateCreateDraftInput({ tenantId: 't-1', sourceType: 'csv' });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DatasetError);
      expect((err as DatasetError).code).toBe('NAME_REQUIRED');
    }
  });

  it('rejects missing sourceType with SOURCE_TYPE_REQUIRED', () => {
    try {
      validateCreateDraftInput({ tenantId: 't-1', name: 'n' });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(DatasetError);
      expect((err as DatasetError).code).toBe('SOURCE_TYPE_REQUIRED');
    }
  });
});

describe('CreateDraftService', () => {
  it('creates a draft with status draft and version 1', async () => {
    const deps = makeDeps();
    const service = new CreateDraftService(deps);
    const result = await service.createDraft({
      tenantId: 't-1',
      name: 'Dataset A',
      description: null,
      sourceType: 'csv',
    });
    expect(result.idempotent).toBe(false);
    expect(result.draft.id).toBe('draft-1');
    expect(result.draft.status).toBe('draft');
    expect(result.draft.version).toBe(1);
    expect(result.draft.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.draft.updatedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('returns the same draft for a repeated requestId (idempotent)', async () => {
    const deps = makeDeps();
    const service = new CreateDraftService(deps);
    const first = await service.createDraft({
      tenantId: 't-1',
      name: 'Dataset A',
      sourceType: 'csv',
      requestId: 'req-1',
    });
    const second = await service.createDraft({
      tenantId: 't-1',
      name: 'Dataset A',
      sourceType: 'csv',
      requestId: 'req-1',
    });
    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(second.draft.id).toBe(first.draft.id);
  });

  it('creates distinct drafts for different requestIds', async () => {
    const deps = makeDeps();
    const service = new CreateDraftService(deps);
    const first = await service.createDraft({
      tenantId: 't-1',
      name: 'A',
      sourceType: 'csv',
      requestId: 'req-1',
    });
    const second = await service.createDraft({
      tenantId: 't-1',
      name: 'B',
      sourceType: 'csv',
      requestId: 'req-2',
    });
    expect(second.draft.id).not.toBe(first.draft.id);
    expect(second.idempotent).toBe(false);
  });
});

describe('createDatasetCreateDraftHandler', () => {
  it('returns 201 with draft data on a valid request', async () => {
    const handler = createDatasetCreateDraftHandler(makeDeps());
    const res = await handler({
      tenantId: 't-1',
      name: 'Dataset A',
      sourceType: 'csv',
    });
    expect(res.status).toBe(201);
    expect(res.body['ok']).toBe(true);
    const data = res.body['data'] as { draft: { id: string; status: string }; idempotent: boolean };
    expect(data.draft.id).toBe('draft-1');
    expect(data.draft.status).toBe('draft');
    expect(data.idempotent).toBe(false);
  });

  it('returns 400 with error code on invalid input', async () => {
    const handler = createDatasetCreateDraftHandler(makeDeps());
    const res = await handler({ name: 'Dataset A', sourceType: 'csv' });
    expect(res.status).toBe(400);
    expect(res.body['ok']).toBe(false);
    const error = res.body['error'] as { code: string; message: string };
    expect(error.code).toBe('TENANT_REQUIRED');
  });

  it('returns 200 and the same draft on repeated requestId', async () => {
    const handler = createDatasetCreateDraftHandler(makeDeps());
    const payload = {
      tenantId: 't-1',
      name: 'Dataset A',
      sourceType: 'csv',
      requestId: 'req-1',
    };
    const first = await handler(payload);
    const second = await handler(payload);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    const firstData = first.body['data'] as { draft: { id: string } };
    const secondData = second.body['data'] as { draft: { id: string }; idempotent: boolean };
    expect(secondData.idempotent).toBe(true);
    expect(secondData.draft.id).toBe(firstData.draft.id);
  });
});
