# @sakyti/cli

Localize your app's string files with [Sakyti](https://sakyti.com/agents) from your coding agent
(MCP), your terminal, or CI. One package: the `sakyti` CLI, the `sakyti-mcp` server, and a skill
that teaches your agent the loop.

## 1. Get a key (30 seconds)

Sign in to [app.sakyti.com](https://app.sakyti.com), open **Usage & team → API keys**, create an API key, and copy it once:

```bash
export SAKYTI_API_KEY=sk_live_...
```

A key expires after 30 days unless you pick another expiry (90 days, 365 days or never) when you create
it. An expired key is refused with `401 invalid_api_key`; create a new one and replace it wherever you
set it, CI secrets included.

Or keep it out of your shell history in `~/.config/sakyti/config.json`: `{"api_key": "sk_live_..."}`.
Never commit it. `.sakyti.json` in your repository holds only the project and file mapping; it must
be a regular file, and the CLI refuses a `.sakyti.json` symlink before sending anything.

## 2. Connect your agent

**Claude Code**

```bash
claude mcp add sakyti -e SAKYTI_API_KEY=sk_live_... -- npx -y @sakyti/cli mcp
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.sakyti]
command = "npx"
args = ["-y", "@sakyti/cli", "mcp"]
env = { SAKYTI_API_KEY = "sk_live_..." }
```

**Cursor** (`~/.cursor/mcp.json`) and **Antigravity** (MCP servers, raw config): the same entry

```json
{
  "mcpServers": {
    "sakyti": {
      "command": "npx",
      "args": ["-y", "@sakyti/cli", "mcp"],
      "env": { "SAKYTI_API_KEY": "sk_live_..." }
    }
  }
}
```

`npx -y --package=@sakyti/cli sakyti-mcp` starts the same server.

Then add the skill, so the agent runs the whole loop (upload, quote, start, answer Sakyti's
questions from your code, pull, build). For Claude Code:

```bash
mkdir -p ~/.claude/skills/sakyti-localize
curl -fsSL https://unpkg.com/@sakyti/cli/skill/SKILL.md -o ~/.claude/skills/sakyti-localize/SKILL.md
```

For Codex use `~/.codex/skills/sakyti-localize/SKILL.md`; for Cursor and Antigravity add the same
file as a project rule or skill. Then ask: *"Localize our UI strings into French and German with
Sakyti."*

## 3. Or use the CLI

```bash
npx -y @sakyti/cli init --create "My Game" --source-locale en --target fr,de locales/en/ui.json
npx -y @sakyti/cli push            # upload changed files, start free orders, print paid Checkout links
npx -y @sakyti/cli status          # files, languages, update offers
npx -y @sakyti/cli questions       # Sakyti's optional questions, with each string's key
npx -y @sakyti/cli answer <id> --option "person"
npx -y @sakyti/cli pull --out-pattern "locales/{locale}/{filename}"
```

`push` sends a changed file as the next version of the same file and orders only the update of
what changed, per language. A language that cannot be updated now (still running, never delivered,
changed again elsewhere) is reported, never re-ordered at full price. A full order happens only for
a file Sakyti has not seen, or with `--mode full`.

Paid orders never charge a card from the CLI: they print a Stripe Checkout link that you open
yourself. Free orders and samples start at once.

### Audit an existing translation

```bash
sakyti verify en.json ja.json --target-locale ja --agent
sakyti verify game.po --target-locale de --mechanical-only --json
sakyti verify ui.csv --source-column English --target-column French --target-locale fr
```

Use a key with read and write access that is not limited to selected projects. Verify accepts up to 300 strings and 256 KiB
including upload overhead. The report includes counts, up to 20 findings with excerpts from the
uploaded files, agent coverage and a fix estimate. It creates no order or translated file.

Outside CI the default includes an agent review. CI runs structural checks unless you pass
`--agent`. Repeating the same files, languages, columns and mode in your workspace reuses the
report for 30 days. The default `--fail-on certain` exits 1 for confirmed structural defects.
Use `--fail-on any` to include agent findings or `--fail-on none` to report without gating.
A clean run exits 0. Invalid arguments exit 2. Exhausted agent quota or a pending audit at
`--wait-seconds` exits 3 and prints the available report.

## 4. CI: GitHub Actions

```yaml
- uses: sakyti-app/localize-action@v0   # https://github.com/sakyti-app/localize-action
  with:
    api-key: ${{ secrets.SAKYTI_API_KEY }}
    project-id: 8d4f0e8a-...
    files: locales/en/**/*.json
    target-locales: fr,de
    out-pattern: locales/{locale}/{filename}
    open-pr: true
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

See the Action's README. It reads its URL, files and output pattern only from the workflow, refuses symlinks that
lead outside them, and never prints a Checkout link: a paid order is reported by size, amount and
the portal link.

## Reference

| Variable | Meaning |
| --- | --- |
| `SAKYTI_API_KEY` | The API key (required) |
| `SAKYTI_BASE_URL` | The service, default `https://app.sakyti.com` |
| `SAKYTI_WORKSPACE` | The folder the MCP server reads and writes in, default its start folder |

Output patterns take `{locale}`, `{filename}` (the delivered file's name), `{source_dir}` and
`{source_name}`. A delivered file is written only at the exact path its pattern renders, never
through a symlinked folder or file, and never into `.git/`, `.github/`, lockfiles, `package.json`
or `.env` files.

## Glama MCP Server Listing

[![sakyti-app/cli MCP server](https://glama.ai/mcp/servers/sakyti-app/cli/badges/score.svg)](https://glama.ai/mcp/servers/sakyti-app/cli)

On the [Sakyti Localization Glama listing](https://glama.ai/mcp/servers/sakyti-app/cli), you can:

- browse the server's 12 MCP tools and check its quality score
- test the server online using [MCP Inspector](https://glama.ai/mcp/inspector)

MIT licensed.
