-- ============================================================
-- 0009_auth_staff_link.sql
-- 2026-12-09 22:32
-- 用户决策⑤：登录态可以动结构，为后续方便。
--
-- 现状问题（实测）：
--   auth.auth_credential 只有 credential_id/tenant_id/username/password_hash/role/status/...
--   **没有任何员工外键**，全表仅 1 行「cred-dev-admin/admin」。
--   所以前端「张工 / 一号工厂」无法从登录态取到真名，只能写死。
--
-- 本迁移只做结构准备（不动数据、不启用鉴权）：
--   加 staff_id 指向 public.employee(id)；为空表示该账号尚未绑定员工。
--
-- 注意：**不在此启用 AUTH_MODE=on**。前端尚无登录页，强行开启会导致全站不可访问，
--       属破坏性变更。启用时机另行安排（已登记待办）。
-- 回滚：alter table auth.auth_credential drop constraint ...; drop column staff_id;
-- ============================================================

begin;

alter table auth.auth_credential
  add column if not exists staff_id uuid;

-- 外键：员工必须存在（跨 schema 引用 public.employee）
alter table auth.auth_credential
  drop constraint if exists auth_credential_staff_fk;
alter table auth.auth_credential
  add constraint auth_credential_staff_fk
  foreign key (staff_id) references public.employee(id) on delete set null;

create index if not exists auth_credential_staff_idx
  on auth.auth_credential (tenant_id, staff_id);

comment on column auth.auth_credential.staff_id is
  '绑定的员工 id（public.employee.id）；为空表示账号尚未与员工档案关联，whoami 不返回姓名';

commit;
