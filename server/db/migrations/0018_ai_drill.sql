-- P15：AI 核对能力演练产物 + 核对审计（2026-12-13 用户定：同库不同表，mode 隔离）
--
-- 为什么单独建表，不写业务表：
--   演练库 mes_911_ddl_probe 里是**真实业务数据**，服务实连的就是它。演练产物一旦混进
--   records_data / production_order 这类业务表，以后就分不清「业务事实」与「测试痕迹」。
--   所以演练产物独立成表，与业务表零耦合，可随时 truncate 重跑。
--
-- 与「预安排」的区别（用户明确）：
--   预安排 = sim 里 1175 卡的执行计划（谁做什么）；演练产物 = 验证「规则→事项→AI→校验器」
--   这条链能不能出结果、拦不拦得住。两者不是一回事，不共用表。
--
-- mode 隔离：
--   mode='drill' 演练期写入；mode='live' 上线后真实核对写入。审计表同字段，
--   避免演练记录污染真实审计与配额判断。
--
-- 幂等：全部 if not exists。

-- ① 一次演练运行（摘要）
create table if not exists ai_drill_run (
    id                uuid primary key default gen_random_uuid(),
    tenant_id         uuid,
    mode              text not null default 'drill' check (mode in ('drill', 'live')),
    stage             text not null default 'L0' check (stage in ('L0', 'L1', 'L2')),
    started_at        timestamptz not null default now(),
    finished_at       timestamptz,
    rules_total       integer not null default 0,
    rules_ok          integer not null default 0,
    rules_empty       integer not null default 0,
    rules_nosource    integer not null default 0,
    rules_failed      integer not null default 0,
    cases_total       integer not null default 0,
    verdict_pass      integer not null default 0,
    verdict_warn      integer not null default 0,
    verdict_block     integer not null default 0,
    tokens_used       integer not null default 0,
    elapsed_ms        integer not null default 0,
    git_sha           text,
    note              text
);

-- ② 单个用例（只存摘要与失败明细，不存全量 items）
create table if not exists ai_drill_case (
    id                uuid primary key default gen_random_uuid(),
    run_id            uuid not null references ai_drill_run(id) on delete cascade,
    mode              text not null default 'drill' check (mode in ('drill', 'live')),
    role_id           text not null,
    employee_code     text,
    rule_id           text,
    item_id           text,
    status            text not null check (status in ('ok', 'empty', 'nosource', 'error')),
    items_count       integer not null default 0,
    checked_rules     integer not null default 0,
    elapsed_ms        integer not null default 0,
    verdict           text check (verdict in ('pass', 'warn', 'block')),
    hits              text[],
    error             text,
    created_at        timestamptz not null default now()
);
create index if not exists ai_drill_case_run_idx on ai_drill_case (run_id);
create index if not exists ai_drill_case_rule_idx on ai_drill_case (role_id, rule_id);

-- ③ 核对审计（每次 AI 核对可回溯：看到什么事实、给出什么、被判什么）
create table if not exists ai_review_audit (
    id                uuid primary key default gen_random_uuid(),
    tenant_id         uuid,
    mode              text not null default 'live' check (mode in ('drill', 'live')),
    event_id          text,
    role_id           text,
    employee_code     text,
    item_id           text,
    prompt_hash       text,
    answer            text,
    verdict           text check (verdict in ('pass', 'warn', 'block')),
    hits              text[],
    facts_count       integer,
    model             text,
    input_tokens      integer,
    output_tokens     integer,
    created_at        timestamptz not null default now()
);
create index if not exists ai_review_audit_event_idx on ai_review_audit (event_id);
create index if not exists ai_review_audit_role_idx on ai_review_audit (role_id, created_at desc);

comment on table ai_drill_run  is 'P15 能力演练运行摘要（mode 区分演练/真实，与业务表零耦合）';
comment on table ai_drill_case is 'P15 演练单用例结果（三态：ok/empty/nosource/error，只存摘要）';
comment on table ai_review_audit is 'P15 每次 AI 核对的审计留痕（事实数/回答/判定/命中规则）';
