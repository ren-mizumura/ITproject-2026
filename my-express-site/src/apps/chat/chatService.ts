/**
 * ============================================================================
 * リアルタイムチャット機能 サービス層（Socket.IO / ブロードキャスト / 共通検証）
 * 配置先: my-express-site/src/apps/chat/chatService.ts
 *
 * 役割:
 *   - Socket.IO サーバーの初期化とルームイベント制御（chat:join / chat:send / chat:heartbeat / disconnect）
 *   - 環境変数 REDIS_URL 設定時の任意 Redis Adapter 連携（未導入・障害時は安全にフォールバック）
 *   - REST API（chatController）と共有する入力バリデーションおよびブロードキャスト関数
 * ============================================================================
 */

import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import * as chatModel from './chatModel.js';
import type { ChatMessage } from './chatModel.js';

/** 共有チャットルーム名（1ルーム固定） */
export const CHAT_ROOM_NAME = 'main-room';

/** バリデーション定数 */
export const USERNAME_MAX_LENGTH = 30;
export const COMMENT_MAX_LENGTH = 500;
const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{16,64}$/;

/** 満席時の統一エラーメッセージ */
export const ROOM_FULL_MESSAGE =
  '現在チャットルームは満席（5/5名）のため入室できません。しばらく待ってから再度お試しください。';

/** バリデーション結果の型定義 */
export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: string; message: string };

/** Socket.IO Ack レスポンスの共通型 */
type SocketAckResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

type SocketAckCallback<T = unknown> = (response: SocketAckResponse<T>) => void;

/** 初期化済み Socket.IO サーバーインスタンス */
let ioInstance: SocketIOServer | null = null;

/**
 * sessionId の形式を検証する（REST / Socket 共通）
 */
export const validateSessionId = (raw: unknown): ValidationResult<string> => {
  if (raw === undefined || raw === null) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'sessionIdは必須です',
    };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'sessionIdは文字列である必要があります',
    };
  }
  const trimmed = raw.trim();
  if (!SESSION_ID_REGEX.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'sessionIdの形式が不正です',
    };
  }
  return { ok: true, value: trimmed };
};

/**
 * ユーザー名とコメントの入力値を検証する（REST / Socket 共通）
 */
export const validateMessageInput = (
  rawUsername: unknown,
  rawComment: unknown
): ValidationResult<{ username: string; comment: string }> => {
  if (rawUsername === undefined || rawUsername === null) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'ユーザー名は必須です',
    };
  }
  if (typeof rawUsername !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'ユーザー名は文字列である必要があります',
    };
  }

  if (rawComment === undefined || rawComment === null) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'コメントは必須です',
    };
  }
  if (typeof rawComment !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: 'コメントは文字列である必要があります',
    };
  }

  const trimmedUsername = rawUsername.trim();
  if (trimmedUsername.length === 0 || trimmedUsername.length > USERNAME_MAX_LENGTH) {
    return {
      ok: false,
      status: 422,
      code: 'UNPROCESSABLE_ENTITY',
      message: `ユーザー名は1〜${USERNAME_MAX_LENGTH}文字で入力してください`,
    };
  }

  const trimmedComment = rawComment.trim();
  if (trimmedComment.length === 0 || trimmedComment.length > COMMENT_MAX_LENGTH) {
    return {
      ok: false,
      status: 422,
      code: 'UNPROCESSABLE_ENTITY',
      message: `コメントは1〜${COMMENT_MAX_LENGTH}文字で入力してください`,
    };
  }

  return {
    ok: true,
    value: {
      username: trimmedUsername,
      comment: trimmedComment,
    },
  };
};

/**
 * Socket.IO 経由で全参加クライアントへ新着メッセージをブロードキャストする
 * （REST API 経由の投稿時にも chatController から呼び出される）
 */
export const broadcastMessage = (message: ChatMessage): void => {
  if (!ioInstance) {
    return;
  }
  ioInstance.to(CHAT_ROOM_NAME).emit('chat:message', message);
};

/**
 * Socket.IO 経由で全参加クライアントへ最新の参加者数をブロードキャストする
 */
export const broadcastPresence = (activeCount: number): void => {
  if (!ioInstance) {
    return;
  }
  ioInstance.to(CHAT_ROOM_NAME).emit('chat:presence', {
    activeCount,
    maxCapacity: chatModel.CHAT_MAX_CAPACITY,
  });
};

