# AI対話アプリ V2 設計書 (`03_design.md`)

## 1. 作るものとファイルの役割

既存の TODO アプリ（`src/apps/todo/`）および AI 質問機能 V1（`src/apps/ai/`）の設計パターンを踏襲し、画面用ルート（`/ai/v2`）と REST API 用ルート（`/api/v2/ai`）を分離して構成する。V1 のルート・コード・DB テーブルには一切手を入れず、V2 として完全に独立したモジュール・テーブルを新設する。

* **画面**: 話題ごとに会話を作成・一覧切替・削除しながら AI と対話できる 2 ペイン構成の独立 Web 画面（`/ai/v2`）
* **API**: 会話管理および会話単位のメッセージ送受信を担う REST API（`/api/v2/ai`）

### 1.1. ファイル配置一覧（`my-express-site/` 配下）

| 区分 | ファイルパス | 役割 |
| :--- | :--- | :--- |
| **エントリポイント** | `index.ts` | `aiV2PageRouter`（`/ai/v2`）および `aiV2ApiRouter`（`/api/v2/ai`）のマウントのみを追加（最小限の変更） |
| **ルーティング** | `src/apps/ai/v2/aiV2Router.ts` | `aiV2PageRouter`（画面表示）と `aiV2ApiRouter`（REST API）の定義・エクスポート |
| **コントローラー** | `src/apps/ai/v2/aiV2Controller.ts` | パスパラメータ・ボディ検証、Model / Service の呼び出し制御、統一フォーマットでの JSON レスポンス・エラー返却 |
| **モデル（DB）** | `src/apps/ai/v2/aiV2Model.ts` | 既存 `db.ts`（`pool`）を用いた Neon 上の `ai_v2_conversations` / `ai_v2_messages` テーブル操作 |
| **サービス（AI）** | `src/apps/ai/v2/aiV2Service.ts` | `@google/genai` を用いた Gemini API（`gemini-3.5-flash-lite`）呼び出し・タイムアウト制御・例外正規化 |
| **SQL（DDL）** | `sql/ai/040_create_ai_v2_tables.sql` | Neon 用 `ai_v2_conversations` / `ai_v2_messages` テーブルおよびインデックス作成 SQL |
| **ビュー** | `views/ai/v2/index.ejs` | 2 ペイン構成チャット画面テンプレート（会話一覧サイドバー、新規会話作成フォーム、チャットエリア、削除確認モーダル、`marked` / `DOMPurify` の CDN 読み込み） |
| **フロント API 層** | `public/ai/v2/AiV2Api.js` | `Fetch API` を隠蔽する `AiV2Api` クラス（V1 の `AiApi.js` に準拠） |
| **フロント画面制御** | `public/ai/v2/main.js` | 画面状態管理、会話作成・選択切替・削除モーダル制御、Markdown 変換＋サニタイズ、モバイルドロワー制御 |

> **モジュール独立性の方針（`aiV2Service.ts` の分離理由）**:
> V1 の `src/apps/ai/aiService.ts` は V1 の型定義（`./aiModel.js` の `AiMessage`）に依存している。V1 ファイル群を一切変更しない原則を守り、V2 単独での保守性・完結性を保つため、V1 同等の堅牢なエラー処理・タイムアウト制御を備えた `src/apps/ai/v2/aiV2Service.ts` を独立配置する。

> **ESM インポート規約**:
> 既存コードに合わせ、TypeScript 内の相対インポートには拡張子 `.js` を付与する。`src/apps/ai/v2/` はプロジェクト直下から 4 階層下になるため、`db.ts` のインポートパスは `../../../../db.js` となる。

---

## 2. リクエストの処理フロー

### 2.1. 画面初期表示・再読み込み（未選択状態）
1. ユーザーがブラウザで `/ai/v2` にアクセス（または再読み込み）する。
2. `index.ts` → `aiV2PageRouter` が `res.render('ai/v2/index')` を実行し、`views/ai/v2/index.ejs` を返す。
3. ブラウザで `public/ai/v2/main.js` が起動し、初期状態を「会話未選択（`selectedConversationId = null`）」として、`AiV2Api.fetchConversations()` 経由で `GET /api/v2/ai/conversations` を呼び出す。
4. `aiV2Controller` → `aiV2Model` が Neon の `ai_v2_conversations` テーブルから会話一覧を最終更新日時降順（`updated_at DESC, id DESC`）で取得し、JSON で返却する。
5. `main.js` がサイドバーに会話一覧を描画する。チャット領域は「会話未選択状態」の案内画面を表示し、メッセージ入力欄・送信ボタンは無効のまま待機する。

