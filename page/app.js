/**
 * Extension page: finds claude.ai, lets the person pick chats, runs the export and saves the ZIP.
 * Plain DOM. One screen at a time inside #app.
 */

import { BridgeClient, BridgeError, BridgeUnavailableError } from './bridge-client.js';
import { CHATS_PER_PART, filterConversations, groupByProject, loadLibrary, runExport } from './model.js';

const CLAUDE_URL = 'https://claude.ai/';
const OPEN_MESSAGE = 'Open claude.ai and sign in, then try again. If claude.ai is already open, reload that tab first.';
const SIGN_IN_MESSAGE = 'Sign in to claude.ai, then try again.';
const PROJECTS_NOTE = 'Projects could not be read, so all chats are in one list.';
const CANCELLED_NOTE = 'Export cancelled. Nothing was saved.';
const SEARCH_DEBOUNCE_MS = 150;
const DOWNLOAD_URL_LIFETIME_MS = 60000;

const app = document.getElementById('app');

const state = {
  client: null,
  conversations: [],
  projects: [],
  projectsKnown: true,
  picks: new Map(),
  filters: { query: '', from: '', to: '', starredOnly: false },
  run: null,
  searchTimer: 0,
  ui: null,
};

/**
 * @typedef {object} PickingUi
 * @property {HTMLInputElement} search
 * @property {HTMLInputElement} from
 * @property {HTMLInputElement} to
 * @property {HTMLInputElement} starred
 * @property {HTMLElement} list
 * @property {HTMLElement} pickedCount
 * @property {HTMLButtonElement} clearPicksButton
 * @property {HTMLButtonElement} exportButton
 * @property {GroupView[]} groups
 */

/**
 * @typedef {object} GroupView
 * @property {string|null} projectUuid
 * @property {string} name
 * @property {object[]} conversations Filtered chats of the group, newest first.
 * @property {Map<string, HTMLInputElement>} rows Rendered row checkboxes by uuid.
 * @property {boolean} rendered
 * @property {HTMLElement} pickedEl
 * @property {HTMLButtonElement} pickButton
 * @property {HTMLElement} summary
 * @property {HTMLElement} rowsEl
 * @property {HTMLDetailsElement} details
 */

/**
 * Creates a DOM element. Keys with "-" or "role" are set as attributes, all others as properties.
 * @param {string} tag
 * @param {Record<string, any>} props
 * @param {...(Node|string)} children
 * @returns {HTMLElement}
 */
function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key.includes('-') || key === 'role') node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children);
  return node;
}

/**
 * @param {string} label
 * @param {(event: Event) => void} onClick
 * @param {'primary'|'secondary'} [variant]
 * @returns {HTMLButtonElement}
 */
function button(label, onClick, variant = 'secondary') {
  const node = h('button', { type: 'button', class: `btn btn-${variant}` }, label);
  node.addEventListener('click', onClick);
  return node;
}

/**
 * @param {number} count
 * @returns {string} e.g. "1 chat" or "12 chats".
 */
function countLabel(count) {
  return `${count} ${count === 1 ? 'chat' : 'chats'}`;
}

/**
 * @param {...Node} children
 * @returns {HTMLElement} Focusable screen section.
 */
function screen(...children) {
  return h('section', { class: 'screen', tabIndex: -1 }, ...children);
}

/**
 * @param {...Node} nodes
 * @returns {HTMLElement}
 */
function actions(...nodes) {
  return h('div', { class: 'actions' }, ...nodes);
}

/**
 * Replaces the page content with one screen and moves focus to it.
 * @param {HTMLElement} section
 */
function render(section) {
  app.replaceChildren(section);
  section.focus();
}

/** Opens claude.ai in a new tab. */
function openClaude() {
  chrome.tabs.create({ url: CLAUDE_URL });
}

/** Shows the connecting screen. */
function showConnecting() {
  render(screen(h('p', { class: 'status' }, 'Looking for claude.ai…')));
}

/**
 * @returns {HTMLElement} The progress line; the caller updates its text.
 */
