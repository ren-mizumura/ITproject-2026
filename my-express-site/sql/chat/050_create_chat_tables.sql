-- ============================================================================
-- リアルタイムチャット機能 テーブル作成用DDL
-- 対象DB: Neon (PostgreSQL)
-- 配置先: my-express-site/sql/chat/050_create_chat_tables.sql
--
-- 適用手順:
--   Neon Console の SQL Editor 等から本ファイルの内容を実行してください。
--   IF NOT EXISTS を指定しているため、再実行しても既存テーブルは破壊されません。
--   ※ 既存の TODO / AI V1 / AI V2 テーブルには一切影響を与えません。
-- ============================================================================

-- 1. チャットメッセージ履歴テーブル
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username TEXT NOT NULL CHECK (char_length(btrim(username)) BETWEEN 1 AND 30),
  comment TEXT NOT NULL CHECK (char_length(btrim(comment)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. アクティブ参加者管理テーブル（マルチインスタンス対応の5名定員管理用）
CREATE TABLE IF NOT EXISTS chat_active_sessions (
  session_id TEXT PRIMARY KEY CHECK (char_length(btrim(session_id)) BETWEEN 16 AND 64),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 期限切れセッション（last_seen_at）の掃除・集計を高速化するインデックス
CREATE INDEX IF NOT EXISTS idx_chat_active_sessions_last_seen_at
  ON chat_active_sessions (last_seen_at);