/**
 * 環境変数 REDIS_URL が設定されている場合のみ Redis Adapter を接続する
 * パッケージ未導入または Redis 障害時は警告を出して通常アダプターへ安全にフォールバックする
 */
const tryAttachRedisAdapter = async (io: SocketIOServer): Promise<void> => {
  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) {
    return;
  }

  try {
    // 任意パッケージ未導入でも TypeScript ビルドを通すため、変数経由で動的インポートする
    const redisModuleName = 'redis';
    const adapterModuleName = '@socket.io/redis-adapter';

    const redisMod = (await import(redisModuleName)) as {
      createClient: (options: { url: string }) => {
        connect: () => Promise<void>;
        duplicate: () => {
          connect: () => Promise<void>;
          on: (event: string, listener: (err: unknown) => void) => void;
        };
        on: (event: string, listener: (err: unknown) => void) => void;
      };
    };
    const adapterMod = (await import(adapterModuleName)) as {
      createAdapter: (pubClient: unknown, subClient: unknown) => unknown;
    };

    const pubClient = redisMod.createClient({ url: redisUrl });
    const subClient = pubClient.duplicate();

    pubClient.on('error', (err) => {
      console.error('[chatService] Redis pubClient error:', err);
    });
    subClient.on('error', (err) => {
      console.error('[chatService] Redis subClient error:', err);
    });

    await Promise.all([pubClient.connect(), subClient.connect()]);
    io.adapter(adapterMod.createAdapter(pubClient, subClient) as Parameters<SocketIOServer['adapter']>[0]);
    console.log('[chatService] Socket.IO Redis Adapter を有効化しました');
  } catch (error) {
    console.warn(
      '[chatService] Redis Adapter の初期化をスキップし、通常アダプター＋DB同期で動作します:',
      error instanceof Error ? error.message : error
    );
  }
};

/**
 * Ack コールバックが存在する場合のみ安全に呼び出すヘルパー
 */
const safeAck = <T>(ack: unknown, payload: SocketAckResponse<T>): void => {
  if (typeof ack === 'function') {
    (ack as SocketAckCallback<T>)(payload);
  }
};

/**
 * 同一 sessionId を持つ別のアクティブ Socket がルーム内に残っているか確認する
 * （リロード直後の瞬断や再接続時の誤離脱を防止）
 */
const hasAnotherSocketWithSession = async (
  io: SocketIOServer,
  sessionId: string,
  excludeSocketId: string
): Promise<boolean> => {
  const sockets = await io.in(CHAT_ROOM_NAME).fetchSockets();
  return sockets.some(
    (s) => s.id !== excludeSocketId && s.data?.sessionId === sessionId
  );
};

/**
 * Socket.IO サーバーを初期化し、チャットイベントハンドラーを登録する
 */
