// Path containment and the pure planning functions the CLI, the MCP server and the Action share.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SakytiUsageError } from "../dist/errors.js";
import { globMatch } from "../dist/glob.js";
import { commitWrites, ensureDirInside, planWrite, protectedReason, relativeSegments, UnsafePathError, writeInside } from "../dist/paths.js";
import { checkPattern, planUpdates, pullDelivery, pulledName, renderPattern, serverFilename, startKey, uploadKey } from "../dist/workflow.js";

async function sandbox() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "sakyti-paths-")));
  const root = join(base, "root");
  const outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  return { root, outside };
}

test("a relative path is plain segments only", () => {
  assert.deepEqual(relativeSegments("locales/fr/ui.json"), ["locales", "fr", "ui.json"]);
  for (const bad of ["", "/etc/passwd", "a/../b", "..", "a\\b", "C:/x", "a//b", "a/./b", "a/b/", "x\0y"]) {
    assert.throws(() => relativeSegments(bad), UnsafePathError, bad);
  }
});

test("protected paths are named on the canonical path", () => {
  for (const path of [".git/config", "sub/.git/hooks/pre-commit", ".github/workflows/ci.yml", "package.json", "web/package-lock.json", "action.yml", ".env", "app/.env.production", ".sakyti.json"]) {
    assert.ok(protectedReason(path), path);
  }
  for (const path of ["locales/fr/ui.json", "github/x.json", "environment.json", "packages.json"]) {
    assert.equal(protectedReason(path), null, path);
  }
});

test("a write creates directories inside the root", async () => {
  const { root } = await sandbox();
  await writeInside(root, "a/b/c.txt", new TextEncoder().encode("hi"));
  assert.equal(await readFile(join(root, "a/b/c.txt"), "utf8"), "hi");
});

test("a symlinked ancestor leading outside the root is refused and nothing is written", async () => {
  const { root, outside } = await sandbox();
  await symlink(outside, join(root, "out"));
  await assert.rejects(writeInside(root, "out/x.txt", new Uint8Array([1])), (e) => e instanceof UnsafePathError && /outside/.test(e.reason));
  assert.deepEqual(await readdir(outside), []);
});

test("a destination that is a symlink is refused and its target is untouched", async () => {
  const { root, outside } = await sandbox();
  await writeFile(join(outside, "target.txt"), "keep");
  await symlink(join(outside, "target.txt"), join(root, "x.txt"));
  await assert.rejects(writeInside(root, "x.txt", new TextEncoder().encode("evil")), /symlink/);
  assert.equal(await readFile(join(outside, "target.txt"), "utf8"), "keep");
});

test("a symlinked ancestor inside the root is followed to its real directory", async () => {
  const { root } = await sandbox();
  await mkdir(join(root, "real"));
  await symlink(join(root, "real"), join(root, "link"));
  await writeInside(root, "link/x.txt", new TextEncoder().encode("ok"));
  assert.equal(await readFile(join(root, "real/x.txt"), "utf8"), "ok");
});

test("an output directory may not be protected or lead outside", async () => {
  const { root, outside } = await sandbox();
  await assert.rejects(ensureDirInside(root, ".github/workflows"), /\.github/);
  await symlink(outside, join(root, "away"));
  await assert.rejects(ensureDirInside(root, "away/sub"), /outside/);
  assert.equal(await ensureDirInside(root, "out/fr"), join(root, "out/fr"));
});

test("globs are segment-aware", () => {
  assert.ok(globMatch("locales/en/ui.json", "locales/en/*.json"));
  assert.ok(!globMatch("locales/en/deep/ui.json", "locales/en/*.json"));
  assert.ok(globMatch("locales/en/deep/ui.json", "locales/**/*.json"));
  assert.ok(globMatch("locales/ui.json", "locales/**/*.json"));
  assert.ok(!globMatch("other/locales/ui.json", "locales/**"));
});

