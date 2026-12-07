# Claude QoL: how the export talks to claude.ai

Source: https://github.com/lugia19/Claude-QoL (GPL-3.0), branch `main`, latest commit read 2026-12-06. Raw files read via `https://raw.githubusercontent.com/lugia19/Claude-QoL/main/<path>`. Shared helpers come from the submodule https://github.com/lugia19/claude-ext-common (main branch, not the pinned commit).

Method note: WebFetch returned text without line numbers, so references are by function name. Endpoint strings were extracted by verbatim-quoting passes; the list-endpoint change was cross-checked against the commit diff. Nothing was run against claude.ai.

## 1. Architecture

- Export runs in a content script inside the claude.ai page, not the background worker. `content/isolated/exporter.js` is in the isolated-world content script block (`run_at: document_idle`) of `manifest_chrome.json`.
- `background.js` only sets up logging and opens the Ko-fi page on action click. No fetch to claude.ai, no cookies, no `chrome.downloads`.
- Auth: plain same-origin `fetch()` from the page. QoL sets no custom headers and no `credentials` option for export requests (`content/helpers/claude-api.js`, cross-cutting notes). Browser cookies do the auth.
- Permissions (`manifest_chrome.json`): `permissions: ["storage"]`. `host_permissions`: `https://claude.ai/*`, `https://api.elevenlabs.io/*`, `https://api.openai.com/*` (the last two are TTS, not needed for export).
- `content_scripts` matches: `https://claude.ai/*` only. Export code is in the isolated block (document_idle). The MAIN-world block is for page interception.
- There is no `manifest.json` in the repo tree, only `manifest_chrome.json`, `manifest_firefox.json`, `manifest_electron.json`.

## 2. Organization id

- Read from the `lastActiveOrg` cookie via `document.cookie`. Function `getActiveOrgId` in the common submodule, `claude/page.js`. Not cached, re-read on each call. Returns null if absent.
- No endpoint is used to find the org id. No `/api/organizations` or `/api/bootstrap` call for this.
- `getOrgId()` in `content/helpers/claude-api.js` wraps it and throws `Could not find organization ID` when empty.
- Project and conversation ids come from the page URL (`/project/` and `/chat/` segments, per the `page.js` summary; exact parsing not verified).

## 3. Listing conversations

- Endpoint: `GET /api/organizations/{orgId}/chat_conversations_v2?limit=10000&offset=0` (`content/isolated/exporter.js`, `handleBulkExport`).
- Changed on 2026-04-28 (commit `b546f4d`, "Move to conversations_v2 endpoints") from `/api/organizations/{orgId}/chat_conversations`. The old path is gone from QoL.
- Response: items are read from the `data` key of the JSON envelope.
- Pagination: none. One request, `limit=10000` and `offset=0` hard-coded, no loop. Accounts above 10000 conversations: behaviour unknown.
- Fields QoL reads from each item: `uuid`, `updated_at`, `current_leaf_message_uuid` (used for the cache-freshness hint). Fields `name`, `project_uuid`, `is_starred`, `model` are not read anywhere in the QoL code, so their presence in the list response is unverified.
- Date filter is client-side on `updated_at`.

## 4. Listing projects

- QoL does not list all projects. It takes the project id from the page and fetches that project:
  - `GET /api/organizations/{orgId}/projects/{projectId}` (`ClaudeProject.getData`): reads `name` and `prompt_template`.
  - `GET /api/organizations/{orgId}/projects/{projectId}/docs` (`ClaudeProject.getDocs`): array with `uuid`, `file_name`, `content`.
  - `GET /api/organizations/{orgId}/projects/{projectId}/files` (`ClaudeProject.getFiles`): array with `file_uuid`, `file_name`.
  - `GET /api/organizations/{orgId}/files/{file_uuid}/contents` (`ClaudeProject.contentsUrl`): file bytes.
- Conversations of one project: a project-specific endpoint, `GET /api/organizations/{orgId}/projects/{projectId}/conversations_v2?limit=10000&offset=0` (`handleBulkExport`). Not a filter on `project_uuid`.
- No pagination for projects either.

## 5. Fetching one conversation

- Endpoint: `GET /api/organizations/{orgId}/chat_conversations/{conversationId}?tree=true&rendering_mode=messages&render_all_tools=true&consistency=strong` (`ClaudeConversation._treeUrl`, `content/helpers/claude-api.js`). All four params are hard-coded.
- The whole parsed JSON response is kept as `conversationData` (`getData`). QoL does not pick keys, so the raw_json export is the server response with `chat_messages` filtered. The top-level keys you listed (`project_uuid`, `is_starred`, `model`, `summary`, `created_at`, `settings`) are therefore what the server sends; QoL does not read them itself.
- Branches: the response carries the full tree, not only the current branch. Evidence: `parseRawClaudeJson` (import side) walks back from `current_leaf_message_uuid` via `parent_message_uuid` and warns when branches exist. The HTML export also renders only the branch from the leaf.
- Messages per `chat_messages` item: `uuid`, `parent_message_uuid`, `sender`, `content[]`, `attachments`, `files` (names used by QoL; `index` and `text` not checked in code).
- `consistency=strong` has no documented meaning in the code.
- Delete: `DELETE /api/organizations/{orgId}/chat_conversations/{conversationId}` (not needed for export).

