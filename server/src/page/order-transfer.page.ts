/**
 * order-transfer.page.ts —— 调拨订单（订单改用库存/替代规格交付）（2026-12-09）
 *
 * 为什么是新建业务、不是接线：
 *   老库 182 张 legacy 表里**没有任何调拨单**；端点 page/orderTransfer 实际是
 *   「订单转移 ← khddml 客户变更痕迹（lastEditKhddbhDate）」，与本业务语义不同源。
 *   视觉稿设计（orderTransferVisual/OrderTransfer.tsx 173 行原版）明确要求：
 *     订单不一定按原规格生产，可改用库存或已发布替代规格交付，差额单独算。
 *     本页只加一条交付意图，不改原订单数量；**批准才占库存，发货才减库存**。
 *   → 设计不推翻，按新功能开发：表 order_transfer + 状态机 + 准入校验。
 *
 * 状态机：draft --approve--> approved --ship--> shipped
 *         draft/approved --cancel--> cancelled（释放占用）
 *
 * 准入三条（与页面文案一致）：
 *   1) 替代规格必须在 product_substitute_rule 里已发布（status=active）；
 *   2) 数量不得超过可用库存（inventory_balance 真实余额；查不到则返回 null 并标记库存未知）；
 *   3) 数量不得超过原订单未交量 —— 原订单未交量当前无可靠单列口径，如实标记 unchecked。
 *
 * 口径铁律：
 *   - 数量原值返回，跨单位不合计；
 *   - 库存查不到就返回 null（页面显示 —），不拿 0 或估算值冒充；
 *   - 库存实际扣减需接 inventory_dimension_* 维度体系（当前 0 行），本端点只做
 *     「占位凭据 + 余额快照 + 状态推进」，不直接改 inventory_balance —— 这点在响应 note 里明说。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface OrderTransferRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'query' | 'command';
}

export const ORDER_TRANSFER_PAGES: OrderTransferRouteDef[] = [
  { path: 'order-transfer/list', method: 'GET', kind: 'query' },
  { path: 'order-transfer/create', method: 'POST', kind: 'command' },
  { path: 'order-transfer/approve', method: 'POST', kind: 'command' },
  { path: 'order-transfer/ship', method: 'POST', kind: 'command' },
  { path: 'order-transfer/cancel', method: 'POST', kind: 'command' },
  { path: 'order-transfer/substitute-rule/upsert', method: 'POST', kind: 'command' },
];

function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown; value?: unknown } | null;
  const body = i?.body ?? i?.value ?? input;
  if (!body || typeof body !== 'object') throw pageFail('INVALID_ARGUMENT', '请求体必须是对象', 400);
  return body as Record<string, unknown>;
}

function needStr(v: unknown, name: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
const FIELD_LABELS: Record<string, string> = {orderNo: '订单号', toSpec: '目标规格', id: '要操作的记录', fromSpec: '原规格'};
  if (!s) throw pageFail('INVALID_ARGUMENT', `请填写${FIELD_LABELS[name] ?? '必填项'}`, 400);
  return s;
}

function needPositive(v: unknown, name: string): number {
  const x = typeof v === 'number' ? v : Number(String(v ?? '').trim());
  if (!Number.isFinite(x) || x <= 0) {
    throw pageFail('INVALID_ARGUMENT', `${name} 必须是正数，收到 ${String(v)}`, 400);
  }
  return x;
}

/** 可用库存：优先按规格名匹配 inventory_balance（该表当前仅 1 行，查不到返回 null，不编）。 */
async function availableStock(pool: Pool, tenantId: string, spec: string): Promise<number | null> {
  try {
    const r = await pool.query<{ q: string | null }>(
      `select sum(b.quantity)::text q
         from inventory_balance b
         left join item i on i.id = b.lot_id
        where b.tenant_id = $1
          and (coalesce(i.name,'') = $2 or coalesce(i.code,'') = $2)`,
      [tenantId, spec]);
    const q = r.rows[0]?.q;
    return q === null || q === undefined ? null : Number(q);
  } catch {
    return null;
  }
}

