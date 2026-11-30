import { describe, expect, it } from 'vitest';
import {
  ComposeDraftBundleError,
  composeDraftBundle,
  handler,
  validateComposeDraftBundleInput,
  type ComposeDraftBundleRepo,
  type ComposeDraftBundleResult,
  type DraftItemRecord,
} from './engineering.composeDraftBundle.handler.js';

function makeRepo(records: DraftItemRecord[]): ComposeDraftBundleRepo {
  const saved = new Map<string, ComposeDraftBundleResult>();
  return {
    async findItems(projectId: string, itemIds: string[]): Promise<DraftItemRecord[]> {
      return records.filter((r) => r.projectId === projectId && itemIds.includes(r.itemId));
    },
    async findBundleByIdempotencyKey(
      projectId: string,
      idempotencyKey: string,
    ): Promise<ComposeDraftBundleResult | null> {
      return saved.get(`${projectId}::${idempotencyKey}`) ?? null;
    },
    async saveBundle(result: ComposeDraftBundleResult): Promise<void> {
      saved.set(`${result.projectId}::${result.idempotencyKey}`, result);
    },
  };
}

const RECORDS: DraftItemRecord[] = [
  { itemId: 'i-1', projectId: 'p-1', kind: 'drawing', title: 'Assembly', revision: 3 },
  { itemId: 'i-2', projectId: 'p-1', kind: 'bom', title: 'BOM A', revision: 1 },
  { itemId: 'i-3', projectId: 'p-1', kind: 'spec', title: 'Spec', revision: 2 },
];

const VALID_INPUT = {
  projectId: 'p-1',
  idempotencyKey: 'idem-1',
  items: [
    { itemId: 'i-2', kind: 'bom', order: 2 },
    { itemId: 'i-1', kind: 'drawing', order: 1 },
  ],
};

describe('engineering.composeDraftBundle', () => {
  it('正常路径：按 order 排序组装 bundle 并落库', async () => {
    const repo = makeRepo(RECORDS);
    const result = await composeDraftBundle(
      { repo, newId: () => 'bundle-1', now: () => new Date('2024-01-01T00:00:00.000Z') },
      VALID_INPUT,
    );
    expect(result.bundleId).toBe('bundle-1');
    expect(result.replayed).toBe(false);
    expect(result.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.items.map((i) => i.itemId)).toEqual(['i-1', 'i-2']);
    expect(result.items[0].title).toBe('Assembly');
    expect(result.items[1].revision).toBe(1);
  });

  it('参数非法：缺 projectId / items 非数组 / kind 非法 均抛 E_INVALID_INPUT', async () => {
    expect(() => validateComposeDraftBundleInput(null)).toThrow(ComposeDraftBundleError);
    expect(() => validateComposeDraftBundleInput({ idempotencyKey: 'k', items: [] })).toThrow(
      /projectId/,
    );
    expect(() =>
      validateComposeDraftBundleInput({ projectId: 'p', idempotencyKey: 'k', items: 'nope' }),
    ).toThrow(/items must be an array/);
    expect(() =>
      validateComposeDraftBundleInput({
        projectId: 'p',
        idempotencyKey: 'k',
        items: [{ itemId: 'i-1', kind: 'bogus', order: 1 }],
      }),
    ).toThrow(/kind/);

    const repo = makeRepo(RECORDS);
    const resp = await handler({ repo }, { projectId: 'p-1', idempotencyKey: 'k', items: [] });
    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('E_EMPTY_BUNDLE');
    }
  });

  it('重复提交：相同幂等键 + 相同载荷返回 replayed=true 且不重复落库', async () => {
    const repo = makeRepo(RECORDS);
    const deps = { repo, newId: () => 'bundle-1', now: () => new Date('2024-01-01T00:00:00.000Z') };
    const first = await composeDraftBundle(deps, VALID_INPUT);
    const second = await composeDraftBundle(deps, VALID_INPUT);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.bundleId).toBe(first.bundleId);
  });

  it('重复提交：相同幂等键 + 不同载荷抛 E_IDEMPOTENT_CONFLICT', async () => {
    const repo = makeRepo(RECORDS);
    const deps = { repo, newId: () => 'bundle-1', now: () => new Date('2024-01-01T00:00:00.000Z') };
    await composeDraftBundle(deps, VALID_INPUT);
    const changed = {
      ...VALID_INPUT,
      items: [{ itemId: 'i-3', kind: 'spec', order: 1 }],
    };
    await expect(composeDraftBundle(deps, changed)).rejects.toMatchObject({
      code: 'E_IDEMPOTENT_CONFLICT',
    });
  });

  it('条目不存在与重复条目分别返回对应错误码', async () => {
    const repo = makeRepo(RECORDS);
    await expect(
      composeDraftBundle(
        { repo },
        {
          projectId: 'p-1',
          idempotencyKey: 'idem-x',
          items: [{ itemId: 'missing', kind: 'note', order: 1 }],
        },
      ),
    ).rejects.toMatchObject({ code: 'E_ITEM_NOT_FOUND' });

    await expect(
      composeDraftBundle(
        { repo },
        {
          projectId: 'p-1',
          idempotencyKey: 'idem-y',
          items: [
            { itemId: 'i-1', kind: 'drawing', order: 1 },
            { itemId: 'i-1', kind: 'drawing', order: 2 },
          ],
        },
      ),
    ).rejects.toMatchObject({ code: 'E_DUPLICATE_ITEM' });
  });
});
