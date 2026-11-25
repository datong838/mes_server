import { describe, expect, it } from 'vitest';

import {
  CREATE_DRAFT_SCHEMA_VERSION,
  canonicalJsonStringify,
  createCreateDraftHandler,
  createInMemoryDraftRepo,
  parseCreateDraftRequest,
  type CreateDraftRequest,
  type DraftRepo,
  type HandlerError,
  type HandlerResult,
  type ValidationIssue,
} from './access.role.createDraft.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DATE_TIME_SUFFIX_PATTERN = /(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

const FIXED_NOW = (): Date => new Date('2025-03-04T08:00:00.000Z');

function sequentialIdFactory(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString().padStart(12, '0')}`;
  };
}

function buildRequest(overrides: Partial<CreateDraftRequest> = {}): Record<string, unknown> {
  const base: CreateDraftRequest = {
    schemaVersion: CREATE_DRAFT_SCHEMA_VERSION,
    idempotencyKey: 'idem-access-role-create-0001',
    businessDate: '2025-03-04',
    reason: '新增质检员角色草稿，等待权限评审',
    sourceContext: {
      documentId: 'DOC-2025-0042',
      documentType: 'authority.change-request',
    },
    body: {
      code: 'QA_INSPECTOR',
      name: '质检员',
      permissions: ['qc.read', 'qc.submit'],
    },
  };
  return { ...base, ...overrides };
}

function withoutKey(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [currentKey, value] of Object.entries(source)) {
    if (currentKey !== key) {
      copy[currentKey] = value;
    }
  }
  return copy;
}

function expectOk(result: HandlerResult): Extract<HandlerResult, { ok: true }> {
  if (!result.ok) {
    throw new Error(`期望成功，实际失败：${result.error.code} ${result.error.message}`);
  }
  return result;
}

function expectErr(result: HandlerResult): HandlerError {
  if (result.ok) {
    throw new Error('期望返回错误，实际处理成功');
  }
  return result.error;
}

function issuesOf(error: HandlerError): ValidationIssue[] {
  const details = error.details;
  if (details === undefined) {
    return [];
  }
  const rawIssues: unknown = details['issues'];
  if (!Array.isArray(rawIssues)) {
    return [];
  }
  const collected: ValidationIssue[] = [];
  for (const item of rawIssues as unknown[]) {
    if (typeof item === 'object' && item !== null) {
      const record = item as Record<string, unknown>;
      const path = record['path'];
      const message = record['message'];
      if (typeof path === 'string' && typeof message === 'string') {
        collected.push({ path, message });
      }
    }
  }
  return collected;
}

function newHandler(): { handler: (raw: unknown) => HandlerResult; repo: DraftRepo } {
  const repo = createInMemoryDraftRepo();
  const handler = createCreateDraftHandler({
    repo,
    now: FIXED_NOW,
    newId: sequentialIdFactory(),
  });
  return { handler, repo };
}

describe('access.role.createDraft', () => {
  it('正常路径：创建角色草稿并返回符合契约的响应', () => {
    const { handler, repo } = newHandler();

    const ok = expectOk(handler(buildRequest()));
    expect(ok.replayed).toBe(false);

    const { response } = ok;
    expect(Object.keys(response).sort()).toEqual(['completedAt', 'receiptId', 'result', 'schemaVersion']);
    expect(response.schemaVersion).toBe(CREATE_DRAFT_SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.completedAt).toBe('2025-03-04T08:00:00.000Z');
    expect(response.completedAt).toMatch(DATE_TIME_SUFFIX_PATTERN);

    expect(Object.keys(response.result).sort()).toEqual([
      'authorityEffect',
      'contentDigest',
      'draftId',
      'draftRevisionId',
      'draftVersion',
    ]);
    expect(response.result.draftId).toMatch(UUID_PATTERN);
    expect(response.result.draftRevisionId).toMatch(UUID_PATTERN);
    expect(response.result.draftVersion).toBe('1');
    expect(response.result.contentDigest).toMatch(DIGEST_PATTERN);
    expect(response.result.authorityEffect).toBe('none');

    expect(repo.size()).toBe(1);
  });

  it('参数非法：缺必填字段 / 日期非法 / 未定义字段 / 非对象请求均被拒绝', () => {
    const { handler, repo } = newHandler();

    const missingReason = expectErr(handler(withoutKey(buildRequest(), 'reason')));
    expect(missingReason.code).toBe('INVALID_REQUEST');
    expect(issuesOf(missingReason).some((issue) => issue.path === '$.reason')).toBe(true);

    const badDate = expectErr(handler(buildRequest({ businessDate: '2025-02-30' })));
    expect(badDate.code).toBe('INVALID_REQUEST');
    expect(issuesOf(badDate).some((issue) => issue.path === '$.businessDate')).toBe(true);

    const emptyBody = expectErr(handler(buildRequest({ body: {} })));
    expect(emptyBody.code).toBe('INVALID_REQUEST');
    expect(issuesOf(emptyBody).some((issue) => issue.path === '$.body')).toBe(true);

    const extraField = expectErr(handler({ ...buildRequest(), extraField: 'nope' }));
    expect(extraField.code).toBe('INVALID_REQUEST');
    expect(issuesOf(extraField).some((issue) => issue.path === '$.extraField')).toBe(true);

    expect(expectErr(handler(null)).code).toBe('INVALID_REQUEST');
    expect(parseCreateDraftRequest(undefined).ok).toBe(false);

    // 非法请求不落库、不占用幂等键
    expect(repo.size()).toBe(0);
  });

  it('重复提交：相同 idempotencyKey 且内容一致时返回同一份结果（幂等重放）', () => {
    const { handler, repo } = newHandler();

    const first = expectOk(handler(buildRequest()));
    const second = expectOk(handler(buildRequest()));

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.response).toEqual(first.response);
    expect(second.response).not.toBe(first.response);
    expect(second.response.result.draftId).toBe(first.response.result.draftId);
    expect(second.response.receiptId).toBe(first.response.receiptId);
    expect(repo.size()).toBe(1);
  });

  it('重复提交：相同 idempotencyKey 但内容不同返回 IDEMPOTENCY_CONFLICT', () => {
    const { handler, repo } = newHandler();

    expectOk(handler(buildRequest()));

    const conflict = expectErr(
      handler(
        buildRequest({
          body: { code: 'QA_INSPECTOR', name: '质检员（变更后）' },
        }),
      ),
    );
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.details?.['idempotencyKey']).toBe('idem-access-role-create-0001');
    expect(repo.size()).toBe(1);
  });

  it('内容摘要：与对象键顺序无关，且随内容变化而变化', () => {
    const handlerA = createCreateDraftHandler({
      repo: createInMemoryDraftRepo(),
      now: FIXED_NOW,
      newId: sequentialIdFactory(),
    });
    const handlerB = createCreateDraftHandler({
      repo: createInMemoryDraftRepo(),
      now: FIXED_NOW,
      newId: sequentialIdFactory(),
    });
    const handlerC = createCreateDraftHandler({
      repo: createInMemoryDraftRepo(),
      now: FIXED_NOW,
      newId: sequentialIdFactory(),
    });

    const a = expectOk(handlerA(buildRequest({ body: { code: 'QA_INSPECTOR', name: '质检员' } })));
    const b = expectOk(handlerB(buildRequest({ body: { name: '质检员', code: 'QA_INSPECTOR' } })));
    const c = expectOk(handlerC(buildRequest({ body: { code: 'QA_INSPECTOR', name: '质检主管' } })));

    expect(a.response.result.contentDigest).toBe(b.response.result.contentDigest);
    expect(c.response.result.contentDigest).not.toBe(a.response.result.contentDigest);
    expect(canonicalJsonStringify({ b: 1, a: [true, { d: 2, c: 3 }] })).toBe(
      '{"a":[true,{"c":3,"d":2}],"b":1}',
    );
  });
});
