/**
 * ============================================================================
 * リアルタイムチャット機能 ルーター層
 * 配置先: my-express-site/src/apps/chat/chatRouter.ts
 *
 * 役割:
 *   - chatPageRouter: /chat 画面表示用ルーティング
 *   - chatApiRouter : /api/v1/chat 配下の REST API ルーティング
 *   - /leave は navigator.sendBeacon の text/plain 送信にも対応させる
 * ============================================================================
 */

import express, { Router } from 'express';
import type { Request, Response } from 'express';
import {
  joinRoomHandler,
  getMessagesHandler,
  postMessageHandler,
  heartbeatHandler,
  leaveRoomHandler,
} from './chatController.js';

export const chatPageRouter = Router();
export const chatApiRouter = Router();

// ------------------------------------------------------------
// 画面表示用ルーティング（マウント先: /chat）
// ------------------------------------------------------------
chatPageRouter.get('/', (_req: Request, res: Response) => {
  res.render('chat/index');
});

// ------------------------------------------------------------
// REST API 用ルーティング（マウント先: /api/v1/chat）
// ------------------------------------------------------------
chatApiRouter.post('/join', joinRoomHandler);
chatApiRouter.get('/messages', getMessagesHandler);
chatApiRouter.post('/messages', postMessageHandler);
chatApiRouter.post('/heartbeat', heartbeatHandler);

// navigator.sendBeacon による text/plain 送信を受け取るためのパーサーを併用
chatApiRouter.post(
  '/leave',
  express.text({ type: 'text/plain', limit: '4kb' }),
  leaveRoomHandler
);