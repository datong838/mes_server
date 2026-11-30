import { describe, expect, it } from 'vitest';
import {
  InMemoryRoleRepo,
  RoleRetireErrorCode,
  RoleRetireService,
  createRoleRetireHandler,
  type RoleRecord,
  type RoleRetireResult,
} from './access.role.retire.handler.js';

function makeRepo(): InMemoryRoleRepo {
  const repo = new InMemoryRoleRepo();
  const record: RoleRecord = {
    roleId: 'role-1',
    tenantId: 'tenant-1',
    name: 'Admin',
    memberCount: 0,
    retiredAt: null,
    retiredBy: null,
    version: 1,
  };
  repo.seed(record);
  return repo;
}

let receiptSeq = 0;
function makeHandler(repo: InMemoryRoleRepo) {
  const service = new RoleRetireService({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newReceiptId: () => {
      receiptSeq += 1;
      return `receipt-${receiptSeq}`;
    },
  });
  return createRoleRetireHandler({ service });
}

function expectOk(result: RoleRetireResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ok result, got ${result.code}`);
  }
  return result;
}

describe('access.role.retire handler', () => {
  it('retires an existing role (normal path)', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);
    const result = expectOk(
      await handler({
        roleId: 'role-1',
        tenantId: 'tenant-1',
        operatorId: 'user-1',
        idempotencyKey: 'idem-1',
        reason: 'cleanup',
      }),
    );
    expect(result.resultKind).toBe('RETIRED');
    expect(result.roleId).toBe('role-1');
    expect(result.retiredAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.version).toBe(2);
    expect(result.idempotencyKey).toBe('idem-1');

    const stored = await repo.findById('tenant-1', 'role-1');
    expect(stored?.retiredAt).toBe('2024-01-01T00:00:00.000Z');
    expect(stored?.retiredBy).toBe('user-1');
  });

  it('rejects invalid request payloads', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const missing = await handler({ roleId: 'role-1', tenantId: 'tenant-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe(RoleRetireErrorCode.INVALID_REQUEST);
    }

    const badType = await handler({
      roleId: 'role-1',
      tenantId: 'tenant-1',
      operatorId: 'user-1',
      idempotencyKey: 'idem-1',
      force: 'yes',
    });
    expect(badType.ok).toBe(false);
    if (!badType.ok) {
      expect(badType.code).toBe(RoleRetireErrorCode.INVALID_REQUEST);
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe(RoleRetireErrorCode.INVALID_REQUEST);
    }
  });

  it('is idempotent on repeated submissions with the same key', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);
    const payload = {
      roleId: 'role-1',
      tenantId: 'tenant-1',
      operatorId: 'user-1',
      idempotencyKey: 'idem-dup',
    };

    const first = expectOk(await handler(payload));
    const second = expectOk(await handler(payload));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.resultKind).toBe('RETIRED');
    expect(second.version).toBe(first.version);

    const stored = await repo.findById('tenant-1', 'role-1');
    expect(stored?.version).toBe(2);
  });

  it('returns ALREADY_RETIRED for a role retired earlier', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);
    expectOk(
      await handler({
        roleId: 'role-1',
        tenantId: 'tenant-1',
        operatorId: 'user-1',
        idempotencyKey: 'idem-a',
      }),
    );
    const again = expectOk(
      await handler({
        roleId: 'role-1',
        tenantId: 'tenant-1',
        operatorId: 'user-2',
        idempotencyKey: 'idem-b',
      }),
    );
    expect(again.resultKind).toBe('ALREADY_RETIRED');
  });

  it('blocks retirement when members remain unless forced', async () => {
    const repo = new InMemoryRoleRepo();
    repo.seed({
      roleId: 'role-2',
      tenantId: 'tenant-1',
      name: 'Ops',
      memberCount: 3,
      retiredAt: null,
      retiredBy: null,
      version: 1,
    });
    const handler = makeHandler(repo);

    const blocked = await handler({
      roleId: 'role-2',
      tenantId: 'tenant-1',
      operatorId: 'user-1',
      idempotencyKey: 'idem-c',
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe(RoleRetireErrorCode.ROLE_HAS_MEMBERS);
    }

    const forced = expectOk(
      await handler({
        roleId: 'role-2',
        tenantId: 'tenant-1',
        operatorId: 'user-1',
        idempotencyKey: 'idem-d',
        force: true,
      }),
    );
    expect(forced.resultKind).toBe('RETIRED');
  });

  it('returns ROLE_NOT_FOUND for unknown role', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);
    const result = await handler({
      roleId: 'missing',
      tenantId: 'tenant-1',
      operatorId: 'user-1',
      idempotencyKey: 'idem-x',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(RoleRetireErrorCode.ROLE_NOT_FOUND);
    }
  });
});
