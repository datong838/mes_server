/**
 * provision.ts —— 腾讯云 IM 群组/账号开通（REST v4，服务端持有 SecretKey）。
 *
 * 设计纪律（与 revoke.ts / poll/fetch.ts 一致）：
 *   · 管理员 UserSig 现签现用（60s TTL），不缓存、不落盘；
 *   · 任何错误信息/日志都不得出现 secretKey 或 usersig（统一 redact）；
 *   · fetch 可注入，单测不联网；
 *   · 建群/加人幂等：已存在的群或成员视为成功（由调用方用 getGroupInfo 判定）。
 *
 * 用到的 REST：
 *   im_open_login_svc/account_import   导入（或更新）单个 IM 账号昵称
 *   group_open_http_svc/create_group   建群
 *   group_open_http_svc/add_group_member 加人
 *   group_open_http_svc/delete_group_member 删人（用户后续在群里剔除）
 *   group_open_http_svc/get_group_info 查群/成员
 */
import { issueUserSig, type UserSigError } from '../auth/usersig.js';

export const IM_CONSOLE_HOST = 'console.tim.qq.com';
const PATH_ACCOUNT_IMPORT = '/v4/im_open_login_svc/account_import';
const PATH_CREATE_GROUP = '/v4/group_open_http_svc/create_group';
const PATH_ADD_MEMBER = '/v4/group_open_http_svc/add_group_member';
const PATH_DELETE_MEMBER = '/v4/group_open_http_svc/delete_group_member';
const PATH_GET_GROUP_INFO = '/v4/group_open_http_svc/get_group_info';
const PATH_MODIFY_GROUP = '/v4/group_open_http_svc/modify_group_base_info';
const PATH_SEND_GROUP_MSG = '/v4/group_open_http_svc/send_group_msg';

export class ProvisionError extends Error {
  readonly code: 'INVALID_ARGUMENT' | 'UPSTREAM_ERROR' | 'NETWORK_ERROR';
  readonly upstreamCode?: number;

  constructor(code: ProvisionError['code'], message: string, upstreamCode?: number) {
    super(message);
    this.name = 'ProvisionError';
    this.code = code;
    this.upstreamCode = upstreamCode;
  }
}

export interface ProvisionDeps {
  sdkAppId: number;
  secretKey: string;
  adminIdentifier?: string;
  /** 测试注入，默认全局 fetch */
  fetchImpl?: typeof fetch;
  /** 测试注入时钟（秒），默认 Date.now */
  now?: () => number;
  timeoutMs?: number;
}

export interface MemberSpec {
  readonly identifier: string;
  readonly nick?: string;
}

export interface CreateGroupInput {
  /** 自定义群 ID（腾讯云要求 @RGM# / @TGS# 前缀；不传则由服务端生成） */
  groupId?: string;
  name: string;
  type?: 'Public' | 'Private' | 'ChatRoom';
  ownerId?: string;
  introduction?: string;
  members?: MemberSpec[];
}

export interface CreateGroupResult {
  groupId: string;
  created: boolean;
}

export interface GroupMember {
  identifier: string;
  nick?: string;
  role?: string;
}

export interface GroupInfo {
  groupId: string;
  name: string;
  type: string;
  memberCount: number;
  members: GroupMember[];
}

interface TimReply {
  ActionStatus?: string;
  ErrorCode?: number;
  ErrorInfo?: string;
  GroupId?: string;
  GroupInfo?: Array<{
    GroupId?: string;
    Name?: string;
    Type?: string;
    MemberNum?: number;
    MemberList?: Array<{ Member_Account?: string; Nick?: string; Role?: string }>;
  }>;
}

/** 抹掉 URL/报错里的 usersig，避免凭据进日志。 */
export function redact(text: string): string {
  return text
    .replace(/usersig=[^&\s]+/gi, 'usersig=***')
    .replace(/secretKey=[^&\s]+/gi, 'secretKey=***');
}

function validateDeps(deps: ProvisionDeps): void {
  if (deps == null || typeof deps !== 'object') {
    throw new ProvisionError('INVALID_ARGUMENT', 'deps must be an object');
  }
  if (!Number.isInteger(deps.sdkAppId) || deps.sdkAppId <= 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'sdkAppId must be a positive integer');
  }
  if (typeof deps.secretKey !== 'string' || deps.secretKey.length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'secretKey must be a non-empty string');
  }
}

function buildUrl(deps: ProvisionDeps, path: string, userSig: string, random: number): string {
  const admin = deps.adminIdentifier ?? 'administrator';
  const qp = new URLSearchParams({
    sdkappid: String(deps.sdkAppId),
    identifier: admin,
    usersig: userSig,
    random: String(random),
    contenttype: 'json',
  });
  return `https://${IM_CONSOLE_HOST}${path}?${qp.toString()}`;
}

