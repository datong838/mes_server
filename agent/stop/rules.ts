/**
 * Z2-stop-rules — stop rule definitions, validation and evaluation.
 *
 * Module A-CAP, domain agent. Pure functions, no I/O.
 */

export type StopSeverity = "hard" | "soft";

export type StopRuleKind =
  | "max_steps"
  | "max_tokens"
  | "max_wall_ms"
  | "max_consecutive_failures"
  | "max_cost_usd"
  | "forbidden_output";

export interface StopRule {
  readonly id: string;
  readonly kind: StopRuleKind;
  readonly severity: StopSeverity;
  /** Numeric threshold for numeric rule kinds. */
  readonly threshold?: number;
  /** Pattern (literal substring) for forbidden_output. */
  readonly pattern?: string;
  readonly description: string;
}

export interface RunSnapshot {
  readonly steps: number;
  readonly tokens: number;
  readonly wallMs: number;
  readonly consecutiveFailures: number;
  readonly costUsd: number;
  readonly lastOutput: string;
}

export interface StopDecision {
  readonly stop: boolean;
  readonly severity: StopSeverity | null;
  readonly triggered: readonly string[];
  readonly reasons: readonly string[];
}

export type StopRuleErrorCode =
  | "INVALID_RULE"
  | "INVALID_SNAPSHOT"
  | "DUPLICATE_RULE_ID"
  | "UNKNOWN_RULE_KIND";

export class StopRuleError extends Error {
  readonly code: StopRuleErrorCode;

  constructor(code: StopRuleErrorCode, message: string) {
    super(message);
    this.name = "StopRuleError";
    this.code = code;
  }
}

const NUMERIC_KINDS: readonly StopRuleKind[] = [
  "max_steps",
  "max_tokens",
  "max_wall_ms",
  "max_consecutive_failures",
  "max_cost_usd",
];

const ALL_KINDS: readonly StopRuleKind[] = [...NUMERIC_KINDS, "forbidden_output"];

function isStopRuleKind(value: unknown): value is StopRuleKind {
  return typeof value === "string" && (ALL_KINDS as readonly string[]).includes(value);
}

