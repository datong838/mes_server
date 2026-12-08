import { afterEach, describe, expect, it } from 'vitest';
import { setHttpTransport, PollError, isPollError } from './fetch.js';
import { fetchGroupMessages, GROUP_MSG_PATH, type NormalizedMessage } from './messages.js';

const creds = { sdkAppId: 1600175729, secretKey: 'test-secret-key', adminIdentifier: 'administrator' };

function reply(msgs: unknown[]): { statusCode: number; body: string } {
  return {
    statusCode: 200,
    body: JSON.stringify({ ActionStatus: 'OK', ErrorCode: 0, ErrorInfo: '', GroupId: 'g-1', MsgList: msgs }),
  };
}

afterEach(() => {
  setHttpTransport(null);
});

describe('fetchGroupMessages', () => {
  it('归一化消息并按 SEQ 升序返回，游标取最大值', async () => {
    const calls: string[] = [];
    setHttpTransport(async (call) => {
      calls.push(call.body);
      return reply([
        {
          From_Account: 'm_1001',
          MsgSeq: 12,
          MsgRandom: 998877,
          MsgTime: 1700000001,
          MsgType: 'TIMTextElem',
          MsgBody: [{ MsgType: 'TIMTextElem', MsgContent: { Text: '第二条' } }],
        },
        {
          From_Account: 'agent_qa_assistant',
          MsgSeq: 11,
          MsgRandom: 112233,
          MsgTime: 1700000000,
          MsgType: 'TIMTextElem',
          MsgBody: [{ MsgType: 'TIMTextElem', MsgContent: { Text: '第一条' } }],
        },
      ]);
    });

    const result = await fetchGroupMessages(creds, 'g-1', { lastSeq: 10, count: 20 });

    expect(result.messages.map((m) => m.seq)).toEqual([11, 12]);
    expect(result.lastSeq).toBe(12);
    expect(result.hasMore).toBe(false);

    const first = result.messages[0] as NormalizedMessage;
    expect(first.groupId).toBe('g-1');
    expect(first.senderId).toBe('agent_qa_assistant');
    expect(first.text).toBe('第一条');
    expect(first.msgType).toBe('text');
    expect(first.msgId).toBe('11_112233');
    expect(first.eventTime).toBe(1700000000000);

    // 请求体带上游约定字段
    expect(JSON.parse(calls[0]!)).toEqual({ GroupId: 'g-1', ReqMsgNumber: 20, LastMsgSeq: 10, LastMsgTime: 0 });
  });

  it('只保留比游标新的消息（防上游回放旧数据）', async () => {
    setHttpTransport(async () =>
      reply([
        { From_Account: 'm_1', MsgSeq: 5, MsgRandom: 1, MsgTime: 1700000000, MsgType: 'TIMTextElem', MsgBody: [] },
        { From_Account: 'm_1', MsgSeq: 9, MsgRandom: 2, MsgTime: 1700000001, MsgType: 'TIMTextElem', MsgBody: [] },
      ]),
    );

    const result = await fetchGroupMessages(creds, 'g-1', { lastSeq: 7 });
    expect(result.messages.map((m) => m.seq)).toEqual([9]);
    expect(result.lastSeq).toBe(9);
  });

  it('非文本消息保留类型但 text 为空', async () => {
    setHttpTransport(async () =>
      reply([
        {
          From_Account: 'm_1',
          MsgSeq: 20,
          MsgRandom: 7,
          MsgTime: 1700000002,
          MsgType: 'TIMImageElem',
          MsgBody: [{ MsgType: 'TIMImageElem', MsgContent: { URL: 'https://x/y.png' } }],
        },
      ]),
    );

    const result = await fetchGroupMessages(creds, 'g-1', { lastSeq: 0 });
    expect(result.messages[0]?.msgType).toBe('image');
    expect(result.messages[0]?.text).toBe('');
  });

  it('兼容实测字段 RspMsgList / MsgTimeStamp（与文档示例不同）', async () => {
    setHttpTransport(async () => ({
      statusCode: 200,
      body: JSON.stringify({
        ActionStatus: 'OK',
        ErrorCode: 0,
        GroupId: 'g-1',
        IsFinished: 1,
        RspMsgList: [
          {
            From_Account: 'administrator',
            MsgSeq: 3,
            MsgRandom: 20261210,
            MsgTimeStamp: 1796690379,
            MsgBody: [{ MsgType: 'TIMTextElem', MsgContent: { Text: '内部报价 测试三' } }],
          },
        ],
      }),
    }));

    const result = await fetchGroupMessages(creds, 'g-1', { lastSeq: 0, count: 20 });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.seq).toBe(3);
    expect(result.messages[0]?.text).toBe('内部报价 测试三');
    expect(result.messages[0]?.eventTime).toBe(1796690379000);
    // 群消息顶层没有 MsgType，类型取自 MsgBody[0]
    expect(result.messages[0]?.msgType).toBe('text');
  });

  it('参数非法与上游失败都映射成 PollError', async () => {
    setHttpTransport(async () => reply([]));

    await expect(fetchGroupMessages(creds, '', {})).rejects.toBeInstanceOf(PollError);
    await expect(fetchGroupMessages(creds, 'g', { lastSeq: -1 })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(fetchGroupMessages(creds, 'g', { count: 0 })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(fetchGroupMessages(creds, 'g', { count: 101 })).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });

    setHttpTransport(async () => ({
      statusCode: 200,
      body: JSON.stringify({ ActionStatus: 'FAIL', ErrorCode: 10004, ErrorInfo: 'invalid usersig' }),
    }));
    await expect(fetchGroupMessages(creds, 'g', {})).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

    setHttpTransport(async () => ({ statusCode: 502, body: 'bad gateway' }));
    await expect(fetchGroupMessages(creds, 'g', {})).rejects.toMatchObject({ code: 'HTTP_ERROR' });

    setHttpTransport(async () => {
      throw new Error('socket hang up');
    });
    try {
      await fetchGroupMessages(creds, 'g', {});
      throw new Error('should throw');
    } catch (error) {
      expect(isPollError(error)).toBe(true);
      expect((error as PollError).code).toBe('NETWORK_ERROR');
    }

    setHttpTransport(async () => ({ statusCode: 200, body: '<<not json>>' }));
    await expect(fetchGroupMessages(creds, 'g', {})).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });

  it('请求打到 group_msg_get_simple', async () => {
    let url = '';
    setHttpTransport(async (call) => {
      url = call.url;
      return reply([]);
    });
    await fetchGroupMessages(creds, 'g-1', {});
    const parsed = new URL(url);
    expect(parsed.pathname).toBe(GROUP_MSG_PATH);
    expect(parsed.searchParams.get('sdkappid')).toBe('1600175729');
    expect(parsed.searchParams.get('usersig')).toBeTruthy();
  });
});
