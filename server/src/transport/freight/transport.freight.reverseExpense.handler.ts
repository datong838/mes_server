/**
 * transport.freight.reverseExpense
 * 运费费用单冲销（reverse expense）。
 *
 * 分层：handler（入参校验 + 编排） / service（业务规则） / repo（数据访问）。
 * 幂等：同一 idempotencyKey 重复提交返回同一响应；若请求指纹不同则返回 CONFLICT。
 */

import { randomUUID } from 'node:crypto';

export type ResultKind = 'SUCCESS' | 'REVERSED' | 'ALREADY_REVERSED';

export interface ReverseExpenseRequest {
  /** 运费费用单号（createDraft 回执中的 receiptId 或费用单 id） */
  expenseId: string;
  /** 幂等键，重复提交必须返回同一结果 */
  idempotencyKey: string;
  /** 冲销原因 */
  reason: string;
  /** 操作人 */
  operator: string;
  /** 冲销金额（分），可选，缺省为全额冲销 */
  amountCents?: number;
}

export interface ReverseExpenseResponse {
  code: 'OK' | 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'CONFLICT' | 'INTERNAL_ERROR';
  message: string;
  data?: {
    receiptId: string;
    idempotencyKey: string;
    resultKind: ResultKind;
    expenseId: string;
    reversedAmountCents: number;
    reversedAt: string;
  };
}

export interface ExpenseRecord {
  expenseId: string;
  amountCents: number;
  reversed: boolean;
  reversedAmountCents: number;
  reversedAt?: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReverseExpenseResponse;
}

export interface ReverseExpenseRepo {
  findExpense(expenseId: string): Promise<ExpenseRecord | undefined>;
  markReversed(expenseId: string, amountCents: number, reversedAt: string): Promise<void>;
  findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryReverseExpenseRepo implements ReverseExpenseRepo {
  private readonly expenses = new Map<string, ExpenseRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  /** 测试/装配辅助：登记一张费用单 */
  seedExpense(record: ExpenseRecord): void {
    this.expenses.set(record.expenseId, { ...record });
  }

  async findExpense(expenseId: string): Promise<ExpenseRecord | undefined> {
    const found = this.expenses.get(expenseId);
    return found === undefined ? undefined : { ...found };
  }

  async markReversed(expenseId: string, amountCents: number, reversedAt: string): Promise<void> {
    const found = this.expenses.get(expenseId);
    if (found === undefined) {
      return;
    }
    found.reversed = true;
    found.reversedAmountCents = amountCents;
    found.reversedAt = reversedAt;
  }

  async findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const found = this.idempotency.get(idempotencyKey);
    if (found === undefined) {
      return undefined;
    }
    return { ...found, response: cloneResponse(found.response) };
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, {
      idempotencyKey: record.idempotencyKey,
      requestFingerprint: record.requestFingerprint,
      response: cloneResponse(record.response),
    });
  }
}

export interface ReverseExpenseDeps {
  repo: ReverseExpenseRepo;
  now?: () => Date;
  newReceiptId?: () => string;
}

export type ReverseExpenseHandler = (
  req: ReverseExpenseRequest,
) => Promise<ReverseExpenseResponse>;

function cloneResponse(resp: ReverseExpenseResponse): ReverseExpenseResponse {
  if (resp.data === undefined) {
    return { code: resp.code, message: resp.message };
  }
  return { code: resp.code, message: resp.message, data: { ...resp.data } };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string): ReverseExpenseResponse {
  return { code: 'INVALID_ARGUMENT', message };
}

/** 请求指纹：用于判定同一幂等键下请求是否一致 */
function fingerprint(req: ReverseExpenseRequest): string {
  const amount = req.amountCents === undefined ? 'FULL' : String(req.amountCents);
  return [req.expenseId, req.reason.trim(), req.operator.trim(), amount].join('|');
}

interface ValidatedInput {
  expenseId: string;
  idempotencyKey: string;
  reason: string;
  operator: string;
  amountCents?: number;
}