function isStopSeverity(value: unknown): value is StopSeverity {
  return value === "hard" || value === "soft";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Validate a single stop rule. Returns the same rule on success, throws
 * StopRuleError with a precise code otherwise.
 */
export function validateRule(rule: StopRule): StopRule {
  if (rule == null || typeof rule !== "object") {
    throw new StopRuleError("INVALID_RULE", "rule must be an object");
  }
  if (!isNonEmptyString(rule.id)) {
    throw new StopRuleError("INVALID_RULE", "rule.id must be a non-empty string");
  }
  if (!isStopRuleKind(rule.kind)) {
    throw new StopRuleError(
      "UNKNOWN_RULE_KIND",
      `rule ${rule.id}: unknown kind ${String(rule.kind)}`,
    );
  }
  if (!isStopSeverity(rule.severity)) {
    throw new StopRuleError(
      "INVALID_RULE",
      `rule ${rule.id}: severity must be "hard" or "soft"`,
    );
  }
  if (!isNonEmptyString(rule.description)) {
    throw new StopRuleError(
      "INVALID_RULE",
      `rule ${rule.id}: description must be a non-empty string`,
    );
  }

  if (rule.kind === "forbidden_output") {
    if (!isNonEmptyString(rule.pattern)) {
      throw new StopRuleError(
        "INVALID_RULE",
        `rule ${rule.id}: forbidden_output requires a non-empty pattern`,
      );
    }
  } else {
    if (!isFiniteNumber(rule.threshold)) {
      throw new StopRuleError(
        "INVALID_RULE",
        `rule ${rule.id}: ${rule.kind} requires a finite numeric threshold`,
      );
    }
    if (rule.threshold < 0) {
      throw new StopRuleError(
        "INVALID_RULE",
        `rule ${rule.id}: threshold must be >= 0`,
      );
    }
  }

  return rule;
}

/**
 * Validate a run snapshot. Returns the same snapshot on success, throws
 * StopRuleError otherwise.
 */
export function validateSnapshot(snapshot: RunSnapshot): RunSnapshot {
  if (snapshot == null || typeof snapshot !== "object") {
    throw new StopRuleError("INVALID_SNAPSHOT", "snapshot must be an object");
  }
  const numericFields: readonly (keyof RunSnapshot)[] = [
    "steps",
    "tokens",
    "wallMs",
    "consecutiveFailures",
    "costUsd",
  ];
  for (const field of numericFields) {
    const value = snapshot[field];
    if (!isFiniteNumber(value)) {
      throw new StopRuleError(
        "INVALID_SNAPSHOT",
        `snapshot.${String(field)} must be a finite number`,
      );
    }
    if (value < 0) {
      throw new StopRuleError(
        "INVALID_SNAPSHOT",
        `snapshot.${String(field)} must be >= 0`,
      );
    }
  }
  if (typeof snapshot.lastOutput !== "string") {
    throw new StopRuleError(
      "INVALID_SNAPSHOT",
      "snapshot.lastOutput must be a string",
    );
  }
  return snapshot;
}

/**
 * Validate and de-duplicate a rule set. Throws on invalid rules or duplicate ids.
 */
export function buildRuleSet(rules: readonly StopRule[]): readonly StopRule[] {
  if (!Array.isArray(rules)) {
    throw new StopRuleError("INVALID_RULE", "rules must be an array");
  }
  const seen = new Set<string>();
  const out: StopRule[] = [];
  for (const rule of rules) {
    const validated = validateRule(rule);
    if (seen.has(validated.id)) {
      throw new StopRuleError(
        "DUPLICATE_RULE_ID",
        `duplicate rule id: ${validated.id}`,
      );
    }
    seen.add(validated.id);
    out.push(validated);
  }
  return out;
}

function numericValueFor(kind: StopRuleKind, snapshot: RunSnapshot): number {
  switch (kind) {
    case "max_steps":
      return snapshot.steps;
    case "max_tokens":
      return snapshot.tokens;
    case "max_wall_ms":
      return snapshot.wallMs;
    case "max_consecutive_failures":
      return snapshot.consecutiveFailures;
    case "max_cost_usd":
      return snapshot.costUsd;
    default:
      return 0;
  }
}

/**
 * Evaluate all rules against a snapshot. A rule triggers when the observed
 * value strictly exceeds its threshold, or when the forbidden pattern is a
 * substring of lastOutput. The decision severity is the strongest triggered
 * severity (hard beats soft).
 */
export function evaluateStopRules(
  rules: readonly StopRule[],
  snapshot: RunSnapshot,
): StopDecision {
  const validatedRules = buildRuleSet(rules);
  const validatedSnapshot = validateSnapshot(snapshot);

  const triggered: string[] = [];
  const reasons: string[] = [];
  let hard = false;
  let soft = false;

  for (const rule of validatedRules) {
    let hit = false;
    if (rule.kind === "forbidden_output") {
      const pattern = rule.pattern ?? "";
      hit = pattern.length > 0 && validatedSnapshot.lastOutput.includes(pattern);
    } else {
      const threshold = rule.threshold ?? 0;
      hit = numericValueFor(rule.kind, validatedSnapshot) > threshold;
    }
    if (hit) {
      triggered.push(rule.id);
      reasons.push(`${rule.id}: ${rule.description}`);
      if (rule.severity === "hard") {
        hard = true;
      } else {
        soft = true;
      }
    }
  }

  const stop = triggered.length > 0;
  const severity: StopSeverity | null = hard ? "hard" : soft ? "soft" : null;

  return { stop, severity, triggered, reasons };
}

export const DEFAULT_STOP_RULES: readonly StopRule[] = buildRuleSet([
  {
    id: "steps-limit",
    kind: "max_steps",
    severity: "hard",
    threshold: 200,
    description: "agent exceeded the maximum number of steps",
  },
  {
    id: "tokens-limit",
    kind: "max_tokens",
    severity: "hard",
    threshold: 500000,
    description: "agent exceeded the maximum token budget",
  },
  {
    id: "wall-time-limit",
    kind: "max_wall_ms",
    severity: "hard",
    threshold: 600000,
    description: "agent exceeded the maximum wall-clock time",
  },
  {
    id: "consecutive-failures",
    kind: "max_consecutive_failures",
    severity: "hard",
    threshold: 5,
    description: "agent hit too many consecutive failures",
  },
  {
    id: "cost-limit",
    kind: "max_cost_usd",
    severity: "soft",
    threshold: 10,
    description: "agent exceeded the soft cost budget",
  },
  {
    id: "forbidden-secret-leak",
    kind: "forbidden_output",
    severity: "hard",
    pattern: "BEGIN PRIVATE KEY",
    description: "agent output contains a private key marker",
  },
]);
