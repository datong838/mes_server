import { describe, expect, it } from 'vitest';
import {
  InMemoryAssignmentTermsRepo,
  createPublishTermsHandler,
  type AssignmentTermsRecord,
  type Clock,
} from './access.assignment.publishTerms.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');
const fixedClock: Clock = { now: () => FIXED_NOW };

function seedDraft(repo: InMemoryAssignmentTermsRepo): AssignmentTermsRecord {
  const record: AssignmentTermsRecord = {
    assignmentId: 'asg-1',
    tenantId: 'tenant-1',
    termsVersion: 0,
    termsBody: 'draft terms',
    status: 'draft',
    publishedAt: null,
    publishedBy: null,
    updatedAt: FIXED_NOW.toISOString(),
  };
  repo.seed(record);
  return record;
}

function validRequest() {
  return {
    tenantId: 'tenant-1',
    assignmentId: 'asg-1',
    actorId: 'user-1',
    termsBody: 'final terms v1',
  };
}

describe('access.assignment.publishTerms', () => {
  it('publishes draft terms successfully (happy path)', async () => {
    const repo = new InMemoryAssignmentTermsRepo();
    seedDraft(repo);
    const handler = createPublishTermsHandler({ repo, clock: fixedClock });

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.assignmentId).toBe('asg-1');
    expect(result.value.tenantId).toBe('tenant-1');
    expect(result.value.status).toBe('published');
    expect(result.value.termsVersion).toBe(1);
    expect(result.value.publishedBy).toBe('user-1');
    expect(result.value.publishedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await repo.findByAssignment('tenant-1', 'asg-1');
    expect(stored?.status).toBe('published');
    expect(stored?.termsBody).toBe('final terms v1');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryAssignmentTermsRepo();
    seedDraft(repo);
    const handler = createPublishTermsHandler({ repo, clock: fixedClock });

    const missingTenant = await handler({ ...validRequest(), tenantId: '' });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');
      expect(missingTenant.error.details?.field).toBe('tenantId');
    }

    const emptyBody = await handler({ ...validRequest(), termsBody: '   ' });
    expect(emptyBody.ok).toBe(false);
    if (!emptyBody.ok) {
      expect(emptyBody.error.code).toBe('INVALID_ARGUMENT');
      expect(emptyBody.error.details?.field).toBe('termsBody');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same idempotency key', async () => {
    const repo = new InMemoryAssignmentTermsRepo();
    seedDraft(repo);
    const handler = createPublishTermsHandler({ repo, clock: fixedClock });

    const req = { ...validRequest(), idempotencyKey: 'idem-1' };
    const first = await handler(req);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotentReplay).toBe(false);

    const second = await handler(req);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.termsVersion).toBe(first.value.termsVersion);
    expect(second.value.publishedAt).toBe(first.value.publishedAt);
  });

  it('returns ASSIGNMENT_NOT_FOUND when terms do not exist', async () => {
    const repo = new InMemoryAssignmentTermsRepo();
    const handler = createPublishTermsHandler({ repo, clock: fixedClock });

    const result = await handler(validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ASSIGNMENT_NOT_FOUND');
    }
  });

  it('rejects re-publish with different content after publication', async () => {
    const repo = new InMemoryAssignmentTermsRepo();
    seedDraft(repo);
    const handler = createPublishTermsHandler({ repo, clock: fixedClock });

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler({ ...validRequest(), termsBody: 'different terms' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('TERMS_ALREADY_PUBLISHED');
    }
  });
});
