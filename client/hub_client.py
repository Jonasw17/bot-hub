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

See PROTOCOL.md in the bot-hub repo for the wire format.
"""
import asyncio
import json
import logging
import random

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


class HubClient:
    def __init__(self, url, token, info, on_message, on_suggest=None, reply_timeout=25):
        self.url = url
        self.token = token
        self.info = info
        self.on_message = on_message
        self.on_suggest = on_suggest
        self.reply_timeout = reply_timeout
        self.connected = asyncio.Event()
        self._ws = None

    async def run(self):
        delay = 1
        async with aiohttp.ClientSession(headers={'Authorization': f'Bearer {self.token}'}) as session:
            while True:
                try:
                    async with session.ws_connect(self.url, heartbeat=30, max_msg_size=4 * 1024 * 1024) as ws:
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
        await ws.send_json({'type': 'hello', 'protocol': PROTOCOL_VERSION, 'bot': self.info})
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
                replies = await asyncio.wait_for(
                    self.on_message(message.get('text', ''), message.get('user') or {}), self.reply_timeout)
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

    async def update_info(self, info):
        """Change the name/commands shown in the hub without reconnecting."""
        self.info = info
        if self._ws is not None and not self._ws.closed:
            await self._ws.send_json({'type': 'hello', 'protocol': PROTOCOL_VERSION, 'bot': info})
