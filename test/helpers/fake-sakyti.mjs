// A stateful stand-in for Sakyti's `/api/v1`, served over real HTTP, with the rules of Control
// Plane v2 that the clients depend on: an upload starts `received` and ends its check after a
// number of reads; a repeated Idempotency-Key answers the first upload (200); superseding
// anything but the lineage's latest version is `409 already_replaced`; update offers exist
// only for an accepted newer version of a delivered, not busy file; a start_key answers its
// first order (200) or `409 start_key_conflict`; a Start must name a candidate of the current
// offer plan by mode and quote_id, else `409 quote_changed`; a Start on an upload with open findings
// is `409 open_findings` unless it carries `allow_warnings`; an order whose request leaves an
// attachment list out takes the project's active ones; an update names one language (`update`) or one
// entry per target locale (`updates`, and `start.series` to order), and is refused while the file has
// an unpaid order (`409 payment_pending`); a repeated creation_key answers the first
// project (201) or `409 creation_key_conflict`.
// Every request is recorded, so tests assert on what the client actually sent.

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const now = () => new Date().toISOString();

export class FakeSakyti {
  constructor() {
    this.requests = [];
    this.projects = new Map();
    this.creations = new Map(); // creation_key -> {asked, project}
    this.uploads = new Map();
    this.attempts = new Map(); // idempotency key -> {fingerprint, uploadId}
    this.series = new Map(); // `${lineage}|${locale}` -> {state, seriesId, baseRunId, deliveryId, uploadId}
    this.extraOffers = [];
    this.orders = new Map();
    this.startKeys = new Map();
    this.runs = new Map();
    this.deliveries = new Map();
    this.questions = new Map();
    // Knobs a test turns.
    this.checkReads = 1; // GETs of an upload before its check ends
    this.verdicts = new Map(); // filename -> "rejected"
    this.openFindings = new Map(); // filename -> findings its check leaves open
    this.additions = new Map(); // filename -> supports_additions, absent when not set
    this.paidLocales = new Set(); // target locales a full order or update of costs money
    this.country = "US"; // null until the workspace supplies its billing country
    // [{method, pattern, status, times, body?, raw?, headers?, reset?, after?}]: `after` applies
    // the request first and then answers the failure (a lost answer); `reset` drops the socket;
    // `cut` drops it in the middle of a 200 answer's body.
    this.failNext = [];
    this.onAccepted = null; // (upload) => void, called once when an upload's check accepts it
    this.suppressOffers = new Set(); // target locales whose update offers the files page hides
    this.unchangedLocales = new Set(); // target locales whose update the new version has no work for
    this.failLocales = new Set(); // target locales whose runs end `failed` instead of delivering
    // Stripe stays down after a paid order is admitted: every answer to that order's POST is
    // `503 stripe_unavailable` naming `order_id` and `payment_id`, as `public_api.orders.checkout` does.
    this.checkoutFails = false;
    this.answerConflict = null; // code a question's answer is refused with (409)
    this.deliveryNames = null; // (upload, locale) => [names]
    this.corruptFiles = false; // delivered bytes arrive different from their checksum
    this.autoComplete = true; // runs succeed when their order or run is read
    this.whoamiBody = null;
  }

  async start() {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  async close() {
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(resolve));
  }

  // --- seeding -------------------------------------------------------------------------------

  project(name = "Game") {
    const project = { id: randomUUID(), name, kind: "text", source_locale: "en", guidelines: null, created_at: now() };
    this.projects.set(project.id, project);
    return project;
  }

  /** An accepted source upload, optionally the next version of `supersedes`. */
  acceptedUpload(projectId, filename, bytes, supersedes = null) {
    const upload = this.newUpload(projectId, filename, Buffer.from(bytes), "source_files", supersedes);
    upload.status = "accepted";
    upload._reads = 0;
    return upload;
  }

