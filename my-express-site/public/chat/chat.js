/**
 * ============================================================================
 * リアルタイムチャット機能 フロントエンド画面制御
 * 配置先: my-express-site/public/chat/chat.js
 *
 * 役割:
 *   - sessionStorage ベースの sessionId 管理と入室（5名定員判定）
 *   - Socket.IO リアルタイム通信と REST + DB ポーリング（3秒間隔）の自動ハイブリッド切替
 *   - Heartbeat（15秒間隔）および離脱通知（pagehide / beforeunload）による定員枠管理
 *   - textContent のみを用いた徹底的な XSS 対策と ID ベースの重複描画防止
 * ============================================================================
 */

(function (global) {
    'use strict';
  
    // --------------------------------------------------------------------------
    // 定数設定
    // --------------------------------------------------------------------------
    const STORAGE_KEY_SESSION_ID = 'chat_session_id';
    const STORAGE_KEY_USERNAME = 'chat_username';
  
    const USERNAME_MAX_LENGTH = 30;
    const COMMENT_MAX_LENGTH = 500;
    const MAX_CAPACITY_DEFAULT = 5;
  
    const HEARTBEAT_INTERVAL_MS = 15000; // 15秒ごとに生存通知
    const POLLING_INTERVAL_MS = 3000;    // Socket.IO 非接続時は 3秒ごとに差分取得
    const SOCKET_ACK_TIMEOUT_MS = 8000;  // Socket Ack 待機タイムアウト
  
    // --------------------------------------------------------------------------
    // DOM 要素参照
    // --------------------------------------------------------------------------
    const el = {
      connectionBadge: document.getElementById('connection-status-badge'),
      connectionText: document.getElementById('connection-status-text'),
      participantBadge: document.getElementById('participant-count-badge'),
  
      errorBanner: document.getElementById('error-banner'),
      errorBannerText: document.getElementById('error-banner-text'),
      errorBannerClose: document.getElementById('error-banner-close'),
  
      loadingView: document.getElementById('loading-view'),
      roomFullView: document.getElementById('room-full-view'),
      roomFullMessage: document.getElementById('room-full-message'),
      retryJoinBtn: document.getElementById('retry-join-btn'),
  
      chatView: document.getElementById('chat-view'),
      messageList: document.getElementById('message-list'),
      emptyState: document.getElementById('empty-state'),
  
      chatForm: document.getElementById('chat-form'),
      usernameInput: document.getElementById('username-input'),
      usernameCounter: document.getElementById('username-counter'),
      commentInput: document.getElementById('comment-input'),
      commentCounter: document.getElementById('comment-counter'),
      sendButton: document.getElementById('send-button'),
    };
  
    // --------------------------------------------------------------------------
    // アプリケーション状態管理
    // --------------------------------------------------------------------------
    const chatApi = new global.ChatApi();
  
    const state = {
      sessionId: '',
      isJoined: false,
      isFull: false,
      isSending: false,
      isSocketConnected: false,
      hasLeft: false,
      activeCount: 0,
      maxCapacity: MAX_CAPACITY_DEFAULT,
      lastMessageId: 0,
      renderedMessageIds: new Set(),
      ownMessageIds: new Set(),
      socket: null,
      heartbeatTimerId: null,
      pollingTimerId: null,
      isPollingInFlight: false,
    };
  
    // --------------------------------------------------------------------------
    // ユーティリティ関数
    // --------------------------------------------------------------------------
  
    /**
     * クライアント固有の sessionId を生成・取得する
     * （sessionStorage を使うことで、同一タブのリロード時は同じ枠を再利用し、
     *   別タブを開いたときは新しい参加者としてカウントされる）
     * @returns {string}
     */
    function getOrCreateSessionId() {
      try {
        const existing = global.sessionStorage.getItem(STORAGE_KEY_SESSION_ID);
        if (existing && /^[a-zA-Z0-9_-]{16,64}$/.test(existing)) {
          return existing;
        }
      } catch {
        // sessionStorage 利用不可環境では都度生成する
      }
  
      let generated = '';
      if (global.crypto && typeof global.crypto.randomUUID === 'function') {
        generated = global.crypto.randomUUID();
      } else {
        // 古いブラウザ向けフォールバック（英数字＋ハイフン 32文字）
        const randomPart = () => Math.random().toString(36).slice(2, 10);
        generated = `chat-${Date.now().toString(36)}-${randomPart()}-${randomPart()}`;
      }
  
      try {
        global.sessionStorage.setItem(STORAGE_KEY_SESSION_ID, generated);
      } catch {
        // 保存失敗は無視
      }
  
      return generated;
    }
  
    /**
     * ユーザー名を sessionStorage から復元する
     */
    function restoreSavedUsername() {
      try {
        const saved = global.sessionStorage.getItem(STORAGE_KEY_USERNAME);
        if (saved && el.usernameInput) {
          el.usernameInput.value = saved.slice(0, USERNAME_MAX_LENGTH);
        }
      } catch {
        // 無視
      }
    }
  
    /**
     * ユーザー名を sessionStorage へ保存する
     * @param {string} username
     */
    function saveUsername(username) {
      try {
        global.sessionStorage.setItem(STORAGE_KEY_USERNAME, username);
      } catch {
        // 無視
      }
    }
  
    /**
     * ISO 日時文字列をユーザー見やすいローカル時刻文字列へ変換する
     * @param {string} isoString
     * @returns {string}
     */
    function formatTimestamp(isoString) {
      const date = new Date(isoString);
      if (Number.isNaN(date.getTime())) {
        return '';
      }
  
      const now = new Date();
      const isSameDay =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate();
  
      const pad = (n) => String(n).padStart(2, '0');
      const timePart = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  
      if (isSameDay) {
        return timePart;
      }
      return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${timePart}`;
    }
  
    // --------------------------------------------------------------------------
    // UI 表示制御
    // --------------------------------------------------------------------------
  
    /**
     * エラーバナーを表示する（textContent で安全に描画）
     * @param {string} message
     */
    function showError(message) {
      if (!el.errorBanner || !el.errorBannerText) {
        return;
      }
      el.errorBannerText.textContent = message;
      el.errorBanner.hidden = false;
    }
  
    /**
     * エラーバナーを非表示にする
     */
    function hideError() {
      if (!el.errorBanner || !el.errorBannerText) {
        return;
      }
      el.errorBannerText.textContent = '';
      el.errorBanner.hidden = true;
    }
  
    /**
     * 画面の主要ビューを切り替える（loading / full / chat）
     * @param {'loading' | 'full' | 'chat'} mode
     */
    function setViewMode(mode) {
      if (el.loadingView) el.loadingView.hidden = mode !== 'loading';
      if (el.roomFullView) el.roomFullView.hidden = mode !== 'full';
      if (el.chatView) el.chatView.hidden = mode !== 'chat';
    }
  
    /**
     * 接続状態バッジを更新する
     * @param {'connecting' | 'realtime' | 'polling' | 'offline' | 'full'} status
     */
    function setConnectionStatus(status) {
      if (!el.connectionBadge || !el.connectionText) {
        return;
      }
  
      el.connectionBadge.className = 'badge';
  
      switch (status) {
        case 'realtime':
          el.connectionBadge.classList.add('badge--realtime');
          el.connectionText.textContent = 'リアルタイム接続';
          break;
        case 'polling':
          el.connectionBadge.classList.add('badge--polling');
          el.connectionText.textContent = '同期モード（自動更新）';
          break;
        case 'offline':
          el.connectionBadge.classList.add('badge--warning');
          el.connectionText.textContent = 'オフライン / 再接続中';
          break;
        case 'full':
          el.connectionBadge.classList.add('badge--danger');
          el.connectionText.textContent = '満席（入室制限中）';
          break;
        default:
          el.connectionText.textContent = '接続準備中';
          break;
      }
    }
  
    /**
     * ヘッダーの参加者数表示を更新する
     * @param {number} activeCount
     * @param {number} [maxCapacity]
     */
    function updateParticipantCount(activeCount, maxCapacity) {
      state.activeCount = activeCount;
      if (typeof maxCapacity === 'number' && maxCapacity > 0) {
        state.maxCapacity = maxCapacity;
      }
  
      if (el.participantBadge) {
        el.participantBadge.textContent = `参加者: ${state.activeCount} / ${state.maxCapacity} 名`;
        el.participantBadge.className = 'badge';
        if (state.activeCount >= state.maxCapacity) {
          el.participantBadge.classList.add('badge--warning');
        }
      }
    }
  
    /**
     * 文字数カウンターを更新する
     */
    function updateCharCounters() {
      if (el.usernameInput && el.usernameCounter) {
        const len = el.usernameInput.value.length;
        el.usernameCounter.textContent = `${len} / ${USERNAME_MAX_LENGTH}`;
        el.usernameCounter.classList.toggle('char-counter--limit', len >= USERNAME_MAX_LENGTH);
      }
  
      if (el.commentInput && el.commentCounter) {
        const len = el.commentInput.value.length;
        el.commentCounter.textContent = `${len} / ${COMMENT_MAX_LENGTH}`;
        el.commentCounter.classList.toggle('char-counter--limit', len >= COMMENT_MAX_LENGTH);
      }
    }
  
    /**
     * 送信中フラグに応じてフォーム操作を制御する
     * @param {boolean} sending
     */
    function setSendingState(sending) {
      state.isSending = sending;
      if (el.sendButton) {
        el.sendButton.disabled = sending;
        el.sendButton.textContent = sending ? '送信中...' : '送信';
      }
      if (el.commentInput) {
        el.commentInput.disabled = sending;
      }
    }
  
    /**
     * 満席ビューへ移行し、すべてのバックグラウンド通信を停止する
     * @param {string} [message]
     */
    function enterRoomFullState(message) {
      state.isJoined = false;
      state.isFull = true;
      stopHeartbeat();
      stopPolling();
      disconnectSocket();
  
      if (el.roomFullMessage && message) {
        el.roomFullMessage.textContent = message;
      }
  
      updateParticipantCount(state.maxCapacity, state.maxCapacity);
      setConnectionStatus('full');
      setViewMode('full');
      hideError();
    }
  
    // --------------------------------------------------------------------------
    // メッセージ描画（XSS 対策：textContent のみ使用・ID ベース重複排除）
    // --------------------------------------------------------------------------
  
    /**
     * メッセージリスト最下部へスクロールする
     */
    function scrollToBottom() {
      if (!el.messageList) {
        return;
      }
      el.messageList.scrollTop = el.messageList.scrollHeight;
    }
  
    /**
     * 単一メッセージ要素を生成してリストへ追加する（既描画 ID はスキップ）
     * @param {{ id: number, username: string, comment: string, created_at: string }} msg
     * @returns {boolean} 新規に追加された場合 true
     */
    function appendMessageIfNew(msg) {
      if (!msg || typeof msg.id !== 'number') {
        return false;
      }
  
      if (state.renderedMessageIds.has(msg.id)) {
        return false;
      }
  
      state.renderedMessageIds.add(msg.id);
      if (msg.id > state.lastMessageId) {
        state.lastMessageId = msg.id;
      }
  
      if (el.emptyState) {
        el.emptyState.hidden = true;
      }
  
      const article = document.createElement('article');
      article.className = 'message-item';
      article.dataset.messageId = String(msg.id);
      if (state.ownMessageIds.has(msg.id)) {
        article.classList.add('message-item--self');
      }
  
      const meta = document.createElement('div');
      meta.className = 'message-meta';
  
      const usernameSpan = document.createElement('span');
      usernameSpan.className = 'message-username';
      usernameSpan.textContent = msg.username;
  
      const timeEl = document.createElement('time');
      timeEl.className = 'message-time';
      timeEl.dateTime = msg.created_at || '';
      timeEl.textContent = formatTimestamp(msg.created_at);
  
      meta.appendChild(usernameSpan);
      meta.appendChild(timeEl);
  
      const bubble = document.createElement('div');
      bubble.className = 'message-bubble';
      bubble.textContent = msg.comment;
  
      article.appendChild(meta);
      article.appendChild(bubble);
  
      if (el.messageList) {
        el.messageList.appendChild(article);
      }
  
      return true;
    }
  
    /**
     * メッセージ配列をまとめて描画し、新規追加があれば最下部へスクロールする
     * @param {Array} messages
     * @param {boolean} [forceScroll=false]
     */
    function renderMessages(messages, forceScroll = false) {
      if (!Array.isArray(messages)) {
        return;
      }
  
      let added = false;
      for (const msg of messages) {
        if (appendMessageIfNew(msg)) {
          added = true;
        }
      }
  
      if (state.renderedMessageIds.size === 0 && el.emptyState) {
        el.emptyState.hidden = false;
      }
  
      if (added || forceScroll) {
        scrollToBottom();
      }
    }
  
    // --------------------------------------------------------------------------
    // ポーリング同期制御（Socket.IO 非接続時・Vercel 環境用）
    // --------------------------------------------------------------------------
  
    function startPolling() {
      if (state.pollingTimerId !== null || !state.isJoined || state.isFull) {
        return;
      }
  
      state.pollingTimerId = global.setInterval(() => {
        void pollLatestMessages();
      }, POLLING_INTERVAL_MS);
    }
  
    function stopPolling() {
      if (state.pollingTimerId !== null) {
        global.clearInterval(state.pollingTimerId);
        state.pollingTimerId = null;
      }
    }
  
    async function pollLatestMessages() {
      if (!state.isJoined || state.isFull || state.isSocketConnected || state.isPollingInFlight) {
        return;
      }
      // タブが非表示の間は不要なポーリングを抑制（Heartbeat による枠維持のみ継続）
      if (document.visibilityState === 'hidden') {
        return;
      }
  
      state.isPollingInFlight = true;
      try {
        const afterId = state.lastMessageId > 0 ? state.lastMessageId : null;
        const data = await chatApi.fetchMessages(afterId);
        if (data) {
          updateParticipantCount(data.activeCount, data.maxCapacity);
          renderMessages(data.messages);
        }
        if (!state.isSocketConnected && navigator.onLine !== false) {
          setConnectionStatus('polling');
        }
      } catch (error) {
        if (navigator.onLine === false) {
          setConnectionStatus('offline');
        }
        // 一時的なポーリング失敗では画面を壊さず、継続リトライに任せる
        console.warn('[chat] polling failed:', error);
      } finally {
        state.isPollingInFlight = false;
      }
    }
  
    // --------------------------------------------------------------------------
    // Heartbeat（15秒ごとの生存通知）
    // --------------------------------------------------------------------------
  
    function startHeartbeat() {
      if (state.heartbeatTimerId !== null || !state.isJoined) {
        return;
      }
  
      state.heartbeatTimerId = global.setInterval(() => {
        void sendHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);
    }
  
    function stopHeartbeat() {
      if (state.heartbeatTimerId !== null) {
        global.clearInterval(state.heartbeatTimerId);
        state.heartbeatTimerId = null;
      }
    }
  
    async function sendHeartbeat() {
      if (!state.isJoined || state.isFull) {
        return;
      }
  
      try {
        if (state.socket && state.isSocketConnected) {
          const ack = await emitWithAck(state.socket, 'chat:heartbeat', {
            sessionId: state.sessionId,
          });
          if (!ack.ok) {
            if (ack.error?.code === 'ROOM_FULL') {
              enterRoomFullState(ack.error.message);
            }
            return;
          }
          if (ack.data) {
            updateParticipantCount(ack.data.activeCount, ack.data.maxCapacity);
          }
        } else {
          const data = await chatApi.sendHeartbeat(state.sessionId);
          if (data) {
            updateParticipantCount(data.activeCount, data.maxCapacity);
          }
        }
      } catch (error) {
        if (error instanceof global.ChatApiError && error.code === 'ROOM_FULL') {
          enterRoomFullState(error.message);
          return;
        }
        console.warn('[chat] heartbeat failed:', error);
      }
    }
  
    // --------------------------------------------------------------------------
    // Socket.IO 連携（利用不可・切断時は自動でポーリングへフォールバック）
    // --------------------------------------------------------------------------
  
    /**
     * タイムアウト付きで Socket.IO イベントを送信し Ack を待つヘルパー
     * @param {any} socket
     * @param {string} eventName
     * @param {object} payload
     * @returns {Promise<any>}
     */
    function emitWithAck(socket, eventName, payload) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const timer = global.setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error('サーバーからの応答がタイムアウトしました'));
          }
        }, SOCKET_ACK_TIMEOUT_MS);
  
        socket.emit(eventName, payload, (response) => {
          if (!settled) {
            settled = true;
            global.clearTimeout(timer);
            resolve(response);
          }
        });
      });
    }
  
    function disconnectSocket() {
      if (state.socket) {
        try {
          state.socket.removeAllListeners();
          state.socket.disconnect();
        } catch {
          // 無視
        }
        state.socket = null;
      }
      state.isSocketConnected = false;
    }
  
    /**
     * Socket.IO への接続を試行する
     * Vercel Serverless 等で /socket.io が使えない場合は静かにポーリングモードへ移行する
     */
    function connectSocketIfAvailable() {
      if (typeof global.io !== 'function') {
        state.isSocketConnected = false;
        setConnectionStatus('polling');
        startPolling();
        return;
      }
  
      if (state.socket) {
        return;
      }
  
      try {
        const socket = global.io({
          path: '/socket.io',
          reconnection: true,
          reconnectionAttempts: 5,
          reconnectionDelay: 1500,
          timeout: 5000,
        });
  
        state.socket = socket;
  
        socket.on('connect', async () => {
          if (!state.isJoined || state.isFull) {
            return;
          }
  
          try {
            const ack = await emitWithAck(socket, 'chat:join', {
              sessionId: state.sessionId,
            });
  
            if (!ack || !ack.ok) {
              if (ack?.error?.code === 'ROOM_FULL') {
                enterRoomFullState(ack.error.message);
                return;
              }
              throw new Error(ack?.error?.message || 'リアルタイム接続の同期に失敗しました');
            }
  
            state.isSocketConnected = true;
            stopPolling();
            setConnectionStatus('realtime');
  
            if (ack.data) {
              updateParticipantCount(ack.data.activeCount, ack.data.maxCapacity);
              renderMessages(ack.data.messages);
            }
          } catch (error) {
            console.warn('[chat] socket chat:join fallback to polling:', error);
            state.isSocketConnected = false;
            setConnectionStatus('polling');
            startPolling();
          }
        });
  
        socket.on('chat:message', (message) => {
          appendMessageIfNew(message);
          scrollToBottom();
        });
  
        socket.on('chat:presence', (presence) => {
          if (presence && typeof presence.activeCount === 'number') {
            updateParticipantCount(presence.activeCount, presence.maxCapacity);
          }
        });
  
        socket.on('disconnect', () => {
          state.isSocketConnected = false;
          if (state.isJoined && !state.isFull) {
            setConnectionStatus(navigator.onLine === false ? 'offline' : 'polling');
            startPolling();
          }
        });
  
        socket.on('connect_error', () => {
          state.isSocketConnected = false;
          if (state.isJoined && !state.isFull) {
            setConnectionStatus(navigator.onLine === false ? 'offline' : 'polling');
            startPolling();
          }
        });
      } catch (error) {
        console.warn('[chat] Socket.IO initialization failed, using polling:', error);
        state.isSocketConnected = false;
        setConnectionStatus('polling');
        startPolling();
      }
    }
  
    // --------------------------------------------------------------------------
    // 入室・送信・離脱のメイン業務ロジック
    // --------------------------------------------------------------------------
  
    /**
     * ルームへの入室を試行し、最新20件の履歴を表示する
     */
    async function joinRoom() {
      hideError();
      setViewMode('loading');
      setConnectionStatus('connecting');
  
      if (el.retryJoinBtn) {
        el.retryJoinBtn.disabled = true;
      }
  
      try {
        const data = await chatApi.joinRoom(state.sessionId);
  
        state.isJoined = true;
        state.isFull = false;
        state.hasLeft = false;
  
        updateParticipantCount(data.activeCount, data.maxCapacity);
        setViewMode('chat');
        renderMessages(data.messages, true);
  
        // まず同期モードを有効化し、並行して Socket.IO リアルタイム接続へアップグレードを試みる
        setConnectionStatus('polling');
        startHeartbeat();
        startPolling();
        connectSocketIfAvailable();
      } catch (error) {
        if (error instanceof global.ChatApiError && error.code === 'ROOM_FULL') {
          enterRoomFullState(error.message);
          return;
        }
  
        // 接続障害・DB 障害時はクラッシュさせずエラーバナーと再試行ボタンを表示
        setConnectionStatus('offline');
        showError(
          error instanceof Error
            ? error.message
            : 'チャットルームへの接続に失敗しました。しばらく待ってから再試行してください。'
        );
        if (el.roomFullMessage) {
          el.roomFullMessage.textContent =
            'サーバーへの接続に失敗しました。ネットワークやサーバー状態を確認し、再接続をお試しください。';
        }
        setViewMode('full');
      } finally {
        if (el.retryJoinBtn) {
          el.retryJoinBtn.disabled = false;
        }
      }
    }
  
    /**
     * メッセージ投稿フォームの送信ハンドラー
     * @param {Event} event
     */
    async function handleSubmit(event) {
      event.preventDefault();
      if (!state.isJoined || state.isFull || state.isSending) {
        return;
      }
  
      hideError();
  
      const rawUsername = el.usernameInput ? el.usernameInput.value : '';
      const rawComment = el.commentInput ? el.commentInput.value : '';
      const trimmedUsername = rawUsername.trim();
      const trimmedComment = rawComment.trim();
  
      // フロントエンド側バリデーション
      if (trimmedUsername.length === 0 || trimmedUsername.length > USERNAME_MAX_LENGTH) {
        showError(`ユーザー名は1〜${USERNAME_MAX_LENGTH}文字で入力してください。`);
        if (el.usernameInput) el.usernameInput.focus();
        return;
      }
  
      if (trimmedComment.length === 0 || trimmedComment.length > COMMENT_MAX_LENGTH) {
        showError(`コメントは1〜${COMMENT_MAX_LENGTH}文字で入力してください。`);
        if (el.commentInput) el.commentInput.focus();
        return;
      }
  
      saveUsername(trimmedUsername);
      setSendingState(true);
  
      try {
        let savedMessage = null;
  
        // Socket.IO 接続中なら WebSocket 経由で送信、失敗時は REST へフォールバックせず明確に処理
        if (state.socket && state.isSocketConnected) {
          const ack = await emitWithAck(state.socket, 'chat:send', {
            sessionId: state.sessionId,
            username: trimmedUsername,
            comment: trimmedComment,
          });
  
          if (!ack || !ack.ok) {
            const errCode = ack?.error?.code || 'SEND_ERROR';
            const errMsg = ack?.error?.message || 'メッセージの送信に失敗しました。';
            throw new global.ChatApiError(errMsg, 400, errCode);
          }
          savedMessage = ack.data;
        } else {
          savedMessage = await chatApi.sendMessage(
            state.sessionId,
            trimmedUsername,
            trimmedComment
          );
        }
  
        if (savedMessage && typeof savedMessage.id === 'number') {
          state.ownMessageIds.add(savedMessage.id);
          // すでに Socket の chat:message で描画済みなら自分のスタイルを付与する
          const existingNode = el.messageList?.querySelector(
            `[data-message-id="${savedMessage.id}"]`
          );
          if (existingNode) {
            existingNode.classList.add('message-item--self');
          } else {
            appendMessageIfNew(savedMessage);
            scrollToBottom();
          }
        }
  
        // 送信成功時のみコメント欄をクリア
        if (el.commentInput) {
          el.commentInput.value = '';
          updateCharCounters();
        }
      } catch (error) {
        if (error instanceof global.ChatApiError && error.code === 'NOT_JOINED') {
          showError('セッションの有効期限が切れました。再入室を試みています...');
          await joinRoom();
          return;
        }
  
        showError(
          error instanceof Error
            ? error.message
            : 'メッセージの送信中にエラーが発生しました。再度お試しください。'
        );
      } finally {
        setSendingState(false);
        if (el.commentInput && state.isJoined && !state.isFull) {
          el.commentInput.focus();
        }
      }
    }
  
    /**
     * ページ離脱時にアクティブ枠を即座に解放する
     */
    function handlePageLeave() {
      if (!state.isJoined || state.hasLeft) {
        return;
      }
      state.hasLeft = true;
      stopHeartbeat();
      stopPolling();
      chatApi.leaveRoom(state.sessionId);
    }
  
    // --------------------------------------------------------------------------
    // イベントリスナー登録 & 初期化
    // --------------------------------------------------------------------------
  
    function bindEvents() {
      if (el.errorBannerClose) {
        el.errorBannerClose.addEventListener('click', hideError);
      }
  
      if (el.retryJoinBtn) {
        el.retryJoinBtn.addEventListener('click', () => {
          void joinRoom();
        });
      }
  
      if (el.chatForm) {
        el.chatForm.addEventListener('submit', (event) => {
          void handleSubmit(event);
        });
      }
  
      if (el.usernameInput) {
        el.usernameInput.addEventListener('input', updateCharCounters);
      }
  
      if (el.commentInput) {
        el.commentInput.addEventListener('input', updateCharCounters);
        el.commentInput.addEventListener('keydown', (event) => {
          // IME 変換中は誤送信しない
          if (event.isComposing) {
            return;
          }
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            if (el.chatForm) {
              el.chatForm.requestSubmit();
            }
          }
        });
      }
  
      // タブ閉じ・他ページ遷移時に定員枠を即解放
      global.addEventListener('pagehide', handlePageLeave);
      global.addEventListener('beforeunload', handlePageLeave);
  
      // ネットワーク断・復帰検知
      global.addEventListener('offline', () => {
        if (state.isJoined && !state.isFull) {
          setConnectionStatus('offline');
          showError('ネットワーク接続が切断されました。復帰を待っています...');
        }
      });
  
      global.addEventListener('online', () => {
        if (state.isJoined && !state.isFull) {
          hideError();
          void pollLatestMessages();
        }
      });
  
      // バックグラウンドタブから戻った際に最新差分を即時取得
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && state.isJoined && !state.isFull) {
          if (!state.isSocketConnected) {
            void pollLatestMessages();
          }
        }
      });
    }
  
    function init() {
      state.sessionId = getOrCreateSessionId();
      restoreSavedUsername();
      updateCharCounters();
      bindEvents();
      void joinRoom();
    }
  
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  })(window);