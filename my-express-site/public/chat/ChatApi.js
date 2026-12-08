/**
 * ============================================================================
 * リアルタイムチャット機能 フロントエンド API 通信層
 * 配置先: my-express-site/public/chat/ChatApi.js
 *
 * 役割:
 *   - /api/v1/chat 配下の REST API 呼び出しを隠蔽する
 *   - HTTP ステータスコードとサーバーエラーコードを保持する ChatApiError を送出
 *   - ページ離脱時は navigator.sendBeacon（フォールバック: fetch keepalive）で確実に通知
 * ============================================================================
 */

(function (global) {
    'use strict';
  
    const API_BASE_URL = '/api/v1/chat';
  
    /**
     * API 通信エラーを構造化して扱うカスタムエラークラス
     */
    class ChatApiError extends Error {
      /**
       * @param {string} message ユーザー表示向けエラーメッセージ
       * @param {number} status HTTP ステータスコード（ネットワーク断時は 0）
       * @param {string} code サーバー定義のエラーコード
       */
      constructor(message, status = 0, code = 'NETWORK_ERROR') {
        super(message);
        this.name = 'ChatApiError';
        this.status = status;
        this.code = code;
      }
    }
  
    /**
     * Fetch レスポンスを解析し、失敗時は ChatApiError をスローする共通ヘルパー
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
        const errorCode =
          payload && payload.error && typeof payload.error.code === 'string'
            ? payload.error.code
            : 'HTTP_ERROR';
        const errorMessage =
          payload && payload.error && typeof payload.error.message === 'string'
            ? payload.error.message
            : `通信エラーが発生しました（ステータス: ${response.status}）`;
  
        throw new ChatApiError(errorMessage, response.status, errorCode);
      }
  
      return payload && typeof payload === 'object' ? payload.data : null;
    }
  
    /**
     * ネットワーク例外を統一的な ChatApiError へ変換して Fetch を実行する
     * @param {string} url
     * @param {RequestInit} options
     * @returns {Promise<any>}
     */
    async function requestJson(url, options) {
      let response;
      try {
        response = await fetch(url, options);
      } catch {
        throw new ChatApiError(
          '通信エラーが発生しました。ネットワーク接続を確認してください。',
          0,
          'NETWORK_ERROR'
        );
      }
  
      return parseJsonResponse(response);
    }
  
    /**
     * チャット REST API クライアントクラス
     */
    class ChatApi {
      /**
       * ルームへ入室し、最新20件のメッセージ履歴と現在の参加者数を取得する
       * 満席（5名到達済み）の場合は status=409, code='ROOM_FULL' の ChatApiError をスローする
       * @param {string} sessionId
       * @returns {Promise<{ joined: boolean, activeCount: number, maxCapacity: number, messages: Array }>}
       */
      async joinRoom(sessionId) {
        return requestJson(`${API_BASE_URL}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
      }
  
      /**
       * メッセージ履歴（afterId 未指定時は最新20件、指定時は差分）と現在参加者数を取得する
       * @param {number|null} [afterId=null]
       * @returns {Promise<{ activeCount: number, maxCapacity: number, messages: Array }>}
       */
      async fetchMessages(afterId = null) {
        const query =
          typeof afterId === 'number' && Number.isInteger(afterId) && afterId > 0
            ? `?afterId=${encodeURIComponent(String(afterId))}`
            : '';
  
        return requestJson(`${API_BASE_URL}/messages${query}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        });
      }
  
      /**
       * 新しいメッセージを投稿する
       * @param {string} sessionId
       * @param {string} username
       * @param {string} comment
       * @returns {Promise<{ id: number, username: string, comment: string, created_at: string }>}
       */
      async sendMessage(sessionId, username, comment) {
        return requestJson(`${API_BASE_URL}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, username, comment }),
        });
      }
  
      /**
       * アクティブセッションの生存通知（Heartbeat）を送信する
       * @param {string} sessionId
       * @returns {Promise<{ activeCount: number, maxCapacity: number }>}
       */
      async sendHeartbeat(sessionId) {
        return requestJson(`${API_BASE_URL}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
      }
  
      /**
       * ルーム離脱通知を送信する（タブ閉じ・ページ遷移時の確実な枠解放用）
       * @param {string} sessionId
       */
      leaveRoom(sessionId) {
        if (!sessionId) {
          return;
        }
  
        const url = `${API_BASE_URL}/leave`;
        const payload = JSON.stringify({ sessionId });
  
        // ブラウザ遷移時にもキャンセルされにくい sendBeacon を優先使用
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          try {
            const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' });
            const queued = navigator.sendBeacon(url, blob);
            if (queued) {
              return;
            }
          } catch {
            // sendBeacon 失敗時は下の fetch keepalive にフォールバック
          }
        }
  
        try {
          fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true,
          }).catch(() => {
            // ページ離脱時の通信失敗は無視（サーバー側タイムアウトで自動解放される）
          });
        } catch {
          // 離脱時の例外は握りつぶす
        }
      }
    }
  
    global.ChatApi = ChatApi;
    global.ChatApiError = ChatApiError;
  })(window);