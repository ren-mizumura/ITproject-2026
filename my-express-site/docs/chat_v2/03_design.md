# リアルタイムチャット V2 設計書 (`03_design.md`)

## 1. 設計方針とアーキテクチャ概要

本設計書は、要件定義書（`docs/chat_v2/02_requirements.md`）および要望書（`01_chat-v2_request.md`）に基づき、パスワード付きルーム制リアルタイムチャット機能（V2：`/chat/v2/`）のシステム構造・責務分割・DB スキーマ・API／Socket.IO 仕様・処理フローを定義する。

### 1.1. 基本設計方針
1. **既存機能（V1・TOP・TODO・AI・404）との完全分離**:
   * V2 専用のディレクトリ（`src/apps/chat_v2/`、`public/chat_v2/`、`views/chat_v2/`、`sql/chat_v2/`）および独立した DB テーブル（`chat_v2_*`）を新設し、V1（`/chat`, `/api/v1/chat`, `chat_messages`, `chat_active_sessions`）へ一切影響を与えない。
   * 既存 `index.ts` への変更は、V2 ルーターのマウントと V2 Socket.IO 名前空間の初期化呼び出しのみに限定する。
2. **Neon DB を正（Source of Truth）としたマルチインスタンス整合性**:
   * ルーム上限（5 部屋）、各ルーム定員（5 席）、パスワード試行制限（5 回失敗で 60 秒ロック）、席の保持・再利用はすべて Neon PostgreSQL 上で管理する。
   * 既存の `db.ts`（`pool: max 2`）でコネクション枯渇を起こさないよう、同時作成・同時入室の排他制御は PostgreSQL のトランザクションレベル・アドバイザリロック（`pg_advisory_xact_lock`）を用いた単一クエリ（CTE）または短時間トランザクションで完結させる。
3. **ハイブリッド・リアルタイム同期（ローカル常駐 + Vercel Serverless 両対応）**:
   * **ローカル常駐環境**: 既存 `Socket.IO` サーバーに V2 専用名前空間（`/chat-v2`）を追加し、ルーム単位（`room:{roomId}`）で即時配信する（`REDIS_URL` 設定時は既存の Redis Adapter をそのまま共有）。
   * **Vercel Serverless 環境**: WebSocket 非接続・切断時は自動的に REST API ＋ 3 秒間隔の DB 差分ポーリング（`afterId` 指定）へフォールバックし、複数インスタンス間でも同じルームの新着メッセージを確実に届ける。
4. **V1 と異なる席ライフサイクル（通信切断時の席保持）**:
   * V1 のような短期 Heartbeat タイムアウトによる自動解放は行わず、**明示的退出またはルーム終了時刻到達（・講師による強制終了）まで席を保持**する。
   * `disconnect` イベントやタブ閉じ時には席を削除せず、同一タブが `sessionStorage` に保持する入室情報（`roomId`, `tabId`, `seatToken`）で再接続した際に同じ席を再利用する。

### 1.2. 全体アーキテクチャ図

```text
[ブラウザ (views/chat_v2/index.ejs + public/chat_v2/*)]
  │
  ├─ (1) ルーム一覧・作成・パスワード入室・復帰・退出・投稿・履歴取得
  │    └─▶ REST API (/api/v2/chat/*)
  │           └─▶ chatV2Router ─▶ chatV2Controller ─▶ services/* ─▶ models/* ─▶ Neon DB (chat_v2_*)
  │                                                         │ (投稿・退出・強制終了時)
  │                                                         ▼
  │                                                services/socketService.ts
  │
  ├─ (2) ローカル常駐環境（Socket.IO /chat-v2 接続成功時）
  │    └─▶ WebSocket (/chat-v2 名前空間) ◀────▶ services/socketService.ts
  │           ・room:{roomId} 単位で v2:message / v2:presence / v2:room_closed を受信
  │
  └─ (3) Vercel 等（Socket.IO 非接続・切断時：自動フォールバック）
       └─▶ 3秒間隔ポーリング (GET /api/v2/chat/rooms/:roomId/messages?afterId=...) ─▶ Neon DB
```

---

## 2. ディレクトリ構成と責務分割設計（`WISH-CHAT-V2-009` 対応）

要望 `WISH-CHAT-V2-009` に基づき、V2 の **Service 層・Model 層・ブラウザ側 JavaScript** を責務ごとに明確に分割する。

### 2.1. ファイル配置一覧（`my-express-site/` 配下）

