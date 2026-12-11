"""End-to-end tests: a real hub server, a browser WebSocket, and bots over WebSockets."""
import asyncio
import os
import sys
import tempfile
import time
from pathlib import Path

import aiohttp
import pytest
from aiohttp.test_utils import TestClient, TestServer

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'client'))

from hub.auth import LoginLimiter, Sessions  # noqa: E402
from hub.config import Settings, parse_bot_tokens  # noqa: E402
from hub.server import clean_bot_info, create_app  # noqa: E402
from hub.uploads import Uploads, clean_name, clean_type  # noqa: E402
from hub_client import HubClient, clean_old_files, embed, text  # noqa: E402

TOKEN = 'aoe2-token-0123456789abcdef'
OTHER = 'other-token-0123456789abcdef'


def make_settings(**overrides):
    values = dict(password='correct horse', secret='test-secret',
                  bot_tokens={'aoe2': TOKEN, 'other': OTHER}, title='Test Hub', reply_timeout=2,
                  upload_dir=tempfile.mkdtemp(prefix='hub-uploads-'), upload_max_mb=1)
    values.update(overrides)
    return Settings(**values)


def run(coro):
    return asyncio.run(coro)


async def started(settings=None):
    client = TestClient(TestServer(create_app(settings or make_settings())))
    await client.start_server()
    return client


async def login(client, password='correct horse'):
    return await client.post('/login', data={'password': password}, allow_redirects=False)


async def receive_type(ws, kind, timeout=3):
    while True:
        message = await asyncio.wait_for(ws.receive_json(), timeout)
        if message.get('type') == kind:
            return message


# ---------------- config / auth units ----------------

def test_parse_bot_tokens():
    assert parse_bot_tokens(f'AoE2:{TOKEN}, other:{OTHER}') == {'aoe2': TOKEN, 'other': OTHER}
    assert parse_bot_tokens('') == {}
    for bad in ['noseparator', f'bad id:{TOKEN}', 'aoe2:short', f'aoe2:{TOKEN},aoe2:{OTHER}']:
        with pytest.raises(ValueError):
            parse_bot_tokens(bad)


def test_sessions_sign_and_expire():
    sessions = Sessions('secret', 'password', 60)
    cookie = sessions.issue(now=1000)
    assert sessions.valid(cookie, now=1030)
    assert not sessions.valid(cookie, now=1061)
    assert not sessions.valid(cookie[:-1] + ('0' if cookie[-1] != '0' else '1'), now=1030)
    assert not Sessions('secret', 'new password', 60).valid(cookie, now=1030)
    assert not sessions.valid('garbage', now=1030)


def test_login_limiter_locks_after_failures():
    limiter = LoginLimiter(max_failures=3, window=60, lockout=100)
    for _ in range(3):
        assert not limiter.locked_for('1.2.3.4', now=10)
        limiter.failure('1.2.3.4', now=10)
    assert limiter.locked_for('1.2.3.4', now=20)
    assert not limiter.locked_for('5.6.7.8', now=20)
    assert not limiter.locked_for('1.2.3.4', now=111)


def test_clean_bot_info_drops_unsafe_values():
    info = clean_bot_info('aoe2', {'name': 'x' * 200, 'avatar': 'javascript:alert(1)', 'color': '#ff0000',
                                   'commands': [{'name': 'unit', 'usage': '<name>'}, {'usage': 'no name'}, 'junk']})
    assert len(info['name']) == 64
    assert info['avatar'] == ''
    assert info['color'] == 0xFF0000
    assert [c['name'] for c in info['commands']] == ['unit']


# ---------------- HTTP ----------------

def test_pages_require_login():
    async def scenario():
        client = await started()
        try:
            response = await client.get('/', allow_redirects=False)
            assert response.status == 302 and response.headers['Location'] == '/login'
            ws_response = await client.get('/ws')
            assert ws_response.status == 401

            bad = await login(client, 'wrong')
            assert bad.status == 401 and 'Wrong password' in await bad.text()

            good = await login(client)
            assert good.status == 302
            page = await client.get('/')
            assert page.status == 200
            body = await page.text()
            assert 'Test Hub' in body and 'Content-Security-Policy' in page.headers
        finally:
            await client.close()
    run(scenario())


def test_login_lockout():
    async def scenario():
        client = await started()
        try:
            for _ in range(5):
                await login(client, 'wrong')
            locked = await login(client)   # even the right password is refused while locked
            assert 'Too many attempts' in await locked.text()
        finally:
            await client.close()
    run(scenario())


