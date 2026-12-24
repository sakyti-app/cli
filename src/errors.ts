/**
 * Errors a Sakyti caller can act on. Every `/api/v1` refusal is `{code, params, field?}`;
 * `SakytiApiError` keeps those fields and adds a sentence that says what to do next, looked up by
 * code. A refusal that is not the API's JSON (a proxy's HTML page) keeps `code = http_<status>` and
 * never quotes the page.
 */

import type { Scalar } from "./types.js";

type Params = Record<string, Scalar>;

const HINTS: Record<string, (params: Params, field: string | null) => string> = {
  invalid_api_key: () =>
    "The API key was refused: it is missing, mistyped, revoked or expired. Create a key on the " +
    "portal's Usage page and set SAKYTI_API_KEY.",
  terms_required: () =>
    "Your account has not accepted the current Terms of Service. Sign in to the portal once, " +
    "accept them, then retry.",
  insufficient_scope: () =>
    "This API key lacks the scope this action needs. Reading needs `read`, changes need `write`, " +
    "and paid orders and Checkout need `billing`.",
  not_found: (_, field) =>
    field
      ? `Nothing with that ${field} is reachable with this key.`
      : "Not found, or not reachable with this key (another workspace, or a project outside the key's grants).",
  quote_changed: () =>
    "The offer changed since the quote (price, free balance or what can be started). Quote again " +
    "and start a candidate of the new quote.",
  payment_pending: () =>
    "A paid order for this file and language is waiting for payment. Pay for it or cancel it in " +
    "the portal first; an unattended client never replaces it.",
  sample_unavailable: (params) =>
    `No free sample is available for this order${params.reason ? ` (${params.reason})` : ""}. Order the full file instead.`,
  offer_mismatch: (params) =>
    `The quote offers no candidate for this action${params.kind ? ` (it is ${params.kind})` : ""}. Quote again.`,
  sample_in_flight: () => "A free sample of this file and language is still running. Wait for it to finish.",
  busy: () => "This file and language already have an order in progress. Wait until it finishes.",
  no_work: () => "This version adds or changes no text, so there is nothing to update.",
  quota_changed: () => "The free allowance changed since the quote. Quote again.",
  country_conflict: (params) =>
    `The workspace's country or region is already ${params.country ?? "set"}. Quote again.`,
  invalid_country: () =>
    "A paid order needs the workspace's country or region. Save it on the portal's Usage page.",
  start_key_conflict: () =>
    "This start_key was already used for a different order request: an earlier run probably " +
    "ordered this already. Check the project's orders, or use another start_key.",
  revision_in_progress: () =>
    "Another run of this language is in progress. Wait until it finishes, read the question " +
    "again, then answer.",
  delivery_changed: () =>
    "The delivered version this question was asked on has changed. Read the question again " +
    "before answering.",
  already_answered: () => "This question is already answered. Read it again to see the answer.",
  processing_limit: () =>
    "The workspace reached its processing limit for free orders. Contact Sakyti support to continue.",
  idempotency_conflict: () =>
    "This idempotency key was already used for a different upload. Use another key.",
  already_replaced: () =>
    "That version was already replaced by a newer upload. Refresh the file mapping with " +
    "`sakyti init`, then push again.",
  order_already_authorized: () => "This order's payment is already authorized; Checkout is not needed.",
  revision_conflict: () =>
    "The update's base is no longer the current delivered version. Read the project's files " +
    "again for the current update offer.",
  update_single_locale: () => "`update` names one target language. Pass several languages' updates in `updates`.",
  invalid_request: (_, field) => `The request was refused as invalid${field ? ` (field: ${field})` : ""}.`,
  empty_file: () => "The file is empty.",
  select_current_option: () =>
    "That option is not one of the question's current options. Read the question again.",
  other_note_required: () => "Choose one of the options, or write a note when none fits.",
  upload_too_large: (params) =>
    `The file is larger than the upload limit${params.limit !== undefined ? ` (${params.limit} bytes)` : ""}.`,
  content_expired: () =>
    "This delivery's files are past their retention period and can no longer be downloaded.",
  rights_required: () => "Confirm that you hold the rights to this content (rights_attested).",
  report_unavailable: () => "This delivery has no quality report.",
  upload_in_use: () => "This upload is in use by an order and cannot be changed.",
  inspection_unavailable: () => "The file check's result is not available yet. Retry shortly.",
  nothing_to_download: () => "There is nothing to download yet.",
  stripe_unavailable: () => "Stripe Checkout is unavailable right now. Retry later.",
  payment_refused: () => "Stripe refused to open Checkout for this payment.",
  authorization_pending: () => "This order's payment is still being authorized; check the order again later.",
  open_findings: (params) =>
    `The file check left ${typeof params.open_finding_count === "number" ? params.open_finding_count : "one or more"} ` +
    "finding(s) on this file open. Resolve them in the portal, or order anyway with `sakyti push --allow-warnings`.",
  additions_unsupported: () =>
    "This file cannot take an additions-only update: that needs a row or entry format (XLIFF, PO, CSV, TSV, XLSX, " +
    "XML, or JSON that is a list of records) on both versions. Push the whole file with --update-mode complete.",
  source_is_glossary: () =>
    "This project uses this same file as a glossary, so it cannot be ordered as a source. Push the file that holds " +
    "the strings to translate, or remove the glossary in the portal.",
  unpriced: () => "The file check found no billable text in this file, so there is nothing to order. Check that it holds source strings.",
  unavailable: () => "The Sakyti service is unavailable right now. Retry later.",
  overloaded: () => "Sakyti is handling too many requests right now. Retry in a few seconds.",
  artifact_unavailable: () => "The stored file cannot be read right now. Retry later; if it keeps failing, contact Sakyti support.",
  upload_not_ready: () => "This upload's file check has not accepted it. Wait for the check to end, then retry.",
  upload_superseded: () => "A newer version of this file was uploaded. Run `sakyti init` to refresh the mapping, then push again.",
  update_active: () => "An update of this file and language is already in progress or waiting for payment. Finish it first.",
  already_delivered: () =>
    "This version is already delivered in one of the languages asked for. Remove that language, or push a changed file to update it.",
  selection_changed: () => "What can be ordered changed since the quote. Quote again.",
  draft_incomplete: () => "The order is missing a choice it needs. Quote again with the target languages.",
  order_changed: () => "The order changed since it was read. Read it again, then retry.",
  order_inactive: () => "This order is no longer open.",
  checksum_mismatch: () => "The stored file differs from the one that was checked. Upload it again.",
  source_locale_required: () => "Sakyti does not know this file's source language. Set the project's source language in the portal, then retry.",
  target_equals_source: () => "A target language is the same as the source language. Remove it from the targets.",
  invalid_targets: () => "The target languages are missing or repeated. Check the list.",
  unsupported_locale: () =>
    "Sakyti does not translate into one of these languages. Name the script or region where one is needed: zh-Hans or zh-Hant, pt-BR or pt-PT.",
  duplicate_upload: () => "The same upload is listed more than once as a glossary or reference. List it once.",
  no_pages_selected: () => "No page is selected. Choose at least one page.",
  currency_locked: (params) => `The workspace is already billed in ${params.currency ?? "another currency"}; order in that currency.`,
  head_office_country_required: () =>
    "A paid order needs the workspace's country or region. Save it on the portal's Usage page.",
  creation_key_conflict: () => "This creation_key already made a project with other settings. Use another key.",
  project_staged: () => "Upload the project's first source file and wait for its check before adding other files.",
  recheck: () => "Sakyti is checking this file again in its source language. Retry when that check ends.",
  targets_required: () => "Name at least one target language.",
  no_scope: () => "This file must be checked again before it can be ordered. Upload it again.",
  role_forbidden: () => "Your role, or this key's limit to selected projects, does not allow this. Use a key for all projects, or ask a workspace owner.",
  conflict: () => "Another request changed the same thing at the same time. Retry.",
  payload_too_large: () => "Verify accepts at most 256 KiB of files per audit. Send a smaller file.",
  request_timeout: () => "The upload took too long to arrive. Retry.",
  rate_limited_burst: (params) =>
    `Too many checks in a short time. Retry${params.retry_after_seconds !== undefined ? ` in ${params.retry_after_seconds} seconds` : " later"}.`,
  audit_limit_reached: () => "The workspace used its AI review quota. Use --mechanical-only, or retry when the quota renews.",
  verify_network_quota: () => "Your network used its AI reviews for today. Use --mechanical-only, or retry tomorrow.",
  verify_daily_ceiling: () => "Sakyti's AI reviews are used up for today. Use --mechanical-only, or retry tomorrow.",
  verify_email_required: () => "Verify the workspace's email address in the portal before asking for an AI review.",
  unsupported_format: () => "This file format is not supported here.",
  invalid_file: () => "The file could not be read as its format. Check that it is valid.",
  target_required: () => "This format needs a target file beside the source file.",
  columns_required: () => "Name the table's columns with --source-column and --target-column.",
  invalid_columns: () => "The named columns cannot be used with this table. Check --source-column, --target-column and --key-column.",
  duplicate_id: () => "The file uses one string key more than once. Make the keys unique.",
  too_many_strings: () => "Verify accepts at most 300 strings per audit. Split the file.",
  string_too_long: () => "One string is too long for Verify. Shorten or remove it.",
  invalid_locale: () => "A language code is not supported.",
  empty_source: () => "The source file holds no text to check.",
};

