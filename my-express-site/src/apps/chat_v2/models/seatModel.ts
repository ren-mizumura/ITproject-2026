/**
 * ============================================================================
 * リアルタイムチャット V2 モデル層：席管理・パスワード試行制限（Neon PostgreSQL）
 * 配置先: my-express-site/src/apps/chat_v2/models/seatModel.ts
 *
 * 役割:
 * - chat_v2_seats テーブルに対する原子的入室（最大5席・同一タブ再利用・1タブ1ルーム制御）
 * - 有効席の検証と最終操作日時更新（復帰・投稿・履歴取得・Socket 購読の認可基盤）
 * - 明示退出時の原子的席解放と残席数集計
 * - chat_v2_auth_attempts テーブルを用いたマルチインスタンス対応パスワード試行制限
 *   （5回連続失敗で60秒ロック、成功時リセット）
 *
 * 参照関係:
 * - ../../../../db.js (pool)
 * - ../chatV2Types.js
 * ============================================================================
 */

import { pool } from '../../../../db.js';
import {
  CHAT_V2_AUTH_LOCK_SECONDS,
  CHAT_V2_AUTH_MAX_FAILURES,
  CHAT_V2_MAX_SEATS_PER_ROOM,
  CHAT_V2_SEATS_LOCK_NAMESPACE,
  type AcquireSeatModelResult,
  type ChatV2RoomPublic,
  type RecordAuthFailureResult,
  type ReleaseSeatModelResult,
  type VerifySeatModelResult,
} from '../chatV2Types.js';

/** パスワード試行ロック状態の確認結果型 */
export interface AuthLockStatus {
  isLocked: boolean;
  retryAfterSeconds: number;
  failedCount: number;
}

/**
 * 原子的ルーム入室（席確保）処理（各ルーム最大5席・1タブ=1席）
 *
 * ルーム単位のトランザクションレベル・アドバイザリロックを取得し、以下を単一 SQL で実行する。
 * 1. 対象ルームの存在と開催状態を確認（期限切れなら終了確定＋残席解放）
 * 2. 同一 (room_id, tab_id) の有効席があれば再利用（席数を増やさない）
 * 3. 新規入室かつ有効席数が上限（5席）未満の場合:
 *    - 1タブ1ルーム制約のため、同一 tab_id が他ルームに持つ有効席を解放
 *    - 新規席を挿入して seat_token を発行
 * 4. 4席状態からの同時入室2件でも確実に片方のみ成功し、5席を超えないことを保証する
 */
