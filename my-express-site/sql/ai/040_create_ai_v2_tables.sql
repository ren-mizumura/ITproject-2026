-- ============================================================================
-- AI対話アプリ V2 会話管理・メッセージ履歴テーブル作成用DDL
-- 対象DB: Neon (PostgreSQL)
-- 配置先: my-express-site/sql/ai/040_create_ai_v2_tables.sql
--
-- 適用手順:
--   Neon Console の SQL Editor 等から本ファイルの内容を実行してください。
--   IF NOT EXISTS を指定しているため、誤って再実行しても既存テーブルは破壊されません。
--   ※ V1 の ai_messages テーブルには一切影響を与えません。
-- ============================================================================

-- 1. 会話管理テーブル（スレッド親テーブル）
CREATE TABLE IF NOT EXISTS ai_v2_conversations (
  -- 自動採番の会話ID
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- 会話タイトル（手動設定・空白のみ不可・最大100文字）
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),

  -- 会話作成日時（タイムゾーン付きUTC基準）
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- 最終更新日時（作成時およびメッセージ追加時に更新、一覧ソート基準）
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. メッセージ履歴テーブル（スレッド子テーブル）
CREATE TABLE IF NOT EXISTS ai_v2_messages (
  -- 自動採番のメッセージID（会話内の時系列ソート基準）
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- 所属する会話ID（親会話の削除時に紐づくメッセージも連動削除）
  conversation_id INTEGER NOT NULL
    REFERENCES ai_v2_conversations(id) ON DELETE CASCADE,

  -- 発言者区分（@google/genai SDK の contents.role 仕様と統一）
  -- 'user': ユーザーの質問 / 'model': Gemini AI の回答
  role TEXT NOT NULL CHECK (role IN ('user', 'model')),

  -- メッセージ本文（空白文字のみの登録をDBレベルでも防止）
  content TEXT NOT NULL CHECK (char_length(btrim(content)) > 0),

  -- 作成日時（タイムゾーン付きUTC基準）
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. パフォーマンス用インデックス
-- 会話一覧の最終更新日時降順取得を高速化
CREATE INDEX IF NOT EXISTS idx_ai_v2_conversations_updated_at
  ON ai_v2_conversations (updated_at DESC, id DESC);

-- 特定会話の直近履歴取得・全件昇順取得・CASCADE削除を高速化
CREATE INDEX IF NOT EXISTS idx_ai_v2_messages_conversation_id_id
  ON ai_v2_messages (conversation_id, id DESC);