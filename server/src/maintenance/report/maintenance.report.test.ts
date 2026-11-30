import { describe, expect, it } from 'vitest';

import {
  InMemoryMaintenanceReportRepo,
  MaintenanceReportHandler,
  maintenanceReport,
  type MaintenanceReportError,
  type MaintenanceReportResponse,
} from './maintenance.report.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function makeHandler(): MaintenanceReportHandler {
  let counter = 0;
  return new MaintenanceReportHandler({
    repo: new InMemoryMaintenanceReportRepo(),
    now: () => FIXED_NOW,
    newId: () => `report-${++counter}`,
  });
}

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    assetId: 'asset-001',
    workOrderId: 'wo-001',
    reportedBy: 'tech-42',
    reportedAt: '2024-04-30T08:15:00.000Z',
    summary: 'Replaced worn bearing',
    details: 'Bearing replaced and lubricated.',
    status: 'submitted',
    ...overrides,
  };
}

describe('maintenance.report handler', () => {
  it('creates a report on the happy path', async () => {
    const handler = makeHandler();
    const result = await handler.handle(validInput());

    expect(result.ok).toBe(true);
    const success = result as MaintenanceReportResponse;
    expect(success.idempotentReplay).toBe(false);
    expect(success.report.reportId).toBe('report-1');
    expect(success.report.assetId).toBe('asset-001');
    expect(success.report.workOrderId).toBe('wo-001');
    expect(success.report.status).toBe('submitted');
    expect(success.report.createdAt).toBe(FIXED_NOW.toISOString());
    expect(success.report.updatedAt).toBe(FIXED_NOW.toISOString());
  });

  it('rejects invalid input with MISSING_FIELD', async () => {
    const handler = makeHandler();
    const result = await handler.handle({ assetId: 'asset-001' });

    expect(result.ok).toBe(false);
    const error = result as MaintenanceReportError;
    expect(error.code).toBe('MISSING_FIELD');
    expect(error.details?.['fields']).toEqual(
      expect.arrayContaining(['workOrderId', 'reportedBy', 'reportedAt', 'summary']),
    );
  });

  it('rejects non-object payloads with INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const result = await handler.handle('not-an-object');

    expect(result.ok).toBe(false);
    expect((result as MaintenanceReportError).code).toBe('INVALID_ARGUMENT');
  });

  it('rejects invalid timestamps and statuses', async () => {
    const handler = makeHandler();

    const badTimestamp = await handler.handle(validInput({ reportedAt: 'not-a-date' }));
    expect(badTimestamp.ok).toBe(false);
    expect((badTimestamp as MaintenanceReportError).code).toBe('INVALID_TIMESTAMP');

    const badStatus = await handler.handle(validInput({ status: 'unknown' }));
    expect(badStatus.ok).toBe(false);
    expect((badStatus as MaintenanceReportError).code).toBe('INVALID_STATUS');
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const handler = makeHandler();
    const input = validInput({ idempotencyKey: 'idem-123' });

    const first = await handler.handle(input);
    const second = await handler.handle(input);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const firstSuccess = first as MaintenanceReportResponse;
    const secondSuccess = second as MaintenanceReportResponse;
    expect(firstSuccess.idempotentReplay).toBe(false);
    expect(secondSuccess.idempotentReplay).toBe(true);
    expect(secondSuccess.report.reportId).toBe(firstSuccess.report.reportId);
  });

  it('rejects a second report for the same work order with DUPLICATE_REPORT', async () => {
    const handler = makeHandler();

    const first = await handler.handle(validInput({ idempotencyKey: 'idem-a' }));
    expect(first.ok).toBe(true);

    const second = await handler.handle(validInput({ idempotencyKey: 'idem-b' }));
    expect(second.ok).toBe(false);
    const error = second as MaintenanceReportError;
    expect(error.code).toBe('DUPLICATE_REPORT');
    expect(error.details?.['workOrderId']).toBe('wo-001');
  });

  it('exposes a functional convenience entrypoint', async () => {
    const result = await maintenanceReport(validInput(), {
      repo: new InMemoryMaintenanceReportRepo(),
      now: () => FIXED_NOW,
      newId: () => 'report-fixed',
    });

    expect(result.ok).toBe(true);
    expect((result as MaintenanceReportResponse).report.reportId).toBe('report-fixed');
  });
});
