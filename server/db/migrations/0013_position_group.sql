-- F27 ⑤：position 加 group_code（14 组分组目录归属；status 列已存在，沿用）
-- 在线维护通道前置结构；不改现有列、不动存量行（group_code 先回填，见 F27 执行记录）
alter table position add column if not exists group_code text;
create index if not exists idx_position_group on position (tenant_id, group_code) where group_code is not null;
