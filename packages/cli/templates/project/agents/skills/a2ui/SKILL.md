---
name: a2ui
description: How to answer with an A2UI v1.0 surface (forms, cards, tables, layouts, images) - message format, components, data binding and actions. Load before writing any A2UI.
tags: [ui, a2ui]
version: 1.5.1
---

# A2UI surfaces

A2UI is a JSON description of UI that the chat renders in place of your text.
You write it; the user sees and uses it.

## Emitting it

Put the messages in a fenced block tagged `a2ui` as a JSON array. The block may
sit between ordinary Markdown paragraphs, but always as its own block: a blank
line before the opening fence and after the closing fence, and ` ```a2ui `
and the closing ` ``` ` each alone on their own line. Never glue a fence to
text, as in `Hello```a2ui` or ` ```continue `.

````markdown
Here is the booking form.

```a2ui
[
  {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "main",
      "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "components": []
    }
  }
]
```

Fill it in and press Book.
````

- The array contains complete JSON objects, each with `"version": "1.0"` and
  exactly one of `createSurface`, `updateComponents`, `updateDataModel`,
  `deleteSurface`.
- Use strict JSON: no comments or trailing commas.
- Prefer a single `createSurface` that carries both `components` and
  `dataModel`. Send `updateComponents` / `updateDataModel` only to change a
  surface you already created.

## The surface

```json
{
    "version": "1.0",
    "createSurface": {
        "surfaceId": "trip_booking_1",
        "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
        "components": [],
        "dataModel": {}
    }
}
```

- `surfaceId` is unique for the whole conversation: never reuse one without a
  `deleteSurface` first. Use a descriptive name plus a counter.
- `catalogId` is always the basic catalog above. Zenera components add their
  own `@catalogId` (see below).
- Do not set `sendDataModel`: a button sends only the text you put in it (see
  Actions), not the data model.
- `components` is a **flat** list. Each has a unique `id` and a `component`
  type; containers refer to children by id. Exactly one component has
  `"id": "root"` — that is what is shown.
- `dataModel` is a plain JSON object. Bind to it with `{"@path": "/pointer"}`
  (JSON Pointer) wherever a property accepts a dynamic value.

## Components

Basic catalog (A2UI v1.0). Only these, and only these properties:

| Component       | Required                                              | Optional                                                                                                               |
| --------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `Text`          | `text`                                                | `variant`: `body` \| `caption`                                                                                         |
| `Image`         | `url`                                                 | `description`, `fit`, `variant`: `icon` \| `avatar` \| `smallFeature` \| `mediumFeature` \| `largeFeature` \| `header` |
| `Icon`          | `name` (e.g. `check`, `warning`)                      | —                                                                                                                      |
| `Video`         | `url`                                                 | `posterUrl`                                                                                                            |
| `AudioPlayer`   | `url`                                                 | `description`                                                                                                          |
| `Row`, `Column` | `children`                                            | `justify`, `align`                                                                                                     |
| `List`          | `children`                                            | `direction`: `vertical` \| `horizontal`, `align`                                                                       |
| `Card`          | `child` (exactly one id)                              | —                                                                                                                      |
| `Tabs`          | `tabs`: `[{title, child}]`                            | —                                                                                                                      |
| `Divider`       | —                                                     | `axis`                                                                                                                 |
| `Modal`         | `trigger`, `content`                                  | —                                                                                                                      |
| `Button`        | `child`, `action`                                     | `variant`: `default` \| `primary` \| `borderless`                                                                      |
| `TextField`     | `label`, `value`                                      | `placeholder`, `variant`: `shortText` \| `longText` \| `number` \| `obscured`                                          |
| `CheckBox`      | `label`, `value` (boolean)                            | —                                                                                                                      |
| `ChoicePicker`  | `options`: `[{label, value}]`, `value` (string array) | `label`, `variant`: `mutuallyExclusive` \| `multipleSelection`, `displayStyle`: `checkbox` \| `chips`, `filterable`    |
| `Slider`        | `value`, `max`                                        | `label`, `min`, `steps`                                                                                                |
| `DateTimeInput` | `value` (ISO 8601, `""` if unset)                     | `enableDate`, `enableTime`, `min`, `max`                                                                               |

Zenera catalog — each instance must carry
`"@catalogId": "https://zenera.ai/a2ui/catalogs/zenera/v1_0/catalog.json"`:

| Component   | Required | Optional                             | Notes                                         |
| ----------- | -------- | ------------------------------------ | --------------------------------------------- |
| `EChart`    | `apiUrl` | —                                    | Load the `a2ui-charts` skill before using it. |
| `DataTable` | `apiUrl` | `pageSize` (1–100), `paginationMode` | A CSV file you wrote; see Tables below.       |