### 2.2. 新しい会話の作成（手動タイトル設定）
1. ユーザーがサイドバーの新規会話フォームに任意のタイトルを入力し、「作成」ボタン（または Enter）を押下する。
2. `main.js` がフロント側バリデーション（空文字・100 文字超過チェック）と二重送信防止を行ったうえで、`AiV2Api.createConversation(title)` 経由で `POST /api/v2/ai/conversations` を呼び出す。
3. `aiV2Controller` がリクエストボディの `title` を検証し、`aiV2Model.createConversation(trimmedTitle)` で `ai_v2_conversations` に 1 レコード登録する。
4. 作成された会話オブジェクトを `201 Created` で返却する。
5. `main.js` が作成された会話を一覧の先頭へ追加して**自動的に選択状態**へ切り替え、チャット領域を空の会話状態（メッセージ 0 件案内）として入力欄を有効化し、質問入力欄へフォーカスを移す。

### 2.3. 会話の選択切替・再開
1. ユーザーが会話一覧から任意の会話項目をクリックする（AI 応答待機中や削除処理中は操作ロックにより無効）。
2. `main.js` が選択中 ID を更新して読み込み状態へ切り替え、`AiV2Api.fetchMessages(conversationId)` 経由で `GET /api/v2/ai/conversations/:conversationId/messages` を呼び出す。
3. `aiV2Controller` が `conversationId` を検証し、`aiV2Model.getConversationById(id)` で存在確認（存在しなければ `404 NOT_FOUND`）したうえで、`aiV2Model.getMessagesByConversationId(id)` で当該会話のメッセージ全件を `id ASC`（時系列昇順）で取得し、`200 OK` で返却する。
4. `main.js` が選択中会話のヘッダータイトルを更新し、メッセージ履歴を描画（`user` はプレーンテキスト、`model` は Markdown 変換＋サニタイズ）して最下部へスクロール、入力欄を有効化する。

### 2.4. 質問送信・AI 応答生成・永続化（会話単位）
1. ユーザーが会話を選択した状態で質問を入力し送信する。
2. `main.js` が入力チェックと操作ロック（入力欄・送信ボタン・会話切替・新規作成・削除ボタンを無効化）を行い、ユーザー発言の仮バブルと AI ローディングバブルを表示したうえで、`AiV2Api.sendMessage(conversationId, message)` 経由で `POST /api/v2/ai/conversations/:conversationId/messages` を呼び出す。
3. `aiV2Controller` が `conversationId` および `message` のバリデーションを行う。
4. `aiV2Model.getConversationById(conversationId)` で対象会話の存在を確認する（存在しない場合は Gemini API を呼ばず `404 NOT_FOUND` を返却）。
5. `aiV2Model.getRecentMessagesByConversationId(conversationId, 20)` で**当該会話に紐づく直近 20 件（10 往復分）のみ**を取得する。
6. `aiV2Service.generateReply(history, trimmedMessage)` が `@google/genai` 経由で `gemini-3.5-flash-lite` に文脈＋最新質問を送信し、回答テキストを取得する。
7. **Gemini API の呼び出し成功後**、`aiV2Model.createMessagePairAndTouchConversation(conversationId, trimmedMessage, replyText)` を実行し、単一の CTE クエリで「親会話の `updated_at` 更新」と「ユーザー発言・AI 回答の 2 行登録」を原子的に永続化する。
8. 登録された会話情報・ユーザー発言・AI 回答を `201 Created` で返却する。
9. `main.js` が仮バブルとローディング表示を確定メッセージに置き換え、サイドバーの該当会話の `updated_at` を更新して一覧先頭へ並べ替え、操作ロックを解除する。

