import { describe, expect, it, beforeEach } from 'vitest';
import {
  handleSendMessage,
  resetSendStore,
  previewTemplate,
  type SendDeps,
  type UserSigService,
} from './api.js';

function makeUserSig(): UserSigService {
  const signed: string[] = [];
  return {
    sign(uid: string, ttl: number): string {
      signed.push(`${uid}:${ttl}`);
      return `sig-${uid}`;
    },
    revoke(uid: string): void {
      signed.push(`revoke:${uid}`);
    },
  };
}

function makeDeps(): SendDeps {
  let counter = 0;
  return {
    accounts: [
      { agentId: 'agent-a', frozen: false },
      { agentId: 'agent-b', frozen: false },
      { agentId: 'agent-frozen', frozen: true },
    ],
    userSig: makeUserSig(),
    newId: (): string => {
      counter += 1;
      return `msg-${counter}`;
    },
    now: (): Date => new Date('2024-01-01T00:00:00.000Z'),
  };
}

const validPayload = {
  fromAgentId: 'agent-a',
  toAgentId: 'agent-b',
  templateId: 'task_assigned',
  variables: { taskId: 'T-1', assignee: '张三', deadline: '2024-02-01' },
  requestId: 'req-1',
};

describe('handleSendMessage', () => {
  beforeEach(() => {
    resetSendStore();
  });

  it('正常路径：发送成功并渲染模板', async () => {
    const deps = makeDeps();
    const result = await handleSendMessage(deps, validPayload);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.messageId).toBe('msg-1');
      expect(result.data.title).toBe('新任务指派');
      expect(result.data.body).toContain('T-1');
      expect(result.data.duplicate).toBe(false);
      expect(result.data.sentAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });

  it('参数非法：缺少必填字段返回错误码', async () => {
    const deps = makeDeps();
    const result = await handleSendMessage(deps, { fromAgentId: 'agent-a' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_TO');
    }
  });

  it('参数非法：冻结账号被拒绝', async () => {
    const deps = makeDeps();
    const result = await handleSendMessage(deps, {
      ...validPayload,
      fromAgentId: 'agent-frozen',
      requestId: 'req-frozen',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('FROM_FROZEN');
    }
  });

  it('重复提交：相同 requestId 幂等返回', async () => {
    const deps = makeDeps();
    const first = await handleSendMessage(deps, validPayload);
    const second = await handleSendMessage(deps, validPayload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.messageId).toBe(first.data.messageId);
      expect(second.data.duplicate).toBe(true);
    }
  });
});

describe('previewTemplate', () => {
  it('正常路径：渲染预览', () => {
    const result = previewTemplate('system_notice', { content: 'hello' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.body).toBe('hello');
    }
  });

  it('参数非法：缺少必填变量', () => {
    const result = previewTemplate('task_completed', { taskId: 'T-1' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MISSING_TEMPLATE_VAR');
    }
  });

  it('重复提交：相同输入结果稳定', () => {
    const a = previewTemplate('agent_offline', { agentId: 'agent-a' });
    const b = previewTemplate('agent_offline', { agentId: 'agent-a' });
    expect(a).toEqual(b);
  });
});
