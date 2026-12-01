/**
 * ============================================================================
 * AI対話アプリ V2 フロントエンド画面制御スクリプト
 * 配置先: my-express-site/public/ai/v2/main.js
 *
 * 役割:
 *   - 画面初期表示・再読み込み時の会話一覧取得（初期状態は必ず「会話未選択」）
 *   - 手動タイトル入力による新規会話作成と自動選択
 *   - 会話一覧からの選択切替・履歴復元・会話単位のメッセージ送受信
 *   - AI 回答の安全な Markdown レンダリング（marked + DOMPurify）
 *   - ユーザー発言・会話タイトルの安全なプレーンテキスト描画（textContent）
 *   - カスタム確認モーダルを用いた会話削除制御
 *   - 404 NOT_FOUND 発生時の会話一覧自動再同期・未選択状態復帰
 *   - モバイル幅（<= 768px）でのサイドバードロワー開閉制御
 *
 * 前提:
 *   views/ai/v2/index.ejs にて marked / DOMPurify が読み込まれ、
 *   本ファイルは <script type="module" src="/ai/v2/main.js"></script> として読み込まれる。
 * ============================================================================
 */

import { AiV2Api, AiV2ApiError } from './AiV2Api.js';

/** 会話タイトルで許可する最大文字数（バックエンドと統一） */
const MAX_TITLE_LENGTH = 100;

/** 1 回の質問で許可する最大文字数（バックエンドと統一） */
const MAX_MESSAGE_LENGTH = 2000;

/** テキストエリア自動伸縮の最大高さ（px） */
const MAX_TEXTAREA_HEIGHT = 180;

/** モバイルドロワー切替のブレークポイント（CSS の @media (max-width: 768px) と一致） */
const MOBILE_BREAKPOINT_PX = 768;

/** 未選択時・選択時の入力欄プレースホルダー文言 */
const PLACEHOLDER_UNSELECTED =
  '左の一覧から会話を選ぶか、新しい会話を作成してください';
const PLACEHOLDER_SELECTED = 'AI に質問を入力してください...';

const api = new AiV2Api('/api/v2/ai');

/**
 * アプリケーションの単一状態オブジェクト
 * ※ selectedConversationId は初期表示・再読み込み時に必ず null（未選択状態）から開始する
 */
const state = {
  /** @type {Array<{ id: number, title: string, created_at: string, updated_at: string }>} */
  conversations: [],
  /** @type {number | null} */
  selectedConversationId: null,
  /** @type {Array<{ id: number, conversation_id: number, role: 'user' | 'model', content: string, created_at: string }>} */
  messages: [],
  isLoadingConversations: false,
  isLoadingMessages: false,
  isCreatingConversation: false,
  isSendingMessage: false,
  isDeletingConversation: false,
  /** @type {{ id: number, title: string } | null} */
  pendingDeleteConversation: null,
  /** @type {HTMLElement | null} */
  lastDeleteTriggerEl: null,
};

/**
 * views/ai/v2/index.ejs 上の DOM 要素参照をまとめて取得する
 * @returns {Record<string, HTMLElement | null>}
 */
function getElements() {
  return {
    // モバイルドロワー関連
    sidebarToggleButton: document.getElementById('sidebar-toggle-button'),
    sidebarCloseButton: document.getElementById('sidebar-close-button'),
    sidebarBackdrop: document.getElementById('sidebar-backdrop'),
    sidebar: document.getElementById('conversation-sidebar'),

    // 新規会話作成フォーム
    createConversationForm: document.getElementById('create-conversation-form'),
    conversationTitleInput: document.getElementById('conversation-title-input'),
    titleCharCount: document.getElementById('title-char-count'),
    createConversationButton: document.getElementById('create-conversation-button'),

    // 会話一覧
    conversationListLoading: document.getElementById('conversation-list-loading'),
    conversationListEmpty: document.getElementById('conversation-list-empty'),
    conversationList: document.getElementById('conversation-list'),

    // エラーバナー
    errorBanner: document.getElementById('error-banner'),
    errorMessage: document.getElementById('error-message'),
    errorCloseButton: document.getElementById('error-close-button'),

    // 選択中会話のサブヘッダー
    conversationHeader: document.getElementById('conversation-header'),
    activeConversationTitle: document.getElementById('active-conversation-title'),
    activeConversationMeta: document.getElementById('active-conversation-meta'),

    // チャット領域および状態パネル
    chatMessages: document.getElementById('chat-messages'),
    unselectedState: document.getElementById('unselected-state'),
    emptyConversationState: document.getElementById('empty-conversation-state'),
    messagesLoadingState: document.getElementById('messages-loading-state'),

    // 質問入力フォーム
    chatForm: document.getElementById('chat-form'),
    messageInput: document.getElementById('message-input'),
    sendButton: document.getElementById('send-button'),
    charCount: document.getElementById('char-count'),

    // 会話削除確認モーダル
    deleteModal: document.getElementById('delete-modal'),
    deleteModalTargetTitle: document.getElementById('delete-modal-target-title'),
    deleteCancelButton: document.getElementById('delete-cancel-button'),
    deleteConfirmButton: document.getElementById('delete-confirm-button'),
  };
}

