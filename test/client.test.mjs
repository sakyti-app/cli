// SakytiClient over real HTTP against the fake /api/v1: which requests are retried, what is
// sent, and how refusals become typed errors.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";

import { SakytiClient } from "../dist/client.js";
import { SakytiApiError, SakytiTransportError, SakytiUsageError } from "../dist/errors.js";
import { USER_AGENT } from "../dist/version.js";
import { startFake } from "./helpers/fake-sakyti.mjs";

let fake;
let sleeps;
let client;

before(async () => {
  fake = await startFake();
});
after(async () => fake.close());
beforeEach(() => {
  fake.requests.length = 0;
  fake.failNext = [];
  fake.answerConflict = null;
  sleeps = [];
  client = new SakytiClient({
    baseUrl: fake.url,
    apiKey: fake.key,
    userAgent: USER_AGENT,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
});

const upload = (overrides = {}) => ({ filename: "ui.json", bytes: new TextEncoder().encode('{"a": "Start"}'), ...overrides });

test("a GET is retried on 503 and honours Retry-After", async () => {
  fake.failNext = [{ method: "GET", pattern: /whoami$/, status: 503, times: 2, headers: { "retry-after": "3" } }];
  const me = await client.whoami();
  assert.equal(me.email, "dev@example.test");
  assert.equal(fake.sent("GET", /whoami$/).length, 3);
  assert.deepEqual(sleeps, [3000, 3000]);
});

test("a GET is retried after a dropped connection", async () => {
  fake.failNext = [{ method: "GET", pattern: /whoami$/, reset: true, times: 1 }];
  await client.whoami();
  assert.equal(fake.sent("GET", /whoami$/).length, 2);
});

test("transient answers back off exponentially and give up after four attempts", async () => {
  fake.failNext = [{ method: "GET", pattern: /projects$/, status: 502, times: 9 }];
  await assert.rejects(client.listProjects(), (error) => error instanceof SakytiApiError && error.status === 502);
  assert.equal(fake.sent("GET", /projects$/).length, 4);
  assert.deepEqual(sleeps, [500, 1000, 2000]);
});

test("a keyed upload whose answer was lost is retried with the same key and makes one upload", async () => {
  const project = fake.project();
  fake.failNext = [{ method: "POST", pattern: /uploads$/, status: 502, times: 1, after: true }];
  const sent = await client.upload(project.id, upload({ idempotencyKey: "up_retry_key_0001" }));
  const posts = fake.sent("POST", /uploads$/);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map((r) => r.headers["idempotency-key"]), ["up_retry_key_0001", "up_retry_key_0001"]);
  assert.equal(sent.replayed, true);
  assert.equal([...fake.uploads.values()].filter((u) => u.project_id === project.id).length, 1);
});

test("an upload without a key is sent once, even on 503", async () => {
  const project = fake.project();
  fake.failNext = [{ method: "POST", pattern: /uploads$/, status: 503, times: 1 }];
  await assert.rejects(client.upload(project.id, upload()), (error) => error.status === 503);
  assert.equal(fake.sent("POST", /uploads$/).length, 1);
  assert.deepEqual(sleeps, []);
});

test("an order whose answer was lost is retried under its start_key and answers the same order", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start the engine.");
  fake.failNext = [{ method: "POST", pattern: /orders$/, status: 504, times: 1, after: true }];
  const plan = await client.quote(source.id, { target_locales: ["fr"] });
  assert.equal(plan.kind, "whole_free");
  const start = { mode: "sample", upload_id: source.id, expected_revision: 0, quote_id: plan.sample.quote_id, country_if_unset: null, start_key: "st_order_key_0001", rights_attested: false };
  const order = await client.startOrder(source.id, { target_locales: ["fr"], start });
  const posts = fake.sent("POST", /orders$/);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map((r) => r.json.start.start_key), ["st_order_key_0001", "st_order_key_0001"]);
  assert.equal(order.replayed, true);
  assert.equal([...fake.orders.values()].filter((o) => o.upload_id === source.id).length, 1);
});

