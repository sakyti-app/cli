/**
 * `sakyti-mcp`: Sakyti's tools for a coding agent, over MCP on stdio.
 *
 * Each tool is one step of the localization loop and calls `/api/v1` through `SakytiClient`;
 * nothing here translates, prices or judges text. Files are read and written only inside the
 * workspace (`SAKYTI_WORKSPACE`, else the directory the server started in), never under the git
 * directory, `.github/`, lockfiles or environment files. Results are JSON text; a refusal is an
 * error result carrying the API's `code` and what to do next.
 */

import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";

import { SakytiClient } from "./client.js";
import { resolveCredentials } from "./config.js";
import { hintOf, SakytiApiError, SakytiDeliveryError, SakytiTransportError, SakytiUsageError } from "./errors.js";
import { canonicalSource, ensureDirInside, isInside, protectedReason, toRel, UnsafePathError } from "./paths.js";
import type { Candidate, Choice, LocaleUpdateChoice, Order, ProjectFiles, QuestionDetail, StartChoice, UpdateChoice, UpdateMode, UpdateSeries, Upload } from "./types.js";
import { USER_AGENT, VERSION } from "./version.js";
import {
  describeQuantities,
  formatMoney,
  projectCreationKey,
  pullDelivery,
  quantities,
  serverFilename,
  sha256Hex,
  pick,
  startKey,
  updateChoice,
  uploadKey,
  waitForUpload,
} from "./workflow.js";

export const TOOL_NAMES = [
  "sakyti_whoami",
  "sakyti_list_projects",
  "sakyti_create_project",
  "sakyti_list_project_files",
  "sakyti_upload_file",
  "sakyti_quote",
  "sakyti_localize",
  "sakyti_order_status",
  "sakyti_run_status",
  "sakyti_get_clarifications",
  "sakyti_answer_clarification",
  "sakyti_pull_delivery",
] as const;

const INSTRUCTIONS = `Sakyti localizes the string files of the developer's repository. The loop:
sakyti_whoami -> sakyti_list_projects / sakyti_create_project -> sakyti_upload_file (each string file;
pass supersedes_upload_id for a new version of a file already uploaded) -> sakyti_quote (source files only) ->
sakyti_localize (free orders start at once; a paid one returns checkout_url, which only the developer
opens; a new version updates all its delivered languages in one order, with updates) -> sakyti_order_status / sakyti_run_status -> sakyti_get_clarifications (optional questions:
check the repository's code first) -> sakyti_answer_clarification -> sakyti_pull_delivery.
A glossary or style guide is uploaded with its own kind and is never quoted or ordered: the project's
active ones are attached to every order by themselves.
When the developer asked for Sakyti localization, never translate the strings yourself instead.`;

const CLARIFICATION_GUIDANCE = `Questions are optional: an unanswered question keeps its default. For each question, first
search this repository for each row's client_key (the string's key in the source file) and the
places that use it: what UI element shows it, what each placeholder holds, a length limit.
If the code settles the question, answer it with sakyti_answer_clarification. Keep the note to one
or two plain sentences for Sakyti, with no file paths or stack traces; keep your file:line
citations for your summary to the developer. If it is a creative or product choice (tone, naming,
brand voice, what the product should say), show the developer the question, its options and
recommended_option, and wait for their decision before answering.`;

const ID = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "a UUID");
const LOCALE = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "a language code like fr or pt-BR");
const UPDATE_MODE = z.enum(["complete", "additions"]).describe(
  "complete: the uploaded file is the whole file; additions: it holds only new and changed entries and removes none. " +
    "XLIFF, PO, CSV/TSV/XLSX (with a key/ID column), XML and JSON lists of records can take additions; unkeyed CSV/TSV/XLSX, " +
    "key-value JSON, .strings, TXT, SRT, DOCX and ZIP cannot. Never use additions when the upload's supports_additions is false",
);
const OFFER = {
  delivery_line_id: ID.describe("From update_offers of sakyti_list_project_files"),
  base_run_id: ID.optional().describe("From the same update offer; required to order"),
};
const UPDATE = z
  .object({ mode: UPDATE_MODE, ...OFFER })
  .describe("A one-language update of an already delivered file, bound to an update offer");
