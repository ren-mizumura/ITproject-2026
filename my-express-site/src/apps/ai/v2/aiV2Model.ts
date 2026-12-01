/**
 * ============================================================================
 * AI対話アプリ V2 モデル層（DBアクセス）
 * 配置先: my-express-site/src/apps/ai/v2/aiV2Model.ts
 *
 * 役割:
 *   既存の db.ts（PostgreSQL Connection Pool）を再利用し、
 *   Neon 上の ai_v2_conversations / ai_v2_messages テーブルに対する
 *   会話管理および会話単位のメッセージ履歴 CRUD 処理を担う。
 *
 * 設計方針:
 *   - ESM 環境のため、相対インポートには .js 拡張子を付与する。
 *   - 接続プール上限（max: 2）に配慮し、明示的トランザクションによる接続専有を避け、
 *     単一クエリ（CTE）で原子的かつ高速に永続化する。
 *   - すべてのクエリでパラメータ化クエリを使用し、SQL インジェクションを防止する。
 * ============================================================================
 */

import { pool } from '../../../../db.js';

/**
 * 発言者区分（@google/genai SDK の role 仕様および DB の CHECK 制約と統一）
 */
export type AiV2MessageRole = 'user' | 'model';

/**
 * ai_v2_conversations テーブルの 1 レコードを表す型定義
 */
