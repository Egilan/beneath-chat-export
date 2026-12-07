'use strict';

const EXPORT_PAGE_PATH = 'page/index.html';

/**
 * Focuses the open export page, or opens a new one.
 * @returns {Promise<void>}
 */
async function openExportPage() {
  const url = chrome.runtime.getURL(EXPORT_PAGE_PATH);
  const [existing] = await chrome.tabs.query({ url });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url });
}

chrome.action.onClicked.addListener(openExportPage);
