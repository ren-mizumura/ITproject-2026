# リアルタイムチャット機能 設計書 (`03_design.md`)

## 1. 作るものとファイルの役割

既存の TODO アプリ（`src/apps/todo/`）および AI 機能（`src/apps/ai/`）の設計パターンを踏襲し、画面用ルート（`/chat`）と REST API 用ルート（`/api/v1/chat`）を分離し、さらに `Socket.IO` サーバーを統合する構成とする。

* **画面**: ユーザー同士がリアルタイムにメッセージをやり取りできる Web チャット画面（`/chat`）
* **API**: 入室・定員判定・履歴取得・投稿・生存通知・離脱を担う REST API（`/api/v1/chat`）
* **WebSocket**: ローカル常駐環境等で低遅延配信を行う `Socket.IO` サーバー（Vercel 等のサーバーレス環境では自動的に REST + DB ポーリング同期へフォールバック）

### 1.1. ファイル配置一覧（`my-express-site/` 配下）

| 区分 | ファイルパス | 役割 |
| :--- | :--- | :--- |
| **エントリポイント** | `index.ts` | `http.createServer(app)` 化、`chatPageRouter`（`/chat`）・`chatApiRouter`（`/api/v1/chat`）のマウント、`initChatSocket(server)` の初期化を追加（最小限の変更） |
| **ルーティング** | `src/apps/chat/chatRouter.ts` | `chatPageRouter`（画面表示）と `chatApiRouter`（REST API）の定義・エクスポート |
| **コントローラー** | `src/apps/chat/chatController.ts` | リクエスト検証、Model / Service 呼び出し制御、統一フォーマットでの JSON レスポンス・エラー返却 |
| **サービス（Socket）** | `src/apps/chat/chatService.ts` | `Socket.IO` サーバー初期化、任意 Redis Adapter 接続、Socket イベント制御、REST 経由投稿のリアルタイムブロードキャスト連携 |
| **モデル（DB）** | `src/apps/chat/chatModel.ts` | 既存 `db.ts`（`pool`）を用いた Neon 上の `chat_messages` / `chat_active_sessions` テーブル操作、原子的 5 名定員チェック |
| **SQL（DDL）** | `sql/chat/050_create_chat_tables.sql` | Neon 用 `chat_messages` / `chat_active_sessions` テーブルおよびインデックス作成 SQL |
| **ビュー** | `views/chat/index.ejs` | チャット画面テンプレート（チャット領域、満席案内領域、投稿フォーム、参加者数・接続状態バッジ、他機能ナビリンク） |
| **フロント API 層** | `public/chat/ChatApi.js` | `Fetch API` / `sendBeacon` を隠蔽する `ChatApi` クラス（`TodoApi.js` / `AiApi.js` に準拠） |
| **フロント画面制御** | `public/chat/chat.js` | `sessionId` 管理、Socket.IO 接続と DB ポーリング自動フォールバック、Heartbeat、DOM 描画（`textContent` 徹底）、重複排除 |

> **ESM インポート規約**: 既存コードに合わせ、TypeScript 内の相対インポートには拡張子 `.js` を付与する（例: `import { pool } from '../../../db.js';`、`import * as chatModel from './chatModel.js';`）。

### 1.2. 追加パッケージと環境変数

* **追加パッケージ（`package.json`）**:
  * 必須: `socket.io`（サーバー側および `/socket.io/socket.io.js` クライアント配信）
  * 任意（マルチインスタンス常駐構成で Redis Adapter を使用する場合のみ）: `@socket.io/redis-adapter`, `redis`
* **環境変数**:
  * `DATABASE_URL`（既存共有：Neon DB 接続用）
  * `REDIS_URL`（任意：設定時のみ Redis Adapter を動的読み込みで有効化。未設定時は通常アダプター＋DB 同期で動作）

---

## 2. アーキテクチャと処理フロー（ハイブリッド同期方式）

本アプリはローカル（常駐 Node.js）と本番（Vercel Serverless Functions）の双方で動作させる必要がある。Vercel 環境では WebSocket の永続接続が維持できないため、**「REST API で確実に入室・初期表示 → Socket.IO 接続を試行 → 接続不可・切断時は DB ポーリングへ自動フォールバック」** というハイブリッド方式を採用する。

