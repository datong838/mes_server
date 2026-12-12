-- ============================================================
-- 0006_substitute_rule.sql
-- 2026-12-09 21:28
-- 目的：调拨单的准入校验需要「工程发布的允许替代关系」。
--       老库无此表（182 张 legacy 表里没有替代规格关系），
--       但视觉稿设计明确要求「替代规格未在工程发布的允许替代关系内 → 不准入」。
--       设计不推翻 → 建规则表，让校验是真的，而不是永远放行。
--
-- 语义：from_spec（原规格）→ to_spec（允许交付的替代规格）。
--       同一 from_spec 可有多条 to_spec；status=active 才生效。
-- 回滚：drop table product_substitute_rule;
-- ============================================================

begin;

create table if not exists product_substitute_rule (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null,
  from_spec      varchar(128) not null,      -- 原规格
  to_spec        varchar(128) not null,      -- 允许的替代规格
  source_kind    varchar(16)  not null default 'stock',  -- stock=成品库存 / spec=工艺替代
  status         varchar(16)  not null default 'active',
  released_by    uuid,                        -- 发布人（工程）
  released_at    timestamptz,
  note           varchar(200),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  row_version    bigint not null default 1,
  constraint product_substitute_rule_uq unique (tenant_id, from_spec, to_spec)
);
create index if not exists product_substitute_rule_from_idx
  on product_substitute_rule (tenant_id, from_spec, status);

commit;
