/**
 * ============================================================================
 * リアルタイムチャット V2 コントローラー層（REST API）
 * 配置先: my-express-site/src/apps/chat_v2/chatV2Controller.ts
 *
 * 役割:
 * - /api/v2/chat 配下の各 HTTP リクエストからパラメータ・ヘッダー・ボディを安全に抽出
 * - 業務処理を各 Service（roomService / seatService / messageService）へ委譲
 * - 既存機能と統一された JSON フォーマット（{ data } / { error: { code, message } }）で応答
 * - ChatV2Error・DB 接続障害（503）・予期せぬ例外（500）を安全にハンドリング
 *   （パスワード・seatToken・管理キー等の機密情報をログへ一切出力しない）
 *
 * 参照関係:
 * - express
 * - ./chatV2Types.js
 * - ./services/roomService.js
 * - ./services/seatService.js
 * - ./services/messageService.js
 * ============================================================================
 */

import type { Request, Response } from 'express';
import { ChatV2Error, isDatabaseUnavailableError } from './chatV2Types.js';
import * as roomService from './services/roomService.js';
import * as seatService from './services/seatService.js';
import * as messageService from './services/messageService.js';

/**
 * リクエストボディを安全に Record<string, unknown> として抽出するヘルパー
 * （application/json および text/plain の JSON 文字列の双方に対応）
 */
const extractBodyObject = (req: Request): Record<string, unknown> => {
  if (typeof req.body === 'string') {
    try {
      const parsed: unknown = JSON.parse(req.body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }

  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }

  return {};
};

/**
 * パスパラメータから単一文字列を安全に取得するヘルパー（Express 5 型対応）
 */
const extractSingleParam = (value: string | string[] | undefined): unknown => {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
};

/**
 * 例外を統一フォーマットのエラーレスポンスへ変換して返却する
 * ※ リクエストボディやパスワード・トークン等の機密情報はログに出力しない
 */
const handleError = (
  res: Response,
  context: string,
  error: unknown,
  fallbackMessage: string
): void => {
  if (error instanceof ChatV2Error) {
    if (error.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
    }

    res.status(error.status).json({
      error: {
        code: error.code,
        message: error.message,
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      },
    });
    return;
  }

  // 予期せぬエラーのみ、コンテキストとエラー概要をログへ記録する
  console.error(`[chatV2Controller] ${context}:`, error);

  if (isDatabaseUnavailableError(error)) {
    res.status(503).json({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message:
          'データベース接続に一時的な問題が発生しました。しばらく待ってから再度お試しください。',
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

// ----------------------------------------------------------------------------
// ルーム管理ハンドラー
// ----------------------------------------------------------------------------

/**
 * GET /api/v2/chat/rooms
 * 開催中ルーム一覧・現在席数・開催部屋数を取得する（終了済みルームは自動除外）
 */
export const listRoomsHandler = async (
  _req: Request,
  res: Response
): Promise<void> => {
  try {
    const data = await roomService.listRooms();
    res.status(200).json({ data });
  } catch (error) {
    handleError(
      res,
      'listRoomsHandler',
      error,
      'ルーム一覧の取得中にエラーが発生しました'
    );
  }
};

/**
 * POST /api/v2/chat/rooms
 * 新規ルームを作成する（最大5部屋制限・原子的排他制御）
 */
export const createRoomHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const data = await roomService.createRoom({
      name: body.name,
      password: body.password,
      durationMinutes: body.durationMinutes,
    });

    res.status(201).json({ data });
  } catch (error) {
    handleError(
      res,
      'createRoomHandler',
      error,
      'ルームの作成中にエラーが発生しました'
    );
  }
};

// ----------------------------------------------------------------------------
// 入室・復帰・退出ハンドラー
// ----------------------------------------------------------------------------

/**
 * POST /api/v2/chat/rooms/:roomId/join
 * パスワード照合・試行制限・原子的入室（最大5席）・最新20件履歴取得
 */
export const joinRoomHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const data = await seatService.joinRoom({
      roomId: extractSingleParam(req.params.roomId),
      tabId: body.tabId,
      password: body.password,
    });

    res.status(200).json({ data });
  } catch (error) {
    handleError(
      res,
      'joinRoomHandler',
      error,
      'ルームへの入室処理中にエラーが発生しました'
    );
  }
};

/**
 * POST /api/v2/chat/rooms/:roomId/resume
 * 同一タブの有効な入室情報で席を再利用して復帰し、最新20件の履歴を読み直す
 */
export const resumeRoomHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const data = await seatService.resumeRoom({
      roomId: extractSingleParam(req.params.roomId),
      tabId: body.tabId,
      seatToken: body.seatToken,
    });

    res.status(200).json({ data });
  } catch (error) {
    handleError(
      res,
      'resumeRoomHandler',
      error,
      'ルームへの復帰処理中にエラーが発生しました'
    );
  }
};

/**
 * POST /api/v2/chat/rooms/:roomId/leave
 * 明示的退出を行い、当該タブの席を解放する
 */
export const leaveRoomHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const data = await seatService.leaveRoom({
      roomId: extractSingleParam(req.params.roomId),
      tabId: body.tabId,
      seatToken: body.seatToken,
    });

    res.status(200).json({ data });
  } catch (error) {
    handleError(
      res,
      'leaveRoomHandler',
      error,
      'ルームからの退出処理中にエラーが発生しました'
    );
  }
};

// ----------------------------------------------------------------------------
// メッセージ履歴取得・投稿ハンドラー
// ----------------------------------------------------------------------------

/**
 * GET /api/v2/chat/rooms/:roomId/messages
 * 入室許可済みクライアント向けに最新20件または afterId 以降の差分メッセージを取得する
 * （認証情報は URL クエリではなく x-tab-id / x-seat-token ヘッダーで受け取る）
 */
export const getMessagesHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const data = await messageService.getMessages({
      roomId: extractSingleParam(req.params.roomId),
      tabId: req.header('x-tab-id'),
      seatToken: req.header('x-seat-token'),
      afterId: req.query.afterId,
    });

    res.status(200).json({ data });
  } catch (error) {
    handleError(
      res,
      'getMessagesHandler',
      error,
      'メッセージ履歴の取得中にエラーが発生しました'
    );
  }
};

/**
 * POST /api/v2/chat/rooms/:roomId/messages
 * 許可済み席を検証した上でメッセージを保存し、同一ルームへリアルタイム配信する
 */
export const postMessageHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const body = extractBodyObject(req);
    const message = await messageService.postMessage({
      roomId: extractSingleParam(req.params.roomId),
      tabId: body.tabId,
      seatToken: body.seatToken,
      username: body.username,
      comment: body.comment,
    });

    res.status(201).json({
      data: {
        message,
      },
    });
  } catch (error) {
    handleError(
      res,
      'postMessageHandler',
      error,
      'メッセージの送信中にエラーが発生しました'
    );
  }
};

// ----------------------------------------------------------------------------
// 講師（検証環境管理者）用ハンドラー
// ----------------------------------------------------------------------------

/**
 * POST /api/v2/chat/admin/rooms/:roomId/close
 * 環境変数 CHAT_V2_ADMIN_KEY で保護された使用済みルーム強制終了 API
 */
export const closeRoomByAdminHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const data = await roomService.closeRoomByAdmin({
      roomId: extractSingleParam(req.params.roomId),
      adminKey: req.header('x-admin-key'),
    });

    res.status(200).json({ data });
  } catch (error) {
    handleError(
      res,
      'closeRoomByAdminHandler',
      error,
      'ルームの強制終了処理中にエラーが発生しました'
    );
  }
};