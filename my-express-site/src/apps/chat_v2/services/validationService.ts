/**
 * ============================================================================
 * リアルタイムチャット V2 サービス層：入力検証・暗号化・管理キー検証
 * 配置先: my-express-site/src/apps/chat_v2/services/validationService.ts
 *
 * 役割:
 * - ルーム作成・入室・復帰・投稿・履歴取得の各入力パラメータ検証
 * - Node.js 標準 crypto.scrypt によるパスワードハッシュ生成と
 *   crypto.timingSafeEqual によるタイミング攻撃対策付き照合
 * - UUID（roomId）および暗号学的乱数トークン（seatToken）の生成
 * - 講師用管理キー（CHAT_V2_ADMIN_KEY）の定数時間検証
 *
 * 参照関係:
 * - node:crypto
 * - ../chatV2Types.js
 * ============================================================================
 */

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import {
  CHAT_V2_COMMENT_MAX_LENGTH,
  CHAT_V2_COMMENT_MIN_LENGTH,
  CHAT_V2_DURATION_MAX_MINUTES,
  CHAT_V2_DURATION_MIN_MINUTES,
  CHAT_V2_PASSWORD_MAX_LENGTH,
  CHAT_V2_PASSWORD_MIN_LENGTH,
  CHAT_V2_ROOM_NAME_MAX_LENGTH,
  CHAT_V2_ROOM_NAME_MIN_LENGTH,
  CHAT_V2_USERNAME_MAX_LENGTH,
  CHAT_V2_USERNAME_MIN_LENGTH,
  ChatV2Error,
  PG_INT_MAX,
} from '../chatV2Types.js';

const scryptAsync = promisify(crypto.scrypt);

/** scrypt パラメータ設定 */
const SCRYPT_PREFIX = 'scrypt';
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_LENGTH = 64;

/** 各種識別子の形式チェック用正規表現 */
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAB_ID_REGEX = /^[a-zA-Z0-9_-]{16,64}$/;
const SEAT_TOKEN_REGEX = /^[a-zA-Z0-9_-]{32,128}$/;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const INTEGER_STRING_REGEX = /^-?\d+$/;

// ----------------------------------------------------------------------------
// ID・トークン生成
// ----------------------------------------------------------------------------

/**
 * 新規ルーム用の UUID を生成する
 */
export const generateRoomId = (): string => crypto.randomUUID();

/**
 * 推測不能な入室許可トークン（48 文字の 16 進文字列）を生成する
 */
export const generateSeatToken = (): string =>
  crypto.randomBytes(24).toString('hex');

// ----------------------------------------------------------------------------
// パスワードハッシュ化・照合（平文は保存・ログ出力しない）
// ----------------------------------------------------------------------------

/**
 * 平文パスワードからソルト付き scrypt ハッシュ文字列（scrypt$<saltHex>$<keyHex>）を生成する
 */
export const hashPassword = async (password: string): Promise<string> => {
  const saltHex = crypto.randomBytes(SCRYPT_SALT_BYTES).toString('hex');
  const derivedKey = (await scryptAsync(
    password,
    saltHex,
    SCRYPT_KEY_LENGTH
  )) as Buffer;
  return `${SCRYPT_PREFIX}$${saltHex}$${derivedKey.toString('hex')}`;
};

/**
 * 入力パスワードと DB 保存済みハッシュを定数時間比較で照合する
 */
export const verifyPassword = async (
  plainPassword: string,
  storedHash: string
): Promise<boolean> => {
  if (!plainPassword || !storedHash) {
    return false;
  }

  // 極端に長い文字列による scrypt 計算負荷（DoS）を防止する
  if (plainPassword.length > CHAT_V2_PASSWORD_MAX_LENGTH) {
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== SCRYPT_PREFIX) {
    return false;
  }

  const [, saltHex, keyHex] = parts;
  if (!saltHex || !keyHex) {
    return false;
  }

  const expectedKey = Buffer.from(keyHex, 'hex');
  if (expectedKey.length !== SCRYPT_KEY_LENGTH) {
    return false;
  }

  const derivedKey = (await scryptAsync(
    plainPassword,
    saltHex,
    SCRYPT_KEY_LENGTH
  )) as Buffer;

  if (derivedKey.length !== expectedKey.length) {
    return false;
  }

  return crypto.timingSafeEqual(derivedKey, expectedKey);
};