function showLoading() {
  const line = h('p', { class: 'muted', 'aria-live': 'polite' });
  render(screen(h('p', { class: 'status' }, 'Reading your chats…'), line));
  return line;
}

/**
 * @param {string} message
 * @param {boolean} picksKept
 */
function showUnavailable(message, picksKept) {
  render(
    screen(
      h('p', { class: 'status' }, message),
      picksKept ? h('p', { class: 'muted' }, 'Your picks are kept.') : '',
      actions(button('Open claude.ai', openClaude, 'primary'), button('Try again', () => connect())),
    ),
  );
}

/**
 * Routes an error to the matching screen.
 * @param {unknown} error
 * @param {boolean} picksKept True when the error happened during an export.
 */
function showFailure(error, picksKept) {
  if (error instanceof BridgeError && error.status === 401) {
    showUnavailable(SIGN_IN_MESSAGE, picksKept);
  } else if (error instanceof BridgeUnavailableError) {
    showUnavailable(OPEN_MESSAGE, picksKept);
  } else {
    const message = error instanceof Error ? error.message : String(error);
    render(
      screen(
        h('p', { class: 'status' }, `Something went wrong: ${message}`),
        actions(button('Try again', () => connect(), 'primary')),
      ),
    );
  }
}

/**
 * @param {{ done: number, total: number }} progress
 * @returns {string}
 */
function loadingText({ done, total }) {
  return total > 0 ? `Reading projects: ${done} of ${total}` : '';
}

/**
 * Finds the claude.ai tab, loads the chat library and shows the picking screen.
 */
async function connect() {
  showConnecting();
  try {
    state.client = await BridgeClient.connect(chrome);
    const line = showLoading();
    const library = await loadLibrary(state.client, {
      onProgress: (progress) => {
        line.textContent = loadingText(progress);
      },
    });
    state.conversations = library.conversations;
    state.projects = library.projects;
    state.projectsKnown = library.projectsKnown;
    showPicking();
  } catch (error) {
    showFailure(error, false);
  }
}

/**
 * @param {string} value "YYYY-MM-DD" from a date input.
 * @returns {Date|null} Local midnight of that day.
 */
function parseDay(value) {
  if (!value) return null;
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day);
}

/**
 * @returns {{ query: string, from: Date|null, to: Date|null, starredOnly: boolean }}
 */
function filterOptions() {
  const { query, from, to, starredOnly } = state.filters;
  return { query, from: parseDay(from), to: parseDay(to), starredOnly };
}

/**
 * @returns {boolean} True while any filter narrows the list.
 */
function filtersActive() {
  const { query, from, to, starredOnly } = state.filters;
  return Boolean(query.trim() || from || to || starredOnly);
}

/**
 * @returns {PickingUi}
 */
function createPickingUi() {
  return {
    search: h('input', { type: 'search', value: state.filters.query, autocomplete: 'off' }),
    from: h('input', { type: 'date', value: state.filters.from }),
    to: h('input', { type: 'date', value: state.filters.to }),
    starred: h('input', { type: 'checkbox', checked: state.filters.starredOnly }),
    list: h('div', { class: 'groups' }),
    pickedCount: h('p', { class: 'picked-count', 'aria-live': 'polite' }),
    clearPicksButton: button('Clear picks', () => clearPicks()),
    exportButton: button('Export', () => startExport(), 'primary'),
    groups: [],
  };
}

/**
 * Builds the filter toolbar and wires its inputs to the filters.
 * @param {PickingUi} ui
 * @returns {HTMLElement}
 */
function buildToolbar(ui) {
  ui.search.addEventListener('input', () => {
    state.filters.query = ui.search.value;
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(renderGroups, SEARCH_DEBOUNCE_MS);
  });
  ui.from.addEventListener('change', () => {
    state.filters.from = ui.from.value;
    renderGroups();
  });
  ui.to.addEventListener('change', () => {
    state.filters.to = ui.to.value;
    renderGroups();
  });
  ui.starred.addEventListener('change', () => {
    state.filters.starredOnly = ui.starred.checked;
    renderGroups();
  });
  return h(
    'div',
    { class: 'toolbar' },
    h('label', { class: 'field' }, h('span', {}, 'Search titles'), ui.search),
    h(
      'div',
      { class: 'field-row' },
      h('label', { class: 'field' }, h('span', {}, 'From'), ui.from),
      h('label', { class: 'field' }, h('span', {}, 'To'), ui.to),
      h('label', { class: 'check' }, ui.starred, h('span', {}, 'Starred only')),
      button('Clear filters', () => clearFilters()),
    ),
  );
}

