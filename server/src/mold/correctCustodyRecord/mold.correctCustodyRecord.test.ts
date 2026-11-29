import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  CorrectCustodyRecordHandler,
  InMemoryMoldCustodyRepo,
  WIRE_VERSION,
} from './mold.correctCustodyRecord.handler.js';
import type {
  CorrectCustodyRecordResponse,
  CustodyEventRecord,
  EvidenceRevisionRecord,
  EvidenceStatus,
  HandlerError,
  HandlerResult,
  MoldErrorCode,
} from './mold.correctCustodyRecord.handler.js';

/* -------------------------------------------------------------------------- */
/* 固定测试数据                                                                */
/* -------------------------------------------------------------------------- */

const MOLD_ID = '11111111-1111-4111-8111-111111111111';
const SUBJECT_ID = '22222222-2222-4222-8222-222222222222';
const ORIGINAL_EVENT_ID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE_ERROR_ID = '44444444-4444-4444-8444-444444444444';
const EVIDENCE_IMPACT_ID = '55555555-5555-4555-8555-555555555555';
const EVIDENCE_CORRECTION_ID = '66666666-6666-4666-8666-666666666666';
const COMMAND_ID = '77777777-7777-4777-8777-777777777777';
const IDEMPOTENCY_KEY = 'idem-mold-correct-1';

const ORIGINAL_STREAM_VERSION = 3;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const COMMITTED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function fixedNow(): Date {
  return new Date('2024-05-06T07:08:09.123Z');
}

