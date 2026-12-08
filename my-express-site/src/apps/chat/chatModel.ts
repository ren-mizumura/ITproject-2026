/**
 * ============================================================================
 * リアルタイムチャット機能 モデル層（Neon PostgreSQL）
 * 配置先: my-express-site/src/apps/chat/chatModel.ts
 *
 * 役割:
 *   - chat_messages テーブルへのメッセージ保存・履歴取得・差分取得
 *   - chat_active_sessions テーブルを用いたマルチインスタンス対応の5名定員制御
 *   - 既存の db.ts (pool: max 2) を再利用し、単一クエリで原子的に処理する
 * ============================================================================
 */

import { pool } from '../../../db.js';

/** チャットルームの同時参加上限人数 */
export const CHAT_MAX_CAPACITY = 5;

/** アクティブセッションの有効期限（秒）: Heartbeat 15秒間隔に対する余裕 */
export const CHAT_SESSION_TTL_SECONDS = 45;

/** 初期表示・再接続時に取得する最新メッセージ件数 */
export const CHAT_HISTORY_LIMIT = 20;

/** ポーリング差分取得時の最大取得件数 */
export const CHAT_DIFF_LIMIT = 50;

/** 定員判定の排他制御用 PostgreSQL アドバイザリロックキー（任意の一意整数） */
const CHAT_ROOM_LOCK_KEY = 777001;

/** チャットメッセージ 1 件の型定義 */
export interface ChatMessage {
  id: number;
  username: string;
  comment: string;
  created_at: Date;
}

/** ルーム入室・Heartbeat 結果の型定義 */
export interface JoinRoomResult {
  joined: boolean;
  activeCount: number;
  maxCapacity: number;
}

/**
 * 原子的ルーム入室 / Heartbeat 更新処理
 *
 * 1 つの SQL 文の中でトランザクションレベルのアドバイザリロックを取得し、
 * 「期限切れセッション掃除 → 現在の有効人数集計 → 定員内または既参加なら登録/更新」
 * を一括実行することで、同時アクセス時の 6 人目すり抜け（レースコンディション）を防ぐ。
 *
 * @param sessionId クライアント固有のセッションID
 * @param maxCapacity ルーム定員（デフォルト: 5）
 * @param ttlSeconds セッション有効期限（デフォルト: 45秒）
 */
export const joinRoomAtomically = async (
  sessionId: string,
  maxCapacity: number = CHAT_MAX_CAPACITY,
  ttlSeconds: number = CHAT_SESSION_TTL_SECONDS
): Promise<JoinRoomResult> => {
  const query = `
    WITH lock_room AS (
      SELECT pg_advisory_xact_lock($4) AS locked
    ),
    expired_cleanup AS (
      -- 自分以外の期限切れセッションを掃除する
      -- （自分自身が期限切れ行として残っていた場合の ON CONFLICT 競合を防ぐため session_id <> $1）
      DELETE FROM chat_active_sessions
      WHERE last_seen_at < NOW() - make_interval(secs => $3)
        AND session_id <> $1
        AND EXISTS (SELECT 1 FROM lock_room)
      RETURNING session_id
    ),
    current_active AS (
      SELECT session_id
      FROM chat_active_sessions
      WHERE last_seen_at >= NOW() - make_interval(secs => $3)
        AND EXISTS (SELECT 1 FROM lock_room)
    ),
    stats AS (
      SELECT
        COUNT(*)::INTEGER AS active_count,
        COALESCE(BOOL_OR(session_id = $1), FALSE) AS already_joined
      FROM current_active
    ),
    upsert_session AS (
      INSERT INTO chat_active_sessions (session_id, joined_at, last_seen_at)
      SELECT $1, NOW(), NOW()
      FROM stats
      WHERE stats.already_joined = TRUE
         OR stats.active_count < $2
      ON CONFLICT (session_id) DO UPDATE
        SET last_seen_at = NOW()
      RETURNING session_id
    )
    SELECT
      EXISTS (SELECT 1 FROM upsert_session) AS joined,
      CASE
        WHEN EXISTS (SELECT 1 FROM upsert_session) AND stats.already_joined = FALSE
          THEN stats.active_count + 1
        ELSE stats.active_count
      END AS active_count
    FROM stats;
  `;

  const result = await pool.query<{ joined: boolean; active_count: number }>(query, [
    sessionId,
    maxCapacity,
    ttlSeconds,
    CHAT_ROOM_LOCK_KEY,
  ]);

  const row = result.rows[0];
  return {
    joined: Boolean(row?.joined),
    activeCount: Number(row?.active_count ?? 0),
    maxCapacity,
  };
};

/**
 * 指定セッションが有効な参加者か確認し、有効であれば最終生存日時を更新する
 * （メッセージ投稿時の未入室・不正クライアント拒否用）
 */
