import { describe, it, expect, vi } from 'vitest';
import {
  createGetProgramHandler,
  ERROR_CODES,
  type ProgramRepo,
  type ProgramRecord,
  type ProgramVersion,
} from './formula.program.get.handler.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const PROGRAM_ID = '22222222-2222-4222-8222-222222222222';
const AS_OF_DATE = '2024-06-01';

function makeRecord(): ProgramRecord {
  return {
    tenantId: TENANT_ID,
    programId: PROGRAM_ID,
    name: 'demo-program',
    status: 'active',
    expression: 'a + b',
    version: 3,
    updatedAt: '2024-06-01T00:00:00.000Z',
  };
}

function makeVersions(): ProgramVersion[] {
  return [
    { version: 1, expression: 'a', createdAt: '2024-01-01T00:00:00.000Z' },
    { version: 2, expression: 'a + b', createdAt: '2024-03-01T00:00:00.000Z' },
  ];
}

function makeRepo(overrides: Partial<ProgramRepo> = {}): ProgramRepo {
  return {
    findProgramByKey: vi.fn(async () => makeRecord()),
    listVersions: vi.fn(async () => makeVersions()),
    ...overrides,
  };
}

describe('formula.program.get handler', () => {
  it('正常路径：带 tenant + programId + asOfDate 返回程序详情', async () => {
    const repo = makeRepo();
    const handler = createGetProgramHandler(repo);

    const result = await handler({
      tenantId: TENANT_ID,
      programId: PROGRAM_ID,
      asOfDate: AS_OF_DATE,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.programId).toBe(PROGRAM_ID);
      expect(result.data.tenantId).toBe(TENANT_ID);
    }
    expect(repo.findProgramByKey).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      programId: PROGRAM_ID,
      asOfDate: AS_OF_DATE,
    });
  });

  it('正常路径：includeVersions=true 时附带版本列表', async () => {
    const repo = makeRepo();
    const handler = createGetProgramHandler(repo);

    const result = await handler({
      tenantId: TENANT_ID,
      programId: PROGRAM_ID,
      asOfDate: AS_OF_DATE,
      includeVersions: true,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.versions).toHaveLength(2);
    }
    expect(repo.listVersions).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      programId: PROGRAM_ID,
      asOfDate: AS_OF_DATE,
    });
  });

  it('参数非法：缺少 tenantId 返回 INVALID_ARGUMENT 且不触达 repo', async () => {
    const repo = makeRepo();
    const handler = createGetProgramHandler(repo);

    const result = await handler({ programId: PROGRAM_ID, asOfDate: AS_OF_DATE });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ERROR_CODES.INVALID_ARGUMENT);
    }
    expect(repo.findProgramByKey).not.toHaveBeenCalled();
  });

  it('参数非法：asOfDate 格式错误返回 INVALID_ARGUMENT', async () => {
    const repo = makeRepo();
    const handler = createGetProgramHandler(repo);

    const result = await handler({
      tenantId: TENANT_ID,
      programId: PROGRAM_ID,
      asOfDate: '2024/06/01',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ERROR_CODES.INVALID_ARGUMENT);
    }
  });

  it('重复提交（幂等）：相同入参多次调用返回一致结果', async () => {
    const repo = makeRepo();
    const handler = createGetProgramHandler(repo);
    const input = { tenantId: TENANT_ID, programId: PROGRAM_ID, asOfDate: AS_OF_DATE };

    const first = await handler(input);
    const second = await handler(input);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    expect(repo.findProgramByKey).toHaveBeenCalledTimes(2);
  });

  it('未命中：repo 返回 null 时返回 NOT_FOUND', async () => {
    const repo = makeRepo({ findProgramByKey: vi.fn(async () => null) });
    const handler = createGetProgramHandler(repo);

    const result = await handler({
      tenantId: TENANT_ID,
      programId: PROGRAM_ID,
      asOfDate: AS_OF_DATE,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ERROR_CODES.NOT_FOUND);
    }
  });
});
