/**
 * ============================================================================
 * リアルタイムチャット V2 共通定数・型定義・エラー定義
 * 配置先: my-express-site/src/apps/chat_v2/chatV2Types.ts
 *
 * 役割:
 * - ルーム上限・席上限・文字数制限・試行制限・排他ロックキーなどの定数定義
 * - Model / Service / Controller / Socket 間で共有する型定義
 * - HTTP ステータス・エラーコードを構造化して扱う ChatV2Error クラス
 * - Neon PostgreSQL の接続障害を判定する共通ヘルパー
 * ============================================================================
 */

// ----------------------------------------------------------------------------
// 業務ルール定数
// ----------------------------------------------------------------------------

/** V2 全体で同時開催可能な最大ルーム数（V1 全体チャットは含まない） */
export const CHAT_V2_MAX_ROOMS = 5;

/** 1 ルームあたりの同時参加最大席数（1 タブ = 1 席） */
export const CHAT_V2_MAX_SEATS_PER_ROOM = 5;

/** ルーム名の最小・最大文字数（前後空白トリム後） */
export const CHAT_V2_ROOM_NAME_MIN_LENGTH = 1;
export const CHAT_V2_ROOM_NAME_MAX_LENGTH = 50;

/** ルームパスワードの最小・最大文字数（前後空白トリムなし、空白のみ不可） */
export const CHAT_V2_PASSWORD_MIN_LENGTH = 4;
export const CHAT_V2_PASSWORD_MAX_LENGTH = 64;

/** ルーム維持時間の最小・最大（分・整数） */
export const CHAT_V2_DURATION_MIN_MINUTES = 1;
export const CHAT_V2_DURATION_MAX_MINUTES = 60;

/** 投稿ユーザー名の最小・最大文字数（V1 と統一） */
export const CHAT_V2_USERNAME_MIN_LENGTH = 1;
export const CHAT_V2_USERNAME_MAX_LENGTH = 30;

/** 投稿コメントの最小・最大文字数（V1 と統一） */
export const CHAT_V2_COMMENT_MIN_LENGTH = 1;
export const CHAT_V2_COMMENT_MAX_LENGTH = 500;

/** 入室・復帰時に取得する最新メッセージ件数 */
export const CHAT_V2_HISTORY_LIMIT = 20;

/** ポーリング差分取得時の最大取得件数 */
export const CHAT_V2_DIFF_LIMIT = 50;

/** パスワード連続失敗によるロック閾値とロック期間（秒） */
export const CHAT_V2_AUTH_MAX_FAILURES = 5;
export const CHAT_V2_AUTH_LOCK_SECONDS = 60;

/** PostgreSQL INTEGER 型の最大値 */
export const PG_INT_MAX = 2147483647;

// ----------------------------------------------------------------------------
// PostgreSQL アドバイザリロックキー（V1 の 777001 と衝突しない専用値）
// ----------------------------------------------------------------------------

/** ルーム作成（最大5部屋）・強制終了時の全体排他ロックキー */
export const CHAT_V2_ROOMS_LOCK_KEY = 778001;

/** ルーム単位の入室（最大5席）・退出時の排他ロック用ネームスペースキー */
export const CHAT_V2_SEATS_LOCK_NAMESPACE = 778002;

// ----------------------------------------------------------------------------
// Socket.IO 名前空間・ルーム名ユーティリティ
// ----------------------------------------------------------------------------

/** V2 専用 Socket.IO 名前空間 */
export const CHAT_V2_SOCKET_NAMESPACE = '/chat-v2';

/** ルーム ID から Socket.IO のルーム名を生成する */
export const toSocketRoomName = (roomId: string): string => `room:${roomId}`;

// ----------------------------------------------------------------------------
// DB レコード・ドメインエンティティ型定義
// ----------------------------------------------------------------------------

/** chat_v2_rooms テーブルの内部レコード型（password_hash を含むため外部返却禁止） */
export interface ChatV2RoomRecord {
  id: string;
  name: string;
  password_hash: string;
  duration_minutes: number;
  created_at: Date;
  expires_at: Date;
  closed_at: Date | null;
}

/** クライアントへ安全に返却する公開用ルーム情報（パスワード・ハッシュを除外） */
export interface ChatV2RoomPublic {
  id: string;
  name: string;
  durationMinutes: number;
  createdAt: string;
  expiresAt: string;
  activeSeats: number;
  maxSeats: number;
}

/** chat_v2_seats テーブルのレコード型 */
export interface ChatV2SeatRecord {
  id: number;
  room_id: string;
  tab_id: string;
  seat_token: string;
  joined_at: Date;
  last_active_at: Date;
  left_at: Date | null;
}

/** クライアントへ返却するメッセージ型 */
export interface ChatV2Message {
  id: number;
  roomId: string;
  username: string;
  comment: string;
  createdAt: string;
}

