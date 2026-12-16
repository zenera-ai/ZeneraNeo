"""MCP tools from code: the same calls the agent's mcp_* tools make.

The services the project enables (GitHub, Linear, ...) are called as the
user this code runs for, through the host's MCP broker - this process holds
only a short-lived token, never a credential of the service::

    from zenera import mcp

    mcp.servers()             # [{"server": "bifrost:github", "title": "GitHub", "tools": 40}, ...]
    mcp.servers(query="find company news")          # ranked services with example tools
    mcp.tools("bifrost:github")                     # [{"name": ..., "description": ...}, ...]
    mcp.describe("bifrost:github", "list_issues")   # {"name", "description", "inputSchema"}
    mcp.triggers("composio:gmail")                  # [{"trigger", "title", "description", "delivery"}]
    mcp.triggers("composio:gmail", "GMAIL_NEW_GMAIL_MESSAGE")   # + "config", "fields"
    mcp.search(["list open issues"], server="bifrost:github")
    mcp.search(["send an email"])                  # results grouped by server

    r = mcp.call("bifrost:github", "list_issues", {"owner": "acme", "repo": "api"})
    r.json()                                        # structuredContent, else the text as JSON
    r.text()                                        # the text parts, joined

Works in a chat's commands while its run is open, and in a page's function
(``*.api.py``) while it answers a call; elsewhere (a terminal, ``zen run``, a
job left running after its run ended) every call raises ``McpUnavailable``.
A service the user has not connected raises ``McpAuthRequired`` (``server``,
``connect_url``). A tool that answers with an error raises ``McpToolError``
unless ``check=False``. Results come whole, however big.

The host sets ``ZEN_MCP_BROKER_URL`` and ``ZEN_MCP_SCRIPT_TOKEN`` on each
command it gives MCP access (zen's mcpScript.ts); a project cannot set them.
Standard library only.
"""

import json
import os
import socket
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Sequence, Union

__all__ = [
    "CallResult",
    "McpAuthRequired",
    "McpError",
    "McpToolError",
    "McpUnavailable",
    "call",
    "describe",
    "search",
    "servers",
    "tools",
    "triggers",
]

BROKER_URL_ENV = "ZEN_MCP_BROKER_URL"
TOKEN_ENV = "ZEN_MCP_SCRIPT_TOKEN"
# The broker gives a tool call 110 s; a little more, so its own answer comes first.
TIMEOUT_SECONDS = 130

_NOT_HERE = (
    "MCP tools are not available here: they work in a chat's commands while its run "
    "is open and in a page's functions (*.api.py), not in a terminal, `zen run` or a "
    "job that outlives its run"
)


class McpError(Exception):
    """An MCP call failed. ``status`` is the HTTP status (0: no answer), ``body`` what came."""

    def __init__(self, message: str, status: int = 0, body: Any = None):
        super().__init__(message)
        self.status = status
        self.body = body


class McpUnavailable(McpError):
    """MCP tools are not available here, or no longer: no token, or it ended."""


class McpAuthRequired(McpError):
    """The user has not connected ``server`` yet; ``connect_url`` is where they do."""

    def __init__(self, server: str, connect_url: Optional[str], message: str):
        super().__init__(message, 200)
        self.server = server
        self.connect_url = connect_url


class CallResult:
    """What a tool answered: ``content`` parts, ``structured`` content, ``is_error``."""

    def __init__(self, data: Dict[str, Any]):
        self.raw = data
        self.is_error = bool(data.get("isError"))
        self.content: List[Dict[str, Any]] = list(data.get("content") or [])
        self.structured: Any = data.get("structuredContent")

    def text(self) -> str:
        """The text parts, joined by newlines (an embedded resource's text too)."""
        out = []
        for part in self.content:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "text":
                out.append(str(part.get("text", "")))
            elif isinstance(part.get("resource"), dict) and "text" in part["resource"]:
                out.append(str(part["resource"]["text"]))
        return "\n".join(out)

    def json(self) -> Any:
        """``structured`` when the tool gave it, else the text parsed as JSON."""
        if self.structured is not None:
            return self.structured
        return json.loads(self.text())

    def __repr__(self) -> str:
        return f"CallResult(is_error={self.is_error}, content={self.content!r:.200})"


class McpToolError(McpError):
    """The tool ran and answered with an error; ``result`` is what it said."""

    def __init__(self, server: str, tool: str, result: CallResult):
        super().__init__(f"{server}.{tool} failed: {result.text()[:500] or 'no detail'}", 200)
        self.server = server
        self.tool = tool
        self.result = result


# The broker is in the cluster: never through a proxy the sandbox's environment names.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _error_text(body: Any, status: int) -> str:
    if isinstance(body, dict) and isinstance(body.get("error"), str):
        return body["error"]
    return f"the MCP broker answered {status}"