test("output patterns render inside the root or are refused", () => {
  assert.equal(renderPattern("{source_dir}/locales/{locale}/{filename}", "ui.fr.json", { locale: "fr", sourceDir: "app", sourceName: "ui.json" }), "app/locales/fr/ui.fr.json");
  assert.equal(renderPattern("{source_dir}/locales/{locale}/{filename}", "ui.fr.json", { locale: "fr", sourceDir: "", sourceName: "ui.json" }), "locales/fr/ui.fr.json");
  assert.throws(() => renderPattern("{locale}/{filename}", "../../x", { locale: "fr", sourceDir: "", sourceName: "" }), UnsafePathError);
  for (const bad of ["../{filename}", "/abs/{filename}", "{locale}/x.json", "{nope}/{filename}"]) {
    assert.throws(() => checkPattern(bad), undefined, bad);
  }
});

test("keys are stable for the same request and differ for another", () => {
  const base = { projectId: "p", path: "app/ui.json", filename: "ui.json", sha256: "ab", supersedesUploadId: null, kind: "source_files", rightsAttested: false };
  assert.match(uploadKey(base), /^up_[0-9a-f]{40}$/);
  assert.equal(uploadKey(base), uploadKey({ ...base }));
  assert.notEqual(uploadKey(base), uploadKey({ ...base, path: "web/ui.json" }));
  const choice = { target_locales: ["fr", "de"], update: null };
  assert.match(startKey("u1", choice, "full"), /^st_[0-9a-f]{40}$/);
  assert.equal(startKey("u1", choice, "full"), startKey("u1", { target_locales: ["fr", "de"] }, "full"));
  // The first language pays the first-language rate: another order is another priced request.
  assert.notEqual(startKey("u1", choice, "full"), startKey("u1", { target_locales: ["de", "fr"] }, "full"));
  assert.notEqual(startKey("u1", choice, "full"), startKey("u1", choice, "sample"));
  assert.notEqual(startKey("u1", choice, "full"), startKey("u2", choice, "full"));
  assert.notEqual(
    startKey("u1", { target_locales: ["fr"], update: { mode: "complete", delivery_line_id: "l", base_run_id: "r1" } }, "update"),
    startKey("u1", { target_locales: ["fr"], update: { mode: "complete", delivery_line_id: "l", base_run_id: "r2" } }, "update"),
  );
  assert.equal(serverFilename("a\\b\0.json"), "a_b.json");
});

test("updates bind only the offer for exactly this upload; everything else is a reasoned skip", () => {
  const source = (languages, latest = "u2") => ({ lineage_upload_id: "L", latest_upload_id: latest, filename: "ui.json", versions: 2, current: {}, languages });
  const lang = (target_locale, state) => ({ target_locale, state, delivery_id: null, sample_delivery_id: null });
  const offer = (target_locale, upload_id = "u2", line = `line-${target_locale}`) => ({
    upload_id, filename: "ui.json", target_locale, delivery_line_id: line, series_line_id: line, base_run_id: `run-${target_locale}`,
  });
  const files = (languages, offers, latest) => ({ target_locales: [], sources: [source(languages, latest)], update_offers: offers, checking: [], refused: [], glossaries: [], references: [] });

  const plans = planUpdates(
    files(
      [
        lang("fr", "delivered"), lang("de", "in_progress"), lang("ja", "sample_delivered"), lang("es", "ended"),
        lang("it", "delivered"), lang("nl", "awaiting_payment"), lang("sv", "payment_pending"),
      ],
      [offer("fr"), offer("pt", "u2", "a"), offer("pt", "u2", "b")],
    ),
    "L", "u2", ["fr", "de", "ja", "es", "pt", "ko", "it", "nl", "sv"], true,
  );
  assert.deepEqual(plans.map((p) => [p.locale, p.action === "update" ? `update ${p.deliveryLineId} ${p.baseRunId}` : p.code]), [
    ["fr", "update line-fr run-fr"],
    ["de", "busy"],
    ["ja", "sample_only"],
    ["es", "ended"],
    ["pt", "ambiguous"],
    ["ko", "not_delivered"],
    ["it", "no_offer"],
    // Unpaid work on the language waits for the buyer, never reads as up to date.
    ["nl", "payment_pending"],
    ["sv", "payment_pending"],
  ]);
  // A newer version landed after ours: its offers are not ours to take.
  const stale = planUpdates(files([lang("fr", "delivered")], [offer("fr", "u3")], "u3"), "L", "u2", ["fr"], true);
  assert.deepEqual(stale.map((p) => p.code), ["stale"]);
  // Unchanged bytes: a delivered language without an offer is up to date.
  assert.deepEqual(planUpdates(files([lang("it", "delivered")], []), "L", "u2", ["it"], false).map((p) => p.code), ["up_to_date"]);
});

