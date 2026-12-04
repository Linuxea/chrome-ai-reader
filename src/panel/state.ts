import type { TabState, ChatMessage } from '../shared/types';
import type { QuizSession } from '../shared/quiz';
import { stripImagesForPersistence } from '../shared/strip-images';
import { ensureMessageIds } from '../shared/ids';
import { readSettings } from '@/platform/settings';

/**
 * Debounce window for field-setter persistence. High-frequency setters
 * (setPageContent during extraction, image index counter, …) must not
 * serialize the whole TabState — including conversationHistory — into
 * chrome.storage.session on every call. Message-boundary writes
 * (conversation helpers, persistForTab, tab switch) bypass the debounce
 * and flush immediately.
 */
const PERSIST_DEBOUNCE_MS = 250;

// --- Keyed listeners --------------------------------------------------------

/**
 * State change notifications (payload per key). Typed so a misspelled key is
 * a compile error rather than a subscription that silently never fires.
 */
export interface StateEvents {
  /** The panel now shows another tab's state. */
  tabSwitched: undefined;
  /** The active tab's generating flag changed. */
  isGenerating: boolean;
  /** A tab navigated away from the page its cache was extracted from (payload: tab id). */
  pageInvalidated: number;
}

const listeners = new Map<keyof StateEvents, Set<(value: unknown) => void>>();

export function subscribe<K extends keyof StateEvents>(key: K, callback: (value: StateEvents[K]) => void): () => void {
  if (!listeners.has(key)) listeners.set(key, new Set());
  const cb = callback as (value: unknown) => void;
  listeners.get(key)!.add(cb);
  return () => listeners.get(key)?.delete(cb);
}

function notify<K extends keyof StateEvents>(key: K, value: StateEvents[K]): void {
  listeners.get(key)?.forEach((cb) => cb(value));
}

// --- Per-tab state storage --------------------------------------------------

const _tabStates = new Map<number, TabState>();
let _activeState: TabState | null = null;
let _activeTabId: number | null = null;
let _persistTimer: ReturnType<typeof setTimeout> | null = null;

function createFreshTabState(): TabState {
  return {
    pageContent: '',
    pageTitle: '',
    pageExcerpt: '',
    conversationHistory: [],
    currentChatId: null,
    chatTitle: '',
    selectedText: '',
    isGenerating: false,
    isPodcastGenerating: false,
    imageIndex: 0,
  };
}

function writeTabState(tabId: number, ts: TabState): void {
  const key = `tabState_${tabId}`;
  const persistable: TabState = {
    ...ts,
    conversationHistory: ts.conversationHistory.map(stripImagesForPersistence),
  };
  if (ts.branches) {
    persistable.branches = Object.fromEntries(
      Object.entries(ts.branches).map(([k, set]) => [
        k,
        {
          active: set.active,
          tails: set.tails.map((tail) => tail?.map(stripImagesForPersistence) ?? null),
        },
      ])
    );
  }
  const write = (value: TabState): Promise<void> => {
    try {
      return Promise.resolve(chrome.storage.session.set({ [key]: value }));
    } catch (e) {
      return Promise.reject(e);
    }
  };
  write(persistable)
    // storage.session has one quota (10MB) for every tab. When it is full,
    // keep the conversation and drop the cached page text — the next send
    // re-extracts it — instead of losing the whole write.
    .catch(() => write({ ...persistable, pageContent: '', pageExcerpt: '', pageUrl: '', pageParagraphs: [] }))
    .catch((e: unknown) => console.warn('[state] could not persist tab state:', e));
}

function cancelScheduledPersist(): void {
  if (_persistTimer !== null) {
    clearTimeout(_persistTimer);
    _persistTimer = null;
  }
}

/** Debounced persist for high-frequency field setters. */
function schedulePersist(): void {
  if (_activeTabId == null || !_activeState) return;
  cancelScheduledPersist();
  _persistTimer = setTimeout(() => {
    _persistTimer = null;
    if (_activeTabId != null && _activeState) writeTabState(_activeTabId, _activeState);
  }, PERSIST_DEBOUNCE_MS);
}

