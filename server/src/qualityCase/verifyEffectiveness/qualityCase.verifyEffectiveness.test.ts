import { describe, it, expect, beforeEach } from 'vitest';
import {
  qualityCaseVerifyEffectivenessHandler,
  VerifyEffectivenessService,
  type HandlerDeps,
  type QualityCaseRecord,
  type VerifyEffectivenessResponse,
  type IdempotencyStore,
  type QualityCaseRepo,
} from './qualityCase.verifyEffectiveness.handler.js';

class InMemoryRepo implements QualityCaseRepo {
  private store = new Map<string, QualityCaseRecord>();
  constructor(seed: QualityCaseRecord[]) {
    for (const r of seed) this.store.set(r.caseId, { ...r });
  }
  async findById(caseId: string): Promise<QualityCaseRecord | null> {
    const r = this.store.get(caseId);
    return r ? { ...r } : null;
  }
  async saveVerification(record: QualityCaseRecord): Promise<void> {
    this.store.set(record.caseId, { ...record });
  }
  snapshot(caseId: string): QualityCaseRecord | undefined {
    const r = this.store.get(caseId);
    return r ? { ...r } : undefined;
  }
}

class InMemoryIdempotency implements IdempotencyStore {
  private store = new Map<string, VerifyEffectivenessResponse>();
  async get(key: string): Promise<VerifyEffectivenessResponse | null> {
    const v = this.store.get(key);
    return v ? { ...v } : null;
  }
  async put(key: string, value: VerifyEffectivenessResponse): Promise<void> {
    this.store.set(key, { ...value });
  }
}

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function buildDeps(seed: QualityCaseRecord[]): { deps: HandlerDeps; repo: InMemoryRepo } {
  const repo = new InMemoryRepo(seed);
  const deps: HandlerDeps = {
    repo,
    idempotency: new InMemoryIdempotency(),
    clock: { now: () => FIXED_NOW },
  };
  return { deps, repo };
}

const OPEN_CASE: QualityCaseRecord = {
  caseId: 'qc-001',
  status: 'OPEN',
  effectivenessScore: null,
  verifiedAt: null,
  operatorId: null,
};

describe('qualityCase.verifyEffectiveness handler', () => {
  let deps: HandlerDeps;
  let repo: InMemoryRepo;

  beforeEach(() => {
    const built = buildDeps([{ ...OPEN_CASE }]);
    deps = built.deps;
    repo = built.repo;
  });

  it('verifies effectiveness on the happy path and persists state', async () => {
    const result = await qualityCaseVerifyEffectivenessHandler(
      { caseId: 'qc-001', operatorId: 'u-42', effectivenessScore: 85 },
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('VERIFIED_EFFECTIVE');
    expect(result.value.effectivenessScore).toBe(85);
    expect(result.value.verifiedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);

    const persisted = repo.snapshot('qc-001');
    expect(persisted?.status).toBe('VERIFIED');
    expect(persisted?.operatorId).toBe('u-42');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const badScore = await qualityCaseVerifyEffectivenessHandler(
      { caseId: 'qc-001', operatorId: 'u-42', effectivenessScore: 150 },
      deps,
    );
    expect(badScore.ok).toBe(false);
    if (!badScore.ok) expect(badScore.error.code).toBe('INVALID_ARGUMENT');

    const missingCase = await qualityCaseVerifyEffectivenessHandler(
      { operatorId: 'u-42', effectivenessScore: 50 },
      deps,
    );
    expect(missingCase.ok).toBe(false);
    if (!missingCase.ok) expect(missingCase.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await qualityCaseVerifyEffectivenessHandler(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission with the same idempotency key', async () => {
    const payload = {
      caseId: 'qc-001',
      operatorId: 'u-42',
      effectivenessScore: 30,
      idempotencyKey: 'idem-abc',
    };
    const first = await qualityCaseVerifyEffectivenessHandler(payload, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotentReplay).toBe(false);

    const second = await qualityCaseVerifyEffectivenessHandler(payload, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.status).toBe(first.value.status);
    expect(second.value.verifiedAt).toBe(first.value.verifiedAt);
  });

  it('returns CASE_NOT_FOUND for unknown case and CASE_STATE_CONFLICT for already verified', async () => {
    const notFound = await qualityCaseVerifyEffectivenessHandler(
      { caseId: 'missing', operatorId: 'u-42', effectivenessScore: 70 },
      deps,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('CASE_NOT_FOUND');

    const verifiedDeps = buildDeps([
      { ...OPEN_CASE, status: 'VERIFIED', effectivenessScore: 90, verifiedAt: FIXED_NOW.toISOString(), operatorId: 'u-1' },
    ]).deps;
    const conflict = await qualityCaseVerifyEffectivenessHandler(
      { caseId: 'qc-001', operatorId: 'u-42', effectivenessScore: 70 },
      verifiedDeps,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('CASE_STATE_CONFLICT');
  });

  it('service marks low scores as VERIFIED_INEFFECTIVE', async () => {
    const service = new VerifyEffectivenessService(deps);
    const result = await service.execute({ caseId: 'qc-001', operatorId: 'u-7', effectivenessScore: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('VERIFIED_INEFFECTIVE');
  });
});
