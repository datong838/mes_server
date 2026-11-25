import { describe, expect, it } from 'vitest';

import {
  AccessEmergencyApproveError,
  InMemoryAccessEmergencyApproveRepository,
  SCHEMA_VERSION,
  handleAccessEmergencyApprove,
  type AccessEmergencyApproveDeps,
  type AccessEmergencyApproveRequest,
} from './access.emergency.approve.handler.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

let idCounter = 0;

function nextUuid(): string {
  idCounter += 1;
  return `11111111-2222-4333-8444-${idCounter.toString(16).padStart(12, '0')}`;
}

function makeRequest(
  overrides: Partial<AccessEmergencyApproveRequest> = {},
): AccessEmergencyApproveRequest {
  const base: AccessEmergencyApproveRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: `idem-${nextUuid()}`,
    businessDate: '2025-03-04',
    reason: 'emergency access for unplanned line stop',
    sourceContext: { documentId: nextUuid(), revision: 'rev-7' },
    request: { documentId: nextUuid(), revision: 'rev-7' },
    requestControl: { controls: [{ controlId: nextUuid(), state: 'observed' }] },
    roleRevisionId: nextUuid(),
    scope: { siteId: nextUuid(), area: 'assembly' },
    validFrom: '2025-03-04T08:00:00Z',
    validUntil: '2025-03-04T20:00:00Z',
    maximumUses: '3',
    postReviewDueAt: '2025-03-05T08:00:00Z',
    authority: { level: 'plant-manager' },
    sourceEvaluation: { documentId: nextUuid(), revision: 'rev-7' },
  };
  return Object.assign({}, base, overrides);
}

interface TestHarness {
  readonly deps: AccessEmergencyApproveDeps;
  readonly repository: InMemoryAccessEmergencyApproveRepository;
  readonly issuedIds: string[];
}

function makeHarness(): TestHarness {
  const repository = new InMemoryAccessEmergencyApproveRepository();
  const issuedIds: string[] = [];
  const deps: AccessEmergencyApproveDeps = {
    repository,
    now: () => new Date('2025-03-04T21:15:00.000Z'),
    newId: () => {
      const id = nextUuid();
      issuedIds.push(id);
      return id;
    },
  };
  return { deps, repository, issuedIds };
}

async function expectReject(
  promise: Promise<unknown>,
): Promise<AccessEmergencyApproveError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AccessEmergencyApproveError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to reject, but it resolved');
}

describe('access.emergency.approve handler', () => {
  it('creates the emergency grant, scope revision and audit artefacts for a valid request', async () => {
    const harness = makeHarness();
    const request = makeRequest();

    const response = await handleAccessEmergencyApprove(request, harness.deps);

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.completedAt).toMatch(DATE_TIME_PATTERN);
    expect(response.completedAt).toBe('2025-03-04T21:15:00.000Z');

    expect(response.result.created.map((entry) => entry.kind)).toEqual([
      'emergency_grant',
      'scope_revision',
    ]);
    for (const entry of response.result.created) {
      expect(entry.id).toMatch(UUID_PATTERN);
    }
    expect(response.result.changedControls).toHaveLength(1);
    expect(response.result.eventIds.length).toBeGreaterThanOrEqual(1);
    expect(response.result.invalidationTaskIds.length).toBeGreaterThanOrEqual(0);
    expect(response.result.decisionUsed).toEqual(request.sourceEvaluation);
    expect(response.result.businessFactsReversed).toBe(false);
    expect(response.result.externalEffectsExecuted).toBe(false);

    expect(harness.repository.size).toBe(1);
    expect(harness.issuedIds).toHaveLength(6);
  });

  it('rejects payloads that violate the frozen request contract', async () => {
    const harness = makeHarness();

    const missingReason: Record<string, unknown> = { ...makeRequest() };
    delete missingReason['reason'];
    const missingReasonError = await expectReject(
      handleAccessEmergencyApprove(missingReason, harness.deps),
    );
    expect(missingReasonError.code).toBe('INVALID_ARGUMENT');
    expect(missingReasonError.httpStatus).toBe(400);
    expect(
      missingReasonError.details.some((issue) => issue.path === '$.reason'),
    ).toBe(true);

    const badMaximumUsesError = await expectReject(
      handleAccessEmergencyApprove(makeRequest({ maximumUses: '0' }), harness.deps),
    );
    expect(badMaximumUsesError.code).toBe('INVALID_ARGUMENT');
    expect(
      badMaximumUsesError.details.some((issue) => issue.path === '$.maximumUses'),
    ).toBe(true);

    const unknownPropertyError = await expectReject(
      handleAccessEmergencyApprove({ ...makeRequest(), unexpected: true }, harness.deps),
    );
    expect(unknownPropertyError.code).toBe('INVALID_ARGUMENT');
    expect(
      unknownPropertyError.details.some((issue) => issue.path === '$.unexpected'),
    ).toBe(true);

    const windowError = await expectReject(
      handleAccessEmergencyApprove(
        makeRequest({ validUntil: '2025-03-04T07:00:00Z' }),
        harness.deps,
      ),
    );
    expect(windowError.code).toBe('INVALID_ARGUMENT');
    expect(windowError.details.some((issue) => issue.path === '$.validUntil')).toBe(true);

    expect(harness.repository.size).toBe(0);
    expect(harness.issuedIds).toHaveLength(0);
  });

  it('replays the stored receipt for a duplicate submission with the same payload', async () => {
    const harness = makeHarness();
    const request = makeRequest();

    const first = await handleAccessEmergencyApprove(request, harness.deps);
    const idsAfterFirst = harness.issuedIds.length;

    const second = await handleAccessEmergencyApprove({ ...request }, harness.deps);

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(harness.issuedIds.length).toBe(idsAfterFirst);
    expect(harness.repository.size).toBe(1);
  });

  it('rejects a re-used idempotencyKey that carries a different payload', async () => {
    const harness = makeHarness();
    const request = makeRequest();

    await handleAccessEmergencyApprove(request, harness.deps);

    const conflicting = makeRequest({
      idempotencyKey: request.idempotencyKey,
      reason: 'a completely different justification',
    });

    const error = await expectReject(
      handleAccessEmergencyApprove(conflicting, harness.deps),
    );

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(harness.repository.size).toBe(1);
  });
});
