import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyStore,
  InMemoryRoleRepo,
  PreviewCopyService,
  createHandler,
  handler,
  type PreviewCopyResponse,
  type RoleSnapshot,
} from './access.role.previewCopy.handler.js';

const seed: RoleSnapshot[] = [
  { roleId: 'role-1', name: 'Admin', permissions: ['user.read', 'user.write'] },
  { roleId: 'role-2', name: 'Viewer', permissions: ['user.read'] },
];

function buildHandler() {
  let counter = 0;
  const newId = (): string => {
    counter += 1;
    return `id-${counter}`;
  };
  return createHandler({
    repo: new InMemoryRoleRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
    newId,
  });
}

describe('access.role.previewCopy handler', () => {
  it('returns a preview copy for an existing role', async () => {
    const handle = buildHandler();
    const result = await handle({ roleId: 'role-1', targetName: 'Admin Copy' });
    expect(result.ok).toBe(true);
    const data = result.data as PreviewCopyResponse;
    expect(data.resultKind).toBe('previewCopy');
    expect(data.roleId).toBe('role-1');
    expect(data.sourceName).toBe('Admin');
    expect(data.previewName).toBe('Admin Copy');
    expect(data.permissionCount).toBe(2);
    expect(data.permissions).toEqual(['user.read', 'user.write']);
    expect(typeof data.receiptId).toBe('string');
    expect(typeof data.idempotencyKey).toBe('string');
  });

  it('rejects invalid arguments', async () => {
    const handle = buildHandler();
    const missing = await handle({});
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('INVALID_ARGUMENT');

    const notObject = await handle('nope');
    expect(notObject.ok).toBe(false);
    expect(notObject.error?.code).toBe('INVALID_ARGUMENT');

    const badTarget = await handle({ roleId: 'role-1', targetName: '' });
    expect(badTarget.ok).toBe(false);
    expect(badTarget.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('returns ROLE_NOT_FOUND for unknown role', async () => {
    const handle = buildHandler();
    const result = await handle({ roleId: 'missing-role' });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('ROLE_NOT_FOUND');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const handle = buildHandler();
    const first = await handle({ roleId: 'role-2', idempotencyKey: 'key-1' });
    const second = await handle({ roleId: 'role-2', idempotencyKey: 'key-1' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const a = first.data as PreviewCopyResponse;
    const b = second.data as PreviewCopyResponse;
    expect(b.receiptId).toBe(a.receiptId);
    expect(b.idempotencyKey).toBe('key-1');
    expect(b.previewName).toBe(a.previewName);
  });

  it('service can be used directly and default handler is exported', async () => {
    const service = new PreviewCopyService({
      repo: new InMemoryRoleRepo(seed),
      idempotency: new InMemoryIdempotencyStore(),
    });
    const result = await service.previewCopy({ roleId: 'role-2' });
    expect(result.ok).toBe(true);
    expect((result.data as PreviewCopyResponse).previewName).toBe('Viewer (copy)');

    const viaDefault = await handler({ roleId: 'role-1' });
    expect(viaDefault.ok).toBe(false);
    expect(viaDefault.error?.code).toBe('ROLE_NOT_FOUND');
  });
});
