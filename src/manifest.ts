/**
 * `.sakyti.json`: which Sakyti project a repository localizes and which uploaded file each of its
 * source files is. A source file is keyed by its repository-relative path, so two files named
 * `ui.json` in different folders stay two files, each with its own lineage (the id of its first
 * upload) and its latest upload. A file listed with null ids has not been uploaded yet.
 *
 * The file holds no secret and no base URL; a key named `base_url` or `api_key` is ignored. It is
 * read only as a regular file: a `.sakyti.json` that is a symlink is refused before any request.
 *
 * It is changed only under `withManifestLock`, by reading it, changing what was read and renaming a
 * complete new file over it, so commands running at the same time keep each other's entries.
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

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { checkId } from "./client.js";
import { ManifestLockError, SakytiUsageError } from "./errors.js";
import { relativeSegments, UnsafePathError, writeInside } from "./paths.js";

export const MANIFEST_NAME = ".sakyti.json";
export const LOCK_NAME = `${MANIFEST_NAME}.lock`;
/** A held lock is touched this often; one untouched for `STALE_MS` was left by a killed command. */
const HEARTBEAT_MS = 2_000;
const STALE_MS = 15_000;
const LOCK_WAIT_MS = 120_000;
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

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function missing(error: unknown): boolean {
  return errno(error) === "ENOENT";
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

/** The manifest while its lock is held: what is saved replaces what no other command could change. */
export interface LockedManifest {
  save(manifest: Manifest): Promise<void>;
}

async function lockToken(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/** Remove the lock file if its holder stopped touching it. */
async function breakStale(path: string): Promise<void> {
  const token = await lockToken(path);
  const info = await lstat(path).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (token === null || !info || Date.now() - info.mtimeMs < STALE_MS) return;
  // Only one waiter can move a given lock file aside. If it was replaced since it was read, the
  // file moved is a new holder's: it goes back, and `save` refuses should it have lost its place.
  const aside = `${path}.${randomUUID()}`;
  try {
    await rename(path, aside);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  if ((await lockToken(aside)) !== token) await link(aside, path).catch(() => undefined);
  await unlink(aside);
}

/**
 * Run `work` holding `.sakyti.json.lock` in `root` (canonical), created exclusively. A second
 * command waits up to `waitMs` for it, with growing, uneven pauses, and takes over a stale one.
 */
export async function withManifestLock<T>(
  root: string,
  work: (locked: LockedManifest) => Promise<T>,
  waitMs = LOCK_WAIT_MS,
): Promise<T> {
  const path = join(root, LOCK_NAME);
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  let handle;
  for (let pause = 25; !handle; pause = Math.min(pause * 2, 1_000)) {
    try {
      handle = await open(path, "wx", 0o644);
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      await breakStale(path);
      if (Date.now() >= deadline) {
        throw new ManifestLockError(`Another sakyti command is still changing ${MANIFEST_NAME} (it holds ${path}). Wait for it to finish, then run this again.`);
      }
      await new Promise((resolve) => setTimeout(resolve, pause * (0.5 + Math.random() / 2)));
    }
  }
  const held = handle;
  const touch = setInterval(() => {
    const now = new Date();
    held.utimes(now, now).catch(() => undefined);
  }, HEARTBEAT_MS);
  try {
    await held.writeFile(token);
    return await work({
      save: async (manifest) => {
        if ((await lockToken(path)) !== token) {
          throw new ManifestLockError(`${MANIFEST_NAME} was not saved: this command was suspended and another one took over ${path}. Run it again.`);
        }
        await writeInside(root, MANIFEST_NAME, new TextEncoder().encode(serializeManifest(manifest)));
      },
    });
  } finally {
    clearInterval(touch);
    await held.close();
    if ((await lockToken(path)) === token) await unlink(path);
  }
}

/** Store one file's mapping in the manifest as it is now on disk, keeping every other entry. */
export async function saveMapping(root: string, path: string, mapping: FileMapping): Promise<void> {
  await withManifestLock(root, async (locked) => {
    const current = await readManifestIn(root);
    if (!current) throw new ManifestLockError(`${join(root, MANIFEST_NAME)} disappeared while it was being updated.`);
    current.manifest.files[path] = mapping;
    await locked.save(current.manifest);
  });
}
