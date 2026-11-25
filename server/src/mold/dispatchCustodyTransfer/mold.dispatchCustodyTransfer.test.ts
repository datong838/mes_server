import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  WIRE_VERSION,
  createDispatchCustodyTransferHandler,
  createInMemoryCustodyTransferStore,
  handleDispatchCustodyTransfer,
  type CommandResponse,
  type HandlerError,
  type HandlerResult,
} from './mold.dispatchCustodyTransfer.handler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const COMMITTED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const MOLD_ID = '0f1e2d3c-4b5a-4678-9abc-def012345678';
const SUBJECT_ID = '1a2b3c4d-5e6f-4789-8abc-def012345678';
const TRANSFER_ID = '2b3c4d5e-6f70-4891-9abc-def012345678';
const EVIDENCE_ID = '3c4d5e6f-7081-49a2-8abc-def012345678';
const OTHER_EVIDENCE_ID = '5e6f7081-92a3-4bc4-8def-012345678901';
const HEADER_MESSAGE_ID = '4d5e6f70-8192-4ab3-9abc-def012345678';

const FIXED_NOW = new Date('2025-06-01T12:34:56.789Z');
const fixedClock = (): Date => new Date(FIXED_NOW.getTime());

interface RawRequest {
  wireVersion: string;
  commandCode: string;
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
}

function buildRequest(): RawRequest {
  return {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header: {
      messageId: HEADER_MESSAGE_ID,
      occurredAt: '2025-06-01T12:00:00.000000Z',
      tenantId: 'tenant-mold',
      actorId: 'operator-01',
    },
    payload: {
      expected: { transferState: 'in_custody', revisionId: EVIDENCE_ID },
      transferId: TRANSFER_ID,
      transferVersion: '7',
      dispatch: {
        moldId: MOLD_ID,
        subjectId: SUBJECT_ID,
        control: { position: { state: 'outbound_in_transit' } },
        transfer: { fromLocation: 'WH-A', toLocation: 'LINE-3' },
      },
      recipientRequirementEvidenceRevisionId: EVIDENCE_ID,
    },
  };
}

function unwrapError(result: HandlerResult): HandlerError {
  if (result.ok) {
    throw new Error('expected a failure result, got success');
  }
  return result.error;
}

function unwrapResponse(result: HandlerResult): CommandResponse {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.response;
}