test("a pulled file drops the language the server added only where a folder names it", () => {
  const cases = [
    ["locales/{locale}/{filename}", "harbor_ui.ja.txt", "ja", "harbor_ui.txt", "harbor_ui.txt"],
    ["l10n-{locale}/{filename}", "Game.zh-Hans.po", "zh-Hans", "Game.po", "Game.po"],
    ["{locale}/{filename}", "README.fr", "fr", "README", "README"],
    ["{locale}/{filename}", "bundle.tar.fr.gz", "fr", "bundle.tar.gz", "bundle.tar.gz"],
    ["{locale}/{filename}", "sub/menu.fr.json", "fr", "pack.zip", "sub/menu.json"],
    // No folder names the language: the name must.
    ["out/{filename}", "ui.fr.json", "fr", "ui.json", "ui.fr.json"],
    ["out/{locale}-{filename}", "ui.fr.json", "fr", "ui.json", "ui.fr.json"],
    // The client's own name, which the server leaves as it is.
    ["{locale}/{filename}", "strings.ja.txt", "ja", "strings.ja.txt", "strings.ja.txt"],
    // Another language, or nothing before the language.
    ["{locale}/{filename}", "ui.en.json", "fr", "x.zip", "ui.en.json"],
    ["{locale}/{filename}", ".fr.json", "fr", "x.zip", ".fr.json"],
  ];
  for (const [pattern, name, locale, source, expected] of cases) {
    assert.equal(pulledName(pattern, name, locale, source), expected, `${pattern} ${name}`);
  }
});

test("pullDelivery derives {source_name} from detail.source_filename when options.values.sourceName is empty", async () => {
  const payload = new TextEncoder().encode("fr: Start.\n");
  const checksum = `sha256:${createHash("sha256").update(payload).digest("hex")}`;
  const fakeClient = (sourceFilename) => ({
    async getDelivery(id) {
      return {
        id,
        status: "delivered",
        expired: false,
        target_locale: "fr",
        version: 1,
        superseded_by_id: null,
        source_filename: sourceFilename,
        open_questions: 0,
        has_exceptions: false,
        quality: { words_total: 1, words_clean: 1 },
        files: [{ name: "ui.fr.json", checksum }],
      };
    },
    async deliveryFile() {
      return payload;
    },
    async deliveryReport() {
      return { strings_total: 1, strings_delivered: 1, checks: [] };
    },
  });

  // Plain filename populates {source_name} when options.values.sourceName is empty.
  const { root: root1 } = await sandbox();
  const r1 = await pullDelivery(fakeClient("ui.json"), "del-1", {
    root: root1,
    pattern: "{locale}/{source_name}/{filename}",
    values: { sourceDir: "", sourceName: "" },
    protect: true,
  });
  assert.deepEqual(r1.written, ["fr/ui.json/ui.json"]);
  assert.equal(await readFile(join(root1, "fr/ui.json/ui.json"), "utf8"), "fr: Start.\n");

  // POSIX and Windows path prefixes strip to the basename.
  for (const rawName of ["app/locales/ui.json", "app\\locales\\ui.json"]) {
    const { root } = await sandbox();
    const res = await pullDelivery(fakeClient(rawName), "del-2", {
      root,
      pattern: "{source_name}_{filename}",
      values: { sourceDir: "", sourceName: "" },
      protect: true,
    });
    assert.deepEqual(res.written, ["ui.json_ui.fr.json"]);
    assert.equal(await readFile(join(root, "ui.json_ui.fr.json"), "utf8"), "fr: Start.\n");
  }

  // Explicit options.values.sourceName takes precedence over detail.source_filename.
  const { root: root3 } = await sandbox();
  const r3 = await pullDelivery(fakeClient("server.json"), "del-3", {
    root: root3,
    pattern: "{source_name}_{filename}",
    values: { sourceDir: "", sourceName: "local.json" },
    protect: true,
  });
  assert.deepEqual(r3.written, ["local.json_ui.fr.json"]);

  // Null source_filename is allowed when {source_name} is unused, and refused with
  // SakytiUsageError before writing any files whenever {source_name} is requested.
  const { root: root4 } = await sandbox();
  const r4 = await pullDelivery(fakeClient(null), "del-4", {
    root: root4,
    pattern: "{locale}/{filename}",
    values: { sourceDir: "", sourceName: "" },
    protect: true,
  });
  assert.deepEqual(r4.written, ["fr/ui.json"]);

  for (const pattern of ["{source_name}_{filename}", "{locale}/{source_name}/{filename}"]) {
    const { root } = await sandbox();
    await assert.rejects(
      pullDelivery(fakeClient(null), "del-5", {
        root,
        pattern,
        values: { sourceDir: "", sourceName: "" },
        protect: true,
      }),
      SakytiUsageError,
    );
    assert.deepEqual(await readdir(root), []);
  }
});

