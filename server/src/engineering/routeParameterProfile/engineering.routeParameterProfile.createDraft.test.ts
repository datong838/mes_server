import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  CONTENT_CONTRACT_CODE,
  LINE_CODEC_REGISTRY_REF,
  RouteParameterProfileDraftService,
  RouteParameterProfileDraftStore,
  SCHEMA_VERSION,
  handleCreateDraft,
  validateCreateDraftRequest,
} from './engineering.routeParameterProfile.createDraft.handler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

function docRef(ref: string): { ref: string; digest: string } {
  return { ref, digest: 'a'.repeat(64) };
}

function validRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    businessIntent: docRef('urn:mrpmes:intent:engineering.routeParameterProfile.createDraft:1'),
    source: docRef('urn:mrpmes:source:engineering.routeParameterProfile:1'),
    guard: docRef('urn:mrpmes:guard:engineering.routeParameterProfile:1'),
    nativeRequest: {
      profileCode: 'RPP-001',
      lines: [{ operationCode: 'OP10', parameterCode: 'SPINDLE_SPEED', value: 1200 }],
    },
  };
}

function newService(): RouteParameterProfileDraftService {
  return new RouteParameterProfileDraftService(new RouteParameterProfileDraftStore());
}

describe('engineering.routeParameterProfile.createDraft', () => {
  it('creates a draft for a valid request (happy path)', () => {
    const service = newService();
    const result = service.createDraft(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const response = result.value;
    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.commandCode).toBe(COMMAND_CODE);
    expect(response.effectDecision).toBe('allowed_domain_effect');
    expect(response.diagnostic).toBeNull();
    expect(response.sourceUsed.ref).toBe(
      'urn:mrpmes:source:engineering.routeParameterProfile:1',
    );

    const content = response.draftContent;
    expect(content.draftId).toMatch(UUID_RE);
    expect(content.draftRevisionId).toMatch(UUID_RE);
    expect(content.contentSchemaRevisionId).toMatch(UUID_RE);
    expect(content.contentDigest).toMatch(HEX64_RE);
    expect(content.contentContractCode).toBe(CONTENT_CONTRACT_CODE);
    expect(content.lineCodecRegistry.ref).toBe(LINE_CODEC_REGISTRY_REF);

    expect(response.nativeResponse['status']).toBe('draft_created');
    expect(response.nativeResponse['profileCode']).toBe('RPP-001');
  });

  it('rejects a request without commandCode (invalid params)', () => {
    const request = validRequest();
    delete request['commandCode'];

    const result = newService().createDraft(request);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('MISSING_FIELD');
    expect(result.error.field).toBe('commandCode');
  });

  it('rejects an unsupported schemaVersion and a mismatched commandCode', () => {
    const wrongVersion = validRequest();
    wrongVersion['schemaVersion'] = 'u22-sales-engineering-plan.design.0';
    const versionResult = newService().createDraft(wrongVersion);
    expect(versionResult.ok).toBe(false);
    if (!versionResult.ok) {
      expect(versionResult.error.code).toBe('UNSUPPORTED_SCHEMA_VERSION');
      expect(versionResult.error.field).toBe('schemaVersion');
    }

    const wrongCommand = validRequest();
    wrongCommand['commandCode'] = 'engineering.routeParameterProfile.publish';
    const commandResult = newService().createDraft(wrongCommand);
    expect(commandResult.ok).toBe(false);
    if (!commandResult.ok) {
      expect(commandResult.error.code).toBe('COMMAND_CODE_MISMATCH');
      expect(commandResult.error.field).toBe('commandCode');
    }
  });

  it('rejects malformed document refs, extra properties and non-object bodies', () => {
    const badRef = validRequest();
    badRef['businessIntent'] = { digest: 'b'.repeat(64) };
    const refResult = newService().createDraft(badRef);
    expect(refResult.ok).toBe(false);
    if (!refResult.ok) {
      expect(refResult.error.code).toBe('INVALID_ARGUMENT');
      expect(refResult.error.field).toBe('businessIntent.ref');
    }

    const extra = validRequest();
    extra['idempotencyKey'] = 'client-key-1';
    const extraResult = newService().createDraft(extra);
    expect(extraResult.ok).toBe(false);
    if (!extraResult.ok) {
      expect(extraResult.error.code).toBe('INVALID_ARGUMENT');
      expect(extraResult.error.message).toContain('unexpected property');
    }

    const notAnObject = newService().createDraft('not-a-request' as unknown);
    expect(notAnObject.ok).toBe(false);
    if (!notAnObject.ok) {
      expect(notAnObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', () => {
    const store = new RouteParameterProfileDraftStore();
    const service = new RouteParameterProfileDraftService(store);

    const first = service.createDraft(validRequest());
    const second = service.createDraft(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.value.draftContent.draftId).toBe(first.value.draftContent.draftId);
    expect(second.value.draftContent.draftRevisionId).toBe(
      first.value.draftContent.draftRevisionId,
    );
    expect(second.value.draftContent.contentDigest).toBe(first.value.draftContent.contentDigest);
    expect(second.value).toEqual(first.value);
    expect(store.size).toBe(1);
  });

  it('produces a different draft for a different source document', () => {
    const store = new RouteParameterProfileDraftStore();
    const service = new RouteParameterProfileDraftService(store);

    const first = service.createDraft(validRequest());
    const other = validRequest();
    other['source'] = docRef('urn:mrpmes:source:engineering.routeParameterProfile:2');
    const second = service.createDraft(other);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.value.draftContent.draftId).not.toBe(first.value.draftContent.draftId);
    expect(store.size).toBe(2);
  });

  it('exposes a handler entry point and a validator', () => {
    const validation = validateCreateDraftRequest(validRequest());
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.nativeRequest['profileCode']).toBe('RPP-001');
    }

    const result = handleCreateDraft(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.draftContent.contentContractCode).toBe(CONTENT_CONTRACT_CODE);
    expect(result.value.draftContent.draftId).toMatch(UUID_RE);
  });
});
