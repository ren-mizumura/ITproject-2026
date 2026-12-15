# リアルタイムチャット V2 テスト仕様書 (`05_test_spec.md`)

## 1. テスト方針・対象環境

本仕様書は、リアルタイムチャット V2（`/chat/v2/`）が要望書（`01_chat-v2_request.md`）、要件定義書（`02_requirements.md`）、および設計書（`03_design.md`）の条件を満たしているかを再現可能な手順で検証するためのテスト項目を定義する。

### 1.1. 検証環境の区分
テスト結果記録書（`06_test_results.md`）では、以下の 3 環境を明確に区別して記録する。

1. **ローカル単一プロセス環境**: `npm run dev` または `npm run build && npm start`（例: `http://localhost:3000`）＋ Neon 検証用 DB
2. **ローカル複数プロセス環境（マルチインスタンス模擬）**: 同一の Neon 検証用 DB を参照する 2 プロセスを別ポート（例: `PORT=3000` と `PORT=3001`）で同時起動
3. **Vercel 検証用デプロイ環境**: Vercel 上の公開 URL ＋ Neon 検証用 DB（ローカル 2 プロセス試験の結果と混同しないこと）

### 1.2. 事前準備・前提条件
* `sql/chat_v2/060_create_chat_v2_tables.sql` が Neon 検証用 DB に適用済みであること。
* `npm run build` が TypeScript エラーなしで成功すること。
* サーバー環境変数に `DATABASE_URL` が設定されていること（講師用強制終了テストを行う場合は `CHAT_V2_ADMIN_KEY` も設定する。実値はドキュメントやログへ記載しない）。
* テスト開始前に不要なテストルームが残っている場合は、時間満了を待つか、検証用 DB でのクリーンアップまたは管理 API で整理しておく。

---

## 2. 要望・要件・テスト ID トレーサビリティ

| 要望 ID | 対応要件 ID | 対応テスト ID |
| :--- | :--- | :--- |
| `WISH-CHAT-V2-001` | `REQ-CHAT-V2-001`, `REQ-CHAT-V2-002` | `TST-CHAT-V2-001` 〜 `TST-CHAT-V2-004` |
| `WISH-CHAT-V2-002` | `REQ-CHAT-V2-003`, `REQ-CHAT-V2-009` | `TST-CHAT-V2-005` 〜 `TST-CHAT-V2-009` |
| `WISH-CHAT-V2-003` | `REQ-CHAT-V2-004` | `TST-CHAT-V2-010` 〜 `TST-CHAT-V2-014` |
| `WISH-CHAT-V2-004` | `REQ-CHAT-V2-005` | `TST-CHAT-V2-015` 〜 `TST-CHAT-V2-018` |
| `WISH-CHAT-V2-005` | `REQ-CHAT-V2-006` | `TST-CHAT-V2-019` 〜 `TST-CHAT-V2-022` |
| `WISH-CHAT-V2-006` | `REQ-CHAT-V2-007` | `TST-CHAT-V2-023` 〜 `TST-CHAT-V2-026` |
| `WISH-CHAT-V2-007` | `REQ-CHAT-V2-008` | `TST-CHAT-V2-027` 〜 `TST-CHAT-V2-030` |
| `WISH-CHAT-V2-008` | `REQ-CHAT-V2-010` | `TST-CHAT-V2-031` 〜 `TST-CHAT-V2-033` |
| `WISH-CHAT-V2-009` | `REQ-CHAT-V2-011` | `TST-CHAT-V2-034` |
| 非機能（XSS・障害） | 5.1 / 5.2 | `TST-CHAT-V2-035` 〜 `TST-CHAT-V2-036` |

---

## 3. テストケース一覧

