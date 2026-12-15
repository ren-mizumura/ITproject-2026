/**
 * ============================================================================
 * リアルタイムチャット V2 モデル層：ルーム管理（Neon PostgreSQL）
 * 配置先: my-express-site/src/apps/chat_v2/models/roomModel.ts
 *
 * 役割:
 * - chat_v2_rooms テーブルに対する DB 操作を一元管理する
 * - PostgreSQL アドバイザリロック（pg_advisory_xact_lock）を用いた原子的ルーム作成（最大5部屋）
 * - 期限切れルームおよび残席の自動クリーンアップと開催中ルーム一覧取得
 * - 認証・入室処理向けの単一ルーム取得（DB 時刻基準の開催判定込み）
 * - 講師（検証環境管理者）によるルーム強制終了と残席一括解放
 *
 * 参照関係:
 * - ../../../../db.js (pool)
 * - ../chatV2Types.js
 * ============================================================================
 */

import { pool } from '../../../../db.js';
import {
  CHAT_V2_MAX_ROOMS,
  CHAT_V2_MAX_SEATS_PER_ROOM,
  CHAT_V2_ROOMS_LOCK_KEY,
  type ChatV2RoomPublic,
  type ChatV2RoomRecord,
  type CreateRoomModelResult,
} from '../chatV2Types.js';

/** DB クエリ結果：公開用ルーム行 */
interface ActiveRoomRow {
  id: string;
  name: string;
  duration_minutes: number;
  created_at: Date;
  expires_at: Date;
  active_seats: number;
  server_time: Date;
}

/** DB クエリ結果：単一ルーム＋開催状態＋現在席数 */
export interface RoomWithStatus {
  room: ChatV2RoomRecord;
  isActive: boolean;
  activeSeats: number;
  maxSeats: number;
}

/** 講師による強制終了の結果型 */
export interface CloseRoomByAdminResult {
  found: boolean;
  alreadyClosed: boolean;
  releasedSeats: number;
}

/**
 * DB 行をクライアント返却用の ChatV2RoomPublic へ変換する
 * （password_hash は意図的に含めない）
 */
const toPublicRoom = (row: {
  id: string;
  name: string;
  duration_minutes: number;
  created_at: Date;
  expires_at: Date;
  active_seats?: number;
}): ChatV2RoomPublic => ({
  id: row.id,
  name: row.name,
  durationMinutes: Number(row.duration_minutes),
  createdAt: new Date(row.created_at).toISOString(),
  expiresAt: new Date(row.expires_at).toISOString(),
  activeSeats: Number(row.active_seats ?? 0),
  maxSeats: CHAT_V2_MAX_SEATS_PER_ROOM,
});

/**
 * 原子的ルーム作成処理（最大5部屋制限）
 *
 * 単一 SQL 文内でトランザクションレベルのアドバイザリロック（CHAT_V2_ROOMS_LOCK_KEY）を取得し、
 * 「期限切れルーム・残席の掃除 → 開催中ルーム数の集計 → 上限未満なら作成」を原子的に実行する。
 * これにより、4部屋状態からの同時作成2件でも確実に片方のみ成功し、マルチインスタンス環境でも
 * 上限5部屋を超えないことを保証する。
 *
 * @param params ルーム作成パラメータ（passwordHash は平文ではなく scrypt ハッシュ）
 */
