/**
 * A thin client of Sakyti's public API (`/api/v1`): one method per route, typed answers, and
 * retries chosen per operation.
 *
 * Retries: a transient answer (429, 502, 503, 504) or a connection lost before the end of the
 * answer's body is retried only where a repeat cannot do the work twice: GET and HEAD; a quote,
 * which holds and changes nothing; an upload sent with an `Idempotency-Key` (the server answers the
 * first upload again, 200); a project created with a `creation_key` (the server answers the first
 * project again); and an order, whose required `start_key` makes the server answer the same order
 * again (200). Every other POST is sent once: Checkout, an answer, and an upload or a project
 * without a key.
 *
 * Every id interpolated into a path is checked to be a UUID first, so a value a caller or an
 * agent passes cannot change which route is called.
 */

import { SakytiApiError, SakytiTransportError, SakytiUsageError } from "./errors.js";
import { normalizeBaseUrl } from "./config.js";
import type {
  Answer,
  AnswerResult,
  Choice,
  DeliveryDetail,
  DeliveryReport,
  Findings,
  NewProject,
  Order,
  OrderBody,
  Project,
  ProjectDetail,
  ProjectFiles,
  QuestionDetail,
  QuestionStatusFilter,
  QuestionSummary,
  OfferPlan,
  Run,
  Upload,
  UploadKind,
  Whoami,
  VerifyReport,
} from "./types.js";

