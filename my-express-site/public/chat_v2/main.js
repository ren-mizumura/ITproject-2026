/**
 * ============================================================================
 * リアルタイムチャット V2 フロントエンド：メインコントローラー
 * 配置先: my-express-site/public/chat_v2/main.js
 *
 * 役割:
 * - apiClient / stateStore / realtimeClient / uiRenderer の初期化と協調制御
 * - ページ起動時の同一タブ自動復帰判定（sessionStorage の有効な入室情報で席再利用）
 * - ルーム一覧の定期更新・新規ルーム作成・パスワード入力モーダル・入室制御
 * - メッセージ投稿・切断中ガード・再接続時の履歴再読込・ルーム終了時の完全遮断
 * - 明示的退出時の席解放とロビー復帰
 *
 * ※ V2 要件（WISH-CHAT-V2-006）に従い、タブ閉じ・ページリロード時（beforeunload / pagehide）
 *    には自動退出を行わず、ルーム終了時刻まで席を保持します。
 *
 * 依存モジュール（views/chat_v2/index.ejs の読み込み順で先に定義済み）:
 * - window.ChatV2ApiClient, window.ChatV2ApiError
 * - window.ChatV2StateStore
 * - window.ChatV2RealtimeClient
 * - window.ChatV2UiRenderer
 * ============================================================================
 */