| 区分 | ファイルパス | 種別 | 概要 |
| :--- | :--- | :--- | :--- |
| **既存変更（最小）** | `index.ts` | 修正 | `/chat/v2`・`/api/v2/chat` ルーター登録、V2 Socket.IO 名前空間初期化 |
| **既存変更（最小）** | `src/apps/chat/chatService.ts` | 修正 | `initChatSocket` が生成済み `SocketIOServer` インスタンスを返す（または `getChatIoInstance()` を公開）ように 1〜3 行追加 |
| **SQL（DDL）** | `sql/chat_v2/060_create_chat_v2_tables.sql` | 新規 | V2 用 4 テーブルおよびインデックス作成 SQL |
| **共通型・エラー** | `src/apps/chat_v2/chatV2Types.ts` | 新規 | 定数、エンティティ型、`ChatV2Error`、DB 障害判定ヘルパー |
| **ルーティング** | `src/apps/chat_v2/chatV2Router.ts` | 新規 | `chatV2PageRouter`（`/chat/v2`）と `chatV2ApiRouter`（`/api/v2/chat`） |
| **コントローラー** | `src/apps/chat_v2/chatV2Controller.ts` | 新規 | HTTP リクエスト抽出、Service 呼び出し、統一 JSON / エラー応答 |
| **Model 層 (3分割)** | `src/apps/chat_v2/models/roomModel.ts` | 新規 | `chat_v2_rooms` テーブルの DB 操作（作成・一覧・終了・排他ロック） |
| | `src/apps/chat_v2/models/seatModel.ts` | 新規 | `chat_v2_seats` / `chat_v2_auth_attempts` の DB 操作（入室・復帰・退出・試行制限） |
| | `src/apps/chat_v2/models/messageModel.ts` | 新規 | `chat_v2_messages` の DB 操作（保存・最新 20 件・差分取得） |
| **Service 層 (5分割)** | `src/apps/chat_v2/services/validationService.ts` | 新規 | 全入力バリデーション、パスワードハッシュ化・照合、管理キー検証 |
| | `src/apps/chat_v2/services/roomService.ts` | 新規 | ルーム一覧・作成・講師強制終了の業務処理 |
| | `src/apps/chat_v2/services/seatService.ts` | 新規 | 試行制限・パスワード照合・入室・同一タブ復帰・明示退出の業務処理 |
| | `src/apps/chat_v2/services/messageService.ts` | 新規 | 許可済み席検証・メッセージ保存・履歴取得・配信連携の業務処理 |
| | `src/apps/chat_v2/services/socketService.ts` | 新規 | Socket.IO `/chat-v2` 名前空間制御、ルーム別配信・イベント処理 |
| **ビュー** | `views/chat_v2/index.ejs` | 新規 | ルーム一覧・作成フォーム・パスワード入力モーダル・チャット画面 |
| **ブラウザ JS (5分割)** | `public/chat_v2/apiClient.js` | 新規 | REST API 通信の隠蔽・構造化エラー処理 |
| | `public/chat_v2/stateStore.js` | 新規 | `tabId`・入室情報（`sessionStorage`）・画面メモリ状態の一元管理 |
| | `public/chat_v2/realtimeClient.js` | 新規 | Socket.IO 接続と DB ポーリングのハイブリッド切替・再接続検知 |
| | `public/chat_v2/uiRenderer.js` | 新規 | DOM 描画（`textContent` 徹底）・重複排除・カウントダウン・バナー制御 |
| | `public/chat_v2/main.js` | 新規 | 初期化・イベント結線・画面遷移オーケストレーション |

> **ESM インポート規約**: TypeScript の相対インポートには拡張子 `.js` を付与する（例: `import * as roomModel from '../models/roomModel.js';`）。

---

### 2.2. 各層の分割理由・責務・参照関係

#### (1) Model 層（`src/apps/chat_v2/models/`：3 ファイル）
* **分割理由**: V2 では「ルームライフサイクル」「席と認証試行制限」「メッセージ履歴」の 3 つのデータ領域があり、それぞれ排他ロック粒度（全体 5 部屋ロック vs ルーム単位 5 席ロック vs ロック不要の追記）や更新頻度が異なる。テーブル責務ごとにファイルを分けることで、SQL の見通しを保ち、排他制御のバグ混入を防ぐ。
* **各ファイルの責務**:
  * `roomModel.ts`: `chat_v2_rooms` に対するクエリ。期限切れルームおよび残席の自動クリーンアップ、全体ロック（`pg_advisory_xact_lock`）付きの原子的ルーム作成（最大 5 部屋）、開催中一覧取得（現在席数集計込み）、単一ルーム取得、強制終了（`closed_at` 更新＋残席解放）。
  * `seatModel.ts`: `chat_v2_seats` と `chat_v2_auth_attempts` に対するクエリ。ルーム単位ロック付きの原子的入室（最大 5 席・同一タブ再利用）、`seatToken` による有効席検証・復帰確認、明示退出（`left_at` 更新）、パスワード試行失敗の記録・60 秒ロック判定・成功時リセット。
  * `messageModel.ts`: `chat_v2_messages` に対するクエリ。ルーム ID 紐づけのメッセージ保存、最新 20 件の時系列昇順取得、`afterId` 以降の差分取得。
* **参照関係**:
  * 全 Model は `../../../../db.js`（`pool`）と `../chatV2Types.js` のみを参照する。Model 同士は原則参照しない。