/** Immediate persist — message boundaries and pre-tab-switch flush. */
function persistActiveNow(): void {
  cancelScheduledPersist();
  if (_activeTabId != null && _activeState) writeTabState(_activeTabId, _activeState);
}

/**
 * State restored from chrome.storage.session outlives the panel that wrote
 * it, but in-flight work does not: a generation / podcast stream dies with the
 * panel. Restoring those flags as `true` used to leave the tab stuck (every
 * send silently ignored) until the user switched tabs.
 */
function restoreTabState(stored: TabState | undefined): TabState {
  if (!stored) return createFreshTabState();
  ensureMessageIds(stored.conversationHistory ?? []);
  return {
    ...stored,
    isGenerating: false,
    isPodcastGenerating: false,
    // A quiz stream dies with the panel that started it — never restore the
    // in-flight flag (same trap as isGenerating above).
    quizSession: stored.quizSession ? { ...stored.quizSession, generating: false } : undefined,
  };
}

export async function switchToTab(newTabId: number): Promise<void> {
  if (!newTabId || newTabId === _activeTabId) return;

  persistActiveNow();
  _activeTabId = newTabId;

  if (_tabStates.has(newTabId)) {
    _activeState = _tabStates.get(newTabId)!;
  } else {
    const stored = await chrome.storage.session.get(`tabState_${newTabId}`);
    _activeState = restoreTabState(stored[`tabState_${newTabId}`] as TabState | undefined);
    _tabStates.set(newTabId, _activeState);
  }

  notify('tabSwitched', undefined);
  notify('isGenerating', _activeState.isGenerating);
}

export interface InitStateOptions {
  /**
   * F17: bind this surface to an explicit tab instead of the window's active
   * tab. The fullscreen page is itself a tab, so `tabs.query({active:true,
   * currentWindow:true})` would resolve to ITSELF — it must bind the
   * conversation's tab (carried in its URL) instead.
   */
  bindTabId?: number;
}

export async function initState(opts: InitStateOptions = {}): Promise<void> {
  // The two reads are independent — start them together. Only the
  // session.get below depends on the tab binding's result. Settings go
  // through platform/settings, like everywhere else: it knows each key's
  // home (quickCommands live in sync, with a legacy local copy).
  const [settings, tabs] = await Promise.all([
    readSettings(['systemPrompt', 'suggestQuestions', 'quickCommands']),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);

  if (settings.systemPrompt) _customSystemPrompt = settings.systemPrompt;
  if (settings.quickCommands) _quickCommands = settings.quickCommands;
  if (settings.suggestQuestions !== undefined) _suggestQuestionsEnabled = settings.suggestQuestions;

  if (opts.bindTabId != null) {
    _activeTabId = opts.bindTabId;
    const stored = await chrome.storage.session.get(`tabState_${opts.bindTabId}`);
    _activeState = restoreTabState(stored[`tabState_${opts.bindTabId}`] as TabState | undefined);
    _tabStates.set(opts.bindTabId, _activeState);
  } else if (tabs[0]?.id != null) {
    const tabId = tabs[0].id;
    _activeTabId = tabId;
    const stored = await chrome.storage.session.get(`tabState_${tabId}`);
    _activeState = restoreTabState(stored[`tabState_${tabId}`] as TabState | undefined);
    _tabStates.set(tabId, _activeState);
  }

  // Register tab-cleanup listener during init (not at module load) so tests
  // can import state.ts without chrome.tabs being present first.
  initTabLifecycleListener();
}

let _tabLifecycleListenerRegistered = false;
function initTabLifecycleListener(): void {
  if (_tabLifecycleListenerRegistered) return;
  _tabLifecycleListenerRegistered = true;
  // Same-tab navigation (full load or SPA route change) makes the cached page
  // content stale — questions would otherwise be answered from the old page.
  chrome.tabs.onUpdated?.addListener((tabId: number, changeInfo: { url?: string }) => {
    if (changeInfo.url) invalidatePageIfNavigated(tabId, changeInfo.url);
  });
  chrome.tabs.onRemoved.addListener((tabId: number) => {
    _tabStates.delete(tabId);
    chrome.storage.session.remove(`tabState_${tabId}`);
    if (tabId === _activeTabId) {
      cancelScheduledPersist();
      _activeState = null;
      _activeTabId = null;
    }
  });
}

/** URL without its #fragment — in-page anchors don't change the content. */
export function pageUrlKey(url: string): string {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
}

/**
 * Drop the tab's cached page content if `url` is a different page than the
 * one it was extracted from. The next send re-extracts. Conversation history
 * is kept. Notifies `pageInvalidated` with the tab id.
 */
export function invalidatePageIfNavigated(tabId: number, url: string): void {
  const ts = _tabStates.get(tabId);
  if (!ts || !ts.pageContent) return;
  if (ts.pageUrl && pageUrlKey(ts.pageUrl) === pageUrlKey(url)) return;
  ts.pageContent = '';
  ts.pageTitle = '';
  ts.pageExcerpt = '';
  ts.pageUrl = '';
  ts.pageParagraphs = [];
  if (tabId === _activeTabId) ts.selectedText = '';
  persistForTab(tabId);
  notify('pageInvalidated', tabId);
}

// Backwards-compat: register the listener at module load for production use
// (mirrors the original behavior). initState() is idempotent and will not
// double-register. This keeps existing importers working without changes.
if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved) {
  initTabLifecycleListener();
}

