import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  MoldCustodyRepo,
  WIRE_VERSION,
  handleMoldReconcileCustody,
  type CommandFailure,
  type CommandOutcome,
  type ReconcileCustodyResponse,
} from './mold.reconcileCustody.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const COMMITTED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const MOLD_ID = '22222222-2222-4222-8222-222222222222';
const SUBJECT_ID = '33333333-3333-4333-8333-333333333333';

const BASE_HEADER: Record<string, string> = {
  requestId: '11111111-1111-4111-8111-111111111111',
  moldId: MOLD_ID,
  subjectId: SUBJECT_ID,
};

interface BootstrapOverrides {
  moldVersion?: string;
  extraPayload?: Record<string, unknown>;
}

function bootstrapRequest(overrides: BootstrapOverrides = {}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    mode: 'bootstrap',
    moldVersion: overrides.moldVersion ?? '42',
    noControlEvidenceRevisionId: '44444444-4444-4444-8444-444444444444',
    confirmedPosition: { zone: 'A-01', slot: '3' },
    confirmation: { confirmedBy: 'operator-1', confirmedAt: '2024-05-01T00:00:00.000000Z' },
    independentConfirmationRevisionId: '55555555-5555-4555-8555-555555555555',
    ...(overrides.extraPayload ?? {}),
  };
  return {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header: { ...BASE_HEADER },
    payload,
  };
}

interface ExistingOverrides {
  observedZone?: string;
  originalUnknownKey?: string | null;
}

function existingRequest(revisionId: string, overrides: ExistingOverrides = {}): Record<string, unknown> {
  return {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header: { ...BASE_HEADER },
    payload: {
      mode: 'existing',
      expected: { revisionId },
      observedPosition: { zone: overrides.observedZone ?? 'A-02', slot: '7' },
      confirmation: { confirmedBy: 'operator-2', confirmedAt: '2024-05-02T00:00:00.000000Z' },
      independentConfirmationRevisionId: '66666666-6666-4666-8666-666666666666',
      originalUnknownKey: overrides.originalUnknownKey ?? null,
      unresolvedTransferId: null,
    },
  };
}

function expectSuccess(outcome: CommandOutcome): ReconcileCustodyResponse {
  if (!outcome.ok) {
    throw new Error('expected success but received ' + outcome.error.code + ': ' + outcome.error.message);
  }
  return outcome.response;
}

function expectFailure(outcome: CommandOutcome): CommandFailure['error'] {
  if (outcome.ok) {
    throw new Error('expected failure but command succeeded');
  }
  return outcome.error;
}

