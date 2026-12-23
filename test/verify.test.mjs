// Run the installed command against a report-only HTTP endpoint.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";

import { startFake } from "./helpers/fake-sakyti.mjs";
import { CLI, run, scratch } from "./helpers/run.mjs";

let fake, cwd;
const id = "a7c095a1-db9d-45d6-9ffe-d4122a9af6a8";
const args = ["verify", "ui.json", "ja.json", "--target-locale", "ja"];
const verify = (options, env = {}) => run(CLI, options, {
  cwd, env: { SAKYTI_API_KEY: fake.key, SAKYTI_BASE_URL: fake.url, ...env },
});
const report = {
  schema: "verify_report.v1", audit_id: id, status: "complete", flagged_entries: 1,
  coverage: { entries_total: 1, agent_entries_read: 0, agent_stop: "mechanical_only" },
  counts: { certain: { target_missing: 1 }, judged: {} },
  top: [{ rank: 1, kind: "target_missing", key: "title", target: "" }],
  fix_offer: { strings: 1, unit: "source_word", source_quantity: 1, free_quantity: 0, price_minor: 50, currency: "usd" },
};

before(async () => { fake = await startFake(); });
after(async () => fake.close());
beforeEach(async () => {
  cwd = await scratch({ "ui.json": '{"title":"Hi"}', "ja.json": "{}" });
  fake.requests.length = 0;
  fake.route = async () => [200, report];
});

test("CI runs the mechanical gate only, requests no delivery and writes no files", async () => {
  const result = await verify(args, { CI: "true" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /target_missing.*\n/);
  assert.match(result.stdout, /Estimated fix for 1 string/);
  assert.equal(fake.requests.length, 1);
  const [post] = fake.requests;
  assert.equal(post.path, "/api/v1/verify");
  assert.equal(post.method, "POST");
  assert.ok(post.headers["idempotency-key"]);
  assert.equal(post.form.fields.agent, "false");
  assert.equal(post.form.fields.source_locale, "en");
  assert.equal(post.form.fields.target_locale, "ja");
  assert.equal(await post.form.fields.source.text(), '{"title":"Hi"}');
  assert.equal(await post.form.fields.target.text(), "{}");
  assert.deepEqual((await readdir(cwd)).sort(), ["ja.json", "ui.json"]);
  assert.equal((await verify([...args, "--mechanical-only", "--fail-on", "none"])).status, 0);
});

test("agent waits for the stored report, prints JSON and gates judged defects only on any", async () => {
  const judged = { ...report, counts: { certain: {}, judged: { term_drift: 1 } },
    coverage: { entries_total: 2, agent_entries_read: 2, agent_stop: null },
    top: [{ rank: 1, kind: "term_drift", key: "title", target: "a" }] };
  fake.route = async (method) => [200, method === "POST" ? { ...report, status: "queued" } : judged];
  const result = await verify([...args, "--json", "--fail-on", "any"]);
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), judged);
  assert.equal(fake.requests[0].form.fields.agent, "true");
  assert.deepEqual(fake.requests.map(r => r.path), ["/api/v1/verify", "/api/v1/verify/" + id]);
  fake.route = async () => [200, judged];
  assert.equal((await verify([...args, "--agent"], { CI: "true" })).status, 0);
});

test("any 429 of the agent review prints mechanical results and exits 3; other refusals do not", async () => {
  for (const code of ["verify_daily_ceiling", "a_quota_code_this_version_does_not_know"]) {
    fake.requests.length = 0;
    fake.route = async (_, path, query, { form }) => form.fields.agent === "true"
      ? [429, { code, params: {} }] : [200, report];
    const result = await verify([...args, "--json"]);
    assert.equal(result.status, 3, result.stderr);
    assert.ok(result.stderr.includes(code), result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), report);
    assert.deepEqual(fake.requests.map(r => r.form.fields.agent), ["true", "false"]);
  }
  fake.requests.length = 0;
  fake.route = async () => [403, { code: "verify_email_required", params: {} }];
  assert.equal((await verify(args)).status, 1);
  assert.equal(fake.requests.length, 1);
});

test("the estimate names what the free allowance covers, and is left out when nothing needs a fix", async () => {
  const shown = async (offer) => {
    fake.route = async () => [200, { ...report, fix_offer: { ...report.fix_offer, ...offer } }];
    const { stdout } = await verify([...args, "--mechanical-only"]);
    return stdout.split("\n").filter((line) => line.startsWith("Estimated"));
  };
  assert.deepEqual(await shown({ strings: 0, source_quantity: 0, price_minor: 0 }), []);
  assert.deepEqual(await shown({}), ["Estimated fix for 1 string · $0.50"]);
  assert.deepEqual(await shown({ strings: 3, source_quantity: 40, free_quantity: 40, price_minor: 0 }), [
    "Estimated fix for 3 strings · $0.00 after 40 words of your free allowance",
  ]);
  assert.deepEqual(await shown({ unit: "source_character", source_quantity: 90, free_quantity: 1, price_minor: 134 }), [
    "Estimated fix for 1 string · $1.34 after 1 character of your free allowance",
  ]);
});

test("usage and aggregate byte cap fail before submission", async () => {
  for (const options of [args.slice(0, 3), [...args, "--wait-seconds", "x"], [...args, "--agent", "--mechanical-only"], [...args, "--fail-on", "all"]]) {
    assert.equal((await verify(options)).status, 2);
  }
  cwd = await scratch({ "ui.json": "a".repeat(256 * 1024), "ja.json": "{}" });
  assert.equal((await verify(args)).status, 2);
  assert.equal(fake.requests.length, 0);
});