export const acquireSeatAtomically = async (params: {
  roomId: string;
  tabId: string;
  newSeatToken: string;
  maxSeats?: number;
}): Promise<AcquireSeatModelResult> => {
  const maxSeats = params.maxSeats ?? CHAT_V2_MAX_SEATS_PER_ROOM;

  const query = `
    WITH lock_room_seats AS (
      SELECT pg_advisory_xact_lock($5, hashtext($1)) AS locked
    ),
    close_if_expired AS (
      UPDATE chat_v2_rooms
      SET closed_at = NOW()
      WHERE id = $1::UUID
        AND closed_at IS NULL
        AND expires_at <= NOW()
        AND EXISTS (SELECT 1 FROM lock_room_seats)
      RETURNING id
    ),
    release_expired_seats AS (
      UPDATE chat_v2_seats
      SET left_at = NOW()
      WHERE room_id = $1::UUID
        AND left_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM chat_v2_rooms
          WHERE id = $1::UUID
            AND (closed_at IS NOT NULL OR expires_at <= NOW())
        )
        AND EXISTS (SELECT 1 FROM lock_room_seats)
      RETURNING id
    ),
    target_room AS (
      SELECT
        id,
        (closed_at IS NULL AND expires_at > NOW()) AS is_active
      FROM chat_v2_rooms
      WHERE id = $1::UUID
        AND EXISTS (SELECT 1 FROM lock_room_seats)
    ),
    current_seats AS (
      SELECT id, tab_id, seat_token
      FROM chat_v2_seats
      WHERE room_id = $1::UUID
        AND left_at IS NULL
        AND EXISTS (SELECT 1 FROM target_room WHERE is_active = TRUE)
    ),
    seat_stats AS (
      SELECT
        EXISTS (SELECT 1 FROM target_room) AS room_found,
        COALESCE((SELECT is_active FROM target_room), FALSE) AS room_active,
        (SELECT COUNT(*)::INTEGER FROM current_seats) AS active_count,
        (SELECT seat_token FROM current_seats WHERE tab_id = $2 LIMIT 1) AS existing_token
    ),
    -- 既に同一ルームで有効席を持っている場合は最終操作日時のみ更新して再利用する
    touched_existing AS (
      UPDATE chat_v2_seats
      SET last_active_at = NOW()
      WHERE room_id = $1::UUID
        AND tab_id = $2
        AND left_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM seat_stats
          WHERE room_active = TRUE
            AND existing_token IS NOT NULL
        )
      RETURNING seat_token
    ),
    -- 新規入室が許可される場合、同一タブが他ルームに持つ有効席を解放する（1タブ1ルーム制御）
    released_other_rooms AS (
      UPDATE chat_v2_seats
      SET left_at = NOW()
      WHERE tab_id = $2
        AND room_id <> $1::UUID
        AND left_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM seat_stats
          WHERE room_active = TRUE
            AND existing_token IS NULL
            AND active_count < $4
        )
      RETURNING room_id
    ),
    -- 定員未満かつ未着席の場合のみ新規席を挿入する
    inserted_seat AS (
      INSERT INTO chat_v2_seats (room_id, tab_id, seat_token, joined_at, last_active_at)
      SELECT $1::UUID, $2, $3, NOW(), NOW()
      FROM seat_stats
      WHERE room_active = TRUE
        AND existing_token IS NULL
        AND active_count < $4
      RETURNING seat_token
    )
    SELECT
      seat_stats.room_found,
      seat_stats.room_active,
      seat_stats.active_count,
      (SELECT seat_token FROM touched_existing LIMIT 1) AS reused_token,
      (SELECT seat_token FROM inserted_seat LIMIT 1) AS inserted_token,
      COALESCE(
        (SELECT ARRAY_AGG(DISTINCT room_id::TEXT) FROM released_other_rooms),
        ARRAY[]::TEXT[]
      ) AS released_previous_room_ids
    FROM seat_stats;
  `;

  const result = await pool.query<{
    room_found: boolean;
    room_active: boolean;
    active_count: number;
    reused_token: string | null;
    inserted_token: string | null;
    released_previous_room_ids: string[] | null;
  }>(query, [
    params.roomId,
    params.tabId,
    params.newSeatToken,
    maxSeats,
    CHAT_V2_SEATS_LOCK_NAMESPACE,
  ]);

  const row = result.rows[0];
  if (!row || !row.room_found) {
    return {
      acquired: false,
      reason: 'ROOM_NOT_FOUND',
      activeSeats: 0,
      maxSeats,
    };
  }

  if (!row.room_active) {
    return {
      acquired: false,
      reason: 'ROOM_CLOSED',
      activeSeats: 0,
      maxSeats,
    };
  }

  if (row.reused_token) {
    return {
      acquired: true,
      reusedSeat: true,
      seatToken: row.reused_token,
      activeSeats: Number(row.active_count ?? 1),
      maxSeats,
      releasedPreviousRoomIds: [],
    };
  }

  if (row.inserted_token) {
    return {
      acquired: true,
      reusedSeat: false,
      seatToken: row.inserted_token,
      activeSeats: Number(row.active_count ?? 0) + 1,
      maxSeats,
      releasedPreviousRoomIds: row.released_previous_room_ids ?? [],
    };
  }

  return {
    acquired: false,
    reason: 'ROOM_FULL',
    activeSeats: Number(row.active_count ?? maxSeats),
    maxSeats,
  };
};

/**
 * 指定された (roomId, tabId, seatToken) が「開催中ルームの有効な席」か検証し、
 * 有効であれば last_active_at を更新してルーム公開情報と現在席数を返す。
 *
 * 復帰（resume）・メッセージ投稿・履歴取得・Socket.IO 購読認可で共通利用する。
 * 通信切断やタブ閉じ後も席は DB に保持されているため、開催中であれば同じ席を再利用できる。
 */