/** Resets all filters and rebuilds the list. Picks are kept. */
function clearFilters() {
  clearTimeout(state.searchTimer);
  state.filters = { query: '', from: '', to: '', starredOnly: false };
  const ui = state.ui;
  ui.search.value = '';
  ui.from.value = '';
  ui.to.value = '';
  ui.starred.checked = false;
  renderGroups();
}

/**
 * Shows the picking screen with the current filters and picks.
 * @param {string} [notice] Shown above the list (e.g. after a cancelled export).
 */
function showPicking(notice = '') {
  const ui = createPickingUi();
  state.ui = ui;
  const toolbar = buildToolbar(ui);
  renderGroups();
  refreshFooter();
  render(
    screen(
      toolbar,
      state.projectsKnown ? '' : h('p', { class: 'note' }, PROJECTS_NOTE),
      notice ? h('p', { class: 'notice', role: 'status' }, notice) : '',
      ui.list,
      h(
        'footer',
        { class: 'footer' },
        h('div', { class: 'footer-count' }, ui.pickedCount),
        h('div', { class: 'footer-actions' }, ui.clearPicksButton, ui.exportButton),
      ),
    ),
  );
}

/**
 * Filters the library and rebuilds the group list. Picks are not touched.
 */
function renderGroups() {
  const ui = state.ui;
  const filtered = filterConversations(state.conversations, filterOptions());
  const groups = groupByProject(filtered, state.projects)
    .map((group) => (state.projectsKnown ? group : { ...group, name: 'All chats' }))
    .map(createGroupView);
  ui.groups = groups;
  ui.list.replaceChildren(
    ...(groups.length
      ? groups.map((view) => view.details)
      : [h('p', { class: 'muted' }, 'No chats match these filters.')]),
  );
}

/**
 * @param {{ projectUuid: string|null, name: string, conversations: object[] }} group
 * @returns {GroupView}
 */
function createGroupView(group) {
  const view = {
    projectUuid: group.projectUuid,
    name: group.name,
    conversations: group.conversations,
    rows: new Map(),
    rendered: false,
    pickedEl: h('span', { class: 'group-picked' }),
    pickButton: h('button', { type: 'button', class: 'btn btn-secondary btn-small' }),
    summary: h('summary', { class: 'group-summary' }),
    rowsEl: h('div', { class: 'chat-list' }),
    details: h('details', { class: 'group', open: filtersActive() }),
  };
  view.pickButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    pickGroup(view);
  });
  view.summary.append(
    h('span', { class: 'group-name' }, group.name),
    h('span', { class: 'group-count' }, countLabel(group.conversations.length)),
    view.pickedEl,
    view.pickButton,
  );
  view.details.append(view.summary, view.rowsEl);
  view.details.addEventListener('toggle', () => {
    if (view.details.open) renderRows(view);
  });
  if (view.details.open) renderRows(view);
  refreshGroup(view);
  return view;
}

/**
 * Renders the chat rows of a group once; later calls do nothing.
 * @param {GroupView} view
 */
function renderRows(view) {
  if (view.rendered) return;
  view.rendered = true;
  view.rowsEl.replaceChildren(...view.conversations.map((item) => chatRow(item, view)));
}

/**
 * @param {object} item Chat list item.
 * @param {GroupView} view
 * @returns {HTMLElement}
 */