test("pullDelivery stages all files before replacing so a concurrent UnsafePathError on file #2 never clobbers file #1", async () => {
  const { root, outside } = await sandbox();
  const dir = join(root, "fr");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "a.json"), "existing-a\n");
  await writeFile(join(dir, "b.json"), "existing-b\n");
  await writeFile(join(outside, "target.json"), "outside\n");

  const payloadA = new TextEncoder().encode("new-a\n");
  const payloadB = new TextEncoder().encode("new-b\n");
  const sha = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const claimed = new Set();

  const client = {
    async getDelivery(id) {
      return {
        id,
        status: "delivered",
        expired: false,
        target_locale: "fr",
        version: 2,
        superseded_by_id: null,
        source_filename: "bundle.zip",
        open_questions: 0,
        has_exceptions: false,
        quality: { words_total: 2, words_clean: 2 },
        files: [
          { name: "a.json", checksum: sha(payloadA) },
          { name: "b.json", checksum: sha(payloadB) },
        ],
      };
    },
    async deliveryFile(_id, name) {
      if (name === "b.json") {
        // Concurrent symlink swap on file #2 after planWrite already passed!
        const { unlink } = await import("node:fs/promises");
        await unlink(join(dir, "b.json"));
        await symlink(join(outside, "target.json"), join(dir, "b.json"));
        return payloadB;
      }
      return payloadA;
    },
    async deliveryReport() {
      return { strings_total: 2, strings_delivered: 2, checks: [] };
    },
  };

  await assert.rejects(
    pullDelivery(client, "del-race", {
      root,
      pattern: "{locale}/{filename}",
      values: { sourceDir: "", sourceName: "" },
      protect: true,
      claimed,
    }),
    UnsafePathError,
  );
  // File #1 must NOT be clobbered, no temp files left behind, claimed untouched.
  assert.equal(await readFile(join(dir, "a.json"), "utf8"), "existing-a\n");
  assert.equal(await readFile(join(outside, "target.json"), "utf8"), "outside\n");
  assert.deepEqual((await readdir(dir)).sort(), ["a.json", "b.json"]);
  assert.equal(claimed.size, 0);
});

