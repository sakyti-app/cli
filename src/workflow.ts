/**
 * The localization loop over `/api/v1`, shared by the `sakyti` CLI, the `sakyti-mcp` server and
 * the GitHub Action: upload and wait for the check, plan and start orders, wait for runs, and
 * pull a delivered version into a directory.
 *
 * Pushing a file follows the delta-update rule (B5) exactly:
 * 1. A mapped file is its lineage. Its latest version is read from the server by that lineage;
 *    the new bytes are uploaded with `supersedes_upload_id` = that version, under an idempotency
 *    key derived from the request, and the upload is polled until `accepted` or `rejected`.
 * 2. Only after acceptance are the project's files read again; each target language's update is
 *    bound to the offer for exactly that upload: its `delivery_line_id` and `base_run_id`. All of
 *    them are quoted together, and those this version changes are ordered together, so a paid
 *    update is one order and one Checkout.
 * 3. A language with no such offer is reported with the reason the files page shows (busy,
 *    stale, ambiguous, never delivered, sample only, ended) and is never ordered at full price.
 *    A full order is placed only for a file no mapping names, and only when the project has no
 *    unmapped source of the same name, or when the caller asks for `full` explicitly.
 * 4. Nothing is ordered on a version whose file check left findings open, unless the caller allows
 *    warnings. The accepted upload keeps its mapping, so the order can follow later.
 */

import { createHash } from "node:crypto";

import type { SakytiClient } from "./client.js";
import { hintOf, SakytiApiError, SakytiDeliveryError, SakytiTransportError, SakytiUsageError } from "./errors.js";
import type { FileMapping } from "./manifest.js";
import { commitWrites, planWrite, protectedReason, relativeSegments, type PlannedWrite, UnsafePathError } from "./paths.js";
import {
  TERMINAL_RUN_STATES,
  type Choice,
  type DeliveryReport,
  type Order,
  type Candidate,
  type OfferPlan,
  type LocaleUpdateChoice,
  type StartChoice,
  type ProjectFiles,
  type Upload,
  type UploadKind,
  type UpdateMode,
} from "./types.js";

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The name the server stores for an uploaded file (`intake.uploads.clean_filename`). */
export function serverFilename(name: string): string {
  const cleaned = Array.from(name.replace(/\0/g, "").replace(/[/\\]/g, "_")).slice(0, 255).join("");
  return cleaned || "upload";
}

/** A stable `Idempotency-Key`: the same logical upload always sends the same key. */
export function uploadKey(request: {
  projectId: string;
  path: string;
  filename: string;
  sha256: string;
  supersedesUploadId: string | null;
  kind: UploadKind;
  rightsAttested: boolean;
}): string {
  return `up_${sha256Hex(canonical(request)).slice(0, 40)}`;
}

/** A stable `creation_key`: retrying project creation with the same workspace and parameters
 * returns the same project instead of creating a duplicate. */
export function projectCreationKey(request: {
  workspace: string;
  name: string;
  sourceLocale: string | null;
  guidelines: string | null;
}): string {
  return `mcp_${sha256Hex(canonical(request)).slice(0, 40)}`;
}

/** A stable `start_key`: the same order request on the same upload always sends the same key,
 * so a rerun of a job that already ordered is refused (`start_key_conflict`), never doubled. */
export function startKey(uploadId: string, choice: Choice, mode: string): string {
  const logical = {
    upload_id: uploadId,
    target_locales: [...choice.target_locales],
    mode,
    update: choice.update
      ? {
          mode: choice.update.mode,
          delivery_line_id: choice.update.delivery_line_id,
          base_run_id: choice.update.base_run_id ?? null,
        }
      : null,
    updates: choice.updates?.map((u) => ({ ...u, base_run_id: u.base_run_id ?? null })),
    selected_pages: [...(choice.selected_pages ?? [])],
    glossary_upload_ids: [...(choice.glossary_upload_ids ?? [])],
    reference_upload_ids: [...(choice.reference_upload_ids ?? [])],
  };
  return `st_${sha256Hex(canonical(logical)).slice(0, 40)}`;
}

