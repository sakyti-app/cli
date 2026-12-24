#!/usr/bin/env node
/**
 * The `sakyti` CLI (also the package's `cli` bin, so `npx @sakyti/cli <command>` runs it).
 *
 * Exit status: 0 done; 1 refused by the API or by a local check; 2 bad arguments; 3 done in part,
 * with something that needs the developer (a language not updated, a rejected file, open findings,
 * a check or run still going). With `--json` every status but a usage error's prints one document.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { SakytiClient } from "./client.js";
import { resolveCredentials } from "./config.js";
import { ManifestLockError, SakytiApiError, SakytiDeliveryError, SakytiTransportError, SakytiUsageError } from "./errors.js";
import {
  checkLocale,
  findManifest,
  MANIFEST_NAME,
  readManifestIn,
  saveMapping,
  withManifestLock,
  type FileMapping,
  type LockedManifest,
  type Manifest,
} from "./manifest.js";
import { canonicalSource, isInside, protectedReason, toRel, UnsafePathError } from "./paths.js";
import { runMcpServer } from "./server.js";
import type { ProjectFiles, VerifyReport } from "./types.js";
import { USER_AGENT, VERSION } from "./version.js";
import {
  checkPattern,
  describeQuantities,
  formatMoney,
  pullDelivery,
  pushFile,
  quantities,
  sha256Hex,
  type LocaleResult,
  type PushOptions,
  type PushResult,
} from "./workflow.js";

const HELP = `sakyti ${VERSION}: Sakyti localization from the terminal

Usage: sakyti <command> [options]

Commands:
  whoami                      The API key's workspace, member and scopes
  init [files...]             Write or refresh .sakyti.json in this repository
        --project <id> | --create <name> [--source-locale <code>]
        --target <fr,de>  --out-pattern <pattern>  --map <path>=<lineage_upload_id>
  verify <source> [target] --target-locale ja [--source-locale en]
        --agent | --mechanical-only (default in CI)  --fail-on certain|any|none
        --key-column NAME --source-column NAME --target-column NAME
        Accepts file pairs, bilingual PO/XLIFF/CSV/TSV, single-sheet XLSX, or bilingual JSON record arrays
  push [files...]             Upload changed files and order their localization
        --target <fr,de>  --mode update|full  --update-mode complete|additions
        --sample  --rights-attested  --wait-seconds <n>
        --allow-warnings            Order even when the file check left findings open
  status                      The project's files, languages and update offers
  orders <order_id...>        Print current order/run status once (poll until succeeded + delivery ID before pull)  [--checkout]
  questions                   Sakyti's questions  [--status open|resolved|all] [--limit <n>]
  answer <question_id>        Answer a question  --option <text> [--note <text>] | --note <text>
  pull [delivery_id...]       Download delivered files  [--out <dir>] [--out-pattern <pattern>]
  mcp                         Run the MCP server on stdio

Options: --json (machine-readable output), --help, --version
Environment: SAKYTI_API_KEY, SAKYTI_BASE_URL (default https://app.sakyti.com)
Patterns: {locale}, {filename} (the delivered file's name), {source_dir}, {source_name}
  With {locale} in a folder a file keeps its source name (locales/ja/ui.json), else ui.ja.json.
--update-mode additions: the file holds only new and changed entries. XLIFF, PO, CSV/TSV/XLSX
  (with a key/ID column), XML and JSON lists of records take it; unkeyed CSV/TSV/XLSX, key-value
  JSON, .strings, TXT, SRT, DOCX and ZIP do not.
`;

const DEFAULT_PULL_PATTERN = "sakyti/{locale}/{source_dir}/{filename}";

class Exit extends Error {
  constructor(readonly status: number) {
    super(`exit ${status}`);
  }
}

interface Io {
  json: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
}

const OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  project: { type: "string" },
  create: { type: "string" },
  "source-locale": { type: "string" },
  "target-locale": { type: "string" },
  "source-column": { type: "string" },
  "target-column": { type: "string" },
  "key-column": { type: "string" },
  "mechanical-only": { type: "boolean" },
  agent: { type: "boolean" },
  "fail-on": { type: "string" },
  target: { type: "string" },
  "out-pattern": { type: "string" },
  map: { type: "string", multiple: true },
  mode: { type: "string" },
  "update-mode": { type: "string" },
  sample: { type: "boolean" },
  "rights-attested": { type: "boolean" },
  "allow-warnings": { type: "boolean" },
  "wait-seconds": { type: "string" },
  checkout: { type: "boolean" },
  status: { type: "string" },
  limit: { type: "string" },
  option: { type: "string" },
  note: { type: "string" },
  out: { type: "string" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

/** What ends a command with status 1: a refusal, no whole answer, an unusable delivery, an unsafe path, or a held lock. */
type Failure = SakytiApiError | SakytiTransportError | SakytiDeliveryError | UnsafePathError | ManifestLockError;