// --- Global state fields ----------------------------------------------------

let _customSystemPrompt = '';
export function getCustomSystemPrompt(): string {
  return _customSystemPrompt;
}
export function setCustomSystemPrompt(v: string): void {
  _customSystemPrompt = v;
}

export interface QuickCommand {
  id?: string;
  name: string;
  prompt: string;
  icon?: string;
}

let _quickCommands: QuickCommand[] = [];
export function getQuickCommands(): QuickCommand[] {
  return _quickCommands;
}
export function setQuickCommands(v: QuickCommand[]): void {
  _quickCommands = v;
}

let _suggestQuestionsEnabled = true;
export function isSuggestQuestionsEnabled(): boolean {
  return _suggestQuestionsEnabled;
}
export function setSuggestQuestionsEnabled(v: boolean): void {
  _suggestQuestionsEnabled = v;
}

export function getActiveTabId(): number | null {
  return _activeTabId;
}

export function getStateForTab(tabId: number): TabState | null {
  return _tabStates.get(tabId) || null;
}

/** Immediate persist of a tab's state — used by history-ops at message boundaries. */
export function persistForTab(tabId: number): void {
  if (tabId === _activeTabId) cancelScheduledPersist();
  const ts = _tabStates.get(tabId);
  if (!ts) return;
  writeTabState(tabId, ts);
}

// --- Per-tab field accessors ------------------------------------------------
// Explicit getter/setter pairs — no runtime name synthesis. New fields are
// added to TabState (shared/types.ts) and get a pair here; grep-able and
// type-checked end to end.

export function getPageContent(): string {
  return _activeState?.pageContent ?? '';
}
export function setPageContent(v: string): void {
  if (!_activeState) return;
  _activeState.pageContent = v;
  schedulePersist();
}

export function getPageExcerpt(): string {
  return _activeState?.pageExcerpt ?? '';
}
export function setPageExcerpt(v: string): void {
  if (!_activeState) return;
  _activeState.pageExcerpt = v;
  schedulePersist();
}

export function getPageTitle(): string {
  return _activeState?.pageTitle ?? '';
}
export function setPageTitle(v: string): void {
  if (!_activeState) return;
  _activeState.pageTitle = v;
  schedulePersist();
}

export function getIsGenerating(): boolean {
  return _activeState?.isGenerating ?? false;
}
export function setIsGenerating(v: boolean): void {
  if (_activeTabId != null) setGeneratingForTab(_activeTabId, v);
}

/**
 * The single writer for a tab's generating flag — the tab may not be the
 * active one (a stream finishing in the background). Persists immediately and
 * notifies `isGenerating` subscribers when it is the active tab.
 */
