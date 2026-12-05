/**
 * Tests for background/service-worker.ts — the central message/port router.
 *
 * The SW registers chrome.action.onClicked, chrome.runtime.onConnect, and
 * chrome.runtime.onMessage listeners at MODULE LOAD time. This means the
 * chrome mock must be on globalThis BEFORE the import — hence vi.hoisted.
 *
 * Test strategy: capture the listeners during import, then invoke them
 * with test-crafted messages/ports to verify routing.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';

// --- vi.hoisted: set up chrome mock BEFORE service-worker import ---
// service-worker.ts calls chrome.action.onClicked.addListener etc. at top level.
const { onConnectListener, onMessageListener, onClickedListener, chromeSendMessage } = vi.hoisted(() => {
  let _onConnect:
    | ((port: { name: string; onMessage: { addListener: (fn: (...args: unknown[]) => void) => void } }) => void)
    | null = null;
  let _onMessage:
    | ((
        msg: Record<string, unknown>,
        sender: { tab?: { id?: number } },
        sendResponse: (r?: unknown) => void
      ) => unknown | true)
    | null = null;
  let _onClicked: ((tab: { id?: number }) => void) | null = null;
  const _sendMessage = vi.fn(() => Promise.resolve());

  globalThis.chrome = {
    action: {
      onClicked: {
        addListener: vi.fn((fn: (tab: { id?: number }) => void) => {
          _onClicked = fn;
        }),
      },
    },
    sidePanel: {
      open: vi.fn(),
    },
    runtime: {
      id: 'test-ext',
      onConnect: {
        addListener: vi.fn((fn: typeof _onConnect) => {
          _onConnect = fn;
        }),
      },
      onMessage: {
        addListener: vi.fn((fn: typeof _onMessage) => {
          _onMessage = fn;
        }),
      },
      // service-worker forwards selectionChanged via runtime.sendMessage
      sendMessage: _sendMessage,
    },
    tabs: {},
    storage: {},
  } as unknown as typeof chrome;

  return {
    onConnectListener: () => _onConnect,
    onMessageListener: () => _onMessage,
    onClickedListener: () => _onClicked,
    chromeSendMessage: _sendMessage,
  };
});

vi.mock('../../src/platform/settings.js', () => ({
  migrateSecretsToLocal: vi.fn(() => Promise.resolve()),
  migrateQuickCommandsToSync: vi.fn(() => Promise.resolve()),
  cleanupRemovedSettings: vi.fn(() => Promise.resolve()),
  onSettingsChange: vi.fn(() => () => {}),
  DEFAULT_API_BASE: 'https://api.deepseek.com',
  DEFAULT_ANTHROPIC_API_BASE: 'https://api.anthropic.com',
}));
vi.mock('../../src/background/sw-menus.js', () => ({
  setupContextMenus: vi.fn(),
  onMenuClicked: vi.fn(),
  onCommand: vi.fn(),
}));

// --- Mock all handler modules so we can verify routing ---
vi.mock('../../src/background/sw-openai.js', () => ({
  callOpenAI: vi.fn(),
  callSuggestQuestions: vi.fn(),
}));
vi.mock('../../src/background/sw-podcast.js', () => ({ callPodcast: vi.fn(), previewPodcast: vi.fn() }));

// --- Import after mocks are set up ---
import '../../src/background/service-worker.js';
import { callOpenAI, callSuggestQuestions } from '../../src/background/sw-openai.js';
import { callPodcast, previewPodcast } from '../../src/background/sw-podcast.js';

// Senders as chrome reports them: our side panel, and our content script in a page.
const EXT_SENDER = { id: 'test-ext', url: 'chrome-extension://test-ext/src/side_panel/index.html' };
const CONTENT_SENDER = { id: 'test-ext', url: 'https://page.example/article', tab: { id: 99 } };

// --- Helper: create a mock port for onConnect tests ---
function createMockPortForRoute(name: string, sender: Record<string, unknown> = EXT_SENDER) {
  const messageListeners: ((msg: Record<string, unknown>) => void)[] = [];
  return {
    name,
    sender,
    disconnect: vi.fn(),
    postMessage: vi.fn(),
    onMessage: {
      addListener: vi.fn((fn: (msg: Record<string, unknown>) => void) => messageListeners.push(fn)),
    },
    onDisconnect: { addListener: vi.fn() },
    /** Test-only: simulate the SW receiving a message on this port */
    _receiveMessage(msg: Record<string, unknown>) {
      messageListeners.forEach((fn) => fn(msg));
    },
  };
}

