// `.sakyti.json` under several commands at once: real `sakyti` processes against the fake
// /api/v1, and the lock file they take turns with.

import assert from "node:assert/strict";
import { readdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { startFake } from "./helpers/fake-sakyti.mjs";
import { CLI, run, scratch } from "./helpers/run.mjs";

let fake;
before(async () => {
  fake = await startFake();
});
after(async () => fake.close());
beforeEach(() => {
  fake.requests.length = 0;
  fake.onAccepted = null;
});

const LOCK = ".sakyti.json.lock";
const sakyti = (cwd, args) => run(CLI, args, { cwd, env: { SAKYTI_API_KEY: fake.key, SAKYTI_BASE_URL: fake.url } });
const mapped = async (repo) => JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8"));
const leftovers = async (repo) => (await readdir(repo)).filter((name) => name.startsWith(".sakyti.json") && name !== ".sakyti.json");
const exists = (path) => stat(path).then(() => true, () => false);

test("eight init processes at once each keep their file", async () => {
  const project = fake.project();
  const names = Array.from({ length: 8 }, (_, i) => `file-${i}.txt`);
  const repo = await scratch({
    ...Object.fromEntries(names.map((name) => [name, `${name}\n`])),
    ".sakyti.json": `${JSON.stringify({ project_id: project.id, files: {} })}\n`,
  });
  const results = await Promise.all(names.map((name) => sakyti(repo, ["init", name])));
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(Object.keys((await mapped(repo)).files), names);
  assert.deepEqual(await leftovers(repo), []);
});

test("two first runs in one folder share one mapping file", async () => {
  const project = fake.project();
  const repo = await scratch({ "first.txt": "One.\n", "second.txt": "Two.\n" });
  const results = await Promise.all(["first.txt", "second.txt"].map((name) => sakyti(repo, ["init", "--project", project.id, name])));
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(Object.keys((await mapped(repo)).files), ["first.txt", "second.txt"]);
});

test("two init --create at once make one project; the other is told the folder is mapped", async () => {
  const repo = await scratch({ "first.txt": "One.\n", "second.txt": "Two.\n" });
  const projects = fake.projects.size;
  const results = await Promise.all(["first.txt", "second.txt"].map((name) => sakyti(repo, ["init", "--create", "Game", name])));
  assert.deepEqual(results.map((r) => r.status).sort(), [0, 2]);
  assert.match(results.find((r) => r.status === 2).stderr, /already maps project/);
  assert.equal(fake.projects.size, projects + 1);
});

test("a file added while a push waits for its check stays in the mapping", async () => {
  const project = fake.project();
  const repo = await scratch({
    "ui.txt": "Start.\n",
    "later.txt": "Later.\n",
    ".sakyti.json": `${JSON.stringify({ project_id: project.id, target_locales: ["fr"], files: {} })}\n`,
  });
  let added;
  fake.checkReads = 2;
  fake.onAccepted = () => {
    added = sakyti(repo, ["init", "later.txt"]);
  };
  // The order's answer waits until the other command has finished.
  const route = fake.route.bind(fake);
  fake.route = async (method, path, ...rest) => {
    if (method === "POST" && path.endsWith("/orders")) await added;
    return route(method, path, ...rest);
  };
  try {
    const pushed = await sakyti(repo, ["push", "ui.txt"]);
    assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
    assert.equal((await added).status, 0);
  } finally {
    fake.route = route;
    fake.checkReads = 1;
  }
  const { files } = await mapped(repo);
  assert.deepEqual(Object.keys(files), ["later.txt", "ui.txt"]);
  assert.ok(files["ui.txt"].latest_upload_id);
});

test("init waits for a lock in use and takes over one its holder abandoned", async () => {
  const project = fake.project();
  const repo = await scratch({ "ui.txt": "Start.\n", ".sakyti.json": `${JSON.stringify({ project_id: project.id, files: {} })}\n`, [LOCK]: "someone" });
  let done = false;
  const waiting = sakyti(repo, ["init", "ui.txt"]).finally(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(done, false);
  assert.deepEqual((await mapped(repo)).files, {});
  await unlink(join(repo, LOCK));
  assert.equal((await waiting).status, 0);
  assert.deepEqual(Object.keys((await mapped(repo)).files), ["ui.txt"]);

  await writeFile(join(repo, LOCK), "killed");
  const old = new Date(Date.now() - 60_000);
  await utimes(join(repo, LOCK), old, old);
  const results = await Promise.all([sakyti(repo, ["init", "--target", "fr"]), sakyti(repo, ["init"])]);
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await mapped(repo)).target_locales, ["fr"]);
  assert.deepEqual(await leftovers(repo), []);
});

test("a lock that stays in use refuses instead of writing, and a holder that lost it cannot save", async () => {
  const { ManifestLockError } = await import("../dist/errors.js");
  const { withManifestLock } = await import("../dist/manifest.js");
  const repo = await scratch({ [LOCK]: "someone" });
  let ran = false;
  await assert.rejects(withManifestLock(repo, async () => (ran = true), 100), ManifestLockError);
  assert.equal(ran, false);
  assert.equal(await readFile(join(repo, LOCK), "utf8"), "someone");

  await unlink(join(repo, LOCK));
  const body = { project_id: "0a000000-0000-4000-8000-000000000001", target_locales: [], out_pattern: null, files: {} };
  const suspended = withManifestLock(repo, async (locked) => {
    await writeFile(join(repo, LOCK), "taken over");
    await locked.save(body);
  });
  await assert.rejects(suspended, ManifestLockError);
  assert.equal(await exists(join(repo, ".sakyti.json")), false);
  assert.equal(await readFile(join(repo, LOCK), "utf8"), "taken over"); // the new holder's lock is left alone
});