function isFailure(error: unknown): error is Failure {
  return [SakytiApiError, SakytiTransportError, SakytiDeliveryError, UnsafePathError, ManifestLockError].some((kind) => error instanceof kind);
}

function failureJson(error: Failure): Record<string, unknown> {
  if (error instanceof SakytiApiError || error instanceof SakytiTransportError || error instanceof SakytiDeliveryError) {
    return error.toJSON();
  }
  return { code: error instanceof UnsafePathError ? "unsafe_path" : "mapping_locked", message: error.message };
}

function usage(message: string): never {
  throw new SakytiUsageError(message);
}

function locales(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  return [...new Set(raw.split(",").map((x) => x.trim()).filter(Boolean))].map(checkLocale);
}

function seconds(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) usage(`--wait-seconds takes a whole number; got ${raw}.`);
  return Number(raw);
}

async function client(): Promise<SakytiClient> {
  return new SakytiClient({ ...(await resolveCredentials()), userAgent: USER_AGENT });
}

interface Repo {
  root: string;
  path: string;
  manifest: Manifest;
}

/** The repository of the nearest `.sakyti.json`; a symlinked one is refused before any request. */
async function loadRepo(io: Io): Promise<Repo> {
  const found = await findManifest(process.cwd());
  if (!found) usage(`No ${MANIFEST_NAME} here or above. Run \`sakyti init --project <id>\` first.`);
  const root = await realpath(dirname(found));
  const parsed = await readManifestIn(root);
  if (!parsed) usage(`${found} disappeared while it was being read.`);
  for (const key of parsed.ignored) {
    if (key === "api_key") io.err(`warning: ${MANIFEST_NAME} holds an api_key; it is ignored. Remove it from the repository and rotate the key.`);
    else if (key === "base_url") io.err(`warning: ${MANIFEST_NAME} names a base_url; it is ignored (set SAKYTI_BASE_URL instead).`);
  }
  return { root, path: join(root, MANIFEST_NAME), manifest: parsed.manifest };
}

/**
 * A command-line file argument, resolved once against the directory the command runs in, as its
 * canonical repository-relative path: the key it has in `.sakyti.json`.
 */
async function argPath(repo: Pick<Repo, "root">, arg: string): Promise<string> {
  const source = await canonicalSource(repo.root, resolve(process.cwd(), arg));
  const reason = protectedReason(source.rel);
  if (reason) throw new UnsafePathError(source.rel, reason);
  return source.rel;
}

/**
 * The file a repository-relative path names, resolved against the repository root (never the
 * current directory). Its canonical path must be that same path, so a mapped path that became a
 * symlink to another file is refused rather than read under the wrong lineage.
 */
async function repoFile(repo: Repo, rel: string): Promise<string> {
  const source = await canonicalSource(repo.root, resolve(repo.root, rel));
  if (source.rel !== rel) throw new UnsafePathError(rel, `it is a symlink to ${source.rel}`);
  const reason = protectedReason(source.rel);
  if (reason) throw new UnsafePathError(source.rel, reason);
  return source.real;
}

function lineagePaths(manifest: Manifest): Map<string, string> {
  const out = new Map<string, string>();
  for (const [path, entry] of Object.entries(manifest.files)) {
    if (entry.lineage_upload_id) out.set(entry.lineage_upload_id, path);
  }
  return out;
}

// --- commands -------------------------------------------------------------------------------