test("commitWrites rolls back already-committed files when destination #2 becomes a symlink or directory mid-commit", async () => {
  for (const kind of ["symlink", "directory"]) {
    const { root, outside } = await sandbox();
    const dir = join(root, "fr");
    await mkdir(dir, { recursive: true });
    const fileA = join(dir, "a.json");
    const fileNew = join(dir, "new.json");
    const fileB = join(dir, "b.json");
    const outsideTarget = join(outside, "target.json");
    await writeFile(fileA, "existing-a\n");
    await writeFile(fileB, "existing-b\n");
    await writeFile(outsideTarget, "outside\n");

    const planA = await planWrite(root, relativeSegments("fr/a.json"));
    const planNew = await planWrite(root, relativeSegments("fr/new.json"));
    const planB = await planWrite(root, relativeSegments("fr/b.json"));

    let injected = false;
    await assert.rejects(
      commitWrites(
        root,
        [
          { plan: planA, bytes: new TextEncoder().encode("new-a\n") },
          { plan: planNew, bytes: new TextEncoder().encode("brand-new\n") },
          { plan: planB, bytes: new TextEncoder().encode("new-b\n") },
        ],
        true,
        {
          afterCommitItem: async (_destination, index) => {
            if (index === 1) {
              // Both fileA (overwritten) and fileNew (newly created) have already been renamed into place.
              assert.equal(await readFile(fileA, "utf8"), "new-a\n");
              assert.equal(await readFile(fileNew, "utf8"), "brand-new\n");
              await unlink(fileB);
              if (kind === "symlink") {
                await symlink(outsideTarget, fileB);
              } else {
                await mkdir(fileB);
              }
              injected = true;
            }
          },
        },
      ),
      UnsafePathError,
    );

    assert.equal(injected, true, `mid-commit ${kind} swap must have executed`);
    // File #1 must be rolled back to its original pre-pull bytes, newly created file removed,
    // outside target untouched, and zero temp or backup files left behind.
    assert.equal(await readFile(fileA, "utf8"), "existing-a\n", `fileA rolled back after ${kind} swap`);
    assert.equal(await readFile(outsideTarget, "utf8"), "outside\n", `outside target untouched after ${kind} swap`);
    assert.deepEqual((await readdir(dir)).sort(), ["a.json", "b.json"], `no new/temp/bak files left after ${kind} swap`);
  }
});

test("commitWrites rollback never follows a parent-directory symlink swap outside root and preserves backups", async () => {
  const { root, outside } = await sandbox();
  const dir = join(root, "fr");
  const movedDir = join(root, "fr-moved");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "a.json"), "existing-a\n");
  await writeFile(join(outside, "a.json"), "outside-a\n");
  await writeFile(join(outside, "new.json"), "outside-new\n");

  const planA = await planWrite(root, relativeSegments("fr/a.json"));
  const planNew = await planWrite(root, relativeSegments("fr/new.json"));
  const planB = await planWrite(root, relativeSegments("fr/b.json"));

  await assert.rejects(
    commitWrites(
      root,
      [
        { plan: planA, bytes: new TextEncoder().encode("new-a\n") },
        { plan: planNew, bytes: new TextEncoder().encode("brand-new\n") },
        { plan: planB, bytes: new TextEncoder().encode("new-b\n") },
      ],
      true,
      {
        afterCommitItem: async (_destination, index) => {
          if (index === 1) {
            const { rename: fsRename } = await import("node:fs/promises");
            await fsRename(dir, movedDir);
            await symlink(outside, dir);
          }
        },
      },
    ),
    UnsafePathError,
  );

  // Rollback MUST NOT unlink outside/new.json or overwrite outside/a.json!
  assert.equal(await readFile(join(outside, "new.json"), "utf8"), "outside-new\n");
  assert.equal(await readFile(join(outside, "a.json"), "utf8"), "outside-a\n");
  // And the backup of original a.json inside movedDir must be preserved (not deleted by finally).
  const movedEntries = await readdir(movedDir);
  const bak = movedEntries.find((name) => name.endsWith(".bak"));
  assert.ok(bak, `expected preserved backup in ${movedEntries.join(", ")}`);
  assert.equal(await readFile(join(movedDir, bak), "utf8"), "existing-a\n");
});
