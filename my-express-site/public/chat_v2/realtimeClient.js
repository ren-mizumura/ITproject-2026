/**
 * ============================================================================
 * リアルタイムチャット V2 フロントエンド：リアルタイム通信・同期クライアント
 * 配置先: my-express-site/public/chat_v2/realtimeClient.js
 *
 * 役割:
 * - Socket.IO（/chat-v2 名前空間）によるルーム単位のリアルタイム送受信
 * - Vercel Serverless 等で WebSocket 接続が維持できない場合の 3 秒間隔 DB 差分ポーリング自動フォールバック
 * - 通信切断（offline / Socket 切断 / ポーリング通信断）の検知と main.js への通知
 * - 再接続時の自動復帰トリガーと、ルーム移動時のリスナー・タイマー完全クリーンアップ
 *
 * 公開オブジェクト:
 * - window.ChatV2RealtimeClient
 * ============================================================================
 */

(function (global) {
  'use strict';

  // --------------------------------------------------------------------------
  // 定数設定
  // --------------------------------------------------------------------------
  const SOCKET_NAMESPACE = '/chat-v2';
  const POLLING_INTERVAL_MS = 3000;
  const SOCKET_ACK_TIMEOUT_MS = 8000;
  const SOCKET_CONNECT_TIMEOUT_MS = 5000;

  /**
   * Socket.IO（/chat-v2）と REST + DB ポーリングのハイブリッド同期を管理するクラス
   */
  class ChatV2RealtimeClient {
    /**
     * @param {{
     *   apiClient: object,
     *   stateStore: object,
     *   callbacks?: {
     *     onMessage?: (message: object) => void,
     *     onPresenceUpdate?: (payload: { roomId: string, activeSeats: number, maxSeats: number, expiresAt?: string }) => void,
     *     onRoomClosed?: (payload: { roomId: string, reason: string }) => void,
     *     onSeatInvalid?: (error: Error) => void,
     *     onModeChange?: (mode: 'connecting'|'realtime'|'polling'|'offline'|'closed') => void,
     *     onDisconnect?: (reason?: string) => void,
     *     onReconnect?: () => void
     *   }
     * }} options
     */
    constructor({ apiClient, stateStore, callbacks = {} }) {
      this.apiClient = apiClient;
      this.stateStore = stateStore;
      this.callbacks = callbacks;

      /** @type {object|null} 現在の Socket.IO クライアントインスタンス */
      this.socket = null;

      /** @type {boolean} 現在のルームへ Socket.IO の v2:join が完了しているか */
      this.isSocketJoined = false;

      /** @type {boolean} 今回の接続セッションで一度でも Socket.IO 接続に成功したか */
      this.hasConnectedSocketOnce = false;

      /** @type {number|null} 差分ポーリング用 setInterval ID */
      this.pollingTimerId = null;

      /** @type {boolean} ポーリングリクエストの多重実行防止フラグ */
      this.isPollingInFlight = false;

      /** @type {boolean} 現在の接続が稼働中かどうか */
      this.isActive = false;

      /** @type {boolean} 現在切断状態として通知済みかどうか */
      this.isDisconnected = false;

      /** @type {string|null} 接続対象の roomId */
      this.currentRoomId = null;

      /** @type {string|null} 接続対象の tabId */
      this.currentTabId = null;

      /** @type {string|null} 接続対象の seatToken */
      this.currentSeatToken = null;

      /** @type {number} ルーム移動・停止後の遅延応答を破棄するための世代番号 */
      this.sessionSeq = 0;

      // ブラウザのオンライン／オフライン検知イベントを登録
      this._boundHandleOffline = this._handleBrowserOffline.bind(this);
      this._boundHandleOnline = this._handleBrowserOnline.bind(this);
      global.addEventListener('offline', this._boundHandleOffline);
      global.addEventListener('online', this._boundHandleOnline);
    }

    // ------------------------------------------------------------------------
    // 公開制御メソッド
    // ------------------------------------------------------------------------

    /**
     * 指定ルームへのリアルタイム同期を開始する
     * 既存のソケット・ポーリングはすべて停止してから新規開始する（混線・多重登録防止）
     *
     * @param {string} roomId
     * @param {string} tabId
     * @param {string} seatToken
     */
    start(roomId, tabId, seatToken) {
      this.stop();

      this.sessionSeq += 1;
      const seq = this.sessionSeq;

      this.isActive = true;
      this.isDisconnected = false;
      this.isSocketJoined = false;
      this.hasConnectedSocketOnce = false;
      this.currentRoomId = roomId;
      this.currentTabId = tabId;
      this.currentSeatToken = seatToken;

      if (global.navigator && global.navigator.onLine === false) {
        this._markDisconnected('ネットワークがオフラインです');
        return;
      }

      this._notifyModeChange('connecting');

      // Socket.IO クライアントが読み込まれている場合は接続を試行する
      if (typeof global.io === 'function') {
        this._connectSocket(seq);
      } else {
        // Socket.IO 未利用環境では直ちに DB ポーリングへ移行する
        this._startPolling(seq, false);
      }
    }

    /**
     * 現在のルーム同期（Socket.IO および DB ポーリング）を完全に停止・破棄する
     */
    stop() {
      this.sessionSeq += 1;
      this.isActive = false;
      this.isDisconnected = false;
      this.isSocketJoined = false;
      this.hasConnectedSocketOnce = false;
      this.currentRoomId = null;
      this.currentTabId = null;
      this.currentSeatToken = null;

      this._stopPolling();
      this._destroySocket();
    }

    /**
     * 切断状態から手動またはオンライン復帰時に再接続を試行する
     */
    reconnectNow() {
      if (!this.isActive || !this.currentRoomId) {
        return;
      }

      if (global.navigator && global.navigator.onLine === false) {
        this._markDisconnected('ネットワークがオフラインです');
        return;
      }

      const seq = this.sessionSeq;

      if (this.socket) {
        if (this.socket.connected) {
          this._joinSocketRoom(seq);
        } else {
          this.socket.connect();
        }
      } else if (typeof global.io === 'function') {
        this._connectSocket(seq);
      }

      // ポーリング側からも即座に疎通・復帰確認を行う
      if (this.pollingTimerId !== null || !this.hasConnectedSocketOnce) {
        void this._pollOnce(seq);
      }
    }

    /**
     * メッセージを送信する
     * Socket.IO でルーム参加済みなら v2:send を優先し、非接続時は REST API を使用する
     *
     * @param {string} username
     * @param {string} comment
     * @returns {Promise<object>} 保存済みメッセージオブジェクト
     */
    async sendMessage(username, comment) {
      if (!this.isActive || !this.currentRoomId || !this.currentTabId || !this.currentSeatToken) {
        throw new global.ChatV2ApiError(
          'ルームに入室していません。',
          403,
          'SEAT_INVALID'
        );
      }

      if (this.isDisconnected || (global.navigator && global.navigator.onLine === false)) {
        throw new global.ChatV2ApiError(
          '通信切断中のためメッセージを送信できません。',
          0,
          'NETWORK_ERROR'
        );
      }

      // リアルタイム接続中なら Socket.IO (v2:send) を使用
      if (this.socket && this.socket.connected && this.isSocketJoined) {
        return this._sendViaSocket(username, comment);
      }

      // ポーリングモード（Vercel Serverless 等）では REST API で送信
      const result = await this.apiClient.postMessage(
        this.currentRoomId,
        this.currentTabId,
        this.currentSeatToken,
        username,
        comment
      );

      return result && result.message ? result.message : result;
    }

    /**
     * インスタンス破棄時に window イベントリスナーも解放する
     */
    destroy() {
      this.stop();
      global.removeEventListener('offline', this._boundHandleOffline);
      global.removeEventListener('online', this._boundHandleOnline);
    }

    // ------------------------------------------------------------------------
    // Socket.IO 内部制御
    // ------------------------------------------------------------------------

    /**
     * /chat-v2 名前空間へ WebSocket 限定で接続する
     * （Vercel Functions の複数インスタンス環境で long-polling の 400 エラーを防ぐため websocket を指定）
     *
     * @param {number} seq
     */
    _connectSocket(seq) {
      this._destroySocket();

      const socket = global.io(SOCKET_NAMESPACE, {
        path: '/socket.io',
        transports: ['websocket'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1500,
        reconnectionDelayMax: 8000,
        timeout: SOCKET_CONNECT_TIMEOUT_MS,
      });

      this.socket = socket;

      socket.on('connect', () => {
        if (!this._isCurrentSession(seq)) {
          return;
        }
        this.hasConnectedSocketOnce = true;
        this._joinSocketRoom(seq);
      });

      socket.on('v2:message', (message) => {
        if (!this._isCurrentSession(seq)) {
          return;
        }
        if (message && message.roomId === this.currentRoomId) {
          this._safeCallback('onMessage', message);
        }
      });

      socket.on('v2:presence', (payload) => {
        if (!this._isCurrentSession(seq)) {
          return;
        }
        if (payload && payload.roomId === this.currentRoomId) {
          this._safeCallback('onPresenceUpdate', payload);
        }
      });

      socket.on('v2:room_closed', (payload) => {
        if (!this._isCurrentSession(seq)) {
          return;
        }
        if (payload && payload.roomId === this.currentRoomId) {
          const closedInfo = {
            roomId: payload.roomId,
            reason: payload.reason || 'ADMIN_CLOSED',
          };
          this.stop();
          this._notifyModeChange('closed');
          this._safeCallback('onRoomClosed', closedInfo);
        }
      });

      socket.on('disconnect', (reason) => {
        if (!this._isCurrentSession(seq)) {
          return;
        }
        this.isSocketJoined = false;

        // 明示的なクライアント切断でない場合は通信切断として扱う
        if (reason !== 'io client disconnect') {
          this._markDisconnected('リアルタイム接続が切断されました');
        }
      });

      socket.on('connect_error', () => {
        if (!this._isCurrentSession(seq)) {
          return;
        }
        this.isSocketJoined = false;

        // ブラウザ自体がオフライン、または一度リアルタイム接続した後の切断は切断状態として通知
        if (
          (global.navigator && global.navigator.onLine === false) ||
          this.hasConnectedSocketOnce
        ) {
          this._markDisconnected('サーバーへの再接続を試行しています');
          return;
        }

        // 初回接続から WebSocket が使えない環境（Vercel Serverless 等）は
        // 静かに 3 秒間隔の DB 差分ポーリングモードへフォールバックする
        if (this.pollingTimerId === null) {
          this._startPolling(seq, true);
        }
      });
    }

    /**
     * 接続済みソケットでサーバーへ v2:join を送信し、ルーム購読の認可を受ける
     * @param {number} seq
     */
    _joinSocketRoom(seq) {
      if (!this.socket || !this.socket.connected || !this._isCurrentSession(seq)) {
        return;
      }

      const wasDisconnected = this.isDisconnected;
      let settled = false;

      const timeoutId = global.setTimeout(() => {
        if (settled || !this._isCurrentSession(seq)) {
          return;
        }
        settled = true;
        this.isSocketJoined = false;
        this._startPolling(seq, true);
      }, SOCKET_ACK_TIMEOUT_MS);

      this.socket.emit(
        'v2:join',
        {
          roomId: this.currentRoomId,
          tabId: this.currentTabId,
          seatToken: this.currentSeatToken,
        },
        (response) => {
          if (settled || !this._isCurrentSession(seq)) {
            return;
          }
          settled = true;
          global.clearTimeout(timeoutId);

          if (response && response.ok && response.data) {
            this.isSocketJoined = true;
            this.isDisconnected = false;
            this._stopPolling();
            this._notifyModeChange('realtime');

            if (response.data.room) {
              this._safeCallback('onPresenceUpdate', {
                roomId: response.data.room.id,
                activeSeats: response.data.room.activeSeats,
                maxSeats: response.data.room.maxSeats,
                expiresAt: response.data.room.expiresAt,
              });
            }

            // 切断からの再接続時は main.js 側で resumeRoom（最新20件履歴再読み込み）を実行させる
            if (wasDisconnected) {
              this._safeCallback('onReconnect');
            }
            return;
          }

          // 認可失敗・ルーム終了時の処理
          const errCode = response?.error?.code || 'INTERNAL_SERVER_ERROR';
          const errMsg =
            response?.error?.message ||
            'ルームへの接続認可に失敗しました。';

          if (errCode === 'ROOM_CLOSED' || errCode === 'ROOM_NOT_FOUND') {
            const roomId = this.currentRoomId;
            this.stop();
            this._notifyModeChange('closed');
            this._safeCallback('onRoomClosed', {
              roomId,
              reason: 'EXPIRED',
            });
            return;
          }

          if (errCode === 'SEAT_INVALID' || errCode === 'UNAUTHORIZED') {
            this.stop();
            this._safeCallback(
              'onSeatInvalid',
              new global.ChatV2ApiError(errMsg, 403, errCode)
            );
            return;
          }

          // 一時的な DB 障害等はポーリングへフォールバックして回復を待つ
          this.isSocketJoined = false;
          this._startPolling(seq, true);
        }
      );
    }

    /**
     * Socket.IO（v2:send）でメッセージを送信し、Ack の保存済みメッセージを返す
     * @param {string} username
     * @param {string} comment
     * @returns {Promise<object>}
     */
    _sendViaSocket(username, comment) {
      return new Promise((resolve, reject) => {
        if (!this.socket || !this.socket.connected) {
          reject(
            new global.ChatV2ApiError(
              '通信が切断されています。再接続後に再度お試しください。',
              0,
              'NETWORK_ERROR'
            )
          );
          return;
        }

        let settled = false;
        const timeoutId = global.setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          reject(
            new global.ChatV2ApiError(
              'メッセージ送信がタイムアウトしました。履歴を確認してから再度お試しください。',
              0,
              'NETWORK_ERROR'
            )
          );
        }, SOCKET_ACK_TIMEOUT_MS);

        this.socket.emit(
          'v2:send',
          {
            roomId: this.currentRoomId,
            tabId: this.currentTabId,
            seatToken: this.currentSeatToken,
            username,
            comment,
          },
          (response) => {
            if (settled) {
              return;
            }
            settled = true;
            global.clearTimeout(timeoutId);

            if (response && response.ok && response.data && response.data.message) {
              resolve(response.data.message);
              return;
            }

            const errCode = response?.error?.code || 'INTERNAL_SERVER_ERROR';
            const errMsg =
              response?.error?.message ||
              'メッセージの送信に失敗しました。';
            const status = this._mapSocketErrorCodeToStatus(errCode);

            reject(new global.ChatV2ApiError(errMsg, status, errCode));
          }
        );
      });
    }

    /**
     * Socket.IO クライアントを安全に破棄する
     */
    _destroySocket() {
      if (!this.socket) {
        return;
      }
      try {
        this.socket.removeAllListeners();
        this.socket.disconnect();
      } catch {
        // 破棄時例外は無視
      }
      this.socket = null;
      this.isSocketJoined = false;
    }

    // ------------------------------------------------------------------------
    // DB 差分ポーリング（Vercel Serverless 自動フォールバック）
    // ------------------------------------------------------------------------

    /**
     * 3 秒間隔の差分ポーリングを開始する
     * @param {number} seq
     * @param {boolean} pollImmediately
     */
    _startPolling(seq, pollImmediately) {
      if (!this._isCurrentSession(seq)) {
        return;
      }

      this._stopPolling();
      this._notifyModeChange('polling');

      if (pollImmediately) {
        void this._pollOnce(seq);
      }

      this.pollingTimerId = global.setInterval(() => {
        if (!this._isCurrentSession(seq)) {
          this._stopPolling();
          return;
        }
        void this._pollOnce(seq);
      }, POLLING_INTERVAL_MS);
    }

    /**
     * 差分ポーリングタイマーを停止する
     */
    _stopPolling() {
      if (this.pollingTimerId !== null) {
        global.clearInterval(this.pollingTimerId);
        this.pollingTimerId = null;
      }
      this.isPollingInFlight = false;
    }

    /**
     * 1 回分の差分メッセージ取得を実行する
     * @param {number} seq
     */
    async _pollOnce(seq) {
      if (
        !this._isCurrentSession(seq) ||
        this.isPollingInFlight ||
        !this.currentRoomId ||
        !this.currentTabId ||
        !this.currentSeatToken
      ) {
        return;
      }

      if (global.navigator && global.navigator.onLine === false) {
        this._markDisconnected('ネットワークがオフラインです');
        return;
      }

      this.isPollingInFlight = true;
      const roomId = this.currentRoomId;
      const afterId =
        this.stateStore.lastMessageId > 0 ? this.stateStore.lastMessageId : null;

      try {
        const data = await this.apiClient.fetchMessages(
          roomId,
          this.currentTabId,
          this.currentSeatToken,
          afterId
        );

        if (!this._isCurrentSession(seq)) {
          return;
        }

        // 切断状態からポーリング疎通が回復した場合は復帰処理（履歴再読込）を通知
        if (this.isDisconnected) {
          this.isDisconnected = false;
          this._notifyModeChange('polling');
          this._safeCallback('onReconnect');
          return;
        }

        this._notifyModeChange('polling');

        if (data) {
          this._safeCallback('onPresenceUpdate', {
            roomId,
            activeSeats: data.activeSeats,
            maxSeats: data.maxSeats,
            expiresAt: data.expiresAt,
          });

          if (Array.isArray(data.messages)) {
            for (const msg of data.messages) {
              if (msg && msg.roomId === roomId) {
                this._safeCallback('onMessage', msg);
              }
            }
          }
        }
      } catch (error) {
        if (!this._isCurrentSession(seq)) {
          return;
        }

        if (error instanceof global.ChatV2ApiError) {
          if (error.isRoomClosedError()) {
            this.stop();
            this._notifyModeChange('closed');
            this._safeCallback('onRoomClosed', {
              roomId,
              reason: 'EXPIRED',
            });
            return;
          }

          if (error.isSeatInvalidError()) {
            this.stop();
            this._safeCallback('onSeatInvalid', error);
            return;
          }
        }

        // ネットワーク断・503 等の一時障害は切断状態として投稿を停止し、次の周期で復帰を待つ
        this._markDisconnected('サーバーとの通信が一時的に切断されました');
      } finally {
        this.isPollingInFlight = false;
      }
    }

    // ------------------------------------------------------------------------
    // ブラウザのオンライン／オフライン検知・ヘルパー
    // ------------------------------------------------------------------------

    _handleBrowserOffline() {
      if (!this.isActive) {
        return;
      }
      this.isSocketJoined = false;
      this._markDisconnected('ネットワークがオフラインになりました');
    }

    _handleBrowserOnline() {
      if (!this.isActive) {
        return;
      }
      this.reconnectNow();
    }

    /**
     * 切断状態へ遷移させ、重複通知を防ぎつつ main.js へ通知する
     * @param {string} reason
     */
    _markDisconnected(reason) {
      if (this.isDisconnected) {
        return;
      }
      this.isDisconnected = true;
      this._notifyModeChange('offline');
      this._safeCallback('onDisconnect', reason);
    }

    /**
     * 接続モード変更を stateStore と main.js へ通知する
     * @param {'connecting'|'realtime'|'polling'|'offline'|'closed'} mode
     */
    _notifyModeChange(mode) {
      if (this.stateStore) {
        this.stateStore.connectionMode = mode;
      }
      this._safeCallback('onModeChange', mode);
    }

    /**
     * 対象セッション世代が現在も有効か判定する
     * @param {number} seq
     * @returns {boolean}
     */
    _isCurrentSession(seq) {
      return this.isActive && this.sessionSeq === seq;
    }

    /**
     * Socket エラーコードを相当する HTTP ステータスへ変換する
     * @param {string} code
     * @returns {number}
     */
    _mapSocketErrorCodeToStatus(code) {
      switch (code) {
        case 'BAD_REQUEST':
          return 400;
        case 'UNAUTHORIZED':
          return 401;
        case 'SEAT_INVALID':
          return 403;
        case 'ROOM_NOT_FOUND':
          return 404;
        case 'ROOM_FULL':
          return 409;
        case 'ROOM_CLOSED':
          return 410;
        case 'UNPROCESSABLE_ENTITY':
          return 422;
        case 'SERVICE_UNAVAILABLE':
          return 503;
        default:
          return 500;
      }
    }

    /**
     * コールバックを安全に呼び出す
     * @param {string} name
     * @param {...any} args
     */
    _safeCallback(name, ...args) {
      const fn = this.callbacks && this.callbacks[name];
      if (typeof fn === 'function') {
        try {
          fn(...args);
        } catch (error) {
          console.error(`[ChatV2RealtimeClient] ${name} callback error:`, error);
        }
      }
    }
  }

  global.ChatV2RealtimeClient = ChatV2RealtimeClient;
})(window);