async function whoami(io: Io): Promise<number> {
  const me = await (await client()).whoami();
  if (io.json) {
    io.out(JSON.stringify(me, null, 2));
    return 0;
  }
  io.out(`${me.email} (${me.role}) in ${me.org_name}`);
  io.out(`key ${me.key.name} ${me.key.prefix}… scopes: ${me.key.scopes.join(", ")}`);
  io.out(`projects: ${me.project_ids === null ? "every project of the workspace" : me.project_ids.join(", ") || "none"}`);
  return 0;
}

async function verify(io: Io, values: Values, files: string[]): Promise<number> {
  if (!files.length || files.length > 2 || !values["target-locale"]) {
    usage("verify requires a source, an optional target and --target-locale.");
  }
  const waitMs = seconds(values["wait-seconds"], 600) * 1000;
  const fail = values["fail-on"] ?? "certain";
  if (!["certain", "any", "none"].includes(fail)) usage("--fail-on takes certain, any or none.");
  if (values.agent && values["mechanical-only"]) usage("Choose one audit mode.");
  const agent = Boolean(values.agent || (!values["mechanical-only"] && !process.env.CI));
  const fields = {
    source_locale: checkLocale(values["source-locale"] ?? "en"),
    target_locale: checkLocale(values["target-locale"]),
    source_column: values["source-column"],
    target_column: values["target-column"],
    key_column: values["key-column"],
  };
  const uploads: File[] = [];
  let room = 256 * 1024;
  for (const name of files) {
    const info = await stat(name).catch(() => null);
    if (!info?.isFile()) usage(`Cannot read ${name} as a file.`);
    if (info.size > room) usage("Verify accepts at most 256 KiB per audit.");
    const bytes = await readFile(name);
    room -= bytes.length;
    uploads.push(new File([bytes], basename(name)));
  }
  const api = await client();
  const submit = (useAgent: boolean) => api.verify(() => {
    const form = new FormData();
    uploads.forEach((file, i) => form.append(i ? "target" : "source", file));
    for (const [key, value] of Object.entries(fields)) if (value) form.append(key, value);
    form.append("agent", String(useAgent));
    return form;
  }, randomUUID());
  let quota = false;
  let report = await submit(agent).catch((error: unknown) => {
    if (!agent || !(error instanceof SakytiApiError) || error.status !== 429) throw error;
    quota = true;
    io.err(`sakyti: ${error.code}. Showing mechanical results.`);
    return submit(false);
  });
  const deadline = Date.now() + waitMs;
  while (report.status === "queued" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    report = await api.verifyStatus(report.audit_id);
  }
  if (io.json) io.out(JSON.stringify(report, null, 2));
  else {
    const { coverage, fix_offer: offer } = report;
    io.out(`${report.flagged_entries} of ${coverage.entries_total} strings flagged. Agent read ${coverage.agent_entries_read}.`);
    if (coverage.agent_stop) io.out(coverage.agent_stop);
    for (const [kind, count] of Object.entries({ ...report.counts.certain, ...report.counts.judged })) {
      io.out(`${kind} ${count}`);
    }
    for (const item of report.top) io.out(`${item.rank}. ${item.kind} ${JSON.stringify(item.key)} ${JSON.stringify(item.target)}`);
    if (offer.strings) io.out(fixLine(offer));
  }
  if (report.status === "queued") io.err(`Audit ${report.audit_id} is still queued. Repeat verify to resume.`);
  if (quota || report.status === "queued") return 3;
  if (fail === "none") return 0;
  return Object.values(report.counts.certain).some(Boolean) || (fail === "any" && report.flagged_entries > 0) ? 1 : 0;
}

/** The estimate in the portal's words: the price, and what of the free allowance it already counts. */
function fixLine(offer: VerifyReport["fix_offer"]): string {
  const unit = offer.unit === "source_character" ? "character" : "word";
  const free = offer.free_quantity ? ` after ${describeQuantities({ [unit]: offer.free_quantity })} of your free allowance` : "";
  return `Estimated fix for ${offer.strings} ${offer.strings === 1 ? "string" : "strings"} · ${formatMoney(offer.price_minor, offer.currency)}${free}`;
}

/** One key per folder, name and source language: `init --create` run again answers the same project. */
function creationKey(root: string, name: string, sourceLocale: string | null): string {
  return `init_${sha256Hex(new TextEncoder().encode(JSON.stringify([root, name, sourceLocale]))).slice(0, 40)}`;
}