// ============================================================================
// 汎用ヘルパー関数
// ============================================================================

/**
 * 通信中・排他制御中（操作ロックが必要）かどうかを判定する
 * @returns {boolean}
 */
function isOperationLocked() {
  return (
    state.isLoadingConversations ||
    state.isLoadingMessages ||
    state.isCreatingConversation ||
    state.isSendingMessage ||
    state.isDeletingConversation
  );
}

/**
 * 現在選択中の会話オブジェクトを state.conversations から取得する
 * @returns {{ id: number, title: string, created_at: string, updated_at: string } | null}
 */
function getSelectedConversation() {
  if (state.selectedConversationId === null) {
    return null;
  }
  return (
    state.conversations.find((conv) => conv.id === state.selectedConversationId) ?? null
  );
}

/**
 * 会話一覧を最終更新日時降順（同一時は ID 降順）でソートする
 * @param {Array<{ id: number, title: string, created_at: string, updated_at: string }>} list
 * @returns {Array<{ id: number, title: string, created_at: string, updated_at: string }>}
 */
function sortConversations(list) {
  return [...list].sort((a, b) => {
    const timeA = new Date(a.updated_at).getTime();
    const timeB = new Date(b.updated_at).getTime();
    if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) {
      return timeB - timeA;
    }
    return b.id - a.id;
  });
}

/**
 * ISO 日時文字列を日本語の時刻表示（例: 12/01 14:30）に整形する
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

// ============================================================================
// モバイルドロワー制御
// ============================================================================

/**
 * モバイル幅でサイドバードロワーを開く
 * @param {Record<string, HTMLElement | null>} els
 */
function openSidebarDrawer(els) {
  if (!els.sidebar || !els.sidebarBackdrop) return;
  els.sidebar.classList.add('is-open');
  els.sidebarBackdrop.classList.add('is-open');
  els.sidebarToggleButton?.setAttribute('aria-expanded', 'true');
}

/**
 * モバイル幅でサイドバードロワーを閉じる
 * @param {Record<string, HTMLElement | null>} els
 */
function closeSidebarDrawer(els) {
  if (!els.sidebar || !els.sidebarBackdrop) return;
  els.sidebar.classList.remove('is-open');
  els.sidebarBackdrop.classList.remove('is-open');
  els.sidebarToggleButton?.setAttribute('aria-expanded', 'false');
}

/**
 * 現在モバイル幅であればドロワーを閉じる（会話選択・作成直後の利便性向上）
 * @param {Record<string, HTMLElement | null>} els
 */
function closeSidebarIfMobile(els) {
  if (window.innerWidth <= MOBILE_BREAKPOINT_PX) {
    closeSidebarDrawer(els);
  }
}

// ============================================================================
// Markdown レンダリングおよびメッセージ要素生成
// ============================================================================

/**
 * AI 回答テキストを Markdown -> サニタイズ済み HTML に変換して要素へ描画する
 * marked または DOMPurify が未読込の場合は、XSS 防止を優先してプレーンテキスト描画へフォールバックする
 *
 * @param {HTMLElement} targetEl
 * @param {string} markdownText
 */