export function formatMoney(minor: number, currency: string): string {
  const code = currency.toLowerCase();
  if (code === "jpy") return `¥${minor.toLocaleString("en-US")}`;
  if (code === "usd") return `$${(minor / 100).toFixed(2)}`;
  return `${minor} ${currency} (minor units)`;
}

/** The candidate's quantity per unit, e.g. {word: 120}. */
export function quantities(candidate: Candidate): Record<string, number> {
  const { scope } = candidate;
  if (scope.kind === "manga") return { page: scope.pages.length };
  return { [scope.unit === "source_character" ? "character" : "word"]: scope.source_quantity };
}

export function describeQuantities(byUnit: Record<string, number>): string {
  const parts = Object.entries(byUnit).map(([unit, n]) => `${n} ${unit}${n === 1 ? "" : "s"}`);
  return parts.length ? parts.join(", ") : "nothing billable";
}

export type Wanted = "full" | "sample" | "update";
export type Picked = { candidate: Candidate } | { refusal: string; params: Record<string, string> };

/**
 * The candidate an unattended action takes: a full build stays full (or takes the whole file
 * free), a sample only when asked, an update only an update. It never confirms the replacement
 * of a waiting paid order: that needs a person (`payment_pending`).
 */
export function pick(plan: OfferPlan, wanted: Wanted): Picked {
  switch (plan.kind) {
    case "choice":
      if (wanted !== "update") return { candidate: wanted === "sample" ? plan.sample : plan.full };
      break;
    case "whole_free":
      if (wanted !== "update") return { candidate: plan.sample };
      break;
    case "full_only":
      if (wanted === "full") return { candidate: plan.full };
      if (wanted === "sample") return { refusal: "sample_unavailable", params: { reason: plan.reason } };
      break;
    case "update_only":
      if (wanted === "update") return { candidate: plan.update };
      break;
    case "replace_unpaid":
      return { refusal: "payment_pending", params: { recovery: "cancel_unpaid" } };
    case "blocked":
      return { refusal: plan.reason, params: { recovery: plan.recovery } };
  }
  return { refusal: "offer_mismatch", params: { kind: plan.kind } };
}

/** The Start of a candidate of `choice`, by its own mode and quote id. */
export function startOf(
  uploadId: string,
  choice: Choice,
  candidate: Candidate,
  key: string,
  consent: Pick<PushOptions, "rightsAttested" | "allowWarnings">,
): StartChoice {
  const common = {
    upload_id: uploadId,
    expected_revision: 0 as const,
    quote_id: candidate.quote_id,
    country_if_unset: null,
    start_key: key,
    rights_attested: consent.rightsAttested,
    ...(consent.allowWarnings ? { allow_warnings: true as const } : {}),
  };
  if (candidate.mode === "sample") return { ...common, mode: "sample" };
  if (candidate.mode === "full") return { ...common, mode: "full", restart_line_id: candidate.restart_line_id };
  const { action, series_line_id, base_run_id, series } = candidate;
  const start = { ...common, mode: "update" as const, action, series_line_id, base_run_id };
  return choice.updates ? { ...start, series } : start;
}

/** Poll delays: 0.5 s, 1 s, 2 s, then every 5 s. */
function pollDelay(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 5000);
}

export interface Clock {
  sleep?: Sleep;
  now?: () => number;
}

/** Poll an upload until its check ends (`accepted` or `rejected`) or `waitMs` passes. */
export async function waitForUpload(
  client: SakytiClient,
  upload: Upload,
  waitMs: number,
  clock: Clock = {},
): Promise<{ upload: Upload; timedOut: boolean }> {
  const sleep = clock.sleep ?? realSleep;
  const now = clock.now ?? Date.now;
  const deadline = now() + waitMs;
  let current = upload;
  for (let attempt = 0; ; attempt++) {
    if (current.status === "accepted" || current.status === "rejected") return { upload: current, timedOut: false };
    const delay = pollDelay(attempt);
    if (now() + delay > deadline) return { upload: current, timedOut: true };
    await sleep(delay);
    current = await client.getUpload(current.id);
  }
}

