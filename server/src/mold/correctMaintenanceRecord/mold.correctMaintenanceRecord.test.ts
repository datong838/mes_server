import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryCorrectMaintenanceRecordRepo,
  SCHEMA_VERSION,
  handler,
  type CorrectMaintenanceRecordRequest,
  type CorrectMaintenanceRecordResponse,
} from './mold.correctMaintenanceRecord.handler.js';

const MOLD_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const MAINTENANCE_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const SUBJECT_ID = '55555555-5555-4555-8555-555555555555';
const APPROVAL_REF = '66666666-6666-4666-8666-666666666666';
const POLICY_REVISION_ID = '77777777-7777-4777-8777-777777777777';
const DEPENDENCY_SNAPSHOT_ID = '88888888-8888-4888-8888-888888888888';
const SCHEMA_REVISION_ID = '99999999-9999-4999-8999-999999999999';
const DOCUMENT_REVISION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CURRENT_EVENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SUPERSEDES_EVENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DIGEST = 'a'.repeat(64);

const COMPLETED_AT_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$/;

function buildRequest(): CorrectMaintenanceRecordRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-mold-correct-0001',
    businessDate: '2024-05-06',
    reason: 'Corrected maintenance kind recorded for the mould maintenance request.',
    subjectId: SUBJECT_ID,
    approvalRef: APPROVAL_REF,
    authorizationPolicyRevisionId: POLICY_REVISION_ID,
    approvalDecisionEvidence: {
      schemaRevisionId: SCHEMA_REVISION_ID,
      documentRevisionId: DOCUMENT_REVISION_ID,
      digest: DIGEST,
    },
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      mold: { id: MOLD_ID, expectedVersion: '7' },
      maintenancePolicyRevisionId: POLICY_ID,
      sourceCapture: {
        schemaRevisionId: SCHEMA_REVISION_ID,
        documentRevisionId: DOCUMENT_REVISION_ID,
        digest: DIGEST,
      },
      sourceSetDigest: DIGEST,
      sourceEvent: { namespace: 'mold.maintenance', key: 'evt-0001' },
      request: { id: REQUEST_ID, expectedVersion: '3' },
      maintenance: { id: MAINTENANCE_ID, expectedVersion: '2' },
      expectedCurrentEventId: CURRENT_EVENT_ID,
      supersedesEventId: SUPERSEDES_EVENT_ID,
      maintenanceKind: 'repair',
      plannedStartAt: '2024-05-06T08:00:00Z',
      plannedFinishAt: null,
    },
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function expectSuccess(response: Awaited<ReturnType<typeof handler>>): CorrectMaintenanceRecordResponse {
  if (response.status !== 200) {
    throw new Error(`expected success, got ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

function expectFailure(response: Awaited<ReturnType<typeof handler>>): {
  code: string;
  message: string;
  details: { path: string; message: string }[];
} {
  if (response.status === 200) {
    throw new Error('expected a failure response, got 200');
  }
  return response.body.error;
}

describe('mold.correctMaintenanceRecord handler', () => {
  it('completes a correction and returns a schema-conformant receipt', async () => {
    const repo = new InMemoryCorrectMaintenanceRecordRepo();
    const response = await handler(buildRequest(), {
      repo,
      now: () => new Date('2024-05-06T09:15:30.250Z'),
    });

    const body = expectSuccess(response);

    expect(body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(body.status).toBe('completed');
    expect(body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(body.receipt.idempotencyKey).toBe('idem-mold-correct-0001');
    expect(body.receipt.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(body.receipt.completedAt).toBe('2024-05-06T09:15:30.250000Z');
    expect(body.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);
    expect(body.receipt.replayed).toBe(false);
    expect(body.receipt.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    expect(body.result.kind).toBe('record_corrected');
    expect(body.result.request.id).toBe(REQUEST_ID);
    expect(body.result.request.version).toBe('4');
    expect(body.result.request.moldId).toBe(MOLD_ID);
    expect(body.result.request.requestState).toBe('completed');
    expect(body.result.request.maintenanceKind).toBe('repair');
    expect(body.result.request.plannedFinishAt).toBeNull();
    expect(body.result.request.requestDocument).toEqual({
      schemaRevisionId: SCHEMA_REVISION_ID,
      documentRevisionId: DOCUMENT_REVISION_ID,
      digest: DIGEST,
    });
    expect(body.result.execution.requestId).toBe(REQUEST_ID);
    expect(body.result.execution.version).toBe('3');
    expect(body.result.execution.status).toBe('completed');
    expect(body.result.execution.startedAt).toBe('2024-05-06T08:00:00Z');
    expect(body.result.execution.finishedAt).toBe('2024-05-06T09:15:30.250000Z');
    expect(repo.size).toBe(1);
  });

  it('rejects an invalid request with field level error details', async () => {
    const repo = new InMemoryCorrectMaintenanceRecordRepo();
    const invalid = buildRequest() as unknown as Record<string, unknown>;
    invalid['idempotencyKey'] = undefined;
    invalid['subjectId'] = 'not-a-uuid';
    (invalid['approvalDecisionEvidence'] as Record<string, unknown>)['digest'] = 'z'.repeat(64);

    const response = await handler(invalid, { repo });
    const error = expectFailure(response);

    expect(response.status).toBe(400);
    expect(error.code).toBe('INVALID_REQUEST');
    const paths = error.details.map((detail) => detail.path);
    expect(paths).toContain('idempotencyKey');
    expect(paths).toContain('subjectId');
    expect(paths).toContain('approvalDecisionEvidence.digest');
    expect(repo.size).toBe(0);
  });

  it('rejects a stale schema version and an int64 overflowing expectedVersion', async () => {
    const repo = new InMemoryCorrectMaintenanceRecordRepo();
    const invalid = clone(buildRequest()) as unknown as Record<string, unknown>;
    invalid['schemaVersion'] = 'u22-mold-maintenance.design.1';
    const payload = invalid['payload'] as Record<string, unknown>;
    payload['mold'] = { id: MOLD_ID, expectedVersion: '9999999999999999999' };

    const response = await handler(invalid, { repo });
    const error = expectFailure(response);

    expect(response.status).toBe(400);
    expect(error.code).toBe('INVALID_REQUEST');
    const paths = error.details.map((detail) => detail.path);
    expect(paths).toContain('schemaVersion');
    expect(paths).toContain('payload.mold.expectedVersion');
    expect(repo.size).toBe(0);
  });

  it('is idempotent for a repeated identical submission', async () => {
    const repo = new InMemoryCorrectMaintenanceRecordRepo();
    const request = buildRequest();
    const now = () => new Date('2024-05-06T09:15:30.250Z');

    const first = await handler(request, { repo, now });
    const firstBody = expectSuccess(first);
    const second = await handler(clone(request), { repo, now });
    const secondBody = expectSuccess(second);

    expect(secondBody).toEqual(firstBody);
    expect(secondBody.receipt.receiptId).toBe(firstBody.receipt.receiptId);
    expect(repo.size).toBe(1);
  });

  it('rejects reuse of the same idempotency key with a different payload', async () => {
    const repo = new InMemoryCorrectMaintenanceRecordRepo();
    const now = () => new Date('2024-05-06T09:15:30.250Z');

    const first = await handler(buildRequest(), { repo, now });
    expectSuccess(first);

    const conflicting = clone(buildRequest());
    conflicting.reason = 'A different correction submitted under the same idempotency key.';

    const second = await handler(conflicting, { repo, now });
    const error = expectFailure(second);

    expect(second.status).toBe(409);
    expect(error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(error.details).toEqual([
      { path: 'idempotencyKey', message: 'already used with a different request digest' },
    ]);
    expect(repo.size).toBe(1);
  });

  it('rejects a non-object request body before touching the repo', async () => {
    const repo = new InMemoryCorrectMaintenanceRecordRepo();
    const response = await handler(null, { repo });
    const error = expectFailure(response);

    expect(response.status).toBe(400);
    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.details).toEqual([{ path: '$', message: 'must be an object' }]);
    expect(repo.size).toBe(0);
  });
});
