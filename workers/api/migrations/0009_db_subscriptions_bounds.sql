-- Database 購読登録の期限切れ自動掃除と、サイト・閲覧者単位の上限管理のための列とインデックス。
-- 既存の行（移行前）は viewer が NULL になるため、NULL 許容で追加する。
ALTER TABLE db_subscriptions ADD COLUMN viewer TEXT;

CREATE INDEX db_subscriptions_expires ON db_subscriptions (expires_at);
CREATE INDEX db_subscriptions_site_expires ON db_subscriptions (site, expires_at);
CREATE INDEX db_subscriptions_site_viewer_expires ON db_subscriptions (site, viewer, expires_at);