  /** A full delivery of the upload's lineage in `locale`, based on that upload. */
  delivered(upload, locale) {
    const order = this.makeOrder(upload, [locale], "start", 0, null);
    const run = order.runs[0];
    this.finish(run);
    return this.series.get(`${upload.lineage_upload_id}|${locale}`);
  }

  setState(lineage, locale, state) {
    const key = `${lineage}|${locale}`;
    this.series.set(key, { ...(this.series.get(key) ?? {}), state });
  }

  question(projectId, fields = {}) {
    const q = {
      id: randomUUID(),
      project_id: projectId,
      project_name: this.projects.get(projectId)?.name ?? "Game",
      target_locale: "fr",
      status: "waiting",
      question: "Is {0} a person's name or a place?",
      options: ["person", "place"],
      default_option: "place",
      recommended_option: "person",
      answered_option: null,
      entry_count: 1,
      created_at: now(),
      answered_at: null,
      rows: [{ label: "Dialogue", excerpt: "Ask {0} about the map.", client_key: "npc.ask_about_map", entry_refs: ["e1"] }],
      answer_note: null,
      answered_by_me: false,
      delivery_id: null,
      rework: null,
      can_answer: true,
      ...fields,
    };
    this.questions.set(q.id, q);
    return q;
  }

  // --- model ---------------------------------------------------------------------------------

  newUpload(projectId, filename, bytes, kind, supersedes) {
    const id = randomUUID();
    const prior = supersedes ? this.uploads.get(supersedes) : null;
    const words = bytes.toString("utf8").split(/\s+/).filter(Boolean).length;
    const upload = {
      id,
      project_id: projectId,
      kind,
      filename,
      status: "received",
      byte_size: bytes.length,
      content_checksum: `sha256:${sha(bytes)}`,
      quantity: words,
      quantity_unit: "word",
      entry_count: words,
      open_finding_count: 0,
      rejection_code: null,
      rejection_params: null,
      supersedes_upload_id: supersedes,
      lineage_upload_id: prior ? prior.lineage_upload_id : id,
      created_at: now(),
      ...(this.additions.has(filename) ? { supports_additions: this.additions.get(filename) } : {}),
      _bytes: bytes,
      _reads: this.checkReads,
    };
    this.uploads.set(id, upload);
    return upload;
  }

  read(upload) {
    if (upload.status === "received" || upload.status === "checking") {
      upload._reads -= 1;
      upload.status = "checking";
      if (upload._reads <= 0) {
        const verdict = this.verdicts.get(upload.filename) ?? "accepted";
        upload.status = verdict;
        if (verdict === "rejected") upload.rejection_code = "unsupported_format";
        if (verdict === "accepted") {
          upload.open_finding_count = this.openFindings.get(upload.filename) ?? 0;
          this.onAccepted?.(upload);
        }
      }
    }
    return upload;
  }

  latestAccepted(lineage) {
    const versions = [...this.uploads.values()].filter((u) => u.lineage_upload_id === lineage && u.status === "accepted");
    return versions.at(-1) ?? null;
  }

