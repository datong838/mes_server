-- ============================================================================
-- 0001_init.down.sql —— 0001_init.sql 的逆向迁移（down）
-- 按外键依赖逆序 DROP TABLE，随后清理函数与 schema。
-- 可重复执行（IF EXISTS）。
-- ============================================================================

BEGIN;

-- 叶子/依赖表先行，避免外键阻塞
DROP TABLE IF EXISTS mes.command_receipt_fact;
DROP TABLE IF EXISTS mes.command_receipt;
DROP TABLE IF EXISTS mes.outbox_event;
DROP TABLE IF EXISTS mes.audit_event;
DROP TABLE IF EXISTS mes.file_transfer;
DROP TABLE IF EXISTS mes.employee;
DROP TABLE IF EXISTS mes.department;
DROP TABLE IF EXISTS mes.location;
DROP TABLE IF EXISTS mes.warehouse;
DROP TABLE IF EXISTS mes.item;
DROP TABLE IF EXISTS mes.uom;
DROP TABLE IF EXISTS mes.business_partner;
DROP TABLE IF EXISTS mes.legal_entity;
DROP TABLE IF EXISTS mes.site;
DROP TABLE IF EXISTS mes.tenant;

-- 记账表
DROP TABLE IF EXISTS mes.schema_migration;

-- 函数（触发器随表一起被删除）
DROP FUNCTION IF EXISTS mes.audit_event_append_only();
DROP FUNCTION IF EXISTS mes.set_updated_at();

-- 兜底：清空 schema（即便存在上面未列出的残留对象）
DROP SCHEMA IF EXISTS mes CASCADE;

COMMIT;
