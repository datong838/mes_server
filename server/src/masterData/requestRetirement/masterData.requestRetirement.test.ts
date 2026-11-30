import { describe, expect, it } from 'vitest';
import {
  createMasterDataRequestRetirementHandler,
  createMasterDataRequestRetirementService,
  MasterDataRequestRetirementError,
  validateMasterDataRequestRetirementInput,
  type MasterDataEntityRow,
  type MasterDataRepo,
  type MasterDataRequestRetirementRecord,
} from './masterData.requestRetirement.handler.js';

function makeRepo(overrides?: Partial<MasterDataRepo>): MasterDataRepo {
  const entity: MasterDataEntityRow = {
    id: 'md-1',
    masterDataType: 'material',
    code: 'M-001',
    name: 'Steel',
    status: 'ACTIVE',
    retiredAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
  const store: MasterDataRequestRetirementRecord[] = [];
  const base: MasterDataRepo = {
    async findById(masterDataType: string, masterDataId: string) {
      if (masterDataType === entity.masterDataType && masterDataId === entity.id) {
        return entity;
      }
      return null;
    },
    async findPendingRetirement(masterDataType: string, masterDataId: string) {
      return (
        store.find(
          (r) =>
            r.masterDataType === masterDataType &&
            r.masterDataId === masterDataId &&
            r.status === 'REQUESTED',
        ) ?? null
      );
    },
    async insertRetirement(record: MasterDataRequestRetirementRecord) {
      store.push(record);
      return record;
    },
  };
  return { ...base, ...overrides };
}

const validInput = {
  masterDataType: 'material',
  masterDataId: 'md-1',
  reason: 'obsolete',
  requestedBy: 'user-1',
};

describe('masterData.requestRetirement', () => {
  it('正常路径：创建退役申请', async () => {
    const handler = createMasterDataRequestRetirementHandler({
      repo: makeRepo(),
      newId: () => 'ret-1',
      now: () => new Date('2024-05-01T00:00:00.000Z'),
    });
    const resp = await handler.handle(validInput);
    expect(resp.ok).toBe(true);
    expect(resp.data?.idempotent).toBe(false);
    expect(resp.data?.record.id).toBe('ret-1');
    expect(resp.data?.record.status).toBe('REQUESTED');
    expect(resp.data?.record.createdAt).toBe('2024-05-01T00:00:00.000Z');
  });

  it('参数非法：缺少 reason 返回 INVALID_INPUT', async () => {
    const handler = createMasterDataRequestRetirementHandler({ repo: makeRepo() });
    const resp = await handler.handle({ ...validInput, reason: '' });
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('INVALID_INPUT');
  });

  it('参数非法：effectiveDate 格式错误', () => {
    expect(() =>
      validateMasterDataRequestRetirementInput({ ...validInput, effectiveDate: '2024/05/01' }),
    ).toThrow(MasterDataRequestRetirementError);
  });

  it('重复提交：幂等返回已有申请', async () => {
    const repo = makeRepo();
    const service = createMasterDataRequestRetirementService({
      repo,
      newId: () => 'ret-1',
      now: () => new Date('2024-05-01T00:00:00.000Z'),
    });
    const first = await service.requestRetirement(validInput);
    const second = await service.requestRetirement(validInput);
    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(second.record.id).toBe(first.record.id);
  });

  it('主数据不存在返回 MASTER_DATA_NOT_FOUND', async () => {
    const handler = createMasterDataRequestRetirementHandler({ repo: makeRepo() });
    const resp = await handler.handle({ ...validInput, masterDataId: 'missing' });
    expect(resp.ok).toBe(false);
    expect(resp.error?.code).toBe('MASTER_DATA_NOT_FOUND');
  });
});
