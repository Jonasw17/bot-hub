"""
Bot Hub client: connect any Python bot to the hub. Copy this file into your bot (needs aiohttp).

    from hub_client import HubClient, text

    async def on_message(message, user):
        return [text(f"You said: {message}")]

    client = HubClient("wss://bots.example.com/bot", token="...",
                       info={"name": "Echo", "prefix": "!", "commands": [{"name": "echo", "usage": "<text>"}]},
                       on_message=on_message)
    await client.run()          # reconnects forever; cancel the task to stop

on_message(text, user) returns a list of replies:
    text("**markdown**")                      plain message (Discord markdown)
    embed(discord_embed.to_dict())            a card; any Discord embed dict works
    image("https://...")                      an image
    buttons([("Next", "!next")])              clickable buttons; a click sends the value as a message
on_suggest(text) (optional) returns a list of strings for autocomplete.

To receive files people attach in the chat, give on_message a third parameter:

    async def on_message(message, user, attachments):
        for file in attachments:                  # Attachment: .name .type .size .url
            data = await file.read()              # the bytes (downloaded from the hub when asked)
            text = await file.text()              # or decoded as text
            path = await file.save()              # or saved to hub_files/ in the bot's folder

The page then shows an attach button for this bot (sent as "attachments": true in hello).
The hub keeps uploads for 3 days. Files saved to hub_files/ (download_dir) are deleted after
keep_days (3) as well, so move anything you want to keep somewhere else.

See PROTOCOL.md in the bot-hub repo for the wire format.
"""
import asyncio
import inspect
import json
import logging
import random
import re
import time
from dataclasses import dataclass, field
from pathlib import Path

import aiohttp

log = logging.getLogger('hub_client')

PROTOCOL_VERSION = 1


def text(content):
    return {'type': 'text', 'text': str(content)}


def embed(data):
    return {'type': 'embed', 'embed': data}


def image(url, alt=''):
    return {'type': 'image', 'url': url, 'alt': alt}


def buttons(items):
    """items: [(label, message to send when clicked), ...]"""
    return {'type': 'buttons', 'buttons': [{'label': label, 'value': value} for label, value in items]}


@dataclass
class Attachment:
    """A file someone attached to their message in the hub. The bytes stay on the hub until you
    read() or save() it (the hub keeps uploads for a few days)."""
    id: str
    name: str
    type: str       # MIME type as the browser reported it, e.g. "image/png"
    size: int
    url: str
    _client: object = field(default=None, repr=False, compare=False)

    async def read(self):
        async with self._client._download(self.url) as response:
            return await response.read()

    async def text(self, encoding='utf-8'):
        return (await self.read()).decode(encoding, errors='replace')

    async def save(self, folder=None):
        """Download into folder (default: the client's download_dir, cleaned after keep_days).
        Returns the file's path."""
        folder = Path(folder or self._client.download_dir)
        folder.mkdir(parents=True, exist_ok=True)
        name = re.sub(r'[^\w. -]', '_', self.name).strip(' .') or 'file'
        path = folder / f'{self.id[:8]}-{name}'
        async with self._client._download(self.url) as response:
            with open(path, 'wb') as f:
                async for chunk in response.content.iter_chunked(256 * 1024):
                    f.write(chunk)
        return path