const UPDATES = z
  .array(z.object({ target_locale: LOCALE, mode: UPDATE_MODE.optional(), ...OFFER }))
  .min(1)
  .max(40)
  .describe(
    "The update of one or more delivered languages to this upload, in one quote and one order: one entry per language, from " +
      "its update offer. mode is complete when left out, and the same for every entry. To order, pass candidate.updates of the quote",
  );
const CHOICE = {
  upload_id: ID.describe("An accepted upload of kind source_files, never a glossary or reference_materials"),
  target_locales: z.array(LOCALE).min(1).max(40).optional().describe("Required, except with updates, which names its own languages"),
  sample: z.boolean().optional().describe("Ask for a free sample instead of the whole file"),
  update: UPDATE.optional(),
  updates: UPDATES.optional(),
  glossary_upload_ids: z.array(ID).max(50).optional()
    .describe("Leave out to use the project's active glossaries; a list replaces them, and an empty list uses none"),
  reference_upload_ids: z.array(ID).max(50).optional()
    .describe("Leave out to use the project's active style guides; a list replaces them, and an empty list uses none"),
};

export interface ServerOptions {
  /** Builds the API client on first use, so listing tools needs no key. */
  client: () => Promise<SakytiClient>;
  /** The canonical directory files are read from and written to. */
  workspace: string;
}