#### (2) Service 層（`src/apps/chat_v2/services/`：5 ファイル）
* **分割理由**: 業務ロジックが「入力検証・暗号処理」「ルーム管理」「入室・認証・席管理」「メッセージ送受信」「リアルタイム配信（Socket.IO）」の 5 関心事に分かれる。これらを分離することで、REST API（Controller）と Socket.IO（`socketService`）の双方から同じ業務処理（`seatService` / `messageService`）を安全に再利用でき、循環参照も回避できる。
* **各ファイルの責務**:
  * `validationService.ts`: ルーム名・パスワード・維持時間・ユーザー名・コメント・UUID・`tabId`・`seatToken`・`afterId` の検証、`crypto.scrypt` によるパスワードハッシュ生成と `timingSafeEqual` 照合、`CHAT_V2_ADMIN_KEY` の定数時間検証。
  * `roomService.ts`: 開催中ルーム一覧の整形返却、入力検証→ハッシュ化→原子的ルーム作成、管理キー検証→強制終了→`socketService.broadcastRoomClosed` 呼び出し。
  * `seatService.ts`: ルーム開催確認→試行制限確認→パスワード照合（失敗時カウント更新／成功時リセット）→原子的入室・`seatToken` 発行→最新 20 件取得→`socketService.broadcastPresence` 呼び出し。同一タブ復帰処理、明示退出処理。
  * `messageService.ts`: 席トークンおよびルーム開催状態の検証、入力検証→メッセージ保存→`socketService.broadcastMessage` 呼び出し、最新履歴・差分履歴の取得。
  * `socketService.ts`: 既存 `SocketIOServer` 上への `/chat-v2` 名前空間登録、`v2:join` / `v2:send` / `v2:leave` イベントのハンドリング、`room:{roomId}` 単位のブロードキャスト関数（`broadcastMessage`, `broadcastPresence`, `broadcastRoomClosed`）の提供。
* **参照関係**:
  ```text
  chatV2Controller.ts
    ├──▶ roomService.ts      ──▶ validationService.ts, roomModel.ts, socketService.ts
    ├──▶ seatService.ts      ──▶ validationService.ts, roomModel.ts, seatModel.ts, messageModel.ts, socketService.ts
    └──▶ messageService.ts   ──▶ validationService.ts, roomModel.ts, seatModel.ts, messageModel.ts, socketService.ts

  socketService.ts
    └──▶ validationService.ts, seatService.ts (席検証・退出), messageService.ts (投稿)
         ※ ブロードキャスト関数は socketService 内の io 名前空間インスタンスを直接参照するため循環参照が発生しない
  ```

#### (3) ブラウザ側 JavaScript（`public/chat_v2/`：5 ファイル）
* **分割理由**: V2 のフロントエンドは「API 通信」「タブ単位の入室状態永続化」「Socket.IO とポーリングのハイブリッド同期」「XSS 安全な DOM 描画」「画面イベント制御」と責務が多岐にわたる。これらを分離することで、画面描画ロジックと通信・状態管理を疎結合にし、作成・入室・復帰・投稿・退出の流れを追いやすくする。
* **各ファイルの責務**:
  * `apiClient.js`: `/api/v2/chat/*` への `fetch` 呼び出しを隠蔽する `ChatV2ApiClient` と `ChatV2ApiError` を提供。認証が必要な GET/POST で `x-tab-id` / `x-seat-token` ヘッダーを付与し、URL にパスワードやトークンを含めない。
  * `stateStore.js`: `sessionStorage` への `tabId`・現在入室中情報（`roomId`, `roomName`, `expiresAt`, `seatToken`）・ユーザー名の読み書きと、画面メモリ状態（`activeRoom`, `renderedMessageIds`, `lastMessageId`, `isDisconnected`, `isRoomClosed` 等）を管理。
  * `realtimeClient.js`: `io('/chat-v2')` の接続・再接続・切断検知、および非接続時の 3 秒間隔差分ポーリングを自動切替する。切断時は `onDisconnect`、再接続時は `onReconnect` コールバックを `main.js` へ通知する。
  * `uiRenderer.js`: すべての DOM 操作と描画を担当（`innerHTML` 不使用・`textContent` 徹底）。ルーム一覧カード描画、パスワード入力モーダル制御、メッセージ履歴の昇順描画（ID ベース重複排除）、残り時間表示、満席・切断・終了バナー・送信ボタン無効化制御。
  * `main.js`: `DOMContentLoaded` 時に上記 4 モジュールを初期化し、起動時自動復帰判定および各フォーム／ボタン（作成・入室・投稿・退出・一覧更新）のイベント処理を結線する。
* **読み込み順と参照関係（`views/chat_v2/index.ejs`）**:
  ```text
  1. /socket.io/socket.io.js
  2. /chat_v2/apiClient.js       (依存なし → window.ChatV2ApiClient, window.ChatV2ApiError)
  3. /chat_v2/stateStore.js      (依存なし → window.ChatV2StateStore)
  4. /chat_v2/realtimeClient.js  (依存なし → window.ChatV2RealtimeClient)
  5. /chat_v2/uiRenderer.js      (依存なし → window.ChatV2UiRenderer)
  6. /chat_v2/main.js            (上記4モジュールをインスタンス化して協調制御)
  ```