function sequentialIds(): () => string {
  let counter = 0;
  return (): string => {
    counter += 1;
    const suffix = counter.toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${suffix}`;
  };
}

function buildOriginalEvent(): CustodyEventRecord {
  return {
    eventId: ORIGINAL_EVENT_ID,
    moldId: MOLD_ID,
    subjectId: SUBJECT_ID,
    kind: 'custody_assigned',
    position: { siteId: 'SITE-A', locationCode: 'A-01-01' },
    revision: ORIGINAL_STREAM_VERSION,
    recordedAt: '2024-05-01T00:00:00.000000Z',
    correctedFromEventId: null,
  };
}

function buildEvidence(status: EvidenceStatus = 'complete'): EvidenceRevisionRecord[] {
  return [EVIDENCE_ERROR_ID, EVIDENCE_IMPACT_ID, EVIDENCE_CORRECTION_ID].map((revisionId) => ({
    revisionId,
    status,
  }));
}

function buildRepo(options: { evidenceStatus?: EvidenceStatus; withEvent?: boolean } = {}): InMemoryMoldCustodyRepo {
  const events = options.withEvent === false ? [] : [buildOriginalEvent()];
  return new InMemoryMoldCustodyRepo({
    events,
    evidence: buildEvidence(options.evidenceStatus ?? 'complete'),
  });
}

function buildHandler(repo: InMemoryMoldCustodyRepo): CorrectCustodyRecordHandler {
  return new CorrectCustodyRecordHandler({ repo, now: fixedNow, newId: sequentialIds() });
}

interface TestRequest {
  wireVersion: string;
  commandCode: string;
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
}

function buildRequest(): TestRequest {
  return {
    wireVersion: WIRE_VERSION,
    commandCode: COMMAND_CODE,
    header: {
      commandId: COMMAND_ID,
      idempotencyKey: IDEMPOTENCY_KEY,
      actorId: SUBJECT_ID,
      occurredAt: '2024-05-06T07:08:09.123000Z',
    },
    payload: {
      expected: { streamId: MOLD_ID, streamVersion: ORIGINAL_STREAM_VERSION },
      originalEventId: ORIGINAL_EVENT_ID,
      correctedPosition: { siteId: 'SITE-A', locationCode: 'B-02-02' },
      originalErrorEvidenceRevisionId: EVIDENCE_ERROR_ID,
      completeImpactEvidenceRevisionId: EVIDENCE_IMPACT_ID,
      correctionEvidenceRevisionId: EVIDENCE_CORRECTION_ID,
    },
  };
}

function expectOk(result: HandlerResult): CorrectCustodyRecordResponse {
  if (!result.ok) {
    throw new Error(`expected success but got ${result.error.code}: ${result.error.message}`);
  }
  return result.response;
}

function expectErr(result: HandlerResult, code: MoldErrorCode): HandlerError {
  if (result.ok) {
    throw new Error('expected a failure but the command succeeded');
  }
  expect(result.error.code).toBe(code);
  return result.error;
}

/* -------------------------------------------------------------------------- */
/* 正常路径                                                                    */
/* -------------------------------------------------------------------------- */

describe('mold.correctCustodyRecord - happy path', () => {
  it('commits a custody_corrected event and returns a contract-shaped receipt', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);

    const response = expectOk(await handler.handle(buildRequest()));

    expect(response.wireVersion).toBe(WIRE_VERSION);
    expect(response.commandCode).toBe(COMMAND_CODE);
    expect(response.receiptId).toMatch(UUID_PATTERN);
    expect(response.commandRevisionId).toMatch(UUID_PATTERN);
    expect(response.requestDigest).toMatch(DIGEST_PATTERN);
    expect(response.committedAt).toMatch(COMMITTED_AT_PATTERN);
    expect(response.committedAt).toBe('2024-05-06T07:08:09.123000Z');

    expect(response.result).toEqual({
      moldId: MOLD_ID,
      subjectId: SUBJECT_ID,
      control: {
        custodyStatus: 'in_custody',
        custodianSubjectId: SUBJECT_ID,
        position: { siteId: 'SITE-A', locationCode: 'B-02-02' },
        lastEventId: response.result.eventId,
        revision: ORIGINAL_STREAM_VERSION + 1,
      },
      transfer: null,
      eventId: response.result.eventId,
      eventKind: 'custody_corrected',
      financialEffect: false,
      technicalEligibilityEffect: 'unchanged',
    });
    expect(response.result.eventId).toMatch(UUID_PATTERN);

    expect(await repo.currentStreamVersion(MOLD_ID)).toBe(ORIGINAL_STREAM_VERSION + 1);
    const appended = repo.listEvents().filter((event) => event.kind === 'custody_corrected');
    expect(appended).toHaveLength(1);
    expect(appended[0]?.correctedFromEventId).toBe(ORIGINAL_EVENT_ID);
    expect(appended[0]?.position).toEqual({ siteId: 'SITE-A', locationCode: 'B-02-02' });
  });

  it('rejects a stale expected stream version', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);
    const request = buildRequest();
    (request.payload['expected'] as Record<string, unknown>)['streamVersion'] = 99;

    const error = expectErr(await handler.handle(request), 'STALE_EXPECTED_REVISION');
    expect(error.details).toMatchObject({ expectedStreamVersion: 99, currentStreamVersion: 3 });
    expect(await repo.currentStreamVersion(MOLD_ID)).toBe(ORIGINAL_STREAM_VERSION);
  });

  it('rejects a missing original custody event', async () => {
    const repo = buildRepo({ withEvent: false });
    const handler = buildHandler(repo);

    expectErr(await handler.handle(buildRequest()), 'ORIGINAL_EVENT_NOT_FOUND');
  });
});

/* -------------------------------------------------------------------------- */
/* 参数非法                                                                    */
/* -------------------------------------------------------------------------- */

describe('mold.correctCustodyRecord - invalid input', () => {
  it('rejects a non-object request body', async () => {
    const handler = buildHandler(buildRepo());

    expectErr(await handler.handle('not-an-object'), 'INVALID_REQUEST');
    expectErr(await handler.handle(null), 'INVALID_REQUEST');
  });

  it('rejects a malformed original event id', async () => {
    const handler = buildHandler(buildRepo());
    const request = buildRequest();
    request.payload['originalEventId'] = 'not-a-uuid';

    const error = expectErr(await handler.handle(request), 'INVALID_REQUEST');
    expect(error.message).toContain('originalEventId');
  });

  it('rejects a payload missing a required evidence revision', async () => {
    const handler = buildHandler(buildRepo());
    const request = buildRequest();
    delete request.payload['correctionEvidenceRevisionId'];

    const error = expectErr(await handler.handle(request), 'INVALID_REQUEST');
    expect(error.message).toContain('correctionEvidenceRevisionId');
  });

  it('rejects unknown payload properties (additionalProperties: false)', async () => {
    const handler = buildHandler(buildRepo());
    const request = buildRequest();
    request.payload['unexpected'] = true;

    expectErr(await handler.handle(request), 'INVALID_REQUEST');
  });

  it('rejects an unsupported wire version and command code', async () => {
    const handler = buildHandler(buildRepo());

    const wrongWire = buildRequest();
    wrongWire.wireVersion = 'u22-mold-custody.design.0';
    expectErr(await handler.handle(wrongWire), 'UNSUPPORTED_WIRE_VERSION');

    const wrongCommand = buildRequest();
    wrongCommand.commandCode = 'mold.releaseCustody';
    expectErr(await handler.handle(wrongCommand), 'UNSUPPORTED_COMMAND_CODE');
  });

  it('rejects missing or incomplete evidence revisions', async () => {
    const missingRepo = new InMemoryMoldCustodyRepo({
      events: [buildOriginalEvent()],
      evidence: [
        { revisionId: EVIDENCE_ERROR_ID, status: 'complete' },
        { revisionId: EVIDENCE_IMPACT_ID, status: 'complete' },
      ],
    });
    const missingError = expectErr(
      await buildHandler(missingRepo).handle(buildRequest()),
      'EVIDENCE_NOT_FOUND',
    );
    expect(missingError.details).toMatchObject({
      missingEvidenceRevisionIds: [EVIDENCE_CORRECTION_ID],
    });

    const incompleteRepo = buildRepo({ evidenceStatus: 'incomplete' });
    expectErr(await buildHandler(incompleteRepo).handle(buildRequest()), 'EVIDENCE_INCOMPLETE');
  });
});

/* -------------------------------------------------------------------------- */
/* 幂等 / 重复提交                                                             */
/* -------------------------------------------------------------------------- */

describe('mold.correctCustodyRecord - idempotency', () => {
  it('replays the identical receipt for a duplicate submission', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);

    const first = expectOk(await handler.handle(buildRequest()));
    const second = expectOk(await handler.handle(buildRequest()));

    expect(second).toEqual(first);
    expect(await repo.currentStreamVersion(MOLD_ID)).toBe(ORIGINAL_STREAM_VERSION + 1);
    expect(repo.listEvents().filter((event) => event.kind === 'custody_corrected')).toHaveLength(1);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);

    expectOk(await handler.handle(buildRequest()));

    const conflicting = buildRequest();
    conflicting.payload['correctedPosition'] = { siteId: 'SITE-A', locationCode: 'C-03-03' };
    const error = expectErr(await handler.handle(conflicting), 'IDEMPOTENCY_CONFLICT');
    expect(error.details).toMatchObject({ idempotencyKey: IDEMPOTENCY_KEY });
    expect(await repo.currentStreamVersion(MOLD_ID)).toBe(ORIGINAL_STREAM_VERSION + 1);
  });

  it('rejects a second, distinct command correcting the same original event', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);

    const first = expectOk(await handler.handle(buildRequest()));

    const retry = buildRequest();
    retry.header['commandId'] = '88888888-8888-4888-8888-888888888888';
    retry.header['idempotencyKey'] = 'idem-mold-correct-2';

    const error = expectErr(await handler.handle(retry), 'ALREADY_CORRECTED');
    expect(error.details).toMatchObject({ existingCorrectionEventId: first.result.eventId });
    expect(repo.listEvents().filter((event) => event.kind === 'custody_corrected')).toHaveLength(1);
  });
});