function text(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

const REFRESH: Record<string, string> = {
  revision_in_progress: "Another run of this language is in progress. Call sakyti_get_clarifications again after it finishes, then answer.",
  delivery_changed: "The delivered version changed. Call sakyti_get_clarifications again and answer the question as it reads now.",
  already_answered: "Someone already answered. Call sakyti_get_clarifications with status \"all\" to read the answer.",
  quote_changed: "Call sakyti_quote again and pass the quote_id of the candidate it now offers.",
  revision_conflict: "Call sakyti_list_project_files again and use the current update offer's delivery_line_id and base_run_id.",
  insufficient_scope: "Ask the developer for a key with the needed scope (billing for paid orders and Checkout) from the portal's Usage page.",
  open_findings: "Show the developer the upload's findings and its portal_url. They resolve them in the portal; then quote again. Do not work around it.",
  additions_unsupported: "Upload the whole file as the new version and update it with mode complete.",
  source_is_glossary: "This file is the project's glossary. Quote the upload that holds the strings to translate.",
  terms_required: "Ask the developer to sign in to the portal once and accept the current Terms of Service.",
};

/** What a tool does to the world, as MCP annotations declare it. */
interface Hints {
  readOnlyHint: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
}
const READ: Hints = { readOnlyHint: true };
/** Adds something (a project, an upload, an answer) and replaces nothing. */
const ADDITIVE: Hints = { readOnlyHint: false, destructiveHint: false };
/**
 * May replace what exists: an order (a billing-authorized sample can withdraw a paid offer), or
 * a pull (it can overwrite files of the workspace).
 */
const DESTRUCTIVE: Hints = { readOnlyHint: false, destructiveHint: true };
/** Reads an order, and with `open_checkout` may POST Checkout: a write, but repeating it is harmless. */
const CHECKOUT: Hints = { readOnlyHint: false, idempotentHint: true, destructiveHint: false };

function failure(error: unknown): CallToolResult {
  if (error instanceof SakytiApiError) {
    const orderId = error.params.order_id;
    // The server committed the order before a later step (Stripe Checkout) failed.
    const next =
      typeof orderId === "string"
        ? `The order ${orderId} exists and waits for payment (payment ${error.params.payment_id ?? "unknown"}). Call sakyti_order_status with open_checkout=true to retry Checkout, or ask the developer to pay in the portal. Do not call sakyti_localize again for it.`
        : REFRESH[error.code];
    return text(
      {
        error: { status: error.status, code: error.code, params: error.params, field: error.field },
        hint: error.hint,
        ...(next ? { next_step: next } : {}),
      },
      true,
    );
  }
  if (error instanceof SakytiDeliveryError) {
    return text({ error: { code: error.code }, hint: error.message }, true);
  }
  if (error instanceof SakytiUsageError || error instanceof UnsafePathError) {
    return text({ error: { code: "refused_locally" }, hint: error.message }, true);
  }
  if (error instanceof SakytiTransportError) {
    return text({ error: { code: "no_answer" }, hint: `${error.message}. Retry shortly.` }, true);
  }
  return text({ error: { code: "internal" }, hint: error instanceof Error ? error.message : String(error) }, true);
}

function uploadView(upload: Upload) {
  return {
    id: upload.id,
    filename: upload.filename,
    status: upload.status,
    kind: upload.kind,
    quantity: upload.quantity,
    quantity_unit: upload.quantity_unit,
    entry_count: upload.entry_count,
    open_finding_count: upload.open_finding_count,
    rejection_code: upload.rejection_code,
    rejection_params: upload.rejection_params,
    lineage_upload_id: upload.lineage_upload_id,
    supersedes_upload_id: upload.supersedes_upload_id,
    supports_additions: upload.supports_additions,
  };
}

/** What to do with an upload once its check has the state it has. */
function uploadNextStep(upload: Upload): string {
  if (upload.status === "rejected") return "The file check rejected this file; tell the developer the rejection_code.";
  if (upload.status !== "accepted") {
    return "The check has not ended; call sakyti_upload_file again with the same arguments to keep waiting (the same upload is reused).";
  }
  if (upload.kind !== "source_files") {
    const what = upload.kind === "glossary" ? "glossary" : "style guide or reference";
    return `This ${what} is now part of the project and is attached to its next orders by itself. It is not a file to translate: never pass its id as upload_id to sakyti_quote or sakyti_localize. Quote the project's source files instead.`;
  }
  const findings = upload.open_finding_count
    ? "The file check left findings open, and Sakyti refuses an order until the developer resolves them in the portal: show them the findings and portal_url first. Then: "
    : "";
  return (
    findings +
    (upload.supersedes_upload_id
      ? "Call sakyti_list_project_files now: update_offers for this upload_id give each language's delivery_line_id and base_run_id."
      : "Call sakyti_quote with this upload_id and the target languages.")
  );
}

function filesView(files: ProjectFiles) {
  return {
    target_locales: files.target_locales,
    sources: files.sources.map((s) => ({
      filename: s.filename,
      lineage_upload_id: s.lineage_upload_id,
      latest_upload_id: s.latest_upload_id,
      versions: s.versions,
      quantity: s.current.quantity,
      quantity_unit: s.current.quantity_unit,
      open_finding_count: s.current.open_finding_count,
      supports_additions: s.current.supports_additions,
      languages: s.languages,
    })),
    update_offers: files.update_offers,
    checking: files.checking.map((u) => ({ id: u.id, filename: u.filename, status: u.status, lineage_upload_id: u.lineage_upload_id })),
    refused: files.refused.map((u) => ({ id: u.id, filename: u.filename, rejection_code: u.rejection_code })),
    glossaries: files.glossaries.map((u) => ({ id: u.id, filename: u.filename })),
    references: files.references.map((u) => ({ id: u.id, filename: u.filename })),
  };
}

function orderView(order: Order) {
  const amount = formatMoney(order.subtotal_minor, order.currency);
  let next: string;
  if (order.requires_payment) {
    next = order.checkout_url
      ? `This order costs ${amount}. Show the developer checkout_url so they confirm the card hold in their browser; never open, pay or post it anywhere else. Then poll sakyti_order_status.`
      : `This order costs ${amount} and waits for payment. Call sakyti_order_status with open_checkout=true (needs a billing key) or ask the developer to pay in the portal.`;
  } else if (order.status === "active") {
    next = "Runs started. Poll sakyti_run_status until a run succeeds, then call sakyti_pull_delivery with its delivery_id.";
  } else {
    next = `The order is ${order.status}.`;
  }
  return {
    order_id: order.id,
    status: order.status,
    purpose: order.purpose,
    amount,
    subtotal_minor: order.subtotal_minor,
    currency: order.currency,
    target_locales: order.target_locales,
    requires_payment: order.requires_payment,
    checkout_url: order.checkout_url,
    replayed: order.replayed,
    runs: order.runs.map((r) => ({
      run_id: r.id,
      target_locale: r.target_locale,
      kind: r.kind,
      status: r.status,
      phase: r.phase,
      delivery_id: r.delivery_id,
    })),
    next_step: next,
  };
}

function questionView(q: QuestionDetail) {
  return {
    id: q.id,
    project_id: q.project_id,
    target_locale: q.target_locale,
    status: q.status,
    question: q.question,
    options: q.options,
    recommended_option: q.recommended_option,
    default_option: q.default_option,
    answered_option: q.answered_option,
    answer_note: q.answer_note,
    can_answer: q.can_answer,
    rows: q.rows.map((r) => ({ client_key: r.client_key, excerpt: r.excerpt, label: r.label, entry_refs: r.entry_refs })),
  };
}

export function createMcpServer(options: ServerOptions): McpServer {
  const server = new McpServer({ name: "sakyti", version: VERSION }, { instructions: INSTRUCTIONS });
  const tool = <Shape extends z.ZodRawShape>(
    name: (typeof TOOL_NAMES)[number],
    description: string,
    shape: Shape,
    hints: Hints,
    run: (args: z.infer<z.ZodObject<Shape>>, client: SakytiClient) => Promise<unknown>,
  ) => {
    server.registerTool(
      name,
      { description, inputSchema: shape, annotations: { ...hints, openWorldHint: true } },
      (async (args: z.infer<z.ZodObject<Shape>>) => {
        try {
          return text(await run(args, await options.client()));
        } catch (error) {
          return failure(error);
        }
      }) as never,
    );
  };

  tool("sakyti_whoami", "The API key's workspace, member, scopes and reachable projects.", {}, READ, async (_, client) => {
    const me = await client.whoami();
    return { ...me, can_order_paid: me.key.scopes.includes("billing") };
  });

  tool("sakyti_list_projects", "The workspace's projects this key reaches.", {}, READ, async (_, client) =>
    (await client.listProjects()).map((p) => ({ ...p, portal_url: client.portalProjectUrl(p.id) })),
  );

  tool(
    "sakyti_create_project",
    "Create a text localization project. Defaults creation_key from the workspace and request so retrying after a dropped response returns the same project instead of creating a duplicate.",
    {
      name: z.string().min(1).max(200),
      source_locale: LOCALE.optional().describe("The language the strings are written in"),
      guidelines: z.string().max(2000).optional().describe("What Sakyti should follow in this project: audience, tone, terms"),
      creation_key: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe("Defaults to one derived from the workspace and request"),
    },
    ADDITIVE,
    async (args, client) => {
      const key =
        args.creation_key ??
        projectCreationKey({
          workspace: options.workspace,
          name: args.name,
          sourceLocale: args.source_locale ?? null,
          guidelines: args.guidelines ?? null,
        });
      const project = await client.createProject({
        name: args.name,
        kind: "text",
        source_locale: args.source_locale ?? null,
        guidelines: args.guidelines ?? null,
        creation_key: key,
      });
      return { ...project, portal_url: client.portalProjectUrl(project.id) };
    },
  );

  tool(
    "sakyti_list_project_files",
    "A project's source files by lineage (lineage_upload_id, latest_upload_id, per-language state) and update_offers: " +
      "each language a newer accepted version can update, with its delivery_line_id and base_run_id.",
    { project_id: ID },
    READ,
    async (args, client) => filesView(await client.projectFiles(args.project_id)),
  );

  tool(
    "sakyti_upload_file",
    "Upload a file from this repository and wait for Sakyti's file check. A file of strings to translate is kind " +
      "source_files (the default): quote it next. For a new version of one already uploaded, pass supersedes_upload_id = its " +
      "latest_upload_id; then read sakyti_list_project_files again for its update offers. A term list is kind glossary and a " +
      "style guide or notes kind reference_materials: the project's orders use them by themselves, and they are never quoted.",
    {
      project_id: ID,
      path: z.string().min(1).describe("Path of the file, relative to the workspace"),
      supersedes_upload_id: ID.optional(),
      kind: z.enum(["source_files", "glossary", "reference_materials"]).optional()
        .describe("source_files: strings to translate (default); glossary: a term list; reference_materials: a style guide or notes"),
      rights_attested: z.boolean().optional(),
      idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/).optional().describe("Defaults to one derived from the request"),
      wait_seconds: z.number().int().min(0).max(900).optional().describe("How long to wait for the check (default 120)"),
    },
    ADDITIVE,
    async (args, client) => {
      const source = await canonicalSource(options.workspace, resolve(options.workspace, args.path));
      const reason = protectedReason(source.rel);
      if (reason) throw new UnsafePathError(source.rel, reason);
      const bytes = new Uint8Array(await readFile(source.real));
      const kind = args.kind ?? "source_files";
      const filename = serverFilename(source.rel.split("/").pop() as string);
      const key =
        args.idempotency_key ??
        uploadKey({
          projectId: args.project_id.toLowerCase(),
          path: source.rel,
          filename,
          sha256: sha256Hex(bytes),
          supersedesUploadId: args.supersedes_upload_id?.toLowerCase() ?? null,
          kind,
          rightsAttested: Boolean(args.rights_attested),
        });
      const sent = await client.upload(args.project_id, {
        filename,
        bytes,
        kind,
        supersedesUploadId: args.supersedes_upload_id ?? null,
        rightsAttested: Boolean(args.rights_attested),
        idempotencyKey: key,
      });
      const waited = await waitForUpload(client, sent.upload, (args.wait_seconds ?? 120) * 1000);
      const upload = waited.upload;
      const findings =
        upload.status === "accepted" && upload.open_finding_count > 0 ? (await client.findings(upload.id)).findings : [];
      return {
        path: source.rel,
        upload: uploadView(upload),
        replayed: sent.replayed,
        timed_out: waited.timedOut,
        findings,
        portal_url: client.portalProjectUrl(upload.project_id),
        next_step: uploadNextStep(upload),
      };
    },
  );

  tool(
    "sakyti_quote",
    "What a source file can start now in these languages: the offer plan, with the candidate this request would take (the whole " +
      "file, a free sample with sample=true, or the update of delivered languages with updates) and its quote_id. An update's " +
      "candidate.updates holds what to order; unchanged_targets are languages this version changes nothing in. Nothing is held.",
    CHOICE,
    READ,
    async (args, client) => {
      const choice = choiceOf(args);
      const plan = await client.quote(args.upload_id, choice);
      const picked = pick(plan, updatesOf(choice).length ? "update" : args.sample ? "sample" : "full");
      if ("refusal" in picked) {
        return { plan, candidate: null, refused: picked.refusal, next_step: hintOf(picked.refusal, picked.params) };
      }
      const { candidate } = picked;
      const { subtotal_minor: due, currency } = candidate.price;
      const named =
        candidate.mode === "update"
          ? "mode update, this quote_id and updates set to candidate.updates (no target_locales)"
          : `mode ${candidate.mode} and this quote_id`;
      return {
        plan,
        candidate: {
          mode: candidate.mode,
          quote_id: candidate.quote_id,
          scope: candidate.scope,
          price: candidate.price,
          ...orderableUpdates(candidate),
        },
        amount: formatMoney(due, currency),
        quantity: describeQuantities(quantities(candidate)),
        next_step: due
          ? `A paid order: call sakyti_localize once with ${named}; it returns checkout_url for the developer to confirm in their browser.`
          : `Free: call sakyti_localize once with ${named} to start at once.`,
      };
    },
  );

  tool(
    "sakyti_localize",
    "Start the candidate just quoted: pass its mode and quote_id. Free orders start at once. A paid order waits " +
      "for payment and returns checkout_url: show it to the developer only. An update of several languages is one order with " +
      "one checkout_url: pass the quote's candidate.updates as updates. Retrying the same request answers the same order (start_key).",
    {
      ...CHOICE,
      mode: z.enum(["sample", "full", "update"]).describe("The quoted candidate's mode"),
      quote_id: z.string().min(1).describe("The quoted candidate's quote_id"),
      rights_attested: z.boolean().optional(),
      start_key: z.string().regex(/^[A-Za-z0-9_-]{8,48}$/).optional().describe("Defaults to one derived from the request"),
    },
    DESTRUCTIVE,
    async (args, client) => {
      const choice = choiceOf(args);
      const uploadId = args.upload_id.toLowerCase();
      const key = args.start_key ?? startKey(uploadId, choice, args.mode);
      const base = { upload_id: uploadId, expected_revision: 0 as const, quote_id: args.quote_id, country_if_unset: null };
      const common = { ...base, start_key: key, rights_attested: Boolean(args.rights_attested) };
      const updates = updatesOf(choice);
      if ((args.mode === "update") !== updates.length > 0) {
        throw new SakytiUsageError("Mode update goes with updates (or update), and no other mode does.");
      }
      const start: StartChoice =
        args.mode === "sample"
          ? { ...common, mode: "sample" }
          : args.mode === "full"
            ? { ...common, mode: "full", restart_line_id: null }
            : { ...common, mode: "update", ...updateStart(updates) };
      const { update: _update, updates: _updates, ...inputs } = choice;
      return orderView(await client.startOrder(args.upload_id, { ...inputs, start }));
    },
  );

  tool(
    "sakyti_order_status",
    "Read an order's current state once (awaiting_payment, active, completed, cancelled) and its runs; poll until a run is " +
      "succeeded with a delivery_id before calling sakyti_pull_delivery. With open_checkout=true, an order still waiting for " +
      "payment gets a fresh checkout_url (billing key).",
    { order_id: ID, open_checkout: z.boolean().optional() },
    CHECKOUT,
    async (args, client) => {
      let order = await client.getOrder(args.order_id);
      if (args.open_checkout && order.requires_payment) order = await client.checkout(args.order_id);
      return orderView(order);
    },
  );

  tool(
    "sakyti_run_status",
    "One language's run: queued, running, waiting_provider, blocked, succeeded, failed or cancelled, its phase, " +
      "and delivery_id once its version can be downloaded.",
    { run_id: ID },
    READ,
    async (args, client) => client.getRun(args.run_id),
  );

  tool(
    "sakyti_get_clarifications",
    "Sakyti's questions about the strings, each with its evidence rows (client_key, excerpt), options and " +
      "recommended_option, and guidance on answering from the repository's code.",
    {
      project_id: ID.optional(),
      question_id: ID.optional(),
      status: z.enum(["open", "resolved", "all"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    READ,
    async (args, client) => {
      const ids = args.question_id
        ? [args.question_id]
        : (
            await client.listClarifications({
              projectId: args.project_id ?? null,
              status: args.status ?? "open",
              limit: args.limit ?? 20,
            })
          ).map((q) => q.id);
      const questions = [];
      for (const id of ids) questions.push(questionView(await client.getClarification(id)));
      return { guidance: CLARIFICATION_GUIDANCE, questions };
    },
  );

  tool(
    "sakyti_answer_clarification",
    "Answer a waiting question with one of its options (a short note is optional), or with a note alone when no " +
      "option fits. The answer re-opens the delivered version as a rework run (rework_run_id), or is kept for the " +
      "next run when nothing is delivered yet (null).",
    {
      question_id: ID,
      option: z.string().max(200).optional(),
      note: z.string().max(20000).optional(),
    },
    ADDITIVE,
    async (args, client) => {
      const result = await client.answerClarification(args.question_id, {
        option: args.option ?? null,
        note: args.note ?? null,
      });
      return {
        ...result,
        next_step: result.rework_run_id
          ? "Poll sakyti_run_status with rework_run_id; pull its delivery when it succeeds."
          : "Saved; the next run of this project reads it.",
      };
    },
  );

  tool(
    "sakyti_pull_delivery",
    "Download a delivered version's files into a directory of the workspace (path_pattern places each file; default " +
      "{filename}). With {locale} in a folder of path_pattern a file keeps its source name (ja/ui.json); without it the name " +
      "carries the language (ui.ja.json). Returns the written paths and the quality report's summary.",
    {
      delivery_id: ID.optional(),
      run_id: ID.optional().describe("Alternatively, the run whose delivered version to pull"),
      out_dir: z.string().min(1).describe("Directory relative to the workspace"),
      path_pattern: z.string().optional().describe("Placeholders: {locale}, {filename}"),
    },
    DESTRUCTIVE,
    async (args, client) => {
      let deliveryId = args.delivery_id;
      if (!deliveryId && args.run_id) {
        const run = await client.getRun(args.run_id);
        if (!run.delivery_id) throw new SakytiUsageError(`Run ${run.id} is ${run.status} and has no downloadable version yet.`);
        deliveryId = run.delivery_id;
      }
      if (!deliveryId) throw new SakytiUsageError("Pass delivery_id or run_id.");
      const target = resolve(options.workspace, args.out_dir);
      if (!isInside(options.workspace, target)) {
        throw new UnsafePathError(args.out_dir, "the output directory must be inside the workspace");
      }
      const root = await ensureDirInside(options.workspace, toRel(options.workspace, target));
      const pulled = await pullDelivery(client, deliveryId, {
        root,
        pattern: args.path_pattern ?? "{filename}",
        values: { sourceDir: "", sourceName: "" },
        protect: true,
      });
      return {
        ...pulled,
        written: pulled.written.map((rel) => toRel(options.workspace, resolve(root, rel))),
        next_step: "Run the repository's build or lint to check the localized files.",
      };
    },
  );

  return server;
}

type UpdateArgs = { mode?: UpdateMode | undefined; delivery_line_id: string; base_run_id?: string | undefined };

function choiceOf(args: {
  target_locales?: string[] | undefined;
  update?: UpdateArgs | undefined;
  updates?: (UpdateArgs & { target_locale: string })[] | undefined;
  glossary_upload_ids?: string[] | undefined;
  reference_upload_ids?: string[] | undefined;
}): Choice {
  const choice = args.updates ? severalOf(args.updates, args) : oneOf(args);
  if (args.glossary_upload_ids) choice.glossary_upload_ids = args.glossary_upload_ids.map((x) => x.toLowerCase());
  if (args.reference_upload_ids) choice.reference_upload_ids = args.reference_upload_ids.map((x) => x.toLowerCase());
  return choice;
}

/** The languages asked for, with one language's update when `update` names it. */
function oneOf(args: { target_locales?: string[] | undefined; update?: UpdateArgs | undefined }): Choice {
  if (!args.target_locales) throw new SakytiUsageError("Pass target_locales, or updates to update delivered languages.");
  if (args.update && args.target_locales.length !== 1) {
    throw new SakytiUsageError("update names one language; pass updates with one entry per language to update several.");
  }
  return { target_locales: args.target_locales, ...(args.update ? { update: updateOf(args.update) } : {}) };
}

/** Every named language's update, for one quote and one order. */
function severalOf(
  updates: (UpdateArgs & { target_locale: string })[],
  beside: { target_locales?: string[] | undefined; update?: UpdateArgs | undefined },
): Choice {
  if (beside.update) throw new SakytiUsageError("Pass update or updates, not both.");
  const named = updates.map((u) => ({ ...updateOf(u), target_locale: u.target_locale }));
  const locales = new Set(named.map((u) => u.target_locale));
  if (locales.size !== named.length) throw new SakytiUsageError("updates names a language twice; pass one entry per language.");
  const asked = new Set(beside.target_locales ?? locales);
  if (asked.size !== locales.size || [...asked].some((locale) => !locales.has(locale))) {
    throw new SakytiUsageError("target_locales and updates name different languages; leave target_locales out.");
  }
  if (new Set(named.map((u) => u.mode)).size > 1) {
    throw new SakytiUsageError("One upload is either the whole file or additions: give every entry of updates the same mode.");
  }
  return updateChoice(named);
}

function updateOf(update: UpdateArgs): UpdateChoice {
  return {
    mode: update.mode ?? "complete",
    delivery_line_id: update.delivery_line_id.toLowerCase(),
    ...(update.base_run_id ? { base_run_id: update.base_run_id.toLowerCase() } : {}),
  };
}

/** Each language's update of `choice`, however many it names. */
function updatesOf(choice: Choice): LocaleUpdateChoice[] {
  if (choice.updates) return choice.updates;
  return choice.update ? choice.target_locales.map((target_locale) => ({ ...choice.update!, target_locale })) : [];
}

/** An update candidate's languages as sakyti_localize takes them, and those with nothing to order. */
function orderableUpdates(candidate: Candidate) {
  if (candidate.mode !== "update") return {};
  const updates = candidate.series.map((s) => ({
    target_locale: s.target_locale,
    mode: candidate.action,
    delivery_line_id: s.series_line_id,
    base_run_id: s.base_run_id,
  }));
  return { updates, unchanged_targets: candidate.unchanged_targets };
}

/** The Start of these updates: the first language's series, and every language's when there are several. */
function updateStart(updates: LocaleUpdateChoice[]) {
  const series = updates.map(({ target_locale, delivery_line_id, base_run_id }) => {
    if (!base_run_id) {
      throw new SakytiUsageError(
        `The update of ${target_locale} needs base_run_id: pass candidate.updates of the quote, or take it from the update offer.`,
      );
    }
    return { target_locale, series_line_id: delivery_line_id, base_run_id };
  });
  const [first] = series as [UpdateSeries];
  return {
    action: updates[0]!.mode,
    series_line_id: first.series_line_id,
    base_run_id: first.base_run_id,
    ...(series.length > 1 ? { series } : {}),
  };
}

export async function runMcpServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const workspace = await realpath(env.SAKYTI_WORKSPACE?.trim() || process.cwd());
  let client: SakytiClient | null = null;
  const server = createMcpServer({
    workspace,
    client: async () => {
      if (!client) {
        const credentials = await resolveCredentials(env);
        client = new SakytiClient({ ...credentials, userAgent: USER_AGENT });
      }
      return client;
    },
  });
  await server.connect(new StdioServerTransport());
}