---

## 3. データベース設計（Neon PostgreSQL）

DDL 配置先：`sql/chat_v2/060_create_chat_v2_tables.sql`

### 3.1. テーブル定義

#### (1) `chat_v2_rooms`（ルーム管理テーブル）
| カラム名 | 型 | 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | ルーム一意識別子（サーバー側 `crypto.randomUUID()` 生成） |
| `name` | `TEXT` | `NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 50)` | ルーム名（トリム後 1〜50 文字） |
| `password_hash` | `TEXT` | `NOT NULL` | `scrypt$<saltHex>$<keyHex>` 形式のハッシュ（平文は保存しない） |
| `duration_minutes` | `INTEGER` | `NOT NULL CHECK (duration_minutes BETWEEN 1 AND 60)` | 指定維持時間（1〜60 分） |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 作成日時（DB 時刻） |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | 終了予定日時（`created_at + duration_minutes`） |
| `closed_at` | `TIMESTAMPTZ` | `NULL` | 終了確定日時（時間満了時の掃除または講師強制終了時に記録） |

* **開催中ルームの定義**: `closed_at IS NULL AND expires_at > NOW()`
* **インデックス**: `idx_chat_v2_rooms_active (expires_at) WHERE closed_at IS NULL`

#### (2) `chat_v2_seats`（ルーム席管理テーブル）
| カラム名 | 型 | 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY` | 席レコード ID |
| `room_id` | `UUID` | `NOT NULL REFERENCES chat_v2_rooms(id) ON DELETE CASCADE` | 対象ルーム ID |
| `tab_id` | `TEXT` | `NOT NULL CHECK (char_length(btrim(tab_id)) BETWEEN 16 AND 64)` | タブ固有識別子（`sessionStorage` 保持） |
| `seat_token` | `TEXT` | `NOT NULL UNIQUE CHECK (char_length(btrim(seat_token)) BETWEEN 32 AND 128)` | 入室許可トークン（`crypto.randomBytes(24).toString('hex')`） |
| `joined_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 入室日時 |
| `last_active_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 最終操作日時（復帰・投稿時に更新） |
| `left_at` | `TIMESTAMPTZ` | `NULL` | 席解放日時（明示退出またはルーム終了時に記録） |

* **有効席の定義**: `left_at IS NULL` かつ親ルームが開催中（`closed_at IS NULL AND expires_at > NOW()`）
* **制約・インデックス**:
  * 部分ユニークインデックス `uq_chat_v2_seats_active_room_tab ON chat_v2_seats (room_id, tab_id) WHERE left_at IS NULL`（同一ルーム×同一タブの席二重発行を DB レベルで防止）
  * `idx_chat_v2_seats_room_active ON chat_v2_seats (room_id) WHERE left_at IS NULL`（席数集計の高速化）
  * `idx_chat_v2_seats_tab_active ON chat_v2_seats (tab_id) WHERE left_at IS NULL`（1 タブ 1 ルーム制御用）

#### (3) `chat_v2_messages`（ルーム別メッセージ履歴テーブル）
| カラム名 | 型 | 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY` | メッセージ連番 ID |
| `room_id` | `UUID` | `NOT NULL REFERENCES chat_v2_rooms(id) ON DELETE CASCADE` | 対象ルーム ID |
| `username` | `TEXT` | `NOT NULL CHECK (char_length(btrim(username)) BETWEEN 1 AND 30)` | 投稿者名（1〜30 文字） |
| `comment` | `TEXT` | `NOT NULL CHECK (char_length(btrim(comment)) BETWEEN 1 AND 500)` | コメント本文（1〜500 文字） |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 投稿日時 |

* **インデックス**: `idx_chat_v2_messages_room_id_id ON chat_v2_messages (room_id, id DESC)`

#### (4) `chat_v2_auth_attempts`（パスワード試行制限テーブル）
| カラム名 | 型 | 制約 | 説明 |
| :--- | :--- | :--- | :--- |
| `room_id` | `UUID` | `NOT NULL REFERENCES chat_v2_rooms(id) ON DELETE CASCADE` | 対象ルーム ID |
| `client_key` | `TEXT` | `NOT NULL CHECK (char_length(btrim(client_key)) BETWEEN 1 AND 128)` | クライアント識別子（`tab:{tabId}`） |
| `failed_count` | `INTEGER` | `NOT NULL DEFAULT 0` | 連続失敗回数 |
| `locked_until` | `TIMESTAMPTZ` | `NULL` | ロック解除日時（5 回連続失敗時に `NOW() + INTERVAL '60 seconds'`） |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 最終更新日時 |
| — | — | `PRIMARY KEY (room_id, client_key)` | 複合主キー |

