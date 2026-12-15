/**
 * ============================================================================
 * リアルタイムチャット V2 サービス層：Socket.IO 名前空間・ルーム別配信制御
 * 配置先: my-express-site/src/apps/chat_v2/services/socketService.ts
 *
 * 役割:
 * - 既存の Socket.IO サーバーインスタンス上に V2 専用名前空間（/chat-v2）を登録
 * - ルーム単位（room:{roomId}）での新着メッセージ・席数更新・終了通知の配信
 * - v2:join / v2:send / v2:leave イベントの認可検証と業務サービス連携
 * - disconnect 時に DB の席を解放しない設計（通信切断・タブ閉じ時も終了まで席を保持）
 *
 * 参照関係:
 * - socket.io
 * - ../chatV2Types.js
 * - ./seatService.js（席検証・明示退出）
 * - ./messageService.js（メッセージ投稿）
 * ============================================================================
 */

import type { Namespace, Server as SocketIOServer, Socket } from 'socket.io';
import {
  CHAT_V2_MAX_SEATS_PER_ROOM,
  CHAT_V2_SOCKET_NAMESPACE,
  ChatV2Error,
  isDatabaseUnavailableError,
  toSocketRoomName,
  type ChatV2Message,
} from '../chatV2Types.js';
import * as seatService from './seatService.js';
import * as messageService from './messageService.js';

/** Socket.IO Ack レスポンスの共通型 */
type SocketAckResponse<T = unknown> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        retryAfterSeconds?: number;
      };
    };

type SocketAckCallback<T = unknown> = (response: SocketAckResponse<T>) => void;

/** 初期化済み /chat-v2 名前空間インスタンス */
let v2Namespace: Namespace | null = null;

/**
 * Ack コールバックが存在する場合のみ安全に呼び出すヘルパー
 */
const safeAck = <T>(ack: unknown, payload: SocketAckResponse<T>): void => {
  if (typeof ack === 'function') {
    try {
      (ack as SocketAckCallback<T>)(payload);
    } catch (error) {
      console.error('[chatV2:socketService] Ack コールバック実行エラー:', error);
    }
  }
};

/**
 * 例外を Socket.IO Ack 用の統一エラー形式へ変換する
 * （パスワードやトークンなどの機密情報をログへ出力しない）
 */
