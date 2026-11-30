import { randomUUID } from 'node:crypto';

export interface FormulaSimulateDraftRequest {
  formulaId: string;
  draftExpression: string;
  variables?: Record<string, number>;
  requestId?: string;
}

export interface FormulaSimulateDraftResponse {
  simulationId: string;
  formulaId: string;
  expression: string;
  result: number;
  evaluatedVariables: Record<string, number>;
  warnings: string[];
}

export type FormulaSimulateDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'FORMULA_NOT_FOUND'
  | 'EXPRESSION_PARSE_ERROR'
  | 'UNKNOWN_VARIABLE'
  | 'DUPLICATE_REQUEST';

export interface FormulaSimulateDraftError {
  code: FormulaSimulateDraftErrorCode;
  message: string;
}

export type FormulaSimulateDraftResult =
  | { ok: true; value: FormulaSimulateDraftResponse }
  | { ok: false; error: FormulaSimulateDraftError };

export interface FormulaRecord {
  id: string;
  name: string;
  expression: string;
  variables: string[];
}

export interface FormulaRepo {
  findById(id: string): Promise<FormulaRecord | null>;
}

export interface SimulationRepo {
  findByRequestId(requestId: string): Promise<FormulaSimulateDraftResponse | null>;
  save(requestId: string, response: FormulaSimulateDraftResponse): Promise<void>;
}

export interface HandlerDeps {
  formulaRepo: FormulaRepo;
  simulationRepo: SimulationRepo;
  newId?: () => string;
}

interface ParsedToken {
  kind: 'number' | 'variable' | 'operator' | 'paren';
  value: string;
}

const OPERATORS = new Set(['+', '-', '*', '/']);

function tokenize(expression: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'paren', value: ch });
      i += 1;
      continue;
    }
    if (OPERATORS.has(ch)) {
      tokens.push({ kind: 'operator', value: ch });
      i += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let num = '';
      while (i < expression.length && ((expression[i] >= '0' && expression[i] <= '9') || expression[i] === '.')) {
        num += expression[i];
        i += 1;
      }
      tokens.push({ kind: 'number', value: num });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let name = '';
      while (
        i < expression.length &&
        ((expression[i] >= 'a' && expression[i] <= 'z') ||
          (expression[i] >= 'A' && expression[i] <= 'Z') ||
          (expression[i] >= '0' && expression[i] <= '9') ||
          expression[i] === '_')
      ) {
        name += expression[i];
        i += 1;
      }
      tokens.push({ kind: 'variable', value: name });
      continue;
    }
    throw new Error(`Unexpected character '${ch}' at position ${i}`);
  }
  return tokens;
}

class ExpressionParser {
  private pos = 0;

  constructor(
    private readonly tokens: ParsedToken[],
    private readonly variables: Record<string, number>,
    private readonly knownVariables: Set<string>,
  ) {}

  parse(): number {
    const value = this.parseExpression();
    if (this.pos !== this.tokens.length) {
      throw new Error('Unexpected trailing tokens in expression');
    }
    return value;
  }

  private peek(): ParsedToken | undefined {
    return this.tokens[this.pos];
  }

