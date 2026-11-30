import { z } from 'zod';

/**
 * formula.program.get
 * 读取公式程序（program）详情。
 *
 * 键原则（最高优先级）：读路径必须带 tenant + 分区键/锚定位。
 *  - tenantId 必填（禁跨租户查）
 *  - programId 为分区表主键的一部分，必须与 tenantId 组合定位（禁裸 UUID 查分区表）
 *  - asOfDate 为业务日期锚点（禁无锚业务日期），用于命中目标分区
 */

export const ERROR_CODES = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 请求入参 schema（冻结契约字段以 INDEX.json 为准，此处为强校验层）。 */
export const GetProgramRequestSchema = z.object({
  tenantId: z.string().uuid({ message: 'tenantId must be a UUID' }),
  programId: z.string().uuid({ message: 'programId must be a UUID' }),
  asOfDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'asOfDate must be YYYY-MM-DD' }),
  includeVersions: z.boolean().optional().default(false),
});

export type GetProgramRequest = z.infer<typeof GetProgramRequestSchema>;

export interface ProgramVersion {
  version: number;
  expression: string;
  createdAt: string;
}

export interface ProgramRecord {
  tenantId: string;
  programId: string;
  name: string;
  status: 'draft' | 'active' | 'archived';
  expression: string;
  version: number;
  updatedAt: string;
  versions?: ProgramVersion[];
}

/** repo 层：数据访问抽象（真实实现由 DDL 冻结表结构提供，此处按接口注入）。 */
export interface ProgramRepo {
  /**
   * 按 tenant + programId + 业务日期锚点定位分区读取。
   * 实现必须使用 (tenant_id, program_id, as_of_date) 组合条件命中目标分区。
   */
  findProgramByKey(params: {
    tenantId: string;
    programId: string;
    asOfDate: string;
  }): Promise<ProgramRecord | null>;

  listVersions(params: {
    tenantId: string;
    programId: string;
    asOfDate: string;
  }): Promise<ProgramVersion[]>;
}

/** service 层：业务编排。 */
export class ProgramGetService {
  constructor(private readonly repo: ProgramRepo) {}

  async getProgram(input: GetProgramRequest): Promise<ProgramRecord> {
    const record = await this.repo.findProgramByKey({
      tenantId: input.tenantId,
      programId: input.programId,
      asOfDate: input.asOfDate,
    });
    if (!record) {
      const err: HandlerError = {
        code: ERROR_CODES.NOT_FOUND,
        message: `program ${input.programId} not found for tenant ${input.tenantId} at ${input.asOfDate}`,
      };
      throw new ProgramNotFoundError(err);
    }
    if (input.includeVersions) {
      const versions = await this.repo.listVersions({
        tenantId: input.tenantId,
        programId: input.programId,
        asOfDate: input.asOfDate,
      });
      return { ...record, versions };
    }
    return record;
  }
}

export class ProgramNotFoundError extends Error {
  constructor(public readonly error: HandlerError) {
    super(error.message);
    this.name = 'ProgramNotFoundError';
  }
}

/** handler 层：入参校验 + 编排 + 错误码映射。 */
export function createGetProgramHandler(repo: ProgramRepo) {
  const service = new ProgramGetService(repo);

  return async function getProgramHandler(
    rawInput: unknown,
  ): Promise<HandlerResult<ProgramRecord>> {
    const parsed = GetProgramRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: ERROR_CODES.INVALID_ARGUMENT,
          message: 'invalid request for formula.program.get',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        },
      };
    }

    try {
      const data = await service.getProgram(parsed.data);
      return { ok: true, data };
    } catch (e) {
      if (e instanceof ProgramNotFoundError) {
        return { ok: false, error: e.error };
      }
      return {
        ok: false,
        error: {
          code: ERROR_CODES.INTERNAL,
          message: e instanceof Error ? e.message : 'unknown error',
        },
      };
    }
  };
}

export type GetProgramHandler = ReturnType<typeof createGetProgramHandler>;
