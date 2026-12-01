/**
 * ============================================================================
 * AI質問機能 モデル層（DBアクセス）
 * 配置先: my-express-site/src/apps/ai/aiModel.ts
 *
 * 役割:
 *   既存の db.ts（PostgreSQL Connection Pool）を再利用し、
 *   Neon 上の ai_messages テーブルに対する履歴取得・原子的登録・全件削除を行う。
 *   ※ ESM 環境のため、相対インポートには .js 拡張子を付与する。
 * ============================================================================
 */

import { pool } from '../../../db.js';

/**
 * 発言者区分（@google/genai SDK の role 仕様および DB の CHECK 制約と統一）
 */
export type AiMessageRole = 'user' | 'model';

/**
 * ai_messages テーブルの 1 レコードを表す型定義
 */
export interface AiMessage {
  id: number;
  role: AiMessageRole;
  content: string;
  created_at: Date;
}

/**
 * ユーザー発言と AI 回答をペアで登録した際の戻り値型
 */
export interface CreatedMessagePair {
  userMessage: AiMessage;
  assistantMessage: AiMessage;
}

/**
 * デフォルトで Gemini API へ渡す直近履歴の上限件数（10往復 = 20メッセージ）
 */
const DEFAULT_RECENT_LIMIT = 20;

/**
 * 会話履歴を全件取得する（画面初期表示用）
 *
 * @returns ID 昇順（時系列順）に並んだメッセージ配列
 */
export const getAllMessages = async (): Promise<AiMessage[]> => {
  try {
    const result = await pool.query<AiMessage>(
      `SELECT id, role, content, created_at
       FROM ai_messages
       ORDER BY id ASC`
    );
    return result.rows;
  } catch (error) {
    console.error('[aiModel] 会話履歴の全件取得に失敗しました:', error);
    throw error;
  }
};

/**
 * 直近の会話履歴を指定件数だけ取得する（Gemini API への文脈提供用）
 *
 * 最新のレコードから降順で limit 件を抽出した後、
 * 会話の時系列（id 昇順）に並べ替えて返却する。
 *
 * @param limit 取得する最大件数（デフォルト: 20件）
 * @returns 時系列昇順に並んだ直近メッセージ配列
 */
export const getRecentMessages = async (
  limit: number = DEFAULT_RECENT_LIMIT
): Promise<AiMessage[]> => {
  // 念のため 1 以上の安全な整数に正規化する
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_RECENT_LIMIT;

  try {
    const result = await pool.query<AiMessage>(
      `SELECT id, role, content, created_at
       FROM (
         SELECT id, role, content, created_at
         FROM ai_messages
         ORDER BY id DESC
         LIMIT $1
       ) AS recent
       ORDER BY id ASC`,
      [safeLimit]
    );
    return result.rows;
  } catch (error) {
    console.error('[aiModel] 直近会話履歴の取得に失敗しました:', error);
    throw error;
  }
};

/**
 * ユーザーの質問と AI の回答を 1 クエリで原子的に 2 行一括登録する
 *
 * 設計方針:
 *   - Neon 向け接続プール（max: 2）の接続専有を防ぐため、
 *     明示的トランザクションではなく単一 INSERT 文で 2 行を一括永続化する。
 *   - Gemini API 呼び出し成功後にのみ実行することで、回答のない孤立データを防ぐ。
 *
 * @param userContent ユーザーの質問本文（トリム済み）
 * @param assistantContent AI の回答本文
 * @returns 登録されたユーザー発言と AI 回答のペア
 */
export const createMessagePair = async (
  userContent: string,
  assistantContent: string
): Promise<CreatedMessagePair> => {
  try {
    const result = await pool.query<AiMessage>(
      `INSERT INTO ai_messages (role, content)
       VALUES ('user', $1), ('model', $2)
       RETURNING id, role, content, created_at`,
      [userContent, assistantContent]
    );

    const userMessage = result.rows.find((row) => row.role === 'user');
    const assistantMessage = result.rows.find((row) => row.role === 'model');

    if (!userMessage || !assistantMessage) {
      throw new Error('メッセージペアの登録結果が不正です');
    }

    return {
      userMessage,
      assistantMessage,
    };
  } catch (error) {
    console.error('[aiModel] メッセージペアの登録に失敗しました:', error);
    throw error;
  }
};

/**
 * 会話履歴を全件削除する（チャット履歴リセット用）
 */
export const deleteAllMessages = async (): Promise<void> => {
  try {
    await pool.query('DELETE FROM ai_messages');
  } catch (error) {
    console.error('[aiModel] 会話履歴の全件削除に失敗しました:', error);
    throw error;
  }
};