### 2.5. 会話の削除（確認ダイアログあり）
1. ユーザーが会話一覧内の任意の会話の削除ボタンをクリックする（親ボタンの選択クリックが伝播しないよう `stopPropagation()` で制御）。
2. `main.js` が削除確認モーダルを開き、対象会話のタイトル（`textContent`）と「元に戻せません」旨の警告を表示する。
3. ユーザーが「キャンセル」を押下した場合はモーダルを閉じるのみで終了する。
4. ユーザーが「削除する」を押下すると、確認ボタンを無効化したうえで `AiV2Api.deleteConversation(conversationId)` 経由で `DELETE /api/v2/ai/conversations/:conversationId` を呼び出す。
5. `aiV2Controller` が `conversationId` を検証し、`aiV2Model.deleteConversation(conversationId)` を実行する。対象が存在すれば外部キー `ON DELETE CASCADE` により紐づく `ai_v2_messages` も連動削除され、`204 No Content` を返す（存在しなければ `404 NOT_FOUND`）。
6. `main.js` がモーダルを閉じ、一覧から該当会話を除去する。
   * **削除した会話が現在選択中の会話だった場合**: `selectedConversationId = null` に戻し、チャット領域を「会話未選択状態」へ切り替えて入力欄を無効化する。
   * **選択中以外の別会話を削除した場合**: 現在開いている会話の表示・入力状態をそのまま維持する。

---

## 3. DB の設計（Neon PostgreSQL）

V1 の `ai_messages` テーブルとは完全に独立した 2 テーブル（親：会話、子：メッセージ）を新設する。

### 3.1. テーブル定義

#### ① 会話管理テーブル：`ai_v2_conversations`

| カラム名 | データ型 | 制約 | 備考 |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY` | 自動採番の会話 ID |
| `title` | `TEXT` | `NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100)` | 会話タイトル（手動設定・空白のみ不可・最大 100 文字） |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 会話作成日時（UTC 基準） |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 最終更新日時（作成時およびメッセージ追加時に更新、一覧ソート基準） |

#### ② メッセージ履歴テーブル：`ai_v2_messages`

| カラム名 | データ型 | 制約 | 備考 |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY` | 自動採番のメッセージ ID（会話内の時系列ソート基準） |
| `conversation_id` | `INTEGER` | `NOT NULL REFERENCES ai_v2_conversations(id) ON DELETE CASCADE` | 所属する会話 ID（親削除時に子メッセージも連動削除） |
| `role` | `TEXT` | `NOT NULL CHECK (role IN ('user', 'model'))` | 発言者区分（Gemini SDK の `role` と統一） |
| `content` | `TEXT` | `NOT NULL CHECK (char_length(btrim(content)) > 0)` | メッセージ本文（空白のみ不可） |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 作成日時（UTC 基準） |

#### ③ インデックス設計

| インデックス名 | 対象テーブル・カラム | 目的 |
| :--- | :--- | :--- |
| `idx_ai_v2_conversations_updated_at` | `ai_v2_conversations (updated_at DESC, id DESC)` | 会話一覧の最終更新日時降順取得を高速化 |
| `idx_ai_v2_messages_conversation_id_id` | `ai_v2_messages (conversation_id, id DESC)` | 特定会話の直近 20 件取得・全件昇順取得・`ON DELETE CASCADE` 削除を高速化 |

### 3.2. DDL（`sql/ai/040_create_ai_v2_tables.sql`）

`IF NOT EXISTS` を付与し、再実行しても既存データを破壊しない冪等な DDL とする。

```sql
-- ============================================================================
-- AI対話アプリ V2 会話管理・メッセージ履歴テーブル作成用DDL
-- 対象DB: Neon (PostgreSQL)
-- 配置先: my-express-site/sql/ai/040_create_ai_v2_tables.sql
--
-- 適用手順:
--   Neon Console の SQL Editor 等から本ファイルの内容を実行してください。
--   IF NOT EXISTS を指定しているため、再実行しても既存テーブルは破壊されません。
--   ※ V1 の ai_messages テーブルには一切影響を与えません。
-- ============================================================================

CREATE TABLE IF NOT EXISTS ai_v2_conversations (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_v2_messages (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id INTEGER NOT NULL
    REFERENCES ai_v2_conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'model')),
  content TEXT NOT NULL CHECK (char_length(btrim(content)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_v2_conversations_updated_at
  ON ai_v2_conversations (updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_ai_v2_messages_conversation_id_id
  ON ai_v2_messages (conversation_id, id DESC);
```

### 3.3. データ整合性と接続プール（`max: 2`）に配慮したクエリ設計

Neon 向け接続プール（`db.ts` の `max: 2`）の接続長時間専有を避けるため、明示的な複数往復トランザクション（`BEGIN`〜`COMMIT`）は使わず、PostgreSQL のデータ変更 CTE を用いて **単一クエリで原子的に** 処理する。

