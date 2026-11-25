import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DelegationError,
  InMemoryGrantLimitedRepo,
  SCHEMA_VERSION,
  grantLimited,
  validateRequest,
  type CeilingRecord,
  type DelegationEntry,
  type GrantLimitedDeps,
  type GrantLimitedRequest,
} from './delegation.grantLimited.handler.js';

const NOW = new Date('2025-03-01T08:00:00.000Z');
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SetupResult {
  readonly repo: InMemoryGrantLimitedRepo;
  readonly deps: GrantLimitedDeps;
  readonly request: GrantLimitedRequest;
}

function makeRequest(): GrantLimitedRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: `idem-${randomUUID()}`,
    businessDate: '2025-03-01',
    reason: '夜班包装线代班组长临时审批授权，仅限当班期间使用',
    sourceContext: {
      documentKind: 'assignment.change',
      documentId: randomUUID(),
      revision: 3,
    },
    grantorAssignmentControl: {
      value: 'ctrl-grantor-4711',
      observedAt: '2025-02-28T10:00:00Z',
    },
    sourceAssignmentRevisionId: randomUUID(),
    grantee: { value: 'user-4711', observedAt: '2025-02-28T10:00:00Z' },
    policyRevision: { value: 'policy-rev-9', observedAt: '2025-02-28T10:00:00Z' },
    scope: {
      siteId: 'plant-shanghai',
      lineId: 'LINE-PACK-01',
      areaIds: ['AREA-PACK-1', 'AREA-PACK-2'],
    },
    allowedEntries: [
      { entryType: 'scope.entry', targetId: randomUUID() },
      { entryType: 'scope.entry', targetId: randomUUID() },
    ],
    validFrom: '2025-03-01T00:00:00Z',
    validUntil: '2025-06-30T23:59:59+08:00',
    authority: { authorityKind: 'delegation.limited', authorityId: randomUUID() },
    sourceCeiling: {
      documentKind: 'authority.ceiling',
      documentId: randomUUID(),
      revision: 2,
    },
  };
}

function makeCeiling(
  request: GrantLimitedRequest,
  overrides: {
    readonly entries?: readonly DelegationEntry[];
    readonly validFrom?: string;
    readonly validUntil?: string;
    readonly sourceAssignmentRevisionId?: string;
  } = {},
): CeilingRecord {
  return {
    sourceAssignmentRevisionId: overrides.sourceAssignmentRevisionId ?? request.sourceAssignmentRevisionId,
    entries: overrides.entries ?? request.allowedEntries.map((entry) => ({ ...entry })),
    validFrom: overrides.validFrom ?? '2025-01-01T00:00:00Z',
    validUntil: overrides.validUntil ?? '2025-12-31T23:59:59Z',
  };
}

async function setup(options: { readonly withCeiling?: boolean } = {}): Promise<SetupResult> {
  const repo = new InMemoryGrantLimitedRepo();
  const request = makeRequest();
  if (options.withCeiling !== false) {
    await repo.registerCeiling(makeCeiling(request));
  }
  const deps: GrantLimitedDeps = {
    repo,
    now: () => NOW,
    newId: () => randomUUID(),
  };
  return { repo, deps, request };
}

