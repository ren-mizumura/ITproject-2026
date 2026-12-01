/**
 * ============================================================================
 * AI質問機能 フロントエンド API クライアント
 * 配置先: my-express-site/public/ai/AiApi.js
 *
 * 役割:
 *   既存の TodoApi.js の設計パターンを踏襲し、
 *   Fetch API を用いた /api/v1/ai 配下への非同期通信と、
 *   統一エラーレスポンス（{ error: { code, message } }）の解析をカプセル化する。
 *
 * 利用方法:
 *   public/ai/main.js から ES Module としてインポートして使用する。
 *   import { AiApi } from './AiApi.js';
 * ============================================================================
 */

/**
 * API レスポンスエラーおよび通信エラーを構造化して扱うカスタム例外クラス
 */
export class AiApiError extends Error {
  /**
   * @param {string} message 画面に表示可能なエラーメッセージ
   * @param {number} [status=0] HTTP ステータスコード（ネットワークエラー時は 0）
   * @param {string} [code='UNKNOWN_ERROR'] サーバー返却エラーコード
   */
  constructor(message, status = 0, code = 'UNKNOWN_ERROR') {
    super(message);
    this.name = 'AiApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * AI 質問チャット API（/api/v1/ai）と通信するクライアントクラス
 */
export class AiApi {
  /**
   * @param {string} [baseUrl='/api/v1/ai'] API のベース URL
   */
  constructor(baseUrl = '/api/v1/ai') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /**
   * 共通の Fetch 実行およびレスポンス検証処理
   *
   * @private
   * @param {string} path ベース URL 以降のパス（例: '/messages'）
   * @param {RequestInit} [options={}] fetch オプション
   * @returns {Promise<any>} レスポンス JSON の data プロパティ（204 の場合は undefined）
   * @throws {AiApiError} 通信失敗・HTTPエラー・レスポンス不正時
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
      throw new AiApiError(
        '通信エラーが発生しました。接続状態を確認してください',
        0,
        'NETWORK_ERROR'
      );
    }

    // 204 No Content（削除成功時など）はボディが空のためそのまま終了
    if (response.status === 204) {
      return undefined;
    }

    // JSON ボディの解析を試みる（サーバー障害等で HTML 等が返るケースも想定）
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

      throw new AiApiError(
        typeof serverMessage === 'string' && serverMessage.trim().length > 0
          ? serverMessage
          : fallbackMessage,
        response.status,
        serverCode
      );
    }

    // 正常ステータスだが期待する { data } 形式でない場合の防御チェック
    if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'data')) {
      throw new AiApiError(
        'サーバーからの応答形式が正しくありません',
        response.status,
        'INVALID_RESPONSE'
      );
    }

    return payload.data;
  }

  /**
   * 会話履歴一覧を時系列昇順で取得する
   * GET /api/v1/ai/messages
   *
   * @returns {Promise<Array<{ id: number, role: 'user' | 'model', content: string, created_at: string }>>}
   */
  async fetchMessages() {
    const data = await this._request('/messages', {
      method: 'GET',
    });
    return Array.isArray(data) ? data : [];
  }

  /**
   * 質問を送信し、Gemini AI の回答を取得・永続化する
   * POST /api/v1/ai/messages
   *
   * @param {string} message ユーザーが入力した質問テキスト
   * @returns {Promise<{
   *   userMessage: { id: number, role: 'user', content: string, created_at: string },
   *   assistantMessage: { id: number, role: 'model', content: string, created_at: string }
   * }>}
   */
  async sendMessage(message) {
    return this._request('/messages', {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
  }

  /**
   * 会話履歴を全件削除（リセット）する
   * DELETE /api/v1/ai/messages
   *
   * @returns {Promise<void>}
   */
  async clearMessages() {
    await this._request('/messages', {
      method: 'DELETE',
    });
  }
}

export default AiApi;