export const verifyAndTouchActiveSeat = async (params: {
  roomId: string;
  tabId: string;
  seatToken: string;
}): Promise<VerifySeatModelResult> => {
  const query = `
    WITH close_if_expired AS (
      UPDATE chat_v2_rooms
      SET closed_at = NOW()
      WHERE id = $1::UUID
        AND closed_at IS NULL
        AND expires_at <= NOW()
      RETURNING id
    ),
    release_expired_seats AS (
      UPDATE chat_v2_seats
      SET left_at = NOW()
      WHERE room_id = $1::UUID
        AND left_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM chat_v2_rooms
          WHERE id = $1::UUID
            AND (closed_at IS NOT NULL OR expires_at <= NOW())
        )
      RETURNING id
    ),
    target_room AS (
      SELECT
        id,
        name,
        duration_minutes,
        created_at,
        expires_at,
        (closed_at IS NULL AND expires_at > NOW()) AS is_active
      FROM chat_v2_rooms
      WHERE id = $1::UUID
    ),
    touched_seat AS (
      UPDATE chat_v2_seats
      SET last_active_at = NOW()
      WHERE room_id = $1::UUID
        AND tab_id = $2
        AND seat_token = $3
        AND left_at IS NULL
        AND EXISTS (SELECT 1 FROM target_room WHERE is_active = TRUE)
      RETURNING seat_token
    )
    SELECT
      EXISTS (SELECT 1 FROM target_room) AS room_found,
      COALESCE((SELECT is_active FROM target_room), FALSE) AS room_active,
      (SELECT seat_token FROM touched_seat LIMIT 1) AS valid_token,
      (SELECT id FROM target_room LIMIT 1) AS id,
      (SELECT name FROM target_room LIMIT 1) AS name,
      (SELECT duration_minutes FROM target_room LIMIT 1) AS duration_minutes,
      (SELECT created_at FROM target_room LIMIT 1) AS created_at,
      (SELECT expires_at FROM target_room LIMIT 1) AS expires_at,
      (
        SELECT COUNT(*)::INTEGER
        FROM chat_v2_seats s
        WHERE s.room_id = $1::UUID
          AND s.left_at IS NULL
      ) AS active_seats;
  `;

  const result = await pool.query<{
    room_found: boolean;
    room_active: boolean;
    valid_token: string | null;
    id: string | null;
    name: string | null;
    duration_minutes: number | null;
    created_at: Date | null;
    expires_at: Date | null;
    active_seats: number;
  }>(query, [params.roomId, params.tabId, params.seatToken]);

  const row = result.rows[0];
  if (!row || !row.room_found) {
    return { valid: false, reason: 'ROOM_NOT_FOUND' };
  }

  if (!row.room_active) {
    return { valid: false, reason: 'ROOM_CLOSED' };
  }

  if (
    !row.valid_token ||
    !row.id ||
    !row.name ||
    row.duration_minutes === null ||
    !row.created_at ||
    !row.expires_at
  ) {
    return { valid: false, reason: 'SEAT_INVALID' };
  }

  const room: ChatV2RoomPublic = {
    id: row.id,
    name: row.name,
    durationMinutes: Number(row.duration_minutes),
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    activeSeats: Number(row.active_seats ?? 0),
    maxSeats: CHAT_V2_MAX_SEATS_PER_ROOM,
  };

  return {
    valid: true,
    room,
    seatToken: row.valid_token,
  };
};

/**
 * 明示的退出による席の原子的解放処理
 *
 * 対象 (roomId, tabId, seatToken) の有効席に left_at = NOW() を設定し、
 * 残りの有効席数を正確に集計して返す。
 */
export const releaseSeatAtomically = async (params: {
  roomId: string;
  tabId: string;
  seatToken: string;
}): Promise<ReleaseSeatModelResult> => {
  const query = `
    WITH lock_room_seats AS (
      SELECT pg_advisory_xact_lock($4, hashtext($1)) AS locked
    ),
    close_if_expired AS (
      UPDATE chat_v2_rooms
      SET closed_at = NOW()
      WHERE id = $1::UUID
        AND closed_at IS NULL
        AND expires_at <= NOW()
        AND EXISTS (SELECT 1 FROM lock_room_seats)
      RETURNING id
    ),
    released_target AS (
      UPDATE chat_v2_seats
      SET left_at = NOW()
      WHERE room_id = $1::UUID
        AND tab_id = $2
        AND seat_token = $3
        AND left_at IS NULL
        AND EXISTS (SELECT 1 FROM lock_room_seats)
      RETURNING id
    ),
    remaining_active AS (
      SELECT s.id
      FROM chat_v2_seats s
      INNER JOIN chat_v2_rooms r ON r.id = s.room_id
      WHERE s.room_id = $1::UUID
        AND s.left_at IS NULL
        AND r.closed_at IS NULL
        AND r.expires_at > NOW()
        AND s.id NOT IN (SELECT id FROM released_target)
        AND EXISTS (SELECT 1 FROM lock_room_seats)
    )
    SELECT
      EXISTS (SELECT 1 FROM released_target) AS released,
      (SELECT COUNT(*)::INTEGER FROM remaining_active) AS active_seats;
  `;

  const result = await pool.query<{
    released: boolean;
    active_seats: number;
  }>(query, [
    params.roomId,
    params.tabId,
    params.seatToken,
    CHAT_V2_SEATS_LOCK_NAMESPACE,
  ]);

  const row = result.rows[0];
  return {
    released: Boolean(row?.released),
    activeSeats: Number(row?.active_seats ?? 0),
    maxSeats: CHAT_V2_MAX_SEATS_PER_ROOM,
  };
};

/**
 * 指定ルームの現在の有効席数を取得する
 * （1タブ1ルーム移動で他ルームの席が自動解放された後の人数通知用）
 */
