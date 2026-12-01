/**
 * ============================================================================
 * AI対話アプリ V2 コントローラー層
 * 配置先: my-express-site/src/apps/ai/v2/aiV2Controller.ts
 *
 * 役割:
 *   /api/v2/ai 配下の HTTP リクエストを受け取り、パスパラメータおよびボディの
 *   バリデーション、aiV2Model（Neon DB）・aiV2Service（Gemini API）の呼び出し制御、
 *   および V1 / TODO アプリと統一された JSON 形式でのレスポンス・エラー返却を行う。
 *
 * 設計方針:
 *   - ESM 環境のため、相対インポートには .js 拡張子を付与する。
 *   - 成功レスポンスは { data: ... }（削除時は 204 No Content）、
 *     エラーレスポンスは { error: { code, message } } に統一する。
 *   - 対象会話が存在しない場合は Gemini API を呼び出さず 404 NOT_FOUND を返す。
 * ============================================================================
 */

import type { Request, Response } from 'express';
import * as aiV2Model from './aiV2Model.js';
import { generateReply, AiV2ServiceError } from './aiV2Service.js';

/**
 * 会話タイトルで許可する最大文字数（トリム後）
 */
const MAX_TITLE_LENGTH = 100;

/**
 * 1 回の質問で許可する最大文字数（トリム後）
 */
const MAX_MESSAGE_LENGTH = 2000;

/**
 * Gemini API へ文脈として渡す直近の会話履歴件数（10 往復 = 20 メッセージ）
 */
const RECENT_HISTORY_LIMIT = 20;

/**
 * PostgreSQL INTEGER 型の最大値（2^31 - 1）
 */
const MAX_POSTGRES_INT = 2_147_483_647;

/**
 * パスパラメータ :conversationId を正の 32bit 整数として検証・変換する
 *
 * @param rawId req.params.conversationId の生の値
 * @returns 有効な正の整数（不正な場合は null）
 */
const parseConversationId = (rawId: unknown): number | null => {
  if (typeof rawId !== 'string') {
    return null;
  }

  if (!/^[1-9]\d*$/.test(rawId)) {
    return null;
  }

  const parsed = Number(rawId);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_POSTGRES_INT) {
    return null;
  }

  return parsed;
};

/**
 * PostgreSQL / ネットワーク起因の DB 接続障害かどうかを判定するヘルパー
 * 該当する場合は 503 Service Unavailable として返却する
 *
 * @param error キャッチした例外オブジェクト
 * @returns DB 接続障害に該当する場合は true
 */
const isDatabaseUnavailableError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const errObj = error as { code?: unknown };
  if (typeof errObj.code !== 'string') {
    return false;
  }

  // Node.js ネットワーク系エラー、または PostgreSQL 接続系エラーコード（08xxx / 57P01〜03）
  const unavailableCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    '57P01', // admin_shutdown
    '57P02', // crash_shutdown
    '57P03', // cannot_connect_now
  ]);

  return unavailableCodes.has(errObj.code) || errObj.code.startsWith('08');
};

/**
 * 共通のサーバー・DB エラーレスポンス送出ヘルパー
 *
 * @param res Express Response オブジェクト
 * @param logLabel サーバーログ用ラベル
 * @param error キャッチした例外
 * @param fallbackMessage クライアントへ返す安全な汎用エラーメッセージ
 */
const handleUnexpectedError = (
  res: Response,
  logLabel: string,
  error: unknown,
  fallbackMessage: string
): void => {
  console.error(`[aiV2Controller] ${logLabel}:`, error);

  if (isDatabaseUnavailableError(error)) {
    res.status(503).json({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'データベースへの接続に失敗しました。時間をおいて再度お試しください',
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
 * 不正な conversationId に対する共通 400 エラーレスポンス送出ヘルパー
 */
const sendInvalidConversationIdError = (res: Response): void => {
  res.status(400).json({
    error: {
      code: 'BAD_REQUEST',
      message: 'conversationIdは正の整数である必要があります',
    },
  });
};

/**
 * 対象会話が見つからない場合の共通 404 エラーレスポンス送出ヘルパー
 */
const sendConversationNotFoundError = (res: Response): void => {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: '指定された会話が見つかりません',
    },
  });
};

/**
 * 会話一覧取得ハンドラー
 * GET /api/v2/ai/conversations
 */
export const getConversationsHandler = async (
  _req: Request,
  res: Response
): Promise<void> => {
  try {
    const conversations = await aiV2Model.getAllConversations();
    res.status(200).json({ data: conversations });
  } catch (error) {
    handleUnexpectedError(
      res,
      '会話一覧の取得に失敗しました',
      error,
      '会話一覧の取得に失敗しました'
    );
  }
};

/**
 * 新しい会話作成ハンドラー（手動タイトル設定）
 * POST /api/v2/ai/conversations
 */
export const createConversationHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const body = req.body as { title?: unknown } | undefined;
    const rawTitle = body?.title;

    // 1. バリデーション: 必須チェック（400）
    if (rawTitle === undefined || rawTitle === null) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'titleは必須です',
        },
      });
      return;
    }

    // 2. バリデーション: 型チェック（400）
    if (typeof rawTitle !== 'string') {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'titleは文字列である必要があります',
        },
      });
      return;
    }

    // 3. バリデーション: 文字数チェック（空白除去後 1〜100 文字）（422）
    const trimmedTitle = rawTitle.trim();
    if (trimmedTitle.length === 0 || trimmedTitle.length > MAX_TITLE_LENGTH) {
      res.status(422).json({
        error: {
          code: 'UNPROCESSABLE_ENTITY',
          message: `titleは1〜${MAX_TITLE_LENGTH}文字で入力してください`,
        },
      });
      return;
    }

    // 4. Neon へ新規会話を登録し 201 Created で返却
    const createdConversation = await aiV2Model.createConversation(trimmedTitle);
    res.status(201).json({ data: createdConversation });
  } catch (error) {
    handleUnexpectedError(
      res,
      '会話の作成に失敗しました',
      error,
      '会話の作成に失敗しました'
    );
  }
};

