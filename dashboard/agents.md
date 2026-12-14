# Managed agents and workflows

The dashboard keeps imported projects separate from managed agents. Select an imported project to validate or run its native handoffs. Plugins, MCP connections, knowledge indexes, memory and compatible local model endpoints belong to your trusted project and CLI configuration. The web editor cannot install plugins or change a provider endpoint.

## Configure an agent

In **Agents → Managed agents**, use a lowercase name such as `analyst`. Choose a provider and type a model ID that your account supports. The suggested model IDs are editable. Use the existing CLI keyring or provider environment for credentials. Save a system prompt, tool selection and timeout. The default grants no tools. Optional file tools are read-only and use a fresh workspace. Choose a saved agent to update its settings or disable it. Remove workflow references before deleting an agent.

Each managed run creates a private project snapshot and invokes the existing CLI with read-only tools, read-only memory, disposable containers and no key forwarding to containers. The operator must confirm before the browser starts a task. Provider calls can incur charges. Review execution history for output, duration, provider, model and reported input/output usage. Missing usage appears as unavailable. The dashboard does not infer a bill.

## Build a workflow

Save agents named `analyst`, `reviewer`, `editor` and `fallback`. In **Workflows**, enter a name, add the stages below and save.

```text
analyst
reviewer, editor | success | approve
fallback | failure
```

Each line runs after the preceding stage settles. A comma runs two agents in parallel. Both must succeed for a stage to succeed. Conditions use the last executed stage's result. A skipped stage leaves that result in place. Use `always` for unconditional work. The final executed stage determines the overall result, so a successful fallback can recover an earlier failure. Each stage receives the original task and up to 4,000 redacted output characters per previous participant. Avoid sensitive data, especially across providers.

Confirm the saved workflow run. At a checkpoint, review the progress and choose **Approve stage** or **Stop execution**. To verify the approval path offline, set the first line to `analyst | always | approve` and stop before approving. Each approval authorizes only one stage. An optional single retry applies to failed participants and may incur another charge. Workflows permit six stages, two agents per stage and one managed execution at a time. Agent attempts have a 10–300 second timeout. The ten-minute workflow deadline includes time spent awaiting approval. An interrupted job does not resume automatically.

## Storage and verification

The private data directory contains `managed/catalog.json`, an atomically replaced versioned catalog limited to 32 agents and 32 workflows. Prompts are plain text. Keep credentials and sensitive data out of prompts and tasks. The catalog has no credential fields. A normal run removes its temporary project when the CLI exits. A process crash can leave private snapshot directories behind. Back up the catalog with the service stopped and protect it with account-level file permissions.

Run `node --test dashboard/agents.test.mjs` after the production build. These tests check persistence, validation, bounded orchestration, stage approval, cancellation and CLI project compatibility without invoking a model.
