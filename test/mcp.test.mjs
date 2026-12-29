// `sakyti-mcp` over stdio, driven by the MCP SDK's own client, against the fake /api/v1.

import assert from "node:assert/strict";
import { readdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { startFake } from "./helpers/fake-sakyti.mjs";
import { MCP, scratch } from "./helpers/run.mjs";

let fake;
before(async () => {
  fake = await startFake();
});
after(async () => fake.close());
beforeEach(() => {
  fake.requests.length = 0;
  fake.whoamiBody = null;
  fake.checkReads = 1;
  fake.verdicts.clear();
  fake.paidLocales = new Set();
  fake.failLocales = new Set();
  fake.country = "US";
  fake.answerConflict = null;
  fake.deliveryNames = null;
  fake.checkoutFails = false;
  fake.openFindings = new Map();
  fake.additions = new Map();
  fake.unchangedLocales = new Set();
});

async function connect(workspace, env = { SAKYTI_API_KEY: fake.key, SAKYTI_BASE_URL: fake.url }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP],
    cwd: workspace,
    env: { PATH: process.env.PATH, HOME: workspace, XDG_CONFIG_HOME: join(workspace, ".no-config"), ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "sakyti-test", version: "0" });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: Boolean(result.isError), body: JSON.parse(result.content[0].text) };
  };
  return { client, call, close: () => client.close() };
}

test("the server lists exactly the twelve Sakyti tools and works without a key until one is called", async () => {
  const workspace = await scratch();
  const mcp = await connect(workspace, {});
  try {
    const { tools } = await mcp.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "sakyti_answer_clarification",
      "sakyti_create_project",
      "sakyti_get_clarifications",
      "sakyti_list_project_files",
      "sakyti_list_projects",
      "sakyti_localize",
      "sakyti_order_status",
      "sakyti_pull_delivery",
      "sakyti_quote",
      "sakyti_run_status",
      "sakyti_upload_file",
      "sakyti_whoami",
    ]);
    for (const tool of tools) assert.equal(tool.inputSchema.type, "object", tool.name);
    const whoami = await mcp.call("sakyti_whoami");
    assert.equal(whoami.isError, true);
    assert.match(whoami.body.hint, /No API key/);
  } finally {
    await mcp.close();
  }
});

test("tools/list explains project and question lookup before the first API call", async () => {
  const mcp = await connect(await scratch(), {});
  try {
    const { tools } = await mcp.client.listTools();
    const files = tools.find((t) => t.name === "sakyti_list_project_files");
    const questions = tools.find((t) => t.name === "sakyti_get_clarifications");
    assert.deepEqual(files.inputSchema.required, ["project_id"]);
    assert.match(files.inputSchema.properties.project_id.description, /\.sakyti\.json.*sakyti_create_project.*sakyti_list_projects/);
    assert.match(files.inputSchema.properties.project_id.description, /plan\.project_id.*sakyti_quote/);
    assert.match(files.description, /project_id/);
    assert.match(files.description, /once per project_id/i);
    assert.match(files.description, /project_id.*sakyti_upload_file/i);
    assert.match(files.description, /sakyti_list_projects.*name/i);
    assert.match(files.inputSchema.properties.project_id.description, /same name|duplicate names/i);
    assert.match(files.description, /checking\[\]\.status.*refused\[\]\.rejection_code/);
    assert.match(files.description, /glossaries\[\]\.id.*references\[\]\.id/);
    assert.match(files.description, /404.*access/);
    assert.match(files.description, /unpaginated|without pagination/i);
    assert.match(files.description, /lineage_upload_id.*latest_upload_id/);
    assert.match(files.description, /sources=\[\].*accepted/i);
    assert.match(files.description, /new file.*sakyti_quote/i);
    assert.match(files.description, /update_offers.*upload_id.*target_locale/);
    assert.match(files.description, /update_offers=\[\].*no updates/i);
    assert.match(files.description, /never.*full order/i);
    assert.match(files.description, /sources\[\]\.languages\[\]\.delivery_id.*sakyti_pull_delivery/);
    assert.match(files.description, /sample_delivery_id/);
    assert.match(files.description, /sakyti_order_status/);
    assert.doesNotMatch(files.description, /delivery_line_id|base_run_id/);

    const { updates } = tools.find((t) => t.name === "sakyti_quote").inputSchema.properties;
    assert.match(updates.description, /update_offers.*upload_id.*target_locale/);
    assert.match(updates.description, /one quote per upload/i);
    assert.match(updates.items.properties.delivery_line_id.description, /sakyti_list_project_files/);
    assert.match(updates.items.properties.base_run_id.description, /offer/);

    const { project_id, question_id, status, limit } = questions.inputSchema.properties;
    assert.deepEqual(questions.inputSchema.required ?? [], []);
    assert.match(project_id.description, /sakyti_list_projects/);
    for (const filter of ["project_id", "status", "limit"]) assert.ok(question_id.description.includes(filter), filter);
    assert.deepEqual(status.enum, ["open", "resolved", "all"]);
    assert.match(status.description, /defaulted/);
    assert.deepEqual([status.default, limit.default], ["open", 20]);
    assert.deepEqual([limit.type, limit.minimum, limit.maximum], ["integer", 1, 100]);
    assert.match(limit.description, /narrow.*(increase|raise)/i);
    assert.match(questions.description, /question_id alone.*one request/i);
    assert.match(questions.description, /project_id.*status.*limit/);
    assert.match(questions.description, /one (detail )?request per (question|result)/i);
    assert.match(questions.description, /limit=1.*two requests/i);
    assert.match(questions.description, /no pagination/i);
    assert.match(questions.description, /reuse.*details/i);
    assert.match(questions.description, /questions=\[\].*no (visible )?match/i);
    assert.match(questions.description, /404.*access/);
    assert.match(questions.description, /sakyti_answer_clarification/);
  } finally {
    await mcp.close();
  }
});

test("tools/list distinguishes key access, project discovery and single-run progress", async (t) => {
  const mcp = await connect(await scratch(), {});
  t.after(mcp.close);
  const { tools } = await mcp.client.listTools();
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const identity = byName.sakyti_whoami;
  const projects = byName.sakyti_list_projects;
  const run = byName.sakyti_run_status;
  for (const tool of [identity, projects]) assert.deepEqual(tool.inputSchema.properties, {});
  assert.match(identity.description, /key\.scopes/);
  assert.match(identity.description, /project_ids/);
  assert.match(identity.description, /sakyti_list_projects/);
  assert.match(projects.description, /project_id/);
  assert.match(projects.description, /sakyti_list_project_files/);
  assert.deepEqual(run.inputSchema.required, ["run_id"]);
  const source = run.inputSchema.properties.run_id.description;
  assert.match(source, /runs\[\]\.run_id/);
  assert.match(source, /rework_run_id/);
  assert.match(run.description, /sakyti_order_status/);
  assert.match(run.description, /sakyti_pull_delivery/);
  assert.match(run.description, /rework_run_id/);
  assert.match(run.description, /steps_done.*steps_total.*null count/i);
  assert.equal(fake.requests.length, 0);
});

test("whoami reports effective project access and both scopes needed to start a paid order", async (t) => {
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body: full } = await mcp.call("sakyti_whoami");
  assert.deepEqual([full.project_ids, full.can_order_paid], [null, true]);
  const projectIds = [fake.project().id];
  for (const { scopes, effective } of [
    { scopes: ["read", "billing"], effective: projectIds },
    { scopes: ["read", "write"], effective: [] },
  ]) {
    fake.whoamiBody = {
      ...fake.requests[0].response,
      key: { ...full.key, scopes, project_ids: projectIds },
      project_ids: effective,
    };
    const { body } = await mcp.call("sakyti_whoami");
    assert.deepEqual([body.project_ids, body.key.project_ids, body.can_order_paid], [effective, projectIds, false]);
  }
  assert.deepEqual(fake.requests.map((r) => r.path), Array(3).fill("/api/v1/whoami"));
});

test("whoami reports a rejected key without retrying or listing projects", async (t) => {
  const mcp = await connect(await scratch(), { SAKYTI_BASE_URL: fake.url, SAKYTI_API_KEY: "revoked" });
  t.after(mcp.close);
  const { isError, body } = await mcp.call("sakyti_whoami");
  assert.deepEqual([isError, body.error.status, body.error.code], [true, 401, "invalid_api_key"]);
  assert.deepEqual(fake.requests.map((r) => r.path), ["/api/v1/whoami"]);
});

test("list_projects returns an empty list or usable project IDs without a separate key or file lookup", async (t) => {
  fake.projects.clear();
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  assert.deepEqual((await mcp.call("sakyti_list_projects")).body, []);
  const project = fake.project("Game");
  const { body } = await mcp.call("sakyti_list_projects");
  assert.deepEqual(body, [{ ...project, portal_url: `${fake.url}/portal/projects/${project.id}` }]);
  assert.deepEqual(fake.requests.map((r) => r.path), ["/api/v1/projects", "/api/v1/projects"]);
});