* **メッセージペア登録＋親会話 `updated_at` 同時更新**:
  * Gemini API の呼び出し成功後にのみ実行する。
  * 万が一 AI 応答待機中に別操作で親会話が削除されていた場合、`updated_conv` が 0 行となるためメッセージは挿入されず、結果 0 行を検知して `404 NOT_FOUND` を安全に返却できる。
  * `VALUES` に並び順（`sort_order`）を付与して `ORDER BY v.sort_order` で挿入し、必ず `user` → `model` の順で `id` が採番されるようにする。

```sql
WITH updated_conv AS (
  UPDATE ai_v2_conversations
  SET updated_at = NOW()
  WHERE id = $1
  RETURNING id, title, created_at, updated_at
),
inserted_msgs AS (
  INSERT INTO ai_v2_messages (conversation_id, role, content)
  SELECT updated_conv.id, v.role, v.content
  FROM updated_conv
  CROSS JOIN (
    VALUES (1, 'user', $2), (2, 'model', $3)
  ) AS v(sort_order, role, content)
  ORDER BY v.sort_order ASC
  RETURNING id, conversation_id, role, content, created_at
)
SELECT
  m.id,
  m.conversation_id,
  m.role,
  m.content,
  m.created_at,
  c.title AS conversation_title,
  c.created_at AS conversation_created_at,
  c.updated_at AS conversation_updated_at
FROM inserted_msgs m
JOIN updated_conv c ON c.id = m.conversation_id
ORDER BY m.id ASC;
```

* **特定会話の直近 20 件取得（文脈提供用）**:

```sql
SELECT id, conversation_id, role, content, created_at
FROM (
  SELECT id, conversation_id, role, content, created_at
  FROM ai_v2_messages
  WHERE conversation_id = $1
  ORDER BY id DESC
  LIMIT $2
) AS recent
ORDER BY id ASC;
```

* **会話削除（存在確認兼用）**:
  `RETURNING id` を用いることで、削除対象が存在したか（`rowCount > 0`）を 1 クエリで判定する。

```sql
DELETE FROM ai_v2_conversations
WHERE id = $1
RETURNING id;
```

---

## 4. API の共通ルール

既存の `aiController.ts`（V1）および `todoController.ts` の規約に完全準拠し、V2 で必要な `404 NOT_FOUND` を追加する。

* **ベース URL**: `/api/v2/ai`
* **リクエスト / レスポンス形式**: `application/json`
* **成功レスポンス**: `{ "data": ... }`（削除成功時は `204 No Content` でボディなし）
* **エラーレスポンス**: `{ "error": { "code": "...", "message": "..." } }`
* **パスパラメータ `:conversationId` の共通検証**:
  * 正規表現 `/^[1-9]\d*$/` に一致し、`Number(raw)` が PostgreSQL `INTEGER` の最大値（`2147483647`）以下であること。
  * 不正な場合は `400 Bad Request`（`code: "BAD_REQUEST"`, `message: "conversationIdは正の整数である必要があります"`）を返す。
* **ステータスコード基準**:
  * `200 OK`: 成功（会話一覧取得、メッセージ一覧取得）
  * `201 Created`: 成功（会話作成、質問送信・AI 回答保存）
  * `204 No Content`: 成功（会話削除）
  * `400 Bad Request` (`BAD_REQUEST`): 不正なパスパラメータ、必須キー欠落、型違い（文字列以外）
  * `404 Not Found` (`NOT_FOUND`): 指定された `conversationId` の会話が存在しない
  * `422 Unprocessable Entity` (`UNPROCESSABLE_ENTITY`): 業務バリデーション違反（トリム後の文字数範囲外）
  * `429 Too Many Requests` (`RATE_LIMITED`): Gemini API のレート制限超過
  * `500 Internal Server Error` (`INTERNAL_SERVER_ERROR`): 環境変数（`GEMINI_API_KEY`）未設定、その他予期せぬサーバー内部エラー
  * `502 Bad Gateway` (`AI_SERVICE_ERROR`): Gemini API からの異常応答・通信失敗
  * `503 Service Unavailable` (`SERVICE_UNAVAILABLE`): DB 接続失敗・一時的利用不可（V1 `isDatabaseUnavailableError` と同一判定）
  * `504 Gateway Timeout` (`GATEWAY_TIMEOUT`): Gemini API の応答タイムアウト

