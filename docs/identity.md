# Who a run acts for

A run can know which user it is working for: the person the host signed in. That
is not the project's author, and not the owner of the API keys. The host says who
the user is. The agent and the code it runs can read that, but they cannot change it.

- **The model** calls `current_user`.
- **Code in the sandbox** reads the `ZEN_USER_*` variables, or uses the `zenera`
  library for Python and Node.

## Where it comes from

| Host                         | How                                                        | `source` |
| ---------------------------- | ---------------------------------------------------------- | -------- |
| The Zenera app (ZeneraLite)  | the signed-in user, from the token the app signs           | `host`   |
| A server using the engine    | `openEngine({ user: { id, email, name, role, … } })`       | `host`   |
| `zen run --as ann@acme.com`  | whoever you say, for trying a project                      | `local`  |
| A `zen run` inside a sandbox | inherited from the parent run's `ZEN_USER_*`               | `local`  |
| Plain `zen run`              | nobody: `current_user` says so and the variables are unset | -        |

Only `host` is vouched for. `local` means someone on this machine stated it: use
it to test a project, never as proof of who someone is.

A server that knows a run has no user passes `user: null`. The engine then ignores
any `ZEN_USER_*` in its own environment.

## The model: `current_user`

Every agent has the `current_user` tool, whether or not the project lists it. It takes no
arguments and returns:

```json
{
    "authenticated": true,
    "id": "3f0c…",
    "email": "ann@acme.com",
    "name": "Ann Lee",
    "role": "editor",
    "timeZone": "Europe/Berlin",
    "picture": "https://cdn.acme.com/avatars/ann.png",
    "source": "host"
}
```

Only `id` and `source` are always there; the rest appear when the host knows them.
`timeZone` is an IANA zone, so the agent can tell the user's local time and schedule
for it. `picture` is an `https` URL of their avatar.

or `{ "authenticated": false, … }`. Its description is the same for every user, so
chats on a shared project keep sending identical tool schemas, which keeps
provider caching working.

To take it away from an agent, say `-current_user` (or `-identity:*`) in its `tools:`.

## Code in the sandbox

Each command the agent runs gets these variables. Unknown fields are left unset.

| Variable             |                                 |
| -------------------- | ------------------------------- |
| `ZEN_USER_ID`        | stable user id                  |
| `ZEN_USER_EMAIL`     |                                 |
| `ZEN_USER_NAME`      |                                 |
| `ZEN_USER_ROLE`      | the user's role in this project |
| `ZEN_USER_TIME_ZONE` | IANA zone, e.g. `Europe/Berlin` |
| `ZEN_USER_PICTURE`   | `https` URL of their avatar     |
| `ZEN_USER_SOURCE`    | `host` or `local`               |
| `ZEN_USER_APP_OWNER` | see [Shared apps](#shared-apps) |

```python
import zenera

me = zenera.identity()            # None when no one is signed in
me = zenera.require_identity()    # raises zenera.NoIdentityError instead
print(me.id, me.email, me.name, me.role, me.time_zone, me.picture, me.app_owner)
```

```js
const { identity, requireIdentity } = require('zenera');
// ES modules: import { identity } from '/home/agent/.node_modules/zenera/index.mjs';
```

Both libraries use only the standard library and are rewritten into the
sandbox's `$HOME` each time the session opens. Python finds them because the
engine puts them first on `PYTHONPATH` (any `PYTHONPATH` the image sets stays
after them). Node's `require` looks in `$HOME/.node_modules` by itself. ES
modules don't, so import them by path.

## Why per command, not per container

A container outlives a run: `persist: true` keeps it between sessions, and
agents share it. A user written into the container's environment would still be
there for the next run, whoever that run belongs to. So the identity is passed
on every `podman exec` instead, including the one that starts a background job.
It is also not part of the container's name, so a different user does not mean a
new container.

A page's function calls (`*.api.py`, engine `AppCalls`) go further: one sandbox is kept per
chat while its page calls, and different users may call it (the Test tab's editors, a shared
app's visitors). So that sandbox is opened for no one, and each call carries its caller's
`ZEN_USER_*` itself (`ExecOptions.env`, over the sandbox's `execEnv`), in bwrap, podman and the
process sandbox alike.

The values are plain variables on podman's command line, not secrets. Don't put
tokens there - with one kind of exception: a host's `commandEnv` (`openEngine`), the run's own
values that its commands must read, such as `ZEN_BROWSER_URL` with a browser token (zen server
takes it from `x-zenera-browser-url`). Such a token must be good for that run's user only, short,
and for nothing a command could not do anyway.

## What a project cannot do

`ZEN_USER_*` belongs to the host:

- A project `.env` that sets one is ignored, with a warning.
- `sandbox.env` that forwards one fails to load.
- The engine never forwards one from its own environment into the container.

The only way in is the host's `user`.

## From a host's token (`zen server`)

`zen server` takes the user from the token the host signs for each request. It reads
`sub`, `role`, `email`, `name`, `zoneinfo` (the time zone) and `picture`. These are
the OIDC standard claim names. It keeps a value only when it looks right and drops it
otherwise:

- `role` must be a known role.
- `email` must look like an email.
- `name` must be one line.
- `zoneinfo` must be an IANA zone the runtime knows.
- `picture` must be an `https` URL without credentials, at most 2048 characters.

A page's `/v/` link token carries the same user minus `picture`: an avatar URL can
be over 1 KB, and the link token must stay under 2 KB.

## Shared apps

A host may let other users open a page of someone's chat - the same page, on the owner's chat
and data - each acting as themselves (ZeneraLite's shared apps). It asks zen server at
`/api/sessions/:tid/view-as/<path>` with a token naming two users:

- `sub` (with `gen`): the owner - whose folder, lease and chat;
- `uid`, with `email`, `name`, `zoneinfo`: the visitor the call acts for.

A visitor's call then sees the visitor in `ZEN_USER_*` and the owner's id in
`ZEN_USER_APP_OWNER` (`identity().app_owner` in Python, `.appOwner` in Node); the owner's own
calls have no `ZEN_USER_APP_OWNER`. Visitors' calls are counted apart from the owner's: at most
the token's `calls` at once (10 when unset, 100 at most).

A token whose `uid` is not its `sub` is refused (403) on every other route, so a visitor's token
never starts a turn, reads history or fetches the owner's files. And it is a new route rather
than a new claim on `/view/`: a server from before it answers 404, never the visitor's call as
the owner.

## Recorded

The identity is written into each run's `meta.json`, and into the `zen run --json`
envelope as `user`.
