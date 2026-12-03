-- 0002_delivery_business_kind.sql
-- 目的：承接老系统 xsfhdml.deliveryType（发货业务类型），不塞进 delivery.status。
--
-- 证据（客户端 exe 硬编码，非推测）：
--   0x1be044  case when isnull(xsfhdml.deliveryType,0)=0 then '销售'
--   0x1be088  when isnull(xsfhdml.deliveryType,0)=1 then '换货'
--   0x1be0c8  when isnull(xsfhdml.deliveryType,0)=2 then '领料'
--   0x1be53c  and isnull(xsfhdml.deliveryType,0)=   ← 老界面按业务类型过滤，属一等查询维度
--
-- 为什么不复用 shipment_kind：shipment_kind 是发运形态（notice/direct，受 ck3 约束与
-- direct_scope_id 绑定），与业务类型正交；两者混用会破坏直发范围不变式。
-- 为什么可空：delivery 另有 20,823 行来自老表 fhdml，该表没有业务类型列——无来源即 NULL，
-- 不猜、不兜底成 sales。

ALTER TABLE delivery ADD COLUMN IF NOT EXISTS business_kind varchar(16);

ALTER TABLE delivery DROP CONSTRAINT IF EXISTS delivery_ck5;
ALTER TABLE delivery ADD CONSTRAINT delivery_ck5
  CHECK (business_kind IS NULL OR business_kind IN ('sales', 'replacement', 'picking'));

COMMENT ON COLUMN delivery.business_kind IS
  '迁移承接：老系统 xsfhdml.deliveryType 0=sales/1=replacement/2=picking；fhdml 来源无业务类型为 NULL';

-- down（回滚）：ALTER TABLE delivery DROP CONSTRAINT IF EXISTS delivery_ck5;
--                ALTER TABLE delivery DROP COLUMN IF EXISTS business_kind;
