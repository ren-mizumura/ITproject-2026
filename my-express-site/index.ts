/**
 * ============================================================================
 * アプリケーション エントリポイント
 * 配置先: my-express-site/index.ts
 *
 * 変更内容（リアルタイムチャット機能の統合）:
 *   - http.createServer(app) 化し、Socket.IO（initChatSocket）を初期化
 *   - /chat および /api/v1/chat にチャット用ルーターをマウント
 *   - 不正JSONや未処理例外を捕捉するグローバルエラーハンドラーを追加
 *   - Vercel 環境向け export default app を追加（ローカル時は server.listen）
 *   ※ 既存の TODO / DB確認 / AI V1 / AI V2 機能には一切影響を与えません。
 * ============================================================================
 */

import express from 'express';
import http from 'http';
import { pool } from './db.js';
import type { Request, Response, NextFunction } from 'express';
import path from 'path';
import { todoPageRouter, todoApiRouter } from './src/apps/todo/todoRouter.js';
import { aiPageRouter, aiApiRouter } from './src/apps/ai/aiRouter.js';
import { aiV2PageRouter, aiV2ApiRouter } from './src/apps/ai/v2/aiV2Router.js';
import { chatPageRouter, chatApiRouter } from './src/apps/chat/chatRouter.js';
import { initChatSocket } from './src/apps/chat/chatService.js';
import {
  chatV2PageRouter,
  chatV2ApiRouter,
} from './src/apps/chat_v2/chatV2Router.js';
import { initChatV2Socket } from './src/apps/chat_v2/services/socketService.js';
import fs from 'fs';
import { fileURLToPath } from 'url';

// ESモジュール環境で現在のファイルの場所(__dirname)を取得する記述
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express(); // Expressアプリケーションを作成
const port: number = Number(process.env.PORT) || 3000; // ローカルで使用するポート番号

// ------------------------------
// Expressの基本設定
// ------------------------------
app.use(express.urlencoded({ extended: true }));

// public フォルダのパス解決
let publicPath = path.join(__dirname, 'public');
if (!fs.existsSync(publicPath)) {
  publicPath = path.join(__dirname, '../public');
}
app.use(express.static(publicPath));

app.set('view engine', 'ejs');

// views フォルダのパス解決
let viewsPath = path.join(__dirname, 'views');
if (!fs.existsSync(viewsPath)) {
  viewsPath = path.join(__dirname, '../views');
}
app.set('views', viewsPath);

app.use(express.json());

// ------------------------------
// ルーティング
// ------------------------------

// 「/」にアクセスされたときの処理
app.get('/', (req: Request, res: Response) => {
  res.render('todo/index');
});

// 「api/db-check」アクセス時
app.get('/api/db-check', async (_req: Request, res: Response) => {
  try {
    const result = await pool.query('SELECT 1 AS connection_test');
    res.json({
      status: 'ok',
      database: result.rows[0].connection_test === 1 ? 'connected' : 'error',
    });
  } catch (error) {
    console.error('DB接続確認に失敗しました', error);
    res.status(503).json({ status: 'error', database: 'unavailable' });
  }
});

// ==========================================
// TODOアプリ用に追加したルート
// ==========================================
app.use('/todo', todoPageRouter);
app.use('/api/v1/todos', todoApiRouter);

// ==========================================
// AI質問機能（V1）用に追加したルート
// ==========================================
app.use('/ai', aiPageRouter);
app.use('/api/v1/ai', aiApiRouter);

// ==========================================
// AI対話アプリ（V2）用に追加したルート
// ==========================================
app.use('/ai/v2', aiV2PageRouter);
app.use('/api/v2/ai', aiV2ApiRouter);

// ==========================================
// リアルタイムチャット機能用に追加したルート
// ==========================================
app.use('/chat', chatPageRouter);
app.use('/api/v1/chat', chatApiRouter);

// ==========================================
// リアルタイムチャット機能（V2）用に追加したルート
// ==========================================
app.use('/chat/v2', chatV2PageRouter);
app.use('/api/v2/chat', chatV2ApiRouter);

// ------------------------------
// グローバルエラーハンドラー
// ------------------------------
// 不正な JSON リクエストや未捕捉例外でサーバーがクラッシュしないよう安全に応答する
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const errorObj = err as { status?: number; type?: string; message?: string };

  if (errorObj?.type === 'entity.parse.failed' || errorObj?.status === 400) {
    if (req.path.startsWith('/api/')) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'リクエストボディのJSON形式が不正です',
        },
      });
      return;
    }
    res.status(400).send('Bad Request');
    return;
  }

  console.error('Unhandled application error:', err);
  if (req.path.startsWith('/api/')) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'サーバー内部エラーが発生しました',
      },
    });
    return;
  }
  res.status(500).send('Internal Server Error');
});

// ------------------------------
// HTTPサーバー生成 & Socket.IO 初期化
// ------------------------------
const server = http.createServer(app);
const io = initChatSocket(server);
initChatV2Socket(io);
initChatSocket(server);

// ローカル実行時のみポート待受を行う（Vercel Serverless 環境では export default app を使用）
if (!process.env.VERCEL) {
  server.listen(port, (): void => {
    console.log(`Server started: http://localhost:${port}`);
  });
}

export default app;