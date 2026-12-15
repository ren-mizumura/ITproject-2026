/**
 * ============================================================================
 * リアルタイムチャット V2 サービス層：ルーム管理業務処理
 * 配置先: my-express-site/src/apps/chat_v2/services/roomService.ts
 *
 * 役割:
 * - 開催中ルーム一覧の取得とレスポンス整形（パスワード・ハッシュを一切含めない）
 * - 入力検証 → パスワードハッシュ化 → 原子的ルーム作成（最大5部屋制限）
 * - 講師（検証環境管理者）による管理キー検証 → ルーム強制終了 → Socket 終了通知
 *
 * 参照関係:
 * - ../chatV2Types.js
 * - ../models/roomModel.js
 * - ./validationService.js
 * - ./socketService.js
 * ============================================================================
 */

import {
  CHAT_V2_MAX_ROOMS,
  CHAT_V2_MAX_SEATS_PER_ROOM,
  ChatV2Error,
  type ChatV2RoomPublic,
  type RoomListResponseData,
} from '../chatV2Types.js';
import * as roomModel from '../models/roomModel.js';
import * as validationService from './validationService.js';
import * as socketService from './socketService.js';

/** 講師による強制終了 API の返却データ型 */
export interface CloseRoomResponseData {
  closed: true;
  roomId: string;
  alreadyClosed: boolean;
  releasedSeats: number;
}

/**
 * 開催中ルーム一覧を取得して整形返却する
 * （終了時刻に達したルームは roomModel 側で自動的に掃除・除外される）
 */
export const listRooms = async (): Promise<RoomListResponseData> => {
  const { rooms, serverTime } = await roomModel.listActiveRooms();

  return {
    activeRoomCount: rooms.length,
    maxRooms: CHAT_V2_MAX_ROOMS,
    maxSeatsPerRoom: CHAT_V2_MAX_SEATS_PER_ROOM,
    serverTime,
    rooms,
  };
};

/**
 * 新規ルームを作成する（最大5部屋制限・原子的排他制御）
 *
 * 1. ルーム名・パスワード・維持時間（1〜60分整数）を検証
 * 2. パスワードを scrypt ハッシュ化（平文は保存・ログ出力しない）
 * 3. DB アドバイザリロック付きで上限5部屋未満の場合のみ作成
 *
 * @param input 未検証のリクエスト入力
 */
export const createRoom = async (input: {
  name: unknown;
  password: unknown;
  durationMinutes: unknown;
}): Promise<{ room: ChatV2RoomPublic }> => {
  const validated = validationService.validateCreateRoomInput(input);

  const roomId = validationService.generateRoomId();
  const passwordHash = await validationService.hashPassword(validated.password);

  const result = await roomModel.createRoomAtomically({
    id: roomId,
    name: validated.name,
    passwordHash,
    durationMinutes: validated.durationMinutes,
    maxRooms: CHAT_V2_MAX_ROOMS,
  });

  if (!result.created) {
    throw new ChatV2Error(
      409,
      'MAX_ROOMS_REACHED',
      `現在開催中のルームが上限（${CHAT_V2_MAX_ROOMS}部屋）に達しているため作成できません。既存ルームの終了をお待ちください。`
    );
  }

  return { room: result.room };
};

/**
 * 講師（検証環境管理者）が使用済みルームを強制終了する
 *
 * 1. 環境変数 CHAT_V2_ADMIN_KEY による管理キー検証
 * 2. roomId（UUID）の形式検証
 * 3. DB 上でルーム終了確定＆残席全解放
 * 4. Socket.IO 経由で同一ルーム接続中クライアントへ終了通知＆購読切り離し
 *
 * @param params.roomId   終了対象ルーム ID
 * @param params.adminKey リクエストヘッダー x-admin-key の値
 */
export const closeRoomByAdmin = async (params: {
  roomId: unknown;
  adminKey: unknown;
}): Promise<CloseRoomResponseData> => {
  validationService.verifyAdminKey(params.adminKey);
  const roomId = validationService.validateRoomId(params.roomId);

  const result = await roomModel.closeRoomByAdmin(roomId);
  if (!result.found) {
    throw new ChatV2Error(
      404,
      'ROOM_NOT_FOUND',
      '指定されたルームが見つかりません'
    );
  }

  // 接続中のクライアントに終了を通知し、以降の新着受信を完全に遮断する
  socketService.broadcastRoomClosed(roomId, 'ADMIN_CLOSED');

  return {
    closed: true,
    roomId,
    alreadyClosed: result.alreadyClosed,
    releasedSeats: result.releasedSeats,
  };
};