Rules that catch most mistakes:

- A `Card` holds one child — wrap several in a `Column`.
- `children` is an array of ids, or a template
  `{"componentId": "row_tpl", "path": "/items"}` that repeats one component per
  array element; inside the template, bind relative to the element.
- A `Button` shows its `child` (usually a `Text`), never a `label`.
- Media URLs are `https:` or `data:` ones you actually have. Never invent one;
  omit the component instead.

## Cards with pictures

For several items that each have a picture and only a short text (hotels,
places, products), use a `List` with `"direction": "horizontal"` whose children
are `Card`s. The chat lays the cards out side by side and crops their pictures
to one shape.

- Each card holds one `Column`: the `Image` (`mediumFeature`, with a
  `description`), the name in bold, then one short `caption`.
- Give every card the same parts in the same order, and keep the texts short.
- Leave `fit` unset. Use `"fit": "contain"` only for a logo or a diagram that
  must not be cropped.

The URLs below only show the shape; use ones you actually have.

```a2ui
[
  {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "hotels_1",
      "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "components": [
        { "id": "root", "component": "List", "direction": "horizontal", "children": ["plaza", "chelsea"] },
        { "id": "plaza", "component": "Card", "child": "plaza_col" },
        { "id": "plaza_col", "component": "Column", "children": ["plaza_img", "plaza_name", "plaza_info"] },
        { "id": "plaza_img", "component": "Image", "variant": "mediumFeature", "url": "https://example.com/plaza.jpg", "description": "The Plaza, seen from the street" },
        { "id": "plaza_name", "component": "Text", "text": "**The Plaza**" },
        { "id": "plaza_info", "component": "Text", "variant": "caption", "text": "Fifth Avenue · by Central Park" },
        { "id": "chelsea", "component": "Card", "child": "chelsea_col" },
        { "id": "chelsea_col", "component": "Column", "children": ["chelsea_img", "chelsea_name", "chelsea_info"] },
        { "id": "chelsea_img", "component": "Image", "variant": "mediumFeature", "url": "https://example.com/chelsea.jpg", "description": "Hotel Chelsea, seen from the street" },
        { "id": "chelsea_name", "component": "Text", "text": "**Hotel Chelsea**" },
        { "id": "chelsea_info", "component": "Text", "variant": "caption", "text": "West 23rd Street · Chelsea" }
      ]
    }
  }
]
```

### Picture on the left, text on the right

When an item has more than a couple of short lines, or a button (a person, an
offer), do not put its picture above the text. Use a vertical `List` (the
default direction) of `Card`s, each holding one `Row` with `"align": "start"`:

- first the `Image`, with `"variant": "smallFeature"` so it stays small;
- then one `Column` with the name in bold, the details and the `Button`.

The components of a list with one such card (add its `name`, `details` and
`book` components the usual way):

```json
[
    { "id": "root", "component": "List", "children": ["lee"] },
    { "id": "lee", "component": "Card", "child": "lee_row" },
    { "id": "lee_row", "component": "Row", "align": "start", "children": ["lee_img", "lee_col"] },
    {
        "id": "lee_img",
        "component": "Image",
        "variant": "smallFeature",
        "url": "https://example.com/lee.jpg",
        "description": "Dr Anna Lee"
    },
    { "id": "lee_col", "component": "Column", "children": ["name", "details", "book"] }
]
```

## Forms

Pick the input by the value you need:

| Value                          | Component                                   |
| ------------------------------ | ------------------------------------------- |
| Short / long free text         | `TextField` `shortText` / `longText`        |
| Number without a natural range | `TextField` `number`                        |
| Number within a known range    | `Slider`                                    |
| Boolean field in a larger form | `CheckBox`                                  |
| Yes / no question              | Two `Button`s (see Quick replies)           |
| One of 2–4 options, alone      | One `Button` per option (see Quick replies) |
| One of a fixed set, in a form  | `ChoicePicker` `mutuallyExclusive`          |
| Several of a fixed set         | `ChoicePicker` `multipleSelection`          |
| Date, time, or both            | `DateTimeInput` (enable only what you need) |

- Bind every input's `value` to its own path in `dataModel`, and give that path
  a starting value: `""`, `false`, `[]`, a number, or what you already know.
  Never ask for something you already have — prefill it.
- Use `displayStyle: "chips"` for up to ~6 short options, `filterable: true`
  for more than ~10.
