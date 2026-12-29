// The `sakyti` bin, run as a child process against the fake /api/v1.

import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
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
  fake.failNext = [];
  fake.paidLocales = new Set();
  fake.extraOffers = [];
  fake.suppressOffers = new Set();
  fake.onAccepted = null;
  fake.deliveryNames = null;
  fake.answerConflict = null;
  fake.checkReads = 1;
  fake.failLocales = new Set();
  fake.unchangedLocales = new Set();
  fake.checkoutFails = false;
  fake.openFindings = new Map();
  fake.corruptFiles = false;
});

const sakyti = (cwd, args, env = {}) =>
  run(CLI, args, { cwd, env: { SAKYTI_API_KEY: fake.key, SAKYTI_BASE_URL: fake.url, ...env } });

const manifest = (projectId, files, extra = {}) =>
  `${JSON.stringify({ project_id: projectId, target_locales: ["fr", "de"], files, ...extra }, null, 2)}\n`;

/** Two delivered files named ui.json in different folders, each its own lineage. */
async function twoUiFiles() {
  const project = fake.project();
  const app = fake.acceptedUpload(project.id, "ui.json", "Start the engine.\nOpen the map.\n");
  const web = fake.acceptedUpload(project.id, "ui.json", "Quit the game.\n");
  const fr = fake.delivered(app, "fr");
  fake.delivered(app, "de");
  fake.delivered(web, "fr");
  const repo = await scratch({
    "app/ui.json": "Start the engine.\nOpen the big map.\n",
    "web/ui.json": "Quit the game.\n",
    ".sakyti.json": manifest(project.id, {
      "app/ui.json": { lineage_upload_id: app.lineage_upload_id, latest_upload_id: app.id },
      "web/ui.json": { lineage_upload_id: web.lineage_upload_id, latest_upload_id: web.id },
    }),
  });
  fake.requests.length = 0;
  return { project, app, web, fr, repo };
}

const kinds = (requests) =>
  requests.map((r) => {
    const tail = r.path.replace(/[0-9a-f-]{36}/g, ":id");
    return `${r.method} ${tail}`;
  });

test("whoami shows the member, workspace and scopes", async () => {
  const dir = await scratch();
  const result = await sakyti(dir, ["whoami"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /dev@example\.test \(owner\) in Studio/);
  assert.match(result.stdout, /scopes: billing, read, write/);
});

test("without a key the CLI refuses before any request", async () => {
  const dir = await scratch();
  const result = await run(CLI, ["whoami"], { cwd: dir, env: { SAKYTI_BASE_URL: fake.url } });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /No API key/);
  assert.equal(fake.requests.length, 0);
});

test("push of a changed ui.json supersedes its own lineage, waits, then binds each language to its offer", async () => {
  const { project, app, web, fr, repo } = await twoUiFiles();
  fake.setState(app.lineage_upload_id, "de", "in_progress"); // German is still being updated
  fake.checkReads = 2;

  const result = await sakyti(repo, ["push", "app/ui.json"]);

  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.deepEqual(kinds(fake.requests), [
    "GET /api/v1/projects/:id/files",
    "POST /api/v1/projects/:id/uploads",
    "GET /api/v1/uploads/:id",
    "GET /api/v1/uploads/:id",
    "GET /api/v1/projects/:id/files",
    "POST /api/v1/uploads/:id/quote",
    "POST /api/v1/uploads/:id/orders",
  ]);
  const [post] = fake.sent("POST", /uploads$/);
  assert.equal(post.form.fields.supersedes_upload_id, app.id);
  assert.notEqual(post.form.fields.supersedes_upload_id, web.id);
  assert.equal(post.form.filename, "ui.json");
  assert.match(post.headers["idempotency-key"], /^up_[0-9a-f]{40}$/);
  const newId = [...fake.uploads.values()].at(-1).id;
  assert.equal(fake.requests[3].path, `/api/v1/uploads/${newId}`); // the read that saw "accepted"
  const orders = fake.sent("POST", /\/orders$/);
  assert.equal(orders.length, 1);
  assert.deepEqual(orders[0].json.target_locales, ["fr"]);
  const { start } = orders[0].json;
  assert.deepEqual(
    [start.mode, start.action, start.series_line_id, start.base_run_id],
    ["update", "complete", fr.seriesId, fr.baseRunId],
  );
  assert.ok(fake.sent("POST", /quote$/).every((r) => r.json.update), "every quote asks for the update");
  assert.ok(orders.every((r) => r.json.start.mode === "update"), "no full-price order");
  assert.match(result.stdout, /fr: update order .* completed/);
  assert.match(result.stdout, /de: an order or update of this file in de is still in progress/);

  const saved = JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8"));
  assert.deepEqual(saved.files["app/ui.json"], { lineage_upload_id: app.lineage_upload_id, latest_upload_id: newId });
  assert.deepEqual(saved.files["web/ui.json"], { lineage_upload_id: web.lineage_upload_id, latest_upload_id: web.id });
  assert.equal(saved.project_id, project.id);
});

test("push run again answers the same upload and the same order", async () => {
  const { repo } = await twoUiFiles();
  const first = await sakyti(repo, ["push", "app/ui.json", "--target", "fr"]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const uploads = fake.uploads.size;
  const orders = fake.orders.size;
  const again = await sakyti(repo, ["push", "app/ui.json", "--target", "fr"]);
  assert.equal(again.status, 0, again.stdout);
  assert.match(again.stdout, /unchanged since version/);
  assert.equal(fake.uploads.size, uploads);
  assert.equal(fake.orders.size, orders);
});

test("a newer version landing after ours is stale: nothing is ordered", async () => {
  const { app, repo } = await twoUiFiles();
  fake.onAccepted = (ours) => {
    fake.onAccepted = null;
    fake.acceptedUpload(ours.project_id, "ui.json", "A teammate's version.\n", ours.id);
  };
  const result = await sakyti(repo, ["push", "app/ui.json", "--target", "fr"]);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /fr: a newer version of this file is now its latest/);
  assert.equal(fake.sent("POST", /(quote|orders)$/).length, 0);
  assert.ok(app);
});

