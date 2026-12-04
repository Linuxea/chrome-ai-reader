/**
 * Platform layer — `chrome.declarativeNetRequest` session rules: the only way
 * a browser can put a header on a WebSocket handshake, because the WebSocket
 * API cannot set request headers.
 *
 * Where this works, learned in a real browser (2026-12-04, Chrome 159;
 * Chromium issue 40815149): a `modifyHeaders` rule IS applied to a WebSocket
 * upgrade requested by an extension PAGE — the side panel, a tab — and is NOT
 * applied to one requested by the extension's own service worker. A socket
 * that needs an injected header has to be opened from a page; see
 * panel/lib/tts/transport.ts.
 *
 * Session rules do not survive a browser restart, but they do survive a
 * service-worker / page teardown: whoever installs one removes it right after
 * the handshake and sweeps a leftover at startup (the rule carries a secret).
 */

export interface SessionHeaderRule {
  id: number;
  /** Anchored URL prefix, e.g. `|wss://host/path/`. */
  urlFilter: string;
  resourceTypes: string[];
  /** Restricts the rule to these tabs; `[-1]` = requests that belong to no tab. Omit for any. */
  tabIds?: number[];
  headers: Record<string, string>;
}

/** Install (or replace) one session rule that sets request headers on matching requests. */
export async function setSessionHeaderRule(rule: SessionHeaderRule): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.declarativeNetRequest) {
    throw new Error('declarativeNetRequest is unavailable');
  }
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [rule.id],
    addRules: [
      {
        id: rule.id,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: Object.entries(rule.headers).map(([header, value]) => ({ header, operation: 'set', value })),
        },
        condition: {
          urlFilter: rule.urlFilter,
          resourceTypes: rule.resourceTypes,
          ...(rule.tabIds ? { tabIds: rule.tabIds } : {}),
        },
      } as unknown as chrome.declarativeNetRequest.Rule,
    ],
  });
}

/** Remove session rules by id. Idempotent, and never throws (a rule that is already gone is fine). */
export async function removeSessionRules(ids: number[]): Promise<void> {
  if (!ids.length) return;
  if (typeof chrome === 'undefined' || !chrome.declarativeNetRequest) return;
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids }).catch(() => {});
}
