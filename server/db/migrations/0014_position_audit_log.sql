-- F27 ⑤：岗位维护审计表（无环）。
-- 为什么不用 911 的 audit_event/audit_event_data：实测两张表构成环形外键
-- （event.fk2/fk2_1 → data/default，data.fk3 → event），任何单事务写入都会在
-- 语句级触发器验证时失败（probe 5/11/12 三种顺序+同字面量时间戳+SET CONSTRAINTS DEFERRED 均不可写，
-- 两表自建库以来 0 行）。此为 911 schema 固有缺陷，本迁移不修它，另立无环审计表。
create table if not exists position_audit_log (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant(id) on update restrict on delete restrict,
  entity_id uuid not null,
  action varchar(20) not null,
  changes jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_position_audit_entity on position_audit_log (tenant_id, entity_id, created_at desc);
