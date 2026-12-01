/**
 * ============================================================================
 * AI対話アプリ V2 ルーター層
 * 配置先: my-express-site/src/apps/ai/v2/aiV2Router.ts
 *
 * 役割:
 *   既存の TODO アプリ（todoRouter.ts）および AI 質問機能 V1（aiRouter.ts）の
 *   設計規約を踏襲し、画面表示用ルーター（aiV2PageRouter）と
 *   REST API 用ルーター（aiV2ApiRouter）を分離して定義・エクスポートする。
 *
 * マウント先（index.ts）:
 *   - app.use('/ai/v2', aiV2PageRouter)
 *   - app.use('/api/v2/ai', aiV2ApiRouter)
 *
 *   ※ ESM 環境のため、相対インポートには .js 拡張子を付与する。
 * ============================================================================
 */

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  getConversationsHandler,
  createConversationHandler,
  deleteConversationHandler,
  getConversationMessagesHandler,
  sendConversationMessageHandler,
} from './aiV2Controller.js';

/**
 * 画面表示用ルーター（マウント先: /ai/v2）
 */
export const aiV2PageRouter = Router();

/**
 * REST API 用ルーター（マウント先: /api/v2/ai）
 */
export const aiV2ApiRouter = Router();

// ----------------------------------------------------------------------------
// 画面表示用ルーティング（/ai/v2 配下）
// ----------------------------------------------------------------------------

/**
 * AI 対話チャット V2 画面を表示する
 * GET /ai/v2
 *
 * ビュー: views/ai/v2/index.ejs
 */
aiV2PageRouter.get('/', (_req: Request, res: Response, next: NextFunction): void => {
  try {
    res.render('ai/v2/index');
  } catch (error) {
    // テンプレート描画時の予期せぬ例外は Express のエラーハンドラーへ委譲
    next(error);
  }
});

// ----------------------------------------------------------------------------
// REST API 用ルーティング（/api/v2/ai 配下）
// ----------------------------------------------------------------------------

/**
 * 保存済みの会話一覧を取得する（最終更新日時降順）
 * GET /api/v2/ai/conversations
 */
aiV2ApiRouter.get('/conversations', getConversationsHandler);

/**
 * 新しい会話を作成する（手動タイトル設定）
 * POST /api/v2/ai/conversations
 */
aiV2ApiRouter.post('/conversations', createConversationHandler);

/**
 * 指定された会話および紐づくメッセージ履歴を削除する
 * DELETE /api/v2/ai/conversations/:conversationId
 */
aiV2ApiRouter.delete('/conversations/:conversationId', deleteConversationHandler);

/**
 * 指定された会話のメッセージ履歴一覧を取得する（時系列昇順）
 * GET /api/v2/ai/conversations/:conversationId/messages
 */
aiV2ApiRouter.get(
  '/conversations/:conversationId/messages',
  getConversationMessagesHandler
);

/**
 * 指定された会話へ質問を送信し、Gemini AI の回答を生成・永続化する
 * POST /api/v2/ai/conversations/:conversationId/messages
 */
aiV2ApiRouter.post(
  '/conversations/:conversationId/messages',
  sendConversationMessageHandler
);