/** Poll an order until every run ended (or the order did) or `waitMs` passes. */
export async function waitForOrder(
  client: SakytiClient,
  orderId: string,
  waitMs: number,
  clock: Clock = {},
): Promise<{ order: Order; timedOut: boolean }> {
  const sleep = clock.sleep ?? realSleep;
  const now = clock.now ?? Date.now;
  const deadline = now() + waitMs;
  for (let attempt = 0; ; attempt++) {
    const order = await client.getOrder(orderId);
    const settled =
      order.status === "completed" ||
      order.status === "cancelled" ||
      (order.runs.length > 0 && order.runs.every((run) => TERMINAL_RUN_STATES.has(run.status)));
    if (settled || order.status === "awaiting_payment") return { order, timedOut: false };
    const delay = pollDelay(attempt);
    if (now() + delay > deadline) return { order, timedOut: true };
    await sleep(delay);
  }
}

// --- planning updates -----------------------------------------------------------------------

export type SkipCode =
  | "busy"
  | "payment_pending"
  | "stale"
  | "ambiguous"
  | "not_delivered"
  | "sample_only"
  | "ended"
  | "no_offer"
  | "no_work"
  | "up_to_date";

export type LocalePlan =
  | { locale: string; action: "update"; deliveryLineId: string; baseRunId: string }
  | { locale: string; action: "skip"; code: SkipCode; message: string };

const SKIP_MESSAGES: Record<SkipCode, (locale: string) => string> = {
  busy: (l) => `${l}: an order or update of this file in ${l} is still in progress; push again once it is delivered`,
  payment_pending: (l) =>
    `${l}: an order of this file in ${l} is waiting for payment; pay for it or cancel it in the portal, then push again`,
  stale: (l) => `${l}: a newer version of this file is now its latest on Sakyti; run \`sakyti init\` to refresh the mapping, then push again`,
  ambiguous: (l) => `${l}: more than one delivered series offers an update of this version in ${l}; choose one in the portal`,
  not_delivered: (l) => `${l}: this file has never been delivered in ${l}; order it explicitly with --mode full`,
  sample_only: (l) => `${l}: only a sample of this file was delivered in ${l}; updates continue full deliveries`,
  ended: (l) => `${l}: the last order of this file in ${l} ended without a current delivery`,
  no_offer: (l) => `${l}: the delivered version cannot take an update now (it may have expired, or an update is pending); see the portal`,
  no_work: (l) => `${l}: this version changes nothing in the delivered ${l} file, so there is nothing to order`,
  up_to_date: (l) => `${l}: already delivered for this version`,
};

function skip(locale: string, code: SkipCode): LocalePlan {
  return { locale, action: "skip", code, message: SKIP_MESSAGES[code](locale) };
}

/**
 * Each target language's update for `uploadId`, read from the files page read after that upload
 * was accepted. `fresh` is false when no new version was uploaded (the bytes were unchanged), so a
 * delivered language without an offer is up to date rather than refused.
 */
export function planUpdates(
  files: ProjectFiles,
  lineageId: string,
  uploadId: string,
  locales: string[],
  fresh: boolean,
): LocalePlan[] {
  const source = files.sources.find((s) => s.lineage_upload_id === lineageId);
  return locales.map((locale) => {
    const offers = files.update_offers.filter((o) => o.target_locale === locale && o.upload_id === uploadId);
    if (offers.length > 1) return skip(locale, "ambiguous");
    const [offer] = offers;
    if (offer) {
      return { locale, action: "update", deliveryLineId: offer.delivery_line_id, baseRunId: offer.base_run_id };
    }
    if (source && source.latest_upload_id !== uploadId) return skip(locale, "stale");
    const language = source?.languages.find((l) => l.target_locale === locale);
    if (!language || language.state === "not_started") return skip(locale, "not_delivered");
    if (language.state === "in_progress") return skip(locale, "busy");
    if (language.state === "awaiting_payment" || language.state === "payment_pending") {
      return skip(locale, "payment_pending");
    }
    if (language.state === "sample_delivered") return skip(locale, "sample_only");
    if (language.state === "ended") return skip(locale, "ended");
    return skip(locale, fresh ? "no_offer" : "up_to_date");
  });
}

// --- pushing one file -----------------------------------------------------------------------

export type PushMode = "update" | "full";