---

## 5. エンドポイント詳細仕様

### 5.1. 画面表示
* **メソッド / パス**: `GET /ai/v2`
* **処理**: `views/ai/v2/index.ejs` をレンダリングして返す。

### 5.2. 会話一覧を取得する
* **メソッド / パス**: `GET /api/v2/ai/conversations`
* **処理**: `ai_v2_conversations` から全件を `updated_at DESC, id DESC` で取得して返す。
* **成功レスポンス**: `200 OK`
  ```json
  {
    "data": [
      {
        "id": 2,
        "title": "SQLインデックス設計の相談",
        "created_at": "2026-12-01T05:10:00.000Z",
        "updated_at": "2026-12-01T05:15:30.000Z"
      },
      {
        "id": 1,
        "title": "Expressルーティング整理",
        "created_at": "2026-12-01T04:00:00.000Z",
        "updated_at": "2026-12-01T04:05:12.000Z"
      }
    ]
  }
  ```
  ※ 会話が 0 件の場合は `{ "data": [] }` を返す。

### 5.3. 新しい会話を作成する（手動タイトル設定）
* **メソッド / パス**: `POST /api/v2/ai/conversations`
* **リクエストボディ**:
  ```json
  {
    "title": "Expressルーティング整理"
  }
  ```
* **バリデーション仕様**:
  1. `title === undefined` または `title === null` → `400 BAD_REQUEST`（`titleは必須です`）
  2. `typeof title !== 'string'` → `400 BAD_REQUEST`（`titleは文字列である必要があります`）
  3. `trimmed = title.trim()` の長さが `0` または `100` 超 → `422 UNPROCESSABLE_ENTITY`（`titleは1〜100文字で入力してください`）
* **成功レスポンス**: `201 Created`
  ```json
  {
    "data": {
      "id": 3,
      "title": "Expressルーティング整理",
      "created_at": "2026-12-01T05:20:00.000Z",
      "updated_at": "2026-12-01T05:20:00.000Z"
    }
  }
  ```

### 5.4. 会話を削除する
* **メソッド / パス**: `DELETE /api/v2/ai/conversations/:conversationId`
* **処理**:
  1. `:conversationId` の正の整数チェック（違反時 `400 BAD_REQUEST`）。
  2. `ai_v2_conversations` から該当レコードを削除（紐づく `ai_v2_messages` は `ON DELETE CASCADE` で自動削除）。
  3. 対象が存在しない場合は `404 NOT_FOUND`（`指定された会話が見つかりません`）。
* **成功レスポンス**: `204 No Content`（レスポンスボディなし）

### 5.5. 指定会話のメッセージ履歴を取得する
* **メソッド / パス**: `GET /api/v2/ai/conversations/:conversationId/messages`
* **処理**:
  1. `:conversationId` の正の整数チェック（違反時 `400 BAD_REQUEST`）。
  2. 対象会話の存在確認（存在しない場合は `404 NOT_FOUND`）。
  3. 当該会話に紐づくメッセージを `id ASC`（時系列昇順）で全件取得して返す。
* **成功レスポンス**: `200 OK`
  ```json
  {
    "data": {
      "conversation": {
        "id": 1,
        "title": "Expressルーティング整理",
        "created_at": "2026-12-01T04:00:00.000Z",
        "updated_at": "2026-12-01T04:05:12.000Z"
      },
      "messages": [
        {
          "id": 10,
          "conversation_id": 1,
          "role": "user",
          "content": "Expressでルーターを分割するメリットは？",
          "created_at": "2026-12-01T04:05:10.000Z"
        },
        {
          "id": 11,
          "conversation_id": 1,
          "role": "model",
          "content": "機能単位で責務を分離でき、保守性が向上します。",
          "created_at": "2026-12-01T04:05:12.000Z"
        }
      ]
    }
  }
  ```

### 5.6. 指定会話へ質問を送信し AI 回答を取得・保存する
* **メソッド / パス**: `POST /api/v2/ai/conversations/:conversationId/messages`
* **リクエストボディ**:
  ```json
  {
    "message": "画面用とAPI用でルーターを分ける設計はどうですか？"
  }
  ```
