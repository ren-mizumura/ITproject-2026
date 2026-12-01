/**
 * ============================================================================
 * AI質問機能 ルーター層
 * 配置先: my-express-site/src/apps/ai/aiRouter.ts
 *
 * 役割:
 *   既存の TODO アプリ（todoRouter.ts）の構成を踏襲し、
 *   画面表示用ルーター（aiPageRouter）と REST API 用ルーター（aiApiRouter）を
 *   分離して定義・エクスポートする。
 *
 * マウント先（index.ts）:
 *   - app.use('/ai', aiPageRouter)
 *   - app.use('/api/v1/ai', aiApiRouter)
 *
 *   ※ ESM 環境のため、相対インポートには .js 拡張子を付与する。
 * ============================================================================
 */

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  getMessagesHandler,
  sendMessageHandler,
  clearMessagesHandler,
} from './aiController.js';

/**
 * 画面表示用ルーター（マウント先: /ai）
 */
export const aiPageRouter = Router();

/**
 * REST API 用ルーター（マウント先: /api/v1/ai）
 */
export const aiApiRouter = Router();

// ----------------------------------------------------------------------------
// 画面表示用ルーティング（/ai 配下）
// ----------------------------------------------------------------------------

/**
 * AI質問チャット画面を表示する
 * GET /ai
 *
 * ビュー: views/ai/index.ejs
 */
aiPageRouter.get('/', (_req: Request, res: Response, next: NextFunction): void => {
  try {
    res.render('ai/index');
  } catch (error) {
    // テンプレート描画時の予期せぬ例外は Express のエラーハンドラーへ委譲
    next(error);
  }
});

// ----------------------------------------------------------------------------
// REST API 用ルーティング（/api/v1/ai 配下）
// ----------------------------------------------------------------------------

/**
 * 会話履歴一覧を取得する
 * GET /api/v1/ai/messages
 */
aiApiRouter.get('/messages', getMessagesHandler);

/**
 * 質問を送信し、Gemini AI の回答を生成・永続化する
 * POST /api/v1/ai/messages
 */
aiApiRouter.post('/messages', sendMessageHandler);

/**
 * 会話履歴を全件削除（リセット）する
 * DELETE /api/v1/ai/messages
 */
aiApiRouter.delete('/messages', clearMessagesHandler);