function chatRow(item, view) {
  const input = h('input', { type: 'checkbox', checked: state.picks.has(item.uuid) });
  input.addEventListener('change', () => setPicked(item, view, input.checked));
  view.rows.set(item.uuid, input);
  const title = item.name.trim() ? item.name : 'Untitled chat';
  return h(
    'div',
    { class: 'chat-row' },
    h('label', { class: 'chat-main' }, input, h('span', { class: 'chat-title' }, title)),
    item.updatedAt
      ? h('time', { class: 'chat-date', dateTime: item.updatedAt.toISOString() }, item.updatedAt.toLocaleDateString())
      : '',
    item.isStarred ? h('span', { class: 'chat-star', role: 'img', 'aria-label': 'Starred' }, '★') : '',
  );
}

/**
 * @param {string|null} projectUuid
 * @returns {number} Picked chats of that project. Filters do not change this count.
 */
function countPicksIn(projectUuid) {
  let count = 0;
  for (const item of state.picks.values()) {
    if ((item.projectUuid ?? null) === projectUuid) count += 1;
  }
  return count;
}

/**
 * Updates one group's picked count, pick button and summary label.
 * @param {GroupView} view
 */
function refreshGroup(view) {
  const total = view.conversations.length;
  const allPicked = view.conversations.every((item) => state.picks.has(item.uuid));
  const pickedInProject = countPicksIn(view.projectUuid);
  const pickedText = pickedInProject > 0 ? `${pickedInProject} picked` : '';
  view.pickedEl.textContent = pickedText;
  view.pickButton.textContent = allPicked ? 'Unpick all' : `Pick all ${total}`;
  view.pickButton.setAttribute(
    'aria-label',
    allPicked ? `Unpick all chats in ${view.name}` : `Pick all ${total} chats in ${view.name}`,
  );
  view.summary.setAttribute(
    'aria-label',
    [view.name, countLabel(total), pickedText].filter(Boolean).join(', '),
  );
}

/**
 * Picks or unpicks every chat of a group that passes the current filters.
 * @param {GroupView} view
 */
function pickGroup(view) {
  const unpick = view.conversations.every((item) => state.picks.has(item.uuid));
  for (const item of view.conversations) {
    if (unpick) state.picks.delete(item.uuid);
    else state.picks.set(item.uuid, item);
  }
  for (const input of view.rows.values()) input.checked = !unpick;
  refreshGroup(view);
  refreshFooter();
}

/**
 * @param {object} item Chat list item.
 * @param {GroupView} view
 * @param {boolean} picked
 */
function setPicked(item, view, picked) {
  if (picked) state.picks.set(item.uuid, item);
  else state.picks.delete(item.uuid);
  refreshGroup(view);
  refreshFooter();
}

/** Drops every pick and clears the visible checkboxes. */
function clearPicks() {
  state.picks.clear();
  for (const view of state.ui.groups) {
    for (const input of view.rows.values()) input.checked = false;
    refreshGroup(view);
  }
  refreshFooter();
}

/** Updates the picked counter and the footer buttons. */
function refreshFooter() {
  const { pickedCount, exportButton, clearPicksButton } = state.ui;
  const count = state.picks.size;
  pickedCount.textContent = `${countLabel(count)} picked`;
  exportButton.textContent = `Export ${countLabel(count)}`;
  exportButton.disabled = count === 0;
  clearPicksButton.disabled = count === 0;
}

/**
 * @returns {object[]} Picked list items in the order the picking screen lists them.
 */
function pickedInDisplayOrder() {
  const ordered = [];
  const placed = new Set();
  for (const group of groupByProject(state.conversations, state.projects)) {
    for (const item of group.conversations) {
      if (!state.picks.has(item.uuid) || placed.has(item.uuid)) continue;
      placed.add(item.uuid);
      ordered.push(state.picks.get(item.uuid));
    }
  }
  for (const [uuid, item] of state.picks) {
    if (!placed.has(uuid)) ordered.push(item);
  }
  return ordered;
}

/**
 * @param {number} done
 * @param {number} total
 * @returns {string}
 */
function exportingText(done, total) {
  return `Exporting ${done} of ${total}`;
}

/**
 * Shows the exporting screen.
 * @param {number} total
 * @param {AbortController} controller
 * @returns {{ label: HTMLElement, failed: HTMLElement, bar: HTMLProgressElement }}
 */
