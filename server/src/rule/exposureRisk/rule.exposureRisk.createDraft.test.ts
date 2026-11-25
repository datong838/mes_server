import { describe, expect, it } from 'vitest';
import {
  createExposureRiskCreateDraftHandler,
  type CreateDraftRequest,
} from './rule.exposureRisk.createDraft.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const RULE_ID = 'a1b2c3d4-0001-4000-8000-000000000001';
const PROFILE_ID = 'a1b2c3d4-0002-4000-8000-000000000002';
const MANIFEST_ID = 'a1b2c3d4-0003-4000-8000-000000000003';
const BASELINE_ID = 'a1b2c3d4-0004-4000-8000-000000000004';
const EVIDENCE_ID_1 = 'a1b2c3d4-0005-4000-8000-000000000005';
const EVIDENCE_ID_2 = 'a1b2c3d4-0006-4000-8000-000000000006';

const BASELINE_DIGEST = 'a'.repeat(64);

function makeHandler() {
  let issued = 0;
  return createExposureRiskCreateDraftHandler({
    now: () => new Date('2025-03-04T08:09:10.123Z'),
    newId: () => {
      issued += 1;
      return `00000000-0000-4000-8000-${issued.toString().padStart(12, '0')}`;
    },
  });
}

function baseRequest(overrides: Partial<CreateDraftRequest> = {}): CreateDraftRequest {
  const request: CreateDraftRequest = {
    schemaVersion: 'u24-exposure-rule-authoring.design.1',
    idempotencyKey: 'idem-create-draft-0001',
    businessDate: '2025-03-04',
    reason: 'author exposure risk draft for Q1 review',
    payload: {
      parameterFamily: 'exposureRisk',
      definition: { id: RULE_ID, expectedVersion: '7' },
      profileAdoptionId: PROFILE_ID,
      engineManifestRevisionId: MANIFEST_ID,
      parameters: { grossExposureRatio: 0.35, lookbackDays: 20 },
      scope: { portfolioCode: 'ALL', regions: ['APAC'] },
      baselineRevision: { id: BASELINE_ID, contentDigest: BASELINE_DIGEST },
      sourceEvidenceRevisionIds: [EVIDENCE_ID_1, EVIDENCE_ID_2],
    },
  };
  return { ...request, ...overrides };
}

