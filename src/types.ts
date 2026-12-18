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
export type FileState = "in_progress" | "delivered" | "sample_delivered" | "ended" | "not_started";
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

export interface PriceLine {
  target_locale: string;
  unit: string;
  quantity: number;
  billable_quantity: number;
  unit_price_minor: number;
  price_minor: number;
}

export interface Quote {
  currency: string;
  subtotal_minor: number;
  requires_payment: boolean;
  free_reserved: number;
  available: number | null;
  lines: PriceLine[];
  update_mode: UpdateMode | null;
  series_line_id: string | null;
  base_run_id: string | null;
  sample_entry_count: number | null;
  selected_pages: number[];
}

export interface UpdateChoice {
  mode: UpdateMode;
  delivery_line_id: string;
  base_run_id?: string | null;
}

export interface Choice {
  target_locales: string[];
  sample?: boolean;
  update?: UpdateChoice | null;
  selected_pages?: number[];
  glossary_upload_ids?: string[];
  reference_upload_ids?: string[];
}

export interface OrderBody extends Choice {
  start_key: string;
  quoted_subtotal_minor: number;
  quoted_currency: Currency;
  rights_attested?: boolean;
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
  words_total: number | null;
  words_clean: number | null;
  issues: Record<string, number>;
  resolution: Record<string, number>;
  glossary_conflicts: number;
  checks: { code: string; ok: boolean; done: number | null; total: number | null }[];
  open_questions: number;
  flagged_strings: number;
}
