import { describe, expect, it } from 'vitest';

import {
  ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION,
  adoptSupplierQuotation,
  createInMemoryAdoptionRepo,
  type AdoptionDeps,
  type AdoptSupplierQuotationRequest,
  type QuoteScopeState,
} from './purchase.adoptSupplierQuotation.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const POLICY_REVISION_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const STALE_POLICY_REVISION_ID = 'aaaaaaaa-0000-4000-8000-00000000000b';
const APPROVAL_BINDING_ID = 'aaaaaaaa-0000-4000-8000-000000000002';
const APPROVAL_DECISION_ID = 'aaaaaaaa-0000-4000-8000-000000000003';
const COMMERCIAL_REVISION_ID = 'aaaaaaaa-0000-4000-8000-000000000004';
const QUOTE_SCOPE_ID = 'aaaaaaaa-0000-4000-8000-000000000005';
const UNKNOWN_QUOTE_SCOPE_ID = 'aaaaaaaa-0000-4000-8000-00000000000c';
const PURCHASE_ORDER_ID = 'aaaaaaaa-0000-4000-8000-000000000006';
const PURCHASE_ORDER_LINE_ID = 'aaaaaaaa-0000-4000-8000-000000000007';
const QUOTE_ID = 'aaaaaaaa-0000-4000-8000-000000000008';
const OTHER_QUOTE_ID = 'aaaaaaaa-0000-4000-8000-000000000009';
const FOREIGN_QUOTE_ID = 'aaaaaaaa-0000-4000-8000-00000000000a';

function buildScopeState(overrides: Partial<QuoteScopeState> = {}): QuoteScopeState {
  const base: QuoteScopeState = {
    quoteScopeId: QUOTE_SCOPE_ID,
    purchaseOrderId: PURCHASE_ORDER_ID,
    purchaseOrderLineId: PURCHASE_ORDER_LINE_ID,
    policyRevisionId: POLICY_REVISION_ID,
    approvalBindingId: APPROVAL_BINDING_ID,
    activeApprovalDecisionId: APPROVAL_DECISION_ID,
    commercialRevisionId: COMMERCIAL_REVISION_ID,
    quoteIds: [QUOTE_ID, OTHER_QUOTE_ID],
    adoptedQuoteId: null,
  };
  return { ...base, ...overrides };
}

function buildRequest(
  overrides: Partial<AdoptSupplierQuotationRequest> = {},
): AdoptSupplierQuotationRequest {
  const base: AdoptSupplierQuotationRequest = {
    schemaVersion: ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION,
    idempotencyKey: 'idem-key-1',
    policyRevisionId: POLICY_REVISION_ID,
    sourceContext: { id: 'source-context-1' },
    reason: 'single sourced quotation approved by procurement board',
    approvalBindingId: APPROVAL_BINDING_ID,
    purchaseOrder: { id: PURCHASE_ORDER_ID },
    purchaseOrderLine: { id: PURCHASE_ORDER_LINE_ID },
    quote: { id: QUOTE_ID },
    quoteScopeId: QUOTE_SCOPE_ID,
    activeApprovalDecisionId: APPROVAL_DECISION_ID,
    expectedCommercialRevisionId: COMMERCIAL_REVISION_ID,
    pricingQuantity: '12.5',
    targetScope: { id: 'target-scope-1' },
    commercialImpact: { id: 'commercial-impact-1' },
  };
  return { ...base, ...overrides };
}

interface Harness {
  readonly repo: ReturnType<typeof createInMemoryAdoptionRepo>;
  readonly deps: AdoptionDeps;
}

function createHarness(seed: readonly QuoteScopeState[] = [buildScopeState()]): Harness {
  const repo = createInMemoryAdoptionRepo(seed);
  let sequence = 0;
  const deps: AdoptionDeps = {
    repo,
    now: () => new Date('2024-05-01T10:00:00.000Z'),
    newId: () => `bbbbbbbb-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`,
  };
  return { repo, deps };
}

function omit<T extends object>(source: T, key: keyof T): Record<string, unknown> {
  const clone: Record<string, unknown> = {};
  const target = String(key);
  for (const [entryKey, entryValue] of Object.entries(source as Record<string, unknown>)) {
    if (entryKey !== target) {
      clone[entryKey] = entryValue;
    }
  }
  return clone;
}