### 3.1. ルーム作成・一覧表示・入力バリデーション（`WISH-CHAT-V2-001`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-001` | `REQ-CHAT-V2-001`<br>`REQ-CHAT-V2-002` | ルーム正常作成と別ブラウザ一覧表示<br>（前提：開催中ルーム 0〜4 部屋） | 1. ブラウザ A で `/chat/v2/` を開く。<br>2. ルーム名「1班ミーティング」、パスワード「pass1234」、維持時間「30」を入力して作成。<br>3. ブラウザ B（別プロファイルまたは別ブラウザ）で `/chat/v2/` を開く。 | ・ブラウザ A に作成成功バナーが表示され、一覧にルームが追加される。<br>・終了時刻が作成時刻＋30分になっている。<br>・ブラウザ B の一覧にも同じルームが表示される。<br>・作成者も自動入室せず、一覧からパスワード入力して入室する仕様になっている。 | 画面（ブラウザ A/B）<br>Neon DB（`chat_v2_rooms`） |
| `TST-CHAT-V2-002` | `REQ-CHAT-V2-002` | ルーム名・パスワードの不正入力拒否 | 以下の組み合わせで作成を試行する（フロント検証および直接 API 呼び出しの両方）。<br>1. ルーム名が空欄 / 半角・全角空白のみ / 51 文字<br>2. パスワードが空欄 / 空白のみ（`"    "`） / 3 文字 / 65 文字 | ・すべて作成が拒否され、画面に分かりやすい日本語エラーが表示される。<br>・API 直接送信時も `400` または `422` が返り、DB に行が追加されない。 | 画面<br>Network<br>Neon DB |
| `TST-CHAT-V2-003` | `REQ-CHAT-V2-002` | 維持時間の境界値・不正入力拒否 | 維持時間に以下を指定して作成を試行する（フロント＋直接 API）。<br>・拒否対象：未入力、`0`、`61`、`-5`、`10.5`、`"abc"`<br>・許可対象：`1`（下限）、`60`（上限） | ・拒否対象はすべてエラーとなり作成できない（`400` / `422`）。<br>・`1` 分と `60` 分は正常に作成でき、`expires_at - created_at` がそれぞれ 1 分・60 分になる。 | 画面<br>Network<br>Neon DB |
| `TST-CHAT-V2-004` | `REQ-CHAT-V2-002` | 同名ルーム作成の許可と識別 | 開催中のルームと同じルーム名「共通ルーム」で別パスワード・維持時間を指定してもう 1 部屋作成する。 | ・エラーにならず作成できる。<br>・一覧に 2 部屋とも表示され、それぞれ固有の `room_id`・作成時刻・終了時刻で区別できる。 | 画面<br>Neon DB |

---

### 3.2. 開催中ルーム最大 5 部屋・時間満了・講師強制終了（`WISH-CHAT-V2-002`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-005` | `REQ-CHAT-V2-003` | 参加者 0 名ルームのカウントと 5 部屋上限到達 | 誰にも入室させず（参加者 0 名のまま）ルームを 5 部屋作成し、さらに 6 部屋目の作成を試みる（画面および API）。 | ・参加者 0 名でも各ルームが 1 部屋と数えられ、一覧に `開催中: 5 / 5 部屋` と表示される。<br>・6 部屋目は作成できず、画面に上限到達案内が表示される（API は `409 MAX_ROOMS_REACHED`）。 | 画面<br>Network<br>Neon DB |
| `TST-CHAT-V2-006` | `REQ-CHAT-V2-003` | 4 部屋からの同時作成 2 件の排他制御<br>（前提：開催中ルーム 4 部屋） | 4.1 節のコマンド等を使い、`POST /api/v2/chat/rooms` を 2 件ほぼ同時に並行送信する。 | ・2 件のうち **片方のみ `201 Created`** となり、もう片方は **`409 MAX_ROOMS_REACHED`** となる。<br>・DB の開催中ルーム数が 5 部屋を超えない。 | 実行ログ（HTTP ステータス）<br>Neon DB |
| `TST-CHAT-V2-007` | `REQ-CHAT-V2-003` | 終了時刻到達による一覧除外と作成枠解放<br>（前提：5 部屋中 1 部屋を維持時間 `1` 分で作成） | 1. 維持時間 1 分のルームを作成し、合計 5 部屋にする。<br>2. 1 分経過後に一覧を更新し、新しいルームを 1 部屋作成する。 | ・1 分経過後、対象ルームは一覧から外れ、`開催中: 4 / 5 部屋` になる。<br>・空いた枠で新しいルームを作成できる。 | 画面<br>Neon DB（`closed_at` が更新済み） |
| `TST-CHAT-V2-008` | `REQ-CHAT-V2-009` | 講師による使用済みルーム強制終了（正常系）<br>（前提：環境変数 `CHAT_V2_ADMIN_KEY` を設定済み、対象ルームに 1 名以上入室中） | `x-admin-key` ヘッダーに正しいキーを指定して `POST /api/v2/chat/admin/rooms/:roomId/close` を実行する。 | ・`200 OK` で `{ closed: true, releasedSeats >= 1 }` が返る。<br>・一覧から即座に外れ、残席がすべて解放（`left_at IS NOT NULL`）される。<br>・参加中画面に終了通知が表示され、以降の投稿・受信が停止する。 | 実行ログ<br>画面<br>Neon DB |
| `TST-CHAT-V2-009` | `REQ-CHAT-V2-009` | 講師用強制終了 API の認証保護（異常系） | 1. `CHAT_V2_ADMIN_KEY` 設定時に誤ったキーまたは未指定で呼び出す。<br>2. `CHAT_V2_ADMIN_KEY` 未設定時に呼び出す。 | ・1 は `401 INVALID_ADMIN_KEY` で拒否される。<br>・2 は `403 ADMIN_DISABLED` で拒否され、ルームは終了しない。 | 実行ログ<br>Neon DB |