> **設計補足（`client_key` の選定理由）**: 演習環境では同一教室の NAT 配下から複数受講者が同一グローバル IP でアクセスする可能性があるため、IP 単位ロックによる他受講者への巻き込みを避け、形式検証済みの `tabId` 単位（`tab:{tabId}`）をキーとする。

### 3.2. 原子的排他制御（アドバイザリロック設計）

| 処理 | ロックキー | 処理内容（単一クエリ CTE） |
| :--- | :--- | :--- |
| **ルーム作成（最大 5 部屋）** | `pg_advisory_xact_lock(778001)` | 1. 期限切れルーム（`expires_at <= NOW() AND closed_at IS NULL`）の `closed_at` を更新し、残席の `left_at` を更新。<br>2. 開催中ルーム数を集計。<br>3. `active_rooms < 5` の場合のみ `INSERT INTO chat_v2_rooms`。 |
| **ルーム入室（各最大 5 席）** | `pg_advisory_xact_lock(778002, hashtext($roomId))` | 1. 対象ルームが開催中か確認。<br>2. 同一 `(room_id, tab_id)` に有効席があればそのまま再利用（`last_active_at = NOW()`）。<br>3. 新規の場合、有効席数 `< 5` なら同一 `tab_id` の他ルーム有効席を解放した上で `INSERT INTO chat_v2_seats`。 |
| **明示退出（席解放）** | `pg_advisory_xact_lock(778002, hashtext($roomId))` | 対象 `(room_id, tab_id, seat_token)` の有効席に `left_at = NOW()` を設定し、残りの有効席数を集計して返却。 |
| **ルーム強制終了（講師用）** | `pg_advisory_xact_lock(778001)` | 対象ルームの `closed_at = NOW()` を更新し、同ルームの残席すべてに `left_at = NOW()` を設定。 |

---

## 4. REST API 設計（`/api/v2/chat`）

すべてのレスポンスは既存機能と統一し、成功時は `{ data: ... }`、エラー時は `{ error: { code, message } }` を返す。

### 4.1. エンドポイント一覧

| Method | Path | 認証要件 | 概要 |
| :--- | :--- | :--- | :--- |
| `GET` | `/chat/v2` / `/chat/v2/` | なし | EJS 画面（`views/chat_v2/index.ejs`）をレンダリング |
| `GET` | `/api/v2/chat/rooms` | なし | 開催中ルーム一覧・現在席数・開催部屋数取得（期限切れ自動除外） |
| `POST` | `/api/v2/chat/rooms` | なし | 新規ルーム作成（最大 5 部屋制限・原子的排他制御） |
| `POST` | `/api/v2/chat/rooms/:roomId/join` | パスワード | パスワード照合・試行制限・原子的入室（最大 5 席）・最新 20 件取得 |
| `POST` | `/api/v2/chat/rooms/:roomId/resume` | `tabId` + `seatToken` | 同一タブの有効席による復帰（席再利用・最新 20 件再取得） |
| `POST` | `/api/v2/chat/rooms/:roomId/leave` | `tabId` + `seatToken` | 明示的退出・席解放 |
| `GET` | `/api/v2/chat/rooms/:roomId/messages` | ヘッダー `x-tab-id`, `x-seat-token` | 最新 20 件または `?afterId=N` 以降の差分メッセージ・現在席数取得 |
| `POST` | `/api/v2/chat/rooms/:roomId/messages` | `tabId` + `seatToken` | メッセージ保存・Socket.IO 同一ルーム配信 |
| `POST` | `/api/v2/chat/admin/rooms/:roomId/close` | ヘッダー `x-admin-key` | 講師による使用済みルーム強制終了・残席全解放 |

### 4.2. 主要エンドポイント入出力仕様

#### (1) `GET /api/v2/chat/rooms`
* **レスポンス (`200 OK`)**:
```json
{
  "data": {
    "activeRoomCount": 2,
    "maxRooms": 5,
    "maxSeatsPerRoom": 5,
    "serverTime": "2026-12-15T04:45:00.000Z",
    "rooms": [
      {
        "id": "550e8400-e29b-41d4-a716-446655440000",
        "name": "1班 打ち合わせ",
        "durationMinutes": 30,
        "createdAt": "2026-12-15T04:30:00.000Z",
        "expiresAt": "2026-12-15T05:00:00.000Z",
        "activeSeats": 3,
        "maxSeats": 5
      }
    ]
  }
}
```
> パスワード・パスワードハッシュはレスポンスに一切含めない。

#### (2) `POST /api/v2/chat/rooms`
* **リクエストボディ**: `{ "name": "1班 打ち合わせ", "password": "secret123", "durationMinutes": 30 }`
* **レスポンス (`201 Created`)**: `{ "data": { "room": { ... } } }`
* **主なエラー**: `400 BAD_REQUEST` / `422 UNPROCESSABLE_ENTITY`（入力不正）、`409 MAX_ROOMS_REACHED`（5 部屋上限到達）

