import { describe, expect, it } from 'vitest';
import {
  InMemoryImportPreviewRepo,
  createImportPreviewHandler,
  type ImportPreviewRequest,
} from './demand.importPreview.handler.js';

function makeRequest(overrides: Partial<ImportPreviewRequest> = {}): ImportPreviewRequest {
  return {
    tenantId: 'tenant-1',
    fileName: 'demand-2024.xlsx',
    idempotencyKey: 'idem-1',
    rows: [
      { rowNo: 1, demandNo: 'D-001', title: 'Widget', quantity: 10, unit: 'pcs', dueDate: '2024-06-01' },
      { rowNo: 2, demandNo: 'D-002', title: 'Gadget', quantity: 5, unit: 'box', dueDate: '2024-06-02' },
    ],
    ...overrides,
  };
}

describe('demand.importPreview handler', () => {
  it('returns a preview for valid rows', () => {
    const handler = createImportPreviewHandler(new InMemoryImportPreviewRepo());
    const result = handler(makeRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.totalRows).toBe(2);
    expect(result.data.validRows).toBe(2);
    expect(result.data.invalidRows).toBe(0);
    expect(result.data.issues).toHaveLength(0);
    expect(result.data.accepted).toHaveLength(2);
    expect(result.data.idempotentReplay).toBe(false);
  });

  it('reports row-level issues for invalid rows', () => {
    const handler = createImportPreviewHandler(new InMemoryImportPreviewRepo());
    const result = handler(
      makeRequest({
        rows: [
          { rowNo: 1, demandNo: '', title: '', quantity: -1, unit: '', dueDate: 'bad-date' },
          { rowNo: 2, demandNo: 'D-002', title: 'Gadget', quantity: 5, unit: 'box', dueDate: '2024-06-02' },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.validRows).toBe(1);
    expect(result.data.invalidRows).toBe(1);
    expect(result.data.issues.length).toBeGreaterThanOrEqual(5);
    expect(result.data.accepted.map((r) => r.demandNo)).toEqual(['D-002']);
  });

  it('rejects invalid arguments', () => {
    const handler = createImportPreviewHandler(new InMemoryImportPreviewRepo());
    const bad = handler({ tenantId: '', fileName: '', idempotencyKey: '', rows: [] });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe('INVALID_ARGUMENT');

    const notObject = handler('nope');
    expect(notObject.ok).toBe(false);

    const emptyRows = handler(makeRequest({ rows: [] }));
    expect(emptyRows.ok).toBe(false);
    if (emptyRows.ok) return;
    expect(emptyRows.code).toBe('EMPTY_ROWS');
  });

  it('replays idempotently for the same idempotency key', () => {
    const handler = createImportPreviewHandler(new InMemoryImportPreviewRepo());
    const first = handler(makeRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = handler(makeRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.previewId).toBe(first.data.previewId);
    expect(second.data.idempotentReplay).toBe(true);
  });
});