test("one order read covers multiple runs and its delivery_id skips a run lookup on pull", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const order = fake.makeOrder(source, ["fr", "de"], "start", 0, null);
  order.runs[1].status = "waiting_provider";
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_order_status", { order_id: order.id, open_checkout: true });
  assert.deepEqual(body.runs.map((r) => r.status), ["succeeded", "waiting_provider"]);
  assert.match(body.next_step, /sakyti_order_status/);
  const { delivery_id } = body.runs[0];
  assert.ok(delivery_id);
  const pulled = await mcp.call("sakyti_pull_delivery", { delivery_id, out_dir: "i18n" });
  assert.deepEqual(pulled.body.written, ["i18n/ui.fr.json"]);
  assert.equal(fake.sent("GET", /\/orders\//).length, 1);
  assert.equal(fake.sent("POST", /\/checkout$/).length, 0);
  assert.equal(fake.sent("GET", /\/runs\//).length, 0);
});

test("a completed order can include a failed language and reports why without reading individual runs", async (t) => {
  fake.failLocales.add("de");
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const inputs = { upload_id: source.id, target_locales: ["fr", "de"] };
  const { body: quote } = await mcp.call("sakyti_quote", inputs);
  const { mode, quote_id } = quote.candidate;
  const { body: order } = await mcp.call("sakyti_localize", { ...inputs, mode, quote_id });
  const { body: status } = await mcp.call("sakyti_order_status", { order_id: order.order_id });
  for (const result of [order, status]) {
    assert.equal(result.status, "completed");
    assert.deepEqual(result.runs.map((r) => [r.target_locale, r.status, r.failure_code, Boolean(r.delivery_id)]), [
      ["fr", "succeeded", null, true],
      ["de", "failed", "engine_failed", false],
    ]);
    assert.match(result.next_step, /at least one language/i);
    assert.match(result.next_step, /failure_code/);
    assert.match(result.next_step, /succeeded.*delivery_id.*sakyti_pull_delivery/);
    assert.doesNotMatch(result.next_step, /sakyti_(order|run)_status/);
  }
  assert.deepEqual(fake.requests.map((r) => r.path), [
    `/api/v1/uploads/${source.id}/quote`,
    `/api/v1/uploads/${source.id}/orders`,
    `/api/v1/orders/${order.order_id}`,
  ]);
});

test("awaiting_payment alone never requests a checkout link while confirmation is pending", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const order = fake.makeOrder(source, ["fr"], "start", 1200, null);
  Object.assign(order, { payment_status: "awaiting_stripe", requires_payment: false });
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_order_status", { order_id: order.id, open_checkout: true });
  assert.deepEqual([body.status, body.requires_payment, body.checkout_url], ["awaiting_payment", false, null]);
  assert.match(body.next_step, /sakyti_order_status/);
  assert.doesNotMatch(body.next_step, /open_checkout=true|sakyti_localize/);
  assert.deepEqual(fake.requests.map((r) => [r.method, r.path]), [["GET", `/api/v1/orders/${order.id}`]]);
});

test("a payment change during Checkout directs the next check to the same order without reopening it", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Play.\n");
  const order = fake.makeOrder(source, ["fr"], "start", 1200, null);
  const params = { order_id: order.id, payment_id: order.payment_id };
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  for (const code of ["authorization_pending", "order_changed"]) {
    fake.failNext = [{ method: "POST", pattern: /\/checkout$/, times: 1, status: 409, body: { code, params } }];
    const { body } = await mcp.call("sakyti_order_status", { order_id: order.id, open_checkout: true });
    assert.deepEqual(body.error, { status: 409, code, params, field: null });
    assert.match(body.next_step, /sakyti_order_status.*without open_checkout/);
    assert.doesNotMatch(body.hint + body.next_step, /--checkout|open_checkout=true|pay in the portal/);
  }
  assert.deepEqual(fake.requests.map((r) => r.method), ["GET", "POST", "GET", "POST"]);
});

test("run_status reads one run at a time and preserves failure and not-found details", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const order = fake.makeOrder(source, ["fr"], "start", 0, null);
  const [run] = order.runs;
  Object.assign(run, { status: "blocked", phase: "glossary", steps_done: 16, steps_total: 36 });
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const read = (run_id) => mcp.call("sakyti_run_status", { run_id });
  const { body } = await read(run.id);
  assert.deepEqual([body.status, body.phase, body.steps_done, body.steps_total], ["blocked", "glossary", 16, 36]);
  Object.assign(run, { status: "failed", failure_code: "engine_failed" });
  const failed = await read(run.id);
  assert.deepEqual([failed.body.status, failed.body.failure_code, failed.body.delivery_id], ["failed", "engine_failed", null]);
  const missing = await read(order.id);
  assert.deepEqual([missing.isError, missing.body.error.status, missing.body.error.code], [true, 404, "not_found"]);
  assert.deepEqual(fake.requests.map((r) => r.path), [run.id, run.id, order.id].map((id) => `/api/v1/runs/${id}`));
});

test("tools/list gives agents upload, order and delivery defaults and the IDs for the next call", async (t) => {
  const mcp = await connect(await scratch(), {});
  t.after(mcp.close);
  const { tools } = await mcp.client.listTools();
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const inputs = (name) => byName[name].inputSchema.properties;
  const upload = inputs("sakyti_upload_file");
  const quote = inputs("sakyti_quote");
  const start = inputs("sakyti_localize");
  const status = inputs("sakyti_order_status");
  const answer = inputs("sakyti_answer_clarification");
  const pull = inputs("sakyti_pull_delivery");
  assert.match(byName.sakyti_create_project.description, /sakyti_upload_file/);
  assert.match(byName.sakyti_create_project.description, /creation_key/);
  assert.match(byName.sakyti_create_project.description, /creation_key_conflict/);
  assert.match(byName.sakyti_create_project.description, /portal.*delet.*(unstarted|before)/i);
  assert.match(byName.sakyti_upload_file.description, /supersedes_upload_id/);
  assert.match(byName.sakyti_upload_file.description, /timed_out/);
  assert.match(byName.sakyti_upload_file.description, /replayed/);
  assert.match(upload.project_id.description, /sakyti_create_project/);
  assert.match(upload.supersedes_upload_id.description, /latest_upload_id/);
  assert.match(upload.supersedes_upload_id.description, /sakyti_list_project_files/);
  assert.deepEqual([upload.kind.default, upload.wait_seconds.default], ["source_files", 120]);
  assert.deepEqual([upload.rights_attested.default, start.rights_attested.default], [false, false]);
  assert.equal(quote.sample.default, false);
  assert.equal(quote.updates.items.properties.mode.default, "complete");
  assert.equal(quote.update.properties.mode.default, undefined);
  assert.ok(quote.update.required.includes("mode"));
  assert.match(byName.sakyti_quote.description, /next_step.*candidate.*plan\.country/);
  assert.match(byName.sakyti_quote.description, /sample=true/);
  assert.match(byName.sakyti_quote.description, /candidate=null/);
  assert.match(byName.sakyti_quote.description, /subtotal_minor/);
  assert.match(byName.sakyti_quote.description, /minimum_adjustment_minor/);
  assert.match(byName.sakyti_quote.description, /quote_changed/);
  assert.match(byName.sakyti_localize.description, /sakyti_quote.*next_step/);
  assert.match(byName.sakyti_localize.description, /candidate\.updates.*omit target_locales/i);
  assert.match(byName.sakyti_localize.description, /start_key/);
  assert.match(start.quote_id.description, /candidate\.quote_id/);
  assert.match(start.updates.description, /candidate\.updates/);
  assert.match(status.order_id.description, /sakyti_localize/);
  assert.equal(status.open_checkout.default, false);
  const order = byName.sakyti_order_status.description;
  assert.match(order, /open_checkout=true.*requires_payment/);
  assert.match(order, /completed.*at least one language/i);
  assert.match(order, /runs\[\]\.status.*failure_code/);
  assert.match(order, /sakyti_run_status.*step counts/);
  assert.match(order, /requires_payment=false/);
  assert.match(order, /checkout_url=null/);
  assert.match(order, /unpaginated|without pagination/i);
  assert.match(answer.question_id.description, /sakyti_get_clarifications/);
  assert.match(answer.option.description, /options/);
  assert.match(answer.note.description, /option/);
  assert.match(byName.sakyti_answer_clarification.description, /status=answered/);
  assert.match(byName.sakyti_answer_clarification.description, /rework_run_id.*null.*sakyti_run_status/);
  assert.match(pull.delivery_id.description, /sakyti_order_status/);
  assert.match(pull.delivery_id.description, /sakyti_list_project_files.*older/i);
  assert.equal(pull.path_pattern.default, "{filename}");
  assert.match(byName.sakyti_pull_delivery.description, /delivery_id.*sakyti_order_status.*sakyti_run_status/);
  assert.match(byName.sakyti_pull_delivery.description, /overwrit/i);
  assert.match(byName.sakyti_pull_delivery.description, /delivery_id.*run_id.*lookup/);
  assert.match(byName.sakyti_pull_delivery.description, /report=null/);
  assert.equal(fake.requests.length, 0);
});

test("each tool declares what it does to the world; only localize and pull_delivery may destroy", async () => {
  const mcp = await connect(await scratch(), {});
  try {
    const { tools } = await mcp.client.listTools();
    const read = { readOnlyHint: true, openWorldHint: true };
    const additive = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
    // Starting work can consume allowance and a pull can overwrite workspace files.
    const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
    assert.deepEqual(Object.fromEntries(tools.map((t) => [t.name, t.annotations])), {
      sakyti_whoami: read,
      sakyti_list_projects: read,
      sakyti_create_project: additive,
      sakyti_list_project_files: read,
      sakyti_upload_file: additive,
      sakyti_quote: read,
      sakyti_localize: destructive,
      // open_checkout can POST /checkout; repeating it is harmless.
      sakyti_order_status: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: true },
      sakyti_run_status: read,
      sakyti_get_clarifications: read,
      sakyti_answer_clarification: additive,
      sakyti_pull_delivery: destructive,
    });
  } finally {
    await mcp.close();
  }
});

