/**
 * ============================================================================
 * リアルタイムチャット V2 サービス層：入室・認証・復帰・席管理業務処理
 * 配置先: my-express-site/src/apps/chat_v2/services/seatService.ts
 *
 * 役割:
 * - ルーム開催確認 → パスワード試行制限確認 → ハッシュ照合 → 原子的入室（最大5席）
 * - 同一タブの有効席による復帰（席再利用・二重カウント防止・最新20件履歴再取得）
 * - 投稿・履歴閲覧・Socket.IO 購読で共通利用する有効席検証
 * - 明示退出時の席解放と Socket.IO 経由の参加席数更新通知
 *
 * 参照関係:
 * - ../chatV2Types.js
 * - ../models/roomModel.js
 * - ../models/seatModel.js
 * - ../models/messageModel.js
 * - ./validationService.js
 * - ./socketService.js
 * ============================================================================
 */

import {
  CHAT_V2_AUTH_MAX_FAILURES,
  CHAT_V2_HISTORY_LIMIT,
  CHAT_V2_MAX_SEATS_PER_ROOM,
  ChatV2Error,
  type ChatV2RoomPublic,
  type JoinOrResumeResponseData,
} from '../chatV2Types.js';
import * as roomModel from '../models/roomModel.js';
import * as seatModel from '../models/seatModel.js';
import * as messageModel from '../models/messageModel.js';
import * as validationService from './validationService.js';
import * as socketService from './socketService.js';

/** 満席時の統一エラーメッセージ */
const ROOM_FULL_MESSAGE = `現在このルームは満席（${CHAT_V2_MAX_SEATS_PER_ROOM}/${CHAT_V2_MAX_SEATS_PER_ROOM}名）のため入室できません。しばらく待ってから再度お試しください。`;

/** ルーム終了時の統一エラーメッセージ */
const ROOM_CLOSED_MESSAGE =
  'このルームは終了しました。新しいルームを作成するか、別の開催中ルームへ参加してください。';

/** 明示退出 API / Socket の返却データ型 */
export interface LeaveRoomResponseData {
  left: true;
  activeSeats: number;
  maxSeats: number;
}

/** 有効席検証の成功結果型 */
export interface VerifiedSeatResult {
  room: ChatV2RoomPublic;
  seatToken: string;
}

/**
 * tabId からパスワード試行制限用の clientKey を生成する
 */
const toAuthClientKey = (tabId: string): string => `tab:${tabId}`;

/**
 * パスワード照合付きルーム入室処理
 *
 * 1. roomId / tabId / password の入力検証
 * 2. ルームの存在および開催状態の確認（終了済みなら 410 ROOM_CLOSED）
 * 3. DB 上の試行制限（5回連続失敗で60秒ロック）を確認
 * 4. scrypt ハッシュ照合（不一致なら失敗回数を記録し 401 または 429）
 * 5. 一致時は失敗回数をリセットし、原子的席確保（最大5席・同一タブ再利用・1タブ1ルーム制御）
 * 6. 最新20件のメッセージ履歴を古い順で取得し、席数更新を通知して返却
 */
export const joinRoom = async (params: {
  roomId: unknown;
  tabId: unknown;
  password: unknown;
}): Promise<JoinOrResumeResponseData> => {
  const roomId = validationService.validateRoomId(params.roomId);
  const tabId = validationService.validateTabId(params.tabId);
  const password = validationService.validateJoinPassword(params.password);

  // 1. ルームの存在と開催状態を確認（期限切れならここで自動終了される）
  const roomStatus = await roomModel.findRoomByIdWithStatus(roomId);
  if (!roomStatus) {
    throw new ChatV2Error(
      404,
      'ROOM_NOT_FOUND',
      '指定されたルームが見つかりません'
    );
  }
  if (!roomStatus.isActive) {
    throw new ChatV2Error(410, 'ROOM_CLOSED', ROOM_CLOSED_MESSAGE);
  }

  // 2. パスワード試行制限の確認（マルチインスタンス対応のため DB を正とする）
  const clientKey = toAuthClientKey(tabId);
  const lockStatus = await seatModel.checkAuthLockStatus(roomId, clientKey);
  if (lockStatus.isLocked) {
    throw new ChatV2Error(
      429,
      'TOO_MANY_ATTEMPTS',
      `パスワードの入力に連続して失敗したため一時ロック中です。あと約${lockStatus.retryAfterSeconds}秒待ってから再度お試しください。`,
      { retryAfterSeconds: lockStatus.retryAfterSeconds }
    );
  }

  // 3. パスワード照合（平文・ハッシュは一切ログに出力しない）
  const isPasswordValid = await validationService.verifyPassword(
    password,
    roomStatus.room.password_hash
  );
  if (!isPasswordValid) {
    const failure = await seatModel.recordAuthFailure(roomId, clientKey);
    if (failure.isLocked) {
      throw new ChatV2Error(
        429,
        'TOO_MANY_ATTEMPTS',
        `パスワードの入力に${CHAT_V2_AUTH_MAX_FAILURES}回連続で失敗したため、${failure.retryAfterSeconds}秒間入室を制限します。`,
        { retryAfterSeconds: failure.retryAfterSeconds }
      );
    }

    const remaining = Math.max(
      1,
      CHAT_V2_AUTH_MAX_FAILURES - failure.failedCount
    );
    throw new ChatV2Error(
      401,
      'INVALID_PASSWORD',
      `パスワードが正しくありません（ロックまで残り${remaining}回）`
    );
  }

  // 4. 照合成功時は失敗記録をリセット
  await seatModel.resetAuthAttempts(roomId, clientKey);

  // 5. ルーム単位アドバイザリロック付きで席を原子的に確保（最大5席・同一タブ再利用）
  const newSeatToken = validationService.generateSeatToken();
  const acquireResult = await seatModel.acquireSeatAtomically({
    roomId,
    tabId,
    newSeatToken,
    maxSeats: CHAT_V2_MAX_SEATS_PER_ROOM,
  });

  if (!acquireResult.acquired) {
    if (acquireResult.reason === 'ROOM_NOT_FOUND') {
      throw new ChatV2Error(
        404,
        'ROOM_NOT_FOUND',
        '指定されたルームが見つかりません'
      );
    }
    if (acquireResult.reason === 'ROOM_CLOSED') {
      throw new ChatV2Error(410, 'ROOM_CLOSED', ROOM_CLOSED_MESSAGE);
    }
    throw new ChatV2Error(409, 'ROOM_FULL', ROOM_FULL_MESSAGE);
  }

  // 1タブ1ルーム制約により自動解放された別ルームがあれば、そのルームの席数更新も通知する
  for (const prevRoomId of acquireResult.releasedPreviousRoomIds) {
    try {
      const prevActiveSeats = await seatModel.getActiveSeatCount(prevRoomId);
      socketService.broadcastPresence(
        prevRoomId,
        prevActiveSeats,
        CHAT_V2_MAX_SEATS_PER_ROOM
      );
    } catch (error) {
      console.error(
        '[chatV2:seatService] 前ルーム席数通知の更新に失敗しました:',
        error
      );
    }
  }

  // 6. 入室先ルームの最新20件履歴を取得（古い順 → 新しい順）
  const messages = await messageModel.getRecentMessages(
    roomId,
    CHAT_V2_HISTORY_LIMIT
  );

  // 同一ルームの接続クライアントへ最新席数を配信
  socketService.broadcastPresence(
    roomId,
    acquireResult.activeSeats,
    acquireResult.maxSeats
  );

  const publicRoom: ChatV2RoomPublic = {
    id: roomStatus.room.id,
    name: roomStatus.room.name,
    durationMinutes: roomStatus.room.duration_minutes,
    createdAt: roomStatus.room.created_at.toISOString(),
    expiresAt: roomStatus.room.expires_at.toISOString(),
    activeSeats: acquireResult.activeSeats,
    maxSeats: acquireResult.maxSeats,
  };

  return {
    room: publicRoom,
    seatToken: acquireResult.seatToken,
    reusedSeat: acquireResult.reusedSeat,
    messages,
  };
};

