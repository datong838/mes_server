import { randomUUID } from 'node:crypto';

export type OrderStatus = 'draft' | 'submitted' | 'confirmed' | 'cancelled';

export interface OrderLine {
  skuId: string;
  quantity: number;
  unitPrice: number;
}

export interface OrderRecord {
  orderId: string;
  tenantId: string;
  status: OrderStatus;
  version: number;
  lines: OrderLine[];
  remark: string | null;
  updatedAt: string;
}

export interface ReviseDraftInput {
  tenantId: string;
  orderId: string;
  expectedVersion: number;
  lines: OrderLine[];
  remark?: string | null;
  requestId: string;
}

export interface ReviseDraftResult {
  orderId: string;
  version: number;
  status: OrderStatus;
  lines: OrderLine[];
  remark: string | null;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_DRAFT'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResponse =
  | { ok: true; data: ReviseDraftResult }
  | { ok: false; error: HandlerError };

export interface OrderRepo {
  findById(tenantId: string, orderId: string): Promise<OrderRecord | null>;
  updateDraft(
    tenantId: string,
    orderId: string,
    expectedVersion: number,
    patch: { lines: OrderLine[]; remark: string | null; updatedAt: string },
  ): Promise<OrderRecord | null>;
}

export interface IdempotencyStore {
  get(key: string): Promise<ReviseDraftResult | null>;
  put(key: string, value: ReviseDraftResult): Promise<void>;
}

export interface HandlerDeps {
  repo: OrderRepo;
  idempotency: IdempotencyStore;
  now?: () => Date;
  newId?: () => string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateLines(raw: unknown): OrderLine[] | HandlerError {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }
  const lines: OrderLine[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i];
    if (item == null || typeof item !== 'object') {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}] must be an object` };
    }
    const candidate = item as Record<string, unknown>;
    const skuId = candidate['skuId'];
    const quantity = candidate['quantity'];
    const unitPrice = candidate['unitPrice'];
    if (!isNonEmptyString(skuId)) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].skuId must be a non-empty string` };
    }
    if (!isPositiveInt(quantity)) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].quantity must be a positive integer` };
    }
    if (!isFiniteNumber(unitPrice) || unitPrice < 0) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].unitPrice must be a non-negative number` };
    }
    lines.push({ skuId, quantity, unitPrice });
  }
  return lines;
}

// 波末 strict 编译修：原来签名写死 `OrderLine[] | HandlerError`，但 validateInput
// 返回 `ReviseDraftInput | HandlerError`，传给守卫时 ReviseDraftInput 不是 OrderLine[]，
// TS 无法收窄 → false 分支仍带 HandlerError → idempotencyKey 报 TS2345。
// 改成泛型守卫：对任意 T，若不是 HandlerError 就收窄掉它。
function isHandlerError<T>(value: T | HandlerError): value is HandlerError {
  return typeof value === 'object' && value !== null && 'code' in value &&
         typeof (value as HandlerError).code === 'string';
}

