# AI対話アプリ V2 実装計画・手順書 (`04_implementation_plan.md`)

## 1. 目的・前提条件

本書は、`02_requirements.md`（要件定義書）および `03_design.md`（設計書）に基づき、既存の Express / TypeScript プロジェクト（`my-express-site/`）へ AI 対話アプリ V2 を安全かつ確実に組み込むための実装手順・確認観点・切り戻し方針を定義する。

### 1.1. 事前確認事項

* **パッケージ追加の不要**: 既存 `package.json` に `@google/genai`、`express`、`ejs`、`pg`、`dotenv`、`tsx`、`typescript` が導入済みのため、新規 npm パッケージのインストールは不要。
* **環境変数**: `.env`（ローカル）および Vercel 環境変数（本番）に以下が設定されていること。
  * `DATABASE_URL`（Neon PostgreSQL 接続文字列）
  * `GEMINI_API_KEY`（Gemini API キー）
  * `GEMINI_MODEL`（任意。未設定時は `gemini-3.5-flash-lite` を使用）
* **既存機能への非影響原則**:
  * TODO アプリ（`/`、`/todo`、`/api/v1/todos`、`src/apps/todo/`、`views/todo/`、`public/todo/`）には一切手を入れない。
  * AI 質問機能 V1（`/ai`、`/api/v1/ai`、`src/apps/ai/` 直下、`views/ai/index.ejs`、`public/ai/`、`ai_messages` テーブル）には一切手を入れない。
  * `db.ts` および `tsconfig.json` は変更しない。

---

## 2. 変更・新規作成ファイル一覧

実装対象は **新規作成 8 ファイル** と **最小限の追記 1 ファイル（`index.ts`）** の計 9 ファイルとする。

| 実装順 | 区分 | ファイルパス | 変更種別 | 概要 |
| :---: | :--- | :--- | :---: | :--- |
| 1 | DB (DDL) | `sql/ai/040_create_ai_v2_tables.sql` | 新規 | `ai_v2_conversations` / `ai_v2_messages` テーブル・インデックス作成 SQL |
| 2 | Model | `src/apps/ai/v2/aiV2Model.ts` | 新規 | Neon DB アクセス（会話 CRUD、会話単位の履歴取得、CTE による原子的ペア保存＋`updated_at` 更新） |
| 3 | Service | `src/apps/ai/v2/aiV2Service.ts` | 新規 | `@google/genai` 呼び出し、25 秒タイムアウト制御、カスタムエラー正規化 |
| 4 | Controller | `src/apps/ai/v2/aiV2Controller.ts` | 新規 | 入力・パスパラメータ検証、Model/Service 制御、統一エラーレスポンス返却 |
| 5 | Router | `src/apps/ai/v2/aiV2Router.ts` | 新規 | `aiV2PageRouter`（`/ai/v2`）および `aiV2ApiRouter`（`/api/v2/ai`）定義 |
| 6 | Entry | `index.ts` | **変更** | `aiV2PageRouter`・`aiV2ApiRouter` のインポートおよびマウント 2 行のみ追記 |
| 7 | View | `views/ai/v2/index.ejs` | 新規 | 2 ペイン構成画面（サイドバー・新規作成フォーム・チャット領域・削除確認モーダル） |
| 8 | Front API | `public/ai/v2/AiV2Api.js` | 新規 | `/api/v2/ai` 向け Fetch ラッパーおよび `AiV2ApiError` 定義 |
| 9 | Front UI | `public/ai/v2/main.js` | 新規 | 状態管理、会話選択・作成・削除制御、Markdown 安全描画、モバイルドロワー制御 |

---

## 3. ステップ別実装手順

依存関係の少ない下位レイヤー（DB → バックエンド → ルーティング統合 → フロントエンド）の順に配置・検証を行う。

### Step 1: データベース準備（Neon PostgreSQL）

1. `my-express-site/sql/ai/040_create_ai_v2_tables.sql` を配置する。
2. Neon Console の **SQL Editor** を開き、`040_create_ai_v2_tables.sql` の内容を実行する。
3. 以下の確認クエリで、V2 テーブル 2 つおよびインデックス 2 つが作成され、既存テーブル（`todo_tasks`、`ai_messages`）に影響がないことを確認する。

```sql
-- テーブル作成確認
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN ('todo_tasks', 'ai_messages', 'ai_v2_conversations', 'ai_v2_messages')
ORDER BY table_name;

-- インデックス作成確認
SELECT indexname, tablename
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN ('ai_v2_conversations', 'ai_v2_messages')
ORDER BY tablename, indexname;
```

### Step 2: バックエンド実装（`src/apps/ai/v2/`）

1. ディレクトリ `my-express-site/src/apps/ai/v2/` を作成する。
2. 以下の順でファイルを配置する。
   1. `src/apps/ai/v2/aiV2Model.ts`
   2. `src/apps/ai/v2/aiV2Service.ts`
   3. `src/apps/ai/v2/aiV2Controller.ts`
   4. `src/apps/ai/v2/aiV2Router.ts`
