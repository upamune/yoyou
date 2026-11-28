-- 管理セッションの発行レート制限・同時セッション数上限・セッション監査ログの保持上限向け索引。
CREATE INDEX tokens_session_owner_created
  ON tokens (kind, owner_email, created_at);

CREATE INDEX audit_log_action_id
  ON audit_log (action, id);

CREATE INDEX audit_log_action_at
  ON audit_log (action, at);