#### (3) `POST /api/v2/chat/rooms/:roomId/join`
* **リクエストボディ**: `{ "tabId": "<tabId>", "password": "secret123" }`
* **レスポンス (`200 OK`)**:
```json
{
  "data": {
    "room": { "id": "...", "name": "...", "createdAt": "...", "expiresAt": "...", "activeSeats": 4, "maxSeats": 5 },
    "seatToken": "<48文字以上のランダム16進文字列>",
    "reusedSeat": false,
    "messages": [
      { "id": 101, "roomId": "...", "username": "太郎", "comment": "こんにちは", "createdAt": "..." }
    ]
  }
}
```
* **主なエラー**:
  * `401 INVALID_PASSWORD`（パスワード不一致）
  * `429 TOO_MANY_ATTEMPTS`（5 回連続失敗による 60 秒ロック中、`retryAfterSeconds` を含む）
  * `409 ROOM_FULL`（満席 5/5）
  * `410 ROOM_CLOSED`（ルーム終了済み）
  * `404 ROOM_NOT_FOUND`（ルームが存在しない）

#### (4) `POST /api/v2/chat/rooms/:roomId/resume`
* **リクエストボディ**: `{ "tabId": "<tabId>", "seatToken": "<seatToken>" }`
* **レスポンス (`200 OK`)**: `join` と同一形式（`reusedSeat: true`、最新 20 件を昇順で再取得）
* **主なエラー**: `410 ROOM_CLOSED`（ルーム終了済み）、`403 SEAT_INVALID`（席が無効または退出済み）

#### (5) `POST /api/v2/chat/rooms/:roomId/messages`
* **リクエストボディ**: `{ "tabId": "<tabId>", "seatToken": "<seatToken>", "username": "太郎", "comment": "よろしくお願いします" }`
* **レスポンス (`201 Created`)**: `{ "data": { "message": { "id": 102, "roomId": "...", "username": "太郎", "comment": "...", "createdAt": "..." } } }`
* **主なエラー**: `410 ROOM_CLOSED`、`403 SEAT_INVALID`、`422 UNPROCESSABLE_ENTITY`

#### (6) `GET /api/v2/chat/rooms/:roomId/messages?afterId=102`
* **リクエストヘッダー**: `x-tab-id: <tabId>`, `x-seat-token: <seatToken>`
* **レスポンス (`200 OK`)**: `{ "data": { "activeSeats": 4, "maxSeats": 5, "expiresAt": "...", "messages": [...] } }`
* **主なエラー**: `401 UNAUTHORIZED` / `403 SEAT_INVALID`（未入室閲覧を完全遮断）、`410 ROOM_CLOSED`

#### (7) `POST /api/v2/chat/rooms/:roomId/leave`
* **リクエストボディ**: `{ "tabId": "<tabId>", "seatToken": "<seatToken>" }`
* **レスポンス (`200 OK`)**: `{ "data": { "left": true, "activeSeats": 3, "maxSeats": 5 } }`

#### (8) `POST /api/v2/chat/admin/rooms/:roomId/close`
* **リクエストヘッダー**: `x-admin-key: <CHAT_V2_ADMIN_KEY>`
* **レスポンス (`200 OK`)**: `{ "data": { "closed": true, "roomId": "..." } }`
* **主なエラー**: `403 ADMIN_DISABLED`（環境変数未設定時）、`401 INVALID_ADMIN_KEY`（キー不一致）、`404 ROOM_NOT_FOUND`

---

## 5. Socket.IO 設計（名前空間 `/chat-v2`）

既存 `src/apps/chat/chatService.ts` が初期化する `SocketIOServer` インスタンスを共有し、V2 専用の名前空間 `io.of('/chat-v2')` を登録する。これにより V1 のデフォルト名前空間（`/`）と完全に分離しつつ、既存の Redis Adapter 設定も自動的に共有できる。

### 5.1. イベント仕様

| 方向 | イベント名 | ペイロード | 処理内容 |
| :--- | :--- | :--- | :--- |
| Client → Server | `v2:join` | `{ roomId, tabId, seatToken }` + Ack | DB で開催中かつ有効席であることを検証。許可時のみ既存購読ルームから `leave` し、`room:{roomId}` へ `join` する。未許可時は `{ ok: false, error }` を返し購読させない。 |
| Client → Server | `v2:send` | `{ roomId, tabId, seatToken, username, comment }` + Ack | `messageService.postMessage` を呼び出し、DB 保存成功後に `room:{roomId}` へ `v2:message` を配信し、Ack で保存済みメッセージを返却。 |
| Client → Server | `v2:leave` | `{ roomId, tabId, seatToken }` + Ack | `seatService.leaveRoom` を呼び出して席を解放し、`socket.leave('room:' + roomId)` を実行。残席数を `v2:presence` で配信。 |
| Server → Client | `v2:message` | `{ id, roomId, username, comment, createdAt }` | 同一ルーム（`room:{roomId}`）の許可済み参加者へ新着メッセージを 1 件配信。 |
| Server → Client | `v2:presence` | `{ roomId, activeSeats, maxSeats }` | 同一ルームの現在席数更新を通知。 |
| Server → Client | `v2:room_closed` | `{ roomId, reason }` | 講師強制終了・時間満了時に同一ルームの参加者へ終了を通知。 |
| System | `disconnect` | — | **DB の席は解放しない**（通信切断・タブ閉じ時もルーム終了まで席を保持するため）。Socket 側の購読解除のみ自動で行われる。 |