export const createRoomAtomically = async (params: {
  id: string;
  name: string;
  passwordHash: string;
  durationMinutes: number;
  maxRooms?: number;
}): Promise<CreateRoomModelResult> => {
  const maxRooms = params.maxRooms ?? CHAT_V2_MAX_ROOMS;

  const query = `
    WITH lock_rooms AS (
      SELECT pg_advisory_xact_lock($6) AS locked
    ),
    expired_rooms AS (
      -- 終了時刻に達した未クローズのルームを終了状態へ更新する
      UPDATE chat_v2_rooms
      SET closed_at = NOW()
      WHERE closed_at IS NULL
        AND expires_at <= NOW()
        AND EXISTS (SELECT 1 FROM lock_rooms)
      RETURNING id
    ),
    expired_seats AS (
      -- 終了済み・期限切れルームに残っている席をすべて解放する
      UPDATE chat_v2_seats
      SET left_at = NOW()
      WHERE left_at IS NULL
        AND room_id IN (
          SELECT id
          FROM chat_v2_rooms
          WHERE closed_at IS NOT NULL OR expires_at <= NOW()
        )
        AND EXISTS (SELECT 1 FROM lock_rooms)
      RETURNING id
    ),
    active_stats AS (
      -- 現時点で有効に開催中のルーム数を集計（参加者が0名でも1部屋として数える）
      SELECT COUNT(*)::INTEGER AS active_count
      FROM chat_v2_rooms
      WHERE closed_at IS NULL
        AND expires_at > NOW()
        AND EXISTS (SELECT 1 FROM lock_rooms)
    ),
    inserted AS (
      -- 開催中ルーム数が上限未満のときだけ新規ルームを挿入する
      INSERT INTO chat_v2_rooms (
        id,
        name,
        password_hash,
        duration_minutes,
        created_at,
        expires_at
      )
      SELECT
        $1::UUID,
        $2,
        $3,
        $4,
        NOW(),
        NOW() + make_interval(mins => $4)
      FROM active_stats
      WHERE active_stats.active_count < $5
      RETURNING id, name, duration_minutes, created_at, expires_at
    )
    SELECT
      active_stats.active_count,
      inserted.id,
      inserted.name,
      inserted.duration_minutes,
      inserted.created_at,
      inserted.expires_at
    FROM active_stats
    LEFT JOIN inserted ON TRUE;
  `;

  const result = await pool.query<{
    active_count: number;
    id: string | null;
    name: string | null;
    duration_minutes: number | null;
    created_at: Date | null;
    expires_at: Date | null;
  }>(query, [
    params.id,
    params.name,
    params.passwordHash,
    params.durationMinutes,
    maxRooms,
    CHAT_V2_ROOMS_LOCK_KEY,
  ]);

  const row = result.rows[0];
  if (!row || !row.id || !row.name || row.duration_minutes === null || !row.created_at || !row.expires_at) {
    return {
      created: false,
      reason: 'MAX_ROOMS_REACHED',
      activeRoomCount: Number(row?.active_count ?? maxRooms),
    };
  }

  return {
    created: true,
    room: toPublicRoom({
      id: row.id,
      name: row.name,
      duration_minutes: row.duration_minutes,
      created_at: row.created_at,
      expires_at: row.expires_at,
      active_seats: 0,
    }),
  };
};

/**
 * 期限切れルームと残席を掃除したうえで、開催中ルームの一覧と現在席数を取得する
 * （パスワードおよびパスワードハッシュは一切取得・返却しない）
 */
export const listActiveRooms = async (): Promise<{
  rooms: ChatV2RoomPublic[];
  serverTime: string;
}> => {
  const query = `
    WITH expired_rooms AS (
      UPDATE chat_v2_rooms
      SET closed_at = NOW()
      WHERE closed_at IS NULL
        AND expires_at <= NOW()
      RETURNING id
    ),
    expired_seats AS (
      UPDATE chat_v2_seats
      SET left_at = NOW()
      WHERE left_at IS NULL
        AND room_id IN (
          SELECT id
          FROM chat_v2_rooms
          WHERE closed_at IS NOT NULL OR expires_at <= NOW()
        )
      RETURNING id
    ),
    seat_counts AS (
      SELECT
        room_id,
        COUNT(*)::INTEGER AS active_seats
      FROM chat_v2_seats
      WHERE left_at IS NULL
      GROUP BY room_id
    )
    SELECT
      r.id,
      r.name,
      r.duration_minutes,
      r.created_at,
      r.expires_at,
      COALESCE(sc.active_seats, 0)::INTEGER AS active_seats,
      NOW() AS server_time
    FROM chat_v2_rooms r
    LEFT JOIN seat_counts sc ON sc.room_id = r.id
    WHERE r.closed_at IS NULL
      AND r.expires_at > NOW()
    ORDER BY r.created_at DESC;
  `;

  const result = await pool.query<ActiveRoomRow>(query);
  const rooms = result.rows.map((row) => toPublicRoom(row));
  const serverTime =
    result.rows.length > 0
      ? new Date(result.rows[0].server_time).toISOString()
      : new Date().toISOString();

  return { rooms, serverTime };
};

