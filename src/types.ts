/**
 * The response shapes returned by Sakyti's `/api/v1` public API.
 */

export type UploadState = "received" | "checking" | "accepted" | "rejected";
export type RunState =
  | "queued"
  | "running"
  | "waiting_provider"
  | "blocked"
  | "succeeded"
  | "failed"
  | "cancelled";
export type OrderState = "draft" | "awaiting_payment" | "active" | "completed" | "cancelled";
export type UploadKind = "source_files" | "glossary" | "reference_materials";
export type UpdateMode = "complete" | "additions";
export type FileState =
  | "awaiting_payment"
  | "payment_pending"
  | "in_progress"
  | "delivered"
  | "sample_delivered"
  | "ended"
  | "not_started";
export type Currency = "usd" | "jpy";
export type Scalar = string | number;

export const TERMINAL_RUN_STATES: ReadonlySet<RunState> = new Set(["succeeded", "failed", "cancelled"]);

export interface Upload {
  id: string;
  project_id: string;
  kind: UploadKind;
  filename: string;
  status: UploadState;
  byte_size: number;
  content_checksum: string;
  quantity: number | null;
  quantity_unit: string | null;
  entry_count: number | null;
  open_finding_count: number;
  rejection_code: string | null;
  rejection_params: Record<string, Scalar> | null;
  supersedes_upload_id: string | null;
  lineage_upload_id: string;
  created_at: string;
  /** This version can be sent as an additions-only update; absent when the server does not say. */
  supports_additions?: boolean;
}

export interface Project {
  id: string;
  name: string;
  kind: string;
  source_locale: string | null;
  guidelines: string | null;
  created_at: string;
}

export interface ProjectDetail extends Project {
  lifecycle: string;
  attention: { questions: number; payments: number; failed_uploads: number; findings: number };
  languages: {
    target_locale: string;
    delivered: number;
    in_progress: number;
    sampled: number;
    ended: number;
  }[];
}

export interface NewProject {
  name: string;
  kind?: "text" | "manga";
  source_locale?: string | null;
  guidelines?: string | null;
  creation_key?: string | null;
}

export interface FileLanguage {
  target_locale: string;
  state: FileState;
  delivery_id: string | null;
  sample_delivery_id: string | null;
}

export interface SourceFile {
  lineage_upload_id: string;
  latest_upload_id: string;
  filename: string;
  versions: number;
  current: Upload;
  languages: FileLanguage[];
}

export interface UpdateOffer {
  upload_id: string;
  filename: string;
  target_locale: string;
  delivery_line_id: string;
  series_line_id: string;
  base_run_id: string;
}

export interface ProjectFiles {
  target_locales: string[];
  sources: SourceFile[];
  update_offers: UpdateOffer[];
  checking: Upload[];
  refused: Upload[];
  glossaries: Upload[];
  references: Upload[];
}

export interface Finding {
  finding_id: string;
  kind: string;
  entry_id: string;
  disposition: string;
  position: number | null;
  decision: string | null;
}

export interface Findings {
  upload: Upload;
  findings: Finding[];
}

export interface LinePrice {
  target_locale: string;
  /** In-scope work before reuse: reused + free + billable_quantity. */
  quantity: number;
  reused: number;
  free: number;
  billable_quantity: number;
  unit_price_minor: number;
  rank: number | null;
  price_minor: number;
}

export interface Price {
  currency: Currency;
  lines: LinePrice[];
  /** The shared free draw, counted once: text in units (a word is two), manga in pages. */
  reserve: number;
  minimum_adjustment_minor: number;
  subtotal_minor: number;
}

export type Scope =
  | { kind: "text"; unit: "source_word" | "source_character"; entries: number; total_entries: number; source_quantity: number }
  | { kind: "manga"; total_pages: number; pages: number[] };