test("a quote is retried on 502, 503, 504 and a connection lost before or during its answer", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.");
  for (const failure of [{ status: 502 }, { status: 503 }, { status: 504 }, { reset: true }, { cut: true }]) {
    fake.requests.length = 0;
    fake.failNext = [{ method: "POST", pattern: /quote$/, times: 2, ...failure }];
    const plan = await client.quote(source.id, { target_locales: ["fr"] });
    assert.equal(plan.kind, "whole_free", JSON.stringify(failure));
    assert.equal(fake.sent("POST", /quote$/).length, 3, JSON.stringify(failure));
  }
  assert.equal([...fake.orders.values()].filter((o) => o.upload_id === source.id).length, 0);
});

test("a quote's refusal is not retried", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.");
  fake.failNext = [{ method: "POST", pattern: /quote$/, status: 409, times: 1, body: { code: "unpriced", params: {} } }];
  await assert.rejects(client.quote(source.id, { target_locales: ["fr"] }), (error) => error.code === "unpriced");
  assert.equal(fake.sent("POST", /quote$/).length, 1);
});

test("a download cut in the middle is retried and whole", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.");
  const { deliveryId } = fake.delivered(source, "fr");
  fake.failNext = [{ method: "GET", pattern: /files\/ui\.fr\.json$/, cut: true, times: 1 }];
  assert.equal(new TextDecoder().decode(await client.deliveryFile(deliveryId, "ui.fr.json")), "fr: Start.");
});

test("a success that is not JSON is no answer, never a syntax error", async () => {
  fake.failNext = [{ method: "GET", pattern: /whoami$/, status: 200, times: 1, raw: "<html>captive portal</html>" }];
  await assert.rejects(client.whoami(), (error) => error instanceof SakytiTransportError && !/captive/.test(error.message));
});

for (const [name, call, pattern] of [
  ["an answer", (c, ids) => c.answerClarification(ids.question, { option: "person" }), /answer$/],
  ["Checkout", (c, ids) => c.checkout(ids.order), /checkout$/],
]) {
  test(`${name} is never retried`, async () => {
    const project = fake.project();
    const source = fake.acceptedUpload(project.id, "ui.json", "Start.");
    const ids = { upload: source.id, question: fake.question(project.id).id, order: fake.makeOrder(source, ["fr"], "start", 1200, null).id };
    fake.failNext = [{ method: "POST", pattern, status: 503, times: 1 }];
    await assert.rejects(call(client, ids), (error) => error instanceof SakytiApiError && error.status === 503);
    assert.equal(fake.sent("POST", pattern).length, 1);
  });
}

test("a dropped connection on an unkeyed POST is not retried", async () => {
  const project = fake.project();
  const question = fake.question(project.id);
  fake.failNext = [{ method: "POST", pattern: /answer$/, reset: true, times: 1 }];
  await assert.rejects(client.answerClarification(question.id, { option: "person" }), SakytiTransportError);
  assert.equal(fake.sent("POST", /answer$/).length, 1);
  assert.equal(question.status, "waiting");
});

test("refusals keep status, code, params and field, with a hint", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.");
  fake.paidLocales = new Set(["fr"]);
  const start = { mode: "full", upload_id: source.id, expected_revision: 0, quote_id: "q_stale", country_if_unset: null, start_key: "st_quote_changed_1", rights_attested: false, restart_line_id: null };
  const changed = await client.startOrder(source.id, { target_locales: ["fr"], start }).catch((error) => error);
  fake.paidLocales = new Set();
  assert.ok(changed instanceof SakytiApiError);
  assert.equal(changed.status, 409);
  assert.equal(changed.code, "quote_changed");
  assert.deepEqual(changed.params, { kind: "choice" });
  assert.match(changed.message, /Quote again/);

  const question = fake.question(project.id);
  fake.answerConflict = "revision_in_progress";
  const busy = await client.answerClarification(question.id, { option: "person" }).catch((error) => error);
  assert.equal(busy.code, "revision_in_progress");
  assert.match(busy.hint, /Wait until it finishes/);

  fake.answerConflict = null;
  const invalid = await client.answerClarification(question.id, { option: "nobody" }).catch((error) => error);
  assert.deepEqual([invalid.status, invalid.code, invalid.field], [422, "select_current_option", "option"]);

  for (const code of ["terms_required", "insufficient_scope", "payment_pending", "start_key_conflict", "processing_limit"]) {
    fake.failNext = [{ method: "GET", pattern: /whoami$/, status: code === "terms_required" || code === "insufficient_scope" ? 403 : 409, times: 1, body: { code, params: {} } }];
    const error = await client.whoami().catch((e) => e);
    assert.equal(error.code, code);
    assert.ok(error.fromApi);
    assert.doesNotMatch(error.hint, /^Refused\.$/, `${code} has a specific hint`);
  }
});

