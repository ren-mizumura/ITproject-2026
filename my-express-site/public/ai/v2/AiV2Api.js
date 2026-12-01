/**
 * ============================================================================
 * AI対話アプリ V2 フロントエンド API クライアント
 * 配置先: my-express-site/public/ai/v2/AiV2Api.js
 *
 * 役割:
 *   V1 の AiApi.js の設計パターンを踏襲し、
 *   Fetch API を用いた /api/v2/ai 配下への非同期通信と、
 *   統一エラーレスポンス（{ error: { code, message } }）の解析をカプセル化する。
 *
 * 利用方法:
 *   public/ai/v2/main.js から ES Module としてインポートして使用する。
 *   import { AiV2Api, AiV2ApiError } from './AiV2Api.js';
 * ============================================================================
 */

/**
 * API レスポンスエラーおよび通信エラーを構造化して扱うカスタム例外クラス
 * フロントエンド側で HTTP ステータス（例: 404 NOT_FOUND 時の自動再同期）を
 * 判定できるよう status と code を保持する。
 */
export class AiV2ApiError extends Error {
  /**
   * @param {string} message 画面に表示可能なエラーメッセージ
   * @param {number} [status=0] HTTP ステータスコード（ネットワークエラー時は 0）
   * @param {string} [code='UNKNOWN_ERROR'] サーバー返却エラーコード
   */
  constructor(message, status = 0, code = 'UNKNOWN_ERROR') {
    super(message);
    this.name = 'AiV2ApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * AI 対話チャット V2 API（/api/v2/ai）と通信するクライアントクラス
 */
export class AiV2Api {
  /**
   * @param {string} [baseUrl='/api/v2/ai'] API のベース URL
   */
  constructor(baseUrl = '/api/v2/ai') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /**
   * 共通の Fetch 実行およびレスポンス検証処理
   *
   * @private
   * @param {string} path ベース URL 以降のパス（例: '/conversations'）
   * @param {RequestInit} [options={}] fetch オプション
   * @returns {Promise<any>} レスポンス JSON の data プロパティ（204 の場合は undefined）
   * @throws {AiV2ApiError} 通信失敗・HTTP エラー・レスポンス不正時
   */
  async _request(path, options = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      Accept: 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    };

    let response;
    try {
      response = await fetch(url, {
        ...options,
        headers,
      });
    } catch (_networkError) {
      // オフライン・サーバーダウン・接続拒否などのネットワーク例外
      throw new AiV2ApiError(
        '通信エラーが発生しました。接続状態を確認してください',
        0,
        'NETWORK_ERROR'
      );
    }

    // 204 No Content（会話削除成功時など）はボディが空のためそのまま終了
    if (response.status === 204) {
      return undefined;
    }

    // JSON ボディの解析を試みる（プロキシ障害等で HTML 等が返るケースも想定）
    let payload = null;
    try {
      payload = await response.json();
    } catch (_parseError) {
      payload = null;
    }

    // HTTP エラー（4xx / 5xx）の処理
    if (!response.ok) {
      const serverMessage = payload?.error?.message;
      const serverCode = payload?.error?.code || 'HTTP_ERROR';
      const fallbackMessage =
        response.status >= 500
          ? 'サーバーでエラーが発生しました。時間をおいて再度お試しください'
          : 'リクエストの処理に失敗しました';

      throw new AiV2ApiError(
        typeof serverMessage === 'string' && serverMessage.trim().length > 0
          ? serverMessage
          : fallbackMessage,
        response.status,
        serverCode
      );
    }

    // 正常ステータスだが期待する { data } 形式でない場合の防御チェック
    if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'data')) {
      throw new AiV2ApiError(
        'サーバーからの応答形式が正しくありません',
        response.status,
        'INVALID_RESPONSE'
      );
    }

    return payload.data;
  }

  /**
   * 保存済みの会話一覧を最終更新日時降順で取得する
   * GET /api/v2/ai/conversations
   *
   * @returns {Promise<Array<{
   *   id: number,
   *   title: string,
   *   created_at: string,
   *   updated_at: string
   * }>>}
   */
  async fetchConversations() {
    const data = await this._request('/conversations', {
      method: 'GET',
    });
    return Array.isArray(data) ? data : [];
  }

  /**
   * 手動タイトルを指定して新しい会話を作成する
   * POST /api/v2/ai/conversations
   *
   * @param {string} title 会話タイトル（1〜100文字）
   * @returns {Promise<{
   *   id: number,
   *   title: string,
   *   created_at: string,
   *   updated_at: string
   * }>}
   */
  async createConversation(title) {
    return this._request('/conversations', {
      method: 'POST',
      body: JSON.stringify({ title }),
    });
  }

  /**
   * 指定された会話および紐づくメッセージ履歴を削除する
   * DELETE /api/v2/ai/conversations/:conversationId
   *
   * @param {number | string} conversationId 削除対象の会話 ID
   * @returns {Promise<void>}
   */
  async deleteConversation(conversationId) {
    const encodedId = encodeURIComponent(String(conversationId));
    await this._request(`/conversations/${encodedId}`, {
      method: 'DELETE',
    });
  }

  /**
   * 指定された会話の情報およびメッセージ履歴一覧（時系列昇順）を取得する
   * GET /api/v2/ai/conversations/:conversationId/messages
   *
   * @param {number | string} conversationId 取得対象の会話 ID
   * @returns {Promise<{
   *   conversation: {
   *     id: number,
   *     title: string,
   *     created_at: string,
   *     updated_at: string
   *   },
   *   messages: Array<{
   *     id: number,
   *     conversation_id: number,
   *     role: 'user' | 'model',
   *     content: string,
   *     created_at: string
   *   }>
   * }>}
   */
  async fetchMessages(conversationId) {
    const encodedId = encodeURIComponent(String(conversationId));
    const data = await this._request(`/conversations/${encodedId}/messages`, {
      method: 'GET',
    });

    return {
      conversation: data?.conversation ?? null,
      messages: Array.isArray(data?.messages) ? data.messages : [],
    };
  }

  /**
   * 指定された会話へ質問を送信し、Gemini AI の回答を取得・永続化する
   * POST /api/v2/ai/conversations/:conversationId/messages
   *
   * @param {number | string} conversationId 送信先の会話 ID
   * @param {string} message ユーザーが入力した質問テキスト（1〜2000文字）
   * @returns {Promise<{
   *   conversation: {
   *     id: number,
   *     title: string,
   *     created_at: string,
   *     updated_at: string
   *   },
   *   userMessage: {
   *     id: number,
   *     conversation_id: number,
   *     role: 'user',
   *     content: string,
   *     created_at: string
   *   },
   *   assistantMessage: {
   *     id: number,
   *     conversation_id: number,
   *     role: 'model',
   *     content: string,
   *     created_at: string
   *   }
   * }>}
   */
  async sendMessage(conversationId, message) {
    const encodedId = encodeURIComponent(String(conversationId));
    return this._request(`/conversations/${encodedId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
  }
}

export default AiV2Api;