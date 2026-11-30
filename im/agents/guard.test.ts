import { describe, expect, it } from 'vitest';
import { AgentAccountGuard, createGuard, parseRegistry } from './guard.js';
import type { AccountsRegistry, SecretResolver } from './guard.js';

const registry: AccountsRegistry = parseRegistry({
  version: 1,
  module: 'I-AUTH',
  domain: 'im',
  environments: {
    sandbox: {
      sdkAppId: 1400000001,
      secretRef: 'env:IM_SANDBOX_SECRET',
      endpoint: 'https://console.tim.qq.com',
      isolated: true,
    },
    production: {
      sdkAppId: 1400000002,
      secretRef: 'env:IM_PRODUCTION_SECRET',
      endpoint: 'https://console.tim.qq.com',
      isolated: true,
    },
  },
  defaultEnvironment: 'sandbox',
  accounts: [
    {
      agentId: 'agent-support-01',
      displayName: 'Support Agent 01',
      role: 'support',
      environments: ['sandbox', 'production'],
      enabled: true,
      maxSessions: 50,
    },
    {
      agentId: 'agent-ops-01',
      displayName: 'Ops Agent 01',
      role: 'ops',
      environments: ['production'],
      enabled: false,
      maxSessions: 10,
    },
  ],
});

const secrets: SecretResolver = {
  resolve(secretRef: string): string | undefined {
    return secretRef === 'env:IM_SANDBOX_SECRET' || secretRef === 'env:IM_PRODUCTION_SECRET'
      ? 'resolved-secret'
      : undefined;
  },
};

function makeGuard(): AgentAccountGuard {
  return createGuard({ registry, secrets, now: () => 1_000_000 });
}

describe('AgentAccountGuard.authorize', () => {
  it('authorizes a registered agent in an allowed environment', () => {
    const guard = makeGuard();
    const result = guard.authorize({
      agentId: 'agent-support-01',
      environment: 'sandbox',
      requestId: 'req-00000001',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sdkAppId).toBe(1400000001);
      expect(result.endpoint).toBe('https://console.tim.qq.com');
      expect(result.secretRef).toBe('env:IM_SANDBOX_SECRET');
      expect(result.idempotentReplay).toBe(false);
    }
  });

  it('rejects invalid input parameters', () => {
    const guard = makeGuard();
    const badAgent = guard.authorize({
      agentId: 'BAD_ID',
      environment: 'sandbox',
      requestId: 'req-00000001',
    });
    expect(badAgent.ok).toBe(false);
    if (!badAgent.ok) {
      expect(badAgent.code).toBe('INVALID_INPUT');
    }

    const badEnv = guard.authorize({
      agentId: 'agent-support-01',
      environment: 'staging',
      requestId: 'req-00000001',
    });
    expect(badEnv.ok).toBe(false);
    if (!badEnv.ok) {
      expect(badEnv.code).toBe('INVALID_INPUT');
    }

    const badRequest = guard.authorize({
      agentId: 'agent-support-01',
      environment: 'sandbox',
      requestId: 'short',
    });
    expect(badRequest.ok).toBe(false);
    if (!badRequest.ok) {
      expect(badRequest.code).toBe('INVALID_INPUT');
    }
  });

  it('treats a repeated requestId as an idempotent replay', () => {
    const guard = makeGuard();
    const input = {
      agentId: 'agent-support-01',
      environment: 'sandbox',
      requestId: 'req-00000002',
    };
    const first = guard.authorize(input);
    const second = guard.authorize(input);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.idempotentReplay).toBe(false);
      expect(second.idempotentReplay).toBe(true);
      expect(second.sdkAppId).toBe(first.sdkAppId);
    }
  });

  it('rejects disabled agents and disallowed environments', () => {
    const guard = makeGuard();
    const disabled = guard.authorize({
      agentId: 'agent-ops-01',
      environment: 'production',
      requestId: 'req-00000003',
    });
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) {
      expect(disabled.code).toBe('AGENT_DISABLED');
    }

    const unknown = guard.authorize({
      agentId: 'agent-missing-01',
      environment: 'sandbox',
      requestId: 'req-00000004',
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.code).toBe('UNKNOWN_AGENT');
    }
  });

  it('reports missing secrets without leaking secret values', () => {
    const guard = createGuard({
      registry,
      secrets: { resolve: () => undefined },
      now: () => 1_000_000,
    });
    const result = guard.authorize({
      agentId: 'agent-support-01',
      environment: 'production',
      requestId: 'req-00000005',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('SECRET_MISSING');
      expect(JSON.stringify(result)).not.toContain('resolved-secret');
    }
  });
});

describe('parseRegistry', () => {
  it('rejects registries that share sdkAppId across environments', () => {
    expect(() =>
      parseRegistry({
        version: 1,
        module: 'I-AUTH',
        domain: 'im',
        environments: {
          sandbox: {
            sdkAppId: 1400000001,
            secretRef: 'env:A',
            endpoint: 'https://console.tim.qq.com',
            isolated: true,
          },
          production: {
            sdkAppId: 1400000001,
            secretRef: 'env:B',
            endpoint: 'https://console.tim.qq.com',
            isolated: true,
          },
        },
        defaultEnvironment: 'sandbox',
        accounts: [
          {
            agentId: 'agent-support-01',
            displayName: 'Support Agent 01',
            role: 'support',
            environments: ['sandbox'],
            enabled: true,
            maxSessions: 5,
          },
        ],
      }),
    ).toThrow(/distinct sdkAppId/);
  });
});