export interface PushOptions {
  /** Target languages; empty means every language this version has an update offer for. */
  locales: string[];
  mode: PushMode;
  updateMode: UpdateMode;
  sample: boolean;
  rightsAttested: boolean;
  /** Order even when the file check left findings open on this version. */
  allowWarnings?: boolean;
  /** Exactly these attachments; when unset, the server attaches the project's active ones. */
  glossaryUploadIds?: string[];
  referenceUploadIds?: string[];
  waitMs: number;
}

export interface PushContext extends Clock {
  client: SakytiClient;
  projectId: string;
  /** Lineages other entries of the mapping name; a new file never claims one of them. */
  mappedLineages: ReadonlySet<string>;
}

export type PushOutcome = "ordered" | "uploaded" | "unchanged" | "rejected" | "refused" | "timeout";

export interface LocaleResult {
  locales: string[];
  action: "update" | "full" | "sample" | "skip";
  code?: SkipCode;
  message?: string;
  quote?: OfferPlan;
  /** The candidate of `quote` this action started. */
  candidate?: Candidate;
  order?: Order;
  /** The refusal; `status` 0 and code `no_answer` when no whole answer arrived. */
  error?: { status: number; code: string; hint: string; params: Record<string, string | number> };
  /**
   * Set when the server committed the order but a later step failed: Stripe Checkout, after a paid
   * order's admission, answers an error naming `order_id` and `payment_id`. The order exists and
   * waits for payment; `POST /api/v1/orders/{order_id}/checkout` retries Checkout.
   */
  recovery?: { order_id: string; payment_id: string | null };
}

export interface PushResult {
  path: string;
  outcome: PushOutcome;
  upload: Upload | null;
  /** The mapping to store for this path once the upload was accepted, ordered or not. */
  mapping: FileMapping | null;
  refusal: { code: string; message: string } | null;
  results: LocaleResult[];
}

function refused(path: string, code: string, message: string, upload: Upload | null = null): PushResult {
  return { path, outcome: "refused", upload, mapping: null, refusal: { code, message }, results: [] };
}

/** The quote inputs of these languages' updates: `update` for one language, `updates` for several. */
export function updateChoice(updates: LocaleUpdateChoice[]): Choice {
  const target_locales = updates.map((u) => u.target_locale);
  if (updates.length > 1) return { target_locales, updates };
  const [{ target_locale: _locale, ...update }] = updates as [LocaleUpdateChoice];
  return { target_locales, update };
}

function skipped(locale: string, code: SkipCode): LocaleResult {
  return { locales: [locale], action: "skip", code, message: SKIP_MESSAGES[code](locale) };
}

/** Quote `choice` and order what the quote offers: its order's result, and a skip for each language
 * of an update that this version changes nothing in. */
async function order(
  ctx: PushContext,
  uploadId: string,
  choice: Choice,
  action: Exclude<LocaleResult["action"], "skip">,
  options: PushOptions,
): Promise<LocaleResult[]> {
  const result: LocaleResult = { locales: choice.target_locales, action };
  const results: LocaleResult[] = [result];
  try {
    const plan = await ctx.client.quote(uploadId, choice);
    result.quote = plan;
    if (action === "update" && plan.kind === "blocked" && plan.reason === "no_work") {
      return choice.target_locales.map((locale) => skipped(locale, "no_work"));
    }
    const unchanged = plan.kind === "update_only" ? plan.update.unchanged_targets : [];
    if (unchanged.length) {
      results.unshift(...unchanged.map((locale) => skipped(locale, "no_work")));
      const { target_locales: _locales, updates = [], ...attachments } = choice;
      choice = { ...attachments, ...updateChoice(updates.filter((u) => !unchanged.includes(u.target_locale))) };
      result.locales = choice.target_locales;
    }
    const picked = pick(plan, action);
    if ("refusal" in picked) {
      const params = picked.params;
      result.error = { status: 409, code: picked.refusal, hint: hintOf(picked.refusal, params), params };
      return results;
    }
    result.candidate = picked.candidate;
    const { update: _update, updates: _updates, ...inputs } = choice;
    const key = startKey(uploadId, choice, action);
    const start = startOf(uploadId, choice, picked.candidate, key, options);
    result.order = await ctx.client.startOrder(uploadId, { ...inputs, start });
  } catch (error) {
    if (error instanceof SakytiTransportError) {
      // Recorded so what was already ordered for other languages is still reported, without claiming refusal.
      result.error = {
        status: 0,
        code: "no_answer",
        hint: `${error.message}. Status unknown — run sakyti orders to verify before retrying.`,
        params: {},
      };
      return results;
    }
    if (!(error instanceof SakytiApiError)) throw error;
    result.error = { status: error.status, code: error.code, hint: error.hint, params: error.params };
    const { order_id: orderId, payment_id: paymentId } = error.params;
    if (typeof orderId === "string") {
      result.recovery = { order_id: orderId, payment_id: typeof paymentId === "string" ? paymentId : null };
      try {
        result.order = await ctx.client.getOrder(orderId);
      } catch (lookup) {
        if (!(lookup instanceof SakytiApiError || lookup instanceof SakytiTransportError)) throw lookup;
      }
    }
  }
  return results;
}

