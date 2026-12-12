/**
 * demand.importPreview —— 导入预览（**契约形状**实现，2026-12-10）
 *
 * 替换原普通 DTO 实现（tenantId/fileName/rows[] → 行级 issue 列表）：那套字段与
 * cloud/contracts/schemas/demand.importPreview.*.json 的冻结契约完全不同。
 *
 * 语义：**只生成预览，不产生正式需求**。契约允许两种效果判定，这里用
 * `diagnostic_record_only`（预览只留诊断记录，不改正式数据），比谎称 allowed_domain_effect 诚实。
 *
 * **不写任何业务表**：nativeResponse 里的 previewBatchId 由内容摘要派生，同一内容重放得到同一批次。
 *
 * 契约来源（冻结、只读）：
 *   cloud/contracts/schemas/demand.importPreview.request.schema.json
 *   cloud/contracts/schemas/demand.importPreview.response.schema.json
 */
import {
  type ContractRequest,
  type ContractResult,
  ContractValidationError,
  MemoryIdempotencyRepo,
  canonicalStringify,
  computeContentDigest,
  computePayloadDigest,
  deriveUuid,
  resolveIdempotencyKey,
  sha256Hex,
  validateContractRequest,
} from '../_contract/demandContractCore.js';

export const DEMAND_IMPORT_PREVIEW_COMMAND_CODE = 'demand.importPreview' as const;

export interface DemandImportPreviewResponse {
  readonly schemaVersion: string;
  readonly commandCode: typeof DEMAND_IMPORT_PREVIEW_COMMAND_CODE;
  readonly nativeResponse: Readonly<Record<string, unknown>>;
  readonly sourceUsed: Readonly<Record<string, unknown>>;
  readonly effectDecision: 'diagnostic_record_only';
  readonly diagnostic: Readonly<Record<string, unknown>> | null;
}

export interface DemandImportPreviewOutcome {
  readonly response: DemandImportPreviewResponse;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly replayed: boolean;
}

export type DemandImportPreviewResult = ContractResult<DemandImportPreviewOutcome>;

/** 预览内容摘要：不含 idempotencyKey，避免"只是重发一次"被当成新内容。 */
function previewDigestOf(request: ContractRequest): string {
  const { idempotencyKey: _ignored, requestId: _r, clientRequestId: _c, ...rest } = request.nativeRequest as Record<string, unknown>;
  return sha256Hex({ rest, source: request.source, guard: request.guard, businessIntent: request.businessIntent });
}

export function buildImportPreviewResponse(request: ContractRequest): DemandImportPreviewResponse {
  const previewDigest = previewDigestOf(request);
  return Object.freeze({
    schemaVersion: request.schemaVersion,
    commandCode: DEMAND_IMPORT_PREVIEW_COMMAND_CODE,
    nativeResponse: Object.freeze({
      status: 'PREVIEW_GENERATED',
      previewBatchId: deriveUuid(previewDigest, 'preview-batch-id'),
      previewDigest,
      // 预览不是正式单：把这句话写进响应，别让调用方误读成"已入库"
      formalDemandCreated: false,
      nativeRequestDigest: sha256Hex(canonicalStringify(request.nativeRequest)),
    }),
    sourceUsed: request.source,
    effectDecision: 'diagnostic_record_only' as const,
    diagnostic: null,
  });
}

const defaultRepo = new MemoryIdempotencyRepo<DemandImportPreviewResponse>();

export function resetDemandImportPreviewStore(): void {
  defaultRepo.clear();
}

export interface DemandImportPreviewDeps {
  readonly repo?: MemoryIdempotencyRepo<DemandImportPreviewResponse>;
}

export async function handleDemandImportPreview(
  raw: unknown,
  deps: DemandImportPreviewDeps = {},
): Promise<DemandImportPreviewResult> {
  let request: ContractRequest;
  try {
    request = validateContractRequest(raw, DEMAND_IMPORT_PREVIEW_COMMAND_CODE);
  } catch (error) {
    if (error instanceof ContractValidationError) {
      return {
        ok: false,
        error: { code: 'DEMAND_IMPORT_PREVIEW_INVALID_REQUEST', message: error.message, path: error.path },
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
          code: 'DEMAND_IMPORT_PREVIEW_IDEMPOTENCY_CONFLICT',
          message: `idempotency key "${idempotencyKey}" was already used by a different payload`,
          path: '$.nativeRequest',
        },
      };
    }
    existing.hits += 1;
    return { ok: true, value: { response: existing.response, idempotencyKey, payloadDigest, replayed: true } };
  }

  const response = buildImportPreviewResponse(request);
  repo.save({ idempotencyKey, payloadDigest, response, hits: 1 });
  return { ok: true, value: { response, idempotencyKey, payloadDigest, replayed: false } };
}

export function createDemandImportPreviewHandler(deps: DemandImportPreviewDeps = {}) {
  return (raw: unknown): Promise<DemandImportPreviewResult> => handleDemandImportPreview(raw, deps);
}

/** 内容摘要也对外暴露：页面要显示"这批预览对应哪份原文"。 */
export { computeContentDigest };
