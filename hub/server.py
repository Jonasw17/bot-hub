"""
The hub: a web page where you chat with your bots, and a WebSocket endpoint bots connect to.

    browser  --(cookie login)-->  /ws    --\
                                            hub routes messages by bot id
    bot      --(Bearer token)-->  /bot   --/

Bots dial out to the hub, so they can run anywhere (no open ports needed on their side).
See PROTOCOL.md for the message format.
"""
import asyncio
import hashlib
import html
import json
import logging
import os
import re
import secrets
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from aiohttp import WSMsgType, web

from hub.auth import COOKIE_NAME, LoginLimiter, Sessions, check_password
from hub.uploads import INLINE_TYPES, UploadTooBig, Uploads

log = logging.getLogger('hub')

STATIC_DIR = Path(__file__).parent / 'static'
VERSIONED_ASSETS = ('app.js', 'markdown.js', 'style.css')
MAX_TEXT = 2000
MAX_COMMANDS = 100
HELLO_TIMEOUT = 10
VISITOR_RE = re.compile(r'^[A-Za-z0-9_-]{8,64}$')
MAX_FILES = 10           # per message
JANITOR_INTERVAL = 3600  # seconds between sweeps of old uploads

SETTINGS = web.AppKey('settings', object)
HUB = web.AppKey('hub', object)
SESSIONS = web.AppKey('sessions', object)
LIMITER = web.AppKey('limiter', object)
UPLOADS = web.AppKey('uploads', object)


# ------------------------------------------------------------
# Bot info sanitising (bots are trusted-ish, but keep the page safe and tidy)
# ------------------------------------------------------------

def _str(value, limit):
    return value[:limit] if isinstance(value, str) else ''


def _url(value):
    value = _str(value, 500)
    return value if urlsplit(value).scheme in ('http', 'https') else ''