  files(projectId) {
    const uploads = [...this.uploads.values()].filter((u) => u.project_id === projectId);
    const lineages = [...new Set(uploads.filter((u) => u.kind === "source_files" && u.status === "accepted").map((u) => u.lineage_upload_id))];
    const sources = lineages.map((lineage) => {
      const current = this.latestAccepted(lineage);
      const languages = [...this.series.entries()]
        .filter(([key]) => key.startsWith(`${lineage}|`))
        .map(([key, s]) => ({
          target_locale: key.split("|")[1],
          state: s.state,
          delivery_id: s.state === "delivered" || s.state === "in_progress" ? (s.deliveryId ?? null) : null,
          sample_delivery_id: null,
        }));
      return {
        lineage_upload_id: lineage,
        latest_upload_id: current.id,
        filename: current.filename,
        versions: uploads.filter((u) => u.lineage_upload_id === lineage && u.status === "accepted").length,
        current: this.view(current),
        languages,
      };
    });
    const offers = [];
    for (const [key, s] of this.series.entries()) {
      const [lineage, locale] = key.split("|");
      const newest = this.latestAccepted(lineage);
      if (!newest || s.state !== "delivered" || !s.uploadId || newest.id === s.uploadId) continue;
      if (newest.project_id !== projectId || this.suppressOffers.has(locale)) continue;
      offers.push({
        upload_id: newest.id,
        filename: newest.filename,
        target_locale: locale,
        delivery_line_id: s.seriesId,
        series_line_id: s.seriesId,
        base_run_id: s.baseRunId,
      });
    }
    return {
      target_locales: [...new Set(sources.flatMap((s) => s.languages.map((l) => l.target_locale)))],
      sources,
      update_offers: [...offers, ...this.extraOffers],
      checking: uploads.filter((u) => u.status === "received" || u.status === "checking").map((u) => this.view(u)),
      refused: uploads.filter((u) => u.status === "rejected").map((u) => this.view(u)),
      glossaries: this.active(projectId, "glossary").map((u) => this.view(u)),
      references: this.active(projectId, "reference_materials").map((u) => this.view(u)),
    };
  }

  /** The project's accepted uploads of `kind`: what an order attaches when its request names none. */
  active(projectId, kind) {
    return [...this.uploads.values()].filter((u) => u.project_id === projectId && u.kind === kind && u.status === "accepted");
  }

  /** The attachments an order takes, by the ids its request names or the project's active files. */
  attached(upload, choice) {
    const ids = (named, kind) => named ?? this.active(upload.project_id, kind).map((u) => u.id);
    return {
      glossary: ids(choice.glossary_upload_ids, "glossary"),
      references: ids(choice.reference_upload_ids, "reference_materials"),
    };
  }

  view(upload) {
    const { _bytes, _reads, ...rest } = upload;
    return rest;
  }

  /** One candidate of the plan, priced like the server: paid locales cost 1200 in full. Its
   * quote_id digests the facts it offers, never the request's spelling of them. */
  candidate(upload, choice, mode, update = null) {
    const paid = choice.target_locales.filter((l) => this.paidLocales.has(l));
    const subtotal = mode === "sample" ? 0 : paid.length * 1200;
    const scope = { kind: "text", unit: "source_word", entries: mode === "sample" && paid.length ? 1 : 2, total_entries: 2, source_quantity: upload.quantity ?? 1 };
    const lines = choice.target_locales.map((locale) => {
      const billable = mode !== "sample" && this.paidLocales.has(locale) ? scope.source_quantity : 0;
      return { target_locale: locale, quantity: scope.source_quantity, reused: 0, free: scope.source_quantity - billable, billable_quantity: billable, unit_price_minor: 3, rank: billable ? 1 : null, price_minor: billable ? 1200 : 0 };
    });
    const price = { currency: "usd", lines, reserve: mode === "sample" ? scope.source_quantity * 2 : 0, minimum_adjustment_minor: 0, subtotal_minor: subtotal };
    const facts = {
      upload: upload.id,
      targets: choice.target_locales,
      pages: choice.selected_pages ?? [],
      ...this.attached(upload, choice),
      update,
      mode,
      subtotal,
      version: this.quoteVersion ?? 0,
    };
    return { mode, quote_id: "q_" + sha(JSON.stringify(facts)).slice(0, 24), scope, price };
  }

  /** Each language's update of a request: `update` names one, `updates` one per target locale. */
  updatesOf(choice) {
    if (choice.updates) return choice.updates;
    return choice.update ? [{ ...choice.update, target_locale: choice.target_locales[0] }] : [];
  }

