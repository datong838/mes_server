import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchGroupEvents,
  genAdminUserSig,
  GROUP_EVENT_PATH,
  IM_CONSOLE_HOST,
  isPollError,
  PollError,
  setHttpTransport,
  type HttpCall,
  type HttpReply,
} from './fetch.js';

const creds = {
  sdkAppId: 1600175729,
  secretKey: 'test-secret-key',
  adminIdentifier: 'administrator',
};

function makeReply(events: unknown[]): HttpReply {
  return {
    statusCode: 200,
    body: JSON.stringify({
      ActionStatus: 'OK',
      ErrorCode: 0,
      ErrorInfo: '',
      GroupEventList: events,
    }),
  };
}

async function expectPollError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(isPollError(error)).toBe(true);
    expect((error as PollError).code).toBe(code);
    return;
  }
  throw new Error(`expected PollError(${code}) but the call resolved`);
}

afterEach(() => {
  setHttpTransport(null);
});

describe('fetchGroupEvents', () => {
  it('normalizes group events pulled from console.tim.qq.com with an admin UserSig', async () => {
    const calls: HttpCall[] = [];
    setHttpTransport(async (call) => {
      calls.push(call);
      return makeReply([
        { GroupId: 'g-1', Seq: 12, EventType: 'Join', MemberAccount: 'user-a', EventTime: 1700000000 },
        {
          GroupId: 'g-2',
          Seq: 11,
          EventType: 'Quit',
          MemberList: [{ Member_Account: 'user-b' }],
          EventTime: 1700000001000,
        },
      ]);
    });

    const result = await fetchGroupEvents(creds, { fromSeq: 10, limit: 50 });

    expect(result.events.map((event) => [event.groupId, event.seq, event.type, event.memberAccount])).toEqual([
      ['g-2', 11, 'member_leave', 'user-b'],
      ['g-1', 12, 'member_join', 'user-a'],
    ]);
    expect(result.events[0]?.timestamp).toBe(1700000001000);
    expect(result.events[1]?.timestamp).toBe(1700000000000);
    expect(result.nextSeq).toBe(12);
    expect(result.hasMore).toBe(false);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const url = new URL(call.url);
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe(IM_CONSOLE_HOST);
    expect(url.pathname).toBe(GROUP_EVENT_PATH);
    expect(url.searchParams.get('sdkappid')).toBe('1600175729');
    expect(url.searchParams.get('identifier')).toBe('administrator');
    expect(url.searchParams.get('usersig')).toBeTruthy();
    expect(url.searchParams.get('random')).toBeTruthy();
    expect(call.method).toBe('POST');
    expect(call.headers['content-type']).toBe('application/json');
    expect(JSON.parse(call.body)).toEqual({ Seq: 10, ReqMsgNumber: 50 });
  });

  it('rejects invalid options and credentials with typed error codes', async () => {
    setHttpTransport(async () => makeReply([]));

    await expectPollError(fetchGroupEvents(creds, { fromSeq: -1 }), 'INVALID_OPTIONS');
    await expectPollError(fetchGroupEvents(creds, { fromSeq: 0, limit: 0 }), 'INVALID_OPTIONS');
    await expectPollError(fetchGroupEvents(creds, { fromSeq: 0, limit: 5000 }), 'INVALID_OPTIONS');
    await expectPollError(fetchGroupEvents(creds, { fromSeq: 0, timeoutMs: 0 }), 'INVALID_OPTIONS');
    await expectPollError(fetchGroupEvents({ ...creds, secretKey: '' }, { fromSeq: 0 }), 'INVALID_CREDENTIALS');
    await expectPollError(
      fetchGroupEvents({ ...creds, adminIdentifier: '   ' }, { fromSeq: 0 }),
      'INVALID_CREDENTIALS',
    );
  });

  it('is idempotent when the same seq is polled twice', async () => {
    const bodies: string[] = [];
    setHttpTransport(async (call) => {
      bodies.push(call.body);
      return makeReply([
        { GroupId: 'g-1', Seq: 21, EventType: 'Join', MemberAccount: 'user-a', EventTime: 1700000000 },
      ]);
    });

    const first = await fetchGroupEvents(creds, { fromSeq: 20 });
    const second = await fetchGroupEvents(creds, { fromSeq: 20 });

    expect(first).toEqual(second);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(first.nextSeq).toBe(21);
  });

  it('surfaces upstream, HTTP, transport and parse failures as PollError', async () => {
    setHttpTransport(async () => ({
      statusCode: 200,
      body: JSON.stringify({ ActionStatus: 'FAIL', ErrorCode: 10004, ErrorInfo: 'invalid usersig' }),
    }));
    await expectPollError(fetchGroupEvents(creds, { fromSeq: 0 }), 'UPSTREAM_ERROR');

    setHttpTransport(async () => ({ statusCode: 500, body: 'boom' }));
    await expectPollError(fetchGroupEvents(creds, { fromSeq: 0 }), 'HTTP_ERROR');

    setHttpTransport(async () => {
      throw new Error('socket hang up');
    });
    await expectPollError(fetchGroupEvents(creds, { fromSeq: 0 }), 'NETWORK_ERROR');

    setHttpTransport(async () => ({ statusCode: 200, body: '<<not-json>>' }));
    await expectPollError(fetchGroupEvents(creds, { fromSeq: 0 }), 'PARSE_ERROR');
  });
});

describe('genAdminUserSig', () => {
  it('returns appid.identifier.expire.signature', () => {
    const usersig = genAdminUserSig(creds, 1800);
    const parts = usersig.split('.');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('1600175729');
    expect(parts[1]).toBe('administrator');
    expect(Number(parts[2])).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(parts[3]!.length).toBeGreaterThan(20);
  });

  it('rejects invalid expiry', () => {
    try {
      genAdminUserSig(creds, 0);
      throw new Error('expected PollError');
    } catch (error) {
      expect(isPollError(error)).toBe(true);
      expect((error as PollError).code).toBe('INVALID_OPTIONS');
    }
  });
});
