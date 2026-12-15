-- ============================================================================
-- リアルタイムチャット V2 テーブル作成用DDL
-- 対象DB: Neon (PostgreSQL)
-- 配置先: my-express-site/sql/chat_v2/060_create_chat_v2_tables.sql
--
-- 適用手順:
-- Neon Console の SQL Editor 等から本ファイルの内容を実行してください。
-- IF NOT EXISTS を指定しているため、再実行しても既存テーブルは破壊されません。
-- ※ 既存の TODO / AI V1 / AI V2 / チャット V1 テーブルには一切影響を与えません。
-- ============================================================================

-- 1. ルーム管理テーブル
CREATE TABLE IF NOT EXISTS chat_v2_rooms (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 50),
  password_hash TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 1 AND 60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ NULL
);

-- 開催中ルームの判定・期限切れ掃除を高速化する部分インデックス
CREATE INDEX IF NOT EXISTS idx_chat_v2_rooms_active
  ON chat_v2_rooms (expires_at)
  WHERE closed_at IS NULL;

-- 2. ルーム席管理テーブル（1タブ=1席、各ルーム最大5席、通信切断時も終了まで保持）
CREATE TABLE IF NOT EXISTS chat_v2_seats (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES chat_v2_rooms(id) ON DELETE CASCADE,
  tab_id TEXT NOT NULL CHECK (char_length(btrim(tab_id)) BETWEEN 16 AND 64),
  seat_token TEXT NOT NULL UNIQUE CHECK (char_length(btrim(seat_token)) BETWEEN 32 AND 128),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  left_at TIMESTAMPTZ NULL
);

-- 同一ルーム×同一タブの有効席の二重発行を DB レベルで防止する部分ユニークインデックス
CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_v2_seats_active_room_tab
  ON chat_v2_seats (room_id, tab_id)
  WHERE left_at IS NULL;

-- ルームごとの有効席数集計を高速化する部分インデックス
CREATE INDEX IF NOT EXISTS idx_chat_v2_seats_room_active
  ON chat_v2_seats (room_id)
  WHERE left_at IS NULL;

-- 1タブ1ルーム制御（移動時の他ルーム有効席解放）を高速化する部分インデックス
CREATE INDEX IF NOT EXISTS idx_chat_v2_seats_tab_active
  ON chat_v2_seats (tab_id)
  WHERE left_at IS NULL;

-- 3. ルーム別メッセージ履歴テーブル
CREATE TABLE IF NOT EXISTS chat_v2_messages (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES chat_v2_rooms(id) ON DELETE CASCADE,
  username TEXT NOT NULL CHECK (char_length(btrim(username)) BETWEEN 1 AND 30),
  comment TEXT NOT NULL CHECK (char_length(btrim(comment)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ルーム別の最新20件取得・afterId差分取得を高速化する複合インデックス
CREATE INDEX IF NOT EXISTS idx_chat_v2_messages_room_id_id
  ON chat_v2_messages (room_id, id DESC);

-- 4. パスワード試行制限テーブル（5回連続失敗で60秒ロック、マルチインスタンス対応）
CREATE TABLE IF NOT EXISTS chat_v2_auth_attempts (
  room_id UUID NOT NULL REFERENCES chat_v2_rooms(id) ON DELETE CASCADE,
  client_key TEXT NOT NULL CHECK (char_length(btrim(client_key)) BETWEEN 1 AND 128),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  locked_until TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, client_key)
);