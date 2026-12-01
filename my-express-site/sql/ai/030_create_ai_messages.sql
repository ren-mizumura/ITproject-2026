-- ============================================================================
-- AI質問機能 会話履歴テーブル（ai_messages）作成用DDL
-- 対象DB: Neon (PostgreSQL)
-- 配置先: my-express-site/sql/ai/030_create_ai_messages.sql
--
-- 適用手順:
--   Neon Console の SQL Editor 等から本ファイルの内容を実行してください。
--   IF NOT EXISTS を指定しているため、誤って再実行しても既存テーブルは破壊されません。
-- ============================================================================

CREATE TABLE IF NOT EXISTS ai_messages (
  -- 自動採番ID（時系列の並び順・文脈取得のソート基準として使用）
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- 発言者区分（@google/genai SDK の contents.role 仕様と統一）
  -- 'user': ユーザーの質問 / 'model': Gemini AI の回答
  role TEXT NOT NULL CHECK (role IN ('user', 'model')),

  -- メッセージ本文（空白文字のみの登録をDBレベルでも防止）
  content TEXT NOT NULL CHECK (char_length(btrim(content)) > 0),

  -- 作成日時（タイムゾーン付きUTC基準）
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);