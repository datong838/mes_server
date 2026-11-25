import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CONTENT_CONTRACT_CODE,
  CreateDraftHandler,
  LINE_CODEC_REGISTRY_REF_ID,
  SCHEMA_VERSION,
  type CreateDraftResponse,
  type HandlerResult,
} from './engineering.spec.createDraft.handler.js';

const UUID_V5_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    businessIntent: { refId: 'business-intent:so-1001' },
    source: { refId: 'source:sales-order:2002' },
    guard: { refId: 'guard:engineering-policy:3003' },
    nativeRequest: {
      specCode: 'ENG-SPEC-1',
      lines: [{ lineNo: 1, itemCode: 'ITEM-1', qty: 10 }],
    },
    ...overrides,
  };
}

function expectOk(result: HandlerResult): CreateDraftResponse {
  if (!result.ok) {
    throw new Error(`expected success but got ${result.status}/${result.error.code}`);
  }
  expect(result.status).toBe(200);
  return result.body;
}

describe('engineering.spec.createDraft', () => {
  it('正常路径：创建草稿并返回契约要求的响应结构', () => {
    const handler = new CreateDraftHandler();
    const body = expectOk(handler.handle(buildRequest()));

    expect(body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(body.commandCode).toBe(COMMAND_CODE);
    expect(body.effectDecision).toBe('allowed_domain_effect');
    expect(body.diagnostic).toBeNull();
    expect(body.sourceUsed).toEqual({ refId: 'source:sales-order:2002' });

    expect(body.draftContent.contentContractCode).toBe(CONTENT_CONTRACT_CODE);
    expect(body.draftContent.contentDigest).toMatch(SHA256_HEX);
    expect(body.draftContent.draftId).toMatch(UUID_V5_LIKE);
    expect(body.draftContent.draftRevisionId).toMatch(UUID_V5_LIKE);
    expect(body.draftContent.contentSchemaRevisionId).toMatch(UUID_V5_LIKE);
    expect(body.draftContent.lineCodecRegistry.refId).toBe(LINE_CODEC_REGISTRY_REF_ID);

    expect(body.nativeResponse['accepted']).toBe(true);
    expect(body.nativeResponse['draftId']).toBe(body.draftContent.draftId);

    expect(handler.repo.size).toBe(1);

    // 不同 businessIntent 推导出不同 draftId
    const otherHandler = new CreateDraftHandler();
    const otherBody = expectOk(
      otherHandler.handle(buildRequest({ businessIntent: { refId: 'business-intent:so-9999' } })),
    );
    expect(otherBody.draftContent.draftId).not.toBe(body.draftContent.draftId);
  });

  it('参数非法：schemaVersion / 必填 document.ref / 额外字段 / nativeRequest 均报错', () => {
    const handler = new CreateDraftHandler();

    const wrongVersion = handler.handle(buildRequest({ schemaVersion: 'v0' }));
    expect(wrongVersion.ok).toBe(false);
    if (!wrongVersion.ok) {
      expect(wrongVersion.status).toBe(400);
      expect(wrongVersion.error.code).toBe('INVALID_SCHEMA_VERSION');
    }

    const wrongCommand = handler.handle(buildRequest({ commandCode: 'engineering.spec.other' }));
    expect(wrongCommand.ok).toBe(false);
    if (!wrongCommand.ok) {
      expect(wrongCommand.error.code).toBe('INVALID_COMMAND_CODE');
    }

    const missingBusinessIntent = buildRequest();
    delete (missingBusinessIntent as Record<string, unknown>)['businessIntent'];
    const missingResult = handler.handle(missingBusinessIntent);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.status).toBe(400);
      expect(missingResult.error.code).toBe('INVALID_DOCUMENT_REF');
      expect(missingResult.error.details?.['field']).toBe('businessIntent');
    }

    const emptySource = handler.handle(buildRequest({ source: { refId: '   ' } }));
    expect(emptySource.ok).toBe(false);
    if (!emptySource.ok) {
      expect(emptySource.error.code).toBe('INVALID_DOCUMENT_REF');
    }

    const extraField = handler.handle(buildRequest({ unexpected: true }));
    expect(extraField.ok).toBe(false);
    if (!extraField.ok) {
      expect(extraField.error.code).toBe('UNEXPECTED_FIELD');
    }

    const emptyNative = handler.handle(buildRequest({ nativeRequest: {} }));
    expect(emptyNative.ok).toBe(false);
    if (!emptyNative.ok) {
      expect(emptyNative.error.code).toBe('INVALID_NATIVE_REQUEST');
    }

    const notObject = handler.handle('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_REQUEST');
    }

    // 全部为校验失败，未写入任何记录
    expect(handler.repo.size).toBe(0);
  });

  it('重复提交（幂等）：相同请求重复提交返回同一份草稿且只落一条记录', () => {
    const handler = new CreateDraftHandler();
    const request = buildRequest();

    const first = expectOk(handler.handle(request));
    const second = expectOk(handler.handle(request));
    const third = expectOk(handler.handle(buildRequest()));

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(second.draftContent.draftId).toBe(first.draftContent.draftId);
    expect(second.draftContent.draftRevisionId).toBe(first.draftContent.draftRevisionId);
    expect(handler.repo.size).toBe(1);
  });

  it('同幂等键不同载荷：返回 409 IDEMPOTENCY_CONFLICT', () => {
    const handler = new CreateDraftHandler();

    const first = expectOk(handler.handle(buildRequest()));
    expect(handler.repo.size).toBe(1);

    const conflicting = handler.handle(
      buildRequest({
        nativeRequest: { specCode: 'ENG-SPEC-1', lines: [{ lineNo: 1, itemCode: 'ITEM-1', qty: 99 }] },
      }),
    );

    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.status).toBe(409);
      expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect(handler.repo.size).toBe(1);

    // 原记录未被覆盖，仍可幂等回放
    const replay = expectOk(handler.handle(buildRequest()));
    expect(replay).toEqual(first);
  });
});