3. **実装時の重要チェックポイント**:
   * **ESM 拡張子**: TypeScript 内の相対インポートはすべて `.js` 拡張子を付与していること（例: `import { pool } from '../../../../db.js';`、`import * as aiV2Model from './aiV2Model.js';`）。
   * **相対パスの階層**: `src/apps/ai/v2/` からルート直下の `db.ts` への相対パスが `../../../../db.js`（4 階層上）であること。
   * **V1 との独立性**: V1 の `src/apps/ai/aiModel.ts` や `aiService.ts` をインポート・変更していないこと。

### Step 3: エントリポイント統合（`index.ts`）

1. プロジェクト直下の `index.ts` に以下のインポートとマウントのみを追記する。
   * インポート: `import { aiV2PageRouter, aiV2ApiRouter } from './src/apps/ai/v2/aiV2Router.js';`
   * ルーターマウント:
     * `app.use('/ai/v2', aiV2PageRouter);`
     * `app.use('/api/v2/ai', aiV2ApiRouter);`
2. 既存のルート定義（`/`、`/api/db-check`、`/todo`、`/api/v1/todos`、`/ai`、`/api/v1/ai`）および静的ファイル・EJS 設定に差分が出ていないことを確認する。

> **ビルド対象について**: `tsconfig.json` の `"include": ["index.ts"]` により、`index.ts` から辿れるすべてのモジュール（`aiV2Router.ts` → `aiV2Controller.ts` → `aiV2Model.ts` / `aiV2Service.ts`）が自動的に TypeScript のコンパイルおよび型チェック対象となる。

### Step 4: ビュー・フロントエンド実装

1. 以下のディレクトリを作成する。
   * `my-express-site/views/ai/v2/`
   * `my-express-site/public/ai/v2/`
2. 以下の順でファイルを配置する。
   1. `views/ai/v2/index.ejs`
   2. `public/ai/v2/AiV2Api.js`
   3. `public/ai/v2/main.js`
3. **実装時の重要チェックポイント**:
   * `views/ai/v2/index.ejs` 内のスクリプト読み込みパスが `/ai/v2/main.js` かつ `type="module"` であること。
   * CDN ライブラリ（`marked@12.0.2` / `DOMPurify@3.2.4`）が `main.js` より前に読み込まれていること。
   * HTML 上の各要素 ID と `public/ai/v2/main.js` の `getElements()` で参照する ID が完全一致していること。

### Step 5: ビルド・起動確認

プロジェクト直下（`my-express-site/`）で以下を順に実行し、エラーがないことを確認する。

1. **TypeScript 型チェック・ビルド確認**:
   ```bash
   npm run build
   ```
   * エラー 0 件で完了し、`dist/src/apps/ai/v2/` 配下にコンパイル済み `.js` ファイルが生成されることを確認する。
2. **開発サーバー起動確認**:
   ```bash
   npm run dev
   ```
   * コンソールに `Server started: http://localhost:3000` が表示されることを確認する。
3. **DB 接続疎通確認**:
   * ブラウザまたは curl で `http://localhost:3000/api/db-check` にアクセスし、`{"status":"ok","database":"connected"}` が返ることを確認する。

---

## 4. 動作確認・結合テスト観点（`05_test_results.md` 向け）

サーバー起動後、以下の項目を順に確認し、結果を `docs/ai/v2/05_test_results.md` へ記録する。

### 4.1. 機能要件（正常系・要望対応）

| No. | 対応要望 | 確認項目 | 期待結果 |
| :---: | :---: | :--- | :--- |
| T-01 | WISH-V2-02 | 初回アクセス（`GET /ai/v2`） | 2 ペイン画面が表示され、会話一覧が取得される。チャット領域は「未選択案内」が表示され、質問入力欄・送信ボタンは無効である。 |
| T-02 | WISH-V2-01 / 04 | 手動タイトルでの新規会話作成 | 任意のタイトル（例: `TypeScript相談`）を入力して作成すると、一覧の先頭に追加され、自動的に選択状態となり入力欄が有効化される。 |
| T-03 | WISH-V2-01 | 質問送信と Markdown 描画 | 選択中の会話で質問を送信すると、仮表示＋ローディング後に AI 回答が Markdown 整形されて表示され、会話の更新日時が最新化される。 |
| T-04 | WISH-V2-01 | 複数会話の作成と文脈分離 | 2 つ目の会話（例: `SQL設計メモ`）を作成して別話題で質問し、1 つ目の会話と切り替えても互いの履歴・文脈が混ざらない。 |
| T-05 | WISH-V2-02 | 再読み込み後の再開 | ブラウザをリロード（F5）すると、**未選択状態**で保存済み会話一覧が表示される。一覧から会話を選ぶと過去のやり取りが復元され、文脈を引き継いで続行できる。 |
| T-06 | WISH-V2-03 | 削除確認モーダルのキャンセル | 会話の「削除」ボタンを押すと対象タイトル入りの確認モーダルが開く。「キャンセル」または Escape / 背景クリックで削除せず閉じられる。 |
| T-07 | WISH-V2-03 | 選択中会話の削除 | 選択中の会話をモーダルから削除実行すると、一覧から消え、チャット領域が「未選択状態」に戻り入力欄が無効化される。DB 上の紐づくメッセージも連動削除される。 |
| T-08 | WISH-V2-03 | 非選択会話の削除 | 会話 A を開いた状態で会話 B を削除すると、会話 B のみ一覧から消え、会話 A の表示・入力状態は維持される。 |