  private parseExpression(): number {
    let left = this.parseTerm();
    for (;;) {
      const token = this.peek();
      if (token && token.kind === 'operator' && (token.value === '+' || token.value === '-')) {
        this.pos += 1;
        const right = this.parseTerm();
        left = token.value === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  private parseTerm(): number {
    let left = this.parseFactor();
    for (;;) {
      const token = this.peek();
      if (token && token.kind === 'operator' && (token.value === '*' || token.value === '/')) {
        this.pos += 1;
        const right = this.parseFactor();
        if (token.value === '*') {
          left = left * right;
        } else {
          if (right === 0) {
            throw new Error('Division by zero');
          }
          left = left / right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  private parseFactor(): number {
    const token = this.peek();
    if (!token) {
      throw new Error('Unexpected end of expression');
    }
    if (token.kind === 'operator' && token.value === '-') {
      this.pos += 1;
      return -this.parseFactor();
    }
    if (token.kind === 'number') {
      this.pos += 1;
      const parsed = Number(token.value);
      if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid number literal '${token.value}'`);
      }
      return parsed;
    }
    if (token.kind === 'variable') {
      this.pos += 1;
      if (!this.knownVariables.has(token.value)) {
        throw new Error(`Unknown variable '${token.value}'`);
      }
      const value = this.variables[token.value];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Missing value for variable '${token.value}'`);
      }
      return value;
    }
    if (token.kind === 'paren' && token.value === '(') {
      this.pos += 1;
      const value = this.parseExpression();
      const closing = this.peek();
      if (!closing || closing.kind !== 'paren' || closing.value !== ')') {
        throw new Error('Missing closing parenthesis');
      }
      this.pos += 1;
      return value;
    }
    throw new Error(`Unexpected token '${token.value}'`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): FormulaSimulateDraftResult | FormulaSimulateDraftRequest {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.formulaId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'formulaId is required' } };
  }
  if (!isNonEmptyString(raw.draftExpression)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftExpression is required' } };
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string' } };
  }
  let variables: Record<string, number> | undefined;
  if (raw.variables !== undefined) {
    if (raw.variables == null || typeof raw.variables !== 'object' || Array.isArray(raw.variables)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'variables must be an object' } };
    }
    const vars: Record<string, number> = {};
    for (const [key, val] of Object.entries(raw.variables as Record<string, unknown>)) {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `variable '${key}' must be a finite number` } };
      }
      vars[key] = val;
    }
    variables = vars;
  }
  const request: FormulaSimulateDraftRequest = {
    formulaId: raw.formulaId,
    draftExpression: raw.draftExpression,
  };
  if (variables !== undefined) {
    request.variables = variables;
  }
  if (raw.requestId !== undefined) {
    request.requestId = raw.requestId;
  }
  return request;
}

function isErrorResult(value: FormulaSimulateDraftResult | FormulaSimulateDraftRequest): value is FormulaSimulateDraftResult {
  return (value as FormulaSimulateDraftResult).ok !== undefined;
}

export async function simulateDraft(
  input: unknown,
  deps: HandlerDeps,
): Promise<FormulaSimulateDraftResult> {
  const validated = validateRequest(input);
  if (isErrorResult(validated)) {
    return validated;
  }
  const request = validated;
  const newId = deps.newId ?? randomUUID;

  if (request.requestId !== undefined) {
    const existing = await deps.simulationRepo.findByRequestId(request.requestId);
    if (existing) {
      return { ok: true, value: existing };
    }
  }

  const formula = await deps.formulaRepo.findById(request.formulaId);
  if (!formula) {
    return { ok: false, error: { code: 'FORMULA_NOT_FOUND', message: `formula '${request.formulaId}' not found` } };
  }

  let tokens: ParsedToken[];
  try {
    tokens = tokenize(request.draftExpression);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'invalid expression';
    return { ok: false, error: { code: 'EXPRESSION_PARSE_ERROR', message } };
  }

  const knownVariables = new Set<string>(formula.variables);
  const providedVariables = request.variables ?? {};
  const evaluatedVariables: Record<string, number> = {};
  const warnings: string[] = [];
  for (const name of knownVariables) {
    const value = providedVariables[name];
    if (typeof value === 'number' && Number.isFinite(value)) {
      evaluatedVariables[name] = value;
    } else {
      warnings.push(`variable '${name}' not provided`);
    }
  }
  for (const name of Object.keys(providedVariables)) {
    if (!knownVariables.has(name)) {
      warnings.push(`variable '${name}' is not declared by formula`);
    }
  }

  let result: number;
  try {
    const parser = new ExpressionParser(tokens, evaluatedVariables, knownVariables);
    result = parser.parse();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'invalid expression';
    if (message.startsWith('Unknown variable')) {
      return { ok: false, error: { code: 'UNKNOWN_VARIABLE', message } };
    }
    return { ok: false, error: { code: 'EXPRESSION_PARSE_ERROR', message } };
  }

  const response: FormulaSimulateDraftResponse = {
    simulationId: newId(),
    formulaId: formula.id,
    expression: request.draftExpression,
    result,
    evaluatedVariables,
    warnings,
  };

  if (request.requestId !== undefined) {
    await deps.simulationRepo.save(request.requestId, response);
  }

  return { ok: true, value: response };
}
