# Beneath Chat Export

A small browser extension that exports the claude.ai chats you pick as one ZIP file. You can import that file into the Beneath app.

## Privacy

- The extension only talks to claude.ai, using your own signed-in session.
- No analytics. No remote code. No third-party services.
- The extension stores nothing.
- The export file stays on your computer until you move it.

## Permissions

- `https://claude.ai/*` (host permission): lets the extension read your chat list and chats from claude.ai.
- Content script on `https://claude.ai/*`: runs the requests inside the claude.ai page, so they use your normal session, the same way the site does.

No other permissions are requested.

## Install in Chrome

1. Download or clone this folder.
2. Open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick the folder.

## Use

1. Open claude.ai and sign in.
2. Click the **Beneath Chat Export** button in the toolbar.
3. Pick chats, or click **Pick all in this project**.
4. Click **Export** and save the ZIP file.
5. Import the ZIP file in Beneath. If the export was split, import each file.

## Output format

The ZIP is named `beneath-chat-export-<date>.zip`. It contains:

- `manifest.json`: the export date, the projects, and one entry per chat (`ok` or `failed`).
- `conversations/<uuid>.json`: each chat, as claude.ai returns it.

Exports of more than 500 chats are split into several ZIP files of up to 500 chats each, named
`beneath-chat-export-<date>-part-N-of-M.zip`. Each file has its own `manifest.json`.

File names use ids only, never chat titles. Full format: [docs/SPEC.md](docs/SPEC.md).

## Notes

- This uses claude.ai's internal web API. It is not a public API. It can change at any time and break the export.
- Not affiliated with Anthropic.