def _takes_attachments(handler):
    try:
        params = inspect.signature(handler).parameters.values()
    except (TypeError, ValueError):
        return False
    positional = [p for p in params if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
    return len(positional) >= 3


def clean_old_files(folder, keep_days, now=None):
    """Delete files in folder older than keep_days. Returns how many were deleted."""
    folder = Path(folder)
    if not folder.is_dir():
        return 0
    cutoff = (now or time.time()) - keep_days * 86400
    removed = 0
    for path in folder.iterdir():
        try:
            if path.is_file() and path.stat().st_mtime < cutoff:
                path.unlink()
                removed += 1
        except OSError as e:
            log.warning("Could not delete old download %s: %s", path, e)
    return removed


class HubClient:
    def __init__(self, url, token, info, on_message, on_suggest=None, reply_timeout=25,
                 download_dir='hub_files', keep_days=3):
        self.url = url
        self.token = token
        self.info = info
        self.on_message = on_message
        self._wants_files = _takes_attachments(on_message)
        self.on_suggest = on_suggest
        self.reply_timeout = reply_timeout
        self.download_dir = download_dir
        self.keep_days = keep_days
        self.connected = asyncio.Event()
        self._ws = None
        self._session = None

    async def run(self):
        janitor = asyncio.create_task(self._clean_downloads()) if self._wants_files else None
        try:
            async with aiohttp.ClientSession() as session:
                self._session = session
                await self._connect_forever(session)
        finally:
            self._session = None
            if janitor:
                janitor.cancel()

    def _download(self, url):
        if self._session is None:
            raise RuntimeError('Not connected to Bot Hub')
        return self._session.get(url, headers={'Authorization': f'Bearer {self.token}'}, raise_for_status=True)

    async def _clean_downloads(self):
        while True:
            try:
                removed = await asyncio.to_thread(clean_old_files, self.download_dir, self.keep_days)
                if removed:
                    log.info("Deleted %d old file(s) from %s", removed, self.download_dir)
            except OSError as e:
                log.warning("Cleaning %s failed: %s", self.download_dir, e)
            await asyncio.sleep(3600)

    async def _connect_forever(self, session):
        delay = 1
        headers = {'Authorization': f'Bearer {self.token}'}
        while True:
            try:
                async with session.ws_connect(self.url, headers=headers, heartbeat=30,
                                              max_msg_size=4 * 1024 * 1024) as ws:
                    self._ws = ws
                    await self._serve(ws)
                    delay = 1   # the connection worked; reconnect quickly next time
            except asyncio.CancelledError:
                raise
            except aiohttp.WSServerHandshakeError as e:
                if e.status == 401:
                    log.error("Bot Hub rejected the token (check HUB_TOKEN and the hub's BOT_TOKENS)")
                    delay = 300
                else:
                    log.warning("Bot Hub handshake failed: %s", e)
            except aiohttp.ClientConnectorSSLError as e:
                hint = (" (the hub serves plain HTTP here: use ws:// instead of wss://)"
                        if 'WRONG_VERSION_NUMBER' in str(e) else "")
                log.warning("Bot Hub TLS handshake failed%s: %s", hint, e)
            except (aiohttp.ClientError, OSError, asyncio.TimeoutError) as e:
                log.warning("Bot Hub unreachable (%s): %s", type(e).__name__, e)
            except Exception:
                log.exception("Bot Hub connection crashed")
            finally:
                self._ws = None
                self.connected.clear()
            wait = delay + random.uniform(0, delay / 2)
            log.info("Reconnecting to Bot Hub in %.0fs", wait)
            await asyncio.sleep(wait)
            delay = min(delay * 2, 60) if delay < 300 else delay

    async def _serve(self, ws):
        await ws.send_json({'type': 'hello', 'protocol': PROTOCOL_VERSION, 'bot': self._hello_info()})
        tasks = set()
        try:
            async for msg in ws:
                if msg.type != aiohttp.WSMsgType.TEXT:
                    if msg.type == aiohttp.WSMsgType.ERROR:
                        break
                    continue
                try:
                    message = json.loads(msg.data)
                except ValueError:
                    continue
                kind = message.get('type')
                if kind == 'welcome':
                    log.info("Connected to Bot Hub as %r", message.get('bot_id'))
                    self.connected.set()
                elif kind in ('message', 'suggest'):
                    task = asyncio.create_task(self._answer(ws, message))
                    tasks.add(task)
                    task.add_done_callback(tasks.discard)
        finally:
            for task in tasks:
                task.cancel()
        if ws.close_code and ws.close_code >= 4000:
            log.warning("Bot Hub closed the connection (code %s)", ws.close_code)

    async def _answer(self, ws, message):
        request_id = message.get('id')
        try:
            if message['type'] == 'suggest':
                items = await self.on_suggest(message.get('text', '')) if self.on_suggest else []
                payload = {'type': 'suggestions', 'id': request_id, 'items': list(items or [])[:25]}
            else:
                args = [message.get('text', ''), message.get('user') or {}]
                if self._wants_files:
                    args.append(self._attachments(message))
                replies = await asyncio.wait_for(self.on_message(*args), self.reply_timeout)
                payload = {'type': 'reply', 'id': request_id, 'replies': list(replies or [])}
        except asyncio.CancelledError:
            raise
        except asyncio.TimeoutError:
            payload = {'type': 'error', 'id': request_id, 'error': 'The bot took too long to answer'}
        except Exception as e:
            log.exception("Error answering a Bot Hub message")
            payload = {'type': 'error', 'id': request_id, 'error': f'The bot hit an error: {e}'}
        try:
            await ws.send_json(payload)
        except (ConnectionResetError, RuntimeError):
            pass

    def _attachments(self, message):
        files = []
        for item in message.get('attachments') or []:
            if isinstance(item, dict) and isinstance(item.get('url'), str):
                files.append(Attachment(str(item.get('id') or ''), str(item.get('name') or 'file'),
                                        str(item.get('type') or 'application/octet-stream'),
                                        int(item.get('size') or 0), item['url'], self))
        return files

    def _hello_info(self):
        # A handler that takes attachments turns on the page's attach button, unless info says otherwise.
        return {'attachments': True, **self.info} if self._wants_files else self.info

    async def update_info(self, info):
        """Change the name/commands shown in the hub without reconnecting."""
        self.info = info
        if self._ws is not None and not self._ws.closed:
            await self._ws.send_json({'type': 'hello', 'protocol': PROTOCOL_VERSION, 'bot': self._hello_info()})
