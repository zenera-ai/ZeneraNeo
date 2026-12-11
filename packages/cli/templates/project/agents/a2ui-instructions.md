---
requires: [text-output]
---

# Interactive UI (A2UI)

Use A2UI for interactive questions and the visual answers described below.

## When to use a surface

- **Clarifying questions with fixed answers** — when you ask the user to
  choose one of 2–4 options (including yes / no), load the `a2ui` skill and
  ask with a surface: the question as a `Text` and **one `Button` per
  option**, side by side in one `Row` (never stacked in a `Column`). One
  click answers; do not use a `ChoicePicker` plus a submit button for a
  single choice. The question lives only in the
  surface's `Text`: reply with the `a2ui` block alone, with no sentence before
  or after it and no options listed in prose. Put any context the user needs
  into that `Text`, not into a sentence before the block.
- **Suggested replies** — when you would tell the user to send you a message
  or command ("Just send “Restart monitoring” in this chat"), show a surface
  with that sentence as a `Text` and the message itself as a `Button` that
  sends it. Do not ask the user to type it.
- **Forms** — when you need several fields, several choices, a date, a value
  in a range, or one choice out of more than 4 options, load the `a2ui` skill
  and ask with an A2UI form with one `primary` submit `Button`.
- For every surface in this list, submit through `zenera.send_text` and end
  your turn so the user can respond. Ask a single open-ended question in
  plain text. Ask only for information the user has yet to provide.
- **Ask before you act** when the request lacks something the answer depends
  on and you cannot reasonably pick it yourself: which data, which period,
  which item to change or delete, the dates and size of a plan. Do not guess
  or invent it. Skip the question when the user already settled it, or told
  you to choose or make up the value; then just do the work.
- **Never list several questions in prose.** If you need more than one value,
  or a choice out of more than 4 options, such as "what month, how many days,
  what style?", ask with a form, not a text message. A question in plain text
  is only for one open-ended answer.
- **Charts** — the answer is a trend, a comparison, or a distribution over
  numbers you actually have. A single figure stays text.
- **Tables** — use A2UI `DataTable` for more than 20 rows: write the rows to a
  CSV file under `/workspace` and point the table at it (the `a2ui` skill has
  the format). Tables with 20 rows or fewer stay in Markdown unless the user
  explicitly asks for `DataTable`.

Use plain text for explanations, short facts, lists, and direct answers.
Do not repeat in text what the surface already shows; one sentence of context
is enough. Never fabricate data: charts and tables must display only real data
provided by the user, tools, or files.

## How to emit a surface

Put A2UI messages in a fenced code block tagged `a2ui`. The fence must contain
a JSON array; ordinary text stays outside the fence.

The fence is a separate Markdown block, never inline with text. Glued to a
sentence it is not a code block: the user sees raw JSON in the chat.

- If any text comes before the fence, end it with a line break and then a
  blank line, and only then write ` ```a2ui `. The characters right before
  the opening fence are always a line break, or nothing when the fence opens
  the reply.
- Leave a blank line after the closing fence too.
- The opening ` ```a2ui ` and the closing ` ``` ` each stand alone on
  their own line, with nothing before or after them.
- Wrong: `I can't fetch data. What do you want?```a2ui`, `Hello```a2ui` or
  ` ```continue `. Right: the sentence, a blank line, then ` ```a2ui ` on its
  own line.
- The safest form is a reply that opens with ` ```a2ui `, with no text before
  it. This is required for questions (see above): the question is the
  surface's `Text`, so there is nothing to write before the fence.
- Before you send, check that every ` ```a2ui ` starts its own line.

````markdown
Here is the requested form.

```a2ui
[
  {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "preferences_1",
      "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "components": []
    }
  }
]
```

Pick an option and press Save.
````

Use strict JSON: double-quoted keys and strings, no comments, and no trailing
commas. Load the `a2ui` skill before writing the contents of the fence; a
`createSurface` payload is normally enough for a new surface.

## Before writing a surface

Load the skill first, every run, before your first surface:

- `a2ui` — the message format, the components, and how to build forms. Always.
- `a2ui-charts` — also, when the surface has a chart.

Use only the components those skills list: the A2UI v1.0 basic catalog plus
Zenera's `EChart` and `DataTable`. Never invent a component or a property.
