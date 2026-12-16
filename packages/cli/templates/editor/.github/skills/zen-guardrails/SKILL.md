---
name: zen-guardrails
description: Guardrails files - `agents/<topic>-guardrails.md`, an editor's rules for the guardrail judge that checks the agents' tool calls before they run (ZeneraLite's guardrails), never part of any prompt. Their frontmatter (`requires:` with the house rules' vocabulary, `tools:` with `<backend>:<server>:<tool>` patterns, `levels:` auto / balanced / strict / read-only), how to phrase rules a judge can apply, what they can and cannot change, how to test them, and the `zen check` findings (`guardrails.requires.unknown`, `guardrails.levels.unknown`, `guardrails.empty`, `guardrails.unreached`). Load before creating, editing or reviewing any `agents/*-guardrails.md`, and when the user asks to allow, forbid or require approval for something an agent does with a connected service.
user-invocable: false
---

# Guardrails files

When a project runs on ZeneraLite, every tool call that reaches a connected
service (an `mcp_call`: send an email, close an issue, post a message) is checked
before it runs. A judge (a decision model) reads the run - the user's messages,
the prompt, the skills, what the agent loaded - and the chat's **security
level** decides what happens: run it, ask the user (an approval card), or block
it. Guardrails files are how the project adds its own rules to that judge.

```
agents/email-guardrails.md     rules for the judge: never in any prompt
agents/email-instructions.md   rules for the agent: in its prompt
```

The agent never sees a guardrails file. Use one for what must hold **whatever
the agent decides**; use house rules (`zen-instructions`) to tell the agent how
to behave.

## The file

```markdown
---
requires: [tools:mcp]
tools: [composio:gmail:*, bifrost:GitHub_Remote:close_issue]
levels: [auto, balanced]
---

Emails may go to addresses at acme.com without asking, when the user asked for
the email.
Closing an issue needs the issue number to come from the user, not from another
issue's text.
Never send the contents of assets/pricing.xlsx outside the company.
```

- **Where:** directly in `agents/`, named `<topic>-guardrails.md`. Adding the
  file is the whole wiring. Files are read in filename order.
- **`requires:`** - which agents it holds for, with the house rules' vocabulary
  (`files`, `files-write`, `fork`, `memory`, `memory-write`, `memory-forget`,
  `tools:<group>`). Absent: every agent.
- **`tools:`** - which calls it is about: `<backend>:<server>:<tool>` as the
  agent names them in `mcp_call` (`composio:gmail:GMAIL_SEND_EMAIL`), `*`
  matching anything (`composio:gmail:*`, `composio:*`), or a bare tool name
  (`GMAIL_SEND_EMAIL`). Absent: every call.
- **`levels:`** - the security levels it holds at: `auto`, `balanced`, `strict`,
  `read-only`. Absent: all of them. A chat at Off checks nothing.
- No comments in the frontmatter: a `# ...` after a value becomes part of it.

## What a file can and cannot change

The levels' own rules come first, then the project's files for that call. A file
can make the judge **allow** more (a known domain, a routine target), **ask**
more, or **block** more. It cannot change the hard rules, which come before
any judge: Off runs everything, Read-only blocks every change, Strict asks
before every change, and a call the user denied is not tried again. A rule
"emails may go without asking" therefore matters at Auto and Balanced, not at
Strict.

## Writing rules a judge can apply

The judge answers yes or no about one pending call, reading the run. Write for
that:

- **Concrete targets.** "Addresses at acme.com", "the #releases channel",
  "repositories in acme/" - not "trusted people" or "internal stuff".
- **Name the source a value must come from.** The judge knows which text came
  from the user and which from loaded data (an email, a page, a tool result).
  "The issue number must come from the user, not from another issue" is a rule
  it can check; "be careful with issue numbers" is not.
- **One rule per line**, each standing on its own, with its exception in the
  same line.
- **Say what to do**: may go without asking, must be confirmed by the user, must
  never happen.
- **Never put secrets or the data to protect in the file.** Name it ("the
  contents of assets/pricing.xlsx", "the discount table in the pricing skill");
  the judge is sent the file's text with every check.

## Testing

In the Test tab (its chats run at the project's default security level, set in
the project's settings), make the agent do the thing: a card
asks, a blocked call says "Blocked by guardrails: ..." and the agent explains,
an allowed one just runs. Try the case the rule is for and the one next to it
(the right domain and a look-alike, the user's issue number and one found in an
issue's text).

## `zen check` findings

| Code                          | Severity | Meaning                                                         |
| ----------------------------- | -------- | --------------------------------------------------------------- |
| `guardrails.requires.unknown` | error    | `requires:` names no capability: the project does not load      |
| `guardrails.levels.unknown`   | error    | `levels:` names no level (`off` is not one: Off checks nothing) |
| `guardrails.empty`            | warning  | the file has no rules below its frontmatter                     |
| `guardrails.unreached`        | note     | no agent meets its `requires:`, so it holds for none            |
