import { resolveRule, roleSatisfies } from './module-map.js';
import type { ModuleRule, Role } from './module-map.js';

export interface GuardRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface ActorContext {
  tenantId: string;
  actorId: string;
  role: Role;
}

export type GuardDecision =
  | { allowed: true; actor: ActorContext; rule: ModuleRule | null }
  | { allowed: false; error: GuardErrorBody };

export interface GuardErrorBody {
  code: 'UNAUTHENTICATED' | 'MODULE_NOT_ENTITLED' | 'INSUFFICIENT_ROLE';
  message: string;
  requiredModule?: string;
  requiredRole?: Role;
}

export interface GuardDeps {
  whoami(req: GuardRequest): Promise<ActorContext | null>;
  entitledModules(tenantId: string): Promise<ReadonlySet<string>>;
}

function isActorContext(value: unknown): value is ActorContext {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.tenantId === 'string' &&
    typeof candidate.actorId === 'string' &&
    typeof candidate.role === 'string'
  );
}

export class AuthzGuard {
  private readonly deps: GuardDeps;

  constructor(deps: GuardDeps) {
    this.deps = deps;
  }

  async check(req: GuardRequest): Promise<GuardDecision> {
    if (req === null || typeof req !== 'object' || typeof req.path !== 'string') {
      return {
        allowed: false,
        error: { code: 'UNAUTHENTICATED', message: 'invalid guard request' },
      };
    }

    const actor = await this.deps.whoami(req);
    if (actor === null || !isActorContext(actor)) {
      return {
        allowed: false,
        error: { code: 'UNAUTHENTICATED', message: 'actor not authenticated' },
      };
    }

    const rule = resolveRule(req.path);
    if (rule === null) {
      return { allowed: true, actor, rule: null };
    }

    const entitled = await this.deps.entitledModules(actor.tenantId);
    if (!entitled.has(rule.module)) {
      return {
        allowed: false,
        error: {
          code: 'MODULE_NOT_ENTITLED',
          message: `module '${rule.module}' is not entitled for tenant`,
          requiredModule: rule.module,
        },
      };
    }

    if (!roleSatisfies(actor.role, rule.minRole)) {
      return {
        allowed: false,
        error: {
          code: 'INSUFFICIENT_ROLE',
          message: `role '${actor.role}' does not satisfy required role '${rule.minRole}'`,
          requiredModule: rule.module,
          requiredRole: rule.minRole,
        },
      };
    }

    return { allowed: true, actor, rule };
  }
}