def test_cross_origin_websocket_refused():
    async def scenario():
        client = await started()
        try:
            await login(client)
            response = await client.get('/ws', headers={'Origin': 'https://evil.example'})
            assert response.status == 403
        finally:
            await client.close()
    run(scenario())


def test_bot_with_bad_token_is_rejected():
    async def scenario():
        client = await started()
        try:
            with pytest.raises(aiohttp.WSServerHandshakeError) as error:
                await client.ws_connect('/bot', headers={'Authorization': 'Bearer nope'})
            assert error.value.status == 401
        finally:
            await client.close()
    run(scenario())


# ---------------- end to end ----------------

def test_browser_chats_with_bot_through_hub():
    async def scenario():
        client = await started()
        try:
            await login(client)
            browser = await client.ws_connect('/ws')
            first = await receive_type(browser, 'bots')
            assert {b['id']: b['online'] for b in first['bots']} == {'aoe2': False, 'other': False}

            # The bot connects (raw protocol)
            bot = await client.ws_connect('/bot', headers={'Authorization': f'Bearer {TOKEN}'})
            await bot.send_json({'type': 'hello', 'bot': {'name': 'AoE2 Companion', 'prefix': '?',
                                                          'commands': [{'name': 'unit', 'usage': '<name>'}]}})
            assert (await bot.receive_json())['type'] == 'welcome'
            update = await receive_type(browser, 'bots')
            aoe2 = next(b for b in update['bots'] if b['id'] == 'aoe2')
            assert aoe2['online'] and aoe2['name'] == 'AoE2 Companion'
            assert update['bots'][0]['id'] == 'aoe2'   # online bots first

            await browser.send_json({'type': 'message', 'id': 'c1', 'bot': 'aoe2', 'text': '?unit knight'})
            request = await bot.receive_json()
            assert request['type'] == 'message' and request['text'] == '?unit knight'
            await bot.send_json({'type': 'reply', 'id': request['id'],
                                 'replies': [{'type': 'embed', 'embed': {'title': 'Knight'}}]})
            reply = await receive_type(browser, 'reply')
            assert reply['id'] == 'c1' and reply['bot'] == 'aoe2'
            assert reply['replies'][0]['embed']['title'] == 'Knight'

            await browser.send_json({'type': 'suggest', 'id': 'c2', 'bot': 'aoe2', 'text': '?unit kni'})
            request = await bot.receive_json()
            await bot.send_json({'type': 'suggestions', 'id': request['id'], 'items': ['?unit Knight']})
            suggestions = await receive_type(browser, 'suggestions')
            assert suggestions['items'] == ['?unit Knight']

            # Offline bot -> immediate error
            await browser.send_json({'type': 'message', 'id': 'c3', 'bot': 'other', 'text': 'hi'})
            error = await receive_type(browser, 'error')
            assert error['id'] == 'c3' and 'offline' in error['error']

            # Bot disconnects -> browser sees it go offline
            await bot.close()
            update = await receive_type(browser, 'bots')
            assert not next(b for b in update['bots'] if b['id'] == 'aoe2')['online']
            await browser.close()
        finally:
            await client.close()
    run(scenario())


def test_slow_bot_times_out_and_pending_fails_on_disconnect():
    async def scenario():
        client = await started(make_settings(reply_timeout=0.3))
        try:
            await login(client)
            browser = await client.ws_connect('/ws')
            bot = await client.ws_connect('/bot', headers={'Authorization': f'Bearer {TOKEN}'})
            await bot.send_json({'type': 'hello', 'bot': {'name': 'Slow'}})
            await bot.receive_json()

            await browser.send_json({'type': 'message', 'id': 'slow', 'bot': 'aoe2', 'text': 'x'})
            await bot.receive_json()   # never answer
            error = await receive_type(browser, 'error')
            assert 'in time' in error['error']
            await bot.close()
            await browser.close()
        finally:
            await client.close()
    run(scenario())


def test_reconnecting_bot_replaces_old_connection():
    async def scenario():
        client = await started()
        try:
            headers = {'Authorization': f'Bearer {TOKEN}'}
            first = await client.ws_connect('/bot', headers=headers)
            await first.send_json({'type': 'hello', 'bot': {'name': 'One'}})
            await first.receive_json()
            second = await client.ws_connect('/bot', headers=headers)
            await second.send_json({'type': 'hello', 'bot': {'name': 'Two'}})
            await second.receive_json()
            closed = await asyncio.wait_for(first.receive(), 3)
            assert closed.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING)
            health = await (await client.get('/healthz')).json()
            assert health['bots_online'] == 1
            await second.close()
        finally:
            await client.close()
    run(scenario())


