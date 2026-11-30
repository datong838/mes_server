/**
 * Shard tenant migration state machine.
 *
 * Happy path:
 *   planned -> copying -> catching_up -> quiescing -> verified -> cutover
 *           -> observing -> completed
 *
 * Failure paths:
 *   any active state -> failed
 *   failed -> rollback_pending -> (rolled_back | failed)
 *
 * Terminal states: completed, rolled_back.
 */

export type MigrationState =
  | 'planned'
  | 'copying'
  | 'catching_up'
  | 'quiescing'
  | 'verified'
  | 'cutover'
  | 'observing'
  | 'completed'
  | 'failed'
  | 'rollback_pending'
  | 'rolled_back';

export const MIGRATION_STATES: readonly MigrationState[] = [
  'planned',
  'copying',
  'catching_up',
  'quiescing',
  'verified',
  'cutover',
  'observing',
  'completed',
  'failed',
  'rollback_pending',
  'rolled_back',
];

/** States from which a migration may still make forward progress. */
export const ACTIVE_STATES: readonly MigrationState[] = [
  'planned',
  'copying',
  'catching_up',
  'quiescing',
  'verified',
  'cutover',
  'observing',
];

/** Terminal states: no further transitions allowed. */
export const TERMINAL_STATES: readonly MigrationState[] = ['completed', 'rolled_back'];

const TRANSITIONS: Readonly<Record<MigrationState, readonly MigrationState[]>> = {
  planned: ['copying', 'failed'],
  copying: ['catching_up', 'failed'],
  catching_up: ['quiescing', 'failed'],
  quiescing: ['verified', 'failed'],
  verified: ['cutover', 'failed'],
  cutover: ['observing', 'failed'],
  observing: ['completed', 'failed'],
  completed: [],
  failed: ['rollback_pending'],
  rollback_pending: ['rolled_back', 'failed'],
  rolled_back: [],
};

export class InvalidTransitionError extends Error {
  readonly code = 'MIGRATION_INVALID_TRANSITION';
  constructor(
    readonly from: MigrationState,
    readonly to: MigrationState,
  ) {
    super(`invalid migration transition: ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export function isMigrationState(value: unknown): value is MigrationState {
  return typeof value === 'string' && (MIGRATION_STATES as readonly string[]).includes(value);
}

export function isTerminal(state: MigrationState): boolean {
  return TERMINAL_STATES.includes(state);
}

export function isActive(state: MigrationState): boolean {
  return ACTIVE_STATES.includes(state);
}

export function allowedNextStates(state: MigrationState): readonly MigrationState[] {
  return TRANSITIONS[state];
}

export function canTransition(from: MigrationState, to: MigrationState): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Assert a transition is legal, throwing InvalidTransitionError otherwise.
 * Returns the target state for convenient chaining.
 */
export function assertTransition(from: MigrationState, to: MigrationState): MigrationState {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(from, to);
  }
  return to;
}

/**
 * Pure transition helper: returns the next state or throws.
 */
export function transition(from: MigrationState, to: MigrationState): MigrationState {
  return assertTransition(from, to);
}