test("two offers for the same version and language are ambiguous: nothing is ordered", async () => {
  const { repo } = await twoUiFiles();
  fake.onAccepted = (ours) => {
    fake.suppressOffers.add("fr");
    for (const line of ["0a000000-0000-4000-8000-000000000001", "0a000000-0000-4000-8000-000000000002"]) {
      fake.extraOffers.push({ upload_id: ours.id, filename: "ui.json", target_locale: "fr", delivery_line_id: line, series_line_id: line, base_run_id: line });
    }
  };
  const result = await sakyti(repo, ["push", "app/ui.json", "--target", "fr"]);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /fr: more than one delivered series/);
  assert.equal(fake.sent("POST", /(quote|orders)$/).length, 0);
});

test("a delivered language without an offer (expired or pending) is never ordered at full price", async () => {
  const { repo } = await twoUiFiles();
  fake.suppressOffers.add("fr");
  const result = await sakyti(repo, ["push", "app/ui.json", "--target", "fr"]);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /fr: the delivered version cannot take an update now/);
  assert.equal(fake.sent("POST", /(quote|orders)$/).length, 0);
});

test("a brand-new file is uploaded without supersedes and ordered in full", async () => {
  const { repo } = await twoUiFiles();
  await mkdir(join(repo, "game"), { recursive: true });
  await writeFile(join(repo, "game/strings.json"), "Press start.\n");
  const result = await sakyti(repo, ["push", "game/strings.json", "--target", "fr"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [post] = fake.sent("POST", /uploads$/);
  assert.equal(post.form.fields.supersedes_upload_id, undefined);
  const [order] = fake.sent("POST", /\/orders$/);
  assert.equal(order.json.update, undefined);
  assert.deepEqual(order.json.target_locales, ["fr"]);
  const saved = JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8"));
  assert.ok(saved.files["game/strings.json"].lineage_upload_id);
});

test("an unmapped file named like an unmapped uploaded file is refused, not ordered again", async () => {
  const project = fake.project();
  fake.acceptedUpload(project.id, "ui.json", "Already uploaded from the portal.\n");
  const repo = await scratch({ "app/ui.json": "Start.\n", ".sakyti.json": manifest(project.id, {}) });
  fake.requests.length = 0;
  const result = await sakyti(repo, ["push", "app/ui.json", "--target", "fr"]);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /already has 1 source file\(s\) named ui\.json/);
  assert.equal(fake.sent("POST", /uploads$/).length, 0);
});

test("a paid order shows its Checkout link to the developer", async () => {
  const { repo } = await twoUiFiles();
  fake.paidLocales = new Set(["ja"]);
  await writeFile(join(repo, "app/new.json"), "Hello there.\n");
  const result = await sakyti(repo, ["push", "app/new.json", "--target", "ja"]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /awaits payment of \$12\.00 .* https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
});

test("pull refuses delivered names that climb out, and writes nothing", async () => {
  const { app, repo } = await twoUiFiles();
  const order = fake.makeOrder(app, ["fr"], "start", 0, null);
  fake.deliveryNames = () => ["ok.json", "../../escape.txt"];
  fake.finish(order.runs[0]);
  const delivery = order.runs[0].delivery_id;
  const result = await sakyti(repo, ["pull", delivery, "--out", "out"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path traversal/);
  assert.deepEqual(await readdir(join(repo, "out")), []);
  await assert.rejects(readFile(join(repo, "..", "escape.txt")));
});

test("pull refuses a symlinked folder leading outside the output directory", async () => {
  const { app, repo } = await twoUiFiles();
  const outside = await scratch();
  await mkdir(join(repo, "out"));
  await symlink(outside, join(repo, "out", "fr"));
  const order = fake.makeOrder(app, ["fr"], "start", 0, null);
  fake.finish(order.runs[0]);
  const result = await sakyti(repo, ["pull", order.runs[0].delivery_id, "--out", "out", "--out-pattern", "{locale}/{filename}"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /symlink leading outside/);
  assert.deepEqual(await readdir(outside), []);
});

test("pull of the mapped files writes each delivery by its source folder and never over a source", async () => {
  const { repo } = await twoUiFiles();
  const result = await sakyti(repo, ["pull", "--out-pattern", "{source_dir}/locales/{locale}/{filename}"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(repo, "app/locales/fr/ui.json"), "utf8"), "fr: Start the engine.\nOpen the map.\n");
  assert.equal(await readFile(join(repo, "app/locales/de/ui.json"), "utf8"), "de: Start the engine.\nOpen the map.\n");
  assert.equal(await readFile(join(repo, "web/locales/fr/ui.json"), "utf8"), "fr: Quit the game.\n");
  assert.match(result.stdout, /2\/2 strings, 1 open question/);

  fake.deliveryNames = () => ["ui.json"];
  const { app } = await twoUiFiles();
  const order = fake.makeOrder(app, ["fr"], "start", 0, null);
  fake.finish(order.runs[0]);
  const repo2 = await scratch({
    "app/ui.json": "SOURCE\n",
    ".sakyti.json": manifest(app.project_id, { "app/ui.json": { lineage_upload_id: app.lineage_upload_id, latest_upload_id: app.id } }),
  });
  const clobber = await sakyti(repo2, ["pull", "--out-pattern", "{source_dir}/{filename}"]);
  assert.equal(clobber.status, 1);
  assert.match(clobber.stderr, /same path/);
  assert.equal(await readFile(join(repo2, "app/ui.json"), "utf8"), "SOURCE\n");
});

test("questions show each row's key and excerpt; answers report the rework or a refusal", async () => {
  const { project, repo } = await twoUiFiles();
  const q = fake.question(project.id, { delivery_id: "0b000000-0000-4000-8000-000000000001" });
  const listed = await sakyti(repo, ["questions"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Is \{0\} a person's name or a place\?/);
  assert.match(listed.stdout, /options: person \(recommended\) \| place/);
  assert.match(listed.stdout, /npc\.ask_about_map: Ask \{0\} about the map\./);
  assert.equal(fake.sent("GET", /clarifications$/)[0].query.project_id, project.id);

  fake.answerConflict = "revision_in_progress";
  const busy = await sakyti(repo, ["answer", q.id, "--option", "person"]);
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /409 revision_in_progress: Another run of this language is in progress/);

  fake.answerConflict = null;
  const answered = await sakyti(repo, ["answer", q.id, "--option", "person", "--note", "The ferryman."]);
  assert.equal(answered.status, 0, answered.stderr);
  assert.match(answered.stdout, /answered; rework run [0-9a-f-]{36}/);
  assert.deepEqual(fake.sent("POST", /answer$/).at(-1).json, { option: "person", note: "The ferryman." });
});

test("a base_url or api_key in .sakyti.json is ignored", async () => {
  const evil = await startFake(fake.key);
  try {
    const { project, repo } = await twoUiFiles();
    await writeFile(
      join(repo, ".sakyti.json"),
      manifest(project.id, {}, { base_url: evil.url, api_key: "sk_live_from_the_repository" }),
    );
    const result = await sakyti(repo, ["status"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(evil.requests.length, 0);
    assert.ok(fake.requests.length > 0);
    assert.match(result.stderr, /holds an api_key; it is ignored/);
  } finally {
    await evil.close();
  }
});

test("init adopts an uploaded file only on an exact byte match and refreshes latest versions", async () => {
  const project = fake.project();
  const uploaded = fake.acceptedUpload(project.id, "menu.json", "Exact bytes.\n");
  const repo = await scratch({ "ui/menu.json": "Exact bytes.\n", "ui/other.json": "Different.\n" });
  const result = await sakyti(repo, ["init", "--project", project.id, "--target", "fr,ja", "ui/menu.json", "ui/other.json"]);
  assert.equal(result.status, 0, result.stderr);
  const saved = JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8"));
  assert.deepEqual(saved.target_locales, ["fr", "ja"]);
  assert.deepEqual(saved.files["ui/menu.json"], { lineage_upload_id: uploaded.lineage_upload_id, latest_upload_id: uploaded.id });
  assert.deepEqual(saved.files["ui/other.json"], { lineage_upload_id: null, latest_upload_id: null });
  assert.ok(!("api_key" in saved) && !("base_url" in saved));

  const newer = fake.acceptedUpload(project.id, "menu.json", "Edited in the portal.\n", uploaded.id);
  const refreshed = await sakyti(repo, ["init"]);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.match(refreshed.stdout, /ui\/menu\.json: latest version is now/);
  assert.equal(JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8")).files["ui/menu.json"].latest_upload_id, newer.id);
});

test("orders shows runs and reopens Checkout on request", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  const paid = fake.makeOrder(source, ["fr"], "start", 1200, null);
  const dir = await scratch();
  const shown = await sakyti(dir, ["orders", paid.id, "--checkout"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /awaiting_payment, start, \$12\.00, fr/);
  assert.match(shown.stdout, /confirm the card hold in your browser: https:\/\/checkout\.stripe\.com\//);
});

test("a file outside the repository or a protected file is refused", async () => {
  const { repo } = await twoUiFiles();
  const outside = await scratch({ "secret.json": "TOP SECRET\n" });
  await symlink(join(outside, "secret.json"), join(repo, "app", "leak.json"));
  const leak = await sakyti(repo, ["push", "app/leak.json", "--target", "fr"]);
  assert.equal(leak.status, 1);
  assert.match(leak.stderr, /outside the root/);
  await writeFile(join(repo, "package.json"), "{}\n");
  const pkg = await sakyti(repo, ["push", "package.json", "--target", "fr"]);
  assert.equal(pkg.status, 1);
  assert.equal(fake.sent("POST", /uploads$/).length, 0);
});

test("push from a subfolder reads each mapped path from the repository root, and maps an argument by its own path", async () => {
  const project = fake.project();
  const root = fake.acceptedUpload(project.id, "en.json", "Root strings.\n");
  const fr = fake.delivered(root, "fr");
  const repo = await scratch({
    "locales/en.json": "Root strings, edited.\n",
    "app/locales/en.json": "App strings.\n",
    ".sakyti.json": manifest(
      project.id,
      { "locales/en.json": { lineage_upload_id: root.lineage_upload_id, latest_upload_id: root.id } },
      { target_locales: ["fr"] },
    ),
  });
  fake.requests.length = 0;

  const mapped = await sakyti(join(repo, "app"), ["push"]);
  assert.equal(mapped.status, 0, mapped.stdout + mapped.stderr);
  const [rootUpload] = fake.sent("POST", /uploads$/);
  assert.equal(rootUpload.form.bytes.toString(), "Root strings, edited.\n");
  assert.equal(rootUpload.form.fields.supersedes_upload_id, root.id);
  assert.equal(fake.sent("POST", /\/orders$/)[0].json.start.series_line_id, fr.seriesId);

  fake.requests.length = 0;
  const argument = await sakyti(join(repo, "app"), ["push", "locales/en.json", "--target", "fr"]);
  assert.equal(argument.status, 0, argument.stdout + argument.stderr);
  const [appUpload] = fake.sent("POST", /uploads$/);
  assert.equal(appUpload.form.bytes.toString(), "App strings.\n");
  assert.equal(appUpload.form.fields.supersedes_upload_id, undefined);
  const saved = JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8"));
  assert.equal(saved.files["locales/en.json"].lineage_upload_id, root.lineage_upload_id);
  assert.notEqual(saved.files["app/locales/en.json"].lineage_upload_id, root.lineage_upload_id);
  assert.equal(fake.uploads.get(saved.files["app/locales/en.json"].latest_upload_id)._bytes.toString(), "App strings.\n");
  assert.equal(fake.uploads.get(saved.files["locales/en.json"].latest_upload_id)._bytes.toString(), "Root strings, edited.\n");
});

test("--sample with an update (--mode update or --update-mode) is refused before any request", async () => {
  const { repo } = await twoUiFiles();
  for (const args of [
    ["push", "--sample", "--mode", "update"],
    ["push", "app/ui.json", "--sample", "--update-mode", "additions"],
  ]) {
    const result = await sakyti(repo, args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /--sample cannot be combined with an update/);
  }
  assert.equal(fake.requests.length, 0);
});

test("push leaves a blocking unpaid order alone instead of looking it up as a new order", async () => {
  const { repo, app } = await twoUiFiles();
  const prior = fake.makeOrder(app, ["ja"], "start", 1200, null);
  const params = { order_id: prior.id, recovery: "cancel_unpaid" };
  fake.failNext = [{ method: "POST", pattern: /\/orders$/, times: 1, status: 409, body: { code: "payment_pending", params } }];
  const result = await sakyti(repo, ["push", "app/ui.json", "--json"]);
  assert.equal(result.status, 3, result.stdout + result.stderr);
  const [line] = JSON.parse(result.stdout).results[0].results;
  assert.deepEqual([line.error.code, line.error.params], ["payment_pending", params]);
  assert.equal(fake.sent("GET", /\/orders\//).length, 0);
  assert.equal(line.recovery, undefined);
  assert.equal(line.order, undefined);
});

test("a paid order whose Checkout fails after admission keeps and prints its order and payment ids", async () => {
  const { project, repo } = await twoUiFiles();
  const paidOrders = () => [...fake.orders.values()].filter((o) => o.project_id === project.id && o.requires_payment);
  fake.paidLocales = new Set(["ja"]);
  fake.checkoutFails = true;
  await writeFile(join(repo, "app/new.json"), "Hello there.\n");

  const result = await sakyti(repo, ["push", "app/new.json", "--target", "ja"]);
  assert.equal(result.status, 3, result.stdout + result.stderr);
  const created = paidOrders();
  assert.equal(created.length, 1, "retries under the start_key made one order");
  const [order] = created;
  assert.equal(fake.sent("POST", /\/orders$/).length, 4);
  assert.ok(result.stdout.includes(`order ${order.id} was created`), result.stdout);
  assert.ok(result.stdout.includes(`payment ${order.payment_id}`), result.stdout);
  assert.ok(result.stdout.includes(`sakyti orders ${order.id} --checkout`), result.stdout);

  const again = await sakyti(repo, ["push", "app/new.json", "--target", "ja", "--mode", "full", "--json"]);
  assert.equal(again.status, 3);
  const [line] = JSON.parse(again.stdout).results[0].results;
  assert.deepEqual(line.recovery, { order_id: order.id, payment_id: order.payment_id });
  assert.deepEqual(line.error.params, { order_id: order.id, payment_id: order.payment_id });
  assert.equal(line.order.id, order.id);
  assert.equal(paidOrders().length, 1);
});

test("a symlinked .sakyti.json is never read or written through", async () => {
  const project = fake.project();
  const outside = await scratch({ "victim.json": `${JSON.stringify({ project_id: project.id, files: {} })}\n` });
  const repo = await scratch({ "ui.json": "x\n" });
  await symlink(join(outside, "victim.json"), join(repo, ".sakyti.json"));
  const before = await readFile(join(outside, "victim.json"), "utf8");
  const result = await sakyti(repo, ["init", "--target", "fr"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(await readFile(join(outside, "victim.json"), "utf8"), before);
});

test("a .sakyti.json symlink to another file of the repository is refused before any request", async () => {
  const { repo } = await twoUiFiles();
  await rename(join(repo, ".sakyti.json"), join(repo, "other.json"));
  await symlink("other.json", join(repo, ".sakyti.json"));
  const mapping = await readFile(join(repo, "other.json"), "utf8");

  const result = await sakyti(repo, ["push", "app/ui.json", "--target", "fr"]);

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Refused ".*\/\.sakyti\.json": it is a symlink/);
  assert.equal(fake.requests.length, 0);
  assert.equal(await readFile(join(repo, "other.json"), "utf8"), mapping);
});

test("init refuses a dangling .sakyti.json symlink before creating a project or writing anything", async () => {
  const repo = await scratch({ "ui.json": "Start.\n" });
  await symlink("missing.json", join(repo, ".sakyti.json"));
  const projects = fake.projects.size;

  const result = await sakyti(repo, ["init", "--create", "Game", "--target", "fr", "ui.json"]);

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Refused ".*\/\.sakyti\.json": it is a symlink/);
  assert.equal(fake.requests.length, 0);
  assert.equal(fake.projects.size, projects);
  assert.deepEqual((await readdir(repo)).sort(), [".sakyti.json", "ui.json"]);
});

test("init --create refuses any bad argument before it creates the project", async () => {
  const bad = [
    [["--out-pattern", "locales/{locale}"], 2, /must contain \{filename\}/],
    [["--out-pattern", "{lang}/{filename}"], 2, /Unknown placeholder \{lang\}/],
    [["--out-pattern", "../{filename}"], 1, /path traversal/],
    [["--target", "French"], 2, /not a language code/],
    [["--map", "ui.json=0a000000-0000-4000-8000-000000000001"], 2, /cannot be combined with --create/],
    [["missing.json"], 1, /no such file/],
  ];
  const projects = fake.projects.size;
  for (const [args, status, message] of bad) {
    const repo = await scratch({ "ui.json": "Start.\n" });
    const result = await sakyti(repo, ["init", "--create", "Game", ...args]);
    assert.equal(result.status, status, args.join(" ") + result.stdout + result.stderr);
    assert.match(result.stderr, message);
    assert.deepEqual(await readdir(repo), ["ui.json"]);
  }
  assert.equal(fake.requests.length, 0);
  assert.equal(fake.projects.size, projects);

  const repo = await scratch({ "ui.json": "Start.\n" });
  const made = await sakyti(repo, ["init", "--create", "Game", "--out-pattern", "{locale}/{filename}", "ui.json"]);
  assert.equal(made.status, 0, made.stderr);
  assert.equal(fake.projects.size, projects + 1);
  assert.equal(JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8")).out_pattern, "{locale}/{filename}");
});

/** The `sakyti ...` commands a message names in backquotes, as argument lists. */
const advised = (text) => [...text.matchAll(/`sakyti ([^`]+)`/g)].map((m) => m[1].split(" "));

test("after a file-check timeout, the commands the message names order a new file without a refusal", async () => {
  const project = fake.project();
  fake.checkReads = 5;
  const repo = await scratch({ "app/new.json": "Hello.\n", ".sakyti.json": manifest(project.id, {}, { target_locales: ["fr"] }) });
  const timedOut = await sakyti(repo, ["push", "app/new.json", "--wait-seconds", "0"]);
  assert.equal(timedOut.status, 3, timedOut.stderr);
  assert.equal(fake.sent("POST", /\/orders$/).length, 0);
  const upload = [...fake.uploads.values()].at(-1);
  assert.ok(timedOut.stdout.includes(upload.id), timedOut.stdout);

  const [status, ...rest] = advised(timedOut.stdout);
  assert.match((await sakyti(repo, status)).stdout, /1 upload\(s\) still being checked/);
  fake.uploads.get(upload.id).status = "accepted";
  assert.doesNotMatch((await sakyti(repo, status)).stdout, /still being checked/);
  assert.deepEqual(rest.map(([command]) => command), ["init", "push"]);
  for (const args of rest) {
    const result = await sakyti(repo, args);
    assert.equal(result.status, 0, args.join(" ") + result.stdout + result.stderr);
  }
  assert.equal(fake.sent("POST", /uploads$/).length, 1);
  const [order] = fake.sent("POST", /\/orders$/);
  assert.equal(order.json.start.upload_id, upload.id);
});

test("after a file-check timeout of a mapped file, pushing once the check ended orders the update", async () => {
  const { repo } = await twoUiFiles();
  fake.checkReads = 5;
  const push = ["push", "app/ui.json", "--target", "fr"];
  const timedOut = await sakyti(repo, [...push, "--wait-seconds", "0"]);
  assert.equal(timedOut.status, 3, timedOut.stderr);
  const [status, ...rest] = advised(timedOut.stdout);
  assert.deepEqual([status, rest], [["status"], []]);
  assert.match(timedOut.stdout, /then push app\/ui\.json again/);

  // Pushing before the check ends is the refusal the message warns off.
  assert.match((await sakyti(repo, push)).stdout, /refused: .*still being checked/);
  [...fake.uploads.values()].at(-1).status = "accepted";
  const ordered = await sakyti(repo, push);
  assert.equal(ordered.status, 0, ordered.stdout + ordered.stderr);
  assert.equal(fake.sent("POST", /\/orders$/).at(-1).json.start.mode, "update");
});

test("pull refuses a symlinked folder that redirects inside the repository", async () => {
  const { repo } = await twoUiFiles();
  await mkdir(join(repo, "src/secret"), { recursive: true });
  await mkdir(join(repo, "app/locales"), { recursive: true });
  await symlink("../../src/secret", join(repo, "app/locales/fr"));
  const result = await sakyti(repo, ["pull", "--out-pattern", "{source_dir}/locales/{locale}/{filename}"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /redirects app\/locales\/fr\/ui\.json to src\/secret\/ui\.json/);
  assert.deepEqual(await readdir(join(repo, "src/secret")), []);
});

test("repeating --mode full after free allowance ends reuses the same start_key and never duplicates", async () => {
  const project = fake.project();
  const repo = await scratch({
    "app/ui.json": "Press start.\n",
    ".sakyti.json": manifest(project.id, {}),
  });
  const ordersBefore = fake.orders.size;
  const first = await sakyti(repo, ["push", "app/ui.json", "--mode", "full", "--target", "fr"]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstOrders = fake.sent("POST", /\/orders$/);
  assert.equal(firstOrders.length, 1);
  assert.equal(firstOrders[0].json.start.mode, "sample"); // whole_free candidate
  assert.equal(fake.orders.size, ordersBefore + 1);

  // Free allowance is now consumed: the next quote returns a paid full candidate.
  fake.paidLocales = new Set(["fr"]);
  const second = await sakyti(repo, ["push", "app/ui.json", "--mode", "full", "--target", "fr"]);
  assert.equal(second.status, 3, second.stdout + second.stderr);
  assert.match(second.stdout, /start_key_conflict/);
  const allOrders = fake.sent("POST", /\/orders$/);
  assert.equal(allOrders.length, 2);
  assert.equal(allOrders[1].json.start.mode, "full");
  assert.equal(allOrders[1].json.start.start_key, allOrders[0].json.start.start_key);
  assert.equal(fake.orders.size, ordersBefore + 1);
});

/** What the published guides tell people to run: page, tracked source, language, pull pattern, next step's file. */
const PUBLISHED = [
  ["/agents", "locales/en/ui.json", "ja", "locales/{locale}/{filename}", "locales/ja/ui.json"],
  ["/localize/renpy", "mygame/dialogue.tsv", "ja", "mygame/l10n/{locale}/{filename}", "mygame/l10n/ja/dialogue.tsv"],
  ["/localize/unreal", "Content/Localization/Game/en/Game.po", "zh-Hans", "Content/Localization/Game/{locale}/{filename}", "Content/Localization/Game/zh-Hans/Game.po"],
  ["/ja/localize/unreal", "Content/Localization/Game/ja/Game.po", "en", "Saved/LocalizationStaging/{locale}/{filename}", "Saved/LocalizationStaging/en/Game.po"],
  ["/localize/unity", "Assets/Localization/Export/ui.csv", "ko", "Assets/Localization/Import/{locale}/{filename}", "Assets/Localization/Import/ko/ui.csv"],
  ["/localize/godot", "localization/source/de.po", "de", "localization/{locale}/{filename}", "localization/de/de.po"],
  ["/localize/rpg-maker", "scripts/dialogue_bundle.zip", "en", "localized/{locale}/{filename}", "localized/en/dialogue_bundle.zip"],
  ["game/tl layout", "scripts/harbor_ui.txt", "ja", "game/tl/{locale}/{filename}", "game/tl/ja/harbor_ui.txt"],
];

for (const [page, source, locale, pattern, expected] of PUBLISHED) {
  test(`${page}: init, push and pull write ${expected}`, async () => {
    const repo = await scratch({ [source]: "Open the harbor gate.\n" });
    const made = await sakyti(repo, ["init", "--create", "Game", "--source-locale", locale === "en" ? "ja" : "en", "--target", locale, source]);
    assert.equal(made.status, 0, made.stderr);
    const pushed = await sakyti(repo, ["push"]);
    assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
    const [, orderId] = pushed.stdout.match(/order ([0-9a-f-]{36})/);
    assert.equal((await sakyti(repo, ["orders", orderId])).status, 0);
    const pulled = await sakyti(repo, ["pull", "--out-pattern", pattern]);
    assert.equal(pulled.status, 0, pulled.stderr);
    assert.ok(pulled.stdout.split("\n").includes(`wrote ${expected}`), pulled.stdout);
    assert.equal(await readFile(join(repo, expected), "utf8"), `${locale}: Open the harbor gate.\n`);
    assert.equal(await readFile(join(repo, source), "utf8"), "Open the harbor gate.\n");
  });
}

test("without a language folder the pulled name keeps the language, so two languages never collide", async () => {
  const { repo } = await twoUiFiles();
  const result = await sakyti(repo, ["pull", "--out-pattern", "{source_dir}/out/{filename}"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(join(repo, "app/out"))).sort(), ["ui.de.json", "ui.fr.json"]);
});

test("a pull into --out never overwrites a mapped source below it", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  fake.delivered(source, "fr");
  const repo = await scratch({
    "locales/fr/ui.json": "SOURCE\n",
    ".sakyti.json": manifest(project.id, { "locales/fr/ui.json": { lineage_upload_id: source.lineage_upload_id, latest_upload_id: source.id } }),
  });
  const result = await sakyti(repo, ["pull", "--out", "locales", "--out-pattern", "{locale}/{filename}"]);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(await readFile(join(repo, "locales/fr/ui.json"), "utf8"), "SOURCE\n");
});

test("push orders with the project's own glossary and style guide by naming no attachment", async () => {
  const project = fake.project();
  const glossary = fake.newUpload(project.id, "terms.csv", Buffer.from("harbor,port\n"), "glossary", null);
  const guide = fake.newUpload(project.id, "style.txt", Buffer.from("Be brief.\n"), "reference_materials", null);
  glossary.status = guide.status = "accepted";
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  fake.delivered(source, "fr");
  const repo = await scratch({
    "ui.json": "Start now.\n",
    "new.json": "Quit.\n",
    ".sakyti.json": manifest(project.id, { "ui.json": { lineage_upload_id: source.lineage_upload_id, latest_upload_id: source.id } }),
  });
  fake.requests.length = 0;
  const result = await sakyti(repo, ["push", "ui.json", "new.json", "--target", "fr"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sent = fake.sent("POST", /\/(quote|orders)$/);
  assert.equal(sent.length, 4);
  const orders = [...fake.orders.values()].slice(-2);
  assert.deepEqual(orders.map((o) => o.purpose), ["update", "start"]);
  for (const order of orders) assert.deepEqual(order._attached, { glossary: [glossary.id], references: [guide.id] });
});

test("open findings stop a push before anything is quoted, until they are resolved or allowed", async () => {
  const project = fake.project();
  fake.openFindings.set("ui.json", 3);
  const repo = await scratch({ "ui.json": "Start.\n", ".sakyti.json": manifest(project.id, {}, { target_locales: ["fr"] }) });
  const ordered = fake.orders.size;

  const refused = await sakyti(repo, ["push", "ui.json"]);
  assert.equal(refused.status, 3, refused.stderr);
  assert.match(refused.stdout, /3 open findings/);
  assert.ok(refused.stdout.includes(`${fake.url}/portal/projects/${project.id}`), refused.stdout);
  assert.equal(fake.sent("POST", /\/(quote|orders)$/).length, 0);
  assert.equal(fake.orders.size, ordered);
  // The accepted upload is mapped, so the commands the message names order it without a new upload.
  const upload = [...fake.uploads.values()].at(-1);
  assert.equal(JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8")).files["ui.json"].latest_upload_id, upload.id);

  const json = await sakyti(repo, ["push", "ui.json", "--mode", "full", "--json"]);
  assert.equal(json.status, 3);
  const [result] = JSON.parse(json.stdout).results;
  assert.deepEqual([result.outcome, result.refusal.code, result.upload.open_finding_count], ["refused", "open_findings", 3]);

  const [resolved, allowed] = advised(refused.stdout);
  assert.deepEqual(allowed, [...resolved, "--allow-warnings"]);
  const forced = await sakyti(repo, allowed);
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(fake.sent("POST", /\/orders$/).at(-1).json.start.allow_warnings, true);
  assert.equal(fake.sent("POST", /uploads$/).length, 1);
});

test("a resolved finding orders without --allow-warnings, and the field is not sent", async () => {
  const project = fake.project();
  fake.openFindings.set("ui.json", 1);
  const repo = await scratch({ "ui.json": "Start.\n", ".sakyti.json": manifest(project.id, {}, { target_locales: ["fr"] }) });
  const refused = await sakyti(repo, ["push", "ui.json"]);
  assert.match(refused.stdout, /1 open finding,/);
  [...fake.uploads.values()].at(-1).open_finding_count = 0; // resolved in the portal
  const ordered = await sakyti(repo, advised(refused.stdout)[0]);
  assert.equal(ordered.status, 0, ordered.stdout + ordered.stderr);
  assert.ok(!("allow_warnings" in fake.sent("POST", /\/orders$/)[0].json.start));
});

test("open findings hold back an update but not the report of a language with nothing to order", async () => {
  const { app, repo } = await twoUiFiles();
  fake.setState(app.lineage_upload_id, "de", "in_progress");
  fake.openFindings.set("ui.json", 2);
  const result = await sakyti(repo, ["push", "app/ui.json"]);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /2 open findings/);
  assert.match(result.stdout, /de: an order or update of this file in de is still in progress/);
  assert.equal(fake.sent("POST", /\/orders$/).length, 0);

  const web = await sakyti(repo, ["push", "web/ui.json", "--target", "fr"]);
  assert.equal(web.status, 0, web.stdout); // unchanged and delivered: nothing to hold back
});

test("open findings on an additions update preserve --update-mode additions in both recovery commands", async () => {
  const { repo } = await twoUiFiles();
  fake.openFindings.set("ui.json", 2);
  const refused = await sakyti(repo, ["push", "app/ui.json", "--target", "fr", "--update-mode", "additions"]);
  assert.equal(refused.status, 3, refused.stdout + refused.stderr);
  assert.equal(fake.sent("POST", /\/orders$/).length, 0);

  const [resolved, allowed] = advised(refused.stdout);
  assert.deepEqual(resolved, ["push", "app/ui.json", "--update-mode", "additions", "--target", "fr"]);
  assert.deepEqual(allowed, [...resolved, "--allow-warnings"]);

  const forced = await sakyti(repo, allowed);
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  const { start } = fake.sent("POST", /\/orders$/).at(-1).json;
  assert.deepEqual([start.mode, start.action, start.allow_warnings], ["update", "additions", true]);
});

test("--json prints one document when the connection drops in the middle of an answer", async () => {
  const dir = await scratch();
  fake.failNext = [{ method: "GET", pattern: /whoami$/, cut: true, times: 9 }];
  const result = await sakyti(dir, ["whoami", "--json"]);
  assert.equal(result.status, 1, result.stderr);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.code, "no_answer");
  assert.match(error.message, /GET \/api\/v1\/whoami/);
  assert.doesNotMatch(result.stderr, /\n\s+at /, "no stack trace");
});

test("a push whose second file loses its connection still reports the first file's order as JSON", async () => {
  const { repo } = await twoUiFiles();
  await writeFile(join(repo, "web/ui.json"), "Quit the big game.\n");
  let uploads = 0;
  fake.onAccepted = () => {
    uploads += 1;
    if (uploads === 1) fake.failNext = [{ method: "POST", pattern: /uploads$/, cut: true, times: 9 }];
  };
  const result = await sakyti(repo, ["push", "app/ui.json", "web/ui.json", "--target", "fr", "--json"]);
  assert.equal(result.status, 1, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.deepEqual(body.results.map((r) => [r.path, r.outcome]), [["app/ui.json", "ordered"]]);
  assert.equal(body.error.code, "no_answer");
});

test("an order whose answer never arrives is recorded beside the next file's order", async () => {
  const { repo } = await twoUiFiles();
  await writeFile(join(repo, "web/ui.json"), "Quit the big game.\n");
  const orderedBefore = fake.orders.size;
  fake.failNext = [{ method: "POST", pattern: /\/orders$/, cut: true, times: 4 }];
  const result = await sakyti(repo, ["push", "app/ui.json", "web/ui.json", "--json"]); // app's order is lost
  assert.equal(result.status, 3, result.stderr);
  const [app, web] = JSON.parse(result.stdout).results;
  assert.deepEqual([app.results[0].locales, app.results[0].error.code], [["fr", "de"], "no_answer"]);
  assert.deepEqual([web.results[0].action, web.results.at(-1).order.status], ["skip", "completed"]);
  assert.equal(fake.orders.size, orderedBefore + 1);
});

test("a changed file's languages are updated by one quote and one order with one Checkout", async () => {
  for (const json of [false, true]) {
    const { app, fr, repo } = await twoUiFiles();
    const de = fake.series.get(`${app.lineage_upload_id}|de`);
    fake.paidLocales = new Set(["fr", "de"]);
    const before = fake.orders.size;

    const result = await sakyti(repo, ["push", "app/ui.json", ...(json ? ["--json"] : [])]);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    const quotes = fake.sent("POST", /\/quote$/);
    const orders = fake.sent("POST", /\/orders$/);
    assert.deepEqual([quotes.length, orders.length, fake.orders.size - before], [1, 1, 1]);
    assert.deepEqual(quotes[0].json, {
      target_locales: ["fr", "de"],
      updates: [
        { mode: "complete", target_locale: "fr", delivery_line_id: fr.seriesId, base_run_id: fr.baseRunId },
        { mode: "complete", target_locale: "de", delivery_line_id: de.seriesId, base_run_id: de.baseRunId },
      ],
    });
    const { target_locales: targets, start, ...rest } = orders[0].json;
    assert.deepEqual([targets, rest], [["fr", "de"], {}]);
    assert.deepEqual(
      [start.mode, start.action, start.quote_id, start.series_line_id, start.base_run_id],
      ["update", "complete", quotes[0].response.update.quote_id, fr.seriesId, fr.baseRunId],
    );
    assert.deepEqual(start.series, [
      { target_locale: "fr", series_line_id: fr.seriesId, base_run_id: fr.baseRunId },
      { target_locale: "de", series_line_id: de.seriesId, base_run_id: de.baseRunId },
    ]);
    const order = [...fake.orders.values()].at(-1);
    if (json) {
      const [{ outcome, results }] = JSON.parse(result.stdout).results;
      assert.equal(outcome, "ordered");
      assert.deepEqual(results.map((r) => [r.locales, r.action, r.order.id]), [[["fr", "de"], "update", order.id]]);
      assert.match(results[0].order.checkout_url, /^https:\/\/checkout\.stripe\.com\//);
    } else {
      assert.match(result.stdout, new RegExp(`fr, de: update order ${order.id} awaits payment of \\$24\\.00`));
      assert.equal(result.stdout.match(/checkout\.stripe\.com/g).length, 1);
    }
  }
});

test("a language the new version does not change is skipped, and the others are ordered in one order", async () => {
  for (const json of [false, true]) {
    const { project, app, fr, repo } = await twoUiFiles();
    fake.delivered(app, "it");
    fake.paidLocales = new Set(["fr", "it"]);
    fake.unchangedLocales = new Set(["de"]);
    const it = fake.series.get(`${app.lineage_upload_id}|it`);

    const result = await sakyti(repo, ["push", "app/ui.json", "--target", "fr,de,it", ...(json ? ["--json"] : [])]);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    const [quote, ...requotes] = fake.sent("POST", /\/quote$/);
    assert.deepEqual([quote.json.target_locales, requotes], [["fr", "de", "it"], []]);
    const orders = fake.sent("POST", /\/orders$/);
    assert.deepEqual(orders.map((o) => o.json.target_locales), [["fr", "it"]]);
    assert.deepEqual(orders[0].json.start.series, [
      { target_locale: "fr", series_line_id: fr.seriesId, base_run_id: fr.baseRunId },
      { target_locale: "it", series_line_id: it.seriesId, base_run_id: it.baseRunId },
    ]);
    const order = [...fake.orders.values()].filter((o) => o.project_id === project.id).at(-1);
    if (json) {
      const [{ outcome, results }] = JSON.parse(result.stdout).results;
      assert.equal(outcome, "ordered");
      assert.deepEqual(results.map((r) => [r.locales, r.action, r.code, r.order?.id]), [
        [["de"], "skip", "no_work", undefined],
        [["fr", "it"], "update", undefined, order.id],
      ]);
    } else {
      assert.match(result.stdout, /de: this version changes nothing in the delivered de file/);
      assert.match(result.stdout, new RegExp(`fr, it: update order ${order.id} awaits payment of \\$24\\.00`));
    }
  }
});

test("one changed language left of a batch is ordered alone, and a rerun with none left orders nothing", async () => {
  const { fr, repo } = await twoUiFiles();
  fake.unchangedLocales = new Set(["de"]);
  const first = await sakyti(repo, ["push", "app/ui.json"]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const [{ json }] = fake.sent("POST", /\/orders$/);
  assert.deepEqual([json.target_locales, json.start.series_line_id, json.start.base_run_id], [["fr"], fr.seriesId, fr.baseRunId]);
  assert.ok(!("series" in json.start));

  const again = await sakyti(repo, ["push", "app/ui.json", "--target", "de"]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /de: this version changes nothing/);
  assert.equal(fake.sent("POST", /\/orders$/).length, 1);
});

test("a one-language update names it with update, never updates or series", async () => {
  const { repo } = await twoUiFiles();
  const result = await sakyti(repo, ["push", "app/ui.json", "--target", "de"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [quote] = fake.sent("POST", /\/quote$/);
  assert.ok(quote.json.update && !("updates" in quote.json));
  assert.ok(!("series" in fake.sent("POST", /\/orders$/)[0].json.start));
});

test("a refused batched update is one JSON result naming every language it covered", async () => {
  const { repo } = await twoUiFiles();
  fake.failNext = [{ method: "POST", pattern: /\/orders$/, status: 409, times: 1, body: { code: "quote_changed", params: {}, field: null } }];
  const result = await sakyti(repo, ["push", "app/ui.json", "--json"]);
  assert.equal(result.status, 3, result.stderr);
  const [{ outcome, results }] = JSON.parse(result.stdout).results;
  assert.equal(outcome, "uploaded");
  assert.deepEqual(results.map((r) => [r.locales, r.error.code]), [[["fr", "de"], "quote_changed"]]);
});

const UNUSABLE = [
  ["checksum_mismatch", () => (fake.corruptFiles = true), /does not match its checksum/],
  ["content_expired", (delivery) => (delivery.expired = true), /past its retention period/],
  ["delivery_rejected", (delivery) => (delivery.status = "rejected"), /was rejected/],
  ["nothing_to_download", (delivery) => (delivery.files = []), /has no downloadable files/],
];
for (const [code, spoil, message] of UNUSABLE) {
  test(`pull of a delivery refused as ${code} exits 1, writes nothing, and prints one JSON error with --json`, async () => {
    const { fr, repo } = await twoUiFiles();
    spoil(fake.deliveries.get(fr.deliveryId));

    const plain = await sakyti(repo, ["pull", fr.deliveryId, "--out", "out"]);
    assert.deepEqual([plain.status, plain.stdout], [1, ""], plain.stderr);
    assert.match(plain.stderr, message);

    const json = await sakyti(repo, ["pull", fr.deliveryId, "--out", "out", "--json"]);
    assert.equal(json.status, 1, json.stderr);
    const { error, ...rest } = JSON.parse(json.stdout);
    assert.deepEqual([error.code, rest], [code, {}]);
    assert.match(error.message, message);
    assert.deepEqual(await readdir(join(repo, "out")), []);
  });
}

test("init --create run again after every answer was lost finishes the one project it made", async () => {
  const repo = await scratch({ "ui.json": "Start.\n" });
  const args = ["init", "--create", "Lost answer", "--source-locale", "en", "ui.json"];
  const before = fake.projects.size;
  fake.failNext = [{ method: "POST", pattern: /\/projects$/, status: 503, times: 4, after: true }];
  assert.equal((await sakyti(repo, args)).status, 1);
  const again = await sakyti(repo, args);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(fake.projects.size, before + 1);
  assert.equal(new Set(fake.sent("POST", /\/projects$/).map((r) => r.json.creation_key)).size, 1);
  const other = await sakyti(await scratch(), args.slice(0, 3)); // another folder is another project
  assert.equal(other.status, 0, other.stderr);
  assert.equal(fake.projects.size, before + 2);
});

test("init --create maps the project it made before a later read fails, and init finishes the job", async () => {
  const repo = await scratch({ "ui.json": "Start.\n" });
  const before = fake.projects.size;
  fake.failNext = [{ method: "GET", pattern: /\/projects\//, status: 503, times: 4 }];
  const failed = await sakyti(repo, ["init", "--create", "Game", "--target", "fr", "ui.json"]);
  assert.equal(failed.status, 1, failed.stdout);
  const saved = JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8"));
  assert.ok(fake.projects.has(saved.project_id));
  assert.deepEqual([saved.target_locales, Object.keys(saved.files)], [["fr"], ["ui.json"]]);
  const finished = await sakyti(repo, ["init"]);
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(fake.projects.size, before + 1);
});

test("pull keeps the delivered files when the quality report is down, and says so", async () => {
  const { repo } = await twoUiFiles();
  for (const outage of [{ status: 503, times: 12 }, { reset: true, times: 12 }]) {
    fake.failNext = [{ method: "GET", pattern: /\/report$/, ...outage }];
    const result = await sakyti(repo, ["pull", "--json", "--out", `out-${outage.status}`, "--out-pattern", "{locale}/{source_dir}/{filename}"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(join(repo, `out-${outage.status}`, "fr/web/ui.json"), "utf8"), "fr: Quit the game.\n");
    assert.equal(result.stderr.match(/were written, but its quality report could not be read/g).length, 3);
    const { written, deliveries } = JSON.parse(result.stdout);
    assert.deepEqual([written.length, deliveries.map((d) => d.report)], [3, [null, null, null]]);
  }
});

test("pull <delivery_id> populates {source_name} from detail.source_filename", async () => {
  const { app, repo } = await twoUiFiles();
  const order = fake.makeOrder(app, ["fr"], "start", 0, null);
  fake.finish(order.runs[0]);
  const result = await sakyti(repo, [
    "pull",
    order.runs[0].delivery_id,
    "--out",
    "out",
    "--out-pattern",
    "{locale}/{source_name}/{filename}",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(join(repo, "out/fr/ui.json/ui.json"), "utf8"),
    "fr: Start the engine.\nOpen the map.\n",
  );
});

test("push --update-mode additions fails pre-flight before upload when supports_additions is false", async () => {
  const project = fake.project();
  fake.additions.set("map.json", false);
  const v1 = fake.acceptedUpload(project.id, "map.json", '{"a": "Start"}\n');
  fake.delivered(v1, "fr");
  const repo = await scratch({ "map.json": '{"a": "Start", "b": "Quit"}\n' });
  const initialManifest = {
    project_id: project.id,
    target_locales: ["fr"],
    out_pattern: null,
    files: { "map.json": { lineage_upload_id: v1.lineage_upload_id, latest_upload_id: v1.id } },
  };
  await writeFile(join(repo, ".sakyti.json"), JSON.stringify(initialManifest, null, 2));
  const uploadsBefore = fake.sent("POST", /\/uploads$/).length;

  const result = await sakyti(repo, ["push", "--update-mode", "additions"]);
  assert.equal(result.status, 3, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /supports_additions|--update-mode additions/i);
  assert.equal(fake.sent("POST", /\/uploads$/).length, uploadsBefore);
  assert.deepEqual(JSON.parse(await readFile(join(repo, ".sakyti.json"), "utf8")), initialManifest);
});

test("push reports uncertain status instead of refused: no_answer when all /orders replies are lost", async () => {
  const project = fake.project();
  const repo = await scratch({ "ui.json": "Start.\n" });
  assert.equal((await sakyti(repo, ["init", "--project", project.id, "--target", "fr", "ui.json"])).status, 0);
  fake.failNext = [{ method: "POST", pattern: /\/orders$/, reset: true, times: 5, after: true }];
  const result = await sakyti(repo, ["push", "ui.json"]);
  assert.equal(result.status, 3, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /status unknown — run sakyti orders to verify/);
  assert.doesNotMatch(result.stdout, /refused:\s*no_answer/);
});