function renderSafeMarkdown(targetEl, markdownText) {
  const hasMarked =
    typeof window.marked !== 'undefined' && typeof window.marked.parse === 'function';
  const hasPurify =
    typeof window.DOMPurify !== 'undefined' &&
    typeof window.DOMPurify.sanitize === 'function';

  if (!hasMarked || !hasPurify) {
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

    // 変換後のすべてのリンクへ安全な属性を付与
    const links = targetEl.querySelectorAll('a[href]');
    links.forEach((link) => {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    });
  } catch (error) {
    console.error(
      '[main.js] Markdown レンダリングに失敗したためプレーンテキストで表示します:',
      error
    );
    targetEl.classList.add('message-plain');
    targetEl.textContent = markdownText;
  }
}

/**
 * メッセージ 1 件分の DOM 要素を生成する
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

  // メタ情報（発言者・送信時刻）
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
  bubble.className = `message-bubble ${
    isUser ? 'message-bubble--user' : 'message-bubble--model markdown-body'
  }`;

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
  article.id = 'ai-v2-loading-indicator';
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

// ============================================================================
// 描画・UI 状態同期
// ============================================================================

/**
 * チャット一覧を最新メッセージ（最下部）までスクロールする
 * @param {Record<string, HTMLElement | null>} els
 */
function scrollToBottom(els) {
  if (!els.chatMessages) return;
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

/**
 * 新規会話タイトル入力欄の文字数カウンターを更新する
 * @param {Record<string, HTMLElement | null>} els
 */
function updateTitleMetrics(els) {
  const input = /** @type {HTMLInputElement | null} */ (els.conversationTitleInput);
  if (!input || !els.titleCharCount) return;

  const trimmedLength = input.value.trim().length;
  els.titleCharCount.textContent = `${trimmedLength} / ${MAX_TITLE_LENGTH}`;
  els.titleCharCount.classList.toggle(
    'title-char-count--over',
    trimmedLength > MAX_TITLE_LENGTH
  );
}

/**
 * 質問テキストエリアの文字数カウンターと高さを更新する
 * @param {Record<string, HTMLElement | null>} els
 */
function updateMessageInputMetrics(els) {
  const textarea = /** @type {HTMLTextAreaElement | null} */ (els.messageInput);
  if (!textarea) return;

  textarea.style.height = 'auto';
  const nextHeight = Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT);
  textarea.style.height = `${nextHeight}px`;

  if (els.charCount) {
    const trimmedLength = textarea.value.trim().length;
    els.charCount.textContent = `${trimmedLength} / ${MAX_MESSAGE_LENGTH}`;
    els.charCount.classList.toggle(
      'char-count--over',
      trimmedLength > MAX_MESSAGE_LENGTH
    );
  }
}

/**
 * チャット表示領域内のメッセージ要素（.message-row）のみをクリアする
 * @param {Record<string, HTMLElement | null>} els
 */
function clearRenderedMessages(els) {
  if (!els.chatMessages) return;
  const rows = els.chatMessages.querySelectorAll('.message-row');
  rows.forEach((row) => row.remove());
}

/**
 * チャットエリアの状態パネル（未選択 / 空会話 / 履歴読み込み中）の表示を同期する
 * @param {Record<string, HTMLElement | null>} els
 */
function syncChatAreaPanels(els) {
  const hasSelected = state.selectedConversationId !== null;
  const hasMessageRow =
    els.chatMessages !== null &&
    els.chatMessages.querySelector('.message-row') !== null;

  if (els.unselectedState) {
    els.unselectedState.hidden = hasSelected;
  }

  if (els.messagesLoadingState) {
    els.messagesLoadingState.hidden = !(hasSelected && state.isLoadingMessages);
  }

  if (els.emptyConversationState) {
    els.emptyConversationState.hidden = !(
      hasSelected &&
      !state.isLoadingMessages &&
      !hasMessageRow
    );
  }
}

/**
 * 選択中会話のサブヘッダー（タイトル・最終更新日時）を更新する
 * @param {Record<string, HTMLElement | null>} els
 */