/** A refusal that names a committed order (`order_id`): what exists, and how to resume it. */
function recoveryHint(params: Params): string {
  const orderId = params.order_id;
  if (typeof orderId !== "string") return "";
  const payment = typeof params.payment_id === "string" ? ` (payment ${params.payment_id})` : "";
  return ` The order ${orderId}${payment} was created and waits for payment; open Checkout again with \`sakyti orders ${orderId} --checkout\` or pay in the portal.`;
}

export class SakytiApiError extends Error {
  override readonly name = "SakytiApiError";

  constructor(
    readonly status: number,
    readonly code: string,
    readonly params: Params,
    readonly field: string | null,
    readonly method: string,
    readonly path: string,
    /** False when the answer was not the API's JSON error body (a proxy page, an empty body). */
    readonly fromApi: boolean,
  ) {
    super(describe(status, code, params, field, method, path, fromApi));
  }

  /** The hint for this code, without the request line. */
  get hint(): string {
    return hintFor(this.status, this.code, this.params, this.field, this.fromApi);
  }

  toJSON(): Record<string, unknown> {
    return {
      status: this.status,
      code: this.code,
      params: this.params,
      field: this.field,
      hint: this.hint,
    };
  }

  /** The refusal `response` answers, whose whole body is `text`. */
  static from(response: Response, text: string, method: string, path: string): SakytiApiError {
    const parsed = parseErrorBody(text, response.headers.get("content-type"));
    if (parsed) {
      return new SakytiApiError(response.status, parsed.code, parsed.params, parsed.field, method, path, true);
    }
    return new SakytiApiError(response.status, `http_${response.status}`, {}, null, method, path, false);
  }
}