interface CandidateBase {
  quote_id: string;
  scope: Scope;
  price: Price;
}
export interface SampleCandidate extends CandidateBase {
  mode: "sample";
}
export interface FullCandidate extends CandidateBase {
  mode: "full";
  restart_line_id: string | null;
}
/** The delivered series one language of an update continues. */
export interface UpdateSeries {
  target_locale: string;
  series_line_id: string;
  base_run_id: string;
}
export interface UpdateCandidate extends CandidateBase {
  mode: "update";
  action: UpdateMode;
  /** The first language's series; `series` lists every ordered language's, in the order asked for. */
  series_line_id: string;
  base_run_id: string;
  series: UpdateSeries[];
  /** Languages asked for that this version changes nothing in: not priced, and not to be ordered. */
  unchanged_targets: string[];
}
export type Candidate = SampleCandidate | FullCandidate | UpdateCandidate;

export interface Meter {
  limit: number;
  held: number;
  used: number;
  remaining: number;
}

export interface Allowance {
  snapshot: string;
  text: Meter;
  pages: (Meter & { kind: "finite"; policy: "verified" | "unverified" | "override" }) | { kind: "unlimited"; held: number; used: number };
}

interface PlanBase {
  project_id: string;
  upload_id: string;
  revision: number;
  allowance: Allowance;
  country: string | null;
}

/** What the inputs can start now: the server's one offer plan, each candidate with its quote_id. */
export type OfferPlan =
  | (PlanBase & { kind: "choice"; selected: "sample" | "full"; sample: SampleCandidate; full: FullCandidate })
  | (PlanBase & { kind: "whole_free"; selected: "sample"; sample: SampleCandidate; purpose: "start" })
  | (PlanBase & {
      kind: "replace_unpaid";
      withdrawals: { order_id: string; revision: number; affected_targets: string[]; release_units: number }[];
      proposed: SampleCandidate;
    })
  | (PlanBase & { kind: "full_only"; selected: "full"; full: FullCandidate; reason: string })
  | (PlanBase & { kind: "update_only"; selected: "update"; update: UpdateCandidate })
  | (PlanBase & { kind: "blocked"; reason: string; recovery: string });

export interface UpdateChoice {
  mode: UpdateMode;
  delivery_line_id: string;
  base_run_id?: string | null;
}

/** One language of an update that covers several. */
export interface LocaleUpdateChoice extends UpdateChoice {
  target_locale: string;
}

/** The inputs a quote is asked for. */
export interface Choice {
  target_locales: string[];
  /** One language's update. */
  update?: UpdateChoice | null;
  /** An update of two or more languages in one order: one entry per target locale, in their order. */
  updates?: LocaleUpdateChoice[];
  selected_pages?: number[];
  /** Left out, the server attaches the project's active files; a list, even empty, replaces them. */
  glossary_upload_ids?: string[];
  reference_upload_ids?: string[];
}

interface StartBase {
  upload_id: string;
  expected_revision: 0;
  quote_id: string;
  country_if_unset: string | null;
  start_key: string;
  rights_attested: boolean;
  /** Sent only when the caller allows it: order despite the file check's open findings. */
  allow_warnings?: true;
}

/** The Start naming one candidate of the plan by its mode and quote_id. */
export type StartChoice =
  | (StartBase & { mode: "sample" })
  | (StartBase & { mode: "full"; restart_line_id: string | null })
  | (StartBase & {
      mode: "update";
      action: UpdateMode;
      series_line_id: string;
      base_run_id: string;
      /** Every language's series, sent when the order updates two or more. */
      series?: UpdateSeries[];
    });

export interface OrderBody {
  target_locales: string[];
  selected_pages?: number[];
  glossary_upload_ids?: string[];
  reference_upload_ids?: string[];
  start: StartChoice;
}

export interface Run {
  id: string;
  order_id: string;
  kind: string;
  status: RunState;
  phase: string | null;
  steps_done: number | null;
  steps_total: number | null;
  target_locale: string | null;
  cancel_requested: boolean;
  failure_code: string | null;
  created_at: string;
  finished_at: string | null;
  delivery_id: string | null;
}

