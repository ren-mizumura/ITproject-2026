/**
 * ============================================================================
 * リアルタイムチャット V2 ルーター層
 * 配置先: my-express-site/src/apps/chat_v2/chatV2Router.ts
 *
 * 役割:
 * - chatV2PageRouter: /chat/v2（および /chat/v2/）画面表示用ルーティング
 * - chatV2ApiRouter : /api/v2/chat 配下の REST API ルーティング
 * - 既存の chatRouter.ts / aiV2Router.ts と統一されたエクスポート構成
 *
 * 参照関係:
 * - express
 * - ./chatV2Controller.js
 * ============================================================================
 */

import express, { Router } from 'express';
import type { Request, Response } from 'express';
import {
  listRoomsHandler,
  createRoomHandler,
  joinRoomHandler,
  resumeRoomHandler,
  leaveRoomHandler,
  getMessagesHandler,
  postMessageHandler,
  closeRoomByAdminHandler,
} from './chatV2Controller.js';

export const chatV2PageRouter = Router();
export const chatV2ApiRouter = Router();

// ----------------------------------------------------------------------------
// 画面表示用ルーティング（マウント先: /chat/v2）
// ----------------------------------------------------------------------------

/**
 * GET /chat/v2 および GET /chat/v2/
 * V2 ルーム一覧・作成・チャット画面の EJS テンプレートを描画する
 */
chatV2PageRouter.get('/', (_req: Request, res: Response): void => {
  res.render('chat_v2/index');
});

// ----------------------------------------------------------------------------
// REST API 用ルーティング（マウント先: /api/v2/chat）
// ----------------------------------------------------------------------------

// ルーム一覧取得・新規作成
chatV2ApiRouter.get('/rooms', listRoomsHandler);
chatV2ApiRouter.post('/rooms', createRoomHandler);

// パスワード入室・同一タブ復帰・明示退出
chatV2ApiRouter.post('/rooms/:roomId/join', joinRoomHandler);
chatV2ApiRouter.post('/rooms/:roomId/resume', resumeRoomHandler);
chatV2ApiRouter.post(
  '/rooms/:roomId/leave',
  express.text({ type: 'text/plain', limit: '4kb' }),
  leaveRoomHandler
);

// ルーム別メッセージ履歴／差分取得・投稿
chatV2ApiRouter.get('/rooms/:roomId/messages', getMessagesHandler);
chatV2ApiRouter.post('/rooms/:roomId/messages', postMessageHandler);

// 講師（検証環境管理者）による使用済みルーム強制終了
chatV2ApiRouter.post('/admin/rooms/:roomId/close', closeRoomByAdminHandler);