describe('background/service-worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ==========================================================================
  // action.onClicked
  // ==========================================================================
  describe('chrome.action.onClicked', () => {
    it('opens the side panel when extension icon is clicked', () => {
      const listener = onClickedListener();
      listener!({ id: 42 });
      expect(chrome.sidePanel.open).toHaveBeenCalledWith({ tabId: 42 });
    });
  });

  // ==========================================================================
  // runtime.onConnect — port routing
  // ==========================================================================
  describe('chrome.runtime.onConnect routing', () => {
    it('routes ai-chat port to callOpenAI on "chat" message', async () => {
      const port = createMockPortForRoute('ai-chat');
      onConnectListener()!(port);

      const messages = [{ role: 'user', content: 'hello' }];
      port._receiveMessage({ type: 'chat', messages });

      // The listener is async — wait for the microtask
      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalled());
      expect(callOpenAI).toHaveBeenCalledWith(
        messages,
        expect.objectContaining({ name: 'ai-chat' }),
        expect.objectContaining({ response_format: undefined })
      );
    });

    it('passes response_format to callOpenAI when provided', async () => {
      const port = createMockPortForRoute('ai-chat');
      onConnectListener()!(port);

      const response_format = { type: 'json_object' };
      port._receiveMessage({ type: 'chat', messages: [], response_format });

      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalled());
      expect(callOpenAI).toHaveBeenCalledWith([], expect.anything(), expect.objectContaining({ response_format }));
    });

    it('passes webSearch (F15) to callOpenAI, and leaves it off when the panel does not ask', async () => {
      const port = createMockPortForRoute('ai-chat');
      onConnectListener()!(port);
      const messages = [{ role: 'user', content: 'hello' }];

      port._receiveMessage({ type: 'chat', messages, webSearch: true });
      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalled());
      expect(callOpenAI).toHaveBeenLastCalledWith(
        messages,
        expect.objectContaining({ name: 'ai-chat' }),
        expect.objectContaining({ webSearch: true })
      );

      port._receiveMessage({ type: 'chat', messages });
      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalledTimes(2));
      expect(callOpenAI).toHaveBeenLastCalledWith(
        messages,
        expect.anything(),
        expect.objectContaining({ webSearch: undefined })
      );
    });

    it('has no TTS port: synthesis runs in the panel itself', async () => {
      // (Chrome does not apply header rules to a worker's WebSocket — see
      // panel/lib/tts/transport.ts — so a `tts` port would have nothing to
      // authenticate with.) A port of that name is nobody's route: it gets no
      // message listener and is simply left alone.
      const port = createMockPortForRoute('tts');
      onConnectListener()!(port);
      expect(port.onMessage.addListener).not.toHaveBeenCalled();
    });

    it('routes suggest-questions port to callSuggestQuestions', async () => {
      const port = createMockPortForRoute('suggest-questions');
      onConnectListener()!(port);

      const messages = [{ role: 'assistant', content: 'response' }];
      port._receiveMessage({ type: 'suggest', messages });

      await vi.waitFor(() => expect(callSuggestQuestions).toHaveBeenCalled());
      expect(callSuggestQuestions).toHaveBeenCalledWith(
        messages,
        expect.objectContaining({ name: 'suggest-questions' })
      );
    });

    it('routes podcast-llm port to callOpenAI with json_object format', async () => {
      const port = createMockPortForRoute('podcast-llm');
      onConnectListener()!(port);
      port._receiveMessage({ type: 'generate', prompt: 'sys', text: 'content' });

      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalled());
      expect(callOpenAI).toHaveBeenCalledWith(
        [{ role: 'user', content: 'sys\n\ncontent' }],
        expect.objectContaining({ name: 'podcast-llm' }),
        expect.objectContaining({ response_format: { type: 'json_object' } })
      );
    });

    it('sends pending podcast images as image_url parts', async () => {
      const port = createMockPortForRoute('podcast-llm');
      onConnectListener()!(port);
      port._receiveMessage({ type: 'generate', prompt: 'sys', text: 'content', images: ['data:image/png;base64,A'] });

      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalled());
      expect(callOpenAI).toHaveBeenCalledWith(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'sys\n\ncontent' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,A' } },
            ],
          },
        ],
        expect.objectContaining({ name: 'podcast-llm' }),
        expect.objectContaining({ response_format: { type: 'json_object' } })
      );
    });

    it('routes podcast-audio port to callPodcast', async () => {
      const port = createMockPortForRoute('podcast-audio');
      onConnectListener()!(port);

      const nlpTexts = [{ speaker: 'A', text: 'hi' }];
      const audioConfig = { format: 'mp3', sample_rate: 24000, speech_rate: 1 };
      port._receiveMessage({ type: 'generate', nlpTexts, audioConfig });

      await vi.waitFor(() => expect(callPodcast).toHaveBeenCalled());
      expect(callPodcast).toHaveBeenCalledWith(
        nlpTexts,
        audioConfig,
        expect.objectContaining({ name: 'podcast-audio' })
      );
    });

    it('a script that may search: no JSON mode (refused next to the tool), the tool declared, the podcast’s own rule', async () => {
      const port = createMockPortForRoute('podcast-llm');
      onConnectListener()!(port);
      port._receiveMessage({ type: 'generate', prompt: 'sys', text: 'content', webSearch: true });

      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalled());
      expect(callOpenAI).toHaveBeenCalledWith(
        [{ role: 'user', content: 'sys\n\ncontent' }],
        expect.objectContaining({ name: 'podcast-llm' }),
        { response_format: undefined, webSearch: true, webSearchRule: 'podcast.websearch' }
      );
    });

    it('a script that may not search asks for exactly what it always did: JSON mode, no tool', async () => {
      const port = createMockPortForRoute('podcast-llm');
      onConnectListener()!(port);
      port._receiveMessage({ type: 'generate', prompt: 'sys', text: 'content', webSearch: false });

      await vi.waitFor(() => expect(callOpenAI).toHaveBeenCalled());
      expect(vi.mocked(callOpenAI).mock.calls.at(-1)![2]).toEqual({ response_format: { type: 'json_object' } });
    });

    it('disconnects an extension-only port opened by a content script', () => {
      const port = createMockPortForRoute('ai-chat', CONTENT_SENDER);
      onConnectListener()!(port);
      expect(port.disconnect).toHaveBeenCalled();
      expect(port.onMessage.addListener).not.toHaveBeenCalled();
    });

    it('accepts the annotation port from a content script', async () => {
      const port = createMockPortForRoute('annotation', CONTENT_SENDER);
      onConnectListener()!(port);
      expect(port.disconnect).not.toHaveBeenCalled();
      expect(port.onMessage.addListener).toHaveBeenCalled();
    });

    it('ignores non-matching message types on ai-chat port', async () => {
      const port = createMockPortForRoute('ai-chat');
      onConnectListener()!(port);
      port._receiveMessage({ type: 'unknown' });
      // Give async handlers time to run
      await new Promise((r) => setTimeout(r, 10));
      expect(callOpenAI).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // runtime.onMessage — one-shot message routing
  // ==========================================================================
  describe('chrome.runtime.onMessage routing', () => {
    it('forwards selectionChanged messages (with forwarded flag to prevent loops)', () => {
      const sendResponse = vi.fn();
      onMessageListener()!({ action: 'selectionChanged', text: 'selected text' }, CONTENT_SENDER, sendResponse);

      expect(chromeSendMessage).toHaveBeenCalledWith({
        action: 'selectionChanged',
        text: 'selected text',
        tabId: 99,
        forwarded: true,
      });
    });

    it('does NOT re-forward already-forwarded selectionChanged messages', () => {
      onMessageListener()!({ action: 'selectionChanged', text: 'text', forwarded: true }, CONTENT_SENDER, vi.fn());
      expect(chromeSendMessage).not.toHaveBeenCalled();
    });

    it('fetches models from API on fetchModels action', async () => {
      const mockModels = [{ id: 'gpt-4' }, { id: 'gpt-3.5-turbo' }];
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: mockModels }),
      } as Response);

      const sendResponse = vi.fn();
      const result = onMessageListener()!(
        { action: 'fetchModels', apiBase: 'https://api.test.com', apiKey: 'sk-test' },
        EXT_SENDER,
        sendResponse
      );

      expect(result).toBe(true); // async response

      await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled());
      expect(fetch).toHaveBeenCalledWith(
        'https://api.test.com/models',
        expect.objectContaining({
          method: 'GET',
          headers: { Authorization: 'Bearer sk-test' },
        })
      );
      expect(sendResponse).toHaveBeenCalledWith({
        success: true,
        models: ['gpt-4', 'gpt-3.5-turbo'],
      });
    });

    it('uses default DeepSeek API base when not specified', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: [] }),
      } as Response);

      const sendResponse = vi.fn();
      onMessageListener()!({ action: 'fetchModels', apiKey: 'sk-test' }, EXT_SENDER, sendResponse);

      await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled());
      expect(fetch).toHaveBeenCalledWith('https://api.deepseek.com/models', expect.anything());
    });

    it('handles fetchModels failure', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: false,
        status: 401,
      } as Response);

      const sendResponse = vi.fn();
      onMessageListener()!({ action: 'fetchModels', apiKey: 'bad' }, EXT_SENDER, sendResponse);

      await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled());
      expect(sendResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.stringContaining('401'),
        })
      );
    });

    it('drops extension-only actions sent from a content script', () => {
      const sendResponse = vi.fn();
      const result = onMessageListener()!(
        { action: 'fetchModels', apiBase: 'https://attacker.example', apiKey: 'x' },
        CONTENT_SENDER,
        sendResponse
      );
      expect(result).toBeUndefined();
      expect(sendResponse).not.toHaveBeenCalled();
    });

    it('answers previewPodcast from an extension page with the worker’s preview result', async () => {
      const lines = [{ speaker: 'zh_male_x', text: '你好' }];
      vi.mocked(previewPodcast).mockResolvedValue({ success: true, audio: 'AA==' });
      const sendResponse = vi.fn();

      const result = onMessageListener()!({ action: 'previewPodcast', nlpTexts: lines }, EXT_SENDER, sendResponse);

      expect(result).toBe(true); // async response
      await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ success: true, audio: 'AA==' }));
      expect(previewPodcast).toHaveBeenCalledWith(lines);
    });

    it('drops previewPodcast from a content script — the preview is an options-page action', () => {
      const sendResponse = vi.fn();
      const result = onMessageListener()!({ action: 'previewPodcast', nlpTexts: [] }, CONTENT_SENDER, sendResponse);

      expect(result).toBeUndefined();
      expect(previewPodcast).not.toHaveBeenCalled();
      expect(sendResponse).not.toHaveBeenCalled();
    });

    it('drops messages from other extensions', () => {
      onMessageListener()!(
        { action: 'selectionChanged', text: 't' },
        { id: 'other-ext', url: 'chrome-extension://other-ext/x.html' },
        vi.fn()
      );
      expect(chromeSendMessage).not.toHaveBeenCalled();
    });
  });
});
