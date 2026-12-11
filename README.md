# Bot Hub

One web page to chat with all your bots, the same way you would in Discord.

- Bots **dial in** to the hub over a WebSocket, so they can run anywhere (server, desktop, Pi) without open ports.
- The sidebar shows every configured bot with a live online/offline dot.
- Replies render like Discord: markdown, embeds with colors and fields, images.
- Clickable command list (with a filter) and autocomplete, when the bot supports them.
- Attach files (button, paste or drag and drop) for bots that accept them: up to 10 files of 25 MB per message.
  The hub keeps them in the `uploads` Docker volume for 3 days, then deletes them.
- Unread badges, per-bot command history (↑/↓), drafts kept per bot, copy / send-again on hover,
  and shortcuts: <kbd>Alt</kbd>+<kbd>↑↓</kbd> switch bot, <kbd>Ctrl</kbd>+<kbd>/</kbd> commands.
- Password login with signed cookies and a lockout after 5 wrong attempts.
- Only dependency: `aiohttp`. Chat history stays in your browser.

```
browser ── https://bots.example.com ──► Nginx ──► hub :8095
                                                    ▲  ▲
                              wss://bots.example.com/bot  (each bot, with its own token)
```

## Setup on the server

```bash
git clone <this repo> bot-hub && cd bot-hub
cp .env.example .env && nano .env
./deploy.sh --force
```

In `.env`:

| Setting | What it does |
|---|---|
| `HUB_PASSWORD` | Password for the page (8+ characters) |
| `HUB_SECRET` | Long random string that signs login cookies |
| `BOT_TOKENS` | `botid:token` pairs, comma-separated, one per bot |
| `HUB_TITLE` | Name shown in the sidebar and browser tab |
| `HUB_HOST_PORT` | Host port Nginx forwards to (default `8095`) |
| `SESSION_DAYS` | How long a login lasts (default 30) |
| `UPLOAD_MAX_MB` | Largest file someone can attach (default 25) |
| `UPLOAD_KEEP_DAYS` | Days the hub keeps attached files (default 3) |

Generate secrets and tokens with:

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(32))"
```

Changing `HUB_PASSWORD` or `HUB_SECRET` logs everyone out.

### Nginx Proxy Manager

Add a proxy host:

- **Domain:** `bots.example.com`
- **Scheme / Forward host / Port:** `http`, the server's LAN IP, `8095`
- **Websockets Support: on** (required: bots and the page use WebSockets)
- **SSL:** Let's Encrypt, Force SSL

Check it with `https://bots.example.com/healthz`. It returns `{"ok": true, "bots_online": N}`.

### Auto-deploy

Same as the bots: `crontab -e`

```
*/5 * * * * /home/discordbot/bot-hub/deploy.sh >> /home/discordbot/bot-hub/deploy.log 2>&1
```

## Connecting a bot

1. Add it to the hub's `BOT_TOKENS`, e.g. `aoe2:<token>,music:<token2>`, and restart the hub (`./deploy.sh --force`).
2. Give the bot the URL and its token:
   - **AoE2 bot:** set `HUB_URL=wss://bots.example.com/bot` and `HUB_TOKEN=<token>` in its `.env`. It's built in.
   - **Other Python bots:** copy `client/hub_client.py` into the bot, then:

     ```python
     from hub_client import HubClient, text, embed

     async def on_message(message, user):
         return [text(f"You said **{message}**")]          # or embed(discord_embed.to_dict())

     hub = HubClient("wss://bots.example.com/bot", token, {"name": "Echo", "prefix": "!"}, on_message)
     asyncio.create_task(hub.run())                          # reconnects by itself
     ```

     To receive files, give `on_message` a third parameter. The page then shows an attach button for this bot:

     ```python
     async def on_message(message, user, attachments):
         for file in attachments:                            # .name .type .size
             data = await file.read()                        # bytes; or await file.text()
             path = await file.save()                        # or into hub_files/ in the bot's folder
     ```

     Files saved to `hub_files/` are deleted after 3 days (`HubClient(..., download_dir=..., keep_days=...)`).
     Move anything you want to keep elsewhere.
   - **Other languages:** implement [PROTOCOL.md](PROTOCOL.md). It's three message types.

## Development

```bash
pip install -r requirements-dev.txt
cp .env.example .env    # set HUB_PASSWORD, HUB_SECRET, BOT_TOKENS
python run.py           # http://localhost:8080
pytest
```

Locally, a bot connects with `HUB_URL=ws://localhost:8080/bot`.