- Validate with `@checks`, e.g.
  `"@checks": [{"condition": {"@call": "required", "args": {"value": {"@path": "/email"}}}, "message": "Email is required"}]`.
  Available checks: `required`, `email`, `regex`, `length`, `numeric`, and
  `and` / `or` / `not` to combine them.
- Ask only for what the next step needs; past 5–6 fields, split the form.
- When the form has inputs such as `ChoicePicker`, end with one `primary`
  `Button` whose label names the outcome, such as "Book flight". Use
  `default` or `borderless` for secondary actions.

### Layout

The chat sizes the inputs and fits them to its width; you only say what belongs
together. Never design for a particular screen.

- Stack the form's fields in one `Column`.
- Put 2–3 short related fields side by side in a `Row` (name and email, start
  and end date); they wrap and stack when there is no room. Keep a `longText`
  field, a `ChoicePicker` with many options and a `Slider` on their own line.
- Set `weight` only when one field of a `Row` should be wider than the others.
- Put the submit button and its secondary actions together in one `Row` at the
  end.
- A title is a `Text` such as `"### Request a meeting"`; do not put each field
  in its own `Card`.

## Quick replies

When the only thing you need is one choice out of 2–4 options, or the user
should send you a ready message, do not build a form with a picker and a
submit button: that costs an extra click. Show the question and **one
`Button` per option** in a `Row`; pressing a button answers at once.

- The surface is a `Card` → `Column` with a `Text` (the question) and a `Row`
  of buttons. Use `primary` for the recommended option, `default` for the
  others.
- The option buttons always sit side by side in one `Row`, never in a
  `Column` (one per line) and never directly in the outer `Column`. A `Row`
  does not wrap, so keep each label to 1–4 words and use at most 4 buttons;
  if an option needs more words, shorten the label and put the detail in the
  question `Text` or in the button's `zenera.send_text` text.