---

### 3.3. パスワード認証・秘匿・未許可遮断・試行制限（`WISH-CHAT-V2-003`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-010` | `REQ-CHAT-V2-004` | パスワード未入力・不一致の入室拒否 | 開催中ルームを選択し、1) パスワード空欄、2) 誤ったパスワードで入室を申し込む。 | ・どちらも入室できず、モーダル内にエラーメッセージが表示される（不一致時は `401 INVALID_PASSWORD` と残り試行回数）。<br>・チャット画面や履歴は一切表示されない。 | 画面<br>Network |
| `TST-CHAT-V2-011` | `REQ-CHAT-V2-004` | 入室許可前の履歴閲覧・投稿・Socket 購読遮断 | 入室していない `tabId` や不正な `seatToken` を用いて、以下を直接実行する。<br>1. `GET /api/v2/chat/rooms/:roomId/messages`<br>2. `POST /api/v2/chat/rooms/:roomId/messages`<br>3. Socket.IO `v2:join` | ・すべて拒否される（ヘッダー欠落は `401 UNAUTHORIZED`、無効トークンは `403 SEAT_INVALID`、Socket は `ok: false`）。<br>・履歴データ取得・新着受信・DB への投稿保存が一切行われない。 | 実行ログ<br>Network<br>Neon DB |
| `TST-CHAT-V2-012` | `REQ-CHAT-V2-004` | パスワードの秘匿性とハッシュ保存確認 | ルーム作成および入室成功・失敗を実行した後、以下を点検する。<br>1. `GET /api/v2/chat/rooms` の JSON レスポンス<br>2. ブラウザのアドレスバー・Network の URL<br>3. サーバーコンソールログ<br>4. Neon DB の `chat_v2_rooms.password_hash` | ・一覧 JSON、URL、サーバーログのいずれにも平文パスワードおよびハッシュが出力されていない。<br>・DB の `password_hash` は `scrypt$<saltHex>$<keyHex>` 形式で保存されており、平文ではない。 | Network<br>サーバーログ<br>Neon DB |
| `TST-CHAT-V2-013` | `REQ-CHAT-V2-004` | パスワード 5 回連続失敗による 60 秒ロック | 同一タブから同一ルームに対し、誤ったパスワードで 5 回連続入室を試行し、直後に正しいパスワードで 6 回目を試行する。 | ・5 回目で `429 TOO_MANY_ATTEMPTS`（60 秒ロック）となる。<br>・ロック期間中は正しいパスワードを入力しても入室が拒否され、残り秒数が案内される。<br>・DB の `chat_v2_auth_attempts` に `failed_count = 5` と `locked_until` が記録されている。 | 画面<br>Network<br>Neon DB |
| `TST-CHAT-V2-014` | `REQ-CHAT-V2-004` | ロック解除後の正常入室と失敗回数リセット | `TST-CHAT-V2-013` から 60 秒以上経過した後、正しいパスワードで入室する。 | ・正常に入室できる（`200 OK`）。<br>・DB の `chat_v2_auth_attempts` の該当レコードが削除（リセット）される。 | 画面<br>Neon DB |

