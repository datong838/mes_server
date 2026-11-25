import { beforeEach, describe, expect, it } from 'vitest';
import {
  ORDER_CREATE_DRAFT_COMMAND_CODE,
  ORDER_CREATE_DRAFT_CONTENT_CONTRACT_CODE,
  ORDER_CREATE_DRAFT_SCHEMA_VERSION,
  OrderCreateDraftRepo,
  createOrderCreateDraftHandler,
  handleOrderCreateDraft,
  resetOrderCreateDraftStore,
  type OrderCreateDraftOutcome,
  type OrderCreateDraftResponse,
} from './order.createDraft.handler.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: ORDER_CREATE_DRAFT_SCHEMA_VERSION,
    commandCode: ORDER_CREATE_DRAFT_COMMAND_CODE,
    businessIntent: {
      refId: 'urn:mrpmes:chain436:business-intent:order.createDraft:1',
      refType: 'businessIntent',
    },
    source: { refId: 'urn:mrpmes:chain436:source:sales-order:SO-1', refType: 'source' },
    guard: { refId: 'urn:mrpmes:chain436:guard:order.createDraft:1', refType: 'guard' },
    nativeRequest: { lineCodecCode: 'order-line-v1', requestedLineCount: 2 },
    ...overrides,
  };
}

function unwrap(
  result: Awaited<ReturnType<typeof handleOrderCreateDraft>>,
): OrderCreateDraftOutcome {
  if (!result.ok) {
    throw new Error(`expected success but received ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

describe('order.createDraft', () => {
  beforeEach(() => {
    resetOrderCreateDraftStore();
  });

  it('creates a draft that satisfies the frozen response contract', async () => {
    const repo = new OrderCreateDraftRepo();
    const request = buildRequest();
    const outcome = unwrap(await handleOrderCreateDraft(request, { repo }));
    const response: OrderCreateDraftResponse = outcome.response;

    expect(outcome.replayed).toBe(false);
    expect(repo.size()).toBe(1);

    expect(Object.keys(response).sort()).toEqual([
      'commandCode',
      'diagnostic',
      'draftContent',
      'effectDecision',
      'nativeResponse',
      'schemaVersion',
      'sourceUsed',
    ]);
    expect(response.schemaVersion).toBe(ORDER_CREATE_DRAFT_SCHEMA_VERSION);
    expect(response.commandCode).toBe(ORDER_CREATE_DRAFT_COMMAND_CODE);
    expect(response.effectDecision).toBe('allowed_domain_effect');
    expect(response.diagnostic).toBeNull();
    expect(response.sourceUsed).toEqual(request.source);

    const draftContent = response.draftContent;
    expect(Object.keys(draftContent).sort()).toEqual([
      'contentContractCode',
      'contentDigest',
      'contentSchemaRevisionId',
      'draftId',
      'draftRevisionId',
      'lineCodecRegistry',
    ]);
    expect(draftContent.contentContractCode).toBe(ORDER_CREATE_DRAFT_CONTENT_CONTRACT_CODE);
    expect(draftContent.contentDigest).toMatch(SHA256_HEX);
    expect(draftContent.draftId).toMatch(UUID_V4);
    expect(draftContent.draftRevisionId).toMatch(UUID_V4);
    expect(draftContent.contentSchemaRevisionId).toMatch(UUID_V4);
    expect(
      new Set([
        draftContent.draftId,
        draftContent.draftRevisionId,
        draftContent.contentSchemaRevisionId,
      ]).size,
    ).toBe(3);
  });

  it('derives deterministic draft identifiers from the request payload', async () => {
    const first = unwrap(await handleOrderCreateDraft(buildRequest(), { repo: new OrderCreateDraftRepo() }));
    const second = unwrap(await handleOrderCreateDraft(buildRequest(), { repo: new OrderCreateDraftRepo() }));

    expect(second.replayed).toBe(false);
    expect(second.response.draftContent).toEqual(first.response.draftContent);

    const changed = unwrap(
      await handleOrderCreateDraft(
        buildRequest({ nativeRequest: { lineCodecCode: 'order-line-v1', requestedLineCount: 3 } }),
        { repo: new OrderCreateDraftRepo() },
      ),
    );
    expect(changed.response.draftContent.contentDigest).not.toBe(
      first.response.draftContent.contentDigest,
    );
    expect(changed.response.draftContent.draftId).not.toBe(first.response.draftContent.draftId);
  });

  it('rejects requests that miss required members', async () => {
    const request: Record<string, unknown> = {
      schemaVersion: ORDER_CREATE_DRAFT_SCHEMA_VERSION,
      commandCode: ORDER_CREATE_DRAFT_COMMAND_CODE,
      businessIntent: { refId: 'urn:mrpmes:chain436:business-intent:1' },
      source: { refId: 'urn:mrpmes:chain436:source:SO-1' },
      guard: { refId: 'urn:mrpmes:chain436:guard:1' },
    };
    const repo = new OrderCreateDraftRepo();
    const result = await handleOrderCreateDraft(request, { repo });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('ORDER_CREATE_DRAFT_INVALID_REQUEST');
    expect(result.error.path).toBe('$.nativeRequest');
    expect(repo.size()).toBe(0);
  });

  it('rejects unknown members, invalid const values and non-object bodies', async () => {
    const repo = new OrderCreateDraftRepo();

    const extra = await handleOrderCreateDraft({ ...buildRequest(), unexpected: true }, { repo });
    expect(extra.ok).toBe(false);
    if (extra.ok) {
      throw new Error('expected failure');
    }
    expect(extra.error.code).toBe('ORDER_CREATE_DRAFT_INVALID_REQUEST');
    expect(extra.error.path).toBe('$.unexpected');

    const badCommand = await handleOrderCreateDraft(
      buildRequest({ commandCode: 'order.otherCommand' }),
      { repo },
    );
    expect(badCommand.ok).toBe(false);
    if (badCommand.ok) {
      throw new Error('expected failure');
    }
    expect(badCommand.error.path).toBe('$.commandCode');
    expect(badCommand.error.message).toContain(ORDER_CREATE_DRAFT_COMMAND_CODE);

    const nullBody = await handleOrderCreateDraft(null, { repo });
    expect(nullBody.ok).toBe(false);
    if (nullBody.ok) {
      throw new Error('expected failure');
    }
    expect(nullBody.error.path).toBe('$');

    const emptyRef = await handleOrderCreateDraft(buildRequest({ guard: {} }), { repo });
    expect(emptyRef.ok).toBe(false);
    if (emptyRef.ok) {
      throw new Error('expected failure');
    }
    expect(emptyRef.error.path).toBe('$.guard');

    expect(repo.size()).toBe(0);
  });

  it('rejects blank idempotency keys inside nativeRequest', async () => {
    const result = await handleOrderCreateDraft(
      buildRequest({ nativeRequest: { idempotencyKey: '   ' } }),
      { repo: new OrderCreateDraftRepo() },
    );

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('ORDER_CREATE_DRAFT_INVALID_REQUEST');
    expect(result.error.path).toBe('$.nativeRequest.idempotencyKey');
  });

  it('replays a duplicate submission instead of creating a second draft', async () => {
    const repo = new OrderCreateDraftRepo();
    const request = buildRequest();

    const first = unwrap(await handleOrderCreateDraft(request, { repo }));
    const second = unwrap(await handleOrderCreateDraft(request, { repo }));

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.payloadDigest).toBe(first.payloadDigest);
    expect(second.response).toBe(first.response);
    expect(second.response.draftContent).toEqual(first.response.draftContent);
    expect(repo.size()).toBe(1);
  });

  it('conflicts when an idempotency key is reused with a different payload', async () => {
    const repo = new OrderCreateDraftRepo();

    const first = await handleOrderCreateDraft(
      buildRequest({ nativeRequest: { idempotencyKey: 'client-key-42', requestedLineCount: 1 } }),
      { repo },
    );
    expect(first.ok).toBe(true);

    const conflicting = await handleOrderCreateDraft(
      buildRequest({ nativeRequest: { idempotencyKey: 'client-key-42', requestedLineCount: 2 } }),
      { repo },
    );
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) {
      throw new Error('expected failure');
    }
    expect(conflicting.error.code).toBe('ORDER_CREATE_DRAFT_IDEMPOTENCY_CONFLICT');
    expect(conflicting.error.path).toBe('$.nativeRequest');
    expect(repo.size()).toBe(1);
  });

  it('exposes a handler factory bound to the shared store', async () => {
    const handler = createOrderCreateDraftHandler();
    const request = buildRequest();

    const first = unwrap(await handler(request));
    const second = unwrap(await handler(request));

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.response.draftContent.contentDigest).toBe(
      first.response.draftContent.contentDigest,
    );
  });
});
