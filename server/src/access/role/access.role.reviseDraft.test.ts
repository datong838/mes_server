import { describe, expect, it } from 'vitest';
import {
  InMemoryReceiptRepo,
  InMemoryRoleRepo,
  createReviseDraftHandler,
  type RoleDraftRecord,
} from './access.role.reviseDraft.handler.js';

function makeDeps(seed?: RoleDraftRecord) {
  const roleRepo = new InMemoryRoleRepo();
  const receiptRepo = new InMemoryReceiptRepo();
  let counter = 0;
  const newId = () => `id-${(counter += 1)}`;
  const now = () => new Date('2024-01-01T00:00:00.000Z');
  if (seed !== undefined) {
    void roleRepo.saveDraft(seed);
  }
  return { roleRepo, receiptRepo, newId, now };
}

const baseDraft: RoleDraftRecord = {
  roleId: 'role-1',
  draftVersion: 3,
  name: 'Original',
  description: 'original description',
  permissions: ['read', 'write'],
  updatedAt: '2023-12-31T00:00:00.000Z',
};

describe('access.role.reviseDraft handler', () => {
  it('revises a draft and returns a receipt', async () => {
    const deps = makeDeps(baseDraft);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      roleId: 'role-1',
      draftVersion: 3,
      patch: { name: 'Renamed', permissions: ['read'] },
      idempotencyKey: 'key-1',
      actorId: 'actor-1',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('revised');
      expect(result.data.roleId).toBe('role-1');
      expect(result.data.draftVersion).toBe(3);
      expect(result.data.idempotencyKey).toBe('key-1');
      expect(result.data.revisedAt).toBe('2024-01-01T00:00:00.000Z');
    }

    const stored = await deps.roleRepo.findDraft('role-1');
    expect(stored?.name).toBe('Renamed');
    expect(stored?.permissions).toEqual(['read']);
  });

  it('returns unchanged when patch matches existing draft', async () => {
    const deps = makeDeps(baseDraft);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      roleId: 'role-1',
      draftVersion: 3,
      patch: { name: 'Original', permissions: ['read', 'write'] },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('unchanged');
    }
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps(baseDraft);
    const handler = createReviseDraftHandler(deps);

    const missingRole = await handler({ draftVersion: 3, patch: {} });
    expect(missingRole.ok).toBe(false);
    if (!missingRole.ok) {
      expect(missingRole.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({ roleId: 'role-1', draftVersion: 0, patch: {} });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const badPatch = await handler({ roleId: 'role-1', draftVersion: 3, patch: { permissions: [1] } });
    expect(badPatch.ok).toBe(false);
    if (!badPatch.ok) {
      expect(badPatch.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps(baseDraft);
    const handler = createReviseDraftHandler(deps);

    const payload = {
      roleId: 'role-1',
      draftVersion: 3,
      patch: { description: 'updated' },
      idempotencyKey: 'dup-key',
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.receiptId).toBe(first.data.receiptId);
      expect(second.data.resultKind).toBe(first.data.resultKind);
    }
  });

  it('reports ROLE_NOT_FOUND and VERSION_CONFLICT', async () => {
    const deps = makeDeps(baseDraft);
    const handler = createReviseDraftHandler(deps);

    const notFound = await handler({ roleId: 'missing', draftVersion: 1, patch: {} });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.code).toBe('ROLE_NOT_FOUND');
    }

    const conflict = await handler({ roleId: 'role-1', draftVersion: 99, patch: {} });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('VERSION_CONFLICT');
    }
  });
});