/**
 * 会話削除ハンドラー（紐づくメッセージも ON DELETE CASCADE で連動削除）
 * DELETE /api/v2/ai/conversations/:conversationId
 */
export const deleteConversationHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    // 1. パスパラメータ :conversationId の検証（400）
    const conversationId = parseConversationId(req.params.conversationId);
    if (conversationId === null) {
      sendInvalidConversationIdError(res);
      return;
    }

    // 2. 削除実行（対象が存在しなければ 404）
    const deleted = await aiV2Model.deleteConversation(conversationId);
    if (!deleted) {
      sendConversationNotFoundError(res);
      return;
    }

    // 3. 204 No Content（レスポンスボディなし）
    res.status(204).send();
  } catch (error) {
    handleUnexpectedError(
      res,
      '会話の削除に失敗しました',
      error,
      '会話の削除に失敗しました'
    );
  }
};

/**
 * 指定会話のメッセージ履歴一覧取得ハンドラー
 * GET /api/v2/ai/conversations/:conversationId/messages
 */
export const getConversationMessagesHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    // 1. パスパラメータ :conversationId の検証（400）
    const conversationId = parseConversationId(req.params.conversationId);
    if (conversationId === null) {
      sendInvalidConversationIdError(res);
      return;
    }

    // 2. 対象会話の存在確認（404）
    const conversation = await aiV2Model.getConversationById(conversationId);
    if (!conversation) {
      sendConversationNotFoundError(res);
      return;
    }

    // 3. 当該会話のメッセージ全件を時系列昇順で取得して返却
    const messages = await aiV2Model.getMessagesByConversationId(conversationId);
    res.status(200).json({
      data: {
        conversation,
        messages,
      },
    });
  } catch (error) {
    handleUnexpectedError(
      res,
      '会話メッセージ履歴の取得に失敗しました',
      error,
      '会話履歴の取得に失敗しました'
    );
  }
};

/**
 * 指定会話への質問送信・AI 回答生成・永続化ハンドラー
 * POST /api/v2/ai/conversations/:conversationId/messages
 */
export const sendConversationMessageHandler = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    // 1. パスパラメータ :conversationId の検証（400）
    const conversationId = parseConversationId(req.params.conversationId);
    if (conversationId === null) {
      sendInvalidConversationIdError(res);
      return;
    }

    const body = req.body as { message?: unknown } | undefined;
    const rawMessage = body?.message;

    // 2. バリデーション: 必須チェック（400）
    if (rawMessage === undefined || rawMessage === null) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'messageは必須です',
        },
      });
      return;
    }

    // 3. バリデーション: 型チェック（400）
    if (typeof rawMessage !== 'string') {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'messageは文字列である必要があります',
        },
      });
      return;
    }

    // 4. バリデーション: 文字数チェック（空白除去後 1〜2000 文字）（422）
    const trimmedMessage = rawMessage.trim();
    if (trimmedMessage.length === 0 || trimmedMessage.length > MAX_MESSAGE_LENGTH) {
      res.status(422).json({
        error: {
          code: 'UNPROCESSABLE_ENTITY',
          message: `messageは1〜${MAX_MESSAGE_LENGTH}文字で入力してください`,
        },
      });
      return;
    }

    // 5. 対象会話の存在確認（不在時は Gemini API を呼ばず 404 を返す）
    const existingConversation = await aiV2Model.getConversationById(conversationId);
    if (!existingConversation) {
      sendConversationNotFoundError(res);
      return;
    }

    // 6. 当該会話の直近履歴（最大 20 件）のみを取得
    const recentHistory = await aiV2Model.getRecentMessagesByConversationId(
      conversationId,
      RECENT_HISTORY_LIMIT
    );

    // 7. Gemini API（gemini-3.5-flash-lite）へ送信して回答を生成
    const replyText = await generateReply(recentHistory, trimmedMessage);

    // 8. API 成功後に CTE クエリでメッセージペア登録＋親会話 updated_at を原子的に更新
    const savedResult = await aiV2Model.createMessagePairAndTouchConversation(
      conversationId,
      trimmedMessage,
      replyText
    );

    // 応答待機中に別操作で会話が削除されていた場合は 404 を返す
    if (!savedResult) {
      sendConversationNotFoundError(res);
      return;
    }

    // 9. 登録結果を 201 Created で返却
    res.status(201).json({ data: savedResult });
  } catch (error) {
    // Gemini API 連携側で正規化されたカスタムエラーはそのままステータス・メッセージを返却
    if (error instanceof AiV2ServiceError) {
      res.status(error.statusCode).json({
        error: {
          code: error.code,
          message: error.message,
        },
      });
      return;
    }

    handleUnexpectedError(
      res,
      '質問送信または回答保存処理に失敗しました',
      error,
      'メッセージの送信・保存に失敗しました'
    );
  }
};