describe('mold.dispatchCustodyTransfer handler', () => {
  it('正常路径：下发成功并产出冻结契约形状的响应', () => {
    const handler = createDispatchCustodyTransferHandler({ clock: fixedClock });
    const result = handler(buildRequest());
    const response = unwrapResponse(result);

    if (!result.ok) {
      throw new Error('unreachable');
    }
    expect(result.replayed).toBe(false);

    expect(response.wireVersion).toBe(WIRE_VERSION);
    expect(response.commandCode).toBe(COMMAND_CODE);
    expect(response.receiptId).toMatch(UUID_RE);
    expect(response.commandRevisionId).toMatch(UUID_RE);
    expect(response.requestDigest).toMatch(DIGEST_RE);
    expect(response.committedAt).toBe('2025-06-01T12:34:56.789000Z');
    expect(response.committedAt).toMatch(COMMITTED_AT_RE);

    expect(response.result.moldId).toBe(MOLD_ID);
    expect(response.result.subjectId).toBe(SUBJECT_ID);
    expect(response.result.control.position.state).toBe('outbound_in_transit');
    expect(response.result.transfer.transferState).toBe('dispatched');
    expect(response.result.transfer.transferId).toBe(TRANSFER_ID);
    expect(response.result.transfer.transferVersion).toBe('7');
    expect(response.result.eventId).toMatch(UUID_RE);
    expect(response.result.eventKind).toBe('custody_dispatched');
    expect(response.result.financialEffect).toBe(false);
    expect(response.result.technicalEligibilityEffect).toBe('unchanged');
  });

  it('正常路径：保留 return_in_transit 位置状态并接受 BIGINT 上界版本号', () => {
    const handler = createDispatchCustodyTransferHandler({ clock: fixedClock });

    const request = buildRequest();
    const dispatch = request.payload.dispatch as Record<string, unknown>;
    dispatch.control = { position: { state: 'return_in_transit' } };
    request.payload.transferVersion = '9223372036854775807';

    const response = unwrapResponse(handler(request));
    expect(response.result.control.position.state).toBe('return_in_transit');
    expect(response.result.transfer.transferVersion).toBe('9223372036854775807');
    expect(response.result.transfer.transferState).toBe('dispatched');
  });

  it('参数非法：字段级校验返回 400 错误码', () => {
    const handler = createDispatchCustodyTransferHandler({ clock: fixedClock });

    expect(unwrapError(handler('not-an-object')).code).toBe('INVALID_REQUEST_SHAPE');
    expect(unwrapError(handler('not-an-object')).status).toBe(400);

    const missingVersion = buildRequest();
    delete missingVersion.payload.transferVersion;
    expect(unwrapError(handler(missingVersion)).code).toBe('INVALID_TRANSFER_VERSION');

    const zeroVersion = buildRequest();
    zeroVersion.payload.transferVersion = '0';
    expect(unwrapError(handler(zeroVersion)).code).toBe('INVALID_TRANSFER_VERSION');

    const overflowVersion = buildRequest();
    overflowVersion.payload.transferVersion = '9223372036854775808';
    expect(unwrapError(handler(overflowVersion)).code).toBe('INVALID_TRANSFER_VERSION');

    const badTransferId = buildRequest();
    badTransferId.payload.transferId = 'not-a-uuid';
    expect(unwrapError(handler(badTransferId)).code).toBe('INVALID_TRANSFER_ID');

    const badEvidence = buildRequest();
    badEvidence.payload.recipientRequirementEvidenceRevisionId = 42;
    expect(unwrapError(handler(badEvidence)).code).toBe('INVALID_EVIDENCE_REVISION');

    const emptyDispatch = buildRequest();
    emptyDispatch.payload.dispatch = {};
    expect(unwrapError(handler(emptyDispatch)).code).toBe('INVALID_DISPATCH');

    const unknownPayloadProp = buildRequest();
    unknownPayloadProp.payload.extra = true;
    expect(unwrapError(handler(unknownPayloadProp)).code).toBe('INVALID_PAYLOAD');

    const badWireVersion = buildRequest();
    badWireVersion.wireVersion = 'u22-mold-custody.design.0';
    expect(unwrapError(handler(badWireVersion)).code).toBe('INVALID_WIRE_VERSION');

    const badCommandCode = buildRequest();
    badCommandCode.commandCode = 'mold.somethingElse';
    expect(unwrapError(handler(badCommandCode)).code).toBe('INVALID_COMMAND_CODE');
  });

  it('幂等重复提交：同一请求摘要复用同一回执', () => {
    const store = createInMemoryCustodyTransferStore();
    const handler = createDispatchCustodyTransferHandler({ clock: fixedClock, store });

    const first = handler(buildRequest());
    const second = handler(buildRequest());

    if (!first.ok || !second.ok) {
      throw new Error('expected both submissions to succeed');
    }

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.response).toEqual(first.response);
    expect(second.response.receiptId).toBe(first.response.receiptId);
    expect(second.response.commandRevisionId).toBe(first.response.commandRevisionId);
    expect(second.response.requestDigest).toBe(first.response.requestDigest);
    expect(second.response.committedAt).toBe(first.response.committedAt);
  });

  it('重复提交（同 transferId+transferVersion、不同入参）→ 409 幂等冲突', () => {
    const handler = createDispatchCustodyTransferHandler({ clock: fixedClock });

    expect(unwrapResponse(handler(buildRequest())).result.eventKind).toBe('custody_dispatched');

    const conflicting = buildRequest();
    conflicting.payload.recipientRequirementEvidenceRevisionId = OTHER_EVIDENCE_ID;

    const error = unwrapError(handler(conflicting));
    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.status).toBe(409);
    expect(error.details?.path).toBe('$.payload.transferVersion');
  });

  it('默认导出实例可直接调用', () => {
    const result = handleDispatchCustodyTransfer(buildRequest());
    expect(result.ok).toBe(true);
    expect(unwrapResponse(result).result.transfer.transferState).toBe('dispatched');
  });
});