async function init(io: Io, values: Values, files: string[]): Promise<number> {
  // Every argument is checked before `--create` makes a project, so a refused command leaves none behind.
  const targets = locales(values.target);
  const outPattern = values["out-pattern"] ? checkPattern(values["out-pattern"]) : null;
  const sourceLocale = values["source-locale"] ? checkLocale(values["source-locale"]) : null;
  if (values.create && values.map) usage("--map names files of an existing project; it cannot be combined with --create.");
  const api = await client();
  const found = await findManifest(process.cwd());
  const root = await realpath(found ? dirname(found) : process.cwd());
  // From the read of the mapping to its write, so another command's files are never dropped, and
  // two first runs in one folder never make two projects.
  return withManifestLock(root, (locked) => initLocked(io, values, files, { api, root, locked, targets, outPattern, sourceLocale }));
}

interface InitContext {
  api: SakytiClient;
  root: string;
  locked: LockedManifest;
  targets: string[] | null;
  outPattern: string | null;
  sourceLocale: string | null;
}

async function initLocked(io: Io, values: Values, files: string[], context: InitContext): Promise<number> {
  const { api, root, locked, targets, outPattern, sourceLocale } = context;
  let repo: Repo;
  if (await findManifest(process.cwd())) {
    repo = await loadRepo(io);
    if (values.project && values.project.toLowerCase() !== repo.manifest.project_id) {
      usage(`${repo.path} already maps project ${repo.manifest.project_id}.`);
    }
    if (values.create) usage(`${repo.path} already maps project ${repo.manifest.project_id}; run \`sakyti init\` without --create to refresh it.`);
  } else {
    let projectId = values.project;
    for (const arg of files) await argPath({ root }, arg);
    if (values.create) {
      const created = await api.createProject({
        name: values.create,
        kind: "text",
        source_locale: sourceLocale,
        creation_key: creationKey(root, values.create, sourceLocale),
      });
      projectId = created.id;
      io.err(`created project ${created.name} (${created.id})`);
    }
    if (!projectId) usage("Pass --project <id> or --create <name>.");
    repo = {
      root,
      path: join(root, MANIFEST_NAME),
      manifest: { project_id: projectId.toLowerCase(), target_locales: [], out_pattern: null, files: {} },
    };
  }
  if (targets) repo.manifest.target_locales = targets;
  if (outPattern) repo.manifest.out_pattern = outPattern;

  const added: string[] = [];
  for (const arg of files) {
    const rel = await argPath(repo, arg);
    if (!repo.manifest.files[rel]) {
      repo.manifest.files[rel] = { lineage_upload_id: null, latest_upload_id: null };
      added.push(rel);
    }
  }
  // A project just created is mapped before anything else is asked, so a refusal below leaves a
  // mapping that `sakyti init` finishes, never a project no repository names.
  if (values.create) await locked.save(repo.manifest);
  const project = await api.getProject(repo.manifest.project_id);
  repo.manifest.project_id = project.id;
  const pages = await api.projectFiles(project.id);
  for (const pair of values.map ?? []) {
    const [arg, lineage] = pair.split("=");
    if (!arg || !lineage) usage(`--map takes <path>=<lineage_upload_id>; got ${pair}.`);
    const rel = await argPath(repo, arg);
    const source = pages.sources.find((s) => s.lineage_upload_id === lineage.toLowerCase());
    if (!source) usage(`Project ${project.id} has no source file with lineage ${lineage}.`);
    repo.manifest.files[rel] = { lineage_upload_id: source.lineage_upload_id, latest_upload_id: source.latest_upload_id };
  }

  const notes: string[] = [];
  const mapped = lineagePaths(repo.manifest);
  for (const [rel, entry] of Object.entries(repo.manifest.files)) {
    if (entry.lineage_upload_id) {
      const source = pages.sources.find((s) => s.lineage_upload_id === entry.lineage_upload_id);
      if (!source) {
        notes.push(`${rel}: lineage ${entry.lineage_upload_id} is not an accepted source file of this project`);
      } else if (source.latest_upload_id !== entry.latest_upload_id) {
        notes.push(`${rel}: latest version is now ${source.latest_upload_id}`);
        entry.latest_upload_id = source.latest_upload_id;
      }
      continue;
    }
    // Adopt an uploaded file only on an exact byte match no other path claims.
    let bytes: Buffer;
    try {
      bytes = await readFile(await repoFile(repo, rel));
    } catch {
      notes.push(`${rel}: not readable; left unmapped`);
      continue;
    }
    const checksum = `sha256:${sha256Hex(bytes)}`;
    const matches = pages.sources.filter((s) => s.current.content_checksum === checksum && !mapped.has(s.lineage_upload_id));
    if (matches.length === 1) {
      const [match] = matches as [ProjectFiles["sources"][number]];
      entry.lineage_upload_id = match.lineage_upload_id;
      entry.latest_upload_id = match.latest_upload_id;
      mapped.set(match.lineage_upload_id, rel);
      notes.push(`${rel}: matched uploaded file ${match.filename} (${match.lineage_upload_id}) by content`);
    } else if (matches.length > 1) {
      notes.push(`${rel}: ${matches.length} uploaded files have the same content; map it with --map ${rel}=<lineage_upload_id>`);
    }
  }
  await locked.save(repo.manifest);
  if (io.json) {
    io.out(JSON.stringify({ manifest: repo.path, project_id: project.id, added, notes, files: repo.manifest.files }, null, 2));
    return 0;
  }
  io.out(`${repo.path}: project ${project.name} (${project.id})`);
  for (const rel of added) io.out(`  added ${rel}`);
  for (const note of notes) io.out(`  ${note}`);
  io.out(`  ${Object.keys(repo.manifest.files).length} file(s) tracked`);
  return 0;
}