describe('purchase.adoptSupplierQuotation', () => {
  it('adopts the quotation and returns a receipt that matches the frozen response schema', async () => {
    const { repo, deps } = createHarness();

    const result = await adoptSupplierQuotation(buildRequest(), deps);
    if (!result.ok) {
      throw new Error(`expected success, received ${result.error.code}: ${result.error.message}`);
    }
    const response = result.value;

    expect(Object.keys(response).sort()).toEqual([
      'completedAt',
      'receiptId',
      'replayed',
      'result',
      'schemaVersion',
      'snapshotId',
    ]);
    expect(response.schemaVersion).toBe(ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.snapshotId).toMatch(UUID_PATTERN);
    expect(response.completedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(response.replayed).toBe(false);
    expect(response.result.quoteScopeId).toBe(QUOTE_SCOPE_ID);
    expect(response.result.quoteId).toBe(QUOTE_ID);
    expect(response.result.purchaseOrderLineId).toBe(PURCHASE_ORDER_LINE_ID);
    expect(response.result.previousCommercialRevisionId).toBe(COMMERCIAL_REVISION_ID);
    expect(response.result.commercialRevisionId).toMatch(UUID_PATTERN);
    expect(response.result.commercialRevisionId).not.toBe(COMMERCIAL_REVISION_ID);
    expect(response.result.pricingQuantity).toBe('12.5');
    expect(repo.commitments).toHaveLength(1);
    expect((await repo.scopeState(QUOTE_SCOPE_ID))?.adoptedQuoteId).toBe(QUOTE_ID);
    expect((await repo.scopeState(QUOTE_SCOPE_ID))?.commercialRevisionId).toBe(
      response.result.commercialRevisionId,
    );
  });

  it('rejects payloads that violate the frozen request schema with INVALID_REQUEST', async () => {
    const { repo, deps } = createHarness();
    const cases: Array<{ label: string; body: unknown; path: string }> = [
      { label: 'missing reason', body: omit(buildRequest(), 'reason'), path: 'reason' },
      {
        label: 'zero pricing quantity',
        body: { ...buildRequest(), pricingQuantity: '0.000' },
        path: 'pricingQuantity',
      },
      {
        label: 'malformed uuid',
        body: { ...buildRequest(), quoteScopeId: 'not-a-uuid' },
        path: 'quoteScopeId',
      },
      {
        label: 'unknown property',
        body: { ...buildRequest(), unexpectedField: true },
        path: 'unexpectedField',
      },
      {
        label: 'empty idempotency key',
        body: { ...buildRequest(), idempotencyKey: '' },
        path: 'idempotencyKey',
      },
      {
        label: 'wrong schemaVersion',
        body: { ...buildRequest(), schemaVersion: 'u20-legacy' },
        path: 'schemaVersion',
      },
      { label: 'null quote ref', body: { ...buildRequest(), quote: null }, path: 'quote' },
    ];

    for (const testCase of cases) {
      const result = await adoptSupplierQuotation(testCase.body, deps);
      if (result.ok) {
        throw new Error(`expected ${testCase.label} to be rejected`);
      }
      expect(result.error.code).toBe('INVALID_REQUEST');
      expect(result.error.status).toBe(400);
      const errors = (result.error.details?.['errors'] ?? []) as Array<{ path: string }>;
      expect(errors.map((fieldError) => fieldError.path)).toContain(testCase.path);
    }

    expect(repo.commitments).toHaveLength(0);
  });

  it('replays the identical receipt for a repeated idempotent submission', async () => {
    const { repo, deps } = createHarness();

    const first = await adoptSupplierQuotation(buildRequest(), deps);
    const second = await adoptSupplierQuotation(buildRequest(), deps);

    if (!first.ok || !second.ok) {
      throw new Error('expected both submissions to succeed');
    }
    expect(second.value).toEqual(first.value);
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.snapshotId).toBe(first.value.snapshotId);
    expect(repo.records.size).toBe(1);
    expect(repo.commitments).toHaveLength(1);
  });

  it('rejects the same idempotency key used with a different payload', async () => {
    const { repo, deps } = createHarness();

    const first = await adoptSupplierQuotation(buildRequest(), deps);
    if (!first.ok) {
      throw new Error('seed submission must succeed');
    }
    const conflict = await adoptSupplierQuotation(buildRequest({ pricingQuantity: '13' }), deps);

    if (conflict.ok) {
      throw new Error('expected IDEMPOTENCY_CONFLICT');
    }
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.error.status).toBe(409);
    expect(repo.commitments).toHaveLength(1);
  });

  it('rejects a stale policy revision', async () => {
    const { deps } = createHarness();

    const result = await adoptSupplierQuotation(
      buildRequest({ policyRevisionId: STALE_POLICY_REVISION_ID }),
      deps,
    );

    if (result.ok) {
      throw new Error('expected POLICY_REVISION_MISMATCH');
    }
    expect(result.error.code).toBe('POLICY_REVISION_MISMATCH');
    expect(result.error.status).toBe(409);
  });

  it('rejects an optimistic-concurrency mismatch on the commercial revision', async () => {
    const { deps } = createHarness();

    const result = await adoptSupplierQuotation(
      buildRequest({ expectedCommercialRevisionId: null }),
      deps,
    );

    if (result.ok) {
      throw new Error('expected COMMERCIAL_REVISION_CONFLICT');
    }
    expect(result.error.code).toBe('COMMERCIAL_REVISION_CONFLICT');
    expect(result.error.details?.['currentCommercialRevisionId']).toBe(COMMERCIAL_REVISION_ID);
  });

  it('rejects a quote that is not part of the quote scope', async () => {
    const { deps } = createHarness();

    const result = await adoptSupplierQuotation(buildRequest({ quote: { id: FOREIGN_QUOTE_ID } }), deps);

    if (result.ok) {
      throw new Error('expected QUOTE_NOT_IN_SCOPE');
    }
    expect(result.error.code).toBe('QUOTE_NOT_IN_SCOPE');
    expect(result.error.status).toBe(409);
  });

  it('rejects a quote that is already adopted in the scope', async () => {
    const { deps } = createHarness([buildScopeState({ adoptedQuoteId: QUOTE_ID })]);

    const result = await adoptSupplierQuotation(buildRequest(), deps);

    if (result.ok) {
      throw new Error('expected QUOTE_ALREADY_ADOPTED');
    }
    expect(result.error.code).toBe('QUOTE_ALREADY_ADOPTED');
  });

  it('returns 404 when the quote scope does not exist', async () => {
    const { repo, deps } = createHarness();

    const result = await adoptSupplierQuotation(
      buildRequest({ quoteScopeId: UNKNOWN_QUOTE_SCOPE_ID }),
      deps,
    );

    if (result.ok) {
      throw new Error('expected QUOTE_SCOPE_NOT_FOUND');
    }
    expect(result.error.code).toBe('QUOTE_SCOPE_NOT_FOUND');
    expect(result.error.status).toBe(404);
    expect(repo.commitments).toHaveLength(0);
  });
});