function signAdmin(deps: ProvisionDeps): string {
  try {
    return issueUserSig({
      identifier: deps.adminIdentifier ?? 'administrator',
      sdkAppId: deps.sdkAppId,
      secretKey: deps.secretKey,
      expireSeconds: 60,
      ...(deps.now !== undefined ? { now: deps.now() } : {}),
    }).userSig;
  } catch (e) {
    throw new ProvisionError('INVALID_ARGUMENT', `管理员 UserSig 签发失败：${(e as UserSigError).code ?? 'UNKNOWN'}`);
  }
}

async function callTim(
  deps: ProvisionDeps,
  path: string,
  body: Record<string, unknown>,
): Promise<TimReply> {
  validateDeps(deps);
  const url = buildUrl(deps, path, signAdmin(deps), Math.floor(Math.random() * 4294967295));
  const doFetch = deps.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 10000),
    });
  } catch (e) {
    throw new ProvisionError('NETWORK_ERROR', redact(`调用 IM REST 失败：${(e as Error).message}`));
  }
  if (!res.ok) {
    throw new ProvisionError('UPSTREAM_ERROR', `IM REST HTTP ${res.status}`);
  }
  let json: TimReply;
  try {
    json = await res.json() as TimReply;
  } catch {
    throw new ProvisionError('UPSTREAM_ERROR', 'IM REST 响应不是合法 JSON');
  }
  return json;
}

function ensureOk(json: TimReply, action: string): void {
  const code = Number(json.ErrorCode ?? -1);
  if (json.ActionStatus !== 'OK' || code !== 0) {
    throw new ProvisionError(
      'UPSTREAM_ERROR',
      redact(`IM ${action} 失败：${json.ActionStatus ?? 'UNKNOWN'}/${code} ${json.ErrorInfo ?? ''}`),
      code,
    );
  }
}

/** 导入/更新一个 IM 账号（昵称取清洗后姓名，真实敏感信息不进 IM）。 */
export async function importAccount(deps: ProvisionDeps, member: MemberSpec): Promise<boolean> {
  if (typeof member.identifier !== 'string' || member.identifier.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'identifier 不能为空');
  }
  const body: Record<string, unknown> = { Identifier: member.identifier.trim() };
  if (member.nick !== undefined && member.nick.trim().length > 0) {
    body.Nick = member.nick.trim();
  }
  const json = await callTim(deps, PATH_ACCOUNT_IMPORT, body);
  // 已存在账号时 TIM 返回 0（覆盖更新），个别版本返回 10022（账号已存在），视为成功。
  const code = Number(json.ErrorCode ?? -1);
  if (code === 10022) return false;
  ensureOk(json, 'account_import');
  return true;
}

/** 建群；群已存在时（10021）返回 created=false，不报错。 */
export async function createGroup(deps: ProvisionDeps, input: CreateGroupInput): Promise<CreateGroupResult> {
  if (typeof input.name !== 'string' || input.name.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'name 不能为空');
  }
  const body: Record<string, unknown> = {
    OwnerId: input.ownerId ?? (deps.adminIdentifier ?? 'administrator'),
    // 腾讯云 REST 字段名是 Type（不是文档示例里的 GroupType）；实测 10004 require Type。
    Type: input.type ?? 'Public',
    Name: input.name.trim(),
  };
  if (input.groupId !== undefined && input.groupId.trim().length > 0) body.GroupId = input.groupId.trim();
  if (input.introduction !== undefined) body.Introduction = input.introduction;
  if (input.members !== undefined && input.members.length > 0) {
    body.MemberList = input.members.map((m) => ({ Member_Account: m.identifier }));
  }
  const json = await callTim(deps, PATH_CREATE_GROUP, body);
  const code = Number(json.ErrorCode ?? -1);
  if (code === 10021 && typeof json.GroupId === 'string') {
    return { groupId: json.GroupId, created: false };
  }
  ensureOk(json, 'create_group');
  if (typeof json.GroupId !== 'string' || json.GroupId.length === 0) {
    throw new ProvisionError('UPSTREAM_ERROR', 'IM create_group 未返回 GroupId');
  }
  return { groupId: json.GroupId, created: true };
}

/** 加人；已入群的成员由 TIM 返回 10025，视为幂等成功。 */
export async function addGroupMembers(
  deps: ProvisionDeps,
  groupId: string,
  members: MemberSpec[],
): Promise<{ added: string[]; alreadyPresent: string[] }> {
  if (typeof groupId !== 'string' || groupId.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'groupId 不能为空');
  }
  const ids = members.map((m) => m.identifier).filter((x) => typeof x === 'string' && x.trim().length > 0);
  if (ids.length === 0) return { added: [], alreadyPresent: [] };
  const json = await callTim(deps, PATH_ADD_MEMBER, {
    GroupId: groupId,
    MemberList: ids.map((id) => ({ Member_Account: id })),
    SilenceForNewMember: 1,
  });
  const code = Number(json.ErrorCode ?? -1);
  if (code === 10025) return { added: [], alreadyPresent: ids };
  ensureOk(json, 'add_group_member');
  return { added: ids, alreadyPresent: [] };
}