function localeLine(result: LocaleResult): string {
  const label = result.locales.join(", ");
  if (result.action === "skip") return `  ${result.message}`;
  if (result.error && result.recovery) {
    const { order_id: orderId, payment_id: paymentId } = result.recovery;
    return (
      `  ${label}: ${result.action} order ${orderId} was created${paymentId ? ` (payment ${paymentId})` : ""}, ` +
      `but ${result.error.status} ${result.error.code} stopped Checkout; it waits for payment. ` +
      `Open Checkout again with \`sakyti orders ${orderId} --checkout\`, or pay in the portal.`
    );
  }
  if (result.error?.code === "no_answer") {
    return `  ${label}: ${result.action} status unknown — run sakyti orders to verify (${result.error.hint})`;
  }
  if (result.error) return `  ${label}: ${result.action} refused: ${result.error.code}: ${result.error.hint}`;
  const order = result.order;
  if (!order) return `  ${label}: nothing ordered`;
  const amount = formatMoney(order.subtotal_minor, order.currency);
  const size = result.candidate ? describeQuantities(quantities(result.candidate)) : "";
  if (order.requires_payment) {
    const where = order.checkout_url
      ? `confirm the card hold in your browser: ${order.checkout_url}`
      : `pay in the portal, or run \`sakyti orders ${order.id} --checkout\` with a billing key`;
    return `  ${label}: ${result.action} order ${order.id} awaits payment of ${amount} (${size}); ${where}`;
  }
  const runs = order.runs.map((r) => `${r.target_locale ?? "?"} run ${r.id}`).join(", ");
  return `  ${label}: ${result.action} order ${order.id} ${order.status}, ${amount} (${size})${runs ? `; ${runs}` : ""}`;
}

function needsAttention(result: PushResult): boolean {
  if (result.outcome === "refused" || result.outcome === "rejected" || result.outcome === "timeout") return true;
  return result.results.some((r) => r.error || (r.action === "skip" && r.code !== "up_to_date" && r.code !== "no_work"));
}

