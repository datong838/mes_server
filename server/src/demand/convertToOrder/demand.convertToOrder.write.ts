/**
 * demand.convertToOrder.write —— 落单写入路径（**默认不启用**，2026-12-10）
 *
 * 这段代码**不会**被 HTTP 命令自动调用：`demand.convertToOrder` 的 handler 仍是纯计划
 * （`persisted:false`）。要真落单必须由调用方显式 inject 本函数，属于部署/业务开关，不是默认行为。
 *
 * 为什么单独放一个文件：写真实业务表（sales_order / sales_order_line / demand_conversion /
 * demand_request）跟"算计划"是两种风险等级，混在一个 handler 里迟早有人手滑打开。
 *
 * 事务顺序（已在 verify_q11_convert_rollback.mjs 中用真库验证，且回滚后零残留）：
 *   ⓪ demand_request（conversion.demand_id 要指向真实需求）
 *   ① sales_order（status=draft）
 *   ② sales_order_line（status 只能是 open/closed/cancelled —— ck8 实测）
 *   ③ demand_conversion（demand_revision_id/effective_at/command_receipt_id 要么全给要么全空 —— ck3 实测）
 *   ④ 回填 demand_request.current_revision_id（有草稿版本时）
 *
 * 全部四张表的 id 都要显式给（表上 id 无默认值 —— 实测它 not null 且无 default）。
 */
import type { PoolClient } from 'pg';

export interface ConvertPlanLine {
  readonly itemRef: string;
  readonly quantity: string;
  readonly uom: string;
}

export interface ConvertWriteInput {
  readonly tenantId: string;
  readonly orderNoPrefix: string;
  readonly customerId: string;
  readonly siteId: string;
  readonly legalEntityId: string;
  readonly createdBy: string;
  readonly partnerId: string;
  readonly itemId: string;
  readonly uomId: string;
  readonly demandRef: string;
  readonly lines: readonly ConvertPlanLine[];
  readonly sourceKey: string;
}

export interface ConvertWriteResult {
  readonly demandRequestId: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly orderLineIds: readonly string[];
  readonly conversionIds: readonly string[];
}

/**
 * 在一个**已开启的事务**里写完整条链。调用方负责 BEGIN / COMMIT / ROLLBACK。
 * 本函数不自己开事务——否则无法与上一层的其他写入同生共死。
 */
export async function writeConversion(
  client: PoolClient,
  input: ConvertWriteInput,
): Promise<ConvertWriteResult> {
  const orderNo = `${input.orderNoPrefix}${Date.now()}`;

  // ⓪ 需求
  const demand = (await client.query<{ id: string }>(
    `insert into demand_request
       (id, tenant_id, created_at, created_by, version, status, partner_id, kind,
        item_id, quantity, uom_id, source_key)
     values (gen_random_uuid(),$1,now(),$2,1,'draft',$3,'forecast',$4,$5,$6,$7)
     returning id`,
    [input.tenantId, input.createdBy, input.partnerId, input.itemId,
      input.lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0), input.uomId, input.sourceKey],
  )).rows[0];

  // ① 订单头
  const order = (await client.query<{ id: string }>(
    `insert into sales_order
       (id, tenant_id, site_id, order_no, customer_id, ordered_on, due_on,
        currency_code, status, legal_entity_id)
     values (gen_random_uuid(),$1,$2,$3,$4,current_date,current_date,'CNY','draft',$5)
     returning id`,
    [input.tenantId, input.siteId, orderNo, input.customerId, input.legalEntityId],
  )).rows[0];

  // ② 订单行
  const lineIds: string[] = [];
  const conversionIds: string[] = [];
  for (let i = 0; i < input.lines.length; i += 1) {
    const line = input.lines[i] as ConvertPlanLine;
    const inserted = (await client.query<{ id: string }>(
      `insert into sales_order_line
         (id, tenant_id, order_id, line_no, item_id, ordered_qty, uom_id, due_on, status)
       values (gen_random_uuid(),$1,$2,$3,$4,$5,$6,current_date,'open')
       returning id`,
      [input.tenantId, order.id, i + 1, input.itemId, Number(line.quantity) || 0, input.uomId],
    )).rows[0];
    lineIds.push(inserted.id);

    // ③ 转单记录（ck3：三列要么全有要么全空 → 这里全空，即"无版本关联的历史式记录"）
    const conv = (await client.query<{ id: string }>(
      `insert into demand_conversion
         (id, tenant_id, created_at, created_by, version, status, demand_id, order_line_id, quantity, uom_id)
       values (gen_random_uuid(),$1,now(),$2,1,'recorded',$3,$4,$5,$6)
       returning id`,
      [input.tenantId, input.createdBy, demand.id, inserted.id, Number(line.quantity) || 0, input.uomId],
    )).rows[0];
    conversionIds.push(conv.id);
  }

  return {
    demandRequestId: demand.id,
    orderId: order.id,
    orderNo,
    orderLineIds: lineIds,
    conversionIds,
  };
}
