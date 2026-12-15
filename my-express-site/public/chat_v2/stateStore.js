/**
 * ============================================================================
 * リアルタイムチャット V2 フロントエンド：状態管理ストア
 * 配置先: my-express-site/public/chat_v2/stateStore.js
 *
 * 役割:
 * - sessionStorage によるタブ固有識別子（tabId）の生成・永続化
 *   （同一タブのリロードや再接続では同じ tabId を維持し、別タブでは別の席として扱う）
 * - 入室許可済みセッション情報（roomId, roomName, expiresAt, seatToken）の保存・取得・破棄
 * - ユーザー名の保存・復元（入力利便性向上）
 * - 画面のメモリ状態（入室中ルーム、接続モード、切断／終了状態、描画済みメッセージ ID 等）の一元管理
 *
 * 公開オブジェクト:
 * - window.ChatV2StateStore
 * ============================================================================
 */

(function (global) {
  'use strict';

  // --------------------------------------------------------------------------
  // ストレージキー・定数
  // --------------------------------------------------------------------------
  const STORAGE_KEY_TAB_ID = 'chat_v2_tab_id';
  const STORAGE_KEY_ACTIVE_SESSION = 'chat_v2_active_session';
  const STORAGE_KEY_USERNAME = 'chat_v2_username';

  /** サーバー側 validationService.ts と一致する識別子形式 */
  const TAB_ID_REGEX = /^[a-zA-Z0-9_-]{16,64}$/;
  const UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const SEAT_TOKEN_REGEX = /^[a-zA-Z0-9_-]{32,128}$/;

  const USERNAME_MAX_LENGTH = 30;
  const DEFAULT_MAX_ROOMS = 5;
  const DEFAULT_MAX_SEATS = 5;

  /**
   * sessionStorage からの安全な読み込みヘルパー
   * @param {string} key
   * @returns {string|null}
   */
  function safeStorageGet(key) {
    try {
      if (global.sessionStorage) {
        return global.sessionStorage.getItem(key);
      }
    } catch {
      // プライベートブラウジング等の制限環境では無視する
    }
    return null;
  }

  /**
   * sessionStorage への安全な書き込みヘルパー
   * @param {string} key
   * @param {string} value
   */
  function safeStorageSet(key, value) {
    try {
      if (global.sessionStorage) {
        global.sessionStorage.setItem(key, value);
      }
    } catch {
      // 保存失敗時はメモリ状態のみで継続する
    }
  }

  /**
   * sessionStorage からの安全な削除ヘルパー
   * @param {string} key
   */
  function safeStorageRemove(key) {
    try {
      if (global.sessionStorage) {
        global.sessionStorage.removeItem(key);
      }
    } catch {
      // 無視
    }
  }

  /**
   * 新しい tabId（16〜64文字の英数字・ハイフン・アンダースコア）を生成する
   * @returns {string}
   */
  function generateTabId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return `v2-${global.crypto.randomUUID()}`;
    }

    const rand = () => Math.random().toString(36).slice(2, 10);
    return `v2-${Date.now().toString(36)}-${rand()}-${rand()}`;
  }

  /**
   * リアルタイムチャット V2 のクライアント状態を一元管理するストア
   */
  class ChatV2StateStore {
    constructor() {
      /** @type {string} このタブ固有の識別子 */
      this.tabId = this.getOrCreateTabId();

      /** @type {Array<object>} ロビー表示中の開催中ルーム一覧 */
      this.rooms = [];

      /** @type {number} V2 全体の最大ルーム数 */
      this.maxRooms = DEFAULT_MAX_ROOMS;

      /** @type {number} 1ルームあたりの最大席数 */
      this.maxSeatsPerRoom = DEFAULT_MAX_SEATS;

      /** @type {object|null} パスワード入力モーダルで選択中のルーム情報 */
      this.pendingJoinRoom = null;

      /** @type {object|null} 現在入室中のルーム公開情報 */
      this.activeRoom = null;

      /** @type {string|null} 現在入室中の席トークン */
      this.seatToken = null;

      /** @type {Set<number>} 画面へ描画済みのメッセージ ID（重複描画防止用） */
      this.renderedMessageIds = new Set();

      /** @type {Set<number>} このタブから送信したメッセージ ID（強調表示用） */
      this.ownMessageIds = new Set();

      /** @type {number} 受信・描画済みの最新メッセージ ID（差分ポーリングの afterId 用） */
      this.lastMessageId = 0;

      /** @type {'connecting'|'realtime'|'polling'|'offline'|'closed'} 現在の接続モード */
      this.connectionMode = 'connecting';

      /** @type {boolean} 通信切断中フラグ（true の間は投稿を停止する） */
      this.isDisconnected = false;

      /** @type {boolean} 入室中ルームが終了したかどうか */
      this.isRoomClosed = false;

      /** @type {boolean} メッセージ送信中フラグ（二重送信防止用） */
      this.isSending = false;

      /** @type {boolean} ルーム作成リクエスト中フラグ */
      this.isCreatingRoom = false;

      /** @type {boolean} 入室リクエスト中フラグ */
      this.isJoiningRoom = false;

      /** @type {boolean} 復帰処理中フラグ */
      this.isResuming = false;
    }

    // ------------------------------------------------------------------------
    // tabId / ユーザー名 / 入室セッションの sessionStorage 管理
    // ------------------------------------------------------------------------

    /**
     * 同一タブ固有の tabId を取得する（未生成なら新規生成して sessionStorage へ保存）
     * @returns {string}
     */
    getOrCreateTabId() {
      const existing = safeStorageGet(STORAGE_KEY_TAB_ID);
      if (existing && TAB_ID_REGEX.test(existing)) {
        return existing;
      }

      const generated = generateTabId();
      safeStorageSet(STORAGE_KEY_TAB_ID, generated);
      return generated;
    }

    /**
     * 保存済みの入室セッション情報（roomId, roomName, expiresAt, seatToken）を取得する
     * 形式不正なデータが入っていた場合は破棄して null を返す
     * @returns {{ roomId: string, roomName: string, expiresAt: string, seatToken: string }|null}
     */
    getSavedSession() {
      const raw = safeStorageGet(STORAGE_KEY_ACTIVE_SESSION);
      if (!raw) {
        return null;
      }

      try {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof parsed.roomId === 'string' &&
          UUID_REGEX.test(parsed.roomId) &&
          typeof parsed.seatToken === 'string' &&
          SEAT_TOKEN_REGEX.test(parsed.seatToken)
        ) {
          return {
            roomId: parsed.roomId.toLowerCase(),
            roomName:
              typeof parsed.roomName === 'string' ? parsed.roomName : '',
            expiresAt:
              typeof parsed.expiresAt === 'string' ? parsed.expiresAt : '',
            seatToken: parsed.seatToken,
          };
        }
      } catch {
        // JSON 破損時は破棄する
      }

      safeStorageRemove(STORAGE_KEY_ACTIVE_SESSION);
      return null;
    }

    /**
     * 入室・復帰が許可されたルームと席トークンをメモリ＆sessionStorage へ保存する
     * @param {object} room
     * @param {string} seatToken
     */
    setActiveSession(room, seatToken) {
      this.activeRoom = { ...room };
      this.seatToken = seatToken;
      this.isDisconnected = false;
      this.isRoomClosed = false;
      this.isSending = false;

      safeStorageSet(
        STORAGE_KEY_ACTIVE_SESSION,
        JSON.stringify({
          roomId: room.id,
          roomName: room.name,
          expiresAt: room.expiresAt,
          seatToken,
        })
      );
    }

    /**
     * sessionStorage に保存されている入室情報のみを破棄する
     * （ルーム終了表示を残したまま再入室対象から外す場合などに使用）
     */
    clearSavedSessionOnly() {
      safeStorageRemove(STORAGE_KEY_ACTIVE_SESSION);
    }

    /**
     * 入室中のルーム状態・メッセージ状態・sessionStorage 情報をすべてクリアする
     * （明示退出やロビー復帰時に使用し、別ルーム移動後の混線を防ぐ）
     */
    clearActiveSession() {
      this.activeRoom = null;
      this.seatToken = null;
      this.isDisconnected = false;
      this.isRoomClosed = false;
      this.isSending = false;
      this.connectionMode = 'connecting';
      this.resetMessages();
      safeStorageRemove(STORAGE_KEY_ACTIVE_SESSION);
    }

    /**
     * ユーザー名を sessionStorage から復元する
     * @returns {string}
     */
    getSavedUsername() {
      const saved = safeStorageGet(STORAGE_KEY_USERNAME);
      if (!saved) {
        return '';
      }
      return saved.slice(0, USERNAME_MAX_LENGTH);
    }

    /**
     * ユーザー名を sessionStorage へ保存する
     * @param {string} username
     */
    saveUsername(username) {
      if (typeof username !== 'string') {
        return;
      }
      const trimmed = username.trim().slice(0, USERNAME_MAX_LENGTH);
      if (trimmed.length > 0) {
        safeStorageSet(STORAGE_KEY_USERNAME, trimmed);
      }
    }

    // ------------------------------------------------------------------------
    // ロビー・モーダル状態管理
    // ------------------------------------------------------------------------

    /**
     * 取得した開催中ルーム一覧情報を反映する
     * @param {{ rooms: Array<object>, maxRooms?: number, maxSeatsPerRoom?: number }} data
     */
    setRoomListData(data) {
      this.rooms = Array.isArray(data?.rooms) ? data.rooms : [];
      if (typeof data?.maxRooms === 'number' && data.maxRooms > 0) {
        this.maxRooms = data.maxRooms;
      }
      if (
        typeof data?.maxSeatsPerRoom === 'number' &&
        data.maxSeatsPerRoom > 0
      ) {
        this.maxSeatsPerRoom = data.maxSeatsPerRoom;
      }
    }

    /**
     * ロビー一覧から roomId に一致するルームを検索する
     * @param {string} roomId
     * @returns {object|null}
     */
    findRoomInList(roomId) {
      return this.rooms.find((room) => room.id === roomId) || null;
    }

    /**
     * パスワード入力モーダルで対象にしているルームを設定する
     * @param {object|null} room
     */
    setPendingJoinRoom(room) {
      this.pendingJoinRoom = room ? { ...room } : null;
    }

    // ------------------------------------------------------------------------
    // アクティブルーム・メッセージ状態管理
    // ------------------------------------------------------------------------

    /**
     * 現在入室中のルームがあるか判定する
     * @returns {boolean}
     */
    hasActiveRoom() {
      return Boolean(this.activeRoom && this.activeRoom.id && this.seatToken);
    }

    /**
     * 指定した roomId が現在入室中のルームと一致するか判定する
     * （ルーム移動後に前ルームの遅延イベントを無視するために使用）
     * @param {string} roomId
     * @returns {boolean}
     */
    isCurrentRoom(roomId) {
      return Boolean(
        this.activeRoom &&
          typeof roomId === 'string' &&
          this.activeRoom.id === roomId
      );
    }

    /**
     * 入室中ルームの参加席数・終了予定時刻を更新する
     * @param {{ activeSeats?: number, maxSeats?: number, expiresAt?: string }} patch
     */
    updateActiveRoomMeta(patch) {
      if (!this.activeRoom || !patch) {
        return;
      }
      if (typeof patch.activeSeats === 'number') {
        this.activeRoom.activeSeats = patch.activeSeats;
      }
      if (typeof patch.maxSeats === 'number') {
        this.activeRoom.maxSeats = patch.maxSeats;
      }
      if (typeof patch.expiresAt === 'string' && patch.expiresAt) {
        this.activeRoom.expiresAt = patch.expiresAt;
      }
    }

    /**
     * 描画済みメッセージ ID と lastMessageId を初期化する
     * （入室直後・復帰時の履歴再読み込み・ルーム移動時に使用）
     */
    resetMessages() {
      this.renderedMessageIds.clear();
      this.lastMessageId = 0;
    }

    /**
     * メッセージ ID が未描画であれば登録して true を返す（既描画なら false）
     * @param {number} messageId
     * @returns {boolean}
     */
    markMessageRendered(messageId) {
      const id = Number(messageId);
      if (!Number.isInteger(id) || id <= 0) {
        return false;
      }
      if (this.renderedMessageIds.has(id)) {
        return false;
      }
      this.renderedMessageIds.add(id);
      if (id > this.lastMessageId) {
        this.lastMessageId = id;
      }
      return true;
    }

    /**
     * このタブで送信したメッセージ ID を記録する
     * @param {number} messageId
     */
    markOwnMessage(messageId) {
      const id = Number(messageId);
      if (Number.isInteger(id) && id > 0) {
        this.ownMessageIds.add(id);
      }
    }

    /**
     * 指定 ID が自分の送信メッセージか判定する
     * @param {number} messageId
     * @returns {boolean}
     */
    isOwnMessage(messageId) {
      return this.ownMessageIds.has(Number(messageId));
    }

    /**
     * 投稿フォームで現在メッセージ送信が可能な状態か判定する
     * （未入室・切断中・ルーム終了済み・送信中の場合は false）
     * @returns {boolean}
     */
    canSendMessage() {
      return (
        this.hasActiveRoom() &&
        !this.isDisconnected &&
        !this.isRoomClosed &&
        !this.isSending
      );
    }
  }

  global.ChatV2StateStore = ChatV2StateStore;
})(window);