function renderConversationHeader(els) {
  const activeConv = getSelectedConversation();

  if (!els.conversationHeader) return;

  if (!activeConv) {
    els.conversationHeader.hidden = true;
    if (els.activeConversationTitle) els.activeConversationTitle.textContent = '';
    if (els.activeConversationMeta) els.activeConversationMeta.textContent = '';
    return;
  }

  els.conversationHeader.hidden = false;
  if (els.activeConversationTitle) {
    els.activeConversationTitle.textContent = activeConv.title;
  }
  if (els.activeConversationMeta) {
    const updatedText = formatTimestamp(activeConv.updated_at);
    els.activeConversationMeta.textContent = updatedText
      ? `最終更新: ${updatedText}`
      : '';
  }
}

/**
 * サイドバーの会話一覧 DOM を再描画する
 * @param {Record<string, HTMLElement | null>} els
 */
function renderConversationList(els) {
  if (!els.conversationList) return;

  const isLoading = state.isLoadingConversations;
  const hasConversations = state.conversations.length > 0;

  if (els.conversationListLoading) {
    els.conversationListLoading.hidden = !isLoading;
  }
  if (els.conversationListEmpty) {
    els.conversationListEmpty.hidden = isLoading || hasConversations;
  }

  els.conversationList.innerHTML = '';

  if (isLoading || !hasConversations) {
    return;
  }

  const locked = isOperationLocked();
  const fragment = document.createDocumentFragment();

  state.conversations.forEach((conv) => {
    const isActive = conv.id === state.selectedConversationId;

    const li = document.createElement('li');
    li.className = `conversation-item${isActive ? ' conversation-item--active' : ''}`;
    li.dataset.conversationId = String(conv.id);

    // 会話選択ボタン
    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'conversation-select-btn';
    selectBtn.disabled = locked;
    selectBtn.setAttribute('aria-current', isActive ? 'true' : 'false');
    selectBtn.addEventListener('click', () => {
      void handleSelectConversation(els, conv.id);
    });

    // 会話タイトル（XSS 対策のため textContent のみ使用）
    const titleSpan = document.createElement('span');
    titleSpan.className = 'conversation-item-title';
    titleSpan.textContent = conv.title;
    titleSpan.title = conv.title;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'conversation-item-time';
    timeSpan.textContent = formatTimestamp(conv.updated_at);

    selectBtn.appendChild(titleSpan);
    selectBtn.appendChild(timeSpan);

    // 会話削除ボタン（確認モーダルを開く）
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'conversation-delete-btn';
    deleteBtn.disabled = locked;
    deleteBtn.textContent = '削除';
    deleteBtn.setAttribute('aria-label', `会話「${conv.title}」を削除`);
    deleteBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openDeleteModal(els, conv, deleteBtn);
    });

    li.appendChild(selectBtn);
    li.appendChild(deleteBtn);
    fragment.appendChild(li);
  });

  els.conversationList.appendChild(fragment);
}

/**
 * 選択中会話のメッセージ履歴（state.messages）をチャット領域へ描画する
 * @param {Record<string, HTMLElement | null>} els
 */
function renderMessages(els) {
  clearRenderedMessages(els);

  if (
    els.chatMessages &&
    state.selectedConversationId !== null &&
    !state.isLoadingMessages &&
    state.messages.length > 0
  ) {
    const fragment = document.createDocumentFragment();
    state.messages.forEach((msg) => {
      fragment.appendChild(createMessageElement(msg));
    });
    els.chatMessages.appendChild(fragment);
  }

  syncChatAreaPanels(els);
  if (state.messages.length > 0) {
    scrollToBottom(els);
  }
}

/**
 * 画面状態マトリクスに従い、すべての入力欄・ボタンの有効／無効と表示ラベルを一括同期する
 * @param {Record<string, HTMLElement | null>} els
 */