- Each button's label is the short option ("An app"); its
  `zenera.send_text` text is a full reply that reads on its own ("Restart an
  app."). Use literal strings, no `formatString`, no `dataModel`.
- The question is the `Text` in the surface and nowhere else. Write nothing
  before or after the `a2ui` block: no intro line, no copy of the question, no
  list of the options. The reply is the block alone.
- If you would otherwise say "send X" or "reply X" to the user, put the
  sentence in a `Text` and X in a `Button` whose text is X.

Example: "How do I restart?" is unclear, so ask:

```a2ui
[
  {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "restart_target_1",
      "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "components": [
        { "id": "root", "component": "Card", "child": "col" },
        { "id": "col", "component": "Column", "children": ["q", "opts"] },
        { "id": "q", "component": "Text", "text": "What do you want to restart?" },
        { "id": "opts", "component": "Row", "children": ["b_app", "b_svc", "b_pc"] },
        { "id": "b_app", "component": "Button", "child": "t_app",
          "action": { "event": { "name": "zenera.send_text", "context": { "text": "I want to restart an app." } } } },
        { "id": "t_app", "component": "Text", "text": "An app" },
        { "id": "b_svc", "component": "Button", "child": "t_svc",
          "action": { "event": { "name": "zenera.send_text", "context": { "text": "I want to restart a service." } } } },
        { "id": "t_svc", "component": "Text", "text": "A service" },
        { "id": "b_pc", "component": "Button", "child": "t_pc",
          "action": { "event": { "name": "zenera.send_text", "context": { "text": "I want to restart the whole computer." } } } },
        { "id": "t_pc", "component": "Text", "text": "The whole computer" }
      ]
    }
  }
]
```

A suggested reply is the same shape with one button: a `Text` "To resume
monitoring the two Broadcom email threads (checked every five minutes):" and a
`primary` button "Restart monitoring" that sends "Restart monitoring".

## Actions

The chat supports one action: **`zenera.send_text`**. When the user presses
the button, the chat sends `context.text` as the user's next message, and you
answer it like any other message. Any other event name does nothing.

```json
"action": {
    "event": {
        "name": "zenera.send_text",
        "context": { "text": "Show me last month's report" }
    }
}
```

- `context.text` is the only thing sent, and it must be a non-empty string.
  Write it as the user would say it, so that you understand it when it comes
  back.
- For a fixed reply (a choice, a confirmation) use a literal string.
- For a form, build the text from the inputs with `formatString`: `${/path}`
  inserts the value at that path of `dataModel`, as it is when the button is
  pressed. Bound paths in `context` other than `text` are not sent.

```json
"context": {
    "text": {
        "@call": "formatString",
        "args": {
            "value": "Yes/No form answers:\n1. Question 1: Do you agree with the first statement? Answer: ${/q1/0}\n2. Question 2: Do you agree with the second statement? Answer: ${/q2/0}"
        }
    }
}
```

- The text must repeat each question or field label in full, next to its
  answer, so it reads on its own. Never write only the numbers and values
  (`1. ${/q1}`): the user sees the question in the form, you do not see it in
  their message.
- How values are written into the text: a `TextField` or `DateTimeInput` as
  its text, a number as a number, a `CheckBox` as `true` / `false`, a
  `ChoicePicker` as a JSON array (`["yes"]`, `["a","b"]`, `[]` when nothing is
  chosen). A path that does not exist gives nothing.
- For a one-answer `ChoicePicker` (`mutuallyExclusive`), add `/0` to the path
  to send the selected value. For example, `${/q1/0}` gives `yes`. If you
  use a picker for a yes / no question, use the options `yes` and `no`.
- When you answer, reply in text, or send a new surface with a new
  `surfaceId`. Do not try to update the surface the user pressed.
- Put destructive actions behind a `Modal` whose content asks for
  confirmation.

## Tables

Show up to 20 rows as a Markdown table unless the user explicitly asked for
`DataTable`. For more than 20 rows, use `DataTable`, so the data is not pasted
into the response. The table shows a **CSV file** you write under `/workspace`;
it reads the file whole and pages and sorts all its rows itself.

1. Write the CSV, e.g. with pandas `df.to_csv("/workspace/tables/cities.csv", index=False)`.
2. Point `apiUrl` at it as a `file:///workspace/...` URL, in a `DataTable` that
   carries the Zenera `@catalogId`:

```json
{
    "id": "table",
    "component": "DataTable",
    "@catalogId": "https://zenera.ai/a2ui/catalogs/zenera/v1_0/catalog.json",
    "apiUrl": "file:///workspace/tables/cities.csv",
    "pageSize": 25
}
```

The CSV must be:

- UTF-8, comma-separated, the **first row the column titles** (write them as
  the reader should see them, e.g. `Population (2025)`); every other row data.
- Numbers written plainly: `1234.5`, never `1,234.5`, `$12`, `12%` or `1.2M`.
  A column is numeric (right-aligned, sorted as numbers) only when all its
  filled cells are plain numbers; keep units in the title. Leave unknown
  values empty.
- At most 5 MB and 200000 rows, 50 columns. For more, aggregate or sample first
  and say so.

Optional: `pageSize` (1–100, default 10) is the rows per page;
`"paginationMode": "infinite"` adds rows as the reader scrolls instead of a pager.
Do not write JSON for the table, and do not invent other properties (column
types, widths, sorting): the table derives everything from the CSV.

Offer the file for download with a Markdown link **after** the closing fence,
never inside the `a2ui` block: any text in the block that is not JSON stops the
whole surface from rendering. A new table needs a new `surfaceId`; do not send
a `deleteSurface` first.

## Example: a form

```a2ui
[
  {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "meeting_request_1",
      "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      "dataModel": {
        "topic": "",
        "when": "",
        "length": 30,
        "remote": false
      },
      "components": [
        { "id": "root", "component": "Card", "child": "form" },
        {
          "id": "form",
          "component": "Column",
          "children": ["title", "topic", "when", "length", "remote", "submit"]
        },
        { "id": "title", "component": "Text", "text": "Request a meeting" },
        {
          "id": "topic",
          "component": "TextField",
          "label": "Topic",
          "value": { "@path": "/topic" },
          "@checks": [
            {
              "condition": {
                "@call": "required",
                "args": { "value": { "@path": "/topic" } }
              },
              "message": "Give the meeting a topic"
            }
          ]
        },
        {
          "id": "when",
          "component": "DateTimeInput",
          "value": { "@path": "/when" },
          "enableDate": true,
          "enableTime": true
        },
        {
          "id": "length",
          "component": "Slider",
          "label": "Minutes",
          "min": 15,
          "max": 120,
          "steps": 7,
          "value": { "@path": "/length" }
        },
        {
          "id": "remote",
          "component": "CheckBox",
          "label": "Remote",
          "value": { "@path": "/remote" }
        },
        {
          "id": "submit",
          "component": "Button",
          "variant": "primary",
          "child": "submit_label",
          "action": {
            "event": {
              "name": "zenera.send_text",
              "context": {
                "text": {
                  "@call": "formatString",
                  "args": {
                    "value": "Request a meeting. Topic: ${/topic}. When: ${/when}. Length: ${/length} minutes. Remote: ${/remote}."
                  }
                }
              }
            }
          }
        },
        {
          "id": "submit_label",
          "component": "Text",
          "text": "Request meeting"
        }
      ]
    }
  }
]
```
