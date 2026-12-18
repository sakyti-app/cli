/**
 * `.sakyti.json`: which Sakyti project a repository localizes and which uploaded file each of its
 * source files is. A source file is keyed by its repository-relative path, so two files named
 * `ui.json` in different folders stay two files, each with its own lineage (the id of its first
 * upload) and its latest upload. A file listed with null ids has not been uploaded yet.
 *
 * The file holds no secret and no base URL; a key named `base_url` or `api_key` is ignored. It is
 * read only as a regular file: a `.sakyti.json` that is a symlink is refused before any request.
 *
 * ```json
 * {
 *   "project_id": "…",
 *   "target_locales": ["fr", "de"],
 *   "out_pattern": "{source_dir}/locales/{locale}/{filename}",
 *   "files": {
 *     "app/ui.json": { "lineage_upload_id": "…", "latest_upload_id": "…" }
 *   }
 * }
 * ```
 */

import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";

import { checkId } from "./client.js";
import { SakytiUsageError } from "./errors.js";
import { relativeSegments, UnsafePathError } from "./paths.js";

export const MANIFEST_NAME = ".sakyti.json";
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export interface FileMapping {
  lineage_upload_id: string | null;
  latest_upload_id: string | null;
}

export interface Manifest {
  project_id: string;
  target_locales: string[];
  out_pattern: string | null;
  files: Record<string, FileMapping>;
}

export interface ParsedManifest {
  manifest: Manifest;
  /** Top-level keys present and ignored; `base_url` and `api_key` among them are never used. */
  ignored: string[];
}

const KNOWN = new Set(["project_id", "target_locales", "out_pattern", "files"]);

export function checkLocale(locale: string): string {
  if (!LOCALE.test(locale)) throw new SakytiUsageError(`${JSON.stringify(locale)} is not a language code like fr or pt-BR.`);
  return locale;
}

function nullableId(value: unknown, where: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new SakytiUsageError(`${where} must be a UUID or null.`);
  return checkId(value, where);
}

export function parseManifest(text: string, where = MANIFEST_NAME): ParsedManifest {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new SakytiUsageError(`${where} is not valid JSON.`);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new SakytiUsageError(`${where} must hold a JSON object.`);
  }
  const record = body as Record<string, unknown>;
  if (typeof record.project_id !== "string") throw new SakytiUsageError(`${where} needs a project_id.`);
  const projectId = checkId(record.project_id, `${where} project_id`);
  const locales = record.target_locales ?? [];
  if (!Array.isArray(locales) || !locales.every((x) => typeof x === "string")) {
    throw new SakytiUsageError(`${where} target_locales must be a list of language codes.`);
  }
  const outPattern = record.out_pattern;
  if (outPattern !== undefined && outPattern !== null && typeof outPattern !== "string") {
    throw new SakytiUsageError(`${where} out_pattern must be a string.`);
  }
  const files: Record<string, FileMapping> = {};
  const rawFiles = record.files ?? {};
  if (typeof rawFiles !== "object" || rawFiles === null || Array.isArray(rawFiles)) {
    throw new SakytiUsageError(`${where} files must be an object keyed by repository path.`);
  }
  for (const [path, value] of Object.entries(rawFiles as Record<string, unknown>)) {
    relativeSegments(path);
    if (typeof value !== "object" || value === null) {
      throw new SakytiUsageError(`${where} files[${JSON.stringify(path)}] must be an object.`);
    }
    const entry = value as Record<string, unknown>;
    files[path] = {
      lineage_upload_id: nullableId(entry.lineage_upload_id, `files[${path}].lineage_upload_id`),
      latest_upload_id: nullableId(entry.latest_upload_id, `files[${path}].latest_upload_id`),
    };
  }
  return {
    manifest: {
      project_id: projectId,
      target_locales: (locales as string[]).map(checkLocale),
      out_pattern: typeof outPattern === "string" ? outPattern : null,
      files,
    },
    ignored: Object.keys(record).filter((key) => !KNOWN.has(key)),
  };
}

export function serializeManifest(manifest: Manifest): string {
  const files: Record<string, FileMapping> = {};
  for (const path of Object.keys(manifest.files).sort()) {
    const entry = manifest.files[path] as FileMapping;
    files[path] = { lineage_upload_id: entry.lineage_upload_id, latest_upload_id: entry.latest_upload_id };
  }
  const body: Record<string, unknown> = { project_id: manifest.project_id };
  if (manifest.target_locales.length) body.target_locales = manifest.target_locales;
  if (manifest.out_pattern) body.out_pattern = manifest.out_pattern;
  body.files = files;
  return `${JSON.stringify(body, null, 2)}\n`;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * The nearest `.sakyti.json` entry at or above `start`, or null. An entry is found by `lstat`, so
 * a symlink, even a dangling one, is found here and refused when it is read (`readManifestIn`).
 */
export async function findManifest(start: string): Promise<string | null> {
  let dir = start;
  for (;;) {
    const candidate = join(dir, MANIFEST_NAME);
    try {
      await lstat(candidate);
      return candidate;
    } catch (error) {
      if (!missing(error)) throw error;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

/**
 * `.sakyti.json` directly in `root`, or null when no entry of that name exists. A symlink is
 * refused wherever it leads (another file of the repository, outside it, or nowhere), before
 * anything is read; the file is then opened without following a symlink.
 */
export async function readManifestIn(root: string): Promise<ParsedManifest | null> {
  const path = join(root, MANIFEST_NAME);
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  if (info.isSymbolicLink()) throw new UnsafePathError(path, "it is a symlink; the mapping file must be a regular file");
  if (!info.isFile()) throw new UnsafePathError(path, "not a regular file");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return parseManifest(await handle.readFile("utf8"), path);
  } finally {
    await handle.close();
  }
}