// ----------------------------------------------------------------------------
// 識別子・クエリパラメータのバリデーション
// ----------------------------------------------------------------------------

/**
 * roomId（UUID 形式）を検証し、小文字正規化して返す
 */
export const validateRoomId = (raw: unknown): string => {
  if (typeof raw !== 'string') {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'roomIdの形式が不正です');
  }
  const trimmed = raw.trim();
  if (!UUID_REGEX.test(trimmed)) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'roomIdの形式が不正です');
  }
  return trimmed.toLowerCase();
};

/**
 * tabId（タブ固有識別子）を検証する
 * @param requireAuthHeader true の場合、未指定・不正時に 401 UNAUTHORIZED を送出する
 */
export const validateTabId = (
  raw: unknown,
  requireAuthHeader: boolean = false
): string => {
  const status = requireAuthHeader ? 401 : 400;
  const code = requireAuthHeader ? 'UNAUTHORIZED' : 'BAD_REQUEST';

  if (raw === undefined || raw === null || raw === '') {
    throw new ChatV2Error(status, code, 'tabIdは必須です');
  }
  if (typeof raw !== 'string') {
    throw new ChatV2Error(status, code, 'tabIdは文字列である必要があります');
  }

  const trimmed = raw.trim();
  if (!TAB_ID_REGEX.test(trimmed)) {
    throw new ChatV2Error(status, code, 'tabIdの形式が不正です');
  }

  return trimmed;
};

/**
 * seatToken（入室許可トークン）を検証する
 * @param requireAuthHeader true の場合、未指定・不正時に 401 UNAUTHORIZED を送出する
 */
export const validateSeatToken = (
  raw: unknown,
  requireAuthHeader: boolean = false
): string => {
  const status = requireAuthHeader ? 401 : 400;
  const code = requireAuthHeader ? 'UNAUTHORIZED' : 'BAD_REQUEST';

  if (raw === undefined || raw === null || raw === '') {
    throw new ChatV2Error(status, code, '入室トークン（seatToken）は必須です');
  }
  if (typeof raw !== 'string') {
    throw new ChatV2Error(
      status,
      code,
      '入室トークン（seatToken）の形式が不正です'
    );
  }

  const trimmed = raw.trim();
  if (!SEAT_TOKEN_REGEX.test(trimmed)) {
    throw new ChatV2Error(
      status,
      code,
      '入室トークン（seatToken）の形式が不正です'
    );
  }

  return trimmed;
};

/**
 * 差分取得用クエリ afterId を検証する（未指定・空文字時は null を返す）
 */
export const validateAfterId = (raw: unknown): number | null => {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (typeof raw !== 'string' || !POSITIVE_INT_REGEX.test(raw)) {
    throw new ChatV2Error(
      400,
      'BAD_REQUEST',
      'afterIdは正の整数で指定してください'
    );
  }

  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > PG_INT_MAX) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'afterIdの値が範囲外です');
  }

  return parsed;
};

// ----------------------------------------------------------------------------
// ルーム作成・入室・メッセージ投稿の入力バリデーション
// ----------------------------------------------------------------------------

/**
 * ルーム作成入力（ルーム名・パスワード・維持時間）を検証する
 */