* **バリデーション仕様**:
  1. `:conversationId` の正の整数チェック（違反時 `400 BAD_REQUEST`）。
  2. `message === undefined` または `message === null` → `400 BAD_REQUEST`（`messageは必須です`）
  3. `typeof message !== 'string'` → `400 BAD_REQUEST`（`messageは文字列である必要があります`）
  4. `trimmed = message.trim()` の長さが `0` または `2000` 超 → `422 UNPROCESSABLE_ENTITY`（`messageは1〜2000文字で入力してください`）
* **処理**:
  1. 対象会話の存在確認（存在しない場合は `404 NOT_FOUND`）。
  2. 当該会話の直近 20 件（10 往復分）を Neon から取得。
  3. `aiV2Service.generateReply(history, trimmed)` で Gemini API（`gemini-3.5-flash-lite`）を呼び出す。
  4. 応答取得成功後、CTE クエリで `user` / `model` の 2 行登録と親会話 `updated_at` 更新を原子的に実行（更新対象 0 行時は `404 NOT_FOUND`）。
* **成功レスポンス**: `201 Created`
  ```json
  {
    "data": {
      "conversation": {
        "id": 1,
        "title": "Expressルーティング整理",
        "created_at": "2026-12-01T04:00:00.000Z",
        "updated_at": "2026-12-01T05:25:00.000Z"
      },
      "userMessage": {
        "id": 12,
        "conversation_id": 1,
        "role": "user",
        "content": "画面用とAPI用でルーターを分ける設計はどうですか？",
        "created_at": "2026-12-01T05:25:00.000Z"
      },
      "assistantMessage": {
        "id": 13,
        "conversation_id": 1,
        "role": "model",
        "content": "非常に良い設計です。\n\n- **関心事の分離**...",
        "created_at": "2026-12-01T05:25:00.000Z"
      }
    }
  }
  ```

---

## 6. Gemini API 連携設計（`src/apps/ai/v2/aiV2Service.ts`）

V1 の `src/apps/ai/aiService.ts` と同一の仕様・安全設計を独立モジュールとして実装する。

* **SDK / 環境変数**: `@google/genai`、`GEMINI_API_KEY`（リクエスト処理時に検証し、未設定でもアプリ起動や TODO 機能を止めない）
* **モデル**: `process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite'`
* **コンテキスト入力**: 選択中の会話から取得した直近 20 件の `AiV2Message[]` と今回の `userMessage` のみを `contents` 配列へ変換して渡す（他会話の履歴は絶対に混入しない）。
* **システム指示（`systemInstruction`）**: V1 と同じく「親切で分かりやすい日本語（またはユーザーの言語）で簡潔かつ正確に回答し、必要に応じて Markdown 記法を活用する」旨を設定。
* **タイムアウト制御**: `AbortController` + `Promise.race` により **25,000 ms（25 秒）** で中断し、`AiV2ServiceError(504, 'GATEWAY_TIMEOUT', ...)` を送出する。
* **エラー正規化**:
  * API キー未設定 → `500 INTERNAL_SERVER_ERROR`
  * 429 / `RESOURCE_EXHAUSTED` → `429 RATE_LIMITED`
  * タイムアウト / `AbortError` → `504 GATEWAY_TIMEOUT`
  * 空応答・その他通信異常 → `502 AI_SERVICE_ERROR`

---

## 7. 画面およびフロントエンド設計

### 7.1. 画面レイアウト構成（`views/ai/v2/index.ejs`）

V1 のデザインシステム（ライト／ダークモード自動切替の CSS 変数、`[hidden]` 制御、`.markdown-body` スタイル、アクセシビリティ属性）を継承しつつ、会話一覧管理に適した **2 ペイン構成** とする。

```text
+-----------------------------------------------------------------------+
| ヘッダー: [☰(モバイル時)] AI 対話チャット V2 [モデルバッジ]   [TODO] [V1] |
+----------------------+------------------------------------------------+
| サイドバー (会話一覧) | チャットメイン領域                              |
|                      | [エラーバナー (発生時のみ表示)]                  |
| [タイトル入力欄     ] | ---------------------------------------------- |
| [+ 新しい会話を作成 ] | 会話ヘッダー: 選択中の会話タイトル / 更新日時     |
| -------------------- | ---------------------------------------------- |
| ・会話A (選択中) [🗑] |  [未選択時]: 「会話を選択または新規作成...」案内  |
| ・会話B          [🗑] |  [選択時]  : メッセージ履歴（user右 / AI左）    |
| ・会話C          [🗑] |                                                |
|                      | ---------------------------------------------- |
|                      | 質問入力フォーム (<textarea> + [送信])           |
|                      | Ctrl+Enter で送信               0 / 2000       |
+----------------------+------------------------------------------------+
```

