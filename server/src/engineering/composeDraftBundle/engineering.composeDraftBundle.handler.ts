import { randomUUID } from 'node:crypto';

/**
 * engineering.composeDraftBundle
 *
 * 组合工程草稿包：把一组草稿条目（draft items）按给定顺序聚合成一个
 * 可提交的 bundle。纯编排 + 校验，数据访问通过注入的 repo 完成。
 *
 * 错误码：
 *  - E_INVALID_INPUT      入参结构非法
 *  - E_EMPTY_BUNDLE       草稿条目为空
 *  - E_DUPLICATE_ITEM     条目 id 重复
 *  - E_ITEM_NOT_FOUND     条目在 repo 中不存在
 *  - E_IDEMPOTENT_CONFLICT 幂等键命中但载荷不一致
 */

export type DraftItemKind = 'drawing' | 'bom' | 'spec' | 'note';

export interface DraftItemRef {
  itemId: string;
  kind: DraftItemKind;
  order: number;
}

export interface ComposeDraftBundleInput {
  projectId: string;
  idempotencyKey: string;
  items: DraftItemRef[];
}

export interface DraftItemRecord {
  itemId: string;
  projectId: string;
  kind: DraftItemKind;
  title: string;
  revision: number;
}

export interface ComposedBundleItem {
  itemId: string;
  kind: DraftItemKind;
  title: string;
  revision: number;
  order: number;
}

export interface ComposeDraftBundleResult {
  bundleId: string;
  projectId: string;
  idempotencyKey: string;
  items: ComposedBundleItem[];
  createdAt: string;
  replayed: boolean;
}

export interface ComposeDraftBundleRepo {
  findItems(projectId: string, itemIds: string[]): Promise<DraftItemRecord[]>;
  findBundleByIdempotencyKey(
    projectId: string,
    idempotencyKey: string,
  ): Promise<ComposeDraftBundleResult | null>;
  saveBundle(result: ComposeDraftBundleResult): Promise<void>;
}

export interface ComposeDraftBundleDeps {
  repo: ComposeDraftBundleRepo;
  newId?: () => string;
  now?: () => Date;
}

export type ComposeDraftBundleErrorCode =
  | 'E_INVALID_INPUT'
  | 'E_EMPTY_BUNDLE'
  | 'E_DUPLICATE_ITEM'
  | 'E_ITEM_NOT_FOUND'
  | 'E_IDEMPOTENT_CONFLICT';

export class ComposeDraftBundleError extends Error {
  readonly code: ComposeDraftBundleErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ComposeDraftBundleErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ComposeDraftBundleError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export type ComposeDraftBundleResponse =
  | { ok: true; data: ComposeDraftBundleResult }
  | {
      ok: false;
      error: { code: ComposeDraftBundleErrorCode; message: string; details?: Record<string, unknown> };
    };

const KINDS: readonly DraftItemKind[] = ['drawing', 'bom', 'spec', 'note'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isDraftItemKind(value: unknown): value is DraftItemKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value);
}

function invalid(message: string, details?: Record<string, unknown>): ComposeDraftBundleError {
  return new ComposeDraftBundleError('E_INVALID_INPUT', message, details);
}

/** 运行时校验入参，返回强类型结果；不改变静态类型。 */
export function validateComposeDraftBundleInput(raw: unknown): ComposeDraftBundleInput {
  if (raw == null || typeof raw !== 'object') {
    throw invalid('input must be an object');
  }
  const obj = raw as Record<string, unknown>;

  if (!isNonEmptyString(obj.projectId)) {
    throw invalid('projectId must be a non-empty string');
  }
  if (!isNonEmptyString(obj.idempotencyKey)) {
    throw invalid('idempotencyKey must be a non-empty string');
  }
  if (!Array.isArray(obj.items)) {
    throw invalid('items must be an array');
  }

  const items: DraftItemRef[] = [];
  for (let i = 0; i < obj.items.length; i += 1) {
    const entry: unknown = obj.items[i];
    if (entry == null || typeof entry !== 'object') {
      throw invalid(`items[${i}] must be an object`);
    }
    const item = entry as Record<string, unknown>;
    if (!isNonEmptyString(item.itemId)) {
      throw invalid(`items[${i}].itemId must be a non-empty string`);
    }
    if (!isDraftItemKind(item.kind)) {
      throw invalid(`items[${i}].kind must be one of ${KINDS.join(', ')}`);
    }
    if (typeof item.order !== 'number' || !Number.isFinite(item.order)) {
      throw invalid(`items[${i}].order must be a finite number`);
    }
    items.push({ itemId: item.itemId, kind: item.kind, order: item.order });
  }

  return { projectId: obj.projectId, idempotencyKey: obj.idempotencyKey, items };
}