---

## 6. 主要処理フロー（作成・入室・復帰・投稿・退出）

`WISH-CHAT-V2-009` の確認条件を満たすよう、各処理でどのファイルがどの順で呼ばれるかを明示する。

### 6.1. ルーム作成フロー
1. **[ブラウザ]** 利用者が一覧画面でルーム名・パスワード・維持時間を入力し送信 → `main.js` がフロント検証を実施。
2. **[ブラウザ]** `apiClient.js` が `POST /api/v2/chat/rooms` を送信。
3. **[サーバー]** `chatV2Router.ts` → `chatV2Controller.createRoomHandler` → `roomService.createRoom`。
4. **[サーバー]** `validationService.ts` でルーム名（1〜50文字）・パスワード（4〜64文字・空白のみ不可）・維持時間（1〜60整数）を検証し、`scrypt` ハッシュを生成。
5. **[サーバー]** `roomModel.createRoomAtomically` がアドバイザリロック（`778001`）内で期限切れ掃除→5部屋未満確認→`INSERT` を実行。
6. **[ブラウザ]** 成功時は作成フォームをリセットし、`apiClient.fetchRooms()` で一覧を再取得、`uiRenderer.renderRoomList()` で最新一覧を表示（作成者自身もパスワード入力で入室する）。

### 6.2. ルーム入室フロー（パスワード認証＋5 席制御）
1. **[ブラウザ]** 利用者が一覧からルームを選択 → `uiRenderer` がパスワード入力モーダルを表示。
2. **[ブラウザ]** パスワード送信 → `main.js` が `stateStore.getOrCreateTabId()` で `tabId` を取得し、`apiClient.joinRoom(roomId, tabId, password)` を呼び出す。
3. **[サーバー]** `chatV2Controller.joinRoomHandler` → `seatService.joinRoom`。
4. **[サーバー]** `roomModel.findRoomById` で開催中確認 → `seatModel.getAuthAttempt` で 60 秒ロック中でないか確認 → `validationService.verifyPassword` でハッシュ照合。
   * 不一致時：`seatModel.recordAuthFailure` で失敗回数を加算（5 回目で 60 秒ロック）し、`401` または `429` を返却。
5. **[サーバー]** 一致時：`seatModel.resetAuthAttempts` で失敗回数をリセット → `seatModel.acquireSeatAtomically` がルーム単位ロック内で 5 席未満（または同一タブ再利用）を確認し、`seatToken` を発行。
6. **[サーバー]** `messageModel.getRecentMessages(roomId, 20)` で最新 20 件を古い順に取得し、`socketService.broadcastPresence` で席数更新を通知してレスポンス返却。
7. **[ブラウザ]** `stateStore.setActiveSession({ roomId, roomName, expiresAt, seatToken })` で `sessionStorage` へ保存 → `uiRenderer.showChatView()` で履歴 20 件を描画 → `realtimeClient.connect(roomId, tabId, seatToken)` で Socket.IO（または 3 秒ポーリング）を開始。

### 6.3. 通信切断・復帰（席再利用）フロー
1. **[切断中]** ネットワーク断・Socket 切断・ポーリング失敗を `realtimeClient.js` が検知 → `main.js` が `stateStore` を切断状態にし、`uiRenderer.setDisconnectedState(true)` で投稿フォームを無効化・切断バナーを表示（DB の席は保持されたまま）。
2. **[復帰試行]** 再接続イベント（Socket `connect` / `online` イベント / ページリロード起動時）で `main.js` が `stateStore.getActiveSession()` を参照し、`apiClient.resumeRoom(roomId, tabId, seatToken)` を実行。
3. **[サーバー]** `seatService.resumeRoom` が `roomModel`（開催中確認）と `seatModel.findAndTouchActiveSeat`（同一タブの有効席確認・二重カウントなし）を実行し、`messageModel.getRecentMessages(roomId, 20)` で最新履歴を再取得して返却。
4. **[ブラウザ]** 復帰許可時は `uiRenderer.replaceMessages(messages)` で履歴を読み直し、投稿フォームを再有効化。`410 ROOM_CLOSED` が返った場合は `realtimeClient.stop()`・`stateStore.clearActiveSession()`・`uiRenderer.showRoomClosedState()` で終了案内を表示し、以降の閲覧・投稿・受信を完全に停止する。

