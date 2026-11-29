import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CommandError,
  createDisposeHandler,
  createInMemoryDisposeStore,
  type DisposeResponse,
  type InMemoryDisposeStore,
  type SamplePieceDisposeHandler,
} from './quality.samplePiece.dispose.handler.js';

const PIECE_CONTROL_ID = '11111111-1111-4111-8111-111111111111';
const PIECE_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_BINDING_ID = '33333333-3333-4333-8333-333333333333';
const OPERATOR_ID = '44444444-4444-4444-8444-444444444444';
const SNAPSHOT_ID = '55555555-5555-4555-8555-555555555555';
const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const DISPOSED_AT = '2024-05-06T07:08:09.000000Z';

interface Harness {
  readonly handler: SamplePieceDisposeHandler;
  readonly store: InMemoryDisposeStore;
}

function uuidSequence(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
}

function createHarness(): Harness {
  const store = createInMemoryDisposeStore({
    pieceControls: [{ id: PIECE_CONTROL_ID, pieceId: PIECE_ID, version: '1' }],
    casObjects: [
      { id: APPROVAL_BINDING_ID, kind: 'approval_command_binding', version: '1' },
      { id: SNAPSHOT_ID, kind: 'quality_sampling_collection_control', version: '3' },
    ],
  });
  const handler = createDisposeHandler({ store, clock: () => FIXED_NOW, generateId: uuidSequence() });
  return { handler, store };
}

interface CommandOverrides {
  readonly idempotencyKey?: string;
  readonly reason?: string;
  readonly omitReason?: boolean;
  readonly schemaVersion?: string;
  readonly payload?: Record<string, unknown>;
  readonly extraTopLevel?: Record<string, unknown>;
}

function buildCommand(overrides: CommandOverrides = {}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    pieceControl: { id: PIECE_CONTROL_ID, expectedVersion: '1' },
    sourceInputRevisionId: SNAPSHOT_ID,
    actualStateOperatorId: OPERATOR_ID,
    disposedAt: DISPOSED_AT,
    disposalMode: 'destroyed',
    disposalApproval: {
      approvalBinding: { id: APPROVAL_BINDING_ID, expectedVersion: '1' },
      dependencySnapshot: { id: SNAPSHOT_ID, expectedVersion: '3' },
    },
    ...overrides.payload,
  };

  const command: Record<string, unknown> = {
    schemaVersion: overrides.schemaVersion ?? 'u21-physical-sampling.1',
    idempotencyKey: overrides.idempotencyKey ?? 'dispose-key-0001',
    businessDate: '2024-05-06',
    payload,
    ...overrides.extraTopLevel,
  };
  if (overrides.omitReason !== true) {
    command['reason'] = overrides.reason ?? 'sample exceeded holding time';
  }
  return command;
}

async function captureError(promise: Promise<unknown>): Promise<CommandError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CommandError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to reject, but it resolved');
}