---

### 3.4. 各ルーム最大 5 名・同時入室排他・明示退出（`WISH-CHAT-V2-004`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-015` | `REQ-CHAT-V2-005` | 1 タブ 1 席の 5 名入室と 6 タブ目の満席拒否 | 1 つのルームに対して、独立した 5 タブ（タブ 1〜5）で順番に入室し、さらに 6 つ目のタブ（タブ 6）で正しいパスワードを入力して入室を試みる。 | ・タブ 1〜5 はすべて入室でき、参加席数が `5 / 5 名` になる。<br>・タブ 6 は入室が拒否され（`409 ROOM_FULL`）、満席案内が表示される。履歴閲覧・投稿はできない。 | 画面（全 6 タブ）<br>Network<br>Neon DB（`chat_v2_seats`） |
| `TST-CHAT-V2-016` | `REQ-CHAT-V2-005` | 4 席からの同時入室 2 タブの排他制御<br>（前提：対象ルームに 4 席入室済み） | 4.2 節のコマンド等を使い、異なる 2 つの `tabId` で `POST /api/v2/chat/rooms/:roomId/join` をほぼ同時に並行送信する。 | ・2 件のうち **片方のみ `200 OK`** となり、もう片方は **`409 ROOM_FULL`** となる。<br>・DB の有効席数（`left_at IS NULL`）が 5 を超えない。 | 実行ログ<br>Neon DB |
| `TST-CHAT-V2-017` | `REQ-CHAT-V2-005` | 明示的退出による席解放と他タブの再利用 | 満席（5/5）の状態で、タブ 1 が「退出して一覧へ戻る」ボタンをクリックする。その後、タブ 6 が再度パスワードを入力して入室する。 | ・タブ 1 の席が解放（`left_at` 記録）され、参加席数が `4 / 5 名` になる。<br>・タブ 6 が正常に入室でき、再び `5 / 5 名` になる。 | 画面<br>Neon DB |
| `TST-CHAT-V2-018` | `REQ-CHAT-V2-005` | ルーム終了時の残席全解放 | 維持時間 1 分のルームに 2 タブで入室したまま退出せず 1 分経過させる。 | ・終了時刻到達後、一覧更新または対象ルームへのアクセス時に残っていた 2 席すべての `left_at` が更新され、有効席数が 0 になる。 | Neon DB（`chat_v2_seats`） |

---

### 3.5. ルーム別送受信・最新 20 件昇順・ルーム移動分離（`WISH-CHAT-V2-005`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-019` | `REQ-CHAT-V2-006` | 同一ルーム内の双方向送受信と重複排除 | ルーム A にタブ 1・タブ 2 で入室し、相互にメッセージを投稿する。 | ・投稿したメッセージが DB に 1 行保存され、タブ 1・タブ 2 の双方に **1 件ずつ**（二重表示なし）表示される。 | 画面（タブ 1/2）<br>Neon DB（`chat_v2_messages`） |
| `TST-CHAT-V2-020` | `REQ-CHAT-V2-006` | 別ルームへのメッセージ非配信 | ルーム A にタブ 1、ルーム B にタブ 2 で入室し、タブ 1 からルーム A へメッセージを投稿する。 | ・タブ 1 には表示されるが、ルーム B のタブ 2 には一切届かない・表示されない。 | 画面（タブ 1/2）<br>Network |
| `TST-CHAT-V2-021` | `REQ-CHAT-V2-006` | 21 件以上ある履歴から最新 20 件を古い順に表示 | ルーム A に 25 件のメッセージを連番（`msg-01` 〜 `msg-25`）で投稿した後、別のタブ 3 でルーム A に入室する。 | ・タブ 3 に `msg-06` 〜 `msg-25` の **最新 20 件が古い順（上が `msg-06`、下が `msg-25`）** で表示される。<br>・直後に `msg-26` を投稿すると最下部へ 1 件追加される。 | 画面（タブ 3） |
| `TST-CHAT-V2-022` | `REQ-CHAT-V2-006` | ルーム移動後の履歴・新着分離と 1 タブ 1 ルーム制御 | 1. タブ 1 がルーム A に入室し、会話する。<br>2. タブ 1 が退出して一覧へ戻り、ルーム B のパスワードを入力して入室する。<br>3. 別タブからルーム A とルーム B の両方にメッセージを投稿する。 | ・タブ 1 にはルーム B の履歴と新着のみが表示され、ルーム A の履歴や新着は混入しない。<br>・タブ 1 のルーム A の席は解放されている。 | 画面<br>Neon DB |