def _color(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and 0 <= value <= 0xFFFFFF:
        return value
    if isinstance(value, str):
        try:
            parsed = int(value.lstrip('#'), 16)
        except ValueError:
            return None
        return parsed if 0 <= parsed <= 0xFFFFFF else None
    return None


def clean_bot_info(bot_id, raw):
    raw = raw if isinstance(raw, dict) else {}
    commands = []
    for item in (raw.get('commands') or [])[:MAX_COMMANDS]:
        if isinstance(item, dict) and _str(item.get('name'), 64):
            commands.append({
                'name': _str(item.get('name'), 64),
                'usage': _str(item.get('usage'), 200),
                'description': _str(item.get('description'), 300),
                'group': _str(item.get('group'), 64),
            })
    return {
        'id': bot_id,
        'name': _str(raw.get('name'), 64) or bot_id,
        'description': _str(raw.get('description'), 300),
        'avatar': _url(raw.get('avatar')),
        'color': _color(raw.get('color')),
        'prefix': _str(raw.get('prefix'), 5),
        'placeholder': _str(raw.get('placeholder'), 100),
        'attachments': raw.get('attachments') is True,
        'commands': commands,
    }


class BadAttachment(ValueError):
    pass


def attachment_ids(raw):
    """The page sends the files of a message as [{"id": ...}] (ids from POST /upload)."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_FILES:
        raise BadAttachment(f'Attach at most {MAX_FILES} files per message')
    ids = [item.get('id') if isinstance(item, dict) else item for item in raw]
    if not all(isinstance(i, str) for i in ids):
        raise BadAttachment('Bad attachment')
    return ids


# ------------------------------------------------------------
# Connection registry
# ------------------------------------------------------------

class BotOffline(Exception):
    pass


class BotConnection:
    def __init__(self, bot_id, ws, info, base_url=''):
        self.id = bot_id
        self.ws = ws
        self.info = info
        self.base_url = base_url   # how this bot reaches the hub over HTTP, for file downloads
        self.pending = {}   # request id -> Future

    async def request(self, payload, timeout):
        request_id = secrets.token_hex(8)
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        try:
            await self.ws.send_json({**payload, 'id': request_id})
            return await asyncio.wait_for(future, timeout)
        except (ConnectionResetError, RuntimeError) as e:
            raise BotOffline(str(e)) from e
        finally:
            self.pending.pop(request_id, None)

    def resolve(self, message):
        future = self.pending.get(message.get('id'))
        if future and not future.done():
            future.set_result(message)

    def fail_all(self):
        for future in self.pending.values():
            if not future.done():
                future.set_exception(BotOffline('The bot went offline'))


class Hub:
    def __init__(self, bot_ids=()):
        self.bots = {}                       # id -> BotConnection (online)
        # Configured bots are listed even before they ever connect.
        self.known = {bot_id: clean_bot_info(bot_id, {}) for bot_id in bot_ids}
        self.browsers = set()

    def bot_list(self):
        listed = []
        for bot_id in sorted(self.known, key=lambda b: (b not in self.bots, self.known[b]['name'].lower())):
            listed.append({**self.known[bot_id], 'online': bot_id in self.bots})
        return listed

    async def broadcast_bots(self):
        message = {'type': 'bots', 'bots': self.bot_list()}
        for ws in list(self.browsers):
            try:
                await ws.send_json(message)
            except (ConnectionResetError, RuntimeError):
                self.browsers.discard(ws)

    async def add_bot(self, connection):
        old = self.bots.get(connection.id)
        self.bots[connection.id] = connection
        self.known[connection.id] = connection.info
        if old is not None:
            log.info("Bot %s reconnected; closing its previous connection", connection.id)
            old.fail_all()
            await old.ws.close(code=4000, message=b'replaced by a new connection')
        await self.broadcast_bots()

    async def remove_bot(self, connection):
        connection.fail_all()
        if self.bots.get(connection.id) is connection:
            del self.bots[connection.id]
            await self.broadcast_bots()

    async def ask(self, bot_id, payload, timeout):
        connection = self.bots.get(bot_id)
        if connection is None:
            raise BotOffline(f'{self.known.get(bot_id, {}).get("name", bot_id)} is offline')
        return await connection.request(payload, timeout)


# ------------------------------------------------------------
# Helpers
# ------------------------------------------------------------

def client_address(request):
    """The visitor's address. Behind Nginx this comes from the proxy headers."""
    real_ip = request.headers.get('X-Real-IP')
    if real_ip:
        return real_ip.strip()
    forwarded = request.headers.get('X-Forwarded-For')
    if forwarded:
        return forwarded.split(',')[0].strip()
    return request.remote or 'unknown'


def is_https(request):
    return request.secure or request.headers.get('X-Forwarded-Proto', '').lower() == 'https'


def base_url(request):
    return f"{'https' if is_https(request) else 'http'}://{request.host}"


def logged_in(request):
    return request.app[SESSIONS].valid(request.cookies.get(COOKIE_NAME))


def same_origin(request):
    """Block other websites from opening a WebSocket with the visitor's cookie."""
    origin = request.headers.get('Origin')
    if not origin:
        return True   # not a browser
    return urlsplit(origin).netloc.lower() == request.host.lower()


def asset_version():
    """Short hash of the page's scripts and styles, added to their URLs as ?v=... so a deploy
    never leaves a browser with new HTML and an old cached app.js or style.css."""
    digest = hashlib.sha256()
    for name in VERSIONED_ASSETS:
        digest.update((STATIC_DIR / name).read_bytes())
    return digest.hexdigest()[:10]


def render_login(request, error=''):
    title = html.escape(request.app[SETTINGS].title)
    page = (STATIC_DIR / 'login.html').read_text(encoding='utf-8')
    error_html = f'<p class="login-error" role="alert">{html.escape(error)}</p>' if error else ''
    return web.Response(
        text=page.replace('{{title}}', title).replace('{{error}}', error_html).replace('{{v}}', asset_version()),
        content_type='text/html',
        status=200 if not error else 401,
        headers={'Cache-Control': 'no-store'},
    )


# ------------------------------------------------------------
# HTTP routes
# ------------------------------------------------------------

async def index(request):
    if not logged_in(request):
        raise web.HTTPFound('/login')
    page = (STATIC_DIR / 'index.html').read_text(encoding='utf-8')
    page = (page.replace('{{title}}', html.escape(request.app[SETTINGS].title))
            .replace('{{v}}', asset_version())
            .replace('{{max_files}}', str(MAX_FILES))
            .replace('{{max_bytes}}', str(request.app[UPLOADS].max_bytes))
            .replace('{{keep_days}}', f'{request.app[SETTINGS].upload_keep_days:g}'))
    return web.Response(text=page,
                        content_type='text/html', headers={'Cache-Control': 'no-store'})


async def login_page(request):
    if logged_in(request):
        raise web.HTTPFound('/')
    return render_login(request)


async def login_submit(request):
    address = client_address(request)
    limiter = request.app[LIMITER]
    wait = limiter.locked_for(address)
    if wait:
        return render_login(request, f'Too many attempts. Try again in {wait // 60 + 1} minutes.')

    form = await request.post()
    password = str(form.get('password', ''))
    if not check_password(password, request.app[SETTINGS].password):
        limiter.failure(address)
        log.warning("Failed login from %s", address)
        return render_login(request, 'Wrong password.')

    limiter.success(address)
    response = web.HTTPFound('/')
    response.set_cookie(COOKIE_NAME, request.app[SESSIONS].issue(),
                        max_age=request.app[SESSIONS].max_age, httponly=True,
                        samesite='Lax', secure=is_https(request), path='/')
    raise response


async def logout(request):
    response = web.HTTPFound('/login')
    response.del_cookie(COOKIE_NAME, path='/')
    raise response


async def upload(request):
    """The page uploads one file per request: the raw bytes, the name in X-File-Name (URL-encoded)."""
    if not logged_in(request):
        return web.json_response({'error': 'Log in again'}, status=401)
    if not same_origin(request):
        return web.json_response({'error': 'Cross-origin upload refused'}, status=403)
    uploads = request.app[UPLOADS]
    too_big = {'error': f'Too big (at most {uploads.max_bytes // (1024 * 1024)} MB per file)'}
    if request.content_length is not None and request.content_length > uploads.max_bytes:
        return web.json_response(too_big, status=413)
    try:
        meta = await uploads.save(request.content, unquote(request.headers.get('X-File-Name', '')),
                                  request.headers.get('Content-Type'))
    except UploadTooBig:
        return web.json_response(too_big, status=413)
    except OSError as e:
        log.error("Could not store an upload: %s", e)
        return web.json_response({'error': 'The hub could not store the file'}, status=500)
    log.info("Upload %s: %s (%d bytes)", meta['id'], meta['name'], meta['size'])
    return web.json_response({k: meta[k] for k in ('id', 'name', 'type', 'size')})


async def download(request):
    """A file someone attached. Bots it was sent to fetch it with their token; the page with its login."""
    uploads = request.app[UPLOADS]
    meta = uploads.get(request.match_info['file_id'])
    bot_id = _bot_for_token(request.app[SETTINGS], request.headers.get('Authorization'))
    allowed = logged_in(request) or (bot_id is not None and meta is not None and bot_id in meta['bots'])
    if not allowed:
        raise web.HTTPNotFound(text='No such file') if bot_id else web.HTTPUnauthorized(text='Log in first')
    if meta is None:
        days = f'{request.app[SETTINGS].upload_keep_days:g}'
        raise web.HTTPNotFound(text=f'This file is gone: files are kept for {days} days.')
    inline = meta['type'] in INLINE_TYPES
    disposition = "inline" if inline else "attachment"
    return web.FileResponse(uploads.data_path(meta['id']), headers={
        'Content-Type': meta['type'] if inline else 'application/octet-stream',
        'Content-Disposition': f"{disposition}; filename*=UTF-8''{quote(meta['name'], safe='')}",
        'Cache-Control': 'private, max-age=86400',
    })


async def healthz(request):
    return web.json_response({'ok': True, 'bots_online': len(request.app[HUB].bots)})


# ------------------------------------------------------------
# Browser WebSocket
# ------------------------------------------------------------

def _attachments_for_bot(hub, uploads, bot_id, ids):
    connection = hub.bots.get(bot_id)
    if connection is None:
        raise BotOffline(f'{hub.known.get(bot_id, {}).get("name", bot_id)} is offline')
    if not connection.info.get('attachments'):
        raise BadAttachment(f'{connection.info["name"]} does not accept files')
    files = []
    for file_id in ids:
        meta = uploads.get(file_id)
        if meta is None:
            raise BadAttachment('A file is no longer on the hub; attach it again')
        uploads.allow_bot(meta, bot_id)
        files.append({'id': meta['id'], 'name': meta['name'], 'type': meta['type'], 'size': meta['size'],
                      'url': f"{connection.base_url}/files/{meta['id']}"})
    return files


async def _handle_browser_message(hub, settings, uploads, ws, message):
    kind = message.get('type')
    bot_id = message.get('bot')
    client_id = message.get('id')
    text = message.get('text')
    if kind not in ('message', 'suggest') or not isinstance(bot_id, str) or not isinstance(text, str):
        return
    text = text[:MAX_TEXT]

    if kind == 'message':
        # A random id the page keeps per browser, so bots can remember per-visitor state
        # (quiz progress). It identifies a browser, not a person; everyone shares the login.
        visitor = message.get('visitor')
        user = {'name': 'web'}
        if isinstance(visitor, str) and VISITOR_RE.match(visitor):
            user['id'] = visitor
        payload = {'type': 'message', 'text': text, 'user': user}
        try:
            ids = attachment_ids(message.get('attachments'))
            if ids:
                payload['attachments'] = _attachments_for_bot(hub, uploads, bot_id, ids)
            answer = await hub.ask(bot_id, payload, settings.reply_timeout)
            if answer.get('type') == 'error':
                reply = {'type': 'error', 'error': _str(answer.get('error'), 500) or 'The bot reported an error'}
            else:
                replies = answer.get('replies')
                reply = {'type': 'reply', 'replies': replies if isinstance(replies, list) else []}
        except (BotOffline, BadAttachment) as e:
            reply = {'type': 'error', 'error': str(e)}
        except asyncio.TimeoutError:
            reply = {'type': 'error', 'error': 'The bot did not answer in time'}
    else:
        try:
            answer = await hub.ask(bot_id, {'type': 'suggest', 'text': text}, 5)
            items = [i[:200] for i in answer.get('items') or [] if isinstance(i, str)][:25]
        except (BotOffline, asyncio.TimeoutError):
            items = []
        reply = {'type': 'suggestions', 'items': items}

    try:
        await ws.send_json({**reply, 'id': client_id, 'bot': bot_id})
    except (ConnectionResetError, RuntimeError):
        pass


async def browser_ws(request):
    if not logged_in(request):
        raise web.HTTPUnauthorized(text='Log in first')
    if not same_origin(request):
        raise web.HTTPForbidden(text='Cross-origin WebSocket refused')

    hub, settings = request.app[HUB], request.app[SETTINGS]
    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=64 * 1024)
    await ws.prepare(request)
    hub.browsers.add(ws)
    tasks = set()
    try:
        await ws.send_json({'type': 'bots', 'bots': hub.bot_list()})
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                message = json.loads(msg.data)
            except ValueError:
                continue
            if not isinstance(message, dict):
                continue
            if len(tasks) >= 20:   # a runaway tab; don't queue unlimited work
                await ws.send_json({'type': 'error', 'id': message.get('id'), 'bot': message.get('bot'),
                                    'error': 'Too many requests at once; wait for the bot to answer'})
                continue
            task = asyncio.create_task(_handle_browser_message(hub, settings, request.app[UPLOADS], ws, message))
            tasks.add(task)
            task.add_done_callback(tasks.discard)
    finally:
        hub.browsers.discard(ws)
        for task in tasks:
            task.cancel()
    return ws


