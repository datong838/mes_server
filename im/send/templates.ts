/**
 * IM 消息模板定义与渲染。
 *
 * 模板使用 `{{param}}` 占位符；渲染时对缺失参数、未知占位符、非法模板 ID
 * 均做严格校验并抛出可诊断错误，避免把半成品消息发到 IM 通道。
 */

export type TemplateId = 'welcome' | 'task_assigned' | 'reminder';

export interface TemplateDef {
  /** 模板唯一标识 */
  id: TemplateId;
  /** 人类可读名称 */
  name: string;
  /** 消息正文模板，含 {{param}} 占位符 */
  body: string;
  /** 该模板必须提供的参数名（去重、有序） */
  requiredParams: readonly string[];
}

/** 占位符语法：{{ 参数名 }}，参数名允许字母、数字、下划线、点、短横线 */
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/** 从模板正文中提取全部占位符（去重，保持出现顺序） */
function extractPlaceholders(body: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  let match: RegExpExecArray | null;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(body)) !== null) {
    const name = match[1];
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }
  return result;
}

/** 构造模板定义，requiredParams 由正文自动推导，保证二者一致 */
function defineTemplate(id: TemplateId, name: string, body: string): TemplateDef {
  if (body.trim().length === 0) {
    throw new Error(`模板 ${id} 正文不能为空`);
  }
  return {
    id,
    name,
    body,
    requiredParams: Object.freeze(extractPlaceholders(body)),
  };
}

export const TEMPLATES: Record<TemplateId, TemplateDef> = {
  welcome: defineTemplate(
    'welcome',
    '欢迎入职',
    '你好 {{userName}}，欢迎加入 {{orgName}}！你的岗位为 {{position}}，工号 {{employeeNo}}。如有疑问请联系 {{contactName}}。',
  ),
  task_assigned: defineTemplate(
    'task_assigned',
    '任务派发',
    '【任务派发】{{assignerName}} 于 {{assignedAt}} 向你派发任务「{{taskTitle}}」（编号 {{taskId}}），截止时间 {{dueAt}}，优先级 {{priority}}。',
  ),
  reminder: defineTemplate(
    'reminder',
    '到期提醒',
    '【到期提醒】任务「{{taskTitle}}」（编号 {{taskId}}）将于 {{dueAt}} 到期，当前状态 {{status}}，请及时处理。',
  ),
};

/** 判断给定字符串是否为合法模板 ID */
export function isTemplateId(value: string): value is TemplateId {
  return Object.prototype.hasOwnProperty.call(TEMPLATES, value);
}

/**
 * 渲染模板。
 *
 * - 未知模板 ID：抛错
 * - 缺失必填参数或参数为空串：抛错
 * - 参数值中出现 `{{` 残留占位符：抛错（防止二次注入）
 * - 正文中残留未替换占位符：抛错
 */
export function renderTemplate(
  templateId: TemplateId,
  params: Record<string, string>,
): string {
  if (!isTemplateId(templateId)) {
    throw new Error(`未知的模板 ID: ${String(templateId)}`);
  }
  const def = TEMPLATES[templateId];

  if (params === null || typeof params !== 'object') {
    throw new Error(`模板 ${templateId} 渲染参数必须为对象`);
  }

  const missing: string[] = [];
  for (const key of def.requiredParams) {
    const value = params[key];
    if (typeof value !== 'string' || value.trim().length === 0) {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `模板 ${templateId} 缺少必填参数: ${missing.join(', ')}`,
    );
  }

  const rendered = def.body.replace(PLACEHOLDER_RE, (_full: string, name: string): string => {
    const value = params[name];
    if (typeof value !== 'string') {
      throw new Error(`模板 ${templateId} 占位符 {{${name}}} 无对应参数`);
    }
    if (value.includes('{{') || value.includes('}}')) {
      throw new Error(
        `模板 ${templateId} 参数 ${name} 含非法占位符片段，拒绝渲染`,
      );
    }
    return value;
  });

  if (/\{\{[^}]*\}\}/.test(rendered)) {
    throw new Error(`模板 ${templateId} 渲染后仍残留未替换占位符`);
  }

  return rendered;
}