export const validateCreateRoomInput = (input: {
  name: unknown;
  password: unknown;
  durationMinutes: unknown;
}): {
  name: string;
  password: string;
  durationMinutes: number;
} => {
  // 1. ルーム名（前後空白トリム後 1〜50 文字）
  if (input.name === undefined || input.name === null) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'ルーム名は必須です');
  }
  if (typeof input.name !== 'string') {
    throw new ChatV2Error(
      400,
      'BAD_REQUEST',
      'ルーム名は文字列である必要があります'
    );
  }
  const trimmedName = input.name.trim();
  if (
    trimmedName.length < CHAT_V2_ROOM_NAME_MIN_LENGTH ||
    trimmedName.length > CHAT_V2_ROOM_NAME_MAX_LENGTH
  ) {
    throw new ChatV2Error(
      422,
      'UNPROCESSABLE_ENTITY',
      `ルーム名は${CHAT_V2_ROOM_NAME_MIN_LENGTH}〜${CHAT_V2_ROOM_NAME_MAX_LENGTH}文字で入力してください`
    );
  }

  // 2. パスワード（前後空白はトリムせず 4〜64 文字、空白のみは不可）
  if (input.password === undefined || input.password === null) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'パスワードは必須です');
  }
  if (typeof input.password !== 'string') {
    throw new ChatV2Error(
      400,
      'BAD_REQUEST',
      'パスワードは文字列である必要があります'
    );
  }
  if (input.password.trim().length === 0) {
    throw new ChatV2Error(
      422,
      'UNPROCESSABLE_ENTITY',
      'パスワードは空白のみで設定できません'
    );
  }
  if (
    input.password.length < CHAT_V2_PASSWORD_MIN_LENGTH ||
    input.password.length > CHAT_V2_PASSWORD_MAX_LENGTH
  ) {
    throw new ChatV2Error(
      422,
      'UNPROCESSABLE_ENTITY',
      `パスワードは${CHAT_V2_PASSWORD_MIN_LENGTH}〜${CHAT_V2_PASSWORD_MAX_LENGTH}文字で入力してください`
    );
  }

  // 3. 維持時間（1〜60 分の整数。未入力・0・61以上・小数は拒否）
  const durationMinutes = validateDurationMinutes(input.durationMinutes);

  return {
    name: trimmedName,
    password: input.password,
    durationMinutes,
  };
};

/**
 * 維持時間（1〜60 の整数）を厳密に検証する
 */
export const validateDurationMinutes = (raw: unknown): number => {
  if (raw === undefined || raw === null || raw === '') {
    throw new ChatV2Error(400, 'BAD_REQUEST', '維持時間（分）は必須です');
  }

  let parsed: number;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      throw new ChatV2Error(
        422,
        'UNPROCESSABLE_ENTITY',
        `維持時間は${CHAT_V2_DURATION_MIN_MINUTES}〜${CHAT_V2_DURATION_MAX_MINUTES}の整数で入力してください`
      );
    }
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!INTEGER_STRING_REGEX.test(trimmed)) {
      throw new ChatV2Error(
        422,
        'UNPROCESSABLE_ENTITY',
        `維持時間は${CHAT_V2_DURATION_MIN_MINUTES}〜${CHAT_V2_DURATION_MAX_MINUTES}の整数で入力してください`
      );
    }
    parsed = Number(trimmed);
  } else {
    throw new ChatV2Error(
      422,
      'UNPROCESSABLE_ENTITY',
      `維持時間は${CHAT_V2_DURATION_MIN_MINUTES}〜${CHAT_V2_DURATION_MAX_MINUTES}の整数で入力してください`
    );
  }

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < CHAT_V2_DURATION_MIN_MINUTES ||
    parsed > CHAT_V2_DURATION_MAX_MINUTES
  ) {
    throw new ChatV2Error(
      422,
      'UNPROCESSABLE_ENTITY',
      `維持時間は${CHAT_V2_DURATION_MIN_MINUTES}〜${CHAT_V2_DURATION_MAX_MINUTES}分の整数で入力してください`
    );
  }

  return parsed;
};

/**
 * ルーム入室申込時のパスワード入力を検証する（未入力・空白のみを拒否）
 */
