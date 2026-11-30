export type Role = 'viewer' | 'operator' | 'admin';

export interface ModuleRule {
  /** Module key that must be enabled for the tenant. */
  module: string;
  /** Minimum role required. Higher roles imply lower ones. */
  minRole: Role;
}

export const ROLE_RANK: Readonly<Record<Role, number>> = Object.freeze({
  viewer: 1,
  operator: 2,
  admin: 3,
});

export const MODULE_MAP: ReadonlyArray<{ prefix: string; rule: ModuleRule }> = Object.freeze([
  { prefix: '/api/authz/', rule: { module: 'authz', minRole: 'viewer' } },
  { prefix: '/api/orders/', rule: { module: 'orders', minRole: 'operator' } },
  { prefix: '/api/inventory/', rule: { module: 'inventory', minRole: 'operator' } },
  { prefix: '/api/reports/', rule: { module: 'reports', minRole: 'viewer' } },
  { prefix: '/api/admin/', rule: { module: 'admin', minRole: 'admin' } },
]);

export function resolveRule(path: string): ModuleRule | null {
  if (typeof path !== 'string' || path.length === 0) {
    return null;
  }
  let best: { prefix: string; rule: ModuleRule } | null = null;
  for (const entry of MODULE_MAP) {
    if (path.startsWith(entry.prefix)) {
      if (best === null || entry.prefix.length > best.prefix.length) {
        best = entry;
      }
    }
  }
  return best === null ? null : best.rule;
}

export function roleSatisfies(actual: Role, required: Role): boolean {
  const actualRank = ROLE_RANK[actual];
  const requiredRank = ROLE_RANK[required];
  if (actualRank === undefined || requiredRank === undefined) {
    return false;
  }
  return actualRank >= requiredRank;
}