function syncInteractiveControls(els) {
  const locked = isOperationLocked();
  const hasSelected = state.selectedConversationId !== null;

  // 新規会話作成フォーム
  if (els.conversationTitleInput) {
    /** @type {HTMLInputElement} */ (els.conversationTitleInput).disabled = locked;
  }
  if (els.createConversationButton) {
    /** @type {HTMLButtonElement} */ (els.createConversationButton).disabled = locked;
    els.createConversationButton.textContent = state.isCreatingConversation
      ? '作成中...'
      : '+ 新しい会話を作成';
  }

  // 会話一覧内の選択ボタン・削除ボタン
  if (els.conversationList) {
    const listButtons = els.conversationList.querySelectorAll('button');
    listButtons.forEach((btn) => {
      btn.disabled = locked;
    });
  }

  // チャット入力欄・送信ボタン（未選択時または通信中は無効）
  const composerDisabled = !hasSelected || locked;
  if (els.messageInput) {
    const textarea = /** @type {HTMLTextAreaElement} */ (els.messageInput);
    textarea.disabled = composerDisabled;
    textarea.placeholder = hasSelected
      ? PLACEHOLDER_SELECTED
      : PLACEHOLDER_UNSELECTED;
  }
  if (els.sendButton) {
    /** @type {HTMLButtonElement} */ (els.sendButton).disabled = composerDisabled;
    els.sendButton.textContent = state.isSendingMessage ? '送信中...' : '送信';
  }

  // 削除確認モーダル内のボタン
  if (els.deleteConfirmButton) {
    /** @type {HTMLButtonElement} */ (els.deleteConfirmButton).disabled =
      state.isDeletingConversation;
    els.deleteConfirmButton.textContent = state.isDeletingConversation
      ? '削除中...'
      : '削除する';
  }
  if (els.deleteCancelButton) {
    /** @type {HTMLButtonElement} */ (els.deleteCancelButton).disabled =
      state.isDeletingConversation;
  }

  renderConversationHeader(els);
  syncChatAreaPanels(els);
}

/**
 * 画面を「会話未選択状態」へ完全にリセットする
 * @param {Record<string, HTMLElement | null>} els
 */
function resetToUnselectedState(els) {
  state.selectedConversationId = null;
  state.messages = [];
  clearRenderedMessages(els);

  // 未選択時は入力欄もクリアして誤送信・下書き残留を防ぐ
  const textarea = /** @type {HTMLTextAreaElement | null} */ (els.messageInput);
  if (textarea) {
    textarea.value = '';
    updateMessageInputMetrics(els);
  }

  renderConversationList(els);
  syncInteractiveControls(els);
}

// ============================================================================
// API 連携ハンドラー
// ============================================================================

/**
 * 初期表示・再読み込み時に保存済みの会話一覧を Neon から取得する
 * ※ 要件に従い、取得完了後も自動選択は行わず「未選択状態」を維持する
 *
 * @param {Record<string, HTMLElement | null>} els
 */
async function loadInitialConversations(els) {
  state.isLoadingConversations = true;
  state.selectedConversationId = null;
  state.messages = [];
  hideError(els);
  renderConversationList(els);
  syncInteractiveControls(els);

  try {
    const conversations = await api.fetchConversations();
    state.conversations = sortConversations(conversations);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : '会話一覧の読み込みに失敗しました。時間をおいて再度お試しください';
    showError(els, message);
  } finally {
    state.isLoadingConversations = false;
    renderConversationList(els);
    syncInteractiveControls(els);
  }
}

/**
 * 404 NOT_FOUND 発生時などに会話一覧をバックグラウンドで再同期する
 * @param {Record<string, HTMLElement | null>} els
 */
async function resyncConversationsAfterNotFound(els) {
  try {
    const conversations = await api.fetchConversations();
    state.conversations = sortConversations(conversations);
  } catch (syncError) {
    console.error('[main.js] 会話一覧の再同期に失敗しました:', syncError);
  } finally {
    renderConversationList(els);
    syncInteractiveControls(els);
  }
}

/**
 * 新規会話作成フォーム送信ハンドラー（手動タイトル設定）
 * @param {Record<string, HTMLElement | null>} els
 * @param {Event} event
 */
