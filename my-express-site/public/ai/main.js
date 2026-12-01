/**
 * ============================================================================
 * AI質問機能 フロントエンド画面制御スクリプト
 * 配置先: my-express-site/public/ai/main.js
 *
 * 役割:
 *   - 画面初期表示時の会話履歴取得・描画
 *   - 質問の入力バリデーション、二重送信防止、仮表示（Optimistic UI）と失敗時リカバリー
 *   - AI回答の安全な Markdown レンダリング（marked + DOMPurify）
 *   - ユーザー発言のプレーンテキスト描画（textContent）
 *   - カスタム確認モーダルを用いた会話履歴リセット制御
 *
 * 前提:
 *   views/ai/index.ejs にて marked / DOMPurify が読み込まれ、
 *   本ファイルは <script type="module" src="/ai/main.js"></script> として読み込まれる。
 * ============================================================================
 */

import { AiApi } from './AiApi.js';

/** 1回の質問で許可する最大文字数（バックエンドと統一） */
const MAX_MESSAGE_LENGTH = 2000;

/** テキストエリア自動伸縮の最大高さ（px） */
const MAX_TEXTAREA_HEIGHT = 180;

const api = new AiApi('/api/v1/ai');

/** アプリケーションの画面状態 */
const state = {
  isLoadingHistory: false,
  isSubmitting: false,
  isResetting: false,
};

/**
 * DOM 要素への参照をまとめて取得する
 * @returns {Record<string, HTMLElement | null>}
 */
function getElements() {
  return {
    chatMessages: document.getElementById('chat-messages'),
    emptyState: document.getElementById('empty-state'),
    errorBanner: document.getElementById('error-banner'),
    errorMessage: document.getElementById('error-message'),
    errorCloseButton: document.getElementById('error-close-button'),
    chatForm: document.getElementById('chat-form'),
    messageInput: document.getElementById('message-input'),
    charCount: document.getElementById('char-count'),
    sendButton: document.getElementById('send-button'),
    resetButton: document.getElementById('reset-button'),
    resetModal: document.getElementById('reset-modal'),
    resetConfirmButton: document.getElementById('reset-confirm-button'),
    resetCancelButton: document.getElementById('reset-cancel-button'),
  };
}

/**
 * エラーバナーにメッセージを表示する
 * @param {Record<string, HTMLElement | null>} els
 * @param {string} message
 */
function showError(els, message) {
  if (!els.errorBanner || !els.errorMessage) return;
  els.errorMessage.textContent = message;
  els.errorBanner.hidden = false;
}

/**
 * エラーバナーを非表示にする
 * @param {Record<string, HTMLElement | null>} els
 */
function hideError(els) {
  if (!els.errorBanner || !els.errorMessage) return;
  els.errorMessage.textContent = '';
  els.errorBanner.hidden = true;
}

/**
 * ISO 日時文字列を日本語の時刻表示（例: 12/01 13:28）に整形する
 * @param {string | Date | undefined} value
 * @returns {string}
 */
