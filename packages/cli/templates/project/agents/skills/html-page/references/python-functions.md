# Python functions a page calls (`*.api.py`)

For a page that shows live data or saves changes. The core rules (where it
goes, the sandbox, adaptive layout, checks) are in `SKILL.md`.

Every **public function** in an `*.api.py` beside the page can be called from
the page by name, with its arguments as an object, and returns JSON. No
server code, routes or framework: write plain Python functions.

```tsx
interface ItemsApi {
    list_items(args: { show: string }): Promise<Item[]>; // list_items(show: str)
    add_item(args: { title: string }): Promise<Item>; // add_item(title: str)
}
const items = api<ItemsApi>('api/items'); // api/items.api.py
const list = await items.list_items({ show: 'open' }); // list_items(show="open")
await items.add_item({ title: 'Milk' }); // add_item(title="Milk")
```

The app template (`/skills/html-page/assets/app`) is a working example: a
list in SQLite with add, check off, filter and delete. Rename
`api/items.api.py` to what it holds, and its interface in `app.tsx` with it;
one `*.api.py` per area of the app (`orders.api.py`, `customers.api.py`),
shared helpers in plain `.py` files beside them.

## Writing the functions

```python
from zenera.api import HttpError, connect

def _db():                                  # `_`: not callable from the page
    db = connect("app.sqlite")              # api/.data/app.sqlite, made on first use
    db.execute("CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, customer TEXT, total REAL, status TEXT)")
    return db

def list_orders(status: str = "open"):
    """Orders with this status, newest first."""
    return _db().execute(
        "SELECT * FROM orders WHERE status = ? ORDER BY id DESC", (status,)
    ).fetchall()                            # rows are dicts: returned as JSON as they are

def set_status(id: int, status: str):
    if status not in ("open", "paid", "cancelled"):
        raise HttpError(400, f"unknown status {status!r}")
    db = _db()
    with db:                                # commits, or rolls back on an exception
        cur = db.execute("UPDATE orders SET status = ? WHERE id = ?", (status, id))
    if cur.rowcount == 0:
        raise HttpError(404, f"no order {id}")
    return {"id": id, "status": status}
```

The rules:

- **Callable** = defined in the file, name not starting with `_`. Imported
  functions and `_helpers` are not reachable from the page.
- **Arguments** are keyword arguments from the JS object. Give each a type
  annotation (`int`, `float`, `bool`, `str`) and a default when optional: a
  value of the wrong type, a missing or an unknown argument is a 400 the page
  sees, with the reason. Lists and dicts arrive as they were sent.
- **Return** what the page needs, JSON-ready: dicts, lists, numbers, strings,
  `None`. Dates become ISO strings, `Decimal` a number, `NaN` `null`. Never
  return bytes: write a file (below) and return its name.
- **Errors**: `raise HttpError(status, "message the user can act on")` -
  400 for bad input, 404 for a missing record, 403 for not allowed. Any other
  exception is a 500 with its message; the traceback goes to the log.
- **Each call is a new process.** Nothing kept in a global variable is there
  the next time. Keep state in the database or in files.
- **Fast and small**: a call has 30 seconds and a few MB of arguments and
  result. Page through large tables (`limit`, `offset` arguments) and
  aggregate in SQL instead of returning every row.
- `print()` goes to the log, not to the page: use it freely to debug.
- **Validate everything** that comes from the page, and always use `?`
  placeholders in SQL - never build SQL from arguments with `f"..."`.

## Data

- `connect("app.sqlite")`: the page's SQLite database in the `.data` folder
  beside the `.api.py` (WAL, foreign keys on, rows as dicts). Create tables
  with `CREATE TABLE IF NOT EXISTS` in one `_db()` helper, as above, so a
  fresh copy starts by itself.
- `data_path("exports/report.csv")`: a path in the same folder, for other
  files it keeps.
- A page published with the project (under `/assets`, read-only) keeps each
  user's data in their own workspace instead; `connect()` and `data_path()`
  find it there by themselves.
- A file the page should download or show (a CSV export, a chart image):
  write it next to the page instead, e.g. `../exports/orders.csv` from
  `api/`, and return the relative name; the page links to it.
- An external database or service: connect from the function, with its
  address and credentials from environment variables
  (`os.environ["DATABASE_URL"]`). Only the project's `.env` names reach
  them. Never write a secret into a file of the page, and never return it.
