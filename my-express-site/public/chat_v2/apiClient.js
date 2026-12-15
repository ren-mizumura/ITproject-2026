/**
 * ============================================================================
 * リアルタイムチャット V2 フロントエンド：REST API 通信層
 * 配置先: my-express-site/public/chat_v2/apiClient.js
 *
 * 役割:
 * - /api/v2/chat 配下のすべての REST API 呼び出しを隠蔽する
 * - HTTP ステータス・サーバーエラーコード・ロック待機秒数を保持する ChatV2ApiError を送出
 * - パスワードおよび seatToken を URL クエリに含めず、リクエストボディまたはヘッダーで安全に送信
 *
 * 公開オブジェクト:
 * - window.ChatV2ApiError
 * - window.ChatV2ApiClient
 * ============================================================================
 */

(function (global) {
  'use strict';

  /** V2 REST API のベースパス */
  const API_BASE_URL = '/api/v2/chat';

  /**
   * API 通信・業務エラーを構造化して扱うカスタムエラークラス
   */
  class ChatV2ApiError extends Error {
    /**
     * @param {string} message ユーザー表示向け日本語エラーメッセージ
     * @param {number} [status=0] HTTP ステータスコード（ネットワーク断時は 0）
     * @param {string} [code='NETWORK_ERROR'] サーバー定義のエラーコード
     * @param {number|null} [retryAfterSeconds=null] 429 ロック時の待機秒数
     */
    constructor(
      message,
      status = 0,
      code = 'NETWORK_ERROR',
      retryAfterSeconds = null
    ) {
      super(message);
      this.name = 'ChatV2ApiError';
      this.status = status;
      this.code = code;
      this.retryAfterSeconds = retryAfterSeconds;
    }

    /**
     * ネットワーク切断やサーバー一時到達不能を示すエラーか判定する
     * @returns {boolean}
     */
    isNetworkError() {
      return this.status === 0 || this.code === 'NETWORK_ERROR';
    }

    /**
     * 対象ルームが終了済み（410 ROOM_CLOSED）または存在しない（404）か判定する
     * @returns {boolean}
     */
    isRoomClosedError() {
      return (
        this.status === 410 ||
        this.code === 'ROOM_CLOSED' ||
        this.code === 'ROOM_NOT_FOUND'
      );
    }

    /**
     * 席が無効または未認証（401 / 403 SEAT_INVALID）か判定する
     * @returns {boolean}
     */
    isSeatInvalidError() {
      return this.code === 'SEAT_INVALID' || this.code === 'UNAUTHORIZED';
    }
  }

  /**
   * Fetch レスポンスを解析し、失敗時は ChatV2ApiError を送出する共通ヘルパー
   * @param {Response} response
   * @returns {Promise<any>}
   */
  async function parseJsonResponse(response) {
    if (response.status === 204) {
      return null;
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const errorObj =
        payload && typeof payload === 'object' && payload.error
          ? payload.error
          : null;

      const errorCode =
        errorObj && typeof errorObj.code === 'string'
          ? errorObj.code
          : 'HTTP_ERROR';

      const errorMessage =
        errorObj && typeof errorObj.message === 'string'
          ? errorObj.message
          : `通信エラーが発生しました（ステータス: ${response.status}）`;

      // 429 ロック時の待機秒数（ボディ優先、なければ Retry-After ヘッダーから取得）
      let retryAfterSeconds = null;
      if (
        errorObj &&
        typeof errorObj.retryAfterSeconds === 'number' &&
        Number.isFinite(errorObj.retryAfterSeconds)
      ) {
        retryAfterSeconds = errorObj.retryAfterSeconds;
      } else {
        const headerRetryAfter = response.headers.get('Retry-After');
        if (headerRetryAfter) {
          const parsedRetry = Number(headerRetryAfter);
          if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
            retryAfterSeconds = parsedRetry;
          }
        }
      }

      throw new ChatV2ApiError(
        errorMessage,
        response.status,
        errorCode,
        retryAfterSeconds
      );
    }

    return payload && typeof payload === 'object' ? payload.data : null;
  }

  /**
   * ネットワーク例外を統一的な ChatV2ApiError へ変換して Fetch を実行する
   * @param {string} url
   * @param {RequestInit} options
   * @returns {Promise<any>}
   */
  async function requestJson(url, options) {
    let response;
    try {
      response = await fetch(url, options);
    } catch {
      throw new ChatV2ApiError(
        'サーバーと通信できませんでした。ネットワーク接続を確認してください。',
        0,
        'NETWORK_ERROR'
      );
    }

    return parseJsonResponse(response);
  }

  /**
   * リアルタイムチャット V2 REST API クライアントクラス
   */
  class ChatV2ApiClient {
    /**
     * 開催中のルーム一覧を取得する（期限切れルームはサーバー側で自動除外される）
     * @returns {Promise<{
     *   activeRoomCount: number,
     *   maxRooms: number,
     *   maxSeatsPerRoom: number,
     *   serverTime: string,
     *   rooms: Array<object>
     * }>}
     */
    async fetchRooms() {
      return requestJson(`${API_BASE_URL}/rooms`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
    }

    /**
     * 新しいルームを作成する（最大5部屋制限・原子的排他制御）
     * @param {{ name: string, password: string, durationMinutes: number }} params
     * @returns {Promise<{ room: object }>}
     */
    async createRoom({ name, password, durationMinutes }) {
      return requestJson(`${API_BASE_URL}/rooms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          name,
          password,
          durationMinutes,
        }),
      });
    }

    /**
     * パスワードを送信してルームへ入室し、席トークンと最新20件の履歴を取得する
     * @param {string} roomId
     * @param {string} tabId
     * @param {string} password
     * @returns {Promise<{ room: object, seatToken: string, reusedSeat: boolean, messages: Array<object> }>}
     */
    async joinRoom(roomId, tabId, password) {
      const encodedRoomId = encodeURIComponent(roomId);
      return requestJson(`${API_BASE_URL}/rooms/${encodedRoomId}/join`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          tabId,
          password,
        }),
      });
    }

    /**
     * 同一タブの有効な入室情報でルームへ復帰し、同じ席を再利用して最新20件の履歴を読み直す
     * @param {string} roomId
     * @param {string} tabId
     * @param {string} seatToken
     * @returns {Promise<{ room: object, seatToken: string, reusedSeat: boolean, messages: Array<object> }>}
     */
    async resumeRoom(roomId, tabId, seatToken) {
      const encodedRoomId = encodeURIComponent(roomId);
      return requestJson(`${API_BASE_URL}/rooms/${encodedRoomId}/resume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          tabId,
          seatToken,
        }),
      });
    }

    /**
     * 明示的退出を行い、当該タブの席を解放する
     * @param {string} roomId
     * @param {string} tabId
     * @param {string} seatToken
     * @returns {Promise<{ left: boolean, activeSeats: number, maxSeats: number }>}
     */
    async leaveRoom(roomId, tabId, seatToken) {
      const encodedRoomId = encodeURIComponent(roomId);
      return requestJson(`${API_BASE_URL}/rooms/${encodedRoomId}/leave`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          tabId,
          seatToken,
        }),
      });
    }

    /**
     * 入室中ルームの最新履歴（20件）または afterId 以降の差分メッセージを取得する
     * ※ 認証情報（tabId, seatToken）は URL クエリではなく HTTP ヘッダーで送信する
     * @param {string} roomId
     * @param {string} tabId
     * @param {string} seatToken
     * @param {number|null} [afterId=null]
     * @returns {Promise<{ activeSeats: number, maxSeats: number, expiresAt: string, messages: Array<object> }>}
     */
    async fetchMessages(roomId, tabId, seatToken, afterId = null) {
      const encodedRoomId = encodeURIComponent(roomId);
      const query =
        typeof afterId === 'number' && Number.isInteger(afterId) && afterId > 0
          ? `?afterId=${encodeURIComponent(String(afterId))}`
          : '';

      return requestJson(
        `${API_BASE_URL}/rooms/${encodedRoomId}/messages${query}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-tab-id': tabId,
            'x-seat-token': seatToken,
          },
          cache: 'no-store',
        }
      );
    }

    /**
     * 入室中ルームへメッセージを投稿する（REST フォールバック用）
     * @param {string} roomId
     * @param {string} tabId
     * @param {string} seatToken
     * @param {string} username
     * @param {string} comment
     * @returns {Promise<{ message: object }>}
     */
    async postMessage(roomId, tabId, seatToken, username, comment) {
      const encodedRoomId = encodeURIComponent(roomId);
      return requestJson(`${API_BASE_URL}/rooms/${encodedRoomId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          tabId,
          seatToken,
          username,
          comment,
        }),
      });
    }
  }

  // グローバルへ公開（他モジュールから参照）
  global.ChatV2ApiError = ChatV2ApiError;
  global.ChatV2ApiClient = ChatV2ApiClient;
})(window);