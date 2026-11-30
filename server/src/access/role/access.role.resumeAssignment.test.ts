import { describe, expect, it } from 'vitest';
import {
  AssignmentRepo,
  ResumeAssignmentService,
  createResumeAssignmentHandler,
  handler,
  type AssignmentRecord,
  type ResumeAssignmentRequest,
} from './access.role.resumeAssignment.handler.js';

function makeRepo(): AssignmentRepo {
  const repo = new AssignmentRepo();
  const record: AssignmentRecord = {
    assignmentId: 'asg-1',
    tenantId: 'tenant-1',
    roleId: 'role-1',
    subjectId: 'user-1',
    status: 'suspended',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
  repo.seed(record);
  return repo;
}

function makeRequest(overrides: Partial<ResumeAssignmentRequest> = {}): ResumeAssignmentRequest {
  return {
    tenantId: 'tenant-1',
    assignmentId: 'asg-1',
    idempotencyKey: 'idem-1',
    reason: 'manual resume',
    ...overrides,
  };
}

describe('access.role.resumeAssignment handler', () => {
  it('resumes a suspended assignment (normal path)', async () => {
    const repo = makeRepo();
    const h = createResumeAssignmentHandler(repo);
    const res = await h(makeRequest());
    expect(res.ok).toBe(true);
    expect(res.code).toBe('OK');
    expect(res.data?.resultKind).toBe('resumed');
    expect(res.data?.assignment.status).toBe('active');
    expect(typeof res.data?.receiptId).toBe('string');
    expect(res.data?.idempotencyKey).toBe('idem-1');
  });

  it('returns already_active when assignment is active', async () => {
    const repo = makeRepo();
    repo.seed({
      assignmentId: 'asg-1',
      tenantId: 'tenant-1',
      roleId: 'role-1',
      subjectId: 'user-1',
      status: 'active',
      updatedAt: '2024-01-01T00:00:00.000Z',
    });
    const h = createResumeAssignmentHandler(repo);
    const res = await h(makeRequest({ idempotencyKey: 'idem-active' }));
    expect(res.ok).toBe(true);
    expect(res.data?.resultKind).toBe('already_active');
  });

  it('rejects invalid arguments', async () => {
    const repo = makeRepo();
    const h = createResumeAssignmentHandler(repo);
    const missing = await h({ tenantId: '', assignmentId: 'asg-1', idempotencyKey: 'k' });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe('INVALID_ARGUMENT');

    const notObject = await h(null as unknown as ResumeAssignmentRequest);
    expect(notObject.ok).toBe(false);
    expect(notObject.code).toBe('INVALID_ARGUMENT');

    const badReason = await h(
      makeRequest({ reason: 42 as unknown as string }),
    );
    expect(badReason.ok).toBe(false);
    expect(badReason.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const repo = makeRepo();
    const h = createResumeAssignmentHandler(repo);
    const first = await h(makeRequest());
    const second = await h(makeRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.receiptId).toBe(first.data?.receiptId);
    expect(second.data?.resultKind).toBe(first.data?.resultKind);
  });

  it('detects idempotency conflict on different payload', async () => {
    const repo = makeRepo();
    const h = createResumeAssignmentHandler(repo);
    const first = await h(makeRequest());
    expect(first.ok).toBe(true);
    const conflict = await h(makeRequest({ reason: 'different reason' }));
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('rejects unknown or revoked assignments', async () => {
    const repo = makeRepo();
    const h = createResumeAssignmentHandler(repo);
    const notFound = await h(makeRequest({ assignmentId: 'missing' }));
    expect(notFound.ok).toBe(false);
    expect(notFound.code).toBe('ASSIGNMENT_NOT_FOUND');

    repo.seed({
      assignmentId: 'asg-2',
      tenantId: 'tenant-1',
      roleId: 'role-1',
      subjectId: 'user-2',
      status: 'revoked',
      updatedAt: '2024-01-01T00:00:00.000Z',
    });
    const revoked = await h(makeRequest({ assignmentId: 'asg-2', idempotencyKey: 'idem-2' }));
    expect(revoked.ok).toBe(false);
    expect(revoked.code).toBe('ASSIGNMENT_REVOKED');
  });

  it('service and default handler are wired', async () => {
    const repo = makeRepo();
    const service = new ResumeAssignmentService(repo, () => 'fixed-receipt', () => '2024-02-02T00:00:00.000Z');
    const res = service.resume(makeRequest({ idempotencyKey: 'idem-svc' }));
    expect(res.ok).toBe(true);
    expect(res.receiptId).toBe('fixed-receipt');
    expect(res.assignment?.updatedAt).toBe('2024-02-02T00:00:00.000Z');

    const defaultRes = await handler(makeRequest({ assignmentId: 'nope', idempotencyKey: 'idem-default' }));
    expect(defaultRes.ok).toBe(false);
    expect(defaultRes.code).toBe('ASSIGNMENT_NOT_FOUND');
  });
});
