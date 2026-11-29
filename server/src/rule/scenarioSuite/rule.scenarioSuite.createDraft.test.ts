import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  RuleCommandError,
  createDraftHandler,
  createInMemoryDeps,
  runCreateDraft,
  type CreateDraftResponse,
  type InMemoryDeps,
} from './rule.scenarioSuite.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_REF = '22222222-2222-4222-8222-222222222222';
const DEPENDENCY_SNAPSHOT_ID = '33333333-3333-4333-8333-333333333333';
const INPUT_SCHEMA_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const EXPECTED_SCHEMA_REVISION_ID = '55555555-5555-4555-8555-555555555555';
const POLICY_REVISION_ID = '66666666-6666-4666-8666-666666666666';
const DRAFT_POLICY_REVISION_ID = '77777777-7777-4777-8777-777777777777';
const SOURCE_DOCUMENT_REVISION_ID = '88888888-8888-4888-8888-888888888888';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

function makeRequest(patch?: (request: Json) => void): Json {
  const request: Json = {
    schemaVersion: 'u23-simulation-suite.design.1',
    idempotencyKey: 'suite-draft-0001',
    businessDate: '2024-05-20',
    reason: 'draft scenario suite for simulation review',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      definition: { id: DEFINITION_ID, expectedVersion: '1' },
      suiteCode: 'SUITE-001',
      purpose: 'simulation',
      inputSchemaRevisionId: INPUT_SCHEMA_REVISION_ID,
      expectedSchemaRevisionId: EXPECTED_SCHEMA_REVISION_ID,
      policyRevisionId: POLICY_REVISION_ID,
      draftPolicyRevisionId: DRAFT_POLICY_REVISION_ID,
      sourceDocumentRevisionId: SOURCE_DOCUMENT_REVISION_ID,
      cases: [
        {
          caseKey: 'case-1',
          caseNo: 1,
          inputJson: '{"amount":"100.00","currency":"CNY"}',
          expectedJson: '{"decision":"approve"}',
        },
        {
          caseKey: 'case-2',
          caseNo: 2,
          inputJson: '{"amount":"0.01","currency":"CNY"}',
          expectedJson: '{"decision":"reject"}',
        },
      ],
    },
  };
  if (patch) patch(request);
  return request;
}

function makeDeps(): InMemoryDeps {
  return createInMemoryDeps([{ id: DEFINITION_ID, version: '1' }]);
}

/** handler 自 M3 起异步：同步抛错与异步 reject 都要能捕获。 */
async function expectRuleError(action: () => unknown, code: string): Promise<RuleCommandError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(RuleCommandError);
    const ruleError = error as RuleCommandError;
    expect(ruleError.code).toBe(code);
    return ruleError;
  }
  throw new Error(`expected RuleCommandError(${code}) but nothing was thrown`);
}

