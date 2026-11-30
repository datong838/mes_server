import { describe, expect, it } from 'vitest';
import {
  getTemplate,
  isTemplateId,
  listTemplates,
  renderTemplate,
  TemplateRenderError,
} from './templates.js';

describe('templates', () => {
  it('正常路径：列出全部模板', () => {
    const all = listTemplates();
    expect(all.length).toBe(5);
    expect(all.map((t) => t.id)).toContain('task_assigned');
  });

  it('参数非法：未知模板 id 判定为 false', () => {
    expect(isTemplateId('not_exist')).toBe(false);
    expect(isTemplateId(123)).toBe(false);
  });

  it('重复提交：相同变量渲染结果一致', () => {
    const vars = { taskId: 'T-9', assignee: '李四', deadline: '2024-03-01' };
    const first = renderTemplate('task_assigned', vars);
    const second = renderTemplate('task_assigned', vars);
    expect(first).toEqual(second);
    expect(first.body).toContain('T-9');
  });

  it('缺少必填变量抛出 TemplateRenderError', () => {
    expect(() => renderTemplate('task_overdue', { taskId: 'T-1' })).toThrow(TemplateRenderError);
  });

  it('getTemplate 返回对应模板', () => {
    const template = getTemplate('system_notice');
    expect(template.id).toBe('system_notice');
    expect(template.variables.length).toBe(1);
  });
});
