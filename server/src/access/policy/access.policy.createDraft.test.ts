import { describe, expect, it } from 'vitest';

import {
  API_ID,
  AccessPolicyCreateDraftService,
  CreateDraftError,
  SCHEMA_VERSION,
  createDraftHandler,
  handleAccessPolicyCreateDraft,
  stableStringify,
  validateCreateDraftRequest,
} from './access.policy.createDraft.handler.js';
import type { CreateDraftResponse, HandlerOutcome } from './access.policy.createDraft.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-key-0001',
    businessDate: '2025-03-14',
    reason: 'create draft for the quarterly access review',
    sourceContext: {
      documentId: 'DOC-0001',
      documentType: 'access.policy.source',
      version: '1',
    },
    body: {
      policyCode: 'POL-001',
      scope: { siteId: 'SITE-01', lines: ['L1', 'L2'] },
      rules: [{ effect: 'allow', role: 'operator' }],
    },
    ...overrides,
  };
}

function expectSuccess(outcome: HandlerOutcome): CreateDraftResponse {
  if (outcome.status !== 200) {
    throw new Error(`expected status 200, received ${outcome.status}: ${JSON.stringify(outcome.body)}`);
  }
  return outcome.body;
}

describe('access.policy.createDraft', () => {
  it('creates a draft and returns a contract shaped receipt (happy path)', () => {
    const service = new AccessPolicyCreateDraftService();
    const body = expectSuccess(handleAccessPolicyCreateDraft(validRequest(), service));

    expect(Object.keys(body).sort()).toEqual(['completedAt', 'receiptId', 'result', 'schemaVersion']);
    expect(body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(body.receiptId).toMatch(UUID_PATTERN);
    expect(body.completedAt.endsWith('Z')).toBe(true);
    expect(Number.isNaN(Date.parse(body.completedAt))).toBe(false);

    expect(Object.keys(body.result).sort()).toEqual([
      'authorityEffect',
      'contentDigest',
      'draftId',
      'draftRevisionId',
      'draftVersion',
    ]);
    expect(body.result.draftId).toMatch(UUID_PATTERN);
    expect(body.result.draftRevisionId).toMatch(UUID_PATTERN);
    expect(body.result.draftVersion).toMatch(VERSION_PATTERN);
    expect(body.result.contentDigest).toMatch(DIGEST_PATTERN);
    expect(body.result.authorityEffect).toBe('none');
  });

  it('replays the identical receipt for a repeated idempotency key (idempotent)', () => {
    const service = new AccessPolicyCreateDraftService();
    const request = validRequest();

    const first = expectSuccess(handleAccessPolicyCreateDraft(request, service));
    const second = expectSuccess(handleAccessPolicyCreateDraft(validRequest(), service));

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
  });

  it('rejects a reused idempotency key with a different payload (409)', () => {
    const service = new AccessPolicyCreateDraftService();
    expectSuccess(handleAccessPolicyCreateDraft(validRequest(), service));

    const conflict = handleAccessPolicyCreateDraft(
      validRequest({ reason: 'a completely different reason for the same key' }),
      service,
    );

    expect(conflict.status).toBe(409);
    if (conflict.status === 200) {
      throw new Error('expected a conflict outcome');
    }
    expect(conflict.body.error.code).toBe('E_IDEMPOTENCY_CONFLICT');
    expect(conflict.body.error.details.length).toBeGreaterThan(0);
  });

  it('rejects invalid payloads with E_VALIDATION and field level details', () => {
    const service = new AccessPolicyCreateDraftService();

    const missingReason = handleAccessPolicyCreateDraft(validRequest({ reason: undefined }), service);
    expect(missingReason.status).toBe(400);
    if (missingReason.status === 200) {
      throw new Error('expected a validation outcome');
    }
    expect(missingReason.body.error.code).toBe('E_VALIDATION');
    expect(missingReason.body.error.details.some((detail) => detail.startsWith('$.reason'))).toBe(true);

    const badSchema = handleAccessPolicyCreateDraft(validRequest({ schemaVersion: 'v0' }), service);
    expect(badSchema.status).toBe(400);
    if (badSchema.status === 200) {
      throw new Error('expected a validation outcome');
    }
    expect(badSchema.body.error.details.some((detail) => detail.startsWith('$.schemaVersion'))).toBe(true);

    const notAnObject = handleAccessPolicyCreateDraft('nope', service);
    expect(notAnObject.status).toBe(400);
    if (notAnObject.status === 200) {
      throw new Error('expected a validation outcome');
    }
    expect(notAnObject.body.error.code).toBe('E_VALIDATION');
  });

  it('rejects unknown top level properties because additionalProperties is false', () => {
    const service = new AccessPolicyCreateDraftService();
    const outcome = handleAccessPolicyCreateDraft(validRequest({ extraField: 'boom' }), service);

    expect(outcome.status).toBe(400);
    if (outcome.status === 200) {
      throw new Error('expected a validation outcome');
    }
    expect(outcome.body.error.code).toBe('E_VALIDATION');
    expect(outcome.body.error.details).toContain('$: unexpected property "extraField"');
  });

  it('rejects an impossible business date', () => {
    const service = new AccessPolicyCreateDraftService();
    const outcome = handleAccessPolicyCreateDraft(validRequest({ businessDate: '2025-02-30' }), service);

    expect(outcome.status).toBe(400);
    if (outcome.status === 200) {
      throw new Error('expected a validation outcome');
    }
    expect(outcome.body.error.details).toContain(
      '$.businessDate: expected a valid calendar date in YYYY-MM-DD form',
    );

    const malformed = handleAccessPolicyCreateDraft(validRequest({ businessDate: '14/03/2025' }), service);
    expect(malformed.status).toBe(400);
  });

  it('produces a stable content digest regardless of object key order', () => {
    const service = new AccessPolicyCreateDraftService();

    const first = expectSuccess(
      handleAccessPolicyCreateDraft(validRequest({ idempotencyKey: 'digest-a' }), service),
    );
    const second = expectSuccess(
      handleAccessPolicyCreateDraft(
        validRequest({
          idempotencyKey: 'digest-b',
          body: {
            rules: [{ role: 'operator', effect: 'allow' }],
            scope: { lines: ['L1', 'L2'], siteId: 'SITE-01' },
            policyCode: 'POL-001',
          },
        }),
        service,
      ),
    );

    expect(second.result.contentDigest).toBe(first.result.contentDigest);
    expect(second.result.draftId).not.toBe(first.result.draftId);
    expect(stableStringify({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });

  it('surfaces typed errors to direct service callers and validates the request shape', () => {
    const service = new AccessPolicyCreateDraftService();

    let caught: unknown;
    try {
      service.createDraft({});
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CreateDraftError);
    expect((caught as CreateDraftError).code).toBe('E_VALIDATION');
    expect((caught as CreateDraftError).httpStatus).toBe(400);

    const normalized = validateCreateDraftRequest(validRequest());
    expect(normalized.schemaVersion).toBe(SCHEMA_VERSION);
    expect(normalized.idempotencyKey).toBe('idem-key-0001');
    expect(normalized.businessDate).toBe('2025-03-14');

    expect(createDraftHandler.apiId).toBe(API_ID);
    expect(createDraftHandler.handle).toBe(handleAccessPolicyCreateDraft);
  });
});
