"""The real `sakyti` CLI and the real `sakyti-mcp` server against a live Control Plane v2.

Nothing on the client side is faked: the built bins run as child processes and talk HTTP to the
portal's `/api/v1`. The CLI initializes a repository with two `ui.txt` files in different
folders, pushes them (two new files, two lineages, full orders), pulls the deliveries, pushes a
change to one of them as a delta update bound to its update offer, reads a question with its
evidence rows and answers it. The MCP server, driven over stdio JSON-RPC, lists its tools, reads
the account and the project's lineages, uploads and localizes a third file, follows its run,
pulls the delivery and reads the answered question.
"""

from __future__ import annotations

import json
import os
import queue
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from conftest import PACKAGE, Live
from sqlalchemy import text

CLI = PACKAGE / "dist" / "cli.js"
MCP = PACKAGE / "dist" / "mcp.js"
NODE = os.environ.get("NODE", "node")


def environment(live: Live, home: Path) -> dict[str, str]:
    return {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "SAKYTI_API_KEY": live.secret,
        "SAKYTI_BASE_URL": live.base_url,
    }


def sakyti(
    live: Live, repo: Path, *args: str, expect: int = 0
) -> subprocess.CompletedProcess[str]:
    done = subprocess.run(
        [NODE, str(CLI), *args],
        cwd=repo,
        env=environment(live, repo.parent),
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    assert done.returncode == expect, (args, done.returncode, done.stdout, done.stderr)
    return done


def until(read: Any, done: Any, seconds: float = 120) -> Any:
    deadline = time.monotonic() + seconds
    while True:
        value = read()
        if done(value):
            return value
        assert time.monotonic() < deadline, f"timed out; last: {value}"
        time.sleep(0.5)


def languages(live: Live, repo: Path) -> dict[str, dict[str, str]]:
    """{lineage: {locale: state}} as `sakyti status --json` reads it."""
    files = json.loads(sakyti(live, repo, "status", "--json").stdout)["files"]
    return {
        s["lineage_upload_id"]: {x["target_locale"]: x["state"] for x in s["languages"]}
        for s in files["sources"]
    }


class McpClient:
    """A minimal MCP client over stdio: newline-delimited JSON-RPC 2.0."""

    def __init__(self, live: Live, workspace: Path) -> None:
        self.process = subprocess.Popen(
            [NODE, str(MCP)],
            cwd=workspace,
            env=environment(live, workspace.parent),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.lines: queue.Queue[str] = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()
        self.next_id = 0

    def _read(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            self.lines.put(line)

    def send(self, message: dict[str, Any]) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

    def request(
        self, method: str, params: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        self.next_id += 1
        self.send(
            {
                "jsonrpc": "2.0",
                "id": self.next_id,
                "method": method,
                "params": params or {},
            }
        )
        deadline = time.monotonic() + 300
        while True:
            line = self.lines.get(timeout=max(0.1, deadline - time.monotonic()))
            message = json.loads(line)
            if message.get("id") == self.next_id:
                assert "error" not in message, message
                result: dict[str, Any] = message["result"]
                return result

    def call(self, name: str, **arguments: Any) -> tuple[bool, Any]:
        result = self.request("tools/call", {"name": name, "arguments": arguments})
        return bool(result.get("isError")), json.loads(result["content"][0]["text"])

    def close(self) -> None:
        if self.process.stdin:
            self.process.stdin.close()
        self.process.terminate()
        self.process.wait(10)


def test_cli_and_mcp_drive_the_live_public_api(live: Live, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    (repo / "app").mkdir(parents=True)
    (repo / "web").mkdir()
    (repo / "app" / "ui.txt").write_bytes(b"Start the engine.\nOpen the map.\n")
    (repo / "web" / "ui.txt").write_bytes(b"Quit the game.\nSave the game.\n")

    # --- the CLI ------------------------------------------------------------------------
    assert live.workspace.email in sakyti(live, repo, "whoami").stdout

    sakyti(
        live,
        repo,
        "init",
        "--create",
        "Game",
        "--source-locale",
        "en",
        "--target",
        "fr",
        "app/ui.txt",
        "web/ui.txt",
    )
    manifest = json.loads((repo / ".sakyti.json").read_text())
    project_id = manifest["project_id"]
    assert manifest["files"] == {
        "app/ui.txt": {"lineage_upload_id": None, "latest_upload_id": None},
        "web/ui.txt": {"lineage_upload_id": None, "latest_upload_id": None},
    }

    pushed = json.loads(
        sakyti(live, repo, "push", "--json", "--wait-seconds", "120").stdout
    )["results"]
    assert [(r["path"], r["outcome"]) for r in pushed] == [
        ("app/ui.txt", "ordered"),
        ("web/ui.txt", "ordered"),
    ]
    for result in pushed:
        assert result["upload"]["status"] == "accepted"
        assert result["upload"]["supersedes_upload_id"] is None
        [line] = result["results"]
        assert (line["action"], line["order"]["status"], line["order"]["purpose"]) == (
            "full",
            "active",
            "start",
        )
    manifest = json.loads((repo / ".sakyti.json").read_text())
    app_lineage = manifest["files"]["app/ui.txt"]["lineage_upload_id"]
    web_lineage = manifest["files"]["web/ui.txt"]["lineage_upload_id"]
    assert app_lineage != web_lineage  # two files named ui.txt stay two files

    until(
        lambda: languages(live, repo),
        lambda v: (
            v.get(app_lineage) == {"fr": "delivered"}
            and v.get(web_lineage) == {"fr": "delivered"}
        ),
    )
    pulled = sakyti(
        live, repo, "pull", "--out-pattern", "{source_dir}/locales/{locale}/{filename}"
    )
    assert (
        repo / "app/locales/fr/ui.txt"
    ).read_bytes() == b"Start the engine.\nOpen the map.\n"
    assert (
        repo / "web/locales/fr/ui.txt"
    ).read_bytes() == b"Quit the game.\nSave the game.\n"
    assert "wrote app/locales/fr/ui.txt" in pulled.stdout

    # A change to app/ui.txt is the next version of its lineage, updated through its offer.
    first_app_upload = manifest["files"]["app/ui.txt"]["latest_upload_id"]
    (repo / "app" / "ui.txt").write_bytes(b"Start the engine.\nOpen the big map.\n")
    update = json.loads(
        sakyti(
            live, repo, "push", "app/ui.txt", "--json", "--wait-seconds", "120"
        ).stdout
    )["results"]
    [result] = update
    assert result["upload"]["supersedes_upload_id"] == first_app_upload
    assert result["upload"]["lineage_upload_id"] == app_lineage
    [line] = result["results"]
    assert line["action"] == "update"
    assert line["order"]["purpose"] == "update"
    assert [r["kind"] for r in line["order"]["runs"]] == ["update"]
    update_run = line["order"]["runs"][0]["id"]
    manifest = json.loads((repo / ".sakyti.json").read_text())
    assert manifest["files"]["app/ui.txt"]["latest_upload_id"] == result["upload"]["id"]
    assert manifest["files"]["web/ui.txt"]["lineage_upload_id"] == web_lineage

    status = until(
        lambda: json.loads(
            sakyti(live, repo, "orders", line["order"]["id"], "--json").stdout
        )[0],
        lambda o: o["runs"][0]["status"] in ("succeeded", "failed"),
    )
    assert status["runs"][0]["status"] == "succeeded", status
    sakyti(
        live, repo, "pull", "--out-pattern", "{source_dir}/locales/{locale}/{filename}"
    )
    assert (
        repo / "app/locales/fr/ui.txt"
    ).read_bytes() == b"Start the engine.\nOpen the big map.\n"

    # A question the update run asked, with an evidence row, answered over the CLI.
    with live.superuser.begin() as conn:
        question_id = str(
            conn.execute(
                text(
                    "INSERT INTO question (org_id, project_id, target_locale, question_key, source_identity,"
                    " question, options, default_option, evidence, asked_by_run_id)"
                    " VALUES (:o, :p, 'fr', 'q-map', 'probe', 'Is the map a menu or an item?',"
                    " '{menu,item}', 'menu', CAST(:e AS jsonb), :r) RETURNING id"
                ),
                {
                    "o": live.workspace.org_id,
                    "p": project_id,
                    "e": json.dumps(
                        {
                            "recommended_option": "item",
                            "items": [
                                {
                                    "client_key": "line-2",
                                    "excerpt": "Open the big map.",
                                    "label": "app/ui.txt",
                                    "entry_refs": ["e2"],
                                }
                            ],
                        }
                    ),
                    "r": update_run,
                },
            ).scalar_one()
        )
    questions = json.loads(sakyti(live, repo, "questions", "--json").stdout)
    [asked] = [q for q in questions if q["id"] == question_id]
    assert asked["rows"] == [
        {
            "label": "app/ui.txt",
            "excerpt": "Open the big map.",
            "client_key": "line-2",
            "entry_refs": ["e2"],
            # The seeded question names no delivered version, so there is no row text to show.
            "source": None,
            "delivered": None,
            "filename": None,
        }
    ]
    assert asked["recommended_option"] == "item"
    answered = json.loads(
        sakyti(live, repo, "answer", question_id, "--option", "item", "--json").stdout
    )
    assert answered["status"] == "answered"
    assert uuid.UUID(
        answered["rework_run_id"]
    )  # the delivered version re-opens as a rework
    again = sakyti(live, repo, "answer", question_id, "--option", "menu", expect=1)
    assert "409 already_answered" in again.stderr

    # --- the MCP server -----------------------------------------------------------------
    (repo / "web" / "menu.txt").write_bytes(b"New game.\nLoad game.\n")
    mcp = McpClient(live, repo)
    try:
        init = mcp.request(
            "initialize",
            {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "e2e", "version": "0"},
            },
        )
        assert init["serverInfo"]["name"] == "sakyti"
        mcp.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        tools = {t["name"] for t in mcp.request("tools/list")["tools"]}
        assert len(tools) == 12 and "sakyti_pull_delivery" in tools

        error, me = mcp.call("sakyti_whoami")
        assert (
            not error
            and me["email"] == live.workspace.email
            and me["can_order_paid"] is True
        )
        error, projects = mcp.call("sakyti_list_projects")
        assert project_id in {p["id"] for p in projects}
        error, files = mcp.call("sakyti_list_project_files", project_id=project_id)
        assert {s["lineage_upload_id"] for s in files["sources"]} == {
            app_lineage,
            web_lineage,
        }

        error, uploaded = mcp.call(
            "sakyti_upload_file",
            project_id=project_id,
            path="web/menu.txt",
            wait_seconds=120,
        )
        assert not error, uploaded
        assert (
            uploaded["upload"]["status"] == "accepted"
            and uploaded["upload"]["filename"] == "menu.txt"
        )
        upload_id = uploaded["upload"]["id"]
        error, quote = mcp.call(
            "sakyti_quote", upload_id=upload_id, target_locales=["de"]
        )
        candidate = quote["candidate"]
        assert not error and candidate["price"]["subtotal_minor"] == 0, quote
        error, order = mcp.call(
            "sakyti_localize",
            upload_id=upload_id,
            target_locales=["de"],
            mode=candidate["mode"],
            quote_id=candidate["quote_id"],
        )
        assert not error and order["status"] == "active", order
        run_id = order["runs"][0]["run_id"]
        run = until(
            lambda: mcp.call("sakyti_run_status", run_id=run_id)[1],
            lambda r: r["status"] in ("succeeded", "failed"),
        )
        assert run["status"] == "succeeded" and run["delivery_id"], run

        error, pulled = mcp.call(
            "sakyti_pull_delivery",
            run_id=run_id,
            out_dir="mcp-out",
            path_pattern="{locale}/{filename}",
        )
        assert not error, pulled
        assert pulled["written"] == ["mcp-out/de/menu.txt"]
        assert (
            repo / "mcp-out/de/menu.txt"
        ).read_bytes() == b"New game.\nLoad game.\n"
        error, refused = mcp.call(
            "sakyti_pull_delivery", run_id=run_id, out_dir="../outside"
        )
        assert error and refused["error"]["code"] == "refused_locally"

        error, read = mcp.call("sakyti_get_clarifications", question_id=question_id)
        assert not error and read["questions"][0]["answered_option"] == "item"
        assert read["questions"][0]["rows"][0]["client_key"] == "line-2"
        error, conflict = mcp.call(
            "sakyti_answer_clarification", question_id=question_id, option="menu"
        )
        assert error and conflict["error"] == {
            "status": 409,
            "code": "already_answered",
            "params": {},
            "field": None,
        }
        assert "sakyti_get_clarifications" in conflict["next_step"]
    finally:
        mcp.close()


def test_verify_is_report_only_and_replays_across_filenames(
    live: Live, tmp_path: Path
) -> None:
    """A real multipart command, tenant transaction, quote and CLI exit code."""
    (tmp_path / "en.json").write_bytes(b'{"score":"{points}"}')
    (tmp_path / "fr.json").write_bytes(b'{"score":"{other}"}')
    options = ("fr.json", "--target-locale", "fr", "--mechanical-only", "--json")
    with live.superuser.connect() as conn:
        orders = text("SELECT count(*) FROM customer_order")
        before = conn.scalar(orders)
        done = sakyti(live, tmp_path, "verify", "en.json", *options, expect=1)
        report = json.loads(done.stdout)
        assert report["schema"] == "verify_report.v1" and report["status"] == "complete"
        assert report["top"][0]["kind"] == "placeholder_not_in_source"
        assert report["fix_offer"]["strings"] == 1
        assert report["coverage"]["agent_entries_read"] == 0
        (tmp_path / "en.json").rename(tmp_path / "renamed.json")
        again = sakyti(live, tmp_path, "verify", "renamed.json", *options, expect=1)
        assert json.loads(again.stdout) == report
        assert conn.scalar(orders) == before
        assert conn.scalar(text("SELECT count(*) FROM job WHERE lane='verify'")) == 0
    assert {path.name for path in tmp_path.iterdir()} == {"renamed.json", "fr.json"}


def test_certain_gate_allows_inherited_syntax_and_fails_on_new_damage(
    live: Live, tmp_path: Path
) -> None:
    source = {"action": "Press <Attack> to strike", "open": "Use '{' to open"}
    target = {"action": "Appuyez sur <Attack>", "open": "Ouvrir avec '{'"}
    (tmp_path / "en.json").write_text(json.dumps(source))
    translated = tmp_path / "fr.json"
    translated.write_text(json.dumps(target))
    args = (
        "verify",
        "en.json",
        "fr.json",
        "--target-locale",
        "fr",
        "--mechanical-only",
        "--fail-on",
        "certain",
        "--json",
    )
    assert json.loads(sakyti(live, tmp_path, *args).stdout)["counts"]["certain"] == {}
    target["action"] += " {"
    translated.write_text(json.dumps(target))
    damaged = sakyti(live, tmp_path, *args, expect=1)
    assert json.loads(damaged.stdout)["counts"]["certain"] == {
        "placeholder_malformed": 1
    }