describe('mold.reconcileCustody', () => {
  it('bootstraps custody and returns a frozen-contract receipt', () => {
    const repo = new MoldCustodyRepo();
    const response = expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));

    expect(response.wireVersion).toBe(WIRE_VERSION);
    expect(response.commandCode).toBe(COMMAND_CODE);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.commandRevisionId).toMatch(UUID_PATTERN);
    expect(response.requestDigest).toMatch(DIGEST_PATTERN);
    expect(response.committedAt).toMatch(COMMITTED_AT_PATTERN);

    expect(response.result.moldId).toBe(MOLD_ID);
    expect(response.result.subjectId).toBe(SUBJECT_ID);
    expect(response.result.eventKind).toBe('custody_initialized');
    expect(response.result.eventId).toMatch(UUID_PATTERN);
    expect(response.result.transfer).toBeNull();
    expect(response.result.financialEffect).toBe(false);
    expect(response.result.technicalEligibilityEffect).toBe('unchanged');
    expect(response.result.control.moldVersion).toBe('42');
    expect(response.result.control.custodyState).toBe('initialized');
    expect(response.result.control.unknownKey).toBeNull();
    expect(response.result.control.unresolvedTransferId).toBeNull();
    expect(response.result.control.observedPosition).toEqual({ zone: 'A-01', slot: '3' });
  });

  it('rejects requests that violate the frozen request schema', () => {
    const repo = new MoldCustodyRepo();

    const wrongWire = expectFailure(
      handleMoldReconcileCustody({ ...bootstrapRequest(), wireVersion: 'u22-mold-custody.design.0' }, repo),
    );
    expect(wrongWire.code).toBe('WIRE_VERSION_MISMATCH');
    expect(wrongWire.status).toBe(400);
    expect(wrongWire.path).toBe('wireVersion');

    const wrongCommand = expectFailure(
      handleMoldReconcileCustody({ ...bootstrapRequest(), commandCode: 'mold.other' }, repo),
    );
    expect(wrongCommand.code).toBe('COMMAND_CODE_MISMATCH');
    expect(wrongCommand.status).toBe(400);

    const badVersion = expectFailure(handleMoldReconcileCustody(bootstrapRequest({ moldVersion: '007' }), repo));
    expect(badVersion.code).toBe('INVALID_REQUEST');
    expect(badVersion.path).toBe('payload.moldVersion');

    const overflowVersion = expectFailure(
      handleMoldReconcileCustody(bootstrapRequest({ moldVersion: '9223372036854775808' }), repo),
    );
    expect(overflowVersion.code).toBe('INVALID_REQUEST');
    expect(overflowVersion.path).toBe('payload.moldVersion');

    const extraField = expectFailure(
      handleMoldReconcileCustody(bootstrapRequest({ extraPayload: { unexpected: true } }), repo),
    );
    expect(extraField.code).toBe('INVALID_REQUEST');
    expect(extraField.path).toBe('payload.unexpected');

    const notObject = expectFailure(handleMoldReconcileCustody('not-a-command', repo));
    expect(notObject.code).toBe('INVALID_REQUEST');
    expect(notObject.status).toBe(400);

    const missingFieldRequest = bootstrapRequest();
    const missingPayload = missingFieldRequest['payload'] as Record<string, unknown>;
    delete missingPayload['noControlEvidenceRevisionId'];
    const missingField = expectFailure(handleMoldReconcileCustody(missingFieldRequest, repo));
    expect(missingField.code).toBe('INVALID_REQUEST');
    expect(missingField.path).toBe('payload.noControlEvidenceRevisionId');

    const badMode = expectFailure(
      handleMoldReconcileCustody({ ...bootstrapRequest(), payload: { mode: 'guess' } }, repo),
    );
    expect(badMode.code).toBe('UNSUPPORTED_MODE');
    expect(badMode.status).toBe(400);
  });

  it('replays the original receipt for duplicate submissions (idempotent)', () => {
    const repo = new MoldCustodyRepo();
    const first = expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));
    const second = expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));
    const third = expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));

    expect(second.requestDigest).toBe(first.requestDigest);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.commandRevisionId).toBe(first.commandRevisionId);
    expect(second.committedAt).toBe(first.committedAt);
    expect(second.result.eventId).toBe(first.result.eventId);
    expect(second.result.control.revisionId).toBe(first.result.control.revisionId);
    expect(third.receiptId).toBe(first.receiptId);

    const custody = repo.findCustody(MOLD_ID);
    expect(custody).toBeDefined();
    expect(custody?.revisionId).toBe(first.result.control.revisionId);
  });

  it('refuses a second bootstrap with a different payload', () => {
    const repo = new MoldCustodyRepo();
    expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));

    const conflict = expectFailure(handleMoldReconcileCustody(bootstrapRequest({ moldVersion: '43' }), repo));
    expect(conflict.code).toBe('CUSTODY_ALREADY_INITIALIZED');
    expect(conflict.status).toBe(409);
    expect(conflict.path).toBe('header.moldId');
  });

  it('reconciles an existing custody and advances the revision', () => {
    const repo = new MoldCustodyRepo();
    const boot = expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));
    const reconciled = expectSuccess(
      handleMoldReconcileCustody(existingRequest(boot.result.control.revisionId), repo),
    );

    expect(reconciled.result.eventKind).toBe('custody_reconciled');
    expect(reconciled.result.control.revisionId).not.toBe(boot.result.control.revisionId);
    expect(reconciled.result.control.custodyState).toBe('reconciled');
    expect(reconciled.result.control.moldVersion).toBe('42');
    expect(reconciled.result.control.observedPosition).toEqual({ zone: 'A-02', slot: '7' });
    expect(reconciled.result.transfer).toBeNull();
    expect(reconciled.result.financialEffect).toBe(false);
    expect(reconciled.requestDigest).not.toBe(boot.requestDigest);
  });

  it('rejects a stale expected revision', () => {
    const repo = new MoldCustodyRepo();
    const boot = expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));
    const staleRevision = boot.result.control.revisionId;

    expectSuccess(handleMoldReconcileCustody(existingRequest(staleRevision, { observedZone: 'B-01' }), repo));

    const conflict = expectFailure(
      handleMoldReconcileCustody(existingRequest(staleRevision, { observedZone: 'C-09' }), repo),
    );
    expect(conflict.code).toBe('EXPECTED_STATE_MISMATCH');
    expect(conflict.status).toBe(409);
    expect(conflict.path).toBe('payload.expected.revisionId');
  });

  it('rejects reconciliation before custody exists', () => {
    const repo = new MoldCustodyRepo();
    const outcome = expectFailure(
      handleMoldReconcileCustody(existingRequest('77777777-7777-4777-8777-777777777777'), repo),
    );
    expect(outcome.code).toBe('CUSTODY_NOT_INITIALIZED');
    expect(outcome.status).toBe(404);
  });

  it('rejects an unknown-key mismatch during reconciliation', () => {
    const repo = new MoldCustodyRepo();
    const boot = expectSuccess(handleMoldReconcileCustody(bootstrapRequest(), repo));

    const outcome = expectFailure(
      handleMoldReconcileCustody(
        existingRequest(boot.result.control.revisionId, { originalUnknownKey: 'unknown-77' }),
        repo,
      ),
    );
    expect(outcome.code).toBe('UNKNOWN_KEY_MISMATCH');
    expect(outcome.status).toBe(409);
    expect(outcome.path).toBe('payload.originalUnknownKey');
  });
});