async function captureError(task: () => Promise<unknown>): Promise<DelegationError> {
  try {
    await task();
  } catch (error) {
    if (error instanceof DelegationError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to fail with a DelegationError, but it succeeded');
}

describe('delegation.grantLimited', () => {
  it('grants a limited delegation inside the source ceiling (happy path)', async () => {
    const { repo, deps, request } = await setup();

    const response = await grantLimited(request, deps);

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.completedAt).toBe(NOW.toISOString());
    expect(response.result.created.map((item) => item.kind).sort()).toEqual([
      'delegation',
      'scope_revision',
    ]);
    for (const created of response.result.created) {
      expect(created.id).toMatch(UUID_PATTERN);
    }
    expect(response.result.changedControls.length).toBeGreaterThanOrEqual(1);
    expect(response.result.eventIds.length).toBeGreaterThanOrEqual(1);
    expect(response.result.invalidationTaskIds.length).toBeGreaterThanOrEqual(0);
    expect(response.result.decisionUsed.documentId).toMatch(UUID_PATTERN);
    expect(response.result.businessFactsReversed).toBe(false);
    expect(response.result.externalEffectsExecuted).toBe(false);

    const stored = await repo.listDelegations();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.request.idempotencyKey).toBe(request.idempotencyKey);
  });

  it('rejects payloads that violate the frozen request schema', async () => {
    const { deps, request } = await setup();

    const blankReason = await captureError(() => grantLimited({ ...request, reason: '' }, deps));
    expect(blankReason.code).toBe('INVALID_PAYLOAD');
    expect(blankReason.status).toBe(400);
    expect(blankReason.details.some((issue) => issue.path === '$.reason')).toBe(true);

    const brokenWindow = await captureError(() =>
      grantLimited(
        { ...request, validFrom: '2025-07-01T00:00:00Z', validUntil: '2025-06-01T00:00:00Z' },
        deps,
      ),
    );
    expect(brokenWindow.code).toBe('INVALID_PAYLOAD');
    expect(brokenWindow.details.some((issue) => issue.path === '$.validUntil')).toBe(true);

    const unknownField = await captureError(() =>
      grantLimited({ ...request, unexpectedField: true }, deps),
    );
    expect(unknownField.code).toBe('INVALID_PAYLOAD');
    expect(unknownField.details.some((issue) => issue.path === '$.unexpectedField')).toBe(true);

    expect(() => validateRequest(null)).toThrowError(DelegationError);
    const badEntries = await captureError(() => grantLimited({ ...request, allowedEntries: [] }, deps));
    expect(badEntries.details.some((issue) => issue.path === '$.allowedEntries')).toBe(true);
  });

  it('is idempotent when the same key and payload are submitted again', async () => {
    const { repo, deps, request } = await setup();

    const first = await grantLimited(request, deps);
    const second = await grantLimited(request, deps);

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(await repo.listDelegations()).toHaveLength(1);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const { repo, deps, request } = await setup();
    await grantLimited(request, deps);

    const error = await captureError(() =>
      grantLimited({ ...request, reason: '换了理由的重复提交' }, deps),
    );

    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.status).toBe(409);
    expect(error.details[0]?.path).toBe('$.idempotencyKey');
    expect(await repo.listDelegations()).toHaveLength(1);
  });

  it('fails with 404 when the source assignment ceiling is unknown', async () => {
    const { repo, deps, request } = await setup({ withCeiling: false });

    const error = await captureError(() => grantLimited(request, deps));

    expect(error.code).toBe('SOURCE_ASSIGNMENT_NOT_FOUND');
    expect(error.status).toBe(404);
    expect(await repo.listDelegations()).toHaveLength(0);
  });

  it('rejects entries outside the observed source ceiling', async () => {
    const { repo, deps, request } = await setup();
    await repo.registerCeiling(
      makeCeiling(request, { entries: request.allowedEntries.slice(0, 1) }),
    );

    const error = await captureError(() => grantLimited(request, deps));

    expect(error.code).toBe('ENTRY_OUTSIDE_CEILING');
    expect(error.status).toBe(403);
    expect(error.details).toHaveLength(1);
    expect(await repo.listDelegations()).toHaveLength(0);
  });

  it('rejects a validity window wider than the source ceiling window', async () => {
    const { repo, deps, request } = await setup();
    await repo.registerCeiling(makeCeiling(request, { validUntil: '2025-04-01T00:00:00Z' }));

    const error = await captureError(() => grantLimited(request, deps));

    expect(error.code).toBe('VALIDITY_OUTSIDE_CEILING');
    expect(error.status).toBe(422);
    expect(await repo.listDelegations()).toHaveLength(0);
  });

  it('serialises concurrent duplicate submissions into a single delegation', async () => {
    const { repo, deps, request } = await setup();

    const [first, second] = await Promise.all([
      grantLimited(request, deps),
      grantLimited(request, deps),
    ]);

    expect(second.receiptId).toBe(first.receiptId);
    expect(await repo.listDelegations()).toHaveLength(1);
  });
});