/**
 * Push one repository file: upload it as the next version of its lineage (or as a new file), wait
 * for the check, then order updates bound to the offers for exactly that version (or, for a new
 * file or `mode: "full"`, one full order of the target languages).
 */
export async function pushFile(
  ctx: PushContext,
  path: string,
  bytes: Uint8Array,
  mapping: FileMapping | null,
  options: PushOptions,
): Promise<PushResult> {
  const { client, projectId } = ctx;
  const filename = serverFilename(path.split("/").pop() as string);
  const digest = sha256Hex(bytes);
  const before = await client.projectFiles(projectId);
  const lineage = mapping?.lineage_upload_id ?? null;
  let supersedes: string | null = null;
  let unchanged: Upload | null = null;

  if (lineage) {
    const source = before.sources.find((s) => s.lineage_upload_id === lineage);
    if (!source) {
      return refused(
        path,
        "mapped_lineage_missing",
        `${path} is mapped to lineage ${lineage}, which this project does not have as an accepted source file. Fix the mapping with \`sakyti init\`; it is never re-uploaded as a new file.`,
      );
    }
    if (before.checking.some((u) => u.lineage_upload_id === lineage)) {
      return refused(path, "busy", `${path}: a newer version of this file is still being checked; push again when the check ends.`);
    }
    if (options.mode === "update" && options.updateMode === "additions" && source.current.supports_additions === false) {
      return refused(
        path,
        "additions_unsupported",
        `${path}: the current version does not support --update-mode additions (supports_additions is false; CSV, TSV and XLSX require a key/ID column, and key-value JSON, .strings, TXT, SRT, DOCX and ZIP require the whole file). Push the full file with --update-mode complete instead.`,
      );
    }
    supersedes = source.latest_upload_id;
    if (source.current.content_checksum === `sha256:${digest}`) unchanged = source.current;
  } else {
    const twins = before.sources.filter((s) => s.filename === filename && !ctx.mappedLineages.has(s.lineage_upload_id));
    if (twins.length > 0) {
      return refused(
        path,
        "ambiguous_name",
        `${path} is not mapped, but the project already has ${twins.length} source file(s) named ${filename} that no mapped path names. Map it first (\`sakyti init --map ${path}=<lineage_upload_id>\`) so it updates that file instead of being ordered again at full price.`,
      );
    }
  }

  let upload: Upload;
  let fresh = true;
  if (unchanged) {
    upload = unchanged;
    fresh = false;
  } else {
    const kind: UploadKind = "source_files";
    const key = uploadKey({
      projectId,
      path,
      filename,
      sha256: digest,
      supersedesUploadId: supersedes,
      kind,
      rightsAttested: options.rightsAttested,
    });
    const sent = await client.upload(projectId, {
      filename,
      bytes,
      kind,
      supersedesUploadId: supersedes,
      rightsAttested: options.rightsAttested,
      idempotencyKey: key,
    });
    const waited = await waitForUpload(client, sent.upload, options.waitMs, ctx);
    upload = waited.upload;
    if (waited.timedOut) {
      // An unmapped file is refused by name (`ambiguous_name`) once its first upload is accepted, so
      // it is mapped with `init` first; a mapped one is refused (`busy`) until its check ends.
      const next = lineage
        ? `then push ${path} again`
        : `then run \`sakyti init ${path}\` to map the uploaded file and \`sakyti push ${path} --mode full\` to order it`;
      return {
        path,
        outcome: "timeout",
        upload,
        mapping: null,
        refusal: { code: "timeout", message: `${path}: Sakyti is still checking upload ${upload.id}, and nothing was ordered. Wait until \`sakyti status\` lists no upload still being checked, ${next}.` },
        results: [],
      };
    }
    if (upload.status === "rejected") {
      return {
        path,
        outcome: "rejected",
        upload,
        mapping: null,
        refusal: { code: upload.rejection_code ?? "rejected", message: `${path} was rejected by the file check (${upload.rejection_code ?? "no code"}).` },
        results: [],
      };
    }
  }

  const newMapping: FileMapping = { lineage_upload_id: upload.lineage_upload_id, latest_upload_id: upload.id };
  const attachments = {
    ...(options.glossaryUploadIds ? { glossary_upload_ids: options.glossaryUploadIds } : {}),
    ...(options.referenceUploadIds ? { reference_upload_ids: options.referenceUploadIds } : {}),
  };
  const results: LocaleResult[] = [];
  const held = upload.open_finding_count > 0 && !options.allowWarnings;
  let withheld = false;

  if (lineage && options.mode === "update") {
    // B5: the offers exist only once this version is accepted, so read them now.
    const after = await client.projectFiles(projectId);
    const locales = options.locales.length
      ? options.locales
      : [...new Set(after.update_offers.filter((o) => o.upload_id === upload.id).map((o) => o.target_locale))];
    const updates: LocaleUpdateChoice[] = [];
    for (const plan of planUpdates(after, lineage, upload.id, locales, fresh)) {
      if (plan.action === "skip") {
        results.push(skipped(plan.locale, plan.code));
      } else {
        updates.push({
          mode: options.updateMode,
          target_locale: plan.locale,
          delivery_line_id: plan.deliveryLineId,
          base_run_id: plan.baseRunId,
        });
      }
    }
    if (updates.length && held) withheld = true;
    else if (updates.length) {
      results.push(...(await order(ctx, upload.id, { ...updateChoice(updates), ...attachments }, "update", options)));
    }
  } else if (options.locales.length && (fresh || options.mode === "full")) {
    if (held) {
      withheld = true;
    } else {
      const choice: Choice = { target_locales: [...options.locales], ...attachments };
      results.push(...(await order(ctx, upload.id, choice, options.sample ? "sample" : "full", options)));
    }
  }

  if (withheld) {
    const count = upload.open_finding_count;
    // A file without a lineage has one from now on, so ordering it later is an explicit full order.
    const kind = options.sample
      ? " --sample"
      : lineage && options.mode === "update"
        ? options.updateMode === "additions"
          ? " --update-mode additions"
          : ""
        : " --mode full";
    const again = `sakyti push ${path}${kind}${options.locales.length ? ` --target ${options.locales.join(",")}` : ""}`;
    const message =
      `the file check left ${count} open finding${count === 1 ? "" : "s"}, so nothing was ordered. ` +
      `Resolve ${count === 1 ? "it" : "them"} in the portal (${client.portalProjectUrl(projectId)}), then run \`${again}\`; ` +
      `or order anyway with \`${again} --allow-warnings\`.`;
    return { path, outcome: "refused", upload, mapping: newMapping, refusal: { code: "open_findings", message }, results };
  }

  const orderedAny = results.some((r) => r.order);
  return {
    path,
    outcome: orderedAny ? "ordered" : fresh ? "uploaded" : "unchanged",
    upload,
    mapping: newMapping,
    refusal: null,
    results,
  };
}

