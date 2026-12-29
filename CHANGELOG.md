# Changelog

## 0.1.15 (2026-12-29)

- Reuse the project ID from an accepted replacement and look up update offers once per project. This avoids extra searches and keeps projects with the same name separate.
- For price checks, report the quoted subtotal, including any minimum charge. If a requested free sample is unavailable, stop and explain why.
- Distinguish a blocking unpaid order from a failed Checkout request. While payment authorization is pending, check the existing order without reopening Checkout.
- Explain how to recover from conflicting retries, missing permissions and stale file versions. Agents can also download an available sample or full delivery directly by ID.

## 0.1.14 (2026-12-29)

- Show each run's `failure_code` in `sakyti_localize` and `sakyti_order_status`. A completed order may include failed languages. Agents can check all runs together.
- Explain when to quote a new file directly and how to match update offers for a replacement. An existing delivery can still be the previous version while an update is pending.
- Clarify that question lists have no pagination. Agents can reuse the details already returned and narrow the filters to avoid repeated requests.
- Follow the quote's `next_step` before ordering. For updates, copy `candidate.updates` exactly and omit `target_locales` so unchanged languages stay out of the order.

## 0.1.13 (2026-12-29)

- Explain what empty `sources` and `update_offers` mean in `sakyti_list_project_files`. A delivered file can have no updates available.
- Show how to fetch one clarification by `question_id` in a single request. Listing questions takes one request plus one detail request per result.
- Give `sakyti_create_project` and `sakyti_localize` specific recovery steps when a response is lost. Agents can check a known order ID or retry the original request with the same inputs and key.

## 0.1.12 (2026-12-29)

- Move update batching guidance to `sakyti_quote`. Agents can use one file listing to group matching languages into one quote per upload.
- Explain when to pass a known `delivery_id` straight to `sakyti_pull_delivery` and skip another status check.
- Clarify when to answer with an option or a note. Only poll for follow-up work when `rework_run_id` has a value.
- Distinguish requesting a payment link from checking an order. While payment confirmation is pending, `sakyti_order_status` now tells agents to wait and check again without requesting another link.

## 0.1.11 (2026-12-28)

- Clarify inputs, defaults and next steps for all 12 MCP tools. Agents can reuse project and delivery IDs, check several runs together and avoid reopening checkout.
- Correct the paid-order permission check to require both `write` and `billing`. Flag a missing billing country before a paid order.
- Reject conflicting sample requests and empty clarification answers locally. Explain when an answer starts follow-up work and how to check a lost response.
- Check output paths before looking up a run and explain when pulling a delivery overwrites files.

## 0.1.10 (2026-12-25)

- Remove the deprecated `sakyti verify` command and its endpoint references; `@sakyti/cli` focuses strictly on the full localization pipeline (`init`, `push`, `quote`, `orders`, `status`, `questions`, `answer`, `pull`, `whoami`, `mcp`).
- Align `SKILL.md`, `README.md`, and error handling with the current Control Plane v2 API.

## 0.1.6 (2026-12-24)

- Batch multi-language file updates in `sakyti push` into one quote, one order, and one Stripe Checkout payment (single `$0.50` minimum, 100% first + 50% additional languages upfront).
- Exclude unchanged target languages cleanly in batched updates instead of blocking remaining targets; exit `0` when all targets are already up to date.
- Return exit status `1` with valid `--json` output (instead of usage error exit `2`) on `sakyti pull` SHA-256 checksum mismatches, expired deliveries, and unavailable/rejected deliveries.

## 0.1.5 (2026-12-24)

- Make `sakyti init --create` idempotent, refine `sakyti verify` allowance/estimate wording, and harden `sakyti pull` against report outages.

## 0.1.4 (2026-12-23)

- Drop duplicate locale suffix on `sakyti pull` when output pattern already includes `{locale}` in a folder.
- Add `.sakyti.json.lock` locking + atomic writes so concurrent `sakyti init` invocations never drop files.
- Enable transient retries on stateless `quote()` calls, format API errors clearly, and keep `--json` valid on mid-response disconnects.
- Default `sakyti push` to attach project glossaries and style guides automatically, block open file findings by default with `--allow-warnings` opt-in, and preserve `--update-mode additions` in recovery commands.
- Expose `supports_additions` in MCP upload/file tool outputs and clarify glossary/style-guide handling.

## 0.1.3 (2026-12-23)
- Fix `sakyti quote` and `sakyti push` request schema (`target_locales` instead of stale `languages` field) so quoting and ordering succeed against the live Sakyti API.
- Add `sakyti verify` CLI command for structural and AI translation audits (`POST /api/v1/verify`).
- Update `SKILL.md` and `README.md` with all 12 supported string formats, `sakyti verify` guidance, and 30-day default API key expiry.
- Preserve `.mcp.json` and `skills/sakyti-localize/SKILL.md` parity.

## 0.1.2 (2026-12-22)
- Add `.mcp.json` and `skills/sakyti-localize/SKILL.md` for Open Plugins / Cursor Directory discovery.
- Add `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and GitHub Actions CI.
- Expand npm keywords and package metadata (`cli` bin alias retained for `npx -y @sakyti/cli`).

## 0.1.1 (2026-12-18)
- Add repository URL metadata and README Glama listing.

## 0.1.0 (2026-12-18)
- Initial release of `@sakyti/cli` and 12-tool stdio MCP server (`com.sakyti/localize`).
