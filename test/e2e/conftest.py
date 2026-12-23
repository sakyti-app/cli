"""A live Control Plane v2 for the @sakyti/cli end-to-end test.

The real portal app (`cpv2.portal_app.create_app`, `/api/v1` included) serves on a real socket
against a clone of the migrated template database; a workspace and an API key are written as the
v2 suite writes them (`tests/support.py`); a worker thread runs file checks with the real check
handler and text runs with the walking skeleton's source-copy stand-in (`SkeletonTranslate`), the
same stand-in the v2 suite uses, so no model is called.

Run from `app/controlplane_v2` under `scripts/pg_test_server.sh` (docs/testing.md, "sakyti-cli").
"""

from __future__ import annotations

import os
import sys
import threading
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[4]
V2 = REPO / "app" / "controlplane_v2"
sys.path[:0] = [str(V2 / "backend"), str(V2 / "tests")]

from cpv2.intake.check_job import CHECK_UPLOAD, CheckUploadHandler  # noqa: E402
from cpv2.platform.db import make_engine  # noqa: E402
from cpv2.platform.settings import Settings  # noqa: E402
from cpv2.platform.storage import ArtifactStore  # noqa: E402
from cpv2.portal_app import create_app  # noqa: E402
from cpv2.worker import work_once  # noqa: E402
from sqlalchemy import Engine, create_engine  # noqa: E402
from support import (  # noqa: E402
    ORIGIN,
    SkeletonTranslate,
    Workspace,
    bound_socket,
    clone_database,
    mint_key,
    role_url,
    seed_workspace,
    serve,
)

PACKAGE = REPO / "packages" / "sakyti-cli"


@dataclass
class Live:
    base_url: str
    secret: str
    workspace: Workspace
    superuser: Engine
    settings: Settings
    outcomes: list[object] = field(default_factory=list)


class Worker(threading.Thread):
    """Claims and runs due jobs until stopped: file checks, and translate and update runs."""

    def __init__(self, settings: Settings, outcomes: list[object]) -> None:
        super().__init__(daemon=True)
        self.settings, self.outcomes, self.stop = settings, outcomes, threading.Event()
        self.error: BaseException | None = None

    def run(self) -> None:
        url = self.settings.worker_database_url
        assert url is not None
        engine = make_engine(url, worker=True, pool_size=2, max_overflow=1)
        store = ArtifactStore(self.settings.artifact_root)
        registry = {
            CHECK_UPLOAD: CheckUploadHandler(
                store, self.settings.artifact_root.parent, mapping=None
            ),
            "translate": SkeletonTranslate(store, "translate"),
            "update": SkeletonTranslate(store, "update"),
        }
        lease = timedelta(seconds=self.settings.job_lease_seconds)
        try:
            while not self.stop.is_set():
                outcome = work_once(
                    engine, registry, "sakyti-cli-e2e", ["housekeeping", "text"], lease
                )
                if outcome is None:
                    self.stop.wait(0.2)
                else:
                    self.outcomes.append(outcome)
        except BaseException as exc:  # surfaced by the fixture's teardown
            self.error = exc
        finally:
            engine.dispose()


@pytest.fixture(scope="session")
def live(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Live]:
    if "CPV2_TEST_PG_PORT" not in os.environ:
        pytest.fail(
            "start PostgreSQL with app/controlplane_v2/scripts/pg_test_server.sh"
        )
    if not (PACKAGE / "dist" / "cli.js").is_file():
        pytest.fail(
            "build the package first: npm --prefix packages/sakyti-cli run build"
        )
    name = "cpv2_sakyti_cli_e2e"
    clone_database(name)
    root = tmp_path_factory.mktemp("cpv2")
    (root / "dist").mkdir()
    (root / "dist" / "index.html").write_text("<!doctype html><title>portal</title>")
    settings = Settings(
        database_url=role_url("autopilot_app", name),
        worker_database_url=role_url("autopilot_worker", name),
        session_secret="test-secret",
        public_origin=ORIGIN,
        session_secure=False,
        artifact_root=root / "artifacts",
        frontend_dist=root / "dist",
        argon2_time_cost=1,
        argon2_memory_cost=8,
        argon2_parallelism=1,
        pool_size=2,
        max_overflow=2,
    )
    superuser = create_engine(role_url("postgres", name))
    workspace = seed_workspace(superuser, settings)
    secret, _ = mint_key(superuser, workspace)
    outcomes: list[object] = []
    worker = Worker(settings, outcomes)
    with serve(create_app(settings), bound_socket()) as base_url:
        worker.start()
        try:
            yield Live(base_url, secret, workspace, superuser, settings, outcomes)
        finally:
            worker.stop.set()
            worker.join(30)
            superuser.dispose()
    if worker.error is not None:
        raise worker.error
