"""
Files people attach in the chat. The page uploads each file over HTTP; the hub keeps it in a folder
for a few days so bots can download it, then deletes it.

    uploads/<id>.bin    the file
    uploads/<id>.json   {"id", "name", "type", "size", "created", "bots": [bot ids it was sent to]}
"""
import json
import logging
import os
import re
import secrets
import time
from pathlib import Path

log = logging.getLogger('hub.uploads')

ID_RE = re.compile(r'^[A-Za-z0-9_-]{22}$')
MIME_RE = re.compile(r'^[\w.+-]+/[\w.+-]+$')
# Shown in the browser tab when opened; everything else downloads, so an uploaded .html or .svg
# can never run as a page on the hub's own address.
INLINE_TYPES = {'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain'}


class UploadTooBig(Exception):
    pass


def clean_name(name):
    name = re.split(r'[\\/]', str(name or ''))[-1]
    name = ''.join(c for c in name if c.isprintable()).strip()[:200]
    return name or 'file'


def clean_type(mime):
    mime = str(mime or '').split(';')[0].strip().lower()[:100]
    return mime if MIME_RE.match(mime) else 'application/octet-stream'


class Uploads:
    def __init__(self, folder, max_bytes, keep_days):
        self.folder = Path(folder)
        self.max_bytes = max_bytes
        self.keep_seconds = keep_days * 86400

    def check_writable(self):
        """None if uploads can be stored, else why not."""
        probe = self.folder / f'.write-test-{secrets.token_hex(4)}'
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            probe.write_bytes(b'')
            probe.unlink()
        except OSError as e:
            return f'{e.strerror or e} ({self.folder.resolve()})'
        return None

    def _paths(self, file_id):
        return self.folder / f'{file_id}.bin', self.folder / f'{file_id}.json'

    async def save(self, stream, name, mime):
        """Write an upload (an aiohttp StreamReader) to disk. Raises UploadTooBig past max_bytes."""
        self.folder.mkdir(parents=True, exist_ok=True)
        file_id = secrets.token_urlsafe(16)
        data_path, meta_path = self._paths(file_id)
        part = self.folder / f'{file_id}.part'
        size = 0
        try:
            with open(part, 'wb') as f:
                async for chunk in stream.iter_chunked(256 * 1024):
                    size += len(chunk)
                    if size > self.max_bytes:
                        raise UploadTooBig()
                    f.write(chunk)
            os.replace(part, data_path)
        except BaseException:
            part.unlink(missing_ok=True)
            raise
        meta = {'id': file_id, 'name': clean_name(name), 'type': clean_type(mime), 'size': size,
                'created': time.time(), 'bots': []}
        meta_path.write_text(json.dumps(meta), encoding='utf-8')
        return meta

    def get(self, file_id, now=None):
        """The file's info, or None if it doesn't exist or is past its keep time."""
        if not isinstance(file_id, str) or not ID_RE.match(file_id):
            return None
        data_path, meta_path = self._paths(file_id)
        try:
            meta = json.loads(meta_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return None
        if not data_path.exists() or (now or time.time()) - meta.get('created', 0) > self.keep_seconds:
            return None
        return meta

    def data_path(self, file_id):
        return self._paths(file_id)[0]

    def allow_bot(self, meta, bot_id):
        """Let a bot download this file (it was sent to that bot)."""
        if bot_id not in meta['bots']:
            meta['bots'].append(bot_id)
            self._paths(meta['id'])[1].write_text(json.dumps(meta), encoding='utf-8')

    def cleanup(self, now=None):
        """Delete everything in the folder older than the keep time. Returns how many files went."""
        if not self.folder.is_dir():
            return 0
        cutoff = (now or time.time()) - self.keep_seconds
        removed = 0
        for path in self.folder.iterdir():
            try:
                if path.is_file() and path.stat().st_mtime < cutoff:
                    path.unlink()
                    removed += 1
            except OSError as e:
                log.warning("Could not delete old upload %s: %s", path.name, e)
        return removed
