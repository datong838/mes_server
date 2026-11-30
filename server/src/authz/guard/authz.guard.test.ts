import { describe, expect, it } from 'vitest';
import { AuthzGuard } from './authz.guard.js';
import type { ActorContext, GuardDeps, GuardRequest } from './authz.guard.js';
import { resolveRule, roleSatisfies } from './module-map.js';

function makeRequest(path: string): GuardRequest {
  return { path, headers: {} };
}

function makeDeps(actor: ActorContext | null, modules: string[]): GuardDeps {
  const entitled = new Set<string>(modules);
  return {
    whoami: async () => actor,
    entitledModules: async () => entitled,
  };
}

const operatorActor: ActorContext = {
  tenantId: 'tenant-1',
  actorId: 'actor-1',
  role: 'operator',
};

describe('AuthzGuard', () => {
  it('allows an entitled module with sufficient role', async () => {
    const guard = new AuthzGuard(makeDeps(operatorActor, ['orders']));
    const decision = await guard.check(makeRequest('/api/orders/list'));
    expect(decision.allowed).toBe(true);
    if (decision.allowed) {
      expect(decision.actor.actorId).toBe('actor-1');
      expect(decision.rule?.module).toBe('orders');
    }
  });

  it('rejects unauthenticated actor with UNAUTHENTICATED', async () => {
    const guard = new AuthzGuard(makeDeps(null, ['orders']));
    const decision = await guard.check(makeRequest('/api/orders/list'));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('rejects unentitled module with 403 body containing requiredModule', async () => {
    const guard = new AuthzGuard(makeDeps(operatorActor, ['reports']));
    const decision = await guard.check(makeRequest('/api/orders/list'));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.error.code).toBe('MODULE_NOT_ENTITLED');
      expect(decision.error.requiredModule).toBe('orders');
    }
  });

  it('rejects insufficient role with INSUFFICIENT_ROLE', async () => {
    const viewer: ActorContext = { ...operatorActor, role: 'viewer' };
    const guard = new AuthzGuard(makeDeps(viewer, ['orders']));
    const decision = await guard.check(makeRequest('/api/orders/list'));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.error.code).toBe('INSUFFICIENT_ROLE');
      expect(decision.error.requiredRole).toBe('operator');
      expect(decision.error.requiredModule).toBe('orders');
    }
  });

  it('is idempotent across repeated checks for the same request', async () => {
    const guard = new AuthzGuard(makeDeps(operatorActor, ['orders']));
    const first = await guard.check(makeRequest('/api/orders/list'));
    const second = await guard.check(makeRequest('/api/orders/list'));
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(first.allowed).toBe(second.allowed);
  });

  it('rejects invalid request shape', async () => {
    const guard = new AuthzGuard(makeDeps(operatorActor, ['orders']));
    const bad = { path: 123, headers: {} } as unknown as GuardRequest;
    const decision = await guard.check(bad);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.error.code).toBe('UNAUTHENTICATED');
    }
  });
});

describe('module-map', () => {
  it('resolves the longest matching prefix', () => {
    expect(resolveRule('/api/orders/123')?.module).toBe('orders');
    expect(resolveRule('/api/unknown/x')).toBeNull();
  });

  it('ranks roles correctly', () => {
    expect(roleSatisfies('admin', 'operator')).toBe(true);
    expect(roleSatisfies('viewer', 'operator')).toBe(false);
  });
});
