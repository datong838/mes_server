import { randomUUID } from 'node:crypto';

/**
 * formula.compileDraft
 *
 * 编译公式草稿：接收公式源码 + 变量声明，做语法/语义校验并产出规范化 AST 描述。
 * 分层：handler（入参校验 + 编排） / service（编译业务） / repo（草稿持久化，内存实现）。
 */

export type FormulaValueType = 'number' | 'string' | 'boolean' | 'date';

export interface FormulaVariableDecl {
  name: string;
  type: FormulaValueType;
}

export interface CompileDraftRequest {
  draftId?: string;
  expression: string;
  variables?: FormulaVariableDecl[];
  /** 幂等键：同一 idempotencyKey 重复提交返回首次结果 */
  idempotencyKey?: string;
}

export type FormulaAstNode =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'variable'; name: string }
  | { kind: 'unary'; op: '-' | '!'; operand: FormulaAstNode }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||'; left: FormulaAstNode; right: FormulaAstNode }
  | { kind: 'call'; callee: string; args: FormulaAstNode[] };

export interface CompileDraftResponse {
  draftId: string;
  compiled: boolean;
  ast: FormulaAstNode | null;
  normalized: string;
  referencedVariables: string[];
  errors: CompileError[];
  compiledAt: string;
}

export interface CompileError {
  code: string;
  message: string;
  position: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'EMPTY_EXPRESSION'
  | 'EXPRESSION_TOO_LONG'
  | 'PARSE_ERROR'
  | 'UNKNOWN_VARIABLE'
  | 'DUPLICATE_VARIABLE'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export interface HandlerSuccess {
  ok: true;
  data: CompileDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

const MAX_EXPRESSION_LENGTH = 4096;
const ALLOWED_TYPES: ReadonlySet<string> = new Set(['number', 'string', 'boolean', 'date']);
const ALLOWED_FUNCTIONS: ReadonlySet<string> = new Set(['abs', 'min', 'max', 'round', 'floor', 'ceil', 'len', 'concat']);

/* ------------------------------------------------------------------ */
/* repo 层：草稿与幂等记录（内存实现，接口稳定可替换为真实存储）        */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  draftId: string;
  expression: string;
  normalized: string;
  ast: FormulaAstNode | null;
  compiled: boolean;
  errors: CompileError[];
  referencedVariables: string[];
  compiledAt: string;
}

export interface CompileDraftRepo {
  findByIdempotencyKey(key: string): DraftRecord | undefined;
  save(record: DraftRecord, idempotencyKey?: string): void;
  findById(draftId: string): DraftRecord | undefined;
}

export function createInMemoryRepo(): CompileDraftRepo {
  const byId = new Map<string, DraftRecord>();
  const byIdem = new Map<string, string>();
  return {
    findByIdempotencyKey(key: string): DraftRecord | undefined {
      const id = byIdem.get(key);
      if (id === undefined) return undefined;
      return byId.get(id);
    },
    save(record: DraftRecord, idempotencyKey?: string): void {
      byId.set(record.draftId, record);
      if (idempotencyKey !== undefined && idempotencyKey !== '') {
        byIdem.set(idempotencyKey, record.draftId);
      }
    },
    findById(draftId: string): DraftRecord | undefined {
      return byId.get(draftId);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 词法分析                                                            */
/* ------------------------------------------------------------------ */

type TokenType = 'number' | 'string' | 'ident' | 'op' | 'punct' | 'eof';

interface Token {
  type: TokenType;
  value: string;
  position: number;
}

class FormulaSyntaxError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(message);
    this.name = 'FormulaSyntaxError';
    this.position = position;
  }
}

const TWO_CHAR_OPS: ReadonlyArray<string> = ['==', '!=', '<=', '>=', '&&', '||'];
const ONE_CHAR_OPS: ReadonlySet<string> = new Set(['+', '-', '*', '/', '%', '<', '>', '!']);
const PUNCT: ReadonlySet<string> = new Set(['(', ')', ',']);

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i] as string;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (isDigit(ch) || (ch === '.' && i + 1 < input.length && isDigit(input[i + 1] as string))) {
      const start = i;
      let seenDot = false;
      while (i < input.length) {
        const c = input[i] as string;
        if (isDigit(c)) {
          i += 1;
        } else if (c === '.' && !seenDot) {
          seenDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const raw = input.slice(start, i);
      if (raw === '.' || raw.endsWith('.')) {
        throw new FormulaSyntaxError(`非法数字字面量: ${raw}`, start);
      }
      tokens.push({ type: 'number', value: raw, position: start });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < input.length) {
        const c = input[i] as string;
        if (c === '\\') {
          const next = input[i + 1];
          if (next === undefined) {
            throw new FormulaSyntaxError('字符串未闭合', start);
          }
          value += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      if (!closed) {
        throw new FormulaSyntaxError('字符串未闭合', start);
      }
      tokens.push({ type: 'string', value, position: start });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      while (i < input.length && isIdentPart(input[i] as string)) {
        i += 1;
      }
      tokens.push({ type: 'ident', value: input.slice(start, i), position: start });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (TWO_CHAR_OPS.includes(two)) {
      tokens.push({ type: 'op', value: two, position: i });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(ch)) {
      tokens.push({ type: 'op', value: ch, position: i });
      i += 1;
      continue;
    }
    if (PUNCT.has(ch)) {
      tokens.push({ type: 'punct', value: ch, position: i });
      i += 1;
      continue;
    }
    throw new FormulaSyntaxError(`无法识别的字符: ${ch}`, i);
  }
  tokens.push({ type: 'eof', value: '', position: input.length });
  return tokens;
}

/* ------------------------------------------------------------------ */
/* 语法分析（递归下降，优先级：|| < && < 比较 < 加减 < 乘除模 < 一元）  */
/* ------------------------------------------------------------------ */

class Parser {
  private readonly tokens: Token[];
  private index = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token {
    return this.tokens[this.index] as Token;
  }

  private next(): Token {
    const tok = this.tokens[this.index] as Token;
    this.index += 1;
    return tok;
  }

  private matchOp(...ops: string[]): Token | null {
    const tok = this.peek();
    if (tok.type === 'op' && ops.includes(tok.value)) {
      this.index += 1;
      return tok;
    }
    return null;
  }

  parse(): FormulaAstNode {
    const node = this.parseOr();
    const tok = this.peek();
    if (tok.type !== 'eof') {
      throw new FormulaSyntaxError(`多余的符号: ${tok.value}`, tok.position);
    }
    return node;
  }

  private parseOr(): FormulaAstNode {
    let left = this.parseAnd();
    for (;;) {
      const op = this.matchOp('||');
      if (op === null) return left;
      const right = this.parseAnd();
      left = { kind: 'binary', op: '||', left, right };
    }
  }

  private parseAnd(): FormulaAstNode {
    let left = this.parseComparison();
    for (;;) {
      const op = this.matchOp('&&');
      if (op === null) return left;
      const right = this.parseComparison();
      left = { kind: 'binary', op: '&&', left, right };
    }
  }

  private parseComparison(): FormulaAstNode {
    let left = this.parseAdditive();
    for (;;) {
      const op = this.matchOp('==', '!=', '<', '<=', '>', '>=');
      if (op === null) return left;
      const right = this.parseAdditive();
      const opValue = op.value as '==' | '!=' | '<' | '<=' | '>' | '>=';
      left = { kind: 'binary', op: opValue, left, right };
    }
  }

  private parseAdditive(): FormulaAstNode {
    let left = this.parseMultiplicative();
    for (;;) {
      const op = this.matchOp('+', '-');
      if (op === null) return left;
      const right = this.parseMultiplicative();
      const opValue = op.value as '+' | '-';
      left = { kind: 'binary', op: opValue, left, right };
    }
  }

  private parseMultiplicative(): FormulaAstNode {
    let left = this.parseUnary();
    for (;;) {
      const op = this.matchOp('*', '/', '%');
      if (op === null) return left;
      const right = this.parseUnary();
      const opValue = op.value as '*' | '/' | '%';
      left = { kind: 'binary', op: opValue, left, right };
    }
  }

  private parseUnary(): FormulaAstNode {
    const op = this.matchOp('-', '!');
    if (op !== null) {
      const operand = this.parseUnary();
      const opValue = op.value as '-' | '!';
      return { kind: 'unary', op: opValue, operand };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): FormulaAstNode {
    const tok = this.peek();
    if (tok.type === 'number') {
      this.next();
      const value = Number(tok.value);
      if (!Number.isFinite(value)) {
        throw new FormulaSyntaxError(`数字越界: ${tok.value}`, tok.position);
      }
      return { kind: 'number', value };
    }
    if (tok.type === 'string') {
      this.next();
      return { kind: 'string', value: tok.value };
    }
    if (tok.type === 'ident') {
      this.next();
      if (tok.value === 'true' || tok.value === 'false') {
        return { kind: 'boolean', value: tok.value === 'true' };
      }
      const after = this.peek();
      if (after.type === 'punct' && after.value === '(') {
        this.next();
        const args: FormulaAstNode[] = [];
        const closing = this.peek();
        if (!(closing.type === 'punct' && closing.value === ')')) {
          for (;;) {
            args.push(this.parseOr());
            const sep = this.peek();
            if (sep.type === 'punct' && sep.value === ',') {
              this.next();
              continue;
            }
            break;
          }
        }
        const end = this.peek();
        if (!(end.type === 'punct' && end.value === ')')) {
          throw new FormulaSyntaxError('缺少右括号', end.position);
        }
        this.next();
        return { kind: 'call', callee: tok.value, args };
      }
      return { kind: 'variable', name: tok.value };
    }
    if (tok.type === 'punct' && tok.value === '(') {
      this.next();
      const inner = this.parseOr();
      const end = this.peek();
      if (!(end.type === 'punct' && end.value === ')')) {
        throw new FormulaSyntaxError('缺少右括号', end.position);
      }
      this.next();
      return inner;
    }
    if (tok.type === 'eof') {
      throw new FormulaSyntaxError('表达式意外结束', tok.position);
    }
    throw new FormulaSyntaxError(`意外的符号: ${tok.value}`, tok.position);
  }
}

/* ------------------------------------------------------------------ */
/* 语义校验 + 规范化                                                    */
/* ------------------------------------------------------------------ */

function collectVariables(node: FormulaAstNode, out: Set<string>): void {
  switch (node.kind) {
    case 'variable':
      out.add(node.name);
      return;
    case 'unary':
      collectVariables(node.operand, out);
      return;
    case 'binary':
      collectVariables(node.left, out);
      collectVariables(node.right, out);
      return;
    case 'call':
      for (const arg of node.args) collectVariables(arg, out);
      return;
    default:
      return;
  }
}

function collectCalls(node: FormulaAstNode, out: Set<string>): void {
  switch (node.kind) {
    case 'unary':
      collectCalls(node.operand, out);
      return;
    case 'binary':
      collectCalls(node.left, out);
      collectCalls(node.right, out);
      return;
    case 'call':
      out.add(node.callee);
      for (const arg of node.args) collectCalls(arg, out);
      return;
    default:
      return;
  }
}

function normalize(node: FormulaAstNode): string {
  switch (node.kind) {
    case 'number':
      return String(node.value);
    case 'string':
      return JSON.stringify(node.value);
    case 'boolean':
      return node.value ? 'true' : 'false';
    case 'variable':
      return node.name;
    case 'unary':
      return `${node.op}${normalize(node.operand)}`;
    case 'binary':
      return `(${normalize(node.left)} ${node.op} ${normalize(node.right)})`;
    case 'call':
      return `${node.callee}(${node.args.map(normalize).join(', ')})`;
    default:
      return '';
  }
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export interface CompileDraftDeps {
  repo?: CompileDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

export interface CompileDraftService {
  compile(req: CompileDraftRequest): CompileDraftResponse;
}

export function createCompileDraftService(deps: CompileDraftDeps = {}): CompileDraftService {
  const repo: CompileDraftRepo = deps.repo ?? createInMemoryRepo();
  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());

  return {
    compile(req: CompileDraftRequest): CompileDraftResponse {
      const expression = req.expression;
      const variables = req.variables ?? [];
      const declared = new Set<string>();
      for (const v of variables) {
        declared.add(v.name);
      }

      const errors: CompileError[] = [];
      let ast: FormulaAstNode | null = null;
      let normalized = '';
      const referenced = new Set<string>();

      try {
        const tokens = tokenize(expression);
        const parser = new Parser(tokens);
        ast = parser.parse();
        normalized = normalize(ast);
        collectVariables(ast, referenced);

        const calls = new Set<string>();
        collectCalls(ast, calls);
        for (const callee of calls) {
          if (!ALLOWED_FUNCTIONS.has(callee)) {
            errors.push({ code: 'PARSE_ERROR', message: `未知函数: ${callee}`, position: 0 });
          }
        }
        for (const name of referenced) {
          if (!declared.has(name)) {
            errors.push({ code: 'UNKNOWN_VARIABLE', message: `未声明的变量: ${name}`, position: 0 });
          }
        }
      } catch (err) {
        if (err instanceof FormulaSyntaxError) {
          errors.push({ code: 'PARSE_ERROR', message: err.message, position: err.position });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          errors.push({ code: 'PARSE_ERROR', message, position: 0 });
        }
        ast = null;
        normalized = '';
        referenced.clear();
      }

      const compiled = errors.length === 0 && ast !== null;
      const record: DraftRecord = {
        draftId: req.draftId !== undefined && req.draftId !== '' ? req.draftId : newId(),
        expression,
        normalized,
        ast,
        compiled,
        errors,
        referencedVariables: Array.from(referenced).sort(),
        compiledAt: now().toISOString(),
      };
      repo.save(record, req.idempotencyKey);

      return {
        draftId: record.draftId,
        compiled: record.compiled,
        ast: record.ast,
        normalized: record.normalized,
        referencedVariables: record.referencedVariables,
        errors: record.errors,
        compiledAt: record.compiledAt,
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler 层：入参校验 + 编排 + 幂等                                   */
/* ------------------------------------------------------------------ */

export interface CompileDraftHandlerDeps extends CompileDraftDeps {}

export interface CompileDraftHandler {
  handle(input: unknown): HandlerResult;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): { ok: true; req: CompileDraftRequest } | HandlerError {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: '请求体必须是对象' };
  }
  const rawExpression = input['expression'];
  if (typeof rawExpression !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expression 必须是字符串' };
  }
  const expression = rawExpression.trim();
  if (expression === '') {
    return { ok: false, code: 'EMPTY_EXPRESSION', message: 'expression 不能为空' };
  }
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    return { ok: false, code: 'EXPRESSION_TOO_LONG', message: `expression 长度不能超过 ${MAX_EXPRESSION_LENGTH}` };
  }

  const rawDraftId = input['draftId'];
  if (rawDraftId !== undefined && typeof rawDraftId !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId 必须是字符串' };
  }

  const rawIdem = input['idempotencyKey'];
  if (rawIdem !== undefined && typeof rawIdem !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey 必须是字符串' };
  }

  const rawVariables = input['variables'];
  const variables: FormulaVariableDecl[] = [];
  if (rawVariables !== undefined) {
    if (!Array.isArray(rawVariables)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'variables 必须是数组' };
    }
    const seen = new Set<string>();
    for (let i = 0; i < rawVariables.length; i += 1) {
      const item: unknown = rawVariables[i];
      if (!isPlainObject(item)) {
        return { ok: false, code: 'INVALID_ARGUMENT', message: `variables[${i}] 必须是对象` };
      }
      const name = item['name'];
      const type = item['type'];
      if (typeof name !== 'string' || name.trim() === '') {
        return { ok: false, code: 'INVALID_ARGUMENT', message: `variables[${i}].name 必须是非空字符串` };
      }
      if (typeof type !== 'string' || !ALLOWED_TYPES.has(type)) {
        return { ok: false, code: 'INVALID_ARGUMENT', message: `variables[${i}].type 非法` };
      }
      if (seen.has(name)) {
        return { ok: false, code: 'DUPLICATE_VARIABLE', message: `变量重复声明: ${name}` };
      }
      seen.add(name);
      variables.push({ name, type: type as FormulaValueType });
    }
  }

  const req: CompileDraftRequest = { expression, variables };
  if (typeof rawDraftId === 'string' && rawDraftId !== '') {
    req.draftId = rawDraftId;
  }
  if (typeof rawIdem === 'string' && rawIdem !== '') {
    req.idempotencyKey = rawIdem;
  }
  return { ok: true, req };
}

export function createCompileDraftHandler(deps: CompileDraftHandlerDeps = {}): CompileDraftHandler {
  const repo: CompileDraftRepo = deps.repo ?? createInMemoryRepo();
  const service = createCompileDraftService({ ...deps, repo });

  return {
    handle(input: unknown): HandlerResult {
      const validated = validateRequest(input);
      if ('ok' in validated && validated.ok === false) {
        return validated;
      }
      if (!('ok' in validated) || validated.ok !== true) {
        return { ok: false, code: 'INTERNAL_ERROR', message: '校验结果异常' };
      }
      const req = validated.req;

      if (req.idempotencyKey !== undefined) {
        const existing = repo.findByIdempotencyKey(req.idempotencyKey);
        if (existing !== undefined) {
          return {
            ok: true,
            data: {
              draftId: existing.draftId,
              compiled: existing.compiled,
              ast: existing.ast,
              normalized: existing.normalized,
              referencedVariables: existing.referencedVariables,
              errors: existing.errors,
              compiledAt: existing.compiledAt,
            },
          };
        }
      }

      try {
        const data = service.compile(req);
        return { ok: true, data };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, code: 'INTERNAL_ERROR', message };
      }
    },
  };
}

export const compileDraftHandler: CompileDraftHandler = createCompileDraftHandler();

export default compileDraftHandler;
