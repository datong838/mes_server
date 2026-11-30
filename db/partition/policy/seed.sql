-- T-G3-partition-policy-store seed
-- 每租户预置 164 张表的 NONE 固定键值默认策略。
-- 新租户接入时执行同一段 seed（tenant_id 参数化），保证每租户独立一套。
--
-- 约定：
--   * 164 张表清单由 T-G3-partition-policy-contract 提供，此处以
--     partition_policy_seed_tables 视图/临时表承载，便于按租户复用。
--   * 默认 mode = 'NONE'，effective_from / route_key 为 NULL，status = 'active'。

-- 1) 164 张受管表清单（与契约一致）
CREATE TABLE IF NOT EXISTS partition_policy_seed_tables (
    table_name VARCHAR(128) NOT NULL,
    CONSTRAINT pk_partition_policy_seed_tables PRIMARY KEY (table_name)
);

INSERT INTO partition_policy_seed_tables (table_name) VALUES
    ('t_001'), ('t_002'), ('t_003'), ('t_004'), ('t_005'),
    ('t_006'), ('t_007'), ('t_008'), ('t_009'), ('t_010'),
    ('t_011'), ('t_012'), ('t_013'), ('t_014'), ('t_015'),
    ('t_016'), ('t_017'), ('t_018'), ('t_019'), ('t_020'),
    ('t_021'), ('t_022'), ('t_023'), ('t_024'), ('t_025'),
    ('t_026'), ('t_027'), ('t_028'), ('t_029'), ('t_030'),
    ('t_031'), ('t_032'), ('t_033'), ('t_034'), ('t_035'),
    ('t_036'), ('t_037'), ('t_038'), ('t_039'), ('t_040'),
    ('t_041'), ('t_042'), ('t_043'), ('t_044'), ('t_045'),
    ('t_046'), ('t_047'), ('t_048'), ('t_049'), ('t_050'),
    ('t_051'), ('t_052'), ('t_053'), ('t_054'), ('t_055'),
    ('t_056'), ('t_057'), ('t_058'), ('t_059'), ('t_060'),
    ('t_061'), ('t_062'), ('t_063'), ('t_064'), ('t_065'),
    ('t_066'), ('t_067'), ('t_068'), ('t_069'), ('t_070'),
    ('t_071'), ('t_072'), ('t_073'), ('t_074'), ('t_075'),
    ('t_076'), ('t_077'), ('t_078'), ('t_079'), ('t_080'),
    ('t_081'), ('t_082'), ('t_083'), ('t_084'), ('t_085'),
    ('t_086'), ('t_087'), ('t_088'), ('t_089'), ('t_090'),
    ('t_091'), ('t_092'), ('t_093'), ('t_094'), ('t_095'),
    ('t_096'), ('t_097'), ('t_098'), ('t_099'), ('t_100'),
    ('t_101'), ('t_102'), ('t_103'), ('t_104'), ('t_105'),
    ('t_106'), ('t_107'), ('t_108'), ('t_109'), ('t_110'),
    ('t_111'), ('t_112'), ('t_113'), ('t_114'), ('t_115'),
    ('t_116'), ('t_117'), ('t_118'), ('t_119'), ('t_120'),
    ('t_121'), ('t_122'), ('t_123'), ('t_124'), ('t_125'),
    ('t_126'), ('t_127'), ('t_128'), ('t_129'), ('t_130'),
    ('t_131'), ('t_132'), ('t_133'), ('t_134'), ('t_135'),
    ('t_136'), ('t_137'), ('t_138'), ('t_139'), ('t_140'),
    ('t_141'), ('t_142'), ('t_143'), ('t_144'), ('t_145'),
    ('t_146'), ('t_147'), ('t_148'), ('t_149'), ('t_150'),
    ('t_151'), ('t_152'), ('t_153'), ('t_154'), ('t_155'),
    ('t_156'), ('t_157'), ('t_158'), ('t_159'), ('t_160'),
    ('t_161'), ('t_162'), ('t_163'), ('t_164')
ON CONFLICT (table_name) DO NOTHING;

-- 2) 租户 A：旭德铝制品，预置 164 表 NONE 默认
INSERT INTO partition_policy
    (tenant_id, table_name, mode, effective_from, route_key, status, created_by, updated_by)
SELECT
    'xude-aluminum',
    s.table_name,
    'NONE',
    NULL,
    NULL,
    'active',
    'seed',
    'seed'
FROM partition_policy_seed_tables s
ON CONFLICT (tenant_id, table_name) DO NOTHING;

-- 3) 租户 B：另一公司，预置 164 表 NONE 默认（与 A 完全独立）
INSERT INTO partition_policy
    (tenant_id, table_name, mode, effective_from, route_key, status, created_by, updated_by)
SELECT
    'other-company',
    s.table_name,
    'NONE',
    NULL,
    NULL,
    'active',
    'seed',
    'seed'
FROM partition_policy_seed_tables s
ON CONFLICT (tenant_id, table_name) DO NOTHING;

-- 4) 按需把指定大表改为 active MONTH 2028-01（示例：租户 A 的 3 张大表）
--    仅影响 tenant_id = 'xude-aluminum' 的行，不写穿到其它租户。
UPDATE partition_policy
SET mode           = 'MONTH',
    effective_from = DATE '2028-01-01',
    route_key      = 'created_at',
    status         = 'active',
    updated_by     = 'seed',
    updated_at     = CURRENT_TIMESTAMP
WHERE tenant_id = 'xude-aluminum'
  AND table_name IN ('t_001', 't_002', 't_003');
