import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryDraftRepository,
  PURPOSE_CODE,
  SCHEMA_VERSION,
  createDraft,
  createDraftHandler,
  incrementVersion,
  type CreateDraftDeps,
} from './simulation.profileRegistration.createDraft.handler.js';

const SOURCE_PACKAGE_REVISION_ID = '6c1c1a7e-6d1e-4f2b-8a2f-1f2c3d4e5f60';
const PUBLISHER_KEY_REVISION_ID = '7d2d2b8f-7e2f-4a3c-9b3a-2a3d4e5f6a71';
const PUBLISHER_KEY_CONTROL_ID = '8e3e3c90-8f3a-4b4d-8c4b-3b4e5f6a7b82';
const DRAFT_POLICY_REVISION_ID = '9f4f4da1-9a4b-4c5e-9d5c-4c5f6a7b8c93';
const SOURCE_EVIDENCE_REVISION_ID = 'a05050eb-2b5c-4d6f-8e6d-5d6a7b8c9da4';
const LEGAL_ENTITY_ID = 'b16161fc-3c6d-4e70-9f7e-6e7b8c9daeb5';
const SITE_ID = 'c27272ad-4d7e-4f81-8a8f-7f8c9daebfc6';
const BYTE_DIGEST = 'a3f1'.repeat(16);

function makeRequest(idempotencyKey = 'idem-key-1'): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate: '2025-01-15',
    reason: 'create simulation governance profile registration draft',
    payload: {
      sourcePackageRevisionId: SOURCE_PACKAGE_REVISION_ID,
      sourcePackageByteDigest: BYTE_DIGEST,
      publisherKeyRevisionId: PUBLISHER_KEY_REVISION_ID,
      publisherKeyControl: { id: PUBLISHER_KEY_CONTROL_ID, expectedVersion: '41' },
      scope: {
        legalEntityIds: [LEGAL_ENTITY_ID],
        siteIds: [SITE_ID],
        purposeCode: PURPOSE_CODE,
      },
      draftPolicyRevisionId: DRAFT_POLICY_REVISION_ID,
      sourceEvidenceRevisionIds: [SOURCE_EVIDENCE_REVISION_ID],
    },
  };
}

function mutated(edit: (request: Record<string, unknown>) => void): Record<string, unknown> {
  const request = makeRequest();
  edit(request);
  return request;
}

function makeDeps(
  nowIso = '2025-01-15T08:00:00.000Z',
): { deps: CreateDraftDeps; repo: InMemoryDraftRepository } {
  const repo = new InMemoryDraftRepository();
  const deps: CreateDraftDeps = {
    repo,
    now: () => new Date(nowIso),
    newId: () => randomUUID(),
  };
  return { deps, repo };
}

function payloadOf(request: Record<string, unknown>): Record<string, unknown> {
  return request.payload as Record<string, unknown>;
}

function scopeOf(request: Record<string, unknown>): Record<string, unknown> {
  return payloadOf(request).scope as Record<string, unknown>;
}

function controlOf(request: Record<string, unknown>): Record<string, unknown> {
  return payloadOf(request).publisherKeyControl as Record<string, unknown>;
}

