import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CommandError,
  createInMemoryRepo,
  createOpenInspectionHandler,
  decodeLineCursor,
  validateOpenInspectionRequest,
  type DraftRecord,
  type InMemoryRepoSeed,
  type OpenInspectionHandler,
  type OpenInspectionResponse,
  type QualityCommandRepo,
} from './quality.openInspection.handler.js';

const DRAFT_ID = '11111111-1111-4111-8111-111111111111';
const DEP_SNAPSHOT_ID = '22222222-2222-4222-8222-222222222222';
const VALIDATION_REPORT_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_REF = '44444444-4444-4444-8444-444444444444';
const CONTENT_DIGEST = 'a'.repeat(64);

function createIdGenerator(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`;
  };
}

function makeDraft(options: { version?: number; lineKeys?: string[]; contentDigest?: string } = {}): DraftRecord {
  const lineKeys = options.lineKeys ?? ['L1', 'L2', 'L3'];
  return {
    id: DRAFT_ID,
    version: options.version ?? 3,
    contentDigest: options.contentDigest ?? CONTENT_DIGEST,
    lines: lineKeys.map((clientLineKey) => ({ clientLineKey })),
  };
}

function makeSeed(overrides: Partial<InMemoryRepoSeed> = {}): InMemoryRepoSeed {
  return {
    drafts: [makeDraft()],
    dependencySnapshotIds: [DEP_SNAPSHOT_ID],
    validationReportIds: [VALIDATION_REPORT_ID],
    approvalRefs: [APPROVAL_REF],
    ...overrides,
  };
}

function makeRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-open-inspection-1',
    businessDate: '2025-03-04',
    reason: '质量放行前正式开启待测检验任务',
    approvalRef: APPROVAL_REF,
    payload: {
      draft: { id: DRAFT_ID, expectedVersion: 3 },
      contentDigest: CONTENT_DIGEST,
      dependencySnapshotId: DEP_SNAPSHOT_ID,
      validationReportId: VALIDATION_REPORT_ID,
    },
  };
}

function payloadOf(request: Record<string, unknown>): Record<string, unknown> {
  return request['payload'] as Record<string, unknown>;
}

function draftOf(request: Record<string, unknown>): Record<string, unknown> {
  return payloadOf(request)['draft'] as Record<string, unknown>;
}

interface Harness {
  repo: QualityCommandRepo;
  handler: OpenInspectionHandler;
}

function setup(options: { seed?: InMemoryRepoSeed; pageSize?: number } = {}): Harness {
  const repo = createInMemoryRepo(options.seed ?? makeSeed());
  const handler = createOpenInspectionHandler({
    repo,
    newId: createIdGenerator(),
    now: () => new Date('2025-03-04T08:00:00.000Z'),
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
  });
  return { repo, handler };
}

function captureError(run: () => unknown): CommandError {
  try {
    run();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error('expected the handler to throw a CommandError');
}

describe('quality.openInspection', () => {
  it('opens a pending-inspection task from a validated draft (happy path)', () => {
    const { repo, handler } = setup();

    const response = handler(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-open-inspection-1');
    expect(response.receipt.resultKind).toBe('recorded');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toMatch(/(?:Z|[+-][0-9]{2}:[0-9]{2})$/);
    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects[0]?.objectType).toBe('quality.inspection');
    expect(response.receipt.affectedObjects[1]?.version).toBe(4);

    expect(response.result.state).toBe('draft');
    expect(response.result.sourceDraftId).toBe(DRAFT_ID);
    expect(response.result.lineMappings.map((mapping) => mapping.clientLineKey)).toEqual(['L1', 'L2', 'L3']);
    expect(response.result.lineMappings.every((mapping) => mapping.version === 1)).toBe(true);
    expect(response.result.hasMore).toBe(false);
    expect('nextCursor' in response.result).toBe(false);

    expect(repo.getDraft(DRAFT_ID)?.version).toBe(4);
    expect(repo.getInspection(response.result.inspectionId)?.sourceDraftId).toBe(DRAFT_ID);
    expect(repo.listInspections()).toHaveLength(1);
  });

  it('rejects malformed requests with explicit error codes and paths', () => {
    const { handler } = setup();

    const notAnObject = captureError(() => handler(null));
    expect(notAnObject.code).toBe('INVALID_ARGUMENT');
    expect(notAnObject.status).toBe(400);
    expect(notAnObject.path).toBe('$');

    const missingKey = makeRequest();
    missingKey['idempotencyKey'] = undefined;
    const missingKeyError = captureError(() => handler(missingKey));
    expect(missingKeyError.code).toBe('INVALID_ARGUMENT');
    expect(missingKeyError.path).toBe('$.idempotencyKey');

    const badDate = makeRequest();
    badDate['businessDate'] = '2025-02-30';
    const badDateError = captureError(() => handler(badDate));
    expect(badDateError.code).toBe('INVALID_ARGUMENT');
    expect(badDateError.path).toBe('$.businessDate');

    const extraKey = makeRequest();
    extraKey['unexpectedField'] = true;
    const extraKeyError = captureError(() => handler(extraKey));
    expect(extraKeyError.code).toBe('INVALID_ARGUMENT');
    expect(extraKeyError.path).toBe('$.unexpectedField');

    const badVersion = makeRequest();
    draftOf(badVersion)['expectedVersion'] = 0;
    const badVersionError = captureError(() => handler(badVersion));
    expect(badVersionError.code).toBe('INVALID_ARGUMENT');
    expect(badVersionError.path).toBe('$.payload.draft.expectedVersion');

    const badSchema = makeRequest();
    badSchema['schemaVersion'] = 'u21-core.2';
    expect(captureError(() => handler(badSchema)).code).toBe('UNSUPPORTED_SCHEMA_VERSION');
  });

  it('replays the original receipt when the same command is submitted twice (idempotency)', () => {
    const { repo, handler } = setup();

    const first = handler(makeRequest());
    const second = handler(makeRequest());

    expect(second.status).toBe('completed');
    expect(second.receipt.replayed).toBe(true);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result.inspectionId).toBe(first.result.inspectionId);
    expect(second.result.lineMappings).toEqual(first.result.lineMappings);
    expect(repo.listInspections()).toHaveLength(1);
    expect(repo.getDraft(DRAFT_ID)?.version).toBe(4);
  });

  it('rejects reuse of an idempotency key with a different payload', () => {
    const { handler } = setup();

    handler(makeRequest());
    const conflicting = makeRequest();
    conflicting['reason'] = '同一幂等键但内容不同';

    const error = captureError(() => handler(conflicting));
    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.status).toBe(409);
    expect(error.path).toBe('$.idempotencyKey');
  });

  it('rejects a stale draft version and leaves the draft untouched', () => {
    const { repo, handler } = setup();

    const stale = makeRequest();
    stale['idempotencyKey'] = 'idem-open-inspection-stale';
    draftOf(stale)['expectedVersion'] = 2;

    const error = captureError(() => handler(stale));
    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.status).toBe(409);
    expect(error.details?.['expectedVersion']).toBe(2);
    expect(error.details?.['actualVersion']).toBe(3);
    expect(repo.getDraft(DRAFT_ID)?.version).toBe(3);
    expect(repo.listInspections()).toHaveLength(0);
  });

  it('rejects a content digest that does not match the frozen draft', () => {
    const { handler } = setup();

    const tampered = makeRequest();
    payloadOf(tampered)['contentDigest'] = 'b'.repeat(64);

    const error = captureError(() => handler(tampered));
    expect(error.code).toBe('CONTENT_DIGEST_MISMATCH');
    expect(error.status).toBe(409);
    expect(error.path).toBe('$.payload.contentDigest');
  });

  it('rejects unknown dependency snapshots and validation reports', () => {
    const { handler } = setup({
      seed: makeSeed({ dependencySnapshotIds: [], validationReportIds: [VALIDATION_REPORT_ID] }),
    });

    const error = captureError(() => handler(makeRequest()));
    expect(error.code).toBe('DEPENDENCY_SNAPSHOT_NOT_FOUND');
    expect(error.path).toBe('$.payload.dependencySnapshotId');

    const { handler: reportLessHandler } = setup({
      seed: makeSeed({ validationReportIds: [] }),
    });
    expect(captureError(() => reportLessHandler(makeRequest())).code).toBe('VALIDATION_REPORT_NOT_FOUND');
  });

  it('rejects an approval reference the server cannot verify', () => {
    const { handler } = setup({ seed: makeSeed({ approvalRefs: [] }) });

    const error = captureError(() => handler(makeRequest()));
    expect(error.code).toBe('APPROVAL_NOT_FOUND');
    expect(error.status).toBe(403);
    expect(error.path).toBe('$.approvalRef');
  });

  it('pages line mappings and returns a frozen cursor when the draft is large', () => {
    const lineKeys = Array.from({ length: 7 }, (_unused, index) => `L${index + 1}`);
    const { handler } = setup({ seed: makeSeed({ drafts: [makeDraft({ lineKeys })] }), pageSize: 5 });

    const response: OpenInspectionResponse = handler(makeRequest());

    expect(response.result.lineMappings).toHaveLength(5);
    expect(response.result.hasMore).toBe(true);

    const cursor = response.result.nextCursor;
    if (cursor === undefined) throw new Error('expected nextCursor when hasMore is true');
    const decoded = decodeLineCursor(cursor);
    expect(decoded.inspectionId).toBe(response.result.inspectionId);
    expect(decoded.offset).toBe(5);
  });

  it('validates the request shape before touching the repository', () => {
    const parsed = validateOpenInspectionRequest(makeRequest());
    expect(parsed.schemaVersion).toBe('u21-core.1');
    expect(parsed.payload.draft.id).toBe(DRAFT_ID);
    expect(parsed.payload.draft.expectedVersion).toBe(3);
    expect(parsed.approvalRef).toBe(APPROVAL_REF);

    const broken = makeRequest();
    payloadOf(broken)['draft'] = { id: DRAFT_ID };
    const error = captureError(() => validateOpenInspectionRequest(broken));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.path).toBe('$.payload.draft.expectedVersion');
  });
});