describe('rule.scenarioSuite.createDraft', () => {
  it('creates a draft and returns a completed receipt', async () => {
    const deps = makeDeps();
    const handler = createDraftHandler(deps);

    const response: CreateDraftResponse = await handler(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('suite-draft-0001');
    expect(response.receipt.receiptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.receipt.completedAt.endsWith('Z')).toBe(true);
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const affected = response.receipt.affectedObjects[0];
    expect(affected?.objectType).toBe('domain_draft');
    expect(affected?.objectId).toBe(response.result.draftId);
    expect(affected?.revisionRef.kind).toBe('cas');
    expect(affected?.revisionRef.committedVersion).toBe('1');

    expect(response.result.draftType).toBe('rule.scenarioSuite');
    expect(response.result.state).toBe('draft');
    expect(response.result.draftVersion).toBe('1');
    expect(response.result.draftRevisionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);

    expect(deps.drafts.draftCount).toBe(1);
    expect(deps.drafts.receiptCount).toBe(1);
    expect((await deps.drafts.findDraft(response.result.draftId))?.businessDate).toBe('2024-05-20');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const handler = createDraftHandler(deps);

    const emptyKey = await expectRuleError(
      () => handler(makeRequest((request) => { request.idempotencyKey = ''; })),
      'INVALID_ARGUMENT',
    );
    expect(emptyKey.httpStatus).toBe(400);
    expect(emptyKey.details?.field).toBe('idempotencyKey');

    await expectRuleError(
      () => handler(makeRequest((request) => { request.businessDate = '2024-02-31'; })),
      'INVALID_ARGUMENT',
    );
    await expectRuleError(
      () => handler(makeRequest((request) => { request.payload.purpose = 'production'; })),
      'INVALID_ARGUMENT',
    );
    await expectRuleError(
      () => handler(makeRequest((request) => { request.payload.definition.expectedVersion = '0'; })),
      'INVALID_ARGUMENT',
    );
    await expectRuleError(
      () => handler(makeRequest((request) => { request.payload.cases[1].caseKey = 'case-1'; })),
      'INVALID_ARGUMENT',
    );
    await expectRuleError(
      () => handler(makeRequest((request) => { request.payload.cases[1].caseNo = 1; })),
      'INVALID_ARGUMENT',
    );
    await expectRuleError(
      () => handler(makeRequest((request) => { request.payload.cases[0].inputJson = '{"a":1,"a":2}'; })),
      'INVALID_ARGUMENT',
    );
    await expectRuleError(
      () => handler(makeRequest((request) => { request.payload.cases[0].expectedJson = '{"amount":NaN}'; })),
      'INVALID_ARGUMENT',
    );

    const safe = await runCreateDraft(deps, makeRequest((request) => { request.reason = ''; }));
    expect(safe.ok).toBe(false);
    expect(safe.error?.code).toBe('INVALID_ARGUMENT');
    expect(deps.drafts.draftCount).toBe(0);
  });

  it('replays the same idempotency key without creating a second draft', async () => {
    const deps = makeDeps();
    const handler = createDraftHandler(deps);

    const first = await handler(makeRequest());
    const second = await handler(makeRequest());
    const third = await handler(makeRequest());

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftRevisionId).toBe(first.result.draftRevisionId);
    expect(second.result.contentDigest).toBe(first.result.contentDigest);

    expect(deps.drafts.draftCount).toBe(1);
    expect(deps.drafts.receiptCount).toBe(1);
  });

  it('rejects a reused idempotency key with a different body', async () => {
    const deps = makeDeps();
    const handler = createDraftHandler(deps);

    const first = await handler(makeRequest());
    const conflict = await expectRuleError(
      () => handler(makeRequest((request) => { request.reason = 'a totally different reason'; })),
      'IDEMPOTENCY_CONFLICT',
    );

    expect(conflict.httpStatus).toBe(409);
    expect(conflict.details?.idempotencyKey).toBe('suite-draft-0001');
    expect(deps.drafts.draftCount).toBe(1);
    expect((await deps.drafts.findDraft(first.result.draftId))?.contentDigest).toBe(first.result.contentDigest);
  });

  it('enforces definition existence and CAS version', async () => {
    const deps = makeDeps();
    const handler = createDraftHandler(deps);

    const mismatch = await expectRuleError(
      () => handler(makeRequest((request) => { request.payload.definition.expectedVersion = '2'; })),
      'VERSION_CONFLICT',
    );
    expect(mismatch.httpStatus).toBe(409);
    expect(mismatch.details?.expected).toBe('2');
    expect(mismatch.details?.actual).toBe('1');

    const missing = await expectRuleError(
      () =>
        handler(
          makeRequest((request) => {
            request.idempotencyKey = 'suite-draft-missing';
            request.payload.definition.id = '99999999-9999-4999-8999-999999999999';
          }),
        ),
      'NOT_FOUND',
    );
    expect(missing.httpStatus).toBe(404);

    expect(deps.drafts.draftCount).toBe(0);
    expect(deps.drafts.receiptCount).toBe(0);
  });
});
