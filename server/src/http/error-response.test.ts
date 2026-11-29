/**
 * error-response.test.ts —— 抛出的异常如何变成 HTTP 响应体。
 *
 * 背景（步 6）：协议层新增了 `PgRepoError`（带 code/details）。若 catch 只取
 * code/message，details 会被丢掉，前端拿到一句 "version conflict" 却不知道
 * expected/actual —— 这正是 M2 那类「错误码丢失」的翻版。
 */
import { describe, expect, it } from 'vitest';
import { errorResponseOf } from './server.js';
import { PgRepoError, repoErrors } from '../db/pg-repo.contract.js';

describe('errorResponseOf', () => {
  it('保留 PgRepoError 的 code 与 details', () => {
    const body = errorResponseOf(repoErrors.versionConflict('pieceControl', 'P-1', 3, 4), 'demo.api');
    expect(body['code']).toBe('VERSION_CONFLICT');
    expect(body['apiId']).toBe('demo.api');
    expect(body['details']).toMatchObject({ id: 'P-1', expected: 3, actual: 4 });
  });

  it('保留 issues 与 field（校验类错误常用）', () => {
    const err = Object.assign(new Error('bad input'), {
      code: 'INVALID_ARGUMENT',
      issues: [{ path: '$.payload.qty', message: 'must be positive' }],
      field: 'qty',
    });
    const body = errorResponseOf(err, 'demo.api');
    expect(body['issues']).toHaveLength(1);
    expect(body['field']).toBe('qty');
  });

  it('普通 Error 无 code 时回落 INTERNAL_ERROR，不吞 message', () => {
    const body = errorResponseOf(new Error('boom'), 'demo.api');
    expect(body['code']).toBe('INTERNAL_ERROR');
    expect(body['message']).toBe('boom');
  });

  it('非 Error 值（字符串/null/undefined）也能压平', () => {
    expect(errorResponseOf('oops', 'x')['message']).toBe('unhandled error');
    expect(errorResponseOf(null, 'x')['code']).toBe('INTERNAL_ERROR');
    expect(errorResponseOf(undefined, 'x')['apiId']).toBe('x');
  });

  it('PgRepoError 是 Error 子类且 name 可辨识', () => {
    const err = new PgRepoError('X', 'msg');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('PgRepoError');
  });
});
