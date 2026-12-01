# AI質問機能 設計書 (`03_design.md`)

## 1. 作るものとファイルの役割

既存の TODO アプリ（`src/apps/todo/`）の設計パターンを踏襲し、画面用ルート（`/ai`）と API 用ルート（`/api/v1/ai`）を分離して構成する。

* **画面**: AI とチャット形式で対話・履歴閲覧・履歴リセットを行う独立 Web 画面（`/ai`）
* **API**: フロントエンドから呼び出される REST API（`/api/v1/ai`）

### 1.1. ファイル配置一覧（`my-express-site/` 配下）

| 区分 | ファイルパス | 役割 |
| :--- | :--- | :--- |
| **エントリポイント** | `index.ts` | `aiPageRouter`（`/ai`）および `aiApiRouter`（`/api/v1/ai`）のマウントのみを追加（最小限の変更） |
| **ルーティング** | `src/apps/ai/aiRouter.ts` | `aiPageRouter`（画面表示）と `aiApiRouter`（REST API）の定義・エクスポート |
| **コントローラー** | `src/apps/ai/aiController.ts` | リクエスト検証、Model / Service の呼び出し制御、統一フォーマットでの JSON レスポンス・エラー返却 |
| **モデル（DB）** | `src/apps/ai/aiModel.ts` | 既存 `db.ts`（`pool`）を用いた Neon 上の `ai_messages` テーブル操作 |
| **サービス（AI）** | `src/apps/ai/aiService.ts` | `@google/genai` を用いた Gemini API（`gemini-3.5-flash-lite`）呼び出し・例外ラップ |
| **SQL（DDL）** | `sql/ai/030_create_ai_messages.sql` | Neon 用 `ai_messages` テーブル作成 SQL |
| **ビュー** | `views/ai/index.ejs` | チャット画面テンプレート（`marked` / `DOMPurify` の CDN 読み込み含む） |
| **フロント API 層** | `public/ai/AiApi.js` | `Fetch API` を隠蔽する `AiApi` クラス（`TodoApi.js` に準拠） |
| **フロント画面制御** | `public/ai/main.js` | イベント制御、DOM 描画、Markdown 変換＋サニタイズ、ローディング・エラー表示制御 |

> **ESM インポート規約**: 既存コードに合わせ、TypeScript 内の相対インポートには拡張子 `.js` を付与する（例: `import { pool } from '../../../db.js';`、`import * as aiModel from './aiModel.js';`）。

---

## 2. リクエストの処理フロー

### 2.1. 画面初期表示・履歴読み込み
1. ユーザーがブラウザで `/ai` にアクセスする。
2. `index.ts` → `aiPageRouter` が `res.render('ai/index')` を実行し、`views/ai/index.ejs` を返す。
3. ブラウザで `public/ai/main.js` が起動し、`AiApi.fetchMessages()` を通じて `GET /api/v1/ai/messages` を呼び出す。
4. `aiController` → `aiModel` が Neon の `ai_messages` テーブルから会話履歴を取得し、JSON で返却する。
5. `main.js` が履歴を時系列順に描画する（`user` はプレーンテキスト、`model` は Markdown 変換＋サニタイズ）。

### 2.2. 質問送信・AI 応答生成・永続化
1. ユーザーが質問を入力して送信する。
2. `main.js` が入力チェックと二重送信防止（送信ボタン無効化・ローディング表示）を行い、ユーザーの発言を画面に仮表示したうえで `AiApi.sendMessage(message)` を通じて `POST /api/v1/ai/messages` を呼び出す。
3. `aiController` がリクエストボディのバリデーション（必須・型・文字数）を行う。
4. `aiModel.getRecentMessages(20)` で Neon から直近 20 件（10 往復分）の会話履歴を取得する。
5. `aiService.generateReply(history, trimmedMessage)` が `@google/genai` 経由で `gemini-3.5-flash-lite` に履歴＋新しい質問を送信し、回答テキストを取得する。
6. **Gemini API の呼び出し成功後**、`aiModel.createMessagePair(trimmedMessage, replyText)` を実行し、ユーザー発言と AI 回答の 2 レコードを単一の `INSERT` 文で原子的に Neon へ永続化する。
7. 登録された 2 件のメッセージデータを `201 Created` でフロントエンドへ返却する。
8. `main.js` が AI 回答を Markdown レンダリング（＋サニタイズ）して追記し、最新メッセージまでスクロール、送信状態を解除する。