export const getActiveSeatCount = async (roomId: string): Promise<number> => {
  const result = await pool.query<{ active_seats: number }>(
    `
      SELECT COUNT(*)::INTEGER AS active_seats
      FROM chat_v2_seats s
      INNER JOIN chat_v2_rooms r ON r.id = s.room_id
      WHERE s.room_id = $1::UUID
        AND s.left_at IS NULL
        AND r.closed_at IS NULL
        AND r.expires_at > NOW();
    `,
    [roomId]
  );

  return Number(result.rows[0]?.active_seats ?? 0);
};

// ----------------------------------------------------------------------------
// パスワード試行制限（chat_v2_auth_attempts）
// ----------------------------------------------------------------------------

/**
 * 指定された (roomId, clientKey) がパスワード試行ロック中かどうかを DB 時刻基準で確認する
 */
export const checkAuthLockStatus = async (
  roomId: string,
  clientKey: string
): Promise<AuthLockStatus> => {
  const result = await pool.query<{
    failed_count: number;
    is_locked: boolean;
    retry_after_seconds: number;
  }>(
    `
      SELECT
        failed_count,
        (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
        CASE
          WHEN locked_until IS NOT NULL AND locked_until > NOW()
            THEN GREATEST(1, CEIL(EXTRACT(EPOCH FROM (locked_until - NOW())))::INTEGER)
          ELSE 0
        END AS retry_after_seconds
      FROM chat_v2_auth_attempts
      WHERE room_id = $1::UUID
        AND client_key = $2;
    `,
    [roomId, clientKey]
  );

  const row = result.rows[0];
  if (!row) {
    return {
      isLocked: false,
      retryAfterSeconds: 0,
      failedCount: 0,
    };
  }

  return {
    isLocked: Boolean(row.is_locked),
    retryAfterSeconds: Number(row.retry_after_seconds ?? 0),
    failedCount: Number(row.failed_count ?? 0),
  };
};

/**
 * パスワード照合失敗を記録し、連続失敗回数が閾値（5回）に達したら 60 秒ロックを設定する
 * （前回のロック期間が既に経過していた場合は失敗回数を 1 から再計上する）
 */
export const recordAuthFailure = async (
  roomId: string,
  clientKey: string,
  maxFailures: number = CHAT_V2_AUTH_MAX_FAILURES,
  lockSeconds: number = CHAT_V2_AUTH_LOCK_SECONDS
): Promise<RecordAuthFailureResult> => {
  const query = `
    INSERT INTO chat_v2_auth_attempts (
      room_id,
      client_key,
      failed_count,
      locked_until,
      updated_at
    )
    VALUES (
      $1::UUID,
      $2,
      1,
      CASE WHEN 1 >= $3 THEN NOW() + make_interval(secs => $4) ELSE NULL END,
      NOW()
    )
    ON CONFLICT (room_id, client_key) DO UPDATE
    SET
      failed_count = CASE
        WHEN chat_v2_auth_attempts.locked_until IS NOT NULL
             AND chat_v2_auth_attempts.locked_until <= NOW()
          THEN 1
        ELSE chat_v2_auth_attempts.failed_count + 1
      END,
      locked_until = CASE
        WHEN (
          CASE
            WHEN chat_v2_auth_attempts.locked_until IS NOT NULL
                 AND chat_v2_auth_attempts.locked_until <= NOW()
              THEN 1
            ELSE chat_v2_auth_attempts.failed_count + 1
          END
        ) >= $3
          THEN NOW() + make_interval(secs => $4)
        ELSE NULL
      END,
      updated_at = NOW()
    RETURNING
      failed_count,
      locked_until,
      (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
      CASE
        WHEN locked_until IS NOT NULL AND locked_until > NOW()
          THEN GREATEST(1, CEIL(EXTRACT(EPOCH FROM (locked_until - NOW())))::INTEGER)
        ELSE 0
      END AS retry_after_seconds;
  `;

  const result = await pool.query<{
    failed_count: number;
    locked_until: Date | null;
    is_locked: boolean;
    retry_after_seconds: number;
  }>(query, [roomId, clientKey, maxFailures, lockSeconds]);

  const row = result.rows[0];
  return {
    failedCount: Number(row?.failed_count ?? 1),
    lockedUntil: row?.locked_until ? new Date(row.locked_until) : null,
    isLocked: Boolean(row?.is_locked),
    retryAfterSeconds: Number(row?.retry_after_seconds ?? 0),
  };
};

/**
 * パスワード照合成功時に、該当 (roomId, clientKey) の失敗記録をリセットする
 */
export const resetAuthAttempts = async (
  roomId: string,
  clientKey: string
): Promise<void> => {
  await pool.query(
    `
      DELETE FROM chat_v2_auth_attempts
      WHERE room_id = $1::UUID
        AND client_key = $2;
    `,
    [roomId, clientKey]
  );
};