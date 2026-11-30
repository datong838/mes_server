import { describe, expect, it, beforeEach } from 'vitest';
import {
  InMemoryEntityRepo,
  InMemoryPreviewStore,
  createPreviewChangeHandler,
  type PreviewChangeHandler,
} from './engineering.previewChange.handler.js';

describe('engineering.previewChange', () => {
  let entityRepo: InMemoryEntityRepo;
  let previewStore: InMemoryPreviewStore;
  let handler: PreviewChangeHandler;

  beforeEach(() => {
    entityRepo = new InMemoryEntityRepo();
    previewStore = new InMemoryPreviewStore();
    handler = createPreviewChangeHandler({ entityRepo, previewStore });
  });

  it('returns diff for a valid update preview', async () => {
    entityRepo.seed({
      entity: 'workOrder',
      entityId: 'wo-1',
      version: 3,
      data: { title: 'old', qty: 10, status: 'draft' },
    });

    const res = await handler.handle({
      entity: 'workOrder',
      entityId: 'wo-1',
      kind: 'update',
      baseVersion: 3,
      payload: { title: 'new', qty: 10, extra: true },
    });

    expect(res.status).toBe(200);
    expect(res.body['ok']).toBe(true);
    const data = res.body['data'] as Record<string, unknown>;
    expect(data['baseVersion']).toBe(3);
    expect(data['nextVersion']).toBe(4);
    const diff = data['diff'] as Array<Record<string, unknown>>;
    const fields = diff.map((d) => d['field']);
    expect(fields).toContain('title');
    expect(fields).toContain('extra');
    expect(fields).not.toContain('qty');
    expect(data['idempotentReplay']).toBe(false);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const res = await handler.handle({
      entity: '',
      entityId: 'wo-1',
      kind: 'update',
      payload: {},
    });
    expect(res.status).toBe(400);
    const error = res.body['error'] as Record<string, unknown>;
    expect(error['code']).toBe('INVALID_ARGUMENT');

    const badKind = await handler.handle({
      entity: 'workOrder',
      entityId: 'wo-1',
      kind: 'rename',
      payload: {},
    });
    expect(badKind.status).toBe(400);
    expect((badKind.body['error'] as Record<string, unknown>)['code']).toBe('INVALID_ARGUMENT');
  });

  it('replays the same response for duplicate idempotencyKey', async () => {
    entityRepo.seed({
      entity: 'workOrder',
      entityId: 'wo-2',
      version: 1,
      data: { title: 'a' },
    });

    const input = {
      entity: 'workOrder',
      entityId: 'wo-2',
      kind: 'update',
      baseVersion: 1,
      payload: { title: 'b' },
      idempotencyKey: 'idem-1',
    };

    const first = await handler.handle(input);
    expect(first.status).toBe(200);
    const firstData = first.body['data'] as Record<string, unknown>;
    expect(firstData['idempotentReplay']).toBe(false);

    const second = await handler.handle(input);
    expect(second.status).toBe(200);
    const secondData = second.body['data'] as Record<string, unknown>;
    expect(secondData['idempotentReplay']).toBe(true);
    expect(secondData['previewId']).toBe(firstData['previewId']);
  });

  it('returns ENTITY_NOT_FOUND for missing entity on update', async () => {
    const res = await handler.handle({
      entity: 'workOrder',
      entityId: 'missing',
      kind: 'update',
      payload: { title: 'x' },
    });
    expect(res.status).toBe(404);
    expect((res.body['error'] as Record<string, unknown>)['code']).toBe('ENTITY_NOT_FOUND');
  });
});