### 2.3. 会話履歴リセット
1. ユーザーがリセットボタンをクリックし、確認ダイアログで承認する。
2. `AiApi.clearMessages()` が `DELETE /api/v1/ai/messages` を呼び出す。
3. `aiModel.deleteAllMessages()` が `ai_messages` のレコードを全件削除し、`204 No Content` を返す。
4. `main.js` が画面上の会話履歴表示エリアを初期状態に戻す。

---

## 3. DB の設計（Neon PostgreSQL）

既存の TODO アプリと同様に、認証なしの単一チャット履歴（リセットボタンで全件初期化可能）としてシンプルに設計する。将来的に複数スレッド対応が必要になった場合は、別テーブルまたは `conversation_id` カラムの追加で拡張可能な構成とする。

### 3.1. テーブル定義

* **テーブル名**: `ai_messages`（既存の `todo_tasks` に合わせたスネークケース複数形）
* **DDL ファイル**: `sql/ai/030_create_ai_messages.sql`

| カラム名 | データ型 | 制約 | 備考 |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY` | 自動採番 ID（時系列ソート基準） |
| `role` | `TEXT` | `NOT NULL CHECK (role IN ('user', 'model'))` | 発言者区分（Gemini SDK の `role` と統一） |
| `content` | `TEXT` | `NOT NULL CHECK (char_length(btrim(content)) > 0)` | メッセージ本文（空白のみ不可） |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | 作成日時（タイムゾーン付き） |

### 3.2. DDL（`sql/ai/030_create_ai_messages.sql`）

```sql
CREATE TABLE IF NOT EXISTS ai_messages (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('user', 'model')),
  content TEXT NOT NULL CHECK (char_length(btrim(content)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

### 3.3. 永続化時のデータ整合性設計
* **保存タイミング**: Gemini API の応答取得に**成功した後**にのみ DB へ保存する。これにより、API タイムアウトや通信エラー時に「回答のない質問レコード」が DB に残留することを防ぐ。
* **原子的保存（1クエリ2行 INSERT）**: Neon 接続プール（`db.ts` の `max: 2`）の接続専有を避けるため、個別トランザクションで接続を握り続けるのではなく、単一のパラメータ化 `INSERT` 文で 2 行を一括登録する。
  ```sql
  INSERT INTO ai_messages (role, content)
  VALUES ('user', $1), ('model', $2)
  RETURNING id, role, content, created_at;
  ```
* **文脈取得クエリ**: 最新 20 件（10 往復分）を降順で抽出し、アプリ側またはサブクエリで昇順に並べ替えて Gemini API へ渡す。
  ```sql
  SELECT id, role, content, created_at
  FROM (
    SELECT id, role, content, created_at
    FROM ai_messages
    ORDER BY id DESC
    LIMIT $1
  ) AS recent
  ORDER BY id ASC;
  ```

---

## 4. API の共通ルール

既存の `todoController.ts` および `docs/todo/02_design.md` の規約に完全準拠する。

* **ベース URL**: `/api/v1/ai`
* **リクエスト / レスポンス形式**: `application/json`
* **成功レスポンス**: `{ "data": ... }`（削除成功時は `204 No Content` でボディなし）
* **エラーレスポンス**: `{ "error": { "code": "...", "message": "..." } }`
* **ステータスコード基準**:
  * `200 OK`: 成功（履歴一覧取得）
  * `201 Created`: 成功（質問送信・AI 回答生成・保存）
  * `204 No Content`: 成功（履歴全件削除）
  * `400 Bad Request` (`BAD_REQUEST`): 不正な JSON 構文、必須キー（`message`）欠落、型違い（文字列以外）
  * `422 Unprocessable Entity` (`UNPROCESSABLE_ENTITY`): 業務バリデーション違反（トリム後 0 文字、または 2,000 文字超過）
  * `429 Too Many Requests` (`RATE_LIMITED`): Gemini API のレート制限超過
  * `500 Internal Server Error` (`INTERNAL_SERVER_ERROR`): 環境変数（`GEMINI_API_KEY`）未設定、その他予期せぬサーバー内部エラー
  * `502 Bad Gateway` (`AI_SERVICE_ERROR`): Gemini API からの異常応答・通信失敗
  * `503 Service Unavailable` (`SERVICE_UNAVAILABLE`): DB 接続失敗・一時的利用不可
  * `504 Gateway Timeout` (`GATEWAY_TIMEOUT`): Gemini API の応答タイムアウト

---

## 5. エンドポイント詳細仕様

### 5.1. 画面表示
* **メソッド / パス**: `GET /ai`
* **処理**: `views/ai/index.ejs` をレンダリングして返す。

### 5.2. 会話履歴一覧を取得する
* **メソッド / パス**: `GET /api/v1/ai/messages`
* **処理**: `ai_messages` テーブルから全件を `id ASC`（時系列昇順）で取得して返す。
* **成功レスポンス**: `200 OK`
  ```json
  {
    "data": [
      {
        "id": 1,
        "role": "user",
        "content": "Expressとは何ですか？",
        "created_at": "2026-12-01T04:00:00.000Z"
      },
      {
        "id": 2,
        "role": "model",
        "content": "**Express** は Node.js 向けの軽量な Web アプリケーションフレームワークです。",
        "created_at": "2026-12-01T04:00:02.000Z"
      }
    ]
  }
  ```
  ※ 履歴が 0 件の場合は `{ "data": [] }` を返す。

### 5.3. 質問を送信し AI の回答を取得・保存する
* **メソッド / パス**: `POST /api/v1/ai/messages`
* **リクエストボディ**:
  ```json
  {
    "message": "TypeScriptを使うメリットを3つ教えてください"
  }
  ```
* **バリデーション仕様**:
  1. `message === undefined` または `message === null` → `400 BAD_REQUEST`（`messageは必須です`）
  2. `typeof message !== 'string'` → `400 BAD_REQUEST`（`messageは文字列である必要があります`）
  3. `trimmed = message.trim()` の長さが `0` または `2000` 超 → `422 UNPROCESSABLE_ENTITY`（`messageは1〜2000文字で入力してください`）
* **処理**:
  1. Neon から直近 20 件の会話履歴を取得する。
  2. `aiService.generateReply(history, trimmed)` で Gemini API（`gemini-3.5-flash-lite`）を呼び出す。
  3. 取得した回答が空文字だった場合は異常応答（`502 AI_SERVICE_ERROR`）として扱う。
  4. ユーザー発言（`role: 'user'`）と AI 回答（`role: 'model'`）の 2 件を `ai_messages` に一括保存する。
* **成功レスポンス**: `201 Created`
  ```json
  {
    "data": {
      "userMessage": {
        "id": 3,
        "role": "user",
        "content": "TypeScriptを使うメリットを3つ教えてください",
        "created_at": "2026-12-01T04:05:00.000Z"
      },
      "assistantMessage": {
        "id": 4,
        "role": "model",
        "content": "TypeScript を使う主なメリットは以下の3つです。\n\n1. **静的型チェック**...",
        "created_at": "2026-12-01T04:05:00.000Z"
      }
    }
  }
  ```

### 5.4. 会話履歴をリセット（全件削除）する
* **メソッド / パス**: `DELETE /api/v1/ai/messages`
* **処理**: `ai_messages` テーブルのレコードを全件削除する（`DELETE FROM ai_messages`）。
* **成功レスポンス**: `204 No Content`（レスポンスボディなし）

---

## 6. Gemini API 連携設計（`src/apps/ai/aiService.ts`）

### 6.1. SDK と認証
* **パッケージ**: `@google/genai`
* **環境変数**: `GEMINI_API_KEY`（ローカルは `.env`、本番は Vercel Environment Variables に設定）
* **使用モデル**: `gemini-3.5-flash-lite`（定数として定義し、必要であれば環境変数 `GEMINI_MODEL` で上書き可能な設計にする）
* **初期化**: `aiService.ts` 内で呼び出し時に `process.env.GEMINI_API_KEY` の存在を検証し、未設定の場合はアプリ起動自体は落とさずリクエスト時に明示的な設定エラーを送出する（既存の TODO 機能への影響を防ぐため）。

### 6.2. コンテキスト組み立て仕様
Neon から取得した直近履歴と今回の質問を、`@google/genai` の `contents` 配列形式へ変換して `ai.models.generateContent()` に渡す。

```typescript
// contents の構造イメージ
const contents = [
  ...history.map((msg) => ({
    role: msg.role, // 'user' | 'model'
    parts: [{ text: msg.content }],
  })),
  {
    role: 'user',
    parts: [{ text: userMessage }],
  },
];
```

* **システム指示（`config.systemInstruction`）**: 「親切で簡潔かつ分かりやすい日本語（またはユーザーの言語）で回答し、必要に応じて Markdown 記法を使って見やすく整理するアシスタント」である旨を設定する。
* **タイムアウト制御**: Vercel Serverless Functions の実行時間上限を意識し、API 呼び出しにタイムアウト（例: 25 秒）を設け、超過時はカスタムエラーで `504` を返す。

---

## 7. 画面およびフロントエンド設計

### 7.1. 画面レイアウト構成（`views/ai/index.ejs`）
1. **ヘッダー領域**:
   * ページタイトル（「AI 質問チャット」）
   * ナビゲーションリンク（TODO 画面 `/` または `/todo` へのリンク）
   * 「履歴をリセット」ボタン
2. **エラーメッセージ表示領域**:
   * 通常は非表示。バリデーションエラー・通信エラー発生時に視認性の高いスタイルでメッセージを表示する。
3. **チャット履歴表示領域**:
   * 縦スクロール可能なメッセージリスト。
   * 履歴 0 件時は案内プレースホルダー（「気になることを AI に質問してみましょう」）を表示する。
   * **ユーザー発言バブル**: 右寄せ配置、`textContent` ＋ CSS `white-space: pre-wrap` でプレーンテキスト表示。
   * **AI 回答バブル**: 左寄せ配置、Markdown を HTML 変換＋サニタイズして表示（見出し・箇条書き・コードブロック・テーブル等に読みやすい CSS を適用）。
   * 応答待機中は AI 側位置にローディングインジケーター（「AI が回答を作成中...」）を表示する。
4. **入力フォーム領域**:
   * 複数行入力可能な `<textarea>`（文字数カウンター `0 / 2000` 表示、`Ctrl+Enter` / `Cmd+Enter` または送信ボタンで送信）
   * 送信ボタン（待機中は `disabled` 化）

### 7.2. Markdown レンダリングおよび XSS 対策
既存フロントエンドがビルドツールなしの素の EJS + JS 構成であるため、`views/ai/index.ejs` で以下のライブラリを CDN（バージョン固定）から読み込む。

* **Markdown パーサー**: `marked`（改行を `<br>` に変換する `breaks: true`、GFM 対応の `gfm: true` を有効化）
* **HTML サニタイザー**: `DOMPurify`
* **描画フロー**:
  ```javascript
  const rawHtml = marked.parse(content, { gfm: true, breaks: true });
  const safeHtml = DOMPurify.sanitize(rawHtml);
  bubbleEl.innerHTML = safeHtml;
  ```
* ※ ユーザー発言には `marked` や `innerHTML` を一切使用せず、`textContent` のみで描画する。

### 7.3. `AiApi` クラス設計（`public/ai/AiApi.js`）
既存の `public/todo/TodoApi.js` と同じ役割分担とし、`Fetch API` の通信処理とエラーレスポンスの解析をカプセル化する。

| メソッド | 呼び出し API | 戻り値 / 挙動 |
| :--- | :--- | :--- |
| `fetchMessages()` | `GET /api/v1/ai/messages` | メッセージ配列（`json.data`）を返す |
| `sendMessage(message)` | `POST /api/v1/ai/messages` | `{ userMessage, assistantMessage }`（`json.data`）を返す |
| `clearMessages()` | `DELETE /api/v1/ai/messages` | 成功時（204）は `void` を返す |

* レスポンスが `!res.ok` の場合、JSON ボディの `error.message` を取り出して `Error` としてスローする（JSON 解析不可時は汎用通信エラーメッセージをスロー）。

---

## 8. 例外・エラー処理フロー設計

| 発生レイヤー | 想定エラー | サーバーの対応（HTTP / code） | フロントエンドの挙動 |
| :--- | :--- | :--- | :--- |
| **フロント入力** | 空文字 / 2,000 文字超過 | （リクエスト未送信） | エラー領域にメッセージ表示 |
| **Controller** | `message` 欠落・型違い | `400` / `BAD_REQUEST` | エラー領域に表示、仮表示した発言を取り消し（入力欄へ戻す） |
| **Controller** | 1〜2,000 文字範囲外 | `422` / `UNPROCESSABLE_ENTITY` | 同上 |
| **Service (AI)** | `GEMINI_API_KEY` 未設定 | `500` / `INTERNAL_SERVER_ERROR`（内部詳細はログのみ） | 「AI機能の設定に問題があります。管理者へお問い合わせください」等を表示 |
| **Service (AI)** | Gemini レート制限（429） | `429` / `RATE_LIMITED` | 「リクエストが集中しています。少し時間をおいて再試行してください」を表示 |
| **Service (AI)** | タイムアウト | `504` / `GATEWAY_TIMEOUT` | 「AIの応答がタイムアウトしました。再度お試しください」を表示 |
| **Service (AI)** | Gemini API 通信・応答異常 | `502` / `AI_SERVICE_ERROR` | 「AIからの回答取得に失敗しました。再度お試しください」を表示 |
| **Model (DB)** | Neon 接続失敗・クエリエラー | `503` / `SERVICE_UNAVAILABLE` または `500` | 「履歴の取得・保存に失敗しました」を表示 |
| **ネットワーク** | オフライン・サーバーダウン | （Fetch 例外） | 「通信エラーが発生しました。接続状態を確認してください」を表示 |

### 8.1. 送信失敗時の UI リカバリー
* 質問送信時に画面へ仮表示したユーザー発言要素は、API リクエストが失敗した場合に画面から取り除き、送信しようとしたテキストを入力欄へ復元することで、ユーザーが再入力せずに再送信できるようにする。
* `finally` ブロックで必ずローディング表示を終了し、送信ボタンの `disabled` 状態を解除する。

---

## 9. 既存機能への非影響・実装上の注意事項

1. **`index.ts` の変更は最小限とする**
   * `aiPageRouter` と `aiApiRouter` のインポートおよび以下の 2 行の追加のみとする。
     ```typescript
     app.use('/ai', aiPageRouter);
     app.use('/api/v1/ai', aiApiRouter);
     ```
   * 既存の `/`、`/api/db-check`、`/todo`、`/api/v1/todos` は一切変更しない。
2. **`db.ts` の設定を変更しない**
   * 既存の `pool`（`max: 2`・SSL 設定済み）をそのままインポートして再利用する。
3. **API キーの安全な取り扱い**
   * `GEMINI_API_KEY` はローカルの `.env`（`.gitignore` 対象）および Vercel の環境変数設定画面からのみ注入し、リポジトリやクライアント側 JS・EJS には一切含めない。
4. **事前準備（Neon へのテーブル適用）**
   * 実装テスト前に Neon の SQL Editor 等で `sql/ai/030_create_ai_messages.sql` を実行し、`ai_messages` テーブルを作成しておく。