  /** The offer plan: an update, a choice when some locale is paid, else the whole file free. */
  planOf(upload, choice) {
    const base = { project_id: upload.project_id, upload_id: upload.id, revision: 0, country: this.country, allowance: { snapshot: "s", text: { limit: 3000, held: 0, used: 0, remaining: 3000 }, pages: { kind: "finite", policy: "verified", limit: 3, held: 0, used: 0, remaining: 3 } } };
    const asked = this.updatesOf(choice);
    if (asked.length) {
      // Quoted and ordered without the languages this version changes nothing in.
      const updates = asked.filter((u) => !this.unchangedLocales.has(u.target_locale));
      if (!updates.length) return { ...base, kind: "blocked", reason: "no_work", recovery: "replace_file" };
      const unchanged_targets = asked.map((u) => u.target_locale).filter((l) => this.unchangedLocales.has(l));
      choice = { ...choice, target_locales: updates.map((u) => u.target_locale) };
      const series = updates.map((u) => ({
        target_locale: u.target_locale,
        series_line_id: u.delivery_line_id,
        base_run_id: u.base_run_id ?? this.series.get(`${upload.lineage_upload_id}|${u.target_locale}`)?.baseRunId ?? null,
      }));
      const [{ series_line_id, base_run_id }] = series;
      const target = { action: updates[0].mode, series_line_id, base_run_id, series };
      const update = { ...this.candidate(upload, choice, "update", target), ...target, unchanged_targets };
      return { ...base, kind: "update_only", selected: "update", update };
    }
    const sample = this.candidate(upload, choice, "sample");
    if (!choice.target_locales.some((l) => this.paidLocales.has(l))) return { ...base, kind: "whole_free", selected: "sample", sample, purpose: "start" };
    return { ...base, kind: "choice", selected: "sample", sample, full: { ...this.candidate(upload, choice, "full"), restart_line_id: null } };
  }

  makeOrder(upload, locales, purpose, subtotal, update) {
    const order = {
      id: randomUUID(),
      project_id: upload.project_id,
      upload_id: upload.id,
      purpose,
      status: subtotal > 0 ? "awaiting_payment" : "active",
      currency: "usd",
      subtotal_minor: subtotal,
      target_locales: locales,
      payment_id: subtotal > 0 ? randomUUID() : null,
      payment_status: subtotal > 0 ? "awaiting_client" : null,
      requires_payment: subtotal > 0,
      checkout_url: null,
      replayed: false,
      allocation: subtotal > 0 ? { state: "none" } : { state: "held", kind: "char_unit", reserved: 2 },
      runs: [],
      _upload: upload,
      _update: update,
    };
    if (subtotal === 0) {
      for (const locale of locales) {
        const run = {
          id: randomUUID(),
          order_id: order.id,
          kind: purpose === "update" ? "update" : "translate",
          status: "queued",
          phase: null,
          steps_done: null,
          steps_total: null,
          target_locale: locale,
          cancel_requested: false,
          failure_code: null,
          created_at: now(),
          finished_at: null,
          delivery_id: null,
        };
        this.runs.set(run.id, run);
        order.runs.push(run);
        const key = `${upload.lineage_upload_id}|${locale}`;
        const prior = this.series.get(key) ?? {};
        this.series.set(key, { ...prior, state: "in_progress" });
      }
    }
    this.orders.set(order.id, order);
    return order;
  }

  /** An order with every run ended reads `completed` if any language delivered, else `cancelled`. */
  settle(order) {
    if (order.runs.length && order.runs.every((r) => ["succeeded", "failed", "cancelled"].includes(r.status))) {
      order.status = order.runs.some((r) => r.status === "succeeded") ? "completed" : "cancelled";
    }
  }