describe('rule.exposureRisk.createDraft handler', () => {
  it('creates a draft and returns a completed receipt with two affected objects', () => {
    const handler = makeHandler();

    const result = handler(baseRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.status).toBe(201);
    const body = result.body;
    expect(body.status).toBe('completed');
    expect(body.receipt.commandCode).toBe('rule.exposureRisk.createDraft');
    expect(body.receipt.idempotencyKey).toBe('idem-create-draft-0001');
    expect(body.receipt.resultKind).toBe('native_rule_authored');
    expect(body.receipt.replayed).toBe(false);
    expect(body.receipt.receiptId).toMatch(UUID_PATTERN);
    expect(body.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);
    expect(body.receipt.completedAt).toBe('2025-03-04T08:09:10.123000Z');

    expect(body.receipt.affectedObjects).toHaveLength(2);
    const objectTypes = body.receipt.affectedObjects.map((object) => object.objectType).sort();
    expect(objectTypes).toEqual(['business_rule_revision', 'rule_revision_control']);
    for (const object of body.receipt.affectedObjects) {
      expect(object.objectId).toMatch(UUID_PATTERN);
      expect(object.revisionRef.kind).toBe('cas');
      expect(object.revisionRef.committedVersion).toBe('8');
    }

    expect(body.result.ruleVersion).toBe('8');
    expect(body.result.ruleRevisionId).toMatch(UUID_PATTERN);
    const businessRule = body.receipt.affectedObjects.find(
      (object) => object.objectType === 'business_rule_revision',
    );
    expect(businessRule?.objectId).toBe(body.result.ruleRevisionId);
  });

  it('rejects an invalid request with VALIDATION_FAILED and explicit issues', () => {
    const handler = makeHandler();

    const emptyReason = handler({ ...baseRequest(), reason: '' });
    expect(emptyReason.ok).toBe(false);
    if (emptyReason.ok) {
      return;
    }
    expect(emptyReason.status).toBe(400);
    expect(emptyReason.body.code).toBe('VALIDATION_FAILED');
    expect(emptyReason.body.issues ?? []).toHaveLength(1);
    expect(emptyReason.body.issues?.[0]?.path).toBe('$.reason');

    const zeroVersion = handler({
      ...baseRequest(),
      payload: { ...baseRequest().payload, definition: { id: RULE_ID, expectedVersion: '0' } },
    });
    expect(zeroVersion.ok).toBe(false);
    if (zeroVersion.ok) {
      return;
    }
    expect(zeroVersion.status).toBe(400);
    expect(zeroVersion.body.code).toBe('VALIDATION_FAILED');
    expect(
      (zeroVersion.body.issues ?? []).some(
        (issue) => issue.path === '$.payload.definition.expectedVersion',
      ),
    ).toBe(true);

    const extraProperty = handler({ ...baseRequest(), unexpectedField: true });
    expect(extraProperty.ok).toBe(false);
    if (extraProperty.ok) {
      return;
    }
    expect(extraProperty.body.code).toBe('VALIDATION_FAILED');
    expect(
      (extraProperty.body.issues ?? []).some((issue) => issue.code === 'UNKNOWN_PROPERTY'),
    ).toBe(true);

    const notAnObject = handler(null);
    expect(notAnObject.ok).toBe(false);
    if (notAnObject.ok) {
      return;
    }
    expect(notAnObject.status).toBe(400);
    expect(notAnObject.body.code).toBe('VALIDATION_FAILED');
  });

  it('replays the stored receipt for a repeated idempotency key', () => {
    const handler = makeHandler();

    const first = handler(baseRequest());
    const second = handler(baseRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }

    expect(first.status).toBe(201);
    expect(first.body.receipt.replayed).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.result.ruleRevisionId).toBe(first.body.result.ruleRevisionId);
    expect(second.body.result.ruleVersion).toBe(first.body.result.ruleVersion);
    expect(first.body.receipt.replayed).toBe(false);
  });

  it('rejects a reused idempotency key with a different payload', () => {
    const handler = makeHandler();

    const first = handler(baseRequest());
    expect(first.ok).toBe(true);

    const conflict = handler(baseRequest({ reason: 'changed reason after the fact' }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) {
      return;
    }
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('rejects an expectedVersion at the BIGINT upper bound with VERSION_OVERFLOW', () => {
    const handler = makeHandler();
    const base = baseRequest();

    const overflow = handler({
      ...base,
      payload: {
        ...base.payload,
        definition: { id: RULE_ID, expectedVersion: '9223372036854775807' },
      },
    });
    expect(overflow.ok).toBe(false);
    if (overflow.ok) {
      return;
    }
    expect(overflow.status).toBe(422);
    expect(overflow.body.code).toBe('VERSION_OVERFLOW');

    const nearMax = handler({
      ...base,
      idempotencyKey: 'idem-create-draft-near-max',
      payload: {
        ...base.payload,
        definition: { id: RULE_ID, expectedVersion: '9223372036854775806' },
      },
    });
    expect(nearMax.ok).toBe(true);
    if (!nearMax.ok) {
      return;
    }
    expect(nearMax.body.result.ruleVersion).toBe('9223372036854775807');
  });

  it('requires at least one unique source evidence revision id', () => {
    const handler = makeHandler();
    const base = baseRequest();

    const emptyEvidence = handler({
      ...base,
      payload: { ...base.payload, sourceEvidenceRevisionIds: [] },
    });
    expect(emptyEvidence.ok).toBe(false);
    if (emptyEvidence.ok) {
      return;
    }
    expect(emptyEvidence.status).toBe(400);
    expect(emptyEvidence.body.code).toBe('VALIDATION_FAILED');

    const duplicateEvidence = handler({
      ...base,
      idempotencyKey: 'idem-create-draft-duplicate-evidence',
      payload: { ...base.payload, sourceEvidenceRevisionIds: [EVIDENCE_ID_1, EVIDENCE_ID_1] },
    });
    expect(duplicateEvidence.ok).toBe(false);
    if (duplicateEvidence.ok) {
      return;
    }
    expect(
      (duplicateEvidence.body.issues ?? []).some((issue) => issue.code === 'UNIQUE'),
    ).toBe(true);
  });
});