### 6.4. メッセージ投稿・受信フロー
1. **[ブラウザ]** 利用者がユーザー名・コメントを入力し送信 → `main.js` が切断中・終了済み・送信中ガードを確認し、送信ボタンを無効化。
2. **[ブラウザ]** Socket.IO 接続中なら `realtimeClient.sendMessage`（`v2:send`）、非接続時は `apiClient.postMessage`（`POST /api/v2/chat/rooms/:roomId/messages`）を送信。
3. **[サーバー]** `messageService.postMessage` が `validationService`（1〜30文字 / 1〜500文字）→ `roomModel`（開催中確認）→ `seatModel.verifyActiveSeat`（許可済み席確認）→ `messageModel.createMessage`（DB 保存）→ `socketService.broadcastMessage(roomId, saved)` の順に実行。
4. **[ブラウザ]** 受信メッセージ（Ack / `v2:message` / ポーリング差分）を `main.js` が受け取り、`roomId` が現在の入室先と一致することを確認した上で、`stateStore.markMessageRendered(msg.id)` で重複排除し、`uiRenderer.appendMessage(msg)` で描画する。

### 6.5. 明示退出・ルーム移動フロー
1. **[ブラウザ]** 利用者が「退出して一覧へ戻る」をクリック → `main.js` が `realtimeClient.stop()` で通信・ポーリングを停止し、`apiClient.leaveRoom(roomId, tabId, seatToken)` を呼び出す。
2. **[サーバー]** `seatService.leaveRoom` → `seatModel.releaseSeatAtomically` が `left_at = NOW()` を記録し、残席数を `socketService.broadcastPresence` で通知。
3. **[ブラウザ]** `stateStore.clearActiveSession()` で `sessionStorage` の入室情報を破棄し、`uiRenderer.showLobbyView()` で画面表示をクリアして一覧画面へ戻る。別ルームへ移動する場合は、一覧から再度パスワードを入力して入室する。

---

## 7. セキュリティ・ログ・エラーコード設計

### 7.1. パスワード・機密情報の秘匿ルール
* パスワードおよび `seatToken` は **常にリクエストボディまたは HTTP ヘッダーで送信** し、URL パスやクエリパラメータには一切含めない。
* サーバーログ（`console.log` / `console.error`）にリクエストボディ全体やパスワード・ハッシュ・`seatToken`・`CHAT_V2_ADMIN_KEY` を出力しない。
* パスワードハッシュ化は Node.js 標準 `crypto.scrypt`（16 バイトランダムソルト、64 バイト鍵長）を使用し、照合は `crypto.timingSafeEqual` で行う。

### 7.2. 統一エラーコード一覧

| HTTP Status | `error.code` | 発生条件 |
| :--- | :--- | :--- |
| `400` | `BAD_REQUEST` | 必須項目欠落、型不正、UUID / `tabId` / `afterId` 形式不正 |
| `401` | `INVALID_PASSWORD` | ルームパスワード不一致 |
| `401` | `UNAUTHORIZED` | 未入室（`x-tab-id` / `x-seat-token` 欠落） |
| `401` | `INVALID_ADMIN_KEY` | 講師用管理キー不一致 |
| `403` | `SEAT_INVALID` | 席が無効・退出済み・他タブのトークン |
| `403` | `ADMIN_DISABLED` | 環境変数 `CHAT_V2_ADMIN_KEY` 未設定 |
| `404` | `ROOM_NOT_FOUND` | 指定された `roomId` が存在しない |
| `409` | `MAX_ROOMS_REACHED` | 開催中ルームが上限（5 部屋）に達している |
| `409` | `ROOM_FULL` | 対象ルームが満席（5 席）に達している |
| `410` | `ROOM_CLOSED` | 対象ルームが終了時刻到達または強制終了済み |
| `422` | `UNPROCESSABLE_ENTITY` | 文字数範囲外、空白のみ、維持時間 1〜60 整数外 |
| `429` | `TOO_MANY_ATTEMPTS` | パスワード 5 回連続失敗による 60 秒ロック中 |
| `503` | `SERVICE_UNAVAILABLE` | Neon DB 接続障害 |
| `500` | `INTERNAL_SERVER_ERROR` | その他の予期しないサーバーエラー |

---

## 8. 実装ステップ計画

設計書の内容に基づき、以下の順序で段階的に実装を行う。

1. **DB スキーマ作成**: `sql/chat_v2/060_create_chat_v2_tables.sql`
2. **バックエンド基盤・Model 層**: `chatV2Types.ts` → `models/roomModel.ts` → `models/seatModel.ts` → `models/messageModel.ts`
3. **バックエンド Service 層**: `services/validationService.ts` → `services/socketService.ts` → `services/roomService.ts` → `services/seatService.ts` → `services/messageService.ts`
4. **バックエンド Controller / Router・既存統合**: `chatV2Controller.ts` → `chatV2Router.ts` → `chatService.ts`（最小修正）→ `index.ts`（最小修正）
5. **フロントエンド View / JS**: `views/chat_v2/index.ejs` → `public/chat_v2/apiClient.js` → `stateStore.js` → `realtimeClient.js` → `uiRenderer.js` → `main.js`
6. **ビルド・テスト検証**: `npm run build` およびローカル／Vercel 検証環境での全要望（`WISH-CHAT-V2-001`〜`009`）確認