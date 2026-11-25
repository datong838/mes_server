import { describe, expect, it } from 'vitest';
import {
  API_ID,
  buildDraftRecord,
  createConsumerSelectionGetHandler,
  createInMemoryConsumerSelectionReadRepo,
  toMicrosecondIso,
  validateDraftRecord,
  validateRequest,
  validateResponse,
  type ConsumerSelectionDraftRecord,
  type ConsumerSelectionReadRepo,
} from './quality.consumerSelection.get.handler.js';

const DRAFT_ID = '3f6f4a0a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const OTHER_DRAFT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

function makeHandler(
  records: readonly ConsumerSelectionDraftRecord[] = [buildDraftRecord({ draftId: DRAFT_ID })],
) {
  return createConsumerSelectionGetHandler({
    repo: createInMemoryConsumerSelectionReadRepo(records),
  });
}

describe('quality.consumerSelection.get handler', () => {
  it('exposes the expected api id', () => {
    expect(API_ID).toBe('quality.consumerSelection.get');
  });

  it('returns the frozen contract response for a prepared draft (happy path)', async () => {
    const record = buildDraftRecord({ draftId: DRAFT_ID });
    const handler = makeHandler([record]);

    const result = await handler({ draftId: DRAFT_ID, includeIntent: true });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.draftType).toBe('quality_consumption_selection');
    expect(result.value.draftId).toBe(DRAFT_ID);
    expect(result.value.draftRevisionId).toBe(record.draftRevisionId);
    expect(result.value.draftVersion).toBe('42');
    expect(result.value.targetRequestVersion).toBe('u21-quality-scope-caller.1');
    expect(result.value.effect).toBe('validation_only_no_business_or_physical_effect');
    expect(result.value.outcome).toBe('passed');
    expect(result.value.intentDigest).toBe(record.intentDigest);
    expect(result.value.proofs).toHaveLength(1);
    expect(result.value.proofs[0]?.consumerClientKey).toBe('mes-client-1');
    expect(validateResponse(result.value).ok).toBe(true);
  });

  it('omits intentDigest when includeIntent is false', async () => {
    const handler = makeHandler();

    const result = await handler({ draftId: DRAFT_ID, includeIntent: false });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(Object.prototype.hasOwnProperty.call(result.value, 'intentDigest')).toBe(false);
    expect(result.value.intentDigest).toBeUndefined();
    expect(validateResponse(result.value).ok).toBe(true);
  });

  it('rejects a request without includeIntent (INVALID_ARGUMENT/400)', async () => {
    const handler = makeHandler();

    const result = await handler({ draftId: DRAFT_ID });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.status).toBe(400);
    const issues = result.error.details?.['issues'] as Array<{ path: string; reason: string }>;
    expect(issues.map((issue) => issue.path)).toContain('$.includeIntent');
  });

  it('rejects a non-uuid draftId', async () => {
    const handler = makeHandler();

    const result = await handler({ draftId: 'not-a-uuid', includeIntent: true });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('INVALID_ARGUMENT');
    const issues = result.error.details?.['issues'] as Array<{ path: string; reason: string }>;
    expect(issues.map((issue) => issue.path)).toContain('$.draftId');
  });

  it('rejects unknown additional properties', async () => {
    const handler = makeHandler();

    const result = await handler({ draftId: DRAFT_ID, includeIntent: true, tenantId: 't-1' });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('INVALID_ARGUMENT');
    const issues = result.error.details?.['issues'] as Array<{ path: string; reason: string }>;
    expect(issues.map((issue) => issue.path)).toContain('$.tenantId');
  });

  it('rejects a non-object body', async () => {
    const handler = makeHandler();

    const result = await handler(null);

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.status).toBe(400);
    expect(validateRequest([]).ok).toBe(false);
  });

  it('returns DRAFT_NOT_FOUND/404 for an unknown draftId', async () => {
    const handler = makeHandler();

    const result = await handler({ draftId: OTHER_DRAFT_ID, includeIntent: true });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('DRAFT_NOT_FOUND');
    expect(result.error.status).toBe(404);
    expect(result.error.details?.['draftId']).toBe(OTHER_DRAFT_ID);
  });

  it('is idempotent on repeated identical submissions', async () => {
    const handler = makeHandler();

    const first = await handler({ draftId: DRAFT_ID, includeIntent: true });
    const second = await handler({ draftId: DRAFT_ID, includeIntent: true });
    const third = await handler({ draftId: DRAFT_ID, includeIntent: false });
    const fourth = await handler({ draftId: DRAFT_ID, includeIntent: false });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(third)).toBe(JSON.stringify(fourth));
    if (!first.ok || !second.ok) return;
    expect(second.value.readAt).toBe(first.value.readAt);
    expect(second.value.draftVersion).toBe(first.value.draftVersion);
  });

  it('detects a corrupt stored record (DRAFT_RECORD_CORRUPT/500)', async () => {
    const corrupt = buildDraftRecord({ draftId: DRAFT_ID, draftVersion: '0' });
    const handler = makeHandler([corrupt]);

    expect(validateDraftRecord(corrupt).length).toBeGreaterThan(0);

    const result = await handler({ draftId: DRAFT_ID, includeIntent: true });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('DRAFT_RECORD_CORRUPT');
    expect(result.error.status).toBe(500);
    const issues = result.error.details?.['issues'] as string[];
    expect(issues.some((issue) => issue.includes('draftVersion'))).toBe(true);
  });

  it('maps a repo failure to INTERNAL_REPO_FAILURE/500', async () => {
    const failingRepo: ConsumerSelectionReadRepo = {
      findById: async () => {
        throw new Error('connection reset');
      },
    };
    const handler = createConsumerSelectionGetHandler({ repo: failingRepo });

    const result = await handler({ draftId: DRAFT_ID, includeIntent: true });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.code).toBe('INTERNAL_REPO_FAILURE');
    expect(result.error.status).toBe(500);
    expect(result.error.details?.['cause']).toBe('connection reset');
  });

  it('formats microsecond timestamps required by the contract', () => {
    const iso = toMicrosecondIso(new Date('2024-05-01T00:00:00.123Z'));
    expect(iso).toBe('2024-05-01T00:00:00.123000Z');
    const record = buildDraftRecord({ draftId: DRAFT_ID, readAt: iso });
    expect(validateDraftRecord(record)).toHaveLength(0);
  });
});