def test_python_client_library():
    async def scenario():
        client = await started()
        try:
            async def on_message(message, user):
                if message == 'boom':
                    raise ValueError('kaput')
                return [text(f'echo {message} from {user.get("name")}'), embed({'title': 'card'})]

            async def on_suggest(partial):
                return [partial + 'x']

            url = str(client.make_url('/bot')).replace('http', 'ws', 1)
            bot = HubClient(url, TOKEN, {'name': 'Echo'}, on_message, on_suggest)
            task = asyncio.create_task(bot.run())
            await asyncio.wait_for(bot.connected.wait(), 3)

            await login(client)
            browser = await client.ws_connect('/ws')
            await browser.send_json({'type': 'message', 'id': '1', 'bot': 'aoe2', 'text': 'hi'})
            reply = await receive_type(browser, 'reply')
            assert reply['replies'][0] == {'type': 'text', 'text': 'echo hi from web'}
            assert reply['replies'][1]['embed']['title'] == 'card'

            await browser.send_json({'type': 'message', 'id': '2', 'bot': 'aoe2', 'text': 'boom'})
            error = await receive_type(browser, 'error')
            assert 'kaput' in error['error']

            await browser.send_json({'type': 'suggest', 'id': '3', 'bot': 'aoe2', 'text': 'ab'})
            assert (await receive_type(browser, 'suggestions'))['items'] == ['abx']

            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            await browser.close()
        finally:
            await client.close()
    run(scenario())


def test_visitor_id_is_forwarded_only_when_valid():
    async def scenario():
        client = await started()
        try:
            await login(client)
            browser = await client.ws_connect('/ws')
            bot = await client.ws_connect('/bot', headers={'Authorization': f'Bearer {TOKEN}'})
            await bot.send_json({'type': 'hello', 'bot': {'name': 'Quiz'}})
            await bot.receive_json()
            for visitor, expected in [('9f2c41d0a7b3e6c8', '9f2c41d0a7b3e6c8'), ('bad id!', None), (None, None)]:
                payload = {'type': 'message', 'id': 'v', 'bot': 'aoe2', 'text': 'x'}
                if visitor is not None:
                    payload['visitor'] = visitor
                await browser.send_json(payload)
                request = await bot.receive_json()
                assert request['user'].get('id') == expected
                await bot.send_json({'type': 'reply', 'id': request['id'],
                                     'replies': [{'type': 'buttons', 'buttons': [{'label': 'Next', 'value': '?quiz'}]}]})
                reply = await receive_type(browser, 'reply')
                assert reply['replies'][0]['type'] == 'buttons'
            await bot.close()
            await browser.close()
        finally:
            await client.close()
    run(scenario())


async def upload_file(client, data, name='notes.txt', mime='text/plain'):
    return await client.post('/upload', data=data,
                             headers={'X-File-Name': name, 'Content-Type': mime})


def test_upload_names_and_types_are_cleaned():
    assert clean_name(r'C:\Users\me\notes.txt') == 'notes.txt'
    assert clean_name('../../etc/passwd') == 'passwd'
    assert clean_name('') == 'file'
    assert clean_type('image/png') == 'image/png'
    assert clean_type('text/html; charset=utf-8') == 'text/html'
    assert clean_type('<script>') == 'application/octet-stream'


def test_upload_cleanup_deletes_old_files():
    folder = Path(tempfile.mkdtemp(prefix='hub-uploads-'))
    uploads = Uploads(folder, 1024, keep_days=3)
    old, new = folder / 'old.bin', folder / 'new.bin'
    old.write_bytes(b'x')
    new.write_bytes(b'y')
    four_days_ago = time.time() - 4 * 86400
    os.utime(old, (four_days_ago, four_days_ago))
    assert uploads.cleanup() == 1
    assert not old.exists() and new.exists()
    # The bot side cleans its download folder the same way
    os.utime(new, (four_days_ago, four_days_ago))
    assert clean_old_files(folder, 3) == 1 and not new.exists()