- Packages: prefer the standard library (`sqlite3`, `json`, `csv`,
  `urllib.request`). Anything else must be installed in the sandbox
  (`uv pip install <pkg>`); say which in your reply.

## Who is calling

Every call runs as the signed-in user who opened the page, as the chat's own
commands do. `zenera.identity()` says who that is:

| Field        | What it is                                                                               |
| ------------ | ---------------------------------------------------------------------------------------- |
| `.id`        | the user's id: stable, the one to store                                                  |
| `.email`     | their email, or `None`                                                                   |
| `.name`      | their display name, or `None`                                                            |
| `.role`      | `owner`, `editor`, `viewer` or `admin` in this project, or `None`                        |
| `.source`    | `"host"` when the app signed them in; `"local"` on a test server (anyone could claim it) |
| `.app_owner` | set only for someone the page was shared with: the id of the user it belongs to          |

`zenera.identity()` is `None` when nobody is signed in.

The page itself cannot know who is signed in: give it a function that says so.

```python
import zenera
from zenera.api import HttpError

def me():
    """Who is using the page, for its header."""
    u = zenera.identity()
    if u is None:
        return None
    return {"id": u.id, "name": u.name or u.email or u.id, "role": u.role}

def _user():
    u = zenera.identity()
    if u is None:
        raise HttpError(401, "sign in to use this page")
    return u

def my_notes():
    """The caller's own notes."""
    return _db().execute("SELECT * FROM notes WHERE owner = ?", (_user().id,)).fetchall()

def delete_note(id: int):
    """Only the note's owner, or an owner of the project, may delete it."""
    u = _user()
    db = _db()
    with db:
        cur = db.execute(
            "DELETE FROM notes WHERE id = ? AND (owner = ? OR ? = 'owner')", (id, u.id, u.role)
        )
    if cur.rowcount == 0:
        raise HttpError(404, f"no note {id} of yours")
    return {"removed": id}
```

- **Who calls comes only from `zenera.identity()`**, never from the page: no
  `user_id` or `role` argument. Anything the page sends, a user can change.
- Store `.id` (an `owner` column), never the email or name: those can change.
- Check permissions in the function (`HttpError(403, ...)`); hiding a button
  in the page is not a check.
- In the page: `const me = useCall(() => users.me(), [])`, then show
  `me.data?.name` in the header, and hide what `me.data?.role` may not do.
- When it matters: always. A page in a chat's workspace belongs to the chat's
  user, but they may share it, and then everyone they shared it with uses
  the same page and the same `.data` as themselves (below). Data in an
  external database, or a page published in the project's assets, is shared
  between users too.
- Testing from the shell: your commands already run as the chat's user. To
  try another one, set the variables for one command:
  `ZEN_USER_ID=u2 ZEN_USER_ROLE=viewer python3 -m zenera.api api/notes.api.py my_notes`.

## Shared with others

The user can share a page of their chat with other people (by address or
domain). Each of them opens the same page, and its functions run on the same
data, in the same chat - but `zenera.identity()` is whoever is calling, and
`.app_owner` is set to the sharing user's id. A time sheet everyone fills in,
or a report everyone reads, works with no extra code if the functions are
written for it:

- **Many users at once.** Calls of different people run at the same time.
  Write in a transaction (`with db:`), never read-then-write outside one;
  `connect()` turns WAL on, so readers never wait.
- **Record who did what.** A shared row stores `identity().id` (and the name
  to show) of who added it: `owner`, `created_by`.
- **The owner decides.** Settings, clearing data or deleting other people's
  rows: allow them only when `identity().app_owner` is `None` (the page's
  own user), else `HttpError(403, ...)`.

```python
def _is_owner(u) -> bool:
    return u.app_owner is None              # not a visitor of someone else's page

def delete_entry(id: int):
    u = _user()
    db = _db()
    with db:
        cur = db.execute(
            "DELETE FROM entries WHERE id = ? AND (owner = ? OR ?)", (id, u.id, _is_owner(u))
        )
    if cur.rowcount == 0:
        raise HttpError(404, f"no entry {id} of yours")
    return {"removed": id}
```

- **Every function is a door.** Anyone who can open the page can call any
  public function with any arguments - not only the ones its buttons send.
  So never let the arguments pick a command (`subprocess`, `os.system`,
  `eval`), the text of SQL (`f"... {table}"` - use `?` and pick names from
  a fixed set), or a file (`open(path)` - pick from a fixed set of names);
  never return `os.environ` or a key from it. `zen page check` reports each
  of these; fix them before you link the page.