export interface AiV2Conversation {
  id: number;
  title: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * ai_v2_messages テーブルの 1 レコードを表す型定義
 */
export interface AiV2Message {
  id: number;
  conversation_id: number;
  role: AiV2MessageRole;
  content: string;
  created_at: Date;
}

/**
 * ユーザー発言と AI 回答をペア登録し、親会話の updated_at を更新した際の戻り値型
 */
export interface CreatedAiV2MessagePairResult {
  conversation: AiV2Conversation;
  userMessage: AiV2Message;
  assistantMessage: AiV2Message;
}

/**
 * CTE クエリ返却行の内部型定義
 */
interface InsertedMessageWithConversationRow {
  id: number;
  conversation_id: number;
  role: AiV2MessageRole;
  content: string;
  created_at: Date;
  conversation_title: string;
  conversation_created_at: Date;
  conversation_updated_at: Date;
}

/**
 * デフォルトで Gemini API へ渡す直近履歴の上限件数（10往復 = 20メッセージ）
 */
const DEFAULT_RECENT_LIMIT = 20;

/**
 * 保存済みの会話一覧を最終更新日時降順で全件取得する
 *
 * @returns updated_at DESC, id DESC に並んだ会話配列
 */
export const getAllConversations = async (): Promise<AiV2Conversation[]> => {
  try {
    const result = await pool.query<AiV2Conversation>(
      `SELECT id, title, created_at, updated_at
       FROM ai_v2_conversations
       ORDER BY updated_at DESC, id DESC`
    );
    return result.rows;
  } catch (error) {
    console.error('[aiV2Model] 会話一覧の取得に失敗しました:', error);
    throw error;
  }
};

/**
 * 指定された会話 ID の会話情報を 1 件取得する（存在確認兼用）
 *
 * @param conversationId 取得対象の会話 ID
 * @returns 該当する会話情報（存在しない場合は null）
 */
export const getConversationById = async (
  conversationId: number
): Promise<AiV2Conversation | null> => {
  try {
    const result = await pool.query<AiV2Conversation>(
      `SELECT id, title, created_at, updated_at
       FROM ai_v2_conversations
       WHERE id = $1`,
      [conversationId]
    );
    return result.rows[0] ?? null;
  } catch (error) {
    console.error('[aiV2Model] 会話情報の取得に失敗しました:', error);
    throw error;
  }
};

/**
 * 新しい会話を作成する（手動タイトル設定）
 *
 * @param title トリム済みの会話タイトル（1〜100文字）
 * @returns 作成された会話情報
 */
export const createConversation = async (
  title: string
): Promise<AiV2Conversation> => {
  try {
    const result = await pool.query<AiV2Conversation>(
      `INSERT INTO ai_v2_conversations (title)
       VALUES ($1)
       RETURNING id, title, created_at, updated_at`,
      [title]
    );

    const created = result.rows[0];
    if (!created) {
      throw new Error('会話の作成結果が取得できませんでした');
    }

    return created;
  } catch (error) {
    console.error('[aiV2Model] 会話の作成に失敗しました:', error);
    throw error;
  }
};

/**
 * 指定された会話を物理削除する
 * 外部キー制約（ON DELETE CASCADE）により、紐づくメッセージ履歴も連動削除される
 *
 * @param conversationId 削除対象の会話 ID
 * @returns 削除対象が存在し削除に成功した場合は true、対象不在の場合は false
 */
export const deleteConversation = async (
  conversationId: number
): Promise<boolean> => {
  try {
    const result = await pool.query<{ id: number }>(
      `DELETE FROM ai_v2_conversations
       WHERE id = $1
       RETURNING id`,
      [conversationId]
    );
    return result.rows.length > 0;
  } catch (error) {
    console.error('[aiV2Model] 会話の削除に失敗しました:', error);
    throw error;
  }
};

/**
 * 指定された会話に紐づくメッセージ履歴を時系列昇順で全件取得する
 *
 * @param conversationId 対象の会話 ID
 * @returns id ASC（時系列昇順）に並んだメッセージ配列
 */
export const getMessagesByConversationId = async (
  conversationId: number
): Promise<AiV2Message[]> => {
  try {
    const result = await pool.query<AiV2Message>(
      `SELECT id, conversation_id, role, content, created_at
       FROM ai_v2_messages
       WHERE conversation_id = $1
       ORDER BY id ASC`,
      [conversationId]
    );
    return result.rows;
  } catch (error) {
    console.error('[aiV2Model] 会話メッセージ一覧の取得に失敗しました:', error);
    throw error;
  }
};

/**
 * 指定された会話の直近メッセージ履歴を指定件数だけ取得する（Gemini API への文脈提供用）
 *
 * 当該会話に紐づく最新レコードから降順で limit 件を抽出した後、
 * 会話の時系列（id 昇順）に並べ替えて返却する。
 *
 * @param conversationId 対象の会話 ID
 * @param limit 取得する最大件数（デフォルト: 20件 = 10往復）
 * @returns 時系列昇順に並んだ直近メッセージ配列
 */
export const getRecentMessagesByConversationId = async (
  conversationId: number,
  limit: number = DEFAULT_RECENT_LIMIT
): Promise<AiV2Message[]> => {
  // 1 以上の安全な整数に正規化する
  const safeLimit =
    Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_RECENT_LIMIT;

  try {
    const result = await pool.query<AiV2Message>(
      `SELECT id, conversation_id, role, content, created_at
       FROM (
         SELECT id, conversation_id, role, content, created_at
         FROM ai_v2_messages
         WHERE conversation_id = $1
         ORDER BY id DESC
         LIMIT $2
       ) AS recent
       ORDER BY id ASC`,
      [conversationId, safeLimit]
    );
    return result.rows;
  } catch (error) {
    console.error('[aiV2Model] 直近会話履歴の取得に失敗しました:', error);
    throw error;
  }
};

/**
 * ユーザーの質問と AI の回答を登録し、同時に親会話の updated_at を更新する
 *
 * 設計方針:
 *   - PostgreSQL のデータ変更 CTE により、1 クエリで原子的に実行する。
 *   - Gemini API 呼び出し成功後にのみ実行することで、回答のない孤立データを防ぐ。
 *   - 応答待機中に別操作で対象会話が削除されていた場合、updated_conv が 0 行となるため
 *     メッセージは挿入されず null を返却する（コントローラー側で 404 応答へ変換）。
 *   - VALUES 句に明示的な ::text キャストと sort_order を付与し、
 *     型推論エラー防止および user -> model の ID 採番順序を保証する。
 *
 * @param conversationId 対象の会話 ID
 * @param userContent ユーザーの質問本文（トリム済み）
 * @param assistantContent AI の回答本文
 * @returns 更新後の会話情報と登録メッセージペア（親会話が存在しない場合は null）
 */
export const createMessagePairAndTouchConversation = async (
  conversationId: number,
  userContent: string,
  assistantContent: string
): Promise<CreatedAiV2MessagePairResult | null> => {
  try {
    const result = await pool.query<InsertedMessageWithConversationRow>(
      `WITH updated_conv AS (
         UPDATE ai_v2_conversations
         SET updated_at = NOW()
         WHERE id = $1
         RETURNING id, title, created_at, updated_at
       ),
       inserted_msgs AS (
         INSERT INTO ai_v2_messages (conversation_id, role, content)
         SELECT updated_conv.id, v.role, v.content
         FROM updated_conv
         CROSS JOIN (
           VALUES (1, 'user', $2::text), (2, 'model', $3::text)
         ) AS v(sort_order, role, content)
         ORDER BY v.sort_order ASC
         RETURNING id, conversation_id, role, content, created_at
       )
       SELECT
         m.id,
         m.conversation_id,
         m.role,
         m.content,
         m.created_at,
         c.title AS conversation_title,
         c.created_at AS conversation_created_at,
         c.updated_at AS conversation_updated_at
       FROM inserted_msgs m
       JOIN updated_conv c ON c.id = m.conversation_id
       ORDER BY m.id ASC`,
      [conversationId, userContent, assistantContent]
    );

    // 親会話が存在しなかった（応答待機中に削除された）場合は null を返す
    if (result.rows.length === 0) {
      return null;
    }

    const userRow = result.rows.find((row) => row.role === 'user');
    const assistantRow = result.rows.find((row) => row.role === 'model');

    if (!userRow || !assistantRow) {
      throw new Error('メッセージペアの登録結果が不正です');
    }

    const conversation: AiV2Conversation = {
      id: userRow.conversation_id,
      title: userRow.conversation_title,
      created_at: userRow.conversation_created_at,
      updated_at: userRow.conversation_updated_at,
    };

    const userMessage: AiV2Message = {
      id: userRow.id,
      conversation_id: userRow.conversation_id,
      role: userRow.role,
      content: userRow.content,
      created_at: userRow.created_at,
    };

    const assistantMessage: AiV2Message = {
      id: assistantRow.id,
      conversation_id: assistantRow.conversation_id,
      role: assistantRow.role,
      content: assistantRow.content,
      created_at: assistantRow.created_at,
    };

    return {
      conversation,
      userMessage,
      assistantMessage,
    };
  } catch (error) {
    console.error('[aiV2Model] メッセージペアの登録と会話更新に失敗しました:', error);
    throw error;
  }
};