  finish(run) {
    if (run.status !== "queued" && run.status !== "running") return;
    const order = this.orders.get(run.order_id);
    const upload = order._upload;
    const key = `${upload.lineage_upload_id}|${run.target_locale}`;
    const prior = this.series.get(key) ?? {};
    if (this.failLocales.has(run.target_locale)) {
      run.status = "failed";
      run.failure_code = "engine_failed";
      run.finished_at = now();
      this.series.set(key, { ...prior, state: prior.deliveryId ? "delivered" : "ended" });
      this.settle(order);
      return;
    }
    const names = this.deliveryNames?.(upload, run.target_locale) ?? [
      upload.filename.replace(/(\.[^.]*)?$/, (ext) => `.${run.target_locale}${ext}`),
    ];
    const delivery = {
      id: randomUUID(),
      order_line_id: randomUUID(),
      series_line_id: prior.seriesId ?? randomUUID(),
      run_id: run.id,
      status: "delivered",
      has_exceptions: false,
      delivered_at: now(),
      project_id: upload.project_id,
      project_name: "Game",
      project_kind: "text",
      target_locale: run.target_locale,
      source_filename: upload.filename,
      version: 1,
      superseded_by_id: null,
      versions: [],
      quality: { has_exceptions: false, entries_total: 2, words_total: 6, words_clean: 6, page_count: null, lettered_page_count: null, clean_page_count: null },
      open_questions: 1,
      acknowledged: false,
      ack: null,
      expired: false,
      package_url: null,
      _files: names.map((name) => ({ name, bytes: Buffer.from(`${run.target_locale}: ${upload._bytes.toString("utf8")}`) })),
    };
    delivery.files = delivery._files.map((f) => ({
      name: f.name,
      byte_size: f.bytes.length,
      checksum: `sha256:${sha(f.bytes)}`,
      url: `/api/v1/deliveries/${delivery.id}/files/${encodeURIComponent(f.name)}`,
    }));
    this.deliveries.set(delivery.id, delivery);
    run.status = "succeeded";
    run.finished_at = now();
    run.delivery_id = delivery.id;
    this.series.set(key, {
      state: "delivered",
      seriesId: delivery.series_line_id,
      baseRunId: run.id,
      deliveryId: delivery.id,
      uploadId: upload.id,
    });
    this.settle(order);
  }

  orderView(order) {
    if (this.autoComplete) for (const run of order.runs) this.finish(run);
    const { _upload, _update, _attached, ...rest } = order;
    return { ...rest, runs: order.runs.map((r) => ({ ...r })) };
  }

  // --- HTTP ----------------------------------------------------------------------------------