async function push(io: Io, values: Values, files: string[]): Promise<number> {
  // Arguments first: a conflict is refused before the mapping is read or anything is sent.
  const sample = Boolean(values.sample);
  if (sample && (values.mode === "update" || values["update-mode"] !== undefined)) {
    usage("--sample cannot be combined with an update (--mode update or --update-mode): a sample is never an update.");
  }
  const mode = sample ? "full" : (values.mode ?? "update");
  if (mode !== "update" && mode !== "full") usage(`--mode is update or full; got ${mode}.`);
  const updateMode = values["update-mode"] ?? "complete";
  if (updateMode !== "complete" && updateMode !== "additions") usage(`--update-mode is complete or additions; got ${updateMode}.`);
  const repo = await loadRepo(io);
  const api = await client();
  const targets = locales(values.target) ?? repo.manifest.target_locales;
  const paths = files.length ? await Promise.all(files.map((arg) => argPath(repo, arg))) : Object.keys(repo.manifest.files).sort();
  if (!paths.length) usage(`No files to push: list them, or add them with \`sakyti init <files>\`.`);

  const results: PushResult[] = [];
  let stopped: Failure | null = null;
  for (const rel of [...new Set(paths)]) {
    try {
      const result = await pushOne(repo, api, rel, {
        locales: targets,
        mode,
        updateMode,
        sample,
        rightsAttested: Boolean(values["rights-attested"]),
        allowWarnings: Boolean(values["allow-warnings"]),
        waitMs: seconds(values["wait-seconds"], 600) * 1000,
      });
      results.push(result);
      if (!io.json) printPush(io, result, targets.length > 0);
      if (result.mapping) {
        repo.manifest.files[rel] = result.mapping;
        await saveMapping(repo.root, rel, result.mapping);
      }
    } catch (error) {
      if (!isFailure(error)) throw error;
      stopped = error; // what was pushed before it is still reported
      break;
    }
  }
  if (io.json) {
    io.out(JSON.stringify({ project_id: repo.manifest.project_id, results, ...(stopped ? { error: failureJson(stopped) } : {}) }, null, 2));
  }
  if (stopped) {
    io.err(`sakyti: ${stopped.message}`);
    return 1;
  }
  return results.some(needsAttention) ? 3 : 0;
}

async function pushOne(repo: Repo, api: SakytiClient, rel: string, options: PushOptions): Promise<PushResult> {
  const real = await repoFile(repo, rel);
  const mapping: FileMapping | null = repo.manifest.files[rel] ?? null;
  const others = new Set(
    Object.entries(repo.manifest.files)
      .filter(([path, entry]) => path !== rel && entry.lineage_upload_id)
      .map(([, entry]) => entry.lineage_upload_id as string),
  );
  return pushFile(
    { client: api, projectId: repo.manifest.project_id, mappedLineages: others },
    rel,
    new Uint8Array(await readFile(real)),
    mapping?.lineage_upload_id ? mapping : null,
    options,
  );
}

function printPush(io: Io, result: PushResult, targeted: boolean): void {
  const { path: rel, upload } = result;
  const size = upload?.quantity !== null && upload?.quantity !== undefined ? ` (${upload.quantity} ${upload.quantity_unit ?? "units"})` : "";
  if (result.refusal) io.out(`${rel}: ${result.outcome}: ${result.refusal.message}`);
  else if (result.outcome === "unchanged") io.out(`${rel}: unchanged since version ${upload?.id}${size}`);
  else io.out(`${rel}: version ${upload?.id} accepted${size}`);
  for (const line of result.results) io.out(localeLine(line));
  if (!result.refusal && !result.results.length && !targeted && result.outcome !== "unchanged") {
    io.out("  no target languages: pass --target or set target_locales with `sakyti init --target`");
  }
}

async function status(io: Io): Promise<number> {
  const repo = await loadRepo(io);
  const api = await client();
  const project = await api.getProject(repo.manifest.project_id);
  const files = await api.projectFiles(project.id);
  if (io.json) {
    io.out(JSON.stringify({ project, files }, null, 2));
    return 0;
  }
  const paths = lineagePaths(repo.manifest);
  io.out(`${project.name} (${project.id}): ${project.lifecycle}; ${api.portalProjectUrl(project.id)}`);
  for (const source of files.sources) {
    const path = paths.get(source.lineage_upload_id) ?? `(not in ${MANIFEST_NAME}) ${source.filename}`;
    io.out(`${path}: ${source.versions} version(s), latest ${source.latest_upload_id}`);
    for (const language of source.languages) {
      io.out(`  ${language.target_locale}: ${language.state}${language.delivery_id ? ` (delivery ${language.delivery_id})` : ""}`);
    }
  }
  for (const offer of files.update_offers) {
    io.out(`update offer: ${offer.filename} ${offer.target_locale} from upload ${offer.upload_id}`);
  }
  if (files.checking.length) io.out(`${files.checking.length} upload(s) still being checked`);
  if (files.refused.length) io.out(`${files.refused.length} upload(s) rejected`);
  if (project.attention.questions) io.out(`${project.attention.questions} open question(s): run \`sakyti questions\``);
  return 0;
}