export function setGeneratingForTab(tabId: number, v: boolean): void {
  const ts = _tabStates.get(tabId);
  if (!ts) return;
  ts.isGenerating = v;
  persistForTab(tabId);
  if (tabId === _activeTabId) notify('isGenerating', v);
}

export function getCurrentChatId(): string | null {
  return _activeState?.currentChatId ?? null;
}
export function setCurrentChatId(v: string | null): void {
  if (!_activeState) return;
  _activeState.currentChatId = v;
  schedulePersist();
}

// --- Conversation title (F16) --------------------------------------------------
// One title per conversation, following the TabState (survives tab switches
// and panel restarts through the session persist). Read via the active-scoped
// getter; the tab-scoped setter exists because the LLM generation may land
// while the tab is in the background (same reason as setCurrentChatIdForTab).

export function getChatTitle(): string {
  return _activeState?.chatTitle ?? '';
}
export function setChatTitle(v: string): void {
  if (!_activeState) return;
  _activeState.chatTitle = v;
  schedulePersist();
}

/**
 * Tab-scoped title writer: an async title generation (or a rename committed
 * just before a tab switch) must stamp ITS OWN tab — the active-scoped
 * setter would hijack the ACTIVE tab's title. Persists immediately.
 */
export function setChatTitleForTab(tabId: number, v: string): void {
  const ts = _tabStates.get(tabId);
  if (!ts) return;
  ts.chatTitle = v;
  persistForTab(tabId);
}

/**
 * Tab-scoped chat id writer: a background tab's first save must stamp ITS
 * OWN state — the active-scoped setter would hijack the ACTIVE tab's id
 * (cross-chat record corruption; see chat-save.ts).
 */
export function setCurrentChatIdForTab(tabId: number, v: string | null): void {
  const ts = _tabStates.get(tabId);
  if (!ts) return;
  ts.currentChatId = v;
  persistForTab(tabId);
}

export function getSelectedText(): string {
  return _activeState?.selectedText ?? '';
}
export function setSelectedText(v: string): void {
  if (!_activeState) return;
  _activeState.selectedText = v;
  schedulePersist();
}

export function getImageIndex(): number {
  return _activeState?.imageIndex ?? 0;
}
export function setImageIndex(v: number): void {
  if (!_activeState) return;
  _activeState.imageIndex = v;
  schedulePersist();
}

export function getIsPodcastGenerating(): boolean {
  return _activeState?.isPodcastGenerating ?? false;
}
export function setIsPodcastGenerating(v: boolean): void {
  if (!_activeState) return;
  _activeState.isPodcastGenerating = v;
  schedulePersist();
}

// --- Quiz session (F12) -------------------------------------------------------
// Commits are answer / streamed-question boundaries — persist immediately so a
// mid-quiz tab switch never loses progress. The tab may not be the active one
// (a quiz stream finishing in the background keeps committing).

export function getQuizSession(): QuizSession | null {
  return _activeState?.quizSession ?? null;
}

export function setQuizSessionForTab(tabId: number, v: QuizSession | null): void {
  const ts = _tabStates.get(tabId);
  if (!ts) return;
  ts.quizSession = v ?? undefined;
  persistForTab(tabId);
}

// --- Conversation history ---------------------------------------------------
// History mutations are message boundaries — they persist immediately rather
// than going through the debounced setter path.

export function getConversationHistory(): ChatMessage[] {
  return _activeState?.conversationHistory ?? [];
}
export function setConversationHistory(v: ChatMessage[]): void {
  if (!_activeState) return;
  _activeState.conversationHistory = ensureMessageIds(v);
  _activeState.branches = {};
  persistActiveNow();
}

export function pushConversation(msg: ChatMessage): void {
  if (!_activeState) return;
  _activeState.conversationHistory.push(msg);
  persistActiveNow();
}

export function spliceConversation(...args: Parameters<Array<ChatMessage>['splice']>): void {
  if (!_activeState) return;
  _activeState.conversationHistory.splice(...args);
  persistActiveNow();
}

export function clearConversation(): void {
  if (!_activeState) return;
  _activeState.conversationHistory = [];
  _activeState.branches = {};
  persistActiveNow();
}
