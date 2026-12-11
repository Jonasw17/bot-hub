"""Settings, read from the environment (or a .env file next to run.py)."""
import os
import re
from dataclasses import dataclass, field

BOT_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,31}$')


def _load_dotenv(path='.env'):
    """Minimal .env reader so the hub has no dependency besides aiohttp."""
    if not os.path.exists(path):
        return
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, _, value = line.partition('=')
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
                value = value[1:-1]
            os.environ.setdefault(key.strip(), value)


def parse_bot_tokens(raw):
    """'aoe2:secret1, music:secret2' -> {'aoe2': 'secret1', 'music': 'secret2'}"""
    tokens = {}
    for item in (raw or '').split(','):
        item = item.strip()
        if not item:
            continue
        bot_id, sep, token = item.partition(':')
        bot_id, token = bot_id.strip().lower(), token.strip()
        if not sep or not BOT_ID_RE.match(bot_id):
            raise ValueError(f"BOT_TOKENS entry {item.split(':')[0]!r} must look like 'botid:token' "
                             f"(id: lowercase letters, digits, - or _)")
        if len(token) < 16:
            raise ValueError(f"The token for bot {bot_id!r} is too short; use at least 16 characters "
                             f"(e.g. python -c \"import secrets; print(secrets.token_urlsafe(32))\")")
        if bot_id in tokens:
            raise ValueError(f"Bot {bot_id!r} appears twice in BOT_TOKENS")
        tokens[bot_id] = token
    return tokens


@dataclass
class Settings:
    password: str
    secret: str
    bot_tokens: dict = field(default_factory=dict)
    title: str = 'Bot Hub'
    host: str = '0.0.0.0'
    port: int = 8080
    session_days: int = 30
    reply_timeout: float = 30.0
    upload_dir: str = 'uploads'
    upload_max_mb: int = 25
    upload_keep_days: float = 3

    @classmethod
    def from_env(cls):
        _load_dotenv()
        password = os.getenv('HUB_PASSWORD', '')
        if len(password) < 8:
            raise ValueError("HUB_PASSWORD must be set to at least 8 characters")
        secret = os.getenv('HUB_SECRET', '')
        if not secret:
            raise ValueError("HUB_SECRET must be set (any long random string; it signs login cookies)")
        return cls(
            password=password,
            secret=secret,
            bot_tokens=parse_bot_tokens(os.getenv('BOT_TOKENS')),
            title=os.getenv('HUB_TITLE', 'Bot Hub'),
            host=os.getenv('HUB_HOST', '0.0.0.0'),
            port=int(os.getenv('HUB_PORT', '8080')),
            session_days=int(os.getenv('SESSION_DAYS', '30')),
            reply_timeout=float(os.getenv('REPLY_TIMEOUT', '30')),
            upload_dir=os.getenv('UPLOAD_DIR', 'uploads'),
            upload_max_mb=int(os.getenv('UPLOAD_MAX_MB', '25')),
            upload_keep_days=float(os.getenv('UPLOAD_KEEP_DAYS', '3')),
        )