export function validateInput(raw: unknown): ReviseDraftInput | HandlerError {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'payload must be an object' };
  }
  const input = raw as Record<string, unknown>;
  const tenantId = input['tenantId'];
  const orderId = input['orderId'];
  const expectedVersion = input['expectedVersion'];
  const requestId = input['requestId'];
  const remarkRaw = input['remark'];

  if (!isNonEmptyString(tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId must be a non-empty string' };
  }
  if (!isNonEmptyString(orderId)) {
    return { code: 'INVALID_ARGUMENT', message: 'orderId must be a non-empty string' };
  }
  if (!isNonNegativeInt(expectedVersion)) {
    return { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer' };
  }
  if (!isNonEmptyString(requestId)) {
    return { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string' };
  }
  if (remarkRaw != null && typeof remarkRaw !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'remark must be a string or null' };
  }

  const lines = validateLines(input['lines']);
  if (isHandlerError(lines)) {
    return lines;
  }

  const remark: string | null = typeof remarkRaw === 'string' ? remarkRaw : null;

  return {
    tenantId,
    orderId,
    expectedVersion,
    lines,
    remark,
    requestId,
  };
}

function idempotencyKey(input: ReviseDraftInput): string {
  return `order.reviseDraft:${input.tenantId}:${input.orderId}:${input.requestId}`;
}

export function createReviseDraftHandler(deps: HandlerDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return async function reviseDraft(raw: unknown): Promise<HandlerResponse> {
    const validated = validateInput(raw);
    if (isHandlerError(validated)) {
      return { ok: false, error: validated };
    }
    const input = validated;
    const key = idempotencyKey(input);

    const cached = await deps.idempotency.get(key);
    if (cached != null) {
      return { ok: true, data: cached };
    }

    const existing = await deps.repo.findById(input.tenantId, input.orderId);
    if (existing == null) {
      return { ok: false, error: { code: 'ORDER_NOT_FOUND', message: `order ${input.orderId} not found` } };
    }
    if (existing.status !== 'draft') {
      return {
        ok: false,
        error: { code: 'ORDER_NOT_DRAFT', message: `order ${input.orderId} is ${existing.status}, not draft` },
      };
    }
    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `expected version ${input.expectedVersion} but current is ${existing.version}`,
        },
      };
    }

    const updatedAt = now().toISOString();
    const updated = await deps.repo.updateDraft(input.tenantId, input.orderId, input.expectedVersion, {
      lines: input.lines,
      // 波末 strict 编译修：ReviseDraftInput.remark 是可选的（string|null|undefined），
      // updateDraft patch 要求 string|null；undefined 归一成 null。
      remark: input.remark ?? null,
      updatedAt,
    });
    if (updated == null) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `order ${input.orderId} was modified concurrently`,
        },
      };
    }

    const result: ReviseDraftResult = {
      orderId: updated.orderId,
      version: updated.version,
      status: updated.status,
      lines: updated.lines,
      remark: updated.remark,
      updatedAt: updated.updatedAt,
    };

    await deps.idempotency.put(key, result);
    return { ok: true, data: result };
  };
}

export function createInMemoryOrderRepo(seed: OrderRecord[] = []): OrderRepo {
  const store = new Map<string, OrderRecord>();
  for (const record of seed) {
    store.set(`${record.tenantId}:${record.orderId}`, { ...record });
  }
  return {
    async findById(tenantId: string, orderId: string): Promise<OrderRecord | null> {
      const found = store.get(`${tenantId}:${orderId}`);
      return found == null ? null : { ...found, lines: found.lines.map((l) => ({ ...l })) };
    },
    async updateDraft(
      tenantId: string,
      orderId: string,
      expectedVersion: number,
      patch: { lines: OrderLine[]; remark: string | null; updatedAt: string },
    ): Promise<OrderRecord | null> {
      const key = `${tenantId}:${orderId}`;
      const current = store.get(key);
      if (current == null || current.version !== expectedVersion) {
        return null;
      }
      const next: OrderRecord = {
        ...current,
        version: current.version + 1,
        lines: patch.lines.map((l) => ({ ...l })),
        remark: patch.remark,
        updatedAt: patch.updatedAt,
      };
      store.set(key, next);
      return { ...next, lines: next.lines.map((l) => ({ ...l })) };
    },
  };
}

export function createInMemoryIdempotencyStore(): IdempotencyStore {
  const store = new Map<string, ReviseDraftResult>();
  return {
    async get(key: string): Promise<ReviseDraftResult | null> {
      const found = store.get(key);
      return found == null ? null : { ...found, lines: found.lines.map((l) => ({ ...l })) };
    },
    async put(key: string, value: ReviseDraftResult): Promise<void> {
      store.set(key, { ...value, lines: value.lines.map((l) => ({ ...l })) });
    },
  };
}