/**
 * ルーム ID で単一ルームを取得し、DB 時刻基準の開催状態と現在席数を併せて返す
 * （パスワード照合に利用するため password_hash を含む。呼び出し元で外部へ返却しないこと）
 *
 * @param roomId UUID 形式のルーム ID
 */
export const findRoomByIdWithStatus = async (
  roomId: string
): Promise<RoomWithStatus | null> => {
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
    )
    SELECT
      r.id,
      r.name,
      r.password_hash,
      r.duration_minutes,
      r.created_at,
      r.expires_at,
      r.closed_at,
      (r.closed_at IS NULL AND r.expires_at > NOW()) AS is_active,
      (
        SELECT COUNT(*)::INTEGER
        FROM chat_v2_seats s
        WHERE s.room_id = r.id
          AND s.left_at IS NULL
      ) AS active_seats
    FROM chat_v2_rooms r
    WHERE r.id = $1::UUID;
  `;

  const result = await pool.query<
    ChatV2RoomRecord & { is_active: boolean; active_seats: number }
  >(query, [roomId]);

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  return {
    room: {
      id: row.id,
      name: row.name,
      password_hash: row.password_hash,
      duration_minutes: Number(row.duration_minutes),
      created_at: new Date(row.created_at),
      expires_at: new Date(row.expires_at),
      closed_at: row.closed_at ? new Date(row.closed_at) : null,
    },
    isActive: Boolean(row.is_active),
    activeSeats: Boolean(row.is_active) ? Number(row.active_seats ?? 0) : 0,
    maxSeats: CHAT_V2_MAX_SEATS_PER_ROOM,
  };
};

/**
 * 講師（検証環境管理者）によるルーム強制終了処理
 *
 * 対象ルームの closed_at を現在時刻へ更新し、残っている有効席をすべて解放する。
 * 終了後はルーム一覧から除外され、空いた枠で新しいルームを作成できるようになる。
 *
 * @param roomId 強制終了するルームの UUID
 */
export const closeRoomByAdmin = async (
  roomId: string
): Promise<CloseRoomByAdminResult> => {
  const query = `
    WITH lock_rooms AS (
      SELECT pg_advisory_xact_lock($2) AS locked
    ),
    target_room AS (
      SELECT
        id,
        (closed_at IS NOT NULL OR expires_at <= NOW()) AS was_already_closed
      FROM chat_v2_rooms
      WHERE id = $1::UUID
        AND EXISTS (SELECT 1 FROM lock_rooms)
    ),
    closed_room AS (
      UPDATE chat_v2_rooms
      SET closed_at = COALESCE(closed_at, NOW())
      WHERE id = $1::UUID
        AND EXISTS (SELECT 1 FROM target_room)
      RETURNING id
    ),
    released_seats AS (
      UPDATE chat_v2_seats
      SET left_at = NOW()
      WHERE room_id = $1::UUID
        AND left_at IS NULL
        AND EXISTS (SELECT 1 FROM target_room)
      RETURNING id
    )
    SELECT
      EXISTS (SELECT 1 FROM target_room) AS found,
      COALESCE((SELECT was_already_closed FROM target_room), FALSE) AS already_closed,
      (SELECT COUNT(*)::INTEGER FROM released_seats) AS released_seats;
  `;

  const result = await pool.query<{
    found: boolean;
    already_closed: boolean;
    released_seats: number;
  }>(query, [roomId, CHAT_V2_ROOMS_LOCK_KEY]);

  const row = result.rows[0];
  return {
    found: Boolean(row?.found),
    alreadyClosed: Boolean(row?.already_closed),
    releasedSeats: Number(row?.released_seats ?? 0),
  };
};