const toSocketError = (
  context: string,
  error: unknown,
  fallbackMessage: string
): { code: string; message: string; retryAfterSeconds?: number } => {
  if (error instanceof ChatV2Error) {
    return {
      code: error.code,
      message: error.message,
      ...(error.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    };
  }

  console.error(`[chatV2:socketService] ${context}:`, error);

  if (isDatabaseUnavailableError(error)) {
    return {
      code: 'SERVICE_UNAVAILABLE',
      message:
        'データベース接続に一時的な問題が発生しました。しばらく待ってから再度お試しください。',
    };
  }

  return {
    code: 'INTERNAL_SERVER_ERROR',
    message: fallbackMessage,
  };
};

/**
 * ソケットが参加中の既存ルーム（room:*）をすべて購読解除する
 * （ルーム移動後に前ルームの新着が混入するのを防ぐ）
 */
const leaveAllJoinedV2Rooms = async (socket: Socket): Promise<void> => {
  for (const roomName of socket.rooms) {
    if (roomName !== socket.id && roomName.startsWith('room:')) {
      await socket.leave(roomName);
    }
  }
};

// ----------------------------------------------------------------------------
// ブロードキャスト関数（各 Service から呼び出される）
// ----------------------------------------------------------------------------

/**
 * 同一ルームの許可済み参加者へ保存済み新着メッセージを 1 件配信する
 * （別のルームへは絶対に配信しない）
 */
export const broadcastMessage = (
  roomId: string,
  message: ChatV2Message
): void => {
  if (!v2Namespace) {
    return;
  }
  v2Namespace.to(toSocketRoomName(roomId)).emit('v2:message', message);
};

/**
 * 同一ルームの参加者へ最新の参加席数を通知する
 */
export const broadcastPresence = (
  roomId: string,
  activeSeats: number,
  maxSeats: number = CHAT_V2_MAX_SEATS_PER_ROOM
): void => {
  if (!v2Namespace) {
    return;
  }
  v2Namespace.to(toSocketRoomName(roomId)).emit('v2:presence', {
    roomId,
    activeSeats,
    maxSeats,
  });
};

/**
 * ルーム終了（講師による強制終了または時間満了）を同一ルームの参加者へ通知し、
 * 以降の新着受信を完全に遮断するため該当ソケット群をルームから切り離す
 */
export const broadcastRoomClosed = (
  roomId: string,
  reason: 'EXPIRED' | 'ADMIN_CLOSED' = 'ADMIN_CLOSED'
): void => {
  if (!v2Namespace) {
    return;
  }
  const socketRoom = toSocketRoomName(roomId);
  v2Namespace.to(socketRoom).emit('v2:room_closed', {
    roomId,
    reason,
  });
  v2Namespace.in(socketRoom).socketsLeave(socketRoom);
};

// ----------------------------------------------------------------------------
// Socket.IO V2 名前空間の初期化・イベント登録
// ----------------------------------------------------------------------------

/**
 * 既存の Socket.IO サーバーに /chat-v2 名前空間を登録する
 * （V1 のデフォルト名前空間 "/" には影響を与えず、Redis Adapter 設定も共有する）
 */
export const initChatV2Socket = (io: SocketIOServer): void => {
  const nsp = io.of(CHAT_V2_SOCKET_NAMESPACE);
  v2Namespace = nsp;

  nsp.on('connection', (socket: Socket) => {
    /**
     * v2:join
     * 入室許可済みの (roomId, tabId, seatToken) を DB で検証し、
     * 開催中かつ有効席である場合のみ room:{roomId} への購読を許可する。
     */
    socket.on(
      'v2:join',
      async (
        payload: {
          roomId?: unknown;
          tabId?: unknown;
          seatToken?: unknown;
        },
        ack?: unknown
      ) => {
        try {
          const verified = await seatService.verifyActiveSeat({
            roomId: payload?.roomId,
            tabId: payload?.tabId,
            seatToken: payload?.seatToken,
          });

          // ルーム移動時の混線防止のため、前ルームの購読をすべて解除してから参加する
          await leaveAllJoinedV2Rooms(socket);
          await socket.join(toSocketRoomName(verified.room.id));
          socket.data.roomId = verified.room.id;

          safeAck(ack, {
            ok: true,
            data: {
              room: verified.room,
            },
          });
        } catch (error) {
          safeAck(ack, {
            ok: false,
            error: toSocketError(
              'v2:join',
              error,
              'ルームへのリアルタイム接続処理中にエラーが発生しました'
            ),
          });
        }
      }
    );

    /**
     * v2:send
     * REST API と同一の messageService.postMessage を呼び出し、
     * 認可・入力検証・DB 保存・同一ルームへのブロードキャストを実行する。
     */
    socket.on(
      'v2:send',
      async (
        payload: {
          roomId?: unknown;
          tabId?: unknown;
          seatToken?: unknown;
          username?: unknown;
          comment?: unknown;
        },
        ack?: unknown
      ) => {
        try {
          const savedMessage = await messageService.postMessage({
            roomId: payload?.roomId,
            tabId: payload?.tabId,
            seatToken: payload?.seatToken,
            username: payload?.username,
            comment: payload?.comment,
          });

          safeAck(ack, {
            ok: true,
            data: {
              message: savedMessage,
            },
          });
        } catch (error) {
          safeAck(ack, {
            ok: false,
            error: toSocketError(
              'v2:send',
              error,
              'メッセージの送信処理中にエラーが発生しました'
            ),
          });
        }
      }
    );

    /**
     * v2:leave
     * 明示的退出時に DB の席を解放し、ソケットのルーム購読を解除する。
     */
    socket.on(
      'v2:leave',
      async (
        payload: {
          roomId?: unknown;
          tabId?: unknown;
          seatToken?: unknown;
        },
        ack?: unknown
      ) => {
        try {
          const result = await seatService.leaveRoom({
            roomId: payload?.roomId,
            tabId: payload?.tabId,
            seatToken: payload?.seatToken,
          });

          await leaveAllJoinedV2Rooms(socket);
          socket.data.roomId = null;

          safeAck(ack, {
            ok: true,
            data: result,
          });
        } catch (error) {
          safeAck(ack, {
            ok: false,
            error: toSocketError(
              'v2:leave',
              error,
              'ルーム退出処理中にエラーが発生しました'
            ),
          });
        }
      }
    );

    /**
     * disconnect
     * V2 要件（WISH-CHAT-V2-006）に従い、通信切断・タブ閉じ時は DB の席を解放しない。
     * ルーム終了時刻までは席を保持し、同一タブ復帰時に同じ席を再利用できるようにする。
     */
    socket.on('disconnect', () => {
      socket.data.roomId = null;
    });
  });
};