  async handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, this.url);
    const record = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers };
    if ((req.headers["content-type"] ?? "").includes("application/json") && body.length) record.json = JSON.parse(body.toString("utf8"));
    if ((req.headers["content-type"] ?? "").includes("multipart/form-data")) {
      const form = await new Request(url, { method: "POST", headers: req.headers, body }).formData();
      const file = form.get("file");
      record.form = {
        fields: Object.fromEntries([...form.entries()].filter(([k]) => k !== "file")),
        filename: file?.name,
        bytes: file ? Buffer.from(await file.arrayBuffer()) : null,
      };
    }
    this.requests.push(record);
    const send = (status, payload, headers = {}) => {
      const isBuffer = Buffer.isBuffer(payload);
      if (!isBuffer) record.response = payload; // what the client was answered, for assertions
      res.writeHead(status, { "content-type": isBuffer ? "application/octet-stream" : "application/json", ...headers });
      res.end(isBuffer ? payload : JSON.stringify(payload));
    };
    const fail = this.failNext.find((f) => f.method === req.method && f.pattern.test(url.pathname) && f.times > 0);
    const failNow = () => {
      fail.times -= 1;
      if (fail.reset) return req.socket.destroy();
      if (fail.cut) {
        res.writeHead(200, { "content-type": "application/json", "content-length": "4096" });
        return res.write('{"partial": ', () => req.socket.destroy());
      }
      if (fail.raw !== undefined) {
        res.writeHead(fail.status, fail.headers ?? { "content-type": "text/html" });
        return res.end(fail.raw);
      }
      return send(fail.status, fail.body ?? { code: `http_${fail.status}`, params: {} }, fail.headers ?? {});
    };
    if (fail && !fail.after) return failNow();
    if (req.headers.authorization !== `Bearer ${this.key}`) {
      return send(401, { code: "invalid_api_key", params: {}, field: null }, { "www-authenticate": 'Bearer realm="sakyti"' });
    }
    try {
      const answer = await this.route(req.method, url.pathname, url.searchParams, record);
      if (fail) return failNow();
      if (!answer) return send(404, { code: "not_found", params: {}, field: null });
      return send(answer[0], answer[1]);
    } catch (error) {
      return send(500, { code: "fake_error", params: { message: String(error) } });
    }
  }

  async route(method, path, query, record) {
    let m;
    const err = (status, code, params = {}, field = null) => [status, { code, params, field }];
    if (method === "GET" && path === "/api/v1/whoami") {
      return [200, this.whoamiBody ?? {
        org_id: randomUUID(), org_name: "Studio", member_id: randomUUID(), email: "dev@example.test", role: "owner",
        key: { id: randomUUID(), name: "agent", prefix: "sk_live_abcdefgh", scopes: ["billing", "read", "write"], project_ids: null, expires_at: null },
        project_ids: null,
      }];
    }
    if (method === "GET" && path === "/api/v1/projects") return [200, [...this.projects.values()]];
    if (method === "POST" && path === "/api/v1/projects") {
      const { creation_key: key, name } = record.json;
      const asked = JSON.stringify(record.json);
      const prior = key ? this.creations.get(key) : undefined;
      if (prior) return prior.asked === asked ? [201, prior.project] : err(409, "creation_key_conflict", {}, "creation_key");
      const p = this.project(name);
      if (key) this.creations.set(key, { asked, project: p });
      return [201, p];
    }
    if ((m = path.match(/^\/api\/v1\/projects\/([^/]+)$/)) && method === "GET") {
      const p = this.projects.get(m[1]);
      if (!p) return null;
      const open = [...this.questions.values()].filter((q) => q.project_id === p.id && q.status === "waiting").length;
      return [200, { ...p, lifecycle: "in_progress", attention: { questions: open, payments: 0, failed_uploads: 0, findings: 0 }, languages: [] }];
    }
    if ((m = path.match(/^\/api\/v1\/projects\/([^/]+)\/files$/)) && method === "GET") {
      if (!this.projects.has(m[1])) return null;
      return [200, this.files(m[1])];
    }
    if ((m = path.match(/^\/api\/v1\/projects\/([^/]+)\/uploads$/)) && method === "POST") {
      if (!this.projects.has(m[1])) return null;
      const { fields, filename, bytes } = record.form;
      const supersedes = fields.supersedes_upload_id || null;
      const key = record.headers["idempotency-key"] ?? null;
      const fingerprint = JSON.stringify([m[1], filename, sha(bytes), supersedes, fields.kind, fields.rights_attested]);
      if (key && this.attempts.has(key)) {
        const prior = this.attempts.get(key);
        if (prior.fingerprint !== fingerprint) return err(409, "idempotency_conflict", {}, "idempotency_key");
        return [200, this.view(this.uploads.get(prior.uploadId))];
      }
      if (!bytes.length) return err(422, "empty_file", {}, "file");
      if (supersedes) {
        const prior = this.uploads.get(supersedes);
        if (!prior) return err(404, "not_found", {}, "supersedes_upload_id");
        const latest = this.latestAccepted(prior.lineage_upload_id);
        if (latest?.id !== supersedes) return err(409, "already_replaced", {}, "supersedes_upload_id");
      }
      const upload = this.newUpload(m[1], filename, bytes, fields.kind ?? "source_files", supersedes);
      if (key) this.attempts.set(key, { fingerprint, uploadId: upload.id });
      return [201, this.view(upload)];
    }
    if ((m = path.match(/^\/api\/v1\/uploads\/([^/]+)$/)) && method === "GET") {
      const u = this.uploads.get(m[1]);
      return u ? [200, this.view(this.read(u))] : null;
    }
    if ((m = path.match(/^\/api\/v1\/uploads\/([^/]+)\/findings$/)) && method === "GET") {
      const u = this.uploads.get(m[1]);
      return u ? [200, { upload: this.view(u), findings: [] }] : null;
    }
    if ((m = path.match(/^\/api\/v1\/uploads\/([^/]+)\/(quote|orders)$/)) && method === "POST") {
      const upload = this.uploads.get(m[1]);
      if (!upload) return null;
      const body = record.json;
      const start = body.start;
      const ordered = (s) => ({ mode: start.action, delivery_line_id: s.series_line_id, base_run_id: s.base_run_id });
      const choice = m[2] === "quote" ? body : { ...body, start: undefined };
      if (start?.mode === "update") {
        if (start.series) choice.updates = start.series.map((s) => ({ ...ordered(s), target_locale: s.target_locale }));
        else choice.update = ordered(start);
      }
      if (choice.update && choice.target_locales.length !== 1) return err(422, "update_single_locale", {}, "target_locales");
      const updates = this.updatesOf(choice);
      if (updates.length && updates.map((u) => u.target_locale).join() !== choice.target_locales.join()) {
        return err(422, "invalid_request", {}, "updates");
      }
      if (start?.series && (start.series[0].series_line_id !== start.series_line_id || start.series[0].base_run_id !== start.base_run_id)) {
        return err(422, "invalid_request", {}, "start.series");
      }
      for (const update of updates) {
        const s = this.series.get(`${upload.lineage_upload_id}|${update.target_locale}`);
        const offered = s && s.seriesId === update.delivery_line_id && s.state === "delivered";
        const extra = this.extraOffers.some((o) => o.delivery_line_id === update.delivery_line_id);
        if (!offered && !extra) return err(409, "revision_conflict");
        if (update.base_run_id && s && s.baseRunId !== update.base_run_id) return err(409, "revision_conflict");
        // One unpaid order at a time holds the file, in whatever language it is.
        const waiting = [...this.orders.values()].find((o) => o.upload_id === upload.id && o.status === "awaiting_payment");
        if (waiting && !this.startKeys.has(start?.start_key)) return err(409, "payment_pending");
      }
      if (m[2] === "quote") return [200, this.planOf(upload, choice)];
      const fingerprint = JSON.stringify({ ...body, start: { ...start, start_key: undefined }, upload: upload.id });
      const prior = this.startKeys.get(start.start_key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return err(409, "start_key_conflict", {}, "start_key");
        const earlier = this.orders.get(prior.orderId);
        if (this.checkoutFails && earlier.requires_payment) {
          return err(503, "stripe_unavailable", { order_id: earlier.id, payment_id: earlier.payment_id });
        }
        return [200, { ...this.orderView(earlier), replayed: true }];
      }
      if (upload.open_finding_count > 0 && start.allow_warnings !== true) {
        return err(409, "open_findings", { open_finding_count: upload.open_finding_count });
      }
      const plan = this.planOf(upload, choice);
      const named = { sample: plan.sample, full: plan.full, update: plan.update }[start.mode];
      if (!named || named.quote_id !== start.quote_id) return err(409, "quote_changed", { kind: plan.kind });
      const subtotal = named.price.subtotal_minor;
      const purpose = start.mode === "update" ? "update" : start.mode === "sample" && plan.kind === "choice" ? "sample" : "start";
      const order = this.makeOrder(upload, choice.target_locales, purpose, subtotal, updates.length ? updates : null);
      order._attached = this.attached(upload, choice);
      this.startKeys.set(start.start_key, { fingerprint, orderId: order.id });
      if (order.requires_payment && this.checkoutFails) {
        return err(503, "stripe_unavailable", { order_id: order.id, payment_id: order.payment_id });
      }
      const view = this.orderView(order);
      if (order.requires_payment) view.checkout_url = `https://checkout.stripe.com/c/pay/cs_test_${order.id.replace(/-/g, "")}`;
      return [201, view];
    }
    if ((m = path.match(/^\/api\/v1\/orders\/([^/]+)$/)) && method === "GET") {
      const o = this.orders.get(m[1]);
      return o ? [200, this.orderView(o)] : null;
    }
    if ((m = path.match(/^\/api\/v1\/orders\/([^/]+)\/checkout$/)) && method === "POST") {
      const o = this.orders.get(m[1]);
      if (!o) return null;
      if (!o.requires_payment) return err(409, "order_already_authorized");
      return [200, { ...this.orderView(o), checkout_url: `https://checkout.stripe.com/c/pay/cs_test_again_${o.id.slice(0, 8)}` }];
    }
    if ((m = path.match(/^\/api\/v1\/runs\/([^/]+)$/)) && method === "GET") {
      const r = this.runs.get(m[1]);
      if (!r) return null;
      if (this.autoComplete) this.finish(r);
      return [200, { ...r }];
    }
    if (method === "GET" && path === "/api/v1/clarifications") {
      const status = query.get("status") ?? "open";
      const wanted = status === "open" ? ["waiting"] : status === "resolved" ? ["answered", "defaulted"] : ["waiting", "answered", "defaulted"];
      const projectId = query.get("project_id");
      const rows = [...this.questions.values()]
        .filter((q) => wanted.includes(q.status) && (!projectId || q.project_id === projectId))
        .slice(0, Number(query.get("limit") ?? 100));
      return [200, rows.map(({ rows: _r, answer_note: _n, answered_by_me: _a, delivery_id: _d, rework: _w, can_answer: _c, ...summary }) => summary)];
    }
    if ((m = path.match(/^\/api\/v1\/clarifications\/([^/]+)$/)) && method === "GET") {
      const q = this.questions.get(m[1]);
      return q ? [200, q] : null;
    }
    if ((m = path.match(/^\/api\/v1\/clarifications\/([^/]+)\/answer$/)) && method === "POST") {
      const q = this.questions.get(m[1]);
      if (!q) return null;
      if (this.answerConflict) return err(409, this.answerConflict);
      if (q.status !== "waiting") return err(409, "already_answered");
      const body = record.json;
      if (body.option != null && !q.options.includes(body.option)) return err(422, "select_current_option", {}, "option");
      if (body.option == null && !(body.note ?? "").trim()) return err(422, "other_note_required", {}, "note");
      q.status = "answered";
      q.answered_option = body.option ?? null;
      q.answer_note = body.note?.trim() ? body.note : null;
      q.can_answer = false;
      const changed = q.answered_option !== q.default_option || q.answer_note !== null;
      return [200, { question_id: q.id, status: "answered", rework_run_id: q.delivery_id && changed ? randomUUID() : null }];
    }
    if ((m = path.match(/^\/api\/v1\/deliveries\/([^/]+)$/)) && method === "GET") {
      const d = this.deliveries.get(m[1]);
      if (!d) return null;
      const { _files, ...rest } = d;
      return [200, rest];
    }
    if ((m = path.match(/^\/api\/v1\/deliveries\/([^/]+)\/report$/)) && method === "GET") {
      const d = this.deliveries.get(m[1]);
      if (!d) return null;
      return [200, {
        kind: "text", strings_total: 2, strings_delivered: 2, issues: {}, resolution: {},
        glossary_conflicts: 0, checks: [{ code: "file_rebuilt", ok: true, done: null, total: null }],
      }];
    }
    if ((m = path.match(/^\/api\/v1\/deliveries\/([^/]+)\/files\/(.+)$/)) && method === "GET") {
      const d = this.deliveries.get(m[1]);
      if (!d) return null;
      if (d.expired) return err(410, "content_expired");
      const name = decodeURIComponent(m[2]);
      const file = d._files.find((f) => f.name === name);
      return file ? [200, this.corruptFiles ? Buffer.concat([file.bytes, Buffer.from("x")]) : file.bytes] : null;
    }
    return null;
  }

  // --- assertions helpers --------------------------------------------------------------------

  sent(method, pattern) {
    return this.requests.filter((r) => r.method === method && pattern.test(r.path));
  }
}

export async function startFake(key = `sk_live_${"k".repeat(43)}`) {
  const fake = new FakeSakyti();
  fake.key = key;
  await fake.start();
  return fake;
}
