/**
 * Path containment for every file Sakyti's tools read or write on the developer's machine.
 *
 * A relative path is a list of plain segments: no absolute path, no drive letter, no backslash,
 * no NUL, no empty, `.` or `..` segment. A path is judged by where it really is: each existing
 * component is resolved (`realpath`), so a symlink, at any depth, that leads outside the root is
 * refused. A file is written to a temporary name created exclusively in its canonical directory
 * and renamed over the destination, so a symlink planted at the destination is replaced, never
 * followed. Protected paths (the git directory, `.github/`, lockfiles, `package.json`, action
 * metadata, `.sakyti.json`) are judged on the canonical path, after every symlink is resolved.
 */

import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";

export class UnsafePathError extends Error {
  override readonly name = "UnsafePathError";

  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`Refused ${JSON.stringify(path)}: ${reason}.`);
  }
}

const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "deno.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "composer.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "go.sum",
  "pubspec.lock",
  "Podfile.lock",
  "packages.lock.json",
  "flake.lock",
]);
const PROTECTED_NAMES = new Map([
  ["package.json", "package.json"],
  ["action.yml", "action metadata"],
  ["action.yaml", "action metadata"],
  [".gitmodules", "git configuration"],
  [".gitattributes", "git configuration"],
  [".npmrc", "package manager configuration"],
  [".sakyti.json", "the Sakyti mapping file"],
]);

/** The plain segments of a relative POSIX path, or a refusal. */
export function relativeSegments(rel: string): string[] {
  if (typeof rel !== "string" || rel.length === 0) throw new UnsafePathError(String(rel), "empty path");
  if (rel.includes("\0")) throw new UnsafePathError(rel, "NUL byte in path");
  if (rel.includes("\\")) throw new UnsafePathError(rel, "backslash in path");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new UnsafePathError(rel, "absolute path");
  const segments = rel.split("/");
  for (const segment of segments) {
    if (segment === "") throw new UnsafePathError(rel, "empty path segment");
    if (segment === "." || segment === "..") throw new UnsafePathError(rel, "path traversal");
  }
  return segments;
}

/** Why a canonical repository-relative path may not be read or written, or null. */
export function protectedReason(rel: string): string | null {
  const segments = rel.split("/");
  if (segments.includes(".git")) return "inside the git directory";
  if (segments.includes(".github")) return "inside .github/ (workflows and repository settings)";
  const name = basename(rel);
  if (LOCKFILES.has(name)) return "a lockfile";
  const named = PROTECTED_NAMES.get(name);
  if (named) return named;
  if (name === ".env" || name.startsWith(".env.")) return "an environment file";
  return null;
}

export function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** The repository-relative POSIX form of an absolute path inside `root`. */
export function toRel(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Where a file read from `abs` really is: its canonical path, which must be a regular file inside
 * `root` (itself canonical). Returns the canonical repository-relative path.
 */
export async function canonicalSource(root: string, abs: string): Promise<{ real: string; rel: string }> {
  let real: string;
  try {
    real = await realpath(abs);
  } catch (error) {
    throw new UnsafePathError(abs, errno(error) === "ENOENT" ? "no such file (or a dangling symlink)" : String(error));
  }
  if (!isInside(root, real) || real === root) {
    throw new UnsafePathError(toRel(root, abs) || abs, "it resolves outside the root directory");
  }
  const info = await lstat(real);
  if (!info.isFile()) throw new UnsafePathError(toRel(root, abs), "not a regular file");
  return { real, rel: toRel(root, real) };
}

export interface PlannedWrite {
  /** The canonical directory the file goes into, once missing directories are created. */
  dir: string;
  /** Path segments below `dir` still to be created (empty when `dir` exists). */
  missing: string[];
  name: string;
  /** The canonical repository-relative destination. */
  rel: string;
}

/**
 * Resolve where `segments` lands under `root` (canonical) without writing anything. Every
 * existing ancestor is resolved; a symlinked ancestor must lead to a directory inside `root`.
 * The destination itself must not be a symlink or a directory.
 */
export async function planWrite(root: string, segments: string[]): Promise<PlannedWrite> {
  const shown = segments.join("/");
  let dir = root;
  const parents = segments.slice(0, -1);
  const name = segments[segments.length - 1] as string;
  for (let index = 0; index < parents.length; index++) {
    const next = join(dir, parents[index] as string);
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (errno(error) !== "ENOENT") throw error;
      const missing = parents.slice(index);
      return { dir, missing, name, rel: toRel(root, join(dir, ...missing, name)) };
    }
    if (info.isSymbolicLink()) {
      let real: string;
      try {
        real = await realpath(next);
      } catch {
        throw new UnsafePathError(shown, "an ancestor is a dangling symlink");
      }
      if (!isInside(root, real)) throw new UnsafePathError(shown, "an ancestor is a symlink leading outside the root");
      if (!(await lstat(real)).isDirectory()) throw new UnsafePathError(shown, "an ancestor is not a directory");
      dir = real;
    } else if (info.isDirectory()) {
      dir = next;
    } else {
      throw new UnsafePathError(shown, "an ancestor is not a directory");
    }
  }
  const destination = join(dir, name);
  try {
    const info = await lstat(destination);
    if (info.isSymbolicLink()) throw new UnsafePathError(shown, "the destination is a symlink");
    if (!info.isFile()) throw new UnsafePathError(shown, "the destination is not a regular file");
  } catch (error) {
    if (error instanceof UnsafePathError) throw error;
    if (errno(error) !== "ENOENT") throw error;
  }
  return { dir, missing: [], name, rel: toRel(root, destination) };
}

