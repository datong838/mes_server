/**
 * demand.authorizeDraft —— 按原批准把草稿转成正式需求（**契约形状**实现，2026-12-10）
 *
 * 替换原普通 DTO 实现（demandId/operatorId/remark → DemandRecord）：字段与冻结契约完全不同。
 *
 * 响应**没有** draftContent（六字段：schemaVersion / commandCode / nativeResponse / sourceUsed /
 * effectDecision / diagnostic）——所以不能照抄 createDraft 的响应，这是它与 reviseDraft 的关键差别。
 *
 * 业务含义：授权成立后才有"正式需求"。所以 nativeResponse 必须给出 formalDemandRef 与
 * 草稿→正式的映射摘要，方便后续 convertToOrder 核对"我转的是哪一版"。
 *
 * **不写任何业务表**：demand_request 的落库不在本命令内。
 *
 * 契约来源（冻结、只读）：
 *   cloud/contracts/schemas/demand.authorizeDraft.request.schema.json
 *   cloud/contracts/schemas/demand.authorizeDraft.response.schema.json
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

export const DEMAND_AUTHORIZE_DRAFT_COMMAND_CODE = 'demand.authorizeDraft' as const;

export interface DemandAuthorizeDraftResponse {
  readonly schemaVersion: string;
  readonly commandCode: typeof DEMAND_AUTHORIZE_DRAFT_COMMAND_CODE;
  readonly nativeResponse: Readonly<Record<string, unknown>>;
  readonly sourceUsed: Readonly<Record<string, unknown>>;
  readonly effectDecision: 'allowed_domain_effect';
  readonly diagnostic: Readonly<Record<string, unknown>> | null;
}

export interface DemandAuthorizeDraftOutcome {
  readonly response: DemandAuthorizeDraftResponse;
  readonly idempotencyKey: string;
  readonly payloadDigest: string;
  readonly replayed: boolean;
}

export type DemandAuthorizeDraftResult = ContractResult<DemandAuthorizeDraftOutcome>;

function draftRefOf(request: ContractRequest): string {
  const nr = request.nativeRequest as Record<string, unknown>;
  for (const key of ['draftId', 'draftRevisionId', 'demandDraftId']) {
    const v = nr[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

function approvalRefOf(request: ContractRequest): string {
  const g = request.guard as Record<string, unknown>;
  for (const key of ['approvalRef', 'approvalId', 'approvalDigest']) {
    const v = g[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return '';
}

export function buildAuthorizeDraftResponse(request: ContractRequest): DemandAuthorizeDraftResponse {
  const draftRef = draftRefOf(request);
  const approvalRef = approvalRefOf(request);
  // 正式需求标识由「草稿 + 批准依据 + 内容」共同派生：换批准依据就是另一份授权结果
  const authorizeDigest = sha256Hex({
    draftRef,
    approvalRef,
    businessIntent: request.businessIntent,
    nativeRequest: canonicalStringify(request.nativeRequest),
  });
  const missing: string[] = [];
  if (!draftRef) missing.push('draftId');
  if (!approvalRef) missing.push('guard.approvalRef');

  return Object.freeze({
    schemaVersion: request.schemaVersion,
    commandCode: DEMAND_AUTHORIZE_DRAFT_COMMAND_CODE,
    nativeResponse: Object.freeze({
      status: missing.length ? 'AUTHORIZED_WITH_DIAGNOSTIC' : 'DEMAND_AUTHORIZED',
      formalDemandRef: deriveUuid(authorizeDigest, 'formal-demand-ref'),
      authorizeDigest,
      // 草稿→正式的映射摘要：convertToOrder 用它核对"转的是不是这一版"
      draftToDemandMappingDigest: sha256Hex({ draftRef, authorizeDigest }),
      draftRef: draftRef || null,
      approvalRef: approvalRef || null,
    }),
    sourceUsed: request.source,
    effectDecision: 'allowed_domain_effect' as const,
    diagnostic: missing.length
      ? Object.freeze({
          code: 'AUTHORIZE_BASIS_INCOMPLETE',
          message: `缺少授权依据：${missing.join(' / ')}；formalDemandRef 仍由现有输入派生，不能当作完整授权`,
        })
      : null,
  });
}

const defaultRepo = new MemoryIdempotencyRepo<DemandAuthorizeDraftResponse>();

export function resetDemandAuthorizeDraftStore(): void {
  defaultRepo.clear();
}

export interface DemandAuthorizeDraftDeps {
  readonly repo?: MemoryIdempotencyRepo<DemandAuthorizeDraftResponse>;
}

export async function handleDemandAuthorizeDraft(
  raw: unknown,
  deps: DemandAuthorizeDraftDeps = {},
): Promise<DemandAuthorizeDraftResult> {
  let request: ContractRequest;
  try {
    request = validateContractRequest(raw, DEMAND_AUTHORIZE_DRAFT_COMMAND_CODE);
  } catch (error) {
    if (error instanceof ContractValidationError) {
      return {
        ok: false,
        error: { code: 'DEMAND_AUTHORIZE_DRAFT_INVALID_REQUEST', message: error.message, path: error.path },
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
          code: 'DEMAND_AUTHORIZE_DRAFT_IDEMPOTENCY_CONFLICT',
          message: `idempotency key "${idempotencyKey}" was already used by a different payload`,
          path: '$.nativeRequest',
        },
      };
    }
    existing.hits += 1;
    return { ok: true, value: { response: existing.response, idempotencyKey, payloadDigest, replayed: true } };
  }

  const response = buildAuthorizeDraftResponse(request);
  repo.save({ idempotencyKey, payloadDigest, response, hits: 1 });
  return { ok: true, value: { response, idempotencyKey, payloadDigest, replayed: false } };
}

export function createDemandAuthorizeDraftHandler(deps: DemandAuthorizeDraftDeps = {}) {
  return (raw: unknown): Promise<DemandAuthorizeDraftResult> => handleDemandAuthorizeDraft(raw, deps);
}
