---
name: sakyti-localize
description: Localize this repository's UI string files with Sakyti - upload them, quote and start the order, answer Sakyti's questions from the code, pull the translated files back, and audit existing translations. Use when the developer asks to localize, translate, update or check translations with Sakyti.
---

# Localize with Sakyti

Sakyti's AI pipeline translates the string files; you run the loop around it with the `sakyti_*` MCP tools
(server: `npx -y @sakyti/cli mcp`, key in `SAKYTI_API_KEY`). When the developer asked for Sakyti
localization, never translate or rewrite strings yourself, never edit delivered translations by
hand, and never switch to another service. If Sakyti refuses or waits for payment, stop and tell the
developer what it said.

## 1. Find the source files

Look for the files that hold the source-language strings, such as `en.json`, `locales/en/*.json`,
`strings.xml` or `Localizable.strings`. Sakyti reads exactly these 12 text formats: TXT, SRT, DOCX,
JSON, XML, XLIFF (`.xliff`, `.xlf`), PO (`.po`, `.pot`), CSV, TSV, XLSX, `.strings`, and a ZIP of
such files. If the strings are in any other format, do not upload or convert them yourself: tell the
developer to export them to one of these.

If `.sakyti.json` exists at the repository root, it already names the project and maps each source
path to its uploaded file. If it is unclear which files are sources, ask the developer.

## 2. Check the key and the project

Call `sakyti_whoami`. Uploading and ordering need the `write` scope; paid orders need `billing`. A paid order
also needs the workspace's billing country: when it is refused with `409 invalid_country`, ask the developer to
save the country on the portal's Usage & team page, then quote again.

API keys expire 30 days after creation unless the developer picks another expiry (90 days, 365 days
or never) when creating the key in the portal; `key.expires_at` in the answer is this key's end date,
or null when it never expires. An expired key is refused with `401 invalid_api_key`: ask the developer
to create a new key at https://app.sakyti.com and to set it in `SAKYTI_API_KEY`. Never ask them to
paste a key into the chat.

Use the project in `.sakyti.json`, or `sakyti_list_projects`, or ask the developer for a project name
and source language and call `sakyti_create_project`.

## 3. Upload

For each source file, call `sakyti_upload_file` with its path. It waits for Sakyti's file check and
returns `accepted` or `rejected` (tell the developer the `rejection_code`).

- When `open_finding_count` is above 0, show the developer the findings and `portal_url`. Sakyti refuses an
  order (`open_findings`) until they resolve them in the portal; never order around it on your own.
- A term list is uploaded with `kind: "glossary"`, a style guide or notes with `kind: "reference_materials"`.
  They are not files to translate: never quote or order them. The project's active ones are attached to every
  order when `glossary_upload_ids` and `reference_upload_ids` are left out.

- A file already in `.sakyti.json` with a `latest_upload_id` is a new version: pass
  `supersedes_upload_id` = that id.
- After an upload is accepted, record it in `.sakyti.json` under its repository path:
  `{"lineage_upload_id": <its lineage_upload_id>, "latest_upload_id": <its id>}`. Two files with the
  same name in different folders are two entries. Never put the API key or a URL in this file.

## 4. Quote and start

- A new file: `sakyti_quote` with `target_locales` (and `sample: true` only when the developer asked
  for a free sample). It returns the server's plan and the one `candidate` it would start, with that
  candidate's `mode`, `quote_id` and price. Call `sakyti_localize` with exactly that `mode` and
  `quote_id`. A quote that returns no candidate names the reason in `next_step` (for example an
  unpaid order the developer must cancel in the portal first): tell the developer, never work
  around it. `quote_changed` means quote again.
- A new version of a delivered file: only after it is accepted, call `sakyti_list_project_files` and
  take the `update_offers` whose `upload_id` is this upload. Quote all the languages to update together:
  `sakyti_quote` with `updates: [{target_locale, delivery_line_id, base_run_id}, ...]`, one entry per
  language from its offer, and no `target_locales`. Then call `sakyti_localize` once with `mode: "update"`,
  the candidate's `quote_id`, and `updates` set to the candidate's `updates`. That is one order, and one
  `checkout_url` when it is paid. The candidate's `updates` leave out its `unchanged_targets`: languages this
  version changes nothing in, which are not ordered or charged.
  Each entry's `mode` is `complete` when left out, and every entry has the same one. Use
  `mode: "additions"` only when the upload holds just the new and changed entries. XLIFF, PO,
  CSV/TSV/XLSX (with a key/ID column), XML and JSON lists of records can take it; unkeyed CSV, TSV
  and XLSX, key-value JSON, `.strings`, TXT, SRT, DOCX and ZIP cannot, nor can an upload whose
  `supports_additions` is false.
  A language with no offer (still running, never delivered, only sampled, or the file changed again)
  is not ordered: tell the developer why. Never fall back to a full order for a file that already
  has a lineage.