// --- pulling a delivered version ------------------------------------------------------------

export interface PullTarget {
  /** The delivered file's name inside its version. */
  name: string;
  checksum: string;
  plan: PlannedWrite;
}

export interface PullResult {
  delivery: {
    id: string;
    status: string;
    target_locale: string;
    version: number;
    superseded_by_id: string | null;
    source_filename: string | null;
  };
  written: string[];
  report: {
    strings_total: number | null;
    strings_delivered: number | null;
    words_total: number | null;
    words_clean: number | null;
    open_questions: number;
    checks: { code: string; ok: boolean }[];
    has_exceptions: boolean;
  } | null;
  /** Why the version's quality report could not be read, its files written all the same; else null. */
  report_error: string | null;
}

export interface PatternValues {
  locale: string;
  /** The source file's repository-relative directory, "" at the root. */
  sourceDir: string;
  sourceName: string;
}

const PLACEHOLDER = /\{([a-z_]+)\}/g;
const ALLOWED_PLACEHOLDERS = new Set(["locale", "filename", "source_dir", "source_name"]);

/** Refuse an output pattern that is absolute, climbs with `..`, or names an unknown placeholder. */
export function checkPattern(pattern: string): string {
  for (const match of pattern.matchAll(PLACEHOLDER)) {
    if (!ALLOWED_PLACEHOLDERS.has(match[1] as string)) {
      throw new SakytiUsageError(`Unknown placeholder {${match[1]}} in ${JSON.stringify(pattern)}; use {locale}, {filename}, {source_dir} or {source_name}.`);
    }
  }
  if (!pattern.includes("{filename}")) {
    throw new SakytiUsageError(`The output pattern ${JSON.stringify(pattern)} must contain {filename}.`);
  }
  relativeSegments(pattern.replace(/\{source_dir\}\/?/g, "d/").replace(PLACEHOLDER, "x"));
  return pattern;
}