def test_uploads_need_login_and_respect_the_size_limit():
    async def scenario():
        client = await started()
        try:
            assert (await upload_file(client, b'hi')).status == 401
            await login(client)
            big = await upload_file(client, b'x' * (1024 * 1024 + 1))
            assert big.status == 413 and 'Too big' in (await big.json())['error']
            ok = await upload_file(client, b'x' * (512 * 1024), name='a%20b.txt')   # beyond the 64 KB form limit
            meta = await ok.json()
            assert ok.status == 200 and meta['name'] == 'a b.txt' and meta['size'] == 512 * 1024
            cross = await client.post('/upload', data=b'x', headers={'Origin': 'https://evil.example'})
            assert cross.status == 403
        finally:
            await client.close()
    run(scenario())


def test_attachments_reach_bots_that_accept_them():
    async def scenario():
        client = await started()
        try:
            received, saved = [], []
            download_dir = tempfile.mkdtemp(prefix='hub-files-')

            async def on_message(message, user, attachments):
                received.append(attachments)
                if attachments:
                    saved.append(await attachments[0].save())
                    return [text(f'{message!r}: {await attachments[0].text()}')]
                return [text('no files')]

            url = str(client.make_url('/bot')).replace('http', 'ws', 1)
            hub_bot = HubClient(url, TOKEN, {'name': 'Files'}, on_message, download_dir=download_dir)
            task = asyncio.create_task(hub_bot.run())
            await asyncio.wait_for(hub_bot.connected.wait(), 3)

            # A bot that never said it takes files
            plain = await client.ws_connect('/bot', headers={'Authorization': f'Bearer {OTHER}'})
            await plain.send_json({'type': 'hello', 'bot': {'name': 'Plain'}})
            await plain.receive_json()

            await login(client)
            browser = await client.ws_connect('/ws')
            bots = await receive_type(browser, 'bots')
            assert {b['id']: b['attachments'] for b in bots['bots']} == {'aoe2': True, 'other': False}

            file_id = (await (await upload_file(client, 'héllo wörld'.encode())).json())['id']

            await browser.send_json({'type': 'message', 'id': 'f1', 'bot': 'aoe2', 'text': '',
                                     'attachments': [{'id': file_id}]})
            reply = await receive_type(browser, 'reply')
            assert reply['replies'][0]['text'] == "'': héllo wörld"
            file = received[0][0]
            assert (file.id, file.name, file.type, file.size) == (file_id, 'notes.txt', 'text/plain', 13)
            assert saved[0].parent == Path(download_dir) and saved[0].read_bytes() == 'héllo wörld'.encode()

            page_copy = await client.get(f'/files/{file_id}')
            assert page_copy.status == 200 and 'inline' in page_copy.headers['Content-Disposition']

            # Plain text still works, with an empty list
            await browser.send_json({'type': 'message', 'id': 'f2', 'bot': 'aoe2', 'text': 'hi'})
            assert (await receive_type(browser, 'reply'))['replies'][0]['text'] == 'no files'
            assert received[1] == []

            await browser.send_json({'type': 'message', 'id': 'f3', 'bot': 'other', 'text': 'x',
                                     'attachments': [{'id': file_id}]})
            error = await receive_type(browser, 'error')
            assert error['id'] == 'f3' and 'does not accept files' in error['error']

            await browser.send_json({'type': 'message', 'id': 'f4', 'bot': 'aoe2', 'text': 'x',
                                     'attachments': [{'id': 'A' * 22}]})
            error = await receive_type(browser, 'error')
            assert error['id'] == 'f4' and 'attach it again' in error['error']

            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            await plain.close()
            await browser.close()
        finally:
            await client.close()
    run(scenario())


def test_bots_only_download_files_sent_to_them():
    async def scenario():
        settings = make_settings()
        client = await started(settings)
        try:
            await login(client)
            html_id = (await (await upload_file(client, b'<script>alert(1)</script>', 'x.html', 'text/html')).json())['id']
            # Risky types always download instead of opening as a page on the hub
            response = await client.get(f'/files/{html_id}')
            assert response.headers['Content-Type'] == 'application/octet-stream'
            assert response.headers['Content-Disposition'].startswith('attachment')

            client.session.cookie_jar.clear()
            assert (await client.get(f'/files/{html_id}')).status == 401
            other = await client.get(f'/files/{html_id}', headers={'Authorization': f'Bearer {OTHER}'})
            assert other.status == 404
        finally:
            await client.close()
    run(scenario())


def test_page_gets_upload_limits():
    async def scenario():
        client = await started()
        try:
            await login(client)
            body = await (await client.get('/')).text()
            assert f'data-max-bytes="{1024 * 1024}"' in body and 'data-keep-days="3"' in body and '{{' not in body
        finally:
            await client.close()
    run(scenario())