async function orders(io: Io, values: Values, ids: string[]): Promise<number> {
  if (!ids.length) usage("Pass one or more order ids.");
  const api = await client();
  const shown = [];
  for (const id of ids) {
    let order = await api.getOrder(id);
    if (values.checkout && order.requires_payment) order = await api.checkout(id);
    shown.push(order);
    if (io.json) continue;
    io.out(`order ${order.id}: ${order.status}, ${order.purpose}, ${formatMoney(order.subtotal_minor, order.currency)}, ${order.target_locales.join(", ")}`);
    if (order.requires_payment) {
      io.out(order.checkout_url ? `  confirm the card hold in your browser: ${order.checkout_url}` : "  awaits payment: add --checkout for a Checkout link");
    }
    for (const run of order.runs) {
      io.out(`  ${run.target_locale ?? "?"} run ${run.id}: ${run.status}${run.phase ? ` (${run.phase})` : ""}${run.delivery_id ? `, delivery ${run.delivery_id}` : ""}`);
    }
  }
  if (io.json) io.out(JSON.stringify(shown, null, 2));
  return 0;
}

async function questions(io: Io, values: Values): Promise<number> {
  const api = await client();
  const found = await findManifest(process.cwd());
  const projectId = values.project ?? (found ? (await loadRepo(io)).manifest.project_id : null);
  const state = values.status ?? "open";
  if (state !== "open" && state !== "resolved" && state !== "all") usage(`--status is open, resolved or all; got ${state}.`);
  const limit = values.limit ? Number(values.limit) : 20;
  const summaries = await api.listClarifications({ projectId, status: state, limit });
  const details = [];
  for (const summary of summaries) details.push(await api.getClarification(summary.id));
  if (io.json) {
    io.out(JSON.stringify(details, null, 2));
    return 0;
  }
  if (!details.length) io.out(`No ${state} questions.`);
  for (const q of details) {
    io.out(`${q.id} [${q.status}${q.target_locale ? `, ${q.target_locale}` : ""}] ${q.question}`);
    io.out(`  options: ${q.options.map((o) => (o === q.recommended_option ? `${o} (recommended)` : o)).join(" | ") || "none"}`);
    for (const row of q.rows) {
      io.out(`  ${row.client_key ?? row.label ?? "(no key)"}: ${row.excerpt ?? ""}`);
    }
    if (q.answered_option || q.answer_note) io.out(`  answered: ${q.answered_option ?? ""}${q.answer_note ? ` (${q.answer_note})` : ""}`);
  }
  return 0;
}

async function answer(io: Io, values: Values, ids: string[]): Promise<number> {
  const [id] = ids;
  if (!id || ids.length > 1) usage("Pass exactly one question id.");
  if (values.option === undefined && values.note === undefined) usage("Pass --option <text>, --note <text>, or both.");
  const result = await (await client()).answerClarification(id, { option: values.option ?? null, note: values.note ?? null });
  if (io.json) io.out(JSON.stringify(result, null, 2));
  else io.out(`${result.question_id}: ${result.status}${result.rework_run_id ? `; rework run ${result.rework_run_id}` : "; kept for the next run"}`);
  return 0;
}

