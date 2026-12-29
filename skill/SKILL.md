---
name: sakyti-localize
description: Localize this repository's UI string files with Sakyti - upload them, quote and start the order, answer Sakyti's questions from the code, and pull the translated files back. Use when the developer asks to localize, translate or update translations with Sakyti.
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

Use `sakyti_whoami` when the workspace or permissions are unclear. Uploads and orders need `write`.
Paid orders also need `billing` and the workspace's billing country. If a paid quote has no
`plan.country`, ask the developer to save it on the portal's Usage & team page before ordering.

API keys expire 30 days after creation unless the developer picks another expiry (90 days, 365 days
or never) when creating the key in the portal; `key.expires_at` in the answer is this key's end date,
or null when it never expires. An expired key is refused with `401 invalid_api_key`: ask the developer
to create a new key at https://app.sakyti.com and to set it in `SAKYTI_API_KEY`. Never ask them to
paste a key into the chat.

Reuse the developer's `project_id` or the one in `.sakyti.json`. If the ID is unknown, find it with
`sakyti_list_projects`. An empty list means this key sees no active projects. For a requested new
project, use `sakyti_create_project` with workspace-wide write access and pass its `id` straight to
`sakyti_upload_file` as `project_id`. Retry a lost response with the same project inputs.

## 3. Upload

Reuse a known accepted upload for an unchanged file. For a new or changed file, call
`sakyti_upload_file` with its path. On `timed_out`, retry the same file and inputs with a positive
`wait_seconds`. On rejection, report `upload.rejection_code`. Only quote an accepted source.

- When `open_finding_count` is above 0, show the developer the findings and `portal_url`. Sakyti refuses an
  order (`open_findings`) until they resolve them in the portal; never order around it on your own.
- A term list is uploaded with `kind: "glossary"`, a style guide or notes with `kind: "reference_materials"`.
  They are not files to translate: never quote or order them. The project's active ones are attached to every
  order when `glossary_upload_ids` and `reference_upload_ids` are left out.

- For a changed source, pass its `latest_upload_id` from `.sakyti.json` as `supersedes_upload_id`.
- After an upload is accepted, record it in `.sakyti.json` under its repository path:
  `{"lineage_upload_id": <its lineage_upload_id>, "latest_upload_id": <its id>}`. Two files with the
  same name in different folders are two entries. Never put the API key or a URL in this file.

## 4. Quote and start

Follow the quote's `next_step` even when it returns a candidate. A paid order needs a billing country first.

- For a new file, pass its accepted upload ID directly to `sakyti_quote` with `target_locales`. Add
  `sample: true` only for a requested free sample. The quote returns the plan and one `candidate` with
  its `mode`, `quote_id` and price. Call `sakyti_localize` once with the same upload, languages,
  attachment choices and the candidate's `mode` and `quote_id`. A `whole_free` file uses `mode: "sample"`
  for the entire file. A quote that returns no candidate names the reason in `next_step` (for example an
  unpaid order the developer must cancel in the portal first): tell the developer, never work
  around it. `quote_changed` means quote again.
- Once a replacement is accepted, call `sakyti_list_project_files` and match `update_offers` by
  `upload_id` and requested `target_locale`. Call `sakyti_quote` once per upload with
  `updates: [{target_locale, delivery_line_id, base_run_id}, ...]`, one entry per matching language.
  Call `sakyti_localize` once with `mode: "update"`, the candidate's `quote_id`, and the exact
  `candidate.updates` as `updates`. Omit `target_locales` from both calls. This produces one order
  and one `checkout_url` if paid. The quote excludes `unchanged_targets` from `candidate.updates`,
  so those languages incur no charge.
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
  commits, pull requests, issues or logs. Normal status reads return a null URL. Reuse a link you already have.
  If Checkout failed with `error.params.order_id`, request a link with `sakyti_order_status` and
  `open_checkout: true` for that order.

## 5. Wait

Read the order's `runs` first. A `completed` order delivered at least one language. Check each requested
language and report failed or cancelled runs with any `failure_code`. Poll pending runs together about
once a minute with `sakyti_order_status` (CLI `sakyti orders <id>`). Use `sakyti_run_status` for one run's
step counts or a rework run. Stop polling a run on `succeeded`, `failed` or `cancelled`.
Pull only a succeeded run with a `delivery_id`. If you already have that ID, skip the status lookup.

## 6. Answer questions from the code

Use `sakyti_get_clarifications` with a known `question_id` alone or list the project's questions.
Reuse the returned details. Lists have no pagination and fetch every result's details again on repeat.
Narrow the filters or increase `limit` only as needed. Unanswered questions keep their default.
Answer only when `can_answer` is true.
For each question, search the repository for every row's `client_key` and the code that uses it:
which UI element shows the string, what each placeholder holds, length limits, plural or gender of
a variable.

- If the code settles it, pass the exact option to `sakyti_answer_clarification`. Use a short `note`
  when no option fits or extra context matters. Even a note on the default can trigger follow-up
  work. Keep file paths and citations in your summary to the developer.
- If it is a creative or product choice (tone, naming, brand voice, what the product should say),
  show the developer the question, the options and `recommended_option`, and wait for their answer.
- Check `sakyti_run_status` only for a non-null `rework_run_id`. If the answer response is lost,
  check that `question_id` before resubmitting. On a conflict, follow `next_step`.

## 7. Pull and check

To retrieve an existing full delivery, use `sources[].languages[].delivery_id` from
`sakyti_list_project_files` directly. While an update is pending, this can still be the previous
version. For the update itself, wait for its run's delivery ID.

Pulling overwrites matching files. Keep the output separate from sources. Call
`sakyti_pull_delivery` with the run's `delivery_id`, the repository's locale folder as
`out_dir`, and a `path_pattern` such as `{locale}/{filename}` matching the project's layout. With `{locale}` in
a folder the file keeps its source name (`ja/ui.json`); without it the name carries the language
(`ui.ja.json`). A null `report` still leaves the files in place. Run the repository's own build,
lint and tests. Report the written files, the available quality summary, the
questions you answered (with your citations) and the ones waiting for the developer.

## Without MCP

The same loop runs from a shell: `npx -y @sakyti/cli init --project <id> <files>`, then
`npx -y @sakyti/cli push` (it keeps `.sakyti.json` and follows the update rules above),
`sakyti orders <order_id>` (prints current status once — poll until `succeeded` with a delivery ID),
`sakyti questions`, `sakyti answer <id> --option <text>`, and `sakyti pull`. `push` exits 3 without ordering
when the file check left findings open; add `--allow-warnings` only when the developer says to order anyway.
