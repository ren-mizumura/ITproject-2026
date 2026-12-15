/**
 * ============================================================================
 * リアルタイムチャット V2 サービス層：メッセージ送受信・履歴取得業務処理
 * 配置先: my-express-site/src/apps/chat_v2/services/messageService.ts
 *
 * 役割:
 * - 入室許可済みの有効席およびルーム開催状態を検証した上でのメッセージ投稿
 * - Neon DB へのメッセージ永続化と、同一ルーム参加者への Socket.IO リアルタイム配信
 * - 入室許可済みクライアント向けの最新 20 件履歴取得および afterId 差分取得
 *   （未入室・終了済みルームからの履歴閲覧や投稿を厳格に遮断する）
 *
 * 参照関係:
 * - ../chatV2Types.js
 * - ../models/messageModel.js
 * - ./validationService.js
 * - ./seatService.js
 * - ./socketService.js
 * ============================================================================
 */

import {
  CHAT_V2_DIFF_LIMIT,
  CHAT_V2_HISTORY_LIMIT,
  type ChatV2Message,
  type MessagesResponseData,
} from '../chatV2Types.js';
import * as messageModel from '../models/messageModel.js';
import * as validationService from './validationService.js';
import * as seatService from './seatService.js';
import * as socketService from './socketService.js';

/**
 * メッセージ投稿処理（REST API / Socket.IO 共通）
 *
 * 1. ユーザー名（1〜30文字）・コメント（1〜500文字）の入力検証
 * 2. 対象ルームが開催中かつ (roomId, tabId, seatToken) が有効席であるか検証
 *    （未入室・退出済みなら 403 SEAT_INVALID、終了済みなら 410 ROOM_CLOSED）
 * 3. Neon DB の chat_v2_messages へ永続化
 * 4. 同一ルーム（room:{roomId}）の接続クライアントへ保存済みメッセージを 1 件配信
 *
 * @param params.roomId    対象ルーム ID
 * @param params.tabId     タブ固有識別子
 * @param params.seatToken 入室許可トークン
 * @param params.username  投稿者名
 * @param params.comment   コメント本文
 */
export const postMessage = async (params: {
  roomId: unknown;
  tabId: unknown;
  seatToken: unknown;
  username: unknown;
  comment: unknown;
}): Promise<ChatV2Message> => {
  // 1. 入力内容の検証（V1 と統一基準）
  const validatedInput = validationService.validateMessageInput(
    params.username,
    params.comment
  );

  // 2. ルーム開催状態および有効席の認可検証（期限切れ時は自動終了扱い）
  const verified = await seatService.verifyActiveSeat({
    roomId: params.roomId,
    tabId: params.tabId,
    seatToken: params.seatToken,
  });

  // 3. DB へ保存
  const savedMessage = await messageModel.createMessage({
    roomId: verified.room.id,
    username: validatedInput.username,
    comment: validatedInput.comment,
  });

  // 4. 同一ルームの許可済み参加者へ即時配信（他ルームへは配信しない）
  socketService.broadcastMessage(verified.room.id, savedMessage);

  return savedMessage;
};

/**
 * メッセージ履歴または差分メッセージの取得処理（GET /api/v2/chat/rooms/:roomId/messages 用）
 *
 * 1. ヘッダー経由の (tabId, seatToken) と roomId により、開催中ルームの有効席であることを検証
 *    （認証ヘッダー欠落時は 401 UNAUTHORIZED、無効席は 403、終了済みは 410）
 * 2. afterId クエリの検証（未指定なら最新 20 件、指定ありなら afterId 以降の差分を昇順取得）
 * 3. メッセージ一覧に加え、現在の参加席数とルーム終了時刻を返却
 *
 * @param params.roomId    対象ルーム ID
 * @param params.tabId     x-tab-id ヘッダー値
 * @param params.seatToken x-seat-token ヘッダー値
 * @param params.afterId   差分取得の基準メッセージ ID（任意）
 */
export const getMessages = async (params: {
  roomId: unknown;
  tabId: unknown;
  seatToken: unknown;
  afterId?: unknown;
}): Promise<MessagesResponseData> => {
  // 1. afterId の形式検証（未指定時は null）
  const afterId = validationService.validateAfterId(params.afterId);

  // 2. ルーム開催状態および有効席の認可検証（未入室による履歴盗み見を完全遮断）
  const verified = await seatService.verifyActiveSeat({
    roomId: params.roomId,
    tabId: params.tabId,
    seatToken: params.seatToken,
    requireAuthHeader: true,
  });

  // 3. 履歴または差分を古い順 → 新しい順で取得
  const messages =
    afterId !== null
      ? await messageModel.getMessagesAfterId(
          verified.room.id,
          afterId,
          CHAT_V2_DIFF_LIMIT
        )
      : await messageModel.getRecentMessages(
          verified.room.id,
          CHAT_V2_HISTORY_LIMIT
        );

  return {
    activeSeats: verified.room.activeSeats,
    maxSeats: verified.room.maxSeats,
    expiresAt: verified.room.expiresAt,
    messages,
  };
};