/** 删人（用户后续在群里剔除）。 */
export async function deleteGroupMembers(
  deps: ProvisionDeps,
  groupId: string,
  identifiers: string[],
): Promise<string[]> {
  if (typeof groupId !== 'string' || groupId.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'groupId 不能为空');
  }
  const ids = identifiers.filter((x) => typeof x === 'string' && x.trim().length > 0);
  if (ids.length === 0) return [];
  const json = await callTim(deps, PATH_DELETE_MEMBER, {
    GroupId: groupId,
    MemberList: ids.map((id) => ({ Member_Account: id })),
    SilenceForDelete: 1,
  });
  ensureOk(json, 'delete_group_member');
  return ids;
}

export interface SendGroupMessageInput {
  groupId: string;
  /** 发送方 IM identifier（管理员代发或成员本人） */
  fromAccount?: string;
  text: string;
}

export interface SendGroupMessageResult {
  msgSeq: number;
  msgId: string;
  groupId: string;
}

/**
 * 往真实 IM 群发文本消息（腾讯云 REST send_group_msg）。
 * 这是"发→拉→存档→扫描"端到端链路的发送端；现有 send/api.ts 只做本地模板通知，不发 REST。
 */
export async function sendGroupMessage(
  deps: ProvisionDeps,
  input: SendGroupMessageInput,
): Promise<SendGroupMessageResult> {
  if (typeof input.groupId !== 'string' || input.groupId.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'groupId 不能为空');
  }
  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'text 不能为空');
  }
  // 实测：send_group_msg 要求 MsgBody[]（不是文档示例的 MsgType/MsgContent 平铺），
  // 否则 10004 invalid msg。group_msg_get_simple 的响应同样是 RspMsgList/MsgBody 结构。
  const body: Record<string, unknown> = {
    GroupId: input.groupId.trim(),
    MsgBody: [{ MsgType: 'TIMTextElem', MsgContent: { Text: input.text } }],
  };
  if (input.fromAccount !== undefined && input.fromAccount.trim().length > 0) {
    body.From_Account = input.fromAccount.trim();
  }
  const json = await callTim(deps, PATH_SEND_GROUP_MSG, body);
  ensureOk(json, 'send_group_msg');
  const seq = Number((json as TimReply & { MsgSeq?: number }).MsgSeq ?? 0);
  const msgId = String((json as TimReply & { MsgId?: string }).MsgId ?? '');
  return { msgSeq: seq, msgId, groupId: input.groupId.trim() };
}

/** 改群名（视觉稿示意名 → 线上真实组织名）。 */
export async function renameGroup(deps: ProvisionDeps, groupId: string, name: string): Promise<void> {
  if (typeof groupId !== 'string' || groupId.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'groupId 不能为空');
  }
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new ProvisionError('INVALID_ARGUMENT', 'name 不能为空');
  }
  const json = await callTim(deps, PATH_MODIFY_GROUP, { GroupId: groupId, Name: name.trim() });
  ensureOk(json, 'modify_group_base_info');
}

/** 查群信息与成员（用于映射校验/剔除后人选对账）。 */
export async function getGroupInfo(deps: ProvisionDeps, groupIds: string[]): Promise<GroupInfo[]> {
  const ids = groupIds.filter((x) => typeof x === 'string' && x.trim().length > 0);
  if (ids.length === 0) return [];
  const json = await callTim(deps, PATH_GET_GROUP_INFO, {
    GroupIdList: ids,
    NeedMemberInfo: 1,
  });
  ensureOk(json, 'get_group_info');
  const infos = Array.isArray(json.GroupInfo) ? json.GroupInfo : [];
  return infos.map((rec) => {
    const members: GroupMember[] = (Array.isArray(rec.MemberList) ? rec.MemberList : []).map((m) => {
      const out: GroupMember = { identifier: String(m.Member_Account ?? '') };
      if (typeof m.Nick === 'string' && m.Nick.length > 0) out.nick = m.Nick;
      if (typeof m.Role === 'string' && m.Role.length > 0) out.role = m.Role;
      return out;
    });
    return {
      groupId: String(rec.GroupId ?? ''),
      name: String(rec.Name ?? ''),
      type: String(rec.Type ?? ''),
      memberCount: Number(rec.MemberNum ?? members.length),
      members,
    };
  });
}
