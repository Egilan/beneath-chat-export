# Beneath Chat Export - Spec (v1)

A small, open-source browser extension that exports chosen claude.ai chats as one ZIP that the Beneath app can
import. It only does export. It is meant to be easy to read and vet.

## Principles

- Runs only on claude.ai. Requests go only to claude.ai, using the person's own logged-in session.
- No analytics, no remote code, no third-party services, no data kept after the download.
- Plain JavaScript (ES modules), Manifest V3, no build step, no npm dependencies. Every file is readable as shipped.
- Permissions: the narrowest set that works (`host_permissions` for `https://claude.ai/*`, plus `downloads` only if
  the download method needs it). Every permission is explained in README.md.
- Chrome first; Firefox (MV3) should work with at most a small manifest difference.

## Architecture

Endpoint facts: `docs\claude-api-notes.md`.

```
manifest.json         MV3. host_permissions: https://claude.ai/*. No other permissions.
background.js         Service worker. Toolbar click opens page/index.html in a new tab. Nothing else.
content/bridge.js     Content script on https://claude.ai/* (classic script, document_idle). The ONLY code that
                      calls claude.ai: same-origin fetch, the page's own cookies, no custom headers.
page/index.html       The extension's own page: picking, export run, download.
page/app.js           UI + export run (ES module).
page/bridge-client.js Finds a claude.ai tab and talks to content/bridge.js (ES module).
page/zip.js           ZIP writer, deflate with stored fallback (ES module).
page/styles.css
tests/                Node tests (node --test), no dependencies.
```

### Bridge protocol (page -> content script)

`chrome.tabs.sendMessage(tabId, request)`; the content script answers with `{ ok: true, data }` or
`{ ok: false, status, error }` (`status` = HTTP status, or 0 for network/other errors).

| request | data |
|---|---|
| `{ type: 'ping' }` | `{ orgId }`; `ok: false, status: 401` when no `lastActiveOrg` cookie (not signed in) |
| `{ type: 'listConversations' }` | array: raw items of `chat_conversations_v2?limit=10000&offset=0` (`data`) |
| `{ type: 'listProjects' }` | array: raw items of `GET /api/organizations/{orgId}/projects` (unverified endpoint; may fail) |
| `{ type: 'getProject', projectUuid }` | raw project object |
| `{ type: 'listProjectConversations', projectUuid }` | array: raw items of `projects/{id}/conversations_v2?limit=10000&offset=0` |
| `{ type: 'getConversation', conversationUuid }` | raw conversation: `chat_conversations/{id}?tree=true&rendering_mode=messages&render_all_tools=true&consistency=strong` |

- The bridge retries 429, 5xx and network errors up to 4 times (1 s, 2 s, 4 s, 8 s; honours `Retry-After`).
- List responses may be an array or an object with `data`; the bridge always returns the array.

### Finding projects (page)

1. `listProjects`. If it works: for each project, `listProjectConversations` (3 at a time) gives membership.
2. Else, if list items carry `project_uuid`: group by it; names via `getProject` per distinct id.
3. Else: one flat list, no groups (the page says projects could not be read).

Chats in no project go to "Not in a project".

### No claude.ai tab

The page looks for an open `https://claude.ai/*` tab. None, or `ping` fails: it says "Open claude.ai and sign in,
then try again" with a button that opens claude.ai and a Retry button.

## Picking chats

- The list shows projects first, then "Not in a project". Each group has "Pick all in this project".
- Each chat row: checkbox, title, last updated date, star marker when starred.
- Filters: title search, date range (by last updated), "Starred only".
- A counter shows how many chats are picked. "Export N chats" starts the export.
- Picking all of a large project must be one click; no per-chat clicking needed.

## Export

- Fetch each picked chat in full: the whole message tree (`tree=true`), including branches you moved away from
  after editing or regenerating. `current_leaf_message_uuid` marks the branch the web app shows; the importer walks
  back from it through `parent_message_uuid`. The key can be missing (empty chats).
- A few requests at a time (default 3), with retry and backoff on 429 / 5xx. Progress: "12 of 308".
- Cancel stops further requests; nothing is downloaded on cancel.
- A chat that fails after retries is listed in the manifest as failed; the export still completes.
- Exports are split into parts of at most `CHATS_PER_PART` (500) chats, in pick order. Each part is its own ZIP with its
  own manifest. One part: `beneath-chat-export-<yyyy-mm-dd>.zip`. Several: `beneath-chat-export-<yyyy-mm-dd>-part-N-of-M.zip`.
- One part downloads straight away. Several parts are listed on the done screen, each with its own Download button
  (browsers block a run of automatic downloads).

## ZIP format (`beneath-chat-export`, version 1)

```
beneath-chat-export-<yyyy-mm-dd>.zip                  (or -part-N-of-M.zip when split)
  manifest.json
  conversations/<conversation-uuid>.json
```

- File names contain ids only, never titles.
- A part's `manifest.json` lists only that part's chats and the projects used in it. When there is more than one
  part, it also has `"part": N` and `"partCount": M` (1-based). A single-file export has neither field.
- `conversations/<uuid>.json`: the conversation exactly as claude.ai returns it (web API shape: `uuid`, `name`,
  `created_at`, `updated_at`, `project_uuid`, `is_starred`, `model`, `current_leaf_message_uuid`, `chat_messages[]`
  with `uuid`, `parent_message_uuid`, `sender`, `content[]`, ...). No changes, no trimming.
- `manifest.json`:

```json
{
  "format": "beneath-chat-export",
  "formatVersion": 1,
  "source": "claude",
  "exportedAt": "2026-12-07T18:00:00.000Z",
  "extensionVersion": "0.1.0",
  "projects": [{ "uuid": "...", "name": "..." }],
  "conversations": [
    { "uuid": "...", "file": "conversations/<uuid>.json", "projectUuid": "... or null", "status": "ok" },
    { "uuid": "...", "file": null, "projectUuid": null, "status": "failed", "error": "HTTP 500" }
  ]
}
```

- `projects` lists only projects that have at least one exported chat.
- ZIP entries are deflated (method 8, `CompressionStream('deflate-raw')`) and stored (method 0) when deflate does not
  make them smaller. Written by our own small ZIP writer (CRC-32, local headers, central directory, UTF-8 names).
  No third-party ZIP library.
- `page/zip.js` API: `class ZipWriter { add(name: string, data: Uint8Array | string): Promise<void>; toBlob(): Blob }`.
  Strings are UTF-8 encoded. `add` reserves the name when called, so a duplicate name is rejected even when two adds run
  at once. `toBlob` returns a Blob built from parts (no single giant buffer). Max 65,535 entries and 4 GiB total (no
  ZIP64): `add` rejects past those limits. Dates: the export time in DOS format.

## Download

- Saved through the browser's normal download (the person chooses where). Getting the file to the phone is up to
  the person in v1 (cloud drive, email, cable).

## Not in v1

- ChatGPT, attachments/images content, QR relay to the phone, keyword search inside messages.