/** Refusals of `/api/v1` an order, an update, an upload or an audit can meet, by status. */
const REFUSALS = {
  409: ["source_is_glossary", "unpriced", "open_findings", "upload_not_ready", "upload_superseded", "update_active", "already_delivered",
    "selection_changed", "draft_incomplete", "order_changed", "currency_locked", "head_office_country_required", "project_staged",
    "recheck", "targets_required", "no_scope", "conflict", "checksum_mismatch", "creation_key_conflict"],
  422: ["additions_unsupported", "source_locale_required", "target_equals_source", "invalid_targets", "unsupported_locale", "duplicate_upload",
    "no_pages_selected", "columns_required", "duplicate_id", "too_many_strings"],
  503: ["unavailable", "overloaded", "artifact_unavailable", "stripe_unavailable"],
};

test("every refusal says what happened, each its own way, and an unknown code still names itself", async () => {
  const quiet = new SakytiClient({ baseUrl: fake.url, apiKey: fake.key, userAgent: USER_AGENT, retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });
  const refusal = async (status, code) => {
    fake.failNext = [{ method: "GET", pattern: /whoami$/, status, times: 1, body: { code, params: {} } }];
    return quiet.whoami().catch((error) => error);
  };
  const generic = new Set();
  for (const status of [400, 403, 409, 422, 429, 503]) {
    const error = await refusal(status, "brand_new_code");
    assert.doesNotMatch(error.hint, /Refused/);
    assert.match(error.hint, /brand_new_code/);
    generic.add(error.hint);
  }
  assert.equal(generic.size, 6);
  const hints = [];
  for (const [status, codes] of Object.entries(REFUSALS)) {
    for (const code of codes) {
      const { hint, message } = await refusal(Number(status), code);
      assert.ok(!hint.includes(`code ${code}`), `${code} has its own hint: ${hint}`);
      assert.ok(message.includes(`${status} ${code}`));
      hints.push(hint);
    }
  }
  assert.equal(new Set(hints).size, hints.length);
});

test("a proxy's HTML refusal is reported by status, never quoted", async () => {
  fake.failNext = [{ method: "GET", pattern: /whoami$/, status: 403, times: 1, raw: "<html><body>Attention Required! secret-ray-id</body></html>" }];
  const error = await client.whoami().catch((e) => e);
  assert.equal(error.code, "http_403");
  assert.equal(error.fromApi, false);
  assert.doesNotMatch(error.message, /html|secret-ray-id/);
});

test("every request carries the key and the package's User-Agent", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(USER_AGENT, `sakyti-cli/${pkg.version}`);
  await client.whoami();
  const [request] = fake.requests;
  assert.equal(request.headers.authorization, `Bearer ${fake.key}`);
  assert.equal(request.headers["user-agent"], `sakyti-cli/${pkg.version}`);
});

test("an id that is not a UUID is refused before anything is sent", async () => {
  assert.throws(() => client.getUpload("../whoami"), SakytiUsageError);
  assert.throws(() => client.getDelivery("00000000-0000-0000-0000-000000000000/../x"), SakytiUsageError);
  assert.equal(fake.requests.length, 0);
});

test("the base URL is https, or http only to this machine", () => {
  const make = (baseUrl) => new SakytiClient({ baseUrl, apiKey: "k", userAgent: "t" });
  assert.throws(() => make("http://app.sakyti.com"), SakytiUsageError);
  assert.throws(() => make("https://user:pw@app.sakyti.com"), SakytiUsageError);
  assert.throws(() => make("https://app.sakyti.com/?next=x"), SakytiUsageError);
  assert.equal(make("https://app.sakyti.com/").baseUrl, "https://app.sakyti.com");
  assert.equal(make("http://localhost:8080").baseUrl, "http://localhost:8080");
  assert.equal(make("http://127.0.0.1:9/").portalProjectUrl("8D4F0E8A-0000-4000-8000-000000000001"), "http://127.0.0.1:9/portal/projects/8d4f0e8a-0000-4000-8000-000000000001");
});
