import { describe, expect, it } from 'vitest';
import {
  createSubmitMeasureHandler,
  createSubmitMeasureService,
  validateSubmitMeasureRequest,
  type MeasureDefinition,
  type MeasureRecord,
  type QualityCaseRecord,
  type QualityCaseRepo,
} from './qualityCase.submitMeasure.handler.js';

interface FakeRepoOptions {
  cases?: QualityCaseRecord[];
  definitions?: MeasureDefinition[];
}

function createFakeRepo(options: FakeRepoOptions = {}): QualityCaseRepo & {
  measures: MeasureRecord[];
} {
  const cases = options.cases ?? [{ caseId: 'case-1', status: 'OPEN' }];
  const definitions = options.definitions ?? [
    { measureCode: 'TEMP_C', unit: 'C', minValue: -50, maxValue: 200 },
  ];
  const measures: MeasureRecord[] = [];

  return {
    measures,
    async findCase(caseId: string) {
      return cases.find((c) => c.caseId === caseId) ?? null;
    },
    async findMeasureDefinition(measureCode: string) {
      return definitions.find((d) => d.measureCode === measureCode) ?? null;
    },
    async findMeasureByIdempotencyKey(key: string) {
      return measures.find((m) => m.idempotencyKey === key) ?? null;
    },
    async insertMeasure(record: MeasureRecord) {
      measures.push(record);
      return record;
    },
  };
}

const fixedClock = { now: () => new Date('2024-01-01T00:00:00.000Z') };

function makeIdGen() {
  let n = 0;
  return { next: () => `measure-${++n}` };
}

const validBody = {
  caseId: 'case-1',
  measureCode: 'TEMP_C',
  measureValue: 36.5,
  operatorId: 'user-1',
  idempotencyKey: 'idem-1',
};

describe('qualityCase.submitMeasure', () => {
  it('正常路径：提交测量值成功并返回记录', async () => {
    const repo = createFakeRepo();
    const service = createSubmitMeasureService({ repo, clock: fixedClock, idGen: makeIdGen() });

    const result = await service.submit(validBody);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.measureId).toBe('measure-1');
      expect(result.value.caseId).toBe('case-1');
      expect(result.value.measureCode).toBe('TEMP_C');
      expect(result.value.measureValue).toBe(36.5);
      expect(result.value.unit).toBe('C');
      expect(result.value.status).toBe('SUBMITTED');
      expect(result.value.submittedAt).toBe('2024-01-01T00:00:00.000Z');
    }
    expect(repo.measures).toHaveLength(1);
  });

  it('参数非法：缺少 measureValue 返回 INVALID_ARGUMENT 且不落库', async () => {
    const repo = createFakeRepo();
    const service = createSubmitMeasureService({ repo, clock: fixedClock, idGen: makeIdGen() });

    const { measureValue: _omit, ...badBody } = validBody;
    const result = await service.submit(badBody);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(result.error.details?.field).toBe('measureValue');
    }
    expect(repo.measures).toHaveLength(0);
  });

  it('参数非法：measureCode 格式错误被校验拦截', () => {
    const result = validateSubmitMeasureRequest({ ...validBody, measureCode: 'bad-code' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(result.error.details?.field).toBe('measureCode');
    }
  });

  it('重复提交：相同 idempotencyKey 返回同一记录且不重复落库', async () => {
    const repo = createFakeRepo();
    const service = createSubmitMeasureService({ repo, clock: fixedClock, idGen: makeIdGen() });

    const first = await service.submit(validBody);
    const second = await service.submit(validBody);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.measureId).toBe(first.value.measureId);
    }
    expect(repo.measures).toHaveLength(1);
  });

  it('重复提交：相同 idempotencyKey 但载荷不同返回 IDEMPOTENCY_CONFLICT', async () => {
    const repo = createFakeRepo();
    const service = createSubmitMeasureService({ repo, clock: fixedClock, idGen: makeIdGen() });

    await service.submit(validBody);
    const conflict = await service.submit({ ...validBody, measureValue: 40 });

    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect(repo.measures).toHaveLength(1);
  });

  it('业务错误：case 不存在返回 404', async () => {
    const repo = createFakeRepo({ cases: [] });
    const handler = createSubmitMeasureHandler({ repo, clock: fixedClock, idGen: makeIdGen() });

    const res = await handler({ body: validBody });

    expect(res.status).toBe(404);
    const error = res.body.error as { code: string };
    expect(error.code).toBe('CASE_NOT_FOUND');
  });

  it('业务错误：measureValue 超出范围返回 400', async () => {
    const repo = createFakeRepo();
    const handler = createSubmitMeasureHandler({ repo, clock: fixedClock, idGen: makeIdGen() });

    const res = await handler({ body: { ...validBody, measureValue: 9999 } });

    expect(res.status).toBe(400);
    const error = res.body.error as { code: string; details?: { field?: string } };
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.field).toBe('measureValue');
  });
});