```text
[ブラウザ (public/chat/chat.js)]
   │
   ├─ (1) 入室・履歴20件取得 / 離脱 / Heartbeat
   │       └─▶ REST API (/api/v1/chat/*) ──▶ chatController ──▶ chatModel ──▶ Neon DB
   │                                              │ (投稿成功時)
   │                                              ▼
   │                                       chatService.broadcastMessage()
   │
   ├─ (2) ローカル常駐環境（Socket.IO 接続成功時）
   │       └─▶ WebSocket (Socket.IO) ◀────▶ chatService ──▶ [任意: Redis Adapter]
   │              ・chat:message / chat:presence を即時受信
   │
   └─ (3) Vercel 等（Socket.IO 接続不可・切断時：自動フォールバック）
           └─▶ 3秒間隔ポーリング (GET /api/v1/chat/messages?afterId=...) ──▶ Neon DB
```

### 2.1. 画面初期表示・入室・定員判定フロー
1. ユーザーがブラウザで `/chat` にアクセスする。
2. `index.ts` → `chatPageRouter` が `res.render('chat/index')` を実行し、`views/chat/index.ejs` を返す。
3. `public/chat/chat.js` が起動し、`sessionStorage` からクライアント固有の `sessionId`（未生成なら `crypto.randomUUID()` 等で生成）を取得する。
4. `ChatApi.joinRoom(sessionId)` を通じて `POST /api/v1/chat/join` を呼び出す。
5. `chatModel.joinRoomAtomically(sessionId)` が Neon DB 上で排他ロック付きの原子的処理を行い、期限切れセッション（45 秒以上未更新）を除外した上で **定員 5 名判定** を行う。
   * **満席（5 名到達済み・自身が未参加）の場合**: `409 Conflict`（`code: 'ROOM_FULL'`）を返す。フロントエンドはチャット画面を隠し、**満席案内ビュー**と「空き状況を再確認」ボタンを表示する。
   * **入室許可の場合**: `200 OK` で `{ activeCount, maxCapacity: 5, messages: [最新20件] }` を返す。フロントエンドはメッセージ履歴を昇順描画し、Heartbeat（15 秒間隔）を開始する。
6. 入室成功後、フロントエンドはバックグラウンドで `Socket.IO` 接続を試みる。
   * 接続成功時: `chat:join` イベントを送信して `main-room` に参加し、接続モードを「リアルタイム接続」にする（ポーリング停止）。
   * 接続失敗・タイムアウト時: エラー画面にはせず、静かに「同期モード（自動更新）」へ移行し、3 秒間隔で差分ポーリングを開始する。

### 2.2. メッセージ送信・配信・永続化フロー
1. ユーザーが「ユーザー名」と「コメント」を入力して送信する。
2. フロントエンドで入力バリデーションと二重送信防止（送信ボタン無効化）を行う。
3. **送信経路の選択**:
   * **Socket.IO 接続中**: `chat:send` イベント（Ack コールバック付き）でサーバーへ送信。
   * **同期モード（非接続時）**: `ChatApi.sendMessage(sessionId, username, comment)` で `POST /api/v1/chat/messages` を呼び出し。
4. サーバー側（Controller / Service）で以下を実行する。
   1. `username`（1〜30 文字）・`comment`（1〜500 文字）・`sessionId` のバリデーション。
   2. `sessionId` が有効なアクティブ参加者として登録されているか確認（未入室・満席拒否クライアントからの不正投稿を `403` / `409` で拒否）。
   3. `chatModel.createMessage(trimmedUsername, trimmedComment)` で Neon DB の `chat_messages` に保存。
   4. `chatService.broadcastMessage(savedMessage)` により、`Socket.IO` 接続中の全クライアントへ `chat:message` を配信（REST 経由の投稿でも Socket 接続クライアントへ即時届く）。
5. フロントエンドは受信したメッセージの `id` を管理済み `Set`（`renderedMessageIds`）と照合し、未描画の場合のみ DOM へ追加して最下部へスクロールする（重複描画防止）。

### 2.3. 離脱・タイムアウトによる定員枠解放フロー
1. **明示的離脱**: ユーザーがタブを閉じる・他ページへ遷移する際、`pagehide` / `beforeunload` イベントで `navigator.sendBeacon('/api/v1/chat/leave', ...)` を送信し、サーバーが即座に `chat_active_sessions` から該当 `session_id` を削除する。Socket.IO 接続中の場合は `disconnect` イベントでも同様に解放し、他クライアントへ `chat:presence` を配信する。
2. **異常切断時の自動解放**: ブラウザの強制終了やネットワーク断で離脱通知が届かない場合でも、入室中クライアントが 15 秒ごとに送る Heartbeat が止まってから **45 秒経過** すると期限切れとみなされ、次の入室・状態確認クエリ実行時に自動的に削除・枠解放される。

