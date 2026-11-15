-- Database の変更通知の購読の登録表（docs/COST.md）。
-- 書き込みのたびに Room の Durable Object を呼ぶ代わりに、ここに行があるコレクションにだけ通知する。
-- 購読の接続（GET /_yoyou/api/db/:collection の WebSocket）が expires_at を延ばし、接続の寿命は
-- expires_at より前で切る（それより長く生きている購読者はいない）。expires_at を過ぎた行は、
-- 次の書き込みで一度だけ通知して（期限の過ぎた接続を閉じさせて）から消す。
CREATE TABLE db_subscriptions (
  site TEXT NOT NULL REFERENCES sites (name) ON DELETE CASCADE,
  collection TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (site, collection)
);