function formatTimestamp(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  return date.toLocaleString('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * AI 回答テキストを Markdown → サニタイズ済み HTML に変換して要素へ描画する
 * marked または DOMPurify が利用できない場合は安全のためプレーンテキスト描画へフォールバックする
 *
 * @param {HTMLElement} targetEl
 * @param {string} markdownText
 */
function renderSafeMarkdown(targetEl, markdownText) {
  const hasMarked = typeof window.marked !== 'undefined' && typeof window.marked.parse === 'function';
  const hasPurify = typeof window.DOMPurify !== 'undefined' && typeof window.DOMPurify.sanitize === 'function';

  if (!hasMarked || !hasPurify) {
    // ライブラリ未読込時は XSS 防止を最優先し、プレーンテキストとして描画
    targetEl.classList.add('message-plain');
    targetEl.textContent = markdownText;
    return;
  }

  try {
    const rawHtml = window.marked.parse(markdownText, {
      gfm: true,
      breaks: true,
    });

    const safeHtml = window.DOMPurify.sanitize(rawHtml, {
      USE_PROFILES: { html: true },
    });

    targetEl.innerHTML = safeHtml;

    // 変換後のすべての外部リンクに安全な属性を付与
    const links = targetEl.querySelectorAll('a[href]');
    links.forEach((link) => {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    });
  } catch (error) {
    console.error('[main.js] Markdown レンダリングに失敗したためプレーンテキストで表示します:', error);
    targetEl.classList.add('message-plain');
    targetEl.textContent = markdownText;
  }
}

/**
 * メッセージ1件分の DOM 要素を生成する
 *
 * @param {{ id?: number, role: 'user' | 'model', content: string, created_at?: string | Date }} msg
 * @param {{ temporary?: boolean }} [options={}]
 * @returns {HTMLElement}
 */
function createMessageElement(msg, options = {}) {
  const isUser = msg.role === 'user';

  const article = document.createElement('article');
  article.className = `message-row ${isUser ? 'message-row--user' : 'message-row--model'}`;
  if (options.temporary) {
    article.dataset.temporary = 'true';
    article.classList.add('message-row--pending');
  }
  if (msg.id !== undefined) {
    article.dataset.messageId = String(msg.id);
  }

  // メタ情報（発言者ラベル・時刻）
  const meta = document.createElement('div');
  meta.className = 'message-meta';

  const author = document.createElement('span');
  author.className = 'message-author';
  author.textContent = isUser ? 'あなた' : 'Gemini AI';
  meta.appendChild(author);

  const timeText = formatTimestamp(msg.created_at);
  if (timeText) {
    const timeEl = document.createElement('time');
    timeEl.className = 'message-time';
    timeEl.textContent = timeText;
    meta.appendChild(timeEl);
  }

  // メッセージ本文バブル
  const bubble = document.createElement('div');
  bubble.className = `message-bubble ${isUser ? 'message-bubble--user' : 'message-bubble--model markdown-body'}`;

  if (isUser) {
    // ユーザー発言は XSS・意図しない変換を防ぐため textContent のみ使用
    bubble.textContent = msg.content;
  } else {
    renderSafeMarkdown(bubble, msg.content);
  }

  article.appendChild(meta);
  article.appendChild(bubble);

  return article;
}

/**
 * AI 応答待機中のローディングバブル DOM を生成する
 * @returns {HTMLElement}
 */
function createLoadingIndicatorElement() {
  const article = document.createElement('article');
  article.className = 'message-row message-row--model message-row--loading';
  article.id = 'ai-loading-indicator';
  article.setAttribute('role', 'status');
  article.setAttribute('aria-live', 'polite');

  const meta = document.createElement('div');
  meta.className = 'message-meta';

  const author = document.createElement('span');
  author.className = 'message-author';
  author.textContent = 'Gemini AI';
  meta.appendChild(author);

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble message-bubble--model loading-bubble';

  const dots = document.createElement('span');
  dots.className = 'loading-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.innerHTML = '<span></span><span></span><span></span>';

  const label = document.createElement('span');
  label.className = 'loading-text';
  label.textContent = 'AI が回答を作成中...';

  bubble.appendChild(dots);
  bubble.appendChild(label);

  article.appendChild(meta);
  article.appendChild(bubble);

  return article;
}

/**
 * チャット一覧を最新メッセージ（最下部）までスクロールする
 * @param {Record<string, HTMLElement | null>} els
 */
function scrollToBottom(els) {
  if (!els.chatMessages) return;
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

/**
 * 会話履歴が空かどうかに応じてプレースホルダーの表示を切り替える
 * @param {Record<string, HTMLElement | null>} els
 */
function updateEmptyState(els) {
  if (!els.chatMessages || !els.emptyState) return;
  const hasMessage = els.chatMessages.querySelector('.message-row') !== null;
  els.emptyState.hidden = hasMessage;
}

/**
 * テキストエリアの文字数カウンターと高さを更新する
 * @param {Record<string, HTMLElement | null>} els
 */
function updateInputMetrics(els) {
  const textarea = /** @type {HTMLTextAreaElement | null} */ (els.messageInput);
  if (!textarea) return;

  // 高さの自動調整
  textarea.style.height = 'auto';
  const nextHeight = Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT);
  textarea.style.height = `${nextHeight}px`;

  // 文字数カウンター更新（トリム後の実効文字数で上限判定）
  if (els.charCount) {
    const trimmedLength = textarea.value.trim().length;
    els.charCount.textContent = `${trimmedLength} / ${MAX_MESSAGE_LENGTH}`;
    els.charCount.classList.toggle('char-count--over', trimmedLength > MAX_MESSAGE_LENGTH);
  }
}

/**
 * 送信中・リセット中の操作ロック状態を一括反映する
 * @param {Record<string, HTMLElement | null>} els
 */
function syncInteractiveControls(els) {
  const busy = state.isSubmitting || state.isResetting || state.isLoadingHistory;

  if (els.sendButton) {
    /** @type {HTMLButtonElement} */ (els.sendButton).disabled = busy;
    els.sendButton.textContent = state.isSubmitting ? '送信中...' : '送信';
  }

  if (els.messageInput) {
    /** @type {HTMLTextAreaElement} */ (els.messageInput).disabled = state.isSubmitting || state.isResetting;
  }

  if (els.resetButton) {
    /** @type {HTMLButtonElement} */ (els.resetButton).disabled = busy;
  }

  if (els.resetConfirmButton) {
    /** @type {HTMLButtonElement} */ (els.resetConfirmButton).disabled = state.isResetting;
    els.resetConfirmButton.textContent = state.isResetting ? 'リセット中...' : '履歴を削除する';
  }
}

/**
 * チャット表示領域内のメッセージ要素のみをクリアする（emptyState は保持）
 * @param {Record<string, HTMLElement | null>} els
 */
function clearRenderedMessages(els) {
  if (!els.chatMessages) return;
  const rows = els.chatMessages.querySelectorAll('.message-row');
  rows.forEach((row) => row.remove());
  updateEmptyState(els);
}

/**
 * 初期表示時に Neon から会話履歴を取得して描画する
 * @param {Record<string, HTMLElement | null>} els
 */
async function loadInitialMessages(els) {
  state.isLoadingHistory = true;
  syncInteractiveControls(els);
  hideError(els);

  try {
    const messages = await api.fetchMessages();
    clearRenderedMessages(els);

    if (els.chatMessages && messages.length > 0) {
      const fragment = document.createDocumentFragment();
      messages.forEach((msg) => {
        fragment.appendChild(createMessageElement(msg));
      });
      els.chatMessages.appendChild(fragment);
    }

    updateEmptyState(els);
    scrollToBottom(els);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : '会話履歴の読み込みに失敗しました。時間をおいて再度お試しください';
    showError(els, message);
  } finally {
    state.isLoadingHistory = false;
    syncInteractiveControls(els);
  }
}

/**
 * 質問フォーム送信時の処理
 * @param {Record<string, HTMLElement | null>} els
 * @param {Event} event
 */
async function handleSendMessage(els, event) {
  event.preventDefault();

  if (state.isSubmitting || state.isResetting) {
    return;
  }

  const textarea = /** @type {HTMLTextAreaElement | null} */ (els.messageInput);
  if (!textarea || !els.chatMessages) return;

  const rawText = textarea.value;
  const trimmedText = rawText.trim();

  // フロントエンド側バリデーション
  if (trimmedText.length === 0) {
    showError(els, '質問を入力してください');
    textarea.focus();
    return;
  }

  if (trimmedText.length > MAX_MESSAGE_LENGTH) {
    showError(els, `質問は${MAX_MESSAGE_LENGTH}文字以内で入力してください`);
    textarea.focus();
    return;
  }

  hideError(els);
  state.isSubmitting = true;
  syncInteractiveControls(els);

  // 入力欄を一時クリアし、ユーザー発言を仮表示 + ローディング表示
  textarea.value = '';
  updateInputMetrics(els);

  const tempUserEl = createMessageElement(
    {
      role: 'user',
      content: trimmedText,
      created_at: new Date(),
    },
    { temporary: true }
  );
  const loadingEl = createLoadingIndicatorElement();

  els.chatMessages.appendChild(tempUserEl);
  els.chatMessages.appendChild(loadingEl);
  updateEmptyState(els);
  scrollToBottom(els);

  try {
    const result = await api.sendMessage(trimmedText);

    // 仮表示とローディング表示を除去し、DB 保存済みの確定データで描画
    tempUserEl.remove();
    loadingEl.remove();

    if (result?.userMessage) {
      els.chatMessages.appendChild(createMessageElement(result.userMessage));
    }
    if (result?.assistantMessage) {
      els.chatMessages.appendChild(createMessageElement(result.assistantMessage));
    }

    updateEmptyState(els);
    scrollToBottom(els);
  } catch (error) {
    // 失敗時は仮表示を取り消し、入力欄へテキストを復元して再送信しやすくする
    tempUserEl.remove();
    loadingEl.remove();
    updateEmptyState(els);

    textarea.value = rawText;
    updateInputMetrics(els);

    const message =
      error instanceof Error
        ? error.message
        : 'AIからの回答取得に失敗しました。再度お試しください';
    showError(els, message);
  } finally {
    state.isSubmitting = false;
    syncInteractiveControls(els);
    textarea.focus();
  }
}

/**
 * 履歴リセット確認モーダルを開く
 * @param {Record<string, HTMLElement | null>} els
 */
function openResetModal(els) {
  if (!els.resetModal || state.isSubmitting || state.isResetting) return;
  els.resetModal.hidden = false;
  els.resetCancelButton?.focus();
}

/**
 * 履歴リセット確認モーダルを閉じる
 * @param {Record<string, HTMLElement | null>} els
 */
function closeResetModal(els) {
  if (!els.resetModal || state.isResetting) return;
  els.resetModal.hidden = true;
  els.resetButton?.focus();
}

/**
 * 会話履歴リセット（全件削除）を実行する
 * @param {Record<string, HTMLElement | null>} els
 */
async function handleConfirmReset(els) {
  if (state.isResetting || state.isSubmitting) return;

  hideError(els);
  state.isResetting = true;
  syncInteractiveControls(els);

  try {
    await api.clearMessages();
    clearRenderedMessages(els);
    if (els.resetModal) {
      els.resetModal.hidden = true;
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : '会話履歴のリセットに失敗しました。時間をおいて再度お試しください';
    showError(els, message);
    if (els.resetModal) {
      els.resetModal.hidden = true;
    }
  } finally {
    state.isResetting = false;
    syncInteractiveControls(els);
  }
}

/**
 * イベントリスナー登録と初期化処理
 */
function init() {
  const els = getElements();

  // フォーム送信
  els.chatForm?.addEventListener('submit', (event) => {
    void handleSendMessage(els, event);
  });

  // 入力欄の文字数カウント・高さ自動調整
  els.messageInput?.addEventListener('input', () => {
    updateInputMetrics(els);
  });

  // Ctrl+Enter / Cmd+Enter でのショートカット送信（IME変換中は無視）
  els.messageInput?.addEventListener('keydown', (event) => {
    const keyEvent = /** @type {KeyboardEvent} */ (event);
    if (keyEvent.isComposing) return;

    if ((keyEvent.ctrlKey || keyEvent.metaKey) && keyEvent.key === 'Enter') {
      keyEvent.preventDefault();
      els.chatForm?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    }
  });

  // エラーバナーを閉じるボタン
  els.errorCloseButton?.addEventListener('click', () => {
    hideError(els);
  });

  // リセット確認モーダルの開閉・実行
  els.resetButton?.addEventListener('click', () => {
    openResetModal(els);
  });

  els.resetCancelButton?.addEventListener('click', () => {
    closeResetModal(els);
  });

  els.resetConfirmButton?.addEventListener('click', () => {
    void handleConfirmReset(els);
  });

  // モーダル背景クリックで閉じる
  els.resetModal?.addEventListener('click', (event) => {
    if (event.target === els.resetModal) {
      closeResetModal(els);
    }
  });

  // Escape キーでモーダルを閉じる
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && els.resetModal && !els.resetModal.hidden) {
      closeResetModal(els);
    }
  });

  // 初期状態のカウンター設定と履歴読み込み
  updateInputMetrics(els);
  void loadInitialMessages(els);
}

document.addEventListener('DOMContentLoaded', init);