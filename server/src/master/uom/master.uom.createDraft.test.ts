import { describe, expect, it } from "vitest";
import {
  COMMAND_CODE,
  DRAFT_OBJECT_TYPE,
  InMemoryEvidenceRepository,
  InMemoryIdempotencyStore,
  InMemoryPolicyRepository,
  InMemoryUomRepository,
  MasterUomCreateDraftHandler,
  MasterUomCreateDraftService,
  type CommandError,
  type CreateDraftHandlerOutcome,
  type CreateDraftResponse,
} from "./master.uom.createDraft.handler.js";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";
const SNAPSHOT_ID = "22222222-2222-4222-8222-222222222222";
const EVIDENCE_ID = "33333333-3333-4333-8333-333333333333";
const POLICY_ID = "55555555-5555-4555-8555-555555555555";
const TARGET_UNIT_ID = "66666666-6666-4666-8666-666666666666";

interface Harness {
  handler: MasterUomCreateDraftHandler;
  uomRepository: InMemoryUomRepository;
  evidenceRepository: InMemoryEvidenceRepository;
  policyRepository: InMemoryPolicyRepository;
  idempotencyStore: InMemoryIdempotencyStore;
}

function createHarness(): Harness {
  const uomRepository = new InMemoryUomRepository();
  const evidenceRepository = new InMemoryEvidenceRepository();
  const policyRepository = new InMemoryPolicyRepository();
  const idempotencyStore = new InMemoryIdempotencyStore();

  evidenceRepository.addRevision(EVIDENCE_ID);
  policyRepository.addRevision(POLICY_ID);

  let sequence = 0;
  const service = new MasterUomCreateDraftService({
    uomRepository,
    evidenceRepository,
    policyRepository,
    idempotencyStore,
    now: () => new Date("2024-05-06T07:08:09.000Z"),
    newId: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
    },
  });

  return {
    handler: new MasterUomCreateDraftHandler(service),
    uomRepository,
    evidenceRepository,
    policyRepository,
    idempotencyStore,
  };
}

function baseRaw() {
  return {
    schemaVersion: "u21-core.1",
    idempotencyKey: "idem-key-001",
    businessDate: "2024-05-06",
    reason: "初始化计量单位主数据",
    approvalRef: APPROVAL_ID,
    dependencySnapshotId: SNAPSHOT_ID,
    payload: {
      fields: {
        code: "KG",
        name: "千克",
        dimension: "mass" as string,
        scaleDigits: 3,
      },
      sourceEvidenceRevisionIds: [EVIDENCE_ID],
      policyRevisionId: POLICY_ID,
    },
  };
}

function withTarget(
  request: ReturnType<typeof baseRaw>,
  targetId: string,
  expectedVersion: number,
) {
  return {
    ...request,
    payload: { ...request.payload, target: { id: targetId, expectedVersion } },
  };
}

function expectSuccess(outcome: CreateDraftHandlerOutcome): CreateDraftResponse {
  if (!outcome.ok) {
    throw new Error(
      `期望成功，实际失败: ${outcome.body.error.code} ${outcome.body.error.message}`,
    );
  }
  return outcome.body;
}

function expectFailure(
  outcome: CreateDraftHandlerOutcome,
): { status: number; error: CommandError } {
  if (outcome.ok) throw new Error("期望失败，实际成功");
  return { status: outcome.status, error: outcome.body.error };
}

