/**
 * demand.convertToOrder —— 需求转销售订单（**契约形状、纯计算、不写库**，2026-12-10）
 *
 * 替换原普通 DTO 实现（DemandRecord/OrderRecord + 注入 repos 真写内存/库）：字段与冻结契约完全不同。
 *
 * 本实现的边界（必须说清，否则会被误读）：
 *   · **不写 sales_order / sales_order_line / demand_conversion 任何一行**；
 *   · nativeResponse 里 `persisted: false`，`status: 'CONVERSION_PLANNED'`；
 *   · 给出 `orderRef`（由内容摘要派生，稳定可复算）、`planDigest`、逐行转换计划；
 *   · 真正落单是另一件事（Q11），要 4 表一个事务 + 写后读回验收。
 *
 * 响应只有六字段（无 draftContent）——这是与 reviseDraft 的差别，不能照抄它的响应。
 *
 * 契约来源（冻结、只读）：
 *   cloud/contracts/schemas/demand.convertToOrder.request.schema.json
 *   cloud/contracts/schemas/demand.convertToOrder.response.schema.json
 */
import {
  type ContractRequest,
  type ContractResult,
  ContractValidationError,
  MemoryIdempotencyRepo,
  canonicalStringify,
  computePayloadDigest,
  deriveUuid,
  resolveIdempotencyKey,
  sha256Hex,
  validateContractRequest,
} from '../_contract/demandContractCore.js';

export const DEMAND_CONVERT_TO_ORDER_COMMAND_CODE = 'demand.convertToOrder' as const;

export interface DemandConvertToOrderResponse {
  readonly schemaVersion: string;
  readonly commandCode: typeof DEMAND_CONVERT_TO_ORDER_COMMAND_CODE;
  readonly nativeResponse: Readonly<Record<string, unknown>>;
  readonly sourceUsed: Readonly<Record<string, unknown>>;
  readonly effectDecision: 'allowed_domain_effect';
  readonly diagnostic: Readonly<Record<string, unknown>> | null;
}

export interface DemandConvertToOrderOutcome {
  readonly response: DemandConvertToOrderResponse;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly replayed: boolean;
}

export type DemandConvertToOrderResult = ContractResult<DemandConvertToOrderOutcome>;

interface ConvertLine {
  readonly lineNo: number;
  readonly itemRef: string;
  readonly quantity: string;
  readonly uom: string;
}

/** 从 nativeRequest 里取"要转哪几行、各多少"。取不到就如实留空，不编数量。 */
function linesOf(request: ContractRequest): ConvertLine[] {
  const nr = request.nativeRequest as Record<string, unknown>;
  const raw = nr.lines ?? nr.orderLines ?? nr.convertLines;
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 500).map((entry, index) => {
    const line = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    const itemRef = [line.itemRef, line.skuId, line.itemCode, line.productCode]
      .find((v) => typeof v === 'string' && v.trim().length > 0);
    const qty = [line.quantity, line.qty]
      .find((v) => typeof v === 'string' || typeof v === 'number');
    const uom = [line.uom, line.unit].find((v) => typeof v === 'string' && v.trim().length > 0);
    return {
      lineNo: index + 1,
      itemRef: typeof itemRef === 'string' ? itemRef.trim() : '',
      quantity: qty === undefined ? '' : String(qty),
      uom: typeof uom === 'string' ? uom.trim() : '',
    };
  });
}

export function buildConvertToOrderResponse(request: ContractRequest): DemandConvertToOrderResponse {
  const lines = linesOf(request);
  const nr = request.nativeRequest as Record<string, unknown>;
  const demandRef = [nr.demandId, nr.formalDemandRef, nr.draftId]
    .find((v) => typeof v === 'string' && v.trim().length > 0) as string | undefined;

  // 计划摘要：换行/换量/换需求都会变；同输入同摘要，便于重放与对账
  const planDigest = sha256Hex({
    demandRef: demandRef ?? '',
    lines,
    businessIntent: request.businessIntent,
    guard: request.guard,
    nativeRequest: canonicalStringify(request.nativeRequest),
  });

  const missing: string[] = [];
  if (!demandRef) missing.push('demandId / formalDemandRef');
  if (lines.length === 0) missing.push('lines（转换明细）');
  const badLines = lines.filter((l) => !l.itemRef || !l.quantity || !l.uom);
  if (badLines.length > 0) missing.push(`第 ${badLines.map((l) => l.lineNo).join('/')} 行缺 itemRef/quantity/uom`);

  return Object.freeze({
    schemaVersion: request.schemaVersion,
    commandCode: DEMAND_CONVERT_TO_ORDER_COMMAND_CODE,
    nativeResponse: Object.freeze({
      // 关键：这是"计划"，不是"已建单"
      status: 'CONVERSION_PLANNED',
      persisted: false,
      orderRef: deriveUuid(planDigest, 'sales-order-ref'),
      orderLineRefs: lines.map((l) => deriveUuid(`${planDigest}:${l.lineNo}`, 'sales-order-line-ref')),
      planDigest,
      demandRef: demandRef ?? null,
      lineCount: lines.length,
      lines: Object.freeze(lines.map((l) => Object.freeze({ ...l }))),
    }),
    sourceUsed: request.source,
    effectDecision: 'allowed_domain_effect' as const,
    diagnostic: missing.length
      ? Object.freeze({
          code: 'CONVERSION_PLAN_INCOMPLETE',
          message: `转换计划不完整：${missing.join('；')}；orderRef 仍由现有输入派生，不能当作可执行订单`,
        })
      : null,
  });
}

const defaultRepo = new MemoryIdempotencyRepo<DemandConvertToOrderResponse>();

export function resetDemandConvertToOrderStore(): void {
  defaultRepo.clear();
}

export interface DemandConvertToOrderDeps {
  readonly repo?: MemoryIdempotencyRepo<DemandConvertToOrderResponse>;
}

export async function handleDemandConvertToOrder(
  raw: unknown,
  deps: DemandConvertToOrderDeps = {},
): Promise<DemandConvertToOrderResult> {
  let request: ContractRequest;
  try {
    request = validateContractRequest(raw, DEMAND_CONVERT_TO_ORDER_COMMAND_CODE);
  } catch (error) {
    if (error instanceof ContractValidationError) {
      return {
        ok: false,
        error: { code: 'DEMAND_CONVERT_TO_ORDER_INVALID_REQUEST', message: error.message, path: error.path },
      };
    }
    throw error;
  }

  const repo = deps.repo ?? defaultRepo;
  const payloadDigest = computePayloadDigest(request);
  const idempotencyKey = resolveIdempotencyKey(request.nativeRequest, payloadDigest);

  const existing = repo.find(idempotencyKey);
  if (existing !== undefined) {
    if (existing.payloadDigest !== payloadDigest) {
      return {
        ok: false,
        error: {
          code: 'DEMAND_CONVERT_TO_ORDER_IDEMPOTENCY_CONFLICT',
          message: `idempotency key "${idempotencyKey}" was already used by a different payload`,
          path: '$.nativeRequest',
        },
      };
    }
    existing.hits += 1;
    return { ok: true, value: { response: existing.response, idempotencyKey, payloadDigest, replayed: true } };
  }

  const response = buildConvertToOrderResponse(request);
  repo.save({ idempotencyKey, payloadDigest, response, hits: 1 });
  return { ok: true, value: { response, idempotencyKey, payloadDigest, replayed: false } };
}

export function createDemandConvertToOrderHandler(deps: DemandConvertToOrderDeps = {}) {
  return (raw: unknown): Promise<DemandConvertToOrderResult> => handleDemandConvertToOrder(raw, deps);
}
