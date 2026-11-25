import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  CONTENT_CONTRACT_CODE,
  SCHEMA_VERSION,
  type CommandError,
  type CommandErrorCode,
  InMemoryDraftRepository,
  createCreateDraftHandler,
  isCommandError,
  type JsonObject,
} from './engineering.route.createDraft.handler.js';

const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function baseRequest(): JsonObject {
  return {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    businessIntent: { refType: 'business-intent', refId: 'bi-route-0001', revision: 'r1' },
    source: { refType: 'source', refId: 'src-route-0001' },
    guard: { refType: 'guard', refId: 'guard-tenant-0001' },
    nativeRequest: { routeCode: 'RT-0001', operationCode: 'OP-10', lineCodec: 'utf-8' },
  };
}

async function expectCommandError(
  promise: Promise<unknown>,
  code: CommandErrorCode,
): Promise<CommandError> {
  try {
    await promise;
  } catch (error) {
    expect(isCommandError(error)).toBe(true);
    const commandError = error as CommandError;
    expect(commandError.code).toBe(code);
    return commandError;
  }
  throw new Error(`expected CommandError with code ${code} but the promise resolved`);
}

describe('engineering.route.createDraft handler', () => {
  it('creates a draft for a valid request', async () => {
    const repository = new InMemoryDraftRepository();
    const handler = createCreateDraftHandler({ repository });

    const response = await handler(baseRequest());

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.commandCode).toBe(COMMAND_CODE);
    expect(response.effectDecision).toBe('allowed_domain_effect');
    expect(response.diagnostic).toBeNull();
    expect(response.sourceUsed).toEqual(baseRequest().source);
    expect(response.nativeResponse).toBeTypeOf('object');
    expect(response.draftContent.contentContractCode).toBe(CONTENT_CONTRACT_CODE);
    expect(response.draftContent.draftId).toMatch(UUID_V5);
    expect(response.draftContent.draftRevisionId).toMatch(UUID_V5);
    expect(response.draftContent.contentSchemaRevisionId).toMatch(UUID_V5);
    expect(response.draftContent.contentDigest).toMatch(SHA256_HEX);
    expect(response.draftContent.lineCodecRegistry).toBeTypeOf('object');
    expect(repository.size).toBe(1);
  });

  it('rejects invalid requests with stable error codes', async () => {
    const handler = createCreateDraftHandler({ repository: new InMemoryDraftRepository() });

    await expectCommandError(handler(null), 'INVALID_REQUEST');
    await expectCommandError(handler('not-an-object'), 'INVALID_REQUEST');
    await expectCommandError(
      handler({ ...baseRequest(), schemaVersion: 'u22-unknown' }),
      'INVALID_SCHEMA_VERSION',
    );
    await expectCommandError(
      handler({ ...baseRequest(), commandCode: 'engineering.route.deleteDraft' }),
      'INVALID_COMMAND_CODE',
    );
    await expectCommandError(handler({ ...baseRequest(), extraField: true }), 'UNKNOWN_FIELD');
    await expectCommandError(
      handler({ ...baseRequest(), businessIntent: 'bi-as-plain-string' }),
      'INVALID_DOCUMENT_REF',
    );
    await expectCommandError(
      handler({ ...baseRequest(), nativeRequest: { } }),
      'INVALID_NATIVE_REQUEST',
    );

    const withoutGuard: JsonObject = {
      schemaVersion: SCHEMA_VERSION,
      commandCode: COMMAND_CODE,
      businessIntent: { refType: 'business-intent', refId: 'bi-route-0002' },
      source: { refType: 'source', refId: 'src-route-0002' },
      nativeRequest: { routeCode: 'RT-0002' },
    };
    await expectCommandError(handler(withoutGuard), 'MISSING_FIELD');
  });

  it('replays duplicate submissions idempotently', async () => {
    const repository = new InMemoryDraftRepository();
    const handler = createCreateDraftHandler({ repository });

    const first = await handler(baseRequest());
    const second = await handler(baseRequest());

    expect(second).toEqual(first);
    expect(second.draftContent.draftId).toBe(first.draftContent.draftId);
    expect(second.draftContent.contentDigest).toBe(first.draftContent.contentDigest);
    expect(repository.size).toBe(1);
  });

  it('rejects a conflicting payload for the same idempotency key', async () => {
    const repository = new InMemoryDraftRepository();
    const handler = createCreateDraftHandler({ repository });

    await handler(baseRequest());

    const conflicting = {
      ...baseRequest(),
      nativeRequest: { routeCode: 'RT-9999', operationCode: 'OP-99', lineCodec: 'utf-16' },
    };

    const error = await expectCommandError(handler(conflicting), 'IDEMPOTENCY_CONFLICT');
    expect(error.details.idempotencyKey).toBeTypeOf('string');
    expect(repository.size).toBe(1);
  });

  it('produces identical identifiers across independent repositories', async () => {
    const firstHandler = createCreateDraftHandler({ repository: new InMemoryDraftRepository() });
    const secondHandler = createCreateDraftHandler({ repository: new InMemoryDraftRepository() });

    const first = await firstHandler(baseRequest());
    const second = await secondHandler(baseRequest());

    expect(second.draftContent).toEqual(first.draftContent);
    expect(second.nativeResponse).toEqual(first.nativeResponse);
  });

  it('keeps distinct drafts for distinct business intents', async () => {
    const repository = new InMemoryDraftRepository();
    const handler = createCreateDraftHandler({ repository });

    const first = await handler(baseRequest());
    const second = await handler({
      ...baseRequest(),
      businessIntent: { refType: 'business-intent', refId: 'bi-route-0003', revision: 'r1' },
    });

    expect(second.draftContent.draftId).not.toBe(first.draftContent.draftId);
    expect(repository.size).toBe(2);
  });
});