/** 入参校验：返回校验后的输入或错误响应 */
function validate(req: ReverseExpenseRequest): ValidatedInput | ReverseExpenseResponse {
  if (req === null || typeof req !== 'object') {
    return invalid('request body is required');
  }
  if (!isNonEmptyString(req.expenseId)) {
    return invalid('expenseId is required');
  }
  if (!isNonEmptyString(req.idempotencyKey)) {
    return invalid('idempotencyKey is required');
  }
  if (!isNonEmptyString(req.reason)) {
    return invalid('reason is required');
  }
  if (!isNonEmptyString(req.operator)) {
    return invalid('operator is required');
  }
  if (req.amountCents !== undefined) {
    if (typeof req.amountCents !== 'number' || !Number.isFinite(req.amountCents)) {
      return invalid('amountCents must be a finite number');
    }
    if (!Number.isInteger(req.amountCents) || req.amountCents <= 0) {
      return invalid('amountCents must be a positive integer');
    }
  }
  const validated: ValidatedInput = {
    expenseId: req.expenseId.trim(),
    idempotencyKey: req.idempotencyKey.trim(),
    reason: req.reason.trim(),
    operator: req.operator.trim(),
  };
  if (req.amountCents !== undefined) {
    validated.amountCents = req.amountCents;
  }
  return validated;
}

function isValidationError(value: ValidatedInput | ReverseExpenseResponse): value is ReverseExpenseResponse {
  return (value as { code?: unknown }).code !== undefined;
}

export function createReverseExpenseHandler(deps: ReverseExpenseDeps): ReverseExpenseHandler {
  const now: () => Date = deps.now ?? (() => new Date());
  const newReceiptId: () => string = deps.newReceiptId ?? randomUUID;
  const repo = deps.repo;

  return async function reverseExpense(req: ReverseExpenseRequest): Promise<ReverseExpenseResponse> {
    const validated = validate(req);
    if (isValidationError(validated)) {
      return validated;
    }

    const fp = fingerprint({
      expenseId: validated.expenseId,
      idempotencyKey: validated.idempotencyKey,
      reason: validated.reason,
      operator: validated.operator,
      ...(validated.amountCents === undefined ? {} : { amountCents: validated.amountCents }),
    });

    try {
      // 幂等：先查历史
      const existing = await repo.findIdempotency(validated.idempotencyKey);
      if (existing !== undefined) {
        if (existing.requestFingerprint !== fp) {
          return {
            code: 'CONFLICT',
            message: 'idempotencyKey already used with a different request',
          };
        }
        return cloneResponse(existing.response);
      }

      const expense = await repo.findExpense(validated.expenseId);
      if (expense === undefined) {
        return {
          code: 'NOT_FOUND',
          message: `expense not found: ${validated.expenseId}`,
        };
      }

      const reversedAt = now().toISOString();

      if (expense.reversed) {
        const already: ReverseExpenseResponse = {
          code: 'OK',
          message: 'expense already reversed',
          data: {
            receiptId: newReceiptId(),
            idempotencyKey: validated.idempotencyKey,
            resultKind: 'ALREADY_REVERSED',
            expenseId: expense.expenseId,
            reversedAmountCents: expense.reversedAmountCents,
            reversedAt: expense.reversedAt ?? reversedAt,
          },
        };
        await repo.saveIdempotency({
          idempotencyKey: validated.idempotencyKey,
          requestFingerprint: fp,
          response: already,
        });
        return cloneResponse(already);
      }

      const targetAmount = validated.amountCents ?? expense.amountCents;
      if (targetAmount > expense.amountCents) {
        return {
          code: 'INVALID_ARGUMENT',
          message: `amountCents exceeds expense amount (${expense.amountCents})`,
        };
      }

      await repo.markReversed(expense.expenseId, targetAmount, reversedAt);

      const resultKind: ResultKind = targetAmount === expense.amountCents ? 'SUCCESS' : 'REVERSED';
      const response: ReverseExpenseResponse = {
        code: 'OK',
        message: 'expense reversed',
        data: {
          receiptId: newReceiptId(),
          idempotencyKey: validated.idempotencyKey,
          resultKind,
          expenseId: expense.expenseId,
          reversedAmountCents: targetAmount,
          reversedAt,
        },
      };

      await repo.saveIdempotency({
        idempotencyKey: validated.idempotencyKey,
        requestFingerprint: fp,
        response,
      });

      return cloneResponse(response);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { code: 'INTERNAL_ERROR', message };
    }
  };
}

export const defaultRepo = new InMemoryReverseExpenseRepo();

export const handler = createReverseExpenseHandler({ repo: defaultRepo });

export default handler;