- What the page sends is the user's to change: check every argument, and
  check permissions in the function, not by hiding a button.

## MCP tools from a function

A function can call the MCP tools the project enables (GitHub, Linear, ...)
with `zenera.mcp`, as the page's user - the same tools and results as the
chat's `mcp_call`. Write it against the tool's schema (`mcp_describe`) and a
result you have already seen in the chat:

```python
from zenera import mcp

def my_issues(state: str = "open"):
    found = mcp.call("bifrost:GitHub_Remote", "search_issues",
                     {"query": f"is:issue assignee:@me state:{state}"}).json()
    return [{"title": i["title"], "url": i["html_url"]} for i in found["items"]]
```

- Write the server name **literally**, in full with its backend
  (`mcp.call("bifrost:GitHub_Remote", ...)`), never from an argument: sharing an app offers the servers its code
  names, and a page must not pick which of the user's accounts it reaches.
- A service the user has not connected answers the page `428`: the kit shows
  a Connect button in the app around the page and calls again once the user
  connects - nothing to write for it. Where MCP is unavailable (a visitor of
  a shared app that does not offer it) the page gets `503` with the reason:
  show it with an `ErrorBox`.
- A tool's own error raises `mcp.McpToolError` (a `500` unless you catch it):
  catch it and `raise HttpError(...)` with what the user can do.
- Trying it from the shell works only from a chat's command
  (`python3 -m zenera.api api/gh.api.py my_issues`); in a terminal every call
  raises `McpUnavailable`.

## Calling them from the page

- `api<FileApi>('<path to the file, relative to the page, without .api.py>')`
  from `@page/kit` gives an object whose methods are the file's functions:
  `api<OrdersApi>('api/orders').set_status({ id: 7, status: 'paid' })`.
- Declare `FileApi` beside it: one method per function the page calls, its
  arguments as one object named like the Python parameters, and what it
  returns. Keep it in step with the Python - the build checks the page
  against it, and that the `.api.py` exists.
- Always pass **one object** of named arguments (or nothing). Each call
  returns a promise of what the function returned.
- A failure rejects with an `ApiError`: `.message` is the `HttpError`
  message, `.status` the HTTP status (0: not reachable; 428: a service to
  connect that the user did not, with `.server` and `.connectUrl`).
- Reading: `useCall(() => orders.list_orders({ status }), [status])` calls
  it when the page opens and when `status` changes, with `.data`, `.error`,
  `.loading` and `.reload()`.
- Changing: `useAction((id: number) => orders.set_status({ id, status: 'paid' }), list.reload)`
  runs the call, then loads the list again so the page shows what is really
  saved; disable the button while `.busy`, and show `.error` in an
  `ErrorBox`. The app template does all of this.

| TypeScript                                       | Request                       | Python                       |
| ------------------------------------------------ | ----------------------------- | ---------------------------- |
| `api<OrdersApi>('api/orders').list_orders()`     | `POST api/orders/list_orders` | `list_orders()`              |
| `api<OrdersApi>('api/orders').set_status({...})` | `POST api/orders/set_status`  | `set_status(id=7, ...)`      |
| `api<UsersApi>('../api/users').me()` (`report/`) | `POST ../api/users/me`        | `me()` in `api/users.api.py` |

A plain link works for reads too: `api/orders/list_orders?status=open`
(arguments as text, converted by their annotations).

## Test before you link it

Run every function from the shell, against a scratch copy of the data:

```sh
cd /workspace/pages/todo
export ZEN_APP_DATA=/tmp/todo-test          # leaves the page's own data alone
python3 -m zenera.api api/items.api.py      # the callable functions and their arguments
python3 -m zenera.api api/items.api.py add_item '{"title": "Milk"}'
python3 -m zenera.api api/items.api.py list_items
python3 -m zenera.api api/items.api.py set_done '{"id": 1, "done": true}'
python3 -m zenera.api api/items.api.py remove_item '{"id": 99}'   # expect: 404: no item 99
rm -rf /tmp/todo-test; unset ZEN_APP_DATA
node /skills/html-page/scripts/build.ts .   # checks each api('...') path and the page's calls
```

Every name the page calls must be a function the listing showed, with the
argument names it shows - declare them so in the page's `ItemsApi`.