def _post(op: str, body: Dict[str, Any]) -> Any:
    base = os.environ.get(BROKER_URL_ENV, "").strip().rstrip("/")
    token = os.environ.get(TOKEN_ENV, "").strip()
    if not base or not token:
        raise McpUnavailable(_NOT_HERE)
    req = urllib.request.Request(
        f"{base}/internal/mcp/{op}",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )
    try:
        with _opener.open(req, timeout=TIMEOUT_SECONDS) as res:
            raw = res.read()
            return json.loads(raw.decode("utf-8")) if raw else None
    except urllib.error.HTTPError as err:
        raw = err.read()
        try:
            answer = json.loads(raw.decode("utf-8")) if raw else None
        except ValueError:
            answer = raw.decode("utf-8", "replace")[:500]
        text = _error_text(answer, err.code)
        if err.code == 401:
            raise McpUnavailable(
                f"{text}: this code's MCP access has ended (it lasts while the chat's run "
                "or the page's call does); run it again from the chat or the page",
                err.code,
                answer,
            ) from None
        if err.code == 429:
            raise McpError(f"too many MCP calls: {text}", err.code, answer) from None
        if err.code == 503:
            # Not usable here right now (a shared app whose owner has not connected the service).
            raise McpUnavailable(text, err.code, answer) from None
        raise McpError(text, err.code, answer) from None
    except (urllib.error.URLError, socket.timeout, ConnectionError, OSError) as err:
        reason = getattr(err, "reason", err)
        raise McpUnavailable(f"the MCP broker could not be reached: {reason}") from None


def servers(
    query: Optional[str] = None,
    backend: Optional[str] = None,
    limit: Optional[int] = None,
    offset: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """Allowed services: server, title, backend, description and tool count.

    With ``query``, ranks services by a task and includes example tools.
    For continuation metadata and grouped tool results, use ``search``.
    """
    body: Dict[str, Any] = {}
    if query is not None:
        body["query"] = query
    if backend is not None:
        body["backend"] = backend
    if limit is not None:
        body["limit"] = limit
    if offset is not None:
        body["offset"] = offset
    return list((_post("servers", body) or {}).get("servers") or [])


def tools(server: str) -> List[Dict[str, Any]]:
    """Every tool of one service: ``[{"name", "description"}]``."""
    return list((_post("tools", {"server": server}) or {}).get("tools") or [])


def describe(server: str, tool: str) -> Dict[str, Any]:
    """One tool's description and the JSON schema of its arguments (``inputSchema``)."""
    return _post("describe", {"server": server, "tool": tool}) or {}


def triggers(server: str, trigger: Optional[str] = None) -> Any:
    """The events of one service the agent's ``wait`` tool can wait for:
    ``[{"trigger", "title", "description", "delivery"}]`` (empty when it has none). With
    ``trigger``, that one in full: ``{..., "config", "fields"}`` (its config's JSON schema, and
    what each event holds). Waiting itself is the agent's tool, not code's."""
    body: Dict[str, Any] = {"server": server}
    if trigger is not None:
        body["trigger"] = trigger
        return _post("triggers", body) or {}
    return list((_post("triggers", body) or {}).get("triggers") or [])


def search(
    queries: Union[str, Sequence[str]],
    server: Optional[str] = None,
    method_type: Optional[str] = None,
    limit: Optional[int] = None,
    servers: Optional[Sequence[str]] = None,
    backend: Optional[str] = None,
    offset: Optional[int] = None,
) -> Dict[str, Any]:
    """Tools grouped by server for each query: ``{"results": [{"query", "servers"}], ...}``.

    Start without filters. ``server``/``servers`` and ``backend`` deliberately narrow discovery.
    Groups include ``totalAllowedTools`` (catalog size, not a match count) and
    ``hasMoreCandidates``. Repeat one query and its filters with ``nextOffset`` as ``offset``
    to continue, or search within a server. Scores are rankings, not match probabilities.
    """
    body: Dict[str, Any] = {"queries": [queries] if isinstance(queries, str) else list(queries)}
    if server is not None:
        body["server"] = server
    if servers is not None:
        body["servers"] = list(servers)
    if backend is not None:
        body["backend"] = backend
    if method_type is not None:
        body["method_type"] = method_type
    if limit is not None:
        body["limit"] = limit
    if offset is not None:
        body["offset"] = offset
    return _post("search", body) or {}


def call(
    server: str,
    tool: str,
    arguments: Optional[Dict[str, Any]] = None,
    check: bool = True,
) -> CallResult:
    """Calls ``tool`` of ``server`` as the user this code runs for.

    Raises ``McpAuthRequired`` when the user has not connected the service, and
    ``McpToolError`` when the tool answers with an error (``check=False``
    returns that result instead).
    """
    data = _post("call", {"server": server, "tool": tool, "arguments": arguments or {}}) or {}
    if data.get("auth_required"):
        name = str(data.get("server") or server)
        url = data.get("connect_url")
        raise McpAuthRequired(
            name,
            url if isinstance(url, str) else None,
            f"{name} is not connected yet"
            + (f": the user connects it at {url}" if isinstance(url, str) else ""),
        )
    result = CallResult(data)
    if check and result.is_error:
        raise McpToolError(server, tool, result)
    return result
