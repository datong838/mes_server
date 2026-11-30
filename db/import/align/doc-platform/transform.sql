-- T-X2-doc-platform: 文档平台域 24 表 老库(legacy) -> 新库(doc_platform) 迁移脚本
-- 依赖: T-X0-mapper 半自动字段映射生成器输出
-- 说明:
--   1) 所有表均从 legacy.<table> 读取, 写入 doc_platform.<table>
--   2) 主键统一重生为 UUID (gen_random_uuid()), 旧 id 保留在 legacy_id 列用于回溯
--   3) 码值归一: 见各表 *_code 列的 CASE 映射, 与 字段映射台账.csv 一一对应
--   4) 脚本幂等: 使用 ON CONFLICT (legacy_id) DO UPDATE

BEGIN;

CREATE SCHEMA IF NOT EXISTS doc_platform;

-- ============================================================
-- 1. doc_library 文档库
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_library (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  name          TEXT NOT NULL,
  library_type  TEXT NOT NULL DEFAULT 'general',
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_library (legacy_id, tenant_id, name, library_type, status, created_at, updated_at)
SELECT
  l.id,
  l.tenant_uuid,
  COALESCE(NULLIF(btrim(l.lib_name), ''), '未命名文档库'),
  CASE lower(COALESCE(l.lib_type, ''))
    WHEN '0' THEN 'general'
    WHEN '1' THEN 'knowledge'
    WHEN '2' THEN 'archive'
    WHEN 'general' THEN 'general'
    WHEN 'knowledge' THEN 'knowledge'
    WHEN 'archive' THEN 'archive'
    ELSE 'general'
  END,
  CASE lower(COALESCE(l.status, ''))
    WHEN '1' THEN 'active'
    WHEN '0' THEN 'disabled'
    WHEN 'active' THEN 'active'
    WHEN 'disabled' THEN 'disabled'
    ELSE 'active'
  END,
  COALESCE(l.create_time, now()),
  COALESCE(l.update_time, l.create_time, now())
FROM legacy.doc_library l
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  name = EXCLUDED.name,
  library_type = EXCLUDED.library_type,
  status = EXCLUDED.status,
  updated_at = EXCLUDED.updated_at;

-- ============================================================
-- 2. doc_folder 文档目录
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_folder (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  library_id    UUID NOT NULL REFERENCES doc_platform.doc_library(id),
  parent_id     UUID NULL REFERENCES doc_platform.doc_folder(id),
  name          TEXT NOT NULL,
  sort_no       INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_folder (legacy_id, library_id, name, sort_no, created_at)
SELECT
  f.id,
  lib.id,
  COALESCE(NULLIF(btrim(f.folder_name), ''), '未命名目录'),
  COALESCE(f.sort_no, 0),
  COALESCE(f.create_time, now())
FROM legacy.doc_folder f
JOIN doc_platform.doc_library lib ON lib.legacy_id = f.library_id
ON CONFLICT (legacy_id) DO UPDATE SET
  library_id = EXCLUDED.library_id,
  name = EXCLUDED.name,
  sort_no = EXCLUDED.sort_no;

-- 目录父子关系二次回填 (避免自引用插入顺序问题)
UPDATE doc_platform.doc_folder c
SET parent_id = p.id
FROM legacy.doc_folder lf
JOIN doc_platform.doc_folder p ON p.legacy_id = lf.parent_id
WHERE c.legacy_id = lf.id AND lf.parent_id IS NOT NULL;

-- ============================================================
-- 3. doc_file 文档主表
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_file (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  library_id    UUID NOT NULL REFERENCES doc_platform.doc_library(id),
  folder_id     UUID NULL REFERENCES doc_platform.doc_folder(id),
  title         TEXT NOT NULL,
  file_ext      TEXT NOT NULL DEFAULT '',
  size_bytes    BIGINT NOT NULL DEFAULT 0,
  storage_key   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'draft',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_file (legacy_id, library_id, folder_id, title, file_ext, size_bytes, storage_key, status, created_at, updated_at)
SELECT
  d.id,
  lib.id,
  fld.id,
  COALESCE(NULLIF(btrim(d.doc_title), ''), '未命名文档'),
  lower(COALESCE(d.file_type, '')),
  COALESCE(d.file_size, 0),
  COALESCE(d.store_path, ''),
  CASE lower(COALESCE(d.doc_status, ''))
    WHEN '0' THEN 'draft'
    WHEN '1' THEN 'published'
    WHEN '2' THEN 'archived'
    WHEN '3' THEN 'deleted'
    WHEN 'draft' THEN 'draft'
    WHEN 'published' THEN 'published'
    WHEN 'archived' THEN 'archived'
    WHEN 'deleted' THEN 'deleted'
    ELSE 'draft'
  END,
  COALESCE(d.create_time, now()),
  COALESCE(d.update_time, d.create_time, now())
FROM legacy.doc_file d
JOIN doc_platform.doc_library lib ON lib.legacy_id = d.library_id
LEFT JOIN doc_platform.doc_folder fld ON fld.legacy_id = d.folder_id
ON CONFLICT (legacy_id) DO UPDATE SET
  library_id = EXCLUDED.library_id,
  folder_id = EXCLUDED.folder_id,
  title = EXCLUDED.title,
  file_ext = EXCLUDED.file_ext,
  size_bytes = EXCLUDED.size_bytes,
  storage_key = EXCLUDED.storage_key,
  status = EXCLUDED.status,
  updated_at = EXCLUDED.updated_at;

-- ============================================================
-- 4. doc_version 文档版本
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_version (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  version_no    INTEGER NOT NULL DEFAULT 1,
  storage_key   TEXT NOT NULL DEFAULT '',
  size_bytes    BIGINT NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_version (legacy_id, file_id, version_no, storage_key, size_bytes, created_at)
SELECT
  v.id,
  f.id,
  COALESCE(v.version_no, 1),
  COALESCE(v.store_path, ''),
  COALESCE(v.file_size, 0),
  COALESCE(v.create_time, now())
FROM legacy.doc_version v
JOIN doc_platform.doc_file f ON f.legacy_id = v.doc_id
ON CONFLICT (legacy_id) DO UPDATE SET
  file_id = EXCLUDED.file_id,
  version_no = EXCLUDED.version_no,
  storage_key = EXCLUDED.storage_key,
  size_bytes = EXCLUDED.size_bytes;

-- ============================================================
-- 5. doc_tag 标签
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_tag (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  name          TEXT NOT NULL,
  color         TEXT NOT NULL DEFAULT '#999999',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_tag (legacy_id, tenant_id, name, color, created_at)
SELECT
  t.id,
  t.tenant_uuid,
  COALESCE(NULLIF(btrim(t.tag_name), ''), '未命名标签'),
  COALESCE(NULLIF(btrim(t.tag_color), ''), '#999999'),
  COALESCE(t.create_time, now())
FROM legacy.doc_tag t
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  name = EXCLUDED.name,
  color = EXCLUDED.color;

-- ============================================================
-- 6. doc_file_tag 文档-标签关联
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_file_tag (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  tag_id        UUID NOT NULL REFERENCES doc_platform.doc_tag(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (file_id, tag_id)
);

INSERT INTO doc_platform.doc_file_tag (legacy_id, file_id, tag_id, created_at)
SELECT
  ft.id,
  f.id,
  t.id,
  COALESCE(ft.create_time, now())
FROM legacy.doc_file_tag ft
JOIN doc_platform.doc_file f ON f.legacy_id = ft.doc_id
JOIN doc_platform.doc_tag t ON t.legacy_id = ft.tag_id
ON CONFLICT (legacy_id) DO NOTHING;

-- ============================================================
-- 7. doc_acl 文档权限
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_acl (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  subject_type  TEXT NOT NULL DEFAULT 'user',
  subject_id    UUID NOT NULL,
  permission    TEXT NOT NULL DEFAULT 'read',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_acl (legacy_id, file_id, subject_type, subject_id, permission, created_at)
SELECT
  a.id,
  f.id,
  CASE lower(COALESCE(a.subject_type, ''))
    WHEN '0' THEN 'user'
    WHEN '1' THEN 'role'
    WHEN '2' THEN 'dept'
    WHEN 'user' THEN 'user'
    WHEN 'role' THEN 'role'
    WHEN 'dept' THEN 'dept'
    ELSE 'user'
  END,
  a.subject_uuid,
  CASE lower(COALESCE(a.perm_code, ''))
    WHEN '0' THEN 'read'
    WHEN '1' THEN 'write'
    WHEN '2' THEN 'admin'
    WHEN 'read' THEN 'read'
    WHEN 'write' THEN 'write'
    WHEN 'admin' THEN 'admin'
    ELSE 'read'
  END,
  COALESCE(a.create_time, now())
FROM legacy.doc_acl a
JOIN doc_platform.doc_file f ON f.legacy_id = a.doc_id
ON CONFLICT (legacy_id) DO UPDATE SET
  file_id = EXCLUDED.file_id,
  subject_type = EXCLUDED.subject_type,
  subject_id = EXCLUDED.subject_id,
  permission = EXCLUDED.permission;

-- ============================================================
-- 8. doc_comment 文档评论
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_comment (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  parent_id     UUID NULL REFERENCES doc_platform.doc_comment(id),
  author_id     UUID NOT NULL,
  content       TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_comment (legacy_id, file_id, author_id, content, created_at)
SELECT
  c.id,
  f.id,
  c.user_uuid,
  COALESCE(c.content, ''),
  COALESCE(c.create_time, now())
FROM legacy.doc_comment c
JOIN doc_platform.doc_file f ON f.legacy_id = c.doc_id
ON CONFLICT (legacy_id) DO UPDATE SET
  file_id = EXCLUDED.file_id,
  author_id = EXCLUDED.author_id,
  content = EXCLUDED.content;

UPDATE doc_platform.doc_comment ch
SET parent_id = p.id
FROM legacy.doc_comment lc
JOIN doc_platform.doc_comment p ON p.legacy_id = lc.parent_id
WHERE ch.legacy_id = lc.id AND lc.parent_id IS NOT NULL;

-- ============================================================
-- 9. doc_share 分享链接
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_share (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  token         TEXT NOT NULL,
  expire_at     TIMESTAMPTZ NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_share (legacy_id, file_id, token, expire_at, created_at)
SELECT
  s.id,
  f.id,
  COALESCE(NULLIF(btrim(s.share_token), ''), md5(s.id::text)),
  s.expire_time,
  COALESCE(s.create_time, now())
FROM legacy.doc_share s
JOIN doc_platform.doc_file f ON f.legacy_id = s.doc_id
ON CONFLICT (legacy_id) DO UPDATE SET
  file_id = EXCLUDED.file_id,
  token = EXCLUDED.token,
  expire_at = EXCLUDED.expire_at;

-- ============================================================
-- 10. doc_download_log 下载日志
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_download_log (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  user_id       UUID NOT NULL,
  ip            TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_download_log (legacy_id, file_id, user_id, ip, created_at)
SELECT
  g.id,
  f.id,
  g.user_uuid,
  COALESCE(g.client_ip, ''),
  COALESCE(g.create_time, now())
FROM legacy.doc_download_log g
JOIN doc_platform.doc_file f ON f.legacy_id = g.doc_id
ON CONFLICT (legacy_id) DO NOTHING;

-- ============================================================
-- 11. doc_view_log 浏览日志
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_view_log (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  user_id       UUID NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_view_log (legacy_id, file_id, user_id, created_at)
SELECT
  v.id,
  f.id,
  v.user_uuid,
  COALESCE(v.create_time, now())
FROM legacy.doc_view_log v
JOIN doc_platform.doc_file f ON f.legacy_id = v.doc_id
ON CONFLICT (legacy_id) DO NOTHING;

-- ============================================================
-- 12. doc_category 分类
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_category (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  name          TEXT NOT NULL,
  parent_id     UUID NULL REFERENCES doc_platform.doc_category(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_category (legacy_id, tenant_id, name, created_at)
SELECT
  c.id,
  c.tenant_uuid,
  COALESCE(NULLIF(btrim(c.cat_name), ''), '未命名分类'),
  COALESCE(c.create_time, now())
FROM legacy.doc_category c
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  name = EXCLUDED.name;

UPDATE doc_platform.doc_category ch
SET parent_id = p.id
FROM legacy.doc_category lc
JOIN doc_platform.doc_category p ON p.legacy_id = lc.parent_id
WHERE ch.legacy_id = lc.id AND lc.parent_id IS NOT NULL;

-- ============================================================
-- 13. doc_category_file 分类-文档关联
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_category_file (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  category_id   UUID NOT NULL REFERENCES doc_platform.doc_category(id),
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  UNIQUE (category_id, file_id)
);

INSERT INTO doc_platform.doc_category_file (legacy_id, category_id, file_id)
SELECT
  cf.id,
  c.id,
  f.id
FROM legacy.doc_category_file cf
JOIN doc_platform.doc_category c ON c.legacy_id = cf.cat_id
JOIN doc_platform.doc_file f ON f.legacy_id = cf.doc_id
ON CONFLICT (legacy_id) DO NOTHING;

-- ============================================================
-- 14. doc_template 文档模板
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_template (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  name          TEXT NOT NULL,
  content       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_template (legacy_id, tenant_id, name, content, status, created_at)
SELECT
  t.id,
  t.tenant_uuid,
  COALESCE(NULLIF(btrim(t.tpl_name), ''), '未命名模板'),
  COALESCE(t.tpl_content, ''),
  CASE lower(COALESCE(t.status, ''))
    WHEN '1' THEN 'active'
    WHEN '0' THEN 'disabled'
    WHEN 'active' THEN 'active'
    WHEN 'disabled' THEN 'disabled'
    ELSE 'active'
  END,
  COALESCE(t.create_time, now())
FROM legacy.doc_template t
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  name = EXCLUDED.name,
  content = EXCLUDED.content,
  status = EXCLUDED.status;

-- ============================================================
-- 15. doc_workflow 审批流
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_workflow (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  state         TEXT NOT NULL DEFAULT 'pending',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_workflow (legacy_id, file_id, state, created_at)
SELECT
  w.id,
  f.id,
  CASE lower(COALESCE(w.wf_state, ''))
    WHEN '0' THEN 'pending'
    WHEN '1' THEN 'approved'
    WHEN '2' THEN 'rejected'
    WHEN 'pending' THEN 'pending'
    WHEN 'approved' THEN 'approved'
    WHEN 'rejected' THEN 'rejected'
    ELSE 'pending'
  END,
  COALESCE(w.create_time, now())
FROM legacy.doc_workflow w
JOIN doc_platform.doc_file f ON f.legacy_id = w.doc_id
ON CONFLICT (legacy_id) DO UPDATE SET
  file_id = EXCLUDED.file_id,
  state = EXCLUDED.state;

-- ============================================================
-- 16. doc_workflow_step 审批步骤
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_workflow_step (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  workflow_id   UUID NOT NULL REFERENCES doc_platform.doc_workflow(id),
  step_no       INTEGER NOT NULL DEFAULT 1,
  approver_id   UUID NOT NULL,
  state         TEXT NOT NULL DEFAULT 'pending',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_workflow_step (legacy_id, workflow_id, step_no, approver_id, state, created_at)
SELECT
  s.id,
  w.id,
  COALESCE(s.step_no, 1),
  s.approver_uuid,
  CASE lower(COALESCE(s.step_state, ''))
    WHEN '0' THEN 'pending'
    WHEN '1' THEN 'approved'
    WHEN '2' THEN 'rejected'
    WHEN 'pending' THEN 'pending'
    WHEN 'approved' THEN 'approved'
    WHEN 'rejected' THEN 'rejected'
    ELSE 'pending'
  END,
  COALESCE(s.create_time, now())
FROM legacy.doc_workflow_step s
JOIN doc_platform.doc_workflow w ON w.legacy_id = s.wf_id
ON CONFLICT (legacy_id) DO UPDATE SET
  workflow_id = EXCLUDED.workflow_id,
  step_no = EXCLUDED.step_no,
  approver_id = EXCLUDED.approver_id,
  state = EXCLUDED.state;

-- ============================================================
-- 17. doc_audit_log 审计日志
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_audit_log (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  actor_id      UUID NOT NULL,
  action        TEXT NOT NULL DEFAULT '',
  target_id     UUID NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_audit_log (legacy_id, tenant_id, actor_id, action, created_at)
SELECT
  a.id,
  a.tenant_uuid,
  a.actor_uuid,
  COALESCE(a.action_code, ''),
  COALESCE(a.create_time, now())
FROM legacy.doc_audit_log a
ON CONFLICT (legacy_id) DO NOTHING;

-- ============================================================
-- 18. doc_favorite 收藏
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_favorite (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  user_id       UUID NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (file_id, user_id)
);

INSERT INTO doc_platform.doc_favorite (legacy_id, file_id, user_id, created_at)
SELECT
  fv.id,
  f.id,
  fv.user_uuid,
  COALESCE(fv.create_time, now())
FROM legacy.doc_favorite fv
JOIN doc_platform.doc_file f ON f.legacy_id = fv.doc_id
ON CONFLICT (legacy_id) DO NOTHING;

-- ============================================================
-- 19. doc_recycle 回收站
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_recycle (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  deleted_by    UUID NOT NULL,
  deleted_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_recycle (legacy_id, file_id, deleted_by, deleted_at)
SELECT
  r.id,
  f.id,
  r.user_uuid,
  COALESCE(r.delete_time, now())
FROM legacy.doc_recycle r
JOIN doc_platform.doc_file f ON f.legacy_id = r.doc_id
ON CONFLICT (legacy_id) DO NOTHING;

-- ============================================================
-- 20. doc_watermark 水印配置
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_watermark (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  enabled       BOOLEAN NOT NULL DEFAULT false,
  text          TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_watermark (legacy_id, tenant_id, enabled, text, created_at)
SELECT
  w.id,
  w.tenant_uuid,
  CASE lower(COALESCE(w.enable_flag, '0'))
    WHEN '1' THEN true
    WHEN 'true' THEN true
    WHEN 'y' THEN true
    ELSE false
  END,
  COALESCE(w.wm_text, ''),
  COALESCE(w.create_time, now())
FROM legacy.doc_watermark w
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  enabled = EXCLUDED.enabled,
  text = EXCLUDED.text;

-- ============================================================
-- 21. doc_storage 存储配置
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_storage (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  provider      TEXT NOT NULL DEFAULT 'local',
  bucket        TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_storage (legacy_id, tenant_id, provider, bucket, created_at)
SELECT
  s.id,
  s.tenant_uuid,
  CASE lower(COALESCE(s.provider_code, ''))
    WHEN '0' THEN 'local'
    WHEN '1' THEN 'oss'
    WHEN '2' THEN 's3'
    WHEN 'local' THEN 'local'
    WHEN 'oss' THEN 'oss'
    WHEN 's3' THEN 's3'
    ELSE 'local'
  END,
  COALESCE(s.bucket_name, ''),
  COALESCE(s.create_time, now())
FROM legacy.doc_storage s
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  provider = EXCLUDED.provider,
  bucket = EXCLUDED.bucket;

-- ============================================================
-- 22. doc_notify 通知配置
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_notify (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  channel       TEXT NOT NULL DEFAULT 'email',
  enabled       BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_notify (legacy_id, tenant_id, channel, enabled, created_at)
SELECT
  n.id,
  n.tenant_uuid,
  CASE lower(COALESCE(n.channel_code, ''))
    WHEN '0' THEN 'email'
    WHEN '1' THEN 'sms'
    WHEN '2' THEN 'im'
    WHEN 'email' THEN 'email'
    WHEN 'sms' THEN 'sms'
    WHEN 'im' THEN 'im'
    ELSE 'email'
  END,
  CASE lower(COALESCE(n.enable_flag, '0'))
    WHEN '1' THEN true
    WHEN 'true' THEN true
    ELSE false
  END,
  COALESCE(n.create_time, now())
FROM legacy.doc_notify n
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  channel = EXCLUDED.channel,
  enabled = EXCLUDED.enabled;

-- ============================================================
-- 23. doc_search_index 检索索引
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_search_index (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  file_id       UUID NOT NULL REFERENCES doc_platform.doc_file(id),
  keywords      TEXT NOT NULL DEFAULT '',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_search_index (legacy_id, file_id, keywords, updated_at)
SELECT
  i.id,
  f.id,
  COALESCE(i.keywords, ''),
  COALESCE(i.update_time, now())
FROM legacy.doc_search_index i
JOIN doc_platform.doc_file f ON f.legacy_id = i.doc_id
ON CONFLICT (legacy_id) DO UPDATE SET
  file_id = EXCLUDED.file_id,
  keywords = EXCLUDED.keywords,
  updated_at = EXCLUDED.updated_at;

-- ============================================================
-- 24. doc_setting 文档域设置
-- ============================================================
CREATE TABLE IF NOT EXISTS doc_platform.doc_setting (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id     BIGINT NOT NULL UNIQUE,
  tenant_id     UUID NOT NULL,
  setting_key   TEXT NOT NULL,
  setting_value TEXT NOT NULL DEFAULT '',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO doc_platform.doc_setting (legacy_id, tenant_id, setting_key, setting_value, updated_at)
SELECT
  s.id,
  s.tenant_uuid,
  COALESCE(NULLIF(btrim(s.setting_key), ''), 'unknown'),
  COALESCE(s.setting_value, ''),
  COALESCE(s.update_time, now())
FROM legacy.doc_setting s
ON CONFLICT (legacy_id) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  setting_key = EXCLUDED.setting_key,
  setting_value = EXCLUDED.setting_value,
  updated_at = EXCLUDED.updated_at;

COMMIT;
