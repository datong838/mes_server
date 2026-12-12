-- ============================================================
-- 0012_route_granularity.sql
-- 2026-12-12
-- W2：route_revision 粒度重构的**结构部分**（数据重排见 tasknet/scripts/w2_route_granularity.sql）
--
-- 为什么必须改唯一键：
--   现约束 (tenant_id, spec_revision_id, revision_no) 等于「一个规格只能有一条路线」。
--   源数据实测 861 个型号里 **155 个有 2–11 条路线（按模号区分）**，不放宽就装不下。
--   设计侧依据：契约 business.engineering.route.createDraft 的 payload 是
--   `specRevision + routeCode + steps[]` —— 一规格多路线、用路线码区分本就是设计意图，
--   model-proposal.json 的唯一键漏了 code。
--
-- 安全性（实测）：指向 route_revision 的 13 条外键都不含 revision_no
--   （(tenant,id) / (tenant,spec,id) / (tenant,id,spec) 三种），放宽唯一键不破坏任何外键。
--
-- 回滚：
--   alter table route_revision drop constraint route_revision_tenant_id_spec_revision_id_code_revision_no_uq;
--   alter table route_revision add constraint route_revision_tenant_id_spec_revision_id_revision_no_uq
--     unique (tenant_id, spec_revision_id, revision_no);   -- 需先把数据退回一工序一路线
-- ============================================================

begin;

do $$
begin
  if exists (select 1 from pg_constraint
              where conrelid = 'route_revision'::regclass
                and conname = 'route_revision_tenant_id_spec_revision_id_revision_no_uq') then
    alter table route_revision drop constraint route_revision_tenant_id_spec_revision_id_revision_no_uq;
  end if;

  if not exists (select 1 from pg_constraint
                  where conrelid = 'route_revision'::regclass
                    and conname = 'route_revision_tenant_id_spec_revision_id_code_revision_no_uq') then
    alter table route_revision
      add constraint route_revision_tenant_id_spec_revision_id_code_revision_no_uq
      unique (tenant_id, spec_revision_id, code, revision_no);
  end if;
end $$;

commit;
