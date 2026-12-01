/**
 * ============================================================================
 * AI質問機能 サービス層（Gemini API 連携）
 * 配置先: my-express-site/src/apps/ai/aiService.ts
 *
 * 役割:
 *   @google/genai 公式 SDK を用いて Gemini AI（gemini-3.5-flash-lite）へ
 *   会話履歴と質問を送信し、回答テキストを生成して返却する。
 *   タイムアウト制御およびエラー種別に応じたカスタムエラーへの正規化を担う。
 * ============================================================================
 */

import { GoogleGenAI } from '@google/genai';
import type { AiMessage } from './aiModel.js';

/**
 * デフォルトで使用する Gemini モデル名
 * 環境変数 GEMINI_MODEL が設定されている場合はそちらを優先する
 */
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

/**
 * Gemini API 呼び出しのタイムアウト時間（ミリ秒）
 * Vercel Serverless Functions の実行時間上限を考慮して 25 秒に設定
 */
const API_TIMEOUT_MS = 25_000;

/**
 * AI の振る舞いを定義するシステム指示
 */
const SYSTEM_INSTRUCTION =
  'あなたは親切で分かりやすいAIアシスタントです。ユーザーの言語（主に日本語）に合わせて簡潔かつ正確に回答してください。説明を整理する際は、見出し・箇条書き・太字・コードブロックなどの Markdown 記法を適切に活用してください。';

/**
 * Controller 側で統一エラーレスポンスへ変換するためのエラーコード型
 */
export type AiServiceErrorCode =
  | 'INTERNAL_SERVER_ERROR'
  | 'RATE_LIMITED'
  | 'AI_SERVICE_ERROR'
  | 'GATEWAY_TIMEOUT';

/**
 * Gemini API 連携時に発生する業務・外部通信エラーを表すカスタム例外クラス
 */
export class AiServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: AiServiceErrorCode;

  constructor(statusCode: number, code: AiServiceErrorCode, message: string) {
    super(message);
    this.name = 'AiServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * 環境変数から API キーを取得し、GoogleGenAI クライアントを生成する
 *
 * 設計方針:
 *   アプリ起動時ではなくリクエスト処理時にチェックすることで、
 *   GEMINI_API_KEY 未設定時でも既存の TODO 機能に影響を与えないようにする。
 */
const createGeminiClient = (): GoogleGenAI => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (!apiKey) {
    console.error('[aiService] 環境変数 GEMINI_API_KEY が設定されていません');
    throw new AiServiceError(
      500,
      'INTERNAL_SERVER_ERROR',
      'AI機能の設定に問題があります。管理者へお問い合わせください'
    );
  }

  return new GoogleGenAI({ apiKey });
};

/**
 * 発生した例外がレート制限（429 / RESOURCE_EXHAUSTED）かどうかを判定する
 */
const isRateLimitError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const errObj = error as { status?: unknown; code?: unknown; message?: unknown };
  if (errObj.status === 429 || errObj.code === 429) {
    return true;
  }

  if (typeof errObj.message === 'string') {
    const upperMsg = errObj.message.toUpperCase();
    return upperMsg.includes('429') || upperMsg.includes('RESOURCE_EXHAUSTED');
  }

  return false;
};

/**
 * 過去の会話履歴と最新のユーザー質問から、Gemini API による回答を生成する
 *
 * @param history Neon から取得した直近の会話履歴（時系列昇順）
 * @param userMessage 今回ユーザーが送信した質問本文（トリム済み）
 * @returns AI が生成した Markdown 形式の回答テキスト
 * @throws {AiServiceError} 設定不備・タイムアウト・レート制限・API通信異常時
 */
export const generateReply = async (
  history: AiMessage[],
  userMessage: string
): Promise<string> => {
  const ai = createGeminiClient();
  const modelName = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;

  // 過去の会話履歴と今回のユーザー発言を @google/genai の contents 形式に変換
  const contents = [
    ...history.map((msg) => ({
      role: msg.role,
      parts: [{ text: msg.content }],
    })),
    {
      role: 'user' as const,
      parts: [{ text: userMessage }],
    },
  ];

  // タイムアウト制御用のタイマーと AbortController を準備
  const abortController = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      abortController.abort();
      reject(
        new AiServiceError(
          504,
          'GATEWAY_TIMEOUT',
          'AIの応答がタイムアウトしました。再度お試しください'
        )
      );
    }, API_TIMEOUT_MS);
  });

  try {
    const apiPromise = ai.models.generateContent({
      model: modelName,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        abortSignal: abortController.signal,
      },
    });

    const response = await Promise.race([apiPromise, timeoutPromise]);
    const replyText = response.text?.trim();

    // 回答が空文字だった場合は異常応答として扱う
    if (!replyText) {
      console.error('[aiService] Gemini API から空の応答が返却されました');
      throw new AiServiceError(
        502,
        'AI_SERVICE_ERROR',
        'AIからの回答取得に失敗しました。再度お試しください'
      );
    }

    return replyText;
  } catch (error) {
    // すでに AiServiceError として生成済みの場合はそのまま上位へ送出
    if (error instanceof AiServiceError) {
      throw error;
    }

    // AbortController による中断をタイムアウトとして正規化
    if (error instanceof Error && error.name === 'AbortError') {
      throw new AiServiceError(
        504,
        'GATEWAY_TIMEOUT',
        'AIの応答がタイムアウトしました。再度お試しください'
      );
    }

    // レート制限エラーの判定
    if (isRateLimitError(error)) {
      console.warn('[aiService] Gemini API のレート制限に到達しました:', error);
      throw new AiServiceError(
        429,
        'RATE_LIMITED',
        'リクエストが集中しています。少し時間をおいて再試行してください'
      );
    }

    // その他の通信失敗・APIエラーは詳細をログのみに出力し、安全なメッセージを返す
    console.error('[aiService] Gemini API 呼び出し中にエラーが発生しました:', error);
    throw new AiServiceError(
      502,
      'AI_SERVICE_ERROR',
      'AIからの回答取得に失敗しました。再度お試しください'
    );
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
};