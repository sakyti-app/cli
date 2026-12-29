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
import { checkoutRecovery, hintOf, SakytiApiError, SakytiDeliveryError, SakytiTransportError, SakytiUsageError } from "./errors.js";
import { canonicalSource, ensureDirInside, isInside, protectedReason, toRel, UnsafePathError } from "./paths.js";
import { TERMINAL_RUN_STATES } from "./types.js";
import type { Candidate, Choice, LocaleUpdateChoice, Order, ProjectFiles, QuestionDetail, StartChoice, UpdateChoice, UpdateMode, UpdateSeries, Upload } from "./types.js";
import { USER_AGENT, VERSION } from "./version.js";
import {
  checkPattern,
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

type ToolName = (typeof TOOL_NAMES)[number];

const INSTRUCTIONS = `Sakyti localizes the string files of the developer's repository.
Use sakyti_whoami if identity or permissions are unclear. Reuse a known project_id or the one in .sakyti.json.
Use sakyti_list_projects to find an existing project or sakyti_create_project for a requested new one.
Reuse accepted uploads for unchanged files. Upload new or changed files with sakyti_upload_file
and pass supersedes_upload_id for replacements.
Once accepted, quote new files directly with sakyti_quote. After a batch of replacements,
call sakyti_list_project_files once per project. Group offers into one quote per upload.
For price checks, stop at the quote. To order, follow next_step and pass the candidate's fields
to sakyti_localize. Free orders start at once.
Only the developer opens a paid order's checkout_url. Reuse an existing link.
Poll pending runs together with sakyti_order_status. Check each language even on completed orders.
Use sakyti_run_status for individual progress or a rework_run_id.
For optional questions, use sakyti_get_clarifications and check the code before sakyti_answer_clarification.
Pass a succeeded run's delivery_id directly to sakyti_pull_delivery.
Upload glossaries and style guides with their own kind. Never order them as sources.
Omit attachment lists to include the project's active files. An empty list excludes that kind.
When the developer asked for Sakyti localization, never translate the strings yourself instead.`;

const CLARIFICATION_GUIDANCE = `Questions are optional: an unanswered question keeps its default. For each question, first
search this repository for each row's client_key (the string's key in the source file) and the
places that use it: what UI element shows it, what each placeholder holds, a length limit.
If the code settles the question, answer it with sakyti_answer_clarification. Add a short note only
when the option alone is insufficient. Leave out file paths and stack traces. Keep your file:line
citations for your summary to the developer. If it is a creative or product choice (tone, naming,
brand voice, what the product should say), show the developer the question, its options and
recommended_option, and wait for their decision before answering.`;

const ID = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "a UUID");
const LOCALE = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "a language code like fr or pt-BR");
const UPDATE_MODE = z.enum(["complete", "additions"]);
const MODE_GUIDE = "Use complete for a whole file. Use additions only for new or changed entries with no removals and supports_additions=true.";
const OFFER = {
  delivery_line_id: ID.describe("Copy from the matching update_offers entry in sakyti_list_project_files."),
  base_run_id: ID.optional().describe("Copy from that offer for the quote. Required from candidate.updates to order."),
};
const UPDATE = z
  .object({ mode: UPDATE_MODE.describe(MODE_GUIDE), ...OFFER })
  .describe("Single-language alternative to updates. Requires exactly one target_locales entry and an explicit mode.");
const UPDATES = z
  .array(z.object({
    target_locale: LOCALE.describe("Language of this upload's update offer, e.g. pt-BR."),
    mode: UPDATE_MODE.optional().meta({ default: "complete", description: MODE_GUIDE }),
    ...OFFER,
  }))
  .min(1)
  .max(40)
  .describe(
    "Group delivered languages for one upload. Quote one offer per target_locale with the same mode throughout. " +
      "To order, copy candidate.updates exactly. Omit update and target_locales.",
  );
