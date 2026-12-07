(() => {
  'use strict';

  const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
  const MAX_RETRY_AFTER_MS = 60000;
  const EXTENSION_PAGE_PREFIX = chrome.runtime.getURL('');
  const ORG_COOKIE = 'lastActiveOrg=';

  const NOT_SIGNED_IN = { ok: false, status: 401, error: 'Not signed in to claude.ai' };
  const INVALID_REQUEST = { ok: false, status: 0, error: 'Invalid request' };
  const UNKNOWN_REQUEST = { ok: false, status: 0, error: 'Unknown request' };
  const UNEXPECTED_LIST = { ok: false, status: 0, error: 'Unexpected list response' };
  const UNEXPECTED_ERROR = { ok: false, status: 0, error: 'Unexpected error' };

  const ROUTES = {
    listConversations: {
      list: true,
      path: (org) => `/api/organizations/${org}/chat_conversations_v2?limit=10000&offset=0`
    },
    listProjects: {
      list: true,
      path: (org) => `/api/organizations/${org}/projects`
    },
    getProject: {
      idKey: 'projectUuid',
      path: (org, id) => `/api/organizations/${org}/projects/${id}`
    },
    listProjectConversations: {
      list: true,
      idKey: 'projectUuid',
      path: (org, id) => `/api/organizations/${org}/projects/${id}/conversations_v2?limit=10000&offset=0`
    },
    getConversation: {
      idKey: 'conversationUuid',
      path: (org, id) => `/api/organizations/${org}/chat_conversations/${id}?tree=true&rendering_mode=messages&render_all_tools=true&consistency=strong`
    }
  };

  /**
   * Reads the active organization id from the lastActiveOrg cookie.
   * @returns {string | null}
   */
  function readOrgId() {
    const entry = document.cookie.split('; ').find((cookie) => cookie.startsWith(ORG_COOKIE));
    if (!entry) return null;
    return decodeURIComponent(entry.slice(ORG_COOKIE.length)) || null;
  }

  /**
   * Tells whether an HTTP status is worth retrying.
   * @param {number} status
   * @returns {boolean}
   */
  function isRetryableStatus(status) {
    return status === 429 || (status >= 500 && status <= 599);
  }

  /**
   * Waits for the given number of milliseconds.
   * @param {number} ms
   * @returns {Promise<void>}
   */
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Picks the wait before a retry: the backoff step, or Retry-After when it is larger (capped at 60 s).
   * @param {number} backoffMs
   * @param {Response | null} response
   * @returns {number}
   */
  function retryWaitMs(backoffMs, response) {
    const header = response?.headers.get('Retry-After');
    const seconds = Number(header);
    if (!header || !Number.isFinite(seconds)) return backoffMs;
    return Math.min(Math.max(seconds * 1000, backoffMs), MAX_RETRY_AFTER_MS);
  }

  /**
   * Builds the failure answer for an HTTP status.
   * @param {number} status
   * @returns {{ ok: false, status: number, error: string }}
   */
  function httpFailure(status) {
    return { ok: false, status, error: `HTTP ${status}` };
  }

  /**
   * Fetches a same-origin claude.ai path, retrying 429, 5xx and network errors.
   * @param {string} type request type, used in the warning on exhaustion
   * @param {string} path
   * @returns {Promise<{ response: Response } | { failure: object }>}
   */
  async function fetchWithRetry(type, path) {
    for (let attempt = 0; ; attempt += 1) {
      let response = null;
      try {
        response = await fetch(path, { credentials: 'include' });
      } catch {
        response = null;
      }
      if (response?.ok) return { response };
      if (response && !isRetryableStatus(response.status)) {
        return { failure: httpFailure(response.status) };
      }
      if (attempt >= RETRY_DELAYS_MS.length) {
        const status = response ? response.status : 0;
        console.warn(`Beneath Chat Export: ${type} failed after retries (status ${status})`);
        return { failure: response ? httpFailure(status) : { ok: false, status: 0, error: 'Network error' } };
      }
      await sleep(retryWaitMs(RETRY_DELAYS_MS[attempt], response));
    }
  }

  /**
   * Fetches a claude.ai path and parses its JSON body.
   * @param {string} type request type, used in the warning on exhaustion
   * @param {string} path
   * @returns {Promise<object>} { ok: true, data } or { ok: false, status, error }
   */
  async function getJson(type, path) {
    const result = await fetchWithRetry(type, path);
    if (result.failure) return result.failure;
    try {
      return { ok: true, data: await result.response.json() };
    } catch {
      return { ok: false, status: result.response.status, error: 'Invalid JSON' };
    }
  }

  /**
   * Returns the items of a list response: a bare array, or the array under `data`.
   * @param {unknown} json
   * @returns {unknown[] | null}
   */
  function unwrapList(json) {
    if (Array.isArray(json)) return json;
    if (Array.isArray(json?.data)) return json.data;
    return null;
  }

  /**
   * Answers one request from the extension page.
   * @param {object} request
   * @returns {Promise<object>} { ok: true, data } or { ok: false, status, error }
   */
  async function handleRequest(request) {
    const type = request?.type;
    if (type === 'ping') {
      const orgId = readOrgId();
      return orgId ? { ok: true, data: { orgId } } : NOT_SIGNED_IN;
    }
    const route = Object.hasOwn(ROUTES, type) ? ROUTES[type] : null;
    if (!route) return UNKNOWN_REQUEST;

    const id = route.idKey ? request[route.idKey] : '';
    if (route.idKey && (typeof id !== 'string' || id === '')) return INVALID_REQUEST;

    const orgId = readOrgId();
    if (!orgId) return NOT_SIGNED_IN;

    const path = route.path(encodeURIComponent(orgId), encodeURIComponent(id));
    const result = await getJson(type, path);
    if (!route.list || !result.ok) return result;

    const items = unwrapList(result.data);
    return items ? { ok: true, data: items } : UNEXPECTED_LIST;
  }

  /**
   * Accepts messages only from this extension's own pages.
   * @param {chrome.runtime.MessageSender} sender
   * @returns {boolean}
   */
  function isExtensionPage(sender) {
    if (sender.id !== chrome.runtime.id) return false;
    if (sender.tab === undefined) return true;
    return typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_PAGE_PREFIX);
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!isExtensionPage(sender)) return false;
    handleRequest(request)
      .catch(() => UNEXPECTED_ERROR)
      .then(sendResponse);
    return true;
  });
})();