export const validateJoinPassword = (raw: unknown): string => {
  if (raw === undefined || raw === null) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'パスワードを入力してください');
  }
  if (typeof raw !== 'string') {
    throw new ChatV2Error(
      400,
      'BAD_REQUEST',
      'パスワードは文字列である必要があります'
    );
  }
  if (raw.trim().length === 0) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'パスワードを入力してください');
  }
  return raw;
};

/**
 * メッセージ投稿時のユーザー名・コメント入力を検証する（V1 と統一基準）
 */
export const validateMessageInput = (
  rawUsername: unknown,
  rawComment: unknown
): { username: string; comment: string } => {
  if (rawUsername === undefined || rawUsername === null) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'ユーザー名は必須です');
  }
  if (typeof rawUsername !== 'string') {
    throw new ChatV2Error(
      400,
      'BAD_REQUEST',
      'ユーザー名は文字列である必要があります'
    );
  }

  if (rawComment === undefined || rawComment === null) {
    throw new ChatV2Error(400, 'BAD_REQUEST', 'コメントは必須です');
  }
  if (typeof rawComment !== 'string') {
    throw new ChatV2Error(
      400,
      'BAD_REQUEST',
      'コメントは文字列である必要があります'
    );
  }

  const trimmedUsername = rawUsername.trim();
  if (
    trimmedUsername.length < CHAT_V2_USERNAME_MIN_LENGTH ||
    trimmedUsername.length > CHAT_V2_USERNAME_MAX_LENGTH
  ) {
    throw new ChatV2Error(
      422,
      'UNPROCESSABLE_ENTITY',
      `ユーザー名は${CHAT_V2_USERNAME_MIN_LENGTH}〜${CHAT_V2_USERNAME_MAX_LENGTH}文字で入力してください`
    );
  }

  const trimmedComment = rawComment.trim();
  if (
    trimmedComment.length < CHAT_V2_COMMENT_MIN_LENGTH ||
    trimmedComment.length > CHAT_V2_COMMENT_MAX_LENGTH
  ) {
    throw new ChatV2Error(
      422,
      'UNPROCESSABLE_ENTITY',
      `コメントは${CHAT_V2_COMMENT_MIN_LENGTH}〜${CHAT_V2_COMMENT_MAX_LENGTH}文字で入力してください`
    );
  }

  return {
    username: trimmedUsername,
    comment: trimmedComment,
  };
};

// ----------------------------------------------------------------------------
// 講師（検証環境管理者）用キーの検証
// ----------------------------------------------------------------------------

/**
 * 環境変数 CHAT_V2_ADMIN_KEY とリクエストヘッダーのキーを定数時間比較で検証する
 * 環境変数が未設定の場合は管理機能自体を無効（403 ADMIN_DISABLED）とする
 */
export const verifyAdminKey = (providedKey: unknown): void => {
  const configuredKey = process.env.CHAT_V2_ADMIN_KEY?.trim();
  if (!configuredKey) {
    throw new ChatV2Error(
      403,
      'ADMIN_DISABLED',
      '管理用ルーム終了機能は現在無効になっています'
    );
  }

  if (typeof providedKey !== 'string' || providedKey.trim().length === 0) {
    throw new ChatV2Error(
      401,
      'INVALID_ADMIN_KEY',
      '管理キーが指定されていません'
    );
  }

  // 長さが異なる場合でも安全に比較できるよう SHA-256 ダイジェスト同士を定数時間比較する
  const expectedDigest = crypto
    .createHash('sha256')
    .update(configuredKey, 'utf8')
    .digest();
  const actualDigest = crypto
    .createHash('sha256')
    .update(providedKey.trim(), 'utf8')
    .digest();

  if (!crypto.timingSafeEqual(expectedDigest, actualDigest)) {
    throw new ChatV2Error(
      401,
      'INVALID_ADMIN_KEY',
      '管理キーが正しくありません'
    );
  }
};