/**
 * The name `{filename}` stands for. The server names a delivered file for its language (`ui.txt` in
 * `ja` is delivered as `ui.ja.txt`). Where a folder of the pattern already names the language, the
 * file keeps its source name instead: `locales/ja/ui.txt`. A name the server left as uploaded
 * (`ui.ja.txt` delivered in `ja`) is the client's own and stays.
 */
export function pulledName(pattern: string, name: string, locale: string, sourceFilename: string | null): string {
  const folders = pattern.split("/").slice(0, -1);
  if (name === sourceFilename || !folders.some((folder) => folder.includes("{locale}"))) return name;
  const file = name.slice(name.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  const suffixed = `.${locale}`;
  const extension = file.endsWith(suffixed) ? "" : dot > 0 ? file.slice(dot) : "";
  const stem = file.slice(0, file.length - extension.length);
  if (!stem.endsWith(suffixed) || stem.length === suffixed.length) return name;
  return name.slice(0, name.length - file.length) + stem.slice(0, -suffixed.length) + extension;
}

/** The basename of a server-reported source filename, stripping any directory prefix. */
function sourceBasename(sourceFilename: string | null): string {
  if (!sourceFilename) return "";
  const normalized = sourceFilename.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? normalized : normalized.slice(slash + 1);
}

/** The repository-relative destination of one delivered file. */
export function renderPattern(pattern: string, filename: string, values: PatternValues): string {
  relativeSegments(filename);
  if (values.sourceDir) relativeSegments(values.sourceDir);
  if (values.sourceName) relativeSegments(values.sourceName);
  relativeSegments(values.locale);
  let text = pattern;
  if (!values.sourceDir) text = text.replace(/\{source_dir\}\/?/g, "");
  return text.replace(PLACEHOLDER, (_, name: string) =>
    name === "locale" ? values.locale : name === "filename" ? filename : name === "source_dir" ? values.sourceDir : values.sourceName,
  );
}

export interface PullOptions {
  /** The canonical directory everything is written inside. */
  root: string;
  pattern: string;
  values: Omit<PatternValues, "locale">;
  /** Refuse destinations the protected-path rules name (the git directory, workflows, …). */
  protect: boolean;
  /** Canonical destinations already claimed by other files of the same run. */
  claimed?: Set<string>;
}

/**
 * Pull one delivered version into `options.root`: only a released, unexpired version with files.
 * Every destination is resolved before any byte is written, and its canonical path must be
 * exactly the path the pattern rendered for this file and language: a symlinked folder or file on
 * the way that leads anywhere else, inside the root or outside it, is refused. Every file's
 * checksum is verified before it is written, and a refusal of any file writes none of them. The
 * quality report is read after the files are written: when it cannot be, the version still stands.
 * A version that cannot be pulled, or a download that arrives damaged, is a `SakytiDeliveryError`.
 */
export async function pullDelivery(client: SakytiClient, deliveryId: string, options: PullOptions): Promise<PullResult> {
  checkPattern(options.pattern);
  const detail = await client.getDelivery(deliveryId);
  if (detail.status === "rejected") throw new SakytiDeliveryError("delivery_rejected", `Delivery ${detail.id} was rejected; it has no files to pull.`);
  if (detail.expired) throw new SakytiDeliveryError("content_expired", `Delivery ${detail.id} is past its retention period; its files are gone.`);
  if (detail.files.length === 0) throw new SakytiDeliveryError("nothing_to_download", `Delivery ${detail.id} has no downloadable files.`);

  const sourceName = options.values.sourceName || sourceBasename(detail.source_filename);
  if (options.pattern.includes("{source_name}") && !sourceName) {
    throw new SakytiUsageError(
      `The output pattern ${JSON.stringify(options.pattern)} uses {source_name}, but delivery ${detail.id} has no source filename.`,
    );
  }
  const values: PatternValues = {
    ...options.values,
    sourceName,
    locale: detail.target_locale,
  };
  const targets: PullTarget[] = [];
  const seen = new Set<string>();
  for (const file of detail.files) {
    let rel: string;
    try {
      rel = renderPattern(options.pattern, pulledName(options.pattern, file.name, detail.target_locale, detail.source_filename), values);
    } catch (error) {
      if (error instanceof UnsafePathError) {
        throw new UnsafePathError(file.name, `the delivered file name is unsafe (${error.reason})`);
      }
      throw error;
    }
    const plan = await planWrite(options.root, relativeSegments(rel));
    if (plan.rel !== rel) throw new UnsafePathError(rel, `a symlink on the way redirects ${rel} to ${plan.rel}`);
    const reason = options.protect ? protectedReason(plan.rel) : null;
    if (reason) throw new UnsafePathError(plan.rel, reason);
    if (seen.has(plan.rel) || options.claimed?.has(plan.rel)) {
      throw new UnsafePathError(plan.rel, "two delivered files would be written to the same path");
    }
    seen.add(plan.rel);
    targets.push({ name: file.name, checksum: file.checksum, plan });
  }

  const downloaded: { target: PullTarget; bytes: Uint8Array }[] = [];
  for (const target of targets) {
    const bytes = await client.deliveryFile(detail.id, target.name);
    const expected = target.checksum.startsWith("sha256:") ? target.checksum.slice(7) : target.checksum;
    if (sha256Hex(bytes) !== expected.toLowerCase()) {
      throw new SakytiDeliveryError("checksum_mismatch", `The download of ${target.name} does not match its checksum; nothing was written.`);
    }
    downloaded.push({ target, bytes });
  }
  await commitWrites(
    options.root,
    downloaded.map(({ target, bytes }) => ({ plan: target.plan, bytes })),
    options.protect,
  );
  const written: string[] = [];
  for (const { target } of downloaded) {
    written.push(target.plan.rel);
    options.claimed?.add(target.plan.rel);
  }

  let report: PullResult["report"] = null;
  let reportError: string | null = null;
  try {
    const full: DeliveryReport = await client.deliveryReport(detail.id);
    report = {
      strings_total: full.strings_total,
      strings_delivered: full.strings_delivered,
      words_total: detail.quality.words_total,
      words_clean: detail.quality.words_clean,
      open_questions: detail.open_questions,
      checks: full.checks.map((c) => ({ code: c.code, ok: c.ok })),
      has_exceptions: detail.has_exceptions,
    };
  } catch (error) {
    if (!(error instanceof SakytiApiError) && !(error instanceof SakytiTransportError)) throw error;
    if (!(error instanceof SakytiApiError) || error.status !== 404) reportError = error.message;
  }
  return {
    delivery: {
      id: detail.id,
      status: detail.status,
      target_locale: detail.target_locale,
      version: detail.version,
      superseded_by_id: detail.superseded_by_id,
      source_filename: detail.source_filename,
    },
    written,
    report,
    report_error: reportError,
  };
}