---

## 3. DB の設計（Neon PostgreSQL）

既存の `todo_tasks`、`ai_messages`、`ai_v2_*` テーブルには一切触れず、チャット専用の 2 テーブルを新設する。

### 3.1. テーブル定義

#### ① チャットメッセージテーブル：`chat_messages`

| カラム名 | データ型 | 制約 | 備考 |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY` | 自動採番 ID（時系列ソート・重複排除・差分取得基準） |
| `username` | `TEXT` | `NOT NULL CHECK (char_length(btrim(username)) BETWEEN 1 AND 30)` | 投稿者名（1〜30 文字、空白のみ不可） |
| `comment` | `TEXT` | `NOT NULL CHECK (char_length(btrim(comment)) BETWEEN 1 AND 500)` | コメント本文（1〜500 文字、空白のみ不可） |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 投稿日時（UTC 基準） |

#### ② アクティブ参加者管理テーブル：`chat_active_sessions`

| カラム名 | データ型 | 制約 | 備考 |
| :--- | :--- | :--- | :--- |
| `session_id` | `TEXT` | `PRIMARY KEY CHECK (char_length(btrim(session_id)) BETWEEN 16 AND 64)` | クライアント固有のセッション ID（UUID 等） |
| `joined_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 入室日時 |
| `last_seen_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 最終生存確認日時（Heartbeat で更新、45 秒超過で期限切れ） |

### 3.2. DDL（`sql/chat/050_create_chat_tables.sql`）

`IF NOT EXISTS` を付与し、再実行しても既存データを破壊しない冪等な DDL とする。

```sql
-- ============================================================================
-- リアルタイムチャット機能 テーブル作成用DDL
-- 対象DB: Neon (PostgreSQL)
-- 配置先: my-express-site/sql/chat/050_create_chat_tables.sql
--
-- 適用手順:
--   Neon Console の SQL Editor 等から本ファイルの内容を実行してください。
--   IF NOT EXISTS を指定しているため、再実行しても既存テーブルは破壊されません。
--   ※ 既存の TODO / AI V1 / AI V2 テーブルには一切影響を与えません。
-- ============================================================================

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username TEXT NOT NULL CHECK (char_length(btrim(username)) BETWEEN 1 AND 30),
  comment TEXT NOT NULL CHECK (char_length(btrim(comment)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_active_sessions (
  session_id TEXT PRIMARY KEY CHECK (char_length(btrim(session_id)) BETWEEN 16 AND 64),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_active_sessions_last_seen_at
  ON chat_active_sessions (last_seen_at);
```

### 3.3. 接続プール（`max: 2`）に配慮した原子的 5 名定員制御クエリ

`db.ts` の `pool` は `max: 2` に制限されているため、複数往復のトランザクションで接続を専有せず、PostgreSQL のトランザクションレベル・アドバイザリロック（`pg_advisory_xact_lock`）とデータ変更 CTE を組み合わせた **単一クエリ** で入室判定と登録を原子的に実行する。これにより、5 人目と 6 人目がミリ秒単位で同時アクセスしても定員超過（レースコンディション）を確実に防止できる。

```sql
-- 定員判定・期限切れ掃除・入室登録を 1 クエリで原子的に実行
-- $1: session_id (TEXT)
-- $2: max_capacity (INTEGER, 5)
-- $3: ttl_seconds (INTEGER, 45)
WITH lock_room AS (
  SELECT pg_advisory_xact_lock(777001) AS locked
),
expired_cleanup AS (
  DELETE FROM chat_active_sessions
  WHERE last_seen_at < NOW() - make_interval(secs => $3)
    AND EXISTS (SELECT 1 FROM lock_room)
  RETURNING session_id
),
current_active AS (
  SELECT session_id
  FROM chat_active_sessions
  WHERE last_seen_at >= NOW() - make_interval(secs => $3)
    AND EXISTS (SELECT 1 FROM lock_room)
),
stats AS (
  SELECT
    COUNT(*)::INTEGER AS active_count,
    BOOL_OR(session_id = $1) AS already_joined
  FROM current_active
),
upsert_session AS (
  INSERT INTO chat_active_sessions (session_id, joined_at, last_seen_at)
  SELECT $1, NOW(), NOW()
  FROM stats
  WHERE COALESCE(stats.already_joined, FALSE) = TRUE
     OR stats.active_count < $2
  ON CONFLICT (session_id) DO UPDATE
    SET last_seen_at = NOW()
  RETURNING session_id
)
SELECT
  EXISTS (SELECT 1 FROM upsert_session) AS joined,
  CASE
    WHEN EXISTS (SELECT 1 FROM upsert_session) AND COALESCE(stats.already_joined, FALSE) = FALSE
      THEN stats.active_count + 1
    ELSE stats.active_count
  END AS active_count
FROM stats;
```

* **最新 20 件取得クエリ（初期表示・再接続用）**:
  ```sql
  SELECT id, username, comment, created_at
  FROM (
    SELECT id, username, comment, created_at
    FROM chat_messages
    ORDER BY id DESC
    LIMIT $1
  ) AS recent
  ORDER BY id ASC;
  ```

* **差分取得クエリ（ポーリング同期用）**:
  ```sql
  SELECT id, username, comment, created_at
  FROM chat_messages
  WHERE id > $1
  ORDER BY id ASC
  LIMIT 50;
  ```

---

## 4. API の共通ルール

既存の `todoController.ts` / `aiController.ts` / `aiV2Controller.ts` の規約に完全準拠する。

* **ベース URL**: `/api/v1/chat`
* **リクエスト / レスポンス形式**: `application/json`（ただし `/leave` は `navigator.sendBeacon` による `text/plain` 送信も受け付け可能とする）
* **成功レスポンス**: `{ "data": ... }`（離脱成功時は `204 No Content` でボディなし）
* **エラーレスポンス**: `{ "error": { "code": "...", "message": "..." } }`
* **ステータスコード基準**:
  * `200 OK`: 成功（入室・履歴取得・Heartbeat・状態取得）
  * `201 Created`: 成功（メッセージ投稿・保存）
  * `204 No Content`: 成功（離脱）
  * `400 Bad Request` (`BAD_REQUEST`): 必須キー欠落、型不正、不正な `sessionId` / `afterId`
  * `403 Forbidden` (`NOT_JOINED`): 入室していないセッションからのメッセージ送信試行
  * `409 Conflict` (`ROOM_FULL`): 定員（5 名）到達による入室拒否
  * `422 Unprocessable Entity` (`UNPROCESSABLE_ENTITY`): 業務バリデーション違反（ユーザー名 1〜30 文字外、コメント 1〜500 文字外）
  * `500 Internal Server Error` (`INTERNAL_SERVER_ERROR`): 予期せぬサーバー内部エラー
  * `503 Service Unavailable` (`SERVICE_UNAVAILABLE`): DB 接続失敗・一時的利用不可

---

## 5. REST API エンドポイント詳細仕様

### 5.1. 画面表示
* **メソッド / パス**: `GET /chat`
* **処理**: `views/chat/index.ejs` をレンダリングして返す。

### 5.2. ルーム入室・初期履歴取得
* **メソッド / パス**: `POST /api/v1/chat/join`
* **リクエストボディ**:
  ```json
  { "sessionId": "550e8400-e29b-41d4-a716-446655440000" }
  ```
* **バリデーション**: `sessionId` は 16〜64 文字の英数字・ハイフン・アンダースコア（`/^[a-zA-Z0-9_-]{16,64}$/`）であること。違反時は `400 BAD_REQUEST`。
* **処理**:
  1. `chatModel.joinRoomAtomically(sessionId, 5, 45)` を実行。
  2. `joined === false` の場合、`409 Conflict` を返す。
     ```json
     {
       "error": {
         "code": "ROOM_FULL",
         "message": "現在チャットルームは満席（5/5名）のため入室できません。しばらく待ってから再度お試しください。"
       }
     }
     ```
  3. `joined === true` の場合、最新 20 件のメッセージを取得し、Socket.IO 接続中のクライアントへ `chat:presence` をブロードキャストして `200 OK` を返す。
* **成功レスポンス**: `200 OK`
  ```json
  {
    "data": {
      "joined": true,
      "activeCount": 3,
      "maxCapacity": 5,
      "messages": [
        {
          "id": 1,
          "username": "たろう",
          "comment": "こんにちは！",
          "created_at": "2026-12-08T04:00:00.000Z"
        }
      ]
    }
  }
  ```

### 5.3. メッセージ履歴・差分取得（ポーリング・再接続用）
* **メソッド / パス**: `GET /api/v1/chat/messages`
* **クエリパラメータ**:
  * `afterId`（任意・正の整数）: 指定時は `id > afterId` の差分メッセージを取得。未指定時は最新 20 件を昇順で取得。
* **処理**: メッセージ一覧と現在の有効参加者数を取得して返す。
* **成功レスポンス**: `200 OK`
  ```json
  {
    "data": {
      "activeCount": 3,
      "maxCapacity": 5,
      "messages": [ ... ]
    }
  }
  ```

### 5.4. メッセージ投稿
* **メソッド / パス**: `POST /api/v1/chat/messages`
* **リクエストボディ**:
  ```json
  {
    "sessionId": "550e8400-e29b-41d4-a716-446655440000",
    "username": "たろう",
    "comment": "よろしくお願いします！"
  }
  ```
* **バリデーション**:
  1. `sessionId` の形式チェック（違反時 `400 BAD_REQUEST`）。
  2. `username`・`comment` の必須・文字列型チェック（違反時 `400 BAD_REQUEST`）。
  3. トリム後の文字数チェック:
     * `username`: 1〜30 文字（違反時 `422 UNPROCESSABLE_ENTITY`）
     * `comment`: 1〜500 文字（違反時 `422 UNPROCESSABLE_ENTITY`）
* **処理**:
  1. `chatModel.touchActiveSession(sessionId, 45)` で有効な参加者であることを確認（同時に `last_seen_at` 更新）。未登録・期限切れの場合は `403 NOT_JOINED` を返す。
  2. `chatModel.createMessage(trimmedUsername, trimmedComment)` で Neon DB へ保存。
  3. `chatService.broadcastMessage(savedMessage)` で Socket.IO ルームへブロードキャスト。
* **成功レスポンス**: `201 Created`
  ```json
  {
    "data": {
      "id": 2,
      "username": "たろう",
      "comment": "よろしくお願いします！",
      "created_at": "2026-12-08T04:01:00.000Z"
    }
  }
  ```

### 5.5. 生存通知（Heartbeat）
* **メソッド / パス**: `POST /api/v1/chat/heartbeat`
* **リクエストボディ**: `{ "sessionId": "..." }`
* **処理**: `chatModel.joinRoomAtomically(sessionId, 5, 45)` を実行し、`last_seen_at` を更新する（一時的な通信断から復帰した場合も、空きがあれば再登録、満席なら `409 ROOM_FULL` を返す）。
* **成功レスポンス**: `200 OK`
  ```json
  {
    "data": {
      "activeCount": 3,
      "maxCapacity": 5
    }
  }
  ```

### 5.6. ルーム離脱
* **メソッド / パス**: `POST /api/v1/chat/leave`
* **リクエストボディ**: `{ "sessionId": "..." }`（`navigator.sendBeacon` 経由の `text/plain` JSON 文字列もパース対応）
* **処理**: `chatModel.leaveRoom(sessionId)` で `chat_active_sessions` から削除し、残り人数を Socket.IO へ `chat:presence` ブロードキャストする。
* **成功レスポンス**: `204 No Content`（レスポンスボディなし）

---

## 6. Socket.IO 設計（`src/apps/chat/chatService.ts`）

### 6.1. 初期化と Redis Adapter（任意構成）
* `initChatSocket(httpServer: HttpServer)` で `new Server(httpServer, { path: '/socket.io', ... })` を初期化する。
* **複数インスタンス間ブロードキャスト（`REDIS_URL` 設定時）**:
  * `process.env.REDIS_URL` が設定されている場合のみ、動的 `import('@socket.io/redis-adapter')` および `import('redis')` を試行し、Pub/Sub クライアントを接続して `io.adapter(createAdapter(pubClient, subClient))` を適用する。
  * パッケージ未導入や Redis 接続失敗時は警告ログのみ出力し、サーバーを落とさず通常アダプター（＋DB 同期）で安全にフォールバック動作させる。

### 6.2. イベント仕様

固定ルーム名: `const CHAT_ROOM_NAME = 'main-room';`

| 方向 | イベント名 | ペイロード | 処理概要 |
| :--- | :--- | :--- | :--- |
| **Client → Server** | `chat:join` | `{ sessionId: string }` + `ack` | `joinRoomAtomically` で定員確認。成功時 `socket.data.sessionId = sessionId`、`socket.join(CHAT_ROOM_NAME)`、最新 20 件と人数を `ack` で返却し、全員へ `chat:presence` 配信。満席時は `ROOM_FULL` を `ack` 返却。 |
| **Client → Server** | `chat:send` | `{ sessionId, username, comment }` + `ack` | 入力検証・参加確認・DB 保存を行い、`io.to(CHAT_ROOM_NAME).emit('chat:message', saved)` で全員へ配信し、`ack` で保存結果を返却。 |
| **Client → Server** | `chat:heartbeat` | `{ sessionId: string }` + `ack` | `last_seen_at` を更新し、現在の人数を返却。 |
| **Server → Client** | `chat:message` | `{ id, username, comment, created_at }` | 新規メッセージのリアルタイム配信（Socket 経由・REST 経由双方の投稿で発火）。 |
| **Server → Client** | `chat:presence` | `{ activeCount, maxCapacity }` | 参加・離脱に伴う最新参加者数の配信。 |
| **Client → Server** | `disconnect` | （自動発火） | `socket.data.sessionId` に紐づくアクティブセッションを DB から削除し、残りの参加者へ `chat:presence` を配信。 |

> **安全策**: すべての Socket イベントハンドラー内を `try ... catch` で囲み、DB 障害や不正ペイロードが発生しても Node.js プロセスが未処理例外でクラッシュしないようにする。

---

## 7. 画面およびフロントエンド設計

### 7.1. 画面レイアウト構成（`views/chat/index.ejs`）

既存の AI 画面（`views/ai/index.ejs`）のクリーンなデザインテイストに合わせ、レスポンシブで見やすい構成とする。

```text
+-------------------------------------------------------------------+
| ヘッダー: リアルタイムチャット                                      |
| [接続バッジ: リアルタイム / 同期中] [参加者: 3 / 5 名]  [TODO][AI] |
+-------------------------------------------------------------------+
| [エラーバナー (発生時のみ表示・閉じるボタン付き)]                    |
+-------------------------------------------------------------------+
| (通常時: チャットビュー)          | (満席時: 満席案内ビュー)         |
|  ┌────────────────────────────┐  |  ┌──────────────────────────┐  |
|  │ たろう  13:20:05           │  |  │ 満席のお知らせ            │  |
|  │ こんにちは！                │  |  │ 現在 5 / 5 名が参加中です │  |
|  ├────────────────────────────┤  |  │ しばらく待ってから再度   │  |
|  │ はなこ  13:20:18           │  |  │ お試しください。         │  |
|  │ よろしくお願いします！      │  |  │   [空き状況を再確認する] │  |
|  └────────────────────────────┘  |  └──────────────────────────┘  |
|                                  |                                |
|  ユーザー名: [たろう     ] (0/30) |                                |
|  コメント  : [入力欄     ] [送信] |                                |
|              Ctrl+Enter   (0/500)|                                |
+-------------------------------------------------------------------+
```

### 7.2. `ChatApi` クラス設計（`public/chat/ChatApi.js`）

| メソッド | 呼び出し API | 戻り値 / 挙動 |
| :--- | :--- | :--- |
| `joinRoom(sessionId)` | `POST /api/v1/chat/join` | `{ joined, activeCount, maxCapacity, messages }` を返す（409 時は `status: 409, code: 'ROOM_FULL'` の `ChatApiError` をスロー） |
| `fetchMessages(afterId?)` | `GET /api/v1/chat/messages` | `{ activeCount, maxCapacity, messages }` を返す |
| `sendMessage(sessionId, username, comment)` | `POST /api/v1/chat/messages` | 保存されたメッセージオブジェクトを返す |
| `sendHeartbeat(sessionId)` | `POST /api/v1/chat/heartbeat` | `{ activeCount, maxCapacity }` を返す |
| `leaveRoom(sessionId)` | `POST /api/v1/chat/leave` | `navigator.sendBeacon`（非対応時は `fetch(..., { keepalive: true })`）で離脱通知を送信 |

### 7.3. フロントエンド状態管理・安全対策（`public/chat/chat.js`）

* **`sessionId` 管理**: `sessionStorage.getItem('chat_session_id')` を使用（同一タブのリロード時は同じ ID を使うため、リロードで別枠を消費して 6 人目扱いになる不具合を防ぐ。別タブを開くと新しい ID が生成されるため、複数タブでの 5 名定員テストも容易）。
* **ユーザー名の一時保持**: `sessionStorage.getItem('chat_username')` に保存し、入力利便性を確保。
* **XSS 対策の徹底**:
  * メッセージのユーザー名・コメント・日時・参加者数・エラーメッセージは **すべて `document.createElement` と `textContent` のみ** で描画し、`innerHTML` は一切使用しない。
  * EJS 側も `<%= ... %>` のみを使用する。
* **重複描画防止**: `const renderedMessageIds = new Set();` と `let lastMessageId = 0;` を保持し、Socket.IO とポーリングの両方で同一メッセージを受信しても 1 度しか描画しない。
* **再接続時の最新 20 件同期**: Socket.IO の `connect`（再接続）イベント発火時、またはオフラインから `online` イベントで復帰した際は、`chat:join`（または `joinRoom`）を実行して最新履歴と参加者数を再同期する。
* **不要負荷の抑制**: 満席ビュー表示中は Heartbeat およびメッセージポーリングを停止する。

---

## 8. 例外・エラー処理フロー設計

| 発生レイヤー | 想定エラー | サーバーの対応（HTTP / code） | フロントエンドの挙動 |
| :--- | :--- | :--- | :--- |
| **フロント入力** | ユーザー名/コメント空・文字数超過 | （リクエスト未送信） | エラーバナーに表示し、対象入力欄へフォーカス |
| **Controller / Socket** | 必須項目欠落・型不正・不正 `sessionId` | `400` / `BAD_REQUEST` | エラーバナーに表示 |
| **Controller / Socket** | 文字数範囲外（名前 30 超・コメント 500 超） | `422` / `UNPROCESSABLE_ENTITY` | エラーバナーに表示 |
| **Controller / Socket** | 定員 5 名超過（6 人目以降のアクセス） | `409` / `ROOM_FULL` | 満席案内ビューへ切り替え（チャット非表示・投稿不可）、Heartbeat・ポーリング停止 |
| **Controller / Socket** | 未入室・期限切れ状態での投稿 | `403` / `NOT_JOINED` | エラーバナー表示の上、再入室を試行（満席なら満席ビューへ） |
| **Model (DB)** | Neon 接続障害・クエリエラー | `503` / `SERVICE_UNAVAILABLE` または `500` | エラーバナーに「サーバーとの通信に一時的な問題が発生しました」等を表示（サーバーはクラッシュさせない） |
| **Socket.IO** | WebSocket 接続失敗・切断（Vercel 等） | （サーバー正常稼働継続） | 自動で「同期モード（3 秒ポーリング）」へフォールバックし、利用を継続 |
| **ネットワーク** | ブラウザオフライン・Fetch 失敗 | （Fetch 例外） | エラーバナーに「通信エラーが発生しました。接続状態を確認してください」を表示 |

---

## 9. `index.ts` 統合方針と既存機能への非影響

既存の `index.ts` に対する変更は以下の最小限に留める。

1. `http.createServer(app)` を生成し、`initChatSocket(server)` で `Socket.IO` をアタッチする。
2. 以下の 2 ルーターをマウントする。
   ```typescript
   app.use('/chat', chatPageRouter);
   app.use('/api/v1/chat', chatApiRouter);
   ```
3. 既存の `app.listen(port, ...)` を `server.listen(port, ...)` に置き換える。あわせて、Vercel のサーバーレスランタイムで Express アプリとして確実に認識されるよう、モジュール末尾に `export default app;` を追加し、Vercel 環境（`process.env.VERCEL`）では `server.listen` をスキップしない／または Vercel 仕様に合わせて動作するよう既存挙動との互換性を保つ（既存 `index.ts` は `app.listen(port)` で動作しているため、`if (!process.env.VERCEL)` で `server.listen` をガードし `export default app;` をエクスポートする標準形式とする）。
4. Express のグローバルエラーハンドラー（不正な JSON ボディ等の例外捕捉用）を既存ルートの末尾に配置し、API リクエストの不正 JSON 時にもサーバーがクラッシュせず統一エラー JSON を返せるようにする。
5. 既存の `/`、`/api/db-check`、`/todo`、`/api/v1/todos`、`/ai`、`/api/v1/ai`、`/ai/v2`、`/api/v2/ai`、および `db.ts` の設定には一切変更を加えない。