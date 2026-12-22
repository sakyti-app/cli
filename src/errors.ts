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
  update_single_locale: () => "An update covers exactly one target language per request.",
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

  static async from(response: Response, method: string, path: string): Promise<SakytiApiError> {
    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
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
  return field ? `Refused (field: ${field}).` : "Refused.";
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

/** The request never got an HTTP answer: DNS, TLS, a reset connection or a timeout. */
export class SakytiTransportError extends Error {
  override readonly name = "SakytiTransportError";

  constructor(
    readonly method: string,
    readonly path: string,
    readonly causeMessage: string,
  ) {
    super(`${method} ${path} got no answer: ${causeMessage}`);
  }
}

/** A local refusal before anything is sent: bad configuration, bad arguments or an unsafe path. */
export class SakytiUsageError extends Error {
  override readonly name = "SakytiUsageError";
}
