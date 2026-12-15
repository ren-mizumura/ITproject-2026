/**
 * ============================================================================
 * リアルタイムチャット V2 モデル層：ルーム別メッセージ履歴（Neon PostgreSQL）
 * 配置先: my-express-site/src/apps/chat_v2/models/messageModel.ts
 *
 * 役割:
 * - chat_v2_messages テーブルへのルーム単位メッセージ永続化
 * - 入室・復帰時の最新 20 件取得（古い順 → 新しい順の時系列昇順で返却）
 * - ポーリング同期用の afterId 以降差分メッセージ取得（時系列昇順で返却）
 *
 * 参照関係:
 * - ../../../../db.js (pool)
 * - ../chatV2Types.js
 * ============================================================================
 */

import { pool } from '../../../../db.js';
import {
  CHAT_V2_DIFF_LIMIT,
  CHAT_V2_HISTORY_LIMIT,
  type ChatV2Message,
} from '../chatV2Types.js';

/** DB クエリ結果：chat_v2_messages の 1 行 */
interface ChatV2MessageRow {
  id: number;
  room_id: string;
  username: string;
  comment: string;
  created_at: Date;
}

/**
 * DB レコードをクライアント返却用の ChatV2Message 型へ変換する
 */
const toMessage = (row: ChatV2MessageRow): ChatV2Message => ({
  id: Number(row.id),
  roomId: row.room_id,
  username: row.username,
  comment: row.comment,
  createdAt: new Date(row.created_at).toISOString(),
});

/**
 * 指定ルームに新しいメッセージを保存し、採番された ID を含む保存済みレコードを返す
 *
 * @param params.roomId   対象ルームの UUID
 * @param params.username バリデーション済みのユーザー名（1〜30文字）
 * @param params.comment  バリデーション済みのコメント本文（1〜500文字）
 */
export const createMessage = async (params: {
  roomId: string;
  username: string;
  comment: string;
}): Promise<ChatV2Message> => {
  const result = await pool.query<ChatV2MessageRow>(
    `
      INSERT INTO chat_v2_messages (room_id, username, comment)
      VALUES ($1::UUID, $2, $3)
      RETURNING id, room_id, username, comment, created_at;
    `,
    [params.roomId, params.username, params.comment]
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error('メッセージの保存結果を取得できませんでした');
  }

  return toMessage(row);
};

/**
 * 指定ルームの最新 N 件（デフォルト 20 件）のメッセージを
 * 古い順 → 新しい順（id 昇順）で取得する
 *
 * サブクエリで id DESC LIMIT N を抽出してから外側で id ASC に並び替えることで、
 * 複合インデックス (room_id, id DESC) を効率的に利用する。
 *
 * @param roomId 対象ルームの UUID
 * @param limit  取得上限件数（デフォルト: 20）
 */
export const getRecentMessages = async (
  roomId: string,
  limit: number = CHAT_V2_HISTORY_LIMIT
): Promise<ChatV2Message[]> => {
  const result = await pool.query<ChatV2MessageRow>(
    `
      SELECT id, room_id, username, comment, created_at
      FROM (
        SELECT id, room_id, username, comment, created_at
        FROM chat_v2_messages
        WHERE room_id = $1::UUID
        ORDER BY id DESC
        LIMIT $2
      ) AS recent
      ORDER BY id ASC;
    `,
    [roomId, limit]
  );

  return result.rows.map(toMessage);
};

/**
 * 指定ルームで afterId より後に投稿された差分メッセージを
 * 古い順 → 新しい順（id 昇順）で取得する（Vercel 等でのポーリング同期用）
 *
 * @param roomId  対象ルームの UUID
 * @param afterId クライアントが描画済みの最新メッセージ ID
 * @param limit   1回のポーリングで取得する最大件数（デフォルト: 50）
 */
export const getMessagesAfterId = async (
  roomId: string,
  afterId: number,
  limit: number = CHAT_V2_DIFF_LIMIT
): Promise<ChatV2Message[]> => {
  const result = await pool.query<ChatV2MessageRow>(
    `
      SELECT id, room_id, username, comment, created_at
      FROM chat_v2_messages
      WHERE room_id = $1::UUID
        AND id > $2
      ORDER BY id ASC
      LIMIT $3;
    `,
    [roomId, afterId, limit]
  );

  return result.rows.map(toMessage);
};