## 6. Pacing and errors

- Bulk export: 2 lanes (even and odd index) run with `Promise.all`, each lane sequential.
- Delay after each conversation that needed an API call (cache miss): `Math.min(2000, 100 + total)` ms, where total is the conversation count. Not applied after a lane's last item.
- Project metadata (`getData`, `getDocs`, `getFiles`): 3 requests in parallel, no delay.
- Project file downloads: sequential, no delay, `response.ok` checked, failures logged and skipped.
- ZIP/HTML image and file downloads: 200 ms between items.
- No 429 detection, no retry, no backoff anywhere. Non-OK responses throw or log, and the bulk loop skips the failed item and continues. A failed list request aborts the whole export.

## 7. Export packaging

- Bulk project ZIP name: `Claude_project_export_{projectName}_{projectId}.zip`. Bulk non-project: `Claude_bulk_export_{YYYY-MM-DD}.zip`.
- One file per conversation, at the ZIP root, named `Claude_export_{safeName}_{conversationId}.{ext}`. `safeName` is the title with `<>:"/\|?*` replaced by `_`, or `untitled`. Same name pattern in single and bulk mode.
- Raw JSON format: value `raw_json`, extension `.json`. Modal label is the literal `Anthropic JSON (.json)`, not "Claude JSON". Content: `JSON.stringify` (2-space indent) of the whole conversation object with `chat_messages` filtered to the exported set. Also the import error text `Invalid Claude JSON format: missing chat_messages array` exists.
- Project extras in the ZIP:
  - `project_instructions.txt` at root, only when `prompt_template` is a non-empty string. Content: the project's instruction text. Not a transcript. This is the only `.txt` the exporter adds.
  - `project_files/` folder: docs as `makeUniqueFilename(docFileName, doc.uuid)`, files as `makeUniqueFilename(file_name, file_uuid)`. The unique-name helper inserts `-{uuid}` before the extension.
- ZIP library: JSZip (`lib/jszip.min.js`), `generateAsync({ type: 'blob' })`.
- Download: `saveBlob(...)`. Not found in the files read (`ui/components.js`, `ui/cards.js`, `file-download.js`). `chrome.downloads` is not used by the export code. Anchor-click is likely but unverified.
- Other `.txt` names (`conversation.txt`, `chatlog.txt`) are import-side only.

## 8. Other things needed for a reliable project export

- Request headers: none for the export GETs. The only special headers in the repo are for Bard/Connect RPCs (`bardRpcRequest` in `common/net/net.js`): `connect-protocol-version: 1`, `x-organization-uuid`, `anthropic-client-platform: web_claude_ai`, `credentials: include`. Not used by export.
- Endpoints for attachments:
  - Code-execution files: `GET /api/organizations/{orgId}/conversations/{conversationId}/wiggle/download-file?path=` (path URL-encoded).
  - Generated images: `GET /api/{orgId}/files/{fileUuid}/preview` (note: no `organizations` segment).
- Cache freshness uses `updated_at` and `current_leaf_message_uuid`. Commit `a687e96` (2026-08-04) changed freshness to also judge by the selected leaf.
- Commit history since 2026-10 is mostly claude.ai UI tracking (headers, i18n, buttons). No commit found that changes the export endpoints after 2026-04-28. Search returned 12 endpoint-related commits; only `b546f4d` is an endpoint change for export.
- Org id depends on a logged-in claude.ai tab with the `lastActiveOrg` cookie present.

## Gaps

- Actual response shape of `chat_conversations_v2` and `projects/{id}/conversations_v2` items (name, project_uuid, is_starred, model): no QoL code reads them, no fixtures in repo. Not verified.
- Actual tree response shape (`summary`, `model`, `created_at`, `text` empty, `index`): not in repo as fixtures; only inferred from QoL's raw passthrough.
- Whether the list endpoint is complete above 10000 conversations: not handled, not verified.
- Exact projectId parsing from the URL (`page.js` details were not fully shown).
- Whether a 429 is ever returned: QoL has no handling, so no evidence either way.
- `saveBlob` implementation: not located.
- Pinned `common` submodule commit: only the `main` branch of `claude-ext-common` was read; the pinned commit could differ.
- Line numbers: not obtained (see method note).
