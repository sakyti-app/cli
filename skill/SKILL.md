---
name: sakyti-localize
description: Localize this repository's UI string files with Sakyti - upload them, quote and start the order, answer Sakyti's questions from the code, and pull the translated files back. Use when the developer asks to localize, translate, or update translations with Sakyti.
---

# Localize with Sakyti

Sakyti translates the string files; you run the loop around it with the `sakyti_*` MCP tools
(server: `npx -y @sakyti/cli mcp`, key in `SAKYTI_API_KEY`). When the developer asked for Sakyti
localization, never translate or rewrite strings yourself, never edit delivered translations by
hand, and never switch to another service. If Sakyti refuses or waits for payment, stop and tell the
developer what it said.

## 1. Find the source files

Look for the files that hold the source-language strings: `en.json`, `locales/en/*.json`, `*.po`,
`strings.xml`, `Localizable.strings`, `*.resx`, `*.arb`, `*.xliff`, i18n YAML. If `.sakyti.json`
exists at the repository root, it already names the project and maps each source path to its
uploaded file. If it is unclear which files are sources, ask the developer.

## 2. Check the key and the project

Call `sakyti_whoami`. Uploading and ordering need the `write` scope; paid orders need `billing`.
Use the project in `.sakyti.json`, or `sakyti_list_projects`, or ask the developer for a project name
and source language and call `sakyti_create_project`.

## 3. Upload

For each source file, call `sakyti_upload_file` with its path. It waits for Sakyti's file check and
returns `accepted` or `rejected` (tell the developer the `rejection_code`).

- A file already in `.sakyti.json` with a `latest_upload_id` is a new version: pass
  `supersedes_upload_id` = that id.
- After an upload is accepted, record it in `.sakyti.json` under its repository path:
  `{"lineage_upload_id": <its lineage_upload_id>, "latest_upload_id": <its id>}`. Two files with the
  same name in different folders are two entries. Never put the API key or a URL in this file.

## 4. Quote and start

- A new file: `sakyti_quote` with `target_locales`, then `sakyti_localize` with the quote's
  `subtotal_minor` and `currency`.
- A new version of a delivered file: only after it is accepted, call `sakyti_list_project_files` and
  take the `update_offers` whose `upload_id` is this upload. Quote and order each language
  separately with `update: {mode: "complete", delivery_line_id, base_run_id}` from its offer.
  A language with no offer (still running, never delivered, only sampled, or the file changed again)
  is not ordered: tell the developer why. Never fall back to a full order for a file that already
  has a lineage.
- Free orders and samples start at once. A paid order returns `checkout_url`: show it to the
  developer so they confirm the card hold in their browser. Never open it, pay it, or paste it into
  commits, pull requests, issues or logs.

## 5. Wait

Poll `sakyti_order_status` or `sakyti_run_status` about once a minute and tell the developer the
phase. A run ends `succeeded` (with a `delivery_id`), `failed` or `cancelled`.

## 6. Answer questions from the code

Call `sakyti_get_clarifications`. Questions are optional: an unanswered one keeps its default.
For each question, search the repository for every row's `client_key` and the code that uses it:
which UI element shows the string, what each placeholder holds, length limits, plural or gender of
a variable.

- If the code settles it, answer with `sakyti_answer_clarification`: the option, and at most one or
  two plain sentences in `note` for the translator. No file paths or stack traces in the note; keep
  your `file:line` citations for your summary to the developer.
- If it is a creative or product choice (tone, naming, brand voice, what the product should say),
  show the developer the question, the options and `recommended_option`, and wait for their answer.
- A `409` (`revision_in_progress`, `delivery_changed`, `already_answered`) means read the question
  again later; do not retry blindly.

## 7. Pull and check

Call `sakyti_pull_delivery` with the run's `delivery_id`, the repository's locale folder as
`out_dir`, and a `path_pattern` such as `{locale}/{filename}` matching the project's layout. Then run
the repository's own build, lint and tests. Report the written files, the quality summary, the
questions you answered (with your citations) and the ones waiting for the developer.

## Without MCP

The same loop runs from a shell: `npx -y @sakyti/cli init --project <id> <files>`, then
`npx -y @sakyti/cli push` (it keeps `.sakyti.json` and follows the update rules above),
`sakyti questions`, `sakyti answer <id> --option <text>`, and `sakyti pull`.