async function pull(io: Io, values: Values, ids: string[]): Promise<number> {
  const api = await client();
  const written: string[] = [];
  const pulled = [];
  if (ids.length) {
    const outDir = resolve(process.cwd(), values.out ?? ".");
    await mkdir(outDir, { recursive: true });
    const root = await realpath(outDir);
    const claimed = new Set<string>();
    for (const id of ids) {
      const result = await pullDelivery(api, id, {
        root,
        pattern: values["out-pattern"] ?? "{filename}",
        values: { sourceDir: "", sourceName: "" },
        protect: true,
        claimed,
      });
      pulled.push(result);
      written.push(...result.written.map((rel) => join(root, rel)));
    }
  } else {
    const repo = await loadRepo(io);
    const pattern = values["out-pattern"] ?? repo.manifest.out_pattern ?? DEFAULT_PULL_PATTERN;
    let root = repo.root;
    if (values.out) {
      const outDir = resolve(process.cwd(), values.out);
      await mkdir(outDir, { recursive: true });
      root = await realpath(outDir);
    }
    // A delivered file never overwrites a mapped source file, wherever `--out` points.
    const sources = Object.keys(repo.manifest.files).map((path) => join(repo.root, path));
    const claimed = new Set(sources.filter((path) => isInside(root, path)).map((path) => toRel(root, path)));
    const files = await api.projectFiles(repo.manifest.project_id);
    const paths = lineagePaths(repo.manifest);
    for (const source of files.sources) {
      const path = paths.get(source.lineage_upload_id);
      if (!path) continue;
      const slash = path.lastIndexOf("/");
      for (const language of source.languages) {
        if (!language.delivery_id) continue;
        const result = await pullDelivery(api, language.delivery_id, {
          root,
          pattern,
          values: { sourceDir: slash < 0 ? "" : path.slice(0, slash), sourceName: path.slice(slash + 1) },
          protect: true,
          claimed,
        });
        pulled.push(result);
        written.push(...result.written.map((rel) => (isInside(repo.root, join(root, rel)) ? toRel(repo.root, join(root, rel)) : join(root, rel))));
      }
    }
  }
  for (const { delivery, report_error: reason } of pulled) {
    if (reason) io.err(`warning: the files of delivery ${delivery.id} were written, but its quality report could not be read: ${reason}`);
  }
  if (io.json) {
    io.out(JSON.stringify({ written, deliveries: pulled }, null, 2));
    return 0;
  }
  for (const result of pulled) {
    const d = result.delivery;
    io.out(`delivery ${d.id} (${d.target_locale}, version ${d.version}${d.superseded_by_id ? `, superseded by ${d.superseded_by_id}` : ""}): ${result.written.length} file(s)`);
    if (result.report) {
      const r = result.report;
      io.out(`  ${r.strings_delivered ?? "?"}/${r.strings_total ?? "?"} strings, ${r.open_questions} open question(s), checks: ${r.checks.map((c) => `${c.code} ${c.ok ? "ok" : "not ok"}`).join(", ")}`);
    }
  }
  for (const path of written) io.out(`wrote ${path}`);
  if (!pulled.length) io.out("Nothing delivered yet.");
  return 0;
}

// --- entry ----------------------------------------------------------------------------------

export async function main(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    io.err(`sakyti: ${(error as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  io.json = Boolean(values.json);
  const [command, ...rest] = positionals;
  if (values.version) {
    io.out(VERSION);
    return 0;
  }
  if (values.help || !command) {
    io.out(HELP);
    return command || values.help ? 0 : 2;
  }
  try {
    switch (command) {
      case "whoami":
        return await whoami(io);
      case "init":
        return await init(io, values, rest);
      case "verify":
        return await verify(io, values, rest);
      case "push":
        return await push(io, values, rest);
      case "status":
        return await status(io);
      case "orders":
        return await orders(io, values, rest);
      case "questions":
        return await questions(io, values);
      case "answer":
        return await answer(io, values, rest);
      case "pull":
        return await pull(io, values, rest);
      case "mcp":
        await runMcpServer();
        throw new Exit(-1);
      default:
        io.err(`sakyti: unknown command ${JSON.stringify(command)}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof Exit) return error.status;
    if (isFailure(error)) {
      if (io.json) io.out(JSON.stringify({ error: failureJson(error) }, null, 2));
      io.err(`sakyti: ${error.message}`);
      return 1;
    }
    if (error instanceof SakytiUsageError) {
      io.err(`sakyti: ${error.message}`);
      return 2;
    }
    throw error;
  }
}

const io: Io = {
  json: false,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};
main(process.argv.slice(2), io).then(
  (status) => {
    if (status >= 0) process.exitCode = status;
  },
  (error: unknown) => {
    process.stderr.write(`sakyti: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  },
);