# ------------------------------------------------------------
# Bot WebSocket
# ------------------------------------------------------------

def _bot_for_token(settings, header):
    scheme, _, token = (header or '').partition(' ')
    if scheme.lower() != 'bearer' or not token:
        return None
    for bot_id, expected in settings.bot_tokens.items():
        if secrets.compare_digest(token.strip().encode(), expected.encode()):
            return bot_id
    return None


async def bot_ws(request):
    settings, hub = request.app[SETTINGS], request.app[HUB]
    bot_id = _bot_for_token(settings, request.headers.get('Authorization'))
    if bot_id is None:
        log.warning("Rejected bot connection from %s (bad or missing token)", client_address(request))
        raise web.HTTPUnauthorized(text='Unknown bot token')

    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=4 * 1024 * 1024)
    await ws.prepare(request)

    try:
        first = await ws.receive(timeout=HELLO_TIMEOUT)
        hello = json.loads(first.data) if first.type == WSMsgType.TEXT else {}
    except (asyncio.TimeoutError, ValueError):
        hello = {}
    if not isinstance(hello, dict) or hello.get('type') != 'hello':
        await ws.close(code=4001, message=b'expected a hello message first')
        return ws

    connection = BotConnection(bot_id, ws, clean_bot_info(bot_id, hello.get('bot')), base_url(request))
    await ws.send_json({'type': 'welcome', 'bot_id': bot_id})
    await hub.add_bot(connection)
    log.info("Bot %s (%s) connected from %s", bot_id, connection.info['name'], client_address(request))
    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                message = json.loads(msg.data)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get('type') in ('reply', 'suggestions', 'error'):
                connection.resolve(message)
            elif isinstance(message, dict) and message.get('type') == 'hello':
                connection.info = clean_bot_info(bot_id, message.get('bot'))
                hub.known[bot_id] = connection.info
                await hub.broadcast_bots()
    finally:
        await hub.remove_bot(connection)
        log.info("Bot %s disconnected", bot_id)
    return ws