export const touchActiveSession = async (
  sessionId: string,
  ttlSeconds: number = CHAT_SESSION_TTL_SECONDS
): Promise<boolean> => {
  const result = await pool.query<{ session_id: string }>(
    `
      UPDATE chat_active_sessions
      SET last_seen_at = NOW()
      WHERE session_id = $1
        AND last_seen_at >= NOW() - make_interval(secs => $2)
      RETURNING session_id;
    `,
    [sessionId, ttlSeconds]
  );

  return (result.rowCount ?? 0) > 0;
};

/**
 * ルームから離脱し、残りの有効アクティブ参加者数を返す
 */
export const leaveRoom = async (
  sessionId: string,
  ttlSeconds: number = CHAT_SESSION_TTL_SECONDS
): Promise<number> => {
  const result = await pool.query<{ active_count: number }>(
    `
      WITH lock_room AS (
        SELECT pg_advisory_xact_lock($3) AS locked
      ),
      removed AS (
        DELETE FROM chat_active_sessions
        WHERE (session_id = $1 OR last_seen_at < NOW() - make_interval(secs => $2))
          AND EXISTS (SELECT 1 FROM lock_room)
        RETURNING session_id
      )
      SELECT COUNT(*)::INTEGER AS active_count
      FROM chat_active_sessions
      WHERE session_id <> $1
        AND last_seen_at >= NOW() - make_interval(secs => $2)
        AND EXISTS (SELECT 1 FROM lock_room);
    `,
    [sessionId, ttlSeconds, CHAT_ROOM_LOCK_KEY]
  );

  return Number(result.rows[0]?.active_count ?? 0);
};

/**
 * 期限切れセッションを掃除しつつ、現在の有効アクティブ参加者数を取得する
 */
export const getActiveParticipantCount = async (
  ttlSeconds: number = CHAT_SESSION_TTL_SECONDS
): Promise<number> => {
  const result = await pool.query<{ active_count: number }>(
    `
      WITH cleanup AS (
        DELETE FROM chat_active_sessions
        WHERE last_seen_at < NOW() - make_interval(secs => $1)
        RETURNING session_id
      )
      SELECT COUNT(*)::INTEGER AS active_count
      FROM chat_active_sessions
      WHERE last_seen_at >= NOW() - make_interval(secs => $1);
    `,
    [ttlSeconds]
  );

  return Number(result.rows[0]?.active_count ?? 0);
};

/**
 * 最新 N 件（デフォルト 20 件）のメッセージを時系列昇順（古い順 → 新しい順）で取得する
 */
export const getRecentMessages = async (
  limit: number = CHAT_HISTORY_LIMIT
): Promise<ChatMessage[]> => {
  const result = await pool.query<ChatMessage>(
    `
      SELECT id, username, comment, created_at
      FROM (
        SELECT id, username, comment, created_at
        FROM chat_messages
        ORDER BY id DESC
        LIMIT $1
      ) AS recent
      ORDER BY id ASC;
    `,
    [limit]
  );

  return result.rows;
};

/**
 * 指定 ID より新しいメッセージのみを時系列昇順で取得する（ポーリング差分同期用）
 */
export const getMessagesAfterId = async (
  afterId: number,
  limit: number = CHAT_DIFF_LIMIT
): Promise<ChatMessage[]> => {
  const result = await pool.query<ChatMessage>(
    `
      SELECT id, username, comment, created_at
      FROM chat_messages
      WHERE id > $1
      ORDER BY id ASC
      LIMIT $2;
    `,
    [afterId, limit]
  );

  return result.rows;
};

/**
 * 新しいチャットメッセージを DB へ保存し、保存結果（ID・作成日時含む）を返す
 */
export const createMessage = async (
  username: string,
  comment: string
): Promise<ChatMessage> => {
  const result = await pool.query<ChatMessage>(
    `
      INSERT INTO chat_messages (username, comment)
      VALUES ($1, $2)
      RETURNING id, username, comment, created_at;
    `,
    [username, comment]
  );

  return result.rows[0];
};

/**
 * PostgreSQL / ネットワーク系の接続障害エラーかどうかを判定するヘルパー
 * （Controller で 503 Service Unavailable を返す判定に使用）
 */
export const isDatabaseUnavailableError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const err = error as { code?: unknown; message?: unknown };
  const code = typeof err.code === 'string' ? err.code : '';
  const message = typeof err.message === 'string' ? err.message : '';

  // PostgreSQL 接続例外クラス (08xxx) やシャットダウン系 (57Pxx)、Node ネットワーク例外
  if (
    code.startsWith('08') ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET'
  ) {
    return true;
  }

  return /connection|timeout|terminat/i.test(message);
};