export interface Order {
  id: string;
  project_id: string;
  upload_id: string | null;
  purpose: string;
  status: OrderState;
  currency: string;
  subtotal_minor: number;
  target_locales: string[];
  payment_id: string | null;
  payment_status: string | null;
  requires_payment: boolean;
  checkout_url: string | null;
  replayed: boolean;
  /** This order's own free draw; the workspace's balance is on each quote. */
  allocation: { state: "none" } | { state: "held"; kind: string; reserved: number } | { state: "settled"; kind: string; reserved: number; used: number };
  runs: Run[];
}

export interface Whoami {
  org_id: string;
  org_name: string;
  member_id: string;
  email: string;
  role: string;
  key: {
    id: string;
    name: string;
    prefix: string;
    scopes: string[];
    project_ids: string[] | null;
    expires_at: string | null;
  };
  project_ids: string[] | null;
}

export type QuestionStatusFilter = "open" | "resolved" | "all";

export interface QuestionSummary {
  id: string;
  project_id: string;
  project_name: string;
  target_locale: string | null;
  status: string;
  question: string;
  options: string[];
  default_option: string | null;
  recommended_option: string | null;
  answered_option: string | null;
  entry_count: number;
  created_at: string;
  answered_at: string | null;
}

export interface EvidenceRow {
  label: string | null;
  excerpt: string | null;
  client_key: string | null;
  entry_refs: string[];
  /** The source and delivered text of the row it names, when the current version has it. */
  source: string | null;
  delivered: string | null;
  filename: string | null;
}

export interface QuestionDetail extends QuestionSummary {
  rows: EvidenceRow[];
  answer_note: string | null;
  answered_by_me: boolean;
  delivery_id: string | null;
  rework: { id: string; status: string } | null;
  can_answer: boolean;
}

export interface Answer {
  option?: string | null;
  note?: string | null;
}

export interface AnswerResult {
  question_id: string;
  status: string;
  rework_run_id: string | null;
}

export interface DeliveredFile {
  name: string;
  byte_size: number;
  checksum: string;
  url: string;
}

export interface DeliveryDetail {
  id: string;
  order_line_id: string;
  series_line_id: string;
  run_id: string;
  status: string;
  has_exceptions: boolean;
  delivered_at: string | null;
  project_id: string;
  project_name: string;
  project_kind: string;
  target_locale: string;
  source_filename: string | null;
  version: number;
  superseded_by_id: string | null;
  versions: { id: string; version: number; status: string; delivered_at: string | null }[];
  files: DeliveredFile[];
  quality: {
    has_exceptions: boolean;
    entries_total: number | null;
    words_total: number | null;
    words_clean: number | null;
    page_count: number | null;
    lettered_page_count: number | null;
    clean_page_count: number | null;
  };
  open_questions: number;
  acknowledged: boolean;
  ack: Record<string, unknown> | null;
  expired: boolean;
  package_url: string | null;
}

export interface DeliveryReport {
  kind: string;
  strings_total: number | null;
  strings_delivered: number | null;
  issues: Record<string, number>;
  resolution: Record<string, number>;
  glossary_conflicts: number;
  checks: { code: string; ok: boolean; done: number | null; total: number | null }[];
}

/** Audit data only. Excerpts are the caller's own rows. */
export interface VerifyReport {
  schema: "verify_report.v1";
  report_checksum: string;
  audit_id: string;
  status: "queued" | "complete";
  coverage: { entries_total: number; agent_entries_read: number; agent_stop: string | null };
  counts: { certain: Record<string, number>; judged: Record<string, number> };
  flagged_entries: number;
  top: Array<{ rank: number; key: string; kind: string; source: string; target: string }>;
  fix_offer: {
    strings: number;
    unit: "source_word" | "source_character";
    /** The words or characters of the fix, and how many of them the free allowance covers. */
    source_quantity: number;
    free_quantity: number;
    price_minor: number;
    currency: string;
  };
}