async function handleCreateConversation(els, event) {
  event.preventDefault();

  if (isOperationLocked()) {
    return;
  }

  const input = /** @type {HTMLInputElement | null} */ (els.conversationTitleInput);
  if (!input) return;

  const trimmedTitle = input.value.trim();

  // フロントエンド側バリデーション
  if (trimmedTitle.length === 0) {
    showError(els, '会話のタイトルを入力してください');
    input.focus();
    return;
  }

  if (trimmedTitle.length > MAX_TITLE_LENGTH) {
    showError(els, `会話のタイトルは${MAX_TITLE_LENGTH}文字以内で入力してください`);
    input.focus();
    return;
  }

  hideError(els);
  state.isCreatingConversation = true;
  syncInteractiveControls(els);

  try {
    const created = await api.createConversation(trimmedTitle);

    // 作成した会話を一覧先頭へ追加し、自動的に選択状態へ切り替える
    state.conversations = sortConversations([
      created,
      ...state.conversations.filter((c) => c.id !== created.id),
    ]);
    state.selectedConversationId = created.id;
    state.messages = [];

    // フォーム入力欄をクリア
    input.value = '';
    updateTitleMetrics(els);

    // 前の会話の下書きが残らないようメッセージ入力欄もクリア
    const textarea = /** @type {HTMLTextAreaElement | null} */ (els.messageInput);
    if (textarea) {
      textarea.value = '';
      updateMessageInputMetrics(els);
    }

    renderConversationList(els);
    renderMessages(els);
    closeSidebarIfMobile(els);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : '新しい会話の作成に失敗しました。再度お試しください';
    showError(els, message);
  } finally {
    state.isCreatingConversation = false;
    syncInteractiveControls(els);

    // 作成成功して選択状態になっていれば、そのまま質問入力欄へフォーカスを移す
    if (state.selectedConversationId !== null) {
      els.messageInput?.focus();
    }
  }
}

/**
 * 会話一覧から任意の会話を選択した際の履歴読み込みハンドラー
 * @param {Record<string, HTMLElement | null>} els
 * @param {number} conversationId
 */
async function handleSelectConversation(els, conversationId) {
  if (isOperationLocked()) {
    return;
  }

  // 既に選択中の会話ならモバイルドロワーを閉じるだけ
  if (state.selectedConversationId === conversationId) {
    closeSidebarIfMobile(els);
    return;
  }

  hideError(els);
  state.selectedConversationId = conversationId;
  state.messages = [];
  state.isLoadingMessages = true;

  // 会話切替時は入力欄の下書きをクリア
  const textarea = /** @type {HTMLTextAreaElement | null} */ (els.messageInput);
  if (textarea) {
    textarea.value = '';
    updateMessageInputMetrics(els);
  }

  clearRenderedMessages(els);
  renderConversationList(els);
  syncInteractiveControls(els);
  closeSidebarIfMobile(els);

  try {
    const { conversation, messages } = await api.fetchMessages(conversationId);

    // サーバー側の最新会話情報でローカル一覧の該当項目も最新化
    if (conversation) {
      state.conversations = sortConversations(
        state.conversations.map((item) =>
          item.id === conversation.id ? conversation : item
        )
      );
    }

    state.messages = messages;
  } catch (error) {
    if (error instanceof AiV2ApiError && error.status === 404) {
      // 別タブ等で既に削除されていた場合は未選択状態へ戻し、一覧を再同期する
      state.selectedConversationId = null;
      state.messages = [];
      showError(els, '選択した会話はすでに削除されています');
      state.isLoadingMessages = false;
      clearRenderedMessages(els);
      await resyncConversationsAfterNotFound(els);
      return;
    }

    // 通信失敗時は選択を解除して不整合を防ぐ
    state.selectedConversationId = null;
    state.messages = [];
    const message =
      error instanceof Error
        ? error.message
        : '会話履歴の読み込みに失敗しました。時間をおいて再度お試しください';
    showError(els, message);
  } finally {
    state.isLoadingMessages = false;
    renderConversationList(els);
    renderMessages(els);
    syncInteractiveControls(els);
  }
}

/**
 * 質問フォーム送信ハンドラー（選択中の会話 ID へ送信）
 * @param {Record<string, HTMLElement | null>} els
 * @param {Event} event
 */