* **レスポンシブ設計（ブレークポイント `768px`）**:
  * **デスクトップ（`> 768px`）**: 左サイドバー固定幅（`280px`〜`300px`）＋右チャットエリア（残り全幅）の常時 2 ペイン表示。
  * **モバイル（`<= 768px`）**: サイドバーは左スライドインのドロワーとし、ヘッダーの「会話一覧」ボタンで開閉する（背景オーバーレイ付き）。会話の選択または新規作成が完了したら自動でドロワーを閉じ、チャット画面に集中できるようにする。

### 7.2. Markdown レンダリングおよび XSS 対策

V1 と同一バージョンの CDN を `views/ai/v2/index.ejs` から読み込む。

* `https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js`
* `https://cdn.jsdelivr.net/npm/dompurify@3.2.4/dist/purify.min.js`
* **描画ルール**:
  * **AI 回答（`role === 'model'`）**: `DOMPurify.sanitize(marked.parse(content, { gfm: true, breaks: true }))` を `innerHTML` へ設定。
  * **ユーザー発言（`role === 'user'`）・会話タイトル・確認モーダル内のタイトル**: すべて `textContent` のみで描画し、HTML として解釈させない。

### 7.3. `AiV2Api` クラス設計（`public/ai/v2/AiV2Api.js`）

`Fetch API` 呼び出しとエラー解析をカプセル化する。HTTP ステータスコードもフロント側で判定できるよう、エラーオブジェクトに `status` と `code` を付与したカスタムエラー（`ApiError`）をスローする設計とする（404 時の自動復帰制御に利用）。

| メソッド | 呼び出し API | 戻り値 |
| :--- | :--- | :--- |
| `fetchConversations()` | `GET /api/v2/ai/conversations` | `Conversation[]`（`json.data`） |
| `createConversation(title)` | `POST /api/v2/ai/conversations` | `Conversation`（`json.data`） |
| `deleteConversation(conversationId)` | `DELETE /api/v2/ai/conversations/:conversationId` | `void`（`204`） |
| `fetchMessages(conversationId)` | `GET /api/v2/ai/conversations/:conversationId/messages` | `{ conversation, messages }`（`json.data`） |
| `sendMessage(conversationId, message)` | `POST /api/v2/ai/conversations/:conversationId/messages` | `{ conversation, userMessage, assistantMessage }`（`json.data`） |

### 7.4. フロントエンド状態管理と UI 制御マトリクス（`public/ai/v2/main.js`）

フロントエンドは単一の `state` オブジェクトで画面状態を管理する。

```javascript
const state = {
  conversations: [],          // 会話一覧（updated_at DESC）
  selectedConversationId: null, // 現在選択中の会話ID（初期値・再読み込み時は必ず null）
  messages: [],               // 選択中会話のメッセージ一覧
  isLoadingConversations: false,
  isLoadingMessages: false,
  isCreatingConversation: false,
  isSendingMessage: false,
  isDeletingConversation: false,
  pendingDeleteConversation: null, // 削除確認モーダル表示中の対象会話
};
```

#### 画面状態ごとの操作制御マトリクス

| 画面状態 | 新規作成フォーム | 会話一覧選択 | 会話削除ボタン | メッセージ入力・送信 | チャット表示エリア |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **未選択（初期・再読み込み・選択中削除後）** | 有効 | 有効 | 有効 | **無効**（プレースホルダで案内） | 未選択案内ビューを表示 |
| **会話選択済（待機中）** | 有効 | 有効 | 有効 | 有効 | 選択中会話のメッセージ履歴（0件時は開始案内） |
| **履歴読み込み中（`isLoadingMessages`）** | 無効 | 無効 | 無効 | 無効 | 読み込み中インジケーター表示 |
| **新規会話作成中（`isCreatingConversation`）** | 無効 | 無効 | 無効 | 無効 | 現状維持 |
| **AI 応答待機中（`isSendingMessage`）** | **無効** | **無効** | **無効** | **無効** | ユーザー仮発言＋AI ローディングバブル |
| **削除確認モーダル表示中** | （モーダル背面） | （モーダル背面） | （モーダル背面） | （モーダル背面） | モーダルに削除対象タイトルと警告を表示 |
| **削除実行中（`isDeletingConversation`）** | 無効 | 無効 | 無効 | 無効 | モーダル内「削除する」「キャンセル」を無効化 |