function showExporting(total, controller) {
  const label = h('p', { class: 'status' }, exportingText(0, total));
  const failed = h('p', { class: 'muted' });
  const bar = h('progress', { max: total, value: 0 });
  render(
    screen(
      h('div', { class: 'progress-block', 'aria-live': 'polite' }, label, failed),
      bar,
      actions(button('Cancel', () => cancelExport(controller))),
    ),
  );
  return { label, failed, bar };
}

/**
 * @param {{ label: HTMLElement, failed: HTMLElement, bar: HTMLProgressElement }} view
 * @param {{ done: number, total: number, failed: number }} progress
 */
function updateExporting(view, { done, total, failed: failedCount }) {
  view.label.textContent = exportingText(done, total);
  view.failed.textContent = failedCount > 0 ? `${failedCount} failed` : '';
  view.bar.value = done;
}

/**
 * Fetches the picked chats and saves the ZIP.
 */
async function startExport() {
  const controller = new AbortController();
  state.run = controller;
  const picked = pickedInDisplayOrder();
  const progress = showExporting(picked.length, controller);
  try {
    const result = await runExport({
      client: state.client,
      picked,
      projects: state.projects,
      extensionVersion: chrome.runtime.getManifest().version,
      signal: controller.signal,
      onProgress: (update) => {
        if (state.run === controller) updateExporting(progress, update);
      },
    });
    if (state.run !== controller) return;
    state.run = null;
    showDone(result);
  } catch (error) {
    if (state.run !== controller) return;
    state.run = null;
    showFailure(error, true);
  }
}

/**
 * Stops the export and returns to picking. Results of the stopped run are ignored.
 * @param {AbortController} controller
 */
function cancelExport(controller) {
  if (state.run !== controller) return;
  state.run = null;
  controller.abort();
  showPicking(CANCELLED_NOTE);
}

/**
 * Saves the ZIP through a temporary object URL.
 * @param {{ blob: Blob, fileName: string }} result
 */
function download({ blob, fileName }) {
  const url = URL.createObjectURL(blob);
  h('a', { href: url, download: fileName }).click();
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
}

/**
 * One row per ZIP file with its own Download button. The button has the file name as its accessible name.
 * @param {{ blob: Blob, fileName: string }} part
 * @returns {HTMLElement}
 */
function partRow(part) {
  const saveButton = button('Download', () => download(part));
  saveButton.setAttribute('aria-label', `Download ${part.fileName}`);
  return h('div', { class: 'chat-row' }, h('span', { class: 'chat-title' }, part.fileName), saveButton);
}

/**
 * Shows the done screen. A single file downloads straight away. Several files are listed with a Download
 * button each, since browsers block a run of automatic downloads.
 * @param {{ parts: { blob: Blob, fileName: string, manifest: { conversations: { status: string }[] } }[], failedCount: number }} result
 */
function showDone({ parts, failedCount: failed }) {
  const saved = parts.reduce(
    (total, part) => total + part.manifest.conversations.filter((entry) => entry.status === 'ok').length,
    0,
  );
  const [single] = parts;
  const isSplit = parts.length > 1;
  render(
    screen(
      h(
        'p',
        { class: 'status' },
        isSplit ? `Saved ${countLabel(saved)} in ${parts.length} files.` : `Saved ${countLabel(saved)} to ${single.fileName}.`,
      ),
      isSplit ? h('p', { class: 'muted' }, `Split into files of up to ${CHATS_PER_PART} chats each.`) : '',
      isSplit ? h('div', { class: 'chat-list' }, ...parts.map(partRow)) : '',
      failed > 0
        ? h(
            'p',
            { class: 'muted' },
            `${countLabel(failed)} could not be read and ${failed === 1 ? 'is' : 'are'} listed as failed in ${isSplit ? 'its' : 'the'} file.`,
          )
        : '',
      actions(
        isSplit ? '' : button('Download again', () => download(single)),
        button('Pick more chats', () => showPicking()),
      ),
    ),
  );
  if (!isSplit) download(single);
}

connect();