async function handleSendMessage(els, event) {
  event.preventDefault();

  if (isOperationLocked() || state.selectedConversationId === null) {
    return;
  }

  const textarea = /** @type {HTMLTextAreaElement | null} */ (els.messageInput);
  if (!textarea || !els.chatMessages) return;

  const targetConversationId = state.selectedConversationId;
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
  state.isSendingMessage = true;
  syncInteractiveControls(els);

  // 入力欄を一時クリアし、ユーザー発言を仮表示（Optimistic UI）+ ローディングバブル表示
  textarea.value = '';
  updateMessageInputMetrics(els);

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
  syncChatAreaPanels(els);
  scrollToBottom(els);

  try {
    const result = await api.sendMessage(targetConversationId, trimmedText);

    // 仮表示とローディング表示を除去し、DB 保存済みの確定データで描画
    tempUserEl.remove();
    loadingEl.remove();

    if (result?.userMessage) {
      state.messages.push(result.userMessage);
      els.chatMessages.appendChild(createMessageElement(result.userMessage));
    }
    if (result?.assistantMessage) {
      state.messages.push(result.assistantMessage);
      els.chatMessages.appendChild(createMessageElement(result.assistantMessage));
    }

    // 親会話の updated_at 更新を反映し、最新会話が先頭になるよう並べ替え
    if (result?.conversation) {
      state.conversations = sortConversations([
        result.conversation,
        ...state.conversations.filter((c) => c.id !== result.conversation.id),
      ]);
    }

    renderConversationList(els);
    syncChatAreaPanels(els);
    scrollToBottom(els);
  } catch (error) {
    // 失敗時は仮表示とローディングを取り消す
    tempUserEl.remove();
    loadingEl.remove();

    if (error instanceof AiV2ApiError && error.status === 404) {
      // 応答待機中に別操作で会話が削除されていた場合は未選択状態へ戻し、一覧を再同期
      state.isSendingMessage = false;
      resetToUnselectedState(els);
      showError(els, '選択した会話はすでに削除されています');
      await resyncConversationsAfterNotFound(els);
      return;
    }

    // 通常の通信・API エラー時は元の質問文を入力欄へ復元して再送信しやすくする
    textarea.value = rawText;
    updateMessageInputMetrics(els);
    syncChatAreaPanels(els);

    const message =
      error instanceof Error
        ? error.message
        : 'AIからの回答取得に失敗しました。再度お試しください';
    showError(els, message);
  } finally {
    state.isSendingMessage = false;
    syncInteractiveControls(els);
    if (state.selectedConversationId !== null) {
      textarea.focus();
    }
  }
}

// ============================================================================
// 会話削除確認モーダル制御
// ============================================================================

/**
 * 会話削除確認モーダルを開く
 * @param {Record<string, HTMLElement | null>} els
 * @param {{ id: number, title: string }} conversation
 * @param {HTMLElement} triggerEl
 */
function openDeleteModal(els, conversation, triggerEl) {
  if (!els.deleteModal || isOperationLocked()) return;

  state.pendingDeleteConversation = {
    id: conversation.id,
    title: conversation.title,
  };
  state.lastDeleteTriggerEl = triggerEl;

  // XSS 防止のため対象会話タイトルは必ず textContent で設定
  if (els.deleteModalTargetTitle) {
    els.deleteModalTargetTitle.textContent = conversation.title;
  }

  els.deleteModal.hidden = false;
  syncInteractiveControls(els);
  els.deleteCancelButton?.focus();
}

/**
 * 会話削除確認モーダルを閉じる
 * @param {Record<string, HTMLElement | null>} els
 * @param {{ restoreFocus?: boolean }} [options={}]
 */
function closeDeleteModal(els, options = {}) {
  if (!els.deleteModal || state.isDeletingConversation) return;

  els.deleteModal.hidden = true;
  state.pendingDeleteConversation = null;

  if (options.restoreFocus !== false && state.lastDeleteTriggerEl?.isConnected) {
    state.lastDeleteTriggerEl.focus();
  }
  state.lastDeleteTriggerEl = null;
}

/**
 * 確認モーダルで「削除する」を実行した際の会話削除ハンドラー
 * @param {Record<string, HTMLElement | null>} els
 */
