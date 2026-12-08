"""Start the hub:  python run.py"""
import logging
import sys

from aiohttp import web

from hub.config import Settings
from hub.server import create_app


def main():
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)-7s %(name)s: %(message)s')
    try:
        settings = Settings.from_env()
    except ValueError as e:
        logging.error("Configuration error: %s", e)
        sys.exit(1)
    if not settings.bot_tokens:
        logging.warning("BOT_TOKENS is empty, so no bot can connect yet")
    logging.info("Bot Hub on http://%s:%d with %d configured bot(s): %s", settings.host, settings.port,
                 len(settings.bot_tokens), ', '.join(settings.bot_tokens) or '-')
    web.run_app(create_app(settings), host=settings.host, port=settings.port, print=None,
                access_log=None)


if __name__ == '__main__':
    main()
