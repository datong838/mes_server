import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryMoldCustodyRepository,
  MoldCancelPreparedCustodyTransferHandler,
  WIRE_VERSION,
  computeRequestDigest,
  type CancelPreparedCustodyTransferRequest,
  type CommandOutcome,
  type CustodyTransferRecord,
} from './mold.cancelPreparedCustodyTransfer.handler.js';

const TRANSFER_ID = '11111111-1111-4111-8111-111111111111';
const MOLD_ID = '22222222-2222-4222-8222-222222222222';
const SUBJECT_ID = '33333333-3333-4333-8333-333333333333';
const NO_DISPATCH_EVIDENCE_ID = '44444444-4444-4444-8444-444444444444';
const CANCELLATION_EVIDENCE_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_TRANSFER_ID = '99999999-9999-4999-8999-999999999999';

const FIXED_NOW = new Date('2024-05-02T03:04:05.678Z');
const COMMITTED_AT = '2024-05-02T03:04:05.678000Z';

interface PayloadOverrides {
  readonly expected?: Record<string, unknown>;
  readonly transferId?: string;
  readonly transferVersion?: string;
  readonly noDispatchOrUnknownEffectEvidenceRevisionId?: string;
  readonly cancellationEvidenceRevisionId?: string;
}

function buildEnvelope(overrides: PayloadOverrides = {}): Record<string, unknown> {
  return {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header: {
      requestId: '66666666-6666-4666-8666-666666666666',
      tenantId: 'tenant-a',
      actorId: 'user-1',
    },
    payload: {
      expected: { controlVersion: '3', transferVersion: '7' },
      transferId: TRANSFER_ID,
      transferVersion: '7',
      noDispatchOrUnknownEffectEvidenceRevisionId: NO_DISPATCH_EVIDENCE_ID,
      cancellationEvidenceRevisionId: CANCELLATION_EVIDENCE_ID,
      ...overrides,
    },
  };
}

function createRepository(overrides: Partial<CustodyTransferRecord> = {}): InMemoryMoldCustodyRepository {
  const repository = new InMemoryMoldCustodyRepository();
  const base: CustodyTransferRecord = {
    transferId: TRANSFER_ID,
    moldId: MOLD_ID,
    subjectId: SUBJECT_ID,
    transferVersion: '7',
    transferState: 'prepared',
    control: { controlVersion: '3', state: 'locked', lockOwnerId: TRANSFER_ID },
    evidenceRevisionIds: [NO_DISPATCH_EVIDENCE_ID, CANCELLATION_EVIDENCE_ID],
  };
  repository.registerTransfer({ ...base, ...overrides });
  repository.registerEvidenceRevision({
    revisionId: NO_DISPATCH_EVIDENCE_ID,
    transferId: TRANSFER_ID,
    kind: 'no_dispatch_or_unknown_effect',
    recordedAt: '2024-05-01T00:00:00.000000Z',
  });
  repository.registerEvidenceRevision({
    revisionId: CANCELLATION_EVIDENCE_ID,
    transferId: TRANSFER_ID,
    kind: 'cancellation',
    recordedAt: '2024-05-01T00:00:01.000000Z',
  });
  return repository;
}

interface TestContext {
  readonly repository: InMemoryMoldCustodyRepository;
  readonly handler: MoldCancelPreparedCustodyTransferHandler;
}

function setup(overrides: Partial<CustodyTransferRecord> = {}): TestContext {
  const repository = createRepository(overrides);
  const handler = new MoldCancelPreparedCustodyTransferHandler({
    repository,
    clock: () => new Date(FIXED_NOW.getTime()),
  });
  return { repository, handler };
}

function expectOk(outcome: CommandOutcome) {
  if (!outcome.ok) {
    throw new Error(`expected ok, received ${outcome.error.code}: ${outcome.error.message}`);
  }
  return outcome.response;
}

function expectErr(outcome: CommandOutcome) {
  if (outcome.ok) {
    throw new Error('expected failure but command succeeded');
  }
  return outcome.error;
}

async function readTransfer(repository: InMemoryMoldCustodyRepository): Promise<CustodyTransferRecord> {
  const transfer = await repository.getTransfer(TRANSFER_ID);
  if (transfer === undefined) {
    throw new Error('seeded transfer is missing');
  }
  return transfer;
}