/**
 * 指定された (roomId, tabId, seatToken) が「開催中ルームの有効席」であるか検証する
 * （復帰・投稿・履歴取得・Socket.IO 購読の認可処理で共通利用）
 */
export const verifyActiveSeat = async (params: {
  roomId: unknown;
  tabId: unknown;
  seatToken: unknown;
  requireAuthHeader?: boolean;
}): Promise<VerifiedSeatResult> => {
  const roomId = validationService.validateRoomId(params.roomId);
  const tabId = validationService.validateTabId(
    params.tabId,
    params.requireAuthHeader
  );
  const seatToken = validationService.validateSeatToken(
    params.seatToken,
    params.requireAuthHeader
  );

  const verified = await seatModel.verifyAndTouchActiveSeat({
    roomId,
    tabId,
    seatToken,
  });

  if (!verified.valid) {
    if (verified.reason === 'ROOM_NOT_FOUND') {
      throw new ChatV2Error(
        404,
        'ROOM_NOT_FOUND',
        '指定されたルームが見つかりません'
      );
    }
    if (verified.reason === 'ROOM_CLOSED') {
      throw new ChatV2Error(410, 'ROOM_CLOSED', ROOM_CLOSED_MESSAGE);
    }
    throw new ChatV2Error(
      403,
      'SEAT_INVALID',
      'このルームの入室情報が無効か、すでに退出済みです。一覧からパスワードを入力して入室してください。'
    );
  }

  return {
    room: verified.room,
    seatToken: verified.seatToken,
  };
};

/**
 * 同一タブの有効な入室情報によるルーム復帰処理
 *
 * 通信切断やページリロード後でも、ルームが開催中かつ有効席が保持されていれば
 * 席を二重カウントせずに同じ席を再利用し、最新20件の履歴を読み直して返却する。
 */
export const resumeRoom = async (params: {
  roomId: unknown;
  tabId: unknown;
  seatToken: unknown;
}): Promise<JoinOrResumeResponseData> => {
  const verified = await verifyActiveSeat({
    roomId: params.roomId,
    tabId: params.tabId,
    seatToken: params.seatToken,
  });

  const messages = await messageModel.getRecentMessages(
    verified.room.id,
    CHAT_V2_HISTORY_LIMIT
  );

  return {
    room: verified.room,
    seatToken: verified.seatToken,
    reusedSeat: true,
    messages,
  };
};

/**
 * 明示的退出処理
 *
 * 対象タブの席を解放し、他タブが再利用できるようにしたうえで
 * 同一ルームの接続クライアントへ最新の参加席数を通知する。
 */
export const leaveRoom = async (params: {
  roomId: unknown;
  tabId: unknown;
  seatToken: unknown;
}): Promise<LeaveRoomResponseData> => {
  const roomId = validationService.validateRoomId(params.roomId);
  const tabId = validationService.validateTabId(params.tabId);
  const seatToken = validationService.validateSeatToken(params.seatToken);

  const releaseResult = await seatModel.releaseSeatAtomically({
    roomId,
    tabId,
    seatToken,
  });

  if (releaseResult.released) {
    socketService.broadcastPresence(
      roomId,
      releaseResult.activeSeats,
      releaseResult.maxSeats
    );
  }

  return {
    left: true,
    activeSeats: releaseResult.activeSeats,
    maxSeats: releaseResult.maxSeats,
  };
};