### 4.2. バリデーション・異常系・セキュリティ

| No. | 確認項目 | 確認手順 | 期待結果 |
| :---: | :--- | :--- | :--- |
| E-01 | タイトル入力バリデーション | 空白のみ / 101 文字以上のタイトルで作成を試行 | エラーバナーに案内が表示され、作成されない（API 直接送信時は 422）。 |
| E-02 | 質問入力バリデーション | 空白のみ / 2,001 文字以上の質問を送信 | エラーバナーに案内が表示され、送信されない（API 直接送信時は 422）。 |
| E-03 | 不正 ID / 不在 ID への API アクセス | `GET /api/v2/ai/conversations/abc/messages` および存在しない ID（例: `999999`）へアクセス | 不正 ID は `400 BAD_REQUEST`、不在 ID は `404 NOT_FOUND` が統一 JSON 形式で返却される。 |
| E-04 | 404 時のフロント自動同期 | 別タブで会話を削除した直後に、元タブでその会話を選択または送信 | 「すでに削除されています」旨のエラーが表示され、会話一覧が自動再同期されて未選択状態に戻る。 |
| E-05 | 二重送信・操作競合防止 | AI 応答待機中に送信ボタン連打・別会話クリック・新規作成を試行 | 応答完了まで入力欄・送信ボタン・一覧切替・削除ボタンがすべて無効化されている。 |
| E-06 | XSS 対策確認 | `<script>alert(1)</script>` 等を会話タイトル・質問本文に入力 | スクリプトが実行されず、文字列として安全に表示される。 |
| E-07 | レスポンシブ表示確認 | ブラウザ幅を 768px 以下に縮小 | サイドバーがドロワー化し、ヘッダーの「会話一覧」ボタンで開閉でき、会話選択後に自動で閉じる。 |

### 4.3. 既存機能リグレッション確認

| No. | 確認対象 | 確認内容 | 期待結果 |
| :---: | :--- | :--- | :--- |
| R-01 | TODO 画面・API | `GET /`、`GET /todo`、TODO の追加・完了・削除 | V2 導入前と変わらず正常に動作する。 |
| R-02 | AI 質問機能 V1 | `GET /ai` での履歴表示・質問送信・履歴リセット | V2 の会話データと混ざらず、従来通り `ai_messages` を用いて正常動作する。 |
| R-03 | ナビゲーション | V2 画面ヘッダーの「TODO」「AI V1」リンク押下 | それぞれ `/` および `/ai` へ正しく遷移する。 |

---

## 5. 本番デプロイ・ロールバック手順

### 5.1. 本番（Vercel + Neon）反映手順

1. **DDL の先行適用**: コードデプロイより先に、本番用 Neon データベースで `sql/ai/040_create_ai_v2_tables.sql` を実行する（`IF NOT EXISTS` により安全に適用可能）。
2. **環境変数の確認**: Vercel プロジェクト設定に `DATABASE_URL` および `GEMINI_API_KEY` が設定されていることを確認する。
3. **ビルド・デプロイ**: `npm run build` の成功を確認したうえで、リポジトリへプッシュ／Vercel へデプロイする。
4. **本番スモークテスト**: 本番 URL の `/ai/v2`、`/ai`、`/`、`/api/db-check` にアクセスし正常動作を確認する。

### 5.2. ロールバック（切り戻し）手順

万が一 V2 に致命的な不具合が発生した場合でも、V1 や TODO 機能へ影響を与えずに即時切り戻しが可能である。

1. `index.ts` から `aiV2PageRouter`・`aiV2ApiRouter` のインポートおよびマウント 2 行を削除して再デプロイする（これだけで V2 ルートが無効化され、既存機能は完全に元の状態へ戻る）。
2. 必要に応じて追加したファイル群（`src/apps/ai/v2/`、`views/ai/v2/`、`public/ai/v2/`）をリバートする。
3. DB テーブル（`ai_v2_conversations` / `ai_v2_messages`）は既存テーブルと独立しているため、即時削除は必須ではない（完全撤去する場合のみ、バックアップ確認後に `DROP TABLE IF EXISTS ai_v2_messages, ai_v2_conversations;` を実行する）。