describe('mold.cancelPreparedCustodyTransfer — 正常路径', () => {
  it('取消 prepared 状态的转移并返回合规回执', async () => {
    const { handler, repository } = setup();

    const response = expectOk(await handler.handle(buildEnvelope()));

    expect(response.wireVersion).toBe(WIRE_VERSION);
    expect(response.commandCode).toBe(COMMAND_CODE);
    expect(response.receiptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.commandRevisionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.committedAt).toBe(COMMITTED_AT);
    expect(response.committedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    expect(response.result.moldId).toBe(MOLD_ID);
    expect(response.result.subjectId).toBe(SUBJECT_ID);
    expect(response.result.transfer.transferId).toBe(TRANSFER_ID);
    expect(response.result.transfer.transferState).toBe('cancelled');
    expect(response.result.transfer.transferVersion).toBe('8');
    expect(response.result.eventId).toBeNull();
    expect(response.result.eventKind).toBeNull();
    expect(response.result.financialEffect).toBe(false);
    expect(response.result.technicalEligibilityEffect).toBe('unchanged');

    const persisted = await readTransfer(repository);
    expect(persisted.transferState).toBe('cancelled');
    expect(persisted.transferVersion).toBe('8');
    expect(persisted.cancelledAt).toBe(COMMITTED_AT);
    expect(persisted.cancellationReceiptId).toBe(response.receiptId);
  });

  it('取消不改变控制面与技术资格，且 requestDigest 稳定', async () => {
    const { handler } = setup();
    const envelope = buildEnvelope();

    const response = expectOk(await handler.handle(envelope));

    expect(response.result.control).toEqual({
      controlVersion: '3',
      state: 'locked',
      lockOwnerId: TRANSFER_ID,
    });

    const typed = envelope as unknown as CancelPreparedCustodyTransferRequest;
    const copy = JSON.parse(JSON.stringify(typed)) as CancelPreparedCustodyTransferRequest;
    expect(computeRequestDigest(typed)).toBe(response.requestDigest);
    expect(computeRequestDigest(copy)).toBe(response.requestDigest);
    expect(response.requestDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('mold.cancelPreparedCustodyTransfer — 参数非法', () => {
  it('缺少必填字段返回 INVALID_PAYLOAD', async () => {
    const { handler } = setup();
    const envelope = buildEnvelope();
    const payload = envelope['payload'] as Record<string, unknown>;
    delete payload['transferId'];

    const error = expectErr(await handler.handle(envelope));
    expect(error.code).toBe('INVALID_PAYLOAD');
    expect(error.httpStatus).toBe(400);
    expect(error.details?.['field']).toBe('transferId');
  });

  it('transferId 非 UUID 返回 INVALID_UUID', async () => {
    const { handler } = setup();

    const error = expectErr(await handler.handle(buildEnvelope({ transferId: 'not-a-uuid' })));
    expect(error.code).toBe('INVALID_UUID');
    expect(error.httpStatus).toBe(400);
    expect(error.details?.['field']).toBe('transferId');
  });

  it('transferVersion 非法返回 INVALID_TRANSFER_VERSION', async () => {
    const { handler } = setup();

    const zero = expectErr(await handler.handle(buildEnvelope({ transferVersion: '0' })));
    expect(zero.code).toBe('INVALID_TRANSFER_VERSION');

    const overflow = expectErr(
      await handler.handle(buildEnvelope({ transferVersion: '9223372036854775808' })),
    );
    expect(overflow.code).toBe('INVALID_TRANSFER_VERSION');
    expect(overflow.details?.['value']).toBe('9223372036854775808');
  });

  it('未知字段与错误信封分别返回 INVALID_PAYLOAD / INVALID_ENVELOPE', async () => {
    const { handler } = setup();

    const withUnknown = buildEnvelope();
    (withUnknown['payload'] as Record<string, unknown>)['forceCancel'] = true;
    const payloadError = expectErr(await handler.handle(withUnknown));
    expect(payloadError.code).toBe('INVALID_PAYLOAD');

    const badEnvelope = { ...buildEnvelope(), wireVersion: 'u22-mold-custody.design.0' };
    const envelopeError = expectErr(await handler.handle(badEnvelope));
    expect(envelopeError.code).toBe('INVALID_ENVELOPE');
    expect(envelopeError.details?.['field']).toBe('wireVersion');

    const notObject = expectErr(await handler.handle('not-an-object'));
    expect(notObject.code).toBe('INVALID_ENVELOPE');
  });
});

describe('mold.cancelPreparedCustodyTransfer — 幂等与重复提交', () => {
  it('相同请求重复提交返回同一回执，且只生效一次', async () => {
    const { handler, repository } = setup();
    const envelope = buildEnvelope();

    const first = expectOk(await handler.handle(envelope));
    const second = expectOk(await handler.handle(envelope));
    const third = expectOk(await handler.handle(buildEnvelope()));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.commandRevisionId).toBe(first.commandRevisionId);
    expect(second.requestDigest).toBe(first.requestDigest);
    expect(second.committedAt).toBe(first.committedAt);
    expect(third.receiptId).toBe(first.receiptId);

    const persisted = await readTransfer(repository);
    expect(persisted.transferVersion).toBe('8');
    expect(persisted.transferState).toBe('cancelled');
  });

  it('取消后再以新版本提交返回 TRANSFER_STATE_NOT_CANCELLABLE', async () => {
    const { handler } = setup();

    expectOk(await handler.handle(buildEnvelope()));
    const error = expectErr(await handler.handle(buildEnvelope({ transferVersion: '8' })));

    expect(error.code).toBe('TRANSFER_STATE_NOT_CANCELLABLE');
    expect(error.httpStatus).toBe(409);
    expect(error.details?.['transferState']).toBe('cancelled');
  });
});

describe('mold.cancelPreparedCustodyTransfer — 业务失败与回滚', () => {
  it('transfer 不存在返回 404 TRANSFER_NOT_FOUND', async () => {
    const { handler } = setup();

    const error = expectErr(
      await handler.handle(buildEnvelope({ transferId: OTHER_TRANSFER_ID })),
    );
    expect(error.code).toBe('TRANSFER_NOT_FOUND');
    expect(error.httpStatus).toBe(404);
  });

  it('版本不匹配返回 409 TRANSFER_VERSION_CONFLICT 且不写库', async () => {
    const { handler, repository } = setup();

    const error = expectErr(await handler.handle(buildEnvelope({ transferVersion: '6' })));
    expect(error.code).toBe('TRANSFER_VERSION_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details?.['actualVersion']).toBe('7');

    const persisted = await readTransfer(repository);
    expect(persisted.transferState).toBe('prepared');
    expect(persisted.transferVersion).toBe('7');
    expect(persisted.cancelledAt).toBeUndefined();
  });

  it('非 prepared 状态返回 TRANSFER_STATE_NOT_CANCELLABLE', async () => {
    const { handler } = setup({ transferState: 'dispatched' });

    const error = expectErr(await handler.handle(buildEnvelope()));
    expect(error.code).toBe('TRANSFER_STATE_NOT_CANCELLABLE');
    expect(error.httpStatus).toBe(409);
    expect(error.details?.['transferState']).toBe('dispatched');
  });

  it('证据缺失 / 类型不符 / 归属不符分别返回对应错误码', async () => {
    const { handler } = setup();

    const missing = expectErr(
      await handler.handle(
        buildEnvelope({ cancellationEvidenceRevisionId: '77777777-7777-4777-8777-777777777777' }),
      ),
    );
    expect(missing.code).toBe('EVIDENCE_NOT_FOUND');
    expect(missing.httpStatus).toBe(404);

    const kindSwap = expectErr(
      await handler.handle(
        buildEnvelope({
          noDispatchOrUnknownEffectEvidenceRevisionId: CANCELLATION_EVIDENCE_ID,
          cancellationEvidenceRevisionId: NO_DISPATCH_EVIDENCE_ID,
        }),
      ),
    );
    expect(kindSwap.code).toBe('EVIDENCE_KIND_MISMATCH');
    expect(kindSwap.httpStatus).toBe(409);

    const repository = createRepository();
    repository.registerEvidenceRevision({
      revisionId: '88888888-8888-4888-8888-888888888888',
      transferId: OTHER_TRANSFER_ID,
      kind: 'cancellation',
      recordedAt: '2024-05-01T00:00:02.000000Z',
    });
    const foreignHandler = new MoldCancelPreparedCustodyTransferHandler({
      repository,
      clock: () => new Date(FIXED_NOW.getTime()),
    });
    const foreign = expectErr(
      await foreignHandler.handle(
        buildEnvelope({ cancellationEvidenceRevisionId: '88888888-8888-4888-8888-888888888888' }),
      ),
    );
    expect(foreign.code).toBe('EVIDENCE_TRANSFER_MISMATCH');
    expect(foreign.details?.['actualTransferId']).toBe(OTHER_TRANSFER_ID);
  });

  it('证据未登记在 transfer 上返回 EVIDENCE_NOT_REGISTERED', async () => {
    const { handler } = setup({ evidenceRevisionIds: [CANCELLATION_EVIDENCE_ID] });

    const error = expectErr(await handler.handle(buildEnvelope()));
    expect(error.code).toBe('EVIDENCE_NOT_REGISTERED');
    expect(error.httpStatus).toBe(409);
    expect(error.details?.['field']).toBe('noDispatchOrUnknownEffectEvidenceRevisionId');
  });
});
