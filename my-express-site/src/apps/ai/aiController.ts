/**
 * ============================================================================
 * AI質問機能 コントローラー層
 * 配置先: my-express-site/src/apps/ai/aiController.ts
 *
 * 役割:
 *   /api/v1/ai 配下の HTTP リクエストを受け取り、入力バリデーション、
 *   aiModel（Neon DB）・aiService（Gemini API）の呼び出し制御、
 *   および既存 TODO アプリと統一された JSON 形式でのレスポンス・エラー返却を行う。
 *   ※ ESM 環境のため、相対インポートには .js 拡張子を付与する。
 * ============================================================================
 */

import type { Request, Response } from 'express';
import * as aiModel from './aiModel.js';
import { generateReply, AiServiceError } from './aiService.js';

/**
 * 1回の質問で許可する最大文字数（トリム後）
 */
const MAX_MESSAGE_LENGTH = 2000;

/**
 * Gemini API へ文脈として渡す直近の会話履歴件数（10往復 = 20メッセージ）
 */
const RECENT_HISTORY_LIMIT = 20;

/**
 * PostgreSQL / ネットワーク起因の DB 接続障害かどうかを判定するヘルパー
 * 該当する場合は 503 Service Unavailable として返却する
 */
const isDatabaseUnavailableError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const errObj = error as { code?: unknown };
  if (typeof errObj.code !== 'string') {
    return false;
  }

  // Node.js ネットワーク系エラー、または PostgreSQL 接続系エラーコード（08xxx / 57P01）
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
 * 共通のサーバー・DBエラーレスポンス送出ヘルパー
 */
const handleUnexpectedError = (
  res: Response,
  logLabel: string,
  error: unknown,
  fallbackMessage: string
): void => {
  console.error(`[aiController] ${logLabel}:`, error);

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
 * 会話履歴一覧取得ハンドラー
 * GET /api/v1/ai/messages
 */
export const getMessagesHandler = async (_req: Request, res: Response): Promise<void> => {
  try {
    const messages = await aiModel.getAllMessages();
    res.status(200).json({ data: messages });
  } catch (error) {
    handleUnexpectedError(
      res,
      '会話履歴一覧の取得に失敗しました',
      error,
      '会話履歴の取得に失敗しました'
    );
  }
};

/**
 * 質問送信・AI回答生成・永続化ハンドラー
 * POST /api/v1/ai/messages
 */
export const sendMessageHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body as { message?: unknown } | undefined;
    const rawMessage = body?.message;

    // 1. バリデーション: 必須チェック（400）
    if (rawMessage === undefined || rawMessage === null) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'messageは必須です',
        },
      });
      return;
    }

    // 2. バリデーション: 型チェック（400）
    if (typeof rawMessage !== 'string') {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'messageは文字列である必要があります',
        },
      });
      return;
    }

    // 3. バリデーション: 文字数チェック（空白除去後 1〜2000文字）（422）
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

    // 4. Neon から直近の会話履歴（最大20件）を取得
    const recentHistory = await aiModel.getRecentMessages(RECENT_HISTORY_LIMIT);

    // 5. Gemini API（gemini-3.5-flash-lite）へ送信して回答を生成
    const replyText = await generateReply(recentHistory, trimmedMessage);

    // 6. API 成功後にユーザー発言と AI 回答を 1 クエリで原子的に永続化
    const savedPair = await aiModel.createMessagePair(trimmedMessage, replyText);

    // 7. 登録結果を 201 Created で返却
    res.status(201).json({ data: savedPair });
  } catch (error) {
    // Gemini API 連携側で正規化されたカスタムエラーはそのままステータス・メッセージを返却
    if (error instanceof AiServiceError) {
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

/**
 * 会話履歴リセット（全件削除）ハンドラー
 * DELETE /api/v1/ai/messages
 */
export const clearMessagesHandler = async (_req: Request, res: Response): Promise<void> => {
  try {
    await aiModel.deleteAllMessages();
    // 204 No Content はレスポンスボディを空にして返却する
    res.status(204).send();
  } catch (error) {
    handleUnexpectedError(
      res,
      '会話履歴の削除に失敗しました',
      error,
      '会話履歴のリセットに失敗しました'
    );
  }
};