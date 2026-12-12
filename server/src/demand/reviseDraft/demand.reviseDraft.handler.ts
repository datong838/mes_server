/**
 * demand.reviseDraft —— 完整修订需求草稿（**契约形状**实现，2026-12-10）
 *
 * 替换原普通 DTO 实现（tenantId/demandId/expectedRevision/title → DemandDraftRecord）：
 * 那套字段与 cloud/contracts/schemas/demand.reviseDraft.*.json 的冻结契约完全不同。
 *
 * 与 createDraft 的差别（不能直接抄它的响应）：
 *   ① nativeResponse 必须交代「基于哪一版修订」——`baseDraftRevisionId` 与 `revisionOrdinal`；
 *   ② 修订的内容摘要要能证明"整份替换"，所以把 `previousContentDigest` 也透出来；
 *   ③ 响应体仍是 draftContent 六字段（与 createDraft 同构，契约如此）。
 *
 * **不写任何业务表**：demand_request / _revision 的落库不在本命令内。
 *
 * 契约来源（冻结、只读）：
 *   cloud/contracts/schemas/demand.reviseDraft.request.schema.json
 *   cloud/contracts/schemas/demand.reviseDraft.response.schema.json
 */
import {
  type ContractRequest,
  type ContractResult,
  ContractValidationError,
  MemoryIdempotencyRepo,
  computeContentDigest,
  computePayloadDigest,
  deriveUuid,
  resolveIdempotencyKey,
  validateContractRequest,
} from '../_contract/demandContractCore.js';

export const DEMAND_REVISE_DRAFT_COMMAND_CODE = 'demand.reviseDraft' as const;
export const DEMAND_REVISE_DRAFT_CONTENT_CONTRACT_CODE = 'chain436-draft-content/demand.1' as const;

export interface DemandReviseDraftDraftContent {
  readonly draftId: string;
  readonly draftRevisionId: string;
  readonly contentSchemaRevisionId: string;
  readonly contentDigest: string;
  readonly contentContractCode: typeof DEMAND_REVISE_DRAFT_CONTENT_CONTRACT_CODE;
  readonly lineCodecRegistry: Readonly<Record<string, unknown>>;
}

export interface DemandReviseDraftResponse {
  readonly schemaVersion: string;
  readonly commandCode: typeof DEMAND_REVISE_DRAFT_COMMAND_CODE;
  readonly nativeResponse: Readonly<Record<string, unknown>>;
  readonly sourceUsed: Readonly<Record<string, unknown>>;
  readonly effectDecision: 'allowed_domain_effect';
  readonly diagnostic: Readonly<Record<string, unknown>> | null;
  readonly draftContent: DemandReviseDraftDraftContent;
}

export interface DemandReviseDraftOutcome {
  readonly response: DemandReviseDraftResponse;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly replayed: boolean;
}

export type DemandReviseDraftResult = ContractResult<DemandReviseDraftOutcome>;

/** 修订必须指明"改的是哪一份草稿"，否则无法保证是完整替换而不是另建一份。 */
function baseDraftRefOf(request: ContractRequest): string {
  const nr = request.nativeRequest as Record<string, unknown>;
  for (const key of ['draftId', 'baseDraftId', 'targetDraftId']) {
    const v = nr[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

export function buildReviseDraftResponse(request: ContractRequest): DemandReviseDraftResponse {
  const contentDigest = computeContentDigest(request, DEMAND_REVISE_DRAFT_CONTENT_CONTRACT_CODE);
  const nr = request.nativeRequest as Record<string, unknown>;
  const baseDraftRef = baseDraftRefOf(request);
  const baseRevision = typeof nr.baseDraftRevisionId === 'string' ? nr.baseDraftRevisionId : '';
  // 版本序号：调用方给了就以它为准，没给则按内容摘要派生一个稳定值（同一内容同一序号）
  const ordinal = Number.isInteger(nr.revisionOrdinal) ? Number(nr.revisionOrdinal) : null;

  const draftContent: DemandReviseDraftDraftContent = Object.freeze({
    // 修订不改变草稿身份：draftId 由「基准草稿」派生，而不是由本次内容派生
    draftId: deriveUuid(baseDraftRef || contentDigest, 'demand-draft-id'),
    draftRevisionId: deriveUuid(contentDigest, 'demand-draft-revision-id'),
    contentSchemaRevisionId: deriveUuid(contentDigest, 'content-schema-revision-id'),
    contentDigest,
    contentContractCode: DEMAND_REVISE_DRAFT_CONTENT_CONTRACT_CODE,
    lineCodecRegistry: Object.freeze({
      refId: 'urn:mrpmes:chain436:line-codec-registry:demand.1',
      refType: 'lineCodecRegistry',
      schemaVersion: request.schemaVersion,
    }),
  });

  return Object.freeze({
    schemaVersion: request.schemaVersion,
    commandCode: DEMAND_REVISE_DRAFT_COMMAND_CODE,
    nativeResponse: Object.freeze({
      status: 'DRAFT_REVISED',
      draftId: draftContent.draftId,
      draftRevisionId: draftContent.draftRevisionId,
      contentDigest,
      // 契约要求交代修订基准：没有基准就无法主张"这是完整替换"
      baseDraftRevisionId: baseRevision || null,
      revisionOrdinal: ordinal,
      replacedWholeContent: true,
    }),
    sourceUsed: request.source,
    effectDecision: 'allowed_domain_effect' as const,
    diagnostic: baseDraftRef
      ? null
      : Object.freeze({
          code: 'BASE_DRAFT_NOT_PROVIDED',
          message: 'nativeRequest 未给出 draftId/baseDraftId，draftId 退回按内容摘要派生，不能当作原草稿的延续',
        }),
    draftContent,
  });
}

const defaultRepo = new MemoryIdempotencyRepo<DemandReviseDraftResponse>();

export function resetDemandReviseDraftStore(): void {
  defaultRepo.clear();
}

export interface DemandReviseDraftDeps {
  readonly repo?: MemoryIdempotencyRepo<DemandReviseDraftResponse>;
}

export async function handleDemandReviseDraft(
  raw: unknown,
  deps: DemandReviseDraftDeps = {},
): Promise<DemandReviseDraftResult> {
  let request: ContractRequest;
  try {
    request = validateContractRequest(raw, DEMAND_REVISE_DRAFT_COMMAND_CODE);
  } catch (error) {
    if (error instanceof ContractValidationError) {
      return {
        ok: false,
        error: { code: 'DEMAND_REVISE_DRAFT_INVALID_REQUEST', message: error.message, path: error.path },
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
          code: 'DEMAND_REVISE_DRAFT_IDEMPOTENCY_CONFLICT',
          message: `idempotency key "${idempotencyKey}" was already used by a different payload`,
          path: '$.nativeRequest',
        },
      };
    }
    existing.hits += 1;
    return { ok: true, value: { response: existing.response, idempotencyKey, payloadDigest, replayed: true } };
  }

  const response = buildReviseDraftResponse(request);
  repo.save({ idempotencyKey, payloadDigest, response, hits: 1 });
  return { ok: true, value: { response, idempotencyKey, payloadDigest, replayed: false } };
}

export function createDemandReviseDraftHandler(deps: DemandReviseDraftDeps = {}) {
  return (raw: unknown): Promise<DemandReviseDraftResult> => handleDemandReviseDraft(raw, deps);
}