test("a created project goes straight to upload and a zero-wait retry resumes the same file check", async (t) => {
  const mcp = await connect(await scratch({ "ui.json": "Start.\n" }));
  t.after(mcp.close);
  const { body: project } = await mcp.call("sakyti_create_project", { name: "New Game" });
  assert.equal(project.portal_url, `${fake.url}/portal/projects/${project.id}`);
  const args = { project_id: project.id, path: "ui.json" };
  const { body: pending } = await mcp.call("sakyti_upload_file", { ...args, wait_seconds: 0 });
  assert.deepEqual([pending.timed_out, pending.upload.status], [true, "received"]);
  assert.match(pending.next_step, /wait_seconds/);
  assert.equal(fake.requests.length, 2);
  const { body: done } = await mcp.call("sakyti_upload_file", args);
  assert.deepEqual([done.replayed, done.upload.id, done.upload.status], [true, pending.upload.id, "accepted"]);
  const [create, send, retry, check] = fake.requests;
  const { creation_key, ...projectFields } = create.json;
  assert.ok(creation_key);
  assert.deepEqual(projectFields, { name: "New Game", kind: "text", source_locale: null, guidelines: null });
  assert.equal(send.headers["idempotency-key"], retry.headers["idempotency-key"]);
  assert.deepEqual(send.form.fields, { kind: "source_files", rights_attested: "false" });
  assert.equal(check.path, `/api/v1/uploads/${pending.upload.id}`);
  assert.equal(fake.requests.length, 4);
});

test("a rejected upload stops at the file check with a reason and no quote", async (t) => {
  fake.verdicts.set("ui.bin", "rejected");
  const mcp = await connect(await scratch({ "ui.bin": "Unsupported.\n" }));
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_upload_file", { project_id: fake.project().id, path: "ui.bin" });
  assert.deepEqual([body.upload.status, body.upload.rejection_code, body.timed_out], ["rejected", "unsupported_format", false]);
  assert.match(body.next_step, /rejection_code/);
  assert.doesNotMatch(body.next_step, /sakyti_quote/);
  assert.equal(fake.requests.length, 2);
});

test("a stale replacement points back to the project without repeating the upload", async (t) => {
  const project = fake.project();
  const old = fake.acceptedUpload(project.id, "ui.json", "A");
  const newest = fake.acceptedUpload(project.id, "menu.json", "B", old.id);
  const mcp = await connect(await scratch({ "ui.json": "C" }));
  t.after(mcp.close);
  const args = { project_id: project.id, path: "ui.json", supersedes_upload_id: old.id };
  const { isError, body } = await mcp.call("sakyti_upload_file", args);
  assert.deepEqual([isError, body.error.code], [true, "already_replaced"]);
  assert.match(body.next_step, /sakyti_list_project_files.*latest_upload_id/i);
  assert.doesNotMatch(body.hint, /sakyti init|push again/);
  const { body: files } = await mcp.call("sakyti_list_project_files", { project_id: project.id });
  const current = files.sources.find((s) => s.lineage_upload_id === old.lineage_upload_id);
  assert.equal(current.latest_upload_id, newest.id);
  assert.equal(fake.sent("POST", /\/uploads$/).length, 1);
  assert.equal(fake.requests.length, 2);
});

test("a version replaced during inspection or before a quote invalidates the old mapping", async (t) => {
  const project = fake.project();
  const first = fake.acceptedUpload(project.id, "ui.json", "A");
  fake.delivered(first, "fr");
  const old = fake.acceptedUpload(project.id, "ui.json", "B", first.id);
  const [offer] = fake.files(project.id).update_offers;
  const mcp = await connect(await scratch({ "ui.json": "C" }));
  t.after(mcp.close);
  const { body: pending } = await mcp.call("sakyti_upload_file", {
    project_id: project.id, path: "ui.json", supersedes_upload_id: old.id, wait_seconds: 0,
  });
  const newest = fake.acceptedUpload(project.id, "ui.json", "D", old.id);
  Object.assign(fake.uploads.get(pending.upload.id), { status: "rejected", rejection_code: "already_replaced" });
  const { body: checked } = await mcp.call("sakyti_upload_file", {
    project_id: project.id, path: "ui.json", supersedes_upload_id: old.id,
  });
  assert.equal(checked.replayed, true);
  assert.match(checked.next_step, /sakyti_list_project_files.*latest_upload_id/);
  assert.doesNotMatch(checked.next_step, /keep the current mapping/i);

  const refusal = { code: "upload_superseded", field: "upload_id", params: { latest_upload_id: newest.id } };
  fake.failNext = [{ method: "POST", pattern: /\/quote$/, times: 1, status: 409, body: refusal }];
  const { body } = await mcp.call("sakyti_quote", { upload_id: old.id, updates: [offer] });
  assert.equal(body.error.params.latest_upload_id, newest.id);
  assert.match(body.next_step, /latest_upload_id.*update_offers.*sakyti_list_project_files/);
  assert.doesNotMatch(body.hint, /sakyti init|push again/);
  assert.equal(fake.sent("POST", /\/quote$/).length, 1);
  assert.equal(fake.requests.length, 3);
});

test("a whole-free quote uses its sample mode and returns ready deliveries without follow-up reads", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const inputs = { upload_id: source.id, target_locales: ["fr", "de"], glossary_upload_ids: [] };
  const { body: quote } = await mcp.call("sakyti_quote", inputs);
  const { mode, quote_id } = quote.candidate;
  assert.deepEqual([quote.plan.kind, mode], ["whole_free", "sample"]);
  assert.match(quote.next_step, /target_locales/);
  const { body: order } = await mcp.call("sakyti_localize", { ...inputs, mode, quote_id });
  assert.deepEqual([order.status, order.purpose, order.runs.length], ["completed", "start", 2]);
  assert.ok(order.runs.every((run) => run.delivery_id));
  assert.match(order.next_step, /sakyti_pull_delivery/);
  assert.doesNotMatch(order.next_step, /sakyti_(order|run)_status/);
  assert.deepEqual(fake.requests.map((r) => r.path), ["quote", "orders"].map((s) => `/api/v1/uploads/${source.id}/${s}`));
  assert.deepEqual(fake.requests[1].json.glossary_upload_ids, []);
  assert.equal(fake.requests[1].json.start.rights_attested, false);
});

test("a price inquiry can stop after one quote with the subtotal and all language prices", async (t) => {
  fake.paidLocales.add("fr");
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_quote", { upload_id: source.id, target_locales: ["fr", "de"] });
  const { price } = body.candidate;
  assert.equal(body.plan.project_id, source.project_id);
  assert.deepEqual([body.amount, price.subtotal_minor, price.currency], ["$12.00", 1200, "usd"]);
  assert.deepEqual(price.lines.map((l) => [l.target_locale, l.price_minor]), [["fr", 1200], ["de", 0]]);
  assert.match(body.next_step, /price.*stop.*sakyti_localize/i);
  assert.deepEqual(fake.requests.map((r) => r.path), [`/api/v1/uploads/${source.id}/quote`]);
});

test("a price quote includes the order minimum once even when the language lines cost less", async (t) => {
  fake.paidLocales.add("fr");
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const target_locales = ["fr"];
  const plan = fake.planOf(source, { target_locales });
  plan.full.price.lines[0].price_minor = 3;
  Object.assign(plan.full.price, { minimum_adjustment_minor: 47, subtotal_minor: 50 });
  fake.failNext = [{ method: "POST", pattern: /\/quote$/, status: 200, times: 1, body: plan }];
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_quote", { upload_id: source.id, target_locales });
  assert.deepEqual([body.amount, body.candidate.price.minimum_adjustment_minor], ["$0.50", 47]);
  assert.match(body.next_step, /amount.*includes.*minimum/i);
  assert.deepEqual(fake.requests.map((r) => r.path), ["/api/v1/uploads/" + source.id + "/quote"]);
});

test("a missing billing country holds up paid orders but leaves the free candidate usable", async (t) => {
  fake.country = null;
  fake.paidLocales.add("fr");
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const args = { upload_id: source.id, target_locales: ["fr"] };
  const { body: paid } = await mcp.call("sakyti_quote", args);
  assert.deepEqual([paid.candidate.mode, paid.plan.country], ["full", null]);
  assert.match(paid.next_step, /billing country/);
  assert.doesNotMatch(paid.next_step, /sakyti_localize/);
  const { body: free } = await mcp.call("sakyti_quote", { ...args, sample: true });
  assert.equal(free.candidate.mode, "sample");
  assert.match(free.next_step, /sakyti_localize/);
  assert.doesNotMatch(free.next_step, /billing country/);
  assert.equal(fake.sent("POST", /\/orders$/).length, 0);
});

test("an exhausted sample stops at one quote even when the plan offers a paid full order", async (t) => {
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  fake.paidLocales.add("fr");
  const target_locales = ["fr"];
  const { sample, ...plan } = fake.planOf(source, { target_locales });
  Object.assign(plan.allowance.text, { used: plan.allowance.text.limit, remaining: 0 });
  Object.assign(plan, { kind: "full_only", selected: "full", reason: "exhausted" });
  fake.failNext = [{ method: "POST", pattern: /\/quote$/, status: 200, times: 1, body: plan }];
  const { body } = await mcp.call("sakyti_quote", { upload_id: source.id, target_locales, sample: true });
  assert.ok(body.plan.full.price.subtotal_minor > 0);
  assert.deepEqual([body.candidate, body.refused], [null, "sample_unavailable"]);
  assert.match(body.next_step, /exhausted.*stop.*only if.*developer/i);
  assert.doesNotMatch(body.next_step, /order the full file|sakyti_localize/i);
  assert.deepEqual(fake.requests.map((r) => r.path), [`/api/v1/uploads/${source.id}/quote`]);
});