export interface StagedWrite {
  plan: PlannedWrite;
  dir: string;
  destination: string;
  temporary: string;
}

/** Verify `destination` is still a safe regular-file target inside `root` right before write/rename. */
async function assertSafeDestination(root: string, dir: string, plan: PlannedWrite, protect: boolean): Promise<string> {
  const real = await realpath(dir);
  if (!isInside(root, real)) throw new UnsafePathError(plan.rel, "the directory resolves outside the root");
  const destination = join(real, plan.name);
  const actualRel = toRel(root, destination);
  if (actualRel !== plan.rel) {
    throw new UnsafePathError(plan.rel, `a symlink on the way redirects ${plan.rel} to ${actualRel}`);
  }
  if (protect) {
    const reason = protectedReason(actualRel);
    if (reason) throw new UnsafePathError(actualRel, reason);
  }
  const info = await lstat(destination).catch((error: unknown) => {
    if (errno(error) === "ENOENT") return null;
    throw error;
  });
  if (info && (info.isSymbolicLink() || !info.isFile())) {
    throw new UnsafePathError(plan.rel, "the destination became a symlink or a directory");
  }
  return destination;
}

/** Create missing directories, validate destination safety, and write `bytes` to a sibling temp file. */
export async function stageWrite(
  root: string,
  plan: PlannedWrite,
  bytes: Uint8Array,
  protect = false,
): Promise<StagedWrite> {
  let dir = plan.dir;
  for (const segment of plan.missing) {
    const next = join(dir, segment);
    try {
      await mkdir(next);
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
    }
    const info = await lstat(next);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new UnsafePathError(plan.rel, "a directory on the way was replaced while writing");
    }
    dir = next;
  }
  const destination = await assertSafeDestination(root, dir, plan, protect);
  const real = await realpath(dir);
  const temporary = join(real, `.${plan.name}.sakyti-${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", 0o644);
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  return { plan, dir: real, destination, temporary };
}

export interface CommitHooks {
  /** Called right after each staged item is renamed into place, before the next item is validated. */
  afterCommitItem?: (destination: string, index: number) => Promise<void> | void;
}

/** Back up an existing regular file at `destination` to a sibling temp path before overwriting it. */
async function backupExistingFile(dir: string, plan: PlannedWrite, destination: string): Promise<string | null> {
  const backup = join(dir, `.${plan.name}.sakyti-${randomBytes(6).toString("hex")}.bak`);
  try {
    await link(destination, backup);
  } catch (error) {
    const code = errno(error);
    if (code === "ENOENT") return null;
    if (
      code !== "EPERM" &&
      code !== "EISDIR" &&
      code !== "ENOTSUP" &&
      code !== "ENOSYS" &&
      code !== "EXDEV" &&
      code !== "EMLINK"
    ) {
      throw error;
    }
    const info = await lstat(destination).catch((statErr: unknown) => {
      if (errno(statErr) === "ENOENT") return null;
      throw statErr;
    });
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new UnsafePathError(plan.rel, "the destination became a symlink or a directory");
    }
    const handle = await open(backup, "wx", info.mode & 0o777);
    try {
      await handle.writeFile(await readFile(destination));
    } catch (copyErr) {
      await handle.close().catch(() => undefined);
      await unlink(backup).catch(() => undefined);
      throw copyErr;
    }
    await handle.close();
    return backup;
  }
  try {
    const info = await lstat(backup);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new UnsafePathError(plan.rel, "the destination became a symlink or a directory");
    }
    return backup;
  } catch (error) {
    await unlink(backup).catch(() => undefined);
    throw error;
  }
}

/**
 * Stage every file first, back up any existing destination before replacing it, and re-validate
 * every destination before rename. If any file fails safety validation, staging, or rename,
 * already-committed files are rolled back (restoring backups and removing newly created files),
 * and all temporary and backup files are cleaned up in `finally`.
 */
export async function commitWrites(
  root: string,
  items: { plan: PlannedWrite; bytes: Uint8Array }[],
  protect = false,
  hooks?: CommitHooks,
): Promise<string[]> {
  const staged: StagedWrite[] = [];
  const committed: { dir: string; plan: PlannedWrite; destination: string; backup: string | null }[] = [];
  const pendingBackups = new Set<string>();
  const preservedBackups = new Set<string>();
  try {
    for (const { plan, bytes } of items) {
      staged.push(await stageWrite(root, plan, bytes, protect));
    }
    // Re-validate every destination right before replacing any existing file.
    for (const item of staged) {
      await assertSafeDestination(root, item.dir, item.plan, protect);
    }
    const destinations: string[] = [];
    for (let index = 0; index < staged.length; index++) {
      const item = staged[index] as StagedWrite;
      const destination = await assertSafeDestination(root, item.dir, item.plan, protect);
      const backup = await backupExistingFile(item.dir, item.plan, destination);
      if (backup) pendingBackups.add(backup);
      await rename(item.temporary, destination);
      item.temporary = "";
      committed.push({ dir: item.dir, plan: item.plan, destination, backup });
      destinations.push(destination);
      if (hooks?.afterCommitItem) await hooks.afterCommitItem(destination, index);
    }
    return destinations;
  } catch (error) {
    for (let index = committed.length - 1; index >= 0; index--) {
      const entry = committed[index] as {
        dir: string;
        plan: PlannedWrite;
        destination: string;
        backup: string | null;
      };
      let safeDestination: string;
      try {
        // Re-validate ancestor directories and destination before touching disk during rollback.
        safeDestination = await assertSafeDestination(root, entry.dir, entry.plan, protect);
      } catch {
        if (entry.backup) preservedBackups.add(entry.backup);
        continue;
      }
      if (entry.backup) {
        try {
          await rename(entry.backup, safeDestination);
          pendingBackups.delete(entry.backup);
        } catch {
          preservedBackups.add(entry.backup);
        }
      } else {
        await unlink(safeDestination).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    for (const item of staged) {
      if (item.temporary) await unlink(item.temporary).catch(() => undefined);
    }
    for (const backup of pendingBackups) {
      if (!preservedBackups.has(backup)) await unlink(backup).catch(() => undefined);
    }
  }
}

/** Write `bytes` where `plan` says, creating missing directories one at a time. */
export async function commitWrite(root: string, plan: PlannedWrite, bytes: Uint8Array): Promise<string> {
  const [destination] = await commitWrites(root, [{ plan, bytes }]);
  return destination as string;
}

/**
 * The canonical directory `rel` names under `root`, created when missing. An existing symlinked
 * component must lead to a directory inside `root`; "." names `root` itself.
 */
export async function ensureDirInside(root: string, rel: string): Promise<string> {
  if (rel === "." || rel === "") return root;
  const segments = relativeSegments(rel.replace(/\/+$/, ""));
  const refuse = (path: string) => {
    const reason = protectedReason(`${path}/_`);
    if (reason) throw new UnsafePathError(rel, reason);
  };
  refuse(segments.join("/"));
  let dir = root;
  for (const segment of segments) {
    const next = join(dir, segment);
    refuse(toRel(root, next));
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (errno(error) !== "ENOENT") throw error;
      await mkdir(next);
      info = await lstat(next);
    }
    if (info.isSymbolicLink()) {
      const real = await realpath(next).catch(() => {
        throw new UnsafePathError(rel, "a component is a dangling symlink");
      });
      if (!isInside(root, real)) throw new UnsafePathError(rel, "a component is a symlink leading outside the root");
      if (!(await lstat(real)).isDirectory()) throw new UnsafePathError(rel, "a component is not a directory");
      dir = real;
    } else if (info.isDirectory()) {
      dir = next;
    } else {
      throw new UnsafePathError(rel, "a component is not a directory");
    }
  }
  const reason = protectedReason(`${toRel(root, dir)}/_`);
  if (reason) throw new UnsafePathError(rel, reason);
  return dir;
}

/** Plan and write in one step. */
export async function writeInside(root: string, rel: string, bytes: Uint8Array): Promise<string> {
  const plan = await planWrite(root, relativeSegments(rel));
  return commitWrite(root, plan, bytes);
}