/** chat_v2_auth_attempts テーブルのレコード型 */
export interface ChatV2AuthAttemptRecord {
  room_id: string;
  client_key: string;
  failed_count: number;
  locked_until: Date | null;
  updated_at: Date;
}

// ----------------------------------------------------------------------------
// Model 層の操作結果型
// ----------------------------------------------------------------------------

/** 原子的ルーム作成の結果型 */
export type CreateRoomModelResult =
  | {
      created: true;
      room: ChatV2RoomPublic;
    }
  | {
      created: false;
      reason: 'MAX_ROOMS_REACHED';
      activeRoomCount: number;
    };

/** 原子的入室（席確保）の結果型 */
export type AcquireSeatModelResult =
  | {
      acquired: true;
      reusedSeat: boolean;
      seatToken: string;
      activeSeats: number;
      maxSeats: number;
      releasedPreviousRoomIds: string[];
    }
  | {
      acquired: false;
      reason: 'ROOM_NOT_FOUND' | 'ROOM_CLOSED' | 'ROOM_FULL';
      activeSeats: number;
      maxSeats: number;
    };

/** 席の検証・復帰結果型 */
export type VerifySeatModelResult =
  | {
      valid: true;
      room: ChatV2RoomPublic;
      seatToken: string;
    }
  | {
      valid: false;
      reason: 'ROOM_NOT_FOUND' | 'ROOM_CLOSED' | 'SEAT_INVALID';
    };

/** 明示退出の結果型 */
export interface ReleaseSeatModelResult {
  released: boolean;
  activeSeats: number;
  maxSeats: number;
}

/** パスワード試行失敗記録の結果型 */
export interface RecordAuthFailureResult {
  failedCount: number;
  lockedUntil: Date | null;
  isLocked: boolean;
  retryAfterSeconds: number;
}

// ----------------------------------------------------------------------------
// API / Service レスポンスデータ型
// ----------------------------------------------------------------------------

/** GET /api/v2/chat/rooms の data 構造 */
export interface RoomListResponseData {
  activeRoomCount: number;
  maxRooms: number;
  maxSeatsPerRoom: number;
  serverTime: string;
  rooms: ChatV2RoomPublic[];
}

/** 入室・復帰成功時の data 構造 */
export interface JoinOrResumeResponseData {
  room: ChatV2RoomPublic;
  seatToken: string;
  reusedSeat: boolean;
  messages: ChatV2Message[];
}

/** メッセージ履歴・差分取得時の data 構造 */
export interface MessagesResponseData {
  activeSeats: number;
  maxSeats: number;
  expiresAt: string;
  messages: ChatV2Message[];
}

// ----------------------------------------------------------------------------
// エラーコード・カスタムエラー定義
// ----------------------------------------------------------------------------

export type ChatV2ErrorCode =
  | 'BAD_REQUEST'
  | 'INVALID_PASSWORD'
  | 'UNAUTHORIZED'
  | 'INVALID_ADMIN_KEY'
  | 'SEAT_INVALID'
  | 'ADMIN_DISABLED'
  | 'ROOM_NOT_FOUND'
  | 'MAX_ROOMS_REACHED'
  | 'ROOM_FULL'
  | 'ROOM_CLOSED'
  | 'UNPROCESSABLE_ENTITY'
  | 'TOO_MANY_ATTEMPTS'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_SERVER_ERROR';

/**
 * V2 機能内で統一的に送出する業務・検証エラークラス
 * Controller や Socket.IO ハンドラーで HTTP ステータス／Ack エラーへ安全に変換する
 */
export class ChatV2Error extends Error {
  public readonly status: number;
  public readonly code: ChatV2ErrorCode;
  public readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    code: ChatV2ErrorCode,
    message: string,
    options?: { retryAfterSeconds?: number }
  ) {
    super(message);
    this.name = 'ChatV2Error';
    this.status = status;
    this.code = code;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

// ----------------------------------------------------------------------------
// DB 接続障害判定ヘルパー
// ----------------------------------------------------------------------------

/** 接続断・タイムアウト等を示す Node.js / PostgreSQL エラーコード一覧 */
const DB_UNAVAILABLE_CODES = new Set<string>([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '53300', // too_many_connections
]);

/**
 * 例外が Neon PostgreSQL の一時的な接続障害かどうかを判定する
 */
export const isDatabaseUnavailableError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const errObj = error as { code?: unknown; message?: unknown };
  if (typeof errObj.code === 'string' && DB_UNAVAILABLE_CODES.has(errObj.code)) {
    return true;
  }

  if (typeof errObj.message === 'string') {
    const lower = errObj.message.toLowerCase();
    if (
      lower.includes('connection terminated') ||
      lower.includes('timeout exceeded when trying to connect') ||
      lower.includes('connect econnrefused') ||
      lower.includes('getaddrinfo enotfound')
    ) {
      return true;
    }
  }

  return false;
};