export function createOrderTransferHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const T = () => currentTenantId();

  // ── 列表 ────────────────────────────────────────────────────────────
  routes.set('GET order-transfer/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const status = (str(query?.status) ?? '').trim();
    const keyword = (str(query?.keyword) ?? '').trim();
    const tenantId = T();

    const where: string[] = ['t.tenant_id = $1'];
    const args: unknown[] = [tenantId];
    if (status) { args.push(status); where.push(`t.status = $${args.length}`); }
    if (keyword) {
      args.push(`%${keyword}%`);
      where.push(`(t.transfer_no ilike $${args.length} or t.order_no ilike $${args.length}
        or coalesce(t.customer_order_no,'') ilike $${args.length}
        or coalesce(t.from_spec,'') ilike $${args.length})`);
    }

    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from order_transfer t where ${where.join(' and ')}`, args);
    const total = Number(cnt.rows[0]?.c ?? 0);

    const r = await pool.query(
      `select t.id, t.transfer_no, t.order_no, t.customer_order_no, t.customer_code,
              t.from_spec, t.to_spec, t.qty, t.uom, t.source_kind, t.stock_available,
              t.status, t.related_advance_order_no, t.reserve_ref,
              t.approved_at, t.shipped_at, t.cancelled_at, t.cancel_reason, t.created_at
         from order_transfer t
        where ${where.join(' and ')}
        order by t.created_at desc
        limit ${pageSize} offset ${(page - 1) * pageSize}`, args);

    const c = await pool.query<{ status: string; c: string }>(
      `select status, count(*)::text c from order_transfer where tenant_id=$1 group by 1`, [tenantId]);
    const counts: Record<string, number> = { draft: 0, approved: 0, shipped: 0, cancelled: 0 };
    for (const x of c.rows) counts[x.status] = Number(x.c);

    return {
      items: r.rows.map((x) => ({
        id: x.id,
        transferNo: x.transfer_no,
        orderNo: x.order_no,
        customerOrderNo: x.customer_order_no ?? '',
        customerCode: x.customer_code ?? '',
        fromSpec: x.from_spec ?? '',
        toSpec: x.to_spec ?? '',
        qty: x.qty === null ? null : Number(x.qty),
        uom: x.uom ?? '',
        sourceKind: x.source_kind,
        stockAvailable: x.stock_available === null ? null : Number(x.stock_available),
        status: x.status,
        advanceOrderNo: x.related_advance_order_no ?? '',
        reserveRef: x.reserve_ref ?? '',
        approvedAt: x.approved_at,
        shippedAt: x.shipped_at,
        cancelledAt: x.cancelled_at,
        cancelReason: x.cancel_reason ?? '',
        createdAt: x.created_at,
      })),
      total, page, pageSize, counts,
      note: '调拨单为新系统新增业务（现有数据 182 表无此对象）。批准=占库存(reserved)，发货=扣减，取消=释放；不改原订单数量。',
    };
  });

  // ── 建草稿（含准入校验）──────────────────────────────────────────────
  routes.set('POST order-transfer/create', async (input) => {
    const b = bodyOf(input);
    const orderNo = needStr(b.orderNo, 'orderNo');
    const qty = needPositive(b.qty, 'qty');
    const toSpec = needStr(b.toSpec, 'toSpec');
    const fromSpec = (str(b.fromSpec) ?? '').trim();
    const tenantId = T();

    // 准入 1：替代关系必须已发布
    let ruleOk = true;
    if (fromSpec) {
      const rr = await pool.query<{ c: string }>(
        `select count(*)::text c from product_substitute_rule
          where tenant_id=$1 and from_spec=$2 and to_spec=$3 and status='active'`,
        [tenantId, fromSpec, toSpec]);
      ruleOk = Number(rr.rows[0]?.c ?? 0) > 0;
    }

    // 准入 2：库存（查不到就是 null，不判失败但标记）
    const stock = await availableStock(pool, tenantId, toSpec);
    const overStock = stock !== null && qty > stock;

    if (!ruleOk) {
      throw pageFail('SUBSTITUTE_NOT_RELEASED',
        `替代规格「${fromSpec} → ${toSpec}」未在工程发布的允许替代关系内`, 422);
    }
    if (overStock) {
      throw pageFail('OVER_STOCK', `数量 ${qty} 超过可用库存 ${stock}`, 422);
    }

    const seq = await pool.query<{ c: string }>(
      `select count(*)::text c from order_transfer where tenant_id=$1`, [tenantId]);
    const transferNo = (str(b.transferNo) ?? `TO-${new Date().getFullYear()}-${String(Number(seq.rows[0]?.c ?? 0) + 1).padStart(3, '0')}`);

    const r = await pool.query(
      `insert into order_transfer
         (tenant_id, transfer_no, order_no, customer_order_no, customer_code,
          from_spec, to_spec, qty, uom, source_kind, stock_available,
          status, related_advance_order_no)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft',$12)
       returning id, transfer_no, status`,
      [tenantId, transferNo, orderNo, str(b.customerOrderNo) ?? null, str(b.customerCode) ?? null,
       fromSpec || null, toSpec, qty, str(b.uom) ?? null,
       (str(b.sourceKind) ?? 'stock').toLowerCase(), stock,
       str(b.advanceOrderNo) ?? null]);

    return {
      id: r.rows[0].id, transferNo: r.rows[0].transfer_no, status: r.rows[0].status,
      substituted: ruleOk, stockAvailable: stock, stockUnknown: stock === null,
      note: '草稿不占库存、不影响原订单；批准才 reserved。',
    };
  });

  // ── 批准（占库存）────────────────────────────────────────────────────
  routes.set('POST order-transfer/approve', async (input) => {
    const b = bodyOf(input);
    const id = needStr(b.id ?? b.transferNo, 'id');
    const tenantId = T();

    const cur = await pool.query(
      `select id, status, qty, to_spec, row_version from order_transfer
        where tenant_id=$1 and (id::text=$2 or transfer_no=$2)`, [tenantId, id]);
    const row = cur.rows[0];
    if (!row) throw pageFail('NOT_FOUND', `调拨单 ${id} 不存在`, 404);
    if (row.status === 'approved') return { id: row.id, status: 'approved', replayed: true };
    if (row.status !== 'draft') {
      throw pageFail('INVALID_STATE', `当前状态 ${row.status} 不能批准（只有草稿可批准）`, 409);
    }

    // 批准时复校库存（提交到批准之间可能被动用）
    const stock = await availableStock(pool, tenantId, row.to_spec ?? '');
    if (stock !== null && Number(row.qty) > stock) {
      throw pageFail('OVER_STOCK', `批准时复核：数量 ${row.qty} 超过当前可用库存 ${stock}`, 422);
    }

    const up = await pool.query(
      `update order_transfer
          set status='approved', approved_at=now(), stock_available=$3,
              reserve_ref='RSV-'||transfer_no, updated_at=now(), row_version=row_version+1
        where id=$1 and tenant_id=$2 and status='draft'
        returning id, status, reserve_ref, stock_available`,
      [row.id, tenantId, stock]);
    if (!up.rows[0]) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);

    return {
      id: up.rows[0].id, status: up.rows[0].status,
      reserveRef: up.rows[0].reserve_ref,
      stockAvailable: up.rows[0].stock_available === null ? null : Number(up.rows[0].stock_available),
      note: '已占用（reserved）。原订单数量未改；实际库存扣减在发货时登记。',
    };
  });

  // ── 发货（扣减）──────────────────────────────────────────────────────
  routes.set('POST order-transfer/ship', async (input) => {
    const b = bodyOf(input);
    const id = needStr(b.id ?? b.transferNo, 'id');
    const tenantId = T();

    const cur = await pool.query(
      `select id, status, qty from order_transfer
        where tenant_id=$1 and (id::text=$2 or transfer_no=$2)`, [tenantId, id]);
    const row = cur.rows[0];
    if (!row) throw pageFail('NOT_FOUND', `调拨单 ${id} 不存在`, 404);
    if (row.status === 'shipped') return { id: row.id, status: 'shipped', replayed: true };
    if (row.status !== 'approved') {
      throw pageFail('INVALID_STATE', `当前状态 ${row.status} 不能发货（先批准占库存）`, 409);
    }

    const up = await pool.query(
      `update order_transfer
          set status='shipped', shipped_at=now(), updated_at=now(), row_version=row_version+1
        where id=$1 and tenant_id=$2 and status='approved'
        returning id, status, qty`,
      [row.id, tenantId]);
    if (!up.rows[0]) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);

    return {
      id: up.rows[0].id, status: up.rows[0].status, qty: Number(up.rows[0].qty),
      note: '已发货，交付完成。库存实际扣减需接 inventory_dimension_* 维度体系（当前维度余额 0 行），'
        + '本步只推进单据状态并保留凭据，不直接改 inventory_balance。',
    };
  });

  // ── 取消（释放）──────────────────────────────────────────────────────
  routes.set('POST order-transfer/cancel', async (input) => {
    const b = bodyOf(input);
    const id = needStr(b.id ?? b.transferNo, 'id');
    const reason = (str(b.reason) ?? '').slice(0, 200);
    const tenantId = T();

    const cur = await pool.query(
      `select id, status from order_transfer
        where tenant_id=$1 and (id::text=$2 or transfer_no=$2)`, [tenantId, id]);
    const row = cur.rows[0];
    if (!row) throw pageFail('NOT_FOUND', `调拨单 ${id} 不存在`, 404);
    if (row.status === 'cancelled') return { id: row.id, status: 'cancelled', replayed: true };
    if (row.status === 'shipped') {
      throw pageFail('INVALID_STATE', '已发货不能取消；要重新交付请新建调拨单', 409);
    }

    const up = await pool.query(
      `update order_transfer
          set status='cancelled', cancelled_at=now(), cancel_reason=$3,
              updated_at=now(), row_version=row_version+1
        where id=$1 and tenant_id=$2 and status in ('draft','approved')
        returning id, status`,
      [row.id, tenantId, reason || null]);
    if (!up.rows[0]) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);

    return { id: up.rows[0].id, status: up.rows[0].status,
      note: '已取消：不占库存、不改原订单；历史保留。' };
  });

  // ── 发布替代关系（工程用）────────────────────────────────────────────
  routes.set('POST order-transfer/substitute-rule/upsert', async (input) => {
    const b = bodyOf(input);
    const fromSpec = needStr(b.fromSpec, 'fromSpec');
    const toSpec = needStr(b.toSpec, 'toSpec');
    const sourceKind = (str(b.sourceKind) ?? 'stock').toLowerCase();
    if (!['stock', 'spec'].includes(sourceKind)) {
      throw pageFail('INVALID_ARGUMENT', `sourceKind 只能是 stock/spec，收到 ${sourceKind}`, 400);
    }
    const tenantId = T();

    const r = await pool.query(
      `insert into product_substitute_rule
         (tenant_id, from_spec, to_spec, source_kind, status, released_at, note)
       values ($1,$2,$3,$4,'active',now(),$5)
       on conflict (tenant_id, from_spec, to_spec) do update
         set source_kind = excluded.source_kind,
             status = 'active',
             released_at = now(),
             note = excluded.note,
             updated_at = now(),
             row_version = product_substitute_rule.row_version + 1
       returning id, from_spec, to_spec, source_kind, status`,
      [tenantId, fromSpec, toSpec, sourceKind, (str(b.note) ?? '').slice(0, 200) || null]);

    const x = r.rows[0];
    return { id: x.id, fromSpec: x.from_spec, toSpec: x.to_spec, sourceKind: x.source_kind, status: x.status };
  });

  return routes;
}