describe('simulation.profileRegistration.createDraft', () => {
  it('creates a domain_draft receipt and bumps the CAS version (happy path)', async () => {
    const { deps, repo } = makeDeps();

    const response = await createDraft(makeRequest(), deps);

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.idempotencyKey).toBe('idem-key-1');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-01-15T08:00:00.000Z');
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const affected = response.receipt.affectedObjects[0]!;
    expect(affected.objectType).toBe('domain_draft');
    expect(affected.revisionRef.kind).toBe('cas');
    expect(affected.revisionRef.committedVersion).toBe('42');
    expect(affected.objectId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.receipt.receiptId).toMatch(/^[0-9a-f-]{36}$/);

    expect(repo.size()).toBe(1);
  });

  it('rejects invalid requests with INVALID_REQUEST / http 400', async () => {
    const { deps, repo } = makeDeps();

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['missing schemaVersion', mutated((r) => { delete r.schemaVersion; })],
      ['wrong schemaVersion', mutated((r) => { r.schemaVersion = 'other.version'; })],
      ['empty reason', mutated((r) => { r.reason = ''; })],
      ['impossible businessDate', mutated((r) => { r.businessDate = '2025-02-30'; })],
      ['malformed businessDate', mutated((r) => { r.businessDate = '15/01/2025'; })],
      ['short idempotencyKey', mutated((r) => { r.idempotencyKey = ''; })],
      ['unexpected root property', mutated((r) => { r.extra = true; })],
      ['bad byte digest', mutated((r) => { payloadOf(r).sourcePackageByteDigest = 'XYZ'; })],
      ['non-uuid source package revision', mutated((r) => { payloadOf(r).sourcePackageRevisionId = 'not-a-uuid'; })],
      ['unexpected payload property', mutated((r) => { payloadOf(r).extra = 1; })],
      ['empty legalEntityIds', mutated((r) => { scopeOf(r).legalEntityIds = []; })],
      ['wrong purposeCode', mutated((r) => { scopeOf(r).purposeCode = 'other_purpose'; })],
      ['leading-zero expectedVersion', mutated((r) => { controlOf(r).expectedVersion = '007'; })],
      ['non numeric expectedVersion', mutated((r) => { controlOf(r).expectedVersion = 'v1'; })],
      ['empty sourceEvidenceRevisionIds', mutated((r) => { payloadOf(r).sourceEvidenceRevisionIds = []; })],
    ];

    for (const [label, request] of invalidCases) {
      await expect(createDraft(request, deps), label).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
        httpStatus: 400,
      });
    }

    const handlerResult = await createDraftHandler(
      mutated((r) => { r.reason = ''; }),
      deps,
    );
    expect(handlerResult.ok).toBe(false);
    expect(handlerResult.status).toBe(400);
    if (!handlerResult.ok) {
      expect(handlerResult.body.error.code).toBe('INVALID_REQUEST');
    }

    // nothing was persisted by any of the rejected calls
    expect(repo.size()).toBe(0);
  });

  it('replays a duplicate submission idempotently without a second CAS bump', async () => {
    const { deps, repo } = makeDeps();

    const first = await createDraft(makeRequest(), deps);
    const second = await createDraft(makeRequest(), deps);
    const third = await createDraft(makeRequest(), deps);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(third.receipt.replayed).toBe(true);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(third.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.affectedObjects[0]!.objectId).toBe(first.receipt.affectedObjects[0]!.objectId);
    expect(second.receipt.affectedObjects[0]!.revisionRef.committedVersion).toBe('42');
    expect(third.receipt.affectedObjects[0]!.revisionRef.committedVersion).toBe('42');
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);

    expect(repo.size()).toBe(1);
  });

  it('rejects reuse of an idempotency key with a different payload (IDEMPOTENCY_CONFLICT)', async () => {
    const { deps, repo } = makeDeps();

    await createDraft(makeRequest(), deps);

    const conflicting = makeRequest();
    conflicting.reason = 'a completely different reason';

    await expect(createDraft(conflicting, deps)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      httpStatus: 409,
    });

    const handlerResult = await createDraftHandler(conflicting, deps);
    expect(handlerResult.ok).toBe(false);
    expect(handlerResult.status).toBe(409);
    if (!handlerResult.ok) {
      expect(handlerResult.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }

    expect(repo.size()).toBe(1);
  });

  it('rejects a CAS version bump beyond BIGINT max (VERSION_OVERFLOW)', async () => {
    const { deps, repo } = makeDeps();

    const request = mutated((r) => {
      controlOf(r).expectedVersion = '9223372036854775807';
    });

    await expect(createDraft(request, deps)).rejects.toMatchObject({
      code: 'VERSION_OVERFLOW',
      httpStatus: 409,
    });

    expect(repo.size()).toBe(0);
    expect(incrementVersion('9223372036854775806')).toBe('9223372036854775807');
  });
});
