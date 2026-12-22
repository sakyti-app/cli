# Changelog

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