test("a sample request cannot silently quote an update or start a full or update order", async (t) => {
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const series = fake.delivered(source, "fr");
  const newer = fake.acceptedUpload(source.project_id, "ui.json", "Go.\n", source.id);
  const requested = { upload_id: newer.id, sample: true, target_locales: ["fr"] };
  const update = { mode: "complete", delivery_line_id: series.seriesId, base_run_id: series.baseRunId };
  for (const [tool, args] of [
    ["sakyti_quote", { update }],
    ["sakyti_quote", { updates: [{ ...update, target_locale: "fr" }] }],
    ["sakyti_localize", { mode: "full", quote_id: "q_full" }],
    ["sakyti_localize", { mode: "update", quote_id: "q_update", update }],
  ]) {
    const { body } = await mcp.call(tool, { ...requested, ...args });
    assert.equal(body.error?.code, "refused_locally");
    assert.match(body.hint, /sample/);
  }
  assert.equal(fake.requests.length, 0);
});

test("upload, quote and a paid order: checkout_url goes to the developer, retries answer the same order", async () => {
  const project = fake.project();
  fake.paidLocales = new Set(["fr"]);
  fake.checkReads = 2;
  const workspace = await scratch({ "locales/en/ui.json": '{"start": "Start the engine."}\n' });
  const mcp = await connect(workspace);
  try {
    const uploaded = await mcp.call("sakyti_upload_file", { project_id: project.id, path: "locales/en/ui.json" });
    assert.equal(uploaded.isError, false, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.upload.status, "accepted");
    assert.equal(uploaded.body.portal_url, `${fake.url}/portal/projects/${project.id}`);
    const again = await mcp.call("sakyti_upload_file", { project_id: project.id, path: "locales/en/ui.json" });
    assert.equal(again.body.replayed, true);
    assert.equal(again.body.upload.id, uploaded.body.upload.id);

    const quote = await mcp.call("sakyti_quote", { upload_id: uploaded.body.upload.id, target_locales: ["fr"] });
    // The whole file was asked for: the full candidate, never the free sample beside it.
    assert.deepEqual([quote.body.plan.kind, quote.body.candidate.mode, quote.body.amount], ["choice", "full", "$12.00"]);
    const { quote_id } = quote.body.candidate;
    const args = { upload_id: uploaded.body.upload.id, target_locales: ["fr"], mode: "full", quote_id };
    const order = await mcp.call("sakyti_localize", args);
    assert.equal(order.body.status, "awaiting_payment");
    assert.match(order.body.checkout_url, /^https:\/\/checkout\.stripe\.com\//);
    assert.match(order.body.next_step, /Show the developer checkout_url/);
    const retried = await mcp.call("sakyti_localize", args);
    assert.equal(retried.body.order_id, order.body.order_id);
    assert.equal(retried.body.replayed, true);
    const keys = fake.sent("POST", /\/orders$/).map((r) => r.json.start.start_key);
    assert.ok(keys[0]);
    assert.equal(new Set(keys).size, 1);

    const waiting = await mcp.call("sakyti_order_status", { order_id: order.body.order_id });
    assert.deepEqual([waiting.body.requires_payment, waiting.body.checkout_url], [true, null]);
    assert.match(waiting.body.next_step, /existing.*checkout_url/);
    assert.equal(fake.sent("POST", /\/checkout$/).length, 0);
    const status = await mcp.call("sakyti_order_status", { order_id: order.body.order_id, open_checkout: true });
    assert.match(status.body.checkout_url, /cs_test_again_/);
    assert.equal(fake.sent("POST", /\/checkout$/).length, 1);
  } finally {
    await mcp.close();
  }
});

test("a new version's update offers are read after acceptance and one language's is ordered with update", async () => {
  const project = fake.project();
  const first = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  const series = fake.delivered(first, "fr");
  const workspace = await scratch({ "ui.json": "Start now.\n" });
  const mcp = await connect(workspace);
  try {
    const uploaded = await mcp.call("sakyti_upload_file", { project_id: project.id, path: "ui.json", supersedes_upload_id: first.id });
    assert.match(uploaded.body.next_step, /sakyti_list_project_files once/);
    const files = await mcp.call("sakyti_list_project_files", { project_id: project.id });
    const [offer] = files.body.update_offers;
    assert.deepEqual([offer.upload_id, offer.target_locale, offer.delivery_line_id, offer.base_run_id], [uploaded.body.upload.id, "fr", series.seriesId, series.baseRunId]);
    assert.equal(files.body.sources[0].latest_upload_id, uploaded.body.upload.id);
    const update = { mode: "complete", delivery_line_id: offer.delivery_line_id, base_run_id: offer.base_run_id };
    const quote = await mcp.call("sakyti_quote", { upload_id: offer.upload_id, target_locales: ["fr"], update });
    assert.equal(quote.body.candidate.mode, "update");
    const named = { mode: "update", quote_id: quote.body.candidate.quote_id };
    const order = await mcp.call("sakyti_localize", { upload_id: offer.upload_id, target_locales: ["fr"], update, ...named });
    assert.equal(order.isError, false, JSON.stringify(order.body));
    assert.equal(order.body.purpose, "update");
    const [run] = order.body.runs;
    assert.equal(run.status, "succeeded");
    assert.ok(run.delivery_id);
    const pulled = await mcp.call("sakyti_pull_delivery", { delivery_id: run.delivery_id, out_dir: "i18n" });
    assert.deepEqual(pulled.body.written, ["i18n/ui.fr.json"]);
    assert.equal(fake.sent("GET", /\/(orders|runs)\//).length, 0);
  } finally {
    await mcp.close();
  }
});

/** A project whose ui.json is delivered in `locales` and has a newer accepted version, with its update offers. */
async function newerVersion(mcp, locales) {
  const project = fake.project();
  const first = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  for (const locale of locales) fake.delivered(first, locale);
  const uploaded = await mcp.call("sakyti_upload_file", { project_id: project.id, path: "ui.json", supersedes_upload_id: first.id });
  const { update_offers } = (await mcp.call("sakyti_list_project_files", { project_id: project.id })).body;
  assert.deepEqual(update_offers.map((o) => o.target_locale), locales);
  return { upload_id: uploaded.body.upload.id, offers: update_offers };
}
const targets = (offers) => offers.map(({ target_locale, delivery_line_id }) => ({ target_locale, delivery_line_id }));

test("several languages' updates are one quote, one order and one Checkout", async () => {
  fake.paidLocales = new Set(["fr", "de", "ja"]);
  const mcp = await connect(await scratch({ "ui.json": "Start now.\n" }));
  try {
    const { upload_id, offers } = await newerVersion(mcp, ["fr", "de", "ja"]);
    // Only what the offers page is asked for: the quote fills in each mode and base run.
    const quote = await mcp.call("sakyti_quote", { upload_id, updates: targets(offers) });
    assert.equal(quote.isError, false, JSON.stringify(quote.body));
    const { candidate } = quote.body;
    assert.deepEqual([candidate.mode, quote.body.amount, candidate.unchanged_targets], ["update", "$36.00", []]);
    assert.deepEqual(
      candidate.updates,
      offers.map((o) => ({ target_locale: o.target_locale, mode: "complete", delivery_line_id: o.delivery_line_id, base_run_id: o.base_run_id })),
    );

    const args = { upload_id, mode: candidate.mode, quote_id: candidate.quote_id, updates: candidate.updates };
    const order = await mcp.call("sakyti_localize", args);
    assert.equal(order.isError, false, JSON.stringify(order.body));
    assert.deepEqual([order.body.purpose, order.body.status, order.body.subtotal_minor], ["update", "awaiting_payment", 3600]);
    assert.deepEqual(order.body.target_locales, ["fr", "de", "ja"]);
    assert.match(order.body.checkout_url, /^https:\/\/checkout\.stripe\.com\//);

    assert.equal(fake.sent("GET", /\/projects\/[^/]+\/files$/).length, 1);
    assert.equal(fake.sent("POST", /\/quote$/).length, 1);
    const [sent, ...more] = fake.sent("POST", /\/orders$/);
    assert.deepEqual(more, []);
    assert.deepEqual(
      sent.json.start.series,
      offers.map((o) => ({ target_locale: o.target_locale, series_line_id: o.series_line_id, base_run_id: o.base_run_id })),
    );
    const retried = await mcp.call("sakyti_localize", args);
    assert.deepEqual([retried.body.order_id, retried.body.replayed], [order.body.order_id, true]);
    assert.equal([...fake.orders.values()].filter((o) => o.upload_id === upload_id).length, 1);
  } finally {
    await mcp.close();
  }
});

test("a language the new version changes nothing in is named and left out of the order", async () => {
  fake.unchangedLocales = new Set(["de"]);
  const mcp = await connect(await scratch({ "ui.json": "Start now.\n" }));
  try {
    const { upload_id, offers } = await newerVersion(mcp, ["fr", "de", "ja"]);
    const { candidate, next_step } = (await mcp.call("sakyti_quote", { upload_id, updates: targets(offers) })).body;
    assert.match(next_step, /candidate\.updates.*without target_locales/);
    assert.deepEqual(candidate.unchanged_targets, ["de"]);
    assert.deepEqual(candidate.updates.map((u) => u.target_locale), ["fr", "ja"]);
    const order = await mcp.call("sakyti_localize", { upload_id, mode: "update", quote_id: candidate.quote_id, updates: candidate.updates });
    assert.equal(order.isError, false, JSON.stringify(order.body));
    assert.deepEqual(order.body.runs.map((r) => [r.target_locale, r.kind]), [["fr", "update"], ["ja", "update"]]);
    assert.deepEqual(fake.sent("POST", /\/orders$/).map((r) => r.json.target_locales), [["fr", "ja"]]);

    fake.unchangedLocales = new Set(["de"]);
    const nothing = await mcp.call("sakyti_quote", { upload_id, updates: targets(offers).slice(1, 2) });
    assert.deepEqual([nothing.body.candidate, nothing.body.refused], [null, "no_work"]);
  } finally {
    await mcp.close();
  }
});

test("updates with one entry is the one-language update, and additions reaches the order", async () => {
  const mcp = await connect(await scratch({ "ui.json": "Start now.\n" }));
  try {
    const { upload_id, offers } = await newerVersion(mcp, ["fr"]);
    const [{ base_run_id, delivery_line_id }] = offers;
    const updates = [{ target_locale: "fr", mode: "additions", delivery_line_id, base_run_id }];
    const { candidate } = (await mcp.call("sakyti_quote", { upload_id, updates })).body;
    assert.deepEqual(candidate.updates, updates);
    const order = await mcp.call("sakyti_localize", { upload_id, mode: "update", quote_id: candidate.quote_id, updates });
    assert.equal(order.isError, false, JSON.stringify(order.body));
    const [{ json }] = fake.sent("POST", /\/orders$/);
    const { action, series_line_id, series } = json.start;
    assert.deepEqual([json.target_locales, action, series_line_id, json.start.base_run_id], [["fr"], "additions", delivery_line_id, base_run_id]);
    assert.equal(series, undefined);
  } finally {
    await mcp.close();
  }
});

test("updates that contradict themselves or lack a base run are refused before any order", async () => {
  const mcp = await connect(await scratch({ "ui.json": "Start now.\n" }));
  try {
    const { upload_id, offers } = await newerVersion(mcp, ["fr", "de"]);
    const [fr, de] = offers.map(({ target_locale, delivery_line_id, base_run_id }) => ({ target_locale, delivery_line_id, base_run_id }));
    const { target_locale: _locale, ...one } = { ...fr, mode: "complete" };
    const refused = {
      "both forms": { updates: [fr], update: one },
      "one update, two languages": { target_locales: ["fr", "de"], update: one },
      "a language twice": { updates: [fr, fr] },
      "other target_locales": { updates: [fr, de], target_locales: ["fr", "ja"] },
      "two modes": { updates: [fr, { ...de, mode: "additions" }] },
      "no language": {},
    };
    for (const [name, args] of Object.entries(refused)) {
      for (const [tool, more] of [["sakyti_quote", {}], ["sakyti_localize", { mode: "update", quote_id: "q_x" }]]) {
        const { isError, body } = await mcp.call(tool, { upload_id, ...args, ...more });
        assert.deepEqual([isError, body.error?.code], [true, "refused_locally"], `${tool}: ${name}`);
      }
    }
    const order = (args) => mcp.call("sakyti_localize", { upload_id, quote_id: "q_x", ...args });
    const { base_run_id: _run, ...unbound } = de;
    const incomplete = [{ mode: "update", updates: [fr, unbound] }, { mode: "full", updates: [fr, de] }, { mode: "update", target_locales: ["fr"] }];
    for (const args of incomplete) assert.equal((await order(args)).body.error?.code, "refused_locally", JSON.stringify(args));
    assert.equal(fake.sent("POST", /\/(quote|orders)$/).length, 0);

    // A series the server does not offer is the server's refusal, with what to do next.
    const stale = await mcp.call("sakyti_quote", { upload_id, updates: [fr, { ...de, delivery_line_id: fr.delivery_line_id }] });
    assert.equal(stale.body.error.code, "revision_conflict");
    assert.match(stale.body.next_step, /sakyti_list_project_files/);
  } finally {
    await mcp.close();
  }
});

test("uploads stay inside the workspace and away from secrets", async () => {
  const project = fake.project();
  const outside = await scratch({ "secret.json": "TOP SECRET\n" });
  const workspace = await scratch({ ".env": "KEY=1\n", ".git/config": "[core]\n", "ui.json": "x\n" });
  await symlink(join(outside, "secret.json"), join(workspace, "leak.json"));
  const mcp = await connect(workspace);
  try {
    for (const path of ["../secret.json", join(outside, "secret.json"), "leak.json", ".env", ".git/config"]) {
      const result = await mcp.call("sakyti_upload_file", { project_id: project.id, path });
      assert.equal(result.isError, true, path);
      assert.equal(result.body.error.code, "refused_locally", path);
    }
    assert.equal(fake.sent("POST", /uploads$/).length, 0);
  } finally {
    await mcp.close();
  }
});

test("a replacement identifies the correct project even when names and filenames collide", async (t) => {
  const project = fake.project("Mobile");
  const similar = fake.project("Mobile");
  const prior = fake.acceptedUpload(project.id, "ui.json", "Menu");
  fake.delivered(prior, "fr");
  const other = fake.acceptedUpload(similar.id, "ui.json", "Menu");
  fake.delivered(other, "fr");
  fake.acceptedUpload(similar.id, "ui.json", "Play", other.id);
  const mcp = await connect(await scratch({ "ui.json": "Start" }));
  t.after(mcp.close);
  const args = { project_id: project.id, path: "ui.json", supersedes_upload_id: prior.id };
  const { body } = await mcp.call("sakyti_upload_file", args);
  assert.ok(body.next_step.includes("project_id " + project.id));
  assert.doesNotMatch(body.next_step, /sakyti_list_projects\b/);
  const { body: files } = await mcp.call("sakyti_list_project_files", { project_id: args.project_id });
  assert.deepEqual(files.update_offers.map((o) => o.upload_id), [body.upload.id]);
  assert.deepEqual(fake.requests.map((r) => r.path), [
    `/api/v1/projects/${project.id}/uploads`,
    `/api/v1/uploads/${body.upload.id}`,
    `/api/v1/projects/${project.id}/files`,
  ]);
});

test("one project read covers a batch of replacements and preserves the previous source after rejection", async (t) => {
  const project = fake.project();
  const mcp = await connect(await scratch({ "app/ui.json": "A", "web/ui.json": "B", "bad.bin": "C" }));
  t.after(mcp.close);
  fake.verdicts.set("bad.bin", "rejected");
  const accepted = [];
  const current = [];
  for (const path of ["app/ui.json", "web/ui.json", "bad.bin"]) {
    const prior = fake.acceptedUpload(project.id, "ui.json", path);
    fake.delivered(prior, "fr");
    const { body } = await mcp.call("sakyti_upload_file", { project_id: project.id, path, supersedes_upload_id: prior.id });
    if (path === "bad.bin") {
      assert.equal(body.upload.status, "rejected");
      assert.match(body.next_step, /previous.*current/i);
      assert.doesNotMatch(body.next_step, /sakyti_quote/);
      current.push(prior.id);
    } else {
      assert.equal(body.upload.status, "accepted");
      assert.match(body.next_step, /sakyti_list_project_files once.*project/i);
      accepted.push(body.upload.id);
      current.push(body.upload.id);
    }
  }
  const { body } = await mcp.call("sakyti_list_project_files", { project_id: project.id });
  assert.equal(body.sources.length, 3);
  assert.deepEqual(new Set(body.sources.map((s) => s.latest_upload_id)), new Set(current));
  assert.deepEqual(new Set(body.update_offers.map((o) => o.upload_id)), new Set(accepted));
  assert.equal(body.refused[0].filename, "bad.bin");
  assert.deepEqual(body.sources.map((s) => s.versions).sort(), [1, 2, 2]);
  assert.equal(fake.sent("GET", /\/files$/).length, 1);
});

test("a missing project stays distinct from an empty file list without discovery or creation", async (t) => {
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const project_id = fake.project().id;
  fake.projects.delete(project_id);
  const { isError, body } = await mcp.call("sakyti_list_project_files", { project_id });
  assert.deepEqual([isError, body.error.status, body.error.code], [true, 404, "not_found"]);
  assert.match(body.next_step, /project_id.*access/i);
  assert.doesNotMatch(body.next_step, /sakyti_create_project|sakyti_whoami/);
  assert.deepEqual(fake.requests.map((r) => r.path), ["/api/v1/projects/" + project_id + "/files"]);
});

test("one file list distinguishes pending and rejected uploads from active attachments with no accepted source", async (t) => {
  const id = fake.project().id;
  const seed = (name, kind) => fake.newUpload(id, name, Buffer.from("Text"), kind, null);
  const pending = seed("pending.txt", "source_files");
  const refused = seed("bad.bin", "source_files");
  Object.assign(refused, { status: "rejected", rejection_code: "unsupported_format" });
  const terms = seed("terms.csv", "glossary");
  const guide = seed("guide.txt", "reference_materials");
  terms.status = "accepted";
  guide.status = "accepted";
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_list_project_files", { project_id: id });
  assert.deepEqual(body.sources, []);
  assert.deepEqual(body.checking.map((u) => [u.id, u.status]), [[pending.id, "received"]]);
  assert.deepEqual(body.refused.map((u) => [u.id, u.rejection_code]), [[refused.id, "unsupported_format"]]);
  assert.deepEqual(body.glossaries, [{ id: terms.id, filename: terms.filename }]);
  assert.deepEqual(body.references, [{ id: guide.id, filename: guide.filename }]);
  assert.equal(fake.requests.length, 1);
});

test("an empty project returns empty source and offer lists in one request", async (t) => {
  fake.delivered(fake.acceptedUpload(fake.project().id, "other.json", "Play.\n"), "fr");
  const project = fake.project();
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_list_project_files", { project_id: project.id });
  assert.deepEqual(body, {
    target_locales: [], sources: [], update_offers: [], checking: [], refused: [], glossaries: [], references: [],
  });
  assert.deepEqual(fake.requests.map((r) => r.path), [`/api/v1/projects/${project.id}/files`]);
});

test("a known project needs one read and can have a delivery with no update offer", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  const delivered = fake.delivered(source, "fr");
  const mcp = await connect(await scratch());
  try {
    const { body } = await mcp.call("sakyti_list_project_files", { project_id: project.id });
    assert.deepEqual(body.update_offers, []);
    assert.equal(body.sources[0].languages[0].delivery_id, delivered.deliveryId);
    assert.deepEqual(fake.requests.map((r) => [r.method, r.path, r.query]), [
      ["GET", `/api/v1/projects/${project.id}/files`, {}],
    ]);
  } finally {
    await mcp.close();
  }
});

test("file listing separates a sample from the full delivery even for the same file and language", async (t) => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  const sample = fake.makeOrder(source, ["fr"], "sample", 0, null);
  fake.finish(sample.runs[0]);
  const full = fake.delivered(source, "fr");
  const page = fake.files(project.id);
  page.sources[0].languages[0].sample_delivery_id = sample.runs[0].delivery_id;
  fake.failNext = [{ method: "GET", pattern: /\/files$/, status: 200, times: 1, body: page }];
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_list_project_files", { project_id: project.id });
  const [fr] = body.sources[0].languages;
  assert.deepEqual([fr.delivery_id, fr.sample_delivery_id], [full.deliveryId, sample.runs[0].delivery_id]);
  assert.notEqual(fr.delivery_id, fr.sample_delivery_id);
  const { body: preview } = await mcp.call("sakyti_pull_delivery", { delivery_id: fr.sample_delivery_id, out_dir: "preview" });
  assert.deepEqual(preview.written, ["preview/ui.fr.json"]);
  assert.equal(fake.requests[1].path, `/api/v1/deliveries/${fr.sample_delivery_id}`);
  assert.equal(fake.sent("GET", /\/(orders|runs)\//).length, 0);
});

test("a pending update leaves the previous full delivery available without an order or run lookup", async (t) => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  const previous = fake.delivered(source, "fr");
  fake.delivered(source, "de");
  const mcp = await connect(await scratch({ "ui.json": "Start now.\n" }));
  t.after(mcp.close);
  const { body: replacement } = await mcp.call("sakyti_upload_file", {
    project_id: project.id, path: "ui.json", supersedes_upload_id: source.id,
  });
  fake.setState(source.lineage_upload_id, "fr", "in_progress");
  const { body: files } = await mcp.call("sakyti_list_project_files", { project_id: project.id });
  assert.deepEqual(files.update_offers.map((o) => [o.upload_id, o.target_locale]), [[replacement.upload.id, "de"]]);
  const french = files.sources[0].languages.find((l) => l.target_locale === "fr");
  assert.deepEqual([french.state, french.delivery_id], ["in_progress", previous.deliveryId]);
  const { body: pulled } = await mcp.call("sakyti_pull_delivery", { delivery_id: french.delivery_id, out_dir: "out" });
  assert.deepEqual(pulled.written, ["out/ui.fr.json"]);
  assert.equal(fake.sent("GET", /\/projects\/[^/]+\/files$/).length, 1);
  assert.equal(fake.sent("GET", /\/(orders|runs)\//).length, 0);
  assert.match(replacement.next_step, /no offer.*full order/i);
});

test("clarification lists use the advertised defaults and forward explicit filters", async () => {
  const project = fake.project();
  const waiting = fake.question(project.id);
  const resolved = fake.question(project.id, { status: "defaulted", can_answer: false });
  const mcp = await connect(await scratch());
  try {
    const { body: open } = await mcp.call("sakyti_get_clarifications");
    assert.ok(open.questions.some((q) => q.id === waiting.id && q.can_answer));
    const args = { project_id: project.id, status: "resolved", limit: 1 };
    const { body } = await mcp.call("sakyti_get_clarifications", args);
    assert.deepEqual(body.questions.map((q) => q.id), [resolved.id]);
    assert.deepEqual(fake.sent("GET", /\/clarifications$/).map((r) => r.query), [
      { status: "open", limit: "20" },
      { ...args, limit: "1" },
    ]);
  } finally {
    await mcp.close();
  }
});

test("no matching questions ends the search, while a missing question ID returns 404 without a list fallback", async (t) => {
  const { id } = fake.project();
  fake.question(id, { status: "answered", can_answer: false });
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const empty = await mcp.call("sakyti_get_clarifications", { project_id: id });
  assert.equal(empty.isError, false);
  assert.deepEqual(empty.body.questions, []);
  assert.match(empty.body.guidance, /no .*match.*stop/i);
  const missing = await mcp.call("sakyti_get_clarifications", { question_id: id });
  assert.deepEqual([missing.isError, missing.body.error.status, missing.body.error.code], [true, 404, "not_found"]);
  assert.deepEqual(fake.requests.map((r) => r.path), ["/api/v1/clarifications", `/api/v1/clarifications/${id}`]);
});

test("clarifications name the missing scope without an identity check or unrelated billing request", async (t) => {
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const q = fake.question(fake.project().id);
  for (const [tool, args, scope] of [
    ["sakyti_get_clarifications", { question_id: q.id }, "read"],
    ["sakyti_answer_clarification", { question_id: q.id, option: "place" }, "write"],
  ]) {
    const method = scope === "read" ? "GET" : "POST";
    fake.failNext = [{ method, pattern: /\/clarifications\//, times: 1, status: 403, body: { code: "insufficient_scope", params: { scope } } }];
    const { body } = await mcp.call(tool, args);
    assert.equal(body.error.params.scope, scope);
    assert.ok(body.next_step.includes(scope));
    assert.doesNotMatch(body.hint + body.next_step, /billing|sakyti_whoami/i);
  }
  const path = `/api/v1/clarifications/${q.id}`;
  assert.deepEqual(fake.requests.map((r) => r.path), [path, `${path}/answer`]);
});

test("a clarification limit caps the detailed results without advancing on repeat", async (t) => {
  const project = fake.project();
  fake.question(fake.project().id);
  fake.question(project.id, { status: "answered", can_answer: false });
  const waiting = Array.from({ length: 3 }, () => fake.question(project.id));
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const filter = { project_id: project.id, status: "open", limit: 2 };
  const { body } = await mcp.call("sakyti_get_clarifications", filter);
  const ids = body.questions.map((q) => q.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every((id) => waiting.some((q) => q.id === id)));
  assert.deepEqual(fake.requests.map((r) => r.path), [
    "/api/v1/clarifications",
    ...ids.map((id) => `/api/v1/clarifications/${id}`),
  ]);
  const { body: repeated } = await mcp.call("sakyti_get_clarifications", filter);
  assert.deepEqual(repeated.questions, body.questions);
  assert.equal(fake.requests.length, 6);
  const { body: expanded } = await mcp.call("sakyti_get_clarifications", { ...filter, limit: 3 });
  assert.deepEqual(new Set(expanded.questions.map((q) => q.id)), new Set(waiting.map((q) => q.id)));
});

test("question_id skips the list even when valid list filters would exclude the question", async () => {
  const q = fake.question(fake.project().id, { status: "answered", answered_option: "place", can_answer: false });
  const mcp = await connect(await scratch());
  try {
    const { body } = await mcp.call("sakyti_get_clarifications", {
      question_id: q.id, project_id: fake.project().id, status: "open", limit: 1,
    });
    assert.deepEqual(body.questions.map((item) => [item.id, item.can_answer, item.answered_option]), [[q.id, false, "place"]]);
    assert.deepEqual(fake.requests.map((r) => [r.method, r.path, r.query]), [
      ["GET", `/api/v1/clarifications/${q.id}`, {}],
    ]);
  } finally {
    await mcp.close();
  }
});

test("clarifications carry evidence rows and guidance; a busy answer says to read again", async () => {
  const project = fake.project();
  const q = fake.question(project.id);
  const workspace = await scratch();
  const mcp = await connect(workspace);
  try {
    const read = await mcp.call("sakyti_get_clarifications", { project_id: project.id });
    assert.match(read.body.guidance, /search this repository for each row's client_key/);
    assert.match(read.body.guidance, /wait for their decision/);
    const [question] = read.body.questions;
    assert.equal(question.recommended_option, "person");
    assert.deepEqual(question.rows, [{ client_key: "npc.ask_about_map", excerpt: "Ask {0} about the map.", label: "Dialogue", entry_refs: ["e1"] }]);

    fake.answerConflict = "revision_in_progress";
    const busy = await mcp.call("sakyti_answer_clarification", { question_id: q.id, option: "person" });
    assert.equal(busy.isError, true);
    assert.equal(busy.body.error.code, "revision_in_progress");
    assert.match(busy.body.next_step, /sakyti_get_clarifications again/);

    fake.answerConflict = null;
    const answered = await mcp.call("sakyti_answer_clarification", { question_id: q.id, option: "person" });
    assert.deepEqual([answered.body.status, answered.body.rework_run_id], ["answered", null]);
    assert.doesNotMatch(answered.body.next_step, /sakyti_run_status/);

    const again = await mcp.call("sakyti_answer_clarification", { question_id: q.id, option: "person" });
    assert.equal(again.body.error.code, "already_answered");
    assert.match(again.body.next_step, /sakyti_get_clarifications.*question_id/);
    assert.doesNotMatch(again.body.next_step, /status/);
  } finally {
    await mcp.close();
  }
});

test("an answer needs a choice or note and only a queued follow-up warrants polling", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const { deliveryId } = fake.delivered(source, "fr");
  const question = () => fake.question(source.project_id, { delivery_id: deliveryId });
  const q = question();
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const answer = (question_id, fields) => mcp.call("sakyti_answer_clarification", { question_id, ...fields });
  const blank = await answer(q.id, { note: "  " });
  assert.equal(blank.body.error.code, "refused_locally");
  assert.equal(fake.requests.length, 0);
  const kept = await answer(q.id, { option: q.default_option });
  assert.deepEqual([kept.body.question_id, kept.body.status, kept.body.rework_run_id], [q.id, "answered", null]);
  assert.doesNotMatch(kept.body.next_step, /sakyti_run_status|next run/);
  for (const fields of [{ option: "person" }, { note: "The placeholder holds a team name." }, { option: q.default_option, note: "A city." }]) {
    const { body } = await answer(question().id, fields);
    assert.ok(body.rework_run_id);
    assert.match(body.next_step, /sakyti_run_status/);
  }
  assert.deepEqual(fake.requests.map((r) => r.method), ["POST", "POST", "POST", "POST"]);
  assert.deepEqual(fake.requests[0].json, { option: q.default_option, note: null });
  assert.deepEqual(fake.requests[2].json, { option: null, note: "The placeholder holds a team name." });
});

test("a lost answer response points to the single question before any resubmission", async (t) => {
  const q = fake.question(fake.project().id);
  fake.failNext = [{ method: "POST", pattern: /\/answer$/, times: 1, after: true, cut: true }];
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const { body } = await mcp.call("sakyti_answer_clarification", { question_id: q.id, option: "person" });
  assert.equal(body.error.code, "no_answer");
  assert.match(body.hint, /sakyti_get_clarifications.*question_id/);
  assert.equal(q.status, "answered");
  assert.equal(fake.requests.length, 1);
});

test("pull by run_id distinguishes pending from terminal runs in one lookup and writes nothing", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const [run] = fake.makeOrder(source, ["fr"], "start", 0, null).runs;
  const workspace = await scratch();
  const mcp = await connect(workspace);
  t.after(mcp.close);
  for (const status of ["waiting_provider", "failed", "cancelled", "succeeded"]) {
    Object.assign(run, { status, delivery_id: null, failure_code: status === "failed" ? "engine_failed" : null });
    const before = fake.requests.length;
    const { isError, body } = await mcp.call("sakyti_pull_delivery", { run_id: run.id, out_dir: "out" });
    assert.deepEqual([isError, body.error.code], [true, "refused_locally"]);
    assert.ok(body.hint.includes(status));
    if (status === "waiting_provider") {
      assert.match(body.hint, /sakyti_run_status.*minute.*delivery_id/i);
    } else {
      assert.match(body.hint, /stop/i);
      assert.doesNotMatch(body.hint, /sakyti_run_status/);
      if (status === "failed") assert.match(body.hint, /engine_failed/);
    }
    assert.deepEqual(fake.requests.slice(before).map((r) => [r.method, r.path]), [["GET", `/api/v1/runs/${run.id}`]]);
  }
  assert.deepEqual(await readdir(workspace), []);
});

test("pull checks the destination before looking up a run and keeps overwritten files without a report", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const { deliveryId, baseRunId } = fake.delivered(source, "fr");
  const workspace = await scratch({ "out/ui.fr.json": "Old.\n" });
  const mcp = await connect(workspace);
  t.after(mcp.close);
  for (const args of [{ out_dir: "../outside" }, { out_dir: "out", path_pattern: "{locale}/ui.json" }]) {
    const result = await mcp.call("sakyti_pull_delivery", { run_id: baseRunId, ...args });
    assert.equal(result.body.error.code, "refused_locally");
  }
  assert.equal(fake.requests.length, 0);
  fake.failNext = [{ method: "GET", pattern: /\/report$/, times: 1, status: 404 }];
  const { body } = await mcp.call("sakyti_pull_delivery", { delivery_id: deliveryId, run_id: baseRunId, out_dir: "out" });
  assert.deepEqual([body.written, body.report], [["out/ui.fr.json"], null]);
  assert.equal(await readFile(join(workspace, "out/ui.fr.json"), "utf8"), "fr: Start.\n");
  assert.equal(fake.sent("GET", /\/runs\//).length, 0);
});

test("pull writes inside the requested folder and refuses traversal and protected or outside folders", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start the engine.\n");
  const ok = fake.makeOrder(source, ["fr"], "start", 0, null);
  fake.finish(ok.runs[0]);
  fake.deliveryNames = () => ["../../evil.json"];
  const bad = fake.makeOrder(source, ["de"], "start", 0, null);
  fake.finish(bad.runs[0]);
  const outside = await scratch();
  const workspace = await scratch();
  await symlink(outside, join(workspace, "away"));
  const mcp = await connect(workspace);
  try {
    const pulled = await mcp.call("sakyti_pull_delivery", { run_id: ok.runs[0].id, out_dir: "i18n", path_pattern: "{locale}/{filename}" });
    assert.equal(pulled.isError, false, JSON.stringify(pulled.body));
    assert.deepEqual(pulled.body.written, ["i18n/fr/ui.json"]);
    assert.equal(await readFile(join(workspace, "i18n/fr/ui.json"), "utf8"), "fr: Start the engine.\n");
    const { strings_delivered, words_total, open_questions } = pulled.body.report;
    assert.deepEqual([strings_delivered, words_total, open_questions], [2, 6, 1]);

    const pulledWithSourceName = await mcp.call("sakyti_pull_delivery", {
      delivery_id: ok.runs[0].delivery_id,
      out_dir: "by-source",
      path_pattern: "{locale}/{source_name}/{filename}",
    });
    assert.equal(pulledWithSourceName.isError, false, JSON.stringify(pulledWithSourceName.body));
    assert.deepEqual(pulledWithSourceName.body.written, ["by-source/fr/ui.json/ui.json"]);
    assert.equal(await readFile(join(workspace, "by-source/fr/ui.json/ui.json"), "utf8"), "fr: Start the engine.\n");

    const traversal = await mcp.call("sakyti_pull_delivery", { delivery_id: bad.runs[0].delivery_id, out_dir: "i18n" });
    assert.equal(traversal.isError, true);
    assert.match(traversal.body.hint, /unsafe/);
    for (const out_dir of ["../elsewhere", ".github/workflows", "away", outside]) {
      const refused = await mcp.call("sakyti_pull_delivery", { delivery_id: ok.runs[0].delivery_id, out_dir });
      assert.equal(refused.isError, true, out_dir);
    }
    assert.deepEqual(await readdir(outside), []);
    await assert.rejects(readdir(join(workspace, ".github")));
  } finally {
    await mcp.close();
  }
});

test("an existing unpaid order blocking a start is not a Checkout failure on a new order", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Play.\n");
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const inputs = { upload_id: source.id, target_locales: ["fr"] };
  const { body: { candidate } } = await mcp.call("sakyti_quote", inputs);
  const prior = fake.makeOrder(source, ["fr"], "start", 1200, null);
  const params = { order_id: prior.id, recovery: "cancel_unpaid" };
  fake.failNext = [{ method: "POST", pattern: /\/orders$/, times: 1, status: 409, body: { code: "payment_pending", params } }];
  const { isError, body } = await mcp.call("sakyti_localize", { ...inputs, mode: candidate.mode, quote_id: candidate.quote_id });
  assert.equal(isError, true);
  assert.deepEqual(body.error.params, params);
  assert.match(body.hint, /pay.*cancel.*portal/i);
  assert.doesNotMatch(JSON.stringify(body), /was created|open_checkout|retry Checkout|payment unknown/i);
  assert.deepEqual(fake.requests.map((r) => r.path), ["quote", "orders"].map((s) => `/api/v1/uploads/${source.id}/${s}`));
});

test("a Checkout failing after admission returns the order and payment ids and how to retry", async () => {
  const project = fake.project();
  const source = fake.acceptedUpload(project.id, "ui.json", "Start.\n");
  fake.paidLocales = new Set(["fr"]);
  fake.checkoutFails = true;
  const workspace = await scratch();
  const mcp = await connect(workspace);
  try {
    const quote = await mcp.call("sakyti_quote", { upload_id: source.id, target_locales: ["fr"] });
    const named = { mode: "full", quote_id: quote.body.candidate.quote_id };
    const result = await mcp.call("sakyti_localize", { upload_id: source.id, target_locales: ["fr"], ...named });
    assert.equal(result.isError, true);
    const [order] = [...fake.orders.values()].filter((o) => o.upload_id === source.id);
    assert.deepEqual(result.body.error.params, { order_id: order.id, payment_id: order.payment_id });
    assert.match(result.body.next_step, new RegExp(`order ${order.id} exists`));
    assert.match(result.body.next_step, /sakyti_order_status with open_checkout=true/);
  } finally {
    await mcp.close();
    fake.paidLocales = new Set();
  }
});

test("a glossary or style guide upload is never sent on to a quote; orders attach it by themselves", async () => {
  const project = fake.project();
  fake.additions.set("ui.csv", true).set("map.json", false);
  const workspace = await scratch({ "terms.csv": "harbor,port\n", "style.txt": "Be brief.\n", "ui.csv": "key,en\na,Start\n", "map.json": '{"a": "Start"}\n' });
  const mcp = await connect(workspace);
  try {
    const send = async (path, kind) => (await mcp.call("sakyti_upload_file", { project_id: project.id, path, ...(kind ? { kind } : {}) })).body;
    const glossary = await send("terms.csv", "glossary");
    const guide = await send("style.txt", "reference_materials");
    const newer = await mcp.call("sakyti_upload_file", { project_id: project.id, path: "terms.csv", kind: "glossary", supersedes_upload_id: glossary.upload.id, idempotency_key: "up_newer_glossary" });
    for (const body of [glossary, guide, newer.body]) {
      assert.match(body.next_step, /never pass its id as upload_id to sakyti_quote/);
      assert.doesNotMatch(body.next_step, /Call sakyti_quote|update_offers/);
    }

    const table = await send("ui.csv");
    const map = await send("map.json");
    assert.match(table.next_step, /sakyti_quote.*upload\.id as upload_id/);
    assert.deepEqual([table.upload.supports_additions, map.upload.supports_additions], [true, false]);
    const files = (await mcp.call("sakyti_list_project_files", { project_id: project.id })).body;
    assert.deepEqual(files.sources.map((s) => [s.filename, s.supports_additions]), [["ui.csv", true], ["map.json", false]]);

    const order = async (attachments) => {
      const inputs = { upload_id: table.upload.id, target_locales: [attachments ? "de" : "fr"], ...attachments };
      const { candidate } = (await mcp.call("sakyti_quote", inputs)).body;
      const started = await mcp.call("sakyti_localize", { ...inputs, mode: candidate.mode, quote_id: candidate.quote_id });
      assert.equal(started.isError, false, JSON.stringify(started.body));
      return fake.orders.get(started.body.order_id)._attached;
    };
    assert.deepEqual((await order(null)).references, [guide.upload.id]);
    assert.deepEqual(await order({ glossary_upload_ids: [], reference_upload_ids: [] }), { glossary: [], references: [] });
  } finally {
    await mcp.close();
  }
});

test("open findings reach the developer: the upload says so and the refused order names the next step", async () => {
  const project = fake.project();
  fake.openFindings.set("ui.json", 2);
  const mcp = await connect(await scratch({ "ui.json": "Start.\n" }));
  try {
    const { upload, next_step } = (await mcp.call("sakyti_upload_file", { project_id: project.id, path: "ui.json" })).body;
    assert.equal(upload.open_finding_count, 2);
    assert.match(next_step, /resolves them in the portal/);
    const inputs = { upload_id: upload.id, target_locales: ["fr"] };
    const { candidate } = (await mcp.call("sakyti_quote", inputs)).body;
    const refused = await mcp.call("sakyti_localize", { ...inputs, mode: candidate.mode, quote_id: candidate.quote_id });
    assert.equal(refused.isError, true);
    assert.equal(refused.body.error.code, "open_findings");
    assert.match(refused.body.next_step, /They resolve them in the portal/);
    assert.doesNotMatch(refused.body.hint, /--allow-warnings|order anyway/);
  } finally {
    await mcp.close();
  }
});

test("project creation recovers the same ID across directories with an explicit creation key", async (t) => {
  const first = await connect(await scratch());
  t.after(first.close);
  const second = await connect(await scratch());
  t.after(second.close);
  const args = { name: "UI", source_locale: "en", guidelines: "Formal", creation_key: "ui-across-directories" };
  const before = fake.projects.size;
  const { body: saved } = await first.call("sakyti_create_project", args);
  const { body: retried } = await second.call("sakyti_create_project", args);
  assert.equal(fake.projects.size, before + 1);
  assert.deepEqual([retried.id, retried.portal_url], [saved.id, fake.url + "/portal/projects/" + saved.id]);
  assert.deepEqual(fake.requests.map((r) => r.json.creation_key), [args.creation_key, args.creation_key]);
});

test("project-specific access cannot be fixed by retrying creation with a fresh key", async (t) => {
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  fake.failNext = [{ method: "POST", pattern: /\/projects$/, times: 1, status: 403, body: { code: "role_forbidden", params: {} } }];
  const { isError, body } = await mcp.call("sakyti_create_project", { name: "Game" });
  assert.deepEqual([isError, body.error.code], [true, "role_forbidden"]);
  assert.match(body.next_step, /workspace-wide write.*project/i);
  assert.doesNotMatch(body.next_step, /billing|sakyti_whoami|creation_key/);
  assert.deepEqual(fake.requests.map((r) => r.path), ["/api/v1/projects"]);
});

test("a conflicting project retry points to the existing project instead of creating a duplicate", async (t) => {
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const args = { name: "Release", creation_key: "release-project" };
  const first = await mcp.call("sakyti_create_project", args);
  const conflict = await mcp.call("sakyti_create_project", { ...args, guidelines: "Formal" });
  assert.deepEqual([conflict.isError, conflict.body.error.code], [true, "creation_key_conflict"]);
  assert.match(conflict.body.next_step, /existing.*sakyti_list_projects.*portal/i);
  assert.doesNotMatch(conflict.body.hint, /another key/i);
  assert.ok(first.body.id);
  assert.equal(fake.requests.length, 2);
  assert.equal(fake.creations.get(args.creation_key).project.id, first.body.id);
});

test("sakyti_create_project sends a deterministic creation_key so retrying after a dropped response creates one project", async () => {
  const workspace = await scratch({ "ui.json": "Start.\n" });
  const before = fake.projects.size;
  const mcp = await connect(workspace);
  try {
    fake.failNext = [{ method: "POST", pattern: /\/projects$/, cut: true, times: 4, after: true }];
    const first = await mcp.call("sakyti_create_project", { name: "MCP Idempotent Game", source_locale: "en" });
    assert.deepEqual([first.isError, first.body.error.code], [true, "no_answer"]);
    assert.match(first.body.hint, /sakyti_create_project.*same workspace.*same arguments/);
    assert.match(first.body.hint, /creation_key.*omitted/);

    const retry = await mcp.call("sakyti_create_project", { name: "MCP Idempotent Game", source_locale: "en" });
    assert.equal(retry.isError, false, JSON.stringify(retry.body));
    assert.equal(fake.projects.size, before + 1);
    const keys = fake.sent("POST", /\/projects$/).map((r) => r.json.creation_key);
    assert.ok(keys.length >= 2);
    assert.ok(keys.every((k) => typeof k === "string" && k.length >= 8));
    assert.equal(new Set(keys).size, 1);
    assert.equal(fake.requests.length, keys.length);
  } finally {
    await mcp.close();
  }
});

test("a start key conflict directs the caller back to the existing order", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const input = { upload_id: source.id, target_locales: ["fr"] };
  const { body: quote } = await mcp.call("sakyti_quote", input);
  const args = { ...input, mode: quote.candidate.mode, quote_id: quote.candidate.quote_id };
  const first = await mcp.call("sakyti_localize", args);
  const { body, isError } = await mcp.call("sakyti_localize", { ...args, quote_id: "different_quote" });
  assert.deepEqual([isError, body.error.code], [true, "start_key_conflict"]);
  assert.match(body.next_step, /sakyti_order_status.*portal/i);
  assert.doesNotMatch(body.hint, /another start_key/i);
  assert.ok(first.body.order_id);
  assert.equal(fake.sent("POST", /\/orders$/).length, 2);
  assert.equal(fake.requests.length, 3);
});

test("a lost order response directs an unchanged retry that recovers one order without a new quote", async (t) => {
  const source = fake.acceptedUpload(fake.project().id, "ui.json", "Start.\n");
  const mcp = await connect(await scratch());
  t.after(mcp.close);
  const inputs = { upload_id: source.id, target_locales: ["fr"] };
  const { body: quote } = await mcp.call("sakyti_quote", inputs);
  const args = { ...inputs, mode: quote.candidate.mode, quote_id: quote.candidate.quote_id, start_key: "original_order" };
  fake.failNext = [{ method: "POST", pattern: /\/orders$/, times: 4, after: true, cut: true }];
  const lost = await mcp.call("sakyti_localize", args);
  assert.deepEqual([lost.isError, lost.body.error.code], [true, "no_answer"]);
  assert.match(lost.body.hint, /order_id.*sakyti_order_status/);
  assert.match(lost.body.hint, /sakyti_localize.*same arguments.*quote_id/);
  assert.match(lost.body.hint, /start_key.*omitted/);
  const { body } = await mcp.call("sakyti_localize", args);
  const orders = [...fake.orders.values()].filter((order) => order.upload_id === source.id);
  assert.equal(orders.length, 1);
  assert.deepEqual([body.order_id, body.replayed], [orders[0].id, true]);
  const starts = fake.sent("POST", /\/orders$/).map((r) => r.json.start);
  assert.ok(starts.every((s) => s.start_key === args.start_key && s.quote_id === args.quote_id));
  assert.equal(fake.sent("POST", /\/quote$/).length, 1);
  assert.equal(fake.requests.length, starts.length + 1);
});
