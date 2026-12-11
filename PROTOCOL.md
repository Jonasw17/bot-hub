# Bot Hub protocol (v1)

Bots connect **to** the hub over a WebSocket, so a bot needs no open ports and can run anywhere.
Any language works; for Python, copy `client/hub_client.py` into your bot.

## Connecting

```
GET wss://bots.example.com/bot
Authorization: Bearer <this bot's token from BOT_TOKENS>
```

- A wrong or missing token gets `401` and no WebSocket.
- The token decides the bot's id (`aoe2:...` → id `aoe2`), so one bot can't pretend to be another.
- If the same bot connects again, the old connection is closed (code `4000`).
- Send a WebSocket ping at least every 60 seconds (aiohttp: `heartbeat=30`) so Nginx keeps the connection open.

All messages are JSON text frames.

## 1. Bot → hub: `hello` (first message, within 10 seconds)

```json
{
  "type": "hello",
  "protocol": 1,
  "bot": {
    "name": "AoE2 Companion",
    "description": "Age of Empires II civs, units and counters",
    "avatar": "https://cdn.discordapp.com/avatars/...png",
    "color": 5793266,
    "prefix": "?",
    "placeholder": "e.g. ?unit knight",
    "attachments": true,
    "commands": [
      {"name": "unit", "usage": "<unit> [civ]", "description": "Unit stats", "group": "Units"}
    ]
  }
}
```

Every field in `bot` is optional. `color` is a number or `"#5865f2"`. The command list drives the
clickable command chips on the page. `attachments: true` turns on the page's attach button
(see below); without it the hub refuses files for this bot. Send `hello` again at any time to update the info.

The hub answers `{"type": "welcome", "bot_id": "aoe2"}`.

## 2. Hub → bot: `message`

```json
{"type": "message", "id": "a1b2c3", "text": "?unit knight", "user": {"name": "web", "id": "9f2c41d0a7b3e6c8"}}
```

`user.id` is a random id the page stores per browser (missing for old pages). Everyone shares
the hub login, so it identifies a browser, not a person; use it for per-visitor state such as
quiz progress.

When someone attaches files (only to bots that said `"attachments": true`), the message lists
them. `text` may then be empty:

```json
{"type": "message", "id": "a1b2c3", "text": "what's in this?", "user": {"name": "web"},
 "attachments": [{"id": "6P6d1ZzCfFe2-6kMUH5j5Q", "name": "build.png", "type": "image/png", "size": 48213,
                  "url": "https://bots.example.com/files/6P6d1ZzCfFe2-6kMUH5j5Q"}]}
```

Download a file with your token: `GET <url>` with `Authorization: Bearer <token>`. A bot can only
download files that were sent to it. The page uploads files to the hub over HTTP (`POST /upload`),
so a file never travels inside a WebSocket message.

- At most 10 files per message and `UPLOAD_MAX_MB` (default 25) per file.
- `name` has no folders in it. `type` is the MIME type the browser reported
  (`application/octet-stream` if unknown).
- The hub deletes files after `UPLOAD_KEEP_DAYS` (default 3). Download them when the message arrives,
  or within those days.

Answer with the same `id`, within 30 seconds:

```json
{"type": "reply", "id": "a1b2c3", "replies": [
  {"type": "text", "text": "**Markdown** like Discord: `code`, ~~strike~~, [links](https://...), <t:1700000000:R>"},
  {"type": "embed", "embed": {"title": "Knight", "color": 16711680, "description": "...",
                              "fields": [{"name": "HP", "value": "100", "inline": true}],
                              "footer": {"text": "..."}, "thumbnail": {"url": "https://..."}}},
  {"type": "image", "url": "https://...", "alt": "..."},
  {"type": "buttons", "buttons": [{"label": "A. Britons", "value": "?quiz answer 3f9a B"}]}
]}
```

A click on a button sends its `value` as a normal `message` (the chat shows the `label`).

`embed` is exactly a Discord embed dict, so discord.py bots can send `embed.to_dict()`.
Or fail it: `{"type": "error", "id": "a1b2c3", "error": "Something broke"}`.

## 3. Hub → bot: `suggest` (optional, for autocomplete)

```json
{"type": "suggest", "id": "d4e5f6", "text": "?unit kni"}
```

Answer within 5 seconds with full replacement texts for the input box:

```json
{"type": "suggestions", "id": "d4e5f6", "items": ["?unit Knight", "?unit Knight Britons"]}
```

Bots that don't support autocomplete can answer with an empty list or ignore it (the hub gives up after 5 seconds).
