-- リビジョンをサイトの代（sites.created_at）に結びつける。
-- 同じ名前でサイトを作り直しても、前の代のデプロイ・ロールバック・片付けや R2 スナップショットの
-- 接頭辞（sites/<site>/<incarnation>/revisions/<number>/）が新しい代と交差しないようにする。
-- このマイグレーションより前に作られた行は NULL のままになり、配信と片付けでは旧接頭辞として扱う。
ALTER TABLE revisions ADD COLUMN incarnation TEXT;