> **競合防止（会話切替と通信）**: `isSendingMessage`・`isLoadingMessages`・`isCreatingConversation`・`isDeletingConversation` のいずれかが `true` の間は、他会話への切替・作成・削除をロックすることで、非同期レスポンスの逆転による表示不整合を防ぐ。

---

## 8. 例外・エラー処理およびリカバリー設計

| 発生レイヤー | 想定エラー | サーバーの対応（HTTP / code） | フロントエンドの挙動・リカバリー |
| :--- | :--- | :--- | :--- |
| **フロント入力** | タイトル空 / 100 文字超、質問空 / 2,000 文字超 | （リクエスト未送信） | エラーバナーに案内を表示し、該当入力欄へフォーカス |
| **Controller** | `conversationId` 不正、必須キー欠落・型違い | `400` / `BAD_REQUEST` | エラーバナーに表示 |
| **Controller** | タイトル 1〜100 文字外 / 質問 1〜2,000 文字外 | `422` / `UNPROCESSABLE_ENTITY` | エラーバナーに表示（メッセージ送信時は仮発言取消＋入力復元） |
| **Controller / Model** | 対象会話が存在しない（別タブ削除済み等） | `404` / `NOT_FOUND` | エラーバナーに「選択した会話はすでに削除されています」旨を表示し、一覧を再取得。該当会話が選択中だった場合は未選択状態へ戻す |
| **Service (AI)** | `GEMINI_API_KEY` 未設定 | `500` / `INTERNAL_SERVER_ERROR` | エラーバナー表示＋仮発言取消＋入力欄へ質問復元 |
| **Service (AI)** | Gemini レート制限（429） | `429` / `RATE_LIMITED` | 同上 |
| **Service (AI)** | タイムアウト（25 秒超） | `504` / `GATEWAY_TIMEOUT` | 同上 |
| **Service (AI)** | Gemini API 通信・空応答異常 | `502` / `AI_SERVICE_ERROR` | 同上 |
| **Model (DB)** | Neon 接続障害（`08xxx` / `57P01` 等） | `503` / `SERVICE_UNAVAILABLE` | エラーバナー表示（送信時は仮発言取消＋入力復元） |
| **ネットワーク** | オフライン・サーバーダウン | （Fetch 例外） | 「通信エラーが発生しました。接続状態を確認してください」を表示 |

* **削除確認モーダルのアクセシビリティ**:
  * モーダル表示中は `Escape` キーおよび背景クリック（削除実行中を除く）でキャンセル閉じを可能にする。
  * 削除実行に失敗した場合はモーダルを閉じ、エラーバナーに理由を表示する（404 だった場合は一覧も再同期する）。

---

## 9. 既存機能への非影響・実装上の注意事項

1. **`index.ts` の変更は最小限とする**
   * V2 ルーターのインポートと以下のマウント追加のみを行う。
     ```typescript
     import { aiV2PageRouter, aiV2ApiRouter } from './src/apps/ai/v2/aiV2Router.js';
     // ...
     app.use('/ai/v2', aiV2PageRouter);
     app.use('/api/v2/ai', aiV2ApiRouter);
     ```
   * 既存の `/`、`/api/db-check`、`/todo`、`/api/v1/todos`、`/ai`、`/api/v1/ai` は一切変更しない。
2. **V1 ファイル・テーブルへの非変更**
   * `src/apps/ai/` 直下の V1 ファイル、`views/ai/index.ejs`、`public/ai/`、`sql/ai/030_create_ai_messages.sql`、および Neon 上の `ai_messages` テーブルには一切手を入れない。
   * V2 画面のヘッダーから `/`（TODO）および `/ai`（AI V1）へのナビゲーションリンクを配置する。
3. **`db.ts` の再利用と接続プール配慮**
   * 既存の `pool`（`max: 2`）を変更せず再利用する。`src/apps/ai/v2/aiV2Model.ts` からのインポートは `../../../../db.js` とする。
4. **事前準備（Neon へのテーブル適用）**
   * 動作確認・テスト実施前に Neon Console の SQL Editor で `sql/ai/040_create_ai_v2_tables.sql` を実行し、`ai_v2_conversations` と `ai_v2_messages` を作成しておく。