-- D01 · 数据承接备份与审计（D-85 采购行价格回填 / 其他一次性补迁共用）
-- 只增不删：每次补迁把受影响行的原值与目标值写入 data_carry_backup，供复核与回溯。
create table if not exists data_carry_backup (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  carry_key text not null,
  table_name text not null,
  row_id text not null,
  before_doc jsonb not null,
  after_doc jsonb,
  created_at timestamp with time zone not null default now()
);
create index if not exists data_carry_backup_key_idx
  on data_carry_backup (tenant_id, carry_key, table_name, created_at);
