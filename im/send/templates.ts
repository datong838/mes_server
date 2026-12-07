/**
 * send/templates.ts —— 通知模板（T-Q1-send-api 的渲染层）。
 *
 * 契约（以 templates.test.ts 为准）：
 *  - 共 5 个模板：task_assigned / task_completed / task_overdue / agent_offline / system_notice
 *  - `listTemplates()` 返回全部模板（顺序稳定）
 *  - `getTemplate(id)` 取单个模板，未知 ID 抛 TemplateRenderError
 *  - `renderTemplate(id, vars)` 返回 `{ id, title, body }`（注意：不是裸字符串）
 *  - 缺必填变量 / 未知模板 / 非法变量表 → TemplateRenderError
 *
 * 占位符语法 `{{name}}`；变量值不允许再带 `{{`/`}}`，避免二次注入。
 */

export type TemplateId =
  | 'task_assigned'
  | 'task_completed'
  | 'task_overdue'
  | 'agent_offline'
  | 'system_notice';

export interface TemplateDef {
  id: TemplateId;
  name: string;
  /** 消息标题（IM 自定义消息与站内信共用） */
  title: string;
  /** 正文模板，含 {{param}} 占位符 */
  body: string;
  /** 必填变量（顺序稳定，去重） */
  variables: readonly string[];
}

export interface RenderedTemplate {
  id: TemplateId;
  title: string;
  body: string;
}

/** 模板渲染/查询失败。所有失败路径统一抛它，便于调用方按类型捕获。 */
export class TemplateRenderError extends Error {
  readonly templateId?: string;
  readonly missing?: string[];

  constructor(message: string, options: { templateId?: string; missing?: string[] } = {}) {
    super(message);
    this.name = 'TemplateRenderError';
    if (options.templateId !== undefined) this.templateId = options.templateId;
    if (options.missing !== undefined) this.missing = options.missing;
  }
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

function extractVariables(body: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_RE.exec(body)) !== null) {
    const name = match[1];
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function defineTemplate(id: TemplateId, name: string, title: string, body: string): TemplateDef {
  return { id, name, title, body, variables: Object.freeze(extractVariables(body)) };
}

const DEFINITIONS: readonly TemplateDef[] = [
  defineTemplate(
    'task_assigned',
    '任务派发',
    '新任务指派',
    '【任务派发】{{assignee}} 你好，任务「{{taskId}}」已指派给你，请于 {{deadline}} 前完成。',
  ),
  defineTemplate(
    'task_completed',
    '任务完成',
    '任务已完成',
    '【任务完成】任务「{{taskId}}」已由 {{operator}} 于 {{completedAt}} 标记完成。',
  ),
  defineTemplate(
    'task_overdue',
    '任务逾期',
    '任务已逾期',
    '【任务逾期】任务「{{taskId}}」已超过截止时间 {{dueAt}}，责任人 {{owner}}，请立即处理。',
  ),
  defineTemplate(
    'agent_offline',
    '智能体离线',
    '智能体离线',
    '【智能体离线】{{agentId}} 已离线，相关会话转人工处理。',
  ),
  defineTemplate('system_notice', '系统通知', '系统通知', '{{content}}'),
];

/** 兼容旧引用：以 id 为键的模板表。 */
export const TEMPLATES: Record<TemplateId, TemplateDef> = DEFINITIONS.reduce(
  (acc, def) => {
    acc[def.id] = def;
    return acc;
  },
  {} as Record<TemplateId, TemplateDef>,
);

/** 判断任意值是否合法模板 ID（非字符串一律 false）。 */
export function isTemplateId(value: unknown): value is TemplateId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TEMPLATES, value);
}

/** 列出全部模板（返回副本，防止调用方改动内部定义）。 */
export function listTemplates(): TemplateDef[] {
  return DEFINITIONS.map((def) => ({ ...def, variables: [...def.variables] }));
}

/** 取单个模板；未知 ID 抛 TemplateRenderError。 */
export function getTemplate(templateId: string): TemplateDef {
  if (!isTemplateId(templateId)) {
    throw new TemplateRenderError(`未知的模板 ID: ${String(templateId)}`, { templateId: String(templateId) });
  }
  const def = TEMPLATES[templateId];
  return { ...def, variables: [...def.variables] };
}

/**
 * 渲染模板。
 * - 未知模板 → TemplateRenderError
 * - 变量表非对象 / 缺变量 / 空值 → TemplateRenderError（附 missing 列表）
 * - 变量值含 `{{` 或 `}}` → TemplateRenderError（防二次注入）
 */
export function renderTemplate(templateId: string, variables: unknown): RenderedTemplate {
  const def = getTemplate(templateId);

  if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
    throw new TemplateRenderError(`模板 ${templateId} 的变量必须是对象`, { templateId });
  }
  const vars = variables as Record<string, unknown>;

  const missing: string[] = [];
  for (const key of def.variables) {
    const value = vars[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new TemplateRenderError(`模板 ${templateId} 缺少必填变量: ${missing.join(', ')}`, {
      templateId,
      missing,
    });
  }

  const body = def.body.replace(PLACEHOLDER_RE, (_full: string, name: string): string => {
    const value = vars[name];
    if (typeof value !== 'string') {
      throw new TemplateRenderError(`模板 ${templateId} 占位符 {{${name}}} 无对应变量`, { templateId });
    }
    if (value.includes('{{') || value.includes('}}')) {
      throw new TemplateRenderError(`模板 ${templateId} 变量 ${name} 含非法占位符片段`, { templateId });
    }
    return value;
  });

  if (/\{\{[^}]*\}\}/.test(body)) {
    throw new TemplateRenderError(`模板 ${templateId} 渲染后仍残留未替换占位符`, { templateId });
  }

  return { id: def.id, title: def.title, body };
}
