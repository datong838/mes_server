import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  WIRE_VERSION,
  MoldCustodyRepo,
  computeRequestDigest,
  formatCommittedAt,
  handleReceiveCustodyTransfer,
  type HandlerDeps,
  type HandlerFailure,
  type HandlerResult,
  type HandlerSuccess,
  type TransferRecord,
} from './mold.receiveCustodyTransfer.handler.js';

const TRANSFER_ID = '11111111-1111-4111-8111-111111111111';
const MOLD_ID = '22222222-2222-4222-8222-222222222222';
const SUBJECT_ID = '33333333-3333-4333-8333-333333333333';
const CONTROL_ID = '44444444-4444-4444-8444-444444444444';
const DISPATCH_EVENT_ID = '55555555-5555-4555-8555-555555555555';
const INDEPENDENT_CONFIRMATION_ID = '66666666-6666-4666-8666-666666666666';
const LOCATION_ID = '77777777-7777-4777-8777-777777777777';
const REQUEST_ID = '88888888-8888-4888-8888-888888888888';
const ACTOR_ID = '99999999-9999-4999-8999-999999999999';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const COMMITTED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function seedTransfer(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    transferId: TRANSFER_ID,
    transferVersion: '3',
    transferState: 'in_transit',
    moldId: MOLD_ID,
    subjectId: SUBJECT_ID,
    controlId: CONTROL_ID,
    controlVersion: '7',
    positionState: 'at_external',
    positionLocationId: LOCATION_ID,
    ...overrides,
  };
}

interface RequestOptions {
  transferId?: string;
  transferVersion?: string;
  expected?: Record<string, unknown>;
  receiveCondition?: 'intact' | 'damaged';
  wireVersion?: string;
  header?: Record<string, unknown>;
}

function buildRequest(options: RequestOptions = {}): Record<string, unknown> {
  const transferVersion = options.transferVersion ?? '3';
  return {
    wireVersion: options.wireVersion ?? WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header: options.header ?? { requestId: REQUEST_ID, actorId: ACTOR_ID },
    payload: {
      expected: options.expected ?? { transferVersion },
      transferId: options.transferId ?? TRANSFER_ID,
      transferVersion,
      originalDispatchEventId: DISPATCH_EVENT_ID,
      receivedPosition: { state: 'at_internal', locationId: LOCATION_ID },
      receive: { condition: options.receiveCondition ?? 'intact', note: null },
      independentConfirmationRevisionId: INDEPENDENT_CONFIRMATION_ID,
      responsibilityExceptionRevisionId: null,
    },
  };
}

/** 同一语义请求、不同键序（校验 digest 的规范化稳定性）。 */
function reorderRequest(request: Record<string, unknown>): Record<string, unknown> {
  const header = request['header'] as Record<string, unknown>;
  const payload = request['payload'] as Record<string, unknown>;
  const reorderedPayload: Record<string, unknown> = {};
  for (const key of Object.keys(payload).reverse()) reorderedPayload[key] = payload[key];
  const out: Record<string, unknown> = {};
  out['payload'] = reorderedPayload;
  out['header'] = { ...header };
  out['commandCode'] = request['commandCode'];
  out['wireVersion'] = request['wireVersion'];
  return out;
}

