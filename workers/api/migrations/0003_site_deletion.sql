-- サイト削除（DELETE /v1/sites/:site）の途中状態。
-- 削除は D1・R2・Durable Object にまたがり 1 トランザクションでは消せないので、まず deleting_at を立て
-- （以後、配信・プラットフォーム API からは無いサイトとして扱い、デプロイ・共有設定の変更・同名での作成を断る）、
-- R2 と Durable Object の掃除がすべて済んでから行を消す。途中で失敗しても行が残るので、
-- 同じ DELETE をやり直せば続きから掃除できる（名前が空くのは掃除が済んだあとだけ）。
ALTER TABLE sites ADD COLUMN deleting_at TEXT;
