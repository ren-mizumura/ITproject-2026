/**
 * ============================================================================
 * リアルタイムチャット V2 フロントエンド：画面描画・DOM 操作層
 * 配置先: my-express-site/public/chat_v2/uiRenderer.js
 *
 * 役割:
 * - views/chat_v2/index.ejs 上のすべての DOM 要素参照と描画を一元管理する
 * - XSS 対策として innerHTML を一切使用せず、document.createElement と textContent のみで描画する
 * - ビュー切替（ローディング／ロビー／チャットルーム）およびパスワード入力モーダル制御
 * - 開催中ルーム一覧・メッセージ履歴（最新20件昇順・ID 重複排除）・残り時間表示の描画
 * - 切断中・ルーム終了済み・送信中の投稿フォーム無効化とバナー表示制御
 *
 * 公開オブジェクト:
 * - window.ChatV2UiRenderer
 * ============================================================================
 */

(function (global) {
  'use strict';

  // --------------------------------------------------------------------------
  // 日時・残り時間フォーマット用ヘルパー
  // --------------------------------------------------------------------------

  /**
   * 2桁ゼロ埋めヘルパー
   * @param {number} num
   * @returns {string}
   */
  function pad2(num) {
    return String(num).padStart(2, '0');
  }

  /**
   * ISO 日時文字列をローカル時刻（HH:MM）へ変換する
   * @param {string} isoString
   * @returns {string}
   */
  function formatTimeHM(isoString) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) {
      return '--:--';
    }
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }

  /**
   * ISO 日時文字列をローカル日時（MM/DD HH:MM:SS）へ変換する
   * @param {string} isoString
   * @returns {string}
   */
  function formatMessageTimestamp(isoString) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    const month = pad2(date.getMonth() + 1);
    const day = pad2(date.getDate());
    const hours = pad2(date.getHours());
    const minutes = pad2(date.getMinutes());
    const seconds = pad2(date.getSeconds());
    return `${month}/${day} ${hours}:${minutes}:${seconds}`;
  }

  /**
   * 終了予定 ISO 時刻から現在までの残り時間表示文字列を返す
   * @param {string} expiresAtIso
   * @returns {{ text: string, remainingMs: number }}
   */
  function computeRemainingInfo(expiresAtIso) {
    const expiresMs = new Date(expiresAtIso).getTime();
    if (Number.isNaN(expiresMs)) {
      return { text: '--', remainingMs: 0 };
    }

    const diffMs = expiresMs - Date.now();
    if (diffMs <= 0) {
      return { text: '終了', remainingMs: 0 };
    }

    const totalSeconds = Math.ceil(diffMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return {
      text: `${minutes}分${pad2(seconds)}秒`,
      remainingMs: diffMs,
    };
  }

  /**
   * 要素の子ノードを安全にすべて削除する（innerHTML = '' を避ける）
   * @param {HTMLElement|null} element
   */
  function clearChildren(element) {
    if (!element) {
      return;
    }
    while (element.firstChild) {
      element.removeChild(element.firstChild);
    }
  }

  /**
   * リアルタイムチャット V2 の UI 描画・DOM 制御クラス
   */
  class ChatV2UiRenderer {
    constructor() {
      /** views/chat_v2/index.ejs の DOM 要素参照マップ */
      this.el = {
        // グローバル通知バナー
        globalBanner: document.getElementById('global-banner'),
        globalBannerText: document.getElementById('global-banner-text'),
        globalBannerClose: document.getElementById('global-banner-close'),

        // 起動時復帰ローディングビュー
        resumeLoadingView: document.getElementById('resume-loading-view'),
        resumeLoadingText: document.getElementById('resume-loading-text'),

        // ロビービュー（一覧・新規作成）
        lobbyView: document.getElementById('lobby-view'),
        activeRoomCountBadge: document.getElementById('active-room-count-badge'),
        refreshRoomsBtn: document.getElementById('refresh-rooms-btn'),
        maxRoomsNotice: document.getElementById('max-rooms-notice'),
        roomList: document.getElementById('room-list'),
        roomListEmpty: document.getElementById('room-list-empty'),

        // ルーム作成フォーム
        createRoomForm: document.getElementById('create-room-form'),
        createRoomName: document.getElementById('create-room-name'),
        createRoomNameCounter: document.getElementById('create-room-name-counter'),
        createRoomPassword: document.getElementById('create-room-password'),
        createRoomDuration: document.getElementById('create-room-duration'),
        createRoomError: document.getElementById('create-room-error'),
        createRoomErrorText: document.getElementById('create-room-error-text'),
        createRoomSubmit: document.getElementById('create-room-submit'),

        // チャットルームビュー
        chatView: document.getElementById('chat-view'),
        chatRoomName: document.getElementById('chat-room-name'),
        chatRoomExpires: document.getElementById('chat-room-expires'),
        chatRoomRemaining: document.getElementById('chat-room-remaining'),
        connectionStatusBadge: document.getElementById('connection-status-badge'),
        connectionStatusText: document.getElementById('connection-status-text'),
        seatCountBadge: document.getElementById('seat-count-badge'),
        leaveRoomBtn: document.getElementById('leave-room-btn'),

        // 切断・終了・エラーバナー
        disconnectedBanner: document.getElementById('disconnected-banner'),
        reconnectBtn: document.getElementById('reconnect-btn'),
        roomClosedBanner: document.getElementById('room-closed-banner'),
        roomClosedMessage: document.getElementById('room-closed-message'),
        closedBackToLobbyBtn: document.getElementById('closed-back-to-lobby-btn'),
        chatErrorBanner: document.getElementById('chat-error-banner'),
        chatErrorText: document.getElementById('chat-error-text'),
        chatErrorClose: document.getElementById('chat-error-close'),

        // メッセージ一覧・投稿フォーム
        messageListContainer: document.getElementById('message-list-container'),
        messageEmptyState: document.getElementById('message-empty-state'),
        messageList: document.getElementById('message-list'),
        messageForm: document.getElementById('message-form'),
        usernameInput: document.getElementById('username-input'),
        usernameCounter: document.getElementById('username-counter'),
        commentInput: document.getElementById('comment-input'),
        commentCounter: document.getElementById('comment-counter'),
        sendMessageBtn: document.getElementById('send-message-btn'),

        // パスワード入力モーダル
        joinModal: document.getElementById('join-modal'),
        joinModalClose: document.getElementById('join-modal-close'),
        joinModalRoomName: document.getElementById('join-modal-room-name'),
        joinModalRoomMeta: document.getElementById('join-modal-room-meta'),
        joinRoomForm: document.getElementById('join-room-form'),
        joinRoomPassword: document.getElementById('join-room-password'),
        joinModalError: document.getElementById('join-modal-error'),
        joinModalErrorText: document.getElementById('join-modal-error-text'),
        joinModalCancel: document.getElementById('join-modal-cancel'),
        joinModalSubmit: document.getElementById('join-modal-submit'),
      };

      /** @type {number|null} チャット画面の残り時間更新タイマー ID */
      this._countdownTimerId = null;

      /** @type {string|null} カウントダウン対象の終了予定 ISO 時刻 */
      this._countdownExpiresAt = null;
    }

    // ------------------------------------------------------------------------
    // ビュー切替
    // ------------------------------------------------------------------------

    /**
     * 起動時の復帰確認ローディングビューを表示する
     * @param {string} [message]
     */
    showLoadingView(message = '前回の入室状態を確認しています...') {
      this.stopRoomCountdown();
      if (this.el.resumeLoadingText) {
        this.el.resumeLoadingText.textContent = message;
      }
      this._setHidden(this.el.resumeLoadingView, false);
      this._setHidden(this.el.lobbyView, true);
      this._setHidden(this.el.chatView, true);
    }

    /**
     * ルーム一覧・新規作成ビュー（ロビー）を表示する
     */
    showLobbyView() {
      this.stopRoomCountdown();
      this._setHidden(this.el.resumeLoadingView, true);
      this._setHidden(this.el.lobbyView, false);
      this._setHidden(this.el.chatView, true);
      this.hideChatError();
      this.setDisconnectedState(false);
      this._setHidden(this.el.roomClosedBanner, true);
    }

    /**
     * チャットルームビューを表示し、ルームヘッダー情報を反映する
     * @param {object} room
     * @param {() => void} [onCountdownExpired] 終了時刻到達時のコールバック
     */
    showChatView(room, onCountdownExpired) {
      this._setHidden(this.el.resumeLoadingView, true);
      this._setHidden(this.el.lobbyView, true);
      this._setHidden(this.el.chatView, false);

      this.hideChatError();
      this.setDisconnectedState(false);
      this._setHidden(this.el.roomClosedBanner, true);

      this.updateChatRoomHeader(room, onCountdownExpired);
    }

    // ------------------------------------------------------------------------
    // グローバルバナー・エラー表示
    // ------------------------------------------------------------------------

    /**
     * 画面上部のグローバル通知バナーを表示する
     * @param {string} message
     * @param {'info'|'success'|'warning'|'error'} [type='info']
     */
    showGlobalBanner(message, type = 'info') {
      if (!this.el.globalBanner || !this.el.globalBannerText) {
        return;
      }
      this.el.globalBanner.classList.remove(
        'banner-info',
        'banner-success',
        'banner-warning',
        'banner-error'
      );
      this.el.globalBanner.classList.add(`banner-${type}`);
      this.el.globalBannerText.textContent = message;
      this._setHidden(this.el.globalBanner, false);
    }

    /**
     * グローバル通知バナーを非表示にする
     */
    hideGlobalBanner() {
      this._setHidden(this.el.globalBanner, true);
    }

    /**
     * ルーム作成フォーム内のエラーメッセージを表示する
     * @param {string} message
     */
    showCreateRoomError(message) {
      if (!this.el.createRoomError || !this.el.createRoomErrorText) {
        return;
      }
      this.el.createRoomErrorText.textContent = message;
      this._setHidden(this.el.createRoomError, false);
    }

    /**
     * ルーム作成フォーム内のエラーを非表示にする
     */
    hideCreateRoomError() {
      this._setHidden(this.el.createRoomError, true);
    }

    /**
     * チャット画面内のエラーバナーを表示する
     * @param {string} message
     */
    showChatError(message) {
      if (!this.el.chatErrorBanner || !this.el.chatErrorText) {
        return;
      }
      this.el.chatErrorText.textContent = message;
      this._setHidden(this.el.chatErrorBanner, false);
    }

    /**
     * チャット画面内のエラーバナーを非表示にする
     */
    hideChatError() {
      this._setHidden(this.el.chatErrorBanner, true);
    }

    // ------------------------------------------------------------------------
    // ロビー：開催中ルーム一覧・作成フォーム描画
    // ------------------------------------------------------------------------

    /**
     * 開催中ルーム一覧を安全に描画する（textContent のみ使用）
     *
     * @param {Array<object>} rooms
     * @param {number} maxRooms
     * @param {(room: object) => void} onSelectRoom 入室ボタン押下時コールバック
     */
    renderRoomList(rooms, maxRooms, onSelectRoom) {
      const list = Array.isArray(rooms) ? rooms : [];
      const activeCount = list.length;

      // 開催中ルーム数バッジの更新
      if (this.el.activeRoomCountBadge) {
        this.el.activeRoomCountBadge.textContent = `開催中: ${activeCount} / ${maxRooms} 部屋`;
        this.el.activeRoomCountBadge.classList.toggle(
          'badge-warning',
          activeCount >= maxRooms
        );
      }

      // 5部屋上限到達時の案内表示と作成ボタン制御
      const isMaxReached = activeCount >= maxRooms;
      this._setHidden(this.el.maxRoomsNotice, !isMaxReached);
      if (this.el.createRoomSubmit) {
        this.el.createRoomSubmit.disabled = isMaxReached;
        this.el.createRoomSubmit.textContent = isMaxReached
          ? `開催上限（${maxRooms}部屋）のため作成不可`
          : 'ルームを作成する';
      }

      // 一覧リストの再構築
      clearChildren(this.el.roomList);

      if (list.length === 0) {
        this._setHidden(this.el.roomListEmpty, false);
        return;
      }

      this._setHidden(this.el.roomListEmpty, true);

      const fragment = document.createDocumentFragment();
      for (const room of list) {
        const itemEl = this._createRoomCardElement(room, onSelectRoom);
        fragment.appendChild(itemEl);
      }

      if (this.el.roomList) {
        this.el.roomList.appendChild(fragment);
      }
    }

    /**
     * ルーム一覧の 1 件分のカード要素を textContent のみで構築する
     * @param {object} room
     * @param {(room: object) => void} onSelectRoom
     * @returns {HTMLElement}
     */
    _createRoomCardElement(room, onSelectRoom) {
      const article = document.createElement('article');
      article.className = 'room-item';

      const mainDiv = document.createElement('div');
      mainDiv.className = 'room-item-main';

      const titleEl = document.createElement('h3');
      titleEl.className = 'room-item-title';
      titleEl.textContent = room.name;

      const metaDiv = document.createElement('div');
      metaDiv.className = 'room-item-meta';

      const createdSpan = document.createElement('span');
      createdSpan.textContent = `作成: ${formatTimeHM(room.createdAt)}`;

      const expiresSpan = document.createElement('span');
      expiresSpan.textContent = `終了予定: ${formatTimeHM(room.expiresAt)}（${room.durationMinutes}分）`;

      const remainingInfo = computeRemainingInfo(room.expiresAt);
      const remainingSpan = document.createElement('span');
      remainingSpan.textContent = `残り: ${remainingInfo.text}`;

      metaDiv.appendChild(createdSpan);
      metaDiv.appendChild(expiresSpan);
      metaDiv.appendChild(remainingSpan);

      mainDiv.appendChild(titleEl);
      mainDiv.appendChild(metaDiv);

      const actionsDiv = document.createElement('div');
      actionsDiv.className = 'room-item-actions';

      const activeSeats = Number(room.activeSeats ?? 0);
      const maxSeats = Number(room.maxSeats ?? 5);
      const isFull = activeSeats >= maxSeats;

      const seatBadge = document.createElement('span');
      seatBadge.className = isFull ? 'badge badge-warning' : 'badge';
      seatBadge.textContent = isFull
        ? `満席 (${activeSeats} / ${maxSeats})`
        : `参加: ${activeSeats} / ${maxSeats} 名`;

      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = isFull ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm';
      joinBtn.textContent = isFull ? '満席（確認）' : 'パスワードで入室';
      joinBtn.addEventListener('click', () => {
        if (typeof onSelectRoom === 'function') {
          onSelectRoom(room);
        }
      });

      actionsDiv.appendChild(seatBadge);
      actionsDiv.appendChild(joinBtn);

      article.appendChild(mainDiv);
      article.appendChild(actionsDiv);

      return article;
    }

    /**
     * ルーム作成フォームの送信中状態を切り替え、作成完了時はフォームをリセットする
     * @param {boolean} isCreating
     * @param {boolean} [isMaxReached=false]
     */
    setCreateRoomSubmitting(isCreating, isMaxReached = false) {
      if (!this.el.createRoomSubmit) {
        return;
      }
      if (isCreating) {
        this.el.createRoomSubmit.disabled = true;
        this.el.createRoomSubmit.textContent = '作成中...';
      } else {
        this.el.createRoomSubmit.disabled = isMaxReached;
        this.el.createRoomSubmit.textContent = isMaxReached
          ? '開催上限（5部屋）のため作成不可'
          : 'ルームを作成する';
      }
    }

    /**
     * ルーム作成フォームの入力値を初期化する（パスワードも確実に消去）
     */
    resetCreateRoomForm() {
      if (this.el.createRoomName) {
        this.el.createRoomName.value = '';
      }
      if (this.el.createRoomPassword) {
        this.el.createRoomPassword.value = '';
      }
      if (this.el.createRoomDuration) {
        this.el.createRoomDuration.value = '30';
      }
      this.updateCreateRoomNameCounter();
      this.hideCreateRoomError();
    }

    /**
     * ルーム名入力欄の文字数カウンターを更新する
     */
    updateCreateRoomNameCounter() {
      if (!this.el.createRoomName || !this.el.createRoomNameCounter) {
        return;
      }
      const len = this.el.createRoomName.value.length;
      this.el.createRoomNameCounter.textContent = `${len} / 50`;
    }

    // ------------------------------------------------------------------------
    // パスワード入力モーダル制御
    // ------------------------------------------------------------------------

    /**
     * 指定ルーム用のパスワード入力モーダルを開く
     * @param {object} room
     */
    openJoinModal(room) {
      if (!this.el.joinModal) {
        return;
      }
      if (this.el.joinModalRoomName) {
        this.el.joinModalRoomName.textContent = room.name;
      }
      if (this.el.joinModalRoomMeta) {
        const activeSeats = Number(room.activeSeats ?? 0);
        const maxSeats = Number(room.maxSeats ?? 5);
        this.el.joinModalRoomMeta.textContent = `終了予定: ${formatTimeHM(
          room.expiresAt
        )} / 参加: ${activeSeats} / ${maxSeats} 名`;
      }
      if (this.el.joinRoomPassword) {
        this.el.joinRoomPassword.value = '';
      }
      this.hideJoinModalError();
      this.setJoinModalSubmitting(false);
      this._setHidden(this.el.joinModal, false);

      if (this.el.joinRoomPassword) {
        this.el.joinRoomPassword.focus();
      }
    }

    /**
     * パスワード入力モーダルを閉じ、パスワード入力欄を必ずクリアする
     */
    closeJoinModal() {
      if (this.el.joinRoomPassword) {
        this.el.joinRoomPassword.value = '';
      }
      this.hideJoinModalError();
      this.setJoinModalSubmitting(false);
      this._setHidden(this.el.joinModal, true);
    }

    /**
     * モーダル内のエラーメッセージを表示する
     * @param {string} message
     */
    showJoinModalError(message) {
      if (!this.el.joinModalError || !this.el.joinModalErrorText) {
        return;
      }
      this.el.joinModalErrorText.textContent = message;
      this._setHidden(this.el.joinModalError, false);
    }

    /**
     * モーダル内のエラーメッセージを非表示にする
     */
    hideJoinModalError() {
      this._setHidden(this.el.joinModalError, true);
    }

    /**
     * モーダル送信ボタンの無効化・ラベルを切り替える
     * @param {boolean} isSubmitting
     */
    setJoinModalSubmitting(isSubmitting) {
      if (!this.el.joinModalSubmit) {
        return;
      }
      this.el.joinModalSubmit.disabled = isSubmitting;
      this.el.joinModalSubmit.textContent = isSubmitting
        ? '確認中...'
        : '入室する';
    }

    // ------------------------------------------------------------------------
    // チャットルーム：ヘッダー・接続状態・残り時間・バナー制御
    // ------------------------------------------------------------------------

    /**
     * チャットルームヘッダー（ルーム名・終了時刻・席数・残り時間カウントダウン）を更新する
     * @param {object} room
     * @param {() => void} [onCountdownExpired]
     */
    updateChatRoomHeader(room, onCountdownExpired) {
      if (!room) {
        return;
      }
      if (this.el.chatRoomName) {
        this.el.chatRoomName.textContent = room.name;
      }
      if (this.el.chatRoomExpires) {
        this.el.chatRoomExpires.textContent = `終了予定: ${formatTimeHM(
          room.expiresAt
        )}`;
      }
      this.updateSeatCount(room.activeSeats, room.maxSeats);

      if (room.expiresAt) {
        this.startRoomCountdown(room.expiresAt, onCountdownExpired);
      }
    }

    /**
     * 参加席数バッジを更新する
     * @param {number} activeSeats
     * @param {number} [maxSeats=5]
     */
    updateSeatCount(activeSeats, maxSeats = 5) {
      if (!this.el.seatCountBadge) {
        return;
      }
      const current = Number(activeSeats ?? 0);
      const max = Number(maxSeats ?? 5);
      this.el.seatCountBadge.textContent = `参加: ${current} / ${max} 名`;
      this.el.seatCountBadge.classList.toggle('badge-warning', current >= max);
    }

    /**
     * 接続状態バッジの表示を更新する
     * @param {'connecting'|'realtime'|'polling'|'offline'|'closed'} mode
     */
    updateConnectionStatus(mode) {
      if (!this.el.connectionStatusBadge || !this.el.connectionStatusText) {
        return;
      }

      this.el.connectionStatusBadge.classList.remove(
        'badge-online',
        'badge-polling',
        'badge-offline',
        'badge-warning'
      );

      switch (mode) {
        case 'realtime':
          this.el.connectionStatusBadge.classList.add('badge-online');
          this.el.connectionStatusText.textContent = 'リアルタイム接続';
          break;
        case 'polling':
          this.el.connectionStatusBadge.classList.add('badge-polling');
          this.el.connectionStatusText.textContent = '自動同期モード';
          break;
        case 'offline':
          this.el.connectionStatusBadge.classList.add('badge-offline');
          this.el.connectionStatusText.textContent = '通信切断中';
          break;
        case 'closed':
          this.el.connectionStatusBadge.classList.add('badge-offline');
          this.el.connectionStatusText.textContent = 'ルーム終了';
          break;
        default:
          this.el.connectionStatusBadge.classList.add('badge-warning');
          this.el.connectionStatusText.textContent = '接続確認中';
          break;
      }
    }

    /**
     * ルーム残り時間の 1 秒カウントダウンを開始する
     * @param {string} expiresAtIso
     * @param {() => void} [onExpired]
     */
    startRoomCountdown(expiresAtIso, onExpired) {
      this.stopRoomCountdown();
      this._countdownExpiresAt = expiresAtIso;

      const updateTick = () => {
        if (!this._countdownExpiresAt) {
          return;
        }
        const info = computeRemainingInfo(this._countdownExpiresAt);
        if (this.el.chatRoomRemaining) {
          this.el.chatRoomRemaining.textContent = `残り時間: ${info.text}`;
        }
        if (info.remainingMs <= 0) {
          this.stopRoomCountdown();
          if (typeof onExpired === 'function') {
            onExpired();
          }
        }
      };

      updateTick();
      if (this._countdownExpiresAt) {
        this._countdownTimerId = global.setInterval(updateTick, 1000);
      }
    }

    /**
     * 残り時間カウントダウンを停止する
     */
    stopRoomCountdown() {
      if (this._countdownTimerId !== null) {
        global.clearInterval(this._countdownTimerId);
        this._countdownTimerId = null;
      }
      this._countdownExpiresAt = null;
    }

    /**
     * 通信切断中バナーの表示を切り替える
     * @param {boolean} isDisconnected
     */
    setDisconnectedState(isDisconnected) {
      this._setHidden(this.el.disconnectedBanner, !isDisconnected);
    }

    /**
     * ルーム終了バナーを表示し、残り時間カウントダウンを停止する
     * @param {string} [message]
     */
    showRoomClosedBanner(
      message = 'このルームは終了しました。再入室・履歴閲覧・投稿・新着受信を終了しました。'
    ) {
      this.stopRoomCountdown();
      this.setDisconnectedState(false);
      if (this.el.chatRoomRemaining) {
        this.el.chatRoomRemaining.textContent = '残り時間: 終了';
      }
      if (this.el.roomClosedMessage) {
        this.el.roomClosedMessage.textContent = message;
      }
      this._setHidden(this.el.roomClosedBanner, false);
      this.updateConnectionStatus('closed');
    }

    /**
     * 投稿フォーム（ユーザー名・コメント・送信ボタン）の有効／無効状態を一括反映する
     * @param {{ disabled: boolean, isSending?: boolean }} options
     */
    setMessageFormState({ disabled, isSending = false }) {
      if (this.el.usernameInput) {
        this.el.usernameInput.disabled = disabled;
      }
      if (this.el.commentInput) {
        this.el.commentInput.disabled = disabled;
      }
      if (this.el.sendMessageBtn) {
        this.el.sendMessageBtn.disabled = disabled;
        this.el.sendMessageBtn.textContent = isSending ? '送信中...' : '送信';
      }
    }

    /**
     * ユーザー名・コメントの文字数カウンターを更新する
     */
    updateMessageCounters() {
      if (this.el.usernameInput && this.el.usernameCounter) {
        this.el.usernameCounter.textContent = `${this.el.usernameInput.value.length} / 30`;
      }
      if (this.el.commentInput && this.el.commentCounter) {
        this.el.commentCounter.textContent = `${this.el.commentInput.value.length} / 500`;
      }
    }

    // ------------------------------------------------------------------------
    // メッセージ履歴・新着描画（textContent 徹底・ID ベース重複排除）
    // ------------------------------------------------------------------------

    /**
     * メッセージ一覧 DOM を空にする（ルーム移動・履歴再読込時に使用）
     */
    clearMessages() {
      clearChildren(this.el.messageList);
      this._setHidden(this.el.messageEmptyState, false);
    }

    /**
     * 最新 20 件のメッセージ履歴で一覧を置き換えて古い順に表示する
     * @param {Array<object>} messages
     * @param {object} stateStore
     */
    replaceMessages(messages, stateStore) {
      stateStore.resetMessages();
      clearChildren(this.el.messageList);

      const list = Array.isArray(messages) ? messages : [];
      if (list.length === 0) {
        this._setHidden(this.el.messageEmptyState, false);
        return;
      }

      this._setHidden(this.el.messageEmptyState, true);

      const fragment = document.createDocumentFragment();
      for (const msg of list) {
        if (!stateStore.markMessageRendered(msg.id)) {
          continue;
        }
        fragment.appendChild(
          this._createMessageItemElement(msg, stateStore.isOwnMessage(msg.id))
        );
      }

      if (this.el.messageList) {
        this.el.messageList.appendChild(fragment);
      }

      this.scrollMessagesToBottom();
    }

    /**
     * 新着メッセージを 1 件末尾へ追加する（同一 ID の二重描画を防止）
     * @param {object} message
     * @param {object} stateStore
     * @returns {boolean} 新規描画した場合 true
     */
    appendMessage(message, stateStore) {
      if (!message || !stateStore.markMessageRendered(message.id)) {
        return false;
      }

      this._setHidden(this.el.messageEmptyState, true);

      const itemEl = this._createMessageItemElement(
        message,
        stateStore.isOwnMessage(message.id)
      );

      if (this.el.messageList) {
        this.el.messageList.appendChild(itemEl);
      }

      this.scrollMessagesToBottom();
      return true;
    }

    /**
     * メッセージ 1 件分の <li> 要素を textContent のみで構築する（XSS 対策）
     * @param {object} message
     * @param {boolean} isOwn
     * @returns {HTMLLIElement}
     */
    _createMessageItemElement(message, isOwn) {
      const li = document.createElement('li');
      li.className = isOwn ? 'message-item message-item-own' : 'message-item';

      const metaDiv = document.createElement('div');
      metaDiv.className = 'message-meta';

      const usernameSpan = document.createElement('span');
      usernameSpan.className = 'message-username';
      usernameSpan.textContent = message.username;

      const timeSpan = document.createElement('span');
      timeSpan.className = 'message-time';
      timeSpan.textContent = formatMessageTimestamp(message.createdAt);

      metaDiv.appendChild(usernameSpan);
      metaDiv.appendChild(timeSpan);

      const commentP = document.createElement('p');
      commentP.className = 'message-comment';
      commentP.textContent = message.comment;

      li.appendChild(metaDiv);
      li.appendChild(commentP);

      return li;
    }

    /**
     * メッセージ一覧コンテナを最下部へスクロールする
     */
    scrollMessagesToBottom() {
      if (!this.el.messageListContainer) {
        return;
      }
      this.el.messageListContainer.scrollTop =
        this.el.messageListContainer.scrollHeight;
    }

    // ------------------------------------------------------------------------
    // 内部ユーティリティ
    // ------------------------------------------------------------------------

    /**
     * hidden クラスの付与・解除を安全に行う
     * @param {HTMLElement|null} element
     * @param {boolean} hidden
     */
    _setHidden(element, hidden) {
      if (!element) {
        return;
      }
      element.classList.toggle('hidden', Boolean(hidden));
    }
  }

  global.ChatV2UiRenderer = ChatV2UiRenderer;
})(window);