function parseErrorBody(
  text: string,
  contentType: string | null,
): { code: string; params: Params; field: string | null } | null {
  if (!contentType?.includes("json")) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  if (typeof record.code !== "string") return null;
  const params: Params = {};
  if (typeof record.params === "object" && record.params !== null) {
    for (const [key, value] of Object.entries(record.params as Record<string, unknown>)) {
      if (typeof value === "string" || typeof value === "number") params[key] = value;
    }
  }
  const field = typeof record.field === "string" ? record.field : null;
  return { code: record.code, params, field };
}

/** The hint for a refusal code the client decided itself (an offer it will not take). */
export function hintOf(code: string, params: Params): string {
  return baseHint(409, code, params, null, true);
}

function hintFor(status: number, code: string, params: Params, field: string | null, fromApi: boolean): string {
  return baseHint(status, code, params, field, fromApi) + recoveryHint(params);
}

function baseHint(status: number, code: string, params: Params, field: string | null, fromApi: boolean): string {
  const hint = HINTS[code];
  if (hint) return hint(params, field);
  if (!fromApi) {
    if (status === 429) return "Too many requests. Wait a moment and retry.";
    if (status >= 500) return "The Sakyti service is unavailable right now. Retry later.";
    return "The answer did not come from the Sakyti API (a proxy or firewall refused the request).";
  }
  return `${unknownCode(status)} (code ${code}${field ? `, field ${field}` : ""}).`;
}

/** What a code this version does not know means, as far as its HTTP status says. */
function unknownCode(status: number): string {
  if (status === 429) return "Too many requests. Wait a moment and retry";
  if (status >= 500) return "The Sakyti service is unavailable right now. Retry later";
  if (status === 409) return "The project's current state does not allow this. Open the project in the portal, then retry";
  if (status === 401 || status === 403) return "This API key may not do this. Check its scopes and projects in the portal";
  if (status === 422) return "Sakyti did not accept a value in this request. Check the command's options and the file";
  return "Sakyti did not accept this request. Update @sakyti/cli if the code is unclear, or contact support";
}

function describe(
  status: number,
  code: string,
  params: Params,
  field: string | null,
  method: string,
  path: string,
  fromApi: boolean,
): string {
  const where = field ? ` [${field}]` : "";
  return `${method} ${path} answered ${status} ${code}${where}: ${hintFor(status, code, params, field, fromApi)}`;
}

/**
 * The request never got a whole answer: DNS, TLS, a timeout, a connection lost before the answer or
 * in the middle of its body, or a success whose body is not JSON.
 */
export class SakytiTransportError extends Error {
  override readonly name = "SakytiTransportError";

  constructor(
    readonly method: string,
    readonly path: string,
    readonly causeMessage: string,
  ) {
    super(`${method} ${path} got no answer: ${causeMessage}`);
  }

  get hint(): string {
    return "No complete answer arrived from Sakyti, so the request may or may not have been carried out. Check `sakyti status`, then retry.";
  }

  toJSON(): Record<string, unknown> {
    return { code: "no_answer", message: this.message, hint: this.hint };
  }
}

/** A delivered version that cannot be pulled: rejected, expired, without files, or damaged in transit. */
export class SakytiDeliveryError extends Error {
  override readonly name = "SakytiDeliveryError";

  constructor(
    readonly code: "delivery_rejected" | "content_expired" | "nothing_to_download" | "checksum_mismatch",
    message: string,
  ) {
    super(message);
  }

  toJSON(): Record<string, unknown> {
    return { code: this.code, message: this.message };
  }
}

/** A local refusal before anything is sent: bad configuration, bad arguments or an unsafe path. */
export class SakytiUsageError extends Error {
  override readonly name = "SakytiUsageError";
}

/** `.sakyti.json` could not be changed because another command holds its lock, took it over, or removed the file. */
export class ManifestLockError extends Error {
  override readonly name = "ManifestLockError";
}