describe('quality.samplePiece.dispose handler', () => {
  it('disposes a sample piece and returns the frozen receipt shape', async () => {
    const { handler, store } = createHarness();

    const response: DisposeResponse = await handler(buildCommand());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('sample_disposal_recorded');
    expect(response.receipt.idempotencyKey).toBe('dispose-key-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-06T07:08:09.123000Z');
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.receipt.affectedObjects).toHaveLength(3);
    expect(response.receipt.affectedObjects[0]).toEqual({
      objectType: 'quality_sample_piece_control',
      objectId: PIECE_CONTROL_ID,
      revisionRef: { kind: 'cas', committedVersion: '2' },
    });
    expect(response.receipt.affectedObjects[1]).toEqual({
      objectType: 'approval_command_binding',
      objectId: APPROVAL_BINDING_ID,
      revisionRef: { kind: 'cas', committedVersion: '2' },
    });
    expect(response.receipt.affectedObjects[2]).toEqual({
      objectType: 'quality_sampling_collection_control',
      objectId: SNAPSHOT_ID,
      revisionRef: { kind: 'cas', committedVersion: '4' },
    });
    expect(response.result.piece).toEqual({
      pieceId: PIECE_ID,
      controlId: PIECE_CONTROL_ID,
      version: '2',
    });

    const piece = await store.getPieceControl(PIECE_CONTROL_ID);
    expect(piece?.version).toBe(2n);
    expect(piece?.disposedAt).toBe(DISPOSED_AT);
    expect(piece?.disposalMode).toBe('destroyed');
    expect(await store.listDisposals()).toHaveLength(1);
    expect((await store.listDisposals())[0]?.businessDate).toBe('2024-05-06');
  });

  it('rejects malformed commands with INVALID_ARGUMENT and path details', async () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly command: Record<string, unknown>; readonly path: string }> = [
      { label: 'missing reason', command: buildCommand({ omitReason: true }), path: '$.reason' },
      {
        label: 'non-positive CAS version',
        command: buildCommand({ payload: { pieceControl: { id: PIECE_CONTROL_ID, expectedVersion: '0' } } }),
        path: '$.payload.pieceControl.expectedVersion',
      },
      {
        label: 'unknown disposal mode',
        command: buildCommand({ payload: { disposalMode: 'incinerated' } }),
        path: '$.payload.disposalMode',
      },
      {
        label: 'second-precision disposedAt',
        command: buildCommand({ payload: { disposedAt: '2024-05-06T07:08:09Z' } }),
        path: '$.payload.disposedAt',
      },
      {
        label: 'unknown top-level property',
        command: buildCommand({ extraTopLevel: { approvedBy: OPERATOR_ID } }),
        path: '$.approvedBy',
      },
      {
        label: 'wrong schemaVersion',
        command: buildCommand({ schemaVersion: 'u21-physical-sampling.0' }),
        path: '$.schemaVersion',
      },
    ];

    for (const testCase of cases) {
      const { handler } = createHarness();
      const error = await captureError(handler(testCase.command));
      expect(error.code, testCase.label).toBe('INVALID_ARGUMENT');
      expect(error.httpStatus, testCase.label).toBe(400);
      expect(
        error.details.some((detail) => detail.startsWith(testCase.path)),
        `${testCase.label} -> ${error.details.join(' | ')}`,
      ).toBe(true);
    }
  });

  it('replays a duplicate submission without committing twice', async () => {
    const { handler, store } = createHarness();
    const command = buildCommand();

    const first = await handler(command);
    const second = await handler(command);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);

    expect((await store.getPieceControl(PIECE_CONTROL_ID))?.version).toBe(2n);
    expect(await store.listDisposals()).toHaveLength(1);
  });

  it('rejects reusing an idempotency key with a different payload', async () => {
    const { handler } = createHarness();

    await handler(buildCommand());
    const error = await captureError(handler(buildCommand({ reason: 'a completely different reason' })));

    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.httpStatus).toBe(409);
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT', async () => {
    const { handler, store } = createHarness();

    const error = await captureError(
      handler(buildCommand({ payload: { pieceControl: { id: PIECE_CONTROL_ID, expectedVersion: '7' } } })),
    );

    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details).toContain('committedVersion=1');
    expect((await store.getPieceControl(PIECE_CONTROL_ID))?.version).toBe(1n);
    expect(await store.listDisposals()).toHaveLength(0);
  });

  it('rejects a second disposal of the same piece with ALREADY_DISPOSED', async () => {
    const { handler } = createHarness();

    await handler(buildCommand());
    const error = await captureError(
      handler(
        buildCommand({
          idempotencyKey: 'dispose-key-0002',
          payload: {
            pieceControl: { id: PIECE_CONTROL_ID, expectedVersion: '2' },
            disposalApproval: { approvalBinding: { id: APPROVAL_BINDING_ID, expectedVersion: '2' } },
          },
        }),
      ),
    );

    expect(error.code).toBe('ALREADY_DISPOSED');
    expect(error.httpStatus).toBe(409);
  });

  it('rejects unknown piece controls and stale approval bindings', async () => {
    const { handler } = createHarness();

    const notFound = await captureError(
      handler(buildCommand({ payload: { pieceControl: { id: UNKNOWN_ID, expectedVersion: '1' } } })),
    );
    expect(notFound.code).toBe('NOT_FOUND');
    expect(notFound.httpStatus).toBe(404);

    const bindingConflict = await captureError(
      handler(
        buildCommand({
          payload: { disposalApproval: { approvalBinding: { id: APPROVAL_BINDING_ID, expectedVersion: '5' } } },
        }),
      ),
    );
    expect(bindingConflict.code).toBe('VERSION_CONFLICT');
    expect(bindingConflict.httpStatus).toBe(409);
  });
});
