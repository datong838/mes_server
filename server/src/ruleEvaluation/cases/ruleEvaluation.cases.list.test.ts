import { describe, it, expect, vi } from 'vitest';
import {
  ruleEvaluationCasesListHandler,
  RULE_EVALUATION_CASES_LIST_ERROR,
  type RuleEvaluationCasesRepo,
  type RuleEvaluationCaseItem,
  type CasesListAnchor,
} from './ruleEvaluation.cases.list.handler.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const RULE_SET_ID = '22222222-2222-4222-8222-222222222222';
const BUSINESS_DATE = '2024-06-01';

function makeItem(overrides: Partial<RuleEvaluationCaseItem> = {}): RuleEvaluationCaseItem {
  return {
    caseId: '33333333-3333-4333-8333-333333333333',
    tenantId: TENANT_ID,
    ruleSetId: RULE_SET_ID,
    businessDate: BUSINESS_DATE,
    caseCode: 'CASE-001',
    status: 'PASS',
    evaluatedAt: '2024-06-01T10:00:00.000Z',
    ...overrides,
  };
}

function makeRepo(
  impl?: (anchor: CasesListAnchor) => Promise<{
    items: RuleEvaluationCaseItem[];
    nextCursor: string | null;
    total: number;
  }>,
): RuleEvaluationCasesRepo {
  return {
    listByAnchor: vi.fn(
      impl ??
        (async () => ({
          items: [makeItem()],
          nextCursor: null,
          total: 1,
        })),
    ),
  };
}

const validInput = {
  tenantId: TENANT_ID,
  ruleSetId: RULE_SET_ID,
  businessDate: BUSINESS_DATE,
};

describe('ruleEvaluation.cases.list handler', () => {
  it('正常路径：携带 tenant + 分区锚返回分页结果', async () => {
    const repo = makeRepo();
    const result = await ruleEvaluationCasesListHandler(validInput, repo);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.total).toBe(1);
      expect(result.data.items).toHaveLength(1);
      expect(result.data.items[0]?.tenantId).toBe(TENANT_ID);
      expect(result.data.nextCursor).toBeNull();
    }
    expect(repo.listByAnchor).toHaveBeenCalledTimes(1);
    expect(repo.listByAnchor).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, ruleSetId: RULE_SET_ID, businessDate: BUSINESS_DATE },
      { status: undefined, cursor: undefined, limit: 50 },
    );
  });

  it('参数非法：缺少 tenantId 返回 TENANT_REQUIRED，且不触达 repo', async () => {
    const repo = makeRepo();
    const result = await ruleEvaluationCasesListHandler(
      { ruleSetId: RULE_SET_ID, businessDate: BUSINESS_DATE },
      repo,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe(RULE_EVALUATION_CASES_LIST_ERROR.TENANT_REQUIRED);
    }
    expect(repo.listByAnchor).not.toHaveBeenCalled();
  });

  it('参数非法：缺少分区锚 businessDate 返回 ANCHOR_REQUIRED', async () => {
    const repo = makeRepo();
    const result = await ruleEvaluationCasesListHandler(
      { tenantId: TENANT_ID, ruleSetId: RULE_SET_ID },
      repo,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe(RULE_EVALUATION_CASES_LIST_ERROR.ANCHOR_REQUIRED);
    }
    expect(repo.listByAnchor).not.toHaveBeenCalled();
  });

  it('参数非法：limit 越界返回 INVALID_INPUT', async () => {
    const repo = makeRepo();
    const result = await ruleEvaluationCasesListHandler(
      { ...validInput, limit: 0 },
      repo,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe(RULE_EVALUATION_CASES_LIST_ERROR.INVALID_INPUT);
    }
    expect(repo.listByAnchor).not.toHaveBeenCalled();
  });

  it('重复提交（幂等）：相同锚点与游标多次调用返回一致结果', async () => {
    const repo = makeRepo();
    const input = { ...validInput, status: 'FAIL' as const, cursor: 'c1', limit: 10 };

    const first = await ruleEvaluationCasesListHandler(input, repo);
    const second = await ruleEvaluationCasesListHandler(input, repo);

    expect(first).toEqual(second);
    expect(repo.listByAnchor).toHaveBeenCalledTimes(2);
    const calls = (repo.listByAnchor as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]).toEqual(calls[1]);
  });

  it('repo 失败：返回 REPO_FAILURE 错误码', async () => {
    const repo = makeRepo(async () => {
      throw new Error('db down');
    });
    const result = await ruleEvaluationCasesListHandler(validInput, repo);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe(RULE_EVALUATION_CASES_LIST_ERROR.REPO_FAILURE);
      expect(result.message).toBe('db down');
    }
  });
});
