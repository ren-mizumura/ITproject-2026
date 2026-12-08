/**
 * ============================================================================
 * リアルタイムチャット機能 コントローラー層（REST API）
 * 配置先: my-express-site/src/apps/chat/chatController.ts
 *
 * 役割:
 *   - 入室（5名定員判定）・履歴/差分取得・メッセージ投稿・Heartbeat・離脱の各ハンドラー
 *   - 既存の todoController / aiController と統一された JSON レスポンス・エラー形式
 *   - DB 接続障害時の 503 返却および非クラッシュ保証
 * ============================================================================
 */

import type { Request, Response } from 'express';
import * as chatModel from './chatModel.js';
import * as chatService from './chatService.js';

/** PostgreSQL INTEGER 型の最大値 */
const PG_INT_MAX = 2147483647;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;

/**
 * 予期せぬエラーを統一フォーマットのエラーレスポンスへ変換する
 */
const handleServerError = (
  res: Response,
  context: string,
  error: unknown,
  fallbackMessage: string
): void => {
  console.error(`[chatController] ${context}:`, error);

  if (chatModel.isDatabaseUnavailableError(error)) {
    res.status(503).json({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'データベース接続に一時的な問題が発生しました。しばらく待ってから再度お試しください。',
      },
    });
    return;
  }

  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: fallbackMessage,
    },
  });
};

/**
 * sendBeacon の text/plain 送信にも対応したリクエストボディ抽出ヘルパー
 */
const extractBodyObject = (req: Request): Record<string, unknown> => {
  if (typeof req.body === 'string') {
    try {
      const parsed: unknown = JSON.parse(req.body);
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }

  if (req.body && typeof req.body === 'object') {
    return req.body as Record<string, unknown>;
  }

  return {};
};

/**
 * POST /api/v1/chat/join
 * ルーム入室（原子的5名定員判定）＋最新20件履歴の取得
 */
export const joinRoomHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const sessionCheck = chatService.validateSessionId(body.sessionId);
    if (!sessionCheck.ok) {
      res.status(sessionCheck.status).json({
        error: { code: sessionCheck.code, message: sessionCheck.message },
      });
      return;
    }

    const joinResult = await chatModel.joinRoomAtomically(sessionCheck.value);
    if (!joinResult.joined) {
      res.status(409).json({
        error: {
          code: 'ROOM_FULL',
          message: chatService.ROOM_FULL_MESSAGE,
        },
      });
      return;
    }

    const messages = await chatModel.getRecentMessages(chatModel.CHAT_HISTORY_LIMIT);

    // Socket.IO 接続中のクライアントへ最新人数を通知
    chatService.broadcastPresence(joinResult.activeCount);

    res.status(200).json({
      data: {
        joined: true,
        activeCount: joinResult.activeCount,
        maxCapacity: joinResult.maxCapacity,
        messages,
      },
    });
  } catch (error) {
    handleServerError(res, 'joinRoomHandler', error, 'ルームへの入室処理中にエラーが発生しました');
  }
};

/**
 * GET /api/v1/chat/messages
 * 最新履歴（20件）または afterId 以降の差分メッセージと現在参加者数を取得する
 */
export const getMessagesHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawAfterId = req.query.afterId;
    let afterId: number | null = null;

    if (rawAfterId !== undefined && rawAfterId !== '') {
      if (typeof rawAfterId !== 'string' || !POSITIVE_INT_REGEX.test(rawAfterId)) {
        res.status(400).json({
          error: {
            code: 'BAD_REQUEST',
            message: 'afterIdは正の整数で指定してください',
          },
        });
        return;
      }

      const parsed = Number(rawAfterId);
      if (!Number.isSafeInteger(parsed) || parsed > PG_INT_MAX) {
        res.status(400).json({
          error: {
            code: 'BAD_REQUEST',
            message: 'afterIdの値が範囲外です',
          },
        });
        return;
      }
      afterId = parsed;
    }

    const [messages, activeCount] = await Promise.all([
      afterId !== null
        ? chatModel.getMessagesAfterId(afterId, chatModel.CHAT_DIFF_LIMIT)
        : chatModel.getRecentMessages(chatModel.CHAT_HISTORY_LIMIT),
      chatModel.getActiveParticipantCount(),
    ]);

    res.status(200).json({
      data: {
        activeCount,
        maxCapacity: chatModel.CHAT_MAX_CAPACITY,
        messages,
      },
    });
  } catch (error) {
    handleServerError(res, 'getMessagesHandler', error, 'メッセージ履歴の取得中にエラーが発生しました');
  }
};

/**
 * POST /api/v1/chat/messages
 * メッセージを DB へ保存し、Socket.IO 接続クライアントへブロードキャストする
 */
export const postMessageHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const body = extractBodyObject(req);

    const sessionCheck = chatService.validateSessionId(body.sessionId);
    if (!sessionCheck.ok) {
      res.status(sessionCheck.status).json({
        error: { code: sessionCheck.code, message: sessionCheck.message },
      });
      return;
    }

    const inputCheck = chatService.validateMessageInput(body.username, body.comment);
    if (!inputCheck.ok) {
      res.status(inputCheck.status).json({
        error: { code: inputCheck.code, message: inputCheck.message },
      });
      return;
    }

    // 入室済みかつ有効期限内のセッションであるか確認（満席拒否クライアントの不正送信を防止）
    const isActive = await chatModel.touchActiveSession(sessionCheck.value);
    if (!isActive) {
      res.status(403).json({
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

    // REST API 経由の投稿でも Socket.IO 参加中クライアントへリアルタイム配信する
    chatService.broadcastMessage(savedMessage);

    res.status(201).json({
      data: savedMessage,
    });
  } catch (error) {
    handleServerError(res, 'postMessageHandler', error, 'メッセージの投稿中にエラーが発生しました');
  }
};

/**
 * POST /api/v1/chat/heartbeat
 * アクティブセッションの生存日時を更新する
 */
export const heartbeatHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const sessionCheck = chatService.validateSessionId(body.sessionId);
    if (!sessionCheck.ok) {
      res.status(sessionCheck.status).json({
        error: { code: sessionCheck.code, message: sessionCheck.message },
      });
      return;
    }

    const joinResult = await chatModel.joinRoomAtomically(sessionCheck.value);
    if (!joinResult.joined) {
      res.status(409).json({
        error: {
          code: 'ROOM_FULL',
          message: chatService.ROOM_FULL_MESSAGE,
        },
      });
      return;
    }

    res.status(200).json({
      data: {
        activeCount: joinResult.activeCount,
        maxCapacity: joinResult.maxCapacity,
      },
    });
  } catch (error) {
    handleServerError(res, 'heartbeatHandler', error, '接続状態の更新中にエラーが発生しました');
  }
};

/**
 * POST /api/v1/chat/leave
 * ルームから明示的に離脱し、定員枠を解放する（navigator.sendBeacon 対応）
 */
export const leaveRoomHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const sessionCheck = chatService.validateSessionId(body.sessionId);
    if (!sessionCheck.ok) {
      res.status(sessionCheck.status).json({
        error: { code: sessionCheck.code, message: sessionCheck.message },
      });
      return;
    }

    const remainingCount = await chatModel.leaveRoom(sessionCheck.value);
    chatService.broadcastPresence(remainingCount);

    res.status(204).send();
  } catch (error) {
    handleServerError(res, 'leaveRoomHandler', error, '離脱処理中にエラーが発生しました');
  }
};