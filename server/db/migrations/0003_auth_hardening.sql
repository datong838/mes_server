-- 0003_auth_hardening.sql —— 会话加固（每个分片库执行）
-- 会话加固：刷新令牌轮换与泄露检测（依据 RFC 9700 §4.14 / NIST SP 800-63B）
--
-- 三条设计：
--   ① session_group：一次登录 = 一个会话，access/refresh 都挂在它下面；logout 撤销整组
--   ② parent_hash：refresh 轮换链，记录「我是被哪个 token 换出来的」
--   ③ reuse_detected：旧 refresh 被二次使用 → 判定泄露 → 撤销整个 session_group
--
-- 幂等：可重复执行

BEGIN;

ALTER TABLE auth.auth_session
    ADD COLUMN IF NOT EXISTS session_group  TEXT,
    ADD COLUMN IF NOT EXISTS parent_hash    TEXT,
    ADD COLUMN IF NOT EXISTS revoked_reason TEXT
        CHECK (revoked_reason IS NULL OR revoked_reason IN
               ('logout', 'rotated', 'reuse_detected', 'expired', 'admin'));

-- 存量行（本表此前为空）兜底：自成一组
UPDATE auth.auth_session SET session_group = session_id WHERE session_group IS NULL;
ALTER TABLE auth.auth_session ALTER COLUMN session_group SET NOT NULL;

-- 同一 token 哈希不得重复（防并发签发撞车）
CREATE UNIQUE INDEX IF NOT EXISTS auth_session_hash_uq
    ON auth.auth_session (token_hash);

-- 按会话组撤销（logout / reuse detection 走这条）
CREATE INDEX IF NOT EXISTS auth_session_group_idx
    ON auth.auth_session (session_group, status);

COMMIT;