function makeDeps(seed: TransferRecord[] = [seedTransfer()]): HandlerDeps {
  let counter = 0;
  return {
    repo: new MoldCustodyRepo(seed),
    now: () => new Date('2024-05-06T07:08:09.123Z'),
    newId: () => {
      counter += 1;
      return `aaaaaaaa-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
    },
  };
}

function expectSuccess(result: HandlerResult): HandlerSuccess {
  if (!result.ok) throw new Error(`expected success but got ${result.error.code}: ${result.error.message}`);
  return result;
}

function expectFailure(result: HandlerResult): HandlerFailure {
  if (result.ok) throw new Error('expected failure but handler succeeded');
  return result;
}

function issuePaths(failure: HandlerFailure): string[] {
  const details = failure.error.details as { issues?: Array<{ path: string; message: string }> } | undefined;
  return (details?.issues ?? []).map((issue) => issue.path);
}

describe('mold.receiveCustodyTransfer', () => {
  it('commits the custody receipt on the happy path', async () => {
    const deps = makeDeps();
    const request = buildRequest();

    const success = expectSuccess(await handleReceiveCustodyTransfer(request, deps));

    expect(success.status).toBe(200);
    expect(success.replay).toBe(false);
    expect(success.body.wireVersion).toBe(WIRE_VERSION);
    expect(success.body.commandCode).toBe(COMMAND_CODE);
    expect(success.body.receiptId).toMatch(UUID_RE);
    expect(success.body.commandRevisionId).toMatch(UUID_RE);
    expect(success.body.requestDigest).toMatch(DIGEST_RE);
    expect(success.body.requestDigest).toBe(computeRequestDigest(request));
    expect(success.body.committedAt).toMatch(COMMITTED_AT_RE);
    expect(success.body.committedAt).toBe(formatCommittedAt(new Date('2024-05-06T07:08:09.123Z')));

    expect(success.body.result.moldId).toBe(MOLD_ID);
    expect(success.body.result.subjectId).toBe(SUBJECT_ID);
    expect(success.body.result.eventId).toMatch(UUID_RE);
    expect(success.body.result.eventKind).toBe('custody_received');
    expect(success.body.result.financialEffect).toBe(false);
    expect(success.body.result.technicalEligibilityEffect).toBe('unchanged');

    expect(success.body.result.transfer.transferState).toBe('received');
    expect(success.body.result.transfer.transferVersion).toBe('4');
    expect(success.body.result.control.position.state).toBe('at_internal');
    expect(success.body.result.control.controlVersion).toBe('8');

    const stored = await deps.repo.getTransfer(TRANSFER_ID);
    expect(stored?.transferState).toBe('received');
    expect(stored?.transferVersion).toBe('4');
    expect(stored?.controlVersion).toBe('8');
    expect(stored?.positionState).toBe('at_internal');
  });

  it('rejects a request that violates the frozen request schema', async () => {
    const deps = makeDeps();
    const badRequest = {
      wireVersion: 'u22-mold-custody.design.0',
      commandCode: COMMAND_CODE,
      header: { requestId: 'not-a-uuid' },
      payload: {
        expected: {},
        transferId: 'not-a-uuid',
        transferVersion: '01',
        originalDispatchEventId: DISPATCH_EVENT_ID,
        receivedPosition: { state: 'in_orbit' },
        receive: { condition: 'intact' },
        independentConfirmationRevisionId: INDEPENDENT_CONFIRMATION_ID,
        responsibilityExceptionRevisionId: null,
      },
    };

    const failure = expectFailure(await handleReceiveCustodyTransfer(badRequest, deps));

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe('VALIDATION_FAILED');
    const paths = issuePaths(failure);
    expect(paths).toContain('$.wireVersion');
    expect(paths).toContain('$.header.requestId');
    expect(paths).toContain('$.payload.transferId');
    expect(paths).toContain('$.payload.transferVersion');
    expect(paths).toContain('$.payload.receivedPosition.state');
    // 校验失败不得产生任何写入
    expect((await deps.repo.getTransfer(TRANSFER_ID))?.transferVersion).toBe('3');
    expect((await deps.repo.getTransfer(TRANSFER_ID))?.transferState).toBe('in_transit');
  });

  it('rejects transferVersion outside the BIGINT kernel bound', async () => {
    const deps = makeDeps();
    const request = buildRequest({ transferVersion: '9223372036854775808', expected: {} });

    const failure = expectFailure(await handleReceiveCustodyTransfer(request, deps));

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe('VALIDATION_FAILED');
    expect(issuePaths(failure)).toContain('$.payload.transferVersion');
  });

  it('replays the original receipt for a duplicate submission (idempotent)', async () => {
    const deps = makeDeps();
    const first = expectSuccess(await handleReceiveCustodyTransfer(buildRequest(), deps));
    const second = expectSuccess(await handleReceiveCustodyTransfer(reorderRequest(buildRequest()), deps));

    expect(second.replay).toBe(true);
    expect(second.status).toBe(200);
    expect(second.body.receiptId).toBe(first.body.receiptId);
    expect(second.body.commandRevisionId).toBe(first.body.commandRevisionId);
    expect(second.body.requestDigest).toBe(first.body.requestDigest);
    expect(second.body.committedAt).toBe(first.body.committedAt);

    // 版本只推进一次
    const stored = await deps.repo.getTransfer(TRANSFER_ID);
    expect(stored?.transferVersion).toBe('4');
    expect(stored?.controlVersion).toBe('8');
    expect(await deps.repo.findDigestByTransferKey(`${TRANSFER_ID}:3`)).toBe(first.body.requestDigest);
  });

  it('rejects a different digest bound to the same transferId/transferVersion', async () => {
    const deps = makeDeps();
    const first = expectSuccess(await handleReceiveCustodyTransfer(buildRequest(), deps));

    const failure = expectFailure(
      await handleReceiveCustodyTransfer(buildRequest({ receiveCondition: 'damaged' }), deps),
    );

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(failure.error.details?.['boundDigest']).toBe(first.body.requestDigest);
  });

  it('returns 404 when the custody transfer does not exist', async () => {
    const deps = makeDeps([]);

    const failure = expectFailure(await handleReceiveCustodyTransfer(buildRequest(), deps));

    expect(failure.status).toBe(404);
    expect(failure.error.code).toBe('TRANSFER_NOT_FOUND');
    expect(failure.error.details?.['transferId']).toBe(TRANSFER_ID);
  });

  it('returns 409 when transferVersion does not match the stored aggregate', async () => {
    const deps = makeDeps();

    const failure = expectFailure(await handleReceiveCustodyTransfer(buildRequest({ transferVersion: '4' }), deps));

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('TRANSFER_VERSION_CONFLICT');
    expect(failure.error.details).toMatchObject({ expected: '3', actual: '4' });
    expect((await deps.repo.getTransfer(TRANSFER_ID))?.transferVersion).toBe('3');
  });

  it('returns 409 when the transfer was already received by another command', async () => {
    const deps = makeDeps([seedTransfer({ transferState: 'received' })]);

    const failure = expectFailure(await handleReceiveCustodyTransfer(buildRequest(), deps));

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('TRANSFER_STATE_CONFLICT');
    expect(failure.error.details?.['transferState']).toBe('received');
    expect(await deps.repo.findReceipt(computeRequestDigest(buildRequest()))).toBeUndefined();
  });
});