const TRANSIENT = new Set([429, 502, 503, 504]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ATTEMPT_KEY = /^[A-Za-z0-9_-]{8,100}$/;
const START_KEY = /^[A-Za-z0-9_-]{8,48}$/;
const API = "/api/v1";

export interface RetryPolicy {
  /** Attempts in all, the first included. */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 4, baseDelayMs: 500, maxDelayMs: 8000 };
const MAX_RETRY_AFTER_MS = 30_000;

export interface ClientOptions {
  baseUrl: string;
  apiKey: string;
  userAgent: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retry?: RetryPolicy;
  /** Per attempt; uploads and downloads get four times as long. */
  timeoutMs?: number;
}

export interface UploadRequest {
  filename: string;
  bytes: Uint8Array;
  kind?: UploadKind;
  supersedesUploadId?: string | null;
  rightsAttested?: boolean;
  /** Makes the upload safe to retry: the same key answers the first upload. */
  idempotencyKey?: string | null;
  mediaType?: string;
}

interface Call {
  method: "GET" | "HEAD" | "POST";
  path: string;
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: () => FormData;
  headers?: Record<string, string>;
  retry: boolean;
  slow?: boolean;
}

interface Answered {
  call: Call;
  status: number;
  bytes: Uint8Array;
}

export function checkId(value: string, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new SakytiUsageError(`${field} must be a UUID; got ${JSON.stringify(value)}.`);
  }
  return value.toLowerCase();
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class SakytiClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retry: RetryPolicy;
  private readonly timeoutMs: number;

  constructor(options: ClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    if (!options.apiKey) throw new SakytiUsageError("An API key is required.");
    this.apiKey = options.apiKey;
    this.userAgent = options.userAgent;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  /** The portal page of a project, for a person signed in to the portal. */
  portalProjectUrl(projectId: string): string {
    return `${this.baseUrl}/portal/projects/${checkId(projectId, "project_id")}`;
  }

  // --- account and projects ---------------------------------------------------------------

  whoami(): Promise<Whoami> {
    return this.json({ method: "GET", path: `${API}/whoami`, retry: true });
  }

  listProjects(): Promise<Project[]> {
    return this.json({ method: "GET", path: `${API}/projects`, retry: true });
  }

  /** Create a project; its `creation_key` makes a repeat answer the project the first call made. */
  createProject(body: NewProject): Promise<Project> {
    return this.json({ method: "POST", path: `${API}/projects`, json: body, retry: Boolean(body.creation_key) });
  }

  getProject(projectId: string): Promise<ProjectDetail> {
    return this.json({ method: "GET", path: `${API}/projects/${checkId(projectId, "project_id")}`, retry: true });
  }

  projectFiles(projectId: string): Promise<ProjectFiles> {
    return this.json({
      method: "GET",
      path: `${API}/projects/${checkId(projectId, "project_id")}/files`,
      retry: true,
    });
  }

  listUploads(projectId: string): Promise<Upload[]> {
    return this.json({
      method: "GET",
      path: `${API}/projects/${checkId(projectId, "project_id")}/uploads`,
      retry: true,
    });
  }

  /** The server serializes and replays the content digest in the authenticated workspace. */
  verify(form: () => FormData, key: string): Promise<VerifyReport> {
    if (!ATTEMPT_KEY.test(key)) throw new SakytiUsageError("Invalid verification key.");
    return this.json({
      method: "POST", path: `${API}/verify`, form, retry: true, slow: true,
      headers: { "Idempotency-Key": key },
    });
  }

  verifyStatus(id: string): Promise<VerifyReport> {
    return this.json({ method: "GET", path: `${API}/verify/${checkId(id, "audit_id")}`, retry: true });
  }

  // --- uploads ----------------------------------------------------------------------------

  /** Store one file; `replayed` when the idempotency key answered an earlier upload (200). */
  async upload(projectId: string, request: UploadRequest): Promise<{ upload: Upload; replayed: boolean }> {
    const key = request.idempotencyKey ?? null;
    if (key !== null && !ATTEMPT_KEY.test(key)) {
      throw new SakytiUsageError("An idempotency key is 8 to 100 letters, digits, '-' or '_'.");
    }
    const supersedes = request.supersedesUploadId ? checkId(request.supersedesUploadId, "supersedes_upload_id") : null;
    const form = () => {
      const data = new FormData();
      const blob = new Blob([request.bytes], { type: request.mediaType ?? "application/octet-stream" });
      data.append("file", blob, request.filename);
      data.append("kind", request.kind ?? "source_files");
      if (supersedes) data.append("supersedes_upload_id", supersedes);
      data.append("rights_attested", request.rightsAttested ? "true" : "false");
      return data;
    };
    const answer = await this.send({
      method: "POST",
      path: `${API}/projects/${checkId(projectId, "project_id")}/uploads`,
      form,
      headers: key ? { "Idempotency-Key": key } : {},
      retry: key !== null,
      slow: true,
    });
    return { upload: parsed<Upload>(answer), replayed: answer.status === 200 };
  }

  getUpload(uploadId: string): Promise<Upload> {
    return this.json({ method: "GET", path: `${API}/uploads/${checkId(uploadId, "upload_id")}`, retry: true });
  }

  findings(uploadId: string): Promise<Findings> {
    return this.json({
      method: "GET",
      path: `${API}/uploads/${checkId(uploadId, "upload_id")}/findings`,
      retry: true,
    });
  }

  // --- quotes and orders ------------------------------------------------------------------

  /** The offer plan: each candidate priced with its quote_id; nothing is held. */
  quote(uploadId: string, choice: Choice): Promise<OfferPlan> {
    return this.json({
      method: "POST",
      path: `${API}/uploads/${checkId(uploadId, "upload_id")}/quote`,
      json: choice,
      retry: true,
    });
  }

  /** Start a quoted candidate; its `start_key` makes a retry answer the same order (200). */
  async startOrder(uploadId: string, body: OrderBody): Promise<Order> {
    if (!START_KEY.test(body.start.start_key)) {
      throw new SakytiUsageError("A start_key is 8 to 48 letters, digits, '-' or '_'.");
    }
    return this.json({
      method: "POST",
      path: `${API}/uploads/${checkId(uploadId, "upload_id")}/orders`,
      json: body,
      retry: true,
    });
  }

  getOrder(orderId: string): Promise<Order> {
    return this.json({ method: "GET", path: `${API}/orders/${checkId(orderId, "order_id")}`, retry: true });
  }

  /** Stripe Checkout's URL for an order still waiting for its card hold (`billing` scope). */
  checkout(orderId: string): Promise<Order> {
    return this.json({
      method: "POST",
      path: `${API}/orders/${checkId(orderId, "order_id")}/checkout`,
      retry: false,
    });
  }

  getRun(runId: string): Promise<Run> {
    return this.json({ method: "GET", path: `${API}/runs/${checkId(runId, "run_id")}`, retry: true });
  }

  // --- questions --------------------------------------------------------------------------

  listClarifications(
    filter: { projectId?: string | null; status?: QuestionStatusFilter; limit?: number } = {},
  ): Promise<QuestionSummary[]> {
    return this.json({
      method: "GET",
      path: `${API}/clarifications`,
      query: {
        project_id: filter.projectId ? checkId(filter.projectId, "project_id") : undefined,
        status: filter.status,
        limit: filter.limit,
      },
      retry: true,
    });
  }

  getClarification(questionId: string): Promise<QuestionDetail> {
    return this.json({
      method: "GET",
      path: `${API}/clarifications/${checkId(questionId, "question_id")}`,
      retry: true,
    });
  }

  answerClarification(questionId: string, answer: Answer): Promise<AnswerResult> {
    return this.json({
      method: "POST",
      path: `${API}/clarifications/${checkId(questionId, "question_id")}/answer`,
      json: answer,
      retry: false,
    });
  }

  // --- deliveries -------------------------------------------------------------------------

  getDelivery(deliveryId: string): Promise<DeliveryDetail> {
    return this.json({
      method: "GET",
      path: `${API}/deliveries/${checkId(deliveryId, "delivery_id")}`,
      retry: true,
    });
  }

  /** One delivered file's bytes, by its exact name inside the delivered version. */
  async deliveryFile(deliveryId: string, name: string): Promise<Uint8Array> {
    const encoded = name.split("/").map(encodeURIComponent).join("/");
    const { bytes } = await this.send({
      method: "GET",
      path: `${API}/deliveries/${checkId(deliveryId, "delivery_id")}/files/${encoded}`,
      retry: true,
      slow: true,
    });
    return bytes;
  }

  deliveryReport(deliveryId: string): Promise<DeliveryReport> {
    return this.json({
      method: "GET",
      path: `${API}/deliveries/${checkId(deliveryId, "delivery_id")}/report`,
      retry: true,
    });
  }

  // --- transport --------------------------------------------------------------------------

  private async json<T>(call: Call): Promise<T> {
    return parsed<T>(await this.send(call));
  }

  private url(call: Call): string {
    const url = new URL(this.baseUrl + call.path);
    for (const [key, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private init(call: Call): RequestInit {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": this.userAgent,
      Accept: "application/json",
      ...call.headers,
    };
    let body: RequestInit["body"];
    if (call.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(call.json);
    } else if (call.form) {
      body = call.form();
    }
    const timeout = this.timeoutMs * (call.slow ? 4 : 1);
    return { method: call.method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeout) };
  }

  private delay(attempt: number, response?: Response): number {
    const header = response?.headers.get("retry-after");
    const seconds = header !== null && header !== undefined && /^\d+$/.test(header.trim()) ? Number(header) : null;
    if (seconds !== null) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    return Math.min(this.retry.baseDelayMs * 2 ** (attempt - 1), this.retry.maxDelayMs);
  }

  /** The answer with its whole body read, so a connection lost halfway through is retried too. */
  private async send(call: Call): Promise<Answered> {
    const attempts = call.retry ? Math.max(1, this.retry.attempts) : 1;
    const url = this.url(call);
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      let bytes: Uint8Array;
      try {
        response = await this.fetchImpl(url, this.init(call));
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        if (attempt < attempts) {
          await this.sleep(this.delay(attempt));
          continue;
        }
        throw new SakytiTransportError(call.method, call.path, transportReason(error));
      }
      // Workspace and service quota refusals cannot clear during a short retry loop.
      const quota = call.path === `${API}/verify` && response.status === 429 && !response.headers.has("retry-after");
      if (!quota && TRANSIENT.has(response.status) && attempt < attempts) {
        await this.sleep(this.delay(attempt, response));
        continue;
      }
      if (!response.ok) throw SakytiApiError.from(response, new TextDecoder().decode(bytes), call.method, call.path);
      return { call, status: response.status, bytes };
    }
  }
}

/** The JSON of a successful answer; anything else (a proxy's page) is no answer from the API. */
function parsed<T>({ call, bytes }: Answered): T {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new SakytiTransportError(call.method, call.path, "the answer was not JSON");
  }
}

function transportReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "timed out";
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return `${error.message} (${cause.message})`;
    return error.message;
  }
  return String(error);
}