---

### 3.6. 通信切断時の席保持・同一タブ復帰・終了後遮断（`WISH-CHAT-V2-006`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-023` | `REQ-CHAT-V2-007` | 通信切断中の投稿停止と席保持 | ルーム A にタブ 1・タブ 2 で入室（`2 / 5 名`）。DevTools の Network タブでタブ 1 を **Offline** に切り替え、数秒〜1 分待つ。 | ・タブ 1 に通信切断中バナーが表示され、投稿フォーム・送信ボタンが無効化されて投稿できない。<br>・タブ 2 および DB 上では参加席数が `2 / 5 名` のまま保持されている（V1 のように 45 秒で消えない）。 | 画面（タブ 1/2）<br>Neon DB |
| `TST-CHAT-V2-024` | `REQ-CHAT-V2-007` | オンライン復帰時の席再利用と履歴再読込 | `TST-CHAT-V2-023` の切断中に、タブ 2 から新着メッセージ 2 件を投稿する。その後、タブ 1 を **Online** に戻す。 | ・タブ 1 がパスワード再入力なしで同じ席を再利用して復帰する（席数は `2 / 5 名` のまま二重カウントされない）。<br>・切断中に投稿された 2 件を含む最新 20 件の履歴が読み直され、投稿フォームが再び有効になる。 | 画面（タブ 1/2）<br>Network（`/resume`）<br>Neon DB |
| `TST-CHAT-V2-025` | `REQ-CHAT-V2-007` | ページリロードおよびタブ閉じ時の挙動確認 | 1. ルーム A に入室中のタブ 1 を F5 リロードする。<br>2. 別のタブ 2 を退出ボタンを押さずにそのまま閉じる。 | ・1（リロード）：`sessionStorage` の入室情報で自動復帰し、同じ席を再利用（席数増えない）して履歴 20 件を再表示する。<br>・2（タブ閉じ）：DB 上の席はルーム終了時刻まで保持され、終了時に一括解放される。 | 画面<br>Neon DB |
| `TST-CHAT-V2-026` | `REQ-CHAT-V2-007` | ルーム終了後の再入室・閲覧・投稿・受信の完全遮断 | 維持時間 1 分のルームに入室し、1 分経過して終了時刻を過ぎた後、1) 画面での投稿試行、2) リロードでの復帰試行、3) 直接 API での履歴取得・投稿を試みる。 | ・画面にルーム終了バナーが表示され、投稿フォームが無効化される。<br>・リロード時は自動復帰せず終了案内付きでロビー画面へ戻る。<br>・API の復帰・履歴・投稿はすべて `410 ROOM_CLOSED` で拒否される。 | 画面<br>Network<br>実行ログ |

---