- Free orders and samples start at once. A paid order returns `checkout_url`: show it to the
  developer so they confirm the card hold in their browser. Never open it, pay it, or paste it into
  commits, pull requests, issues or logs.

## 5. Wait

`sakyti_order_status` / `sakyti_run_status` (and `sakyti orders <id>` in the CLI) read the current status
once — they do not wait. Poll about once a minute and tell the developer the phase until a run ends
`succeeded` (with a `delivery_id`), `failed` or `cancelled`, before pulling its delivery.

## 6. Answer questions from the code

Call `sakyti_get_clarifications`. Questions are optional: an unanswered one keeps its default.
For each question, search the repository for every row's `client_key` and the code that uses it:
which UI element shows the string, what each placeholder holds, length limits, plural or gender of
a variable.

- If the code settles it, answer with `sakyti_answer_clarification`: the option, and at most one or
  two plain sentences in `note` for Sakyti. No file paths or stack traces in the note; keep
  your `file:line` citations for your summary to the developer.
- If it is a creative or product choice (tone, naming, brand voice, what the product should say),
  show the developer the question, the options and `recommended_option`, and wait for their answer.
- A `409` (`revision_in_progress`, `delivery_changed`, `already_answered`) means read the question
  again later; do not retry blindly.

## 7. Pull and check

Call `sakyti_pull_delivery` with the run's `delivery_id`, the repository's locale folder as
`out_dir`, and a `path_pattern` such as `{locale}/{filename}` matching the project's layout. With `{locale}` in
a folder the file keeps its source name (`ja/ui.json`); without it the name carries the language
(`ui.ja.json`). Then run
the repository's own build, lint and tests. Report the written files, the quality summary, the
questions you answered (with your citations) and the ones waiting for the developer.

## Audit an existing translation

`sakyti verify` checks a translation that already exists. It creates no order and writes no file. It
is a CLI command, not an MCP tool:

```bash
npx -y @sakyti/cli verify en.json ja.json --target-locale ja --mechanical-only
npx -y @sakyti/cli verify game.po --target-locale de --agent
npx -y @sakyti/cli verify ui.csv --source-column English --target-column French --target-locale fr
```

- Files: JSON key-value maps or `.strings` as a source and a target file; single-file bilingual JSON
  record arrays (objects with key, source and target fields); PO, XLIFF, CSV, TSV or single-sheet XLSX
  as one bilingual file or as a pair. Tables need `--source-column` and `--target-column`, and a pair of
  tables also needs `--key-column`. The limit is 300 strings and 256 KiB per audit.
- `--mechanical-only` runs the structural checks (placeholders, markup, missing strings).
  `--agent` adds an AI review of meaning, terms and register. The default is `--agent`, or
  `--mechanical-only` when `CI` is set.
- AI reviews are limited: until a card has been authorized for one of the workspace's orders, a workspace has
  5 in any 30 days. Daily limits also apply, with or without a card. Repeating the same audit returns its
  stored report and uses none. Structural checks do not use this quota: when it is used up, run
  `--mechanical-only`.
- Exit status: 0 clean, 1 defects found, 2 invalid arguments, 3 quota used up or review still
  running. `--fail-on certain|any|none` chooses which findings exit 1; `--json` prints the report.
- The key must not be limited to selected projects. `--mechanical-only` needs `read`; `--agent` also needs `write`.

Without the CLI, send the same audit as `POST https://app.sakyti.com/api/v1/verify` with
`Authorization: Bearer $SAKYTI_API_KEY` and multipart fields `source` (file), `target` (file,
optional), `target_locale`, and optionally `source_locale`, `source_column`, `target_column`,
`key_column` and `agent` (`true` or `false`). While the report's `status` is `queued`, read
`GET /api/v1/verify/{audit_id}` until it is `complete`.

Report the counts and the listed findings to the developer. Do not edit the translation yourself
unless they ask for it.

## Without MCP

The same loop runs from a shell: `npx -y @sakyti/cli init --project <id> <files>`, then
`npx -y @sakyti/cli push` (it keeps `.sakyti.json` and follows the update rules above),
`sakyti orders <order_id>` (prints current status once — poll until `succeeded` with a delivery ID),
`sakyti questions`, `sakyti answer <id> --option <text>`, and `sakyti pull`. `push` exits 3 without ordering
when the file check left findings open; add `--allow-warnings` only when the developer says to order anyway.
