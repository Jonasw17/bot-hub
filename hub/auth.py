"""Login sessions (signed cookies) and a simple brute-force limit on the login form."""
import hashlib
import hmac
import secrets
import time

COOKIE_NAME = 'hub_session'


class Sessions:
    """Stateless sessions: the cookie is '<expiry>.<nonce>.<hmac>'.

    Changing HUB_PASSWORD or HUB_SECRET logs everyone out, because both are part of the key.
    """

    def __init__(self, secret, password, max_age_seconds):
        self._key = hashlib.sha256(f'{secret}\0{password}'.encode()).digest()
        self.max_age = max_age_seconds

    def _sign(self, payload):
        return hmac.new(self._key, payload.encode(), hashlib.sha256).hexdigest()

    def issue(self, now=None):
        expires = int((now or time.time()) + self.max_age)
        payload = f'{expires}.{secrets.token_hex(8)}'
        return f'{payload}.{self._sign(payload)}'

    def valid(self, cookie, now=None):
        if not cookie or cookie.count('.') != 2:
            return False
        payload, _, signature = cookie.rpartition('.')
        if not hmac.compare_digest(signature, self._sign(payload)):
            return False
        try:
            expires = int(payload.split('.')[0])
        except ValueError:
            return False
        return expires > (now or time.time())


def check_password(given, expected):
    return hmac.compare_digest(given.encode(), expected.encode())


class LoginLimiter:
    """Lock an address out for `lockout` seconds after `max_failures` wrong passwords."""

    def __init__(self, max_failures=5, window=900, lockout=900):
        self.max_failures = max_failures
        self.window = window
        self.lockout = lockout
        self._failures = {}   # address -> [timestamps]
        self._locked = {}     # address -> locked until

    def locked_for(self, address, now=None):
        now = now or time.time()
        until = self._locked.get(address, 0)
        if until <= now:
            self._locked.pop(address, None)
            return 0
        return int(until - now) + 1

    def failure(self, address, now=None):
        now = now or time.time()
        recent = [t for t in self._failures.get(address, []) if t > now - self.window]
        recent.append(now)
        if len(recent) >= self.max_failures:
            self._locked[address] = now + self.lockout
            recent = []
        self._failures[address] = recent
        if len(self._failures) > 10000:   # don't grow forever under a scan
            self._failures.clear()

    def success(self, address):
        self._failures.pop(address, None)