### 3.7. 複数インスタンス・Vercel 検証環境（`WISH-CHAT-V2-007`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-027` | `REQ-CHAT-V2-008` | 【ローカル 2 プロセス】インスタンス横断の 5 部屋・5 席上限 | 同一 Neon DB を指す 2 プロセス（`3000` と `3001`）を起動。<br>1. `3000` で 4 部屋作成後、`3000` と `3001` へ同時作成 2 件を送信。<br>2. 1 部屋に `3000` から 4 席入室後、`3000` と `3001` へ同時入室 2 件を送信。 | ・いずれも片方のみ成功し、インスタンスをまたいでも 5 部屋・各 5 席を超えない。 | 実行ログ<br>Neon DB |
| `TST-CHAT-V2-028` | `REQ-CHAT-V2-008` | 【ローカル 2 プロセス】別インスタンス間の新着同期と席再利用 | 1. タブ 1（`3000`）とタブ 2（`3001`）で同じルームへ入室し、相互投稿する（ポーリングフォールバックまたは Redis Adapter 経由）。<br>2. タブ 1 の `tabId`・`seatToken` で `3001` の `/resume` を呼び出す。 | ・別インスタンスへ接続していても同じルームの新着が届く。<br>・別インスタンスへの再接続（`/resume`）でも同じ席を再利用でき、席数が二重にならない。 | 画面<br>Network<br>Neon DB |
| `TST-CHAT-V2-029` | `REQ-CHAT-V2-008` | 【Vercel 検証デプロイ】接続・送受信・自動同期・再入室確認 | Vercel の公開 URL（`https://<project>.vercel.app/chat/v2/`）へ複数端末または複数ブラウザからアクセスし、作成・入室・双方向送受信・リロード再入室（席再利用）を実施する。 | ・公開 URL で `/chat/v2/` が正常表示され、エラーなく作成・入室・双方向送受信ができる（WebSocket または自動同期モードで動作）。<br>・リロード再入室時に同じ席が再利用され、最新履歴が復元される。 | Vercel 公開 URL 画面<br>DevTools Network<br>Vercel Runtime Logs |
| `TST-CHAT-V2-030` | `REQ-CHAT-V2-008` | 【Vercel 検証デプロイ】ルーム終了後の席と作成枠の解放 | Vercel 公開 URL で維持時間 1 分のルームを作成・入室し、1 分経過後に一覧更新および新規作成を行う。 | ・終了時刻経過後に一覧から外れ、席と部屋の作成枠が再利用できる。 | Vercel 公開 URL 画面<br>Neon DB |

---

### 3.8. 既存機能の回帰確認（`WISH-CHAT-V2-008`）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-031` | `REQ-CHAT-V2-010` | 既存 V1 全体チャット（`/chat`）の動作と部屋数非干渉 | 1. V2 で 5 部屋開催中の状態で `/chat` を開き、2 タブで送受信・履歴表示を確認する。<br>2. V1 にメッセージがある状態で V2 の開催中部屋数を確認する。 | ・`/chat` の会話・履歴・5 名定員が従来どおり動作する。<br>・V1 全体チャットは V2 の 5 部屋カウントに含まれない。 | 画面（`/chat`, `/chat/v2/`）<br>Neon DB |
| `TST-CHAT-V2-032` | `REQ-CHAT-V2-010` | 既存 TOP・TODO・AI 質問・DB 確認の回帰確認 | `/`、`/todo`、`/ai`、`/ai/v2`、`/api/db-check` へアクセスし基本操作を確認する。 | ・すべてエラーなく表示・動作し、既存データや挙動に影響がない。 | 画面<br>Network |
| `TST-CHAT-V2-033` | `REQ-CHAT-V2-010` | 未定義パス（404）および不正 JSON のエラー応答 | 存在しないパス（例: `/not-found-test`）へのアクセス、および `/api/v2/chat/rooms` へ壊れた JSON を送信する。 | ・未定義パスは既存どおり 404 応答となる。<br>・不正 JSON はグローバルエラーハンドラーにより `400 BAD_REQUEST` が返り、サーバーはクラッシュしない。 | Network<br>サーバーログ |

---

### 3.9. 責務分割・非機能要件（`WISH-CHAT-V2-009`・XSS・障害耐性）