const CHOICE = {
  upload_id: ID.describe("Accepted source_files upload.id from sakyti_upload_file or latest_upload_id from sakyti_list_project_files."),
  target_locales: z.array(LOCALE).min(1).max(40).optional()
    .describe("Requested language codes, e.g. fr and pt-BR. Required unless updates supplies the languages."),
  update: UPDATE.optional(),
  updates: UPDATES.optional(),
  glossary_upload_ids: z.array(ID).max(50).optional()
    .describe("Omit for active project glossaries. Override with glossaries[].id from sakyti_list_project_files or [] for none."),
  reference_upload_ids: z.array(ID).max(50).optional()
    .describe("Omit for active project references. Override with references[].id from sakyti_list_project_files or [] for none."),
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

// A competing replacement can win either before upload or during inspection.
const CHECK_VERSION =
  "Check sakyti_list_project_files once. For a source, match its lineage and verify latest_upload_id before uploading again.";

/** Give the MCP client a recovery path without unsafe retries or CLI-specific flags. */
const MCP_REFUSALS: Record<string, { hint: string; next_step: string }> = {
  creation_key_conflict: {
    hint: "This creation_key belongs to a different project request.",
    next_step: "Reuse the existing project ID. If unknown, find it with sakyti_list_projects. Edit settings in the portal.",
  },
  start_key_conflict: {
    hint: "An order already used this start_key with different inputs.",
    next_step: "Check the original order_id with sakyti_order_status or find it in the portal. Do not start a second order.",
  },
  already_replaced: {
    hint: "This version can no longer be replaced.",
    next_step: CHECK_VERSION,
  },
  upload_superseded: {
    hint: "This update names an older upload.",
    next_step: "Verify that error.params.latest_upload_id is the intended version. If so, use its matching update_offers from sakyti_list_project_files.",
  },
  authorization_pending: {
    hint: "Payment authorization is already in progress.",
    next_step: "Wait for confirmation. Check the same order_id with sakyti_order_status later without open_checkout.",
  },
  order_changed: {
    hint: "The order changed during the request.",
    next_step: "Check the current order with sakyti_order_status without open_checkout before deciding what to do next.",
  },
  open_findings: {
    hint: "The upload still has unresolved findings.",
    next_step: "Show the developer the upload's findings and portal_url. They resolve them in the portal before you quote again.",
  },
};

const REFRESH: Record<string, string> = {
  revision_in_progress: "Wait for the current run to finish. Call sakyti_get_clarifications again with just this question_id and check can_answer.",
  delivery_changed: "The delivered version changed. Read this question_id with sakyti_get_clarifications before deciding again.",
  already_answered: "Someone already answered. To read the answer, call sakyti_get_clarifications with the same question_id.",
  quote_changed: "Call sakyti_quote again with the same inputs. Check the new price and use only the new candidate.",
  revision_conflict: "Call sakyti_list_project_files again and use the current update offer's delivery_line_id and base_run_id.",
  insufficient_scope: "Ask the developer to check this key's permissions before retrying.",
  additions_unsupported: "Upload the whole file as the new version and update it with mode complete.",
  source_is_glossary: "This file is the project's glossary. Quote the upload that holds the strings to translate.",
  terms_required: "Ask the developer to sign in to the portal once and accept the current Terms of Service.",
};

const NO_ANSWER_HINTS: Partial<Record<ToolName, string>> = {
  sakyti_create_project:
    "The project may already exist. Retry sakyti_create_project in the same workspace with the same arguments. " +
    "Reuse the original creation_key. If omitted, let the tool derive it again.",
  sakyti_localize:
    "The order may already exist. If you know its order_id, check sakyti_order_status. " +
    "Otherwise retry sakyti_localize with the same arguments, including quote_id. " +
    "Reuse the original start_key. If omitted, let the tool derive it again.",
  sakyti_answer_clarification:
    "The answer may be saved. Check sakyti_get_clarifications with just this question_id before retrying.",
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
/** Starting work can spend free allowance. Pulling a delivery can overwrite workspace files. */
const DESTRUCTIVE: Hints = { readOnlyHint: false, destructiveHint: true };
/** Reads an order, and with `open_checkout` may POST Checkout: a write, but repeating it is harmless. */
const CHECKOUT: Hints = { readOnlyHint: false, idempotentHint: true, destructiveHint: false };

function apiAdvice(error: SakytiApiError, toolName: ToolName) {
  if (toolName === "sakyti_list_project_files" && error.code === "not_found") {
    return {
      hint: "No active project with this ID is visible to the current key.",
      next_step: "Verify the project_id and the key's project access with the developer before retrying. Do not create a replacement.",
    };
  }
  if (toolName === "sakyti_create_project" && error.code === "role_forbidden") {
    return {
      hint: "Project creation requires a non-tester role and workspace-wide access for both member and key.",
      next_step: "Ask a member with workspace-wide write access to create the project. Reuse its ID once this key has access.",
    };
  }
  const scope = error.params.scope;
  if (error.code === "insufficient_scope" && (scope === "read" || scope === "write" || scope === "billing")) {
    return {
      hint: `This API key lacks the ${scope} scope.`,
      next_step: `Ask the developer to configure a key with ${scope} scope before retrying.`,
    };
  }
  const refusal = MCP_REFUSALS[error.code];
  if (refusal) return refusal;
  const recovery = checkoutRecovery(error.params);
  const next_step = recovery
    ? `The order ${recovery.order_id} exists and waits for payment. Reuse a working link. If needed, call sakyti_order_status with open_checkout=true or ask the developer to pay in the portal. Do not call sakyti_localize again for it.`
    : REFRESH[error.code];
  return { hint: error.hint, next_step };
}

function failure(error: unknown, toolName: ToolName): CallToolResult {
  if (error instanceof SakytiApiError) {
    return text(
      {
        error: { status: error.status, code: error.code, params: error.params, field: error.field },
        ...apiAdvice(error, toolName),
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
    const next = NO_ANSWER_HINTS[toolName] ?? "Retry shortly.";
    return text({ error: { code: "no_answer" }, hint: `${error.message}. ${next}` }, true);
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
  if (upload.status === "rejected") {
    if (upload.rejection_code === "already_replaced") return `Report upload.rejection_code to the developer. ${CHECK_VERSION}`;
    return "Report upload.rejection_code to the developer. This upload replaces no previous version. Keep the current mapping.";
  }
  if (upload.status !== "accepted") {
    return "The check is pending. To keep waiting, repeat sakyti_upload_file with the same file and inputs but omit wait_seconds for the default wait.";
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
      ? `After the replacements finish checking, call sakyti_list_project_files once with project_id ${upload.project_id}. ` +
        "Match update_offers by upload.id and target_locale for one quote per upload. " +
        "Report languages with no offer. Never fall back to a full order."
      : "Call sakyti_quote with upload.id as upload_id and the requested target_locales.")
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

function quoteNextStep(candidate: Candidate, country: string | null): string {
  const preview = candidate.price.minimum_adjustment_minor > 0
    ? "For a price check, report amount and quantity and stop. The amount already includes the minimum charge adjustment."
    : "For a price check, report amount and quantity and stop.";
  const paid = candidate.price.subtotal_minor > 0;
  if (paid && !country) {
    return `${preview} Before ordering, ask the developer to save the billing country on the portal's Usage & team page.`;
  }
  const targets = candidate.mode === "update" ? "candidate.updates as updates without target_locales" : "the same target_locales";
  const start = `${preview} To order, call sakyti_localize once with this upload_id, mode ${candidate.mode}, candidate.quote_id and ${targets}. Keep the same attachment choices.`;
  return paid ? `${start} Show checkout_url only to the developer for payment.` : `${start} This free order starts immediately.`;
}

function orderView(order: Order) {
  const amount = formatMoney(order.subtotal_minor, order.currency);
  let next: string;
  if (order.requires_payment) {
    next = order.checkout_url
      ? `This order costs ${amount}. Show the developer checkout_url privately. Only they open it to confirm the card hold. Then check sakyti_order_status.`
      : `This order costs ${amount} and awaits payment. Reuse the existing checkout_url. Only if a link is needed, call sakyti_order_status with open_checkout=true (billing) or ask the developer to pay in the portal.`;
  } else if (order.status === "awaiting_payment") {
    next = "Wait for payment confirmation. Check sakyti_order_status later without open_checkout.";
  } else if (order.status === "active" || order.status === "completed") {
    next = order.status === "completed"
      ? "At least one language was delivered. Check each requested language in runs."
      : "Poll sakyti_order_status about once a minute for all pending runs. Use sakyti_run_status for one run's step counts.";
    next += " Pass each succeeded run's available delivery_id directly to sakyti_pull_delivery.";
  } else {
    next = `The order is ${order.status}.`;
  }
  if (order.runs.some((r) => r.status === "failed" || r.status === "cancelled")) {
    next += " Report failed or cancelled runs with their target_locale and any failure_code.";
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
      failure_code: r.failure_code,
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
    name: ToolName,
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
          return failure(error, name);
        }
      }) as never,
    );
  };

  tool(
    "sakyti_whoami",
    "Check the configured API key's workspace, member, role, key.scopes and key.expires_at when access is unclear. " +
      "Top-level project_ids reflects both member and key limits (null for all projects, [] for none). " +
      "can_order_paid checks for both write and billing. For project names, use sakyti_list_projects directly. " +
      "On 401 invalid_api_key, ask the developer to check their credentials before retrying.",
    {},
    READ,
    async (_, client) => {
      const me = await client.whoami();
      return { ...me, can_order_paid: me.key.scopes.includes("write") && me.key.scopes.includes("billing") };
    },
  );

  tool(
    "sakyti_list_projects",
    "List all active projects this key can read, newest first, to find a project's id by name. " +
      "Returns one unpaginated array (id, name, kind, source_locale, guidelines, created_at, portal_url) or [] if none are visible. " +
      "Skip this lookup when you know the id. Pass it as project_id to sakyti_list_project_files or sakyti_upload_file.",
    {},
    READ,
    async (_, client) => (await client.listProjects()).map((p) => ({ ...p, portal_url: client.portalProjectUrl(p.id) })),
  );

  tool(
    "sakyti_create_project",
    "Save a new text project with workspace-wide write scope. For an existing project, reuse its ID or find it with sakyti_list_projects.\n" +
      "Pass the returned id directly to sakyti_upload_file as project_id. Use portal_url for edits. The portal allows deletion only for unstarted drafts.\n" +
      "Identical retries by the same member return the original project. The default creation_key uses the local directory, name, source_locale and guidelines. " +
      "Reusing a key with different settings causes creation_key_conflict.",
    {
      name: z.string().min(1).max(200).describe("Nonblank project name chosen by the developer."),
      source_locale: LOCALE.optional().describe("Language of the original strings, e.g. en or pt-BR. Omit to leave unset. The portal can change it only before the project starts."),
      guidelines: z.string().max(2000).optional().describe("Project-wide guidance on audience, tone or terminology."),
      creation_key: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe("Normally omit. To retry across directories, set a stable key on the first request. Keep it unchanged on retries to avoid duplicates."),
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
    "Find a project's current files, update offers and delivery IDs (read scope). Use sakyti_list_projects only for name lookup. " +
      "For an accepted new file, go straight to sakyti_quote.\n" +
      "After replacements, call once per project_id used with sakyti_upload_file. The unpaginated result can be large. On 404 check project access.\n" +
      "- Match sources by lineage_upload_id to find latest_upload_id across renames. sources=[] means none accepted.\n" +
      "- Inspect checking[].status and refused[].rejection_code. Select attachments by glossaries[].id or references[].id.\n" +
      "- Match update_offers by upload_id and target_locale. update_offers=[] means no updates to quote. Never substitute a full order.\n" +
      "- Pass sources[].languages[].delivery_id (last full copy) or sample_delivery_id to sakyti_pull_delivery. Track pending updates with sakyti_order_status.",
    {
      project_id: ID.describe(
        "Reuse project_id from .sakyti.json, id from sakyti_create_project or plan.project_id from sakyti_quote. If sakyti_list_projects returns duplicate names, confirm the intended UUID before choosing.",
      ),
    },
    READ,
    async (args, client) => filesView(await client.projectFiles(args.project_id)),
  );

  tool(
    "sakyti_upload_file",
    "Upload a new or changed workspace file and wait for inspection (write scope). Reuse unchanged uploads. " +
      "With supersedes_upload_id the prior version stays current until acceptance, even across renames.\n" +
      "On timed_out, retry with the same file and idempotency_key and a positive wait_seconds. replayed=true confirms reuse of upload.id.\n" +
      "Check upload.status. Report upload.rejection_code on rejection and have the developer resolve findings at portal_url before ordering. " +
      "For accepted sources, send upload.id to sakyti_quote for a new file or use sakyti_list_project_files for replacements. " +
      "Glossaries and references attach by default.",
    {
      project_id: ID.describe("Use project_id from .sakyti.json or id from sakyti_create_project or sakyti_list_projects."),
      path: z.string().min(1).describe("Workspace-relative path. Protected and outside paths are refused. upload_too_large reports the byte limit in error.params.limit."),
      supersedes_upload_id: ID.optional().describe(
        "For a new version, pass the previous accepted upload ID of the same project and kind. For sources use latest_upload_id from .sakyti.json or sakyti_list_project_files.",
      ),
      kind: z.enum(["source_files", "glossary", "reference_materials"]).optional().meta({
        default: "source_files",
        description: "Only source_files can be translated. Use glossary for terms and reference_materials for style guides or notes.",
      }),
      rights_attested: z.boolean().optional().meta({
        default: false,
        description: "Required for manga sources. Set true only if the developer confirms the rights. Omit for text.",
      }),
      idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/).optional()
        .describe("Omit to derive from content, path and upload inputs. Keep it omitted on retries. A custom key must change when the file changes."),
      wait_seconds: z.number().int().min(0).max(900).optional().meta({
        default: 120,
        description: "Seconds to wait for acceptance or rejection. Zero skips polling. Changing the wait preserves the upload key.",
      }),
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
    "Price one accepted source without ordering or reserving funds (read scope, non-tester). " +
      "Group new languages in target_locales or matching update offers in updates. Set sample=true only for a requested free sample.\n" +
      "- If candidate=null, report refused and stop.\n" +
      "- Report amount and quantity for price checks. candidate.price.subtotal_minor includes language lines plus minimum_adjustment_minor in currency minor units.\n" +
      "- To order, follow next_step and use candidate fields for sakyti_localize even if plan.selected differs. Paid orders need plan.country. On quote_changed, recheck the price with a new quote.",
    {
      ...CHOICE,
      updates: CHOICE.updates.describe(
        "Match update_offers from sakyti_list_project_files by upload_id and requested target_locale. " +
          "Send one quote per upload with one mode throughout. Omit update and target_locales. Order only candidate.updates, which excludes unchanged_targets.",
      ),
      sample: z.boolean().optional().meta({
        default: false,
        description: "Incompatible with update and updates. A whole_free plan uses mode sample for the entire file even when this is false.",
      }),
    },
    READ,
    async (args, client) => {
      if (args.sample && (args.update || args.updates)) {
        throw new SakytiUsageError("A free sample cannot be combined with update or updates.");
      }
      const choice = choiceOf(args);
      const plan = await client.quote(args.upload_id, choice);
      const picked = pick(plan, updatesOf(choice).length ? "update" : args.sample ? "sample" : "full");
      if ("refusal" in picked) {
        return { plan, candidate: null, refused: picked.refusal, next_step: hintOf(picked.refusal, picked.params) };
      }
      const { candidate } = picked;
      const { subtotal_minor: due, currency } = candidate.price;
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
        next_step: quoteNextStep(candidate, plan.country),
      };
    },
  );

  tool(
    "sakyti_localize",
    "Place one order (write scope) only when sakyti_quote returns a candidate and next_step permits starting. " +
      "Reuse the quoted upload, attachments and languages. For updates copy candidate.updates exactly and omit target_locales.\n" +
      "Free work starts immediately and may consume allowance. Paid orders also need billing. " +
      "Show checkout_url privately to the developer. They authorize the card hold or cancel the unpaid order in the portal.\n" +
      "Check returned runs before polling order_id with sakyti_order_status. On a lost response, retry unchanged with the same start_key.",
    {
      ...CHOICE,
      mode: z.enum(["sample", "full", "update"]).describe(
        "Copy candidate.mode even for a whole_free file (sample). For update, pass candidate.updates together in one order.",
      ),
      quote_id: z.string().min(1).describe("Copy candidate.quote_id from sakyti_quote. On quote_changed, requote and review the new price."),
      sample: z.boolean().optional().describe("Omit here. The quoted mode selects the order. True is valid only for mode sample."),
      rights_attested: z.boolean().optional().meta({
        default: false,
        description: "Omit for text. For manga, use true only with explicit rights confirmation if the upload's attestation no longer applies.",
      }),
      start_key: z.string().regex(/^[A-Za-z0-9_-]{8,48}$/).optional()
        .describe("Normally omit. Derived from the upload, mode, ordered list of languages, updates and attachments. If omitted on the first attempt, omit on retry too."),
    },
    DESTRUCTIVE,
    async (args, client) => {
      if (args.sample && args.mode !== "sample") {
        throw new SakytiUsageError("sample=true requires mode sample. Use the candidate.mode from sakyti_quote.");
      }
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
    "Track all languages and payment for one order_id. Use sakyti_run_status for step counts or rework. " +
      "One unpaginated read returns status, amount and all runs.\n" +
      "Poll active orders about once a minute until cancelled or completed. Since completed means at least one language was delivered, " +
      "check runs[].status and failure_code per language. Pass each succeeded run's available delivery_id to sakyti_pull_delivery.\n" +
      "Polling returns checkout_url=null even with a valid link. For a missing link, open_checkout=true adds a billing request only if requires_payment=true. " +
      "On awaiting_payment with requires_payment=false, wait for confirmation.",
    {
      order_id: ID.describe("UUID from sakyti_localize or error.params.order_id after a Checkout failure. Requires read access. For order history use the project portal."),
      open_checkout: z.boolean().optional().meta({
        default: false,
        description: "Omit for a status check. Reuse a working link. Opening Checkout needs billing scope. Only show the URL privately to the developer.",
      }),
    },
    CHECKOUT,
    async (args, client) => {
      let order = await client.getOrder(args.order_id);
      if (args.open_checkout && order.requires_payment) order = await client.checkout(args.order_id);
      return orderView(order);
    },
  );

  tool(
    "sakyti_run_status",
    "Inspect one run's progress (read scope). Pass rework_run_id as run_id to follow a revision. Use sakyti_order_status for all languages.\n" +
      "Returns status, phase, steps_done and steps_total. A null count means unknown progress. " +
      "Poll about once a minute while queued, running, waiting_provider or blocked. Stop on failed, cancelled or succeeded and report any failure_code. " +
      "With a succeeded run's delivery_id skip this call and use sakyti_pull_delivery directly. A null ID means no current download.",
    {
      run_id: ID.describe(
        "Run UUID from runs[].run_id in sakyti_localize or sakyti_order_status, or a non-null rework_run_id from " +
          "sakyti_answer_clarification. On 404 not_found, check the ID and project access.",
      ),
    },
    READ,
    async (args, client) => client.getRun(args.run_id),
  );

  tool(
    "sakyti_get_clarifications",
    "Review optional localization questions with read scope. Pass question_id alone for one request, even after resolution. On 404 check the ID and project access.\n" +
      "For discovery, filter by project_id and status (default open). A list takes one request plus one detail request per result, " +
      "so limit=1 costs at most two requests. There is no pagination. questions=[] means no matches.\n" +
      "Reuse the details in questions[] (rows, options, recommended_option) and follow guidance. " +
      "can_answer=true means open. You still need write scope for sakyti_answer_clarification.",
    {
      project_id: ID.optional().describe(
        "List one project's questions by UUID (project_id in .sakyti.json or id from sakyti_list_projects). " +
          "Omit for all projects this key can read.",
      ),
      question_id: ID.optional().describe(
        "UUID from questions[].id. Overrides project_id, status and limit.",
      ),
      status: z.enum(["open", "resolved", "all"]).optional().meta({
        default: "open",
        description: "Waiting (open, default), answered or defaulted (resolved), or both (all, waiting first). " +
          "Each group sorts newest first by answer time or, if absent, creation time.",
      }),
      limit: z.number().int().min(1).max(100).optional().meta({
        default: 20,
        description: "Total across matching projects. Repeating starts over. Narrow the filters or raise the limit only if needed.",
      }),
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
      const guidance = questions.length ? CLARIFICATION_GUIDANCE : "No questions match these filters. Stop here.";
      return { guidance, questions };
    },
  );

  tool(
    "sakyti_answer_clarification",
    "Answer with write scope when can_answer is true. Use an exact option if one fits or a note alone if none fits. " +
      "Changing the default or adding a note can start work on a current delivery. Returns question_id and status=answered. " +
      "If rework_run_id is null, the answer is saved with no run to poll. Otherwise poll sakyti_run_status.",
    {
      question_id: ID.describe("Use questions[].id from sakyti_get_clarifications. Check the code first and ask the developer about product choices."),
      option: z.string().max(200).optional().describe("Copy one value from the question's options exactly."),
      note: z.string().max(20000).optional().describe("Required and nonblank without an option. With an option, add only essential context."),
    },
    ADDITIVE,
    async (args, client) => {
      if (args.option === undefined && !args.note?.trim()) {
        throw new SakytiUsageError("Pass an option from the question or a nonblank note.");
      }
      const result = await client.answerClarification(args.question_id, {
        option: args.option ?? null,
        note: args.note ?? null,
      });
      return {
        ...result,
        next_step: result.rework_run_id
          ? "Use rework_run_id with sakyti_run_status. Pull only if the run succeeds with a delivery_id."
          : "Answer saved. No follow-up run was started.",
      };
    },
  );

  tool(
    "sakyti_pull_delivery",
    "Download one localization delivery into the workspace (read scope). Prefer delivery_id. It overrides run_id and saves a lookup. " +
      "Use run_id alone for a known success. If readiness is unknown, check sakyti_order_status or sakyti_run_status first.\n" +
      "Keep out_dir separate from sources. All checksums are verified before matching files are overwritten. " +
      "Returns delivery metadata, written paths and a quality report. If report=null, keep the files and run local checks. " +
      "Stop if a terminal run has no download.",
    {
      delivery_id: ID.optional().describe(
        "Overrides run_id. Use a succeeded run's delivery_id from sakyti_localize, sakyti_order_status or sakyti_run_status. " +
          "An existing full delivery from sakyti_list_project_files may be older than a pending update.",
      ),
      run_id: ID.optional().describe("Without delivery_id, pass a succeeded runs[].run_id or rework_run_id. Adds one run lookup and fails if no download is available."),
      out_dir: z.string().min(1).describe("Workspace-relative output directory. Created if missing. Protected paths are refused."),
      path_pattern: z.string().optional().meta({
        default: "{filename}",
        description: "Relative to out_dir. Include {filename} (ui.ja.json). Use {locale}/{filename} for ja/ui.json. " +
          "{source_name} uses the source basename when available. {source_dir} is empty in MCP.",
      }),
    },
    DESTRUCTIVE,
    async (args, client) => {
      const target = resolve(options.workspace, args.out_dir);
      if (!isInside(options.workspace, target)) {
        throw new UnsafePathError(args.out_dir, "the output directory must be inside the workspace");
      }
      const pattern = checkPattern(args.path_pattern ?? "{filename}");
      let deliveryId = args.delivery_id;
      if (!deliveryId && args.run_id) {
        const run = await client.getRun(args.run_id);
        if (!run.delivery_id) {
          const reason = run.failure_code ? ` (${run.failure_code})` : "";
          const next = TERMINAL_RUN_STATES.has(run.status)
            ? "Stop polling and report the missing download to the developer."
            : "Check sakyti_run_status in about a minute. Pull only after success with a delivery_id.";
          throw new SakytiUsageError(`Run ${run.id} is ${run.status}${reason} and has no downloadable version. ${next}`);
        }
        deliveryId = run.delivery_id;
      }
      if (!deliveryId) throw new SakytiUsageError("Pass delivery_id or run_id.");
      const root = await ensureDirInside(options.workspace, toRel(options.workspace, target));
      const pulled = await pullDelivery(client, deliveryId, {
        root,
        pattern,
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