# ------------------------------------------------------------
# App
# ------------------------------------------------------------

@web.middleware
async def security_headers(request, handler):
    response = await handler(request)
    response.headers.setdefault('X-Content-Type-Options', 'nosniff')
    response.headers.setdefault('Referrer-Policy', 'same-origin')
    response.headers.setdefault('X-Frame-Options', 'DENY')
    response.headers.setdefault(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; "
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    return response


async def _close_sockets(app):
    hub = app[HUB]
    for ws in [c.ws for c in hub.bots.values()] + list(hub.browsers):
        await ws.close(code=1001, message=b'hub shutting down')


async def _upload_janitor(app):
    """Delete uploads older than UPLOAD_KEEP_DAYS, at startup and then every hour."""
    problem = app[UPLOADS].check_writable()
    if problem:
        log.error("Attached files can't be stored: %s. The uploads folder must be writable by the "
                  "hub's user (uid %s).", problem, os.getuid() if hasattr(os, 'getuid') else '?')
    async def sweep():
        while True:
            try:
                removed = app[UPLOADS].cleanup()
                if removed:
                    log.info("Deleted %d old upload file(s)", removed)
            except OSError as e:
                log.warning("Upload cleanup failed: %s", e)
            await asyncio.sleep(JANITOR_INTERVAL)
    task = asyncio.create_task(sweep())
    yield
    task.cancel()


def create_app(settings):
    app = web.Application(middlewares=[security_headers], client_max_size=64 * 1024)
    app[SETTINGS] = settings
    app[HUB] = Hub(settings.bot_tokens)
    app[SESSIONS] = Sessions(settings.secret, settings.password, settings.session_days * 86400)
    app[LIMITER] = LoginLimiter()
    app[UPLOADS] = Uploads(settings.upload_dir, settings.upload_max_mb * 1024 * 1024, settings.upload_keep_days)
    app.on_shutdown.append(_close_sockets)
    app.cleanup_ctx.append(_upload_janitor)
    app.add_routes([
        web.get('/', index),
        web.get('/login', login_page),
        web.post('/login', login_submit),
        web.post('/logout', logout),
        web.get('/healthz', healthz),
        web.post('/upload', upload),
        web.get(r'/files/{file_id:[A-Za-z0-9_-]{22}}', download),
        web.get('/ws', browser_ws),
        web.get('/bot', bot_ws),
        web.static('/static', STATIC_DIR),
    ])
    return app