| テスト ID | 対応要件 | テスト項目・前提 | 操作手順 | 期待結果 | 確認場所 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `TST-CHAT-V2-034` | `REQ-CHAT-V2-011` | 責務分割と処理追跡の確認（設計書・実装照合） | `docs/chat_v2/03_design.md` と `src/apps/chat_v2/`・`public/chat_v2/` の実ファイルを突き合わせ、作成・入室・投稿・退出の呼び出し経路をたどる。 | ・Service（5 ファイル）、Model（3 ファイル）、ブラウザ側 JS（5 ファイル）の分割理由・責務・参照関係が設計書と実装で一致している。 | `docs/chat_v2/03_design.md`<br>ソースコード |
| `TST-CHAT-V2-035` | 非機能 5.1 | XSS 対策（ルーム名・ユーザー名・コメント） | ルーム名、ユーザー名、コメントに `<script>alert('xss')</script>` や `<img src=x onerror=alert(1)>` を入力して作成・投稿する。 | ・スクリプトが実行されず、入力した文字列がそのままテキストとして画面に表示される。 | 画面<br>DevTools Console |
| `TST-CHAT-V2-036` | 非機能 5.2 | 入力不正・DB 接続障害時の非クラッシュ確認 | 1. ユーザー名・コメントの空文字・空白のみ・上限超過（31 文字 / 501 文字）を送信する。<br>2. 不正な UUID（`/api/v2/chat/rooms/invalid-id/join`）を送信する。 | ・それぞれ `400` / `422` の構造化 JSON エラーが返り、画面に日本語エラーが表示され、サーバープロセスがクラッシュしない。 | 画面<br>Network<br>サーバーログ |

---

## 4. テスト実行用の補助コマンド例

排他制御や直接 API 検証を行う際は、プロジェクトの検証環境に対して以下のコマンド例（PowerShell / Node.js ワンライナー等）を利用できる。

### 4.1. 同時作成 2 件の排他テスト（`TST-CHAT-V2-006`）
開催中ルームが 4 部屋の状態で実行する。

```bash
node -e '
const base = "http://localhost:3000/api/v2/chat/rooms";
const send = (i) => fetch(base, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: `同時作成テスト-${i}`, password: "pass1234", durationMinutes: 5 })
}).then(async (r) => ({ i, status: r.status, body: await r.json() }));

Promise.all([send(1), send(2)]).then(console.log);
'
```
* **期待結果**: 片方が `status: 201`、もう片方が `status: 409`（`MAX_ROOMS_REACHED`）。

### 4.2. 同時入室 2 件の排他テスト（`TST-CHAT-V2-016`）
対象ルームが 4 席埋まっている状態で、`<ROOM_ID>` を置き換えて実行する。

```bash
node -e '
const roomId = "<ROOM_ID>";
const base = `http://localhost:3000/api/v2/chat/rooms/${roomId}/join`;
const send = (i) => fetch(base, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ tabId: `test-concurrent-tab-000${i}`, password: "pass1234" })
}).then(async (r) => ({ i, status: r.status, code: (await r.json())?.error?.code ?? "OK" }));

Promise.all([send(1), send(2)]).then(console.log);
'
```
* **期待結果**: 片方が `status: 200`（`OK`）、もう片方が `status: 409`（`ROOM_FULL`）。

### 4.3. 講師用強制終了 API の実行例（`TST-CHAT-V2-008`）
```bash
curl -X POST "http://localhost:3000/api/v2/chat/admin/rooms/<ROOM_ID>/close" \
  -H "x-admin-key: <CHAT_V2_ADMIN_KEY>"
```

### 4.4. Neon DB 確認用 SQL（読み取り専用）
```sql
-- 開催中ルームと password_hash の形式確認（平文でないこと）
SELECT id, name, LEFT(password_hash, 12) AS hash_prefix, duration_minutes, created_at, expires_at, closed_at
FROM chat_v2_rooms
ORDER BY created_at DESC
LIMIT 10;

-- ルーム別の有効席数確認
SELECT room_id, COUNT(*) FILTER (WHERE left_at IS NULL) AS active_seats, COUNT(*) AS total_seats
FROM chat_v2_seats
GROUP BY room_id;

-- パスワード試行制限の確認
SELECT room_id, client_key, failed_count, locked_until, updated_at
FROM chat_v2_auth_attempts
ORDER BY updated_at DESC;
```