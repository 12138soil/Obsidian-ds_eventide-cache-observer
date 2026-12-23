# Changelog

## 0.2.1 — 2026-12-23

- Add a **History limit** control directly to the dashboard’s Current window card, and an explicit Apply button in the settings page.
- Applying a smaller limit now trims the oldest records immediately and persists the smaller ring without restarting the gateway.
- Settings updates are only applied on Apply (or Enter in settings), so typing a partial number cannot temporarily trim the history to an unintended value.

## 0.2.0 — 2026-12-23

### Diagnostics

- Record DeepSeek `finish_reason`, `completion_tokens_details.reasoning_tokens`, and a derived `truncated` flag for every completion.
- Show `Output limit reached` in the dashboard when a response ends with `finish_reason=length`, and display reasoning token usage on request rows.
- Keep new metadata in the existing `history.json` record shape without breaking old records.

### Optional cache-safe budget handling

- Add the experimental **Cache-safe budget message** setting (default off). When enabled, the gateway replaces Eventide's per-turn numeric `Context budget:` system message with one constant guidance message before forwarding.
- The original Eventide transcript and stored settings are not rewritten; only the upstream request body is changed.
- Record how many budget messages were replaced and expose the mode in the report/dashboard.

### Updates and settings

- Settings, DeepSeek key, gateway token and history remain in their existing locations. Updating the plugin code does not remove `data.json` or `history.json`.
- Existing 0.1.0 settings are preserved; new fields receive defaults through the settings merge.
- Keep the `SecretStorage` IDs unchanged, so secrets remain effective after update.

## 0.1.0 — 2026-12-23

- Initial Obsidian Desktop plugin: loopback OpenAI-compatible gateway, SSE pass-through, DeepSeek cache usage collection, prefix comparison and labels, native settings and dashboard.