async function handleConfirmDeleteConversation(els) {
  if (state.isDeletingConversation || !state.pendingDeleteConversation) {
    return;
  }

  const target = state.pendingDeleteConversation;
  const wasSelected = state.selectedConversationId === target.id;

  hideError(els);
  state.isDeletingConversation = true;
  syncInteractiveControls(els);

  try {
    await api.deleteConversation(target.id);

    // ローカル一覧から削除済み会話を除外
    state.conversations = state.conversations.filter((conv) => conv.id !== target.id);

    // 削除実行完了後にモーダルを閉じる
    state.isDeletingConversation = false;
    closeDeleteModal(els, { restoreFocus: false });

    if (wasSelected) {
      // 選択中の会話を削除した場合は未選択状態へ戻す
      resetToUnselectedState(els);
    } else {
      // 選択中以外の別会話を削除した場合は現在の会話表示を維持
      renderConversationList(els);
      syncInteractiveControls(els);
    }
  } catch (error) {
    state.isDeletingConversation = false;
    closeDeleteModal(els, { restoreFocus: false });

    if (error instanceof AiV2ApiError && error.status === 404) {
      if (wasSelected) {
        resetToUnselectedState(els);
      }
      showError(els, 'この会話はすでに削除されています');
      await resyncConversationsAfterNotFound(els);
      return;
    }

    const message =
      error instanceof Error
        ? error.message
        : '会話の削除に失敗しました。時間をおいて再度お試しください';
    showError(els, message);
    syncInteractiveControls(els);
  }
}

// ============================================================================
// 初期化・イベントリスナー登録
// ============================================================================

/**
 * イベントリスナーの登録と初期データ取得を行う
 */
function init() {
  const els = getElements();

  // 1. 新規会話作成フォーム
  els.createConversationForm?.addEventListener('submit', (event) => {
    void handleCreateConversation(els, event);
  });

  els.conversationTitleInput?.addEventListener('input', () => {
    updateTitleMetrics(els);
  });

  // 2. チャット質問送信フォーム
  els.chatForm?.addEventListener('submit', (event) => {
    void handleSendMessage(els, event);
  });

  els.messageInput?.addEventListener('input', () => {
    updateMessageInputMetrics(els);
  });

  // Ctrl+Enter / Cmd+Enter でのショートカット送信（IME 変換中は無視）
  els.messageInput?.addEventListener('keydown', (event) => {
    const keyEvent = /** @type {KeyboardEvent} */ (event);
    if (keyEvent.isComposing) return;

    if ((keyEvent.ctrlKey || keyEvent.metaKey) && keyEvent.key === 'Enter') {
      keyEvent.preventDefault();
      els.chatForm?.dispatchEvent(
        new Event('submit', { cancelable: true, bubbles: true })
      );
    }
  });

  // 3. エラーバナーを閉じる
  els.errorCloseButton?.addEventListener('click', () => {
    hideError(els);
  });

  // 4. 会話削除確認モーダル
  els.deleteCancelButton?.addEventListener('click', () => {
    closeDeleteModal(els);
  });

  els.deleteConfirmButton?.addEventListener('click', () => {
    void handleConfirmDeleteConversation(els);
  });

  // モーダル背景クリックでキャンセル閉じ
  els.deleteModal?.addEventListener('click', (event) => {
    if (event.target === els.deleteModal) {
      closeDeleteModal(els);
    }
  });

  // 5. モバイル用サイドバードロワー開閉
  els.sidebarToggleButton?.addEventListener('click', () => {
    openSidebarDrawer(els);
  });

  els.sidebarCloseButton?.addEventListener('click', () => {
    closeSidebarDrawer(els);
  });

  els.sidebarBackdrop?.addEventListener('click', () => {
    closeSidebarDrawer(els);
  });

  // 画面幅がデスクトップへ広がった際はドロワー状態を自動解除
  window.addEventListener('resize', () => {
    if (window.innerWidth > MOBILE_BREAKPOINT_PX) {
      closeSidebarDrawer(els);
    }
  });

  // 6. Escape キーでモーダルまたはモバイルドロワーを閉じる
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;

    if (els.deleteModal && !els.deleteModal.hidden) {
      closeDeleteModal(els);
      return;
    }

    if (els.sidebar?.classList.contains('is-open')) {
      closeSidebarDrawer(els);
    }
  });

  // 7. 初期カウンター表示と会話一覧の読み込み（初期状態は未選択）
  updateTitleMetrics(els);
  updateMessageInputMetrics(els);
  void loadInitialConversations(els);
}

document.addEventListener('DOMContentLoaded', init);