export const initChatSocket = (httpServer: HttpServer): SocketIOServer => {
  if (ioInstance) {
    return ioInstance;
  }

  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    pingInterval: 20000,
    pingTimeout: 20000,
  });

  ioInstance = io;

  // REDIS_URL が設定されていればバックグラウンドで Redis Adapter を接続（失敗しても起動は止めない）
  void tryAttachRedisAdapter(io);

  io.on('connection', (socket: Socket) => {
    // --------------------------------------------------------
    // 1. ルーム入室・再接続同期 (chat:join)
    // --------------------------------------------------------
    socket.on('chat:join', async (payload: unknown, ack?: unknown) => {
      try {
        const body = (payload && typeof payload === 'object' ? payload : {}) as {
          sessionId?: unknown;
        };
        const sessionCheck = validateSessionId(body.sessionId);
        if (!sessionCheck.ok) {
          safeAck(ack, {
            ok: false,
            error: { code: sessionCheck.code, message: sessionCheck.message },
          });
          return;
        }

        const sessionId = sessionCheck.value;
        const joinResult = await chatModel.joinRoomAtomically(sessionId);

        if (!joinResult.joined) {
          safeAck(ack, {
            ok: false,
            error: { code: 'ROOM_FULL', message: ROOM_FULL_MESSAGE },
          });
          return;
        }

        socket.data.sessionId = sessionId;
        await socket.join(CHAT_ROOM_NAME);

        const messages = await chatModel.getRecentMessages(chatModel.CHAT_HISTORY_LIMIT);

        // 全参加者へ最新の人数を配信
        broadcastPresence(joinResult.activeCount);

        safeAck(ack, {
          ok: true,
          data: {
            joined: true,
            activeCount: joinResult.activeCount,
            maxCapacity: joinResult.maxCapacity,
            messages,
          },
        });
      } catch (error) {
        console.error('[chatService] chat:join error:', error);
        const isDbDown = chatModel.isDatabaseUnavailableError(error);
        safeAck(ack, {
          ok: false,
          error: {
            code: isDbDown ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_SERVER_ERROR',
            message: isDbDown
              ? 'データベース接続に一時的な問題が発生しました。しばらく待ってから再試行してください。'
              : '入室処理中にエラーが発生しました。',
          },
        });
      }
    });

    // --------------------------------------------------------
    // 2. メッセージ送信 (chat:send)
    // --------------------------------------------------------
    socket.on('chat:send', async (payload: unknown, ack?: unknown) => {
      try {
        const body = (payload && typeof payload === 'object' ? payload : {}) as {
          sessionId?: unknown;
          username?: unknown;
          comment?: unknown;
        };

        const sessionCheck = validateSessionId(body.sessionId ?? socket.data?.sessionId);
        if (!sessionCheck.ok) {
          safeAck(ack, {
            ok: false,
            error: { code: sessionCheck.code, message: sessionCheck.message },
          });
          return;
        }

        const inputCheck = validateMessageInput(body.username, body.comment);
        if (!inputCheck.ok) {
          safeAck(ack, {
            ok: false,
            error: { code: inputCheck.code, message: inputCheck.message },
          });
          return;
        }

        const sessionId = sessionCheck.value;
        const isActive = await chatModel.touchActiveSession(sessionId);
        if (!isActive) {
          safeAck(ack, {
            ok: false,
            error: {
              code: 'NOT_JOINED',
              message: 'ルームに入室していないか、セッションの有効期限が切れました。再接続してください。',
            },
          });
          return;
        }

        const savedMessage = await chatModel.createMessage(
          inputCheck.value.username,
          inputCheck.value.comment
        );

        broadcastMessage(savedMessage);

        safeAck(ack, {
          ok: true,
          data: savedMessage,
        });
      } catch (error) {
        console.error('[chatService] chat:send error:', error);
        const isDbDown = chatModel.isDatabaseUnavailableError(error);
        safeAck(ack, {
          ok: false,
          error: {
            code: isDbDown ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_SERVER_ERROR',
            message: isDbDown
              ? 'データベース接続に一時的な問題が発生しました。少し時間をおいて再送信してください。'
              : 'メッセージの送信中にエラーが発生しました。',
          },
        });
      }
    });

    // --------------------------------------------------------
    // 3. 生存通知 (chat:heartbeat)
    // --------------------------------------------------------
    socket.on('chat:heartbeat', async (payload: unknown, ack?: unknown) => {
      try {
        const body = (payload && typeof payload === 'object' ? payload : {}) as {
          sessionId?: unknown;
        };
        const sessionCheck = validateSessionId(body.sessionId ?? socket.data?.sessionId);
        if (!sessionCheck.ok) {
          safeAck(ack, {
            ok: false,
            error: { code: sessionCheck.code, message: sessionCheck.message },
          });
          return;
        }

        const joinResult = await chatModel.joinRoomAtomically(sessionCheck.value);
        if (!joinResult.joined) {
          safeAck(ack, {
            ok: false,
            error: { code: 'ROOM_FULL', message: ROOM_FULL_MESSAGE },
          });
          return;
        }

        safeAck(ack, {
          ok: true,
          data: {
            activeCount: joinResult.activeCount,
            maxCapacity: joinResult.maxCapacity,
          },
        });
      } catch (error) {
        console.error('[chatService] chat:heartbeat error:', error);
        safeAck(ack, {
          ok: false,
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: '接続維持の確認中にエラーが発生しました。',
          },
        });
      }
    });

    // --------------------------------------------------------
    // 4. 切断時の定員枠解放 (disconnect)
    // --------------------------------------------------------
    socket.on('disconnect', async () => {
      try {
        const sessionId = socket.data?.sessionId as string | undefined;
        if (!sessionId) {
          return;
        }

        // 同じ sessionId の別ソケットが残っている場合は離脱扱いにしない
        const stillConnected = await hasAnotherSocketWithSession(io, sessionId, socket.id);
        if (stillConnected) {
          return;
        }

        const remainingCount = await chatModel.leaveRoom(sessionId);
        broadcastPresence(remainingCount);
      } catch (error) {
        console.error('[chatService] disconnect cleanup error:', error);
      }
    });
  });

  return io;
};