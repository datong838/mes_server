/**
 * calendar.page.ts —— 生产日历事件（T4 收尾，2026-12-02）
 *
 * 覆盖：
 *   CalendarPage ApiClient   GET calendar/events?month=YYYY-MM / POST calendar/events
 *
 * 口径（诚实）：
 *   老库没有日历/排程提醒概念（零 legacy 底数）——这是**新能力**，事件记新 kind
 *   `calendarEvent`（createJsonStore，hedgeClosing/平仓登记同款先例），不伪造 legacy 数据。
 *   去重键 = date|title|material（与页面 isDuplicateEvent 同口径），重复创建 409。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface CalendarPageDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const CALENDAR_PAGES: CalendarPageDef[] = [
  { path: 'calendar/events', method: 'GET', kind: 'query' },
  { path: 'calendar/events', method: 'POST', kind: 'command' },
];

export const KIND_CALENDAR_EVENT = 'calendarEvent';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

export function createCalendarHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  function bodyOf(input: unknown): Record<string, unknown> {
    const b = (input as { body?: unknown })?.body;
    return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  }

  routes.set('GET calendar/events', async (input) => {
    const { query } = asPageInput(input);
    const month = str(query?.month) ?? '';
    if (!MONTH_RE.test(month)) {
      throw pageFail('INVALID_MONTH', `month 必须是 YYYY-MM：${month}`, 400);
    }
    const store = storeOf();
    const all = await store.list<Record<string, unknown>>(KIND_CALENDAR_EVENT, { limit: 5000 });
    const events = all
      .filter((x) => String((x.doc as { date?: string }).date ?? '').startsWith(month))
      .map((x) => ({ id: x.key, ...(x.doc as Record<string, unknown>) }));
    return { events };
  });

  routes.set('POST calendar/events', async (input) => {
    const b = bodyOf(input);
    const title = str(b.title);
    const date = str(b.date);
    const material = str(b.material);
    const color = str(b.color);
    const note = str(b.note) ?? '';
    if (!title) throw pageFail('INVALID_INPUT', '缺少 title', 400);
    if (!date) throw pageFail('INVALID_INPUT', '缺少 date', 400);
    if (!DATE_RE.test(date)) throw pageFail('INVALID_INPUT', `date 必须是 YYYY-MM-DD：${date}`, 400);
    if (!material) throw pageFail('INVALID_INPUT', '缺少 material', 400);
    if (!color) throw pageFail('INVALID_INPUT', '缺少 color', 400);

    const store = storeOf();
    const key = `${date}|${title}|${material}`;
    if (await store.has(KIND_CALENDAR_EVENT, key)) {
      throw pageFail('DUPLICATE_EVENT', `同日同标题同材质的事件已存在：${key}`, 409);
    }
    const doc = { title, date, material, color, note, version: '1', at: new Date().toISOString() };
    await store.insert(KIND_CALENDAR_EVENT, key, doc);
    return { event: { id: key, ...doc } };
  });

  return routes;
}
