/**
 * Finds a claude.ai tab and sends bridge requests to its content script (content/bridge.js).
 */

const CLAUDE_URL_PATTERN = 'https://claude.ai/*';

export class BridgeError extends Error {
  /**
   * @param {number} status HTTP status, or 0 for network/other errors.
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
  }
}

export class BridgeUnavailableError extends Error {
  /**
   * @param {string} [message]
   */
  constructor(message = 'Open claude.ai and sign in, then try again.') {
    super(message);
    this.name = 'BridgeUnavailableError';
  }
}

async function send(chromeApi, tabId, message) {
  try {
    return await chromeApi.tabs.sendMessage(tabId, message);
  } catch {
    return undefined;
  }
}

function orderCandidates(tabs, focusedTabId) {
  const focused = tabs.find((tab) => tab.id === focusedTabId);
  const rest = tabs
    .filter((tab) => tab.id !== focusedTabId)
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return focused ? [focused, ...rest] : rest;
}

export class BridgeClient {
  #chromeApi;
  #tabId;
  #orgId;

  /**
   * @param {object} chromeApi
   * @param {number} tabId
   * @param {string|null} orgId
   */
  constructor(chromeApi, tabId, orgId) {
    this.#chromeApi = chromeApi;
    this.#tabId = tabId;
    this.#orgId = orgId;
  }

  get orgId() {
    return this.#orgId;
  }

  /**
   * Finds the claude.ai tab that answers a ping. Prefers the active tab of the last focused window,
   * then the most recently accessed tab.
   * @param {object} [chromeApi] The chrome extension API object.
   * @returns {Promise<BridgeClient>}
   * @throws {BridgeError} 401 when not signed in to claude.ai.
   * @throws {BridgeUnavailableError} No claude.ai tab, or none answers.
   */
  static async connect(chromeApi = globalThis.chrome) {
    const tabs = await chromeApi.tabs.query({ url: CLAUDE_URL_PATTERN });
    if (!tabs?.length) throw new BridgeUnavailableError();
    const [focused] = await chromeApi.tabs.query({ url: CLAUDE_URL_PATTERN, active: true, lastFocusedWindow: true });
    for (const tab of orderCandidates(tabs, focused?.id)) {
      const answer = await send(chromeApi, tab.id, { type: 'ping' });
      if (answer?.ok) return new BridgeClient(chromeApi, tab.id, answer.data?.orgId ?? null);
      if (answer?.status === 401) throw new BridgeError(401, 'Not signed in to claude.ai');
    }
    throw new BridgeUnavailableError();
  }

  /**
   * Sends one request to the content script of the connected tab.
   * @param {object} req Bridge request, e.g. `{ type: 'listConversations' }`.
   * @returns {Promise<any>} The response `data`.
   * @throws {BridgeError} The content script answered with an error.
   * @throws {BridgeUnavailableError} The tab closed, reloaded, or did not answer.
   */
  async request(req) {
    const answer = await send(this.#chromeApi, this.#tabId, req);
    if (!answer) throw new BridgeUnavailableError('The claude.ai tab stopped answering. Reload it and try again.');
    if (answer.ok) return answer.data;
    throw new BridgeError(answer.status, answer.error || `HTTP ${answer.status}`);
  }

  /** @returns {Promise<any[]>} Raw conversation list items. */
  listConversations() {
    return this.request({ type: 'listConversations' });
  }

  /** @returns {Promise<any[]>} Raw project list items. */
  listProjects() {
    return this.request({ type: 'listProjects' });
  }

  /**
   * @param {string} uuid
   * @returns {Promise<object>} Raw project object.
   */
  getProject(uuid) {
    return this.request({ type: 'getProject', projectUuid: uuid });
  }

  /**
   * @param {string} uuid
   * @returns {Promise<any[]>} Raw conversation list items of one project.
   */
  listProjectConversations(uuid) {
    return this.request({ type: 'listProjectConversations', projectUuid: uuid });
  }

  /**
   * @param {string} uuid
   * @returns {Promise<object>} Raw conversation with messages.
   */
  getConversation(uuid) {
    return this.request({ type: 'getConversation', conversationUuid: uuid });
  }
}
