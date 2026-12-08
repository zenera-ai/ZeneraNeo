"""The zen socket, from inside a sandbox.

The zen process that runs this session serves its plugins' routes on a Unix
socket bound into the sandbox (``ZEN_SOCKET``, ``/run/zenera/zen/zen.sock``),
while one of the session's runs is open. A request carries no credential: the
host knows the run from the socket, and acts with what it was given for it.
HTTP with JSON bodies; standard library only.

Used by the clients plugins ship for their routes (ZeneraLite's ``zenera.mcp``
for ``/mcp``): ``post`` and the errors are theirs to build on.
"""

import http.client
import json
import os
import socket
from typing import Any, Optional

__all__ = ["ZenError", "Unavailable", "post"]

DEFAULT_SOCKET = "/run/zenera/zen/zen.sock"
TIMEOUT_SECONDS = 600


class ZenError(Exception):
    """The host answered with an error.

    ``status`` is the HTTP status (0 when nothing was answered) and ``body``
    whatever came with it.
    """

    def __init__(self, message: str, status: int = 0, body: Any = None):
        super().__init__(message)
        self.status = status
        self.body = body


class Unavailable(ZenError):
    """Nothing here serves this: no run of this session is open (a terminal, a
    job, a page's call), or its host offers no such route."""


class _UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float):
        super().__init__("zen", timeout=timeout)
        self._path = path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        try:
            sock.connect(self._path)
        except BaseException:
            sock.close()
            raise
        self.sock = sock


def socket_path() -> str:
    return os.environ.get("ZEN_SOCKET") or DEFAULT_SOCKET


def post(path: str, body: Optional[dict] = None, timeout: float = TIMEOUT_SECONDS) -> Any:
    """POSTs ``body`` as JSON to ``path`` on the zen socket and returns the JSON answer.

    Raises ``Unavailable`` when there is no socket to talk to or no such route,
    and ``ZenError`` for any other error answer.
    """
    where = socket_path()
    if not os.path.exists(where):
        raise Unavailable(
            "the zen socket is not available here: it serves a chat's runs only "
            "(not a terminal, a job or a page's call)"
        )
    conn = _UnixConnection(where, timeout)
    try:
        try:
            conn.request(
                "POST",
                path,
                body=json.dumps(body or {}),
                headers={"content-type": "application/json"},
            )
            res = conn.getresponse()
            raw = res.read()
        except (ConnectionRefusedError, FileNotFoundError) as err:
            # The socket file stays bound in a kept sandbox; between runs nobody listens.
            raise Unavailable("the zen socket is not served right now: no run is open") from err
        except OSError as err:
            raise ZenError(f"the zen socket failed: {err}") from err
    finally:
        conn.close()

    try:
        data = json.loads(raw) if raw.strip() else None
    except ValueError:
        data = raw.decode("utf-8", "replace")
    if 200 <= res.status < 300:
        return data
    message = data.get("error") if isinstance(data, dict) else None
    message = str(message or data or f"HTTP {res.status}")
    if res.status in (404, 503):
        raise Unavailable(message, res.status, data)
    raise ZenError(message, res.status, data)