function assertNoDuplicateItems(items: DraftItemRef[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.itemId)) {
      throw new ComposeDraftBundleError('E_DUPLICATE_ITEM', `duplicate itemId: ${item.itemId}`, {
        itemId: item.itemId,
      });
    }
    seen.add(item.itemId);
  }
}

function sameBundle(a: ComposeDraftBundleResult, b: ComposeDraftBundleResult): boolean {
  if (a.projectId !== b.projectId || a.idempotencyKey !== b.idempotencyKey) {
    return false;
  }
  if (a.items.length !== b.items.length) {
    return false;
  }
  for (let i = 0; i < a.items.length; i += 1) {
    const x = a.items[i];
    const y = b.items[i];
    if (
      x.itemId !== y.itemId ||
      x.kind !== y.kind ||
      x.title !== y.title ||
      x.revision !== y.revision ||
      x.order !== y.order
    ) {
      return false;
    }
  }
  return true;
}

/** 业务编排：校验 → 幂等检查 → 取条目 → 组装 → 落库。 */
export async function composeDraftBundle(
  deps: ComposeDraftBundleDeps,
  rawInput: unknown,
): Promise<ComposeDraftBundleResult> {
  const input = validateComposeDraftBundleInput(rawInput);

  if (input.items.length === 0) {
    throw new ComposeDraftBundleError('E_EMPTY_BUNDLE', 'items must not be empty');
  }
  assertNoDuplicateItems(input.items);

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  const existing = await deps.repo.findBundleByIdempotencyKey(
    input.projectId,
    input.idempotencyKey,
  );

  const itemIds = input.items.map((item) => item.itemId);
  const records = await deps.repo.findItems(input.projectId, itemIds);
  const byId = new Map<string, DraftItemRecord>();
  for (const record of records) {
    byId.set(record.itemId, record);
  }

  const composed: ComposedBundleItem[] = [];
  for (const ref of input.items) {
    const record = byId.get(ref.itemId);
    if (record === undefined) {
      throw new ComposeDraftBundleError('E_ITEM_NOT_FOUND', `draft item not found: ${ref.itemId}`, {
        itemId: ref.itemId,
      });
    }
    if (record.kind !== ref.kind) {
      throw new ComposeDraftBundleError(
        'E_INVALID_INPUT',
        `kind mismatch for item ${ref.itemId}: expected ${ref.kind}, got ${record.kind}`,
        { itemId: ref.itemId },
      );
    }
    composed.push({
      itemId: record.itemId,
      kind: record.kind,
      title: record.title,
      revision: record.revision,
      order: ref.order,
    });
  }

  composed.sort((a, b) => a.order - b.order || a.itemId.localeCompare(b.itemId));

  const candidate: ComposeDraftBundleResult = {
    bundleId: newId(),
    projectId: input.projectId,
    idempotencyKey: input.idempotencyKey,
    items: composed,
    createdAt: now().toISOString(),
    replayed: false,
  };

  if (existing !== null) {
    if (!sameBundle(existing, candidate)) {
      throw new ComposeDraftBundleError(
        'E_IDEMPOTENT_CONFLICT',
        'idempotencyKey reused with different payload',
        { idempotencyKey: input.idempotencyKey },
      );
    }
    return { ...existing, replayed: true };
  }

  await deps.repo.saveBundle(candidate);
  return candidate;
}

/** handler：入参校验 + 编排 + 错误码映射。 */
export async function handler(
  deps: ComposeDraftBundleDeps,
  rawInput: unknown,
): Promise<ComposeDraftBundleResponse> {
  try {
    const data = await composeDraftBundle(deps, rawInput);
    return { ok: true, data };
  } catch (err) {
    if (err instanceof ComposeDraftBundleError) {
      const error: { code: ComposeDraftBundleErrorCode; message: string; details?: Record<string, unknown> } = {
        code: err.code,
        message: err.message,
      };
      if (err.details !== undefined) {
        error.details = err.details;
      }
      return { ok: false, error };
    }
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, error: { code: 'E_INVALID_INPUT', message } };
  }
}
