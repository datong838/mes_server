import { describe, expect, it } from 'vitest';
import {
  createCompileDraftHandler,
  createInMemoryRepo,
  type CompileDraftResponse,
  type HandlerResult,
} from './formula.compileDraft.handler.js';

function expectSuccess(result: HandlerResult): CompileDraftResponse {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected success, got ${result.code}: ${result.message}`);
  }
  return result.data;
}

describe('formula.compileDraft handler', () => {
  it('正常路径：编译合法表达式并返回 AST 与规范化文本', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle({
      expression: 'price * quantity + 10',
      variables: [
        { name: 'price', type: 'number' },
        { name: 'quantity', type: 'number' },
      ],
    });
    const data = expectSuccess(result);
    expect(data.compiled).toBe(true);
    expect(data.errors).toEqual([]);
    expect(data.ast).not.toBeNull();
    expect(data.normalized).toBe('((price * quantity) + 10)');
    expect(data.referencedVariables).toEqual(['price', 'quantity']);
    expect(typeof data.draftId).toBe('string');
    expect(data.draftId.length).toBeGreaterThan(0);
  });

  it('正常路径：函数调用与字符串字面量可编译', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle({
      expression: 'max(a, 2) == 3 && label != "x"',
      variables: [
        { name: 'a', type: 'number' },
        { name: 'label', type: 'string' },
      ],
    });
    const data = expectSuccess(result);
    expect(data.compiled).toBe(true);
    expect(data.normalized).toBe('((max(a, 2) == 3) && (label != "x"))');
  });

  it('参数非法：非对象请求体返回 INVALID_ARGUMENT', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle(null);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：空表达式返回 EMPTY_EXPRESSION', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle({ expression: '   ' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.code).toBe('EMPTY_EXPRESSION');
  });

  it('参数非法：变量类型非法返回 INVALID_ARGUMENT', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle({
      expression: 'a + 1',
      variables: [{ name: 'a', type: 'object' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：重复变量声明返回 DUPLICATE_VARIABLE', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle({
      expression: 'a + 1',
      variables: [
        { name: 'a', type: 'number' },
        { name: 'a', type: 'number' },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.code).toBe('DUPLICATE_VARIABLE');
  });

  it('语义错误：未声明变量进入 errors 且 compiled=false', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle({ expression: 'unknownVar + 1' });
    const data = expectSuccess(result);
    expect(data.compiled).toBe(false);
    expect(data.errors.some((e) => e.code === 'UNKNOWN_VARIABLE')).toBe(true);
  });

  it('语法错误：括号不匹配返回 PARSE_ERROR 且 ast 为 null', () => {
    const handler = createCompileDraftHandler();
    const result = handler.handle({ expression: '(1 + 2' });
    const data = expectSuccess(result);
    expect(data.compiled).toBe(false);
    expect(data.ast).toBeNull();
    expect(data.errors[0]?.code).toBe('PARSE_ERROR');
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回首次结果且 draftId 不变', () => {
    const repo = createInMemoryRepo();
    let counter = 0;
    const handler = createCompileDraftHandler({
      repo,
      newId: () => {
        counter += 1;
        return `draft-${counter}`;
      },
      now: () => new Date('2024-01-01T00:00:00.000Z'),
    });

    const first = expectSuccess(
      handler.handle({
        expression: 'a + 1',
        variables: [{ name: 'a', type: 'number' }],
        idempotencyKey: 'idem-1',
      }),
    );
    const second = expectSuccess(
      handler.handle({
        expression: 'a + 1',
        variables: [{ name: 'a', type: 'number' }],
        idempotencyKey: 'idem-1',
      }),
    );

    expect(second.draftId).toBe(first.draftId);
    expect(second.compiledAt).toBe(first.compiledAt);
    expect(second.normalized).toBe(first.normalized);
    expect(counter).toBe(1);
  });
});