describe("master.uom.createDraft", () => {
  it("正常路径：无 target 时创建 create 草稿并返回完整回执", async () => {
    const { handler } = createHarness();

    const outcome = await handler.handle(baseRaw());
    expect(outcome.ok).toBe(true);
    const body = expectSuccess(outcome);

    expect(body.status).toBe("completed");
    expect(body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(body.receipt.resultKind).toBe("draft");
    expect(body.receipt.idempotencyKey).toBe("idem-key-001");
    expect(body.receipt.replayed).toBe(false);
    expect(body.receipt.completedAt).toBe("2024-05-06T07:08:09.000Z");
    expect(body.receipt.affectedObjects).toHaveLength(1);
    expect(body.receipt.affectedObjects[0]?.objectType).toBe(DRAFT_OBJECT_TYPE);
    expect(body.receipt.affectedObjects[0]?.version).toBe(1);
    expect(body.result.changeKind).toBe("create");
    expect(body.result.draftVersion).toBe(1);
    expect(body.result.draftId).toBe(body.receipt.affectedObjects[0]?.objectId);
  });

  it("正常路径：带 target 时创建 amend 草稿且草稿版本递增", async () => {
    const { handler, uomRepository } = createHarness();
    uomRepository.saveUnit({ id: TARGET_UNIT_ID, code: "KG", name: "千克", version: 3 });

    const body = expectSuccess(await handler.handle(withTarget(baseRaw(), TARGET_UNIT_ID, 3)));

    expect(body.result.changeKind).toBe("amend");
    expect(body.result.draftVersion).toBe(4);
    expect(body.receipt.affectedObjects[0]?.version).toBe(4);
  });

  it("参数非法：缺少 payload.fields 返回 400 INVALID_REQUEST", async () => {
    const { handler } = createHarness();
    const raw = baseRaw();
    const payload: Record<string, unknown> = { ...raw.payload };
    delete payload.fields;

    const failure = expectFailure(await handler.handle({ ...raw, payload }));

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe("INVALID_REQUEST");
    expect(Array.isArray(failure.error.details?.issues)).toBe(true);
  });

  it("参数非法：dimension 不在枚举内、含未知字段", async () => {
    const { handler } = createHarness();
    const raw = baseRaw();
    raw.payload.fields.dimension = "temperature";

    const failure = expectFailure(await handler.handle({ ...raw, extraField: true }));

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe("INVALID_REQUEST");
    const issues = failure.error.details?.issues as string[];
    expect(issues.some((issue) => issue.includes("dimension"))).toBe(true);
    expect(issues.some((issue) => issue.includes("extraField"))).toBe(true);
  });

  it("参数非法：businessDate 非真实日历日（2024-02-30）返回 400", async () => {
    const { handler } = createHarness();
    const raw = baseRaw();
    raw.businessDate = "2024-02-30";

    const failure = expectFailure(await handler.handle(raw));

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe("INVALID_REQUEST");
  });

  it("幂等：同一幂等键重复提交返回同一草稿与回执（replayed=true）", async () => {
    const { handler } = createHarness();

    const first = expectSuccess(await handler.handle(baseRaw()));
    const second = expectSuccess(await handler.handle(baseRaw()));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);
  });

  it("幂等冲突：同一幂等键提交不同请求体返回 409 IDEMPOTENCY_KEY_CONFLICT", async () => {
    const { handler } = createHarness();

    expectSuccess(await handler.handle(baseRaw()));

    const changed = baseRaw();
    changed.payload.fields.name = "克";
    const failure = expectFailure(await handler.handle(changed));

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("版本冲突：target.expectedVersion 与现版本不一致返回 409 TARGET_VERSION_CONFLICT", async () => {
    const { handler, uomRepository } = createHarness();
    uomRepository.saveUnit({ id: TARGET_UNIT_ID, code: "KG", name: "千克", version: 5 });

    const failure = expectFailure(await handler.handle(withTarget(baseRaw(), TARGET_UNIT_ID, 4)));

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe("TARGET_VERSION_CONFLICT");
    expect(failure.error.details?.actualVersion).toBe(5);
  });

  it("证据不可访问：未知证据修订返回 403 EVIDENCE_REVISION_NOT_ACCESSIBLE", async () => {
    const { handler } = createHarness();
    const raw = baseRaw();
    raw.payload.sourceEvidenceRevisionIds = ["77777777-7777-4777-8777-777777777777"];

    const failure = expectFailure(await handler.handle(raw));

    expect(failure.status).toBe(403);
    expect(failure.error.code).toBe("EVIDENCE_REVISION_NOT_ACCESSIBLE");
  });

  it("代码重复：已存在同 code 单位时新建草稿返回 409 UNIT_CODE_DUPLICATED", async () => {
    const { handler, uomRepository } = createHarness();
    uomRepository.saveUnit({ id: TARGET_UNIT_ID, code: "kg", name: "千克", version: 1 });

    const failure = expectFailure(await handler.handle(baseRaw()));

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe("UNIT_CODE_DUPLICATED");
  });

  it("策略修订缺失：未知 policyRevisionId 返回 404 POLICY_REVISION_NOT_FOUND", async () => {
    const { handler } = createHarness();
    const raw = baseRaw();
    raw.payload.policyRevisionId = "88888888-8888-4888-8888-888888888888";

    const failure = expectFailure(await handler.handle(raw));

    expect(failure.status).toBe(404);
    expect(failure.error.code).toBe("POLICY_REVISION_NOT_FOUND");
  });

  it("非对象入参：字符串请求体返回 400 INVALID_REQUEST", async () => {
    const { handler } = createHarness();

    const failure = expectFailure(await handler.handle("not-an-object"));

    expect(failure.status).toBe(400);
    expect(failure.error.code).toBe("INVALID_REQUEST");
  });
});
