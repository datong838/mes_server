import { randomUUID } from 'node:crypto';

export type ImprovementVerifyStatus = 'verified' | 'rejected';

export interface ImprovementVerifyRequest {
  improvementId: string;
  verifierId: string;
  decision: ImprovementVerifyStatus;
  comment?: string;
  idempotencyKey: string;
}

export interface ImprovementVerifyResponse {
  verificationId: string;
  improvementId: string;
  verifierId: string;
  decision: ImprovementVerifyStatus;
  comment: string | null;
  verifiedAt: string;
  idempotent: boolean;
}

export type ImprovementVerifyErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IMPROVEMENT_NOT_FOUND'
  | 'ALREADY_VERIFIED'
  | 'IDEMPOTENCY_CONFLICT';

export interface ImprovementVerifyError {
  code: ImprovementVerifyErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ImprovementVerifyResult =
  | { ok: true; value: ImprovementVerifyResponse }
  | { ok: false; error: ImprovementVerifyError };

export interface ImprovementRecord {
  improvementId: string;
  status: 'pending' | 'verified' | 'rejected';
}

export interface VerificationRecord {
  verificationId: string;
  improvementId: string;
  verifierId: string;
  decision: ImprovementVerifyStatus;
  comment: string | null;
  verifiedAt: string;
  idempotencyKey: string;
}

export interface ImprovementVerifyRepo {
  findImprovement(improvementId: string): Promise<ImprovementRecord | null>;
  findVerificationByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<VerificationRecord | null>;
  saveVerification(record: VerificationRecord): Promise<void>;
  updateImprovementStatus(
    improvementId: string,
    status: 'verified' | 'rejected',
  ): Promise<void>;
}

export interface ImprovementVerifyDeps {
  repo: ImprovementVerifyRepo;
  now?: () => Date;
  newId?: () => string;
}

const DECISIONS: readonly ImprovementVerifyStatus[] = ['verified', 'rejected'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown):
  | { ok: true; value: ImprovementVerifyRequest }
  | { ok: false; error: ImprovementVerifyError } {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const issues: string[] = [];

  if (!isNonEmptyString(raw.improvementId)) {
    issues.push('improvementId must be a non-empty string');
  }
  if (!isNonEmptyString(raw.verifierId)) {
    issues.push('verifierId must be a non-empty string');
  }
  if (
    typeof raw.decision !== 'string' ||
    !DECISIONS.includes(raw.decision as ImprovementVerifyStatus)
  ) {
    issues.push('decision must be one of verified|rejected');
  }
  if (raw.comment !== undefined && raw.comment !== null && typeof raw.comment !== 'string') {
    issues.push('comment must be a string when provided');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    issues.push('idempotencyKey must be a non-empty string');
  }

  if (issues.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'invalid improvement.verify request',
        details: { issues },
      },
    };
  }

  const comment =
    typeof raw.comment === 'string' && raw.comment.trim().length > 0
      ? raw.comment.trim()
      : undefined;

  return {
    ok: true,
    value: {
      improvementId: (raw.improvementId as string).trim(),
      verifierId: (raw.verifierId as string).trim(),
      decision: raw.decision as ImprovementVerifyStatus,
      comment,
      idempotencyKey: (raw.idempotencyKey as string).trim(),
    },
  };
}

function toResponse(record: VerificationRecord, idempotent: boolean): ImprovementVerifyResponse {
  return {
    verificationId: record.verificationId,
    improvementId: record.improvementId,
    verifierId: record.verifierId,
    decision: record.decision,
    comment: record.comment,
    verifiedAt: record.verifiedAt,
    idempotent,
  };
}

export async function handleImprovementVerify(
  input: unknown,
  deps: ImprovementVerifyDeps,
): Promise<ImprovementVerifyResult> {
  const parsed = validateRequest(input);
  if (!parsed.ok) {
    return parsed;
  }
  const req = parsed.value;

  const existing = await deps.repo.findVerificationByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    if (
      existing.improvementId !== req.improvementId ||
      existing.verifierId !== req.verifierId ||
      existing.decision !== req.decision
    ) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used with different payload',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, value: toResponse(existing, true) };
  }

  const improvement = await deps.repo.findImprovement(req.improvementId);
  if (!improvement) {
    return {
      ok: false,
      error: {
        code: 'IMPROVEMENT_NOT_FOUND',
        message: 'improvement not found',
        details: { improvementId: req.improvementId },
      },
    };
  }
  if (improvement.status !== 'pending') {
    return {
      ok: false,
      error: {
        code: 'ALREADY_VERIFIED',
        message: 'improvement already verified',
        details: { improvementId: req.improvementId, status: improvement.status },
      },
    };
  }

  const now = deps.now ? deps.now() : new Date();
  const newId = deps.newId ?? (() => randomUUID());
  const record: VerificationRecord = {
    verificationId: newId(),
    improvementId: req.improvementId,
    verifierId: req.verifierId,
    decision: req.decision,
    comment: req.comment ?? null,
    verifiedAt: now.toISOString(),
    idempotencyKey: req.idempotencyKey,
  };

  await deps.repo.saveVerification(record);
  await deps.repo.updateImprovementStatus(req.improvementId, req.decision);

  return { ok: true, value: toResponse(record, false) };
}