(function (global) {
  'use strict';

  // --------------------------------------------------------------------------
  // フロントエンド入力検証定数（サーバー側 validationService.ts と統一）
  // --------------------------------------------------------------------------
  const ROOM_NAME_MAX_LENGTH = 50;
  const PASSWORD_MIN_LENGTH = 4;
  const PASSWORD_MAX_LENGTH = 64;
  const DURATION_MIN_MINUTES = 1;
  const DURATION_MAX_MINUTES = 60;
  const USERNAME_MAX_LENGTH = 30;
  const COMMENT_MAX_LENGTH = 500;

  /** ロビー表示中のルーム一覧自動更新間隔（ミリ秒） */
  const LOBBY_REFRESH_INTERVAL_MS = 10000;

  /** 整数文字列判定用正規表現 */
  const INTEGER_STRING_REGEX = /^-?\d+$/;

  /**
   * ページ読み込み完了後に V2 チャットアプリを起動する
   */
  document.addEventListener('DOMContentLoaded', () => {
    const apiClient = new global.ChatV2ApiClient();
    const stateStore = new global.ChatV2StateStore();
    const ui = new global.ChatV2UiRenderer();

    /** @type {number|null} ロビー一覧の自動更新タイマー ID */
    let lobbyRefreshTimerId = null;

    /** @type {boolean} ロビー一覧取得の多重実行防止フラグ */
    let isLoadingRooms = false;

    // ------------------------------------------------------------------------
    // リアルタイム通信クライアントの初期化とコールバック結線
    // ------------------------------------------------------------------------
    const realtimeClient = new global.ChatV2RealtimeClient({
      apiClient,
      stateStore,
      callbacks: {
        onMessage: (message) => {
          if (
            !message ||
            stateStore.isRoomClosed ||
            !stateStore.isCurrentRoom(message.roomId)
          ) {
            return;
          }
          ui.appendMessage(message, stateStore);
        },

        onPresenceUpdate: (payload) => {
          if (
            !payload ||
            stateStore.isRoomClosed ||
            !stateStore.isCurrentRoom(payload.roomId)
          ) {
            return;
          }
          stateStore.updateActiveRoomMeta({
            activeSeats: payload.activeSeats,
            maxSeats: payload.maxSeats,
            expiresAt: payload.expiresAt,
          });
          ui.updateSeatCount(
            stateStore.activeRoom.activeSeats,
            stateStore.activeRoom.maxSeats
          );
        },

        onRoomClosed: (payload) => {
          if (
            payload &&
            payload.roomId &&
            stateStore.activeRoom &&
            !stateStore.isCurrentRoom(payload.roomId)
          ) {
            return;
          }
          const reasonMessage =
            payload && payload.reason === 'ADMIN_CLOSED'
              ? 'このルームは管理者によって終了されました。再入室・履歴閲覧・投稿・新着受信を終了しました。'
              : 'このルームは開催時間が終了しました。再入室・履歴閲覧・投稿・新着受信を終了しました。';
          handleRoomClosed(reasonMessage);
        },

        onSeatInvalid: (error) => {
          handleSeatInvalid(
            error && error.message
              ? error.message
              : '入室情報が無効になりました。一覧から再度パスワードを入力して入室してください。'
          );
        },

        onModeChange: (mode) => {
          if (stateStore.isRoomClosed) {
            ui.updateConnectionStatus('closed');
            return;
          }
          ui.updateConnectionStatus(mode);
        },

        onDisconnect: () => {
          if (!stateStore.hasActiveRoom() || stateStore.isRoomClosed) {
            return;
          }
          stateStore.isDisconnected = true;
          ui.setDisconnectedState(true);
          ui.updateConnectionStatus('offline');
          syncMessageFormState();
        },

        onReconnect: () => {
          if (!stateStore.hasActiveRoom() || stateStore.isRoomClosed) {
            return;
          }
          void resumeActiveRoomAfterReconnect();
        },
      },
    });

    // ------------------------------------------------------------------------
    // 共通状態同期ヘルパー
    // ------------------------------------------------------------------------

    /**
     * 現在の状態（未入室・切断中・ルーム終了済み・送信中）に応じて投稿フォームの有効／無効を同期する
     */
    function syncMessageFormState() {
      const canSend = stateStore.canSendMessage();
      ui.setMessageFormState({
        disabled: !canSend,
        isSending: stateStore.isSending,
      });
    }

    /**
     * ロビー一覧の定期自動更新を開始する
     */
    function startLobbyRefresh() {
      stopLobbyRefresh();
      lobbyRefreshTimerId = global.setInterval(() => {
        if (!stateStore.hasActiveRoom() && !stateStore.pendingJoinRoom) {
          void loadRooms({ silentError: true });
        }
      }, LOBBY_REFRESH_INTERVAL_MS);
    }

    /**
     * ロビー一覧の定期自動更新を停止する
     */
    function stopLobbyRefresh() {
      if (lobbyRefreshTimerId !== null) {
        global.clearInterval(lobbyRefreshTimerId);
        lobbyRefreshTimerId = null;
      }
    }

    // ------------------------------------------------------------------------
    // ロビー処理：一覧取得・新規ルーム作成・パスワード入力モーダル
    // ------------------------------------------------------------------------

    /**
     * 開催中ルーム一覧をサーバーから取得して描画する
     * @param {{ silentError?: boolean }} [options]
     */
    async function loadRooms(options = {}) {
      if (isLoadingRooms) {
        return;
      }
      isLoadingRooms = true;

      try {
        const data = await apiClient.fetchRooms();
        stateStore.setRoomListData(data);
        ui.renderRoomList(
          stateStore.rooms,
          stateStore.maxRooms,
          handleSelectRoomToJoin
        );
      } catch (error) {
        if (!options.silentError) {
          const message =
            error instanceof Error
              ? error.message
              : 'ルーム一覧の取得に失敗しました。';
          ui.showGlobalBanner(message, 'error');
        }
      } finally {
        isLoadingRooms = false;
      }
    }

    /**
     * ルーム一覧から入室対象ルームが選択されたときにパスワード入力モーダルを開く
     * @param {object} room
     */
    function handleSelectRoomToJoin(room) {
      if (!room || !room.id) {
        return;
      }
      stateStore.setPendingJoinRoom(room);
      ui.openJoinModal(room);
    }

    /**
     * パスワード入力モーダルを閉じる
     */
    function closeJoinModal() {
      stateStore.setPendingJoinRoom(null);
      ui.closeJoinModal();
    }

    /**
     * 新規ルーム作成フォームの送信ハンドラー
     * @param {SubmitEvent} event
     */
    async function handleCreateRoomSubmit(event) {
      event.preventDefault();
      if (stateStore.isCreatingRoom) {
        return;
      }

      ui.hideCreateRoomError();
      ui.hideGlobalBanner();

      const rawName = ui.el.createRoomName ? ui.el.createRoomName.value : '';
      const rawPassword = ui.el.createRoomPassword
        ? ui.el.createRoomPassword.value
        : '';
      const rawDuration = ui.el.createRoomDuration
        ? ui.el.createRoomDuration.value
        : '';

      // 1. フロントエンド入力検証（ルーム名・パスワード・維持時間）
      const trimmedName = rawName.trim();
      if (trimmedName.length === 0 || trimmedName.length > ROOM_NAME_MAX_LENGTH) {
        ui.showCreateRoomError(
          `ルーム名は1〜${ROOM_NAME_MAX_LENGTH}文字で入力してください（空白のみ不可）。`
        );
        return;
      }

      if (rawPassword.trim().length === 0) {
        ui.showCreateRoomError('パスワードは空白のみで設定できません。');
        return;
      }
      if (
        rawPassword.length < PASSWORD_MIN_LENGTH ||
        rawPassword.length > PASSWORD_MAX_LENGTH
      ) {
        ui.showCreateRoomError(
          `パスワードは${PASSWORD_MIN_LENGTH}〜${PASSWORD_MAX_LENGTH}文字で入力してください。`
        );
        return;
      }

      const trimmedDuration = rawDuration.trim();
      if (!INTEGER_STRING_REGEX.test(trimmedDuration)) {
        ui.showCreateRoomError(
          `維持時間は${DURATION_MIN_MINUTES}〜${DURATION_MAX_MINUTES}分の整数で入力してください。`
        );
        return;
      }
      const durationMinutes = Number(trimmedDuration);
      if (
        !Number.isSafeInteger(durationMinutes) ||
        durationMinutes < DURATION_MIN_MINUTES ||
        durationMinutes > DURATION_MAX_MINUTES
      ) {
        ui.showCreateRoomError(
          `維持時間は${DURATION_MIN_MINUTES}〜${DURATION_MAX_MINUTES}分の整数で入力してください。`
        );
        return;
      }

      // 2. ルーム作成 API 呼び出し
      stateStore.isCreatingRoom = true;
      ui.setCreateRoomSubmitting(true);

      try {
        const result = await apiClient.createRoom({
          name: trimmedName,
          password: rawPassword,
          durationMinutes,
        });

        ui.resetCreateRoomForm();
        await loadRooms({ silentError: true });

        const createdName =
          result && result.room && result.room.name
            ? result.room.name
            : trimmedName;
        ui.showGlobalBanner(
          `ルーム「${createdName}」を作成しました。一覧からルームを選び、設定したパスワードを入力して入室してください。`,
          'success'
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : 'ルームの作成中にエラーが発生しました。';
        ui.showCreateRoomError(message);

        // 上限到達時（409）などは最新一覧を同期して現在状況を反映する
        if (
          error instanceof global.ChatV2ApiError &&
          error.code === 'MAX_ROOMS_REACHED'
        ) {
          await loadRooms({ silentError: true });
        }
      } finally {
        stateStore.isCreatingRoom = false;
        const isMaxReached = stateStore.rooms.length >= stateStore.maxRooms;
        ui.setCreateRoomSubmitting(false, isMaxReached);
      }
    }

    /**
     * パスワード入力モーダルの送信ハンドラー（入室申込）
     * @param {SubmitEvent} event
     */
    async function handleJoinRoomSubmit(event) {
      event.preventDefault();
      if (stateStore.isJoiningRoom || !stateStore.pendingJoinRoom) {
        return;
      }

      ui.hideJoinModalError();

      const targetRoom = stateStore.pendingJoinRoom;
      const password = ui.el.joinRoomPassword
        ? ui.el.joinRoomPassword.value
        : '';

      if (password.trim().length === 0) {
        ui.showJoinModalError('パスワードを入力してください。');
        return;
      }

      stateStore.isJoiningRoom = true;
      ui.setJoinModalSubmitting(true);

      try {
        const joinData = await apiClient.joinRoom(
          targetRoom.id,
          stateStore.tabId,
          password
        );

        closeJoinModal();
        ui.hideGlobalBanner();
        enterChatRoom(joinData);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : 'ルームへの入室に失敗しました。';
        ui.showJoinModalError(message);

        // 満席・終了済みだった場合は背景の一覧も最新化しておく
        if (
          error instanceof global.ChatV2ApiError &&
          (error.code === 'ROOM_FULL' || error.isRoomClosedError())
        ) {
          void loadRooms({ silentError: true });
        }
      } finally {
        stateStore.isJoiningRoom = false;
        ui.setJoinModalSubmitting(false);
      }
    }

    // ------------------------------------------------------------------------
    // チャットルーム処理：入室反映・復帰・終了・投稿・明示退出
    // ------------------------------------------------------------------------

    /**
     * 入室または復帰が許可されたルームへ画面を切り替え、履歴20件描画＋同期を開始する
     * @param {{ room: object, seatToken: string, messages: Array<object> }} sessionData
     */
    function enterChatRoom(sessionData) {
      stopLobbyRefresh();

      // ルーム移動後の混線防止のため、既存通信と履歴状態を確実に初期化してから切り替える
      realtimeClient.stop();
      stateStore.setActiveSession(sessionData.room, sessionData.seatToken);

      ui.showChatView(sessionData.room, handleCountdownExpired);
      ui.replaceMessages(sessionData.messages, stateStore);
      syncMessageFormState();

      realtimeClient.start(
        sessionData.room.id,
        stateStore.tabId,
        sessionData.seatToken
      );

      if (ui.el.commentInput) {
        ui.el.commentInput.focus();
      }
    }

    /**
     * 通信切断からの再接続時に、同じ席で再認可＋最新20件履歴を読み直す
     */
    async function resumeActiveRoomAfterReconnect() {
      if (
        stateStore.isResuming ||
        !stateStore.hasActiveRoom() ||
        stateStore.isRoomClosed
      ) {
        return;
      }

      const roomId = stateStore.activeRoom.id;
      const seatToken = stateStore.seatToken;
      stateStore.isResuming = true;

      try {
        const data = await apiClient.resumeRoom(
          roomId,
          stateStore.tabId,
          seatToken
        );

        // 待機中に別ルームへ移動または退出していた場合は無視する
        if (!stateStore.isCurrentRoom(roomId)) {
          return;
        }

        stateStore.setActiveSession(data.room, data.seatToken);
        ui.updateChatRoomHeader(data.room, handleCountdownExpired);
        ui.setDisconnectedState(false);
        ui.hideChatError();
        ui.replaceMessages(data.messages, stateStore);
        syncMessageFormState();

        // リアルタイムクライアントがまだ動いていなければ再開する
        if (!realtimeClient.isActive) {
          realtimeClient.start(data.room.id, stateStore.tabId, data.seatToken);
        }
      } catch (error) {
        if (!stateStore.isCurrentRoom(roomId)) {
          return;
        }

        if (error instanceof global.ChatV2ApiError) {
          if (error.isRoomClosedError()) {
            handleRoomClosed(error.message);
            return;
          }
          if (error.isSeatInvalidError()) {
            handleSeatInvalid(error.message);
            return;
          }
        }

        // ネットワーク断が継続している場合は切断状態を維持し、投稿停止のままにする
        stateStore.isDisconnected = true;
        ui.setDisconnectedState(true);
        ui.updateConnectionStatus('offline');
        syncMessageFormState();
      } finally {
        stateStore.isResuming = false;
      }
    }

    /**
     * 残り時間カウントダウンが 0 に達した際、サーバー時刻基準で終了を最終確認する
     * （クライアント端末の時計ズレによる誤終了を防ぐため、サーバー応答で確定させる）
     */
    async function handleCountdownExpired() {
      if (!stateStore.hasActiveRoom() || stateStore.isRoomClosed) {
        return;
      }

      const roomId = stateStore.activeRoom.id;
      const seatToken = stateStore.seatToken;

      try {
        const data = await apiClient.resumeRoom(
          roomId,
          stateStore.tabId,
          seatToken
        );
        if (!stateStore.isCurrentRoom(roomId)) {
          return;
        }

        // サーバー側ではまだ終了時刻前（クライアント時計が数秒進んでいた場合）
        stateStore.updateActiveRoomMeta({
          activeSeats: data.room.activeSeats,
          maxSeats: data.room.maxSeats,
          expiresAt: data.room.expiresAt,
        });
        global.setTimeout(() => {
          if (stateStore.isCurrentRoom(roomId) && !stateStore.isRoomClosed) {
            ui.startRoomCountdown(data.room.expiresAt, handleCountdownExpired);
          }
        }, 1500);
      } catch (error) {
        if (!stateStore.isCurrentRoom(roomId)) {
          return;
        }
        if (error instanceof global.ChatV2ApiError && error.isRoomClosedError()) {
          handleRoomClosed(error.message);
          return;
        }
        if (error instanceof global.ChatV2ApiError && error.isSeatInvalidError()) {
          handleSeatInvalid(error.message);
          return;
        }
        // 通信断時は終了時刻を超えているため安全側で切断状態にする
        stateStore.isDisconnected = true;
        ui.setDisconnectedState(true);
        syncMessageFormState();
      }
    }

    /**
     * ルーム終了確定時の処理（再入室・履歴閲覧・投稿・新着受信をすべて停止する）
     * @param {string} message
     */
    function handleRoomClosed(message) {
      realtimeClient.stop();
      stateStore.isRoomClosed = true;
      stateStore.isDisconnected = false;
      stateStore.isSending = false;
      stateStore.clearSavedSessionOnly();

      ui.showRoomClosedBanner(message);
      syncMessageFormState();
    }

    /**
     * 席が無効になった場合の処理（入室情報を破棄してロビーへ戻す）
     * @param {string} message
     */
    function handleSeatInvalid(message) {
      realtimeClient.stop();
      stateStore.clearActiveSession();
      ui.clearMessages();
      ui.showLobbyView();
      ui.showGlobalBanner(message, 'warning');
      startLobbyRefresh();
      void loadRooms({ silentError: true });
    }

    /**
     * メッセージ投稿フォームの送信ハンドラー
     * @param {SubmitEvent} event
     */
    async function handleSendMessageSubmit(event) {
      event.preventDefault();

      if (!stateStore.canSendMessage()) {
        if (stateStore.isDisconnected) {
          ui.showChatError('通信切断中のため投稿できません。再接続をお待ちください。');
        } else if (stateStore.isRoomClosed) {
          ui.showChatError('このルームは終了しているため投稿できません。');
        }
        return;
      }

      ui.hideChatError();

      const rawUsername = ui.el.usernameInput ? ui.el.usernameInput.value : '';
      const rawComment = ui.el.commentInput ? ui.el.commentInput.value : '';

      const trimmedUsername = rawUsername.trim();
      if (
        trimmedUsername.length === 0 ||
        trimmedUsername.length > USERNAME_MAX_LENGTH
      ) {
        ui.showChatError(
          `ユーザー名は1〜${USERNAME_MAX_LENGTH}文字で入力してください。`
        );
        if (ui.el.usernameInput) {
          ui.el.usernameInput.focus();
        }
        return;
      }

      const trimmedComment = rawComment.trim();
      if (
        trimmedComment.length === 0 ||
        trimmedComment.length > COMMENT_MAX_LENGTH
      ) {
        ui.showChatError(
          `コメントは1〜${COMMENT_MAX_LENGTH}文字で入力してください。`
        );
        if (ui.el.commentInput) {
          ui.el.commentInput.focus();
        }
        return;
      }

      stateStore.saveUsername(trimmedUsername);
      stateStore.isSending = true;
      syncMessageFormState();

      try {
        const savedMessage = await realtimeClient.sendMessage(
          trimmedUsername,
          trimmedComment
        );

        if (savedMessage && savedMessage.id) {
          stateStore.markOwnMessage(savedMessage.id);
          if (stateStore.isCurrentRoom(savedMessage.roomId)) {
            ui.appendMessage(savedMessage, stateStore);
          }
        }

        if (ui.el.commentInput) {
          ui.el.commentInput.value = '';
          ui.updateMessageCounters();
        }
      } catch (error) {
        if (error instanceof global.ChatV2ApiError) {
          if (error.isRoomClosedError()) {
            handleRoomClosed(error.message);
            return;
          }
          if (error.isSeatInvalidError()) {
            handleSeatInvalid(error.message);
            return;
          }
          if (error.isNetworkError()) {
            stateStore.isDisconnected = true;
            ui.setDisconnectedState(true);
            ui.updateConnectionStatus('offline');
          }
        }

        const message =
          error instanceof Error
            ? error.message
            : 'メッセージの送信中にエラーが発生しました。';
        ui.showChatError(message);
      } finally {
        stateStore.isSending = false;
        syncMessageFormState();
        if (stateStore.canSendMessage() && ui.el.commentInput) {
          ui.el.commentInput.focus();
        }
      }
    }

    /**
     * 明示的退出ボタン押下時のハンドラー（DB の席を解放してロビーへ戻る）
     */
    async function handleLeaveRoom() {
      const currentRoom = stateStore.activeRoom;
      const currentSeatToken = stateStore.seatToken;
      const wasAlreadyClosed = stateStore.isRoomClosed;

      // 先に通信を止め、二重操作を防ぐ
      realtimeClient.stop();

      if (currentRoom && currentRoom.id && currentSeatToken && !wasAlreadyClosed) {
        try {
          await apiClient.leaveRoom(
            currentRoom.id,
            stateStore.tabId,
            currentSeatToken
          );
        } catch {
          // 通信失敗時でもローカル状態はクリアしてロビーへ戻す
        }
      }

      stateStore.clearActiveSession();
      ui.clearMessages();
      ui.showLobbyView();
      ui.hideGlobalBanner();
      startLobbyRefresh();
      await loadRooms({ silentError: true });
    }

    // ------------------------------------------------------------------------
    // DOM イベントリスナーの登録
    // ------------------------------------------------------------------------

    function bindDomEvents() {
      // バナー閉じるボタン
      if (ui.el.globalBannerClose) {
        ui.el.globalBannerClose.addEventListener('click', () => {
          ui.hideGlobalBanner();
        });
      }
      if (ui.el.chatErrorClose) {
        ui.el.chatErrorClose.addEventListener('click', () => {
          ui.hideChatError();
        });
      }

      // 一覧手動更新
      if (ui.el.refreshRoomsBtn) {
        ui.el.refreshRoomsBtn.addEventListener('click', () => {
          ui.hideGlobalBanner();
          void loadRooms();
        });
      }

      // ルーム作成フォーム・文字数カウンター・維持時間プリセット
      if (ui.el.createRoomForm) {
        ui.el.createRoomForm.addEventListener('submit', handleCreateRoomSubmit);
      }
      if (ui.el.createRoomName) {
        ui.el.createRoomName.addEventListener('input', () => {
          ui.updateCreateRoomNameCounter();
        });
      }
      const presetButtons = document.querySelectorAll('[data-duration-preset]');
      presetButtons.forEach((btn) => {
        btn.addEventListener('click', () => {
          const minutes = btn.getAttribute('data-duration-preset');
          if (minutes && ui.el.createRoomDuration) {
            ui.el.createRoomDuration.value = minutes;
          }
        });
      });

      // パスワード入力モーダル
      if (ui.el.joinRoomForm) {
        ui.el.joinRoomForm.addEventListener('submit', handleJoinRoomSubmit);
      }
      if (ui.el.joinModalClose) {
        ui.el.joinModalClose.addEventListener('click', closeJoinModal);
      }
      if (ui.el.joinModalCancel) {
        ui.el.joinModalCancel.addEventListener('click', closeJoinModal);
      }
      if (ui.el.joinModal) {
        ui.el.joinModal.addEventListener('click', (event) => {
          if (event.target === ui.el.joinModal) {
            closeJoinModal();
          }
        });
      }
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && stateStore.pendingJoinRoom) {
          closeJoinModal();
        }
      });

      // チャット画面：投稿・文字数カウンター・退出・再接続
      if (ui.el.messageForm) {
        ui.el.messageForm.addEventListener('submit', handleSendMessageSubmit);
      }
      if (ui.el.usernameInput) {
        ui.el.usernameInput.addEventListener('input', () => {
          ui.updateMessageCounters();
        });
      }
      if (ui.el.commentInput) {
        ui.el.commentInput.addEventListener('input', () => {
          ui.updateMessageCounters();
        });
      }
      if (ui.el.leaveRoomBtn) {
        ui.el.leaveRoomBtn.addEventListener('click', () => {
          void handleLeaveRoom();
        });
      }
      if (ui.el.closedBackToLobbyBtn) {
        ui.el.closedBackToLobbyBtn.addEventListener('click', () => {
          void handleLeaveRoom();
        });
      }
      if (ui.el.reconnectBtn) {
        ui.el.reconnectBtn.addEventListener('click', () => {
          realtimeClient.reconnectNow();
          void resumeActiveRoomAfterReconnect();
        });
      }
    }

    // ------------------------------------------------------------------------
    // アプリケーション起動・同一タブ自動復帰シーケンス
    // ------------------------------------------------------------------------

    async function bootstrap() {
      bindDomEvents();

      // 保存済みユーザー名の復元とカウンター初期表示
      const savedUsername = stateStore.getSavedUsername();
      if (ui.el.usernameInput && savedUsername) {
        ui.el.usernameInput.value = savedUsername;
      }
      ui.updateCreateRoomNameCounter();
      ui.updateMessageCounters();

      // 同一タブに有効な入室情報が残っている場合は、席を再利用して自動復帰を試みる
      const savedSession = stateStore.getSavedSession();
      if (savedSession) {
        ui.showLoadingView('前回の入室ルームへ復帰しています...');

        try {
          const resumedData = await apiClient.resumeRoom(
            savedSession.roomId,
            stateStore.tabId,
            savedSession.seatToken
          );
          enterChatRoom(resumedData);
          return;
        } catch (error) {
          if (error instanceof global.ChatV2ApiError && error.isNetworkError()) {
            // 起動時に一時オフラインだった場合は席情報を破棄せず、
            // 切断状態（投稿停止）でチャット画面を表示してオンライン復帰を待つ
            const offlineRoom = {
              id: savedSession.roomId,
              name: savedSession.roomName || '入室中のルーム',
              expiresAt: savedSession.expiresAt || '',
              activeSeats: 1,
              maxSeats: stateStore.maxSeatsPerRoom,
            };
            stateStore.setActiveSession(offlineRoom, savedSession.seatToken);
            stateStore.isDisconnected = true;
            ui.showChatView(offlineRoom, handleCountdownExpired);
            ui.clearMessages();
            ui.setDisconnectedState(true);
            ui.updateConnectionStatus('offline');
            syncMessageFormState();
            realtimeClient.start(
              offlineRoom.id,
              stateStore.tabId,
              savedSession.seatToken
            );
            return;
          }

          // ルーム終了済みまたは席無効だった場合は保存情報を破棄してロビーへ案内する
          stateStore.clearActiveSession();
          ui.showLobbyView();
          if (
            error instanceof global.ChatV2ApiError &&
            error.isRoomClosedError()
          ) {
            ui.showGlobalBanner(
              '前回参加していたルームは終了しました。新しいルームを作成するか、別の開催中ルームへ参加してください。',
              'info'
            );
          }
          startLobbyRefresh();
          await loadRooms();
          return;
        }
      }

      // 初回アクセス・退出済み時はロビー画面を表示して開催中ルーム一覧を取得する
      ui.showLobbyView();
      startLobbyRefresh();
      await loadRooms();
    }

    void bootstrap();
  });
})(window);