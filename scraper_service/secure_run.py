"""Authenticated launcher for the upstream Flashscore Scraper Bottle API.

Only /, /health, /flashscore, and /flashscore/health are public health probes. All data endpoints require
Authorization: Bearer <SCRAPER_API_KEY>.
"""
import hmac
import os
import sys

sys.path.insert(0, os.getcwd())

import bottle
from cheroot import wsgi

import config

API_KEY = os.environ.get("SCRAPER_API_KEY", "")
if len(API_KEY) < 32:
    raise RuntimeError("SCRAPER_API_KEY must be configured with at least 32 characters")


class ApiKeyPlugin:
    name = "scraper-api-key"
    api = 2

    def apply(self, callback, route):
        def guarded(*args, **kwargs):
            if bottle.request.path not in ("/", "/health", "/flashscore", "/flashscore/health"):
                supplied = bottle.request.get_header("Authorization", "")
                expected = "Bearer " + API_KEY
                if not hmac.compare_digest(supplied, expected):
                    raise bottle.HTTPError(401, "Unauthorized")
            return callback(*args, **kwargs)
        guarded.__name__ = getattr(callback, "__name__", "guarded")
        return guarded


app = bottle.default_app()
app.install(ApiKeyPlugin())

# Import after plugin installation so all upstream routes are protected.
import routes  # noqa: E402,F401

server = wsgi.Server(("0.0.0.0", config.PORT), app, server_name="gol-pusula-flashscore", numthreads=4)
try:
    server.start()
except KeyboardInterrupt:
    server.stop()
