import { describe, expect, it } from 'vitest';
import {
  ExtendRetentionError,
  InMemoryExtensionRepo,
  extendRetention,
  type ExtendRetentionRequest,
} from './quality.samplePiece.extendRetention.handler.js';

const PIECE_CONTROL_ID = '0f1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
const PIECE_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const APPROVAL_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const SNAPSHOT_ID = '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f';
const OPERATOR_ID = '4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a';
const REVISION_ID = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const RECEIPT_ID = '6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c';

const FIXED_NOW = new Date('2024-05-06T08:30:00.000Z');

function buildRequest(): ExtendRetentionRequest {
  return {
    schemaVersion: 'u21-physical-sampling.1',
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-06',
    reason: 'QA hold extended to 2025-06-01 per deviation DEV-2024-0007',
    payload: {
      pieceControl: { id: PIECE_CONTROL_ID, expectedVersion: '7' },
      sourceInputRevisionId: REVISION_ID,
      actualStateOperatorId: OPERATOR_ID,
      newRetentionUntil: '2025-06-01T12:00:00.000000Z',
      extensionApproval: {
        approvalBinding: { id: APPROVAL_ID, expectedVersion: '3' },
        dependencySnapshot: { id: SNAPSHOT_ID, expectedVersion: '2' },
      },
    },
  };
}

function seedRepo(): InMemoryExtensionRepo {
  const repo = new InMemoryExtensionRepo();
  repo.seedPieceControl({
    id: PIECE_CONTROL_ID,
    pieceId: PIECE_ID,
    version: '7',
    retentionUntil: '2025-01-01T00:00:00.000000Z',
    updatedAt: '2024-01-01T00:00:00.000000Z',
  });
  repo.seedApprovalBinding({
    id: APPROVAL_ID,
    version: '3',
    status: 'approved',
    updatedAt: '2024-01-01T00:00:00.000000Z',
  });
  repo.seedDependencySnapshot({ id: SNAPSHOT_ID, version: '2' });
  return repo;
}

function makeDeps(repo: InMemoryExtensionRepo) {
  return {
    repo,
    now: () => new Date(FIXED_NOW.getTime()),
    generateId: () => RECEIPT_ID,
  };
}

/** handler 自 M3 起异步：同步抛错与异步 reject 都要能被捕获。 */
async function captureError(run: () => unknown): Promise<ExtendRetentionError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ExtendRetentionError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected an ExtendRetentionError to be thrown');
}

describe('quality.samplePiece.extendRetention', () => {
  it('extends the retention window and returns a completed receipt', async () => {
    const repo = seedRepo();
    const response = await extendRetention(buildRequest(), makeDeps(repo));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.samplePiece.extendRetention');
    expect(response.receipt.resultKind).toBe('sample_retention_extended');
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-06T08:30:00.000000Z');

    expect(response.result.piece.controlId).toBe(PIECE_CONTROL_ID);
    expect(response.result.piece.pieceId).toBe(PIECE_ID);
    expect(response.result.piece.version).toBe('8');
    expect(response.result.piece.retentionUntil).toBe('2025-06-01T12:00:00.000000Z');

    const pieceObject = response.receipt.affectedObjects.find(
      (object) => object.objectType === 'quality_sample_piece_control',
    );
    expect(pieceObject).toBeDefined();
    expect(pieceObject?.revisionRef.committedVersion).toBe('8');

    const stored = await repo.getPieceControl(PIECE_CONTROL_ID);
    expect(stored?.version).toBe('8');
    expect(stored?.retentionUntil).toBe('2025-06-01T12:00:00.000000Z');
  });

  it('rejects an invalid request with INVALID_REQUEST and field level details', async () => {
    const repo = seedRepo();
    const raw = buildRequest() as unknown as Record<string, unknown>;
    delete raw['reason'];
    raw['idempotencyKey'] = '';

    const error = await captureError(() => extendRetention(raw, makeDeps(repo)));

    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.httpStatus).toBe(400);
    expect(error.details.length).toBeGreaterThanOrEqual(2);
    expect(error.details.map((detail) => detail.path)).toContain('$.reason');
    expect(error.details.map((detail) => detail.path)).toContain('$.idempotencyKey');
    expect((await repo.getPieceControl(PIECE_CONTROL_ID))?.version).toBe('7');
  });

  it('rejects malformed identifiers and versions', async () => {
    const repo = seedRepo();
    const request = buildRequest() as unknown as Record<string, unknown>;
    const payload = request['payload'] as Record<string, unknown>;
    payload['pieceControl'] = { id: 'not-a-uuid', expectedVersion: '0' };
    payload['newRetentionUntil'] = '2025-06-01T12:00:00Z';

    const error = await captureError(() => extendRetention(request, makeDeps(repo)));

    expect(error.code).toBe('INVALID_REQUEST');
    const paths = error.details.map((detail) => detail.path);
    expect(paths).toContain('$.payload.pieceControl.id');
    expect(paths).toContain('$.payload.pieceControl.expectedVersion');
    expect(paths).toContain('$.payload.newRetentionUntil');
  });

  it('replays the stored receipt for a duplicate idempotency key', async () => {
    const repo = seedRepo();
    const deps = makeDeps(repo);

    const first = await extendRetention(buildRequest(), deps);
    const second = await extendRetention(buildRequest(), deps);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.piece.version).toBe(first.result.piece.version);
    expect((await repo.getPieceControl(PIECE_CONTROL_ID))?.version).toBe('8');
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const repo = seedRepo();
    const deps = makeDeps(repo);

    await extendRetention(buildRequest(), deps);
    const conflicting = buildRequest();
    conflicting.reason = 'different reason for the same idempotency key';

    const error = await captureError(() => extendRetention(conflicting, deps));

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect((await repo.getPieceControl(PIECE_CONTROL_ID))?.version).toBe('8');
  });

  it('rejects a stale piece control version with VERSION_CONFLICT', async () => {
    const repo = seedRepo();
    const request = buildRequest();
    request.payload.pieceControl.expectedVersion = '6';

    const error = await captureError(() => extendRetention(request, makeDeps(repo)));

    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect((await repo.getPieceControl(PIECE_CONTROL_ID))?.version).toBe('7');
  });

  it('rejects a retention window that does not extend the current one', async () => {
    const repo = seedRepo();
    const request = buildRequest();
    request.payload.newRetentionUntil = '2024-12-01T00:00:00.000000Z';

    const error = await captureError(() => extendRetention(request, makeDeps(repo)));

    expect(error.code).toBe('RETENTION_NOT_EXTENDED');
    expect(error.httpStatus).toBe(422);
    expect((await repo.getPieceControl(PIECE_CONTROL_ID))?.retentionUntil).toBe('2025-01-01T00:00:00.000000Z');
  });

  it('rejects an approval binding that is not approved', async () => {
    const repo = seedRepo();
    repo.seedApprovalBinding({
      id: APPROVAL_ID,
      version: '3',
      status: 'pending',
      updatedAt: '2024-01-01T00:00:00.000000Z',
    });

    const error = await captureError(() => extendRetention(buildRequest(), makeDeps(repo)));

    expect(error.code).toBe('APPROVAL_NOT_SATISFIED');
    expect(error.httpStatus).toBe(422);
    expect((await repo.getPieceControl(PIECE_CONTROL_ID))?.version).toBe('7');
  });
});
